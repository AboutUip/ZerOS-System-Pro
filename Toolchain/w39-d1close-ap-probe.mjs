/**
 * W39 D1 real AP/core reseat probe through CpuDispatch on the built headless
 * product machine (isolated NAS port 18778).
 *
 * Compiles real ZBIN AP fixtures at effective imageBytes 2/16/32/64 MiB and
 * drives session.page.IrqTest({op:"reseatAp",cpu:3,...}). Before any positive
 * reseat, malformed/truncated/trailing/over-budget/wrong-role/malformed-ZNB1
 * images must be rejected with RESEAT_IMAGE while the running shell survives.
 * Each positive reseat installs through ImageContract/ZbinImage planning,
 * boots through nativeApBootDirect, reports readonly mappings and writes
 * proof hex from DATA; subsequent rejected images must preserve the previous
 * ZBIN installation/report/data exactly.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MIB,
  TEXT_WORD,
  buildLibraryPayload,
  buildRoleExecutable,
  createFixtureContext,
} from "./zbin-load-fixtures.mjs";
import { inspectImageBytes } from "./image-contract-host.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const rootDir = path.join(repo, "ZEROS-PRO/Hardware/Nas/Root");
const headless = path.join(repo, "dev/Debug/headless-boot");
const defaultPort = 18778;
const SIZES = [2, 16, 32, 64];

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function snapshotDir(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).sort() : [];
}
function removeNewEntries(dir, baseline) {
  if (!fs.existsSync(dir)) return;
  const base = new Set(baseline);
  for (const entry of fs.readdirSync(dir, { recursive: true }).map(String).sort((a, b) => b.length - a.length)) {
    if (base.has(entry)) continue;
    try { fs.rmSync(path.join(dir, entry), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}
function u64le(value) {
  const out = new Uint8Array(8);
  let current = BigInt.asUintN(64, BigInt(value));
  for (let index = 0; index < 8; index += 1) {
    out[index] = Number(current & 0xffn);
    current >>= 8n;
  }
  return out;
}
function expectedRoleHex(fixture) {
  return Buffer.from(concatBytes(
    u64le(fixture.labelWord),
    u64le(fixture.doubleWord),
    u64le(fixture.doubleWord),
    u64le(TEXT_WORD),
  )).toString("hex");
}
function parseArgs(argv) {
  const options = { port: defaultPort, result: null, workDir: null };
  for (const arg of argv) {
    if (arg.startsWith("--port=")) options.port = Number(arg.slice("--port=".length));
    else if (arg.startsWith("--result=")) options.result = path.resolve(arg.slice("--result=".length));
    else if (arg.startsWith("--work-dir=")) options.workDir = path.resolve(arg.slice("--work-dir=".length));
  }
  return options;
}
function patchHeadless(outDir, port) {
  const srcBuild = path.join(headless, "build");
  const manifestPath = path.join(srcBuild, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), `headless build manifest missing at ${manifestPath}`);
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of fs.readdirSync(srcBuild)) {
    const from = path.join(srcBuild, name);
    if (!fs.statSync(from).isFile()) continue;
    const to = path.join(outDir, name);
    if (name.endsWith(".mjs")) {
      const text = fs.readFileSync(from, "utf8").split("ws://127.0.0.1:8765/fs").join(`ws://127.0.0.1:${String(port)}/fs`);
      fs.writeFileSync(to, text);
    } else {
      fs.copyFileSync(from, to);
    }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"));
  manifest.outputDir = outDir;
  manifest.workerEntry = path.join(headless, "lib/worker-entry.mjs");
  manifest.machine = path.join(outDir, "Machine.mjs");
  for (const key of Object.keys(manifest.bundles)) {
    manifest.bundles[key] = path.join(outDir, path.basename(manifest.bundles[key]));
  }
  fs.writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const work = options.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "w39-ap-probe-"));
  const ownWork = options.workDir === null;
  fs.mkdirSync(work, { recursive: true });
  const tempDir = path.join(rootDir, "temp");
  const tmpDir = path.join(rootDir, "tmp");
  const varLogDir = path.join(rootDir, "var/log");
  const baselineTemp = snapshotDir(tempDir);
  const baselineTmp = snapshotDir(tmpDir);
  const baselineVarLog = snapshotDir(varLogDir);
  const result = {
    ok: false,
    schema: "zeros.w39.d1close-ap-probe/1",
    nasPort: options.port,
    cases: [],
    negatives: [],
    legacyChecks: {},
    error: null,
  };
  let server = null;
  let session = null;
  try {
    const ctx = createFixtureContext(repo, path.join(work, "fixtures"));
    const positive = new Map();
    for (const mib of SIZES) {
      const target = BigInt(mib) * MIB;
      const fixture = buildRoleExecutable(ctx, inspectImageBytes, "ap", target);
      positive.set(mib, fixture);
    }
    const library = buildLibraryPayload(ctx, inspectImageBytes, BigInt(2) * MIB);
    const driver = buildRoleExecutable(ctx, inspectImageBytes, "driver", BigInt(2) * MIB);
    const overBudget = buildRoleExecutable(ctx, inspectImageBytes, "ap", BigInt(64) * MIB + 1n, { verify: false });
    const ap2 = positive.get(2).bytes;
    const negativeCases = [
      { label: "truncated-zbins", bytes: ap2.subarray(0, ap2.length - 1) },
      { label: "trailing-zbin", bytes: concatBytes(ap2, new Uint8Array([0])) },
      { label: "over-budget-64mib-plus-1", bytes: overBudget.bytes },
      { label: "wrong-role-shared-library", bytes: library.bytes },
      { label: "wrong-role-driver-kind3", bytes: driver.bytes },
      { label: "malformed-znb1", bytes: Uint8Array.from([0x5a, 0x4e, 0x42, 0x31, 1, 0, 0, 0, 1, 0, 0, 0, 0x90, 0]) },
    ];
    const manifest = patchHeadless(path.join(work, "headless"), options.port);
    globalThis.__zerosHeadless = {
      workerEntry: manifest.workerEntry,
      readyKind: manifest.readyKind,
      faultKind: manifest.faultKind,
      bundles: manifest.bundles,
    };
    const serve = await import(pathToFileURL(path.join(repo, "ZEROS-PRO/Hardware/Nas/Server/serve.mjs")).href);
    const started = await serve.startServer(rootDir, options.port);
    server = started.server;
    const machine = await import(pathToFileURL(manifest.machine).href);
    session = await machine.start({ width: 640, height: 480, hertz: 60, quietFrames: true });
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline && !session.bootMarks().some((mark) => mark.Name === "prompt")) {
      await sleep(250);
    }
    if (!session.bootMarks().some((mark) => mark.Name === "prompt")) {
      const marks = session.bootMarks().map((mark) => mark.Name);
      const faults = session.faults();
      let gridText = null;
      try { gridText = (await session.readGridText()).text; } catch { /* ignore */ }
      throw new Error(`legacy kernel did not reach shell prompt marks=${JSON.stringify(marks)} faults=${JSON.stringify(faults)} grid=${JSON.stringify(gridText)}`);
    }
    const grid = async () => (await session.readGridText()).text;
    await session.feed("echo w39-legacy-before\n", 20);
    let legacyBefore = false;
    for (let attempt = 0; attempt < 80 && !legacyBefore; attempt += 1) {
      legacyBefore = (await grid()).includes("w39-legacy-before");
      if (!legacyBefore) await sleep(200);
    }
    assert.equal(legacyBefore, true, "legacy shell echo before AP reseat failed");
    result.legacyChecks = { prompt: true, echoBeforeReseat: true };

    const reseat = (bytes) => session.page.IrqTest({
      op: "reseatAp",
      cpu: 3,
      imageBase64: Buffer.from(bytes).toString("base64"),
    });
    const stateOf = () => session.page.IrqTest({ op: "zbinState", cpu: 3, symbol: "data_out", length: 32 });
    const beforeState = await stateOf();
    assert.equal(beforeState.ok, true);
    assert.equal(beforeState.zbinState, null, "core 3 initially has no ZBIN installation");
    const coreShape = (state) => JSON.stringify({
      installed: state?.installed,
      nativeCode: state?.nativeCode,
      native: state?.native,
      guest: state?.guest,
    });
    const beforeShape = coreShape(beforeState.coreState);

    /* Negative pre-positive: reject before release, running guest core/shell unchanged. */
    for (const negative of negativeCases) {
      const response = await reseat(negative.bytes);
      assert.equal(response.ok, false, `${negative.label} must be rejected`);
      assert.equal(response.code, "RESEAT_IMAGE", `${negative.label} code (${JSON.stringify(response)})`);
      const after = await stateOf();
      assert.equal(coreShape(after.coreState), beforeShape, `${negative.label} preserves core 3 program/guest shape`);
      assert.equal(after.zbinState, null, `${negative.label} does not install ZBIN`);
      result.negatives.push({
        label: negative.label,
        bytes: negative.bytes.length,
        sha256: sha256(negative.bytes),
        code: response.code,
        coreStatePreserved: true,
      });
    }
    await session.feed("echo w39-after-reject\n", 20);
    let shellAfterReject = false;
    for (let attempt = 0; attempt < 80 && !shellAfterReject; attempt += 1) {
      shellAfterReject = (await grid()).includes("w39-after-reject");
      if (!shellAfterReject) await sleep(200);
    }
    assert.equal(shellAfterReject, true, "shell survived rejected AP reseats");
    result.legacyChecks.shellAfterReject = true;

    /* Positive 2/16/32/64 MiB AP/core ZBIN matrix + reject preservation. */
    let previousSnapshot = null;
    for (const mib of SIZES) {
      const fixture = positive.get(mib);
      const response = await reseat(fixture.bytes);
      assert.equal(response.ok, true, `ZBIN AP ${mib} MiB reseat failed: ${JSON.stringify(response)}`);
      assert.equal(response.code, "OK");
      assert.equal(response.status, 0);
      assert.equal(response.format, "ZBIN");
      assert.equal(response.imageBytes, fixture.target.toString());
      assert.equal(response.readonlyImage, true);
      const report = response.zcp3;
      assert.ok(report !== null && report.installed === true);
      assert.equal(report.halted, true, `${mib} MiB AP halted`);
      assert.equal(report.faulted, false, `${mib} MiB AP not faulted`);
      assert.equal(report.retired, fixture.expectedRetired, `${mib} MiB AP retired`);
      const mappings = report.mappings;
      assert.ok(mappings.some((item) => item.label === "main:CODE" && item.rights === "r-x"), `${mib} MiB CODE r-x`);
      assert.ok(mappings.some((item) => item.label === "main:DATA" && item.rights === "rw-"), `${mib} MiB DATA rw-`);
      assert.ok(mappings.every((item) => item.rights !== "rwx"), `${mib} MiB no W+X`);
      const expectedHex = expectedRoleHex(fixture);
      assert.equal(response.dataHex, expectedHex, `${mib} MiB AP DATA output`);
      const state = await stateOf();
      assert.equal(state.ok, true);
      assert.equal(state.zbinState !== null, true);
      assert.equal(state.zbinState.halted, true);
      assert.equal(state.dataHex, expectedHex, `${mib} MiB AP queried DATA output`);
      if (previousSnapshot !== null) {
        assert.notEqual(JSON.stringify({ report: response.zcp3, data: response.dataHex }), previousSnapshot,
          `${mib} MiB AP replaces previous installation`);
      }
      const snapshot = JSON.stringify({ zbinState: state.zbinState, dataHex: state.dataHex });
      /* Rejected launch after a positive install preserves the ZBIN state. */
      const rejected = await reseat(negativeCases[0].bytes);
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, "RESEAT_IMAGE");
      const kept = await stateOf();
      assert.equal(JSON.stringify({ zbinState: kept.zbinState, dataHex: kept.dataHex }), snapshot,
        `${mib} MiB AP old ZBIN state preserved on rejected reseat`);
      result.cases.push({
        mib,
        target: fixture.target.toString(),
        fileBytes: fixture.bytes.length,
        effectiveImageBytes: response.imageBytes,
        sha256: sha256(fixture.bytes),
        format: response.format,
        readonlyImage: response.readonlyImage,
        retired: report.retired,
        mappings: report.mappings,
        dataHex: response.dataHex,
        rejectedAfterPositivePreserved: true,
      });
      previousSnapshot = snapshot;
    }
    result.legacyChecks.negativeAfterPositivePreserved = true;
    result.ok = true;
  } catch (error) {
    result.error = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  } finally {
    try { session?.page?.Present?.(); } catch { /* ignore */ }
    try { session?.stop?.(); } catch { /* ignore */ }
    try { if (server !== null) server.close(); } catch { /* ignore */ }
    removeNewEntries(tempDir, baselineTemp);
    removeNewEntries(tmpDir, baselineTmp);
    removeNewEntries(varLogDir, baselineVarLog);
    if (ownWork) {
      try { fs.rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  if (options.result !== null) {
    fs.writeFileSync(options.result, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  await sleep(200);
  process.exit(result.ok ? 0 : 1);
}

await main();
