/**
 * @module ZerOS.Hardware.DeviceBus.DeviceBusLayout
 * @description Shared supervisor DeviceBus v1 layout (contract-aligned).
 *
 * The DeviceBus region sits immediately after the legacy ZKP2/ZPP2 input rings
 * inside the same shared supervisor page. All guest-visible addresses are bit
 * addresses; each octet is eight bits apart. 64-bit header words are
 * little-endian.
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace DeviceBus {
      /** First bit of the DeviceBus region in supervisor memory (byte-addressable tail). */
      export const DeviceBusBaseBit = 704646784;
      export const DeviceBusBaseBits = DeviceBusBaseBit;
      export const DeviceBusBitLength = 2097152;
      export const DeviceBusEndBit = DeviceBusBaseBit + DeviceBusBitLength;
      export const DeviceBusBytes = DeviceBusBitLength / 8;

      export const DeviceBusMagic = 0x32534244n;
      export const DeviceBusVersion = 1n;
      export const DeviceBusMaxSlots = 16;

      export const DeviceBusState = {
        Empty: 0,
        Present: 1,
        Error: 2,
      } as const;

      export const DeviceBusResource = {
        Mailbox: 1,
      } as const;

      export const DeviceBusHeaderBit = {
        Magic: 0,
        Version: 64,
        SlotCount: 128,
        HotplugSeq: 192,
        ReservedEnd: 1024,
      } as const;

      export const DeviceBusHeaderByte = {
        Magic: 0,
        Version: 8,
        SlotCount: 16,
        HotplugSeq: 24,
        Bytes: 128,
      } as const;

      export const DeviceBusSlotBit = {
        TableBase: 1024,
        Stride: 4096,
        Generation: 0,
        State: 64,
        ResourceMask: 128,
        Reserved: 192,
        ClassName: 256,
        Vendor: 768,
        Device: 1280,
        Protocol: 1792,
      } as const;

      export const DeviceBusSlotByte = {
        TableBase: 128,
        Stride: 512,
        Generation: 0,
        State: 8,
        ResourceMask: 16,
        Reserved: 24,
        ClassName: 32,
        Vendor: 96,
        Device: 160,
        Protocol: 224,
        StringBytes: 64,
      } as const;

      export const DeviceBusMailboxBit = {
        Base: 131072,
        SlotStride: 98304,
        /* 契约 v1 写 +32768 位，但 H2G 头 1024 位 + 4096 B 数据 = 33792 位，
           32768 位会与 H2G 数据最后 128 B 重叠。实际 G2H 基址改到 +33792 位。 */
        SecondRing: 33792,
        ContractSecondRing: 32768,
        Producer: 0,
        Consumer: 64,
        Generation: 128,
        Overflow: 192,
        HeaderEnd: 1024,
        DataCapacityBytes: 4096,
      } as const;

      export const DeviceBusMailboxByte = {
        Base: 16384,
        SlotStride: 12288,
        SecondRing: 4224,
        Producer: 0,
        Consumer: 8,
        Generation: 16,
        Overflow: 24,
        HeaderBytes: 128,
        DataBase: 128,
        CapacityBytes: 4096,
      } as const;
    }
  }
}
