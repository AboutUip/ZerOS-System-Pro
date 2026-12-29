/* Numeric ++/-- on general lvalues: execute the same Obr source on legacy and ZCP3. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
assert.ok(fs.existsSync(compiler), `obrc is missing at ${compiler}; build ObrCompiler first`);
const fixture = path.join(repo, "Compiler/ObrCompiler/tests/update-lvalue.obr");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "obr-update-lvalue-"));

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const freshNativeState = State.Hardware.Cpu.freshNativeState;
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;
    `,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "update-lvalue-runtime.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { runNative, freshNativeState, ZbinRuntime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function compile(source, backend, name, expectedStatus = 0) {
  const output = path.join(work, `${name}-${backend}${backend === "zcp3" ? ".zbin" : ""}`);
  const args = [source, backend === "zcp3" ? "-zbin" : "--legacy"];
  if (backend === "legacy") args.push("-zap");
  args.push("-o", output);
  const result = spawnSync(compiler, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${backend} ${name}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  return { output, result };
}

function executeLegacy(image) {
  assert.equal(Buffer.from(image.subarray(0, 4)).toString("ascii"), "ZNB1");
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image);
  const result = runNative(freshNativeState(96n), {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)],
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 0xff; },
  }, 5000000);
  assert.equal(result.kind, "halt", "legacy program halts");
  assert.equal(result.state.reg[0], 0n, `legacy fixture failed with case ${result.state.reg[0]}`);
}

function executeZcp3(image) {
  const runtime = new ZbinRuntime();
  const installed = runtime.loadExecutable(image, { sourceFile: "update-lvalue.zbin" });
  let result;
  for (let slice = 0; slice < 64; slice += 1) {
    result = installed.core.runSlice(1000000);
    if (result.kind !== "yield") break;
  }
  assert.ok(result, "ZCP3 program produced a run result");
  assert.equal(result.kind, "halt", `ZCP3 program did not halt: ${JSON.stringify(result.fault)}`);
  assert.equal(installed.core.getRegister(0), 0n, "ZCP3 fixture returns zero");
}

function main(body, prefix = "") {
  return `#VERSION 2\n${prefix}\ndeRfun main(): int {\n${body}\nreturn 0;\n}\n`;
}

const negatives = [
  {
    name: "map-subscript",
    source: main("  map[long, long] values = new map[long, long]();\n  values[1L] = 1L;\n  values[1L]++;"),
    diagnostic: /map 下标不能用于 \+\+ 和 --/,
  },
  {
    name: "enum",
    source: main("  E value = E::A;\n  value++;", "enum E { A }"),
    diagnostic: /整数不能隐式赋给枚举/,
  },
  {
    name: "string",
    source: main("  string value = \"x\";\n  value++;"),
    diagnostic: /\+\+ 和 -- 只能用于数值/,
  },
  {
    name: "boolean",
    source: main("  boolean value = true;\n  value--;"),
    diagnostic: /\+\+ 和 -- 只能用于数值/,
  },
  {
    name: "literal",
    source: main("  1++;"),
    diagnostic: /数值左值/,
  },
  {
    name: "arithmetic-result",
    source: main("  int value = 1;\n  (value + 1)++;"),
    diagnostic: /数值左值/,
  },
  {
    name: "call-result",
    source: main("  value()++;", "deRfun value(): int { return 1; }"),
    diagnostic: /数值左值/,
  },
  {
    name: "const",
    source: main("  fixed++;", "const int fixed = 1;"),
    diagnostic: /数值左值/,
  },
  {
    name: "string-subscript",
    source: main("  string value = \"x\";\n  value[0]++;"),
    diagnostic: /数值左值/,
  },
  {
    name: "span-data",
    source: main("  var[span[byte]] bytes = span[byte](0L, 1);\n  bytes.data++;"),
    diagnostic: /span 的 \.data 和 \.count 只读/,
  },
  {
    name: "span-count",
    source: main("  var[span[byte]] bytes = span[byte](0L, 1);\n  --bytes.count;"),
    diagnostic: /span 的 \.data 和 \.count 只读/,
  },
  {
    name: "out-parameter",
    source: main("  int value = 0;\n  writeOnly(value);", "deRfun writeOnly(out int value): void { value++; }"),
    diagnostic: /out 形参只能写，不能读/,
  },
  {
    name: "map-compound-unchanged",
    source: main("  map[long, long] values = new map[long, long]();\n  values[1L] = 1L;\n  values[1L] += 1L;"),
    diagnostic: /map 下标赋值只支持 =/,
  },
  {
    name: "span-compound-legacy-only",
    source: main("  byte value = (byte)1;\n  var[span[byte]] bytes = span[byte]((long)&value, 1);\n  bytes[0] += (byte)1;"),
    diagnostic: /span 下标赋值只支持 =/,
    backends: ["legacy"],
  },
];

try {
  const legacy = compile(fixture, "legacy", "update-lvalue");
  const zap = fs.readFileSync(`${legacy.output}.zap`, "utf8");
  assert.match(zap, /vld\.64 r0, r5/, "legacy volatile update reads through vld");
  assert.match(zap, /vst\.64 r0, r5/, "legacy volatile update writes through vst");
  executeLegacy(fs.readFileSync(legacy.output));

  const zcp3 = compile(fixture, "zcp3", "update-lvalue");
  executeZcp3(fs.readFileSync(zcp3.output));

  for (const item of negatives) {
    const source = path.join(work, `${item.name}.obr`);
    fs.writeFileSync(source, item.source, "utf8");
    for (const backend of item.backends ?? ["legacy", "zcp3"]) {
      const { output, result } = compile(source, backend, item.name, 1);
      assert.match(`${result.stdout}\n${result.stderr}`, item.diagnostic, `${backend} ${item.name} diagnostic`);
      assert.equal(fs.existsSync(output), false, `${backend} ${item.name} writes no binary`);
    }
  }
  /* ZCP3 now supports compound assignment on span elements (direction B). */
  {
    const source = path.join(work, "span-compound-zcp3.obr");
    fs.writeFileSync(source, main("  byte value = (byte)1;\n  var[span[byte]] bytes = span[byte]((long)&value, 1);\n  bytes[0] += (byte)1;\n  if ((long)value != 2L) return 1;"), "utf8");
    const compiled = compile(source, "zcp3", "span-compound-zcp3", 0);
    executeZcp3(fs.readFileSync(compiled.output));
  }
  const negativeChecks = negatives.reduce((total, item) => total + (item.backends ?? ["legacy", "zcp3"]).length, 0) + 1;
  console.log(`update-lvalue: legacy + ZCP3 execution, volatile access, and ${negativeChecks} negative compiles ok`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
