/**
 * H1 release drill: real cold install, launcher check, SDK build, upgrade,
 * atomic rollback/roll-forward, tamper rejection, new-volume recovery and
 * offline old-volume conversion/restore without touching the old volume.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { install, recover, rollback, status } from "./release-install.mjs";
import { parseProgramImage } from "./release-integrity.mjs";
import { convertLegacyVolume, restoreVolumeBundle, snapshotTree, verifyVolumeBundle } from "./volume-offline.mjs";

function run(file, args, cwd, logFile) {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", windowsHide: true });
  const text = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (logFile) {
    fs.writeFileSync(logFile, text);
  }
  if (result.status !== 0) {
    throw new Error(`${path.basename(file)} ${args.slice(0, 2).join(" ")} failed (${String(result.status)}): ${text.trim()}`);
  }
  return text.trim();
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function rel(repo, target) {
  const relative = path.relative(repo, target).split(path.sep).join("/");
  return relative.startsWith("..") ? target : relative;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function runReleaseDrill(options) {
  const repo = path.resolve(options.repo);
  const zip = path.resolve(options.zip);
  const upgradeZip = path.resolve(options.upgradeZip);
  const work = path.resolve(options.work);
  const evidence = path.resolve(options.evidence);
  const version = options.version ?? "1.0.0";
  const upgradeVersion = options.upgradeVersion ?? "1.0.1";
  fs.mkdirSync(evidence, { recursive: true });
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  const logs = path.join(evidence, "drill-logs");
  fs.mkdirSync(logs, { recursive: true });
  const report = { schema: "zeros.release.drill/1", version, upgradeVersion, steps: {} };
  try {
    /* 1. Cold install from the final zip into an empty root. */
    const installRoot = path.join(work, "install-root");
    const cold = install(zip, installRoot, version);
    const coldStatus = status(installRoot);
    if (!coldStatus.activeVerified || coldStatus.active !== version) throw new Error("cold install verification failed");
    report.steps.coldInstall = {
      active: coldStatus.active,
      previous: coldStatus.previous,
      activeTreeSha256: coldStatus.activeTreeSha256,
      activeVerified: coldStatus.activeVerified,
      activePath: rel(repo, coldStatus.activePath),
    };
    const launcherLog = run("powershell", [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", path.join(coldStatus.activePath, "Start-ZerOS.ps1"), "-CheckOnly",
    ], installRoot, path.join(logs, "cold-install-launcher.log"));
    if (!launcherLog.includes("check ok")) throw new Error("cold install launcher CheckOnly did not report ok");
    report.steps.coldInstall.launcherCheck = true;

    /* SDK inside the cold-installed release must compile a sample without repo paths. */
    const sdkRoot = path.join(coldStatus.activePath, "SDK");
    const sampleSource = path.join(sdkRoot, "examples", "hello.obr");
    const sampleOut = path.join(work, "sdk-hello.bin");
    run(path.join(sdkRoot, "bin", "obrc.exe"), [
      sampleSource,
      "-I", path.join(sdkRoot, "include"),
      "-I", path.join(sdkRoot, "lib"),
      "-pie", "-slot", "0",
      "-o", sampleOut,
    ], work, path.join(logs, "cold-install-sdk-compile.log"));
    const sampleImage = parseProgramImage(fs.readFileSync(sampleOut));
    if (sampleImage.format !== "ZBIN" || sampleImage.kind !== 1) throw new Error("installed SDK sample did not compile to ZBIN executable");
    report.steps.coldInstall.sdkSample = { format: sampleImage.format, kind: sampleImage.kind, bytes: fs.statSync(sampleOut).size };

    /* 2. Upgrade to a distinct built release, then atomic rollback/roll-forward. */
    const upgraded = install(upgradeZip, installRoot, upgradeVersion);
    const upgradedStatus = status(installRoot);
    if (!upgradedStatus.activeVerified || upgradedStatus.active !== upgradeVersion || upgradedStatus.previous !== version) {
      throw new Error("upgrade install state mismatch");
    }
    if (upgradedStatus.activeTreeSha256 === coldStatus.activeTreeSha256) {
      throw new Error("upgrade package tree is not distinct from base package");
    }
    const tamperedZip = path.join(work, "tampered-upgrade.zip");
    fs.copyFileSync(upgradeZip, tamperedZip);
    const fd = fs.openSync(tamperedZip, "r+");
    try {
      const byte = Buffer.alloc(1);
      fs.readSync(fd, byte, 0, 1, 128);
      byte[0] ^= 0x5a;
      fs.writeSync(fd, byte, 0, 1, 128);
    } finally {
      fs.closeSync(fd);
    }
    let tamperRejected = false;
    let tamperMessage = "";
    try {
      install(tamperedZip, installRoot, "9.9.9");
    } catch (error) {
      tamperRejected = true;
      tamperMessage = error instanceof Error ? error.message : String(error);
    }
    if (!tamperRejected) throw new Error("tampered upgrade package was not rejected");
    const afterTamper = status(installRoot);
    if (afterTamper.active !== upgradeVersion || afterTamper.activeTreeSha256 !== upgradedStatus.activeTreeSha256) {
      throw new Error("tamper rejection changed active state");
    }
    const rolled = rollback(installRoot);
    const rolledStatus = status(installRoot);
    if (!rolledStatus.activeVerified || rolledStatus.active !== version || rolledStatus.previous !== upgradeVersion) {
      throw new Error("atomic rollback state mismatch");
    }
    const forwarded = rollback(installRoot);
    const forwardedStatus = status(installRoot);
    if (!forwardedStatus.activeVerified || forwardedStatus.active !== upgradeVersion || forwardedStatus.previous !== version) {
      throw new Error("roll-forward state mismatch");
    }
    report.steps.rollback = {
      upgraded: { active: upgraded.active, previous: upgraded.previous, treeSha256: upgradedStatus.activeTreeSha256 },
      tamperRejected,
      tamperMessage: tamperMessage.slice(0, 240),
      rolledBack: { active: rolled.active, previous: rolled.previous, activeVerified: rolledStatus.activeVerified },
      rolledForward: { active: forwarded.active, previous: forwarded.previous, activeVerified: forwardedStatus.activeVerified },
      stateDirResidue: fs.readdirSync(installRoot).filter((name) => name.includes(".tmp") || name.startsWith(".staging-")),
    };

    /* 3. New-volume recovery of the installed system state. */
    const recoveredRoot = path.join(work, "recovered-install");
    const recovered = recover(installRoot, recoveredRoot);
    if (!recovered.activeVerified || !recovered.previousVerified) throw new Error("recovered install is not verified");
    if (recovered.active !== upgradeVersion || recovered.previous !== version) throw new Error("recovered install state mismatch");
    const recoveredStatus = status(recoveredRoot);
    if (recoveredStatus.activeTreeSha256 !== forwardedStatus.activeTreeSha256) throw new Error("recovered tree mismatch");
    run("powershell", [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", path.join(recoveredStatus.activePath, "Start-ZerOS.ps1"), "-CheckOnly",
    ], recoveredRoot, path.join(logs, "recovered-install-launcher.log"));
    report.steps.newVolumeRecovery = {
      active: recoveredStatus.active,
      previous: recoveredStatus.previous,
      installed: recoveredStatus.installed,
      activeTreeSha256: recoveredStatus.activeTreeSha256,
      previousTreeSha256: recoveredStatus.previousTreeSha256,
      activeVerified: recoveredStatus.activeVerified,
      previousVerified: recoveredStatus.previousVerified,
      launcherCheck: true,
    };

    /* 4. Offline legacy user-volume conversion + verification + restore onto a new release root. */
    const oldVolume = path.join(work, "legacy-old-volume");
    const w = (relative, data) => {
      const full = path.join(oldVolume, ...relative.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data);
    };
    w("home/root/prefs.conf", "theme=classic\n");
    w("home/guest/notes.txt", "legacy user notes\n");
    w("srv/archive.bin", Buffer.from(Array.from({ length: 256 }, (_, index) => index & 0xff)));
    w("etc/custom.conf", "custom=1\n");
    fs.mkdirSync(path.join(oldVolume, "home", "guest", "empty"), { recursive: true });
    w("kernel/start", "OLD-KERNEL-MUST-NOT-OVERWRITE\n");
    w("bin/ls", "OLD-LS-MUST-NOT-COPY\n");
    w("etc/passwd", "root:old\n");
    w("boot/display", Buffer.from([128, 2, 224, 1, 1]));
    w("tmp/scratch.txt", "old temp\n");
    fs.writeFileSync(path.join(oldVolume, ".zeros-meta.json"), JSON.stringify({
      "home/root": { mode: 448, uid: 0, gid: 0 },
      "home/guest": { mode: "0755", uid: 1000, gid: 1000 },
      "home/guest/notes.txt": { mode: "0600", uid: 1000, gid: 1000 },
      "home/root/prefs.conf": { mode: 420, uid: 0, gid: 0 },
      "etc/custom.conf": { mode: 420, uid: 0, gid: 0 },
      "/": { mode: 493, uid: 0, gid: 0 },
    }));
    const oldBefore = snapshotTree(oldVolume).digest;
    const bundle = path.join(work, "legacy-volume-bundle");
    const conversion = convertLegacyVolume(oldVolume, bundle, { report: path.join(evidence, "volume-conversion-report.json") });
    const bundleVerification = verifyVolumeBundle(bundle);
    if (!bundleVerification.ok) throw new Error(`volume bundle invalid: ${bundleVerification.problems.join("; ")}`);
    if (!conversion.sourceUnchanged || conversion.sourceBefore !== oldBefore || conversion.sourceAfter !== oldBefore) {
      throw new Error("old volume changed during offline conversion");
    }
    const oldAfter = snapshotTree(oldVolume).digest;
    if (oldAfter !== oldBefore) throw new Error("old volume changed after conversion");
    const newVolume = path.join(work, "new-release-volume");
    fs.cpSync(path.join(recoveredStatus.activePath, "ZerOS-PRO", "Hardware", "Nas", "Root"), newVolume, { recursive: true });
    const systemBefore = {
      kernel: sha256File(path.join(newVolume, "kernel", "start")),
      ls: sha256File(path.join(newVolume, "bin", "ls")),
      passwd: sha256File(path.join(newVolume, "etc", "passwd")),
    };
    const bundleBefore = snapshotTree(bundle).digest;
    const restore = restoreVolumeBundle(bundle, newVolume, { merge: true });
    if (!restore.ok) throw new Error("volume restore failed");
    const systemAfter = {
      kernel: sha256File(path.join(newVolume, "kernel", "start")),
      ls: sha256File(path.join(newVolume, "bin", "ls")),
      passwd: sha256File(path.join(newVolume, "etc", "passwd")),
    };
    if (JSON.stringify(systemBefore) !== JSON.stringify(systemAfter)) {
      throw new Error("new volume restore modified system-owned files");
    }
    if (snapshotTree(bundle).digest !== bundleBefore) throw new Error("bundle changed during restore");
    if (fs.readFileSync(path.join(newVolume, "home", "guest", "notes.txt"), "utf8") !== "legacy user notes\n") {
      throw new Error("restored user file mismatch");
    }
    const restoredMeta = JSON.parse(fs.readFileSync(path.join(newVolume, ".zeros-meta.json"), "utf8"));
    if (restoredMeta["/home/guest/notes.txt"]?.mode !== 0o600) throw new Error("restored metadata mode mismatch");
    /* Tampered bundle must be rejected before touching a new volume. */
    const badBundle = path.join(work, "tampered-bundle");
    fs.cpSync(bundle, badBundle, { recursive: true });
    fs.writeFileSync(path.join(badBundle, "volume", "home", "guest", "notes.txt"), "tampered\n");
    const badVerify = verifyVolumeBundle(badBundle);
    if (badVerify.ok) throw new Error("tampered volume bundle verified");
    let badRestoreRejected = false;
    try {
      restoreVolumeBundle(badBundle, path.join(work, "never-create-volume"));
    } catch {
      badRestoreRejected = true;
    }
    if (!badRestoreRejected || fs.existsSync(path.join(work, "never-create-volume"))) {
      throw new Error("tampered bundle restore was not rejected cleanly");
    }
    report.steps.volumeOffline = {
      sourceBefore: conversion.sourceBefore,
      sourceAfter: conversion.sourceAfter,
      sourceUnchanged: conversion.sourceUnchanged && oldAfter === oldBefore,
      convertedFiles: conversion.convertedFiles,
      convertedDirectories: conversion.convertedDirectories,
      excludedSystemCount: conversion.excludedSystemCount,
      bundleTreeSha256: conversion.treeSha256,
      bundleVerified: bundleVerification.ok,
      restoredFiles: restore.restoredFiles,
      restoredDirectories: restore.restoredDirectories,
      restoreMerge: restore.merge,
      bundleUnchanged: restore.bundleUnchanged,
      systemFilesUnchanged: JSON.stringify(systemBefore) === JSON.stringify(systemAfter),
      restoredMetadataMode: restoredMeta["/home/guest/notes.txt"].mode,
      tamperedBundleRejected: badRestoreRejected && !badVerify.ok,
    };
    report.ok = true;
    writeJson(path.join(evidence, "release-drill.json"), report);
    return report;
  } catch (error) {
    report.ok = false;
    report.error = error instanceof Error ? error.message : String(error);
    writeJson(path.join(evidence, "release-drill.json"), report);
    throw error;
  }
}
