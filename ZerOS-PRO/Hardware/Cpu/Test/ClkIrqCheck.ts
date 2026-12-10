/**
 * @module ZerOS.Hardware.Cpu.ClkIrqCheck
 * @description 比较器到点后，电平进入现有 ZIRQ1
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 坐上时钟窗，把座位发布的电平送进这一进程里的那一台 ZIRQ1。
 * 期限已经落在单调时间后面、并且仍武装时，这条线为高。
 * 取消之后，或期限还在后面时，线为低。实时钟偏移越过期限也不把线拉高。
 * 不启动客程序，不空等，不挑选，不 EOI，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runClkIrqCheck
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
import { ZIRQ1_MAGIC_U32, zirqVectorForLine } from "../../Irq/Model/Zirq1.ts";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const WordBytes = ClockConfigRoot.Hardware.Clock.WordBytes;
      const HalfBits = ClockConfigRoot.Hardware.Clock.HalfBits;
      const U32Max = ClockConfigRoot.Hardware.Clock.U32Max;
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
      const checkPrefix = "[ZerOS.Hardware.Cpu.ClkIrqCheck]";
      /** 现有 ZIRQ1 寄存器页的位地址。和 trng0 那条自检看的是同一扇窗。 */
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

      /**
       * 这一刀的摘要。
       * `complete` 固定为假：线已经进控制器，驱动和客程序处理都还没做。
       */
      export interface ClkIrqReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly irqLine: number;
        readonly vector: number;
        readonly deviceVector: number;
        readonly pastStatus: number;
        readonly clearedStatus: number;
        readonly futureStatus: number;
        readonly offsetStatus: number;
        readonly lineHigh: boolean;
        readonly lineLow: boolean;
        readonly futureQuiet: boolean;
        readonly offsetQuiet: boolean;
        readonly zirqDecode: boolean;
        readonly trngUntouched: boolean;
        readonly delivered: number;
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
       * 把座位上的电平送进这一进程里的那一台 ZIRQ1。
       * 正式机器由主板把同一对线号和电平交给 CPU 线程，处理函数还是 noteDeviceLevel。
       */
      function followSeat(): void {
        watchClockLine((line, high): void => {
          const noted = noteDeviceLevel(line, high);
          if (!noted.ok) {
            fail(`ZIRQ did not take line ${String(line)} (${noted.code})`);
          }
        });
      }

      /**
       * 到期且仍武装时线为高，取消或未到期时线为低。
       * 全程不睡眠，也不调用挑选或 EOI。
       */
      export function runClkIrqCheck(): ClkIrqReport {
        followSeat();
        const zirq = zirq1MmioRead(ZirqMagicBits, WordBytes * 8, false);
        const claimed = zirq1MmioRead(bitOf(TimerRegister.Magic), WordBytes * 8, false);
        if (!zirq.hit || !zirq.ok || zirq.value !== BigInt(ZIRQ1_MAGIC_U32) || claimed.hit) {
          fail("ZIRQ window no longer decodes by itself");
        }
        seatClock();
        const info = clockSeatInfo();
        if (!info.seated || info.baseBytes !== BarBaseBytes || info.barBytes !== BarSizeBytes || info.irqLine !== IrqLine) {
          fail("clock seat does not match the published window");
        }
        const expectedVector = zirqVectorForLine(IrqLine);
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
        /* (1) 期限 0 已经在单调时间后面。tickless 的 Set 自己核对，不必再空等。 */
        writePair(TimerRegister.DeadlineLo, TimerRegister.DeadlineHi, 0n);
        writeWord(TimerRegister.Command, TimerCommand.Set);
        if (!lineAsserted() || !rawBit()) {
          fail("ZIRQ did not see the clock line while the deadline was due");
        }
        const pastStatus = readWord(TimerRegister.Status);
        if (pastStatus !== dueStatus || !lineAsserted() || !rawBit()) {
          fail(`past deadline was not due on the clock line (${String(pastStatus)})`);
        }
        /* (2) 取消留下期限数字，但武装和到点都清掉，线必须落下。 */
        writeWord(TimerRegister.Command, TimerCommand.Cancel);
        const clearedStatus = readWord(TimerRegister.Status);
        if (clearedStatus !== quietStatus || lineAsserted() || rawBit()) {
          fail(`cancel left the clock line high (${String(clearedStatus)})`);
        }
        /* (3) 未来期限仍武装，线保持低。一小时的实时钟偏移不能把它提前拉高。 */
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
        /* 核对完再取消，免得没到的期限把宿主睡眠留在进程里。线仍应是低的。 */
        writeWord(TimerRegister.Command, TimerCommand.Cancel);
        if (lineAsserted() || rawBit() || readWord(TimerRegister.Status) !== quietStatus) {
          fail("cleanup cancel left the clock line high");
        }
        const cpu = cpuIrqSnapshot().cpus[0];
        const delivered = cpu?.delivered ?? -1;
        const completed = cpu?.completed ?? -1;
        if (delivered !== quietStatus || completed !== quietStatus) {
          fail("clock line was delivered to a guest handler");
        }
        const finalLine = cpuIrqLineState(IrqLine);
        const lineVector = finalLine?.vector ?? -1;
        const lineTrigger = finalLine?.trigger ?? "";
        if (lineVector !== expectedVector || lineTrigger !== "level") {
          fail("clock line left the existing controller");
        }
        return {
          baseBytes: BarBaseBytes,
          barBytes: BarSizeBytes,
          irqLine: IrqLine,
          vector: lineVector,
          deviceVector,
          pastStatus,
          clearedStatus,
          futureStatus,
          offsetStatus,
          lineHigh: true,
          lineLow: true,
          futureQuiet: true,
          offsetQuiet: true,
          zirqDecode: true,
          trngUntouched: true,
          delivered,
          handlerRan: false,
          complete: false,
        };
      }
    }
  }
}
