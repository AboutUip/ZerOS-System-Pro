/* Local synthetic Ethernet, HTTP and TLS peer for ZCP3 guest tests. */
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setImmediate } from "node:timers";
import { Duplex } from "node:stream";
import path from "node:path";
import { createRequire } from 'node:module';
import tls from "node:tls";
import zlib from "node:zlib";
import { fileURLToPath, URL, URLSearchParams } from "node:url";
import assert from "node:assert/strict";
import { loadRuntime, startProcess, words } from "./fixtures/curl-zbin.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
export const obrc = process.env.OBRC ? path.resolve(process.env.OBRC) : path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
export const { parseZbin } = createRequire(import.meta.url)('../Compiler/ObrLanguageTools/codecs/zbinView.js');
export const importsOf = bytes => parseZbin(bytes).symbols.filter(symbol => symbol.bindingName === 'import');
export const exportsOf = bytes => parseZbin(bytes).symbols.filter(symbol => symbol.bindingName === 'export').map(symbol => symbol.name);
const nicDir = path.join(repo, "Driver/Nic");
export const includeDirs = [
  path.join(repo, "Driver/Curl"),
  path.join(repo, "Driver/Time"),
  nicDir,
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
  path.join(repo, "ZerOS-PRO/Resource/Bin"),
  path.join(repo, "ZerOS-PRO/Resource/Bin/lib"),
];

export const tlsFixtureDir = path.join(here, "fixtures/curl-tls");
export const TLS_IDENTITIES = {
  valid: { cert: "server-ca1.pem", key: "server.key" },
  ca2: { cert: "server-ca2.pem", key: "server.key" },
  selfsigned: { cert: "server-self.pem", key: "self.key" },
  wronghost: { cert: "server-wronghost.pem", key: "server.key" },
  expired: { cert: "server-expired.pem", key: "server.key" },
  tampered: { cert: "server-tampered.pem", key: "server.key" },
};
export function loadTlsFixture(name) {
  const entry = TLS_IDENTITIES[name];
  if (entry === undefined) throw new Error(`unknown TLS fixture ${name}`);
  return {
    cert: readFileSync(path.join(tlsFixtureDir, entry.cert)),
    key: readFileSync(path.join(tlsFixtureDir, entry.key)),
  };
}
export const defaultCaBundle = () => readFileSync(path.join(tlsFixtureDir, "ca1.pem"));
export const ca2Pem = () => readFileSync(path.join(tlsFixtureDir, "ca2.pem"));

const epochBaseMs = 1798761600000; // Fixed fixture time: 2027-01-01 UTC.

const peerMac = 35184372088833n; // 20:00:00:00:00:01
const clientIp = 167772162; // 10.0.0.2
const peerIp = 167772161; // 10.0.0.1
const offeredIp = 167772180; // 10.0.0.20
const dhcpDnsIp = 167772211; // 10.0.0.51

function fail(message) { throw new Error(message); }
export function expect(condition, message) { if (!condition) fail(message); }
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
  packet[14] = 69;
  packet[15] = 0;
  put16(packet, 16, ipTotal);
  put16(packet, 18, ident & 0xffff);
  put16(packet, 20, 0);
  packet[22] = ttl;
  packet[23] = protocol;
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
  frame[18] = 6;
  frame[19] = 4;
  put16(frame, 20, 2);
  putMac(frame, 22, peerMac);
  put32(frame, 28, senderIp);
  putMac(frame, 32, dstMac);
  put32(frame, 38, dstIp);
  return frame;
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
  frame[14] = 69;
  put16(frame, 16, 328);
  put16(frame, 18, 0);
  put16(frame, 20, 0);
  frame[22] = 64;
  frame[23] = 17;
  put32(frame, 26, peerIp);
  put32(frame, 30, config.offeredIp);
  put16(frame, 24, 0);
  put16(frame, 24, ipChecksumField(frame.subarray(14, 34)));
  put16(frame, 34, 67);
  put16(frame, 36, 68);
  put16(frame, 38, 308);
  frame[42] = 2;
  frame[43] = 1;
  frame[44] = 6;
  put32(frame, 46, 16909060);
  put32(frame, 58, config.offeredIp);
  putMac(frame, 70, mac);
  put32(frame, 278, 1669485411);
  frame[282] = 53;
  frame[283] = 1;
  frame[284] = kind;
  frame[285] = 1;
  frame[286] = 4;
  put32(frame, 287, 0xffffff00);
  frame[291] = 3;
  frame[292] = 4;
  put32(frame, 293, peerIp);
  frame[297] = 54;
  frame[298] = 4;
  put32(frame, 299, peerIp);
  let opt = 303;
  if (config.dnsIp !== 0) {
    frame[opt] = 6;
    frame[opt + 1] = 4;
    put32(frame, opt + 2, config.dnsIp);
    opt += 6;
  }
  frame[opt] = 255;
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
  frame[14] = 69;
  frame[15] = 0;
  put16(frame, 16, ipTotal);
  put16(frame, 18, (fields.ident ?? 1) & 0xffff);
  put16(frame, 20, 0x4000);
  frame[22] = 64;
  frame[23] = 6;
  put32(frame, 26, fields.srcIp);
  put32(frame, 30, fields.dstIp);
  put16(frame, 24, 0);
  put16(frame, 24, (~fold16(sumWords(frame, 14, 20, 0))) & 0xffff);
  put16(frame, 34, fields.srcPort);
  put16(frame, 36, fields.dstPort);
  put32(frame, 38, fields.seq >>> 0);
  put32(frame, 42, fields.ack >>> 0);
  frame[46] = (5 + option / 4) * 16;
  frame[47] = fields.flags;
  put16(frame, 48, fields.window ?? 16384);
  put16(frame, 50, 0);
  put16(frame, 52, 0);
  if (option === 4) {
    frame[54] = 2;
    frame[55] = 4;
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

/* ---------------- HTTP responder plumbing ---------------- */
const REASONS = {
  100: "Continue", 101: "Switching Protocols",
  200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 206: "Partial Content",
  301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified",
  307: "Temporary Redirect", 308: "Permanent Redirect",
  400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found",
  405: "Method Not Allowed", 407: "Proxy Authentication Required", 408: "Request Timeout",
  409: "Conflict", 413: "Payload Too Large", 416: "Range Not Satisfiable",
  429: "Too Many Requests", 500: "Internal Server Error", 502: "Bad Gateway",
  503: "Service Unavailable", 504: "Gateway Timeout",
};

function headerPairs(headers) {
  if (headers === undefined || headers === null) return [];
  if (Array.isArray(headers)) return headers.map(([name, value]) => [String(name), String(value)]);
  return Object.entries(headers).map(([name, value]) => [String(name), String(value)]);
}

/* Convert a response spec into ordered wire actions with relative atMs. */
export function buildResponseActions(request, spec) {
  const status = spec.status ?? 200;
  const reason = spec.reason ?? REASONS[status] ?? "Status";
  const baseDelay = Math.max(0, spec.delayMs ?? 0);
  if (spec.raw !== undefined) {
    const raw = Buffer.isBuffer(spec.raw) ? spec.raw : Buffer.from(spec.raw);
    return [{ data: raw, end: spec.end !== false, atMs: baseDelay }];
  }
  const pairs = headerPairs(spec.headers);
  const has = (name) => pairs.some(([key]) => key.toLowerCase() === name.toLowerCase());
  const chunks = spec.chunks ?? null;
  const body = spec.body === undefined || spec.body === null ? Buffer.alloc(0)
    : Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(String(spec.body), "utf8");
  if (!has("Content-Type") && spec.contentType !== null) pairs.push(["Content-Type", spec.contentType ?? "text/plain"]);
  if (chunks !== null) {
    if (!has("Transfer-Encoding")) pairs.push(["Transfer-Encoding", "chunked"]);
  } else if (spec.omitLength !== true && status !== 204 && status !== 304 && !has("Content-Length") && !has("Transfer-Encoding")) {
    pairs.push(["Content-Length", String(spec.contentLength ?? body.length)]);
  }
  if (!has("Connection")) pairs.push(["Connection", spec.connection ?? "close"]);
  const head = Buffer.from(
    `HTTP/1.1 ${status} ${reason}\r\n` + pairs.map(([name, value]) => `${name}: ${value}`).join("\r\n") + "\r\n\r\n",
    "latin1",
  );
  const actions = [];
  if (request.method === "HEAD" || status === 204 || status === 304) {
    actions.push({ data: head, end: spec.end !== false, atMs: baseDelay });
    return actions;
  }
  if (chunks !== null) {
    let offset = baseDelay;
    actions.push({ data: head, atMs: offset });
    for (const item of chunks) {
      const piece = Buffer.isBuffer(item) ? item : Buffer.from(item.data ?? item, "utf8");
      offset += item.delayMs ?? 0;
      if (item !== null && typeof item === "object" && !Buffer.isBuffer(item) && item.rawChunk === true) {
        actions.push({ data: piece, atMs: offset });
      } else {
        const header = Buffer.from(piece.length.toString(16) + "\r\n", "ascii");
        actions.push({ data: Buffer.concat([header, piece, Buffer.from("\r\n", "ascii")]), atMs: offset });
      }
    }
    const tail = spec.trailers ? Buffer.from(`0\r\n${spec.trailers}\r\n`, "latin1") : Buffer.from("0\r\n\r\n", "ascii");
    actions.push({ data: tail, end: spec.end !== false, atMs: offset + (spec.endDelayMs ?? 0) });
    return actions;
  }
  actions.push({ data: Buffer.concat([head, body]), end: spec.end !== false, atMs: baseDelay });
  return actions;
}

function parseQuery(queryString) {
  const out = {};
  for (const [key, value] of new URLSearchParams(queryString)) out[key] = value;
  return out;
}

function pathnameOfTarget(target) {
  if (/^https?:\/\//i.test(target)) {
    try {
      const parsed = new URL(target);
      return parsed.pathname + parsed.search;
    } catch { return target; }
  }
  return target;
}

function patternBytes(size) {
  const out = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) out[index] = index & 255;
  return out;
}

const RANGE_DATA = Buffer.from(Array.from({ length: 1024 }, (_, index) => 65 + (index % 26)));

/* Standard route set shared by e2e/compat tests. */
export function defaultResponder(request, peer) {
  const rawTarget = request.target ?? request.url;
  let pathname = rawTarget;
  let queryString = "";
  if (rawTarget.startsWith("http://") || rawTarget.startsWith("https://")) {
    try {
      const parsed = new URL(rawTarget);
      pathname = parsed.pathname;
      queryString = parsed.search.slice(1);
    } catch { /* keep raw */ }
  } else {
    const mark = rawTarget.indexOf("?");
    if (mark >= 0) {
      pathname = rawTarget.slice(0, mark);
      queryString = rawTarget.slice(mark + 1);
    }
  }
  const query = parseQuery(queryString);
  if (pathname === "/hello") {
    return { status: 200, headers: { "X-Reply": "yes" }, body: "hello world\n" };
  }
  if (pathname === "/echo" || pathname.startsWith("/echo/")) {
    const body = request.body.length > 0 ? request.body : Buffer.from(`${request.method} ${rawTarget}\n`);
    return {
      status: 200,
      headers: {
        "Content-Type": request.headers["content-type"] ?? "application/octet-stream",
        "X-Method": request.method,
        "X-Body-Len": String(request.body.length),
      },
      body,
    };
  }
  if (pathname.startsWith("/status/")) {
    const code = Number(pathname.slice("/status/".length)) || 200;
    return { status: code, body: code === 204 ? "" : `status ${code}\n` };
  }
  if (pathname.startsWith("/redirect/")) {
    const code = Number(pathname.slice("/redirect/".length)) || 302;
    const location = query.to ?? "/hello";
    return { status: code, headers: { Location: location }, body: `redirect ${code}\n` };
  }
  if (pathname === "/redirect-loop") {
    return { status: 302, headers: { Location: "/redirect-loop" }, body: "redirect 302\n" };
  }
  if (pathname === "/cookies/set") {
    return {
      status: 200,
      headers: [["Set-Cookie", "sid=abc123; Path=/"], ["Set-Cookie", "theme=dark; Path=/"]],
      body: "cookie set\n",
    };
  }
  if (pathname === "/cookies/redirect") {
    return {
      status: 302,
      headers: [["Location", "/cookies/echo"], ["Set-Cookie", "session=xyz; Path=/"]],
      body: "redirect 302\n",
    };
  }
  if (pathname === "/cookies/echo") {
    return { status: 200, body: `cookie=${request.headers.cookie ?? ""}\n` };
  }
  if (pathname === "/gzip") {
    const plain = Buffer.from("hello gzip world\n");
    return { status: 200, headers: { "Content-Encoding": "gzip" }, body: zlib.gzipSync(plain) };
  }
  if (pathname === "/deflate") {
    const plain = Buffer.from("hello deflate world\n");
    return { status: 200, headers: { "Content-Encoding": "deflate" }, body: zlib.deflateSync(plain) };
  }
  if (pathname === "/gzip-big") {
    const size = Math.max(1, Number(query.size ?? 4096));
    const plain = patternBytes(size);
    return { status: 200, headers: { "Content-Encoding": "gzip" }, body: zlib.gzipSync(plain) };
  }
  if (pathname === "/gzip-chunked") {
    const gz = zlib.gzipSync(Buffer.from("hello chunked gzip\n"));
    return {
      status: 200,
      headers: { "Content-Encoding": "gzip" },
      chunks: [gz.subarray(0, 5), gz.subarray(5)],
    };
  }
  if (pathname === "/chunked") {
    return {
      status: 200,
      headers: { "Content-Type": "text/plain", "X-Chunked": "yes" },
      chunks: ["hello ", "chunked ", "world\n"],
    };
  }
  if (pathname === "/chunked-raw") {
    // Raw HTTP response stream with chunks separated by delays.
    const gap = Number(query.gap ?? 50);
    return {
      status: 200,
      chunks: [
        { data: "first\n", delayMs: 0 },
        { data: "second\n", delayMs: gap },
        { data: "third\n", delayMs: gap },
      ],
    };
  }
  if (pathname === "/range") {
    const range = request.headers.range;
    if (range !== undefined) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (match !== null) {
        let start;
        let end;
        if (match[1] === "" && match[2] !== "") {
          const suffix = Number(match[2]);
          start = Math.max(0, RANGE_DATA.length - suffix);
          end = RANGE_DATA.length - 1;
        } else {
          start = Number(match[1] || "0");
          end = match[2] === "" ? RANGE_DATA.length - 1 : Number(match[2]);
        }
        end = Math.min(end, RANGE_DATA.length - 1);
        if (start > end || start >= RANGE_DATA.length) {
          return { status: 416, headers: { "Content-Range": `bytes */${RANGE_DATA.length}` }, body: "range not satisfiable\n" };
        }
        return {
          status: 206,
          headers: { "Content-Range": `bytes ${start}-${end}/${RANGE_DATA.length}`, "Accept-Ranges": "bytes" },
          body: RANGE_DATA.subarray(start, end + 1),
        };
      }
    }
    return {
      status: 200,
      headers: { "Accept-Ranges": "bytes" },
      body: RANGE_DATA,
    };
  }
  if (pathname === "/big") {
    const size = Math.max(0, Number(query.size ?? 1024));
    return { status: 200, headers: { "Content-Type": "application/octet-stream" }, body: patternBytes(size) };
  }
  if (pathname === "/slow") {
    const ms = Number(query.ms ?? 100);
    return { status: 200, delayMs: ms, body: "slow\n" };
  }
  if (pathname === "/slow-body") {
    const ms = Number(query.ms ?? 100);
    return {
      status: 200,
      chunks: ["hel", { data: "lo\n", delayMs: ms }],
    };
  }
  if (pathname === "/retry" || pathname.startsWith("/retry/")) {
    const key = query.key ?? pathname;
    const failTimes = Number(query.fail ?? 2);
    const code = Number(query.status ?? 503);
    const retryAfter = query.retryAfter ?? query["retry-after"];
    const count = (peer.counters.get(`retry:${key}`) ?? 0) + 1;
    peer.counters.set(`retry:${key}`, count);
    peer.net.events.push({ at: peer.net.now, peer: "retry-attempt", key, count });
    if (count <= failTimes) {
      const headers = {};
      if (retryAfter !== undefined) headers["Retry-After"] = retryAfter;
      return { status: code, headers, body: `attempt ${count}\n` };
    }
    return { status: 200, body: `retried after ${failTimes}\n` };
  }
  if (pathname === "/nolength") {
    return { status: 200, omitLength: true, body: "no length\n" };
  }
  if (pathname === "/empty") {
    return { status: 200, body: "" };
  }
  if (pathname === "/nobody") {
    return { status: 204, body: "" };
  }
  if (pathname === "/auth") {
    return { status: 200, body: `authorization=${request.headers.authorization ?? ""}\n` };
  }
  if (pathname === "/basic") {
    const expected = "Basic " + Buffer.from("user:pass").toString("base64");
    if (request.headers.authorization !== expected) {
      return {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="test"' },
        body: "auth required\n",
      };
    }
    return { status: 200, body: "basic ok\n" };
  }
  if (pathname === "/headers") {
    return {
      status: 200,
      headers: [
        ["X-Reply", "yes"],
        ["X-Multi", "one"],
        ["X-Multi", "two"],
        ["Content-Type", "text/plain; charset=utf-8"],
      ],
      body: "headers\n",
    };
  }
  if (pathname === "/proxy-test") {
    return {
      status: 200,
      body: request.viaProxy ? `via-proxy target=${request.target}\n` : "direct\n",
    };
  }
  if (pathname === "/json") {
    return { status: 200, contentType: "application/json", body: '{"ok":true,"value":42}\n' };
  }
  if (pathname === "/") {
    return { status: 200, body: "root\n" };
  }
  return { status: 404, body: `not found: ${pathname}\n` };
}

/* ---------------- simulated TCP/HTTP(S)/proxy peer ---------------- */
class PeerServer {
  constructor(net, guest, options = {}) {
    this.net = net;
    this.guest = guest;
    this.connections = new Map();
    this.nextId = 1;
    this.counters = new Map();
    this.arp = true;
    this.dnsMode = "answer";
    this.dnsNoAnswerNames = ["missing.invalid"];
    this.dhcpMode = "normal";
    this.dhcpDns = true;
    this.stationMac = 0x021122334455n;
    this.tcpSilent = false;
    this.refusePorts = [];
    this.proxyAuth = null;
    this.proxyPort = 3128;
    this.tlsIdentity = "valid";
    this.responder = defaultResponder;
    Object.assign(this, options);
    this.tlsCache = new Map();
  }
  tlsOptions() {
    const identity = this.tlsIdentity;
    if (typeof identity === "object" && identity !== null) return identity;
    if (!this.tlsCache.has(identity)) this.tlsCache.set(identity, loadTlsFixture(identity));
    return this.tlsCache.get(identity);
  }
  schedulePeerFrame(frame, at) {
    this.net.frames.push({ direction: "peer->guest", frame: Uint8Array.from(frame), at });
    scheduleToGuest(this.net, this.guest, frame, at);
  }
  sendFrame(conn, fields) {
    const frame = buildTcpFrame({
      dstMac: conn.clientMac,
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
    this.schedulePeerFrame(frame, at);
  }
  pumpSend(conn) {
    if (conn.closed) return;
    while (conn.sendQueue.length > 0) {
      const window = Math.max(0, conn.peerWindow - conn.inFlight);
      if (window <= 0) return;
      const head = conn.sendQueue[0];
      const remaining = head.length - conn.queueOffset;
      const take = Math.min(this.maxSegmentBytes ?? 1460, window, remaining);
      if (take <= 0) { conn.sendQueue.shift(); conn.queueOffset = 0; continue; }
      const chunk = Uint8Array.from(head.subarray(conn.queueOffset, conn.queueOffset + take));
      conn.queueOffset += take;
      if (conn.queueOffset >= head.length) {
        conn.sendQueue.shift();
        conn.queueOffset = 0;
      }
      const seq = (conn.dataBase + conn.sentOffset) >>> 0;
      this.sendFrame(conn, { seq, ack: conn.guestSeq, flags: 0x18, window: 16384, payload: chunk });
      conn.sentOffset += take;
      conn.inFlight += take;
      conn.peerSeq = (conn.dataBase + conn.sentOffset) >>> 0;
    }
    this.maybeSendFin(conn);
  }
  sendData(conn, bytes) {
    if (conn.closed) return;
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (data.length > 0) conn.sendQueue.push(data);
    this.pumpSend(conn);
  }
  maybeSendFin(conn) {
    if (conn.closed || !conn.finPending || conn.peerFinSent) return;
    if (conn.sendQueue.length > 0 || conn.sentOffset !== conn.ackedOffset) return;
    conn.peerFinSent = true;
    const seq = (conn.dataBase + conn.sentOffset) >>> 0;
    this.sendFrame(conn, { seq, ack: conn.guestSeq, flags: 0x11, window: 16384 });
    conn.peerSeq = (seq + 1) >>> 0;
    this.finishIfDone(conn);
  }
  sendFin(conn) {
    conn.finPending = true;
    this.maybeSendFin(conn);
  }
  finishIfDone(conn) {
    if (conn.guestFin && conn.peerFinSent) this.dropConn(conn);
  }
  dropConn(conn) {
    if (conn.closed) return;
    conn.closed = true;
    this.connections.delete(conn.key);
    if (conn.bridge !== null) {
      try { conn.bridge.destroy(); } catch { /* ignore */ }
    }
    if (conn.tlsSocket !== null) {
      try { conn.tlsSocket.destroy(); } catch { /* ignore */ }
    }
  }
  startTls(conn) {
    if (conn.tlsSocket !== null) return;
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
    let options;
    try {
      const identity = peer.tlsOptions();
      options = {
        isServer: true,
        key: identity.key,
        cert: identity.cert,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ciphers: "TLS_AES_128_GCM_SHA256",
      };
    } catch (error) {
      conn.tlsError = error;
      this.dropConn(conn);
      return;
    }
    try {
      const socket = new tls.TLSSocket(bridge, options);
      conn.tlsSocket = socket;
      socket.on("data", (chunk) => peer.onPayload(conn, chunk));
      socket.on("error", () => {});
    } catch (error) {
      conn.tlsError = error;
      this.dropConn(conn);
    }
  }
  deliver(conn, payload) {
    if (conn.bridge !== null) conn.bridge.push(Buffer.from(payload));
    else this.onPayload(conn, payload);
  }
  writeApp(conn, data) {
    if (conn.closed) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (conn.tlsSocket !== null && !conn.tlsSocket.destroyed) conn.tlsSocket.write(bytes);
    else this.sendData(conn, bytes);
  }
  endApp(conn) {
    if (conn.closed) return;
    if (conn.tlsSocket !== null && !conn.tlsSocket.destroyed) conn.tlsSocket.end();
    else this.sendFin(conn);
  }
  httpError(conn, message) {
    this.net.events.push({ at: this.net.now, peer: "http-parse-error", message });
    this.dropConn(conn);
  }
  completeRequest(conn, parsed) {
    const target = parsed.target;
    let pathname = target;
    let absolute = null;
    if (/^https?:\/\//i.test(target)) {
      absolute = target;
      try {
        const url = new URL(target);
        pathname = url.pathname + url.search;
      } catch { pathname = target; }
    }
    const request = {
      method: parsed.method,
      target,
      url: pathname,
      absoluteUrl: absolute,
      headers: parsed.headers,
      headersAll: parsed.headersAll,
      headerList: parsed.headerList,
      body: Buffer.concat(parsed.bodyChunks),
      bodyText: "",
      tls: conn.tlsSocket !== null,
      viaProxy: conn.peerPort === this.proxyPort || conn.tunnel === true,
      tunnel: conn.tunnel === true,
      port: conn.originPort ?? conn.peerPort,
      peerPort: conn.peerPort,
      connId: conn.id,
    };
    request.bodyText = request.body.toString("utf8");
    this.net.requests.push(request);
    this.net.events.push({ at: this.net.now, peer: `http-${parsed.method}`, url: request.url });
    this.respond(conn, request);
  }
  respond(conn, request) {
    let spec;
    try {
      spec = this.responder(request, this);
    } catch (error) {
      spec = { status: 500, body: `responder error: ${error instanceof Error ? error.message : String(error)}\n` };
    }
    if (Array.isArray(spec)) {
      spec = { raw: Buffer.concat(spec.map((item) => Buffer.isBuffer(item) ? item : Buffer.from(item.data ?? item))), end: true };
    }
    const actions = buildResponseActions(request, spec);
    const base = this.net.now;
    for (const action of actions) {
      const timer = {
        at: base + Math.max(0, action.atMs ?? 0),
        order: this.net.order++,
        run: () => {
          if (conn.closed) return;
          if (action.data !== undefined) this.writeApp(conn, action.data);
          if (action.end === true) this.endApp(conn);
        },
      };
      this.net.timers.push(timer);
    }
  }
  handleConnect(conn, parsed) {
    const request = {
      method: "CONNECT",
      target: parsed.target,
      url: parsed.target,
      absoluteUrl: null,
      headers: parsed.headers,
      headersAll: parsed.headersAll,
      headerList: parsed.headerList,
      body: Buffer.alloc(0),
      bodyText: "",
      tls: false,
      viaProxy: true,
      tunnel: false,
      port: conn.peerPort,
      peerPort: conn.peerPort,
      connId: conn.id,
    };
    this.net.requests.push(request);
    this.net.events.push({ at: this.net.now, peer: "proxy-connect", target: parsed.target });
    const authHeader = parsed.headers["proxy-authorization"];
    if (this.proxyAuth !== null) {
      const expected = "Basic " + Buffer.from(this.proxyAuth).toString("base64");
      if (authHeader !== expected) {
        const actions = buildResponseActions(request, {
          status: 407,
          headers: { "Proxy-Authenticate": 'Basic realm="zeros-test-proxy"' },
          body: "proxy auth required\n",
        });
        this.scheduleActions(conn, actions);
        return;
      }
    }
    const m = /^([^:]+):(\d+)$/.exec(parsed.target);
    conn.originPort = m === null ? 443 : Number(m[2]);
    conn.tunnel = true;
    this.writeApp(conn, Buffer.from("HTTP/1.1 200 Connection established\r\nProxy-Agent: zeros-test\r\n\r\n", "ascii"));
    conn.httpBuffer = Buffer.alloc(0);
    this.startTls(conn);
  }
  scheduleActions(conn, actions) {
    const base = this.net.now;
    for (const action of actions) {
      this.net.timers.push({
        at: base + Math.max(0, action.atMs ?? 0),
        order: this.net.order++,
        run: () => {
          if (conn.closed) return;
          if (action.data !== undefined) this.writeApp(conn, action.data);
          if (action.end === true) this.endApp(conn);
        },
      });
    }
  }
  onPayload(conn, chunk) {
    if (conn.closed) return;
    conn.httpBuffer = Buffer.concat([conn.httpBuffer, Buffer.from(chunk)]);
    this.drain(conn);
  }
  drain(conn) {
    for (;;) {
      if (conn.closed) return;
      if (conn.request === null) {
        const headerEnd = conn.httpBuffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) return;
        const head = conn.httpBuffer.subarray(0, headerEnd).toString("latin1");
        conn.httpBuffer = conn.httpBuffer.subarray(headerEnd + 4);
        const lines = head.split("\r\n");
        const [method, target, version] = lines[0].split(" ");
        if (method === undefined || target === undefined) {
          this.httpError(conn, `bad request line ${JSON.stringify(lines[0])}`);
          return;
        }
        const headerList = [];
        const headers = {};
        const headersAll = {};
        let contentLength = 0;
        let chunked = false;
        let expectsContinue = false;
        for (let index = 1; index < lines.length; index += 1) {
          const colon = lines[index].indexOf(":");
          if (colon <= 0) continue;
          const name = lines[index].slice(0, colon).trim();
          const value = lines[index].slice(colon + 1).trim();
          const lower = name.toLowerCase();
          headerList.push([name, value]);
          headersAll[lower] = headersAll[lower] ?? [];
          headersAll[lower].push(value);
          headers[lower] = value;
          if (lower === "content-length") contentLength = Number(value) || 0;
          if (lower === "transfer-encoding" && /chunked/i.test(value)) chunked = true;
          if (lower === "expect" && /100-continue/i.test(value)) expectsContinue = true;
        }
        const parsed = {
          method, target, version: version ?? "HTTP/1.1",
          headers, headersAll, headerList,
          contentLength, chunked, expectsContinue,
          bodyChunks: [],
        };
        if (method === "CONNECT") {
          this.handleConnect(conn, parsed);
          return;
        }
        if (conn.peerPort === this.proxyPort && this.proxyAuth !== null) {
          const expected = "Basic " + Buffer.from(this.proxyAuth).toString("base64");
          if (parsed.headers["proxy-authorization"] !== expected) {
            const request = {
              method,
              target,
              url: pathnameOfTarget(target),
              absoluteUrl: /^https?:\/\//i.test(target) ? target : null,
              headers: parsed.headers,
              headersAll: parsed.headersAll,
              headerList: parsed.headerList,
              body: Buffer.alloc(0),
              bodyText: "",
              tls: conn.tlsSocket !== null,
              viaProxy: true,
              tunnel: false,
              port: conn.peerPort,
              peerPort: conn.peerPort,
              connId: conn.id,
            };
            this.net.requests.push(request);
            this.net.events.push({ at: this.net.now, peer: "proxy-auth-required", method });
            const actions = buildResponseActions(request, {
              status: 407,
              headers: { "Proxy-Authenticate": 'Basic realm="zeros-test-proxy"' },
              body: "proxy auth required\n",
            });
            this.scheduleActions(conn, actions);
            return;
          }
        }
        conn.request = {
          ...parsed,
          remaining: contentLength,
          chunkState: "size",
          chunkSize: 0,
          finished: false,
        };
        if (expectsContinue) {
          this.writeApp(conn, Buffer.from("HTTP/1.1 100 Continue\r\n\r\n", "ascii"));
        }
        if (!chunked && contentLength === 0) {
          const req = conn.request;
          conn.request = null;
          this.completeRequest(conn, req);
          continue;
        }
      }
      const req = conn.request;
      if (req === null) continue;
      if (!req.chunked) {
        if (conn.httpBuffer.length < req.remaining) return;
        req.bodyChunks.push(conn.httpBuffer.subarray(0, req.remaining));
        conn.httpBuffer = conn.httpBuffer.subarray(req.remaining);
        req.remaining = 0;
        conn.request = null;
        this.completeRequest(conn, req);
        continue;
      }
      for (;;) {
        if (req.chunkState === "size") {
          const lineEnd = conn.httpBuffer.indexOf("\r\n");
          if (lineEnd < 0) return;
          const line = conn.httpBuffer.subarray(0, lineEnd).toString("ascii").trim();
          conn.httpBuffer = conn.httpBuffer.subarray(lineEnd + 2);
          const semi = line.indexOf(";");
          const sizeText = semi >= 0 ? line.slice(0, semi) : line;
          const size = parseInt(sizeText, 16);
          if (!Number.isFinite(size) || size < 0) {
            this.httpError(conn, `bad chunk size ${JSON.stringify(line)}`);
            return;
          }
          if (size === 0) {
            req.chunkState = "trailers";
          } else {
            req.chunkSize = size;
            req.chunkState = "data";
          }
        } else if (req.chunkState === "data") {
          if (conn.httpBuffer.length < req.chunkSize + 2) return;
          req.bodyChunks.push(conn.httpBuffer.subarray(0, req.chunkSize));
          conn.httpBuffer = conn.httpBuffer.subarray(req.chunkSize + 2);
          req.chunkState = "size";
        } else if (req.chunkState === "trailers") {
          const lineEnd = conn.httpBuffer.indexOf("\r\n");
          if (lineEnd < 0) return;
          const line = conn.httpBuffer.subarray(0, lineEnd).toString("latin1");
          conn.httpBuffer = conn.httpBuffer.subarray(lineEnd + 2);
          if (line.length === 0) {
            conn.request = null;
            this.completeRequest(conn, req);
            break;
          }
          // trailer header: ignore and continue
        }
      }
    }
  }
  onGuestFrame(frame) {
    const flags = frame[47] ?? 0;
    const guestPort = get16(frame, 34);
    const peerPort = get16(frame, 36);
    const seq = get32(frame, 38);
    const ackField = get32(frame, 42);
    const guestWindow = get16(frame, 48);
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
      if (this.tcpSilent) {
        this.net.events.push({ at: this.net.now, peer: "tcp-syn-silent", port: peerPort });
        return;
      }
      if (this.refusePorts.includes(peerPort)) {
        const temp = {
          key, guestPort, peerPort, clientIp: get32(frame, 26), clientMac: getMacBytes(frame, 6),
          guestSeq: (seq + 1) >>> 0, guestFin: false,
        };
        this.net.events.push({ at: this.net.now, peer: "tcp-refused", port: peerPort });
        this.sendFrame(temp, { seq: 0, ack: temp.guestSeq, flags: 0x14, window: 0 });
        return;
      }
      const id = this.nextId++;
      const initialSeq = (9000 + id * 100) >>> 0;
      conn = {
        id,
        key,
        guestPort,
        peerPort,
        clientIp: get32(frame, 26),
        clientMac: getMacBytes(frame, 6),
        guestSeq: (seq + 1) >>> 0,
        guestFin: false,
        peerFinSent: false,
        finPending: false,
        dataBase: (initialSeq + 1) >>> 0,
        peerSeq: initialSeq,
        sentOffset: 0,
        ackedOffset: 0,
        inFlight: 0,
        peerWindow: Math.max(256, guestWindow || 16384),
        sendQueue: [],
        queueOffset: 0,
        httpBuffer: Buffer.alloc(0),
        request: null,
        tlsSocket: null,
        bridge: null,
        closed: false,
        tunnel: false,
        originPort: null,
        echo: false,
      };
      this.connections.set(key, conn);
      this.net.events.push({ at: this.net.now, peer: "tcp-syn-ack", port: peerPort });
      this.sendFrame(conn, {
        seq: initialSeq, ack: conn.guestSeq, flags: 0x12, window: 16384, mss: 1460,
      });
      if (peerPort === 443) this.startTls(conn);
      return;
    }
    if (conn === undefined || conn.closed) return;
    if (isRst) {
      this.dropConn(conn);
      return;
    }
    // Process ACKs / window updates from guest.
    if ((flags & 0x10) !== 0) {
      const relativeAck = (ackField - conn.dataBase) >>> 0;
      if (relativeAck <= conn.sentOffset) {
        if (relativeAck > conn.ackedOffset) conn.ackedOffset = relativeAck;
        conn.inFlight = Math.max(0, conn.sentOffset - conn.ackedOffset);
      }
      if (guestWindow > 0) conn.peerWindow = Math.max(256, guestWindow);
      else conn.peerWindow = guestWindow;
      this.pumpSend(conn);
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
      const finSeq = (seq + payLen) >>> 0;
      if (payLen === 0 ? seq === conn.guestSeq : finSeq === conn.guestSeq) {
        conn.guestSeq = (conn.guestSeq + 1) >>> 0;
      }
      conn.guestFin = true;
      this.sendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
      this.sendFin(conn);
      this.finishIfDone(conn);
    }
  }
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
function peerDelay(net) { return net.oneWayMs * 2; }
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
    if (frame[34] !== 8) return;
    const total = get16(frame, 16);
    if (total < 28 || 14 + total > frame.length) return;
    const icmp = new Uint8Array(total - 20);
    icmp.set(frame.subarray(34, 14 + total));
    icmp[0] = 0;
    icmp[2] = 0;
    icmp[3] = 0;
    put16(icmp, 2, (~fold16(sumWords(icmp, 0, icmp.length, 0))) & 0xffff);
    const reply = ipv4Packet(peerMac, getMacBytes(frame, 6), get32(frame, 30), get32(frame, 26), 1, icmp, get16(frame, 18), 64);
    net.events.push({ at: net.now, peer: "icmp" });
    replyFromPeer(net, guest, reply);
    return;
  }
  if (protocol === 17) {
    const udp = parseUdp(frame);
    if (udp === null) return;
    if (udp.dstPort === 67) {
      const kind = frame[284] ?? 0;
      if (net.peer.dhcpMode === "silent") return;
      if (kind === 1 && net.peer.dropFirstOffer) {
        net.peer.dropFirstOffer = false;
        net.events.push({ at: net.now, peer: 'drop-dhcp-offer' });
        return;
      }
      net.events.push({ at: net.now, peer: kind === 1 ? "dhcp-offer" : "dhcp-ack" });
      const reply = buildDhcpReply(kind === 1 ? 2 : 5, frame, {
        offeredIp,
        dnsIp: net.peer.dhcpDns ? dhcpDnsIp : 0,
      });
      replyFromPeer(net, guest, reply);
      return;
    }
    if (udp.dstPort === 53) {
      if (net.peer.dropFirstDns) {
        net.peer.dropFirstDns = false;
        net.events.push({ at: net.now, peer: 'drop-dns' });
        return;
      }
      net.events.push({ at: net.now, peer: "dns" });
      const name = dnsQueryName(udp.payload);
      const noAnswer = net.peer.dnsMode === "silent" || net.peer.dnsNoAnswerNames.includes(name);
      const reply = buildDnsReply(udp.payload, peerIp, noAnswer);
      if (reply === null) return;
      replyFromPeer(net, guest, buildUdpReply(udp.dstIp, 53, udp.srcIp, udp.srcPort, reply, udp.guestMac));
      return;
    }
    return;
  }
  if (protocol === 6) net.peer.onGuestFrame(frame);
}

/* ---------------- guest filesystem ---------------- */
function normalizeGuestPath(cwd, input) {
  let raw = String(input ?? "");
  if (raw.length === 0) return cwd;
  let combined = raw.startsWith("/") ? raw : (cwd.endsWith("/") ? cwd + raw : cwd + "/" + raw);
  const parts = [];
  for (const piece of combined.split("/")) {
    if (piece === "" || piece === ".") continue;
    if (piece === "..") { parts.pop(); continue; }
    parts.push(piece);
  }
  return "/" + parts.join("/");
}
function parentOf(pathText) {
  if (pathText === "/") return "/";
  const index = pathText.lastIndexOf("/");
  return index <= 0 ? "/" : pathText.slice(0, index);
}
function ensureParentDirs(set, pathText) {
  let current = parentOf(pathText);
  const stack = [];
  while (current !== "/" && !set.has(current)) {
    stack.push(current);
    current = parentOf(current);
  }
  set.add("/");
  for (const dir of stack.reverse()) set.add(dir);
}
function addGuestFile(guest, pathText, content) {
  const abs = normalizeGuestPath("/", pathText);
  const bytes = Buffer.isBuffer(content) ? Buffer.from(content)
    : content instanceof Uint8Array ? Buffer.from(content)
      : Buffer.from(String(content), "utf8");
  ensureParentDirs(guest.dirs, abs);
  guest.files.set(abs, bytes);
}

function fileKindOf(guest, absPath) {
  if (absPath === "/dev/null" || absPath === "/dev/con") return 3;
  if (guest.files.has(absPath)) return 1;
  if (guest.dirs.has(absPath)) return 2;
  return 0;
}
function guestStatInfo(guest, absPath, nowMs) {
  const kind = fileKindOf(guest, absPath);
  if (kind === 0) return null;
  const size = kind === 1 ? (guest.files.get(absPath)?.length ?? 0) : 0;
  return {
    kind,
    size,
    mode: kind === 1 ? 0o100644 : kind === 2 ? 0o040755 : 0o020666,
    uid: 0,
    gid: 0,
    atime: nowMs,
    mtime: nowMs,
    ctime: nowMs,
    nlink: kind === 2 ? 2 : 1,
  };
}

function makeOfd(kind, pathText, flags) {
  return { kind, path: pathText, flags, pos: 0 };
}
function createFdTable() {
  const fds = new Map();
  fds.set(0, { ofd: makeOfd("stdin", null, 0), closeOnExec: false });
  fds.set(1, { ofd: makeOfd("stdout", null, 1), closeOnExec: false });
  fds.set(2, { ofd: makeOfd("stderr", null, 1), closeOnExec: false });
  return fds;
}
function fdEntry(guest, fd) {
  return guest.fds.get(fd) ?? null;
}
function guestOpenFd(guest, absPath, mode) {
  if (mode < 1 || mode > 63 || !(mode & 3) || ((mode & 8) && !(mode & 4)) || ((mode & 48) && !(mode & 2))) return -22;
  const reading = (mode & 1) !== 0;
  const writing = (mode & 2) !== 0;
  const flags = (mode & 32) !== 0 ? 3 : writing ? (reading ? 2 : 1) : 0;
  if (absPath === "/dev/null") {
    let fd = 3;
    while (guest.fds.has(fd)) fd += 1;
    guest.fds.set(fd, { ofd: makeOfd("null", absPath, flags), closeOnExec: false });
    return fd;
  }
  const kind = fileKindOf(guest, absPath);
  if (kind === 2) {
    /* Opening directories read-only is allowed in ZerOS; keep a minimal entry. */
    if (flags !== 0) return -21;
    let fd = 3;
    while (guest.fds.has(fd)) fd += 1;
    guest.fds.set(fd, { ofd: { kind: "dir", path: absPath, flags, pos: 0 }, closeOnExec: false });
    return fd;
  }
  if (kind === 0) {
    if (!(mode & 4)) return -2;
    if (!guest.dirs.has(parentOf(absPath))) return -2;
    addGuestFile(guest, absPath, Buffer.alloc(0));
  } else if (kind !== 1) {
    return -2;
  } else if ((mode & 12) === 12) {
    return -17;
  }
  if (mode & 16) guest.files.set(absPath, Buffer.alloc(0));
  const ofd = makeOfd("file", absPath, flags);
  let fd = 3;
  while (guest.fds.has(fd)) fd += 1;
  guest.fds.set(fd, { ofd, closeOnExec: false });
  return fd;
}
function guestCloseFd(guest, fd) {
  if (fd < 0 || fd > 4096) return -9;
  const entry = guest.fds.get(fd);
  if (entry === undefined) return -9;
  guest.fds.delete(fd);
  return 0;
}
function readFromOfd(guest, entry, explicitOffset, count) {
  const ofd = entry.ofd;
  if (count < 0) return { status: -22 };
  const offset = explicitOffset ?? ofd.pos;
  if (ofd.kind === "dir") return { status: -21 };
  if (ofd.kind === "stdout" || ofd.kind === "stderr") return { status: -9 };
  if (ofd.kind === "stdin" && explicitOffset !== null) return { status: -29 };
  if (ofd.kind === "null") return { status: 0, data: Buffer.alloc(0) };
  if (ofd.kind === "stdin") {
    const source = guest.stdin;
    const start = Math.min(offset, source.length);
    const take = Math.min(count, source.length - start);
    const data = Buffer.from(source.subarray(start, start + take));
    ofd.pos = start + take;
    return { status: 0, data };
  }
  if (ofd.flags === 1 || ofd.flags === 3) return { status: -9 };
  const bytes = guest.files.get(ofd.path) ?? Buffer.alloc(0);
  const start = Math.min(offset, bytes.length);
  const take = Math.min(count, bytes.length - start);
  const data = Buffer.from(bytes.subarray(start, start + take));
  if (explicitOffset === null) ofd.pos = start + take;
  return { status: 0, data };
}
function writeToOfd(guest, entry, explicitOffset, data) {
  const ofd = entry.ofd;
  if ((ofd.kind === "stdout" || ofd.kind === "stderr") && explicitOffset !== null) return { status: -29 };
  if (ofd.kind === "stdout") {
    if (guest.maxStdoutWrite === 0) return { status: -5 };
    if (guest.maxStdoutWrite !== undefined) data = data.subarray(0, guest.maxStdoutWrite);
    guest.stdout.push(Buffer.from(data));
    ofd.pos += data.length;
    return { status: 0, wrote: data.length };
  }
  if (ofd.kind === "stderr") {
    guest.stderr.push(Buffer.from(data));
    ofd.pos += data.length;
    return { status: 0, wrote: data.length };
  }
  if (ofd.kind === "null") {
    ofd.pos += data.length;
    return { status: 0, wrote: data.length };
  }
  if (ofd.kind === "stdin" || ofd.kind === "dir") return { status: -9 };
  if (ofd.flags === 0) return { status: -9 };
  // Optional short writes and capacity errors for download recovery tests.
  if (guest.maxFileWrite !== undefined) data = data.subarray(0, guest.maxFileWrite);
  const explicit = explicitOffset !== null && explicitOffset !== undefined ? explicitOffset : null;
  let pos = explicit ?? ofd.pos;
  const current = guest.files.get(ofd.path) ?? Buffer.alloc(0);
  if (ofd.flags === 3 && explicit === null) pos = current.length;
  const end = pos + data.length;
  if (guest.fileCapacity !== undefined && end > guest.fileCapacity) return { status: -28 };
  let target = current;
  if (end > target.length) {
    const grown = Buffer.alloc(end);
    target.copy(grown);
    target = grown;
  } else {
    target = Buffer.from(target);
  }
  Buffer.from(data).copy(target, pos);
  guest.files.set(ofd.path, target);
  if (explicit === null) ofd.pos = end;
  return { status: 0, wrote: data.length };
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
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setImmediate(resolve));
}
function makeNet(rttMs = 0) {
  return {
    now: 0,
    oneWayMs: rttMs / 2,
    order: 0,
    timers: [],
    frames: [],
    events: [],
    requests: [],
    peer: null,
  };
}

const hardware = path.join(repo, 'ZerOS-PRO/Hardware');
let runtimePromise;
export function runtimeTools() {
  if (!runtimePromise) {
    const work = makeScratch('runner-');
    runtimePromise = loadRuntime(hardware, work).finally(() => removeScratch(work));
  }
  return runtimePromise;
}

export const netlibSources = 'netlib net niclocal nicchannel networkspace dhcp dns tcp http httpreq tls x509 https'
  .split(' ').map(name => path.join(nicDir, `${name}.obr`));

export function compileLibrary(name, sources, work) {
  const output = compileSources(sources, path.join(work, `${name}.zdll`), { flags: ['-shared', '--module-name', name] });
  return { name, bytes: readFileSync(output) };
}

export function compileNetlib(work) { return compileLibrary('netlib', netlibSources, work); }

export function compileCommand(name, work, { sources = [], libraries = [] } = {}) {
  const main = path.join(repo, `ZerOS-PRO/Resource/Bin/${name}.obr`);
  const imagePath = compileSources([main, ...sources], path.join(work, `${name}.zbin`));
  return { bytes: readFileSync(imagePath), imagePath, libraries };
}

export function compileCurlImage(work) {
  const netlib = compileNetlib(work);
  const curl = compileLibrary('curl', [path.join(repo, 'Driver/Curl/curl.obr')], work);
  const image = compileCommand('curl', work, { libraries: [curl, netlib] });
  return { image, imagePath: image.imagePath };
}

function nicFixture(net, guest, wire, link) {
  let pending;
  function exchange(request, operation) {
    if (!pending) {
      const entry = { request, done: false };
      entry.wait = Promise.resolve().then(operation).then(
        value => { entry.value = value; entry.done = true; },
        error => { entry.error = error; entry.done = true; },
      );
      pending = entry;
    }
    assert.deepEqual(request, pending.request);
    if (!pending.done) return null;
    const { value, error } = pending;
    pending = undefined;
    if (error) throw error;
    return value;
  }
  let resumed = false;
  const submit = input => {
    if (input.readBigUInt64LE() === 256n) {
      const rx = input.readBigUInt64LE(8);
      const tx = input.readBigUInt64LE(16);
      assert.deepEqual([rx, tx], [1n, 1n]);
      const name = input.subarray(24).toString();
      const kind = name === 'loopback' ? 0 : name.startsWith('udp:') ? 1 : name === 'virtual' || name.startsWith('virtual:') ? 2 : name === 'radio' ? 3 : -1;
      assert.notEqual(kind, -1, `unexpected transport ${name}`);
      if (link) assert.equal(name, 'virtual', 'Rust regression uses a private loopback-hosted virtual segment');
      net.events.push({ at: net.now, peer: 'link', name });
      if (name !== 'virtual') net.events.push({ at: net.now, peer: 'config', text: name === 'radio' ? 'radio:link' : name });
      return words(0, kind, rx, tx, 1500, net.peer.stationMac ?? 0x020000000001n, kind === 3 ? 1 : 0);
    }
    const request = wire.decodeNicRequest(Uint8Array.from(input));
    switch (request.op) {
      case wire.NicOpLink:
        return wire.encodeNicLinkReply({ up: true, mtu: 1500, mac: 0x020000000001n, internal: false });
      case wire.NicOpTxQueue: {
        const frames = wire.decodeNicBatch(request.batch);
        if (link) return exchange(input, async () => {
          const reply = await link.sendFramesQueue(request.queue, frames);
          assert.equal(reply.status, 0);
          assert.equal(reply.sent, BigInt(frames.length));
          return wire.encodeNicTxReply(reply.sent);
        });
        for (const frame of frames) (net.onFrame ?? handleGuestFrame)(net, guest, frame);
        return wire.encodeNicTxReply(BigInt(frames.length));
      }
      case wire.NicOpRxQueue: {
        if (link) return exchange(input, async () => {
          const reply = await link.receiveQueue(request.queue, request.limit, request.waitMs);
          if (reply.status === wire.NicWireStatus.Again) return wire.encodeNicErrorReply(reply.status);
          assert.equal(reply.status, 0);
          return wire.encodeNicRxReply(wire.encodeNicBatch(reply.frames ?? []));
        });
        // Yield once so the in-memory TLS peer can deliver queued callbacks.
        if (!resumed) { resumed = true; return null; }
        resumed = false;
        const wait = Number(request.waitMs ?? 0n);
        const before = net.now;
        const end = net.now + wait;
        while (!guest.rxQueue.some(item => item.at <= net.now) && !guest.interruptNic && net.now < end) {
          net.now = Math.min(end, guest.rxQueue[0]?.at ?? Infinity, ...net.timers.map(timer => timer.at));
          while (fireDueTimer(net)) { /* deliver due peer actions */ }
        }
        if (net.now > before) guest.waitLog.push(net.now - before);
        const packets = [];
        let remaining = Number(request.limit);
        while (guest.rxQueue[0]?.at <= net.now && guest.rxQueue[0].frame.length + 8 <= remaining) {
          const { frame } = guest.rxQueue.shift();
          remaining -= frame.length + 8;
          packets.push(frame);
        }
        if (packets.length) net.events.push({ at: net.now, peer: 'rx-batch', frames: packets.length,
          bytes: Number(request.limit) - remaining });
        return packets.length ? wire.encodeNicRxReply(wire.encodeNicBatch(packets))
          : wire.encodeNicErrorReply(wire.NicWireStatus.Again);
      }
      default: assert.fail(`unexpected ZNC2 request ${request.op}`);
    }
  };
  return { submit, get waiting() { return pending?.wait; } };
}

const errorStatus = status => ({ '-22': 1, '-2': 10, '-17': 17, '-20': 18, '-21': 19,
  '-25': 21, '-28': 23, '-9': 24, '-29': 27 }[status] ?? 14);

export async function runGuestScenario(image, options = {}) {
  const { Runtime, wire } = await runtimeTools();
  const guest = {
    files: new Map(), dirs: new Set(['/', '/tmp', '/dev']), fds: createFdTable(), cwd: options.cwd ?? '/',
    stdin: Buffer.from(options.stdin ?? ''), stdout: [], stderr: [], frames: [], rxQueue: [],
    maxFileWrite: options.maxFileWrite, maxStdoutWrite: options.maxStdoutWrite, fileCapacity: options.fileCapacity,
    waitLog: [], sleepLog: [], signalHandlers: new Map(), signalPending: 0n, signalMask: 0n,
  };
  seedBaseFiles(guest, options);
  for (const dir of options.dirs ?? []) {
    const absolute = normalizeGuestPath('/', dir);
    ensureParentDirs(guest.dirs, absolute);
    guest.dirs.add(absolute);
  }
  const net = options.network ?? makeNet(options.rttMs ?? 0);
  if (!options.network) net.peer = new PeerServer(net, guest, options.peer ?? {});
  options.setupPeer?.(net, guest);
  const signalAt = options.signalAtMs ?? options.signalAt;
  if (signalAt !== undefined) {
    const signal = options.signalNumber ?? 2;
    net.timers.push({ at: signalAt, order: net.order++, run() {
      assert.equal(guest.signalHandlers.get(signal), 2, `signal ${signal} registered before delivery`);
      guest.signalPending |= 1n << BigInt(signal);
      guest.interruptNic = true;
    } });
  }
  const nic = nicFixture(net, guest, wire, options.link);
  const realTimeStart = options.link ? performance.now() : null;
  const device = 0x140000001n;
  let channelOpen = false;
  let reply = Buffer.alloc(0);
  let exit;
  let random = 0x12345678;
  const start = 0x20000000n;
  const memory = Buffer.alloc(64 * 1024 * 1024);
  const allocations = new Map();
  let next = start;
  let peakMapped = 0;
  let mapped = 0;
  const argv = options.argv ?? ['curl', ...(options.args ?? [])];
  const services = new Map();
  const absolute = (input, offset) => {
    const count = Number(input.readBigUInt64LE(offset));
    assert.equal(input.length, offset + 8 + count);
    return normalizeGuestPath(guest.cwd, input.subarray(offset + 8).toString('utf8'));
  };
  const { core, modules, stackTop } = startProcess(Runtime, image.bytes ?? image, {
    argv, env: options.env, libraries: image.libraries,
    mappings: [{ start, memory, readable: true, writable: true, executable: false }, ...(options.mappings ?? [])],
    dispatch(op, input) {
      services.set(op, (services.get(op) ?? 0) + 1);
      const arg = index => input.readBigUInt64LE(index * 8);
      const fd = input.length >= 8 ? Number(arg(0)) : -1;
      switch (op) {
        case 1: return words(23, 1, 23, 0, 0);
        case 4: exit = fd; return 0;
        case 5: {
          const handle = guestOpenFd(guest, absolute(input, 8), fd);
          return handle < 0 ? errorStatus(handle) : words(handle);
        }
        case 6: {
          if (arg(0) === device) { channelOpen = false; reply = Buffer.alloc(0); return 0; }
          const status = guestCloseFd(guest, fd);
          return status ? errorStatus(status) : 0;
        }
        case 7: case 9: {
          const count = Number(arg(op === 7 ? 1 : 2));
          if (arg(0) === device) {
            assert.ok(channelOpen && reply.length && count <= 4096);
            const part = reply.subarray(0, count);
            reply = reply.subarray(part.length);
            return Buffer.concat([words(part.length), part]);
          }
          const entry = fdEntry(guest, fd);
          if (!entry) return 24;
          const result = readFromOfd(guest, entry, op === 9 ? Number(arg(1)) : null, count);
          return result.status ? errorStatus(result.status) : Buffer.concat([words(result.data.length), result.data]);
        }
        case 8: case 10: {
          const header = op === 8 ? 16 : 24;
          const data = input.subarray(header);
          assert.equal(data.length, Number(arg(op === 8 ? 1 : 2)));
          if (arg(0) === device) {
            assert.ok(channelOpen && !reply.length);
            const result = nic.submit(data);
            if (result === null) return null;
            reply = Buffer.from(result);
            return words(data.length);
          }
          const entry = fdEntry(guest, fd);
          if (!entry) return 24;
          const result = writeToOfd(guest, entry, op === 10 ? Number(arg(1)) : null, data);
          return result.status ? errorStatus(result.status) : words(result.wrote);
        }
        case 11: {
          const entry = fdEntry(guest, fd);
          if (!entry) return 24;
          if (entry.ofd.kind !== 'file') return 27;
          entry.ofd.pos = Number(arg(1));
          return words(arg(1));
        }
        case 12: return fdEntry(guest, fd) ? 0 : 24;
        case 15: case 55: {
          const entry = op === 55 ? fdEntry(guest, fd) : null;
          const pathname = op === 55 ? entry?.ofd.path : absolute(input, 0);
          const info = pathname && guestStatInfo(guest, pathname, epochBaseMs + net.now);
          if (!info || info.kind > 2) return 10;
          return words(1, info.kind, info.size, BigInt(Math.floor(info.mtime)) * 1_000_000n, info.mode & 0o777, info.uid, info.gid);
        }
        case 18: {
          const size = arg(2);
          assert.deepEqual([arg(0), arg(1), arg(3), arg(4)], [0n, 0n, 3n, 1n]);
          const rounded = (size + 4095n) & ~4095n;
          let ptr = next;
          for (const [at, allocation] of allocations) {
            if (!allocation.live && allocation.rounded >= rounded) { ptr = at; break; }
          }
          if (ptr === next) next += rounded;
          if (next > start + BigInt(memory.length)) return 6;
          allocations.set(ptr, { size, rounded, live: true });
          memory.fill(0, Number(ptr - start), Number(ptr - start + rounded));
          mapped += Number(rounded);
          peakMapped = Math.max(mapped, peakMapped);
          return words(ptr);
        }
        case 19: {
          const allocation = allocations.get(arg(0));
          assert.ok(allocation?.live && allocation.size === arg(1));
          allocation.live = false;
          mapped -= Number(allocation.rounded);
          return 0;
        }
        case 22:
          assert.deepEqual(input, words(6, 3));
          assert.equal(channelOpen, false);
          channelOpen = true;
          return words(device);
        case 24: {
          const until = Number(arg(0)) / 1e6;
          guest.sleepLog.push(Math.max(0, until - net.now));
          net.now = Math.max(until, net.now);
          return words(Math.floor(net.now * 1e6));
        }
        case 28:
          assert.deepEqual(input, words(device, 5));
          if (guest.interruptNic) { guest.interruptNic = false; return 12; }
          return reply.length ? words(1) : 13;
        case 30: { const data = Buffer.from(guest.cwd); return Buffer.concat([words(data.length), data]); }
        case 32: {
          const dir = absolute(input, 8);
          if (fileKindOf(guest, dir)) return 17;
          if (!guest.dirs.has(parentOf(dir))) return 10;
          guest.dirs.add(dir);
          return 0;
        }
        case 33: return guest.files.delete(absolute(input, 0)) ? 0 : 10;
        case 34: {
          const split = 8 + Number(arg(0));
          const from = absolute(input.subarray(0, split), 0);
          const to = absolute(input.subarray(split), 0);
          const bytes = guest.files.get(from);
          if (!bytes || !guest.dirs.has(parentOf(to))) return 10;
          guest.files.set(to, bytes);
          guest.files.delete(from);
          return 0;
        }
        case 40: {
          const data = Buffer.alloc(fd);
          for (let i = 0; i < data.length; i++) {
            random ^= random << 13; random ^= random >>> 17; random ^= random << 5;
            data[i] = random & 255;
          }
          return Buffer.concat([words(data.length), data]);
        }
        case 41: {
          if (realTimeStart !== null) net.now = Math.max(net.now, performance.now() - realTimeStart);
          const now = BigInt(Math.floor(net.now * 1e6));
          return words(now, BigInt(options.epochMs ?? epochBaseMs) * 1_000_000n + now);
        }
        case 46: return fdEntry(guest, fd) ? 21 : 24;
        case 84: {
          assert.equal(input.length, 24);
          const signal = Number(arg(1));
          const value = arg(2);
          if (fd < 1 || fd > 4) return 1;
          if (fd === 1 || fd === 3) {
            if (signal < 1 || signal > 31 || signal === 9 || signal === 19) return 1;
          } else if (signal !== 0) return 1;
          if (fd === 1) {
            if (value > 2n) return 1;
            const old = guest.signalHandlers.get(signal) ?? 0;
            guest.signalHandlers.set(signal, Number(value));
            if (value === 1n) guest.signalPending &= ~(1n << BigInt(signal));
            return words(old);
          }
          if ((fd === 2 || fd === 3) && value !== 0n) return 1;
          if (fd === 2) return words(guest.signalPending);
          if (fd === 3) {
            const bit = 1n << BigInt(signal);
            const old = (guest.signalPending & bit) === 0n ? 0 : 1;
            guest.signalPending &= ~bit;
            return words(old);
          }
          if (value > 4294967294n || (value & 524801n) !== 0n) return 1;
          const old = guest.signalMask;
          guest.signalMask = value;
          return words(old);
        }
        default: assert.fail(`unexpected ZKABI2 operation ${op}`);
      }
    },
  });
  const maxSlices = options.maxSlices ?? 12000;
  for (let slice = 0; slice < maxSlices; slice++) {
    while (fireDueTimer(net)) { /* deliver due peer actions */ }
    const stop = core.runSlice(1_000_000);
    if (exit !== undefined || stop.kind === 'halt') {
      const stdout = Buffer.concat(guest.stdout);
      const stderr = Buffer.concat(guest.stderr);
      return { guest, net, stdout, stderr, files: guest.files, stdoutText: stdout.toString(), stderrText: stderr.toString(),
        status: exit ?? Number(BigInt.asIntN(64, core.getRegister(0))), requests: net.requests, events: net.events,
        elapsed: net.now, waitLog: guest.waitLog, sleepLog: guest.sleepLog, peakMapped, argv, services };
    }
    if (!['service-wait', 'yield', 'limit'].includes(stop.kind)) {
      const pc = stop.fault?.pc ?? core.pc;
      const module = modules.find(({ plan }) => plan.mappings.some(segment => pc >= segment.address && pc < segment.address + segment.mappedBytes));
      const code = module?.plan.mappings.find(segment => segment.sectionType === 1);
      assert.fail(`${options.name ?? 'guest'}: ${stop.fault?.message ?? stop.kind} ` +
        `(module=${module?.moduleName ?? 'main'}, codeOffset=${code ? pc - code.address : '-'}, address=${stop.fault?.address ?? '-'}, stackTop=${stackTop}, ` +
        `ops=${[...services].map(([op, count]) => `${op}:${count}`).join(',')})`);
    }
    assert.ok(net.now <= (options.maxVirtualMs ?? 600000), 'virtual time budget exceeded');
    if (nic.waiting) await nic.waiting;
    else if (options.link) await new Promise(resolve => setImmediate(resolve));
    else if (stop.kind !== 'limit') await flushAsync();
  }
  assert.fail(`${options.name ?? 'guest'} exceeded ZCP3 instruction budget`);
}
// Feed the same deterministic HTTP/TLS peer from a real guest NIC session.
// In this mode the browser drives the guest clock, not the native test loop.
export function createWirePeer(options = {}) {
  const net = makeNet();
  const guest = { frames: [], rxQueue: [] };
  net.peer = new PeerServer(net, guest, options);
  return {
    requests: net.requests,
    events: net.events,
    accept(frame) {
      net.now = performance.now();
      handleGuestFrame(net, guest, frame);
    },
    drain() {
      net.now = performance.now();
      while (fireDueTimer(net)) { /* deliver ready response fragments */ }
      return guest.rxQueue.splice(0).map(item => item.frame);
    },
  };
}

export function seedBaseFiles(guest, options = {}) {
  addGuestFile(guest, "/etc/network.conf", options.config ?? "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\ndns=10.0.0.1\n");
  if (!options.omitDefaultCa) addGuestFile(guest, "/etc/ssl/certs/ca-bundle.pem", defaultCaBundle());
  addGuestFile(guest, "/etc/hosts", "10.0.0.1 peer.test server.test other.test wrong.test\n");
  addGuestFile(guest, "/etc/passwd", "root:x:0:0:root:/home/root:/bin/sh\n");
  addGuestFile(guest, "/etc/group", "root:x:0:\n");
  const files = options.files;
  if (files instanceof Map) {
    for (const [key, value] of files) addGuestFile(guest, key, value);
  } else if (files !== undefined) {
    for (const [key, value] of Object.entries(files)) addGuestFile(guest, key, value);
  }
}

export function resultFile(result, pathText) {
  const abs = normalizeGuestPath("/", pathText);
  const value = result.files.get(abs);
  return value === undefined ? null : Buffer.from(value);
}
export function resultFileText(result, pathText) {
  const bytes = resultFile(result, pathText);
  return bytes === null ? null : bytes.toString("utf8");
}

/* ---------------- compilation helpers ---------------- */
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
export function compileSources(sources, output, options = {}) {
  const dirs = options.includeDirs ?? includeDirs;
  const flags = options.flags ?? [];
  const args = [...sources, ...flags, ...dirs.flatMap((dir) => ["-I", dir]), "-o", output];
  mkdirSync(path.dirname(output), { recursive: true });
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 600000 });
  if (result.status !== 0) {
    fail(`obrc compile failed (${output})\n${result.stdout ?? ""}${result.stderr ?? ""}\nargs: ${args.join(" ")}`);
  }
  return output;
}

export function makeScratch(prefix = "curl-harness-") {
  const root = process.env.CURL_WORKDIR ?? process.env.ZEROS_BUILD_TEST_TMP ?? tmpdir();
  mkdirSync(root, { recursive: true });
  return mkdtempSync(path.join(root, prefix));
}

export function removeScratch(dir) {
  if (process.env.CURL_KEEP_WORK === "1") return;
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* ignore */ }
}
