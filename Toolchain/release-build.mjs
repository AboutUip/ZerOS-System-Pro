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
 *     [--output dev/Release] [--evidence dev/Debug/ZAP-Rewrite/<dir>]
 *     [--work dev/tmp/h1-release-build] [--keep-work] [--skip-drill]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveJobs } from "./Build/Pool.mjs";
import { runReleaseDrill } from "./release-drill.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepo = path.resolve(here, "..");

function parseArgs(argv) {
  const options = {
    version: "1.0.0",
    jobs: "auto",
    output: null,
    evidence: null,
    work: null,
    keepWork: false,
    skipDrill: false,
    repo: defaultRepo,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--keep-work") options.keepWork = true;
    else if (arg === "--skip-drill") options.skipDrill = true;
    else if (arg === "--version" || arg === "--jobs" || arg === "--output" || arg === "--evidence" || arg === "--work" || arg === "--repo") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${arg} requires a value`);
      index += 1;
      if (arg === "--version") options.version = value;
      else if (arg === "--jobs") options.jobs = value;
      else if (arg === "--output") options.output = path.resolve(value);
      else if (arg === "--evidence") options.evidence = path.resolve(value);
      else if (arg === "--work") options.work = path.resolve(value);
      else if (arg === "--repo") options.repo = path.resolve(value);
    } else {
      throw new Error(`unknown argument ${arg}`);
    }
  }
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(options.version)) throw new Error(`invalid version ${options.version}`);
  const repo = path.resolve(options.repo);
  options.output ??= path.join(repo, "dev", "Release");
  options.evidence ??= path.join(repo, "dev", "Debug", "ZAP-Rewrite", "20261218-h1-release");
  options.work ??= path.join(repo, "dev", "tmp", "h1-release-build");
  if (!path.resolve(options.work).startsWith(path.resolve(repo, "dev", "tmp"))) {
    throw new Error("work directory must stay under dev/tmp (ASCII path required by obrc)");
  }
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
  const shouldSkip = (relative, isDirectory) => {
    if (relative === "") return false;
    if (relative === "ZerOS-PRO/Hardware/Nas/Root" || relative.startsWith("ZerOS-PRO/Hardware/Nas/Root/")) return true;
    if (relative === "ZerOS-PRO/Hardware/Nic/Server/target" || relative.startsWith("ZerOS-PRO/Hardware/Nic/Server/target/")) return true;
    if (relative === "Compiler/ObrCompiler/build" || relative.startsWith("Compiler/ObrCompiler/build/")) return true;
    if (relative === "Compiler/ObrCompiler/build-lib" || relative.startsWith("Compiler/ObrCompiler/build-lib/")) return true;
    for (const local of [".vs", ".vscode", "dev", "next", "out"]) {
      if (relative === `Compiler/ObrCompiler/${local}` || relative.startsWith(`Compiler/ObrCompiler/${local}/`)) return true;
    }
    if (relative === "Toolchain/node_modules/.vite-temp" || relative.startsWith("Toolchain/node_modules/.vite-temp/")) return true;
    if (relative === "Compiler/ObrLanguageTools" || relative.startsWith("Compiler/ObrLanguageTools/")) {
      if (!isDirectory && relative.endsWith(".vsix")) return true;
    }
    if (relative === "Toolchain/Dist" || relative.startsWith("Toolchain/Dist/")) return true;
    if (relative === "Toolchain/Zap" || relative.startsWith("Toolchain/Zap/")) return true;
    if (relative === "Toolchain/node_modules/.vite" || relative.startsWith("Toolchain/node_modules/.vite/")) return true;
    if (relative === "Toolchain/node_modules/.cache" || relative.startsWith("Toolchain/node_modules/.cache/")) return true;
    if (relative.split("/").includes("__pycache__")) return true;
    if (!isDirectory) {
      const name = path.basename(relative);
      if (name.endsWith(".debug") || name.endsWith(".pyc") || name.endsWith(".pyo")) return true;
      if (relative === "Compiler/ObrCompiler/obrc" || relative === "Compiler/ObrCompiler/obrc-dbg.exe" || relative === "Compiler/ObrCompiler/native-encode-check.exe") return true;
    }
    return false;
  };
  for (const top of ["Compiler", "Documents", "Driver", "Release", "Toolchain", "ZerOS-PRO"]) {
    const source = path.join(repo, top);
    if (!fs.existsSync(source)) throw new Error(`source tree missing ${source}`);
    fs.cpSync(source, path.join(target, top), {
      recursive: true,
      filter: (src) => {
        const relative = path.relative(repo, src).split(path.sep).join("/");
        const stat = fs.lstatSync(src);
        return !shouldSkip(relative, stat.isDirectory());
      },
    });
  }
  for (const file of ["LICENSE", "README.md"]) {
    const source = path.join(repo, file);
    if (!fs.existsSync(source)) throw new Error(`source file missing ${source}`);
    fs.copyFileSync(source, path.join(target, file));
  }
  /* Prebuilt Rust NIC host binary is a toolchain prerequisite; copy only the runtime
     executable/DLLs (not target/ intermediates) so pack.ps1 can resolve it offline. */
  const nicReleaseCandidates = [
    path.join(repo, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", "x86_64-pc-windows-gnu", "release"),
    path.join(repo, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", "release"),
  ];
  const nicSource = nicReleaseCandidates.find((dir) => fs.existsSync(path.join(dir, "zeros-nic.exe")));
  if (nicSource === undefined) throw new Error("prebuilt zeros-nic.exe is missing");
  const nicTarget = path.join(target, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", "x86_64-pc-windows-gnu", "release");
  fs.mkdirSync(nicTarget, { recursive: true });
  for (const entry of fs.readdirSync(nicSource, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name === "zeros-nic.exe" || entry.name.endsWith(".dll")) {
      fs.copyFileSync(path.join(nicSource, entry.name), path.join(nicTarget, entry.name));
    }
  }
  /* Inputs must be clean: no generated directories or cache exist in the workspace. */
  for (const absent of [
    "ZerOS-PRO/Hardware/Nas/Root",
    "Toolchain/Dist",
    "Toolchain/Zap",
    "Compiler/ObrLanguageTools/objective-r-file-support-1.0.0.vsix",
  ]) {
    if (fs.existsSync(path.join(target, ...absent.split("/")))) {
      throw new Error(`isolated workspace unexpectedly contains ${absent}`);
    }
  }
  if (fs.existsSync(path.join(target, ".cache"))) throw new Error("isolated workspace contains .cache");
}

function runStep(name, file, args, cwd, logDirectory) {
  const started = Date.now();
  const result = spawnSync(file, args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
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

function buildOnce(options, label) {
  const base = path.join(options.work, label);
  const workspace = path.join(base, "repo");
  const cache = path.join(base, "cache");
  const out = path.join(base, "out");
  const logs = path.join(evidenceLogs(options), label);
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(base, { recursive: true });
  copySourceWorkspace(options.repo, workspace);
  fs.mkdirSync(out, { recursive: true });
  const node = process.execPath;
  const steps = {};

  /* Language service VSIX from source. */
  steps.vsix = runStep("vsix", node, [path.join(workspace, "Compiler", "ObrLanguageTools", "pack.mjs")], workspace, logs);
  const vsixPath = path.join(workspace, "Compiler", "ObrLanguageTools", "objective-r-file-support-1.0.0.vsix");
  if (!fs.existsSync(vsixPath)) throw new Error(`${label}: VSIX build produced no file`);

  /* Firmware + page bundle through Vite's build path (firmware compiled by obrFirmwarePlugin). */
  steps.vite = runStep("vite", node, [
    path.join(workspace, "Toolchain", "node_modules", "vite", "bin", "vite.js"), "build",
  ], path.join(workspace, "Toolchain"), logs);
  const firmware = {};
  for (const name of ["Logo", "Bios", "Load"]) {
    const full = path.join(workspace, "Toolchain", "Zap", name);
    if (!fs.existsSync(full)) throw new Error(`${label}: firmware ${name} missing after Vite build`);
    firmware[name] = { bytes: fs.statSync(full).size, sha256: sha256File(full) };
  }
  const dist = treeDigest(path.join(workspace, "Toolchain", "Dist"));

  /* Guest root volume from a guaranteed empty content cache. */
  if (fs.existsSync(path.join(workspace, "ZerOS-PRO", "Hardware", "Nas", "Root"))) throw new Error("Root exists before guest build");
  if (fs.existsSync(cache)) throw new Error("cache exists before guest build");
  steps.guest = runStep("guest", node, [
    path.join(workspace, "ZerOS-PRO", "Hardware", "Nas", "Server", "build-guest.mjs"),
    "--incremental", "--verify", "--jobs", String(options.jobs), "--cache-dir", cache,
  ], workspace, logs);
  const kernelFile = path.join(workspace, "ZerOS-PRO", "Hardware", "Nas", "Root", "kernel", "start");
  if (!fs.existsSync(kernelFile)) throw new Error(`${label}: kernel/start missing after guest build`);
  const kernelSha = sha256File(kernelFile);
  const nicExe = path.join(workspace, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", "x86_64-pc-windows-gnu", "release", "zeros-nic.exe");
  const nicInput = { bytes: fs.statSync(nicExe).size, sha256: sha256File(nicExe) };
  const bigFile = path.join(workspace, "ZerOS-PRO", "Hardware", "Nas", "Root", "tmp", "big512.bin");
  const bigStat = fs.existsSync(bigFile) ? fs.statSync(bigFile) : null;
  let fixtureOk = false;
  if (bigStat !== null && bigStat.size === 536870912) {
    const bfd = fs.openSync(bigFile, "r");
    try {
      const head = Buffer.alloc(4);
      const tail = Buffer.alloc(4);
      fs.readSync(bfd, head, 0, 4, 0);
      fs.readSync(bfd, tail, 0, 4, 536870912 - 4);
      fixtureOk = head.readUInt32LE(0) === 0x12345678 && tail.readUInt32LE(0) === 0x9abcdef0;
    } finally {
      fs.closeSync(bfd);
    }
  }
  if (!fixtureOk) throw new Error(`${label}: clean root missing valid /tmp/big512.bin boot fixture`);
  const etcRc = path.join(workspace, "ZerOS-PRO", "Hardware", "Nas", "Root", "etc", "rc");
  if (!fs.existsSync(etcRc) || fs.readFileSync(etcRc, "utf8").trim().length === 0) {
    throw new Error(`${label}: clean root missing /etc/rc`);
  }
  const bootFixture = {
    big512Bytes: 536870912,
    big512Head: "0x12345678",
    big512Tail: "0x9abcdef0",
    big512Sha256: sha256File(bigFile),
    zxd2DataBytes: fs.statSync(path.join(workspace, "ZerOS-PRO", "Hardware", "Nas", "Root", "tmp", "zxd2-data.txt")).size,
    rcSha256: sha256File(etcRc),
  };
  const verifyLine = steps.guest.output.split(/\r?\n/).find((line) => line.startsWith("verify kernel ok"));
  const guestLine = steps.guest.output.split(/\r?\n/).find((line) => line.startsWith("guest ok"));
  if (verifyLine === undefined || !verifyLine.includes(`sha256=${kernelSha}`)) {
    throw new Error(`${label}: guest --verify did not match kernel hash ${kernelSha}: ${verifyLine ?? "missing"}`);
  }
  if (guestLine === undefined || !guestLine.includes("hits=0")) {
    throw new Error(`${label}: guest build did not start from empty cache: ${guestLine ?? "missing"}`);
  }
  const cacheFiles = treeDigest(cache).files;
  const root = treeDigest(path.join(workspace, "ZerOS-PRO", "Hardware", "Nas", "Root"));

  /* Package stage + deterministic zip via the repository's real PowerShell entrypoint. */
  steps.pack = runStep("pack", "powershell", [
    "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-File", path.join(workspace, "Release", "Windows", "pack.ps1"),
    "-Version", options.version,
    "-OutputDir", out,
  ], workspace, logs);
  const stage = path.join(out, `ZerOS-${options.version}-windows`);
  const zip = path.join(out, `ZerOS-${options.version}-windows.zip`);
  if (!fs.existsSync(path.join(stage, "RELEASE-MANIFEST.json")) || !fs.existsSync(zip)) {
    throw new Error(`${label}: pack output missing`);
  }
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
    verifyLine,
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
  return { summary, stage, zip, workspace, manifestBytes, manifest, out };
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

function main(argv) {
  const options = parseArgs(argv);
  fs.mkdirSync(options.evidence, { recursive: true });
  fs.mkdirSync(options.work, { recursive: true });
  const report = {
    schema: "zeros.release.build/1",
    version: options.version,
    jobs: options.jobs,
    startedWithCleanWork: true,
    builds: {},
    reproducibility: null,
    drill: null,
  };
  let keep = options.keepWork;
  try {
    process.stdout.write(`[h1] build A workspace from clean copy...\n`);
    const buildA = buildOnce(options, "build-a");
    report.builds.a = buildA.summary;
    writeJson(path.join(options.evidence, "build-a.json"), buildA.summary);
    process.stdout.write(`[h1] build A ok: files=${buildA.summary.stage.files} tree=${buildA.summary.stage.treeSha256} zip=${buildA.summary.zip.sha256}\n`);

    process.stdout.write(`[h1] build B independent workspace...\n`);
    const buildB = buildOnce(options, "build-b");
    report.builds.b = buildB.summary;
    writeJson(path.join(options.evidence, "build-b.json"), buildB.summary);
    process.stdout.write(`[h1] build B ok: files=${buildB.summary.stage.files} tree=${buildB.summary.stage.treeSha256} zip=${buildB.summary.zip.sha256}\n`);

    const reproducibility = compareBuilds(buildA, buildB);
    report.reproducibility = reproducibility;
    writeJson(path.join(options.evidence, "reproducibility.json"), reproducibility);
    if (!reproducibility.ok) {
      throw new Error(`reproducible build mismatch: ${JSON.stringify(reproducibility.equalities)}`);
    }
    process.stdout.write(`[h1] reproducibility ok: tree=${buildA.summary.stage.treeSha256} zip=${buildA.summary.zip.sha256} manifest=${buildA.summary.stage.manifestSha256}\n`);

    /* Publish the final package to output root. */
    const finalStage = path.join(options.output, `ZerOS-${options.version}-windows`);
    const finalZip = path.join(options.output, `ZerOS-${options.version}-windows.zip`);
    fs.mkdirSync(options.output, { recursive: true });
    fs.rmSync(finalStage, { recursive: true, force: true });
    fs.rmSync(finalZip, { force: true });
    fs.cpSync(buildA.stage, finalStage, { recursive: true });
    fs.copyFileSync(buildA.zip, finalZip);
    fs.copyFileSync(path.join(buildA.stage, "RELEASE-MANIFEST.json"), path.join(options.evidence, "release-manifest.json"));
    fs.copyFileSync(path.join(buildA.stage, "SHA256SUMS"), path.join(options.evidence, "SHA256SUMS"));
    const finalVerifyStage = runStep("final-verify-stage", process.execPath, [
      path.join(options.repo, "Toolchain", "release-check.mjs"), "verify", finalStage,
    ], options.repo, path.join(options.evidence, "build-logs", "final"));
    const finalVerifyZip = runStep("final-verify-zip", process.execPath, [
      path.join(options.repo, "Toolchain", "release-check.mjs"), "verify", finalZip,
    ], options.repo, path.join(options.evidence, "build-logs", "final"));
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
    if (!keep) {
      fs.rmSync(options.work, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
