/**
 * ztrace-perf 自证测试。无外部依赖，不启动浏览器。
 * 运行：node Compiler/Debugger/Tools/ztrace-perf-test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  analyzeCommand,
  aggregateSamples,
  compareReports,
  formatMs,
  PERF_SCHEMA,
} from "./ztrace-perf-core.mjs";
import {
  mapSample,
  parseDebugMap,
  parseImageBuffer,
  parseZap,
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

function syntheticCapture() {
  const entries = [
    { Op: 7, Layer: 1, Core: 6, At: 1_000_000, A0: 0, A1: 0, Span: 7, Parent: 0 },
    /* 背景壳读，不属于命令，必须被排除。 */
    { Op: 1, Layer: 4, Core: 6, At: 900_000, A0: 7, A1: 0, Span: 90, Parent: 0 },
    { Op: 2, Layer: 4, Core: 6, At: 960_000, A0: 7, A1: 0, Span: 90, Parent: 0 },
    { Op: 1, Layer: 4, Core: 6, At: 1_100_000, A0: 17, A1: 0, Span: 10, Parent: 7 },
    { Op: 2, Layer: 4, Core: 6, At: 1_120_000, A0: 17, A1: 0, Span: 10, Parent: 0 },
    { Op: 9, Layer: 2, Core: 2, At: 1_150_000, A0: 6, A1: 1000, Span: 11, Parent: 10 },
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
    { Op: 20, Layer: 2, Core: 6, At: 1_270_000, A0: 10, A1: 100, Span: 0, Parent: 0 },
    { Op: 34, Layer: 5, Core: 6, At: 1_350_000, A0: 0, A1: 0, Span: 0, Parent: 0 },
    { Op: 8, Layer: 1, Core: 6, At: 1_400_000, A0: 0, A1: 0, Span: 7, Parent: 0 },
    { Op: 6, Layer: 1, Core: 6, At: 1_400_000, A0: 0, A1: 0, Span: 7, Parent: 0 },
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
      status: { Records: 19, Pending: 0, Dropped: 0, Prompts: 1 },
      faults: [],
      stops: [],
      report,
      entries,
    }],
  };
}

const image = {
  guest: "/bin/foo",
  host: "foo",
  targetId: "bin/foo",
  image: { kind: "ZPB1", mode: "interpreter", bytes: 1000, instructions: 100, codeBytes: 900 },
  source: null,
};

test("phase attribution and background exclusion", () => {
  const debugMap = parseDebugMap("obr-debug 1\n10\tfoo.obr\t12\tmain\n11\tfoo.obr\t13\tmain\n");
  const analysis = analyzeCommand(syntheticCapture(), { commandIndex: 0, program: image, debugMap });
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
  assert.equal(analysis.insn.top[0].name, "main");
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
  assert.ok(analysis.findings.some((finding) => finding.code === "shared-core"));
  assert.ok(analysis.findings.some((finding) => finding.code === "unmapped"));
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

test("ZPB1 header parse", () => {
  const bytes = Buffer.alloc(16 + 8 + 16);
  bytes.write("ZPB1", 0, "latin1");
  bytes.writeUInt16LE(3, 4);
  bytes.writeUInt16LE(1, 6);
  bytes.writeUInt32LE(2, 8);
  bytes.writeUInt32LE(8, 12);
  bytes.writeUInt16LE(1, 24);
  bytes.writeUInt32LE(1, 28);
  bytes.writeUInt32LE(0, 32);
  bytes.writeUInt32LE(2, 36);
  const parsed = parseImageBuffer(bytes, "x");
  assert.equal(parsed.kind, "ZPB1");
  assert.equal(parsed.mode, "interpreter");
  assert.equal(parsed.instructions, 2);
  assert.equal(parsed.codeBytes, 8);
  assert.equal(parsed.exports, 1);
  assert.equal(parsed.relocations, 2);
  assert.equal(parsed.linked, true);
});

test("debug map and zap parse", () => {
  const map = parseDebugMap("obr-debug 1\n0\ta.obr\t1\tmain\n1\ta.obr\t2\tmain\n5\tb.obr\t9\twork\n");
  assert.equal(map.type, 1);
  assert.equal(map.byKey.size, 3);
  assert.equal(mapSample(map, 1, "interpreter").function, "main");
  assert.equal(mapSample(map, 4, "interpreter").function, "main");
  const zap = parseZap("f1:\nplace r0, 1\nsvc 7\nload.64 r0, 64\n");
  assert.equal(zap.instructions, 3);
  assert.equal(zap.opcodes.get("svc"), 1);
  assert.equal(zap.opcodes.get("place"), 1);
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
});

test("format and real target resolution", () => {
  assert.equal(formatMs(1.5), "1.5ms");
  assert.equal(formatMs(1500), "1.50s");
  const real = path.resolve("ZerOS-PRO/Hardware/Nas/Root/bin/true");
  if (fs.existsSync(real)) {
    const program = resolveProgram("/bin/true");
    assert.equal(program.guest, "/bin/true");
    assert.ok(["ZPB1", "ZNB1"].includes(program.image.kind));
    assert.ok(program.image.bytes > 0);
  }
});

process.stdout.write(`ztrace-perf-test ok: ${passed} tests\n`);
