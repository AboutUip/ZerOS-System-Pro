/**
 * @module ZerOS.Hardware.Irq.Zirq1Registers
 * @description ZIRQ1 只读快照与寄存器视图投影
 *
 * 纯视图模块：不修改线状态、不持有控制器状态。控制器把线数组和诊断计数传入，
 * 这里生成稳定的 Zirq1Snapshot/Zirq1Registers。
 */

import {
  ZIRQ1_ABI,
  ZIRQ1_CAPS,
  ZIRQ1_LINE_COUNT,
  ZIRQ1_MAGIC,
  ZIRQ1_MAGIC_U32,
  type Zirq1Registers,
  type Zirq1Snapshot,
} from "./Zirq1Types.ts";
import { bitForLine, lineSnapshot, type LineState } from "./Zirq1Line.ts";

/** 控制器持有的全局诊断计数；视图只读取，不修改。 */
export interface Zirq1Diagnostics {
  readonly spurious: number;
  readonly missed: number;
  readonly stormEvents: number;
  readonly doubleEoi: number;
  readonly doubleAck: number;
  readonly stormThreshold: number;
}

export function buildSnapshot(
  lines: readonly LineState[],
  diagnostics: Zirq1Diagnostics,
): Zirq1Snapshot {
  let rawStatus = 0;
  let pending = 0;
  let active = 0;
  let mask = 0;
  for (const state of lines) {
    if (state.asserted) {
      rawStatus = (rawStatus | bitForLine(state.line)) >>> 0;
    }
    if (state.pending) {
      pending = (pending | bitForLine(state.line)) >>> 0;
    }
    if (state.active) {
      active = (active | bitForLine(state.line)) >>> 0;
    }
    if (state.masked) {
      mask = (mask | bitForLine(state.line)) >>> 0;
    }
  }
  return Object.freeze({
    magic: ZIRQ1_MAGIC,
    abi: ZIRQ1_ABI,
    lineCount: ZIRQ1_LINE_COUNT,
    caps: ZIRQ1_CAPS,
    rawStatus,
    pending,
    active,
    mask,
    spurious: diagnostics.spurious,
    missed: diagnostics.missed,
    stormEvents: diagnostics.stormEvents,
    doubleEoi: diagnostics.doubleEoi,
    doubleAck: diagnostics.doubleAck,
    stormThreshold: diagnostics.stormThreshold,
    lines: Object.freeze(lines.map((state) => lineSnapshot(state))),
  });
}

export function buildRegisters(
  lines: readonly LineState[],
  diagnostics: Zirq1Diagnostics,
): Zirq1Registers {
  const state = buildSnapshot(lines, diagnostics);
  const priority: number[] = [];
  const affinity: bigint[] = [];
  for (const line of lines) {
    priority.push(line.priority);
    affinity.push(line.affinity);
  }
  const msiData: number[] = [];
  for (let index = 0; index < ZIRQ1_LINE_COUNT; index += 1) {
    msiData.push(0);
  }
  return Object.freeze({
    magic: ZIRQ1_MAGIC_U32,
    abi: ZIRQ1_ABI,
    lineCount: ZIRQ1_LINE_COUNT,
    caps: ZIRQ1_CAPS,
    rawStatus: state.rawStatus,
    pending: state.pending,
    active: state.active,
    mask: state.mask,
    spurious: state.spurious,
    missed: state.missed,
    reserved: 0,
    priority: Object.freeze(priority),
    affinity: Object.freeze(affinity),
    msiAddrLo: 0,
    msiAddrHi: 0,
    msiData: Object.freeze(msiData),
  });
}
