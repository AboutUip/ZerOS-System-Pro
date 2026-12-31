/**
 * TLS 1.3 client certificate verification (tls::handshakeEx) E2E test.
 *
 * Uses a local Node TLS 1.3 server and the deterministic virtual Ethernet
 * harness from netlib-e2e, compiling the real tls.obr + x509.obr sources.
 * Covers verified RSA/ECDSA chains, hostname/wildcard/SAN/IP, validity,
 * untrusted roots, tampered certificate signatures, missing CA bundle,
 * default CA path and verify=0 legacy behavior.
 */
import assert from "node:assert/strict";
import { guestRandom } from "./fixtures/netlib-random.mjs";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Duplex } from "node:stream";
import net from "node:net";
import tls from "node:tls";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const obrc = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const nicDir = path.join(repo, "Driver/Nic");
const fixtureDir = path.join(here, "tls-verify-fixtures");
const includeDirs = [
  nicDir,
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
];

const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Native } from "./Native/NativeRun";
      export { ZerOS as State } from "./Structure/NativeState";`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "tls-verify-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const nativeModule = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const stepNative = nativeModule.Native.Hardware.Cpu.stepNative;
const nativeFaultDetail = nativeModule.Native.Hardware.Cpu.nativeFaultDetail;
const freshNativeState = nativeModule.State.Hardware.Cpu.freshNativeState;

mkdirSync(path.join(repo, ".tmp-cx"), { recursive: true });
const scratch = mkdtempSync(path.join(repo, ".tmp-cx", "tls-verify-"));

const bufferBytes = 20_000_000;
const homeBit = 16777216n;
const entryBit = 96n;
const probeAt = 40000000n;
const text1Off = 8192n;
const text2Off = 24576n;
const recvOff = 131072n;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;

const clientMac = 2199023255553n;
const peerMac = 35184372088833n;
const clientIp = 167772162;
const peerIp = 167772161;
const fixedNowMs = Date.UTC(2030, 0, 1);

function fail(message) {
  throw new Error(message);
}
function expect(condition, message) {
  if (!condition) fail(message);
}
function signed(value) {
  const bits = BigInt(value) & wordMask;
  return bits >= signBit ? bits - (wordMask + 1n) : bits;
}
function readI64(memory, bit) {
  const at = Number(bit / 8n);
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value |= BigInt(memory[at + index] ?? 0) << BigInt(index * 8);
  }
  return signed(value);
}
function writeI64(memory, bit, value) {
  const at = Number(bit / 8n);
  let bits = signed(value) & wordMask;
  for (let index = 0; index < 8; index += 1) {
    memory[at + index] = Number(bits & 255n);
    bits >>= 8n;
  }
}
function readBytes(memory, bit, length) {
  const at = Number(bit / 8n);
  return Uint8Array.from(memory.subarray(at, at + Number(length)));
}
function writeBytes(memory, bit, bytes) {
  memory.set(bytes, Number(bit / 8n));
}
function probeSlot(index) {
  return homeBit + probeAt + BigInt(index) * 64n;
}
function textBit(which) {
  return homeBit + probeAt + (which === 1 ? text1Off : text2Off);
}
function recvBit() {
  return homeBit + probeAt + recvOff;
}
function makePort(memory) {
  return {
    limitBit: BigInt(memory.length) * 8n,
    load(bit) {
      return memory[Number(bit / 8n)] ?? 0;
    },
    store(bit, value) {
      const index = Number(bit / 8n);
      if (index < 0 || index >= memory.length) fail(`write out of range ${bit.toString()}`);
      memory[index] = value & 255;
    },
    loadNumber(bit) {
      return memory[bit >> 3] ?? 0;
    },
    storeNumber(bit, value) {
      const index = Number(bit >> 3);
      if (index < 0 || index >= memory.length) fail(`write out of range ${bit}`);
      memory[index] = value & 255;
    },
  };
}
function loadImage(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 16 || bytes[0] !== 0x5a || bytes[1] !== 0x4e || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    fail(`${file} is not a native ZNB1 image`);
  }
  if (bytes.length > bufferBytes) fail(`${file} too large`);
  const memory = new Uint8Array(bufferBytes);
  memory.set(bytes, 0);
  return memory;
}

const probeSource = `import net;
import nic;
import tcp;
import tls;
import x509;
import memory;
import obr.proc.proc;

const long ProbeAt = 40000000L;
const long Text1 = ProbeAt + 8192L;
const long Text2 = ProbeAt + 24576L;
const long RecvAt = ProbeAt + 131072L;

deRfun put(long index, long value): void {
  memory::store64(value, obr::proc::home() + ProbeAt + index * 64L);
}

deRfun textAt(long base, long count): string {
  string out = "";
  long index = 0L;
  while (index < count) {
    long value = memory::loadOctet(base + index * 8L) & 255L;
    out = out + (char)value;
    index = index + 1L;
  }
  return out;
}

deRfun main(): long {
  long home = obr::proc::home();
  long connectTimeout = memory::load64(home + ProbeAt + 1L * 64L);
  long verify = memory::load64(home + ProbeAt + 2L * 64L);
  long hostLen = memory::load64(home + ProbeAt + 3L * 64L);
  long caLen = memory::load64(home + ProbeAt + 4L * 64L);
  long ioTimeout = memory::load64(home + ProbeAt + 5L * 64L);
  string host = textAt(home + Text1, hostLen);
  string caPath = textAt(home + Text2, caLen);
  NetConfig cfg;
  cfg.ok = 1L;
  cfg.mac = 2199023255553L;
  cfg.ip = 167772162L;
  cfg.prefix = 24L;
  cfg.gateway = 167772161L;
  cfg.wire = net::WireVirtual;
  cfg.host = 0L;
  cfg.port = 0L;
  cfg.wireText = "";
  cfg.dhcp = 0L;
  cfg.dns = 167772211L;
  put(10L, nic::configure(2L, 0L, 0L));
  long conn = tcp::connect(home, cfg, 167772161L, 443L, connectTimeout);
  put(11L, conn);
  if (conn >= 0L) {
    long status = tls::handshakeEx(home, conn, host, ioTimeout, verify, caPath);
    put(12L, status);
    if (status == 0L) {
      long data = home + ProbeAt + 65536L;
      memory::storeOctet(112L, data);
      memory::storeOctet(105L, data + 8L);
      memory::storeOctet(110L, data + 16L);
      memory::storeOctet(103L, data + 24L);
      long sent = tls::sendTimeout(home, conn, data, 4L, ioTimeout);
      put(13L, sent);
      if (sent == 0L) {
        long got = tls::recv(home, conn, home + RecvAt, 64L, ioTimeout);
        put(14L, got);
      }
    }
    tcp::closeTimeout(home, conn, 0L);
  }
  return 0L;
}
`;

function compileProbe() {
  if (process.env.TLS_VERIFY_PROBE_BIN) return process.env.TLS_VERIFY_PROBE_BIN;
  const file = path.join(scratch, "tls-verify-probe.obr");
  writeFileSync(file, probeSource, "utf8");
  const output = path.join(scratch, "tls-verify-probe");
  const sources = [
    file,
    path.join(nicDir, "net.obr"),
    path.join(nicDir, "niclocal.obr"),
    path.join(nicDir, "tcp.obr"),
    path.join(nicDir, "tls.obr"),
    path.join(nicDir, "x509.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/proc.obr"),
  ];
  const args = [...sources, "--legacy", ...includeDirs.flatMap((dir) => ["-I", dir]), "-o", output];
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) {
    fail(`tls-verify probe compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return output;
}

/* ---------------- virtual Ethernet / TCP peer ---------------- */

function put8(bytes, offset, value) { bytes[offset] = value & 255; }
function put16(bytes, offset, value) {
  bytes[offset] = (value >>> 8) & 255;
  bytes[offset + 1] = value & 255;
}
function put32(bytes, offset, value) {
  bytes[offset] = (value >>> 24) & 255;
  bytes[offset + 1] = (value >>> 16) & 255;
  bytes[offset + 2] = (value >>> 8) & 255;
  bytes[offset + 3] = value & 255;
}
function putMac(bytes, offset, mac) {
  for (let index = 0; index < 6; index += 1) {
    bytes[offset + index] = Number((mac >> BigInt(40 - index * 8)) & 255n);
  }
}
function get16(bytes, offset) { return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0); }
function get32(bytes, offset) {
  return (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16)
    | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0;
}
function fold16(sum) {
  let value = sum;
  while (value > 0xffff) value = (value & 0xffff) + (value >>> 16);
  return value;
}
function sumWords(bytes, offset, length, acc = 0) {
  let sum = acc;
  let index = 0;
  while (index + 1 < length) {
    sum += get16(bytes, offset + index);
    index += 2;
  }
  if (index < length) sum += (bytes[offset + index] ?? 0) << 8;
  return sum;
}
function getMacBytes(frame, offset) {
  let value = 0n;
  for (let index = 0; index < 6; index += 1) {
    value = (value << 8n) | BigInt(frame[offset + index] ?? 0);
  }
  return value;
}
function buildArpReply(dstMac, dstIp, senderIp) {
  const frame = new Uint8Array(60);
  putMac(frame, 0, dstMac);
  putMac(frame, 6, peerMac);
  put16(frame, 12, 0x0806);
  put16(frame, 14, 1);
  put16(frame, 16, 0x0800);
  put8(frame, 18, 6);
  put8(frame, 19, 4);
  put16(frame, 20, 2);
  putMac(frame, 22, peerMac);
  put32(frame, 28, senderIp);
  putMac(frame, 32, dstMac);
  put32(frame, 38, dstIp);
  return frame;
}
function buildTcpFrame(fields) {
  const option = (fields.flags & 2) !== 0 && fields.mss !== undefined ? 4 : 0;
  const payload = fields.payload ?? new Uint8Array(0);
  const tcpLength = 20 + option + payload.length;
  const ipTotal = 20 + tcpLength;
  const frame = new Uint8Array(Math.max(60, 14 + ipTotal));
  putMac(frame, 0, fields.dstMac);
  putMac(frame, 6, fields.srcMac);
  put16(frame, 12, 0x0800);
  put8(frame, 14, 69);
  put8(frame, 15, 0);
  put16(frame, 16, ipTotal);
  put16(frame, 18, (fields.ident ?? 1) & 0xffff);
  put16(frame, 20, 0x4000);
  put8(frame, 22, 64);
  put8(frame, 23, 6);
  put32(frame, 26, fields.srcIp);
  put32(frame, 30, fields.dstIp);
  put16(frame, 24, 0);
  put16(frame, 24, (~fold16(sumWords(frame, 14, 20, 0))) & 0xffff);
  put16(frame, 34, fields.srcPort);
  put16(frame, 36, fields.dstPort);
  put32(frame, 38, fields.seq >>> 0);
  put32(frame, 42, fields.ack >>> 0);
  put8(frame, 46, (5 + option / 4) * 16);
  put8(frame, 47, fields.flags);
  put16(frame, 48, fields.window ?? 16384);
  put16(frame, 50, 0);
  put16(frame, 52, 0);
  if (option === 4) {
    put8(frame, 54, 2);
    put8(frame, 55, 4);
    put16(frame, 56, fields.mss);
  }
  frame.set(payload, 54 + option);
  let sum = 0;
  sum = fold16(sum + ((fields.srcIp >>> 16) & 0xffff));
  sum = fold16(sum + (fields.srcIp & 0xffff));
  sum = fold16(sum + ((fields.dstIp >>> 16) & 0xffff));
  sum = fold16(sum + (fields.dstIp & 0xffff));
  sum = fold16(sum + 6 + tcpLength);
  sum = fold16(sumWords(frame, 34, tcpLength, sum));
  let checksum = (~sum) & 0xffff;
  if (checksum === 0) checksum = 0xffff;
  put16(frame, 50, checksum);
  return frame;
}

class PeerTcp {
  constructor(net, guest) {
    this.net = net;
    this.guest = guest;
    this.connections = new Map();
    this.nextId = 1;
    this.echoed = Buffer.alloc(0);
  }
  sendFrame(conn, fields) {
    const frame = buildTcpFrame({
      dstMac: clientMac,
      srcMac: peerMac,
      srcIp: peerIp,
      dstIp: conn.clientIp ?? clientIp,
      srcPort: conn.peerPort,
      dstPort: conn.guestPort,
      seq: fields.seq,
      ack: fields.ack,
      flags: fields.flags,
      window: fields.window ?? 16384,
      mss: fields.mss,
      payload: fields.payload,
      ident: this.nextId++,
    });
    const at = this.net.now + this.net.oneWayMs;
    this.net.frames.push({ direction: "peer->guest", frame, at });
    scheduleToGuest(this.net, this.guest, frame, at);
  }
  sendData(conn, bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      const end = Math.min(bytes.length, offset + 1460);
      const chunk = bytes.subarray(offset, end);
      this.sendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x18, window: 16384, payload: chunk });
      conn.peerSeq = (conn.peerSeq + chunk.length) >>> 0;
      offset = end;
    }
  }
  sendFin(conn) {
    if (conn.peerFinSent) return;
    conn.peerFinSent = true;
    this.sendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x11, window: 16384 });
    conn.peerSeq = (conn.peerSeq + 1) >>> 0;
  }
  dropConn(conn) {
    this.connections.delete(conn.guestPort);
    if (conn.tlsSocket !== null) {
      try { conn.tlsSocket.destroy(); } catch { /* ignore */ }
    }
  }
  startTls(conn) {
    const peer = this;
    const bridge = new Duplex({
      read() {},
      write(chunk, encoding, callback) {
        peer.sendData(conn, Uint8Array.from(chunk));
        callback();
      },
      final(callback) {
        peer.sendFin(conn);
        callback();
      },
    });
    bridge.on("error", () => {});
    conn.bridge = bridge;
    const options = {
      isServer: true,
      key: this.net.tlsKey,
      cert: this.net.tlsCert,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ciphers: "TLS_AES_128_GCM_SHA256",
    };
    if (this.net.sigalgs !== undefined) options.sigalgs = this.net.sigalgs;
    const socket = new tls.TLSSocket(bridge, options);
    conn.tlsSocket = socket;
    socket.on("data", (chunk) => peer.onPayload(conn, chunk));
    socket.on("error", () => {});
  }
  deliver(conn, payload) {
    if (conn.bridge !== null) {
      conn.bridge.push(Buffer.from(payload));
    } else {
      this.onPayload(conn, payload);
    }
  }
  writeApp(conn, text) {
    const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text);
    if (conn.tlsSocket !== null && !conn.tlsSocket.destroyed) {
      conn.tlsSocket.write(bytes);
    } else {
      this.sendData(conn, bytes);
    }
  }
  onPayload(conn, chunk) {
    if (conn.echo) {
      const bytes = Buffer.from(chunk);
      this.echoed = Buffer.concat([this.echoed, bytes]);
      this.writeApp(conn, bytes);
    }
  }
  onGuestFrame(frame) {
    const flags = frame[47] ?? 0;
    const guestPort = get16(frame, 34);
    const peerPort = get16(frame, 36);
    const seq = get32(frame, 38);
    const ipTotal = get16(frame, 16);
    const headerLen = ((frame[46] ?? 0) >> 4) * 4;
    const payLen = ipTotal - 20 - headerLen;
    const payload = payLen > 0 ? Uint8Array.from(frame.subarray(34 + headerLen, 34 + headerLen + payLen)) : new Uint8Array(0);
    const isSyn = (flags & 0x02) !== 0 && (flags & 0x10) === 0 && (flags & 0x04) === 0;
    const isFin = (flags & 0x01) !== 0;
    const isRst = (flags & 0x04) !== 0;
    const key = `${guestPort}:${peerPort}`;
    let conn = this.connections.get(key);
    if (isSyn) {
      if (conn !== undefined) this.dropConn(conn);
      const id = this.nextId++;
      const peerSeq = (9000 + id * 100) >>> 0;
      conn = {
        id,
        key,
        guestPort,
        peerPort,
        clientIp: get32(frame, 26),
        guestSeq: (seq + 1) >>> 0,
        peerSeq,
        guestFin: false,
        peerFinSent: false,
        tlsSocket: null,
        bridge: null,
        echo: peerPort === 443,
      };
      this.connections.set(key, conn);
      this.sendFrame(conn, { seq: peerSeq, ack: conn.guestSeq, flags: 0x12, window: 16384, mss: 1460 });
      conn.peerSeq = (peerSeq + 1) >>> 0;
      if (peerPort === 443) this.startTls(conn);
      return;
    }
    if (conn === undefined) return;
    if (isRst) {
      this.dropConn(conn);
      return;
    }
    if (payLen > 0) {
      if (seq !== conn.guestSeq) {
        this.sendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
      } else {
        conn.guestSeq = (conn.guestSeq + payLen) >>> 0;
        this.sendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
        this.deliver(conn, payload);
      }
    }
    if (isFin) {
      if (payLen === 0 ? seq === conn.guestSeq : ((seq + payLen) >>> 0) === conn.guestSeq) {
        conn.guestSeq = (conn.guestSeq + 1) >>> 0;
      }
      conn.guestFin = true;
      this.sendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
      this.sendFin(conn);
    }
  }
  cleanup() {
    for (const conn of this.connections.values()) {
      if (conn.tlsSocket !== null) {
        try { conn.tlsSocket.destroy(); } catch { /* ignore */ }
      }
    }
    this.connections.clear();
  }
}

/* ---------------- guest runtime ---------------- */

function makeNet(tlsKey, tlsCert, sigalgs) {
  return {
    now: fixedNowMs,
    oneWayMs: 0,
    order: 0,
    timers: [],
    frames: [],
    drops: [],
    events: [],
    tlsKey,
    tlsCert,
    sigalgs,
    peer: {
      arp: true,
      tcpSilent: false,
    },
  };
}
function makeGuest(name, file) {
  const memory = loadImage(file);
  return {
    name,
    memory,
    port: makePort(memory),
    state: freshNativeState(entryBit),
    halted: false,
    rax: 0n,
    waiting: false,
    wakeAt: 0,
    rxQueue: [],
    pendingWaitMs: 0,
    frames: [],
    wireKind: 2,
    files: new Map(),
    openFile: null,
    openOffset: 0,
    heap: homeBit + 16777216n,
    freeBlocks: [],
  };
}
function scheduleToGuest(net, guest, frame, at) {
  guest.rxQueue.push({ frame: Uint8Array.from(frame), at, order: net.order++ });
  guest.rxQueue.sort((left, right) => left.at - right.at || left.order - right.order);
  if (guest.waiting && guest.wakeAt > at) guest.wakeAt = at;
}
function schedulePeerFrame(net, guest, frame, at) {
  net.frames.push({ direction: "peer->guest", frame: Uint8Array.from(frame), at });
  scheduleToGuest(net, guest, frame, at);
}
function replyFromPeer(net, guest, frame) {
  schedulePeerFrame(net, guest, frame, net.now);
}
function handleGuestFrame(net, guest, frame) {
  const copy = Uint8Array.from(frame);
  guest.frames.push(copy);
  net.frames.push({ direction: "guest->peer", frame: copy, at: net.now });
  if (frame.length < 14) return;
  const type = get16(frame, 12);
  if (type === 0x0806) {
    const op = get16(frame, 20);
    if (op !== 1) return;
    if (!net.peer.arp) return;
    const targetIp = get32(frame, 38);
    net.events.push({ at: net.now, peer: "arp", ip: targetIp });
    replyFromPeer(net, guest, buildArpReply(getMacBytes(frame, 6), get32(frame, 28), targetIp));
    return;
  }
  if (type !== 0x0800) return;
  const protocol = frame[23];
  if (protocol === 6 && net.tcpPeer !== undefined) {
    net.tcpPeer.onGuestFrame(copy);
  }
}
function handleSvc(net, guest, service) {
  const memory = guest.memory;
  if (service === 16n) return guestRandom(memory, homeBit, readI64);
  if (service === 5n) {
    const len = Number(readI64(memory, homeBit + 16384n));
    const pathText = Buffer.from(readBytes(memory, homeBit + 16448n, len)).toString("utf8");
    if (!guest.files.has(pathText)) return 2n;
    guest.openFile = pathText;
    writeI64(memory, homeBit + 192n, 3n);
    return 0n;
  }
  if (service === 6n) {
    guest.openFile = null;
    return 0n;
  }
  if (service === 7n) {
    const fd = readI64(memory, homeBit + 128n);
    const offset = Number(readI64(memory, homeBit + 192n));
    const count = Number(readI64(memory, homeBit + 256n));
    const address = Number(readI64(memory, homeBit + 384n) / 8n);
    if (fd !== 3n || guest.openFile === null) return 2n;
    const value = guest.files.get(guest.openFile);
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value ?? "", "utf8");
    if (offset > bytes.length) {
      writeI64(memory, homeBit + 320n, 0n);
      return 0n;
    }
    const take = Math.min(count, bytes.length - offset);
    memory.set(bytes.subarray(offset, offset + take), address);
    writeI64(memory, homeBit + 320n, BigInt(take));
    return 0n;
  }
  if (service === 30n) {
    writeI64(memory, homeBit + 128n, BigInt(net.now));
    return 0n;
  }
  if (service === 65n) return homeBit;
  if (service === 41n) {
    writeI64(memory, homeBit + 192n, 262144n);
    writeI64(memory, homeBit + 256n, 8n);
    writeI64(memory, homeBit + 320n, BigInt(guest.wireKind));
    return 0n;
  }
  if (service === 45n) {
    const word = BigInt.asUintN(64, readI64(memory, homeBit + 128n));
    const mode = Number((word / 256n) % 256n);
    if (mode === 2) guest.wireKind = 2;
    else if (mode === 0) guest.wireKind = 0;
    else if (mode === 1) guest.wireKind = 1;
    else return 7n;
    return 0n;
  }
  if (service === 42n) {
    const length = Number(readI64(memory, homeBit + 128n));
    const address = readI64(memory, homeBit + 192n);
    if (length < 1 || length > 262144 || address < 0n) return -7n;
    const frame = readBytes(memory, address, length);
    handleGuestFrame(net, guest, frame);
    return 0n;
  }
  if (service === 43n) {
    const capacity = Number(readI64(memory, homeBit + 128n));
    const address = readI64(memory, homeBit + 192n);
    if (capacity < 0 || capacity > 262144 || address < 0n) return -7n;
    while (guest.rxQueue.length > 0 && guest.rxQueue[0].at <= net.now) {
      const item = guest.rxQueue.shift();
      if (item.frame.length > capacity) return -4n;
      writeBytes(memory, address, item.frame);
      return BigInt(item.frame.length);
    }
    const waitRaw = Number(readI64(memory, homeBit + 384n));
    const waitMs = Number.isFinite(waitRaw) && waitRaw > 0 ? waitRaw : 0;
    guest.pendingWaitMs = waitMs;
    return -1n;
  }
  if (service === 2n) {
    const size = readI64(memory, homeBit);
    if (size < 1n || size > 268435456n) return 0n;
    let aligned = size;
    if (aligned % 64n !== 0n) aligned += 64n - aligned % 64n;
    const found = guest.freeBlocks.findIndex((entry) => entry.cap >= aligned);
    if (found >= 0) {
      const [entry] = guest.freeBlocks.splice(found, 1);
      writeI64(memory, entry.head, entry.cap);
      writeI64(memory, entry.head + 64n, -1n);
      return entry.head + 128n;
    }
    const head = guest.heap;
    const payload = head + 128n;
    if (payload + aligned > BigInt(memory.length) * 8n) return 0n;
    writeI64(memory, head, aligned);
    writeI64(memory, head + 64n, -1n);
    guest.heap = payload + aligned;
    return payload;
  }
  if (service === 3n) {
    const block = readI64(memory, homeBit);
    const head = block - 128n;
    if (head < homeBit + 16777216n || head + 128n > BigInt(memory.length) * 8n) return 1n;
    const cap = readI64(memory, head);
    if (cap < 64n || cap > 268435456n) return 1n;
    if (readI64(memory, head + 64n) !== -1n) return 1n;
    writeI64(memory, head + 64n, 0n);
    guest.freeBlocks.push({ head, cap });
    return 0n;
  }
  fail(`${guest.name} unimplemented service ${service}`);
}
function handleEscape(net, guest, escape) {
  const regs = escape.regs;
  if (escape.opcode === 1) {
    guest.state.reg[regs[0]] = 0n;
    return "cont";
  }
  if (escape.opcode === 5) {
    const service = signed(guest.state.reg[regs[1]] ?? 0n);
    const result = handleSvc(net, guest, service);
    guest.state.reg[regs[0]] = result;
    if (service === 43n && result === -1n) {
      const waitMs = guest.pendingWaitMs ?? 0;
      guest.pendingWaitMs = 0;
      if (waitMs > 0) {
        guest.waiting = true;
        guest.wakeAt = net.now + waitMs;
        if (guest.rxQueue.length > 0 && guest.rxQueue[0].at < guest.wakeAt) {
          guest.wakeAt = Math.max(net.now, guest.rxQueue[0].at);
        }
      }
      return "yield";
    }
    return "cont";
  }
  if (escape.opcode === 11) {
    const seat = signed(guest.state.reg[regs[1]] ?? 0n);
    const field = signed(guest.state.reg[regs[2]] ?? 0n);
    guest.state.reg[regs[0]] = seat === 1n && field === 8n ? homeBit : 0n;
    return "cont";
  }
  if (escape.opcode === 27) {
    const ms = Number(signed(guest.state.reg[regs[0]] ?? 0n));
    const wait = Math.max(0, Math.min(1000, Number.isFinite(ms) ? ms : 0));
    guest.waiting = true;
    guest.wakeAt = net.now + wait;
    return "yield";
  }
  fail(`${guest.name} unimplemented escape opcode ${escape.opcode}`);
}
function slice(net, guest, limit = 20_000_000) {
  let steps = 0;
  const deadline = Date.now() + 300000;
  while (steps < limit) {
    steps += 1;
    guest.steps = (guest.steps ?? 0) + 1;
    if ((steps & 0xfffff) === 0) {
      if (Date.now() > deadline) {
        fail(`${guest.name} slice timeout steps=${steps} rip=${guest.state.rip.toString()} stage=${readI64(guest.memory, homeBit + 2490368n)}`);
      }
    }
    let outcome;
    try {
      outcome = stepNative(guest.state, guest.port);
    } catch (error) {
      fail(`${guest.name} fault rip=${guest.state.rip.toString()} ${nativeFaultDetail()} ${error instanceof Error ? error.message : ""}`);
    }
    if (outcome === "cont") continue;
    if (outcome === "halt") {
      guest.halted = true;
      guest.rax = signed(guest.state.reg[0] ?? 0n);
      return;
    }
    if (outcome === "fault" || outcome === "syscall" || typeof outcome === "string") {
      fail(`${guest.name} stopped ${String(outcome)} rip=${guest.state.rip.toString()} ${nativeFaultDetail()}`);
    }
    if (outcome.kind !== "escape") fail(`${guest.name} unknown stop`);
    const action = handleEscape(net, guest, outcome);
    guest.state.rip = outcome.next;
    if (action === "yield") return;
  }
}
function fireDueTimer(net) {
  let best = -1;
  for (let index = 0; index < net.timers.length; index += 1) {
    const timer = net.timers[index];
    if (timer.at > net.now) continue;
    if (best < 0 || timer.at < net.timers[best].at
      || (timer.at === net.timers[best].at && timer.order < net.timers[best].order)) {
      best = index;
    }
  }
  if (best < 0) return false;
  const [timer] = net.timers.splice(best, 1);
  net.now = Math.max(net.now, timer.at);
  timer.run();
  return true;
}
async function flushAsync() {
  for (let index = 0; index < 4; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
async function runNet(net, guest) {
  let guard = 0;
  guest.totalSlices = 0;
  while (!guest.halted) {
    await flushAsync();
    while (fireDueTimer(net)) {
      guard += 1;
      if (guard > 500000) fail("net timer guard");
      await flushAsync();
    }
    if (guest.halted) break;
    if (!guest.waiting || guest.wakeAt <= net.now) {
      guest.waiting = false;
      guest.steps = (guest.steps ?? 0);
      const before = guest.steps;
      slice(net, guest);
      guest.steps = guest.steps; // slice tracks via guest.steps inside
      guard += 1;
      if (guard > 500000) fail("net slice guard");
      continue;
    }
    await flushAsync();
    if (guest.rxQueue.length > 0 && guest.rxQueue[0].at <= net.now) continue;
    let next = Number.POSITIVE_INFINITY;
    if (guest.waiting && guest.wakeAt < next) next = guest.wakeAt;
    if (guest.rxQueue.length > 0 && guest.rxQueue[0].at < next) next = guest.rxQueue[0].at;
    for (const timer of net.timers) {
      if (timer.at < next) next = timer.at;
    }
    if (!Number.isFinite(next)) {
      fail(`virtual time deadlock now=${net.now} guest=${guest.name}:halt=${guest.halted},wait=${guest.waiting},wake=${guest.wakeAt},rx=${guest.rxQueue.length}`);
    }
    net.now = Math.max(net.now, next);
  }
}

/* ---------------- certificate fixtures ---------------- */

function fixture(name) {
  return readFileSync(path.join(fixtureDir, name), "utf8");
}
function chain(...names) {
  return names.map((name) => fixture(name)).join("");
}
const caBundle = fixture("ca-bundle.pem");
const caEcOnly = fixture("ca-ec256-only.pem");
const rsaChain = chain("leaf-rsa2048.pem", "inter-rsa.pem");
const rsaRootIncludedChain = chain("leaf-rsa2048.pem", "inter-rsa.pem", "root-rsa.pem");
const rsa3072Chain = chain("leaf-rsa3072.pem", "inter-rsa.pem");
const rsa4096Chain = chain("leaf-rsa4096.pem", "inter-rsa.pem");
const ec256Chain = chain("leaf-ec256.pem", "inter-ec256.pem");
const ec384Chain = chain("leaf-ec384.pem", "inter-ec384.pem");
const wrongHostChain = chain("leaf-wronghost.pem", "inter-rsa.pem");
const expiredChain = chain("leaf-expired.pem", "inter-rsa.pem");
const wildcardChain = chain("leaf-wildcard.pem", "inter-rsa.pem");
const ipChain = chain("leaf-ip.pem", "inter-rsa.pem");
const tamperedChain = chain("leaf-rsa2048-tampered.pem", "inter-rsa.pem");
const untrustedChain = fixture("leaf-untrusted.pem");

const probeImage = compileProbe();

function runScenario(name, options) {
  const guest = makeGuest(name, probeImage);
  const net = makeNet(options.key, options.cert, options.sigalgs);
  net.tcpPeer = new PeerTcp(net, guest);
  const caPath = options.caPath ?? "/ca.pem";
  if (options.files !== undefined) {
    for (const [file, content] of Object.entries(options.files)) {
      guest.files.set(file, Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"));
    }
  }
  const host = options.host;
  const hostBuf = Buffer.from(host, "utf8");
  const caBuf = Buffer.from(options.caPathText ?? caPath, "utf8");
  writeBytes(guest.memory, textBit(1), hostBuf);
  writeBytes(guest.memory, textBit(2), caBuf);
  const slots = {
    0: peerIp,
    1: options.connectTimeout ?? 6000,
    2: options.verify ?? 1,
    3: hostBuf.length,
    4: caBuf.length,
    5: options.ioTimeout ?? 6000,
  };
  for (const [index, value] of Object.entries(slots)) {
    writeI64(guest.memory, probeSlot(Number(index)), BigInt(value));
  }
  return { guest, net, run: async () => {
    try {
      await runNet(net, guest);
    } finally {
      net.tcpPeer.cleanup();
    }
    const result = {
      config: Number(readI64(guest.memory, probeSlot(10))),
      conn: Number(readI64(guest.memory, probeSlot(11))),
      status: Number(readI64(guest.memory, probeSlot(12))),
      sent: Number(readI64(guest.memory, probeSlot(13))),
      recv: Number(readI64(guest.memory, probeSlot(14))),
      data: Buffer.from(readBytes(guest.memory, recvBit(), 16)).toString("ascii"),
      steps: guest.steps ?? 0,
      echoed: net.tcpPeer.echoed.toString("ascii"),
      events: net.events,
    };
    return result;
  } };
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test("rsa2048 chain + CertificateVerify + echo", async () => {
  const run = runScenario("rsa2048", {
    key: fixture("leaf-rsa2048.key"),
    cert: rsaChain,
    host: "server.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.equal(result.config, 0, "nic config");
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, 0, `handshakeEx failed ${result.status}`);
  assert.equal(result.sent, 0, "tls send");
  assert.equal(result.recv, 4, `tls recv ${result.recv}`);
  assert.equal(result.data.slice(0, 4), "ping", "echo payload");
});

test("rsa2048 chain with included root accepted", async () => {
  const run = runScenario("rsa-root-included", {
    key: fixture("leaf-rsa2048.key"),
    cert: rsaRootIncludedChain,
    host: "server.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.equal(result.status, 0, `included-root handshake failed ${result.status}`);
  assert.equal(result.recv, 4, `included-root tls recv ${result.recv}`);
});

test("ecdsa p256 chain + CertificateVerify", async () => {
  const run = runScenario("ec256", {
    key: fixture("leaf-ec256.key"),
    cert: ec256Chain,
    host: "ec256.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, 0, `handshakeEx failed ${result.status}`);
  assert.equal(result.recv, 4, `tls recv ${result.recv}`);
});

test("ecdsa p384 chain + CertificateVerify", async () => {
  const run = runScenario("ec384", {
    key: fixture("leaf-ec384.key"),
    cert: ec384Chain,
    host: "ec384.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, 0, `handshakeEx failed ${result.status}`);
  assert.equal(result.recv, 4, `tls recv ${result.recv}`);
});

test("rsa3072 and rsa4096 keys verify", async () => {
  for (const [name, key, cert, host, sigalgs] of [
    ["rsa3072", "leaf-rsa3072.key", rsa3072Chain, "rsa3072.test", "RSA-PSS+SHA384"],
    ["rsa4096", "leaf-rsa4096.key", rsa4096Chain, "rsa4096.test", "RSA-PSS+SHA512"],
  ]) {
    const started = Date.now();
    const run = runScenario(name, {
      key: fixture(key),
      cert,
      host,
      sigalgs,
      files: { "/ca.pem": caBundle },
    });
    const result = await run.run();
    assert.ok(result.conn >= 0, `${name} tcp connect ${result.conn}`);
    assert.equal(result.status, 0, `${name} handshakeEx failed ${result.status}`);
    assert.equal(result.recv, 4, `${name} tls recv ${result.recv}`);
    console.log(`tls-verify: ${name} ok in ${Date.now() - started}ms host time`);
  }
});

test("wildcard SAN match", async () => {
  const run = runScenario("wildcard", {
    key: fixture("leaf-wildcard.key"),
    cert: wildcardChain,
    host: "api.wild.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.equal(result.status, 0, `wildcard handshake failed ${result.status}`);
});

test("IPv4 SAN match", async () => {
  const run = runScenario("ip-san", {
    key: fixture("leaf-ip.key"),
    cert: ipChain,
    host: "192.0.2.10",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.equal(result.status, 0, `IP SAN handshake failed ${result.status}`);
});

test("verify=0 accepts self-signed certificate", async () => {
  const run = runScenario("legacy", {
    key: fixture("leaf-untrusted.key"),
    cert: untrustedChain,
    host: "untrusted.test",
    verify: 0,
    files: {},
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, 0, `legacy handshake failed ${result.status}`);
  assert.equal(result.recv, 4, `legacy tls recv ${result.recv}`);
});

test("untrusted self-signed rejected", async () => {
  const run = runScenario("untrusted", {
    key: fixture("leaf-untrusted.key"),
    cert: untrustedChain,
    host: "untrusted.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, -13, `expected FailVerify -13, got ${result.status}`);
});

test("wrong CA bundle rejected", async () => {
  const run = runScenario("wrong-ca", {
    key: fixture("leaf-rsa2048.key"),
    cert: rsaChain,
    host: "server.test",
    files: { "/ca.pem": caEcOnly },
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, -13, `expected FailVerify -13, got ${result.status}`);
});

test("expired certificate rejected", async () => {
  const run = runScenario("expired", {
    key: fixture("leaf-expired.key"),
    cert: expiredChain,
    host: "expired.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, -13, `expected FailVerify -13, got ${result.status}`);
});

test("hostname mismatch rejected", async () => {
  const run = runScenario("wronghost", {
    key: fixture("leaf-wronghost.key"),
    cert: wrongHostChain,
    host: "server.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, -13, `expected FailVerify -13, got ${result.status}`);
});

test("wildcard only covers one label", async () => {
  const run = runScenario("wildcard-deep", {
    key: fixture("leaf-wildcard.key"),
    cert: wildcardChain,
    host: "a.b.wild.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, -13, `expected FailVerify -13, got ${result.status}`);
});

test("tampered certificate signature rejected", async () => {
  const run = runScenario("tampered", {
    key: fixture("leaf-rsa2048.key"),
    cert: tamperedChain,
    host: "server.test",
    files: { "/ca.pem": caBundle },
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, -13, `expected FailVerify -13, got ${result.status}`);
});

test("missing CA bundle rejected", async () => {
  const run = runScenario("missing-ca", {
    key: fixture("leaf-rsa2048.key"),
    cert: rsaChain,
    host: "server.test",
    files: {},
  });
  const result = await run.run();
  assert.ok(result.conn >= 0, `tcp connect ${result.conn}`);
  assert.equal(result.status, -13, `expected FailVerify -13, got ${result.status}`);
});

test("empty caPath uses default /etc/ssl/certs/ca-bundle.pem", async () => {
  const okRun = runScenario("default-ca", {
    key: fixture("leaf-rsa2048.key"),
    cert: rsaChain,
    host: "server.test",
    caPathText: "",
    files: { "/etc/ssl/certs/ca-bundle.pem": caBundle },
  });
  const ok = await okRun.run();
  assert.equal(ok.status, 0, `default CA handshake failed ${ok.status}`);
  const missingRun = runScenario("default-ca-missing", {
    key: fixture("leaf-rsa2048.key"),
    cert: rsaChain,
    host: "server.test",
    caPathText: "",
    files: {},
  });
  const missing = await missingRun.run();
  assert.equal(missing.status, -13, `missing default CA should fail, got ${missing.status}`);
});

const isChild = process.env.TLS_VERIFY_CHILD === "1";
const caseFilter = process.env.TLS_VERIFY_CASE;
const onlyFilter = process.env.TLS_VERIFY_ONLY;

async function runSequential() {
  let ran = 0;
  for (const entry of tests) {
    if (caseFilter !== undefined && entry.name !== caseFilter) continue;
    if (onlyFilter && !entry.name.includes(onlyFilter)) continue;
    ran += 1;
    const started = Date.now();
    console.log(`tls-verify: starting ${entry.name}`);
    await entry.fn();
    console.log(`tls-verify: ${entry.name} ok (${Date.now() - started}ms)`);
  }
  if (ran === 0) fail(`no tls-verify scenario matched ${caseFilter ?? onlyFilter ?? ""}`);
  if (!isChild) console.log("tls-verify: all certificate verification scenarios passed");
}

async function runParallel() {
  const limit = Math.max(1, Math.min(Number(process.env.TLS_VERIFY_JOBS) || 4, tests.length));
  const queue = tests.map((entry, index) => ({ entry, index }));
  const results = new Array(tests.length);
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (failure === null) {
      const item = queue[next];
      if (item === undefined) return;
      next += 1;
      const { entry } = item;
      results[item.index] = await new Promise((resolve, reject) => {
        const env = {
          ...process.env,
          TLS_VERIFY_CHILD: "1",
          TLS_VERIFY_CASE: entry.name,
          TLS_VERIFY_PROBE_BIN: probeImage,
        };
        delete env.TLS_VERIFY_ONLY;
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
          cwd: repo,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        child.on("error", reject);
        child.on("close", (code, signal) => {
          if (code !== 0) {
            reject(new Error(`scenario ${entry.name} failed (code ${code ?? signal})\n${stdout}${stderr}`));
          } else {
            resolve({ stdout, stderr });
          }
        });
      });
    }
  };
  const tasks = Array.from({ length: limit }, () => (async () => {
    try {
      await worker();
    } catch (error) {
      if (failure === null) failure = error;
    }
  })());
  await Promise.all(tasks);
  if (failure !== null) throw failure;
  for (const result of results) {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  console.log("tls-verify: all certificate verification scenarios passed");
}

try {
  if (!isChild && caseFilter === undefined && !onlyFilter && !process.env.TLS_VERIFY_SEQUENTIAL) {
    await runParallel();
  } else {
    await runSequential();
  }
} finally {
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
}
