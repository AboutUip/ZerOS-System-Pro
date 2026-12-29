/**
 * Blocking I/O contract regression:
 * - blocking read/write services (7/8/78/79) and syscalls (Read/Write) keep
 *   transient -11 inside the kernel park layer; users never see -11/+14;
 * - service classification and wait direction live in one place;
 * - commands do not carry per-command EAGAIN/yield retry loops; short writes
 *   and real error handling remain.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");

const dispatch = read("ZEROS-PRO/Kernel/Sys/dispatch.obr");
const park = read("ZEROS-PRO/Kernel/Sched/park.obr");
const parkMr = read("ZEROS-PRO/Kernel/Sched/park.mr");
const fd = read("ZEROS-PRO/Kernel/Fs/fd.obr");
const guestsvc = read("ZEROS-PRO/Kernel/Exec/guestsvc.obr");
const user = read("ZEROS-PRO/Kernel/Sys/user.obr");
const procMr = read("Compiler/ObrCompiler/lib/obr/proc/proc.mr");
const docs = read("ZEROS-PRO/Kernel/Docs/README.md");

/* One service predicate owns which guest services park on -11 and which are writes. */
assert.ok(parkMr.includes("deRfun parkGuestIo(long service): long;"));
assert.ok(parkMr.includes("deRfun parkGuestWriting(long service): long;"));
assert.match(park, /deRfun parkGuestIo\(long service\): long \{\s*if \(service == 7L \|\| service == 8L \|\| service == 78L \|\| service == 79L\) \{\s*return 1L;\s*\}\s*return 0L;\s*\}/);
assert.match(park, /deRfun parkGuestWriting\(long service\): long \{\s*if \(service == 8L \|\| service == 79L\) \{\s*return 1L;\s*\}\s*return 0L;\s*\}/);

const guestDone = dispatch.slice(
  dispatch.indexOf("deRfun dispatchGuestDone("),
  dispatch.indexOf("deRfun dispatchUser("),
);
assert.ok(guestDone.length > 0, "dispatchGuestDone exists");
assert.match(guestDone, /if \(result == -11L && parkGuestIo\(service\) == 1L\) \{\s*return parkRead\(core, service\);\s*\}/);
assert.equal(guestDone.includes("service == 7L"), false, "dispatchGuestDone uses the shared service predicate");

const parkRead = park.slice(park.indexOf("deRfun parkRead("), park.indexOf("deRfun parkReap("));
assert.ok(parkRead.includes("long writing = parkGuestWriting(service);"));
assert.ok(parkRead.includes("queue = fdWaitQueue(procFdTable(pid), fd, writing);"));
assert.match(parkRead, /if \(parkWaitEnqueue\(caller, queue\) == 0L\) \{[\s\S]*?\}\s*return UserBlocked;/,
  "parkRead stays blocked even when no event queue is available");

/* Park retry paths re-block or re-arm on -11 instead of passing it to the guest. */
const parkResolve = park.slice(park.indexOf("deRfun parkResolve("), park.indexOf("deRfun parkEventDrain("));
assert.match(parkResolve, /result = guestSvc\(core, call\.service\);\s*if \(result == -11L\) \{\s*result = UserBlocked;\s*\}/,
  "parkResolve converts a still-blocked retry into UserBlocked");
const parkPump = park.slice(park.indexOf("deRfun parkPump("));
assert.match(parkPump, /result = guestSvc\(core, call\.service\);\s*if \(result == -11L\) \{\s*if \(waitTid > 0L\) \{ procLeaseRelease\(pid, waitTid, core, 1L\); \}\s*continue;\s*\}/,
  "parkPump never passes -11 back to the caller");

/* Sync syscall Read/Write parks on -11 and retries without leaking it. */
const userDispatch = dispatch.slice(dispatch.indexOf("deRfun dispatchUser("), dispatch.indexOf("deRfun dispatchBlockWindow("));
assert.match(userDispatch, /if \(syncResult == -11L && \(nr == 9L \|\| nr == 10L\)\) \{[\s\S]*?parkSyncStart\(core, state\.syncFd, nr == 10L \? 1L : 0L\);\s*return UserBlocked;\s*\}/,
  "sync Read/Write parks on -11");
const syncPoll = dispatch.slice(dispatch.indexOf("deRfun dispatchSyncPoll("), dispatch.indexOf("deRfun dispatchPendingHandled("));
const noLeakAt = syncPoll.indexOf("if (result != -11L) {");
const rearmAt = syncPoll.indexOf("parkSyncRearm(core);");
assert.ok(noLeakAt >= 0 && rearmAt > noLeakAt, "dispatchSyncPoll re-arms on -11 and only passes non -11 results");

/* Blocking service paths and wait queues cover every object that returns -11. */
assert.ok(guestsvc.includes("if (service == 78L) {\n    return guestReadInto(caller);"));
assert.ok(guestsvc.includes("if (service == 79L) {\n    return guestWriteFrom(caller);"));
assert.ok(guestsvc.includes("if (service == 7L) {\n    return guestRead(caller);"));
assert.ok(guestsvc.includes("if (service == 8L) {\n    return guestWrite(caller);"));
const waitQueue = fd.slice(fd.indexOf("deRfun fdWaitQueue("), fd.indexOf("deRfun fdClose("));
assert.ok(waitQueue.includes("return swqEventQueueFor(SwqEventPipe, tableOfd[ofd].pipeId);"));
assert.ok(waitQueue.includes("return swqEventQueueFor(SwqEventPtyOut, tableOfd[ofd].ptyId);"));
assert.ok(waitQueue.includes("return swqEventQueueFor(SwqEventPtyIn, tableOfd[ofd].ptyId);"));
assert.ok(waitQueue.includes("node == 11L") && waitQueue.includes("return swqEventQueueFor(SwqEventConsole, slot);"));
assert.ok(procMr.includes("阻塞读写在数据未就绪或写侧满时由内核挂起并重试，不向客程序交回 -11；"));
assert.ok(docs.includes("## 阻塞读写契约") && docs.includes("旧的正数 `14` 不再是客程序契约"));

/* clock_nanosleep shares the nanosecond monotonic wait gate, including absolute realtime deadlines. */
assert.ok(user.includes("if (nr == SyscallNo::ClockNanosleep) { return parkClock(caller, a0, a1, a2, a3); }"));
assert.ok(parkMr.includes("deRfun parkClock(long caller, long clockId, long flags, long request, long remain): long;"));
const parkClock = park.slice(park.indexOf("deRfun parkClock("), park.indexOf("deRfun parkConline("));
assert.ok(parkClock.includes("clockId == 0L ? clkRealtime(&origin) : clkMonotonic(&origin)"), "absolute sleep selects the requested clock");
assert.ok(parkClock.includes("long result = parkTimer(caller, request);") && parkClock.includes("return parkTimerDeadline(caller, now + deltaSeconds"), "relative and absolute sleeps use the shared park deadline gate");
assert.ok(parkClock.includes("flags != 0L && flags != 1L") && parkClock.includes("deltaSeconds > (9223372036854775807L - now - deltaNanos)"), "clock flags and deadline overflow are checked");
assert.ok(parkClock.includes("pendingCallsFor(caller + 1L)[caller].address = remain;"), "relative clock sleep retains the remain pointer while parked");
assert.ok(park.includes("deRfun parkTimerRemain(long caller): void") && park.includes("left = call.deadline - now;"), "interrupted sleep computes remaining nanoseconds from its monotonic deadline");
const interruptAt = dispatch.indexOf("parkTimerRemain(core);");
assert.ok(interruptAt >= 0 && dispatch.indexOf("parkForget(core);", interruptAt) > interruptAt && dispatch.indexOf("obr::os::pass(core, -4L);", interruptAt) > interruptAt, "EINTR saves remaining time before discarding the timer gate");

/* Commands: no per-command EAGAIN retry/yield; short-write and EOF loops stay. */
const cleanCommands = ["cat", "head", "tee", "wc"];
for (const name of cleanCommands) {
  const source = read(`ZEROS-PRO/Resource/Bin/${name}.obr`);
  assert.equal(source.includes("obr.proc.yield"), false, `${name}.obr does not link yield for I/O retry`);
  assert.equal(/\byieldOnce\b/.test(source), false, `${name}.obr has no yieldOnce helper`);
  assert.equal(/\b14L\b/.test(source), false, `${name}.obr has no legacy +14 Again alias`);
  assert.equal(/\b-11L\b/.test(source), false, `${name}.obr has no user-visible -11 retry branch`);
}
const cat = read("ZEROS-PRO/Resource/Bin/cat.obr");
assert.ok(cat.includes("long n = obr::stream::readInto(fd, offset, buf, cap);"));
assert.ok(cat.includes("if (n < 0L) {"));
assert.ok(cat.includes("long wrote = obr::stream::writeFrom(obr::stream::StandardOut, opt.outOff, base + done * 8L, chunk);"));
assert.ok(cat.includes("if (wrote < 0L) {"));
assert.ok(cat.includes("opt.outOff = opt.outOff + wrote;") && cat.includes("done = done + wrote;"),
  "cat still advances through short writes");

const tail = read("ZEROS-PRO/Resource/Bin/tail.obr");
const tailReadSome = tail.slice(tail.indexOf("deRfun readSome("), tail.indexOf("deRfun emitBuf("));
assert.equal(tailReadSome.includes("14L"), false, "tail readSome does not treat +14 as Again");
assert.equal(tailReadSome.includes("-11L"), false, "tail readSome does not retry -11 in userland");
assert.ok(tail.includes("import obr.proc.yield;") && tail.includes("obr::yield::once();"),
  "tail keeps yield only for sleep/backoff fallback");

/* Sweep all guest resources for the retired dual Again comparison. */
const legacyAgain = /(?:==\s*14L\s*\|\|[^\n;]*==\s*-11L|==\s*-11L\s*\|\|[^\n;]*==\s*14L)/;
const resourceRoot = path.join(repo, "ZEROS-PRO/Resource");
const stack = [resourceRoot];
while (stack.length > 0) {
  const dir = stack.pop();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) stack.push(full);
    else if (entry.name.endsWith(".obr")) {
      const source = fs.readFileSync(full, "utf8");
      assert.equal(legacyAgain.test(source), false,
        `${path.relative(repo, full)} has no legacy 14/-11 dual Again branch`);
    }
  }
}

console.log("blocking-io-contract: kernel parks -11/+14 internally, wait queues cover blocking objects, cat/head/tee/wc/tail I/O cleaned");
