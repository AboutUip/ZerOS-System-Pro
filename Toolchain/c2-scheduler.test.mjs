/**
 * C2 scheduler regression for L29/L30: native and interpreter execution share
 * wall-clock slices and preemption checks instead of conditional instruction
 * budgets or role-specific caps.
 */
import assert from "node:assert/strict";
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const runtime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const dispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");
const native = read("ZerOS-PRO/Hardware/Cpu/Native/NativeCore.ts");

/* L29: 1 ms native slice, periodic preemption check, no supervisor 2500 cap. */
assert.match(native, /const sliceMs = 1;/);
assert.match(native, /const sliceCheck = 64;/);
assert.ok(!/ordinal === 2\s*\?\s*Math\.min\(paceBudget\([^)]*\),\s*2500\)/.test(runtime),
  "nativePaceBudget has no supervisor 2500 cap");
assert.ok(!/2500/.test(runtime), "CpuRuntime no longer contains a 2500-instruction cap");
const socket = runtime.slice(runtime.indexOf("export function nativePaceBudget"), runtime.indexOf("export function nativeChargePace"));
assert.match(socket, /const budget = paceBudget\(core\.Hertz\);/);
assert.match(socket, /core\.sliceQuota > 0 && core\.sliceLeft < budget/);
assert.match(native, /if \(\(ran & \(sliceCheck - 1\)\) === 0\)/);
assert.ok(native.includes("RuntimeRoot.Hardware.Cpu.supervisorCore(ordinal)"),
  "supervisor yields at 1 ms slices while serving instead of using a fixed budget");

/* L30: interpreter uses the same 1 ms slice and 128-instruction checks. */
assert.ok(!/stretchSlice/.test(dispatch), "CoreDispatch stretchSlice workaround removed");
assert.ok(!/const roomBudget = stretchSlice/.test(dispatch));
assert.ok(!/room > 1024|room > 2048|room > 4096/.test(runtime), "conditional instruction room caps removed");
assert.ok(!/bootShare/.test(runtime), "bootShare conditional yield removed");
assert.ok(!/if \(!terminalLive && ordinal !== 0 && room > 2048\)/.test(runtime));
assert.match(dispatch, /const insnCap = burstLimit;/);
assert.match(dispatch, /const hostSliceMs = 1;/);
assert.match(dispatch, /const checkStride = 128;/);
assert.match(dispatch, /nextCheckAt = executed \+ checkStride;/);
assert.match(dispatch, /performance\.now\(\) - burstStarted >= hostSliceMs/);
assert.match(dispatch, /Atomics\.load\(words, selfOrdinal\) !== 0/);
assert.match(dispatch, /const roomBudget = Math\.min\(insnCap, executed \+ checkStride\);/);
assert.match(runtime, /const budget = paceBudget\(started\.Hertz\);/);
assert.match(runtime, /started\.sliceQuota > 0 && started\.sliceLeft < budget \? started\.sliceLeft : budget/);
const sequence = runtime.slice(runtime.indexOf("export async function runSequence"));
const budgetStart = sequence.indexOf("const budget = paceBudget(started.Hertz);");
const budgetEnd = sequence.indexOf("const coreNow = requireOrdinal(ordinal);", budgetStart);
assert.ok(budgetStart >= 0 && budgetEnd > budgetStart, "runSequence burst budget region exists");
const budgetWindow = sequence.slice(budgetStart, budgetEnd);
assert.ok(!/1024|2048|4096/.test(budgetWindow), "runSequence burst region has no 1024/2048/4096 room constants");
assert.ok(!/bootShare|terminalLive/.test(budgetWindow), "burst region has no boot/terminal conditional budget");

// A release initiated by Ctrl+C must also complete if the guest is waiting
// to submit a syscall behind another core, with no supervisor take in between.
await import('./gate-preempt.test.mjs');

console.log("c2-scheduler: native/interpreter 1ms slices, 64/128 preempt checks, no 2500/1024/2048/4096 caps");
