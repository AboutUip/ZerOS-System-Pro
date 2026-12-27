/**
 * I1 independent cold-start probe contract tests (no browser/ports launch):
 * - fixed ports and minimum starts match the I1 cold-start contract;
 * - argument parsing validates required/optional flags and fixed-port rules;
 * - plan metadata describes fresh profiles/processes, single NAS+Vite and
 *   status-only trace settings;
 * - nearest-rank cold-start summary handles valid/failed samples;
 * - SHA256SUMS covers UTF-8 evidence and rejects NUL bytes;
 * - CLI --help and usage errors work without launching Chrome.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  I1_COLD_START_FIXED_PORTS,
  I1_COLD_START_MIN_STARTS,
  I1_COLD_START_PLAN_SCHEMA,
  I1_COLD_START_SCHEMA,
  parseArgs,
  planColdStarts,
  summarizeColdStarts,
  usage,
  writeSha256Sums,
} from "./i1-cold-start-probe.mjs";
import { getWorkloadById } from "./i1-workload-manifest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "i1-cold-start-probe.mjs");
const repoRoot = path.resolve(here, "..");

assert.equal(I1_COLD_START_SCHEMA, "zeros.zap-rewrite.i1-cold-start-probe/1");
assert.equal(I1_COLD_START_PLAN_SCHEMA, "zeros.zap-rewrite.i1-cold-start-plan/1");
assert.equal(I1_COLD_START_MIN_STARTS, 10);
assert.deepEqual({ ...I1_COLD_START_FIXED_PORTS }, { preview: 5181, nas: 8765, forbiddenPreview: 5173 });

const manifest = getWorkloadById("contract-cold-start");
assert.ok(manifest, "contract-cold-start workload must exist");
assert.equal(manifest.kind, "cold");
assert.equal(manifest.load.starts, I1_COLD_START_MIN_STARTS);
assert.equal(manifest.thresholds.coldStartsMin, I1_COLD_START_MIN_STARTS);
assert.equal(manifest.samplePlan.coldStarts, I1_COLD_START_MIN_STARTS);
assert.equal(manifest.samplePlan.independent, true);

const helpText = usage();
assert.match(helpText, /--out=<dir>/);
assert.match(helpText, /--starts=<n>/);
assert.match(helpText, /--old-root=<dir>/);
assert.match(helpText, /--chrome=<path>/);
assert.match(helpText, /--debug-port=<n>/);
assert.match(helpText, /5181/);
assert.match(helpText, /8765/);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-cold-test-"));
try {
  const outDir = path.join(tmp, "evidence");
  const oldDir = path.join(tmp, "old-root");
  fs.mkdirSync(oldDir, { recursive: true });
  const chrome = process.execPath;

  const defaults = parseArgs([`--out=${outDir}`, `--chrome=${chrome}`], {});
  assert.equal(defaults.out, path.resolve(outDir));
  assert.equal(defaults.root, repoRoot);
  assert.equal(defaults.oldRoot, null);
  assert.equal(defaults.chrome, path.resolve(chrome));
  assert.equal(defaults.starts, 10);
  assert.equal(defaults.width, 2560);
  assert.equal(defaults.height, 1440);
  assert.equal(defaults.timeoutMs, 180000);
  assert.equal(defaults.pollMs, 50);
  assert.equal(defaults.debugPort, 9421);
  assert.equal(defaults.help, false);

  const explicit = parseArgs([
    "--out",
    outDir,
    "--root",
    repoRoot,
    "--old-root",
    oldDir,
    "--chrome",
    chrome,
    "--starts=12",
    "--width",
    "1920",
    "--height=1080",
    "--timeout=90000",
    "--poll=25",
    "--debug-port",
    "9430",
  ], {});
  assert.equal(explicit.out, path.resolve(outDir));
  assert.equal(explicit.root, path.resolve(repoRoot));
  assert.equal(explicit.oldRoot, path.resolve(oldDir));
  assert.equal(explicit.starts, 12);
  assert.equal(explicit.width, 1920);
  assert.equal(explicit.height, 1080);
  assert.equal(explicit.timeoutMs, 90000);
  assert.equal(explicit.pollMs, 25);
  assert.equal(explicit.debugPort, 9430);

  const envOld = parseArgs([`--out=${outDir}`, `--chrome=${chrome}`], { ZEROS_I1_OLD_ROOT: oldDir });
  assert.equal(envOld.oldRoot, path.resolve(oldDir));
  const envChrome = parseArgs([`--out=${outDir}`], { ZEROS_I1_CHROME: chrome });
  assert.equal(envChrome.chrome, path.resolve(chrome));

  const helpOption = parseArgs(["--help"], {});
  assert.equal(helpOption.help, true);
  assert.equal(helpOption.out, null);

  const baseArgs = [`--out=${outDir}`, `--chrome=${chrome}`];
  assert.throws(() => parseArgs([`--chrome=${chrome}`], {}), /--out=<dir> is required/);
  assert.throws(() => parseArgs([...baseArgs, "--bogus=1"], {}), /unknown option/);
  assert.throws(() => parseArgs([...baseArgs, "--starts"], {}), /--starts requires a value/);
  assert.throws(() => parseArgs([...baseArgs, "--starts=0"], {}), /--starts must be a positive integer/);
  assert.throws(() => parseArgs([...baseArgs, "--starts=10.5"], {}), /--starts must be a positive integer/);
  assert.throws(() => parseArgs([...baseArgs, "--width=639"], {}), /--width must be an integer/);
  assert.throws(() => parseArgs([...baseArgs, "--width=2561"], {}), /--width must be an integer/);
  assert.throws(() => parseArgs([...baseArgs, "--height=479"], {}), /--height must be an integer/);
  assert.throws(() => parseArgs([...baseArgs, "--height=1601"], {}), /--height must be an integer/);
  assert.throws(() => parseArgs([...baseArgs, "--timeout=0"], {}), /--timeout must be a positive integer/);
  assert.throws(() => parseArgs([...baseArgs, "--poll=4"], {}), /--poll must be an integer/);
  assert.throws(() => parseArgs([...baseArgs, "--poll=5001"], {}), /--poll must be an integer/);
  assert.throws(() => parseArgs([...baseArgs, "--debug-port=5181"], {}), /collides with fixed NAS\/preview port/);
  assert.throws(() => parseArgs([...baseArgs, "--debug-port=8765"], {}), /collides with fixed NAS\/preview port/);
  assert.throws(() => parseArgs([...baseArgs, "--debug-port=5173"], {}), /forbidden preview port 5173/);
  assert.throws(() => parseArgs([...baseArgs, "--debug-port=80"], {}), /valid TCP port/);
  assert.throws(() => parseArgs([`--out=${outDir}`], {}), /chrome executable not found/);

  const plan = planColdStarts(defaults);
  assert.equal(plan.schema, I1_COLD_START_PLAN_SCHEMA);
  assert.equal(plan.mode, "new");
  assert.equal(plan.root, repoRoot);
  assert.equal(plan.oldRoot, null);
  assert.equal(plan.oldRootRole, null);
  assert.equal(plan.starts, 10);
  assert.equal(plan.minimumStarts, 10);
  assert.equal(plan.debugPort, 9421);
  assert.deepEqual(plan.fixedPorts, { preview: 5181, nas: 8765, forbiddenPreview: 5173 });
  assert.deepEqual(plan.trace, { debugFlag: 0, mode: "status-only" });
  assert.deepEqual(plan.display, { width: 2560, height: 1440, flagBytes: 5, flagHex: "000aa00501", mode: "auto" });
  assert.deepEqual(plan.order, Array(10).fill("new"));
  assert.equal(plan.slots.length, 10);
  assert.deepEqual(plan.slots.map((slot) => slot.start), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(plan.slots.map((slot) => slot.profilePrefix), [
    "zeros-i1-cold-01-",
    "zeros-i1-cold-02-",
    "zeros-i1-cold-03-",
    "zeros-i1-cold-04-",
    "zeros-i1-cold-05-",
    "zeros-i1-cold-06-",
    "zeros-i1-cold-07-",
    "zeros-i1-cold-08-",
    "zeros-i1-cold-09-",
    "zeros-i1-cold-10-",
  ]);
  assert.equal(new Set(plan.slots.map((slot) => slot.profilePrefix)).size, 10);
  assert.ok(plan.slots.every((slot) => slot.variant === "new" && slot.root === repoRoot));
  assert.equal(plan.environmentPolicy.singleNasInstance, true);
  assert.equal(plan.environmentPolicy.singleViteInstance, true);
  assert.equal(plan.environmentPolicy.freshChromeProfilePerStart, true);
  assert.equal(plan.environmentPolicy.freshChromeProcessPerStart, true);
  assert.equal(plan.environmentPolicy.headedChromeForeground, true);
  assert.equal(plan.environmentPolicy.restoreBootDebugAndDisplayBytes, true);

  const fixedPlan = planColdStarts(explicit);
  assert.equal(fixedPlan.starts, 12);
  assert.equal(fixedPlan.oldRoot, path.resolve(oldDir));
  assert.equal(fixedPlan.oldRootRole, "provenance-metadata-only");
  assert.deepEqual(fixedPlan.display, { width: 1920, height: 1080, flagBytes: 4, flagHex: "80073804", mode: "fixed" });
  assert.equal(fixedPlan.slots.length, 12);
  assert.equal(fixedPlan.slots[11].start, 12);
  assert.equal(fixedPlan.slots[11].profilePrefix, "zeros-i1-cold-12-");

  const starts = Array.from({ length: 10 }, (_, index) => ({
    start: index + 1,
    status: "ok",
    timeOriginToPromptMs: (index + 1) * 10,
    hostSpawnToPromptMs: (index + 1) * 10 + 100,
    hostSpawnToTimeOriginMs: 90,
  }));
  const summary = summarizeColdStarts(starts, 10);
  assert.equal(summary.startsRequested, 10);
  assert.equal(summary.startsCompleted, 10);
  assert.equal(summary.validCount, 10);
  assert.equal(summary.failedCount, 0);
  assert.equal(summary.validStartsMetMinimum, true);
  assert.deepEqual(summary.pageTimeOriginToPromptMs, {
    count: 10,
    min: 10,
    p50: 50,
    p95: 100,
    p99: 100,
    max: 100,
    mean: 55,
  });
  assert.deepEqual(summary.hostSpawnToPromptMs, {
    count: 10,
    min: 110,
    p50: 150,
    p95: 200,
    p99: 200,
    max: 200,
    mean: 155,
  });
  assert.deepEqual(summary.hostSpawnToTimeOriginMs, {
    count: 10,
    min: 90,
    p50: 90,
    p95: 90,
    p99: 90,
    max: 90,
    mean: 90,
  });

  const twenty = Array.from({ length: 20 }, (_, index) => ({
    start: index + 1,
    status: "ok",
    timeOriginToPromptMs: index + 1,
    hostSpawnToPromptMs: index + 101,
    hostSpawnToTimeOriginMs: 100,
  }));
  const twentySummary = summarizeColdStarts(twenty, 20);
  assert.equal(twentySummary.pageTimeOriginToPromptMs.p50, 10);
  assert.equal(twentySummary.pageTimeOriginToPromptMs.p95, 19);
  assert.equal(twentySummary.pageTimeOriginToPromptMs.p99, 20);
  assert.equal(twentySummary.pageTimeOriginToPromptMs.max, 20);
  assert.equal(twentySummary.pageTimeOriginToPromptMs.mean, 10.5);

  const mixed = [
    ...starts.slice(0, 8),
    { start: 9, status: "timeout", timeOriginToPromptMs: null, hostSpawnToPromptMs: null, hostSpawnToTimeOriginMs: null },
    { start: 10, status: "invalid", timeOriginToPromptMs: NaN, hostSpawnToPromptMs: NaN, hostSpawnToTimeOriginMs: NaN },
    { start: 11, status: "ok", timeOriginToPromptMs: 80, hostSpawnToPromptMs: 180, hostSpawnToTimeOriginMs: 100 },
  ];
  const mixedSummary = summarizeColdStarts(mixed, 11);
  assert.equal(mixedSummary.startsCompleted, 11);
  assert.equal(mixedSummary.validCount, 9);
  assert.equal(mixedSummary.failedCount, 2);
  assert.equal(mixedSummary.validStartsMetMinimum, false);
  assert.equal(mixedSummary.pageTimeOriginToPromptMs.count, 9);
  assert.equal(mixedSummary.pageTimeOriginToPromptMs.p50, 50);

  const emptySummary = summarizeColdStarts([], 10);
  assert.equal(emptySummary.validCount, 0);
  assert.equal(emptySummary.pageTimeOriginToPromptMs, null);
  assert.equal(emptySummary.hostSpawnToPromptMs, null);
  assert.equal(emptySummary.validStartsMetMinimum, false);

  const sumsDir = path.join(tmp, "sums");
  fs.mkdirSync(path.join(sumsDir, "process-logs"), { recursive: true });
  fs.writeFileSync(path.join(sumsDir, "report.json"), "{\"schema\":\"cold-start\"}\n", "utf8");
  fs.writeFileSync(path.join(sumsDir, "notes.md"), "# 冷启动 probe\n", "utf8");
  fs.writeFileSync(path.join(sumsDir, "process-logs", "nas.log"), "ZNP2 NAS\n", "utf8");
  const sumsCount = writeSha256Sums(sumsDir);
  assert.equal(sumsCount, 3);
  const sumsText = fs.readFileSync(path.join(sumsDir, "SHA256SUMS"), "utf8");
  assert.equal(sumsText.includes("\u0000"), false);
  const sumsLines = sumsText.trim().split(/\r?\n/);
  assert.equal(sumsLines.length, 3);
  assert.deepEqual(sumsLines.map((line) => line.split("  ")[1]).sort(), ["notes.md", "process-logs/nas.log", "report.json"]);
  for (const line of sumsLines) {
    const [hash, rel] = line.split("  ");
    const expected = crypto.createHash("sha256").update(fs.readFileSync(path.join(sumsDir, ...rel.split("/")))).digest("hex");
    assert.equal(hash, expected);
  }

  const nulDir = path.join(tmp, "nul");
  fs.mkdirSync(nulDir, { recursive: true });
  fs.writeFileSync(path.join(nulDir, "bad.bin"), Buffer.from([0x61, 0x00, 0x62]));
  assert.throws(() => writeSha256Sums(nulDir), /evidence file contains NUL/);
  assert.equal(fs.existsSync(path.join(nulDir, "SHA256SUMS")), false);

  const helpRun = spawnSync(process.execPath, [script, "--help"], {
    cwd: here,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(helpRun.status, 0, helpRun.stderr);
  assert.ok(helpRun.stdout.includes("--out=<dir>"));
  assert.ok(helpRun.stdout.includes("--starts=<n>"));

  const missingOutRun = spawnSync(process.execPath, [script], {
    cwd: here,
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(missingOutRun.status, 2);
  assert.match(missingOutRun.stderr, /--out=<dir> is required/);
  assert.ok(missingOutRun.stderr.includes("Usage: node Toolchain/i1-cold-start-probe.mjs"));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("i1-cold-start-probe: args/plan metadata/nearest-rank summary/SHA256SUMS contract tests ok");
