/**
 * Native regressions for the public file descriptor/handle layer.
 * - handle.{mr,obr} stay home-free and delegate all syscall/window work to abi/core.
 * - pipe/dup/dup2/dup3/fstat/fchmod/fchown propagate canonical negative statuses.
 * - the appended ABI adapters issue syscalls 14/15/16/23/71/73 and decode fstat fields.
 * - kernel Dup3 forwards CLOEXEC, pipe fstat reports FIFO metadata, NAS-backed
 *   fstat/fchmod/fchown use NAS metadata, and unbacked times stay zero.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const motherboardDir = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
const work = path.join(repo, "dev/tmp", `fs-handle-stdlib-${String(process.pid)}-${String(Date.now())}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "fs-handle-native-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNative, fresh, nativeFaultDetail } = runtime;

const read = (file) => fs.readFileSync(path.isAbsolute(file) ? file : path.join(repo, file), "utf8").replace(/\r\n/gu, "\n");
const codeOnly = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, "");
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const compile = (name, source) => {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, name);
  fs.writeFileSync(input, source, "utf8");
  const result = spawnSync(compiler, [
    input, "--legacy", "-zap", "-slot", "0", "-I", memoryDir, "-o", output,
  ], { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}`);
  const image = fs.readFileSync(output);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${name} uses the native executor`);
  return image;
};
const execute = (name, image) => {
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image, 0);
  const result = runNative(fresh(96n), {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)] ?? 0,
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
  }, 30_000_000);
  assert.equal(result.kind, "halt", `${name}: ${nativeFaultDetail?.() ?? "native fault"}`);
  return BigInt.asIntN(64, result.state.reg[0]);
};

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
  for (const call of ["obr::abi::pipePair(", "obr::abi::dup(", "obr::abi::dup2(", "obr::abi::dup3(", "obr::abi::close(", "obr::abi::fstat(", "obr::abi::fchmod(", "obr::abi::fchown("]) {
    assert.ok(handleObr.includes(call), `handle.obr delegates ${call}`);
  }

  const abiMr = read(path.join(lib, "abi/core.mr"));
  const abiObr = read(path.join(lib, "abi/core.obr"));
  for (const declaration of [
    "deRfun dup(long fd): long;",
    "deRfun dup2(long fd, long target): long;",
    "deRfun dup3(long fd, long target, long flags): long;",
    "deRfun fstat(long fd, long* dev, long* ino, long* mode, long* nlink,",
    "deRfun fchmod(long fd, long mode): long;",
    "deRfun fchown(long fd, long uid, long gid): long;",
  ]) {
    assert.ok(abiMr.includes(declaration), `ABI declares ${declaration}`);
  }
  for (const marker of [
    "deRfun obr::abi::dup(long fd): long {",
    "deRfun obr::abi::dup2(long fd, long target): long {",
    "deRfun obr::abi::dup3(long fd, long target, long flags): long {",
    "deRfun obr::abi::fstat(long fd, long* dev,",
    "deRfun obr::abi::fchmod(long fd, long mode): long {",
    "deRfun obr::abi::fchown(long fd, long uid, long gid): long {",
    "abiSyscall(14L, fd, 0L, 0L, 0L, 0L, 0L)",
    "abiSyscall(15L, fd, target, 0L, 0L, 0L, 0L)",
    "abiSyscall(16L, fd, target, flags, 0L, 0L, 0L)",
    "abiSyscall(23L, fd, bits / 8L, 0L, 0L, 0L, 0L)",
    "abiSyscall(71L, fd, mode, 0L, 0L, 0L, 0L)",
    "abiSyscall(73L, fd, uid, gid, 0L, 0L, 0L)",
  ]) {
    assert.ok(abiObr.includes(marker), `ABI implements ${marker}`);
  }

  const syscallKernel = read("ZerOS-PRO/Kernel/Sys/syscall.obr");
  const fdKernel = read("ZerOS-PRO/Kernel/Fs/fd.obr");
  const fdHeader = read("ZerOS-PRO/Kernel/Fs/fd.mr");
  assert.ok(syscallKernel.includes("return fdDup3(fdTable, a0, a1, a2);"),
    "Dup3 syscall forwards flags to fdDup3 instead of dropping CLOEXEC");
  assert.ok(fdHeader.includes("deRfun fdPipeOf(long table, long fd): long;")
    && fdKernel.includes("deRfun fdPipeOf(long table, long fd): long {"),
  "fd layer exposes pipe identity for fstat");
  assert.ok(fdHeader.includes("deRfun fdNasPathOf(long table, long fd): string;")
    && fdKernel.includes("deRfun fdNasPathOf(long table, long fd): string {"),
  "fd layer exposes NAS path for descriptor metadata operations");
  assert.ok(syscallKernel.includes("return statFillPipe(pipeId, a1, pid);")
    && syscallKernel.includes("memory::store32(4480L, base + 16L * 8L);"),
  "pipe fstat reports S_IFIFO|0600 metadata instead of BadHandle");
  assert.ok(syscallKernel.includes("if (nas > 0L) {\n      return syscallFdNasFstat(fdTable, a0, a1);\n    }"),
    "fstat prefers NAS metadata for NAS-backed descriptors");
  assert.ok(syscallKernel.includes("if (fdNasOf(fdTable, a0) > 0L) {\n      long node = fdNode(fdTable, a0);\n      long result = syscallFdNasChmod(fdTable, a0, a1, pid);"),
    "fchmod routes NAS-backed descriptors through NAS metadata");
  assert.ok(syscallKernel.includes("if (fdNasOf(fdTable, a0) > 0L) {\n      long node = fdNode(fdTable, a0);\n      long result = syscallFdNasChown(fdTable, a0, a1, a2, pid);"),
    "fchown routes NAS-backed descriptors through NAS metadata");
  assert.ok(syscallKernel.includes("memory::store64(sec, base + 80L * 8L);")
    && syscallKernel.includes("memory::store64(nsec, base + 88L * 8L);"),
  "NAS stat buffer fills real ADR-007 mtime seconds/nanoseconds");
  const statFillStart = syscallKernel.indexOf("deRfun statFill(long node, long address): long {");
  const statFillNasStart = syscallKernel.indexOf("deRfun statFillNas(", statFillStart);
  const vfsStatBody = syscallKernel.slice(statFillStart, statFillNasStart);
  assert.equal(/schedClock|statStamp|clkRealtime/u.test(vfsStatBody), false,
    "VFS stat does not fabricate timestamps without backing metadata");

  const statusHeader = read(path.join(lib, "sys/status.mr"));
  const statusImpl = withoutImports(read(path.join(lib, "sys/status.obr")));
  const handleImpl = withoutImports(handleObr);

  /* Behavior fixture: production handle.obr against a recording ABI double. */
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    statusHeader,
    handleMr,
    "namespace obr { namespace abi {",
    "deRfun pipePair(long* reading, long* writing): long;",
    "deRfun dup(long fd): long;",
    "deRfun dup2(long fd, long target): long;",
    "deRfun dup3(long fd, long target, long flags): long;",
    "deRfun close(long fd): long;",
    "deRfun fstat(long fd, long* dev, long* ino, long* mode, long* nlink, long* uid, long* gid, long* rdev, long* size, long* blockSize, long* blocks): long;",
    "deRfun fchmod(long fd, long mode): long;",
    "deRfun fchown(long fd, long uid, long gid): long;",
    "} }",
  ].join("\n"), "utf8");
  const behavior = compile("handle-behavior", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    statusImpl,
    handleImpl,
    `const long FakeState = 134217728L;
    const long FakePipeStatus = 0L;
    const long FakePipeCalls = 64L;
    const long FakePipeRead = 128L;
    const long FakePipeWrite = 192L;
    const long FakeDupStatus = 256L;
    const long FakeDupResult = 320L;
    const long FakeDupCalls = 384L;
    const long FakeDupFd = 448L;
    const long FakeDup2Status = 512L;
    const long FakeDup2Result = 576L;
    const long FakeDup2Calls = 640L;
    const long FakeDup2Fd = 704L;
    const long FakeDup2Target = 768L;
    const long FakeFstatStatus = 832L;
    const long FakeFstatCalls = 896L;
    const long FakeFstatFd = 960L;
    const long FakeFchmodStatus = 1024L;
    const long FakeFchmodCalls = 1088L;
    const long FakeFchmodFd = 1152L;
    const long FakeFchmodMode = 1216L;
    const long FakeFchownStatus = 1280L;
    const long FakeFchownCalls = 1344L;
    const long FakeFchownFd = 1408L;
    const long FakeFchownUid = 1472L;
    const long FakeFchownGid = 1536L;
    const long FakeDup3Status = 1600L;
    const long FakeDup3Result = 1664L;
    const long FakeDup3Calls = 1728L;
    const long FakeDup3Fd = 1792L;
    const long FakeDup3Target = 1856L;
    const long FakeDup3Flags = 1920L;
    const long FakeCloseResult = 1984L;
    const long FakeCloseCalls = 2048L;
    const long FakeCloseFd = 2112L;
    deRfun fakeRead(long slot): long { return memory::load64(FakeState + slot); }
    deRfun fakeWrite(long slot, long value): void { memory::store64(value, FakeState + slot); }
    deRfun fakeReset(): void {
      long slot = 0L;
      while (slot <= FakeCloseFd) {
        fakeWrite(slot, 0L);
        slot = slot + 64L;
      }
    }
    deRfun obr::abi::pipePair(long* reading, long* writing): long {
      fakeWrite(FakePipeCalls, fakeRead(FakePipeCalls) + 1L);
      long status = fakeRead(FakePipeStatus);
      if (status != 0L) { return status; }
      *reading = fakeRead(FakePipeRead);
      *writing = fakeRead(FakePipeWrite);
      return 0L;
    }
    deRfun obr::abi::dup(long fd): long {
      fakeWrite(FakeDupCalls, fakeRead(FakeDupCalls) + 1L);
      fakeWrite(FakeDupFd, fd);
      long status = fakeRead(FakeDupStatus);
      if (status != 0L) { return status; }
      return fakeRead(FakeDupResult);
    }
    deRfun obr::abi::dup2(long fd, long target): long {
      fakeWrite(FakeDup2Calls, fakeRead(FakeDup2Calls) + 1L);
      fakeWrite(FakeDup2Fd, fd);
      fakeWrite(FakeDup2Target, target);
      long status = fakeRead(FakeDup2Status);
      if (status != 0L) { return status; }
      return fakeRead(FakeDup2Result);
    }
    deRfun obr::abi::dup3(long fd, long target, long flags): long {
      fakeWrite(FakeDup3Calls, fakeRead(FakeDup3Calls) + 1L);
      fakeWrite(FakeDup3Fd, fd);
      fakeWrite(FakeDup3Target, target);
      fakeWrite(FakeDup3Flags, flags);
      long status = fakeRead(FakeDup3Status);
      if (status != 0L) { return status; }
      return fakeRead(FakeDup3Result);
    }
    deRfun obr::abi::close(long fd): long {
      fakeWrite(FakeCloseCalls, fakeRead(FakeCloseCalls) + 1L);
      fakeWrite(FakeCloseFd, fd);
      return fakeRead(FakeCloseResult);
    }
    deRfun obr::abi::fstat(long fd, long* dev, long* ino, long* mode, long* nlink, long* uid, long* gid, long* rdev, long* size, long* blockSize, long* blocks): long {
      fakeWrite(FakeFstatCalls, fakeRead(FakeFstatCalls) + 1L);
      fakeWrite(FakeFstatFd, fd);
      long status = fakeRead(FakeFstatStatus);
      if (status != 0L) { return status; }
      *dev = 11L;
      *ino = 22L;
      *mode = 33188L;
      *nlink = 3L;
      *uid = 65534L;
      *gid = 4294967295L;
      *rdev = 44L;
      *size = 123456L;
      *blockSize = 4096L;
      *blocks = 256L;
      return 0L;
    }
    deRfun obr::abi::fchmod(long fd, long mode): long {
      fakeWrite(FakeFchmodCalls, fakeRead(FakeFchmodCalls) + 1L);
      fakeWrite(FakeFchmodFd, fd);
      fakeWrite(FakeFchmodMode, mode);
      return fakeRead(FakeFchmodStatus);
    }
    deRfun obr::abi::fchown(long fd, long uid, long gid): long {
      fakeWrite(FakeFchownCalls, fakeRead(FakeFchownCalls) + 1L);
      fakeWrite(FakeFchownFd, fd);
      fakeWrite(FakeFchownUid, uid);
      fakeWrite(FakeFchownGid, gid);
      return fakeRead(FakeFchownStatus);
    }
    deRfun main(): int {
      fakeReset();
      fakeWrite(FakePipeRead, 0L);
      fakeWrite(FakePipeWrite, 7L);
      obr::handle::Pipe ends = obr::handle::pipe();
      if (ends.readFd != 0L || ends.writeFd != 7L || fakeRead(FakePipeCalls) != 1L) { return 1; }

      fakeReset();
      fakeWrite(FakePipeStatus, -23L);
      try {
        obr::handle::Pipe failed = obr::handle::pipe();
        return 2;
      } catch (fail bad) {
        if (bad.code != -23L) { return 3; }
      }

      fakeReset();
      fakeWrite(FakePipeRead, -1L);
      fakeWrite(FakePipeWrite, 7L);
      try {
        obr::handle::Pipe broken = obr::handle::pipe();
        return 4;
      } catch (fail bad) {
        if (bad.code != -5L) { return 5; }
      }

      fakeReset();
      fakeWrite(FakeDupResult, 0L);
      long zero = obr::handle::dup(12L);
      if (zero != 0L || fakeRead(FakeDupFd) != 12L || fakeRead(FakeDupCalls) != 1L) { return 6; }

      fakeReset();
      fakeWrite(FakeDupStatus, -9L);
      try {
        long failed = obr::handle::dup(99L);
        return 7;
      } catch (fail bad) {
        if (bad.code != -9L) { return 8; }
      }
      if (fakeRead(FakeDupFd) != 99L) { return 9; }

      fakeReset();
      fakeWrite(FakeDup2Result, 5L);
      long placed = obr::handle::dup2(9L, 5L);
      if (placed != 5L || fakeRead(FakeDup2Fd) != 9L || fakeRead(FakeDup2Target) != 5L) { return 10; }

      fakeReset();
      fakeWrite(FakeDup2Result, 5L);
      if (obr::handle::dup2(5L, 5L) != 5L) { return 11; }

      fakeReset();
      fakeWrite(FakeDup2Status, -9L);
      try {
        long failed = obr::handle::dup2(9L, 5L);
        return 12;
      } catch (fail bad) {
        if (bad.code != -9L) { return 13; }
      }

      fakeReset();
      fakeWrite(FakeDup2Result, 6L);
      try {
        long mismatch = obr::handle::dup2(9L, 5L);
        return 14;
      } catch (fail bad) {
        if (bad.code != -5L) { return 15; }
      }

      fakeReset();
      fakeWrite(FakeDup3Result, 5L);
      long cloexecPlaced = obr::handle::dup3(9L, 5L, obr::handle::Cloexec);
      if (cloexecPlaced != 5L || fakeRead(FakeDup3Calls) != 1L
          || fakeRead(FakeDup3Fd) != 9L || fakeRead(FakeDup3Target) != 5L
          || fakeRead(FakeDup3Flags) != 1L) { return 45; }

      fakeReset();
      fakeWrite(FakeDup3Status, -22L);
      try {
        long failed = obr::handle::dup3(9L, 5L, 2L);
        return 46;
      } catch (fail bad) {
        if (bad.code != -22L) { return 47; }
      }
      if (fakeRead(FakeDup3Flags) != 2L) { return 48; }

      fakeReset();
      fakeWrite(FakeDup3Result, 6L);
      try {
        long mismatch = obr::handle::dup3(9L, 5L, 0L);
        return 49;
      } catch (fail bad) {
        if (bad.code != -5L) { return 50; }
      }

      fakeReset();
      fakeWrite(FakeDupResult, 12L);
      fakeWrite(FakeDup3Result, 5L);
      obr::handle::setCloexec(5L, true);
      if (fakeRead(FakeDupFd) != 5L || fakeRead(FakeDup3Fd) != 12L
          || fakeRead(FakeDup3Target) != 5L || fakeRead(FakeDup3Flags) != 1L
          || fakeRead(FakeCloseCalls) != 1L || fakeRead(FakeCloseFd) != 12L) { return 51; }

      fakeReset();
      fakeWrite(FakeDupResult, 13L);
      fakeWrite(FakeDup3Result, 5L);
      obr::handle::setCloexec(5L, false);
      if (fakeRead(FakeDup3Fd) != 13L || fakeRead(FakeDup3Flags) != 0L
          || fakeRead(FakeCloseFd) != 13L) { return 52; }

      fakeReset();
      fakeWrite(FakeDupResult, 14L);
      fakeWrite(FakeDup3Status, -9L);
      try {
        obr::handle::setCloexec(5L, true);
        return 53;
      } catch (fail bad) {
        if (bad.code != -9L) { return 54; }
      }
      if (fakeRead(FakeCloseCalls) != 1L || fakeRead(FakeCloseFd) != 14L) { return 55; }

      fakeReset();
      fakeWrite(FakeDupStatus, -9L);
      try {
        obr::handle::setCloexec(5L, true);
        return 56;
      } catch (fail bad) {
        if (bad.code != -9L) { return 57; }
      }
      if (fakeRead(FakeDup3Calls) != 0L || fakeRead(FakeCloseCalls) != 0L) { return 58; }

      fakeReset();
      obr::handle::Stat info = obr::handle::fstat(8L);
      if (fakeRead(FakeFstatFd) != 8L || fakeRead(FakeFstatCalls) != 1L) { return 16; }
      if (info.dev != 11L || info.ino != 22L || info.mode != 33188L) { return 17; }
      if (info.nlink != 3L || info.uid != 65534L || info.gid != 4294967295L) { return 18; }
      if (info.rdev != 44L || info.size != 123456L || info.blockSize != 4096L || info.blocks != 256L) { return 19; }
      if (obr::handle::TypeMask != 61440L || obr::handle::TypeFile != 32768L
          || obr::handle::TypeDirectory != 16384L || obr::handle::TypeDevice != 8192L
          || obr::handle::TypeFifo != 4096L || obr::handle::TypePipe != 4096L
          || obr::handle::PermissionMask != 4095L
          || obr::handle::Cloexec != 1L || obr::handle::FdCloexec != 1L) { return 20; }
      if (info.mode < obr::handle::TypeFile || info.mode >= obr::handle::TypeFile + 4096L) { return 21; }

      fakeReset();
      fakeWrite(FakeFstatStatus, -9L);
      try {
        obr::handle::Stat failed = obr::handle::fstat(8L);
        return 22;
      } catch (fail bad) {
        if (bad.code != -9L) { return 23; }
      }

      fakeReset();
      obr::handle::fchmod(6L, 493L);
      if (fakeRead(FakeFchmodCalls) != 1L || fakeRead(FakeFchmodFd) != 6L || fakeRead(FakeFchmodMode) != 493L) { return 24; }

      fakeReset();
      obr::handle::fchmod(6L, 4388L);
      if (fakeRead(FakeFchmodMode) != 4388L) { return 25; }

      fakeReset();
      try {
        obr::handle::fchmod(6L, -1L);
        return 26;
      } catch (fail bad) {
        if (bad.code != -22L) { return 27; }
      }
      if (fakeRead(FakeFchmodCalls) != 0L) { return 28; }

      fakeReset();
      fakeWrite(FakeFchmodStatus, -13L);
      try {
        obr::handle::fchmod(6L, 420L);
        return 29;
      } catch (fail bad) {
        if (bad.code != -13L) { return 30; }
      }

      fakeReset();
      obr::handle::fchown(6L, 7L, 8L);
      if (fakeRead(FakeFchownCalls) != 1L || fakeRead(FakeFchownFd) != 6L
          || fakeRead(FakeFchownUid) != 7L || fakeRead(FakeFchownGid) != 8L) { return 31; }

      fakeReset();
      try {
        obr::handle::fchown(6L, -1L, 8L);
        return 32;
      } catch (fail bad) {
        if (bad.code != -22L) { return 33; }
      }
      try {
        obr::handle::fchown(6L, 7L, -1L);
        return 34;
      } catch (fail bad) {
        if (bad.code != -22L) { return 35; }
      }
      if (fakeRead(FakeFchownCalls) != 0L) { return 36; }

      fakeReset();
      fakeWrite(FakeFchownStatus, -1L);
      try {
        obr::handle::fchown(6L, 7L, 8L);
        return 37;
      } catch (fail bad) {
        if (bad.code != -1L) { return 38; }
      }
      return 0;
    }`,
  ].join("\n"));
  assert.equal(execute("handle-behavior", behavior), 0n, "handle behavior fixture exit code");

  /* Adapter fixture: the appended production ABI functions against a syscall double. */
  const dupStart = abiObr.indexOf("deRfun obr::abi::dup(long fd): long {");
  const dup2Start = abiObr.indexOf("deRfun obr::abi::dup2(long fd, long target): long {", dupStart);
  const fstatStart = abiObr.indexOf("deRfun obr::abi::fstat(long fd, long* dev,", dup2Start);
  const fchmodStart = abiObr.indexOf("deRfun obr::abi::fchmod(long fd, long mode): long {", fstatStart);
  const fchownStart = abiObr.indexOf("deRfun obr::abi::fchown(long fd, long uid, long gid): long {", fchmodStart);
  assert.ok(dupStart >= 0 && dup2Start > dupStart && fstatStart > dup2Start
    && fchmodStart > fstatStart && fchownStart > fchmodStart);
  const handleAbi = abiObr.slice(dupStart);
  fs.writeFileSync(path.join(work, "abifixture.mr"), [
    statusHeader,
    "deRfun abiSyscall(long nr, long a0, long a1, long a2, long a3, long a4, long a5): long;",
    "namespace obr { namespace abi {",
    "deRfun bytes(): long;",
    "deRfun dup(long fd): long;",
    "deRfun dup2(long fd, long target): long;",
    "deRfun dup3(long fd, long target, long flags): long;",
    "deRfun fstat(long fd, long* dev, long* ino, long* mode, long* nlink, long* uid, long* gid, long* rdev, long* size, long* blockSize, long* blocks): long;",
    "deRfun fchmod(long fd, long mode): long;",
    "deRfun fchown(long fd, long uid, long gid): long;",
    "} }",
  ].join("\n"), "utf8");
  const adapter = compile("handle-abi", [
    "#VERSION 2\nimport memory;\nimport abifixture;",
    statusImpl,
    `const long FakeState = 134217728L;
    const long FakeStatBits = 134217728L + 1048576L;
    const long FakeNr = 0L;
    const long FakeA0 = 64L;
    const long FakeA1 = 128L;
    const long FakeA2 = 192L;
    const long FakeA3 = 256L;
    const long FakeA4 = 320L;
    const long FakeA5 = 384L;
    const long FakeCalls = 448L;
    const long FakeResult = 512L;
    deRfun fakeRead(long slot): long { return memory::load64(FakeState + slot); }
    deRfun fakeWrite(long slot, long value): void { memory::store64(value, FakeState + slot); }
    deRfun fakeReset(): void {
      long slot = 0L;
      while (slot <= FakeResult) {
        fakeWrite(slot, 0L);
        slot = slot + 64L;
      }
    }
    deRfun obr::abi::bytes(): long { return FakeStatBits; }
    deRfun abiSyscall(long nr, long a0, long a1, long a2, long a3, long a4, long a5): long {
      fakeWrite(FakeCalls, fakeRead(FakeCalls) + 1L);
      fakeWrite(FakeNr, nr);
      fakeWrite(FakeA0, a0);
      fakeWrite(FakeA1, a1);
      fakeWrite(FakeA2, a2);
      fakeWrite(FakeA3, a3);
      fakeWrite(FakeA4, a4);
      fakeWrite(FakeA5, a5);
      long result = fakeRead(FakeResult);
      if (nr == 23L && result == 0L) {
        memory::store64(11L, FakeStatBits);
        memory::store64(22L, FakeStatBits + 64L);
        memory::store32(33188L, FakeStatBits + 128L);
        memory::store32(3L, FakeStatBits + 160L);
        memory::store32(65534L, FakeStatBits + 192L);
        memory::store32(-1L, FakeStatBits + 224L);
        memory::store64(44L, FakeStatBits + 256L);
        memory::store64(123456L, FakeStatBits + 320L);
        memory::store32(4096L, FakeStatBits + 384L);
        memory::store64(256L, FakeStatBits + 448L);
      }
      return result;
    }`,
    handleAbi,
    `deRfun main(): int {
      fakeReset();
      fakeWrite(FakeResult, 9L);
      if (obr::abi::dup(3L) != 9L) { return 1; }
      if (fakeRead(FakeCalls) != 1L || fakeRead(FakeNr) != 14L || fakeRead(FakeA0) != 3L
          || fakeRead(FakeA1) != 0L || fakeRead(FakeA5) != 0L) { return 2; }

      fakeReset();
      fakeWrite(FakeResult, -23L);
      if (obr::abi::dup(3L) != -23L) { return 3; }

      fakeReset();
      fakeWrite(FakeResult, 5L);
      if (obr::abi::dup2(4L, 5L) != 5L) { return 4; }
      if (fakeRead(FakeNr) != 15L || fakeRead(FakeA0) != 4L || fakeRead(FakeA1) != 5L
          || fakeRead(FakeA2) != 0L) { return 5; }

      fakeReset();
      fakeWrite(FakeResult, -9L);
      if (obr::abi::dup2(4L, 5L) != -9L) { return 6; }

      fakeReset();
      fakeWrite(FakeResult, 5L);
      if (obr::abi::dup3(4L, 5L, 1L) != 5L) { return 23; }
      if (fakeRead(FakeNr) != 16L || fakeRead(FakeA0) != 4L || fakeRead(FakeA1) != 5L
          || fakeRead(FakeA2) != 1L || fakeRead(FakeA3) != 0L
          || fakeRead(FakeA4) != 0L || fakeRead(FakeA5) != 0L) { return 24; }

      fakeReset();
      fakeWrite(FakeResult, -22L);
      if (obr::abi::dup3(4L, 5L, 2L) != -22L) { return 25; }

      fakeReset();
      fakeWrite(FakeResult, 0L);
      long dev = 0L; long ino = 0L; long mode = 0L; long nlink = 0L; long uid = 0L;
      long gid = 0L; long rdev = 0L; long size = 0L; long blockSize = 0L; long blocks = 0L;
      long status = obr::abi::fstat(6L, &dev, &ino, &mode, &nlink, &uid, &gid, &rdev, &size, &blockSize, &blocks);
      if (status != 0L) { return 7; }
      if (fakeRead(FakeNr) != 23L || fakeRead(FakeA0) != 6L
          || fakeRead(FakeA1) != FakeStatBits / 8L || fakeRead(FakeA2) != 0L) { return 8; }
      if (dev != 11L || ino != 22L || mode != 33188L || nlink != 3L) { return 9; }
      if (uid != 65534L || gid != 4294967295L || rdev != 44L) { return 10; }
      if (size != 123456L || blockSize != 4096L || blocks != 256L) { return 11; }

      fakeReset();
      fakeWrite(FakeResult, -9L);
      if (obr::abi::fstat(6L, &dev, &ino, &mode, &nlink, &uid, &gid, &rdev, &size, &blockSize, &blocks) != -9L) { return 12; }

      fakeReset();
      fakeWrite(FakeResult, 7L);
      if (obr::abi::fstat(6L, &dev, &ino, &mode, &nlink, &uid, &gid, &rdev, &size, &blockSize, &blocks) != -5L) { return 13; }

      fakeReset();
      fakeWrite(FakeResult, -99L);
      if (obr::abi::fstat(6L, &dev, &ino, &mode, &nlink, &uid, &gid, &rdev, &size, &blockSize, &blocks) != -5L) { return 14; }

      fakeReset();
      fakeWrite(FakeResult, 0L);
      if (obr::abi::fchmod(2L, 420L) != 0L) { return 15; }
      if (fakeRead(FakeNr) != 71L || fakeRead(FakeA0) != 2L || fakeRead(FakeA1) != 420L
          || fakeRead(FakeA2) != 0L) { return 16; }

      fakeReset();
      fakeWrite(FakeResult, -13L);
      if (obr::abi::fchmod(2L, 420L) != -13L) { return 17; }

      fakeReset();
      fakeWrite(FakeResult, 1L);
      if (obr::abi::fchmod(2L, 420L) != -5L) { return 18; }

      fakeReset();
      fakeWrite(FakeResult, 0L);
      if (obr::abi::fchown(2L, 7L, 8L) != 0L) { return 19; }
      if (fakeRead(FakeNr) != 73L || fakeRead(FakeA0) != 2L || fakeRead(FakeA1) != 7L
          || fakeRead(FakeA2) != 8L || fakeRead(FakeA3) != 0L) { return 20; }

      fakeReset();
      fakeWrite(FakeResult, -13L);
      if (obr::abi::fchown(2L, 7L, 8L) != -13L) { return 21; }

      fakeReset();
      fakeWrite(FakeResult, 3L);
      if (obr::abi::fchown(2L, 7L, 8L) != -5L) { return 22; }
      return 0;
    }`,
  ].join("\n"));
  assert.equal(execute("handle-abi", adapter), 0n, "handle ABI fixture exit code");

  /* Real module/manifest compile check via the production include tree. */
  const moduleInput = path.join(work, "module-check.obr");
  const moduleOutput = path.join(work, "module-check");
  fs.writeFileSync(moduleInput, `#VERSION 2
import obr.fs.handle;
import obr.sys.status;

deRfun main(): int {
  try {
    obr::handle::Pipe ends = obr::handle::pipe();
    long copy = obr::handle::dup(ends.readFd);
    long placed = obr::handle::dup2(ends.writeFd, copy);
    long cloexec = obr::handle::dup3(placed, copy, obr::handle::Cloexec);
    obr::handle::setCloexec(cloexec, true);
    obr::handle::Stat info = obr::handle::fstat(cloexec);
    obr::handle::fchmod(placed, 420L);
    obr::handle::fchown(placed, 0L, 0L);
    return (int)info.mode;
  } catch (fail bad) {
    return (int)bad.code;
  }
}
`, "utf8");
  const moduleCompiled = spawnSync(compiler, [
    moduleInput, "--legacy", "-zap", "-slot", "0",
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-I", memoryDir,
    "-I", motherboardDir,
    "-o", moduleOutput,
  ], { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(moduleCompiled.status, 0, `module-check: ${moduleCompiled.stderr || moduleCompiled.stdout}`);
  assert.equal(fs.readFileSync(moduleOutput).subarray(0, 4).toString("ascii"), "ZNB1");

  console.log("fs-handle-stdlib: pipe/dup/dup2/dup3/fstat/fchmod/fchown behavior, ABI syscalls 14/15/16/23/71/73, kernel CLOEXEC/pipe/NAS/time gaps and manifest compile ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
