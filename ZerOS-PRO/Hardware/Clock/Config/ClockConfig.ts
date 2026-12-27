/**
 * @module ZerOS.Hardware.Clock.ClockConfig
 * @description ZCLK2 定时器设备的合同常数
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放协议已经点名的向量、1 kHz，以及这一版寄存器块的尺寸。
 * 不读 HostClock，不保存比较器，也不解释访问。
 * ZCLK2 没有寄存器偏移表。这里的布局是实现约定，不是协议字段。
 * 时间源、Hz 和确定性 seed 在 MachineSpec 的 clock 段。这里只留下计数器的纳秒单位，
 * 以及调试用的 1 kHz。设备启动时去读规格；缺字段或越界由读规格的那一边失败。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 协议身份
 *   2. 位宽与寄存器块
 *   3. 固定 tick
 *   4. MachineSpec 时间源
 */

import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      /* ------------------------------------------------------------------ */
      /* 1. 协议身份                                                         */
      /* ------------------------------------------------------------------ */

      /** 设备遵循的协议。必须与 ZCLK2 逐字一致。 */
      export const ActiveProtocol = "ZCLK2";

      /**
       * 实现约定的 MAGIC。
       * 字符 Z,C,L,K 从低位排到高位，MMIO 小端读出这个字。
       * 不是 ZCLK2 条文里的字段，只让客机认出这一块寄存器。
       */
      export const ZclkMagic = 0x4b4c435a;

      /**
       * 实现约定的版本字。
       * major 在 [31:16]，minor 在 [15:0]。不是协议版本号。
       * major 1 的前 12 个字保持原偏移。minor 1 只在 DEADLINE_HI 后面接上实时钟和偏移。
       */
      export const ZclkVersion = 0x00010001;

      /**
       * ZCLK2 的 timer 向量。
       * 客机只能从只读 VECTOR 读到这个号。
       * 这一刀不把 0x11 送进客程序。到点事件走下面的电平线，进已经存在的那一台 ZIRQ2。
       */
      export const TimerVector = 0x11;

      /**
       * 送进现有 ZIRQ2 的电平线。
       * MachineSpec 的 clock 段没有 irqLine。trng0 占用 20，参考 DMA 占用 21，IOMMU fault 占用 31。
       * 18 只是这一只钟的线，和上面的向量 0x11 不是同一个数。
       * 控制器仍按自己的规则把这条线编成 0x20 起的外部向量。这里不另造一台控制器。
       */
      export const IrqLine = 18;

      /**
       * 默认比较器槽数。
       * 与当前 MachineSpec `coreCount` 的 8 相同。
       * 核数不从规格里读。规格这一步只提供 clock 段。
       * 构造时可以少建，不能多建。
       */
      export const CoreCount = MachineLayoutRoot.Hardware.Machine.CoreCount;

      /* ------------------------------------------------------------------ */
      /* 2. 位宽与寄存器块                                                   */
      /* ------------------------------------------------------------------ */

      /** ZCLK2：每核单调计数和比较器都是 64 位。 */
      export const CounterBits = 64;

      /** 一个 64 位值拆成两个客机可见的半字。JS 的 `<<` 不能用来做 32 位以上的移位。 */
      export const HalfBits = CounterBits / 2;

      /** 半字能表达的最大无符号值。 */
      export const U32Max = (2 ** HalfBits) - 1;

      /** 64 位计数的最大值。再大的时间源读数直接拒绝，不回绕成一只新钟。 */
      export const U64Max = (1n << BigInt(CounterBits)) - 1n;

      /** 客机一次访问的字节数。64 位值要用连续两次 32 位访问。 */
      export const WordBytes = HalfBits / 8;

      /** 合法 MMIO 宽度。8/16/64 位都是总线 fault，避免把一次期限拆坏。 */
      export const MmioBits = HalfBits;

      /** 寄存器块的起点。本步没有总线基址，偏移只相对这一块。 */
      export const BlockOrigin = 0;

      /**
       * 寄存器个数。
       * 前 12 个仍是 MAGIC、VERSION、CORE_COUNT、VECTOR、CORE_SELECT、MODE、
       * COMMAND、STATUS、COUNT_LO、COUNT_HI、DEADLINE_LO、DEADLINE_HI。
       * 后 4 个是 REALTIME_LO、REALTIME_HI、OFFSET_LO、OFFSET_HI。
       * 实时钟不是第二时间源，只是单调纳秒加一个有符号偏移。
       */
      export const RegisterCount = 16;

      /** 寄存器块长度。总线基址在 ClockWindow，不在这里。块长本身不必按页对齐。 */
      export const RegisterBytes = RegisterCount * WordBytes;

      /* ------------------------------------------------------------------ */
      /* 3. 固定 tick                                                        */
      /* ------------------------------------------------------------------ */

      /**
       * 调试用固定 tick。ZCLK2 写的是 1 kHz。
       * 生产默认是 tickless，设备不会因为这个数去睡眠或空转。
       * 这不是 MachineSpec `clock.hz`。计数器仍是每数 1 纳秒。
       */
      export const FixedTickHz = 1000;

      /**
       * HostClock.nowNs 的单位是纳秒：宿主毫秒乘 1_000_000。
       * 一秒钟的纳秒数放在这里，周期由它和 FixedTickHz 相除得到。
       */
      export const NanosPerSecond = 1000000000n;

      /** 1 kHz 的绝对周期。固定 tick 的下一次期限始终落在这个节拍上。 */
      export const FixedTickPeriodNs = NanosPerSecond / BigInt(FixedTickHz);

      /* ------------------------------------------------------------------ */
      /* 4. MachineSpec 时间源                                               */
      /* ------------------------------------------------------------------ */

      /**
       * MachineSpec `clock.source` 唯一合法的名字。
       * 单调计数的默认读口是 HostClock.nowNs，单位是纳秒。
       * 规格写成别的名字就不是这一只钟。设备启动时拒绝，不改去读另一套时间。
       */
      export const HostMonotonicSource = "host-monotonic-ns";
    }
  }
}
