/**
 * @module ZerOS.Hardware.Entropy.TrngRegister
 * @description ZRNG1 寄存器偏移
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 偏移相对 REG_BLOCK，不相对 BAR0。绝对地址是 `0x1000 + 偏移`。
 * 数值来自 ADR-014 §2.1，不在这里改顺序或插入新寄存器。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. TrngRegister
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      /** REG_BLOCK 相对偏移。`0x034–0xFFF` 是保留区，不在这张表里。 */
      export const TrngRegister = {
        /** `0x000` MAGIC，只读。 */
        Magic: 0x000,
        /** `0x004` VERSION，只读。 */
        Version: 0x004,
        /** `0x008` CAPS，只读。 */
        Caps: 0x008,
        /** `0x00C` CONTROL。 */
        Control: 0x00c,
        /** `0x010` STATUS，只读。 */
        Status: 0x010,
        /** `0x014` IRQ_STATUS，写 1 清对应位。 */
        IrqStatus: 0x014,
        /** `0x018` IRQ_MASK。 */
        IrqMask: 0x018,
        /** `0x01C` FIFO_LEVEL，只读。轮询只读这一处，不许读 DATA。 */
        FifoLevel: 0x01c,
        /** `0x020` DATA，只读。读出并弹出一个 32 位字。 */
        Data: 0x020,
        /** `0x024` HEALTH_STATUS，只读。 */
        HealthStatus: 0x024,
        /** `0x028` HEALTH_COUNT，只读。 */
        HealthCount: 0x028,
        /** `0x02C` SAMPLES_DROPPED，只读。 */
        SamplesDropped: 0x02c,
        /** `0x030` ERROR，只读。粘滞，只有 SOFT_RESET 清。 */
        Error: 0x030,
      } as const;
    }
  }
}
