/**
 * D2 wave2 slice regression: signals, kill targets/permissions/process groups,
 * blocking wait/timed-wait EINTR delivery, stop/continue job control,
 * setpgid/getsid/tcsetpgrp validation, sync+async blocking read unification,
 * and terminal session identity cleanup.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/g, "\n");
const kernel = (rel) => read(`ZEROS-PRO/Kernel/${rel}`);

const syscall = kernel("Sys/syscall.obr");
const syscallMr = kernel("Sys/syscall.mr");
const dispatch = kernel("Sys/dispatch.obr");
const terminals = kernel("Proc/terminals.obr");

/* Signal default/ignore/handler API protections. */
assert.ok(syscall.includes("import terminals;"));
assert.ok(syscall.includes("deRfun syscallKill(long sender, long target, long sig): long"));
assert.ok(syscall.includes("deRfun syscallKillAudit(long sender, long target, long sig): long"));
assert.ok(syscall.includes("deRfun syscallKillPermitted(long sender, long target): long"));
assert.ok(syscall.includes("if (pid == 1L) {"));
assert.ok(syscall.includes("if (target == 0L) {"));
assert.ok(syscall.includes("} else if (target == -1L) {"));
assert.ok(syscall.includes("long group = 0L - target;"));
assert.ok(syscall.includes("if (sig < 0L || sig > 62L) {\n    return -22L;\n  }"));
assert.ok(syscall.includes("(sig == 19L || sig == 20L) && terminalIsShell(pid)"));
assert.ok(syscall.includes("/* SIGKILL/SIGSTOP 不能被捕获或忽略。 */"));
assert.ok(syscall.includes("if ((a0 == 9L || a0 == 19L) && a1 != 0L) {\n      return -22L;\n    }"));
assert.ok(syscall.includes("long hard = (1L << 9L) | (1L << 19L);"));
assert.ok(syscall.includes("long mask = a1 - (a1 & hard);"));
assert.ok(syscall.includes("if (a0 == 9L || a0 == 19L) {\n      return -1L;\n    }"));
assert.ok(syscall.includes("return syscallKillAudit(procCurrentPid(), a0, a1);"));
assert.ok(syscall.includes("deRfun syscallRunFrame(long home): long"));

/* Process group / session / controlling tty validation. */
for (const fn of [
  "syscallSetpgid", "syscallGetpgid", "syscallSetsid",
  "syscallGetsid", "syscallTcsetpgrp", "syscallTcgetpgrp",
]) {
  assert.ok(syscall.includes(`deRfun ${fn}(`), `${fn} exists`);
}
assert.ok(syscall.includes("if (procSid(pid) == pid) {\n    return -1L;\n  }"));
assert.ok(syscall.includes("if (pid != caller && procPpid(pid) != caller) {\n    return -1L;\n  }"));
assert.ok(syscall.includes("if (procCtty(caller) != node) {\n    return -25L;\n  }"));
assert.ok(syscall.includes("if (syscallGroupExists(pgid, procSid(caller)) == 0L) {\n    return -1L;\n  }"));
assert.ok(syscall.includes("if (procPgid(caller) == caller) {\n    return -1L;\n  }"));
assert.ok(syscall.includes("if (procCtty(caller) >= 0L) {\n    procSetCtty(caller, -1L);\n  }"));
assert.ok(syscallMr.includes("deRfun syscallRunFrame(long home): long;"));
assert.ok(syscallMr.includes("deRfun syscallKill(long sender, long target, long sig): long;"));
assert.ok(syscallMr.includes("deRfun syscallKillAudit(long sender, long target, long sig): long;"));

/* Dispatch: unified kill entry, async/sync wait pumping, stop/continue, EINTR. */
assert.ok(dispatch.includes("import syscall;"));
assert.ok(dispatch.includes("class DispatchCoreState"));
assert.ok(dispatch.includes("deRfun dispatchSyncPoll(): long"));
assert.ok(dispatch.includes("deRfun dispatchSignalPump(): long"));
assert.ok(dispatch.includes("deRfun dispatchJobStop(long core, long pid, long sig): long"));
assert.ok(dispatch.includes("deRfun dispatchJobContinue(long core, long pid): long"));
assert.ok(dispatch.includes("deRfun dispatchTerminate(long core, long pid, long delivered): long"));
assert.ok(dispatch.includes("deRfun dispatchPendingHandled(long pid, long blockedMask, long pending): long"));
assert.ok(dispatch.includes("if (nr == SyscallNo::Kill) {\n      long killResult = syscallRunFrame(home);\n      return dispatchAfterSyscall(core, pid, killResult);\n    }"));
assert.ok(dispatch.includes("if (syncResult == -11L && (nr == 9L || nr == 10L)) {"));
assert.ok(dispatch.includes("return syscallKillAudit(pid, memory::load64(home + 128L), memory::load64(home + 192L));"));
assert.ok(dispatch.includes("if (state.syncKind != 0L) {"));
assert.ok(dispatch.includes("long result = syscallDispatch(state.syncKind, state.syncFd, state.syncAddr, state.syncCount, 0L, 0L, 0L);"));
assert.ok(dispatch.includes("state.syncKind = 0L;\n            state.parked = 0L;\n            parkTimerRemain(core);\n            parkForget(core);\n            obr::os::pass(core, -4L);\n            obr::os::schedule(core);"));
assert.ok(dispatch.includes("dispatchApplyPendingStop(core, procByCore(core));"));
assert.ok(dispatch.includes("dispatchCoreStates()[core].pendingStopSig = delivered;"));
assert.ok(dispatch.includes("procSignal(pid, delivered);"));
assert.ok(dispatch.includes("if (delivered == 18L) {"));
assert.ok(dispatch.includes("if (delivered == 19L || delivered == 20L || delivered == 21L || delivered == 22L) {"));
assert.ok(dispatch.includes("long syncActed = dispatchSyncPoll();\n    long signalActed = dispatchSignalPump();\n    if (syncActed != 0L || signalActed != 0L) { io = 1L; }\n    dispatchNoteBatch(batch);\n    parkPump(0L, io);"));
assert.ok(dispatch.includes("procUnbound(core);\n  parkForget(core);\n  terminalExit(pid);\n  return UserExited;"));

/* Terminal session identity and route cleanup. */
assert.ok(terminals.includes("terminalRouteSet(pid, 0L);"));
assert.ok(terminals.includes("procSetUidForced(pid, uid, gid)"));
assert.ok(terminals.includes("procSetCtty(pid, 11L);\n  procSetSid(pid);\n  long registered = sessionTerminal(pid, uid, 11L, pid);"));
assert.ok(!terminals.includes("/bin/login") && !terminals.includes("terminalBoot"), "terminal primitive contains no hardcoded login service");
assert.ok(!terminals.includes("procSetPgid(pid, pid);\n  long registered = sessionTerminal"));

console.log("d2-jobs-signals: kill groups/permissions, default/ignore/handler masks, signal pump EINTR on wait/timer/sync+async pipe, stop/continue, setpgid/setsid/tcsetpgrp validation, terminal session identity cleanup");
