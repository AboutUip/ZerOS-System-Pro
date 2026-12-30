/**
 * ZBIN/ZCP3 build driver with the content-addressed ZBIN cache and debug sidecars.
 *
 * Usage:
 *   node Toolchain/zbin-build.mjs --project <zbin-project.json> --out <dir>
 *     [--cache-dir <dir>] [--incremental|--full|--force] [--no-cache] [--verify]
 *     [--compiler <zbin-tool>] [--abi <id>] [--isa <id>] [--format-version <n>]
 *     [--compiler-tag <tag>]
 *
 * The project description lists ordered ZBIN targets (object/executable/shared/
 * driver from .zasm sources, static archives, and linked images). Every target
 * is built through Compiler/ObrCompiler/zbin-tool and cached by ZbinCache with
 * source/header/library hashes, compiler identity, target flags, ABI/ISA/format
 * identity, object hashes and archive member hashes. Full and incremental runs
 * write the same deterministic manifest and resultSha256.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { hashFile, sha256 } from "./Build/Cache.mjs";
import {
  ZBIN_FORMAT_IDENTITY,
  commitZbinCache,
  normalizeZbinCacheInput,
  pruneZbinCache,
  readZbinCache,
  removeZbinCacheEntry,
  resolveZbinCacheDir,
  resolveZbinCacheMaxBytes,
  stableStringify,
  zbinCacheKey,
} from "./Build/ZbinSupport.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const require = createRequire(import.meta.url);
const zbinView = require("../Compiler/ObrLanguageTools/codecs/zbinView.js");
const debugCodec = require("../Compiler/ObrLanguageTools/codecs/debugSidecar.js");

function parseArgs(argv) {
  const options = {
    project: null,
    out: null,
    cacheDir: null,
    cacheDirSet: false,
    cacheMaxBytes: 0,
    cacheMaxBytesSet: false,
    compiler: null,
    full: false,
    force: false,
    noCache: false,
    verify: false,
    abi: null,
    isa: null,
    formatVersion: null,
    compilerTag: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--project" && index + 1 < argv.length) options.project = argv[++index];
    else if (arg === "--out" && index + 1 < argv.length) options.out = argv[++index];
    else if (arg === "--cache-dir" && index + 1 < argv.length) {
      options.cacheDir = argv[++index];
      options.cacheDirSet = true;
    } else if (arg === "--cache-max-bytes" && index + 1 < argv.length) {
      const value = argv[++index];
      const bytes = Number(value);
      if (!Number.isInteger(bytes) || bytes < 0) {
        throw new Error(`zbin-build: --cache-max-bytes must be a non-negative integer, got ${value}`);
      }
      options.cacheMaxBytes = bytes;
      options.cacheMaxBytesSet = true;
    } else if (arg === "--compiler" && index + 1 < argv.length) options.compiler = argv[++index];
    else if (arg === "--abi" && index + 1 < argv.length) options.abi = argv[++index];
    else if (arg === "--isa" && index + 1 < argv.length) options.isa = argv[++index];
    else if (arg === "--format-version" && index + 1 < argv.length) options.formatVersion = argv[++index];
    else if (arg === "--compiler-tag" && index + 1 < argv.length) options.compilerTag = argv[++index];
    else if (arg === "--incremental") {
      options.full = false;
      options.force = false;
    } else if (arg === "--full") {
      options.full = true;
    } else if (arg === "--force") {
      options.force = true;
    } else if (arg === "--no-cache") {
      options.noCache = true;
    } else if (arg === "--verify") {
      options.verify = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      throw new Error(`zbin-build: unknown argument ${arg}`);
    }
  }
  return options;
}

function usage() {
  process.stdout.write(
    "usage: node Toolchain/zbin-build.mjs --project <project.json> --out <dir> " +
      "[--cache-dir <dir>] [--cache-max-bytes <n>] [--incremental|--full|--force] [--no-cache] [--verify] " +
      "[--compiler <zbin-tool>] [--abi <id>] [--isa <id>] [--format-version <n>] [--compiler-tag <tag>]\n",
  );
}

function canonicalU64(value, what) {
  if (typeof value === "bigint") {
    if (value < 0n || value > 0xffffffffffffffffn) throw new Error(`${what} is outside u64 range`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${what} must be a non-negative safe integer`);
    return BigInt(value);
  }
  if (typeof value === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(value)) {
    return BigInt(value);
  }
  throw new Error(`${what} must be an unsigned integer, got ${JSON.stringify(value)}`);
}

function resolveInside(rootDir, relativePath, what) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error(`${what} must be a non-empty relative path`);
  }
  const resolved = path.resolve(rootDir, relativePath);
  const prefix = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  if (resolved !== rootDir && !resolved.startsWith(prefix)) {
    throw new Error(`${what} escapes directory: ${relativePath}`);
  }
  return resolved;
}

function toPosixRelative(rootDir, filePath) {
  return path.relative(rootDir, filePath).split(path.sep).join("/");
}

function hashDependency(rootDir, entry, what) {
  if (typeof entry !== "string" || entry.length === 0) {
    throw new Error(`${what} must be a non-empty relative path`);
  }
  const absolute = path.resolve(rootDir, entry);
  if (!fs.existsSync(absolute)) throw new Error(`${what} not found: ${entry}`);
  return { path: toPosixRelative(rootDir, absolute), sha256: hashFile(absolute) };
}

function atomicWrite(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fs.writeFileSync(temp, data);
  try {
    fs.renameSync(temp, filePath);
  } catch (error) {
    if (error?.code !== "EEXIST" && error?.code !== "EPERM") throw error;
    fs.rmSync(filePath, { force: true });
    fs.renameSync(temp, filePath);
  }
}

function runTool(toolPath, args, label) {
  const result = spawnSync(toolPath, args, { encoding: "utf8", windowsHide: true, timeout: 120000 });
  if (result.error) throw new Error(`${label}: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `${toolPath} exited with ${result.status}`).trim();
    throw new Error(`${label}: ${detail}`);
  }
  return result.stdout;
}

function readTargetRef(ref, context) {
  if (typeof ref === "string") return { target: ref, name: null };
  if (ref !== null && typeof ref === "object") {
    if (typeof ref.target === "string") return { target: ref.target, name: ref.name ?? null };
    if (typeof ref.path === "string") return { path: ref.path, name: ref.name ?? null };
  }
  throw new Error("reference must be a target id or {target|path, name?}");
}

async function buildProject(options) {
  const projectPath = path.resolve(options.project);
  const projectDir = path.dirname(projectPath);
  const outDir = path.resolve(options.out ?? path.join(projectDir, "out"));
  const cacheDir = options.cacheDirSet
    ? path.resolve(options.cacheDir)
    : resolveZbinCacheDir(repoRoot, { env: process.env });
  const cacheMaxBytes = options.cacheMaxBytesSet
    ? options.cacheMaxBytes
    : resolveZbinCacheMaxBytes(null, { env: process.env });
  const toolPath = path.resolve(
    options.compiler ?? path.join(repoRoot, "Compiler/ObrCompiler", process.platform === "win32" ? "zbin-tool.exe" : "zbin-tool"),
  );
  if (!fs.existsSync(toolPath)) throw new Error(`zbin-tool not found: ${toolPath}`);
  const project = JSON.parse(fs.readFileSync(projectPath, "utf8"));
  if (!project || typeof project !== "object" || !Array.isArray(project.targets) || project.targets.length === 0) {
    throw new Error("project JSON requires a non-empty targets array");
  }
  const declared = project.identity ?? {};
  const formatIdentity = {
    container: ZBIN_FORMAT_IDENTITY.container,
    formatVersion: Number(options.formatVersion ?? declared.formatVersion ?? ZBIN_FORMAT_IDENTITY.formatVersion),
    abi: String(options.abi ?? declared.abi ?? ZBIN_FORMAT_IDENTITY.abi),
    isa: String(options.isa ?? declared.isa ?? ZBIN_FORMAT_IDENTITY.isa),
    endian: ZBIN_FORMAT_IDENTITY.endian,
    instructionBytes: ZBIN_FORMAT_IDENTITY.instructionBytes,
    registerCount: ZBIN_FORMAT_IDENTITY.registerCount,
  };
  if (!Number.isInteger(formatIdentity.formatVersion) || formatIdentity.formatVersion < 1) {
    throw new Error("formatVersion must be a positive integer");
  }
  const compilerTag = String(options.compilerTag ?? declared.compilerTag ?? "");
  const compilerIdentity = {
    tool: "zbin-tool",
    identity: hashFile(toolPath),
    tag: compilerTag,
  };
  const cacheRead = !options.noCache && !options.full && !options.force;
  const cacheWrite = !options.noCache;

  const targetConfigs = new Map();
  const targetOrder = [];
  const results = new Map();
  const building = new Set();
  const metrics = { hits: 0, misses: 0, corrupt: 0, written: 0, verified: 0 };

  function normalizeTarget(raw, index) {
    if (raw === null || typeof raw !== "object") throw new Error(`targets[${index}] must be an object`);
    const id = String(raw.id ?? "");
    if (id.length === 0) throw new Error(`targets[${index}] requires an id`);
    if (targetConfigs.has(id)) throw new Error(`duplicate target id: ${id}`);
    const rawKind = raw.kind === undefined ? null : String(raw.kind);
    let action;
    if (typeof raw.source === "string") {
      if (rawKind !== null && !["object", "executable", "shared", "driver"].includes(rawKind)) {
        throw new Error(`target ${id}: source build kind must be object/executable/shared/driver`);
      }
      action = "build";
    } else if (rawKind === "archive" || Array.isArray(raw.members)) {
      action = "archive";
    } else if (rawKind === "link" || Array.isArray(raw.objects) || Array.isArray(raw.archives)) {
      action = "link";
    } else {
      throw new Error(`target ${id}: cannot determine action (needs source, members, or objects/archives)`);
    }
    let outputDefault;
    if (action === "build") {
      const kind = rawKind ?? "object";
      outputDefault = `${id}.${kind === "object" ? "zlo" : "zbin"}`;
    } else if (action === "archive") {
      outputDefault = `${id}.zla`;
    } else {
      outputDefault = `${id}.zbin`;
    }
    const primaryRel = toPosixRelative(
      outDir,
      resolveInside(outDir, String(raw.output ?? outputDefault), `target ${id} output`),
    );
    const primaryAbs = path.resolve(outDir, primaryRel);
    let debugRel = null;
    let debugAbs = null;
    if (raw.debug === true) {
      debugRel = `${primaryRel}.debug`;
      debugAbs = path.resolve(outDir, debugRel);
    } else if (typeof raw.debug === "string") {
      debugRel = toPosixRelative(outDir, resolveInside(outDir, raw.debug, `target ${id} debug`));
      debugAbs = path.resolve(outDir, debugRel);
    } else if (raw.debug !== undefined && raw.debug !== false && raw.debug !== null) {
      throw new Error(`target ${id}: debug must be boolean or relative path`);
    }
    const flags = (Array.isArray(raw.flags) ? raw.flags : []).map((flag) => String(flag));
    const headers = (Array.isArray(raw.headers) ? raw.headers : []).map((entry) => hashDependency(projectDir, entry, `target ${id} header`));
    const libraries = (Array.isArray(raw.libraries) ? raw.libraries : []).map((entry) => hashDependency(projectDir, entry, `target ${id} library`));
    let sites = null;
    if (raw.sites !== undefined && raw.sites !== null) {
      sites = hashDependency(projectDir, String(raw.sites), `target ${id} sites`);
    }
    const config = {
      id,
      raw,
      action,
      kind: null,
      linkKind: null,
      sourceRel: raw.source === undefined ? null : toPosixRelative(projectDir, path.resolve(projectDir, String(raw.source))),
      sourceAbs: raw.source === undefined ? null : path.resolve(projectDir, String(raw.source)),
      outputRel: primaryRel,
      outputAbs: primaryAbs,
      debugRel,
      debugAbs,
      flags,
      headers,
      libraries,
      sitesAbs: raw.sites === undefined || raw.sites === null ? null : path.resolve(projectDir, String(raw.sites)),
      sites,
      basePc: canonicalU64(raw.basePc ?? 0, `target ${id} basePc`),
    };
    if (action === "build") {
      config.kind = rawKind ?? "object";
      if (!["object", "executable", "shared", "driver"].includes(config.kind)) {
        throw new Error(`target ${id}: invalid build kind ${config.kind}`);
      }
      config.entryOffset = canonicalU64(raw.entryOffset ?? 0, `target ${id} entryOffset`);
      config.stack = canonicalU64(raw.stack ?? 0, `target ${id} stack`);
    } else if (action === "archive") {
      config.kind = "archive";
      config.members = raw.members;
      config.order = raw.order === undefined ? "input" : String(raw.order);
      if (config.order !== "input" && config.order !== "name") {
        throw new Error(`target ${id}: archive order must be input or name`);
      }
    } else {
      config.kind = "link";
      config.linkKind = String(raw.linkKind ?? (rawKind === "link" ? "executable" : rawKind ?? "executable"));
      if (!["executable", "shared", "driver"].includes(config.linkKind)) {
        throw new Error(`target ${id}: link kind must be executable/shared/driver`);
      }
      config.entrySymbol = raw.entrySymbol === undefined ? "" : String(raw.entrySymbol);
      config.entryOffset = canonicalU64(raw.entryOffset ?? 0, `target ${id} entryOffset`);
      config.stack = canonicalU64(raw.stack ?? 0, `target ${id} stack`);
      config.objects = raw.objects ?? [];
      config.archives = raw.archives ?? [];
      if (!Array.isArray(config.objects) || !Array.isArray(config.archives)) {
        throw new Error(`target ${id}: objects and archives must be arrays`);
      }
    }
    targetConfigs.set(id, config);
    targetOrder.push(id);
  }

  project.targets.forEach(normalizeTarget);

  function validateBundle(config, artifacts) {
    const byName = new Map(artifacts.map((artifact) => [artifact.name, artifact.data]));
    const primary = byName.get(config.outputRel);
    if (!primary) throw new Error(`bundle missing primary artifact ${config.outputRel}`);
    const image = zbinView.parseZbin(primary);
    const expectedKind =
      config.action === "archive" ? "archive" :
      config.action === "link" ? config.linkKind :
      config.kind;
    if (image.kindName !== expectedKind) {
      throw new Error(`artifact kind mismatch: expected ${expectedKind}, got ${image.kindName}`);
    }
    if (config.debugRel) {
      const debugData = byName.get(config.debugRel);
      if (!debugData) throw new Error(`bundle missing debug artifact ${config.debugRel}`);
      debugCodec.parseZbinDebug(debugData);
      zbinView.validateZbinDebug(debugData, image);
    }
  }

  function identify(config, depData) {
    const base = {
      action: `zbin:${config.action}`,
      target: config.id,
      format: formatIdentity,
      compiler: compilerIdentity,
      flags: config.flags,
      headers: config.headers,
      libraries: config.libraries,
      objects: [],
      archives: [],
      sources: [],
      options: {},
    };
    if (config.action === "build") {
      if (!fs.existsSync(config.sourceAbs)) throw new Error(`target ${config.id}: source not found: ${config.raw.source}`);
      base.sources = [{ path: config.sourceRel, sha256: hashFile(config.sourceAbs) }];
      base.options = {
        kind: config.kind,
        entryOffset: config.entryOffset.toString(),
        stack: config.stack.toString(),
        basePc: config.basePc.toString(),
        debug: Boolean(config.debugRel),
        sites: config.debugRel && config.sites ? config.sites : null,
      };
    } else if (config.action === "archive") {
      const members = [];
      for (const member of depData.members) {
        members.push(member);
        base.objects.push({ path: member.name, sha256: member.sha256 });
      }
      base.options = {
        order: config.order,
        members: members.map((member) => ({ name: member.name, sha256: member.sha256 })),
      };
    } else {
      for (const object of depData.objects) base.objects.push({ path: object.name, sha256: object.sha256 });
      for (const archive of depData.archives) {
        base.archives.push({ name: archive.name, sha256: archive.sha256, members: archive.members });
      }
      base.options = {
        kind: config.linkKind,
        entrySymbol: config.entrySymbol,
        entryOffset: config.entryOffset.toString(),
        stack: config.stack.toString(),
        basePc: config.basePc.toString(),
        debug: Boolean(config.debugRel),
        sites: config.debugRel && config.sites ? config.sites : null,
      };
    }
    return base;
  }

  async function resolveDependency(ref, config, index, role) {
    const parsed = readTargetRef(ref, {});
    if (parsed.target !== null) {
      const dependency = await buildTarget(parsed.target);
      const basename = path.posix.basename(dependency.primaryRel);
      const name = parsed.name ?? basename;
      return {
        name,
        sha256: sha256(dependency.primaryBytes),
        bytes: dependency.primaryBytes,
        path: dependency.primaryAbs,
        primaryRel: dependency.primaryRel,
      };
    }
    if (parsed.path !== null) {
      const absolute = path.resolve(projectDir, parsed.path);
      if (!fs.existsSync(absolute)) throw new Error(`target ${config.id} ${role}[${index}] not found: ${parsed.path}`);
      const bytes = fs.readFileSync(absolute);
      return {
        name: parsed.name ?? path.basename(absolute),
        sha256: sha256(bytes),
        bytes,
        path: absolute,
        primaryRel: null,
      };
    }
    throw new Error(`target ${config.id} ${role}[${index}] is invalid`);
  }

  function archiveMembersDigest(bytes) {
    const image = zbinView.parseZbin(bytes);
    if (image.kindName !== "archive") throw new Error("expected archiving input to be ZBIN archive");
    return image.members.map((member) => ({ name: member.name, sha256: sha256(member.object) }));
  }

  async function runToolForTarget(config, depData, tempDir) {
    const tempOut = path.join(tempDir, path.basename(config.outputRel));
    const tempDebug = config.debugRel ? path.join(tempDir, path.basename(config.debugRel)) : null;
    const args = [];
    if (config.action === "build") {
      args.push("build", config.sourceAbs, "-o", tempOut, "--kind", config.kind);
      if (config.entryOffset !== 0n) args.push("--entry-offset", config.entryOffset.toString());
      if (config.stack !== 0n) args.push("--stack", config.stack.toString());
      if (config.sitesAbs) args.push("--sites", config.sitesAbs);
      if (tempDebug) args.push("--debug", tempDebug);
      if (config.basePc !== 0n) args.push("--base-pc", config.basePc.toString());
    } else if (config.action === "archive") {
      args.push("archive");
      for (const member of depData.members) {
        args.push("--member", `${member.name}=${member.path}`);
      }
      args.push("-o", tempOut, "--sort", config.order);
    } else {
      args.push("link");
      for (const object of depData.objects) args.push(object.path);
      for (const archive of depData.archives) args.push(archive.path);
      args.push("-o", tempOut);
      if (config.linkKind !== "executable") args.push("--kind", config.linkKind);
      if (config.entrySymbol.length > 0) args.push("--entry", config.entrySymbol);
      if (config.entryOffset !== 0n) args.push("--entry-offset", config.entryOffset.toString());
      if (config.stack !== 0n) args.push("--stack", config.stack.toString());
      if (config.sitesAbs) args.push("--sites", config.sitesAbs);
      if (tempDebug) args.push("--debug", tempDebug);
      if (config.basePc !== 0n) args.push("--base-pc", config.basePc.toString());
    }
    args.push("--quiet");
    runTool(toolPath, args, `target ${config.id} (${config.action})`);
    if (!fs.existsSync(tempOut)) throw new Error(`target ${config.id}: zbin-tool did not write ${tempOut}`);
    const artifacts = [{ name: config.outputRel, data: fs.readFileSync(tempOut) }];
    if (config.debugRel) {
      if (!tempDebug || !fs.existsSync(tempDebug)) throw new Error(`target ${config.id}: zbin-tool did not write debug sidecar`);
      artifacts.push({ name: config.debugRel, data: fs.readFileSync(tempDebug) });
    }
    validateBundle(config, artifacts);
    return artifacts;
  }

  async function buildTarget(id) {
    if (results.has(id)) return results.get(id);
    const config = targetConfigs.get(id);
    if (!config) throw new Error(`unknown target id: ${id}`);
    if (building.has(id)) throw new Error(`target dependency cycle involving ${id}`);
    building.add(id);
    try {
      const depData = { members: [], objects: [], archives: [] };
      if (config.action === "archive") {
        if (!Array.isArray(config.members) || config.members.length === 0) {
          throw new Error(`target ${id}: archive requires at least one member`);
        }
        for (let index = 0; index < config.members.length; index += 1) {
          const resolved = await resolveDependency(config.members[index], config, index, "member");
          const image = zbinView.parseZbin(resolved.bytes);
          if (image.kindName !== "object") {
            throw new Error(`target ${id}: archive member ${resolved.name} must be ZBIN object(kind=4)`);
          }
          depData.members.push({ ...resolved, name: resolved.name, sha256: sha256(resolved.bytes) });
        }
      } else if (config.action === "link") {
        if (config.objects.length === 0) {
          throw new Error(`target ${id}: link requires at least one root object`);
        }
        for (let index = 0; index < config.objects.length; index += 1) {
          const resolved = await resolveDependency(config.objects[index], config, index, "object");
          const image = zbinView.parseZbin(resolved.bytes);
          if (image.kindName !== "object") {
            throw new Error(`target ${id}: link object ${resolved.name} must be ZBIN object(kind=4)`);
          }
          depData.objects.push({ ...resolved, sha256: sha256(resolved.bytes) });
        }
        for (let index = 0; index < config.archives.length; index += 1) {
          const resolved = await resolveDependency(config.archives[index], config, index, "archive");
          const image = zbinView.parseZbin(resolved.bytes);
          if (image.kindName !== "archive") {
            throw new Error(`target ${id}: link archive ${resolved.name} must be ZBIN archive(kind=5)`);
          }
          depData.archives.push({
            ...resolved,
            sha256: sha256(resolved.bytes),
            members: archiveMembersDigest(resolved.bytes),
          });
        }
      }
      const input = normalizeZbinCacheInput(identify(config, depData));
      const key = zbinCacheKey(input);
      let artifacts = null;
      let cacheStatus = "disabled";
      if (cacheRead) {
        const cached = await readZbinCache(cacheDir, key, { expectedInput: input });
        if (cached.hit) {
          try {
            validateBundle(config, cached.artifacts);
            artifacts = cached.artifacts.map((artifact) => ({ name: artifact.name, data: artifact.data }));
            cacheStatus = "hit";
            metrics.hits += 1;
          } catch (error) {
            await removeZbinCacheEntry(cacheDir, key);
            cacheStatus = "corrupt";
            metrics.corrupt += 1;
            process.stderr.write(`zbin-build: recovered corrupt cache entry for ${id}: ${error.message}\n`);
          }
        } else if (cached.status === "corrupt") {
          cacheStatus = "corrupt";
          metrics.corrupt += 1;
          process.stderr.write(`zbin-build: recovered corrupt cache entry for ${id}: ${cached.reason}\n`);
        } else {
          cacheStatus = "miss";
        }
      }
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zbin-build-"));
      try {
        if (artifacts === null) {
          artifacts = await runToolForTarget(config, depData, tempDir);
          metrics.misses += 1;
          metrics.written += 1;
          if (cacheWrite) await commitZbinCache(cacheDir, key, input, artifacts);
        } else if (options.verify) {
          const fresh = await runToolForTarget(config, depData, tempDir);
          const freshMap = new Map(fresh.map((artifact) => [artifact.name, sha256(artifact.data)]));
          for (const artifact of artifacts) {
            if (freshMap.get(artifact.name) !== sha256(artifact.data)) {
              throw new Error(`cache verification failed for ${id}: ${artifact.name} differs from fresh tool output`);
            }
          }
          metrics.verified += 1;
        }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
      for (const artifact of artifacts) {
        const target = path.resolve(outDir, artifact.name);
        atomicWrite(target, artifact.data);
      }
      const byName = new Map(artifacts.map((artifact) => [artifact.name, artifact.data]));
      const primaryBytes = byName.get(config.outputRel);
      const result = {
        id: config.id,
        kind: config.action === "archive" ? "archive" : config.action === "link" ? config.linkKind : config.kind,
        output: config.outputRel,
        primaryAbs: config.outputAbs,
        primaryRel: config.outputRel,
        primaryBytes,
        artifacts,
        debugRel: config.debugRel,
        debugBytes: config.debugRel ? byName.get(config.debugRel) : null,
        cacheKey: key,
        cacheStatus,
      };
      results.set(id, result);
      return result;
    } finally {
      building.delete(id);
    }
  }

  const orderedResults = [];
  for (const id of targetOrder) orderedResults.push(await buildTarget(id));
  if (cacheMaxBytes > 0) await pruneZbinCache(cacheDir, cacheMaxBytes);

  const manifestTargets = orderedResults.map((result) => {
    const entry = {
      id: result.id,
      kind: result.kind,
      output: result.output,
      sha256: sha256(result.primaryBytes),
      bytes: result.primaryBytes.length,
      debug: null,
      cacheKey: result.cacheKey,
    };
    if (result.debugRel) {
      entry.debug = {
        output: result.debugRel,
        sha256: sha256(result.debugBytes),
        bytes: result.debugBytes.length,
      };
    }
    return entry;
  });
  const resultSha256 = sha256(stableStringify(manifestTargets.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    output: entry.output,
    sha256: entry.sha256,
    bytes: entry.bytes,
    debug: entry.debug,
  }))));
  const manifest = {
    schema: "zeros.zbin.build-manifest/1",
    identity: formatIdentity,
    compiler: compilerIdentity,
    targets: manifestTargets,
    resultSha256,
  };
  fs.mkdirSync(outDir, { recursive: true });
  const manifestPath = path.join(outDir, "zbin-build.json");
  atomicWrite(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return {
    tool: "zbin-build",
    mode: options.full || options.force ? "full" : "incremental",
    targets: orderedResults.length,
    hits: metrics.hits,
    misses: metrics.misses,
    corrupt: metrics.corrupt,
    written: metrics.written,
    verified: metrics.verified,
    cacheEnabled: !options.noCache,
    cacheDir,
    resultSha256,
    manifest: manifestPath,
  };
}

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  usage();
  process.exitCode = 0;
} else if (!options.project || !options.out) {
  usage();
  process.stderr.write("zbin-build: --project and --out are required\n");
  process.exitCode = 2;
} else {
  try {
    const summary = await buildProject(options);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    process.exitCode = 0;
  } catch (error) {
    process.stderr.write(`zbin-build: ${error?.stack ?? error}\n`);
    process.exitCode = 1;
  }
}
