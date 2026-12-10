/**
 * @module ZerOS.Hardware.Clock.CoreTimer
 * @description 一颗核上的比较器状态
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放一颗核要记住的期限、模式和到点。
 * 不读时间，也不解释总线访问。
 * 单调计数不存在这里。每核读到的纳秒都来自同一只 HostClock，这里只暂存半字锁存。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. CoreTimer
 */

import type { ZerOS as ModeRoot } from "../Enum/TimerMode";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      /**
       * 一颗核的比较器。
       * `deadline` 是已经 Set 的绝对纳秒。停止和继续都不把它改成剩余时间。
       * `stageLo` / `stageHi` 是客机写过、但还没 Set 的半字。
       */
      export interface CoreTimer {
        /** 这一核的模式。上电是 tickless。 */
        mode: ModeRoot.Hardware.Clock.TimerModeCode;
        /** 已提交的绝对期限。Cancel 之后仍可读取，但不再武装。 */
        deadline: bigint;
        /** 客机写入的期限低 32 位。Set 之前不影响 `deadline`。 */
        stageLo: number;
        /** 客机写入的期限高 32 位。Set 之前不影响 `deadline`。 */
        stageHi: number;
        /** Set 之后为真，Cancel 之后为假。 */
        armed: boolean;
        /** Stop 之后为真。为真时到点不报告，固定 tick 也不把期限向前推。 */
        stopped: boolean;
        /** 已经到过点。粘住，直到 Cancel 或下一次 Set。 */
        pending: boolean;
        /**
         * COUNT_LO 采样到的整条 64 位。
         * 不是客机寄存器。紧接着的 COUNT_HI 用它，避免两个半字之间时间源往前走。
         */
        countLatch: bigint;
        /** 为真时 COUNT_HI 读锁存。下一次 COUNT_LO 重新采样并替换锁存。 */
        countLatchReady: boolean;
      }
    }
  }
}
