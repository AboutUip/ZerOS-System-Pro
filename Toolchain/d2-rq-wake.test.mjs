/**
 * D2 indexed run queue + atomic waitqueue wake->runnable slice regression.
 * Static contract checks complement the real guest self-check in benchGate(29)
 * (bench.obr d2RqWakeCheck) which exercises heap membership/removal, weighted
 * heap picks, multicore migration/preemption, transactional wake/timer
 * promotion and rollback, and 120 concurrent waiters across 12 queues.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/g, "\n");
const kernel = (rel) => read(`ZerOS-PRO/Kernel/${rel}`);
const cpu = kernel("Sched/cpu.obr");
const cpuMr = kernel("Sched/cpu.mr");
const swaitq = kernel("Sched/swaitq.obr");
const swaitqMr = kernel("Sched/swaitq.mr");
const sched = kernel("Sched/sched.obr");
const schedMr = kernel("Sched/sched.mr");
const proc = kernel("Proc/proc.obr");
const procMr = kernel("Proc/proc.mr");
const bench = kernel("Test/bench.obr");

function bodyOf(source, name) {
  const start = source.indexOf(`deRfun ${name}(`);
  assert.ok(start >= 0, `${name} exists`);
  const next = source.indexOf("\ndeRfun ", start + 1);
  return source.slice(start, next < 0 ? source.length : next);
}

/* Per-core run queue: binary min-heap + reverse (core,pos) index. */
assert.ok(cpu.includes("long rqWeight;"), "CpuSlot tracks run-queue weight sum");
for (const fn of ["cpuLocFor", "cpuLocSet", "cpuLocCore", "cpuLocPos", "cpuHeapLess", "cpuHeapSwap", "cpuHeapSiftUp", "cpuHeapSiftDown"]) {
  assert.ok(cpu.includes(`deRfun ${fn}(`), `cpu.obr has ${fn}`);
}
for (const fn of ["cpuRemoveAt", "cpuRemove", "cpuPickWeighted", "cpuRqContains", "cpuRqWeight"]) {
  const body = bodyOf(cpu, fn);
  assert.ok(!/while \(index < slots\[id\]\.count\)/.test(body), `${fn} no longer scans the full run queue`);
  assert.ok(!/while \(index < (slots\[id\]\.)?count\)/.test(body), `${fn} no full-queue loop`);
}
const enqueueBody = bodyOf(cpu, "cpuEnqueue");
assert.ok(enqueueBody.includes("if (existingCore >= 0L)"), "enqueue consults reverse index");
assert.ok(enqueueBody.includes("return -17L;"), "duplicate enqueue rejected");
assert.ok(enqueueBody.includes("cpuHeapSiftUp(id, at);"), "enqueue repairs heap upward");
assert.ok(enqueueBody.includes("slots[id].rqWeight = slots[id].rqWeight + cpuWeightOf(tid);"), "enqueue accounts weight sum");
const removeBody = bodyOf(cpu, "cpuRemove");
assert.ok(removeBody.indexOf("if (tid >= locCap)") >= 0, "remove rejects oversized tid before touching reverse index");
assert.ok(removeBody.indexOf("if (tid >= locCap)") < removeBody.indexOf("cpuLocSet(tid"), "oversized remove cannot grow loc table by tid");
const removeAtBody = bodyOf(cpu, "cpuRemoveAt");
assert.ok(removeAtBody.includes("cpuHeapSwap(id, at, last);"), "removeAt swaps with heap tail");
assert.ok(removeAtBody.includes("cpuHeapSiftUp(id, at);") && removeAtBody.includes("cpuHeapSiftDown(id, at);"), "removeAt repairs both heap directions");
assert.ok(removeAtBody.includes("slots[id].rqWeight = slots[id].rqWeight - cpuWeightOf(removedTid);"), "removeAt subtracts weight sum");
const pickBody = bodyOf(cpu, "cpuPickWeighted");
assert.ok(pickBody.includes("long bestTid = slots[id].queue[0];"), "pick takes heap root O(1)");
assert.ok(pickBody.includes("cpuRemoveAt(id, 0L)"), "pick pops heap root O(log n)");
assert.ok(pickBody.includes("cpuVtimeTable(bestTid + 1L)[bestTid] = bestVtime"), "vruntime advance retained");
assert.ok(!pickBody.includes("while ("), "weighted pick has no linear scan");
const migrateBody = bodyOf(cpu, "cpuMigrate");
assert.ok(migrateBody.includes("long queued = cpuEnqueue(to, tid);"), "migrate enqueues target transactionally");
assert.ok(migrateBody.includes("long restore = cpuEnqueue(from, tid);"), "failed target enqueue restores source queue");
const containsBody = bodyOf(cpu, "cpuRqContains");
assert.ok(containsBody.includes("cpuLocCore(tid)") && containsBody.includes("cpuLocPos(tid)"), "membership uses reverse index O(1)");
assert.ok(!containsBody.includes("while ("), "membership has no scan");
const setWeightBody = bodyOf(cpu, "cpuSetWeight");
assert.ok(setWeightBody.includes("slots[core].rqWeight = slots[core].rqWeight - oldWeight + weight;"), "queued weight change updates rq weight sum");
assert.ok(bodyOf(cpu, "cpuRqWeight").includes("return cpuSlots()[id].rqWeight;"), "rq weight is O(1) maintained");
assert.ok(cpu.includes("deRfun cpuForgetThread(long tid): long"));
assert.ok(cpuMr.includes("deRfun cpuForgetThread(long tid): long;"));
assert.ok(bodyOf(cpu, "cpuForgetThread").includes("weights[tid] = 0L;") && bodyOf(cpu, "cpuForgetThread").includes("vtimes[tid] = 0L;"), "thread exit resets weight/vruntime for tid reuse");
assert.ok(bodyOf(proc, "threadExit").includes("threadReleaseAt(index);"), "threadExit uses the shared release path");
assert.ok(bodyOf(proc, "threadReleaseAt").includes("cpuForgetThread(releasedTid);"), "threadReleaseAt clears cpu scheduling state");
assert.ok(bodyOf(proc, "threadCreate").includes("cpuForgetThread(found + 1L);"), "threadCreate resets recycled tid scheduling state");
assert.ok(cpuMr.includes("deRfun cpuPickWeighted(long id): long;"));
assert.ok(cpuInitHasCheck(cpu), "cpuInit includes heap reverse-index self-check");
function cpuInitHasCheck(source) {
  const init = bodyOf(source, "cpuInit");
  return init.includes("if (cpuEnqueue(current, 31L) != -17L || cpuRqCount(current) != 3L)") && init.includes("if (cpuPickWeighted(current) != -11L || cpuRemove(current, 30L) != -3L)");
}

/* swaitq transactional helpers keep slots linked for rollback. */
for (const [fn, sig] of [
  ["swqWokenPending", "deRfun swqWokenPending(long queue): long;"],
  ["swqNextWokenSlot", "deRfun swqNextWokenSlot(long queue, long afterSlot): long;"],
  ["swqSlotTid", "deRfun swqSlotTid(long slot): long;"],
  ["swqRollbackWokenSlot", "deRfun swqRollbackWokenSlot(long slot): long;"],
  ["swqConsumeWokenSlot", "deRfun swqConsumeWokenSlot(long slot): long;"],
  ["swqRestoreSeq", "deRfun swqRestoreSeq(long queue, long value): long;"],
]) {
  assert.ok(swaitq.includes(`deRfun ${fn}(`), `swaitq.obr implements ${fn}`);
  assert.ok(swaitqMr.includes(sig), `swaitq.mr declares ${fn}`);
}
const rollbackBody = bodyOf(swaitq, "swqRollbackWokenSlot");
assert.ok(rollbackBody.includes("words[base + SWQ_F_STATE] = SWQ_WAITING;"), "rollback restores WAITING in place");
assert.ok(rollbackBody.includes("swqMetaAdd(queue, 2L, 1L);"), "rollback restores waiting count");
assert.ok(!rollbackBody.includes("swqLinkTail"), "rollback keeps original FIFO list position");
const consumeBody = bodyOf(swaitq, "swqConsumeWokenSlot");
assert.ok(consumeBody.includes("swqFreeSlot(slot);"), "consume frees WOKEN slot");
const pendingBody = bodyOf(swaitq, "swqWokenPending");
assert.ok(pendingBody.includes("words[base + SWQ_F_STATE] == SWQ_WOKEN"), "pending counts WOKEN slots on target queue");

/* Atomic waitq wake/timer -> runnable in proc, lock order and rollback. */
assert.ok(procMr.includes("deRfun waitqWakeRunnable(long queue, long count, long owner): long;"));
assert.ok(procMr.includes("deRfun waitqTimerRunnable(long queue, long now, long owner): long;"));
assert.ok(proc.includes("import sched;") && proc.includes("import swaitq;"));
const promoteBody = bodyOf(proc, "waitqPromoteWoken");
assert.ok(promoteBody.includes("if (tid <= 0L || threadState(tid) != 2L)"), "promotion requires a blocked real thread");
assert.ok(promoteBody.includes("long status = threadSetState(tid, 1L);"), "promotion enqueues runnable only after transition");
assert.ok(promoteBody.includes("threadSetState(tids[revert], 2L);"), "rollback reverts already promoted threads");
assert.ok(promoteBody.includes("swqRollbackWokenSlot(pendingSlot);"), "rollback restores WOKEN slots");
assert.ok(promoteBody.includes("swqRestoreSeq(queue, prevSeq);"), "rollback restores queue sequence");
assert.ok(promoteBody.includes("swqConsumeWokenSlot(consume);"), "success consumes WOKEN slots");
const wakeBody = bodyOf(proc, "waitqWakeRunnable");
assert.ok(wakeBody.indexOf("waitqLock(owner)") < wakeBody.indexOf("schedLock(owner)"), "lock order waitq then sched");
assert.ok(wakeBody.includes("if (swqWokenPending(queue) != 0L)"), "rejects queues with unconsumed WOKEN slots");
assert.ok(wakeBody.indexOf("result = waitqPromoteWoken(queue, woken, prevSeq);") > wakeBody.indexOf("long woken = swqWake(queue, count);"), "wake promotes after FIFO wake");
assert.ok(wakeBody.includes("schedUnlock(owner);\n  waitqUnlock(owner);"), "locks released in reverse order");
const timerBody = bodyOf(proc, "waitqTimerRunnable");
assert.ok(timerBody.includes("long woken = swqTimer(queue, now);") && timerBody.includes("waitqPromoteWoken(queue, woken, prevSeq)"), "timer expiry promotes atomically");
assert.ok(schedMr.includes("deRfun waitqWake(long queue, long count): long;"));
const preemptReadBody = bodyOf(sched, "schedPreemptCount");
assert.ok(preemptReadBody.includes("array[ThreadSched] threads = schedThreads();"), "preempt count read does not grow scheduler table");
assert.ok(preemptReadBody.includes("if (tid >= (long)length(threads)) {\n    return 0L;\n  }"), "unknown tid reads preempt count 0 without allocation");

/* Real guest self-check wiring. */
assert.ok(bench.includes("deRfun d2Report(): array[long]"));
assert.ok(bench.includes("deRfun d2RqWakeCheck(): long"));
assert.ok(bench.includes("if (mode == 29L) { return d2RqWakeCheck(); }"));
assert.ok(bench.includes("if (mode >= 30L && mode <= 37L) { return d2Report()[mode - 30L]; }"));
for (const token of [
  "long n = 320L;",
  "if (cpuEnqueue(core, tids[0]) != -17L || cpuRqCount(core) != baseCount + n)",
  "if (cpuEnqueue(core, -7L) != -22L)",
  "if (cpuRemove(core, 2000000L) != -3L)",
  "if (result == 0L && (c0 >= c1 || c1 >= c2 || c0 + c1 + c2 != 84L))",
  "if (result == 0L && waitqWakeRunnable(-1L, 1L, 9001L) != -22L)",
  "if (rc != -35L || waitqWaiting(6L) != 1L || threadState(wt[0]) != 2L)",
  "waitqWakeRunnable(7L, 1L, 9001L) != -16L",
  "if (rc != -22L)",
  "if (rc != -19L)",
  "long nWait = 120L;",
  "long queues = 12L;",
  "if (waitqCapacity() <= 64L)",
  "if (waitqQueueCapacity() <= 8L)",
  "if (result == 0L && totalWoken != nWait)",
  "if (result == 0L && threadTotal() != beforeThreads)",
]) {
  assert.ok(bench.includes(token), `d2RqWakeCheck covers ${token}`);
}

console.log("d2-rq-wake: indexed heap run queue (O(1) locate/remove, O(log n) enqueue/pick), atomic waitq wake/timer->runnable with lock order and rollback, heap/multicore/concurrent-waiter guest self-check");

// Run the product scheduler diagnostics as a supervisor ZBIN against private
// RAM and the deterministic platform clock; no installed guest or browser.
const { diagnostic } = await import("./d2-service-semantics.test.mjs");
await diagnostic("schedcheck", null, ["Test/probe", "Test/affinity", "Test/swqprodtest", "Test/sldstress"]);
