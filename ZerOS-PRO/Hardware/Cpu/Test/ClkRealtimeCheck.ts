/**
 * @module ZerOS.Hardware.Cpu.ClkRealtimeCheck
 * @description 客程序读出 CLOCK_REALTIME
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 坐上已经落地的时钟窗，让原生 32 位读打到设备。
 * 偏移为 0 时，实时钟和同一次单调读数一致，或只多出这一小段里时钟自己往前走的量。
 * 写下有符号偏移之后，只有实时钟加上这份偏移。单调钟仍落在宿主时钟里。
 * 不接比较器，不投递向量，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 与客程序对齐的常量
 *   3. runClkRealtimeCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ClockConfigRoot } from "../../Clock/Config/ClockConfig";
import { ZerOS as WindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as RegisterRoot } from "../../Clock/Enum/TimerRegister";
import { ZerOS as HostRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as EntropyRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as SeatRoot } from "../../Motherboard/Seat/ClockSeat";
import { ZerOS as GateRoot } from "../Native/ClkGate";
import { ZerOS as TrngGateRoot } from "../Native/TrngGate";

import { ZerOS as MmioRoot } from "./ZbinMmio";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const ZclkMagic = ClockConfigRoot.Hardware.Clock.ZclkMagic;
      const BarBaseBytes = WindowRoot.Hardware.Clock.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Clock.BarSizeBytes;
      const NativePageBytes = WindowRoot.Hardware.Clock.NativePageBytes;
      const TimerRegister = RegisterRoot.Hardware.Clock.TimerRegister;
      const nowNs = HostRoot.Hardware.Clock.nowNs;
      const TrngBaseBytes = EntropyRoot.Hardware.Entropy.BarBaseBytes;
      const TrngSizeBytes = EntropyRoot.Hardware.Entropy.BarSizeBytes;
      const seatClock = SeatRoot.Hardware.Motherboard.seatClock;
      const routeClockAccess = SeatRoot.Hardware.Motherboard.routeClockAccess;
      const routeClockSpanRead = SeatRoot.Hardware.Motherboard.routeClockSpanRead;
      const routeClockSpanWrite = SeatRoot.Hardware.Motherboard.routeClockSpanWrite;
      const createClkGate = GateRoot.Hardware.Cpu.createClkGate;
      const splitAroundClk = GateRoot.Hardware.Cpu.splitAroundClk;
      const clkOctet = GateRoot.Hardware.Cpu.clkOctet;
      const splitAroundTrng = TrngGateRoot.Hardware.Cpu.splitAroundTrng;
      const checkPrefix = "[ZerOS.Hardware.Cpu.ClkRealtimeCheck]";

      /* ------------------------------------------------------------------ */
      /* 2. 与客程序对齐的常量                                               */
      /* ------------------------------------------------------------------ */

      /** 映像头之后的第一条指令。12 个八位组是 96 位。 */
      /**
       * 和 ClkRealtime.obr 的 ClkWitness 相同。
       * 四个字都是位地址，相邻隔 64 位，不落在时钟窗里。
       */
      const ClkWitness = {
        MonoZero: 78760000n,
        RealZero: 78760008n,
        MonoShift: 78760016n,
        RealShift: 78760024n,
      } as const;
      /** 和 ClkRealtime.obr 的 ClkProbe 相同。0 是通过。 */
      const ClkProbe = {
        Pass: 0n,
        Closed: 1n,
        ZeroBehind: 2n,
        MonoBehind: 3n,
        RealMissed: 4n,
        ShiftSplit: 5n,
      } as const;
      const stepLimit = 400000;

      /**
       * 这一刀的摘要。
       * `complete` 保持假：比较器和向量都还没有接到客程序。
       */
      export interface ClkRealtimeReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly reads: number;
        readonly writes: number;
        readonly before: string;
        readonly monoZero: string;
        readonly realZero: string;
        readonly monoShift: string;
        readonly realShift: string;
        readonly after: string;
        readonly offset: string;
        readonly zeroGap: string;
        readonly shiftGap: string;
        readonly zeroMatched: true;
        readonly onlyRealtimeShifted: true;
        readonly pageExcluded: true;
        readonly widthFault: true;
        readonly trngSeparated: true;
        readonly r0: 0;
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
        readonly r0: bigint;
        readonly accesses: readonly ClkAccess[];
        readonly monoZero: bigint;
        readonly realZero: bigint;
        readonly monoShift: bigint;
        readonly realShift: bigint;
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

      /**
       * 每次读钟都先认 MAGIC / VERSION，再低半字、高半字各一次。
       * 两次读完零偏移之后，只写偏移的两个半字，再把两只钟各读一遍。
       */
      function expectedAccess(): readonly ExpectedAccess[] {
        return [
          expectRead(TimerRegister.Magic),
          expectRead(TimerRegister.Version),
          expectRead(TimerRegister.CountLo),
          expectRead(TimerRegister.CountHi),
          expectRead(TimerRegister.Magic),
          expectRead(TimerRegister.Version),
          expectRead(TimerRegister.RealtimeLo),
          expectRead(TimerRegister.RealtimeHi),
          expectWrite(TimerRegister.OffsetLo),
          expectWrite(TimerRegister.OffsetHi),
          expectRead(TimerRegister.Magic),
          expectRead(TimerRegister.Version),
          expectRead(TimerRegister.CountLo),
          expectRead(TimerRegister.CountHi),
          expectRead(TimerRegister.Magic),
          expectRead(TimerRegister.Version),
          expectRead(TimerRegister.RealtimeLo),
          expectRead(TimerRegister.RealtimeHi),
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

      function readStored(ram: ReadonlyMap<number, number>, address: bigint): bigint {
        const start = Number(address);
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(ram.get(start + index) ?? 0) << BigInt(index * 8);
        }
        return value;
      }

      /**
       * 跑已经编好的客程序。
       * 普通字节走调用方的表。时钟窗的 32 位读写交给设备。
       * 写只接受偏移的两个半字，比较器和向量不会从这里写进去。
       */
      function runGuest(image: Uint8Array): GuestSamples {
        const ram = new Map<number, number>();
        const accesses: ClkAccess[] = [];
        const r0 = MmioRoot.Hardware.Cpu.runMmioImage(image, ram, clkOctet,
          (address) => {
            const read = routeClockSpanRead(address, 4);
            if (read?.length !== 4) fail("clock read missed the device");
            const offset = Number(address / 8n) - BarBaseBytes;
            accesses.push({ kind: "read", offset, word: wordOf(read) });
            return read;
          },
          (address, written) => {
            const offset = Number(address / 8n) - BarBaseBytes;
            if (offset !== TimerRegister.OffsetLo && offset !== TimerRegister.OffsetHi) fail("unexpected clock write");
            accesses.push({ kind: "write", offset, word: wordOf(written) });
            if (!routeClockSpanWrite(address, written)) fail("clock write missed the device");
          }, stepLimit);
        return {
          r0,
          accesses,
          monoZero: readStored(ram, ClkWitness.MonoZero),
          realZero: readStored(ram, ClkWitness.RealZero),
          monoShift: readStored(ram, ClkWitness.MonoShift),
          realShift: readStored(ram, ClkWitness.RealShift),
        };
      }

      function checkScript(accesses: readonly ClkAccess[]): void {
        const expected = expectedAccess();
        if (accesses.length !== expected.length) {
          fail(`clock was not read low then high (${formatAccess(accesses)})`);
        }
        for (let index = 0; index < expected.length; index += 1) {
          const actual = accesses[index];
          const want = expected[index];
          if (actual === undefined || want === undefined) {
            fail(`clock access left the realtime order (${formatAccess(accesses)})`);
          }
          if (actual.kind !== want.kind || actual.offset !== want.offset) {
            fail(`clock access left the realtime order (${formatAccess(accesses)})`);
          }
        }
      }

      function writtenOffset(accesses: readonly ClkAccess[]): bigint {
        const writes: ClkAccess[] = [];
        for (const access of accesses) {
          if (access.kind === "write") {
            writes.push(access);
          }
        }
        const low = writes[0];
        const high = writes[1];
        if (low === undefined || high === undefined) {
          fail("offset was not written");
        }
        return (BigInt(high.word) << 32n) | BigInt(low.word);
      }

      /**
       * 偏移为 0。实时钟不早于这次单调读数，也不晚于读完之后的宿主时钟。
       * 夹在这两端之间的差，就是这一小段里时钟自己往前走的量。
       */
      function checkZero(before: bigint, after: bigint, mono: bigint, real: bigint): void {
        if (mono < before || mono > after) {
          fail(`monotonic sample left the host clock (${before.toString()} ${mono.toString()} ${after.toString()})`);
        }
        if (real < mono) {
          fail(`realtime fell behind the same monotonic sample (${mono.toString()} ${real.toString()})`);
        }
        if (real > after) {
          fail(`realtime ran past the host clock (${real.toString()} ${after.toString()})`);
        }
      }

      /**
       * 偏移已经写上。单调钟仍在宿主窗口里，所以没有把偏移加到自己身上。
       * 实时钟不早于「这次单调读数 + 偏移」，也不晚于「宿主读完的时刻 + 偏移」。
       */
      function checkShift(before: bigint, after: bigint, earlier: bigint, mono: bigint, real: bigint, offset: bigint): void {
        if (mono < earlier || mono > after) {
          fail(`monotonic sample included the offset (${before.toString()} ${earlier.toString()} ${mono.toString()} ${after.toString()} ${offset.toString()})`);
        }
        const floor = mono + offset;
        if (real < floor) {
          fail(`realtime missed the offset (${mono.toString()} ${real.toString()} ${offset.toString()})`);
        }
        if (real > after + offset) {
          fail(`realtime ran past the offset plus the host clock (${real.toString()} ${(after + offset).toString()})`);
        }
      }

      /**
       * 坐上时钟，让客程序在偏移为 0 和写下偏移之后各读一次两只钟。
       * 这一进程里的座位不会在中途换成另一只钟，所以上电偏移从 0 开始。
       */
      export function runClkRealtimeCheck(image: Uint8Array): ClkRealtimeReport {
        if (!containsImmediate(image, BigInt(BarBaseBytes))) {
          fail("guest image did not keep the clock byte address");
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
        const guest = runGuest(image);
        const after = nowNs();
        checkScript(guest.accesses);
        if (guest.r0 !== ClkProbe.Pass) {
          fail(`guest rejected the realtime pair (${guest.r0.toString()} ${guest.monoZero.toString()} ${guest.realZero.toString()} ${guest.monoShift.toString()} ${guest.realShift.toString()})`);
        }
        const offset = writtenOffset(guest.accesses);
        const span = after - before;
        if (span < 0n) {
          fail("host clock went backward");
        }
        if (offset <= span) {
          fail(`offset was not larger than the clock advance (${offset.toString()} ${span.toString()})`);
        }
        checkZero(before, after, guest.monoZero, guest.realZero);
        checkShift(before, after, guest.monoZero, guest.monoShift, guest.realShift, offset);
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
          before: before.toString(),
          monoZero: guest.monoZero.toString(),
          realZero: guest.realZero.toString(),
          monoShift: guest.monoShift.toString(),
          realShift: guest.realShift.toString(),
          after: after.toString(),
          offset: offset.toString(),
          zeroGap: (guest.realZero - guest.monoZero).toString(),
          shiftGap: (guest.realShift - (guest.monoShift + offset)).toString(),
          zeroMatched: true,
          onlyRealtimeShifted: true,
          pageExcluded: true,
          widthFault: true,
          trngSeparated: true,
          r0: 0,
          complete: false,
        };
      }
    }
  }
}
