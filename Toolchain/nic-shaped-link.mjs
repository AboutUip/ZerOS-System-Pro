/**
 * Real wall-clock controlled-link harness for the product OBR network stack.
 *
 * Compiles the real product guest stack (Driver/Nic/tcp.obr + net.obr +
 * niclib.obr) into two legacy ZPB1/ZNB1 guest images and drives them against
 * a real zeros-nic.exe server running its virtual switch with the server's
 * built-in shaping options:
 *
 *   --delay-ms 10 --rate-mbit 100 --loss-percent 0
 *
 * Delivery is scheduled by the Rust VirtualSwitch (real 10 ms one-way
 * propagation + strict 100 Mbit/s serialization + 0% loss), not by JavaScript
 * sleeps or synthetic time.  The JS side only services the guest NIC syscalls
 * (svc 41/42/43/45/30) over the server's real ZNC2/legacy WebSocket wire and
 * records wall-clock timestamps at TX submit / RX completion.
 *
 * No fixed browser/NIC ports are used; the server binds a free port >= 18770.
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepo = path.resolve(here, "..");
let NodeWebSocket = globalThis.WebSocket;
try {
  const wsRequire = createRequire(path.resolve(defaultRepo, "Toolchain", "package.json"));
  const wsModule = wsRequire("ws");
  NodeWebSocket = wsModule.WebSocket ?? wsModule;
} catch { /* keep platform WebSocket */ }

export const SHAPED_LINK_DEFAULTS = Object.freeze({
  /* Default smoke size; pass --bytes=16777216 for the full controlled-link
     workload.  Client and server guests run in separate Node processes so
     their interpreted guest CPUs execute in parallel, matching two real
     endpoints on the shaped 100 Mbit/s / 20 ms RTT link. */
  payloadBytes: 4096,
  fullWorkloadBytes: 16 * 1024 * 1024,
  wirePayloadBytes: 16 * 1024 * 1024,
  wireFrameBytes: 65536,
  rttMs: 20,
  linkMbit: 100,
  lossPercent: 0,
  windowBytes: 524288,
  dataChunkBytes: 1024 * 1024,
  minEffectiveMbit: 70,
  portMin: 18770,
  portSpan: 2000,
});

const MIB = 1024 * 1024;
const HOME_BIT = 16777216n;
const ENTRY_BIT = 96n;
const BUFFER_BYTES = 24_000_000;
const PAYLOAD_AT = 37748736n; // home + 4.5 MiB bytes, clear of TCP rings/maps
const STATS_AT = 33554432n; // home + 4 MiB bytes
const RESULT_AT = 65536n;
const DELIVERY_AT = 262144n;
const CLIENT_MAC = 2199023255553n;
const PEER_MAC = 35184372088833n;
const CLIENT_IP = 167772162; // 10.0.0.2
const PEER_IP = 167772161; // 10.0.0.1
const WORD_MASK = (1n << 64n) - 1n;
const SIGN_BIT = 1n << 63n;

function fail(message) {
  throw new Error(message);
}

function cleanText(value) {
  return String(value ?? "").replace(/\u0000/g, "");
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signed(value) {
  const bits = BigInt(value) & WORD_MASK;
  return bits >= SIGN_BIT ? bits - (WORD_MASK + 1n) : bits;
}

function readI64(memory, bit) {
  const at = Number(bit / 8n);
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value |= BigInt(memory[at + index] ?? 0) << BigInt(index * 8);
  }
  return signed(value);
}

function readBytes(memory, bit, length) {
  const at = Number(bit / 8n);
  return Uint8Array.from(memory.subarray(at, at + Number(length)));
}

function writeBytes(memory, bit, bytes) {
  const at = Number(bit / 8n);
  if (at < 0 || at + bytes.length > memory.length) fail(`guest write out of range ${bit.toString()}`);
  memory.set(bytes, at);
}

function writeI64(memory, bit, value) {
  const at = Number(bit / 8n);
  let bits = BigInt(value) & WORD_MASK;
  for (let index = 0; index < 8; index += 1) {
    memory[at + index] = Number(bits & 255n);
    bits >>= 8n;
  }
}

function resultWord(side, index) {
  return readI64(side.memory, HOME_BIT + RESULT_AT + BigInt(index) * 64n);
}

function statWord(side, index) {
  return readI64(side.memory, HOME_BIT + STATS_AT + BigInt(index) * 64n);
}

function makePort(memory, sum16Octets) {
  const limitBit = BigInt(memory.length) * 8n;
  const memoryView = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
  const loadWideHit = { hit: true, ok: true, value: 0n };
  const storeWideHit = { hit: true, ok: true };
  const loadWideFail = { hit: true, ok: false, value: 0n };
  const storeWideFail = { hit: true, ok: false };
  return {
    limitBit,
    codeBuffer: memory,
    codeBaseBit: 0,
    codeGeneration: 1,
    codeExecutable: true,
    loadWide(bit, count) {
      if ((bit & 7n) !== 0n) return null;
      const at = Number(bit >> 3n);
      if (!Number.isSafeInteger(at) || at < 0 || at + count > memory.length) return loadWideFail;
      if (count === 8) loadWideHit.value = memoryView.getBigUint64(at, true);
      else if (count === 4) loadWideHit.value = BigInt(memoryView.getUint32(at, true));
      else if (count === 2) loadWideHit.value = BigInt(memoryView.getUint16(at, true));
      else if (count === 1) loadWideHit.value = BigInt(memory[at]);
      else return null;
      return loadWideHit;
    },
    storeWide(bit, count, value) {
      if ((bit & 7n) !== 0n) return null;
      const at = Number(bit >> 3n);
      if (!Number.isSafeInteger(at) || at < 0 || at + count > memory.length) return storeWideFail;
      if (count === 8) memoryView.setBigUint64(at, value, true);
      else if (count === 4) memoryView.setUint32(at, Number(BigInt.asUintN(32, value)), true);
      else if (count === 2) memoryView.setUint16(at, Number(BigInt.asUintN(16, value)), true);
      else if (count === 1) memory[at] = Number(BigInt.asUintN(8, value));
      else return null;
      return storeWideHit;
    },
    checksum16Octets(startBit, count, seed) {
      const from = startBit >> 3;
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(count)
        || from < 0 || count < 0 || from + count > memory.length) {
        return null;
      }
      return sum16Octets(memory.subarray(from, from + count), seed);
    },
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
    moveOctets(fromBit, toBit, count) {
      const from = fromBit >> 3;
      const to = toBit >> 3;
      if (from < 0 || to < 0 || from + count > memory.length || to + count > memory.length) return false;
      memory.copyWithin(to, from, from + count);
      return true;
    },
    repeatOctets(toBit, octet, count) {
      const to = toBit >> 3;
      if (to < 0 || to + count > memory.length) return false;
      memory.fill(octet & 255, to, to + count);
      return true;
    },
  };
}

function tcpFrameInfo(frame) {
  if (!(frame instanceof Uint8Array) || frame.length < 54) return null;
  if (frame[12] !== 0x08 || frame[13] !== 0x00 || frame[23] !== 6) return null;
  const ipHeader = ((frame[14] ?? 0) & 0x0f) * 4;
  if (ipHeader < 20) return null;
  const total = (frame[16] << 8) | frame[17];
  const tcpAt = 14 + ipHeader;
  const header = ((frame[tcpAt + 12] ?? 0) >> 4) * 4;
  if (header < 20 || total < ipHeader + header || frame.length < 14 + total) return null;
  const payloadLength = total - ipHeader - header;
  return {
    flags: frame[tcpAt + 13] ?? 0,
    seq: (((frame[tcpAt + 4] ?? 0) << 24) | ((frame[tcpAt + 5] ?? 0) << 16) | ((frame[tcpAt + 6] ?? 0) << 8) | (frame[tcpAt + 7] ?? 0)) >>> 0,
    ack: (((frame[tcpAt + 8] ?? 0) << 24) | ((frame[tcpAt + 9] ?? 0) << 16) | ((frame[tcpAt + 10] ?? 0) << 8) | (frame[tcpAt + 11] ?? 0)) >>> 0,
    window: (((frame[tcpAt + 14] ?? 0) << 8) | (frame[tcpAt + 15] ?? 0)) >>> 0,
    payloadLength,
    payloadOffset: tcpAt + header,
  };
}

function makeUniquePayloadTracker() {
  const intervals = [];
  let base = null;
  let total = 0;
  function normalize() {
    intervals.sort((left, right) => left[0] - right[0]);
    const merged = [];
    for (const [start, end] of intervals) {
      const last = merged[merged.length - 1];
      if (last !== undefined && start <= last[1]) {
        if (end > last[1]) last[1] = end;
      } else {
        merged.push([start, end]);
      }
    }
    intervals.length = 0;
    for (const item of merged) intervals.push(item);
    total = 0;
    for (const [start, end] of intervals) total += end - start;
  }
  return {
    add(seq, length) {
      if (length <= 0) return 0;
      const unsigned = seq >>> 0;
      if (base === null) base = unsigned;
      const start = ((unsigned - base) >>> 0);
      if (start > 0x7fffffff) return 0;
      const before = total;
      intervals.push([start, start + length]);
      normalize();
      return total - before;
    },
    total() {
      return total;
    },
  };
}

function expectedPayloadSha256(payloadBytes) {
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(65536);
  let at = 0;
  while (at < payloadBytes) {
    const take = Math.min(chunk.length, payloadBytes - at);
    for (let index = 0; index < take; index += 1) {
      const position = (at + index) % MIB;
      chunk[index] = (position * 3 + 7) & 255;
    }
    hash.update(chunk.subarray(0, take));
    at += take;
  }
  return hash.digest("hex");
}

function sourceClient(windowBytes, payloadBytes) {
  return `import net;
import tcp;
import memory;
const long Home = 16777216L;
const long PayloadAt = ${PAYLOAD_AT}L;
const long StatsAt = ${STATS_AT}L;
const long Chunk = 1048576L;
const long Total = ${payloadBytes}L;
deRfun put(long index, long value): void { memory::store64(value, Home + 65536L + index * 64L); }
deRfun main(): int {
  long home = Home;
  if (tcp::setOptions(home, ${windowBytes}L, 63000L) != 0L) { put(0L, -100L); return 1; }
  if (tcp::setTiming(home, 1000L, 200L, 60000L, 0L, 8L) != 0L) { put(0L, -101L); return 1; }
  NetConfig cfg;
  cfg.ok = 1L;
  cfg.mac = 2199023255553L;
  cfg.ip = 167772162L;
  cfg.prefix = 24L;
  cfg.gateway = 167772161L;
  cfg.wire = net::WireVirtual;
  cfg.host = 0L;
  cfg.port = 0L;
  cfg.wireText = "virtual:lab";
  if (net::ready(home, cfg) != net::StatusOk) { put(0L, -103L); return 2; }
  long conn = tcp::connect(home, cfg, 167772161L, 7000L, 5000L);
  put(1L, conn);
  if (conn < 0L) { return 3; }
  long sent = 0L;
  long left = Total;
  while (left > 0L) {
    long chunk = Chunk;
    if (chunk > left) { chunk = left; }
    long rc = tcp::sendTimeout(home, conn, home + PayloadAt, chunk, 30000L);
    if (rc != 0L) { put(4L, rc); put(2L, sent); return 5; }
    sent = sent + chunk;
    left = left - chunk;
  }
  put(2L, sent);
  if (tcp::stats(home, conn, home + StatsAt) != 0L) { return 4; }
  return sent == Total ? 0 : 6;
}
`;
}

function sourceServer(windowBytes, payloadBytes) {
  return `import net;
import tcp;
import memory;
const long Home = 16777216L;
const long StatsAt = ${STATS_AT}L;
const long DeliveryAt = ${DELIVERY_AT}L;
const long Expect = ${payloadBytes}L;
deRfun put(long index, long value): void { memory::store64(value, Home + 65536L + index * 64L); }
deRfun octet(long address): long { return memory::loadOctet(address) & 255L; }
deRfun main(): int {
  long home = Home;
  if (tcp::setOptions(home, ${windowBytes}L, 63000L) != 0L) { put(0L, -100L); return 1; }
  if (tcp::setTiming(home, 1000L, 200L, 60000L, 0L, 8L) != 0L) { put(0L, -101L); return 1; }
  NetConfig cfg;
  cfg.ok = 1L;
  cfg.mac = 35184372088833L;
  cfg.ip = 167772161L;
  cfg.prefix = 24L;
  cfg.gateway = 167772162L;
  cfg.wire = net::WireVirtual;
  cfg.host = 0L;
  cfg.port = 0L;
  cfg.wireText = "virtual:lab";
  if (net::ready(home, cfg) != net::StatusOk) { put(0L, -103L); return 2; }
  /* The passive product stack answers the peer's ARP request before waiting
     for SYN; tcp::accept itself does not reply to ARP. */
  long answered = 0L;
  while (answered == 0L) {
    if (net::answer(home, cfg, 0L, 0L, 0L) == 1L) {
      answered = 1L;
    }
  }
  long conn = tcp::accept(home, cfg, 7000L, 5000L);
  put(1L, conn);
  if (conn < 0L) { return 3; }
  long got = 0L;
  long ok = 1L;
  while (got < Expect) {
    long n = tcp::recv(home, conn, 30000L);
    if (n <= 0L) { put(4L, n); break; }
    long check = 0L;
    while (check < 3L && check < n) {
      long pos = 0L;
      if (check == 1L) { pos = n / 2L; }
      if (check == 2L) { pos = n - 1L; }
      long idx = (got + pos) % 1048576L;
      long want = (idx * 3L + 7L) % 256L;
      if (octet(home + DeliveryAt + pos * 8L) != want) { ok = 0L; }
      check = check + 1L;
    }
    got = got + n;
  }
  put(2L, got);
  put(3L, ok);
  if (tcp::stats(home, conn, home + StatsAt) != 0L) { return 5; }
  return (got == Expect && ok == 1L) ? 0 : 6;
}
`;
}

function preparePayload(memory, length) {
  const at = Number((HOME_BIT + PAYLOAD_AT) / 8n);
  for (let index = 0; index < length; index += 1) {
    memory[at + index] = (index * 3 + 7) & 255;
  }
}

function compileGuest(root, scratch, name, source) {
  const compilerDir = path.join(root, "Compiler", "ObrCompiler");
  const obrc = path.join(compilerDir, process.platform === "win32" ? "obrc.exe" : "obrc");
  if (!fs.existsSync(obrc)) throw new Error(`obrc not found: ${obrc}`);
  const sourcePath = path.join(scratch, `${name}.obr`);
  const output = path.join(scratch, name);
  fs.writeFileSync(sourcePath, source, "utf8");
  const includes = [
    path.join(root, "Driver", "Nic"),
    path.join(root, "ZerOS-PRO", "Hardware", "Memory"),
    path.join(root, "ZerOS-PRO", "Hardware", "Motherboard"),
    path.join(compilerDir, "lib"),
  ];
  const args = [
    sourcePath,
    path.join(root, "Driver", "Nic", "tcp.obr"),
    path.join(root, "Driver", "Nic", "net.obr"),
    path.join(root, "Driver", "Nic", "niclib.obr"),
    path.join(compilerDir, "lib", "obr", "proc", "proc.obr"),
    "--legacy",
    ...includes.flatMap((dir) => ["-I", dir]),
    "-o",
    output,
  ];
  const result = spawnSync(obrc, args, { cwd: root, encoding: "utf8", timeout: 120000, windowsHide: true });
  if (result.status !== 0 || !fs.existsSync(output)) {
    throw new Error(`${name} compile failed: ${cleanText(result.stdout ?? "")}${cleanText(result.stderr ?? "")}`);
  }
  const bytes = fs.readFileSync(output);
  const magic = bytes.length >= 4 ? bytes.subarray(0, 4).toString("latin1") : "";
  if (magic !== "ZPB1" && magic !== "ZNB1") {
    throw new Error(`${name} did not compile to a ZPB1/ZNB1 legacy guest image (got ${JSON.stringify(magic)})`);
  }
  return bytes;
}

async function loadNative(root, toolchainRoot) {
  const require = createRequire(path.join(toolchainRoot, "Toolchain", "package.json"));
  const { build } = require("esbuild");
  const { outputFiles } = await build({
    stdin: {
      contents: `export { ZerOS as NativeRoot } from "./ZerOS-PRO/Hardware/Cpu/Native/NativeRun.ts";
        export { ZerOS as StateRoot } from "./ZEROS-PRO/Hardware/Cpu/Structure/NativeState.ts";
        export { ZerOS as ChecksumRoot } from "./ZEROS-PRO/Hardware/Memory/Checksum.ts";`,
      resolveDir: root,
      sourcefile: "nic-shaped-link-entry.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  const mod = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  return {
    stepNative: mod.NativeRoot.Hardware.Cpu.stepNative,
    runNativeFast: mod.NativeRoot.Hardware.Cpu.runNativeFast,
    nativeFaultDetail: mod.NativeRoot.Hardware.Cpu.nativeFaultDetail,
    freshNativeState: mod.StateRoot.Hardware.Cpu.freshNativeState,
    sum16Octets: mod.ChecksumRoot.Hardware.Memory.sum16Octets,
  };
}

function makeGuest(name, bytes, native, bufferBytes = BUFFER_BYTES) {
  if (bytes.length > bufferBytes) throw new Error(`${name} image too large`);
  const memory = new Uint8Array(bufferBytes);
  memory.set(bytes, 0);
  return {
    name,
    memory,
    state: native.freshNativeState(ENTRY_BIT),
    port: makePort(memory, native.sum16Octets),
    socket: null,
    halted: false,
    rax: 0n,
    clockStart: null,
    framesSent: 0,
    framesReceived: 0,
  };
}

function openSocket(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = new NodeWebSocket(url);
    socket.binaryType = "arraybuffer";
    const timer = setTimeout(() => {
      try { socket.close(); } catch { /* ignore */ }
      reject(new Error(`timed out opening ${url}`));
    }, timeoutMs);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`failed to open ${url}`));
    });
  });
}

function rpc(socket, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener("message", onMessage);
      reject(new Error("NIC websocket reply timeout"));
    }, timeoutMs);
    const onMessage = (event) => {
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      const data = event.data;
      if (data instanceof ArrayBuffer) resolve(new Uint8Array(data));
      else if (ArrayBuffer.isView(data)) resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      else reject(new Error("NIC reply is not binary"));
    };
    socket.addEventListener("message", onMessage);
    socket.send(payload);
  });
}

async function nicCall(socket, opcode, payload = new Uint8Array(0), timeoutMs = 5000) {
  const message = new Uint8Array(1 + payload.length);
  message[0] = opcode;
  message.set(payload, 1);
  const reply = await rpc(socket, message, timeoutMs);
  if (reply.length < 1) throw new Error("NIC returned empty reply");
  return reply;
}

function findFreePort(start, span) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryNext = () => {
      if (attempt >= span) {
        reject(new Error(`no free 127.0.0.1 port in ${start}..${start + span - 1}`));
        return;
      }
      const port = start + attempt;
      attempt += 1;
      const probe = net.createServer();
      probe.once("error", () => tryNext());
      probe.listen(port, "127.0.0.1", () => {
        probe.close(() => resolve(port));
      });
    };
    tryNext();
  });
}

async function startShapedServer(nicBin, port, options, logs) {
  const args = [
    "--addr", `127.0.0.1:${String(port)}`,
    "--wire", "virtual",
    "--delay-ms", String(options.oneWayMs),
    "--rate-mbit", String(options.linkMbit),
    "--loss-percent", String(options.lossPercent),
  ];
  const child = spawn(nicBin, args, { cwd: options.root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const startedAt = performance.now();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`shaped zeros-nic did not start: ${logs.join("")}`)), 8000);
    const onData = (chunk) => {
      const text = chunk.toString();
      logs.push(text);
      if (text.includes("ZNC2 NIC")) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`shaped zeros-nic exited ${String(code)}: ${logs.join("")}`));
    });
  });
  child.once("exit", (code) => {
    if (code !== 0 && code !== null) logs.push(`zeros-nic exited ${String(code)}\n`);
  });
  return { child, startedAt, args };
}

async function stopChild(child) {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill(); } catch { /* ignore */ }
  });
}

function makeClock(side) {
  if (side.clockStart === null) side.clockStart = performance.now();
  return Math.round(performance.now() - side.clockStart);
}

async function handleSvc(side, service, options, metrics) {
  if (service === 43n && options.debug === true && metrics.events.length < 300) {
    metrics.events.push({ t: Math.round(sideNowMs() - metrics.t0), side: side.name, event: "svc43", wait: Number(readI64(side.memory, HOME_BIT + 384n)) });
  }
  const memory = side.memory;
  if (service === 5n) return 2n;
  if (service === 30n) {
    writeI64(memory, HOME_BIT + 128n, BigInt(makeClock(side)));
    return 0n;
  }
  if (service === 65n) return HOME_BIT;
  if (service === 41n) {
    const reply = await nicCall(side.socket, 0);
    const status = reply[0] ?? 2;
    const frameMax = (reply[1] ?? 0) | ((reply[2] ?? 0) << 8) | ((reply[3] ?? 0) << 16) | ((reply[4] ?? 0) << 24);
    const queue = (reply[5] ?? 0) | ((reply[6] ?? 0) << 8);
    const kind = reply[7] ?? 0;
    writeI64(memory, HOME_BIT + 192n, BigInt(frameMax >>> 0));
    writeI64(memory, HOME_BIT + 256n, BigInt(queue));
    writeI64(memory, HOME_BIT + 320n, BigInt(kind));
    return BigInt(status);
  }
  if (service === 45n) {
    const marker = readI64(memory, HOME_BIT + 256n);
    let text = "";
    if (marker === 77n) {
      const count = Number(readI64(memory, HOME_BIT + 192n));
      text = Buffer.from(readBytes(memory, HOME_BIT + 131072n, count)).toString("utf8");
      writeI64(memory, HOME_BIT + 256n, 0n);
    } else {
      return 7n;
    }
    const reply = await nicCall(side.socket, 3, Buffer.from(text));
    return BigInt(reply[0] ?? 7);
  }
  if (service === 42n) {
    const length = readI64(memory, HOME_BIT + 128n);
    const address = readI64(memory, HOME_BIT + 192n);
    if (length < 1n || length > 262144n || address < 0n) return -7n;
    const frame = readBytes(memory, address, length);
    const reply = await nicCall(side.socket, 1, frame);
    const status = reply[0] ?? 5;
    if (status !== 0) return -BigInt(status);
    side.framesSent += 1;
    const info = tcpFrameInfo(frame);
    if (side.name === "client" && info !== null && info.payloadLength > 0 && (info.flags & 0x02) === 0 && (info.flags & 0x04) === 0) {
      const now = sideNowMs();
      if (metrics.firstDataTxAt === null) metrics.firstDataTxAt = now;
      metrics.sentTracker.add(info.seq, info.payloadLength);
      metrics.uniqueBytesSent = metrics.sentTracker.total();
      metrics.dataBytesSent += info.payloadLength;
      metrics.dataSegmentsSent += 1;
      if (metrics.events.length < 300) metrics.events.push({ t: Math.round(now - metrics.t0), side: "client", event: "tx", seq: info.seq, len: info.payloadLength });
    }
    return 0n;
  }
  if (service === 43n) {
    const capacity = readI64(memory, HOME_BIT + 128n);
    const address = readI64(memory, HOME_BIT + 192n);
    const waitMs = Number(readI64(memory, HOME_BIT + 384n));
    if (capacity < 0n || capacity > 262144n || address < 0n) return -7n;
    const wait = Number.isFinite(waitMs) && waitMs > 0 ? Math.min(waitMs, 60000) : 0;
    const deadline = performance.now() + wait;
    for (;;) {
      const reply = await nicCall(side.socket, 2);
      const status = reply[0] ?? 5;
      if (status === 0) {
        const frame = reply.subarray(1);
        if (frame.length > Number(capacity)) return -4n;
        writeBytes(memory, address, frame);
        side.framesReceived += 1;
        const info = tcpFrameInfo(frame);
        if (side.name === "server" && info !== null && info.payloadLength > 0 && (info.flags & 0x02) === 0 && (info.flags & 0x04) === 0) {
          const now = sideNowMs();
          metrics.lastDataRxAt = now;
          metrics.receivedTracker.add(info.seq, info.payloadLength);
          metrics.uniqueBytesReceived = metrics.receivedTracker.total();
          if (metrics.receivedPayload !== null) {
            if (metrics.receiveBaseSeq === null) metrics.receiveBaseSeq = info.seq >>> 0;
            const offset = ((info.seq >>> 0) - metrics.receiveBaseSeq) >>> 0;
            const payload = frame.subarray(info.payloadOffset, info.payloadOffset + info.payloadLength);
            if (offset + payload.length <= metrics.receivedPayload.length) {
              metrics.receivedPayload.set(payload, offset);
            }
          }
          metrics.dataBytesReceived += info.payloadLength;
          metrics.dataSegmentsReceived += 1;
          if (metrics.events.length < 300) metrics.events.push({ t: Math.round(now - metrics.t0), side: "server", event: "rx", seq: info.seq, len: info.payloadLength });
        }
        return BigInt(frame.length);
      }
      if (status !== 1) return -BigInt(status);
      if (wait === 0) return -1n;
      const left = deadline - performance.now();
      if (left <= 0) return -1n;
      /* Yield to the I/O loop without a 1 ms timer: Windows timer coalescing
         turns setTimeout(1) into ~15.6 ms, which would otherwise dominate the
         controlled-link data-phase measurement. */
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  throw new Error(`${side.name} unimplemented service ${service}`);
}

async function handleEscape(side, escape, options, metrics) {
  const regs = escape.regs;
  if (escape.opcode === 1) {
    side.state.reg[regs[0]] = 0n;
    return;
  }
  if (escape.opcode === 11) {
    const seat = signed(side.state.reg[regs[1]] ?? 0n);
    const field = signed(side.state.reg[regs[2]] ?? 0n);
    side.state.reg[regs[0]] = seat === 1n && field === 8n ? HOME_BIT : 0n;
    return;
  }
  if (escape.opcode === 27) {
    const ms = Number(signed(side.state.reg[regs[0]] ?? 0n));
    const wait = Math.max(0, Math.min(1000, Number.isFinite(ms) ? ms : 0));
    if (wait > 0) await sleep(wait);
    return;
  }
  if (escape.opcode === 5) {
    const service = signed(side.state.reg[regs[1]] ?? 0n);
    side.state.reg[regs[0]] = await handleSvc(side, service, options, metrics);
    return;
  }
  fail(`${side.name} unimplemented escape opcode ${escape.opcode}`);
}

async function runGuest(side, native, options, metrics, deadline) {
  const limit = 2_000_000;
  while (!side.halted) {
    if (performance.now() > deadline) fail(`${side.name} wall-clock deadline exceeded`);
    const sliceStart = performance.now();
    let steps = 0;
    while (steps < limit) {
      let outcome;
      try {
        const fast = native.runNativeFast(side.state, side.port, limit - steps);
        if (fast.steps > 0) {
          steps += fast.steps;
          if (fast.kind === "cont") continue;
          if (fast.kind === "halt") {
            side.halted = true;
            side.rax = signed(side.state.reg[0] ?? 0n);
            metrics.stepCounts[side.name] = (metrics.stepCounts[side.name] ?? 0) + steps;
            return;
          }
        }
        steps += 1;
        outcome = native.stepNative(side.state, side.port);
      } catch (error) {
        fail(`${side.name} fault rip=${side.state.rip.toString()} ${native.nativeFaultDetail()} ${error instanceof Error ? error.message : ""}`);
      }
      if (outcome === "cont") continue;
      if (outcome === "halt") {
        side.halted = true;
        side.rax = signed(side.state.reg[0] ?? 0n);
        metrics.stepCounts[side.name] = (metrics.stepCounts[side.name] ?? 0) + steps;
        return;
      }
      if (outcome === "fault" || outcome === "syscall" || typeof outcome === "string") {
        fail(`${side.name} stopped ${String(outcome)} rip=${side.state.rip.toString()} ${native.nativeFaultDetail()}`);
      }
      if (outcome.kind !== "escape") fail(`${side.name} unknown stop`);
      await handleEscape(side, outcome, options, metrics);
      side.state.rip = outcome.next;
      break;
    }
    metrics.stepCounts[side.name] = (metrics.stepCounts[side.name] ?? 0) + steps;
    const sliceMs = performance.now() - sliceStart;
    if (options.debug === true && metrics.events.length < 300 && (sliceMs > 20 || steps >= limit)) {
      metrics.events.push({ t: Math.round(sideNowMs() - metrics.t0), side: side.name, event: "slice", ms: Math.round(sliceMs), steps, rip: side.state.rip.toString() });
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export async function runShapedWireThroughput(options = {}) {
  const root = path.resolve(options.root ?? defaultRepo);
  const payloadBytes = options.payloadBytes ?? SHAPED_LINK_DEFAULTS.wirePayloadBytes;
  const frameBytes = options.frameBytes ?? SHAPED_LINK_DEFAULTS.wireFrameBytes;
  const rttMs = options.rttMs ?? SHAPED_LINK_DEFAULTS.rttMs;
  const linkMbit = options.linkMbit ?? SHAPED_LINK_DEFAULTS.linkMbit;
  const lossPercent = options.lossPercent ?? SHAPED_LINK_DEFAULTS.lossPercent;
  if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 14) throw new Error("wire payloadBytes must be >= 14");
  if (!Number.isSafeInteger(frameBytes) || frameBytes < 14 || frameBytes > 262144 || payloadBytes % frameBytes !== 0) {
    throw new Error("frameBytes must divide payloadBytes and be 14..262144");
  }
  const nicBin = path.resolve(options.nicBin ?? path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", process.platform === "win32" ? "x86_64-pc-windows-gnu/release/zeros-nic.exe" : "release/zeros-nic"));
  if (!fs.existsSync(nicBin)) throw new Error(`zeros-nic binary missing: ${nicBin}`);
  const port = options.port ?? await findFreePort(SHAPED_LINK_DEFAULTS.portMin, SHAPED_LINK_DEFAULTS.portSpan);
  const logs = [];
  const sockets = [];
  let child = null;
  const frameCount = payloadBytes / frameBytes;
  const makeFrame = (index) => {
    const frame = new Uint8Array(frameBytes);
    frame[0] = 0x02; frame[1] = 0x00; frame[2] = 0x00; frame[3] = 0x00; frame[4] = 0x00; frame[5] = 0x02;
    frame[6] = 0x02; frame[7] = 0x00; frame[8] = 0x00; frame[9] = 0x00; frame[10] = 0x00; frame[11] = 0x01;
    frame[12] = 0x08; frame[13] = 0x00;
    for (let at = 14; at < frame.length; at += 1) {
      frame[at] = (index * 31 + at * 17 + (index >>> 8)) & 255;
    }
    frame[14] = index & 255;
    frame[15] = (index >>> 8) & 255;
    return frame;
  };
  try {
    const server = await startShapedServer(nicBin, port, { root, oneWayMs: rttMs / 2, linkMbit, lossPercent }, logs);
    child = server.child;
    const a = await openSocket(`ws://127.0.0.1:${String(port)}/nic`);
    sockets.push(a);
    const b = await openSocket(`ws://127.0.0.1:${String(port)}/nic`);
    sockets.push(b);
    for (const socket of [a, b]) {
      const configured = await nicCall(socket, 3, Buffer.from("virtual:lab"));
      if ((configured[0] ?? 7) !== 0) throw new Error(`virtual switch configure failed: ${configured[0]}`);
    }
    /* Single small frame one-way delay probe on the real shaped switch. */
    const probeFrame = new Uint8Array(60);
    probeFrame.set(makeFrame(0).subarray(0, 60));
    const probeStart = performance.now();
    const probeSent = await nicCall(a, 1, probeFrame);
    if ((probeSent[0] ?? 5) !== 0) throw new Error("probe frame send failed");
    let probeElapsedMs = null;
    const probeDeadline = performance.now() + 2000;
    for (;;) {
      const reply = await nicCall(b, 2);
      const status = reply[0] ?? 5;
      if (status === 0) {
        probeElapsedMs = performance.now() - probeStart;
        if (reply.length - 1 !== probeFrame.length) throw new Error("probe frame length mismatch");
        break;
      }
      if (status !== 1) throw new Error(`probe recv status ${status}`);
      if (performance.now() > probeDeadline) throw new Error("probe frame did not arrive");
      await sleep(1);
    }
    /* Drain any leftover multicast/other copies on A? A is source; none. */
    const expected = crypto.createHash("sha256");
    const frames = [];
    for (let index = 0; index < frameCount; index += 1) {
      const frame = makeFrame(index);
      expected.update(frame);
      frames.push(frame);
    }
    const received = crypto.createHash("sha256");
    let receivedFrames = 0;
    let receivedBytes = 0;
    let firstTxAt = null;
    let lastRxAt = null;
    let receiveError = null;
    const receiver = (async () => {
      const deadline = performance.now() + (options.timeoutMs ?? 30000);
      while (receivedFrames < frameCount) {
        const reply = await nicCall(b, 2);
        const status = reply[0] ?? 5;
        if (status === 0) {
          const frame = reply.subarray(1);
          const index = receivedFrames;
          if (frame.length !== frameBytes) {
            receiveError = `frame ${index} length ${frame.length} != ${frameBytes}`;
            return;
          }
          if (Buffer.compare(Buffer.from(frame), Buffer.from(frames[index])) !== 0) {
            receiveError = `frame ${index} bytes mismatch`;
            return;
          }
          received.update(frame);
          receivedFrames += 1;
          receivedBytes += frame.length;
          lastRxAt = performance.now();
          continue;
        }
        if (status !== 1) {
          receiveError = `recv status ${status}`;
          return;
        }
        if (performance.now() > deadline) {
          receiveError = "wire receive deadline exceeded";
          return;
        }
        await sleep(1);
      }
    })();
    for (let index = 0; index < frameCount; index += 1) {
      if (index === 0) firstTxAt = performance.now();
      const reply = await nicCall(a, 1, frames[index]);
      if ((reply[0] ?? 5) !== 0) {
        receiveError = `send frame ${index} status ${reply[0] ?? 5}`;
        break;
      }
    }
    await receiver;
    const txDoneAt = performance.now();
    const dataPhaseMs = firstTxAt !== null && lastRxAt !== null && lastRxAt > firstTxAt ? lastRxAt - firstTxAt : null;
    const effectiveMbit = dataPhaseMs !== null && dataPhaseMs > 0 ? (payloadBytes * 8) / (dataPhaseMs / 1000) / 1e6 : null;
    const expectedSha = expected.digest("hex");
    const receivedSha = received.digest("hex");
    const verified = receiveError === null
      && receivedFrames === frameCount
      && receivedBytes === payloadBytes
      && receivedSha === expectedSha;
    const expectedSerializationMs = (payloadBytes * 8) / (linkMbit * 1e6) * 1000;
    return {
      status: verified && dataPhaseMs !== null ? "ok" : "failed",
      schema: "zeros.nic-shaped-wire/1",
      root,
      nicBin,
      port,
      serverArgs: server.args,
      serverShaping: {
        rttMs,
        oneWayMs: rttMs / 2,
        linkMbit,
        lossPercent,
        serverReported: logs.join("").match(/shape[^\n]*/)?.[0] ?? null,
      },
      payloadBytes,
      frameBytes,
      frameCount,
      receivedFrames,
      receivedBytes,
      probeOneWayMs: probeElapsedMs,
      dataPhaseMs,
      txDoneMs: firstTxAt !== null ? txDoneAt - firstTxAt : null,
      effectiveMbit,
      expectedSerializationMs,
      expectedSha256: expectedSha,
      receivedSha256: receivedSha,
      verified,
      message: verified ? null : (receiveError ?? "frame verification failed"),
      serverLogs: cleanText(logs.join("").split("\n").slice(0, 8).join("\n")),
    };
  } finally {
    for (const socket of sockets) {
      try { socket.close(); } catch { /* ignore */ }
    }
    await stopChild(child);
  }
}

function sideNowMs() {
  return performance.timeOrigin + performance.now();
}

function makeSideMetrics(payloadBytes) {
  return {
    t0: sideNowMs(),
    events: [],
    stepCounts: {},
    firstDataTxAt: null,
    lastDataRxAt: null,
    dataBytesSent: 0,
    dataBytesReceived: 0,
    uniqueBytesSent: 0,
    uniqueBytesReceived: 0,
    dataSegmentsSent: 0,
    dataSegmentsReceived: 0,
    receivedPayload: payloadBytes <= 16 * MIB ? new Uint8Array(payloadBytes) : null,
    receiveBaseSeq: null,
    sentTracker: makeUniquePayloadTracker(),
    receivedTracker: makeUniquePayloadTracker(),
  };
}

async function runShapedSide(sideName, params) {
  const root = path.resolve(params.root);
  const toolchainRoot = path.resolve(params.toolchainRoot);
  const payloadBytes = params.payloadBytes;
  const windowBytes = params.windowBytes;
  const port = params.port;
  const timeoutMs = params.timeoutMs ?? 120000;
  const debug = params.debug === true;
  const scratchBase = path.join(toolchainRoot, "dev", "tmp");
  fs.mkdirSync(scratchBase, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(scratchBase, "nic-shape-side-"));
  let socket = null;
  let side = null;
  try {
    const bytes = sideName === "client"
      ? compileGuest(root, scratch, "shape-client", sourceClient(windowBytes, payloadBytes))
      : compileGuest(root, scratch, "shape-server", sourceServer(windowBytes, payloadBytes));
    const native = await loadNative(root, toolchainRoot);
    const metrics = makeSideMetrics(payloadBytes);
    side = makeGuest(sideName, bytes, native);
    if (sideName === "client") preparePayload(side.memory, MIB);
    side.socket = await openSocket(`ws://127.0.0.1:${String(port)}/nic`);
    socket = side.socket;
    const deadline = performance.now() + timeoutMs;
    const options = { debug };
    try {
      await runGuest(side, native, options, metrics, deadline);
    } catch (error) {
      if (debug) {
        error.message += `\nEVENTS ${JSON.stringify(metrics.events.slice(0, 80))}`;
      }
      throw error;
    }
    const stats = Array.from({ length: 24 }, (_, index) => String(Number(statWord(side, index))));
    const payloadSliceLength = Math.min(payloadBytes, MIB);
    const payloadSlice = sideName === "client"
      ? side.memory.subarray(
        Number((HOME_BIT + PAYLOAD_AT) / 8n),
        Number((HOME_BIT + PAYLOAD_AT) / 8n) + payloadSliceLength,
      )
      : null;
    const receivedPayloadSha256 = metrics.receivedPayload !== null ? sha256(metrics.receivedPayload) : null;
    return {
      side: sideName,
      rax: side.rax.toString(),
      steps: metrics.stepCounts[sideName] ?? 0,
      result: {
        conn: resultWord(side, 1).toString(),
        v2: resultWord(side, 2).toString(),
        v3: resultWord(side, 3).toString(),
        v4: resultWord(side, 4).toString(),
      },
      stats,
      dataBytesSent: metrics.dataBytesSent,
      dataBytesReceived: metrics.dataBytesReceived,
      uniqueBytesSent: metrics.uniqueBytesSent,
      uniqueBytesReceived: metrics.uniqueBytesReceived,
      dataSegmentsSent: metrics.dataSegmentsSent,
      dataSegmentsReceived: metrics.dataSegmentsReceived,
      firstDataTxAt: metrics.firstDataTxAt,
      lastDataRxAt: metrics.lastDataRxAt,
      receivedPayloadPresent: metrics.receivedPayload !== null,
      receivedPayloadSha256,
      payloadSliceSha256: payloadSlice !== null ? sha256(payloadSlice) : null,
      events: debug ? metrics.events : null,
    };
  } finally {
    try { socket?.close(); } catch { /* ignore */ }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function runShapedSideProcess(sideName, params, root) {
  const scriptPath = fileURLToPath(import.meta.url);
  const args = [
    scriptPath,
    `--shaped-side=${sideName}`,
    `--port=${String(params.port)}`,
    `--bytes=${String(params.payloadBytes)}`,
    `--window=${String(params.windowBytes)}`,
    `--root=${path.resolve(params.root)}`,
    `--toolchain-root=${path.resolve(params.toolchainRoot)}`,
    `--timeout=${String(params.timeoutMs ?? 120000)}`,
  ];
  if (params.debug === true) args.push("--debug");
  const timeoutMs = (params.timeoutMs ?? 120000) + 60000;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`shaped side ${sideName} timed out after ${String(timeoutMs)} ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const lines = out.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
      let parsed = null;
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        if (!lines[index].startsWith("{")) continue;
        try {
          parsed = JSON.parse(lines[index]);
          break;
        } catch { /* keep looking */ }
      }
      if (parsed === null) {
        reject(new Error(`shaped side ${sideName} exited ${String(code)} without result: ${cleanText(err || out)}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`shaped side ${sideName} exited ${String(code)}: ${cleanText(err)}`));
        return;
      }
      resolve(parsed);
    });
  });
}

export async function runShapedLinkTransfer(options = {}) {
  const root = path.resolve(options.root ?? defaultRepo);
  const toolchainRoot = path.resolve(options.toolchainRoot ?? defaultRepo);
  const payloadBytes = options.payloadBytes ?? SHAPED_LINK_DEFAULTS.payloadBytes;
  const rttMs = options.rttMs ?? SHAPED_LINK_DEFAULTS.rttMs;
  const linkMbit = options.linkMbit ?? SHAPED_LINK_DEFAULTS.linkMbit;
  const lossPercent = options.lossPercent ?? SHAPED_LINK_DEFAULTS.lossPercent;
  const windowBytes = options.windowBytes ?? SHAPED_LINK_DEFAULTS.windowBytes;
  if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 1 || payloadBytes > 64 * MIB) {
    throw new Error("payloadBytes must be 1..64 MiB");
  }
  if (!(rttMs >= 0) || !(linkMbit > 0) || !(lossPercent >= 0 && lossPercent <= 100)) {
    throw new Error("invalid shaped-link parameters");
  }
  const oneWayMs = rttMs / 2;
  const nicBin = path.resolve(options.nicBin ?? path.join(root, "ZerOS-PRO", "Hardware", "Nic", "Server", "target", process.platform === "win32" ? "x86_64-pc-windows-gnu/release/zeros-nic.exe" : "release/zeros-nic"));
  if (!fs.existsSync(nicBin)) throw new Error(`zeros-nic binary missing: ${nicBin}`);
  const port = options.port ?? await findFreePort(SHAPED_LINK_DEFAULTS.portMin, SHAPED_LINK_DEFAULTS.portSpan);
  const logs = [];
  let child = null;
  const wallStart = performance.now();
  try {
    const server = await startShapedServer(nicBin, port, { root, oneWayMs, linkMbit, lossPercent }, logs);
    child = server.child;
    const sideParams = {
      root,
      toolchainRoot,
      port,
      payloadBytes,
      windowBytes,
      timeoutMs: options.timeoutMs ?? 120000,
      debug: options.debug === true,
    };
    let client = null;
    let peer = null;
    try {
      [client, peer] = await Promise.all([
        runShapedSideProcess("client", sideParams, root),
        runShapedSideProcess("server", sideParams, root),
      ]);
    } catch (error) {
      throw error;
    }
    const wallMs = performance.now() - wallStart;
    const dataStart = client.firstDataTxAt;
    const dataEnd = peer.lastDataRxAt;
    const dataPhaseMs = dataStart !== null && dataEnd !== null && dataEnd > dataStart ? dataEnd - dataStart : null;
    const effectiveMbit = dataPhaseMs !== null && dataPhaseMs > 0 ? (payloadBytes * 8) / (dataPhaseMs / 1000) / 1e6 : null;
    const clientStats = client.stats.map((value) => Number(value));
    const serverStats = peer.stats.map((value) => Number(value));
    const expectedPayloadHash = expectedPayloadSha256(payloadBytes);
    const receivedPayloadHash = peer.receivedPayloadPresent ? peer.receivedPayloadSha256 : null;
    const receivedPayloadComplete = peer.receivedPayloadPresent === true
      && peer.uniqueBytesReceived === payloadBytes
      && receivedPayloadHash === expectedPayloadHash;
    const correctnessOk = client.rax === "0"
      && peer.rax === "0"
      && client.result.v2 === String(payloadBytes)
      && peer.result.v2 === String(payloadBytes)
      && peer.result.v3 === "1"
      && client.uniqueBytesSent === payloadBytes
      && peer.uniqueBytesReceived === payloadBytes
      && (peer.receivedPayloadPresent === false || receivedPayloadComplete);
    const events = options.debug === true
      ? [...(client.events ?? []), ...(peer.events ?? [])]
      : undefined;
    return {
      status: correctnessOk && dataPhaseMs !== null ? "ok" : "failed",
      schema: "zeros.nic-shaped-link/1",
      root,
      nicBin,
      port,
      serverArgs: server.args,
      serverShaping: {
        rttMs,
        oneWayMs,
        linkMbit,
        lossPercent,
        serverReported: logs.join("").match(/shape[^\n]*/)?.[0] ?? null,
      },
      payloadBytes,
      payloadChunkBytes: MIB,
      windowBytesConfigured: windowBytes,
      clientCapacityBytes: clientStats[15],
      serverCapacityBytes: serverStats[15],
      clientPeerWindowBytes: clientStats[5],
      serverPeerWindowBytes: serverStats[5],
      clientRetransmits: clientStats[10],
      serverRetransmits: serverStats[10],
      clientCwndBytes: clientStats[6],
      dataBytesSent: client.dataBytesSent,
      dataBytesReceived: peer.dataBytesReceived,
      uniqueBytesSent: client.uniqueBytesSent,
      uniqueBytesReceived: peer.uniqueBytesReceived,
      retransmittedBytesSent: Math.max(0, client.dataBytesSent - client.uniqueBytesSent),
      guestSteps: { client: client.steps, server: peer.steps },
      dataSegmentsSent: client.dataSegmentsSent,
      dataSegmentsReceived: peer.dataSegmentsReceived,
      expectedPayloadSha256: expectedPayloadHash,
      receivedPayloadSha256: receivedPayloadHash,
      receivedPayloadComplete,
      dataPhaseMs,
      wallMs,
      effectiveMbit,
      correctnessOk,
      clientRax: client.rax,
      serverRax: peer.rax,
      clientResult: {
        conn: client.result.conn,
        sent: client.result.v2,
        error: client.result.v4,
      },
      serverResult: {
        conn: peer.result.conn,
        got: peer.result.v2,
        payloadOk: peer.result.v3,
        recvCode: peer.result.v4,
      },
      clientStats: client.stats,
      serverStats: peer.stats,
      payloadSha256: client.payloadSliceSha256,
      serverLogs: options.debug === true ? cleanText(logs.join("")) : cleanText(logs.join("").split("\n").slice(0, 8).join("\n")),
      events,
      message: correctnessOk && dataPhaseMs !== null ? null : "shaped transfer failed verification or no timed data phase",
      parallelEndpoints: true,
    };
  } finally {
    await stopChild(child);
  }
}

/* Direct CLI: node Toolchain/nic-shaped-link.mjs [--mode=wire|transfer] [--bytes=N] [--window=N] [--port=N] [--nic-bin=path] */
const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const rawArgs = process.argv.slice(2);
  const sideArg = rawArgs.find((item) => item.startsWith("--shaped-side="));
  if (sideArg !== undefined) {
    const valueOf = (name, fallback = null) => {
      const found = rawArgs.find((item) => item.startsWith(`--${name}=`));
      return found === undefined ? fallback : found.slice(name.length + 3);
    };
    const sideName = sideArg.slice("--shaped-side=".length);
    const sideResult = await runShapedSide(sideName, {
      root: valueOf("root", defaultRepo),
      toolchainRoot: valueOf("toolchain-root", defaultRepo),
      port: Number(valueOf("port", "0")),
      payloadBytes: Number(valueOf("bytes", "4096")),
      windowBytes: Number(valueOf("window", String(SHAPED_LINK_DEFAULTS.windowBytes))),
      timeoutMs: Number(valueOf("timeout", "120000")),
      debug: rawArgs.includes("--debug"),
    });
    fs.writeSync(1, JSON.stringify(sideResult) + "\n");
    process.exit(0);
  }

  const opts = {};
  let mode = "transfer";
  for (const arg of process.argv.slice(2)) {
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: node Toolchain/nic-shaped-link.mjs [--mode=transfer|wire] [--bytes=16777216] [--window=524288] [--port=18770] [--nic-bin=path]");
      process.exit(0);
    }
    const match = /^--([a-z-]+)=(.+)$/.exec(arg);
    if (!match) throw new Error(`unknown argument: ${arg}`);
    if (match[1] === "bytes") opts.payloadBytes = Number(match[2]);
    else if (match[1] === "window") opts.windowBytes = Number(match[2]);
    else if (match[1] === "port") opts.port = Number(match[2]);
    else if (match[1] === "nic-bin") opts.nicBin = match[2];
    else if (match[1] === "mode") {
      if (match[2] !== "transfer" && match[2] !== "wire") throw new Error("--mode must be transfer or wire");
      mode = match[2];
    } else throw new Error(`unknown option: ${arg}`);
  }
  const result = mode === "wire" ? await runShapedWireThroughput(opts) : await runShapedLinkTransfer(opts);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === "ok" ? 0 : 1;
}
