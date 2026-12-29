/**
 * Syscall hot-path regression: keep the ABI and the centralized security policy
 * while removing avoidable work from every guest syscall / service call.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const syscall = read("ZerOS-PRO/Kernel/Sys/syscall.obr");
const dispatch = read("ZerOS-PRO/Kernel/Sys/dispatch.obr");
const guestsvc = read("ZerOS-PRO/Kernel/Exec/guestsvc.obr");
const user = read("ZerOS-PRO/Kernel/Sys/user.obr");
const procLib = read("Compiler/ObrCompiler/lib/obr/proc/proc.obr");
const userSys = read("ZerOS-PRO/Resource/User/obr.sys.obr");
const userSysGate = read("ZerOS-PRO/Resource/User/obr.sys.gate.obr");
const userSysPie = read("ZerOS-PRO/Resource/User/Pie/obr.sys.obr");
const userLib = read("ZerOS-PRO/Resource/Bin/lib/userlib.obr");

/* Low-number syscalls skip policy classification but still pass through syscallPolicyError. */
assert.ok(syscall.includes("if (nr < SyscallNo::BenchGate) {\n    return 0L;\n  }"), "policy fast-rejects public syscall numbers");
assert.ok(syscall.includes("long policyError = syscallPolicyError(nr, procCurrentPid());"), "central policy remains at dispatch entry");

/* Hot public syscalls are ahead of fdTable and the fd syscalls are ahead of the cold tail. */
const fdAt = syscall.indexOf("long fdTable = procFdTable(procCurrentPid());");
assert.ok(fdAt > 0, "fd table lookup still exists once");
for (const hot of ["Yield", "Getuid", "Geteuid", "Getgid", "Getegid", "ClockGettime", "Stat || nr == SyscallNo::Lstat", "Access", "Getcwd", "Chdir"]) {
  const needle = hot.includes("||") ? `if (nr == SyscallNo::${hot}) {` : `if (nr == SyscallNo::${hot}) {`;
  const at = syscall.indexOf(needle);
  assert.ok(at > 0 && at < fdAt, `${hot} is dispatched before fd table lookup`);
}
const readAt = syscall.indexOf("if (nr == SyscallNo::Read) {");
const writeAt = syscall.indexOf("if (nr == SyscallNo::Write) {");
const openAt = syscall.indexOf("if (nr == SyscallNo::Open) {");
const closeAt = syscall.indexOf("if (nr == SyscallNo::Close) {");
const fstatAt = syscall.indexOf("if (nr == SyscallNo::Fstat) {");
const ioctlAt = syscall.indexOf("if (nr == SyscallNo::Ioctl) {");
const nanosleepAt = syscall.indexOf("if (nr == SyscallNo::Nanosleep) {");
assert.ok(fdAt < readAt && readAt < writeAt && writeAt < openAt && openAt < closeAt && closeAt < fstatAt && fstatAt < ioctlAt && ioctlAt < nanosleepAt,
  "fd syscalls (Read/Write/Open/Close/Fstat/Ioctl) are grouped before cold syscalls");

/* Guest services: heap/IO/stat/list fast path avoids scanning all special services. */
assert.ok(dispatch.includes("deRfun dispatchGuestDone(long core, long pid, long service, long result): long"));
assert.ok(dispatch.includes("long syncResult = userSyscallWithNr(core, nr);"), "service 16 uses preloaded syscall number");
const guestFastAt = dispatch.indexOf("if (service == 2L || service == 3L || service == 5L || service == 6L");
const spawnAt = dispatch.indexOf("if (service == 17L) {");
assert.ok(guestFastAt > 0 && guestFastAt < spawnAt, "frequent guest services route before spawn/cold services");
assert.ok(guestsvc.indexOf("if (service == 2L) {") < guestsvc.indexOf("if (service == 4L) {"));
assert.ok(guestsvc.indexOf("if (service == 78L) {") < guestsvc.indexOf("if (service == 4L) {"), "direct readInto/writeFrom precede cold list/stat branches");

/* Syscall entry loads the frame once and hands values straight to syscallDispatch. */
assert.ok(user.includes("deRfun userSyscallWithNr(long caller, long nr): long {"));
assert.ok(user.includes("long result = syscallDispatch(nr, a0, a1, a2, a3, a4, a5);"), "loaded arguments go straight to dispatcher");
assert.ok(user.includes("memory::store64(result, home);\n  memory::store64(result < 0L ? -result : 0L, home + 1152L);"), "reply/errno written without rereading frame");
assert.ok(user.includes("deRfun userSyscall(long caller): long {"), "legacy wrapper remains for service 28 and tests");

/* User-side frame writers stop clearing unused TrapFrame words and re-read the
   current core's window origin after task migration. */
const liveHome = "deRfun obr::sys::home(): long {\n  return query(1L, 8L, obr::os::core());\n}";
assert.ok(userSys.includes(liveHome) && !userSys.includes("static var[long] cached"), "obr.sys.home rereads the live window origin");
assert.ok(!userSys.includes("memory::store64(0L, h + 64L);") && !userSys.includes("while (off <= 1472L)"), "invoke no longer clears all 256 B");
assert.ok(userSysGate.includes(liveHome) && userSysPie.includes(liveHome), "all syscall frame variants reread live home");
assert.ok(!userSysGate.includes("static var[long] cached") && !userSysPie.includes("static var[long] cached"), "no syscall variant caches a migrated window");
assert.ok(!userLib.includes("while (off <= 1472L)"), "userlib raw invoke no longer loops over the frame");
assert.ok(procLib.includes("long value = query(1L, 8L, obr::os::core());") && !procLib.includes("static var[long] cached"), "obr.proc.home rereads window origin after migration");
assert.ok(!procLib.includes("while (offset <= 1472L)") && !procLib.includes("while (word <= 1472L)"), "proc seek/access/statAt stop clearing all frame words");

/* Signal dispatch is a no-op unless an old user handler was installed, and skips bit scan on empty pending. */
assert.ok(userSys.includes("|| obr::sys::sigHandledState(0L, 0L) != 1L)"), "sigdispatch skips sigpending when no user handler exists");
assert.ok(userSys.includes("long pending = obr::sys::sigpending();\n    if (pending == 0L) {\n      break;\n    }"), "sigdispatch exits immediately on empty pending mask");

/* Existing syscall APIs keep their exact frame contracts. */
for (const op of ["Read", "Write", "Open", "Openat", "Close"]) {
  assert.ok(syscall.includes(`if (nr == SyscallNo::${op}) {`), `syscall ${op} remains implemented`);
}
assert.ok(syscall.includes("return fdReadUser(fdTable, a0, a1, a2);"));
assert.ok(syscall.includes("long wrote = fdWriteUser(fdTable, a0, a1, a2);"));
assert.ok(procLib.includes("memory::store64(13L, home);"), "seek keeps syscall 13 frame marker");

console.log("syscall-performance: hot dispatch order, single frame load, live migrated home, slim frame writers, gated signal poll");
