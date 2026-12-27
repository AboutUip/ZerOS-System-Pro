/* F2 non-TCP event-driven and fault-injection E2E over real compiled Obr
   guests and a deterministic virtual Ethernet link.

   Covers ARP, ICMP/UDP, DHCP, DNS and TCP/TLS/HTTPS/SSE/MCP under controlled
   0/20/80 ms RTT, packet loss, no-reply and silent-address budget checks.
   Virtual time advances only to the next actual frame/timer/timeout event, so
   a response arriving at time T is consumed at T (no 10 ms poll quantization)
   and a silent address cannot serially reset multi-round budgets.
   Run: npx --yes tsx ZerOS-PRO/Hardware/Nic/Test/nontcp-fault-e2e.mjs */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Duplex } from "node:stream";
import tls from "node:tls";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ZerOS as NativeRoot } from "../../Cpu/Native/NativeRun.ts";
import { ZerOS as StateRoot } from "../../Cpu/Structure/NativeState.ts";

const stepNative = NativeRoot.Hardware.Cpu.stepNative;
const nativeFaultDetail = NativeRoot.Hardware.Cpu.nativeFaultDetail;
const freshNativeState = StateRoot.Hardware.Cpu.freshNativeState;

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const obrc = path.join(repo, "Compiler/ObrCompiler/obrc");
const includes = [
  path.join(repo, "Driver/Nic"),
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
];
const nicDir = path.join(repo, "Driver/Nic");
const proc = path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/proc.obr");
const niclib = path.join(nicDir, "niclib.obr");
const net = path.join(nicDir, "net.obr");
const dhcp = path.join(nicDir, "dhcp.obr");
const dns = path.join(nicDir, "dns.obr");
const wifi = path.join(nicDir, "wifi.obr");
const tcp = path.join(nicDir, "tcp.obr");
const httpObr = path.join(nicDir, "http.obr");
const httpreq = path.join(nicDir, "httpreq.obr");
const tlsObr = path.join(nicDir, "tls.obr");
const httpsObr = path.join(nicDir, "https.obr");
const sseObr = path.join(nicDir, "sse.obr");
const mcpObr = path.join(nicDir, "mcp.obr");
const scratch = mkdtempSync(path.join(repo, "dev", "tmp", "nontcp-fault-"));

const homeBit = 16777216n;
const probeAt = 8388608n;
const entryBit = 96n;
const bufferBytes = 20_000_000;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;

const clientMac = 2199023255553n; // 02:00:00:00:00:01
const peerMac = 35184372088833n; // 20:00:00:00:00:01
const clientIp = 167772162; // 10.0.0.2
const peerIp = 167772161; // 10.0.0.1
const publicDnsIp = 134744072; // 8.8.8.8
const offeredIp = 167772180; // 10.0.0.20

const tlsKeyPem = `-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDP1E8WoZZR6VEe
cpt+NX41bntSSZy3OheffNNRm66juGsqbaiuqIEuYtJdeQfr2ud/pmlnIDdRHxwM
yJd9fRn+6Zqpu8RR6zsw0KD+00HQXYVQitU7CUcdxmakMHF6Kmpu5Cu2FWc4VsaT
1Liwi5IuclOiUId3WZopL8joubCHrJREorSUL75vVIm14sWWbCy71kL6t5OGtJii
XhC1ypZ866S+oqqKCtZFy0vI3DsoTihcqetixLXytVFrR6z4/xboBMXsGltcV18E
nskm7ufpzO2z8LyjAb6D6UxW7PpPQtfKfCgv32tEzSQfWS03vbC8SV87oIegYTA7
QoG+YXnrAgMBAAECggEAXKvX5EiDRd0azc/e5AUoVN0B4mxulAk0VWqMs/wOgHSQ
XKfvKop6p9tq4EFCtfmzdmkW4OQtpl+P22dqnYs2F0PFMmBGpxyUFS1CTL6Yvzek
ZYiykhOOAYnhZN8xCn91XCMkFpoun6GaBHs7K4Xg1hMmld8AuMhchHcJSDTcsXIF
ilXqWyZYgKfWSiD9PqubF8D7LxXuQVDpTQRKoKgpTR60JPgSIDI0QhjKubDyyy7P
j3vQxQeaz2wvQxYvn6ZFLoRVLLa+7LTVpTeuM9SQUpV7+FZMPNCECff7V6c2U9eL
j1/cs8kSRGtmyVL8dNJnyJrnWi1Gcb07o4bpp6ea8QKBgQD5WYAmBEYfPM8z66Kv
N3l6Dxn7WuaY+WOV1cq1DuD2VofwRmY6/h9Apjqaj9MfOk9nvi/E8E1jbNZBMIQe
Z8WV8PBoNc+DSzfIN86Prrn9V9TlweMiGcycM3Ys72EiUDArRAH6TqcMPXDJwIDx
RfoV2orJxG4nbrzxCEk1E2j/0wKBgQDVX1FdjpDteotfE4A5+bUbXXIvtVJYwd4Z
AcVxfd9wFITBRW8ENIi9J9I/IBtaNrVcjGbJsfuzEbF8mZJlplQ01zbQX82p4Qgp
QMUEOG8wHcZkCNhK7A0i2mfPfPgKmoztlpMpptOX19/eUcJGMg57aj2AmRojuNLL
nmwBFqPmiQKBgQCh5uwfQx0owTokkzZhoJp+l3meTEp4P03bByMEZvHI4SyI5Z0R
ZtlyB7z7iLFjkF/ok4O+0uzcxtljIJZYi7augfAHKhFgRaGlnh7ACop3JeV1fWv2
Q1woe/2adZ/TQM/V9+V02kb62pX2WckfX/le4TTGh4WikvOZaXDnRoAhwwKBgQCE
uwaibE07bT/FpRve9Lb0juy5QNI45GCErdVlBCg6UIlEsSyeMQ/emybuncpmFCI9
sBlA3rb0bc069U1cbltzg21VskL9qj6pauEj/vcrt1nyYI4sDSsewz5QlCy4a+u+
4CwrfNujWWappbJ0eC8KFsyrcpIQJqj6gVIuWycaAQKBgFL3Xje+yKc/7PT/exDL
ygz2KrLZlHAlxzvWnXfcuMGMx0fmRE3oB/rpLpE1vlDwPg1bqnaF4uX/TVbH2Lbb
1gUCMDyzsa8Pt1c4GGdVI2wuZ5XyWSNqPcklm0hihpJUBx2Ge3Qh9HAuFgmkAL+d
HXHXnly5apOjwr4xdhmtaNHm
-----END PRIVATE KEY-----`;

const tlsCertPem = `-----BEGIN CERTIFICATE-----
MIIC2zCCAcOgAwIBAgIUTSmmTwnd7QEb6CKhcn/XvfPpimYwDQYJKoZIhvcNAQEL
BQAwFjEUMBIGA1UEAwwLc2VydmVyLnRlc3QwHhcNMjYxMjE3MTYyMzM4WhcNMjcx
MjE3MTYyMzM4WjAWMRQwEgYDVQQDDAtzZXJ2ZXIudGVzdDCCASIwDQYJKoZIhvcN
AQEBBQADggEPADCCAQoCggEBAM/UTxahllHpUR5ym341fjVue1JJnLc6F59801Gb
rqO4ayptqK6ogS5i0l15B+va53+maWcgN1EfHAzIl319Gf7pmqm7xFHrOzDQoP7T
QdBdhVCK1TsJRx3GZqQwcXoqam7kK7YVZzhWxpPUuLCLki5yU6JQh3dZmikvyOi5
sIeslESitJQvvm9UibXixZZsLLvWQvq3k4a0mKJeELXKlnzrpL6iqooK1kXLS8jc
OyhOKFyp62LEtfK1UWtHrPj/FugExewaW1xXXwSeySbu5+nM7bPwvKMBvoPpTFbs
+k9C18p8KC/fa0TNJB9ZLTe9sLxJXzugh6BhMDtCgb5heesCAwEAAaMhMB8wHQYD
VR0OBBYEFNZ8ErhjBXjYCDUE/pm9vX2I2z5HMA0GCSqGSIb3DQEBCwUAA4IBAQBH
muQbEPu3AHJFL/w/x7QwG5gRlSrjvyXi795JZjPDQbAHU/MmJciRytWq0pNE2iai
TA9/9Hf8quGpdt0Xf8Yyd+fg+6CvyeUV2Lzjs84OXRyYKlYoGruwiJDHjV4rhlTy
p7Fj1bAzE0X9C4UOqjd9jOV8Ra1hg5EdDbdHbzM7EYpZGWHtpD9cxn4uULSo8Uqf
KidtLHvHltqWC3W6jeWAVzrzGKSpEXrECC0Ujb0WS26XnKl8TUzeRrR1r0cNRVef
5vNYaeBQL7df2DcT8rVRJnRwnY5ateTGrf234lKGlZrwut2DjkoXnjvcrXm96j4g
uJUe82IOzd7us5bD1HCX
-----END CERTIFICATE-----`;

const probeSlot = (index) => homeBit + probeAt + BigInt(index) * 64n;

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

function loadImage(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 16 || bytes[0] !== 0x5a || bytes[1] !== 0x4e || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    fail(`${file} is not a native image`);
  }
  if (bytes.length > bufferBytes) fail(`${file} too large`);
  const memory = new Uint8Array(bufferBytes);
  memory.set(bytes, 0);
  return memory;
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
      const index = bit >> 3;
      if (index < 0 || index >= memory.length) fail(`write out of range ${bit}`);
      memory[index] = value & 255;
    },
  };
}

const sourcesBase = [net, dhcp, dns, wifi, tcp, httpObr, httpreq, tlsObr, httpsObr, sseObr, mcpObr, niclib, proc];

function compile(name, sourceText, extraSources = []) {
  const sourcePath = path.join(scratch, `${name}.obr`);
  const output = path.join(scratch, name);
  writeFileSync(sourcePath, sourceText, "utf8");
  const args = [sourcePath, ...extraSources, ...sourcesBase, ...includes.flatMap((dir) => ["-I", dir]), "-o", output];
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) {
    fail(`${name} compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return output;
}

function probeSource() {
  return `import net;
import dhcp;
import dns;
import http;
import https;
import sse;
import mcp;
import tcp;
import memory;
import obr.proc.proc;

const long ProbeAt = 8388608L;
const long UdpPayloadAt = ProbeAt + 8192L;

deRfun probeRead(long home, long slot): long {
  return memory::load64(home + ProbeAt + slot * 64L);
}

deRfun probeWrite(long home, long slot, long value): void {
  memory::store64(value, home + ProbeAt + slot * 64L);
}

deRfun plant(long address, string text): long {
  long count = (long)length(text);
  long index = 0L;
  while (index < count) {
    memory::storeOctet((long)text[index], address + index * 8L);
    index = index + 1L;
  }
  return count;
}

deRfun repeatText(string unit, long times): string {
  string out = "";
  string block = unit;
  long remaining = times;
  while (remaining > 0L) {
    if (remaining % 2L == 1L) {
      out = out + block;
    }
    remaining = remaining / 2L;
    if (remaining > 0L) {
      block = block + block;
    }
  }
  return out;
}

deRfun main(): long {
  long home = obr::proc::home();
  long op = probeRead(home, 0L);
  long timeout = probeRead(home, 1L);
  long arg1 = probeRead(home, 2L);
  long arg2 = probeRead(home, 3L);
  probeWrite(home, 10L, -999L);
  tcp::setTiming(home, 100L, 50L, 1000L, 40L, 64L);
  if (op == 5L) {
    long ip = 0L;
    long mask = 0L;
    long gateway = 0L;
    long status = dhcp::request(home, 2199023255553L, timeout, &ip, &mask, &gateway);
    probeWrite(home, 10L, status);
    if (status == 0L) {
      probeWrite(home, 11L, ip);
      probeWrite(home, 12L, mask);
      probeWrite(home, 13L, gateway);
    }
    return status;
  }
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
  if (net::ready(home, cfg) != net::StatusOk) {
    probeWrite(home, 10L, -103L);
    return 1;
  }
  if (op == 1L) {
    long mac = 0L;
    long status = net::arpRequest(home, cfg, arg1, timeout, &mac);
    probeWrite(home, 10L, status);
    probeWrite(home, 11L, mac);
    return status;
  }
  if (op == 2L) {
    long mac = 0L;
    long status = net::arpResolve(home, cfg, arg1, timeout, &mac);
    probeWrite(home, 10L, status);
    probeWrite(home, 11L, mac);
    return status;
  }
  if (op == 3L) {
    long replies = net::ping(home, cfg, arg1, arg2, timeout);
    probeWrite(home, 10L, replies);
    return replies;
  }
  if (op == 4L) {
    plant(home + UdpPayloadAt, "netprobe");
    long sent = net::udpSendTimeout(home, cfg, arg1, 40000L, 7L, home + UdpPayloadAt, 8L, timeout);
    probeWrite(home, 10L, sent);
    if (sent != net::StatusOk) {
      return sent;
    }
    long got = net::udpRecv(home, cfg, 40000L, arg2);
    probeWrite(home, 11L, got);
    return got;
  }
  if (op == 6L) {
    long ip = 0L;
    long status = dns::resolve(home, cfg, "example.test", timeout, &ip);
    probeWrite(home, 10L, status);
    probeWrite(home, 11L, ip);
    return status;
  }
  if (op == 7L) {
    long status = https::request(home, "GET", "https://server.test/index", "", "", 0L, 0L, timeout);
    probeWrite(home, 10L, status);
    probeWrite(home, 11L, memory::load64(home + 851968L));
    return status;
  }
  if (op == 8L) {
    long events = sse::collect(home, "https://server.test/events", "", "", timeout);
    probeWrite(home, 10L, events);
    probeWrite(home, 11L, memory::load64(home + 983040L));
    return events;
  }
  if (op == 9L) {
    long status = mcp::initialize(home, "https://server.test/mcp", "", "");
    probeWrite(home, 10L, status);
    probeWrite(home, 11L, memory::load64(home + 1114112L));
    return status;
  }
  if (op == 10L) {
    long conn = https::open(home, "GET", "https://server.test/large", "", "", 0L, 0L, timeout);
    probeWrite(home, 10L, conn);
    if (conn < 0L) return conn;
    long total = 0L;
    long sum = 0L;
    long reading = 1L;
    while (reading == 1L) {
      long count = https::read(home, conn, timeout);
      if (count == 0L) {
        reading = 0L;
      } else if (count < 0L) {
        https::close(home, conn);
        probeWrite(home, 11L, count);
        return count;
      } else {
        long index = 0L;
        while (index < count) {
          sum = sum + ((memory::loadOctet(home + https::BodyAt + index * 8L) & 255L) * ((index + total) % 251L + 1L));
          index = index + 1L;
        }
        total = total + count;
      }
    }
    long closed = https::close(home, conn);
    probeWrite(home, 11L, total);
    probeWrite(home, 12L, sum);
    probeWrite(home, 13L, closed);
    return total;
  }
  if (op == 11L) {
    long bodyAt = home + ProbeAt + 16384L;
    long length = 9000L;
    long index = 0L;
    while (index < length) {
      memory::storeOctet(65L + (index % 26L), bodyAt + index * 8L);
      index = index + 1L;
    }
    long status = https::request(home, "POST", "https://server.test/echo", "", "", bodyAt, length, timeout);
    probeWrite(home, 10L, status);
    probeWrite(home, 11L, memory::load64(home + 851968L));
    return status;
  }
  if (op == 12L) {
    long bodyAt = home + ProbeAt + 16384L;
    long length = 9000L;
    long index = 0L;
    long hash = 0L;
    while (index < length) {
      long value = (index * 37L + 11L) % 251L;
      memory::storeOctet(value, bodyAt + index * 8L);
      hash = hash + value * (index % 97L + 1L);
      index = index + 1L;
    }
    long sent = net::udpSendTimeout(home, cfg, 167772161L, 40001L, 7L, bodyAt, length, timeout);
    probeWrite(home, 10L, sent);
    if (sent != net::StatusOk) {
      return sent;
    }
    long got = net::udpRecv(home, cfg, 40001L, timeout);
    probeWrite(home, 11L, got);
    if (got != length) {
      return got;
    }
    long other = 0L;
    index = 0L;
    while (index < length) {
      long value = memory::loadOctet(home + net::UdpPayloadAt + index * 8L) & 255L;
      other = other + value * (index % 97L + 1L);
      index = index + 1L;
    }
    probeWrite(home, 12L, other);
    probeWrite(home, 13L, memory::load64(home + 200832L));
    probeWrite(home, 14L, memory::load64(home + 200896L));
    return hash == other ? length : -99L;
  }
  if (op == 13L) {
    long base = home + ProbeAt + 1048576L;
    long prefix = plant(base, "HTTP/1.1 200 ");
    long index = 0L;
    while (index < 9000L) {
      memory::storeOctet(32L, base + (prefix + index) * 8L);
      index = index + 1L;
    }
    long end = prefix + 9000L;
    memory::storeOctet(13L, base + end * 8L);
    memory::storeOctet(10L, base + (end + 1L) * 8L);
    memory::storeOctet(13L, base + (end + 2L) * 8L);
    memory::storeOctet(10L, base + (end + 3L) * 8L);
    long status = 0L;
    long rc = http::parseStatus(base, end + 4L, &status);
    probeWrite(home, 10L, rc);
    probeWrite(home, 11L, status);
    probeWrite(home, 12L, end + 4L);
    string target = "/" + repeatText("a", 9000L);
    long wrote = http::encodeRequest(home, "GET", target, "example.com", 0L, 0L);
    probeWrite(home, 13L, wrote);
    long big = http::encodeRequest(home, "POST", "/submit", "example.com", home + ProbeAt, 70000L);
    probeWrite(home, 14L, big);
    return rc == 0L && status == 200L && wrote > 9000L && big > 70000L ? 1L : 0L;
  }
  return -1;
}
`;
}

/* ---- wire helpers ---- */

function put8(bytes, offset, value) {
  bytes[offset] = value & 255;
}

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

function get16(bytes, offset) {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function get32(bytes, offset) {
  return (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0;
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

function ipv4Packet(srcMac, dstMac, srcIp, dstIp, protocol, payload, ident = 1) {
  const ipTotal = 20 + payload.length;
  const packet = new Uint8Array(14 + ipTotal);
  putMac(packet, 0, dstMac);
  putMac(packet, 6, srcMac);
  put16(packet, 12, 0x0800);
  put8(packet, 14, 69);
  put8(packet, 15, 0);
  put16(packet, 16, ipTotal);
  put16(packet, 18, ident & 0xffff);
  put16(packet, 20, 0);
  put8(packet, 22, 64);
  put8(packet, 23, protocol);
  put16(packet, 24, 0);
  put32(packet, 26, srcIp);
  put32(packet, 30, dstIp);
  put16(packet, 24, ipChecksumField(packet.subarray(14, 34)));
  packet.set(payload, 34);
  return packet;
}

function ipv4FragmentPacket(srcMac, dstMac, srcIp, dstIp, fragField, ident, payload) {
  const packet = ipv4Packet(srcMac, dstMac, srcIp, dstIp, 17, payload, ident);
  put16(packet, 20, fragField & 0xffff);
  put16(packet, 24, 0);
  put16(packet, 24, ipChecksumField(packet.subarray(14, 34)));
  return packet;
}

function buildUdpReplyFragments(srcIp, srcPort, dstIp, dstPort, payload) {
  const udp = new Uint8Array(8 + payload.length);
  put16(udp, 0, srcPort);
  put16(udp, 2, dstPort);
  put16(udp, 4, udp.length);
  put16(udp, 6, 0);
  udp.set(payload, 8);
  put16(udp, 6, udpChecksumField(srcIp, dstIp, udp));
  const frames = [];
  let offset = 0;
  let ident = 0x4321;
  while (offset < udp.length) {
    const chunk = Math.min(1480, udp.length - offset);
    const more = offset + chunk < udp.length;
    const fragField = (more ? 0x2000 : 0) | (offset / 8);
    frames.push(ipv4FragmentPacket(peerMac, clientMac, srcIp, dstIp, fragField, ident, udp.subarray(offset, offset + chunk)));
    offset += chunk;
    ident = (ident + 1) & 0xffff;
  }
  return frames;
}

function buildArpReply(dstMac, dstIp) {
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
  put32(frame, 28, peerIp);
  putMac(frame, 32, dstMac);
  put32(frame, 38, dstIp);
  return frame;
}

function buildIcmpEchoReply(requestFrame, requestLen) {
  const total = get16(requestFrame, 16);
  if (total < 28 || total > requestLen) return null;
  const icmpLen = total - 20;
  const icmp = new Uint8Array(icmpLen);
  icmp.set(requestFrame.subarray(34, 34 + icmpLen));
  icmp[0] = 0;
  icmp[2] = 0;
  icmp[3] = 0;
  put16(icmp, 2, (~fold16(sumWords(icmp, 0, icmpLen, 0))) & 0xffff);
  return ipv4Packet(peerMac, clientMac, get32(requestFrame, 30), get32(requestFrame, 26), 1, icmp, get16(requestFrame, 18));
}

function buildUdpReply(srcIp, srcPort, dstIp, dstPort, payload) {
  const udp = new Uint8Array(8 + payload.length);
  put16(udp, 0, srcPort);
  put16(udp, 2, dstPort);
  put16(udp, 4, udp.length);
  put16(udp, 6, 0);
  udp.set(payload, 8);
  put16(udp, 6, udpChecksumField(srcIp, dstIp, udp));
  return ipv4Packet(peerMac, clientMac, srcIp, dstIp, 17, udp, 2);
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

function buildDnsReply(query, address, big = false) {
  if (query.length < 12) return null;
  const id = get16(query, 0);
  const nameStart = 12;
  let at = nameStart;
  const labels = [];
  while (at < query.length && query[at] !== 0) {
    const length = query[at];
    labels.push(Buffer.from(query.subarray(at + 1, at + 1 + length)).toString("ascii"));
    at += 1 + length;
  }
  const nameWire = query.subarray(nameStart, at + 1);
  const answers = big ? 140 : 1;
  const answer = new Uint8Array(12 + nameWire.length + 4 + answers * 16);
  put16(answer, 0, id);
  put16(answer, 2, 0x8180);
  put16(answer, 4, 1);
  put16(answer, 6, answers);
  put16(answer, 8, 0);
  put16(answer, 10, 0);
  answer.set(nameWire, 12);
  let cursor = 12 + nameWire.length;
  put16(answer, cursor, 1);
  put16(answer, cursor + 2, 1);
  cursor += 4;
  for (let index = 0; index < answers; index += 1) {
    put16(answer, cursor, 0xc00c);
    put16(answer, cursor + 2, 1);
    put16(answer, cursor + 4, 1);
    put32(answer, cursor + 6, 60);
    put16(answer, cursor + 10, 4);
    put32(answer, cursor + 12, index === 0 ? address : 0);
    cursor += 16;
  }
  return answer;
}

function buildDhcpReply(kind) {
  const frame = new Uint8Array(342);
  putMac(frame, 0, clientMac);
  putMac(frame, 6, peerMac);
  put16(frame, 12, 0x0800);
  put8(frame, 14, 69);
  put16(frame, 16, 328);
  put16(frame, 18, 0);
  put16(frame, 20, 0);
  put8(frame, 22, 64);
  put8(frame, 23, 17);
  put32(frame, 26, peerIp);
  put32(frame, 30, offeredIp);
  put16(frame, 24, 0);
  put16(frame, 24, ipChecksumField(frame.subarray(14, 34)));
  put16(frame, 34, 67);
  put16(frame, 36, 68);
  put16(frame, 38, 308);
  put8(frame, 42, 2);
  put8(frame, 43, 1);
  put8(frame, 44, 6);
  put32(frame, 46, 16909060);
  put32(frame, 58, offeredIp);
  putMac(frame, 70, clientMac);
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
  put8(frame, 303, 6);
  put8(frame, 304, 4);
  put32(frame, 305, 167772211); // 10.0.0.51
  put8(frame, 309, 255);
  put16(frame, 40, 0);
  put16(frame, 40, udpChecksumField(peerIp, offeredIp, frame.subarray(34, 34 + 308)));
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

class TlsTcpPeer {
  constructor(net, guest, responder) {
    this.net = net;
    this.guest = guest;
    this.responder = responder;
    this.connections = new Map();
    this.nextId = 1;
  }

  sendFrame(conn, fields) {
    const frame = buildTcpFrame({
      dstMac: clientMac,
      srcMac: peerMac,
      srcIp: peerIp,
      dstIp: clientIp,
      srcPort: 443,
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
        try {
          conn.tlsSocket.destroy();
        } catch {
          /* ignore */
        }
      }
    }
  }

  dropConn(conn) {
    this.connections.delete(conn.guestPort);
    if (conn.tlsSocket !== null) {
      try {
        conn.tlsSocket.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  startTls(conn) {
    if (this.net.peer.tlsSilent) {
      conn.peerAppDone = true;
      this.net.events.push({ at: this.net.now, peer: "tls-silent" });
      return;
    }
    const peer = this;
    const bridge = new Duplex({
      read() {},
      write(chunk, encoding, callback) {
        peer.sendData(conn, Uint8Array.from(chunk));
        callback();
      },
      final(callback) {
        conn.peerAppDone = true;
        peer.sendFin(conn);
        callback();
      },
    });
    bridge.on("error", () => {});
    conn.bridge = bridge;
    const socket = new tls.TLSSocket(bridge, {
      isServer: true,
      key: tlsKeyPem,
      cert: tlsCertPem,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      ciphers: "TLS_AES_128_GCM_SHA256",
    });
    conn.tlsSocket = socket;
    socket.on("data", (chunk) => peer.onDecrypted(conn, chunk));
    socket.on("error", () => {});
  }

  deliver(conn, payload) {
    if (conn.bridge !== null) {
      conn.bridge.push(Buffer.from(payload));
    }
  }

  writeApp(conn, text) {
    if (conn.tlsSocket !== null && !conn.tlsSocket.destroyed) {
      conn.tlsSocket.write(Buffer.isBuffer(text) ? text : Buffer.from(text));
    }
  }

  endApp(conn) {
    if (conn.tlsSocket !== null && !conn.tlsSocket.destroyed) {
      conn.tlsSocket.end();
    }
  }

  onDecrypted(conn, chunk) {
    conn.httpBuffer = Buffer.concat([conn.httpBuffer, Buffer.from(chunk)]);
    for (;;) {
      const headerEnd = conn.httpBuffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const head = conn.httpBuffer.subarray(0, headerEnd).toString("ascii");
      const lines = head.split("\r\n");
      const [method, url] = lines[0].split(" ");
      let contentLength = 0;
      for (let index = 1; index < lines.length; index += 1) {
        const colon = lines[index].indexOf(":");
        if (colon > 0 && lines[index].slice(0, colon).trim().toLowerCase() === "content-length") {
          contentLength = Number(lines[index].slice(colon + 1).trim()) || 0;
        }
      }
      if (conn.httpBuffer.length < headerEnd + 4 + contentLength) return;
      const body = conn.httpBuffer.subarray(headerEnd + 4, headerEnd + 4 + contentLength).toString("utf8");
      conn.httpBuffer = conn.httpBuffer.subarray(headerEnd + 4 + contentLength);
      this.net.events.push({ at: this.net.now, peer: `http-${method}`, url });
      this.respond(conn, { method, url, body });
    }
  }

  respond(conn, request) {
    const actions = this.responder(request, conn);
    if (!Array.isArray(actions)) return;
    let totalDelay = 0;
    for (const action of actions) {
      totalDelay += action.delayMs ?? 0;
      if (totalDelay <= 0) {
        if (action.data !== undefined) this.writeApp(conn, action.data);
        if (action.end === true) this.endApp(conn);
        continue;
      }
      const peer = this;
      const at = this.net.now + totalDelay;
      this.net.timers.push({
        at,
        order: this.net.order,
        run() {
          if (action.data !== undefined) peer.writeApp(conn, action.data);
          if (action.end === true) peer.endApp(conn);
        },
      });
      this.net.order += 1;
    }
  }

  onGuestFrame(frame) {
    const flags = frame[47] ?? 0;
    const guestPort = get16(frame, 34);
    const seq = get32(frame, 38);
    const ipTotal = get16(frame, 16);
    const headerLen = ((frame[46] ?? 0) >> 4) * 4;
    const payLen = ipTotal - 20 - headerLen;
    const payload = payLen > 0 ? Uint8Array.from(frame.subarray(34 + headerLen, 34 + headerLen + payLen)) : new Uint8Array(0);
    const isSyn = (flags & 0x02) !== 0 && (flags & 0x10) === 0 && (flags & 0x04) === 0;
    const isFin = (flags & 0x01) !== 0;
    const isRst = (flags & 0x04) !== 0;
    let conn = this.connections.get(guestPort);
    if (isSyn) {
      if (conn !== undefined) this.dropConn(conn);
      if (this.net.peer.dropGuestTcpSyn > 0) {
        this.net.peer.dropGuestTcpSyn -= 1;
        this.net.drops.push({ kind: "tcp-syn", at: this.net.now });
        return;
      }
      if (this.net.peer.tcpSilent) {
        this.net.events.push({ at: this.net.now, peer: "tcp-syn-silent" });
        return;
      }
      const id = this.nextId++;
      const peerSeq = (9000 + id * 100) >>> 0;
      conn = {
        id,
        guestPort,
        guestSeq: (seq + 1) >>> 0,
        peerSeq,
        guestFin: false,
        peerFinSent: false,
        peerAppDone: false,
        httpBuffer: Buffer.alloc(0),
        tlsSocket: null,
        bridge: null,
      };
      this.connections.set(guestPort, conn);
      this.net.events.push({ at: this.net.now, peer: "tcp-syn-ack" });
      this.sendFrame(conn, { seq: peerSeq, ack: conn.guestSeq, flags: 0x12, window: 16384, mss: 1460 });
      conn.peerSeq = (peerSeq + 1) >>> 0;
      this.startTls(conn);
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
      if (this.net.peer.tcpNoAckData) {
        this.net.events.push({ at: this.net.now, peer: "tcp-data-dropped" });
        return;
      }
      if (seq !== conn.guestSeq) {
        this.sendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
      } else {
        conn.guestSeq = (conn.guestSeq + payLen) >>> 0;
        this.sendFrame(conn, { seq: conn.peerSeq, ack: conn.guestSeq, flags: 0x10, window: 16384 });
        if (!this.net.peer.tlsSilent) this.deliver(conn, payload);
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

function defaultHttpsResponder(request) {
  if (request.url === "/large") {
    const body = Buffer.from("0123456789abcdef".repeat(3750)); // 60,000 bytes: >48 KiB old Rx window
    return [{
      data: Buffer.concat([
        Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`),
        body,
      ]),
      end: true,
    }];
  }
  if (request.url === "/echo") {
    const body = String(Buffer.byteLength(request.body, "utf8"));
    return [{
      data: `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      end: true,
    }];
  }
  if (request.url === "/events") {
    return [
      { data: "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n" },
      { data: "data: hel" },
      { delayMs: 30, data: "lo\r\n\r\n", end: true },
    ];
  }
  if (request.url === "/mcp") {
    let method = "";
    try {
      method = JSON.parse(request.body).method;
    } catch {
      method = "";
    }
    if (method === "initialize") {
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "demo", version: "0" },
        },
      });
      return [{
        data: `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        end: true,
      }];
    }
    return [{ data: "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", end: true }];
  }
  const body = "hello";
  return [{
    data: `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    end: true,
  }];
}

function guestTlsRecords(guest) {
  const streams = new Map();
  for (const frame of guest.frames) {
    if (frame.length < 54 || get16(frame, 12) !== 0x0800 || frame[23] !== 6) continue;
    const ihl = (frame[14] & 15) * 4;
    const ipTotal = get16(frame, 16);
    if (frame[14] !== 69 || ihl < 20 || ipTotal < ihl + 20) continue;
    const tcpAt = 14 + ihl;
    if (tcpAt + 20 > frame.length) continue;
    const dataOff = ((frame[tcpAt + 12] ?? 0) >> 4) * 4;
    const payloadLen = ipTotal - ihl - dataOff;
    if (dataOff < 20 || payloadLen <= 0) continue;
    const start = tcpAt + dataOff;
    if (start + payloadLen > frame.length) continue;
    const port = get16(frame, tcpAt);
    const seq = get32(frame, tcpAt + 4);
    const payload = Uint8Array.from(frame.subarray(start, start + payloadLen));
    let list = streams.get(port);
    if (list === undefined) {
      list = [];
      streams.set(port, list);
    }
    list.push({ seq, payload });
  }
  const records = [];
  for (const list of streams.values()) {
    list.sort((left, right) => left.seq - right.seq);
    const parts = [];
    let end = -1;
    for (const item of list) {
      if (item.seq + item.payload.length <= end) continue;
      let payload = item.payload;
      if (item.seq < end) payload = payload.subarray(end - item.seq);
      parts.push(Buffer.from(payload));
      end = Math.max(end, item.seq + item.payload.length);
    }
    const stream = Buffer.concat(parts);
    let at = 0;
    while (at + 5 <= stream.length) {
      const type = stream[at];
      const version = (stream[at + 1] << 8) | stream[at + 2];
      const length = (stream[at + 3] << 8) | stream[at + 4];
      if (type < 20 || type > 23 || (version !== 0x0301 && version !== 0x0303) || length > 16640) break;
      records.push({ type, version, length });
      at += 5 + length;
    }
  }
  return records;
}

/* ---- deterministic virtual network ---- */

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
    waitRequests: [],
    frames: [],
    heap: homeBit + 16777216n,
    freeBlocks: [],
  };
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
    udpFragments: new Map(),
    peer: {
      arp: true,
      icmp: true,
      udpReply: true,
      dns: "answer",
      dnsBig: false,
      dhcpMode: "normal",
      dropArpRequests: 0,
      dropGuestTcpSyn: 0,
      dropGuestTcpData: 0,
      tcpSilent: false,
      tlsSilent: false,
      tcpNoAckData: false,
    },
  };
}

function scheduleToGuest(net, guest, frame, at) {
  guest.rxQueue.push({ frame: Uint8Array.from(frame), at, order: net.order });
  net.order += 1;
  guest.rxQueue.sort((left, right) => left.at - right.at || left.order - right.order);
  if (guest.waiting && guest.wakeAt > at) {
    guest.wakeAt = at;
  }
}

function peerDelay(net) {
  return net.oneWayMs * 2;
}

function replyFromPeer(net, guest, frame) {
  const copy = Uint8Array.from(frame);
  net.frames.push({ direction: "peer->guest", frame: copy, at: net.now + peerDelay(net) });
  scheduleToGuest(net, guest, copy, net.now + peerDelay(net));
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
    const targetIp = get32(frame, 38);
    if (targetIp !== peerIp) return;
    if (net.peer.dropArpRequests > 0) {
      net.peer.dropArpRequests -= 1;
      net.drops.push({ kind: "arp-request", at: net.now });
      return;
    }
    if (!net.peer.arp) return;
    net.events.push({ at: net.now, peer: "arp" });
    replyFromPeer(net, guest, buildArpReply(clientMac, clientIp));
    return;
  }
  if (type !== 0x0800) return;
  const protocol = frame[23];
  if (protocol === 1) {
    if (!net.peer.icmp || frame[34] !== 8) return;
    const reply = buildIcmpEchoReply(frame, frame.length);
    if (reply !== null && net.peer.icmp !== "silent") {
      net.events.push({ at: net.now, peer: "icmp" });
      replyFromPeer(net, guest, reply);
    }
    return;
  }
  if (protocol === 17) {
    if (frame.length >= 34) {
      const fragField = get16(frame, 20);
      if ((fragField & 0x3fff) !== 0) {
        const ihl = (frame[14] & 15) * 4;
        const ipTotal = get16(frame, 16);
        if (frame[14] !== 69 || ipTotal > frame.length || ihl < 20) return;
        const start = 14 + ihl;
        const ipPayload = ipTotal - ihl;
        const offset = (fragField & 0x1fff) * 8;
        const more = (fragField & 0x2000) !== 0;
        const srcIp = get32(frame, 26);
        const dstIp = get32(frame, 30);
        const ident = get16(frame, 18);
        const key = `${String(srcIp)}:${String(dstIp)}:${String(ident)}`;
        let entry = net.udpFragments.get(key);
        const segment = frame.subarray(start, start + ipPayload);
        if (offset === 0) {
          if (ipPayload < 8) return;
          const total = get16(segment, 4);
          if (total < 8) return;
          entry = { total, data: new Uint8Array(total), seen: new Uint8Array(total), have: 0 };
          net.udpFragments.set(key, entry);
        }
        if (entry === undefined || offset + ipPayload > entry.total) return;
        for (let index = 0; index < ipPayload; index += 1) {
          const at = offset + index;
          if (entry.seen[at] === 0) {
            entry.seen[at] = 1;
            entry.have += 1;
          }
          entry.data[at] = segment[index] ?? 0;
        }
        if (more || entry.have !== entry.total) return;
        net.udpFragments.delete(key);
        const udp = entry.data;
        const dstPort = get16(udp, 2);
        const srcPort = get16(udp, 0);
        if (dstPort === 7 && net.peer.udpReply) {
          net.events.push({ at: net.now, peer: "udp-fragmented-echo" });
          const payload = udp.subarray(8);
          for (const reply of buildUdpReplyFragments(peerIp, 7, clientIp, srcPort, payload)) {
            replyFromPeer(net, guest, reply);
          }
        }
        return;
      }
    }
    const udp = parseUdp(frame);
    if (udp === null) return;
    if (udp.dstPort === 67) {
      const kind = frame[284] ?? 0;
      if (net.peer.dhcpMode === "silent") return;
      if (net.peer.dhcpMode === "offer-only" && kind === 1) {
        net.events.push({ at: net.now, peer: "dhcp-offer" });
        replyFromPeer(net, guest, buildDhcpReply(2));
        return;
      }
      if (net.peer.dhcpMode === "normal") {
        net.events.push({ at: net.now, peer: kind === 1 ? "dhcp-offer" : "dhcp-ack" });
        replyFromPeer(net, guest, buildDhcpReply(kind === 1 ? 2 : 5));
      }
      return;
    }
    if (udp.dstPort === 53) {
      net.events.push({ at: net.now, peer: udp.dstIp === publicDnsIp ? "dns-query-public" : "dns-query-gateway" });
      if (net.peer.dns === "silent") return;
      if (net.peer.dns === "silent-gateway" && udp.dstIp === peerIp) return;
      const wantsServer = dnsQueryName(udp.payload) === "server.test";
      const reply = buildDnsReply(udp.payload, wantsServer ? peerIp : 167772162, net.peer.dnsBig === true);
      if (reply === null) return;
      net.events.push({ at: net.now, peer: udp.dstIp === publicDnsIp ? "dns-public" : "dns-gateway" });
      replyFromPeer(net, guest, buildUdpReply(udp.dstIp, 53, clientIp, udp.srcPort, reply));
      return;
    }
    if (udp.dstPort === 7 && net.peer.udpReply) {
      net.events.push({ at: net.now, peer: "udp-echo" });
      replyFromPeer(net, guest, buildUdpReply(udp.dstIp, 7, clientIp, udp.srcPort, udp.payload));
      return;
    }
    return;
  }
  if (protocol === 6) {
    if (net.tcpPeer !== undefined) {
      const peerFrame = Uint8Array.from(copy);
      const at = net.now + net.oneWayMs;
      net.timers.push({
        at,
        order: net.order,
        run() {
          net.tcpPeer.onGuestFrame(peerFrame);
        },
      });
      net.order += 1;
    }
  }
}

function fireDueTimer(net) {
  let best = -1;
  for (let index = 0; index < net.timers.length; index += 1) {
    const timer = net.timers[index];
    if (timer.at > net.now) continue;
    if (best < 0 || timer.at < net.timers[best].at || (timer.at === net.timers[best].at && timer.order < net.timers[best].order)) {
      best = index;
    }
  }
  if (best < 0) return false;
  const [timer] = net.timers.splice(best, 1);
  net.now = Math.max(net.now, timer.at);
  timer.run();
  return true;
}

function handleSvc(net, guest, service) {
  const memory = guest.memory;
  if (service === 5n) return 2n;
  if (service === 30n) {
    writeI64(memory, homeBit + 128n, BigInt(net.now));
    return 0n;
  }
  if (service === 65n) return homeBit;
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
  if (service === 41n) {
    writeI64(memory, homeBit + 192n, 262144n);
    writeI64(memory, homeBit + 256n, 8n);
    writeI64(memory, homeBit + 320n, 2n);
    return 0n;
  }
  if (service === 45n) {
    writeI64(memory, homeBit + 256n, 0n);
    return 0n;
  }
  if (service === 42n) {
    const length = readI64(memory, homeBit + 128n);
    const address = readI64(memory, homeBit + 192n);
    if (length < 1n || length > 262144n || address < 0n) return -7n;
    handleGuestFrame(net, guest, readBytes(memory, address, Number(length)));
    return 0n;
  }
  if (service === 43n) {
    const capacity = readI64(memory, homeBit + 128n);
    const address = readI64(memory, homeBit + 192n);
    if (capacity < 0n || capacity > 262144n || address < 0n) return -7n;
    while (guest.rxQueue.length > 0 && guest.rxQueue[0].at <= net.now) {
      const item = guest.rxQueue.shift();
      if (item.frame.length > Number(capacity)) return -4n;
      writeBytes(memory, address, item.frame);
      return BigInt(item.frame.length);
    }
    const waitRaw = Number(readI64(memory, homeBit + 384n));
    const waitMs = Number.isFinite(waitRaw) && waitRaw > 0 ? waitRaw : 0;
    guest.waitRequests.push(waitMs);
    guest.pendingWaitMs = waitMs;
    return -1n;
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
    if (outcome.kind !== "escape") fail(`${guest.name} unknown stop`);
    const action = handleEscape(net, guest, outcome);
    guest.state.rip = outcome.next;
    if (action === "yield") return;
  }
  return;
}

async function flushAsync() {
  for (let index = 0; index < 4; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function runNet(net, guest) {
  let guard = 0;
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
      slice(net, guest);
      guard += 1;
      if (guard > 500000) fail("net slice guard");
      continue;
    }
    await flushAsync();
    if (guest.rxQueue.length > 0 && guest.rxQueue[0].at <= net.now) {
      continue;
    }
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

/* ---- scenarios ---- */

const probeImage = compile("nontcp-probe", probeSource());

function runProbe(name, rttMs, op, timeout, arg1 = 0, arg2 = 0, configure = () => {}) {
  const guest = makeGuest(name, probeImage);
  const net = makeNet(rttMs);
  writeI64(guest.memory, probeSlot(0), BigInt(op));
  writeI64(guest.memory, probeSlot(1), BigInt(timeout));
  writeI64(guest.memory, probeSlot(2), BigInt(arg1));
  writeI64(guest.memory, probeSlot(3), BigInt(arg2));
  configure(net, guest);
  if (op >= 7) {
    net.tcpPeer = new TlsTcpPeer(net, guest, net.responder ?? defaultHttpsResponder);
  }
  return { net, guest, run: () => runNet(net, guest) };
}

async function testArpRtt() {
  const summary = [];
  for (const rtt of [0, 20, 80]) {
    const { net, guest, run } = runProbe(`arp${rtt}`, rtt, 2, 500, peerIp);
    await run();
    expect(guest.rax === 0n && readI64(guest.memory, probeSlot(10)) === 0n, `arp rtt ${rtt} status ${guest.rax}`);
    expect(readI64(guest.memory, probeSlot(11)) === peerMac, `arp rtt ${rtt} mac`);
    expect(net.now === rtt, `arp rtt ${rtt} elapsed ${net.now}`);
    if (rtt === 0) {
      expect(guest.waitRequests.length === 0, `arp rtt 0 unexpected wait ${guest.waitRequests.join(",")}`);
    } else {
      expect(guest.waitRequests.length === 1 && guest.waitRequests[0] === 166, `arp rtt ${rtt} wait ${guest.waitRequests.join(",")}`);
    }
    summary.push(`${rtt}ms:${net.now}ms`);
  }
  const odd = runProbe("arp7", 7, 2, 500, peerIp);
  await odd.run();
  expect(odd.guest.rax === 0n, `arp rtt 7 status ${odd.guest.rax}`);
  expect(odd.net.now === 7, `arp rtt 7 elapsed ${odd.net.now} (event wait must not round to 10ms)`);
  summary.push(`7ms:${odd.net.now}ms`);
  console.log(`non-tcp arp rtt: ${summary.join(" ")}`);
}

async function testArpLossAndSilent() {
  for (const rtt of [20, 80]) {
    const { net, guest, run } = runProbe(`arploss${rtt}`, rtt, 2, 300, peerIp, 0, (net) => {
      net.peer.dropArpRequests = 1;
    });
    await run();
    expect(guest.rax === 0n, `arp loss rtt ${rtt} status ${guest.rax}`);
    expect(net.now === rtt + 300 / 3, `arp loss rtt ${rtt} elapsed ${net.now}`);
    expect(net.drops.length === 1, "arp loss expected one drop");
    const sent = guest.frames.filter((frame) => get16(frame, 12) === 0x0806).length;
    expect(sent === 2, `arp loss requests ${sent}`);
  }
  const { net, guest, run } = runProbe("arpsilent", 0, 2, 300, 167772169);
  await run();
  expect(guest.rax === 4n && readI64(guest.memory, probeSlot(10)) === 4n, `arp silent status ${guest.rax}`);
  expect(net.now === 300, `arp silent elapsed ${net.now}`);
  const sent = guest.frames.filter((frame) => get16(frame, 12) === 0x0806).length;
  expect(sent === 3, `arp silent requests ${sent}`);
  expect(guest.waitRequests.length === 3 && guest.waitRequests.every((value) => value === 100), `arp silent waits ${guest.waitRequests.join(",")}`);
  console.log(`arp loss/silent: loss(retry) and 300ms silent budget with ${guest.waitRequests.length} event waits ok`);
}

async function testIcmpUdp() {
  const summary = [];
  for (const rtt of [0, 20, 80]) {
    const { net, guest, run } = runProbe(`ping${rtt}`, rtt, 3, 500, peerIp, 1);
    await run();
    expect(readI64(guest.memory, probeSlot(10)) === 1n, `ping rtt ${rtt} replies ${readI64(guest.memory, probeSlot(10))}`);
    expect(net.now === rtt * 2, `ping rtt ${rtt} elapsed ${net.now}`);
    summary.push(`${rtt}ms:${net.now}ms`);
  }
  console.log(`non-tcp icmp rtt (arp+echo): ${summary.join(" ")}`);

  const { net, guest, run } = runProbe("pingsilent", 20, 3, 300, peerIp, 1, (net) => {
    net.peer.arp = true;
    net.peer.icmp = "silent";
  });
  await run();
  expect(readI64(guest.memory, probeSlot(10)) === 0n, `ping silent replies ${readI64(guest.memory, probeSlot(10))}`);
  expect(net.now === 20 + 300, `ping silent elapsed ${net.now}`);

  const udpSummary = [];
  for (const rtt of [0, 20, 80]) {
    const { net, guest, run } = runProbe(`udp${rtt}`, rtt, 4, 500, peerIp, 500);
    await run();
    expect(readI64(guest.memory, probeSlot(11)) === 8n, `udp rtt ${rtt} got ${readI64(guest.memory, probeSlot(11))}`);
    expect(net.now === rtt * 2, `udp rtt ${rtt} elapsed ${net.now}`);
    expect(Buffer.from(readBytes(guest.memory, homeBit + 2491648n, 8)).toString("ascii") === "netprobe", "udp payload");
    udpSummary.push(`${rtt}ms:${net.now}ms`);
  }
  console.log(`non-tcp udp rtt (arp+echo): ${udpSummary.join(" ")}`);

  const { net: udpNet, guest: udpGuest, run: runUdp } = runProbe("udpsilent", 20, 4, 500, peerIp, 300, (net) => {
    net.peer.udpReply = false;
  });
  await runUdp();
  expect(readI64(udpGuest.memory, probeSlot(11)) === -4n, `udp silent got ${readI64(udpGuest.memory, probeSlot(11))}`);
  expect(udpNet.now === 20 + 300, `udp silent elapsed ${udpNet.now}`);
  expect(udpNet.peer !== undefined, "net peer");

  const { net: bigNet, guest: bigGuest, run: runBig } = runProbe("udpbig", 0, 12, 3000);
  await runBig();
  expect(bigGuest.rax === 9000n, `udp big rax ${bigGuest.rax}`);
  expect(readI64(bigGuest.memory, probeSlot(10)) === 0n, `udp big send ${readI64(bigGuest.memory, probeSlot(10))}`);
  expect(readI64(bigGuest.memory, probeSlot(11)) === 9000n, `udp big recv ${readI64(bigGuest.memory, probeSlot(11))}`);
  expect(readI64(bigGuest.memory, probeSlot(13)) === BigInt(peerIp), `udp big source ip ${readI64(bigGuest.memory, probeSlot(13))}`);
  expect(readI64(bigGuest.memory, probeSlot(14)) === 7n, `udp big source port ${readI64(bigGuest.memory, probeSlot(14))}`);
  expect(bigNet.events.some((event) => event.peer === "udp-fragmented-echo"), "udp big fragmented echo event");

  const httpLong = runProbe("httplong", 0, 13, 3000);
  await httpLong.run();
  expect(httpLong.guest.rax === 1n, `http long rax ${httpLong.guest.rax}`);
  expect(readI64(httpLong.guest.memory, probeSlot(10)) === 0n, `http long parse rc ${readI64(httpLong.guest.memory, probeSlot(10))}`);
  expect(readI64(httpLong.guest.memory, probeSlot(11)) === 200n, `http long status ${readI64(httpLong.guest.memory, probeSlot(11))}`);
  expect(readI64(httpLong.guest.memory, probeSlot(13)) > 9000n, `http long request wrote ${readI64(httpLong.guest.memory, probeSlot(13))}`);
  expect(readI64(httpLong.guest.memory, probeSlot(14)) > 70000n, `http big body wrote ${readI64(httpLong.guest.memory, probeSlot(14))}`);
  console.log("icmp/udp silent deadline and 9000-byte IPv4 fragmentation/reassembly; long HTTP line/body ok");
}

async function testDhcp() {
  const summary = [];
  for (const rtt of [0, 20, 80]) {
    const { net, guest, run } = runProbe(`dhcp${rtt}`, rtt, 5, 500);
    await run();
    expect(guest.rax === 0n, `dhcp rtt ${rtt} status ${guest.rax}`);
    expect(readI64(guest.memory, probeSlot(11)) === BigInt(offeredIp), `dhcp rtt ${rtt} ip`);
    expect(readI64(guest.memory, probeSlot(13)) === BigInt(peerIp), `dhcp rtt ${rtt} gateway`);
    expect(net.now === rtt * 2, `dhcp rtt ${rtt} elapsed ${net.now}`);
    summary.push(`${rtt}ms:${net.now}ms`);
  }
  console.log(`non-tcp dhcp rtt: ${summary.join(" ")}`);

  const silent = runProbe("dhcpsilent", 20, 5, 300, 0, 0, (net) => {
    net.peer.dhcpMode = "silent";
  });
  await silent.run();
  expect(silent.guest.rax === -4n, `dhcp silent status ${silent.guest.rax}`);
  expect(silent.net.now === 300, `dhcp silent elapsed ${silent.net.now}`);
  expect(silent.guest.frames.length === 1, `dhcp silent sends ${silent.guest.frames.length}`);
  expect(silent.guest.waitRequests[0] === 300, `dhcp silent wait ${silent.guest.waitRequests.join(",")}`);

  const offerOnly = runProbe("dhcpacksilent", 20, 5, 300, 0, 0, (net) => {
    net.peer.dhcpMode = "offer-only";
  });
  await offerOnly.run();
  expect(offerOnly.guest.rax === -4n, `dhcp ack silent status ${offerOnly.guest.rax}`);
  expect(offerOnly.net.now === 300, `dhcp ack silent elapsed ${offerOnly.net.now}`);
  expect(offerOnly.guest.frames.length === 2, `dhcp ack silent sends ${offerOnly.guest.frames.length}`);
  expect(offerOnly.net.events.some((event) => event.peer === "dhcp-offer"), "dhcp offer observed");
  console.log("dhcp loss/no-reply budgets ok");
}

async function testDns() {
  const summary = [];
  for (const rtt of [0, 20, 80]) {
    const { net, guest, run } = runProbe(`dns${rtt}`, rtt, 6, 1000);
    await run();
    expect(guest.rax === 1n, `dns rtt ${rtt} status ${guest.rax}`);
    expect(readI64(guest.memory, probeSlot(11)) === BigInt(clientIp), `dns rtt ${rtt} ip ${readI64(guest.memory, probeSlot(11))}`);
    /* ARP gateway + DNS query/reply; no public fallback. */
    expect(net.now === rtt * 2, `dns rtt ${rtt} elapsed ${net.now}`);
    expect(net.events.filter((event) => event.peer === "dns-public").length === 0, `dns rtt ${rtt} public fallback`);
    summary.push(`${rtt}ms:${net.now}ms`);
  }
  const odd = runProbe("dns7", 7, 6, 1000);
  await odd.run();
  expect(odd.guest.rax === 1n, `dns rtt 7 status ${odd.guest.rax}`);
  expect(odd.net.now === 14, `dns rtt 7 elapsed ${odd.net.now} (arp+query must not round to 10ms)`);
  summary.push(`7ms:${odd.net.now}ms`);
  console.log(`non-tcp dns rtt: ${summary.join(" ")}`);

  const fallback = runProbe("dnsfallback", 20, 6, 400, 0, 0, (net) => {
    net.peer.dns = "silent-gateway";
  });
  await fallback.run();
  expect(fallback.guest.rax === 2n, `dns fallback status ${fallback.guest.rax}`);
  expect(fallback.net.events.some((event) => event.peer === "dns-query-gateway"), "dns gateway attempted");
  expect(fallback.net.events.some((event) => event.peer === "dns-query-public"), "dns public attempted");
  expect(fallback.net.now >= 200 && fallback.net.now <= 400, `dns fallback elapsed ${fallback.net.now}`);

  const silent = runProbe("dnssilent", 20, 6, 400, 0, 0, (net) => {
    net.peer.dns = "silent";
  });
  await silent.run();
  expect(silent.guest.rax === -4n, `dns silent status ${silent.guest.rax}`);
  expect(silent.net.now === 400, `dns silent elapsed ${silent.net.now}`);
  expect(silent.net.events.some((event) => event.peer === "dns-query-gateway"), "dns silent gateway");
  expect(silent.net.events.some((event) => event.peer === "dns-query-public"), "dns silent public");
  expect(silent.guest.waitRequests.length <= 5, `dns silent wait count ${silent.guest.waitRequests.length}`);
  const big = runProbe("dnsbig", 0, 6, 1000, 0, 0, (net) => {
    net.peer.dnsBig = true;
  });
  await big.run();
  expect(big.guest.rax === 1n, `dns big status ${big.guest.rax}`);
  expect(readI64(big.guest.memory, probeSlot(11)) === BigInt(clientIp), `dns big ip ${readI64(big.guest.memory, probeSlot(11))}`);
  console.log(`dns silent/fallback: fallback=${fallback.net.now}ms silent=${silent.net.now}ms waits=${silent.guest.waitRequests.join(",")}; >2048B reply ok`);
}

function expectHttpsOk(result, label) {
  expect(result.guest.rax === 200n, `${label} status ${result.guest.rax}`);
  expect(readI64(result.guest.memory, probeSlot(11)) === 5n, `${label} body len ${readI64(result.guest.memory, probeSlot(11))}`);
  expect(Buffer.from(readBytes(result.guest.memory, homeBit + 786432n, 5)).toString("ascii") === "hello", `${label} body`);
}

async function testHttpsSseMcp() {
  const httpsTimes = new Map();
  const httpsSummary = [];
  for (const rtt of [0, 20, 80]) {
    const result = runProbe(`https${rtt}`, rtt, 7, 3000);
    await result.run();
    expectHttpsOk(result, `https rtt ${rtt}`);
    expect(result.net.now < 3000, `https rtt ${rtt} elapsed ${result.net.now}`);
    if (rtt === 0) {
      expect(result.net.now === 0, `https rtt 0 elapsed ${result.net.now}`);
    } else {
      expect(result.net.now > 0 && result.net.now <= 12 * rtt, `https rtt ${rtt} elapsed ${result.net.now}`);
      expect(result.net.now % rtt === 0, `https rtt ${rtt} non-grid elapsed ${result.net.now}`);
      expect(result.guest.waitRequests.some((value) => value > 10), `https rtt ${rtt} waits ${result.guest.waitRequests.join(",")}`);
    }
    httpsTimes.set(rtt, result.net.now);
    httpsSummary.push(`${rtt}ms:${result.net.now}ms`);
  }
  expect(httpsTimes.get(80) === httpsTimes.get(20) * 4, `https rtt scaling ${httpsTimes.get(20)} -> ${httpsTimes.get(80)}`);
  console.log(`non-tcp https tls rtt: ${httpsSummary.join(" ")}`);

  const loss = runProbe("httpsloss", 20, 7, 3000, 0, 0, (net) => {
    net.peer.dropGuestTcpSyn = 1;
    net.peer.dropGuestTcpData = 1;
  });
  await loss.run();
  expectHttpsOk(loss, "https loss");
  expect(loss.net.drops.some((drop) => drop.kind === "tcp-syn"), "https loss missing tcp-syn drop");
  expect(loss.net.drops.some((drop) => drop.kind === "tcp-data"), "https loss missing tcp-data drop");
  expect(loss.net.now > httpsTimes.get(20) + 100, `https loss elapsed ${loss.net.now}`);

  /* L56 反例：HTTPS 大正文跨过旧 48 KiB 累计 Rx 窗口与 4 KiB 接收块。 */
  const large = runProbe("httpslarge", 0, 10, 3000);
  await large.run();
  const pattern = "0123456789abcdef";
  let expectLargeSum = 0n;
  for (let index = 0; index < 60000; index += 1) {
    expectLargeSum += BigInt(pattern.charCodeAt(index % pattern.length)) * BigInt((index % 251) + 1);
  }
  expect(large.guest.rax === 60000n, `https large total ${large.guest.rax}`);
  expect(readI64(large.guest.memory, probeSlot(11)) === 60000n, `https large probe total ${readI64(large.guest.memory, probeSlot(11))}`);
  expect(readI64(large.guest.memory, probeSlot(12)) === expectLargeSum, `https large hash ${readI64(large.guest.memory, probeSlot(12))} != ${expectLargeSum}`);

  /* L56 反例：9 KiB 请求在 TLS 里超过 4 KiB，线上应出现单条 >4096 的应用记录。 */
  const post = runProbe("httpspost9000", 0, 11, 3000);
  await post.run();
  expect(post.guest.rax === 200n, `https post status ${post.guest.rax}`);
  expect(readI64(post.guest.memory, probeSlot(10)) === 200n, `https post probe status ${readI64(post.guest.memory, probeSlot(10))}`);
  expect(readI64(post.guest.memory, probeSlot(11)) === 4n, `https post echo len ${readI64(post.guest.memory, probeSlot(11))}`);
  const postRecords = guestTlsRecords(post.guest);
  expect(postRecords.some((record) => record.type === 23 && record.length > 4096), `https post no >4096 TLS record: ${JSON.stringify(postRecords)}`);
  expect(postRecords.every((record) => record.length <= 16640), `https post record over TLS max: ${JSON.stringify(postRecords)}`);

  const connectSilent = runProbe("httpsconnectsilent", 20, 7, 300, 0, 0, (net) => {
    net.peer.tcpSilent = true;
  });
  await connectSilent.run();
  expect(connectSilent.guest.rax === -4n, `https connect silent status ${connectSilent.guest.rax}`);
  expect(connectSilent.net.now === 300, `https connect silent elapsed ${connectSilent.net.now}`);

  const tlsSilent = runProbe("httpstlssilent", 20, 7, 300, 0, 0, (net) => {
    net.peer.tlsSilent = true;
  });
  await tlsSilent.run();
  expect(tlsSilent.guest.rax === -4n, `https tls silent status ${tlsSilent.guest.rax}`);
  expect(tlsSilent.net.now === 300, `https tls silent elapsed ${tlsSilent.net.now}`);
  expect(tlsSilent.net.events.some((event) => event.peer === "tls-silent"), "https tls silent marker");

  const noAck = runProbe("httpsnoack", 20, 7, 300, 0, 0, (net) => {
    net.peer.tcpNoAckData = true;
  });
  await noAck.run();
  expect(noAck.guest.rax === -4n, `https no-ack status ${noAck.guest.rax}`);
  expect(noAck.net.now === 300, `https no-ack elapsed ${noAck.net.now}`);
  expect(noAck.net.events.some((event) => event.peer === "tcp-data-dropped"), "https no-ack data observed");

  const sseSummary = [];
  for (const rtt of [0, 20, 80]) {
    const sse = runProbe(`sse${rtt}`, rtt, 8, 3000);
    await sse.run();
    expect(sse.guest.rax === 1n, `sse rtt ${rtt} events ${sse.guest.rax}`);
    expect(readI64(sse.guest.memory, probeSlot(11)) === 5n, `sse rtt ${rtt} len ${readI64(sse.guest.memory, probeSlot(11))}`);
    expect(Buffer.from(readBytes(sse.guest.memory, homeBit + 917504n, 5)).toString("ascii") === "hello", `sse rtt ${rtt} data`);
    expect(sse.net.now === httpsTimes.get(rtt) + 30, `sse rtt ${rtt} stream elapsed ${sse.net.now} vs https ${httpsTimes.get(rtt)}`);
    sseSummary.push(`${rtt}ms:${sse.net.now}ms`);
  }

  const sseSilent = runProbe("ssesilent", 20, 8, 300, 0, 0, (net) => {
    net.peer.tcpSilent = true;
  });
  await sseSilent.run();
  expect(sseSilent.guest.rax === -4n, `sse silent status ${sseSilent.guest.rax}`);
  expect(sseSilent.net.now === 300, `sse silent elapsed ${sseSilent.net.now}`);

  const mcpSummary = [];
  for (const rtt of [0, 20, 80]) {
    const mcp = runProbe(`mcp${rtt}`, rtt, 9, 0);
    await mcp.run();
    expect(mcp.guest.rax === 0n, `mcp rtt ${rtt} status ${mcp.guest.rax}`);
    const resultLen = Number(readI64(mcp.guest.memory, probeSlot(11)));
    const result = Buffer.from(readBytes(mcp.guest.memory, homeBit + 1048576n, resultLen)).toString("utf8");
    expect(result === '{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"demo","version":"0"}}', `mcp rtt ${rtt} result ${result}`);
    expect(mcp.net.events.filter((event) => event.peer === "http-POST").length === 2, `mcp rtt ${rtt} initialize + notification posts`);
    expect(mcp.net.now === httpsTimes.get(rtt) * 2, `mcp rtt ${rtt} elapsed ${mcp.net.now} vs https ${httpsTimes.get(rtt)}`);
    mcpSummary.push(`${rtt}ms:${mcp.net.now}ms`);
  }

  const mcpSilent = runProbe("mcpsilent", 20, 9, 0, 0, 0, (net) => {
    net.peer.tcpSilent = true;
  });
  await mcpSilent.run();
  expect(mcpSilent.guest.rax === -4n, `mcp silent status ${mcpSilent.guest.rax}`);
  expect(mcpSilent.net.now === 8000, `mcp silent elapsed ${mcpSilent.net.now}`);
  console.log(`non-tcp sse tls rtt: ${sseSummary.join(" ")}`);
  console.log(`non-tcp mcp tls rtt: ${mcpSummary.join(" ")}`);
  console.log(`non-tcp tls fault: loss=${loss.net.now}ms connectSilent=${connectSilent.net.now}ms tlsSilent=${tlsSilent.net.now}ms noAck=${noAck.net.now}ms sseSilent=${sseSilent.net.now}ms mcpSilent=${mcpSilent.net.now}ms`);
}

async function main() {
  await testArpRtt();
  await testArpLossAndSilent();
  await testIcmpUdp();
  await testDhcp();
  await testDns();
  await testHttpsSseMcp();
  console.log("nontcp-fault-e2e: ARP/ICMP/UDP/DHCP/DNS/TLS/HTTPS/SSE/MCP event-driven RTT/loss/silent budgets ok");
}

try {
  await main();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
