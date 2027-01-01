/**
 * Content-addressed ZBIN/ZCP3 build cache.
 *
 * The key is derived from the complete semantic identity of a build action:
 * action/target/flags, ZBIN ABI/ISA/format identity, compiler identity,
 * source/header/library content hashes, object inputs and archive member
 * hashes. Entries are stored as a deterministic manifest plus content-hashed
 * blobs. A missed, mismatched, truncated or bit-flipped entry is treated as
 * corrupt, removed, and rebuilt by the caller (self-healing).
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { sha256 } from "./Cache.mjs";

export const ZBIN_CACHE_SCHEMA = "zeros.zbin.cache/1";

/** Shared format identity recorded in every ZBIN cache key. */
export const ZBIN_FORMAT_IDENTITY = Object.freeze({
  container: "ZBIN",
  formatVersion: 1,
  abi: "ZKABI2",
  isa: "ZCP3",
  endian: "little",
  instructionBytes: 16,
  registerCount: 64,
});

export function defaultZbinCacheDir(repoRoot) {
  return path.join(repoRoot, ".cache", "zbin");
}

export function stableStringify(value) {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean" || kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value)) throw new Error("stableStringify: non-finite number");
    return JSON.stringify(value);
  }
  if (kind === "bigint") return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  if (kind === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  throw new Error(`stableStringify: unsupported value type ${kind}`);
}

function normalizePlain(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("ZbinCache input contains a non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalizePlain(item));
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = normalizePlain(value[key]);
    }
    return out;
  }
  throw new Error(`ZbinCache input contains unsupported value type ${typeof value}`);
}

function normalizePathLike(value) {
  return String(value ?? "").replace(/\\/g, "/");
}

function normalizeDigest(hex, what) {
  const digest = String(hex ?? "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`ZbinCache ${what} requires a 64-hex SHA-256 digest, got ${JSON.stringify(hex)}`);
  }
  return digest;
}

function normalizeDigestList(list, what, { sort = true } = {}) {
  const input = Array.isArray(list) ? list : [];
  const entries = input.map((item, index) => {
    if (item === null || typeof item !== "object") {
      throw new Error(`ZbinCache ${what}[${index}] must be an object {path, sha256}`);
    }
    return {
      path: normalizePathLike(item.path ?? item.name ?? ""),
      sha256: normalizeDigest(item.sha256 ?? item.hash, `${what}[${index}].sha256`),
    };
  });
  for (const entry of entries) {
    if (entry.path.length === 0) throw new Error(`ZbinCache ${what} entry path must be non-empty`);
  }
  if (sort) {
    entries.sort((left, right) => left.path.localeCompare(right.path) || left.sha256.localeCompare(right.sha256));
  }
  return entries;
}

function normalizeArchives(list, what) {
  const input = Array.isArray(list) ? list : [];
  return input.map((item, index) => {
    if (item === null || typeof item !== "object") {
      throw new Error(`ZbinCache ${what}[${index}] must be an object`);
    }
    const membersInput = Array.isArray(item.members) ? item.members : [];
    const members = membersInput.map((member, memberIndex) => {
      if (member === null || typeof member !== "object") {
        throw new Error(`ZbinCache ${what}[${index}].members[${memberIndex}] must be an object`);
      }
      const name = String(member.name ?? "");
      if (name.length === 0 || name.includes("\u0000") || name.includes("/")) {
        throw new Error(`ZbinCache ${what}[${index}].members[${memberIndex}] has invalid name`);
      }
      return {
        name,
        sha256: normalizeDigest(member.sha256 ?? member.hash, `${what}[${index}].members[${memberIndex}].sha256`),
      };
    });
    const name = normalizePathLike(item.name ?? item.path ?? "");
    if (name.length === 0) throw new Error(`ZbinCache ${what}[${index}] name must be non-empty`);
    return {
      name,
      sha256: normalizeDigest(item.sha256 ?? item.hash, `${what}[${index}].sha256`),
      members,
    };
  });
}

function normalizeCompiler(compiler) {
  if (typeof compiler === "string") {
    if (compiler.length === 0) throw new Error("ZbinCache requires a non-empty compiler identity");
    return { tool: "", identity: compiler, tag: "" };
  }
  if (compiler === null || typeof compiler !== "object") {
    throw new Error("ZbinCache requires compiler identity");
  }
  const normalized = {
    tool: String(compiler.tool ?? compiler.name ?? ""),
    identity: String(compiler.identity ?? compiler.sha256 ?? ""),
    tag: String(compiler.tag ?? ""),
  };
  if (normalized.identity.length === 0 && normalized.tag.length === 0) {
    throw new Error("ZbinCache requires compiler identity (sha256 or tag)");
  }
  return normalized;
}

/** Canonicalize a key input. Every field participates in the cache key. */
export function normalizeZbinCacheInput(input) {
  if (input === null || typeof input !== "object") throw new Error("ZbinCache input must be an object");
  const action = String(input.action ?? "");
  if (action.length === 0) throw new Error("ZbinCache input action must be non-empty");
  const rawFormat = input.format ?? {};
  const format = {
    container: String(rawFormat.container ?? ZBIN_FORMAT_IDENTITY.container),
    formatVersion: Number(rawFormat.formatVersion ?? ZBIN_FORMAT_IDENTITY.formatVersion),
    abi: String(rawFormat.abi ?? ZBIN_FORMAT_IDENTITY.abi),
    isa: String(rawFormat.isa ?? ZBIN_FORMAT_IDENTITY.isa),
    endian: String(rawFormat.endian ?? ZBIN_FORMAT_IDENTITY.endian),
    instructionBytes: Number(rawFormat.instructionBytes ?? ZBIN_FORMAT_IDENTITY.instructionBytes),
    registerCount: Number(rawFormat.registerCount ?? ZBIN_FORMAT_IDENTITY.registerCount),
  };
  if (!Number.isInteger(format.formatVersion) || format.formatVersion < 1) {
    throw new Error("ZbinCache formatVersion must be a positive integer");
  }
  if (format.abi.length === 0 || format.isa.length === 0 || format.container !== "ZBIN") {
    throw new Error("ZbinCache format identity is incomplete");
  }
  const flags = (Array.isArray(input.flags) ? input.flags : []).map((item) => String(item));
  const sources = normalizeDigestList(input.sources ?? [], "sources", { sort: false });
  const headers = normalizeDigestList(input.headers ?? [], "headers", { sort: true });
  const libraries = normalizeDigestList(input.libraries ?? [], "libraries", { sort: true });
  const objects = normalizeDigestList(input.objects ?? [], "objects", { sort: false });
  const archives = normalizeArchives(input.archives ?? [], "archives");
  const normalized = {
    schema: ZBIN_CACHE_SCHEMA,
    action,
    target: String(input.target ?? ""),
    format,
    compiler: normalizeCompiler(input.compiler),
    flags,
    options: normalizePlain(input.options ?? {}),
    sources,
    headers,
    libraries,
    objects,
    archives,
  };
  /* Fail early on non-canonical content instead of storing a half-valid key. */
  stableStringify(normalized);
  return normalized;
}

export function zbinCacheKey(input) {
  return sha256(stableStringify(normalizeZbinCacheInput(input)));
}

export function zbinCachePaths(cacheDir, key) {
  if (!/^[0-9a-f]{64}$/.test(String(key))) throw new Error("ZbinCache key must be 64 lowercase hex");
  const dir = path.join(cacheDir, "entries", key.slice(0, 2));
  return {
    dir,
    manifest: path.join(dir, `${key}.json`),
    blob(index) {
      return path.join(dir, `${key}.${index}.bin`);
    },
    tempDir: dir,
  };
}

function artifactBytes(artifact, index) {
  const name = String(artifact?.name ?? "");
  if (name.length === 0 || name.includes("\u0000") || name.includes("..") || name.startsWith("/")) {
    throw new Error(`ZbinCache artifact[${index}] has invalid name`);
  }
  const value = artifact.data ?? artifact.bytes;
  let buffer;
  if (Buffer.isBuffer(value)) buffer = value;
  else if (value instanceof Uint8Array) buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  else if (typeof value === "string") buffer = Buffer.from(value, "utf8");
  else throw new Error(`ZbinCache artifact[${index}] (${name}) requires data bytes`);
  return { name, data: Buffer.from(buffer) };
}

function normalizeArtifacts(artifacts) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) {
    throw new Error("ZbinCache commit requires at least one artifact");
  }
  const normalized = artifacts.map((artifact, index) => artifactBytes(artifact, index));
  const seen = new Set();
  for (const artifact of normalized) {
    if (seen.has(artifact.name)) throw new Error(`ZbinCache duplicate artifact name ${artifact.name}`);
    seen.add(artifact.name);
  }
  normalized.sort((left, right) => left.name.localeCompare(right.name));
  return normalized;
}

export async function removeZbinCacheEntry(cacheDir, key) {
  const paths = zbinCachePaths(cacheDir, key);
  await fsp.rm(paths.manifest, { force: true });
  let names = [];
  try {
    names = await fsp.readdir(paths.dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(`${key}.`) && /^\d+\.bin$/u.test(name.slice(key.length + 1))) {
      await fsp.rm(path.join(paths.dir, name), { force: true });
    }
  }
}

export async function commitZbinCache(cacheDir, key, input, artifacts) {
  const normalizedInput = normalizeZbinCacheInput(input);
  const expectedKey = zbinCacheKey(normalizedInput);
  if (key !== expectedKey) throw new Error(`ZbinCache key mismatch: ${key} != ${expectedKey}`);
  const normalizedArtifacts = normalizeArtifacts(artifacts);
  const paths = zbinCachePaths(cacheDir, key);
  await fsp.mkdir(paths.dir, { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const records = [];
  const temps = [];
  try {
    for (let index = 0; index < normalizedArtifacts.length; index += 1) {
      const artifact = normalizedArtifacts[index];
      const temp = `${paths.blob(index)}.tmp-${suffix}`;
      temps.push(temp);
      await fsp.writeFile(temp, artifact.data);
      records.push({
        name: artifact.name,
        bytes: artifact.data.length,
        sha256: sha256(artifact.data),
      });
    }
    for (let index = 0; index < normalizedArtifacts.length; index += 1) {
      await fsp.rename(temps[index], paths.blob(index));
    }
    temps.length = 0;
    const manifest = {
      schema: ZBIN_CACHE_SCHEMA,
      key,
      input: normalizedInput,
      artifacts: records,
    };
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestTemp = `${paths.manifest}.tmp-${suffix}`;
    temps.push(manifestTemp);
    await fsp.writeFile(manifestTemp, manifestText, "utf8");
    await fsp.rename(manifestTemp, paths.manifest);
    return { key, manifest, artifacts: records };
  } finally {
    for (const temp of temps) await fsp.rm(temp, { force: true });
  }
}

export async function writeZbinCache(cacheDir, input, artifacts) {
  const normalizedInput = normalizeZbinCacheInput(input);
  const key = zbinCacheKey(normalizedInput);
  return commitZbinCache(cacheDir, key, normalizedInput, artifacts);
}

export async function readZbinCache(cacheDir, key, options = {}) {
  const paths = zbinCachePaths(cacheDir, key);
  let manifestText;
  try {
    manifestText = await fsp.readFile(paths.manifest, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { hit: false, status: "miss", key };
    await removeZbinCacheEntry(cacheDir, key);
    return { hit: false, status: "corrupt", corrupt: true, key, reason: `cannot read manifest: ${error?.message ?? error}` };
  }
  const corrupt = async (reason) => {
    await removeZbinCacheEntry(cacheDir, key);
    return { hit: false, status: "corrupt", corrupt: true, key, reason };
  };
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    return corrupt(`manifest JSON is truncated or invalid: ${error?.message ?? error}`);
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    return corrupt("manifest is not an object");
  }
  if (manifest.schema !== ZBIN_CACHE_SCHEMA) return corrupt(`manifest schema mismatch: ${manifest.schema}`);
  if (manifest.key !== key) return corrupt(`manifest key mismatch: ${manifest.key}`);
  let normalizedInput;
  try {
    normalizedInput = normalizeZbinCacheInput(manifest.input);
  } catch (error) {
    return corrupt(`manifest input invalid: ${error?.message ?? error}`);
  }
  if (zbinCacheKey(normalizedInput) !== key) return corrupt("manifest input does not hash to key");
  if (options.expectedInput !== undefined) {
    let expected;
    try {
      expected = normalizeZbinCacheInput(options.expectedInput);
    } catch (error) {
      return corrupt(`expected input invalid: ${error?.message ?? error}`);
    }
    if (stableStringify(normalizedInput) !== stableStringify(expected)) {
      return corrupt("manifest input mismatch with requested build identity");
    }
  }
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    return corrupt("manifest has no artifacts");
  }
  const names = new Set();
  const artifacts = [];
  for (let index = 0; index < manifest.artifacts.length; index += 1) {
    const record = manifest.artifacts[index];
    if (record === null || typeof record !== "object") return corrupt(`artifact[${index}] is not an object`);
    const name = String(record.name ?? "");
    if (name.length === 0 || name.includes("\u0000") || name.includes("..") || name.startsWith("/")) {
      return corrupt(`artifact[${index}] has invalid name`);
    }
    if (names.has(name)) return corrupt(`artifact[${index}] duplicate name ${name}`);
    names.add(name);
    const expectedSha = String(record.sha256 ?? "");
    if (!/^[0-9a-f]{64}$/.test(expectedSha)) return corrupt(`artifact ${name} has invalid sha256`);
    if (!Number.isInteger(record.bytes) || record.bytes < 0) {
      return corrupt(`artifact ${name} has invalid byte count`);
    }
    let data;
    try {
      data = await fsp.readFile(paths.blob(index));
    } catch (error) {
      return corrupt(`artifact ${name} blob is missing or unreadable: ${error?.message ?? error}`);
    }
    if (data.length !== record.bytes) {
      return corrupt(`artifact ${name} size mismatch: ${data.length} != ${record.bytes}`);
    }
    const digest = sha256(data);
    if (digest !== expectedSha) return corrupt(`artifact ${name} sha256 mismatch`);
    if (typeof options.validateArtifact === "function") {
      try {
        await options.validateArtifact({ name, data, sha256: digest, bytes: data.length });
      } catch (error) {
        return corrupt(`artifact ${name} failed validation: ${error?.message ?? error}`);
      }
    }
    artifacts.push({ name, data, sha256: digest, bytes: data.length });
  }
  /* Reject unknown manifest artifact indexes/trailing blobs only when the manifest itself changed. */
  return { hit: true, status: "hit", key, manifest, artifacts };
}

export async function pruneZbinCache(cacheDir, maxBytes) {
  if (!maxBytes || maxBytes <= 0) return { removed: 0, bytes: 0 };
  const entries = [];
  /* Group files by cache key so a manifest and all its blobs are evicted
     together; pruning a single blob would only leave a corrupt manifest. */
  const groups = new Map();
  async function walk(dir) {
    let names = [];
    try {
      names = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      const match = /^([0-9a-f]{64})\.(?:json|\d+\.bin)$/u.exec(entry.name);
      if (!match) continue;
      const stat = await fsp.stat(full).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (stat === null) continue;
      const key = match[1];
      let group = groups.get(key);
      if (!group) {
        group = { key, files: [], size: 0, at: 0 };
        groups.set(key, group);
      }
      group.files.push({ full, size: stat.size });
      group.size += stat.size;
      group.at = Math.max(group.at, stat.mtimeMs);
    }
  }
  await walk(path.join(cacheDir, "entries"));
  entries.push(...groups.values());
  entries.sort((left, right) => left.at - right.at || left.key.localeCompare(right.key));
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  let removed = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (total <= maxBytes) break;
    entry.files.sort((left, right) => Number(right.full.endsWith(".json")) - Number(left.full.endsWith(".json")));
    for (const file of entry.files) {
      await fsp.rm(file.full, { force: true });
      total -= file.size;
      removed += 1;
      bytes += file.size;
    }
  }
  return { removed, bytes };
}
