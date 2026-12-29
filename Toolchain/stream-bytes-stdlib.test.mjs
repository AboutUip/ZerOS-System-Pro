/**
 * Executable native regressions for safe binary stream arrays.
 * Production stream writeAll/readBytes/writeBytes run against recording ABI and
 * heap doubles; the fixture checks bytes, offsets, errors and every free path.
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
const work = path.join(repo, "dev/tmp", `stream-bytes-stdlib-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "stream-bytes-native-entry.ts",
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

try {
  const statusHeader = read(path.join(lib, "sys/status.mr"));
  const streamHeader = read(path.join(lib, "fs/stream.mr"));
  const heapHeader = read(path.join(lib, "mem/heap.mr"));
  const allStreamImpl = withoutImports(read(path.join(lib, "fs/stream.obr")));
  const streamImpl = allStreamImpl.slice(allStreamImpl.indexOf("deRfun obr::stream::writeAll("));
  assert.ok(streamImpl.includes("deRfun obr::stream::readBytes(") && streamImpl.includes("deRfun obr::stream::writeBytes("));
  const fixture = fixtureBody(read(path.join(here, "fixtures/stream-bytes-native.obr")));
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    statusHeader,
    streamHeader,
    heapHeader,
    "namespace obr { namespace abi {",
    "deRfun readInto(long fd, long offset, long address, long count): long;",
    "deRfun writeFrom(long fd, long offset, long address, long count): long;",
    "} }",
  ].join("\n"), "utf8");

  const input = path.join(work, "stream-bytes-native.obr");
  const output = path.join(work, "stream-bytes-native");
  fs.writeFileSync(input, [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixture,
    streamImpl,
  ].join("\n"), "utf8");
  const compiled = spawnSync(compiler, [
    input, "--legacy", "-zap", "-slot", "0", "-I", memoryDir, "-o", output,
  ], { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
  const image = fs.readFileSync(output);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1");
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image, 0);
  const result = runNative(fresh(96n), {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)] ?? 0,
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
  }, 20_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.() ?? "native fault");
  assert.equal(BigInt.asIntN(64, result.state.reg[0]), 0n, "stream byte fixture exit code");
  console.log("stream-bytes-stdlib: binary/EOF/short-write/invalid/overflow/alloc/free failure paths ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
