/**
 * @module ZerOS.Hardware.Entropy.EntropyConfig
 * @description ZRNG1 参考熵设备的合同常量
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放 MachineSpec `trng0` 与 ADR-014 已经写明的尺寸、时限和复位字。
 * 不保存 FIFO，不采样，也不解释寄存器访问。
 * 位和偏移在 Enum。这里不另造一套更小的 FIFO 或更短的自检。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 协议身份
 *   2. BAR 与 MachineSpec
 *   3. 健康与采样
 *   4. 参考模型身份字
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      /* ------------------------------------------------------------------ */
      /* 1. 协议身份                                                         */
      /* ------------------------------------------------------------------ */

      /** 设备类协议。必须与 ZRNG1 逐字一致。 */
      export const ActiveProtocol = "ZRNG1";

      /** BAR0 第 0 页公共头协议。必须与 ZBAR1 逐字一致。 */
      export const BarProtocol = "ZBAR1";

      /**
       * ZRNG1 MAGIC 复位字。
       * ADR-014 写的是 `0x5A524E47`，字符 Z,R,N,G 从高位排到低位。
       * 32 位读出的就是这个字。
       */
      export const ZrngMagic = 0x5a524e47;

      /** ZRNG1 VERSION。major 在 [31:16]，minor 在 [15:0]。驱动要求 major = 1。 */
      export const ZrngVersion = 0x00010000;

      /**
       * ZBAR1 MAGIC。
       * 合同写的是 ASCII “ZBAR”。MMIO 是小端，读出的 32 位字按 ZIRQ1 模型的同样拼法。
       */
      export const ZbarMagic = 0x5241425a;

      /**
       * ZBAR1 ABI。major/minor 的拼法与 ZIRQ1 模型相同，这一版是 major 1、minor 0。
       * 合同要求 major 相等，没有另外公布一个不同的数。
       */
      export const ZbarAbi = 0x00010000;

      /* ------------------------------------------------------------------ */
      /* 2. BAR 与 MachineSpec                                               */
      /* ------------------------------------------------------------------ */

      /** MachineSpec `entropy.deviceId`。 */
      export const DeviceName = "trng0";

      /** MachineSpec `entropy.barIndex`。 */
      export const BarIndex = 0;

      /** `devices[trng0].bars[0].barSizeBytes`。BAR0 至少 8 KiB，这里就是 8192。 */
      export const BarSizeBytes = 8192;

      /**
       * 座位分给 trng0 的 BAR0 物理字节地址。
       * 规格只写了 MMIO 窗口和这一台的长度，没有写基址。
       * 窗口起点再占 8 KiB 会盖住 `iommu.baseBytes` 那一页，所以基址是再对齐一次之后的第一段。
       * 驱动使用的线性位地址是这个字节地址乘 8，写在 `Kernel/Drv/rng.mr` 的 `RngMmio::BarBase`。
       * 座位每次上电都重算一遍，对不上就停，避免驱动和窗口各写一个数。
       */
      export const BarBaseBytes = 3762331648;

      /** `REG_BLOCK` 相对 BAR0 的起点。ZRNG1 固定 `0x1000`。 */
      export const RegBlockOffset = 0x1000;

      /** `REG_BLOCK` 长度。一页，4 KiB。 */
      export const RegBlockSizeBytes = 4096;

      /** 页长。头页、寄存器块都按这一页对齐。 */
      export const PageBytes = 4096;

      /** MachineSpec `entropy.fifoWords`。硬件 FIFO 深度，不是采样寿命。 */
      export const FifoWords = 64;

      /**
       * DATA 中断水位。ADR-014 规定为 FIFO 深度的一半，不可编程。
       * 64 字的一半是 32 字。
       */
      export const WatermarkWords = 32;

      /** 一个 MMIO 字的字节数。ZBAR1 只允许 32 位访问。 */
      export const WordBytes = 4;

      /** 合法 MMIO 宽度。8/16/64 位都是总线 fault。 */
      export const MmioBits = 32;

      /** `devices[trng0].irqLine`。一条电平线。 */
      export const IrqLine = 20;

      /** `doorbellPages`。TRNG 没有用户门铃页。 */
      export const DoorbellPages = 0;

      /** `dmaQueues`。TRNG 没有 DMA。 */
      export const DmaQueues = 0;

      /** 这一页 BAR 的个数。TRNG 只有 BAR0。 */
      export const BarCount = 1;

      /** 能力项字节数。ZBAR1：id u16、version u8、flags u8、offset u32、length u32。 */
      export const CapEntryBytes = 12;

      /** 能力项 version。这一版 REG_BLOCK 描述是 1。 */
      export const CapVersion = 1;

      /** 32 位饱和上限。健康块计数和丢弃计数加到这里就停。 */
      export const U32Max = 0xffffffff;

      /** MachineSpec `reset.maxMs`。参考模型复位是同步的，必须落在这个上限里。 */
      export const ResetMaxMs = 100;

      /* ------------------------------------------------------------------ */
      /* 3. 健康与采样                                                       */
      /* ------------------------------------------------------------------ */

      /**
       * 启动自检要看完的原始字节。
       * ADR-014：至少一个完整 APT 窗口，1024 字节，通过前不得 READY，也不得把这些字节放进 FIFO。
       */
      export const StartupBytes = 1024;

      /** APT 窗口长度。非重叠的 1024 字节。 */
      export const AptWindowBytes = 1024;

      /** APT 截止。同一个窗口里某个字节值出现次数达到 18 即失败。 */
      export const AptCutoff = 18;

      /** RCT 截止。连续 4 个相同字节即失败。 */
      export const RctCutoff = 4;

      /**
       * stuck 时限，毫秒。
       * ENABLE 且 FIFO 未满，这么久没有新字就锁存。测试台用虚拟时钟，不在这里空等。
       */
      export const StuckMs = 100;

      /** 一个健康块的字节数。HEALTH_COUNT 按这个粒度饱和递增。 */
      export const HealthyBlockBytes = 32;

      /* ------------------------------------------------------------------ */
      /* 4. 参考模型身份字                                                   */
      /* ------------------------------------------------------------------ */

      /**
       * ZBAR1 DEVICE_ID。
       * 合同只写 class/instance，没有分配数值。
       * 高 16 位 1 是这一份参考 TRNG 的类号，低 16 位 0 是 trng0。
       * 驱动发现设备仍以 MAGIC、VERSION、能力链为准。
       */
      export const DeviceIdWord = 0x00010000;

      /** ZBAR1 DEVICE_REV。只作诊断，复位不改变。这一版参考模型是 1。 */
      export const DeviceRevWord = 0x00000001;
    }
  }
}
