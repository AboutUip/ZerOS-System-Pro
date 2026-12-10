/**
 * @module ZerOS.Hardware.Dma.DmaWindow
 * @description ZDMA1 BAR0 在总线上的窗口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只公布这一窗的字节基址和长度。长度引用 DmaConfig 的 BAR 大小，不另写一个数。
 * 不解释寄存器，不搬运描述符，也不向 ZIRQ1 登记线。
 * MachineSpec 没有 dma 设备，也没有分配 IRQ。基址是实现约定，座位每次上电重算，对不上就停。
 * 它落在时钟窗那一页原生页缓存之后。页填充拆 trng0 或时钟时碰不到这一窗。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 窗口
 */

import { ZerOS as ConfigRoot } from "./DmaConfig";
import { ZerOS as ClockWindowRoot } from "../../Clock/Config/ClockWindow";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      const DeviceBarBytes = ConfigRoot.Hardware.Dma.BarSizeBytes;
      const PageBytes = ConfigRoot.Hardware.Dma.PageBytes;

      /* ------------------------------------------------------------------ */
      /* 1. 窗口                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * MachineSpec `mmioAperture.alignmentBytes`。
       * 座位按这一页长往前跳，避免基址落在半页上。
       * 和这一台 BAR 自己的页长是同一个数，这里引用，不另写。
       */
      export const AlignBytes = PageBytes;

      /**
       * 原生取指一次装进页缓存的字节数。
       * 和时钟窗公布的是同一个数，也是监督核里的 `pageOctets`。
       * DMA 窗必须离开 trng0 和时钟各自的整页，那两页的填充才不会把这一窗读成普通内存。
       */
      export const NativePageBytes = ClockWindowRoot.Hardware.Clock.NativePageBytes;

      /**
       * DMA 窗的物理字节地址。
       * 从 MMIO 窗口起点按页跳过 IOMMU 那一页、trng0 的 BAR、trng0 所在的整页原生页缓存、
       * 时钟窗，再跳过时钟所在的整页原生页缓存，第一段就是这里。
       * 驱动还没有使用这个地址。座位每次上电都重算一遍，对不上就停。
       */
      export const BarBaseBytes = 3762421760;

      /**
       * 窗口长度。就是 BAR0 寄存器文件。
       * 页缓存只挖掉这一段，同一页上其余的普通内存仍可装进缓存。
       */
      export const BarSizeBytes = DeviceBarBytes;
    }
  }
}
