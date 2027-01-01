/**
 * L34: the supervisor loop harvests a bounded batch of ready services per
 * outer round instead of one service per round, while keeping input polling,
 * console feed and park service on every outer round. A wake can end a
 * batch early; background fault discovery has its own bounded cadence.
 */
import { diagnostic } from './d2-service-semantics.test.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const dispatch = read("ZerOS-PRO/Kernel/Sys/dispatch.obr");
const dispatchMr = read("ZerOS-PRO/Kernel/Sys/dispatch.mr");
const bench = read("ZerOS-PRO/Kernel/Test/bench.obr");

const maxMatch = /const long DispatchBatchMax = (\d+)L;/.exec(dispatch);
assert.ok(maxMatch !== null, "DispatchBatchMax constant exists");
const maxBatch = Number(maxMatch[1]);
assert.ok(maxBatch >= 2 && maxBatch <= 64, `bounded batch size is 2..64, got ${String(maxBatch)}`);

assert.match(dispatch, /class DispatchBatchMetrics \{\s*long rounds;[\s\S]*?long limitHits;\s*\}/);
assert.match(dispatch, /deRfun dispatchNoteBatch\(long count\): void \{\s*if \(count <= 0L\) \{ return; \}[\s\S]*?meters\.rounds = meters\.rounds \+ 1L;[\s\S]*?meters\.services = meters\.services \+ count;[\s\S]*?if \(count > 1L\) \{ meters\.batched = meters\.batched \+ 1L; \}[\s\S]*?if \(count > meters\.maxBatch\) \{ meters\.maxBatch = count; \}[\s\S]*?if \(count >= DispatchBatchMax\) \{ meters\.limitHits = meters\.limitHits \+ 1L; \}/);
assert.match(dispatch, /deRfun dispatchResetStats\(\): void \{[\s\S]*?meters\.rounds = 0L;[\s\S]*?meters\.services = 0L;[\s\S]*?meters\.batched = 0L;[\s\S]*?meters\.maxBatch = 0L;[\s\S]*?meters\.limitHits = 0L;/);
assert.match(dispatch, /deRfun dispatchStat\(long which\): long \{[\s\S]*?if \(which == 0L\) \{ return meters\.rounds; \}[\s\S]*?if \(which == 1L\) \{ return meters\.services; \}[\s\S]*?if \(which == 2L\) \{ return meters\.batched; \}[\s\S]*?if \(which == 3L\) \{ return meters\.maxBatch; \}[\s\S]*?if \(which == 4L\) \{ return meters\.limitHits; \}[\s\S]*?if \(which == 5L\) \{ return DispatchBatchMax; \}[\s\S]*?return -22L;/);

const loopStart = dispatch.indexOf("deRfun dispatchLoop(): void {");
assert.ok(loopStart >= 0);
const loop = dispatch.slice(loopStart);
assert.match(loop, /while \(haveEvent\) \{\s*batch\+\+;/);
const ordered = ['consolePoll()', 'while (haveEvent)', 'schedTimerTick()', 'dispatchTimerSched()',
  'dispatchWire(core)', 'consoleFeed()', 'parkWakePending()', 'dispatchNoteBatch(batch)', 'dispatchWallTick(&sample)',
  'dispatchSignalPump()', 'parkEventServiceAt(sample)', 'dispatchSyncPollRound(', 'parkFaultSweep()', 'servicePump()', 'obr::os::take(&value)'];
let pos = 0;
for (const call of ordered) {
  const next = loop.indexOf(call, pos);
  assert.ok(next >= pos, `supervisor loop missing or reordered ${call}`);
  pos = next + call.length;
}
assert.match(loop, /event == 0L && procCoreSchedulable\(core\) == 1L/);
assert.match(loop, /if \(batch >= DispatchBatchMax \|\| parkWakePending\(\) \|\| query\(1L, 19L, gate\) != 1L\) \{ break; \}/);
assert.match(loop, /if \(maintenance \|\| attentionChanged\) \{ parkFaultSweep\(\); \}/);
assert.match(dispatch, /procThreadCtxCapture\(tid, core, 0L\)[^]*?procThreadCtxRestore\(picked, core\)[^]*?cpuRefundVtime\(picked\)[^]*?procThreadCtxRestore\(tid, core\)/);
const wire = dispatch.slice(dispatch.indexOf('deRfun dispatchWire('), loopStart);
assert.match(wire, /if \(result == UserBlocked\) \{\s*procAccountCore\(core, ProcBlocked\);\s*\}\s*else \{ obr::os::pass\(core, result\); \}/);
assert.match(wire, /dispatchSignals\(core, pid, true\)[^]*?dispatchJobStop\(core, pid, stop\)[^]*?else if \(result == UserBlocked\) \{\s*if \(!dispatchDetach\(core, pid\)\) \{ dispatchBlockWindow\(core, pid\); \}\s*\}\s*else \{ procAccountCore\(core, ProcRunning\); obr::os::schedule\(core\); \}/);
assert.match(dispatchMr, /deRfun dispatchResetStats\(\): void;/);
assert.match(dispatchMr, /deRfun dispatchStat\(long which\): long;/);
assert.match(bench, /import dispatch;/);
assert.match(bench, /if \(mode >= 12L && mode <= 17L\) \{ return dispatchStat\(mode - 12L\); \}/);
assert.match(bench, /if \(mode == 19L\) \{ dispatchResetStats\(\); return 0L; \}/);

await diagnostic('rtcheck', ['Sched/rt']);
await diagnostic('schedcheck', null, ['Test/probe', 'Test/affinity', 'Test/swqprodtest', 'Test/sldstress']);
console.log("dispatch-batch: supervisor harvests bounded multi-service rounds with outer input/park sweep and real counters");
