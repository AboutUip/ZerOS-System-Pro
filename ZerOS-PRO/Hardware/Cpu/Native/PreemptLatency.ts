/**
 * @module ZerOS.Hardware.Cpu.PreemptLatency
 * @description 记录这一轮真实抢占从请求到停在指令边界的墙钟
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只收 CpuRuntime.preempt 在核心正在取指时交来的耗时。
 * 已经停着的核心直接返回，不记成一次抢占。
 * 次数从 0 开始，不预置。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 记录
 *   2. 读取
 */

/* -------------------------------------------------------------------------- */
/* 1. 记录                                                                     */
/* -------------------------------------------------------------------------- */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const samples: number[] = [];

      /** 10k 测量开始前清掉引导阶段的抢占，避免和这一轮负载混在一起。 */
      export function resetPreemptSamples(): void {
        samples.length = 0;
      }

      /** elapsedMs 是 performance.now 的差值，单位毫秒。 */
      export function notePreemptSample(elapsedMs: number): void {
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
          return;
        }
        samples.push(elapsedMs);
      }

      /* -------------------------------------------------------------------- */
      /* 2. 读取                                                               */
      /* -------------------------------------------------------------------- */

      export function preemptLatency(): {
        readonly n: number;
        readonly minMs: number | null;
        readonly p99Ms: number | null;
        readonly maxMs: number | null;
      } {
        const n = samples.length;
        if (n === 0) {
          return { n: 0, minMs: null, p99Ms: null, maxMs: null };
        }
        const sorted = samples.slice().sort((left, right) => left - right);
        const index = Math.min(n - 1, Math.max(0, Math.ceil(0.99 * n) - 1));
        return {
          n,
          minMs: sorted[0] ?? null,
          p99Ms: sorted[index] ?? null,
          maxMs: sorted[n - 1] ?? null,
        };
      }
    }
  }
}
