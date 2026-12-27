/**
 * I1 benchmark library regression tests:
 * nearest-rank quantiles, boundary sample sizes, sample gates, rejection of
 * missing/timeout/crash/environment-change samples, old/new alternation plans,
 * copy-once throughput metering, and stable report schema without zero fills.
 */
import assert from "node:assert/strict";
import {
  DEFAULT_GATES,
  GATE_PROFILES,
  I1_ALTERNATION_SCHEMA,
  I1_BENCH_SCHEMA,
  buildAlternationPlan,
  buildBenchmarkReport,
  canonicalJson,
  classifySample,
  computeThroughput,
  detectEnvironmentChange,
  effectiveTransferBytes,
  environmentFingerprint,
  mergeGates,
  quantileNearestRank,
  speedupFromTimes,
  summarizeSamples,
  validateAlternationPlan,
  validateSampleGates,
  validateSampleIntegrity,
} from "./i1-bench-lib.mjs";

/* 1. Nearest-rank quantiles: exact values for odd/even/single/equal samples. */
{
  const odd = [9, 1, 7, 3, 5];
  const oddCopy = [...odd];
  assert.equal(quantileNearestRank(odd, 0.5), 5, "odd nearest-rank p50 is rank ceil(2.5)=3 -> 5");
  assert.equal(quantileNearestRank(odd, 0.95), 9);
  assert.equal(quantileNearestRank(odd, 0.99), 9);
  assert.equal(quantileNearestRank(odd, 1), 9);
  assert.deepEqual(odd, oddCopy, "quantile must not reorder input");

  assert.equal(quantileNearestRank([10, 20, 30, 40], 0.5), 20, "even nearest-rank p50 is lower-middle rank 2, no interpolation");
  assert.equal(quantileNearestRank([10, 20, 30, 40], 0.95), 40);
  assert.equal(quantileNearestRank([10, 20, 30, 40], 0.99), 40);

  const twenty = Array.from({ length: 20 }, (_, index) => index + 1);
  assert.equal(quantileNearestRank(twenty, 0.95), 19, "p95 of 1..20 is rank 19");
  assert.equal(quantileNearestRank(twenty, 0.5), 10);
  const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
  assert.equal(quantileNearestRank(hundred, 0.99), 99, "p99 of 1..100 is rank 99, not 100");
  assert.equal(quantileNearestRank(hundred, 0.95), 95);

  assert.equal(quantileNearestRank([7], 0.5), 7);
  assert.equal(quantileNearestRank([7], 0.95), 7);
  assert.equal(quantileNearestRank([7], 0.99), 7);
  assert.equal(quantileNearestRank([42, 42, 42], 0.99), 42);

  assert.deepEqual(summarizeSamples([9, 1, 7, 3, 5]), {
    count: 5,
    min: 1,
    p50: 5,
    p95: 9,
    p99: 9,
    max: 9,
  });
  assert.deepEqual(summarizeSamples([10, 20, 30, 40]), {
    count: 4,
    min: 10,
    p50: 20,
    p95: 40,
    p99: 40,
    max: 40,
  });
  assert.deepEqual(summarizeSamples([7]), { count: 1, min: 7, p50: 7, p95: 7, p99: 7, max: 7 });
  assert.deepEqual(summarizeSamples([42, 42, 42]), { count: 3, min: 42, p50: 42, p95: 42, p99: 42, max: 42 });

  assert.throws(() => quantileNearestRank([], 0.5), /must not be empty/);
  assert.throws(() => summarizeSamples([]), /must not be empty/);
  assert.throws(() => quantileNearestRank([1, 2], 0), /in \(0, 1\]/);
  assert.throws(() => quantileNearestRank([1, 2], 1.01), /in \(0, 1\]/);
  assert.throws(() => quantileNearestRank([1, Number.NaN], 0.5), /finite number/);
  assert.throws(() => summarizeSamples([1, Infinity]), /finite number/);
  assert.throws(() => summarizeSamples("not-array"), /must be an array/);

  assert.equal(speedupFromTimes(300, 100), 3);
  assert.equal(speedupFromTimes(100, 200), 0.5, "regression speedup is reported below 1, not clamped");
  assert.throws(() => speedupFromTimes(0, 100), /> 0/);
  assert.throws(() => speedupFromTimes(100, -1), /> 0/);
}

/* 2. Sample completeness gates and configurable thresholds. */
{
  assert.deepEqual(DEFAULT_GATES, {
    warmupPerRoundMin: 5,
    scoredPerRoundMin: 30,
    hotRoundsMin: 5,
    coldStartsMin: 10,
    continuousEventsMin: 1000,
  });
  assert.deepEqual(GATE_PROFILES.hot, ["warmupPerRound", "scoredPerRound", "hotRounds"]);

  const hot = validateSampleGates(
    { warmupPerRound: 5, scoredPerRound: 30, hotRounds: 5 },
    { required: "hot" },
  );
  assert.equal(hot.ok, true);
  assert.equal(hot.checked.length, 3);
  assert.equal(hot.failures.length, 0);

  const lowWarmup = validateSampleGates(
    { warmupPerRound: 4, scoredPerRound: 30, hotRounds: 5 },
    { required: "hot" },
  );
  assert.equal(lowWarmup.ok, false);
  assert.equal(lowWarmup.failures[0].gate, "warmupPerRoundMin");
  assert.equal(lowWarmup.failures[0].kind, "below-minimum");
  assert.equal(lowWarmup.failures[0].actual, 4);
  assert.equal(lowWarmup.failures[0].required, 5);

  const lowScored = validateSampleGates(
    { warmupPerRound: 5, scoredPerRound: 29, hotRounds: 5 },
    { required: "hot" },
  );
  assert.equal(lowScored.ok, false);
  assert.equal(lowScored.failures[0].gate, "scoredPerRoundMin");

  const lowRounds = validateSampleGates(
    { warmupPerRound: 5, scoredPerRound: 30, hotRounds: 4 },
    { required: "hot" },
  );
  assert.equal(lowRounds.ok, false);
  assert.equal(lowRounds.failures[0].gate, "hotRoundsMin");

  assert.equal(validateSampleGates({ coldStarts: 9 }, { required: "cold" }).ok, false);
  assert.equal(validateSampleGates({ coldStarts: 10 }, { required: "cold" }).ok, true);

  const continuousBase = { warmupPerRound: 5, scoredPerRound: 30, hotRounds: 5, continuousEvents: 1000 };
  assert.equal(validateSampleGates(continuousBase, { required: "continuous" }).ok, true);
  const lowEvents = validateSampleGates({ ...continuousBase, continuousEvents: 999 }, { required: "continuous" });
  assert.equal(lowEvents.ok, false);
  assert.equal(lowEvents.failures[0].gate, "continuousEventsMin");

  const missingCount = validateSampleGates({ warmupPerRound: 5, scoredPerRound: 30 }, { required: "hot" });
  assert.equal(missingCount.ok, false);
  assert.equal(missingCount.failures[0].kind, "missing-or-invalid-count");
  assert.equal(missingCount.failures[0].actual, null);

  assert.equal(validateSampleGates(
    { warmupPerRound: 5, scoredPerRound: 3, hotRounds: 5 },
    { required: "hot", gates: { scoredPerRoundMin: 3 } },
  ).ok, true, "gates are configurable");
  assert.deepEqual(mergeGates({ coldStartsMin: 12 }).coldStartsMin, 12);
  assert.throws(() => mergeGates({ unknownGate: 1 }), /unknown sample gate/);
  assert.throws(() => mergeGates({ scoredPerRoundMin: -1 }), /non-negative integer/);
  assert.throws(() => validateSampleGates({}, { required: "bogus" }), /unknown sample gate profile/);
  assert.equal(validateSampleGates({}, { required: "all" }).failures.length, 5);
}

/* 3. Sample integrity: missing/timeout/crash/environment-change never filled or zeroed. */
{
  const clean = validateSampleIntegrity([1, 2, 3]);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.counts, { ok: 3, missing: 0, timeout: 0, crash: 0, environmentChanged: 0, invalid: 0 });
  assert.deepEqual(clean.flags, {
    ok: true,
    missing: false,
    timeout: false,
    crash: false,
    environmentChanged: false,
    invalid: false,
  });

  const rejected = validateSampleIntegrity([
    1,
    null,
    { status: "timeout", message: "deadline" },
    { status: "crash", message: "child died" },
    { status: "environment-changed", message: "driver update" },
    { status: "ok", value: Number.NaN },
    -1,
    0,
    { status: "weird", value: 1 },
    { value: 2 },
  ]);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.counts.ok, 1);
  assert.equal(rejected.counts.missing, 1);
  assert.equal(rejected.counts.timeout, 1);
  assert.equal(rejected.counts.crash, 1);
  assert.equal(rejected.counts.environmentChanged, 1);
  assert.equal(rejected.counts.invalid, 5);
  assert.equal(rejected.flags.missing, true);
  assert.equal(rejected.flags.timeout, true);
  assert.equal(rejected.flags.crash, true);
  assert.equal(rejected.flags.environmentChanged, true);
  assert.equal(rejected.flags.invalid, true);
  assert.equal(rejected.classified[1].status, "missing");
  assert.equal(rejected.classified[1].value, null);
  assert.ok(rejected.failures.some((item) => item.kind === "timeout" && item.index === 2));
  assert.ok(rejected.failures.some((item) => item.kind === "crash" && item.index === 3));
  assert.ok(rejected.failures.some((item) => item.kind === "environment-changed" && item.index === 4));

  const sparse = [];
  sparse.length = 3;
  sparse[2] = 4;
  const sparseResult = validateSampleIntegrity(sparse);
  assert.equal(sparseResult.ok, false);
  assert.equal(sparseResult.counts.missing, 2);
  assert.equal(sparseResult.counts.ok, 1);
  assert.deepEqual(sparseResult.classified.map((item) => item.status), ["missing", "missing", "ok"]);
  assert.equal(sparseResult.classified[2].value, 4);
  assert.equal(sparse.length, 3, "validation does not rewrite raw samples");

  const shortfall = validateSampleIntegrity([5], { expectedCount: 3 });
  assert.equal(shortfall.ok, false);
  assert.equal(shortfall.counts.ok, 1);
  assert.equal(shortfall.counts.missing, 2);
  assert.deepEqual(shortfall.failures.map((item) => item.index), [1, 2]);
  assert.equal(shortfall.classified.length, 3);
  assert.equal(shortfall.classified[1].value, null);

  const envMismatch = validateSampleIntegrity(
    [{ status: "ok", value: 5, environmentId: "env-b" }],
    { environmentId: "env-a" },
  );
  assert.equal(envMismatch.ok, false);
  assert.equal(envMismatch.flags.environmentChanged, true);
  assert.equal(envMismatch.classified[0].value, null);

  assert.equal(classifySample(0).status, "invalid", "zero placeholder is rejected");
  assert.equal(classifySample({ status: "ok", value: 0 }).status, "invalid");

  const envA = { host: "h", cpu: "c", ram: 8, gpu: { model: "g", driver: "1" } };
  const envAReordered = { gpu: { driver: "1", model: "g" }, ram: 8, cpu: "c", host: "h" };
  const envB = { host: "h", cpu: "c", ram: 16, gpu: { model: "g", driver: "1" } };
  assert.equal(environmentFingerprint(envA), environmentFingerprint(envAReordered), "fingerprint is key-order independent");
  assert.notEqual(environmentFingerprint(envA), environmentFingerprint(envB));
  assert.match(environmentFingerprint(envA), /^[0-9a-f]{64}$/);
  assert.equal(detectEnvironmentChange(envA, envAReordered).ok, true);
  const changed = detectEnvironmentChange(envA, envB);
  assert.equal(changed.ok, false);
  assert.equal(changed.changed, true);
  assert.equal(changed.beforeFingerprint, environmentFingerprint(envA));
  assert.equal(changed.afterFingerprint, environmentFingerprint(envB));
  assert.throws(() => environmentFingerprint({}), /must not be empty/);
  assert.throws(() => canonicalJson({ value: Number.NaN }), /non-finite/);
  assert.throws(() => canonicalJson({ value: undefined }), /rejects undefined/);
}

/* 4. Old/new alternating plan generation and validation. */
{
  const plan = buildAlternationPlan({ rounds: 5, first: "old" });
  assert.equal(plan.schema, I1_ALTERNATION_SCHEMA);
  assert.equal(plan.rounds, 5);
  assert.equal(plan.first, "old");
  assert.equal(plan.entries.length, 10);
  assert.deepEqual(plan.entries.map((entry) => entry.variant), [
    "old", "new", "old", "new", "old", "new", "old", "new", "old", "new",
  ]);
  assert.deepEqual(plan.entries.map((entry) => entry.round), [1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  assert.deepEqual(plan.entries.map((entry) => entry.position), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const valid = validateAlternationPlan(plan, { minRounds: 5 });
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.deepEqual(valid.counts, { old: 5, new: 5, rounds: 5 });

  const newFirst = buildAlternationPlan({ rounds: 3, first: "new" });
  assert.deepEqual(newFirst.entries.map((entry) => entry.variant), ["new", "old", "new", "old", "new", "old"]);
  assert.equal(validateAlternationPlan(newFirst).ok, true);
  assert.equal(validateAlternationPlan(newFirst, { first: "new", rounds: 3 }).ok, true);

  const tampered = structuredClone(plan);
  tampered.entries[1].variant = "old";
  const tamperedResult = validateAlternationPlan(tampered);
  assert.equal(tamperedResult.ok, false);
  assert.ok(tamperedResult.errors.some((error) => error.code === "non-alternating" || error.code === "duplicate-round-variant"));

  const missingNew = structuredClone(plan);
  missingNew.entries.pop();
  assert.equal(validateAlternationPlan(missingNew).ok, false);

  const swapped = structuredClone(plan);
  swapped.entries[0].position = 9;
  assert.ok(validateAlternationPlan(swapped).errors.some((error) => error.code === "invalid-position"));

  assert.equal(validateAlternationPlan(buildAlternationPlan({ rounds: 4 }), { minRounds: 5 }).errors[0].code, "below-minimum-rounds");
  assert.equal(validateAlternationPlan(null).ok, false);
  assert.throws(() => buildAlternationPlan({ rounds: 0 }), />= 1/);
  assert.throws(() => buildAlternationPlan({ first: "newer" }), /old.*new/);
}

/* 5. Throughput uses effective payload bytes / wall clock; copy legs count once. */
{
  const oneMib = 1024 * 1024;
  const copy = effectiveTransferBytes({ operation: "copy", payloadBytes: oneMib });
  assert.equal(copy.countedOnce, true);
  assert.equal(copy.effectiveBytes, oneMib, "read+write copy legs count payload once, not 2x");
  assert.deepEqual(copy.internalLegs, ["read", "write"]);

  const copyThroughput = computeThroughput({ operation: "copy", payloadBytes: oneMib, wallMs: 1000 });
  assert.equal(copyThroughput.effectiveBytes, oneMib);
  assert.equal(copyThroughput.bytesPerSecond, oneMib);
  assert.equal(copyThroughput.mibPerSecond, 1);
  assert.ok(Math.abs(copyThroughput.mbitPerSecond - 8.388608) < 1e-9);
  assert.equal(copyThroughput.bytesPerSecond / (oneMib / 1), 1, "throughput is not doubled");

  const repeated = computeThroughput({ operation: "copy", payloadBytes: oneMib, operations: 3, wallMs: 1000 });
  assert.equal(repeated.effectiveBytes, 3 * oneMib, "each repeated copy counts once, not twice");
  assert.equal(repeated.mibPerSecond, 3);

  const fill = computeThroughput({
    operation: "fill",
    payloadBytes: oneMib,
    internalLegs: ["fill", "fill"],
    wallMs: 500,
  });
  assert.equal(fill.effectiveBytes, oneMib);
  assert.deepEqual(fill.internalLegs, ["fill", "fill"]);
  assert.equal(fill.mibPerSecond, 2);

  assert.throws(() => computeThroughput({ payloadBytes: oneMib, wallMs: 0 }), /wallMs.*> 0/);
  assert.throws(() => computeThroughput({ payloadBytes: 0, wallMs: 10 }), /payloadBytes.*> 0/);
  assert.throws(() => computeThroughput({ payloadBytes: oneMib, wallMs: 10, operations: 0 }), /operations/);
}

/* 6. Stable report schema, per-round medians, overall quantiles, raw retention. */
const environment = {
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
const build = {
  id: "fixture-build",
  commit: "0123456789abcdef0123456789abcdef01234567",
  treeSha256: "a".repeat(64),
  dirty: false,
};
const benchmark = {
  id: "fixture-copy-1mib",
  kind: "hot",
  unit: "ms",
  operation: "copy",
  description: "fixture only, not a measurement of the product",
  load: { payloadBytes: 1024 * 1024, cache: "hot" },
};

function hotInput(overrides = {}) {
  const rounds = Array.from({ length: 5 }, (_, roundIndex) => ({
    label: `round-${String(roundIndex + 1)}`,
    variant: roundIndex % 2 === 0 ? "old" : "new",
    warmup: [1, 2, 3, 4, 5],
    scored: Array.from({ length: 30 }, (_, sampleIndex) => sampleIndex + 1),
  }));
  return {
    benchmark,
    environment,
    build,
    generatedAt: "2026-12-19T00:00:00.000Z",
    rounds,
    ...overrides,
  };
}

{
  const plan = buildAlternationPlan({ rounds: 5, first: "old" });
  const report = buildBenchmarkReport(hotInput({ plan }));
  assert.equal(report.schema, I1_BENCH_SCHEMA);
  assert.deepEqual(Object.keys(report), [
    "schema",
    "generatedAt",
    "benchmark",
    "environment",
    "build",
    "environmentAfter",
    "gates",
    "plan",
    "samples",
    "rounds",
    "coldStarts",
    "continuous",
    "overall",
    "failures",
    "flags",
    "reasons",
    "ok",
  ]);
  assert.deepEqual(Object.keys(report.overall), [
    "sampleCount",
    "validSampleCount",
    "failedSampleCount",
    "scoredCount",
    "validScoredCount",
    "stats",
    "roundMedians",
  ]);
  assert.equal(report.ok, true);
  assert.deepEqual(report.reasons, []);
  assert.equal(report.environment.fingerprintSha256, environmentFingerprint(environment));
  assert.match(report.build.fingerprintSha256, /^[0-9a-f]{64}$/);
  assert.equal(report.environmentAfter.present, false);
  assert.equal(report.environmentAfter.matches, true);
  assert.equal(report.gates.ok, true);
  assert.equal(report.plan.validation.ok, true);
  assert.equal(report.samples.length, 5 * (5 + 30), "all warmup + scored raw samples are retained");
  assert.equal(report.overall.sampleCount, 175);
  assert.equal(report.overall.scoredCount, 150);
  assert.equal(report.overall.validScoredCount, 150);
  assert.deepEqual(report.overall.stats, {
    count: 150,
    min: 1,
    p50: 15,
    p95: 29,
    p99: 30,
    max: 30,
  });
  assert.equal(report.rounds.length, 5);
  for (const round of report.rounds) {
    assert.equal(round.status, "ok");
    assert.deepEqual(round.stats, {
      count: 30,
      min: 1,
      p50: 15,
      p95: 29,
      p99: 30,
      max: 30,
    });
    assert.equal(round.median, 15);
  }
  assert.deepEqual(report.overall.roundMedians.map((item) => item.median), [15, 15, 15, 15, 15]);
  assert.equal(report.samples[0].phase, "warmup");
  assert.equal(report.samples[5].phase, "scored");
  assert.equal(report.samples[5].raw, 1);
  assert.equal(report.samples.every((sample) => sample.status === "ok"), true);
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(report))).length > 0, true);
}

/* 7. Missing/timeout/crash/environment-change are recorded, never removed or zeroed. */
{
  const input = hotInput();
  input.rounds[0].scored[0] = { status: "timeout", message: "wall deadline exceeded" };
  const report = buildBenchmarkReport(input);
  assert.equal(report.ok, false);
  assert.equal(report.flags.timeout, true);
  assert.equal(report.flags.missing, false);
  assert.equal(report.flags.crash, false);
  assert.equal(report.flags.environmentChanged, false);
  assert.equal(report.samples.length, 175, "failed sample still occupies its raw slot");
  const failedSample = report.samples.find((sample) => sample.index === 5);
  assert.equal(failedSample.status, "timeout");
  assert.equal(failedSample.value, null, "timeout is not converted to zero");
  assert.equal(failedSample.raw.status, "timeout");
  assert.equal(report.rounds[0].status, "failed");
  assert.equal(report.rounds[0].stats, null, "invalid round does not report cleaned quantiles");
  assert.equal(report.overall.stats, null, "overall stats are withheld when any sample is rejected");
  assert.equal(report.overall.failedSampleCount, 1);
  assert.equal(report.failures.some((failure) => failure.kind === "timeout" && failure.sampleIndex === 5), true);
  assert.ok(report.reasons.some((reason) => reason.includes("timeout")));

  const missingInput = hotInput();
  missingInput.rounds[1].scored[3] = null;
  const missingReport = buildBenchmarkReport(missingInput);
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.flags.missing, true);
  assert.equal(missingReport.overall.stats, null);
  assert.equal(missingReport.rounds[1].stats, null);
  const missingSample = missingReport.samples.find((sample) => sample.phase === "scored" && sample.round === 2 && sample.slot === 3);
  assert.equal(missingSample.status, "missing");
  assert.equal(missingSample.value, null);

  const crashReport = buildBenchmarkReport(hotInput({
    failures: [{ kind: "crash", message: "worker exited with code 3" }],
  }));
  assert.equal(crashReport.ok, false);
  assert.equal(crashReport.flags.crash, true);
  assert.equal(crashReport.overall.stats, null);
  assert.equal(crashReport.samples.some((sample) => sample.value === 0), false);

  const envChangeInput = hotInput();
  envChangeInput.environmentAfter = { ...environment, backgroundLoad: "browser update running" };
  const envChangeReport = buildBenchmarkReport(envChangeInput);
  assert.equal(envChangeReport.ok, false);
  assert.equal(envChangeReport.flags.environmentChanged, true);
  assert.equal(envChangeReport.environmentAfter.present, true);
  assert.equal(envChangeReport.environmentAfter.matches, false);
  assert.equal(envChangeReport.overall.stats, null);
  assert.ok(envChangeReport.reasons.some((reason) => reason.includes("environment-changed")));

  const zeroReport = buildBenchmarkReport(hotInput({
    rounds: (() => {
      const rounds = hotInput().rounds;
      rounds[0].scored[0] = 0;
      return rounds;
    })(),
  }));
  assert.equal(zeroReport.ok, false);
  assert.equal(zeroReport.flags.invalidSamples, true);
  assert.equal(zeroReport.overall.stats, null);
}

/* 8. Gate enforcement in reports (hot/cold/continuous/custom + plan failure). */
{
  const shortRounds = hotInput({ rounds: hotInput().rounds.slice(0, 4) });
  const report = buildBenchmarkReport(shortRounds);
  assert.equal(report.ok, false);
  assert.equal(report.flags.gatesOk, false);
  assert.ok(report.gates.failures.some((failure) => failure.gate === "hotRoundsMin" && failure.actual === 4));
  assert.ok(report.reasons.some((reason) => reason.startsWith("gate hotRoundsMin:")));

  const fewScored = hotInput();
  fewScored.rounds[0].scored = fewScored.rounds[0].scored.slice(0, 29);
  const fewScoredReport = buildBenchmarkReport(fewScored);
  assert.equal(fewScoredReport.ok, false);
  assert.ok(fewScoredReport.gates.failures.some((failure) => failure.gate === "scoredPerRoundMin" && failure.actual === 29));

  const configurable = buildBenchmarkReport(hotInput({
    rounds: hotInput().rounds.map((round) => ({
      ...round,
      warmup: [1, 2, 3],
      scored: [1, 2, 3],
    })),
    gates: { warmupPerRoundMin: 3, scoredPerRoundMin: 3 },
  }));
  assert.equal(configurable.ok, true);
  assert.equal(configurable.gates.gates.warmupPerRoundMin, 3);

  const coldInput = {
    benchmark: { ...benchmark, kind: "cold", id: "fixture-cold" },
    environment,
    build,
    generatedAt: "2026-12-19T00:00:00.000Z",
    rounds: [],
    coldStarts: Array.from({ length: 10 }, (_, index) => 100 + index),
  };
  const coldReport = buildBenchmarkReport(coldInput);
  assert.equal(coldReport.ok, true);
  assert.equal(coldReport.gates.ok, true);
  assert.equal(coldReport.coldStarts.count, 10);
  assert.equal(coldReport.overall.stats, null, "cold-only run has no hot scored stats");
  const coldShort = buildBenchmarkReport({ ...coldInput, coldStarts: coldInput.coldStarts.slice(0, 9) });
  assert.equal(coldShort.ok, false);
  assert.equal(coldShort.gates.failures[0].gate, "coldStartsMin");

  const continuousInput = hotInput({
    benchmark: { ...benchmark, kind: "continuous", id: "fixture-continuous" },
    continuous: { events: 1000, samples: [5, 6, 7] },
  });
  const continuousReport = buildBenchmarkReport(continuousInput);
  assert.equal(continuousReport.ok, true);
  assert.equal(continuousReport.continuous.events, 1000);
  assert.deepEqual(continuousReport.continuous.stats, { count: 3, min: 5, p50: 6, p95: 7, p99: 7, max: 7 });
  const continuousShort = buildBenchmarkReport({
    ...continuousInput,
    continuous: { events: 999, samples: [5, 6, 7] },
  });
  assert.equal(continuousShort.ok, false);
  assert.ok(continuousShort.gates.failures.some((failure) => failure.gate === "continuousEventsMin"));

  const invalidPlan = hotInput({ plan: buildAlternationPlan({ rounds: 5 }) });
  invalidPlan.plan.entries[0].variant = "new";
  invalidPlan.plan.entries[1].variant = "old";
  // Swap the first pair: still each round has old/new, but sequence starts new and duplicates round 2 old.
  const planReport = buildBenchmarkReport(invalidPlan);
  assert.equal(planReport.ok, false);
  assert.equal(planReport.flags.planOk, false);
  assert.ok(planReport.reasons.some((reason) => reason.startsWith("plan ")));

  const invalidContinuous = buildBenchmarkReport(hotInput({
    continuous: { events: -1, samples: [] },
  }));
  assert.equal(invalidContinuous.ok, false);
  assert.equal(invalidContinuous.continuous.events, null);
  assert.equal(invalidContinuous.flags.invalidSamples, true);
}

console.log("i1-bench-lib: nearest-rank stats, gates, rejection flags, alternation plans, copy-once throughput and stable report schema ok");
