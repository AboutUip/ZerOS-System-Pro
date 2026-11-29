/**
 * @module ZerOS.Hardware.Irq.Zirq1Line
 * @description ZIRQ1 单线状态、线号/掩码/优先级校验与快照投影
 *
 * 本模块只负责“一条线是什么”，不负责仲裁或控制器生命周期。调用方拥有
 * LineState 数组；这里不保存全局状态。
 */

import {
  ZIRQ1_ALL_CPUS,
  ZIRQ1_LAST_LINE,
  ZIRQ1_VECTOR_BASE,
  type ZirqCpuMask,
  type ZirqLineSnapshot,
  type ZirqTrigger,
} from "./Zirq1Types.ts";

export interface LineState {
  line: number;
  vector: number;
  registered: boolean;
  masked: boolean;
  trigger: ZirqTrigger;
  priority: number;
  affinity: bigint;
  asserted: boolean;
  pending: boolean;
  active: boolean;
  raiseCount: number;
  ackCount: number;
  eoiCount: number;
  missed: number;
  spuriousEoi: number;
  doubleEoi: number;
  doubleAck: number;
  stormEvents: number;
  storming: boolean;
  raiseStreak: number;
  /** 最近一次成功 EOI 的序号；-1 表示没有可构成 double EOI 的前序。 */
  lastEoiSeq: number;
}

export function isLineNumber(line: number): boolean {
  return Number.isInteger(line) && line >= 0 && line <= ZIRQ1_LAST_LINE;
}

export function isTrigger(value: unknown): value is ZirqTrigger {
  return value === "level" || value === "edge";
}

export function normalizePriority(value: number): number | null {
  return Number.isInteger(value) && value >= 0 && value <= 0xf ? value : null;
}

export function normalizeMask(value: ZirqCpuMask): bigint | null {
  if (typeof value === "bigint") {
    return value >= 0n && value <= ZIRQ1_ALL_CPUS ? value : null;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  const converted = BigInt(value);
  return converted <= ZIRQ1_ALL_CPUS ? converted : null;
}

export function bitForLine(line: number): number {
  return (1 << line) >>> 0;
}

export function hasBit(mask: number, line: number): boolean {
  return ((mask >>> line) & 1) === 1;
}

export function hasCpu(mask: bigint, cpu: number): boolean {
  return (mask & (1n << BigInt(cpu))) !== 0n;
}

export function blankLine(line: number): LineState {
  return {
    line,
    vector: ZIRQ1_VECTOR_BASE + line,
    registered: false,
    masked: false,
    trigger: "level",
    priority: 0,
    affinity: 0n,
    asserted: false,
    pending: false,
    active: false,
    raiseCount: 0,
    ackCount: 0,
    eoiCount: 0,
    missed: 0,
    spuriousEoi: 0,
    doubleEoi: 0,
    doubleAck: 0,
    stormEvents: 0,
    storming: false,
    raiseStreak: 0,
    lastEoiSeq: -1,
  };
}

export function lineSnapshot(state: LineState): ZirqLineSnapshot {
  return Object.freeze({
    line: state.line,
    vector: state.vector,
    registered: state.registered,
    enabled: state.registered && !state.masked,
    masked: state.masked,
    trigger: state.trigger,
    priority: state.priority,
    affinity: state.affinity,
    asserted: state.asserted,
    pending: state.pending,
    active: state.active,
    raiseCount: state.raiseCount,
    ackCount: state.ackCount,
    eoiCount: state.eoiCount,
    missed: state.missed,
    spuriousEoi: state.spuriousEoi,
    doubleEoi: state.doubleEoi,
    doubleAck: state.doubleAck,
    stormEvents: state.stormEvents,
    storming: state.storming,
    raiseStreak: state.raiseStreak,
  });
}

/** 线号到 ZCP2 外部向量的唯一静态映射；越界返回 -1。 */
export function zirqVectorForLine(line: number): number {
  return isLineNumber(line) ? ZIRQ1_VECTOR_BASE + line : -1;
}
