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
import { ZerOS as Zxd2SeatRoot } from "../Seat/Zxd2Seat";
import { ZerOS as IommuSeatRoot } from "../Seat/IommuSeat";
import { ZerOS as EntropySeatRoot } from "../Seat/EntropySeat";
import { ZerOS as MemorySeatRoot } from "../Seat/MemorySeat";
import { ZerOS as BoardSelfCheckRoot } from "../Test/BoardSelfCheck";
import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as BootTraceRoot } from "../../Debug/Host/BootTrace";
import { ZerOS as NasRoot } from "../../Nas/Bootstrap/NasRuntime";
import { ZerOS as DeviceBusSeatRoot } from "../Seat/DeviceBusSeat";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      /** 这一条主板线程是否已经把内存坐稳。 */
      let seated = false;

      /**
       * 先坐内存，再坐显卡和 CPU，然后跑引导 logo。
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
        /* 内存先单独上电。CPU、显卡和各核心若同时拉模块，浏览器对同一源的连接会被占满，
           内存线程的实现就装不完，信箱一直停在忙，画面是黑的。
           内存坐稳之后再开另两条。CPU 的挂载检查不访存；所有座位成功前既不装固件，也不发布可执行的主板。 */
        await MemorySeatRoot.Hardware.Motherboard.seatMemory();
        markBoot("memory");
        /* DeviceBus 和默认虚拟输入设备必须在 CPU 线程拿到共享页之前就位。 */
        DeviceBusSeatRoot.Hardware.Motherboard.bootDeviceBus();
        await Promise.all([
          GpuSeatRoot.Hardware.Motherboard.seatGpu().then((): void => { markBoot("gpu"); }),
          CpuSeatRoot.Hardware.Motherboard.seatCpu().then((): void => { markBoot("cpu"); }),
        ]);
        /* 只加 trng0。ChaCha 仍在驱动里，这里不改其它设备的座位。 */
        EntropySeatRoot.Hardware.Motherboard.seatEntropy();
        /* 时钟窗坐上后，比较器电平交给 CPU 线程上已有的 ZIRQ2。协议向量不从这里送进客程序。 */
        ClockSeatRoot.Hardware.Motherboard.seatClock();
        /* ZDMA2 只坐窗口。合同没有分配 IRQ，不向已有的 ZIRQ2 登记线。 */
        DmaSeatRoot.Hardware.Motherboard.seatDma();
        /* ZIOMMU2 只坐窗口。devices 没有这台设备，模型故障线不送进已有的 ZIRQ2。 */
        IommuSeatRoot.Hardware.Motherboard.seatIommu();
        /* ZXD2 的 SQ/CQ 和门铃都在 BAR 内，完成线 23 交给 CPU 线程上的 ZIRQ2。 */
        Zxd2SeatRoot.Hardware.Motherboard.seatZxd2();
        if (logo instanceof Uint8Array) {
          await CpuSeatRoot.Hardware.Motherboard.runInstructionBinary(logo);
        } else {
          await CpuSeatRoot.Hardware.Motherboard.runInstructionLines(logo);
        }
        markBoot("logo");
        try {
          ExpansionSeatRoot.Hardware.Motherboard.bootExpansionPorts();
          QueryRoot.Hardware.Motherboard.publishDevices();
          markBoot("ports");
        } catch {
          markBoot("ports-failed");
        }
        try {
          /* 通电保留寄存器、整数、浮点与内存往返。故意在用户核制造除零、反复
             卸载映像等破坏性回归仅在诊断启动执行，和客机共用 /boot/diagnostics。 */
          const diagnostics = await NasRoot.Hardware.Nas.readBootOctet("/boot/diagnostics");
          await CpuSeatRoot.Hardware.Motherboard.probeCpu(diagnostics === 1);
          markBoot(diagnostics === 1 ? "probe-full" : "probe");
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
