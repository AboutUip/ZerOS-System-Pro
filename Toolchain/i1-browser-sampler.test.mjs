/**
 * I1 browser sampler contract tests (no browser launch):
 * - supported workloads exist in the I1 manifest as sampled hot command workloads;
 * - fixed run ports match the I1 contract and never use preview 5173;
 * - plan-only CLI emits the independent 5-round / warmup>=5 /
 *   scored>=30 plan without launching a browser;
 * - SHA256SUMS generation excludes derived verify/report outputs and hashes
 *   all raw evidence files deterministically.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  COPY_OPERATIONS,
  I1_BROWSER_WORKLOADS,
  I1_SAMPLER_FIXED_PORTS,
  cpPhasePrimaryValue,
  deriveCpPhase,
  evaluateThresholds,
  usage,
  writeSha256Sums,
} from "./i1-browser-sampler.mjs";
import { COMMAND_FIXTURE_LOAD, createCommandFixtures } from "./i1-command-fixtures.mjs";
import { getWorkloadById } from "./i1-workload-manifest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "i1-browser-sampler.mjs");
const supported = Object.keys(I1_BROWSER_WORKLOADS);
const commandWorkloadIds = [
  "cmd-wc-1mib",
  "cmd-head-1mib",
  "cmd-file-6.3mib",
  "cmd-cp-1mib",
  "cmd-ls-1000",
  "cmd-cat-controlled-short",
];
const phaseWorkloadIds = ["storage-cp-1mib-data", "storage-cp-1mib-e2e"];

assert.ok(supported.length >= commandWorkloadIds.length + phaseWorkloadIds.length);
for (const id of commandWorkloadIds) {
  assert.ok(id in I1_BROWSER_WORKLOADS, `${id} supported`);
  const workload = getWorkloadById(id);
  assert.ok(workload !== undefined, `${id} exists in I1 manifest`);
  assert.equal(workload.collectionMode, "samples");
  assert.equal(workload.kind, "hot");
  assert.equal(workload.category, "commands");
  assert.ok(workload.thresholds.p95MaxMs > 0);
  assert.ok(I1_BROWSER_WORKLOADS[id].command.includes("/temp/test/"));
  assert.ok(I1_BROWSER_WORKLOADS[id].timeoutMs >= 1000);
  assert.equal(I1_BROWSER_WORKLOADS[id].phaseProbe, undefined);
}
for (const id of phaseWorkloadIds) {
  assert.ok(id in I1_BROWSER_WORKLOADS, `${id} supported`);
  const workload = getWorkloadById(id);
  assert.ok(workload !== undefined, `${id} exists in I1 manifest`);
  assert.equal(workload.collectionMode, "samples");
  assert.equal(workload.kind, "hot");
  assert.equal(workload.category, "storage");
  assert.equal(workload.metric, "duration-ms");
  assert.ok(workload.throughput === null);
  assert.ok(I1_BROWSER_WORKLOADS[id].command.includes("/temp/test/"));
  assert.ok(I1_BROWSER_WORKLOADS[id].timeoutMs >= 1000);
  assert.equal(I1_BROWSER_WORKLOADS[id].phaseProbe, "cp");
  assert.equal(I1_BROWSER_WORKLOADS[id].persistence.source, "mid-1m.txt");
  assert.equal(I1_BROWSER_WORKLOADS[id].persistence.destination, "copy-me.txt");
}
assert.equal(getWorkloadById("storage-cp-1mib-data").thresholds.p95MaxMs, 20);
assert.equal(getWorkloadById("storage-cp-1mib-e2e").thresholds.p95MaxMs, 100);

/* Phase derivation contract: primary values are honest data vs non-data phase
 * sums, e2e is kept separately, and missing/overflowed probes never zero-fill. */
{
  const base = 1_000_000;
  const mark = (seq, kind, kindName, core, at, id) => ({
    Seq: seq,
    Kind: kind,
    KindName: kindName,
    Core: core,
    At: base + at,
    Id: id,
    A: core,
    B: 0,
    C: 0,
    Request: core,
  });
  const entries = [
    mark(1, 11, "command-start", 3, 0, 36),
    mark(2, 13, "spawn", 3, 1000, 17),
    mark(3, 16, "svc-enter", 3, 2000, COPY_OPERATIONS.wait),
    mark(4, 16, "svc-enter", 4, 3000, 5),
    mark(5, 17, "svc-leave", 4, 5000, 5),
    mark(6, 16, "svc-enter", 4, 6000, COPY_OPERATIONS.pread),
    mark(7, 17, "svc-leave", 4, 10000, COPY_OPERATIONS.pread),
    mark(8, 16, "svc-enter", 4, 11000, 5),
    mark(9, 17, "svc-leave", 4, 14000, 5),
    mark(10, 16, "svc-enter", 4, 15000, COPY_OPERATIONS.pwrite),
    mark(11, 17, "svc-leave", 4, 22000, COPY_OPERATIONS.pwrite),
    mark(12, 16, "svc-enter", 4, 23000, COPY_OPERATIONS.exit),
    mark(13, 17, "svc-leave", 3, 35000, COPY_OPERATIONS.wait),
    mark(14, 21, "prompt", 3, 36000, 0),
  ];
  const probe = {
    available: true,
    enabled: true,
    dropped: 0,
    overwritten: 0,
    rejected: 0,
    records: entries.length,
    written: entries.length,
    capacity: 16384,
    clockCalibration: { Samples: 1, MaxErrorMicros: 100 },
    entries,
  };
  const phase = deriveCpPhase(probe, 50);
  assert.equal(phase.ok, true);
  assert.equal(phase.dataPhaseMs, 11);
  assert.equal(phase.readMs, 4);
  assert.equal(phase.writeMs, 7);
  assert.equal(phase.readCount, 1);
  assert.equal(phase.writeCount, 1);
  assert.equal(phase.readEnterToLastWriteLeaveMs, 16);
  assert.equal(phase.openTotalMs, 5);
  assert.equal(phase.openSourceMs, 2);
  assert.equal(phase.openDestMs, 3);
  assert.equal(phase.explicitCloseCalls, 0);
  assert.equal(phase.explicitCloseMs, null);
  assert.equal(phase.exitCloseReapMs, 12);
  assert.equal(phase.waitServiceMs, 33);
  assert.equal(phase.nonDataPhaseMs, 17);
  assert.equal(phase.openDestPlusCloseReapMs, 15);
  assert.equal(phase.e2eMs, 50);
  assert.equal(cpPhasePrimaryValue(phase, "data"), 11);
  assert.equal(cpPhasePrimaryValue(phase, "non-data"), 17);

  const missing = deriveCpPhase({ available: false, reason: "phase-probe-not-attached" }, 50);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "phase-probe-not-attached");
  assert.equal(missing.dataPhaseMs, undefined);
  assert.equal(cpPhasePrimaryValue(missing, "data"), null);
  assert.equal(cpPhasePrimaryValue(missing, "non-data"), null);

  const overflowed = deriveCpPhase({ ...probe, dropped: 1 }, 50);
  assert.equal(overflowed.ok, false);
  assert.match(overflowed.reason, /ring-not-clean/);
  assert.equal(cpPhasePrimaryValue(overflowed, "data"), null);

  const flushEntries = [...entries,
    mark(15, 16, "svc-enter", 4, 22100, COPY_OPERATIONS.flush),
    mark(16, 17, "svc-leave", 4, 22600, COPY_OPERATIONS.flush),
  ];
  const withFlush = deriveCpPhase({ ...probe, entries: flushEntries });
  assert.equal(withFlush.explicitFlushMs, 0.5);
  assert.equal(withFlush.nonDataPhaseMs, 17.5);
  assert.equal(deriveCpPhase({ ...probe, entries: flushEntries.slice(0, -1) }).ok, false);
}
{
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "i1-command-fixture-"));
  try {
    const directory = path.join(fixtureRoot, "test");
    createCommandFixtures(directory);
    const mid = fs.readFileSync(path.join(directory, "mid-1m.txt"));
    assert.equal(mid.length, COMMAND_FIXTURE_LOAD.midBytes);
    assert.equal(mid.toString("ascii").split("\n").length - 1, 34541);
    assert.equal(fs.statSync(path.join(directory, "big.txt")).size, COMMAND_FIXTURE_LOAD.bigBytes);
    assert.equal(fs.readdirSync(path.join(directory, "many")).length, 1000);
    assert.throws(() => createCommandFixtures(directory), /EEXIST/);
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
  const report = (p95, max) => ({ workloads: [{ id: "cmd-wc-1mib", variantSummary: { new: { p95, max } } }] });
  assert.equal(evaluateThresholds("cmd-wc-1mib", report(500, 999)).ok, true);
  assert.equal(evaluateThresholds("cmd-wc-1mib", report(501, 999)).ok, false);
  assert.equal(evaluateThresholds("cmd-wc-1mib", report(450, 1000)).ok, false);
}
{
  const source = fs.readFileSync(script, "utf8");
  assert.ok(!source.includes("droppedFrameRate: 0"), "must not fabricate droppedFrameRate=0");
  assert.ok(source.includes("droppedFrameRateNote"), "records omitted droppedFrameRate reason");
  assert.ok(source.includes("phase probe unavailable"), "records absence of a phase probe explicitly");
  assert.ok(source.includes("writePersistence: persistence"), "write persistence is only actual checked values");
}
assert.deepEqual({ ...I1_SAMPLER_FIXED_PORTS }, { preview: 15181, nas: 18765, forbiddenPreview: 5173 });
const help = usage();
assert.match(help, /--workloads=/);
assert.match(help, /cmd-wc-1mib/);
assert.match(help, /--limit-runs=<n>\s+Debug only/);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-sampler-test-"));
try {
  const planOut = path.join(tmp, "plan-out");
  const planRun = spawnSync(process.execPath, [script, "--workloads=cmd-wc-1mib", `--out=${planOut}`, "--plan-only", "--generated-at=2026-12-21T00:00:00.000Z"], {
    cwd: path.resolve(here, ".."),
    encoding: "utf8",
    timeout: 60000,
    windowsHide: true,
  });
  assert.equal(planRun.status, 0, planRun.stderr || planRun.stdout);
  const plan = JSON.parse(fs.readFileSync(path.join(planOut, "plan.json"), "utf8"));
  assert.equal(plan.schema, "zeros.performance.i1-bench-runner-plan/1");
  assert.deepEqual(plan.selection, ["cmd-wc-1mib"]);
  assert.equal(plan.rounds, 5);
  assert.equal(plan.gates.warmupPerRoundMin, 5);
  assert.equal(plan.gates.scoredPerRoundMin, 30);
  assert.equal(plan.gates.hotRoundsMin, 5);
  const runs = plan.workloads[0].collection.runs;
  assert.deepEqual(runs.map((run) => run.variant), Array(5).fill("new"));
  assert.ok(runs.every((run) => run.warmup === 5 && run.scored === 30));

  const sumDir = path.join(tmp, "sums");
  fs.mkdirSync(sumDir, { recursive: true });
  fs.writeFileSync(path.join(sumDir, "run.json"), "{\"ok\":true}\n", "utf8");
  fs.writeFileSync(path.join(sumDir, "report.json"), "{\"derived\":true}\n", "utf8");
  fs.writeFileSync(path.join(sumDir, "verify-other.json"), "{\"derived\":true}\n", "utf8");
  const files = writeSha256Sums(sumDir);
  assert.deepEqual(files, ["run.json"]);
  const lines = fs.readFileSync(path.join(sumDir, "SHA256SUMS"), "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], `${crypto.createHash("sha256").update(fs.readFileSync(path.join(sumDir, "run.json"))).digest("hex")}  run.json`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("i1-browser-sampler: fixed ports/workload mapping, independent run plan, plan-only CLI and SHA256SUMS raw-evidence contract ok");
