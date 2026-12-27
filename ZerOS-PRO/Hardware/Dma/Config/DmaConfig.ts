/**
 * @module ZerOS.Hardware.Dma.DmaConfig
 * @description ZDMA2 参考 DMA 设备的合同常量
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放 ZDMA2、ZBAR2、ADR-013 和 Hardware-Contract 已经写明的尺寸。
 * 不保存描述符，不搬运字节，也不把这一台设备登记进 MachineSpec。
 * 环长度仍然是 2 到 4096，LENGTH 仍然是 1 到 1 MiB。这里不另设更小的上限。
 * 队列数 2 是这一份参考模型的发布数，用来观察跨队列没有顺序；协议没有把队列数收成 2。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 协议身份
 *   2. BAR 几何
 *   3. 描述符、环与 IOVA
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /* ------------------------------------------------------------------ */
      /* 1. 协议身份                                                         */
      /* ------------------------------------------------------------------ */

      /** 设备遵守的 DMA 协议。必须与 ZDMA2 逐字一致。 */
      export const ActiveProtocol = "ZDMA2";

      /** BAR0 第 0 页公共头协议。必须与 ZBAR2 逐字一致。 */
      export const BarProtocol = "ZBAR2";

      /**
       * ZBAR2 MAGIC。
       * 合同写的是 ASCII “ZBAR”。MMIO 小端读出的 32 位字与 ZIRQ2 / TRNG 参考模型同一拼法。
       */
      export const ZbarMagic = 0x5241425a;

      /**
       * ZBAR2 ABI。major 在 [31:16]，minor 在 [15:0]。
       * 合同要求 major 相等。这一版是 major 1、minor 0。
       */
      export const ZbarAbi = 0x00010000;

      /**
       * 参考模型自己的名字。
       * MachineSpec 里还没有 dma 设备。这个名字不表示本文件已经把它装上。
       * 窗口在 DmaWindow，座位在主板的 DmaSeat。
       */
      export const DeviceName = "dma0";

      /**
       * ZBAR2 DEVICE_ID。
       * 合同只写 class/instance，没有分配数值。
       * TRNG 参考模型用了类号 1。这一台用类号 2、实例 0，只作诊断。
       * 发现设备仍以 MAGIC、ABI 和能力链为准。
       */
      export const DeviceIdWord = 0x00020000;

      /** ZBAR2 DEVICE_REV。只作诊断，复位不改变。这一版参考模型是 1。 */
      export const DeviceRevWord = 0x00000001;

      /**
       * 电平线号。
       * MachineSpec 还没有给 dma0 分配线。trng0 用 20，IOMMU fault 用 31。
       * 21 只供这一份模型的 IE 自检，不是主板拓扑。
       * 座位不向 ZIRQ2 登记这条线。
       */
      export const IrqLine = 21;

      /** 合同里的复位到 quiesce 端到端上限，毫秒。参考模型复位是同步的，必须落在这个上限里。 */
      export const ResetMaxMs = 100;

      /* ------------------------------------------------------------------ */
      /* 2. BAR 几何                                                         */
      /* ------------------------------------------------------------------ */

      /** 合同要求 BAR0 至少 8 KiB。参考模型的实际大小在下面，只能更大或相等。 */
      export const MinBarBytes = 8192;

      /** 页长。头页、REG_BLOCK、门铃页都按这一页对齐。 */
      export const PageBytes = 4096;

      /** 一个 MMIO 字的字节数。ZBAR2 只允许 32 位访问。 */
      export const WordBytes = 4;

      /** 合法 MMIO 宽度。8/16/64 位都是总线 fault。 */
      export const MmioBits = 32;

      /** 32 位寄存器字的上限。 */
      export const U32Max = 0xffffffff;

      /** 32 位 IOVA 空间的排他上界。地址必须落在这个值之下。 */
      export const IovaSpaceBytes = 0x100000000;

      /** REG_BLOCK 相对 BAR0 的起点。合同要求页对齐且不小于 0x1000。 */
      export const RegBlockOffset = 0x1000;

      /** REG_BLOCK 长度。一页，4 KiB，是 4 KiB 的倍数。 */
      export const RegBlockSizeBytes = 4096;

      /**
       * 这一份参考模型发布的队列数。队列 0 必须存在，队列 1 用来看跨队列。
       * 协议允许更多队列。这里不是协议上限。
       */
      export const QueueCount = 2;

      /**
       * 门铃页数。
       * ADR-013 A1：`doorbellPages = dmaQueues`。无 DMA 才是 0。这里与队列数相同。
       */
      export const DoorbellPages = QueueCount;

      /**
       * BAR0 字节数。
       * 覆盖到 `REG_BLOCK_end + doorbellPages × 4 KiB` 的最小 2 的幂，且不小于 8 KiB。
       * 头页 4 KiB + 寄存器页 4 KiB + 两页门铃 = 16 KiB，本身就是 2 的幂。
       * 坐上主板后的窗口基址和对外长度在 DmaWindow。那里的长度引用这个数，不另写一份。
       */
      export const BarSizeBytes = 16384;

      /** 这一页 BAR 的个数。参考模型只有 BAR0。 */
      export const BarCount = 1;

      /** MachineSpec 风格的 BAR 号。这一台还没有写进 MachineSpec，模型仍只用 BAR0。 */
      export const BarIndex = 0;

      /** 能力项字节数。ZBAR2：id u16、version u8、flags u8、offset u32、length u32。 */
      export const CapEntryBytes = 12;

      /** 能力项 version。这一版是 1。 */
      export const CapVersion = 1;

      /* ------------------------------------------------------------------ */
      /* 3. 描述符、环与 IOVA                                                */
      /* ------------------------------------------------------------------ */

      /** 描述符字节数。ZDMA2 唯一布局是 32 字节。 */
      export const DescriptorBytes = 32;

      /** 描述符末尾保留字节。合同要求 8 字节且必须为 0。 */
      export const ReservedBytes = 8;

      /** 环上描述符个数的下限。必须是 2 的幂。 */
      export const RingCountMin = 2;

      /** 环上描述符个数的上限。合同写 4096，参考模型不把它改小。 */
      export const RingCountMax = 4096;

      /** `RING_SIZE` 是 log2。2 个描述符对应 1。 */
      export const RingLogMin = 1;

      /** `RING_SIZE` 是 log2。4096 个描述符对应 12。 */
      export const RingLogMax = 12;

      /** LENGTH 下限。合同写 1，不是 0。 */
      export const LengthMin = 1;

      /**
       * 参考模型默认单描述符净载荷上限（1 MiB）。
       * ZDMA2 Config.batchBytes 是可标定能力，队列构造可用 batchBytes 覆盖到 32 位 LENGTH 上限；
       * 这里的常数只是未配置队列的默认标定，不是协议硬上限。
       */
      export const LengthMaxBytes = 1024 * 1024;

      /**
       * NULL guard。
       * ZIOMMU2：IOVA `0–64 KiB` 默认拒绝。测试映射也不能把这段标成可用。
       */
      export const NullGuardBytes = 65536;
    }
  }
}
