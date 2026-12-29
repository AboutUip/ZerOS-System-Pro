/**
 * W34 D1 boot/AP/provisioning/install-media regression.
 *
 * - Boot three ROM stages (Logo/Bios/Load) compiled from Boot/** and validated
 *   through the shared ImageContract/effective imageBytes budget.
 * - NAS provisioning gate validates exact 2/16/32/64 MiB ZBIN kernel/user/
 *   library/driver/AP payloads, resolves ZBIN dependency closure (reverse order,
 *   missing transitive dependency, cycle), rejects truncated/trailing/duplicate
 *   export/W+X/no-exec/over-budget/cross-section relocation corruptions, and
 *   keeps the installed tree unchanged on failure.
 * - Install media verification rejects a corrupted image and preserves the
 *   active release and install state (atomic install/rollback semantics).
 * - Real product CpuDispatch Worker/CpuRuntime path loads and runs the W31
 *   2/16/32/64 MiB kernel/user/library/driver/AP payloads, checks readonly
 *   mappings/no W+X/output/expected retirement, and exercises atomic rollback,
 *   library replacement, reverse/missing dependency, duplicate symbol,
 *   cross-section relocation, permission, budget, sandbox exhaustion and debug
 *   source location failures.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { firmwareTargets } from "./Build/Plan.mjs";
import {
  IMAGE_BUDGET_OCTETS,
  MATRIX_SIZES_MIB,
  MIB,
  TEXT_WORD,
  buildCrossSectionFixture,
  buildDependencyFixtures,
  buildExecuteFromDataFixture,
  buildLibraryMainStub,
  buildLibraryMissingExport,
  buildLibraryPayload,
  buildLibraryReplacement,
  buildRoleExecutable,
  createFixtureContext,
} from "./zbin-load-fixtures.mjs";
import { imageBudgetOctets, inspectImageBytes } from "./image-contract-host.mjs";
import {
  inspectBootRomImages,
  validateBootRomImages,
  validateProvisionedImages,
} from "../ZerOS-PRO/Hardware/Nas/Server/provision-images.mjs";
import { install, status } from "./release-install.mjs";
import { makeReleaseStage } from "./release-test-fixture.mjs";
import { verifyStage, writeManifest } from "./release-check.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const require = createRequire(import.meta.url);
const zbinView = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const debugSidecar = require(path.resolve(repo, "Compiler/ObrLanguageTools/codecs/debugSidecar.js"));
const work = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), "w34-boot-prov-"));

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
function readU64(bytes, at) {
  let value = 0n;
  for (let index = 7; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
  }
  return value;
}
function writeU64(bytes, at, value) {
  let current = BigInt.asUintN(64, BigInt(value));
  for (let index = 0; index < 8; index += 1) {
    bytes[at + index] = Number(current & 0xffn);
    current >>= 8n;
  }
}
function u64le(value) {
  const bytes = new Uint8Array(8);
  writeU64(bytes, 0, value);
  return bytes;
}
function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
function sectionEntryOffset(bytes, type) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = Number(view.getBigUint64(32, true));
  for (let index = 0; index < count; index += 1) {
    const at = 64 + index * 48;
    if (Number(view.getBigUint64(at, true)) === type) return at;
  }
  throw new Error(`ZBIN section ${String(type)} not found`);
}
function writeFile(root, relative, bytes) {
  const full = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
  return full;
}
function duplicateExportBytes(bytes) {
  const parsed = inspectImageBytes(bytes, { role: "any" }).zbin;
  assert.ok(parsed !== null && parsed.exports.length >= 2, "fixture has at least two exports");
  const copy = Uint8Array.from(bytes);
  writeU64(copy, Number(parsed.exports[1].fileOffset), BigInt(parsed.exports[0].nameOffset));
  return copy;
}
function badCrossRelocationRange(cross) {
  const parsed = inspectImageBytes(cross.bytes, { role: "any" }).zbin;
  assert.ok(parsed !== null);
  const codeFileSize = Number(parsed.sections.find((section) => section.type === 1).fileSize);
  const rel0 = parsed.relocations[0];
  assert.ok(rel0 !== undefined, "cross fixture has relocations");
  const copy = Uint8Array.from(cross.bytes);
  writeU64(copy, Number(rel0.fileOffset) + 8, BigInt(codeFileSize + 8));
  return copy;
}
function overBudgetBytes(bytes) {
  const copy = Uint8Array.from(bytes);
  const dataEntry = sectionEntryOffset(copy, 3);
  writeU64(copy, dataEntry + 24, BigInt(IMAGE_BUDGET_OCTETS));
  return copy;
}
function rightsBytes(bytes, rights) {
  const copy = Uint8Array.from(bytes);
  writeU64(copy, 64 + 40, BigInt(rights));
  return copy;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

try {
  /* ---------------------------------------------------------------------- */
  /* 1. Boot three stages share ImageContract/effective imageBytes.          */
  /* ---------------------------------------------------------------------- */

  const bootTargets = firmwareTargets(repo);
  assert.deepEqual(bootTargets.map((item) => item.id).sort(), ["Bios", "Load", "Logo"]);
  for (const target of bootTargets) {
    assert.ok(target.sources.length >= 2, `${target.id} has Boot sources`);
    assert.equal(target.imageRole, "exec");
  }
  assert.equal(bootTargets.find((item) => item.id === "Load").slot, 3, "Boot/Load targets core 3 slot");
  assert.ok(bootTargets.find((item) => item.id === "Load").sources.some((file) => file.endsWith(path.join("Kernel", "Exec", "imagecheck.obr"))),
    "Boot/Load links shared imagecheck");
  const bootDir = path.join(work, "boot-roms");
  fs.mkdirSync(bootDir, { recursive: true });
  const obrc = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
  for (const target of bootTargets) {
    const out = path.join(bootDir, target.id);
    const compiled = spawnSync(obrc, [...target.sources, "--legacy", ...target.flags, "-o", out], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      timeout: 120000,
    });
    assert.equal(compiled.status, 0, `compile Boot/${target.id} failed:\n${compiled.stdout}\n${compiled.stderr}`);
  }
  const bootImages = validateBootRomImages(bootDir);
  assert.equal(bootImages.checked, 3);
  assert.equal(Object.values(bootImages.formats).reduce((sum, count) => sum + count, 0), 3);
  for (const name of ["Logo", "Bios", "Load"]) {
    assert.ok(bootImages.images[name] !== undefined, `${name} validated`);
    assert.ok(BigInt(bootImages.images[name].effectiveImageBytes) > 0n);
    assert.ok(BigInt(bootImages.images[name].effectiveImageBytes) <= BigInt(imageBudgetOctets()));
  }
  const badBootDir = path.join(work, "boot-roms-bad");
  fs.mkdirSync(badBootDir, { recursive: true });
  for (const name of ["Logo", "Bios", "Load"]) {
    fs.copyFileSync(path.join(bootDir, name), path.join(badBootDir, name));
  }
  fs.writeFileSync(path.join(badBootDir, "Load"), concatBytes(fs.readFileSync(path.join(badBootDir, "Load")), Uint8Array.of(0)));
  const badBoot = inspectBootRomImages(badBootDir);
  assert.equal(badBoot.ok, false);
  assert.ok(badBoot.problems.some((item) => item.includes("firmware Load")), badBoot.problems.join("; "));
  assert.throws(() => validateBootRomImages(badBootDir), /provision firmware contract failed/);

  /* ---------------------------------------------------------------------- */
  /* 2. Build W31 real fixtures: 5 roles x 2/16/32/64 MiB + failures.       */
  /* ---------------------------------------------------------------------- */

  const fixtureDir = path.join(work, "fixtures");
  const ctx = createFixtureContext(repo, fixtureDir);
  const roleFixtures = new Map();
  const libraryFixtures = new Map();
  for (const mib of MATRIX_SIZES_MIB) {
    const target = BigInt(mib) * MIB;
    for (const roleId of ["kernel", "user", "driver", "ap"]) {
      roleFixtures.set(`${roleId}:${mib}`, buildRoleExecutable(ctx, inspectImageBytes, roleId, target));
    }
    libraryFixtures.set(mib, buildLibraryPayload(ctx, inspectImageBytes, target));
  }
  const mainStub = buildLibraryMainStub(ctx, inspectImageBytes);
  const libReplacement = buildLibraryReplacement(ctx, inspectImageBytes, 99n);
  const libMissingExport = buildLibraryMissingExport(ctx, inspectImageBytes);
  const deps = buildDependencyFixtures(ctx, inspectImageBytes);
  const cross = buildCrossSectionFixture(ctx, inspectImageBytes);
  const execData = buildExecuteFromDataFixture(ctx, inspectImageBytes);
  const user2 = roleFixtures.get("user:2");
  const user64 = roleFixtures.get("user:64");
  const kernel2 = roleFixtures.get("kernel:2");

  /* ---------------------------------------------------------------------- */
  /* 3. NAS provisioning validation: full matrix + dependency closure.       */
  /* ---------------------------------------------------------------------- */

  const root = path.join(work, "Root");
  const requiredExec = kernel2.bytes;
  const requiredLibrary = libraryFixtures.get(2).bytes;
  writeFile(root, "kernel/start", kernel2.bytes);
  writeFile(root, "kernel/init", requiredExec);
  writeFile(root, "os/sh", requiredExec);
  writeFile(root, "os/display", requiredExec);
  writeFile(root, "os/session", requiredExec);
  writeFile(root, "bin/ls", requiredExec);
  writeFile(root, "bin/true", requiredExec);
  writeFile(root, "lib/nic.zdll", requiredLibrary);
  writeFile(root, "lib/time.zdll", requiredLibrary);
  const libraryModuleNames = new Map([[2, "wliba"], [16, "wlibb"], [32, "wlibc"], [64, "wlibd"]]);
  for (const mib of MATRIX_SIZES_MIB) {
    writeFile(root, `kernel/w34-kernel-${String(mib)}`, roleFixtures.get(`kernel:${mib}`).bytes);
    writeFile(root, `os/w34-user-${String(mib)}`, roleFixtures.get(`user:${mib}`).bytes);
    writeFile(root, `app/w34-ap-${String(mib)}`, roleFixtures.get(`ap:${mib}`).bytes);
    writeFile(root, `drivers/w34-driver-${String(mib)}.zo`, roleFixtures.get(`driver:${mib}`).bytes);
    writeFile(root, `lib/${libraryModuleNames.get(mib)}.zdll`, libraryFixtures.get(mib).bytes);
  }
  writeFile(root, "lib/matlib.zdll", libraryFixtures.get(16).bytes);
  writeFile(root, "bin/w34-mainlib", mainStub.bytes);
  writeFile(root, "lib/liba.zdll", deps.liba.bytes);
  writeFile(root, "lib/libb.zdll", deps.libb.bytes);
  writeFile(root, "bin/w34-dep", deps.mainDep.bytes);
  writeFile(root, "bin/w34-cross", cross.bytes);
  writeFile(root, "bin/w34-execdata", execData.bytes);
  writeFile(root, "bin/w34-execdata.debug", execData.debugBytes);

  const provisioned = validateProvisionedImages(root);
  assert.ok(provisioned.checked >= 4 + 5 * 4 + 5, "all provisioned images checked");
  assert.ok((provisioned.formats.ZBIN ?? 0) >= 4 + 5 * 4, "ZBIN roles validated through provisioning");
  assert.equal(provisioned.problems.length, 0);
  // .debug sidecar is metadata, not an image, and is ignored by the gate.
  assert.equal(fs.existsSync(path.join(root, "bin/w34-execdata.debug")), true);
  const rootImagesBefore = fs.readdirSync(root, { recursive: true })
    .filter((name) => typeof name === "string" && fs.statSync(path.join(root, name)).isFile())
    .map((name) => `${name}:${sha256(fs.readFileSync(path.join(root, name)))}`)
    .sort();

  function expectProvisionFailure(label, relative, bytes, pattern) {
    const full = writeFile(root, relative, bytes);
    try {
      assert.throws(() => validateProvisionedImages(root), (error) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.includes(`image ${relative}`) || error.message.includes(relative), `${label}: ${error.message}`);
        if (pattern !== undefined) assert.match(error.message, pattern, `${label}: ${error.message}`);
        return true;
      }, `${label} rejected by provision gate`);
    } finally {
      fs.rmSync(full, { force: true });
    }
  }

  expectProvisionFailure("truncated", "bin/w34-bad-trunc", user2.bytes.subarray(0, user2.bytes.length - 1), /ZBIN_TRUNCATED|IMAGE_FORMAT/u);
  expectProvisionFailure("trailing", "bin/w34-bad-trail", concatBytes(user2.bytes, Uint8Array.of(0)), /ZBIN_TRAILING_BYTES/u);
  expectProvisionFailure("duplicate export", "bin/w34-bad-dup", duplicateExportBytes(user2.bytes), /ZBIN_SYM_DUPLICATE_EXPORT/u);
  expectProvisionFailure("W+X rights", "bin/w34-bad-wx", rightsBytes(user2.bytes, 7), /ZBIN_SECTION_RIGHTS/u);
  expectProvisionFailure("no-exec rights", "bin/w34-bad-noexec", rightsBytes(user2.bytes, 1), /ZBIN_SECTION_RIGHTS/u);
  expectProvisionFailure("over budget", "bin/w34-bad-budget", overBudgetBytes(user64.bytes), /IMAGE_SIZE_LIMIT/u);
  expectProvisionFailure("cross-section relocation", "bin/w34-bad-reloc", badCrossRelocationRange(cross), /ZBIN_REL_RANGE/u);
  expectProvisionFailure("wrong role kind", "bin/w34-bad-role", libraryFixtures.get(2).bytes, /ZBIN_ROLE|ZBIN_NOT_LOADABLE/u);
  assert.throws(() => inspectImageBytes(user2.bytes, { role: "exec", allowExecute: false }), (error) => error.code === "ZBIN_PERMISSION");

  // Missing transitive dependency and reverse order closure.
  const libbPath = path.join(root, "lib/libb.zdll");
  const libbBytes = fs.readFileSync(libbPath);
  fs.rmSync(libbPath);
  assert.throws(() => validateProvisionedImages(root), (error) => /ZBIN_MISSING_DEPENDENCY/u.test(error.message));
  fs.writeFileSync(libbPath, libbBytes);
  validateProvisionedImages(root);
  writeFile(root, "lib/libca.zdll", deps.cycleA.bytes);
  writeFile(root, "lib/libcb.zdll", deps.cycleB.bytes);
  assert.throws(() => validateProvisionedImages(root), (error) => /ZBIN_DEPENDENCY_CYCLE/u.test(error.message));
  fs.rmSync(path.join(root, "lib/libca.zdll"));
  fs.rmSync(path.join(root, "lib/libcb.zdll"));
  validateProvisionedImages(root);
  // Old tree preserved: all files that existed before failure cases are intact.
  const rootImagesAfter = fs.readdirSync(root, { recursive: true })
    .filter((name) => typeof name === "string" && fs.statSync(path.join(root, name)).isFile())
    .map((name) => `${name}:${sha256(fs.readFileSync(path.join(root, name)))}`)
    .sort();
  assert.deepEqual(rootImagesAfter, rootImagesBefore, "failed provisioning checks leave installed images unchanged");

  /* ---------------------------------------------------------------------- */
  /* 4. Install media: corrupted image rejected, active release preserved.   */
  /* ---------------------------------------------------------------------- */

  const installWork = path.join(work, "install-media");
  const installRoot = path.join(installWork, "install");
  const stageOne = makeReleaseStage(path.join(installWork, "stage1"), "1.0.0", { tag: "w34-one" });
  const first = install(stageOne, installRoot, "1.0.0");
  assert.equal(first.active, "1.0.0");
  const stageBad = makeReleaseStage(path.join(installWork, "stage-bad"), "9.9.9", { tag: "w34-bad" });
  const badImagePath = path.join(stageBad, "ZerOS-PRO/Hardware/Nas/Root/bin/true");
  fs.writeFileSync(badImagePath, concatBytes(fs.readFileSync(badImagePath), Uint8Array.of(0)));
  writeManifest(stageBad, "9.9.9");
  const beforeInstall = status(installRoot);
  assert.throws(() => install(stageBad, installRoot, "9.9.9"), /verification failed/u);
  const afterInstall = status(installRoot);
  assert.equal(afterInstall.active, "1.0.0");
  assert.equal(afterInstall.activeTreeSha256, beforeInstall.activeTreeSha256);
  assert.equal(afterInstall.activeVerified, true);
  assert.equal(fs.existsSync(path.join(installRoot, "releases", "9.9.9")), false);
  assert.equal(fs.readdirSync(installRoot).some((name) => name.startsWith(".staging-")), false);

  /* ZBIN install media: shared ImageContract + dependency-aware closure. */
  const zbinStage = makeReleaseStage(path.join(installWork, "stage-zbin"), "1.1.0", { tag: "w39-zbin" });
  const zbinRoot = path.join(zbinStage, "ZerOS-PRO/Hardware/Nas/Root");
  const zbinUser = roleFixtures.get("user:2").bytes;
  const zbinLib = libraryFixtures.get(2).bytes;
  for (const relative of ["kernel/start", "kernel/init", "os/sh", "os/display", "os/session", "bin/ls", "bin/true"]) {
    writeFile(zbinRoot, relative, zbinUser);
  }
  writeFile(zbinRoot, "lib/nic.zdll", zbinLib);
  writeFile(zbinRoot, "lib/time.zdll", zbinLib);
  writeFile(zbinRoot, "lib/matlib.zdll", zbinLib);
  writeFile(zbinRoot, "bin/w39-mainlib", mainStub.bytes);
  writeManifest(zbinStage, "1.1.0");
  const zbinVerified = verifyStage(zbinStage);
  assert.equal(zbinVerified.ok, true, zbinVerified.problems.join("; "));
  assert.ok(zbinVerified.problems.length === 0);
  const zbinInstallRoot = path.join(installWork, "install-zbin");
  const zbinInstalled = install(zbinStage, zbinInstallRoot, "1.1.0");
  assert.equal(zbinInstalled.active, "1.1.0");
  assert.equal(status(zbinInstallRoot).activeVerified, true);

  const zbinBadTrail = makeReleaseStage(path.join(installWork, "stage-zbin-trail"), "1.1.1", { tag: "w39-zbin-trail" });
  const trailRoot = path.join(zbinBadTrail, "ZerOS-PRO/Hardware/Nas/Root");
  for (const relative of ["kernel/start", "kernel/init", "os/sh", "os/display", "os/session", "bin/ls", "bin/true"]) {
    writeFile(trailRoot, relative, zbinUser);
  }
  writeFile(trailRoot, "lib/nic.zdll", zbinLib);
  writeFile(trailRoot, "lib/time.zdll", zbinLib);
  writeFile(trailRoot, "lib/matlib.zdll", zbinLib);
  writeFile(trailRoot, "bin/w39-mainlib", mainStub.bytes);
  writeFile(trailRoot, "bin/w39-bad", concatBytes(mainStub.bytes, Uint8Array.of(0)));
  writeManifest(zbinBadTrail, "1.1.1");
  assert.throws(() => install(zbinBadTrail, zbinInstallRoot, "1.1.1"), /verification failed/u);
  const zbinBadDep = makeReleaseStage(path.join(installWork, "stage-zbin-dep"), "1.1.2", { tag: "w39-zbin-dep" });
  const depRoot = path.join(zbinBadDep, "ZerOS-PRO/Hardware/Nas/Root");
  for (const relative of ["kernel/start", "kernel/init", "os/sh", "os/display", "os/session", "bin/ls", "bin/true"]) {
    writeFile(depRoot, relative, zbinUser);
  }
  writeFile(depRoot, "lib/nic.zdll", zbinLib);
  writeFile(depRoot, "lib/time.zdll", zbinLib);
  writeFile(depRoot, "lib/matlib.zdll", zbinLib);
  writeFile(depRoot, "bin/w39-mainlib", mainStub.bytes);
  writeManifest(zbinBadDep, "1.1.2");
  assert.equal(verifyStage(zbinBadDep).ok, true, "ZBIN dependency stage baseline valid");
  fs.rmSync(path.join(depRoot, "lib/matlib.zdll"));
  writeManifest(zbinBadDep, "1.1.2");
  assert.throws(() => install(zbinBadDep, zbinInstallRoot, "1.1.2"), /verification failed/u);
  const zbinAfterBad = status(zbinInstallRoot);
  assert.equal(zbinAfterBad.active, "1.1.0");
  assert.equal(zbinAfterBad.activeVerified, true);
  assert.equal(fs.existsSync(path.join(zbinInstallRoot, "releases", "1.1.1")), false);
  assert.equal(fs.existsSync(path.join(zbinInstallRoot, "releases", "1.1.2")), false);

  /* ---------------------------------------------------------------------- */
  /* 5. Real CpuDispatch Worker/CpuRuntime load matrix + failures.          */
  /* ---------------------------------------------------------------------- */

  const workerWork = path.join(work, "cpu-path");
  fs.mkdirSync(workerWork, { recursive: true });
  const shared = {
    absWorkingDir: repo,
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "warning",
  };
  for (const [name, entry] of [
    ["CpuDispatch", "ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch.ts"],
    ["CoreDispatch", "ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts"],
  ]) {
    await build({ ...shared, entryPoints: [path.resolve(repo, entry)], outfile: path.join(workerWork, `${name}.mjs`) });
  }
  const bootPath = path.join(workerWork, "boot.mjs");
  fs.writeFileSync(bootPath, `
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
globalThis.self = globalThis;
globalThis.crossOriginIsolated = true;
if (typeof globalThis.ImageBitmap !== "function") globalThis.ImageBitmap = class ImageBitmap {};
globalThis.postMessage = (message) => parentPort.postMessage(message);
const pending = [];
let accept = null;
parentPort.on("message", (data) => {
  if (accept === null) pending.push(data);
  else accept(data);
});
const mod = await import(pathToFileURL(workerData.bundle).href);
let value = mod;
for (const part of workerData.acceptPath.split(".")) value = value?.[part];
if (typeof value !== "function") throw new Error("missing accept " + workerData.acceptPath);
accept = value;
for (const data of pending.splice(0)) accept(data);
parentPort.postMessage({ kind: "ready" });
`);
  function openWorker(bundle, acceptPath) {
    const worker = new Worker(bootPath, { workerData: { bundle, acceptPath } });
    const pending = [];
    const waiters = [];
    const errors = [];
    worker.on("message", (data) => {
      pending.push(data);
      for (const waiter of waiters.slice()) {
        const index = pending.findIndex((item) => waiter.predicate(item));
        if (index >= 0) {
          const [matched] = pending.splice(index, 1);
          waiters.splice(waiters.indexOf(waiter), 1);
          clearTimeout(waiter.timer);
          waiter.resolve(matched);
        }
      }
    });
    worker.on("error", (error) => {
      errors.push(error);
      for (const waiter of waiters.slice()) {
        clearTimeout(waiter.timer);
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.reject(error);
      }
    });
    function wait(predicate, label, timeout = 30000) {
      const index = pending.findIndex((item) => predicate(item));
      if (index >= 0) {
        const [matched] = pending.splice(index, 1);
        return Promise.resolve(matched);
      }
      if (errors.length > 0) return Promise.reject(errors[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            reject(new Error(`timeout waiting ${label}: pending=${JSON.stringify(pending.slice(-3))}`));
          }, timeout),
        };
        waiters.push(waiter);
      });
    }
    return { worker, post: (msg, transfer) => worker.postMessage(msg, transfer), wait };
  }

  const cpu = openWorker(path.join(workerWork, "CpuDispatch.mjs"), "ZerOS.Hardware.Cpu.acceptCpuMessage");
  const core = openWorker(path.join(workerWork, "CoreDispatch.mjs"), "ZerOS.Hardware.Cpu.acceptCoreMessage");
  try {
    await cpu.wait((m) => m.kind === "ready", "cpu ready");
    await core.wait((m) => m.kind === "ready", "core ready");
    const boardChannel = new MessageChannel();
    const cpuChannel = new MessageChannel();
    boardChannel.port1.onmessage = () => undefined;
    boardChannel.port1.start();
    core.post({
      kind: "core",
      ordinal: 0,
      boardPort: boardChannel.port2,
      cpuPort: cpuChannel.port2,
    }, [boardChannel.port2, cpuChannel.port2]);
    cpu.post({ kind: "bind", supported: ["ZCP3"], clockOrigin: performance.now() });
    await cpu.wait((m) => m.kind === "seated", "seated");
    cpu.post({ kind: "mount", ordinal: 0, port: cpuChannel.port1 }, [cpuChannel.port1]);
    let ticket = 1;
    async function query(extra = {}) {
      const id = ticket;
      ticket += 1;
      cpu.post({ kind: "zbin-query", ticket: id, ordinal: 0, ...extra });
      return await cpu.wait((m) => m.kind === "zbin-result" && m.ticket === id, "zbin-result");
    }
    async function runBinary(binary, libraries = undefined, expected = "ok") {
      cpu.post({ kind: "run", binary, ...(libraries === undefined ? {} : { libraries }) });
      return await cpu.wait((m) => m.kind === expected || (expected === "ok" && m.kind === "fault"), "run result");
    }
    async function seatBinary(binary, libraries = undefined) {
      cpu.post({ kind: "seat", ordinal: 0, binary, ...(libraries === undefined ? {} : { libraries }) });
      return await cpu.wait((m) => m.kind === "ok" || m.kind === "fault", "seat result");
    }
    async function readExportWord(symbol, length = 32) {
      const located = await query({ symbol });
      assert.equal(located.ok, true, `symbol ${symbol} query: ${located.message ?? ""}`);
      assert.equal(typeof located.exportAddress, "string", `symbol ${symbol} exported`);
      const memory = await query({ address: BigInt(located.exportAddress), length });
      assert.equal(memory.ok, true, `memory query ${symbol}: ${memory.message ?? ""}`);
      return memory.memoryHex;
    }
    function expectedRoleHex(fixture) {
      return Buffer.from(concatBytes(
        u64le(fixture.labelWord),
        u64le(fixture.doubleWord),
        u64le(fixture.doubleWord),
        u64le(TEXT_WORD),
      )).toString("hex");
    }
    function expectedLibraryHex(lib) {
      const combined = BigInt.asUintN(64, lib.labelWord + lib.dataValue);
      return Buffer.from(concatBytes(
        u64le(combined),
        u64le(lib.labelWord),
        u64le(combined),
        u64le(TEXT_WORD),
      )).toString("hex");
    }

    const matrix = [];
    for (const mib of MATRIX_SIZES_MIB) {
      const target = BigInt(mib) * MIB;
      for (const roleId of ["kernel", "user", "driver", "ap"]) {
        const fixture = roleFixtures.get(`${roleId}:${mib}`);
        const outcome = await runBinary(fixture.bytes);
        assert.equal(outcome.kind, "ok", `${roleId} ${mib} MiB real CpuDispatch run failed: ${outcome.message ?? ""}`);
        const result = await query();
        assert.equal(result.ok, true);
        const report = result.report;
        assert.equal(report.halted, true, `${roleId} ${mib} MiB halted`);
        assert.equal(report.faulted, false);
        assert.equal(report.retired, fixture.expectedRetired);
        const mappings = report.mappings;
        assert.ok(mappings.some((item) => item.label === "main:CODE" && item.rights === "r-x"));
        assert.ok(mappings.some((item) => item.label === "main:DATA" && item.rights === "rw-"));
        assert.ok(mappings.every((item) => item.rights !== "rwx"));
        const output = await readExportWord("data_out", 32);
        assert.equal(output, expectedRoleHex(fixture), `${roleId} ${mib} MiB DATA output`);
        matrix.push({ role: roleId, mib, effectiveImageBytes: fixture.target.toString(), output });
      }
      const lib = libraryFixtures.get(mib);
      const libOutcome = await runBinary(mainStub.bytes, [{ name: "matlib", bytes: lib.bytes }]);
      assert.equal(libOutcome.kind, "ok", `library ${mib} MiB real CpuDispatch run failed: ${libOutcome.message ?? ""}`);
      const libResult = await query();
      assert.equal(libResult.ok, true);
      const libReport = libResult.report;
      assert.equal(libReport.halted, true);
      assert.equal(libReport.faulted, false);
      assert.equal(libReport.retired, 21);
      assert.ok(libReport.mappings.some((item) => item.label === "matlib:DATA" && item.rights === "rw-"));
      assert.ok(libReport.mappings.some((item) => item.label === "matlib:CODE" && item.rights === "r-x"));
      assert.ok(libReport.mappings.every((item) => item.rights !== "rwx"));
      const libOutput = await readExportWord("data_out", 32);
      assert.equal(libOutput, expectedLibraryHex(lib), `library ${mib} MiB DATA output`);
      matrix.push({ role: "library", mib, effectiveImageBytes: lib.target.toString(), output: libOutput });
    }
    assert.equal(matrix.length, 20, "5 roles x 4 sizes loaded through real CpuDispatch/CpuRuntime");

    // Library next-launch replacement and failed replacement preserve old space.
    const lib64 = libraryFixtures.get(64);
    const run64 = await runBinary(mainStub.bytes, [{ name: "matlib", bytes: lib64.bytes }]);
    assert.equal(run64.kind, "ok", run64.message ?? "");
    const lib64Report = await query();
    const lib64Snapshot = JSON.stringify(lib64Report.report);
    assert.equal(lib64Report.report.registers[0], lib64.labelWord.toString());
    const replaceOutcome = await runBinary(mainStub.bytes, [{ name: "matlib", bytes: libReplacement.bytes }]);
    assert.equal(replaceOutcome.kind, "ok", replaceOutcome.message ?? "");
    const replacementReport = await query();
    assert.equal(replacementReport.report.registers[0], String(libReplacement.labelWord));
    const replacementSnapshot = JSON.stringify(replacementReport.report);
    assert.notEqual(replacementSnapshot, lib64Snapshot);
    const badReplace = await seatBinary(mainStub.bytes, [{ name: "matlib", bytes: libMissingExport.bytes }]);
    assert.equal(badReplace.kind, "fault", "missing exported symbol library rejected");
    const afterBadReplace = await query();
    assert.equal(JSON.stringify(afterBadReplace.report), replacementSnapshot, "failed library replacement preserves old installation");

    // Reverse dependency order succeeds; missing dependency fails atomically.
    const reverse = await runBinary(deps.mainTwo.bytes, [
      { name: "libb2", bytes: deps.libb2.bytes },
      { name: "liba2", bytes: deps.liba2.bytes },
    ]);
    assert.equal(reverse.kind, "ok", reverse.message ?? "");
    const reverseReport = await query();
    assert.equal(reverseReport.report.halted, true);
    const reverseWords = await readExportWord("data_out", 8);
    assert.equal(readU64(Buffer.from(reverseWords, "hex"), 0), 42n);
    const reverseSnapshot = JSON.stringify(reverseReport.report);
    const missingDep = await seatBinary(deps.mainTwo.bytes, [{ name: "liba2", bytes: deps.liba2.bytes }]);
    assert.equal(missingDep.kind, "fault", "missing dependency rejected");
    const afterMissing = await query();
    assert.equal(JSON.stringify(afterMissing.report), reverseSnapshot, "missing dependency preserves old space");

    // Cross-section relocation fixture runs through real runtime and keeps values.
    const crossOutcome = await runBinary(cross.bytes);
    assert.equal(crossOutcome.kind, "ok", crossOutcome.message ?? "");
    const crossReport = await query();
    assert.equal(crossReport.report.halted, true);
    assert.equal(crossReport.report.retired, 16);
    assert.equal(crossReport.report.registers[5], "42");
    assert.equal(crossReport.report.registers[9], "63");
    const crossWords = await readExportWord("data_out", 16);
    assert.equal(readU64(Buffer.from(crossWords, "hex"), 0), 42n);
    assert.equal(readU64(Buffer.from(crossWords, "hex"), 8), 63n);

    // Failure corpus through the real seat path preserves the previous installation.
    const baselineRun = await runBinary(user2.bytes);
    assert.equal(baselineRun.kind, "ok");
    const baselineReport = (await query()).report;
    const baselineSnapshot = JSON.stringify(baselineReport);
    const seatFailures = [
      ["truncated", user2.bytes.subarray(0, user2.bytes.length - 1)],
      ["trailing", concatBytes(user2.bytes, Uint8Array.of(0))],
      ["duplicate export", duplicateExportBytes(user2.bytes)],
      ["W+X rights", rightsBytes(user2.bytes, 7)],
      ["no-exec rights", rightsBytes(user2.bytes, 1)],
      ["over-budget", overBudgetBytes(user64.bytes)],
      ["cross-section relocation", badCrossRelocationRange(cross)],
    ];
    for (const [label, bytes] of seatFailures) {
      const outcome = await seatBinary(bytes);
      assert.equal(outcome.kind, "fault", `${label} rejected by real seat path`);
      const preserved = await query();
      assert.equal(JSON.stringify(preserved.report), baselineSnapshot, `${label} preserves old installation/space`);
    }

    // Debug source location: execute-from-DATA faults at pc=0x1010 with source line 41.
    const execOutcome = await runBinary(execData.bytes);
    assert.equal(execOutcome.kind, "fault", "execute-from-DATA faults in real runtime");
    const execReport = await query();
    assert.equal(execReport.report.faulted, true);
    assert.ok(String(execReport.report.fault).includes("0x10"), String(execReport.report.fault));
    assert.ok(String(execReport.report.fault).includes("DENIED"), String(execReport.report.fault));
    assert.ok(String(execReport.report.fault).includes("mapping is not executable"), String(execReport.report.fault));
    const parsedExec = zbinView.parseZbin(execData.bytes);
    const validatedDebug = zbinView.validateZbinDebug(execData.debugBytes, parsedExec);
    assert.equal(validatedDebug.entries[1].line, 41);
    assert.equal(validatedDebug.entries[1].file, "execdata.obr");
    assert.equal(validatedDebug.entries[1].function, "execFromData");
    const location = zbinView.debugErrorLocationAtPc(execData.debugBytes, 0x1010);
    assert.equal(location, "pc=0x0000000000001010 instruction #1 (line 41) file=execdata.obr function=execFromData");
    assert.equal(typeof debugSidecar.parseDebug(execData.debugBytes), "object");

    // Debug source-location runtime path with source maps attached.
    const { outputFiles: sandboxOut } = await build({
      stdin: {
        contents: `import { ZerOS as RuntimeRoot } from "./Native/ZbinRuntime";
          import { ZerOS as SandboxRoot } from "../Sandbox/Bootstrap/SandboxRuntime";
          export const Runtime = RuntimeRoot.Hardware.Cpu;
          export const Sandbox = SandboxRoot.Hardware.Sandbox;`,
        resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
        sourcefile: "w34-runtime-sandbox-entry.ts",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      target: "es2022",
    });
    const sandboxModule = await import("data:text/javascript;base64," + Buffer.from(sandboxOut[0].contents).toString("base64"));
    const sourceSites = validatedDebug.entries.map((entry) => ({
      line: entry.line,
      file: entry.file,
      function: entry.function,
    }));
    const debugRuntime = new sandboxModule.Runtime.ZbinRuntime();
    const debugInstalled = debugRuntime.loadExecutable(execData.bytes, {
      addressSpace: { start: 0x1000n, end: 0x100000n },
      sourceFile: "execdata.obr",
      sourceSites,
    });
    const debugOutcome = debugInstalled.core.runSlice(100);
    assert.equal(debugOutcome.kind, "fault");
    assert.equal(debugOutcome.fault.pc, 0x1010n);
    assert.equal(debugOutcome.fault.source.file, "execdata.obr");
    assert.equal(debugOutcome.fault.source.line, 41);
    assert.equal(debugOutcome.fault.source.functionName, "execFromData");

    // SandboxRuntime effective imageBytes budget exhaustion.
    const createSandboxRuntime = sandboxModule.Sandbox.createSandboxRuntime;
    const sandboxDefault = createSandboxRuntime();
    assert.equal(sandboxDefault.imageBytesMax, 67108864);
    assert.throws(() => sandboxDefault.validateImage(overBudgetBytes(user64.bytes)), (error) => error.code === "IMAGE_SIZE_LIMIT");
    for (const mib of MATRIX_SIZES_MIB) {
      const target = Number(BigInt(mib) * MIB);
      const exact = createSandboxRuntime({ imageBytesMax: target });
      assert.equal(exact.validateImage(roleFixtures.get(`user:${mib}`).bytes).effectiveImageBytes, BigInt(target));
      const below = createSandboxRuntime({ imageBytesMax: target - 1 });
      assert.throws(() => below.validateImage(roleFixtures.get(`user:${mib}`).bytes), (error) => error.code === "IMAGE_SIZE_LIMIT");
    }

    console.log(
      "w34-boot-provisioning: Boot Logo/Bios/Load shared ImageContract validated; provisioning 5-role 2/16/32/64 MiB " +
        "ZBIN closure/corruption checks + immutable failure tree; install-media corrupt image rejected with active release preserved; " +
        "real CpuDispatch/CpuRuntime 20-cell matrix + library replacement/rollback + reverse/missing dependency + cross-section " +
        "relocation + ABI permission/budget/sandbox/debug location failures ok",
    );
  } finally {
    try { await cpu.worker.terminate(); } catch { /* closed */ }
    try { await core.worker.terminate(); } catch { /* closed */ }
  }
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
}
