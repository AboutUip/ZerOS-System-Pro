/**
 * @module ZerOS.Hardware.Debug.DebugLog
 * @description 本线程里最近的失败记录
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只在导入它的那条线程里留一份环形记录。CPU 线程和页面各有各的一份，不会串。
 * 不画面板，也不写控制台。页面上的调试入口打开时才来读它。
 * 容量可调；覆盖旧记录时累计 Overwritten，不静默丢失计数。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 记录
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { type ZerOS as FaultRoot } from "../../Cpu/Structure/FaultRecord";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Debug {
      type FaultRecord = FaultRoot.Hardware.Cpu.FaultRecord;

      /* ------------------------------------------------------------------ */
      /* 2. 记录                                                             */
      /* ------------------------------------------------------------------ */

      /** 默认留最近 32 条；按资源或调试需要可以调整。 */
      const kept: FaultRecord[] = [];
      let cap = 32;
      let written = 0;
      let overwritten = 0;

      export interface FaultLogStatus {
        readonly Records: number;
        readonly Capacity: number;
        readonly Written: number;
        readonly Overwritten: number;
      }

      /** 调整容量；缩小时裁掉最旧记录并计入 Overwritten。 */
      export function setFaultLogCapacity(next: number): void {
        if (!Number.isInteger(next) || next < 1 || next > 65536) {
          return;
        }
        cap = next;
        while (kept.length > cap) {
          kept.shift();
          overwritten += 1;
        }
      }

      export function faultLogStatus(): FaultLogStatus {
        return {
          Records: kept.length,
          Capacity: cap,
          Written: written,
          Overwritten: overwritten,
        };
      }

      export function clearFaultLog(): void {
        kept.length = 0;
        written = 0;
        overwritten = 0;
      }

      /** 收下一条记录。满了就丢掉最旧的，并计入覆盖数。 */
      export function rememberFault(record: FaultRecord): void {
        kept.push(record);
        written += 1;
        if (kept.length > cap) {
          kept.shift();
          overwritten += 1;
        }
      }

      /** 按发生顺序的副本。调用方改这份数组不会改到这里。 */
      export function readFaults(): readonly FaultRecord[] {
        return kept.slice();
      }

      /** 最近一条。还没有失败时是 null。 */
      export function lastFault(): FaultRecord | null {
        const found = kept[kept.length - 1];
        if (found === undefined) {
          return null;
        }
        return found;
      }
    }
  }
}
