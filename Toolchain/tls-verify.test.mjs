/* tls-verify: real ZCP3 guest with an in-process Ethernet peer. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { makeScratch, netlibSources, removeScratch, expect } from "./curl-harness.mjs";
import { compileProbe, newProbeMemory, probeBase, readBytes, readI64, runProbe, writeBytes, writeI64 } from "./fixtures/netlib-probe.mjs";

const scratch = makeScratch("tls-verify-");
const clientMac = 2199023255553n;
const peerMac = 35184372088833n;
const clientIp = 167772162;
const peerIp = 167772161;
const fixedNowMs = Date.UTC(2030, 0, 1);


const probeSlot = index => probeBase + BigInt(index * 8);
const textAddress = which => probeBase + (which === 1 ? 1024n : 3072n);
const recvAddress = () => probeBase + 16384n;
const probeSource = readFileSync(new URL("./fixtures/tls-verify-probe.obr", import.meta.url), "utf8");
const fixtureDir = fileURLToPath(new URL("./tls-verify-fixtures/", import.meta.url));
const probeImage = compileProbe(probeSource, scratch, netlibSources.filter(file => !/[/\\]netlib\.obr$/.test(file)));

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
    now: 0,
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
function scheduleToGuest(net, guest, frame, at) {
  guest.rxQueue.push({ frame: Uint8Array.from(frame), at, order: net.order++ });
  guest.rxQueue.sort((left, right) => left.at - right.at || left.order - right.order);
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

function runScenario(name, options) {
  const memory = newProbeMemory();
  const net = makeNet(options.key, options.cert, options.sigalgs);
  const host = Buffer.from(options.host);
  const ca = Buffer.from(options.caPathText ?? options.caPath ?? '/ca.pem');
  writeBytes(memory, textAddress(1), host);
  writeBytes(memory, textAddress(2), ca);
  [peerIp, options.connectTimeout ?? 6000, options.verify ?? 1, host.length, ca.length, options.ioTimeout ?? 6000]
    .forEach((value, index) => writeI64(memory, probeSlot(index), value));
  return { run: async () => {
    try {
      await runProbe(probeImage, memory, { name, network: net, files: options.files, epochMs: fixedNowMs,
        omitDefaultCa: options.files?.['/etc/ssl/certs/ca-bundle.pem'] === undefined,
        setupPeer(network, guest) { network.onFrame = handleGuestFrame; network.tcpPeer = new PeerTcp(network, guest); },
      });
    } finally {
      net.tcpPeer?.cleanup();
    }
    const slot = index => Number(readI64(memory, probeSlot(index)));
    return { config: slot(10), conn: slot(11), status: slot(12), sent: slot(13), recv: slot(14),
      data: readBytes(memory, recvAddress(), 16).toString('ascii'), echoed: net.tcpPeer.echoed.toString('ascii'), events: net.events };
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

try {
  for (const { name, fn } of tests) {
    if (process.env.TLS_VERIFY_ONLY && !name.includes(process.env.TLS_VERIFY_ONLY)) continue;
    await fn();
    console.log(`tls-verify: ${name} passed`);
  }
} finally {
  removeScratch(scratch);
}
