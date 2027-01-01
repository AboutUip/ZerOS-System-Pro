#!/usr/bin/env node
/**
 * Offline evaluator for current-guest scaling measurements.
 *
 * Pure data evaluator: it never launches a browser, NAS, Vite, headless
 * machine, build or benchmark. It validates a raw bundle captured elsewhere
 * and emits a stable report with:
 *
 *   - 1/4/7 identical short-run checks (same total work units, result hash,
 *     exit code, real observed worker cores, sample gates, retained failures);
 *   - 7/1 per-round speedup, average, max/min spread; base gates (>=3x average,
 *     max/min <=3) and stretch flags (>=5x average, six-of-seven rounds passing);
 *   - 16-core absolute throughput (report-only, thresholds null; reports both
 *     machineCoreCount and actual worker/user cores / observed cores);
 *   - multi-core non-blocking checks (other group starts while multi-core run
 *     is active; independent orchestration groups not blocked by scaling);
 *   - explicit status for the separately evaluated 60-minute mixed stress run.
 *
 * Input schema:  zeros.performance.i1-scaling-run/1
 * Output schema: zeros.performance.i1-scaling-report/1
 *
 * Usage:
 *   node Toolchain/i1-scaling-evaluator.mjs --input=<bundle.json> --out=<report.json>
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const INPUT_SCHEMA = "zeros.performance.i1-scaling-run/1";
export const REPORT_SCHEMA = "zeros.performance.i1-scaling-report/1";
export const CORE_LABELS = Object.freeze(["1", "4", "7"]);
export const ABSOLUTE16_LABEL = "16";

export const DEFAULT_GATES = Object.freeze({
  roundsMinBase: 5,
  roundsMinStretch: 7,
  warmupPerRoundMin: 5,
  scoredPerRoundMin: 30,
  average7To1Min: 3,
  perRoundSpeedupMaxOverMinMax: 3,
  stretchAverage7To1Min: 5,
  stretchRoundsRequired: 7,
  stretchSixOfSevenMin: 6,
  stretchRoundPassThreshold: 3,
  absolute16RoundsMin: 5,
  absolute16WarmupPerRoundMin: 5,
  absolute16ScoredPerRoundMin: 30,
  fixedPreviewPort: probePorts().preview,
  fixedNasPort: probePorts().nas,
  forbiddenPreviewPort: 5173,
});

const STATUS_VALUES = new Set(["ok", "failed", "timeout", "crash", "invalid"]);
const PHASE_VALUES = new Set(["warmup", "scored"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveFinite(value) {
  return isFiniteNumber(value) && value > 0;
}

function isNonNegativeFinite(value) {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

function isShortHash(value) {
  return typeof value === "string" && /^[0-9a-f]{16}$/i.test(value);
}

function sha256Text(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function nearestRankSorted(sorted, quantile) {
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(quantile * sorted.length)));
  return sorted[rank - 1];
}

export function summarizeValues(values) {
  const finite = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((left, right) => left - right);
  if (finite.length === 0) {
    return null;
  }
  return {
    count: finite.length,
    min: finite[0],
    p50: nearestRankSorted(finite, 0.5),
    p95: nearestRankSorted(finite, 0.95),
    p99: nearestRankSorted(finite, 0.99),
    max: finite[finite.length - 1],
  };
}

function mean(values) {
  if (values.length === 0) {
    return null;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function makeDiagnostics() {
  const errors = [];
  const warnings = [];
  return {
    errors,
    warnings,
    error(section, code, message, context = null) {
      errors.push({ section, code, message, ...(context === null ? {} : { context }) });
    },
    warn(section, code, message, context = null) {
      warnings.push({ section, code, message, ...(context === null ? {} : { context }) });
    },
  };
}

function validateWorkload(raw, diag) {
  if (!isPlainObject(raw)) {
    diag.error("workload", "invalid-workload", "workload must be an object");
    return null;
  }
  if (!isNonEmptyString(raw.id)) diag.error("workload", "invalid-workload", "workload.id must be non-empty");
  if (!isNonEmptyString(raw.unit)) diag.error("workload", "invalid-workload", "workload.unit must be non-empty");
  if (!isPositiveFinite(raw.totalWorkUnits)) {
    diag.error("workload", "invalid-workload", "workload.totalWorkUnits must be finite > 0");
  }
  if (!isSha256(raw.guestBinarySha256)) {
    diag.error("workload", "invalid-workload", "workload.guestBinarySha256 must be SHA-256 hex");
  }
  if (raw.expectedResultSha256 !== undefined && !isSha256(raw.expectedResultSha256)) {
    diag.error("workload", "invalid-workload", "workload.expectedResultSha256 must be SHA-256 hex when present");
  }
  if (raw.noFakeCores !== true) {
    diag.error("workload", "invalid-workload", "workload.noFakeCores must be true (honest real-core declaration)");
  }
  if (raw.noHostFastPath !== true) {
    diag.error("workload", "invalid-workload", "workload.noHostFastPath must be true (no host command-name fast path / host execution)");
  }
  return raw;
}

function validateEnvironment(raw, gates, diag) {
  if (!isPlainObject(raw)) {
    diag.error("environment", "invalid-environment", "environment must be an object");
    return;
  }
  if (raw.previewPort !== gates.fixedPreviewPort) {
    diag.error("environment", "fixed-port-mismatch", `previewPort must be ${gates.fixedPreviewPort}`);
  }
  if (raw.nasPort !== gates.fixedNasPort) {
    diag.error("environment", "fixed-port-mismatch", `nasPort must be ${gates.fixedNasPort}`);
  }
  if (raw.forbiddenPreviewPort !== gates.forbiddenPreviewPort) {
    diag.error("environment", "fixed-port-mismatch", `forbiddenPreviewPort must be ${gates.forbiddenPreviewPort}`);
  }
  if (raw.singleNasInstance !== true) {
    diag.error("environment", "fixed-condition-violation", "singleNasInstance must be true");
  }
  if (raw.traceOffForScoring !== true) {
    diag.error("environment", "fixed-condition-violation", "traceOffForScoring must be true");
  }
  if (!isNonEmptyString(raw.hostCpuModel)) {
    diag.error("environment", "missing-environment", "hostCpuModel must be recorded");
  }
  if (!isNonNegativeInteger(raw.hostLogicalProcessors) || raw.hostLogicalProcessors < 1) {
    diag.error("environment", "missing-environment", "hostLogicalProcessors must be a positive integer");
  }
  if (!isNonEmptyString(raw.buildId)) {
    diag.error("environment", "missing-environment", "buildId must be recorded");
  }
}

function validateProfiles(raw, diag) {
  const result = {};
  if (!isPlainObject(raw)) {
    diag.error("profiles", "invalid-profiles", "profiles must be an object");
    return result;
  }
  const allLabels = [...CORE_LABELS, ABSOLUTE16_LABEL];
  for (const label of allLabels) {
    const profile = raw[label];
    if (!isPlainObject(profile)) {
      diag.error("profiles", "missing-profile", `profiles[${label}] is missing`, { label });
      continue;
    }
    if (!isNonNegativeInteger(profile.machineCoreCount) || profile.machineCoreCount < 1) {
      diag.error("profiles", "invalid-profile", `profiles[${label}].machineCoreCount must be a positive integer`, { label });
    }
    if (!Array.isArray(profile.userCores) || profile.userCores.length === 0) {
      diag.error("profiles", "invalid-profile", `profiles[${label}].userCores must be a non-empty integer array`, { label });
    }
    if (!Array.isArray(profile.workerCores) || profile.workerCores.length === 0) {
      diag.error("profiles", "invalid-profile", `profiles[${label}].workerCores must be a non-empty integer array`, { label });
    }
    const userCores = Array.isArray(profile.userCores) ? profile.userCores : [];
    const workerCores = Array.isArray(profile.workerCores) ? profile.workerCores : [];
    if (userCores.some((core) => !isNonNegativeInteger(core))) {
      diag.error("profiles", "invalid-profile", `profiles[${label}].userCores must be non-negative integers`, { label });
    }
    if (workerCores.some((core) => !isNonNegativeInteger(core))) {
      diag.error("profiles", "invalid-profile", `profiles[${label}].workerCores must be non-negative integers`, { label });
    }
    if (new Set(userCores).size !== userCores.length) {
      diag.error("profiles", "invalid-profile", `profiles[${label}].userCores must be unique`, { label });
    }
    if (new Set(workerCores).size !== workerCores.length) {
      diag.error("profiles", "invalid-profile", `profiles[${label}].workerCores must be unique`, { label });
    }
    if (isNonNegativeInteger(profile.machineCoreCount)) {
      if (userCores.some((core) => core >= profile.machineCoreCount)) {
        diag.error("profiles", "invalid-profile", `profiles[${label}].userCores outside machineCoreCount`, { label });
      }
      if (workerCores.some((core) => core >= profile.machineCoreCount)) {
        diag.error("profiles", "invalid-profile", `profiles[${label}].workerCores outside machineCoreCount`, { label });
      }
    }
    for (const worker of workerCores) {
      if (!userCores.includes(worker)) {
        diag.error("profiles", "invalid-profile", `profiles[${label}].workerCores must be a subset of userCores`, { label, worker });
      }
    }
    for (const key of ["specHash", "layoutHash"]) {
      if (!isNonEmptyString(profile[key])) {
        diag.error("profiles", "missing-provenance", `profiles[${label}].${key} must be recorded`, { label });
      }
    }
    if (!isShortHash(profile.specHash)) {
      diag.error("profiles", "invalid-provenance", `profiles[${label}].specHash must be 16 hex chars`, { label });
    }
    for (const key of ["kernelSha256", "rootManifestSha256"]) {
      if (!isSha256(profile[key])) {
        diag.error("profiles", "invalid-provenance", `profiles[${label}].${key} must be SHA-256 hex`, { label });
      }
    }
    if (CORE_LABELS.includes(label) && workerCores.length !== Number(label)) {
      diag.error(
        "profiles",
        "underprovisioned-core-label",
        `profiles[${label}] claims ${label} cores but has ${workerCores.length} spawnable worker core(s) (${JSON.stringify(workerCores)}); do not fake cores`,
        { label, machineCoreCount: profile.machineCoreCount, userCores, workerCores },
      );
    }
    if (label === ABSOLUTE16_LABEL) {
      if (profile.machineCoreCount !== 16) {
        diag.error("profiles", "sixteen-core-profile-not-16", "profiles[16].machineCoreCount must be 16", { label });
      }
      if (workerCores.length < 16) {
        diag.warn(
          "profiles",
          "sixteen-core-absolute-worker-count",
          `16-total-core absolute report uses ${workerCores.length} spawnable worker cores / ${userCores.length} user cores; report both counts and never claim 16 guest workers`,
          { label, machineCoreCount: profile.machineCoreCount, userCoreCount: userCores.length, workerCoreCount: workerCores.length },
        );
      }
    }
    result[label] = {
      label,
      profileId: isNonEmptyString(profile.profileId) ? profile.profileId : null,
      machineCoreCount: profile.machineCoreCount,
      userCores: [...userCores],
      workerCores: [...workerCores],
      specHash: profile.specHash ?? null,
      layoutHash: profile.layoutHash ?? null,
      kernelSha256: profile.kernelSha256 ?? null,
      rootManifestSha256: profile.rootManifestSha256 ?? null,
    };
  }
  return result;
}

function validateSampleSequence(sequence, options) {
  const { label, roundIndex, workload, gates, diag, section, requireSampleGates } = options;
  if (!isPlainObject(sequence) || !Array.isArray(sequence.samples)) {
    diag.error(section, "invalid-samples", "result must contain samples array", { label, round: roundIndex });
    return null;
  }
  const samples = sequence.samples;
  let warmupObserved = 0;
  let scoredObserved = 0;
  let warmupOk = 0;
  let scoredOk = 0;
  const failures = [];
  const warmupDurations = [];
  const scoredDurations = [];
  const scoredOkSamples = [];
  const resultShas = new Set();
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    const context = { label, round: roundIndex, index };
    if (!isPlainObject(sample)) {
      diag.error(section, "invalid-sample", "sample must be an object", context);
      failures.push({ phase: null, status: "invalid", index, error: "sample is not an object" });
      continue;
    }
    const phase = sample.phase;
    const status = sample.status;
    if (!PHASE_VALUES.has(phase)) {
      diag.error(section, "invalid-sample-phase", `sample phase must be warmup|scored, got ${String(phase)}`, context);
      failures.push({ phase: phase ?? null, status: String(status ?? "invalid"), index, error: "invalid phase" });
      continue;
    }
    if (phase === "warmup") warmupObserved += 1;
    else scoredObserved += 1;
    if (!STATUS_VALUES.has(status)) {
      diag.error(section, "invalid-sample-status", `sample status invalid: ${String(status)}`, context);
      failures.push({ phase, status: String(status ?? "invalid"), index, error: "invalid status" });
      continue;
    }
    if (status !== "ok") {
      diag.error(section, "sample-not-ok", `sample status=${status} retained as failure; never dropped or zero-filled`, {
        ...context,
        phase,
        status,
        error: typeof sample.error === "string" ? sample.error : null,
      });
      failures.push({ phase, status, index, error: typeof sample.error === "string" ? sample.error : null });
      continue;
    }
    if (!isPositiveFinite(sample.wallMs)) {
      diag.error(section, "invalid-sample", "ok sample wallMs must be finite > 0", context);
      failures.push({ phase, status: "invalid", index, error: "invalid wallMs" });
      continue;
    }
    if (sample.exitCode !== 0) {
      diag.error(section, "sample-exit-code", `ok sample exitCode must be 0, got ${String(sample.exitCode)}`, context);
      failures.push({ phase, status: "invalid", index, error: "exitCode not 0" });
      continue;
    }
    if (!isPositiveFinite(sample.workUnits) || sample.workUnits !== workload.totalWorkUnits) {
      diag.error(section, "workload-work-mismatch", `sample workUnits must equal workload.totalWorkUnits ${String(workload.totalWorkUnits)}`, context);
      failures.push({ phase, status: "invalid", index, error: "workUnits mismatch" });
      continue;
    }
    if (!isSha256(sample.resultSha256)) {
      diag.error(section, "invalid-sample", "ok sample resultSha256 must be SHA-256 hex", context);
      failures.push({ phase, status: "invalid", index, error: "invalid resultSha256" });
      continue;
    }
    if (!Array.isArray(sample.coresObserved) || sample.coresObserved.length === 0
      || sample.coresObserved.some((core) => !isNonNegativeInteger(core))) {
      diag.error(section, "missing-core-evidence", "ok sample coresObserved must be a non-empty integer array", context);
      failures.push({ phase, status: "invalid", index, error: "invalid coresObserved" });
      continue;
    }
    if (new Set(sample.coresObserved).size !== sample.coresObserved.length) {
      diag.error(section, "invalid-core-evidence", "ok sample coresObserved must not contain duplicates", context);
      failures.push({ phase, status: "invalid", index, error: "duplicate coresObserved" });
      continue;
    }
    if (Array.isArray(sample.perCoreWork)) {
      let perCoreSum = 0;
      let perCoreValid = true;
      for (const item of sample.perCoreWork) {
        if (!isPlainObject(item) || !isNonNegativeInteger(item.core) || !isNonNegativeFinite(item.workUnits)) {
          perCoreValid = false;
          break;
        }
        perCoreSum += item.workUnits;
      }
      if (!perCoreValid || Math.abs(perCoreSum - sample.workUnits) > 1e-6 * Math.max(1, sample.workUnits)) {
        diag.error(section, "invalid-per-core-work", "perCoreWork must be valid objects whose workUnits sum to sample workUnits", context);
        failures.push({ phase, status: "invalid", index, error: "invalid perCoreWork" });
        continue;
      }
      const perCoreSet = sample.perCoreWork.map((item) => item.core);
      if (new Set(perCoreSet).size !== perCoreSet.length) {
        diag.error(section, "invalid-per-core-work", "perCoreWork contains duplicate core", context);
        failures.push({ phase, status: "invalid", index, error: "duplicate perCoreWork core" });
        continue;
      }
    }
    resultShas.add(sample.resultSha256);
    if (phase === "warmup") {
      warmupOk += 1;
      warmupDurations.push(sample.wallMs);
    } else {
      scoredOk += 1;
      scoredDurations.push(sample.wallMs);
      scoredOkSamples.push({
        index,
        wallMs: sample.wallMs,
        workUnits: sample.workUnits,
        resultSha256: sample.resultSha256,
        exitCode: sample.exitCode,
        coresObserved: [...sample.coresObserved],
        perCoreWork: Array.isArray(sample.perCoreWork) ? sample.perCoreWork.map((item) => ({ core: item.core, workUnits: item.workUnits })) : null,
      });
    }
  }
  if (requireSampleGates) {
    if (warmupObserved < gates.warmupPerRoundMin) {
      diag.error(section, "samples-below-gate", `warmup samples ${warmupObserved} < required ${gates.warmupPerRoundMin}`, { label, round: roundIndex });
    }
    if (scoredObserved < gates.scoredPerRoundMin) {
      diag.error(section, "samples-below-gate", `scored samples ${scoredObserved} < required ${gates.scoredPerRoundMin}`, { label, round: roundIndex });
    }
  }
  const coreUnion = new Set();
  for (const sample of scoredOkSamples) {
    for (const core of sample.coresObserved) coreUnion.add(core);
  }
  return {
    counts: {
      observed: samples.length,
      warmupObserved,
      scoredObserved,
      warmupOk,
      scoredOk,
      failed: failures.length,
    },
    failures,
    warmupDurations,
    scoredDurations,
    scoredOkSamples,
    resultShas: [...resultShas],
    coreUnion: [...coreUnion].sort((left, right) => left - right),
  };
}

function sampleCoreValidation(sequenceSummary, profile, options) {
  const { section, diag, roundIndex, label, requireExactWorkers } = options;
  if (sequenceSummary === null) return false;
  let ok = true;
  const allowed = new Set(profile.workerCores);
  for (const sample of sequenceSummary.scoredOkSamples) {
    for (const core of sample.coresObserved) {
      if (!allowed.has(core)) {
        ok = false;
        diag.error(section, "unexpected-core-observed", `sample observed core ${core} outside profile workerCores ${JSON.stringify(profile.workerCores)}`, {
          label,
          round: roundIndex,
          sampleIndex: sample.index,
        });
      }
    }
  }
  if (requireExactWorkers) {
    for (const core of profile.workerCores) {
      if (!sequenceSummary.coreUnion.includes(core)) {
        ok = false;
        diag.error(section, "core-evidence-missing", `profile ${label}: worker core ${core} never observed in scored samples`, {
          label,
          round: roundIndex,
          union: sequenceSummary.coreUnion,
          expected: profile.workerCores,
        });
      }
    }
  }
  return ok;
}

function resultHashCheck(allScoredSamples, workload, diag) {
  const shas = new Set();
  for (const sample of allScoredSamples) shas.add(sample.resultSha256);
  let ok = true;
  if (workload.expectedResultSha256 !== undefined) {
    for (const sha of shas) {
      if (sha !== workload.expectedResultSha256) {
        ok = false;
        diag.error("workload", "result-hash-mismatch", `resultSha256 ${sha} != expected ${workload.expectedResultSha256}`);
      }
    }
  }
  if (shas.size > 1) {
    ok = false;
    diag.error("workload", "result-hash-mismatch", `samples contain ${shas.size} distinct resultSha256 values across profiles/rounds`);
  }
  return ok;
}

function profileRoundSummary(sequenceSummary, totalWorkUnits) {
  if (sequenceSummary === null) {
    return { wallMs: null, roundMedianMs: null, throughputWorkPerSec: null, coresObserved: [] };
  }
  const wall = summarizeValues(sequenceSummary.scoredDurations);
  const roundMedianMs = wall === null ? null : wall.p50;
  const throughputWorkPerSec = roundMedianMs !== null && isPositiveFinite(totalWorkUnits)
    ? totalWorkUnits / (roundMedianMs / 1000)
    : null;
  return {
    wallMs: wall,
    roundMedianMs,
    throughputWorkPerSec,
    coresObserved: sequenceSummary.coreUnion,
  };
}

function evaluateScaling(input, profiles, workload, gates, diag) {
  const scaling = {
    rounds: [],
    perRoundRatios: [],
    profileOverall: {},
    failures: [],
    counts: {},
  };
  const allScoredOk = { 1: [], 4: [], 7: [] };
  if (!Array.isArray(input.rounds)) {
    diag.error("scaling", "missing-rounds", "rounds must be an array");
    return { scaling, allScoredOk, structuralOk: false };
  }
  if (input.rounds.length < gates.roundsMinBase) {
    diag.error("scaling", "insufficient-rounds", `rounds ${input.rounds.length} < base minimum ${gates.roundsMinBase}`);
  }
  if (input.rounds.length < gates.stretchRoundsRequired) {
    diag.warn("scaling", "stretch-requires-7-rounds", `rounds ${input.rounds.length} < ${gates.stretchRoundsRequired}; six-of-seven stretch cannot be awarded`);
  }
  let structuralOk = true;
  for (let roundIndex = 0; roundIndex < input.rounds.length; roundIndex += 1) {
    const rawRound = input.rounds[roundIndex];
    const roundNumber = isPlainObject(rawRound) && isNonNegativeInteger(rawRound.round) ? rawRound.round : roundIndex + 1;
    const context = { round: roundNumber };
    if (!isPlainObject(rawRound)) {
      diag.error("scaling", "invalid-round", "round must be an object", context);
      structuralOk = false;
      continue;
    }
    let order = rawRound.order;
    if (!Array.isArray(order) || order.length !== 3) {
      diag.error("scaling", "invalid-round-order", "round.order must be a length-3 permutation of 1,4,7", context);
      structuralOk = false;
      order = [];
    } else {
      order = order.map((item) => String(item));
      const sortedOrder = [...order].sort();
      if (sortedOrder.join(",") !== "1,4,7") {
        diag.error("scaling", "invalid-round-order", `round.order must be permutation of 1,4,7, got ${JSON.stringify(rawRound.order)}`, context);
        structuralOk = false;
      }
    }
    const resultsRaw = rawRound.results;
    if (!isPlainObject(resultsRaw)) {
      diag.error("scaling", "missing-round-results", "round.results must be an object keyed by 1,4,7", context);
      structuralOk = false;
    }
    const roundEntry = {
      round: roundNumber,
      order,
      profiles: {},
      counts: {},
    };
    for (const label of CORE_LABELS) {
      const profile = profiles[label];
      if (!profile) {
        structuralOk = false;
        continue;
      }
      const rawSequence = isPlainObject(resultsRaw) ? resultsRaw[label] : undefined;
      if (rawSequence === undefined) {
        diag.error("scaling", "missing-profile-result", `round missing profile result ${label}`, { ...context, label });
        structuralOk = false;
        continue;
      }
      const seq = validateSampleSequence(rawSequence, {
        label,
        roundIndex: roundNumber,
        workload,
        gates,
        diag,
        section: "scaling",
        requireSampleGates: true,
      });
      if (seq === null) {
        structuralOk = false;
        continue;
      }
      roundEntry.counts[label] = seq.counts;
      roundEntry.profiles[label] = profileRoundSummary(seq, workload.totalWorkUnits);
      if (seq.counts.failed > 0 || seq.counts.scoredOk !== seq.counts.scoredObserved || seq.counts.warmupOk !== seq.counts.warmupObserved) {
        structuralOk = false;
      }
      if (seq.counts.scoredObserved < gates.scoredPerRoundMin || seq.counts.warmupObserved < gates.warmupPerRoundMin) {
        structuralOk = false;
      }
      if (!sampleCoreValidation(seq, profile, {
        section: "scaling",
        diag,
        roundIndex: roundNumber,
        label,
        requireExactWorkers: true,
      })) {
        structuralOk = false;
      }
      for (const failure of seq.failures) {
        scaling.failures.push({ round: roundNumber, label, ...failure });
      }
      for (const sample of seq.scoredOkSamples) {
        allScoredOk[label].push({
          round: roundNumber,
          ...sample,
        });
      }
    }
    const p1 = roundEntry.profiles["1"];
    const p4 = roundEntry.profiles["4"];
    const p7 = roundEntry.profiles["7"];
    const ratio = (numerator, denominator) => (
      numerator !== null && denominator !== null && isPositiveFinite(numerator) && isPositiveFinite(denominator)
        ? numerator / denominator
        : null
    );
    const speedup7to1 = ratio(p7?.throughputWorkPerSec, p1?.throughputWorkPerSec);
    const speedup4to1 = ratio(p4?.throughputWorkPerSec, p1?.throughputWorkPerSec);
    const speedup7to4 = ratio(p7?.throughputWorkPerSec, p4?.throughputWorkPerSec);
    if (speedup7to1 === null) {
      diag.error("scaling", "missing-round-speedup", "round 7/1 speedup unavailable (missing ok scored samples or zero throughput)", context);
      structuralOk = false;
    }
    roundEntry.ratio = {
      speedup7to1,
      speedup4to1,
      speedup7to4,
      formula: "throughput(N) / throughput(1); same total workload => wallMs(1) / wallMs(N)",
    };
    scaling.rounds.push(roundEntry);
    scaling.perRoundRatios.push({
      round: roundNumber,
      order,
      speedup7to1,
      speedup4to1,
      speedup7to4,
    });
  }

  const allScoredList = [...allScoredOk[1], ...allScoredOk[4], ...allScoredOk[7]];
  const resultOk = resultHashCheck(allScoredList, workload, diag);
  if (!resultOk) structuralOk = false;

  for (const label of CORE_LABELS) {
    const samples = allScoredOk[label];
    const wall = summarizeValues(samples.map((sample) => sample.wallMs));
    const roundMedians = scaling.rounds
      .map((round) => round.profiles[label]?.roundMedianMs ?? null)
      .filter((value) => value !== null);
    scaling.profileOverall[label] = {
      scoredOkSamples: samples.length,
      wallMs: wall,
      perRoundMediansMs: roundMedians,
      throughputWorkPerSecFromP50: wall !== null && isPositiveFinite(workload.totalWorkUnits)
        ? workload.totalWorkUnits / (wall.p50 / 1000)
        : null,
      coresObservedUnion: [...new Set(samples.flatMap((sample) => sample.coresObserved))].sort((left, right) => left - right),
    };
  }
  const ratios = scaling.perRoundRatios.map((item) => item.speedup7to1).filter((value) => isFiniteNumber(value));
  const average7To1 = mean(ratios);
  const sortedRatios = [...ratios].sort((left, right) => left - right);
  const median7To1 = sortedRatios.length > 0 ? nearestRankSorted(sortedRatios, 0.5) : null;
  const minRatio = sortedRatios.length > 0 ? sortedRatios[0] : null;
  const maxRatio = sortedRatios.length > 0 ? sortedRatios[sortedRatios.length - 1] : null;
  const spread = minRatio !== null && maxRatio !== null && minRatio > 0 ? maxRatio / minRatio : null;
  const roundsAtLeast3 = ratios.filter((value) => value >= 3).length;
  const roundsAtLeast5 = ratios.filter((value) => value >= 5).length;
  const passThreshold = gates.stretchRoundPassThreshold;
  const roundsAtLeastThreshold = ratios.filter((value) => value >= passThreshold).length;
  const overall1 = scaling.profileOverall["1"]?.wallMs?.p50 ?? null;
  const overall7 = scaling.profileOverall["7"]?.wallMs?.p50 ?? null;
  const overallP50Speedup7To1 = overall1 !== null && overall7 !== null && overall7 > 0 ? overall1 / overall7 : null;

  const baseReasons = [];
  if (input.rounds.length < gates.roundsMinBase) baseReasons.push("insufficient-rounds");
  if (!structuralOk) baseReasons.push("invalid-samples-or-evidence");
  if (!resultOk) baseReasons.push("result-hash-mismatch");
  if (average7To1 === null || average7To1 < gates.average7To1Min) baseReasons.push("average-7-to-1-below-min");
  if (spread === null || spread > gates.perRoundSpeedupMaxOverMinMax) baseReasons.push("per-round-speedup-max-min-above-max");
  if (diag.errors.some((item) => ["input", "environment", "profiles", "workload", "scaling"].includes(item.section))) {
    if (!baseReasons.includes("invalid-samples-or-evidence")) baseReasons.push("invalid-samples-or-evidence");
  }
  const baseOk = baseReasons.length === 0;

  const average5xMet = average7To1 !== null && average7To1 >= gates.stretchAverage7To1Min;
  const sixOfSevenMet = input.rounds.length >= gates.stretchRoundsRequired
    && roundsAtLeastThreshold >= gates.stretchSixOfSevenMin;
  const stretchOk = average5xMet && sixOfSevenMet && structuralOk && resultOk;

  scaling.base = {
    ok: baseOk,
    reasons: baseReasons,
    average7To1,
    median7To1,
    min7To1: minRatio,
    max7To1: maxRatio,
    perRoundSpeedupMaxOverMin: spread,
    overallP50Speedup7To1,
    thresholds: {
      average7To1Min: gates.average7To1Min,
      perRoundSpeedupMaxOverMinMax: gates.perRoundSpeedupMaxOverMinMax,
    },
  };
  scaling.stretch = {
    ok: stretchOk,
    average5xMet,
    sixOfSevenMet,
    roundsCount: input.rounds.length,
    roundsAtLeast3,
    roundsAtLeast5,
    roundsAtLeastThreshold,
    roundPassThreshold: passThreshold,
    thresholds: {
      stretchAverage7To1Min: gates.stretchAverage7To1Min,
      stretchRoundsRequired: gates.stretchRoundsRequired,
      stretchSixOfSevenMin: gates.stretchSixOfSevenMin,
      stretchRoundPassThreshold: passThreshold,
    },
  };
  scaling.structuralOk = structuralOk;
  return { scaling, allScoredOk, structuralOk };
}

function evaluateAbsolute16(input, profiles, workload, gates, diag) {
  const profile = profiles[ABSOLUTE16_LABEL];
  const report = {
    status: "invalid",
    reportOnly: true,
    thresholds: null,
    machineCoreCount: profile?.machineCoreCount ?? null,
    userCores: profile?.userCores ?? [],
    workerCores: profile?.workerCores ?? [],
    userCoreCount: profile ? profile.userCores.length : null,
    workerCoreCount: profile ? profile.workerCores.length : null,
    rounds: [],
    failures: [],
    observedWorkerCores: [],
    observedWorkerCoreCount: 0,
    scoredOkSamples: 0,
    wallMs: null,
    throughput: null,
    coverageNote: null,
  };
  if (!profile) {
    return report;
  }
  const raw = input.absolute16;
  if (!isPlainObject(raw) || !Array.isArray(raw.rounds)) {
    diag.error("absolute16", "missing-absolute16", "absolute16.rounds is required for 16-core absolute throughput reporting");
    return report;
  }
  if (raw.rounds.length < gates.absolute16RoundsMin) {
    diag.error("absolute16", "samples-below-gate", `absolute16 rounds ${raw.rounds.length} < required ${gates.absolute16RoundsMin}`);
  }
  const allScored = [];
  const coreUnion = new Set();
  let sectionOk = raw.rounds.length >= gates.absolute16RoundsMin;
  for (let roundIndex = 0; roundIndex < raw.rounds.length; roundIndex += 1) {
    const rawRound = raw.rounds[roundIndex];
    const roundNumber = isPlainObject(rawRound) && isNonNegativeInteger(rawRound.round) ? rawRound.round : roundIndex + 1;
    if (!isPlainObject(rawRound)) {
      diag.error("absolute16", "invalid-round", "absolute16 round must be an object", { round: roundNumber });
      sectionOk = false;
      continue;
    }
    const seq = validateSampleSequence(rawRound, {
      label: ABSOLUTE16_LABEL,
      roundIndex: roundNumber,
      workload,
      gates: {
        ...gates,
        warmupPerRoundMin: gates.absolute16WarmupPerRoundMin,
        scoredPerRoundMin: gates.absolute16ScoredPerRoundMin,
      },
      diag,
      section: "absolute16",
      requireSampleGates: true,
    });
    if (seq === null) {
      sectionOk = false;
      continue;
    }
    if (seq.counts.failed > 0 || seq.counts.scoredOk !== seq.counts.scoredObserved || seq.counts.warmupOk !== seq.counts.warmupObserved
      || seq.counts.warmupObserved < gates.absolute16WarmupPerRoundMin
      || seq.counts.scoredObserved < gates.absolute16ScoredPerRoundMin) {
      sectionOk = false;
    }
    if (!sampleCoreValidation(seq, profile, {
      section: "absolute16",
      diag,
      roundIndex: roundNumber,
      label: ABSOLUTE16_LABEL,
      requireExactWorkers: false,
    })) {
      sectionOk = false;
    }
    for (const core of seq.coreUnion) coreUnion.add(core);
    for (const failure of seq.failures) {
      report.failures.push({ round: roundNumber, label: ABSOLUTE16_LABEL, ...failure });
    }
    for (const sample of seq.scoredOkSamples) {
      allScored.push({ round: roundNumber, ...sample });
    }
    report.rounds.push({
      round: roundNumber,
      counts: seq.counts,
      ...profileRoundSummary(seq, workload.totalWorkUnits),
    });
  }
  const resultOk = resultHashCheck(allScored, workload, diag);
  if (!resultOk) sectionOk = false;
  if (allScored.length === 0) {
    diag.error("absolute16", "missing-scored-samples", "absolute16 has no ok scored samples");
    sectionOk = false;
  }
  const wall = summarizeValues(allScored.map((sample) => sample.wallMs));
  const observedWorkerCores = [...coreUnion].sort((left, right) => left - right);
  if (observedWorkerCores.length === 0) {
    diag.error("absolute16", "core-evidence-missing", "absolute16 observed no worker cores");
    sectionOk = false;
  }
  const workerSet = new Set(profile.workerCores);
  for (const core of observedWorkerCores) {
    if (!workerSet.has(core)) {
      diag.error("absolute16", "unexpected-core-observed", `absolute16 observed core ${core} outside workerCores`);
      sectionOk = false;
    }
  }
  const throughput = wall !== null && isPositiveFinite(workload.totalWorkUnits)
    ? {
        basis: "effective totalWorkUnits / wall-clock seconds; report-only; copy/work counted once; thresholds=null",
        workUnits: workload.totalWorkUnits,
        unit: workload.unit,
        fromOverallP50: {
          wallMs: wall.p50,
          workUnitsPerSec: workload.totalWorkUnits / (wall.p50 / 1000),
        },
        roundMedianSeries: report.rounds.map((round) => ({
          round: round.round,
          medianMs: round.roundMedianMs,
          workUnitsPerSec: round.throughputWorkPerSec,
        })),
      }
    : null;
  const sectionErrors = diag.errors.some((item) => item.section === "absolute16" || item.section === "workload");
  if (sectionErrors) sectionOk = false;
  report.status = sectionOk ? "reported" : "invalid";
  report.scoredOkSamples = allScored.length;
  report.wallMs = wall;
  report.throughput = throughput;
  report.observedWorkerCores = observedWorkerCores;
  report.observedWorkerCoreCount = observedWorkerCores.length;
  report.coverageNote = profile.workerCores.length < 16
    ? `16 total machine cores; product role map exposes ${profile.userCores.length} user cores / ${profile.workerCores.length} spawnable workers; absolute report must state this, not claim 16 guest workers`
    : "16 worker cores configured";
  return report;
}

function evaluateNonBlocking(input, gates, diag) {
  const raw = input.nonBlocking;
  const report = {
    ok: false,
    checks: [],
    checkCount: 0,
    blockingObserved: false,
    startLatencyMs: null,
    maxStartLatencyThresholdMs: null,
    otherGroups: [],
    reasons: [],
  };
  if (!isPlainObject(raw) || !Array.isArray(raw.checks)) {
    diag.error("nonBlocking", "missing-non-blocking", "nonBlocking.checks is required (prove another group starts while multi-core run is active)");
    report.reasons.push("missing-checks");
    return report;
  }
  const threshold = isPositiveFinite(raw.maxStartLatencyMs) ? raw.maxStartLatencyMs : null;
  report.maxStartLatencyThresholdMs = threshold;
  if (raw.checks.length === 0) {
    diag.error("nonBlocking", "missing-non-blocking", "nonBlocking.checks must contain at least one check");
    report.reasons.push("missing-checks");
  }
  let checksOk = raw.checks.length > 0;
  for (let index = 0; index < raw.checks.length; index += 1) {
    const check = raw.checks[index];
    const context = { index };
    if (!isPlainObject(check)) {
      diag.error("nonBlocking", "invalid-check", "nonBlocking check must be an object", context);
      checksOk = false;
      continue;
    }
    const accepted = check.accepted === true;
    const started = check.started === true;
    if (!isNonEmptyString(check.group) || !isNonEmptyString(check.command)) {
      diag.error("nonBlocking", "invalid-check", "check must record group and command", context);
      checksOk = false;
    }
    if (!CORE_LABELS.includes(String(check.whileProfile))) {
      diag.error("nonBlocking", "invalid-check", "check.whileProfile must be 1,4 or 7", context);
      checksOk = false;
    }
    if (!accepted || !started) {
      diag.error("nonBlocking", "group-blocked", `independent group did not start while profile ${String(check.whileProfile)} workload was active`, context);
      report.blockingObserved = true;
      checksOk = false;
    }
    if (!isNonNegativeFinite(check.startLatencyMs)) {
      diag.error("nonBlocking", "invalid-check", "check.startLatencyMs must be finite >= 0", context);
      checksOk = false;
    }
    report.checks.push({
      index,
      whileProfile: check.whileProfile === undefined ? null : String(check.whileProfile),
      group: isNonEmptyString(check.group) ? check.group : null,
      command: isNonEmptyString(check.command) ? check.command : null,
      accepted,
      started,
      startLatencyMs: isNonNegativeFinite(check.startLatencyMs) ? check.startLatencyMs : null,
      completed: check.completed === true,
    });
  }
  const latencies = report.checks.map((check) => check.startLatencyMs).filter((value) => value !== null);
  report.startLatencyMs = summarizeValues(latencies);
  if (threshold !== null && report.startLatencyMs !== null && report.startLatencyMs.p95 > threshold) {
    diag.error("nonBlocking", "start-latency-exceeded", `non-blocking start latency p95 ${report.startLatencyMs.p95} > ${threshold}`, { threshold });
    checksOk = false;
  }
  if (!Array.isArray(raw.otherGroups) || raw.otherGroups.length === 0) {
    diag.error("nonBlocking", "other-groups-missing", "nonBlocking.otherGroups must list independent groups and that scaling did not block them");
    checksOk = false;
  } else {
    for (const group of raw.otherGroups) {
      if (!isPlainObject(group) || !isNonEmptyString(group.id)) {
        diag.error("nonBlocking", "invalid-other-group", "otherGroups entries need id", null);
        checksOk = false;
        continue;
      }
      const independent = group.independent === true;
      const blocked = group.blockedByScaling === true;
      if (!independent || blocked) {
        diag.error("nonBlocking", "other-group-blocked", `group ${group.id} shows scaling blocked/affected independent group work`, { id: group.id });
        checksOk = false;
      }
      report.otherGroups.push({
        id: group.id,
        independent,
        blockedByScaling: blocked,
        status: isNonEmptyString(group.status) ? group.status : null,
      });
    }
  }
  report.checkCount = report.checks.length;
  report.ok = checksOk && !report.blockingObserved && !diag.errors.some((item) => item.section === "nonBlocking");
  report.reasons = diag.errors.filter((item) => item.section === "nonBlocking").map((item) => item.code);
  return report;
}

function evaluateStressPolicy(input, diag) {
  const raw = input.stressMixed60Min;
  const report = {
    status: "missing-policy",
    executed: false,
    deferred: true,
    checked: false,
    itemComplete: false,
    requiresExplicitApproval: true,
    policyRespected: false,
    durationSecondsMin: 3600,
    reason: null,
    note: null,
  };
  if (!isPlainObject(raw)) {
    diag.error("stress", "soak-policy-missing", "stressMixed60Min record is required to document user deferral (never silently omit the 60-minute soak)");
    return report;
  }
  const executed = raw.executed === true;
  const deferred = raw.deferred === true;
  const requiresApproval = raw.requiresExplicitApproval === true;
  const reason = isNonEmptyString(raw.reason) ? raw.reason : null;
  if (executed) {
    report.status = "reported-executed-not-evaluated-by-draft";
    report.executed = true;
    report.deferred = false;
    report.checked = false;
    report.itemComplete = false;
    report.reason = reason;
    diag.warn("stress", "soak-not-evaluated-by-draft", "stressMixed60Min.executed=true but this evaluator does not validate the resource-drain evidence required for soak acceptance");
    if (!requiresApproval) {
      diag.error("stress", "soak-policy-invalid", "executed soak record must preserve requiresExplicitApproval=true policy");
    }
    return report;
  }
  report.executed = false;
  report.deferred = true;
  report.checked = false;
  report.itemComplete = false;
  report.reason = reason;
  report.note = isNonEmptyString(raw.note) ? raw.note : null;
  report.policyRespected = deferred && requiresApproval && reason !== null;
  if (!deferred || !requiresApproval || reason === null) {
    diag.error("stress", "soak-policy-invalid", "deferred soak must record deferred=true, requiresExplicitApproval=true and non-empty reason");
  }
  report.status = report.policyRespected ? "deferred-excluded-user-policy" : "invalid-policy";
  if (raw.durationSeconds !== undefined && raw.durationSeconds !== 3600) {
    diag.warn("stress", "soak-duration-policy", `stress policy durationSeconds recorded as ${String(raw.durationSeconds)} (expected 3600)`, { durationSeconds: raw.durationSeconds });
  }
  return report;
}

function evaluateUnboundCpuwork(input, report, diag) {
  report.workload = { id: "cpuwork", ...CPUWORK, placement: CPUWORK_PLACEMENT };
  report.fixedCoreEligible = false;
  report.subparts = { fixedCoreScaling: "unavailable", absolute16: "unavailable", nonBlocking: "unverified", stressMixed60Min: "deferred-excluded" };
  report.threadCountDiagnostic = {};
  if (!Array.isArray(input.samples)) {
    diag.error("input", "missing-cpuwork-samples", "scheduler-managed bundle must contain samples");
  }
  for (const [index, sample] of (Array.isArray(input.samples) ? input.samples : []).entries()) {
    if (!isPlainObject(sample) || ![1, 4, 7, CPUWORK.absolute16Workers].includes(sample.workers)) {
      diag.error("input", "invalid-cpuwork-sample", `sample ${index}: invalid worker count`);
      continue;
    }
    const group = report.threadCountDiagnostic[sample.workers] ??= { samples: [] };
    const entry = { index, round: sample.round ?? null, phase: sample.phase ?? null,
      status: sample.status ?? "missing", guestMonotonicNs: null, hostWallMs: null };
    group.samples.push(entry);
    if (sample.status !== "ok") continue;
    try {
      if (sample.exitCode !== 0 || sample.coresObserved != null || sample.perCoreWork != null) {
        throw new Error("successful unbound sample requires exit 0 and cannot declare per-core evidence");
      }
      const result = parseCpuworkOutput(sample.stdout, { workers: sample.workers });
      entry.guestMonotonicNs = result.elapsedNs;
      entry.resultSha256 = result.resultSha256;
      entry.hostWallMs = Number.isFinite(sample.hostWallMs) && sample.hostWallMs > 0 ? sample.hostWallMs : null;
    } catch (error) {
      entry.status = "invalid";
      diag.error("input", "invalid-cpuwork-evidence", `sample ${index}: ${error.message}`);
    }
  }
  for (const group of Object.values(report.threadCountDiagnostic)) {
    const scored = group.samples.filter(sample => sample.status === "ok" && sample.phase === "scored");
    group.guestMonotonicNs = scored.length ? summarizeValues(scored.map(sample => sample.guestMonotonicNs)) : null;
    const wall = scored.filter(sample => sample.hostWallMs !== null).map(sample => sample.hostWallMs);
    group.hostWallMs = wall.length ? summarizeValues(wall) : null;
  }
  diag.warn("profiles", "fixed-core-placement-unavailable", "ZKABI2 thread does not bind a worker to a requested CPU; thread-count timings are diagnostic only");
  report.errors = diag.errors;
  report.warnings = diag.warnings;
  return report;
}

export function evaluateScalingBundle(input, options = {}) {
  const gates = { ...DEFAULT_GATES, ...(isPlainObject(options.gates) ? options.gates : {}) };
  const diag = makeDiagnostics();
  const report = {
    schema: REPORT_SCHEMA,
    status: "partial-not-accepted",
    inputSchema: isPlainObject(input) ? input.schema ?? null : null,
    inputSha256: options.inputSha256 ?? null,
    generatedAt: isPlainObject(input) && isNonEmptyString(input.generatedAt) ? input.generatedAt : null,
    evaluatedAt: isPlainObject(input) && isNonEmptyString(input.evaluatedAt) ? input.evaluatedAt : null,
    environment: null,
    workload: null,
    profiles: {},
    scaling: null,
    absolute16: null,
    nonBlocking: null,
    stressMixed60Min: null,
    subparts: {},
    i1Line107Complete: false,
    i1Line107SubpartsBaseOk: false,
    i1Line107StretchOk: false,
    errors: [],
    warnings: [],
  };
  if (!isPlainObject(input)) {
    diag.error("input", "invalid-input", "input bundle must be an object");
    report.errors = diag.errors;
    report.warnings = diag.warnings;
    report.subparts = {
      "1/4/7 identical short runs (7/1 >=3x average, per-round max/min <=3)": "fail",
      "stretch 5x average and six-of-seven rounds": "fail",
      "16 cores absolute throughput reporting": "missing",
      "multi-core single item not blocking other groups": "fail",
      "mixed stress >=60 min (deferred user policy)": "deferred-excluded",
    };
    return report;
  }
  if (input.schema !== INPUT_SCHEMA) {
    diag.error("input", "invalid-schema", `input schema must be ${INPUT_SCHEMA}, got ${String(input.schema)}`);
  }
  if (input.workload?.placement === CPUWORK_PLACEMENT) return evaluateUnboundCpuwork(input, report, diag);
  validateEnvironment(input.environment, gates, diag);
  report.environment = isPlainObject(input.environment) ? { ...input.environment } : null;
  const workload = validateWorkload(input.workload, diag);
  report.workload = workload === null ? null : { ...workload };
  const profiles = validateProfiles(input.profiles, diag);
  report.profiles = profiles;
  const safeWorkload = workload ?? {
    id: "invalid",
    unit: "invalid",
    totalWorkUnits: 1,
    guestBinarySha256: null,
    noFakeCores: false,
    noHostFastPath: false,
  };
  const scalingResult = evaluateScaling(input, profiles, safeWorkload, gates, diag);
  report.scaling = scalingResult.scaling;
  const absolute16 = evaluateAbsolute16(input, profiles, safeWorkload, gates, diag);
  report.absolute16 = absolute16;
  const nonBlocking = evaluateNonBlocking(input, gates, diag);
  report.nonBlocking = nonBlocking;
  const stress = evaluateStressPolicy(input, diag);
  report.stressMixed60Min = stress;

  const scalingBaseOk = report.scaling.base.ok === true;
  const scalingStretchOk = report.scaling.stretch.ok === true;
  const absolute16Reported = absolute16.status === "reported";
  const nonBlockingOk = nonBlocking.ok === true;
  const environmentErrors = diag.errors.some((item) => ["input", "environment", "profiles", "workload"].includes(item.section));
  report.subparts = {
    "1/4/7 identical short runs (7/1 >=3x average, per-round max/min <=3)": scalingBaseOk && !environmentErrors ? "pass" : "fail",
    "stretch 5x average and six-of-seven rounds": scalingStretchOk && !environmentErrors ? "pass" : "fail",
    "16 cores absolute throughput reporting": absolute16Reported ? "reported" : "invalid",
    "multi-core single item not blocking other groups": nonBlockingOk ? "pass" : "fail",
    "mixed stress >=60 min (deferred user policy)": stress.status,
  };
  report.i1Line107SubpartsBaseOk = scalingBaseOk && !environmentErrors && absolute16Reported && nonBlockingOk;
  report.i1Line107StretchOk = scalingStretchOk && !environmentErrors;
  report.i1Line107Complete = false;
  report.errors = diag.errors;
  report.warnings = diag.warnings;
  return report;
}

export function sha256File(file) {
  return sha256Text(fs.readFileSync(file));
}

function parseArgs(argv) {
  const options = { input: null, out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg.startsWith("--input=")) options.input = path.resolve(arg.slice("--input=".length));
    else if (arg === "--input" && typeof argv[index + 1] === "string") options.input = path.resolve(argv[++index]);
    else if (arg.startsWith("--out=")) options.out = path.resolve(arg.slice("--out=".length));
    else if (arg === "--out" && typeof argv[index + 1] === "string") options.out = path.resolve(argv[++index]);
    else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  if (options.help || options.input === null || options.out === null) {
    process.stdout.write("Usage: node Toolchain/i1-scaling-evaluator.mjs --input=<bundle.json> --out=<report.json>\n");
    process.exit(options.help ? 0 : 2);
  }
  let input;
  try {
    input = JSON.parse(fs.readFileSync(options.input, "utf8"));
  } catch (error) {
    process.stderr.write(`failed to read input: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  const report = evaluateScalingBundle(input, { inputSha256: sha256File(options.input) });
  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  fs.writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({
    schema: report.schema,
    status: report.status,
    scalingBaseOk: report.scaling?.base?.ok ?? false,
    stretchOk: report.scaling?.stretch?.ok ?? false,
    average7To1: report.scaling?.base?.average7To1 ?? null,
    perRoundSpeedupMaxOverMin: report.scaling?.base?.perRoundSpeedupMaxOverMin ?? null,
    absolute16Status: report.absolute16?.status ?? null,
    nonBlockingOk: report.nonBlocking?.ok ?? false,
    stressStatus: report.stressMixed60Min?.status ?? null,
    i1Line107Complete: report.i1Line107Complete,
    errors: report.errors.length,
    warnings: report.warnings.length,
  })}\n`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
import { probePorts } from "./i1-vite.mjs";
import { CPUWORK, CPUWORK_PLACEMENT, parseCpuworkOutput } from "./i1-scaling-cpuwork.mjs";
