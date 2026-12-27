/**
 * W34 D1 real Boot/Load -> CPU install ZBIN vertical probe (isolated NAS port 18776).
 *
 * Builds a real ZBIN executable kernel fixture at exact effective imageBytes
 * 2/16/32/64 MiB (reusing the W31 fixture generator and shared ImageContract),
 * swaps it into /kernel/start, and runs the real headless product machine so
 * Boot/Load.obr reads it over NAS, validates through imagecheck and installs it
 * onto core 2 through CPU install/ZbinRuntime. The fixture calls a DATA symbol
 * to fault at a deterministic PC, proving it was installed and executed on
 * core 2 rather than merely parsed standalone.
 *
 * A negative run swaps a truncated kernel to prove Boot/Load rejects before
 * target core execution (no core 2 fault, no boot/prompt mark). The original
 * /kernel/start and generated Root temp files are restored in finally.
 *
 * This probe requires the untracked local headless-boot support directory
 * (dev/Debug/headless-boot with its build output) and a provisioned Root.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const rootDir = path.join(repo, "ZerOS-PRO/Hardware/Nas/Root");
const defaultHeadless = path.join(repo, "dev/Debug/headless-boot");
const defaultPort = 18776;

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function snapshotDir(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String).sort();
}

function removeNewEntries(dir, baseline) {
  if (!fs.existsSync(dir)) return;
  const base = new Set(baseline);
  for (const entry of fs.readdirSync(dir, { recursive: true }).map(String).sort((a, b) => b.length - a.length)) {
    if (base.has(entry)) continue;
    try {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
  }
}

function parseArgs(argv) {
  const options = {
    size: null,
    negative: false,
    port: defaultPort,
    headless: defaultHeadless,
    workDir: null,
    result: null,
    timeout: 90000,
    log: null,
  };
  for (const arg of argv) {
    if (arg.startsWith("--single=")) options.size = Number(arg.slice("--single=".length));
    else if (arg === "--negative") options.negative = true;
    else if (arg.startsWith("--port=")) options.port = Number(arg.slice("--port=".length));
    else if (arg.startsWith("--headless=")) options.headless = path.resolve(arg.slice("--headless=".length));
    else if (arg.startsWith("--work-dir=")) options.workDir = path.resolve(arg.slice("--work-dir=".length));
    else if (arg.startsWith("--result=")) options.result = path.resolve(arg.slice("--result=".length));
    else if (arg.startsWith("--timeout=")) options.timeout = Number(arg.slice("--timeout=".length));
    else if (arg.startsWith("--log=")) options.log = path.resolve(arg.slice("--log=".length));
  }
  return options;
}

function kernelFaultSource(dataMemorySize, dataTailOffset) {
  const data = Buffer.alloc(32, 0);
  return [
    ".kind executable",
    ".entry 0",
    ".stack 65536",
    `.data ${data.toString("hex")}`,
    `.datamem ${dataMemorySize}`,
    ".export data_target data 0 8",
    `.export data_tail data ${dataTailOffset} 8`,
    ".export kernel_entry code 0 48",
    ".reloc code 8 0 address 0",
    "const r1,0,0,0,0,0",
    "call r61,r1,0,0,0,0",
    "halt",
    "",
  ].join("\n");
}

async function buildKernelFixture(work, mib) {
  const { createFixtureContext, buildZasmFixture, MIB } = await import("./zbin-load-fixtures.mjs");
  const { inspectImageBytes } = await import("./image-contract-host.mjs");
  fs.mkdirSync(work, { recursive: true });
  const ctx = createFixtureContext(repo, work);
  const sites = "100\tkernelfault.obr\tkernelEntry\n101\tkernelfault.obr\tkernelEntry\n102\tkernelfault.obr\tkernelEntry\n";
  const base = buildZasmFixture(ctx, {
    name: "kernel-fault-base",
    kind: "executable",
    source: kernelFaultSource(32n, 24n),
    sites,
    basePc: "0x1000",
  });
  const baseInspection = inspectImageBytes(base.bytes, { role: "exec" });
  const target = BigInt(mib) * MIB;
  const delta = target - baseInspection.effectiveImageBytes;
  assert.ok(delta > 0n, `kernel fault base already exceeds ${mib} MiB`);
  const dataMemorySize = 32n + delta;
  const dataTailOffset = dataMemorySize - 8n;
  const fixture = buildZasmFixture(ctx, {
    name: `kernel-fault-${String(mib)}mib`,
    kind: "executable",
    source: kernelFaultSource(dataMemorySize, dataTailOffset),
    sites,
    basePc: "0x1000",
  });
  const inspection = inspectImageBytes(fixture.bytes, { role: "exec" });
  assert.equal(inspection.effectiveImageBytes, target, `kernel fixture exact ${mib} MiB effective imageBytes`);
  return {
    bytes: fixture.bytes,
    mib,
    target: target.toString(),
    fileBytes: fixture.bytes.length,
    effectiveImageBytes: inspection.effectiveImageBytes.toString(),
    labelWord: null,
  };
}

function truncateFixture(bytes) {
  return bytes.subarray(0, bytes.length - 1);
}

function patchHeadlessBuild(headless, outDir, port) {
  const srcBuild = path.join(headless, "build");
  const manifestPath = path.join(srcBuild, "manifest.json");
  assert.ok(fs.existsSync(manifestPath), `headless build manifest missing at ${manifestPath}; run build first`);
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of fs.readdirSync(srcBuild)) {
    const from = path.join(srcBuild, name);
    if (!fs.statSync(from).isFile()) continue;
    if (!name.endsWith(".mjs") && name !== "manifest.json") continue;
    const to = path.join(outDir, name);
    if (name.endsWith(".mjs")) {
      const text = fs.readFileSync(from, "utf8");
      const patched = text
        .split("ws://127.0.0.1:8765/fs").join(`ws://127.0.0.1:${String(port)}/fs`);
      fs.writeFileSync(to, patched);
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

async function runSingle(options) {
  const isNegative = options.negative === true;
  const mib = isNegative ? 2 : options.size;
  assert.ok(typeof mib === "number" && mib > 0, "positive run requires --single=<MiB>");
  assert.ok(fs.existsSync(rootDir), `guest Root missing at ${rootDir}`);
  const kernelPath = path.join(rootDir, "kernel/start");
  assert.ok(fs.existsSync(kernelPath), "guest /kernel/start missing before probe");
  const originalKernel = fs.readFileSync(kernelPath);
  const tempDir = path.join(rootDir, "temp");
  const tmpDir = path.join(rootDir, "tmp");
  const varLogDir = path.join(rootDir, "var/log");
  const baselineTemp = snapshotDir(tempDir);
  const baselineTmp = snapshotDir(tmpDir);
  const baselineVarLog = snapshotDir(varLogDir);
  const ownWork = options.workDir === null;
  const work = options.workDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "w34-boot-zbin-"));
  fs.mkdirSync(work, { recursive: true });

  const result = {
    ok: false,
    schema: "zeros.w34.boot-zbin-case/1",
    kind: isNegative ? "negative" : "positive",
    mib,
    port: options.port,
    fixture: null,
    fault: null,
    bootMarks: [],
    promptAbsent: true,
    restoredKernel: false,
    bootLogPresent: false,
    error: null,
  };
  let server = null;
  let session = null;
  try {
    const fixture = await buildKernelFixture(path.join(work, "fixtures"), mib);
    result.fixture = {
      mib: fixture.mib,
      target: fixture.target,
      fileBytes: fixture.fileBytes,
      effectiveImageBytes: fixture.effectiveImageBytes,
      sha256: sha256(fixture.bytes),
      injected: isNegative ? "truncated tail" : "valid ZBIN kernel",
    };
    const injected = isNegative ? truncateFixture(fixture.bytes) : fixture.bytes;
    fs.writeFileSync(kernelPath, injected);

    const manifest = patchHeadlessBuild(options.headless, path.join(work, "headless"), options.port);
    globalThis.__zerosHeadless = {
      workerEntry: manifest.workerEntry,
      readyKind: manifest.readyKind,
      faultKind: manifest.faultKind,
      bundles: manifest.bundles,
    };
    const serve = await import(pathToFileURL(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs")).href);
    const started = await serve.startServer(rootDir, options.port);
    server = started.server;
    const machine = await import(pathToFileURL(manifest.machine).href);
    session = await machine.start({
      width: 640,
      height: 480,
      hertz: 60,
      quietFrames: true,
      trace: false,
    });

    const deadline = Date.now() + options.timeout;
    if (isNegative) {
      while (Date.now() < deadline) {
        const marks = session.bootMarks().map((item) => item.Name);
        if (marks.includes("boot-loading")) break;
        if (marks.includes("boot") || marks.includes("prompt")) break;
        if (session.faults().length > 0) break;
        await sleep(200);
      }
      await sleep(2500);
      const marks = session.bootMarks().map((item) => item.Name);
      const faults = session.faults();
      result.bootMarks = marks;
      result.fault = faults.length > 0 ? faults[faults.length - 1] : null;
      result.promptAbsent = !marks.includes("prompt");
      const rejectedBoot = marks.includes("boot-loading")
        && !marks.includes("boot")
        && !marks.includes("prompt")
        && faults.length === 0;
      result.checks = {
        loaderRequested: marks.includes("loader"),
        bootLoadingSeen: marks.includes("boot-loading"),
        noKernelBootMark: !marks.includes("boot"),
        noPromptMark: !marks.includes("prompt"),
        noTargetFault: faults.length === 0,
        rejectedBeforeCore2Execution: rejectedBoot,
      };
      result.ok = Object.values(result.checks).every(Boolean);
    } else {
      let fault = null;
      while (Date.now() < deadline) {
        const faults = session.faults();
        if (faults.length > 0) {
          fault = faults[faults.length - 1];
          break;
        }
        const marks = session.bootMarks().map((item) => item.Name);
        if (marks.includes("prompt")) break;
        await sleep(200);
      }
      const marks = session.bootMarks().map((item) => item.Name);
      result.bootMarks = marks;
      result.fault = fault;
      result.promptAbsent = !marks.includes("prompt");
      const faultText = fault === null ? "" : JSON.stringify(fault);
      result.checks = {
        loaderRequested: marks.includes("loader"),
        noNormalKernelBootMark: !marks.includes("boot"),
        noPromptMark: !marks.includes("prompt"),
        targetCoreFault: fault !== null && Number(fault.Core) === 2,
        faultPc0x10: faultText.includes("0x10"),
        faultMappingNotExecutable: faultText.includes("mapping is not executable"),
        faultDenied: faultText.includes("DENIED"),
      };
      result.ok = Object.values(result.checks).every(Boolean);
    }
    result.bootLogPresent = fs.existsSync(path.join(tempDir, "boot.log"));
  } catch (error) {
    result.error = error instanceof Error ? `${error.stack ?? error.message}` : String(error);
  } finally {
    try {
      fs.writeFileSync(kernelPath, originalKernel);
      result.restoredKernel = Buffer.compare(fs.readFileSync(kernelPath), originalKernel) === 0;
    } catch {
      result.restoredKernel = false;
    }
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
  if (options.log !== null) {
    fs.appendFileSync(options.log, `${JSON.stringify(result)}\n`, "utf8");
  }
  return result;
}

function runChild(size, negative, options, workRoot, results) {
  const tag = negative ? "negative-truncated" : `kernel-${String(size)}mib`;
  const caseWork = path.join(workRoot, tag);
  const resultFile = path.join(workRoot, `${tag}.json`);
  fs.mkdirSync(caseWork, { recursive: true });
  const env = {
    ...process.env,
    TEMP: process.env.TEMP ?? os.tmpdir(),
    TMP: process.env.TMP ?? os.tmpdir(),
  };
  const args = [
    fileURLToPath(import.meta.url),
    ...(negative ? ["--negative"] : [`--single=${String(size)}`]),
    `--port=${String(options.port)}`,
    `--headless=${options.headless}`,
    `--work-dir=${caseWork}`,
    `--result=${resultFile}`,
    `--timeout=${String(options.timeout)}`,
  ];
  const child = spawnSync(process.execPath, args, {
    cwd: repo,
    env,
    encoding: "utf8",
    timeout: options.timeout + 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const result = fs.existsSync(resultFile)
    ? JSON.parse(fs.readFileSync(resultFile, "utf8"))
    : { ok: false, kind: negative ? "negative" : "positive", mib: size, error: `no result file; status=${String(child.status)} stderr=${child.stderr}` };
  result.childExitCode = child.status;
  results.push(result);
  return result;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.size !== null || options.negative) {
    const result = await runSingle(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
    setTimeout(() => process.exit(process.exitCode ?? 0), 200);
    return;
  }
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "w34-boot-zbin-probe-"));
  const sizes = [2, 16, 32, 64];
  const results = [];
  let aggregate = null;
  const kernelPath = path.join(rootDir, "kernel/start");
  const originalKernel = fs.existsSync(kernelPath) ? fs.readFileSync(kernelPath) : null;
  const baselineVarLog = snapshotDir(path.join(rootDir, "var/log"));
  try {
    for (const size of sizes) {
      const result = runChild(size, false, options, workRoot, results);
      if (!result.ok) throw new Error(`positive Boot/Load ZBIN ${size} MiB failed: ${result.error ?? JSON.stringify(result.checks)}`);
    }
    const negative = runChild(2, true, options, workRoot, results);
    if (!negative.ok) throw new Error(`negative Boot/Load truncated kernel failed: ${negative.error ?? JSON.stringify(negative.checks)}`);
    aggregate = {
      schema: "zeros.w34.boot-zbin-probe/1",
      ok: true,
      port: options.port,
      sizesMiB: sizes,
      cases: results,
    };
  } catch (error) {
    aggregate = {
      schema: "zeros.w34.boot-zbin-probe/1",
      ok: false,
      port: options.port,
      cases: results,
      error: error instanceof Error ? `${error.stack ?? error.message}` : String(error),
    };
    process.exitCode = 1;
  } finally {
    if (originalKernel !== null) {
      try { fs.writeFileSync(kernelPath, originalKernel); } catch { /* ignore */ }
    }
    removeNewEntries(path.join(rootDir, "var/log"), baselineVarLog);
    try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  process.stdout.write(`${JSON.stringify(aggregate, null, 2)}\n`);
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
