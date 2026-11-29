/**
 * node:test for the pure IRQ wait table.
 * Run from the repo root:
 *   node --test ZerOS-PRO/Hardware/Irq/Test/IrqWait.test.mjs
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createIrqWaitTable } from "../Model/IrqWait.ts";

test("arm then complete wakes exactly one waiter", () => {
  const table = createIrqWaitTable();
  const gen = table.generation(1, 3);
  const result = table.arm(1, 3, 42, 1001, gen);
  assert.equal(result.status, "ARMED");
  assert.ok(result.waiter !== null);
  assert.equal(table.snapshot().active, 1);

  const done = table.complete(1, 3);
  assert.equal(done.generation, 1);
  assert.equal(done.woken.length, 1);
  assert.equal(done.woken[0].taskId, 42);
  assert.equal(done.woken[0].state, "WOKEN");
  assert.equal(table.snapshot().active, 0);
  assert.equal(table.snapshot().woken, 1);
});

test("completion before arm prevents lost wake", () => {
  const table = createIrqWaitTable();
  const stale = table.generation(2, 7);
  table.complete(2, 7);
  const result = table.arm(2, 7, 9, 2001, stale);
  assert.equal(result.status, "ALREADY_COMPLETED");
  assert.equal(result.waiter, null);
  assert.equal(table.snapshot().active, 0);
});

test("cancel removes a waiter without waking", () => {
  const table = createIrqWaitTable();
  const result = table.arm(0, 0, 1, 3001, table.generation(0, 0));
  assert.ok(result.waiter !== null);
  const cancelled = table.cancel(result.waiter.id);
  assert.ok(cancelled !== null);
  assert.equal(cancelled.state, "CANCELLED");
  const done = table.complete(0, 0);
  assert.equal(done.woken.length, 0);
  assert.equal(table.snapshot().cancelled, 1);
  assert.equal(table.snapshot().active, 0);
});

test("all waiters on a line are woken together", () => {
  const table = createIrqWaitTable();
  const gen = table.generation(4, 9);
  for (let index = 0; index < 5; index += 1) {
    const result = table.arm(4, 9, index, 4000 + index, gen);
    assert.equal(result.status, "ARMED");
  }
  const done = table.complete(4, 9);
  assert.equal(done.woken.length, 5);
  assert.deepEqual(done.woken.map((waiter) => waiter.taskId).sort(), [0, 1, 2, 3, 4]);
  assert.equal(table.snapshot().active, 0);
});

test("generation is per cpu and line", () => {
  const table = createIrqWaitTable();
  table.complete(1, 1);
  assert.equal(table.generation(1, 1), 1);
  assert.equal(table.generation(1, 2), 0);
  assert.equal(table.generation(2, 1), 0);
});

test("duplicate active token is rejected, reusable after wake", () => {
  const table = createIrqWaitTable();
  const gen = table.generation(0, 1);
  const first = table.arm(0, 1, 1, 5001, gen);
  assert.equal(first.status, "ARMED");
  const duplicate = table.arm(0, 1, 2, 5001, gen);
  assert.equal(duplicate.status, "DUPLICATE_TOKEN");

  table.complete(0, 1);
  const reused = table.arm(0, 1, 3, 5001, table.generation(0, 1));
  assert.equal(reused.status, "ARMED");
});

test("invalid cpu, line, task and token are rejected", () => {
  const table = createIrqWaitTable();
  assert.equal(table.arm(-1, 0, 1, 1, 0).status, "INVALID_CPU");
  assert.equal(table.arm(64, 0, 1, 1, 0).status, "INVALID_CPU");
  assert.equal(table.arm(0, -1, 1, 1, 0).status, "INVALID_LINE");
  assert.equal(table.arm(0, 32, 1, 1, 0).status, "INVALID_LINE");
  assert.equal(table.arm(0, 0, -1, 1, 0).status, "INVALID_TASK");
  assert.equal(table.arm(0, 0, 1, -1, 0).status, "INVALID_TOKEN");
});

test("10k waiters across 7 cpus/lines are all woken with zero loss", () => {
  const table = createIrqWaitTable();
  const total = 10000;
  const cells = 7;
  const generations = new Map();
  for (let index = 0; index < cells; index += 1) {
    generations.set(index, table.generation(index, index));
  }
  for (let index = 0; index < total; index += 1) {
    const cell = index % cells;
    const result = table.arm(cell, cell, index, 100000 + index, generations.get(cell));
    assert.equal(result.status, "ARMED");
  }
  assert.equal(table.snapshot().active, total);

  let woken = 0;
  for (let index = 0; index < cells; index += 1) {
    const done = table.complete(index, index);
    woken += done.woken.length;
  }
  assert.equal(woken, total);
  assert.equal(table.snapshot().active, 0);
  assert.equal(table.snapshot().woken, total);
});

test("reset clears waiters and generations", () => {
  const table = createIrqWaitTable();
  table.arm(0, 0, 1, 6001, table.generation(0, 0));
  table.complete(1, 1);
  table.reset();
  const snapshot = table.snapshot();
  assert.equal(snapshot.active, 0);
  assert.equal(snapshot.armed, 0);
  assert.equal(snapshot.woken, 0);
  assert.equal(snapshot.cancelled, 0);
  assert.equal(table.generation(1, 1), 0);
  assert.equal(table.generation(0, 0), 0);
});
