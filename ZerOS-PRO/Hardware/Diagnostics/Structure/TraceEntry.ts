/**
 * @module ZerOS.Hardware.Diagnostics.TraceEntry
 * @description 从诊断页读回的一条记录
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只描述报告器看到的字段。写入方看的是 TraceConfig 里的偏移，两边不共享可变对象。
 * At 是从会话起点起的 64 位微秒，不是墙上时钟。
 * A0/A1/Req 各存低 32 位与高 32 位（有符号），拼起来是完整 64 位地址或请求号。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 记录
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Diagnostics {
      /* ------------------------------------------------------------------ */
      /* 1. 记录                                                             */
      /* ------------------------------------------------------------------ */

      export interface TraceEntry {
        /** TraceOp 里的一个值。 */
        readonly Op: number;
        /** TraceLayer 里的一个值。 */
        readonly Layer: number;
        /** 核号；宿主事件用 -1。 */
        readonly Core: number;
        /** 从会话起点起的 64 位微秒；JSON 里仍按 number 输出。 */
        readonly At: number;
        /** 第一个参数低 32 位：服务号、扩展口号、停机原因或地址低半。 */
        readonly A0: number;
        /** 第二个参数低 32 位：方向、序号、下标或地址低半。 */
        readonly A1: number;
        /** A0 的高 32 位（有符号），与 A0 低 32 位拼成完整 64 位。 */
        readonly A0High: number;
        /** A1 的高 32 位（有符号），与 A1 低 32 位拼成完整 64 位。 */
        readonly A1High: number;
        /** 请求号低 32 位（有符号）。0 表示没有请求号。 */
        readonly Req: number;
        /** 请求号高 32 位（有符号）。 */
        readonly ReqHigh: number;
        /** span 编号；0 表示这条不是 span。 */
        readonly Span: number;
        /** 父 span；0 表示没有父。 */
        readonly Parent: number;
      }

      /** 把低/高两个有符号 32 位字拼回完整有符号 64 位。 */
      export function joinTraceValue(low: number, high: number): bigint {
        const lo = BigInt(low | 0) & 0xffffffffn;
        const hi = BigInt(high | 0);
        return BigInt.asIntN(64, (hi << 32n) | lo);
      }

      /** 一条记录的完整 A0。 */
      export function traceEntryA0(entry: TraceEntry): bigint {
        return joinTraceValue(entry.A0, entry.A0High);
      }

      /** 一条记录的完整 A1。 */
      export function traceEntryA1(entry: TraceEntry): bigint {
        return joinTraceValue(entry.A1, entry.A1High);
      }

      /** 一条记录的完整请求号。 */
      export function traceEntryRequest(entry: TraceEntry): bigint {
        return joinTraceValue(entry.Req, entry.ReqHigh);
      }

      /** 请求号以 0x 十六进制文本输出；0 返回 `-`。 */
      export function formatTraceRequest(entry: TraceEntry): string {
        const value = traceEntryRequest(entry);
        if (value === 0n) {
          return "-";
        }
        return `0x${(value < 0n ? BigInt.asUintN(64, value) : value).toString(16)}`;
      }
    }
  }
}
