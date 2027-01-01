/**
 * Synthetic unit tests for the W57 scaling-prep draft evaluator.
 * No browser, Chrome, Vite, NAS, headless machine, build or benchmark is
 * launched. Fixtures are in-memory synthetic data only; this is NOT evidence
 * of product performance and does not check ToDo-Plan line 107.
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
  INPUT_SCHEMA,
  REPORT_SCHEMA,
  evaluateScalingBundle,
  summarizeValues,
} from "./i1-scaling-evaluator.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const evaluatorPath = path.join(here, "i1-scaling-evaluator.mjs");
const TOTAL_WORK = 84000;
const EXPECTED_RESULT = sha("synthetic-result-total-84000");
const GUEST_BINARY = sha("synthetic-guest-binary-v1");

function sha(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function shortHash(text) {
  return sha(text).slice(0, 16);
}

function profileMeta(label, machineCoreCount, userCores, workerCores) {
  return {
    profileId: `synthetic-${label}w-${machineCoreCount}c`,
    machineCoreCount,
    userCores,
    workerCores,
    specHash: shortHash(`spec-${label}`),
    layoutHash: `layout-${label}-v1`,
    kernelSha256: sha(`kernel-${label}`),
    rootManifestSha256: sha(`root-${label}`),
  };
}

function perCoreWork(workerCores) {
  const each = TOTAL_WORK / workerCores.length;
  return workerCores.map((core) => ({ core, workUnits: each }));
}

function synthSample({ phase, index, wallMs, workerCores, resultSha = EXPECTED_RESULT, status = "ok", error = undefined }) {
  if (status !== "ok") {
    return {
      phase,
      status,
      wallMs: null,
      workUnits: null,
      resultSha256: null,
      exitCode: null,
      coresObserved: [],
      ...(error === undefined ? {} : { error }),
    };
  }
  return {
    phase,
    status,
    wallMs,
    workUnits: TOTAL_WORK,
    resultSha256: resultSha,
    exitCode: 0,
    coresObserved: [...workerCores],
    perCoreWork: perCoreWork(workerCores),
  };
}

function factorFor(index) {
  return 1 + ((index % 3) - 1) * 0.001;
}

function synthSequence({ workerCores, durationMs, warmup = 5, scored = 30, statusOverride = null, resultSha = EXPECTED_RESULT }) {
  const samples = [];
  for (let index = 0; index < warmup; index += 1) {
    samples.push(synthSample({
      phase: "warmup",
      index,
      wallMs: durationMs * factorFor(index),
      workerCores,
      resultSha,
    }));
  }
  for (let index = 0; index < scored; index += 1) {
    const override = statusOverride === null ? null : statusOverride(index);
    if (override !== null) {
      samples.push(synthSample({ phase: "scored", index, wallMs: null, workerCores, status: override.status, error: override.error }));
    } else {
      samples.push(synthSample({
        phase: "scored",
        index,
        wallMs: durationMs * factorFor(index),
        workerCores,
        resultSha,
      }));
    }
  }
  return { samples };
}

export function makeSyntheticBundle(options = {}) {
  const speedups7 = options.speedups7 ?? [5.0, 5.2, 4.8, 5.1, 5.3, 5.0, 5.1];
  const speedups4 = options.speedups4 ?? [3.1, 3.2, 3.0, 3.15, 3.25, 3.05, 3.18];
  const roundsCount = options.roundsCount ?? speedups7.length;
  const baseDuration = options.baseDurationMs ?? 1000;
  const orders = [
    ["1", "4", "7"],
    ["4", "7", "1"],
    ["7", "1", "4"],
    ["1", "7", "4"],
    ["4", "1", "7"],
    ["7", "4", "1"],
    ["1", "4", "7"],
    ["1", "7", "4"],
    ["7", "1", "4"],
  ];
  const workerMap = {
    1: profileMeta("1", 5, [3, 4], [4]),
    4: profileMeta("4", 8, [3, 4, 5, 6, 7], [4, 5, 6, 7]),
    7: profileMeta("7", 11, [3, 4, 5, 6, 7, 8, 9, 10], [4, 5, 6, 7, 8, 9, 10]),
    16: profileMeta("16", 16, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]),
  };
  const profiles = options.profiles ?? workerMap;
  const rounds = [];
  for (let index = 0; index < roundsCount; index += 1) {
    const order = orders[index % orders.length];
    const s7 = speedups7[index % speedups7.length];
    const s4 = speedups4[index % speedups4.length];
    const results = {};
    for (const label of ["1", "4", "7"]) {
      const meta = profiles[label] ?? workerMap[label];
      const speedup = label === "1" ? 1 : label === "4" ? s4 : s7;
      const statusOverride = options.statusOverride ? options.statusOverride({ round: index + 1, label, scoredIndex: null }) : null;
      results[label] = synthSequence({
        workerCores: meta.workerCores,
        durationMs: baseDuration / speedup,
        statusOverride,
      });
    }
    rounds.push({ round: index + 1, order, results });
  }
  const absolute16Rounds = [];
  const absolute16Count = options.absolute16Rounds ?? 5;
  for (let round = 1; round <= absolute16Count; round += 1) {
    absolute16Rounds.push({
      round,
      ...synthSequence({ workerCores: workerMap[16].workerCores, durationMs: 220 }),
    });
  }
  return {
    schema: INPUT_SCHEMA,
    generatedAt: "2026-12-23T00:00:00.000Z",
    evaluatedAt: "2026-12-23T00:00:00.000Z",
    environment: {
      previewPort: 15181,
      nasPort: 18765,
      forbiddenPreviewPort: 5173,
      singleNasInstance: true,
      traceOffForScoring: true,
      hostCpuModel: "Intel(R) Core(TM) i7-14650HX (synthetic test metadata)",
      hostLogicalProcessors: 24,
      buildId: "synthetic-prep-test-20261223",
    },
    workload: {
      id: "scaling-short-cpu-v1",
      unit: "work-units",
      totalWorkUnits: TOTAL_WORK,
      guestBinarySha256: GUEST_BINARY,
      expectedResultSha256: EXPECTED_RESULT,
      noFakeCores: true,
      noHostFastPath: true,
    },
    profiles,
    rounds,
    absolute16: { rounds: absolute16Rounds },
    nonBlocking: {
      checks: [
        { whileProfile: "7", group: "commands", command: "echo group-b-start", accepted: true, started: true, startLatencyMs: 24, completed: true },
        { whileProfile: "7", group: "storage", command: "true", accepted: true, started: true, startLatencyMs: 31, completed: true },
        { whileProfile: "4", group: "commands", command: "true", accepted: true, started: true, startLatencyMs: 27, completed: true },
      ],
      otherGroups: [
        { id: "commands-500ms", independent: true, blockedByScaling: false, status: "independent" },
        { id: "storage-cp-phase", independent: true, blockedByScaling: false, status: "independent" },
        { id: "network", independent: true, blockedByScaling: false, status: "independent" },
      ],
    },
    stressMixed60Min: {
      executed: false,
      deferred: true,
      requiresExplicitApproval: true,
      durationSeconds: 3600,
      reason: "user policy: defer 60-minute mixed stress until all implementation complete and before Release after explicit approval",
      note: "excluded from current wrap-up; keep ToDo-Plan line 107 unchecked",
    },
  };
}

function findError(report, code) {
  return report.errors.find((item) => item.code === code) ?? null;
}

function close(actual, expected, tolerance = 1e-6) {
  assert.ok(typeof actual === "number" && Number.isFinite(actual), `expected finite actual, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)), `expected ${expected}, got ${actual}`);
}

/* 0. nearest-rank summary sanity */
{
  const stats = summarizeValues([30, 10, 20, 40, 50]);
  assert.deepEqual(stats, { count: 5, min: 10, p50: 30, p95: 50, p99: 50, max: 50 });
}

/* 1. Good synthetic bundle: base + stretch + 16 report + nonblocking + deferred soak */
{
  const report = evaluateScalingBundle(makeSyntheticBundle());
  assert.equal(report.schema, REPORT_SCHEMA);
  assert.equal(report.status, "partial-not-accepted");
  assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  assert.equal(report.scaling.base.ok, true, JSON.stringify(report.scaling.base));
  assert.equal(report.scaling.base.reasons.length, 0);
  close(report.scaling.base.average7To1, [5.0, 5.2, 4.8, 5.1, 5.3, 5.0, 5.1].reduce((a, b) => a + b, 0) / 7);
  assert.ok(report.scaling.base.perRoundSpeedupMaxOverMin <= 3);
  assert.equal(report.scaling.stretch.ok, true, JSON.stringify(report.scaling.stretch));
  assert.equal(report.scaling.stretch.average5xMet, true);
  assert.equal(report.scaling.stretch.sixOfSevenMet, true);
  assert.equal(report.scaling.stretch.roundsAtLeast3, 7);
  assert.equal(report.scaling.stretch.roundsAtLeast5, 6);
  close(report.scaling.perRoundRatios[0].speedup4to1, 3.1);
  assert.equal(report.absolute16.status, "reported");
  assert.equal(report.absolute16.reportOnly, true);
  assert.equal(report.absolute16.thresholds, null);
  assert.equal(report.absolute16.machineCoreCount, 16);
  assert.equal(report.absolute16.userCoreCount, 13);
  assert.equal(report.absolute16.workerCoreCount, 12);
  assert.equal(report.absolute16.observedWorkerCoreCount, 12);
  assert.equal(report.absolute16.scoredOkSamples, 150);
  close(report.absolute16.wallMs.p50, 220, 1e-3);
  close(report.absolute16.throughput.fromOverallP50.workUnitsPerSec, TOTAL_WORK / 0.22, 1e-3);
  assert.ok(report.warnings.some((item) => item.code === "sixteen-core-absolute-worker-count"));
  assert.equal(report.nonBlocking.ok, true, JSON.stringify(report.nonBlocking));
  assert.equal(report.nonBlocking.blockingObserved, false);
  assert.equal(report.nonBlocking.startLatencyMs.max, 31);
  assert.equal(report.stressMixed60Min.status, "deferred-excluded-user-policy");
  assert.equal(report.stressMixed60Min.policyRespected, true);
  assert.equal(report.stressMixed60Min.checked, false);
  assert.equal(report.i1Line107Complete, false);
  assert.equal(report.i1Line107SubpartsBaseOk, true);
  assert.equal(report.i1Line107StretchOk, true);
  assert.equal(report.subparts["mixed stress >=60 min (deferred user policy)"], "deferred-excluded-user-policy");
}

/* 2. Low 7/1 average fails base target but not stretch claim */
{
  const bundle = makeSyntheticBundle({ speedups7: [1.5, 1.6, 1.4, 1.5, 1.6, 1.5, 1.7] });
  const report = evaluateScalingBundle(bundle);
  assert.equal(report.scaling.base.ok, false);
  assert.ok(report.scaling.base.reasons.includes("average-7-to-1-below-min"));
  assert.equal(report.scaling.stretch.ok, false);
  assert.equal(report.scaling.stretch.average5xMet, false);
}

/* 3. Unstable per-round speedup max/min > 3 fails base target */
{
  const bundle = makeSyntheticBundle({ speedups7: [3.5, 11.0, 3.5, 3.5, 3.5, 3.5, 3.5] });
  const report = evaluateScalingBundle(bundle);
  assert.equal(report.scaling.base.ok, false);
  assert.ok(report.scaling.base.perRoundSpeedupMaxOverMin > 3);
  assert.ok(report.scaling.base.reasons.includes("per-round-speedup-max-min-above-max"));
}

/* 4. Under-provisioned literal 7c profile (3 workers) is rejected (no fake cores) */
{
  const bundle = makeSyntheticBundle();
  bundle.profiles["7"] = profileMeta("7", 7, [3, 4, 5, 6], [4, 5, 6]);
  for (const round of bundle.rounds) {
    round.results["7"] = synthSequence({ workerCores: [4, 5, 6], durationMs: 1000 / 5.0 });
  }
  const report = evaluateScalingBundle(bundle);
  const error = findError(report, "underprovisioned-core-label");
  assert.ok(error !== null);
  assert.equal(error.context.label, "7");
  assert.equal(error.context.workerCores.length, 3);
  assert.equal(report.scaling.base.ok, false);
  assert.ok(report.scaling.base.reasons.includes("invalid-samples-or-evidence"));
}

/* 5. Failed/scored timeout sample is retained and not dropped or zero-filled */
{
  const bundle = makeSyntheticBundle();
  const target = bundle.rounds[0].results["7"].samples.find((sample) => sample.phase === "scored");
  target.status = "timeout";
  target.wallMs = null;
  target.workUnits = null;
  target.resultSha256 = null;
  target.exitCode = null;
  target.coresObserved = [];
  delete target.perCoreWork;
  const report = evaluateScalingBundle(bundle);
  const error = findError(report, "sample-not-ok");
  assert.ok(error !== null);
  assert.equal(error.context.status, "timeout");
  assert.equal(report.scaling.rounds[0].counts["7"].scoredObserved, 30);
  assert.equal(report.scaling.rounds[0].counts["7"].scoredOk, 29);
  assert.equal(report.scaling.rounds[0].counts["7"].failed, 1);
  assert.equal(report.scaling.failures.length, 1);
  assert.equal(report.scaling.failures[0].status, "timeout");
  assert.equal(report.scaling.base.ok, false);
  assert.equal(report.scaling.stretch.ok, false);
}

/* 6. Missing core evidence / all work observed on one core is rejected */
{
  const bundle = makeSyntheticBundle();
  for (const round of bundle.rounds) {
    for (const sample of round.results["7"].samples) {
      if (sample.status === "ok") {
        sample.coresObserved = [4];
        sample.perCoreWork = [{ core: 4, workUnits: TOTAL_WORK }];
      }
    }
  }
  const report = evaluateScalingBundle(bundle);
  const errors = report.errors.filter((item) => item.code === "core-evidence-missing");
  assert.ok(errors.length >= 6);
  assert.ok(errors.some((item) => item.context.expected.includes(5)));
  assert.equal(report.scaling.base.ok, false);
}

/* 7. Unexpected observed core is rejected */
{
  const bundle = makeSyntheticBundle();
  const sample = bundle.rounds[0].results["4"].samples.find((item) => item.phase === "scored");
  sample.coresObserved.push(99);
  sample.perCoreWork.push({ core: 99, workUnits: 0 });
  const report = evaluateScalingBundle(bundle);
  assert.ok(findError(report, "unexpected-core-observed") !== null);
  assert.equal(report.scaling.base.ok, false);
}

/* 8. Non-blocking violation fails the subpart */
{
  const bundle = makeSyntheticBundle();
  bundle.nonBlocking.checks[0].accepted = false;
  bundle.nonBlocking.checks[0].started = false;
  bundle.nonBlocking.otherGroups[0].blockedByScaling = true;
  const report = evaluateScalingBundle(bundle);
  assert.equal(report.nonBlocking.ok, false);
  assert.equal(report.nonBlocking.blockingObserved, true);
  assert.ok(findError(report, "group-blocked") !== null);
  assert.ok(findError(report, "other-group-blocked") !== null);
  assert.equal(report.subparts["multi-core single item not blocking other groups"], "fail");
  assert.equal(report.i1Line107SubpartsBaseOk, false);
}

/* 9. Five rounds can satisfy base but cannot award stretch six-of-seven */
{
  const bundle = makeSyntheticBundle({
    roundsCount: 5,
    speedups7: [5.0, 5.2, 4.8, 5.1, 5.3],
    speedups4: [3.1, 3.2, 3.0, 3.15, 3.25],
  });
  const report = evaluateScalingBundle(bundle);
  assert.equal(report.scaling.base.ok, true, JSON.stringify(report.scaling.base));
  assert.equal(report.scaling.stretch.ok, false);
  assert.equal(report.scaling.stretch.sixOfSevenMet, false);
  assert.ok(report.warnings.some((item) => item.code === "stretch-requires-7-rounds"));
}

/* 10. Executed soak is still not accepted by this draft */
{
  const bundle = makeSyntheticBundle();
  bundle.stressMixed60Min = {
    executed: true,
    deferred: false,
    requiresExplicitApproval: true,
    reason: "synthetic executed marker; no evidence attached",
  };
  const report = evaluateScalingBundle(bundle);
  assert.equal(report.stressMixed60Min.status, "reported-executed-not-evaluated-by-draft");
  assert.equal(report.stressMixed60Min.checked, false);
  assert.equal(report.stressMixed60Min.itemComplete, false);
  assert.equal(report.i1Line107Complete, false);
  assert.ok(report.warnings.some((item) => item.code === "soak-not-evaluated-by-draft"));
}

/* 11. Missing soak policy record is an explicit error (documented deferral required) */
{
  const bundle = makeSyntheticBundle();
  delete bundle.stressMixed60Min;
  const report = evaluateScalingBundle(bundle);
  assert.equal(report.stressMixed60Min.status, "missing-policy");
  assert.ok(findError(report, "soak-policy-missing") !== null);
  assert.equal(report.i1Line107Complete, false);
}

/* 12. Wrong fixed port / environment is rejected */
{
  const bundle = makeSyntheticBundle();
  bundle.environment.previewPort = 5173;
  bundle.environment.singleNasInstance = false;
  const report = evaluateScalingBundle(bundle);
  assert.ok(findError(report, "fixed-port-mismatch") !== null);
  assert.ok(findError(report, "fixed-condition-violation") !== null);
  assert.equal(report.scaling.base.ok, false);
  assert.equal(report.i1Line107SubpartsBaseOk, false);
}

/* 13. CLI smoke test writes a report (synthetic input only) */
{
  const tempBase = process.env.OPENCODE_TEMP ?? os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const temp = fs.mkdtempSync(path.join(tempBase, "w57-scaling-eval-"));
  try {
    const inputPath = path.join(temp, "bundle.json");
    const outPath = path.join(temp, "report.json");
    fs.writeFileSync(inputPath, `${JSON.stringify(makeSyntheticBundle(), null, 2)}\n`, "utf8");
    const result = spawnSync(process.execPath, [evaluatorPath, `--input=${inputPath}`, `--out=${outPath}`], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const report = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(report.schema, REPORT_SCHEMA);
    assert.equal(report.inputSha256, sha(fs.readFileSync(inputPath, "utf8")));
    assert.equal(report.scaling.base.ok, true);
    assert.equal(report.i1Line107Complete, false);
    assert.equal(fs.readFileSync(outPath).includes(0), false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/* 14. Default gates match the documented manifest contract (no hidden lowering) */
{
  assert.equal(DEFAULT_GATES.roundsMinBase, 5);
  assert.equal(DEFAULT_GATES.roundsMinStretch, 7);
  assert.equal(DEFAULT_GATES.warmupPerRoundMin, 5);
  assert.equal(DEFAULT_GATES.scoredPerRoundMin, 30);
  assert.equal(DEFAULT_GATES.average7To1Min, 3);
  assert.equal(DEFAULT_GATES.perRoundSpeedupMaxOverMinMax, 3);
  assert.equal(DEFAULT_GATES.stretchAverage7To1Min, 5);
  assert.equal(DEFAULT_GATES.stretchSixOfSevenMin, 6);
  assert.equal(DEFAULT_GATES.fixedPreviewPort, 15181);
  assert.equal(DEFAULT_GATES.fixedNasPort, 18765);
}

console.log("scaling-evaluator.test: synthetic evaluator tests passed (draft prep only; not product evidence)");
