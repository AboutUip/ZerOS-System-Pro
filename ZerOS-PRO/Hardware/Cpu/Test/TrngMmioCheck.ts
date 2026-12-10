/**
 * @module ZerOS.Hardware.Cpu.TrngMmioCheck
 * @description 原生 32 位读打到 trng0，而不是页缓存
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 用和监督核同一条 vld.32 / vst.32 编码走重播种会做的寄存器顺序。
 * 核对 READY 之后能读到原始字，宽段不弹出，空 FIFO 才补满 64 字。
 * 不改驱动，不投递 IRQ 20，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runTrngMmioCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as TrngRegRoot } from "../../Entropy/Enum/TrngRegister";
import { ZerOS as BitRoot } from "../../Entropy/Enum/TrngBit";
import { ZerOS as SeatRoot } from "../../Motherboard/Seat/EntropySeat";
import { ZerOS as RegisterRoot } from "../Enum/NativeRegister";
import { ZerOS as NativeRoot } from "../Native/NativeRun";
import { ZerOS as GateRoot } from "../Native/TrngGate";
import { ZerOS as IrqRoot } from "../Bootstrap/CpuIrq";
import { ZerOS as StateRoot } from "../Structure/NativeState";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const BarBaseBytes = ConfigRoot.Hardware.Entropy.BarBaseBytes;
      const BarSizeBytes = ConfigRoot.Hardware.Entropy.BarSizeBytes;
      const RegBlockOffset = ConfigRoot.Hardware.Entropy.RegBlockOffset;
      const FifoWords = ConfigRoot.Hardware.Entropy.FifoWords;
      const ZbarMagic = ConfigRoot.Hardware.Entropy.ZbarMagic;
      const ZrngMagic = ConfigRoot.Hardware.Entropy.ZrngMagic;
      const TrngRegister = TrngRegRoot.Hardware.Entropy.TrngRegister;
      const ControlBit = BitRoot.Hardware.Entropy.ControlBit;
      const StatusBit = BitRoot.Hardware.Entropy.StatusBit;
      const seatEntropy = SeatRoot.Hardware.Motherboard.seatEntropy;
      const routeEntropySpanRead = SeatRoot.Hardware.Motherboard.routeEntropySpanRead;
      const routeEntropySpanWrite = SeatRoot.Hardware.Motherboard.routeEntropySpanWrite;
      const NativeRax = RegisterRoot.Hardware.Cpu.NativeRax;
      const NativeRcx = RegisterRoot.Hardware.Cpu.NativeRcx;
      const NativeRdx = RegisterRoot.Hardware.Cpu.NativeRdx;
      const stepNative = NativeRoot.Hardware.Cpu.stepNative;
      const isNativeMiss = NativeRoot.Hardware.Cpu.isNativeMiss;
      const nativeFaultDetail = NativeRoot.Hardware.Cpu.nativeFaultDetail;
      const createTrngGate = GateRoot.Hardware.Cpu.createTrngGate;
      const splitAroundTrng = GateRoot.Hardware.Cpu.splitAroundTrng;
      const trngOctet = GateRoot.Hardware.Cpu.trngOctet;
      const zirq1MmioRead = IrqRoot.Hardware.Cpu.zirq1MmioRead;
      const freshNativeState = StateRoot.Hardware.Cpu.freshNativeState;
      type NativeState = StateRoot.Hardware.Cpu.NativeState;
      const checkPrefix = "[ZerOS.Hardware.Cpu.TrngMmioCheck]";
      const zirqMagicBits = 0xffff0000n;
      const zirqMagic = 0x5152495a;

      /** 这一刀的摘要。驱动阶段仍开着。 */
      export interface TrngMmioReport {
        readonly baseBytes: number;
        readonly ready: boolean;
        readonly rawWord: number;
        readonly levelAfterSeed: number;
        readonly levelAfterRefill: number;
        readonly wideSpanKeptLevel: boolean;
        readonly widthFault: boolean;
        readonly zirqUntouched: boolean;
        readonly pageExcluded: boolean;
        readonly irqDelivered: false;
        readonly complete: false;
      }

      interface SpanOp {
        readonly kind: "read" | "write";
        readonly length: number;
        readonly value: number;
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function bitOf(byteOffset: number): bigint {
        return BigInt(BarBaseBytes + byteOffset) * 8n;
      }

      function wordOf(bytes: Uint8Array): number {
        return ((bytes[0] ?? 0)
          + ((bytes[1] ?? 0) * 256)
          + ((bytes[2] ?? 0) * 65536)
          + ((bytes[3] ?? 0) * 16777216)) >>> 0;
      }

      function movAbs(reg: number, value: bigint): number[] {
        const bytes = [reg < 8 ? 0x48 : 0x49, 0xb8 + (reg & 7)];
        let rest = value;
        for (let index = 0; index < 8; index += 1) {
          bytes.push(Number(rest & 0xffn));
          rest >>= 8n;
        }
        return bytes;
      }

      /** vld.32：地址在 rax，结果写入 dest。和 volatile int* 同一条编码。 */
      function load32(dest: number): number[] {
        return [0x0f, 0x3e, 0x26, dest, NativeRax, 0];
      }

      /** vst.32：值在 rcx，地址在 rax。 */
      function store32(): number[] {
        return [0x0f, 0x3e, 0x27, NativeRcx, NativeRax, 0];
      }

      function readAt(dest: number, byteOffset: number): number[] {
        return [...movAbs(NativeRax, bitOf(byteOffset)), ...load32(dest)];
      }

      /**
       * 页缓存若盖住这一窗，整段会把 STATUS 读成 0。
       * 拆开之后两边仍是普通内存，窗本身不在任何一段里。
       */
      function checkPageExcluded(): void {
        if (!trngOctet(BarBaseBytes) || !trngOctet(BarBaseBytes + BarSizeBytes - 1)) {
          fail("BAR endpoints were not excluded");
        }
        if (trngOctet(BarBaseBytes - 1) || trngOctet(BarBaseBytes + BarSizeBytes)) {
          fail("bytes outside the BAR were treated as registers");
        }
        const pageBytes = 65536;
        const page = BarBaseBytes - (BarBaseBytes % pageBytes);
        const pieces = splitAroundTrng(page, 65536);
        if (pieces === null) {
          fail("the native page was not split around trng0");
        }
        let covered = 0;
        for (const piece of pieces) {
          const end = piece.start + piece.count;
          if (piece.start < BarBaseBytes + BarSizeBytes && end > BarBaseBytes) {
            fail("a page fill still covered trng0");
          }
          covered += piece.count;
        }
        if (covered !== 65536 - BarSizeBytes) {
          fail("page split dropped ordinary bytes");
        }
      }

      /**
       * 按 rngReseed 的寄存器顺序走一遍。
       * 先认设备，再 ENABLE，读到 READY 之后连续读 10 个 DATA。
       * 端口的普通 load 固定返回 0，用来证明结果不是页缓存里的 0。
       */
      async function runReseed(log: SpanOp[]): Promise<number> {
        const block = RegBlockOffset;
        const bytes = [
          ...readAt(NativeRdx, 0),
          ...readAt(NativeRdx, 4),
          ...readAt(NativeRdx, block + TrngRegister.Version),
          ...readAt(NativeRdx, block + TrngRegister.Magic),
          ...readAt(NativeRdx, block + TrngRegister.Caps),
          ...readAt(NativeRdx, block + TrngRegister.Status),
          ...movAbs(NativeRax, bitOf(block + TrngRegister.Control)),
          ...movAbs(NativeRcx, BigInt(ControlBit.Enable)),
          ...store32(),
          ...readAt(8, block + TrngRegister.Status),
          ...readAt(NativeRdx, block + TrngRegister.FifoLevel),
        ];
        for (let index = 0; index < 10; index += 1) {
          bytes.push(...readAt(NativeRdx, block + TrngRegister.Data));
        }
        bytes.push(0xf4);
        const gate = createTrngGate();
        const image = Uint8Array.from(bytes);
        const state = freshNativeState(0n);
        const port: StateRoot.Hardware.Cpu.NativeOctetPort = {
          limitBit: 1n << 48n,
          load(bit: bigint): number {
            const index = Number(bit / 8n);
            if (Number.isInteger(index) && index >= 0 && index < image.length) {
              return image[index] ?? 0;
            }
            return 0;
          },
          store(): void {
            fail("reseed stored through the page cache");
          },
          loadWide(bit: bigint, count: number) {
            const access = zirq1MmioRead(bit, count * 8, false);
            if (access.hit) {
              return { hit: true, ok: access.ok, value: access.value };
            }
            return gate.loadWide(bit, count);
          },
          storeWide(bit: bigint, count: number, value: bigint) {
            const access = IrqRoot.Hardware.Cpu.zirq1MmioWrite(bit, count * 8, value, false);
            if (access.hit) {
              return { hit: true, ok: access.ok };
            }
            return gate.storeWide(bit, count, value);
          },
        };
        let steps = 0;
        let stopped: NativeState | null = null;
        while (steps < 400 && stopped === null) {
          steps += 1;
          try {
            const outcome = stepNative(state, port);
            if (outcome === "halt") {
              stopped = state;
              break;
            }
            if (outcome === "fault") {
              fail(`reseed instruction faulted: ${nativeFaultDetail()}`);
            }
            if (outcome !== "cont") {
              fail("reseed left the instruction stream");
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
                const read = routeEntropySpanRead(address, length);
                if (read === null) {
                  fail("register read missed the device");
                }
                log.push({ kind: "read", length, value: wordOf(read) });
                return Promise.resolve(read);
              },
              (address, written): Promise<void> => {
                if (written.length !== 4) {
                  fail("register write was not 32 bits");
                }
                if (!routeEntropySpanWrite(address, written)) {
                  fail("register write missed the device");
                }
                log.push({ kind: "write", length: written.length, value: wordOf(written) });
                return Promise.resolve();
              },
            );
            if (!served) {
              fail("MMIO miss was not a 32-bit register");
            }
          }
        }
        if (stopped === null) {
          fail("reseed path did not halt");
        }
        const status = Number((stopped.reg[8] ?? 0n) & 0xffffffffn) >>> 0;
        if ((status & StatusBit.Ready) === 0) {
          fail("READY was still clear after ENABLE");
        }
        return status;
      }

      function readFifo(): number {
        const bytes = routeEntropySpanRead(bitOf(RegBlockOffset + TrngRegister.FifoLevel), 4);
        if (bytes === null) {
          fail("FIFO level read missed the device");
        }
        if (bytes.length !== 4) {
          fail("FIFO level read missed the device");
        }
        return wordOf(bytes);
      }

      /**
       * 坐上 trng0，让原生 32 位访问走设备。
       * 宽段和 64 位读都不弹出。空了才按 64 字补满。
       */
      export async function runTrngMmioCheck(): Promise<TrngMmioReport> {
        checkPageExcluded();
        const zirq = zirq1MmioRead(zirqMagicBits, 32, false);
        const gate = createTrngGate();
        if (!zirq.hit || !zirq.ok || zirq.value !== BigInt(zirqMagic) || gate.loadWide(zirqMagicBits, 4) !== null) {
          fail("ZIRQ window no longer decodes by itself");
        }
        const wideEarly = gate.loadWide(bitOf(0), 8);
        if (wideEarly === null || wideEarly.ok) {
          fail("64-bit MMIO was accepted");
        }
        seatEntropy();
        const log: SpanOp[] = [];
        const status = await runReseed(log);
        if (log.length !== 19 || log.some((item) => item.length !== 4)) {
          fail("reseed did not use 32-bit register accesses");
        }
        const reads = log.filter((item) => item.kind === "read");
        if (reads[0]?.value !== ZbarMagic || reads[3]?.value !== ZrngMagic) {
          fail("identify did not see the device magic");
        }
        const enable = log.find((item) => item.kind === "write");
        if (enable === undefined) {
          fail("ENABLE was not stored as one 32-bit write");
        }
        if (enable.value !== ControlBit.Enable) {
          fail("ENABLE was not stored as one 32-bit write");
        }
        const readyRead = reads[6];
        if (readyRead === undefined) {
          fail("status after ENABLE was not ready");
        }
        if ((readyRead.value & StatusBit.Ready) === 0
          || (readyRead.value & StatusBit.HealthFail) !== 0
          || (readyRead.value & StatusBit.Error) !== 0
          || status !== readyRead.value) {
          fail("status after ENABLE was not ready");
        }
        if (reads[7]?.value !== FifoWords) {
          fail("FIFO was not full before the seed reads");
        }
        const seed = new Set<number>();
        for (let index = 8; index < 18; index += 1) {
          const word = reads[index];
          if (word === undefined) {
            fail("a seed word was missing");
          }
          seed.add(word.value);
        }
        if (seed.size < 2) {
          fail("seed words were degenerate");
        }
        const levelAfterSeed = readFifo();
        if (levelAfterSeed !== FifoWords - 10) {
          fail("DATA reads did not pop one word each");
        }
        const beforeWide = levelAfterSeed;
        const wide = routeEntropySpanRead(bitOf(0), BarSizeBytes);
        if (wide === null) {
          fail("wide span popped the FIFO");
        }
        if (wide.length !== BarSizeBytes || readFifo() !== beforeWide) {
          fail("wide span popped the FIFO");
        }
        const rawWord = reads[8]?.value ?? 0;
        let left = beforeWide;
        while (left > 0) {
          const popped = routeEntropySpanRead(bitOf(RegBlockOffset + TrngRegister.Data), 4);
          if (popped === null) {
            fail("drain read missed DATA");
          }
          if (popped.length !== 4) {
            fail("drain read missed DATA");
          }
          left -= 1;
        }
        const levelAfterRefill = readFifo();
        if (levelAfterRefill !== FifoWords) {
          fail("empty FIFO was not refilled to its published depth");
        }
        return {
          baseBytes: BarBaseBytes,
          ready: (status & StatusBit.Ready) !== 0,
          rawWord,
          levelAfterSeed,
          levelAfterRefill,
          wideSpanKeptLevel: true,
          widthFault: true,
          zirqUntouched: true,
          pageExcluded: true,
          irqDelivered: false,
          complete: false,
        };
      }
    }
  }
}
