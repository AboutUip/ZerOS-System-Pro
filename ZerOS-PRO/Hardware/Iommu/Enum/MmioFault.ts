/**
 * @module ZerOS.Hardware.Iommu.MmioFault
 * @description 平台块的总线 fault 分类
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 错位、宽度不对、越出这一页都是总线 fault，不是把寄存器读成 0。
 * 字符串是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. MmioFault
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** 总线 fault 的原因。调用方据此拒绝这次访问，块内状态不变。 */
      export const MmioFault = {
        /** 地址不是 4 的倍数。 */
        Misaligned: "misaligned",
        /** 不是 32 位访问。 */
        Width: "width",
        /** 地址不在平台块这一页里。 */
        OutOfRange: "out-of-range",
      } as const;

      /** `MmioFault` 的取值。 */
      export type MmioFaultCode = (typeof MmioFault)[keyof typeof MmioFault];
    }
  }
}
