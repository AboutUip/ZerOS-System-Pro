/* Native for-in over span[T] in both legacy ZNB1 and ZCP3/ZBIN. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
assert.ok(fs.existsSync(obrc), `obrc is missing at ${obrc}; build ObrCompiler first`);
fs.mkdirSync(path.join(repo, "dev", "tmp"), { recursive: true });
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "span-for-in-"));

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;
      export const Runtime = RuntimeRoot.Hardware.Cpu;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "span-for-in-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { runNative, nativeFaultDetail, fresh, Runtime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function compile(input, backend, output, expectedStatus = 0) {
  const args = backend === "legacy"
    ? [input, "--legacy", "-zap", "-slot", "0", "-o", output]
    : [input, "-zbin", "-o", output];
  const result = spawnSync(obrc, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${backend} ${path.basename(input)} status ${result.status}:\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function executeLegacy(bytes) {
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZNB1");
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(bytes, 0);
  const result = runNative(fresh(96n), {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)] ?? 0,
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
  }, 40_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.() ?? "legacy native fault");
  assert.equal(BigInt.asIntN(64, result.state.reg[0]), 0n, "legacy span for-in fixture exit code");
}

function executeZcp3(bytes) {
  const runtime = new Runtime.ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: "span-for-in.zbin" });
  const result = installed.core.runSlice(3_000_000);
  assert.equal(result.kind, "halt", `ZCP3 span for-in fault: ${JSON.stringify(result.fault)}`);
  assert.equal(BigInt.asIntN(64, installed.core.getRegister(0)), 0n, "ZCP3 span for-in fixture exit code");
}

try {
  const fixture = path.join(here, "fixtures/span-for-in.obr");
  const legacyOutput = path.join(work, "span-for-in.bin");
  const zcp3Output = path.join(work, "span-for-in.zbin");
  compile(fixture, "legacy", legacyOutput);
  executeLegacy(fs.readFileSync(legacyOutput));
  compile(fixture, "zcp3", zcp3Output);
  executeZcp3(fs.readFileSync(zcp3Output));

  const negatives = [
    ["byte-long", `#VERSION 2
      deRfun main(): int {
        byte value = (byte)1;
        span[byte] values = span[byte]((long)&value, 1L);
        for (long item in values) return 1;
        return 0;
      }`],
    ["enum-long", `#VERSION 2
      enum Stage: long { First = 1 }
      deRfun main(): int {
        Stage value = Stage::First;
        span[Stage] values = span[Stage]((long)&value, 1L);
        for (long item in values) return 1;
        return 0;
      }`],
    ["function-signature", `#VERSION 2
      deRfun identity(long value): long { return value; }
      deRfun main(): int {
        var[fn(long):long] callback = &identity;
        span[fn(long):long] values = span[fn(long):long]((long)&callback, 1L);
        for (var[fn(long):int] item in values) return 1;
        return 0;
      }`],
    ["pointer-pointee", `#VERSION 2
      deRfun main(): int {
        long value = 0L;
        span[long*] values = span[long*]((long)&value, 1L);
        for (int* item in values) return 1;
        return 0;
      }`],
  ];
  for (const [name, source] of negatives) {
    const input = path.join(work, `${name}.obr`);
    fs.writeFileSync(input, source, "utf8");
    for (const backend of ["legacy", "zcp3"]) {
      const result = compile(input, backend, path.join(work, `${name}-${backend}.out`), 1);
      assert.match(result.stderr || result.stdout, /for-in 变量类型和集合元素类型不一致/u, `${backend} ${name} diagnostic`);
    }
  }
  console.log("span-for-in: legacy/ZCP3 native execution and exact element typing ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
