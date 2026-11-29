/**
 * @module ZerOS.Hardware.Irq.IrqWait
 * @description 纯 IRQ wait 表：per-(cpu,line) generation、原子 arm/complete/cancel。
 *
 * 本模块不依赖 CPU、ZIRQ1 控制器或 scheduler。调用方必须在自己的
 * waitq/IRQ 锁内调用；complete 返回需要唤醒的 waiter，由调用方执行
 * waitqWake + need_resched。generation 用于防止 lost wake：
 *
 *   gen = generation(cpu, line)
 *   arm(cpu, line, task, token, gen)   // 若 IRQ 已发生，返回 ALREADY_COMPLETED
 *   ... block ...
 *   complete(cpu, line)                 // 递增 generation 并返回 waiter
 *
 * 不能用“先 sleep 再注册”或“先注册再检查 pending”这类两步路径代替。
 */

import {
  ZIRQ1_CPU_COUNT_MAX,
  ZIRQ1_LINE_COUNT,
} from "./Zirq1Types.ts";

export type IrqWaitState = "ARMED" | "WOKEN" | "CANCELLED";

export interface IrqWaiter {
  readonly id: number;
  readonly cpu: number;
  readonly line: number;
  readonly taskId: number;
  readonly token: number;
  readonly generation: number;
  state: IrqWaitState;
}

export type IrqArmStatus =
  | "ARMED"
  | "ALREADY_COMPLETED"
  | "INVALID_CPU"
  | "INVALID_LINE"
  | "INVALID_TASK"
  | "INVALID_TOKEN"
  | "DUPLICATE_TOKEN";

export interface IrqArmResult {
  readonly status: IrqArmStatus;
  readonly generation: number;
  readonly waiter: IrqWaiter | null;
}

export interface IrqCompleteResult {
  readonly cpu: number;
  readonly line: number;
  readonly generation: number;
  readonly woken: readonly IrqWaiter[];
}

export interface IrqWaitSnapshot {
  readonly active: number;
  readonly armed: number;
  readonly woken: number;
  readonly cancelled: number;
  readonly generations: readonly number[];
}

const CPU_COUNT = ZIRQ1_CPU_COUNT_MAX;
const LINE_COUNT = ZIRQ1_LINE_COUNT;
const CELL_COUNT = CPU_COUNT * LINE_COUNT;

function cellIndex(cpu: number, line: number): number {
  return cpu * LINE_COUNT + line;
}

function validCpu(cpu: number): boolean {
  return Number.isInteger(cpu) && cpu >= 0 && cpu < CPU_COUNT;
}

function validLine(line: number): boolean {
  return Number.isInteger(line) && line >= 0 && line < LINE_COUNT;
}

function validTask(taskId: number): boolean {
  return Number.isInteger(taskId) && taskId >= 0;
}

function validToken(token: number): boolean {
  return Number.isSafeInteger(token) && token >= 0;
}

export interface IrqWaitTable {
  generation(cpu: number, line: number): number;
  activeCount(cpu: number, line: number): number;
  arm(
    cpu: number,
    line: number,
    taskId: number,
    token: number,
    expectedGeneration: number,
  ): IrqArmResult;
  complete(cpu: number, line: number): IrqCompleteResult;
  cancel(waiterId: number): IrqWaiter | null;
  snapshot(): IrqWaitSnapshot;
  reset(): void;
}

export function createIrqWaitTable(): IrqWaitTable {
  const generations = new Uint32Array(CELL_COUNT);
  const byCell = new Map<number, Set<number>>();
  const active = new Map<number, IrqWaiter>();
  const activeTokens = new Set<number>();
  let nextId = 1;
  let armedCount = 0;
  let wokenCount = 0;
  let cancelledCount = 0;

  function generation(cpu: number, line: number): number {
    if (!validCpu(cpu) || !validLine(line)) {
      return 0;
    }
    return generations[cellIndex(cpu, line)] ?? 0;
  }

  function activeCount(cpu: number, line: number): number {
    if (!validCpu(cpu) || !validLine(line)) {
      return 0;
    }
    return byCell.get(cellIndex(cpu, line))?.size ?? 0;
  }

  function arm(
    cpu: number,
    line: number,
    taskId: number,
    token: number,
    expectedGeneration: number,
  ): IrqArmResult {
    const current = generation(cpu, line);
    if (!validCpu(cpu)) {
      return { status: "INVALID_CPU", generation: current, waiter: null };
    }
    if (!validLine(line)) {
      return { status: "INVALID_LINE", generation: current, waiter: null };
    }
    if (!validTask(taskId)) {
      return { status: "INVALID_TASK", generation: current, waiter: null };
    }
    if (!validToken(token)) {
      return { status: "INVALID_TOKEN", generation: current, waiter: null };
    }
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      return { status: "INVALID_TOKEN", generation: current, waiter: null };
    }
    if (activeTokens.has(token)) {
      return { status: "DUPLICATE_TOKEN", generation: current, waiter: null };
    }
    if ((current >>> 0) !== (expectedGeneration >>> 0)) {
      return { status: "ALREADY_COMPLETED", generation: current, waiter: null };
    }

    const waiter: IrqWaiter = {
      id: nextId,
      cpu,
      line,
      taskId,
      token,
      generation: current,
      state: "ARMED",
    };
    nextId += 1;
    active.set(waiter.id, waiter);
    activeTokens.add(token);
    armedCount += 1;

    const cell = cellIndex(cpu, line);
    let set = byCell.get(cell);
    if (set === undefined) {
      set = new Set<number>();
      byCell.set(cell, set);
    }
    set.add(waiter.id);

    return { status: "ARMED", generation: current, waiter };
  }

  function complete(cpu: number, line: number): IrqCompleteResult {
    if (!validCpu(cpu)) {
      return { cpu, line, generation: 0, woken: [] };
    }
    if (!validLine(line)) {
      return { cpu, line, generation: 0, woken: [] };
    }
    const cell = cellIndex(cpu, line);
    const next = ((generations[cell] ?? 0) + 1) >>> 0;
    generations[cell] = next;

    const set = byCell.get(cell);
    if (set === undefined || set.size === 0) {
      return { cpu, line, generation: next, woken: [] };
    }

    const woken: IrqWaiter[] = [];
    for (const id of set) {
      const waiter = active.get(id);
      if (waiter === undefined) {
        continue;
      }
      waiter.state = "WOKEN";
      wokenCount += 1;
      active.delete(id);
      activeTokens.delete(waiter.token);
      woken.push(waiter);
    }
    set.clear();
    byCell.delete(cell);
    return { cpu, line, generation: next, woken };
  }

  function cancel(waiterId: number): IrqWaiter | null {
    const waiter = active.get(waiterId);
    if (waiter === undefined) {
      return null;
    }
    waiter.state = "CANCELLED";
    cancelledCount += 1;
    active.delete(waiterId);
    activeTokens.delete(waiter.token);
    const cell = cellIndex(waiter.cpu, waiter.line);
    const set = byCell.get(cell);
    if (set !== undefined) {
      set.delete(waiterId);
      if (set.size === 0) {
        byCell.delete(cell);
      }
    }
    return waiter;
  }

  function snapshot(): IrqWaitSnapshot {
    return {
      active: active.size,
      armed: armedCount,
      woken: wokenCount,
      cancelled: cancelledCount,
      generations: Array.from(generations),
    };
  }

  function reset(): void {
    generations.fill(0);
    byCell.clear();
    active.clear();
    activeTokens.clear();
    nextId = 1;
    armedCount = 0;
    wokenCount = 0;
    cancelledCount = 0;
  }

  return { generation, activeCount, arm, complete, cancel, snapshot, reset };
}
