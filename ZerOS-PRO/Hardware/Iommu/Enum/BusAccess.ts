/**
 * @module ZerOS.Hardware.Iommu.BusAccess
 * @description 一次设备访问的方向
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 翻译只区分读和写。IOMMU 映射没有执行权限，这里不提供取指。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. BusAccess
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** 设备对一个 IOVA 发起的访问。 */
      export const BusAccess = {
        /** 需要叶项和上一级都有 R。 */
        Read: "read",
        /** 需要叶项和上一级都有 W。 */
        Write: "write",
      } as const;

      /** `BusAccess` 的取值。 */
      export type BusAccessCode = (typeof BusAccess)[keyof typeof BusAccess];
    }
  }
}
