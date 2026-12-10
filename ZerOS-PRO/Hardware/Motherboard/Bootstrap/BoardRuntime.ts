/**
 * @module ZerOS.Hardware.Motherboard.BoardRuntime
 * @description 主板线程里的上电过程
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只在主板 Worker 里调用。页面上的 Power 不进入这个文件。
 * 上电会等到内存线程完成测试。这段等待不占用页面线程。
 * 成功之后再次调用直接返回，不重新测试，也不重新抽 MemoryId。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. powerBoard
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as MailboxRoot } from "../Host/Mailbox";
import { ZerOS as QueryRoot } from "../Host/HardwareQuery";
import { ZerOS as CpuSeatRoot } from "../Seat/CpuSeat";
import { ZerOS as ExpansionSeatRoot } from "../Seat/ExpansionSeat";
import { ZerOS as GpuSeatRoot } from "../Seat/GpuSeat";
import { ZerOS as ClockSeatRoot } from "../Seat/ClockSeat";
import { ZerOS as DmaSeatRoot } from "../Seat/DmaSeat";
import { ZerOS as IommuSeatRoot } from "../Seat/IommuSeat";
import { ZerOS as EntropySeatRoot } from "../Seat/EntropySeat";
import { ZerOS as MemorySeatRoot } from "../Seat/MemorySeat";
import { ZerOS as BoardSelfCheckRoot } from "../Test/BoardSelfCheck";
import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as BootTraceRoot } from "../../Debug/Host/BootTrace";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      /** 这一条主板线程是否已经把内存坐稳。 */
      let seated = false;

      /**
       * 先坐显卡、CPU 和内存，再跑引导 logo。
       * logo 会写内存，所以必须在内存坐稳之后执行。
       * 画面留在面板上，访存核对和扩展口启动都不清它。
       */
      export async function powerBoard(logo: readonly string[] | Uint8Array): Promise<void> {
        if (seated) {
          return;
        }
        const markBoot = BootTraceRoot.Hardware.Debug.markBoot;
        /* 每一段结束再打点。差值就是这一段自己的耗时，不含下一段。 */
        markBoot("board");
        ClockRoot.Hardware.Clock.startClock();
        /* 页在这条线程上建好。同一块交给页面，显示器才能把拍号写进监督核正在读的格子。 */
        const metrics = QueryRoot.Hardware.Motherboard.openQueryPage();
        globalThis.postMessage({
          kind: MailboxRoot.Hardware.Motherboard.MailMessage.Metrics,
          buffer: metrics,
        });
        BoardSelfCheckRoot.Hardware.Motherboard.runBoardSelfCheck();
        await GpuSeatRoot.Hardware.Motherboard.seatGpu();
        markBoot("gpu");
        await CpuSeatRoot.Hardware.Motherboard.seatCpu();
        markBoot("cpu");
        await MemorySeatRoot.Hardware.Motherboard.seatMemory();
        markBoot("memory");
        /* 只加 trng0。ChaCha 仍在驱动里，这里不改其它设备的座位。 */
        EntropySeatRoot.Hardware.Motherboard.seatEntropy();
        /* 时钟窗坐上后，比较器电平交给 CPU 线程上已有的 ZIRQ1。协议向量不从这里送进客程序。 */
        ClockSeatRoot.Hardware.Motherboard.seatClock();
        /* ZDMA1 只坐窗口。合同没有分配 IRQ，不向已有的 ZIRQ1 登记线。 */
        DmaSeatRoot.Hardware.Motherboard.seatDma();
        /* ZIOMMU1 只坐窗口。devices 没有这台设备，模型故障线不送进已有的 ZIRQ1。 */
        IommuSeatRoot.Hardware.Motherboard.seatIommu();
        if (logo instanceof Uint8Array) {
          await CpuSeatRoot.Hardware.Motherboard.runInstructionBinary(logo);
        } else {
          await CpuSeatRoot.Hardware.Motherboard.runInstructionLines(logo);
        }
        markBoot("logo");
        try {
          ExpansionSeatRoot.Hardware.Motherboard.bootExpansionPorts();
          markBoot("ports");
        } catch {
          markBoot("ports-failed");
        }
        try {
          await CpuSeatRoot.Hardware.Motherboard.probeCpu();
          markBoot("probe");
        } catch {
          /* A failed AP probe must not prevent the resident kernel from
             reading /kernel/start through the already-booted NAS port. */
          markBoot("probe-failed");
        }
        seated = true;
      }
    }
  }
}
