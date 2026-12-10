/**
 * @module ZerOS.Hardware.Clock.TimerCommand
 * @description timer.set / cancel 以及停止、继续
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放命令字。不执行命令。
 * timer.read 不在这里：读计数、期限和状态就是读。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. TimerCommand
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      /**
       * COMMAND 的写值。
       * 0 不是命令。读 COMMAND 得到的 0 只表示没有残留的写脉冲。
       */
      export const TimerCommand = {
        /** 提交暂存的绝对期限并武装。清除停止和已经报到的到点。 */
        Set: 1,
        /** 解除武装并清掉到点。旧期限还读得到，但再也不会因为越过它而报告。 */
        Cancel: 2,
        /** 停止报告。不把绝对期限改成剩余时间。 */
        Stop: 3,
        /** 结束停止。不改绝对期限，也不重新武装。 */
        Continue: 4,
      } as const;

      /** `TimerCommand` 的取值。 */
      export type TimerCommandCode = (typeof TimerCommand)[keyof typeof TimerCommand];
    }
  }
}
