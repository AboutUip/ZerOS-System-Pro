/**
 * netlib HTTP/HTTPS v2 regression (native CPU + virtual Ethernet, no host network):
 * - apiVersion/setOption/setTextOption validation;
 * - generic methods, response header preservation/order/duplicates/accessors;
 * - 1xx skipping, chunked extensions/trailers, close-delimited bodies, HEAD/204/304;
 * - streaming upload Content-Length + chunked, httpWrite/httpFinish;
 * - dynamic >16KiB header queue and large response/read buffers;
 * - concurrent HTTP handles, timeout pending-byte preservation;
 * - HTTP proxy absolute-form and HTTPS CONNECT + Basic proxy auth;
 * - v2 HTTPS over TLS 1.3 (test server is self-signed; probe disables verify).
 */
import assert from "node:assert/strict";
import { guestRandom } from "./fixtures/netlib-random.mjs";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Duplex } from "node:stream";
import tls from "node:tls";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const obrc = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const nicDir = path.join(repo, "Driver/Nic");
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
    sourcefile: "netlib-e2e-entry.ts",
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
const scratch = mkdtempSync(path.join(repo, ".tmp-cx", "netlib-e2e-"));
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
const publicDnsIp = 134744072; // 8.8.8.8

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
function outBit() {
  return homeBit + probeAt + outOff;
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

const probeSource = `import netlib;
import memory;
import obr.proc.proc;

const long ProbeAt = 40000000L;
const long Text1 = ProbeAt + 8192L;
const long Text2 = ProbeAt + 24576L;
const long OutAt = ProbeAt + 65536L;
const long RecvAt = ProbeAt + 262144L;
const long Text3 = ProbeAt + 524288L;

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
deRfun fill(long count): string {
  string out = "";
  string ten = "aaaaaaaaaa";
  long left = count;
  while (left >= 10L) {
    out = out + ten;
    left = left - 10L;
  }
  while (left > 0L) {
    out = out + "a";
    left = left - 1L;
  }
  return out;
}

deRfun main(): int {
  long home = obr::proc::home();
  long op = memory::load64(home + ProbeAt);
  if (op == 40L) {
    long init = netlib::startFile("/etc/network.conf", 2000L);
    put(50L, init);
    if (init != 0L) return 0;
    netlib::setOption(netlib::HttpOptVerifyTls, 0L);
    long urlLen = memory::load64(home + ProbeAt + 1L * 64L);
    string url = textAt(home + Text1, urlLen);
    long methodLen = memory::load64(home + ProbeAt + 2L * 64L);
    string method = textAt(home + Text2, methodLen);
    long bodyLen = memory::load64(home + ProbeAt + 3L * 64L);
    long timeout = memory::load64(home + ProbeAt + 4L * 64L);
    long capacity = memory::load64(home + ProbeAt + 5L * 64L);
    long extra = memory::load64(home + ProbeAt + 6L * 64L);
    long keyMode = memory::load64(home + ProbeAt + 7L * 64L);
    long loopMode = memory::load64(home + ProbeAt + 8L * 64L);
    long proxy = memory::load64(home + ProbeAt + 9L * 64L);
    if (proxy == 1L) {
      put(51L, netlib::setTextOption(netlib::HttpOptProxy, "10.0.0.1:8888"));
      put(52L, netlib::setTextOption(netlib::HttpOptProxyAuth, "user:pass"));
    } else {
      netlib::setTextOption(netlib::HttpOptProxy, "");
      netlib::setTextOption(netlib::HttpOptProxyAuth, "");
    }
    netlib::clearHeaders();
    if (extra == 1L) {
      put(53L, netlib::header("X-Test", "netlib"));
    } else if (extra == 2L) {
      string big = fill(900L);
      long hi = 0L;
      long herr = 0L;
      while (hi < 20L) {
        long hs = netlib::header("X-Big", big);
        if (hs != 0L && herr == 0L) herr = hs;
        hi = hi + 1L;
      }
      put(53L, herr);
    }
    string keyName = "";
    string keyValue = "";
    if (keyMode == 1L) {
      keyName = "Authorization";
      keyValue = "secret-token";
    } else if (keyMode == 2L) {
      keyName = "X-Api-Key";
      keyValue = "k123";
    }
    long bodyPtr = 0L;
    if (bodyLen > 0L) bodyPtr = home + Text3;
    HttpResult result;
    long handle = netlib::httpOpenEx(method, url, keyName, keyValue, bodyPtr, bodyLen, timeout, &result);
    put(10L, handle);
    put(11L, result.status);
    put(12L, result.peerIp);
    put(13L, result.port);
    put(14L, result.bodyLen);
    put(15L, result.truncated);
    if (handle <= 0L) {
      if (proxy == 1L) {
        netlib::setTextOption(netlib::HttpOptProxy, "");
        netlib::setTextOption(netlib::HttpOptProxyAuth, "");
      }
      return 0;
    }
    put(16L, netlib::httpStatus(handle));
    long count = netlib::httpHeaderCount(handle);
    put(17L, count);
    put(18L, netlib::httpHeaderGet(handle, "Set-Cookie", home + RecvAt, 256L));
    put(19L, netlib::httpHeaderGet(handle, "X-Dup", home + RecvAt + 256L * 8L, 256L));
    put(20L, netlib::httpHeaderGet(handle, "X-Missing", home + RecvAt + 512L * 8L, 256L));
    put(21L, netlib::httpHeaderGet(handle, "X-Dup", home + RecvAt + 768L * 8L, 1L));
    put(22L, netlib::httpHeaderName(handle, 0L, home + RecvAt + 1024L * 8L, 64L));
    put(23L, netlib::httpHeaderValue(handle, 0L, home + RecvAt + 1280L * 8L, 256L));
    put(24L, netlib::httpHeaderName(handle, count, home + RecvAt + 1536L * 8L, 64L));
    long total = 0L;
    long last = 0L;
    if (loopMode == 1L) {
      while (total < capacity) {
        long got = netlib::httpRead(handle, home + OutAt + total * 8L, capacity - total, timeout);
        if (got > 0L) {
          total = total + got;
          continue;
        }
        if (got == 0L) {
          last = 0L;
          break;
        }
        last = got;
        break;
      }
    } else {
      long got = netlib::httpRead(handle, home + OutAt, capacity, timeout);
      if (got > 0L) total = got;
      last = got;
    }
    put(25L, total);
    put(26L, last);
    put(27L, netlib::httpClose(handle));
    if (proxy == 1L) {
      netlib::setTextOption(netlib::HttpOptProxy, "");
      netlib::setTextOption(netlib::HttpOptProxyAuth, "");
    }
    return 0;
  }
  if (op == 41L) {
    long init = netlib::startFile("/etc/network.conf", 2000L);
    put(50L, init);
    if (init != 0L) return 0;
    netlib::setOption(netlib::HttpOptVerifyTls, 0L);
    string url = textAt(home + Text1, memory::load64(home + ProbeAt + 1L * 64L));
    string method = textAt(home + Text2, memory::load64(home + ProbeAt + 2L * 64L));
    long contentLength = memory::load64(home + ProbeAt + 3L * 64L);
    long timeout = memory::load64(home + ProbeAt + 4L * 64L);
    long splitSize = memory::load64(home + ProbeAt + 5L * 64L);
    long bodyLen = memory::load64(home + ProbeAt + 6L * 64L);
    long overwriteFlag = memory::load64(home + ProbeAt + 7L * 64L);
    long shortFlag = memory::load64(home + ProbeAt + 8L * 64L);
    long proxy = memory::load64(home + ProbeAt + 9L * 64L);
    if (proxy == 1L) {
      netlib::setTextOption(netlib::HttpOptProxy, "10.0.0.1:8888");
      netlib::setTextOption(netlib::HttpOptProxyAuth, "user:pass");
    } else {
      netlib::setTextOption(netlib::HttpOptProxy, "");
      netlib::setTextOption(netlib::HttpOptProxyAuth, "");
    }
    netlib::clearHeaders();
    netlib::header("X-Upload", "yes");
    HttpResult result;
    long handle = netlib::httpOpenUpload(method, url, "", "", contentLength, timeout, &result);
    put(10L, handle);
    put(11L, result.status);
    put(12L, result.peerIp);
    put(13L, result.port);
    if (handle <= 0L) {
      if (proxy == 1L) {
        netlib::setTextOption(netlib::HttpOptProxy, "");
        netlib::setTextOption(netlib::HttpOptProxyAuth, "");
      }
      return 0;
    }
    put(22L, netlib::httpStatus(handle));
    long limit = bodyLen;
    if (shortFlag == 1L) limit = bodyLen - 1L;
    long offset = 0L;
    long werr = 0L;
    while (offset < limit) {
      long take = limit - offset;
      if (take > splitSize) take = splitSize;
      long w = netlib::httpWrite(handle, home + Text3 + offset * 8L, take, timeout);
      if (w != 0L) {
        werr = w;
        break;
      }
      offset = offset + take;
    }
    put(14L, werr);
    long over = 0L;
    if (overwriteFlag == 1L) {
      over = netlib::httpWrite(handle, home + Text3, 1L, timeout);
    }
    put(21L, over);
    long fin = netlib::httpFinish(handle, timeout);
    put(15L, fin);
    put(16L, result.status);
    put(17L, netlib::httpStatus(handle));
    if (fin > 0L) {
      long total = 0L;
      long rr = 0L;
      while (total < 4096L) {
        long got = netlib::httpRead(handle, home + OutAt + total * 8L, 4096L - total, timeout);
        if (got > 0L) {
          total = total + got;
          continue;
        }
        rr = got;
        break;
      }
      put(18L, total);
      put(19L, rr);
    } else {
      put(18L, 0L);
      put(19L, 0L);
    }
    put(20L, netlib::httpClose(handle));
    if (proxy == 1L) {
      netlib::setTextOption(netlib::HttpOptProxy, "");
      netlib::setTextOption(netlib::HttpOptProxyAuth, "");
    }
    return 0;
  }
  if (op == 42L) {
    long init = netlib::startFile("/etc/network.conf", 2000L);
    put(50L, init);
    put(10L, netlib::apiVersion());
    put(11L, netlib::setOption(netlib::HttpOptVerifyTls, 0L));
    put(12L, netlib::setOption(netlib::HttpOptVerifyTls, 1L));
    put(13L, netlib::setOption(netlib::HttpOptVerifyTls, 2L));
    put(14L, netlib::setOption(99L, 0L));
    put(15L, netlib::setTextOption(netlib::HttpOptProxy, "10.0.0.1:8888"));
    put(16L, netlib::setTextOption(99L, "x"));
    put(17L, netlib::setOption(netlib::HttpOptProxy, 1L));
    put(18L, netlib::setTextOption(netlib::HttpOptCaBundle, "/ca.pem"));
    put(19L, netlib::setTextOption(netlib::HttpOptProxy, ""));
    put(20L, netlib::setTextOption(netlib::HttpOptCaBundle, ""));
    put(21L, netlib::setTextOption(netlib::HttpOptProxyAuth, "user:pass"));
    put(22L, netlib::setTextOption(netlib::HttpOptProxyAuth, ""));
    HttpResult result;
    put(23L, netlib::httpOpenEx("BAD METHOD", "http://10.0.0.1/", "", "", 0L, 0L, 500L, &result));
    put(24L, netlib::httpOpenEx("GET", "ftp://10.0.0.1/", "", "", 0L, 0L, 500L, &result));
    put(25L, netlib::header("X-Bad", "a\r\nb"));
    put(26L, netlib::header("Bad Name", "x"));
    netlib::clearHeaders();
    string val = fill(900L);
    long qi = 0L;
    long firstErr = 0L;
    while (qi < 20L) {
      long hs = netlib::header("X-Big", val);
      if (hs != 0L) firstErr = hs;
      qi = qi + 1L;
    }
    put(27L, firstErr);
    netlib::clearHeaders();
    string huge = fill(4000L);
    firstErr = 0L;
    qi = 0L;
    while (qi < 20L) {
      long hs = netlib::header("X-Huge", huge);
      if (hs != 0L && firstErr == 0L) firstErr = hs;
      qi = qi + 1L;
    }
    put(28L, firstErr);
    netlib::clearHeaders();
    return 0;
  }
  if (op == 46L) {
    long init = netlib::startFile("/etc/network.conf", 2000L);
    put(50L, init);
    if (init != 0L) return 0;
    string url = textAt(home + Text1, memory::load64(home + ProbeAt + 1L * 64L));
    long timeout = memory::load64(home + ProbeAt + 2L * 64L);
    netlib::clearHeaders();
    HttpResult r1;
    HttpResult r2;
    long h1 = netlib::httpOpenEx("GET", url, "", "", 0L, 0L, timeout, &r1);
    long h2 = netlib::httpOpenEx("GET", url, "", "", 0L, 0L, timeout, &r2);
    put(10L, h1);
    put(11L, h2);
    put(12L, r1.status);
    put(13L, r2.status);
    if (h1 <= 0L || h2 <= 0L) {
      if (h1 > 0L) netlib::httpClose(h1);
      if (h2 > 0L) netlib::httpClose(h2);
      return 0;
    }
    long a = netlib::httpRead(h1, home + OutAt, 3L, timeout);
    long b = netlib::httpRead(h2, home + RecvAt, 3L, timeout);
    put(14L, a);
    put(15L, b);
    long total1 = 0L;
    long total2 = 0L;
    long got = 0L;
    while (true) {
      got = netlib::httpRead(h1, home + OutAt + 16L * 64L + total1 * 8L, 4096L, timeout);
      if (got > 0L) {
        total1 = total1 + got;
        continue;
      }
      break;
    }
    put(16L, total1);
    put(17L, got);
    while (true) {
      got = netlib::httpRead(h2, home + RecvAt + 16L * 64L + total2 * 8L, 4096L, timeout);
      if (got > 0L) {
        total2 = total2 + got;
        continue;
      }
      break;
    }
    put(18L, total2);
    put(19L, got);
    put(20L, netlib::httpClose(h1));
    put(21L, netlib::httpClose(h2));
    return 0;
  }
  if (op == 47L) {
    long init = netlib::startFile("/etc/network.conf", 2000L);
    put(50L, init);
    if (init != 0L) return 0;
    string url = textAt(home + Text1, memory::load64(home + ProbeAt + 1L * 64L));
    netlib::clearHeaders();
    HttpResult r;
    long h = netlib::httpOpenEx("GET", url, "", "", 0L, 0L, 2000L, &r);
    put(10L, h);
    put(11L, r.status);
    if (h <= 0L) return 0;
    put(12L, netlib::httpRead(h, home + OutAt, 100L, 2000L));
    put(13L, netlib::httpRead(h, home + OutAt + 100L * 64L, 100L, 50L));
    put(14L, netlib::httpRead(h, home + OutAt + 200L * 64L, 100L, 2000L));
    put(15L, netlib::httpRead(h, home + OutAt + 300L * 64L, 100L, 2000L));
    put(16L, netlib::httpClose(h));
    return 0;
  }
  return 0;
}
`;

function compileProbe() {
  const file = path.join(scratch, "netlib-probe.obr");
  writeFileSync(file, probeSource, "utf8");
  const output = path.join(scratch, "netlib-probe");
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
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) {
    fail(`netlib probe compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return output;
}
/* ---------------- deterministic virtual Ethernet helpers ---------------- */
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
    const text = guest.files.get(guest.openFile) ?? "";
    const bytes = Buffer.from(text, "utf8");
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
    const marker = Number(readI64(memory, homeBit + 256n));
    if (marker === 77) {
      const count = Number(readI64(memory, homeBit + 192n));
      const text = Buffer.from(readBytes(memory, homeBit + 131072n, count)).toString("utf8");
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
      if (text.startsWith("virtual:")) {
        guest.wireKind = 2;
        return 0n;
      }
      return 7n;
    }
    const word = BigInt.asUintN(64, readI64(memory, homeBit + 128n));
    const mode = Number((word / 256n) % 256n);
    if (mode === 0) guest.wireKind = 0;
    else if (mode === 1) guest.wireKind = 1;
    else if (mode === 2) guest.wireKind = 2;
    else return 7n;
    net.events.push({ at: net.now, peer: "config-word", mode });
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

let probeImage = null;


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
  const guest = makeGuest(name, probeImage);
  const net = makeNet(options.rttMs ?? 0);
  if (options.peer !== undefined) Object.assign(net.peer, options.peer);
  net.responder = options.responder ?? null;
  guest.files.set("/etc/network.conf", options.config ?? "wire=virtual\nmac=02:00:00:00:00:01\nip=10.0.0.2\nprefix=24\ngateway=10.0.0.1\n");
  if (options.text1 !== undefined) writeBytes(guest.memory, textBit(1), Buffer.from(options.text1, "utf8"));
  if (options.text2 !== undefined) writeBytes(guest.memory, textBit(2), Buffer.from(options.text2, "utf8"));
  if (options.text3 !== undefined) writeBytes(guest.memory, homeBit + probeAt + 524288n, Buffer.from(options.text3, "utf8"));
  writeI64(guest.memory, probeSlot(0), BigInt(options.op));
  for (const [key, value] of Object.entries(options.slots ?? {})) {
    writeI64(guest.memory, probeSlot(Number(key)), BigInt(value));
  }
  if ((options.op === 40 || options.op === 41) && options.text1 !== undefined) writeI64(guest.memory, probeSlot(1), BigInt(Buffer.byteLength(options.text1, "utf8")));
  if ((options.op === 40 || options.op === 41) && options.text2 !== undefined) writeI64(guest.memory, probeSlot(2), BigInt(Buffer.byteLength(options.text2, "utf8")));
  if (options.tcp !== false) net.tcpPeer = new PeerTcp(net, guest);
  return { guest, net, run: () => runNet(net, guest) };
}
function slot(guest, index) { return readI64(guest.memory, probeSlot(index)); }
function expectSlot(guest, index, expected, label) {
  assert.equal(Number(slot(guest, index)), expected, `${label}: slot ${index} = ${slot(guest, index)}`);
}
function outText(guest, offset, length) {
  return Buffer.from(readBytes(guest.memory, outBit() + BigInt(offset * 8), length)).toString("utf8");
}
function recvText(guest, offset, length) {
  return Buffer.from(readBytes(guest.memory, recvBit() + BigInt(offset * 8), length)).toString("utf8");
}

async function main() {
  probeImage = compileProbe();

  /* 1. options, api version, validation, >16KiB header queue */
  {
    const { guest, net, run } = runScenario("v2-options", { op: 42 });
    await run();
    expectSlot(guest, 50, 0, "options init");
    expectSlot(guest, 10, 2, "apiVersion");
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
  rmSync(scratch, { recursive: true, force: true });
}
