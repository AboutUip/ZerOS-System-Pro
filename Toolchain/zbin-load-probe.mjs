/**
 * W29 ZBIN/ZCP3 product runtime load probe.
 *
 * Compiles real Obr programs to ZBIN with obrc -zbin, then installs and runs
 * them through a real Node Worker pair executing the product CpuDispatch
 * (CpuRuntime/CpuWorker) and CoreDispatch bundles. Exercises success output
 * (DATA/register/halt), shared-library next-launch replacement, and failure
 * cases (truncated, effective-imageBytes over budget, non-executable CODE,
 * atomic rollback preserving the old installation).
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import process from "node:process";
import { performance } from "node:perf_hooks";
import { setTimeout, clearTimeout } from "node:timers";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { MessageChannel, Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
import os from "node:os";
import { resolveObrc } from "./Build/Plan.mjs";
const obrc = resolveObrc(repo);

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function u16(value) {
  const out = new Uint8Array(2);
  out[0] = value & 0xff;
  out[1] = (value >>> 8) & 0xff;
  return out;
}
function u64(value) {
  const out = new Uint8Array(8);
  let current = BigInt.asUintN(64, BigInt(value));
  for (let index = 0; index < 8; index += 1) {
    out[index] = Number(current & 0xffn);
    current >>= 8n;
  }
  return out;
}
function concatParts(...parts) {
  const arrays = parts.map((part) => (part instanceof Uint8Array ? part : Uint8Array.from(part)));
  let total = 0;
  for (const array of arrays) total += array.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const array of arrays) {
    out.set(array, at);
    at += array.length;
  }
  return out;
}
function alignUp(value, alignment) {
  const remainder = value % alignment;
  return remainder === 0n ? value : value + (alignment - remainder);
}

function instr(opcode, D = 0, A = 0, B = 0, C = 0, W = 0, I = 0n) {
  const out = new Uint8Array(16);
  out[0] = opcode & 0xff;
  out[1] = (opcode >>> 8) & 0xff;
  out[2] = D;
  out[3] = A;
  out[4] = B;
  out[5] = C;
  out[6] = W;
  const immediate = BigInt.asUintN(64, BigInt(I));
  for (let index = 0; index < 8; index += 1) {
    out[8 + index] = Number((immediate >> BigInt(index * 8)) & 0xffn);
  }
  return out;
}

function strTable(names) {
  const parts = [];
  const offsets = new Map();
  let offset = 0n;
  for (const name of names) {
    const bytes = Uint8Array.from(Buffer.from(name, "utf8"));
    const entry = concatParts(u64(BigInt(bytes.length)), bytes);
    offsets.set(name, offset);
    parts.push(entry);
    offset += BigInt(entry.length);
  }
  return { bytes: concatParts(...parts), offsets };
}

function symEntry(nameOffset, section, offset, size, binding, module) {
  return concatParts(u64(nameOffset), u64(section), u64(offset), u64(size), u64(binding), u64(module));
}

function relEntry(section, offset, symbol, kind, addend) {
  return concatParts(u64(section), u64(offset), u64(symbol), u64(kind), u64(addend));
}

function buildZbin({ kind, sections, entry = 0n, stackBytes = 0n }) {
  const placed = [];
  let cursor = 64n + BigInt(sections.length) * 48n;
  for (const section of sections) {
    const alignment = section.type === 1 ? 16n : 1n;
    const offset = alignUp(cursor, alignment);
    const fileSize = BigInt(section.bytes.length);
    const memorySize = section.memorySize ?? fileSize;
    const rights = section.type === 1 ? 5n : section.type === 3 ? 3n : 1n;
    placed.push({ type: section.type, bytes: section.bytes, offset, fileSize, memorySize, rights, alignment });
    cursor = offset + fileSize;
  }
  const header = concatParts(
    Uint8Array.from(Buffer.from("ZBIN", "latin1")),
    u16(1),
    u16(kind),
    u64(cursor),
    u64(entry),
    u64(64n),
    u64(BigInt(placed.length)),
    u64(stackBytes),
    u64(0n),
    u64(0n),
  );
  const directory = new Uint8Array(placed.length * 48);
  placed.forEach((section, index) => {
    const at = index * 48;
    directory.set(u64(BigInt(section.type)), at);
    directory.set(u64(section.offset), at + 8);
    directory.set(u64(section.fileSize), at + 16);
    directory.set(u64(section.memorySize), at + 24);
    directory.set(u64(section.alignment), at + 32);
    directory.set(u64(section.rights), at + 40);
  });
  const parts = [header, directory];
  let position = 64n + BigInt(placed.length) * 48n;
  for (const section of placed) {
    const gap = Number(section.offset - position);
    if (gap > 0) parts.push(new Uint8Array(gap));
    parts.push(section.bytes);
    position = section.offset + section.fileSize;
  }
  return concatParts(...parts);
}

export function buildStaticReturnImage() {
  const exports = strTable(["libprobe"]);
  const code = concatParts(instr(1, 12, 0, 0, 0, 0, 0n), instr(26, 62, 12, 0, 0, 0, 0n), instr(40));
  const symbols = symEntry(exports.offsets.get("libprobe"), 0n, 0n, 0n, 2n, 1n);
  const rels = relEntry(0n, 8n, 0n, 1n, 0n);
  return buildZbin({
    kind: 1,
    entry: 0n,
    stackBytes: 4096n,
    sections: [
      { type: 1, bytes: code },
      { type: 4, bytes: exports.bytes },
      { type: 5, bytes: symbols },
      { type: 6, bytes: rels },
    ],
  });
}

export function buildLibraryImage(value) {
  const exports = strTable(["libprobe"]);
  const code = concatParts(instr(1, 0, 0, 0, 0, 0, BigInt(value)), instr(25, 0, 62, 0, 0, 0, 0n));
  const symbols = symEntry(exports.offsets.get("libprobe"), 0n, 0n, 32n, 1n, 0n);
  return buildZbin({
    kind: 2,
    entry: 0n,
    stackBytes: 0n,
    sections: [
      { type: 1, bytes: code },
      { type: 4, bytes: exports.bytes },
      { type: 5, bytes: symbols },
    ],
  });
}

// A thread entry that records its ABI registers in shared memory and submits
// the caller-prepared SQ in r1. The only control transfer is the real svc.
export function buildThreadLibrary() {
  const strings = strTable(['branch']);
  const code = concatParts(
    instr(19, 0, 1, 61, 0, 8, 160n), instr(19, 0, 1, 63, 0, 8, 168n),
    instr(18, 3, 61, 0, 0, 8), instr(19, 0, 1, 3, 0, 8, 176n),
    instr(18, 4, 61, 0, 0, 8, 8n), instr(19, 0, 1, 4, 0, 8, 184n),
    instr(27, 0, 1), instr(40),
  );
  return buildZbin({kind:2, sections:[
    {type:1,bytes:code}, {type:4,bytes:strings.bytes},
    {type:5,bytes:symEntry(0n,0n,0n,BigInt(code.length),1n,0n)},
  ]});
}

function setU64(bytes, offset, value) {
  let current = BigInt.asUintN(64, BigInt(value));
  for (let index = 0; index < 8; index += 1) {
    bytes[offset + index] = Number(current & 0xffn);
    current >>= 8n;
  }
}
function sectionEntry(bytes, type) {
  const count = Number(bytes.readBigUInt64LE(32));
  for (let index = 0; index < count; index += 1) {
    const at = 64 + index * 48;
    if (Number(bytes.readBigUInt64LE(at)) === type) return at;
  }
  throw new Error(`section ${type} not found`);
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
  function wait(predicate, label, timeout = 15000) {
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
  return { worker, post: (msg, transfer) => worker.postMessage(msg, transfer), wait, errors };
}

export async function runZbinLoadProbe(options = {}) {
  const quiet = options.quiet === true;
  const keepWork = options.keepWork === true;
  const work = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), "zbin-load-"));
  const summary = { ok: false, schema: "zeros.w29.zbin-load-probe/1" };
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
    function runTool(tool, args) {
      const result = spawnSync(tool, args, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
      assert.equal(result.status, 0, `${path.basename(tool)} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
    }
    const writeSource = (name, text) => fs.writeFileSync(path.join(work, name), Buffer.from(text, "utf8"));
    writeSource("prog.obr", "deRfun main(): int {\n  static long result = 0L;\n  result = 40L + 2L;\n  return 0;\n}\n");
    writeSource("ret.obr", "deRfun main(): int {\n  return 42;\n}\n");
    const libDir = path.join(repo, "Compiler/ObrCompiler/lib");
    runTool(obrc, ["prog.obr", "-I", libDir, "-zbin", "-o", "prog.zbin"]);
    runTool(obrc, ["ret.obr", "-I", libDir, "-zbin", "-o", "ret.zbin"]);
    const progImage = fs.readFileSync(path.join(work, "prog.zbin"));
    const retImage = fs.readFileSync(path.join(work, "ret.zbin"));
    const mainLibImage = buildStaticReturnImage();
    const lib7 = buildLibraryImage(7);
    const lib9 = buildLibraryImage(9);

    // Failure variants of a real compiled executable.
    const truncated = retImage.subarray(0, retImage.length - 1);
    const trailing = concatParts(retImage, Uint8Array.from([0]));
    const overBudget = Buffer.from(progImage);
    setU64(overBudget, sectionEntry(overBudget, 3) + 24, 67108864);
    const noExec = Buffer.from(retImage);
    setU64(noExec, sectionEntry(noExec, 1) + 40, 1);
    const badVersion = Buffer.from(retImage);
    badVersion.writeUInt16LE(2, 4);

    // Library replacement failure: valid shared kind 2 without the imported export.
    const exportsBad = strTable(["other"]);
    const badLibCode = concatParts(instr(1, 0, 0, 0, 0, 0, 11n), instr(25, 0, 62, 0, 0, 0, 0n));
    const badLibSym = symEntry(exportsBad.offsets.get("other"), 0n, 0n, 32n, 1n, 0n);
    const badLibrary = buildZbin({
      kind: 2,
      entry: 0n,
      stackBytes: 0n,
      sections: [
        { type: 1, bytes: badLibCode },
        { type: 4, bytes: exportsBad.bytes },
        { type: 5, bytes: badLibSym },
      ],
    });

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
    async function query(extra = {}) {
      const id = ticket;
      ticket += 1;
      cpu.worker.post({ kind: "zbin-query", ticket: id, ordinal: 0, ...extra });
      return await cpu.worker.wait((m) => m.kind === "zbin-result" && m.ticket === id, "zbin-result");
    }
    async function runBinary(binary, libraries = undefined, expected = "ok") {
      cpu.worker.post({ kind: "run", binary, ...(libraries === undefined ? {} : { libraries }) });
      return await cpu.worker.wait((m) => m.kind === expected || (expected === "ok" && m.kind === "fault"), "run result");
    }
    async function seatBinary(binary, libraries = undefined) {
      cpu.worker.post({ kind: "seat", ordinal: 0, binary, ...(libraries === undefined ? {} : { libraries }) });
      return await cpu.worker.wait((m) => m.kind === "ok" || m.kind === "fault", "seat result");
    }
    async function scheduleCore() {
      const id = ticket;
      ticket += 1;
      cpu.worker.post({ kind: "zbin-schedule", ticket: id, ordinal: 0 });
      return await cpu.worker.wait((m) => m.kind === "zbin-scheduled" && m.ticket === id, "zbin-scheduled");
    }
    async function readDataHex(report) {
      const mapping = report.report.mappings.find((item) => item.label === "main:DATA");
      assert.ok(mapping, "DATA mapping exists");
      const result = await query({ address: BigInt(mapping.start), length: Math.min(64, Number(mapping.length)) });
      assert.equal(result.ok, true, result.message ?? "memory query failed");
      return result.memoryHex;
    }

    // 1. Real OBR -> ZBIN executable: DATA word 42 and halt mapping rights.
    const runProg = await runBinary(progImage, undefined, "ok");
    assert.equal(runProg.kind, "ok");
    const progReport = await query();
    assert.equal(progReport.ok, true);
    assert.equal(progReport.report.halted, true);
    assert.equal(progReport.report.faulted, false);
    assert.ok(progReport.report.retired > 0);
    const progDataHex = await readDataHex(progReport);
    assert.equal(progDataHex.slice(0, 16), "2a00000000000000", "DATA result word is 42");
    const rights = progReport.report.mappings.map((item) => `${item.label}:${item.rights}`);
    assert.ok(rights.includes("main:CODE:r-x"));
    assert.ok(rights.includes("main:DATA:rw-"));
    assert.ok(rights.every((item) => !item.endsWith("rwx")), "no W+X mappings");
    summary.executable = {
      compiledBytes: progImage.length,
      compiledSha256: sha256(progImage),
      halted: progReport.report.halted,
      retired: progReport.report.retired,
      dataWord4096: "42",
      readonlyImage: rights.includes("main:CODE:r-x") && rights.includes("main:DATA:rw-"),
      imageKind: progReport.report.imageKind,
    };

    // 2. Return value observable in r0 (42) from a compiled OBR program.
    await runBinary(retImage, undefined, "ok");
    const retReport = await query();
    assert.equal(retReport.report.registers[0], "42");
    assert.equal(retReport.report.halted, true);
    summary.returnValue = { r0: retReport.report.registers[0], halted: retReport.report.halted };

    // 3. Failure cases on the real seat path preserve old installation.
    const oldSnapshot = JSON.stringify(retReport.report);
    const failures = [];
    for (const [label, bytes] of [
      ["truncated", truncated],
      ["overBudgetEffectiveBytes", overBudget],
      ["noExecuteCodeRights", noExec],
      ["trailingByte", trailing],
      ["badVersion", badVersion],
    ]) {
      const outcome = await seatBinary(bytes);
      assert.equal(outcome.kind, "fault", `${label} must fault`);
      const after = await query();
      assert.equal(after.ok, true, `${label} kept old installation visible`);
      assert.equal(JSON.stringify(after.report), oldSnapshot, `${label} preserved old space unchanged`);
      failures.push({ label, rejected: true, message: outcome.message ?? "", oldSpacePreserved: true });
    }
    summary.failures = failures;

    // 4. Atomic rollback: seat valid armed program, failed seat, then run old program.
    const seatOk = await seatBinary(progImage);
    assert.equal(seatOk.kind, "ok");
    const armed = await query();
    assert.equal(armed.report.armed, true);
    assert.equal(armed.report.halted, false);
    const failed = await seatBinary(truncated);
    assert.equal(failed.kind, "fault");
    const stillArmed = await query();
    assert.equal(JSON.stringify(stillArmed.report), JSON.stringify(armed.report));
    const scheduled = await scheduleCore();
    assert.equal(scheduled.ok, true, scheduled.message ?? "schedule failed");
    const rolled = await query();
    assert.equal(rolled.report.halted, true);
    assert.equal((await readDataHex(rolled)).slice(0, 16), "2a00000000000000");
    summary.atomicRollback = {
      failureRejected: true,
      oldInstallationPreserved: true,
      oldRunCompleted: rolled.report.halted === true,
      oldDataWord: "42",
    };

    // 5. Shared library next-launch replacement plus failed replacement preservation.
    await runBinary(mainLibImage, [{ name: "libprobe", bytes: lib7 }], "ok");
    const libA = await query();
    assert.equal(libA.report.halted, true, libA.report.fault ?? "lib7 run failed");
    assert.equal(libA.report.registers[0], "7", libA.report.fault ?? "lib7 result");
    const libASnapshot = JSON.stringify(libA.report);
    await runBinary(mainLibImage, [{ name: "libprobe", bytes: lib9 }], "ok");
    const libB = await query();
    assert.equal(libB.report.halted, true, libB.report.fault ?? "lib9 run failed");
    assert.equal(libB.report.registers[0], "9", libB.report.fault ?? "lib9 result");
    const libBSnapshot = JSON.stringify(libB.report);
    const badSeat = await seatBinary(mainLibImage, [{ name: "libprobe", bytes: badLibrary }]);
    assert.equal(badSeat.kind, "fault", "missing export library must be rejected");
    const keptLib = await query();
    assert.equal(JSON.stringify(keptLib.report), libBSnapshot, "failed library launch preserves old installation");
    for (const libraries of [
      [{name: 'wrong', bytes: lib7}],
      [{name: 'libprobe', bytes: lib7}, {name: 'libprobe', bytes: lib9}],
      [{name: 'lib.probe!', bytes: lib7}],
    ]) {
      assert.equal((await seatBinary(mainLibImage, libraries)).kind, 'fault');
      assert.equal(JSON.stringify((await query()).report), libBSnapshot);
    }
    assert.notEqual(libASnapshot, libBSnapshot);
    summary.libraryReplacement = {
      firstLibraryResult: libA.report.registers[0],
      secondLibraryResult: libB.report.registers[0],
      launchReloadsNewLibrary: libA.report.registers[0] === "7" && libB.report.registers[0] === "9",
      failedReplacementRejected: true,
      oldSpacePreserved: true,
    };

    for (const magic of ["ZNB1", "ZPB1", "ZZAP"]) {
      const rejected = Uint8Array.from(retImage);
      rejected.set(Buffer.from(magic));
      assert.equal((await runBinary(rejected, undefined, "fault")).kind, "fault");
      assert.equal((await seatBinary(rejected)).kind, "fault");
      assert.equal(JSON.stringify((await query()).report), libBSnapshot);
    }
    summary.retiredRejected = true;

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
  runZbinLoadProbe().then((summary) => {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
