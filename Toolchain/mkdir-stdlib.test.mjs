/**
 * Executable native regressions for DirectoryOptions and mkdir wrappers.
 * The production ops/status implementations run against a recording ABI double,
 * so validation and exact context forwarding are checked without guest services.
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
const work = path.join(repo, "dev/tmp", `mkdir-stdlib-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "mkdir-native-entry.ts",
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
  }, 20_000_000);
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
  const image = compile("mkdir-options-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    statusImpl,
    `const long FakeCalls = 134217728L;
    const long FakeMode = FakeCalls + 64L;
    const long FakeHasMode = FakeCalls + 128L;
    const long FakeContextKind = FakeCalls + 192L;
    const long FakeNextStatus = FakeCalls + 256L;
    const long FakeBadText = FakeCalls + 320L;
    deRfun fakeRead(long slot): long { return memory::load64(slot); }
    deRfun fakeWrite(long slot, long value): void { memory::store64(value, slot); }
    deRfun checkCall(long call, long mode, long hasMode, long contextKind): int {
      if (fakeRead(FakeCalls) != call || fakeRead(FakeMode) != mode || fakeRead(FakeHasMode) != hasMode || fakeRead(FakeContextKind) != contextKind || fakeRead(FakeBadText) != 0L) { return 1; }
      return 0;
    }
    deRfun obr::abi::makeDirectoryContext(string path, long mode, long hasMode, string context, long contextKind): long {
      long call = fakeRead(FakeCalls) + 1L;
      fakeWrite(FakeCalls, call);
      fakeWrite(FakeMode, mode);
      fakeWrite(FakeHasMode, hasMode);
      fakeWrite(FakeContextKind, contextKind);
      if (call == 1L && (path != "/default" || context != "")) { fakeWrite(FakeBadText, 1L); }
      if (call == 2L && (path != "/mode" || context != "")) { fakeWrite(FakeBadText, 1L); }
      if (call == 3L && (path != "/explicit" || context != "user_u:object_r:user_dir_t:s0")) { fakeWrite(FakeBadText, 1L); }
      if (call == 4L && (path != "/system-default" || context != "")) { fakeWrite(FakeBadText, 1L); }
      if (call == 5L && path != "/denied") { fakeWrite(FakeBadText, 1L); }
      return fakeRead(FakeNextStatus);
    }
    deRfun obr::abi::statInfo(string path, long* kind, long* size, long* mode, long* uid, long* gid, long* dev, long* ino, long* nlink, long* access, long* modify, long* change, string* context): long {
      return -2L;
    }`,
    infoImpl,
    opsImpl,
    `deRfun expectInvalid(long expected): int {
      return expected == -22L ? 0 : 1;
    }
    deRfun main(): int {
      obr::ops::makeDirectory("/default");
      if (checkCall(1L, 0L, 0L, 0L) != 0) { return 1; }

      obr::ops::makeDirectoryMode("/mode", 1512L);
      if (checkCall(2L, 1512L, 1L, 0L) != 0) { return 2; }

      obr::ops::DirectoryOptions explicitOptions;
      explicitOptions.hasMode = 1L;
      explicitOptions.mode = 4095L;
      explicitOptions.contextKind = obr::ops::ContextKind::Explicit;
      explicitOptions.context = "user_u:object_r:user_dir_t:s0";
      obr::ops::makeDirectoryWith("/explicit", explicitOptions);
      if (checkCall(3L, 4095L, 1L, 2L) != 0) { return 3; }

      obr::ops::DirectoryOptions defaultOptions;
      defaultOptions.hasMode = 0L;
      defaultOptions.mode = 0L;
      defaultOptions.contextKind = obr::ops::ContextKind::Default;
      defaultOptions.context = "";
      obr::ops::makeDirectoryWith("/system-default", defaultOptions);
      if (checkCall(4L, 0L, 0L, 1L) != 0) { return 4; }

      try {
        explicitOptions.context = "";
        obr::ops::makeDirectoryWith("/bad", explicitOptions);
        return 5;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 6; }
      }
      try {
        defaultOptions.context = "unexpected";
        obr::ops::makeDirectoryWith("/bad", defaultOptions);
        return 7;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 8; }
      }
      try {
        defaultOptions.context = "";
        defaultOptions.contextKind = (obr::ops::ContextKind)3L;
        obr::ops::makeDirectoryWith("/bad", defaultOptions);
        return 9;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 10; }
      }
      try {
        defaultOptions.contextKind = obr::ops::ContextKind::Inherit;
        defaultOptions.hasMode = 2L;
        obr::ops::makeDirectoryWith("/bad", defaultOptions);
        return 11;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 12; }
      }
      try {
        defaultOptions.hasMode = 1L;
        defaultOptions.mode = 4096L;
        obr::ops::makeDirectoryWith("/bad", defaultOptions);
        return 13;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 14; }
      }
      if (fakeRead(FakeCalls) != 4L) { return 15; }

      fakeWrite(FakeNextStatus, -13L);
      try {
        obr::ops::makeDirectory("/denied");
        return 16;
      } catch (fail bad) {
        if (bad.code != -13L) { return 17; }
      }
      if (fakeRead(FakeCalls) != 5L || fakeRead(FakeBadText) != 0L) { return 18; }
      return 0;
    }`,
  ].join("\n"));
  assert.equal(execute("mkdir-options-native", image), 0n, "DirectoryOptions behavior fixture exit code");
  console.log("mkdir-stdlib: native default/mode/context options, validation and failure propagation ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
