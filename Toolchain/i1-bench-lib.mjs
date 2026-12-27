/**
 * I1 reproducible performance contract helpers.
 *
 * Pure measurement/statistics/planning infrastructure only: this module never
 * invents samples, drops failures, converts missing values to zero, or claims
 * that a benchmark passed. It provides:
 * - nearest-rank p50/p95/p99/max statistics;
 * - configurable sample-completeness gates (warmup/scored/hot rounds/cold
 *   starts/continuous events);
 * - strict handling of missing, timeout, crash, invalid and environment-change
 *   samples (never silently filled or excluded);
 * - old/new alternating plan generation and validation;
 * - effective-bytes/wall-clock throughput metering (copy counted once);
 * - a stable JSON report schema carrying raw samples, per-round stats, overall
 *   stats, environment/build fingerprints, failure flags and reasons.
 *
 * All quantities are plain JS numbers. Time is milliseconds; throughput is
 * bytes per second (with MiB/s and decimal Mbit/s convenience fields).
 */
import crypto from "node:crypto";

export const I1_BENCH_SCHEMA = "zeros.zap-rewrite.i1-bench/1";
export const I1_ALTERNATION_SCHEMA = "zeros.zap-rewrite.i1-alternation/1";

export const DEFAULT_GATES = Object.freeze({
  warmupPerRoundMin: 5,
  scoredPerRoundMin: 30,
  hotRoundsMin: 5,
  coldStartsMin: 10,
  continuousEventsMin: 1000,
});

const GATE_TO_COUNT = Object.freeze({
  warmupPerRoundMin: "warmupPerRound",
  scoredPerRoundMin: "scoredPerRound",
  hotRoundsMin: "hotRounds",
  coldStartsMin: "coldStarts",
  continuousEventsMin: "continuousEvents",
});

const COUNT_TO_GATE = Object.freeze(
  Object.fromEntries(Object.entries(GATE_TO_COUNT).map(([gate, count]) => [count, gate])),
);

export const GATE_PROFILES = Object.freeze({
  hot: Object.freeze(["warmupPerRound", "scoredPerRound", "hotRounds"]),
  cold: Object.freeze(["coldStarts"]),
  continuous: Object.freeze(["warmupPerRound", "scoredPerRound", "hotRounds", "continuousEvents"]),
  all: Object.freeze(Object.keys(COUNT_TO_GATE)),
});

export const BENCHMARK_KINDS = Object.freeze(["hot", "cold", "continuous", "comparison", "custom"]);
export const SAMPLE_STATUSES = Object.freeze(["ok", "missing", "timeout", "crash", "environment-changed", "invalid"]);
export const ALTERNATION_VARIANTS = Object.freeze(["old", "new"]);

function assertFiniteNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
  return value;
}

function assertPositiveNumber(value, label) {
  assertFiniteNumber(value, label);
  if (value <= 0) throw new RangeError(`${label} must be > 0`);
  return value;
}

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value;
}

/* ----------------------------- canonical JSON ----------------------------- */

function canonicalize(value, seen) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean") return value ? "true" : "false";
  if (type === "string") return JSON.stringify(value);
  if (type === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical JSON rejects non-finite numbers");
    return JSON.stringify(value);
  }
  if (type !== "object") throw new TypeError(`canonical JSON rejects ${type}`);
  if (seen.has(value)) throw new TypeError("canonical JSON rejects cyclic structures");
  seen.add(value);
  let text;
  if (Array.isArray(value)) {
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      items.push(canonicalize(value[index], seen));
    }
    text = `[${items.join(",")}]`;
  } else {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      parts.push(`${JSON.stringify(key)}:${canonicalize(value[key], seen)}`);
    }
    text = `{${parts.join(",")}}`;
  }
  seen.delete(value);
  return text;
}

export function canonicalJson(value) {
  return canonicalize(value, new Set());
}

export function environmentFingerprint(environment) {
  assertPlainObject(environment, "environment");
  if (Object.keys(environment).length === 0) {
    throw new TypeError("environment must not be empty");
  }
  return crypto.createHash("sha256").update(canonicalJson(environment)).digest("hex");
}

export function detectEnvironmentChange(before, after) {
  const beforeFingerprint = environmentFingerprint(before);
  const afterFingerprint = environmentFingerprint(after);
  const changed = beforeFingerprint !== afterFingerprint;
  return {
    ok: !changed,
    changed,
    beforeFingerprint,
    afterFingerprint,
    message: changed
      ? `environment changed between measurements (${beforeFingerprint} -> ${afterFingerprint})`
      : "environment unchanged",
  };
}

/* ------------------------------- statistics ------------------------------- */

function finiteNumberList(values, label = "samples") {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be an array`);
  if (values.length === 0) throw new RangeError(`${label} must not be empty`);
  return values.map((value, index) => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError(`${label}[${index}] must be a finite number`);
    }
    return value;
  });
}

function nearestRankIndex(length, quantile) {
  if (typeof quantile !== "number" || !Number.isFinite(quantile) || quantile <= 0 || quantile > 1) {
    throw new RangeError("quantile must be a finite number in (0, 1]");
  }
  const product = quantile * length;
  const rounded = Math.round(product);
  const rank = Math.abs(product - rounded) < 1e-9 ? rounded : Math.ceil(product);
  return Math.min(length - 1, Math.max(0, rank - 1));
}

function nearestRankSorted(sorted, quantile) {
  return sorted[nearestRankIndex(sorted.length, quantile)];
}

/** Nearest-rank quantile (no interpolation): rank = ceil(q * n), 1-based. */
export function quantileNearestRank(values, quantile) {
  const sorted = finiteNumberList(values).sort((left, right) => left - right);
  return nearestRankSorted(sorted, quantile);
}

export function summarizeSamples(values) {
  const sorted = finiteNumberList(values).sort((left, right) => left - right);
  return {
    count: sorted.length,
    min: sorted[0],
    p50: nearestRankSorted(sorted, 0.5),
    p95: nearestRankSorted(sorted, 0.95),
    p99: nearestRankSorted(sorted, 0.99),
    max: sorted[sorted.length - 1],
  };
}

export function speedupFromTimes(oldMs, newMs) {
  assertPositiveNumber(oldMs, "oldMs");
  assertPositiveNumber(newMs, "newMs");
  return oldMs / newMs;
}

/* ---------------------------- sample gates ---------------------------- */

export function mergeGates(overrides = {}) {
  assertPlainObject(overrides, "gates");
  const gates = { ...DEFAULT_GATES };
  for (const [key, value] of Object.entries(overrides)) {
    if (!(key in gates)) throw new RangeError(`unknown sample gate ${JSON.stringify(key)}`);
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`sample gate ${key} must be a non-negative integer`);
    }
    gates[key] = value;
  }
  return gates;
}

function resolveRequiredGates(required) {
  if (required === undefined) return [...GATE_PROFILES.all];
  if (typeof required === "string") {
    if (!(required in GATE_PROFILES)) throw new RangeError(`unknown sample gate profile ${JSON.stringify(required)}`);
    return [...GATE_PROFILES[required]];
  }
  if (!Array.isArray(required) || required.length === 0) {
    throw new TypeError("required gates must be a profile name or a non-empty array of count names");
  }
  const resolved = [];
  for (const name of required) {
    if (typeof name !== "string" || !(name in COUNT_TO_GATE)) {
      throw new RangeError(`unknown sample count ${JSON.stringify(name)}`);
    }
    if (!resolved.includes(name)) resolved.push(name);
  }
  return resolved;
}

export function validateSampleGates(counts, options = {}) {
  assertPlainObject(options, "options");
  const gates = mergeGates(options.gates ?? {});
  const profile = typeof options.required === "string" ? options.required : "custom";
  const required = resolveRequiredGates(options.required);
  const checked = [];
  const failures = [];
  for (const countName of required) {
    const gateName = COUNT_TO_GATE[countName];
    const threshold = gates[gateName];
    const raw = counts !== null && typeof counts === "object" ? counts[countName] : undefined;
    const validCount = typeof raw === "number" && Number.isFinite(raw) && Number.isInteger(raw) && raw >= 0;
    const actual = validCount ? raw : null;
    let failure = null;
    if (!validCount) {
      failure = {
        gate: gateName,
        count: countName,
        required: threshold,
        actual: null,
        kind: "missing-or-invalid-count",
        message: `${countName} must be a non-negative integer (required >= ${String(threshold)})`,
      };
    } else if (raw < threshold) {
      failure = {
        gate: gateName,
        count: countName,
        required: threshold,
        actual: raw,
        kind: "below-minimum",
        message: `${countName}=${String(raw)} is below required minimum ${String(threshold)}`,
      };
    }
    checked.push({ count: countName, gate: gateName, required: threshold, actual, ok: failure === null });
    if (failure !== null) failures.push(failure);
  }
  return {
    ok: failures.length === 0,
    profile,
    required,
    gates,
    counts: counts !== null && typeof counts === "object" ? counts : {},
    checked,
    failures,
  };
}

/* --------------------------- sample integrity --------------------------- */

export function classifySample(entry, options = {}) {
  const index = options.index ?? 0;
  const environmentId = options.environmentId ?? null;
  const fail = (status, kind, message, raw) => ({
    status,
    value: null,
    failure: { kind, message },
    raw,
  });

  if (entry === null || entry === undefined) {
    return fail("missing", "missing", `sample ${String(index)} is missing`, null);
  }
  if (typeof entry === "number") {
    if (!Number.isFinite(entry)) return fail("invalid", "invalid-value", `sample ${String(index)} is not finite`, entry);
    if (entry <= 0) return fail("invalid", "invalid-value", `sample ${String(index)} must be > 0 (zero is not a valid measurement placeholder)`, entry);
    return { status: "ok", value: entry, failure: null, raw: entry };
  }
  if (typeof entry !== "object" || Array.isArray(entry)) {
    return fail("invalid", "invalid-sample", `sample ${String(index)} must be a number, null or status object`, entry);
  }
  if (typeof entry.status !== "string" || entry.status.length === 0) {
    return fail("invalid", "invalid-sample", `sample ${String(index)} object must declare status`, entry);
  }
  if (entry.status === "ok") {
    if (typeof entry.value !== "number" || !Number.isFinite(entry.value) || entry.value <= 0) {
      return fail("invalid", "invalid-value", `sample ${String(index)} ok value must be a finite number > 0`, entry);
    }
    const sampleEnvironment = entry.environmentId !== undefined
      ? entry.environmentId
      : entry.environmentFingerprint;
    if (environmentId !== null && sampleEnvironment !== undefined && sampleEnvironment !== null && sampleEnvironment !== environmentId) {
      return fail(
        "environment-changed",
        "environment-changed",
        `sample ${String(index)} environment ${String(sampleEnvironment)} != ${String(environmentId)}`,
        entry,
      );
    }
    return { status: "ok", value: entry.value, failure: null, raw: entry };
  }
  if (entry.status === "missing" || entry.status === "timeout" || entry.status === "crash" || entry.status === "environment-changed") {
    const detail = typeof entry.message === "string" && entry.message.length > 0
      ? entry.message
      : typeof entry.error === "string" && entry.error.length > 0
        ? entry.error
        : null;
    const message = detail === null ? `sample ${String(index)} ${entry.status}` : `sample ${String(index)} ${entry.status}: ${detail}`;
    return {
      status: entry.status,
      value: null,
      failure: { kind: entry.status, message },
      raw: entry,
    };
  }
  return fail("invalid", "invalid-status", `sample ${String(index)} has unknown status ${JSON.stringify(entry.status)}`, entry);
}

export function validateSampleIntegrity(samples, options = {}) {
  if (!Array.isArray(samples)) throw new TypeError("samples must be an array");
  const environmentId = options.environmentId ?? null;
  const expectedCount = options.expectedCount ?? null;
  if (expectedCount !== null && (!Number.isSafeInteger(expectedCount) || expectedCount < 0)) {
    throw new RangeError("expectedCount must be a non-negative integer or null");
  }
  const counts = { ok: 0, missing: 0, timeout: 0, crash: 0, environmentChanged: 0, invalid: 0 };
  const failures = [];
  const classified = [];
  const limit = expectedCount === null ? samples.length : Math.max(samples.length, expectedCount);
  for (let index = 0; index < limit; index += 1) {
    if (index >= samples.length || !(index in samples)) {
      const failure = {
        index,
        status: "missing",
        kind: "missing",
        message: expectedCount === null
          ? `sample ${String(index)} is missing`
          : `sample ${String(index)} is missing (expected ${String(expectedCount)})`,
      };
      counts.missing += 1;
      failures.push(failure);
      classified.push({ index, status: "missing", value: null, failure, raw: null });
      continue;
    }
    const result = classifySample(samples[index], { environmentId, index });
    classified.push({ index, ...result });
    if (result.status === "ok") {
      counts.ok += 1;
    } else {
      if (result.status === "environment-changed") counts.environmentChanged += 1;
      else if (result.status === "missing") counts.missing += 1;
      else if (result.status === "timeout") counts.timeout += 1;
      else if (result.status === "crash") counts.crash += 1;
      else counts.invalid += 1;
      failures.push({
        index,
        status: result.status,
        kind: result.failure.kind,
        message: result.failure.message,
      });
    }
  }
  const flags = {
    ok: failures.length === 0,
    missing: counts.missing > 0,
    timeout: counts.timeout > 0,
    crash: counts.crash > 0,
    environmentChanged: counts.environmentChanged > 0,
    invalid: counts.invalid > 0,
  };
  return { ok: flags.ok, counts, flags, failures, classified };
}

/* --------------------------- alternation plans --------------------------- */

export function buildAlternationPlan(options = {}) {
  assertPlainObject(options, "options");
  const rounds = options.rounds ?? 5;
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new RangeError("rounds must be an integer >= 1");
  const first = options.first ?? "old";
  if (!ALTERNATION_VARIANTS.includes(first)) throw new RangeError("first must be \"old\" or \"new\"");
  const second = first === "old" ? "new" : "old";
  const entries = [];
  for (let round = 1; round <= rounds; round += 1) {
    for (let slot = 0; slot < 2; slot += 1) {
      const position = entries.length;
      const variant = position % 2 === 0 ? first : second;
      entries.push({ position, round, variant });
    }
  }
  return {
    schema: I1_ALTERNATION_SCHEMA,
    rounds,
    first,
    entries,
  };
}

export function validateAlternationPlan(plan, options = {}) {
  const errors = [];
  const add = (code, message, extra = {}) => errors.push({ code, message, ...extra });
  const entries = plan !== null && typeof plan === "object" && Array.isArray(plan.entries) ? plan.entries : null;
  if (entries === null) {
    add("invalid-plan", "plan must be an object with entries array");
    return { ok: false, errors, counts: { old: 0, new: 0, rounds: 0 }, pairs: 0 };
  }
  if (entries.length === 0) {
    add("empty-plan", "plan entries must not be empty");
  }
  if (entries.length % 2 !== 0) {
    add("odd-entry-count", `plan entries length ${String(entries.length)} must be even (old/new pairs)`);
  }
  const counts = { old: 0, new: 0, rounds: 0 };
  const roundVariants = new Map();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      add("invalid-entry", `entry ${String(index)} must be an object`, { position: index });
      continue;
    }
    if (entry.position !== index) {
      add("invalid-position", `entry ${String(index)} position ${String(entry.position)} != ${String(index)}`, { position: index });
    }
    if (!ALTERNATION_VARIANTS.includes(entry.variant)) {
      add("invalid-variant", `entry ${String(index)} variant ${JSON.stringify(entry.variant)} is invalid`, { position: index });
    } else {
      counts[entry.variant] += 1;
    }
    if (!Number.isSafeInteger(entry.round) || entry.round < 1) {
      add("invalid-round", `entry ${String(index)} round must be an integer >= 1`, { position: index });
    } else {
      if (!roundVariants.has(entry.round)) roundVariants.set(entry.round, new Set());
      const variants = roundVariants.get(entry.round);
      if (variants.has(entry.variant)) {
        add("duplicate-round-variant", `round ${String(entry.round)} repeats variant ${String(entry.variant)}`, { position: index });
      }
      variants.add(entry.variant);
    }
    if (index > 0) {
      const previous = entries[index - 1];
      if (previous !== null && typeof previous === "object" && previous.variant === entry.variant) {
        add("non-alternating", `entries ${String(index - 1)} and ${String(index)} both use ${String(entry.variant)}`, { position: index });
      }
    }
  }
  const pairCount = entries.length / 2;
  counts.rounds = pairCount;
  const expectedRoundNumbers = Array.from({ length: pairCount }, (_, index) => index + 1);
  for (const round of expectedRoundNumbers) {
    const variants = roundVariants.get(round);
    if (variants === undefined || !variants.has("old") || !variants.has("new")) {
      add("missing-round-variant", `round ${String(round)} must contain exactly one old and one new entry`, { round });
    }
  }
  for (const round of [...roundVariants.keys()].sort((a, b) => a - b)) {
    if (!expectedRoundNumbers.includes(round)) {
      add("invalid-round-set", `round ${String(round)} is outside 1..${String(pairCount)}`, { round });
    }
  }
  if (plan.rounds !== pairCount) {
    add("rounds-mismatch", `plan.rounds ${String(plan.rounds)} != pair count ${String(pairCount)}`);
  }
  if (entries.length > 0 && plan.first !== entries[0]?.variant) {
    add("first-mismatch", `plan.first ${JSON.stringify(plan.first)} != first entry variant ${JSON.stringify(entries[0]?.variant)}`);
  }
  if (plan.schema !== undefined && plan.schema !== I1_ALTERNATION_SCHEMA) {
    add("schema-mismatch", `plan.schema ${JSON.stringify(plan.schema)} != ${I1_ALTERNATION_SCHEMA}`);
  }
  if (counts.old !== counts.new) {
    add("imbalanced-variants", `plan has old=${String(counts.old)} new=${String(counts.new)} (must be equal)`);
  }
  if (options.rounds !== undefined && options.rounds !== null && plan.rounds !== options.rounds) {
    add("rounds-mismatch", `plan.rounds ${String(plan.rounds)} != required ${String(options.rounds)}`);
  }
  if (options.first !== undefined && options.first !== null && plan.first !== options.first) {
    add("first-mismatch", `plan.first ${JSON.stringify(plan.first)} != required ${JSON.stringify(options.first)}`);
  }
  if (options.minRounds !== undefined && options.minRounds !== null && pairCount < options.minRounds) {
    add("below-minimum-rounds", `plan has ${String(pairCount)} rounds, below required ${String(options.minRounds)}`);
  }
  return {
    ok: errors.length === 0,
    errors,
    counts,
    pairs: pairCount,
  };
}

/* ------------------------------ throughput ------------------------------ */

/**
 * Copy read+write legs are internal transfer mechanics; logical payload bytes
 * are counted exactly once per operation. `operations` repeats of the same
 * payload count payloadBytes * operations (still once per copy, never 2x).
 */
export function effectiveTransferBytes(input) {
  assertPlainObject(input, "transfer");
  const payloadBytes = assertPositiveNumber(input.payloadBytes, "payloadBytes");
  const operation = input.operation ?? "copy";
  assertNonEmptyString(operation, "operation");
  const operations = input.operations ?? 1;
  if (!Number.isSafeInteger(operations) || operations < 1) throw new RangeError("operations must be an integer >= 1");
  const defaultLegs = operation === "copy" ? ["read", "write"] : [operation];
  const internalLegs = input.internalLegs === undefined || input.internalLegs === null
    ? defaultLegs
    : (Array.isArray(input.internalLegs) ? input.internalLegs.map((leg) => String(leg)) : [String(input.internalLegs)]);
  return {
    operation,
    payloadBytes,
    operations,
    internalLegs,
    effectiveBytes: payloadBytes * operations,
    countedOnce: true,
  };
}

export function computeThroughput(input) {
  assertPlainObject(input, "throughput input");
  const transfer = effectiveTransferBytes(input);
  const wallMs = assertPositiveNumber(input.wallMs, "wallMs");
  const wallSeconds = wallMs / 1000;
  const bytesPerSecond = transfer.effectiveBytes / wallSeconds;
  return {
    operation: transfer.operation,
    payloadBytes: transfer.payloadBytes,
    operations: transfer.operations,
    internalLegs: transfer.internalLegs,
    effectiveBytes: transfer.effectiveBytes,
    countedOnce: true,
    wallMs,
    wallSeconds,
    bytesPerSecond,
    mibPerSecond: bytesPerSecond / (1024 * 1024),
    mbitPerSecond: (bytesPerSecond * 8) / 1_000_000,
  };
}

/* ----------------------------- report schema ----------------------------- */

function defaultGateProfile(kind) {
  if (kind === "cold") return "cold";
  if (kind === "continuous") return "continuous";
  if (kind === "custom") return "all";
  return "hot";
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

export function buildBenchmarkReport(input) {
  assertPlainObject(input, "benchmark report input");
  const benchmarkInput = assertPlainObject(input.benchmark, "benchmark");
  const benchmarkId = assertNonEmptyString(benchmarkInput.id, "benchmark.id");
  const kind = benchmarkInput.kind ?? "hot";
  if (!BENCHMARK_KINDS.includes(kind)) {
    throw new RangeError(`benchmark.kind must be one of ${BENCHMARK_KINDS.join(", ")}`);
  }
  const unit = assertNonEmptyString(benchmarkInput.unit, "benchmark.unit");
  const environmentInput = assertPlainObject(input.environment, "environment");
  const environmentFp = environmentFingerprint(environmentInput);
  let environmentAfter = { present: false, fingerprintSha256: null, matches: true };
  if (input.environmentAfter !== undefined && input.environmentAfter !== null) {
    const afterFp = environmentFingerprint(input.environmentAfter);
    environmentAfter = { present: true, fingerprintSha256: afterFp, matches: afterFp === environmentFp };
  }
  const buildInput = assertPlainObject(input.build, "build");
  assertNonEmptyString(buildInput.id, "build.id");
  const buildFp = environmentFingerprint({ ...buildInput });
  const generatedAt = input.generatedAt ?? new Date().toISOString();
  assertNonEmptyString(generatedAt, "generatedAt");

  const roundsInput = input.rounds ?? [];
  if (!Array.isArray(roundsInput)) throw new TypeError("rounds must be an array");
  const coldStartEntries = input.coldStarts ?? [];
  if (!Array.isArray(coldStartEntries)) throw new TypeError("coldStarts must be an array");
  const gateOverrides = input.gates ?? {};
  const gateProfile = input.gateProfile ?? defaultGateProfile(kind);
  const environmentId = environmentFp;

  const samples = [];
  const failures = [];
  const rounds = [];

  function recordEntries(entries, context) {
    const recorded = [];
    const localFailures = [];
    for (let slot = 0; slot < entries.length; slot += 1) {
      const index = samples.length;
      const present = slot in entries;
      const rawEntry = present ? entries[slot] : undefined;
      const result = classifySample(rawEntry, { environmentId, index });
      const sample = {
        index,
        scope: context.scope,
        phase: context.phase,
        round: context.round,
        variant: context.variant,
        slot,
        status: result.status,
        value: result.value,
        failureKind: result.failure === null ? null : result.failure.kind,
        message: result.failure === null ? null : result.failure.message,
        raw: present ? rawEntry : null,
      };
      samples.push(sample);
      recorded.push({ index, ...result });
      if (result.status !== "ok") {
        const failure = {
          kind: result.failure.kind,
          status: result.status,
          scope: context.scope,
          phase: context.phase,
          round: context.round,
          variant: context.variant,
          sampleIndex: index,
          slot,
          message: result.failure.message,
        };
        failures.push(failure);
        localFailures.push(failure);
      }
    }
    return { recorded, localFailures, indices: recorded.map((item) => item.index) };
  }

  for (let roundIndex = 0; roundIndex < roundsInput.length; roundIndex += 1) {
    const roundInput = assertPlainObject(roundsInput[roundIndex], `rounds[${String(roundIndex)}]`);
    const roundNumber = roundIndex + 1;
    const label = roundInput.label ?? `round-${String(roundNumber)}`;
    assertNonEmptyString(label, `rounds[${String(roundIndex)}].label`);
    let variant = null;
    if (roundInput.variant !== undefined && roundInput.variant !== null) {
      variant = assertNonEmptyString(roundInput.variant, `rounds[${String(roundIndex)}].variant`);
    }
    const warmupEntries = roundInput.warmup ?? [];
    if (!Array.isArray(warmupEntries)) throw new TypeError(`rounds[${String(roundIndex)}].warmup must be an array`);
    if (!Array.isArray(roundInput.scored)) throw new TypeError(`rounds[${String(roundIndex)}].scored must be an array`);
    let roundEnvironmentChanged = false;
    if (roundInput.environment !== undefined && roundInput.environment !== null) {
      const roundFp = environmentFingerprint(roundInput.environment);
      if (roundFp !== environmentFp) {
        roundEnvironmentChanged = true;
        failures.push({
          kind: "environment-changed",
          status: "environment-changed",
          scope: "round",
          phase: null,
          round: roundNumber,
          variant,
          sampleIndex: null,
          slot: null,
          message: `round ${String(roundNumber)} environment fingerprint ${roundFp} != ${environmentFp}`,
        });
      }
    }
    const warmup = recordEntries(warmupEntries, {
      scope: "round",
      phase: "warmup",
      round: roundNumber,
      variant,
    });
    const scored = recordEntries(roundInput.scored, {
      scope: "round",
      phase: "scored",
      round: roundNumber,
      variant,
    });
    const roundFailures = [...warmup.localFailures, ...scored.localFailures];
    const validScoredValues = scored.recorded.filter((item) => item.status === "ok").map((item) => item.value);
    const roundClean = roundFailures.length === 0 && !roundEnvironmentChanged;
    const stats = roundClean && validScoredValues.length > 0 ? summarizeSamples(validScoredValues) : null;
    rounds.push({
      index: roundNumber,
      label,
      variant,
      warmupCount: warmupEntries.length,
      scoredCount: roundInput.scored.length,
      validScoredCount: validScoredValues.length,
      status: roundClean ? "ok" : "failed",
      failureKinds: uniqueSorted(roundFailures.map((item) => item.kind)),
      stats,
      median: stats === null ? null : stats.p50,
      warmupSampleIndices: warmup.indices,
      scoredSampleIndices: scored.indices,
    });
  }

  const coldStarts = recordEntries(coldStartEntries, {
    scope: "cold-start",
    phase: "cold-start",
    round: null,
    variant: null,
  });
  const coldValidValues = coldStarts.recorded.filter((item) => item.status === "ok").map((item) => item.value);
  const coldStats = coldStarts.localFailures.length === 0 && coldValidValues.length > 0
    ? summarizeSamples(coldValidValues)
    : null;

  let continuousEvents = null;
  let continuousSampleCount = 0;
  let continuousStats = null;
  if (input.continuous !== undefined && input.continuous !== null) {
    const continuousInput = assertPlainObject(input.continuous, "continuous");
    continuousSampleCount = Array.isArray(continuousInput.samples) ? continuousInput.samples.length : 0;
    const events = continuousInput.events;
    if (typeof events !== "number" || !Number.isFinite(events) || !Number.isInteger(events) || events < 0) {
      failures.push({
        kind: "invalid-continuous-events",
        status: "invalid",
        scope: "continuous",
        phase: null,
        round: null,
        variant: null,
        sampleIndex: null,
        slot: null,
        message: "continuous.events must be a non-negative integer",
      });
    } else {
      continuousEvents = events;
    }
    if (continuousInput.samples !== undefined) {
      if (!Array.isArray(continuousInput.samples)) throw new TypeError("continuous.samples must be an array");
      const continuous = recordEntries(continuousInput.samples, {
        scope: "continuous",
        phase: "continuous",
        round: null,
        variant: null,
      });
      const values = continuous.recorded.filter((item) => item.status === "ok").map((item) => item.value);
      continuousStats = continuous.localFailures.length === 0 && values.length > 0 ? summarizeSamples(values) : null;
    }
  }

  if (input.failures !== undefined && input.failures !== null) {
    if (!Array.isArray(input.failures)) throw new TypeError("failures must be an array");
    for (let index = 0; index < input.failures.length; index += 1) {
      const extra = assertPlainObject(input.failures[index], `failures[${String(index)}]`);
      const kind = assertNonEmptyString(extra.kind, `failures[${String(index)}].kind`);
      const message = typeof extra.message === "string" && extra.message.length > 0 ? extra.message : null;
      failures.push({
        kind,
        status: extra.status ?? null,
        scope: extra.scope ?? "external",
        phase: extra.phase ?? null,
        round: extra.round ?? null,
        variant: extra.variant ?? null,
        sampleIndex: extra.sampleIndex ?? null,
        slot: extra.slot ?? null,
        message,
      });
    }
  }

  if (!environmentAfter.matches) {
    failures.push({
      kind: "environment-changed",
      status: "environment-changed",
      scope: "environment",
      phase: null,
      round: null,
      variant: null,
      sampleIndex: null,
      slot: null,
      message: `environment changed: ${environmentFp} -> ${String(environmentAfter.fingerprintSha256)}`,
    });
  }

  const counts = {
    warmupPerRound: rounds.length === 0 ? 0 : Math.min(...rounds.map((round) => round.warmupCount)),
    scoredPerRound: rounds.length === 0 ? 0 : Math.min(...rounds.map((round) => round.scoredCount)),
    hotRounds: rounds.filter((round) => round.scoredCount > 0).length,
    coldStarts: coldStartEntries.length,
    continuousEvents,
  };
  const gatesValidation = validateSampleGates(counts, { gates: gateOverrides, required: gateProfile });

  let planReport = null;
  let planValidation = null;
  if (input.plan !== undefined && input.plan !== null) {
    planValidation = validateAlternationPlan(input.plan);
    planReport = {
      schema: input.plan.schema ?? null,
      rounds: input.plan.rounds ?? null,
      first: input.plan.first ?? null,
      entries: Array.isArray(input.plan.entries) ? input.plan.entries : [],
      validation: planValidation,
    };
  }

  const flagMissing = failures.some((item) => item.kind === "missing" || item.status === "missing");
  const flagTimeout = failures.some((item) => item.kind === "timeout" || item.status === "timeout");
  const flagCrash = failures.some((item) => item.kind === "crash" || item.status === "crash");
  const flagEnvironmentChanged = !environmentAfter.matches
    || failures.some((item) => item.kind === "environment-changed" || item.status === "environment-changed");
  const flagInvalid = failures.some((item) => item.status === "invalid" || item.kind.startsWith("invalid"));
  const flags = {
    missing: flagMissing,
    timeout: flagTimeout,
    crash: flagCrash,
    environmentChanged: flagEnvironmentChanged,
    invalidSamples: flagInvalid,
    gatesOk: gatesValidation.ok,
    planOk: planValidation === null ? true : planValidation.ok,
    complete: false,
  };
  const dataClean = failures.length === 0;
  const scoredSamples = samples.filter((sample) => sample.phase === "scored");
  const validScoredValues = scoredSamples.filter((sample) => sample.status === "ok").map((sample) => sample.value);
  const overallStats = dataClean && validScoredValues.length > 0 ? summarizeSamples(validScoredValues) : null;
  const overall = {
    sampleCount: samples.length,
    validSampleCount: samples.filter((sample) => sample.status === "ok").length,
    failedSampleCount: samples.filter((sample) => sample.status !== "ok").length,
    scoredCount: scoredSamples.length,
    validScoredCount: validScoredValues.length,
    stats: overallStats,
    roundMedians: rounds.map((round) => ({
      round: round.index,
      label: round.label,
      variant: round.variant,
      median: round.median,
    })),
  };
  const reasons = [];
  for (const failure of failures) {
    const location = failure.sampleIndex === null
      ? [failure.scope, failure.round === null ? null : `round ${String(failure.round)}`].filter(Boolean).join(" ")
      : `sample ${String(failure.sampleIndex)}`;
    reasons.push(`${location}: ${failure.kind}${failure.message === null ? "" : ` (${failure.message})`}`);
  }
  for (const failure of gatesValidation.failures) reasons.push(`gate ${failure.gate}: ${failure.message}`);
  if (planValidation !== null) {
    for (const error of planValidation.errors) reasons.push(`plan ${error.code}: ${error.message}`);
  }
  flags.complete = reasons.length === 0;
  const ok = flags.gatesOk && flags.planOk && failures.length === 0;
  const report = {
    schema: I1_BENCH_SCHEMA,
    generatedAt,
    benchmark: {
      ...benchmarkInput,
      id: benchmarkId,
      kind,
      unit,
      description: benchmarkInput.description ?? null,
      load: benchmarkInput.load ?? null,
      operation: benchmarkInput.operation ?? null,
    },
    environment: {
      ...environmentInput,
      fingerprintSha256: environmentFp,
    },
    build: {
      ...buildInput,
      fingerprintSha256: buildFp,
    },
    environmentAfter,
    gates: gatesValidation,
    plan: planReport,
    samples,
    rounds,
    coldStarts: {
      count: coldStartEntries.length,
      stats: coldStats,
    },
    continuous: {
      events: continuousEvents,
      sampleCount: continuousSampleCount,
      stats: continuousStats,
    },
    overall,
    failures,
    flags,
    reasons,
    ok,
  };
  return report;
}
