/**
 * @module ZerOS.Hardware.Irq.Zirq1Arbitration
 * @description ZIRQ1 纯仲裁：PENDING 位图、优先级、CPU mask 与亲和性筛选
 *
 * 本模块不修改任何线状态，也不持有控制器状态。所有输入显式传入，返回
 * ZirqPickResult；控制器只负责转交结果。
 */

import {
  ZIRQ1_ALL_CPUS,
  ZIRQ1_ALL_LINES,
  ZIRQ1_CPU_COUNT_MAX,
  type ZirqCpuMask,
  type ZirqPickResult,
} from "./Zirq1Types.ts";
import {
  bitForLine,
  hasBit,
  hasCpu,
  normalizeMask,
  type LineState,
} from "./Zirq1Line.ts";

type PickFailureCode = "INVALID_CPU" | "INVALID_CPU_MASK" | "CPU_OFFLINE" | "NO_PENDING" | "NO_ELIGIBLE_LINE";

export function pendingBitmap(lines: readonly LineState[]): number {
  let value = 0;
  for (const state of lines) {
    if (state.pending) {
      value = (value | bitForLine(state.line)) >>> 0;
    }
  }
  return value;
}

export function countPending(lines: readonly LineState[]): number {
  let count = 0;
  for (const state of lines) {
    if (state.pending) {
      count += 1;
    }
  }
  return count;
}

function pickFailure(
  lines: readonly LineState[],
  code: PickFailureCode,
  cpu: number,
  pendingCount: number,
  maskedPending: number,
  affinityBlocked: number,
  cpuMaskBlocked: number,
  activePending: number,
): ZirqPickResult {
  return {
    ok: false,
    code,
    line: -1,
    cpu,
    pending: pendingBitmap(lines),
    pendingCount,
    maskedPending,
    affinityBlocked,
    cpuMaskBlocked,
    activePending,
  };
}

/**
 * 选出下一条可投递线。优先级数值最小者优先；同值取线号较小者。
 * CPU mask 位 n=1 表示 CPU 允许线 n；在线掩码只由调用方提供。
 */
export function pickPendingLine(
  lines: readonly LineState[],
  cpu: number,
  onlineCpuMask: ZirqCpuMask = ZIRQ1_ALL_CPUS,
  cpuAllowedMask: number = ZIRQ1_ALL_LINES,
): ZirqPickResult {
  const online = normalizeMask(onlineCpuMask);
  const allowedValid = Number.isInteger(cpuAllowedMask)
    && cpuAllowedMask >= 0
    && cpuAllowedMask <= ZIRQ1_ALL_LINES;
  if (!Number.isInteger(cpu) || cpu < 0 || cpu >= ZIRQ1_CPU_COUNT_MAX) {
    return pickFailure(lines, "INVALID_CPU", cpu, countPending(lines), 0, 0, 0, 0);
  }
  if (online === null || !allowedValid) {
    return pickFailure(lines, "INVALID_CPU_MASK", cpu, countPending(lines), 0, 0, 0, 0);
  }

  if (!hasCpu(online, cpu)) {
    return pickFailure(lines, "CPU_OFFLINE", cpu, countPending(lines), 0, 0, 0, 0);
  }

  const cpuBit = 1n << BigInt(cpu);
  let pendingCount = 0;
  let maskedPending = 0;
  let affinityBlocked = 0;
  let cpuMaskBlocked = 0;
  let activePending = 0;
  let best: LineState | null = null;

  for (const state of lines) {
    if (!state.registered || !state.pending) {
      continue;
    }
    pendingCount += 1;
    if (state.active) {
      activePending += 1;
      continue;
    }
    if (state.masked) {
      maskedPending += 1;
      continue;
    }
    if ((state.affinity & cpuBit) === 0n) {
      affinityBlocked += 1;
      continue;
    }
    if (!hasBit(cpuAllowedMask, state.line)) {
      cpuMaskBlocked += 1;
      continue;
    }
    if (
      best === null
      || state.priority < best.priority
      || (state.priority === best.priority && state.line < best.line)
    ) {
      best = state;
    }
  }

  if (pendingCount === 0) {
    return pickFailure(lines, "NO_PENDING", cpu, 0, maskedPending, affinityBlocked, cpuMaskBlocked, activePending);
  }
  if (best === null) {
    return pickFailure(
      lines,
      "NO_ELIGIBLE_LINE",
      cpu,
      pendingCount,
      maskedPending,
      affinityBlocked,
      cpuMaskBlocked,
      activePending,
    );
  }
  return {
    ok: true,
    code: "OK",
    line: best.line,
    vector: best.vector,
    priority: best.priority,
    cpu,
  };
}
