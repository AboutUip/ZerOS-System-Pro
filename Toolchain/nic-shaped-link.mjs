/* Two production ZCP3 TCP endpoints over a private event-driven NIC link.
 * Logical-clock samples and measurements of the standalone NIC server are
 * separate evidence; neither represents browser-to-guest wall-clock latency.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { bundle, repo as defaultRepo, runtimeSource } from "./zcp3-migration-fixture.mjs";
import { compileStreamFixture } from "./fixtures/nic-stream.mjs";
import { processEntry } from "./obr-language-test-process.mjs";
import { protocolById } from "../Compiler/Debugger/Tools/protocol-constants.generated.mjs";
import { ZNC2_STATUS, Znc2Endpoint, computeFirstFlightStopAndWait, createVirtualLinkState, encodeZnc2TxRequest, makeDeterministicFrame, planVirtualTransmission } from "./i1-network-probe.mjs";

const MIB = 1024 * 1024;
export const SHAPED_LINK_DEFAULTS = Object.freeze({
  payloadBytes: 4096, fullWorkloadBytes: 16 * MIB, wirePayloadBytes: 16 * MIB,
  wireFrameBytes: 65536, rttMs: 20, linkMbit: 100, lossPercent: 0,
  windowBytes: 524288, dataChunkBytes: MIB, minEffectiveMbit: 70,
});
const payloadAddress = 0x30000000n;
const statsAddress = payloadAddress - 4096n;
const clientMac = 0x020000000001n;
const serverMac = 0x200000000001n;
const clientIp = 167772162;
const serverIp = 167772161;
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const payloadChunkBytes = SHAPED_LINK_DEFAULTS.dataChunkBytes;
const tcpLocalWindowWord = 15;
const tcpRetransmitsWord = 10;
const codes = Object.fromEntries(protocolById("ZKABI2").tables.find(({ name }) => name === "KABIOperation").rows.map(({ name, code }) => [name, BigInt(code)]));
function words(...values) {
  const output = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => output.writeBigUInt64LE(BigInt(value), index * 8));
  return output;
}
function readWords(bytes) {
  const input = Buffer.from(bytes);
  return Array.from({ length: input.length / 8 }, (_, index) => input.readBigUInt64LE(index * 8));
}

function tcpFrameInfo(frame) {
  if (!(frame instanceof Uint8Array) || frame.length < 54) return null;
  if (frame[12] !== 0x08 || frame[13] !== 0x00 || frame[23] !== 6) return null;
  const ipHeader = ((frame[14] ?? 0) & 0x0f) * 4;
  if (ipHeader < 20) return null;
  const total = (frame[16] << 8) | frame[17];
  const tcpAt = 14 + ipHeader;
  const header = ((frame[tcpAt + 12] ?? 0) >> 4) * 4;
  if (header < 20 || total < ipHeader + header || frame.length < 14 + total) return null;
  const payloadLength = total - ipHeader - header;
  return {
    flags: frame[tcpAt + 13] ?? 0,
    seq: (((frame[tcpAt + 4] ?? 0) << 24) | ((frame[tcpAt + 5] ?? 0) << 16) | ((frame[tcpAt + 6] ?? 0) << 8) | (frame[tcpAt + 7] ?? 0)) >>> 0,
    ack: (((frame[tcpAt + 8] ?? 0) << 24) | ((frame[tcpAt + 9] ?? 0) << 16) | ((frame[tcpAt + 10] ?? 0) << 8) | (frame[tcpAt + 11] ?? 0)) >>> 0,
    window: (((frame[tcpAt + 14] ?? 0) << 8) | (frame[tcpAt + 15] ?? 0)) >>> 0,
    payloadLength,
    payloadOffset: tcpAt + header,
  };
}


async function startShapedServer(nicBin, options) {
  const args = [
    "--addr", "127.0.0.1:0",
    "--wire", "virtual",
    "--delay-ms", String(options.rttMs / 2),
    "--rate-mbit", String(options.linkMbit),
    "--loss-percent", String(options.lossPercent),
  ];
  const child = spawn(nicBin, args, { cwd: options.root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "";
  let stderr = "";
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`shaped zeros-nic did not start: ${stdout}${stderr}`)), 8000);
      const fail = (error) => { clearTimeout(timer); reject(error); };
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
        const match = /^ZNC2 NIC (ws:\/\/127\.0\.0\.1:[1-9]\d*\/[^\s]+)\r?\n/m.exec(stdout);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.once("error", fail);
      child.once("exit", (code) => fail(new Error(`shaped zeros-nic exited ${code}: ${stdout}${stderr}`)));
    });
    return { child, url, args };
  } catch (error) {
    await stopChild(child);
    throw error;
  }
}

async function stopChild(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill(); } catch { /* ignore */ }
  });
}


function guestSource(role, size, windowBytes) {
  const client = role === "client";
  return `#VERSION 2
import tcp;
import net;
import memory;
deRfun main(): int {
  NetConfig cfg;
  cfg.ok = 1L;
  cfg.mac = ${client ? clientMac : serverMac}L;
  cfg.ip = ${client ? clientIp : serverIp}L;
  cfg.prefix = 24L;
  cfg.gateway = ${client ? serverIp : clientIp}L;
  cfg.wire = net::WireVirtual;
  cfg.wireText = "virtual:lab";
  cfg.dhcp = 0L; cfg.dns = 0L; cfg.host = 0L; cfg.port = 0L;
  if (tcp::setOptions(${windowBytes}L, 63000L) != 0L) return 1;
  if (tcp::setTiming(1000L, 200L, 60000L, 0L, 8L) != 0L) return 2;
  if (net::ready(cfg) != net::StatusOk) return 3;
  ${client ? "long conn = tcp::connect(cfg, 167772161L, 7000L, 5000L);" : `
  if (net::answerWait(cfg, 0L, 0L, 0L, 5000L) != 1L) return 4;
  long conn = tcp::accept(cfg, 7000L, 5000L);`}
  if (conn < 0L) return 5;
  long moved = 0L;
  while (moved < ${size}L) {
    ${client ? `long n = ${size}L - moved;
    if (n > ${payloadChunkBytes}L) n = ${payloadChunkBytes}L;
    if (tcp::sendTimeout(conn, ${payloadAddress}L + moved, n, 30000L) != 0L) return 6;` : `long n = tcp::recv(conn, 30000L);
    if (n <= 0L || moved + n > ${size}L) return 7;
    memory::move(${payloadAddress}L + moved, tcp::received(conn), n);`}
    moved = moved + n;
  }
  if (tcp::stats(conn, ${statsAddress}L) != 0L) return 8;
  return 0;
}`;
}

export async function runShapedWireThroughput(options = {}) {
  const { root = defaultRepo, frameBytes = SHAPED_LINK_DEFAULTS.wireFrameBytes,
    payloadBytes = SHAPED_LINK_DEFAULTS.wirePayloadBytes } = options;
  const { rttMs, linkMbit, lossPercent } = { ...SHAPED_LINK_DEFAULTS, ...options };
  createVirtualLinkState({ rttMs, linkMbit, loss: lossPercent / 100 });
  if (!Number.isSafeInteger(frameBytes) || frameBytes < 14 || frameBytes > 262144
      || !Number.isSafeInteger(payloadBytes) || payloadBytes < frameBytes || payloadBytes > 64 * MIB
      || payloadBytes % frameBytes !== 0) throw new Error("frameBytes must be 14..262144 and divide payloadBytes (up to 64 MiB)");
  const binary = process.platform === "win32" ? "x86_64-pc-windows-gnu/release/zeros-nic.exe" : "release/zeros-nic";
  const nicBin = path.resolve(options.nicBin ?? path.join(root, "ZerOS-PRO/Hardware/Nic/Server/target", binary));
  const { child, url, args } = await startShapedServer(nicBin, { root, rttMs, linkMbit, lossPercent });
  const config = { frameBytes, batchBytes: 16 * MIB, packets: 4096, rxQueues: 1, txQueues: 1, generation: 1 };
  const sender = new Znc2Endpoint(`${url}?wire=virtual:j-shaped`, { ...config, endpoint: 11 });
  const receiver = new Znc2Endpoint(`${url}?wire=virtual:j-shaped`, { ...config, endpoint: 12 });
  try {
    await Promise.all([sender.open(), receiver.open()]);
    const [from, to] = await Promise.all([sender.link(), receiver.link()]);
    assert.ok(from.ok && from.link.up && to.ok && to.link.up, "private NIC link is down");
    const mac = value => Buffer.from(value.toString(16).padStart(12, "0"), "hex");
    const nframes = payloadBytes / frameBytes;
    const frames = Array.from({ length: nframes }, (_, seed) => makeDeterministicFrame(frameBytes, {
      seed, srcMac: mac(from.link.mac), dstMac: mac(to.link.mac),
    }));
    const hash = crypto.createHash("sha256");
    let received = 0;
    const deadlineMs = 5000 + (payloadBytes * 8) / (linkMbit * 1000) + rttMs;
    const start = performance.now();
    const receive = async () => {
      while (received < nframes && performance.now() - start < deadlineMs) {
        const reply = await receiver.rx(config.batchBytes, 250);
        if (!reply.ok && reply.status === ZNC2_STATUS.again) continue;
        assert.ok(reply.ok, `NIC RX failed: ${reply.reason ?? reply.status}`);
        for (const frame of reply.frames) { hash.update(frame); received++; }
        receiver.releaseReceiveBuffer(reply.sourceBuffer);
      }
    };
    const transmit = async () => {
      for (let i = 0; i < nframes; i += 32) {
        const batch = frames.slice(i, i + 32);
        const tx = await sender.txRequest(encodeZnc2TxRequest(batch));
        assert.ok(tx.ok && tx.sent === batch.length, `NIC TX failed: ${tx.status}, sent ${tx.sent}/${batch.length}`);
      }
    };
    await Promise.all([receive(), transmit()]);
    const elapsedMs = performance.now() - start;
    const expectedSha256 = sha256(Buffer.concat(frames));
    const receivedSha256 = hash.digest("hex");
    const verified = received === nframes && expectedSha256 === receivedSha256;
    return { basis: "standalone-znc2-wall-clock", status: verified ? "ok" : "failed", verified,
      payloadBytes, frameBytes, rttMs, linkMbit, lossPercent, elapsedMs, framesReceived: received,
      effectiveMbit: received * frameBytes * 8 / (elapsedMs * 1000), expectedSha256, receivedSha256,
      nicBinarySha256: sha256(fs.readFileSync(nicBin)), args };
  } finally {
    sender.close();
    receiver.close();
    await stopChild(child);
  }
}

let modules;
function loadRuntime() {
  return modules ??= bundle(`${runtimeSource}
    export * as Service from "./ZerOS-PRO/Hardware/Cpu/Native/ServiceWire";
    export { ZerOS as Nic } from "./ZerOS-PRO/Hardware/Nic/Structure/NicWire";`);
}

function guest(runtime, role, size, windowBytes, link) {
  const { Service, ZbinRuntime } = runtime;
  const wire = runtime.Nic.Hardware.Nic;
  const client = role === "client";
  const mac = client ? clientMac : serverMac;
  const binding = [client ? 19n : 20n, 41n, 7n];
  const entry = processEntry([], binding);
  const payload = Buffer.alloc(size);
  const stats = Buffer.alloc(4096);
  const storage = Buffer.alloc(4 * 1024 * 1024);
  const storageBase = 0x16000000n;
  const fd = 0x140000001n;
  const side = { role, payload, stats, rx: [], waitingUntil: null, status: null, steps: 0, requests: 0 };
  if (client) {
    let pattern = 0xa0c17e25;
    for (let i = 0; i < size; i++) {
      pattern = (Math.imul(pattern, 1664525) + 1013904223) >>> 0;
      payload[i] = pattern >>> 24;
    }
  }
  let response = Buffer.alloc(0);
  let receiveDeadline = null;
  let allocated = false;
  let channelOpen = false;
  let tag = 0n;

  function nic(input) {
    if (input.readBigUInt64LE() === 256n) {
      assert.deepEqual(readWords(input.subarray(8, 24)), [1n, 1n]);
      assert.equal(input.subarray(24).toString(), "virtual:lab");
      return words(0, 2, 1, 1, 65535, mac, 1);
    }
    const request = wire.decodeNicRequest(input);
    switch (request.op) {
      case wire.NicOpLink:
        return wire.encodeNicLinkReply({ up: true, mtu: 65535, mac, internal: true });
      case wire.NicOpTxQueue: {
        assert.equal(request.queue, 1n);
        const packets = wire.decodeNicBatch(request.batch);
        for (const frame of packets) link.send(role, Buffer.from(frame));
        return wire.encodeNicTxReply(BigInt(packets.length));
      }
      case wire.NicOpRxQueue: {
        assert.equal(request.queue, 1n);
        receiveDeadline ??= link.now + Number(request.waitMs ?? 0n);
        const frames = [];
        let room = Number(request.limit);
        while (side.rx[0]?.at <= link.now && side.rx[0].frame.length + 8 <= room) {
          const { frame } = side.rx.shift();
          room -= frame.length + 8;
          frames.push(frame);
        }
        assert.ok(frames.length || !(side.rx[0]?.at <= link.now), "NIC RX frame exceeds request capacity");
        if (!frames.length && link.now < receiveDeadline) {
          side.waitingUntil = receiveDeadline;
          return null;
        }
        receiveDeadline = null;
        return frames.length ? wire.encodeNicRxReply(wire.encodeNicBatch(frames)) : wire.encodeNicErrorReply(wire.NicWireStatus.Again);
      }
      default: throw new Error(`Unexpected ZNC2 operation ${request.op}`);
    }
  }

  function svc(envelope, address, core) {
    const header = readWords(envelope);
    const [, , , requestTag, code, object, input, inputCount, output, outputCount, deadline, reply] = header;
    assert.deepEqual(header.slice(0, 3), binding);
    assert.equal(object, 0n);
    assert.equal(requestTag, tag + 1n);
    const inputs = Service.zcp3ParseVectors(core.memory, input, inputCount, false, address);
    const outputs = Service.zcp3ParseVectors(core.memory, output, outputCount, true, address);
    Service.zcp3CheckSvcOverlap(address, reply, input, inputCount, output, outputCount, inputs, outputs);
    const data = Buffer.concat(inputs.map(({ address: ptr, length }) => core.memory.snapshotRam(ptr, Number(length))));
    let result = Buffer.alloc(0);
    const ticks = BigInt(Math.floor(link.now * 1000000));
    switch (code) {
      case codes.clock:
        result = words(ticks, 0);
        break;
      case codes.map: {
        const [handle, offset, length, rights, flags] = readWords(data);
        assert.deepEqual([handle, offset, rights, flags], [0n, 0n, 3n, 1n]);
        assert.ok(!allocated && length <= BigInt(storage.length));
        allocated = true;
        result = words(storageBase);
        break;
      }
      case codes.device:
        assert.deepEqual(readWords(data), [6n, 3n]);
        assert.equal(channelOpen, false);
        channelOpen = true;
        result = words(fd);
        break;
      case codes.close:
        assert.deepEqual(readWords(data), [fd]);
        channelOpen = false;
        break;
      case codes.write: {
        const [handle, length] = readWords(data.subarray(0, 16));
        assert.ok(channelOpen && handle === fd && response.length === 0);
        assert.equal(data.length, 16 + Number(length));
        const packet = nic(data.subarray(16));
        if (packet === null) return null;
        response = Buffer.from(packet);
        result = words(length);
        break;
      }
      case codes.watch:
        assert.deepEqual(readWords(data), [fd, 5n]);
        assert.ok(channelOpen && response.length && deadline >= ticks);
        result = words(1);
        break;
      case codes.read: {
        const [handle, count] = readWords(data);
        assert.ok(channelOpen && handle === fd && response.length);
        const read = response.subarray(0, Number(count));
        response = response.subarray(read.length);
        result = Buffer.concat([words(read.length), read]);
        break;
      }
      case codes.exit:
        side.status = Number(data.readBigInt64LE());
        break;
      default: throw new Error(`Unexpected ZKABI2 operation ${code}`);
    }
    tag = requestTag;
    side.requests++;
    side.waitingUntil = null;
    const installation = { memory: core.memory };
    assert.equal(Service.zcp3WriteOutputBytes(installation, outputs, result), result.length);
    Service.zcp3WriteCq(installation, header, reply, 0, BigInt(result.length), 0n);
    return 0n;
  }

  const mapping = (start, memory) => ({ start, memory, readable: true, writable: true, executable: false });
  const image = compileStreamFixture(guestSource(role, size, windowBytes), { flags: ["--heap-bytes", "16777216"] });
  side.imageSha256 = sha256(image);
  side.core = new ZbinRuntime({ platform: { svc }, extraMappings: [entry.mapping,
    mapping(storageBase, storage), mapping(statsAddress, stats), mapping(payloadAddress, payload)]
  }).loadExecutable(image, { registers: [0n, entry.entry], sourceFile: `${role}.zbin` }).core;
  return side;
}

export async function runShapedLinkTransfer(options = {}) {
  const { payloadBytes, rttMs, linkMbit, windowBytes, lossPercent } = { ...SHAPED_LINK_DEFAULTS, ...options };
  if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 1 || payloadBytes > 64 * MIB) throw new Error("payloadBytes must be 1..64 MiB");
  if (!Number.isSafeInteger(windowBytes) || windowBytes < 1 || windowBytes > SHAPED_LINK_DEFAULTS.windowBytes) throw new Error("invalid TCP window");
  const model = createVirtualLinkState({ rttMs, linkMbit, loss: lossPercent / 100 });
  const runtime = await loadRuntime();
  const sides = {};
  const events = [];
  let rng = 0x982ab613;
  const link = { now: 1000, send(from, frame) {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    const drop = rng / 0x100000000 < model.loss;
    const sent = planVirtualTransmission(model, from, frame.length, link.now, { drop });
    const tcp = tcpFrameInfo(frame);
    if (tcp !== null) events.push({ from, tcp, queuedAt: link.now, sentAt: sent.startAt, at: sent.deliveryAt, dropped: drop });
    if (!drop) sides[from === "client" ? "server" : "client"].rx.push({ at: sent.deliveryAt, frame });
  } };
  const client = sides.client = guest(runtime, "client", payloadBytes, windowBytes, link);
  const server = sides.server = guest(runtime, "server", payloadBytes, windowBytes, link);
  const expectedPayloadSha256 = sha256(client.payload);
  const hostStart = performance.now();
  let slices = 0;
  while (client.status === null || server.status === null) {
    let runnable = false;
    let next = Infinity;
    for (const side of [client, server]) {
      if (side.status !== null) continue;
      const wake = Math.min(side.waitingUntil ?? link.now, side.rx[0]?.at ?? Infinity);
      if (wake > link.now) {
        next = Math.min(next, wake);
        continue;
      }
      runnable = true;
      const stop = side.core.runSlice(100000);
      side.steps += stop.steps;
      if (stop.kind === "fault" || (stop.kind === "halt" && side.status === null)) {
        throw new Error(`${side.role}: ${stop.fault?.message ?? stop.kind} at ${link.now} ms`);
      }
    }
    if (!runnable) {
      if (!Number.isFinite(next)) throw new Error("virtual guest link cannot make progress");
      link.now = next;
    }
    if (++slices > 100000 || link.now > 121000) throw new Error("virtual guest link exceeded execution budget");
  }
  const receivedPayloadSha256 = sha256(server.payload);
  const correctnessOk = client.status === 0 && server.status === 0 && expectedPayloadSha256 === receivedPayloadSha256;
  const clientData = events.filter(({ from, tcp }) => from === "client" && tcp.payloadLength > 0);
  const first = clientData[0]?.sentAt;
  const last = clientData.filter(({ dropped }) => !dropped).at(-1)?.at;
  const dataPhaseMs = !correctnessOk || first === undefined || last === undefined ? null : last - first;
  const effectiveMbit = dataPhaseMs > 0 ? (payloadBytes * 8) / (dataPhaseMs * 1000) : null;
  // Compare guest submission time against the ACK's arrival at the guest.
  const flight = computeFirstFlightStopAndWait(events.filter(({ dropped }) => !dropped)
    .map(event => ({ ...event, sentAt: event.from === "client" ? event.queuedAt : event.at })));
  const clientStats = readWords(client.stats.subarray(0, 24 * 8)).map(Number);
  const serverStats = readWords(server.stats.subarray(0, 24 * 8)).map(Number);
  const bdpBytes = Math.ceil(rttMs * linkMbit * 125);
  const windowSufficient = correctnessOk && Math.min(clientStats[tcpLocalWindowWord], serverStats[tcpLocalWindowWord]) >= bdpBytes;
  return {
    schema: "zeros.nic-shaped-link/2", basis: "deterministic-virtual-time", fixedEnvironmentEligible: false,
    status: correctnessOk && dataPhaseMs > 0 ? "ok" : "failed", correctnessOk,
    payloadBytes, payloadChunkBytes, rttMs, linkMbit, lossPercent,
    windowBytesConfigured: windowBytes, bdpBytes, windowSufficient,
    effectiveMbit, dataPhaseMs, hostExecutionMs: performance.now() - hostStart,
    meetsDiagnosticThreshold: correctnessOk && payloadBytes === SHAPED_LINK_DEFAULTS.fullWorkloadBytes
      && rttMs === SHAPED_LINK_DEFAULTS.rttMs && linkMbit === SHAPED_LINK_DEFAULTS.linkMbit && lossPercent === 0
      && effectiveMbit >= SHAPED_LINK_DEFAULTS.minEffectiveMbit && flight.stopAndWait === false && windowSufficient,
    expectedPayloadSha256, receivedPayloadSha256, ...flight,
    clientStats, serverStats, droppedFrames: model.droppedFrames, retransmits: clientStats[tcpRetransmitsWord],
    guests: [client, server].map(({ role, status, steps, requests, imageSha256 }) => ({ role, status, steps, requests, imageSha256 })),
    ...(options.debug ? { events } : {}),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    bytes: { type: "string" }, "rtt-ms": { type: "string" }, "link-mbit": { type: "string" },
    "loss-percent": { type: "string" }, "window-bytes": { type: "string" },
    "wire-only": { type: "boolean" }, "frame-bytes": { type: "string" }, "nic-bin": { type: "string" },
    debug: { type: "boolean" },
  } });
  const fields = { bytes: "payloadBytes", "rtt-ms": "rttMs", "link-mbit": "linkMbit", "loss-percent": "lossPercent",
    "window-bytes": "windowBytes", "frame-bytes": "frameBytes" };
  const options = Object.fromEntries(Object.entries(fields).filter(([flag]) => values[flag] !== undefined)
    .map(([flag, field]) => [field, Number(values[flag])]));
  if (values["nic-bin"] !== undefined) options.nicBin = values["nic-bin"];
  options.debug = values.debug;
  const result = await (values["wire-only"] ? runShapedWireThroughput : runShapedLinkTransfer)(options);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.status !== "ok") process.exitCode = 1;
}
