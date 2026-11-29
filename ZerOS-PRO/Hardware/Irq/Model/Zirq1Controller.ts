/**
 * @module ZerOS.Hardware.Irq.Zirq1Controller
 * @description ZIRQ1 控制器状态机、公开 API、计数器与 EOI/ack 流程
 *
 * 控制器只持有 32 条线和全局诊断计数；仲裁、单线投影、快照/寄存器投影分别在
 * Zirq1Arbitration/Zirq1Line/Zirq1Registers。这里不接入 CPU/TVBR/内核。
 */

import {
  ZIRQ1_ALL_CPUS,
  ZIRQ1_ALL_LINES,
  ZIRQ1_DEFAULT_STORM_THRESHOLD,
  ZIRQ1_LINE_COUNT,
  type Zirq1Controller,
  type Zirq1Options,
  type Zirq1Registers,
  type Zirq1Snapshot,
  type ZirqClaimResult,
  type ZirqCpuMask,
  type ZirqEoiResult,
  type ZirqLineConfig,
  type ZirqLineSnapshot,
  type ZirqPickResult,
  type ZirqResult,
  type ZirqTrigger,
} from "./Zirq1Types.ts";
import {
  blankLine,
  isLineNumber,
  isTrigger,
  lineSnapshot,
  normalizeMask,
  normalizePriority,
  type LineState,
} from "./Zirq1Line.ts";
import { pickPendingLine } from "./Zirq1Arbitration.ts";
import { buildRegisters, buildSnapshot, type Zirq1Diagnostics } from "./Zirq1Registers.ts";

function normalizeStormThreshold(value: number): number | null {
  return Number.isInteger(value) && value >= 0 && value <= ZIRQ1_ALL_LINES ? value : null;
}

function bumpU32(value: number): number {
  return value >= ZIRQ1_ALL_LINES ? ZIRQ1_ALL_LINES : value + 1;
}

function bumpSafe(value: number): number {
  return value >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : value + 1;
}

function invalidLine(line: number): ZirqResult {
  return { ok: false, code: "INVALID_LINE", line };
}

function notRegistered(line: number): ZirqResult {
  return { ok: false, code: "NOT_REGISTERED", line };
}

function okLine(line: number): ZirqResult {
  return { ok: true, code: "OK", line };
}

/**
 * 创建一台 ZIRQ1 控制器。实例之间没有共享状态；所有输入都是显式的，测试可复现。
 */
export function createZirq1Controller(options: Zirq1Options = {}): Zirq1Controller {
  const defaultTrigger = options.defaultTrigger ?? "level";
  if (!isTrigger(defaultTrigger)) {
    throw new RangeError("ZIRQ1 defaultTrigger 必须是 level 或 edge");
  }
  const defaultPriority = options.defaultPriority ?? 0;
  if (normalizePriority(defaultPriority) === null) {
    throw new RangeError("ZIRQ1 defaultPriority 必须是 0..15");
  }
  const checkedDefaultAffinity = normalizeMask(options.defaultAffinity ?? ZIRQ1_ALL_CPUS);
  if (checkedDefaultAffinity === null) {
    throw new RangeError("ZIRQ1 defaultAffinity 必须是 64-bit CPU mask");
  }
  const defaultAffinity: bigint = checkedDefaultAffinity;
  const checkedStormThreshold = normalizeStormThreshold(
    options.stormThreshold ?? ZIRQ1_DEFAULT_STORM_THRESHOLD,
  );
  if (checkedStormThreshold === null) {
    throw new RangeError("ZIRQ1 stormThreshold 必须是 0..0xFFFFFFFF");
  }
  const initialStormThreshold: number = checkedStormThreshold;

  const lines: LineState[] = [];
  for (let index = 0; index < ZIRQ1_LINE_COUNT; index += 1) {
    lines[index] = blankLine(index);
  }

  let spurious = 0;
  let missed = 0;
  let stormEventCount = 0;
  let doubleEoi = 0;
  let doubleAck = 0;
  let eoiSequence = 0;
  let stormThreshold = initialStormThreshold;

  function lineAt(line: number): LineState | null {
    if (!isLineNumber(line)) {
      return null;
    }
    return lines[line] ?? null;
  }

  function diagnostics(): Zirq1Diagnostics {
    return {
      spurious,
      missed,
      stormEvents: stormEventCount,
      doubleEoi,
      doubleAck,
      stormThreshold,
    };
  }

  function recordMissed(state: LineState): void {
    missed = bumpU32(missed);
    state.missed = bumpU32(state.missed);
  }

  function recordSpurious(state: LineState | null): void {
    spurious = bumpU32(spurious);
    if (state !== null) {
      state.spuriousEoi = bumpU32(state.spuriousEoi);
    }
  }

  function recordDoubleEoi(state: LineState): void {
    doubleEoi = bumpU32(doubleEoi);
    state.doubleEoi = bumpU32(state.doubleEoi);
  }

  function recordDoubleAck(state: LineState): void {
    doubleAck = bumpU32(doubleAck);
    state.doubleAck = bumpU32(state.doubleAck);
  }

  function resetStorm(state: LineState): void {
    state.storming = false;
    state.raiseStreak = 0;
  }

  function recordRaiseStreak(state: LineState): void {
    state.raiseStreak = bumpSafe(state.raiseStreak);
    if (stormThreshold !== 0 && !state.storming && state.raiseStreak >= stormThreshold) {
      state.storming = true;
      state.stormEvents = bumpU32(state.stormEvents);
      stormEventCount = bumpU32(stormEventCount);
    }
  }

  function nextEoiSequence(): number {
    eoiSequence = bumpSafe(eoiSequence);
    return eoiSequence;
  }

  function registerLine(line: number, config: ZirqLineConfig = {}): ZirqResult {
    const state = lineAt(line);
    if (state === null) {
      return invalidLine(line);
    }
    if (state.registered) {
      return { ok: false, code: "ALREADY_REGISTERED", line };
    }
    const trigger = config.trigger ?? defaultTrigger;
    if (!isTrigger(trigger)) {
      return { ok: false, code: "INVALID_TRIGGER", line };
    }
    const priority = config.priority ?? defaultPriority;
    if (normalizePriority(priority) === null) {
      return { ok: false, code: "INVALID_PRIORITY", line };
    }
    const affinity = normalizeMask(config.affinity ?? defaultAffinity);
    if (affinity === null) {
      return { ok: false, code: "INVALID_AFFINITY", line };
    }
    const enabled = config.enabled ?? true;
    state.registered = true;
    state.masked = !enabled;
    state.trigger = trigger;
    state.priority = priority;
    state.affinity = affinity;
    state.asserted = false;
    state.pending = false;
    state.active = false;
    state.raiseCount = 0;
    state.ackCount = 0;
    state.eoiCount = 0;
    state.missed = 0;
    state.spuriousEoi = 0;
    state.doubleEoi = 0;
    state.doubleAck = 0;
    state.stormEvents = 0;
    state.storming = false;
    state.raiseStreak = 0;
    state.lastEoiSeq = -1;
    return okLine(line);
  }

  function raiseLine(line: number): ZirqResult {
    const state = lineAt(line);
    if (state === null) {
      return invalidLine(line);
    }
    if (!state.registered) {
      return notRegistered(line);
    }

    state.raiseCount = bumpSafe(state.raiseCount);
    // 任何新的 assert 都意味着上一轮 EOI 窗口结束；之后若再 EOI 属于 spurious，
    // 而不是“紧接上次成功 EOI 的 double EOI”。
    state.lastEoiSeq = -1;

    if (state.trigger === "level") {
      state.asserted = true;
      // active 时不另置 pending；EOI 会按仍 asserted 重新 pending，避免 lower 后
      // 留下一个本不该再投递的锁存。
      if (!state.active) {
        state.pending = true;
      }
    } else {
      const alreadyPending = state.pending;
      state.asserted = true;
      if (alreadyPending) {
        // 边沿在 pending 已锁存时再次到达：只有一个 pending bit，后到事件丢失。
        recordMissed(state);
      } else {
        state.pending = true;
      }
    }

    recordRaiseStreak(state);
    return okLine(line);
  }

  function lowerLine(line: number): ZirqResult {
    const state = lineAt(line);
    if (state === null) {
      return invalidLine(line);
    }
    if (!state.registered) {
      return notRegistered(line);
    }
    state.asserted = false;
    return okLine(line);
  }

  function pickPending(
    cpu: number,
    onlineCpuMask: ZirqCpuMask = ZIRQ1_ALL_CPUS,
    cpuAllowedMask: number = ZIRQ1_ALL_LINES,
  ): ZirqPickResult {
    return pickPendingLine(lines, cpu, onlineCpuMask, cpuAllowedMask);
  }

  function ackLine(line: number): ZirqClaimResult {
    const state = lineAt(line);
    if (state === null) {
      return { ok: false, code: "INVALID_LINE", line, vector: -1, priority: -1 };
    }
    if (!state.registered) {
      return { ok: false, code: "NOT_REGISTERED", line, vector: state.vector, priority: state.priority };
    }
    if (state.active) {
      recordDoubleAck(state);
      return { ok: false, code: "ALREADY_ACTIVE", line, vector: state.vector, priority: state.priority };
    }
    if (!state.pending) {
      return { ok: false, code: "NOT_PENDING", line, vector: state.vector, priority: state.priority };
    }
    state.pending = false;
    state.active = true;
    state.ackCount = bumpSafe(state.ackCount);
    state.lastEoiSeq = -1;
    resetStorm(state);
    return { ok: true, code: "OK", line, vector: state.vector, priority: state.priority };
  }

  function eoiLine(line: number): ZirqEoiResult {
    const state = lineAt(line);
    if (state === null) {
      return { ok: false, code: "INVALID_LINE", line, repended: false };
    }
    if (!state.registered) {
      recordSpurious(null);
      return { ok: false, code: "NOT_REGISTERED", line, repended: false };
    }
    if (!state.active) {
      const wasJustEoi = state.lastEoiSeq >= 0;
      recordSpurious(state);
      if (wasJustEoi) {
        recordDoubleEoi(state);
        return { ok: false, code: "DOUBLE_EOI", line, repended: false };
      }
      return { ok: false, code: "SPURIOUS_EOI", line, repended: false };
    }

    state.active = false;
    state.eoiCount = bumpSafe(state.eoiCount);
    state.lastEoiSeq = nextEoiSequence();

    let repended = false;
    if (state.trigger === "level" && state.asserted) {
      state.pending = true;
      repended = true;
    }
    resetStorm(state);
    return { ok: true, code: "OK", line, repended };
  }

  function maskLine(line: number): ZirqResult {
    const state = lineAt(line);
    if (state === null) {
      return invalidLine(line);
    }
    if (!state.registered) {
      return notRegistered(line);
    }
    state.masked = true;
    return okLine(line);
  }

  function unmaskLine(line: number): ZirqResult {
    const state = lineAt(line);
    if (state === null) {
      return invalidLine(line);
    }
    if (!state.registered) {
      return notRegistered(line);
    }
    state.masked = false;
    return okLine(line);
  }

  function setPriority(line: number, priority: number): ZirqResult {
    const state = lineAt(line);
    if (state === null) {
      return invalidLine(line);
    }
    if (!state.registered) {
      return notRegistered(line);
    }
    const accepted = normalizePriority(priority);
    if (accepted === null) {
      return { ok: false, code: "INVALID_PRIORITY", line };
    }
    state.priority = accepted;
    return okLine(line);
  }

  function setAffinity(line: number, affinity: ZirqCpuMask): ZirqResult {
    const state = lineAt(line);
    if (state === null) {
      return invalidLine(line);
    }
    if (!state.registered) {
      return notRegistered(line);
    }
    const accepted = normalizeMask(affinity);
    if (accepted === null) {
      return { ok: false, code: "INVALID_AFFINITY", line };
    }
    state.affinity = accepted;
    return okLine(line);
  }

  function setTrigger(line: number, trigger: ZirqTrigger): ZirqResult {
    const state = lineAt(line);
    if (state === null) {
      return invalidLine(line);
    }
    if (!state.registered) {
      return notRegistered(line);
    }
    if (!isTrigger(trigger)) {
      return { ok: false, code: "INVALID_TRIGGER", line };
    }
    state.trigger = trigger;
    return okLine(line);
  }

  function setStormThreshold(threshold: number): ZirqResult {
    const accepted = normalizeStormThreshold(threshold);
    if (accepted === null) {
      return { ok: false, code: "INVALID_STORM_THRESHOLD", line: -1 };
    }
    stormThreshold = accepted;
    return okLine(-1);
  }

  function clearSpurious(): void {
    spurious = 0;
    for (const state of lines) {
      state.spuriousEoi = 0;
    }
  }

  function clearMissed(): void {
    missed = 0;
    for (const state of lines) {
      state.missed = 0;
    }
  }

  function snapshot(): Zirq1Snapshot {
    return buildSnapshot(lines, diagnostics());
  }

  function readRegisters(): Zirq1Registers {
    return buildRegisters(lines, diagnostics());
  }

  function readState(): Zirq1Snapshot {
    return snapshot();
  }

  function lineState(line: number): ZirqLineSnapshot | null {
    const state = lineAt(line);
    return state === null ? null : lineSnapshot(state);
  }

  function reset(): void {
    for (let index = 0; index < ZIRQ1_LINE_COUNT; index += 1) {
      lines[index] = blankLine(index);
    }
    spurious = 0;
    missed = 0;
    stormEventCount = 0;
    doubleEoi = 0;
    doubleAck = 0;
    eoiSequence = 0;
    stormThreshold = initialStormThreshold;
  }

  const controller: Zirq1Controller = {
    lineCount: ZIRQ1_LINE_COUNT,
    registerLine,
    raiseLine,
    lowerLine,
    pickPending,
    ackLine,
    claimLine: ackLine,
    eoiLine,
    maskLine,
    unmaskLine,
    setPriority,
    setAffinity,
    setTrigger,
    setStormThreshold,
    clearSpurious,
    clearMissed,
    reset,
    snapshot,
    readState,
    readRegisters,
    lineState,
  };

  if (options.autoRegisterLines === true) {
    for (let index = 0; index < ZIRQ1_LINE_COUNT; index += 1) {
      registerLine(index);
    }
  }

  return controller;
}
