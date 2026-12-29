/**
 * Native regressions for recursive directory creation in obr.fs.ops.
 * Production ops/info/status implementations run against a recording ABI double;
 * path component order, full modes and original failures are checked without
 * guest services or a kernel build.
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
const work = path.join(repo, "dev/tmp", `make-directories-stdlib-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "make-directories-native-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNative, fresh, nativeFaultDetail } = runtime;

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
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
  }, 50_000_000);
  assert.equal(result.kind, "halt", `${name}: ${nativeFaultDetail?.() ?? "native fault"}`);
  return BigInt.asIntN(64, result.state.reg[0]);
};

try {
  const statusHeader = read(path.join(lib, "sys/status.mr"));
  const statusImpl = withoutImports(read(path.join(lib, "sys/status.obr")));
  const infoHeader = read(path.join(lib, "fs/info.mr"));
  const infoImpl = withoutImports(read(path.join(lib, "fs/info.obr")));
  const opsHeader = read(path.join(lib, "fs/ops.mr"));
  const allOpsImpl = withoutImports(read(path.join(lib, "fs/ops.obr")));
  const opsImpl = allOpsImpl.slice(0, allOpsImpl.indexOf("deRfun obr::ops::remove("));
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    statusHeader,
    infoHeader,
    opsHeader,
    "namespace obr { namespace abi {",
    "deRfun makeDirectoryContext(string path, long mode, long hasMode, string context, long contextKind): long;",
    "deRfun statInfo(string path, long* kind, long* size, long* mode, long* uid, long* gid, long* dev, long* ino, long* nlink, long* access, long* modify, long* change, string* context): long;",
    "} }",
  ].join("\n"), "utf8");
  const image = compile("make-directories-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    statusImpl,
    `const long FakeCalls = 134217728L;
    const long FakeStatCalls = FakeCalls + 64L;
    const long FakeScenario = FakeCalls + 128L;
    const long FakeMode = FakeCalls + 192L;
    const long FakeHasMode = FakeCalls + 256L;
    const long FakeBadText = FakeCalls + 320L;
    deRfun fakeRead(long slot): long { return memory::load64(slot); }
    deRfun fakeWrite(long slot, long value): void { memory::store64(value, slot); }
    deRfun fakeReset(long scenario, long mode, long hasMode): void {
      fakeWrite(FakeCalls, 0L);
      fakeWrite(FakeStatCalls, 0L);
      fakeWrite(FakeScenario, scenario);
      fakeWrite(FakeMode, mode);
      fakeWrite(FakeHasMode, hasMode);
      fakeWrite(FakeBadText, 0L);
    }
    deRfun fakePathMatches(long scenario, long call, string path): int {
      if (scenario == 1L && call == 1L && path == "alpha") { return 1; }
      if (scenario == 1L && call == 2L && path == "alpha/beta") { return 1; }
      if (scenario == 1L && call == 3L && path == "alpha/beta/.") { return 1; }
      if (scenario == 1L && call == 4L && path == "alpha/beta/./gamma") { return 1; }
      if (scenario == 2L && call == 1L && path == "alpha") { return 1; }
      if (scenario == 2L && call == 2L && path == "alpha/beta") { return 1; }
      if (scenario == 3L && call == 1L && path == "/var") { return 1; }
      if (scenario == 3L && call == 2L && path == "/var/tmp") { return 1; }
      if (scenario == 3L && call == 3L && path == "/var/tmp/..") { return 1; }
      if (scenario == 3L && call == 4L && path == "/var/tmp/../cache") { return 1; }
      if (scenario == 4L && call == 1L && path == "..") { return 1; }
      if (scenario == 4L && call == 2L && path == "../sibling") { return 1; }
      if (scenario == 4L && call == 3L && path == "../sibling/child") { return 1; }
      if (scenario == 5L && call == 1L && path == ".") { return 1; }
      if (scenario == 6L && call == 1L && path == "/conflict") { return 1; }
      if (scenario == 7L && call == 1L && path == "/denied") { return 1; }
      return 0;
    }
    deRfun fakeStatus(long scenario, long call): long {
      if (scenario == 1L && call == 3L) { return -17L; }
      if (scenario == 2L) { return -17L; }
      if (scenario == 3L && call == 3L) { return -17L; }
      if (scenario == 4L && call == 1L) { return -17L; }
      if (scenario == 5L) { return -17L; }
      if (scenario == 6L) { return -17L; }
      if (scenario == 7L) { return -13L; }
      return 0L;
    }
    deRfun obr::abi::makeDirectoryContext(string path, long mode, long hasMode, string context, long contextKind): long {
      long scenario = fakeRead(FakeScenario);
      long call = fakeRead(FakeCalls) + 1L;
      fakeWrite(FakeCalls, call);
      if (fakePathMatches(scenario, call, path) != 1) { fakeWrite(FakeBadText, 1L); }
      if (mode != fakeRead(FakeMode) || hasMode != fakeRead(FakeHasMode)) { fakeWrite(FakeBadText, 1L); }
      if (context != "" || contextKind != 0L) { fakeWrite(FakeBadText, 1L); }
      return fakeStatus(scenario, call);
    }
    deRfun obr::abi::statInfo(string path, long* kind, long* size, long* mode, long* uid, long* gid, long* dev, long* ino, long* nlink, long* access, long* modify, long* change, string* context): long {
      long scenario = fakeRead(FakeScenario);
      long call = fakeRead(FakeStatCalls) + 1L;
      fakeWrite(FakeStatCalls, call);
      /* stat follows the current mkdir, so it must inspect the same path. */
      if (fakePathMatches(scenario, fakeRead(FakeCalls), path) != 1) { fakeWrite(FakeBadText, 1L); }
      *kind = 2L;
      if (scenario == 6L) { *kind = 1L; }
      *size = 0L;
      *mode = 0L;
      *uid = 0L;
      *gid = 0L;
      *dev = 0L;
      *ino = 0L;
      *nlink = 0L;
      *access = 0L;
      *modify = 0L;
      *change = 0L;
      *context = "";
      if (scenario == 7L) { return -2L; }
      return 0L;
    }`,
    infoImpl,
    opsImpl,
    `deRfun checkFake(long calls, long stats): int {
      if (fakeRead(FakeCalls) != calls || fakeRead(FakeStatCalls) != stats || fakeRead(FakeBadText) != 0L) { return 1; }
      return 0;
    }
    deRfun main(): int {
      fakeReset(1L, 0L, 0L);
      obr::ops::makeDirectories("alpha//beta/./gamma");
      if (checkFake(4L, 1L) != 0) { return 1; }

      fakeReset(2L, 4095L, 1L);
      obr::ops::makeDirectoriesMode("alpha//beta", 4095L);
      if (checkFake(2L, 2L) != 0) { return 2; }

      fakeReset(3L, 1512L, 1L);
      obr::ops::makeDirectoriesMode("/var//tmp/../cache", 1512L);
      if (checkFake(4L, 1L) != 0) { return 3; }

      fakeReset(4L, 0L, 0L);
      obr::ops::makeDirectories("../sibling/child");
      if (checkFake(3L, 1L) != 0) { return 4; }

      fakeReset(0L, 4095L, 1L);
      obr::ops::makeDirectoriesMode("///", 4095L);
      if (checkFake(0L, 0L) != 0) { return 5; }

      fakeReset(5L, 0L, 0L);
      obr::ops::makeDirectories(".");
      if (checkFake(1L, 1L) != 0) { return 6; }

      fakeReset(6L, 0L, 0L);
      try {
        obr::ops::makeDirectories("/conflict/../child");
        return 7;
      } catch (fail bad) {
        if (bad.code != -17L) { return 8; }
      }
      if (checkFake(1L, 1L) != 0) { return 9; }

      fakeReset(7L, 0L, 0L);
      try {
        obr::ops::makeDirectories("/denied/child");
        return 10;
      } catch (fail bad) {
        if (bad.code != -13L) { return 11; }
      }
      if (checkFake(1L, 1L) != 0) { return 12; }

      fakeReset(0L, 0L, 0L);
      try {
        obr::ops::makeDirectories("");
        return 13;
      } catch (fail bad) {
        if (bad.code != -2L) { return 14; }
      }
      try {
        obr::ops::makeDirectoriesMode("/", -1L);
        return 15;
      } catch (fail bad) {
        if (bad.code != -22L) { return 16; }
      }
      try {
        obr::ops::makeDirectoriesMode("/not/created", 4096L);
        return 17;
      } catch (fail bad) {
        if (bad.code != -22L) { return 18; }
      }
      if (checkFake(0L, 0L) != 0) { return 19; }
      return 0;
    }`,
  ].join("\n"));
  assert.equal(execute("make-directories-native", image), 0n, "recursive mkdir behavior fixture exit code");
  console.log("make-directories-stdlib: native parents, modes, absolute/relative dot paths, conflicts and original failures ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
