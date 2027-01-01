/* netlib-http2: real ZCP3 guest with an in-process Ethernet peer. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { makeScratch, removeScratch, expect } from "./curl-harness.mjs";
import { compileProbe, netlibTlsFiles, netlibTlsIdentity, newProbeMemory, probeBase, readBytes, readI64, runProbe, writeBytes, writeI64 } from "./fixtures/netlib-probe.mjs";

const scratch = makeScratch("netlib-http2-");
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
const probeSource = readFileSync(new URL("./fixtures/netlib-http2-probe.obr", import.meta.url), "utf8");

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

function parseChunkedRequest(buffer, start) {
  let at = start;
  const parts = [];
  for (;;) {
    const lineEnd = buffer.indexOf("\r\n", at);
    if (lineEnd < 0) return null;
    const line = buffer.subarray(at, lineEnd).toString("ascii");
    const semi = line.indexOf(";");
    const size = parseInt(semi >= 0 ? line.slice(0, semi) : line, 16);
    if (!Number.isFinite(size) || size < 0) return null;
    at = lineEnd + 2;
    if (size === 0) {
      for (;;) {
        const end = buffer.indexOf("\r\n", at);
        if (end < 0) return null;
        if (end === at) {
          at = end + 2;
          return { body: Buffer.concat(parts).toString("utf8"), next: at };
        }
        at = end + 2;
      }
    }
    if (buffer.length < at + size + 2) return null;
    parts.push(buffer.subarray(at, at + size));
    at += size + 2;
  }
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
      const headerList = [];
      let contentLength = 0;
      let chunked = false;
      for (let index = 1; index < lines.length; index += 1) {
        const colon = lines[index].indexOf(":");
        if (colon <= 0) continue;
        const rawName = lines[index].slice(0, colon).trim();
        const name = rawName.toLowerCase();
        const value = lines[index].slice(colon + 1).trim();
        headerList.push([rawName, value]);
        headers[name] = value;
        if (name === "content-length") contentLength = Number(value) || 0;
        if (name === "transfer-encoding" && value.toLowerCase().includes("chunked")) chunked = true;
      }
      if (method === "CONNECT") {
        const request = { method, url, headers, headerList, body: "", tls: false };
        this.net.requests.push(request);
        this.net.events.push({ at: this.net.now, peer: "http-CONNECT", url });
        conn.httpBuffer = conn.httpBuffer.subarray(headerEnd + 4);
        this.writeApp(conn, "HTTP/1.1 200 Connection established\r\n\r\n");
        this.startTls(conn);
        return;
      }
      let body = "";
      let consumed = headerEnd + 4;
      if (chunked) {
        const parsed = parseChunkedRequest(conn.httpBuffer, headerEnd + 4);
        if (parsed === null) return;
        body = parsed.body;
        consumed = parsed.next;
      } else {
        if (conn.httpBuffer.length < headerEnd + 4 + contentLength) return;
        body = conn.httpBuffer.subarray(headerEnd + 4, headerEnd + 4 + contentLength).toString("utf8");
      }
      conn.httpBuffer = conn.httpBuffer.subarray(consumed);
      const request = { method, url, headers, headerList, body, tls: conn.tlsSocket !== null };
      this.net.requests.push(request);
      this.net.events.push({ at: this.net.now, peer: `http-${method}`, url });
      this.respond(conn, request);
    }
  }
  respond(conn, request) {
    const actions = (this.net.responder !== null && this.net.responder !== undefined) ? this.net.responder(request, conn) : defaultResponder(request);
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

function httpReply(status, reason, body, headers = [], options = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body ?? "", "utf8");
  const lines = [`HTTP/1.1 ${status} ${reason}`];
  if (options.contentLength !== false) lines.push(`Content-Length: ${payload.length}`);
  if (options.chunked === true) lines.push("Transfer-Encoding: chunked");
  lines.push("Connection: close");
  for (const [name, value] of headers) lines.push(`${name}: ${value}`);
  return Buffer.concat([Buffer.from(lines.join("\r\n") + "\r\n\r\n", "ascii"), payload]);
}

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
      omitDefaultCa: true, files: netlibTlsFiles,
      setupPeer(network, process) {
        network.onFrame = handleGuestFrame;
        if (options.tcp !== false) network.tcpPeer = new PeerTcp(network, process);
      },
    });
    guest.frames = result.guest.frames;
  } };
}
function slot(guest, index) { return readI64(guest.memory, probeSlot(index)); }
function expectSlot(guest, index, expected, label) {
  assert.equal(Number(slot(guest, index)), expected, `${label}: slot ${index} = ${slot(guest, index)}`);
}
function outText(guest, offset, length) {
  return Buffer.from(readBytes(guest.memory, outAddress() + BigInt(offset), length)).toString("utf8");
}
function recvText(guest, offset, length) {
  return Buffer.from(readBytes(guest.memory, recvAddress() + BigInt(offset), length)).toString("utf8");
}

async function main() {
  probeImage = compileProbe(probeSource, scratch);

  /* 1. options, api version, validation, >16KiB header queue */
  {
    const { guest, net, run } = runScenario("v2-options", { op: 42 });
    await run();
    expectSlot(guest, 50, 0, "options init");
    expectSlot(guest, 10, 3, "apiVersion");
    expectSlot(guest, 11, 0, "set verify 0");
    expectSlot(guest, 12, 0, "set verify 1");
    expectSlot(guest, 13, -7, "invalid verify value");
    expectSlot(guest, 14, -7, "unknown long option");
    expectSlot(guest, 15, 0, "set proxy");
    expectSlot(guest, 16, -7, "unknown text option");
    expectSlot(guest, 17, -7, "setOption proxy rejected");
    expectSlot(guest, 18, 0, "set ca bundle");
    expectSlot(guest, 19, 0, "clear proxy");
    expectSlot(guest, 20, 0, "clear ca");
    expectSlot(guest, 21, 0, "set proxy auth");
    expectSlot(guest, 22, 0, "clear proxy auth");
    expectSlot(guest, 23, -7, "bad method token");
    expectSlot(guest, 24, -7, "bad url scheme");
    expectSlot(guest, 25, -7, "header CRLF rejected");
    expectSlot(guest, 26, -7, "header name space rejected");
    expectSlot(guest, 27, 0, "20x900B header queue accepted");
    expectSlot(guest, 28, -6, "oversized header queue rejected");
    void net;
    console.log("netlib-http2: api/options/errors/dynamic header queue ok");
  }

  /* 2. generic methods, headers, 1xx skip, large response capacity */
  {
    const body = "put-body";
    const { guest, net, run } = runScenario("v2-put", {
      op: 40,
      slots: { 1: 28, 2: 3, 3: Buffer.byteLength(body), 4: 2000, 5: 4096, 6: 1, 7: 1, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/headers",
      text2: "PUT",
      text3: body,
      responder(request) {
        return [{ data: Buffer.concat([
          Buffer.from("HTTP/1.1 103 Early Hints\r\nLink: </a>; rel=preload\r\n\r\n", "ascii"),
          httpReply(200, "OK", "ok-put", [
            ["Set-Cookie", "a=1; Path=/"],
            ["X-Dup", "first"],
            ["X-Order", "one"],
            ["Set-Cookie", "b=2; Path=/"],
            ["X-Dup", "second"],
          ]),
        ]), end: true }];
      },
    });
    await run();
    expectSlot(guest, 50, 0, "put init");
    assert.ok(Number(slot(guest, 10)) > 0, "put handle");
    expectSlot(guest, 11, 200, "put out status");
    expectSlot(guest, 16, 200, "put httpStatus");
    expectSlot(guest, 17, 7, "put header count (CL+Conn+5)");
    expectSlot(guest, 18, 11, "Set-Cookie len");
    assert.equal(recvText(guest, 0, 11), "a=1; Path=/", "Set-Cookie value");
    expectSlot(guest, 19, 5, "X-Dup first len");
    assert.equal(recvText(guest, 256, 5), "first", "X-Dup first value");
    expectSlot(guest, 20, -14, "absent header ErrNotFound");
    expectSlot(guest, 21, -6, "small capacity ErrTooLarge");
    expectSlot(guest, 22, 14, "headerName 0 len"); // Content-Length
    assert.equal(recvText(guest, 1024, 14), "Content-Length", "headerName 0 original name");
    expectSlot(guest, 23, 1, "headerValue 0 len");
    assert.equal(recvText(guest, 1280, 1), "6", "headerValue 0");
    expectSlot(guest, 24, -7, "headerName bad index");
    expectSlot(guest, 25, 6, "put body total");
    assert.equal(outText(guest, 0, 6), "ok-put", "put response body");
    expectSlot(guest, 26, 0, "put read eof");
    expectSlot(guest, 27, 0, "put close");
    const req = net.requests[0];
    assert.equal(req.method, "PUT");
    assert.equal(req.url, "/headers");
    assert.equal(req.headers.host, "10.0.0.1:8080");
    assert.equal(req.headers.authorization, "Bearer secret-token");
    assert.equal(req.headers["x-test"], "netlib");
    assert.equal(req.headers["content-length"], "8");
    assert.equal(req.headers.connection, "close");
    assert.equal(req.body, body);
    console.log("netlib-http2: PUT/1xx/header preservation/accessors ok");
  }

  /* 3. 16KiB+ request headers actually sent */
  {
    const { guest, net, run } = runScenario("v2-big-headers", {
      op: 40,
      slots: { 1: 27, 2: 3, 3: 0, 4: 2000, 5: 1024, 6: 2, 7: 0, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/big",
      text2: "GET",
      responder(request) {
        const big = request.headerList.filter(([name]) => name.toLowerCase() === "x-big");
        const total = big.reduce((sum, [, value]) => sum + value.length, 0);
        return [{ data: httpReply(200, "OK", `n=${big.length};sum=${total}`), end: true }];
      },
    });
    await run();
    expectSlot(guest, 53, 0, "big header queue status");
    expectSlot(guest, 11, 200, "big headers status");
    expectSlot(guest, 25, 14, "big headers response len");
    assert.equal(outText(guest, 0, 14), "n=20;sum=18000", "big header sum");
    assert.equal(net.requests[0].headerList.filter(([name]) => name.toLowerCase() === "x-big").length, 20, "20 big headers on wire");
    console.log("netlib-http2: >16KiB queued request headers sent ok");
  }

  /* 4. chunked response with extensions/trailers, close-delimited, HEAD/204/304 */
  {
    const { guest, net, run } = runScenario("v2-chunked-ext", {
      op: 40,
      slots: { 1: 25, 2: 3, 3: 0, 4: 2000, 5: 4096, 6: 0, 7: 0, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/chunk",
      text2: "GET",
      responder() {
        return [
          { data: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n" },
          { data: "5;foo=bar\r\nhello\r\n" },
          { data: "6\r\n world\r\n" },
          { data: "0\r\nX-Trailer: yes\r\n\r\n", end: true },
        ];
      },
    });
    await run();
    expectSlot(guest, 11, 200, "chunked status");
    expectSlot(guest, 25, 11, "chunked body len");
    assert.equal(outText(guest, 0, 11), "hello world", "chunked body");
    expectSlot(guest, 26, 0, "chunked eof");
    void net;
  }
  {
    const { guest, run } = runScenario("v2-close", {
      op: 40,
      slots: { 1: 26, 2: 3, 3: 0, 4: 2000, 5: 4096, 6: 0, 7: 0, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/close",
      text2: "GET",
      responder() {
        return [
          { data: "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n" },
          { data: "until" },
          { data: "-eof", end: true },
        ];
      },
    });
    await run();
    expectSlot(guest, 11, 200, "close-delimited status");
    expectSlot(guest, 25, 9, "close-delimited body len");
    assert.equal(outText(guest, 0, 9), "until-eof", "close-delimited body");
  }
  {
    const { guest, run } = runScenario("v2-head", {
      op: 40,
      slots: { 1: 26, 2: 4, 3: 0, 4: 2000, 5: 64, 6: 0, 7: 0, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/head",
      text2: "HEAD",
      responder() {
        return [{ data: "HTTP/1.1 200 OK\r\nContent-Length: 123\r\n\r\n", end: true }];
      },
    });
    await run();
    expectSlot(guest, 11, 200, "head status");
    expectSlot(guest, 25, 0, "head body empty");
    expectSlot(guest, 26, 0, "head read eof");
  }
  {
    const { guest, run } = runScenario("v2-204", {
      op: 40,
      slots: { 1: 25, 2: 3, 3: 0, 4: 2000, 5: 64, 6: 0, 7: 0, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/204",
      text2: "GET",
      responder() {
        return [{ data: "HTTP/1.1 204 No Content\r\nContent-Length: 5\r\n\r\n", end: true }];
      },
    });
    await run();
    expectSlot(guest, 11, 204, "204 status");
    expectSlot(guest, 25, 0, "204 body empty");
  }
  {
    const { guest, run } = runScenario("v2-304", {
      op: 40,
      slots: { 1: 25, 2: 3, 3: 0, 4: 2000, 5: 64, 6: 0, 7: 0, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/304",
      text2: "GET",
      responder() {
        return [{ data: "HTTP/1.1 304 Not Modified\r\nContent-Length: 5\r\n\r\n", end: true }];
      },
    });
    await run();
    expectSlot(guest, 11, 304, "304 status");
    expectSlot(guest, 25, 0, "304 body empty");
    console.log("netlib-http2: chunked ext/trailer, close-delimited, HEAD/204/304 ok");
  }

  /* 5. large body with capacity >8192 */
  {
    const payload = "x".repeat(20000);
    const { guest, run } = runScenario("v2-large", {
      op: 40,
      slots: { 1: 25, 2: 3, 3: 0, 4: 4000, 5: 24000, 6: 0, 7: 0, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/large",
      text2: "GET",
      responder() { return [{ data: httpReply(200, "OK", payload), end: true }]; },
    });
    await run();
    expectSlot(guest, 11, 200, "large status");
    expectSlot(guest, 25, 20000, "large body len");
    assert.equal(outText(guest, 0, 20000), payload, "large body content");
  }

  /* 6. streaming upload: Content-Length and chunked */
  {
    const body = "upload-body-0123456789";
    const { guest, net, run } = runScenario("v2-upload-cl", {
      op: 41,
      slots: { 1: 24, 2: 4, 3: Buffer.byteLength(body), 4: 2000, 5: 6, 6: Buffer.byteLength(body), 7: 1, 8: 0, 9: 0 },
      text1: "http://10.0.0.1:8080/echo",
      text2: "POST",
      text3: body,
      responder(request) {
        return [{ data: httpReply(200, "OK", `len=${Buffer.byteLength(request.body)}`), end: true }];
      },
    });
    await run();
    expectSlot(guest, 50, 0, "upload init");
    assert.ok(Number(slot(guest, 10)) > 0, "upload CL handle");
    expectSlot(guest, 11, 0, "upload status before finish");
    expectSlot(guest, 22, 0, "upload httpStatus before finish");
    expectSlot(guest, 14, 0, "all writes ok");
    expectSlot(guest, 21, -6, "overwrite CL rejected");
    expectSlot(guest, 15, 200, "finish status");
    expectSlot(guest, 16, 200, "upload out.status updated");
    expectSlot(guest, 17, 200, "upload httpStatus");
    expectSlot(guest, 18, 6, "upload response len");
    assert.equal(outText(guest, 0, 6), "len=22", "upload echo response");
    assert.equal(net.requests[0].body, body, "upload CL body");
    assert.equal(net.requests[0].headers["x-upload"], "yes", "upload queued header");
  }
  {
    const body = "chunked-body-abcdefghij";
    const { guest, net, run } = runScenario("v2-upload-chunked", {
      op: 41,
      slots: { 1: 24, 2: 3, 3: -1, 4: 2000, 5: 5, 6: Buffer.byteLength(body), 7: 0, 8: 0, 9: 0 },
      text1: "http://10.0.0.1:8080/echo",
      text2: "PUT",
      text3: body,
      responder(request) {
        return [{ data: httpReply(200, "OK", `len=${Buffer.byteLength(request.body)}`), end: true }];
      },
    });
    await run();
    assert.ok(Number(slot(guest, 10)) > 0, "upload chunked handle");
    expectSlot(guest, 14, 0, "chunked writes ok");
    expectSlot(guest, 15, 200, "chunked finish");
    expectSlot(guest, 16, 200, "chunked out.status");
    expectSlot(guest, 18, 6, "chunked response len");
    assert.equal(outText(guest, 0, 6), "len=23", "chunked upload echo");
    assert.equal(net.requests[0].body, body, "chunked upload body");
    assert.equal(net.requests[0].headers["transfer-encoding"].toLowerCase(), "chunked", "chunked request TE");
  }
  {
    const body = "short-body";
    const { guest, run } = runScenario("v2-upload-short", {
      op: 41,
      slots: { 1: 24, 2: 4, 3: Buffer.byteLength(body), 4: 2000, 5: 4, 6: Buffer.byteLength(body), 7: 0, 8: 1, 9: 0 },
      text1: "http://10.0.0.1:8080/echo",
      text2: "POST",
      text3: body,
      responder(request) { return [{ data: httpReply(200, "OK", request.body), end: true }]; },
    });
    await run();
    expectSlot(guest, 15, -7, "short CL finish rejected");
  }
  console.log("netlib-http2: streaming upload Content-Length/chunked ok");

  /* 7. concurrent HTTP handles */
  {
    const payload = "0123456789abcdefghijklmnopqrstuvwxyz";
    const { guest, run } = runScenario("v2-multi", {
      op: 46,
      slots: { 1: 25, 2: 2000 },
      text1: "http://10.0.0.1:8080/multi",
      responder() {
        return [{ data: httpReply(200, "OK", payload), end: true }];
      },
    });
    await run();
    assert.ok(Number(slot(guest, 10)) > 0 && Number(slot(guest, 11)) > 0, "two handles");
    expectSlot(guest, 12, 200, "handle1 status");
    expectSlot(guest, 13, 200, "handle2 status");
    expectSlot(guest, 14, 3, "handle1 first read");
    expectSlot(guest, 15, 3, "handle2 first read");
    expectSlot(guest, 16, payload.length - 3, "handle1 rest");
    expectSlot(guest, 17, 0, "handle1 eof");
    expectSlot(guest, 18, payload.length - 3, "handle2 rest");
    expectSlot(guest, 19, 0, "handle2 eof");
    assert.equal(outText(guest, 0, 3), payload.slice(0, 3), "handle1 first 3");
    assert.equal(outText(guest, 128, 33), payload.slice(3), "handle1 rest");
    assert.equal(recvText(guest, 0, 3), payload.slice(0, 3), "handle2 first 3");
    assert.equal(recvText(guest, 128, 33), payload.slice(3), "handle2 rest");
  }

  /* 8. timeout preserves state and later bytes */
  {
    const { guest, run } = runScenario("v2-slow", {
      op: 47,
      slots: { 1: 22 },
      text1: "http://10.0.0.1:8080/slow",
      responder() {
        return [
          { data: "HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\nhello" },
          { data: " world", delayMs: 500, end: true },
        ];
      },
    });
    await run();
    assert.ok(Number(slot(guest, 10)) > 0, "slow handle");
    expectSlot(guest, 11, 200, "slow status");
    expectSlot(guest, 12, 5, "slow first read");
    assert.equal(outText(guest, 0, 5), "hello", "slow part1");
    expectSlot(guest, 13, -4, "slow timeout");
    expectSlot(guest, 14, 6, "slow later read");
    assert.equal(outText(guest, 1600, 6), " world", "slow part2");
    expectSlot(guest, 15, 0, "slow eof");
    expectSlot(guest, 16, 0, "slow close");
  }

  /* 9. HTTP proxy absolute-form + proxy auth */
  {
    const { guest, net, run } = runScenario("v2-proxy-http", {
      op: 40,
      slots: { 1: 27, 2: 3, 3: 0, 4: 2000, 5: 1024, 6: 0, 7: 0, 8: 1, 9: 1 },
      text1: "http://10.0.0.1:8080/proxy",
      text2: "GET",
      responder() { return [{ data: httpReply(200, "OK", "via-proxy"), end: true }]; },
    });
    await run();
    expectSlot(guest, 51, 0, "set proxy");
    expectSlot(guest, 52, 0, "set proxy auth");
    expectSlot(guest, 11, 200, "proxy http status");
    assert.equal(outText(guest, 0, 9), "via-proxy", "proxy http body");
    const req = net.requests[0];
    assert.equal(req.url, "http://10.0.0.1:8080/proxy", "HTTP proxy absolute-form target");
    assert.equal(req.headers.host, "10.0.0.1:8080", "HTTP proxy Host header");
    assert.equal(req.headers["proxy-authorization"], "Basic dXNlcjpwYXNz", "HTTP proxy auth header");
  }

  /* 10. HTTPS via CONNECT proxy */
  {
    const { guest, net, run } = runScenario("v2-proxy-https", {
      op: 40,
      slots: { 1: 25, 2: 3, 3: 0, 4: 5000, 5: 1024, 6: 0, 7: 0, 8: 1, 9: 1 },
      text1: "https://10.0.0.1/index",
      text2: "GET",
      responder() { return [{ data: httpReply(200, "OK", "https-ok"), end: true }]; },
    });
    await run();
    expectSlot(guest, 11, 200, "proxy https status");
    assert.equal(outText(guest, 0, 8), "https-ok", "proxy https body");
    const connect = net.requests.find((request) => request.method === "CONNECT");
    assert.ok(connect !== undefined, "CONNECT request sent");
    assert.equal(connect.url, "10.0.0.1:443", "CONNECT authority");
    assert.equal(connect.headers["proxy-authorization"], "Basic dXNlcjpwYXNz", "CONNECT proxy auth");
    const inner = net.requests.find((request) => request.method === "GET");
    assert.ok(inner !== undefined && inner.tls === true, "inner HTTPS request after CONNECT");
    assert.equal(inner.url, "/index", "origin-form after CONNECT");
    console.log("netlib-http2: HTTP proxy absolute-form and HTTPS CONNECT ok");
  }

  /* 11. v2 HTTPS direct GET and chunked upload */
  {
    const { guest, net, run } = runScenario("v2-https", {
      op: 40,
      slots: { 1: 24, 2: 3, 3: 0, 4: 6000, 5: 1024, 6: 0, 7: 0, 8: 1, 9: 0 },
      text1: "https://10.0.0.1/index",
      text2: "GET",
      responder() { return [{ data: httpReply(200, "OK", "v2-https"), end: true }]; },
    });
    await run();
    expectSlot(guest, 11, 200, "v2 https status");
    assert.equal(outText(guest, 0, 8), "v2-https", "v2 https body");
    assert.equal(net.requests[0].tls, true, "v2 https TLS");
  }
  {
    const body = "tls-chunk-body";
    const { guest, net, run } = runScenario("v2-https-upload", {
      op: 41,
      slots: { 1: 24, 2: 4, 3: -1, 4: 6000, 5: 4, 6: Buffer.byteLength(body), 7: 0, 8: 0, 9: 0 },
      text1: "https://10.0.0.1/echo",
      text2: "POST",
      text3: body,
      responder(request) { return [{ data: httpReply(200, "OK", `len=${Buffer.byteLength(request.body)}`), end: true }]; },
    });
    await run();
    expectSlot(guest, 15, 200, "https upload finish");
    assert.equal(net.requests[0].body, body, "https chunked upload body");
  }

  console.log("netlib-http2: all v2 HTTP/HTTPS core tests ok");
}

try {
  await main();
} finally {
  removeScratch(scratch);
}
