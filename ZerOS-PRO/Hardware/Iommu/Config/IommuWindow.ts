/**
 * @module ZerOS.Hardware.Iommu.IommuWindow
 * @description ZIOMMU1 寄存器块在总线上的窗口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只公布这一窗的字节基址和长度。长度引用平台块已经写明的大小，不另写一个数。
 * 不解释寄存器，不走页表，也不向 ZIRQ1 登记线。
 * MachineSpec 的 `iommu.baseBytes` 是占位页，不是这台设备的 BAR。基址不坐在那一页上，也不挪动它。
 * 它落在 DMA 窗那一页原生页缓存之后。页填充拆 DMA 时碰不到这一窗。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 窗口
 */

import { ZerOS as ConfigRoot } from "./IommuConfig";
import { ZerOS as ClockWindowRoot } from "../../Clock/Config/ClockWindow";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      const BlockBytes = ConfigRoot.Hardware.Iommu.BlockBytes;
      const PageBytes = ConfigRoot.Hardware.Iommu.PageBytes;

      /* ------------------------------------------------------------------ */
      /* 1. 窗口                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * MachineSpec `mmioAperture.alignmentBytes`。
       * 座位按这一页长往前跳，避免基址落在半页上。
       * 和这一台平台块自己的页长是同一个数，这里引用，不另写。
       */
      export const AlignBytes = PageBytes;

      /**
       * 原生取指一次装进页缓存的字节数。
       * 和时钟窗、DMA 窗公布的是同一个数，也是监督核里的 `pageOctets`。
       * 这一窗必须离开 DMA 所在的整页，那一页的填充才不会把寄存器装进缓存。
       */
      export const NativePageBytes = ClockWindowRoot.Hardware.Clock.NativePageBytes;

      /**
       * IOMMU 窗的物理字节地址。
       * 从 MMIO 窗口起点按页跳过占位用的 IOMMU 平台页、trng0、时钟窗和 DMA 窗，
       * 再跳过这几台各自所在的整页原生页缓存，第一段就是这里。
       * 占位页仍留在规格基址，不拿来当这一窗。
       * 驱动还没有使用这个地址。座位每次上电都重算一遍，对不上就停。
       */
      export const BarBaseBytes = 3762487296;

      /**
       * 窗口长度。就是已经落地的平台块。
       * 页缓存只挖掉这一段，同一页上其余的普通内存仍可装进缓存。
       */
      export const BarSizeBytes = BlockBytes;
    }
  }
}
