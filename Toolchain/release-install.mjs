/**
 * H1 versioned install / atomic activation / rollback / new-volume recovery helper.
 *
 * Usage:
 *   node Toolchain/release-install.mjs install <zip|stageDir> <installRoot> <version>
 *   node Toolchain/release-install.mjs rollback <installRoot>
 *   node Toolchain/release-install.mjs recover <sourceInstallRoot> <newInstallRoot>
 *   node Toolchain/release-install.mjs status <installRoot>
 *
 * Each verified package is stored under releases/<version>; state.json is
 * replaced atomically via rename, and a release directory is first staged and
 * verified under a temporary name before being renamed into place. A failed
 * verify never changes active state. rollback only requires the rollback target
 * to be intact, so it can recover from a damaged active release.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { verifyStage } from "./release-check.mjs";

const StateName = "state.json";
const StateSchema = "zeros.release.install-state/1";

function safeVersion(version) {
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version) || version === "." || version === "..") {
    throw new Error(`invalid version ${String(version)}`);
  }
  return version;
}

function readState(installRoot) {
  const file = path.join(installRoot, StateName);
  if (!fs.existsSync(file)) return null;
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  if (state.schema !== StateSchema) throw new Error("bad install state schema");
  if (typeof state.active !== "string") throw new Error("install state missing active");
  return state;
}

function writeState(installRoot, state) {
  const file = path.join(installRoot, StateName);
  const temp = `${file}.${process.pid}.tmp`;
  const data = `${JSON.stringify(state, null, 2)}\n`;
  const fd = fs.openSync(temp, "w");
  try {
    fs.writeSync(fd, data, 0, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

function locateStageRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, "RELEASE-MANIFEST.json"))) return extractDir;
  const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const entry of entries) {
    const candidate = path.join(extractDir, entry.name);
    if (fs.existsSync(path.join(candidate, "RELEASE-MANIFEST.json"))) return candidate;
  }
  return extractDir;
}

function verifyInstall(installRootInput) {
  const installRoot = path.resolve(installRootInput);
  const state = readState(installRoot);
  if (state === null) return { installed: false };
  const activePath = path.join(installRoot, "releases", safeVersion(state.active));
  const check = verifyStage(activePath);
  let previousVerified = null;
  let previousProblems = [];
  let previousPath = null;
  if (typeof state.previous === "string" && state.previous.length > 0) {
    previousPath = path.join(installRoot, "releases", safeVersion(state.previous));
    const previousCheck = verifyStage(previousPath);
    previousVerified = previousCheck.ok;
    previousProblems = previousCheck.problems;
  }
  return {
    ...state,
    activePath,
    activeVerified: check.ok,
    problems: check.problems,
    previousPath,
    previousVerified,
    previousProblems,
  };
}

function install(packagePath, installRootInput, versionInput) {
  const version = safeVersion(versionInput);
  const installRoot = path.resolve(installRootInput);
  const releases = path.join(installRoot, "releases");
  fs.mkdirSync(releases, { recursive: true });
  const staging = fs.mkdtempSync(path.join(installRoot, ".staging-"));
  let stagedRelease = null;
  try {
    const source = path.resolve(packagePath);
    const stat = fs.statSync(source);
    if (stat.isDirectory()) {
      fs.cpSync(source, staging, { recursive: true, verbatimSymlinks: true });
    } else {
      execFileSync("tar.exe", ["-xf", source, "-C", staging], { stdio: "pipe" });
    }
    const stageRoot = locateStageRoot(staging);
    const verified = verifyStage(stageRoot);
    if (!verified.ok) {
      throw new Error(`release verification failed: ${verified.problems.join("; ")}`);
    }
    const target = path.join(releases, version);
    if (fs.existsSync(target)) {
      const old = verifyStage(target);
      if (!old.ok || old.manifest.treeSha256 !== verified.manifest.treeSha256) {
        throw new Error(`version ${version} is already installed with different content`);
      }
      fs.rmSync(staging, { recursive: true, force: true });
    } else {
      /* Copy under a temporary release name, verify the copy, then rename. */
      stagedRelease = path.join(releases, `.${version}.${process.pid}.${Date.now()}.tmp`);
      fs.rmSync(stagedRelease, { recursive: true, force: true });
      fs.cpSync(stageRoot, stagedRelease, { recursive: true, verbatimSymlinks: true });
      const stagedCheck = verifyStage(stagedRelease);
      if (!stagedCheck.ok) {
        throw new Error(`staged release verification failed: ${stagedCheck.problems.join("; ")}`);
      }
      fs.renameSync(stagedRelease, target);
      stagedRelease = null;
      fs.rmSync(staging, { recursive: true, force: true });
    }
    const previous = readState(installRoot);
    const oldActive = previous?.active ?? null;
    const next = {
      schema: StateSchema,
      active: version,
      previous: oldActive !== null && oldActive !== version ? oldActive : previous?.previous ?? null,
      activeTreeSha256: verified.manifest.treeSha256,
      previousTreeSha256: oldActive !== null && oldActive !== version
        ? previous?.activeTreeSha256 ?? null
        : previous?.previousTreeSha256 ?? null,
      installed: [...new Set([...(previous?.installed ?? []), version])].sort(),
    };
    writeState(installRoot, next);
    return next;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (stagedRelease !== null) fs.rmSync(stagedRelease, { recursive: true, force: true });
    throw error;
  }
}

function rollback(installRootInput) {
  const installRoot = path.resolve(installRootInput);
  const state = readState(installRoot);
  if (state === null) throw new Error("no install state");
  if (state.previous === null || state.previous === undefined) throw new Error("no previous version to roll back to");
  const targetVersion = safeVersion(state.previous);
  const currentVersion = safeVersion(state.active);
  const target = path.join(installRoot, "releases", targetVersion);
  const current = path.join(installRoot, "releases", currentVersion);
  const checkedTarget = verifyStage(target);
  if (!checkedTarget.ok) throw new Error(`rollback target is damaged: ${checkedTarget.problems.join("; ")}`);
  /* The current release may be damaged; rollback must still be able to switch
     back to an intact target. Keep its recorded tree digest for roll-forward. */
  let currentTree = null;
  try {
    const checkedCurrent = fs.existsSync(current) ? verifyStage(current) : { ok: false };
    if (checkedCurrent.ok) currentTree = checkedCurrent.manifest.treeSha256;
  } catch {
    currentTree = null;
  }
  const next = {
    ...state,
    active: targetVersion,
    previous: currentVersion,
    activeTreeSha256: checkedTarget.manifest.treeSha256,
    previousTreeSha256: currentTree ?? state.activeTreeSha256 ?? null,
  };
  writeState(installRoot, next);
  return next;
}

function recover(sourceInstallRootInput, newInstallRootInput) {
  const source = path.resolve(sourceInstallRootInput);
  const destination = path.resolve(newInstallRootInput);
  const state = readState(source);
  if (state === null) throw new Error("source install root has no install state");
  if (!Array.isArray(state.installed) || state.installed.length === 0) {
    throw new Error("source install state has no installed versions");
  }
  const installed = state.installed.map((version) => safeVersion(version));
  if (!installed.includes(state.active)) throw new Error("source active version is not in installed list");
  if (state.previous !== null && state.previous !== undefined && !installed.includes(state.previous)) {
    throw new Error("source previous version is not in installed list");
  }
  for (const version of installed) {
    const check = verifyStage(path.join(source, "releases", version));
    if (!check.ok) throw new Error(`source release ${version} is damaged: ${check.problems.join("; ")}`);
  }
  if (fs.existsSync(destination)) {
    if (!fs.statSync(destination).isDirectory() || fs.readdirSync(destination).length > 0) {
      throw new Error(`new install root is not empty: ${destination}`);
    }
    fs.rmSync(destination, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temp = `${destination}.recover-${process.pid}-${Date.now()}`;
  fs.rmSync(temp, { recursive: true, force: true });
  try {
    fs.mkdirSync(path.join(temp, "releases"), { recursive: true });
    for (const version of installed) {
      const from = path.join(source, "releases", version);
      const to = path.join(temp, "releases", version);
      fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
      const check = verifyStage(to);
      if (!check.ok) throw new Error(`recovered release ${version} failed verification: ${check.problems.join("; ")}`);
    }
    const next = {
      schema: StateSchema,
      active: state.active,
      previous: state.previous ?? null,
      activeTreeSha256: state.activeTreeSha256,
      previousTreeSha256: state.previousTreeSha256 ?? null,
      installed,
    };
    writeState(temp, next);
    fs.renameSync(temp, destination);
    return verifyInstall(destination);
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

function status(installRootInput) {
  return verifyInstall(installRootInput);
}

function main(argv) {
  const command = argv[0];
  if (command === "install") {
    const [packagePath, installRoot, version] = argv.slice(1);
    if (!packagePath || !installRoot || !version) throw new Error("usage: release-install.mjs install <zip|stageDir> <installRoot> <version>");
    const state = install(packagePath, installRoot, version);
    process.stdout.write(`release install: active=${state.active} previous=${String(state.previous)} installed=${state.installed.join(",")} tree=${state.activeTreeSha256}\n`);
    return;
  }
  if (command === "rollback") {
    const installRoot = argv[1];
    if (!installRoot) throw new Error("usage: release-install.mjs rollback <installRoot>");
    const state = rollback(installRoot);
    process.stdout.write(`release rollback: active=${state.active} previous=${String(state.previous)} tree=${state.activeTreeSha256}\n`);
    return;
  }
  if (command === "recover") {
    const [source, destination] = argv.slice(1);
    if (!source || !destination) throw new Error("usage: release-install.mjs recover <sourceInstallRoot> <newInstallRoot>");
    const state = recover(source, destination);
    process.stdout.write(`release recover: active=${state.active} previous=${String(state.previous)} installed=${state.installed.join(",")} activeVerified=${state.activeVerified} path=${state.activePath}\n`);
    return;
  }
  if (command === "status") {
    const installRoot = argv[1];
    if (!installRoot) throw new Error("usage: release-install.mjs status <installRoot>");
    process.stdout.write(`${JSON.stringify(status(installRoot), null, 2)}\n`);
    return;
  }
  throw new Error("usage: release-install.mjs install|rollback|recover|status ...");
}

export { install, rollback, recover, status };

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`release-install: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
