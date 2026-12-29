/* Native map[K,V] key-only for-in in both legacy ZNB1 and ZCP3/ZBIN. */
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "map-for-in-"));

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
    sourcefile: "map-for-in-entry.ts",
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
  }, 100_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.() ?? "legacy native fault");
  assert.equal(BigInt.asIntN(64, result.state.reg[0]), 0n, "legacy map for-in fixture exit code");
}

function executeZcp3(bytes) {
  const runtime = new Runtime.ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: "map-for-in.zbin" });
  let result;
  let slices = 0;
  do {
    result = installed.core.runSlice(3_000_000);
    slices += 1;
    assert.ok(slices <= 32, "ZCP3 map for-in fixture exceeded instruction budget");
  } while (result.kind === "yield");
  assert.equal(result.kind, "halt", `ZCP3 map for-in fault: ${JSON.stringify(result.fault)}`);
  assert.equal(BigInt.asIntN(64, installed.core.getRegister(0)), 0n, "ZCP3 map for-in fixture exit code");
}

try {
  const fixture = path.join(here, "fixtures/map-for-in.obr");
  assert.deepEqual(
    fs.readFileSync(fixture),
    fs.readFileSync(path.join(repo, "Compiler/ObrCompiler/tests/map-for-in.obr")),
    "Compiler and Toolchain map for-in fixtures must stay identical",
  );
  const legacyOutput = path.join(work, "map-for-in.bin");
  const zcp3Output = path.join(work, "map-for-in.zbin");
  compile(fixture, "legacy", legacyOutput);
  executeLegacy(fs.readFileSync(legacyOutput));
  compile(fixture, "zcp3", zcp3Output);
  executeZcp3(fs.readFileSync(zcp3Output));

  const negatives = [
    ["scalar", `deRfun main(): int {
      map[int, long] values = new map[int, long]();
      for (long key in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["enum", `enum Stage: long { First = 1 }
      deRfun main(): int {
        map[Stage, long] values = new map[Stage, long]();
        for (long key in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["pointer", `deRfun main(): int {
      map[long*, long] values = new map[long*, long]();
      for (int* key in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["volatile-pointer", `deRfun main(): int {
      map[long*, long] values = new map[long*, long]();
      volatile long* existing = null;
      for (existing in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["class-derived", `class Base {}
      class Sub : Base {}
      deRfun main(): int {
        map[Base, long] values = new map[Base, long]();
        for (Sub key in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["class-base", `class Base {}
      class Sub : Base {}
      deRfun main(): int {
        map[Sub, long] values = new map[Sub, long]();
        for (Base key in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["function-signature", `deRfun identity(long value): long { return value; }
      deRfun main(): int {
        map[fn(long):long, long] values = new map[fn(long):long, long]();
        for (var[fn(long):int] key in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["existing-variable", `deRfun main(): int {
      map[int, long] values = new map[int, long]();
      long existing = 0L;
      for (existing in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["struct", `struct Pair { long x; }
      deRfun main(): int {
        map[Pair, long] values = new map[Pair, long]();
        for (var[Pair] key in values) return 1;
        return 0;
      }`, /map for-in 的键不能是 struct、union 或 span|集合的键不能是结构体/u],
    ["union", `union Number { long x; }
      deRfun main(): int {
        map[Number, long] values = new map[Number, long]();
        for (var[Number] key in values) return 1;
        return 0;
      }`, /map for-in 的键不能是 struct、union 或 span|集合的键不能是 union|集合元素不能是 union/u],
  ];
  for (const [name, source, diagnostic] of negatives) {
    const input = path.join(work, `map-for-in-${name}.obr`);
    fs.writeFileSync(input, source, "utf8");
    for (const backend of ["legacy", "zcp3"]) {
      const result = compile(input, backend, path.join(work, `${name}-${backend}.out`), 1);
      assert.match(result.stderr || result.stdout, diagnostic, `${backend} ${name} diagnostic`);
    }
  }
  console.log("map-for-in: legacy/ZCP3 key-only native execution, map[key] values, mutation rules, exact typing and aggregate rejection ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
