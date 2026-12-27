/**
 * @module ZerOS.Hardware.Diagnostics.TraceConfig
 * @description 诊断页的形状与容量选择
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只放 trace 页的布局和容量规则。记录是定长的，写入不加锁，靠每格的序号判断写完没有。
 * 这不是协议。容量可以按可用内存伸缩；页面头里保存实际容量，挂页方按头校验长度。
 * v4 每条记录 48 字节：追加 64 位请求号，A0/A1 仍保留高低两个字。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 形状
 *   2. 容量选择
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Diagnostics {
      /* ------------------------------------------------------------------ */
      /* 1. 形状                                                             */
      /* ------------------------------------------------------------------ */

      /** 诊断页布局。头部 1280 字节，随后是定长记录。 */
      export const TraceConfig = {
        Magic: 0x5a545243,
        /* v4：单条记录 48 字节，追加 64 位请求号。 */
        Version: 4,
        /** 默认容量；显式容量或内存预算可以改。 */
        Capacity: 65536,
        MinCapacity: 256,
        MaxCapacity: 1048576,
        /** 一次诊断页最多占用的字节数（64 MiB）。 */
        MaxWindowBytes: 64 * 1024 * 1024,
        RecordBytes: 48,
        HeaderBytes: 1280,
        HeadSlot: 0,
        DroppedSlot: 1,
        EnabledSlot: 2,
        CapacitySlot: 3,
        VersionSlot: 4,
        MagicSlot: 5,
        SeqSlot: 6,
        PendingSlot: 7,
        PromptSlot: 8,
        SpanSlot: 9,
        /* 10、11 两个字留给起始时刻；它不能和 Prompt/Span 计数重叠。 */
        OriginOffset: 40,
        MemCountSlot: 12,
        MemTotalSlot: 13,
        MemMaxSlot: 14,
        /* 上一次提示符带上来的壳退出码。和 Prompt 计数同一刻写入。 */
        StatusSlot: 15,
        /* 16..31 每核批次数，32..47 每核总耗时，48..63 每核最大批。 */
        MemCoreSlots: 16,
        MemCoreCountSlot: 16,
        MemCoreTotalSlot: 32,
        MemCoreMaxSlot: 48,
        /* 64..127 每服务批次数，128..191 每服务总耗时，192..255 每服务最大批。 */
        MemServiceSlots: 64,
        MemServiceCountSlot: 64,
        MemServiceTotalSlot: 128,
        MemServiceMaxSlot: 192,
        /* 256.. 追加的覆盖/丢样/审计统计，仍留在 1280 字节头内。 */
        WrittenSlot: 256,
        OverwrittenSlot: 257,
        RejectedSlot: 258,
        AuditSlot: 259,
        PageBytesSlot: 260,
        CapacityMaxSlot: 261,
        DefaultPageBytes: 1280 + 65536 * 48,
        /** 兼容旧的默认页长引用。 */
        PageBytes: 1280 + 65536 * 48,
      } as const;

      /* ------------------------------------------------------------------ */
      /* 2. 容量选择                                                         */
      /* ------------------------------------------------------------------ */

      export interface TraceCapacityOptions {
        /** 显式容量；优先于内存预算。 */
        readonly capacity?: number;
        /** 可用给诊断页的内存预算（字节）。 */
        readonly memoryBytes?: number;
        /** 覆盖最大窗口字节数。 */
        readonly maxBytes?: number;
      }

      function clampCapacity(value: number): number {
        if (!Number.isFinite(value)) {
          return TraceConfig.Capacity;
        }
        const rounded = Math.floor(value);
        if (rounded < TraceConfig.MinCapacity) {
          return TraceConfig.MinCapacity;
        }
        if (rounded > TraceConfig.MaxCapacity) {
          return TraceConfig.MaxCapacity;
        }
        return rounded;
      }

      /**
       * 把可用内存换算成 trace 容量。
       * 使用预算的 1/16，夹在 4 MiB 和 MaxWindowBytes 之间，再按记录宽度扣除头部。
       * 结果向下取 256 的整数倍，页总长不超过 MaxWindowBytes。
       */
      export function traceCapacityForMemory(memoryBytes: number, maxBytes = TraceConfig.MaxWindowBytes): number {
        const budgetCeil = Number.isFinite(maxBytes) && maxBytes > TraceConfig.HeaderBytes + TraceConfig.RecordBytes * TraceConfig.MinCapacity
          ? Math.min(maxBytes, TraceConfig.MaxWindowBytes)
          : TraceConfig.MaxWindowBytes;
        const hint = Number.isFinite(memoryBytes) && memoryBytes > 0 ? memoryBytes / 16 : TraceConfig.DefaultPageBytes;
        const budget = Math.max(
          TraceConfig.HeaderBytes + TraceConfig.RecordBytes * TraceConfig.MinCapacity,
          Math.min(budgetCeil, Math.floor(hint)),
        );
        const raw = Math.floor((budget - TraceConfig.HeaderBytes) / TraceConfig.RecordBytes);
        const aligned = Math.floor(raw / 256) * 256;
        return clampCapacity(aligned);
      }

      /** 根据显式容量/内存预算挑出实际容量。没有预算时用固定默认值。 */
      export function chooseTraceCapacity(options: TraceCapacityOptions = {}): number {
        if (options.capacity !== undefined) {
          return clampCapacity(options.capacity);
        }
        if (options.memoryBytes !== undefined) {
          return traceCapacityForMemory(options.memoryBytes, options.maxBytes);
        }
        const host = globalThis as { readonly navigator?: { readonly deviceMemory?: number } };
        const deviceMemory = host.navigator?.deviceMemory;
        if (typeof deviceMemory === "number" && Number.isFinite(deviceMemory) && deviceMemory > 0) {
          return traceCapacityForMemory(deviceMemory * 1024 * 1024 * 1024, options.maxBytes);
        }
        return TraceConfig.Capacity;
      }

      export function tracePageBytes(capacity: number): number {
        return TraceConfig.HeaderBytes + capacity * TraceConfig.RecordBytes;
      }
    }
  }
}
