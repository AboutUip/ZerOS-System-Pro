/**
 * @module ZerOS.Hardware.Dma.MmioFault
 * @description MMIO 总线 fault 分类
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 错位、宽度不对、越出 BAR 都是总线 fault，不是把寄存器读成 0。
 * 门铃页读，以及写门铃页里除 TAIL 以外的偏移，合同也规定为 fault。
 * 字符串是英文 ASCII，给错误帧和自检直接用。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. MmioFault
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /** 总线 fault 的原因。调用方据此投 SIGBUS，设备不返回数据。 */
      export const MmioFault = {
        /** 地址不是 4 的倍数。 */
        Misaligned: "misaligned",
        /** 不是 32 位访问。 */
        Width: "width",
        /** 地址不在 BAR0 内。 */
        OutOfRange: "out-of-range",
        /** 门铃页只写 offset 0 的 TAIL。读门铃，或写其他偏移。 */
        Doorbell: "doorbell",
      } as const;

      /** `MmioFault` 的取值。 */
      export type MmioFaultCode = (typeof MmioFault)[keyof typeof MmioFault];
    }
  }
}
