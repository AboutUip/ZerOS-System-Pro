/**
 * @module ZerOS.Hardware.Clock.TimerRegister
 * @description 定时器寄存器块的字偏移
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 偏移相对寄存器块起点，不是总线地址。总线基址在 ClockWindow，不在这里。
 * 数值是实现约定：ZCLK1 没有寄存器表。顺序在这里定死，别的文件不要再写一套。
 * Magic 到 DeadlineHi 的字序号不能再改。实时钟和偏移只接在后面。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. TimerRegister
 */

import { ZerOS as ConfigRoot } from "../Config/ClockConfig";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      const origin = ConfigRoot.Hardware.Clock.BlockOrigin;
      const step = ConfigRoot.Hardware.Clock.WordBytes;

      /**
       * 客机可见的 16 个字。
       * 乘数是字序号。计数、期限、实时钟和偏移都各占低半字、高半字。
       * 实时钟在前、偏移在后，和「计数在前、可编程的期限在后」同一顺序。
       */
      export const TimerRegister = {
        /** 只读。实现约定的 ZCLK。 */
        Magic: origin,
        /** 只读。实现约定的布局版本。 */
        Version: origin + step,
        /** 只读。这一台设备实际的核数。 */
        CoreCount: origin + step * 2,
        /** 只读。ZCLK1 向量，不可编程。 */
        Vector: origin + step * 3,
        /** 选择后面几个寄存器作用的核。越界是 fault，不改当前选择。 */
        CoreSelect: origin + step * 4,
        /** 这一核的模式。上电是 tickless。 */
        Mode: origin + step * 5,
        /**
         * 写命令，读回始终是 0。
         * Set / Cancel / Stop / Continue 都从这里进去。timer.read 不是命令，是读计数和期限。
         */
        Command: origin + step * 6,
        /**
         * 只读。读它才会用当前时间核对比较器。
         * tickless 只可能置上到点。固定 tick 还可能把期限推进到下一拍。
         */
        Status: origin + step * 7,
        /** 只读。采样时间源的低 32 位，并锁存整条 64 位。 */
        CountLo: origin + step * 8,
        /** 只读。有锁存时返回锁存的高 32 位，避免两个半字之间时间往前走。 */
        CountHi: origin + step * 9,
        /**
         * 期限的低 32 位。
         * 写入只进暂存。读到的是已经 Set 的绝对期限，不是暂存。
         */
        DeadlineLo: origin + step * 10,
        /** 期限的高 32 位。和低半字一样，Set 才提交。两个半字谁先写都可以。 */
        DeadlineHi: origin + step * 11,
        /**
         * 只读。CLOCK_REALTIME 的低 32 位。
         * 读它时采样「当前单调纳秒 + 有符号偏移」，并锁存整条 64 位。
         */
        RealtimeLo: origin + step * 12,
        /** 只读。有锁存时返回这次实时钟采样的高 32 位。 */
        RealtimeHi: origin + step * 13,
        /**
         * 有符号偏移的低 32 位。
         * 写入马上替换这一半，不经过 Set，也不改单调计数和已提交的期限。
         */
        OffsetLo: origin + step * 14,
        /** 有符号偏移的高 32 位。最高位是补码符号。和低半字一样，写入马上生效。 */
        OffsetHi: origin + step * 15,
      } as const;
    }
  }
}
