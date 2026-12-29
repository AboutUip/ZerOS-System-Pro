/**
 * I1 line-99 storage-random-sizes probe contract tests.
 *
 * No browser/Vite/NAS/Chrome/server is launched and no fixed port is touched.
 * Small temporary fixtures are <= 1 MiB and are removed in finally; the sealed
 * old root is inspected read-only.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  I1_STORAGE_RANDOM_COLD_BASIS,
  I1_STORAGE_RANDOM_FIXED_PORTS,
  I1_STORAGE_RANDOM_FIXTURE_SPECS,
  I1_STORAGE_RANDOM_GATES,
  I1_STORAGE_RANDOM_HOT_BASIS,
  I1_STORAGE_RANDOM_MODE_DEFINITIONS,
  I1_STORAGE_RANDOM_MODES,
  I1_STORAGE_RANDOM_PLAN_SCHEMA,
  I1_STORAGE_RANDOM_PROFILES,
  I1_STORAGE_RANDOM_SCHEMA,
  I1_STORAGE_RANDOM_SIZES_MIB,
  aggregateCellReports,
  analyzeRandomBuffer,
  analyzeRandomFile,
  auditZeroThroughputPlaceholders,
  buildDryRunReport,
  buildModeCoverage,
  buildStorageRandomPlan,
  cleanupStagedFixtures,
  deterministicRandomFixtureMetadata,
  generateDeterministicRandomFixture,
  hashDeterministicRandomFixture,
  pageInstallExpression,
  parseArgs,
  resolveStorageSelection,
  stageFixtures,
  statsOfSamples,
  summarizeSamples,
  usage,
  verifySampleInventory,
  writeSha256Sums,
} from "./i1-storage-random-probe.mjs";
import { getWorkloadById } from "./i1-workload-manifest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "i1-storage-random-probe.mjs");
const repoRoot = path.resolve(here, "..");
const oldRoot = process.env.ZEROS_I1_OLD_ROOT ?? path.join(repoRoot, "old-root-placeholder");
const oldFixtureDir = path.join(oldRoot, "ZerOS-PRO", "Hardware", "Nas", "Root", "temp", "test");

function sha256FileStream(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/* manifest and schema constants */
{
  const manifest = getWorkloadById("storage-random-sizes");
  assert.ok(manifest, "storage-random-sizes manifest item must exist");
  assert.equal(manifest.kind, "hot");
  assert.equal(manifest.metric, "throughput-mib-s");
  assert.deepEqual(manifest.load.sizesMiB, [1, 16, 64, 512]);
  assert.deepEqual(manifest.load.modes, ["cold", "hot", "read", "write", "bidirectional"]);
  assert.equal(manifest.samplePlan.profile, "hot");
  assert.equal(manifest.samplePlan.hotRounds, 5);
  assert.equal(manifest.samplePlan.warmupPerRound, 5);
  assert.equal(manifest.samplePlan.scoredPerRound, 30);
  assert.equal(manifest.thresholds.reportAllSizesAndModes, true);
  assert.equal(manifest.thresholds.zeroThroughputPlaceholderAllowed, false);

  assert.equal(I1_STORAGE_RANDOM_SCHEMA, "zeros.zap-rewrite.i1-storage-random-probe/1");
  assert.equal(I1_STORAGE_RANDOM_PLAN_SCHEMA, "zeros.zap-rewrite.i1-storage-random-plan/1");
  assert.deepEqual({ ...I1_STORAGE_RANDOM_FIXED_PORTS }, { preview: 5181, nas: 8765, forbiddenPreview: 5173 });
  assert.deepEqual([...I1_STORAGE_RANDOM_SIZES_MIB], [1, 16, 64, 512]);
  assert.deepEqual([...I1_STORAGE_RANDOM_MODES], ["cold", "hot", "read", "write", "bidirectional"]);
  assert.deepEqual({ ...I1_STORAGE_RANDOM_GATES }, { hotRoundsMin: 5, warmupPerRoundMin: 5, scoredPerRoundMin: 30 });
  assert.deepEqual({ ...I1_STORAGE_RANDOM_PROFILES.hot }, { rounds: 5, warmup: 5, scored: 30 });
  assert.deepEqual({ ...I1_STORAGE_RANDOM_PROFILES.single }, { rounds: 1, warmup: 0, scored: 1 });
  assert.equal(I1_STORAGE_RANDOM_HOT_BASIS.cacheDropAttempted, false);
  assert.equal(I1_STORAGE_RANDOM_COLD_BASIS.supported, false);
  assert.equal(I1_STORAGE_RANDOM_COLD_BASIS.guaranteed, false);
  assert.equal(I1_STORAGE_RANDOM_COLD_BASIS.code, "cold-cache-drop-unavailable");
  assert.match(I1_STORAGE_RANDOM_COLD_BASIS.procedure, /cache/i);
  assert.match(I1_STORAGE_RANDOM_COLD_BASIS.limitation, /cold/i);
  assert.match(I1_STORAGE_RANDOM_MODE_DEFINITIONS.read.commandTemplate, /dd if=\/temp\/test\/rand-\{size\}m\.bin of=\/dev\/null bs=1m status=none/);
  assert.match(I1_STORAGE_RANDOM_MODE_DEFINITIONS.write.commandTemplate, /dd if=\/dev\/urandom of=\/tmp\/i1-storage-random-write-\{size\}m\.bin/);
  assert.match(I1_STORAGE_RANDOM_MODE_DEFINITIONS.bidirectional.commandTemplate, /cp \/temp\/test\/rand-\{size\}m\.bin \/tmp\/i1-storage-random-copy-\{size\}m\.bin/);

  assert.equal(I1_STORAGE_RANDOM_FIXTURE_SPECS.length, 4);
  const bySize = Object.fromEntries(I1_STORAGE_RANDOM_FIXTURE_SPECS.map((spec) => [spec.sizeMiB, spec]));
  assert.equal(bySize[1].sha256, undefined);
  assert.equal(bySize[1].oldExpectedSha256, "d26b9f0828affb171e7492e320cc2d83565c7bf71cc4bc36fd79db855208f915");
  assert.equal(bySize[16].oldExpectedSha256, "3a74161f6f305011915fa74d9c3eb953210aceba35502d7897e8c5a416f78fc1");
  assert.equal(bySize[64].oldExpectedSha256, "2bbc65b09ce64cfbdf44fc5c0d415b4aa563e62ff0d5fd34702a9680ef6ffb23");
  assert.equal(bySize[512].source, "deterministic-generated");
  assert.equal(bySize[512].oldExpectedSha256, null);
  assert.equal(bySize[512].guestPath, "/temp/test/rand-512m.bin");
  assert.equal(bySize[512].generator.seed, "zeros-i1-storage-random-512m-v1");
  const meta = deterministicRandomFixtureMetadata();
  assert.equal(meta.algorithm, "aes-256-ctr zero stream (key/iv derived by SHA-256 from fixed seed)");
  assert.match(meta.keySha256, /^[0-9a-f]{64}$/);
  assert.match(meta.ivSha256, /^[0-9a-f]{64}$/);
}

/* sealed old-root fixtures: actual SHA-256/randomness, 512 MiB absent; read-only */
if (fs.existsSync(oldFixtureDir)) {
  for (const spec of I1_STORAGE_RANDOM_FIXTURE_SPECS) {
    if (spec.source !== "sealed-old-fixture") continue;
    const file = path.join(oldFixtureDir, spec.name);
    assert.ok(fs.existsSync(file), `sealed old fixture must exist: ${file}`);
    assert.equal(fs.statSync(file).size, spec.bytes);
    assert.equal(sha256FileStream(file), spec.oldExpectedSha256, `actual SHA-256 for ${spec.name}`);
  }
  const oldOneMeg = path.join(oldFixtureDir, "rand-1m.bin");
  const analysis = analyzeRandomFile(oldOneMeg);
  assert.equal(analysis.randomOk, true, `old rand-1m.bin randomness: ${analysis.randomReasons.join("; ")}`);
  assert.equal(analysis.distinctBytes, 256);
  assert.ok(analysis.chiSquare < 500);
  assert.ok(analysis.gzipRatio > 0.98);
  assert.equal(fs.existsSync(path.join(oldFixtureDir, "rand-512m.bin")), false, "512 MiB fixture must be absent in sealed old root");
  const oldRootVersion = fs.existsSync(path.join(oldRoot, "VERSION")) ? fs.readFileSync(path.join(oldRoot, "VERSION"), "utf8").trim() : null;
  assert.equal(oldRootVersion, "1.0.0");
}

/* CLI parsing and usage */
{
  const help = usage();
  for (const needle of [
    "--out=<dir>", "--old-root=<dir>", "--variants=old,new", "--profile=hot|single", "--sizes=<list>",
    "--modes=<list>", "--plan-only", "--dry-run", "--debug-port=<n>", "--timeout=<ms>", "5181", "8765", "5173",
    "cold-cache-drop-unavailable", "SHA256SUMS",
  ]) assert.ok(help.includes(needle), `usage mentions ${needle}`);

  const parsed = parseArgs(["--out=tmp-out", "--chrome=" + process.execPath], {});
  assert.equal(parsed.out, path.resolve("tmp-out"));
  assert.equal(parsed.root, repoRoot);
  assert.equal(parsed.oldRoot, null);
  assert.equal(parsed.profile, "hot");
  assert.equal(parsed.rounds, 5);
  assert.equal(parsed.warmup, 5);
  assert.equal(parsed.scored, 30);
  assert.deepEqual(parsed.sizes, [1, 16, 64, 512]);
  assert.deepEqual(parsed.modes, ["cold", "hot", "read", "write", "bidirectional"]);
  assert.deepEqual(parsed.variants, ["new"]);
  assert.equal(parsed.first, "old");
  assert.equal(parsed.width, 1280);
  assert.equal(parsed.height, 720);
  assert.equal(parsed.debugPort, 9421);
  assert.equal(parsed.timeoutMs, 300000);
  assert.equal(parsed.preEnterDelayMs, 120);
  assert.equal(parsed.planOnly, false);
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.help, false);

  const explicit = parseArgs([
    "--out", "tmp-out2",
    "--plan-only",
    "--root", repoRoot,
    "--old-root", oldRoot,
    "--variants=old,new",
    "--first=new",
    "--profile=single",
    "--rounds=2",
    "--warmup=1",
    "--scored=3",
    "--sizes=16,1",
    "--modes=hot,read",
    "--width=1920",
    "--height=1080",
    "--timeout=90000",
    "--key-delay=0",
    "--pre-enter-delay=0",
    "--limit-runs=2",
    "--generated-at=2026-12-22T00:00:00.000Z",
    "--debug-port=9430",
  ], {});
  assert.equal(explicit.root, path.resolve(repoRoot));
  assert.equal(explicit.oldRoot, path.resolve(oldRoot));
  assert.deepEqual(explicit.variants, ["old", "new"]);
  assert.equal(explicit.first, "new");
  assert.deepEqual(explicit.sizes, [1, 16]);
  assert.deepEqual(explicit.modes, ["hot", "read"]);
  assert.equal(explicit.rounds, 2);
  assert.equal(explicit.warmup, 1);
  assert.equal(explicit.scored, 3);
  assert.equal(explicit.width, 1920);
  assert.equal(explicit.height, 1080);
  assert.equal(explicit.timeoutMs, 90000);
  assert.equal(explicit.limitRuns, 2);
  assert.equal(explicit.generatedAt, "2026-12-22T00:00:00.000Z");
  assert.equal(explicit.debugPort, 9430);

  const envParsed = parseArgs(["--out=tmp-env", "--plan-only", "--variants=new"], { ZEROS_I1_OLD_ROOT: oldRoot, ZEROS_I1_CHROME: process.execPath });
  assert.equal(envParsed.oldRoot, path.resolve(oldRoot));
  assert.equal(envParsed.chrome, path.resolve(process.execPath));
  assert.equal(parseArgs(["--help"], {}).help, true);

  assert.throws(() => parseArgs(["--chrome=" + process.execPath], {}), /--out=<dir> is required/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--bogus=1"], {}), /unknown option/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--sizes"], {}), /--sizes requires a value/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--profile=bogus"], {}), /--profile/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--first=sideways"], {}), /--first must be old or new/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--variants=old,old"], {}), /--variants/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--variants=sideways"], {}), /--variants/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--rounds=0"], {}), /--rounds/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--warmup=-1"], {}), /--warmup/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--scored=0"], {}), /--scored/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--sizes=2"], {}), /--sizes/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--sizes=1,1"], {}), /duplicate/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--modes=bogus"], {}), /--modes/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--modes=read,read"], {}), /duplicate/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--width=639"], {}), /--width/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--width=2049"], {}), /--width/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--height=479"], {}), /--height/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--height=2049"], {}), /--height/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--debug-port=5181"], {}), /collides/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--debug-port=8765"], {}), /collides/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--debug-port=5173"], {}), /collides/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--debug-port=80"], {}), /valid TCP port/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--timeout=0"], {}), /--timeout/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--limit-runs=0"], {}), /--limit-runs/);
  assert.throws(() => parseArgs(["--out=x", "--plan-only", "--generated-at=not-a-date"], {}), /--generated-at/);
  assert.throws(() => parseArgs(["--out=x"], { ZEROS_I1_CHROME: "", ProgramFiles: "", "ProgramFiles(x86)": "", LOCALAPPDATA: "" }), /chrome executable not found/);
  assert.throws(() => parseArgs(["--out=x", "--chrome=" + process.execPath, "--variants=old"], {}), /--old-root=<dir>/);
  assert.throws(() => parseArgs(["--out=x", "--chrome=" + process.execPath, "--old-root=does-not-exist", "--variants=old"], {}), /--old-root does not exist/);
}

/* plan generation: hot default, single/subset, old/new alternation, cold refusal */
{
  const hot = buildStorageRandomPlan({
    sizes: I1_STORAGE_RANDOM_SIZES_MIB,
    modes: I1_STORAGE_RANDOM_MODES,
    variants: ["old", "new"],
    first: "old",
    profile: "hot",
    width: 1280,
    height: 720,
    generatedAt: "2026-12-22T00:00:00.000Z",
  });
  assert.equal(hot.schema, I1_STORAGE_RANDOM_PLAN_SCHEMA);
  assert.equal(hot.workloadId, "storage-random-sizes");
  assert.equal(hot.rounds, 5);
  assert.equal(hot.warmup, 5);
  assert.equal(hot.scored, 30);
  assert.equal(hot.runs.length, 10);
  assert.deepEqual(hot.runs.map((run) => run.variant), ["old", "new", "old", "new", "old", "new", "old", "new", "old", "new"]);
  assert.deepEqual(hot.runs.map((run) => run.round), [1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  assert.ok(hot.runs.every((run) => run.warmup === 5 && run.scored === 30));
  assert.equal(hot.hotCells.length, 12);
  assert.equal(hot.coldCells.length, 12);
  assert.equal(hot.cells.length, 24);
  assert.equal(hot.totalPlannedSamples, 10 * 12 * 35);
  assert.equal(hot.totalPlannedVerifications, 10 * 12);
  assert.equal(hot.gates.hotProfileSatisfied, true);
  assert.equal(hot.gates.completeSizeSelection, true);
  assert.equal(hot.gates.completeModeSelection, true);
  assert.equal(hot.gates.bothVariantsSelected, true);
  assert.deepEqual(hot.fixedPorts, { preview: 5181, nas: 8765, forbiddenPreview: 5173 });
  assert.equal(hot.trace.debugFlag, 0);
  assert.equal(hot.trace.mode, "status-only");
  assert.deepEqual(hot.display, { width: 1280, height: 720, flagBytes: 4, flagHex: "0005d002", mode: "fixed", maxDimension: 2048 });
  assert.ok(hot.cells.every((cell) => cell.cacheState === "cold" ? cell.supported === false && cell.command === null && cell.basis.code === "cold-cache-drop-unavailable" : cell.supported === true && typeof cell.command === "string"));
  const readCell = hot.hotCells.find((cell) => cell.sizeMiB === 16 && cell.direction === "read");
  assert.equal(readCell.command, "dd if=/temp/test/rand-16m.bin of=/dev/null bs=1m status=none");
  const writeCell = hot.hotCells.find((cell) => cell.sizeMiB === 64 && cell.direction === "write");
  assert.equal(writeCell.command, "dd if=/dev/urandom of=/tmp/i1-storage-random-write-64m.bin bs=1m count=64 status=none");
  const copyCell = hot.hotCells.find((cell) => cell.sizeMiB === 512 && cell.direction === "bidirectional");
  assert.equal(copyCell.command, "cp /temp/test/rand-512m.bin /tmp/i1-storage-random-copy-512m.bin");
  assert.equal(copyCell.destinationGuest, "/tmp/i1-storage-random-copy-512m.bin");

  const singleNew = buildStorageRandomPlan({
    sizes: I1_STORAGE_RANDOM_SIZES_MIB,
    modes: I1_STORAGE_RANDOM_MODES,
    variants: ["new"],
    first: "old",
    profile: "single",
    generatedAt: "2026-12-22T00:00:00.000Z",
  });
  assert.equal(singleNew.rounds, 1);
  assert.equal(singleNew.warmup, 0);
  assert.equal(singleNew.scored, 1);
  assert.deepEqual(singleNew.runs.map((run) => run.variant), ["new"]);
  assert.equal(singleNew.gates.hotProfileSatisfied, false);
  assert.equal(singleNew.totalPlannedSamples, 12);

  const subset = buildStorageRandomPlan({
    sizes: [1],
    modes: ["hot", "read"],
    variants: ["old", "new"],
    first: "new",
    profile: "single",
    generatedAt: "2026-12-22T00:00:00.000Z",
  });
  assert.deepEqual(subset.selection.sizesMiB, [1]);
  assert.deepEqual(subset.selection.modes, ["hot", "read"]);
  assert.deepEqual(subset.selection.directions, ["read"]);
  assert.equal(subset.selection.includeHot, true);
  assert.equal(subset.selection.includeCold, false);
  assert.equal(subset.hotCells.length, 1);
  assert.equal(subset.coldCells.length, 0);
  assert.deepEqual(subset.runs.map((run) => `${String(run.round)}:${run.variant}`), ["1:new", "1:old"]);
  assert.equal(subset.runs.length, 2);
  assert.equal(subset.totalPlannedSamples, 2);
  assert.equal(subset.gates.completeSizeSelection, false);
  assert.equal(subset.gates.completeModeSelection, false);

  const coldOnly = buildStorageRandomPlan({
    sizes: [1],
    modes: ["cold"],
    variants: ["new"],
    profile: "single",
  });
  assert.equal(coldOnly.selection.includeHot, false);
  assert.equal(coldOnly.selection.includeCold, true);
  assert.equal(coldOnly.selection.directions.length, 3);
  assert.equal(coldOnly.hotCells.length, 0);
  assert.equal(coldOnly.coldCells.length, 3);
  assert.equal(coldOnly.totalPlannedSamples, 0);

  assert.deepEqual(resolveStorageSelection([1, 512], ["cold"]), {
    sizesMiB: [1, 512],
    modes: ["cold"],
    directions: ["read", "write", "bidirectional"],
    includeHot: false,
    includeCold: true,
    cacheStates: ["cold"],
    completeSizes: false,
    completeModes: false,
    completeDirections: true,
  });
}

/* statistics and nearest-rank */
{
  assert.equal(summarizeSamples([]), null);
  assert.deepEqual(summarizeSamples([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), {
    count: 10, min: 1, p50: 5, p95: 10, p99: 10, max: 10, mean: 5.5,
  });
  const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
  const stats = summarizeSamples(hundred);
  assert.equal(stats.p50, 50);
  assert.equal(stats.p95, 95);
  assert.equal(stats.p99, 99);
  assert.equal(stats.max, 100);
  assert.throws(() => summarizeSamples([1, Number.NaN]), /finite/);
  const mixed = statsOfSamples([
    { status: "ok", value: 12 },
    { status: "timeout", value: null },
    { status: "invalid", value: 5 },
    { status: "missing" },
  ], "value", { requirePositive: true });
  assert.equal(mixed.sampleCount, 4);
  assert.equal(mixed.validCount, 1);
  assert.equal(mixed.nonOkCount, 3);
  assert.equal(mixed.stats.max, 12);
  assert.equal(statsOfSamples([{ status: "timeout" }, { status: "missing" }], "value").stats, null);
}

/* deterministic generator and randomness analysis (small temp files only) */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-storage-random-gen-"));
  try {
    const bytes = 256 * 1024;
    const fileA = path.join(tmp, "a.bin");
    const fileB = path.join(tmp, "b.bin");
    const fileC = path.join(tmp, "c.bin");
    const genA = generateDeterministicRandomFixture(fileA, bytes, "unit-seed");
    const genB = generateDeterministicRandomFixture(fileB, bytes, "unit-seed");
    const genC = generateDeterministicRandomFixture(fileC, bytes, "other-seed");
    assert.equal(genA.bytes, bytes);
    assert.equal(genA.sha256, genB.sha256, "same seed must reproduce identical fixture bytes");
    assert.notEqual(genA.sha256, genC.sha256, "different seed must differ");
    assert.equal(genA.sha256, sha256FileStream(fileA));
    assert.equal(genA.sha256, hashDeterministicRandomFixture(bytes, "unit-seed"));
    assert.notEqual(genA.sha256, hashDeterministicRandomFixture(bytes, "other-seed"));
    assert.equal(genA.randomness.randomOk, true, genA.randomness.randomReasons.join("; "));
    const analysis = analyzeRandomFile(fileA);
    assert.equal(analysis.sha256, genA.sha256);
    assert.equal(analysis.randomOk, true);
    assert.equal(analysis.distinctBytes, 256);
    assert.ok(analysis.gzipRatio > 0.98);
    const zeros = analyzeRandomBuffer(Buffer.alloc(256 * 1024));
    assert.equal(zeros.randomOk, false);
    assert.match(zeros.randomReasons.join("; "), /distinct bytes/);
    assert.throws(() => generateDeterministicRandomFixture(fileA, bytes, "unit-seed"), /EEXIST/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* staging/copy/cleanup on temporary roots (<= 1 MiB copy, cleaned in finally) */
if (fs.existsSync(oldFixtureDir)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-storage-random-stage-"));
  try {
    const fakeRootA = path.join(tmp, "root-a");
    const fakeRootB = path.join(tmp, "root-b");
    fs.mkdirSync(fakeRootA, { recursive: true });
    fs.mkdirSync(fakeRootB, { recursive: true });
    const options = { root: fakeRootA, oldRoot: null, fixtureSource: oldFixtureDir, sizes: [1] };
    const state = stageFixtures(options, [fakeRootA, fakeRootB], [1]);
    assert.equal(state.schema, "zeros.zap-rewrite.i1-storage-random-fixtures/1");
    assert.equal(state.createdFiles.length, 2);
    assert.equal(state.specs[1].sha256, "d26b9f0828affb171e7492e320cc2d83565c7bf71cc4bc36fd79db855208f915");
    assert.equal(state.specs[1].randomness.randomOk, true);
    for (const root of [fakeRootA, fakeRootB]) {
      const target = path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Root", "temp", "test", "rand-1m.bin");
      assert.ok(fs.existsSync(target), `staged fixture exists ${target}`);
      assert.equal(sha256FileStream(target), state.specs[1].sha256);
      assert.equal(fs.statSync(target).size, 1024 * 1024);
    }
    assert.equal(fs.existsSync(path.join(oldFixtureDir, "rand-512m.bin")), false);
    const cleanup = cleanupStagedFixtures(state);
    assert.equal(cleanup.ok, true, JSON.stringify(cleanup.residue));
    assert.equal(cleanup.remainingCreatedFiles.length, 0);
    assert.equal(cleanup.remainingCreatedDirs.length, 0);
    assert.equal(cleanup.snapshotChecks.every((item) => item.ok === true), true);
    assert.equal(cleanup.sourceChecks.every((item) => item.ok === true), true);
    for (const root of [fakeRootA, fakeRootB]) {
      assert.equal(fs.existsSync(path.join(root, "ZerOS-PRO")), false, "created staging directories must be removed");
    }
    assert.equal(fs.existsSync(path.join(oldFixtureDir, "rand-1m.bin")), true);
    assert.equal(sha256FileStream(path.join(oldFixtureDir, "rand-1m.bin")), state.specs[1].sha256);
    assert.equal(cleanupStagedFixtures(null).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* aggregation: collected, old 512 failed with positive maxSuccess, all-fail null, cold refusal */
{
  const plan = buildStorageRandomPlan({
    sizes: [1, 512],
    modes: ["cold", "hot", "read", "write", "bidirectional"],
    variants: ["old"],
    first: "old",
    profile: "single",
    rounds: 1,
    warmup: 0,
    scored: 1,
    generatedAt: "2026-12-22T00:00:00.000Z",
  });
  const hotCells = plan.hotCells;
  const verificationFor = (cell, overrides = {}) => ({
    status: "ok",
    phase: "verify",
    cellId: cell.id,
    direction: cell.direction,
    cacheState: "hot",
    sizeMiB: cell.sizeMiB,
    payloadBytes: cell.payloadBytes,
    effectivePayloadMiB: cell.effectivePayloadMiB,
    round: 1,
    variant: "old",
    slot: 0,
    command: cell.command,
    exitCode: 0,
    expectedExitCode: 0,
    eventComplete: true,
    traceOffClean: true,
    stdout: "",
    stderr: "",
    resultSha256: "same-output-hash",
    destination: cell.direction === "read" ? null : {
      exists: true,
      bytes: cell.bytes,
      sha256: cell.direction === "bidirectional" ? "fixture-sha" : "write-sha",
      sizeOk: true,
      randomOk: true,
      fixtureHashMatch: cell.direction === "bidirectional" ? true : null,
      removed: true,
    },
    correctness: { ok: true, reasons: [] },
    ...overrides,
  });
  const sampleFor = (cell, status, throughput, overrides = {}) => ({
    status,
    phase: "scored",
    cellId: cell.id,
    direction: cell.direction,
    cacheState: "hot",
    sizeMiB: cell.sizeMiB,
    payloadBytes: cell.payloadBytes,
    effectivePayloadMiB: cell.effectivePayloadMiB,
    round: 1,
    variant: "old",
    slot: 0,
    command: cell.command,
    value: status === "ok" ? throughput : null,
    throughputMibS: status === "ok" ? throughput : null,
    durationMs: status === "ok" ? (cell.sizeMiB * 1000) / throughput : null,
    submitToPromptMs: status === "ok" ? (cell.sizeMiB * 1000) / throughput : null,
    totalIoMibPerSec: status === "ok" && cell.direction === "bidirectional" ? throughput * 2 : null,
    exitCode: status === "ok" ? 0 : null,
    expectedExitCode: 0,
    eventComplete: status === "ok",
    traceOffClean: status === "ok",
    stdout: status === "ok" ? "" : null,
    stderr: status === "ok" ? "" : null,
    resultSha256: status === "ok" ? "same-output-hash" : null,
    destination: cell.direction === "read" || status !== "ok" ? null : {
      exists: true,
      bytes: cell.bytes,
      sha256: cell.direction === "bidirectional" ? "fixture-sha" : "write-sha",
      sizeOk: true,
      randomOk: true,
      fixtureHashMatch: cell.direction === "bidirectional" ? true : null,
      removed: true,
    },
    ...(status === "ok" ? {} : { message: status === "timeout" ? "timeout exceeded old 512 MiB limit" : `${status} old 512 MiB failure` }),
    ...overrides,
  });
  const oldOne = Object.fromEntries(hotCells.filter((cell) => cell.sizeMiB === 1).map((cell) => [cell.direction, cell]));
  const old512 = Object.fromEntries(hotCells.filter((cell) => cell.sizeMiB === 512).map((cell) => [cell.direction, cell]));
  const runs = [{
    position: 0,
    round: 1,
    variant: "old",
    verifications: [
      verificationFor(oldOne.read),
      verificationFor(oldOne.write),
      verificationFor(oldOne.bidirectional),
      verificationFor(old512.read, { status: "invalid", correctness: { ok: false, reasons: ["old 512 MiB read unsupported"] }, resultSha256: null }),
      verificationFor(old512.write, { status: "crash", correctness: { ok: false, reasons: ["old 512 MiB write crashed"] }, resultSha256: null }),
      verificationFor(old512.bidirectional, { status: "invalid", correctness: { ok: false, reasons: ["old 512 MiB copy unsupported"] }, resultSha256: null }),
    ],
    samples: [
      sampleFor(oldOne.read, "ok", 10),
      sampleFor(oldOne.write, "ok", 20),
      sampleFor(oldOne.bidirectional, "ok", 30),
      sampleFor(old512.read, "timeout", null),
      sampleFor(old512.write, "crash", null),
      sampleFor(old512.bidirectional, "invalid", null),
    ],
  }];
  const cells = aggregateCellReports(runs, plan);
  assert.equal(cells.length, 12);
  const getCell = (sizeMiB, cache, direction) => cells.find((cell) => cell.sizeMiB === sizeMiB && cell.cacheState === cache && cell.direction === direction);
  const okRead = getCell(1, "hot", "read");
  assert.equal(okRead.status, "collected");
  assert.equal(okRead.ok, true);
  assert.equal(okRead.failure, null);
  assert.equal(okRead.maxSuccess, null);
  assert.equal(okRead.measured.summary.p50, 10);
  assert.equal(okRead.sampleInventory.recordedTotal, 1);
  const okBidir = getCell(1, "hot", "bidirectional");
  assert.equal(okBidir.measured.samples[0].totalIoMibPerSec, 60);

  const failRead = getCell(512, "hot", "read");
  assert.equal(failRead.status, "failed");
  assert.equal(failRead.ok, false);
  assert.equal(failRead.measured, null);
  assert.equal(failRead.failure.kind, "out-of-range");
  assert.match(failRead.failure.message, /old 512 MiB/);
  assert.ok(failRead.maxSuccess.value > 0);
  assert.equal(failRead.maxSuccess.value, 10);
  assert.equal(failRead.maxSuccess.unit, "MiB/s");
  assert.equal(failRead.maxSuccess.load.sizeMiB, 1);
  assert.equal(failRead.maxSuccess.load.direction, "read");
  assert.equal(failRead.sampleInventory.recordedTotal, 1);
  assert.equal(failRead.sampleInventory.missing, 0);

  const failWrite = getCell(512, "hot", "write");
  assert.equal(failWrite.status, "failed");
  assert.equal(failWrite.measured, null);
  assert.ok(failWrite.maxSuccess.value > 0);
  assert.equal(failWrite.maxSuccess.value, 20);
  const failBidir = getCell(512, "hot", "bidirectional");
  assert.equal(failBidir.status, "failed");
  assert.ok(failBidir.maxSuccess.value > 0);
  assert.equal(failBidir.maxSuccess.value, 30);

  for (const sizeMiB of [1, 512]) {
    for (const direction of ["read", "write", "bidirectional"]) {
      const cold = getCell(sizeMiB, "cold", direction);
      assert.equal(cold.status, "failed");
      assert.equal(cold.measured, null);
      assert.equal(cold.maxSuccess, null);
      assert.equal(cold.failure.code, "cold-cache-drop-unavailable");
      assert.match(cold.failure.message, /cold/i);
      assert.equal(cold.sampleInventory.notAttempted, true);
    }
  }
  const coverage = buildModeCoverage(cells, plan);
  assert.equal(coverage.length, 20);
  for (const sizeMiB of [1, 16, 64, 512]) {
    for (const mode of ["cold", "hot", "read", "write", "bidirectional"]) {
      assert.ok(coverage.some((entry) => entry.sizeMiB === sizeMiB && entry.mode === mode), `coverage ${sizeMiB}/${mode}`);
    }
  }
  const coverage512Cold = coverage.find((entry) => entry.sizeMiB === 512 && entry.mode === "cold");
  assert.equal(coverage512Cold.status, "failed");
  assert.equal(coverage512Cold.variants.old.cells.read.failure.code, "cold-cache-drop-unavailable");

  const inventory = verifySampleInventory(runs, plan, { limitRuns: null });
  assert.equal(inventory.ok, true, JSON.stringify(inventory.mismatches));
  assert.equal(inventory.recordedSamples, 6);
  assert.equal(inventory.recordedVerifications, 6);

  const zeroAuditOk = auditZeroThroughputPlaceholders(runs, cells);
  assert.equal(zeroAuditOk.ok, true, JSON.stringify(zeroAuditOk.violations));
  const badRuns = [{ ...runs[0], samples: [...runs[0].samples, { ...sampleFor(oldOne.read, "ok", 10), throughputMibS: 0, value: 0 }] }];
  const zeroAuditBad = auditZeroThroughputPlaceholders(badRuns, cells);
  assert.equal(zeroAuditBad.ok, false);
  assert.ok(zeroAuditBad.violations.some((item) => item.kind === "zero-throughput-placeholder"));
}

/* all-failure cell has error and maxSuccess=null (never zero) */
{
  const plan = buildStorageRandomPlan({
    sizes: [512],
    modes: ["cold", "hot", "read"],
    variants: ["old"],
    profile: "single",
    rounds: 1,
    warmup: 0,
    scored: 1,
  });
  const cell = plan.hotCells[0];
  const runs = [{
    position: 0,
    round: 1,
    variant: "old",
    verifications: [{
      status: "timeout", phase: "verify", cellId: cell.id, direction: "read", cacheState: "hot", sizeMiB: 512,
      round: 1, variant: "old", command: cell.command, exitCode: null, eventComplete: false, traceOffClean: false,
      resultSha256: null, destination: null, correctness: { ok: false, reasons: ["verification timeout"] },
      message: "verification timeout",
    }],
    samples: [{
      status: "timeout", phase: "scored", cellId: cell.id, direction: "read", cacheState: "hot", sizeMiB: 512,
      round: 1, variant: "old", slot: 0, command: cell.command, value: null, throughputMibS: null,
      exitCode: null, eventComplete: false, traceOffClean: false, stdout: null, stderr: null,
      resultSha256: null, destination: null, message: "timeout waiting for prompt",
    }],
  }];
  const cells = aggregateCellReports(runs, plan);
  assert.equal(cells.length, 2);
  const hot = cells.find((item) => item.cacheState === "hot");
  assert.equal(hot.status, "failed");
  assert.equal(hot.measured, null);
  assert.equal(hot.maxSuccess, null);
  assert.match(hot.failure.message, /timeout/);
  assert.equal(auditZeroThroughputPlaceholders(runs, cells).ok, true);
}

/* result hash consistency, sample inventory synthetic (single run ok) */
{
  const plan = buildStorageRandomPlan({ sizes: [1], modes: ["hot", "read"], variants: ["old", "new"], first: "old", profile: "single", rounds: 1, warmup: 0, scored: 1 });
  const cell = plan.hotCells[0];
  const makeRun = (variant, position) => ({
    position,
    round: 1,
    variant,
    verifications: [{ status: "ok", phase: "verify", cellId: cell.id, direction: "read", cacheState: "hot", sizeMiB: 1, round: 1, variant, command: cell.command, exitCode: 0, eventComplete: true, traceOffClean: true, resultSha256: "common-hash", destination: null, correctness: { ok: true, reasons: [] } }],
    samples: [{ status: "ok", phase: "scored", cellId: cell.id, direction: "read", cacheState: "hot", sizeMiB: 1, round: 1, variant, slot: 0, command: cell.command, value: 12, throughputMibS: 12, durationMs: 1000 / 12, exitCode: 0, eventComplete: true, traceOffClean: true, stdout: "", stderr: "", resultSha256: "common-hash", destination: null }],
  });
  const runs = [makeRun("old", 0), makeRun("new", 1)];
  const cells = aggregateCellReports(runs, plan);
  assert.equal(cells.length, 2);
  assert.ok(cells.every((item) => item.status === "collected" && item.measured.summary.p50 === 12));
  assert.equal(verifySampleInventory(runs, plan, { limitRuns: null }).ok, true);
  const hashesOld = new Set(cells[0].verification.perRound.map((item) => item.resultSha256));
  const hashesNew = new Set(cells[1].verification.perRound.map((item) => item.resultSha256));
  assert.deepEqual([...hashesOld], [...hashesNew]);
}

/* dry-run and SHA256SUMS contracts */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-storage-random-dry-"));
  try {
    const options = parseArgs([
      `--out=${path.join(tmp, "out")}`,
      "--root=" + repoRoot,
      "--chrome=" + process.execPath,
      "--dry-run",
      "--sizes=1",
      "--modes=hot,read",
    ], {});
    const report = buildDryRunReport(options);
    assert.equal(report.schema, "zeros.zap-rewrite.i1-storage-random-dry-run/1");
    assert.equal(report.plan.rounds, 5);
    assert.equal(report.checks.coldUnsupportedDocumented, true);
    assert.equal(report.checks.sizesSelectionComplete, false);
    assert.equal(report.coldBasis.code, "cold-cache-drop-unavailable");
    assert.equal(report.fixtures.length, 1);
    assert.equal(report.fixtures[0].sizeMiB, 1);
    assert.equal(report.fixtures[0].source, "sealed-old-fixture");
    const worktreeFixtureDir = path.join(repoRoot, "ZerOS-PRO", "Hardware", "Nas", "Root", "temp", "test");
    const worktreeFixtureDirBefore = fs.existsSync(worktreeFixtureDir);
    assert.equal(fs.existsSync(path.join(tmp, "out")), false, "dry-run report builder must not write files");
    assert.equal(fs.existsSync(worktreeFixtureDir), worktreeFixtureDirBefore, "dry-run must not stage into worktree");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const sumsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-storage-random-sums-"));
  try {
    fs.mkdirSync(path.join(sumsTmp, "process-logs"), { recursive: true });
    fs.writeFileSync(path.join(sumsTmp, "report.json"), "{\"ok\":true}\n", "utf8");
    fs.writeFileSync(path.join(sumsTmp, "notes.md"), "# storage-random probe 证据\n", "utf8");
    fs.writeFileSync(path.join(sumsTmp, "process-logs", "nas.log"), "NAS 8765\n", "utf8");
    const files = writeSha256Sums(sumsTmp);
    assert.deepEqual(files, ["notes.md", "process-logs/nas.log", "report.json"]);
    const sumsText = fs.readFileSync(path.join(sumsTmp, "SHA256SUMS"), "utf8");
    assert.equal(sumsText.includes("\u0000"), false);
    const lines = sumsText.trim().split(/\r?\n/);
    assert.equal(lines.length, 3);
    assert.ok(lines.every((line) => /^[0-9a-f]{64}  /.test(line)));
    assert.ok(!lines.some((line) => line.endsWith("SHA256SUMS")));
    for (const line of lines) {
      const [hash, rel] = line.split("  ");
      const expected = crypto.createHash("sha256").update(fs.readFileSync(path.join(sumsTmp, ...rel.split("/")))).digest("hex");
      assert.equal(hash, expected);
    }
    fs.writeFileSync(path.join(sumsTmp, "bad.bin"), Buffer.from([0x61, 0x00, 0x62]));
    assert.throws(() => writeSha256Sums(sumsTmp), /contains NUL/);
  } finally {
    fs.rmSync(sumsTmp, { recursive: true, force: true });
  }
}

/* page hook expression parses and replaced all placeholders */
{
  const expression = pageInstallExpression();
  assert.ok(expression.includes("__i1StorageRandom"));
  assert.ok(expression.includes("waitPromptState"));
  assert.ok(expression.includes("snapshotCounts"));
  assert.ok(expression.includes("readResult"));
  assert.ok(!/__[A-Z_]+__/.test(expression), "all placeholder constants replaced");
  assert.doesNotThrow(() => new Function(`return (${expression});`), "page install expression must parse");
}

/* CLI plan-only does not require roots/chrome and writes no NUL */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-storage-random-plan-cli-"));
  try {
    const out = path.join(tmp, "out");
    const run = spawnSync(process.execPath, [
      script,
      `--out=${out}`,
      "--plan-only",
      "--variants=old,new",
      "--first=old",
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
    assert.equal(stdout.runs, 10);
    assert.equal(stdout.rounds, 5);
    assert.equal(stdout.warmup, 5);
    assert.equal(stdout.scored, 30);
    assert.equal(stdout.totalPlannedSamples, 4200);
    assert.equal(stdout.hotCells, 12);
    assert.equal(stdout.coldCells, 12);
    assert.equal(stdout.hotProfileSatisfied, true);
    assert.equal(stdout.coldBasis.code, "cold-cache-drop-unavailable");
    const planFile = path.join(out, "plan.json");
    assert.ok(fs.existsSync(planFile));
    const raw = fs.readFileSync(planFile);
    assert.equal(raw.includes(0), false, "plan.json must be UTF-8 without NUL");
    const plan = JSON.parse(raw.toString("utf8"));
    assert.equal(plan.schema, "zeros.zap-rewrite.i1-storage-random-plan/1");
    assert.equal(plan.totalPlannedSamples, 4200);
    assert.equal(plan.totalPlannedVerifications, 120);
    assert.equal(plan.gates.hotProfileSatisfied, true);
    assert.deepEqual(plan.order, ["old", "new"]);
    assert.equal(plan.cells.length, 24);
    assert.ok(!fs.existsSync(path.join(out, "report.json")), "plan-only must not run the probe");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/* CLI help and errors */
{
  const helpRun = spawnSync(process.execPath, [script, "--help"], {
    cwd: path.resolve(here, ".."),
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
  assert.equal(helpRun.status, 0, helpRun.stderr);
  assert.ok(helpRun.stdout.includes("--out=<dir>"));
  assert.ok(helpRun.stdout.includes("--plan-only"));
  assert.ok(helpRun.stdout.includes("cold-cache-drop-unavailable"));

  const missingOut = spawnSync(process.execPath, [script], {
    cwd: path.resolve(here, ".."),
    encoding: "utf8",
    timeout: 30000,
    windowsHide: true,
  });
  assert.notEqual(missingOut.status, 0);
  assert.match(missingOut.stderr, /--out=<dir> is required/);
}

/* CLI dry-run against real roots (no fixtures/flags/ports/browser touched) */
if (fs.existsSync(oldRoot)) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-storage-random-dry-cli-"));
  try {
    const out = path.join(tmp, "out");
    const newFixtureDir = path.join(repoRoot, "ZerOS-PRO", "Hardware", "Nas", "Root", "temp", "test");
    const newFixtureDirBefore = fs.existsSync(newFixtureDir);
    const old512Before = fs.existsSync(path.join(oldFixtureDir, "rand-512m.bin"));
    const run = spawnSync(process.execPath, [
      script,
      `--out=${out}`,
      `--root=${repoRoot}`,
      `--old-root=${oldRoot}`,
      `--chrome=${process.execPath}`,
      "--dry-run",
      "--generated-at=2026-12-22T00:00:00.000Z",
    ], {
      cwd: path.resolve(here, ".."),
      encoding: "utf8",
      timeout: 120000,
      windowsHide: true,
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const report = JSON.parse(run.stdout);
    assert.equal(report.schema, "zeros.zap-rewrite.i1-storage-random-dry-run/1");
    assert.equal(report.ok, true);
    assert.equal(report.checks.rootExists, true);
    assert.equal(report.checks.nasServerPresent, true);
    assert.equal(report.checks.viteCliPresent, true);
    assert.equal(report.checks.chromePresent, true);
    assert.equal(report.checks.fixturesReady, true);
    assert.equal(report.checks.coldUnsupportedDocumented, true);
    assert.equal(report.fixtures.length, 4);
    const size512 = report.fixtures.find((item) => item.sizeMiB === 512);
    assert.equal(size512.source, "deterministic-generated");
    assert.equal(size512.generator.seed, "zeros-i1-storage-random-512m-v1");
    assert.equal(size512.targets.every((target) => target.exists === false && target.ready === true), true);
    const size1 = report.fixtures.find((item) => item.sizeMiB === 1);
    assert.equal(size1.targets.every((target) => target.shaOk === true && target.randomnessOk === true && target.ready === true), true);
    assert.equal(fs.existsSync(path.join(out, "dry-run.json")), true);
    assert.equal(fs.existsSync(path.join(out, "plan.json")), true);
    assert.equal(fs.readFileSync(path.join(out, "dry-run.json")).includes(0), false);
    assert.equal(fs.existsSync(path.join(oldFixtureDir, "rand-512m.bin")), old512Before, "dry-run must not stage 512 MiB into old root");
    assert.equal(fs.existsSync(newFixtureDir), newFixtureDirBefore, "dry-run must not stage into worktree");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("i1-storage-random-probe: manifest/CLI, old/new hot plan, cold refusal, honest maxSuccess, deterministic fixture staging/cleanup, SHA256SUMS and dry-run contract tests ok");
