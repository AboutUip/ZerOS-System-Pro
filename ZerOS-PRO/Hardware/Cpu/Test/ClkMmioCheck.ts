/**
 * @module ZerOS.Hardware.Cpu.ClkMmioCheck
 * @description 客程序连续两次读到单调纳秒
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 坐上已经落地的时钟窗，让原生 32 位读打到设备，而不是页缓存。
 * 客程序读两次。后一次不小于前一次，中间不空等。
 * 核对 trng0 那一页的拆分仍然碰不到这一窗。
 * 不改 trng0 的 DATA 弹出，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runClkMmioCheck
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
      const createClkGate = GateRoot.Hardware.Cpu.createClkGate;
      const splitAroundClk = GateRoot.Hardware.Cpu.splitAroundClk;
      const clkOctet = GateRoot.Hardware.Cpu.clkOctet;
      const splitAroundTrng = TrngGateRoot.Hardware.Cpu.splitAroundTrng;
      const checkPrefix = "[ZerOS.Hardware.Cpu.ClkMmioCheck]";
      /** 映像头之后的第一条指令。12 个八位组是 96 位。 */
      /** 客程序写下两次读数的字节地址，和 ClkRead.obr 的 ClkWitness 相同。 */
      const WitnessFirst = 78758750n;
      const WitnessSecond = 78758758n;
      const stepLimit = 200000;

      /**
       * 这一刀的摘要。
       * `complete` 保持假：比较器、实时钟和向量都还没有接到客程序。
       */
      export interface ClkMmioReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly reads: number;
        readonly before: string;
        readonly first: string;
        readonly second: string;
        readonly after: string;
        readonly ordered: true;
        readonly pageExcluded: true;
        readonly widthFault: true;
        readonly trngSeparated: true;
        readonly r0: 0;
        readonly complete: false;
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function bitOf(byteOffset: number): bigint {
        return BigInt(BarBaseBytes + byteOffset) * 8n;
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
       * 普通字节走调用方的表。时钟窗的 32 位读交给设备，窄访问若打到窗上就失败。
       */
      function runGuest(image: Uint8Array): {
        readonly r0: bigint;
        readonly offsets: readonly number[];
        readonly first: bigint;
        readonly second: bigint;
      } {
        const ram = new Map<number, number>();
        const offsets: number[] = [];
        const r0 = MmioRoot.Hardware.Cpu.runMmioImage(image, ram, clkOctet,
          (address) => {
            const read = routeClockSpanRead(address, 4);
            if (read?.length !== 4) fail("clock read missed the device");
            const offset = Number(address / 8n) - BarBaseBytes;
            offsets.push(offset);
            return read;
          },
          () => { fail("unexpected clock write"); }, stepLimit);
        return {
          r0,
          offsets,
          first: readStored(ram, WitnessFirst),
          second: readStored(ram, WitnessSecond),
        };
      }

      /**
       * 坐上时钟，让客程序读两次单调纳秒。
       * 两次都要落在读之前和读之后的 HostClock 之间。
       */
      export function runClkMmioCheck(image: Uint8Array): ClkMmioReport {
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
        const expected = [
          TimerRegister.Magic,
          TimerRegister.Version,
          TimerRegister.CountLo,
          TimerRegister.CountHi,
          TimerRegister.Magic,
          TimerRegister.Version,
          TimerRegister.CountLo,
          TimerRegister.CountHi,
        ];
        if (guest.offsets.length !== expected.length) {
          fail(`counter was not read twice (${guest.offsets.join(",")})`);
        }
        for (let index = 0; index < expected.length; index += 1) {
          if (guest.offsets[index] !== expected[index]) {
            fail(`counter halves were not read low then high (${guest.offsets.join(",")})`);
          }
        }
        if (guest.r0 !== 0n) {
          fail(`guest rejected the monotonic count (${guest.r0.toString()})`);
        }
        if (guest.first < before || guest.second < guest.first || guest.second > after) {
          fail(`monotonic samples left the host clock (${before.toString()} ${guest.first.toString()} ${guest.second.toString()} ${after.toString()})`);
        }
        return {
          baseBytes: BarBaseBytes,
          barBytes: BarSizeBytes,
          reads: guest.offsets.length,
          before: before.toString(),
          first: guest.first.toString(),
          second: guest.second.toString(),
          after: after.toString(),
          ordered: true,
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
