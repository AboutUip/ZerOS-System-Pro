/**
 * A0 old-machine baseline kit regression tests:
 * checklist/templates are generated without fabricated measurements; result
 * schema distinguishes not-collected / failed / collected, requires positive
 * maxSuccess for out-of-range failures, rejects zero placeholders and verifies
 * raw-sample summaries with nearest-rank quantiles.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  A0_OLD_CHECKLIST_SCHEMA,
  A0_OLD_COMMANDS_SCHEMA,
  A0_OLD_RESULT_SCHEMA,
  REQUIRED_HASH_FIELDS,
  REQUIRED_VERSION_FIELDS,
  createChecklist,
  createCommandTemplates,
  createResultTemplate,
  renderChecklistMarkdown,
  validateOldBaselineResult,
} from "./a0-old-baseline-kit.mjs";
import { DEFAULT_GATES, summarizeSamples } from "./i1-bench-lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const kitScript = path.join(here, "a0-old-baseline-kit.mjs");

const checklist = createChecklist();
assert.equal(checklist.schema, A0_OLD_CHECKLIST_SCHEMA);
assert.match(checklist.generatedBy, /a0-old-baseline-kit\.mjs$/);
assert.match(checklist.authority, /no old-system measurements/i);
assert.deepEqual(checklist.sampleGates, DEFAULT_GATES);
assert.deepEqual(checklist.fixedRunConditions.ports, { preview: 5181, nas: 8765, forbiddenPreviewPort: 5173 });
assert.equal(checklist.fixedRunConditions.sameMachineAsNew, true);
assert.equal(checklist.fixedRunConditions.traceOffForScoring, true);
assert.equal(checklist.historicalClues.length >= 1, true);
assert.equal(checklist.historicalClues.every((clue) => clue.authoritative === false), true);
assert.match(checklist.historicalClues[0].note, /not a substitute|do not copy/i);

assert.equal(Array.isArray(checklist.items), true);
assert.equal(checklist.items.length >= 40, true);
const ids = checklist.items.map((item) => item.id);
assert.equal(new Set(ids).size, ids.length, "checklist item IDs are unique");
for (const requiredId of [
  "contract-correctness-precheck",
  "contract-hot-sample-gates",
  "contract-cold-start",
  "contract-continuous-events",
  "old-limit-boundary-probe",
  "host-controls-same-host",
  "cpu-empty-service-10k",
  "cpu-getpid-10k",
  "cpu-fork-exit-wait-100",
  "cpu-move-1mib-hot",
  "cpu-copy-64mib-hot",
  "cpu-pipe-1mib",
  "cpu-long-service-1m",
  "cpu-long-fork-10k",
  "cpu-mixed-1gib-sched",
  "storage-cp-1mib-data",
  "storage-cp-1mib-e2e",
  "storage-random-sizes",
  "cmd-wc-1mib",
  "cmd-head-1mib",
  "cmd-file-6.3mib",
  "cmd-cp-1mib",
  "cmd-ls-1000",
  "cmd-cat-controlled-short",
  "cmd-interactive-short",
  "network-internal-1mib-data",
  "network-internal-64mib-throughput",
  "network-rtt20-100mbit-16mib",
  "network-silent-destination",
  "gfx-2k-60hz-mixed-60s",
  "gfx-2k-triple-30fps-60s",
  "input-latency-glyph",
  "gfx-local-update-readback",
  "scaling-cores-1-4-7",
  "scaling-16-absolute",
  "stress-mixed-60min",
  "decisive-move-1mib",
  "decisive-cp-1mib",
  "decisive-wc-1mib",
  "decisive-head-1mib",
  "decisive-file-6.3mib",
  "decisive-ls-1000",
  "decisive-loopback-transfer",
  "decisive-2k-scroll",
]) {
  assert.ok(ids.includes(requiredId), `checklist missing ${requiredId}`);
}
for (const item of checklist.items) {
  assert.equal(typeof item.title, "string");
  assert.equal(typeof item.metric, "string");
  assert.equal(typeof item.unit, "string");
  assert.equal(typeof item.load, "object");
  assert.equal(typeof item.samplePlan, "object");
  assert.equal(typeof item.collectionMethod, "string");
  assert.equal(typeof item.decisiveGain, "boolean");
  assert.equal(typeof item.longRunning, "boolean");
  assert.ok(item.target === null || typeof item.target === "object");
}
assert.equal(checklist.decisiveGains.items.length, 8);
assert.equal(checklist.decisiveGains.target.geometricMeanP50SpeedupMin, 3);
const stress = checklist.items.find((item) => item.id === "stress-mixed-60min");
assert.equal(stress.longRunning, true);
assert.equal(stress.samplePlan.requiresExplicitApproval, true);
assert.equal(checklist.provenanceRequirements.requiredHashes.includes("oldImageSha256"), true);
assert.equal(checklist.provenanceRequirements.requiredVersionFields.includes("oldSystemVersion"), true);

/* Checklist markdown and command templates: templates/placeholders only. */
{
  const markdown = renderChecklistMarkdown(checklist);
  assert.ok(markdown.includes("# A0 old-machine baseline collection checklist"));
  assert.ok(markdown.includes("NOT baseline measurements"));
  assert.ok(markdown.includes("`decisive-2k-scroll`"));
  assert.ok(markdown.includes("not-collected"));
  assert.equal(markdown.includes("\0"), false);

  const commands = createCommandTemplates();
  assert.equal(commands.schema, A0_OLD_COMMANDS_SCHEMA);
  assert.match(commands.note, /templates only/i);
  assert.equal(commands.steps.length >= 8, true);
  const stepIds = commands.steps.map((step) => step.id);
  assert.equal(new Set(stepIds).size, stepIds.length);
  assert.ok(stepIds.includes("launch-old-system"));
  assert.ok(stepIds.includes("collect-hot-alternating"));
  assert.ok(stepIds.includes("record-out-of-range-failure"));
  assert.ok(stepIds.includes("validate-result"));
  const launch = commands.steps.find((step) => step.id === "launch-old-system");
  assert.match(launch.command, /<OLD_SYSTEM_LAUNCH_COMMAND_FROM_SEALED_ARTIFACT>/);
  assert.match(launch.notes, /never use preview port 5173/i);
  const hot = commands.steps.find((step) => step.id === "collect-hot-alternating");
  assert.match(hot.command, /--warmup=5/);
  assert.match(hot.command, /--scored=30/);
  assert.match(hot.command, /--rounds=5/);
  assert.match(hot.command, /--alternation=old\/new/);
  const boundary = commands.steps.find((step) => step.id === "record-out-of-range-failure");
  assert.match(boundary.command, /maxSuccess/);
  assert.match(boundary.notes, /never invent 0/);
}

/* Result template is all not-collected with empty provenance placeholders. */
const template = createResultTemplate(checklist);
assert.equal(template.schema, A0_OLD_RESULT_SCHEMA);
assert.equal(Object.keys(template.items).length, checklist.items.length);
for (const item of Object.values(template.items)) {
  assert.equal(item.status, "not-collected");
  assert.equal(item.measured, null);
  assert.equal(item.failure, null);
  assert.equal(item.maxSuccess, null);
}
for (const field of REQUIRED_HASH_FIELDS) {
  assert.equal(template.provenance.hashes[field], null);
}
for (const field of REQUIRED_VERSION_FIELDS) {
  assert.equal(template.provenance.versions[field], null);
}
const templateValidation = validateOldBaselineResult(template);
assert.equal(templateValidation.ok, false, "unfilled template must not validate as a collected result");
assert.equal(templateValidation.complete, false);
assert.ok(templateValidation.errors.some((error) => error.code === "missing-field"));
assert.ok(templateValidation.errors.some((error) => error.path === "provenance.hashes.oldImageSha256"));
assert.ok(templateValidation.errors.some((error) => error.path === "provenance.seeds[0]"));

function validResult() {
  const result = createResultTemplate(checklist);
  result.resultId = "old-baseline-fixture-only";
  result.capturedAt = "2026-12-19T12:00:00.000Z";
  for (const field of REQUIRED_HASH_FIELDS) {
    result.provenance.hashes[field] = "a".repeat(64);
  }
  result.provenance.environment = {
    fingerprintSha256: "b".repeat(64),
    host: {
      platform: "win32",
      arch: "x64",
      cpuModel: "fixture-cpu",
      physicalCores: 16,
      logicalCores: 24,
      ramBytes: 34359738368,
      osVersion: "fixture-os",
      gpuModel: "fixture-gpu",
      gpuDriverVersion: "1.2.3",
      displayRefreshHz: 60,
    },
    runConditions: {
      powerMode: "ac-high-performance",
      backgroundLoad: "none",
      foregroundBrowser: true,
      trace: false,
      cacheState: "hot",
      singleNasInstance: true,
      previewPort: 5181,
      nasPort: 8765,
    },
  };
  result.provenance.versions = {
    oldSystemVersion: "fixture-old-1.0",
    oldSystemBuildRef: "fixture-ref",
    harnessVersion: "fixture-harness-1",
    nodeVersion: process.version,
    browserVersion: "fixture-browser-1",
  };
  result.provenance.seeds = [
    { name: "dataset", value: 12345 },
    { name: "layout", value: "fixture-seed" },
  ];
  result.provenance.timezone = "UTC";
  return result;
}

/* Valid all-not-collected result is schema-valid but not complete. */
{
  const result = validResult();
  const validation = validateOldBaselineResult(result);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.equal(validation.complete, false);
  assert.deepEqual(validation.counts, {
    items: checklist.items.length,
    notCollected: checklist.items.length,
    failed: 0,
    failedWithMaxSuccess: 0,
    failedWithoutMaxSuccess: 0,
    collected: 0,
  });
}

/* Collected item: raw positive samples + exact nearest-rank summary. */
function markCollected(result, id, samples = [10, 20, 30]) {
  const values = samples.map((value) => (typeof value === "number" ? value : value.value));
  result.items[id] = {
    itemId: id,
    status: "collected",
    reason: null,
    failure: null,
    maxSuccess: null,
    measured: {
      samples: samples.map((value) => (typeof value === "number" ? { status: "ok", value } : value)),
      summary: summarizeSamples(values),
      unit: checklist.items.find((item) => item.id === id).unit,
    },
  };
}

function completeResult() {
  const result = validResult();
  for (const item of checklist.items) markCollected(result, item.id);
  return result;
}

{
  const result = completeResult();
  const validation = validateOldBaselineResult(result);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.equal(validation.complete, true);
  assert.deepEqual(validation.counts, {
    items: checklist.items.length,
    notCollected: 0,
    failed: 0,
    failedWithMaxSuccess: 0,
    failedWithoutMaxSuccess: 0,
    collected: checklist.items.length,
  });

  const wrongSummary = structuredClone(result);
  wrongSummary.items["cpu-move-1mib-hot"].measured.summary.p95 = 999;
  const wrongSummaryValidation = validateOldBaselineResult(wrongSummary);
  assert.equal(wrongSummaryValidation.ok, false);
  assert.ok(wrongSummaryValidation.errors.some((error) => error.code === "summary-mismatch"));

  const nonOkSample = structuredClone(result);
  nonOkSample.items["cpu-move-1mib-hot"].measured.samples.push({ status: "timeout", value: null });
  const nonOkValidation = validateOldBaselineResult(nonOkSample);
  assert.equal(nonOkValidation.ok, false);
  assert.ok(nonOkValidation.errors.some((error) => error.code === "collected-non-ok-sample"));

  const zeroSample = structuredClone(result);
  zeroSample.items["cpu-move-1mib-hot"].measured.samples[0] = { status: "ok", value: 0 };
  const zeroValidation = validateOldBaselineResult(zeroSample);
  assert.equal(zeroValidation.ok, false);
  assert.ok(zeroValidation.errors.some((error) => error.code === "invalid-sample-value"));

  const missingStatus = structuredClone(result);
  missingStatus.items["cpu-move-1mib-hot"].measured.samples[0] = { value: 12 };
  const missingStatusValidation = validateOldBaselineResult(missingStatus);
  assert.equal(missingStatusValidation.ok, false);
  assert.ok(missingStatusValidation.errors.some((error) => error.code === "collected-non-ok-sample"));

  const collectedWithFailure = structuredClone(result);
  collectedWithFailure.items["cpu-move-1mib-hot"].failure = { kind: "crash", message: "should not be here" };
  assert.equal(validateOldBaselineResult(collectedWithFailure).ok, false);
}

/* Failed out-of-range item records error and max success, never zero throughput. */
{
  const result = validResult();
  result.items["storage-random-sizes"] = {
    itemId: "storage-random-sizes",
    status: "failed",
    reason: "512 MiB rejected by old limit",
    failure: {
      kind: "out-of-range",
      message: "old system rejected request larger than 256 MiB",
      attemptedLoad: { sizeMiB: 512 },
    },
    maxSuccess: { value: 256, unit: "MiB", load: { sizeMiB: 256 } },
    measured: null,
  };
  const validation = validateOldBaselineResult(result);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.equal(validation.complete, false);
  assert.equal(validation.counts.failed, 1);
  assert.equal(validation.counts.failedWithMaxSuccess, 1);
  assert.equal(validation.counts.notCollected, checklist.items.length - 1);

  const zeroMax = structuredClone(result);
  zeroMax.items["storage-random-sizes"].maxSuccess = { value: 0, unit: "MiB" };
  assert.ok(validateOldBaselineResult(zeroMax).errors.some((error) => error.code === "invalid-max-success"));

  const negativeMax = structuredClone(result);
  negativeMax.items["storage-random-sizes"].maxSuccess = { value: -1, unit: "MiB" };
  assert.ok(validateOldBaselineResult(negativeMax).errors.some((error) => error.code === "invalid-max-success"));

  const missingUnit = structuredClone(result);
  missingUnit.items["storage-random-sizes"].maxSuccess = { value: 256 };
  assert.ok(validateOldBaselineResult(missingUnit).errors.some((error) => error.code === "invalid-max-success"));

  const failedWithMeasured = structuredClone(result);
  failedWithMeasured.items["storage-random-sizes"].measured = {
    samples: [{ status: "ok", value: 5 }],
    summary: summarizeSamples([5]),
  };
  assert.ok(validateOldBaselineResult(failedWithMeasured).errors.some((error) => error.code === "failed-must-not-carry-measured"));

  const noMessage = structuredClone(result);
  noMessage.items["storage-random-sizes"].failure = { kind: "out-of-range", message: "" };
  assert.ok(validateOldBaselineResult(noMessage).errors.some((error) => error.code === "failed-needs-error"));

  const badKind = structuredClone(result);
  badKind.items["storage-random-sizes"].failure.kind = "made-up";
  assert.ok(validateOldBaselineResult(badKind).errors.some((error) => error.code === "invalid-failure-kind"));

  const noMaxSuccess = structuredClone(result);
  noMaxSuccess.items["storage-random-sizes"].maxSuccess = null;
  const noMaxValidation = validateOldBaselineResult(noMaxSuccess);
  assert.equal(noMaxValidation.ok, true);
  assert.equal(noMaxValidation.counts.failedWithoutMaxSuccess, 1);
}

/* Not-collected / provenance / item-set strictness. */
{
  const withMeasured = validResult();
  withMeasured.items["cpu-move-1mib-hot"].measured = { samples: [{ status: "ok", value: 5 }] };
  assert.ok(validateOldBaselineResult(withMeasured).errors.some((error) => error.code === "not-collected-must-be-null"));

  const withZero = validResult();
  withZero.items["cpu-move-1mib-hot"].maxSuccess = { value: 0, unit: "ms" };
  assert.ok(validateOldBaselineResult(withZero).errors.some((error) => error.code === "not-collected-must-be-null"));

  const withFailure = validResult();
  withFailure.items["cpu-move-1mib-hot"].failure = { kind: "other", message: "x" };
  assert.ok(validateOldBaselineResult(withFailure).errors.some((error) => error.code === "not-collected-must-be-null"));

  const badStatus = validResult();
  badStatus.items["cpu-move-1mib-hot"].status = "missing";
  assert.ok(validateOldBaselineResult(badStatus).errors.some((error) => error.code === "invalid-status"));

  const missingItem = validResult();
  delete missingItem.items["cpu-move-1mib-hot"];
  assert.ok(validateOldBaselineResult(missingItem).errors.some((error) => error.code === "missing-item"));

  const extraItem = validResult();
  extraItem.items["fake-item"] = structuredClone(extraItem.items["cpu-move-1mib-hot"]);
  extraItem.items["fake-item"].itemId = "fake-item";
  assert.ok(validateOldBaselineResult(extraItem).errors.some((error) => error.code === "unknown-item"));

  const idMismatch = validResult();
  idMismatch.items["cpu-move-1mib-hot"].itemId = "other";
  assert.ok(validateOldBaselineResult(idMismatch).errors.some((error) => error.code === "item-id-mismatch"));

  const badHash = validResult();
  badHash.provenance.hashes.oldImageSha256 = "not-a-hash";
  assert.ok(validateOldBaselineResult(badHash).errors.some((error) => error.code === "invalid-sha256"));

  const badPort = validResult();
  badPort.provenance.environment.runConditions.previewPort = 5173;
  assert.ok(validateOldBaselineResult(badPort).errors.some((error) => error.code === "invalid-condition"));

  const traceOn = validResult();
  traceOn.provenance.environment.runConditions.trace = true;
  assert.ok(validateOldBaselineResult(traceOn).errors.some((error) => error.code === "invalid-condition"));

  const noSeeds = validResult();
  noSeeds.provenance.seeds = [];
  assert.ok(validateOldBaselineResult(noSeeds).errors.some((error) => error.code === "missing-field"));

  const duplicateSeed = validResult();
  duplicateSeed.provenance.seeds.push({ name: "dataset", value: 999 });
  assert.ok(validateOldBaselineResult(duplicateSeed).errors.some((error) => error.code === "duplicate-seed"));

  const nullSeed = validResult();
  nullSeed.provenance.seeds[0].value = null;
  assert.ok(validateOldBaselineResult(nullSeed).errors.some((error) => error.code === "invalid-seed"));

  const emptyVersion = validResult();
  emptyVersion.provenance.versions.harnessVersion = "";
  assert.ok(validateOldBaselineResult(emptyVersion).errors.some((error) => error.code === "missing-field"));

  const badTime = validResult();
  badTime.capturedAt = "not-a-timestamp";
  assert.ok(validateOldBaselineResult(badTime).errors.some((error) => error.code === "invalid-timestamp"));
}

/* CLI: template generation writes no fake measurements; validation exit codes. */
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-a0-kit-test-"));
  try {
    const kitDir = path.join(temp, "kit");
    const generated = spawnSync(process.execPath, [kitScript, "checklist", `--out=${kitDir}`], {
      cwd: here,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(generated.status, 0, generated.stderr || generated.stdout);
    const summary = JSON.parse(generated.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.authority, "templates-and-checklist-only");
    assert.equal(summary.itemCount, checklist.items.length);
    for (const name of ["checklist.json", "checklist.md", "command-templates.json", "result-template.json"]) {
      assert.equal(fs.existsSync(path.join(kitDir, name)), true, `missing generated ${name}`);
    }
    const generatedChecklist = JSON.parse(fs.readFileSync(path.join(kitDir, "checklist.json"), "utf8"));
    assert.equal(generatedChecklist.schema, A0_OLD_CHECKLIST_SCHEMA);
    const generatedTemplate = JSON.parse(fs.readFileSync(path.join(kitDir, "result-template.json"), "utf8"));
    assert.equal(Object.values(generatedTemplate.items).every((item) => item.status === "not-collected" && item.measured === null), true);
    assert.equal(fs.readFileSync(path.join(kitDir, "checklist.md"), "utf8").includes("\0"), false);

    const completePath = path.join(temp, "complete.json");
    fs.writeFileSync(completePath, `${JSON.stringify(completeResult(), null, 2)}\n`);
    const completeRun = spawnSync(process.execPath, [kitScript, "validate", `--result=${completePath}`, "--require-complete"], {
      cwd: here,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(completeRun.status, 0, completeRun.stderr || completeRun.stdout);
    const completeReport = JSON.parse(completeRun.stdout);
    assert.equal(completeReport.ok, true);
    assert.equal(completeReport.complete, true);
    assert.equal(completeReport.passed, true);

    const incompletePath = path.join(temp, "incomplete.json");
    fs.writeFileSync(incompletePath, `${JSON.stringify(validResult(), null, 2)}\n`);
    const incompleteRun = spawnSync(process.execPath, [kitScript, "validate", `--result=${incompletePath}`], {
      cwd: here,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(incompleteRun.status, 0, "schema-valid but incomplete result exits 0 without --require-complete");
    const incompleteReport = JSON.parse(incompleteRun.stdout);
    assert.equal(incompleteReport.ok, true);
    assert.equal(incompleteReport.complete, false);

    const requiredRun = spawnSync(process.execPath, [kitScript, "validate", `--result=${incompletePath}`, "--require-complete"], {
      cwd: here,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(requiredRun.status, 1, "incomplete result must fail with --require-complete");
    assert.equal(JSON.parse(requiredRun.stdout).passed, false);

    const templatePath = path.join(temp, "result-template.json");
    const templateRun = spawnSync(process.execPath, [kitScript, "result-template", `--out=${templatePath}`], {
      cwd: here,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(templateRun.status, 0, templateRun.stderr || templateRun.stdout);
    assert.equal(fs.existsSync(templatePath), true);
    const templateValidate = spawnSync(process.execPath, [kitScript, "validate", `--result=${templatePath}`], {
      cwd: here,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(templateValidate.status, 1, "unfilled template is not schema-valid");

    const brokenPath = path.join(temp, "broken.json");
    fs.writeFileSync(brokenPath, "{not json");
    const brokenRun = spawnSync(process.execPath, [kitScript, "validate", `--result=${brokenPath}`], {
      cwd: here,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(brokenRun.status, 1);
    assert.equal(JSON.parse(brokenRun.stdout).errors[0].code, "read-error");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

console.log(`a0-old-baseline-kit: checklist=${checklist.items.length} items (${checklist.decisiveGains.items.length} decisive gains); templates contain no measurements; status/failure/maxSuccess/summary validation and CLI ok`);
