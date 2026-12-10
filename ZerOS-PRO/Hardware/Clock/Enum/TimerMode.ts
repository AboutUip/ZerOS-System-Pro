/**
 * @module ZerOS.Hardware.Clock.TimerMode
 * @description 一颗核的定时方式
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放模式字。不切换模式，也不推进期限。
 * 上电必须是 tickless。固定 tick 只有客机写出对应的字才生效。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. TimerMode
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      /** MODE 寄存器的合法值。别的值是 fault，不改当前模式。 */
      export const TimerMode = {
        /**
         * 默认。
         * 绝对期限到了只报告一次，不按周期重装，也不睡眠。
         */
        Tickless: 0,
        /**
         * 显式调试。
         * 到点后把期限推进到同一相位的下一拍。周期是配置里的 1 kHz，不是一条空等循环。
         */
        FixedTick: 1,
      } as const;

      /** `TimerMode` 的取值。 */
      export type TimerModeCode = (typeof TimerMode)[keyof typeof TimerMode];
    }
  }
}
