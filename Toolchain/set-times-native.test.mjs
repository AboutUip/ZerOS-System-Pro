/*
 * Native execution of obr.fs.ops.setTimes and its private ABI adapter.
 * The public forwarding fixture uses a recording ABI double.  The core fixture
 * executes the real ops/setTimes/abiPathPut/status/text implementations against
 * a recording proc::utime double, with no kernel or NAS guest build.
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
const work = path.join(repo, "dev/tmp", `set-times-native-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "set-times-native-entry.ts",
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
const slice = (text, startMarker, endMarker) => {
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `fixture source markers: ${startMarker}`);
  return text.slice(start, end);
};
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
  const textHeader = read(path.join(lib, "text/text.mr"));
  const textImpl = withoutImports(read(path.join(lib, "text/text.obr")));
  const opsHeader = read(path.join(lib, "fs/ops.mr"));
  const ops = withoutImports(read(path.join(lib, "fs/ops.obr")));
  const opsSetTimes = slice(ops,
    "@Fails deRfun obr::ops::setTimes(",
    "@Fails deRfun obr::ops::access(");
  const core = withoutImports(read(path.join(lib, "abi/core.obr")));
  const abiPathPut = slice(core, "deRfun abiPathPut(", "deRfun abiCString(");
  const abiSetTimes = slice(core, "deRfun obr::abi::setTimes(", "deRfun obr::abi::access(");
  const proc = withoutImports(read(path.join(lib, "proc/proc.obr")));
  const procPath = slice(proc, "deRfun obr::proc::path(", "deRfun obr::proc::bytes(");

  fs.writeFileSync(path.join(work, "opsfixture.mr"), [
    statusHeader,
    opsHeader,
    `namespace obr { namespace abi {
      deRfun setTimes(string path, long access, long modify): long;
      deRfun open(string path, long flags): long;
      deRfun writeFrom(long fd, long offset, long address, long count): long;
      deRfun truncate(string path): long;
    } }`,
  ].join("\n"), "utf8");
  const opsImage = compile("set-times-ops-native", [
    "#VERSION 2\nimport memory;\nimport opsfixture;",
    fixtureBody(read(path.join(here, "fixtures/set-times-ops-native.obr"))),
    opsSetTimes,
  ].join("\n"));
  assert.equal(execute("set-times-ops-native", opsImage), 0n, "ops forwarding fixture exit code");

  fs.writeFileSync(path.join(work, "corefixture.mr"), [
    statusHeader,
    textHeader,
    opsHeader,
    `namespace obr {
      namespace abi {
        deRfun home(): long;
        deRfun setTimes(string path, long access, long modify): long;
      }
      namespace proc {
        deRfun path(long home): long;
        deRfun utime(long home, long setAccess, long setModify, long access, long modify): long;
        deRfun open(long home, long flags): long;
        deRfun writeFrom(long home, long fd, long offset, long address, long count): long;
        deRfun truncate(long home): long;
      }
    }`,
  ].join("\n"), "utf8");
  const coreImage = compile("set-times-core-native", [
    "#VERSION 2\nimport memory;\nimport corefixture;",
    fixtureBody(read(path.join(here, "fixtures/set-times-core-native.obr"))),
    procPath,
    statusImpl,
    textImpl,
    abiPathPut,
    abiSetTimes,
    opsSetTimes,
  ].join("\n"));
  assert.equal(execute("set-times-core-native", coreImage), 0n, "core adapter fixture exit code");

  console.log("set-times-native: real ops/core forwarding, paired flags, signed long milliseconds, UTF-8/8192 paths and canonical errors ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
