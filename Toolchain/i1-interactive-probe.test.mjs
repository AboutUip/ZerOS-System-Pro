/**
 * I1 96 interactive probe contract tests (no browser/Vite/NAS/Chrome/NIC
 * launch and no fixed ports touched):
 * - workload registry/default selection/fixed ports/CLI parsing;
 * - independent plan, single and hot profiles;
 * - nearest-rank statistics and no-empty/no-zero-fill behavior;
 * - explicit long-task metrics: prompt-present completion vs first-output,
 *   sleep no-output honesty, page-hook fallback for an unavailable timeline, raw
 *   progress retention, firstByteIsCompletion always false;
 * - built-in NIC peer ARP/UDP echo frame handling;
 * - SHA256SUMS UTF-8/no-NUL raw-evidence contract;
 * - plan-only CLI writes plan.json without requiring browser/roots;
 * - generated page hook expression parses as JavaScript.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  I1_INTERACTIVE_CAPTURE,
  I1_INTERACTIVE_DEFAULT_WORKLOAD_IDS,
  I1_INTERACTIVE_FIXED_PORTS,
  I1_INTERACTIVE_GATES,
  I1_INTERACTIVE_LONG_IDS,
  I1_INTERACTIVE_NORMAL_IDS,
  I1_INTERACTIVE_WORKLOADS,
  buildInteractivePlan,
  deriveLongMetrics,
  expectedStdoutFor,
  lineCountOfFile,
  nicPeerFrameReply,
  pageInstallExpression,
  parseArgs,
  prepareFixtures,
  resolveSelectedWorkloads,
  statsOfSamples,
  summarizeSamples,
  usage,
  verifyFixturesAfter,
  writeSha256Sums,
} from "./i1-interactive-probe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "i1-interactive-probe.mjs");

{
  const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "i1-interactive-fixtures-"));
  try {
    const generated = prepareFixtures({ fixtureSource: null }, sourceRoot);
    const isolatedRoot = path.join(sourceRoot, "second-root");
    const copied = prepareFixtures({ fixtureSource: generated.source }, isolatedRoot);
    assert.deepEqual(copied.manifest, generated.manifest);
    assert.equal(verifyFixturesAfter(copied).ok, true);
    assert.equal(fs.existsSync(copied.destinations[0]), false);
    assert.equal(fs.existsSync(generated.source), true);
    assert.equal(verifyFixturesAfter(generated).ok, true);
    assert.equal(fs.existsSync(generated.source), false);
  } finally {
    fs.rmSync(sourceRoot, { recursive: true, force: true });
  }
}

/* Fixed ports and workload registry */
assert.deepEqual({ ...I1_INTERACTIVE_FIXED_PORTS }, { preview: 15181, nas: 18765, forbiddenPreview: 5173, nic: 18766 });
assert.equal(I1_INTERACTIVE_GATES.normalMaxMs, 1000);
assert.deepEqual([...I1_INTERACTIVE_NORMAL_IDS], [
  "interactive-pwd",
  "interactive-id",
  "directory-ls-temp",
  "file-head-small",
  "write-cp-small",
  "network-nic",
  "network-netecho",
]);
assert.deepEqual([...I1_INTERACTIVE_LONG_IDS], ["long-sleep", "long-stream", "long-task"]);
assert.ok(!I1_INTERACTIVE_DEFAULT_WORKLOAD_IDS.includes("network-http-fetch"), "optional HTTP workload is not default");
assert.ok(I1_INTERACTIVE_WORKLOADS["network-http-fetch"].optional === true);
assert.equal(I1_INTERACTIVE_WORKLOADS["interactive-pwd"].command, "pwd");
assert.equal(I1_INTERACTIVE_WORKLOADS["interactive-pwd"].expectedStdout, "/");
assert.equal(I1_INTERACTIVE_WORKLOADS["interactive-id"].expectedStdout, "uid=0 gid=0");
assert.equal(I1_INTERACTIVE_WORKLOADS["directory-ls-temp"].command, "ls /temp/test");
assert.equal(I1_INTERACTIVE_WORKLOADS["file-head-small"].command, "head -n 2 /temp/test/small.txt");
assert.equal(I1_INTERACTIVE_WORKLOADS["network-nic"].command, "/app/nic");
assert.equal(I1_INTERACTIVE_WORKLOADS["network-nic"].expectedStdout, "nic self-check ok");
assert.equal(I1_INTERACTIVE_WORKLOADS["network-netecho"].command, "/app/netecho");
assert.equal(I1_INTERACTIVE_WORKLOADS["network-netecho"].expectedStdout, "netecho ok 7");
assert.equal(I1_INTERACTIVE_WORKLOADS["network-http-fetch"].command, "/app/nethttp/fetch");
assert.equal(I1_INTERACTIVE_WORKLOADS["write-cp-small"].persistence.sourceGuest, "/temp/test/small.txt");
assert.equal(I1_INTERACTIVE_WORKLOADS["long-sleep"].command, "sleep 1");
assert.equal(I1_INTERACTIVE_WORKLOADS["long-sleep"].expectsOutput, false);
assert.match(I1_INTERACTIVE_WORKLOADS["long-stream"].command, /^seq 1 \d+$/);
assert.equal(I1_INTERACTIVE_WORKLOADS["long-task"].command, "wc -l /temp/test/big.txt");
assert.equal(I1_INTERACTIVE_CAPTURE.verifyGuestPath, "/tmp/i1-interactive-verify.out");
assert.equal(I1_INTERACTIVE_CAPTURE.persistGuestPath, "/tmp/i1-interactive-persisted.txt");

/* selection resolution */
assert.deepEqual(resolveSelectedWorkloads("normal"), [...I1_INTERACTIVE_NORMAL_IDS]);
assert.deepEqual(resolveSelectedWorkloads("long"), [...I1_INTERACTIVE_LONG_IDS]);
assert.deepEqual(resolveSelectedWorkloads("all"), [...I1_INTERACTIVE_DEFAULT_WORKLOAD_IDS]);
assert.deepEqual(resolveSelectedWorkloads("interactive-pwd,long-sleep"), ["interactive-pwd", "long-sleep"]);
assert.throws(() => resolveSelectedWorkloads("nope"), /unknown interactive workload/);
assert.deepEqual(resolveSelectedWorkloads(""), [...I1_INTERACTIVE_DEFAULT_WORKLOAD_IDS]);

/* CLI parsing and usage */
{
  const help = usage();
  for (const needle of [
    "--out=<dir>", "--profile=single|hot",
    "--plan-only", "--dry-run", "--nic-bin=<path>", "--progress-poll=<ms>",
    "network-netecho", "long-sleep", "15181", "18765", "18766", "5173",
  ]) assert.ok(help.includes(needle), `usage mentions ${needle}`);
  const planArgs = parseArgs([
    "--out=tmp-out",
    "--plan-only",
    "--workloads=normal",
    "--profile=hot",
    "--debug-port=19421",
  ], {});
  assert.equal(planArgs.planOnly, true);
  assert.equal(planArgs.first, "new");
  assert.deepEqual(planArgs.variants, ["new"]);
  assert.equal(planArgs.rounds, 5);
  assert.equal(planArgs.warmup, 5);
  assert.equal(planArgs.scored, 30);
  assert.equal(planArgs.debugPort, 19421);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--debug-port=15181"], {}), /collides/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--debug-port=18765"], {}), /collides/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--debug-port=18766"], {}), /collides/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--debug-port=5173"], {}), /collides/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--first=sideways"], {}), /unknown option/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--profile=bogus"], {}), /--profile/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--variants=old,old"], {}), /--variants/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--rounds=0"], {}), /--rounds/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--unknown=1"], {}), /unknown option/);
  assert.throws(() => parseArgs(["--out=x"], { ZEROS_I1_CHROME: "", ProgramFiles: "" }), /chrome executable not found/);
}

/* plan generation: default/single/hot, independent runs, first=new */
{
  const singleNew = buildInteractivePlan({
    workloads: "normal",
    variants: ["new"],
    first: "new",
    rounds: 1,
    warmup: 0,
    scored: 1,
    profile: "single",
    generatedAt: "2026-12-22T00:00:00.000Z",
  });
  assert.equal(singleNew.schema, "zeros.performance.i1-interactive-plan/1");
  assert.deepEqual(singleNew.selection, [...I1_INTERACTIVE_NORMAL_IDS]);
  assert.deepEqual(singleNew.runs.map((run) => run.variant), ["new"]);
  assert.equal(singleNew.first, "new");
  assert.equal(singleNew.network.needed, true);
  assert.equal(singleNew.network.peerNeeded, true);
  assert.equal(singleNew.long.needed, false);

  const hot = buildInteractivePlan({
    workloads: "all",
    variants: ["new"],
    first: "new",
    rounds: 5,
    warmup: 5,
    scored: 30,
    profile: "hot",
    generatedAt: "2026-12-22T00:00:00.000Z",
  });
  assert.equal(hot.runs.length, 5);
  assert.deepEqual(hot.runs.map((run) => run.variant), Array(5).fill("new"));
  assert.deepEqual(hot.runs.map((run) => run.round), [1, 2, 3, 4, 5]);
  assert.ok(hot.runs.every((run) => run.warmup === 5 && run.scored === 30));
  assert.equal(hot.gates.hotProfileSatisfied, true);
  assert.equal(hot.long.needed, true);

  const firstNew = buildInteractivePlan({
    workloads: "long",
    variants: ["new"],
    first: "new",
    rounds: 2,
    warmup: 1,
    scored: 2,
    profile: "custom",
  });
  assert.deepEqual(firstNew.runs.map((run) => `${String(run.round)}:${run.variant}`), ["1:new", "2:new"]);
  assert.equal(firstNew.long.needed, true);
  assert.equal(firstNew.network.needed, false);
  assert.equal(firstNew.network.peerNeeded, false);
}

/* nearest-rank statistics and honest missing handling */
{
  assert.equal(summarizeSamples([]), null);
  assert.deepEqual(summarizeSamples([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), {
    count: 10,
    min: 1,
    p50: 5,
    p95: 10,
    p99: 10,
    max: 10,
    mean: 5.5,
  });
  const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
  const stats = summarizeSamples(hundred);
  assert.equal(stats.p50, 50);
  assert.equal(stats.p95, 95);
  assert.equal(stats.p99, 99);
  assert.equal(stats.max, 100);
  assert.equal(stats.min, 1);
  assert.throws(() => summarizeSamples([1, Number.NaN]), /finite/);
  const missing = statsOfSamples([
    { status: "ok", value: 12 },
    { status: "timeout", value: null },
    { status: "invalid", value: 5 },
  ], "value", { requirePositive: true });
  assert.equal(missing.sampleCount, 3);
  assert.equal(missing.validCount, 1);
  assert.equal(missing.nonOkCount, 2);
  assert.equal(missing.stats.count, 1);
  assert.equal(missing.stats.max, 12);
  const allMissing = statsOfSamples([{ status: "timeout" }, { status: "missing" }], "value");
  assert.equal(allMissing.stats, null);
  assert.equal(allMissing.validCount, 0);
}

/* explicit long-task metric semantics */
{
  const base = 5_000_000;
  const mark = (seq, kind, kindName, atMicros, id = 0) => ({
    Seq: seq,
    Kind: kind,
    KindName: kindName,
    Core: 1,
    At: base + atMicros,
    Id: id,
    A: 0,
    B: 0,
    C: 0,
    Request: 0,
  });
  const streamDefinition = I1_INTERACTIVE_WORKLOADS["long-stream"];
  const stream = deriveLongMetrics({
    definition: streamDefinition,
    enter: { at: 10, perfMicros: base + 1000 },
    prompt: { at: 110, perfMicros: base + 96000 },
    timelineEntries: [
      mark(1, 11, "command-start", 2000),
      mark(2, 13, "spawn", 3000),
      mark(3, 35, "first-output", 11000),
      mark(4, 36, "operation-complete", 95000),
      mark(5, 38, "reap", 95500),
      mark(6, 21, "prompt", 96000),
      mark(7, 39, "prompt-present", 100000),
    ],
    progressSamples: [
      { at: 20, perfMicros: null, out: "0", err: "0" },
      { at: 22, perfMicros: null, out: "10", err: "0" },
      { at: 25, perfMicros: null, out: "10", err: "0" },
      { at: 40, perfMicros: null, out: "100", err: "0" },
      { at: 60, perfMicros: null, out: "1000", err: "0" },
      { at: 105, perfMicros: null, out: "2000", err: "0" },
    ],
    beforeOut: "0",
    perfAttached: true,
  });
  assert.equal(stream.perfTimelineAvailable, true);
  assert.equal(stream.submitToPromptMs, 100);
  assert.equal(stream.commandStartMs, 1);
  assert.equal(stream.firstOutputMs, 10);
  assert.equal(stream.firstOutputBasis, "perfprobe-first-output");
  assert.equal(stream.firstByteMs, 10);
  assert.equal(stream.firstRealResultMs, 10);
  assert.equal(stream.operationCompleteMs, 94);
  assert.equal(stream.reapMs, 94.5);
  assert.equal(stream.promptPresentMs, 99);
  assert.equal(stream.totalCompletionMs, 99);
  assert.equal(stream.completionBasis, "perfprobe-prompt-presented");
  assert.notEqual(stream.firstByteMs, stream.totalCompletionMs, "first byte must not equal completion");
  assert.equal(stream.firstByteIsCompletion, false);
  assert.equal(stream.progressRawSampleCount, 5);
  assert.equal(stream.progressSampleCount, 4);
  assert.equal(stream.progressDistinctOutputCounts, 3);
  assert.equal(stream.progressIncrements, 2);
  assert.equal(stream.intermediateProgressObserved, true);
  assert.equal(stream.firstProgressMs, 12);
  assert.equal(stream.lastProgressMs, 50);
  assert.equal(stream.honest, true);

  // Without a PerfProbe timeline, page prompt/output hooks keep unavailable fields null.
  const streamOld = deriveLongMetrics({
    definition: streamDefinition,
    enter: { at: 10, perfMicros: null },
    prompt: { at: 1010, perfMicros: null },
    timelineEntries: [],
    progressSamples: [
      { at: 15, perfMicros: null, out: "5", err: "" },
      { at: 30, perfMicros: null, out: "200", err: "" },
      { at: 1005, perfMicros: null, out: "999", err: "" },
    ],
    beforeOut: "0",
    perfAttached: false,
  });
  assert.equal(streamOld.perfTimelineAvailable, false);
  assert.equal(streamOld.metricBasis, "page-hooks-only");
  assert.equal(streamOld.submitToPromptMs, 1000);
  assert.equal(streamOld.totalCompletionMs, 1000);
  assert.equal(streamOld.completionBasis, "page-prompt-status");
  assert.equal(streamOld.firstOutputMs, 5);
  assert.equal(streamOld.firstOutputBasis, "page-terminal-grid-poll");
  assert.equal(streamOld.operationCompleteMs, null);
  assert.equal(streamOld.promptPresentMs, null);
  assert.equal(streamOld.firstByteIsCompletion, false);
  assert.equal(streamOld.intermediateProgressObserved, true);

  // sleep has no output: first real result is operation-complete or null when unobserved, never first byte.
  const sleepDefinition = I1_INTERACTIVE_WORKLOADS["long-sleep"];
  const sleepNew = deriveLongMetrics({
    definition: sleepDefinition,
    enter: { at: 10, perfMicros: base + 1000 },
    prompt: { at: 1010, perfMicros: base + 1001000 },
    timelineEntries: [
      mark(1, 11, "command-start", 2000),
      mark(2, 13, "spawn", 3000),
      mark(3, 36, "operation-complete", 1000000),
      mark(4, 38, "reap", 1000100),
      /* prompt paint console write after child exit must NOT become sleep output */
      mark(5, 35, "first-output", 1000120),
      mark(6, 21, "prompt", 1000200),
      mark(7, 39, "prompt-present", 1001000),
    ],
    progressSamples: [
      { at: 20, perfMicros: null, out: "7", err: "" },
      { at: 1000, perfMicros: null, out: "7", err: "" },
    ],
    beforeOut: "7",
    perfAttached: true,
  });
  assert.equal(sleepNew.firstOutputMs, null);
  assert.equal(sleepNew.firstOutputBasis, "not-output-workload");
  assert.equal(sleepNew.firstByteMs, null);
  assert.equal(sleepNew.firstRealResultMs, 999);
  assert.equal(sleepNew.firstResultBasis, "perfprobe-operation-complete-no-output");
  assert.equal(sleepNew.totalCompletionMs, 1000);
  assert.equal(sleepNew.completionBasis, "perfprobe-prompt-presented");
  assert.equal(sleepNew.firstByteIsCompletion, false);
  assert.equal(sleepNew.intermediateProgressObserved, false);
  assert.equal(sleepNew.honest, true);

  const sleepOld = deriveLongMetrics({
    definition: sleepDefinition,
    enter: { at: 10, perfMicros: null },
    prompt: { at: 1010, perfMicros: null },
    timelineEntries: [],
    progressSamples: [],
    beforeOut: "0",
    perfAttached: false,
  });
  assert.equal(sleepOld.firstOutputMs, null);
  assert.equal(sleepOld.firstRealResultMs, null);
  assert.equal(sleepOld.firstResultBasis, "unavailable-no-output-and-no-timeline");
  assert.equal(sleepOld.totalCompletionMs, 1000);
  assert.equal(sleepOld.completionBasis, "page-prompt-status");
  assert.equal(sleepOld.honest, true);

  // A 1-byte Enter echo after the baseline must not be mistaken for command output.
  const echoNoise = deriveLongMetrics({
    definition: streamDefinition,
    enter: { at: 10, perfMicros: null },
    prompt: { at: 1010, perfMicros: null },
    timelineEntries: [],
    progressSamples: [
      { at: 20, perfMicros: null, out: "1", err: "" },
      { at: 30, perfMicros: null, out: "1", err: "" },
      { at: 900, perfMicros: null, out: "80", err: "" },
    ],
    beforeOut: "0",
    perfAttached: false,
  });
  assert.equal(echoNoise.firstOutputMs, 890);
  assert.equal(echoNoise.progressTimeline.length, 3);
  assert.equal(echoNoise.intermediateProgressObserved, false);

  // Output only at completion must not be reported as intermediate progress.
  const completionOnly = deriveLongMetrics({
    definition: streamDefinition,
    enter: { at: 10, perfMicros: null },
    prompt: { at: 110, perfMicros: null },
    timelineEntries: [],
    progressSamples: [
      { at: 20, perfMicros: null, out: "0", err: "" },
      { at: 90, perfMicros: null, out: "50", err: "" },
      { at: 109, perfMicros: null, out: "50", err: "" },
    ],
    beforeOut: "0",
    perfAttached: false,
  });
  assert.equal(completionOnly.firstOutputMs, 80);
  assert.equal(completionOnly.intermediateProgressObserved, false);
  assert.equal(completionOnly.completionBasis, "page-prompt-status");

  // A first-output mark emitted after child operation complete is the next
  // prompt's console write, not command output, for output workloads too.
  const outputPromptNoise = deriveLongMetrics({
    definition: streamDefinition,
    enter: { at: 10, perfMicros: base + 1000 },
    prompt: { at: 110, perfMicros: base + 96000 },
    timelineEntries: [
      mark(1, 11, "command-start", 2000),
      mark(2, 36, "operation-complete", 90000),
      mark(3, 35, "first-output", 94000),
      mark(4, 21, "prompt", 96000),
      mark(5, 39, "prompt-present", 100000),
    ],
    progressSamples: [],
    beforeOut: "0",
    perfAttached: true,
  });
  assert.equal(outputPromptNoise.firstOutputMs, null);
  assert.equal(outputPromptNoise.firstRealResultMs, null);
  assert.equal(outputPromptNoise.firstOutputBasis, "none-observed");
  assert.equal(outputPromptNoise.totalCompletionMs, 99);
  assert.equal(outputPromptNoise.completionBasis, "perfprobe-prompt-presented");
  assert.equal(outputPromptNoise.firstByteIsCompletion, false);
  assert.equal(outputPromptNoise.honest, true);

  // Prompt glyph bytes written just before prompt status must not count as sleep output.
  const sleepPromptNoise = deriveLongMetrics({
    definition: sleepDefinition,
    enter: { at: 10, perfMicros: null },
    prompt: { at: 1010, perfMicros: null },
    timelineEntries: [],
    progressSamples: [
      { at: 20, perfMicros: null, out: "7", err: "" },
      { at: 1008, perfMicros: null, out: "40", err: "" },
    ],
    beforeOut: "7",
    perfAttached: false,
  });
  assert.equal(sleepPromptNoise.firstOutputMs, null);
  assert.equal(sleepPromptNoise.firstRealResultMs, null);
  assert.equal(sleepPromptNoise.progressSampleCount, 0);
  assert.equal(sleepPromptNoise.totalCompletionMs, 1000);
  assert.equal(sleepPromptNoise.completionBasis, "page-prompt-status");
}

/* expected stdout helpers */
{
  const sequence = expectedStdoutFor("long-stream");
  assert.ok(sequence.startsWith("1\n2\n3\n"));
  assert.ok(sequence.endsWith("\n10000"));
  assert.equal(expectedStdoutFor("long-task", { bigLines: 200000 }), "200000 /temp/test/big.txt");
  assert.equal(expectedStdoutFor("long-task", { bigLines: null }), null);
  assert.equal(expectedStdoutFor("interactive-pwd"), "/");
  assert.equal(expectedStdoutFor("directory-ls-temp"), null);
  assert.equal(expectedStdoutFor("network-http-fetch"), null);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-interactive-lines-"));
  try {
    const file = path.join(tmp, "big.txt");
    fs.writeFileSync(file, "a\nb\r\nc\n", "utf8");
    assert.equal(lineCountOfFile(file), 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* built-in NIC peer ARP + UDP echo */
{
  const state = {
    framesReceived: 0,
    arpRequests: 0,
    arpReplies: 0,
    icmpReplies: 0,
    udpEchoes: 0,
    otherFrames: 0,
    errors: 0,
  };
  const guestMac = [0x02, 0, 0, 0, 0, 0x02];
  const arp = new Uint8Array(42);
  arp.fill(0xff, 0, 6);
  arp.set(guestMac, 6);
  arp[12] = 0x08;
  arp[13] = 0x06;
  arp[14] = 0x00;
  arp[15] = 0x01;
  arp[16] = 0x08;
  arp[17] = 0x00;
  arp[18] = 6;
  arp[19] = 4;
  arp[20] = 0x00;
  arp[21] = 0x01;
  arp.set(guestMac, 22);
  arp[28] = 10;
  arp[29] = 0;
  arp[30] = 0;
  arp[31] = 2;
  arp[38] = 10;
  arp[39] = 0;
  arp[40] = 0;
  arp[41] = 1;
  const arpReply = nicPeerFrameReply(arp, state);
  assert.ok(arpReply instanceof Uint8Array);
  assert.equal(arpReply.length, 42);
  assert.equal(state.arpRequests, 1);
  assert.equal(state.arpReplies, 1);
  assert.deepEqual(Array.from(arpReply.subarray(0, 6)), guestMac);
  assert.deepEqual(Array.from(arpReply.subarray(6, 12)), [0x20, 0, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(arpReply.subarray(28, 32)), [10, 0, 0, 1]);
  assert.deepEqual(Array.from(arpReply.subarray(38, 42)), [10, 0, 0, 2]);

  const udp = new Uint8Array(14 + 20 + 8 + 7);
  udp.set([0x20, 0, 0, 0, 0, 1], 0);
  udp.set(guestMac, 6);
  udp[12] = 0x08;
  udp[13] = 0x00;
  udp[14] = 0x45;
  const totalLength = 20 + 8 + 7;
  udp[16] = (totalLength >>> 8) & 255;
  udp[17] = totalLength & 255;
  udp[22] = 64;
  udp[23] = 17;
  udp.set([10, 0, 0, 2], 26);
  udp.set([10, 0, 0, 1], 30);
  udp[34] = 0;
  udp[35] = 7;
  udp[36] = 0;
  udp[37] = 7;
  udp[38] = 0;
  udp[39] = 15;
  udp[42] = 110;
  udp[43] = 101;
  udp[44] = 116;
  udp[45] = 101;
  udp[46] = 99;
  udp[47] = 104;
  udp[48] = 111;
  const echo = nicPeerFrameReply(udp, state);
  assert.ok(echo instanceof Uint8Array);
  assert.equal(echo.length, 49);
  assert.equal(state.udpEchoes, 1);
  assert.deepEqual(Array.from(echo.subarray(0, 6)), guestMac);
  assert.deepEqual(Array.from(echo.subarray(6, 12)), [0x20, 0, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(echo.subarray(42, 49)), [110, 101, 116, 101, 99, 104, 111]);
  assert.equal(nicPeerFrameReply(new Uint8Array(3), state), null);
}

/* evidence hashing contract: deterministic, excludes itself, rejects NUL */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-interactive-sums-"));
  try {
    fs.mkdirSync(path.join(tmp, "process-logs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "report.json"), "{\"ok\":true}\n", "utf8");
    fs.writeFileSync(path.join(tmp, "process-logs", "nic.log"), "virtual port 1 open\n", "utf8");
    const files = writeSha256Sums(tmp);
    assert.deepEqual(files, ["process-logs/nic.log", "report.json"]);
    const lines = fs.readFileSync(path.join(tmp, "SHA256SUMS"), "utf8").trim().split(/\r?\n/);
    assert.equal(lines.length, 2);
    assert.ok(lines.every((line) => /^[0-9a-f]{64} {2}/.test(line)));
    const reportHash = crypto.createHash("sha256").update(fs.readFileSync(path.join(tmp, "report.json"))).digest("hex");
    assert.ok(lines.includes(`${reportHash}  report.json`));
    assert.ok(!lines.some((line) => line.endsWith("SHA256SUMS")));
    fs.writeFileSync(path.join(tmp, "bad.bin"), Buffer.from([0x61, 0x00, 0x62]));
    assert.throws(() => writeSha256Sums(tmp), /contains NUL/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* generated page hook expression is syntactically valid JavaScript */
{
  const expression = pageInstallExpression();
  assert.ok(expression.includes("__i1Interactive"));
  assert.ok(expression.includes("waitPromptState"));
  assert.ok(expression.includes("perfProbeSnapshot"));
  assert.ok(!/__[A-Z_]+__/.test(expression), "all placeholder constants replaced");
  assert.doesNotThrow(() => new Function(`return (${expression});`), "page install expression must parse");
}

/* CLI plan-only does not require roots/chrome and never launches anything */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-interactive-plan-cli-"));
  try {
    const out = path.join(tmp, "out");
    const run = spawnSync(process.execPath, [
      script,
      `--out=${out}`,
      "--plan-only",
      "--workloads=normal",
      "--profile=hot",
      "--generated-at=2026-12-22T00:00:00.000Z",
    ], {
      cwd: path.resolve(here, ".."),
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const stdout = JSON.parse(run.stdout);
    assert.equal(stdout.ok, true);
    assert.equal(stdout.runs, 5);
    assert.equal(stdout.rounds, 5);
    assert.equal(stdout.warmup, 5);
    assert.equal(stdout.scored, 30);
    const plan = JSON.parse(fs.readFileSync(path.join(out, "plan.json"), "utf8"));
    assert.equal(plan.schema, "zeros.performance.i1-interactive-plan/1");
    assert.deepEqual(plan.selection, [...I1_INTERACTIVE_NORMAL_IDS]);
    assert.deepEqual(plan.runs.map((item) => item.variant), Array(5).fill("new"));
    assert.ok(plan.runs.every((item) => item.warmup === 5 && item.scored === 30));
    const helpRun = spawnSync(process.execPath, [script, "--help"], {
      cwd: path.resolve(here, ".."),
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
    });
    assert.equal(helpRun.status, 0, helpRun.stderr || helpRun.stdout);
    assert.match(helpRun.stdout, /--plan-only/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("i1-interactive-probe: registry/ports/CLI, run sequence, nearest-rank stats, honest long-task metrics, NIC peer, SHA256SUMS and plan-only CLI contract ok");
