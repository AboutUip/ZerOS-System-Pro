/**
 * netlib 真实 Rust ZNC2 虚拟网络回归。
 *
 * 使用真实 Rust `zeros-nic`（--wire virtual）和宿主 NicWireSession 作为第二端口，
 * 通过 NicRuntime 的异步控制/收发路径执行编译后的 netlib 高层库：
 * - `startFile` 虚拟线路 + DHCP（选项 1/3/6）→ DNS 配置 → resolve；
 * - ping 逐包元数据、pattern/TTL/统计，以及真实时钟超时；
 * - UDP 回显/元数据；TCP 回显；HTTP GET/POST/headers/Bearer；HTTPS GET；
 * - 所有交换都经过真实 ZNC2 WebSocket 服务与虚拟交换机，不使用内核模拟以太网。
 */
import assert from "node:assert/strict";
import { guestRandom } from "./fixtures/netlib-random.mjs";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Duplex } from "node:stream";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const binaryCandidates = process.platform === "win32"
  ? [
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/x86_64-pc-windows-gnu/release/zeros-nic.exe"),
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/release/zeros-nic.exe"),
      path.join(repo, "dev/Release/nic-target/x86_64-pc-windows-gnu/release/zeros-nic.exe"),
    ]
  : [
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/release/zeros-nic"),
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/x86_64-pc-windows-gnu/release/zeros-nic"),
      path.join(repo, "dev/Release/nic-target/x86_64-pc-windows-gnu/release/zeros-nic"),
    ];
const binary = binaryCandidates.find((candidate) => existsSync(candidate));
if (binary === undefined) {
  console.log("netlib-rust: skipped (build zeros-nic first)");
  process.exit(0);
}

const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Native } from "./Native/NativeRun";
      export { ZerOS as State } from "./Structure/NativeState";
      export { ZerOS as Session } from "../Nic/Bootstrap/NicWireSession";
      export { ZerOS as Runtime } from "../Nic/Bootstrap/NicRuntime";`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "netlib-rust-entry.ts",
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
const { NicWireSession } = nativeModule.Session.Hardware.Nic;
const runtime = nativeModule.Runtime.Hardware.Nic;

const obrc = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const nicDir = path.join(repo, "Driver/Nic");
const includeDirs = [
  nicDir,
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
];
mkdirSync(path.join(repo, ".tmp-cx"), { recursive: true });
const scratch = mkdtempSync(path.join(repo, ".tmp-cx", "netlib-rust-"));
const bufferBytes = 20_000_000;
const homeBit = 16777216n;
const entryBit = 96n;
const probeAt = 40000000n;
const text1Off = 8192n;
const text2Off = 24576n;
const outOff = 65536n;
const recvOff = 262144n;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;

const clientMac = 2199023255553n; // 02:00:00:00:00:01
const peerMac = 35184372088833n; // 20:00:00:00:00:01
const clientIp = 167772162; // 10.0.0.2
const peerIp = 167772161; // 10.0.0.1
const offeredIp = 167772180; // 10.0.0.20
const dhcpDnsIp = 167772211; // 10.0.0.51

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
  for (let index = 0; index < 8; index += 1) value |= BigInt(memory[at + index] ?? 0) << BigInt(index * 8);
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
function probeSlot(index) { return homeBit + probeAt + BigInt(index) * 64n; }
function textBit(which) { return homeBit + probeAt + (which === 1 ? text1Off : text2Off); }
function outBit() { return homeBit + probeAt + outOff; }
function recvBit() { return homeBit + probeAt + recvOff; }
function makePort(memory) {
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
function loadImage(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 16 || bytes[0] !== 0x5a || bytes[1] !== 0x4e || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    fail(`${file} is not a native ZNB1 image`);
  }
  const memory = new Uint8Array(bufferBytes);
  memory.set(bytes, 0);
  return memory;
}

const probeSource = `#VERSION 2
import netlib;
import memory;
import obr.proc.proc;

const long ProbeAt = 40000000L;
const long Text1 = ProbeAt + 8192L;
const long Text2 = ProbeAt + 24576L;
const long OutAt = ProbeAt + 65536L;
const long RecvAt = ProbeAt + 262144L;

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
deRfun dumpState(long slot): void {
  NetState st;
  long status = netlib::snapshot(&st);
  put(slot, status);
  put(slot + 1L, st.ok);
  put(slot + 2L, st.status);
  put(slot + 3L, st.wire);
  put(slot + 4L, st.mac);
  put(slot + 5L, st.ip);
  put(slot + 6L, st.prefix);
  put(slot + 7L, st.gateway);
  put(slot + 8L, st.dns);
  put(slot + 9L, st.dhcp);
  put(slot + 10L, st.stage);
}
deRfun clearReply(long slot): void {
  long index = 0L;
  while (index < 8L) { put(slot + index, 0L); index = index + 1L; }
}
deRfun storeReply(long slot, PingReply r): void {
  put(slot, r.status);
  put(slot + 1L, r.seq);
  put(slot + 2L, r.bytes);
  put(slot + 3L, r.ttl);
  put(slot + 4L, r.rttMs);
  put(slot + 5L, r.peerIp);
  put(slot + 6L, r.sendMs);
  put(slot + 7L, r.recvMs);
}
deRfun clearPingStats(long slot): void {
  long index = 0L;
  while (index < 11L) { put(slot + index, 0L); index = index + 1L; }
}
deRfun storePingStats(long slot, PingStats s): void {
  put(slot, s.sent);
  put(slot + 1L, s.received);
  put(slot + 2L, s.duplicates);
  put(slot + 3L, s.timeouts);
  put(slot + 4L, s.unreachable);
  put(slot + 5L, s.errors);
  put(slot + 6L, s.pending);
  put(slot + 7L, s.minRttMs);
  put(slot + 8L, s.avgRttMs);
  put(slot + 9L, s.maxRttMs);
  put(slot + 10L, s.lastRttMs);
}
deRfun copyText(long dest, string text): long {
  long count = (long)length(text);
  long index = 0L;
  while (index < count) {
    long value = (long)text[index];
    if (value < 0L) value = value + 256L;
    memory::storeOctet(value, dest + index * 8L);
    index = index + 1L;
  }
  return count;
}
deRfun main(): int {
  long home = obr::proc::home();
  long op = memory::load64(home + ProbeAt);
  if (op == 1L) {
    long status = netlib::startFile("/etc/network.conf", memory::load64(home + ProbeAt + 64L));
    put(20L, status);
    dumpState(21L);
    return 0;
  }
  if (op == 10L) {
    long init = netlib::startFile("/etc/network.conf", memory::load64(home + ProbeAt + 1L * 64L));
    put(20L, init);
    dumpState(21L);
    if (init != 0L) return 0;
    string name = textAt(home + Text1, memory::load64(home + ProbeAt + 2L * 64L));
    long ip = 0L;
    long status = netlib::resolve(name, memory::load64(home + ProbeAt + 3L * 64L), &ip);
    put(60L, status);
    put(61L, ip);
    return 0;
  }
  if (op == 11L) {
    long init = netlib::startFile("/etc/network.conf", memory::load64(home + ProbeAt + 1L * 64L));
    put(20L, init);
    if (init != 0L) return 0;
    string target = textAt(home + Text1, memory::load64(home + ProbeAt + 2L * 64L));
    string pattern = textAt(home + Text2, memory::load64(home + ProbeAt + 3L * 64L));
    PingOptions options;
    netlib::pingDefaults(&options);
    options.payloadSize = memory::load64(home + ProbeAt + 4L * 64L);
    options.ttl = memory::load64(home + ProbeAt + 5L * 64L);
    options.timeoutMs = memory::load64(home + ProbeAt + 6L * 64L);
    options.flags = memory::load64(home + ProbeAt + 7L * 64L);
    long peer = 0L;
    long handle = netlib::pingOpen(target, &options, pattern, &peer);
    put(21L, handle);
    put(22L, peer);
    if (handle <= 0L) return 0;
    long seq = netlib::pingSend(handle);
    put(23L, seq);
    PingReply reply;
    clearReply(25L);
    long polled = netlib::pingPoll(handle, memory::load64(home + ProbeAt + 8L * 64L), &reply);
    put(24L, polled);
    storeReply(25L, reply);
    PingStats stats;
    clearPingStats(44L);
    long statsRet = netlib::pingStats(handle, &stats);
    put(44L, statsRet);
    storePingStats(45L, stats);
    put(56L, netlib::pingOutstanding(handle));
    put(57L, netlib::pingOldestSeq(handle));
    put(58L, netlib::pingClose(handle));
    return 0;
  }
  if (op == 13L) {
    long init = netlib::startFile("/etc/network.conf", memory::load64(home + ProbeAt + 1L * 64L));
    put(20L, init);
    if (init != 0L) return 0;
    string host = textAt(home + Text1, memory::load64(home + ProbeAt + 2L * 64L));
    long port = memory::load64(home + ProbeAt + 3L * 64L);
    long timeout = memory::load64(home + ProbeAt + 4L * 64L);
    long handle = netlib::tcpConnect(host, port, timeout);
    put(21L, handle);
    if (handle <= 0L) return 0;
    string payload = "hello-rust-tcp";
    long length = copyText(home + OutAt, payload);
    put(22L, netlib::tcpSend(handle, home + OutAt, length, timeout));
    long got = netlib::tcpRecv(handle, home + RecvAt, 1024L, timeout);
    put(23L, got);
    put(24L, netlib::tcpClose(handle));
    return 0;
  }
  if (op == 14L) {
    long init = netlib::startFile("/etc/network.conf", memory::load64(home + ProbeAt + 1L * 64L));
    put(20L, init);
    if (init != 0L) return 0;
    string host = textAt(home + Text1, memory::load64(home + ProbeAt + 2L * 64L));
    long timeout = memory::load64(home + ProbeAt + 3L * 64L);
    string payload = "udp-rust!";
    long length = copyText(home + OutAt, payload);
    put(21L, netlib::udpSend(host, 40000L, 7L, home + OutAt, length, timeout));
    long srcIp = 0L;
    long srcPort = 0L;
    long got = netlib::udpRecv(40000L, home + RecvAt, 2048L, timeout, &srcIp, &srcPort);
    put(22L, got);
    put(23L, srcIp);
    put(24L, srcPort);
    return 0;
  }
  if (op == 16L || op == 17L) {
    long init = netlib::startFile("/etc/network.conf", memory::load64(home + ProbeAt + 1L * 64L));
    put(20L, init);
    if (init != 0L) return 0;
    string url = textAt(home + Text1, memory::load64(home + ProbeAt + 2L * 64L));
    long bodyLen = memory::load64(home + ProbeAt + 3L * 64L);
    long timeout = memory::load64(home + ProbeAt + 4L * 64L);
    long post = memory::load64(home + ProbeAt + 5L * 64L);
    netlib::clearHeaders();
    netlib::header("X-Test", "netlib");
    HttpResult result;
    long status = 0L;
    if (op == 16L) {
      if (post == 1L) {
        status = netlib::httpRequest("POST", url, "Authorization", "secret-token", home + Text2, bodyLen, home + OutAt, 4096L, timeout, &result);
      } else {
        status = netlib::httpRequest("GET", url, "Authorization", "secret-token", 0L, 0L, home + OutAt, 4096L, timeout, &result);
      }
    } else {
      status = netlib::httpsRequest("GET", url, "Authorization", "secret-token", 0L, 0L, home + OutAt, 4096L, timeout, &result);
    }
    put(21L, status);
    put(22L, result.status);
    put(23L, result.bodyLen);
    put(24L, result.truncated);
    put(25L, result.peerIp);
    put(26L, result.port);
    return 0;
  }
  return 0;
}
`;

function compileProbe() {
  const file = path.join(scratch, "netlib-rust-probe.obr");
  writeFileSync(file, probeSource, "utf8");
  const output = path.join(scratch, "netlib-rust-probe");
  const sources = [
    file,
    path.join(nicDir, "netlib.obr"),
    path.join(nicDir, "net.obr"),
    path.join(nicDir, "niclocal.obr"),
    path.join(nicDir, "dhcp.obr"),
    path.join(nicDir, "dns.obr"),
    path.join(nicDir, "tcp.obr"),
    path.join(nicDir, "http.obr"),
    path.join(nicDir, "httpreq.obr"),
    path.join(nicDir, "x509.obr"),
    path.join(nicDir, "tls.obr"),
    path.join(nicDir, "https.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/proc.obr"),
  ];
  const args = [...sources, "--legacy", ...includeDirs.flatMap((dir) => ["-I", dir]), "-o", output];
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) fail(`netlib rust probe compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  return output;
}

/* ---------------- frame helpers ---------------- */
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

class RustPeer {
  constructor(session, options = {}) {
    this.session = session;
    this.options = {
      icmpSilent: false,
      icmpTtl: 64,
      dhcpDns: true,
      dnsNoAnswer: false,
      ...options,
    };
    this.outgoing = [];
    this.active = false;
    this.events = [];
    this.requests = [];
    this.icmpRequests = [];
    this.connections = new Map();
    this.nextId = 1;
  }
  async open() {
    await this.session.open();
    this.active = true;
    this.loop = this.run().catch((error) => {
      this.loopError = error;
    });
  }
  enqueue(frame) {
    this.outgoing.push(frame);
  }
  async pump() {
    if (this.outgoing.length === 0) return;
    const batch = this.outgoing.splice(0);
    const reply = await this.session.sendFrames(batch);
    if (reply.status !== 0) fail(`rust peer send failed: ${reply.status}`);
  }
  async run() {
    while (this.active) {
      try {
        if (this.outgoing.length > 0) await this.pump();
        if (!this.active) break;
        const received = await this.session.receive(8192, 1);
        if (!this.active) break;
        if (received.status === 0 && received.frames !== null) {
          for (const frame of received.frames) this.handleFrame(Uint8Array.from(frame));
        } else if (received.status !== 7 && received.status !== 0) {
          if (this.active) fail(`rust peer receive failed: ${received.status}`);
        }
      } catch (error) {
        if (!this.active) break;
        throw error;
      }
    }
  }
  async close() {
    this.active = false;
    try { await this.pump(); } catch { /* ignore */ }
    try { this.session.close(); } catch { /* ignore */ }
    if (this.loop !== undefined) {
      try { await this.loop; } catch { /* ignore */ }
    }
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
      key: tlsKeyPem,
      cert: tlsCertPem,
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
function makeGuest(name, image, config) {
  const memory = loadImage(image);
  return {
    name,
    memory,
    port: makePort(memory),
    state: freshNativeState(entryBit),
    halted: false,
    rax: 0n,
    files: new Map([["/etc/network.conf", config]]),
    openFile: null,
    heap: homeBit + 16777216n,
    freeBlocks: [],
    clockStart: performance.now(),
  };
}
async function handleSvc(guest, service) {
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
    const bytes = Buffer.from(guest.files.get(guest.openFile) ?? "", "utf8");
    if (offset > bytes.length) {
      writeI64(memory, homeBit + 320n, 0n);
      return 0n;
    }
    const take = Math.min(count, bytes.length - offset);
    memory.set(bytes.subarray(offset, offset + take), address);
    writeI64(memory, homeBit + 320n, BigInt(take));
    return 0n;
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
  if (service === 30n) {
    writeI64(memory, homeBit + 128n, BigInt(Math.max(0, Math.floor(performance.now() - guest.clockStart))));
    return 0n;
  }
  if (service === 65n) return homeBit;
  if (service === 41n) {
    const info = await runtime.readInfo();
    writeI64(memory, homeBit + 192n, BigInt(info.frameMax));
    writeI64(memory, homeBit + 256n, BigInt(info.queueDepth));
    writeI64(memory, homeBit + 320n, BigInt(info.wireKind));
    return BigInt(info.status);
  }
  if (service === 42n) {
    const length = Number(readI64(memory, homeBit + 128n));
    const address = readI64(memory, homeBit + 192n);
    if (length < 1 || length > 262144 || address < 0n) return -7n;
    const frame = readBytes(memory, address, length);
    const status = await runtime.sendFrame(frame);
    return BigInt(status);
  }
  if (service === 43n) {
    const capacity = Number(readI64(memory, homeBit + 128n));
    const address = readI64(memory, homeBit + 192n);
    if (capacity < 0 || capacity > 262144 || address < 0n) return -7n;
    const waitRaw = Number(readI64(memory, homeBit + 384n));
    const waitMs = Number.isFinite(waitRaw) && waitRaw > 0 ? waitRaw : 0;
    const reply = await runtime.receiveFrame(capacity, waitMs > 0 ? waitMs : undefined);
    if (reply.status === 0) {
      if (reply.bytes.length > capacity) return -4n;
      writeBytes(memory, address, reply.bytes);
      return BigInt(reply.bytes.length);
    }
    if (reply.status === 1) return -1n;
    if (reply.status === 4) return -4n;
    if (reply.status === 5) return -5n;
    if (reply.status === 8) return -5n;
    return -BigInt(reply.status);
  }
  if (service === 45n) {
    const marker = Number(readI64(memory, homeBit + 256n));
    if (marker === 77) {
      const count = Number(readI64(memory, homeBit + 192n));
      const text = Buffer.from(readBytes(memory, homeBit + 131072n, count)).toString("utf8");
      peerEvents.push(text);
      return BigInt(runtime.configureWire(text));
    }
    const payload = readBytes(memory, homeBit + 128n, 8);
    const reply = await runtime.control(0, payload);
    return BigInt(reply[0] ?? 7);
  }
  fail(`${guest.name} unimplemented service ${service}`);
}
const peerEvents = [];
async function handleEscape(guest, escape) {
  const regs = escape.regs;
  if (escape.opcode === 1) {
    guest.state.reg[regs[0]] = 0n;
    return "cont";
  }
  if (escape.opcode === 5) {
    const service = signed(guest.state.reg[regs[1]] ?? 0n);
    const result = await handleSvc(guest, BigInt(service));
    guest.state.reg[regs[0]] = result;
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
    await new Promise((resolve) => setTimeout(resolve, wait));
    return "cont";
  }
  fail(`${guest.name} unimplemented escape opcode ${escape.opcode}`);
}
async function runGuest(guest, limit = 100_000_000) {
  let steps = 0;
  while (!guest.halted) {
    steps += 1;
    if (steps > limit) fail(`${guest.name} step guard`);
    if ((steps & 4095) === 0) await new Promise((resolve) => setImmediate(resolve));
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
    const action = await handleEscape(guest, outcome);
    guest.state.rip = outcome.next;
    if (action === "yield") await new Promise((resolve) => setImmediate(resolve));
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("no tcp address"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}
function makeSessionConfig(endpoint) {
  return {
    endpoint,
    generation: 1n,
    frameBytes: 1024n * 1024n,
    batchBytes: 16n * 1024n * 1024n,
    packets: 1024n,
    rxQueues: 8n,
    txQueues: 8n,
  };
}
function slot(guest, index) { return readI64(guest.memory, probeSlot(index)); }
function expectStatus(guest, index, expected, label) {
  assert.equal(Number(slot(guest, index)), expected, `${label}: slot ${index}`);
}

let probeImage = null;
const STATIC_CONFIG = "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n";
const DHCP_CONFIG = "wire=virtual\nmac=02:00:00:00:00:01\nip=dhcp\n";

async function runScenario(serverUrl, name, options) {
  const guest = makeGuest(name, probeImage, options.config ?? STATIC_CONFIG);
  if (options.text1 !== undefined) writeBytes(guest.memory, textBit(1), Buffer.from(options.text1, "utf8"));
  if (options.text2 !== undefined) writeBytes(guest.memory, textBit(2), Buffer.from(options.text2, "utf8"));
  writeI64(guest.memory, probeSlot(0), BigInt(options.op));
  for (const [key, value] of Object.entries(options.slots ?? {})) {
    writeI64(guest.memory, probeSlot(Number(key)), BigInt(value));
  }
  const peerSession = new NicWireSession(`${serverUrl}?wire=virtual`, makeSessionConfig(2n), { timeoutMs: 10000 });
  const peer = new RustPeer(peerSession, options.peer);
  await peer.open();
  try {
    await runGuest(guest);
    assert.equal(guest.rax, 0n, `${name} exit code`);
  } finally {
    await peer.close();
  }
  return { guest, peer };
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
  probeImage = compileProbe();
  const port = await freePort();
  const server = spawn(binary, ["--addr", `127.0.0.1:${String(port)}`, "--wire", "virtual"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  const startedAt = performance.now();
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`zeros-nic did not start: ${logs.join("")}`)), 5000);
      const onData = (chunk) => {
        const text = chunk.toString();
        logs.push(text);
        if (text.includes("ZNC2 NIC")) {
          clearTimeout(timer);
          resolve();
        }
      };
      server.stdout.on("data", onData);
      server.stderr.on("data", onData);
      server.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`zeros-nic exited ${String(code)}: ${logs.join("")}`));
      });
    });
    const serverUrl = `ws://127.0.0.1:${String(port)}/nic2`;
    runtime.setNicServiceUrl(serverUrl);
    try {
      /* 1. DHCP + DNS + resolve over real ZNC2 virtual switch. */
      {
        const { guest, peer } = await runScenario(serverUrl, "rust-dhcp-dns", {
          op: 10,
          config: DHCP_CONFIG,
          slots: { 1: 4000, 2: Buffer.byteLength("peer.test"), 3: 2000 },
          text1: "peer.test",
        });
        expectStatus(guest, 20, 0, "rust dhcp init");
        const state = decodeState(guest, 21);
        expect(state.ok === 1 && state.wire === 0 && state.ip === offeredIp && state.prefix === 24
          && state.gateway === peerIp && state.dns === dhcpDnsIp && state.dhcp === 1 && state.stage === 5,
          `rust dhcp state ${JSON.stringify(state)}`);
        expectStatus(guest, 60, 0, "rust resolve status");
        assert.equal(Number(slot(guest, 61)), peerIp, "rust resolve address");
        expect(peer.events.some((event) => event.peer === "dhcp-offer"), "rust DHCP offer via ZNC2");
        expect(peer.events.some((event) => event.peer === "dhcp-ack"), "rust DHCP ack via ZNC2");
        expect(peer.events.some((event) => event.peer === "dns"), "rust DNS via ZNC2");
        console.log("netlib-rust: DHCP + DNS + resolve over real ZNC2 ok");
      }

      /* 2. ping metadata / pattern / TTL / stats over real ZNC2. */
      {
        const pattern = "a1b2c3d4";
        const { guest, peer } = await runScenario(serverUrl, "rust-ping", {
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
        console.log("netlib-rust: ping metadata/pattern/TTL/stats over real ZNC2 ok");
      }

      /* 3. ping timeout on real clock (peer silent ICMP) over real ZNC2. */
      {
        const { guest } = await runScenario(serverUrl, "rust-ping-timeout", {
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
        console.log("netlib-rust: ping timeout on real clock over real ZNC2 ok");
      }

      /* 4. UDP send/recv metadata over real ZNC2. */
      {
        const { guest, peer } = await runScenario(serverUrl, "rust-udp", {
          op: 14,
          slots: { 1: 2000, 2: Buffer.byteLength("peer.test"), 3: 1500 },
          text1: "peer.test",
        });
        expectStatus(guest, 20, 0, "rust udp init");
        expect(Number(slot(guest, 21)) === 0, "rust udp send");
        expect(Number(slot(guest, 22)) === 9, "rust udp recv len");
        expect(Number(slot(guest, 23)) === peerIp && Number(slot(guest, 24)) === 7, "rust udp metadata");
        assert.equal(Buffer.from(readBytes(guest.memory, recvBit(), 9)).toString("ascii"), "udp-rust!", "rust udp payload");
        expect(peer.events.some((event) => event.peer === "udp-echo"), "rust udp echo event");
        console.log("netlib-rust: UDP send/recv over real ZNC2 ok");
      }

      /* 5. TCP echo over real ZNC2. */
      {
        const { guest, peer } = await runScenario(serverUrl, "rust-tcp", {
          op: 13,
          slots: { 1: 2000, 2: Buffer.byteLength("peer.test"), 3: 7000, 4: 2500 },
          text1: "peer.test",
        });
        expectStatus(guest, 20, 0, "rust tcp init");
        expect(Number(slot(guest, 21)) > 0, `rust tcp handle ${slot(guest, 21)}`);
        expect(Number(slot(guest, 22)) === 0, "rust tcp send");
        expect(Number(slot(guest, 23)) === 14, `rust tcp recv len ${slot(guest, 23)}`);
        expect(Number(slot(guest, 24)) === 0, "rust tcp close");
        assert.equal(Buffer.from(readBytes(guest.memory, recvBit(), 14)).toString("ascii"), "hello-rust-tcp", "rust tcp payload");
        expect(peer.events.some((event) => event.peer === "tcp-syn-ack"), "rust tcp syn-ack");
        console.log("netlib-rust: TCP connect/send/recv/close over real ZNC2 ok");
      }

      /* 6. HTTP GET/POST over real ZNC2. */
      {
        const { guest, peer } = await runScenario(serverUrl, "rust-http-get", {
          op: 16,
          slots: { 1: 2000, 2: Buffer.byteLength("http://peer.test:8080/index"), 3: 0, 4: 2500, 5: 0 },
          text1: "http://peer.test:8080/index",
        });
        expectStatus(guest, 20, 0, "rust http get init");
        expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 22)) === 200, `rust http get status ${slot(guest, 21)}`);
        expect(Number(slot(guest, 23)) === 5 && Number(slot(guest, 24)) === 0, "rust http get body");
        assert.equal(Buffer.from(readBytes(guest.memory, outBit(), 5)).toString("ascii"), "hello", "rust http get body");
        const req = peer.requests[0];
        expect(req !== undefined && req.method === "GET" && req.url === "/index", "rust http request line");
        assert.equal(req.headers.host, "peer.test:8080", "rust http Host");
        assert.equal(req.headers.authorization, "Bearer secret-token", "rust http auth");
        assert.equal(req.headers["x-test"], "netlib", "rust http extra header");
      }
      {
        const body = "rust-body";
        const { guest, peer } = await runScenario(serverUrl, "rust-http-post", {
          op: 16,
          slots: { 1: 2000, 2: Buffer.byteLength("http://peer.test:8080/echo"), 3: Buffer.byteLength(body), 4: 2500, 5: 1 },
          text1: "http://peer.test:8080/echo",
          text2: body,
        });
        expectStatus(guest, 20, 0, "rust http post init");
        expect(Number(slot(guest, 21)) === 200, `rust http post status ${slot(guest, 21)}`);
        expect(Number(slot(guest, 23)) === 5, `rust http post body len ${slot(guest, 23)}`);
        assert.equal(Buffer.from(readBytes(guest.memory, outBit(), 5)).toString("ascii"), "len=9", "rust http post response");
        expect(peer.requests[0]?.method === "POST" && peer.requests[0]?.body === body, "rust http post body");
        console.log("netlib-rust: HTTP GET/POST/headers/Bearer over real ZNC2 ok");
      }

      /* 7. HTTPS GET over real ZNC2 (TLS 1.3 endpoint bridged to virtual frames). */
      {
        const { guest, peer } = await runScenario(serverUrl, "rust-https", {
          op: 17,
          slots: { 1: 2000, 2: Buffer.byteLength("https://server.test/index"), 3: 0, 4: 30000, 5: 0 },
          text1: "https://server.test/index",
        });
        expectStatus(guest, 20, 0, "rust https init");
        expect(Number(slot(guest, 21)) === 200 && Number(slot(guest, 22)) === 200, `rust https status ${slot(guest, 21)}`);
        expect(Number(slot(guest, 23)) === 5 && Number(slot(guest, 24)) === 0, "rust https body len");
        assert.equal(Buffer.from(readBytes(guest.memory, outBit(), 5)).toString("ascii"), "hello", "rust https body");
        expect(peer.requests[0]?.tls === true, "rust https TLS request");
        assert.equal(peer.requests[0]?.headers.authorization, "Bearer secret-token", "rust https auth");
        console.log("netlib-rust: HTTPS GET over real ZNC2 ok");
      }
      console.log(`netlib-rust: real Rust ZNC2 virtual switch end-to-end ok in ${Math.round(performance.now() - startedAt)}ms`);
    } finally {
      runtime.closeNicService();
    }
  } finally {
    server.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      server.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

try {
  await main();
} finally {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
