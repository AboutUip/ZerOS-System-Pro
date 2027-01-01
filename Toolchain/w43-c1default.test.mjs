/**
 * W43 C1 default-cutover compiler blockers (ZCP3/ZBIN).
 *
 * Covers the W40 audit blockers covered by the default compiler:
 * - the registered supervisor `platform` instruction
 *   for OS/query/GPU/port/font/UI lowering, including gpu doubles, UI clear/
 *   clip/unclip/present, font faces, port/board operations and UI query/rect;
 * - `obr::text::from` runtime helper and invalid scalar halt;
 * - `main(array[string])` with a five-word entry record in r1, an r61 thread header and
 *   strict UTF-8 decoding;
 * - const struct/class lowering and `for-in` over Iterable/string/array/list
 *   (including list length mutation rules) executed on ZbinRuntime/Zcp3Core;
 * - unique local symbol naming across same-signature modules;
 * - `#DYN` module imports and `obrld --dynamic/--dynamic-module` preflight with no
 *   output on failure, while strong module-0 imports still fail.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { languageTestWork } from "./obr-language-test-work.mjs";
import { captureProcessServices, processEntry } from "./obr-language-test-process.mjs";
import { compilerTool } from "./Build/CheckRuntime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const obrc = compilerTool("obrc");
const obrld = compilerTool("obrld");
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));

async function loadRuntime() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        export const Runtime = RuntimeRoot.Hardware.Cpu;
      `,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "w43-c1default-entry.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  return await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

const { Runtime } = await loadRuntime();
const fixtures = path.join(repo, "Compiler/ObrCompiler/tests");
const examples = path.join(repo, "Compiler/ObrCompiler/examples");
const libInclude = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");
const work = languageTestWork("w43-c1default");

function run(tool, args, expectedStatus = 0) {
  const result = spawnSync(tool, args, {
    cwd: work,
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  if (expectedStatus !== null) {
    assert.equal(
      result.status,
      expectedStatus,
      `${path.basename(tool)} ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result;
}
function readBytes(name) {
  return fs.readFileSync(path.join(work, name));
}
function writeUtf8(name, text) {
  fs.writeFileSync(path.join(work, name), Buffer.from(text, "utf8"));
}
function doubleBits(value) {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, value, true);
  return new DataView(buffer).getBigUint64(0, true);
}
function executeZbin(bytes, { platform, extraMappings, registers, libraries, supervisor = false } = {}) {
  const runtime = new Runtime.ZbinRuntime({
    ...(platform ? { platform } : {}),
    ...(extraMappings ? { extraMappings } : {}),
  });
  const installed = runtime.loadExecutable(bytes, { sourceFile: "w43.zbin", registers, libraries, supervisor });
  const result = installed.core.runSlice(3000000);
  return { runtime, installed, result };
}
function assertHaltZero(runResult, label) {
  const kind = runResult.result.kind;
  const r0 = runResult.installed.core.getRegister(0).toString();
  const detail = runResult.result.fault?.message ?? "";
  assert.equal(kind, "halt", `${label}: kind=${kind} r0=${r0} fault=${detail}`);
  assert.equal(r0, "0", `${label}: r0 must be 0 (kind=${kind} fault=${detail})`);
}

try {
  for (const name of ["zcp3-w43-platform.obr", "zcp3-w43-main-args.obr", "zcp3-w43-lang.obr", "zcp3main.obr", "zcp3lib.mr"]) {
    fs.copyFileSync(path.join(fixtures, name), path.join(work, name));
  }

  /* ---------------------------------------------------------------------- */
  /* 1. Supervisor platform lowering, dispatch and runtime results.         */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w43-platform.obr", "-debug", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "platform.zbin"]);
  run(obrc, ["zcp3-w43-platform.obr", "-debug", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "platform2.zbin"]);
  assert.deepEqual(readBytes("platform2.zbin"), readBytes("platform.zbin"), "W43 platform image is deterministic");
  assert.deepEqual(readBytes("platform2.zbin.debug"), readBytes("platform.zbin.debug"), "W43 platform sidecar is deterministic");
  const platformBytes = readBytes("platform.zbin");
  const platformImage = zbinView.parseZbin(platformBytes);
  assert.equal(platformImage.kindName, "executable");
  const disasmPlatform = zbinView.formatZbinText(platformBytes, readBytes("platform.zbin.debug"));
  assert.match(disasmPlatform, /:\s*platform\b/, "platform intrinsics lower to instruction 56");
  const noop = new Set(["1:8", "1:33", "5:2", "5:3", "6:1", "6:2", "6:3", "6:4"]);
  const platformCalls = [];
  const platformHook = {
    svc() { assert.fail("platform operations must not enter the Wire hook"); },
    platformCall(group, operation, args) {
      platformCalls.push([group, operation, [...args]]);
      if (group === 2n && operation === 1n) return args[0] === 3n ? 640n : 7n;
      if (group === 3n && operation === 1n) return 42n;
      if (group === 5n && operation === 1n) return 55n;
      if (group === 4n && operation >= 1n && operation <= 6n) return [77n, 88n, 123n, 21n, 23n, 22n][Number(operation) - 1];
      if (noop.has(`${group}:${operation}`)) return 0n;
      assert.fail(`unexpected platform operation ${group}:${operation}`);
    },
  };
  const denied = executeZbin(platformBytes, { platform: platformHook });
  assert.equal(denied.result.kind, "fault");
  assert.equal(denied.result.fault?.statusName, "DENIED");
  assert.deepEqual(platformCalls, [], "the user image cannot invoke the platform hook");
  const missing = executeZbin(platformBytes, { platform: { svc: platformHook.svc }, supervisor: true });
  assert.equal(missing.result.kind, "fault");
  assert.equal(missing.result.fault?.statusName, "UNSUPPORTED", "Wire cannot supply a missing platform handler");
  const platformRun = executeZbin(platformBytes, { platform: platformHook, supervisor: true });
  assertHaltZero(platformRun, "platform fixture");
  assert.deepEqual(
    platformCalls,
    [
      [2n, 1n, [1n, 8n, 0n]],
      [3n, 1n, [46n, doubleBits(1.5), doubleBits(2.5), doubleBits(3.5), doubleBits(4.5)]],
      [6n, 1n, [0x112233n, 0x80n]],
      [6n, 2n, [1n, 2n, 3n, 4n]],
      [6n, 3n, []],
      [6n, 4n, []],
      [5n, 1n, [11n, 22n, 33n]],
      [5n, 2n, [1n, 2n, 3n]],
      [5n, 3n, [4n, 5n]],
      [4n, 1n, [2n]],
      [4n, 2n, [2n, 3n]],
      [4n, 3n, [1n, 0n, 99n]],
      [4n, 4n, [2n, 1000n, 20n]],
      [4n, 6n, [2n, 1n, 2n, 1000n, 20n]],
      [4n, 5n, [2n, 1000n, 20n, 2000n, 30n]],
      [1n, 8n, []],
      [1n, 33n, [16n]],
      [2n, 1n, [3n, 0n, 0n]],
      [3n, 1n, [6n, doubleBits(17 / 255), doubleBits(0x22 / 255), doubleBits(0x33 / 255), doubleBits(255 / 255)]],
      [3n, 1n, [33n, doubleBits(1), doubleBits(2), doubleBits(3), doubleBits(4)]],
    ],
    "platform service call sequence/arguments",
  );

  writeUtf8(
    "bad-text-from.obr",
    "#VERSION 2\nimport obr.text.text;\ndeRfun main(): int {\n  array[long] a = new array[long](1);\n  a[0] = 1114112L;\n  string s = obr::text::from(a, 1L);\n  return 0;\n}\n",
  );
  run(obrc, ["bad-text-from.obr", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "bad-text-from.zbin"]);
  const badTextFrom = executeZbin(readBytes("bad-text-from.zbin"));
  assert.equal(badTextFrom.result.kind, "halt");
  assert.equal(badTextFrom.installed.core.getRegister(0), (1n << 64n) - 1n, "invalid text::from scalar halts r0=-1");

  /* ---------------------------------------------------------------------- */
  /* 2. Argument decoding and exit through the process entry record.         */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w43-main-args.obr", "-debug", "-o", "main-args.zbin"]);
  const mainArgsBytes = readBytes("main-args.zbin");
  const mainArgsImage = zbinView.parseZbin(mainArgsBytes);
  assert.equal(mainArgsImage.kindName, "executable");
  const mainArgsDisasm = zbinView.formatZbinText(mainArgsBytes, readBytes("main-args.zbin.debug"));
  assert.match(mainArgsDisasm, /:\s*load r\d+,r61,0,0,8,0/, "argv decoding reads the entry pointer from r61");

  const binding = [17n, 82n, 9n];
  function runArgs(args, corrupt) {
    const process = processEntry(args, binding);
    corrupt?.(process.memory);
    const { platform, calls } = captureProcessServices(binding, process.entry);
    const runResult = executeZbin(mainArgsBytes, {
      platform,
      registers: [0n, process.entry],
      extraMappings: [process.mapping],
    });
    const { installed } = runResult;
    assert.equal(installed.wordAt(installed.core.getRegister(61)), process.entry, "r61 records the original r1");
    return { ...runResult, calls };
  }
  const mainRun = runArgs(["prog", "\u4e2d"]);
  assertHaltZero(mainRun, "main(array[string]) fixture");
  assert.deepEqual(mainRun.calls, [[4n, 1n, 0n]], "successful argv decoding issues only Wire exit");
  assert.equal(mainRun.installed.core.getRegister(63), mainRun.installed.stackTop, "the exit path restores the stack");

  for (const [label, args, corrupt] of [
    ["invalid UTF-8", ["prog", [0xc0, 0xaf]]],
    ["oversized argc", ["prog", "\u4e2d"], (memory) => memory.writeBigUInt64LE((1n << 64n) - 1n, 64)],
  ]) {
    const badRun = runArgs(args, corrupt);
    assert.equal(badRun.result.kind, "halt", label);
    assert.equal(badRun.installed.core.getRegister(0), (1n << 64n) - 1n, `${label} halts with r0=-1`);
    assert.deepEqual(badRun.calls, [], `${label} must fail before issuing an exit service`);
  }

  /* ---------------------------------------------------------------------- */
  /* 3. const struct/class, Iterable/list/array for-in, language examples.  */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w43-lang.obr", "-debug", "-o", "lang.zbin"]);
  run(obrc, ["zcp3-w43-lang.obr", "-debug", "-o", "lang2.zbin"]);
  assert.deepEqual(readBytes("lang2.zbin"), readBytes("lang.zbin"), "W43 language fixture is deterministic");
  assertHaltZero(executeZbin(readBytes("lang.zbin")), "W43 language fixture");
  for (const example of [
    "const-struct.obr",
    "const-class.obr",
    "const-class-interface.obr",
    "for-in-mutation.obr",
    "iterable.obr",
  ]) {
    const out = `example-${example.replace(/\.obr$/, ".zbin")}`;
    run(obrc, [path.join(examples, example), "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", out]);
    assertHaltZero(executeZbin(readBytes(out)), example);
  }

  /* ---------------------------------------------------------------------- */
  /* 4. Unique local symbols for same-signature modules + array/string for-in */
  /* ---------------------------------------------------------------------- */
  writeUtf8("dup-a.obr", "deRfun helper(long x): long { return x + 1L; }\ndeRfun main(): int { return helper(1L) == 2L ? 0 : 1; }\n");
  writeUtf8("dup-b.obr", "deRfun helper(long x): long { return x + 2L; }\n");
  run(obrc, ["dup-a.obr", "dup-b.obr", "--no-zcp3-opt", "-o", "dup.zbin"]);
  const dupImage = zbinView.parseZbin(readBytes("dup.zbin"));
  const helperSymbols = dupImage.symbols.filter((symbol) => symbol.name.startsWith("helper")).map((symbol) => symbol.name);
  assert.ok(helperSymbols.length >= 2 && new Set(helperSymbols).size === helperSymbols.length, `same-signature helpers need unique symbols: ${helperSymbols.join(",")}`);
  assertHaltZero(executeZbin(readBytes("dup.zbin")), "duplicate local helper naming");

  /* ---------------------------------------------------------------------- */
  /* 5. #DYN imports and link preflight. */
  /* ---------------------------------------------------------------------- */
  const libraries = [];
  for (const [name, fn, result] of [["scale", "scaleValue", 6], ["bias", "biasValue", 9]]) {
    writeUtf8(`${name}.mr`, `#VERSION 2\ndeRfun ${fn}(): long;\n`);
    writeUtf8(`${name}.obr`, `#VERSION 2\nexport deRfun ${fn}(): long { return ${result}L; }\n`);
    run(obrc, [`${name}.obr`, "-shared", "--module-name", name, "-o", `${name}.zdll`]);
    libraries.push({ name, bytes: readBytes(`${name}.zdll`) });
  }
  writeUtf8("dynamic.obr",
    "#VERSION 2\n#DYN\nimport scale;\nimport bias;\ndeRfun main(): int { return scaleValue() + biasValue() == 15L ? 0 : 1; }\n",
  );
  run(obrc, ["dynamic.obr", "-I", ".", "-o", "dynamic-direct.zbin"]);
  run(obrc, ["dynamic.obr", "-I", ".", "-c", "-o", "dynamic.zlo"]);
  const linkArgs = ["dynamic.zlo", "--entry", "main", "--stack", "65536"];
  run(obrld, [...linkArgs, "--dynamic", "-o", "dynamic-all.zbin"]);
  run(obrld, [...linkArgs, "--dynamic-module", "scale", "--dynamic-module", "bias", "-o", "dynamic-listed.zbin"]);
  for (const output of ["dynamic-direct.zbin", "dynamic-all.zbin", "dynamic-listed.zbin"]) {
    const bytes = readBytes(output);
    const imports = zbinView.parseZbin(bytes).symbols.filter((symbol) => symbol.bindingName === "import");
    assert.deepEqual(imports.map((symbol) => `${symbol.moduleName}:${symbol.name}`).sort(), ["bias:biasValue", "scale:scaleValue"], output);
    assertHaltZero(executeZbin(bytes, { libraries }), output);
  }
  const badLink = run(obrld, [...linkArgs, "--dynamic-module", "scale", "-debug", "-o", "dynamic-bad.zbin"], 1);
  assert.match(badLink.stderr, /unresolved dynamic import/);
  assert.match(badLink.stderr, /bias/);
  assert.equal(fs.existsSync(path.join(work, "dynamic-bad.zbin")), false, "failed dynamic preflight writes no output");
  assert.equal(fs.existsSync(path.join(work, "dynamic-bad.zbin.debug")), false);

  run(obrc, ["zcp3main.obr", "-c", "-I", ".", "-o", "strong-main.zlo"]);
  const strongFail = run(obrld, ["strong-main.zlo", "--entry", "main", "--stack", "65536", "--dynamic", "-o", "strong-fail.zbin"], 1);
  assert.match(strongFail.stderr, /triple/);
  assert.equal(fs.existsSync(path.join(work, "strong-fail.zbin")), false, "unresolved strong module-0 import still fails");

  console.log(
    "w43-c1default: supervisor platform instruction (OS/query/GPU/port/font/UI), main(array[string]), " +
    "const struct/class, Iterable/list/for-in, unique symbols, #DYN imports and link preflight ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
