/**
 * Kernel security invariant regressions for the three probe findings:
 * - service 102 metadata reads and legacy stat paths share vfsGuardPath;
 * - user-core masks come from MachineSpec and reserved cores stay out of
 *   affinity/thread placement and dispatch;
 * - spawn/exec/loader authorize and load the same normalized absolute path.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");
const kernel = (rel) => read(`ZerOS-PRO/Kernel/${rel}`);

const machineSpec = JSON.parse(read("ZerOS-PRO/Hardware/Machine/MachineSpec.json"));
const machineMr = kernel("Mm/machine.mr");
const expectedMask = machineSpec.userCores.reduce((mask, core) => mask + 2 ** core, 0);
assert.match(machineMr, new RegExp(`const long MachineUserCoreMask = ${String(expectedMask)}L;`), "generated user core mask");

const perm = kernel("Fs/vfs/Perm.obr");
const vfsMr = kernel("Fs/vfs.mr");
assert.ok(vfsMr.includes("deRfun vfsGuardPath(long counted, long pathByte, long pid, long caps, long want,"), "vfs.mr declares guard");
assert.ok(perm.includes("deRfun vfsGuardPath("), "Perm.obr implements guard");
assert.ok(perm.includes("if (vfsPermitPid(node, pid, caps, want) != 0L) { return -13L; }"), "guard checks static VFS node");
assert.ok(perm.includes("long nas = nasPermitPath(counted, pid, caps, want);"), "guard checks NAS path");
assert.ok(perm.includes("if (vfsOk == 0L && nasOk == 0L) { return -2L; }"), "guard distinguishes missing path");

const fsmeta = kernel("Sys/fsmeta.obr");
for (const fn of ["fmStatx", "fmGetContext", "fmGetXattr", "fmListXattr"]) {
  const start = fsmeta.indexOf(`deRfun ${fn}(`);
  assert.ok(start >= 0, `fsmeta has ${fn}`);
  const next = fsmeta.indexOf("\ndeRfun ", start + 1);
  const body = fsmeta.slice(start, next < 0 ? fsmeta.length : next);
  assert.ok(body.includes("vfsGuardPath("), `${fn} authorizes through shared path guard`);
  assert.ok(body.includes("FmWantRead"), `${fn} uses named read intent`);
}
for (const fn of ["fmSetXattr", "fmRemoveXattr", "fmSetContext"]) {
  const start = fsmeta.indexOf(`deRfun ${fn}(`);
  assert.ok(start >= 0, `fsmeta has ${fn}`);
  const next = fsmeta.indexOf("\ndeRfun ", start + 1);
  const body = fsmeta.slice(start, next < 0 ? fsmeta.length : next);
  assert.ok(body.includes("vfsGuardPath("), `${fn} authorizes through shared path guard`);
  assert.ok(body.includes("FmWantWrite"), `${fn} uses named write intent`);
}
assert.ok(fsmeta.includes("fmXattrTrusted(name) == 1L && fmHasCap(caps, SecurityCap) != 1L"), "trusted xattr read/write requires capability");
assert.ok(fsmeta.includes("fmFilterTrusted(data, got, caps)"), "listxattr filters trusted names without capability");
assert.ok(fsmeta.includes("if (op == 11L) {") && fsmeta.includes("vfsGuardPath(home + 16384L, pathByte, pid, caps, FmWantRead"), "watch path is authorized");
assert.ok(fsmeta.includes("FmWantWrite"), "write operations use named write intent");
const guestStat = kernel("Fs/vfs/GuestStat.obr");
assert.ok(guestStat.includes("vfsGuardPath(home + 16384L, path, pid, caps, 4L, &isNas, &node)"), "legacy stat service uses guard");

const proc = kernel("Proc/proc.obr");
const procMr = kernel("Proc/proc.mr");
assert.ok(procMr.includes("deRfun procCoreSchedulable(long core): long;"), "proc.mr declares schedulable core helper");
assert.ok(proc.includes("return (MachineUserCoreMask / (1L << core)) % 2L;"), "schedulable core bit uses generated mask");
assert.ok(proc.includes("return onlineMask & MachineUserCoreMask;"), "online user cores use generated mask");
assert.ok(!proc.includes("long all = (1L << MachineCoreCount) - 2L;"), "old 0xFFFE mask retired");
const maskStart = proc.indexOf("deRfun threadMaskValid(");
const maskEnd = proc.indexOf("\ndeRfun ", maskStart + 1);
const maskBody = proc.slice(maskStart, maskEnd);
assert.ok(maskBody.includes("procCoreSchedulable(core) != 1L"), "affinity masks reject reserved/offline cores");
assert.ok(proc.includes("|| procCoreSchedulable(core) != 1L) {\n    return -22L;"), "threadMigrate rejects reserved cores");

assert.ok(proc.includes("if (procCoreSchedulable(holdCore) != 1L || cpuOnline(holdCore) != 1L) {\n        return -19L;\n      }"), "threadSetState requeue rejects reserved cores");
assert.ok(proc.includes("deRfun procForkUser(long parent, long childCore): long {\n  if (parent < 1L || parent > procCapacity() || procCoreSchedulable(childCore) != 1L) {"), "fork rejects reserved child cores");
assert.ok(proc.includes("if (pid < 1L || pid > procCapacity() || procCoreSchedulable(callerCore) != 1L) {\n    return -22L;\n  }"), "clone rejects reserved caller cores");
assert.ok(proc.includes("if (pid < 1L || procCoreSchedulable(core) != 1L) { return 0L; }"), "block migration rejects reserved cores");

const affinity = kernel("Test/affinity.obr");
const bench = kernel("Test/bench.obr");
assert.ok(affinity.includes("long online = cpuOnlineMask() & MachineUserCoreMask;"), "affinity self-test uses generated user core mask");
assert.ok(affinity.includes("invalidReserved"), "affinity self-test probes reserved core masks");
assert.ok(affinity.includes("cpuOnlineMask() == onlineSaved"), "affinity offline test restores the saved online mask");
assert.ok(bench.includes("deRfun benchCoreUsable(long core): long {"), "bench core helper filters reserved cores");
assert.ok(bench.includes("deRfun benchOtherCore(long exclude, long reverse): long {"), "bench chooses alternate schedulable cores");
assert.equal(bench.includes("from == MachineCoreCount - 1L ? 1L"), false, "bench never migrates to reserved core 1");

const dispatch = kernel("Sys/dispatch.obr");
const park = kernel("Sched/park.obr");
for (const [name, source] of [["dispatch", dispatch], ["park", park], ["proc", proc]]) {
  assert.equal(source.includes("0xFFF8L"), false, `${name} has no hardcoded user core mask`);
  assert.equal(source.includes("0xFFFE"), false, `${name} has no reserved-core default mask`);
  assert.equal(source.includes("caller < 3L"), false, `${name} has no hardcoded user-core lower bound`);
}
assert.ok(dispatch.includes("if (procCoreSchedulable(core) != 1L) {\n    return 0L;\n  }"), "dispatchScheduleCore rejects reserved cores");
assert.ok(dispatch.includes("if (procCoreSchedulable(target) != 1L || target == core)"), "active migration rejects reserved target");
assert.ok(dispatch.includes("else if (procCoreSchedulable(core) == 1L) {"), "dispatch loop consumes only schedulable cores");
assert.ok(park.includes("long remaining = procCoreOwnerMask(0L, 0L) & MachineUserCoreMask;"), "park loops use generated mask");

const spawn = kernel("Exec/spawn.obr");
const loader = kernel("Exec/loader.obr");
const syscall = kernel("Sys/syscall.obr");
assert.ok(spawn.includes("vfsNormalizeUser(procCwd(parent), VfsScratchPathBits / 8L, VfsScratchPath2Bits)"), "spawn canonicalizes counted path against cwd");
assert.ok(spawn.includes("vfsGuardPath(launchPath, launchByte, parent, caps, 1L, &isNas, &node)"), "spawn authorizes normalized path");
assert.ok(spawn.includes("loaderInstall(core, launchPath, &size)"), "spawn loads same normalized path");
assert.equal(spawn.includes("vfsLookupUser("), false, "spawn no longer uses absolute-only lookup");
assert.equal(spawn.includes("loadOctet(pathAt + 64L) == 47L"), false, "spawn no longer conditionally checks NAS permission");
assert.ok(loader.includes("if (first != 47L) {\n    return -22L;\n  }"), "loader rejects non-absolute counted paths");
assert.ok(syscall.includes("vfsNormalizeUser(procCwd(pid), pathByte, SyscallNasPathBits)"), "exec normalizes path once");
assert.ok(syscall.includes("vfsGuardPath(SyscallNasPathBits, normalizedByte, pid, caps, 1L, &isNas, &node)"), "exec authorizes normalized path");
assert.ok(syscall.includes("loaderReadPath(SyscallNasPathBits, &imageSize, &imageBase)"), "exec loads the normalized checked path");
assert.ok(syscall.includes("if (procCoreSchedulable(callerCore) != 1L) { return -22L; }"), "exec rejects reserved caller cores");
assert.ok(syscall.includes("long newProgramToken = syscallProgramToken(SyscallNasPathBits + 64L, normalized);"), "exec token uses canonical normalized path");
assert.ok(syscall.includes("vfsGuardPath(SyscallNasPathBits, pathByte, pid, caps, 4L, &isNas, &node)"), "stat syscall uses path guard");
const nasFs = read("ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs");
assert.ok(nasFs.includes('if (!guestPath.startsWith("/")) {\n    return { status: StatusBadName };\n  }'), "NAS boundary rejects relative guest paths");

console.log("kernel-security-invariants: fsmeta path guard, generated user-core mask, dispatch/park/affinity reserved-core rejection, spawn/exec/loader normalized path authorization ok");
