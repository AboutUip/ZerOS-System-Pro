/**
 * @module ZerOS.Hardware.Cpu.ClkDeadlineCheck
 * @description 客程序设置绝对期限并读回到点状态
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 坐上已经落地的时钟窗，让原生 32 位读写打到比较器。
 * 期限已经在单调时间前面时，状态带 Pending。还在后面时只有 Armed。
 * 取消之后，时间仍在旧期限后面，状态也不再带 Pending。
 * 实时钟偏移越过尚未到期的期限时，状态仍不到点。
 * 不向 CPU 投递向量，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 与客程序对齐的常量
 *   3. runClkDeadlineCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ClockConfigRoot } from "../../Clock/Config/ClockConfig";
import { ZerOS as WindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as RegisterRoot } from "../../Clock/Enum/TimerRegister";
import { ZerOS as CommandRoot } from "../../Clock/Enum/TimerCommand";
import { ZerOS as StatusRoot } from "../../Clock/Enum/TimerStatus";
import { ZerOS as HostRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as EntropyRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as SeatRoot } from "../../Motherboard/Seat/ClockSeat";
import { ZerOS as NativeRegisterRoot } from "../Enum/NativeRegister";
import { ZerOS as NativeRoot } from "../Native/NativeRun";
import { ZerOS as GateRoot } from "../Native/ClkGate";
import { ZerOS as TrngGateRoot } from "../Native/TrngGate";
import { ZerOS as StateRoot } from "../Structure/NativeState";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const WordBytes = ClockConfigRoot.Hardware.Clock.WordBytes;
      const ZclkMagic = ClockConfigRoot.Hardware.Clock.ZclkMagic;
      const BarBaseBytes = WindowRoot.Hardware.Clock.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Clock.BarSizeBytes;
      const NativePageBytes = WindowRoot.Hardware.Clock.NativePageBytes;
      const TimerRegister = RegisterRoot.Hardware.Clock.TimerRegister;
      const TimerCommand = CommandRoot.Hardware.Clock.TimerCommand;
      const TimerStatus = StatusRoot.Hardware.Clock.TimerStatus;
      const nowNs = HostRoot.Hardware.Clock.nowNs;
      const TrngBaseBytes = EntropyRoot.Hardware.Entropy.BarBaseBytes;
      const TrngSizeBytes = EntropyRoot.Hardware.Entropy.BarSizeBytes;
      const seatClock = SeatRoot.Hardware.Motherboard.seatClock;
      const routeClockAccess = SeatRoot.Hardware.Motherboard.routeClockAccess;
      const routeClockSpanRead = SeatRoot.Hardware.Motherboard.routeClockSpanRead;
      const routeClockSpanWrite = SeatRoot.Hardware.Motherboard.routeClockSpanWrite;
      const NativeRax = NativeRegisterRoot.Hardware.Cpu.NativeRax;
      const stepNative = NativeRoot.Hardware.Cpu.stepNative;
      const isNativeMiss = NativeRoot.Hardware.Cpu.isNativeMiss;
      const nativeFaultDetail = NativeRoot.Hardware.Cpu.nativeFaultDetail;
      const createClkGate = GateRoot.Hardware.Cpu.createClkGate;
      const splitAroundClk = GateRoot.Hardware.Cpu.splitAroundClk;
      const clkOctet = GateRoot.Hardware.Cpu.clkOctet;
      const splitAroundTrng = TrngGateRoot.Hardware.Cpu.splitAroundTrng;
      const freshNativeState = StateRoot.Hardware.Cpu.freshNativeState;
      const checkPrefix = "[ZerOS.Hardware.Cpu.ClkDeadlineCheck]";

      /* ------------------------------------------------------------------ */
      /* 2. 与客程序对齐的常量                                               */
      /* ------------------------------------------------------------------ */

      /** 映像头之后的第一条指令。12 个八位组是 96 位。 */
      const entryBit = 96n;
      /**
       * 和 ClkDeadline.obr 的 ClkMark 相同。
       * 这些字都是位地址，相邻隔 64 位，不落在时钟窗里。
       */
      const ClkMark = {
        MonoFirst: 630096000n,
        PastDeadline: 630096064n,
        PastStatus: 630096128n,
        DueDeadline: 630096192n,
        ClearedStatus: 630096256n,
        KeptDeadline: 630096320n,
        MonoSample: 630096384n,
        FutureDeadline: 630096448n,
        FutureRead: 630096512n,
        FutureStatus: 630096576n,
        OffsetStatus: 630096640n,
        MonoAfter: 630096704n,
      } as const;
      /** 和 ClkDeadline.obr 的 ClkAhead 相同。Gap 是六十秒，Offset 是一小时。 */
      const ClkAhead = {
        Gap: 60000000000n,
        Offset: 3600000000000n,
      } as const;
      /** 和 ClkDeadline.obr 的 ClkDeadlineProbe 相同。0 是通过。 */
      const ClkDeadlineProbe = {
        Pass: 0n,
        Closed: 1n,
        NotAhead: 2n,
        PastMismatch: 3n,
        PastQuiet: 4n,
        DueMoved: 5n,
        CancelHeld: 6n,
        KeptMoved: 7n,
        FutureMismatch: 8n,
        FutureEarly: 9n,
        OffsetSplit: 10n,
        OffsetEarly: 11n,
        Overran: 12n,
      } as const;
      const stepLimit = 400000;
      const dueStatus = TimerStatus.Armed | TimerStatus.Pending;
      const armedStatus = TimerStatus.Armed;

      /**
       * 这一刀的摘要。
       * `complete` 保持假：向量还没有接到客程序，驱动阶段也还没有做完。
       */
      export interface ClkDeadlineReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly reads: number;
        readonly writes: number;
        readonly monoFirst: string;
        readonly pastDeadline: string;
        readonly pastStatus: string;
        readonly dueDeadline: string;
        readonly clearedStatus: string;
        readonly keptDeadline: string;
        readonly monoSample: string;
        readonly futureDeadline: string;
        readonly futureRead: string;
        readonly futureStatus: string;
        readonly offsetStatus: string;
        readonly monoAfter: string;
        readonly offset: string;
        readonly pastDue: true;
        readonly cancelQuiet: true;
        readonly futureHeld: true;
        readonly futureQuiet: true;
        readonly offsetQuiet: true;
        readonly vectors: 0;
        readonly pageExcluded: true;
        readonly widthFault: true;
        readonly trngSeparated: true;
        readonly rax: 0;
        readonly complete: false;
      }

      interface ClkAccess {
        readonly kind: "read" | "write";
        readonly offset: number;
        readonly word: number;
      }

      interface ExpectedAccess {
        readonly kind: "read" | "write";
        readonly offset: number;
      }

      interface GuestSamples {
        readonly rax: bigint;
        readonly accesses: readonly ClkAccess[];
        readonly monoFirst: bigint;
        readonly pastDeadline: bigint;
        readonly pastStatus: bigint;
        readonly dueDeadline: bigint;
        readonly clearedStatus: bigint;
        readonly keptDeadline: bigint;
        readonly monoSample: bigint;
        readonly futureDeadline: bigint;
        readonly futureRead: bigint;
        readonly futureStatus: bigint;
        readonly offsetStatus: bigint;
        readonly monoAfter: bigint;
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function bitOf(byteOffset: number): bigint {
        return BigInt(BarBaseBytes + byteOffset) * 8n;
      }

      function expectRead(offset: number): ExpectedAccess {
        return { kind: "read", offset };
      }

      function expectWrite(offset: number): ExpectedAccess {
        return { kind: "write", offset };
      }

      function identify(): readonly ExpectedAccess[] {
        return [
          expectRead(TimerRegister.Magic),
          expectRead(TimerRegister.Version),
        ];
      }

      function mono(): readonly ExpectedAccess[] {
        return [
          ...identify(),
          expectRead(TimerRegister.CountLo),
          expectRead(TimerRegister.CountHi),
        ];
      }

      function program(): readonly ExpectedAccess[] {
        return [
          ...identify(),
          expectWrite(TimerRegister.DeadlineLo),
          expectWrite(TimerRegister.DeadlineHi),
          expectWrite(TimerRegister.Command),
        ];
      }

      function readDeadline(): readonly ExpectedAccess[] {
        return [
          ...identify(),
          expectRead(TimerRegister.DeadlineLo),
          expectRead(TimerRegister.DeadlineHi),
        ];
      }

      function status(): readonly ExpectedAccess[] {
        return [
          ...identify(),
          expectRead(TimerRegister.Status),
        ];
      }

      function cancel(): readonly ExpectedAccess[] {
        return [
          ...identify(),
          expectWrite(TimerRegister.Command),
        ];
      }

      /**
       * 先认窗口，再写两个半字和 Set。读回是另一次认窗口加两个半字。
       * 取消只写 Cancel。偏移两个半字不经过认窗口，因为客程序直接写寄存器。
       */
      function expectedAccess(): readonly ExpectedAccess[] {
        return [
          ...mono(),
          ...program(),
          ...readDeadline(),
          ...status(),
          ...readDeadline(),
          ...cancel(),
          ...status(),
          ...readDeadline(),
          ...mono(),
          ...program(),
          ...readDeadline(),
          ...status(),
          expectWrite(TimerRegister.OffsetLo),
          expectWrite(TimerRegister.OffsetHi),
          ...status(),
          ...mono(),
        ];
      }

      function formatAccess(accesses: readonly ClkAccess[]): string {
        const parts: string[] = [];
        for (const access of accesses) {
          const kind = access.kind === "read" ? "r" : "w";
          parts.push(`${kind}${String(access.offset)}`);
        }
        return parts.join(",");
      }

      function wordOf(bytes: Uint8Array): number {
        return ((bytes[0] ?? 0)
          + ((bytes[1] ?? 0) * 256)
          + ((bytes[2] ?? 0) * 65536)
          + ((bytes[3] ?? 0) * 16777216)) >>> 0;
      }

      function joinHalves(lo: number, hi: number): bigint {
        return (BigInt(hi) << 32n) | BigInt(lo);
      }

      /**
       * 页缓存若盖住这一窗，整段会把计数读成 0。
       * 拆开之后两边仍是普通内存，窗本身不在任何一段里。
       */
      function checkPageExcluded(): void {
        if (!clkOctet(BarBaseBytes) || !clkOctet(BarBaseBytes + BarSizeBytes - 1)) {
          fail("clock window endpoints were not excluded");
        }
        if (clkOctet(BarBaseBytes - 1) || clkOctet(BarBaseBytes + BarSizeBytes)) {
          fail("bytes outside the clock window were treated as registers");
        }
        const page = BarBaseBytes - (BarBaseBytes % NativePageBytes);
        const pieces = splitAroundClk(page, NativePageBytes);
        if (pieces === null) {
          fail("the native page was not split around the clock");
        }
        let covered = 0;
        for (const piece of pieces) {
          const end = piece.start + piece.count;
          if (piece.start < BarBaseBytes + BarSizeBytes && end > BarBaseBytes) {
            fail("a page fill still covered the clock");
          }
          covered += piece.count;
        }
        if (covered !== NativePageBytes - BarSizeBytes) {
          fail("page split dropped ordinary bytes");
        }
      }

      /**
       * trng0 那一页的拆分仍只躲开 trng0。
       * 时钟在下一页，所以这条旧拆分碰不到时钟，也不必改 DATA 弹出。
       */
      function checkTrngSeparated(): void {
        const trngPage = TrngBaseBytes - (TrngBaseBytes % NativePageBytes);
        const pieces = splitAroundTrng(trngPage, NativePageBytes);
        if (pieces === null) {
          fail("trng page fill was not split");
        }
        const clockEnd = BarBaseBytes + BarSizeBytes;
        const trngEnd = TrngBaseBytes + TrngSizeBytes;
        for (const piece of pieces) {
          const end = piece.start + piece.count;
          if (piece.start < clockEnd && end > BarBaseBytes) {
            fail("trng page fill covers the clock window");
          }
          if (piece.start < trngEnd && end > TrngBaseBytes) {
            fail("trng page fill still covers trng0");
          }
        }
        const clockPage = BarBaseBytes - (BarBaseBytes % NativePageBytes);
        if (splitAroundTrng(clockPage, NativePageBytes) !== null) {
          fail("clock page was treated as trng0");
        }
      }

      function containsImmediate(image: Uint8Array, value: bigint): boolean {
        const bytes: number[] = [];
        let rest = value;
        for (let index = 0; index < 8; index += 1) {
          bytes.push(Number(rest & 0xffn));
          rest >>= 8n;
        }
        for (let index = 0; index + 8 <= image.length; index += 1) {
          let same = true;
          for (let step = 0; step < 8; step += 1) {
            if ((image[index + step] ?? -1) !== bytes[step]) {
              same = false;
              break;
            }
          }
          if (same) {
            return true;
          }
        }
        return false;
      }

      function readStored(ram: ReadonlyMap<number, number>, bit: bigint): bigint {
        const start = Number(bit / 8n);
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(ram.get(start + index) ?? 0) << BigInt(index * 8);
        }
        return value;
      }

      function allowedWrite(offset: number): boolean {
        return offset === TimerRegister.DeadlineLo
          || offset === TimerRegister.DeadlineHi
          || offset === TimerRegister.Command
          || offset === TimerRegister.OffsetLo
          || offset === TimerRegister.OffsetHi;
      }

      /**
       * 跑已经编好的客程序。
       * 普通字节走调用方的表。时钟窗的 32 位读写交给设备。
       * 写只接受期限、命令和偏移。向量寄存器不在这条路上。
       */
      async function runGuest(image: Uint8Array): Promise<GuestSamples> {
        const ram = new Map<number, number>();
        for (let index = 0; index < image.length; index += 1) {
          ram.set(index, image[index] ?? 0);
        }
        const accesses: ClkAccess[] = [];
        const gate = createClkGate();
        const state = freshNativeState(entryBit);
        const port: StateRoot.Hardware.Cpu.NativeOctetPort = {
          limitBit: 1n << 48n,
          load(bit: bigint): number {
            const index = Number(bit / 8n);
            if (!Number.isSafeInteger(index) || index < 0) {
              fail("load address is not a byte");
            }
            if (clkOctet(index)) {
              fail("clock octet was read through the page cache");
            }
            return ram.get(index) ?? 0;
          },
          store(bit: bigint, value: number): void {
            const index = Number(bit / 8n);
            if (!Number.isSafeInteger(index) || index < 0) {
              fail("store address is not a byte");
            }
            if (clkOctet(index)) {
              fail("clock octet was stored through the page cache");
            }
            ram.set(index, value & 0xff);
          },
          loadWide(bit: bigint, count: number) {
            return gate.loadWide(bit, count);
          },
          storeWide(bit: bigint, count: number, value: bigint) {
            return gate.storeWide(bit, count, value);
          },
        };
        let steps = 0;
        let stopped = false;
        while (steps < stepLimit && !stopped) {
          steps += 1;
          try {
            const outcome = stepNative(state, port);
            if (outcome === "halt") {
              stopped = true;
              break;
            }
            if (outcome === "fault") {
              fail(`guest instruction faulted: ${nativeFaultDetail()}`);
            }
            if (outcome !== "cont") {
              fail("guest left the instruction stream");
            }
          } catch (error: unknown) {
            if (!isNativeMiss(error)) {
              throw error;
            }
            const served = await gate.finish(
              error.bit,
              (address, length): Promise<Uint8Array> => {
                if (length !== WordBytes) {
                  fail("register read was not 32 bits");
                }
                const read = routeClockSpanRead(address, length) ?? new Uint8Array(0);
                if (read.length !== WordBytes) {
                  fail("register read missed the device");
                }
                accesses.push({
                  kind: "read",
                  offset: Number(address / 8n) - BarBaseBytes,
                  word: wordOf(read),
                });
                return Promise.resolve(read);
              },
              (address, written): Promise<void> => {
                if (written.length !== WordBytes) {
                  fail("register write was not 32 bits");
                }
                const offset = Number(address / 8n) - BarBaseBytes;
                if (!allowedWrite(offset)) {
                  fail(`clock window write was not a deadline, command, or offset (${String(offset)})`);
                }
                accesses.push({ kind: "write", offset, word: wordOf(written) });
                if (!routeClockSpanWrite(address, written)) {
                  fail("register write missed the device");
                }
                return Promise.resolve();
              },
            );
            if (!served) {
              fail("MMIO miss was not a 32-bit register");
            }
          }
        }
        if (!stopped) {
          fail("guest did not halt");
        }
        const rax = state.reg[NativeRax] ?? 0n;
        return {
          rax,
          accesses,
          monoFirst: readStored(ram, ClkMark.MonoFirst),
          pastDeadline: readStored(ram, ClkMark.PastDeadline),
          pastStatus: readStored(ram, ClkMark.PastStatus),
          dueDeadline: readStored(ram, ClkMark.DueDeadline),
          clearedStatus: readStored(ram, ClkMark.ClearedStatus),
          keptDeadline: readStored(ram, ClkMark.KeptDeadline),
          monoSample: readStored(ram, ClkMark.MonoSample),
          futureDeadline: readStored(ram, ClkMark.FutureDeadline),
          futureRead: readStored(ram, ClkMark.FutureRead),
          futureStatus: readStored(ram, ClkMark.FutureStatus),
          offsetStatus: readStored(ram, ClkMark.OffsetStatus),
          monoAfter: readStored(ram, ClkMark.MonoAfter),
        };
      }

      function checkScript(accesses: readonly ClkAccess[]): void {
        const expected = expectedAccess();
        if (accesses.length !== expected.length) {
          fail(`clock access left the deadline order (${formatAccess(accesses)})`);
        }
        for (let index = 0; index < expected.length; index += 1) {
          const actual = accesses[index];
          const want = expected[index];
          if (actual === undefined || want === undefined) {
            fail(`clock access left the deadline order (${formatAccess(accesses)})`);
          }
          if (actual.kind !== want.kind || actual.offset !== want.offset) {
            fail(`clock access left the deadline order (${formatAccess(accesses)})`);
          }
        }
      }

      function words(accesses: readonly ClkAccess[], kind: "read" | "write", offset: number): number[] {
        const found: number[] = [];
        for (const access of accesses) {
          if (access.kind === kind && access.offset === offset) {
            found.push(access.word);
          }
        }
        return found;
      }

      function pairAt(lo: readonly number[], hi: readonly number[], index: number, label: string): bigint {
        const low = lo[index];
        const high = hi[index];
        if (low === undefined || high === undefined) {
          fail(`${label} half is missing`);
        }
        return joinHalves(low, high);
      }

      function requireWord(values: readonly number[], index: number, label: string): number {
        const value = values[index];
        if (value === undefined) {
          fail(`${label} is missing`);
        }
        return value;
      }

      function probeName(code: bigint): string {
        if (code === ClkDeadlineProbe.Closed) {
          return "closed";
        }
        if (code === ClkDeadlineProbe.NotAhead) {
          return "monotonic sample was not ahead of zero";
        }
        if (code === ClkDeadlineProbe.PastMismatch) {
          return "past deadline did not read back as zero";
        }
        if (code === ClkDeadlineProbe.PastQuiet) {
          return "past deadline was not due";
        }
        if (code === ClkDeadlineProbe.DueMoved) {
          return "observing the deadline moved it";
        }
        if (code === ClkDeadlineProbe.CancelHeld) {
          return "cancel still reported the deadline";
        }
        if (code === ClkDeadlineProbe.KeptMoved) {
          return "cancel changed the stored deadline";
        }
        if (code === ClkDeadlineProbe.FutureMismatch) {
          return "future deadline did not read back";
        }
        if (code === ClkDeadlineProbe.FutureEarly) {
          return "future deadline was already due";
        }
        if (code === ClkDeadlineProbe.OffsetSplit) {
          return "offset halves did not rebuild";
        }
        if (code === ClkDeadlineProbe.OffsetEarly) {
          return "realtime offset made the deadline due";
        }
        if (code === ClkDeadlineProbe.Overran) {
          return "monotonic time reached the future deadline";
        }
        return "unknown";
      }

      /**
       * 设备读回的半字必须和客程序留下的数相同。
       * 这样驱动返回的是寄存器里的期限和状态，不是自己记住的一份。
       */
      function checkDevice(guest: GuestSamples, before: bigint, after: bigint): bigint {
        if (guest.rax !== ClkDeadlineProbe.Pass) {
          fail(`guest rejected the deadline (${guest.rax.toString()} ${probeName(guest.rax)})`);
        }
        const countsLo = words(guest.accesses, "read", TimerRegister.CountLo);
        const countsHi = words(guest.accesses, "read", TimerRegister.CountHi);
        const deadlinesLo = words(guest.accesses, "read", TimerRegister.DeadlineLo);
        const deadlinesHi = words(guest.accesses, "read", TimerRegister.DeadlineHi);
        const deadlineWritesLo = words(guest.accesses, "write", TimerRegister.DeadlineLo);
        const deadlineWritesHi = words(guest.accesses, "write", TimerRegister.DeadlineHi);
        const commands = words(guest.accesses, "write", TimerRegister.Command);
        const statuses = words(guest.accesses, "read", TimerRegister.Status);
        const offsetLo = words(guest.accesses, "write", TimerRegister.OffsetLo);
        const offsetHi = words(guest.accesses, "write", TimerRegister.OffsetHi);
        const monoFirst = pairAt(countsLo, countsHi, 0, "first monotonic");
        const monoSample = pairAt(countsLo, countsHi, 1, "sampled monotonic");
        const monoAfter = pairAt(countsLo, countsHi, 2, "later monotonic");
        const pastRead = pairAt(deadlinesLo, deadlinesHi, 0, "past deadline");
        const dueRead = pairAt(deadlinesLo, deadlinesHi, 1, "due deadline");
        const keptRead = pairAt(deadlinesLo, deadlinesHi, 2, "kept deadline");
        const futureDevice = pairAt(deadlinesLo, deadlinesHi, 3, "future deadline");
        const pastWrite = pairAt(deadlineWritesLo, deadlineWritesHi, 0, "past program");
        const futureWrite = pairAt(deadlineWritesLo, deadlineWritesHi, 1, "future program");
        const pastStatus = requireWord(statuses, 0, "past status");
        const clearedStatus = requireWord(statuses, 1, "cleared status");
        const futureStatus = requireWord(statuses, 2, "future status");
        const offsetStatus = requireWord(statuses, 3, "offset status");
        const firstCommand = requireWord(commands, 0, "first command");
        const cancelCommand = requireWord(commands, 1, "cancel command");
        const secondCommand = requireWord(commands, 2, "second command");
        const writtenOffset = joinHalves(
          requireWord(offsetLo, 0, "offset low"),
          requireWord(offsetHi, 0, "offset high"),
        );
        if (monoFirst !== guest.monoFirst || monoSample !== guest.monoSample || monoAfter !== guest.monoAfter) {
          fail("driver monotonic read did not match the device");
        }
        if (pastRead !== guest.pastDeadline || dueRead !== guest.dueDeadline || keptRead !== guest.keptDeadline || futureDevice !== guest.futureRead) {
          fail("driver deadline read did not match the device");
        }
        if (BigInt(pastStatus) !== guest.pastStatus || BigInt(clearedStatus) !== guest.clearedStatus || BigInt(futureStatus) !== guest.futureStatus || BigInt(offsetStatus) !== guest.offsetStatus) {
          fail("driver status read did not match the device");
        }
        if (after < before) {
          fail("host clock went backward");
        }
        if (monoFirst < before || monoFirst > after || monoSample < monoFirst || monoSample > after || monoAfter < monoSample || monoAfter > after) {
          fail(`monotonic sample left the host clock (${before.toString()} ${monoFirst.toString()} ${monoSample.toString()} ${monoAfter.toString()} ${after.toString()})`);
        }
        if (monoFirst <= 0n) {
          fail("monotonic sample was not ahead of the zero deadline");
        }
        if (pastWrite !== 0n || pastRead !== 0n || dueRead !== 0n || keptRead !== 0n) {
          fail(`zero deadline was not stored (${pastWrite.toString()} ${pastRead.toString()} ${dueRead.toString()} ${keptRead.toString()})`);
        }
        if (pastStatus !== dueStatus) {
          fail(`past deadline was not due (${String(pastStatus)})`);
        }
        if (clearedStatus !== 0) {
          fail(`cancel still reported the deadline (${String(clearedStatus)})`);
        }
        const future = monoSample + ClkAhead.Gap;
        if (guest.futureDeadline !== future || futureWrite !== future || futureDevice !== future) {
          fail(`future deadline was not stored (${guest.futureDeadline.toString()} ${futureWrite.toString()} ${futureDevice.toString()} ${future.toString()})`);
        }
        if (future <= after || monoAfter >= future) {
          fail(`future deadline was not still ahead (${future.toString()} ${monoAfter.toString()} ${after.toString()})`);
        }
        if (futureStatus !== armedStatus || offsetStatus !== armedStatus) {
          fail(`future deadline reported early (${String(futureStatus)} ${String(offsetStatus)})`);
        }
        /* 偏移是一小时，期限只在采样点之后六十秒。
           运行时再核对这份偏移比整段测试还长，实时钟已经越过期限，单调钟还没有。 */
        if (writtenOffset !== ClkAhead.Offset || writtenOffset <= after - before) {
          fail(`realtime offset did not pass the future deadline (${writtenOffset.toString()})`);
        }
        if (firstCommand !== TimerCommand.Set || cancelCommand !== TimerCommand.Cancel || secondCommand !== TimerCommand.Set) {
          fail(`deadline command was not set then cancel (${String(firstCommand)} ${String(cancelCommand)} ${String(secondCommand)})`);
        }
        for (const access of guest.accesses) {
          if (access.offset === TimerRegister.Vector) {
            fail("vector register was touched");
          }
        }
        return writtenOffset;
      }

      /**
       * 坐上时钟，让客程序写下已经过去的期限和还在后面的期限。
       * 这一进程里的座位不会在中途换成另一只钟。比较器从上电的 tickless 开始。
       */
      export async function runClkDeadlineCheck(image: Uint8Array): Promise<ClkDeadlineReport> {
        if (image.length < 12 || image[0] !== 0x5a || image[1] !== 0x4e || image[2] !== 0x42 || image[3] !== 0x31) {
          fail("guest image is not ZNB1");
        }
        const barBit = BigInt(BarBaseBytes) * 8n;
        if (!containsImmediate(image, barBit)) {
          fail("guest image did not keep the clock bit address");
        }
        checkPageExcluded();
        checkTrngSeparated();
        seatClock();
        const wide = createClkGate().loadWide(bitOf(TimerRegister.Magic), 8);
        if (wide === null || wide.ok) {
          fail("64-bit MMIO was accepted");
        }
        const routed = routeClockAccess(bitOf(TimerRegister.Magic), 64, false, 0n);
        if (!routed.hit || routed.ok) {
          fail("64-bit MMIO was accepted");
        }
        const magic = routeClockAccess(bitOf(TimerRegister.Magic), 32, false, 0n);
        if (!magic.hit || !magic.ok || magic.value !== BigInt(ZclkMagic)) {
          fail("clock magic was not ZCLK");
        }
        const before = nowNs();
        const guest = await runGuest(image);
        const after = nowNs();
        checkScript(guest.accesses);
        const offset = checkDevice(guest, before, after);
        let reads = 0;
        let writes = 0;
        for (const access of guest.accesses) {
          if (access.kind === "read") {
            reads += 1;
          } else {
            writes += 1;
          }
        }
        return {
          baseBytes: BarBaseBytes,
          barBytes: BarSizeBytes,
          reads,
          writes,
          monoFirst: guest.monoFirst.toString(),
          pastDeadline: guest.pastDeadline.toString(),
          pastStatus: guest.pastStatus.toString(),
          dueDeadline: guest.dueDeadline.toString(),
          clearedStatus: guest.clearedStatus.toString(),
          keptDeadline: guest.keptDeadline.toString(),
          monoSample: guest.monoSample.toString(),
          futureDeadline: guest.futureDeadline.toString(),
          futureRead: guest.futureRead.toString(),
          futureStatus: guest.futureStatus.toString(),
          offsetStatus: guest.offsetStatus.toString(),
          monoAfter: guest.monoAfter.toString(),
          offset: offset.toString(),
          pastDue: true,
          cancelQuiet: true,
          futureHeld: true,
          futureQuiet: true,
          offsetQuiet: true,
          vectors: 0,
          pageExcluded: true,
          widthFault: true,
          trngSeparated: true,
          rax: 0,
          complete: false,
        };
      }
    }
  }
}
