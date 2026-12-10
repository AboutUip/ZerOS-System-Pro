/**
 * @module ZerOS.Hardware.Motherboard.EntropySeatCheck
 * @description trng0 座位与 DATA 口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 核对座位基址、IRQ 20、ENABLE 之后的 FIFO，以及 32 位 DATA 读会弹出、宽段不会。
 * 不把 ChaCha 放进宿主，不占用预览端口，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runEntropySeatCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as TrngRegRoot } from "../../Entropy/Enum/TrngRegister";
import { ZerOS as BitRoot } from "../../Entropy/Enum/TrngBit";
import { ZerOS as SeatRoot } from "../Seat/EntropySeat";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const BarBaseBytes = ConfigRoot.Hardware.Entropy.BarBaseBytes;
      const BarSizeBytes = ConfigRoot.Hardware.Entropy.BarSizeBytes;
      const RegBlockOffset = ConfigRoot.Hardware.Entropy.RegBlockOffset;
      const FifoWords = ConfigRoot.Hardware.Entropy.FifoWords;
      const MmioBits = ConfigRoot.Hardware.Entropy.MmioBits;
      const IrqLine = ConfigRoot.Hardware.Entropy.IrqLine;
      const ZbarMagic = ConfigRoot.Hardware.Entropy.ZbarMagic;
      const ZrngMagic = ConfigRoot.Hardware.Entropy.ZrngMagic;
      const TrngRegister = TrngRegRoot.Hardware.Entropy.TrngRegister;
      const ControlBit = BitRoot.Hardware.Entropy.ControlBit;
      const StatusBit = BitRoot.Hardware.Entropy.StatusBit;
      const seatEntropy = SeatRoot.Hardware.Motherboard.seatEntropy;
      const entropySeatInfo = SeatRoot.Hardware.Motherboard.entropySeatInfo;
      const routeEntropyAccess = SeatRoot.Hardware.Motherboard.routeEntropyAccess;
      const routeEntropySpanRead = SeatRoot.Hardware.Motherboard.routeEntropySpanRead;
      const checkPrefix = "[ZerOS.Hardware.Motherboard.EntropySeatCheck]";

      /** 座位核对摘要。样本不记具体熵字。 */
      export interface EntropySeatReport {
        readonly baseBytes: number;
        readonly irqLine: number;
        readonly fifoWords: number;
        readonly levelAfterSeed: number;
        readonly levelAfterRefill: number;
        readonly distinctSeed: boolean;
        readonly wideSpanKeptLevel: boolean;
        readonly widthFault: boolean;
        /** IRQ 20 仍不向 CPU 投递。驱动阶段没有收口。 */
        readonly complete: false;
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function bitOf(byte: number): bigint {
        return BigInt(byte) * 8n;
      }

      function readWord(byteOffset: number): number {
        const routed = routeEntropyAccess(bitOf(BarBaseBytes + byteOffset), MmioBits, false, 0n);
        if (!routed.hit || !routed.ok) {
          fail(`read missed at ${String(byteOffset)}`);
        }
        return Number(routed.value);
      }

      function writeWord(byteOffset: number, value: number): void {
        const routed = routeEntropyAccess(bitOf(BarBaseBytes + byteOffset), MmioBits, true, BigInt(value));
        if (!routed.hit || !routed.ok) {
          fail(`write missed at ${String(byteOffset)}`);
        }
      }

      /**
       * 坐上 trng0，按驱动会做的顺序读 DATA。
       * 宽段里的 STATUS 必须仍是 0，避免页填充把没有弹出的 0 字看成就绪种子。
       */
      export function runEntropySeatCheck(): EntropySeatReport {
        seatEntropy();
        const info = entropySeatInfo();
        if (!info.seated || info.baseBytes !== BarBaseBytes || info.barBytes !== BarSizeBytes || info.irqLine !== IrqLine) {
          fail("trng0 seat does not match MachineSpec");
        }
        if (readWord(0) !== ZbarMagic) {
          fail("ZBAR magic mismatch");
        }
        const block = RegBlockOffset;
        if (readWord(block + TrngRegister.Magic) !== ZrngMagic) {
          fail("ZRNG magic mismatch");
        }
        const wideBits = routeEntropyAccess(bitOf(BarBaseBytes), 64, false, 0n);
        if (!wideBits.hit || wideBits.ok) {
          fail("64-bit MMIO was accepted");
        }
        writeWord(block + TrngRegister.Control, ControlBit.Enable);
        const status = readWord(block + TrngRegister.Status);
        if ((status & StatusBit.Ready) === 0 || (status & StatusBit.HealthFail) !== 0 || (status & StatusBit.Error) !== 0) {
          fail("device was not ready after ENABLE");
        }
        const full = readWord(block + TrngRegister.FifoLevel);
        if (full !== FifoWords) {
          fail("FIFO was not filled to its published depth");
        }
        const wide = routeEntropySpanRead(bitOf(BarBaseBytes), BarSizeBytes);
        if (wide?.length !== BarSizeBytes) {
          fail("wide span missed the BAR");
        }
        const statusByte = block + TrngRegister.Status;
        const bulkStatus = (wide[statusByte] ?? 0)
          + ((wide[statusByte + 1] ?? 0) * 256)
          + ((wide[statusByte + 2] ?? 0) * 65536)
          + ((wide[statusByte + 3] ?? 0) * 16777216);
        if (bulkStatus !== 0) {
          fail("bulk status looked ready");
        }
        if (readWord(block + TrngRegister.Status) !== status) {
          fail("wide span changed STATUS");
        }
        if (readWord(block + TrngRegister.FifoLevel) !== FifoWords) {
          fail("wide span popped the FIFO");
        }
        const dataByte = block + TrngRegister.Data;
        const beforeSpan = readWord(block + TrngRegister.FifoLevel);
        const dataSpan = routeEntropySpanRead(bitOf(BarBaseBytes + dataByte), 64);
        const afterSpan = readWord(block + TrngRegister.FifoLevel);
        if (dataSpan === null || afterSpan !== beforeSpan) {
          fail("wide span popped the FIFO");
        }
        const seed = new Set<number>();
        for (let index = 0; index < 10; index += 1) {
          seed.add(readWord(dataByte));
        }
        const levelAfterSeed = readWord(block + TrngRegister.FifoLevel);
        if (levelAfterSeed !== FifoWords - 10) {
          fail("DATA reads did not pop one word each");
        }
        if (seed.size < 2) {
          fail("seed words were degenerate");
        }
        if (readWord(block + TrngRegister.Error) !== 0) {
          fail("ERROR latched while filling");
        }
        let left = levelAfterSeed;
        while (left > 0) {
          readWord(dataByte);
          left -= 1;
        }
        const refilled = readWord(block + TrngRegister.FifoLevel);
        if (refilled !== FifoWords) {
          fail("empty FIFO was not refilled to its published depth");
        }
        if (readWord(block + TrngRegister.Error) !== 0) {
          fail("refill latched ERROR");
        }
        seatEntropy();
        if (readWord(block + TrngRegister.FifoLevel) !== FifoWords) {
          fail("seating again replaced the device");
        }
        return {
          baseBytes: info.baseBytes,
          irqLine: info.irqLine,
          fifoWords: FifoWords,
          levelAfterSeed,
          levelAfterRefill: refilled,
          distinctSeed: true,
          wideSpanKeptLevel: true,
          widthFault: true,
          complete: false,
        };
      }
    }
  }
}
