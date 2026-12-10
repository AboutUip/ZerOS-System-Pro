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
import { ZerOS as NativeRegisterRoot } from "../Enum/NativeRegister";
import { ZerOS as NativeRoot } from "../Native/NativeRun";
import { ZerOS as GateRoot } from "../Native/ClkGate";
import { ZerOS as TrngGateRoot } from "../Native/TrngGate";
import { ZerOS as StateRoot } from "../Structure/NativeState";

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
      const NativeRax = NativeRegisterRoot.Hardware.Cpu.NativeRax;
      const stepNative = NativeRoot.Hardware.Cpu.stepNative;
      const isNativeMiss = NativeRoot.Hardware.Cpu.isNativeMiss;
      const nativeFaultDetail = NativeRoot.Hardware.Cpu.nativeFaultDetail;
      const createClkGate = GateRoot.Hardware.Cpu.createClkGate;
      const splitAroundClk = GateRoot.Hardware.Cpu.splitAroundClk;
      const clkOctet = GateRoot.Hardware.Cpu.clkOctet;
      const splitAroundTrng = TrngGateRoot.Hardware.Cpu.splitAroundTrng;
      const freshNativeState = StateRoot.Hardware.Cpu.freshNativeState;
      const checkPrefix = "[ZerOS.Hardware.Cpu.ClkMmioCheck]";
      /** 映像头之后的第一条指令。12 个八位组是 96 位。 */
      const entryBit = 96n;
      /** 客程序写下两次读数的位地址，和 ClkRead.obr 的 ClkWitness 相同。 */
      const WitnessFirst = 630070000n;
      const WitnessSecond = 630070064n;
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
        readonly rax: 0;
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

      function readStored(ram: ReadonlyMap<number, number>, bit: bigint): bigint {
        const start = Number(bit / 8n);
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
      async function runGuest(image: Uint8Array): Promise<{
        readonly rax: bigint;
        readonly offsets: readonly number[];
        readonly first: bigint;
        readonly second: bigint;
      }> {
        const ram = new Map<number, number>();
        for (let index = 0; index < image.length; index += 1) {
          ram.set(index, image[index] ?? 0);
        }
        const offsets: number[] = [];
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
                if (length !== 4) {
                  fail("register read was not 32 bits");
                }
                const read = routeClockSpanRead(address, length) ?? new Uint8Array(0);
                if (read.length !== 4) {
                  fail("register read missed the device");
                }
                offsets.push(Number(address / 8n) - BarBaseBytes);
                return Promise.resolve(read);
              },
              (address, written): Promise<void> => {
                fail(`clock window was written at ${address.toString()} (${String(written.length)})`);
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
          offsets,
          first: readStored(ram, WitnessFirst),
          second: readStored(ram, WitnessSecond),
        };
      }

      /**
       * 坐上时钟，让客程序读两次单调纳秒。
       * 两次都要落在读之前和读之后的 HostClock 之间。
       */
      export async function runClkMmioCheck(image: Uint8Array): Promise<ClkMmioReport> {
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
        if (guest.rax !== 0n) {
          fail(`guest rejected the monotonic count (${guest.rax.toString()})`);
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
          rax: 0,
          complete: false,
        };
      }
    }
  }
}
