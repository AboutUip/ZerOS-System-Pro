/**
 * @module ZerOS.Hardware.Iommu.StatusBit
 * @description STATUS 的位
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * ADR-013 写 STATUS 是 ready、error、当前域数，没有位号。
 * ready / error 放在低两位，域数放在 bit8–15，16 个域放得下。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. StatusBit
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      /** STATUS。只读。 */
      export const StatusBit = {
        /** 翻译已打开，并且没有未完成的失效或超时隔离。 */
        Ready: 0x1,
        /** 有域被冻住、命令被拒绝，或失效超时。 */
        Error: 0x2,
        /** 已绑定域数的位移。计数值占 bit8–15。 */
        CountShift: 8,
        /** bit8–15。 */
        CountMask: 0xff00,
      } as const;
    }
  }
}
