/* Native set[T] for-in in both legacy ZNB1 and ZCP3/ZBIN. */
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
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "set-for-in-"));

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
    sourcefile: "set-for-in-entry.ts",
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
  assert.equal(BigInt.asIntN(64, result.state.reg[0]), 0n, "legacy set for-in fixture exit code");
}

function executeZcp3(bytes) {
  const runtime = new Runtime.ZbinRuntime();
  const installed = runtime.loadExecutable(bytes, { sourceFile: "set-for-in.zbin" });
  let result;
  let slices = 0;
  do {
    result = installed.core.runSlice(3_000_000);
    slices += 1;
    assert.ok(slices <= 32, "ZCP3 set for-in fixture exceeded instruction budget");
  } while (result.kind === "yield");
  assert.equal(result.kind, "halt", `ZCP3 set for-in fault: ${JSON.stringify(result.fault)}`);
  assert.equal(BigInt.asIntN(64, installed.core.getRegister(0)), 0n, "ZCP3 set for-in fixture exit code");
}

try {
  const fixture = path.join(here, "fixtures/set-for-in.obr");
  assert.deepEqual(
    fs.readFileSync(fixture),
    fs.readFileSync(path.join(repo, "Compiler/ObrCompiler/tests/set-for-in.obr")),
    "Compiler and Toolchain set for-in fixtures must stay identical",
  );
  const legacyOutput = path.join(work, "set-for-in.bin");
  const zcp3Output = path.join(work, "set-for-in.zbin");
  compile(fixture, "legacy", legacyOutput);
  executeLegacy(fs.readFileSync(legacyOutput));
  compile(fixture, "zcp3", zcp3Output);
  executeZcp3(fs.readFileSync(zcp3Output));

  const negatives = [
    ["scalar", `deRfun main(): int {
      set[int] values = new set[int]();
      for (long value in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["enum", `enum Stage: long { First = 1 }
      deRfun main(): int {
        set[Stage] values = new set[Stage]();
        for (long value in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["pointer", `deRfun main(): int {
      set[long*] values = new set[long*]();
      for (int* value in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["class", `class Base {}
      class Sub : Base {}
      deRfun main(): int {
        set[Base] values = new set[Base]();
        for (Sub value in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["function-signature", `deRfun identity(long value): long { return value; }
      deRfun main(): int {
        set[fn(long):long] values = new set[fn(long):long]();
        for (var[fn(long):int] value in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["existing-variable", `deRfun main(): int {
      set[int] values = new set[int]();
      long existing = 0L;
      for (existing in values) return 1;
      return 0;
    }`, /for-in 变量类型和集合元素类型不一致/u],
    ["add-pointer", `deRfun main(): int {
        long first = 1L;
        int second = 2;
        set[long*] values = new set[long*]();
        values.add(&second);
        return 0;
      }`, /add 的元素类型不一致/u],
    ["subscript-pointer", `deRfun main(): int {
        int key = 2;
        long value = 3L;
        map[long*, long*] values = new map[long*, long*]();
        values[&key] = &value;
        return 0;
      }`, /下标的键类型不一致/u],
    ["list-pointer", `deRfun main(): int {
        list[long*] values = new list[long*]();
        for (int* value in values) return 1;
        return 0;
      }`, /for-in 变量类型和集合元素类型不一致/u],
    ["struct", `struct Pair { long x; }
      deRfun main(): int {
        set[Pair] values = new set[Pair]();
        for (var[Pair] value in values) return 1;
        return 0;
      }`, /set for-in 的元素不能是 struct、union 或 span/u],
    ["union", `union Number { long x; }
      deRfun main(): int {
        set[Number] values = new set[Number]();
        for (var[Number] value in values) return 1;
        return 0;
      }`, /set for-in 的元素不能是 struct、union 或 span|集合的键不能是 union|集合元素不能是 union/u],
  ];
  for (const [name, source, diagnostic] of negatives) {
    const input = path.join(work, `set-for-in-${name}.obr`);
    fs.writeFileSync(input, source, "utf8");
    for (const backend of ["legacy", "zcp3"]) {
      const result = compile(input, backend, path.join(work, `${name}-${backend}.out`), 1);
      assert.match(result.stderr || result.stdout, diagnostic, `${backend} ${name} diagnostic`);
    }
  }
  console.log("set-for-in: legacy/ZCP3 native execution, mutation rules, exact typing and aggregate rejection ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
