/**
 * @module ZerOS.Hardware.Iommu.InvalidateBit
 * @description INVALIDATE 的命令位
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * ADR-013 写失效可以按地址、按域或全量。
 * 按这个名单从 bit0 起排。写这个寄存器只丢掉 IOTLB，不释放页表。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. InvalidateBit
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** INVALIDATE。没有置位的写是空操作。 */
      export const InvalidateBit = {
        /** 丢掉 `INVALIDATE_ADDR` 所在 4 KiB 页的 IOTLB。不授权释放页表。 */
        Address: 0x1,
        /** 丢掉 `INVALIDATE_DOMAIN` 的全部 IOTLB，并允许随后释放该域页表。 */
        Domain: 0x2,
        /** 丢掉所有域的 IOTLB，并允许随后释放这些域的页表。 */
        All: 0x4,
      } as const;
    }
  }
}
