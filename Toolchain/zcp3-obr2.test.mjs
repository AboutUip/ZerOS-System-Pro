/**
 * C1 ZCP3/ZBIN compiler expansion regression (W28).
 *
 * Covers the opt-in `obrc -zbin` features beyond the W23 scalar slice:
 * - string literals/equality/concatenation/char boxing/subscript/sub/length,
 *   string switch and for-in;
 * - arrays (allocation, subscript/compound assignment, length, for-in) and
 *   structs (value fields, packed/union access, copies, pointer access,
 *   value parameters and aggregate returns);
 * - static locals with run-once guards and RO/DATA emission with deterministic
 *   relocations and zero-fill heap;
 * - switch (integer/string/fallthrough), goto/labels, defer/assert/panic and
 *   exact located diagnostics for unsupported constructs;
 * - registered block instructions (move/moveBytes/repeat/compare/span/scanv)
 *   with Obr-compatible guards and scanv validation fallback;
 * - the direct ZCP3 svc service-call ABI (`obr::os::svc(envelope)`) executed as
 *   a standalone observable program on W22's ZbinRuntime/Zcp3Core with a host
 *   service hook, plus linked objects/archives and debug-map checks.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const obrld = path.join(repo, "Compiler/ObrCompiler", `obrld${suffix}`);
const obrar = path.join(repo, "Compiler/ObrCompiler", `obrar${suffix}`);
const zbinTool = path.join(repo, "Compiler/ObrCompiler", `zbin-tool${suffix}`);
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld], ["obrar", obrar], ["zbin-tool", zbinTool]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const debugSidecar = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/debugSidecar.js"));

async function loadRuntime() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { ZerOS as CoreRoot } from "./Native/Zcp3Core";
        import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
        export const Core = CoreRoot.Hardware.Cpu;
        export const Runtime = RuntimeRoot.Hardware.Cpu;
      `,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
      sourcefile: "zcp3-obr2-entry.ts",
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
const libInclude = process.env.OBRC ? path.join(path.dirname(obrc), "lib") : path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "zcp3-obr2-"));

function copyFixture(name) {
  fs.copyFileSync(path.join(fixtures, name), path.join(work, name));
}
function run(tool, args, expectedStatus = 0) {
  const result = spawnSync(tool, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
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
function hex64(value) {
  return "0x" + BigInt(value).toString(16).padStart(16, "0");
}
function readU64(bytes, offset) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  return value;
}
function decodeZbinString(roBytes, offset) {
  const bytes = roBytes.subarray(offset);
  const count = Number(readU64(bytes, 0));
  const scalars = [];
  for (let index = 0; index < count; index += 1) {
    scalars.push(bytes[8 + index * 4] | (bytes[9 + index * 4] << 8) | (bytes[10 + index * 4] << 16) | (bytes[11 + index * 4] << 24));
  }
  return String.fromCodePoint(...scalars);
}
function section(image, name) {
  return image.sections.find((item) => item.name === name);
}
function symbolize(installed, symbolName) {
  const image = installed.modules[0].image;
  const symbol = image.symbols.find((item) => item.name === symbolName);
  assert.ok(symbol, `missing symbol ${symbolName}`);
  const mapping = installed.modules[0].plan.mappings.find((item) => item.sectionIndex === symbol.sectionIndex);
  assert.ok(mapping, `missing mapping for ${symbolName}`);
  return mapping.address + symbol.offset;
}
function executeZbin(bytes, sourceFile, platform, maxSlices = 64) {
  const runtime = new Runtime.ZbinRuntime(platform ? { platform } : {});
  const installed = runtime.loadExecutable(bytes, { sourceFile });
  let result;
  let slices = 0;
  for (; slices < maxSlices; slices += 1) {
    result = installed.core.runSlice(1000000);
    if (result.kind !== "yield") break;
  }
  return { runtime, installed, result, slices: slices + 1 };
}

try {
  for (const name of [
    "zcp3-full.obr", "zcp3-panic.obr", "zcp3-w30.obr", "zcp3-fn-aggregate.obr",
    "zcp3-w35.obr", "zcp3-w35-intrinsics.obr", "zcp3-w35-guest-panic.obr",
    "zcp3-w40.obr",
    "zcp3strlib.mr", "zcp3strlib.obr", "zcp3strmain.obr",
  ]) copyFixture(name);
  for (const name of ["fn-table.obr", "fail-value.obr"]) {
    fs.copyFileSync(path.join(repo, "Compiler/ObrCompiler/examples", name), path.join(work, name));
  }

  /* ---------------------------------------------------------------------- */
  /* 1. Expanded language slice -> ZBIN executable with RO/DATA and maps.   */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-full.obr", "-zbin", "-debug", "-I", memoryInclude, "-o", "full.zbin"]);
  const fullBytes = readBytes("full.zbin");
  const fullImage = zbinView.parseZbin(fullBytes);
  assert.equal(fullImage.kindName, "executable");
  assert.equal(fullImage.formatVersion, 1);
  assert.equal(fullImage.stackBytes, 65536n);
  assert.deepEqual(fullImage.sections.map((item) => item.name), ["CODE", "RO", "DATA", "STR", "SYM", "REL"]);
  assert.equal(fullImage.code.data.length % 16, 0);
  const ro = section(fullImage, "RO");
  const data = section(fullImage, "DATA");
  assert.ok(ro && ro.data.length > 0, "RODATA strings are emitted");
  assert.ok(data && data.data.length > 0, "DATA statics/heap pointer are emitted");
  assert.ok(data.memorySize > data.fileSize, "DATA zero-fill heap extends memorySize");
  assert.ok(ro.data.length >= 8 && decodeZbinString(ro.data, 0).length >= 0);
  const fullSymbols = new Map(fullImage.symbols.map((symbol) => [symbol.name, symbol]));
  const mainSymbol = fullSymbols.get("main");
  assert.ok(mainSymbol && mainSymbol.bindingName === "export");
  assert.equal(fullImage.entry, mainSymbol.offset);
  for (const helperName of [
    "__zcp3_alloc", "__zcp3_str_eq", "__zcp3_str_at", "__zcp3_char_box",
    "__zcp3_str_concat", "__zcp3_str_sub", "__zcp3_panic", "__zcp3_scanv_check",
  ]) {
    const helper = fullSymbols.get(helperName);
    assert.ok(helper, `missing runtime helper symbol ${helperName}`);
    assert.equal(helper.bindingName, "local");
    assert.equal(helper.sectionName, "CODE");
  }
  for (const dataName of [".heap.ptr", ".heap", ".panic.ptr", ".panic.len"]) {
    assert.ok(fullSymbols.has(dataName), `missing DATA symbol ${dataName}`);
    assert.equal(fullSymbols.get(dataName).sectionName, "DATA");
  }
  const fullRelocSections = new Set(fullImage.relocations.map((item) => item.sectionName));
  assert.ok(fullRelocSections.has("CODE"), "CODE relocations are present");
  assert.ok(fullRelocSections.has("DATA"), "DATA relocations are present");
  for (const relocation of fullImage.relocations) {
    assert.equal(relocation.kindName, "address");
    assert.equal(relocation.offset % 8n, 0n);
  }

  const fullSidecarBytes = readBytes("full.zbin.debug");
  assert.equal(Buffer.from(fullSidecarBytes).indexOf(0), -1);
  const fullDebug = zbinView.validateZbinDebug(fullSidecarBytes, fullImage);
  assert.equal(fullDebug.entries.length, fullImage.code.data.length / 16);
  const fullSourceLines = fs.readFileSync(path.join(work, "zcp3-full.obr"), "utf8").split(/\r?\n/);
  const assertLine = fullSourceLines.findIndex((line) => line.includes('assert arr[0] == 1L')) + 1;
  assert.ok(assertLine > 0);
  const assertEntry = zbinView.debugEntryForLine(fullDebug, assertLine);
  assert.equal(assertEntry.file, "zcp3-full.obr");
  assert.equal(assertEntry.function, "main");
  assert.match(zbinView.debugErrorLocationAtPc(fullDebug, assertEntry.pc), /file=zcp3-full\.obr function=main/);

  run(obrc, ["zcp3-full.obr", "-zbin", "-debug", "-I", memoryInclude, "-o", "full2.zbin"]);
  assert.deepEqual(readBytes("full2.zbin"), fullBytes, "expanded ZBIN executable is deterministic");
  assert.deepEqual(readBytes("full2.zbin.debug"), fullSidecarBytes, "expanded sidecar is deterministic");

  const disasmText = run(zbinTool, ["debug", "full.zbin", "--text"]).stdout;
  for (const mnemonic of ["move r0", "repeat r0", "compare r0", "span r0", "scanv r0", "svc r0"]) {
    assert.ok(disasmText.includes(mnemonic), `expanded disassembly missing ${mnemonic}`);
  }

  /* ---------------------------------------------------------------------- */
  /* 2. Execute the expanded program on ZbinRuntime/Zcp3Core with svc hook. */
  /* ---------------------------------------------------------------------- */
  const svcCalls = [];
  const fullRuntime = new Runtime.ZbinRuntime({
    platform: {
      svc(envelope, address, core) {
        const view = Buffer.from(envelope);
        const words = Array.from({ length: 12 }, (_, index) => view.readBigUInt64LE(index * 8));
        svcCalls.push({ address, words, coreRetired: core.state().retired });
        return 7n;
      },
    },
  });
  const fullInstalled = fullRuntime.loadExecutable(fullBytes, { sourceFile: "full.zbin" });
  const fullRun = fullInstalled.core.runSlice(300000);
  assert.equal(fullRun.kind, "halt", JSON.stringify(fullRun.fault));
  assert.equal(fullInstalled.core.getRegister(0), 0n);
  assert.equal(svcCalls.length, 1, "svc wrapper issued exactly one ZCP3 service call");
  assert.equal(svcCalls[0].address % 8n, 0n, "svc envelope is 8-byte aligned");
  assert.deepEqual(svcCalls[0].words, [3n, 1n, 2n, 9n, 4n, 0n, 0n, 0n, 0n, 0n, 0n, 12345n]);
  const rights = new Map(fullInstalled.memory.describeMappings().map((item) => [item.label, item]));
  assert.equal(rights.get("main:RO").writable, false);
  assert.equal(rights.get("main:DATA").writable, true);
  assert.equal(rights.get("main:CODE").executable, true);

  /* ---------------------------------------------------------------------- */
  /* 3. Panic/assert failure halts with r0=-1 and observable message DATA.  */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-panic.obr", "-zbin", "-debug", "-o", "panic.zbin"]);
  const panicBytes = readBytes("panic.zbin");
  const panicImage = zbinView.parseZbin(panicBytes);
  const panicDebug = zbinView.validateZbinDebug(readBytes("panic.zbin.debug"), panicImage);
  const panicLine = fs.readFileSync(path.join(work, "zcp3-panic.obr"), "utf8").split(/\r?\n/).findIndex((line) => line.includes("assert")) + 1;
  assert.equal(zbinView.debugEntryForLine(panicDebug, panicLine).function, "main");
  const panicRuntime = new Runtime.ZbinRuntime();
  const panicInstalled = panicRuntime.loadExecutable(panicBytes, { sourceFile: "panic.zbin" });
  const panicRun = panicInstalled.core.runSlice(10000);
  assert.equal(panicRun.kind, "halt");
  assert.equal(panicInstalled.core.getRegister(0), (1n << 64n) - 1n);
  const panicPtrAddress = symbolize(panicInstalled, ".panic.ptr");
  const panicLenAddress = symbolize(panicInstalled, ".panic.len");
  const panicMessageAddress = readU64(panicInstalled.readMemory(panicPtrAddress, 8), 0);
  const panicMessageLength = readU64(panicInstalled.readMemory(panicLenAddress, 8), 0);
  const messageHeader = panicInstalled.readMemory(panicMessageAddress, 8);
  const messageCount = readU64(messageHeader, 0);
  assert.equal(messageCount, panicMessageLength);
  const messageBytes = panicInstalled.readMemory(panicMessageAddress, 8 + Number(messageCount) * 4);
  const messageText = decodeZbinString(messageBufferForDecode(messageBytes), 0);
  assert.ok(messageText.includes("zcp3-panic.obr:3: assert failed: boom"), messageText);

  /* ---------------------------------------------------------------------- */
  /* 4. Objects/archive/link with RO/DATA/statics/helpers across objects.   */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3strlib.obr", "-c", "-zbin", "-debug", "-I", ".", "-o", "strlib.zlo"]);
  run(obrc, ["zcp3strmain.obr", "-c", "-zbin", "-debug", "-I", ".", "-o", "strmain.zlo"]);
  const strlibObject = zbinView.parseZbin(readBytes("strlib.zlo"));
  const strmainObject = zbinView.parseZbin(readBytes("strmain.zlo"));
  assert.equal(strlibObject.kindName, "object");
  assert.equal(strmainObject.kindName, "object");
  assert.ok(strlibObject.sections.some((item) => item.name === "RO"));
  assert.ok(strlibObject.sections.some((item) => item.name === "DATA"));
  assert.ok(strlibObject.symbols.some((symbol) => symbol.name === "tick" && symbol.bindingName === "export"));
  assert.ok(strlibObject.symbols.some((symbol) => symbol.name === "label" && symbol.bindingName === "export"));
  const strlibRelocSections = new Set(strlibObject.relocations.map((item) => item.sectionName));
  assert.ok(strlibRelocSections.has("CODE") && strlibRelocSections.has("DATA"));
  assert.equal(zbinView.validateZbinDebug(readBytes("strlib.zlo.debug"), strlibObject).kind, 4);
  assert.equal(zbinView.validateZbinDebug(readBytes("strmain.zlo.debug"), strmainObject).kind, 4);

  run(obrar, ["r", "strlib.zla", "strlib.zlo", "--zbin", "--sort", "name"]);
  run(obrar, ["r", "strlib2.zla", "strlib.zlo", "--zbin", "--sort", "name"]);
  assert.deepEqual(readBytes("strlib2.zla"), readBytes("strlib.zla"), "ZBIN string archive deterministic");
  run(obrar, ["t", "strlib.zla"]);
  run(obrld, ["strmain.zlo", "strlib.zla", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "strlen.zbin"]);
  run(obrld, ["strmain.zlo", "strlib.zla", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "strlen2.zbin"]);
  const strLinkBytes = readBytes("strlen.zbin");
  assert.deepEqual(readBytes("strlen2.zbin"), strLinkBytes, "ZBIN string link deterministic");
  const strLinked = zbinView.parseZbin(strLinkBytes);
  assert.equal(strLinked.kindName, "executable");
  const strLinkedDebug = zbinView.validateZbinDebug(readBytes("strlen.zbin.debug"), strLinked);
  const strMainSource = fs.readFileSync(path.join(work, "zcp3strmain.obr"), "utf8").split(/\r?\n/);
  const strMainLine = strMainSource.findIndex((line) => line.includes('if (tick() != 107L)')) + 1;
  const strMainEntry = zbinView.debugEntryForLine(strLinkedDebug, strMainLine);
  assert.equal(strMainEntry.file, "zcp3strmain.obr");
  assert.equal(strMainEntry.function, "main");
  const linkedRelocSections = new Set(strLinked.relocations.map((item) => item.sectionName));
  assert.ok(linkedRelocSections.has("CODE") && linkedRelocSections.has("DATA"));
  assert.ok(strLinked.symbols.every((symbol) => symbol.bindingName !== "import"));
  const strRuntime = new Runtime.ZbinRuntime();
  const strInstalled = strRuntime.loadExecutable(strLinkBytes, { sourceFile: "strlen.zbin" });
  const strRun = strInstalled.core.runSlice(200000);
  assert.equal(strRun.kind, "halt", JSON.stringify(strRun.fault));
  assert.equal(strInstalled.core.getRegister(0), 0n);

  /* ---------------------------------------------------------------------- */
  /* 5. W30: float/double, function pointers/@Fails, try/fail, list,        */
  /*    struct arrays; real examples; legacy default byte-identical check.  */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w30.obr", "-zbin", "-debug", "-I", memoryInclude, "-o", "w30.zbin"]);
  const w30Bytes = readBytes("w30.zbin");
  const w30Image = zbinView.parseZbin(w30Bytes);
  assert.equal(w30Image.kindName, "executable");
  const w30Debug = zbinView.validateZbinDebug(readBytes("w30.zbin.debug"), w30Image);
  const w30Symbols = new Map(w30Image.symbols.map((symbol) => [symbol.name, symbol]));
  for (const helperName of [
    "__zcp3_alloc", "__zcp3_fail_make", "__zcp3_fail_wrap", "__zcp3_fcmp", "__zcp3_list_push",
  ]) {
    const helper = w30Symbols.get(helperName);
    assert.ok(helper, `missing W30 runtime helper ${helperName}`);
    assert.equal(helper.sectionName, "CODE");
    assert.ok(helper.offset > 0n, `${helperName} must be above the null sentinel`);
  }
  for (const fnName of ["add", "mul", "maxOf", "apply", "runTable", "guarded", "invoke", "parse", "twice", "main"]) {
    const fn = w30Symbols.get(fnName);
    assert.ok(fn, `missing W30 function ${fnName}`);
    assert.ok(fn.offset > 0n, `${fnName} must not live at code address 0 (null fn pointer)`);
  }
  const w30Lines = fs.readFileSync(path.join(work, "zcp3-w30.obr"), "utf8").split(/\r?\n/);
  const w30Line = w30Lines.findIndex((line) => line.includes("sum != 10L + 11L")) + 1;
  assert.ok(w30Line > 0);
  const w30Site = zbinView.debugEntryForLine(w30Debug, w30Line);
  assert.equal(w30Site.file, "zcp3-w30.obr");
  assert.equal(w30Site.function, "main");
  const w30Disasm = run(zbinTool, ["debug", "w30.zbin", "--text"]).stdout;
  for (const mnemonic of [
    "fadd r0", "fsub r0", "fmul r0", "fdiv r0", "flt r10", "itof r0", "ftoi r0", "call r62",
  ]) {
    assert.ok(w30Disasm.includes(mnemonic), `W30 disassembly missing ${mnemonic}`);
  }
  assert.match(w30Disasm, /#0 codeOffset=0x0+ pc=0x0+ .*: nop/, "code address 0 is reserved for null fn pointer");
  run(obrc, ["zcp3-w30.obr", "-zbin", "-debug", "-I", memoryInclude, "-o", "w30b.zbin"]);
  assert.deepEqual(readBytes("w30b.zbin"), w30Bytes, "W30 executable deterministic");
  assert.deepEqual(readBytes("w30b.zbin.debug"), readBytes("w30.zbin.debug"), "W30 sidecar deterministic");
  const w30Runtime = new Runtime.ZbinRuntime();
  const w30Installed = w30Runtime.loadExecutable(w30Bytes, { sourceFile: "w30.zbin" });
  const w30Run = w30Installed.core.runSlice(400000);
  assert.equal(w30Run.kind, "halt", JSON.stringify(w30Run.fault));
  assert.equal(w30Installed.core.getRegister(0), 0n, "W30 runtime program returns 0");

  /* Aggregate fn parameters/returns use the direct-call ZCP3 ABI. */
  run(obrc, ["zcp3-fn-aggregate.obr", "-zbin", "-debug", "-o", "fn-aggregate.zbin"]);
  const aggregateBytes = readBytes("fn-aggregate.zbin");
  const aggregateImage = zbinView.parseZbin(aggregateBytes);
  zbinView.validateZbinDebug(readBytes("fn-aggregate.zbin.debug"), aggregateImage);
  run(obrc, ["zcp3-fn-aggregate.obr", "-zbin", "-debug", "-o", "fn-aggregate-b.zbin"]);
  assert.deepEqual(readBytes("fn-aggregate-b.zbin"), aggregateBytes, "aggregate fn executable deterministic");
  assert.deepEqual(readBytes("fn-aggregate-b.zbin.debug"), readBytes("fn-aggregate.zbin.debug"),
    "aggregate fn sidecar deterministic");
  const aggregateRun = executeZbin(aggregateBytes, "fn-aggregate.zbin");
  assert.equal(aggregateRun.result.kind, "halt", JSON.stringify(aggregateRun.result.fault));
  assert.equal(aggregateRun.installed.core.getRegister(0), 0n,
    "aggregate fn parameters/returns match direct calls at runtime");

  for (const example of ["fn-table.obr", "fail-value.obr"]) {
    const outName = example.replace(/\.obr$/, ".zbin");
    run(obrc, [example, "-zbin", "-debug", "-o", outName]);
    const exampleBytes = readBytes(outName);
    const exampleImage = zbinView.parseZbin(exampleBytes);
    assert.equal(exampleImage.kindName, "executable");
    zbinView.validateZbinDebug(readBytes(`${outName}.debug`), exampleImage);
    run(obrc, [example, "-zbin", "-debug", "-o", `b-${outName}`]);
    assert.deepEqual(readBytes(`b-${outName}`), exampleBytes, `${example} deterministic`);
    const runtime = new Runtime.ZbinRuntime();
    const installed = runtime.loadExecutable(exampleBytes, { sourceFile: outName });
    const result = installed.core.runSlice(400000);
    assert.equal(result.kind, "halt", `${example}: ${JSON.stringify(result.fault)}`);
    assert.equal(installed.core.getRegister(0), 0n, `${example} returns 0`);
  }

  /* ---------------------------------------------------------------------- */
  /* 5b. W35: classes/interfaces/virtual dispatch/constructors/destructors, */
  /*     span/map/set, aggregate lists, async/await, memory::scan/spread,  */
  /*     low-level obr::zcp3 intrinsics/atomics/queue/svc, --guest-panic.  */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w35.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-o", "w35.zbin"]);
  const w35Bytes = readBytes("w35.zbin");
  const w35Image = zbinView.parseZbin(w35Bytes);
  assert.equal(w35Image.kindName, "executable");
  const w35Debug = zbinView.validateZbinDebug(readBytes("w35.zbin.debug"), w35Image);
  const w35Lines = fs.readFileSync(path.join(work, "zcp3-w35.obr"), "utf8").split(/\r?\n/);
  const w35Line = w35Lines.findIndex((line) => line.includes("if (got.a != 3L || got.b != 4L)")) + 1;
  assert.ok(w35Line > 0, "W35 fixture aggregate list check line not found");
  const w35Site = zbinView.debugEntryForLine(w35Debug, w35Line);
  assert.equal(w35Site.file, "zcp3-w35.obr");
  assert.equal(w35Site.function, "main");
  run(obrc, ["zcp3-w35.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-o", "w35b.zbin"]);
  assert.deepEqual(readBytes("w35b.zbin"), w35Bytes, "W35 executable deterministic");
  assert.deepEqual(readBytes("w35b.zbin.debug"), readBytes("w35.zbin.debug"), "W35 sidecar deterministic");
  const w35Disasm = run(zbinTool, ["debug", "w35.zbin", "--text"]).stdout;
  for (const mnemonic of [
    "move r0", "repeat r0", "span r0", "locate r0", "compare r0", "scan r0", "scanv r0",
    "vector r0", "yield", "call r62",
  ]) {
    assert.ok(w35Disasm.includes(mnemonic), `W35 disassembly missing ${mnemonic}`);
  }
  const w35Run = executeZbin(w35Bytes, "w35.zbin");
  assert.equal(w35Run.result.kind, "halt", `W35 fault: ${w35Run.result.fault?.message ?? w35Run.result.kind}`);
  assert.equal(w35Run.installed.core.getRegister(0), 0n, "W35 runtime program returns 0");

  run(obrc, ["zcp3-w35-intrinsics.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-o", "w35-intr.zbin"]);
  const intrBytes = readBytes("w35-intr.zbin");
  const intrImage = zbinView.parseZbin(intrBytes);
  assert.equal(intrImage.kindName, "executable");
  const intrDebug = zbinView.validateZbinDebug(readBytes("w35-intr.zbin.debug"), intrImage);
  const intrLines = fs.readFileSync(path.join(work, "zcp3-w35-intrinsics.obr"), "utf8").split(/\r?\n/);
  const intrLine = intrLines.findIndex((line) => line.includes("if (obr::zcp3::locate((long)&a, 16L, 90L, 1L) != 3L)")) + 1;
  assert.ok(intrLine > 0, "W35 intrinsics locate line not found");
  const intrSite = zbinView.debugEntryForLine(intrDebug, intrLine);
  assert.equal(intrSite.file, "zcp3-w35-intrinsics.obr");
  assert.equal(intrSite.function, "main");
  run(obrc, ["zcp3-w35-intrinsics.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-o", "w35-intr-b.zbin"]);
  assert.deepEqual(readBytes("w35-intr-b.zbin"), intrBytes, "W35 intrinsics executable deterministic");
  assert.deepEqual(readBytes("w35-intr-b.zbin.debug"), readBytes("w35-intr.zbin.debug"), "W35 intrinsics sidecar deterministic");
  const intrDisasm = run(zbinTool, ["debug", "w35-intr.zbin", "--text"]).stdout;
  for (const mnemonic of [
    "movev r0", "locate r0", "spread r0", "transcode r0", "vector r0", "cas r0", "fetchadd r0",
    "submit r0", "complete r0", "waitany r0", "svc r0", "yield", "trapset ", "trapret ", "halt",
  ]) {
    assert.ok(intrDisasm.includes(mnemonic), `W35 intrinsics disassembly missing ${mnemonic}`);
  }
  const intrSvcCalls = [];
  const intrQueueCalls = [];
  const intrPlatform = {
    svc(envelope, address, core) {
      intrSvcCalls.push({ envelope: Buffer.from(envelope), address, retired: core.state().retired });
      return 7n;
    },
    queue: {
      submit(binding, envelopes) {
        intrQueueCalls.push(`submit:${String(binding)}:${String(envelopes.length)}`);
        return envelopes.length;
      },
      complete(binding, queue, capacity) {
        intrQueueCalls.push(`complete:${String(binding)}:${String(queue)}:${String(capacity)}`);
        return [new Uint8Array(64).fill(9)];
      },
      waitAny(items, deadline) {
        intrQueueCalls.push(`waitAny:${String(items.length)}:${String(deadline)}`);
        return 0;
      },
    },
  };
  const intrRun = executeZbin(intrBytes, "w35-intr.zbin", intrPlatform);
  assert.equal(intrRun.result.kind, "halt", `W35 intrinsics fault: ${intrRun.result.fault?.message ?? intrRun.result.kind}`);
  assert.equal(intrRun.installed.core.getRegister(0), 0n, "W35 intrinsics runtime program returns 0");
  assert.deepEqual(intrQueueCalls, ["submit:9:1", "complete:9:2:1", "waitAny:1:33"]);
  assert.equal(intrSvcCalls.length, 1, "W35 intrinsics issued one svc");
  assert.equal(intrSvcCalls[0].address % 8n, 0n, "W35 intrinsics svc envelope aligned");
  assert.deepEqual(
    Array.from({ length: 12 }, (_, index) => readU64(intrSvcCalls[0].envelope, index * 8)),
    [7n, 1n, 2n, 3n, 4n, 5n, 0n, 0n, 12345n, 0n, 0n, 0n],
  );

  run(obrc, ["zcp3-w35-guest-panic.obr", "-zbin", "--guest-panic", "-debug", "-o", "w35-panic-guest.zbin"]);
  const guestPanicBytes = readBytes("w35-panic-guest.zbin");
  const guestPanicImage = zbinView.parseZbin(guestPanicBytes);
  assert.equal(guestPanicImage.kindName, "executable");
  const guestPanicDebug = zbinView.validateZbinDebug(readBytes("w35-panic-guest.zbin.debug"), guestPanicImage);
  const guestPanicLine = fs.readFileSync(path.join(work, "zcp3-w35-guest-panic.obr"), "utf8")
    .split(/\r?\n/).findIndex((line) => line.includes('panic("boom")')) + 1;
  assert.equal(zbinView.debugEntryForLine(guestPanicDebug, guestPanicLine).file, "zcp3-w35-guest-panic.obr");
  run(obrc, ["zcp3-w35-guest-panic.obr", "-zbin", "--guest-panic", "-debug", "-o", "w35-panic-guest-b.zbin"]);
  assert.deepEqual(readBytes("w35-panic-guest-b.zbin"), guestPanicBytes, "W35 guest panic deterministic");
  assert.deepEqual(readBytes("w35-panic-guest-b.zbin.debug"), readBytes("w35-panic-guest.zbin.debug"), "W35 guest panic sidecar deterministic");
  const guestPanicDisasm = run(zbinTool, ["debug", "w35-panic-guest.zbin", "--text"]).stdout;
  assert.equal((guestPanicDisasm.match(/:\s*svc r0/g) ?? []).length, 2, "guest panic emits write + exit svc");
  const guestSvcCalls = [];
  const guestPlatform = {
    svc(envelope, address) {
      guestSvcCalls.push({ envelope: Buffer.from(envelope), address });
      return 0n;
    },
  };
  const guestRun = executeZbin(guestPanicBytes, "w35-panic-guest.zbin", guestPlatform);
  assert.equal(guestRun.result.kind, "halt", `W35 guest panic fault: ${guestRun.result.fault?.message ?? guestRun.result.kind}`);
  assert.equal(guestRun.installed.core.getRegister(0), (1n << 64n) - 1n);
  assert.equal(guestSvcCalls.length, 2, "guest panic issued write + exit svc calls");
  const writeEnv = Array.from({ length: 12 }, (_, index) => readU64(guestSvcCalls[0].envelope, index * 8));
  assert.equal(guestSvcCalls[0].address % 8n, 0n);
  assert.deepEqual(writeEnv.slice(0, 6), [1n, 1n, 0n, 1n, 8n, 2n]);
  assert.equal(writeEnv[7], 1n, "write envelope carries one iovec");
  assert.equal(writeEnv[8], 0n);
  assert.equal(writeEnv[9], 0n);
  assert.equal(writeEnv[10], 0n);
  assert.equal(writeEnv[11], 0n);
  const writeIovec = guestRun.installed.readMemory(writeEnv[6], 16);
  const writeAddr = readU64(writeIovec, 0);
  const writeLen = Number(readU64(writeIovec, 8));
  assert.equal(writeLen, 32, "panic message raw byte length");
  const writeBytes = guestRun.installed.readMemory(writeAddr, writeLen);
  assert.equal(Buffer.from(writeBytes).indexOf(0), -1, "panic raw UTF-8 bytes contain no NUL");
  const writeText = Buffer.from(writeBytes).toString("utf8");
  assert.ok(writeText.endsWith("boom"), `guest panic message: ${writeText}`);
  assert.ok(writeText.includes("zcp3-w35-guest-panic.obr:3:"), `guest panic location: ${writeText}`);
  const exitEnv = Array.from({ length: 12 }, (_, index) => readU64(guestSvcCalls[1].envelope, index * 8));
  assert.equal(guestSvcCalls[1].address % 8n, 0n);
  assert.deepEqual(exitEnv.slice(0, 6), [1n, 1n, 0n, 2n, 4n, 0n]);
  assert.equal(exitEnv[7], 1n, "exit envelope carries one iovec");
  const exitIovec = guestRun.installed.readMemory(exitEnv[6], 16);
  const exitAddr = readU64(exitIovec, 0);
  assert.equal(Number(readU64(exitIovec, 8)), 8);
  assert.equal(readU64(guestRun.installed.readMemory(exitAddr, 8), 0), 255n, "guest panic exit code 255");

  run(obrc, ["zcp3-w35-guest-panic.obr", "-zbin", "-debug", "-o", "w35-panic-plain.zbin"]);
  const plainPanicBytes = readBytes("w35-panic-plain.zbin");
  assert.notDeepEqual(plainPanicBytes, guestPanicBytes, "--guest-panic changes panic ABI");
  const plainPanicDisasm = run(zbinTool, ["debug", "w35-panic-plain.zbin", "--text"]).stdout;
  assert.equal((plainPanicDisasm.match(/:\s*svc r0/g) ?? []).length, 0, "plain panic emits no svc");
  const plainSvcCalls = [];
  const plainRun = executeZbin(plainPanicBytes, "w35-panic-plain.zbin", {
    svc(envelope, address) { plainSvcCalls.push({ envelope, address }); return 0n; },
  });
  assert.equal(plainRun.result.kind, "halt");
  assert.equal(plainRun.installed.core.getRegister(0), (1n << 64n) - 1n);
  assert.equal(plainSvcCalls.length, 0, "plain panic does not issue svc");

  /* ---------------------------------------------------------------------- */
  /* 5c. W40: __zap__ canonical lines, union/aggregate elements, aggregate */
  /*     interface/virtual dispatch, >8 argument words, float relations,   */
  /*     software memory clock/metric and overflow-safe memory::scanv.     */
  /* ---------------------------------------------------------------------- */
  run(obrc, ["zcp3-w40.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-o", "w40.zbin"]);
  const w40Bytes = readBytes("w40.zbin");
  const w40Image = zbinView.parseZbin(w40Bytes);
  assert.equal(w40Image.kindName, "executable");
  const w40Debug = zbinView.validateZbinDebug(readBytes("w40.zbin.debug"), w40Image);
  const w40Lines = fs.readFileSync(path.join(work, "zcp3-w40.obr"), "utf8").split(/\r?\n/);
  const w40StoreLine = w40Lines.findIndex((line) => line.includes("if (zapStore((long)&cell) != 0L")) + 1;
  const w40StoreSite = zbinView.debugEntryForLine(w40Debug, w40StoreLine);
  assert.equal(w40StoreSite.file, "zcp3-w40.obr");
  assert.equal(w40StoreSite.function, "main");
  run(obrc, ["zcp3-w40.obr", "-zbin", "-debug", "-I", libInclude, "-I", memoryInclude, "-o", "w40b.zbin"]);
  assert.deepEqual(readBytes("w40b.zbin"), w40Bytes, "W40 executable deterministic");
  assert.deepEqual(readBytes("w40b.zbin.debug"), readBytes("w40.zbin.debug"), "W40 sidecar deterministic");
  const w40Disasm = run(zbinTool, ["debug", "w40.zbin", "--text"]).stdout;
  for (const mnemonic of ["nop", "store 0,r1", "scanv r0", "flt r10", "locate r0"]) {
    assert.ok(w40Disasm.includes(mnemonic), `W40 disassembly missing ${mnemonic}`);
  }
  const w40Run = executeZbin(w40Bytes, "w40.zbin");
  assert.equal(w40Run.result.kind, "halt", `W40 fault: ${w40Run.result.fault?.message ?? w40Run.result.kind}`);
  assert.equal(w40Run.installed.core.getRegister(0), 0n, "W40 runtime program returns 0");

  /* Archive member debug sidecar: member source locations survive obrar/obrld. */
  run(obrar, ["r", "strlibdbg.zla", "strlib.zlo", "--zbin", "--debug", "--sort", "name"]);
  run(obrar, ["r", "strlibdbg2.zla", "strlib.zlo", "--zbin", "--debug", "--sort", "name"]);
  assert.deepEqual(readBytes("strlibdbg2.zla"), readBytes("strlibdbg.zla"), "W40 archive deterministic");
  assert.deepEqual(readBytes("strlibdbg2.zla.debug"), readBytes("strlibdbg.zla.debug"), "W40 archive debug sidecar deterministic");
  assert.equal(Buffer.from(readBytes("strlibdbg.zla.debug")).indexOf(0), -1, "archive sidecar text has no NUL");
  run(obrld, ["strmain.zlo", "strlibdbg.zla", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "strdbg.zbin"]);
  const strdbgImage = zbinView.parseZbin(readBytes("strdbg.zbin"));
  const strdbgDebug = zbinView.validateZbinDebug(readBytes("strdbg.zbin.debug"), strdbgImage);
  assert.ok(strdbgDebug.entries.some((entry) => entry.file === "zcp3strlib.obr" && entry.line > 0 && entry.function === "tick"),
    "linked debug sidecar carries archive member source mapping");
  /* Corrupt archive sidecar is rejected by obrld -debug, not silently ignored. */
  const badArchiveSidecar = Buffer.from(readBytes("strlibdbg.zla.debug"));
  fs.writeFileSync(path.join(work, "bad-archive.zla"), readBytes("strlibdbg.zla"));
  fs.writeFileSync(path.join(work, "bad-archive.zla.debug"), badArchiveSidecar.subarray(0, 20));
  run(obrld, ["strmain.zlo", "bad-archive.zla", "-zbin", "--entry", "main", "--stack", "65536", "-debug", "-o", "bad-archive.zbin"], 1);

  /* Shared image: deterministic output and read-only CODE/RO plan. */
  writeUtf8("w40lib.obr", "#VERSION 2\nimport memory;\nexport deRfun libVal(): long { static long v = 7L; return v; }\n");
  run(obrc, ["w40lib.obr", "-zbin", "-shared", "-debug", "-I", memoryInclude, "-o", "w40lib.zbin"]);
  const libBytes = readBytes("w40lib.zbin");
  const libImage = zbinView.parseZbin(libBytes);
  assert.equal(libImage.kindName, "shared");
  const libInspect = w40Run.runtime.inspect(libBytes, { role: "library", moduleName: "w40lib" });
  assert.equal(libInspect.plan.readonlyImage, true);
  assert.ok(libInspect.plan.mappings.every((mapping) => !mapping.writable || !mapping.executable));
  assert.equal(libInspect.plan.mappings.some((mapping) => mapping.name === "CODE" && mapping.writable === false), true);
  assert.equal(libInspect.plan.mappings.some((mapping) => mapping.name === "DATA" && mapping.writable === true), true);
  run(obrc, ["w40lib.obr", "-zbin", "-shared", "-I", memoryInclude, "-o", "w40lib2.zbin"]);
  assert.deepEqual(readBytes("w40lib2.zbin"), libBytes, "shared library deterministic");

  /* Legacy default output remains non-ZBIN and byte-identical across runs. */
  for (const [fixture, label] of [["zcp3-full.obr", "full"], ["zcp3-w30.obr", "w30"]]) {
    run(obrc, [fixture, "--legacy", "-debug", "-I", memoryInclude, "-o", `legacy-${label}.bin`]);
    run(obrc, [fixture, "--legacy", "-debug", "-I", memoryInclude, "-o", `legacy-${label}-b.bin`]);
    assert.deepEqual(readBytes(`legacy-${label}-b.bin`), readBytes(`legacy-${label}.bin`),
      `legacy ${label} output byte-identical`);
    const legacyMagic = readBytes(`legacy-${label}.bin`).subarray(0, 4).toString("ascii");
    assert.ok(legacyMagic === "ZPB1" || legacyMagic === "ZNB1", `legacy ${label} magic changed: ${legacyMagic}`);
  }

  /* ---------------------------------------------------------------------- */
  /* 6. Runtime OOB/guards halt with r0=-1; located compile negatives.      */
  /* ---------------------------------------------------------------------- */
  writeUtf8("oob.obr", "deRfun main(): int {\n  array[long] a = new array[long](2);\n  return (int)a[5];\n}\n");
  run(obrc, ["oob.obr", "-zbin", "-o", "oob.zbin"]);
  const oobRuntime = new Runtime.ZbinRuntime();
  const oobInstalled = oobRuntime.loadExecutable(readBytes("oob.zbin"), { sourceFile: "oob.zbin" });
  const oobRun = oobInstalled.core.runSlice(10000);
  assert.equal(oobRun.kind, "halt");
  assert.equal(oobInstalled.core.getRegister(0), (1n << 64n) - 1n);

  const negatives = [
    {
      file: "bad-zap.obr",
      source: "deRfun main(): int {\n  __zap__ {\n    place r1, 20\n  }\n  return 0;\n}\n",
      pattern: /bad-zap\.obr:3: main: ZCP3 backend: __zap__: ZCP3 UnknownOpcode/,
      args: ["-zbin"],
    },
    {
      file: "bad-union-key.obr",
      source: "union U { long x; }\ndeRfun main(): int {\n  map[U, long] m = new map[U, long]();\n  return 0;\n}\n",
      pattern: /bad-union-key\.obr:3: main:/,
      args: ["-zbin"],
    },
    {
      file: "bad-zap-short.obr",
      source: "import obr.zcp3;\ndeRfun main(): int {\n  __zap__ {\n    const r1,0,0,0,0\n  }\n  return 0;\n}\n",
      pattern: /bad-zap-short\.obr:4: main: ZCP3 backend: __zap__: ZCP3 InvalidAsmSyntax/,
      args: ["-zbin", "-I", libInclude],
    },
    {
      file: "bad-fn-struct-arg.obr",
      source: "struct Pair { long a; long b; }\nstruct Other { long a; long b; }\ndeRfun take(Pair p): long { return p.a + p.b; }\ndeRfun main(): int {\n  var[fn(Pair):long] f = &take;\n  Other value;\n  f(value);\n  return 0;\n}\n",
      pattern: /函数指针调用的实参类型不一致/,
      args: ["-zbin"],
    },
    {
      file: "bad-fn-union-arg.obr",
      source: "union Left { long value; }\nunion Right { long value; }\ndeRfun take(Left v): long { return v.value; }\ndeRfun main(): int {\n  var[fn(Left):long] f = &take;\n  Right value;\n  f(value);\n  return 0;\n}\n",
      pattern: /函数指针调用的实参类型不一致/,
      args: ["-zbin"],
    },
    {
      file: "bad-fn-span-arg.obr",
      source: "deRfun take(span[long] values): long { return values.count; }\ndeRfun main(): int {\n  var[fn(span[long]):long] f = &take;\n  span[byte] value = span[byte](0L, 0L);\n  f(value);\n  return 0;\n}\n",
      pattern: /函数指针调用的实参类型不一致/,
      args: ["-zbin"],
    },
    {
      file: "bad-fn-struct-signature.obr",
      source: "struct Pair { long a; long b; }\nstruct Other { long a; long b; }\ndeRfun take(Pair p): long { return p.a + p.b; }\ndeRfun main(): int {\n  var[fn(Other):long] f = &take;\n  return 0;\n}\n",
      pattern: /赋给/,
      args: ["-zbin"],
    },
    {
      file: "bad-fn-span-signature.obr",
      source: "deRfun take(span[long] values): long { return values.count; }\ndeRfun main(): int {\n  var[fn(span[byte]):long] f = &take;\n  return 0;\n}\n",
      pattern: /赋给/,
      args: ["-zbin"],
    },
    {
      file: "bad-fn-struct-return-signature.obr",
      source: "struct Pair { long a; long b; }\nstruct Other { long a; long b; }\ndeRfun make(): Pair { Pair value; return value; }\ndeRfun main(): int {\n  var[fn():Other] f = &make;\n  return 0;\n}\n",
      pattern: /赋给/,
      args: ["-zbin"],
    },
    {
      file: "bad-fn-span-return-signature.obr",
      source: "deRfun make(span[long] values): span[long] { return values; }\ndeRfun main(): int {\n  var[fn(span[long]):span[byte]] f = &make;\n  return 0;\n}\n",
      pattern: /赋给/,
      args: ["-zbin"],
    },
  ];
  for (const item of negatives) {
    writeUtf8(item.file, item.source);
    const out = item.file.replace(/\.obr$/, ".bin");
    const result = run(obrc, [item.file, ...item.args, "-o", out], 1);
    assert.match(result.stderr, item.pattern, `${item.file}: ${result.stderr}`);
    assert.equal(fs.existsSync(path.join(work, out)), false, `${item.file} wrote output despite failure`);
  }

  /* Legacy keeps its explicit aggregate fn-signature rejection. */
  const legacyAggregateFns = [
    ["struct", "struct Pair { long a; long b; }", "Pair", "value.a + value.b"],
    ["packed-struct", "@Packed struct Wire { byte tag; short code; }", "Wire", "(long)value.tag"],
    ["union", "union Bits { long whole; int low; }", "Bits", "value.whole"],
    ["span", "", "span[long]", "value.count"],
  ];
  for (const [label, declaration, type, resultExpr] of legacyAggregateFns) {
    const file = `legacy-fn-${label}.obr`;
    writeUtf8(file, `${declaration}\ndeRfun take(${type} value): long { return ${resultExpr}; }\n` +
      `deRfun main(): int {\n  var[fn(${type}):long] f = &take;\n  return 0;\n}\n`);
    const out = `legacy-fn-${label}.bin`;
    const result = run(obrc, [file, "--legacy", "-o", out], 1);
    assert.match(result.stderr, /fn 的签名只接受单字类型/, `${file}: ${result.stderr}`);
    assert.equal(fs.existsSync(path.join(work, out)), false, `${file} wrote output despite legacy rejection`);
  }

  console.log(
    "zcp3-obr2: strings/arrays/structs/statics/RO+DATA/switch/goto/for-in/defer/assert/panic/" +
    "block instructions/svc ABI + float/double/fnptr+aggregate-fn/@Fails/try-fail/list/struct arrays/" +
    "classes/interfaces/virtual/ctor+dtor/span/map/set/aggregate-list/async/scan+spread/" +
    "low-level intrinsics+atomics+queue/guest-panic svc ABI/" +
    "real fn-table+fail-value examples/deterministic archive+link/debug maps/legacy byte-identical ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

function messageBufferForDecode(bytes) {
  return Buffer.from(bytes);
}
