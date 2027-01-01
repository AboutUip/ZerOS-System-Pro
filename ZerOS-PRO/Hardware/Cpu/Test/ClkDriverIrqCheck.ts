/**
 * @module ZerOS.Hardware.Cpu.ClkDriverIrqCheck
 * @description 向量 50 进入时钟驱动自己的入口，并记下这一次到点
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把同一份入口映像装到 1 号核。zirqTrapEntry 在分发文件里，不在等待用的 main 里。
 * 线 18 为高时，取指边界进入这个入口一次。时钟记账只读已经提交的期限和 STATUS，
 * 把这一次到点写进见证区，再按进来的那一帧返回。
 * 不取消期限，不改偏移，不空等，也不改比较器的判断规则。
 * 返回后状态仍是 5，期限仍是 0。取消后是 0，未来期限是 1。实时钟偏移不把线拉高。
 * 协议向量留在时钟寄存器里。控制器向量是 50。trng0 的线 20 不登记。
 * 驱动阶段仍未做完。失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告
 *   3. 核心端口上的内存
 *   4. runClkDriverIrqCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ClockConfigRoot } from "../../Clock/Config/ClockConfig";
import { ZerOS as WindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as RegisterRoot } from "../../Clock/Enum/TimerRegister";
import { ZerOS as CommandRoot } from "../../Clock/Enum/TimerCommand";
import { ZerOS as StatusRoot } from "../../Clock/Enum/TimerStatus";
import { ZerOS as EntropyRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as SeatRoot } from "../../Motherboard/Seat/ClockSeat";
import { ZerOS as LineRoot } from "../../Motherboard/Seat/ClockLine";
import { ZerOS as IrqRoot } from "../Bootstrap/CpuIrq";
import { ZerOS as RuntimeRoot } from "../Bootstrap/CpuRuntime";
import { ZerOS as HeaderRoot } from "../Native/ImageContract";
import { ZerOS as ApBootRoot } from "../../Machine/ApBoot.cores.generated";
import { ZIRQ2_MAGIC_U32, zirqVectorForLine } from "../../Irq/Model/Zirq1.ts";

import { irqBus } from "./IrqBus";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const WordBytes = ClockConfigRoot.Hardware.Clock.WordBytes;
      const HalfBits = ClockConfigRoot.Hardware.Clock.HalfBits;
      const U32Max = ClockConfigRoot.Hardware.Clock.U32Max;
      const MmioBits = ClockConfigRoot.Hardware.Clock.MmioBits;
      const TimerVector = ClockConfigRoot.Hardware.Clock.TimerVector;
      const IrqLine = ClockConfigRoot.Hardware.Clock.IrqLine;
      const BarBaseBytes = WindowRoot.Hardware.Clock.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Clock.BarSizeBytes;
      const TimerRegister = RegisterRoot.Hardware.Clock.TimerRegister;
      const TimerCommand = CommandRoot.Hardware.Clock.TimerCommand;
      const TimerStatus = StatusRoot.Hardware.Clock.TimerStatus;
      const TrngLine = EntropyRoot.Hardware.Entropy.IrqLine;
      const seatClock = SeatRoot.Hardware.Motherboard.seatClock;
      const clockSeatInfo = SeatRoot.Hardware.Motherboard.clockSeatInfo;
      const routeClockAccess = SeatRoot.Hardware.Motherboard.routeClockAccess;
      const watchClockLine = LineRoot.Hardware.Motherboard.watchClockLine;
      const noteDeviceLevel = IrqRoot.Hardware.Cpu.noteDeviceLevel;
      const cpuIrqLineState = IrqRoot.Hardware.Cpu.cpuIrqLineState;
      const cpuIrqSnapshot = IrqRoot.Hardware.Cpu.cpuIrqSnapshot;
      const zirq1MmioRead = IrqRoot.Hardware.Cpu.zirq1MmioRead;
      const declareCoreCount = RuntimeRoot.Hardware.Cpu.declareCoreCount;
      const acceptMountedCore = RuntimeRoot.Hardware.Cpu.acceptMountedCore;
      const dropCore = RuntimeRoot.Hardware.Cpu.dropCore;
      const nativeInstallTestZbinImage = RuntimeRoot.Hardware.Cpu.nativeInstallTestZbinImage;
      const nativeZirqEntry = RuntimeRoot.Hardware.Cpu.nativeZirqEntry;
      const nativeTvbrSet = RuntimeRoot.Hardware.Cpu.nativeTvbrSet;
      const nativeTestSetTvbrEntry = RuntimeRoot.Hardware.Cpu.nativeTestSetTvbrEntry;
      const schedule = RuntimeRoot.Hardware.Cpu.schedule;
      const startedRun = RuntimeRoot.Hardware.Cpu.startedRun;
      const zcp3CoreReport = RuntimeRoot.Hardware.Cpu.zcp3CoreReport;
      const CoreApBoot = ApBootRoot.Hardware.Machine.CoreApBoot;
      /* 装入原生映像时才会接上取指。这里持有导出名，避免打包把这一模块摇掉。 */
      const checkPrefix = "[ZerOS.Hardware.Cpu.ClkDriverIrqCheck]";
      const GuestCore = 1;
      const CallerCore = 0;
      /** 控制器向量。线 18 按现有 ZIRQ2 规则从 0x20 起编，得到 50。 */
      const ControllerVector = 50;
      /**
       * 与 clkirq.mr 的 ClkIrqMark 是同一组位地址。
       * 字距 64 位。0 标记，1 线号，2 状态，3 期限，4 次数。
       */
      const WitnessBase = 78765000n;
      const WitnessMark = 0;
      const WitnessLine = 1;
      const WitnessStatus = 2;
      const WitnessDeadline = 3;
      const WitnessCount = 4;
      const ZirqMagicBits = 0xffff0000n;
      /**
       * 和期限自检同一档距离。六十秒足够这次核对跑完，一小时的偏移会先越过它。
       * 这里不睡眠，也不把宿主定时器睡满。
       */
      const ClkAhead = {
        Gap: 60000000000n,
        Offset: 3600000000000n,
      } as const;
      const dueStatus = TimerStatus.Armed | TimerStatus.Pending;
      const armedStatus = TimerStatus.Armed;
      /** 取消之后一个状态位都不留。 */
      const quietStatus = 0;
      const barBit = BigInt(BarBaseBytes) * 8n;
      const barEndBit = barBit + BigInt(BarSizeBytes) * 8n;

      /* ------------------------------------------------------------------ */
      /* 2. 报告                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 这一刀的摘要。
       * `driverEntry` 只表示向量 50 进了驱动入口并记下了这一次到点。
       * `complete` 固定为假：驱动阶段没有因此做完。
       */
      export interface ClkDriverIrqReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly irqLine: number;
        readonly vector: number;
        readonly deviceVector: number;
        readonly pastStatus: number;
        readonly clearedStatus: number;
        readonly futureStatus: number;
        readonly offsetStatus: number;
        readonly statusAfterEntry: 5;
        readonly deadlineAfterEntry: 0;
        readonly notedLine: 18;
        readonly notedStatus: 5;
        readonly notedDeadline: 0;
        readonly notedCount: 1;
        readonly seen: 1;
        readonly entered: 1;
        readonly completed: 1;
        readonly eoi: 0;
        readonly deliveredBefore: 0;
        readonly delivered: 1;
        readonly lineHigh: true;
        readonly lineLow: true;
        readonly futureQuiet: true;
        readonly offsetQuiet: true;
        readonly trngUntouched: true;
        readonly driverEntry: true;
        readonly complete: false;
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function bitOf(byteOffset: number): bigint {
        return BigInt(BarBaseBytes + byteOffset) * 8n;
      }

      function readWord(byteOffset: number): number {
        const routed = routeClockAccess(bitOf(byteOffset), WordBytes * 8, false, 0n);
        if (!routed.hit || !routed.ok) {
          fail(`read missed at ${String(byteOffset)}`);
        }
        return Number(routed.value) >>> 0;
      }

      function writeWord(byteOffset: number, value: number): void {
        const routed = routeClockAccess(bitOf(byteOffset), WordBytes * 8, true, BigInt(value >>> 0));
        if (!routed.hit || !routed.ok) {
          fail(`write missed at ${String(byteOffset)}`);
        }
      }

      function readPair(lo: number, hi: number): bigint {
        const low = BigInt(readWord(lo));
        const high = BigInt(readWord(hi));
        return (high << BigInt(HalfBits)) | low;
      }

      function writePair(lo: number, hi: number, value: bigint): void {
        writeWord(lo, Number(value & BigInt(U32Max)));
        writeWord(hi, Number((value >> BigInt(HalfBits)) & BigInt(U32Max)));
      }

      function lineAsserted(): boolean {
        return cpuIrqLineState(IrqLine)?.asserted === true;
      }

      function rawBit(): boolean {
        const raw = cpuIrqSnapshot().controller.rawStatus;
        return ((raw >>> IrqLine) & 1) === 1;
      }

      /**
       * 座位上的电平仍交给已经通过的 noteDeviceLevel。
       * 这里不另写一条登记或拉高的路径。
       */
      function followSeat(): void {
        watchClockLine((line, high): void => {
          const noted = noteDeviceLevel(line, high);
          if (!noted.ok) {
            fail(`ZIRQ did not take line ${String(line)} (${noted.code})`);
          }
        });
      }

      function readStoredWord(ram: ReadonlyMap<number, number>, address: bigint): bigint {
        const start = Number(address);
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(ram.get(start + index) ?? 0) << BigInt(index * 8);
        }
        return value;
      }

      function witnessWord(ram: ReadonlyMap<number, number>, index: number): bigint {
        return readStoredWord(ram, WitnessBase + BigInt(index) * 8n);
      }

      function deliveredOn(cpu: number): number {
        const found = cpuIrqSnapshot().cpus.find((item) => item.cpu === cpu);
        return found?.delivered ?? -1;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 核心端口上的内存                                                 */
      /* ------------------------------------------------------------------ */

      /**
       * 原生取指在这条线程上跑，访存仍走核心端口。
       * 应答只提供字节。时钟窗的 32 位访问交给已经坐上的设备，其它宽度直接拒绝，
       * 避免页填充把寄存器当成普通内存读出来。
       */
      function mountRam(ordinal: number): Map<number, number> {
        const channel = new MessageChannel();
        const ram = new Map<number, number>();
        channel.port2.onmessage = (event: MessageEvent): void => {
          const data: unknown = event.data as unknown;
          answerCore(channel.port2, ram, data);
        };
        channel.port2.start();
        acceptMountedCore(ordinal, channel.port1);
        return ram;
      }

      function postCore(port: MessagePort, message: Record<string, unknown>): void {
        /* 端口若同步把应答送回，取指会在这次回调里再发下一条。排到微任务之后再送。 */
        queueMicrotask((): void => {
          port.postMessage(message);
        });
      }

      function asRecord(value: unknown): Record<string, unknown> | null {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return null;
        }
        return value as Record<string, unknown>;
      }

      function asUnknownList(value: unknown): readonly unknown[] | null {
        if (!Array.isArray(value)) {
          return null;
        }
        const items: unknown[] = [];
        for (const item of value) {
          items.push(item as unknown);
        }
        return items;
      }

      function wordBytes(value: number): Uint8Array {
        const word = value >>> 0;
        return new Uint8Array([
          word & 0xff,
          (word >>> 8) & 0xff,
          (word >>> 16) & 0xff,
          (word >>> 24) & 0xff,
        ]);
      }

      function readRam(ram: ReadonlyMap<number, number>, bit: bigint, length: number): Uint8Array {
        const start = Number(bit / 8n);
        const bytes = new Uint8Array(length);
        for (let index = 0; index < length; index += 1) {
          bytes[index] = ram.get(start + index) ?? 0;
        }
        return bytes;
      }

      function writeRam(ram: Map<number, number>, bit: bigint, bytes: Uint8Array): void {
        const start = Number(bit / 8n);
        for (let index = 0; index < bytes.length; index += 1) {
          ram.set(start + index, bytes[index] ?? 0);
        }
      }

      function overlapsBar(bit: bigint, length: number): boolean {
        if (bit < 0n || length < 1) {
          return false;
        }
        const end = bit + BigInt(length) * 8n;
        return bit < barEndBit && end > barBit;
      }

      function oneDeviceWord(bit: bigint, length: number): boolean {
        return length === 4 && bit % 32n === 0n && bit >= barBit && bit + 32n <= barEndBit;
      }

      /**
       * 只接受单独的 32 位设备访问。
       * 更宽的段若盖住时钟窗，按失败回答，不把期限或计数当成普通内存读出来。
       */
      function readVisible(ram: ReadonlyMap<number, number>, bit: bigint, length: number): Uint8Array | string {
        if (!overlapsBar(bit, length)) {
          return readRam(ram, bit, length);
        }
        if (!oneDeviceWord(bit, length)) {
          return "mmio span is not one 32-bit word";
        }
        const routed = routeClockAccess(bit, MmioBits, false, 0n);
        if (!routed.hit || !routed.ok) {
          return "mmio read missed";
        }
        return wordBytes(Number(routed.value));
      }

      function writeVisible(ram: Map<number, number>, bit: bigint, bytes: Uint8Array): string | null {
        if (!overlapsBar(bit, bytes.length)) {
          writeRam(ram, bit, bytes);
          return null;
        }
        if (!oneDeviceWord(bit, bytes.length)) {
          return "mmio span is not one 32-bit word";
        }
        const value = (bytes[0] ?? 0)
          + ((bytes[1] ?? 0) * 256)
          + ((bytes[2] ?? 0) * 65536)
          + ((bytes[3] ?? 0) * 16777216);
        const routed = routeClockAccess(bit, MmioBits, true, BigInt(value >>> 0));
        if (!routed.hit || !routed.ok) {
          return "mmio write missed";
        }
        return null;
      }

      function answerCore(port: MessagePort, ram: Map<number, number>, data: unknown): void {
        const record = asRecord(data);
        const kind = record?.["kind"];
        if (kind === "wipe") {
          postCore(port, { kind: "wiped" });
          return;
        }
        if (kind === "cache") {
          postCore(port, {
            kind: "cached",
            addresses: [],
            bytes: [],
            scratch: [],
            frameHeld: false,
            frame: 0n,
          });
          return;
        }
        if (kind === "cache-clear" || kind === "cache-plant") {
          postCore(port, { kind: "cache-planted", ok: true });
          return;
        }
        if (kind === "cache-seed") {
          postCore(port, { kind: "cache-seeded", ok: true });
          return;
        }
        if (kind === "plant") {
          postCore(port, { kind: "planted", ok: true });
          return;
        }
        if (kind === "span") {
          const address = record?.["address"];
          const length = record?.["length"];
          if (typeof address !== "bigint" || typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > 262144) {
            postCore(port, { kind: "span", ok: false, message: "span length is out of range" });
            return;
          }
          const visible = readVisible(ram, address, length);
          if (typeof visible === "string") {
            postCore(port, { kind: "span", ok: false, message: visible });
            return;
          }
          postCore(port, { kind: "span", ok: true, bytes: visible });
          return;
        }
        if (kind === "store-span") {
          const address = record?.["address"];
          const bytes = record?.["bytes"];
          if (typeof address !== "bigint" || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 262144) {
            postCore(port, { kind: "stored", ok: false, message: "store span is out of range" });
            return;
          }
          const problem = writeVisible(ram, address, bytes);
          postCore(port, problem === null
            ? { kind: "stored", ok: true }
            : { kind: "stored", ok: false, message: problem });
          return;
        }
        if (kind === "store-spans") {
          const addresses = asUnknownList(record?.["addresses"]);
          const parts = asUnknownList(record?.["parts"]);
          if (addresses === null || parts === null) {
            postCore(port, { kind: "stored", ok: false, message: "store spans are incomplete" });
            return;
          }
          if (addresses.length !== parts.length || addresses.length < 1) {
            postCore(port, { kind: "stored", ok: false, message: "store spans are incomplete" });
            return;
          }
          for (let index = 0; index < addresses.length; index += 1) {
            const address = addresses[index];
            const bytes = parts[index];
            if (typeof address !== "bigint" || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 262144) {
              postCore(port, { kind: "stored", ok: false, message: "store span is out of range" });
              return;
            }
            const problem = writeVisible(ram, address, bytes);
            if (problem !== null) {
              postCore(port, { kind: "stored", ok: false, message: problem });
              return;
            }
          }
          postCore(port, { kind: "stored", ok: true });
        }
      }

      function waitLimit(ms: number): Promise<never> {
        return new Promise((_resolve, reject): void => {
          setTimeout((): void => {
            reject(new Error(`${checkPrefix} driver interrupt entry timed out`));
          }, ms);
        });
      }

      /* ------------------------------------------------------------------ */
      /* 4. runClkDriverIrqCheck                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 先核对已经通过的期限状态，再在线为高时让驱动入口记下这一次到点。
       * 入口返回后期限仍是 0、状态仍是 5。取消放在这次返回之后，不在入口里做。
       */
      export async function runClkDriverIrqCheck(image: Uint8Array): Promise<ClkDriverIrqReport> {
        const symbols = HeaderRoot.Hardware.Cpu.inspectImage(image, { role: "exec" }).zbin.symbols;
        const entry = symbols.find((item) => item.name === "zirqTrapEntry") ?? null;
        if (entry === null) {
          fail("driver image has no zirqTrapEntry");
        }
        const mounted: number[] = [];
        let guestRam: Map<number, number> | null = null;
        try {
          declareCoreCount(8);
          mountRam(CallerCore);
          mounted.push(CallerCore);
          guestRam = mountRam(GuestCore);
          mounted.push(GuestCore);
          /* (1) 先听座位，再坐设备。初始低电平只登记，不另拉高。 */
          followSeat();
          const zirq = zirq1MmioRead(ZirqMagicBits, WordBytes * 8, false);
          if (!zirq.hit || !zirq.ok || zirq.value !== BigInt(ZIRQ2_MAGIC_U32)) {
            fail("ZIRQ window no longer decodes by itself");
          }
          seatClock();
          const info = clockSeatInfo();
          if (!info.seated || info.baseBytes !== BarBaseBytes || info.barBytes !== BarSizeBytes || info.irqLine !== IrqLine) {
            fail("clock seat does not match the published window");
          }
          const expectedVector = zirqVectorForLine(IrqLine);
          if (expectedVector !== ControllerVector) {
            fail("clock line is no longer controller vector 50");
          }
          const seated = cpuIrqLineState(IrqLine);
          if (seated === null || !seated.registered || seated.trigger !== "level" || seated.asserted || seated.vector !== expectedVector) {
            fail("clock line was not registered on the existing controller");
          }
          const trng = cpuIrqLineState(TrngLine);
          if (trng === null || trng.registered || trng.asserted) {
            fail("trng0 line 20 was registered by the clock");
          }
          const deviceVector = readWord(TimerRegister.Vector);
          if (deviceVector !== TimerVector) {
            fail("timer vector register changed");
          }
          const wide = routeClockAccess(bitOf(TimerRegister.Magic), 64, false, 0n);
          if (!wide.hit || wide.ok) {
            fail("64-bit MMIO was accepted");
          }
          /* (2) 驱动还没跑。到期为 5 且线高，取消为 0 且线低，未来为 1，偏移不拉高。 */
          writePair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi, 0n);
          writeWord(TimerRegister.Command, TimerCommand.Set);
          const pastStatus = readWord(TimerRegister.Status);
          if (pastStatus !== dueStatus || !lineAsserted() || !rawBit()) {
            fail(`past deadline was not due on the clock line (${String(pastStatus)})`);
          }
          writeWord(TimerRegister.Command, TimerCommand.Cancel);
          const clearedStatus = readWord(TimerRegister.Status);
          if (clearedStatus !== quietStatus || lineAsserted() || rawBit()) {
            fail(`cancel left the clock line high (${String(clearedStatus)})`);
          }
          const sample = readPair(TimerRegister.CountLo, TimerRegister.CountHi);
          const future = sample + ClkAhead.Gap;
          writePair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi, future);
          writeWord(TimerRegister.Command, TimerCommand.Set);
          const futureStatus = readWord(TimerRegister.Status);
          if (futureStatus !== armedStatus || lineAsserted() || rawBit()) {
            fail(`future deadline raised the clock line (${String(futureStatus)})`);
          }
          writePair(TimerRegister.OffsetLo, TimerRegister.OffsetHi, ClkAhead.Offset);
          const offsetStatus = readWord(TimerRegister.Status);
          if (offsetStatus !== armedStatus || lineAsserted() || rawBit()) {
            fail(`realtime offset raised the clock line (${String(offsetStatus)})`);
          }
          const after = readPair(TimerRegister.CountLo, TimerRegister.CountHi);
          if (after >= future) {
            fail("future deadline was no longer ahead");
          }
          writeWord(TimerRegister.Command, TimerCommand.Cancel);
          if (lineAsserted() || rawBit() || readWord(TimerRegister.Status) !== quietStatus) {
            fail("cleanup cancel left the clock line high");
          }
          const deliveredBefore = deliveredOn(GuestCore);
          if (deliveredBefore !== quietStatus || deliveredOn(CallerCore) !== quietStatus) {
            fail("clock line was delivered before the driver entry was published");
          }
          /* (3) 驱动入口填进 0x20..0x3F。标志沿用现有的 K-only 与每核 IRQ 栈。 */
          const busRam = guestRam;
          await nativeInstallTestZbinImage(CallerCore, BigInt(GuestCore), image, irqBus(
            (bit, length) => readVisible(busRam, bit, length),
            (bit, bytes) => writeVisible(busRam, bit, bytes),
          ));
          const entryPc = nativeZirqEntry(GuestCore);
          if (entryPc === 0n || entryPc % 8n !== 0n) {
            fail("zirqTrapEntry was not published from the driver image");
          }
          const tvbr = RuntimeRoot.Hardware.Cpu.busByteAddress(CoreApBoot.TvbrBaseBits(GuestCore));
          if (nativeTvbrSet(GuestCore, tvbr) !== 0) {
            fail("TVBR base was rejected");
          }
          for (let vector = 0x20; vector <= 0x3f; vector += 1) {
            const wrote = await nativeTestSetTvbrEntry(GuestCore, vector, entryPc, 3n);
            if (wrote !== 0) {
              fail(`TVBR entry ${String(vector)} was rejected`);
            }
          }
          /* (4) 期限 0 已经在单调时间后面。线先为高，再从取指边界进入驱动入口。不在这里挑选或 EOI。 */
          writePair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi, 0n);
          writeWord(TimerRegister.Command, TimerCommand.Set);
          if (readWord(TimerRegister.Status) !== dueStatus || !lineAsserted() || !rawBit()) {
            fail("clock line was not high when the driver was started");
          }
          if (readPair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi) !== 0n) {
            fail("past deadline did not stay at zero");
          }
          schedule(GuestCore);
          try {
            await Promise.race([startedRun(GuestCore), waitLimit(4000)]);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : "driver entry failed";
            if (message.includes("timed out")) {
              const frame = zcp3CoreReport(GuestCore);
              fail(`driver interrupt entry timed out at pc ${frame?.pc ?? "unknown"}`);
            }
            throw error;
          }
          const seen = witnessWord(guestRam, WitnessMark);
          if (seen === 2n) {
            fail("driver interrupt entry did not run");
          }
          if (seen !== 1n) {
            fail(`driver interrupt entry recorded ${seen.toString()}`);
          }
          const notedLine = witnessWord(guestRam, WitnessLine);
          const notedStatus = witnessWord(guestRam, WitnessStatus);
          const notedDeadline = witnessWord(guestRam, WitnessDeadline);
          const notedCount = witnessWord(guestRam, WitnessCount);
          if (notedLine !== BigInt(IrqLine) || notedStatus !== BigInt(dueStatus) || notedDeadline !== 0n || notedCount !== 1n) {
            fail(`driver did not record the expiry (line=${notedLine.toString()} status=${notedStatus.toString()} deadline=${notedDeadline.toString()} count=${notedCount.toString()})`);
          }
          const statusAfterEntry = readWord(TimerRegister.Status);
          const deadlineAfterEntry = readPair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi);
          if (statusAfterEntry !== dueStatus || deadlineAfterEntry !== 0n) {
            fail(`handler drained the clock (${String(statusAfterEntry)} deadline ${deadlineAfterEntry.toString()})`);
          }
          if (!lineAsserted() || !rawBit()) {
            fail("clock line dropped before the handler returned");
          }
          if (readWord(TimerRegister.Vector) !== TimerVector) {
            fail("handler wrote the protocol vector");
          }
          const snap = cpuIrqSnapshot();
          const cpu = snap.cpus.find((item) => item.cpu === GuestCore);
          /* 返回之后栈已空，lastLine 按现有完成路径写成 -1。向量仍留在 lastVector。 */
          const enteredOnce = cpu?.delivered === 1
            && cpu.completed === 1
            && cpu.eoi === 0
            && cpu.nest === 0
            && cpu.lastVector === expectedVector
            && cpu.maxNest === 1;
          if (!enteredOnce) {
            fail(`driver interrupt entry did not complete once (delivered=${String(cpu?.delivered ?? -1)} completed=${String(cpu?.completed ?? -1)} eoi=${String(cpu?.eoi ?? -1)} vector=${String(cpu?.lastVector ?? -1)} nest=${String(cpu?.nest ?? -1)} maxNest=${String(cpu?.maxNest ?? -1)})`);
          }
          /* (5) 入口已经返回，线仍为高。取消留在核对之后，入口里没有做。 */
          writeWord(TimerRegister.Command, TimerCommand.Cancel);
          const dropped = cpuIrqLineState(IrqLine);
          if (dropped === null || dropped.asserted || rawBit() || readWord(TimerRegister.Status) !== quietStatus) {
            fail("cancel after the entry left the clock line high");
          }
          if (dropped.vector !== expectedVector || dropped.trigger !== "level") {
            fail("clock line left the existing controller");
          }
          const trngAfter = cpuIrqLineState(TrngLine);
          if (trngAfter === null || trngAfter.registered || trngAfter.asserted) {
            fail("trng0 line 20 changed");
          }
          if (deliveredOn(GuestCore) !== 1) {
            fail("cancel delivered the clock line again");
          }
          return {
            baseBytes: BarBaseBytes,
            barBytes: BarSizeBytes,
            irqLine: IrqLine,
            vector: dropped.vector,
            deviceVector,
            pastStatus,
            clearedStatus,
            futureStatus,
            offsetStatus,
            statusAfterEntry: 5,
            deadlineAfterEntry: 0,
            notedLine: 18,
            notedStatus: 5,
            notedDeadline: 0,
            notedCount: 1,
            seen: 1,
            entered: 1,
            completed: 1,
            eoi: 0,
            deliveredBefore: 0,
            delivered: 1,
            lineHigh: true,
            lineLow: true,
            futureQuiet: true,
            offsetQuiet: true,
            trngUntouched: true,
            driverEntry: true,
            complete: false,
          };
        } finally {
          for (const ordinal of mounted) {
            dropCore(ordinal);
          }
        }
      }
    }
  }
}
