/**
 * L34: the supervisor loop harvests a bounded batch of ready services per
 * outer round instead of one service per round, while keeping input polling,
 * console feed, and park/fault sweeps on every outer round.
 */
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
assert.match(loop, /long io = 0L;\s*long batch = 0L;\s*while \(batch < DispatchBatchMax\) \{\s*long ready = obr::os::take\(&value\);\s*if \(ready != 1L\) \{ break; \}\s*batch = batch \+ 1L;/);
assert.match(loop, /long result = dispatchUser\(core, service\);[\s\S]*?if \(result != userExited\(\) && result != userBlocked\(\)\) \{\s*obr::os::pass\(core, result\);\s*obr::os::schedule\(core\);\s*\}[\s\S]*?if \(feedPending\) \{ consoleFeed\(\); fed = 1L; \}/);
assert.match(loop, /dispatchNoteBatch\(batch\);\s*parkPump\(0L, io\);/);
assert.ok(loop.indexOf("while (batch < DispatchBatchMax)") > loop.indexOf("dispatchAttend();"), "input/attend before batch");
assert.ok(loop.indexOf("dispatchNoteBatch(batch);") > loop.indexOf("dispatchUser(core, service)"), "metrics after batch");
assert.ok(loop.includes("consolePoll()"), "outer round still polls input");
assert.ok(loop.includes("dispatchBreak()"), "outer round still checks Ctrl+C");
assert.ok(loop.includes("dispatchAttend()"), "outer round still services signals/faults");
assert.ok(loop.includes("parkPump(input, 0L)") && loop.includes("parkPump(0L, io)"), "park pumping remains bounded around each round");

assert.match(dispatchMr, /deRfun dispatchResetStats\(\): void;/);
assert.match(dispatchMr, /deRfun dispatchStat\(long which\): long;/);
assert.match(bench, /import dispatch;/);
assert.match(bench, /if \(mode >= 12L && mode <= 17L\) \{ return dispatchStat\(mode - 12L\); \}/);
assert.match(bench, /if \(mode == 19L\) \{ dispatchResetStats\(\); return 0L; \}/);

console.log("dispatch-batch: supervisor harvests bounded multi-service rounds with outer input/park sweep and real counters");
