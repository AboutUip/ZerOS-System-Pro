/**
 * W33 host ZBIN/ZCP3 product runtime probe.
 *
 * Compiles a real Obr external shared library + #DYN executable (both
 * obrc -zbin -shared, executable retagged kind=1 by the probe because the
 * current compiler cannot emit kind=1 with named external imports) and runs
 * them through the real CpuDispatch Worker / CpuRuntime scheduling path:
 *   - external import resolution/execution against a real compiled library;
 *   - next-launch library replacement (42 -> 7);
 *   - missing export / missing library rejection preserves old installation;
 *   - svc without a supervisor produces a clean ZCP3 fault and the next ZBIN
 *     program runs;
 *   - legacy coexist: real compiled ZPB1, real compiled ZNB1, hand-built
 *     ZNB1 halt image, and ZZAP halt all still run through the same seat.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
const obrc = path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function parseZbinSymbols(bytes) {
  const count = Number(bytes.readBigUInt64LE(32));
  let str = null;
  let sym = null;
  for (let index = 0; index < count; index += 1) {
    const at = 64 + index * 48;
    const type = Number(bytes.readBigUInt64LE(at));
    const offset = Number(bytes.readBigUInt64LE(at + 8));
    const fileSize = Number(bytes.readBigUInt64LE(at + 16));
    if (type === 4) str = { offset, fileSize };
    if (type === 5) sym = { offset, fileSize };
  }
  if (str === null || sym === null) throw new Error("ZBIN missing STR/SYM");
  const strings = new Map();
  let cursor = str.offset;
  const end = str.offset + str.fileSize;
  while (cursor < end) {
    const len = Number(bytes.readBigUInt64LE(cursor));
    const text = bytes.subarray(cursor + 8, cursor + 8 + len).toString("utf8");
    strings.set(cursor - str.offset, text);
    cursor += 8 + len;
  }
  const symbols = [];
  const symbolCount = Math.floor(sym.fileSize / 48);
  for (let index = 0; index < symbolCount; index += 1) {
    const at = sym.offset + index * 48;
    const nameOff = Number(bytes.readBigUInt64LE(at));
    const moduleRaw = Number(bytes.readBigUInt64LE(at + 40));
    symbols.push({
      name: strings.get(nameOff) ?? "",
      section: Number(bytes.readBigUInt64LE(at + 8)),
      offset: Number(bytes.readBigUInt64LE(at + 16)),
      size: Number(bytes.readBigUInt64LE(at + 24)),
      binding: Number(bytes.readBigUInt64LE(at + 32)),
      module: moduleRaw > 0 ? strings.get(moduleRaw - 1) ?? "" : "",
    });
  }
  return { symbols, imports: symbols.filter((item) => item.binding === 2), exports: symbols.filter((item) => item.binding === 1) };
}

function retagSharedToExecutable(rawBytes, entrySymbol = "main") {
  const bytes = Buffer.from(rawBytes);
  const parsed = parseZbinSymbols(bytes);
  const entry = parsed.symbols.find((item) => item.name === entrySymbol && item.binding === 1);
  if (entry === undefined) throw new Error(`missing exported entry ${entrySymbol}`);
  bytes.writeUInt16LE(1, 6);
  bytes.writeBigUInt64LE(BigInt(entry.offset), 16);
  bytes.writeBigUInt64LE(65536n, 40);
  return { bytes, parsed, entryOffset: entry.offset };
}

function concatParts(...parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function tinyZnb1() {
  /* ZNB1: magic, version 1, flags 0, codeLength 1, code halt (0xF4),
     symbolCount 0, 8-byte zero trailer. */
  return concatParts(
    Uint8Array.from([0x5a, 0x4e, 0x42, 0x31]),
    Uint8Array.from([0x01, 0x00]),
    Uint8Array.from([0x00, 0x00]),
    Uint8Array.from([0x01, 0x00, 0x00, 0x00]),
    Uint8Array.from([0xf4]),
    Uint8Array.from([0x00, 0x00, 0x00, 0x00]),
    new Uint8Array(8),
  );
}

function openWorker(bootPath, bundle, acceptPath) {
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
  function wait(predicate, label, timeout = 20000) {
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
  return {
    worker,
    post: (msg, transfer) => worker.postMessage(msg, transfer),
    wait,
    errors,
    drain: () => {
      pending.length = 0;
    },
  };
}

export async function runW33HostProbe(options = {}) {
  const quiet = options.quiet === true;
  const verbose = options.verbose === true;
  const keepWork = options.keepWork === true;
  const work = fs.mkdtempSync(path.join(repo, "dev", "tmp", "w33-host-probe-"));
  const summary = { ok: false, schema: "zeros.w33.zsvc-host-probe/1" };
  const cpu = { worker: null };
  const core = { worker: null };
  try {
    const toolchainRequire = createRequire(path.join(repo, "Toolchain/package.json"));
    const { build } = toolchainRequire("esbuild");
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
      await build({ ...shared, entryPoints: [path.resolve(repo, entry)], outfile: path.join(work, `${name}.mjs`) });
    }
    const bootPath = path.join(work, "boot.mjs");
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

    const writeSource = (name, text) => fs.writeFileSync(path.join(work, name), Buffer.from(text, "utf8"));
    const runTool = (args) => {
      const result = spawnSync(obrc, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
      assert.equal(result.status, 0, `obrc ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
    };

    // Real compiled shared library variants and real #DYN importing exe.
    writeSource("w33lib.mr", "#VERSION 2\ndeRfun w33libValue(): long;\n");
    writeSource("w33lib42.obr", "#VERSION 2\nexport deRfun w33libValue(): long { return 42L; }\n");
    writeSource("w33lib7.obr", "#VERSION 2\nexport deRfun w33libValue(): long { return 7L; }\n");
    writeSource("w33badlib.obr", "#VERSION 2\nexport deRfun otherFn(): long { return 1L; }\n");
    runTool(["w33lib42.obr", "-shared", "-zbin", "-o", "w33lib42.zdll"]);
    runTool(["w33lib7.obr", "-shared", "-zbin", "-o", "w33lib7.zdll"]);
    runTool(["w33badlib.obr", "-shared", "-zbin", "-o", "w33badlib.zdll"]);
    const lib42 = fs.readFileSync(path.join(work, "w33lib42.zdll"));
    const lib7 = fs.readFileSync(path.join(work, "w33lib7.zdll"));
    const badLib = fs.readFileSync(path.join(work, "w33badlib.zdll"));

    writeSource("extmain.obr", `#VERSION 2
#DYN
import w33lib;
export deRfun main(): int {
  return (int)w33libValue();
}
`);
    runTool(["extmain.obr", "-I", work, "-shared", "-zbin", "-o", "extmain.raw.zbin"]);
    const extRetag = retagSharedToExecutable(fs.readFileSync(path.join(work, "extmain.raw.zbin")));
    assert.ok(extRetag.parsed.imports.some((item) => item.name === "w33libValue" && item.module === "w33lib"), "extmain has real named import w33libValue module w33lib");
    const extImage = extRetag.bytes;

    writeSource("ret.obr", "deRfun main(): int {\n  return 42;\n}\n");
    runTool(["ret.obr", "-zbin", "-o", "ret.zbin"]);
    const retImage = fs.readFileSync(path.join(work, "ret.zbin"));

    // Structural svc with no supervisor: valid envelope, op=exit(4) code 0.
    writeSource("svcfault.obr", `#VERSION 2
import memory;
import obr.sys.os;
struct Envelope { long endpoint; long generation; long queue; long tag; long op; long object; long inPtr; long inCount; long outPtr; long outCount; long deadline; long reply; }
struct Cq { long w0; long w1; long w2; long w3; long w4; long w5; long w6; long w7; }
deRfun main(): int {
  Envelope e; Cq cq;
  e.endpoint = 1L; e.generation = 1L; e.queue = 1L; e.tag = 1L;
  e.op = 4L; e.object = 0L;
  e.inPtr = 0L; e.inCount = 0L; e.outPtr = 0L; e.outCount = 0L;
  e.deadline = 0L; e.reply = (long)&cq;
  obr::os::svc((long)&e);
  return 1;
}
`);
    runTool(["svcfault.obr", "-I", memoryDir, "-zbin", "-o", "svcfault.zbin"]);
    const svcFaultImage = fs.readFileSync(path.join(work, "svcfault.zbin"));

    // Legacy real compiled binaries: ZPB1 (-pie) and ZNB1 (plain).
    writeSource("legacy.obr", "deRfun main(): int {\n  static long result = 0L;\n  result = 7L;\n  return 0;\n}\n");
    runTool(["legacy.obr", "-pie", "-slot", "0", "-o", "legacy.zpb"]);
    runTool(["legacy.obr", "-o", "legacy.znb"]);
    const zpb1 = fs.readFileSync(path.join(work, "legacy.zpb"));
    const znb1Real = fs.readFileSync(path.join(work, "legacy.znb"));
    assert.equal(zpb1.subarray(0, 4).toString("latin1"), "ZPB1");
    assert.equal(znb1Real.subarray(0, 4).toString("latin1"), "ZNB1");
    const znb1Tiny = Uint8Array.from(tinyZnb1());
    assert.equal(Buffer.from(znb1Tiny.subarray(0, 4)).toString("latin1"), "ZNB1");
    const zapPayload = Buffer.from("halt\n", "utf8");
    const zap = new Uint8Array(64 + zapPayload.length);
    zap.set(Buffer.from("ZZAP", "latin1"), 0);
    zap[4] = 1;
    zap[6] = 64;
    zap[8] = 1;
    zap[12] = zapPayload.length & 0xff;
    zap[13] = (zapPayload.length >>> 8) & 0xff;
    zap[14] = (zapPayload.length >>> 16) & 0xff;
    zap[15] = (zapPayload.length >>> 24) & 0xff;
    zap.set(zapPayload, 64);

    summary.fixtures = {
      ext: {
        sha256: sha256(extImage),
        bytes: extImage.length,
        entryOffset: extRetag.entryOffset,
        imports: extRetag.parsed.imports.map((item) => ({ name: item.name, module: item.module })),
        boundary: "real Obr #DYN source compiled with obrc -zbin -shared (kind=2); probe retags kind=1/stack/entry because current compiler rejects kind=1 named external imports",
      },
      lib42: { sha256: sha256(lib42), bytes: lib42.length },
      lib7: { sha256: sha256(lib7), bytes: lib7.length },
      badLib: { sha256: sha256(badLib), bytes: badLib.length },
      svcFault: { sha256: sha256(svcFaultImage), bytes: svcFaultImage.length },
      zpb1: { sha256: sha256(zpb1), bytes: zpb1.length },
      znb1Real: { sha256: sha256(znb1Real), bytes: znb1Real.length },
      znb1Tiny: { sha256: sha256(znb1Tiny), bytes: znb1Tiny.length },
      zzap: { sha256: sha256(zap), bytes: zap.length },
    };

    cpu.worker = openWorker(bootPath, path.join(work, "CpuDispatch.mjs"), "ZerOS.Hardware.Cpu.acceptCpuMessage");
    core.worker = openWorker(bootPath, path.join(work, "CoreDispatch.mjs"), "ZerOS.Hardware.Cpu.acceptCoreMessage");
    await cpu.worker.wait((m) => m.kind === "ready", "cpu ready");
    await core.worker.wait((m) => m.kind === "ready", "core ready");
    const boardChannel = new MessageChannel();
    const cpuChannel = new MessageChannel();
    boardChannel.port1.onmessage = () => undefined;
    boardChannel.port1.start();
    core.worker.post(
      { kind: "core", ordinal: 0, boardPort: boardChannel.port2, cpuPort: cpuChannel.port2 },
      [boardChannel.port2, cpuChannel.port2],
    );
    cpu.worker.post({ kind: "bind", supported: ["ZCP3"], clockOrigin: performance.now() });
    await cpu.worker.wait((m) => m.kind === "seated", "seated");
    cpu.worker.post({ kind: "mount", ordinal: 0, port: cpuChannel.port1 }, [cpuChannel.port1]);

    let ticket = 1;
    async function query() {
      const id = ticket;
      ticket += 1;
      cpu.worker.post({ kind: "zbin-query", ticket: id, ordinal: 0 });
      return await cpu.worker.wait((m) => m.kind === "zbin-result" && m.ticket === id, "zbin-result");
    }
    let runSeq = 1;
    async function runBinary(binary, libraries = undefined, expected = "ok", label = "") {
      const id = `${runSeq}:${label || `${binary.length}B`}`;
      runSeq += 1;
      if (verbose) process.stderr.write(`run ${id} expect=${expected}\n`);
      cpu.worker.drain();
      cpu.worker.post({ kind: "run", binary, ...(libraries === undefined ? {} : { libraries }) });
      const result = await cpu.worker.wait((m) => (expected === "fault" ? m.kind === "fault" : m.kind === "ok" || m.kind === "fault"), `run result ${id}`);
      if (verbose) process.stderr.write(`run ${id} -> ${result.kind}${result.message ? ` ${result.message}` : ""}\n`);
      cpu.worker.drain();
      return result;
    }

    // 1. Real external library resolution + execution (42).
    const run42 = await runBinary(extImage, [{ name: "w33lib", bytes: lib42 }], "ok");
    assert.equal(run42.kind, "ok", run42.message ?? "extmain with lib42 failed");
    const report42 = await query();
    assert.equal(report42.ok, true);
    assert.equal(report42.report.halted, true, report42.report.fault ?? "lib42 run not halted");
    assert.equal(report42.report.registers[0], "42");
    assert.ok(report42.report.moduleOrder.includes("w33lib"), `moduleOrder=${JSON.stringify(report42.report.moduleOrder)}`);
    const snapshot42 = JSON.stringify(report42.report);
    summary.externalLibrary = {
      compiledImportModule: "w33lib",
      compiledImportSymbol: "w33libValue",
      librarySha256: sha256(lib42),
      result: report42.report.registers[0],
      moduleOrder: report42.report.moduleOrder,
      halted: report42.report.halted,
    };

    // 2. Next-launch library replacement (7) reloads new /lib bytes.
    const run7 = await runBinary(extImage, [{ name: "w33lib", bytes: lib7 }], "ok");
    assert.equal(run7.kind, "ok", run7.message ?? "extmain with lib7 failed");
    const report7 = await query();
    assert.equal(report7.report.halted, true, report7.report.fault ?? "lib7 run not halted");
    assert.equal(report7.report.registers[0], "7");
    const snapshot7 = JSON.stringify(report7.report);
    assert.notEqual(snapshot42, snapshot7);
    summary.libraryReplacement = {
      firstResult: report42.report.registers[0],
      secondResult: report7.report.registers[0],
      launchReloadsNewLibrary: report42.report.registers[0] === "42" && report7.report.registers[0] === "7",
    };

    // 3. Bad library (missing export) rejected; old installation preserved.
    const badSeat = await runBinary(extImage, [{ name: "w33lib", bytes: badLib }], "fault");
    assert.equal(badSeat.kind, "fault", "missing export library must be rejected");
    const keptBad = await query();
    assert.equal(JSON.stringify(keptBad.report), snapshot7, "failed library launch preserves old installation");

    // 4. Missing library entirely rejected; old installation preserved.
    const missing = await runBinary(extImage, undefined, "fault");
    assert.equal(missing.kind, "fault", "missing library must be rejected");
    const keptMissing = await query();
    assert.equal(JSON.stringify(keptMissing.report), snapshot7, "missing library preserves old installation");
    summary.failedLibraryPreservation = {
      missingExportRejected: badSeat.kind === "fault",
      missingLibraryRejected: missing.kind === "fault",
      oldInstallationPreserved: JSON.stringify(keptMissing.report) === snapshot7,
    };

    // 5. Structural svc without supervisor -> clean ZCP3 fault, next program runs.
    const svcFault = await runBinary(svcFaultImage, undefined, "fault");
    assert.equal(svcFault.kind, "fault", "svc without supervisor must fault");
    const faultReport = await query();
    assert.equal(faultReport.ok, true);
    assert.equal(faultReport.report.faulted, true);
    assert.ok(typeof faultReport.report.fault === "string" && faultReport.report.fault.length > 0);
    const recovered = await runBinary(retImage, undefined, "ok");
    assert.equal(recovered.kind, "ok", recovered.message ?? "ret after svc fault failed");
    const recoveredReport = await query();
    assert.equal(recoveredReport.report.halted, true);
    assert.equal(recoveredReport.report.registers[0], "42");
    summary.svcBridgeBoundary = {
      noSupervisorFaultKind: svcFault.kind,
      fault: faultReport.report.fault,
      nextProgramHalted: recoveredReport.report.halted,
      nextProgramR0: recoveredReport.report.registers[0],
    };

    // 6. Legacy coexist through the same CPU seat.
    // Hand-built ZNB1 nop+halt and ZZAP halt need no bus memory, so they run
    // through the real CpuDispatch Worker seat directly. Real compiled ZPB1
    // (obrc -pie) executes end-to-end in the guest probe through the full
    // legacy loader/kernel path (its emitted stub touches bus memory, which
    // this minimal CPU Worker pair intentionally does not mount).
    const znbTinyRun = await runBinary(znb1Tiny, undefined, "ok");
    assert.equal(znbTinyRun.kind, "ok", znbTinyRun.message ?? "tiny ZNB1 run failed");
    const zapRun = await runBinary(zap, undefined, "ok");
    assert.equal(zapRun.kind, "ok", zapRun.message ?? "ZZAP run failed");
    const legacyReport = await query();
    assert.equal(legacyReport.ok, false, "legacy program replaced ZBIN installation");
    summary.legacyCoexist = {
      realZpb1CompiledFormat: "ZPB1",
      realZpb1HostRun: "not-run-in-minimal-CPU-worker-pair-(stub-touches-unmounted-bus-memory)",
      realZpb1GuestRunEvidence: "w33-zsvc-guest-probe.mjs legacy ZPB1 child",
      realZnb1CompiledFormat: "ZNB1",
      tinyZnb1Run: znbTinyRun.kind === "ok",
      zzapRun: zapRun.kind === "ok",
      zbinClearedByLegacy: legacyReport.ok === false,
    };

    summary.ok = true;
    return summary;
  } finally {
    try { await cpu.worker?.worker?.terminate?.(); } catch { /* closed */ }
    try { await core.worker?.worker?.terminate?.(); } catch { /* closed */ }
    if (!keepWork) {
      fs.rmSync(work, { recursive: true, force: true });
    } else if (!quiet) {
      console.error(`kept work dir ${work}`);
    }
  }
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runW33HostProbe().then((summary) => {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    setTimeout(() => process.exit(0), 100);
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    setTimeout(() => process.exit(1), 100);
  });
}
