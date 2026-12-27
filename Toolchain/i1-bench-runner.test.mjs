/**
 * I1 benchmark runner regression tests:
 * - read-only workload manifest/registry structure (44 workloads, ToDo
 *   categories, key thresholds, evidence requirements, no fake results);
 * - plan generation/validation and CLI;
 * - positive JSON/CSV/command-adapter collection, verification and stable
 *   report output (per-round medians, overall nearest-rank quantiles, old/new
 *   variant summaries, speedupFromTimes, copy-once throughput);
 * - negative cases: missing samples/workloads, insufficient samples, timeout,
 *   crash, environment change, tampered hashes, illegal gates, mapping/plan
 *   order mismatches, zero placeholders, malformed inputs.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GATES,
  I1_ALTERNATION_SCHEMA,
  buildAlternationPlan,
  environmentFingerprint,
  speedupFromTimes,
  summarizeSamples,
  validateAlternationPlan,
} from "./i1-bench-lib.mjs";
import {
  I1_CATEGORIES,
  I1_DECISIVE_GAIN_IDS,
  I1_DEFAULT_PLAN_SELECTION,
  I1_WORKLOAD_MANIFEST,
  I1_WORKLOAD_MANIFEST_SCHEMA,
  I1_WORKLOADS,
  getWorkloadById,
  listWorkloadIds,
} from "./i1-workload-manifest.mjs";
import {
  CSV_SAMPLE_COLUMNS,
  I1AdapterTimeoutError,
  I1_RUNNER_PLAN_SCHEMA,
  I1_RUNNER_REPORT_SCHEMA,
  I1_RUNNER_SAMPLES_SCHEMA,
  I1_RUNNER_VERIFY_SCHEMA,
  buildRunnerReport,
  buildSamplePlan,
  collectRunInput,
  collectWithCommandAdapters,
  createCommandAdapter,
  getWorkload,
  listWorkloads,
  loadRunInput,
  parseSampleCsv,
  resolveWorkloadSelection,
  verifyRunInput,
} from "./i1-bench-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "i1-bench-runner.mjs");
const generatedAt = "2026-12-19T00:00:00.000Z";
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-runner-"));

const fixtureEnvironment = {
  host: "fixture-host",
  cpu: "fixture-cpu",
  physicalCores: 8,
  logicalCores: 16,
  ramBytes: 16 * 1024 * 1024 * 1024,
  gpu: { model: "fixture-gpu", driver: "1.2.3" },
  browser: "fixture-browser 1",
  powerMode: "ac",
  backgroundLoad: "none",
  displayHz: 60,
  trace: false,
};
const fixtureBuild = {
  id: "fixture-build",
  commit: "0123456789abcdef0123456789abcdef01234567",
  treeSha256: "a".repeat(64),
  dirty: false,
};
const fixtureEnvFp = environmentFingerprint(fixtureEnvironment);

function sha256Buffer(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function sha256Text(text) {
  return sha256Buffer(Buffer.from(text, "utf8"));
}

function walkFiles(dir, prefix = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    const full = path.join(dir, ...rel.split("/"));
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

function writeSums(dir) {
  const lines = walkFiles(dir)
    .filter((rel) => rel !== "SHA256SUMS")
    .map((rel) => `${sha256Buffer(fs.readFileSync(path.join(dir, ...rel.split("/"))))}  ${rel}`);
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");
}

function makeRunDir(name, run, extraFiles = {}) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "run.json"), `${JSON.stringify(run, null, 2)}\n`, "utf8");
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  writeSums(dir);
  return dir;
}

function runCli(args) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: here,
    encoding: "utf8",
    timeout: 60000,
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = null;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

const oldScoredValues = Array.from({ length: 30 }, (_, index) => 10 + index);
const newScoredValues = Array.from({ length: 30 }, (_, index) => (10 + index) / 2);

function standardValues(run, phase, slot) {
  if (phase === "warmup") return 1 + (slot % 5);
  return run.variant === "old" ? oldScoredValues[slot] : newScoredValues[slot];
}

function makeHotRun(workloadId, options = {}) {
  const plan = buildSamplePlan({
    workloadIds: [workloadId],
    generatedAt,
    ...(options.planOptions ?? {}),
  });
  const planWorkload = plan.workloads[0];
  const values = options.values ?? standardValues;
  const rounds = planWorkload.collection.runs.map((run) => ({
    label: run.label,
    variant: run.variant,
    warmup: Array.from({ length: run.warmup }, (_, slot) => values(run, "warmup", slot)),
    scored: Array.from({ length: run.scored }, (_, slot) => values(run, "scored", slot)),
  }));
  const run = {
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    environment: fixtureEnvironment,
    build: fixtureBuild,
    environmentFingerprintSha256: fixtureEnvFp,
    plan,
    workloads: {
      [workloadId]: {
        benchmark: { id: workloadId, kind: planWorkload.kind, unit: planWorkload.sampleUnit },
        rounds,
      },
    },
  };
  if (options.correctness) run.workloads[workloadId].correctness = options.correctness;
  return { run, plan, rounds };
}

function makeColdRun() {
  const plan = buildSamplePlan({ workloadIds: ["contract-cold-start"], generatedAt });
  const planWorkload = plan.workloads[0];
  const coldStarts = planWorkload.collection.runs.map((run) => ({
    status: "ok",
    value: run.variant === "old" ? 100 + run.round : 50 + run.round,
    variant: run.variant,
  }));
  const run = {
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    environment: fixtureEnvironment,
    build: fixtureBuild,
    plan,
    workloads: {
      "contract-cold-start": {
        benchmark: { id: "contract-cold-start", kind: "cold", unit: "ms" },
        coldStarts,
      },
    },
  };
  return { run, plan, coldStarts };
}

function roundTrip(value) {
  return JSON.parse(JSON.stringify(value));
}

/* 1. Workload manifest/registry is structured contract metadata with no fake results. */
{
  assert.equal(I1_WORKLOAD_MANIFEST.schema, I1_WORKLOAD_MANIFEST_SCHEMA);
  assert.match(I1_WORKLOAD_MANIFEST.authority, /no measurements/i);
  assert.equal(I1_WORKLOADS.length, 44);
  assert.equal(I1_WORKLOAD_MANIFEST.workloads.length, 44);
  assert.deepEqual(I1_WORKLOAD_MANIFEST.sampleGates, DEFAULT_GATES);
  assert.deepEqual([...I1_CATEGORIES], [
    "method",
    "host-controls",
    "cpu-ram",
    "storage",
    "commands",
    "network",
    "graphics-input",
    "scaling-stability",
    "decisive-gains",
  ]);
  const byCategory = Object.fromEntries(I1_CATEGORIES.map((category) => [
    category,
    I1_WORKLOADS.filter((workload) => workload.category === category).length,
  ]));
  assert.deepEqual(byCategory, {
    method: 5,
    "host-controls": 1,
    "cpu-ram": 9,
    storage: 3,
    commands: 7,
    network: 4,
    "graphics-input": 4,
    "scaling-stability": 3,
    "decisive-gains": 8,
  });
  const ids = I1_WORKLOADS.map((workload) => workload.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(listWorkloadIds({ category: "cpu-ram" }).length, 9);
  assert.equal(listWorkloadIds({ collectionMode: "attestation" }).length, 4);
  assert.equal(listWorkloadIds({ collectionMode: "samples" }).length, 40);
  assert.equal(I1_DEFAULT_PLAN_SELECTION.length, 39);
  assert.equal(I1_DEFAULT_PLAN_SELECTION.includes("stress-mixed-60min"), false);
  assert.equal(I1_DEFAULT_PLAN_SELECTION.includes("contract-correctness-precheck"), false);
  assert.equal(getWorkload("cpu-move-1mib-hot")?.thresholds?.p95MaxMs, 2);
  assert.equal(getWorkloadById("not-a-workload"), undefined);

  const manifestGet = (id) => I1_WORKLOADS.find((workload) => workload.id === id);
  assert.deepEqual(manifestGet("contract-hot-sample-gates").thresholds, {
    warmupPerRoundMin: 5,
    scoredPerRoundMin: 30,
    hotRoundsMin: 5,
    coldStartsMin: 10,
    continuousEventsMin: 1000,
  });
  assert.equal(manifestGet("contract-cold-start").samplePlan.coldStarts, 10);
  assert.equal(manifestGet("contract-continuous-events").samplePlan.continuousEvents, 1000);
  assert.equal(manifestGet("cpu-move-1mib-hot").thresholds.p95MaxMs, 2);
  assert.equal(manifestGet("cpu-copy-64mib-hot").thresholds.hostControlRatioMin, 0.5);
  assert.equal(manifestGet("cpu-copy-64mib-hot").throughput.operation, "copy");
  assert.equal(manifestGet("cpu-copy-64mib-hot").throughput.payloadBytes, 64 * 1024 * 1024);
  assert.equal(manifestGet("cpu-pipe-1mib").thresholds.p95MaxMs, 10);
  assert.equal(manifestGet("cpu-mixed-1gib-sched").thresholds.p99MaxMs, 5);
  assert.equal(manifestGet("cpu-mixed-1gib-sched").kind, "continuous");
  assert.equal(manifestGet("storage-cp-1mib-data").thresholds.p95MaxMs, 20);
  assert.equal(manifestGet("storage-cp-1mib-e2e").thresholds.p95MaxMs, 100);
  assert.deepEqual(manifestGet("storage-random-sizes").load.sizesMiB, [1, 16, 64, 512]);
  assert.equal(manifestGet("cmd-wc-1mib").thresholds.p95MaxMs, 500);
  assert.equal(manifestGet("cmd-wc-1mib").thresholds.maxMs, 1000);
  assert.equal(manifestGet("cmd-file-6.3mib").load.payloadMiB, 6.3);
  assert.equal(manifestGet("network-internal-1mib-data").thresholds.p95MaxMs, 20);
  assert.equal(manifestGet("network-internal-64mib-throughput").thresholds.hostControlRatioMin, 0.5);
  assert.equal(manifestGet("network-rtt20-100mbit-16mib").thresholds.minEffectiveMbit, 70);
  assert.equal(manifestGet("network-rtt20-100mbit-16mib").thresholds.forbidPerSegmentStopAndWait, true);
  assert.equal(manifestGet("network-silent-destination").thresholds.maxMs, 800);
  assert.equal(manifestGet("gfx-2k-60hz-mixed-60s").thresholds.p95MaxMs, 20);
  assert.equal(manifestGet("gfx-2k-60hz-mixed-60s").thresholds.droppedFrameRateMax, 0.01);
  assert.equal(manifestGet("gfx-2k-triple-30fps-60s").thresholds.minFps, 30);
  assert.equal(manifestGet("gfx-2k-triple-30fps-60s").thresholds.highRefreshHz, 120);
  assert.equal(manifestGet("input-latency-glyph").thresholds.p95MaxMs, 33);
  assert.equal(manifestGet("input-latency-glyph").thresholds.p99MaxMs, 50);
  assert.equal(manifestGet("input-latency-glyph").thresholds.maxMs, 1000);
  assert.equal(manifestGet("gfx-local-update-readback").collectionMode, "attestation");
  assert.equal(manifestGet("scaling-cores-1-4-7").thresholds.averageRatio7To1Min, 3);
  assert.equal(manifestGet("scaling-cores-1-4-7").thresholds.perRoundSpeedupMaxOverMinMax, 3);
  assert.equal(manifestGet("stress-mixed-60min").thresholds.durationSecondsMin, 3600);
  assert.equal(manifestGet("stress-mixed-60min").executionPolicy.requiresExplicitApproval, true);
  assert.equal(manifestGet("stress-mixed-60min").executionPolicy.dailyGate, false);
  assert.equal(manifestGet("stress-mixed-60min").samplePlan.requiresExplicitApproval, true);
  assert.equal(I1_DECISIVE_GAIN_IDS.length, 8);
  assert.equal(I1_WORKLOAD_MANIFEST.decisiveGains.items.length, 8);
  assert.equal(I1_WORKLOAD_MANIFEST.decisiveGains.target.geometricMeanP50SpeedupMin, 3);
  assert.equal(I1_WORKLOAD_MANIFEST.decisiveGains.target.atLeastTwoRealCommandsSpeedupMin, 5);
  assert.equal(I1_WORKLOAD_MANIFEST.decisiveGains.target.otherPublicWorkloadsP95RegressionMax, 0.1);
  assert.equal(I1_WORKLOAD_MANIFEST.decisiveGains.target.unsupportedOldItems.fixedComparableSubsetMin, 5);
  assert.equal(I1_WORKLOAD_MANIFEST.longRunningPolicy.durationSeconds, 3600);
  assert.equal(I1_WORKLOAD_MANIFEST.longRunningPolicy.dailyGate, false);
  assert.equal(I1_WORKLOAD_MANIFEST.longRunningPolicy.requiresExplicitApproval, true);

  for (const workload of I1_WORKLOADS) {
    assert.ok(typeof workload.id === "string" && workload.id.length > 0);
    assert.ok(I1_CATEGORIES.includes(workload.category));
    assert.ok(workload.evidenceRequirements.length >= 3, `${workload.id} needs evidence requirements`);
    assert.ok(workload.evidenceRequirements.some((item) => /correctness precheck/i.test(item)));
    assert.ok(workload.evidenceRequirements.some((item) => /raw sample/i.test(item)));
    assert.ok(workload.evidenceRequirements.some((item) => /fingerprint/i.test(item)));
    assert.equal("measured" in workload, false, "manifest must not carry measurement results");
    assert.equal("ok" in workload, false, "manifest must not carry pass results");
    assert.equal(workload.longRunning, workload.id === "stress-mixed-60min");
    assert.equal(workload.planByDefault && workload.executionPolicy.requiresExplicitApproval, false);
  }
  assert.ok(manifestGet("gfx-2k-60hz-mixed-60s").evidenceRequirements.some((item) => /rAF callback is not proof/i.test(item)));
  assert.ok(manifestGet("decisive-move-1mib").evidenceRequirements.some((item) => /geometric mean >= 3x/i.test(item)));
  assert.deepEqual(listWorkloads({ category: "commands" }).map((workload) => workload.id), [
    "cmd-wc-1mib",
    "cmd-head-1mib",
    "cmd-file-6.3mib",
    "cmd-cp-1mib",
    "cmd-ls-1000",
    "cmd-cat-controlled-short",
    "cmd-interactive-short",
  ]);
}

/* 2. Plan generation: old/new alternation, gates, cold/switching, CLI, illegal inputs. */
{
  const plan = buildSamplePlan({
    workloadIds: ["cpu-move-1mib-hot", "cmd-wc-1mib"],
    rounds: 5,
    first: "old",
    generatedAt,
  });
  assert.equal(plan.schema, I1_RUNNER_PLAN_SCHEMA);
  assert.equal(plan.gates.warmupPerRoundMin, 5);
  assert.equal(plan.gates.scoredPerRoundMin, 30);
  assert.equal(plan.gates.hotRoundsMin, 5);
  assert.equal(plan.selection.length, 2);
  assert.equal(plan.alternation.schema, I1_ALTERNATION_SCHEMA);
  assert.deepEqual(plan.alternation.entries.map((entry) => entry.variant), [
    "old", "new", "old", "new", "old", "new", "old", "new", "old", "new",
  ]);
  assert.equal(validateAlternationPlan(plan.alternation, { rounds: 5, first: "old", minRounds: 5 }).ok, true);
  assert.equal(plan.workloads.length, 2);
  for (const workload of plan.workloads) {
    assert.equal(workload.collection.mode, "hot");
    assert.equal(workload.collection.warmupPerRound, 5);
    assert.equal(workload.collection.scoredPerRound, 30);
    assert.equal(workload.collection.hotRounds, 5);
    assert.equal(workload.collection.runs.length, 10);
    assert.deepEqual(workload.collection.runs.map((run) => run.variant), [
      "old", "new", "old", "new", "old", "new", "old", "new", "old", "new",
    ]);
    assert.equal(workload.collection.runs[0].warmup, 5);
    assert.equal(workload.collection.runs[0].scored, 30);
    assert.equal(workload.collection.runs[0].label, "round-1-old");
    assert.equal("measured" in workload, false);
  }
  assert.equal(plan.workloads[0].thresholds.p95MaxMs, 2);
  assert.deepEqual(plan, buildSamplePlan({
    workloadIds: ["cpu-move-1mib-hot", "cmd-wc-1mib"],
    rounds: 5,
    first: "old",
    generatedAt,
  }), "plan output is deterministic/stable");
  assert.equal(plan.alternation.entries.some((entry) => entry.variant === "new" && entry.position === 1), true);

  const newFirst = buildSamplePlan({ workloadIds: ["cpu-move-1mib-hot"], rounds: 5, first: "new", generatedAt });
  assert.deepEqual(newFirst.alternation.entries.map((entry) => entry.variant), [
    "new", "old", "new", "old", "new", "old", "new", "old", "new", "old",
  ]);
  assert.equal(validateAlternationPlan(newFirst.alternation, { rounds: 5, first: "new" }).ok, true);

  const coldPlan = buildSamplePlan({ workloadIds: ["contract-cold-start"], generatedAt });
  assert.equal(coldPlan.workloads[0].collection.mode, "cold");
  assert.equal(coldPlan.workloads[0].collection.startsPerVariant, 10);
  assert.equal(coldPlan.workloads[0].collection.runs.length, 20);
  assert.deepEqual(coldPlan.coldAlternation.entries.map((entry) => entry.variant).slice(0, 4), ["old", "new", "old", "new"]);
  assert.equal(validateAlternationPlan(coldPlan.coldAlternation).ok, true);

  const configured = buildSamplePlan({
    workloadIds: ["cpu-move-1mib-hot"],
    rounds: 1,
    gates: { warmupPerRoundMin: 1, scoredPerRoundMin: 2, hotRoundsMin: 1 },
    generatedAt,
  });
  assert.equal(configured.workloads[0].collection.runs[0].warmup, 1);
  assert.equal(configured.workloads[0].collection.runs[0].scored, 2);
  assert.equal(configured.gates.coldStartsMin, 10);
  /* A run that carries the generated plan uses plan.gates by default. */
  const configuredRounds = configured.workloads[0].collection.runs.map((run) => ({
    label: run.label,
    variant: run.variant,
    warmup: [1],
    scored: [run.variant === "old" ? 20 : 10, run.variant === "old" ? 20 : 10],
  }));
  const configuredRun = {
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    environment: fixtureEnvironment,
    build: fixtureBuild,
    plan: configured,
    workloads: {
      "cpu-move-1mib-hot": {
        benchmark: { id: "cpu-move-1mib-hot", kind: "hot", unit: "ms" },
        rounds: configuredRounds,
      },
    },
  };
  const configuredVerify = verifyRunInput(configuredRun, { generatedAt });
  assert.equal(configuredVerify.ok, true, JSON.stringify(configuredVerify.failures));
  assert.equal(configuredVerify.gates.values.warmupPerRoundMin, 1);
  assert.equal(configuredVerify.gates.values.scoredPerRoundMin, 2);
  assert.equal(configuredVerify.workloads[0].speedup.value, 2);

  assert.equal(resolveWorkloadSelection("all").includes("stress-mixed-60min"), false);
  assert.equal(resolveWorkloadSelection("all", { includeLongRunning: true }).includes("stress-mixed-60min"), true);
  assert.throws(() => buildSamplePlan({ workloadIds: ["not-a-workload"], generatedAt }), /unknown workload id/);
  assert.throws(() => buildSamplePlan({ workloadIds: ["cpu-move-1mib-hot"], rounds: 0, generatedAt }), />= 1/);
  assert.throws(() => buildSamplePlan({ workloadIds: ["cpu-move-1mib-hot"], rounds: 4, generatedAt }), /below hotRoundsMin/);
  assert.throws(() => buildSamplePlan({ workloadIds: ["cpu-move-1mib-hot"], first: "newer", generatedAt }), /old.*new/);
  assert.throws(() => buildSamplePlan({ workloadIds: ["cpu-move-1mib-hot"], gates: { scoredPerRoundMin: -1 }, generatedAt }), /non-negative integer/);
  assert.throws(() => buildSamplePlan({ workloadIds: ["cpu-move-1mib-hot"], gates: { bogusGate: 1 }, generatedAt }), /unknown sample gate/);
  assert.throws(() => buildSamplePlan({ workloadIds: ["contract-correctness-precheck"], generatedAt }), /attestation-only/);
  assert.throws(() => buildSamplePlan({ workloadIds: ["stress-mixed-60min"], generatedAt }), /requires explicit approval/);
  const soakPlan = buildSamplePlan({ workloadIds: ["stress-mixed-60min"], includeLongRunning: true, generatedAt });
  assert.equal(soakPlan.workloads[0].executionPolicy.requiresExplicitApproval, true);
  assert.equal(soakPlan.workloads[0].kind, "continuous");
  assert.throws(() => buildSamplePlan({ workloadIds: ["cpu-move-1mib-hot", "cpu-move-1mib-hot"], generatedAt }), /duplicate workload id/);

  const cliPlan = runCli([
    "--plan",
    "--workload=cpu-move-1mib-hot,cmd-wc-1mib",
    "--rounds=5",
    `--generated-at=${generatedAt}`,
  ]);
  assert.equal(cliPlan.status, 0, cliPlan.stdout + cliPlan.stderr);
  assert.equal(cliPlan.json.schema, I1_RUNNER_PLAN_SCHEMA);
  assert.deepEqual(cliPlan.json, plan);
  const outPlan = path.join(tmpRoot, "plan.json");
  const cliPlanOut = runCli(["--plan", "--workload=cpu-move-1mib-hot", "--out", outPlan, `--generated-at=${generatedAt}`]);
  assert.equal(cliPlanOut.status, 0);
  assert.equal(fs.existsSync(outPlan), true);
  assert.equal(JSON.parse(fs.readFileSync(outPlan, "utf8")).schema, I1_RUNNER_PLAN_SCHEMA);
  const cliPlanBad = runCli(["--plan", "--workload=cpu-move-1mib-hot", "--gates={\"scoredPerRoundMin\":-1}"]);
  assert.notEqual(cliPlanBad.status, 0);
  assert.equal(cliPlanBad.json.ok, false);
  const cliSoak = runCli(["--plan", "--workload=stress-mixed-60min", `--generated-at=${generatedAt}`]);
  assert.notEqual(cliSoak.status, 0);
  assert.match(cliSoak.json.error.message, /explicit approval/);
}

/* 3. Positive hot report/verify with JSON inline, correctness, variant summary and speedup. */
let positiveHot;
{
  const { run, plan } = makeHotRun("cpu-move-1mib-hot", {
    correctness: {
      resultSha256: "b".repeat(64),
      exitCode: 0,
      stderr: "",
      writePersistence: true,
      droppedFrames: 0,
      eventCompleteness: true,
      variants: { old: { resultSha256: "c".repeat(64) }, new: { resultSha256: "c".repeat(64) } },
    },
  });
  positiveHot = run;
  const report = buildRunnerReport(run, { generatedAt });
  assert.equal(report.schema, I1_RUNNER_REPORT_SCHEMA);
  assert.deepEqual(Object.keys(report), [
    "schema",
    "generatedAt",
    "environment",
    "environmentAfter",
    "build",
    "plan",
    "gates",
    "hashes",
    "source",
    "workloads",
    "failures",
    "warnings",
    "summary",
    "flags",
    "ok",
  ]);
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  assert.equal(report.generatedAt, generatedAt);
  assert.equal(report.environment.fingerprintSha256, fixtureEnvFp);
  assert.match(report.build.fingerprintSha256, /^[0-9a-f]{64}$/);
  assert.equal(report.environmentAfter.present, false);
  assert.equal(report.environmentAfter.matches, true);
  assert.equal(report.hashes.ok, true);
  assert.equal(report.hashes.environmentFingerprintMatches, true);
  assert.equal(report.plan.ok, true);
  assert.equal(report.plan.documentOk, true);
  assert.equal(report.plan.selectionMatches, true);
  assert.equal(report.gates.ok, true);
  assert.deepEqual(report.failures, []);
  assert.equal(report.summary.workloads, 1);
  assert.equal(report.summary.ok, 1);
  assert.equal(report.summary.failed, 0);
  assert.equal(report.flags.ok, true);
  assert.deepEqual(
    {
      missing: report.flags.missing,
      timeout: report.flags.timeout,
      crash: report.flags.crash,
      environmentChanged: report.flags.environmentChanged,
      invalidSamples: report.flags.invalidSamples,
      mappingMismatch: report.flags.mappingMismatch,
      hashOk: report.flags.hashOk,
      hashMismatch: report.flags.hashMismatch,
      gatesOk: report.flags.gatesOk,
      planOk: report.flags.planOk,
    },
    {
      missing: false,
      timeout: false,
      crash: false,
      environmentChanged: false,
      invalidSamples: false,
      mappingMismatch: false,
      hashOk: true,
      hashMismatch: false,
      gatesOk: true,
      planOk: true,
    },
  );

  const workload = report.workloads[0];
  assert.equal(workload.id, "cpu-move-1mib-hot");
  assert.equal(workload.ok, true);
  assert.equal(workload.status, "ok");
  assert.equal(workload.speedupUnavailableReason, null);
  assert.equal(workload.correctness.resultSha256, "b".repeat(64));
  assert.equal(workload.source, null);
  const bench = workload.benchmarkReport;
  assert.equal(bench.schema, "zeros.zap-rewrite.i1-bench/1");
  assert.equal(bench.ok, true);
  assert.equal(bench.samples.length, 10 * (5 + 30));
  assert.equal(bench.overall.scoredCount, 300);
  assert.equal(bench.overall.validScoredCount, 300);
  assert.equal(bench.rounds.length, 10);
  assert.equal(bench.rounds.every((round) => round.status === "ok"), true);
  assert.equal(bench.rounds[0].median, 24);
  assert.equal(bench.rounds[1].median, 12);
  const expectedOverall = summarizeSamples([
    ...Array.from({ length: 5 }, () => oldScoredValues).flat(),
    ...Array.from({ length: 5 }, () => newScoredValues).flat(),
  ]);
  assert.deepEqual(bench.overall.stats, expectedOverall);
  assert.equal(bench.overall.stats.p50, 16);
  assert.equal(bench.overall.stats.max, 39);
  const expectedOld = summarizeSamples(Array.from({ length: 5 }, () => oldScoredValues).flat());
  const expectedNew = summarizeSamples(Array.from({ length: 5 }, () => newScoredValues).flat());
  assert.deepEqual(workload.variantSummary.old, expectedOld);
  assert.deepEqual(workload.variantSummary.new, expectedNew);
  assert.equal(workload.variantSummary.old.p50, 24);
  assert.equal(workload.variantSummary.new.p50, 12);
  assert.equal(workload.speedup.formula, "oldP50Ms/newP50Ms");
  assert.equal(workload.speedup.oldP50Ms, 24);
  assert.equal(workload.speedup.newP50Ms, 12);
  assert.equal(workload.speedup.value, speedupFromTimes(24, 12));
  assert.equal(workload.speedup.value, 2);
  assert.equal(workload.speedup.perRound.length, 5);
  assert.equal(workload.speedup.perRound.every((item) => item.value === 2), true);
  assert.equal(workload.benchmarkReport.plan.validation.ok, true);
  assert.equal(JSON.stringify(roundTrip(report)).length > 1000, true, "report JSON round-trips");

  const verify = verifyRunInput(run, { generatedAt });
  assert.equal(verify.schema, I1_RUNNER_VERIFY_SCHEMA);
  assert.equal(verify.ok, true);
  assert.equal(verify.environment.fingerprintSha256, fixtureEnvFp);
  assert.equal(verify.flags.ok, true);
  assert.equal(verify.workloads[0].ok, true);
  assert.equal(verify.workloads[0].counts.gatesOk, true);
  assert.deepEqual(verify.workloads[0].counts.gates, {
    warmupPerRound: 5,
    scoredPerRound: 30,
    hotRounds: 10,
    coldStarts: 0,
    continuousEvents: null,
  });
  assert.equal(verify.workloads[0].speedup.value, 2);
  assert.equal(verify.plan.ok, true);

  const dir = makeRunDir("positive-hot", run);
  const cliVerify = runCli([
    "--verify", "--run-dir", dir, "--require-hashes", `--generated-at=${generatedAt}`,
  ]);
  assert.equal(cliVerify.status, 0, cliVerify.stdout + cliVerify.stderr);
  assert.equal(cliVerify.json.schema, I1_RUNNER_VERIFY_SCHEMA);
  assert.equal(cliVerify.json.ok, true);
  assert.equal(cliVerify.json.hashes.present, true);
  assert.equal(cliVerify.json.hashes.required, true);
  assert.equal(cliVerify.json.hashes.checks.verified, 1);
  const reportOut = path.join(tmpRoot, "report.json");
  const cliReport = runCli([
    "--report", "--run-dir", dir, "--require-hashes", `--generated-at=${generatedAt}`, `--out=${reportOut}`,
  ]);
  assert.equal(cliReport.status, 0, cliReport.stdout + cliReport.stderr);
  assert.equal(cliReport.json.ok, true);
  assert.equal(cliReport.json.schema, I1_RUNNER_REPORT_SCHEMA);
  assert.equal(cliReport.json.workloads[0].speedup.value, 2);
  assert.equal(fs.existsSync(reportOut), true);
  assert.equal(JSON.parse(fs.readFileSync(reportOut, "utf8")).ok, true);
}

/* 4. Copy-once throughput from real wall-clock samples. */
{
  const { run } = makeHotRun("cpu-copy-64mib-hot", {
    values: (round, phase) => (phase === "warmup" ? 1 : round.variant === "old" ? 100 : 50),
  });
  const report = buildRunnerReport(run, { generatedAt });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  const workload = report.workloads[0];
  assert.equal(workload.variantSummary.old.p50, 100);
  assert.equal(workload.variantSummary.new.p50, 50);
  assert.equal(workload.speedup.value, 2);
  const tp = workload.throughput;
  const payloadBytes = 64 * 1024 * 1024;
  assert.equal(tp.operation, "copy");
  assert.equal(tp.payloadBytes, payloadBytes);
  assert.equal(tp.operations, 1);
  assert.deepEqual(tp.internalLegs, ["read", "write"]);
  assert.equal(tp.effectiveBytes, payloadBytes, "copy payload counts once, not read+write twice");
  assert.equal(tp.countedOnce, true);
  assert.equal(tp.old.effectiveBytes, payloadBytes);
  assert.equal(tp.new.effectiveBytes, payloadBytes);
  assert.equal(tp.old.wallMs, 100);
  assert.equal(tp.new.wallMs, 50);
  assert.equal(tp.old.mibPerSecond, 640);
  assert.equal(tp.new.mibPerSecond, 1280);
  assert.equal(tp.new.bytesPerSecond, payloadBytes / 0.05);
  assert.equal(tp.overall.effectiveBytes, payloadBytes);
  assert.equal(tp.overall.countedOnce, true);
  const verify = verifyRunInput(run, { generatedAt });
  assert.equal(verify.ok, true);
  assert.equal(verify.workloads[0].throughput.effectiveBytes, payloadBytes);
  assert.equal(verify.workloads[0].throughput.oldMibPerSecond, 640);
  assert.equal(verify.workloads[0].throughput.newMibPerSecond, 1280);
}

/* 5. Cold-start workload plan/report (old/new independent starts). */
{
  const { run } = makeColdRun();
  const report = buildRunnerReport(run, { generatedAt });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  const workload = report.workloads[0];
  assert.equal(workload.kind, "cold");
  assert.equal(workload.benchmarkReport.coldStarts.count, 20);
  assert.equal(workload.benchmarkReport.coldStarts.stats.count, 20);
  assert.equal(workload.benchmarkReport.gates.counts.coldStarts, 20);
  assert.equal(workload.benchmarkReport.gates.ok, true);
  assert.equal(workload.variantSummary.old.p50, 105);
  assert.equal(workload.variantSummary.new.p50, 55);
  assert.equal(workload.speedup.oldP50Ms, 105);
  assert.equal(workload.speedup.newP50Ms, 55);
  assert.equal(workload.speedup.value, speedupFromTimes(105, 55));
  assert.equal(workload.speedup.perRound.length, 0);
  assert.equal(workload.ok, true);
  assert.equal(verifyRunInput(run, { generatedAt }).ok, true);
}

/* 6. CSV and external JSON sample sources + SHA256SUMS verification. */
{
  const { run, rounds } = makeHotRun("cpu-move-1mib-hot");
  const rows = [CSV_SAMPLE_COLUMNS.join(",")];
  for (const round of rounds) {
    const roundNumber = Number(/^round-(\d+)-/.exec(round.label)[1]);
    for (const phase of ["warmup", "scored"]) {
      round[phase].forEach((value, slot) => {
        rows.push([
          "cpu-move-1mib-hot",
          String(roundNumber),
          round.variant,
          round.label,
          phase,
          String(slot),
          "ok",
          String(value),
          "",
          "",
          fixtureEnvFp,
          "",
        ].join(","));
      });
    }
  }
  const csvText = `${rows.join("\n")}\n`;
  const csvRun = {
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    environment: fixtureEnvironment,
    build: fixtureBuild,
    environmentFingerprintSha256: fixtureEnvFp,
    plan: run.plan,
    workloads: {
      "cpu-move-1mib-hot": {
        benchmark: { id: "cpu-move-1mib-hot", kind: "hot", unit: "ms" },
        source: { format: "csv", file: "raw/samples.csv" },
      },
    },
  };
  const dir = makeRunDir("csv-positive", csvRun, { "raw/samples.csv": csvText });
  const parsed = parseSampleCsv(csvText, { workloadId: "cpu-move-1mib-hot" });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.equal(parsed.rowCount, 350);
  assert.equal(parsed.workload.rounds.length, 10);
  assert.equal(parsed.workload.rounds[0].scored.length, 30);
  assert.equal(parsed.workload.rounds[0].warmup[0].value, 1);
  assert.equal(parsed.workload.rounds[0].scored[0].value, 10);

  const loaded = loadRunInput(dir);
  assert.deepEqual(loaded.loadErrors, []);
  assert.deepEqual(loaded.parseErrors, []);
  assert.equal(loaded.hashCheck.present, true);
  assert.equal(loaded.hashCheck.ok, true);
  assert.equal(loaded.hashCheck.verified, 2);
  assert.equal(loaded.raw.workloads["cpu-move-1mib-hot"].source.format, "csv");
  assert.match(loaded.raw.workloads["cpu-move-1mib-hot"].source.sha256, /^[0-9a-f]{64}$/);
  const report = buildRunnerReport(loaded.raw, {
    generatedAt,
    hashCheck: loaded.hashCheck,
    loadErrors: loaded.loadErrors,
    parseErrors: loaded.parseErrors,
    source: loaded.source,
    requireHashes: true,
  });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  assert.equal(report.hashes.ok, true);
  assert.equal(report.hashes.checks.verified, 2);
  assert.equal(report.source.runSha256.length, 64);
  assert.equal(report.workloads[0].source.format, "csv");
  assert.equal(report.workloads[0].benchmarkReport.samples.length, 350);
  assert.equal(report.workloads[0].speedup.value, 2);

  const cliVerify = runCli(["--verify", "--run-dir", dir, "--require-hashes", `--generated-at=${generatedAt}`]);
  assert.equal(cliVerify.status, 0, cliVerify.stdout + cliVerify.stderr);
  assert.equal(cliVerify.json.ok, true);
  assert.equal(cliVerify.json.hashes.checks.verified, 2);
  const cliCollect = runCli(["--collect", "--run-dir", dir, `--generated-at=${generatedAt}`]);
  assert.equal(cliCollect.status, 0, cliCollect.stdout + cliCollect.stderr);
  assert.equal(cliCollect.json.schema, I1_RUNNER_SAMPLES_SCHEMA);
  assert.equal(cliCollect.json.ok, true);
  assert.equal(cliCollect.json.hashCheck.present, true);
  assert.equal(cliCollect.json.loadErrors.length, 0);
  assert.equal(cliCollect.json.workloads["cpu-move-1mib-hot"].rounds.length, 10);
  const collectedFile = path.join(tmpRoot, "collected.json");
  fs.writeFileSync(collectedFile, JSON.stringify(cliCollect.json, null, 2), "utf8");
  const verifyCollected = runCli(["--verify", "--input", collectedFile, `--generated-at=${generatedAt}`]);
  assert.equal(verifyCollected.status, 0, verifyCollected.stdout + verifyCollected.stderr);
  assert.equal(verifyCollected.json.ok, true);
  assert.equal(verifyCollected.json.workloads[0].speedup.value, 2);

  /* External JSON source file. */
  const jsonDir = path.join(tmpRoot, "json-source");
  fs.mkdirSync(path.join(jsonDir, "raw"), { recursive: true });
  const rawJsonRun = {
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    environment: fixtureEnvironment,
    build: fixtureBuild,
    plan: run.plan,
    workloads: {
      "cpu-move-1mib-hot": {
        benchmark: { id: "cpu-move-1mib-hot", kind: "hot", unit: "ms" },
        source: { format: "json", file: "raw/workload.json" },
      },
    },
  };
  fs.writeFileSync(path.join(jsonDir, "run.json"), `${JSON.stringify(rawJsonRun, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(jsonDir, "raw", "workload.json"), `${JSON.stringify({ rounds }, null, 2)}\n`, "utf8");
  writeSums(jsonDir);
  const cliJson = runCli(["--report", "--run-dir", jsonDir, "--require-hashes", `--generated-at=${generatedAt}`]);
  assert.equal(cliJson.status, 0, cliJson.stdout + cliJson.stderr);
  assert.equal(cliJson.json.ok, true);
  assert.equal(cliJson.json.workloads[0].source.format, "json");
  assert.equal(cliJson.json.workloads[0].benchmarkReport.samples.length, 350);

  const csvSingleBad = parseSampleCsv("phase,slot,status\nscored,0,ok\n", { workloadId: "cpu-move-1mib-hot" });
  assert.equal(csvSingleBad.ok, false);
  assert.ok(csvSingleBad.errors.some((error) => error.code === "invalid-csv-value" || error.code === "missing-csv-column"));

  const quotedCsv = parseSampleCsv(
    "phase,round,slot,status,message\nscored,1,0,timeout,\"deadline, \"\"hard\"\"\"\n",
    { workloadId: "cpu-move-1mib-hot" },
  );
  assert.equal(quotedCsv.ok, true, JSON.stringify(quotedCsv.errors));
  assert.equal(quotedCsv.workload.rounds.length, 1);
  assert.equal(quotedCsv.workload.rounds[0].scored[0].status, "timeout");
  assert.equal(quotedCsv.workload.rounds[0].scored[0].message, "deadline, \"hard\"");

  const zeroCsv = parseSampleCsv(
    "phase,round,slot,status,value\nscored,1,0,ok,0\n",
    { workloadId: "cpu-move-1mib-hot" },
  );
  assert.equal(zeroCsv.ok, true);
  const zeroCsvEntry = zeroCsv.workload.rounds[0].scored[0];
  assert.equal(zeroCsvEntry.status, "ok");
  assert.equal(zeroCsvEntry.value, 0, "zero is preserved for downstream rejection, not silently accepted");
}

/* 7. Command adapter interface: real probes, timeout/crash/invalid classification, collection. */
{
  const adapterOk = createCommandAdapter({
    command: process.execPath,
    args: ["-e", "process.stdout.write(JSON.stringify({value: 1.5}))"],
    parseStdout: true,
    timeoutMs: 10000,
  });
  const okResult = adapterOk({ phase: "scored", variant: "old", slot: 0 });
  assert.equal(okResult.status, "ok");
  assert.equal(okResult.value, 1.5);
  assert.equal(okResult.exitCode, 0);
  assert.ok(okResult.wallMs >= 0);

  const wallAdapter = createCommandAdapter({
    command: process.execPath,
    args: ["-e", "process.stdout.write('x')"],
    timeoutMs: 10000,
  });
  const wallResult = wallAdapter({});
  assert.equal(wallResult.status, "ok");
  assert.ok(wallResult.value > 0 && Number.isFinite(wallResult.value));

  const timeoutAdapter = createCommandAdapter({
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
    timeoutMs: 150,
  });
  const started = Date.now();
  const timeoutResult = timeoutAdapter({});
  const elapsed = Date.now() - started;
  assert.equal(timeoutResult.status, "timeout");
  assert.match(timeoutResult.message, /timed out/);
  assert.ok(elapsed < 3000, `timeout returned promptly (${String(elapsed)} ms)`);

  const crashAdapter = createCommandAdapter({
    command: process.execPath,
    args: ["-e", "process.exit(3)"],
    timeoutMs: 10000,
  });
  const crashResult = crashAdapter({});
  assert.equal(crashResult.status, "crash");
  assert.equal(crashResult.exitCode, 3);

  const missingCommand = createCommandAdapter({
    command: path.join(tmpRoot, "definitely-not-a-command.exe"),
    timeoutMs: 5000,
  });
  assert.equal(missingCommand({}).status, "crash");

  const badJsonAdapter = createCommandAdapter({
    command: process.execPath,
    args: ["-e", "process.stdout.write('not-json')"],
    parseStdout: true,
    timeoutMs: 10000,
  });
  assert.equal(badJsonAdapter({}).status, "invalid");

  assert.throws(() => createCommandAdapter({ command: "" }), /non-empty string/);
  assert.throws(() => createCommandAdapter({ command: process.execPath, timeoutMs: 0 }), />= 1/);
  const dynamicAdapter = createCommandAdapter({
    command: process.execPath,
    args: (context) => [
      "-e",
      `process.stdout.write(${JSON.stringify(JSON.stringify({ value: context.variant === "old" ? 3 : 2 }))})`,
    ],
    parseStdout: true,
    timeoutMs: 10000,
  });
  assert.equal(dynamicAdapter({ variant: "old" }).value, 3);
  assert.equal(dynamicAdapter({ variant: "new" }).value, 2);

  const plan = buildSamplePlan({
    workloadIds: ["cpu-move-1mib-hot"],
    rounds: 1,
    gates: { warmupPerRoundMin: 1, scoredPerRoundMin: 2, hotRoundsMin: 1 },
    generatedAt,
  });
  const adapter = (context) => (context.variant === "old" ? 20 : 10);
  const collected = collectWithCommandAdapters({
    plan,
    adapters: { "cpu-move-1mib-hot": adapter },
    environment: fixtureEnvironment,
    build: fixtureBuild,
    generatedAt,
  });
  assert.equal(collected.schema, I1_RUNNER_SAMPLES_SCHEMA);
  assert.equal(collected.workloads["cpu-move-1mib-hot"].rounds.length, 2);
  assert.equal(collected.workloads["cpu-move-1mib-hot"].rounds[0].warmup.length, 1);
  assert.equal(collected.workloads["cpu-move-1mib-hot"].rounds[0].scored.length, 2);
  const report = buildRunnerReport(collected, { generatedAt });
  assert.equal(report.ok, true, JSON.stringify(report.failures));
  assert.equal(report.workloads[0].speedup.value, 2);
  assert.equal(report.workloads[0].variantSummary.old.p50, 20);
  assert.equal(report.workloads[0].variantSummary.new.p50, 10);
  assert.equal(verifyRunInput(collected, { generatedAt }).ok, true);

  const timeoutCollected = collectWithCommandAdapters({
    plan,
    adapters: {
      "cpu-move-1mib-hot": (context) => {
        if (context.variant === "old") return 20;
        if (context.slot === 0) return { status: "timeout", message: "deadline" };
        return 10;
      },
    },
    environment: fixtureEnvironment,
    build: fixtureBuild,
    generatedAt,
  });
  const timeoutReport = buildRunnerReport(timeoutCollected, { generatedAt });
  assert.equal(timeoutReport.ok, false);
  assert.equal(timeoutReport.flags.timeout, true);
  assert.equal(timeoutReport.workloads[0].speedup, null);
  assert.equal(timeoutReport.workloads[0].speedupUnavailableReason, "workload-failed");

  const thrownTimeout = collectWithCommandAdapters({
    plan,
    adapters: {
      "cpu-move-1mib-hot": (context) => {
        if (context.variant === "new" && context.slot === 0) throw new I1AdapterTimeoutError("slow probe");
        return context.variant === "old" ? 20 : 10;
      },
    },
    environment: fixtureEnvironment,
    build: fixtureBuild,
    generatedAt,
  });
  const thrownTimeoutReport = buildRunnerReport(thrownTimeout, { generatedAt });
  assert.equal(thrownTimeoutReport.ok, false);
  assert.equal(thrownTimeoutReport.flags.timeout, true);

  const thrownCrash = collectWithCommandAdapters({
    plan,
    adapters: {
      "cpu-move-1mib-hot": (context) => {
        if (context.variant === "old" && context.phase === "scored") throw new Error("boom");
        return context.variant === "old" ? 20 : 10;
      },
    },
    environment: fixtureEnvironment,
    build: fixtureBuild,
    generatedAt,
  });
  const thrownCrashReport = buildRunnerReport(thrownCrash, { generatedAt });
  assert.equal(thrownCrashReport.ok, false);
  assert.equal(thrownCrashReport.flags.crash, true);

  const missingAdapterCollected = collectWithCommandAdapters({
    plan,
    adapters: {},
    environment: fixtureEnvironment,
    build: fixtureBuild,
    generatedAt,
  });
  const missingAdapterVerify = verifyRunInput(missingAdapterCollected, { generatedAt });
  assert.equal(missingAdapterVerify.ok, false);
  assert.equal(missingAdapterVerify.flags.missing, true);
  assert.ok(missingAdapterVerify.failures.some((failure) => failure.code === "missing-workload"));

  /* Continuous workloads require an explicit events collector. */
  const continuousPlan = buildSamplePlan({
    workloadIds: ["contract-continuous-events"],
    rounds: 1,
    gates: {
      warmupPerRoundMin: 1,
      scoredPerRoundMin: 1,
      hotRoundsMin: 1,
      continuousEventsMin: 1000,
    },
    generatedAt,
  });
  const continuousCollected = collectWithCommandAdapters({
    plan: continuousPlan,
    adapters: {
      "contract-continuous-events": {
        probe: (context) => (context.variant === "old" ? 20 : 10),
        events: () => ({ events: 1000, samples: [5, 6, 7] }),
      },
    },
    environment: fixtureEnvironment,
    build: fixtureBuild,
    generatedAt,
  });
  const continuousReport = buildRunnerReport(continuousCollected, { generatedAt });
  assert.equal(continuousReport.ok, true, JSON.stringify(continuousReport.failures));
  assert.equal(continuousReport.workloads[0].benchmarkReport.continuous.events, 1000);
  assert.equal(continuousReport.workloads[0].benchmarkReport.continuous.stats.count, 3);
  assert.equal(continuousReport.workloads[0].speedup.value, 2);

  const continuousNoEvents = collectWithCommandAdapters({
    plan: continuousPlan,
    adapters: {
      "contract-continuous-events": () => 5,
    },
    environment: fixtureEnvironment,
    build: fixtureBuild,
    generatedAt,
  });
  const continuousNoEventsReport = buildRunnerReport(continuousNoEvents, { generatedAt });
  assert.equal(continuousNoEventsReport.ok, false);
  assert.equal(continuousNoEventsReport.flags.invalidSamples, true);
  assert.ok(continuousNoEventsReport.failures.some((failure) => failure.code === "invalid-continuous-events"));
}

/* 8. Positive collect on JSON bundle + missing input failures. */
{
  const { run } = makeHotRun("cpu-move-1mib-hot");
  const jsonPath = path.join(tmpRoot, "inline-run.json");
  fs.writeFileSync(jsonPath, `${JSON.stringify(run, null, 2)}\n`, "utf8");
  const collected = collectRunInput(jsonPath, { generatedAt });
  assert.equal(collected.ok, true);
  assert.equal(collected.schema, I1_RUNNER_SAMPLES_SCHEMA);
  assert.equal(collected.source.kind, "json");
  assert.equal(collected.source.sha256, sha256Text(JSON.stringify(run, null, 2) + "\n"));
  assert.equal(verifyRunInput(collected, { generatedAt }).ok, true);

  const missingCollect = collectRunInput(path.join(tmpRoot, "does-not-exist"), { generatedAt });
  assert.equal(missingCollect.ok, false);
  assert.ok(missingCollect.errors.some((error) => error.code === "input-missing"));
  const missingCli = runCli(["--collect", "--run-dir", path.join(tmpRoot, "does-not-exist")]);
  assert.notEqual(missingCli.status, 0);
  assert.equal(missingCli.json.ok, false);

  const badJsonPath = path.join(tmpRoot, "bad.json");
  fs.writeFileSync(badJsonPath, "{ not json", "utf8");
  const badLoad = loadRunInput(badJsonPath);
  assert.equal(badLoad.raw, null);
  assert.ok(badLoad.loadErrors.some((error) => error.code === "invalid-json"));
  const badVerify = verifyRunInput(badLoad.raw, {
    generatedAt,
    loadErrors: badLoad.loadErrors,
    parseErrors: badLoad.parseErrors,
    hashCheck: badLoad.hashCheck,
    source: badLoad.source,
  });
  assert.equal(badVerify.ok, false);
  assert.ok(badVerify.failures.some((failure) => failure.code === "invalid-json"));
  assert.equal(badVerify.environment, null);
  assert.equal(badVerify.build, null);
}

/* 9. Negative samples: missing, timeout, crash, zero placeholder, environment change. */
{
  const { run } = makeHotRun("cpu-move-1mib-hot");

  const missing = roundTrip(run);
  missing.workloads["cpu-move-1mib-hot"].rounds[0].scored[3] = null;
  const missingReport = buildRunnerReport(missing, { generatedAt });
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.flags.missing, true);
  assert.equal(missingReport.workloads[0].benchmarkReport.ok, false);
  assert.equal(missingReport.workloads[0].benchmarkReport.rounds[0].status, "failed");
  assert.equal(missingReport.workloads[0].benchmarkReport.rounds[0].stats, null);
  assert.equal(missingReport.workloads[0].benchmarkReport.overall.stats, null);
  assert.equal(missingReport.workloads[0].speedup, null);
  assert.equal(missingReport.workloads[0].speedupUnavailableReason, "workload-failed");
  const missingSample = missingReport.workloads[0].benchmarkReport.samples.find((sample) => sample.index === 8);
  assert.equal(missingSample.status, "missing");
  assert.equal(missingSample.value, null);
  assert.equal(missingReport.workloads[0].benchmarkReport.samples.some((sample) => sample.value === 0), false);
  const missingVerify = verifyRunInput(missing, { generatedAt });
  assert.equal(missingVerify.ok, false);
  assert.equal(missingVerify.flags.missing, true);
  assert.ok(missingVerify.failures.some((failure) => failure.code === "missing"));

  const timeout = roundTrip(run);
  timeout.workloads["cpu-move-1mib-hot"].rounds[0].scored[0] = { status: "timeout", message: "wall deadline exceeded" };
  const timeoutReport = buildRunnerReport(timeout, { generatedAt });
  assert.equal(timeoutReport.ok, false);
  assert.equal(timeoutReport.flags.timeout, true);
  assert.equal(timeoutReport.workloads[0].benchmarkReport.samples.find((sample) => sample.index === 5).value, null);
  assert.equal(timeoutReport.workloads[0].benchmarkReport.overall.stats, null);
  assert.equal(timeoutReport.workloads[0].speedup, null);
  assert.ok(timeoutReport.failures.some((failure) => failure.workload === "cpu-move-1mib-hot" && failure.code === "timeout"));
  assert.equal(verifyRunInput(timeout, { generatedAt }).flags.timeout, true);

  const crash = roundTrip(run);
  crash.workloads["cpu-move-1mib-hot"].rounds[2].scored[1] = { status: "crash", message: "worker exited with code 3" };
  const crashReport = buildRunnerReport(crash, { generatedAt });
  assert.equal(crashReport.ok, false);
  assert.equal(crashReport.flags.crash, true);
  assert.equal(crashReport.workloads[0].benchmarkReport.overall.stats, null);
  assert.equal(crashReport.workloads[0].speedup, null);
  assert.equal(verifyRunInput(crash, { generatedAt }).flags.crash, true);

  const zero = roundTrip(run);
  zero.workloads["cpu-move-1mib-hot"].rounds[0].scored[0] = 0;
  const zeroReport = buildRunnerReport(zero, { generatedAt });
  assert.equal(zeroReport.ok, false);
  assert.equal(zeroReport.flags.invalidSamples, true);
  assert.equal(zeroReport.workloads[0].benchmarkReport.overall.stats, null);
  assert.equal(zeroReport.workloads[0].benchmarkReport.samples.find((sample) => sample.index === 5).value, null);

  const envChanged = roundTrip(run);
  envChanged.environmentAfter = { ...fixtureEnvironment, backgroundLoad: "browser update running" };
  const envChangedReport = buildRunnerReport(envChanged, { generatedAt });
  assert.equal(envChangedReport.ok, false);
  assert.equal(envChangedReport.flags.environmentChanged, true);
  assert.equal(envChangedReport.environmentAfter.present, true);
  assert.equal(envChangedReport.environmentAfter.matches, false);
  assert.equal(envChangedReport.workloads[0].benchmarkReport.overall.stats, null);
  assert.equal(envChangedReport.workloads[0].speedup, null);
  const envChangedVerify = verifyRunInput(envChanged, { generatedAt });
  assert.equal(envChangedVerify.ok, false);
  assert.equal(envChangedVerify.flags.environmentChanged, true);
  assert.ok(envChangedVerify.failures.some((failure) => failure.code === "environment-changed"));

  const sampleEnvChanged = roundTrip(run);
  sampleEnvChanged.workloads["cpu-move-1mib-hot"].rounds[0].scored[0] = {
    status: "ok",
    value: 10,
    environmentId: "f".repeat(64),
  };
  const sampleEnvReport = buildRunnerReport(sampleEnvChanged, { generatedAt });
  assert.equal(sampleEnvReport.ok, false);
  assert.equal(sampleEnvReport.flags.environmentChanged, true);
  assert.equal(sampleEnvReport.workloads[0].benchmarkReport.samples.find((sample) => sample.index === 5).value, null);

  const roundEnvChanged = roundTrip(run);
  roundEnvChanged.workloads["cpu-move-1mib-hot"].rounds[0].environment = {
    ...fixtureEnvironment,
    cpu: "different-cpu",
  };
  const roundEnvReport = buildRunnerReport(roundEnvChanged, { generatedAt });
  assert.equal(roundEnvReport.ok, false);
  assert.equal(roundEnvReport.flags.environmentChanged, true);
}

/* 10. Insufficient samples, missing workload, plan/protocol mismatch. */
{
  const { run } = makeHotRun("cpu-move-1mib-hot");

  const shortScored = roundTrip(run);
  shortScored.workloads["cpu-move-1mib-hot"].rounds[0].scored.pop();
  const shortScoredReport = buildRunnerReport(shortScored, { generatedAt });
  assert.equal(shortScoredReport.ok, false);
  assert.equal(shortScoredReport.flags.gatesOk, false);
  assert.equal(shortScoredReport.gates.ok, false);
  assert.equal(shortScoredReport.workloads[0].benchmarkReport.gates.ok, false);
  assert.ok(shortScoredReport.workloads[0].benchmarkReport.gates.failures.some(
    (failure) => failure.gate === "scoredPerRoundMin" && failure.actual === 29,
  ));
  assert.ok(shortScoredReport.failures.some(
    (failure) => failure.code === "sample-gate-failed" && failure.gate === "scoredPerRoundMin",
  ));
  assert.equal(shortScoredReport.workloads[0].speedup, null);
  assert.equal(shortScoredReport.workloads[0].speedupUnavailableReason, "sample-gates-failed");
  assert.equal(verifyRunInput(shortScored, { generatedAt }).flags.gatesOk, false);

  const fewRounds = roundTrip(run);
  delete fewRounds.plan;
  fewRounds.workloads["cpu-move-1mib-hot"].rounds = fewRounds.workloads["cpu-move-1mib-hot"].rounds.slice(0, 4);
  const fewRoundsReport = buildRunnerReport(fewRounds, { generatedAt });
  assert.equal(fewRoundsReport.ok, false);
  assert.equal(fewRoundsReport.flags.gatesOk, false);
  assert.ok(fewRoundsReport.workloads[0].benchmarkReport.gates.failures.some(
    (failure) => failure.gate === "hotRoundsMin" && failure.actual === 4,
  ));

  const missingWorkload = roundTrip(run);
  missingWorkload.workloads = {};
  const missingWorkloadVerify = verifyRunInput(missingWorkload, { generatedAt });
  assert.equal(missingWorkloadVerify.ok, false);
  assert.equal(missingWorkloadVerify.flags.missing, true);
  assert.equal(missingWorkloadVerify.plan.selectionMatches, false);
  assert.ok(missingWorkloadVerify.failures.some((failure) => failure.code === "missing-workload"));
  assert.equal(missingWorkloadVerify.summary.failed, 1);

  const missingScoredArray = roundTrip(run);
  delete missingScoredArray.workloads["cpu-move-1mib-hot"].rounds;
  const missingRoundsVerify = verifyRunInput(missingScoredArray, { generatedAt });
  assert.equal(missingRoundsVerify.ok, false);
  assert.equal(missingRoundsVerify.flags.mappingMismatch, true);
  assert.ok(missingRoundsVerify.failures.some((failure) => failure.code === "plan-order-mismatch"));
}

/* 11. Tampered hashes: declared fingerprint mismatch and directory SHA256SUMS tamper. */
{
  const { run } = makeHotRun("cpu-move-1mib-hot");
  const badEnvFp = roundTrip(run);
  badEnvFp.environmentFingerprintSha256 = "0".repeat(64);
  const badEnvReport = buildRunnerReport(badEnvFp, { generatedAt });
  assert.equal(badEnvReport.ok, false);
  assert.equal(badEnvReport.flags.hashOk, false);
  assert.equal(badEnvReport.flags.hashMismatch, true);
  assert.equal(badEnvReport.hashes.environmentFingerprintMatches, false);
  assert.ok(badEnvReport.hashes.errors.some((error) => error.code === "hash-mismatch"));
  assert.ok(badEnvReport.failures.some((failure) => failure.code === "hash-mismatch" && failure.scope === "hash"));
  assert.equal(badEnvReport.workloads[0].benchmarkReport.overall.stats, null);
  assert.equal(badEnvReport.workloads[0].speedup, null);
  assert.equal(verifyRunInput(badEnvFp, { generatedAt }).flags.hashMismatch, true);

  const badBuildFp = roundTrip(run);
  badBuildFp.buildFingerprintSha256 = "1".repeat(64);
  const badBuildVerify = verifyRunInput(badBuildFp, { generatedAt });
  assert.equal(badBuildVerify.ok, false);
  assert.equal(badBuildVerify.flags.hashMismatch, true);
  assert.ok(badBuildVerify.failures.some((failure) => failure.code === "hash-mismatch" && failure.target === "build"));

  const malformedHash = roundTrip(run);
  malformedHash.environmentFingerprintSha256 = "not-a-hash";
  const malformedHashVerify = verifyRunInput(malformedHash, { generatedAt });
  assert.equal(malformedHashVerify.ok, false);
  assert.equal(malformedHashVerify.flags.hashMismatch, true);
  assert.ok(malformedHashVerify.failures.some((failure) => failure.code === "invalid-hash"));

  const tamperDir = makeRunDir("hash-tamper", run);
  const before = runCli(["--verify", "--run-dir", tamperDir, "--require-hashes", `--generated-at=${generatedAt}`]);
  assert.equal(before.status, 0, before.stdout + before.stderr);
  const runFile = path.join(tamperDir, "run.json");
  fs.writeFileSync(runFile, `${fs.readFileSync(runFile, "utf8")}\n`, "utf8");
  const after = runCli(["--verify", "--run-dir", tamperDir, "--require-hashes", `--generated-at=${generatedAt}`]);
  assert.notEqual(after.status, 0);
  assert.equal(after.json.ok, false);
  assert.equal(after.json.flags.hashMismatch, true);
  assert.equal(after.json.hashes.environmentFingerprintMatches, true);
  assert.ok(after.json.failures.some((failure) => failure.code === "hash-mismatch" && failure.scope === "hash"));

  const noSumsDir = path.join(tmpRoot, "no-sums");
  fs.mkdirSync(noSumsDir, { recursive: true });
  fs.writeFileSync(path.join(noSumsDir, "run.json"), `${JSON.stringify(run, null, 2)}\n`, "utf8");
  const noSumsVerify = runCli(["--verify", "--run-dir", noSumsDir, `--generated-at=${generatedAt}`]);
  assert.equal(noSumsVerify.status, 0, noSumsVerify.stdout + noSumsVerify.stderr);
  assert.equal(noSumsVerify.json.ok, true);
  assert.equal(noSumsVerify.json.hashes.present, false);
  const requireSums = runCli(["--verify", "--run-dir", noSumsDir, "--require-hashes", `--generated-at=${generatedAt}`]);
  assert.notEqual(requireSums.status, 0);
  assert.equal(requireSums.json.ok, false);
  assert.equal(requireSums.json.flags.hashMismatch, true);
  assert.ok(requireSums.json.failures.some((failure) => failure.code === "missing-sha256sums"));
}

/* 12. Illegal gate thresholds. */
{
  const { run } = makeHotRun("cpu-move-1mib-hot");
  for (const gates of [
    { scoredPerRoundMin: -1 },
    { scoredPerRoundMin: 2.5 },
    { warmupPerRoundMin: "5" },
    { unknownGate: 1 },
  ]) {
    const report = buildRunnerReport(run, { generatedAt, gates });
    assert.equal(report.ok, false, JSON.stringify(gates));
    assert.equal(report.flags.gatesOk, false);
    assert.equal(report.gates.valid, false);
    assert.ok(report.failures.some((failure) => failure.code === "invalid-gates"));
    assert.equal(report.workloads[0].benchmarkReport.overall.stats, null);
  }
  const runBadGates = roundTrip(run);
  runBadGates.gates = { scoredPerRoundMin: -5 };
  const badRunGatesVerify = verifyRunInput(runBadGates, { generatedAt });
  assert.equal(badRunGatesVerify.ok, false);
  assert.equal(badRunGatesVerify.flags.gatesOk, false);
  assert.ok(badRunGatesVerify.failures.some((failure) => failure.code === "invalid-gates"));
  const nonObjectGates = buildRunnerReport(run, { generatedAt, gates: "scoredPerRoundMin" });
  assert.equal(nonObjectGates.ok, false);
  assert.equal(nonObjectGates.flags.gatesOk, false);
  assert.ok(nonObjectGates.failures.some((failure) => failure.code === "invalid-gates"));

  const dir = makeRunDir("bad-gates", run);
  const cliBad = runCli(["--verify", "--run-dir", dir, "--gates={\"warmupPerRoundMin\":-1}"]);
  assert.notEqual(cliBad.status, 0);
  assert.equal(cliBad.json.ok, false);
  assert.ok(cliBad.json.failures.some((failure) => failure.code === "invalid-gates"));
  const cliBadJson = runCli(["--verify", "--run-dir", dir, "--gates={bad"]);
  assert.notEqual(cliBadJson.status, 0);
  assert.equal(cliBadJson.json.ok, false);
}

/* 13. Mapping mismatches: unknown ID, benchmark kind/unit, plan order, CSV workload column. */
{
  const { run } = makeHotRun("cpu-move-1mib-hot");

  const unknown = roundTrip(run);
  unknown.workloads["not-a-workload"] = { rounds: [] };
  const unknownVerify = verifyRunInput(unknown, { generatedAt });
  assert.equal(unknownVerify.ok, false);
  assert.equal(unknownVerify.flags.mappingMismatch, true);
  assert.ok(unknownVerify.failures.some((failure) => failure.code === "unknown-workload"));
  assert.equal(unknownVerify.workloads.some((workload) => workload.id === "not-a-workload" && workload.known === false), true);

  const badKind = roundTrip(run);
  badKind.workloads["cpu-move-1mib-hot"].benchmark.kind = "cold";
  const badKindReport = buildRunnerReport(badKind, { generatedAt });
  assert.equal(badKindReport.ok, false);
  assert.equal(badKindReport.flags.mappingMismatch, true);
  assert.ok(badKindReport.workloads[0].failures.some((failure) => failure.code === "workload-mapping-mismatch"));
  assert.equal(badKindReport.workloads[0].benchmarkReport.overall.stats, null);
  assert.equal(badKindReport.workloads[0].speedup, null);

  const badUnit = roundTrip(run);
  badUnit.workloads["cpu-move-1mib-hot"].benchmark.unit = "MiB/s";
  const badUnitReport = buildRunnerReport(badUnit, { generatedAt });
  assert.equal(badUnitReport.ok, false);
  assert.equal(badUnitReport.flags.mappingMismatch, true);

  const badOrder = roundTrip(run);
  badOrder.workloads["cpu-move-1mib-hot"].rounds[0].variant = "new";
  const badOrderVerify = verifyRunInput(badOrder, { generatedAt });
  assert.equal(badOrderVerify.ok, false);
  assert.equal(badOrderVerify.flags.mappingMismatch, true);
  assert.equal(badOrderVerify.plan.selectionMatches, false);
  assert.ok(badOrderVerify.failures.some((failure) => failure.code === "plan-order-mismatch"));

  const badIdMapping = roundTrip(run);
  badIdMapping.workloads["cpu-move-1mib-hot"].benchmark.id = "cmd-wc-1mib";
  assert.equal(verifyRunInput(badIdMapping, { generatedAt }).flags.mappingMismatch, true);

  const csvRows = [
    CSV_SAMPLE_COLUMNS.join(","),
    "cmd-wc-1mib,1,old,round-1-old,warmup,0,ok,1,,," + fixtureEnvFp + ",",
  ].join("\n");
  const csvMismatchRun = {
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    environment: fixtureEnvironment,
    build: fixtureBuild,
    workloads: {
      "cpu-move-1mib-hot": {
        benchmark: { id: "cpu-move-1mib-hot", kind: "hot", unit: "ms" },
        source: { format: "csv", file: "raw/bad.csv" },
      },
    },
  };
  const mismatchDir = makeRunDir("csv-mismatch", csvMismatchRun, { "raw/bad.csv": `${csvRows}\n` });
  const cliMismatch = runCli(["--verify", "--run-dir", mismatchDir, `--generated-at=${generatedAt}`]);
  assert.notEqual(cliMismatch.status, 0);
  assert.equal(cliMismatch.json.ok, false);
  assert.equal(cliMismatch.json.flags.mappingMismatch, true);
  assert.ok(cliMismatch.json.failures.some((failure) => failure.code === "workload-mismatch"));

  const attestationOnly = roundTrip(run);
  attestationOnly.workloads["gfx-local-update-readback"] = { attestation: true };
  const attestationVerify = verifyRunInput(attestationOnly, { generatedAt });
  assert.equal(attestationVerify.ok, false);
  assert.ok(attestationVerify.failures.some((failure) => failure.code === "not-a-sampled-workload"));

  const missingEnv = roundTrip(run);
  delete missingEnv.environment;
  const missingEnvVerify = verifyRunInput(missingEnv, { generatedAt });
  assert.equal(missingEnvVerify.ok, false);
  assert.ok(missingEnvVerify.failures.some((failure) => failure.code === "missing-environment"));
  assert.equal(missingEnvVerify.environment, null);
}

/* 14. CLI negative report/verify exit codes and stable failure output. */
{
  const { run } = makeHotRun("cpu-move-1mib-hot");
  const missing = roundTrip(run);
  missing.workloads["cpu-move-1mib-hot"].rounds[0].scored[0] = null;
  const dir = makeRunDir("negative-cli", missing);
  const cliVerify = runCli(["--verify", "--run-dir", dir, `--generated-at=${generatedAt}`]);
  assert.notEqual(cliVerify.status, 0);
  assert.equal(cliVerify.json.ok, false);
  assert.equal(cliVerify.json.flags.missing, true);
  assert.equal(cliVerify.json.workloads[0].ok, false);
  const cliReport = runCli(["--report", "--run-dir", dir, `--generated-at=${generatedAt}`]);
  assert.notEqual(cliReport.status, 0);
  assert.equal(cliReport.json.ok, false);
  assert.equal(cliReport.json.schema, I1_RUNNER_REPORT_SCHEMA);
  assert.equal(cliReport.json.workloads[0].benchmarkReport.overall.stats, null);
  assert.equal(cliReport.json.workloads[0].speedup, null);
  assert.equal(cliReport.json.environment.fingerprintSha256, fixtureEnvFp);
  const cliManifest = runCli(["--manifest"]);
  assert.equal(cliManifest.status, 0);
  assert.equal(cliManifest.json.schema, I1_WORKLOAD_MANIFEST_SCHEMA);
  assert.equal(cliManifest.json.workloads.length, 44);
  const cliUsage = runCli(["--bogus"]);
  assert.notEqual(cliUsage.status, 0);
  assert.equal(cliUsage.json.ok, false);
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log("i1-bench-runner: manifest/plan/collect/verify/report, adapters, copy-once throughput, speedup and all negative gates ok");
