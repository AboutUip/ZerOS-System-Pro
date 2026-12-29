/**
 * L40 guard: one 8192-byte path ceiling across TS NAS config/server, kernel
 * syscalls/VFS/guest services/spawn/loader, guest proc library, obr path.norm
 * and shell path work buffers; name components share the 512-byte ceiling.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";

const here = nodePath.dirname(fileURLToPath(import.meta.url));
const repo = nodePath.resolve(here, "..");
const read = (rel) => fs.readFileSync(nodePath.join(repo, rel), "utf8");

const nasConfig = read("ZEROS-PRO/Hardware/Nas/Config/NasConfig.ts");
const nasFrame = read("ZEROS-PRO/Hardware/Nas/Server/nas-frame.mjs");
const nasFs = read("ZEROS-PRO/Hardware/Nas/Server/nas-fs.mjs");
const nas = read("Compiler/ObrCompiler/lib/obr/sys/nas.obr");
const vfsMr = read("ZEROS-PRO/Kernel/Fs/vfs.mr");
const vfsPath = read("ZEROS-PRO/Kernel/Fs/vfs/Path.obr");
const node = read("ZEROS-PRO/Kernel/Fs/vfs/Node.obr");
const guestDir = read("ZEROS-PRO/Kernel/Fs/vfs/GuestDir.obr");
const spawn = read("ZEROS-PRO/Kernel/Exec/spawn.obr");
const guestsvc = read("ZEROS-PRO/Kernel/Exec/guestsvc.obr");
const loader = read("ZEROS-PRO/Kernel/Exec/loader.obr");
const syscall = read("ZEROS-PRO/Kernel/Sys/syscall.obr");
const proc = read("ZEROS-PRO/Kernel/Proc/proc.obr");
const procLib = read("Compiler/ObrCompiler/lib/obr/proc/proc.obr");
const pathLib = read("Compiler/ObrCompiler/lib/obr/fs/path.obr");
const pathMr = read("Compiler/ObrCompiler/lib/obr/fs/path.mr");
const cwdLib = read("Compiler/ObrCompiler/lib/obr/env/cwd.obr");
const abiObr = read("Compiler/ObrCompiler/lib/obr/abi/core.obr");
const span = read("ZEROS-PRO/Resource/App/sh/Layout/span.obr");
const work = read("ZEROS-PRO/Resource/App/sh/Layout/work.obr");
const sh = read("ZEROS-PRO/Resource/App/sh/sh.obr");
const cd = read("ZEROS-PRO/Resource/App/sh/Cd/cd.obr");
const run = read("ZEROS-PRO/Resource/App/sh/Run/run.obr");
const expand = read("ZEROS-PRO/Resource/App/sh/Expand/expand.obr");
const prompt = read("ZEROS-PRO/Resource/App/sh/Draw/prompt.obr");
const nasE2E = read("ZEROS-PRO/Hardware/Nas/Test/NasRuntimeE2E.test.mjs");
const nasFrameTest = read("ZEROS-PRO/Hardware/Nas/Test/NasFrame.test.mjs");

assert.ok(nasConfig.includes("PathMax: 8192,"), "TS NAS config path ceiling is 8192");
assert.ok(nasFrame.includes("const PathMax = 8192;"), "NAS frame parser path ceiling is 8192");
assert.ok(nasFrame.includes("count > PathMax"), "NAS frame enforces configured PathMax");
assert.ok(nasFs.includes("const PathMax = 8192;"), "NAS filesystem path ceiling is 8192");
assert.ok(nas.includes("const long NasPathMax = 8192L;"), "guest NAS library shares 8192 path ceiling");
assert.ok(!nas.includes("> 32768L"), "NAS guest library removed 32768 path checks");
assert.ok(nas.includes("nasSavedPath() + NasPathMax * 8L"), "NAS saved path reserve follows unified ceiling");

assert.ok(vfsMr.includes("const long VfsPathMax = 8192L;"), "kernel VFS publishes VfsPathMax=8192");
assert.ok(vfsMr.includes("const long VfsNameMax = 512L;"), "kernel VFS publishes VfsNameMax=512");
assert.ok(vfsPath.includes("while (count < VfsPathMax"), "vfsHashUser scans full unified path length");
assert.ok(vfsPath.includes("while (index < VfsPathMax)"), "vfsBinNode and resolve scans are bounded by VfsPathMax");
assert.ok(node.includes("if (nameLen > VfsNameMax)") && !node.includes("nameLen > 64L"), "VFS component names follow 512-byte ceiling");
assert.ok(node.includes("if (count > VfsNameMax)"), "vfsPackName stores up to NAME_MAX=512");
assert.ok(guestDir.includes("if (len < 1L || len > VfsPathMax)"), "guestPath accepts 8192-byte paths");
assert.ok(guestDir.includes("if (n < 1L || n > VfsPathMax)"), "guestNas absolute path accepts 8192 bytes");
assert.ok(guestDir.includes("pathLen > VfsPathMax"), "guest directory cache keys use unified path ceiling");
assert.ok(guestDir.includes("len > VfsNameMax"), "guest directory names keep 512-byte component ceiling");
assert.ok(spawn.includes("length > VfsPathMax"), "spawn accepts 8192-byte counted paths");
assert.ok(guestsvc.includes("if (len < 1L || len > VfsPathMax)"), "guestOpen accepts 8192-byte paths");
assert.ok(guestsvc.includes("obr::text::encode(home + 131072L, VfsPathMax, cwd)"), "guestCwd returns up to 8192-byte cwd");
assert.ok(loader.includes("const long LoaderCacheMetaBits = MachineLoaderCacheMetaBits;") && loader.includes("const long LoaderCacheHeaderBits = MachineLoaderCacheHeaderBits;"), "loader cache metadata derives from generated path ceiling");
assert.match(read("ZEROS-PRO/Hardware/Machine/MachineLayout.generated.ts"), /LoaderCacheMetaBits = 66048;/);
assert.match(read("ZEROS-PRO/Hardware/Machine/MachineLayout.generated.ts"), /LoaderCachePathOctets = 8192;/);
assert.ok(loader.includes("len > VfsPathMax"), "loader cache path key uses unified ceiling");
assert.ok(loader.includes("(long)count > VfsPathMax"), "loaderReadString uses unified ceiling");
assert.ok(proc.includes("max > 8192L"), "procUserCStringOk accepts 8192-byte C strings");
assert.ok(proc.includes("at >= limit"), "procUserCStringOk stops at mapped window edge without requiring whole max span");
assert.ok(syscall.includes("const long SysconfPathMax = 8192L;"), "sysconf PATH_MAX remains 8192");
assert.ok(!syscall.includes("procUserCStringOk(pid, a0, 256L)") && !syscall.includes("procUserCStringOk(pid, a1, 256L)"), "syscalls no longer cap paths at 256 bytes");
assert.ok(syscall.includes("procUserCStringOk(pid, a0, SysconfPathMax)"), "syscall path validation uses unified path ceiling");
assert.ok(syscall.includes("if (nr == SyscallNo::Chdir)") && /Chdir\)[\s\S]{0,160}procUserCStringOk/.test(syscall), "chdir validates C-string within unified path ceiling");
assert.ok(procLib.includes("count < 1L || count > 8192L"), "proc chdir accepts 8192-byte counted path");
assert.ok(pathLib.includes("const long NormPathMax = 8192L;"), "obr path.norm uses 8192 path ceiling");
assert.ok(!pathLib.includes("> 512L"), "obr path.norm no longer rejects at 512");
assert.ok(pathMr.includes("8192"), "path.mr documents unified path ceiling");
assert.ok(cwdLib.includes("obr::abi::cwd") && abiObr.includes("const long AbiPathMax = 8192L;")
  && abiObr.includes("obr::os::svc(29L)"), "obr cwd reads up to unified 8192-byte path ceiling through ABI");

assert.ok(span.includes("return work + 131072L;") && span.includes("return work + 196608L;") && span.includes("return work + 262144L;") && span.includes("return work + 327680L;") && span.includes("deRfun joinAt"), "shell dest/scratch/paint/join buffers are 8192 bytes");
assert.ok(work.includes("return work + 65536L;"), "shell cwd buffer is 8192 bytes");
assert.ok(sh.includes("obr::proc::alloc(home, 458752L)") && sh.includes("seenCwd <= 8192L"), "shell allocates expanded work block and accepts long cwd");
assert.ok(cd.includes("return work + 393216L;") && cd.includes("count > 8192L") && cd.includes("out + 1L + size > 8192L"), "cd old-cwd and fold limits follow 8192");
assert.ok(cd.includes("joinAt(work)"), "cd joins CDPATH into expanded join buffer");
assert.ok(run.includes("joinAt(work)") && run.includes("joined + nameLen <= 8192L"), "shell resolve uses expanded join buffer");
assert.ok(expand.includes("total > 8192L") && expand.includes("cwdLen > 8192L"), "expand path builder follows 8192 ceiling");
assert.ok(prompt.includes("len <= 8192L"), "prompt accepts long cwd");
assert.ok(nasFrameTest.includes("writeUInt16LE(8192") && nasFrameTest.includes("writeUInt16LE(8193"), "NAS frame tests boundary at 8192/8193");
assert.ok(nasE2E.includes('"a".repeat(8191)'), "NAS runtime E2E exercises max length 8192 path");

console.log("path-limit-consistency: TS/NAS/kernel/VFS/loader/spawn/syscalls/proc/path.norm/shell all share 8192-byte path and 512-byte name ceilings");
