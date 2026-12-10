/**
 * @module ZerOS.Hardware.Dma.BarRegister
 * @description ZBAR1 公共头偏移
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只列 BAR0 第 0 页已经写在 Hardware-Contract §1.1 / ADR-013 §2.2 里的偏移。
 * 不放 ZDMA1 环寄存器，也不解释读写副作用。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. BarRegister
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /**
       * 相对 BAR0 的公共头偏移。
       * `0x034` 起是能力项区，不在这张寄存器表里。
       */
      export const BarRegister = {
        /** `0x000` MAGIC，只读。 */
        Magic: 0x000,
        /** `0x004` ABI，只读。 */
        Abi: 0x004,
        /** `0x008` DEVICE_ID，只读。 */
        DeviceId: 0x008,
        /** `0x00C` DEVICE_REV，只读。 */
        DeviceRev: 0x00c,
        /** `0x010` CAP_BITS_LO。合同没有给 DMA 引擎分配能力位，参考模型读 0。 */
        CapBitsLo: 0x010,
        /** `0x014` CAP_BITS_HI。 */
        CapBitsHi: 0x014,
        /** `0x018` BAR_COUNT。 */
        BarCount: 0x018,
        /** `0x01C` CAP_LIST_OFF，相对 BAR0。必须 4 字节对齐。 */
        CapListOff: 0x01c,
        /** `0x020` CAP_LIST_LEN，字节。 */
        CapListLen: 0x020,
        /** `0x024` RESET_CTRL。bit0 触发，不锁存。 */
        ResetCtrl: 0x024,
        /** `0x028` RESET_STATUS。0 完成，1 忙，2 失败。 */
        ResetStatus: 0x028,
        /** `0x02C` DEVICE_STATUS。 */
        DeviceStatus: 0x02c,
        /** `0x030` ERROR，W1C。 */
        Error: 0x030,
        /**
         * 能力项区起点。
         * 头表在 `0x030` 结束，下一项 12 字节能力从这里排。必须 4 字节对齐。
         */
        CapArea: 0x034,
      } as const;
    }
  }
}
