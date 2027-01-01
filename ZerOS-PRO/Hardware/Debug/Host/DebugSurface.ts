/**
 * @module ZerOS.Hardware.Debug.DebugSurface
 * @description 调试开关打开时才挂上的宿主入口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 开关关闭时什么都不挂，已经挂上的入口也摘掉。开关打开时，在调用方给的对象上放一个不可枚举的 ZerOSDebug。
 * 调试入口提供故障、停机、跟踪和硬件查询，不接受程序。扩展口和内存访问再次核对当前开关。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 入口
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as FlagRoot } from "../Config/DebugFlag";
import { type ZerOS as FaultRoot } from "../../Cpu/Structure/FaultRecord";
import { type ZerOS as StopRoot } from "../../Cpu/Structure/CoreStop";
import { type ZerOS as EntryRoot } from "../../Diagnostics/Structure/TraceEntry";
import { type ZerOS as ProbeRoot } from "../../Diagnostics/Structure/PerfProbeEntry";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Debug {
      const debugEnabled = FlagRoot.Hardware.Debug.debugEnabled;
      type FaultRecord = FaultRoot.Hardware.Cpu.FaultRecord;
      type CoreStop = StopRoot.Hardware.Cpu.CoreStop;
      type TraceEntry = EntryRoot.Hardware.Diagnostics.TraceEntry;
      type PerfProbeSnapshot = ProbeRoot.Hardware.Diagnostics.PerfProbeSnapshot;

      /* ------------------------------------------------------------------ */
      /* 2. 入口                                                             */
      /* ------------------------------------------------------------------ */

      /** 页面把已经存在的宿主能力交进来。本文件不自己去找主板。 */
      export interface DebugHooks {
        readonly faults: () => readonly FaultRecord[];
        readonly last: () => FaultRecord | null;
        readonly stop: (ordinal: number) => CoreStop | null;
        readonly exchange: (index: number, direction: number, word: bigint) => Promise<bigint>;
        readonly kernelRead?: (address: number, length: number) => Promise<Uint8Array>;
        /** M2a host-only IRQ test bridge; not a guest ABI. */
        readonly irqTest?: (command: unknown) => Promise<unknown>;
        readonly report: () => string;
        readonly dump: () => readonly TraceEntry[];
        readonly clear: () => void;
        readonly status: () => {
          readonly Records: number;
          readonly Pending: number;
          readonly Dropped: number;
          readonly Overwritten?: number;
          readonly Rejected?: number;
          readonly Written?: number;
          readonly Capacity?: number;
          readonly PageBytes?: number;
          readonly Audit?: boolean;
        };
        readonly perfSnapshot?: (limit?: number) => PerfProbeSnapshot;
        readonly perfMark?: (kind: number, id?: number | bigint | string, a?: number | bigint | string, b?: number | bigint | string, c?: number | bigint | string, request?: number | bigint | string) => void;
        readonly perfClear?: () => void;
      }

      /**
       * 开关关闭就摘掉入口，目标对象回到没有 ZerOSDebug 的样子。
       * 打开时挂上的函数不持有客程序能改的状态。属性可配置，是为了下一档能再摘掉。
       */
      export function installDebugSurface(target: object, enabled: boolean, hooks: DebugHooks): void {
        if (!enabled) {
          Reflect.deleteProperty(target, "ZerOSDebug");
          return;
        }
        const api = {
          faults: (): readonly FaultRecord[] => hooks.faults(),
          last: (): FaultRecord | null => hooks.last(),
          stop: (ordinal: number): CoreStop | null => hooks.stop(ordinal),
          exchange: (index: number, direction: number, word: bigint): Promise<bigint> => {
            if (!debugEnabled()) {
              return Promise.reject(new Error("debug is off"));
            }
            return hooks.exchange(index, direction, word);
          },
          kernelRead: (address: number, length: number): Promise<Uint8Array> => {
            if (!debugEnabled()) {
              return Promise.reject(new Error("debug is off"));
            }
            if (hooks.kernelRead === undefined) {
              return Promise.reject(new Error("kernel read is unavailable"));
            }
            return hooks.kernelRead(address, length);
          },
          irqTest: (command: unknown): Promise<unknown> => {
            if (!debugEnabled()) {
              return Promise.reject(new Error("debug is off"));
            }
            if (hooks.irqTest === undefined) {
              return Promise.reject(new Error("irq test is unavailable"));
            }
            return hooks.irqTest(command);
          },
          trace: {
            report: (): string => hooks.report(),
            dump: (): readonly TraceEntry[] => hooks.dump(),
            clear: (): void => {
              hooks.clear();
            },
            status: (): ReturnType<DebugHooks["status"]> => hooks.status(),
          },
          perf: {
            snapshot: (limit = 8192): PerfProbeSnapshot | null => {
              if (!debugEnabled()) return null;
              return hooks.perfSnapshot?.(limit) ?? null;
            },
            mark: (kind: number, id: number | bigint | string = 0, a: number | bigint | string = 0, b: number | bigint | string = 0, c: number | bigint | string = 0, request: number | bigint | string = 0): void => {
              if (!debugEnabled()) return;
              hooks.perfMark?.(kind, id, a, b, c, request);
            },
            clear: (): void => {
              if (!debugEnabled()) return;
              hooks.perfClear?.();
            },
          },
        };
        Object.defineProperty(target, "ZerOSDebug", {
          value: api,
          enumerable: false,
          writable: false,
          configurable: true,
        });
      }
    }
  }
}
