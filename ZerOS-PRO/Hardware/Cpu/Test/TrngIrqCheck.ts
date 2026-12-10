/**
 * @module ZerOS.Hardware.Cpu.TrngIrqCheck
 * @description trng0 的电平线 20 进入现有 ZIRQ1
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 坐上 trng0，用和驱动相同的 ENABLE、IRQ_EN 与 IRQ_MASK，核对 DATA 就绪时
 * 这一台控制器看得到线 20，状态清掉且 FIFO 不再请求时原始电平为低。
 * 不启动客程序，不等待中断处理函数，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runTrngIrqCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as TrngRegRoot } from "../../Entropy/Enum/TrngRegister";
import { ZerOS as BitRoot } from "../../Entropy/Enum/TrngBit";
import { ZerOS as SeatRoot } from "../../Motherboard/Seat/EntropySeat";
import { ZerOS as LineRoot } from "../../Motherboard/Seat/EntropyLine";
import { ZerOS as IrqRoot } from "../Bootstrap/CpuIrq";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const BarBaseBytes = ConfigRoot.Hardware.Entropy.BarBaseBytes;
      const BarSizeBytes = ConfigRoot.Hardware.Entropy.BarSizeBytes;
      const RegBlockOffset = ConfigRoot.Hardware.Entropy.RegBlockOffset;
      const FifoWords = ConfigRoot.Hardware.Entropy.FifoWords;
      const WatermarkWords = ConfigRoot.Hardware.Entropy.WatermarkWords;
      const MmioBits = ConfigRoot.Hardware.Entropy.MmioBits;
      const IrqLine = ConfigRoot.Hardware.Entropy.IrqLine;
      const TrngRegister = TrngRegRoot.Hardware.Entropy.TrngRegister;
      const ControlBit = BitRoot.Hardware.Entropy.ControlBit;
      const StatusBit = BitRoot.Hardware.Entropy.StatusBit;
      const IrqBit = BitRoot.Hardware.Entropy.IrqBit;
      const seatEntropy = SeatRoot.Hardware.Motherboard.seatEntropy;
      const entropySeatInfo = SeatRoot.Hardware.Motherboard.entropySeatInfo;
      const routeEntropyAccess = SeatRoot.Hardware.Motherboard.routeEntropyAccess;
      const watchEntropyLine = LineRoot.Hardware.Motherboard.watchEntropyLine;
      const noteDeviceLevel = IrqRoot.Hardware.Cpu.noteDeviceLevel;
      const cpuIrqLineState = IrqRoot.Hardware.Cpu.cpuIrqLineState;
      const cpuIrqSnapshot = IrqRoot.Hardware.Cpu.cpuIrqSnapshot;
      const zirq1MmioRead = IrqRoot.Hardware.Cpu.zirq1MmioRead;
      const checkPrefix = "[ZerOS.Hardware.Cpu.TrngIrqCheck]";
      const zirqMagicBits = 0xffff0000n;
      const zirqMagic = 0x5152495a;

      /**
       * 这一刀的摘要。
       * `complete` 固定为假：线已经进控制器，驱动和客程序处理都还没做。
       */
      export interface TrngIrqReport {
        readonly baseBytes: number;
        readonly irqLine: number;
        readonly vector: number;
        readonly ready: boolean;
        readonly lineHigh: boolean;
        readonly lineLow: boolean;
        readonly zirqDecode: boolean;
        readonly handlerRan: false;
        readonly complete: false;
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function bitOf(byteOffset: number): bigint {
        return BigInt(BarBaseBytes + byteOffset) * 8n;
      }

      function readWord(byteOffset: number): number {
        const routed = routeEntropyAccess(bitOf(byteOffset), MmioBits, false, 0n);
        if (!routed.hit || !routed.ok) {
          fail(`read missed at ${String(byteOffset)}`);
        }
        return Number(routed.value) >>> 0;
      }

      function writeWord(byteOffset: number, value: number): void {
        const routed = routeEntropyAccess(bitOf(byteOffset), MmioBits, true, BigInt(value));
        if (!routed.hit || !routed.ok) {
          fail(`write missed at ${String(byteOffset)}`);
        }
      }

      function lineAsserted(): boolean {
        return cpuIrqLineState(IrqLine)?.asserted === true;
      }

      function rawBit(): boolean {
        const raw = cpuIrqSnapshot().controller.rawStatus;
        return ((raw >>> IrqLine) & 1) === 1;
      }

      /**
       * 把座位上的电平送进这一进程里的那一台 ZIRQ1。
       * 正式机器由主板把同一对线号和电平交给 CPU 线程，处理函数还是 noteDeviceLevel。
       */
      function followSeat(): void {
        watchEntropyLine((line, high): void => {
          const noted = noteDeviceLevel(line, high);
          if (!noted.ok) {
            fail(`ZIRQ did not take line ${String(line)} (${noted.code})`);
          }
        });
      }

      /**
       * ENABLE 且 DATA 就绪后线为高，清掉状态并且 FIFO 低于水位后线为低。
       * 全程不睡眠，也不调用挑选或 EOI。
       */
      export function runTrngIrqCheck(): TrngIrqReport {
        followSeat();
        const zirq = zirq1MmioRead(zirqMagicBits, 32, false);
        const claimed = zirq1MmioRead(bitOf(0), 32, false);
        if (!zirq.hit || !zirq.ok || zirq.value !== BigInt(zirqMagic) || claimed.hit) {
          fail("ZIRQ window no longer decodes by itself");
        }
        seatEntropy();
        const info = entropySeatInfo();
        if (!info.seated || info.baseBytes !== BarBaseBytes || info.barBytes !== BarSizeBytes || info.irqLine !== IrqLine) {
          fail("trng0 seat does not match the published BAR");
        }
        const seated = cpuIrqLineState(IrqLine);
        if (seated === null || !seated.registered || seated.trigger !== "level" || seated.asserted || seated.vector !== 0x20 + IrqLine) {
          fail("line 20 was not registered on the existing controller");
        }
        const block = RegBlockOffset;
        writeWord(block + TrngRegister.IrqMask, IrqBit.Data);
        writeWord(block + TrngRegister.Control, ControlBit.Enable | ControlBit.IrqEnable);
        const status = readWord(block + TrngRegister.Status);
        if ((status & StatusBit.Ready) === 0 || (status & StatusBit.HealthFail) !== 0 || (status & StatusBit.Error) !== 0) {
          fail("device was not ready after ENABLE");
        }
        const full = readWord(block + TrngRegister.FifoLevel);
        if (full < WatermarkWords || full !== FifoWords) {
          fail("DATA was not ready after ENABLE");
        }
        if ((readWord(block + TrngRegister.IrqStatus) & IrqBit.Data) === 0 || !lineAsserted() || !rawBit()) {
          fail("ZIRQ did not see line 20 while DATA was ready");
        }
        /* 水位还在时写 1 清掉会立刻再置上，线必须保持为高。 */
        writeWord(block + TrngRegister.IrqStatus, IrqBit.Data);
        if ((readWord(block + TrngRegister.IrqStatus) & IrqBit.Data) === 0 || !lineAsserted()) {
          fail("line 20 dropped while the FIFO was still requesting");
        }
        let guard = 0;
        while (readWord(block + TrngRegister.FifoLevel) >= WatermarkWords) {
          guard += 1;
          if (guard > FifoWords) {
            fail("FIFO drain did not fall below the watermark");
          }
          readWord(block + TrngRegister.Data);
        }
        if (readWord(block + TrngRegister.FifoLevel) === 0) {
          fail("FIFO drain emptied the queue and refilled it");
        }
        if ((readWord(block + TrngRegister.IrqStatus) & IrqBit.Data) === 0 || !lineAsserted()) {
          fail("sticky DATA status dropped before it was cleared");
        }
        writeWord(block + TrngRegister.IrqStatus, IrqBit.Data);
        const after = cpuIrqLineState(IrqLine);
        if (after === null || after.asserted || rawBit() || (readWord(block + TrngRegister.IrqStatus) & IrqBit.Data) !== 0) {
          fail("line 20 stayed high after the request was cleared");
        }
        return {
          baseBytes: BarBaseBytes,
          irqLine: IrqLine,
          vector: after.vector,
          ready: true,
          lineHigh: true,
          lineLow: true,
          zirqDecode: true,
          handlerRan: false,
          complete: false,
        };
      }
    }
  }
}
