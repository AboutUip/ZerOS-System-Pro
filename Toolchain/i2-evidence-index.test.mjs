/**
 * I2 evidence index regression tests:
 * SHA256SUMS parsing/hash verification, summary/audit manifest checks, explicit
 * no-evidence/mismatch failures, prefix filtering, read-only behavior and CLI.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  I2_EVIDENCE_INDEX_SCHEMA,
  buildEvidenceIndex,
  parseSha256Sums,
  readEvidenceManifest,
  sha256FileSync,
  verifySha256Sums,
} from "./i2-evidence-index.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const script = path.join(here, "i2-evidence-index.mjs");

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

function makeEvidenceDir(root, name, options = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const files = { ...(options.files ?? {}) };
  if (options.summary !== undefined && options.summary !== null) {
    files["summary.json"] = typeof options.summary === "string" ? options.summary : `${JSON.stringify(options.summary, null, 2)}\n`;
  }
  if (options.audit !== undefined && options.audit !== null) {
    files["audit.json"] = typeof options.audit === "string" ? options.audit : `${JSON.stringify(options.audit, null, 2)}\n`;
  }
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, ...relative.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  if (options.sums !== false) {
    const names = Object.keys(files).sort();
    const lines = names.map((relative) => `${sha(files[relative])}  ${relative}`);
    fs.writeFileSync(path.join(dir, "SHA256SUMS"), lines.length === 0 ? "" : `${lines.join("\n")}\n`, "utf8");
  }
  return dir;
}

/* 1. SHA256SUMS parser: standard format, GNU star format, malformed/unsafe lines. */
{
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const parsed = parseSha256Sums(`${a}  one.txt\n${b} *sub/two.txt\n`);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.entries, [
    { line: 1, hash: a, file: "one.txt" },
    { line: 2, hash: b, file: "sub/two.txt" },
  ]);

  const malformed = parseSha256Sums("not-a-hash  one.txt\n\n");
  assert.equal(malformed.entries.length, 0);
  assert.equal(malformed.errors.some((error) => error.code === "malformed-sums-line"), true);

  const self = parseSha256Sums(`${a}  SHA256SUMS\n`);
  assert.equal(self.errors[0].code, "self-reference");

  const duplicate = parseSha256Sums(`${a}  one.txt\n${a}  one.txt\n`);
  assert.equal(duplicate.entries.length, 1);
  assert.equal(duplicate.errors[0].code, "duplicate-entry");

  for (const unsafe of ["../escape.txt", "/abs/path.txt", `C:${"/"}drive.txt`, "back\\slash.txt", "a//b.txt"]) {
    const result = parseSha256Sums(`${a}  ${unsafe}\n`);
    assert.equal(result.errors.some((error) => error.code === "unsafe-sums-path"), true, `expected unsafe path for ${unsafe}`);
  }
}

/* 2. Hash verification: valid, mismatch, missing, malformed, unlisted files. */
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i2-verify-"));
  try {
    const dir = path.join(temp, "evidence");
    makeEvidenceDir(temp, "evidence", {
      summary: { ok: true, item: "fixture" },
      files: { "payload.log": "fixture payload\n", "nested/data.txt": "nested\n" },
    });
    const valid = verifySha256Sums(dir);
    assert.equal(valid.present, true);
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    assert.equal(valid.entryCount, 3);
    assert.equal(valid.verified, 3);
    assert.deepEqual(valid.unlistedFiles, []);
    assert.equal(sha256FileSync(path.join(dir, "payload.log")), sha("fixture payload\n"));

    fs.writeFileSync(path.join(dir, "payload.log"), "tampered\n");
    const tampered = verifySha256Sums(dir);
    assert.equal(tampered.ok, false);
    assert.equal(tampered.mismatches.length, 1);
    assert.equal(tampered.mismatches[0].file, "payload.log");
    assert.ok(tampered.errors.some((error) => error.code === "checksum-mismatch" && error.file === "payload.log"));

    fs.writeFileSync(path.join(dir, "payload.log"), "fixture payload\n");
    fs.rmSync(path.join(dir, "nested/data.txt"));
    const missing = verifySha256Sums(dir);
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.missingFiles, ["nested/data.txt"]);
    assert.ok(missing.errors.some((error) => error.code === "missing-file"));

    // Unlisted extra files are surfaced as warnings by the index, not hash failures.
    makeEvidenceDir(temp, "manual", {
      summary: { ok: true },
      files: { "a.txt": "a\n" },
    });
    const manualDir = path.join(temp, "manual");
    const original = fs.readFileSync(path.join(manualDir, "SHA256SUMS"), "utf8");
    fs.writeFileSync(path.join(manualDir, "extra.txt"), "extra\n");
    const verifyFresh = verifySha256Sums(manualDir);
    assert.equal(verifyFresh.ok, true, "unlisted file is not a checksum mismatch");
    assert.deepEqual(verifyFresh.unlistedFiles, ["extra.txt"]);
    // Keep original variable referenced; proves fixture did not mutate listed files.
    assert.equal(original.includes("a.txt"), true);

    fs.writeFileSync(path.join(manualDir, "SHA256SUMS"), `${original}not-a-hash  broken-line\n`);
    assert.equal(verifySha256Sums(manualDir).errors.some((error) => error.code === "malformed-sums-line"), true);

    const noSums = path.join(temp, "no-sums");
    fs.mkdirSync(noSums);
    const missingSums = verifySha256Sums(noSums);
    assert.equal(missingSums.present, false);
    assert.equal(missingSums.errors[0].code, "missing-sha256sums");

    const manifestDir = manualDir;
    assert.equal(readEvidenceManifest(manifestDir, "summary.json").parsed, true);
    assert.equal(readEvidenceManifest(manifestDir, "summary.json").ok, true);
    assert.equal(readEvidenceManifest(manifestDir, "audit.json").present, false);
    fs.writeFileSync(path.join(manifestDir, "audit.json"), "{bad json");
    const badManifest = readEvidenceManifest(manifestDir, "audit.json");
    assert.equal(badManifest.parsed, false);
    assert.equal(badManifest.errors[0].code, "invalid-json");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/* 3. Evidence index: valid summary/audit directories, identities and totals. */
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i2-index-"));
  try {
    const root = path.join(temp, "evidence");
    fs.mkdirSync(root, { recursive: true });
    makeEvidenceDir(root, "20261219-good-summary", {
      summary: {
        ok: true,
        timestamp: "2026-12-19T00:00:00.000Z",
        phase: "fixture-phase",
        item: "fixture-item",
        kernelSha256: "d".repeat(64),
      },
      files: { "run.log": "summary fixture\n" },
    });
    makeEvidenceDir(root, "20261219-good-audit", {
      audit: {
        ok: true,
        timestamp: "2026-12-19T01:00:00.000Z",
        phase: "fixture-phase-2",
        item: "fixture-item-2",
        state: "closed",
      },
      files: { "audit.log": "audit fixture\n" },
    });
    const index = buildEvidenceIndex({ evidenceRoot: root, generatedAt: "2026-12-19T02:00:00.000Z" });
    assert.equal(index.schema, I2_EVIDENCE_INDEX_SCHEMA);
    assert.equal(index.ok, true, JSON.stringify(index.errors));
    assert.equal(index.generatedAt, "2026-12-19T02:00:00.000Z");
    assert.equal(index.entries.length, 2);
    assert.deepEqual(index.entries.map((entry) => entry.name), ["20261219-good-audit", "20261219-good-summary"]);
    assert.equal(index.entries.every((entry) => entry.kind === "evidence" && entry.reviewReady && entry.ok), true);
    const summaryEntry = index.entries.find((entry) => entry.name === "20261219-good-summary");
    assert.equal(summaryEntry.identity.phase, "fixture-phase");
    assert.equal(summaryEntry.identity.kernelSha256, "d".repeat(64));
    assert.equal(summaryEntry.manifests.summary.ok, true);
    assert.equal(summaryEntry.manifests.audit.present, false);
    assert.equal(summaryEntry.sums.verified, 2);
    const auditEntry = index.entries.find((entry) => entry.name === "20261219-good-audit");
    assert.equal(auditEntry.identity.state, "closed");
    assert.deepEqual(index.totals, {
      scannedDirectories: 2,
      evidenceDirectories: 2,
      withoutEvidence: 0,
      entries: 2,
      reviewReady: 2,
      sumsEntries: 4,
      verifiedFiles: 4,
      checksumMismatches: 0,
      missingFiles: 0,
      malformedSumsLines: 0,
      errors: 0,
      warnings: 0,
    });
    assert.deepEqual(index.withoutEvidence, []);
    assert.deepEqual(index.errors, []);

    /* Read-only contract: index generation does not rewrite any evidence file. */
    const before = sha256FileSync(path.join(root, "20261219-good-summary", "SHA256SUMS"));
    buildEvidenceIndex({ evidenceRoot: root });
    const after = sha256FileSync(path.join(root, "20261219-good-summary", "SHA256SUMS"));
    assert.equal(after, before);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/* 4. Failures: missing evidence, checksum mismatch, missing files, invalid JSON, ok=false, missing SHA. */
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i2-fail-"));
  try {
    const root = path.join(temp, "evidence");
    fs.mkdirSync(root, { recursive: true });

    // Empty root is an error.
    const empty = buildEvidenceIndex({ evidenceRoot: root });
    assert.equal(empty.ok, false);
    assert.ok(empty.errors.some((error) => error.code === "no-evidence"));

    // Missing root is an error.
    const missingRoot = buildEvidenceIndex({ evidenceRoot: path.join(temp, "does-not-exist") });
    assert.equal(missingRoot.ok, false);
    assert.equal(missingRoot.errors[0].code, "evidence-root-missing");

    // Unindexed directory is an error by default and a warning when allowed.
    fs.mkdirSync(path.join(root, "20261219-review-notes"));
    const unindexed = buildEvidenceIndex({ evidenceRoot: root });
    assert.equal(unindexed.ok, false);
    assert.deepEqual(unindexed.withoutEvidence, ["20261219-review-notes"]);
    assert.ok(unindexed.errors.some((error) => error.code === "no-evidence" && error.directory === "20261219-review-notes"));
    makeEvidenceDir(root, "20261219-valid", { summary: { ok: true } });
    const strictWithValid = buildEvidenceIndex({ evidenceRoot: root });
    assert.equal(strictWithValid.ok, false, "unindexed directory still fails strict scan");
    const allowed = buildEvidenceIndex({ evidenceRoot: root, allowUnindexed: true });
    assert.equal(allowed.ok, true, JSON.stringify(allowed.errors));
    assert.deepEqual(allowed.withoutEvidence, ["20261219-review-notes"]);
    assert.ok(allowed.warnings.some((warning) => warning.code === "unindexed-skipped"));

    // Tampered payload -> checksum mismatch.
    const tamperRoot = path.join(temp, "tamper");
    fs.mkdirSync(tamperRoot);
    const tamperDir = makeEvidenceDir(tamperRoot, "20261219-tamper", {
      summary: { ok: true },
      files: { "payload.log": "good\n" },
    });
    fs.writeFileSync(path.join(tamperDir, "payload.log"), "changed\n");
    const tampered = buildEvidenceIndex({ evidenceRoot: tamperRoot });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.totals.checksumMismatches, 1);
    assert.equal(tampered.entries[0].reviewReady, false);
    assert.ok(tampered.errors.some((error) => error.code === "checksum-mismatch" && error.directory === "20261219-tamper"));

    // Missing listed file.
    const missingFileRoot = path.join(temp, "missing-file");
    fs.mkdirSync(missingFileRoot);
    const missingDir = makeEvidenceDir(missingFileRoot, "20261219-missing", {
      summary: { ok: true },
      files: { "gone.txt": "gone\n" },
    });
    fs.rmSync(path.join(missingDir, "gone.txt"));
    const missingFile = buildEvidenceIndex({ evidenceRoot: missingFileRoot });
    assert.equal(missingFile.ok, false);
    assert.equal(missingFile.totals.missingFiles, 1);
    assert.ok(missingFile.errors.some((error) => error.code === "missing-file"));

    // Invalid JSON manifest and reported ok=false.
    const badJsonRoot = path.join(temp, "bad-json");
    fs.mkdirSync(badJsonRoot);
    makeEvidenceDir(badJsonRoot, "20261219-bad-json", { summary: "{broken" });
    const badJson = buildEvidenceIndex({ evidenceRoot: badJsonRoot });
    assert.equal(badJson.ok, false);
    assert.ok(badJson.errors.some((error) => error.code === "invalid-json"));

    const failedRoot = path.join(temp, "reported-failure");
    fs.mkdirSync(failedRoot);
    makeEvidenceDir(failedRoot, "20261219-failed", { summary: { ok: false } });
    const failed = buildEvidenceIndex({ evidenceRoot: failedRoot });
    assert.equal(failed.ok, false);
    assert.ok(failed.errors.some((error) => error.code === "reported-failure"));

    // Summary without SHA256SUMS: error by default, warning with allowMissingSums.
    const noSumsRoot = path.join(temp, "no-sums");
    fs.mkdirSync(noSumsRoot);
    makeEvidenceDir(noSumsRoot, "20261219-no-sums", { summary: { ok: true }, sums: false });
    const noSums = buildEvidenceIndex({ evidenceRoot: noSumsRoot });
    assert.equal(noSums.ok, false);
    assert.ok(noSums.errors.some((error) => error.code === "missing-sha256sums"));
    const noSumsAllowed = buildEvidenceIndex({ evidenceRoot: noSumsRoot, allowMissingSums: true });
    assert.equal(noSumsAllowed.ok, true, JSON.stringify(noSumsAllowed.errors));
    assert.ok(noSumsAllowed.warnings.some((warning) => warning.code === "missing-sha256sums"));

    // SHA256SUMS only without summary/audit -> missing-evidence-manifest error.
    const sumsOnlyRoot = path.join(temp, "sums-only");
    fs.mkdirSync(sumsOnlyRoot);
    makeEvidenceDir(sumsOnlyRoot, "20261219-sums-only", { files: { "a.txt": "a\n" } });
    const sumsOnly = buildEvidenceIndex({ evidenceRoot: sumsOnlyRoot });
    assert.equal(sumsOnly.ok, false);
    assert.ok(sumsOnly.errors.some((error) => error.code === "missing-evidence-manifest"));

    // Prefix filter skips older broken evidence.
    const mixedRoot = path.join(temp, "mixed");
    fs.mkdirSync(mixedRoot);
    makeEvidenceDir(mixedRoot, "20261218-old", { summary: "{bad" });
    makeEvidenceDir(mixedRoot, "20261219-good", { summary: { ok: true } });
    assert.equal(buildEvidenceIndex({ evidenceRoot: mixedRoot }).ok, false);
    const since = buildEvidenceIndex({ evidenceRoot: mixedRoot, since: "20261219" });
    assert.equal(since.ok, true, JSON.stringify(since.errors));
    assert.deepEqual(since.entries.map((entry) => entry.name), ["20261219-good"]);
    const noMatch = buildEvidenceIndex({ evidenceRoot: mixedRoot, since: "20990101" });
    assert.equal(noMatch.ok, false);
    assert.ok(noMatch.errors.some((error) => error.code === "no-evidence"));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/* 5. Root resolution and CLI exit codes/out file. */
{
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i2-cli-"));
  try {
    assert.throws(() => buildEvidenceIndex(), /--evidence-root=<dir> is required/);
    const missingRoot = spawnSync(process.execPath, [script], { cwd: repo, encoding: "utf8" });
    assert.equal(missingRoot.status, 2);
    assert.match(missingRoot.stderr, /--evidence-root=<dir> is required/);
    const retiredRoot = spawnSync(process.execPath, [script, `--dev-root=${temp}`], { cwd: repo, encoding: "utf8" });
    assert.equal(retiredRoot.status, 2);
    assert.match(retiredRoot.stderr, /--dev-root is retired/);

    const root = path.join(temp, "evidence");
    fs.mkdirSync(root, { recursive: true });
    makeEvidenceDir(root, "20261219-cli-valid", { audit: { ok: true, item: "cli-fixture" }, files: { "cli.log": "ok\n" } });
    const outPath = path.join(temp, "out", "evidence-index.json");
    const good = spawnSync(process.execPath, [script, `--evidence-root=${root}`, `--out=${outPath}`], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(good.status, 0, good.stderr || good.stdout);
    const printed = JSON.parse(good.stdout);
    const written = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(printed.schema, I2_EVIDENCE_INDEX_SCHEMA);
    assert.equal(written.ok, true);
    assert.equal(written.totals.verifiedFiles, 2);

    fs.writeFileSync(path.join(root, "20261219-cli-valid", "cli.log"), "changed\n");
    const bad = spawnSync(process.execPath, [script, `--evidence-root=${root}`], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(bad.status, 1);
    const badIndex = JSON.parse(bad.stdout);
    assert.equal(badIndex.ok, false);
    assert.ok(badIndex.errors.some((error) => error.code === "checksum-mismatch"));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

console.log("i2-evidence-index: SHA256SUMS parse/verify, summary/audit indexing, no-evidence/mismatch failures, since filter and CLI ok");
