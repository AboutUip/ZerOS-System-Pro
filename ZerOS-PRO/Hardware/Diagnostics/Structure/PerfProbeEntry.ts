/**
 * PerfProbe 记录与快照的公共形状。只描述宿主侧诊断数据，不是协议。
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
      };

      export interface PerfProbeRecord {
        readonly Seq: number;
        readonly Kind: number;
        readonly KindName: string;
        readonly Core: number;
        readonly At: number;
        readonly Id: number;
        readonly A: number;
        readonly B: number;
        readonly C: number;
      }

      export interface PerfProbeSnapshot {
        readonly Enabled: boolean;
        readonly Mode?: "event" | "counter";
        readonly Records: number;
        readonly Dropped: number;
        readonly Capacity: number;
        readonly Clock: number;
        readonly Entries: readonly PerfProbeRecord[];
        readonly Counters: Readonly<Record<string, number>>;
      }
    }
  }
}
