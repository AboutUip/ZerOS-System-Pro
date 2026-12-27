/**
 * I2 evidence index generator/verifier.
 *
 * Read-only scan of evidence directories under the ZAP-Rewrite debug root
 * (`$ZEROS_DEV_ROOT/Debug/ZAP-Rewrite` or `<repo>/dev/Debug/ZAP-Rewrite`).
 * Every evidence directory is expected to carry SHA256SUMS plus summary.json
 * and/or audit.json. The index verifies SHA-256 digests of listed files,
 * parses summary/audit manifests, reports explicit failures for missing
 * evidence and checksum mismatches, and never modifies existing evidence.
 *
 * Usage:
 *   node Toolchain/i2-evidence-index.mjs [--evidence-root=<dir>] [--dev-root=<dir>]
 *     [--since=YYYYMMDD] [--allow-unindexed] [--allow-missing-sums]
 *     [--out=<file>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const I2_EVIDENCE_INDEX_SCHEMA = "zeros.zap-rewrite.i2-evidence-index/1";
export const EVIDENCE_MANIFEST_FILES = Object.freeze(["SHA256SUMS", "summary.json", "audit.json"]);
const SUMS_REGEX = /^([0-9a-f]{64}) [ *](.+)$/;

export function sha256FileSync(file) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function isSafeRelativeFile(file) {
  if (typeof file !== "string" || file.length === 0) return false;
  if (file.includes("\\") || file.includes("\0")) return false;
  if (file.startsWith("/") || /^[A-Za-z]:/.test(file)) return false;
  const parts = file.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function parseSha256Sums(text) {
  const entries = [];
  const errors = [];
  if (typeof text !== "string") {
    return { entries, errors: [{ code: "invalid-sums", line: null, message: "SHA256SUMS content must be a string" }] };
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const seenFiles = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index];
    if (line.length === 0) {
      errors.push({ code: "malformed-sums-line", line: lineNumber, message: "empty line in SHA256SUMS" });
      continue;
    }
    const match = SUMS_REGEX.exec(line);
    if (match === null) {
      errors.push({ code: "malformed-sums-line", line: lineNumber, message: `malformed SHA256SUMS line: ${line.slice(0, 120)}` });
      continue;
    }
    const hash = match[1];
    const file = match[2];
    if (!isSafeRelativeFile(file)) {
      errors.push({ code: "unsafe-sums-path", line: lineNumber, file, message: `unsafe relative path in SHA256SUMS: ${file}` });
      continue;
    }
    if (file === "SHA256SUMS") {
      errors.push({ code: "self-reference", line: lineNumber, file, message: "SHA256SUMS must not list itself" });
      continue;
    }
    if (seenFiles.has(file)) {
      errors.push({ code: "duplicate-entry", line: lineNumber, file, message: `duplicate SHA256SUMS entry: ${file}` });
      continue;
    }
    seenFiles.add(file);
    entries.push({ line: lineNumber, hash, file });
  }
  return { entries, errors };
}

function walkFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  if (fs.existsSync(root)) visit(root);
  return files;
}

export function verifySha256Sums(evidenceDir) {
  const sumsPath = path.join(evidenceDir, "SHA256SUMS");
  if (!fs.existsSync(sumsPath)) {
    return {
      present: false,
      entryCount: 0,
      entries: [],
      verified: 0,
      mismatches: [],
      missingFiles: [],
      unlistedFiles: [],
      errors: [{ code: "missing-sha256sums", line: null, message: "SHA256SUMS is missing" }],
      ok: false,
    };
  }
  const text = fs.readFileSync(sumsPath, "utf8");
  const parsed = parseSha256Sums(text);
  const errors = [...parsed.errors];
  const mismatches = [];
  const missingFiles = [];
  let verified = 0;
  if (parsed.entries.length === 0 && errors.length === 0) {
    errors.push({ code: "empty-sums", line: null, message: "SHA256SUMS has no entries" });
  }
  const resolvedRoot = path.resolve(evidenceDir);
  const listed = new Set();
  for (const entry of parsed.entries) {
    listed.add(entry.file);
    const fullPath = path.resolve(evidenceDir, ...entry.file.split("/"));
    if (fullPath !== resolvedRoot && !fullPath.startsWith(`${resolvedRoot}${path.sep}`)) {
      errors.push({ code: "unsafe-sums-path", line: entry.line, file: entry.file, message: `path escapes evidence directory: ${entry.file}` });
      continue;
    }
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      missingFiles.push(entry.file);
      errors.push({ code: "missing-file", line: entry.line, file: entry.file, message: `listed file is missing: ${entry.file}` });
      continue;
    }
    const actual = sha256FileSync(fullPath);
    if (actual !== entry.hash) {
      mismatches.push({ file: entry.file, expected: entry.hash, actual });
      errors.push({
        code: "checksum-mismatch",
        line: entry.line,
        file: entry.file,
        expected: entry.hash,
        actual,
        message: `sha256 mismatch for ${entry.file}: expected ${entry.hash}, got ${actual}`,
      });
    } else {
      verified += 1;
    }
  }
  const unlistedFiles = walkFiles(evidenceDir)
    .map((full) => path.relative(evidenceDir, full).split(path.sep).join("/"))
    .filter((rel) => rel !== "SHA256SUMS" && !listed.has(rel))
    .sort();
  return {
    present: true,
    entryCount: parsed.entries.length,
    entries: parsed.entries,
    verified,
    mismatches,
    missingFiles,
    unlistedFiles,
    errors,
    ok: errors.length === 0,
  };
}

export function readEvidenceManifest(evidenceDir, name) {
  if (name !== "summary.json" && name !== "audit.json") throw new RangeError(`unsupported manifest ${name}`);
  const fullPath = path.join(evidenceDir, name);
  if (!fs.existsSync(fullPath)) {
    return { name, present: false, parsed: false, ok: null, data: null, errors: [] };
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(fullPath, "utf8"));
  } catch (error) {
    return {
      name,
      present: true,
      parsed: false,
      ok: null,
      data: null,
      errors: [{ code: "invalid-json", file: name, message: `invalid JSON in ${name}: ${error instanceof Error ? error.message : String(error)}` }],
    };
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return {
      name,
      present: true,
      parsed: true,
      ok: null,
      data: null,
      errors: [{ code: "invalid-json", file: name, message: `${name} must contain a JSON object` }],
    };
  }
  const ok = typeof data.ok === "boolean" ? data.ok : null;
  return { name, present: true, parsed: true, ok, data, errors: [] };
}

function manifestIdentity(data) {
  const identity = {};
  if (data === null || typeof data !== "object") return identity;
  const keys = [
    "timestamp",
    "startedAt",
    "capturedAt",
    "phase",
    "item",
    "state",
    "head",
    "kernelSha256",
    "kernelFullSha256",
    "guestKernelSha256",
  ];
  for (const key of keys) {
    if (typeof data[key] === "string") identity[key] = data[key];
  }
  if (typeof data.ok === "boolean") identity.ok = data.ok;
  return identity;
}

export function defaultEvidenceRoot(env = process.env, repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")) {
  if (typeof env.ZEROS_DEV_ROOT === "string" && env.ZEROS_DEV_ROOT.trim().length > 0) {
    return path.resolve(env.ZEROS_DEV_ROOT, "Debug", "ZAP-Rewrite");
  }
  return path.resolve(repoRoot, "dev", "Debug", "ZAP-Rewrite");
}

export function buildEvidenceIndex(options = {}) {
  const evidenceRoot = path.resolve(options.evidenceRoot ?? defaultEvidenceRoot());
  const since = typeof options.since === "string" && options.since.length > 0 ? options.since : null;
  const allowUnindexed = options.allowUnindexed === true;
  const allowMissingSums = options.allowMissingSums === true;
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const entries = [];
  const errors = [];
  const warnings = [];
  let scannedDirectories = 0;
  let evidenceDirectories = 0;

  const rootExists = fs.existsSync(evidenceRoot) && fs.statSync(evidenceRoot).isDirectory();
  if (!rootExists) {
    errors.push({ code: "evidence-root-missing", directory: null, message: `evidence root missing or not a directory: ${evidenceRoot}` });
  } else {
    const directories = fs.readdirSync(evidenceRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => since === null || name >= since)
      .sort();
    for (const name of directories) {
      scannedDirectories += 1;
      const dir = path.join(evidenceRoot, name);
      const evidenceFiles = {
        sums: fs.existsSync(path.join(dir, "SHA256SUMS")),
        summary: fs.existsSync(path.join(dir, "summary.json")),
        audit: fs.existsSync(path.join(dir, "audit.json")),
      };
      const hasEvidence = evidenceFiles.sums || evidenceFiles.summary || evidenceFiles.audit;
      const entryErrors = [];
      const entryWarnings = [];
      if (!hasEvidence) {
        if (allowUnindexed) {
          const warning = { code: "unindexed-skipped", directory: name, message: `${name} skipped by --allow-unindexed` };
          entryWarnings.push(warning);
          warnings.push(warning);
          entries.push({
            name,
            kind: "unindexed",
            ok: false,
            reviewReady: false,
            evidenceFiles,
            sums: null,
            manifests: { summary: null, audit: null },
            identity: {},
            errors: [],
            warnings: entryWarnings,
          });
        } else {
          const failure = { code: "no-evidence", directory: name, message: `${name} contains none of SHA256SUMS/summary.json/audit.json` };
          entryErrors.push(failure);
          errors.push(failure);
          entries.push({
            name,
            kind: "unindexed",
            ok: false,
            reviewReady: false,
            evidenceFiles,
            sums: null,
            manifests: { summary: null, audit: null },
            identity: {},
            errors: entryErrors,
            warnings: [],
          });
        }
        continue;
      }
      evidenceDirectories += 1;
      const sums = verifySha256Sums(dir);
      if (!sums.present) {
        const failure = { code: "missing-sha256sums", directory: name, message: `${name} has no SHA256SUMS` };
        if (allowMissingSums) {
          entryWarnings.push(failure);
          warnings.push(failure);
        } else {
          entryErrors.push(failure);
          errors.push(failure);
        }
      } else {
        for (const error of sums.errors) {
          const item = { ...error, directory: name };
          entryErrors.push(item);
          errors.push(item);
        }
        for (const file of sums.unlistedFiles) {
          const warning = { code: "unlisted-file", directory: name, file, message: `${name}/${file} is not listed in SHA256SUMS` };
          entryWarnings.push(warning);
          warnings.push(warning);
        }
      }
      const summary = readEvidenceManifest(dir, "summary.json");
      const audit = readEvidenceManifest(dir, "audit.json");
      if (!summary.present && !audit.present) {
        const failure = { code: "missing-evidence-manifest", directory: name, message: `${name} has neither summary.json nor audit.json` };
        entryErrors.push(failure);
        errors.push(failure);
      }
      for (const manifest of [summary, audit]) {
        for (const error of manifest.errors) {
          const item = { ...error, directory: name };
          entryErrors.push(item);
          errors.push(item);
        }
        if (!manifest.present || !manifest.parsed) continue;
        if (manifest.ok === false) {
          const failure = {
            code: "reported-failure",
            directory: name,
            file: manifest.name,
            message: `${name}/${manifest.name} reports ok=false`,
          };
          entryErrors.push(failure);
          errors.push(failure);
        } else if (manifest.ok === null) {
          const warning = {
            code: "missing-ok",
            directory: name,
            file: manifest.name,
            message: `${name}/${manifest.name} has no boolean ok field`,
          };
          entryWarnings.push(warning);
          warnings.push(warning);
        }
      }
      const identity = {
        ...manifestIdentity(summary.data),
        ...manifestIdentity(audit.data),
      };
      const reviewReady = entryErrors.length === 0;
      entries.push({
        name,
        kind: "evidence",
        ok: reviewReady,
        reviewReady,
        evidenceFiles,
        sums: {
          present: sums.present,
          entryCount: sums.entryCount,
          verified: sums.verified,
          mismatches: sums.mismatches,
          missingFiles: sums.missingFiles,
          unlistedFiles: sums.unlistedFiles,
          errors: sums.errors,
        },
        manifests: {
          summary: {
            present: summary.present,
            parsed: summary.parsed,
            ok: summary.ok,
            errors: summary.errors,
            identity: manifestIdentity(summary.data),
          },
          audit: {
            present: audit.present,
            parsed: audit.parsed,
            ok: audit.ok,
            errors: audit.errors,
            identity: manifestIdentity(audit.data),
          },
        },
        identity,
        errors: entryErrors,
        warnings: entryWarnings,
      });
    }
    if (evidenceDirectories === 0) {
      errors.push({
        code: "no-evidence",
        directory: null,
        message: since === null
          ? `no evidence directories found under ${evidenceRoot}`
          : `no evidence directories found under ${evidenceRoot} with prefix >= ${since}`,
      });
    }
  }

  const totals = {
    scannedDirectories,
    evidenceDirectories,
    withoutEvidence: entries.filter((entry) => entry.kind === "unindexed").length,
    entries: entries.length,
    reviewReady: entries.filter((entry) => entry.kind === "evidence" && entry.reviewReady).length,
    sumsEntries: entries.reduce((sum, entry) => sum + (entry.sums === null ? 0 : entry.sums.entryCount), 0),
    verifiedFiles: entries.reduce((sum, entry) => sum + (entry.sums === null ? 0 : entry.sums.verified), 0),
    checksumMismatches: entries.reduce((sum, entry) => sum + (entry.sums === null ? 0 : entry.sums.mismatches.length), 0),
    missingFiles: entries.reduce((sum, entry) => sum + (entry.sums === null ? 0 : entry.sums.missingFiles.length), 0),
    malformedSumsLines: entries.reduce(
      (sum, entry) => sum + (entry.sums === null ? 0 : entry.sums.errors.filter((error) => error.code === "malformed-sums-line").length),
      0,
    ),
    errors: errors.length,
    warnings: warnings.length,
  };
  const withoutEvidence = entries.filter((entry) => entry.kind === "unindexed").map((entry) => entry.name);
  return {
    schema: I2_EVIDENCE_INDEX_SCHEMA,
    generatedAt,
    evidenceRoot: evidenceRoot.split(path.sep).join("/"),
    filters: { since, allowUnindexed, allowMissingSums },
    entries,
    withoutEvidence,
    totals,
    errors,
    warnings,
    ok: errors.length === 0,
  };
}

function parseArg(argv, name) {
  const prefix = `${name}=`;
  const direct = argv.find((arg) => arg.startsWith(prefix));
  if (direct !== undefined) return direct.slice(prefix.length);
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) return argv[index + 1];
  return null;
}

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write([
      "I2 evidence index generator/verifier",
      "Usage: node Toolchain/i2-evidence-index.mjs [options]",
      "  --evidence-root=<dir>  scan this ZAP-Rewrite evidence root directly",
      "  --dev-root=<dir>       scan <dir>/Debug/ZAP-Rewrite",
      "  --since=YYYYMMDD       only include directory names >= prefix",
      "  --allow-unindexed      report unindexed dirs as warnings instead of errors",
      "  --allow-missing-sums   report missing SHA256SUMS as warnings instead of errors",
      "  --out=<file>           also write the JSON index to this file",
      "",
    ].join("\n"));
    return 0;
  }
  const evidenceRootArg = parseArg(argv, "--evidence-root");
  const devRootArg = parseArg(argv, "--dev-root");
  const evidenceRoot = evidenceRootArg !== null
    ? path.resolve(evidenceRootArg)
    : devRootArg !== null
      ? path.resolve(devRootArg, "Debug", "ZAP-Rewrite")
      : defaultEvidenceRoot();
  const since = parseArg(argv, "--since");
  const out = parseArg(argv, "--out");
  const index = buildEvidenceIndex({
    evidenceRoot,
    since: since ?? undefined,
    allowUnindexed: argv.includes("--allow-unindexed"),
    allowMissingSums: argv.includes("--allow-missing-sums"),
  });
  const text = `${JSON.stringify(index, null, 2)}\n`;
  if (out !== null) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(path.resolve(out), text, "utf8");
  }
  process.stdout.write(text);
  return index.ok ? 0 : 1;
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  process.exitCode = main(process.argv.slice(2));
}
