/**
 * H1 offline user-volume conversion, verification and new-volume restore.
 *
 * The old volume is always opened read-only. Conversion produces a separate,
 * immutable bundle (VOLUME-MANIFEST.json + volume/) containing only user data
 * plus normalized legacy metadata. Old system images are recorded as excluded
 * and can never overwrite a new release root volume. Restore verifies the
 * bundle, stages a complete new volume (or a copy of an installed new root
 * when --merge is used), applies metadata, and swaps it into place atomically.
 *
 * Usage:
 *   node Toolchain/volume-offline.mjs convert <oldVolumeDir> <bundleDir> [--report <file>]
 *   node Toolchain/volume-offline.mjs verify <bundleDir>
 *   node Toolchain/volume-offline.mjs restore <bundleDir> <newVolumeDir> [--merge]
 *   node Toolchain/volume-offline.mjs inspect <volumeDir>
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BundleSchema = "zeros.volume.bundle/1";
const LegacySchema = "zeros.volume.legacy/1";
const ProtectedPrefixes = [
  "kernel",
  "os",
  "bin",
  "lib",
  "drivers",
  "app",
  "font",
  "boot",
  "temp",
  "tmp",
  "usr/share/zoneinfo",
  "var/log",
];
const ProtectedFiles = new Set([
  "etc/passwd",
  "etc/shadow",
  "etc/group",
  "etc/environment",
  "etc/profile",
  "etc/network.conf",
  "etc/os-release",
  "etc/rc",
]);

function sha256Bytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sha256File(file) {
  return sha256Bytes(fs.readFileSync(file));
}

function parseJsonText(text) {
  return JSON.parse(String(text).replace(/^\uFEFF/, ""));
}

function safeRelative(relative) {
  if (typeof relative !== "string" || relative.length === 0) return false;
  if (relative.includes("\\") || relative.startsWith("/") || relative.includes("\0")) return false;
  const parts = relative.split("/");
  return parts.every((part) => part.length > 0 && part !== "." && part !== "..");
}

function normalizeGuestPath(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.includes("\0")) {
    throw new Error(`invalid guest path ${JSON.stringify(raw)}`);
  }
  let value = raw.replace(/\\/g, "/");
  if (!value.startsWith("/")) value = `/${value}`;
  value = value.replace(/\/+/g, "/");
  if (value.length > 1 && value.endsWith("/")) value = value.slice(0, -1);
  if (value === "/") return "/";
  const relative = value.slice(1);
  if (!safeRelative(relative)) throw new Error(`unsafe guest path ${JSON.stringify(raw)}`);
  return value;
}

// Private records are bound to identities on their original volume. They
// must not be exported as ordinary files or re-associated with a new UID.
const privateStore = /^\.zeros-private\.json(?:\.cache)?(?:\.tmp-[^/]*)?[. ]*$/iu;

function rejectPrivateLinks(name, stat) {
  if (privateStore.test(name) && (stat.isSymbolicLink() || (stat.isFile() && stat.nlink !== 1))) {
    throw new Error("volume contains linked private metadata");
  }
}

function isProtectedFile(relative) {
  return ProtectedFiles.has(relative) || isProtectedDirectory(relative);
}

function isProtectedDirectory(relative) {
  return relative.split("/").some((part) => privateStore.test(part))
    || ProtectedPrefixes.some((prefix) => relative === prefix || relative.startsWith(`${prefix}/`));
}

function defaultMode(relative, directory) {
  if (directory) return 0o755;
  if (/^(bin|os|app|kernel|drivers)\//.test(relative)) return 0o755;
  if (relative === "etc/shadow") return 0o600;
  return 0o644;
}

function normalizeMode(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 0o7777) throw new Error(`invalid mode ${String(value)}`);
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^0[0-7]{3,4}$/.test(trimmed)) return parseInt(trimmed, 8);
    if (/^[0-9]+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isInteger(numeric) && numeric >= 0 && numeric <= 0o7777) return numeric;
    }
  }
  throw new Error(`invalid mode ${JSON.stringify(value)}`);
}

function normalizeOwner(value, fallback, label) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 0) throw new Error(`invalid ${label} ${JSON.stringify(value)}`);
  return value;
}

function readLegacyMetadata(sourceRoot) {
  const metaPath = path.join(sourceRoot, ".zeros-meta.json");
  if (!fs.existsSync(metaPath)) return { present: false, sha256: null, entries: new Map() };
  const bytes = fs.readFileSync(metaPath);
  let parsed;
  try {
    parsed = parseJsonText(bytes.toString("utf8"));
  } catch {
    throw new Error(".zeros-meta.json is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(".zeros-meta.json is not a metadata map");
  }
  const entries = new Map();
  for (const [rawKey, rawValue] of Object.entries(parsed)) {
    const key = normalizeGuestPath(rawKey);
    if (rawValue === null || typeof rawValue !== "object" || Array.isArray(rawValue)) {
      throw new Error(`metadata for ${rawKey} is not an object`);
    }
    entries.set(key, {
      rawMode: rawValue.mode,
      rawUid: rawValue.uid,
      rawGid: rawValue.gid,
      source: rawValue,
    });
  }
  return { present: true, sha256: sha256Bytes(bytes), entries };
}

/** Read-only digest of a whole directory tree (paths, types, bytes; no writes). */
export function snapshotTree(rootInput) {
  const root = path.resolve(rootInput);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`volume directory not found: ${root}`);
  }
  const entries = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).split(path.sep).join("/");
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        entries.push({ path: relative, kind: "link", target: fs.readlinkSync(full) });
      } else if (stat.isDirectory()) {
        entries.push({ path: relative, kind: "directory" });
        visit(full);
      } else if (stat.isFile()) {
        entries.push({ path: relative, kind: "file", size: stat.size, sha256: sha256File(full) });
      } else {
        entries.push({ path: relative, kind: "special" });
      }
    }
  };
  visit(root);
  entries.sort((left, right) => left.path.localeCompare(right.path, "en"));
  const digest = sha256Bytes(Buffer.from(JSON.stringify(entries), "utf8"));
  return {
    digest,
    files: entries.filter((entry) => entry.kind === "file").length,
    directories: entries.filter((entry) => entry.kind === "directory").length,
    links: entries.filter((entry) => entry.kind === "link").length,
    entries,
  };
}

function scanSourceTree(sourceRoot) {
  const directories = [];
  const files = [];
  const collisions = new Map();
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(sourceRoot, full).split(path.sep).join("/");
      if (!safeRelative(relative)) throw new Error(`unsafe source path ${relative}`);
      const key = relative.toLowerCase();
      if (collisions.has(key)) throw new Error(`case-insensitive source collision ${collisions.get(key)} / ${relative}`);
      collisions.set(key, relative);
      const stat = fs.lstatSync(full);
      rejectPrivateLinks(entry.name, stat);
      if (stat.isSymbolicLink()) throw new Error(`old volume contains symbolic link ${relative}`);
      if (stat.isDirectory()) {
        directories.push(relative);
        visit(full);
      } else if (stat.isFile()) {
        files.push({ relative, size: stat.size, sha256: sha256File(full) });
      } else {
        throw new Error(`old volume contains special entry ${relative}`);
      }
    }
  };
  visit(sourceRoot);
  directories.sort((left, right) => left.localeCompare(right, "en"));
  files.sort((left, right) => left.relative.localeCompare(right.relative, "en"));
  return { directories, files };
}

function isInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function ensureFreshTarget(target) {
  if (fs.existsSync(target)) {
    const stat = fs.statSync(target);
    if (!stat.isDirectory()) throw new Error(`destination exists and is not a directory: ${target}`);
    if (fs.readdirSync(target).length > 0) throw new Error(`destination directory is not empty: ${target}`);
  }
}

function writeFileTreeFile(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function makeTreeDigest(files) {
  const hash = crypto.createHash("sha256");
  for (const file of [...files].sort((left, right) => left.relative.localeCompare(right.relative, "en"))) {
    hash.update(`${file.sha256}  ${file.relative}\n`);
  }
  return hash.digest("hex");
}

export function convertLegacyVolume(sourceInput, bundleInput, options = {}) {
  const source = path.resolve(sourceInput);
  const bundle = path.resolve(bundleInput);
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) {
    throw new Error(`old volume directory not found: ${source}`);
  }
  if (isInside(source, bundle) || isInside(bundle, source)) {
    throw new Error("source and destination must not contain each other");
  }
  ensureFreshTarget(bundle);
  const before = snapshotTree(source);
  if (before.links > 0) throw new Error("old volume contains links");
  if (before.entries.some((entry) => entry.kind === "special")) throw new Error("old volume contains special entries");
  const scanned = scanSourceTree(source);
  const legacy = readLegacyMetadata(source);
  const metaLookup = (guestPath) => {
    if (legacy.entries.has(guestPath)) return legacy.entries.get(guestPath);
    if (guestPath !== "/" && legacy.entries.has(`${guestPath}/`)) return legacy.entries.get(`${guestPath}/`);
    return null;
  };
  const includedDirs = [];
  const includedFiles = [];
  const excludedSystem = [];
  for (const relative of scanned.directories) {
    if (relative === "home" || relative.startsWith("home/")) {
      if (!isProtectedDirectory(relative)) includedDirs.push(relative);
      continue;
    }
    if (!isProtectedDirectory(relative)) includedDirs.push(relative);
  }
  for (const file of scanned.files) {
    if (file.relative === ".zeros-meta.json" || file.relative === ".zeros-snapshots.json") continue;
    if (isProtectedFile(file.relative)) {
      excludedSystem.push({ path: `/${file.relative}`, kind: "file", reason: "system-owned" });
      continue;
    }
    includedFiles.push(file);
  }
  const temp = `${bundle}.tmp-${process.pid}-${Date.now()}`;
  fs.rmSync(temp, { recursive: true, force: true });
  try {
    fs.mkdirSync(path.join(temp, "volume"), { recursive: true });
    const metadata = {};
    const directoryEntries = [];
    for (const relative of includedDirs) {
      const guestPath = `/${relative}`;
      const raw = metaLookup(guestPath);
      const fallback = defaultMode(relative, true);
      const mode = normalizeMode(raw?.rawMode, fallback);
      const uid = normalizeOwner(raw?.rawUid, 0, "uid");
      const gid = normalizeOwner(raw?.rawGid, 0, "gid");
      fs.mkdirSync(path.join(temp, "volume", ...relative.split("/")), { recursive: true });
      metadata[guestPath] = { mode, uid, gid };
      directoryEntries.push({ path: guestPath, relative, mode, uid, gid });
    }
    const fileEntries = [];
    for (const file of includedFiles) {
      const guestPath = `/${file.relative}`;
      const raw = metaLookup(guestPath);
      const mode = normalizeMode(raw?.rawMode, defaultMode(file.relative, false));
      const uid = normalizeOwner(raw?.rawUid, 0, "uid");
      const gid = normalizeOwner(raw?.rawGid, 0, "gid");
      const destination = path.join(temp, "volume", ...file.relative.split("/"));
      writeFileTreeFile(path.join(source, ...file.relative.split("/")), destination);
      metadata[guestPath] = { mode, uid, gid };
      fileEntries.push({ path: guestPath, relative: file.relative, size: file.size, sha256: file.sha256, mode, uid, gid });
    }
    /* Include the root directory metadata when the legacy sidecar had it. */
    const rootRaw = legacy.entries.get("/");
    if (rootRaw !== undefined) {
      metadata["/"] = {
        mode: normalizeMode(rootRaw.rawMode, 0o755),
        uid: normalizeOwner(rootRaw.rawUid, 0, "uid"),
        gid: normalizeOwner(rootRaw.rawGid, 0, "gid"),
      };
    }
    const orderedMetadata = {};
    for (const key of Object.keys(metadata).sort((left, right) => left.localeCompare(right, "en"))) {
      orderedMetadata[key] = metadata[key];
    }
    const metadataBytes = Buffer.from(`${JSON.stringify(orderedMetadata)}\n`, "utf8");
    fs.writeFileSync(path.join(temp, "volume", ".zeros-meta.json"), metadataBytes);
    const treeSha256 = makeTreeDigest(fileEntries);
    const manifest = {
      schema: BundleSchema,
      source: {
        schema: LegacySchema,
        treeSha256: before.digest,
        files: before.files,
        directories: before.directories,
        metadataPresent: legacy.present,
        metadataSha256: legacy.sha256,
      },
      conversion: {
        mode: "offline-legacy-user-data",
        autoModifiedSource: false,
        excludedSystemCount: excludedSystem.length,
        excludedSystem: excludedSystem.sort((left, right) => left.path.localeCompare(right.path, "en")),
        convertedFiles: fileEntries.length,
        convertedDirectories: directoryEntries.length,
      },
      directories: directoryEntries.sort((left, right) => left.path.localeCompare(right.path, "en")),
      files: fileEntries.sort((left, right) => left.path.localeCompare(right.path, "en")),
      treeSha256,
      metadataSha256: sha256Bytes(metadataBytes),
    };
    const orderedManifest = {};
    for (const key of Object.keys(manifest).sort()) orderedManifest[key] = manifest[key];
    fs.writeFileSync(path.join(temp, "VOLUME-MANIFEST.json"), `${JSON.stringify(orderedManifest, null, 2)}\n`);
    /* Prove the old volume was never opened for writing. */
    const after = snapshotTree(source);
    if (after.digest !== before.digest) {
      throw new Error(`old volume changed during conversion (${before.digest} -> ${after.digest})`);
    }
    fs.rmSync(bundle, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(bundle), { recursive: true });
    fs.renameSync(temp, bundle);
    const report = {
      ok: true,
      source: source,
      bundle: bundle,
      sourceBefore: before.digest,
      sourceAfter: after.digest,
      sourceUnchanged: before.digest === after.digest,
      convertedFiles: fileEntries.length,
      convertedDirectories: directoryEntries.length,
      excludedSystemCount: excludedSystem.length,
      excludedSystem: manifest.conversion.excludedSystem,
      treeSha256,
      metadataSha256: manifest.metadataSha256,
    };
    if (typeof options.report === "string" && options.report.length > 0) {
      const reportPath = path.resolve(options.report);
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    }
    return report;
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

export function verifyVolumeBundle(bundleInput) {
  const bundle = path.resolve(bundleInput);
  const problems = [];
  const manifestPath = path.join(bundle, "VOLUME-MANIFEST.json");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, problems: ["VOLUME-MANIFEST.json missing"], manifest: null };
  }
  let manifest;
  try {
    manifest = parseJsonText(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return { ok: false, problems: ["VOLUME-MANIFEST.json invalid JSON"], manifest: null };
  }
  if (manifest.schema !== BundleSchema) problems.push(`bad bundle schema ${String(manifest.schema)}`);
  const volume = path.join(bundle, "volume");
  if (!fs.existsSync(volume) || !fs.statSync(volume).isDirectory()) {
    return { ok: false, problems: [...problems, "volume directory missing"], manifest };
  }
  const expectedFiles = new Map();
  for (const entry of Array.isArray(manifest.files) ? manifest.files : []) {
    if (!safeRelative(entry.relative) || typeof entry.path !== "string" || entry.path !== `/${entry.relative}`) {
      problems.push(`bad manifest file path ${JSON.stringify(entry)}`);
      continue;
    }
    if (isProtectedFile(entry.relative)) problems.push(`bundle contains protected path ${entry.path}`);
    if (expectedFiles.has(entry.relative)) problems.push(`duplicate manifest file ${entry.relative}`);
    expectedFiles.set(entry.relative, entry);
  }
  const expectedDirs = new Map();
  for (const entry of Array.isArray(manifest.directories) ? manifest.directories : []) {
    if (!safeRelative(entry.relative) || typeof entry.path !== "string" || entry.path !== `/${entry.relative}`) {
      problems.push(`bad manifest directory ${JSON.stringify(entry)}`);
      continue;
    }
    if (isProtectedDirectory(entry.relative)) problems.push(`bundle contains protected directory ${entry.path}`);
    if (expectedDirs.has(entry.relative)) problems.push(`duplicate manifest directory ${entry.relative}`);
    expectedDirs.set(entry.relative, entry);
  }
  /* Walk the bundle exactly. */
  const actualTop = fs.readdirSync(bundle, { withFileTypes: true });
  for (const entry of actualTop) {
    const name = entry.name;
    if (name !== "VOLUME-MANIFEST.json" && name !== "volume") problems.push(`extra bundle entry ${name}`);
  }
  const actualDirs = new Set();
  const actualFiles = new Map();
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(volume, full).split(path.sep).join("/");
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        problems.push(`bundle contains symbolic link ${relative}`);
      } else if (stat.isDirectory()) {
        actualDirs.add(relative);
        visit(full);
      } else if (stat.isFile()) {
        if (stat.nlink !== 1) problems.push("bundle contains a hard-linked file");
        actualFiles.set(relative, full);
      } else {
        problems.push(`bundle contains special entry ${relative}`);
      }
    }
  };
  visit(volume);
  for (const relative of actualDirs) {
    if (!expectedDirs.has(relative)) problems.push(`extra bundle directory ${relative}`);
  }
  for (const relative of expectedDirs.keys()) {
    if (!actualDirs.has(relative)) problems.push(`missing bundle directory ${relative}`);
  }
  actualFiles.delete(".zeros-meta.json");
  for (const [relative, full] of actualFiles) {
    const expected = expectedFiles.get(relative);
    if (expected === undefined) {
      problems.push(`extra bundle file ${relative}`);
      continue;
    }
    const size = fs.statSync(full).size;
    const digest = sha256File(full);
    if (size !== expected.size) problems.push(`bundle size mismatch ${relative}`);
    if (digest !== expected.sha256) problems.push(`bundle sha256 mismatch ${relative}`);
  }
  for (const relative of expectedFiles.keys()) {
    if (!actualFiles.has(relative)) problems.push(`missing bundle file ${relative}`);
  }
  const metaPath = path.join(volume, ".zeros-meta.json");
  let metadata = null;
  if (!fs.existsSync(metaPath)) {
    problems.push("bundle volume/.zeros-meta.json missing");
  } else {
    const metaBytes = fs.readFileSync(metaPath);
    if (manifest.metadataSha256 !== sha256Bytes(metaBytes)) problems.push("bundle metadataSha256 mismatch");
    try {
      metadata = parseJsonText(metaBytes.toString("utf8"));
      for (const [relative, entry] of expectedFiles) {
        const meta = metadata[`/${relative}`];
        if (meta === undefined) problems.push(`metadata missing file ${relative}`);
        else if (meta.mode !== entry.mode || meta.uid !== entry.uid || meta.gid !== entry.gid) {
          problems.push(`metadata mismatch file ${relative}`);
        }
      }
      for (const [relative, entry] of expectedDirs) {
        const meta = metadata[`/${relative}`];
        if (meta === undefined) problems.push(`metadata missing directory ${relative}`);
        else if (meta.mode !== entry.mode || meta.uid !== entry.uid || meta.gid !== entry.gid) {
          problems.push(`metadata mismatch directory ${relative}`);
        }
      }
      for (const key of Object.keys(metadata)) {
        if (key === "/") continue;
        if (!safeRelative(key.slice(1))) problems.push(`unsafe metadata key ${key}`);
      }
    } catch {
      problems.push("bundle .zeros-meta.json invalid JSON");
    }
  }
  const expectedTree = makeTreeDigest((manifest.files ?? []).map((entry) => ({ relative: entry.relative, sha256: entry.sha256 })));
  if (manifest.treeSha256 !== expectedTree) problems.push(`bundle treeSha256 mismatch (${expectedTree} != ${String(manifest.treeSha256)})`);
  return {
    ok: problems.length === 0,
    problems,
    manifest,
    treeSha256: expectedTree,
    metadata,
  };
}

function copyDirectoryTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyDirectoryTree(source, target);
    else if (entry.isFile()) {
      if (privateStore.test(entry.name)) {
        rejectPrivateLinks(entry.name, fs.lstatSync(source));
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        continue;
      }
      /* Unchanged files may share storage with the old staging copy; the swap
         keeps the staged tree alive and removes the backup afterward. */
      try {
        fs.linkSync(source, target);
      } catch {
        fs.copyFileSync(source, target);
      }
    } else throw new Error(`unsupported entry ${source}`);
  }
}

function walkTreeFingerprint(root) {
  const map = new Map();
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relative = path.relative(root, full).split(path.sep).join("/");
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) map.set(relative, sha256File(full));
    }
  };
  visit(root);
  return map;
}

export function restoreVolumeBundle(bundleInput, targetInput, options = {}) {
  const bundle = path.resolve(bundleInput);
  const target = path.resolve(targetInput);
  if (isInside(bundle, target) || isInside(target, bundle)) {
    throw new Error("bundle and target must not contain each other");
  }
  const verification = verifyVolumeBundle(bundle);
  if (!verification.ok) throw new Error(`bundle verification failed: ${verification.problems.join("; ")}`);
  const { manifest, metadata } = verification;
  const bundleBefore = snapshotTree(bundle);
  const merge = options.merge === true;
  if (merge) {
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      throw new Error(`merge target must be an existing directory: ${target}`);
    }
  } else {
    ensureFreshTarget(target);
  }
  /* Refuse to overwrite any existing user file; protected system paths are never in a verified bundle. */
  const bundleFilePaths = new Set(manifest.files.map((entry) => entry.relative));
  for (const entry of [...manifest.files, ...manifest.directories]) {
    if (entry.relative === ".zeros-meta.json") throw new Error("bundle must not contain .zeros-meta.json as payload");
    const existing = path.join(target, ...entry.relative.split("/"));
    if (fs.existsSync(existing)) {
      const stat = fs.lstatSync(existing);
      if (stat.isSymbolicLink()) throw new Error(`target contains symbolic link ${entry.relative}`);
      if (bundleFilePaths.has(entry.relative) && merge) {
        throw new Error(`target already contains user file ${entry.relative}`);
      }
      if (!merge) throw new Error(`target already contains ${entry.relative}`);
      if (bundleFilePaths.has(entry.relative) || !stat.isDirectory()) {
        throw new Error(`target conflicts with restored path ${entry.relative}`);
      }
    }
  }
  let existingMeta = {};
  if (merge) {
    const metaPath = path.join(target, ".zeros-meta.json");
    if (fs.existsSync(metaPath)) {
      try {
        const parsed = parseJsonText(fs.readFileSync(metaPath, "utf8"));
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        existingMeta = parsed;
      } catch {
        throw new Error("target .zeros-meta.json is invalid");
      }
    }
  }
  const beforeMap = merge ? walkTreeFingerprint(target) : new Map();
  const temp = `${target}.restore-${process.pid}-${Date.now()}`;
  const backup = `${target}.backup-${process.pid}-${Date.now()}`;
  fs.rmSync(temp, { recursive: true, force: true });
  fs.rmSync(backup, { recursive: true, force: true });
  try {
    if (merge) copyDirectoryTree(target, temp);
    else fs.mkdirSync(temp, { recursive: true });
    for (const entry of manifest.directories) {
      fs.mkdirSync(path.join(temp, ...entry.relative.split("/")), { recursive: true });
    }
    for (const entry of manifest.files) {
      const source = path.join(bundle, "volume", ...entry.relative.split("/"));
      const destination = path.join(temp, ...entry.relative.split("/"));
      writeFileTreeFile(source, destination);
      try {
        fs.chmodSync(destination, entry.mode & 0o777);
      } catch {
        /* Windows may not preserve POSIX execute bits; metadata sidecar is authoritative. */
      }
    }
    const mergedMetadata = {};
    for (const key of Object.keys(existingMeta).sort((left, right) => left.localeCompare(right, "en"))) {
      mergedMetadata[key] = existingMeta[key];
    }
    for (const key of Object.keys(metadata).sort((left, right) => left.localeCompare(right, "en"))) {
      /* Restoring into a freshly installed root may replace directory metadata
         such as /home/root; file path conflicts were rejected before staging. */
      mergedMetadata[key] = metadata[key];
    }
    fs.writeFileSync(path.join(temp, ".zeros-meta.json"), `${JSON.stringify(mergedMetadata)}\n`);
    /* Verify staged tree before swapping. */
    for (const entry of manifest.files) {
      const staged = path.join(temp, ...entry.relative.split("/"));
      if (!fs.existsSync(staged) || sha256File(staged) !== entry.sha256) {
        throw new Error(`staged restore file verification failed ${entry.relative}`);
      }
    }
    if (merge) {
      for (const [relative, digest] of beforeMap) {
        if (relative === ".zeros-meta.json") continue;
        const staged = path.join(temp, ...relative.split("/"));
        if (!fs.existsSync(staged) || sha256File(staged) !== digest) {
          throw new Error(`pre-existing target file changed ${relative}`);
        }
      }
    }
    /* Atomic swap of the complete volume directory. */
    if (fs.existsSync(target)) {
      fs.renameSync(target, backup);
      try {
        fs.renameSync(temp, target);
      } catch (error) {
        fs.renameSync(backup, target);
        throw error;
      }
      fs.rmSync(backup, { recursive: true, force: true });
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(temp, target);
    }
    const bundleAfter = snapshotTree(bundle);
    if (bundleAfter.digest !== bundleBefore.digest) {
      throw new Error("bundle changed during restore");
    }
    return {
      ok: true,
      bundle,
      target,
      merge,
      restoredFiles: manifest.files.length,
      restoredDirectories: manifest.directories.length,
      metadataEntries: Object.keys(mergedMetadata).length,
      bundleUnchanged: true,
      bundleDigest: bundleAfter.digest,
    };
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    if (fs.existsSync(backup) && !fs.existsSync(target)) {
      try {
        fs.renameSync(backup, target);
      } catch {
        /* best-effort recovery */
      }
    }
    throw error;
  }
}

export function inspectVolume(rootInput) {
  const root = path.resolve(rootInput);
  const snapshot = snapshotTree(root);
  const metaPath = path.join(root, ".zeros-meta.json");
  let metadata = null;
  let problems = [];
  if (fs.existsSync(metaPath)) {
    try {
      const parsed = parseJsonText(fs.readFileSync(metaPath, "utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) problems.push(".zeros-meta.json is not an object");
      else metadata = parsed;
    } catch {
      problems.push(".zeros-meta.json is not valid JSON");
    }
  }
  return {
    root,
    treeSha256: snapshot.digest,
    files: snapshot.files,
    directories: snapshot.directories,
    links: snapshot.links,
    metadataEntries: metadata === null ? 0 : Object.keys(metadata).length,
    metadataSha256: fs.existsSync(metaPath) ? sha256File(metaPath) : null,
    problems,
  };
}

function main(argv) {
  const command = argv[0];
  if (command === "convert") {
    const source = argv[1];
    const bundle = argv[2];
    if (!source || !bundle) throw new Error("usage: volume-offline.mjs convert <oldVolumeDir> <bundleDir> [--report <file>]");
    const reportIndex = argv.indexOf("--report");
    const report = reportIndex >= 0 ? argv[reportIndex + 1] : undefined;
    const result = convertLegacyVolume(source, bundle, { report });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "verify") {
    const bundle = argv[1];
    if (!bundle) throw new Error("usage: volume-offline.mjs verify <bundleDir>");
    const result = verifyVolumeBundle(bundle);
    process.stdout.write(`volume verify: ok=${result.ok} files=${result.manifest?.files?.length ?? 0} directories=${result.manifest?.directories?.length ?? 0} tree=${result.treeSha256 ?? "none"}\n`);
    if (!result.ok) {
      for (const problem of result.problems) process.stderr.write(`- ${problem}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === "restore") {
    const bundle = argv[1];
    const target = argv[2];
    if (!bundle || !target) throw new Error("usage: volume-offline.mjs restore <bundleDir> <newVolumeDir> [--merge]");
    const result = restoreVolumeBundle(bundle, target, { merge: argv.includes("--merge") });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (command === "inspect") {
    const root = argv[1];
    if (!root) throw new Error("usage: volume-offline.mjs inspect <volumeDir>");
    process.stdout.write(`${JSON.stringify(inspectVolume(root), null, 2)}\n`);
    return;
  }
  throw new Error("usage: volume-offline.mjs convert|verify|restore|inspect ...");
}

export { BundleSchema, LegacySchema };

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`volume-offline: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
