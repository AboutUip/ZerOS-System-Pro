/* Numeric ++/-- on general lvalues, compiled and executed on ZCP3. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
assert.ok(fs.existsSync(compiler), `obrc is missing at ${compiler}; build ObrCompiler first`);
const fixture = path.join(repo, "Compiler/ObrCompiler/tests/update-lvalue.obr");
const require = createRequire(import.meta.url);
const zbinView = require("../Compiler/ObrLanguageTools/codecs/zbinView.js");
const work = languageTestWork("update-lvalue");

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { ZerOS as Zbin } from "./Native/ZbinRuntime";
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
const { ZbinRuntime } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

function compile(source, name, expectedStatus = 0, extra = []) {
  const output = path.join(work, `${name}.zbin`);
  const args = [source, ...extra, "-o", output];
  const result = spawnSync(compiler, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `${name}: status ${result.status}\n${result.stdout}\n${result.stderr}`,
  );
  return { output, result };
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
];

try {
  const compiled = compile(fixture, "update-lvalue", 0, ["-debug"]);
  const bytes = fs.readFileSync(compiled.output);
  executeZcp3(bytes);
  const debug = zbinView.validateZbinDebug(fs.readFileSync(`${compiled.output}.debug`), zbinView.parseZbin(bytes));
  const fixtureLines = fs.readFileSync(fixture, "utf8").split(/\r?\n/);
  const volatileLine = fixtureLines.findIndex((line) => line.includes("(*volatilePointer)++")) + 1;
  assert.ok(volatileLine > 0, "volatile update has a fixture source line");
  const update = debug.entries.filter((entry) => entry.line === volatileLine).map((entry) => entry.text);
  assert.ok(update.some((text) => /^load r\d+,r(?!63,)\d+,0,0,8,0$/.test(text)), "volatile update loads through the pointer");
  assert.ok(update.some((text) => /^store 0,r(?!63,)\d+,r\d+,0,8,0$/.test(text)), "volatile update stores through the pointer");

  for (const item of negatives) {
    const source = path.join(work, `${item.name}.obr`);
    fs.writeFileSync(source, item.source, "utf8");
    const { output, result } = compile(source, item.name, 1);
    assert.match(`${result.stdout}\n${result.stderr}`, item.diagnostic, `${item.name} diagnostic`);
    assert.equal(fs.existsSync(output), false, `${item.name} writes no binary`);
  }
  /* Compound assignment on a span element updates its backing storage. */
  {
    const source = path.join(work, "span-compound-zcp3.obr");
    fs.writeFileSync(source, main("  byte value = (byte)1;\n  var[span[byte]] bytes = span[byte]((long)&value, 1);\n  bytes[0] += (byte)1;\n  if ((long)value != 2L) return 1;"), "utf8");
    const compiled = compile(source, "span-compound-zcp3");
    executeZcp3(fs.readFileSync(compiled.output));
  }
  console.log(`update-lvalue: ZCP3 execution, volatile access, and ${negatives.length} negative compiles ok`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
