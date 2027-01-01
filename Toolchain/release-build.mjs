/**
 * H1 reproducible release build.
 *
 * Two independent isolated workspaces are created without Root, caches,
 * firmware, Dist or VSIX products. Each workspace rebuilds the language
 * service VSIX, firmware + page bundle (Vite), the full guest root volume
 * from an empty content cache, the SDK and the deterministic Windows package.
 * Both stages/zips are compared recursively, then the final package is drilled
 * through cold install, upgrade, rollback, recovery and offline volume restore.
 *
 * Usage:
 *   node Toolchain/release-build.mjs [--version 1.0.0] [--jobs auto]
 *     [--output dev/Release] [--evidence .cache/release-evidence]
 *     [--work <dir>] [--keep-work] [--skip-drill | --verify-only | --prepare-only] [--compiler-dir <dir>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyReleaseSources } from "./release-integrity.mjs";
import { resolveJobs } from "./Build/Pool.mjs";
import { isCliMain } from "./Build/CliMain.mjs";
import { sdkCompilerFiles } from "./build-sdk.mjs";
import { runReleaseDrill } from "./release-drill.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepo = path.resolve(here, "..");
const asciiPath = /^[\x20-\x7e]+$/;
const usage = "Usage: release-build.mjs [--version VERSION] [--jobs N|auto] [--repo DIR] [--work DIR] [--output DIR] [--evidence DIR] [--compiler-dir DIR] [--keep-work] [--skip-drill | --verify-only | --prepare-only]";

function resolveWorkDirectory(work) {
  if (!asciiPath.test(work)) throw new Error("work directory must have an ASCII path for the Windows compiler");
  // Resolve the existing prefix even when the final directory has not been created yet.
  let ancestor = work;
  for (;;) {
    let real;
    try {
      real = fs.realpathSync.native(ancestor);
    } catch (error) {
      const parent = path.dirname(ancestor);
      if (error.code !== "ENOENT" || ancestor === parent || fs.lstatSync(ancestor, { throwIfNoEntry: false })) throw error;
      ancestor = parent;
      continue;
    }
    const resolved = path.resolve(real, path.relative(ancestor, work));
    if (!asciiPath.test(resolved)) {
      throw new Error(`work directory resolves to a non-ASCII path for the Windows compiler: ${work} -> ${resolved}`);
    }
    return resolved;
  }
}

function parseArgs(argv) {
  const options = {
    version: "1.0.0",
    jobs: "auto",
    output: null,
    evidence: null,
    work: null,
    keepWork: false,
    skipDrill: false,
    verifyOnly: false,
    prepareOnly: false,
    compilerDir: null,
    repo: defaultRepo,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--keep-work") options.keepWork = true;
    else if (arg === "--skip-drill") options.skipDrill = true;
    else if (arg === "--verify-only") options.verifyOnly = true;
    else if (arg === "--prepare-only") options.prepareOnly = true;
    else if (["--version", "--jobs", "--output", "--evidence", "--work", "--repo", "--compiler-dir"].includes(arg)) {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      if (arg === "--version") options.version = value;
      else if (arg === "--jobs") options.jobs = value;
      else if (arg === "--output") options.output = path.resolve(value);
      else if (arg === "--evidence") options.evidence = path.resolve(value);
      else if (arg === "--work") options.work = path.resolve(value);
      else if (arg === "--repo") options.repo = path.resolve(value);
      else if (arg === "--compiler-dir") options.compilerDir = path.resolve(value);
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(options.version)) throw new Error(`invalid version ${options.version}`);
  if (options.prepareOnly && options.verifyOnly) throw new Error("choose --prepare-only or --verify-only");
  const repo = path.resolve(options.repo);
  options.output ??= path.join(repo, "dev", "Release");
  options.evidence ??= path.join(repo, ".cache", "release-evidence");
  options.work ??= path.join(repo, ".cache", "release-work");
  options.work = resolveWorkDirectory(options.work);
  options.jobs = resolveJobs(options.jobs);
  return { ...options, repo };
}

function sha256Bytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sha256File(file) {
  return sha256Bytes(fs.readFileSync(file));
}

function treeDigest(root) {
  const hash = crypto.createHash("sha256");
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  visit(root);
  const relatives = files.map((full) => path.relative(root, full).split(path.sep).join("/")).sort((left, right) => left.localeCompare(right, "en"));
  for (const relative of relatives) {
    hash.update(`${sha256File(path.join(root, ...relative.split("/")))}  ${relative}\n`);
  }
  return { treeSha256: hash.digest("hex"), files: relatives.length };
}

function copySourceWorkspace(repo, target) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  copyReleaseSources(repo, target);
  /* Inputs must be clean: no generated directories or cache exist in the workspace. */
  for (const absent of [
    "ZerOS-PRO/Hardware/Nas/Root",
    "ZerOS-PRO/Hardware/Nic/Server/target",
    "Toolchain/Dist",
    "Toolchain/Zap",
    "Compiler/ObrCompiler/obrc.exe",
  ]) {
    if (fs.existsSync(path.join(target, ...absent.split("/")))) {
      throw new Error(`isolated workspace unexpectedly contains ${absent}`);
    }
  }
  if (fs.existsSync(path.join(target, ".cache"))) throw new Error("isolated workspace contains .cache");
}

function runStep(name, file, args, cwd, logDirectory, env = process.env) {
  const started = Date.now();
  const result = spawnSync(file, args, { cwd, env, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  fs.mkdirSync(logDirectory, { recursive: true });
  const logFile = path.join(logDirectory, `${name}.log`);
  fs.writeFileSync(logFile, `$ ${file} ${args.join(" ")}\n${output}`);
  if (result.error) throw new Error(`${name}: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${name} failed (exit ${String(result.status)}); see ${logFile}\n${output.slice(-4000)}`);
  }
  return { ms: Date.now() - started, output, logFile };
}

export async function cleanupReleaseWork(work, esbuildInstances, keep) {
  await Promise.all(Array.from(esbuildInstances, instance => instance.stop()));
  // stop() requests worker termination; Windows can still hold the executable briefly.
  if (!keep) await fs.promises.rm(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}

async function buildOnce(options, label, esbuildInstances) {
  const base = path.join(options.work, label);
  const workspace = path.join(base, "repo");
  const cache = path.join(base, "cache");
  const guestRoot = path.join(base, "guest-root");
  const out = path.join(base, "out");
  const logs = path.join(evidenceLogs(options), label);
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(base, { recursive: true });
  fs.cpSync(options.frozen, workspace, { recursive: true });
  // Match image-contract-host's resolution, not the release driver's own esbuild.
  const requireInput = createRequire(path.join(workspace, "Toolchain", "image-contract-host.mjs"));
  esbuildInstances.add(requireInput("esbuild"));
  const importInput = relative => import(pathToFileURL(path.join(workspace, relative)).href);
  const [{ inspectReleaseGuest }, { inspectBootRomImages }, { checkSdkSample }] = await Promise.all([
    importInput("Toolchain/release-integrity.mjs"),
    importInput("ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs"),
    importInput("Toolchain/build-sdk.mjs"),
  ]);
  fs.mkdirSync(out, { recursive: true });
  const node = process.execPath;
  const steps = {};

  const compilerDir = path.join(workspace, "Compiler", "ObrCompiler");
  const compiler = path.join(compilerDir, "obrc.exe");
  const env = { ...process.env, OBRC: compiler, ZEROS_ZBIN_OBRC: compiler };
  for (const name of ["ZEROS_GUEST_ROOT", "ZEROS_ZBIN_GUEST_PLAN", "ZEROS_ZBIN_KERNEL_PLAN", "ESBUILD_BINARY_PATH"]) delete env[name];
  steps.protocol = runStep("protocol", node, [path.join(workspace, "Toolchain", "gen-protocol-source.mjs"), "--check"], workspace, logs, env);
  if (options.compilerDir === null) {
    steps.compiler = runStep("compiler", "powershell", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(compilerDir, "build.ps1"),
    ], workspace, logs, { ...env, LDFLAGS: "-Wl,--no-insert-timestamp" });
  } else {
    for (const name of compilerProducts) fs.copyFileSync(path.join(options.frozenCompiler, name), path.join(compilerDir, name));
  }
  for (const name of compilerProducts) {
    if (!fs.statSync(path.join(compilerDir, name), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${label}: compiler output is missing ${name}`);
    }
  }

  /* Language service VSIX from source. */
  steps.vsix = runStep("vsix", node, [path.join(workspace, "Compiler", "ObrLanguageTools", "pack.mjs")], workspace, logs);
  const toolsDir = path.join(workspace, "Compiler", "ObrLanguageTools");
  const tools = JSON.parse(fs.readFileSync(path.join(toolsDir, "package.json"), "utf8"));
  const vsixPath = path.join(toolsDir, `${tools.name}-${tools.version}.vsix`);
  if (!fs.existsSync(vsixPath)) throw new Error(`${label}: VSIX build produced no file`);

  /* Firmware + page bundle through Vite's build path (firmware compiled by obrFirmwarePlugin). */
  const firmwareDir = path.join(workspace, "Toolchain", "Zap");
  steps.vite = runStep("vite", node, [
    path.join(workspace, "Toolchain", "node_modules", "vite", "bin", "vite.js"), "build",
  ], path.join(workspace, "Toolchain"), logs, { ...env, ZEROS_FIRMWARE_DIR: firmwareDir });
  const rom = inspectBootRomImages(firmwareDir);
  if (!rom.ok) throw new Error(`${label}: firmware validation failed: ${rom.problems.join("; ")}`);
  const firmware = {};
  for (const name of ["Logo", "Bios", "Load"]) {
    const full = path.join(firmwareDir, name);
    if (!fs.existsSync(full)) throw new Error(`${label}: firmware ${name} missing after Vite build`);
    firmware[name] = { bytes: fs.statSync(full).size, sha256: sha256File(full) };
  }
  const dist = treeDigest(path.join(workspace, "Toolchain", "Dist"));

  /* Guest root volume from a guaranteed empty content cache. */
  if (fs.existsSync(guestRoot)) throw new Error("Root exists before guest build");
  if (fs.existsSync(cache)) throw new Error("cache exists before guest build");
  steps.guest = runStep("guest", node, [
    path.join(workspace, "ZerOS-PRO", "Hardware", "Nas", "Server", "build-guest.mjs"),
    "--root", guestRoot, "--incremental", "--verify", "--jobs", String(options.jobs), "--cache-dir", cache,
  ], workspace, logs, env);
  const verifiedRoot = inspectReleaseGuest(guestRoot);
  if (!verifiedRoot.ok) throw new Error(`${label}: guest image validation failed: ${verifiedRoot.problems.join("; ")}`);
  const kernelFile = path.join(guestRoot, "kernel", "start");
  const kernelSha = sha256File(kernelFile);
  const nicDir = path.join(workspace, "ZerOS-PRO", "Hardware", "Nic", "Server");
  steps.nic = runStep("nic", node, [path.join(nicDir, "build.mjs")], workspace, logs, {
    ...env, CARGO_ENCODED_RUSTFLAGS: ["-C", "link-arg=-Wl,--no-insert-timestamp", "--remap-path-prefix", `${workspace}=.`].join("\x1f"),
  });
  const nicExe = path.join(nicDir, "target", "x86_64-pc-windows-gnu", "release", "zeros-nic.exe");
  const nicInput = { bytes: fs.statSync(nicExe).size, sha256: sha256File(nicExe) };
  const bigFile = path.join(guestRoot, "tmp", "big512.bin");
  const zxd2DataFile = path.join(guestRoot, "tmp", "zxd2-data.txt");
  if (fs.existsSync(bigFile) || fs.existsSync(zxd2DataFile)) {
    throw new Error(`${label}: clean root must not contain diagnostic-only ZXD2 fixtures`);
  }
  const etcRc = path.join(guestRoot, "etc", "rc");
  if (!fs.existsSync(etcRc) || fs.readFileSync(etcRc, "utf8").trim().length === 0) {
    throw new Error(`${label}: clean root missing /etc/rc`);
  }
  const bootFixture = {
    diagnosticFixturesAbsent: true,
    rcSha256: sha256File(etcRc),
  };
  const guestLine = steps.guest.output.split(/\r?\n/).find(line => line.startsWith("build-guest ok mode=zbin-cache "));
  if (guestLine === undefined || !/\bhits=0 misses=[1-9]\d* corrupt=0\b/.test(guestLine)) {
    throw new Error(`${label}: guest build did not start from empty cache: ${guestLine ?? "missing"}`);
  }
  const cacheFiles = treeDigest(cache).files;
  const root = treeDigest(guestRoot);

  if (options.prepareOnly) {
    steps.packCheck = runStep("pack-check", "powershell", [
      "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(workspace, "Release", "Windows", "pack.ps1"),
      "-GuestRoot", guestRoot, "-FirmwareDir", firmwareDir, "-CheckOnly",
    ], workspace, logs, env);
    return { summary: { label, root, dist, firmware, verifiedRoot,
      vsixSha256: sha256File(vsixPath), kernelSha256: kernelSha, guestLine } };
  }

  /* Package stage + deterministic zip via the repository's real PowerShell entrypoint. */
  steps.pack = runStep("pack", "powershell", [
    "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-File", path.join(workspace, "Release", "Windows", "pack.ps1"),
    "-Version", options.version,
    "-OutputDir", out,
    "-GuestRoot", guestRoot,
    ...(label === "build-a" ? ["-VsixFile", vsixPath] : []),
  ], workspace, logs, env);
  const stage = path.join(out, `ZerOS-${options.version}-windows`);
  const zip = path.join(out, `ZerOS-${options.version}-windows.zip`);
  if (!fs.existsSync(path.join(stage, "RELEASE-MANIFEST.json")) || !fs.existsSync(zip)) {
    throw new Error(`${label}: pack output missing`);
  }
  if (treeDigest(path.join(stage, "Toolchain", "Dist")).treeSha256 !== dist.treeSha256) {
    throw new Error(`${label}: packaged Vite output differs from the production build`);
  }
  for (const [name, expected] of Object.entries(firmware)) {
    if (sha256File(path.join(stage, "Toolchain", "Zap", name)) !== expected.sha256) {
      throw new Error(`${label}: packaged firmware ${name} differs from the Vite build`);
    }
  }
  const sdk = path.join(stage, "SDK");
  const sample = path.join(base, "sdk-sample.zbin");
  const { image: sampleImage } = checkSdkSample(sdk, sample);
  steps.launcher = runStep("launcher-check", "powershell", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(stage, "Start-ZerOS.ps1"), "-TrustedLocal", "-CheckOnly",
  ], stage, logs, env);
  steps.verifyStage = runStep("verify-stage", node, [
    path.join(workspace, "Toolchain", "release-check.mjs"), "verify", stage,
  ], workspace, logs);
  steps.verifyZip = runStep("verify-zip", node, [
    path.join(workspace, "Toolchain", "release-check.mjs"), "verify", zip,
  ], workspace, logs);
  const manifestBytes = fs.readFileSync(path.join(stage, "RELEASE-MANIFEST.json"));
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const summary = {
    label,
    workspace: path.relative(options.repo, workspace).split(path.sep).join("/"),
    cacheInitiallyEmpty: true,
    cacheFiles,
    steps: {
      vsixMs: steps.vsix.ms,
      viteMs: steps.vite.ms,
      guestMs: steps.guest.ms,
      packMs: steps.pack.ms,
    },
    guestLine,
    verifiedRoot,
    sdkSample: { format: sampleImage.format, kind: sampleImage.kind, sha256: sha256File(sample) },
    vsix: { bytes: fs.statSync(vsixPath).size, sha256: sha256File(vsixPath) },
    firmware,
    dist,
    kernel: { bytes: fs.statSync(kernelFile).size, sha256: kernelSha },
    nicInput,
    bootFixture,
    root,
    stage: {
      path: stage,
      files: manifest.files.length,
      directories: manifest.directories.length,
      treeSha256: manifest.treeSha256,
      directoryDigest: manifest.directoryDigest,
      manifestSha256: sha256Bytes(manifestBytes),
      version: manifest.version,
      protocolFingerprint: manifest.protocolFingerprint,
      integrity: {
        ok: manifest.integrity.ok,
        binaries: manifest.integrity.binaries,
        relocation: manifest.integrity.relocation,
        dependencyClosure: {
          modules: manifest.integrity.dependencyClosure.modules,
          imports: manifest.integrity.dependencyClosure.imports,
          unresolved: manifest.integrity.dependencyClosure.unresolved,
          digest: manifest.integrity.dependencyClosure.digest,
        },
        sdk: manifest.integrity.sdk,
        languageTools: manifest.integrity.languageTools,
        relocationScan: manifest.integrity.relocationScan,
        rootfs: manifest.integrity.rootfs,
      },
    },
    zip: {
      path: zip,
      bytes: fs.statSync(zip).size,
      sha256: sha256File(zip),
    },
    logFiles: Object.values(steps).map((step) => path.relative(options.repo, step.logFile).split(path.sep).join("/")),
  };
  return { summary, stage, zip, workspace, guestRoot, vsixPath, manifestBytes, manifest, out };
}

function evidenceLogs(options) {
  return path.join(options.evidence, "build-logs");
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function compareBuilds(a, b) {
  const equalities = {
    manifestBytes: a.manifestBytes.equals(b.manifestBytes),
    treeSha256: a.summary.stage.treeSha256 === b.summary.stage.treeSha256,
    directoryDigest: a.summary.stage.directoryDigest === b.summary.stage.directoryDigest,
    protocolFingerprint: a.summary.stage.protocolFingerprint.fingerprint === b.summary.stage.protocolFingerprint.fingerprint,
    relocationClosure: a.summary.stage.integrity.dependencyClosure.digest === b.summary.stage.integrity.dependencyClosure.digest,
    sdkTree: a.summary.stage.integrity.sdk.treeSha256 === b.summary.stage.integrity.sdk.treeSha256,
    sdkSample: a.summary.sdkSample.sha256 === b.summary.sdkSample.sha256,
    languageTools: a.summary.stage.integrity.languageTools.sha256 === b.summary.stage.integrity.languageTools.sha256,
    firmware: JSON.stringify(a.summary.firmware) === JSON.stringify(b.summary.firmware),
    kernel: a.summary.kernel.sha256 === b.summary.kernel.sha256,
    nicInput: a.summary.nicInput.sha256 === b.summary.nicInput.sha256,
    bootFixture: JSON.stringify(a.summary.bootFixture) === JSON.stringify(b.summary.bootFixture),
    dist: a.summary.dist.treeSha256 === b.summary.dist.treeSha256,
    root: a.summary.root.treeSha256 === b.summary.root.treeSha256,
    zipBytes: a.summary.zip.bytes === b.summary.zip.bytes,
    zipSha256: a.summary.zip.sha256 === b.summary.zip.sha256,
  };
  return { equalities, ok: Object.values(equalities).every(Boolean) };
}

const compilerProducts = [...sdkCompilerFiles("win32"), "zbin-tool.exe", "zcp3-tool.exe"];

async function main(argv) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) {
    console.log(usage);
    return;
  }
  const options = parseArgs(argv);
  fs.mkdirSync(options.evidence, { recursive: true });
  fs.mkdirSync(options.work, { recursive: true });
  options.work = fs.mkdtempSync(path.join(options.work, "release-"));
  const report = {
    schema: "zeros.release.build/1",
    version: options.version,
    jobs: options.jobs,
    mode: options.prepareOnly ? "prepare-only" : options.verifyOnly ? "verify-only" : "publish",
    startedWithCleanWork: true,
    builds: {},
    reproducibility: null,
    drill: null,
  };
  let keep = options.keepWork;
  const esbuildInstances = new Set();
  try {
    options.frozen = path.join(options.work, "source");
    copySourceWorkspace(options.repo, options.frozen);
    report.source = { ...treeDigest(options.frozen), mode: "filesystem snapshot" };
    if (options.compilerDir !== null) {
      options.frozenCompiler = path.join(options.work, "compiler-input");
      fs.mkdirSync(options.frozenCompiler);
      for (const name of compilerProducts) fs.copyFileSync(path.join(options.compilerDir, name), path.join(options.frozenCompiler, name));
      report.compilerInput = treeDigest(options.frozenCompiler);
    }
    process.stdout.write(`[h1] build A workspace from clean copy...\n`);
    const buildA = await buildOnce(options, "build-a", esbuildInstances);
    report.builds.a = buildA.summary;
    writeJson(path.join(options.evidence, "build-a.json"), buildA.summary);
    if (!options.prepareOnly) process.stdout.write(`[h1] build A ok: files=${buildA.summary.stage.files} tree=${buildA.summary.stage.treeSha256} zip=${buildA.summary.zip.sha256}\n`);

    process.stdout.write(`[h1] build B independent workspace...\n`);
    const buildB = await buildOnce(options, "build-b", esbuildInstances);
    report.builds.b = buildB.summary;
    writeJson(path.join(options.evidence, "build-b.json"), buildB.summary);
    if (!options.prepareOnly) process.stdout.write(`[h1] build B ok: files=${buildB.summary.stage.files} tree=${buildB.summary.stage.treeSha256} zip=${buildB.summary.zip.sha256}\n`);

    const reproducibility = options.prepareOnly ? (() => {
      const equalities = Object.fromEntries(["root", "dist", "firmware", "vsixSha256", "kernelSha256"]
        .map(key => [key, JSON.stringify(buildA.summary[key]) === JSON.stringify(buildB.summary[key])]));
      return { equalities, ok: Object.values(equalities).every(Boolean) };
    })() : compareBuilds(buildA, buildB);
    report.reproducibility = reproducibility;
    writeJson(path.join(options.evidence, "reproducibility.json"), reproducibility);
    if (!reproducibility.ok) {
      throw new Error(`reproducible build mismatch: ${JSON.stringify(reproducibility.equalities)}`);
    }
    if (options.prepareOnly) process.stdout.write("[h1] pre-pack reproducibility ok: guest, ROM, Dist and VSIX\n");
    else process.stdout.write(`[h1] reproducibility ok: tree=${buildA.summary.stage.treeSha256} zip=${buildA.summary.zip.sha256} manifest=${buildA.summary.stage.manifestSha256}\n`);

    if (options.verifyOnly || options.prepareOnly) {
      report.ok = true;
      report.finishedAt = new Date().toISOString();
      writeJson(path.join(options.evidence, "release-build-report.json"), report);
      return;
    }

    /* Publish the final package to output root. */
    const finalStage = path.join(options.output, `ZerOS-${options.version}-windows`);
    const finalZip = path.join(options.output, `ZerOS-${options.version}-windows.zip`);
    fs.mkdirSync(options.output, { recursive: true });
    const pending = fs.mkdtempSync(path.join(options.output, ".zeros-release-"));
    const copies = [[buildA.stage, finalStage], [buildA.zip, finalZip]].map(([source, destination]) => ({
      source, destination, next: path.join(pending, path.basename(destination)),
      backup: path.join(pending, `${path.basename(destination)}.previous`), backedUp: false, published: false,
    }));
    const verifyCopy = (name, file) => runStep(name, process.execPath, [
      path.join(buildA.workspace, "Toolchain", "release-check.mjs"), "verify", file,
    ], buildA.workspace, path.join(options.evidence, "build-logs", "final"));
    let finalVerifyStage, finalVerifyZip;
    let preservePending = false;
    try {
      fs.cpSync(copies[0].source, copies[0].next, { recursive: true });
      fs.copyFileSync(copies[1].source, copies[1].next);
      finalVerifyStage = verifyCopy("final-verify-stage", copies[0].next);
      finalVerifyZip = verifyCopy("final-verify-zip", copies[1].next);
      try {
        for (const item of copies) {
          if (fs.lstatSync(item.destination, { throwIfNoEntry: false })) {
            fs.renameSync(item.destination, item.backup);
            item.backedUp = true;
          }
          fs.renameSync(item.next, item.destination);
          item.published = true;
        }
      } catch (error) {
        preservePending = true;
        for (const item of copies.reverse()) {
          if (item.published) fs.renameSync(item.destination, item.next);
          if (item.backedUp) fs.renameSync(item.backup, item.destination);
        }
        preservePending = false;
        throw error;
      }
    } finally {
      if (!preservePending) fs.rmSync(pending, { recursive: true, force: true });
    }
    fs.copyFileSync(path.join(buildA.stage, "RELEASE-MANIFEST.json"), path.join(options.evidence, "release-manifest.json"));
    fs.copyFileSync(path.join(buildA.stage, "SHA256SUMS"), path.join(options.evidence, "SHA256SUMS"));
    report.final = {
      stage: path.relative(options.repo, finalStage).split(path.sep).join("/"),
      zip: path.relative(options.repo, finalZip).split(path.sep).join("/"),
      bytes: fs.statSync(finalZip).size,
      sha256: sha256File(finalZip),
      verifyStage: finalVerifyStage.output.trim().split(/\r?\n/)[0],
      verifyZip: finalVerifyZip.output.trim().split(/\r?\n/)[0],
    };

    if (!options.skipDrill) {
      /* Build a distinct patch package from build B's clean workspace for rollback. */
      const versionParts = options.version.split(".");
      const upgradeVersion = /^\d+$/.test(versionParts[versionParts.length - 1] ?? "")
        ? [...versionParts.slice(0, -1), String(Number(versionParts[versionParts.length - 1]) + 1)].join(".")
        : `${options.version}.1`;
      const upgradeOut = path.join(options.work, "upgrade-out");
      fs.mkdirSync(upgradeOut, { recursive: true });
      const upgradePack = runStep("upgrade-pack", "powershell", [
        "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", path.join(buildB.workspace, "Release", "Windows", "pack.ps1"),
        "-Version", upgradeVersion,
        "-OutputDir", upgradeOut,
        "-GuestRoot", buildB.guestRoot,
        "-VsixFile", buildB.vsixPath,
      ], buildB.workspace, path.join(options.evidence, "build-logs", "upgrade"));
      const upgradeStage = path.join(upgradeOut, `ZerOS-${upgradeVersion}-windows`);
      const upgradeZip = path.join(upgradeOut, `ZerOS-${upgradeVersion}-windows.zip`);
      const upgradeManifest = JSON.parse(fs.readFileSync(path.join(upgradeStage, "RELEASE-MANIFEST.json"), "utf8"));
      if (upgradeManifest.treeSha256 === buildA.summary.stage.treeSha256) {
        throw new Error("upgrade package tree is not distinct from base package");
      }
      report.upgradePackage = {
        version: upgradeVersion,
        treeSha256: upgradeManifest.treeSha256,
        zipSha256: sha256File(upgradeZip),
        bytes: fs.statSync(upgradeZip).size,
        packOutput: upgradePack.output.trim().split(/\r?\n/).slice(-2),
      };
      process.stdout.write(`[h1] drill: cold install ${finalZip} and upgrade ${upgradeVersion}...\n`);
      const drill = runReleaseDrill({
        repo: options.repo,
        zip: finalZip,
        upgradeZip,
        work: path.join(options.work, "drill"),
        evidence: options.evidence,
        version: options.version,
        upgradeVersion,
      });
      report.drill = drill;
    }
    report.ok = true;
    report.finishedAt = new Date().toISOString();
    writeJson(path.join(options.evidence, "release-build-report.json"), report);
    process.stdout.write(`[h1] release build complete: evidence=${path.relative(options.repo, options.evidence)}\n`);
    process.stdout.write(`[h1] final zip=${path.relative(options.repo, finalZip)} bytes=${fs.statSync(finalZip).size} sha256=${report.final.sha256}\n`);
  } catch (error) {
    report.ok = false;
    report.error = error instanceof Error ? error.message : String(error);
    report.finishedAt = new Date().toISOString();
    writeJson(path.join(options.evidence, "release-build-report.json"), report);
    keep = true;
    process.stderr.write(`[h1] failed: ${report.error}\n`);
    process.exitCode = 1;
  } finally {
    await cleanupReleaseWork(options.work, esbuildInstances, keep);
  }
}

if (isCliMain(import.meta)) {
  await main(process.argv.slice(2));
}
