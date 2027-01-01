/**
 * C1 ZBIN/ZCP3 content-addressed cache regression.
 *
 * Covers:
 * - key material: source/header/library hashes, compiler identity, target/flags,
 *   ABI/ISA/format version, object hashes and archive member hashes
 * - no stale hit when any of those changes through Toolchain/zbin-build.mjs
 * - corrupt manifest/blob detection and self-healing rebuild
 * - deterministic full vs incremental output and resultSha256
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sha256 } from "./Build/Cache.mjs";
import { compilerTool } from "./Build/CheckRuntime.mjs";
import {
  ZBIN_FORMAT_IDENTITY,
  commitZbinCache,
  normalizeZbinCacheInput,
  readZbinCache,
  stableStringify,
  zbinCacheKey,
} from "./Build/ZbinCache.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const driver = path.join(here, "zbin-build.mjs");
const tool = compilerTool("zbin-tool");
assert.ok(fs.existsSync(tool), `zbin-tool is missing at ${tool}; build ObrCompiler first`);
assert.ok(fs.existsSync(driver), `zbin-build driver missing at ${driver}`);

const require = (await import("node:module")).createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const debugCodec = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/debugSidecar.js"));

const work = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP || os.tmpdir(), "zbin-cache-test-"));
const projectDir = path.join(work, "project");
const cacheDir = path.join(work, "cache");
fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
fs.mkdirSync(path.join(projectDir, "include"), { recursive: true });
fs.mkdirSync(path.join(projectDir, "lib"), { recursive: true });

const baseline = {
  "src/util.zasm": ".kind object\n.local util_local code 0 16\n.export util code 0 16\nhalt\n",
  "src/util.sites.tsv": "10\tutil.obr\tutil\n",
  "src/main.zasm": [
    ".kind object",
    ".export main code 0 32",
    ".import util -",
    ".reloc code 8 1 address 0",
    "const r1,0,0,0,0,7",
    "halt",
    "",
  ].join("\n"),
  "src/main.sites.tsv": "20\tmain.obr\tmain\n21\tmain.obr\tmain\n",
  "include/api.mr": "// api header v1\nexport long apiValue;\n",
  "lib/runtime.lib": "runtime library v1\n",
};

function restoreBaseline() {
  for (const [relative, text] of Object.entries(baseline)) {
    const absolute = path.join(projectDir, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, text, "utf8");
  }
  writeProject(baselineProject);
}

const baselineProject = {
  identity: { abi: "ZKABI2", isa: "ZCP3", formatVersion: 1 },
  targets: [
    {
      id: "util",
      kind: "object",
      source: "src/util.zasm",
      sites: "src/util.sites.tsv",
      debug: true,
      basePc: "0x1000",
      flags: ["-g"],
    },
    {
      id: "main",
      kind: "object",
      source: "src/main.zasm",
      sites: "src/main.sites.tsv",
      headers: ["include/api.mr"],
      libraries: ["lib/runtime.lib"],
      flags: ["-O2"],
    },
    {
      id: "libutil",
      kind: "archive",
      members: ["util"],
      order: "name",
      flags: ["ar"],
    },
    {
      id: "app",
      kind: "link",
      linkKind: "executable",
      objects: ["main"],
      archives: ["libutil"],
      entrySymbol: "main",
      stack: 65536,
      headers: ["include/api.mr"],
      libraries: ["lib/runtime.lib"],
      flags: ["link"],
    },
  ],
};

function writeProject(project) {
  fs.writeFileSync(path.join(projectDir, "project.json"), `${JSON.stringify(project, null, 2)}\n`, "utf8");
}

function cloneProject(project) {
  return JSON.parse(JSON.stringify(project));
}

function runDriver(args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [driver, "--compiler", tool, ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  if (expectedStatus !== null) {
    assert.equal(
      result.status,
      expectedStatus,
      `zbin-build ${args.join(" ")} failed (status ${result.status}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  let summary = null;
  const lines = (result.stdout || "").trim().split(/\r?\n/).filter(Boolean);
  if (lines.length > 0) summary = JSON.parse(lines[lines.length - 1]);
  return { ...result, summary };
}

function build(outName, extra = ["--incremental"], cache = cacheDir) {
  const outDir = path.join(work, outName);
  const result = runDriver([
    "--project", path.join(projectDir, "project.json"),
    "--out", outDir,
    "--cache-dir", cache,
    ...extra,
  ]);
  assert.ok(result.summary, `driver did not emit a summary: ${result.stdout}`);
  return { outDir, summary: result.summary, manifest: readManifest(outDir) };
}

function readManifest(outDir) {
  return JSON.parse(fs.readFileSync(path.join(outDir, "zbin-build.json"), "utf8"));
}

function readOutputs(outDir) {
  const files = {};
  for (const relative of [
    "util.zlo",
    "util.zlo.debug",
    "main.zlo",
    "libutil.zla",
    "app.zbin",
  ]) {
    const absolute = path.join(outDir, relative);
    assert.ok(fs.existsSync(absolute), `missing output ${relative} in ${outDir}`);
    files[relative] = sha256(fs.readFileSync(absolute));
  }
  return files;
}

function entryByKey(cache, key) {
  const shardDir = path.join(cache, "entries", key.slice(0, 2));
  const manifestPath = path.join(shardDir, `${key}.json`);
  assert.ok(fs.existsSync(manifestPath), `cache manifest missing for ${key}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  return { manifestPath, manifest, shardDir };
}

try {
  /* ---------------------------------------------------------------------- */
  /* 1. Direct cache key material: every semantic dimension invalidates.     */
  /* ---------------------------------------------------------------------- */
  const digestA = sha256("source-a");
  const digestB = sha256("source-b");
  const digestC = sha256("header-a");
  const digestD = sha256("header-b");
  const digestE = sha256("library-a");
  const digestF = sha256("library-b");
  const digestG = sha256("object-a");
  const digestH = sha256("object-b");
  const digestI = sha256("archive-a");
  const digestJ = sha256("archive-b");

  const baseInput = {
    action: "zbin:link",
    target: "app",
    format: { ...ZBIN_FORMAT_IDENTITY },
    compiler: { tool: "zbin-tool", identity: digestA, tag: "v1" },
    flags: ["-O2", "--debug"],
    options: { kind: "executable", entrySymbol: "main", stack: "65536" },
    sources: [{ path: "src/main.zasm", sha256: digestA }],
    headers: [{ path: "include/api.mr", sha256: digestC }],
    libraries: [{ path: "lib/runtime.lib", sha256: digestE }],
    objects: [{ path: "main.zlo", sha256: digestG }],
    archives: [{ name: "libutil.zla", sha256: digestI, members: [{ name: "util.zlo", sha256: digestJ }] }],
  };
  const baseKey = zbinCacheKey(baseInput);
  assert.match(baseKey, /^[0-9a-f]{64}$/);
  assert.equal(baseKey, zbinCacheKey(JSON.parse(JSON.stringify(baseInput))), "key is deterministic");
  assert.equal(
    baseKey,
    zbinCacheKey({
      archives: baseInput.archives,
      objects: baseInput.objects,
      libraries: baseInput.libraries,
      headers: baseInput.headers,
      sources: baseInput.sources,
      options: { stack: "65536", entrySymbol: "main", kind: "executable" },
      flags: baseInput.flags,
      compiler: { tag: "v1", identity: digestA, tool: "zbin-tool" },
      format: {
        registerCount: 64,
        instructionBytes: 16,
        endian: "little",
        isa: "ZCP3",
        abi: "ZKABI2",
        formatVersion: 1,
        container: "ZBIN",
      },
      target: "app",
      action: "zbin:link",
    }),
    "key canonicalizes object key order",
  );

  const variants = {
    retiredIdentity: { ...baseInput, format: { ...baseInput.format, abi: "ZCP3-1", isa: "ZCP3-1" } },
    action: { ...baseInput, action: "zbin:build" },
    target: { ...baseInput, target: "app2" },
    flags: { ...baseInput, flags: ["-O3", "--debug"] },
    flagOrder: { ...baseInput, flags: ["--debug", "-O2"] },
    options: { ...baseInput, options: { ...baseInput.options, stack: "131072" } },
    formatVersion: { ...baseInput, format: { ...baseInput.format, formatVersion: 2 } },
    abi: { ...baseInput, format: { ...baseInput.format, abi: "ZCP3-2" } },
    isa: { ...baseInput, format: { ...baseInput.format, isa: "ZCP3-2" } },
    compilerIdentity: { ...baseInput, compiler: { ...baseInput.compiler, identity: digestB } },
    compilerTag: { ...baseInput, compiler: { ...baseInput.compiler, tag: "v2" } },
    sourceHash: { ...baseInput, sources: [{ path: "src/main.zasm", sha256: digestB }] },
    sourcePath: { ...baseInput, sources: [{ path: "src/other.zasm", sha256: digestA }] },
    headerHash: { ...baseInput, headers: [{ path: "include/api.mr", sha256: digestD }] },
    headerPath: { ...baseInput, headers: [{ path: "include/other.mr", sha256: digestC }] },
    libraryHash: { ...baseInput, libraries: [{ path: "lib/runtime.lib", sha256: digestF }] },
    objectHash: { ...baseInput, objects: [{ path: "main.zlo", sha256: digestH }] },
    archiveHash: { ...baseInput, archives: [{ ...baseInput.archives[0], sha256: digestJ }] },
    archiveMemberHash: {
      ...baseInput,
      archives: [
        {
          ...baseInput.archives[0],
          members: [{ name: "util.zlo", sha256: digestB }],
        },
      ],
    },
    archiveMemberName: {
      ...baseInput,
      archives: [
        {
          ...baseInput.archives[0],
          members: [{ name: "other.zlo", sha256: digestJ }],
        },
      ],
    },
  };
  for (const [name, variant] of Object.entries(variants)) {
    assert.notEqual(zbinCacheKey(variant), baseKey, `${name} must change the cache key`);
  }
  assert.equal(zbinCacheKey({ ...baseInput, headers: [baseInput.headers[0], baseInput.headers[0]] }).length, 64);
  assert.throws(() => normalizeZbinCacheInput({ ...baseInput, compiler: { tool: "zbin-tool" } }), /compiler identity/);
  assert.throws(
    () => normalizeZbinCacheInput({ ...baseInput, sources: [{ path: "x", sha256: "bad" }] }),
    /SHA-256/,
  );

  /* ---------------------------------------------------------------------- */
  /* 2. Direct cache storage: corruption, truncation, validator, cleanup.    */
  /* ---------------------------------------------------------------------- */
  {
    const dir = path.join(work, "unit-cache");
    const artifacts = [
      { name: "a.zlo", data: Buffer.from("first-artifact\n", "utf8") },
      { name: "a.zlo.debug", data: Buffer.from("obr-zbin-debug 1\n{}\n", "utf8") },
    ];
    const committed = await commitZbinCache(dir, baseKey, baseInput, artifacts);
    assert.equal(committed.manifest.key, baseKey);
    assert.equal(committed.manifest.artifacts.length, 2);
    const hit = await readZbinCache(dir, baseKey, { expectedInput: baseInput });
    assert.equal(hit.hit, true);
    assert.equal(hit.artifacts.find((artifact) => artifact.name === "a.zlo").data.toString("utf8"), "first-artifact\n");

    const wrongInput = { ...baseInput, target: "other" };
    const mismatch = await readZbinCache(dir, baseKey, { expectedInput: wrongInput });
    assert.equal(mismatch.hit, false);
    assert.equal(mismatch.status, "corrupt");
    assert.match(mismatch.reason, /expected input|requested build identity/);
    assert.equal(fs.existsSync(path.join(dir, "entries", baseKey.slice(0, 2), `${baseKey}.json`)), false);

    await commitZbinCache(dir, baseKey, baseInput, artifacts);
    const validatorFail = await readZbinCache(dir, baseKey, {
      validateArtifact() {
        throw new Error("synthetic validator failure");
      },
    });
    assert.equal(validatorFail.hit, false);
    assert.equal(validatorFail.status, "corrupt");
    assert.match(validatorFail.reason, /synthetic validator failure/);

    await commitZbinCache(dir, baseKey, baseInput, artifacts);
    const manifestPath = path.join(dir, "entries", baseKey.slice(0, 2), `${baseKey}.json`);
    fs.writeFileSync(manifestPath, fs.readFileSync(manifestPath, "utf8").slice(0, 40), "utf8");
    const truncated = await readZbinCache(dir, baseKey, { expectedInput: baseInput });
    assert.equal(truncated.hit, false);
    assert.equal(truncated.status, "corrupt");
    assert.match(truncated.reason, /manifest JSON/);

    await commitZbinCache(dir, baseKey, baseInput, artifacts);
    const blobPath = path.join(dir, "entries", baseKey.slice(0, 2), `${baseKey}.0.bin`);
    const tampered = Buffer.from(fs.readFileSync(blobPath));
    tampered[0] ^= 0xff;
    fs.writeFileSync(blobPath, tampered);
    const corruptBlob = await readZbinCache(dir, baseKey, { expectedInput: baseInput });
    assert.equal(corruptBlob.hit, false);
    assert.equal(corruptBlob.status, "corrupt");
    assert.match(corruptBlob.reason, /sha256 mismatch|size mismatch/);
    assert.equal(fs.existsSync(blobPath), false, "corrupt blob is removed for self-healing");

    await commitZbinCache(dir, baseKey, baseInput, artifacts);
    const healed = await readZbinCache(dir, baseKey, { expectedInput: baseInput });
    assert.equal(healed.hit, true, "entry can be recommitted after corruption cleanup");

    const missing = await readZbinCache(dir, sha256("never-committed"), { expectedInput: baseInput });
    assert.equal(missing.hit, false);
    assert.equal(missing.status, "miss");
    assert.equal(stableStringify({ b: 1, a: [2, 3] }), '{"a":[2,3],"b":1}');
  }

  /* ---------------------------------------------------------------------- */
  /* 3. Real tool driver: full vs incremental determinism and warm hits.     */
  /* ---------------------------------------------------------------------- */
  restoreBaseline();
  const fullRun = build("out-full", ["--full"]);
  assert.equal(fullRun.summary.targets, 4);
  assert.equal(fullRun.summary.misses, 4);
  assert.equal(fullRun.summary.hits, 0);
  assert.equal(fullRun.summary.corrupt, 0);
  assert.equal(fullRun.summary.written, 4);
  const fullOutputs = readOutputs(fullRun.outDir);
  assert.equal(fullRun.manifest.targets.length, 4);
  assert.deepEqual(fullRun.manifest.targets.map((target) => target.id), ["util", "main", "libutil", "app"]);

  const utilImage = zbinView.parseZbin(fs.readFileSync(path.join(fullRun.outDir, "util.zlo")));
  assert.equal(utilImage.kindName, "object");
  const utilSidecar = debugCodec.parseZbinDebug(fs.readFileSync(path.join(fullRun.outDir, "util.zlo.debug")));
  assert.equal(utilSidecar.format, "zbin");
  assert.equal(utilSidecar.codeHash, zbinView.zbinCodeHash(utilImage.code.data));
  assert.equal(utilSidecar.entries[0].file, "util.obr");
  assert.equal(utilSidecar.entries[0].line, 10);
  const appImage = zbinView.parseZbin(fs.readFileSync(path.join(fullRun.outDir, "app.zbin")));
  assert.equal(appImage.kindName, "executable");
  assert.equal(fs.readFileSync(path.join(fullRun.outDir, "libutil.zla"))[2], 0x49); // "ZBI"

  const warmRun = build("out-warm", ["--incremental"]);
  assert.equal(warmRun.summary.hits, 4);
  assert.equal(warmRun.summary.misses, 0);
  assert.equal(warmRun.summary.corrupt, 0);
  assert.equal(warmRun.summary.resultSha256, fullRun.summary.resultSha256, "warm incremental equals full result hash");
  assert.deepEqual(readOutputs(warmRun.outDir), fullOutputs, "warm incremental bytes equal full bytes");
  assert.equal(
    fs.readFileSync(path.join(warmRun.outDir, "zbin-build.json"), "utf8"),
    fs.readFileSync(path.join(fullRun.outDir, "zbin-build.json"), "utf8"),
    "full and incremental manifests are byte-identical",
  );

  const verifiedRun = build("out-verified", ["--incremental", "--verify"]);
  assert.equal(verifiedRun.summary.hits, 4);
  assert.equal(verifiedRun.summary.verified, 4);
  assert.equal(verifiedRun.summary.resultSha256, fullRun.summary.resultSha256);

  const coldCache = path.join(work, "cache-cold");
  const coldIncremental = build("out-cold", ["--incremental"], coldCache);
  assert.equal(coldIncremental.summary.hits, 0);
  assert.equal(coldIncremental.summary.misses, 4);
  assert.equal(coldIncremental.summary.resultSha256, fullRun.summary.resultSha256);
  assert.deepEqual(readOutputs(coldIncremental.outDir), fullOutputs);
  const coldWarm = build("out-cold-warm", ["--incremental"], coldCache);
  assert.equal(coldWarm.summary.hits, 4);
  assert.equal(coldWarm.summary.resultSha256, fullRun.summary.resultSha256);

  /* Full mode ignores existing cache reads and still produces identical bytes. */
  const fullAgain = build("out-full-again", ["--full"]);
  assert.equal(fullAgain.summary.hits, 0);
  assert.equal(fullAgain.summary.misses, 4);
  assert.equal(fullAgain.summary.resultSha256, fullRun.summary.resultSha256);
  assert.deepEqual(readOutputs(fullAgain.outDir), fullOutputs);

  /* ---------------------------------------------------------------------- */
  /* 4. Invalidation matrix through the real driver.                        */
  /* ---------------------------------------------------------------------- */
  /* Target flags change: only that target rebuilds, outputs stay identical. */
  {
    const project = cloneProject(baselineProject);
    project.targets.find((target) => target.id === "main").flags = ["-O3"];
    writeProject(project);
    const run = build("out-flags");
    assert.equal(run.summary.misses, 1, "flags change invalidates main object");
    assert.equal(run.summary.hits, 3);
    assert.equal(run.summary.resultSha256, fullRun.summary.resultSha256);
    assert.deepEqual(readOutputs(run.outDir), fullOutputs);
    restoreBaseline();
    const restored = build("out-flags-restored");
    assert.equal(restored.summary.hits, 4, "restored flag identity hits the original entry");
  }

  /* Header change invalidates every target that declares the header. */
  {
    fs.writeFileSync(path.join(projectDir, "include/api.mr"), "// api header v2\nexport long apiValue;\n", "utf8");
    const run = build("out-header");
    assert.equal(run.summary.misses, 2, "header change invalidates main and app");
    assert.equal(run.summary.hits, 2);
    assert.equal(run.summary.resultSha256, fullRun.summary.resultSha256);
    restoreBaseline();
  }

  /* Library change invalidates every target that declares the library. */
  {
    fs.writeFileSync(path.join(projectDir, "lib/runtime.lib"), "runtime library v2\n", "utf8");
    const run = build("out-library");
    assert.equal(run.summary.misses, 2, "library change invalidates main and app");
    assert.equal(run.summary.hits, 2);
    assert.equal(run.summary.resultSha256, fullRun.summary.resultSha256);
    restoreBaseline();
  }

  /* Source change changes object bytes, member hash, archive bytes and link. */
  {
    const changed = baseline["src/main.zasm"].replace("const r1,0,0,0,0,7", "const r1,0,0,0,0,9");
    fs.writeFileSync(path.join(projectDir, "src/main.zasm"), changed, "utf8");
    const run = build("out-source");
    assert.equal(run.summary.misses, 2, "source change invalidates main and linked app");
    assert.equal(run.summary.hits, 2);
    assert.notEqual(run.summary.resultSha256, fullRun.summary.resultSha256, "changed source changes output result hash");
    const changedApp = fs.readFileSync(path.join(run.outDir, "app.zbin"));
    assert.notEqual(sha256(changedApp), fullOutputs["app.zbin"]);
    restoreBaseline();
    const restored = build("out-source-restored");
    assert.equal(restored.summary.resultSha256, fullRun.summary.resultSha256);
    assert.deepEqual(readOutputs(restored.outDir), fullOutputs);
  }

  /* Archive member hash change invalidates archive and its link consumer. */
  {
    const changed = baseline["src/util.zasm"].replace("halt", "nop");
    fs.writeFileSync(path.join(projectDir, "src/util.zasm"), changed, "utf8");
    const run = build("out-member");
    assert.equal(run.summary.misses, 3, "member change invalidates util, libutil archive and app link");
    assert.equal(run.summary.hits, 1, "main object is independent of util source");
    assert.notEqual(run.summary.resultSha256, fullRun.summary.resultSha256);
    restoreBaseline();
    const restored = build("out-member-restored");
    assert.equal(restored.summary.resultSha256, fullRun.summary.resultSha256);
    assert.deepEqual(readOutputs(restored.outDir), fullOutputs);
  }

  /* Archive order option change invalidates archive key (output unchanged for one member). */
  {
    const project = cloneProject(baselineProject);
    project.targets.find((target) => target.id === "libutil").order = "input";
    writeProject(project);
    const run = build("out-order");
    assert.equal(run.summary.misses, 1, "archive option change invalidates libutil");
    assert.equal(run.summary.hits, 3, "identical archive bytes keep link cache hit");
    assert.equal(run.summary.resultSha256, fullRun.summary.resultSha256);
    restoreBaseline();
  }

  /* ABI / ISA / format version each invalidate all targets without changing bytes. */
  for (const [flag, value] of [["--abi", "ZCP3-2"], ["--isa", "ZCP3-2"], ["--format-version", "2"]]) {
    const run = build(`out-${flag.slice(2)}-${value.replace(/[^A-Za-z0-9]/g, "")}`, ["--incremental", flag, value]);
    assert.equal(run.summary.hits, 0, `${flag} change must not hit old cache entries`);
    assert.equal(run.summary.misses, 4, `${flag} change must rebuild all targets`);
    assert.equal(run.summary.resultSha256, fullRun.summary.resultSha256, `${flag} does not change output bytes`);
    assert.deepEqual(readOutputs(run.outDir), fullOutputs);
  }
  {
    const baselineAgain = build("out-identity-restored");
    assert.equal(baselineAgain.summary.hits, 4);
  }

  /* Compiler binary identity change invalidates cache even with same sources. */
  {
    const patchedTool = path.join(work, process.platform === "win32" ? "zbin-tool-patched.exe" : "zbin-tool-patched");
    fs.copyFileSync(tool, patchedTool);
    if (process.platform === "win32") {
      /* Keep the relocated MinGW tool's runtime closure beside it, not unrelated DLLs from PATH. */
      for (const dependency of ["libgcc_s_seh-1.dll", "libstdc++-6.dll", "libwinpthread-1.dll"]) {
        const bundled = path.join(path.dirname(tool), dependency);
        if (fs.existsSync(bundled)) fs.copyFileSync(bundled, path.join(work, dependency));
      }
    }
    fs.appendFileSync(patchedTool, Buffer.from([0x00]));
    const run = build("out-compiler", ["--incremental", "--compiler", patchedTool]);
    assert.equal(run.summary.hits, 0, "compiler binary identity change must miss");
    assert.equal(run.summary.misses, 4);
    assert.equal(run.summary.resultSha256, fullRun.summary.resultSha256, "compiler overlay does not change output");
    assert.deepEqual(readOutputs(run.outDir), fullOutputs);
    const baselineAgain = build("out-compiler-restored");
    assert.equal(baselineAgain.summary.hits, 4);
  }

  /* ---------------------------------------------------------------------- */
  /* 5. Corruption detection through the driver and self-healing rebuild.    */
  /* ---------------------------------------------------------------------- */
  {
    const utilKey = fullRun.manifest.targets.find((target) => target.id === "util").cacheKey;
    const mainKey = fullRun.manifest.targets.find((target) => target.id === "main").cacheKey;
    const utilEntry = entryByKey(cacheDir, utilKey);
    const utilBlobIndex = utilEntry.manifest.artifacts.findIndex((artifact) => artifact.name === "util.zlo");
    assert.ok(utilBlobIndex >= 0);
    const utilBlob = path.join(utilEntry.shardDir, `${utilKey}.${utilBlobIndex}.bin`);
    const utilBytes = fs.readFileSync(utilBlob);
    utilBytes[utilBytes.length - 1] ^= 0xff;
    fs.writeFileSync(utilBlob, utilBytes);

    const mainEntry = entryByKey(cacheDir, mainKey);
    const mainManifest = fs.readFileSync(mainEntry.manifestPath, "utf8");
    fs.writeFileSync(mainEntry.manifestPath, mainManifest.slice(0, 48), "utf8");

    const run = build("out-corrupt");
    assert.equal(run.summary.corrupt, 2, "driver detects both corrupt blob and truncated manifest");
    assert.equal(run.summary.misses, 2, "corrupt util and main are rebuilt");
    assert.equal(run.summary.hits, 2, "intact libutil and app entries still hit");
    assert.equal(run.summary.resultSha256, fullRun.summary.resultSha256, "self-healed output matches baseline");
    assert.deepEqual(readOutputs(run.outDir), fullOutputs);

    const healed = build("out-healed");
    assert.equal(healed.summary.corrupt, 0);
    assert.equal(healed.summary.misses, 0);
    assert.equal(healed.summary.hits, 4);
    assert.equal(healed.summary.resultSha256, fullRun.summary.resultSha256);
  }

  /* ---------------------------------------------------------------------- */
  /* 6. Full (no cache) vs incremental from empty cache: byte determinism.   */
  /* ---------------------------------------------------------------------- */
  {
    const fullNoCache = build("out-final-full", ["--full", "--no-cache"], path.join(work, "cache-unused"));
    const freshCache = path.join(work, "cache-final");
    const incFresh = build("out-final-inc", ["--incremental"], freshCache);
    assert.equal(fullNoCache.summary.cacheEnabled, false);
    assert.equal(fullNoCache.summary.resultSha256, incFresh.summary.resultSha256);
    assert.deepEqual(readOutputs(fullNoCache.outDir), readOutputs(incFresh.outDir));
    assert.equal(
      fs.readFileSync(path.join(fullNoCache.outDir, "zbin-build.json"), "utf8"),
      fs.readFileSync(path.join(incFresh.outDir, "zbin-build.json"), "utf8"),
      "full no-cache and cold incremental manifests are byte-identical",
    );
    const warmAgain = build("out-final-warm", ["--incremental"], freshCache);
    assert.equal(warmAgain.summary.hits, 4);
    assert.equal(warmAgain.summary.resultSha256, fullNoCache.summary.resultSha256);
  }

  console.log(
    "zbin-cache: key invalidation (source/compiler/flags/ABI/ISA/format/header/library/archive member), " +
      "corrupt blob+manifest self-heal, deterministic full vs incremental ok",
  );
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
