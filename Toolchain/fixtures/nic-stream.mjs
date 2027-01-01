import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { processEntry } from "../obr-language-test-process.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Runtime } from "./Cpu/Native/ZbinRuntime";
      export { ZerOS as Wire } from "./Nic/Structure/NicWire";`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware"),
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
});
const bundled = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { ZbinRuntime } = bundled.Runtime.Hardware.Cpu;
const wire = bundled.Wire.Hardware.Nic;

export const checkpointBase = 1000;
export const Syn = 2;
export const Fin = 1;
export const Rst = 4;
export const Ack = 16;
const guestPortConfig = Buffer.from("wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\n");
const guestMac = Buffer.from("020000000001", "hex");
const peerMac = Buffer.from("200000000001", "hex");
const guestIp = Buffer.from([10, 0, 0, 2]);
const peerIp = Buffer.from([10, 0, 0, 1]);

export function compileStreamFixture(source, { network = true, sources = [], flags = [] } = {}) {
  const scratch = mkdtempSync(path.join(process.env.NIC_STREAM_TMP ?? tmpdir(), "nic-stream-"));
  try {
    const input = path.join(scratch, "main.obr");
    const output = path.join(scratch, "stream.zbin");
    writeFileSync(input, source);
    const suffix = process.platform === "win32" ? ".exe" : "";
    const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
    const implementation = network ? ["stream", "tcp", "net", "niclib", "nicchannel"].map(name =>
      `Driver/Nic/${name}.obr`) : [];
    const headers = path.join(scratch, "nic-headers");
    mkdirSync(headers);
    for (const name of readdirSync(path.join(repo, "Driver/Nic")).filter(name => name.endsWith(".mr"))) {
      copyFileSync(path.join(repo, "Driver/Nic", name), path.join(headers, name));
    }
    const staged = [...implementation, ...sources].map(name => {
      if (!name.startsWith("Driver/Nic/")) return path.join(repo, name);
      const local = path.join(headers, path.basename(name));
      copyFileSync(path.join(repo, name), local);
      return local;
    });
    const includes = ["Compiler/ObrCompiler/lib", "ZerOS-PRO/Hardware/Memory",
      "ZerOS-PRO/Hardware/Motherboard", "ZerOS-PRO/Kernel/Drv", "ZerOS-PRO/Kernel/Mm"];
    const result = spawnSync(compiler, [input, ...staged,
       "-zbin", ...flags,
       "-I", headers, ...includes.flatMap(dir => ["-I", path.resolve(repo, dir)]), "-o", output],
    { cwd: scratch, encoding: "utf8", timeout: 300000, windowsHide: true });
    assert.equal(result.status, 0, `${compiler}: ${result.error ?? ""}
${result.stdout ?? ""}${result.stderr ?? ""}`);
    return readFileSync(output);
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

function checksum(...parts) {
  let sum = 0;
  for (const bytes of parts) {
    for (let i = 0; i < bytes.length; i += 2) {
      sum += (bytes[i] << 8) | (bytes[i + 1] ?? 0);
    }
  }
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  return ~sum & 0xffff;
}

export function udpFragments(payload, srcPort, dstPort) {
  const datagram = Buffer.alloc(payload.length + 8);
  datagram.writeUInt16BE(srcPort, 0);
  datagram.writeUInt16BE(dstPort, 2);
  datagram.writeUInt16BE(datagram.length, 4);
  payload.copy(datagram, 8);
  const pseudo = Buffer.concat([peerIp, guestIp, Buffer.from([0, 17, datagram.length >> 8, datagram.length & 255])]);
  datagram.writeUInt16BE(checksum(pseudo, datagram) || 65535, 6);
  const frames = [];
  for (let offset = 0; offset < datagram.length; offset += 1480) {
    const piece = datagram.subarray(offset, offset + 1480);
    const frame = Buffer.alloc(34 + piece.length);
    guestMac.copy(frame, 0);
    peerMac.copy(frame, 6);
    frame.writeUInt16BE(0x0800, 12);
    const ip = frame.subarray(14, 34);
    ip[0] = 0x45;
    ip.writeUInt16BE(ip.length + piece.length, 2);
    ip.writeUInt16BE(72, 4);
    ip.writeUInt16BE((offset + piece.length < datagram.length ? 0x2000 : 0) + offset / 8, 6);
    ip[8] = 64;
    ip[9] = 17;
    peerIp.copy(ip, 12);
    guestIp.copy(ip, 16);
    ip.writeUInt16BE(checksum(ip), 10);
    piece.copy(frame, 34);
    frames.push(frame);
  }
  return frames;
}

function pseudoHeader(ip, segmentLength) {
  return Buffer.concat([ip.subarray(12, 20), Buffer.from([0, 6, segmentLength >>> 8, segmentLength & 255])]);
}

function encode({ src, dst, seq, ack, flags, window, data }) {
  const frame = Buffer.alloc(54 + data.length);
  guestMac.copy(frame, 0);
  peerMac.copy(frame, 6);
  frame.writeUInt16BE(0x0800, 12);
  const ip = frame.subarray(14, 34);
  ip[0] = 0x45;
  ip.writeUInt16BE(40 + data.length, 2);
  ip[8] = 64;
  ip[9] = 6;
  peerIp.copy(ip, 12);
  guestIp.copy(ip, 16);
  ip.writeUInt16BE(checksum(ip), 10);
  const tcp = frame.subarray(34);
  tcp.writeUInt16BE(src, 0);
  tcp.writeUInt16BE(dst, 2);
  tcp.writeUInt32BE(seq, 4);
  tcp.writeUInt32BE(ack, 8);
  tcp[12] = 0x50;
  tcp[13] = flags;
  tcp.writeUInt16BE(window, 14);
  data.copy(tcp, 20);
  tcp.writeUInt16BE(checksum(pseudoHeader(ip, tcp.length), tcp) || 0xffff, 16);
  return frame;
}

function decode(frame) {
  assert.equal(frame.readUInt16BE(12), 0x0800, "guest EtherType");
  assert.deepEqual(frame.subarray(0, 6), peerMac, "guest destination MAC");
  assert.deepEqual(frame.subarray(6, 12), guestMac, "guest source MAC");
  const ip = frame.subarray(14, 34);
  assert.equal(ip[0], 0x45);
  assert.equal(ip[9], 6);
  assert.deepEqual(ip.subarray(12, 16), guestIp);
  assert.deepEqual(ip.subarray(16, 20), peerIp);
  assert.equal(checksum(ip), 0, "guest IPv4 checksum");
  const tcp = frame.subarray(34, 14 + ip.readUInt16BE(2));
  assert.equal(checksum(pseudoHeader(ip, tcp.length), tcp), 0, "guest TCP checksum");
  return {
    src: tcp.readUInt16BE(0), dst: tcp.readUInt16BE(2),
    seq: tcp.readUInt32BE(4), ack: tcp.readUInt32BE(8), flags: tcp[13],
    data: tcp.subarray((tcp[12] >>> 4) * 4),
  };
}

function words(...values) {
  const bytes = Buffer.alloc(8 * values.length);
  values.forEach((value, index) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), 8 * index));
  return bytes;
}

function readWords(bytes) {
  const buffer = Buffer.from(bytes);
  assert.equal(buffer.length % 8, 0);
  return Array.from({ length: buffer.length / 8 }, (_, index) => buffer.readBigUInt64LE(8 * index));
}

export function runStream(image, scenario, onCheckpoint, { http = false, arpDelayMs = 0 } = {}) {
  assert.equal(image.toString("ascii", 0, 4), "ZBIN");
  const binding = [19n, 41n, 7n];
  const entry = processEntry([], binding);
  const device = 0x140000001n;
  const inbox = [];
  const frames = [];
  const waits = [];
  const services = [];
  const tcpStorage = 0x16000000n;
  const tcpBytes = 4 * (524288 + 65536 + 65536);
  const storageBytes = http ? 12 * 1024 * 1024 : tcpBytes;
  const allocations = new Map();
  let nextAllocation = tcpStorage;
  let now = 1000;
  let onSegment = () => assert.fail("unexpected guest transmission");
  let onDatagram;
  let cancelWatch = false;
  let configOpen = false;
  let absentConfig = false;
  let channelOpen = false;
  let response = Buffer.alloc(0);
  let status;
  let lastTag = 0n;
  const queueFrame = (frame, delayMs = 0) => {
    inbox.push({ frame, at: now + delayMs });
    inbox.sort((a, b) => a.at - b.at);
  };
  const link = {
    transmit: (frame, delayMs) => queueFrame(encode(frame), delayMs),
    transmitRaw: (frame, delayMs) => queueFrame(frame, delayMs),
    clock: () => now,
    observe: callback => { onSegment = callback; },
    observeDatagram: callback => { onDatagram = callback; },
    cancelNextWatch: () => { cancelWatch = true; },
    omitConfig: () => { absentConfig = true; },
    frames,
  };

  function transact(input) {
    if (input.readBigUInt64LE(0) === 256n) {
      assert.deepEqual(readWords(input.subarray(8, 24)), [1n, 1n]);
      assert.equal(input.subarray(24).toString(), "virtual");
      return words(0, 2, 1, 1, 1500, 0x020000000001n, 0);
    }
    const request = wire.decodeNicRequest(Uint8Array.from(input));
    switch (request.op) {
      case wire.NicOpLink:
        return wire.encodeNicLinkReply({ up: true, mtu: 1500, mac: 0x020000000001n, internal: false });
      case wire.NicOpTxQueue: {
        assert.equal(request.queue, 1n);
        const packets = wire.decodeNicBatch(request.batch);
        for (const bytes of packets) {
          const frame = Buffer.from(bytes);
          if (http && frame.readUInt16BE(12) === 0x0806) {
            assert.equal(frame.readUInt16BE(20), 1, "ARP request");
            assert.deepEqual(frame.subarray(38, 42), peerIp);
            const reply = Buffer.from(frame);
            guestMac.copy(reply, 0);
            peerMac.copy(reply, 6);
            reply.writeUInt16BE(2, 20);
            peerMac.copy(reply, 22);
            peerIp.copy(reply, 28);
            guestMac.copy(reply, 32);
            guestIp.copy(reply, 38);
            queueFrame(reply, arpDelayMs);
            continue;
          }
          if (onDatagram && frame.readUInt16BE(12) === 0x0800 && frame[23] === 17) {
            onDatagram(frame);
            continue;
          }
          const packet = decode(frame);
          frames.push(packet);
          onSegment(packet);
        }
        return wire.encodeNicTxReply(BigInt(packets.length));
      }
      case wire.NicOpRxQueue: {
        assert.equal(request.queue, 1n);
        const limit = Number(request.limit);
        const wait = Number(request.waitMs ?? 0n);
        if (!inbox.length || inbox[0].at > now) {
          const elapsed = Math.min(wait, (inbox[0]?.at ?? Infinity) - now);
          waits.push(elapsed);
          now += elapsed;
        }
        const packets = [];
        let bytes = 0;
        while (inbox.length && inbox[0].at <= now && bytes + 8 + inbox[0].frame.length <= limit) {
          const { frame } = inbox.shift();
          packets.push(frame);
          bytes += frame.length + 8;
        }
        if (packets.length) return wire.encodeNicRxReply(wire.encodeNicBatch(packets));
        assert.ok(!inbox.length || inbox[0].at > now, "frame fits the requested ZNC2 batch budget");
        return wire.encodeNicErrorReply(wire.NicWireStatus.Again);
      }
      default:
        assert.fail(`unexpected ZNC2 operation ${request.op}`);
    }
  }

  function svc(envelope, address, core) {
    const [endpoint, generation, queue, tag, code, object, iv, inputs, ov, outputs, deadline, reply] = readWords(envelope);
    assert.deepEqual([endpoint, generation, queue], binding);
    assert.deepEqual([object, address % 8n], [0n, 0n]);
    if (code !== 28n) assert.equal(deadline, 0n);
    assert.equal(tag, ++lastTag);
    const load = (at, bytes) => Buffer.from(core.memory.snapshotRam(at, Number(bytes)));
    const vectors = (at, count) => Array.from({ length: Number(count) }, (_, i) =>
      readWords(load(at + BigInt(16 * i), 16n)));
    const input = Buffer.concat(vectors(iv, inputs).map(([at, bytes]) => load(at, bytes)));
    const args = input.length >= 16 ? readWords(input.subarray(0, 16)) : [];
    const op = Number(code);
    let completion = 0;
    let result = Buffer.alloc(0);
    if (op === 7 && args[0] === 0n) {
      assert.equal(args[1], 8n);
      result = words(8, scenario);
    } else if (op === 8 && args[0] === 1n) {
      assert.equal(args[1], 8n);
      onCheckpoint(Number(input.readBigUInt64LE(16)) - checkpointBase, link);
      result = words(8);
    } else if (op === 4) {
      assert.equal(input.length, 8);
      status = Number(input.readBigInt64LE());
    } else {
      services.push(op);
      switch (op) {
        case 5:
          assert.deepEqual(args, [1n, 17n]);
          assert.equal(input.subarray(16).toString(), "/etc/network.conf");
          assert.equal(configOpen, false);
          if (absentConfig) completion = 10;
          else { configOpen = true; result = words(3); }
          break;
        case 6:
          if (input.readBigUInt64LE() === device) {
            assert.equal(channelOpen, true);
            channelOpen = false;
            response = Buffer.alloc(0);
          } else {
            assert.equal(input.readBigUInt64LE(), 3n);
            assert.equal(configOpen, true);
            configOpen = false;
          }
          break;
        case 7: {
          const [fd, count] = args;
          if (fd === device) {
            assert.ok(channelOpen && count <= 4096n && response.length);
            const prefix = response.subarray(0, Number(count));
            response = response.subarray(prefix.length);
            result = Buffer.concat([words(prefix.length), prefix]);
          } else {
            assert.ok(configOpen && fd === 3n && count >= BigInt(guestPortConfig.length));
            result = Buffer.concat([words(guestPortConfig.length), guestPortConfig]);
          }
          break;
        }
        case 8:
          assert.ok(channelOpen && args[0] === device && response.length === 0);
          assert.equal(input.length, 16 + Number(args[1]));
          response = Buffer.from(transact(input.subarray(16)));
          result = words(args[1]);
          break;
        case 18: {
          const [handle, offset, bytes, rights, flags] = readWords(input);
          assert.deepEqual([handle, offset, rights, flags], [0n, 0n, 3n, 1n]);
          if (!http) assert.equal(bytes, BigInt(tcpBytes));
          const at = nextAllocation;
          nextAllocation += (bytes + 4095n) & ~4095n;
          assert.ok(nextAllocation <= tcpStorage + BigInt(storageBytes));
          allocations.set(at, bytes);
          result = words(at);
          break;
        }
        case 19: {
          const [at, size] = readWords(input);
          assert.ok(http);
          assert.equal(allocations.get(at), size);
          allocations.delete(at);
          break;
        }
        case 22:
          assert.deepEqual(args, [6n, 3n]);
          assert.equal(channelOpen, false);
          channelOpen = true;
          result = words(device);
          break;
        case 28:
          assert.deepEqual(args, [device, 5n]);
          assert.ok(channelOpen && response.length);
          assert.ok(deadline > BigInt(now) * 1_000_000n);
          if (cancelWatch) {
            cancelWatch = false;
            completion = 12;
          } else {
            result = words(1);
          }
          break;
        case 40: {
          assert.ok(http, "entropy is only expected in HTTP/TLS fixtures");
          assert.equal(input.length, 8);
          const count = input.readBigUInt64LE();
          assert.equal(count, 64n);
          // Deterministic test entropy for producing a ClientHello on the synthetic wire.
          result = Buffer.concat([words(count), Buffer.alloc(Number(count), 0x42)]);
          break;
        }
        case 41:
          assert.equal(input.length, 0);
          result = words(now * 1_000_000, 0);
          break;
        default:
          assert.fail(`unexpected ZKABI2 operation ${op}`);
      }
    }
    let offset = 0;
    for (const [at, capacity] of vectors(ov, outputs)) {
      const part = result.subarray(offset, offset + Number(capacity));
      if (part.length) core.memory.writeRange(at, BigInt(part.length), part);
      offset += part.length;
    }
    assert.equal(offset, result.length, "SQ output vector fits result");
    core.memory.writeRange(reply, 64n, words(...binding, tag, completion, result.length, 0, now));
    return BigInt(completion);
  }

  const runtime = new ZbinRuntime({ platform: { svc }, extraMappings: [entry.mapping, {
    start: tcpStorage, memory: Buffer.alloc(storageBytes), readable: true, writable: true, executable: false,
  }] });
  const { core } = runtime.loadExecutable(image, { registers: [0n, entry.entry], sourceFile: "nic-stream.zbin" });
  for (let i = 0; i < 64; i++) {
    const result = core.runSlice(1_000_000);
    if (result.kind === "yield" || result.kind === "limit") continue;
    assert.equal(result.kind, "halt", result.fault?.message ?? `unexpected CPU state ${result.kind}`);
    assert.equal(configOpen, false, "fixture config closed");
    assert.equal(response.length, 0, "fully drain the ZNC2 reply");
    return { status: status ?? Number(BigInt.asIntN(64, core.getRegister(0))), frames, waits, services, pending: inbox.length, channelOpen };
  }
  assert.fail("ZCP3 stream did not halt within its instruction budget");
}

export function runSupervisorFixture(image, platformCall, extraMappings = []) {
  assert.equal(image.toString("ascii", 0, 4), "ZBIN");
  const runtime = new ZbinRuntime({ platform: {
    platformCall,
    svc() { assert.fail("supervisor NIC operations must not enter the Wire hook"); },
  }, extraMappings });
  const { core } = runtime.loadExecutable(image, { supervisor: true, sourceFile: "nic-supervisor.zbin" });
  for (let i = 0; i < 128; i++) {
    const result = core.runSlice(1_000_000);
    if (result.kind === "yield" || result.kind === "limit") continue;
    assert.equal(result.kind, "halt", result.fault?.message ?? `unexpected CPU state ${result.kind}`);
    return Number(BigInt.asIntN(64, core.getRegister(0)));
  }
  assert.fail("ZCP3 fixture did not halt within its instruction budget");
}

export function runProcessFixture(image, dispatch, mappings) {
  const binding = [23n, 1n, 1n];
  const entry = processEntry([], binding);
  const platform = {
    svc(envelope, _address, core) {
      const [endpoint, generation, queue, tag, op, object, iv, inputs, ov, outputs, deadline, reply] = readWords(envelope);
      assert.deepEqual([endpoint, generation, queue, object], [...binding, 0n]);
      const load = (at, size) => Buffer.from(core.memory.snapshotRam(at, Number(size)));
      const vectors = (at, count) => Array.from({ length: Number(count) }, (_, i) =>
        readWords(load(at + BigInt(16 * i), 16n)));
      const input = Buffer.concat(vectors(iv, inputs).map(([at, size]) => load(at, size)));
      const response = dispatch(Number(op), input, words, deadline);
      const data = typeof response === "number" ? Buffer.alloc(0) : response;
      const status = typeof response === "number" ? response : 0;
      let offset = 0;
      for (const [at, capacity] of vectors(ov, outputs)) {
        const part = data.subarray(offset, offset + Number(capacity));
        if (part.length) core.memory.writeRange(at, BigInt(part.length), part);
        offset += part.length;
      }
      assert.equal(offset, data.length);
      core.memory.writeRange(reply, 64n, words(...binding, tag, status, data.length, 0, 0));
      return BigInt(status);
    },
  };
  const runtime = new ZbinRuntime({ platform, extraMappings: [entry.mapping, ...mappings] });
  const { core } = runtime.loadExecutable(image, { registers: [0n, entry.entry], sourceFile: "nic-crypto.zbin" });
  // The guest verifies the full P-384 chain in software.
  for (let i = 0; i < 2048; i++) {
    const result = core.runSlice(1_000_000);
    if (result.kind === "limit" || result.kind === "yield") continue;
    assert.equal(result.kind, "halt", result.fault?.message ?? `unexpected CPU state ${result.kind}`);
    return Number(BigInt.asIntN(64, core.getRegister(0)));
  }
  assert.fail("ZCP3 process did not halt within its instruction budget");
}
