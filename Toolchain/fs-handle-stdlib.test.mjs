/**
 * ZCP3 regressions for the public file descriptor/handle layer.
 * - handle.{mr,obr} stay home-free and delegate all syscall/window work to abi/core.
 * - pipe/dup/dup2/dup3/fstat/fchmod/fchown propagate canonical negative statuses.
 * - current ZKABI2 service frames and reply decoding for implemented operations.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");

const { work, compile: compileZbin, execute } = await stdlibTest("fs-handle-stdlib");

const read = (file) => fs.readFileSync(path.isAbsolute(file) ? file : path.join(repo, file), "utf8").replace(/\r\n/gu, "\n");
const codeOnly = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, "");

try {
  /* Static contract: handle is public/home-free; all ABI work stays in core. */
  const handleMr = read(path.join(lib, "fs/handle.mr"));
  const handleObr = read(path.join(lib, "fs/handle.obr"));
  const handleManifest = read(path.join(lib, "fs/handle.manifest"));
  for (const [name, text] of [["handle.mr", handleMr], ["handle.obr", handleObr]]) {
    const source = codeOnly(text);
    assert.equal(/\bhome\b/u.test(source), false, `${name} is home-free`);
    assert.equal(/\bmemory\b/u.test(source), false, `${name} does not touch window memory`);
    assert.equal(source.includes("obr::proc::"), false, `${name} does not call raw proc APIs`);
    assert.equal(source.includes("obr.sys.print"), false, `${name} does not import old print APIs`);
    assert.equal(/\benum\s+Status\b/u.test(source), false, `${name} reuses obr.sys.status`);
  }
  assert.equal(/\babiSyscall\b|syscallRaw/u.test(codeOnly(handleObr)), false, "handle does not issue raw syscalls");
  assert.equal(/\b14L\b|\b15L\b|\b23L\b|\b71L\b|\b73L\b/u.test(codeOnly(handleObr)), false, "handle does not embed syscall numbers");
  for (const declaration of [
    "@Fails deRfun pipe(): obr::handle::Pipe;",
    "@Fails deRfun dup(long fd): long;",
    "@Fails deRfun dup2(long fd, long target): long;",
    "@Fails deRfun dup3(long fd, long target, long flags): long;",
    "@Fails deRfun setCloexec(long fd, boolean enabled): void;",
    "@Fails deRfun fstat(long fd): obr::handle::Stat;",
    "@Fails deRfun fchmod(long fd, long mode): void;",
    "@Fails deRfun fchown(long fd, long uid, long gid): void;",
    "struct Pipe {", "struct Stat {",
    "const long TypeFile = 32768L;", "const long TypeFifo = 4096L;",
    "const long Cloexec = 1L;", "const long PermissionMask = 4095L;",
  ]) {
    assert.ok(handleMr.includes(declaration), `handle.mr declares ${declaration}`);
  }
  assert.ok(handleManifest.includes("module obr.fs.handle"));
  assert.ok(handleManifest.includes("impl handle.obr"));
  assert.ok(handleManifest.includes("impl ../abi/core.obr"));
  assert.ok(handleManifest.includes("impl ../sys/status.obr"));
  const image = compileZbin("handle-wire", `#VERSION 2
import obr.fs.handle;
import obr.fs.fd;
import obr.fs.stream;
import obr.sys.status;
deRfun main(): int {
  try {
    obr::handle::Pipe ends = obr::handle::pipe()?;
    if (ends.readFd != 11L || ends.writeFd != 12L) return 1;
    if ((obr::handle::dup(11L)?) != 14L) return 2;
    if ((obr::handle::dup2(11L, 17L)?) != 4294967313L) return 3;
    if ((obr::handle::dup2(11L, 11L)?) != 11L) return 9;
    try { obr::handle::dup3(11L, 11L, 1L); return 10; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Invalid) return 11; }
    try { obr::handle::dup3(11L, 18L, 2L); return 12; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Invalid) return 13; }
    if ((obr::handle::dup3(11L, 18L, 1L)?) != 18L) return 4;
    obr::handle::Stat info = obr::handle::fstat(18L)?;
    if (info.ino != 42L || info.mode != 33188L || info.uid != 8L || info.gid != 7L || info.size != 30L) return 5;
    if ((obr::fd::size(18L)?) != 30L || (obr::fd::mtime(18L)?) != 1704067200123000000L) return 33;
    if (info.dev != 2L || info.nlink != 3L || info.rdev != -1L || info.blockSize != -1L || info.blocks != -1L) return 7;
    try { obr::handle::dup(999L); return 8; }
    catch (fail bad) { if (bad.code != -116L) return 14; } /* Wire stale handle. */
    try { obr::handle::pipe(); return 15; }
    catch (fail bad) { if (bad.code != -67L) return 16; } /* Malformed duplicate endpoints. */
    try { obr::handle::fstat(999L); return 17; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::BadHandle) return 18; }
    try { obr::handle::fchmod(18L, -1L); return 19; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Invalid) return 20; }
    try { obr::handle::fchown(18L, 7L, -1L); return 21; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Invalid) return 22; }
    try { obr::handle::fchown(18L, -1L, 7L); return 23; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Invalid) return 24; }
    obr::handle::fchmod(18L, 384L)?;
    obr::handle::fchown(18L, 17L, 19L)?;
    obr::handle::setCloexec(18L, true)?;
    obr::handle::setCloexec(18L, false)?;
    info = obr::handle::fstat(18L)?;
    if (info.ino != 42L || info.mode != 33152L || info.uid != 17L || info.gid != 19L) return 25;
    if (obr::stream::close(18L) != 0L) return 6;
    try { obr::handle::setCloexec(18L, true); return 26; }
    catch (fail bad) { if (bad.code != -116L) return 27; }
  } catch (fail bad) { return (int)(100L - bad.code); }
  return 0;
}
`);
  const expected = [
    [13, words(), words(11, 12)],
    [14, words(11), words(14)],
    [73, words(11, 17, 0), words(4294967313n)],
    [73, words(11, 11, 0), words(11)],
    [73, words(11, 11, 1), words(), 1],
    [73, words(11, 18, 2), words(), 1],
    [73, words(11, 18, 1), words(18)],
    [90, words(18, 0), Buffer.concat([words(42, 1, 30, -1, 420, 8, 7, -1, -1, 2, 3, 1), counted("")])],
    [55, words(18), words(42, 1, 30, 1704067200123000000n, 420, 8, 7)],
    [55, words(18), words(42, 1, 30, 1704067200123000000n, 420, 8, 7)],
    [14, words(999), words(), 9],
    [13, words(), words(11, 11)],
    [90, words(999, 0), words(), 24],
    [91, words(18, 1, 384, 0, 0, 0, 0, 0), words()],
    [91, words(18, 6, 0, 17, 19, 0, 0, 0), words()],
    [92, words(18, 1), words(0)],
    [92, words(18, 0), words(1)],
    [90, words(18, 0), Buffer.concat([words(42, 1, 30, -1, 384, 17, 19, -1, -1, 2, 3, 1), counted("")])],
    [6, words(18), words()],
    [92, words(18, 1), words(), 9],
    [4, words(0), words()],
  ];
  let index = 0;
  const wire = processService([], ({ op, input }) => {
    const [expectedOp, expectedInput, data, status] = expected[index++] ?? [];
    assert.equal(op, expectedOp, `service ${index}`);
    assert.deepEqual(input, expectedInput);
    return { data, status };
  });
  assert.equal(execute("handle-wire", image, wire.options, wire.load), 0n);
  assert.equal(index, expected.length);
  console.log("fs-handle-stdlib: ZKABI2 pipe, dup, redirect, stat, close, malformed frames, stale handles and FD metadata changes passed");

  const scopedOpen = compileZbin("directory-open-wire", `#VERSION 2
import obr.fs.at;
import obr.fs.rw;
import obr.fs.mk;
import obr.fs.keep;
import obr.fs.stream;
deRfun main(): int {
  try {
    long fd = obr::at::open(99L, "/absolute")?;
    if (obr::stream::close(fd) != 0L) return 1;
    fd = obr::rw::open(-100L, "current")?;
    if (obr::stream::close(fd) != 0L) return 2;
    fd = obr::mk::file(-100L, "truncate")?;
    if (obr::stream::close(fd) != 0L) return 3;
    fd = obr::keep::open(-100L, "keep")?;
    if (obr::stream::close(fd) != 0L) return 4;
    try { obr::at::open(99L, "relative"); return 5; }
    catch (fail bad) { if (bad.code != (long)obr::at::Status::Denied) return 6; }
    try { obr::rw::open(-100L, "missing"); return 7; }
    catch (fail bad) { if (bad.code != (long)obr::rw::Status::Missing) return 8; }
  } catch (fail bad) { return 9; }
  return 0;
}
`);
  const opens = [[-1, 1, "/absolute"], [-1, 3, "current"], [-1, 22, "truncate"], [-1, 6, "keep"], [99, 1, "relative"], [-1, 3, "missing"]];
  let nextOpen = 0;
  const openPeer = processService([], ({ op, input }) => {
    if (op === 93) {
      const [directory, mode, pathname] = opens[nextOpen++] ?? [];
      assert.deepEqual(input, Buffer.concat([words(directory, mode), counted(pathname)]));
      if (pathname === "missing") return { status: 10 };
      if (pathname === "relative") return { status: 18 };
      return { data: words(nextOpen + 9) };
    }
    if (op === 6) assert.deepEqual(input, words(nextOpen + 9));
    else {
      assert.equal(op, 4);
      assert.deepEqual(input, words(0));
    }
  });
  assert.equal(execute("directory-open-wire", scopedOpen, openPeer.options, openPeer.load), 0n);
  assert.deepEqual(openPeer.calls.map(({ op }) => op), [93, 6, 93, 6, 93, 6, 93, 6, 93, 93, 4]);
  assert.equal(nextOpen, opens.length);
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
