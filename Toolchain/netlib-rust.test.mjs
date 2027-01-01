/* ZCP3 netlib over a private Rust ZNC2 virtual segment. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { expect, makeScratch, removeScratch } from './curl-harness.mjs';
import { compileProbe, netlibTlsFiles, netlibTlsIdentity, newProbeMemory, probeBase, readBytes, readI64, runProbe, writeBytes, writeI64 } from './fixtures/netlib-probe.mjs';
import { withRustWire } from './fixtures/netlib-rust-wire.mjs';
import { repo } from './curl-harness.mjs';

const clientMac = 2199023255553n; // 02:00:00:00:00:01
const peerMac = 35184372088833n; // 20:00:00:00:00:01
const clientIp = 167772162; // 10.0.0.2
const peerIp = 167772161; // 10.0.0.1
const offeredIp = 167772180; // 10.0.0.20
const dhcpDnsIp = 167772211; // 10.0.0.51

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
  for (let index = 0; index < 6; index += 1) bytes[offset + index] = Number((mac >> BigInt(40 - index * 8)) & 255n);
}
function get16(bytes, offset) { return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0); }
function get32(bytes, offset) {
  return (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16)
    | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0;
}
function getMacBytes(frame, offset) {
  let value = 0n;
  for (let index = 0; index < 6; index += 1) value = (value << 8n) | BigInt(frame[offset + index] ?? 0);
  return value;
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
function ipChecksumField(header20) { return (~fold16(sumWords(header20, 0, 20, 0))) & 0xffff; }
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
    srcIp: get32(frame, 26),
    dstIp: get32(frame, 30),
    srcPort: get16(frame, 34),
    dstPort: get16(frame, 36),
    payload: Uint8Array.from(frame.subarray(42, 34 + udpLen)),
    guestMac: getMacBytes(frame, 6),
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
  while (at < query.length && query[at] !== 0) at += 1 + query[at];
  const nameWire = query.subarray(12, at + 1);
  const answers = noAnswer ? 0 : 1;
  const answer = new Uint8Array(12 + nameWire.length + 4 + answers * 16);
  put16(answer, 0, id);
  put16(answer, 2, noAnswer ? 0x8183 : 0x8180);
  put16(answer, 4, 1);
  put16(answer, 6, answers);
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
function httpResponse(status, reason, body) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  const head = `HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head, "ascii"), payload]);
}
function defaultResponder(request) {
  if (request.url === "/index") return [{ data: httpResponse(200, "OK", "hello"), end: true }];
  if (request.url === "/echo") return [{ data: httpResponse(200, "OK", `len=${Buffer.byteLength(request.body, "utf8")}`), end: true }];
  if (request.url === "/missing") return [{ data: httpResponse(404, "Not Found", "nope"), end: true }];
  return [{ data: httpResponse(200, "OK", "root"), end: true }];
}

class SyntheticPeer {
  constructor(enqueue, options = {}) {
    this.enqueue = enqueue;
    this.options = {
      icmpSilent: false,
      icmpTtl: 64,
      dhcpDns: true,
      dnsNoAnswer: false,
      ...options,
    };
    this.events = [];
    this.requests = [];
    this.icmpRequests = [];
    this.connections = new Map();
    this.nextId = 1;
  }
  handleFrame(frame) {
    if (frame.length < 14) return;
    const type = get16(frame, 12);
    if (type === 0x0806) {
      if (get16(frame, 20) !== 1) return;
      const targetIp = get32(frame, 38);
      const requesterIp = get32(frame, 28);
      this.events.push({ peer: "arp", ip: targetIp });
      this.enqueue(buildArpReply(getMacBytes(frame, 6), requesterIp, targetIp));
      return;
    }
    if (type !== 0x0800) return;
    const protocol = frame[23];
    if (protocol === 1) {
      if (frame[34] !== 8) return;
      const total = get16(frame, 16);
      if (total < 28 || 14 + total > frame.length) return;
      const icmp = frame.subarray(34, 14 + total);
      this.icmpRequests.push({ ttl: frame[22], payload: Uint8Array.from(icmp.subarray(8)) });
      this.events.push({ peer: "icmp" });
      if (this.options.icmpSilent) return;
      this.enqueue(buildIcmpEchoReply(frame, frame.length, this.options.icmpTtl));
      return;
    }
    if (protocol === 17) {
      const udp = parseUdp(frame);
      if (udp === null) return;
      if (udp.dstPort === 67) {
        const kind = frame[284] ?? 0;
        const replyKind = kind === 1 ? 2 : 5;
        this.events.push({ peer: kind === 1 ? "dhcp-offer" : "dhcp-ack" });
        this.enqueue(buildDhcpReply(replyKind, frame, {
          offeredIp,
          dnsIp: this.options.dhcpDns ? dhcpDnsIp : 0,
        }));
        return;
      }
      if (udp.dstPort === 53) {
        this.events.push({ peer: "dns" });
        const name = dnsQueryName(udp.payload);
        const noAnswer = this.options.dnsNoAnswer || name === "missing.invalid";
        const reply = buildDnsReply(udp.payload, peerIp, noAnswer);
        if (reply === null) return;
        this.enqueue(buildUdpReply(udp.dstIp, 53, udp.srcIp, udp.srcPort, reply, udp.guestMac));
        return;
      }
      if (udp.dstPort === 7) {
        this.events.push({ peer: "udp-echo" });
        this.enqueue(buildUdpReply(udp.dstIp, 7, udp.srcIp, udp.srcPort, udp.payload, udp.guestMac));
      }
      return;
    }
    if (protocol === 6) this.onTcpFrame(frame);
  }
  tcpSendFrame(conn, fields) {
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
    this.enqueue(frame);
  }
  sendData(conn, bytes) {
    let offset = 0;
    while (offset < bytes.length) {
      const end = Math.min(bytes.length, offset + 1460);
      const chunk = bytes.subarray(offset, end);
      this.tcpSendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x18, window: 16384, payload: chunk });
      conn.peerSeq = (conn.peerSeq + chunk.length) >>> 0;
      offset = end;
    }
  }
  sendFin(conn) {
    if (conn.peerFinSent) return;
    conn.peerFinSent = true;
    this.tcpSendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x11, window: 16384 });
    conn.peerSeq = (conn.peerSeq + 1) >>> 0;
    this.finishIfDone(conn);
  }
  finishIfDone(conn) {
    if (conn.guestFin && conn.peerFinSent) {
      this.connections.delete(conn.key);
      if (conn.tlsSocket !== null) {
        try { conn.tlsSocket.destroy(); } catch { /* ignore */ }
      }
    }
  }
  dropConn(conn) {
    this.connections.delete(conn.key);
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
    if (conn.bridge !== null) conn.bridge.push(Buffer.from(payload));
    else this.onPayload(conn, payload);
  }
  writeApp(conn, text) {
    const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text);
    if (conn.tlsSocket !== null && !conn.tlsSocket.destroyed) conn.tlsSocket.write(bytes);
    else this.sendData(conn, bytes);
  }
  endApp(conn) {
    if (conn.tlsSocket !== null && !conn.tlsSocket.destroyed) conn.tlsSocket.end();
    else this.sendFin(conn);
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
      this.requests.push(request);
      this.events.push({ peer: `http-${method}`, url });
      for (const action of defaultResponder(request)) {
        if (action.data !== undefined) this.writeApp(conn, action.data);
        if (action.end === true) this.endApp(conn);
      }
    }
  }
  onTcpFrame(frame) {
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
        httpBuffer: Buffer.alloc(0),
        tlsSocket: null,
        bridge: null,
        echo: peerPort === 7000,
      };
      this.connections.set(key, conn);
      this.events.push({ peer: "tcp-syn-ack" });
      this.tcpSendFrame(conn, { seq: peerSeq, ack: conn.guestSeq, flags: 0x12, window: 16384, mss: 1460 });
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
        this.tcpSendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
      } else {
        conn.guestSeq = (conn.guestSeq + payLen) >>> 0;
        this.tcpSendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
        this.deliver(conn, payload);
      }
    }
    if (isFin) {
      if (payLen === 0 ? seq === conn.guestSeq : ((seq + payLen) >>> 0) === conn.guestSeq) {
        conn.guestSeq = (conn.guestSeq + 1) >>> 0;
      }
      conn.guestFin = true;
      this.tcpSendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
      this.sendFin(conn);
      this.finishIfDone(conn);
    }
  }
}

/* ---------------- async guest CPU emulator backed by NicRuntime ---------------- */

const scratch = makeScratch('netlib-rust-');
const outAddress = () => probeBase + 8192n;
const recvAddress = () => probeBase + 32768n;
const probeSlot = index => probeBase + BigInt(index * 8);
const slot = (guest, index) => readI64(guest.memory, probeSlot(index));
const expectStatus = (guest, index, expected, label) => assert.equal(Number(slot(guest, index)), expected, label);
const STATIC_CONFIG = 'wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n';
const DHCP_CONFIG = 'wire=virtual\nmac=02:00:00:00:00:01\nip=dhcp\n';
let image;
let openSession;

async function runScenario(name, options) {
  const memory = newProbeMemory();
  if (options.text1 !== undefined) writeBytes(memory, probeBase + 1024n, Buffer.from(options.text1));
  if (options.text2 !== undefined) writeBytes(memory, probeBase + 3072n, Buffer.from(options.text2));
  writeI64(memory, probeSlot(0), options.op);
  for (const [key, value] of Object.entries(options.slots ?? {})) writeI64(memory, probeSlot(Number(key)), value);
  let peer;
  const config = options.config ?? STATIC_CONFIG;
  const guestOptions = { name, config, omitDefaultCa: true, files: netlibTlsFiles };
  if (!openSession) {
    await runProbe(image, memory, { ...guestOptions,
      setupPeer(network, process) {
        peer = new SyntheticPeer(frame => process.rxQueue.push({ frame, at: network.now }), options.peer);
        network.onFrame = (_net, _guest, frame) => peer.handleFrame(frame);
      },
    });
  } else {
    const link = await openSession(1n);
    const remote = await openSession(2n);
    const outgoing = [];
    peer = new SyntheticPeer(frame => outgoing.push(frame), options.peer);
    let running = true;
    let pumpError;
    const pump = (async () => {
      while (running) {
        if (outgoing.length) assert.equal((await remote.sendFramesQueue(1n, outgoing.splice(0))).status, 0);
        const reply = await remote.receiveQueue(1n, 8192, 2);
        if (reply.status === 0) for (const frame of reply.frames ?? []) peer.handleFrame(frame);
        else assert.equal(reply.status, 7);
      }
    })().catch(error => { if (running) pumpError = error; });
    try {
      await runProbe(image, memory, { ...guestOptions, link });
      if (pumpError) throw pumpError;
    } finally {
      running = false;
      remote.close();
      link.close();
      await pump;
    }
  }
  return { guest: { memory }, peer };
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


async function cases() {
  const startedAt = performance.now();
  const transport = openSession ? 'local Rust ZNC2 switch' : 'synthetic ZNC2';
  console.log(`netlib-rust: transport=${transport}`);
  /* 1. DHCP + DNS + resolve over synthetic ZNC2 virtual switch. */
  {
    const { guest, peer } = await runScenario("rust-dhcp-dns", {
      op: 10,
      config: DHCP_CONFIG,
      slots: { 1: 4000, 2: Buffer.byteLength("peer.test"), 3: 2000 },
      text1: "peer.test",
    });
    expectStatus(guest, 20, 0, `rust dhcp init; peer events: ${JSON.stringify(peer.events)}`);
    const state = decodeState(guest, 21);
    expect(state.ok === 1 && state.wire === 0 && state.ip === offeredIp && state.prefix === 24
      && state.gateway === peerIp && state.dns === dhcpDnsIp && state.dhcp === 1 && state.stage === 5,
      `rust dhcp state ${JSON.stringify(state)}`);
    expectStatus(guest, 60, 0, "rust resolve status");
    assert.equal(Number(slot(guest, 61)), peerIp, "rust resolve address");
    expect(peer.events.some((event) => event.peer === "dhcp-offer"), "rust DHCP offer via ZNC2");
    expect(peer.events.some((event) => event.peer === "dhcp-ack"), "rust DHCP ack via ZNC2");
    expect(peer.events.some((event) => event.peer === "dns"), "rust DNS via ZNC2");
    console.log('netlib-rust: DHCP + DNS + resolve ok');
  }

  /* 2. ping metadata / pattern / TTL / stats over synthetic ZNC2. */
  {
    const pattern = "a1b2c3d4";
    const { guest, peer } = await runScenario("rust-ping", {
      op: 11,
      slots: { 1: 2000, 2: 9, 3: Buffer.byteLength(pattern), 4: 32, 5: 50, 6: 1500, 7: 0, 8: 1500 },
      text1: "peer.test",
      text2: pattern,
      peer: { icmpTtl: 61 },
    });
    expectStatus(guest, 20, 0, "rust ping init");
    expect(Number(slot(guest, 21)) > 0, `rust ping handle ${slot(guest, 21)}`);
    expect(Number(slot(guest, 22)) === peerIp, "rust ping peer");
    expect(Number(slot(guest, 23)) === 0, "rust ping seq");
    expect(Number(slot(guest, 24)) === 1, "rust ping poll");
    const reply = decodeReply(guest, 25);
    expect(reply.status === 1 && reply.seq === 0 && reply.bytes === 32 && reply.ttl === 61
      && reply.peerIp === peerIp && reply.rttMs === reply.recvMs - reply.sendMs && reply.rttMs >= 0,
      `rust ping reply ${JSON.stringify(reply)}`);
    expect(Number(slot(guest, 44)) === 0 && Number(slot(guest, 46)) === 1 && Number(slot(guest, 47)) === 0,
      "rust ping stats");
    expect(Number(slot(guest, 56)) === 0 && Number(slot(guest, 57)) === -1 && Number(slot(guest, 58)) === 0,
      "rust ping outstanding/close");
    expect(peer.icmpRequests.length >= 1 && peer.icmpRequests[0].ttl === 50, "rust ping request TTL");
    const expected = Buffer.from([0xa1, 0xb2, 0xc3, 0xd4]);
    for (let index = 0; index < 32; index += 1) {
      assert.equal(peer.icmpRequests[0].payload[index], expected[index % 4], `rust ping pattern byte ${index}`);
    }
    console.log('netlib-rust: ping metadata/pattern/TTL/stats ok');
  }

  /* 3. ping timeout on virtual clock (peer silent ICMP) over synthetic ZNC2. */
  {
    const { guest } = await runScenario("rust-ping-timeout", {
      op: 11,
      slots: { 1: 2000, 2: 9, 3: 0, 4: 16, 5: 64, 6: 120, 7: 0, 8: 1500 },
      text1: "peer.test",
      text2: "",
      peer: { icmpSilent: true },
    });
    expectStatus(guest, 20, 0, "rust ping timeout init");
    expect(Number(slot(guest, 24)) === 1, "rust ping timeout poll");
    const reply = decodeReply(guest, 25);
    expect(reply.status === 3 && reply.seq === 0 && reply.rttMs === 0 && reply.recvMs >= reply.sendMs + 120,
      `rust ping timeout reply ${JSON.stringify(reply)}`);
    expect(Number(slot(guest, 48)) === 1, "rust ping timeout stats");
    console.log('netlib-rust: ping timeout ok');
  }

  /* 4. UDP send/recv metadata over synthetic ZNC2. */
  {
    const { guest, peer } = await runScenario("rust-udp", {
      op: 14,
      slots: { 1: 2000, 2: Buffer.byteLength("peer.test"), 3: 1500 },
      text1: "peer.test",
    });
    expectStatus(guest, 20, 0, "rust udp init");
    expect(Number(slot(guest, 21)) === 0, "rust udp send");
    expect(Number(slot(guest, 22)) === 9, "rust udp recv len");
    expect(Number(slot(guest, 23)) === peerIp && Number(slot(guest, 24)) === 7, "rust udp metadata");
    assert.equal(Buffer.from(readBytes(guest.memory, recvAddress(), 9)).toString("ascii"), "udp-rust!", "rust udp payload");
    expect(peer.events.some((event) => event.peer === "udp-echo"), "rust udp echo event");
    console.log('netlib-rust: UDP send/recv ok');
  }

  /* 5. TCP echo over synthetic ZNC2. */
  {
    const { guest, peer } = await runScenario("rust-tcp", {
      op: 13,
      slots: { 1: 2000, 2: Buffer.byteLength("peer.test"), 3: 7000, 4: 2500 },
      text1: "peer.test",
    });
    expectStatus(guest, 20, 0, "rust tcp init");
    expect(Number(slot(guest, 21)) > 0, `rust tcp handle ${slot(guest, 21)}`);
    expect(Number(slot(guest, 22)) === 0, "rust tcp send");
    expect(Number(slot(guest, 23)) === 14, `rust tcp recv len ${slot(guest, 23)}`);
    expect(Number(slot(guest, 24)) === 0, "rust tcp close");
    assert.equal(Buffer.from(readBytes(guest.memory, recvAddress(), 14)).toString("ascii"), "hello-rust-tcp", "rust tcp payload");
    expect(peer.events.some((event) => event.peer === "tcp-syn-ack"), "rust tcp syn-ack");
    console.log('netlib-rust: TCP connect/send/recv/close ok');
  }

  /* 6. HTTP GET/POST over synthetic ZNC2. */
  {
    const { guest, peer } = await runScenario("rust-http-get", {
      op: 16,
      slots: { 1: 2000, 2: Buffer.byteLength("http://peer.test:8080/index"), 3: 0, 4: 2500, 5: 0 },
      text1: "http://peer.test:8080/index",
    });
    expectStatus(guest, 20, 0, "rust http get init");
    expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 22)) === 200, `rust http get status ${slot(guest, 21)}`);
    expect(Number(slot(guest, 23)) === 5 && Number(slot(guest, 24)) === 0, "rust http get body");
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 5)).toString("ascii"), "hello", "rust http get body");
    const req = peer.requests[0];
    expect(req !== undefined && req.method === "GET" && req.url === "/index", "rust http request line");
    assert.equal(req.headers.host, "peer.test:8080", "rust http Host");
    assert.equal(req.headers.authorization, "Bearer secret-token", "rust http auth");
    assert.equal(req.headers["x-test"], "netlib", "rust http extra header");
  }
  {
    const body = "rust-body";
    const { guest, peer } = await runScenario("rust-http-post", {
      op: 16,
      slots: { 1: 2000, 2: Buffer.byteLength("http://peer.test:8080/echo"), 3: Buffer.byteLength(body), 4: 2500, 5: 1 },
      text1: "http://peer.test:8080/echo",
      text2: body,
    });
    expectStatus(guest, 20, 0, "rust http post init");
    expect(Number(slot(guest, 21)) === 200, `rust http post status ${slot(guest, 21)}`);
    expect(Number(slot(guest, 23)) === 5, `rust http post body len ${slot(guest, 23)}`);
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 5)).toString("ascii"), "len=9", "rust http post response");
    expect(peer.requests[0]?.method === "POST" && peer.requests[0]?.body === body, "rust http post body");
    console.log('netlib-rust: HTTP GET/POST/headers/Bearer ok');
  }

  /* 7. HTTPS GET over synthetic ZNC2 (TLS 1.3 endpoint bridged to virtual frames). */
  {
    const { guest, peer } = await runScenario("rust-https", {
      op: 17,
      slots: { 1: 2000, 2: Buffer.byteLength("https://server.test/index"), 3: 0, 4: 30000, 5: 0 },
      text1: "https://server.test/index",
    });
    expectStatus(guest, 20, 0, "rust https init");
    expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 22)) === 200, `rust https status ${slot(guest, 21)}`);
    expect(Number(slot(guest, 23)) === 5 && Number(slot(guest, 24)) === 0, "rust https body len");
    assert.equal(Buffer.from(readBytes(guest.memory, outAddress(), 5)).toString("ascii"), "hello", "rust https body");
    expect(peer.requests[0]?.tls === true, "rust https TLS request");
    assert.equal(peer.requests[0]?.headers.authorization, "Bearer secret-token", "rust https auth");
    console.log('netlib-rust: HTTPS GET ok');
  }
  console.log(`netlib-rust: ${transport} passed in ${Math.round(performance.now() - startedAt)}ms`);
}

try {
  assert.ok(process.argv.slice(2).every(arg => arg === '--synthetic'), 'only --synthetic is supported');
  image = compileProbe(readFileSync(new URL('./fixtures/netlib-rust-probe.obr', import.meta.url), 'utf8'), scratch);
  if (process.argv.includes('--synthetic')) await cases();
  else await withRustWire(repo, scratch, async connect => { openSession = connect; await cases(); });
} finally {
  removeScratch(scratch);
}
