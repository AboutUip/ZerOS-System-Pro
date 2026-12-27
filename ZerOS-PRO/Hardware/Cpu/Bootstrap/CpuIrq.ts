/**
 * @module ZerOS.Hardware.Cpu.CpuIrq
 * @description ZIRQ2 控制器与 CPU-local IRQ 状态的宿主桥（M2a）
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 持有唯一的 ZIRQ2 控制器实例，以及每核的 CPU-local IRQ_ACTIVE/IRQ_NEST/
 * IRQ_MASK。NativeCore 在指令边界调用 peek/pick；trap return 调用 complete。
 * 本模块不实现 device MMIO，也不提供第二条 EOI 路径；EOI 只经过 ZIRQ2 模型的
 * eoiLine。设备电平只走这一台控制器的 registerLine / raiseLine / lowerLine。
 *
 * M2a 的测试入口是 runCpuIrqTest：只由调试宿主消息调用，不编译进客程序，
 * 不注册 guest opcode。它是 host-only test API，不是协议字段。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 控制器与 CPU-local 状态
 *   2. 注入/完成/EOI
 *   3. 测试命令与快照
 */

import { ZerOS as CheckedEntryRoot } from "../Structure/CheckedEntry";
import {
  ZIRQ2_CPU_COUNT_MAX,
  createZirq1Controller,
  type ZirqCpuMask,
  type ZirqLineConfig,
  type ZirqLineSnapshot,
  type ZirqTrigger,
  type Zirq1Snapshot,
  type Zirq1Controller,
} from "../../Irq/Model/Zirq1.ts";
import {
  createIrqWaitTable,
  type IrqArmResult,
  type IrqCompleteResult,
  type IrqWaiter,
  type IrqWaitSnapshot,
} from "../../Irq/Model/IrqWait.ts";
import { ZerOS as PreemptLatencyRoot } from "../Native/PreemptLatency";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const checkedEntry = CheckedEntryRoot.Hardware.Cpu.checkedEntry;
      const CpuCount = ZIRQ2_CPU_COUNT_MAX;
      const controller: Zirq1Controller = createZirq1Controller();
      /** wait table bridge; completion returns waiters to the caller. */
      const irqWait = createIrqWaitTable();
      /** Completed waiters awaiting a K-only irq.wait.take on their CPU/line. */
      const completedWaiters = new Map<number, IrqWaiter[]>();

      /** 1 = masked。CPU IMR 与 ZIRQ2 MASK 是两套状态：这里是 CPU-local。 */
      const cpuMask = new Array<number>(CpuCount).fill(0);
      const cpuActive = new Array<number>(CpuCount).fill(0);
      const cpuNest = new Array<number>(CpuCount).fill(0);
      const cpuDelivered = new Array<number>(CpuCount).fill(0);
      const cpuCompleted = new Array<number>(CpuCount).fill(0);
      const cpuEoi = new Array<number>(CpuCount).fill(0);
      const cpuLastLine = new Array<number>(CpuCount).fill(-1);
      const cpuLastVector = new Array<number>(CpuCount).fill(0);
      const cpuMaxNest = new Array<number>(CpuCount).fill(0);
      const cpuLineStack: number[][] = [];
      for (let cpu = 0; cpu < CpuCount; cpu += 1) {
        cpuLineStack.push([]);
      }
      const nestedLines = new Set<number>();

      /**
       * Kernel-only ZIRQ2 MMIO aperture. It lives in the last two 4 KiB pages
       * of the 32-bit bit-address line, so it is 4 KiB aligned and outside the
       * kernel image and the AP startup windows. Addresses below are linear
       * bit addresses; the device accepts 32-bit little-endian registers only.
       */
      const MmioRegisterPageBits = 0xffff0000n;
      const MmioDoorbellPageBits = 0xffff8000n;
      const MmioPageBits = 32768n;
      const MmioEndBits = MmioDoorbellPageBits + MmioPageBits;
      /** Microsoft-style "ZIRQ" register file plus the test-only MMIO extensions. */
      const MmioMagic = 0x5152495a;
      const MmioAbi = 0x00010000;
      const MmioCaps = 0x0000000f;
      const MmioRaiseOffset = 0x030;
      const MmioLowerOffset = 0x034;
      const MmioUnmaskOffset = 0x038;
      const MmioMsiAddrLoOffset = 0x280;
      const MmioMsiAddrHiOffset = 0x284;
      const MmioMsiDataBaseOffset = 0x288;
      const MmioMsiDoorbellOffset = 0x380;
      const MmioMsiCountOffset = 0x384;
      const mmioMsiAddr = { lo: 0, hi: 0 };
      const mmioMsiData = new Array<number>(32).fill(0);
      let mmioMsiCount = 0;
      let mmioReadCount = 0;
      let mmioWriteCount = 0;
      let mmioRejectCount = 0;
      let mmioErrorCount = 0;
      let mmioLastError = "OK";

      export interface Zirq1MmioAccess {
        /** true when the address belongs to the ZIRQ2 aperture. */
        readonly hit: boolean;
        readonly ok: boolean;
        readonly code: string;
        readonly value: bigint;
      }
      export interface Zirq1MmioSnapshot {
        readonly baseBits: bigint;
        readonly doorbellBits: bigint;
        readonly endBits: bigint;
        readonly msiAddrLo: number;
        readonly msiAddrHi: number;
        readonly msiData: readonly number[];
        readonly msiCount: number;
        readonly reads: number;
        readonly writes: number;
        readonly rejects: number;
        readonly errors: number;
        readonly lastError: string;
      }

      function mmioReject(code: string): Zirq1MmioAccess {
        mmioRejectCount += 1;
        return { hit: true, ok: false, code, value: 0n };
      }

      /** A valid device write that the controller declined must not fault the CPU. */
      function mmioSoftError(code: string): Zirq1MmioAccess {
        mmioErrorCount += 1;
        mmioLastError = code;
        return { hit: true, ok: true, code, value: 0n };
      }

      function mmioInAperture(address: bigint, widthBits: number): "register" | "doorbell" | null {
        if (address < MmioRegisterPageBits || address + BigInt(widthBits) > MmioEndBits) {
          return null;
        }
        if (address < MmioRegisterPageBits + MmioPageBits) {
          return "register";
        }
        return "doorbell";
      }

      function snapshotBit(mask: number, line: number): boolean {
        return ((mask >>> line) & 1) === 1;
      }

      function mmioRegisterRead(offset: number): Zirq1MmioAccess {
        const snapshot = controller.snapshot();
        const value = (): number => {
          switch (offset) {
            case 0x000: return MmioMagic;
            case 0x004: return MmioAbi;
            case 0x008: return 32;
            case 0x00c: return MmioCaps;
            case 0x010: return snapshot.rawStatus;
            case 0x014: return snapshot.pending;
            case 0x018: return snapshot.active;
            case 0x01c: return snapshot.mask;
            case 0x024: return snapshot.spurious;
            case 0x028: return snapshot.missed;
            case MmioMsiAddrLoOffset: return mmioMsiAddr.lo;
            case MmioMsiAddrHiOffset: return mmioMsiAddr.hi;
            case MmioMsiDoorbellOffset: return 0;
            case MmioMsiCountOffset: return mmioMsiCount;
            default: break;
          }
          if (offset >= 0x100 && offset < 0x180 && (offset - 0x100) % 4 === 0) {
            const line = (offset - 0x100) / 4;
            return snapshot.lines[line]?.priority ?? 0;
          }
          if (offset >= 0x180 && offset < 0x280 && (offset - 0x180) % 4 === 0) {
            const raw = offset - 0x180;
            const high = raw % 8 === 4;
            const line = (raw - (high ? 4 : 0)) / 8;
            const affinity = snapshot.lines[line]?.affinity ?? 0n;
            return Number(high ? ((affinity >> 32n) & 0xffffffffn) : (affinity & 0xffffffffn));
          }
          if (offset >= MmioMsiDataBaseOffset && offset < MmioMsiDataBaseOffset + 32 * 4
            && (offset - MmioMsiDataBaseOffset) % 4 === 0) {
            const line = (offset - MmioMsiDataBaseOffset) / 4;
            return mmioMsiData[line] ?? 0;
          }
          return 0;
        };
        mmioReadCount += 1;
        return { hit: true, ok: true, code: "OK", value: BigInt(value() >>> 0) };
      }

      function mmioRegisterWrite(offset: number, data: number): Zirq1MmioAccess {
        const word = data >>> 0;
        if (offset === 0x020) {
          const line = word & 0xff;
          const cpu = (word >>> 8) & 0xff;
          if (!validCpu(cpu) || !Number.isInteger(line) || line < 0 || line > 31) {
            return mmioReject("BAD_EOI");
          }
          const eoi = eoiCpuIrq(cpu, line);
          mmioWriteCount += 1;
          return eoi.ok
            ? { hit: true, ok: true, code: "OK", value: 0n }
            : mmioSoftError(eoi.code);
        }
        if (offset === MmioRaiseOffset || offset === MmioLowerOffset
          || offset === 0x01c || offset === MmioUnmaskOffset) {
          const mask = word;
          let code = "OK";
          for (let line = 0; line < 32; line += 1) {
            if (!snapshotBit(mask, line)) {
              continue;
            }
            const result = offset === MmioRaiseOffset
              ? controller.raiseLine(line)
              : offset === MmioLowerOffset
                ? controller.lowerLine(line)
                : offset === 0x01c
                  ? controller.maskLine(line)
                  : controller.unmaskLine(line);
            if (!result.ok) {
              code = result.code;
            }
          }
          mmioWriteCount += 1;
          return code === "OK"
            ? { hit: true, ok: true, code: "OK", value: 0n }
            : mmioSoftError(code);
        }
        if (offset >= 0x100 && offset < 0x180 && (offset - 0x100) % 4 === 0) {
          const line = (offset - 0x100) / 4;
          const result = controller.setPriority(line, word);
          mmioWriteCount += 1;
          return result.ok
            ? { hit: true, ok: true, code: "OK", value: 0n }
            : mmioSoftError(result.code);
        }
        if (offset >= 0x180 && offset < 0x280 && (offset - 0x180) % 4 === 0) {
          const raw = offset - 0x180;
          const high = raw % 8 === 4;
          const line = (raw - (high ? 4 : 0)) / 8;
          const current = controller.lineState(line)?.affinity ?? 0n;
          const next = high
            ? (current & 0xffffffffn) | (BigInt(word) << 32n)
            : (current & 0xffffffff00000000n) | BigInt(word);
          const result = controller.setAffinity(line, next);
          mmioWriteCount += 1;
          return result.ok
            ? { hit: true, ok: true, code: "OK", value: 0n }
            : mmioSoftError(result.code);
        }
        if (offset === MmioMsiAddrLoOffset || offset === MmioMsiAddrHiOffset) {
          if (offset === MmioMsiAddrLoOffset) {
            mmioMsiAddr.lo = word;
          } else {
            mmioMsiAddr.hi = word;
          }
          mmioWriteCount += 1;
          return { hit: true, ok: true, code: "OK", value: 0n };
        }
        if (offset >= MmioMsiDataBaseOffset && offset < MmioMsiDataBaseOffset + 32 * 4
          && (offset - MmioMsiDataBaseOffset) % 4 === 0) {
          mmioMsiData[(offset - MmioMsiDataBaseOffset) / 4] = word;
          mmioWriteCount += 1;
          return { hit: true, ok: true, code: "OK", value: 0n };
        }
        if (offset === MmioMsiDoorbellOffset) {
          return mmioFireMsi(word);
        }
        return mmioReject("UNIMPLEMENTED");
      }

      function mmioFireMsi(data: number): Zirq1MmioAccess {
        const line = data & 31;
        const configured = mmioMsiData[line] ?? 0;
        if (configured === 0) {
          return mmioSoftError("MSI_NOT_CONFIGURED");
        }
        if ((data >>> 0) !== (configured >>> 0)) {
          return mmioSoftError("MSI_MISMATCH");
        }
        const raised = controller.raiseLine(line);
        if (!raised.ok) {
          return mmioSoftError(raised.code);
        }
        mmioMsiCount += 1;
        mmioWriteCount += 1;
        return { hit: true, ok: true, code: "OK", value: 0n };
      }

      /**
       * Kernel-only device decode for a CPU load/store. The caller passes the
       * linear bit address and the access width in bits. A non-aperture access
       * returns hit=false so the normal memory path can run unchanged.
       */
      export function zirq1MmioRead(address: bigint, widthBits: number, guest = false): Zirq1MmioAccess {
        if (address < MmioRegisterPageBits || address >= MmioEndBits) {
          return { hit: false, ok: false, code: "PASS", value: 0n };
        }
        if (guest) {
          return mmioReject("PRIVILEGED");
        }
        if (widthBits !== 32 || address % 32n !== 0n) {
          return mmioReject("BAD_ACCESS");
        }
        const page = mmioInAperture(address, widthBits);
        if (page === null) {
          return { hit: false, ok: false, code: "PASS", value: 0n };
        }
        if (page === "doorbell") {
          return mmioReject("WRITE_ONLY");
        }
        const offset = Number(address - MmioRegisterPageBits) / 8;
        return mmioRegisterRead(offset);
      }

      export function zirq1MmioWrite(
        address: bigint,
        widthBits: number,
        data: bigint,
        guest = false,
      ): Zirq1MmioAccess {
        if (address < MmioRegisterPageBits || address >= MmioEndBits) {
          return { hit: false, ok: false, code: "PASS", value: 0n };
        }
        if (guest) {
          return mmioReject("PRIVILEGED");
        }
        if (widthBits !== 32 || address % 32n !== 0n) {
          return mmioReject("BAD_ACCESS");
        }
        const page = mmioInAperture(address, widthBits);
        if (page === null) {
          return { hit: false, ok: false, code: "PASS", value: 0n };
        }
        const word = Number(data & 0xffffffffn);
        if (page === "doorbell") {
          const offset = Number(address - MmioDoorbellPageBits) / 8;
          if (offset % 4 !== 0) {
            return mmioReject("BAD_DOORBELL");
          }
          const line = offset / 4;
          if (line < 0 || line > 31) {
            return mmioReject("BAD_DOORBELL");
          }
          const configured = mmioMsiData[line] ?? 0;
          if (configured === 0) {
            return mmioSoftError("MSI_NOT_CONFIGURED");
          }
          if (word !== (configured >>> 0)) {
            return mmioSoftError("MSI_MISMATCH");
          }
          const raised = controller.raiseLine(line);
          if (!raised.ok) {
            return mmioSoftError(raised.code);
          }
          mmioMsiCount += 1;
          mmioWriteCount += 1;
          return { hit: true, ok: true, code: "OK", value: 0n };
        }
        const offset = Number(address - MmioRegisterPageBits) / 8;
        return mmioRegisterWrite(offset, word);
      }

      /** True when the address belongs to the ZIRQ2 aperture; no side effects. */
      export function zirq1MmioRange(address: bigint, widthBits: number): boolean {
        if (address < MmioRegisterPageBits || address >= MmioEndBits) {
          return false;
        }
        return mmioInAperture(address, widthBits) !== null;
      }

      export function zirq1MmioSnapshot(): Zirq1MmioSnapshot {
        return {
          baseBits: MmioRegisterPageBits,
          doorbellBits: MmioDoorbellPageBits,
          endBits: MmioEndBits,
          msiAddrLo: mmioMsiAddr.lo,
          msiAddrHi: mmioMsiAddr.hi,
          msiData: Object.freeze(mmioMsiData.slice()),
          msiCount: mmioMsiCount,
          reads: mmioReadCount,
          writes: mmioWriteCount,
          rejects: mmioRejectCount,
          errors: mmioErrorCount,
          lastError: mmioLastError,
        };
      }

      export interface CpuIrqDelivery {
        readonly line: number;
        readonly vector: number;
        readonly trigger: ZirqTrigger;
      }

      export interface CpuIrqCompletion {
        readonly line: number;
        readonly vector: number;
        readonly trigger: ZirqTrigger;
        /** true 表示电平线 top half 没有 EOI，必须由驱动/测试随后 eoiLine。 */
        readonly needsEoi: boolean;
        readonly autoEoi: boolean;
        /** Waiters completed by this IRQ, in completion order. */
        readonly waiters: readonly IrqWaiter[];
      }

      export interface CpuIrqCpuSnapshot {
        readonly cpu: number;
        readonly active: number;
        readonly mask: number;
        readonly nest: number;
        readonly maxNest: number;
        readonly delivered: number;
        readonly completed: number;
        readonly eoi: number;
        readonly lastLine: number;
        readonly lastVector: number;
      }

      /** One compat/U-mode irq.* escape attempt, recorded by the host bridge. */
      export interface CpuIrqCompatOp {
        readonly op: string;
        readonly fault: boolean;
        readonly code: string;
        readonly dest: bigint;
        readonly rip: bigint;
      }

      export interface CpuIrqSnapshot {
        readonly controller: Zirq1Snapshot;
        readonly cpus: readonly CpuIrqCpuSnapshot[];
      }

      function validCpu(cpu: number): boolean {
        return Number.isInteger(cpu) && cpu >= 0 && cpu < CpuCount;
      }

      function lineBit(line: number): number {
        return (1 << line) >>> 0;
      }

      function lineTrigger(line: number): ZirqTrigger {
        const state = controller.lineState(line);
        return state?.trigger ?? "level";
      }

      function allowedLines(cpu: number): number {
        return (~checkedEntry(cpuMask[cpu])) >>> 0;
      }

      /**
       * IRQ frame metadata passed to the AP handler: bit0 edge, bit1 nested-test
       * dwell, bits2..7 line. The handler must not infer trigger from the vector.
       */
      export function lineMeta(line: number): number {
        const trigger = lineTrigger(line);
        return ((line & 0x3f) << 2)
          | (trigger === "edge" ? 1 : 0)
          | (nestedLines.has(line) ? 2 : 0);
      }

      export function cpuIrqNest(cpu: number): number {
        return validCpu(cpu) ? checkedEntry(cpuNest[cpu]) : 0;
      }

      /** 只看是否有可投递线，不 ack、不改 CPU/ZIRQ2 状态。 */
      export function peekCpuIrq(cpu: number): CpuIrqDelivery | null {
        if (!validCpu(cpu)) {
          return null;
        }
        const picked = controller.pickPending(cpu, 1n << BigInt(cpu), allowedLines(cpu));
        if (!picked.ok) {
          return null;
        }
        return { line: picked.line, vector: picked.vector, trigger: lineTrigger(picked.line) };
      }

      /** ack 一条线并登记 CPU-local active/nest/mask；由 NativeCore 在注入前调用。 */
      export function pickCpuIrq(cpu: number): CpuIrqDelivery | null {
        if (!validCpu(cpu)) {
          return null;
        }
        const picked = controller.pickPending(cpu, 1n << BigInt(cpu), allowedLines(cpu));
        if (!picked.ok) {
          return null;
        }
        const claimed = controller.ackLine(picked.line);
        if (!claimed.ok) {
          return null;
        }
        const bit = lineBit(picked.line);
        cpuActive[cpu] = (checkedEntry(cpuActive[cpu]) | bit) >>> 0;
        cpuNest[cpu] = (cpuNest[cpu] ?? 0) + 1;
        cpuMaxNest[cpu] = Math.max(cpuMaxNest[cpu] ?? 0, checkedEntry(cpuNest[cpu]));
        cpuMask[cpu] = (checkedEntry(cpuMask[cpu]) | bit) >>> 0;
        cpuDelivered[cpu] = (cpuDelivered[cpu] ?? 0) + 1;
        cpuLastLine[cpu] = picked.line;
        cpuLastVector[cpu] = picked.vector;
        checkedEntry(cpuLineStack[cpu]).push(picked.line);
        return { line: picked.line, vector: picked.vector, trigger: lineTrigger(picked.line) };
      }

      /**
       * trap return 后调用。nest 在这里减一。边沿线的 EOI 由 guest `irq.eoi`
       * 或 host driver/test 走 eoiCpuIrq；这里不再自动 EOI。电平线保持
       * active/masked，等待驱动清源后 EOI。
       */
      export function completeCpuIrq(cpu: number, line: number): CpuIrqCompletion | null {
        if (!validCpu(cpu) || !Number.isInteger(line) || line < 0 || line > 31) {
          return null;
        }
        const stack = checkedEntry(cpuLineStack[cpu]);
        const top = stack.length > 0 ? checkedEntry(stack[stack.length - 1]) : -1;
        if (top !== line || (cpuNest[cpu] ?? 0) <= 0) {
          return null;
        }
        const trigger = lineTrigger(line);
        const vector = cpuLastVector[cpu] ?? 0;
        stack.pop();
        cpuNest[cpu] = (cpuNest[cpu] ?? 0) - 1;
        cpuCompleted[cpu] = (cpuCompleted[cpu] ?? 0) + 1;
        cpuLastLine[cpu] = stack.length > 0 ? checkedEntry(stack[stack.length - 1]) : -1;
        const active = controller.lineState(line)?.active ?? false;
        const completed = irqWait.complete(cpu, line);
        if (completed.woken.length > 0) {
          const key = cpu * 32 + line;
          let queue = completedWaiters.get(key);
          if (queue === undefined) {
            queue = [];
            completedWaiters.set(key, queue);
          }
          queue.push(...completed.woken);
        }
        return {
          line,
          vector,
          trigger,
          needsEoi: trigger === "level" ? true : active,
          autoEoi: false,
          waiters: completed.woken,
        };
      }

      export function irqWaitGeneration(cpu: number, line: number): number {
        return irqWait.generation(cpu, line);
      }

      export function irqWaitActive(cpu: number, line: number): number {
        return irqWait.activeCount(cpu, line);
      }

      /** K-only completion path for a kernel IRQ handler. Do not pair with completeCpuIrq. */
      export function irqWaitComplete(cpu: number, line: number): IrqCompleteResult {
        return irqWait.complete(cpu, line);
      }

      export function irqWaitArm(
        cpu: number,
        line: number,
        taskId: number,
        token: number,
        expectedGeneration: number,
      ): IrqArmResult {
        return irqWait.arm(cpu, line, taskId, token, expectedGeneration);
      }

      export function irqWaitCancel(waiterId: number): IrqWaiter | null {
        return irqWait.cancel(waiterId);
      }

      /** K-only: pop the oldest completed waiter for this CPU/line. */
      export function irqWaitTake(cpu: number, line: number): IrqWaiter | null {
        if (!validCpu(cpu) || !Number.isInteger(line) || line < 0 || line > 31) {
          return null;
        }
        const key = cpu * 32 + line;
        const queue = completedWaiters.get(key);
        if (queue === undefined || queue.length === 0) {
          return null;
        }
        const waiter = queue.shift() ?? null;
        if (queue.length === 0) {
          completedWaiters.delete(key);
        }
        return waiter;
      }

      export function irqWaitSnapshot(): IrqWaitSnapshot {
        return irqWait.snapshot();
      }

      /** 唯一 EOI 路径：始终经过 ZIRQ2 模型，再清 CPU-local active/mask。 */
      export function eoiCpuIrq(cpu: number, line: number): { ok: boolean; code: string } {
        if (!validCpu(cpu)) {
          return { ok: false, code: "INVALID_CPU" };
        }
        const result = controller.eoiLine(line);
        if (result.ok) {
          cpuEoi[cpu] = (cpuEoi[cpu] ?? 0) + 1;
          cpuMask[cpu] = (checkedEntry(cpuMask[cpu]) & ~lineBit(line)) >>> 0;
          cpuActive[cpu] = (checkedEntry(cpuActive[cpu]) & ~lineBit(line)) >>> 0;
        }
        return { ok: result.ok, code: result.code };
      }

      export function maskCpuIrq(cpu: number, line: number): { ok: boolean; code: string } {
        if (!validCpu(cpu) || !Number.isInteger(line) || line < 0 || line > 31) {
          return { ok: false, code: "INVALID_LINE" };
        }
        cpuMask[cpu] = (checkedEntry(cpuMask[cpu]) | lineBit(line)) >>> 0;
        return { ok: true, code: "OK" };
      }

      export function unmaskCpuIrq(cpu: number, line: number): { ok: boolean; code: string } {
        if (!validCpu(cpu) || !Number.isInteger(line) || line < 0 || line > 31) {
          return { ok: false, code: "INVALID_LINE" };
        }
        cpuMask[cpu] = (checkedEntry(cpuMask[cpu]) & ~lineBit(line)) >>> 0;
        return { ok: true, code: "OK" };
      }

      export function cpuIrqSnapshot(): CpuIrqSnapshot {
        const cpus: CpuIrqCpuSnapshot[] = [];
        for (let cpu = 0; cpu < CpuCount; cpu += 1) {
          cpus.push({
            cpu,
            active: checkedEntry(cpuActive[cpu]),
            mask: checkedEntry(cpuMask[cpu]),
            nest: checkedEntry(cpuNest[cpu]),
            maxNest: checkedEntry(cpuMaxNest[cpu]),
            delivered: checkedEntry(cpuDelivered[cpu]),
            completed: checkedEntry(cpuCompleted[cpu]),
            eoi: checkedEntry(cpuEoi[cpu]),
            lastLine: checkedEntry(cpuLastLine[cpu]),
            lastVector: checkedEntry(cpuLastVector[cpu]),
          });
        }
        return { controller: controller.snapshot(), cpus };
      }

      export function cpuIrqLineState(line: number): ZirqLineSnapshot | null {
        return controller.lineState(line);
      }

      /** Host-only M2e helper: raise/lower a line through the same controller. */
      export function raiseCpuIrqLine(line: number): { ok: boolean; code: string } {
        const result = controller.raiseLine(line);
        return { ok: result.ok, code: result.code };
      }

      export function lowerCpuIrqLine(line: number): { ok: boolean; code: string } {
        const result = controller.lowerLine(line);
        return { ok: result.ok, code: result.code };
      }

      /**
       * 把一条设备电平送进这一台 ZIRQ2。
       * 还没登记时按电平线登记；已经登记的不改触发方式、优先级和屏蔽。
       * 只在电平边沿调用 raise 或 lower。一直为高时不再次 raise，避免把风暴计数打上去。
       * lower 只拉低原始电平。pending 锁存仍按这台控制器原来的电平语义留下，这里不 EOI。
       */
      export function noteDeviceLevel(line: number, high: boolean): { ok: boolean; code: string } {
        const before = controller.lineState(line);
        if (before === null) {
          return { ok: false, code: "INVALID_LINE" };
        }
        /* (1) 用现有登记口。重复登记会失败，所以只在尚未登记时登记。 */
        if (!before.registered) {
          const registered = controller.registerLine(line, { trigger: "level", enabled: true });
          if (!registered.ok) {
            return { ok: false, code: registered.code };
          }
        }
        const current = controller.lineState(line);
        if (current?.registered !== true) {
          return { ok: false, code: "NOT_REGISTERED" };
        }
        /* (2) 已经是目标电平就停下。解码和挑选都不在这里做。 */
        if (high) {
          if (current.asserted) {
            return { ok: true, code: "OK" };
          }
          const raised = controller.raiseLine(line);
          return { ok: raised.ok, code: raised.code };
        }
        if (!current.asserted) {
          return { ok: true, code: "OK" };
        }
        /* (3) 拉低后原始电平不再为高。不另写一条清除 pending 的路径。 */
        const lowered = controller.lowerLine(line);
        return { ok: lowered.ok, code: lowered.code };
      }

      function resetCpuIrq(): void {
        controller.reset();
        for (let cpu = 0; cpu < CpuCount; cpu += 1) {
          cpuMask[cpu] = 0;
          cpuActive[cpu] = 0;
          cpuNest[cpu] = 0;
          cpuDelivered[cpu] = 0;
          cpuCompleted[cpu] = 0;
          cpuEoi[cpu] = 0;
          cpuLastLine[cpu] = -1;
          cpuLastVector[cpu] = 0;
          cpuMaxNest[cpu] = 0;
          cpuLineStack[cpu] = [];
        }
        nestedLines.clear();
        irqWait.reset();
        completedWaiters.clear();
        mmioMsiAddr.lo = 0;
        mmioMsiAddr.hi = 0;
        for (let line = 0; line < 32; line += 1) {
          mmioMsiData[line] = 0;
        }
        mmioMsiCount = 0;
        mmioReadCount = 0;
        mmioWriteCount = 0;
        mmioRejectCount = 0;
        mmioErrorCount = 0;
        mmioLastError = "OK";
      }

      function asRecord(value: unknown): Record<string, unknown> | null {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return null;
        }
        return value as Record<string, unknown>;
      }

      function readNumber(value: unknown): number | null {
        return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
      }

      function readMask(value: unknown): ZirqCpuMask | null {
        if (typeof value === "bigint") {
          return value;
        }
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
          return BigInt(value);
        }
        if (typeof value === "string" && /^0x[0-9a-f]+$/i.test(value)) {
          return BigInt(value);
        }
        return null;
      }

      function sleep(): Promise<void> {
        return new Promise<void>((resolve): void => {
          setTimeout(resolve, 0);
        });
      }

      export interface CpuIrqTestHooks {
        readonly schedule?: (cpu: number) => void;
        readonly setTvbrEntry?: (cpu: number, vector: number, pc: bigint, flags: bigint) => Promise<number>;
        readonly restoreTvbrEntry?: (cpu: number, vector: number) => Promise<number>;
        readonly readGuestWord?: (cpu: number, offsetBits: number) => Promise<bigint | null>;
        readonly writeGuestWord?: (cpu: number, offsetBits: number, value: bigint) => Promise<boolean>;
        /** Host-only M2c test ops (core3 re-seat, compat #PRIV, guest span). */
        readonly extra?: (op: string, record: Record<string, unknown>) => Promise<CpuIrqTestResult | null>;
      }

      export interface CpuIrqTestResult {
        readonly ok: boolean;
        readonly code: string;
        readonly line?: number;
        readonly vector?: number;
        readonly trigger?: ZirqTrigger;
        readonly delivered?: number;
        readonly completed?: number;
        readonly eoi?: number;
        readonly guestCount?: bigint;
        readonly guestHex?: string;
        readonly zapPageBase?: bigint;
        readonly coreState?: unknown;
        readonly irqStack?: unknown;
        readonly zapState?: unknown;
        readonly status?: number;
        readonly message?: string;
        readonly waiterId?: number;
        readonly generation?: number;
        readonly woken?: number;
        readonly missed?: number;
        readonly waiters?: number;
        readonly rounds?: number;
        readonly elapsedMs?: number;
        readonly latency?: {
          readonly n?: number;
          readonly min: number;
          readonly median: number;
          readonly max: number;
          readonly p99?: number;
        };
        readonly preempt?: unknown;
        readonly wake?: unknown;
        readonly dataPath?: unknown;
        readonly perLine?: readonly { readonly cpu: number; readonly line: number; readonly woken: number; readonly code: string; readonly elapsedMs: number }[];
        readonly irqWait?: IrqWaitSnapshot;
        readonly compatOps?: readonly CpuIrqCompatOp[];
        readonly compatBase?: bigint;
        readonly compatBefore?: CpuIrqCpuSnapshot;
        readonly compatAfter?: CpuIrqCpuSnapshot;
        readonly compatControllerBefore?: Zirq1Snapshot;
        readonly compatControllerAfter?: Zirq1Snapshot;
        readonly compatUnchanged?: boolean;
        readonly snapshot?: CpuIrqSnapshot;
        readonly mmio?: Zirq1MmioSnapshot;
        readonly format?: string;
        readonly imageBytes?: string;
        readonly readonlyImage?: boolean;
        readonly zcp3?: unknown;
        readonly zbinState?: unknown;
        readonly dataHex?: string | null;
      }

      async function runBurst(
        cpu: number,
        line: number,
        count: number,
        hooks: CpuIrqTestHooks,
      ): Promise<CpuIrqTestResult> {
        if (!validCpu(cpu) || !Number.isInteger(line) || line < 0 || line > 31
          || !Number.isInteger(count) || count < 1 || count > 10000) {
          return { ok: false, code: "INVALID_BURST" };
        }
        const trigger = lineTrigger(line);
        const wokenBefore = irqWait.snapshot().woken;
        for (let index = 0; index < count; index += 1) {
          const targetCompleted = (cpuCompleted[cpu] ?? 0) + 1;
          const raised = controller.raiseLine(line);
          if (!raised.ok) {
            return { ok: false, code: raised.code, line };
          }
          const deadline = Date.now() + 2000;
          while ((cpuCompleted[cpu] ?? 0) < targetCompleted && Date.now() < deadline) {
            hooks.schedule?.(cpu);
            await sleep();
          }
          if ((cpuCompleted[cpu] ?? 0) < targetCompleted) {
            return {
              ok: false,
              code: "TIMEOUT",
              line,
              delivered: checkedEntry(cpuDelivered[cpu]),
              completed: checkedEntry(cpuCompleted[cpu]),
              eoi: checkedEntry(cpuEoi[cpu]),
            };
          }
          controller.lowerLine(line);
          if (trigger === "level") {
            const eoi = eoiCpuIrq(cpu, line);
            if (!eoi.ok) {
              return { ok: false, code: eoi.code, line };
            }
          }
        }
        return {
          ok: true,
          code: "OK",
          line,
          delivered: checkedEntry(cpuDelivered[cpu]),
          completed: checkedEntry(cpuCompleted[cpu]),
          eoi: checkedEntry(cpuEoi[cpu]),
          woken: irqWait.snapshot().woken - wokenBefore,
        };
      }

      /**
       * Host-only M2a test entry. Called only by the debug message bridge; not a
       * guest opcode and not part of the kernel ABI.
       */
      export async function runCpuIrqTest(
        command: unknown,
        hooks: CpuIrqTestHooks = {},
      ): Promise<CpuIrqTestResult> {
        const record = asRecord(command);
        if (record === null || typeof record["op"] !== "string") {
          return { ok: false, code: "INVALID_COMMAND" };
        }
        const op = record["op"];
        const line = readNumber(record["line"]);
        const cpu = readNumber(record["cpu"]);
        try {
          if (op === "register") {
            if (line === null) {
              return { ok: false, code: "INVALID_LINE" };
            }
            const trigger = record["trigger"];
            if (trigger !== undefined && trigger !== "level" && trigger !== "edge") {
              return { ok: false, code: "INVALID_TRIGGER" };
            }
            const priority = record["priority"];
            const affinity = record["affinity"];
            const enabled = record["enabled"];
            let affinityMask: ZirqCpuMask | undefined;
            if (affinity !== undefined) {
              const parsed = readMask(affinity);
              if (parsed === null) {
                return { ok: false, code: "INVALID_AFFINITY" };
              }
              affinityMask = parsed;
            }
            const config: ZirqLineConfig = {
              ...(trigger === "level" || trigger === "edge" ? { trigger } : {}),
              ...(typeof priority === "number" ? { priority } : {}),
              ...(affinityMask === undefined ? {} : { affinity: affinityMask }),
              ...(typeof enabled === "boolean" ? { enabled } : {}),
            };
            const result = controller.registerLine(line, config);
            return { ok: result.ok, code: result.code, line };
          }
          if (op === "raise" || op === "lower") {
            if (line === null) {
              return { ok: false, code: "INVALID_LINE" };
            }
            const result = op === "raise" ? controller.raiseLine(line) : controller.lowerLine(line);
            return { ok: result.ok, code: result.code, line };
          }
          if (op === "lineMask" || op === "lineUnmask") {
            if (line === null) {
              return { ok: false, code: "INVALID_LINE" };
            }
            const result = op === "lineMask" ? controller.maskLine(line) : controller.unmaskLine(line);
            return { ok: result.ok, code: result.code, line };
          }
          if (op === "setAffinity") {
            if (line === null) {
              return { ok: false, code: "INVALID_LINE" };
            }
            const affinity = readMask(record["affinity"]);
            if (affinity === null) {
              return { ok: false, code: "INVALID_AFFINITY" };
            }
            const result = controller.setAffinity(line, affinity);
            return { ok: result.ok, code: result.code, line };
          }
          if (op === "setPriority") {
            if (line === null || typeof record["priority"] !== "number") {
              return { ok: false, code: "INVALID_PRIORITY" };
            }
            const result = controller.setPriority(line, record["priority"]);
            return { ok: result.ok, code: result.code, line };
          }
          if (op === "setTrigger") {
            if (line === null || (record["trigger"] !== "level" && record["trigger"] !== "edge")) {
              return { ok: false, code: "INVALID_TRIGGER" };
            }
            const result = controller.setTrigger(line, record["trigger"]);
            return { ok: result.ok, code: result.code, line };
          }
          if (op === "cpuMask" || op === "cpuUnmask") {
            if (cpu === null || line === null) {
              return { ok: false, code: "INVALID_COMMAND" };
            }
            return op === "cpuMask" ? maskCpuIrq(cpu, line) : unmaskCpuIrq(cpu, line);
          }
          if (op === "eoi") {
            if (cpu === null || line === null) {
              return { ok: false, code: "INVALID_COMMAND" };
            }
            return eoiCpuIrq(cpu, line);
          }
          if (op === "clearSpurious") {
            controller.clearSpurious();
            return { ok: true, code: "OK" };
          }
          if (op === "clearMissed") {
            controller.clearMissed();
            return { ok: true, code: "OK" };
          }
          if (op === "setNested") {
            if (line === null) {
              return { ok: false, code: "INVALID_LINE" };
            }
            if (record["enabled"] === true) {
              nestedLines.add(line);
            } else {
              nestedLines.delete(line);
            }
            return { ok: true, code: "OK", line };
          }
          if (op === "reset") {
            resetCpuIrq();
            return { ok: true, code: "OK" };
          }
          if (op === "snapshot") {
            return { ok: true, code: "OK", snapshot: cpuIrqSnapshot() };
          }
          if (op === "schedule") {
            if (cpu === null) {
              return { ok: false, code: "INVALID_CPU" };
            }
            hooks.schedule?.(cpu);
            return { ok: true, code: "OK" };
          }
          if (op === "guestWord") {
            if (cpu === null || hooks.readGuestWord === undefined) {
              return { ok: false, code: "GUEST_READ_UNAVAILABLE" };
            }
            const offsetBits = readNumber(record["offsetBits"]) ?? 3264;
            const value = await hooks.readGuestWord(cpu, offsetBits);
            return value === null
              ? { ok: false, code: "GUEST_READ_FAILED" }
              : { ok: true, code: "OK", guestCount: value };
          }
          if (op === "guestWrite") {
            if (cpu === null || hooks.writeGuestWord === undefined) {
              return { ok: false, code: "GUEST_WRITE_UNAVAILABLE" };
            }
            const offsetBits = readNumber(record["offsetBits"]);
            const rawValue = record["value"];
            const value = typeof rawValue === "bigint" ? rawValue
              : typeof rawValue === "number" && Number.isSafeInteger(rawValue) ? BigInt(rawValue)
                : typeof rawValue === "string" && /^(0x[0-9a-f]+|[0-9]+)$/i.test(rawValue) ? BigInt(rawValue)
                  : null;
            if (offsetBits === null || value === null) {
              return { ok: false, code: "INVALID_COMMAND" };
            }
            const written = await hooks.writeGuestWord(cpu, offsetBits, value);
            return written
              ? { ok: true, code: "OK" }
              : { ok: false, code: "GUEST_WRITE_FAILED" };
          }
          if (op === "setTvbr") {
            const vector = readNumber(record["vector"]);
            if (cpu === null || vector === null || vector < 0x20 || vector > 0x3f
              || hooks.setTvbrEntry === undefined) {
              return { ok: false, code: "TVBR_UNAVAILABLE" };
            }
            const pcValue = record["pc"];
            const flagsValue = record["flags"];
            const pc = typeof pcValue === "bigint" ? pcValue
              : typeof pcValue === "number" && Number.isSafeInteger(pcValue) ? BigInt(pcValue)
                : null;
            const flags = typeof flagsValue === "bigint" ? flagsValue
              : typeof flagsValue === "number" && Number.isSafeInteger(flagsValue) ? BigInt(flagsValue)
                : null;
            if (pc === null || flags === null) {
              return { ok: false, code: "INVALID_TVBR" };
            }
            const status = await hooks.setTvbrEntry(cpu, vector, pc, flags);
            return { ok: status === 0, code: status === 0 ? "OK" : "TVBR_WRITE_FAILED", vector };
          }
          if (op === "restoreTvbr") {
            const vector = readNumber(record["vector"]);
            if (cpu === null || vector === null || vector < 0x20 || vector > 0x3f
              || hooks.restoreTvbrEntry === undefined) {
              return { ok: false, code: "TVBR_UNAVAILABLE" };
            }
            const status = await hooks.restoreTvbrEntry(cpu, vector);
            return { ok: status === 0, code: status === 0 ? "OK" : "TVBR_WRITE_FAILED", vector };
          }
          if (op === "waitState") {
            let completed = 0;
            for (const queue of completedWaiters.values()) {
              completed += queue.length;
            }
            return { ok: true, code: "OK", irqWait: irqWaitSnapshot(), waiters: completed };
          }
          if (op === "waitArm") {
            if (cpu === null || line === null) {
              return { ok: false, code: "INVALID_COMMAND" };
            }
            const task = readNumber(record["task"]) ?? 1;
            const token = readNumber(record["token"]);
            if (token === null) {
              return { ok: false, code: "INVALID_TOKEN" };
            }
            const expected = readNumber(record["expectedGeneration"]) ?? irqWaitGeneration(cpu, line);
            const result = irqWaitArm(cpu, line, task, token, expected);
            const waiterId = result.waiter?.id;
            return {
              ok: result.status === "ARMED" || result.status === "ALREADY_COMPLETED",
              code: result.status,
              generation: result.generation,
              ...(waiterId === undefined ? {} : { waiterId }),
            };
          }
          if (op === "waitCancel") {
            const waiterId = readNumber(record["waiterId"]);
            if (waiterId === null) {
              return { ok: false, code: "INVALID_WAITER" };
            }
            const waiter = irqWaitCancel(waiterId);
            return { ok: waiter !== null, code: waiter === null ? "NOT_FOUND" : "CANCELLED", waiterId };
          }
          if (op === "waitBurst") {
            if (cpu === null || line === null) {
              return { ok: false, code: "INVALID_COMMAND" };
            }
            const count = readNumber(record["count"]);
            if (count === null || count < 1 || count > 10000) {
              return { ok: false, code: "INVALID_BURST" };
            }
            const before = irqWaitSnapshot().woken;
            const task = readNumber(record["task"]) ?? 1;
            for (let index = 0; index < count; index += 1) {
              const generation = irqWaitGeneration(cpu, line);
              const arm = irqWaitArm(cpu, line, task, 500000 + index, generation);
              if (arm.status === "ALREADY_COMPLETED") {
                continue;
              }
              if (arm.status !== "ARMED") {
                return { ok: false, code: arm.status, woken: irqWaitSnapshot().woken - before };
              }
              const burst = await runBurst(cpu, line, 1, hooks);
              if (!burst.ok) {
                return { ...burst, woken: irqWaitSnapshot().woken - before };
              }
            }
            const woken = irqWaitSnapshot().woken - before;
            return { ok: woken === count, code: woken === count ? "OK" : "WAKE_LOST", woken, irqWait: irqWaitSnapshot() };
          }
          if (op === "kernelWaitBurst") {
            if (cpu === null || line === null) {
              return { ok: false, code: "INVALID_COMMAND" };
            }
            const count = readNumber(record["count"]);
            if (count === null || count < 1 || count > 1000000) {
              return { ok: false, code: "INVALID_BURST" };
            }
            let woken = 0;
            let missed = 0;
            const latencies: number[] = [];
            /* 这一轮 10k 的抢占只从这里开始计，引导阶段的停核不算进负载。 */
            PreemptLatencyRoot.Hardware.Cpu.resetPreemptSamples();
            for (let index = 0; index < count; index += 1) {
              const armDeadline = Date.now() + 120000;
              while (irqWaitActive(cpu, line) === 0 && Date.now() < armDeadline) {
                await sleep();
              }
              if (irqWaitActive(cpu, line) === 0) {
                missed += 1;
                break;
              }
              const started = Date.now();
              const burst = await runBurst(cpu, line, 1, hooks);
              const elapsed = Date.now() - started;
              if (burst.ok && burst.woken === 1) {
                woken += 1;
                latencies.push(elapsed);
              } else {
                missed += 1;
                if (!burst.ok) {
                  return { ...burst, woken, missed };
                }
              }
            }
            latencies.sort((left, right) => left - right);
            const middle = Math.floor(latencies.length / 2);
            const p99Index = latencies.length === 0
              ? 0
              : Math.min(latencies.length - 1, Math.max(0, Math.ceil(0.99 * latencies.length) - 1));
            const latency = latencies.length === 0 ? null : {
              n: latencies.length,
              min: checkedEntry(latencies[0]),
              median: latencies.length % 2 === 0
                ? (checkedEntry(latencies[middle - 1]) + checkedEntry(latencies[middle])) / 2
                : checkedEntry(latencies[middle]),
              p99: checkedEntry(latencies[p99Index]),
              max: checkedEntry(latencies[latencies.length - 1]),
            };
            return {
              ok: woken === count && missed === 0,
              code: woken === count && missed === 0 ? "OK" : "WAKE_LOST",
              woken,
              missed,
              ...(latency === null ? {} : { latency }),
              irqWait: irqWaitSnapshot(),
            };
          }
          if (op === "kernelWaitLine") {
            if (cpu === null || line === null) {
              return { ok: false, code: "INVALID_COMMAND" };
            }
            const armDeadline = Date.now() + 120000;
            while (irqWaitActive(cpu, line) === 0 && Date.now() < armDeadline) {
              await sleep();
            }
            if (irqWaitActive(cpu, line) === 0) {
              return { ok: false, code: "NO_WAITER" };
            }
            const burst = await runBurst(cpu, line, 1, hooks);
            return {
              ok: burst.ok,
              code: burst.ok ? "OK" : burst.code,
              line,
              ...(burst.woken === undefined ? {} : { woken: burst.woken }),
            };
          }
          if (op === "snapshot") {
            return { ok: true, code: "OK", snapshot: cpuIrqSnapshot() };
          }
          if (op === "mmioState") {
            return { ok: true, code: "OK", mmio: zirq1MmioSnapshot() };
          }
          if (op === "kernelWaitLines") {
            const lines = record["lines"];
            if (!Array.isArray(lines) || lines.length < 1 || lines.length > 32) {
              return { ok: false, code: "INVALID_LINES" };
            }
            let woken = 0;
            let missed = 0;
            const perLine: { cpu: number; line: number; woken: number; code: string; elapsedMs: number }[] = [];
            for (const item of lines) {
              if (typeof item !== "object" || item === null) {
                return { ok: false, code: "INVALID_LINES" };
              }
              const entry = item as Record<string, unknown>;
              const itemCpu = readNumber(entry["cpu"]);
              const itemLine = readNumber(entry["line"]);
              if (itemCpu === null || itemLine === null || !validCpu(itemCpu)
                || !Number.isInteger(itemLine) || itemLine < 0 || itemLine > 31) {
                return { ok: false, code: "INVALID_LINES" };
              }
              const armDeadline = Date.now() + 120000;
              while (irqWaitActive(itemCpu, itemLine) === 0 && Date.now() < armDeadline) {
                await sleep();
              }
              if (irqWaitActive(itemCpu, itemLine) === 0) {
                missed += 1;
                perLine.push({ cpu: itemCpu, line: itemLine, woken: 0, code: "NO_WAITER", elapsedMs: 0 });
                continue;
              }
              const started = Date.now();
              const burst = await runBurst(itemCpu, itemLine, 1, hooks);
              const elapsedMs = Date.now() - started;
              woken += burst.woken ?? 0;
              if (!burst.ok) {
                missed += 1;
                perLine.push({ cpu: itemCpu, line: itemLine, woken: burst.woken ?? 0, code: burst.code, elapsedMs });
                return { ok: false, code: burst.code, woken, missed, perLine };
              }
              perLine.push({ cpu: itemCpu, line: itemLine, woken: burst.woken ?? 0, code: "OK", elapsedMs });
            }
            return { ok: missed === 0, code: missed === 0 ? "OK" : "WAKE_LOST", woken, missed, perLine };
          }
          if (op === "waitBatch") {
            /* Host-only concurrent-waiter smoke for the IrqWait table. It
               arms perLine waiters on each line, confirms the active count,
               then completes the line once. This is not a guest IRQ path. */
            const total = readNumber(record["total"]);
            const perLine = readNumber(record["perLine"]) ?? 8;
            const lineBase = readNumber(record["lineBase"]) ?? 8;
            const lineCount = readNumber(record["lines"]) ?? 8;
            const batchCpu = readNumber(record["cpu"]) ?? 1;
            if (total === null || total < 1 || total > 1000000
              || perLine < 1 || perLine > 64
              || lineCount < 1 || lineCount > 32
              || lineBase < 0 || lineBase + lineCount > 32
              || !validCpu(batchCpu)) {
              return { ok: false, code: "INVALID_BATCH" };
            }
            const startedAt = performance.now();
            let token = 1;
            let waiters = 0;
            let woken = 0;
            let missed = 0;
            let remaining = total;
            const roundMs: number[] = [];
            while (remaining > 0) {
              const roundStart = performance.now();
              const cells = Math.min(lineCount, Math.ceil(remaining / perLine));
              let armedThisRound = 0;
              for (let slot = 0; slot < cells; slot += 1) {
                const line = lineBase + slot;
                const count = Math.min(perLine, remaining - armedThisRound);
                for (let index = 0; index < count; index += 1) {
                  const generation = irqWaitGeneration(batchCpu, line);
                  const arm = irqWaitArm(batchCpu, line, 1, token, generation);
                  token += 1;
                  if (arm.status !== "ARMED") {
                    return {
                      ok: false,
                      code: arm.status,
                      waiters,
                      woken,
                      missed,
                      elapsedMs: performance.now() - startedAt,
                      irqWait: irqWaitSnapshot(),
                    };
                  }
                  armedThisRound += 1;
                }
                if (irqWaitActive(batchCpu, line) !== count) {
                  return {
                    ok: false,
                    code: "ACTIVE_MISMATCH",
                    waiters,
                    woken,
                    missed,
                    elapsedMs: performance.now() - startedAt,
                    irqWait: irqWaitSnapshot(),
                  };
                }
                const completed = irqWaitComplete(batchCpu, line);
                woken += completed.woken.length;
                if (completed.woken.length !== count) {
                  missed += count - completed.woken.length;
                }
              }
              waiters += armedThisRound;
              remaining -= armedThisRound;
              roundMs.push(performance.now() - roundStart);
            }
            roundMs.sort((left, right) => left - right);
            const middle = Math.floor(roundMs.length / 2);
            const latency = roundMs.length === 0 ? null : {
              min: checkedEntry(roundMs[0]),
              median: roundMs.length % 2 === 0
                ? (checkedEntry(roundMs[middle - 1]) + checkedEntry(roundMs[middle])) / 2
                : checkedEntry(roundMs[middle]),
              max: checkedEntry(roundMs[roundMs.length - 1]),
            };
            return {
              ok: woken === total && missed === 0,
              code: woken === total && missed === 0 ? "OK" : "WAKE_LOST",
              waiters,
              woken,
              missed,
              rounds: roundMs.length,
              elapsedMs: performance.now() - startedAt,
              ...(latency === null ? {} : { latency }),
              irqWait: irqWaitSnapshot(),
            };
          }
          if (op === "burst") {
            if (cpu === null || line === null) {
              return { ok: false, code: "INVALID_COMMAND" };
            }
            const count = readNumber(record["count"]);
            if (count === null) {
              return { ok: false, code: "INVALID_BURST" };
            }
            return await runBurst(cpu, line, count, hooks);
          }
          if (hooks.extra !== undefined) {
            const extra = await hooks.extra(op, record);
            if (extra !== null) {
              return extra;
            }
          }
          return { ok: false, code: "UNKNOWN_OP" };
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          return line === null
            ? { ok: false, code: "EXCEPTION", message }
            : { ok: false, code: "EXCEPTION", line, message };
        }
      }
    }
  }
}
