/**
 * Shared deterministic test harness for the ZerOS curl command.
 *
 * Runs a compiled guest program (ZNB1 legacy executable) on the native CPU
 * interpreter with:
 *   - simulated Ethernet/ARP/IPv4/UDP/TCP peer, DHCP/DNS, HTTP/HTTPS server,
 *     HTTP proxy (absolute-form and CONNECT), and TLS 1.3 certificate
 *     fixtures;
 *   - virtual time (no real sleeps) with exact wait logging so busy waits and
 *     100ms polling can be detected;
 *   - guest filesystem (open/read/write/append/stat/mkdir/unlink/rename),
 *     process argument/environment block, stdin, stdout and stderr.
 *
 * The harness is self-contained and does not touch host network sockets or
 * ports.
 */
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import console from "node:console";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setImmediate } from "node:timers";
import { Duplex } from "node:stream";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { fileURLToPath, URL, URLSearchParams } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
export const repo = path.resolve(here, "..");
const suffix = process.platform === "win32" ? ".exe" : "";
export const obrc = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", `obrc${suffix}`);
const nicDir = path.join(repo, "Driver/Nic");
export const includeDirs = [
  path.join(repo, "Driver/Curl"),
  nicDir,
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
  path.join(repo, "ZerOS-PRO/Resource/Bin"),
  path.join(repo, "ZerOS-PRO/Resource/Bin/lib"),
  path.join(repo, "ZerOS-PRO/Resource/User"),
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

const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Native } from "./Native/NativeRun";
      export { ZerOS as State } from "./Structure/NativeState";`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "curl-harness-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const nativeModule = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
export const stepNative = nativeModule.Native.Hardware.Cpu.stepNative;
export const nativeFaultDetail = nativeModule.Native.Hardware.Cpu.nativeFaultDetail;
export const freshNativeState = nativeModule.State.Hardware.Cpu.freshNativeState;

export const bufferBytes = 64 * 1024 * 1024;
/* Guest images are loaded at bit 0 and may be several MiB (the static curl
   image with netlib is ~3.4 MiB). Keep the process home window + arg block
   well clear of the image while leaving room for the guest heap. */
export const homeBit = 268435456n; // 32 MiB in bytes
export const entryBit = 96n;
export const argBlockBits = 4194304n;
const epochBaseMs = 1798761600000; // 2027-01-01T00:00:00Z fixed wall base; virtual time adds to it
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;

const peerMac = 35184372088833n; // 20:00:00:00:00:01
const clientIp = 167772162; // 10.0.0.2
const peerIp = 167772161; // 10.0.0.1
const offeredIp = 167772180; // 10.0.0.20
const dhcpDnsIp = 167772211; // 10.0.0.51

function fail(message) { throw new Error(message); }
export function expect(condition, message) { if (!condition) fail(message); }
function signed(value) {
  const bits = BigInt(value) & wordMask;
  return bits >= signBit ? bits - (wordMask + 1n) : bits;
}
export function readI64(memory, bit) {
  const at = Number(bit / 8n);
  let value = 0n;
  for (let index = 0; index < 8; index += 1) value |= BigInt(memory[at + index] ?? 0) << BigInt(index * 8);
  return signed(value);
}
export function writeI64(memory, bit, value) {
  const at = Number(bit / 8n);
  let bits = signed(value) & wordMask;
  for (let index = 0; index < 8; index += 1) {
    memory[at + index] = Number(bits & 255n);
    bits >>= 8n;
  }
}
export function readI32(memory, bit) {
  const at = Number(bit / 8n);
  let value = 0;
  for (let index = 0; index < 4; index += 1) value |= (memory[at + index] ?? 0) << (index * 8);
  return value | 0;
}
export function writeI32(memory, bit, value) {
  const at = Number(bit / 8n);
  let bits = value >>> 0;
  for (let index = 0; index < 4; index += 1) {
    memory[at + index] = bits & 255;
    bits >>>= 8;
  }
}
export function readBytes(memory, bit, length) {
  const at = Number(bit / 8n);
  return Uint8Array.from(memory.subarray(at, at + Number(length)));
}
export function writeBytes(memory, bit, bytes) {
  memory.set(bytes, Number(bit / 8n));
}
export function makePort(memory) {
  return {
    limitBit: BigInt(memory.length) * 8n,
    load(bit) { return memory[Number(bit / 8n)] ?? 0; },
    store(bit, value) {
      const index = Number(bit / 8n);
      if (index < 0 || index >= memory.length) fail(`write out of range ${bit.toString()}`);
      memory[index] = value & 255;
    },
    loadNumber(bit) { return memory[bit >> 3] ?? 0; },
    storeNumber(bit, value) {
      const index = Number(bit >> 3);
      if (index < 0 || index >= memory.length) fail(`write out of range ${bit}`);
      memory[index] = value & 255;
    },
  };
}
export function loadImage(fileOrBytes) {
  const bytes = Buffer.isBuffer(fileOrBytes) || fileOrBytes instanceof Uint8Array
    ? fileOrBytes
    : readFileSync(fileOrBytes);
  if (bytes.length < 16 || bytes[0] !== 0x5a || bytes[1] !== 0x4e || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    fail("image is not a native ZNB1 image");
  }
  if (bytes.length > bufferBytes) fail("image too large");
  const memory = new Uint8Array(bufferBytes);
  memory.set(bytes, 0);
  return memory;
}

/* ---------------- virtual Ethernet helpers ---------------- */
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
function baseName(pathText) {
  if (pathText === "/") return "/";
  const index = pathText.lastIndexOf("/");
  return pathText.slice(index + 1);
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

function readCountedHome(memory, baseBit) {
  const length = Number(readI64(memory, baseBit));
  if (length < 0 || length > 65536) return null;
  return Buffer.from(readBytes(memory, baseBit + 64n, length)).toString("utf8");
}
function readCStringByteAddr(memory, byteAddr) {
  const base = Number(byteAddr) * 8;
  const bytes = [];
  for (let index = 0; index < 8192; index += 1) {
    const value = memory[(base >> 3) + index] ?? 0;
    if (value === 0) break;
    bytes.push(value);
  }
  return Buffer.from(bytes).toString("utf8");
}
function writeCStringByteAddr(memory, byteAddr, text) {
  const bytes = Buffer.from(text, "utf8");
  const at = Number(byteAddr);
  memory.set(bytes, at);
  memory[at + bytes.length] = 0;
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
function guestOpenFd(guest, absPath, flags) {
  if (flags < 0 || flags > 3) return -22;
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
    if (flags !== 1 && flags !== 3) return -2;
    if (!guest.dirs.has(parentOf(absPath))) return -2;
    addGuestFile(guest, absPath, Buffer.alloc(0));
  } else if (kind !== 1) {
    return -2;
  }
  if (flags === 1) guest.files.set(absPath, Buffer.alloc(0));
  let ofd;
  if (!guest.openOfds) guest.openOfds = new Map();
  if (flags === 3 || flags === 1) {
    ofd = makeOfd("file", absPath, flags);
    if (flags === 3) ofd.pos = guest.files.get(absPath)?.length ?? 0;
    guest.openOfds.set(absPath, ofd);
  } else {
    ofd = makeOfd("file", absPath, flags);
    guest.openOfds.set(absPath, ofd);
  }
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
  const offset = explicitOffset !== null && explicitOffset !== undefined ? Math.max(explicitOffset, ofd.pos) : ofd.pos;
  if (ofd.kind === "stdout" || ofd.kind === "stderr" || ofd.kind === "dir") return { status: -9 };
  if (ofd.kind === "null") { ofd.pos = offset; return { status: 0, data: Buffer.alloc(0) }; }
  if (ofd.kind === "stdin") {
    const source = guest.stdin;
    const start = Math.min(offset, source.length);
    const take = Math.min(count, source.length - start);
    const data = Buffer.from(source.subarray(start, start + take));
    ofd.pos = start + take;
    return { status: 0, data };
  }
  if (ofd.flags === 1) return { status: -9 };
  const bytes = guest.files.get(ofd.path) ?? Buffer.alloc(0);
  const start = Math.min(offset, bytes.length);
  const take = Math.min(count, bytes.length - start);
  const data = Buffer.from(bytes.subarray(start, start + take));
  ofd.pos = start + take;
  return { status: 0, data };
}
function writeToOfd(guest, entry, explicitOffset, data) {
  const ofd = entry.ofd;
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
  if (guest.fileCapacity !== undefined && ofd.pos + data.length > guest.fileCapacity) return { status: -28 };
  const explicit = explicitOffset !== null && explicitOffset !== undefined ? explicitOffset : null;
  let pos = explicit !== null ? Math.max(explicit, ofd.pos) : ofd.pos;
  const current = guest.files.get(ofd.path) ?? Buffer.alloc(0);
  if (ofd.flags === 3) pos = Math.max(pos, current.length);
  const end = pos + data.length;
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
  ofd.pos = end;
  return { status: 0, wrote: data.length };
}

function fillSyscallStat(memory, byteAddr, info) {
  const baseBit = Number(byteAddr) * 8;
  memory.fill(0, Number(byteAddr), Number(byteAddr) + 128);
  writeI64(memory, BigInt(baseBit), 1n);
  writeI64(memory, BigInt(baseBit) + 64n, 1n);
  writeI32(memory, BigInt(baseBit) + 128n, info.mode);
  writeI32(memory, BigInt(baseBit) + 160n, info.nlink);
  writeI32(memory, BigInt(baseBit) + 192n, info.uid);
  writeI32(memory, BigInt(baseBit) + 224n, info.gid);
  writeI64(memory, BigInt(baseBit) + 320n, BigInt(info.size));
  writeI32(memory, BigInt(baseBit) + 384n, 4096);
  writeI64(memory, BigInt(baseBit) + 448n, BigInt(Math.ceil(info.size / 512)));
  const sec = Math.floor(info.mtime / 1000);
  const nsec = (info.mtime % 1000) * 1000000;
  writeI64(memory, BigInt(baseBit) + 640n, BigInt(sec));
  writeI64(memory, BigInt(baseBit) + 704n, BigInt(nsec));
}

/* ---------------- guest services ---------------- */
function handleSyscall(net, guest, nr, a0, a1, a2, a3) {
  const memory = guest.memory;
  const nowMs = Math.floor(net.now);
  if (nr === 0) return 0n;
  if (nr === 1 || nr === 2) {
    guest.exitCode = Number(a0);
    guest.halted = true;
    return 0n;
  }
  if (nr === 3) return 1n;
  if (nr === 4 || nr === 5) return nr === 3 ? 1n : 1n;
  if (nr === 6 || nr === 7) {
    let pathText;
    let flags;
    if (nr === 6) {
      pathText = readCStringByteAddr(memory, a0);
      flags = Number(a1);
    } else {
      if (Number(a0) !== -100) {
        /* Only absolute paths and AT_FDCWD are supported by this harness. */
        if (!readCStringByteAddr(memory, a1).startsWith("/")) return -9n;
      }
      pathText = readCStringByteAddr(memory, a1);
      flags = Number(a2);
    }
    const abs = normalizeGuestPath(guest.cwd, pathText);
    const fd = guestOpenFd(guest, abs, flags);
    return BigInt(fd);
  }
  if (nr === 8) return BigInt(guestCloseFd(guest, Number(a0)));
  if (nr === 9) {
    const entry = fdEntry(guest, Number(a0));
    if (entry === undefined) return -9n;
    const count = Number(a2);
    if (count < 0) return -22n;
    const result = readFromOfd(guest, entry, null, count);
    if (result.status !== 0) return BigInt(result.status);
    const addressBit = BigInt(a1) * 8n;
    if (result.data.length > 0) writeBytes(memory, addressBit, result.data);
    return BigInt(result.data.length);
  }
  if (nr === 10) {
    const entry = fdEntry(guest, Number(a0));
    if (entry === undefined) return -9n;
    const count = Number(a2);
    if (count < 0) return -22n;
    const data = Buffer.from(readBytes(memory, BigInt(a1) * 8n, count));
    const result = writeToOfd(guest, entry, null, data);
    if (result.status !== 0) return BigInt(result.status);
    return BigInt(result.wrote);
  }
  if (nr === 13) {
    const entry = fdEntry(guest, Number(a0));
    if (entry === undefined) return -9n;
    const ofd = entry.ofd;
    if (ofd.kind === "stdout" || ofd.kind === "stderr" || ofd.kind === "stdin") return -29n;
    const offset = Number(readI64(memory, BigInt(a1) * 8n));
    const whence = Number(a2);
    let next = offset;
    if (whence === 1) next = ofd.pos + offset;
    else if (whence === 2) next = (ofd.kind === "file" ? (guest.files.get(ofd.path)?.length ?? 0) : 0) + offset;
    else if (whence !== 0) return -22n;
    if (next < 0) return -22n;
    ofd.pos = next;
    return BigInt(next);
  }
  if (nr === 14) {
    const source = guest.fds.get(Number(a0));
    if (source === undefined) return -9n;
    let fd = 3;
    while (guest.fds.has(fd)) fd += 1;
    guest.fds.set(fd, { ofd: { ...source.ofd }, closeOnExec: false });
    return BigInt(fd);
  }
  if (nr === 15 || nr === 16) {
    const from = Number(a0);
    const to = Number(a1);
    if (from < 0 || to < 0 || to > 63) return -9n;
    if (from === to) return BigInt(to);
    const source = guest.fds.get(from);
    if (source === undefined) return -9n;
    guest.fds.set(to, { ofd: { ...source.ofd }, closeOnExec: false });
    if (nr === 15) guest.fds.delete(from);
    return BigInt(to);
  }
  if (nr === 23) {
    const entry = fdEntry(guest, Number(a0));
    if (entry === undefined) return -9n;
    const ofd = entry.ofd;
    let info;
    if (ofd.kind === "file") info = guestStatInfo(guest, ofd.path, epochBaseMs + nowMs) ?? { kind: 1, size: 0, mode: 0o100600, uid: 0, gid: 0, atime: 0, mtime: epochBaseMs + nowMs, ctime: epochBaseMs + nowMs, nlink: 1 };
    else if (ofd.kind === "stdin") info = { kind: 3, size: guest.stdin.length, mode: 0o020600, uid: 0, gid: 0, atime: 0, mtime: 0, ctime: 0, nlink: 1 };
    else if (ofd.kind === "null") info = { kind: 3, size: 0, mode: 0o020666, uid: 0, gid: 0, atime: 0, mtime: 0, ctime: 0, nlink: 1 };
    else info = { kind: 3, size: 0, mode: 0o020600, uid: 0, gid: 0, atime: 0, mtime: 0, ctime: 0, nlink: 1 };
    fillSyscallStat(memory, Number(a1), info);
    return 0n;
  }
  if (nr === 36) {
    if (Number(a0) === 0 || Number(a0) === -1) return -10n;
    return -10n;
  }
  if (nr === 53 || nr === 54 || nr === 55 || nr === 56) return 0n;
  if (nr === 67 || nr === 68) {
    const abs = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a0));
    const info = guestStatInfo(guest, abs, epochBaseMs + nowMs);
    if (info === null) return -2n;
    fillSyscallStat(memory, Number(a1), info);
    return 0n;
  }
  if (nr === 69) {
    const abs = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a0));
    const how = Number(a1);
    if (how < 0 || how > 7) return -22n;
    if (fileKindOf(guest, abs) === 0) return -2n;
    return 0n;
  }
  if (nr === 70) {
    const abs = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a0));
    if (fileKindOf(guest, abs) === 0) return -2n;
    return 0n;
  }
  if (nr === 71) {
    return fdEntry(guest, Number(a0)) === undefined ? -9n : 0n;
  }
  if (nr === 72 || nr === 73) {
    if (nr === 72) {
      const abs = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a0));
      return fileKindOf(guest, abs) === 0 ? -2n : 0n;
    }
    return fdEntry(guest, Number(a0)) === undefined ? -9n : 0n;
  }
  if (nr === 74) {
    const abs = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a0));
    if (fileKindOf(guest, abs) !== 0) return -17n;
    if (!guest.dirs.has(parentOf(abs))) return -2n;
    guest.dirs.add(abs);
    return 0n;
  }
  if (nr === 76 || nr === 77) {
    const abs = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a0));
    const kind = fileKindOf(guest, abs);
    if (kind === 0) return -2n;
    if (kind === 2) {
      if (nr === 77) return -21n;
      for (const file of guest.files.keys()) {
        if (file !== abs && file.startsWith(abs + "/")) return -39n;
      }
      for (const dir of guest.dirs) {
        if (dir !== abs && dir.startsWith(abs + "/")) return -39n;
      }
      guest.dirs.delete(abs);
      return 0n;
    }
    guest.files.delete(abs);
    return 0n;
  }
  if (nr === 78) {
    const from = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a0));
    const to = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a1));
    const kind = fileKindOf(guest, from);
    if (kind === 0) return -2n;
    if (kind === 1) {
      guest.files.set(to, guest.files.get(from));
      guest.files.delete(from);
      ensureParentDirs(guest.dirs, to);
      return 0n;
    }
    if (kind === 2) {
      guest.dirs.delete(from);
      guest.dirs.add(to);
      return 0n;
    }
    return -1n;
  }
  if (nr === 82) {
    const size = Number(a1);
    const needed = guest.cwd.length + 1;
    if (size < needed) return -34n;
    writeCStringByteAddr(memory, Number(a0), guest.cwd);
    return a0;
  }
  if (nr === 83) {
    const abs = normalizeGuestPath(guest.cwd, readCStringByteAddr(memory, a0));
    if (!guest.dirs.has(abs)) return -2n;
    guest.cwd = abs;
    return 0n;
  }
  if (nr === 85) {
    const old = guest.umask ?? 0o022;
    guest.umask = Number(a0) & 0o777;
    return BigInt(old);
  }
  if (nr === 91) {
    const baseBit = BigInt(a1) * 8n;
    writeI64(memory, baseBit, BigInt(Math.floor(nowMs / 1000)));
    writeI64(memory, baseBit + 64n, BigInt((nowMs % 1000) * 1000000));
    return 0n;
  }
  if (nr === 92) {
    const baseBit = BigInt(a0) * 8n;
    const seconds = Number(readI64(memory, baseBit));
    const nanos = Number(readI64(memory, baseBit + 64n));
    if (seconds < 0 || nanos < 0 || nanos >= 1000000000) return -22n;
    const ms = seconds * 1000 + Math.ceil(nanos / 1000000);
    guest.sleepLog.push(ms);
    net.now += ms;
    guest.yieldAfterSvc = true;
    return 0n;
  }
  if (nr === 93) {
    const baseBit = BigInt(a2) * 8n;
    const seconds = Number(readI64(memory, baseBit));
    const nanos = Number(readI64(memory, baseBit + 64n));
    if (seconds < 0 || nanos < 0 || nanos >= 1000000000) return -22n;
    const ms = seconds * 1000 + Math.ceil(nanos / 1000000);
    guest.sleepLog.push(ms);
    net.now += ms;
    if (Number(a3) !== 0) {
      writeI64(memory, BigInt(a3) * 8n, 0n);
      writeI64(memory, BigInt(a3) * 8n + 64n, 0n);
    }
    guest.yieldAfterSvc = true;
    return 0n;
  }
  if (nr === 94) {
    const ticks = nowMs;
    if (Number(a0) !== 0) {
      const baseBit = BigInt(a0) * 8n;
      writeI64(memory, baseBit, BigInt(ticks));
      writeI64(memory, baseBit + 64n, 0n);
      writeI64(memory, baseBit + 128n, 0n);
      writeI64(memory, baseBit + 192n, 0n);
    }
    return BigInt(ticks);
  }
  if (nr === 95) {
    const which = Number(a0);
    if (which === 0) return 4096n;
    if (which === 2) return 1000n;
    if (which === 4) return 64n;
    if (which === 30) return 4096n;
    if (which === 84) return 1n;
    if (which === 200) return 4096n;
    if (which === 201) return 256n;
    if (which === 202) return 4096n;
    return -22n;
  }
  if (nr === 112) {
    const length = Number(a1);
    if (length < 0) return -22n;
    const base = Number(a0);
    for (let index = 0; index < length; index += 1) {
      guest.rngState = (Math.imul(guest.rngState >>> 0, 1664525) + 1013904223) >>> 0;
      memory[base + index] = guest.rngState & 255;
    }
    return BigInt(length);
  }
  if (nr === 137) {
    guest.signalHandlers = guest.signalHandlers ?? new Map();
    guest.signalHandlers.set(Number(a0), Number(a1));
    return 0n;
  }
  if (nr === 138) return guest.pendingSignals ?? 0n;
  if (nr === 139) return 0n;
  if (nr === 114) return 0n;
  return -38n;
}

function handleSvc(net, guest, service) {
  const memory = guest.memory;
  const home = homeBit;
  const nowMs = Math.floor(net.now);
  if (service === 2n) {
    const size = Number(readI64(memory, home));
    if (size < 1 || size > 268435456) return 0n;
    let aligned = size;
    if (aligned % 64 !== 0) aligned += 64 - (aligned % 64);
    const stridePad = 512 - ((aligned + 128) % 512);
    if (stridePad !== 512 && aligned + stridePad <= 268435456) aligned += stridePad;
    const found = guest.freeBlocks.findIndex((entry) => entry.cap >= BigInt(aligned));
    if (found >= 0) {
      const [entry] = guest.freeBlocks.splice(found, 1);
      writeI64(memory, entry.head, entry.cap);
      writeI64(memory, entry.head + 64n, -1n);
      return entry.head + 128n;
    }
    const head = guest.heap;
    const payload = head + 128n;
    if (payload + BigInt(aligned) > BigInt(memory.length) * 8n) return 0n;
    writeI64(memory, head, BigInt(aligned));
    writeI64(memory, head + 64n, -1n);
    guest.heap = payload + BigInt(aligned);
    return payload;
  }
  if (service === 3n) {
    const block = readI64(memory, home);
    const head = block - 128n;
    if (head < home + 16777216n || head + 128n > BigInt(memory.length) * 8n) return 1n;
    const cap = readI64(memory, head);
    if (cap < 64n || cap > 268435456n) return 1n;
    if (readI64(memory, head + 64n) !== -1n) return 1n;
    writeI64(memory, head + 64n, 0n);
    guest.freeBlocks.push({ head, cap });
    return 0n;
  }
  if (service === 4n) {
    const pathText = readCountedHome(memory, home + 16384n);
    if (pathText === null || pathText.length === 0) return 13n;
    const abs = normalizeGuestPath(guest.cwd, pathText);
    const info = guestStatInfo(guest, abs, epochBaseMs + nowMs);
    if (info === null) return 2n;
    writeI64(memory, home + 128n, BigInt(info.kind));
    writeI64(memory, home + 192n, BigInt(info.size));
    writeI64(memory, home + 256n, BigInt(info.mode));
    writeI64(memory, home + 320n, BigInt(info.uid));
    writeI64(memory, home + 384n, BigInt(info.gid));
    writeI64(memory, home + 448n, BigInt(info.atime));
    writeI64(memory, home + 512n, 0n);
    writeI64(memory, home + 576n, BigInt(info.mtime));
    writeI64(memory, home + 640n, BigInt(info.ctime));
    return 0n;
  }
  if (service === 5n) {
    const flags = Number(readI64(memory, home + 128n));
    const pathText = readCountedHome(memory, home + 16384n);
    if (pathText === null) return 13n;
    if (pathText.length === 0) return -2n;
    const abs = normalizeGuestPath(guest.cwd, pathText);
    const fd = guestOpenFd(guest, abs, flags);
    if (fd < 0) return BigInt(fd);
    writeI64(memory, home + 192n, BigInt(fd));
    return 0n;
  }
  if (service === 6n) {
    const fd = Number(readI64(memory, home + 128n));
    return BigInt(guestCloseFd(guest, fd));
  }
  if (service === 7n || service === 8n || service === 78n || service === 79n) {
    const fd = Number(readI64(memory, home + 128n));
    const offset = Number(readI64(memory, home + 192n));
    const count = Number(readI64(memory, home + 256n));
    const address = readI64(memory, home + 384n);
    if (count < 0 || count > 67108864 || address < 0n) return -22n;
    const entry = fdEntry(guest, fd);
    if (entry === undefined) return -9n;
    if (service === 7n || service === 78n) {
      const result = readFromOfd(guest, entry, offset, count);
      if (result.status !== 0) return BigInt(result.status);
      if (result.data.length > 0) writeBytes(memory, address, result.data);
      writeI64(memory, home + 320n, BigInt(result.data.length));
      return 0n;
    }
    const data = Buffer.from(readBytes(memory, address, count));
    const result = writeToOfd(guest, entry, offset, data);
    if (result.status !== 0) return BigInt(result.status);
    writeI64(memory, home + 320n, BigInt(result.wrote));
    return 0n;
  }
  if (service === 9n) {
    const pathText = readCountedHome(memory, home + 16384n);
    if (pathText === null) return 13n;
    const abs = normalizeGuestPath(guest.cwd, pathText);
    if (!guest.dirs.has(abs)) return 2n;
    const index = Number(readI64(memory, home + 128n));
    const names = [];
    for (const file of guest.files.keys()) if (parentOf(file) === abs) names.push(baseName(file));
    for (const dir of guest.dirs) if (dir !== abs && parentOf(dir) === abs) names.push(baseName(dir));
    names.sort();
    if (index < 0 || index >= names.length) return 2n;
    const name = names[index];
    writeBytes(memory, home + 131072n, Buffer.from(name, "utf8"));
    writeI64(memory, home + 256n, BigInt(name.length));
    return 0n;
  }
  if (service === 10n) {
    const pathText = readCountedHome(memory, home + 16384n);
    if (pathText === null) return 13n;
    const abs = normalizeGuestPath(guest.cwd, pathText);
    if (fileKindOf(guest, abs) !== 0) return 11n;
    if (!guest.dirs.has(parentOf(abs))) return 2n;
    guest.dirs.add(abs);
    return 0n;
  }
  if (service === 11n) {
    const pathText = readCountedHome(memory, home + 16384n);
    if (pathText === null) return 13n;
    const abs = normalizeGuestPath(guest.cwd, pathText);
    const kind = fileKindOf(guest, abs);
    if (kind === 0) return 2n;
    if (kind === 2) {
      for (const file of guest.files.keys()) if (file !== abs && file.startsWith(abs + "/")) return 12n;
      for (const dir of guest.dirs) if (dir !== abs && dir.startsWith(abs + "/")) return 12n;
      guest.dirs.delete(abs);
      return 0n;
    }
    guest.files.delete(abs);
    return 0n;
  }
  if (service === 14n) {
    const pathText = readCountedHome(memory, home + 16384n);
    if (pathText === null) return 13n;
    const abs = normalizeGuestPath(guest.cwd, pathText);
    if (fileKindOf(guest, abs) === 0) return 2n;
    return 0n;
  }
  if (service === 15n) {
    const pathText = readCountedHome(memory, home + 16384n);
    if (pathText === null) return 13n;
    const abs = normalizeGuestPath(guest.cwd, pathText);
    if (fileKindOf(guest, abs) === 0) return 2n;
    return 0n;
  }
  if (service === 16n) {
    const nr = Number(readI64(memory, home));
    const a0 = readI64(memory, home + 448n);
    const a1 = readI64(memory, home + 384n);
    const a2 = readI64(memory, home + 128n);
    const a3 = readI64(memory, home + 640n);
    const result = handleSyscall(net, guest, nr, a0, a1, a2, a3);
    writeI64(memory, home, result);
    writeI64(memory, home + 1152n, result < 0n ? -result : 0n);
    return result;
  }
  if (service === 20n) {
    return -38n;
  }
  if (service === 24n) {
    const fd = Number(readI64(memory, home + 128n));
    const entry = fdEntry(guest, fd);
    if (entry === undefined) return -1n;
    let next = 3;
    while (guest.fds.has(next)) next += 1;
    guest.fds.set(next, { ofd: { ...entry.ofd }, closeOnExec: false });
    writeI64(memory, home + 192n, BigInt(next));
    return 0n;
  }
  if (service === 25n) {
    const from = Number(readI64(memory, home + 128n));
    const to = Number(readI64(memory, home + 192n));
    if (from < 0 || to < 0 || to > 63) return -1n;
    if (from === to) return 0n;
    const entry = fdEntry(guest, from);
    if (entry === undefined) return -1n;
    guest.fds.set(to, { ofd: { ...entry.ofd }, closeOnExec: false });
    return 0n;
  }
  if (service === 28n) {
    guest.exitCode = Number(readI64(memory, home + 128n));
    guest.halted = true;
    return 0n;
  }
  if (service === 29n) {
    const bytes = Buffer.from(guest.cwd, "utf8");
    writeBytes(memory, home + 131072n, bytes);
    writeI64(memory, home + 256n, BigInt(bytes.length));
    return 0n;
  }
  if (service === 30n) {
    writeI64(memory, home + 128n, BigInt(epochBaseMs + nowMs));
    return 0n;
  }
  if (service === 31n) return 0n;
  if (service === 34n) return 2n;
  if (service === 35n || service === 36n) return 0n;
  if (service === 41n) {
    writeI64(memory, home + 192n, 262144n);
    writeI64(memory, home + 256n, 8n);
    writeI64(memory, home + 320n, BigInt(guest.wireKind));
    return 0n;
  }
  if (service === 42n) {
    const length = Number(readI64(memory, home + 128n));
    const address = readI64(memory, home + 192n);
    if (length < 1 || length > 262144 || address < 0n) return -7n;
    const frame = readBytes(memory, address, length);
    handleGuestFrame(net, guest, frame);
    return 0n;
  }
  if (service === 43n) {
    const capacity = Number(readI64(memory, home + 128n));
    const address = readI64(memory, home + 192n);
    if (capacity < 0 || capacity > 262144 || address < 0n) return -7n;
    if (readI64(memory, home + 512n) === 1n) {
      let used = 0;
      let frames = 0;
      while (guest.rxQueue.length && guest.rxQueue[0].at <= net.now) {
        const { frame } = guest.rxQueue[0];
        if (used + 8 + frame.length > capacity) {
          if (used === 0) { guest.rxQueue.shift(); return -4n; }
          break;
        }
        guest.rxQueue.shift();
        const at = address + BigInt(used * 8);
        writeI64(memory, at, BigInt(frame.length));
        writeBytes(memory, at + 64n, frame);
        used += 8 + frame.length;
        frames++;
      }
      if (used) {
        net.events.push({ at: net.now, peer: 'rx-batch', frames, bytes: used });
        return BigInt(used);
      }
    }
    while (guest.rxQueue.length > 0 && guest.rxQueue[0].at <= net.now) {
      const item = guest.rxQueue.shift();
      if (item.frame.length > capacity) return -4n;
      writeBytes(memory, address, item.frame);
      return BigInt(item.frame.length);
    }
    const waitRaw = Number(readI64(memory, home + 384n));
    const waitMs = Number.isFinite(waitRaw) && waitRaw > 0 ? waitRaw : 0;
    guest.pendingWaitMs = waitMs;
    return -1n;
  }
  if (service === 44n) return 0n;
  if (service === 45n) {
    const marker = Number(readI64(memory, home + 256n));
    if (marker === 77) {
      const count = Number(readI64(memory, home + 192n));
      const text = Buffer.from(readBytes(memory, home + 131072n, count)).toString("utf8");
      net.events.push({ at: net.now, peer: "config", text });
      if (text === "radio" || text === "radio:link" || text === "radio:scan") {
        guest.wireKind = 3;
        if (text === "radio:link") {
          const station = new Uint8Array(8);
          station[0] = 4;
          station[1] = 0;
          putMac(station, 2, net.peer.stationMac);
          guest.rxQueue.push({ frame: station, at: net.now, order: net.order++ });
        }
        return 0n;
      }
      if (text === "virtual" || text.startsWith("virtual:")) {
        guest.wireKind = 2;
        return 0n;
      }
      if (text === "loopback") {
        guest.wireKind = 1;
        return 0n;
      }
      return 7n;
    }
    const word = BigInt.asUintN(64, readI64(memory, home + 128n));
    const mode = Number((word / 256n) % 256n);
    if (mode === 0) guest.wireKind = 0;
    else if (mode === 1) guest.wireKind = 1;
    else if (mode === 2) guest.wireKind = 2;
    else return 7n;
    net.events.push({ at: net.now, peer: "config-word", mode });
    return 0n;
  }
  if (service === 65n) return home;
  if (service === 102n) {
    const op = Number(readI64(memory, home + 128n));
    if (op === 1) {
      const pathText = readCountedHome(memory, home + 16384n);
      if (pathText === null || pathText.length === 0) return -22n;
      const abs = normalizeGuestPath(guest.cwd, pathText);
      const info = guestStatInfo(guest, abs, epochBaseMs + nowMs);
      if (info === null) return -2n;
      writeI64(memory, home + 704n, 0n);
      writeI64(memory, home + 768n, BigInt(info.kind));
      writeI64(memory, home + 832n, BigInt(info.size));
      writeI64(memory, home + 896n, BigInt(info.mode));
      writeI64(memory, home + 960n, BigInt(info.uid));
      writeI64(memory, home + 1024n, BigInt(info.gid));
      writeI64(memory, home + 1088n, 1n);
      writeI64(memory, home + 1152n, 1n);
      writeI64(memory, home + 1216n, BigInt(info.nlink));
      writeI64(memory, home + 1280n, BigInt(info.mtime));
      writeI64(memory, home + 1344n, BigInt(info.atime));
      writeI64(memory, home + 1408n, BigInt(info.ctime));
      return 0n;
    }
    if (op === 2) {
      const pathText = readCountedHome(memory, home + 16384n);
      if (pathText === null || pathText.length === 0) return -22n;
      const abs = normalizeGuestPath(guest.cwd, pathText);
      if (fileKindOf(guest, abs) === 0) return -2n;
      writeI64(memory, home + 704n, 0n);
      return 0n;
    }
    if (op === 5) {
      writeI64(memory, home + 704n, 0n);
      return 0n;
    }
    if (op === 3) {
      writeI64(memory, home + 704n, 0n);
      return 0n;
    }
    if (op === 10) {
      guest.watchSeq = guest.watchSeq ?? 1;
      writeI64(memory, home + 704n, BigInt(guest.watchSeq));
      return 0n;
    }
    if (op === 11 || op === 12) {
      writeI64(memory, home + 704n, 0n);
      return 0n;
    }
    return -38n;
  }
  if (service === 156n) {
    writeI64(memory, home + 131072n, BigInt(Math.floor(memory.length / 4096)));
    writeI64(memory, home + 131072n + 64n, 1024n);
    return 0n;
  }
  if (service === 167n) {
    writeI64(memory, home + 128n, 0n);
    writeI64(memory, home + 192n, 1048576n);
    return 0n;
  }
  if (service === 168n || service === 169n) return 0n;
  fail(`${guest.name}: unimplemented guest service ${service}`);
}

function handleEscape(net, guest, escape) {
  const regs = escape.regs;
  if (escape.opcode === 1) {
    guest.state.reg[regs[0]] = 0n;
    return "cont";
  }
  if (escape.opcode === 5) {
    const service = signed(guest.state.reg[regs[1]] ?? 0n);
    guest.yieldAfterSvc = false;
    const result = handleSvc(net, guest, BigInt(service));
    if (guest.trace) console.log(`[svc] ${service} -> ${result}`);
    guest.state.reg[regs[0]] = result;
    if (guest.halted) return "halt";
    if (service === 43n && result === -1n) {
      const waitMs = guest.pendingWaitMs ?? 0;
      guest.pendingWaitMs = 0;
      if (waitMs > 0) {
        guest.waitLog.push(waitMs);
        guest.waiting = true;
        guest.wakeAt = net.now + waitMs;
        if (guest.rxQueue.length > 0 && guest.rxQueue[0].at < guest.wakeAt) {
          guest.wakeAt = Math.max(net.now, guest.rxQueue[0].at);
        }
        for (const timer of net.timers) {
          if (timer.at < guest.wakeAt) guest.wakeAt = Math.max(net.now, timer.at);
        }
      }
      return "yield";
    }
    if (guest.yieldAfterSvc) {
      guest.yieldAfterSvc = false;
      guest.waiting = true;
      guest.wakeAt = net.now;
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
    guest.sleepLog.push(wait);
    if (wait > 0) {
      guest.waiting = true;
      guest.wakeAt = net.now + wait;
      for (const timer of net.timers) {
        if (timer.at < guest.wakeAt) guest.wakeAt = Math.max(net.now, timer.at);
      }
      return "yield";
    }
    return "cont";
  }
  fail(`${guest.name}: unimplemented escape opcode ${escape.opcode}`);
}

function slice(net, guest, limit = Number(process.env.CURL_HARNESS_STEP_LIMIT ?? 250_000_000)) {
  let steps = 0;
  while (steps < limit) {
    steps += 1;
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
    if (outcome.kind !== "escape") fail(`${guest.name} unknown stop ${JSON.stringify(outcome)}`);
    const action = handleEscape(net, guest, outcome);
    guest.state.rip = outcome.next;
    if (action === "yield" || action === "halt") return;
  }
  fail(`${guest.name} slice step guard`);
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
async function runNet(net, guest, options = {}) {
  let guard = 0;
  const maxSlices = options.maxSlices ?? 400000;
  const maxVirtualMs = options.maxVirtualMs ?? 600000;
  while (!guest.halted) {
    await flushAsync();
    while (fireDueTimer(net)) {
      guard += 1;
      if (guard > maxSlices) fail("net timer guard");
      await flushAsync();
    }
    if (guest.halted) break;
    if (!guest.waiting || guest.wakeAt <= net.now) {
      if (guest.waiting) guest.waiting = false;
      slice(net, guest);
      guard += 1;
      if (guard > maxSlices) fail(`net slice guard (now=${net.now}, requests=${net.requests.length}, rx=${guest.rxQueue.length}, timers=${net.timers.length})`);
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
      fail(`virtual time deadlock now=${net.now} guest=${guest.name}:halt=${guest.halted},wait=${guest.waiting},wake=${guest.wakeAt},rx=${guest.rxQueue.length},timers=${net.timers.length}`);
    }
    if (next - net.now > maxVirtualMs) {
      fail(`virtual time budget exceeded: now=${net.now} next=${next} limit=${maxVirtualMs}`);
    }
    net.now = Math.max(net.now, next);
  }
}

/* ---------------- guest setup & scenario runner ---------------- */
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

function makeGuest(name, imageBytes, options = {}) {
  const memory = loadImage(imageBytes);
  const guest = {
    name,
    memory,
    port: makePort(memory),
    state: freshNativeState(entryBit),
    halted: false,
    exitCode: null,
    rax: 0n,
    waiting: false,
    wakeAt: 0,
    rxQueue: [],
    pendingWaitMs: 0,
    frames: [],
    wireKind: 2,
    files: new Map(),
    dirs: new Set(["/", "/tmp", "/etc", "/etc/ssl", "/etc/ssl/certs", "/home", "/home/root", "/dev"]),
    fds: new Map(),
    cwd: options.cwd ?? "/",
    maxFileWrite: options.maxFileWrite,
    maxStdoutWrite: options.maxStdoutWrite,
    fileCapacity: options.fileCapacity,
    stdin: Buffer.alloc(0),
    stdout: [],
    stderr: [],
    heap: homeBit + 16777216n,
    freeBlocks: [],
    waitLog: [],
    sleepLog: [],
    signalHandlers: new Map(),
    pendingSignals: 0n,
    rngState: 0x12345678,
    yieldAfterSvc: false,
    argv: [],
    env: [],
  };
  guest.fds = createFdTable();
  return guest;
}
function setGuestArgs(guest, args, env = {}) {
  const argv = args.slice();
  if (argv.length === 0) argv.push("curl");
  const envPairs = Object.entries(env).map(([key, value]) => `${key}=${value}`);
  const argBaseBit = homeBit + argBlockBits;
  const baseByte = Number(argBaseBit / 8n);
  const view = new DataView(guest.memory.buffer, baseByte, 32768);
  view.setBigUint64(0, BigInt(argv.length), true);
  view.setBigUint64(8, BigInt(envPairs.length), true);
  let argTotal = 0;
  let envTotal = 0;
  const argEncoded = [];
  const envEncoded = [];
  for (let index = 0; index < argv.length; index += 1) {
    const bytes = Buffer.from(argv[index], "utf8");
    if (index < 128) view.setBigUint64(32 + index * 8, BigInt(bytes.length), true);
    argEncoded.push(bytes);
    argTotal += bytes.length;
  }
  for (let index = 0; index < envPairs.length; index += 1) {
    const bytes = Buffer.from(envPairs[index], "utf8");
    if (index < 128) view.setBigUint64((8448 / 8) + index * 8, BigInt(bytes.length), true);
    envEncoded.push(bytes);
    envTotal += bytes.length;
  }
  view.setBigUint64(16, BigInt(argTotal), true);
  view.setBigUint64(24, BigInt(envTotal), true);
  let at = 0;
  for (const bytes of argEncoded) {
    guest.memory.set(bytes, baseByte + 2080 + at);
    at += bytes.length;
  }
  at = 0;
  for (const bytes of envEncoded) {
    guest.memory.set(bytes, baseByte + 82176 / 8 + at);
    at += bytes.length;
  }
  guest.argv = argv;
  guest.env = envPairs;
}

export function seedBaseFiles(guest, options = {}) {
  addGuestFile(guest, "/etc/network.conf", options.config ?? "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n");
  addGuestFile(guest, "/etc/ssl/certs/ca-bundle.pem", defaultCaBundle());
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

export async function runGuestScenario(imageOrBytes, options = {}) {
  const guest = makeGuest(options.name ?? "curl-guest", imageOrBytes, options);
  guest.trace = options.trace === true;
  const net = makeNet(options.rttMs ?? 0);
  net.peer = new PeerServer(net, guest, options.peer ?? {});
  if (options.signalAtMs !== undefined) {
    const sig = options.signalNumber ?? 2;
    net.timers.push({ at: options.signalAtMs, order: net.order++, run() {
      expect(guest.signalHandlers.get(sig) === 2, 'guest did not request signal handling');
      guest.pendingSignals |= 1n << BigInt(sig);
      guest.wakeAt = net.now;
    } });
  }
  seedBaseFiles(guest, options);
  for (const dir of options.dirs ?? []) {
    const abs = normalizeGuestPath("/", dir);
    ensureParentDirs(guest.dirs, abs);
    guest.dirs.add(abs);
  }
  if (options.cwd !== undefined) guest.cwd = normalizeGuestPath("/", options.cwd);
  if (options.stdin !== undefined) {
    guest.stdin = Buffer.isBuffer(options.stdin) ? Buffer.from(options.stdin) : Buffer.from(String(options.stdin), "utf8");
  }
  const args = options.argv !== undefined ? options.argv.slice() : ["curl", ...(options.args ?? [])];
  if (args.length === 0 || args[0] !== "curl") {
    if (args[0] !== "curl" && options.argv === undefined) args.unshift("curl");
  }
  setGuestArgs(guest, args, options.env ?? {});
  try {
    await runNet(net, guest, options);
  } catch (error) {
    const out = Buffer.concat(guest.stdout).toString("utf8");
    const err = Buffer.concat(guest.stderr).toString("utf8");
    const message = `${options.name ?? "guest"}: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n--- stdout ---\n${out}\n--- stderr ---\n${err}\n--- requests ---\n${JSON.stringify(net.requests.map((r) => ({ method: r.method, target: r.target, tls: r.tls, bodyLen: r.body.length })), null, 2)}`;
    throw new Error(message);
  }
  const stdout = Buffer.concat(guest.stdout);
  const stderr = Buffer.concat(guest.stderr);
  const status = guest.exitCode === null ? Number(guest.rax) : guest.exitCode;
  return {
    guest,
    net,
    stdout,
    stderr,
    stdoutText: stdout.toString("utf8"),
    stderrText: stderr.toString("utf8"),
    status,
    files: guest.files,
    requests: net.requests,
    events: net.events,
    elapsed: net.now,
    waitLog: guest.waitLog,
    sleepLog: guest.sleepLog,
    argv: guest.argv,
  };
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
  const flags = options.flags ?? ["--legacy"];
  const args = [...sources, ...flags, ...dirs.flatMap((dir) => ["-I", dir]), "-o", output];
  mkdirSync(path.dirname(output), { recursive: true });
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 600000 });
  if (result.status !== 0) {
    fail(`obrc compile failed (${output})\n${result.stdout ?? ""}${result.stderr ?? ""}\nargs: ${args.join(" ")}`);
  }
  return output;
}

export function makeScratch(prefix = "curl-harness-") {
  const root = path.join(repo, ".tmp-cx");
  mkdirSync(root, { recursive: true });
  return mkdtempSync(path.join(root, prefix));
}

export function removeScratch(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* ignore */ }
}

/* Read import statements from guest sources to build local dependency closure. */
function readImports(file) {
  const text = stripBom(readFileSync(file, "utf8"));
  const names = [];
  for (const match of text.matchAll(/^\s*import\s+([A-Za-z0-9_.]+)\s*;/gm)) names.push(match[1]);
  return names;
}
function resolveLocalModule(name, searchDirs) {
  const base = name.replaceAll(".", "/");
  for (const dir of searchDirs) {
    const candidate = path.join(dir, base + ".obr");
    if (existsSync(candidate)) return candidate;
    const flat = path.join(dir, name + ".obr");
    if (existsSync(flat)) return flat;
  }
  return null;
}

export async function curlSourcesAvailable() {
  return existsSync(path.join(repo, "Driver/Curl/curl.obr"))
    && existsSync(path.join(repo, "ZerOS-PRO/Resource/Bin/curl.obr"));
}

export async function compileCurlImage(scratch, options = {}) {
  const wrapper = path.join(repo, "ZerOS-PRO/Resource/Bin/curl.obr");
  const curlMain = path.join(repo, "Driver/Curl/curl.obr");
  if (!existsSync(wrapper) || !existsSync(curlMain)) return null;
  const { guestTargets } = await import("./Build/Plan.mjs");
  let targets = [];
  try { targets = guestTargets(repo); } catch { targets = []; }
  const netlibTarget = targets.find((entry) => entry.id === "lib/netlib");
  const netlibSources = netlibTarget !== undefined
    ? netlibTarget.sources.slice()
    : ["netlib.obr", "net.obr", "niclocal.obr", "dhcp.obr", "dns.obr", "tcp.obr", "http.obr", "httpreq.obr", "x509.obr", "tls.obr", "https.obr"].map((name) => path.join(nicDir, name));
  const sources = [];
  const seen = new Set();
  const add = (file) => {
    if (file === null || file === undefined) return;
    const resolved = path.resolve(file);
    if (seen.has(resolved)) return;
    if (!existsSync(resolved)) fail(`missing curl dependency source ${resolved}`);
    seen.add(resolved);
    sources.push(resolved);
  };
  const localSearch = [
    path.join(repo, "Driver/Curl"),
    path.join(repo, "ZerOS-PRO/Resource/Bin"),
    path.join(repo, "ZerOS-PRO/Resource/Bin/lib"),
    nicDir,
    path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    path.join(repo, "Compiler/ObrCompiler/lib"),
  ];
  const curlTarget = targets.find((entry) => entry.id === "lib/curl");
  const queue = [
    wrapper,
    curlMain,
    ...(curlTarget !== undefined ? curlTarget.sources : []),
    ...netlibSources,
  ];
  for (const file of queue) add(file);
  /* Collect the full .obr implementation closure: with #DYN present, imports
     whose .obr is not passed explicitly become dynamic imports and the image
     turns into a PIE instead of the flat ZNB1 this harness executes. */
  const moduleFiles = new Map();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    for (const name of readImports(current)) {
      let resolved = moduleFiles.get(name);
      if (resolved === undefined) {
        resolved = resolveLocalModule(name, localSearch);
        moduleFiles.set(name, resolved);
      }
      if (resolved === null) continue;
      if (!seen.has(path.resolve(resolved))) {
        add(resolved);
        queue.push(resolved);
      }
    }
  }
  const output = path.join(scratch, options.name ?? "curl-probe");
  compileSources(sources, output, {
    includeDirs: options.includeDirs ?? includeDirs,
    flags: ["--legacy"],
  });
  return {
    image: readFileSync(output),
    imagePath: output,
    sources,
  };
}
