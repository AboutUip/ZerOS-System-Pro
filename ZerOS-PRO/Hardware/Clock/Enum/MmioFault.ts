/**
 * @module ZerOS.Hardware.Clock.MmioFault
 * @description 定时器寄存器访问的失败分类
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 错位、宽度不对、越出寄存器块、写了不该写的值，都是 fault。
 * 设备不因此改比较器。字符串是英文 ASCII，自检直接拿来比对。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. MmioFault
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      /** 一次失败访问的原因。调用方看到 fault，寄存器保持原样。 */
      export const MmioFault = {
        /** 地址不是一字对齐。 */
        Misaligned: "misaligned",
        /** 不是约定的 32 位访问。 */
        Width: "width",
        /** 地址不在寄存器块内。 */
        OutOfRange: "out-of-range",
        /** 模式、命令、核号不在枚举里，或写了只读寄存器。 */
        Invalid: "invalid",
      } as const;

      /** `MmioFault` 的取值。 */
      export type MmioFaultCode = (typeof MmioFault)[keyof typeof MmioFault];
    }
  }
}
