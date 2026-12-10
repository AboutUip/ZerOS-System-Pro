/**
 * @module ZerOS.Hardware.Iommu.FaultReason
 * @description 故障记录里的原因
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 与 FAULT_STATUS 的四个原因一一对应，给宿主记录 `{device, domain, iova, reason}`。
 * 字符串是英文 ASCII。不把总线 fault 和页表故障混在同一个枚举里。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. FaultReason
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** 第一次故障锁存的原因。重复故障不改这一个值。 */
      export const FaultReason = {
        /** 没有映射、空指针保护区、翻译未打开。 */
        OutOfRange: "out-of-range",
        /** 页存在，但读或写被 R/W 的 AND 结果拒绝。 */
        Permission: "permission",
        /** MAT=3、上一级 G、或 IOMMU 禁止的 X/U。 */
        Reserved: "reserved",
        /** IOVA 高 32 位不是 0。 */
        IovaHi: "iova-hi",
      } as const;

      /** `FaultReason` 的取值。 */
      export type FaultReasonCode = (typeof FaultReason)[keyof typeof FaultReason];
    }
  }
}
