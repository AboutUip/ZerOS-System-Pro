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
import { ZerOS as GateRoot } from "../Native/TrngGate";
import { ZerOS as IrqRoot } from "../Bootstrap/CpuIrq";

import { ZerOS as CoreRoot } from "../Native/Zcp3Core";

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
      const createTrngGate = GateRoot.Hardware.Cpu.createTrngGate;
      const splitAroundTrng = GateRoot.Hardware.Cpu.splitAroundTrng;
      const trngOctet = GateRoot.Hardware.Cpu.trngOctet;
      const zirq1MmioRead = IrqRoot.Hardware.Cpu.zirq1MmioRead;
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
      function runReseed(log: SpanOp[]): number {
        const Cpu = CoreRoot.Hardware.Cpu;
        const code: number[] = [];
        const emit = (opcode: number, D = 0, A = 0, B = 0, W = 0, I = 0n): void => {
          code.push(...Cpu.encodeZcp3({ opcode, D, A, B, C: 0, W, I }));
        };
        const read = (offset: number, reg = 2): void => {
          emit(1, 1, 0, 0, 0, BigInt(BarBaseBytes + offset));
          emit(18, reg, 1, 0, 4);
        };
        const block = RegBlockOffset;
        read(0); read(4);
        for (const offset of [TrngRegister.Version, TrngRegister.Magic, TrngRegister.Caps, TrngRegister.Status]) read(block + offset);
        emit(1, 1, 0, 0, 0, BigInt(BarBaseBytes + block + TrngRegister.Control));
        emit(1, 2, 0, 0, 0, BigInt(ControlBit.Enable));
        emit(19, 0, 1, 2, 4);
        read(block + TrngRegister.Status, 8);
        read(block + TrngRegister.FifoLevel);
        for (let i = 0; i < 10; i++) read(block + TrngRegister.Data);
        emit(40);
        const memory = new Cpu.Zcp3Memory([
          { kind: "ram", start: 0n, memory: Uint8Array.from(code), readable: true, writable: false, executable: true },
          { kind: "device", start: BigInt(BarBaseBytes), length: BigInt(BarSizeBytes), readable: true, writable: true,
            read(offset, length): bigint {
              const bytes = routeEntropySpanRead(bitOf(Number(offset)), length);
              if (bytes?.length !== 4) fail("expected one 32-bit register read");
              const value = wordOf(bytes);
              log.push({ kind: "read", length, value });
              return BigInt(value);
            },
            write(offset, value, length): void {
              const bytes = new Uint8Array(length);
              new DataView(bytes.buffer).setUint32(0, Number(value), true);
              if (!routeEntropySpanWrite(bitOf(Number(offset)), bytes)) fail("register write missed the device");
              log.push({ kind: "write", length, value: Number(value) });
            },
          },
        ]);
        const core = new Cpu.Zcp3Core(memory, { pc: 0n, mode: 1 });
        const result = core.runSlice(400);
        if (result.kind !== "halt") fail(result.fault?.message ?? result.kind);
        return Number(core.getRegister(8));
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
      export function runTrngMmioCheck(): TrngMmioReport {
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
        const status = runReseed(log);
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
