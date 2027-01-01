/* netlib-e2e: real ZCP3 guest with an in-process Ethernet peer. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { ca2Pem, makeScratch, removeScratch, expect } from "./curl-harness.mjs";
import { compileProbe, netlibTlsFiles, netlibTlsIdentity, newProbeMemory, probeBase, readBytes, readI64, runProbe, writeBytes, writeI64 } from "./fixtures/netlib-probe.mjs";

const scratch = makeScratch("netlib-e2e-");
const clientMac = 2199023255553n; // 02:00:00:00:00:01
const peerMac = 35184372088833n; // 20:00:00:00:00:01
const clientIp = 167772162; // 10.0.0.2
const peerIp = 167772161; // 10.0.0.1
const offeredIp = 167772180; // 10.0.0.20
const dhcpDnsIp = 167772211; // 10.0.0.51
const publicDnsIp = 134744072; // 8.8.8.8

const probeSlot = index => probeBase + BigInt(index * 8);
const textAddress = which => probeBase + (which === 1 ? 1024n : 3072n);
const outAddress = () => probeBase + 8192n;
const recvAddress = () => probeBase + 32768n;
const probeSource = readFileSync(new URL("./fixtures/netlib-e2e-probe.obr", import.meta.url), "utf8");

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
function get8(bytes, offset) { return bytes[offset] ?? 0; }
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
function ipChecksumField(header20) {
  return (~fold16(sumWords(header20, 0, 20, 0))) & 0xffff;
}
function udpChecksumField(srcIp, dstIp, udpBytes) {
  let sum = 0;
  sum = fold16(sum + ((srcIp >>> 16) & 0xffff));
  sum = fold16(sum + (srcIp & 0xffff));
  sum = fold16(sum + ((dstIp >>> 16) & 0xffff));
  sum = fold16(sum + (dstIp & 0xffff));
  sum = fold16(sum + 17 + udpBytes.length);
  sum = fold16(sumWords(udpBytes, 0, udpBytes.length, sum));
  let value = (0xffff - sum) & 0xffff;
  if (value === 0) value = 0xffff;
  return value;
}
function ipv4Packet(srcMac, dstMac, srcIp, dstIp, protocol, payload, ident = 1, ttl = 64) {
  const ipTotal = 20 + payload.length;
  const packet = new Uint8Array(Math.max(60, 14 + ipTotal));
  putMac(packet, 0, dstMac);
  putMac(packet, 6, srcMac);
  put16(packet, 12, 0x0800);
  put8(packet, 14, 69);
  put8(packet, 15, 0);
  put16(packet, 16, ipTotal);
  put16(packet, 18, ident & 0xffff);
  put16(packet, 20, 0);
  put8(packet, 22, ttl);
  put8(packet, 23, protocol);
  put16(packet, 24, 0);
  put32(packet, 26, srcIp);
  put32(packet, 30, dstIp);
  put16(packet, 24, ipChecksumField(packet.subarray(14, 34)));
  packet.set(payload, 34);
  return packet;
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
function buildIcmpEchoReply(requestFrame, requestLen, ttl = 64) {
  const total = get16(requestFrame, 16);
  if (total < 28 || total > requestLen) return null;
  const icmpLen = total - 20;
  const icmp = new Uint8Array(icmpLen);
  icmp.set(requestFrame.subarray(34, 34 + icmpLen));
  icmp[0] = 0;
  icmp[2] = 0;
  icmp[3] = 0;
  put16(icmp, 2, (~fold16(sumWords(icmp, 0, icmpLen, 0))) & 0xffff);
  return ipv4Packet(peerMac, getMacBytes(requestFrame, 6), get32(requestFrame, 30), get32(requestFrame, 26), 1, icmp, get16(requestFrame, 18), ttl);
}
function getMacBytes(frame, offset) {
  let value = 0n;
  for (let index = 0; index < 6; index += 1) {
    value = (value << 8n) | BigInt(frame[offset + index] ?? 0);
  }
  return value;
}
function buildUdpReply(srcIp, srcPort, dstIp, dstPort, payload, dstMac, srcMac = peerMac) {
  const udp = new Uint8Array(8 + payload.length);
  put16(udp, 0, srcPort);
  put16(udp, 2, dstPort);
  put16(udp, 4, udp.length);
  put16(udp, 6, 0);
  udp.set(payload, 8);
  put16(udp, 6, udpChecksumField(srcIp, dstIp, udp));
  return ipv4Packet(srcMac, dstMac, srcIp, dstIp, 17, udp, 2);
}
function parseUdp(frame) {
  if (frame.length < 42 || get16(frame, 12) !== 0x0800 || frame[23] !== 17) return null;
  const ipTotal = get16(frame, 16);
  if (frame[14] !== 69 || ipTotal < 28 || 14 + ipTotal > frame.length) return null;
  const udpLen = get16(frame, 38);
  if (udpLen < 8 || 34 + udpLen > 14 + ipTotal) return null;
  return {
    srcMac: frame.subarray(6, 12),
    srcIp: get32(frame, 26),
    dstIp: get32(frame, 30),
    srcPort: get16(frame, 34),
    dstPort: get16(frame, 36),
    payload: Uint8Array.from(frame.subarray(42, 34 + udpLen)),
    dstMac: getMacBytes(frame, 0),
  };
}
function dnsQueryName(query) {
  let at = 12;
  const labels = [];
  while (at < query.length && query[at] !== 0) {
    const length = query[at];
    if (length === 0 || at + 1 + length > query.length) break;
    labels.push(Buffer.from(query.subarray(at + 1, at + 1 + length)).toString("ascii"));
    at += 1 + length;
  }
  return labels.join(".");
}
function buildDnsReply(query, address, noAnswer = false) {
  if (query.length < 12) return null;
  const id = get16(query, 0);
  let at = 12;
  const labels = [];
  while (at < query.length && query[at] !== 0) {
    const length = query[at];
    labels.push(Buffer.from(query.subarray(at + 1, at + 1 + length)).toString("ascii"));
    at += 1 + length;
  }
  const nameWire = query.subarray(12, at + 1);
  const answers = noAnswer ? 0 : 1;
  const answer = new Uint8Array(12 + nameWire.length + 4 + answers * 16);
  put16(answer, 0, id);
  put16(answer, 2, noAnswer ? 0x8183 : 0x8180);
  put16(answer, 4, 1);
  put16(answer, 6, answers);
  put16(answer, 8, 0);
  put16(answer, 10, 0);
  answer.set(nameWire, 12);
  let cursor = 12 + nameWire.length;
  put16(answer, cursor, 1);
  put16(answer, cursor + 2, 1);
  cursor += 4;
  if (answers === 1) {
    put16(answer, cursor, 0xc00c);
    put16(answer, cursor + 2, 1);
    put16(answer, cursor + 4, 1);
    put32(answer, cursor + 6, 60);
    put16(answer, cursor + 10, 4);
    put32(answer, cursor + 12, address);
  }
  return answer;
}
function buildDhcpReply(kind, requestFrame, config) {
  const frame = new Uint8Array(342);
  const mac = getMacBytes(requestFrame, 6);
  putMac(frame, 0, mac);
  putMac(frame, 6, peerMac);
  put16(frame, 12, 0x0800);
  put8(frame, 14, 69);
  put16(frame, 16, 328);
  put16(frame, 18, 0);
  put16(frame, 20, 0);
  put8(frame, 22, 64);
  put8(frame, 23, 17);
  put32(frame, 26, peerIp);
  put32(frame, 30, config.offeredIp);
  put16(frame, 24, 0);
  put16(frame, 24, ipChecksumField(frame.subarray(14, 34)));
  put16(frame, 34, 67);
  put16(frame, 36, 68);
  put16(frame, 38, 308);
  put8(frame, 42, 2);
  put8(frame, 43, 1);
  put8(frame, 44, 6);
  put32(frame, 46, 16909060);
  put32(frame, 58, config.offeredIp);
  putMac(frame, 70, mac);
  put32(frame, 278, 1669485411);
  put8(frame, 282, 53);
  put8(frame, 283, 1);
  put8(frame, 284, kind);
  put8(frame, 285, 1);
  put8(frame, 286, 4);
  put32(frame, 287, 0xffffff00);
  put8(frame, 291, 3);
  put8(frame, 292, 4);
  put32(frame, 293, peerIp);
  put8(frame, 297, 54);
  put8(frame, 298, 4);
  put32(frame, 299, peerIp);
  let opt = 303;
  if (config.dnsIp !== 0) {
    put8(frame, opt, 6);
    put8(frame, opt + 1, 4);
    put32(frame, opt + 2, config.dnsIp);
    opt += 6;
  }
  put8(frame, opt, 255);
  put16(frame, 40, 0);
  put16(frame, 40, udpChecksumField(peerIp, config.offeredIp, frame.subarray(34, 34 + 308)));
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

function httpResponse(status, reason, body, options = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  const headers = options.headers ?? {};
  const lines = [`HTTP/1.1 ${status} ${reason}`, `Content-Type: ${options.contentType ?? "text/plain"}`, `Content-Length: ${payload.length}`, "Connection: close"];
  for (const [name, value] of Object.entries(headers)) {
    lines.push(`${name}: ${value}`);
  }
  return Buffer.concat([Buffer.from(lines.join("\r\n") + "\r\n\r\n", "ascii"), payload]);
}

function defaultResponder(request) {
  if (request.url === "/index") {
    return [{ data: httpResponse(200, "OK", "hello", { headers: { "X-Reply": "yes" } }), end: true }];
  }
  if (request.url === "/missing") {
    return [{ data: httpResponse(404, "Not Found", "nope"), end: true }];
  }
  if (request.url === "/echo") {
    return [{ data: httpResponse(200, "OK", `len=${Buffer.byteLength(request.body, "utf8")}`), end: true }];
  }
  if (request.url === "/chunked") {
    return [
      { data: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n" },
      { data: "5\r\nhello\r\n" },
      { data: "6\r\n world\r\n" },
      { data: "0\r\n\r\n", end: true },
    ];
  }
  return [{ data: httpResponse(200, "OK", "root"), end: true }];
}

class PeerTcp {
  constructor(net, guest) {
    this.net = net;
    this.guest = guest;
    this.connections = new Map();
    this.nextId = 1;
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
    this.finishIfDone(conn);
  }
  finishIfDone(conn) {
    if (conn.guestFin && conn.peerFinSent) {
      this.connections.delete(conn.guestPort);
      if (conn.tlsSocket !== null) {
        try { conn.tlsSocket.destroy(); } catch { /* ignore */ }
      }
    }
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
    const socket = new tls.TLSSocket(bridge, {
      isServer: true,
      ...netlibTlsIdentity,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ciphers: "TLS_AES_128_GCM_SHA256",
    });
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
  endApp(conn) {
    if (conn.tlsSocket !== null && !conn.tlsSocket.destroyed) {
      conn.tlsSocket.end();
    } else {
      this.sendFin(conn);
    }
  }
  onPayload(conn, chunk) {
    if (conn.echo) {
      this.sendData(conn, Uint8Array.from(chunk));
      return;
    }
    conn.httpBuffer = Buffer.concat([conn.httpBuffer, Buffer.from(chunk)]);
    for (;;) {
      const headerEnd = conn.httpBuffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const head = conn.httpBuffer.subarray(0, headerEnd).toString("ascii");
      const lines = head.split("\r\n");
      const [method, url] = lines[0].split(" ");
      const headers = {};
      let contentLength = 0;
      for (let index = 1; index < lines.length; index += 1) {
        const colon = lines[index].indexOf(":");
        if (colon <= 0) continue;
        const name = lines[index].slice(0, colon).trim().toLowerCase();
        const value = lines[index].slice(colon + 1).trim();
        headers[name] = value;
        if (name === "content-length") contentLength = Number(value) || 0;
      }
      if (conn.httpBuffer.length < headerEnd + 4 + contentLength) return;
      const body = conn.httpBuffer.subarray(headerEnd + 4, headerEnd + 4 + contentLength).toString("utf8");
      conn.httpBuffer = conn.httpBuffer.subarray(headerEnd + 4 + contentLength);
      const request = { method, url, headers, body, tls: conn.tlsSocket !== null };
      this.net.requests.push(request);
      this.net.events.push({ at: this.net.now, peer: `http-${method}`, url });
      this.respond(conn, request);
    }
  }
  respond(conn, request) {
    const actions = defaultResponder(request);
    let totalDelay = 0;
    for (const action of actions) {
      totalDelay += action.delayMs ?? 0;
      if (totalDelay <= 0) {
        if (action.data !== undefined) this.writeApp(conn, action.data);
        if (action.end === true) this.endApp(conn);
        continue;
      }
      const peer = this;
      this.net.timers.push({
        at: this.net.now + totalDelay,
        order: this.net.order++,
        run() {
          if (action.data !== undefined) peer.writeApp(conn, action.data);
          if (action.end === true) peer.endApp(conn);
        },
      });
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
      if (this.net.peer.tcpSilent) {
        this.net.events.push({ at: this.net.now, peer: "tcp-syn-silent" });
        return;
      }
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
        httpBuffer: Buffer.alloc(0),
        tlsSocket: null,
        bridge: null,
        echo: peerPort === 7000,
      };
      this.connections.set(key, conn);
      this.net.events.push({ at: this.net.now, peer: "tcp-syn-ack" });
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
      if (this.net.peer.dropGuestTcpData > 0) {
        this.net.peer.dropGuestTcpData -= 1;
        this.net.drops.push({ kind: "tcp-data", at: this.net.now });
        return;
      }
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
      this.finishIfDone(conn);
    }
  }
}

function makeNet(rttMs = 0) {
  return {
    now: 0,
    oneWayMs: rttMs / 2,
    order: 0,
    timers: [],
    frames: [],
    drops: [],
    events: [],
    requests: [],
    peer: {
      arp: true,
      icmp: true,
      icmpTtl: 64,
      icmpDuplicateDelayMs: -1,
      icmpSilent: false,
      udpReply: true,
      dns: "answer",
      dnsNoAnswerNames: [],
      dnsSilentServer: false,
      dhcpMode: "normal",
      dhcpDns: true,
      stationMac: clientMac,
      tcpSilent: false,
      dropGuestTcpData: 0,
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
function peerDelay(net) {
  return net.oneWayMs * 2;
}
function replyFromPeer(net, guest, frame) {
  schedulePeerFrame(net, guest, frame, net.now + peerDelay(net));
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
  if (protocol === 1) {
    if (net.peer.icmpSilent || frame[34] !== 8) return;
    const reply = buildIcmpEchoReply(frame, frame.length, net.peer.icmpTtl);
    if (reply === null) return;
    net.events.push({ at: net.now, peer: "icmp" });
    replyFromPeer(net, guest, reply);
    if (net.peer.icmpDuplicateDelayMs >= 0) {
      const dupAt = net.now + peerDelay(net) + net.peer.icmpDuplicateDelayMs;
      net.timers.push({
        at: dupAt,
        order: net.order++,
        run() {
          schedulePeerFrame(net, guest, reply, dupAt);
        },
      });
    }
    return;
  }
  if (protocol === 17) {
    const udp = parseUdp(frame);
    if (udp === null) return;
    if (udp.dstPort === 67) {
      const kind = frame[284] ?? 0;
      if (net.peer.dhcpMode === "silent") return;
      if (net.peer.dhcpMode === "offer-only" && kind !== 1) return;
      const reply = buildDhcpReply(kind === 1 ? 2 : 5, frame, {
        offeredIp,
        dnsIp: net.peer.dhcpDns ? dhcpDnsIp : 0,
      });
      net.events.push({ at: net.now, peer: kind === 1 ? "dhcp-offer" : "dhcp-ack" });
      replyFromPeer(net, guest, reply);
      return;
    }
    if (udp.dstPort === 53) {
      const isConfigured = udp.dstIp === dhcpDnsIp;
      net.events.push({ at: net.now, peer: isConfigured ? "dns-server" : udp.dstIp === publicDnsIp ? "dns-public" : "dns-gateway" });
      if (net.peer.dns === "silent") return;
      if (net.peer.dnsSilentServer && isConfigured) return;
      const name = dnsQueryName(udp.payload);
      const noAnswer = net.peer.dnsNoAnswerNames.includes(name);
      const address = name === "peer.test" || name === "host.test" ? peerIp : peerIp;
      const reply = buildDnsReply(udp.payload, address, noAnswer);
      if (reply === null) return;
      const replyFrame = buildUdpReply(udp.dstIp, 53, get32(frame, 26), udp.srcPort, reply, getMacBytes(frame, 6));
      replyFromPeer(net, guest, replyFrame);
      return;
    }
    if (udp.dstPort === 7 && net.peer.udpReply) {
      const reply = buildUdpReply(udp.dstIp, 7, get32(frame, 26), udp.srcPort, udp.payload, getMacBytes(frame, 6));
      net.events.push({ at: net.now, peer: "udp-echo" });
      replyFromPeer(net, guest, reply);
      return;
    }
    return;
  }
  if (protocol === 6 && net.tcpPeer !== undefined) {
    net.tcpPeer.onGuestFrame(copy);
  }
}
let probeImage;

function runScenario(name, options = {}) {
  const memory = newProbeMemory();
  const guest = { memory };
  const net = makeNet(options.rttMs ?? 0);
  Object.assign(net.peer, options.peer);
  net.responder = options.responder ?? null;
  if (options.text1 !== undefined) writeBytes(memory, textAddress(1), Buffer.from(options.text1));
  if (options.text2 !== undefined) writeBytes(memory, textAddress(2), Buffer.from(options.text2));
  if (options.text3 !== undefined) writeBytes(memory, probeBase + 65536n, Buffer.from(options.text3));
  writeI64(memory, probeSlot(0), options.op);
  for (const [key, value] of Object.entries(options.slots ?? {})) writeI64(memory, probeSlot(Number(key)), value);
  if (options.op === 40 || options.op === 41) {
    if (options.text1 !== undefined) writeI64(memory, probeSlot(1), Buffer.byteLength(options.text1));
    if (options.text2 !== undefined) writeI64(memory, probeSlot(2), Buffer.byteLength(options.text2));
  }
  return { guest, net, async run() {
    const result = await runProbe(probeImage, memory, { name, network: net, config: options.config,
      omitDefaultCa: true, files: options.files,
      setupPeer(network, process) {
        network.onFrame = handleGuestFrame;
        if (options.tcp !== false) network.tcpPeer = new PeerTcp(network, process);
      },
    });
    guest.frames = result.guest.frames;
  } };
}
function slot(guest, index) {
  return readI64(guest.memory, probeSlot(index));
}
function expectStatus(guest, slotIndex, expected, label) {
  assert.equal(Number(slot(guest, slotIndex)), expected, `${label}: slot ${slotIndex}`);
}
function decodeState(guest, base) {
  return {
    snap: Number(slot(guest, base)),
    ok: Number(slot(guest, base + 1)),
    status: Number(slot(guest, base + 2)),
    wire: Number(slot(guest, base + 3)),
    mac: Number(slot(guest, base + 4)),
    ip: Number(slot(guest, base + 5)),
    prefix: Number(slot(guest, base + 6)),
    gateway: Number(slot(guest, base + 7)),
    dns: Number(slot(guest, base + 8)),
    dhcp: Number(slot(guest, base + 9)),
    stage: Number(slot(guest, base + 10)),
  };
}
function decodeReply(guest, base) {
  return {
    status: Number(slot(guest, base)),
    seq: Number(slot(guest, base + 1)),
    bytes: Number(slot(guest, base + 2)),
    ttl: Number(slot(guest, base + 3)),
    rttMs: Number(slot(guest, base + 4)),
    peerIp: Number(slot(guest, base + 5)),
    sendMs: Number(slot(guest, base + 6)),
    recvMs: Number(slot(guest, base + 7)),
  };
}

async function main() {
  probeImage = compileProbe(probeSource, scratch);

  /* 1. virtual static config + startFile + snapshot */
  {
    const { guest, run } = runScenario("static-virtual", {
      op: 1,
      slots: { 1: 2000 },
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "static virtual start");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 0 && state.ip === clientIp && state.prefix === 24
      && state.gateway === peerIp && state.dhcp === 0 && state.stage === 5, `static virtual state ${JSON.stringify(state)}`);
    console.log("netlib: virtual static config/start ok");
  }

  /* 2. radio default config auto station -> DHCP -> DNS */
  {
    const { guest, net, run } = runScenario("radio-dhcp", {
      op: 1,
      slots: { 1: 2000 },
      config: "wire=radio\nmac=02:00:00:00:00:01\nip=dhcp\n",
      peer: { stationMac: 0x021122334455n },
    });
    await run();
    expectStatus(guest, 20, 0, "radio dhcp start");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 3 && state.mac === Number(0x021122334455n)
      && state.ip === offeredIp && state.prefix === 24 && state.gateway === peerIp
      && state.dns === dhcpDnsIp && state.dhcp === 1 && state.stage === 5,
      `radio dhcp state ${JSON.stringify(state)}`);
    expect(net.events.some((event) => event.peer === "dhcp-offer") && net.events.some((event) => event.peer === "dhcp-ack"), "radio dhcp exchange");
    console.log("netlib: radio station MAC + DHCP + DNS config ok");
  }

  /* 3. radio static override (no DHCP frames) */
  {
    const { guest, net, run } = runScenario("radio-static", {
      op: 1,
      slots: { 1: 2000 },
      config: "wire=radio\nmac=02:00:00:00:00:01\nip=10.0.0.9\nprefix=24\ngateway=10.0.0.1\n",
      peer: { stationMac: 0x021122334466n },
    });
    await run();
    expectStatus(guest, 20, 0, "radio static start");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 3 && state.mac === Number(0x021122334466n)
      && state.ip === 167772169 && state.gateway === peerIp && state.dhcp === 0,
      `radio static state ${JSON.stringify(state)}`);
    expect(!net.events.some((event) => event.peer === "dhcp-offer"), "radio static must not DHCP");
    console.log("netlib: radio static override ok");
  }

  /* 4. radio DHCP failure returns explicit error and no fallback */
  {
    const { guest, run } = runScenario("radio-dhcp-fail", {
      op: 1,
      slots: { 1: 100 },
      config: "wire=radio\nmac=02:00:00:00:00:01\nip=dhcp\n",
      peer: { dhcpMode: "silent" },
    });
    await run();
    expectStatus(guest, 20, -4, "radio dhcp silent status");
    const state = decodeState(guest, 21);
    expect(state.ok === 0 && state.status === -4 && state.stage === 3 && state.ip === 0, `radio dhcp fail state ${JSON.stringify(state)}`);
    console.log("netlib: radio DHCP failure explicit -4, no static fallback ok");
  }

  /* 5. DHCP without option 6: dns=0 and resolve falls back to gateway */
  {
    const calls = [];
    const { guest, net, run } = runScenario("dhcp-no-dns", {
      op: 10,
      slots: { 1: 2000, 2: 9, 3: 1000 },
      text1: "peer.test",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=dhcp\n",
      peer: { dhcpDns: false },
    });
    await run();
    expectStatus(guest, 20, 0, "dhcp no dns start");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.ip === offeredIp && state.dns === 0 && state.dhcp === 1, `dhcp no dns state ${JSON.stringify(state)}`);
    expectStatus(guest, 60, 0, "resolve fallback gateway");
    assert.equal(Number(slot(guest, 61)), peerIp, "resolve address");
    expect(net.events.some((event) => event.peer === "dns-gateway"), "gateway DNS fallback event");
    console.log("netlib: DHCP missing option 6 -> DNS fallback ok");
  }

  /* 6. resolve uses DHCP DNS first; silent configured DNS falls back to gateway */
  {
    const { guest, net, run } = runScenario("resolve-dhcp-dns", {
      op: 10,
      slots: { 1: 2000, 2: 9, 3: 1000 },
      text1: "peer.test",
      config: "wire=radio\nmac=02:00:00:00:00:01\nip=dhcp\n",
      peer: { stationMac: 0x021122334499n },
    });
    await run();
    expectStatus(guest, 20, 0, "resolve init");
    expectStatus(guest, 60, 0, "resolve status");
    assert.equal(Number(slot(guest, 61)), peerIp, "resolve peer IP");
    expect(net.events.some((event) => event.peer === "dns-server"), "DHCP DNS queried");
    expect(!net.events.some((event) => event.peer === "dns-gateway"), "gateway not queried when DHCP DNS answers");
    console.log("netlib: resolve prefers DHCP DNS ok");
  }
  {
    const { guest, net, run } = runScenario("resolve-fallback", {
      op: 10,
      slots: { 1: 2000, 2: 9, 3: 400 },
      text1: "peer.test",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      peer: { dnsSilentServer: true, dhcpDns: true },
    });
    await run();
    expectStatus(guest, 20, 0, "resolve fallback init");
    expectStatus(guest, 60, 0, "resolve fallback status");
    console.log("netlib: DNS fallback after configured DNS silence ok");
  }
  {
    /* A DNS server outside the guest's /24 must be reached through the gateway:
       ARP asks for the gateway, while the IPv4/UDP destination stays 8.8.8.8. */
    const { guest, net, run } = runScenario("resolve-offlink-dns", {
      op: 10,
      slots: { 1: 2000, 2: 9, 3: 1000 },
      text1: "peer.test",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\ndns=8.8.8.8\n",
    });
    await run();
    expectStatus(guest, 20, 0, "offlink dns init");
    expectStatus(guest, 60, 0, "offlink dns resolve");
    assert.equal(Number(slot(guest, 61)), peerIp, "offlink dns address");
    expect(net.events.some((event) => event.peer === "arp" && event.ip === peerIp), "offlink DNS must ARP gateway");
    expect(!net.events.some((event) => event.peer === "arp" && event.ip === publicDnsIp), "offlink DNS must not ARP public DNS");
    const query = net.frames.find((entry) => entry.direction === "guest->peer"
      && entry.frame.length >= 42 && get16(entry.frame, 12) === 0x0800
      && entry.frame[23] === 17 && get16(entry.frame, 36) === 53
      && get32(entry.frame, 30) === publicDnsIp);
    expect(query !== undefined, "offlink DNS query frame");
    assert.deepEqual(Array.from(query.frame.subarray(0, 6)), [0x20, 0, 0, 0, 0, 1], "offlink DNS Ethernet dst is gateway MAC");
    console.log("netlib: off-link DNS routes via gateway MAC ok");
  }
  {
    const { guest, net, run } = runScenario("resolve-silent-budget", {
      op: 10,
      slots: { 1: 2000, 2: 9, 3: 60000 },
      text1: "peer.test",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\ndns=10.0.0.51\n",
      peer: { dns: "silent" },
    });
    await run();
    expectStatus(guest, 20, 0, "silent dns init");
    expectStatus(guest, 60, -4, "silent dns timeout");
    assert.equal(Number(slot(guest, 61)), 0, "silent dns leaves ip untouched");
    expect(net.now < 10000, `silent DNS fallback exceeded per-server cap: elapsed=${net.now}`);
    expect(net.events.some((event) => event.peer === "dns-server"), "silent DNS configured server tried");
    expect(net.events.some((event) => event.peer === "dns-gateway"), "silent DNS gateway tried");
    expect(net.events.some((event) => event.peer === "dns-public"), "silent DNS public tried");
    console.log("netlib: silent DNS attempts bounded ok");
  }
  {
    const { guest, run } = runScenario("resolve-unresolved", {
      op: 10,
      slots: { 1: 2000, 2: 9, 3: 600 },
      text1: "missing.x",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      peer: { dnsNoAnswerNames: ["missing.x"] },
    });
    await run();
    expectStatus(guest, 20, 0, "unresolved init");
    expectStatus(guest, 60, -3, "unresolved status");
    assert.equal(Number(slot(guest, 61)), 0, "unresolved leaves ip untouched");
    console.log("netlib: unresolved DNS error -3 ok");
  }

  /* 7. ping single: metadata, payload size/TTL/pattern, duplicate, timeout */
  {
    const pattern = "deadbeef";
    const { guest, net, run } = runScenario("ping-ok", {
      op: 11,
      slots: {
        1: 2000, 2: 8, 3: Buffer.byteLength(pattern), 4: 100, 5: 33, 6: 1000, 7: 0, 8: 500,
      },
      text1: "peer.test",
      text2: pattern,
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      peer: { icmpTtl: 55 },
      rttMs: 20,
    });
    await run();
    expectStatus(guest, 20, 0, "ping init");
    const handle = Number(slot(guest, 21));
    expect(handle > 0, `ping handle ${handle}`);
    expect(Number(slot(guest, 22)) === peerIp, "ping peer IP");
    expect(Number(slot(guest, 23)) === 0, "ping seq 0");
    expect(Number(slot(guest, 24)) === 1, "ping poll1 ret");
    const first = decodeReply(guest, 25);
    expect(first.status === 1 && first.seq === 0 && first.bytes === 100 && first.ttl === 55
      && first.peerIp === peerIp && first.rttMs === 20 && first.recvMs - first.sendMs === 20,
      `ping reply ${JSON.stringify(first)}`);
    expect(Number(slot(guest, 33)) === 0 && Number(slot(guest, 34)) === -1, "ping outstanding after reply");
    const statsRet = Number(slot(guest, 44));
    expect(statsRet === 0 && Number(slot(guest, 45)) === 1 && Number(slot(guest, 46)) === 1
      && Number(slot(guest, 47)) === 0 && Number(slot(guest, 48)) === 0
      && Number(slot(guest, 52)) === 20 && Number(slot(guest, 53)) === 20 && Number(slot(guest, 54)) === 20,
      `ping stats ${[...Array(11)].map((_, i) => Number(slot(guest, 45 + i))).join(",")}`);
    const icmpRequest = guest.frames.find((frame) => get16(frame, 12) === 0x0800 && frame[23] === 1 && frame[34] === 8);
    expect(icmpRequest !== undefined, "ICMP request frame captured");
    expect(icmpRequest[22] === 33, `ping request TTL ${icmpRequest[22]}`);
    assert.equal(get16(icmpRequest, 16), 128, "ping IP total length");
    const payload = Buffer.from(icmpRequest.subarray(42, 42 + 100));
    for (let i = 0; i < 100; i += 1) {
      assert.equal(payload[i], [0xde, 0xad, 0xbe, 0xef][i % 4], `ping pattern byte ${i}`);
    }
    console.log("netlib: ping per-packet metadata/payload/pattern/ttl/rtt/stats ok");
  }
  {
    const { guest, run } = runScenario("ping-duplicate", {
      op: 11,
      slots: { 1: 2000, 2: 8, 3: 0, 4: 16, 5: 64, 6: 1000, 7: 0, 8: 500 },
      text1: "peer.test",
      text2: "",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      peer: { icmpDuplicateDelayMs: 10 },
      rttMs: 20,
    });
    await run();
    expectStatus(guest, 20, 0, "dup init");
    expect(Number(slot(guest, 24)) === 1, "dup poll1 ret");
    const first = decodeReply(guest, 25);
    expect(first.status === 1, `dup first status ${first.status}`);
    expect(Number(slot(guest, 35)) === 1, "dup poll2 ret");
    const second = decodeReply(guest, 36);
    expect(second.status === 2 && second.seq === 0, `dup second ${JSON.stringify(second)}`);
    expect(Number(slot(guest, 47)) === 1, "dup stats duplicates");
    console.log("netlib: ping duplicate metadata ok");
  }
  {
    const { guest, run } = runScenario("ping-timeout", {
      op: 11,
      slots: { 1: 2000, 2: 8, 3: 0, 4: 56, 5: 64, 6: 120, 7: 0, 8: 500 },
      text1: "peer.test",
      text2: "",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      peer: { icmpSilent: true },
    });
    await run();
    expectStatus(guest, 20, 0, "timeout init");
    expect(Number(slot(guest, 24)) === 1, "timeout poll ret");
    const first = decodeReply(guest, 25);
    expect(first.status === 3 && first.seq === 0 && first.rttMs === 0 && first.peerIp === peerIp,
      `timeout reply ${JSON.stringify(first)}`);
    expect(first.recvMs - first.sendMs === 120, `timeout deadline ${first.recvMs - first.sendMs}`);
    expect(Number(slot(guest, 48)) === 1, "timeout stats");
    expect(Number(slot(guest, 33)) === 0, "timeout outstanding cleared");
    console.log("netlib: ping timeout per-packet deadline ok");
  }
  {
    const { guest, run } = runScenario("ping-outstanding", {
      op: 12,
      slots: { 1: 2000, 2: 8, 3: 0, 4: 32, 5: 64, 6: 1000, 7: 0 },
      text1: "peer.test",
      text2: "",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      rttMs: 20,
    });
    await run();
    expectStatus(guest, 20, 0, "outstanding init");
    const handle = Number(slot(guest, 21));
    expect(handle > 0, "outstanding handle");
    expect(Number(slot(guest, 23)) === 0 && Number(slot(guest, 24)) === 1, "two seqs");
    expect(Number(slot(guest, 25)) === 2 && Number(slot(guest, 26)) === 0, "outstanding count/oldest");
    expect(Number(slot(guest, 27)) === 1 && Number(slot(guest, 36)) === 1, "two poll rets");
    const r1 = decodeReply(guest, 28);
    const r2 = decodeReply(guest, 37);
    expect(r1.status === 1 && r2.status === 1 && r1.seq === 0 && r2.seq === 1, "two replies");
    expect(Number(slot(guest, 45)) === 0, "outstanding cleared");
    expect(Number(slot(guest, 46)) === 2 && Number(slot(guest, 47)) === 2, "ping stats two received");
    console.log("netlib: ping multiple outstanding/-O support ok");
  }
  {
    const { guest, run } = runScenario("ping-unresolved", {
      op: 11,
      slots: { 1: 2000, 2: 12, 3: 0, 4: 56, 5: 64, 6: 500, 7: 0, 8: 500 },
      text1: "missing.host",
      text2: "",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      peer: { dnsNoAnswerNames: ["missing.host"] },
    });
    await run();
    expectStatus(guest, 20, 0, "ping unresolved init");
    expect(Number(slot(guest, 21)) === -3, `ping unresolved handle ${slot(guest, 21)}`);
    console.log("netlib: ping unresolved target error ok");
  }

  /* 8. TCP echo (hostname resolution + send/recv/close) */
  {
    const { guest, net, run } = runScenario("tcp-echo", {
      op: 13,
      slots: { 1: 2000, 2: 8, 3: 7000, 4: 1000 },
      text1: "peer.test",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      rttMs: 10,
    });
    await run();
    expectStatus(guest, 20, 0, "tcp init");
    const handle = Number(slot(guest, 21));
    expect(handle > 0, `tcp handle ${handle}`);
    expect(Number(slot(guest, 22)) === 0, "tcp send");
    expect(Number(slot(guest, 23)) === 10, "tcp recv len");
    expect(Number(slot(guest, 24)) === 0, "tcp close");
    assert.equal(Buffer.from(readBytes(guest.memory, recvAddress(), 10)).toString("ascii"), "hello-tcp!", "tcp echo payload");
    const syn = net.frames.find((entry) => entry.direction === "guest->peer"
      && entry.frame.length >= 54 && get16(entry.frame, 12) === 0x0800
      && entry.frame[23] === 6 && (entry.frame[47] & 0x12) === 0x02);
    expect(syn !== undefined, "TCP SYN frame");
    const localPort = get16(syn.frame, 34);
    const iss = get32(syn.frame, 38);
    expect(localPort >= 20000 && localPort < 32000, `TCP ephemeral port range ${localPort}`);
    expect(localPort !== 49152 && iss !== 4096 + 7000, "TCP client must not reuse fixed port/ISS");
    console.log("netlib: TCP connect/resolve/send/recv/close ok");
  }

  /* 9. UDP echo and timeout */
  {
    const { guest, net, run } = runScenario("udp-echo", {
      op: 14,
      slots: { 1: 2000, 2: 8, 3: 1000 },
      text1: "peer.test",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      rttMs: 10,
    });
    await run();
    expectStatus(guest, 20, 0, "udp init");
    expect(Number(slot(guest, 21)) === 0, "udp send");
    expect(Number(slot(guest, 22)) === 9, "udp recv len");
    expect(Number(slot(guest, 23)) === peerIp && Number(slot(guest, 24)) === 7, "udp source metadata");
    assert.equal(Buffer.from(readBytes(guest.memory, recvAddress(), 9)).toString("ascii"), "udp-hello", "udp payload");
    console.log("netlib: UDP send/recv/source metadata ok");
  }
  {
    const externalIp = 10 * 16777216 + 9 * 65536 + 9 * 256 + 9; // 10.9.9.9, off the guest's /24
    const { guest, net, run } = runScenario("udp-offlink", {
      op: 14,
      slots: { 1: 2000, 2: 8, 3: 1000 },
      text1: "10.9.9.9",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "offlink udp init");
    expect(Number(slot(guest, 21)) === 0, "offlink udp send");
    expect(Number(slot(guest, 22)) === 9, "offlink udp recv len");
    expect(Number(slot(guest, 23)) === externalIp && Number(slot(guest, 24)) === 7,
      `offlink udp source metadata src=${slot(guest, 23)} port=${slot(guest, 24)} got=${slot(guest, 22)}`);
    expect(net.events.some((event) => event.peer === "arp" && event.ip === peerIp), "offlink UDP must ARP gateway");
    expect(!net.events.some((event) => event.peer === "arp" && event.ip === externalIp), "offlink UDP must not ARP external IP");
    const frame = net.frames.find((entry) => entry.direction === "guest->peer"
      && entry.frame.length >= 42 && get16(entry.frame, 12) === 0x0800
      && entry.frame[23] === 17 && get16(entry.frame, 36) === 7
      && get32(entry.frame, 30) === externalIp);
    expect(frame !== undefined, "offlink UDP frame");
    assert.deepEqual(Array.from(frame.frame.subarray(0, 6)), [0x20, 0, 0, 0, 0, 1], "offlink UDP Ethernet dst is gateway MAC");
    assert.equal(get32(frame.frame, 30), externalIp, "offlink UDP IPv4 destination unchanged");
    console.log("netlib: off-link UDP routes via gateway MAC ok");
  }
  {
    const { guest, run } = runScenario("udp-timeout", {
      op: 14,
      slots: { 1: 2000, 2: 8, 3: 150 },
      text1: "peer.test",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      peer: { udpReply: false },
    });
    await run();
    expectStatus(guest, 20, 0, "udp timeout init");
    expect(Number(slot(guest, 21)) === 0, "udp timeout send");
    expect(Number(slot(guest, 22)) === -4, "udp timeout recv");
    console.log("netlib: UDP recv timeout error ok");
  }

  /* 10. HTTP GET/POST/headers/Bearer/chunked/404/streaming */
  {
    const { guest, net, run } = runScenario("http-get", {
      op: 16,
      slots: { 1: 2000, 2: 27, 3: 0, 4: 2000, 5: 0 },
      text1: "http://peer.test:8080/index",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      rttMs: 10,
    });
    await run();
    expectStatus(guest, 20, 0, "http init");
    expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 22)) === 200, "http status");
    expect(Number(slot(guest, 23)) === 5 && Number(slot(guest, 24)) === 0, "http body len");
    expect(Number(slot(guest, 25)) === peerIp && Number(slot(guest, 26)) === 8080, "http peer result");
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 5)).toString("ascii"), "hello", "http body");
    const req = net.requests[0];
    expect(req !== undefined && req.method === "GET" && req.url === "/index", "http request line");
    assert.equal(req.headers.host, "peer.test:8080", "http Host header");
    assert.equal(req.headers.authorization, "Bearer secret-token", "http Bearer auth");
    assert.equal(req.headers["x-test"], "netlib", "http extra header");
    console.log("netlib: HTTP GET/status/body/headers/Bearer ok");
  }
  {
    const body = "a=1&b=two";
    const { guest, net, run } = runScenario("http-post", {
      op: 16,
      slots: { 1: 2000, 2: 26, 3: Buffer.byteLength(body), 4: 2000, 5: 1 },
      text1: "http://peer.test:8080/echo",
      text2: body,
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "http post init");
    expect(Number(slot(guest, 21)) === 200, "http post status");
    expect(Number(slot(guest, 23)) === 5, `http post echo len ${slot(guest, 23)}`);
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 5)).toString("ascii"), "len=9", "http post response");
    const req = net.requests[0];
    expect(req !== undefined && req.method === "POST" && req.body === body, "http post body");
    console.log("netlib: HTTP POST/body ok");
  }
  {
    const { guest, net, run } = runScenario("http-chunked", {
      op: 16,
      slots: { 1: 2000, 2: 29, 3: 0, 4: 2000, 5: 0 },
      text1: "http://peer.test:8080/chunked",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "http chunked init");
    expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 23)) === 11, `http chunked len ${slot(guest, 23)}`);
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 11)).toString("ascii"), "hello world", "http chunked body");
    console.log("netlib: HTTP chunked response ok");
  }
  {
    const { guest, net, run } = runScenario("http-missing", {
      op: 16,
      slots: { 1: 2000, 2: 29, 3: 0, 4: 2000, 5: 0 },
      text1: "http://peer.test:8080/missing",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "http 404 init");
    expect(Number(slot(guest, 21)) === 404 && Number(slot(guest, 22)) === 404 && Number(slot(guest, 23)) === 4, "http 404 result");
    console.log("netlib: HTTP 404 response status ok");
  }
  {
    const { guest, net, run } = runScenario("http-stream", {
      op: 18,
      slots: { 1: 2000, 2: 27, 3: 2000 },
      text1: "http://peer.test:8080/index",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "http stream init");
    expect(Number(slot(guest, 21)) > 0 && Number(slot(guest, 22)) === 200, "http stream open");
    expect(Number(slot(guest, 23)) === 3 && Number(slot(guest, 24)) === 2 && Number(slot(guest, 25)) === 0,
      `http stream chunks ${slot(guest, 23)},${slot(guest, 24)},${slot(guest, 25)}`);
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 5)).toString("ascii"), "hello", "http stream body");
    console.log("netlib: HTTP streaming read with pending leftovers ok");
  }
  {
    const { guest, run } = runScenario("http-exact-fit", {
      op: 16,
      slots: { 1: 2000, 2: 27, 3: 0, 4: 2000, 5: 0, 6: 5 },
      text1: "http://peer.test:8080/index",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "http exact fit init");
    expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 23)) === 5 && Number(slot(guest, 24)) === 0,
      `http exact fit ${slot(guest, 21)},${slot(guest, 23)},${slot(guest, 24)}`);
    console.log("netlib: HTTP exact-fit capacity not marked truncated ok");
  }
  {
    const { guest, run } = runScenario("http-truncated", {
      op: 16,
      slots: { 1: 2000, 2: 27, 3: 0, 4: 2000, 5: 0, 6: 4 },
      text1: "http://peer.test:8080/index",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "http truncated init");
    expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 23)) === 4 && Number(slot(guest, 24)) === 1,
      `http truncated ${slot(guest, 21)},${slot(guest, 23)},${slot(guest, 24)}`);
    console.log("netlib: HTTP body truncation metadata ok");
  }
  {
    const { guest, run } = runScenario("http-bad-url", {
      op: 16,
      slots: { 1: 2000, 2: 15, 3: 0, 4: 500, 5: 0 },
      text1: "ftp://peer.test",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "http bad url init");
    expect(Number(slot(guest, 21)) === -7 && Number(slot(guest, 22)) === -7, "http bad url error");
    console.log("netlib: HTTP invalid URL error ok");
  }

  /* 11. HTTPS GET/POST/chunked/streaming */
  {
    const { guest, net, run } = runScenario("https-get", {
      op: 17,
      slots: { 1: 2000, 2: 25, 3: 0, 4: 4000, 5: 0, 7: 1 },
      files: netlibTlsFiles,
      text1: "https://server.test/index",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      rttMs: 10,
    });
    await run();
    expectStatus(guest, 20, 0, "https init");
    expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 22)) === 200, `https status ${slot(guest, 21)}`);
    expect(Number(slot(guest, 23)) === 5 && Number(slot(guest, 24)) === 0, `https body len ${slot(guest, 23)}`);
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 5)).toString("ascii"), "hello", "https body");
    const req = net.requests[0];
    expect(req !== undefined && req.tls === true, "https TLS request");
    assert.equal(req.headers.authorization, "Bearer secret-token", "https Bearer auth");
    assert.equal(req.headers["x-test"], "netlib", "https extra header");
    console.log("netlib: HTTPS GET/status/body/headers/Bearer ok");
  }
  {
    const body = "tls-post-body";
    const { guest, net, run } = runScenario("https-post", {
      op: 17,
      slots: { 1: 2000, 2: 24, 3: Buffer.byteLength(body), 4: 4000, 5: 1, 7: 1 },
      files: netlibTlsFiles,
      text1: "https://server.test/echo",
      text2: body,
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      rttMs: 10,
    });
    await run();
    expectStatus(guest, 20, 0, "https post init");
    expect(Number(slot(guest, 21)) === 200, `https post status ${slot(guest, 21)}`);
    expect(Number(slot(guest, 23)) === 6, `https post len ${slot(guest, 23)}`);
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 6)).toString("ascii"), "len=13", "https post response");
    assert.equal(net.requests[0]?.body, body, "https post body");
    console.log("netlib: HTTPS POST/body ok");
  }
  {
    const { guest, net, run } = runScenario("https-chunked", {
      op: 17,
      slots: { 1: 2000, 2: 27, 3: 0, 4: 4000, 5: 0, 7: 1 },
      files: netlibTlsFiles,
      text1: "https://server.test/chunked",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      rttMs: 10,
    });
    await run();
    expectStatus(guest, 20, 0, "https chunked init");
    expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 23)) === 11, `https chunked len ${slot(guest, 23)}`);
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 11)).toString("ascii"), "hello world", "https chunked body");
    console.log("netlib: HTTPS chunked response ok");
  }
  {
    const { guest, run } = runScenario("https-stream", {
      op: 19,
      slots: { 1: 2000, 2: 25, 3: 4000, 7: 1 },
      files: netlibTlsFiles,
      text1: "https://server.test/index",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
      rttMs: 10,
    });
    await run();
    expectStatus(guest, 20, 0, "https stream init");
    expect(Number(slot(guest, 21)) > 0 && Number(slot(guest, 22)) === 200, "https stream open");
    expect(Number(slot(guest, 23)) === 3 && Number(slot(guest, 24)) === 2 && Number(slot(guest, 25)) === 0,
      `https stream chunks ${slot(guest, 23)},${slot(guest, 24)},${slot(guest, 25)}`);
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 5)).toString("ascii"), "hello", "https stream body");
    console.log("netlib: HTTPS streaming read with pending leftovers ok");
  }

  for (const [op, api] of [[17, "httpsRequest"], [19, "httpsOpen"]]) {
    for (const [reason, host, files] of [
      ["no trust configured", "server.test", undefined],
      ["untrusted issuer", "server.test", { "/netlib-ca.pem": ca2Pem() }],
      ["wrong hostname", "wrong.test", netlibTlsFiles],
    ]) {
      const url = `https://${host}/index`;
      const { guest, net, run } = runScenario(`${api}: ${reason}`, {
        op, text1: url, rttMs: 10,
        config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
        slots: { 1: 2000, 2: url.length, 3: op === 19 ? 4000 : 0, 4: 4000, 7: files ? 1 : 0 },
        files,
      });
      await run();
      expectStatus(guest, 20, 0, `${api}: initialized`);
      expectStatus(guest, 21, -13, `${api}: ${reason}`);
      expectStatus(guest, 22, -13, `${api}: ${reason} result`);
      assert.equal(net.requests.length, 0, `${api}: no HTTP bytes sent to the unverified peer`);
    }
  }
  console.log("netlib: simple HTTPS rejects missing trust, wrong issuer and wrong hostname by default");

  /* 12. explicit useStatic / useVirtualNamed / useUdp / useDhcp APIs */
  {
    const { guest, run } = runScenario("use-static", {
      op: 2,
      slots: { 1: 0, 2: Number(clientMac), 3: clientIp, 4: 24, 5: peerIp, 6: dhcpDnsIp },
      config: "",
    });
    await run();
    expectStatus(guest, 20, 0, "useStatic");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 0 && state.ip === clientIp && state.dns === dhcpDnsIp, "useStatic state");
  }
  {
    const { guest, net, run } = runScenario("use-virtual-named", {
      op: 5,
      slots: { 1: 3, 2: Number(clientMac), 3: clientIp, 4: 24, 5: peerIp, 6: 0 },
      text1: "lab",
      config: "",
    });
    await run();
    expectStatus(guest, 20, 0, "useVirtualNamed");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 0 && state.ip === clientIp, "useVirtualNamed state");
    expect(net.events.some((event) => event.peer === "config" && event.text === "virtual:lab"), "virtual:lab configureText");
  }
  {
    const { guest, run } = runScenario("use-udp", {
      op: 4,
      slots: { 1: 167772161, 2: 9000, 3: Number(clientMac), 4: clientIp, 5: 24, 6: peerIp, 7: 0 },
      config: "",
    });
    await run();
    expectStatus(guest, 20, 0, "useUdp");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 2 && state.ip === clientIp, "useUdp state");
  }
  {
    const { guest, net, run } = runScenario("use-dhcp", {
      op: 3,
      slots: { 1: 0, 2: Number(clientMac), 3: 1000 },
      config: "",
    });
    await run();
    expectStatus(guest, 20, 0, "useDhcp");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.ip === offeredIp && state.dhcp === 1 && state.dns === dhcpDnsIp, "useDhcp state");
  }
  {
    const { guest, net, run } = runScenario("use-loopback", {
      op: 2,
      slots: { 1: 1, 2: Number(clientMac), 3: clientIp, 4: 24, 5: peerIp, 6: 0 },
      config: "",
    });
    await run();
    expectStatus(guest, 20, 0, "useStatic loopback");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 1 && state.ip === clientIp, "useStatic loopback state");
  }
  {
    const { guest, net, run } = runScenario("use-dhcp-named", {
      op: 6,
      slots: { 1: 3, 2: Number(clientMac), 3: 1000 },
      text1: "lab",
      config: "",
    });
    await run();
    expectStatus(guest, 20, 0, "useDhcpNamed");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.ip === offeredIp && state.dhcp === 1 && state.dns === dhcpDnsIp, "useDhcpNamed state");
    expect(net.events.some((event) => event.peer === "config" && event.text === "virtual:lab"), "useDhcpNamed virtual:lab configureText");
  }
  {
    const { guest, net, run } = runScenario("use-radio", {
      op: 7,
      slots: { 1: 1000 },
      config: "",
      peer: { stationMac: 0x021122334477n },
    });
    await run();
    expectStatus(guest, 20, 0, "useRadio");
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 3 && state.mac === Number(0x021122334477n)
      && state.ip === offeredIp && state.dhcp === 1 && state.dns === dhcpDnsIp, `useRadio state ${JSON.stringify(state)}`);
    expect(net.events.some((event) => event.peer === "config" && event.text === "radio:link"), "useRadio station link");
    expect(net.events.some((event) => event.peer === "dhcp-offer"), "useRadio DHCP");
  }

  /* 12b. error/edge paths: snapshot before start, invalid config stage, ping too large, ping options. */
  {
    const { guest, run } = runScenario("snapshot-not-ready", { op: 30, config: "" });
    await run();
    expect(Number(slot(guest, 21)) === -2, `snapshot not ready ${slot(guest, 21)}`);
    const state = decodeState(guest, 21); // slot21 is snapshot return; decode shifted intentionally below
    expect(Number(slot(guest, 22)) === 0 && Number(slot(guest, 23)) === 0 && Number(slot(guest, 31)) === 0,
      `not ready raw state ${Number(slot(guest, 22))},${Number(slot(guest, 23))},${Number(slot(guest, 31))}`);
    void state;
  }
  {
    const { guest, run } = runScenario("bad-config", {
      op: 1,
      slots: { 1: 1000 },
      config: "wire=bogus\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\n",
    });
    await run();
    expectStatus(guest, 20, -7, "invalid config status");
    const state = decodeState(guest, 21);
    expect(state.ok === 0 && state.status === -7 && state.stage === 1, `invalid config state ${JSON.stringify(state)}`);
  }
  {
    const { guest, run } = runScenario("ping-too-large", {
      op: 11,
      slots: { 1: 2000, 2: 8, 3: 0, 4: 1473, 5: 64, 6: 500, 7: 0, 8: 500 },
      text1: "peer.test",
      text2: "",
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    await run();
    expectStatus(guest, 20, 0, "ping too large init");
    expect(Number(slot(guest, 21)) === -6, `ping too large handle ${slot(guest, 21)}`);
  }

  /* 13. performance: event-driven ping loop must not busy-wait or quantize to 100ms. */
  {
    const { guest, net, run } = runScenario("ping-performance", {
      op: 20,
      slots: { 1: 2000, 2: 32 },
      config: "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n",
    });
    const started = performance.now();
    await run();
    const elapsed = performance.now() - started;
    expectStatus(guest, 20, 0, "perf init");
    expect(Number(slot(guest, 21)) > 0, "perf ping handle");
    expect(Number(slot(guest, 23)) === 32 && Number(slot(guest, 24)) === 0, "perf 32 pings ok");
    expect(Number(slot(guest, 25)) === 0, "perf ping close");
    assert.equal(net.now, 0, "zero-RTT pings must complete at virtual time 0");
    assert.ok(elapsed < 10000, `32 event-driven pings took ${Math.round(elapsed)}ms`);
    console.log(`netlib: performance 32 event-driven pings in ${Math.round(elapsed)}ms virtual=${net.now}ms ok`);
  }

  console.log("netlib-e2e: config/radio DHCP/DNS/resolve/ping/TCP/UDP/HTTP/HTTPS/performance ok");
}

try {
  await main();
} finally {
  removeScratch(scratch);
}
