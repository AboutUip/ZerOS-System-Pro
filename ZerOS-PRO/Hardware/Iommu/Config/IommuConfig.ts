/**
 * @module ZerOS.Hardware.Iommu.IommuConfig
 * @description ZIOMMU2 参考设备的合同常量
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放 `MachineSpec.json` 的 `iommu` / `mmioAperture` 和合同已经写明的页表形状、空指针保护区、静默时限。
 * 不保存域，不走页表，也不解释寄存器访问。
 * 位和偏移在 Enum。这里不把域数改小，也不另造一套页长。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 协议身份
 *   2. MachineSpec
 *   3. 页表与 IOVA
 *   4. 时限与 MMIO 窗口
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /* ------------------------------------------------------------------ */
      /* 1. 协议身份                                                         */
      /* ------------------------------------------------------------------ */

      /** 平台块协议。必须与 ZIOMMU2 逐字一致。 */
      export const ActiveProtocol = "ZIOMMU2";

      /**
       * 每设备一个域。
       * MachineSpec `iommu.domains` 的原文，不是域的个数。
       */
      export const DomainBinding = "per-device";

      /** MachineSpec `iommu.defaultDeny`。域创建出来是空的。 */
      export const DefaultDeny = true;

      /** MachineSpec `iommu.identityMap`。没有恒等映射。 */
      export const IdentityMap = false;

      /* ------------------------------------------------------------------ */
      /* 2. MachineSpec                                                      */
      /* ------------------------------------------------------------------ */

      /** `iommu.baseBytes`。平台块物理基址，只读规格，不在这里改。 */
      export const BaseBytes = 9663713280;

      /** `iommu.fault_irq`。故障线号，规格写的是 31。 */
      export const FaultIrq = 31;

      /** `iommu.domain_count`。规格写 16，参考模型不改小。 */
      export const DomainCount = 16;

      /** `iommu.iovaBits`。v1 的 IOVA 是 32 位。 */
      export const IovaBits = 32;

      /** `mmioAperture.baseBytes`。设备 MMIO 窗口，不能被映射进 DMA 域。 */
      export const ApertureBase = 9663709184;

      /** `mmioAperture.sizeBytes`。 */
      export const ApertureBytes = 515866624;

      /* ------------------------------------------------------------------ */
      /* 3. 页表与 IOVA                                                      */
      /* ------------------------------------------------------------------ */

      /** `iommu.pageBits`。页内偏移 12 位。 */
      export const PageBits = 12;

      /** 4 KiB。由 `pageBits` 得出，不另写一个更小的页。 */
      export const PageBytes = 1 << PageBits;

      /** `iommu.levels`。三级 9+9+9+12 位索引覆盖 32 位 IOVA。 */
      export const Levels = 3;

      /** `iommu.pteBytes`。页表项 8 字节。 */
      export const PteBytes = 8;

      /** `iommu.tableEntries`。每一级 512 项，512×8 = 4 KiB。 */
      export const TableEntries = 512;

      /**
       * `iommu.guardBytes`。
       * IOVA `[0, 65536)` 是空指针保护区，不能装映射。
       */
      export const GuardBytes = 65536;

      /**
       * 32 位 IOVA 空间的上界，不含该地址。
       * 不能写成 `1 << 32`：JavaScript 的移位只看低 5 位，`1 << 32` 会变成 1。
       */
      export const IovaLimit = 2 ** IovaBits;

      /** PTE 的 PFN 从 bit12 起，物理页号最多 21 位。 */
      export const PfnBits = 21;

      /** 能放进 64 位 PTE 的最高页对齐物理地址，当前为 8 GiB。 */
      export const PaLimit = 2 ** PfnBits * PageBytes;

      /* ------------------------------------------------------------------ */
      /* 4. 时限与 MMIO 窗口                                                 */
      /* ------------------------------------------------------------------ */

      /**
       * 失效与复位的端到端上限，毫秒。
       * 合同写的是小于 100；等于或超过 100 就是超时，页表仍不释放。
       */
      export const QuiesceMs = 100;

      /**
       * 平台块长度。
       * 合同没有另给字节数。这一页盖住规格基址，寄存器只占页首，其余读 0。
       */
      export const BlockBytes = 4096;

      /** 一次 MMIO 的字节数。只接受 32 位自然对齐访问。 */
      export const WordBytes = 4;

      /** 合法 MMIO 宽度。8/16/64 位都是总线 fault。 */
      export const MmioBits = 32;

      /** 32 位寄存器能写下的最大值。 */
      export const U32Max = 0xffffffff;
    }
  }
}
