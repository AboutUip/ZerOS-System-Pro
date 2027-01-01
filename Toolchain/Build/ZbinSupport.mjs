/**
 * Shared ZBIN/ZCP3 build cache support layer.
 *
 * ZbinCache.mjs owns the content-addressed storage format
 * (`zeros.zbin.cache/1`): deterministic manifests, blob hashes, self-healing
 * reads and pruning. This module adds the build-layer helpers shared by
 * zbin-build.mjs and the NAS build entry points:
 *
 * - canonical cache-key input builders for whole-target builds, objects,
 *   archives and links (format identity, language version, compiler/linker
 *   hashes, flags, include paths, source/header/import/archive hashes, kind);
 * - the default cache directory/environment policy;
 * - a small session wrapper around ZbinCache for lookup/store/prune/metrics
 *   and semantic bundle validation;
 * - artifact collection/materialization helpers with atomic writes;
 * - cache inspection/verification helpers for Toolchain/zbin-cache.mjs.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hashFile, sha256 } from "./Cache.mjs";
import { formatDriverMeta, formatDriversIndex, resolveObrc, validateDriverMetaBytes } from "./Plan.mjs";
import { runPool } from "./Pool.mjs";
import {
  ZBIN_CACHE_SCHEMA,
  ZBIN_FORMAT_IDENTITY,
  commitZbinCache,
  defaultZbinCacheDir,
  normalizeZbinCacheInput,
  pruneZbinCache,
  readZbinCache,
  removeZbinCacheEntry,
  stableStringify,
  writeZbinCache,
  zbinCacheKey,
  zbinCachePaths,
} from "./ZbinCache.mjs";

export {
  ZBIN_CACHE_SCHEMA,
  ZBIN_FORMAT_IDENTITY,
  commitZbinCache,
  defaultZbinCacheDir,
  normalizeZbinCacheInput,
  pruneZbinCache,
  readZbinCache,
  removeZbinCacheEntry,
  stableStringify,
  writeZbinCache,
  zbinCacheKey,
  zbinCachePaths,
};

export const ZBIN_LANGUAGE_VERSION = 2;
export const ZBIN_CACHE_ENV = Object.freeze({
  cacheDir: "ZEROS_ZBIN_CACHE_DIR",
  cacheMaxBytes: "ZEROS_ZBIN_CACHE_MAX_BYTES",
});

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(here, "../..");
let codecCache = null;
const requireFromHere = createRequire(import.meta.url);

function loadZbinView() {
  if (codecCache !== null) return codecCache;
  const modulePath = path.join(defaultRepoRoot, "Compiler/ObrLanguageTools/codecs/zbinView.js");
  codecCache = requireFromHere(modulePath);
  return codecCache;
}

function parseNonNegativeInteger(value, what) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) {
    throw new Error(`${what} must be a non-negative integer, got ${value}`);
  }
  return number;
}

/** Resolve the ZBIN cache directory: explicit CLI > env > repo `.cache/zbin`. */
export function resolveZbinCacheDir(repoRoot, { cacheDir = null, env = process.env } = {}) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  if (cacheDir !== null && cacheDir !== undefined && String(cacheDir).trim().length > 0) {
    return path.resolve(root, String(cacheDir));
  }
  const fromEnv = env?.[ZBIN_CACHE_ENV.cacheDir];
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    return path.resolve(root, fromEnv.trim());
  }
  return defaultZbinCacheDir(root);
}

/** Resolve the cache trim limit: explicit CLI > env > 0 (unlimited). */
export function resolveZbinCacheMaxBytes(cliValue = null, { env = process.env } = {}) {
  if (cliValue !== null && cliValue !== undefined) {
    return parseNonNegativeInteger(cliValue, "cache max bytes");
  }
  const fromEnv = env?.[ZBIN_CACHE_ENV.cacheMaxBytes];
  if (fromEnv === undefined || fromEnv === null || String(fromEnv).trim().length === 0) return 0;
  return parseNonNegativeInteger(String(fromEnv).trim(), ZBIN_CACHE_ENV.cacheMaxBytes);
}

export function toPosixPath(value) {
  return String(value ?? "").replace(/\\/g, "/");
}

/** Repo-relative path used as a portable cache-key identifier. */
export function normalizeZbinPath(repoRoot, filePath) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  const absolute = path.isAbsolute(String(filePath)) ? path.resolve(String(filePath)) : path.resolve(root, String(filePath));
  const relative = path.relative(root, absolute);
  return toPosixPath(relative.length > 0 ? relative : ".");
}

/** Build a normalized compiler/linker identity from a binary path or record. */
export function zbinToolIdentity(toolPath, { tool = null, tag = "" } = {}) {
  if (toolPath !== null && typeof toolPath === "object") {
    return normalizeToolIdentity(toolPath, tool ?? "");
  }
  const resolved = path.resolve(String(toolPath));
  if (!fs.existsSync(resolved)) throw new Error(`ZBIN tool not found: ${resolved}`);
  const derivedTool = tool ?? path.basename(resolved).replace(/\.exe$/i, "");
  return { tool: String(derivedTool), identity: hashFile(resolved), tag: String(tag ?? "") };
}

function normalizeToolIdentity(value, fallbackTool = "") {
  if (typeof value === "string") {
    if (value.length === 0) throw new Error("ZBIN tool identity must be non-empty");
    return { tool: String(fallbackTool), identity: value, tag: "" };
  }
  if (value === null || typeof value !== "object") throw new Error("ZBIN tool identity is missing");
  const tool = String(value.tool ?? fallbackTool ?? "");
  const identity = String(value.identity ?? value.sha256 ?? "");
  const tag = String(value.tag ?? "");
  if (identity.length === 0 && tag.length === 0) throw new Error("ZBIN tool identity requires identity or tag");
  return { tool, identity, tag };
}

/**
 * Canonicalize `-I/-isystem` include flags into the includes list (preserving
 * order and removing duplicates) so the same compile command hashes identically
 * whether includes are carried in flags or in a separate list.
 */
export function canonicalizeZbinFlags(flags, { repoRoot = defaultRepoRoot, includes = [] } = {}) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  const canonicalIncludes = [];
  const seen = new Set();
  const addInclude = (value) => {
    const normalized = normalizeZbinPath(root, value);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    canonicalIncludes.push(normalized);
  };
  for (const include of Array.isArray(includes) ? includes : []) addInclude(include);
  const canonicalFlags = [];
  const input = Array.isArray(flags) ? flags.map((flag) => String(flag)) : [];
  for (let index = 0; index < input.length; index += 1) {
    const flag = input[index];
    if ((flag === "-I" || flag === "-isystem") && index + 1 < input.length) {
      addInclude(input[index + 1]);
      index += 1;
      continue;
    }
    canonicalFlags.push(flag);
  }
  return { flags: canonicalFlags, includes: canonicalIncludes };
}

/** Summarize flags that affect ZBIN output; they stay in `flags` too. */
export function summarizeZbinFlags(flags, { languageVersion = ZBIN_LANGUAGE_VERSION } = {}) {
  const input = Array.isArray(flags) ? flags.map((flag) => String(flag)) : [];
  const summary = {
    languageVersion,
    heapBytes: null,
    debug: false,
    shared: false,
    driver: false,
  };
  for (let index = 0; index < input.length; index += 1) {
    const flag = input[index];
    if (flag === "--heap-bytes" && index + 1 < input.length) {
      summary.heapBytes = String(input[++index]);
    } else if (flag === "-debug" || flag === "--debug") summary.debug = true;
    else if (flag === "-shared" || flag === "--shared") summary.shared = true;
    else if (flag === "-driver" || flag === "--driver") summary.driver = true;
    else if (flag === "-version" && index + 1 < input.length) {
      const value = Number(input[++index]);
      if (Number.isInteger(value) && value > 0) summary.languageVersion = value;
    }
  }
  return summary;
}

function importNames(text) {
  const source = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu, "");
  return Array.from(source.matchAll(/^\s*import\s+(\w+(?:\.\w+)*(?:\.\*)?)(?=\s|;|@)/gmu), (match) => match[1]);
}

function headerRelatives(name) {
  const relatives = [`${name}.mr`];
  if (name.includes(".")) relatives.push(`${name.replace(/\./g, "/")}.mr`);
  return relatives;
}

function resolveHeaderFile(name, directories) {
  for (const directory of directories) {
    for (const relative of headerRelatives(name)) {
      const candidate = path.join(directory, relative);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/** Public module headers in a kernel or driver source directory. */
export function publicHeadersForSource(repoRoot, source) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  const dir = path.dirname(path.resolve(source));
  const rel = toPosixPath(path.relative(root, dir));
  if (!rel.startsWith("ZerOS-PRO/Kernel/") && !rel.startsWith("Driver/")) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".mr"))
    .map((name) => name.slice(0, -3))
    .sort();
}

/**
 * Transitive header, manifest and declared implementation digest collection.
 * Uses repo-relative paths so keys stay stable across checkout locations.
 */
export function computeImportHeaderHashes({
  source,
  includes = [],
  repoRoot = defaultRepoRoot,
  extraHeaders = [],
}) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  const sourcePath = path.resolve(source);
  const directories = new Set([path.dirname(sourcePath), ...includes.map((dir) => path.resolve(root, dir))]);
  const seen = new Map();
  const seenFiles = new Set();
  const missing = [];
  let visit = null;
  const visitFileImports = (file) => {
    if (seenFiles.has(file)) return;
    seenFiles.add(file);
    directories.add(path.dirname(file));
    for (const inner of importNames(fs.readFileSync(file, "utf8"))) visit(inner);
  };
  visit = (name) => {
    if (seen.has(name)) return;
    if (name.endsWith(".*")) {
      const prefix = name.slice(0, -2);
      const children = new Set();
      for (const dir of directories) {
        const childDir = path.join(dir, ...prefix.split("."));
        if (!fs.statSync(childDir, { throwIfNoEntry: false })?.isDirectory()) continue;
        for (const entry of fs.readdirSync(childDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith(".mr")) children.add(`${prefix}.${entry.name.slice(0, -3)}`);
        }
      }
      seen.set(name, sha256([...children].sort().join("\n")));
      for (const child of children) visit(child);
      return;
    }
    const found = resolveHeaderFile(name, directories);
    if (found === null) {
      seen.set(name, null);
      missing.push(name);
      return;
    }
    seen.set(name, "#visiting");
    const text = fs.readFileSync(found, "utf8");
    let digest = sha256(text);
    const base = found.endsWith(".mr") ? found.slice(0, -3) : found;
    const manifestPath = `${base}.manifest`;
    if (fs.existsSync(manifestPath)) {
      const manifest = fs.readFileSync(manifestPath, "utf8");
      digest = sha256(`${digest}\nmanifest\n${manifest}`);
      for (const line of manifest.split(/\r?\n/)) {
        const [, field, value] = /^\s*(impl|depends|requires|zdll)\s+(.+?)\s*$/u.exec(line) ?? [];
        if (field === "impl") {
          const implPath = path.resolve(path.dirname(manifestPath), value);
          if (!fs.existsSync(implPath)) continue;
          digest = sha256(`${digest}\nimpl\n${normalizeZbinPath(root, implPath)}\n${fs.readFileSync(implPath, "utf8")}`);
          visitFileImports(implPath);
        } else if (field === "zdll") {
          const sidecar = path.resolve(path.dirname(manifestPath), `${value}.obrmeta`);
          if (fs.existsSync(sidecar)) digest = sha256(`${digest}\nobrmeta\n${hashFile(sidecar)}`);
        } else if (field) {
          visit(value.split(/\s+/u)[0]);
        }
      }
    }
    seen.set(name, digest);
    for (const inner of importNames(text)) visit(inner);
  };
  for (const name of importNames(fs.readFileSync(sourcePath, "utf8"))) visit(name);
  for (const name of extraHeaders) visit(name);
  return {
    hashes: [...seen.entries()].sort(([left], [right]) => left.localeCompare(right)),
    missing: missing.sort(),
  };
}

export function zbinHeaderDigestList(sourceIdentifier, headerResult) {
  return headerResult.hashes.map(([name, digest]) => ({
    path: `${sourceIdentifier}::${name}`,
    sha256: digest ?? sha256(`missing-header:${name}`),
  }));
}

function resolveSourceEntry(repoRoot, item) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  if (typeof item === "string") {
    const absolute = path.isAbsolute(item) ? path.resolve(item) : path.resolve(root, item);
    return {
      absolute,
      path: normalizeZbinPath(root, absolute),
      sha256: hashFile(absolute),
      data: null,
    };
  }
  if (item === null || typeof item !== "object") throw new Error("ZBIN source entry must be a path or object");
  const rawPath = String(item.path ?? item.file ?? "");
  if (rawPath.length === 0) throw new Error("ZBIN source entry requires a path");
  const absolute = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(root, rawPath);
  const displayPath = normalizeZbinPath(root, absolute);
  let digest = typeof item.sha256 === "string" ? item.sha256 : null;
  if (digest === null) {
    const value = item.data ?? item.bytes;
    if (Buffer.isBuffer(value)) digest = sha256(value);
    else if (value instanceof Uint8Array) digest = sha256(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    else if (typeof value === "string") digest = sha256(Buffer.from(value, "utf8"));
    else digest = hashFile(absolute);
  }
  return { absolute, path: displayPath, sha256: digest, data: item.data ?? item.bytes ?? null };
}

function normalizeCompilerInput(compiler, defaultTool = "obrc") {
  if (typeof compiler === "string") {
    if (fs.existsSync(compiler)) return zbinToolIdentity(compiler, { tool: defaultTool });
    return normalizeToolIdentity(compiler, defaultTool);
  }
  if (compiler === null || typeof compiler !== "object") throw new Error("ZBIN build input requires compiler identity");
  if (typeof compiler.path === "string" && compiler.identity === undefined && compiler.sha256 === undefined) {
    return zbinToolIdentity(compiler.path, { tool: compiler.tool ?? defaultTool, tag: compiler.tag ?? "" });
  }
  return normalizeToolIdentity(compiler, compiler.tool ?? defaultTool);
}

function buildObrSourceInput({
  repoRoot = defaultRepoRoot,
  action = "zbin:build",
  targetId,
  kind = null,
  compiler,
  flags = [],
  includes = [],
  sources = [],
  headers = undefined,
  extraHeadersForSource = undefined,
  options = {},
  languageVersion = ZBIN_LANGUAGE_VERSION,
  format = null,
  libraries = [],
  objects = [],
  archives = [],
}) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  const sourceEntries = (Array.isArray(sources) ? sources : []).map((item) => resolveSourceEntry(root, item));
  if (sourceEntries.length === 0) throw new Error("ZBIN source build requires at least one source");
  const canonical = canonicalizeZbinFlags(flags, { repoRoot: root, includes });
  const normalizedFlags = canonical.flags;
  const flagSummary = summarizeZbinFlags(normalizedFlags, { languageVersion });
  const normalizedIncludes = canonical.includes;
  const includeAbsolute = normalizedIncludes.map((dir) => path.resolve(root, dir));
  let headerEntries = headers;
  let missingHeaders = [];
  if (!Array.isArray(headerEntries)) {
    headerEntries = [];
    const searchDirs = [...new Set([...sourceEntries.map((source) => path.dirname(source.absolute)), ...includeAbsolute])];
    for (const source of sourceEntries) {
      const extraHeaders = typeof extraHeadersForSource === "function"
        ? extraHeadersForSource(source.absolute, source.path)
        : publicHeadersForSource(root, source.absolute);
      const headerResult = computeImportHeaderHashes({
        source: source.absolute,
        includes: searchDirs,
        repoRoot: root,
        extraHeaders,
      });
      headerEntries.push(...zbinHeaderDigestList(source.path, headerResult));
      missingHeaders.push(...headerResult.missing.map((name) => `${source.path}::${name}`));
    }
  }
  missingHeaders = [...new Set(missingHeaders)].sort();
  const resolvedKind = kind ?? (flagSummary.driver ? "driver" : flagSummary.shared ? "shared" : "executable");
  const finalOptions = {
    ...flagSummary,
    ...options,
    kind: resolvedKind,
    includes: normalizedIncludes,
    missingHeaders,
  };
  const input = {
    action,
    target: String(targetId ?? ""),
    format: format ? { ...ZBIN_FORMAT_IDENTITY, ...format } : { ...ZBIN_FORMAT_IDENTITY },
    compiler: normalizeCompilerInput(compiler, "obrc"),
    flags: normalizedFlags,
    options: finalOptions,
    sources: sourceEntries.map((source) => ({ path: source.path, sha256: source.sha256 })),
    headers: headerEntries,
    libraries,
    objects,
    archives,
  };
  return normalizeZbinCacheInput(input);
}

/**
 * Whole-target Obr source build input (build-guest / build-kernel ZBIN path).
 * Covers format/ABI/ISA/endian/instruction/register identity, language version,
 * compiler hash, target id/kind, all flags, include paths, source hashes and
 * transitive header/import/manifest/impl hashes.
 */
export function buildZbinSourceTargetInput(options) {
  return buildObrSourceInput({ ...options, action: options.action ?? "zbin:build" });
}

/** Single ZBIN kind=4 object compile input (`obrc -c -zbin`). */
export function buildZbinObjectCacheInput({
  repoRoot = defaultRepoRoot,
  targetId = null,
  source,
  compiler,
  flags = ["-c", "-zbin"],
  includes = [],
  headers = undefined,
  extraHeaders = [],
  options = {},
  languageVersion = ZBIN_LANGUAGE_VERSION,
  format = null,
}) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  const sourceEntry = resolveSourceEntry(root, source);
  const inferredTarget = targetId ?? path.basename(sourceEntry.path).replace(/\.obr$/i, "");
  const canonical = canonicalizeZbinFlags(flags, { repoRoot: root, includes });
  const flagSummary = summarizeZbinFlags(canonical.flags, { languageVersion });
  const includeAbsolute = canonical.includes.map((dir) => path.resolve(root, dir));
  let headerEntries = headers;
  let missingHeaders = [];
  if (!Array.isArray(headerEntries)) {
    const headerResult = computeImportHeaderHashes({
      source: sourceEntry.absolute,
      includes: includeAbsolute,
      repoRoot: root,
      extraHeaders,
    });
    headerEntries = zbinHeaderDigestList(sourceEntry.path, headerResult);
    missingHeaders = headerResult.missing.map((name) => `${sourceEntry.path}::${name}`).sort();
  }
  const finalOptions = {
    ...flagSummary,
    ...options,
    kind: "object",
    includes: canonical.includes,
    missingHeaders,
  };
  return normalizeZbinCacheInput({
    action: "zbin:object",
    target: String(inferredTarget),
    format: format ? { ...ZBIN_FORMAT_IDENTITY, ...format } : { ...ZBIN_FORMAT_IDENTITY },
    compiler: normalizeCompilerInput(compiler, "obrc"),
    flags: canonical.flags,
    options: finalOptions,
    sources: [{ path: sourceEntry.path, sha256: sourceEntry.sha256 }],
    headers: headerEntries,
    libraries: [],
    objects: [],
    archives: [],
  });
}

function resolveMemberDigest(repoRoot, member, index) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  if (typeof member === "string") {
    const absolute = path.isAbsolute(member) ? path.resolve(member) : path.resolve(root, member);
    return { name: path.basename(absolute), sha256: hashFile(absolute), absolute };
  }
  if (member === null || typeof member !== "object") throw new Error(`ZBIN archive member[${index}] is invalid`);
  const name = String(member.name ?? "");
  if (name.length === 0) throw new Error(`ZBIN archive member[${index}] requires a name`);
  let digest = typeof member.sha256 === "string" ? member.sha256 : null;
  let absolute = null;
  if (digest === null && (member.path !== undefined || member.file !== undefined)) {
    const raw = String(member.path ?? member.file);
    absolute = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    digest = hashFile(absolute);
  }
  if (digest === null) {
    const value = member.data ?? member.bytes;
    if (Buffer.isBuffer(value)) digest = sha256(value);
    else if (value instanceof Uint8Array) digest = sha256(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    else if (typeof value === "string") digest = sha256(Buffer.from(value, "utf8"));
    else throw new Error(`ZBIN archive member ${name} requires path, data or sha256`);
  }
  return { name, sha256: digest, absolute };
}

/** ZBIN kind=5 archive input (`obrar r --zbin`): member names/hashes/order. */
export function buildZbinArchiveCacheInput({
  repoRoot = defaultRepoRoot,
  targetId = "archive",
  members = [],
  compiler,
  flags = [],
  includes = [],
  options = {},
  languageVersion = ZBIN_LANGUAGE_VERSION,
  format = null,
}) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  const normalizedMembers = (Array.isArray(members) ? members : []).map((member, index) =>
    resolveMemberDigest(root, member, index),
  );
  if (normalizedMembers.length === 0) throw new Error("ZBIN archive requires at least one member");
  const canonical = canonicalizeZbinFlags(flags, { repoRoot: root, includes });
  const flagSummary = summarizeZbinFlags(canonical.flags, { languageVersion });
  const finalOptions = {
    ...flagSummary,
    ...options,
    kind: "archive",
    includes: canonical.includes,
    members: normalizedMembers.map((member) => ({ name: member.name, sha256: member.sha256 })),
  };
  return normalizeZbinCacheInput({
    action: "zbin:archive",
    target: String(targetId),
    format: format ? { ...ZBIN_FORMAT_IDENTITY, ...format } : { ...ZBIN_FORMAT_IDENTITY },
    compiler: normalizeCompilerInput(compiler, "obrar"),
    flags: canonical.flags,
    options: finalOptions,
    sources: [],
    headers: [],
    libraries: [],
    objects: normalizedMembers.map((member) => ({ path: member.name, sha256: member.sha256 })),
    archives: [],
  });
}

function archiveBytes(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  throw new Error("ZBIN archive data must be bytes");
}

function archiveRecordsFromBytes(bytes) {
  const image = loadZbinView().parseZbin(bytes);
  if (image.kindName !== "archive") throw new Error("ZBIN link archive input is not a kind=5 archive");
  return {
    sha256: sha256(bytes),
    members: image.members.map((member) => ({ name: member.name, sha256: sha256(member.object) })),
  };
}

function resolveObjectDigest(repoRoot, item, index) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  if (typeof item === "string") {
    const absolute = path.isAbsolute(item) ? path.resolve(item) : path.resolve(root, item);
    return { path: normalizeZbinPath(root, absolute), sha256: hashFile(absolute) };
  }
  if (item === null || typeof item !== "object") throw new Error(`ZBIN link object[${index}] is invalid`);
  let digest = typeof item.sha256 === "string" ? item.sha256 : null;
  let display = item.path ?? item.name ?? "";
  if (digest === null && (item.path !== undefined || item.file !== undefined)) {
    const raw = String(item.path ?? item.file);
    const absolute = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    digest = hashFile(absolute);
    display = normalizeZbinPath(root, absolute);
  }
  if (digest === null) {
    const value = item.data ?? item.bytes;
    if (Buffer.isBuffer(value)) digest = sha256(value);
    else if (value instanceof Uint8Array) digest = sha256(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    else if (typeof value === "string") digest = sha256(Buffer.from(value, "utf8"));
    else throw new Error(`ZBIN link object[${index}] requires path, data or sha256`);
  }
  if (String(display).length === 0) throw new Error(`ZBIN link object[${index}] requires a name`);
  return { path: toPosixPath(String(display)), sha256: digest };
}

function resolveLinkArchive(repoRoot, item, index) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  if (typeof item === "string") {
    const absolute = path.isAbsolute(item) ? path.resolve(item) : path.resolve(root, item);
    const bytes = fs.readFileSync(absolute);
    const records = archiveRecordsFromBytes(bytes);
    return { name: normalizeZbinPath(root, absolute), sha256: records.sha256, members: records.members };
  }
  if (item === null || typeof item !== "object") throw new Error(`ZBIN link archive[${index}] is invalid`);
  const rawName = String(item.name ?? item.path ?? item.file ?? "");
  if (item.data !== undefined || item.bytes !== undefined) {
    const bytes = archiveBytes(item.data ?? item.bytes);
    const records = archiveRecordsFromBytes(bytes);
    if (rawName.length === 0) throw new Error(`ZBIN link archive[${index}] requires a name`);
    return { name: toPosixPath(rawName), sha256: records.sha256, members: records.members };
  }
  if (item.path !== undefined || item.file !== undefined) {
    const raw = String(item.path ?? item.file);
    const absolute = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    const bytes = fs.readFileSync(absolute);
    const records = archiveRecordsFromBytes(bytes);
    return {
      name: rawName.length > 0 ? toPosixPath(rawName) : normalizeZbinPath(root, absolute),
      sha256: records.sha256,
      members: records.members,
    };
  }
  if (rawName.length === 0) throw new Error(`ZBIN link archive[${index}] requires a name`);
  if (!Array.isArray(item.members)) throw new Error(`ZBIN link archive ${rawName} requires members or archive bytes`);
  const members = item.members.map((member) => {
    const normalized = resolveMemberDigest(root, member, index);
    return { name: normalized.name, sha256: normalized.sha256 };
  });
  if (typeof item.sha256 !== "string") throw new Error(`ZBIN link archive ${rawName} requires sha256`);
  return { name: toPosixPath(rawName), sha256: item.sha256, members };
}

/**
 * ZBIN link input (`obrld -zbin`): object hashes in order, archive hashes and
 * member hashes, linker and compiler identities, link flags/includes/options.
 */
export function buildZbinLinkCacheInput({
  repoRoot = defaultRepoRoot,
  targetId = "link",
  objects = [],
  archives = [],
  compiler = null,
  linker = null,
  flags = [],
  includes = [],
  options = {},
  languageVersion = ZBIN_LANGUAGE_VERSION,
  format = null,
}) {
  const root = path.resolve(repoRoot ?? defaultRepoRoot);
  if (compiler === null && linker === null) throw new Error("ZBIN link input requires a linker identity");
  const compilerIdentity = compiler === null ? null : normalizeCompilerInput(compiler, "obrc");
  const linkerIdentity = linker === null ? null : normalizeCompilerInput(linker, "obrld");
  const canonical = canonicalizeZbinFlags(flags, { repoRoot: root, includes });
  const flagSummary = summarizeZbinFlags(canonical.flags, { languageVersion });
  const objectEntries = (Array.isArray(objects) ? objects : []).map((item, index) => resolveObjectDigest(root, item, index));
  if (objectEntries.length === 0) throw new Error("ZBIN link input requires at least one object");
  const archiveEntries = (Array.isArray(archives) ? archives : []).map((item, index) => resolveLinkArchive(root, item, index));
  const kind = options.kind ?? (flagSummary.driver ? "driver" : flagSummary.shared ? "shared" : "executable");
  const finalOptions = {
    ...flagSummary,
    ...options,
    kind,
    includes: canonical.includes,
    ...(compilerIdentity !== null ? { compiler: compilerIdentity } : {}),
    ...(linkerIdentity !== null ? { linker: linkerIdentity } : {}),
  };
  return normalizeZbinCacheInput({
    action: "zbin:link",
    target: String(targetId),
    format: format ? { ...ZBIN_FORMAT_IDENTITY, ...format } : { ...ZBIN_FORMAT_IDENTITY },
    compiler: compilerIdentity ?? linkerIdentity,
    flags: canonical.flags,
    options: finalOptions,
    sources: [],
    headers: [],
    libraries: [],
    objects: objectEntries,
    archives: archiveEntries,
  });
}

/** Sync atomic file write used to materialize cached artifacts. */
export function atomicWriteFileSync(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, filePath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function normalizeArtifactList(artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) throw new Error("ZBIN artifact bundle is empty");
  const seen = new Set();
  return artifacts.map((artifact, index) => {
    if (artifact === null || typeof artifact !== "object") throw new Error(`ZBIN artifact[${index}] is invalid`);
    const name = String(artifact.name ?? "");
    if (name.length === 0) throw new Error(`ZBIN artifact[${index}] requires a name`);
    if (seen.has(name)) throw new Error(`ZBIN artifact bundle has duplicate artifact ${name}`);
    seen.add(name);
    if (name.includes("\u0000") || name.includes("..") || name.startsWith("/")) {
      throw new Error(`ZBIN artifact ${name} has an invalid name`);
    }
    const data = artifact.data ?? artifact.bytes;
    if (data === undefined) throw new Error(`ZBIN artifact ${name} requires data`);
    return { name, data: Buffer.from(data) };
  });
}

/**
 * Validate a primary ZBIN artifact plus optional `.debug`/`.obrmeta`/`.drvmeta` sidecars.
 * Used as the semantic bundle validator on cache hits.
 */
export function validateZbinArtifactBundle({
  artifacts,
  primaryName = null,
  expectedKind = null,
  requireDebug = false,
  requireDriverMeta = false,
} = {}) {
  const list = normalizeArtifactList(artifacts);
  const sidecarSuffixes = [".debug", ".obrmeta", ".drvmeta"];
  const suffixOf = (name) => sidecarSuffixes.find((suffix) => name.endsWith(suffix)) ?? null;
  let primaryArtifact;
  if (primaryName !== null && primaryName !== undefined) {
    const want = String(primaryName);
    primaryArtifact = list.find((artifact) => artifact.name === want);
    if (!primaryArtifact) throw new Error(`ZBIN artifact bundle missing primary ${want}`);
    for (const artifact of list) {
      if (artifact.name === want) continue;
      const suffix = suffixOf(artifact.name);
      if (suffix === null || artifact.name !== `${want}${suffix}`) {
        throw new Error(`ZBIN artifact bundle contains unknown sidecar or artifact ${artifact.name}`);
      }
    }
  } else {
    const candidates = list.filter((artifact) => suffixOf(artifact.name) === null);
    if (candidates.length !== 1) throw new Error("ZBIN artifact bundle primary artifact is ambiguous");
    primaryArtifact = candidates[0];
    for (const artifact of list) {
      if (artifact === primaryArtifact) continue;
      const suffix = suffixOf(artifact.name);
      if (suffix === null || artifact.name !== `${primaryArtifact.name}${suffix}`) {
        throw new Error(`ZBIN artifact bundle sidecar ${artifact.name} does not belong to primary ${primaryArtifact.name}`);
      }
    }
  }
  const view = loadZbinView();
  const image = view.parseZbin(primaryArtifact.data);
  if (expectedKind !== null && expectedKind !== undefined && image.kindName !== expectedKind) {
    throw new Error(`ZBIN artifact kind mismatch: expected ${expectedKind}, got ${image.kindName}`);
  }
  const debugEntry = list.find((artifact) => artifact.name === `${primaryArtifact.name}.debug`);
  if (requireDebug && !debugEntry) throw new Error("ZBIN artifact bundle missing debug sidecar");
  if (debugEntry) view.validateZbinDebug(debugEntry.data, image);
  const driverMeta = list.find((artifact) => artifact.name === `${primaryArtifact.name}.drvmeta`);
  if (requireDriverMeta && !driverMeta) throw new Error("ZBIN artifact bundle missing driver metadata sidecar");
  if (driverMeta) validateDriverMetaBytes(driverMeta.data, "ZBIN driver metadata sidecar");
  return {
    primaryName: primaryName ?? null,
    image,
    hasDebug: Boolean(debugEntry),
    hasDriverMeta: Boolean(driverMeta),
  };
}

/** Read primary output and existing sidecars into a cache artifact bundle. */
export function collectZbinOutputArtifacts(outputPath, primaryName, { requireDebug = false } = {}) {
  if (!fs.existsSync(outputPath)) throw new Error(`ZBIN build did not write output ${outputPath}`);
  const artifacts = [{ name: String(primaryName), data: fs.readFileSync(outputPath) }];
  for (const suffix of [".debug", ".obrmeta", ".drvmeta"]) {
    const sidecar = `${outputPath}${suffix}`;
    if (fs.existsSync(sidecar)) artifacts.push({ name: `${primaryName}${suffix}`, data: fs.readFileSync(sidecar) });
  }
  if (requireDebug && !artifacts.some((artifact) => artifact.name === `${primaryName}.debug`)) {
    throw new Error(`ZBIN build did not write debug sidecar ${outputPath}.debug`);
  }
  return artifacts;
}

function compileGuestImage(compiler, repoRoot, target, flags, output) {
  return new Promise((resolve, reject) => {
    const child = spawn(compiler, [...target.sources, ...flags, "-o", output], { cwd: repoRoot, windowsHide: true });
    const diagnostics = [];
    child.stdout.on("data", (chunk) => diagnostics.push(chunk));
    child.stderr.on("data", (chunk) => diagnostics.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const text = Buffer.concat(diagnostics).toString("utf8").trim();
      if (code !== 0) reject(new Error(`${target.sources[0]}\n${text || `obrc exited with ${signal ?? code}`}`));
      else {
        if (text) process.stdout.write(`${text}\n`);
        resolve();
      }
    });
  });
}

export async function buildGuestImages({
  repoRoot, root, targets, driverTargets, jobs, incremental, cacheDir, cacheMaxBytes,
  force, verify, check, verbose, validate, onFailure,
}) {
  const compiler = resolveObrc(repoRoot);
  if (!fs.existsSync(compiler)) throw new Error(`Obr compiler not found: ${compiler}`);
  const compilerIdentity = incremental ? zbinToolIdentity(compiler, { tool: "obrc" }) : null;
  const cache = incremental ? new ZbinBuildCache({ cacheDir, maxBytes: cacheMaxBytes, force, read: !force }) : null;
  const metrics = { hits: 0, misses: 0, corrupt: 0 };
  const parent = path.dirname(root);
  fs.mkdirSync(parent, { recursive: true });
  const stage = fs.mkdtempSync(path.join(parent, ".zeros-build-"));
  const staged = new Map();
  try {
    const outputPaths = new Set();
    function stagedPath(target, output) {
      const relative = path.relative(root, output);
      const key = process.platform === "win32" ? relative.toLowerCase() : relative;
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || outputPaths.has(key)) {
        throw new Error(`invalid or duplicate output for ${target.id}: ${output}`);
      }
      outputPaths.add(key);
      return path.join(stage, relative);
    }
    for (const target of targets) {
      if (target.temporary) continue;
      const outputs = [target.output, ...(target.aliases ?? [])];
      staged.set(target, outputs.map((output) => ({ output, stage: stagedPath(target, output) })));
    }
    await runPool(targets, jobs, async (target, index) => {
      const [primary, ...aliases] = staged.get(target) ?? [];
      const output = primary?.stage ?? path.join(stage, ".checks", String(index), target.outputName);
      const primaryName = path.basename(output);
      const expectedKind = [null, "executable", "shared", "driver"][target.kind];
      if (!expectedKind) throw new Error(`unknown image kind ${target.kind}`);
      const flags = [
        ...(target.modeFlags ?? ["-zbin"]),
        ...target.flags,
      ];
      const driverMeta = target.driverMeta ? formatDriverMeta(target.driverMeta) : null;
      const validateArtifacts = (artifacts) => {
        const bundle = validateZbinArtifactBundle({ artifacts, primaryName, expectedKind, requireDebug: target.debug, requireDriverMeta: driverMeta !== null });
        if (bundle.hasDebug !== Boolean(target.debug)) throw new Error("debug sidecar differs from build options");
        const moduleMeta = artifacts.some(({ name }) => name === `${primaryName}.obrmeta`);
        if (moduleMeta !== (target.kind === 2)) throw new Error("module metadata sidecar differs from target kind");
        const sidecar = artifacts.find(({ name }) => name === `${primaryName}.drvmeta`);
        if ((sidecar?.data.toString("utf8") ?? null) !== driverMeta) throw new Error("driver metadata differs from build plan");
      };
      const compile = async (dest) => {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        await compileGuestImage(compiler, repoRoot, target, flags, dest);
        if (driverMeta !== null) fs.writeFileSync(`${dest}.drvmeta`, driverMeta);
        const artifacts = collectZbinOutputArtifacts(dest, primaryName);
        validateArtifacts(artifacts);
        return artifacts;
      };
      let artifacts;
      if (cache && !target.temporary) {
        const input = buildZbinSourceTargetInput({
          repoRoot, targetId: target.id, kind: expectedKind, compiler: compilerIdentity,
          flags, includes: target.includes, sources: target.sources,
          options: {
            outputName: primaryName,
            ...(target.manifest ? { manifest: hashFile(target.manifest) } : {}),
            ...(driverMeta === null ? {} : { driverMeta: target.driverMeta }),
          },
        });
        const cached = await cache.lookup(input, { validateArtifacts });
        if (cached.hit) {
          metrics.hits += 1;
          artifacts = cached.artifacts;
          writeZbinArtifactBundle({ artifacts, outputPath: output, primaryName });
        } else {
          metrics.misses += 1;
          if (cached.status === "corrupt") {
            metrics.corrupt += 1;
            console.error(`${target.id}: rebuilding corrupt ZBIN cache entry: ${cached.reason}`);
          }
          artifacts = await compile(output);
          await cache.store(input, artifacts);
        }
        if (verbose) console.log(`${cached.hit ? "hit " : "miss"} ${target.id}`);
      } else {
        artifacts = await compile(output);
      }
      if (verify) {
        const rebuilt = await compile(path.join(stage, ".verify", String(index), primaryName));
        const identical = artifacts.length === rebuilt.length && artifacts.every(({ name, data }) =>
          rebuilt.some((entry) => entry.name === name && data.equals(entry.data)));
        if (!identical) throw new Error("verification build produced different image or sidecar bytes");
        if (verbose) console.log(`verify ${target.id} sha256=${sha256(artifacts[0].data)}`);
      }
      for (const alias of aliases) {
        writeZbinArtifactBundle({ artifacts, outputPath: alias.stage, primaryName });
      }
    }, { onFailure });
    validate(stage);
    if (!check) {
      for (const [target, outputs] of staged) {
        const primaryName = path.basename(outputs[0].stage);
        for (const output of outputs) {
          const artifacts = collectZbinOutputArtifacts(output.stage, primaryName);
          writeZbinArtifactBundle({ artifacts, outputPath: output.output, primaryName, removeAbsentModuleMeta: true });
          if (target.chmod !== undefined) fs.chmodSync(output.output, target.chmod);
        }
      }
      if (targets.some((target) => target.driverMeta)) {
        const names = driverTargets.filter((target) => target.driverMetaOutput && fs.existsSync(target.driverMetaOutput))
          .map((target) => path.basename(target.driverMetaOutput));
        atomicWriteFileSync(path.join(root, "drivers", "drivers.index"), formatDriversIndex(names));
      }
    }
    if (cache && cacheMaxBytes > 0) await cache.prune();
    return metrics;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

/** Atomically materialize cached artifacts next to `outputPath`. */
export function writeZbinArtifactBundle({
  artifacts,
  outputPath,
  primaryName,
  removeAbsentDebug = true,
  removeAbsentDriverMeta = true,
  removeAbsentModuleMeta = false,
} = {}) {
  const list = normalizeArtifactList(artifacts);
  const names = new Set(list.map((artifact) => artifact.name));
  for (const artifact of list) {
    let destination;
    if (artifact.name === primaryName) destination = outputPath;
    else if (artifact.name === `${primaryName}.debug`) destination = `${outputPath}.debug`;
    else if (artifact.name === `${primaryName}.obrmeta`) destination = `${outputPath}.obrmeta`;
    else if (artifact.name === `${primaryName}.drvmeta`) destination = `${outputPath}.drvmeta`;
    else throw new Error(`ZBIN artifact bundle contains unknown artifact ${artifact.name}`);
    atomicWriteFileSync(destination, artifact.data);
  }
  if (removeAbsentDebug && !names.has(`${primaryName}.debug`)) {
    fs.rmSync(`${outputPath}.debug`, { force: true });
  }
  if (removeAbsentDriverMeta && !names.has(`${primaryName}.drvmeta`)) {
    fs.rmSync(`${outputPath}.drvmeta`, { force: true });
  }
  if (removeAbsentModuleMeta && !names.has(`${primaryName}.obrmeta`)) {
    fs.rmSync(`${outputPath}.obrmeta`, { force: true });
  }
}

/** Session wrapper around ZbinCache with lookup/store/prune and metrics. */
export class ZbinBuildCache {
  constructor({
    cacheDir,
    maxBytes = 0,
    read = true,
    write = true,
    force = false,
    onCorrupt = null,
  } = {}) {
    if (!cacheDir) throw new Error("ZbinBuildCache requires cacheDir");
    this.cacheDir = path.resolve(cacheDir);
    this.maxBytes = parseNonNegativeInteger(maxBytes ?? 0, "maxBytes");
    this.read = Boolean(read);
    this.write = Boolean(write);
    this.force = Boolean(force);
    this.onCorrupt = onCorrupt;
    this.metrics = { hits: 0, misses: 0, corrupt: 0, written: 0, pruned: null };
  }

  async lookup(input, { validateArtifact = null, validateArtifacts = null } = {}) {
    const normalized = normalizeZbinCacheInput(input);
    const key = zbinCacheKey(normalized);
    if (this.force) return { hit: false, status: "forced", key, input: normalized };
    if (!this.read) return { hit: false, status: "disabled", key, input: normalized };
    const cached = await readZbinCache(this.cacheDir, key, {
      expectedInput: normalized,
      validateArtifact,
    });
    if (cached.hit) {
      if (typeof validateArtifacts === "function") {
        try {
          await validateArtifacts(cached.artifacts, cached.manifest);
        } catch (error) {
          await removeZbinCacheEntry(this.cacheDir, key);
          this.metrics.corrupt += 1;
          const reason = `artifact validation failed: ${error?.message ?? error}`;
          if (typeof this.onCorrupt === "function") this.onCorrupt({ key, input: normalized, reason });
          return { hit: false, status: "corrupt", corrupt: true, key, input: normalized, reason };
        }
      }
      this.metrics.hits += 1;
      return { ...cached, input: normalized };
    }
    if (cached.status === "corrupt") {
      this.metrics.corrupt += 1;
      if (typeof this.onCorrupt === "function") this.onCorrupt({ key, input: normalized, reason: cached.reason });
    } else {
      this.metrics.misses += 1;
    }
    return { ...cached, key, input: normalized };
  }

  async store(input, artifacts) {
    if (!this.write) return null;
    const normalized = normalizeZbinCacheInput(input);
    const key = zbinCacheKey(normalized);
    const committed = await commitZbinCache(this.cacheDir, key, normalized, artifacts);
    this.metrics.written += 1;
    return committed;
  }

  async prune() {
    this.metrics.pruned = await pruneZbinCache(this.cacheDir, this.maxBytes);
    return this.metrics.pruned;
  }
}

export async function clearZbinCache(cacheDir) {
  const root = path.resolve(cacheDir);
  const entriesDir = path.join(root, "entries");
  let removed = 0;
  let bytes = 0;
  async function walk(dir) {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const stat = await fsp.stat(full);
        removed += 1;
        bytes += stat.size;
      }
    }
  }
  await walk(entriesDir);
  await fsp.rm(entriesDir, { recursive: true, force: true });
  return { removed, bytes };
}

/** Scan cache manifests for diagnostics (no mutation). */
export async function listZbinCache(cacheDir) {
  const root = path.resolve(cacheDir);
  const entriesDir = path.join(root, "entries");
  const entries = [];
  let files = [];
  async function walk(dir) {
    let list = [];
    try {
      list = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of list) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name.endsWith(".json")) files.push(full);
    }
  }
  await walk(entriesDir);
  files.sort();
  let totalBytes = 0;
  let artifacts = 0;
  for (const manifestPath of files) {
    const key = path.basename(manifestPath, ".json");
    let manifest;
    try {
      manifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    } catch (error) {
      entries.push({ key, path: manifestPath, corrupt: true, reason: `manifest JSON invalid: ${error?.message ?? error}` });
      continue;
    }
    const dir = path.dirname(manifestPath);
    let bytes = 0;
    if (Array.isArray(manifest.artifacts)) artifacts += manifest.artifacts.length;
    try {
      const stat = await fsp.stat(manifestPath);
      bytes += stat.size;
      const names = await fsp.readdir(dir);
      for (const name of names) {
        if (!name.startsWith(`${key}.`)) continue;
        if (!name.endsWith(".bin")) continue;
        bytes += (await fsp.stat(path.join(dir, name))).size;
      }
    } catch {
      /* diagnostics tolerate races */
    }
    totalBytes += bytes;
    entries.push({
      key,
      path: manifestPath,
      corrupt: false,
      action: manifest?.input?.action ?? null,
      target: manifest?.input?.target ?? null,
      schema: manifest?.schema ?? null,
      artifacts: Array.isArray(manifest.artifacts)
        ? manifest.artifacts.map((artifact) => ({ name: artifact?.name ?? "", bytes: artifact?.bytes ?? 0, sha256: artifact?.sha256 ?? null }))
        : [],
      bytes,
    });
  }
  const corrupt = entries.filter((entry) => entry.corrupt).length;
  return { cacheDir: root, entries, count: entries.length, valid: entries.length - corrupt, corrupt, artifacts, bytes: totalBytes };
}

/** Verify every entry and self-heal corrupt entries (removing them). */
export async function verifyZbinCache(cacheDir) {
  const listing = await listZbinCache(cacheDir);
  let valid = 0;
  let corrupt = 0;
  const details = [];
  for (const entry of listing.entries) {
    if (entry.corrupt) {
      corrupt += 1;
      details.push({ key: entry.key, status: "corrupt", reason: entry.reason });
      if (/^[0-9a-f]{64}$/.test(entry.key)) await removeZbinCacheEntry(cacheDir, entry.key);
      else await fsp.rm(entry.path, { force: true });
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(entry.key)) {
      corrupt += 1;
      details.push({ key: entry.key, status: "corrupt", reason: "manifest filename is not a 64-hex key" });
      await fsp.rm(entry.path, { force: true });
      continue;
    }
    const result = await readZbinCache(cacheDir, entry.key);
    if (result.hit) {
      valid += 1;
      details.push({ key: entry.key, status: "ok", artifacts: result.artifacts.length });
    } else {
      corrupt += 1;
      details.push({ key: entry.key, status: result.status, reason: result.reason ?? null });
    }
  }
  return { cacheDir: listing.cacheDir, count: listing.count, valid, corrupt, details };
}

/**
 * Inspect a ZBIN executable without esbuild (fallback for environments where
 * Toolchain/image-contract-host.mjs cannot resolve its esbuild dependency).
 */
export function inspectZbinExecutableBytes(bytes) {
  const view = loadZbinView();
  const image = view.parseZbin(bytes);
  const kind = image.kind;
  const sectionMemory = image.sections.reduce((sum, section) => sum + BigInt(section.memorySize ?? section.data.length), 0n);
  const metadata = 64n + BigInt(image.sections.length) * 48n;
  const effectiveImageBytes = sectionMemory + BigInt(image.stackBytes ?? 0) + metadata;
  return {
    format: "ZBIN",
    version: image.formatVersion,
    kind,
    kindName: image.kindName,
    fileBytes: BigInt(image.fileBytes ?? bytes.length),
    effectiveImageBytes,
    executable: kind === 1 || kind === 3,
    loadable: kind === 1 || kind === 2 || kind === 3,
    readOnlyImage: true,
  };
}
