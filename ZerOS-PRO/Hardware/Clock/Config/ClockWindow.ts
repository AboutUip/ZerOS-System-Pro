/**
 * @module ZerOS.Hardware.Clock.ClockWindow
 * @description 定时器寄存器块在总线上的窗口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只公布这一窗的字节基址和长度。长度就是寄存器块，不另造一页空洞。
 * 不采样 HostClock，不解释访问，也不向 CPU 投递向量。
 * 基址是实现约定。ZCLK1 没有寄存器表，也没有 BAR 字段。
 * 它落在 trng0 那一页原生页缓存之后，页填充拆 trng0 时碰不到这一窗。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 窗口
 */

import { ZerOS as ConfigRoot } from "./ClockConfig";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      const RegisterBytes = ConfigRoot.Hardware.Clock.RegisterBytes;

      /* ------------------------------------------------------------------ */
      /* 1. 窗口                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * MachineSpec `mmioAperture.alignmentBytes`。
       * 座位按这一页长往前跳，避免基址落在半页上。
       */
      export const AlignBytes = 4096;

      /**
       * 原生取指一次装进页缓存的字节数。
       * 和监督核里的 `pageOctets` 是同一个 65536，不是 MMIO 的 4096。
       * 时钟窗必须离开 trng0 所在的这一整页，trng0 的页填充才不用改道。
       */
      export const NativePageBytes = 65536;

      /**
       * 时钟窗的物理字节地址。
       * 从 MMIO 窗口起点按 4096 跳过 IOMMU 那一页和 trng0 的 8192 字节，
       * 再跳过 trng0 所在的整页原生页缓存，第一段就是这里。
       * 驱动使用的线性位地址是这个字节地址乘 8，写在 `Kernel/Drv/clk.mr` 的 `ClkMmio::BarBase`。
       * 座位每次上电都重算一遍，对不上就停。
       */
      export const BarBaseBytes = 3762356224;

      /**
       * 窗口长度。就是寄存器块的 64 个八位组。
       * 页缓存只挖掉这一段，同一页上其余的普通内存仍可装进缓存。
       */
      export const BarSizeBytes = RegisterBytes;
    }
  }
}
