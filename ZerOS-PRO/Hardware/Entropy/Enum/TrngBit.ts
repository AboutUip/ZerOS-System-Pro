/**
 * @module ZerOS.Hardware.Entropy.TrngBit
 * @description ZRNG1 寄存器位与错误码
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 位和错误码按 ADR-014 §2.1 / §2.2 的编号放置。
 * 不在这里增加合同没有的位。保留位读 0、写忽略，由设备实现，不单列一个“保留枚举”。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. CONTROL / STATUS / IRQ / HEALTH / CAPS
 *   2. 错误码
 *   3. 内部阶段
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      /* ------------------------------------------------------------------ */
      /* 1. 寄存器位                                                         */
      /* ------------------------------------------------------------------ */

      /** CONTROL。bit2 SOFT_RESET 写 1 触发后自清，读回始终是 0。 */
      export const ControlBit = {
        /** 0 是 OFF，1 进入自检然后产数。 */
        Enable: 0x1,
        /** 与 IRQ_MASK 一起决定电平线是否拉高。 */
        IrqEnable: 0x2,
        /** 仅在当前 ENABLE 为 0 时生效。清 FIFO、健康锁存、计数和 ERROR。 */
        SoftReset: 0x4,
      } as const;

      /** STATUS，只读。 */
      export const StatusBit = {
        Ready: 0x1,
        Busy: 0x2,
        HealthFail: 0x4,
        Stuck: 0x8,
        FifoFull: 0x10,
        Error: 0x20,
      } as const;

      /**
       * IRQ_STATUS 与 IRQ_MASK 共用的位。
       * 电平线在 IRQ_EN 且 `(IRQ_STATUS & IRQ_MASK) != 0` 时保持为高。
       */
      export const IrqBit = {
        /** FIFO 字数达到水位。 */
        Data: 0x1,
        HealthFail: 0x2,
        Stuck: 0x4,
        Overflow: 0x8,
        /** 空读 DATA。这是驱动错误，不是产数停止。 */
        Underrun: 0x10,
      } as const;

      /** HEALTH_STATUS，只读。失败位锁存到 SOFT_RESET。 */
      export const HealthBit = {
        RctFail: 0x1,
        AptFail: 0x2,
        Stuck: 0x4,
        StartupFail: 0x8,
        Warmup: 0x10,
        Healthy: 0x20,
      } as const;

      /**
       * CAPS。
       * bit0–5 是能力，bit8–15 是 FIFO 字数减 1。bit6、bit7 和 bit16 以上保留。
       */
      export const CapsBit = {
        Data32: 0x1,
        Rct: 0x2,
        Apt: 0x4,
        Stuck: 0x8,
        LevelIrq: 0x10,
        Fifo: 0x20,
      } as const;

      /** CAPS 里 FIFO 深度字段的起点。字段值是字数减 1。 */
      export const CapsFifoDepthShift = 8;

      /* ------------------------------------------------------------------ */
      /* 2. 错误码                                                           */
      /* ------------------------------------------------------------------ */

      /**
       * ZRNG1 ERROR 寄存器的错误码。
       * E1/E2/E9 由驱动在探针里判定。设备会写下 E3–E8 里实际发生的那一个。
       * 健康失败会盖过溢出和空读；警告不会盖过健康失败。只有 SOFT_RESET 清掉。
       */
      export const ErrorCode = {
        None: 0,
        BadMagic: 1,
        BadVersion: 2,
        SelfTest: 3,
        Rct: 4,
        Apt: 5,
        Stuck: 6,
        Overflow: 7,
        Underrun: 8,
        FifoTimeout: 9,
      } as const;

      /* ------------------------------------------------------------------ */
      /* 3. 内部阶段                                                         */
      /* ------------------------------------------------------------------ */

      /**
       * 设备内部阶段。不是寄存器。
       * OFF → WARMUP → READY，任一健康失败进入 FAILED。
       * FAILED 只能由 SOFT_RESET 加上一次成功自检离开。
       */
      export const DevicePhase = {
        Off: 0,
        Warmup: 1,
        Ready: 2,
        Failed: 3,
      } as const;

      /** `DevicePhase` 的取值。变量要用这个联合，避免被收成单个字面量。 */
      export type DevicePhaseCode = (typeof DevicePhase)[keyof typeof DevicePhase];

      /** `ErrorCode` 的取值。 */
      export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];
    }
  }
}
