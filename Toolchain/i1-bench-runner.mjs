/**
 * I1 performance benchmark runner/executor slice.
 *
 * Builds on `i1-bench-lib.mjs` and `i1-workload-manifest.mjs` to provide a
 * usable slice for planning, ingesting raw samples, verifying sample evidence
 * and producing stable JSON reports for the ToDo-Plan section I1 contract:
 *
 * - stable workload registry derived from the structured I1 workload manifest;
 * - `--plan`: old/new alternating collection plan with warmup/scored/cold/
 *   continuous gates (and an explicit long-running opt-in for the 60-minute
 *   stress workload);
 * - `--collect`: read a raw sample directory (`run.json` + optional inline JSON
 *   or external JSON/CSV workload sources) into a normalized run bundle;
 *   programmatic `collectWithCommandAdapters` / `createCommandAdapter` provide
 *   a real command adapter interface for running probes (never inventing data);
 * - `--verify`: validate schema, environment/build fingerprints and hashes,
 *   mapping/plan order, sample gates, missing/timeout/crash/environment-change
 *   samples and correctness prechecks;
 * - `--report`: emit a stable JSON report with per-round medians, overall
 *   nearest-rank quantiles, old/new variant summaries, speedupFromTimes and
 *   copy-once throughput.
 *
 * Missing, timeout, crash, environment-change, invalid samples and hash /
 * mapping / plan / gate failures are never dropped, filled or converted to
 * zero: they surface as explicit failures with `ok: false` (CLI exit code 1).
 *
 * Raw run directory layout:
 *   <dir>/run.json
 *   <dir>/SHA256SUMS            (optional; verified when present)
 *   <dir>/<relative sample files referenced by workloads.<id>.source>
 *
 * `run.json` (schema `zeros.zap-rewrite.i1-bench-samples/1`):
 *   {
 *     "schema": "zeros.zap-rewrite.i1-bench-samples/1",
 *     "environment": { ...non-empty raw environment fields... },
 *     "environmentAfter": { ...optional... },
 *     "environmentFingerprintSha256": "<optional declared hash>",
 *     "build": { "id": "build-id", ... },
 *     "buildFingerprintSha256": "<optional declared hash>",
 *     "plan": <output of --plan or a lib alternation plan>,
 *     "gates": { "warmupPerRoundMin": 5, ... },
 *     "workloads": {
 *       "<id>": { "rounds": [...], "coldStarts": [...], "continuous": {...},
 *                 "benchmark": { "id", "kind", "unit", ... },
 *                 "correctness": {...}, "throughput": {...},
 *                 "source": { "format": "json"|"csv", "file": "raw/x.csv" } }
 *     }
 *   }
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GATES,
  I1_ALTERNATION_SCHEMA,
  buildAlternationPlan,
  buildBenchmarkReport,
  computeThroughput,
  effectiveTransferBytes,
  environmentFingerprint,
  mergeGates,
  speedupFromTimes,
  summarizeSamples,
  validateAlternationPlan,
} from "./i1-bench-lib.mjs";
import {
  I1_WORKLOAD_MANIFEST,
  getWorkloadById,
  listWorkloadIds,
} from "./i1-workload-manifest.mjs";
import { sha256FileSync, verifySha256Sums } from "./i2-evidence-index.mjs";

export const I1_RUNNER_PLAN_SCHEMA = "zeros.zap-rewrite.i1-bench-runner-plan/1";
export const I1_RUNNER_SAMPLES_SCHEMA = "zeros.zap-rewrite.i1-bench-samples/1";
export const I1_RUNNER_VERIFY_SCHEMA = "zeros.zap-rewrite.i1-bench-verify/1";
export const I1_RUNNER_REPORT_SCHEMA = "zeros.zap-rewrite.i1-bench-report/1";
export const I1_RUNNER_CLI_ERROR_SCHEMA = "zeros.zap-rewrite.i1-bench-cli-error/1";

export const CSV_SAMPLE_COLUMNS = Object.freeze([
  "workload",
  "round",
  "variant",
  "label",
  "phase",
  "slot",
  "status",
  "value",
  "message",
  "error",
  "environmentId",
  "events",
]);

const SHA256_RE = /^[0-9a-f]{64}$/;
const SAMPLE_STATUSES = Object.freeze(["ok", "missing", "timeout", "crash", "environment-changed", "invalid"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSha256(value) {
  return typeof value === "string" && SHA256_RE.test(value);
}

function isFinitePositive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/* ------------------------------ registry ------------------------------ */

export function getWorkload(id) {
  return getWorkloadById(id);
}

export function listWorkloads(options = {}) {
  const ids = listWorkloadIds(options);
  return ids.map((id) => getWorkloadById(id));
}

export function resolveWorkloadSelection(selection, options = {}) {
  const includeLongRunning = options.includeLongRunning === true;
  let rawIds;
  if (selection === undefined || selection === null || selection === "default") {
    rawIds = [...I1_WORKLOAD_MANIFEST.defaultSelection];
  } else if (selection === "all") {
    rawIds = listWorkloadIds({ collectionMode: "samples" }).filter((id) => {
      const workload = getWorkloadById(id);
      return includeLongRunning || !(workload !== undefined && workload.executionPolicy.requiresExplicitApproval);
    });
  } else if (typeof selection === "string") {
    rawIds = selection.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
    if (rawIds.length === 0) throw new RangeError("workload selection must not be empty");
  } else if (Array.isArray(selection)) {
    if (selection.length === 0) throw new RangeError("workload selection must not be empty");
    rawIds = selection.map((item) => {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new TypeError("workload selection entries must be non-empty strings");
      }
      return item.trim();
    });
  } else {
    throw new TypeError("workload selection must be \"default\", \"all\", a comma-separated string or an array of IDs");
  }
  const resolved = [];
  for (const id of rawIds) {
    const workload = getWorkloadById(id);
    if (workload === undefined) throw new RangeError(`unknown workload id ${JSON.stringify(id)}`);
    if (workload.collectionMode !== "samples") {
      throw new RangeError(`workload ${JSON.stringify(id)} is ${workload.collectionMode}-only and has no timed sample plan`);
    }
    if (workload.executionPolicy.requiresExplicitApproval && !includeLongRunning) {
      throw new RangeError(
        `workload ${JSON.stringify(id)} requires explicit approval; pass --include-long-running only after all implementation is complete and before Release`,
      );
    }
    if (resolved.includes(id)) throw new RangeError(`duplicate workload id ${JSON.stringify(id)}`);
    resolved.push(id);
  }
  return resolved;
}

/* ------------------------------- planning ------------------------------- */

function planWorkload(id, context) {
  const workload = getWorkloadById(id);
  if (workload === undefined) throw new RangeError(`unknown workload id ${JSON.stringify(id)}`);
  const { gates, alternation, coldAlternation, coldStarts } = context;
  const base = {
    id: workload.id,
    category: workload.category,
    title: workload.title,
    collectionMode: workload.collectionMode,
    kind: workload.kind,
    metric: workload.metric,
    unit: workload.unit,
    sampleUnit: workload.sampleUnit,
    load: cloneJson(workload.load),
    samplePlan: cloneJson(workload.samplePlan),
    thresholds: cloneJson(workload.thresholds),
    throughput: cloneJson(workload.throughput),
    evidenceRequirements: [...workload.evidenceRequirements],
    planByDefault: workload.planByDefault,
    decisiveGain: workload.decisiveGain,
    realCommand: workload.realCommand,
    longRunning: workload.longRunning,
    executionPolicy: cloneJson(workload.executionPolicy),
    contractRefs: [...workload.contractRefs],
  };
  let collection;
  if (workload.kind === "cold") {
    if (coldAlternation === null) throw new RangeError("cold plan requires coldAlternation");
    const runs = coldAlternation.entries.map((entry) => ({
      position: entry.position,
      round: entry.round,
      variant: entry.variant,
      phase: "cold-start",
      label: `cold-${String(entry.round)}-${entry.variant}`,
    }));
    collection = {
      mode: "cold",
      startsPerVariant: coldStarts,
      totalStarts: runs.length,
      runs,
    };
  } else {
    const runs = alternation.entries.map((entry) => ({
      position: entry.position,
      round: entry.round,
      variant: entry.variant,
      phase: "run",
      label: `round-${String(entry.round)}-${entry.variant}`,
      warmup: gates.warmupPerRoundMin,
      scored: gates.scoredPerRoundMin,
    }));
    collection = {
      mode: workload.kind,
      warmupPerRound: gates.warmupPerRoundMin,
      scoredPerRound: gates.scoredPerRoundMin,
      hotRounds: gates.hotRoundsMin,
      continuousEvents: workload.kind === "continuous" ? gates.continuousEventsMin : null,
      runs,
    };
  }
  return { ...base, collection };
}

export function buildSamplePlan(options = {}) {
  if (!isPlainObject(options)) throw new TypeError("plan options must be an object");
  const gates = mergeGates(options.gates ?? {});
  const first = options.first ?? "old";
  const minimumRounds = Math.max(1, gates.hotRoundsMin);
  const rounds = options.rounds ?? minimumRounds;
  if (!Number.isSafeInteger(rounds) || rounds < 1) throw new RangeError("rounds must be an integer >= 1");
  if (rounds < minimumRounds) {
    throw new RangeError(`rounds=${String(rounds)} is below hotRoundsMin=${String(minimumRounds)}`);
  }
  const minimumColdStarts = Math.max(1, gates.coldStartsMin);
  const coldStarts = options.coldStarts ?? minimumColdStarts;
  if (!Number.isSafeInteger(coldStarts) || coldStarts < 1) {
    throw new RangeError("coldStarts must be an integer >= 1");
  }
  if (coldStarts < minimumColdStarts) {
    throw new RangeError(`coldStarts=${String(coldStarts)} is below coldStartsMin=${String(minimumColdStarts)}`);
  }
  const workloadIds = resolveWorkloadSelection(
    options.workloadIds ?? options.workload ?? "default",
    { includeLongRunning: options.includeLongRunning === true },
  );
  const alternation = buildAlternationPlan({ rounds, first });
  const alternationValidation = validateAlternationPlan(alternation, { rounds, first, minRounds: minimumRounds });
  if (!alternationValidation.ok) {
    throw new RangeError(`invalid alternation plan: ${alternationValidation.errors.map((error) => error.message).join("; ")}`);
  }
  const hasCold = workloadIds.some((id) => getWorkloadById(id)?.kind === "cold");
  let coldAlternation = null;
  if (hasCold) {
    coldAlternation = buildAlternationPlan({ rounds: coldStarts, first });
    const coldValidation = validateAlternationPlan(coldAlternation, { rounds: coldStarts, first });
    if (!coldValidation.ok) {
      throw new RangeError(`invalid cold alternation plan: ${coldValidation.errors.map((error) => error.message).join("; ")}`);
    }
  }
  const workloads = workloadIds.map((id) =>
    planWorkload(id, { gates, alternation, coldAlternation, coldStarts }),
  );
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  if (!isNonEmptyString(generatedAt)) throw new TypeError("generatedAt must be a non-empty string");
  return {
    schema: I1_RUNNER_PLAN_SCHEMA,
    generatedAt,
    gates,
    rounds,
    coldStarts,
    first,
    selection: [...workloadIds],
    alternation,
    coldAlternation,
    workloads,
  };
}

/* -------------------------------- CSV input -------------------------------- */

function parseCsvText(text) {
  const errors = [];
  const rows = [];
  const normalized = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const source = normalized.replace(/\r\n?/g, "\n");
  let row = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let rowLine = 1;
  const pushRow = () => {
    row.push(field);
    field = "";
    const empty = row.every((cell) => cell.trim().length === 0);
    if (!empty) rows.push({ line: rowLine, cells: row });
    row = [];
  };
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (inQuotes) {
      if (char === "\"") {
        if (source[index + 1] === "\"") {
          field += "\"";
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
        if (char === "\n") line += 1;
      }
    } else if (char === "\"" && field.length === 0) {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      pushRow();
      line += 1;
      rowLine = line;
    } else {
      field += char;
    }
  }
  if (inQuotes) {
    errors.push({ code: "malformed-csv", line: rowLine, message: `unterminated quoted field starting at line ${String(rowLine)}` });
  }
  if (field.length > 0 || row.length > 0) pushRow();
  return { rows, errors };
}

function parseIntegerCell(text, label, line, errors) {
  const value = text.trim();
  if (!/^\d+$/.test(value)) {
    errors.push({ code: "invalid-csv-value", line, message: `${label} must be a non-negative integer, got ${JSON.stringify(text)}` });
    return null;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    errors.push({ code: "invalid-csv-value", line, message: `${label} is out of range: ${JSON.stringify(text)}` });
    return null;
  }
  return parsed;
}

function csvSampleEntry(status, valueText, message, environmentId) {
  const base = {};
  if (environmentId.length > 0) base.environmentId = environmentId;
  if (message.length > 0) base.message = message;
  if (status === "ok") {
    const trimmed = valueText.trim();
    if (trimmed.length === 0) {
      return { status: "invalid", ...base, message: message.length > 0 ? message : "ok row requires a finite positive value" };
    }
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) {
      return { status: "invalid", ...base, message: message.length > 0 ? message : `value ${JSON.stringify(trimmed)} is not a finite number` };
    }
    return { status: "ok", value: numeric, ...base };
  }
  if (!SAMPLE_STATUSES.includes(status)) {
    return { status, ...base };
  }
  if (status === "missing" || status === "timeout" || status === "crash" || status === "environment-changed" || status === "invalid") {
    return { status, ...base };
  }
  return { status, ...base };
}

export function parseSampleCsv(text, options = {}) {
  if (typeof text !== "string") {
    return {
      ok: false,
      rowCount: 0,
      workloadId: null,
      errors: [{ code: "invalid-csv", line: null, message: "CSV text must be a string" }],
      workload: { rounds: [], coldStarts: [] },
    };
  }
  if (!isPlainObject(options)) throw new TypeError("CSV options must be an object");
  const expectedWorkloadId = isNonEmptyString(options.workloadId) ? options.workloadId : null;
  const parsed = parseCsvText(text);
  const errors = [...parsed.errors];
  const emptyWorkload = { rounds: [], coldStarts: [] };
  if (parsed.rows.length === 0) {
    errors.push({ code: "empty-csv", line: null, message: "CSV has no header row" });
    return { ok: false, rowCount: 0, workloadId: expectedWorkloadId, errors, workload: emptyWorkload };
  }
  const headerRow = parsed.rows[0];
  const header = headerRow.cells.map((cell) => cell.trim());
  const columnIndex = new Map();
  for (let index = 0; index < header.length; index += 1) {
    const name = header[index];
    if (name.length === 0) {
      errors.push({ code: "invalid-csv-header", line: headerRow.line, message: `empty CSV header at column ${String(index + 1)}` });
      continue;
    }
    if (!CSV_SAMPLE_COLUMNS.includes(name)) {
      errors.push({ code: "unknown-csv-column", line: headerRow.line, message: `unknown CSV column ${JSON.stringify(name)}` });
      continue;
    }
    if (columnIndex.has(name)) {
      errors.push({ code: "duplicate-csv-column", line: headerRow.line, message: `duplicate CSV column ${JSON.stringify(name)}` });
      continue;
    }
    columnIndex.set(name, index);
  }
  for (const required of ["phase", "slot", "status"]) {
    if (!columnIndex.has(required)) {
      errors.push({ code: "missing-csv-column", line: headerRow.line, message: `CSV requires column ${JSON.stringify(required)}` });
    }
  }
  if (errors.length > 0) {
    return { ok: false, rowCount: 0, workloadId: expectedWorkloadId, errors, workload: emptyWorkload };
  }

  let detectedWorkloadId = expectedWorkloadId;
  const roundsByKey = new Map();
  const coldBySlot = new Map();
  const continuousBySlot = new Map();
  const seenSlots = new Set();
  let continuousSeen = false;
  let continuousEvents = null;
  let dataRows = 0;

  const cell = (cells, name) => {
    const index = columnIndex.get(name);
    if (index === undefined) return "";
    return index < cells.length ? cells[index] : "";
  };

  for (let rowIndex = 1; rowIndex < parsed.rows.length; rowIndex += 1) {
    const row = parsed.rows[rowIndex];
    if (row.cells.length !== header.length) {
      errors.push({
        code: "malformed-csv-row",
        line: row.line,
        message: `row has ${String(row.cells.length)} columns, expected ${String(header.length)}`,
      });
      continue;
    }
    dataRows += 1;
    const rowWorkload = cell(row.cells, "workload").trim();
    if (rowWorkload.length > 0) {
      if (detectedWorkloadId === null) {
        detectedWorkloadId = rowWorkload;
      } else if (detectedWorkloadId !== rowWorkload) {
        errors.push({
          code: "workload-mismatch",
          line: row.line,
          workload: rowWorkload,
          expectedWorkload: detectedWorkloadId,
          message: `CSV row workload ${JSON.stringify(rowWorkload)} does not match ${JSON.stringify(detectedWorkloadId)}`,
        });
        continue;
      }
    }
    const phase = cell(row.cells, "phase").trim();
    const slot = parseIntegerCell(cell(row.cells, "slot"), "slot", row.line, errors);
    if (slot === null) continue;
    const status = cell(row.cells, "status").trim();
    if (status.length === 0) {
      errors.push({ code: "invalid-csv-value", line: row.line, message: "status must not be empty" });
      continue;
    }
    const variant = cell(row.cells, "variant").trim();
    if (variant.length > 0 && variant !== "old" && variant !== "new") {
      errors.push({ code: "invalid-csv-value", line: row.line, message: `variant must be old or new, got ${JSON.stringify(variant)}` });
      continue;
    }
    const message = cell(row.cells, "message").trim().length > 0
      ? cell(row.cells, "message").trim()
      : cell(row.cells, "error").trim();
    const environmentId = cell(row.cells, "environmentId").trim();
    const sample = csvSampleEntry(status, cell(row.cells, "value"), message, environmentId);

    if (phase === "warmup" || phase === "scored") {
      const round = parseIntegerCell(cell(row.cells, "round"), "round", row.line, errors);
      if (round === null || round < 1) {
        if (round !== null) errors.push({ code: "invalid-csv-value", line: row.line, message: "round must be >= 1" });
        continue;
      }
      const key = `${String(round)}|${variant}`;
      const slotKey = `run|${key}|${phase}|${String(slot)}`;
      if (seenSlots.has(slotKey)) {
        errors.push({ code: "duplicate-slot", line: row.line, message: `duplicate ${phase} slot ${String(slot)} for round ${String(round)} variant ${variant || "(none)"}` });
        continue;
      }
      seenSlots.add(slotKey);
      let roundEntry = roundsByKey.get(key);
      if (roundEntry === undefined) {
        const label = cell(row.cells, "label").trim() || `round-${String(round)}${variant.length > 0 ? `-${variant}` : ""}`;
        roundEntry = { label, variant: variant.length > 0 ? variant : null, warmup: [], scored: [] };
        roundsByKey.set(key, roundEntry);
      }
      roundEntry[phase][slot] = sample;
    } else if (phase === "cold-start") {
      const slotKey = `cold|${String(slot)}`;
      if (seenSlots.has(slotKey)) {
        errors.push({ code: "duplicate-slot", line: row.line, message: `duplicate cold-start slot ${String(slot)}` });
        continue;
      }
      seenSlots.add(slotKey);
      const entry = { ...sample };
      if (variant.length > 0) entry.variant = variant;
      coldBySlot.set(slot, entry);
    } else if (phase === "continuous") {
      continuousSeen = true;
      const slotKey = `continuous|${String(slot)}`;
      if (seenSlots.has(slotKey)) {
        errors.push({ code: "duplicate-slot", line: row.line, message: `duplicate continuous slot ${String(slot)}` });
        continue;
      }
      seenSlots.add(slotKey);
      const entry = { ...sample };
      if (variant.length > 0) entry.variant = variant;
      continuousBySlot.set(slot, entry);
      const eventsText = cell(row.cells, "events").trim();
      if (eventsText.length > 0) {
        const events = parseIntegerCell(eventsText, "events", row.line, errors);
        if (events !== null) {
          if (continuousEvents === null) continuousEvents = events;
          else if (continuousEvents !== events) {
            errors.push({ code: "invalid-csv-value", line: row.line, message: `conflicting continuous events ${String(events)} != ${String(continuousEvents)}` });
          }
        }
      }
    } else {
      errors.push({ code: "invalid-csv-value", line: row.line, message: `unknown phase ${JSON.stringify(phase)}` });
    }
  }

  const sparseArray = (map) => {
    if (map.size === 0) return [];
    const maxSlot = Math.max(...map.keys());
    const array = new Array(maxSlot + 1);
    for (const [slot, value] of map) array[slot] = value;
    return array;
  };
  const workload = {
    rounds: [...roundsByKey.values()],
    coldStarts: sparseArray(coldBySlot),
  };
  if (continuousSeen || continuousEvents !== null) {
    workload.continuous = {
      events: continuousEvents,
      samples: sparseArray(continuousBySlot),
    };
  }
  if (detectedWorkloadId === null) {
    errors.push({ code: "missing-workload-column", line: headerRow.line, message: "CSV has no workload column and no expected workloadId was provided" });
  }
  return {
    ok: errors.length === 0,
    rowCount: dataRows,
    workloadId: detectedWorkloadId,
    errors,
    workload,
  };
}

/* ------------------------------ file loading ------------------------------ */

function isSafeRelativeFile(file) {
  if (typeof file !== "string" || file.length === 0) return false;
  if (file.includes("\\") || file.includes("\0")) return false;
  if (file.startsWith("/") || /^[A-Za-z]:/.test(file)) return false;
  const parts = file.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function verifyDirectoryHashes(dir) {
  const sumsPath = path.join(dir, "SHA256SUMS");
  if (!fs.existsSync(sumsPath)) {
    return {
      present: false,
      ok: true,
      skipped: true,
      entryCount: 0,
      verified: 0,
      mismatches: [],
      missingFiles: [],
      unlistedFiles: [],
      errors: [],
    };
  }
  const sums = verifySha256Sums(dir);
  return {
    present: true,
    ok: sums.ok,
    skipped: false,
    entryCount: sums.entryCount,
    verified: sums.verified,
    mismatches: sums.mismatches,
    missingFiles: sums.missingFiles,
    unlistedFiles: sums.unlistedFiles,
    errors: sums.errors,
  };
}

function resolveWorkloadSource(entry, dir, workloadId, errors) {
  if (!isPlainObject(entry.source)) {
    errors.push({ code: "invalid-source", workload: workloadId, message: `workload ${workloadId} source must be an object with format and file` });
    return entry;
  }
  const { format, file } = entry.source;
  if (format !== "json" && format !== "csv") {
    errors.push({ code: "invalid-source", workload: workloadId, message: `workload ${workloadId} source.format must be json or csv` });
    return entry;
  }
  if (!isSafeRelativeFile(file)) {
    errors.push({ code: "unsafe-source-path", workload: workloadId, message: `workload ${workloadId} source.file is not a safe relative path: ${JSON.stringify(file)}` });
    return entry;
  }
  const resolvedDir = path.resolve(dir);
  const full = path.resolve(resolvedDir, ...file.split("/"));
  if (full !== resolvedDir && !full.startsWith(`${resolvedDir}${path.sep}`)) {
    errors.push({ code: "unsafe-source-path", workload: workloadId, message: `workload ${workloadId} source.file escapes the sample directory` });
    return entry;
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    errors.push({ code: "source-missing", workload: workloadId, file, message: `workload ${workloadId} source file is missing: ${file}` });
    return entry;
  }
  const text = fs.readFileSync(full, "utf8");
  const sha256 = sha256FileSync(full);
  const overlay = { ...entry };
  delete overlay.source;
  let merged;
  if (format === "csv") {
    const parsed = parseSampleCsv(text, { workloadId });
    for (const error of parsed.errors) {
      errors.push({ ...error, workload: workloadId, file, sourceFormat: "csv" });
    }
    merged = { ...parsed.workload, ...overlay };
  } else {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      errors.push({
        code: "invalid-json",
        workload: workloadId,
        file,
        message: `workload ${workloadId} source file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
      return entry;
    }
    if (!isPlainObject(parsed)) {
      errors.push({ code: "invalid-source", workload: workloadId, file, message: `workload ${workloadId} JSON source must contain an object` });
      return entry;
    }
    merged = { ...parsed, ...overlay };
  }
  merged.source = { format, file, sha256, resolved: true };
  return merged;
}

export function loadRunInput(inputPath, options = {}) {
  if (!isNonEmptyString(inputPath)) throw new TypeError("input path must be a non-empty string");
  const resolved = path.resolve(inputPath);
  const loadErrors = [];
  const parseErrors = [];
  let hashCheck = {
    present: false,
    ok: true,
    skipped: true,
    entryCount: 0,
    verified: 0,
    mismatches: [],
    missingFiles: [],
    unlistedFiles: [],
    errors: [],
  };
  let source = null;
  let raw = null;
  if (!fs.existsSync(resolved)) {
    loadErrors.push({ code: "input-missing", message: `input path does not exist: ${resolved}` });
    return { raw: null, source: { kind: "missing", path: resolved.split(path.sep).join("/") }, hashCheck, loadErrors, parseErrors };
  }
  const stats = fs.statSync(resolved);
  if (stats.isDirectory()) {
    const runPath = path.join(resolved, "run.json");
    hashCheck = verifyDirectoryHashes(resolved);
    if (!fs.existsSync(runPath) || !fs.statSync(runPath).isFile()) {
      loadErrors.push({ code: "run-json-missing", message: `sample directory requires run.json: ${runPath}` });
      return {
        raw: null,
        source: { kind: "directory", path: resolved.split(path.sep).join("/"), runFile: "run.json", runSha256: null },
        hashCheck,
        loadErrors,
        parseErrors,
      };
    }
    const runSha256 = sha256FileSync(runPath);
    source = { kind: "directory", path: resolved.split(path.sep).join("/"), runFile: "run.json", runSha256 };
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(runPath, "utf8"));
    } catch (error) {
      loadErrors.push({
        code: "invalid-json",
        message: `run.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      });
      return { raw: null, source, hashCheck, loadErrors, parseErrors };
    }
    if (!isPlainObject(parsed)) {
      loadErrors.push({ code: "invalid-run-json", message: "run.json must contain a JSON object" });
      return { raw: null, source, hashCheck, loadErrors, parseErrors };
    }
    raw = parsed;
    if (isPlainObject(raw.workloads)) {
      const workloads = {};
      for (const [id, entry] of Object.entries(raw.workloads)) {
        const needsSource = isPlainObject(entry) && entry.source !== undefined &&
          !(isPlainObject(entry.source) && entry.source.resolved === true);
        workloads[id] = needsSource ? resolveWorkloadSource(entry, resolved, id, parseErrors) : entry;
      }
      raw = { ...raw, workloads };
    }
  } else if (stats.isFile()) {
    const extension = path.extname(resolved).toLowerCase();
    if (extension !== ".json") {
      loadErrors.push({
        code: "unsupported-input-format",
        message: extension === ".csv"
          ? "standalone CSV is not self-describing; place it beside run.json and reference it with workloads.<id>.source = {format:\"csv\", file:\"...\"}"
          : `unsupported input file extension ${JSON.stringify(extension)}; expected a sample directory or .json bundle`,
      });
      return { raw: null, source: { kind: "file", path: resolved.split(path.sep).join("/"), sha256: sha256FileSync(resolved) }, hashCheck, loadErrors, parseErrors };
    }
    const sha256 = sha256FileSync(resolved);
    source = { kind: "json", path: resolved.split(path.sep).join("/"), sha256 };
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    } catch (error) {
      loadErrors.push({
        code: "invalid-json",
        message: `input JSON is not valid: ${error instanceof Error ? error.message : String(error)}`,
      });
      return { raw: null, source, hashCheck, loadErrors, parseErrors };
    }
    if (!isPlainObject(parsed)) {
      loadErrors.push({ code: "invalid-run-json", message: "input JSON must contain a run bundle object" });
      return { raw: null, source, hashCheck, loadErrors, parseErrors };
    }
    raw = parsed;
    const sourceErrors = [];
    if (isPlainObject(raw.workloads)) {
      const workloads = {};
      for (const [id, entry] of Object.entries(raw.workloads)) {
        const needsSource = isPlainObject(entry) && entry.source !== undefined &&
          !(isPlainObject(entry.source) && entry.source.resolved === true);
        workloads[id] = needsSource ? resolveWorkloadSource(entry, path.dirname(resolved), id, sourceErrors) : entry;
      }
      raw = { ...raw, workloads };
    }
    parseErrors.push(...sourceErrors);
  } else {
    loadErrors.push({ code: "unsupported-input-type", message: `input path is neither a file nor a directory: ${resolved}` });
    return { raw: null, source: { kind: "other", path: resolved.split(path.sep).join("/") }, hashCheck, loadErrors, parseErrors };
  }
  return { raw, source, hashCheck, loadErrors, parseErrors };
}

export function collectRunInput(inputPath, options = {}) {
  const loaded = loadRunInput(inputPath, options);
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const raw = loaded.raw;
  const collectErrors = [...loaded.loadErrors, ...loaded.parseErrors];
  if (raw !== null && raw.schema !== I1_RUNNER_SAMPLES_SCHEMA) {
    collectErrors.push({
      code: "schema-mismatch",
      message: `run schema must be ${I1_RUNNER_SAMPLES_SCHEMA}, got ${JSON.stringify(raw.schema ?? null)}`,
    });
  }
  const base = isPlainObject(raw) ? raw : {};
  const result = {
    ...base,
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    generatedAt,
    source: loaded.source,
    hashCheck: loaded.hashCheck,
    loadErrors: loaded.loadErrors,
    parseErrors: loaded.parseErrors,
    environment: base.environment ?? null,
    environmentAfter: base.environmentAfter ?? null,
    build: base.build ?? null,
    plan: base.plan ?? null,
    gates: base.gates ?? null,
    environmentFingerprintSha256: base.environmentFingerprintSha256 ?? null,
    buildFingerprintSha256: base.buildFingerprintSha256 ?? null,
    workloads: isPlainObject(base.workloads) ? base.workloads : {},
    failures: Array.isArray(base.failures) ? base.failures : [],
  };
  result.ok = raw !== null && collectErrors.length === 0 && loaded.hashCheck.ok !== false;
  if (collectErrors.length > 0) result.errors = collectErrors;
  return result;
}

/* --------------------------- command adapters --------------------------- */

export class I1AdapterTimeoutError extends Error {
  constructor(message = "adapter timed out") {
    super(message);
    this.name = "I1AdapterTimeoutError";
  }
}

function adapterResult(result, environmentId) {
  if (typeof result === "number") {
    if (!Number.isFinite(result)) {
      return { status: "invalid", message: "adapter returned a non-finite duration", environmentId };
    }
    return { status: "ok", value: result, environmentId };
  }
  if (!isPlainObject(result)) {
    return { status: "invalid", message: `adapter returned ${result === null ? "null" : typeof result}, expected number or status object`, environmentId };
  }
  const status = typeof result.status === "string" ? result.status : null;
  if (status === null) {
    if (typeof result.value === "number") {
      return { status: "ok", value: result.value, ...(isNonEmptyString(result.message) ? { message: result.message } : {}), environmentId };
    }
    return { status: "invalid", message: "adapter result object must declare status or a numeric value", environmentId };
  }
  const copy = { status };
  if (result.value !== undefined) copy.value = result.value;
  if (typeof result.message === "string" && result.message.length > 0) copy.message = result.message;
  if (typeof result.error === "string" && result.error.length > 0) copy.error = result.error;
  if (typeof result.environmentId === "string" && result.environmentId.length > 0) copy.environmentId = result.environmentId;
  else copy.environmentId = environmentId;
  for (const key of ["exitCode", "signal", "wallMs", "events"]) {
    if (result[key] !== undefined) copy[key] = result[key];
  }
  return copy;
}

function callAdapter(adapter, context, environmentId) {
  let fn;
  if (typeof adapter === "function") fn = adapter;
  else if (isPlainObject(adapter) && typeof adapter.probe === "function") fn = adapter.probe;
  else return { status: "invalid", message: "adapter must be a function or an object with probe(context)", environmentId };
  let result;
  try {
    result = fn(context);
  } catch (error) {
    if (error instanceof I1AdapterTimeoutError || (error !== null && typeof error === "object" && (error.name === "AdapterTimeoutError" || error.code === "ETIMEDOUT"))) {
      return { status: "timeout", message: error instanceof Error ? error.message : String(error), environmentId };
    }
    return { status: "crash", message: `adapter threw: ${error instanceof Error ? error.message : String(error)}`, environmentId };
  }
  if (result !== null && typeof result === "object" && typeof result.then === "function") {
    return { status: "invalid", message: "adapter returned a Promise; command adapters must be synchronous", environmentId };
  }
  return adapterResult(result, environmentId);
}

export function createCommandAdapter(spec) {
  if (!isPlainObject(spec)) throw new TypeError("command adapter spec must be an object");
  if (!isNonEmptyString(spec.command)) throw new TypeError("command adapter spec.command must be a non-empty string");
  const timeoutMs = spec.timeoutMs ?? 30000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError("command adapter spec.timeoutMs must be an integer >= 1");
  const maxBuffer = spec.maxBuffer ?? 8 * 1024 * 1024;
  if (!Number.isSafeInteger(maxBuffer) || maxBuffer < 1) throw new RangeError("command adapter spec.maxBuffer must be an integer >= 1");
  const parseStdout = spec.parseStdout === true;
  const valueField = spec.valueField ?? "value";
  if (!isNonEmptyString(valueField)) throw new TypeError("command adapter spec.valueField must be a non-empty string");
  const baseArgs = spec.args ?? [];
  if (!Array.isArray(baseArgs) && typeof spec.args !== "function") {
    throw new TypeError("command adapter spec.args must be an array of strings or a function(context) => string[]");
  }
  if (Array.isArray(baseArgs) && !baseArgs.every((item) => typeof item === "string")) {
    throw new TypeError("command adapter spec.args entries must be strings");
  }
  if (spec.env !== undefined && !isPlainObject(spec.env)) throw new TypeError("command adapter spec.env must be an object");
  if (spec.cwd !== undefined && !isNonEmptyString(spec.cwd)) throw new TypeError("command adapter spec.cwd must be a non-empty string");

  return function runCommandAdapter(context = {}) {
    let args;
    if (typeof spec.args === "function") {
      const produced = spec.args(context);
      if (!Array.isArray(produced) || !produced.every((item) => typeof item === "string")) {
        return { status: "invalid", message: "command adapter args function must return an array of strings" };
      }
      args = produced;
    } else {
      args = [...baseArgs];
    }
    const started = process.hrtime.bigint();
    const env = spec.env === undefined ? process.env : { ...process.env, ...spec.env };
    const result = spawnSync(spec.command, args, {
      cwd: spec.cwd,
      env,
      timeout: timeoutMs,
      encoding: "utf8",
      windowsHide: true,
      shell: false,
      maxBuffer,
    });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    if (result.error !== undefined && result.error !== null) {
      const code = typeof result.error.code === "string" ? result.error.code : "";
      const message = result.error.message ?? String(result.error);
      if (code === "ETIMEDOUT" || /ETIMEDOUT|timed out/i.test(message)) {
        return {
          status: "timeout",
          message: `command timed out after ${String(timeoutMs)} ms`,
          exitCode: result.status ?? null,
          signal: result.signal ?? null,
          wallMs: elapsedMs,
        };
      }
      return {
        status: "crash",
        message: `command failed to spawn/execute: ${message}`,
        exitCode: result.status ?? null,
        signal: result.signal ?? null,
        wallMs: elapsedMs,
      };
    }
    if (result.signal !== null && result.signal !== undefined) {
      const timedOut = elapsedMs >= timeoutMs - 25 && result.signal === "SIGTERM";
      return {
        status: timedOut ? "timeout" : "crash",
        message: timedOut
          ? `command timed out after ${String(timeoutMs)} ms`
          : `command terminated by signal ${result.signal}`,
        exitCode: result.status ?? null,
        signal: result.signal,
        wallMs: elapsedMs,
      };
    }
    if (result.status !== 0) {
      const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
      return {
        status: "crash",
        message: `command exited with code ${String(result.status)}${stderr.length > 0 ? `: ${stderr.slice(0, 500)}` : ""}`,
        exitCode: result.status,
        signal: null,
        wallMs: elapsedMs,
      };
    }
    if (parseStdout) {
      const stdout = typeof result.stdout === "string" ? result.stdout.trim() : "";
      let parsed;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        return { status: "invalid", message: "command stdout is not valid JSON", exitCode: 0, signal: null, wallMs: elapsedMs };
      }
      const value = isPlainObject(parsed) ? parsed[valueField] : undefined;
      if (!isFinitePositive(value)) {
        return {
          status: "invalid",
          message: `command stdout JSON field ${JSON.stringify(valueField)} must be a finite number > 0`,
          exitCode: 0,
          signal: null,
          wallMs: elapsedMs,
        };
      }
      return { status: "ok", value, exitCode: 0, signal: null, wallMs: elapsedMs };
    }
    if (!isFinitePositive(elapsedMs)) {
      return { status: "invalid", message: "command wall duration was not a finite number > 0", exitCode: 0, signal: null, wallMs: elapsedMs };
    }
    return { status: "ok", value: elapsedMs, exitCode: 0, signal: null, wallMs: elapsedMs };
  };
}

/**
 * Run a plan with real command/adapter probes and produce a sample run bundle.
 * Every scheduled slot is executed; exceptions/timeouts/crashes are classified
 * into sample status objects instead of aborting or inventing a value.
 *
 * `adapters` maps workload id -> function(context) or { probe(context), events?(context) }.
 * Context: { workload, phase, variant, round, label, slot, mode }.
 */
export function collectWithCommandAdapters(options = {}) {
  if (!isPlainObject(options)) throw new TypeError("adapter collection options must be an object");
  const plan = options.plan;
  if (!isPlainObject(plan) || plan.schema !== I1_RUNNER_PLAN_SCHEMA) {
    throw new TypeError(`adapter collection requires a plan produced by buildSamplePlan (${I1_RUNNER_PLAN_SCHEMA})`);
  }
  const environment = options.environment;
  const build = options.build;
  if (!isPlainObject(environment) || Object.keys(environment).length === 0) throw new TypeError("adapter collection requires a non-empty environment object");
  if (!isPlainObject(build) || !isNonEmptyString(build.id)) throw new TypeError("adapter collection requires a build object with non-empty id");
  const environmentId = environmentFingerprint(environment);
  const adapters = isPlainObject(options.adapters) ? options.adapters : {};
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const workloads = {};
  for (const planWorkload of plan.workloads) {
    const id = planWorkload.id;
    const workload = getWorkloadById(id);
    if (workload === undefined) throw new RangeError(`plan references unknown workload ${JSON.stringify(id)}`);
    const adapter = adapters[id];
    if (adapter === undefined) continue;
    const entry = {
      benchmark: { id, kind: workload.kind, unit: workload.sampleUnit },
    };
    if (workload.kind === "cold") {
      const coldStarts = [];
      let slot = 0;
      for (const run of planWorkload.collection.runs) {
        const context = {
          workload: id,
          mode: "cold",
          phase: "cold-start",
          variant: run.variant,
          round: run.round,
          label: run.label,
          slot,
        };
        const result = callAdapter(adapter, context, environmentId);
        coldStarts.push({ ...result, variant: run.variant });
        slot += 1;
      }
      entry.coldStarts = coldStarts;
    } else {
      const rounds = [];
      for (const run of planWorkload.collection.runs) {
        const warmup = [];
        for (let slotIndex = 0; slotIndex < planWorkload.collection.warmupPerRound; slotIndex += 1) {
          warmup.push(callAdapter(adapter, {
            workload: id,
            mode: "sample",
            phase: "warmup",
            variant: run.variant,
            round: run.round,
            label: run.label,
            slot: slotIndex,
          }, environmentId));
        }
        const scored = [];
        for (let slotIndex = 0; slotIndex < planWorkload.collection.scoredPerRound; slotIndex += 1) {
          scored.push(callAdapter(adapter, {
            workload: id,
            mode: "sample",
            phase: "scored",
            variant: run.variant,
            round: run.round,
            label: run.label,
            slot: slotIndex,
          }, environmentId));
        }
        rounds.push({ label: run.label, variant: run.variant, warmup, scored });
      }
      entry.rounds = rounds;
      if (workload.kind === "continuous") {
        // Continuous workloads require an explicit events collector so a probe
        // wall-clock value can never be mistaken for an event count.
        const eventsFn = isPlainObject(adapter) && typeof adapter.events === "function" ? adapter.events : null;
        if (eventsFn === null) {
          entry.continuous = { events: null, samples: [] };
          entry.failures = [{
            kind: "invalid-continuous-events",
            status: "invalid",
            scope: "continuous",
            message: "continuous workload adapter must be an object with an events(context) method",
          }];
        } else {
          let eventsResult;
          try {
            eventsResult = eventsFn({
              workload: id,
              mode: "events",
              phase: "continuous-events",
              expectedEvents: planWorkload.collection.continuousEvents,
              environmentId,
            });
          } catch (error) {
            eventsResult = error instanceof I1AdapterTimeoutError
              ? { status: "timeout", message: error.message }
              : { status: "crash", message: `events adapter threw: ${error instanceof Error ? error.message : String(error)}` };
          }
          if (typeof eventsResult === "number") {
            entry.continuous = { events: eventsResult, samples: [] };
          } else if (isPlainObject(eventsResult) && Number.isSafeInteger(eventsResult.events) && eventsResult.events >= 0) {
            entry.continuous = { events: eventsResult.events, samples: Array.isArray(eventsResult.samples) ? eventsResult.samples : [] };
          } else {
            entry.continuous = { events: null, samples: [] };
            entry.failures = [{ kind: "invalid-continuous-events", status: "invalid", scope: "continuous", message: "continuous events adapter must return a non-negative integer or {events, samples}" }];
          }
        }
      }
    }
    workloads[id] = entry;
  }
  return {
    schema: I1_RUNNER_SAMPLES_SCHEMA,
    generatedAt,
    environment,
    build,
    plan,
    gates: plan.gates,
    workloads,
  };
}

/* ---------------------------- verification/report ---------------------------- */

function statusForFailureCode(code) {
  if (code === "timeout" || code === "crash" || code === "missing" || code === "environment-changed") return code;
  if (code === "invalid" || String(code).startsWith("invalid-")) return "invalid";
  return null;
}

function reportFailureFromLib(failure) {
  return {
    code: failure.kind,
    kind: failure.kind,
    status: failure.status ?? null,
    scope: failure.scope ?? null,
    phase: failure.phase ?? null,
    round: failure.round ?? null,
    variant: failure.variant ?? null,
    sampleIndex: failure.sampleIndex ?? null,
    slot: failure.slot ?? null,
    message: failure.message ?? null,
  };
}

function reportFailureFromAdapter(failure) {
  return {
    code: failure.kind,
    kind: failure.kind,
    status: failure.status ?? null,
    scope: failure.scope ?? "external",
    phase: failure.phase ?? null,
    round: failure.round ?? null,
    variant: failure.variant ?? null,
    sampleIndex: failure.sampleIndex ?? null,
    slot: failure.slot ?? null,
    message: failure.message ?? null,
  };
}

function blankWorkloadFlags(overrides = {}) {
  return {
    missing: false,
    timeout: false,
    crash: false,
    environmentChanged: false,
    invalidSamples: false,
    gatesOk: false,
    planOk: false,
    mappingMismatch: false,
    hashOk: overrides.hashOk ?? true,
    ...overrides,
  };
}

function metadataOf(workload) {
  if (workload === undefined) {
    return {
      collectionMode: null,
      category: null,
      title: null,
      kind: null,
      metric: null,
      unit: null,
      sampleUnit: null,
      thresholds: null,
      evidenceRequirements: null,
      executionPolicy: null,
    };
  }
  return {
    collectionMode: workload.collectionMode,
    category: workload.category,
    title: workload.title,
    kind: workload.kind,
    metric: workload.metric,
    unit: workload.unit,
    sampleUnit: workload.sampleUnit,
    thresholds: workload.thresholds,
    evidenceRequirements: workload.evidenceRequirements,
    executionPolicy: workload.executionPolicy,
  };
}

function matchesPlanOrder(expectedEntries, actualEntries, extractVariant) {
  const expected = expectedEntries.map((entry) => entry.variant);
  const actual = actualEntries.map(extractVariant);
  if (expected.length !== actual.length) return { ok: false, expected, actual };
  for (let index = 0; index < expected.length; index += 1) {
    if (expected[index] !== actual[index]) return { ok: false, expected, actual };
  }
  return { ok: true, expected, actual };
}

function validateCorrectness(correctness, workloadFailures) {
  if (correctness === undefined || correctness === null) return;
  const push = (kind, message) => workloadFailures.push({ kind, status: "invalid", scope: "correctness", message });
  if (!isPlainObject(correctness)) {
    push("invalid-correctness", "correctness must be an object");
    return;
  }
  if (correctness.ok === false) push("correctness-failed", "correctness.ok is false");
  if (correctness.mismatch === true) push("correctness-failed", "correctness.mismatch is true");
  if (correctness.exitCode !== undefined && correctness.exitCode !== 0) {
    push("correctness-failed", `correctness.exitCode ${String(correctness.exitCode)} != 0`);
  }
  if (correctness.writePersistence === false) push("correctness-failed", "writePersistence is false");
  if (correctness.eventCompleteness === false) push("correctness-failed", "eventCompleteness is false");
  if (correctness.resultSha256 !== undefined && !isSha256(correctness.resultSha256)) {
    push("invalid-correctness", "correctness.resultSha256 must be a lowercase 64-hex SHA-256");
  }
  if (correctness.droppedFrameRate !== undefined) {
    if (typeof correctness.droppedFrameRate !== "number" || !Number.isFinite(correctness.droppedFrameRate) || correctness.droppedFrameRate < 0) {
      push("invalid-correctness", "correctness.droppedFrameRate must be a non-negative finite number");
    }
  }
  if (correctness.variants !== undefined) {
    if (!isPlainObject(correctness.variants)) {
      push("invalid-correctness", "correctness.variants must be an object");
    } else {
      const hashes = {};
      for (const variant of ["old", "new"]) {
        const value = correctness.variants[variant];
        if (value === undefined) continue;
        if (!isPlainObject(value)) {
          push("invalid-correctness", `correctness.variants.${variant} must be an object`);
          continue;
        }
        if (value.ok === false) push("correctness-failed", `correctness.variants.${variant}.ok is false`);
        if (value.exitCode !== undefined && value.exitCode !== 0) {
          push("correctness-failed", `correctness.variants.${variant}.exitCode ${String(value.exitCode)} != 0`);
        }
        if (value.resultSha256 !== undefined) {
          if (!isSha256(value.resultSha256)) {
            push("invalid-correctness", `correctness.variants.${variant}.resultSha256 must be a lowercase 64-hex SHA-256`);
          } else {
            hashes[variant] = value.resultSha256;
          }
        }
      }
      if (hashes.old !== undefined && hashes.new !== undefined && hashes.old !== hashes.new) {
        push("correctness-mismatch", `old/new resultSha256 differ: ${hashes.old} != ${hashes.new}`);
      }
    }
  }
}

export function evaluateRunInput(rawInput, options = {}) {
  if (!isPlainObject(options)) throw new TypeError("evaluation options must be an object");
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  if (!isNonEmptyString(generatedAt)) throw new TypeError("generatedAt must be a non-empty string");

  const runFailures = [];
  const warnings = [];
  const globalFailures = [];
  const raw = isPlainObject(rawInput) ? rawInput : {};

  const addRunFailure = (code, message, extra = {}, invalidatesWorkloads = true) => {
    const scope = extra.scope ?? "run";
    const failure = { code, message, scope, ...extra };
    runFailures.push(failure);
    if (invalidatesWorkloads) {
      globalFailures.push({
        kind: code,
        status: statusForFailureCode(code),
        scope,
        message,
      });
    }
    return failure;
  };

  if (!isPlainObject(rawInput)) addRunFailure("invalid-input", "run input must be a JSON object", { scope: "input" });

  const loadErrors = options.loadErrors ?? (Array.isArray(raw.loadErrors) ? raw.loadErrors : []);
  const parseErrors = options.parseErrors ?? (Array.isArray(raw.parseErrors) ? raw.parseErrors : []);
  for (const error of loadErrors) {
    addRunFailure(
      typeof error.code === "string" ? error.code : "load-error",
      typeof error.message === "string" ? error.message : "load error",
      { scope: "input" },
    );
  }
  for (const error of parseErrors) {
    addRunFailure(
      typeof error.code === "string" ? error.code : "parse-error",
      typeof error.message === "string" ? error.message : "parse error",
      {
        scope: "input",
        ...(typeof error.workload === "string" ? { workload: error.workload } : {}),
        ...(error.line !== undefined ? { line: error.line } : {}),
        ...(error.file !== undefined ? { file: error.file } : {}),
      },
    );
  }

  if (raw.schema !== I1_RUNNER_SAMPLES_SCHEMA) {
    addRunFailure(
      "schema-mismatch",
      `run schema must be ${I1_RUNNER_SAMPLES_SCHEMA}, got ${JSON.stringify(raw.schema ?? null)}`,
      { scope: "input" },
    );
  }

  /* gates */
  const gateErrors = [];
  const planGatesInput = isPlainObject(raw.plan) &&
    raw.plan.schema === I1_RUNNER_PLAN_SCHEMA &&
    raw.plan.gates !== undefined &&
    raw.plan.gates !== null
    ? raw.plan.gates
    : null;
  const runGatesInput = raw.gates;
  const optionGatesInput = options.gates;
  let gateOverrides = {};
  let gatesInfo;
  if (planGatesInput !== null && !isPlainObject(planGatesInput)) {
    gateErrors.push({ code: "invalid-gates", message: "plan.gates must be an object" });
  }
  if (runGatesInput !== undefined && runGatesInput !== null && !isPlainObject(runGatesInput)) {
    gateErrors.push({ code: "invalid-gates", message: "run.gates must be an object" });
  }
  if (optionGatesInput !== undefined && optionGatesInput !== null && !isPlainObject(optionGatesInput)) {
    gateErrors.push({ code: "invalid-gates", message: "gate overrides must be an object" });
  }
  if (gateErrors.length === 0) {
    const combinedOverrides = {
      ...(isPlainObject(planGatesInput) ? planGatesInput : {}),
      ...(isPlainObject(runGatesInput) ? runGatesInput : {}),
      ...(isPlainObject(optionGatesInput) ? optionGatesInput : {}),
    };
    try {
      const gates = mergeGates(combinedOverrides);
      gateOverrides = combinedOverrides;
      gatesInfo = { ok: true, overrides: combinedOverrides, gates, errors: [] };
    } catch (error) {
      gateErrors.push({ code: "invalid-gates", message: error instanceof Error ? error.message : String(error) });
    }
  }
  if (gateErrors.length > 0) {
    gatesInfo = { ok: false, overrides: {}, gates: { ...DEFAULT_GATES }, errors: gateErrors };
    for (const error of gateErrors) addRunFailure("invalid-gates", error.message, { scope: "gates" });
  }

  /* environment / build */
  const environmentInput = raw.environment;
  let environmentValid = false;
  let envFp = null;
  if (!isPlainObject(environmentInput) || Object.keys(environmentInput).length === 0) {
    addRunFailure("missing-environment", "run input requires a non-empty environment object", { scope: "environment" });
  } else {
    try {
      envFp = environmentFingerprint(environmentInput);
      environmentValid = true;
    } catch (error) {
      addRunFailure("invalid-environment", error instanceof Error ? error.message : String(error), { scope: "environment" });
    }
  }
  const buildInput = raw.build;
  let buildValid = false;
  let buildFp = null;
  if (!isPlainObject(buildInput) || !isNonEmptyString(buildInput.id)) {
    addRunFailure("missing-build", "run input requires a build object with a non-empty id", { scope: "build" });
  } else {
    try {
      buildFp = environmentFingerprint({ ...buildInput });
      buildValid = true;
    } catch (error) {
      addRunFailure("invalid-build", error instanceof Error ? error.message : String(error), { scope: "build" });
    }
  }

  let environmentAfterInfo = { present: false, fingerprintSha256: null, matches: true };
  if (raw.environmentAfter !== undefined && raw.environmentAfter !== null) {
    if (!isPlainObject(raw.environmentAfter) || Object.keys(raw.environmentAfter).length === 0) {
      environmentAfterInfo = { present: true, fingerprintSha256: null, matches: false };
      addRunFailure("invalid-environment-after", "environmentAfter must be a non-empty object", { scope: "environment" }, false);
    } else {
      try {
        const afterFp = environmentFingerprint(raw.environmentAfter);
        const matches = envFp !== null && afterFp === envFp;
        environmentAfterInfo = { present: true, fingerprintSha256: afterFp, matches };
        if (!matches) {
          addRunFailure(
            "environment-changed",
            `environment changed between measurements (${String(envFp)} -> ${afterFp})`,
            { scope: "environment", beforeFingerprintSha256: envFp, afterFingerprintSha256: afterFp },
            false,
          );
        }
      } catch (error) {
        environmentAfterInfo = { present: true, fingerprintSha256: null, matches: false };
        addRunFailure("invalid-environment-after", error instanceof Error ? error.message : String(error), { scope: "environment" }, false);
      }
    }
  }

  /* hashes */
  const hashCheckInput = options.hashCheck ?? (isPlainObject(raw.hashCheck) ? raw.hashCheck : null);
  const requireHashes = options.requireHashes === true;
  const hashErrors = [];
  const addHashError = (code, message, extra = {}) => {
    const failure = { code, message, scope: "hash", ...extra };
    hashErrors.push(failure);
    addRunFailure(code, message, { scope: "hash", ...extra });
  };
  let declaredEnvFp = null;
  let envFpMatches = null;
  if (raw.environmentFingerprintSha256 !== undefined && raw.environmentFingerprintSha256 !== null) {
    if (!isSha256(raw.environmentFingerprintSha256)) {
      addHashError("invalid-hash", "environmentFingerprintSha256 must be a lowercase 64-hex SHA-256");
    } else {
      declaredEnvFp = raw.environmentFingerprintSha256;
      if (envFp !== null) {
        envFpMatches = declaredEnvFp === envFp;
        if (!envFpMatches) {
          addHashError(
            "hash-mismatch",
            `environment fingerprint mismatch: declared ${declaredEnvFp}, computed ${envFp}`,
            { target: "environment", expected: declaredEnvFp, actual: envFp },
          );
        }
      }
    }
  }
  let declaredBuildFp = null;
  let buildFpMatches = null;
  if (raw.buildFingerprintSha256 !== undefined && raw.buildFingerprintSha256 !== null) {
    if (!isSha256(raw.buildFingerprintSha256)) {
      addHashError("invalid-hash", "buildFingerprintSha256 must be a lowercase 64-hex SHA-256");
    } else {
      declaredBuildFp = raw.buildFingerprintSha256;
      if (buildFp !== null) {
        buildFpMatches = declaredBuildFp === buildFp;
        if (!buildFpMatches) {
          addHashError(
            "hash-mismatch",
            `build fingerprint mismatch: declared ${declaredBuildFp}, computed ${buildFp}`,
            { target: "build", expected: declaredBuildFp, actual: buildFp },
          );
        }
      }
    }
  }
  if (hashCheckInput !== null) {
    const present = hashCheckInput.present === true;
    const checksErrors = Array.isArray(hashCheckInput.errors) ? hashCheckInput.errors : [];
    if (present) {
      for (const error of checksErrors) {
        const rawCode = typeof error.code === "string" ? error.code : "hash-error";
        const code = rawCode === "checksum-mismatch" ? "hash-mismatch" : rawCode === "missing-file" ? "hash-missing-file" : "hash-error";
        addHashError(code, typeof error.message === "string" ? error.message : `hash verification error ${rawCode}`, {
          hashError: rawCode,
          file: error.file ?? null,
          line: error.line ?? null,
          expected: error.expected ?? null,
          actual: error.actual ?? null,
        });
      }
      if (hashCheckInput.ok === false && checksErrors.length === 0) {
        addHashError("hash-mismatch", "SHA256SUMS verification failed");
      }
      if (Array.isArray(hashCheckInput.unlistedFiles)) {
        for (const file of hashCheckInput.unlistedFiles) {
          warnings.push({ code: "unlisted-file", file, message: `file ${String(file)} is not listed in SHA256SUMS` });
        }
      }
    } else if (requireHashes) {
      addHashError("missing-sha256sums", "SHA256SUMS is required but not present");
    }
  } else if (requireHashes) {
    addHashError("missing-sha256sums", "SHA256SUMS is required but no hash verification result is available");
  }
  const hashes = {
    ok: hashErrors.length === 0,
    present: hashCheckInput !== null && hashCheckInput.present === true,
    required: requireHashes,
    checks: hashCheckInput === null
      ? null
      : {
        present: hashCheckInput.present === true,
        skipped: hashCheckInput.skipped === true,
        entryCount: hashCheckInput.entryCount ?? 0,
        verified: hashCheckInput.verified ?? 0,
        mismatches: Array.isArray(hashCheckInput.mismatches) ? hashCheckInput.mismatches : [],
        missingFiles: Array.isArray(hashCheckInput.missingFiles) ? hashCheckInput.missingFiles : [],
        unlistedFiles: Array.isArray(hashCheckInput.unlistedFiles) ? hashCheckInput.unlistedFiles : [],
      },
    declaredEnvironmentFingerprintSha256: declaredEnvFp,
    environmentFingerprintSha256: envFp,
    environmentFingerprintMatches: envFpMatches,
    declaredBuildFingerprintSha256: declaredBuildFp,
    buildFingerprintSha256: buildFp,
    buildFingerprintMatches: buildFpMatches,
    errors: hashErrors,
  };

  /* plan */
  const planInfo = {
    present: false,
    schema: null,
    ok: true,
    errors: [],
    selection: null,
    selectionMatches: true,
    validation: null,
    coldAlternation: null,
  };
  let libPlan = null;
  let planSelection = null;
  const addPlanError = (code, message) => {
    planInfo.errors.push({ code, message });
    planInfo.ok = false;
    addRunFailure(code, message, { scope: "plan" });
  };
  if (raw.plan !== undefined && raw.plan !== null) {
    planInfo.present = true;
    const plan = raw.plan;
    if (!isPlainObject(plan)) {
      addPlanError("invalid-plan", "plan must be an object");
    } else {
      planInfo.schema = typeof plan.schema === "string" ? plan.schema : null;
      if (plan.schema === I1_RUNNER_PLAN_SCHEMA) {
        if (Array.isArray(plan.selection) && plan.selection.every((id) => typeof id === "string" && id.length > 0)) {
          planSelection = [...plan.selection];
        } else if (Array.isArray(plan.workloads) && plan.workloads.length > 0 && plan.workloads.every((item) => isPlainObject(item) && typeof item.id === "string")) {
          planSelection = plan.workloads.map((item) => item.id);
        } else {
          addPlanError("invalid-plan", "runner plan must carry a non-empty selection/workloads list");
        }
        libPlan = isPlainObject(plan.alternation) ? plan.alternation : null;
        if (libPlan === null) addPlanError("invalid-plan", "runner plan must carry alternation entries");
        if (isPlainObject(plan.coldAlternation)) {
          planInfo.coldAlternation = plan.coldAlternation;
          const coldValidation = validateAlternationPlan(plan.coldAlternation);
          if (!coldValidation.ok) {
            for (const error of coldValidation.errors) {
              addPlanError("invalid-plan", `coldAlternation ${error.code}: ${error.message}`);
            }
          }
        }
      } else if (plan.schema === I1_ALTERNATION_SCHEMA) {
        libPlan = plan;
      } else {
        addPlanError(
          "plan-schema-mismatch",
          `plan schema must be ${I1_RUNNER_PLAN_SCHEMA} or ${I1_ALTERNATION_SCHEMA}`,
        );
      }
    }
    if (libPlan !== null) {
      const validation = validateAlternationPlan(libPlan, {
        minRounds: Math.max(1, gatesInfo.gates.hotRoundsMin),
      });
      planInfo.validation = validation;
      if (!validation.ok) {
        for (const error of validation.errors) {
          addPlanError("invalid-plan", `alternation ${error.code}: ${error.message}`);
        }
      }
    }
    if (Array.isArray(planSelection)) {
      if (new Set(planSelection).size !== planSelection.length) {
        addPlanError("invalid-plan", "runner plan selection contains duplicate workload IDs");
        planSelection = [...new Set(planSelection)];
      }
      planInfo.selection = [...planSelection];
    }
  }

  /* declared run failures */
  const rawFailures = [];
  if (raw.failures !== undefined && raw.failures !== null) {
    if (!Array.isArray(raw.failures)) {
      addRunFailure("invalid-failures", "run.failures must be an array", { scope: "input" });
    } else {
      for (const failure of raw.failures) {
        if (isPlainObject(failure) && isNonEmptyString(failure.kind)) rawFailures.push(failure);
        else addRunFailure("invalid-failures", "each run.failures entry requires a non-empty kind", { scope: "input" });
      }
    }
  }

  /* workloads */
  if (!isPlainObject(raw.workloads)) {
    addRunFailure("missing-workloads", "run input requires a workloads object", { scope: "input" });
  }
  const workloadsRaw = isPlainObject(raw.workloads) ? raw.workloads : {};
  const rawIds = Object.keys(workloadsRaw);
  const orderedIds = [];
  if (Array.isArray(planSelection)) {
    for (const id of planSelection) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }
    for (const id of rawIds) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }
  } else {
    orderedIds.push(...rawIds);
  }
  if (orderedIds.length === 0) {
    addRunFailure("no-workloads", "run input contains no workloads to verify", { scope: "input" });
  }

  const workloadEntries = [];
  const plannedSet = Array.isArray(planSelection) ? new Set(planSelection) : null;
  if (plannedSet !== null) {
    for (const id of planSelection) {
      if (!Object.prototype.hasOwnProperty.call(workloadsRaw, id)) {
        planInfo.selectionMatches = false;
        const known = getWorkloadById(id);
        const failureCode = known === undefined ? "unknown-workload" : "missing-workload";
        const failure = {
          code: failureCode,
          kind: failureCode,
          status: known === undefined ? "invalid" : "missing",
          scope: "workload",
          workload: id,
          message: known === undefined
            ? `planned workload ${id} is unknown and missing from samples`
            : `planned workload ${id} is missing from samples`,
        };
        workloadEntries.push({
          id,
          known: known !== undefined,
          present: false,
          ...metadataOf(known),
          status: known === undefined ? "unknown" : "missing",
          ok: false,
          benchmarkReport: null,
          variantSummary: null,
          speedup: null,
          speedupUnavailableReason: failureCode,
          throughput: null,
          correctness: null,
          source: null,
          failures: [failure],
          flags: blankWorkloadFlags({
            missing: known !== undefined,
            mappingMismatch: known === undefined,
            hashOk: hashes.ok,
          }),
        });
      }
    }
  }

  for (const id of orderedIds) {
    const present = Object.prototype.hasOwnProperty.call(workloadsRaw, id);
    const workload = getWorkloadById(id);
    if (workload === undefined) {
      if (present && plannedSet !== null && !plannedSet.has(id)) planInfo.selectionMatches = false;
      const failure = {
        code: "unknown-workload",
        kind: "unknown-workload",
        status: "invalid",
        scope: "workload",
        workload: id,
        message: `unknown workload id ${JSON.stringify(id)}`,
      };
      workloadEntries.push({
        id,
        known: false,
        present,
        ...metadataOf(undefined),
        status: present ? "unknown" : "missing",
        ok: false,
        benchmarkReport: null,
        variantSummary: null,
        speedup: null,
        speedupUnavailableReason: "unknown-workload",
        throughput: null,
        correctness: null,
        source: null,
        failures: [failure],
        flags: blankWorkloadFlags({
          mappingMismatch: true,
          missing: !present,
          hashOk: hashes.ok,
        }),
      });
      continue;
    }
    if (!present) {
      // Already recorded by the plan-selection pass when planned; unreachable otherwise.
      continue;
    }
    if (workload.collectionMode !== "samples") {
      const failure = {
        code: "not-a-sampled-workload",
        kind: "not-a-sampled-workload",
        status: "invalid",
        scope: "workload",
        workload: id,
        message: `workload ${id} is ${workload.collectionMode}-only and has no timed sample plan`,
      };
      workloadEntries.push({
        id,
        known: true,
        present: true,
        ...metadataOf(workload),
        status: "failed",
        ok: false,
        benchmarkReport: null,
        variantSummary: null,
        speedup: null,
        speedupUnavailableReason: "not-a-sampled-workload",
        throughput: null,
        correctness: null,
        source: null,
        failures: [failure],
        flags: blankWorkloadFlags({ hashOk: hashes.ok }),
      });
      continue;
    }

    const rawEntry = workloadsRaw[id];
    let entry = rawEntry;
    if (!isPlainObject(entry)) entry = {};
    const workloadFailures = [];
    const mappingIssue = (message) => {
      workloadFailures.push({
        kind: "workload-mapping-mismatch",
        status: "invalid",
        scope: "mapping",
        message,
      });
    };
    if (rawEntry !== undefined && !isPlainObject(rawEntry)) {
      workloadFailures.push({
        kind: "invalid-workload-input",
        status: "invalid",
        scope: "workload",
        message: `workload ${id} samples must be an object`,
      });
    }
    const benchmarkInput = isPlainObject(entry.benchmark) ? entry.benchmark : {};
    if (entry.benchmark !== undefined && entry.benchmark !== null && !isPlainObject(entry.benchmark)) {
      mappingIssue(`workload ${id} benchmark must be an object`);
    }
    if (benchmarkInput.id !== undefined && benchmarkInput.id !== id) {
      mappingIssue(`benchmark.id ${JSON.stringify(benchmarkInput.id)} does not match workload id ${JSON.stringify(id)}`);
    }
    if (benchmarkInput.kind !== undefined && benchmarkInput.kind !== workload.kind) {
      mappingIssue(`benchmark.kind ${JSON.stringify(benchmarkInput.kind)} does not match registry kind ${JSON.stringify(workload.kind)}`);
    }
    if (benchmarkInput.unit !== undefined && benchmarkInput.unit !== workload.sampleUnit) {
      mappingIssue(`benchmark.unit ${JSON.stringify(benchmarkInput.unit)} does not match registry sampleUnit ${JSON.stringify(workload.sampleUnit)}`);
    }
    if (entry.metric !== undefined && entry.metric !== workload.metric) {
      mappingIssue(`metric ${JSON.stringify(entry.metric)} does not match registry metric ${JSON.stringify(workload.metric)}`);
    }
    if (entry.unit !== undefined && entry.unit !== workload.unit) {
      mappingIssue(`unit ${JSON.stringify(entry.unit)} does not match registry unit ${JSON.stringify(workload.unit)}`);
    }
    if (plannedSet !== null && !plannedSet.has(id)) {
      planInfo.selectionMatches = false;
      workloadFailures.push({
        kind: "plan-workload-mismatch",
        status: "invalid",
        scope: "plan",
        message: `workload ${id} is not part of the plan selection`,
      });
    }
    if (libPlan !== null) {
      if (workload.kind === "hot" || workload.kind === "comparison" || workload.kind === "continuous") {
        const roundsInput = Array.isArray(entry.rounds) ? entry.rounds : [];
        const order = matchesPlanOrder(libPlan.entries, roundsInput, (round) =>
          isPlainObject(round) && round.variant !== undefined ? round.variant : null);
        if (!order.ok) {
          planInfo.selectionMatches = false;
          workloadFailures.push({
            kind: "plan-order-mismatch",
            status: "invalid",
            scope: "plan",
            message: `round variants [${order.actual.map(String).join(",")}] do not match planned alternation [${order.expected.join(",")}]`,
          });
        }
      } else if (workload.kind === "cold" && planInfo.coldAlternation !== null) {
        const startsInput = Array.isArray(entry.coldStarts) ? entry.coldStarts : [];
        const hasVariants = startsInput.some((sample) => isPlainObject(sample) && typeof sample.variant === "string");
        if (hasVariants) {
          const order = matchesPlanOrder(planInfo.coldAlternation.entries, startsInput, (sample) =>
            isPlainObject(sample) && typeof sample.variant === "string" ? sample.variant : null);
          if (!order.ok) {
            planInfo.selectionMatches = false;
            workloadFailures.push({
              kind: "plan-order-mismatch",
              status: "invalid",
              scope: "plan",
              message: `cold-start variants [${order.actual.map(String).join(",")}] do not match planned alternation [${order.expected.join(",")}]`,
            });
          }
        }
      }
    }
    validateCorrectness(entry.correctness, workloadFailures);

    let throughputSpec = entry.throughput === undefined ? workload.throughput : entry.throughput;
    let throughputSpecValid = true;
    if (throughputSpec !== undefined && throughputSpec !== null) {
      if (!isPlainObject(throughputSpec)) {
        workloadFailures.push({ kind: "invalid-throughput", status: "invalid", scope: "throughput", message: "throughput must be an object" });
        throughputSpecValid = false;
      } else {
        try {
          const { wallMs: _ignoredWallMs, ...transferSpec } = throughputSpec;
          void _ignoredWallMs;
          effectiveTransferBytes(transferSpec);
        } catch (error) {
          workloadFailures.push({
            kind: "invalid-throughput",
            status: "invalid",
            scope: "throughput",
            message: error instanceof Error ? error.message : String(error),
          });
          throughputSpecValid = false;
        }
      }
    } else {
      throughputSpec = null;
    }
    if (!throughputSpecValid) throughputSpec = null;

    const entryExternalFailures = [];
    if (entry.failures !== undefined && entry.failures !== null) {
      if (!Array.isArray(entry.failures)) {
        workloadFailures.push({ kind: "invalid-failures", status: "invalid", scope: "workload", message: `workload ${id} failures must be an array` });
      } else {
        for (const failure of entry.failures) {
          if (isPlainObject(failure) && isNonEmptyString(failure.kind)) entryExternalFailures.push(failure);
          else workloadFailures.push({ kind: "invalid-failures", status: "invalid", scope: "workload", message: `workload ${id} failures entries require a non-empty kind` });
        }
      }
    }

    const arrayFields = ["rounds", "coldStarts"];
    for (const field of arrayFields) {
      if (entry[field] !== undefined && entry[field] !== null && !Array.isArray(entry[field])) {
        workloadFailures.push({ kind: "invalid-workload-input", status: "invalid", scope: "workload", message: `workload ${id} ${field} must be an array` });
      }
    }
    if (entry.continuous !== undefined && entry.continuous !== null && !isPlainObject(entry.continuous)) {
      workloadFailures.push({ kind: "invalid-workload-input", status: "invalid", scope: "workload", message: `workload ${id} continuous must be an object` });
    }

    let libReport = null;
    if (environmentValid && buildValid) {
      const libInput = {
        benchmark: {
          id,
          kind: workload.kind,
          unit: workload.sampleUnit,
          operation: benchmarkInput.operation ?? workload.operation ?? null,
          description: workload.title,
          load: benchmarkInput.load ?? entry.load ?? workload.load ?? null,
        },
        environment: raw.environment,
        build: raw.build,
        generatedAt,
        gates: gatesInfo.ok ? gateOverrides : {},
        ...(raw.environmentAfter !== undefined && raw.environmentAfter !== null ? { environmentAfter: raw.environmentAfter } : {}),
        ...(libPlan !== null ? { plan: libPlan } : {}),
      };
      if (workload.kind === "cold") {
        libInput.rounds = [];
        libInput.coldStarts = Array.isArray(entry.coldStarts) ? entry.coldStarts : [];
      } else {
        libInput.rounds = Array.isArray(entry.rounds) ? entry.rounds : [];
        libInput.coldStarts = [];
      }
      if (entry.continuous !== undefined && entry.continuous !== null && isPlainObject(entry.continuous)) {
        libInput.continuous = entry.continuous;
      }
      const externalFailures = [...globalFailures, ...workloadFailures, ...entryExternalFailures, ...rawFailures];
      if (externalFailures.length > 0) libInput.failures = externalFailures;
      try {
        libReport = buildBenchmarkReport(libInput);
      } catch (error) {
        workloadFailures.push({
          kind: "invalid-workload-input",
          status: "invalid",
          scope: "workload",
          message: error instanceof Error ? error.message : String(error),
        });
        libReport = null;
      }
    }

    let variantSummary = { old: null, new: null };
    let speedup = null;
    let speedupUnavailableReason = null;
    let throughput = null;
    const entryFailures = [];

    if (libReport !== null) {
      for (const failure of libReport.failures) {
        entryFailures.push(reportFailureFromLib(failure));
        if (failure.kind === "missing-adapter") {
          // already explicit
        }
      }
      const clean = libReport.failures.length === 0;
      if (clean) {
        const scoredSamples = libReport.samples.filter((sample) => sample.phase === "scored" && sample.status === "ok");
        if (scoredSamples.length > 0) {
          for (const variant of ["old", "new"]) {
            const values = scoredSamples.filter((sample) => sample.variant === variant).map((sample) => sample.value);
            variantSummary[variant] = values.length > 0 ? summarizeSamples(values) : null;
          }
        } else {
          const coldSamples = libReport.samples.filter((sample) => sample.phase === "cold-start");
          const variantEntries = coldSamples.map((sample) => ({
            status: sample.status,
            value: sample.value,
            variant: isPlainObject(sample.raw) && typeof sample.raw.variant === "string" ? sample.raw.variant : null,
          }));
          if (variantEntries.length > 0 && variantEntries.every((item) => item.status === "ok" && (item.variant === "old" || item.variant === "new"))) {
            for (const variant of ["old", "new"]) {
              const values = variantEntries.filter((item) => item.variant === variant).map((item) => item.value);
              variantSummary[variant] = values.length > 0 ? summarizeSamples(values) : null;
            }
          }
        }
      }
      if (libReport.ok && variantSummary.old !== null && variantSummary.new !== null) {
        const value = speedupFromTimes(variantSummary.old.p50, variantSummary.new.p50);
        const perRound = [];
        const libRounds = libReport.rounds;
        for (let index = 0; index + 1 < libRounds.length; index += 2) {
          const first = libRounds[index];
          const second = libRounds[index + 1];
          const oldRound = first.variant === "old" ? first : second.variant === "old" ? second : null;
          const newRound = first.variant === "new" ? first : second.variant === "new" ? second : null;
          const roundValue = oldRound !== null && newRound !== null && oldRound.median !== null && newRound.median !== null
            ? speedupFromTimes(oldRound.median, newRound.median)
            : null;
          perRound.push({
            pair: perRound.length + 1,
            oldLabel: oldRound?.label ?? null,
            newLabel: newRound?.label ?? null,
            oldMedianMs: oldRound?.median ?? null,
            newMedianMs: newRound?.median ?? null,
            value: roundValue,
          });
        }
        speedup = {
          formula: "oldP50Ms/newP50Ms",
          oldP50Ms: variantSummary.old.p50,
          newP50Ms: variantSummary.new.p50,
          value,
          perRound,
        };
      } else if (libReport.failures.length > 0) {
        speedupUnavailableReason = "workload-failed";
      } else if (!libReport.gates.ok) {
        speedupUnavailableReason = "sample-gates-failed";
      } else if (libReport.plan !== null && !libReport.plan.validation.ok) {
        speedupUnavailableReason = "plan-invalid";
      } else if (variantSummary.old === null || variantSummary.new === null) {
        speedupUnavailableReason = "missing-old-or-new-variant";
      } else {
        speedupUnavailableReason = "not-ok";
      }
      if (throughputSpec !== null) {
        const transfer = effectiveTransferBytes(throughputSpec);
        const base = {
          operation: transfer.operation,
          payloadBytes: transfer.payloadBytes,
          operations: transfer.operations,
          internalLegs: transfer.internalLegs,
          effectiveBytes: transfer.effectiveBytes,
          countedOnce: true,
        };
        if (libReport.ok) {
          const overall = libReport.overall.stats !== null
            ? computeThroughput({ ...throughputSpec, wallMs: libReport.overall.stats.p50 })
            : null;
          const oldTp = variantSummary.old !== null
            ? computeThroughput({ ...throughputSpec, wallMs: variantSummary.old.p50 })
            : null;
          const newTp = variantSummary.new !== null
            ? computeThroughput({ ...throughputSpec, wallMs: variantSummary.new.p50 })
            : null;
          throughput = { ...base, overall, old: oldTp, new: newTp };
        } else {
          throughput = { ...base, overall: null, old: null, new: null };
        }
      }
    } else {
      for (const failure of workloadFailures) {
        entryFailures.push(reportFailureFromAdapter(failure));
      }
      if (rawEntry === undefined) {
        for (const failure of globalFailures) {
          entryFailures.push(reportFailureFromAdapter({ ...failure, kind: failure.kind }));
        }
      }
    }

    const flags = {
      missing: entryFailures.some((failure) => failure.code === "missing"),
      timeout: entryFailures.some((failure) => failure.code === "timeout"),
      crash: entryFailures.some((failure) => failure.code === "crash"),
      environmentChanged: entryFailures.some((failure) => failure.code === "environment-changed"),
      invalidSamples: (libReport !== null && libReport.samples.some((sample) => sample.status === "invalid")) ||
        entryFailures.some((failure) => [
          "invalid",
          "invalid-value",
          "invalid-sample",
          "invalid-status",
          "invalid-continuous-events",
        ].includes(failure.code)),
      gatesOk: gatesInfo.ok && libReport !== null && libReport.gates.ok,
      planOk: planInfo.ok && planInfo.selectionMatches && (libReport !== null ? (libReport.plan === null || libReport.plan.validation.ok) : false),
      mappingMismatch: entryFailures.some((failure) =>
        ["workload-mapping-mismatch", "unknown-workload", "plan-workload-mismatch", "plan-order-mismatch", "workload-mismatch"].includes(failure.code)),
      hashOk: hashes.ok,
    };
    const wOk = libReport !== null && libReport.ok && gatesInfo.ok && planInfo.ok && planInfo.selectionMatches;
    workloadEntries.push({
      id,
      known: true,
      present: true,
      ...metadataOf(workload),
      status: wOk ? "ok" : "failed",
      ok: wOk,
      benchmarkReport: libReport,
      variantSummary,
      speedup,
      speedupUnavailableReason: speedup === null ? (speedupUnavailableReason ?? (wOk ? "old-new-variant-required" : "workload-failed")) : null,
      throughput,
      correctness: entry.correctness === undefined ? null : entry.correctness,
      source: isPlainObject(entry.source) ? entry.source : null,
      failures: entryFailures,
      flags,
    });
  }

  /* aggregate failures/flags/report */
  const topFailures = [];
  for (const failure of runFailures) topFailures.push(failure);
  for (const entry of workloadEntries) {
    for (const failure of entry.failures) {
      if (entry.benchmarkReport !== null) {
        if (failure.scope === "run") continue;
        if (failure.code === "environment-changed" && failure.scope === "environment" && runFailures.some((runFailure) => runFailure.code === "environment-changed")) continue;
      }
      topFailures.push({ ...failure, workload: entry.id });
    }
    if (entry.benchmarkReport !== null) {
      for (const gateFailure of entry.benchmarkReport.gates.failures) {
        topFailures.push({
          code: "sample-gate-failed",
          kind: "sample-gate-failed",
          status: "invalid",
          scope: "gates",
          workload: entry.id,
          gate: gateFailure.gate,
          count: gateFailure.count,
          required: gateFailure.required,
          actual: gateFailure.actual,
          message: gateFailure.message,
        });
      }
    }
  }

  const flags = {
    missing: runFailures.some((failure) => failure.code === "missing" || failure.code === "missing-workload" || failure.code === "missing-workloads") ||
      workloadEntries.some((entry) => entry.flags.missing || entry.status === "missing"),
    timeout: runFailures.some((failure) => failure.code === "timeout") ||
      workloadEntries.some((entry) => entry.flags.timeout),
    crash: runFailures.some((failure) => failure.code === "crash") ||
      workloadEntries.some((entry) => entry.flags.crash),
    environmentChanged: environmentAfterInfo.matches === false ||
      runFailures.some((failure) => failure.code === "environment-changed" || failure.code === "invalid-environment-after") ||
      workloadEntries.some((entry) => entry.flags.environmentChanged),
    invalidSamples: workloadEntries.some((entry) => entry.flags.invalidSamples),
    mappingMismatch: workloadEntries.some((entry) => entry.flags.mappingMismatch) ||
      runFailures.some((failure) => ["unknown-workload", "missing-workload", "plan-workload-mismatch", "plan-order-mismatch", "workload-mapping-mismatch", "workload-mismatch"].includes(failure.code)) ||
      planInfo.selectionMatches === false,
    hashOk: hashes.ok,
    hashMismatch: !hashes.ok,
    gatesOk: gatesInfo.ok && workloadEntries.length > 0 && workloadEntries.every((entry) => entry.flags.gatesOk),
    planOk: planInfo.ok && planInfo.selectionMatches,
  };
  const ok = runFailures.length === 0 &&
    workloadEntries.length > 0 &&
    workloadEntries.every((entry) => entry.ok) &&
    hashes.ok &&
    gatesInfo.ok &&
    planInfo.ok &&
    planInfo.selectionMatches;
  flags.ok = ok;

  const okCount = workloadEntries.filter((entry) => entry.ok).length;
  const summary = {
    selected: Array.isArray(planSelection) ? planSelection.length : null,
    workloads: workloadEntries.length,
    present: workloadEntries.filter((entry) => entry.present).length,
    ok: okCount,
    failed: workloadEntries.length - okCount,
    missingWorkloads: workloadEntries.filter((entry) => entry.status === "missing").length,
    unknownWorkloads: workloadEntries.filter((entry) => entry.known === false).length,
    failures: topFailures.length,
    warnings: warnings.length,
  };
  const report = {
    schema: I1_RUNNER_REPORT_SCHEMA,
    generatedAt,
    environment: environmentValid ? { ...raw.environment, fingerprintSha256: envFp } : null,
    environmentAfter: environmentAfterInfo,
    build: buildValid ? { ...raw.build, fingerprintSha256: buildFp } : null,
    plan: {
      present: planInfo.present,
      schema: planInfo.schema,
      ok: planInfo.ok && planInfo.selectionMatches,
      documentOk: planInfo.ok,
      selectionMatches: planInfo.selectionMatches,
      selection: planInfo.selection,
      validation: planInfo.validation,
      errors: planInfo.errors,
    },
    gates: {
      ok: gatesInfo.ok && workloadEntries.length > 0 && workloadEntries.every((entry) => entry.flags.gatesOk),
      valid: gatesInfo.ok,
      overrides: gatesInfo.overrides,
      values: gatesInfo.gates,
      errors: gatesInfo.errors,
    },
    hashes,
    source: options.source ?? (isPlainObject(raw.source) ? raw.source : null),
    workloads: workloadEntries,
    failures: topFailures,
    warnings,
    summary,
    flags,
    ok,
  };
  const verify = {
    schema: I1_RUNNER_VERIFY_SCHEMA,
    generatedAt,
    ok,
    environment: report.environment === null
      ? null
      : {
        fingerprintSha256: report.environment.fingerprintSha256,
        afterPresent: environmentAfterInfo.present,
        afterMatches: environmentAfterInfo.matches,
      },
    build: report.build === null
      ? null
      : { id: report.build.id, fingerprintSha256: report.build.fingerprintSha256 },
    plan: report.plan,
    gates: { ok: report.gates.ok, valid: report.gates.valid, values: report.gates.values, errors: report.gates.errors },
    hashes: report.hashes,
    flags,
    workloads: workloadEntries.map((entry) => ({
      id: entry.id,
      known: entry.known,
      present: entry.present,
      category: entry.category,
      kind: entry.kind,
      collectionMode: entry.collectionMode,
      ok: entry.ok,
      status: entry.status,
      flags: entry.flags,
      failures: entry.failures,
      counts: entry.benchmarkReport === null
        ? null
        : {
          gates: entry.benchmarkReport.gates.counts,
          gatesOk: entry.benchmarkReport.gates.ok,
          sampleCount: entry.benchmarkReport.overall.sampleCount,
          validSampleCount: entry.benchmarkReport.overall.validSampleCount,
          failedSampleCount: entry.benchmarkReport.overall.failedSampleCount,
          scoredCount: entry.benchmarkReport.overall.scoredCount,
          validScoredCount: entry.benchmarkReport.overall.validScoredCount,
          overallStats: entry.benchmarkReport.overall.stats,
        },
      variantSummary: entry.variantSummary,
      speedup: entry.speedup,
      throughput: entry.throughput === null
        ? null
        : {
          effectiveBytes: entry.throughput.effectiveBytes,
          countedOnce: entry.throughput.countedOnce,
          overallMibPerSecond: entry.throughput.overall?.mibPerSecond ?? null,
          oldMibPerSecond: entry.throughput.old?.mibPerSecond ?? null,
          newMibPerSecond: entry.throughput.new?.mibPerSecond ?? null,
        },
    })),
    failures: topFailures,
    warnings,
    summary,
  };
  return { report, verify };
}

export function buildRunnerReport(rawInput, options = {}) {
  return evaluateRunInput(rawInput, options).report;
}

export function verifyRunInput(rawInput, options = {}) {
  return evaluateRunInput(rawInput, options).verify;
}

/* ---------------------------------- CLI ---------------------------------- */

function parseArg(argv, name) {
  const prefix = `${name}=`;
  const direct = argv.find((arg) => arg.startsWith(prefix));
  if (direct !== undefined) return direct.slice(prefix.length);
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) return argv[index + 1];
  return null;
}

function parseGatesArg(argv) {
  const raw = parseArg(argv, "--gates");
  const file = parseArg(argv, "--gates-file");
  if (raw === null && file === null) return undefined;
  let text;
  if (file !== null) {
    if (!fs.existsSync(file)) throw new RangeError(`gates file not found: ${path.resolve(file)}`);
    text = fs.readFileSync(file, "utf8");
  } else {
    text = raw;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new RangeError(`invalid --gates JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new RangeError("--gates must be a JSON object");
  return parsed;
}

function parsePositiveIntArg(argv, name) {
  const value = parseArg(argv, name);
  if (value === null) return undefined;
  if (!/^\d+$/.test(value.trim())) throw new RangeError(`${name} must be a positive integer`);
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new RangeError(`${name} must be a positive integer`);
  return parsed;
}

function usage() {
  return [
    "I1 performance benchmark runner (plan / collect / verify / report)",
    "Usage: node Toolchain/i1-bench-runner.mjs <mode> [options]",
    "",
    "Modes (exactly one):",
    "  --plan       Generate old/new alternating sampling plan JSON",
    "  --collect    Read a raw sample directory or JSON bundle into normalized JSON",
    "  --verify     Verify sample gates/mapping/hashes/samples (exit 1 when ok=false)",
    "  --report     Emit stable benchmark report JSON (exit 1 when ok=false)",
    "  --manifest   Print the read-only I1 workload manifest",
    "",
    "Options:",
    "  --run-dir=<dir>          Sample directory containing run.json (collect/verify/report)",
    "  --input=<file.json>      Run bundle JSON (collect/verify/report)",
    "  --workload=<id[,id]>     Workload selection for --plan",
    "  --all                    All sampled workloads for --plan (excludes long-running unless opted in)",
    "  --include-long-running   Explicit opt-in to include the 60-minute stress workload in a plan",
    "  --rounds=<n>             Alternation pair rounds for --plan (default hotRoundsMin=5)",
    "  --cold-starts=<n>        Cold starts per variant for --plan (default coldStartsMin=10)",
    "  --first=old|new          First variant in the alternation plan (default old)",
    "  --gates=<json>           Sample gate overrides, e.g. '{\"scoredPerRoundMin\":30}'",
    "  --gates-file=<file.json> Sample gate overrides from a JSON file",
    "  --require-hashes         Require SHA256SUMS verification for --verify/--report",
    "  --generated-at=<iso>     Fixed generatedAt timestamp for deterministic output",
    "  --out=<file>             Also write the JSON output to this file",
    "",
  ].join("\n");
}

function writeJsonOutput(result, outPath) {
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (outPath !== null) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), text, "utf8");
  }
  process.stdout.write(text);
}

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(usage());
    return 0;
  }
  const modes = ["--plan", "--collect", "--verify", "--report", "--manifest"].filter((flag) => argv.includes(flag));
  if (modes.length !== 1) {
    process.stdout.write(`${JSON.stringify({
      schema: I1_RUNNER_CLI_ERROR_SCHEMA,
      ok: false,
      error: { code: "usage", message: "exactly one of --plan/--collect/--verify/--report/--manifest is required" },
    }, null, 2)}\n`);
    return 2;
  }
  const mode = modes[0];
  const outPath = parseArg(argv, "--out");
  try {
    if (mode === "--manifest") {
      writeJsonOutput(I1_WORKLOAD_MANIFEST, outPath);
      return 0;
    }
    const generatedAt = parseArg(argv, "--generated-at") ?? undefined;
    if (generatedAt !== undefined && generatedAt.trim().length === 0) throw new RangeError("--generated-at must not be empty");
    if (mode === "--plan") {
      const workloadValues = [];
      for (let index = 0; index < argv.length; index += 1) {
        if (argv[index] === "--workload") {
          if (argv[index + 1] === undefined) throw new RangeError("--workload requires a value");
          workloadValues.push(argv[index + 1]);
        } else if (argv[index].startsWith("--workload=")) {
          workloadValues.push(argv[index].slice("--workload=".length));
        }
      }
      const selection = workloadValues.length > 0
        ? workloadValues.flatMap((value) => value.split(",")).map((value) => value.trim()).filter((value) => value.length > 0)
        : argv.includes("--all")
          ? "all"
          : undefined;
      const plan = buildSamplePlan({
        workloadIds: selection,
        includeLongRunning: argv.includes("--include-long-running"),
        rounds: parsePositiveIntArg(argv, "--rounds"),
        coldStarts: parsePositiveIntArg(argv, "--cold-starts"),
        first: parseArg(argv, "--first") ?? undefined,
        gates: parseGatesArg(argv),
        generatedAt,
      });
      writeJsonOutput(plan, outPath);
      return 0;
    }
    const inputPath = parseArg(argv, "--run-dir") ?? parseArg(argv, "--input")
      ?? argv.find((arg) => !arg.startsWith("--"));
    if (inputPath === null || inputPath === undefined) {
      throw new RangeError(`${mode} requires --run-dir=<dir> or --input=<file.json>`);
    }
    if (mode === "--collect") {
      const collected = collectRunInput(inputPath, { generatedAt });
      writeJsonOutput(collected, outPath);
      return collected.ok ? 0 : 1;
    }
    const gates = parseGatesArg(argv);
    const loaded = loadRunInput(inputPath);
    const options = {
      generatedAt,
      gates,
      requireHashes: argv.includes("--require-hashes"),
      hashCheck: loaded.hashCheck,
      loadErrors: loaded.loadErrors,
      parseErrors: loaded.parseErrors,
      source: loaded.source,
    };
    const result = mode === "--verify"
      ? verifyRunInput(loaded.raw, options)
      : buildRunnerReport(loaded.raw, options);
    writeJsonOutput(result, outPath);
    return result.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`${JSON.stringify({
      schema: I1_RUNNER_CLI_ERROR_SCHEMA,
      ok: false,
      error: { code: "cli-error", message },
    }, null, 2)}\n`);
    return 1;
  }
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  process.exitCode = main(process.argv.slice(2));
}
