/**
 * PerfProbe 独立页形状与容量规则。默认关闭；只在显式探针会话中分配。
 * 不是协议，也不和 ZTrace 环共用容量。
 * v2 记录 64 字节：保留 64 位请求号和三个宽字段（地址/计数），并显式累计覆盖/丢样。
 */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Diagnostics {
      export const PerfProbeConfig = {
        Magic: 0x50465250,
        Version: 2,
        Capacity: 131072,
        MinCapacity: 256,
        MaxCapacity: 1048576,
        MaxWindowBytes: 64 * 1024 * 1024,
        RecordBytes: 64,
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
        /* 页线程纪元字段与跨 Worker 标定区（字节偏移，均在头部 1024 B 内）。 */
        OwnerTimeOriginOffset: 48,
        OwnerEpochOffset: 56,
        ClockLastOffsetOffset: 64,
        ClockLastErrorOffset: 72,
        ClockMaxErrorOffset: 80,
        CalibrationT0Offset: 88,
        CalibrationT1Offset: 96,
        CalibrationT2Offset: 104,
        PromptPendingAtOffset: 112,
        PromptPendingIdOffset: 120,
        /* 200..209 避开 512 字节起的 64 个计数器（头字 128..191）。 */
        OverwrittenSlot: 200,
        RejectedSlot: 201,
        AuditSlot: 202,
        PageBytesSlot: 203,
        WrittenSlot: 204,
        CalibrationLockSlot: 205,
        CalibrationRequestSeqSlot: 206,
        CalibrationReplySeqSlot: 207,
        CalibrationSamplesSlot: 208,
        PromptPendingSlot: 209,
        CounterOffset: 512,
        CounterSlots: 64,
        DefaultPageBytes: 1024 + 131072 * 64,
        /** 兼容旧的默认页长引用。 */
        PageBytes: 1024 + 131072 * 64,
      } as const;

      export interface PerfProbeCapacityOptions {
        readonly capacity?: number;
        readonly memoryBytes?: number;
        readonly maxBytes?: number;
      }

      function clampCapacity(value: number): number {
        if (!Number.isFinite(value)) {
          return PerfProbeConfig.Capacity;
        }
        const rounded = Math.floor(value);
        if (rounded < PerfProbeConfig.MinCapacity) {
          return PerfProbeConfig.MinCapacity;
        }
        if (rounded > PerfProbeConfig.MaxCapacity) {
          return PerfProbeConfig.MaxCapacity;
        }
        return rounded;
      }

      /** 把可用内存换成 PerfProbe 容量；预算取可用内存的 1/16，夹在 4 MiB..MaxWindowBytes。 */
      export function perfProbeCapacityForMemory(memoryBytes: number, maxBytes = PerfProbeConfig.MaxWindowBytes): number {
        const budgetCeil = Number.isFinite(maxBytes) && maxBytes > PerfProbeConfig.HeaderBytes + PerfProbeConfig.RecordBytes * PerfProbeConfig.MinCapacity
          ? Math.min(maxBytes, PerfProbeConfig.MaxWindowBytes)
          : PerfProbeConfig.MaxWindowBytes;
        const hint = Number.isFinite(memoryBytes) && memoryBytes > 0 ? memoryBytes / 16 : PerfProbeConfig.DefaultPageBytes;
        const budget = Math.max(
          PerfProbeConfig.HeaderBytes + PerfProbeConfig.RecordBytes * PerfProbeConfig.MinCapacity,
          Math.min(budgetCeil, Math.floor(hint)),
        );
        const raw = Math.floor((budget - PerfProbeConfig.HeaderBytes) / PerfProbeConfig.RecordBytes);
        const aligned = Math.floor(raw / 256) * 256;
        return clampCapacity(aligned);
      }

      export function choosePerfProbeCapacity(options: PerfProbeCapacityOptions = {}): number {
        if (options.capacity !== undefined) {
          return clampCapacity(options.capacity);
        }
        if (options.memoryBytes !== undefined) {
          return perfProbeCapacityForMemory(options.memoryBytes, options.maxBytes);
        }
        const host = globalThis as { readonly navigator?: { readonly deviceMemory?: number } };
        const deviceMemory = host.navigator?.deviceMemory;
        if (typeof deviceMemory === "number" && Number.isFinite(deviceMemory) && deviceMemory > 0) {
          return perfProbeCapacityForMemory(deviceMemory * 1024 * 1024 * 1024, options.maxBytes);
        }
        return PerfProbeConfig.Capacity;
      }

      export function perfProbePageBytes(capacity: number): number {
        return PerfProbeConfig.HeaderBytes + capacity * PerfProbeConfig.RecordBytes;
      }
    }
  }
}
