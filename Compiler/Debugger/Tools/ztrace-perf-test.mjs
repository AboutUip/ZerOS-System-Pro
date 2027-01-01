/**
 * ztrace-perf / ztrace-zbin-map tests. Requires the built obrc and Toolchain esbuild.
 * 运行：node Compiler/Debugger/Tools/ztrace-perf-test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  analyzeCommand,
  aggregateSamples,
  compareReports,
  formatMs,
  PERF_SCHEMA,
} from "./ztrace-perf-core.mjs";
import {
  mapSample,
  buildDebugMap,
  loadDebugMap,
  parseDebugMap,
  parseImageBuffer,
  parseImageFile,
  REPO_ROOT,
  resolveProgram,
} from "./ztrace-perf-image.mjs";

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    process.stdout.write(`ok ${name}\n`);
  } catch (error) {
    process.stderr.write(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}\n`);
    throw error;
  }
}

const TEST_BASE = 0x100001000n;
let sample;
function syntheticCapture() {
  const samplePc = TEST_BASE + BigInt(sample.codeOffset);
  const entries = [
    { Op: 7, Layer: 1, Core: 6, At: 1_000_000, A0: 0, A1: 0, Span: 7, Parent: 0 },
    /* 背景壳读，不属于命令，必须被排除。 */
    { Op: 1, Layer: 4, Core: 6, At: 900_000, A0: 7, A1: 0, Span: 90, Parent: 0 },
    { Op: 2, Layer: 4, Core: 6, At: 960_000, A0: 7, A1: 0, Span: 90, Parent: 0 },
    { Op: 1, Layer: 4, Core: 6, At: 1_100_000, A0: 2, A1: 0, Span: 10, Parent: 7 },
    { Op: 2, Layer: 4, Core: 6, At: 1_120_000, A0: 2, A1: 0, Span: 10, Parent: 0 },
    { Op: 9, Layer: 2, Core: 2, At: 1_150_000, A0: 6, A1: image.image.bytes, Span: 11, Parent: 10 },
    { Op: 10, Layer: 2, Core: 2, At: 1_250_000, A0: 0, A1: 0, Span: 11, Parent: 0 },
    { Op: 1, Layer: 4, Core: 6, At: 1_270_000, A0: 8, A1: 0, Span: 12, Parent: 11 },
    { Op: 2, Layer: 4, Core: 6, At: 1_300_000, A0: 8, A1: 0, Span: 12, Parent: 0 },
    { Op: 5, Layer: 4, Core: 6, At: 1_280_000, A0: 2, A1: 0, Span: 13, Parent: 11 },
    { Op: 21, Layer: 4, Core: 6, At: 1_300_000, A0: 8, A1: 0, Span: 13, Parent: 0 },
    { Op: 11, Layer: 3, Core: 6, At: 1_260_000, A0: 258, A1: 64, Span: 14, Parent: 11 },
    { Op: 12, Layer: 3, Core: 6, At: 1_270_000, A0: 0, A1: 0, Span: 14, Parent: 0 },
    { Op: 29, Layer: 1, Core: -1, At: 1_000_000, A0: 1, A1: 65, Span: 0, Parent: 0 },
    { Op: 30, Layer: 4, Core: 6, At: 1_000_300, A0: 1, A1: 65, Span: 0, Parent: 0 },
    { Op: 19, Layer: 5, Core: 6, At: 1_350_000, A0: 1000, A1: 0, Span: 10, Parent: 0 },
    { Op: 19, Layer: 5, Core: 2, At: 1_350_000, A0: 500, A1: 0, Span: 10, Parent: 0 },
    { Op: 20, Layer: 2, Core: 6, At: 1_270_000, A0: Number(BigInt.asUintN(32, samplePc)), A0High: 1, A1: 100, Span: 0, Parent: 0 },
    { Op: 20, Layer: 2, Core: 6, At: 1_270_001, A0: Number(BigInt.asUintN(32, samplePc + 1n)), A0High: 1, A1: 1, Span: 0, Parent: 0 },
    { Op: 34, Layer: 5, Core: 6, At: 1_350_000, A0: 0, A1: 0, Span: 0, Parent: 0 },
    { Op: 8, Layer: 1, Core: 6, At: 1_400_000, A0: 0, A1: 0, Span: 7, Parent: 0 },
  ];
  const report = [
    "memory batches: 2  total=10.0ms  max=6.0ms",
    "  core 6 count=2 total=10.0ms max=6.0ms",
    "  by service:",
    "    write count=1 total=6.0ms max=6.0ms",
    "    read count=1 total=4.0ms max=4.0ms",
    "",
    "gpu stages: presents=1 scene=0 accel=0",
    "  phases:",
    "    capture count=10 total=39.8ms max=5.8ms",
  ].join("\n");
  return {
    schema: "zeros.ztrace.capture/2",
    commands: [{
      command: "/bin/foo",
      windows: {
        commandStartAt: 1_000_000,
        commandEndAt: 1_400_000,
        promptAt: 1_400_000,
        commandMs: 400,
      },
      completion: "terminal-grid", exitCodeSource: "shell-status", exitCode: 0,
      status: { Records: entries.length, Pending: 0, Dropped: 0 },
      faults: [],
      stops: [],
      report,
      entries,
    }],
  };
}

const work = fs.mkdtempSync(path.join(process.env.ZTRACE_TEST_TMP ?? os.tmpdir(), "ztrace-zbin-"));
process.on("exit", () => fs.rmSync(work, { recursive: true, force: true }));
const compiler = process.env.OBRC ?? path.join(REPO_ROOT, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const debugTool = path.join(REPO_ROOT, "Compiler/Debugger/Tools/ztrace-zbin-map.mjs");
const perfTool = path.join(REPO_ROOT, "Compiler/Debugger/Tools/ztrace-perf.mjs");
const root = path.join(work, "Root");
const executable = path.join(root, "bin", "foo");
const library = path.join(root, "lib", "test.zdll");
fs.mkdirSync(path.dirname(executable), { recursive: true });
fs.mkdirSync(path.dirname(library), { recursive: true });

function run(command, args, status = 0) {
  const result = spawnSync(command, args, {
    cwd: work, encoding: "utf8", windowsHide: true, timeout: 60000,
    env: { ...process.env, ZEROS_GUEST_ROOT: root },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, `${command} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`);
  return result;
}

fs.writeFileSync(path.join(work, "foo.obr"), [
  "deRfun divide(long n): long {", "  return 4L / n;", "}",
  "deRfun main(): int {", "  long answer = divide(0L);", "  if (answer == 4L) return 1;", "  return 0;", "}", "",
].join("\n"));
fs.writeFileSync(path.join(work, "lib.obr"), "export deRfun twice(long n): long {\n  return n * 2L;\n}\n");
run(compiler, ["foo.obr", "-debug", "-o", executable]);
run(compiler, ["lib.obr", "-shared", "-debug", "-o", library]);
const image = resolveProgram("foo", root);
const debugInfo = await buildDebugMap(image);
const debugMap = debugInfo.debug;
sample = debugMap.entries.find((entry) => entry.line === 5 && entry.function === "main");
assert.ok(sample, "compiler emitted a main site for line 5");

test("phase attribution and background exclusion", () => {
  const analysis = analyzeCommand(syntheticCapture(), { commandIndex: 0, program: image, debugMap, codeBase: TEST_BASE });
  assert.equal(analysis.phases.shellMs, 100);
  assert.equal(analysis.phases.spawnMs, 50);
  assert.equal(analysis.phases.installMs, 100);
  assert.equal(analysis.phases.programMs, 100);
  assert.equal(analysis.phases.teardownMs, 50);
  assert.equal(analysis.commandMs, 400);
  assert.equal(analysis.services.rows.length, 1, "background svc read must be excluded");
  assert.equal(analysis.services.rows[0].name, "write");
  assert.equal(analysis.services.rows[0].totalMs, 30);
  assert.equal(analysis.ports.bytes, 64);
  assert.equal(analysis.wait.totalMs, 20);
  assert.equal(analysis.exec.target, 1000);
  assert.equal(analysis.exec.kernel, 500);
  assert.equal(analysis.insn.targetSamples, 1);
  assert.equal(analysis.insn.outsideSamples, 1, "a byte inside an instruction must not map");
  assert.equal(analysis.insn.top[0].name, "main");
  assert.equal(analysis.insn.top[0].line, 5);
  assert.equal(analysis.insn.top[0].pc, `0x${(TEST_BASE + BigInt(sample.codeOffset)).toString(16)}`);
  assert.equal(analysis.memory.totalMs, 10);
  assert.equal(analysis.memory.services.length, 2, "gpu phases must not leak into memory by service");
  assert.equal(analysis.memory.target.totalMs, 10);
  assert.equal(analysis.program.sharedCore, true);
  assert.equal(analysis.quality.exitKnown, true);
});

test("container metadata", () => {
  const analysis = analyzeCommand(syntheticCapture(), { commandIndex: 0, program: image, debugMap: null });
  assert.equal(PERF_SCHEMA, "zeros.ztrace.perf/1");
  assert.equal(analysis.insn.mapped, false);
  assert.equal(analysis.insn.targetSamples, 0);
  assert.equal(analysis.insn.unclassifiedSamples, 2);
  assert.ok(analysis.findings.some((finding) => finding.code === "shared-core"));
  assert.ok(analysis.findings.some((finding) => finding.code === "unmapped"));
});

test("capture with a different install size does not attribute ZCP3 PC", () => {
  const capture = syntheticCapture();
  capture.commands[0].entries.find(({ Op }) => Op === 9).A1 += 16;
  const analysis = analyzeCommand(capture, { program: image, debugMap, codeBase: TEST_BASE });
  assert.equal(analysis.install, null);
  assert.equal(analysis.program.windowSource, "unconfirmed");
  assert.equal(analysis.exec.target, 0);
  assert.equal(analysis.insn.unclassifiedSamples, 2);
  assert.equal(analysis.insn.mapped, false);
});

test("aggregate median and sample count", () => {
  const one = analyzeCommand(syntheticCapture(), { commandIndex: 0, program: image, debugMap: null });
  const two = structuredClone(one);
  two.commandMs = 600;
  const aggregate = aggregateSamples([one, two]);
  assert.equal(aggregate.samples, 2);
  assert.equal(aggregate.summary.commandMs.median, 500);
  assert.equal(aggregate.summary.commandMs.min, 400);
  assert.equal(aggregate.summary.commandMs.max, 600);
});

test("compiler executable and shared library: CODE, symbols and source", () => {
  assert.equal(image.image.kind, "ZBIN");
  assert.equal(image.image.mode, "ZCP3");
  assert.equal(image.image.imageKind, "executable");
  assert.equal(image.image.instructions, debugMap.entries.length);
  assert.equal(image.image.codeBytes, image.image.instructions * 16);
  assert.equal(Object.values(image.image.opcodes).reduce((sum, count) => sum + count, 0), image.image.instructions);
  assert.ok(image.image.opcodes.call > 0);
  assert.equal(image.image.linked, true);
  const shared = parseImageFile(library);
  assert.equal(shared.imageKind, "shared");
  assert.equal(shared.exports, 1);
  assert.equal(shared.shared, true);
  const symbol = shared.zbin.symbols.find((item) => item.name === "twice");
  assert.equal(symbol.bindingName, "export");
  const libDebug = loadDebugMap(`${library}.debug`, shared).debug;
  const site = mapSample(libDebug, BigInt(libDebug.basePc) + symbol.offset);
  assert.equal(site.function, "twice");
  const view = run(process.execPath, [debugTool, "view", library, "--debug", `${library}.debug`]).stdout;
  assert.match(view, /SYMBOL .* twice binding=export section=CODE/);
  assert.match(view, /debug #\d+ .* line=2 file=lib\.obr function=twice/);
  assert.throws(() => resolveProgram("/lib/test.zdll", root), /expected executable/);
});

test("strict image and sidecar rejection occurs before browser preflight", () => {
  const legacy = Buffer.alloc(64);
  legacy.write("ZPB1");
  assert.throws(() => parseImageBuffer(legacy), /magic/);
  assert.throws(() => parseImageBuffer(fs.readFileSync(executable).subarray(0, -1)), /fileBytes|out of bounds/);
  assert.throws(() => parseDebugMap("obr-debug 1\n0\tfoo.obr\t5\tmain\n"), /header/);
  assert.throws(() => loadDebugMap(`${library}.debug`, image.image), /kind mismatch/);
  const sidecar = fs.readFileSync(`${executable}.debug`, "utf8");
  const corrupted = path.join(work, "mismatch.debug");
  fs.writeFileSync(corrupted, sidecar.replace(/fnv1a64:[\da-f]{16}/, "fnv1a64:0000000000000000"));
  assert.throws(() => loadDebugMap(corrupted, image.image), /codeHash mismatch/);
  const result = run(process.execPath, [perfTool, "--program", "foo", "--map", corrupted], 2);
  assert.match(result.stderr, /codeHash mismatch/);
  assert.match(run(process.execPath, [debugTool, "view", executable, "--debug", corrupted], 1).stderr, /codeHash mismatch/);
  const pristine = fs.readFileSync(`${executable}.debug`);
  try {
    fs.copyFileSync(corrupted, `${executable}.debug`);
    assert.match(run(process.execPath, [perfTool, "--program", "foo"], 2).stderr, /codeHash mismatch/);
  } finally {
    fs.writeFileSync(`${executable}.debug`, pristine);
  }
  assert.equal(mapSample(debugMap, TEST_BASE - 16n, TEST_BASE), null);
  assert.equal(mapSample(debugMap, TEST_BASE + BigInt(debugMap.codeBytes), TEST_BASE), null);
  assert.equal(mapSample(debugMap, TEST_BASE + 1n, TEST_BASE), null);
});

test("probe input and frame pairing", () => {
  const probe = {
    Enabled: true,
    Mode: "event",
    Records: 7,
    Dropped: 0,
    Capacity: 131072,
    Clock: 0,
    Counters: { 1: 1, 2: 1, 3: 1, 7: 1, 8: 1, 9: 1, 22: 1, 23: 1 },
    Entries: [
      { Kind: 1, KindName: "page-key", At: 1_000_000, Id: 1, A: 0, B: 65, C: 0 },
      { Kind: 2, KindName: "host-key", At: 1_000_100, Id: 1, A: 65, B: 7, C: 0 },
      { Kind: 3, KindName: "ring-key", At: 1_000_200, Id: 1, A: 65, B: 0, C: 0 },
      { Kind: 23, KindName: "gpu-present", At: 1_000_350, Id: 1, A: 640, B: 480, C: 0 },
      { Kind: 7, KindName: "frame-present", At: 1_000_400, Id: 1, A: 640, B: 480, C: 0 },
      { Kind: 22, KindName: "console-dirty", At: 1_000_450, Id: 1, A: 640, B: 480, C: 0 },
      { Kind: 8, KindName: "host-frame", At: 1_000_500, Id: 1, A: 640, B: 480, C: 0 },
      { Kind: 9, KindName: "raf", At: 1_000_600, Id: 1, A: 640, B: 480, C: 0 },
    ],
  };
  const analysis = analyzeCommand(syntheticCapture(), { commandIndex: 0, program: image, debugMap: null, probe });
  assert.equal(analysis.probe.mode, "event");
  assert.equal(analysis.probe.counts.pageKey, 1);
  assert.equal(analysis.probe.counts.hostFrame, 1);
  assert.equal(analysis.probe.counts.framePresent, 1);
  assert.equal(analysis.probe.counts.consoleDirty, 1);
  assert.equal(analysis.probe.counts.gpuPresent, 1);
  assert.equal(analysis.probe.counters["frame-present"], 1);
  assert.equal(analysis.probe.counters["console-dirty"], 1);
  assert.equal(analysis.probe.counters["gpu-present"], 1);
  assert.equal(analysis.probe.keysWithFrame, 1);
  assert.equal(analysis.probe.summary.hostMs.median, 0.1);
  assert.equal(analysis.probe.summary.ringMs.median, 0.1);
  assert.equal(analysis.probe.summary.guestMs.median, 0.1);
  assert.equal(analysis.probe.summary.frameMs.median, 0.5);
  assert.equal(analysis.probe.summary.rafMs.median, 0.1);
});

test("probe wide fields and explicit overwrite/drop counters", () => {
  const capture = syntheticCapture();
  const probe = {
    Enabled: true,
    Mode: "event",
    Records: 4,
    Dropped: 9,
    Overwritten: 7,
    Rejected: 2,
    Written: 13,
    Capacity: 512,
    PageBytes: 1024 + 512 * 64,
    Audit: true,
    Clock: 0,
    Counters: { 28: 3, 29: 1 },
    Entries: [
      { Kind: 1, KindName: "page-key", At: 1_000_000, Id: 99, Request: "1234605616436508552", RequestHex: "0x1122334455667788", A: 0, B: 65, C: 0 },
      { Kind: 2, KindName: "host-key", At: 1_000_100, Id: 99, Request: 0, A: 65, B: 7, C: 0 },
      { Kind: 3, KindName: "ring-key", At: 1_000_200, Id: 99, Request: 0, A: 65, B: 0, C: 0 },
    ],
  };
  const analysis = analyzeCommand(capture, { commandIndex: 0, program: image, debugMap: null, probe });
  assert.equal(analysis.probe.overwritten, 7);
  assert.equal(analysis.probe.rejected, 2);
  assert.equal(analysis.probe.written, 13);
  assert.equal(analysis.probe.capacity, 512);
  assert.equal(analysis.probe.pageBytes, 1024 + 512 * 64);
  assert.equal(analysis.probe.audit, true);
  assert.equal(analysis.probe.requests, 1);
  assert.equal(analysis.probe.counters["cache-hit"], 3);
  assert.equal(analysis.probe.counters["cache-miss"], 1);
});

test("compare reports uses noise range", () => {
  const base = {
    schema: PERF_SCHEMA,
    program: { guest: "/bin/id" },
    aggregate: { samples: 3, summary: { commandMs: { min: 600, median: 610, max: 620 } } },
  };
  const same = structuredClone(base);
  same.aggregate.summary.commandMs = { min: 605, median: 615, max: 625 };
  assert.equal(compareReports(base, same).rows[0].verdict, "within-noise");
  const changed = structuredClone(base);
  changed.aggregate.summary.commandMs = { min: 800, median: 810, max: 820 };
  assert.equal(compareReports(base, changed).rows[0].verdict, "changed");
  changed.aggregate.representative = { windowSource: "submit-to-visible-prompt" };
  assert.equal(compareReports(base, changed).verdict, "not-comparable");
});

test("format and isolated guest target resolution", () => {
  assert.equal(formatMs(1.5), "1.5ms");
  assert.equal(formatMs(1500), "1.50s");
  assert.equal(image.guest, "/bin/foo");
  assert.equal(image.host, executable);
  assert.equal(image.targetId, "bin/foo");
  assert.equal(debugInfo.verified, true);
  assert.throws(() => resolveProgram("../foo", root), /超出 Guest 根/);
});

const toolchainRequire = createRequire(path.join(REPO_ROOT, "Toolchain/package.json"));
const { build } = toolchainRequire("esbuild");
const { outputFiles } = await build({
  stdin: {
    contents: "import { ZerOS } from './Native/ZbinRuntime'; export const ZbinRuntime = ZerOS.Hardware.Cpu.ZbinRuntime;",
    resolveDir: path.join(REPO_ROOT, "ZerOS-PRO/Hardware/Cpu"),
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
});
const { ZbinRuntime } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

test("runtime error stack resolves relocated ZCP3 PCs to compiler lines", () => {
  const installed = new ZbinRuntime().loadExecutable(fs.readFileSync(executable), {
    addressSpace: { start: TEST_BASE, end: TEST_BASE + 0x100000n },
    sourceSites: debugMap.entries,
  });
  const base = installed.plan.main.mappings.find((mapping) => mapping.name === "CODE").address;
  let callPc = null;
  let fault;
  for (let steps = 0; steps < 100; steps += 1) {
    const { pc } = installed.core.state();
    const entry = mapSample(debugMap, pc, base);
    if (entry?.function === "main" && /^call\b/.test(entry.text)) callPc = pc;
    const result = installed.runSlice(1);
    if (result.kind === "fault") {
      fault = result.fault;
      break;
    }
  }
  assert.ok(fault, "runtime must fault in divide");
  assert.ok(callPc, "runtime must reach the caller's call instruction");
  assert.equal(fault.source.functionName, "divide");
  assert.equal(fault.source.line, 2);
  const cli = [debugTool, "stack", "--image", executable, "--debug", `${executable}.debug`, "--code-base", String(base)];
  const stack = JSON.parse(run(process.execPath, [...cli, "--pc", String(fault.pc), "--pc", String(callPc), "--pc", "0", "--json"]).stdout);
  assert.deepEqual(stack.map(({ site }) => site && [site.file, site.line, site.function]), [
    ["foo.obr", 2, "divide"], ["foo.obr", 5, "main"], null,
  ]);
  assert.equal(stack[0].runtimePc, `0x${fault.pc.toString(16)}`);
  assert.equal(stack[0].site.instruction, fault.instructionIndex);
});

process.stdout.write(`ztrace-perf-test ok: ${passed} tests\n`);
