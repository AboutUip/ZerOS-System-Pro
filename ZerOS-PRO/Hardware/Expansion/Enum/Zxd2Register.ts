/**
 * @module ZerOS.Hardware.Expansion.Zxd2Register
 * @description ZXD2 BAR 寄存器与环偏移（字节）
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Expansion {
      export const Zxd2Register = {
        Magic: 0x000,
        Abi: 0x004,
        Endpoint: 0x008,
        Generation: 0x00c,
        Queues: 0x010,
        Depth: 0x014,
        Caps: 0x018,
        CompletedLo: 0x01c,
        CompletedHi: 0x020,
        SqTail: 0x024,
        CqHead: 0x028,
        CqTail: 0x02c,
        IrqStatus: 0x030,
        IrqMask: 0x034,
        Error: 0x038,
        Status: 0x03c,
        SqBase: 0x040,
        CqBase: 0x044,
        ResultBase: 0x048,
        InputBase: 0x04c,
        LeaseState: 0x050,
        LeaseAcquire: 0x054,
        LeaseRelease: 0x058,
        LeaseIovaLo: 0x05c,
        LeaseIovaHi: 0x060,
        LeaseBytes: 0x064,
        RegionCount: 0x068,
        RegionSize: 0x06c,
        RegionRights: 0x070,
        RegionWidths: 0x074,
        BigState: 0x078,
        BigIovaLo: 0x07c,
        BigIovaHi: 0x080,
        BigBytes: 0x084,
        BigHeadLo: 0x088,
        BigTailLo: 0x08c,
        BigPaLo: 0x090,
        BigPaHi: 0x094,
        QueueRegBase: 0x100,
        QueueStride: 0x28,
        SqRing: 0x1000,
        SqRingStride: 4 * 96,
        CqRing: 0x2000,
        CqRingStride: 4 * 64,
        ResultRing: 0x3000,
        ResultRingStride: 4 * 64,
        InputRing: 0x3a00,
      } as const;
      export const Zxd2QueueField = {
        SqTail: 0x00,
        CqHead: 0x04,
        CqTail: 0x08,
        IrqStatus: 0x0c,
        SqBase: 0x10,
        CqBase: 0x14,
        ResultBase: 0x18,
        InputBase: 0x1c,
        Credits: 0x20,
      } as const;

      export const Zxd2Fault = {
        None: "",
        Width: "MMIO width is not 32",
        Align: "MMIO address is not aligned",
        Unsupported: "MMIO register is not implemented",
        Tail: "SQ tail crosses the published count",
        Full: "SQ/CQ ring is full",
        Decode: "SQ entry is invalid",
        Lease: "IOMMU lease is not active",
      } as const;
    }
  }
}
