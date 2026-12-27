/**
 * L38 regression: getconf/sysconf/getrlimit report real runtime capacities
 * instead of hardcoded stale constants; RLIMIT_NOFILE tracks dynamic FD tables;
 * rlimits are per-process and inherited/isolated across fork/spawn.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const getconf = read("ZEROS-PRO/Resource/Bin/getconf.obr");
const syscall = read("ZEROS-PRO/Kernel/Sys/syscall.obr");
const syscallHeader = read("ZEROS-PRO/Kernel/Sys/syscall.mr");
const fd = read("ZEROS-PRO/Kernel/Fs/fd.obr");
const fdHeader = read("ZEROS-PRO/Kernel/Fs/fd.mr");
const procSource = read("ZEROS-PRO/Kernel/Proc/proc.obr");
const procHeader = read("ZEROS-PRO/Kernel/Proc/proc.mr");
const bench = read("ZEROS-PRO/Kernel/Test/bench.obr");
const userSys = read("ZEROS-PRO/Resource/User/obr.sys.obr");
const userSysHeader = read("ZEROS-PRO/Resource/User/obr.sys.mr");
const userSysGate = read("ZEROS-PRO/Resource/User/obr.sys.gate.obr");
const auditConf = read("Compiler/ObrCompiler/lib/obr/audit/conf.obr");
const auditConfHeader = read("Compiler/ObrCompiler/lib/obr/audit/conf.mr");
const buildGuest = read("ZEROS-PRO/Hardware/Nas/Server/build-guest.mjs");
const buildKernel = read("ZEROS-PRO/Hardware/Nas/Server/build-kernel.mjs");

assert.ok(!getconf.includes("*value = 8192L"), "getconf no longer hardcodes ARG_MAX/LINE_MAX/PATH_MAX");
assert.ok(!getconf.includes("*value = 512L"), "getconf no longer hardcodes NAME_MAX");
assert.ok(!getconf.includes("*value = 256L"), "getconf no longer hardcodes OPEN_MAX");
assert.ok(getconf.includes("obr::sys::sysconf(selector)"));
assert.ok(getconf.includes('name == "ARG_MAX"') && getconf.includes("selector = 0L"));
assert.ok(getconf.includes('name == "CLK_TCK"') && getconf.includes("selector = 2L"));
assert.ok(getconf.includes('name == "OPEN_MAX"') && getconf.includes("selector = 4L"));
assert.ok(getconf.includes('name == "PAGESIZE"') && getconf.includes("selector = 30L"));
assert.ok(getconf.includes('name == "_NPROCESSORS_ONLN"') && getconf.includes("selector = 84L"));
assert.ok(getconf.includes('name == "LINE_MAX"') && getconf.includes("selector = 200L"));
assert.ok(getconf.includes('name == "NAME_MAX"') && getconf.includes("selector = 201L"));
assert.ok(getconf.includes('name == "PATH_MAX"') && getconf.includes("selector = 202L"));

assert.ok(syscall.includes("const long SysconfArgMax = 8192L;"));
assert.ok(syscall.includes("const long SysconfLineMax = 8192L;"));
assert.ok(syscall.includes("const long SysconfNameMax = 512L;"));
assert.ok(syscall.includes("const long SysconfPathMax = 8192L;"));
assert.ok(syscall.includes("return MachineVmPageBytes;"));
assert.ok(syscall.includes("return MachineCoreCount;"));
assert.ok(syscall.includes("return fdCapacity(procFdTable(pid));"));
assert.ok(syscall.includes("deRfun limitDefault(long resource, long pid, long* current, long* maximum)"));
assert.ok(syscall.includes("if (resource == 3L)"));
assert.ok(syscall.includes("MachineUserStackStrideBits / 8L"));
assert.ok(syscall.includes("if (resource == 6L)"));
assert.ok(syscall.includes("if (resource == 7L)"));
assert.ok(syscall.includes("if (procUserAccessOk(pid, a1, 16L) == 0L)"));
assert.ok(!syscall.includes("deRfun limitSlots()"), "rlimits are no longer a global static table");
assert.ok(!syscall.includes("deRfun limitTouched()"), "rlimit touched flags are per process");
assert.ok(!syscall.includes("limits[7L * 2L] = 1024L"), "RLIMIT_NOFILE no longer fixed at 1024");
assert.ok(!syscall.includes("return 256L;"), "sysconf OPEN_MAX no longer fixed at 256");
assert.ok(!syscall.includes("if (a0 == 84L) {\n      return 1L;"), "sysconf cpu count no longer fixed at 1");
assert.ok(syscall.includes("deRfun sysconfCapacityCheck(): long"));
assert.ok(syscallHeader.includes("deRfun sysconfCapacityCheck(): long;"));
assert.ok(syscall.includes("procLimitRead(child, 15L, &current, &maximum) != 0L"));
assert.ok(syscall.includes("procLimitWrite(grand, 15L, 5L, 9L)"));
assert.ok(syscall.includes("procWait(child) != grand"));
assert.ok(bench.includes("if (mode == 10L) { return sysconfCapacityCheck(); }"));

assert.ok(fd.includes("deRfun fdCapacity(long table): long"));
assert.ok(fdHeader.includes("deRfun fdCapacity(long table): long;"));
assert.ok(fd.includes("if (cap < 1L) {\n    return FdInitialSlots;\n  }\n  return cap;"));

assert.ok(procHeader.includes("deRfun procLimitRead(long pid, long resource, long* current, long* maximum): long;"));
assert.ok(procHeader.includes("deRfun procLimitWrite(long pid, long resource, long current, long maximum): long;"));
assert.ok(procSource.includes("array[long] rlimits;"));
assert.ok(procSource.includes("long limitMask;"));
assert.ok(procSource.includes("(table[pid - 1L].limitMask / (1L << resource)) % 2L == 0L"));
assert.ok(procSource.includes("table[pid - 1L].limitMask = table[pid - 1L].limitMask | (1L << resource);"));
assert.ok(procSource.includes("deRfun procLimitsCopy(long parent, long child): void"));
assert.ok(procSource.includes("table[index].rlimits = null;"));
assert.ok(procSource.includes("procLimitsCopy(ppid, table[index].pid);"));
assert.ok(procSource.includes("procLimitsCopy(parent, child);"));
assert.ok(procSource.includes("deRfun procLimitRead(long pid, long resource, long* current, long* maximum): long"));
assert.ok(procSource.includes("deRfun procLimitWrite(long pid, long resource, long current, long maximum): long"));
assert.ok(procSource.includes("rlimits = new array[long](ProcLimitWords);"));

assert.ok(userSys.includes("deRfun obr::sys::sysconf(long name): long"));
assert.ok(userSysHeader.includes("deRfun sysconf(long name): long;"));
assert.ok(userSysGate.includes("deRfun obr::sys::sysconf(long name): long"));
assert.ok(userSysGate.includes("deRfun obr::sys::getrlimit(long resource, long address): long"));
assert.ok(userSysGate.includes("deRfun obr::sys::setrlimit(long resource, long address): long"));

assert.ok(auditConf.includes("if (status >= 0L)"), "audit conf accepts any nonnegative runtime value");
assert.ok(!auditConf.includes("1024"), "audit conf no longer whitelists stale 1024");
assert.ok(auditConfHeader.includes("动态 OPEN_MAX"));

/* Build link cache must include header/manifest/impl digests for -c -S objects. */
assert.ok(buildGuest.includes("headerKeys.push({ source: sourceRelative, hashes: headers.hashes, missing: headers.missing });"));
assert.ok(buildGuest.includes("const headerKey = sha256(JSON.stringify(headerKeys));"));
assert.ok(buildGuest.includes("`headers:${headerKey}`"));
assert.ok(buildKernel.includes("const headerKey = sha256(JSON.stringify(tasks.map((task) =>"));
assert.ok(buildKernel.includes("`headers:${headerKey}`"));

console.log("sysconf-capacity: getconf queries kernel sysconf; dynamic OPEN_MAX/fdCapacity; real page/core/stack/name/path/arg/line limits; per-process rlimits inherited/isolated; getrlimit validates user pointer");
