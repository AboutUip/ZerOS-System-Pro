/* Native execution of the public process enumeration wrappers against a
   recording ABI double.  This complements, not replaces, the real guest probe. */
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
const work = path.join(repo, "dev/tmp", `process-enumeration-native-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "process-enumeration-native-entry.ts",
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
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    read(path.join(lib, "sys/status.mr")),
    read(path.join(lib, "proc/process.mr")),
    read(path.join(lib, "abi/core.mr")),
  ].join("\n"), "utf8");
  const input = path.join(work, "process-enumeration-native.obr");
  const output = path.join(work, "process-enumeration-native");
  const allProcessImpl = withoutImports(read(path.join(lib, "proc/process.obr")));
  const processImpl = allProcessImpl.slice(
    allProcessImpl.indexOf("@Fails deRfun obr::process::count("),
    allProcessImpl.indexOf("@Fails deRfun obr::process::spawn("),
  );
  fs.writeFileSync(input, [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixtureBody(read(path.join(here, "fixtures/process-enumeration-native.obr"))),
    processImpl,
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
  assert.equal(BigInt.asIntN(64, result.state.reg[0]), 0n, "process enumeration native fixture exit code");
  console.log("process-enumeration-native: count/at/find/isAlive, full records, weak consistency and errors ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
