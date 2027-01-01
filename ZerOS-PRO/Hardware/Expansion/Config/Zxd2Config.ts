/**
 * @module ZerOS.Hardware.Expansion.Zxd2Config
 * @description ZXD2 扩展口 BAR 的参考寄存器合同
 *
 * BAR 内是 32 位寄存器、SQ/CQ 环和输入/结果窗。SQ/CQ 直接放在 BAR 里，
 * 门铃只公布累计下标；设备异步处理后再写 CQ，避免在 MemoryLink 事务里重入。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Expansion {
      /** 队列 0 提供控制操作；数据队列 1..QueueCount 承载 NAS 请求。 */
      export const ActiveProtocol = "ZXD2";
      export const BarProtocol = "ZBAR2";
      /** 第一个扩展口 BAR 的字节基址：IOMMU 那一整页之后。 */
      export const BarBaseBytes = 9663938560;
      export const BarSizeBytes = 65536;
      export const PageBytes = 4096;
      export const WordBytes = 4;
      export const MmioBits = 32;
      export const U32Max = 4294967295;
      /** NAS 扩展口编号。 */
      export const PortIndex = 2;
      /** 完成中断基线与数量：队列 0..8 各用 22..30（18/20/21/31 已被其他设备占用）。 */
      export const IrqBaseLine = 22;
      export const IrqLineCount = 9;
      export const Endpoint = 1;
      export const Generation = 1;
      export const QueueCount = 8;
      /** 每队列 BAR 环深度。只影响 BAR 内 SQ/CQ 槽数，不改变 ZXD2 合同上限。 */
      export const Depth = 4;
      export const SqBytes = 96;
      export const CqBytes = 64;
      export const InputBytes = 512;
      export const ResultBytes = 64;
      /** BAR 内 IOMMU 租约数据窗：32 KiB，8 个 4 KiB 页。 */
      export const BulkBase = 0x4000;
      export const BulkBytes = 32768;
      export const LeaseDeviceId = 0x5a440001;
      export const LeasePaBase = 0x5a440000;
      /** 单请求 512 MiB 大租约（IOMMU 直连页映射）。 */
      export const BigLeaseBytes = 536870912;
      /** 512 MiB 大租约 PA 起点 4.5 GiB，超过 4 GiB 以覆盖 64 位 IOMMU 页表路径。 */
      export const BigLeasePaBase = 0x120000000;
      /** 小端 32 位读出的字节是 'Z''X''D''2'。 */
      export const Magic = 0x3244585a;
      export const Abi = 1;
      export const CapsSq = 1;
      export const CapsCq = 2;
      export const CapsIrq = 4;
      export const CapsAsync = 8;
    }
  }
}
