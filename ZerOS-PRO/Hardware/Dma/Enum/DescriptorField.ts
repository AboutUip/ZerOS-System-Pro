/**
 * @module ZerOS.Hardware.Dma.DescriptorField
 * @description ZDMA1 描述符字段偏移
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 32 字节布局以 Hardware-Contract §3 / ADR-013 §2.4 / ZDMA1 为准。
 * 这里只放偏移，不放 FLAGS / STATUS 的位。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. DescriptorField
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      /** 相对一个描述符起点的字节偏移。 */
      export const DescriptorField = {
        /** `0x00` IOVA_LO。 */
        IovaLo: 0x00,
        /** `0x04` IOVA_HI。v1 必须是 0。 */
        IovaHi: 0x04,
        /** `0x08` LENGTH。1 到 1 MiB。 */
        Length: 0x08,
        /** `0x0C` FLAGS。16 位。 */
        Flags: 0x0c,
        /** `0x0E` STATUS。16 位，紧挨在 FLAGS 后面。 */
        Status: 0x0e,
        /** `0x10` COOKIE。64 位，设备原样回写。 */
        Cookie: 0x10,
        /** `0x18` RESERVED。8 字节，必须是 0。 */
        Reserved: 0x18,
      } as const;
    }
  }
}
