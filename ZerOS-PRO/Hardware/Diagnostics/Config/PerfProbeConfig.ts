/**
 * PerfProbe 独立页形状。默认关闭；只在显式探针会话中分配。
 * 不是协议，也不和 65,536 条 ZTrace 环共用容量。
 */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Diagnostics {
      export const PerfProbeConfig = {
        Magic: 0x50465250,
        Version: 1,
        Capacity: 131072,
        RecordBytes: 40,
        HeaderBytes: 1024,
        HeadSlot: 0,
        DroppedSlot: 1,
        EnabledSlot: 2,
        CapacitySlot: 3,
        VersionSlot: 4,
        MagicSlot: 5,
        ModeSlot: 6,
        ModeEvent: 0,
        ModeCounter: 1,
        OriginOffset: 40,
        CounterOffset: 512,
        CounterSlots: 64,
        PageBytes: 1024 + 131072 * 40,
      } as const;
    }
  }
}
