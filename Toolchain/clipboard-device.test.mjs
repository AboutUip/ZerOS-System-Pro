import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const hardware = path.join(repo, "ZerOS-PRO/Hardware");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const obrc = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"));
const { outputFiles } = await build({
  stdin: { resolveDir: hardware, contents: `
    export { ZerOS as bus } from './DeviceBus/Host/DeviceBusPage';
    export { ZerOS as page } from './Input/Host/InputRingPage';
    export { ZerOS as device } from './Clipboard/Host/ClipboardDevice';
    export { ZerOS as browser } from './Clipboard/Host/ClipboardPage';
    export { ZerOS as wire } from './Clipboard/Structure/ClipboardProtocol';
    export { ZerOS as runtime } from './Cpu/Native/ZbinRuntime';
    export { ZerOS as core } from './Cpu/Native/Zcp3Core';` },
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
});
const modules = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const Bus = modules.bus.Hardware.DeviceBus;
const Input = modules.page.Hardware.Input;
const Wire = modules.wire.Hardware.Clipboard;
const { ClipboardDevice } = modules.device.Hardware.Clipboard;
const { invokeBrowserClipboard } = modules.browser.Hardware.Clipboard;
const { ZbinRuntime } = modules.runtime.Hardware.Cpu;
const { Zcp3ServiceWait } = modules.core.Hardware.Cpu;

function deferred() {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
}

function fixture(handler) {
  assert.ok(Input.bindInputRingBuffer(new SharedArrayBuffer(Input.inputRingBuffer().byteLength)));
  Bus.initializeDeviceBus();
  assert.ok(Bus.insertDevice(0, { className: "other", protocol: "fixture" }).ok);
  const inserted = Bus.hotplugDevice(Wire.ClipboardDescriptor);
  assert.ok(inserted.ok);
  const slot = inserted.slotId;
  assert.notEqual(slot, 0);
  assert.equal(Bus.deviceBusSlot(slot).class, "data.exchange");
  assert.equal(Bus.deviceBusSlot(slot).protocol, "ZCB1");
  const focus = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(focus, 0, 1);
  const channel = new MessageChannel();
  let activity = deferred();
  const changed = () => activity.promise;
  const wake = () => {
    const previous = activity;
    activity = deferred();
    previous.resolve();
  };
  const device = new ClipboardDevice(slot, inserted.generation, channel.port2, focus, wake);
  channel.port1.onmessage = async ({ data }) => {
    if (data === null) return;
    const response = await handler(data, focus);
    channel.port1.postMessage(response, [response.bytes.buffer]);
  };
  const h2g = BigInt(Bus.deviceBusRingBaseBit(slot, "h2g"));
  const g2h = BigInt(Bus.deviceBusRingBaseBit(slot, "g2h"));
  const store = (address, word) => assert.ok(Input.inputRingWriteWide(Number(address), 8, word));
  const ack = () => Input.inputRingReadWide(Number(h2g + 256n), 8);
  const dropResponse = () => store(h2g + 64n, Bus.deviceBusMailbox(slot).h2g.producer);
  const setLease = (lease) => store(g2h + 256n, lease);
  function write(bytes) {
    const ring = Bus.deviceBusMailbox(slot).g2h;
    const offset = Number(ring.producer % 4096n);
    const take = Math.min(bytes.length, 4096 - Number(ring.producer - ring.consumer), 997);
    if (take <= 0) return 0;
    const first = Math.min(take, 4096 - offset);
    const start = g2h + 1024n;
    assert.ok(Input.inputRingWriteSpan(start + BigInt(offset * 8), bytes.subarray(0, first)));
    assert.ok(Input.inputRingWriteSpan(start, bytes.subarray(first, take)));
    store(g2h, ring.producer + BigInt(take));
    return take;
  }
  function read(count) {
    const ring = Bus.deviceBusMailbox(slot).h2g;
    const take = Math.min(count, Number(ring.producer - ring.consumer), 1009);
    if (take <= 0) return Buffer.alloc(0);
    const offset = Number(ring.consumer % 4096n);
    const first = Math.min(take, 4096 - offset);
    const start = h2g + 1024n;
    const bytes = Buffer.concat([Input.inputRingReadSpan(start + BigInt(offset * 8), first), Input.inputRingReadSpan(start, take - first)]);
    store(h2g + 64n, ring.consumer + BigInt(take));
    return bytes;
  }
  async function waitUntil(tryOnce) {
    for (;;) {
      const waiting = changed();
      const result = tryOnce();
      if (result) return result;
      await waiting;
    }
  }
  async function open(lease) {
    setLease(lease);
    await waitUntil(() => ack() === lease);
    dropResponse();
  }
  async function send(frame) {
    for (let offset = 0; offset < frame.length;) offset += await waitUntil(() => write(frame.subarray(offset)));
  }
  async function receive(count) {
    const out = Buffer.alloc(count);
    for (let offset = 0; offset < count;) {
      const data = await waitUntil(() => { const chunk = read(count - offset); return chunk.length && chunk; });
      offset += data.copy(out, offset);
    }
    return out;
  }
  function close() {
    device.stop();
    channel.port1.close();
  }
  return { slot, channel, focus, close, changed, ack, setLease, dropResponse, read, write, open, send, receive, waitUntil };
}

async function hostCases() {
  const entered = deferred();
  const late = deferred();
  const expired = deferred();
  const unexpected = [];
  const status = Wire.ClipboardStatus;
  let reads = 0;
  const api = {
    readText: () => {
      if (++reads === 1) { entered.resolve(); return late.promise; }
      if (reads === 3) return expired.promise;
      return Promise.resolve("旧".repeat(4000));
    },
    writeText: async (text) => { unexpected.push(text); },
  };
  let activated = true;
  let available = true;
  const guest = fixture((call, focus) => invokeBrowserClipboard(call, focus, available ? api : undefined, activated));
  try {
    const request = (op, id, count) => Wire.clipboardHeader(op, id, status.Ok, count);
    async function response(id, wanted) {
      const header = Wire.readClipboardHeader(await guest.receive(Wire.ClipboardHeaderBytes));
      assert.equal(header.id, id);
      assert.equal(header.status, BigInt(wanted));
      assert.equal(header.bytes, 0n);
    }
    await guest.open(1n);
    const frame = request(Wire.ClipboardOp.Read, 11n, 200);
    await guest.send(frame.subarray(0, 9));
    await guest.send(frame.subarray(9));
    await entered.promise;
    const oldGen = Bus.deviceBusSlot(guest.slot).generation;
    Atomics.store(guest.focus, 0, 2);
    guest.channel.port1.postMessage(null);
    await guest.waitUntil(() => Bus.deviceBusSlot(guest.slot).generation !== oldGen);
    late.resolve("discard me");
    await guest.open(2n);
    await guest.send(request(Wire.ClipboardOp.Read, 12n, 16));
    await response(12n, status.Stale);
    const hiddenGen = Bus.deviceBusSlot(guest.slot).generation;
    Atomics.store(guest.focus, 0, 3);
    guest.channel.port1.postMessage(null);
    await guest.waitUntil(() => Bus.deviceBusSlot(guest.slot).generation !== hiddenGen);
    await guest.open(3n);
    const badUtf8 = Buffer.from([0xc0, 0x80]);
    await guest.send(Buffer.concat([request(Wire.ClipboardOp.Write, 13n, badUtf8.length), badUtf8]));
    await response(13n, status.Invalid);
    await guest.open(4n);
    await guest.send(request(Wire.ClipboardOp.Read, 14n, 12000));
    const partial = Wire.readClipboardHeader(await guest.receive(Wire.ClipboardHeaderBytes));
    assert.equal(partial.bytes, 12000n);
    assert.ok(Bus.deviceBusMailbox(guest.slot).h2g.producer > Bus.deviceBusMailbox(guest.slot).h2g.consumer);
    // Cancel with unread body and reopen immediately; the new reader must not see it.
    guest.setLease(0n);
    await guest.open(5n);
    activated = false;
    await guest.send(request(Wire.ClipboardOp.Write, 15n, 0));
    await response(15n, status.ActivationRequired);
    await guest.open(6n);
    available = false;
    await guest.send(request(Wire.ClipboardOp.Write, 16n, 0));
    await response(16n, status.Unavailable);
    await guest.open(7n);
    available = activated = true;
    await guest.send(request(Wire.ClipboardOp.Read, 17n, 20));
    await response(17n, status.Expired);
    expired.resolve("too late");
    await guest.open(8n);
    await guest.send(request(Wire.ClipboardOp.Read, 18n, 20));
    await response(18n, status.TooLarge);
    assert.equal(reads, 4);
    assert.deepEqual(unexpected, []);
  } finally {
    guest.close();
  }
}

function words(...values) {
  const data = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => data.writeBigUInt64LE(BigInt(value), index * 8));
  return data;
}

function decode(data) {
  const buffer = Buffer.from(data);
  return Array.from({ length: buffer.length / 8 }, (_, index) => buffer.readBigUInt64LE(index * 8));
}

function compile(source, output, args = []) {
  const result = spawnSync(obrc, [source, "-I", lib, "-I", path.join(hardware, "Memory"),
    "-I", path.join(hardware, "Motherboard"), ...args, "-o", output], { cwd: work, encoding: "utf8", timeout: 120000 });
  assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  const bytes = fs.readFileSync(path.join(work, output));
  assert.equal(bytes.toString("ascii", 0, 4), "ZBIN");
  return bytes;
}

async function obrCase() {
  const shared = compile(path.join(lib, "obr/clipboard.obr"), "obr.clipboard.zdll", ["-shared", "--module-name", "obr.clipboard"]);
  const main = compile(path.join(here, "fixtures/clipboard-guest.obr"), "guest.zbin");
  assert.equal(shared.readUInt16LE(6), 2);
  const original = "\ufeff文🙂\0\r\n\x1b[201~\n".repeat(6000);
  assert.equal(Buffer.byteLength(original), 120000);
  // Exercise the library with positive bindings that deliberately share no slot encoding.
  const bindings = [19n, 0x153789abcdn, 37n, 0x468bc1592n, 53n];
  let written;
  let opens = 0;
  const guest = fixture((call, focus) => {
    return invokeBrowserClipboard(call, focus, {
      readText: async () => {
        if (call.lease === bindings[4]) throw new DOMException("fixture", "NotAllowedError");
        return original;
      },
      writeText: async (text) => { written = text; },
    }, true);
  });
  const startup = 0x71000000n;
  const initial = words(0, 0, 0, 0, startup + 40n, 81, 13, 29);
  const ops = new Map();
  let parked = 0;
  let handle = 0n;
  let started = false;
  let tagSeen = 0n;
  let observedReady = 0n;
  let snapshottedWrite = false;
  let pages = 0;
  const page = 4096n;
  const floor = 0x73000000n;
  const limit = 0x74000000n;
  const caller = 0x72000000n;
  const round = (n) => (n + page - 1n) / page * page;
  try {
    const runtime = new ZbinRuntime({
      extraMappings: [
        { kind: "ram", start: startup, memory: initial, readable: true, writable: false, executable: false },
        { kind: "ram", start: 0x72000000n, memory: Buffer.alloc(140000), readable: true, writable: true, executable: false },
      ],
      platform: {
        svc(envelope, sq, core) {
          const [endpoint, generation, queue, tag, op, object, iv, ic, ov, oc, deadline, cq] = decode(envelope);
          assert.deepEqual([endpoint, generation, queue, object, deadline], [81n, 13n, 29n, 0n, 0n]);
          const memory = core.memory;
          const vectors = (address, count) => Array.from({ length: Number(count) }, (_, i) => decode(memory.readRange(address + BigInt(i * 16), 16n)));
          const input = vectors(iv, ic).map(([address, size]) => Buffer.from(memory.readRange(address, size)));
          const outputs = vectors(ov, oc);
          const args = decode(input[0] ?? Buffer.alloc(0));
          const pause = () => { parked += 1; throw new Zcp3ServiceWait(sq); };
          let status = 0;
          let out = [];
          if (op === 18n) {
            assert.deepEqual(args.slice(0, 2), [0n, 0n]);
            assert.deepEqual(args.slice(3), [3n, 1n]);
            const address = memory.anonymousRange(2n, 0n, round(args[2]), 3n, floor, limit, page, []);
            assert.ok(address > 0n);
            pages++;
            out = [words(address)];
          } else if (op === 19n) {
            const [address, size] = args;
            assert.ok(memory.readRange(address, size).every(byte => byte === 0), 'private clipboard scratch must be erased before reuse');
            assert.equal(memory.anonymousRange(4n, address, round(size), 0n, floor, limit, page, []), 0n);
            pages--;
          } else if (op === 22n) {
            assert.equal(handle, 0n);
            assert.deepEqual(args, [5n, 3n]);
            handle = bindings[opens++];
            assert.ok(handle > 0n);
            guest.setLease(handle);
            started = false;
            observedReady = 0n;
            out = [words(handle)];
          } else if (op === 6n) {
            assert.equal(args[0], handle);
            guest.setLease(0n);
            handle = 0n;
          } else if (op === 28n) {
            assert.equal(args[0], handle);
            assert.ok(args[1] === 5n || args[1] === 6n);
            if (guest.ack() !== handle) pause();
            if (!started) { guest.dropResponse(); started = true; }
            if (handle === bindings[1] && !snapshottedWrite) {
              // begins have returned; destroy the source before the library's first send.
              memory.writeRange(caller, 120000n, Buffer.alloc(120000, 0x78));
              snapshottedWrite = true;
            }
            const { h2g, g2h } = Bus.deviceBusMailbox(guest.slot);
            if (args[1] === 5n && h2g.producer === h2g.consumer) pause();
            if (args[1] === 6n && g2h.producer - g2h.consumer === 4096n) pause();
            observedReady = args[1] - 4n;
            out = [words(observedReady)];
          } else if (op === 7n || op === 8n) {
            assert.equal(args[0], handle);
            assert.ok(args[1] > 0n && args[1] <= 4096n);
            assert.equal(guest.ack(), handle);
            assert.equal(observedReady, op === 7n ? 1n : 2n, 'step did I/O without the corresponding watch');
            observedReady = 0n;
            if (op === 7n) {
              assert.ok(outputs[1][0] < caller || outputs[1][0] >= caller + 140000n, 'read directly into the caller buffer before success');
              const bytes = guest.read(Number(args[1]));
              assert.ok(bytes.length);
              out = [words(bytes.length), bytes];
            } else {
              assert.equal(BigInt(input[1].length), args[1]);
              const taken = guest.write(input[1]);
              assert.ok(taken > 0);
              out = [words(taken)];
            }
          } else if (op === 4n) {
            assert.equal(args[0], 0n, `Obr guest checkpoint ${args[0]}`);
          } else {
            status = 2;
          }
          assert.equal(tag, ++tagSeen);
          assert.equal(outputs.length, out.length);
          out.forEach((bytes, i) => {
            assert.ok(bytes.length <= Number(outputs[i][1]));
            memory.writeRange(outputs[i][0], BigInt(bytes.length), bytes);
          });
          const used = out.reduce((sum, bytes) => sum + bytes.length, 0);
          memory.writeRange(cq, 64n, words(endpoint, generation, queue, tag, status, used, 0, tag));
          ops.set(op, (ops.get(op) ?? 0) + 1);
          return status;
        },
      },
    });
    const { core } = runtime.loadExecutable(main, { registers: [0n, startup], libraries: [{ name: "obr.clipboard", bytes: shared }] });
    for (;;) {
      const wake = guest.changed();
      try {
        const run = core.runSlice(2_000_000);
        assert.equal(run.kind, "halt", run.fault?.detail);
        break;
      } catch (error) {
        if (!(error instanceof Zcp3ServiceWait)) throw error;
        await wake;
      }
    }
    assert.equal(core.getRegister(0), 0n);
    assert.equal(pages, 0);
    assert.ok(snapshottedWrite);
    assert.equal(written, original);
    assert.equal(ops.get(22n), 5);
    assert.equal(ops.get(6n), 5);
    assert.ok(ops.get(7n) > 120 && ops.get(8n) > 120 && parked > 0);
    console.log(`Obr ZBIN + ZDLL + real ABI core: ${Buffer.byteLength(written)} bytes each direction; ${tagSeen} SQ/CQ, ${parked} parked watches, no parked transfer steps`);
  } finally {
    guest.close();
  }
}

const artifacts = process.env.CLIPBOARD_WORKDIR;
const scratch = path.resolve(artifacts || os.tmpdir());
fs.mkdirSync(scratch, { recursive: true });
const work = fs.mkdtempSync(path.join(scratch, "clipboard-device-"));
if (artifacts) console.log(`Clipboard artifacts: ${work}`);
else process.once("exit", () => fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }));
const watchdog = setTimeout(() => { throw new Error("clipboard test notification timed out"); }, 60000);
try {
  await hostCases();
  console.log("ZCB1 DeviceBus: split header, stale focus/response, partial cancellation, invalid UTF-8, missing activation, unavailable API and deadline passed");
  await obrCase();
} finally {
  clearTimeout(watchdog);
}
