/**
 * D2-A scheduler/waitqueue slice regression:
 * - waitqueue uses per-queue intrusive lists, reusable slots and a batch
 *   timerAll sweep; wake(0) no longer wakes a waiter (negative case);
 * - sleeper table deduplicates by tid, supports cancel, and timer ticks do
 *   not scan while before the earliest deadline;
 * - thread migration/state changes are transactional and total/thread counts
 *   are maintained without full-table scans;
 * - benchGate(27) exercises the real guest self-check (>512 runnable on one
 *   core, 600 waiters over 20 queues, 600 sleepers, migration and multi-core
 *   bounded pick checks).
 */
import assert from "node:assert/strict";
import console from "node:console";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/g, "\n");
const kernel = (rel) => read(`ZerOS-PRO/Kernel/${rel}`);
const swaitq = kernel("Sched/swaitq.obr");
const swaitqMr = kernel("Sched/swaitq.mr");
const sched = kernel("Sched/sched.obr");
const schedMr = kernel("Sched/sched.mr");
const proc = kernel("Proc/proc.obr");
const cpu = kernel("Sched/cpu.obr");
const cpuMr = kernel("Sched/cpu.mr");
const bench = kernel("Test/bench.obr");

function bodyOf(source, name) {
  const start = source.indexOf(`deRfun ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const next = source.indexOf("\ndeRfun ", start + 1);
  return source.slice(start, next < 0 ? source.length : next);
}

/* Waitqueue storage: intrusive per-queue list + free stack + batch timers. */
assert.ok(swaitq.includes("const long SWQ_SLOT_WORDS = 7L;"));
assert.ok(swaitq.includes("const long SWQ_META_WORDS = 4L;"), "head, tail, waiter count and ready flag are distinct");
assert.ok(swaitq.includes("const long SWQ_M_READY = 3L;"));
assert.match(bodyOf(swaitq, "swqMarkReady"), /long flag = queue \* SWQ_META_WORDS \+ SWQ_M_READY;[^]*?if \(meta\[flag\] != 0L\) \{ return; \}[^]*?list\[tail\] = queue;[^]*?meta\[flag\] = 1L;/u,
  "a queue with multiple ready members is published once");
assert.ok(bodyOf(swaitq, "swqReadyNext").includes("[queue * SWQ_META_WORDS + SWQ_M_READY] = 0L;"),
  "consuming a ready queue allows a later notification");
for (const fn of ["swqMetaFor", "swqMetaRead", "swqMetaAdd", "swqFreeNextFor", "swqLinkTail", "swqUnlink", "swqFreeSlot", "swqClaimSlot", "swqExpireQueue", "swqFindSlot"]) {
  assert.ok(swaitq.includes(`deRfun ${fn}(`), `swaitq has ${fn}`);
}
assert.ok(swaitq.includes("deRfun swqTimerAll(long now): long"));
assert.ok(swaitqMr.includes("deRfun swqTimerAll(long now): long;"));
assert.match(bodyOf(swaitq, "swqBumpSeq"), /seqs = swqSeqsFor\(queue \+ 1L\);\s*long next = seqs\[queue\] \+ 1L;\s*seqs\[queue\] = next;\s*return next;/u,
  "increment the generation of exactly the selected queue and return the new value");
assert.ok(swaitq.includes("if (chosen < 0L) {\n    chosen = slots;\n    swqSlotsFor(slots + 1L);"), "capacity growth path retained");

const wakeBody = bodyOf(swaitq, "swqWake");
assert.ok(wakeBody.includes("if (count == 0L) {\n    return 0L;\n  }"), "wake(0) returns without waking a waiter");
assert.ok(wakeBody.indexOf("swqBumpSeq(queue)") < wakeBody.indexOf("if (count == 0L)"), "wake(0) still advances the generation sequence");
assert.ok(!wakeBody.includes("if (woken >= count)"), "old count loop bug retired");
assert.ok(wakeBody.includes("long nextEnc = words[base + SWQ_F_NEXT];"), "wake walks target queue list");
assert.ok(!/while \(index < slots\)/.test(wakeBody), "wake does not scan all slots");

for (const fn of ["swqWaiting", "swqWoken", "swqRemove", "swqSetDeadline"]) {
  const body = bodyOf(swaitq, fn);
  assert.ok(!body.includes("while (index < slots)"), `${fn} does not scan all slots`);
}
assert.ok(bodyOf(swaitq, "swqWaiting").includes("return swqMetaRead(queue, 2L);"), "waiting is O(1) per queue count");
assert.ok(swaitq.includes("deRfun swqSelfTest(): long"));
assert.ok(bodyOf(swaitq, "swqSelfTest").includes("swqWake(4L, 0L) != 0L"), "self-test covers wake(0) negative");
assert.ok(bodyOf(swaitq, "swqSelfTest").includes("swqTimerAll(50L) != 2L"), "self-test covers cross-queue timerAll");
assert.ok(bodyOf(swaitq, "swqSelfTest").includes("swqWoken(4L, 210L) != 1L"), "self-test covers FIFO order");
for (const kind of ["Timer", "Console", "PtyIn", "PtyOut", "Pipe", "ProcWait"]) {
  const grow = bodyOf(swaitq, `swqEvent${kind}MapFor`);
  assert.match(grow, /map = swqEventMapGrow\(map, need\);/u, `${kind} retains the expanded event registry for wakeup`);
}

/* Sleeper table: per-tid index, duplicate re-arm, cancel, idle-tick fast path. */
for (const needle of ["deRfun schedSleepMeta(): array[long]", "deRfun schedSleepIndexFor(long need): array[long]", "deRfun schedSleepCancel(long tid): long", "deRfun schedSleepTimerScans(): long", "deRfun waitqTimerAll(long now): long"]) {
  assert.ok(sched.includes(needle), `sched.obr has ${needle}`);
}
assert.ok(schedMr.includes("deRfun schedSleepCancel(long tid): long;"));
assert.ok(schedMr.includes("deRfun schedSleepTimerScans(): long;"));
assert.ok(schedMr.includes("deRfun waitqTimerAll(long now): long;"));
const sleepOnBody = bodyOf(sched, "schedSleepOn");
assert.ok(sleepOnBody.includes("if (ticks < 0L || tid <= 0L) {"), "schedSleepOn rejects non-positive tid and negative ticks");
assert.ok(sleepOnBody.includes("sleepers[existing * 2L + 1L] = deadline;"), "duplicate arm updates existing slot");
assert.ok(sched.includes("deRfun schedSleepCancel(long tid): long"));
const tickBody = bodyOf(sched, "schedTimerTick");
assert.ok(tickBody.includes("if (meta[1L] <= 0L) {\n    return 0L;\n  }"), "timer tick skips empty table");
assert.ok(tickBody.includes("if (meta[0L] != 0L && now < meta[0L]) {\n    return 0L;\n  }"), "timer tick skips scan before earliest deadline");
assert.ok(tickBody.includes("meta[3L] = meta[3L] + 1L;"), "batch scan counter increments once per due batch");
assert.ok(tickBody.indexOf("meta[3L] = meta[3L] + 1L;") < tickBody.indexOf("while (slot < pairs)"), "scan counter around batch loop");
const initBody = bodyOf(sched, "schedInit");
assert.ok(initBody.includes("long swq = swqSelfTest();"), "schedInit runs waitqueue self-test");
assert.ok(initBody.includes("schedSleepOn(0L, 1L) != -22L"), "schedInit checks negative sleep arguments");

/* Proc: transactional migration and O(1) counters. */
assert.ok(proc.includes("deRfun threadTotalState(long delta): long"));
const totalBody = bodyOf(proc, "threadTotal");
assert.ok(totalBody.includes("return threadTotalState(0L);"), "threadTotal is maintained, not scanned");
const countBody = bodyOf(proc, "threadCount");
assert.ok(countBody.includes("threadIndexState(5L, pid, 0L)"), "threadCount uses per-pid index");
const migrateBody = bodyOf(proc, "threadMigrate");
assert.ok(migrateBody.includes("long removed = cpuRemove(old, tid);"), "migrate removes old queue entry first");
assert.ok(migrateBody.indexOf("long status = cpuEnqueue(core, tid);") > migrateBody.indexOf("long removed = cpuRemove(old, tid);"), "old entry removed before target enqueue");
assert.ok(migrateBody.indexOf("table[index].core = core;") > migrateBody.indexOf("long status = cpuEnqueue(core, tid);"), "core changes only after enqueue succeeds");
assert.ok(migrateBody.includes("if (cpuEnqueue(old, tid) == 0L) {\n          table[index].queued = 1L;\n        }"), "failed target enqueue restores old queue membership");
const affinityBody = bodyOf(proc, "threadSetAffinity");
assert.ok(affinityBody.includes("long oldMask = table[index].cpuMask;"));
assert.ok(affinityBody.includes("if (status != 0L) {\n    table[index].cpuMask = oldMask;\n  }"), "failed migration restores old affinity mask");
const stateBody = bodyOf(proc, "threadSetState");
assert.ok(stateBody.includes("table[index].state = 1L;\n  return 0L;"), "RUNNABLE state set only after successful enqueue");
assert.ok(stateBody.includes("if (state == 1L && table[index].queued == 0L)"), "RUNNABLE requeues missing entry");
assert.ok(proc.includes("long orphanThread = threadPrimary(child);"), "fork failure rolls back child thread");
assert.ok(proc.includes("if (orphanThread > 0L) {\n      threadExit(orphanThread);\n    }"));

/* CPU queue membership helper + benchGate real guest self-check. */
assert.ok(cpu.includes("deRfun cpuRqContains(long id, long tid): long"));
assert.ok(cpuMr.includes("deRfun cpuRqContains(long id, long tid): long;"));
assert.ok(bench.includes("deRfun d2SchedulerCheck(): long"));
assert.ok(bench.includes("if (mode == 27L) { return d2SchedulerCheck(); }"));
assert.ok(bench.includes("if (mode == 28L) { return schedSleepTimerScans(); }"));
assert.ok(bench.includes("waitqWake(3L, 0L) != 0L"));
assert.ok(bench.includes("waitqTimerAll(base + 5L) != 200L"));
assert.ok(bench.includes("waitqTimerAll(base + 15L) != 400L"));
assert.ok(bench.includes("schedSleepCancel(31000L) != 1L"));
assert.ok(bench.includes("long perTarget = 520L;"));
assert.ok(bench.includes("cpuQueueCapacity(targetCore) <= 512L"));
assert.ok(bench.includes("cpuRqContains(targetCore, tids[checkIndex]) != 1L"));
assert.ok(bench.includes("long totalWaiters = 600L;"));
assert.ok(bench.includes("long sn = 600L;"));

console.log("d2-sched-waitq: per-queue intrusive waitqueue, wake(0) guard, timerAll batch, per-tid sleep index/cancel/idle-skip, transactional thread migration, >512 runnable single-core and multi-core guest self-check");
