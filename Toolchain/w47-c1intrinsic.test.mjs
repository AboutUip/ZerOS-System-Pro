/**
 * W47 C1 product runtime platform dispatcher.
 *
 * Compiles a real Obr program containing all six intrinsic groups
 * (OS/Query/Gpu/Port/Font/Ui) to ZBIN and runs it through the product
 * CpuDispatch Worker / CpuRuntime ZCP3 seat path. The core port is driven by a
 * test peer that records every resolved host/GPU command and supplies
 * deterministic replies, proving the product dispatcher (not a test-only
 * platform hook) dispatches each instruction into the existing board/GPU/port/query
 * command protocol and writes results back into the ZCP3 core.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { resolveObrc } from "./Build/Plan.mjs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const obrc = resolveObrc(repo);
assert.ok(fs.existsSync(obrc), `obrc is missing at ${obrc}; build ObrCompiler first`);
const libInclude = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryInclude = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const boardInclude = path.join(repo, "ZerOS-PRO/Hardware/Motherboard");

const work = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), "w47-c1intrinsic-"));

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

function doubleBits(value) {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, value, true);
  return new DataView(buffer).getBigUint64(0, true);
}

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
  await build({
    ...shared,
    entryPoints: [path.resolve(repo, "ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch.ts")],
    outfile: path.join(work, "CpuDispatch.mjs"),
  });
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

  const source = `#VERSION 2
import board;
import obr.gpu;
import obr.draw.ui;
import obr.draw.font;
import obr.sys.os;

deRfun main(): int {
  if (query(1L, 11L, 3L) != 0L) return 1;
  if (query(4L, 0L, 0L) != 4000L) return 2;
  if (gpu::accel(6L, 1.0D, 0.0D, 0.0D, 1.0D) != 0L) return 3;
  if (obr::ui::width() != 640L) return 4;
  obr::ui::clear(0x112233L, 0x80L);
  obr::ui::clip(1L, 2L, 3L, 4L);
  obr::ui::unclip();
  obr::ui::present();
  long face = obr::font::face(4096L, 8L, 12L);
  if (face != 55L) return 5;
  obr::font::select(face, 2L, 3L);
  long glyphs = 0x4200000041L;
  obr::font::draw((long)&glyphs, 2L);
  if (gpu::accel(44L, 4145.0D, 4097.0D, 4101.0D, 4.0D) != 4L) return 24;
  if (port::state(2L) != 77L) return 6;
  if (port::char(2L, 3L) != 88L) return 7;
  if (xchg(1L, 0L, 99L) != 123L) return 8;
  long scratchBytes = 4129L;
  if (bulk(2L, 125L, 20L) != 21L) return 9;
  if (carry(2L, 1L, 2L, scratchBytes, 4L) != 22L) return 10;
  if (offer(2L, 125L, 20L, scratchBytes, 8L) != 23L) return 11;
  if (obr::os::core() != 3L) return 12;
  obr::os::gate();
  obr::os::bound(4L, 0L, 8388608L);
  obr::os::slice(100L);
  if (obr::os::irqMask(3L) != 0L) return 15;
  if (obr::os::irqUnmask(3L) != 0L) return 16;
  if (obr::os::irqNesting() != 0L) return 17;
  if (obr::os::irqWaitGeneration(3L, 3L) != 0L) return 18;
  if (obr::os::irqWaitActive(3L, 3L) != 0L) return 19;
  if (obr::os::irqWaitCancel(123L) != 0L) return 20;
  if (obr::os::irqWaitTake(3L, 3L) != 0L) return 21;
  if (obr::os::onlineMask() != 8L) return 22;
  obr::os::dwell(16L);
  long slot = 1234L;
  if (obr::os::take(&slot) != 0L) return 13;
  if (slot != 0L) return 14;
  return 0;
}
`;
  fs.writeFileSync(path.join(work, "main.obr"), Buffer.from(source, "utf8"));
  const compiled = spawnSync(
    obrc,
    ["main.obr", "-zbin", "--freestanding", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "main.zbin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(
    compiled.status,
    0,
    `obrc main.obr failed:\n${compiled.stdout}\n${compiled.stderr}`,
  );
  const binary = fs.readFileSync(path.join(work, "main.zbin"));

  fs.writeFileSync(path.join(work, "bad-envelope.obr"), Buffer.from(`#VERSION 2
import obr.zcp3;
struct Env {
  long w0; long w1; long w2; long w3; long w4; long w5;
  long w6; long w7; long w8; long w9; long w10; long w11;
}
deRfun main(): int {
  Env env;
  env.w0 = 0x4f4252L;
  env.w1 = 1L;
  env.w2 = 0L;
  env.w3 = 1L;
  env.w4 = 36L;
  env.w5 = 0L;
  env.w6 = 0L;
  env.w7 = 0L;
  env.w8 = 0L;
  env.w9 = 0L;
  env.w10 = 0L;
  env.w11 = 0L;
  obr::zcp3::svc((long)&env);
  return 0;
}
`, "utf8"));
  const badCompiled = spawnSync(
    obrc,
    ["bad-envelope.obr", "-zbin", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "bad-envelope.zbin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(badCompiled.status, 0, `obrc bad-envelope.obr failed:\n${badCompiled.stdout}\n${badCompiled.stderr}`);
  const badBinary = fs.readFileSync(path.join(work, "bad-envelope.zbin"));

  fs.writeFileSync(path.join(work, "guest-port.obr"), Buffer.from(`#VERSION 2
import board;
deRfun main(): int {
  long value = port::char(2L, 3L);
  return value == 88L ? 0 : 1;
}
`, "utf8"));
  const guestCompiled = spawnSync(
    obrc,
    ["guest-port.obr", "-zbin", "-I", libInclude, "-I", memoryInclude, "-I", boardInclude, "-o", "guest-port.zbin"],
    { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(guestCompiled.status, 0, `obrc guest-port.obr failed:\n${guestCompiled.stdout}\n${guestCompiled.stderr}`);
  const guestBinary = fs.readFileSync(path.join(work, "guest-port.zbin"));
  fs.writeFileSync(path.join(work, 'guest-gpu.obr'), `import obr.sys.os;
deRfun main(): int { return (int)obr::os::gpuQueue(1L, 1L, 0L, 0L); }`);
  const gpuCompiled = spawnSync(obrc, ['guest-gpu.obr', '-I', libInclude, '-o', 'guest-gpu.zbin'], {cwd:work, encoding:'utf8'});
  assert.equal(gpuCompiled.status, 0, gpuCompiled.stderr);
  const gpuBinary = fs.readFileSync(path.join(work, 'guest-gpu.zbin'));

  const cpu = openWorker(bootPath, path.join(work, "CpuDispatch.mjs"), "ZerOS.Hardware.Cpu.acceptCpuMessage");
  try {
    await cpu.wait((message) => message.kind === "ready", "cpu ready");
    const ramPool = new SharedArrayBuffer(4096);
    const ramDirectory = new SharedArrayBuffer(8 * 1024 * 1024);
    new Int32Array(ramDirectory)[1] = 1;
    new Uint8Array(ramPool).set([1,2,3,4,5,6,7,8]);
    cpu.post({ kind: "bind", supported: ["ZCP3"], clockOrigin: performance.now(), ramPool, ramDirectory });
    await cpu.wait((message) => message.kind === "seated", "seated");

    const channel = new MessageChannel();
    const hostMessages = [];
    const spanMessages = [];
    channel.port2.onmessage = (event) => {
      const message = event.data;
      if (message === null || typeof message !== "object") return;
      const kind = message.kind;
      if (kind === "worker-init" || kind === "state" || kind === "forget-reads") return;
      if (kind === "span") {
        spanMessages.push({ address: message.address, length: message.length });
        channel.port2.postMessage({
          kind: "span",
          ok: true,
          bytes: new Uint8Array(Number(message.length)),
          message: "",
        });
        return;
      }
      if (kind === "store-span" || kind === "store-spans") {
        channel.port2.postMessage({ kind: "stored", ok: true });
        return;
      }
      if (kind === "query-fill") {
        channel.port2.postMessage({ kind: "filled", ok: true });
        return;
      }
      if (kind === "host" || kind === "gpu") {
        hostMessages.push(message);
        let value = 0n;
        if (kind === "host") {
          if (message.op === "query") {
            value = message.seat === 3 ? 640n : 4000n;
          } else if (message.op === "port-state") value = 77n;
          else if (message.op === "port-char") value = 88n;
          else if (message.op === "xchg") value = 123n;
          else if (message.op === "fill") value = 21n;
          else if (message.op === "carry") { new Uint8Array(ramPool)[32] = 22; value = 22n; }
          else if (message.op === "offer") { new Uint8Array(ramPool)[32] = 23; value = 23n; }
        } else if (message.gpuOp === "accel") {
          if (message.operation === 40n) value = 55n;
          else if (message.operation === 41n || message.operation === 42n) value = 0n;
          else if (message.operation === 6n || message.operation === 2n || message.operation === 23n || message.operation === 24n) value = 0n;
          else value = 42n;
        }
        channel.port2.postMessage({ kind: "result", ok: true, isStore: false, value, message: "" });
        return;
      }
      channel.port2.postMessage({ kind: "result", ok: false, isStore: false, value: 0n, message: `unexpected ${String(kind)}` });
    };
    channel.port2.start();
    cpu.post({ kind: "mount", ordinal: 3, port: channel.port1 }, [channel.port1]);

    const guestChannel = new MessageChannel();
    const guestMessages = [];
    guestChannel.port2.onmessage = (event) => {
      const message = event.data;
      if (message === null || typeof message !== "object") return;
      if (message.kind === "worker-init" || message.kind === "state" || message.kind === "forget-reads") return;
      if (message.kind === "store-span" || message.kind === "store-spans") {
        guestChannel.port2.postMessage({ kind: "stored", ok: true });
        return;
      }
      if (message.kind === "span") {
        guestChannel.port2.postMessage({ kind: "span", ok: true, bytes: new Uint8Array(Number(message.length)), message: "" });
        return;
      }
      guestMessages.push(message);
      guestChannel.port2.postMessage({ kind: "result", ok: true, isStore: false, value: 0n, message: "" });
    };
    guestChannel.port2.start();
    cpu.post({ kind: "mount", ordinal: 4, port: guestChannel.port1 }, [guestChannel.port1]);
    cpu.post({ kind: "seat", ordinal: 4, binary: guestBinary });
    const guestSeated = await cpu.wait((message) => message.kind === "ok" || message.kind === "fault", "guest seat");
    assert.equal(guestSeated.kind, "ok", guestSeated.message ?? "guest seat failed");

    cpu.post({kind:'seat',ordinal:3,binary:badBinary,firmware:true});
    assert.equal((await cpu.wait(m=>m.kind==='ok'||m.kind==='fault','malformed supervisor seat')).kind,'ok');
    cpu.post({kind:'zbin-schedule',ticket:3,ordinal:3});
    const malformed = await cpu.wait(m=>m.kind==='zbin-scheduled'&&m.ticket===3,'malformed supervisor');
    assert.equal(malformed.ok,false);
    assert.match(malformed.message,/svc requires a nonzero aligned CQ/);
    const recorded = await cpu.wait(m => m.kind === 'fault' && m.core === 3, 'malformed supervisor fault record');
    assert.match(recorded.message, /svc requires a nonzero aligned CQ/);
    assert.equal(hostMessages.length,0);
    cpu.post({ kind: "seat", ordinal: 3, binary, firmware: true });
    const seated = await cpu.wait((message) => message.kind === "ok" || message.kind === "fault", "seat result");
    assert.equal(seated.kind, "ok", seated.message ?? "seat failed");
    cpu.post({ kind: "zbin-schedule", ticket: 1, ordinal: 3 });
    const scheduled = await cpu.wait((message) => message.kind === "zbin-scheduled" && message.ticket === 1, "schedule");
    assert.equal(scheduled.ok, true, scheduled.message ?? "zbin run failed");
    cpu.post({ kind: "zbin-query", ticket: 2, ordinal: 3 });
    const report = await cpu.wait((message) => message.kind === "zbin-result" && message.ticket === 2, "zbin query");
    assert.equal(report.ok, true, report.message ?? "zbin query failed");
    assert.equal(report.report.halted, true, "ZBIN program halted");
    assert.equal(report.report.faulted, false, "ZBIN program did not fault");
    assert.equal(report.report.registers[0], "0", "main returned 0 via platform dispatcher");

    const hostOps = hostMessages
      .filter((message) => message.kind === "host")
      .map((message) => message.op);
    assert.deepEqual(hostOps, [
      "query",
      "query",
      "port-state",
      "port-char",
      "xchg",
      "fill",
      "carry",
      "offer",
    ], "resolved host command sequence");
    const queryMessages = hostMessages.filter((message) => message.kind === "host" && message.op === "query");
    assert.deepEqual(
      queryMessages.map((message) => [message.seat, message.field, message.index]),
      [[4, 0, 0], [3, 0, 0]],
      "query seat/field/index forwarding",
    );

    const gpu = hostMessages.filter((message) => message.kind === "gpu");
    const accelOps = gpu.filter((message) => message.gpuOp === "accel").map((message) => Number(message.operation));
    assert.deepEqual(accelOps, [6, 3, 5, 23, 2, 24, 40, 41, 42, 44], "GPU/UI/font intrinsic lowering");
    assert.equal(gpu.some((message) => message.gpuOp === "present"), true, "UI present forwarded");
    const clear = gpu.find((message) => message.gpuOp === "accel" && message.operation === 3n && message.a === doubleBits(17 / 255));
    assert.ok(clear, "UI clear color components forwarded");
    assert.equal(clear.b, doubleBits(0x22 / 255));
    assert.equal(clear.c, doubleBits(0x33 / 255));
    assert.equal(clear.d, doubleBits(128 / 255));
    const clearMask = gpu.find((message) => message.gpuOp === "accel" && message.operation === 5n);
    assert.ok(clearMask, "UI clear issues the color clear operation");
    assert.equal(clearMask.a, doubleBits(1));
    const clipFinal = gpu.find((message) => message.gpuOp === "accel" && message.operation === 2n);
    assert.ok(clipFinal, "UI clip scissor forwarded");
    assert.equal(clipFinal.a, doubleBits(1));
    assert.equal(clipFinal.b, doubleBits(2));
    assert.equal(clipFinal.c, doubleBits(3));
    assert.equal(clipFinal.d, doubleBits(4));
    const faceMessage = gpu.find((message) => message.gpuOp === "accel" && message.operation === 40n);
    assert.ok(faceMessage, "font face forwarded as GPU accel 40");
    assert.equal(faceMessage.a, doubleBits(4096));
    assert.equal(faceMessage.b, doubleBits(8));
    assert.equal(faceMessage.c, doubleBits(12));
    assert.equal(faceMessage.bytes instanceof Uint8Array, true, "font face carries staged bytes");
    assert.equal(faceMessage.bytes.length, 8);
    assert.deepEqual([...faceMessage.bytes], [1,2,3,4,5,6,7,8]);
    const draw = gpu.find(message => message.operation === 42n);
    assert.deepEqual([...draw.bytes], [65,0,0,0,66,0,0,0], 'font data read from the high stack');
    const compute = gpu.find(message => message.operation === 44n);
    assert.deepEqual([...compute.bytes], [2,3,4,5,6,7,8,0]);
    assert.equal(compute.computeDst, 4145 * 8);
    assert.deepEqual([compute.a,compute.b,compute.c], [4145,4097,4101].map(address => doubleBits(address * 8)));
    const fill = hostMessages.find((message) => message.kind === "host" && message.op === "fill");
    assert.equal(fill.port, 2n);
    assert.equal(fill.address, 1000n);
    assert.equal(fill.count, 20n);
    const carry = hostMessages.find((message) => message.kind === "host" && message.op === "carry");
    assert.deepEqual(
      [carry.port, carry.handle, carry.offset, carry.count],
      [2n, 1n, 2n, 4n],
    );
    const offer = hostMessages.find((message) => message.kind === "host" && message.op === "offer");
    assert.equal(offer.port, 2n);
    assert.equal(offer.request, 1000n);
    assert.equal(offer.length, 20n);
    assert.equal(offer.limit, 8n);
    assert.equal(typeof carry.address, "bigint");
    assert.equal(carry.address, 4129n * 8n);
    assert.equal(offer.reply, carry.address, "carry/offer share the guest scratch buffer");
    assert.equal(new Uint8Array(ramPool)[32],23);
    assert.equal(spanMessages.length,0,'physical RAM must not be mirrored through the guest worker');

    // Core 4 was marked guest by core 3's bound() call; privileged port command must be denied.
    cpu.post({ kind: "zbin-schedule", ticket: 4, ordinal: 4 });
    const guestScheduled = await cpu.wait((message) => message.kind === "zbin-scheduled" && message.ticket === 4, "guest schedule");
    assert.equal(guestScheduled.ok, false, "guest privileged port command must fail");
    assert.match(String(guestScheduled.message), /platform requires supervisor mode/);
    assert.equal(guestMessages.some((message) => message.kind === "host" && message.op === "port-char"), false);
    const gpuChannel = new MessageChannel();
    cpu.post({kind:'mount',ordinal:5,port:gpuChannel.port1},[gpuChannel.port1]);
    cpu.post({kind:'seat', ordinal:5, binary:gpuBinary});
    assert.equal((await cpu.wait(m=>m.kind==='ok'||m.kind==='fault', 'user GPU seat')).kind,'ok');
    cpu.post({kind:'zbin-schedule', ordinal:5, ticket:5});
    const denied = await cpu.wait(m=>m.kind==='zbin-scheduled'&&m.ticket===5,'user GPU');
    assert.equal(denied.ok,false);
    assert.match(denied.message,/platform requires supervisor mode/);

    console.log(
      "w47-c1intrinsic: product CpuRuntime dispatches platform groups " +
        "OS/Query/Gpu/Port/Font/Ui through resolved board/GPU commands, query/font/port results, take writeback, " +
        "malformed envelope and guest privilege rejection ok",
    );
  } finally {
    try { await cpu.worker.terminate(); } catch { /* closed */ }
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
