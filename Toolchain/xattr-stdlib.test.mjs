/**
 * Executable native regressions for safe binary xattr values and status mapping.
 * Real library implementation bodies are compiled into isolated single-unit
 * fixtures so ABI test doubles do not collide with the production manifest.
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
const work = path.join(repo, "dev/tmp", `xattr-stdlib-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "xattr-native-entry.ts",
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
const fixtureBody = (text) => withoutImports(text).replace(/^#VERSION 2\s*/u, "");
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
  const textHeader = read(path.join(lib, "text/text.mr"));
  const textImpl = withoutImports(read(path.join(lib, "text/text.obr")));
  const attrHeader = read(path.join(lib, "fs/attr.mr"));
  const attrImpl = withoutImports(read(path.join(lib, "fs/attr.obr")));
  const heapHeader = read(path.join(lib, "mem/heap.mr"));
  const fixture = fixtureBody(read(path.join(here, "fixtures/xattr-native.obr")));
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    statusHeader, textHeader, attrHeader, heapHeader,
    "namespace obr { namespace abi {",
    "deRfun getContext(string path, string* out): long;",
    "deRfun setContext(string path, string context): long;",
    "deRfun getXattr(string path, string name, long outBits, long capacity, long* got): long;",
    "deRfun setXattr(string path, string name, long valueBits, long valueLen, long flags): long;",
    "deRfun listXattr(string path, long outBits, long capacity, long* got): long;",
    "deRfun removeXattr(string path, string name): long;",
    "} }",
  ].join("\n"), "utf8");
  const behavior = compile("xattr-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixture, statusImpl, textImpl, attrImpl,
  ].join("\n"));
  assert.equal(execute("xattr-native", behavior), 0n, "safe xattr behavior fixture exit code");

  const core = read(path.join(lib, "abi/core.obr"));
  const getStart = core.indexOf("deRfun obr::abi::getXattr(");
  const setStart = core.indexOf("deRfun obr::abi::setXattr(", getStart);
  const listStart = core.indexOf("deRfun obr::abi::listXattr(", setStart);
  const removeStart = core.indexOf("deRfun obr::abi::removeXattr(", listStart);
  assert.ok(getStart >= 0 && setStart > getStart && listStart > setStart && removeStart > listStart);
  const xattrAbi = [
    core.slice(getStart, setStart),
    core.slice(setStart, listStart),
    core.slice(listStart, removeStart),
  ].join("\n");
  fs.writeFileSync(path.join(work, "abifixture.mr"), [
    statusHeader,
    `namespace obr { namespace proc {
      deRfun home(): long;
      deRfun getXattr(long home, string path, string name, long outBits, long outCap, long* got): long;
      deRfun setXattr(long home, string path, string name, long valueBits, long valueLen, long flags): long;
      deRfun listXattr(long home, string path, long outBits, long outCap, long* got): long;
    }
    namespace abi {
      deRfun getXattr(string path, string name, long outBits, long capacity, long* got): long;
      deRfun setXattr(string path, string name, long valueBits, long valueLen, long flags): long;
      deRfun listXattr(string path, long outBits, long capacity, long* got): long;
    } }`,
  ].join("\n"), "utf8");
  const abiMapping = compile("xattr-abi-status", [
    "#VERSION 2\nimport memory;\nimport abifixture;",
    `deRfun obr::proc::home(): long { return 0L; }
    deRfun obr::proc::getXattr(long home, string path, string name, long outBits, long outCap, long* got): long {
      *got = 0L; return 7L;
    }
    deRfun obr::proc::setXattr(long home, string path, string name, long valueBits, long valueLen, long flags): long {
      return -2L;
    }
    deRfun obr::proc::listXattr(long home, string path, long outBits, long outCap, long* got): long {
      *got = 0L; return 7L;
    }
    deRfun obr::abi::home(): long { return obr::proc::home(); }`,
    statusImpl,
    xattrAbi,
    `deRfun main(): int {
      long got = 99L;
      if (obr::abi::getXattr("/tmp/a", "user.a", 65536L, 1L, &got) != -34L || got != 0L) { return 1; }
      got = 99L;
      if (obr::abi::listXattr("/tmp/a", 65536L, 1L, &got) != -34L || got != 0L) { return 2; }
      if (obr::abi::setXattr("/tmp/a", "user.absent", 65536L, 1L, 2L) != -61L) { return 3; }
      if (obr::abi::setXattr("/tmp/absent", "user.a", 65536L, 1L, 2L) != -61L) { return 4; }
      if (obr::abi::setXattr("/tmp/absent", "user.a", 65536L, 1L, 0L) != -2L) { return 5; }
      if (obr::abi::setXattr("/tmp/absent", "user.a", 65536L, 1L, 1L) != -2L) { return 6; }
      if (obr::status::fromLegacy(7L) != -23L) { return 7; }
      if (obr::status::fromKernel(-61L) != -61L) { return 8; }
      if (obr::status::reason(-61L) != "No data available") { return 9; }
      if (obr::status::fromKernel(-18L) != -18L) { return 10; }
      if (obr::status::reason(-18L) != "Invalid cross-device link") { return 11; }
      return 0;
    }`,
  ].join("\n"));
  assert.equal(execute("xattr-abi-status", abiMapping), 0n, "xattr-only legacy status mapping");

  console.log("xattr-stdlib: native binary/NUL/non-UTF-8/4096B APIs, flags, NoData/Range, malformed names and alloc/free paths ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
