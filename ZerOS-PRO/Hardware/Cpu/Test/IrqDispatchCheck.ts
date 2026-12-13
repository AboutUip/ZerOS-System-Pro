/**
 * @module ZerOS.Hardware.Cpu.IrqDispatchCheck
 * @description 同一份链接里，向量 50 进时钟记账，向量 52 进重播种
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把一份同时链进分发文件、时钟记账和熵重播种的映像装到 1 号核。
 * 只有 irqdispatch.obr 导出 zirqTrapEntry。线 18 为高时记下这一次到点，
 * 线 20 为高时跑已经写好的重播种。两条都返回后，状态仍是 5，期限仍是 0，
 * 水位是 54。其它向量不在这条自检里另拉一条线。
 * 不改比较器，不改重播种步骤，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告
 *   3. 核心端口上的内存
 *   4. runIrqDispatchCheck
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
import { ZerOS as TrngRegRoot } from "../../Entropy/Enum/TrngRegister";
import { ZerOS as BitRoot } from "../../Entropy/Enum/TrngBit";
import { ZerOS as ClockSeatRoot } from "../../Motherboard/Seat/ClockSeat";
import { ZerOS as ClockLineRoot } from "../../Motherboard/Seat/ClockLine";
import { ZerOS as EntropySeatRoot } from "../../Motherboard/Seat/EntropySeat";
import { ZerOS as EntropyLineRoot } from "../../Motherboard/Seat/EntropyLine";
import { ZerOS as IrqRoot } from "../Bootstrap/CpuIrq";
import { ZerOS as RuntimeRoot } from "../Bootstrap/CpuRuntime";
import { ZerOS as HeaderRoot } from "../Native/NativeHeader";
import { ZerOS as NativeCoreRoot } from "../Native/NativeCore";
import { ZerOS as ApBootRoot } from "../../Machine/ApBoot.cores.generated";
import { ZIRQ1_MAGIC_U32, zirqVectorForLine } from "../../Irq/Model/Zirq1.ts";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const WordBytes = ClockConfigRoot.Hardware.Clock.WordBytes;
      const HalfBits = ClockConfigRoot.Hardware.Clock.HalfBits;
      const U32Max = ClockConfigRoot.Hardware.Clock.U32Max;
      const ClockMmioBits = ClockConfigRoot.Hardware.Clock.MmioBits;
      const TimerVector = ClockConfigRoot.Hardware.Clock.TimerVector;
      const ClockLine = ClockConfigRoot.Hardware.Clock.IrqLine;
      const ClockBaseBytes = WindowRoot.Hardware.Clock.BarBaseBytes;
      const ClockBarBytes = WindowRoot.Hardware.Clock.BarSizeBytes;
      const TimerRegister = RegisterRoot.Hardware.Clock.TimerRegister;
      const TimerCommand = CommandRoot.Hardware.Clock.TimerCommand;
      const TimerStatus = StatusRoot.Hardware.Clock.TimerStatus;
      const EntropyBaseBytes = EntropyRoot.Hardware.Entropy.BarBaseBytes;
      const EntropyBarBytes = EntropyRoot.Hardware.Entropy.BarSizeBytes;
      const RegBlockOffset = EntropyRoot.Hardware.Entropy.RegBlockOffset;
      const FifoWords = EntropyRoot.Hardware.Entropy.FifoWords;
      const EntropyMmioBits = EntropyRoot.Hardware.Entropy.MmioBits;
      const EntropyLine = EntropyRoot.Hardware.Entropy.IrqLine;
      const TrngRegister = TrngRegRoot.Hardware.Entropy.TrngRegister;
      const ControlBit = BitRoot.Hardware.Entropy.ControlBit;
      const StatusBit = BitRoot.Hardware.Entropy.StatusBit;
      const IrqBit = BitRoot.Hardware.Entropy.IrqBit;
      const seatClock = ClockSeatRoot.Hardware.Motherboard.seatClock;
      const clockSeatInfo = ClockSeatRoot.Hardware.Motherboard.clockSeatInfo;
      const routeClockAccess = ClockSeatRoot.Hardware.Motherboard.routeClockAccess;
      const watchClockLine = ClockLineRoot.Hardware.Motherboard.watchClockLine;
      const seatEntropy = EntropySeatRoot.Hardware.Motherboard.seatEntropy;
      const entropySeatInfo = EntropySeatRoot.Hardware.Motherboard.entropySeatInfo;
      const routeEntropyAccess = EntropySeatRoot.Hardware.Motherboard.routeEntropyAccess;
      const watchEntropyLine = EntropyLineRoot.Hardware.Motherboard.watchEntropyLine;
      const noteDeviceLevel = IrqRoot.Hardware.Cpu.noteDeviceLevel;
      const cpuIrqLineState = IrqRoot.Hardware.Cpu.cpuIrqLineState;
      const cpuIrqSnapshot = IrqRoot.Hardware.Cpu.cpuIrqSnapshot;
      const zirq1MmioRead = IrqRoot.Hardware.Cpu.zirq1MmioRead;
      const declareCoreCount = RuntimeRoot.Hardware.Cpu.declareCoreCount;
      const acceptMountedCore = RuntimeRoot.Hardware.Cpu.acceptMountedCore;
      const dropCore = RuntimeRoot.Hardware.Cpu.dropCore;
      const nativeInstallTestImage = RuntimeRoot.Hardware.Cpu.nativeInstallTestImage;
      const nativeZirqEntry = RuntimeRoot.Hardware.Cpu.nativeZirqEntry;
      const nativeTvbrSet = RuntimeRoot.Hardware.Cpu.nativeTvbrSet;
      const nativeTestSetTvbrEntry = RuntimeRoot.Hardware.Cpu.nativeTestSetTvbrEntry;
      const schedule = RuntimeRoot.Hardware.Cpu.schedule;
      const startedRun = RuntimeRoot.Hardware.Cpu.startedRun;
      const readNativeFrame = RuntimeRoot.Hardware.Cpu.readNativeFrame;
      const nativeSymbols = HeaderRoot.Hardware.Cpu.nativeSymbols;
      const CoreApBoot = ApBootRoot.Hardware.Machine.CoreApBoot;
      const keepNativeImage = NativeCoreRoot.Hardware.Cpu.runNativeOnCore;
      const checkPrefix = "[ZerOS.Hardware.Cpu.IrqDispatchCheck]";
      const GuestCore = 1;
      const CallerCore = 0;
      /** 控制器向量。线 18、线 20 按现有 ZIRQ1 从 0x20 起编。 */
      const ClockVector = 50;
      const ReseedVector = 52;
      /** 与 clkirq.mr 的 ClkIrqMark 是同一组位地址。 */
      const ClockWitness = 630120000n;
      /** 与 rng.mr 的 RngWitness::Base 是同一个位地址。 */
      const SeedWitness = 630030000n;
      const SeedWords = 10;
      const FifoAfterReseed = FifoWords - SeedWords;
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
      const quietStatus = 0;
      const clockBarBit = BigInt(ClockBaseBytes) * 8n;
      const clockBarEndBit = clockBarBit + BigInt(ClockBarBytes) * 8n;
      const entropyBarBit = BigInt(EntropyBaseBytes) * 8n;
      const entropyBarEndBit = entropyBarBit + BigInt(EntropyBarBytes) * 8n;

      /* ------------------------------------------------------------------ */
      /* 2. 报告                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 这一刀的摘要。
       * `sameLink` 只表示向量 50 和向量 52 进了同一份映像。
       * `complete` 固定为假：驱动阶段没有因此做完。
       */
      export interface IrqDispatchReport {
        readonly clockBaseBytes: number;
        readonly entropyBaseBytes: number;
        readonly clockLine: 18;
        readonly entropyLine: 20;
        readonly clockVector: 50;
        readonly reseedVector: 52;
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
        readonly fifoBefore: 64;
        readonly fifoAfter: 54;
        readonly seedWords: 10;
        readonly reseedCount: 1;
        readonly delivered: 2;
        readonly completed: 2;
        readonly eoi: 0;
        readonly lastVector: 52;
        readonly clockEntered: true;
        readonly reseedEntered: true;
        readonly seedFromData: true;
        readonly sameLink: true;
        readonly driverFinished: false;
        readonly complete: false;
        readonly seed: readonly number[];
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function clockBit(byteOffset: number): bigint {
        return BigInt(ClockBaseBytes + byteOffset) * 8n;
      }

      function entropyBit(byteOffset: number): bigint {
        return BigInt(EntropyBaseBytes + byteOffset) * 8n;
      }

      function readClock(byteOffset: number): number {
        const routed = routeClockAccess(clockBit(byteOffset), WordBytes * 8, false, 0n);
        if (!routed.hit || !routed.ok) {
          fail(`clock read missed at ${String(byteOffset)}`);
        }
        return Number(routed.value) >>> 0;
      }

      function writeClock(byteOffset: number, value: number): void {
        const routed = routeClockAccess(clockBit(byteOffset), WordBytes * 8, true, BigInt(value >>> 0));
        if (!routed.hit || !routed.ok) {
          fail(`clock write missed at ${String(byteOffset)}`);
        }
      }

      function readEntropy(byteOffset: number): number {
        const routed = routeEntropyAccess(entropyBit(byteOffset), EntropyMmioBits, false, 0n);
        if (!routed.hit || !routed.ok) {
          fail(`entropy read missed at ${String(byteOffset)}`);
        }
        return Number(routed.value) >>> 0;
      }

      function writeEntropy(byteOffset: number, value: number): void {
        const routed = routeEntropyAccess(entropyBit(byteOffset), EntropyMmioBits, true, BigInt(value));
        if (!routed.hit || !routed.ok) {
          fail(`entropy write missed at ${String(byteOffset)}`);
        }
      }

      function readPair(lo: number, hi: number): bigint {
        const low = BigInt(readClock(lo));
        const high = BigInt(readClock(hi));
        return (high << BigInt(HalfBits)) | low;
      }

      function writePair(lo: number, hi: number, value: bigint): void {
        writeClock(lo, Number(value & BigInt(U32Max)));
        writeClock(hi, Number((value >> BigInt(HalfBits)) & BigInt(U32Max)));
      }

      function lineAsserted(line: number): boolean {
        return cpuIrqLineState(line)?.asserted === true;
      }

      function rawBit(line: number): boolean {
        const raw = cpuIrqSnapshot().controller.rawStatus;
        return ((raw >>> line) & 1) === 1;
      }

      /**
       * 两条座位上的电平仍交给已经通过的 noteDeviceLevel。
       * 这里不另写一条登记或拉高的路径。
       */
      function followSeats(): void {
        watchClockLine((line, high): void => {
          const noted = noteDeviceLevel(line, high);
          if (!noted.ok) {
            fail(`ZIRQ did not take clock line ${String(line)} (${noted.code})`);
          }
        });
        watchEntropyLine((line, high): void => {
          const noted = noteDeviceLevel(line, high);
          if (!noted.ok) {
            fail(`ZIRQ did not take entropy line ${String(line)} (${noted.code})`);
          }
        });
      }

      function readStoredWord(ram: ReadonlyMap<number, number>, bit: bigint): bigint {
        const start = Number(bit / 8n);
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(ram.get(start + index) ?? 0) << BigInt(index * 8);
        }
        return value;
      }

      function witnessWord(ram: ReadonlyMap<number, number>, base: bigint, index: number): bigint {
        return readStoredWord(ram, base + BigInt(index) * 64n);
      }

      /** 端口在回调里追加。直接读 length 会被收成常量 0，这里重新数一次。 */
      function wordCount(words: readonly number[]): number {
        return words.length;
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
       * 时钟窗和 trng0 的 32 位访问分别交给已经坐上的设备，其它宽度直接拒绝。
       * DATA 的每一次 32 位读都记下来，用来核对种子。
       */
      function mountRam(ordinal: number, dataWords: number[]): Map<number, number> {
        const channel = new MessageChannel();
        const ram = new Map<number, number>();
        channel.port2.onmessage = (event: MessageEvent): void => {
          const data: unknown = event.data as unknown;
          answerCore(channel.port2, ram, dataWords, data);
        };
        channel.port2.start();
        acceptMountedCore(ordinal, channel.port1);
        return ram;
      }

      function postCore(port: MessagePort, message: Record<string, unknown>): void {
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

      function overlaps(bit: bigint, length: number, start: bigint, end: bigint): boolean {
        if (bit < 0n || length < 1) {
          return false;
        }
        const stop = bit + BigInt(length) * 8n;
        return bit < end && stop > start;
      }

      function oneWord(bit: bigint, length: number, start: bigint, end: bigint): boolean {
        return length === 4 && bit % 32n === 0n && bit >= start && bit + 32n <= end;
      }

      function readVisible(
        ram: ReadonlyMap<number, number>,
        dataWords: number[],
        bit: bigint,
        length: number,
      ): Uint8Array | string {
        if (overlaps(bit, length, clockBarBit, clockBarEndBit)) {
          if (!oneWord(bit, length, clockBarBit, clockBarEndBit)) {
            return "clock mmio span is not one 32-bit word";
          }
          const routed = routeClockAccess(bit, ClockMmioBits, false, 0n);
          if (!routed.hit || !routed.ok) {
            return "clock mmio read missed";
          }
          return wordBytes(Number(routed.value));
        }
        if (overlaps(bit, length, entropyBarBit, entropyBarEndBit)) {
          if (!oneWord(bit, length, entropyBarBit, entropyBarEndBit)) {
            return "entropy mmio span is not one 32-bit word";
          }
          const routed = routeEntropyAccess(bit, EntropyMmioBits, false, 0n);
          if (!routed.hit || !routed.ok) {
            return "entropy mmio read missed";
          }
          const word = Number(routed.value) >>> 0;
          if (bit === entropyBit(RegBlockOffset + TrngRegister.Data)) {
            dataWords.push(word);
          }
          return wordBytes(word);
        }
        return readRam(ram, bit, length);
      }

      function writeVisible(ram: Map<number, number>, bit: bigint, bytes: Uint8Array): string | null {
        if (overlaps(bit, bytes.length, clockBarBit, clockBarEndBit)) {
          if (!oneWord(bit, bytes.length, clockBarBit, clockBarEndBit)) {
            return "clock mmio span is not one 32-bit word";
          }
          const value = (bytes[0] ?? 0)
            + ((bytes[1] ?? 0) * 256)
            + ((bytes[2] ?? 0) * 65536)
            + ((bytes[3] ?? 0) * 16777216);
          const routed = routeClockAccess(bit, ClockMmioBits, true, BigInt(value >>> 0));
          if (!routed.hit || !routed.ok) {
            return "clock mmio write missed";
          }
          return null;
        }
        if (overlaps(bit, bytes.length, entropyBarBit, entropyBarEndBit)) {
          if (!oneWord(bit, bytes.length, entropyBarBit, entropyBarEndBit)) {
            return "entropy mmio span is not one 32-bit word";
          }
          const value = (bytes[0] ?? 0)
            + ((bytes[1] ?? 0) * 256)
            + ((bytes[2] ?? 0) * 65536)
            + ((bytes[3] ?? 0) * 16777216);
          const routed = routeEntropyAccess(bit, EntropyMmioBits, true, BigInt(value >>> 0));
          if (!routed.hit || !routed.ok) {
            return "entropy mmio write missed";
          }
          return null;
        }
        writeRam(ram, bit, bytes);
        return null;
      }

      function answerCore(port: MessagePort, ram: Map<number, number>, dataWords: number[], data: unknown): void {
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
          const visible = readVisible(ram, dataWords, address, length);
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
            reject(new Error(`${checkPrefix} dispatch entry timed out`));
          }, ms);
        });
      }

      /* ------------------------------------------------------------------ */
      /* 4. runIrqDispatchCheck                                              */
      /* ------------------------------------------------------------------ */

      /**
       * 先核对已经通过的期限状态，再让同一份入口在两条线为高时各进一次。
       * 线号较小的先成为外层。另一条电平线还挂着，所以会嵌进这一层，maxNest 是 2。
       * 内层后投递，返回后 lastVector 是 52。两条都返回后 nest 回到 0。重播种仍只弹出 10 个字。
       */
      export async function runIrqDispatchCheck(image: Uint8Array): Promise<IrqDispatchReport> {
        void keepNativeImage;
        const symbols = nativeSymbols(image);
        if (symbols === null) {
          fail("dispatch image has no symbol table");
        }
        const entryCount = symbols.filter((item) => item.name === "zirqTrapEntry").length;
        const clockExport = symbols.some((item) => item.name === "clkIrqAccount");
        const reseedExport = symbols.some((item) => item.name === "rngIrqReseed");
        if (entryCount !== 1 || !clockExport || !reseedExport) {
          fail("same link does not export one entry plus both driver functions");
        }
        const dataWords: number[] = [];
        const mounted: number[] = [];
        let guestRam: Map<number, number> | null = null;
        try {
          declareCoreCount(8);
          mountRam(CallerCore, dataWords);
          mounted.push(CallerCore);
          guestRam = mountRam(GuestCore, dataWords);
          mounted.push(GuestCore);
          /* (1) 先听两条座位，再坐设备。初始低电平只登记，不另拉高。 */
          followSeats();
          const zirq = zirq1MmioRead(ZirqMagicBits, WordBytes * 8, false);
          if (!zirq.hit || !zirq.ok || zirq.value !== BigInt(ZIRQ1_MAGIC_U32)) {
            fail("ZIRQ window no longer decodes by itself");
          }
          seatClock();
          seatEntropy();
          const clockInfo = clockSeatInfo();
          if (!clockInfo.seated || clockInfo.baseBytes !== ClockBaseBytes || clockInfo.barBytes !== ClockBarBytes || clockInfo.irqLine !== ClockLine) {
            fail("clock seat does not match the published window");
          }
          const entropyInfo = entropySeatInfo();
          if (!entropyInfo.seated || entropyInfo.baseBytes !== EntropyBaseBytes || entropyInfo.barBytes !== EntropyBarBytes || entropyInfo.irqLine !== EntropyLine) {
            fail("trng0 seat does not match the published BAR");
          }
          const clockVector = zirqVectorForLine(ClockLine);
          const entropyVector = zirqVectorForLine(EntropyLine);
          if (clockVector !== ClockVector || entropyVector !== ReseedVector) {
            fail("controller vectors are no longer 50 and 52");
          }
          const clockSeated = cpuIrqLineState(ClockLine);
          const entropySeated = cpuIrqLineState(EntropyLine);
          if (clockSeated === null || !clockSeated.registered || clockSeated.trigger !== "level" || clockSeated.asserted || clockSeated.vector !== clockVector) {
            fail("clock line was not registered on the existing controller");
          }
          if (entropySeated === null || !entropySeated.registered || entropySeated.trigger !== "level" || entropySeated.asserted || entropySeated.vector !== entropyVector) {
            fail("entropy line was not registered on the existing controller");
          }
          const deviceVector = readClock(TimerRegister.Vector);
          if (deviceVector !== TimerVector) {
            fail("timer vector register changed");
          }
          const wide = routeClockAccess(clockBit(TimerRegister.Magic), 64, false, 0n);
          if (!wide.hit || wide.ok) {
            fail("64-bit clock MMIO was accepted");
          }
          /* (2) 驱动还没跑。到期为 5 且线高，取消为 0 且线低，未来为 1，偏移不拉高。 */
          writePair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi, 0n);
          writeClock(TimerRegister.Command, TimerCommand.Set);
          const pastStatus = readClock(TimerRegister.Status);
          if (pastStatus !== dueStatus || !lineAsserted(ClockLine) || !rawBit(ClockLine)) {
            fail(`past deadline was not due on the clock line (${String(pastStatus)})`);
          }
          writeClock(TimerRegister.Command, TimerCommand.Cancel);
          const clearedStatus = readClock(TimerRegister.Status);
          if (clearedStatus !== quietStatus || lineAsserted(ClockLine) || rawBit(ClockLine)) {
            fail(`cancel left the clock line high (${String(clearedStatus)})`);
          }
          const sample = readPair(TimerRegister.CountLo, TimerRegister.CountHi);
          const future = sample + ClkAhead.Gap;
          writePair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi, future);
          writeClock(TimerRegister.Command, TimerCommand.Set);
          const futureStatus = readClock(TimerRegister.Status);
          if (futureStatus !== armedStatus || lineAsserted(ClockLine) || rawBit(ClockLine)) {
            fail(`future deadline raised the clock line (${String(futureStatus)})`);
          }
          writePair(TimerRegister.OffsetLo, TimerRegister.OffsetHi, ClkAhead.Offset);
          const offsetStatus = readClock(TimerRegister.Status);
          if (offsetStatus !== armedStatus || lineAsserted(ClockLine) || rawBit(ClockLine)) {
            fail(`realtime offset raised the clock line (${String(offsetStatus)})`);
          }
          const after = readPair(TimerRegister.CountLo, TimerRegister.CountHi);
          if (after >= future) {
            fail("future deadline was no longer ahead");
          }
          writeClock(TimerRegister.Command, TimerCommand.Cancel);
          if (lineAsserted(ClockLine) || rawBit(ClockLine) || readClock(TimerRegister.Status) !== quietStatus) {
            fail("cleanup cancel left the clock line high");
          }
          if (deliveredOn(GuestCore) !== quietStatus || deliveredOn(CallerCore) !== quietStatus) {
            fail("a line was delivered before the entry was published");
          }
          /* (3) 同一份入口填进 0x20..0x3F。标志沿用现有的 K-only 与每核 IRQ 栈。 */
          await nativeInstallTestImage(CallerCore, BigInt(GuestCore), image);
          const entryPc = nativeZirqEntry(GuestCore);
          if (entryPc === 0n || entryPc % 8n !== 0n) {
            fail("zirqTrapEntry was not published from the same link");
          }
          const tvbr = CoreApBoot.TvbrBaseBits(GuestCore);
          if (nativeTvbrSet(GuestCore, tvbr) !== 0) {
            fail("TVBR base was rejected");
          }
          for (let vector = 0x20; vector <= 0x3f; vector += 1) {
            const wrote = await nativeTestSetTvbrEntry(GuestCore, vector, entryPc, 3n);
            if (wrote !== 0) {
              fail(`TVBR entry ${String(vector)} was rejected`);
            }
          }
          /* (4) 两条线都先为高，再从取指边界进入这一份入口。不在这里挑选或 EOI。 */
          writePair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi, 0n);
          writeClock(TimerRegister.Command, TimerCommand.Set);
          if (readClock(TimerRegister.Status) !== dueStatus || !lineAsserted(ClockLine) || !rawBit(ClockLine)) {
            fail("clock line was not high when the entry was started");
          }
          if (readPair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi) !== 0n) {
            fail("past deadline did not stay at zero");
          }
          const block = RegBlockOffset;
          writeEntropy(block + TrngRegister.IrqMask, IrqBit.Data);
          writeEntropy(block + TrngRegister.Control, ControlBit.Enable | ControlBit.IrqEnable);
          const entropyStatus = readEntropy(block + TrngRegister.Status);
          if ((entropyStatus & StatusBit.Ready) === 0 || (entropyStatus & StatusBit.HealthFail) !== 0 || (entropyStatus & StatusBit.Error) !== 0) {
            fail("device was not ready after ENABLE");
          }
          const fifoBefore = readEntropy(block + TrngRegister.FifoLevel);
          if (fifoBefore !== FifoWords) {
            fail("DATA was not ready after ENABLE");
          }
          if (!lineAsserted(EntropyLine) || !rawBit(EntropyLine)) {
            fail("entropy line was not high when the entry was started");
          }
          if (wordCount(dataWords) !== 0) {
            fail("DATA was popped before the entry");
          }
          schedule(GuestCore);
          try {
            await Promise.race([startedRun(GuestCore), waitLimit(8000)]);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : "dispatch entry failed";
            if (message.includes("timed out")) {
              const frame = readNativeFrame(GuestCore);
              fail(`dispatch entry timed out at rip ${String(frame?.rip ?? 0n)}`);
            }
            throw error;
          }
          const clockSeen = witnessWord(guestRam, ClockWitness, 0);
          if (clockSeen === 2n) {
            fail("vector 50 did not enter the clock accounting");
          }
          if (clockSeen !== 1n) {
            fail(`clock accounting recorded ${clockSeen.toString()}`);
          }
          const notedLine = witnessWord(guestRam, ClockWitness, 1);
          const notedStatus = witnessWord(guestRam, ClockWitness, 2);
          const notedDeadline = witnessWord(guestRam, ClockWitness, 3);
          const notedCount = witnessWord(guestRam, ClockWitness, 4);
          if (notedLine !== 18n || notedStatus !== 5n || notedDeadline !== 0n || notedCount !== 1n) {
            fail(`clock record was line=${notedLine.toString()} status=${notedStatus.toString()} deadline=${notedDeadline.toString()} count=${notedCount.toString()}`);
          }
          const statusAfterEntry = readClock(TimerRegister.Status);
          const deadlineAfterEntry = readPair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi);
          if (statusAfterEntry !== dueStatus || deadlineAfterEntry !== 0n) {
            fail(`handler drained the clock (${String(statusAfterEntry)} deadline ${deadlineAfterEntry.toString()})`);
          }
          if (readClock(TimerRegister.Vector) !== TimerVector) {
            fail("handler wrote the protocol vector");
          }
          const seedMark = witnessWord(guestRam, SeedWitness, 0);
          if (seedMark === 2n) {
            fail("vector 52 did not enter the reseed");
          }
          if (seedMark === 0n) {
            fail("reseed witness was not written");
          }
          const seedResult = witnessWord(guestRam, SeedWitness, 1);
          const reseedCount = witnessWord(guestRam, SeedWitness, 2);
          const ready = witnessWord(guestRam, SeedWitness, 3);
          const health = witnessWord(guestRam, SeedWitness, 4);
          if (seedMark !== 1n || seedResult !== 0n || reseedCount !== 1n || ready !== 1n || health !== 1n) {
            fail(`reseed did not succeed (mark=${seedMark.toString()} result=${seedResult.toString()} count=${reseedCount.toString()} ready=${ready.toString()} health=${health.toString()})`);
          }
          if (wordCount(dataWords) !== SeedWords) {
            fail(`DATA pops were ${String(wordCount(dataWords))}, not the 10 seed words`);
          }
          const seed: number[] = [];
          let allZero = true;
          for (let index = 0; index < SeedWords; index += 1) {
            const stored = witnessWord(guestRam, SeedWitness, 5 + index);
            const popped = dataWords[index] ?? 0;
            if (stored !== BigInt(popped)) {
              fail(`seed word ${String(index)} was ${stored.toString()} but DATA popped ${String(popped)}`);
            }
            if (popped !== 0) {
              allZero = false;
            }
            seed.push(popped);
          }
          if (allZero) {
            fail("seed words were zeros from the page cache");
          }
          const fifoAfter = readEntropy(block + TrngRegister.FifoLevel);
          if (fifoAfter !== FifoAfterReseed) {
            fail(`FIFO level after reseed was ${String(fifoAfter)}, not 54`);
          }
          const snap = cpuIrqSnapshot();
          const cpu = snap.cpus.find((item) => item.cpu === GuestCore);
          const bothEntered = cpu?.delivered === 2
            && cpu.completed === 2
            && cpu.eoi === 0
            && cpu.nest === 0
            && cpu.lastVector === ReseedVector
            && cpu.maxNest === 2;
          if (!bothEntered) {
            fail(`both vectors did not complete (delivered=${String(cpu?.delivered ?? -1)} completed=${String(cpu?.completed ?? -1)} eoi=${String(cpu?.eoi ?? -1)} vector=${String(cpu?.lastVector ?? -1)} nest=${String(cpu?.nest ?? -1)} maxNest=${String(cpu?.maxNest ?? -1)})`);
          }
          /* (5) 两条都已经返回。取消留在核对之后，入口里没有做。 */
          writeClock(TimerRegister.Command, TimerCommand.Cancel);
          const dropped = cpuIrqLineState(ClockLine);
          if (dropped === null || dropped.asserted || rawBit(ClockLine) || readClock(TimerRegister.Status) !== quietStatus) {
            fail("cancel after the entry left the clock line high");
          }
          if (deliveredOn(GuestCore) !== 2) {
            fail("cancel delivered another vector");
          }
          return {
            clockBaseBytes: ClockBaseBytes,
            entropyBaseBytes: EntropyBaseBytes,
            clockLine: 18,
            entropyLine: 20,
            clockVector: 50,
            reseedVector: 52,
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
            fifoBefore: 64,
            fifoAfter: 54,
            seedWords: 10,
            reseedCount: 1,
            delivered: 2,
            completed: 2,
            eoi: 0,
            lastVector: 52,
            clockEntered: true,
            reseedEntered: true,
            seedFromData: true,
            sameLink: true,
            driverFinished: false,
            complete: false,
            seed,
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
