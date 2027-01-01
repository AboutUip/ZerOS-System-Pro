/**
 * @module ZerOS.Hardware.Clock.TimerDevice
 * @description 客机可见定时器的宿主表面
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述自检和将来的主板能调用的操作。
 * 不实现寄存器，不提供驱动，也不把设备坐上主板。
 * 启动时读到的时间源、Hz 和 seed 放在设备上，供自检读回。它们不是新的客机寄存器。
 * 电平通知也不是客机寄存器。设备不持有中断控制器。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. TimerOptions
 *   2. TimerDevice
 */

import type { ZerOS as MmioRoot } from "./MmioResult";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Clock {
      /**
       * 创建时可以换时间读口，或少建几颗核。
       * 都不传时，每核计数读 HostClock.nowNs，槽数用配置里的核数。
       * 换上的读口仍是单调纳秒，不是另一条会漂移的时间轴。
       * `clock` 不传时读 MachineSpec 的 clock 段。传了就必须自洽，缺字段不会用文件里的值填上。
       */
      export interface TimerOptions {
        /** 返回 64 位以内的单调纳秒。测试台给虚拟读口，避免真的等 1 毫秒。 */
        readonly now?: () => bigint;
        /** 比较器个数。必须是 1 到配置核数之间的整数。 */
        readonly coreCount?: number;
        /**
         * 要核过的 clock 段。
         * 自检用它换 seed，或递一个缺字段的对象。它不改变单调计数的读口。
         */
        readonly clock?: unknown;
        /**
         * 电平变化时通知座位。
         * 高表示至少有一核到期且仍武装、也没有停在停止里。
         * 不传就只把电平留在设备上。这不是客机寄存器，也不另做一台中断控制器。
         */
        readonly onLevel?: (high: boolean) => void;
        /** Publish the visible high half on latch changes, including core selection. */
        readonly onLatch?: (realtime: boolean, high: number | null) => void;
      }

      /**
       * 一块已经上电的定时器寄存器。
       * `read` / `write` 的 offset 相对寄存器块起点，不是总线地址。
       * `bits` 必须是 32。实时钟和偏移也在这块里。
       * `source` / `hz` / `seed` 是启动时从规格读来的，不是客机寄存器。
       * `irqLine` 是送进现有 ZIRQ2 的线号。协议向量仍由只读 VECTOR 给出，不从这里投进客程序。
       */
      export interface TimerDevice {
        /** 规格里的时间源。这一只设备只可能是宿主单调纳秒。 */
        readonly source: string;
        /** 规格里的 Hz。计数器每秒的个数，不是调试用的 1 kHz。 */
        readonly hz: number;
        /** 规格里的确定性 seed。读得回，但不加到单调计数上。 */
        readonly seed: number;
        read(offset: number, bits: number): MmioRoot.Hardware.Clock.MmioResult;
        write(offset: number, bits: number, value: number): MmioRoot.Hardware.Clock.MmioResult;
        /** 电平线当前是否为高。高表示到期且仍武装。 */
        lineAsserted(): boolean;
        /** 现有 ZIRQ2 上这一只钟使用的线号。 */
        irqLine(): number;
        powerOff(): void;
      }
    }
  }
}
