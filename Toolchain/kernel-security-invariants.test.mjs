/**
 * Kernel security invariant regressions for the three probe findings:
 * - Wire path metadata is normalized and authorized before use;
 * - user-core masks come from MachineSpec and reserved cores stay out of
 *   affinity/thread placement and dispatch;
 * - spawn/exec/loader authorize and load the same normalized absolute path.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStore } from "../ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");
const kernel = (rel) => read(`ZerOS-PRO/Kernel/${rel}`);

const root = languageTestWork("kernel-security-nas");
const store = createStore(root);
try {
  fs.writeFileSync(path.join(root, "fixture"), "data");
  assert.equal((await store.call({ op: "stat", path: "/fixture" })).status, 0);
  assert.equal((await store.call({ op: "stat", path: "fixture" })).status, 6, "NAS rejects a relative path to an existing file");
  console.log("kernel-security-invariants: isolated NAS absolute/relative stat boundary passed");
} finally {
  await store.closeAll();
  fs.rmSync(root, { recursive: true, force: true });
}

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
const wireObject = kernel("Sys/kabimetaobject.obr");
const wireAttr = kernel("Sys/kabimetaattr.obr");
assert.match(perm, /deRfun vfsSearchPid\(long node, long pid, long caps\): long \{\s*return vfsPermitSubject\(node, pid, caps, 1L, false\);/u,
  "static ancestor search requires execute permission for the effective subject");
assert.match(fsmeta, /vfsSearchPid\(parent, pid, caps\) != 0L\) \{ return 31L; \}[\s\S]*?procFileDenied\(pid, counted,[^\n]+[\s\S]*?vfsPermitPid\(\*node, pid, caps, want\)[\s\S]*?nasPermitPath\(counted, pid, caps, want\)/u,
  "extended metadata authorization covers static ancestors, process policy, and NAS paths");
assert.match(wireObject, /fmPath\(pid, sq,[^\n]+[\s\S]*?fmGuard\(pid, path, 0L,[^\n]+[\s\S]*?if \(op == 91L\) \{ return fmUpdate/u,
  "extended metadata authorizes the normalized path before mutation");
assert.match(wireAttr, /scope == 2L && !privileged[\s\S]*?fmGuard\(pid, path, write \? 2L : 4L,[^\n]+[\s\S]*?fmFilterList\(out \+ 8L, bytes, privileged\)/u,
  "attributes enforce namespace permissions, read/write intent and visibility filtering");
assert.match(fsmeta, /fmGuard\(pid, path, 4L,[^\n]+[\s\S]*?fmVisible\(pid, change\.path, 4L,/u,
  "both scoped and arbitrary path events are checked for visibility");
const wireFs = kernel("Sys/kabifs.obr");
assert.match(wireFs, /kabiPath\(pid, sq,[^\n]+\)[\s\S]*?fmGuard\(pid, path - 8L, 0L, &node, &overlay\)[\s\S]*?if \(access != 0L[^\n]+return access;[\s\S]*?if \(op == 15L\)/u,
  "Wire stat normalizes the path and checks the shared metadata authorization before reading it");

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
const threads = kernel('Sys/kabithread.obr');
assert.match(threads, /deRfun kabiThread\([\s\S]*?procCoreSchedulable\(core\) != 1L[\s\S]*?procByCore\(core\) != pid[\s\S]*?return 3L;[\s\S]*?branchCreate\(core, pid, tid, sq, buf, op == 38L\)/u,
  'fork and thread creation reject reserved or unowned caller cores before allocating a child');
assert.match(proc, /deRfun procBranchPublish\([\s\S]*?procCoreSchedulable\(core\) != 1L[\s\S]*?threadAffinity\(running\)[\s\S]*?item.cpuMask = mask;[\s\S]*?procQueueThread\(tid\)/u,
  'publication validates the target core and inherits the allowed CPU mask');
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
assert.match(dispatch, /procCoreSchedulable\(c\) == 1L && c != core[^\n]*[\s\S]*?dispatchScheduleCore\(c\)/u, "the runnable migration target must be a different schedulable core");
assert.match(dispatch, /procCoreSchedulable\(core\) == 1L\) \{ dispatchWire\(core\);/u, "dispatch loop consumes only schedulable cores");
assert.ok(park.includes("long remaining = procCoreOwnerMask(0L, 0L) & MachineUserCoreMask;"), "park loops use generated mask");

const spawn = kernel("Exec/spawn.obr");
const loader = kernel("Exec/loader.obr");
assert.match(spawn, /vfsNormalizeUser\(procCwd\(pid\),[^\n]+, dest\)[\s\S]*?vfsGuardPath\(dest,[^\n]+, 1L, /u,
  "spawn and exec authorize the path after resolving it against the current directory");
assert.match(spawn, /spawnAuthorizePath\(pid, input\.path, input\.pathBytes, launchPath, &node\)[\s\S]*?if \(allowed != 0L\)[\s\S]*?procImagePrepare\(launchPath,[^\n]+[\s\S]*?spawnWireInstall\([^\n]+launchPath, image\)[\s\S]*?execLaunchPrepared\([^\n]+image, launchPath\)/u,
  "spawn and exec prepare and install the same authorized path");
assert.match(spawn, /deRfun spawnInstall\([^]*?spawnLoad\(parent, core, node, launchPath, &size\)/u,
  'spawn passes the normalized path and the authorized node to the loader');
assert.match(spawn, /deRfun spawnLoad\(long pid, long core, long node, long path, long\* size\)[^]*?if \(!procSupervised\(pid\)\) \{ return node >= 0L \? loaderInstallTrusted\(core, path, size\) : loaderInstall\(core, path, size\); \}/u,
  'ordinary and privileged installs both use the same normalized path');
assert.match(spawn, /deRfun spawnLoad\([^]*?loaderOpen\(path, &handle\)[^]*?managedReadImage\(pid, path, handle, size\)[^]*?obr::nas::close\(handle\)/u,
  'a managed install checks the authorized path against the actual open description');
assert.equal(spawn.includes("vfsLookupUser("), false, "spawn no longer uses absolute-only lookup");
assert.ok(loader.includes("if (first != 47L) {\n    return -22L;\n  }"), "loader rejects non-absolute counted paths");
console.log("kernel-security-invariants: Wire metadata guard, generated user-core mask, reserved-core rejection and spawn/exec path authorization passed");
