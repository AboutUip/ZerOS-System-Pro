/**
 * PerfProbe 记录与快照的公共形状。只描述宿主侧诊断数据，不是协议。
 * 宽字段（地址/请求号）超过 JS 安全整数时以十进制字符串保留完整 64 位；安全范围内仍用 number。
 */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Diagnostics {
      export const PerfProbeKind = {
        PageKey: 1,
        HostKey: 2,
        RingKey: 3,
        GuestInput: 4,
        KeyConsumed: 5,
        FrameStart: 6,
        FramePresent: 7,
        HostFrame: 8,
        Raf: 9,
        Screenshot: 10,
        CommandStart: 11,
        CommandEnd: 12,
        Spawn: 13,
        Install: 14,
        FirstExec: 15,
        SvcEnter: 16,
        SvcLeave: 17,
        Wait: 18,
        Wake: 19,
        Exit: 20,
        Prompt: 21,
        ConsoleDirty: 22,
        GpuPresent: 23,
        TimerFire: 24,
        TimerLost: 25,
        TimerLate: 26,
        CacheLookup: 27,
        CacheHit: 28,
        CacheMiss: 29,
        CacheEvict: 30,
        CacheInvalidate: 31,
        Fault: 32,
        Request: 33,
        TraceOverwrite: 34,
        /** A0 计时点：命令首次向标准输出写出。 */
        FirstOutput: 35,
        /** A0 计时点：子进程退出/操作完成。 */
        OperationComplete: 36,
        /** A0 计时点：标准输出缓冲冲刷完成。 */
        Flush: 37,
        /** A0 计时点：父进程 wait 收割返回。 */
        Reap: 38,
        /** A0 计时点：提示符对应的帧实际呈现。 */
        PromptPresent: 39,
        /** 等待路径计数：系统调用快速路径。 */
        FastPath: 40,
        /** 等待路径计数：回退到监督核 gate。 */
        Fallback: 41,
        /** 等待路径计数：协作让出式主动等待。 */
        ActiveWait: 42,
        /** 等待路径计数：定时器/事件阻塞式被动等待。 */
        PassiveBlock: 43,
      } as const;

      export type PerfProbeKind = typeof PerfProbeKind[keyof typeof PerfProbeKind];

      export const PerfProbeName: Readonly<Record<number, string>> = {
        [PerfProbeKind.PageKey]: "page-key",
        [PerfProbeKind.HostKey]: "host-key",
        [PerfProbeKind.RingKey]: "ring-key",
        [PerfProbeKind.GuestInput]: "guest-input",
        [PerfProbeKind.KeyConsumed]: "key-consumed",
        [PerfProbeKind.FrameStart]: "frame-start",
        [PerfProbeKind.FramePresent]: "frame-present",
        [PerfProbeKind.HostFrame]: "host-frame",
        [PerfProbeKind.Raf]: "raf",
        [PerfProbeKind.Screenshot]: "screenshot",
        [PerfProbeKind.CommandStart]: "command-start",
        [PerfProbeKind.CommandEnd]: "command-end",
        [PerfProbeKind.Spawn]: "spawn",
        [PerfProbeKind.Install]: "install",
        [PerfProbeKind.FirstExec]: "first-exec",
        [PerfProbeKind.SvcEnter]: "svc-enter",
        [PerfProbeKind.SvcLeave]: "svc-leave",
        [PerfProbeKind.Wait]: "wait",
        [PerfProbeKind.Wake]: "wake",
        [PerfProbeKind.Exit]: "exit",
        [PerfProbeKind.Prompt]: "prompt",
        [PerfProbeKind.ConsoleDirty]: "console-dirty",
        [PerfProbeKind.GpuPresent]: "gpu-present",
        [PerfProbeKind.TimerFire]: "timer-fire",
        [PerfProbeKind.TimerLost]: "timer-lost",
        [PerfProbeKind.TimerLate]: "timer-late",
        [PerfProbeKind.CacheLookup]: "cache-lookup",
        [PerfProbeKind.CacheHit]: "cache-hit",
        [PerfProbeKind.CacheMiss]: "cache-miss",
        [PerfProbeKind.CacheEvict]: "cache-evict",
        [PerfProbeKind.CacheInvalidate]: "cache-invalidate",
        [PerfProbeKind.Fault]: "fault",
        [PerfProbeKind.Request]: "request",
        [PerfProbeKind.TraceOverwrite]: "trace-overwrite",
        [PerfProbeKind.FirstOutput]: "first-output",
        [PerfProbeKind.OperationComplete]: "operation-complete",
        [PerfProbeKind.Flush]: "flush",
        [PerfProbeKind.Reap]: "reap",
        [PerfProbeKind.PromptPresent]: "prompt-present",
        [PerfProbeKind.FastPath]: "fast-path",
        [PerfProbeKind.Fallback]: "fallback",
        [PerfProbeKind.ActiveWait]: "active-wait",
        [PerfProbeKind.PassiveBlock]: "passive-block",
      };

      export type PerfProbeWide = number | string;

      export interface PerfProbeRecord {
        readonly Seq: number;
        readonly Kind: number;
        readonly KindName: string;
        readonly Core: number;
        readonly At: number;
        readonly Id: number;
        readonly Request: PerfProbeWide;
        readonly RequestHex: string;
        readonly A: PerfProbeWide;
        readonly B: PerfProbeWide;
        readonly C: PerfProbeWide;
        readonly AHex: string;
        readonly BHex: string;
        readonly CHex: string;
      }

      export interface PerfProbeClockCalibration {
        /** 已完成跨 Worker 时钟校准的线程数。 */
        readonly Samples: number;
        /** 最近一次标定的 Worker→页线程偏移（微秒）。 */
        readonly LastOffsetMicros: number;
        /** 最近一次标定的单程误差上界（微秒）。 */
        readonly LastErrorMicros: number;
        /** 全部样本中的最大误差上界（微秒）。 */
        readonly MaxErrorMicros: number;
        /** 页线程 timeOrigin（毫秒）。 */
        readonly OwnerTimeOriginMs: number;
        /** 页线程单调纪元起点（毫秒）。 */
        readonly OwnerEpochMs: number;
      }

      export interface PerfProbeSnapshot {
        readonly Enabled: boolean;
        readonly Mode?: "event" | "counter";
        readonly Records: number;
        readonly Dropped: number;
        readonly Overwritten: number;
        readonly Rejected: number;
        readonly Written: number;
        readonly Capacity: number;
        readonly PageBytes: number;
        readonly Audit: boolean;
        readonly Clock: number;
        readonly ClockCalibration: PerfProbeClockCalibration;
        readonly Entries: readonly PerfProbeRecord[];
        readonly Counters: Readonly<Record<string, number>>;
      }
    }
  }
}
