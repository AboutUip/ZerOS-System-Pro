/**
 * @module ZerOS.Hardware.Dma.RegisterEffect
 * @description 一次队列寄存器写的归类
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 这不是 MMIO 寄存器，也不是协议错误码。
 * 只用来区分：写进了已实现寄存器、写了只读寄存器、或者根本没有这只寄存器。
 * 未实现寄存器由 BAR 壳置 `ERROR.UNIMPLEMENTED`。这里不置位。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. RegisterEffect
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /** 队列寄存器写的三种归类。 */
      export const RegisterEffect = {
        /** 已实现，并且这次写被接受（数值未必改变，例如被拒绝的 TAIL）。 */
        Applied: "applied",
        /** 寄存器存在，但是只读，写被忽略。 */
        Ignored: "ignored",
        /** 这个偏移不是合同点名的寄存器。 */
        Missing: "missing",
      } as const;

      /** `RegisterEffect` 的取值。 */
      export type RegisterEffectCode = (typeof RegisterEffect)[keyof typeof RegisterEffect];
    }
  }
}
