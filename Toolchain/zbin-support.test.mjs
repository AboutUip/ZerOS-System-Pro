/**
 * Shared ZBIN/ZCP3 build cache/support regression.
 *
 * Covers:
 * - cache directory/env policy and content-addressed key dimensions
 *   (format/ABI/ISA/endian/width/registers, language version, compiler and
 *   linker hashes, target/kind, flags, includes, source/header/import/impl
 *   hashes, object/archive/member hashes);
 * - manifest/blob truncation/corruption self-healing, semantic validation,
 *   force/disabled reads, whole-entry pruning, listing/verification/clear;
 * - real obrc/obrar/obrld object/archive/link cache helpers;
 * - build-guest --zbin --incremental fixture cold/warm/corrupt/invalidation
 *   and --debug sidecar caching with byte-identical full vs warm output;
 * - build-kernel ZBIN incremental cache via fixture plan (source/header/flags/
 *   compiler invalidation, corruption self-heal, --debug, --verify-full) and
 *   unified cache key sharing with build-guest's kernel target.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { hashFile, sha256 } from "./Build/Cache.mjs";
import {
  ZBIN_CACHE_SCHEMA,
  ZbinBuildCache,
  buildZbinArchiveCacheInput,
  buildZbinLinkCacheInput,
  buildZbinObjectCacheInput,
  buildZbinSourceTargetInput,
  clearZbinCache,
  collectZbinOutputArtifacts,
  defaultZbinCacheDir,
  listZbinCache,
  normalizeZbinCacheInput,
  pruneZbinCache,
  readZbinCache,
  resolveZbinCacheDir,
  resolveZbinCacheMaxBytes,
  validateZbinArtifactBundle,
  verifyZbinCache,
  zbinCacheKey,
  zbinCachePaths,
  zbinToolIdentity,
} from "./Build/ZbinSupport.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const exe = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${exe}`);
const obrld = path.join(repo, "Compiler/ObrCompiler", `obrld${exe}`);
const obrar = path.join(repo, "Compiler/ObrCompiler", `obrar${exe}`);
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld], ["obrar", obrar]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const buildGuest = path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs");
const buildKernel = path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-kernel.mjs");
const cacheCli = path.join(repo, "Toolchain/zbin-cache.mjs");
const tempRoot = path.join(repo, "dev", "tmp");
fs.mkdirSync(tempRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(tempRoot, "zbin-support-test-"));

const cleanEnv = { ...process.env };
for (const key of [
  "ZEROS_ZBIN_CACHE_DIR",
  "ZEROS_ZBIN_CACHE_MAX_BYTES",
  "ZEROS_ZBIN_GUEST_PLAN",
  "ZEROS_ZBIN_KERNEL_PLAN",
  "ZEROS_ZBIN_OBRC",
  "ZEROS_ZBIN_OBRLD",
]) {
  delete cleanEnv[key];
}

function envWith(overrides = {}) {
  const env = { ...cleanEnv };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || value === null) delete env[key];
    else env[key] = value;
  }
  return env;
}

function runTool(tool, args, { cwd = work, env = cleanEnv } = {}) {
  const result = spawnSync(tool, args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 180000,
  });
  assert.equal(
    result.status,
    0,
    `${path.basename(tool)} ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function runNode(script, args, { env = {}, cwd = repo } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd,
    env: envWith(env),
    encoding: "utf8",
    windowsHide: true,
    timeout: 180000,
  });
  assert.equal(
    result.status,
    0,
    `${path.basename(script)} ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
  );
  return result;
}

function lastLine(text) {
  const lines = String(text ?? "").trim().split(/\r?\n/).filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

function parseKernelSummary(stdout) {
  const line = String(stdout).split(/\r?\n/).find((item) => item.startsWith("kernel-full ok "));
  assert.ok(line, `missing kernel-full summary in:\n${stdout}`);
  const hash = /sha256=([0-9a-f]{64})/.exec(line)?.[1] ?? null;
  const key = /key=([0-9a-f]{64})/.exec(line)?.[1] ?? null;
  return {
    line,
    hash,
    key,
    cache: /cache=(hit|miss)/.exec(line)?.[1] ?? null,
    hits: Number(/hits=(\d+)/.exec(line)?.[1] ?? NaN),
    misses: Number(/misses=(\d+)/.exec(line)?.[1] ?? NaN),
    corrupt: /corrupt=(\d+)/.exec(line) ? Number(/corrupt=(\d+)/.exec(line)[1]) : 0,
    verifyFull: /full=([0-9a-f]{64})/.exec(line)?.[1] ?? null,
  };
}

function parseGuestSummary(stdout) {
  const line = String(stdout).split(/\r?\n/).find((item) => item.startsWith("guest ok "));
  assert.ok(line, `missing guest ok summary in:\n${stdout}`);
  return {
    line,
    hits: Number(/hits=(\d+)/.exec(line)?.[1] ?? NaN),
    misses: Number(/misses=(\d+)/.exec(line)?.[1] ?? NaN),
    corrupt: /corrupt=(\d+)/.exec(line) ? Number(/corrupt=(\d+)/.exec(line)[1]) : 0,
  };
}

function snapshotFiles(dir, names) {
  const out = {};
  for (const name of names) {
    const full = path.join(dir, name);
    assert.ok(fs.existsSync(full), `missing output ${name} in ${dir}`);
    out[name] = sha256(fs.readFileSync(full));
  }
  return out;
}

function corruptBlob(cacheDir, key, blobIndex = 0) {
  const paths = zbinCachePaths(cacheDir, key);
  const blob = paths.blob(blobIndex);
  assert.ok(fs.existsSync(blob), `missing cache blob ${blob}`);
  const bytes = Buffer.from(fs.readFileSync(blob));
  bytes[Math.min(bytes.length - 1, 8)] ^= 0xff;
  fs.writeFileSync(blob, bytes);
}

function writeFile(root, relative, text) {
  const full = path.join(root, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
  return full;
}

function copyRuntimeDlls(toolDir, destDir) {
  if (process.platform !== "win32") return;
  const names = ["libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll"];
  const searchDirs = [toolDir, ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)];
  for (const name of names) {
    const found = searchDirs.map((dir) => path.join(dir, name)).find((candidate) => fs.existsSync(candidate));
    if (found) fs.copyFileSync(found, path.join(destDir, name));
  }
}

try {
  /* ---------------------------------------------------------------------- */
  /* 1. Cache policy and key dimensions (pure support layer).               */
  /* ---------------------------------------------------------------------- */
  assert.equal(defaultZbinCacheDir(repo), path.join(repo, ".cache", "zbin"));
  assert.equal(resolveZbinCacheDir(repo, { env: {} }), path.join(repo, ".cache", "zbin"));
  assert.equal(
    resolveZbinCacheDir(repo, { env: { ZEROS_ZBIN_CACHE_DIR: "env-cache" } }),
    path.resolve(repo, "env-cache"),
  );
  assert.equal(
    resolveZbinCacheDir(repo, { cacheDir: "cli-cache", env: { ZEROS_ZBIN_CACHE_DIR: "env-cache" } }),
    path.resolve(repo, "cli-cache"),
  );
  assert.equal(resolveZbinCacheMaxBytes(null, { env: {} }), 0);
  assert.equal(resolveZbinCacheMaxBytes(null, { env: { ZEROS_ZBIN_CACHE_MAX_BYTES: "4096" } }), 4096);
  assert.equal(resolveZbinCacheMaxBytes(17, { env: { ZEROS_ZBIN_CACHE_MAX_BYTES: "4096" } }), 17);
  assert.throws(() => resolveZbinCacheMaxBytes(null, { env: { ZEROS_ZBIN_CACHE_MAX_BYTES: "-1" } }), /non-negative/);

  const unitRepo = path.join(work, "unit-repo");
  writeFile(unitRepo, "src/main.obr", "import api;\n#VERSION 2\ndeRfun main(): int { return 0; }\n");
  writeFile(unitRepo, "include/api.mr", "// api v1\nconst long apiValue = 1L;\n");
  writeFile(unitRepo, "include/api.manifest", "module api\nimpl api.obr\n");
  writeFile(unitRepo, "include/api.obr", "// impl v1\n");
  const compilerV1 = { tool: "obrc", identity: sha256("compiler-v1"), tag: "v1" };
  const baseInputArgs = {
    repoRoot: unitRepo,
    action: "zbin:build",
    targetId: "app",
    kind: "executable",
    compiler: compilerV1,
    flags: ["-zbin", "--heap-bytes", "33554432", "--bit-address-memory", "-pie", "-slot", "0"],
    includes: ["include"],
    sources: ["src/main.obr"],
    options: { outputName: "app" },
  };
  const baseInput = buildZbinSourceTargetInput(baseInputArgs);
  assert.equal(baseInput.schema, ZBIN_CACHE_SCHEMA);
  assert.equal(baseInput.format.container, "ZBIN");
  assert.equal(baseInput.format.formatVersion, 1);
  assert.equal(baseInput.format.abi, "ZCP3-1");
  assert.equal(baseInput.format.isa, "ZCP3-1");
  assert.equal(baseInput.format.endian, "little");
  assert.equal(baseInput.format.instructionBytes, 16);
  assert.equal(baseInput.format.registerCount, 64);
  assert.equal(baseInput.options.languageVersion, 2);
  assert.equal(baseInput.options.kind, "executable");
  assert.equal(baseInput.options.includes[0], "include");
  assert.equal(baseInput.options.heapBytes, "33554432");
  assert.equal(baseInput.options.bitAddressMemory, true);
  const baseKey = zbinCacheKey(baseInput);
  assert.match(baseKey, /^[0-9a-f]{64}$/);
  assert.equal(zbinCacheKey(normalizeZbinCacheInput(baseInput)), baseKey, "normalization is idempotent");

  const variantKeys = new Map();
  const recordVariant = (name, input) => {
    const key = zbinCacheKey(input);
    assert.notEqual(key, baseKey, `${name} must invalidate the cache key`);
    assert.equal(variantKeys.has(key), false, `${name} collides with an earlier variant key`);
    variantKeys.set(key, name);
  };
  for (const [name, format] of [
    ["formatVersion", { formatVersion: 2 }],
    ["abi", { abi: "ZCP3-2" }],
    ["isa", { isa: "ZCP3-2" }],
    ["endian", { endian: "big" }],
    ["instructionBytes", { instructionBytes: 8 }],
    ["registerCount", { registerCount: 32 }],
  ]) {
    recordVariant(name, buildZbinSourceTargetInput({ ...baseInputArgs, format }));
  }
  recordVariant("languageVersion", buildZbinSourceTargetInput({ ...baseInputArgs, languageVersion: 1 }));
  recordVariant("compilerHash", buildZbinSourceTargetInput({
    ...baseInputArgs,
    compiler: { ...compilerV1, identity: sha256("compiler-v2") },
  }));
  recordVariant("compilerTag", buildZbinSourceTargetInput({
    ...baseInputArgs,
    compiler: { ...compilerV1, tag: "v2" },
  }));
  recordVariant("targetId", buildZbinSourceTargetInput({ ...baseInputArgs, targetId: "app2" }));
  recordVariant("targetKind", buildZbinSourceTargetInput({ ...baseInputArgs, kind: "shared" }));
  recordVariant("driverKind", buildZbinSourceTargetInput({ ...baseInputArgs, kind: "driver" }));
  for (const [name, flags] of [
    ["heapBytesFlag", ["-zbin", "--heap-bytes", "1048576", "--bit-address-memory", "-pie", "-slot", "0"]],
    ["bitAddressMemoryFlag", ["-zbin", "--heap-bytes", "33554432", "-pie", "-slot", "0"]],
    ["debugFlag", ["-zbin", "--heap-bytes", "33554432", "--bit-address-memory", "-pie", "-slot", "0", "-debug"]],
    ["pieFlag", ["-zbin", "--heap-bytes", "33554432", "--bit-address-memory", "-slot", "0"]],
    ["slotFlag", ["-zbin", "--heap-bytes", "33554432", "--bit-address-memory", "-pie", "-slot", "1"]],
    ["flagOrder", ["-slot", "0", "-pie", "--bit-address-memory", "--heap-bytes", "33554432", "-zbin"]],
  ]) {
    recordVariant(name, buildZbinSourceTargetInput({ ...baseInputArgs, flags }));
  }
  recordVariant("includePath", buildZbinSourceTargetInput({ ...baseInputArgs, includes: ["include2"] }));
  recordVariant("outputName", buildZbinSourceTargetInput({
    ...baseInputArgs,
    options: { outputName: "other" },
  }));
  const inlineFlagInclude = buildZbinSourceTargetInput({
    ...baseInputArgs,
    includes: [],
    flags: [...baseInputArgs.flags, "-I", path.join(unitRepo, "include")],
  });
  assert.equal(zbinCacheKey(inlineFlagInclude), baseKey, "-I flags canonicalize into includes");

  const sourceText = fs.readFileSync(path.join(unitRepo, "src/main.obr"), "utf8");
  fs.writeFileSync(path.join(unitRepo, "src/main.obr"), sourceText.replace("// ", "// changed "));
  fs.writeFileSync(path.join(unitRepo, "src/main.obr"), `${sourceText}\n// source v2\n`);
  recordVariant("sourceHash", buildZbinSourceTargetInput(baseInputArgs));
  fs.writeFileSync(path.join(unitRepo, "src/main.obr"), sourceText);

  const headerText = fs.readFileSync(path.join(unitRepo, "include/api.mr"), "utf8");
  fs.writeFileSync(path.join(unitRepo, "include/api.mr"), `${headerText}// header v2\n`);
  recordVariant("headerHash", buildZbinSourceTargetInput(baseInputArgs));
  fs.writeFileSync(path.join(unitRepo, "include/api.mr"), headerText);

  const manifestText = fs.readFileSync(path.join(unitRepo, "include/api.manifest"), "utf8");
  fs.writeFileSync(path.join(unitRepo, "include/api.manifest"), `${manifestText}# manifest v2\n`);
  recordVariant("manifestHash", buildZbinSourceTargetInput(baseInputArgs));
  fs.writeFileSync(path.join(unitRepo, "include/api.manifest"), manifestText);

  fs.writeFileSync(path.join(unitRepo, "include/api.obr"), "// impl v2\n");
  recordVariant("implHash", buildZbinSourceTargetInput(baseInputArgs));
  fs.writeFileSync(path.join(unitRepo, "include/api.obr"), "// impl v1\n");

  const missingSource = writeFile(
    unitRepo,
    "src/missing.obr",
    "import absent;\n#VERSION 2\ndeRfun main(): int { return 0; }\n",
  );
  const missingInput = buildZbinSourceTargetInput({
    ...baseInputArgs,
    sources: ["src/missing.obr"],
  });
  assert.deepEqual(missingInput.options.missingHeaders, ["src/missing.obr::absent"]);
  writeFile(unitRepo, "include/absent.mr", "// appears\n");
  const missingRestored = buildZbinSourceTargetInput({
    ...baseInputArgs,
    sources: ["src/missing.obr"],
  });
  assert.notEqual(zbinCacheKey(missingRestored), zbinCacheKey(missingInput), "missing -> present header invalidates");
  assert.deepEqual(missingRestored.options.missingHeaders, []);
  fs.rmSync(missingSource, { force: true });
  fs.rmSync(path.join(unitRepo, "include/absent.mr"), { force: true });

  /* Object/archive/link builders cover source/member/object/linker dimensions. */
  const objectBase = buildZbinObjectCacheInput({
    repoRoot: unitRepo,
    targetId: "main",
    source: "src/main.obr",
    compiler: compilerV1,
    flags: ["-c", "-zbin"],
    includes: ["include"],
  });
  const objectKey = zbinCacheKey(objectBase);
  assert.notEqual(
    zbinCacheKey(buildZbinObjectCacheInput({
      repoRoot: unitRepo,
      targetId: "main",
      source: "src/main.obr",
      compiler: { ...compilerV1, identity: sha256("compiler-v2") },
      flags: ["-c", "-zbin"],
      includes: ["include"],
    })),
    objectKey,
  );
  assert.notEqual(
    zbinCacheKey(buildZbinObjectCacheInput({
      repoRoot: unitRepo,
      targetId: "main",
      source: "src/main.obr",
      compiler: compilerV1,
      flags: ["-c", "-zbin", "-debug"],
      includes: ["include"],
    })),
    objectKey,
  );

  const obrarIdentity = { tool: "obrar", identity: sha256("obrar-v1"), tag: "" };
  const archiveBase = buildZbinArchiveCacheInput({
    repoRoot: unitRepo,
    targetId: "libmain",
    members: [{ name: "main.zlo", sha256: sha256("object-a") }],
    compiler: obrarIdentity,
    flags: ["--zbin", "--sort", "name"],
    options: { order: "name" },
  });
  const archiveKey = zbinCacheKey(archiveBase);
  assert.notEqual(
    zbinCacheKey(buildZbinArchiveCacheInput({
      repoRoot: unitRepo,
      targetId: "libmain",
      members: [{ name: "main.zlo", sha256: sha256("object-b") }],
      compiler: obrarIdentity,
      flags: ["--zbin", "--sort", "name"],
      options: { order: "name" },
    })),
    archiveKey,
  );
  assert.notEqual(
    zbinCacheKey(buildZbinArchiveCacheInput({
      repoRoot: unitRepo,
      targetId: "libmain",
      members: [{ name: "other.zlo", sha256: sha256("object-a") }],
      compiler: obrarIdentity,
      flags: ["--zbin", "--sort", "name"],
      options: { order: "name" },
    })),
    archiveKey,
  );
  assert.notEqual(
    zbinCacheKey(buildZbinArchiveCacheInput({
      repoRoot: unitRepo,
      targetId: "libmain",
      members: [{ name: "main.zlo", sha256: sha256("object-a") }],
      compiler: { ...obrarIdentity, identity: sha256("obrar-v2") },
      flags: ["--zbin", "--sort", "name"],
      options: { order: "name" },
    })),
    archiveKey,
  );

  const linkerIdentity = { tool: "obrld", identity: sha256("linker-v1"), tag: "" };
  const linkBaseArgs = {
    repoRoot: unitRepo,
    targetId: "app",
    compiler: compilerV1,
    linker: linkerIdentity,
    objects: [{ path: "main.zlo", sha256: sha256("object-a") }],
    archives: [{
      name: "lib.zla",
      sha256: sha256("archive-a"),
      members: [{ name: "lib.zlo", sha256: sha256("object-b") }],
    }],
    flags: ["-zbin", "--entry", "main", "--stack", "65536"],
    options: { kind: "executable", entrySymbol: "main", stack: "65536" },
  };
  const linkBase = buildZbinLinkCacheInput(linkBaseArgs);
  const linkKey = zbinCacheKey(linkBase);
  assert.notEqual(
    zbinCacheKey(buildZbinLinkCacheInput({ ...linkBaseArgs, linker: { ...linkerIdentity, identity: sha256("linker-v2") } })),
    linkKey,
    "linker hash must invalidate link key",
  );
  assert.notEqual(
    zbinCacheKey(buildZbinLinkCacheInput({ ...linkBaseArgs, compiler: { ...compilerV1, identity: sha256("compiler-v2") } })),
    linkKey,
    "compiler hash must invalidate link key",
  );
  assert.notEqual(
    zbinCacheKey(buildZbinLinkCacheInput({ ...linkBaseArgs, objects: [{ path: "main.zlo", sha256: sha256("object-c") }] })),
    linkKey,
  );
  assert.notEqual(
    zbinCacheKey(buildZbinLinkCacheInput({ ...linkBaseArgs, objects: [{ path: "other.zlo", sha256: sha256("object-a") }] })),
    linkKey,
  );
  assert.notEqual(
    zbinCacheKey(buildZbinLinkCacheInput({ ...linkBaseArgs, flags: ["-zbin", "--entry", "main", "--stack", "131072"] })),
    linkKey,
  );
  assert.notEqual(
    zbinCacheKey(buildZbinLinkCacheInput({ ...linkBaseArgs, options: { ...linkBaseArgs.options, kind: "shared" } })),
    linkKey,
  );
  assert.notEqual(
    zbinCacheKey(buildZbinLinkCacheInput({
      ...linkBaseArgs,
      archives: [{
        name: "lib.zla",
        sha256: sha256("archive-a"),
        members: [{ name: "lib.zlo", sha256: sha256("object-d") }],
      }],
    })),
    linkKey,
  );
  assert.throws(() => buildZbinLinkCacheInput({ ...linkBaseArgs, compiler: null, linker: null }), /linker identity/);

  /* ---------------------------------------------------------------------- */
  /* 2. Cache storage: self-heal, validator, force/read policy, prune, CLI. */
  /* ---------------------------------------------------------------------- */
  {
    const cacheDir = path.join(work, "unit-cache");
    const artifacts = [
      { name: "app", data: Buffer.from("binary-v1", "utf8") },
      { name: "app.debug", data: Buffer.from("debug-v1", "utf8") },
    ];
    const store = new ZbinBuildCache({ cacheDir });
    await store.store(baseInput, artifacts);
    const hit = await store.lookup(baseInput);
    assert.equal(hit.hit, true);
    assert.equal(hit.status, "hit");
    assert.equal(hit.artifacts.find((artifact) => artifact.name === "app").data.toString("utf8"), "binary-v1");
    assert.equal(store.metrics.hits, 1);

    const wrongInput = buildZbinSourceTargetInput({ ...baseInputArgs, targetId: "wrong" });
    const mismatch = await store.lookup(baseInput);
    assert.equal(mismatch.hit, true);
    const directMismatch = await readZbinCache(cacheDir, baseKey, { expectedInput: wrongInput });
    assert.equal(directMismatch.hit, false);
    assert.equal(directMismatch.status, "corrupt");
    assert.equal(fs.existsSync(zbinCachePaths(cacheDir, baseKey).manifest), false);

    await store.store(baseInput, artifacts);
    corruptBlob(cacheDir, baseKey, 0);
    const corrupt = await store.lookup(baseInput);
    assert.equal(corrupt.hit, false);
    assert.equal(corrupt.status, "corrupt");
    assert.match(corrupt.reason, /sha256 mismatch|size mismatch/);
    assert.equal(fs.existsSync(zbinCachePaths(cacheDir, baseKey).manifest), false);
    assert.equal(store.metrics.corrupt, 1);

    await store.store(baseInput, artifacts);
    const manifestPath = zbinCachePaths(cacheDir, baseKey).manifest;
    fs.writeFileSync(manifestPath, fs.readFileSync(manifestPath, "utf8").slice(0, 32), "utf8");
    const truncated = await store.lookup(baseInput);
    assert.equal(truncated.hit, false);
    assert.equal(truncated.status, "corrupt");
    assert.match(truncated.reason, /manifest JSON/);

    await store.store(baseInput, artifacts);
    const validatorFail = await store.lookup(baseInput, {
      validateArtifacts() {
        throw new Error("synthetic bundle failure");
      },
    });
    assert.equal(validatorFail.hit, false);
    assert.equal(validatorFail.status, "corrupt");
    assert.match(validatorFail.reason, /synthetic bundle failure/);
    assert.equal(fs.existsSync(zbinCachePaths(cacheDir, baseKey).manifest), false);

    await store.store(baseInput, artifacts);
    const forced = new ZbinBuildCache({ cacheDir, force: true });
    const forcedLookup = await forced.lookup(baseInput);
    assert.equal(forcedLookup.hit, false);
    assert.equal(forcedLookup.status, "forced");
    await forced.store(baseInput, artifacts);
    assert.equal(forced.metrics.written, 1);
    const readDisabled = new ZbinBuildCache({ cacheDir, read: false, write: false });
    assert.equal((await readDisabled.lookup(baseInput)).status, "disabled");
    assert.equal(await readDisabled.store(baseInput, artifacts), null);

    /* Prune evicts the oldest entries as whole groups. */
    const pruneDir = path.join(work, "unit-cache-prune");
    const pruneStore = new ZbinBuildCache({ cacheDir: pruneDir });
    const keys = [];
    for (let index = 0; index < 3; index += 1) {
      const input = buildZbinSourceTargetInput({ ...baseInputArgs, targetId: `prune-${index}` });
      keys.push(zbinCacheKey(input));
      await pruneStore.store(input, [{ name: `out-${index}`, data: Buffer.alloc(1024, index + 1) }]);
      const paths = zbinCachePaths(pruneDir, keys[index]);
      const stamp = new Date(Date.UTC(2026, 0, 1 + index));
      for (const file of [paths.manifest, paths.blob(0)]) fs.utimesSync(file, stamp, stamp);
    }
    const listingBefore = await listZbinCache(pruneDir);
    assert.equal(listingBefore.count, 3);
    const newestBytes = listingBefore.entries.find((entry) => entry.key === keys[2]).bytes;
    const pruned = await pruneZbinCache(pruneDir, newestBytes);
    assert.ok(pruned.removed >= 2);
    const listingAfter = await listZbinCache(pruneDir);
    assert.ok(listingAfter.bytes <= newestBytes, `prune left ${listingAfter.bytes} bytes`);
    assert.equal(listingAfter.count, 1, "oldest entries are evicted as a whole");
    assert.equal(fs.existsSync(zbinCachePaths(pruneDir, keys[0]).manifest), false);
    assert.equal(fs.existsSync(zbinCachePaths(pruneDir, keys[1]).manifest), false);
    assert.equal(fs.existsSync(zbinCachePaths(pruneDir, keys[2]).manifest), true);

    /* list/verify/clear CLI + support helpers. */
    const verifyDir = path.join(work, "unit-cache-verify");
    const verifyStore = new ZbinBuildCache({ cacheDir: verifyDir });
    await verifyStore.store(baseInput, artifacts);
    const badKey = sha256("bad-manifest-key");
    const badPath = zbinCachePaths(verifyDir, badKey).manifest;
    fs.mkdirSync(path.dirname(badPath), { recursive: true });
    fs.writeFileSync(badPath, "{truncated", "utf8");
    const listed = await listZbinCache(verifyDir);
    assert.equal(listed.count, 2);
    assert.equal(listed.corrupt, 1);
    const verified = await verifyZbinCache(verifyDir);
    assert.equal(verified.valid, 1);
    assert.equal(verified.corrupt, 1);
    assert.equal(fs.existsSync(badPath), false);
    const cliList = JSON.parse(runNode(cacheCli, ["list", "--cache-dir", verifyDir, "--json"]).stdout);
    assert.equal(cliList.count, 1);
    const cleared = await clearZbinCache(verifyDir);
    assert.ok(cleared.removed >= 1);
    assert.equal((await listZbinCache(verifyDir)).count, 0);
    const cliPath = JSON.parse(runNode(cacheCli, ["path", "--cache-dir", verifyDir, "--json"]).stdout);
    assert.equal(cliPath.cacheDir, verifyDir);
    const cliStats = JSON.parse(runNode(cacheCli, ["stats", "--cache-dir", verifyDir, "--json"]).stdout);
    assert.equal(cliStats.entries, 0);
    const cliPruneDir = path.join(work, "unit-cache-cli-prune");
    const cliStore = new ZbinBuildCache({ cacheDir: cliPruneDir });
    await cliStore.store(baseInput, artifacts);
    const cliPruned = JSON.parse(runNode(cacheCli, [
      "prune", "--cache-dir", cliPruneDir, "--cache-max-bytes", "1", "--json",
    ]).stdout);
    assert.ok(cliPruned.removed >= 1);
    assert.equal((await listZbinCache(cliPruneDir)).count, 0);
  }

  /* ---------------------------------------------------------------------- */
  /* 3. Real object/archive/link cache helpers with obrc/obrar/obrld.        */
  /* ---------------------------------------------------------------------- */
  {
    const objWork = path.join(work, "obj-project");
    const fixtures = path.join(repo, "Compiler/ObrCompiler/tests");
    for (const name of ["zcp3lib.mr", "zcp3lib.obr", "zcp3main.obr"]) {
      fs.mkdirSync(objWork, { recursive: true });
      fs.copyFileSync(path.join(fixtures, name), path.join(objWork, name));
    }
    const objCacheDir = path.join(work, "obj-cache");
    const objCache = new ZbinBuildCache({ cacheDir: objCacheDir });
    const obrcIdentity = zbinToolIdentity(obrc, { tool: "obrc" });
    const obrarIdentity = zbinToolIdentity(obrar, { tool: "obrar" });
    const obrldIdentity = zbinToolIdentity(obrld, { tool: "obrld" });

    async function cachedCompileObject(name) {
      const source = path.join(objWork, name);
      const artifactName = `${name}.zlo`;
      const input = buildZbinObjectCacheInput({
        repoRoot: objWork,
        targetId: name,
        source: name,
        compiler: obrcIdentity,
        flags: ["-c", "-zbin"],
        includes: [objWork],
      });
      const lookup = await objCache.lookup(input);
      if (lookup.hit) return { bytes: lookup.artifacts[0].data, lookup, input };
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zbin-obj-"));
      try {
        const tempOut = path.join(tempDir, artifactName);
        runTool(obrc, ["-c", "-zbin", source, "-I", objWork, "-o", tempOut], { cwd: objWork });
        const artifacts = collectZbinOutputArtifacts(tempOut, artifactName);
        await objCache.store(input, artifacts);
        const bytes = fs.readFileSync(tempOut);
        return { bytes, lookup, input };
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }

    const libObject = await cachedCompileObject("zcp3lib.obr");
    const mainObject = await cachedCompileObject("zcp3main.obr");
    assert.equal(zbinView.parseZbin(libObject.bytes).kindName, "object");
    assert.equal(zbinView.parseZbin(mainObject.bytes).kindName, "object");
    const libObjectAgain = await cachedCompileObject("zcp3lib.obr");
    assert.equal(libObjectAgain.lookup.hit, true, "object cache hit on second compile");
    assert.deepEqual(libObjectAgain.bytes, libObject.bytes);

    const libKey = zbinCacheKey(libObject.input);
    const libEntry = await objCache.lookup(libObject.input);
    assert.equal(libEntry.hit, true);
    corruptBlob(objCacheDir, libKey, 0);
    const corruptObject = await objCache.lookup(libObject.input);
    assert.equal(corruptObject.status, "corrupt");
    const healedObject = await cachedCompileObject("zcp3lib.obr");
    assert.equal(healedObject.lookup.status ?? "miss", "miss");
    assert.equal((await objCache.lookup(libObject.input)).hit, true, "object cache self-heals");

    /* Write objects to disk for archive and link tools. */
    const objOutDir = path.join(work, "obj-out");
    fs.mkdirSync(objOutDir, { recursive: true });
    const libZlo = path.join(objOutDir, "lib.zlo");
    const mainZlo = path.join(objOutDir, "main.zlo");
    fs.writeFileSync(libZlo, libObject.bytes);
    fs.writeFileSync(mainZlo, mainObject.bytes);

    const archiveCacheDir = path.join(work, "archive-cache");
    const archiveCache = new ZbinBuildCache({ cacheDir: archiveCacheDir });
    const archiveInput = buildZbinArchiveCacheInput({
      repoRoot: objWork,
      targetId: "lib",
      members: [{ name: "lib.zlo", path: libZlo }],
      compiler: obrarIdentity,
      flags: ["--zbin", "--sort", "name"],
      options: { order: "name" },
    });
    const archiveLookup = await archiveCache.lookup(archiveInput);
    assert.equal(archiveLookup.hit, false);
    const archiveTemp = fs.mkdtempSync(path.join(os.tmpdir(), "zbin-ar-"));
    let archiveBytes;
    try {
      const archivePath = path.join(archiveTemp, "lib.zla");
      runTool(obrar, ["r", archivePath, libZlo, "--zbin", "--sort", "name"], { cwd: archiveTemp });
      const artifacts = collectZbinOutputArtifacts(archivePath, "lib.zla");
      archiveBytes = artifacts[0].data;
      assert.equal(zbinView.parseZbin(archiveBytes).kindName, "archive");
      await archiveCache.store(archiveInput, artifacts);
      assert.equal((await archiveCache.lookup(archiveInput)).hit, true);
    } finally {
      fs.rmSync(archiveTemp, { recursive: true, force: true });
    }
    const changedArchiveInput = buildZbinArchiveCacheInput({
      repoRoot: objWork,
      targetId: "lib",
      members: [{ name: "lib.zlo", sha256: sha256("changed-object") }],
      compiler: obrarIdentity,
      flags: ["--zbin", "--sort", "name"],
      options: { order: "name" },
    });
    assert.notEqual(zbinCacheKey(changedArchiveInput), zbinCacheKey(archiveInput));

    const linkCacheDir = path.join(work, "link-cache");
    const linkCache = new ZbinBuildCache({ cacheDir: linkCacheDir });
    const linkInput = buildZbinLinkCacheInput({
      repoRoot: objWork,
      targetId: "linked",
      compiler: obrcIdentity,
      linker: obrldIdentity,
      objects: [
        { name: "main.zlo", path: mainZlo },
        { name: "lib.zlo", path: libZlo },
      ],
      flags: ["-zbin", "--entry", "main", "--stack", "65536"],
      options: { kind: "executable", entrySymbol: "main", stack: "65536" },
    });
    const linkLookup = await linkCache.lookup(linkInput);
    assert.equal(linkLookup.hit, false);
    const linkTemp = fs.mkdtempSync(path.join(os.tmpdir(), "zbin-ld-"));
    let linkedBytes;
    try {
      const linkedPath = path.join(linkTemp, "linked.zbin");
      runTool(obrld, [mainZlo, libZlo, "-zbin", "--entry", "main", "--stack", "65536", "-o", linkedPath], { cwd: linkTemp });
      const artifacts = collectZbinOutputArtifacts(linkedPath, "linked.zbin");
      linkedBytes = artifacts[0].data;
      assert.equal(zbinView.parseZbin(linkedBytes).kindName, "executable");
      await linkCache.store(linkInput, artifacts);
      const hitLink = await linkCache.lookup(linkInput);
      assert.equal(hitLink.hit, true);
      assert.deepEqual(hitLink.artifacts[0].data, linkedBytes);
    } finally {
      fs.rmSync(linkTemp, { recursive: true, force: true });
    }
    const linkKey = zbinCacheKey(linkInput);
    assert.notEqual(
      zbinCacheKey(buildZbinLinkCacheInput({
        repoRoot: objWork,
        targetId: "linked",
        compiler: obrcIdentity,
        linker: { ...obrldIdentity, identity: sha256("patched-linker") },
        objects: [
          { name: "main.zlo", path: mainZlo },
          { name: "lib.zlo", path: libZlo },
        ],
        flags: ["-zbin", "--entry", "main", "--stack", "65536"],
        options: { kind: "executable", entrySymbol: "main", stack: "65536" },
      })),
      linkKey,
    );
    /* A cache hit and a fresh link produce the same bytes deterministically. */
    const linkEntry = await linkCache.lookup(linkInput);
    assert.equal(linkEntry.hit, true);
    assert.deepEqual(linkEntry.artifacts[0].data, linkedBytes);
    assert.equal(zbinCacheKey(linkInput), linkKey);
  }

  /* ---------------------------------------------------------------------- */
  /* 4. build-guest --zbin --incremental with a minimal fixture plan.        */
  /* ---------------------------------------------------------------------- */
  {
    const guestWork = path.join(work, "guest-fixture");
    writeFile(guestWork, "src/hello.obr", "deRfun main(): int { return 0; }\n");
    writeFile(guestWork, "src/libx.obr", "export deRfun twice(long x): long { return x + x; }\n");
    writeFile(guestWork, "src/driver.obr", "deRfun main(): int { return 0; }\n");
    const makePlan = (outDir, { helloExtra = [] } = {}) => ({
      targets: [
        {
          id: "hello",
          sources: ["src/hello.obr"],
          includes: ["src"],
          linkFlags: ["-pie", "-slot", "0", ...helloExtra],
          output: `${outDir}/hello`,
        },
        {
          id: "libx",
          sources: ["src/libx.obr"],
          includes: ["src"],
          linkFlags: ["-shared", "-slot", "0"],
          output: `${outDir}/libx.zdll`,
        },
        {
          id: "driver",
          sources: ["src/driver.obr"],
          includes: ["src"],
          linkFlags: ["-slot", "0"],
          output: `${outDir}/driver.zo`,
          driver: true,
        },
      ],
    });
    const writePlan = (name, plan) => {
      const planPath = path.join(guestWork, name);
      fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
      return planPath;
    };
    const guestCache = path.join(guestWork, "cache");
    const planA = writePlan("plan-a.json", makePlan("out-a"));
    const cold = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4", "--cache-dir", guestCache, "--verbose"], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planA },
    });
    const coldSummary = parseGuestSummary(cold.stdout);
    assert.equal(coldSummary.hits, 0);
    assert.equal(coldSummary.misses, 3);
    const outANames = ["hello", "libx.zdll", "driver.zo"];
    const fullFiles = snapshotFiles(path.join(guestWork, "out-a"), outANames);
    assert.equal(zbinView.parseZbin(fs.readFileSync(path.join(guestWork, "out-a/hello"))).kindName, "executable");
    assert.equal(zbinView.parseZbin(fs.readFileSync(path.join(guestWork, "out-a/libx.zdll"))).kindName, "shared");
    assert.equal(zbinView.parseZbin(fs.readFileSync(path.join(guestWork, "out-a/driver.zo"))).kindName, "driver");

    const planB = writePlan("plan-b.json", makePlan("out-b"));
    const warm = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4", "--cache-dir", guestCache, "--verbose"], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planB },
    });
    const warmSummary = parseGuestSummary(warm.stdout);
    assert.equal(warmSummary.hits, 3);
    assert.equal(warmSummary.misses, 0);
    const warmFiles = snapshotFiles(path.join(guestWork, "out-b"), outANames);
    assert.deepEqual(warmFiles, fullFiles, "warm incremental bytes equal cold full bytes");

    /* Independent --full direct compile matches incremental artifacts byte-for-byte. */
    const planFull = writePlan("plan-full.json", makePlan("out-full"));
    const guestFullCache = path.join(guestWork, "cache-unused");
    const directFull = runNode(buildGuest, ["--zbin", "--full", "--jobs", "4", "--cache-dir", guestFullCache], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planFull },
    });
    assert.match(directFull.stdout, /^guest ok mode=zbin-full /m);
    assert.deepEqual(snapshotFiles(path.join(guestWork, "out-full"), outANames), fullFiles);
    assert.equal((await listZbinCache(guestFullCache)).count, 0, "--full does not touch the ZBIN cache");

    /* Corrupt one entry: auto-detect, remove, rebuild, stay byte-identical. */
    const guestListing = await listZbinCache(guestCache);
    const helloEntry = guestListing.entries.find((entry) => entry.target === "hello");
    assert.ok(helloEntry, "hello cache entry exists");
    corruptBlob(guestCache, helloEntry.key, 0);
    const planC = writePlan("plan-c.json", makePlan("out-c"));
    const corruptRun = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4", "--cache-dir", guestCache, "--verbose"], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planC },
    });
    const corruptSummary = parseGuestSummary(corruptRun.stdout);
    assert.equal(corruptSummary.corrupt, 1);
    assert.equal(corruptSummary.hits, 2);
    assert.equal(corruptSummary.misses, 1);
    assert.deepEqual(snapshotFiles(path.join(guestWork, "out-c"), outANames), fullFiles);
    const healedRun = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4", "--cache-dir", guestCache], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planC },
    });
    assert.equal(parseGuestSummary(healedRun.stdout).hits, 3);

    /* Source change invalidates only that target; restore hits the original entry. */
    const helloSource = path.join(guestWork, "src/hello.obr");
    const helloText = fs.readFileSync(helloSource, "utf8");
    fs.writeFileSync(helloSource, "deRfun main(): int { return 1; }\n", "utf8");
    const planD = writePlan("plan-d.json", makePlan("out-d"));
    const sourceRun = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4", "--cache-dir", guestCache], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planD },
    });
    const sourceSummary = parseGuestSummary(sourceRun.stdout);
    assert.equal(sourceSummary.misses, 1);
    assert.equal(sourceSummary.hits, 2);
    assert.notEqual(
      sha256(fs.readFileSync(path.join(guestWork, "out-d/hello"))),
      fullFiles.hello,
      "changed source changes output",
    );
    fs.writeFileSync(helloSource, helloText, "utf8");
    const planE = writePlan("plan-e.json", makePlan("out-e"));
    const restoredRun = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4", "--cache-dir", guestCache], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planE },
    });
    assert.equal(parseGuestSummary(restoredRun.stdout).hits, 3);
    assert.deepEqual(snapshotFiles(path.join(guestWork, "out-e"), outANames), fullFiles);

    /* Flag change invalidates and -debug sidecars are cached/materialized. */
    const planDebug = writePlan("plan-debug.json", makePlan("out-debug", { helloExtra: ["-debug"] }));
    const debugRun = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4", "--cache-dir", guestCache], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planDebug },
    });
    const debugSummary = parseGuestSummary(debugRun.stdout);
    assert.equal(debugSummary.misses, 1);
    assert.equal(debugSummary.hits, 2);
    const debugOut = path.join(guestWork, "out-debug");
    const helloDebugHash = hashFile(path.join(debugOut, "hello.debug"));
    const planDebugB = writePlan("plan-debug-b.json", makePlan("out-debug-b", { helloExtra: ["-debug"] }));
    const debugWarm = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4", "--cache-dir", guestCache], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planDebugB },
    });
    assert.equal(parseGuestSummary(debugWarm.stdout).hits, 3);
    assert.equal(hashFile(path.join(guestWork, "out-debug-b/hello.debug")), helloDebugHash);

    /* Cache directory env policy works without --cache-dir. */
    const envCache = path.join(guestWork, "env-cache");
    const planEnv = writePlan("plan-env.json", makePlan("out-env"));
    const envRun = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4"], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planEnv, ZEROS_ZBIN_CACHE_DIR: envCache },
    });
    assert.equal(parseGuestSummary(envRun.stdout).misses, 3);
    assert.ok(fs.existsSync(path.join(envCache, "entries")));
    const envWarm = runNode(buildGuest, ["--zbin", "--incremental", "--jobs", "4"], {
      env: { ZEROS_ZBIN_GUEST_PLAN: planEnv, ZEROS_ZBIN_CACHE_DIR: envCache },
    });
    assert.equal(parseGuestSummary(envWarm.stdout).hits, 3);
  }

  /* ---------------------------------------------------------------------- */
  /* 5. build-kernel ZBIN incremental cache with a fixture plan.            */
  /* ---------------------------------------------------------------------- */
  {
    const kernelWork = path.join(work, "kernel-fixture");
    const fixtures = path.join(repo, "Compiler/ObrCompiler/tests");
    writeFile(
      kernelWork,
      "src/main.obr",
      "#VERSION 2\nimport zcp3lib;\ndeRfun main(): int {\n  if (triple(7L) != 21L) return 1;\n  return 0;\n}\n",
    );
    fs.copyFileSync(path.join(fixtures, "zcp3lib.mr"), path.join(kernelWork, "src/zcp3lib.mr"));
    fs.copyFileSync(path.join(fixtures, "zcp3lib.obr"), path.join(kernelWork, "src/zcp3lib.obr"));
    const writeKernelPlan = (name, plan) => {
      const planPath = path.join(kernelWork, name);
      fs.writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
      return planPath;
    };
    const basePlanObject = {
      id: "kernel",
      sources: ["src/main.obr", "src/zcp3lib.obr"],
      includes: ["src"],
      linkFlags: ["-slot", "2"],
      output: "out/start",
    };
    const planPath = writeKernelPlan("plan.json", basePlanObject);
    const cacheDir = path.join(kernelWork, "cache");
    const runKernel = (args, env = {}) =>
      runNode(buildKernel, ["--cache-dir", cacheDir, "--jobs", "4", ...args], {
        env: { ZEROS_ZBIN_KERNEL_PLAN: planPath, ...env },
      });

    const cold = runKernel(["--verbose"]);
    const coldSummary = parseKernelSummary(cold.stdout);
    assert.equal(coldSummary.cache, "miss");
    assert.equal(coldSummary.hits, 0);
    assert.equal(coldSummary.misses, 1);
    assert.ok(coldSummary.hash);
    assert.ok(coldSummary.key);
    assert.match(cold.stdout, /^kernel image ok format=ZBIN /m);
    const kernelFile = path.join(kernelWork, "out/start");
    const baselineHash = hashFile(kernelFile);
    assert.equal(baselineHash, coldSummary.hash);

    fs.rmSync(kernelFile, { force: true });
    const warm = runKernel(["--verbose"]);
    const warmSummary = parseKernelSummary(warm.stdout);
    assert.equal(warmSummary.cache, "hit");
    assert.equal(warmSummary.hits, 1);
    assert.equal(warmSummary.misses, 0);
    assert.equal(hashFile(kernelFile), baselineHash, "cache hit materializes identical bytes");

    const verified = runKernel(["--verify-full"]);
    const verifiedSummary = parseKernelSummary(verified.stdout);
    assert.equal(verifiedSummary.cache, "hit");
    assert.equal(verifiedSummary.verifyFull, baselineHash);

    /* Independent --full direct compile matches incremental output byte-for-byte. */
    const directFull = runKernel(["--full"]);
    const directFullSummary = parseKernelSummary(directFull.stdout);
    assert.equal(directFullSummary.hash, baselineHash);
    assert.equal(hashFile(kernelFile), baselineHash);

    const forced = runKernel(["--force"]);
    const forcedSummary = parseKernelSummary(forced.stdout);
    assert.equal(forcedSummary.cache, "miss");
    assert.equal(forcedSummary.hits, 0);
    assert.equal(forcedSummary.misses, 1);
    assert.equal(forcedSummary.hash, baselineHash);

    /* Debug build caches and restores the sidecar. */
    const debugCold = runKernel(["--debug"]);
    assert.equal(parseKernelSummary(debugCold.stdout).cache, "miss");
    const debugHash = hashFile(`${kernelFile}.debug`);
    fs.rmSync(kernelFile, { force: true });
    fs.rmSync(`${kernelFile}.debug`, { force: true });
    const debugWarm = runKernel(["--debug", "--verify-full"]);
    const debugWarmSummary = parseKernelSummary(debugWarm.stdout);
    assert.equal(debugWarmSummary.cache, "hit");
    assert.equal(debugWarmSummary.verifyFull, baselineHash);
    assert.equal(hashFile(`${kernelFile}.debug`), debugHash, "debug sidecar restored byte-for-byte");

    /* Source, header, flag and compiler identity invalidation. */
    const mainSource = path.join(kernelWork, "src/main.obr");
    const mainText = fs.readFileSync(mainSource, "utf8");
    fs.writeFileSync(mainSource, mainText.replace("return 0;", "return 2;"), "utf8");
    const sourceChanged = parseKernelSummary(runKernel([]).stdout);
    assert.equal(sourceChanged.cache, "miss");
    assert.notEqual(sourceChanged.hash, baselineHash);
    fs.writeFileSync(mainSource, mainText, "utf8");
    assert.equal(parseKernelSummary(runKernel([]).stdout).cache, "hit", "restored source hits original entry");

    const headerPath = path.join(kernelWork, "src/zcp3lib.mr");
    const headerText = fs.readFileSync(headerPath, "utf8");
    fs.writeFileSync(headerPath, `${headerText}\n// header change\n`, "utf8");
    const headerChanged = parseKernelSummary(runKernel([]).stdout);
    assert.equal(headerChanged.cache, "miss");
    assert.equal(headerChanged.hash, baselineHash, "comment-only header change keeps output bytes");
    fs.writeFileSync(headerPath, headerText, "utf8");
    assert.equal(parseKernelSummary(runKernel([]).stdout).cache, "hit");

    const flagPlanPath = writeKernelPlan("plan-heap.json", { ...basePlanObject, heapBytes: 8388608 });
    const flagChanged = parseKernelSummary(runNode(buildKernel, ["--cache-dir", cacheDir, "--jobs", "4"], {
      env: { ZEROS_ZBIN_KERNEL_PLAN: flagPlanPath },
    }).stdout);
    assert.equal(flagChanged.cache, "miss");
    assert.notEqual(flagChanged.key, coldSummary.key);

    const bitFlagPlanPath = writeKernelPlan("plan-bit.json", { ...basePlanObject, bitAddressMemory: false });
    const bitChanged = parseKernelSummary(runNode(buildKernel, ["--cache-dir", cacheDir, "--jobs", "4"], {
      env: { ZEROS_ZBIN_KERNEL_PLAN: bitFlagPlanPath },
    }).stdout);
    assert.equal(bitChanged.cache, "miss");
    assert.notEqual(bitChanged.key, coldSummary.key);

    const patchedDir = path.join(kernelWork, "patched-tool");
    fs.mkdirSync(patchedDir, { recursive: true });
    const patchedObrc = path.join(patchedDir, `obrc${exe}`);
    fs.copyFileSync(obrc, patchedObrc);
    fs.appendFileSync(patchedObrc, Buffer.from([0x00]));
    copyRuntimeDlls(path.dirname(obrc), patchedDir);
    const compilerChanged = parseKernelSummary(runKernel([], { ZEROS_ZBIN_OBRC: patchedObrc }).stdout);
    assert.equal(compilerChanged.cache, "miss");
    assert.equal(compilerChanged.hash, baselineHash, "patched compiler overlay keeps deterministic output");
    assert.notEqual(compilerChanged.key, coldSummary.key);
    assert.equal(parseKernelSummary(runKernel([]).stdout).cache, "hit", "default compiler hits original entry");

    /* Corruption self-heal through build-kernel. */
    corruptBlob(cacheDir, coldSummary.key, 0);
    const corruptRun = runKernel([]);
    const corruptSummary = parseKernelSummary(corruptRun.stdout);
    assert.equal(corruptSummary.corrupt, 1);
    assert.equal(corruptSummary.cache, "miss");
    assert.equal(corruptSummary.hits, 0);
    assert.equal(corruptSummary.misses, 1);
    assert.equal(corruptSummary.hash, baselineHash);
    assert.match(corruptRun.stderr, /recovered corrupt ZBIN cache entry/);
    assert.equal(parseKernelSummary(runKernel([]).stdout).cache, "hit");

    /* Truncated manifest self-heal. */
    fs.truncateSync(zbinCachePaths(cacheDir, coldSummary.key).manifest, 24);
    const manifestRun = runKernel([]);
    const manifestSummary = parseKernelSummary(manifestRun.stdout);
    assert.equal(manifestSummary.corrupt, 1);
    assert.equal(manifestSummary.cache, "miss");
    assert.equal(manifestSummary.hash, baselineHash);
    assert.equal(parseKernelSummary(runKernel([]).stdout).cache, "hit");

    /* Whole-target pruned cache still builds successfully. */
    const pruneCacheDir = path.join(kernelWork, "cache-prune");
    const pruneRun = runNode(buildKernel, [
      "--cache-dir", pruneCacheDir,
      "--cache-max-bytes", "1",
      "--jobs", "4",
    ], { env: { ZEROS_ZBIN_KERNEL_PLAN: planPath } });
    assert.equal(parseKernelSummary(pruneRun.stdout).hash, baselineHash);
    assert.equal((await listZbinCache(pruneCacheDir)).count, 0);

    /* Unified key: build-guest's ZBIN kernel target hits build-kernel's entry. */
    const crossDir = path.join(kernelWork, "cross");
    const crossCache = path.join(kernelWork, "cache-cross");
    const crossKernelPlanPath = writeKernelPlan("plan-cross-kernel.json", {
      ...basePlanObject,
      output: "cross/kernel/start",
    });
    const crossKernel = runNode(buildKernel, ["--cache-dir", crossCache, "--jobs", "4"], {
      env: { ZEROS_ZBIN_KERNEL_PLAN: crossKernelPlanPath },
    });
    const crossKernelSummary = parseKernelSummary(crossKernel.stdout);
    assert.equal(crossKernelSummary.cache, "miss");
    const guestCrossPlanPath = path.join(kernelWork, "plan-cross-guest.json");
    fs.writeFileSync(guestCrossPlanPath, `${JSON.stringify({
      targets: [{
        id: "kernel",
        sources: ["src/main.obr", "src/zcp3lib.obr"],
        includes: ["src"],
        linkFlags: ["-slot", "2"],
        output: "cross/guest/start",
      }],
    }, null, 2)}\n`, "utf8");
    const crossGuest = runNode(buildGuest, [
      "--zbin", "--incremental", "--jobs", "4", "--cache-dir", crossCache, "--verbose",
    ], { env: { ZEROS_ZBIN_GUEST_PLAN: guestCrossPlanPath } });
    const crossGuestSummary = parseGuestSummary(crossGuest.stdout);
    assert.equal(crossGuestSummary.hits, 1, "build-guest kernel target shares build-kernel cache key");
    assert.equal(crossGuestSummary.misses, 0);
    assert.equal(
      hashFile(path.join(crossDir, "guest/start")),
      hashFile(path.join(crossDir, "kernel/start")),
      "cross-tool cached kernel bytes equal",
    );
  }

  /* Legacy paths remain full/dry-run compatible. */
  const legacyGuest = runNode(buildGuest, ["--legacy", "--dry-run"]);
  assert.match(legacyGuest.stdout, /^mode=full jobs=\d+ targets=\d+/m);
  const legacyKernel = runNode(buildKernel, ["--legacy", "--dry-run"]);
  assert.match(legacyKernel.stdout, /^zlo: /m);
  assert.match(legacyKernel.stdout, /^link: /m);

  console.log(
    "zbin-support: key dimensions, cache self-heal/prune/verify, object/archive/link cache, " +
      "guest/kernel incremental fixtures, unified kernel key, legacy dry-run ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
  try {
    fs.rmdirSync(tempRoot);
  } catch {
    /* another concurrent test/tool still uses dev/tmp */
  }
  try {
    fs.rmdirSync(path.dirname(tempRoot));
  } catch {
    /* keep non-empty dev directory */
  }
}
