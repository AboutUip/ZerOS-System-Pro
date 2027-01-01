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
 * - production guest/interactive cold, warm and forced cache paths;
 * - product kernel key agreement and freestanding entry-object invalidation.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { hashFile, sha256 } from "./Build/Cache.mjs";
import { compilerTool, loadHardware, repo } from "./Build/CheckRuntime.mjs";
import { guestTargets, kernelTarget } from "./Build/Plan.mjs";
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

const obrc = compilerTool("obrc");
const obrld = compilerTool("obrld");
const obrar = compilerTool("obrar");
for (const [label, tool] of [["obrc", obrc], ["obrld", obrld], ["obrar", obrar]]) {
  assert.ok(fs.existsSync(tool), `${label} is missing at ${tool}; build ObrCompiler first`);
}
const require = createRequire(import.meta.url);
const zbinView = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const buildGuest = path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs");
const interactive = path.join(repo, "Toolchain/Build/Interactive.mjs");
const cacheCli = path.join(repo, "Toolchain/zbin-cache.mjs");
const work = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP || os.tmpdir(), "zbin-support-test-"));

const cleanEnv = { ...process.env };
for (const key of [
  "ZEROS_ZBIN_CACHE_DIR",
  "ZEROS_ZBIN_CACHE_MAX_BYTES",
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
    flags: ["--freestanding", "--heap-bytes", "33554432"],
    includes: ["include"],
    sources: ["src/main.obr"],
    options: { outputName: "app" },
  };
  const baseInput = buildZbinSourceTargetInput(baseInputArgs);
  assert.equal(baseInput.schema, ZBIN_CACHE_SCHEMA);
  assert.equal(baseInput.format.container, "ZBIN");
  assert.equal(baseInput.format.formatVersion, 1);
  assert.equal(baseInput.format.abi, "ZKABI2");
  assert.equal(baseInput.format.isa, "ZCP3");
  assert.equal(baseInput.format.endian, "little");
  assert.equal(baseInput.format.instructionBytes, 16);
  assert.equal(baseInput.format.registerCount, 64);
  assert.equal(baseInput.options.languageVersion, 2);
  assert.equal(baseInput.options.kind, "executable");
  assert.equal(baseInput.options.includes[0], "include");
  assert.equal(baseInput.options.heapBytes, "33554432");
  assert.equal(Object.hasOwn(baseInput.options, "bitAddressMemory"), false);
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
    ["heapBytesFlag", ["--freestanding", "--heap-bytes", "1048576"]],
    ["optimizationFlag", [...baseInputArgs.flags, "--no-zcp3-opt"]],
    ["debugFlag", [...baseInputArgs.flags, "-debug"]],
    ["freestandingFlag", baseInputArgs.flags.filter((flag) => flag !== "--freestanding")],
    ["flagOrder", ["--heap-bytes", "33554432", "--freestanding"]],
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
        flags: ["-c", "--freestanding"],
        includes: [objWork],
      });
      const lookup = await objCache.lookup(input);
      if (lookup.hit) return { bytes: lookup.artifacts[0].data, lookup, input };
      const tempDir = fs.mkdtempSync(path.join(work, "zbin-obj-"));
      try {
        const tempOut = path.join(tempDir, artifactName);
        runTool(obrc, ["-c", "--freestanding", source, "-I", objWork, "-o", tempOut], { cwd: objWork });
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
      flags: ["--sort", "name"],
      options: { order: "name" },
    });
    const archiveLookup = await archiveCache.lookup(archiveInput);
    assert.equal(archiveLookup.hit, false);
    const archiveTemp = fs.mkdtempSync(path.join(work, "zbin-ar-"));
    let archiveBytes;
    try {
      const archivePath = path.join(archiveTemp, "lib.zla");
      runTool(obrar, ["r", archivePath, libZlo, "--sort", "name"], { cwd: archiveTemp });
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
      flags: ["--sort", "name"],
      options: { order: "name" },
    });
    assert.notEqual(zbinCacheKey(changedArchiveInput), zbinCacheKey(archiveInput));

    const linkCacheDir = path.join(work, "link-cache");
    const linkCache = new ZbinBuildCache({ cacheDir: linkCacheDir });
    const archivePath = path.join(objOutDir, "lib.zla");
    fs.writeFileSync(archivePath, archiveBytes);
    const linkInputs = { objects: [{ name: "main.zlo", path: mainZlo }], archives: [archivePath] };
    const linkInput = buildZbinLinkCacheInput({
      repoRoot: objWork,
      targetId: "linked",
      compiler: obrcIdentity,
      linker: obrldIdentity,
      ...linkInputs,
      flags: ["--stack", "65536"],
      options: { kind: "executable", entrySymbol: "main", stack: "65536" },
    });
    const linkLookup = await linkCache.lookup(linkInput);
    assert.equal(linkLookup.hit, false);
    const linkTemp = fs.mkdtempSync(path.join(work, "zbin-ld-"));
    let linkedBytes;
    try {
      const linkedPath = path.join(linkTemp, "linked.zbin");
      const linkArgs = [mainZlo, archivePath, "--stack", "65536", "-o", linkedPath];
      runTool(obrld, linkArgs, { cwd: linkTemp });
      const artifacts = collectZbinOutputArtifacts(linkedPath, "linked.zbin");
      linkedBytes = artifacts[0].data;
      assert.equal(zbinView.parseZbin(linkedBytes).kindName, "executable");
      await linkCache.store(linkInput, artifacts);
      const hitLink = await linkCache.lookup(linkInput);
      assert.equal(hitLink.hit, true);
      assert.deepEqual(hitLink.artifacts[0].data, linkedBytes);
      runTool(obrld, linkArgs, { cwd: linkTemp });
      assert.deepEqual(fs.readFileSync(linkedPath), linkedBytes);
      const { Runtime } = await loadHardware();
      const image = new Runtime.Hardware.Cpu.ZbinRuntime().loadExecutable(linkedBytes);
      assert.equal(image.core.runSlice(10000).kind, "halt");
      assert.equal(image.core.getRegister(0), 0n);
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
        ...linkInputs,
        flags: ["--stack", "65536"],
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

  const coldRoot = path.join(work, "cold-root");
  const warmRoot = path.join(work, "warm-root");
  const guestCache = path.join(work, "product-cache");
  const target = "lib/obr.keymap";
  const commonArgs = ["--serial", "--incremental", "--debug", target];
  const env = { OBRC: obrc, ZEROS_ZBIN_CACHE_DIR: guestCache, ZEROS_GUEST_ROOT: coldRoot };
  const cold = runNode(buildGuest, commonArgs, { env });
  assert.match(cold.stdout, /hits=0 misses=1 corrupt=0/);
  const warm = runNode(interactive, ["--root", warmRoot, "--verify", ...commonArgs], { env });
  assert.match(warm.stdout, /hits=1 misses=0 corrupt=0/);
  const module = path.join("lib", "obr.keymap.zdll");
  const sidecars = ["", ".debug", ".obrmeta"];
  const snapshot = (root) => sidecars.map((suffix) => hashFile(path.join(root, module + suffix)));
  assert.deepEqual(snapshot(warmRoot), snapshot(coldRoot));
  const forced = runNode(buildGuest, ["--force", ...commonArgs], { env });
  assert.match(forced.stdout, /hits=0 misses=1 corrupt=0/);
  assert.deepEqual(snapshot(warmRoot), snapshot(coldRoot));
  const coldKernel = kernelTarget(repo, { root: coldRoot });
  const warmKernel = guestTargets(repo, { root: warmRoot }).find(({ id }) => id === coldKernel.id);
  const compiler = zbinToolIdentity(obrc, { tool: "obrc" });
  const kernelKeyParts = (kernel) => ({ id: kernel.id, kind: kernel.kind, flags: [...kernel.modeFlags, ...kernel.flags],
    sources: kernel.sources, includes: kernel.includes, outputName: path.basename(kernel.output) });
  assert.deepEqual(kernelKeyParts(warmKernel), kernelKeyParts(coldKernel), "whole guest and kernel use the same key inputs");
  const flags = coldKernel.modeFlags.filter((flag) => flag !== "--freestanding");
  const entry = { repoRoot: repo, compiler, source: coldKernel.sources[0], includes: coldKernel.includes };
  const entryKey = (modeFlags) => zbinCacheKey(buildZbinObjectCacheInput({ ...entry, flags: ["-c", ...modeFlags] }));
  assert.notEqual(entryKey(coldKernel.modeFlags), entryKey(flags));
  console.log("zbin-support: key dimensions, cache self-heal/prune/verify, real object/archive/link and production guest cache");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
