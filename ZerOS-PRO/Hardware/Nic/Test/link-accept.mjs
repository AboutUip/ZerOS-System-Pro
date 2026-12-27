/* 在已经关联的无线网上跑 Driver/Nic/linkaccept.obr。
   客人读类型 4、dhcp::request，再 tcp::accept 本机地址的 41952。
   本脚本组一个发给本机 MAC 和本机 IPv4 的 SYN，经网卡原样发出。
   短于 60 的以太网帧补 0 到 60，不改地址，校验和仍只覆盖原来的首部。
   驱动要回 SYN+ACK。接着发第三次握手的 ACK，accept 应返回连接号。
   再送 4 个八位组，驱动原样送回，然后 close。
   Windows 自己的协议栈可能另发 RST。源 MAC 不是本机，或序号对不上的，都不算驱动的回复。
   硬件不解析 TCP，不代答，不改写 MAC。不连其它网络，不写密码。
   不占 5173、5181、8765。监听 127.0.0.1:18769。
   开射频前若 dev/Temp/nic-live.lock 存在，或 18766–18772 已有人监听，就等，最多 4 分钟。
   等到空闲后写锁，进程结束时删锁。
   运行：npx --yes tsx ZerOS-PRO/Hardware/Nic/Test/link-accept.mjs */

import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ZerOS as NativeRoot } from "../../Cpu/Native/NativeRun.ts";
import { ZerOS as StateRoot } from "../../Cpu/Structure/NativeState.ts";

const stepNative = NativeRoot.Hardware.Cpu.stepNative;
const nativeFaultDetail = NativeRoot.Hardware.Cpu.nativeFaultDetail;
const freshNativeState = StateRoot.Hardware.Cpu.freshNativeState;

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const obrc = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lockPath = path.join(repo, "dev", "Temp", "nic-live.lock");
const listen = "127.0.0.1:18769";
const firstWatchPort = 18766;
const lastWatchPort = 18772;
const waitLimitMs = 4 * 60 * 1000;

const homeBit = 16777216n;
const resultBit = homeBit + 65536n;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;
const entryBit = 96n;
const bufferBytes = 20_000_000;

const listenPort = 41952;
const peerPort = 41000;
const peerSeq = 0x12345678;
const iss = 8192;
const payload = Uint8Array.of(0x54, 0x43, 0x50, 0x34);
const FIN = 1;
const SYN = 2;
const RST = 4;
const PSH = 8;
const ACK = 16;

let lockHeld = false;
let latest = null;

function fail(message) {
  throw new Error(message);
}

process.on("exit", () => {
  if (!lockHeld) {
    return;
  }
  try {
    unlinkSync(lockPath);
  } catch {
    /* 锁已经不在。 */
  }
});

function findNic() {
  const root = path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target");
  const candidates = process.platform === "win32"
    ? [
        path.join(root, "release/zeros-nic.exe"),
        path.join(root, "x86_64-pc-windows-gnu/release/zeros-nic.exe"),
      ]
    : [path.join(root, "release/zeros-nic")];
  const found = candidates.find((item) => existsSync(item));
  if (found === undefined) {
    fail("没有 zeros-nic");
  }
  return found;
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

function makePort(memory) {
  return {
    limitBit: BigInt(memory.length) * 8n,
    load(bit) {
      return memory[Number(bit / 8n)] ?? 0;
    },
    store(bit, value) {
      const index = Number(bit / 8n);
      if (index < 0 || index >= memory.length) {
        fail(`写越界 ${bit.toString()}`);
      }
      memory[index] = value & 255;
    },
    loadNumber(bit) {
      return memory[bit >> 3] ?? 0;
    },
    storeNumber(bit, value) {
      const index = bit >> 3;
      if (index < 0 || index >= memory.length) {
        fail(`写越界 ${bit}`);
      }
      memory[index] = value & 255;
    },
  };
}

function compile(output) {
  const includes = [
    path.join(repo, "Driver/Nic"),
    path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    path.join(repo, "Compiler/ObrCompiler/lib"),
  ];
  const sources = [
    path.join(repo, "Driver/Nic/linkaccept.obr"),
    path.join(repo, "Driver/Nic/wifi.obr"),
    path.join(repo, "Driver/Nic/dhcp.obr"),
    path.join(repo, "Driver/Nic/net.obr"),
    path.join(repo, "Driver/Nic/tcp.obr"),
    path.join(repo, "Driver/Nic/niclib.obr"),
    path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/proc.obr"),
  ];
  const args = [...sources, ...includes.flatMap((dir) => ["-I", dir]), "-o", output];
  const result = spawn(obrc, args, { cwd: repo, encoding: "utf8" });
  return new Promise((resolve, reject) => {
    let text = "";
    result.stdout?.on("data", (chunk) => {
      text += chunk;
    });
    result.stderr?.on("data", (chunk) => {
      text += chunk;
    });
    result.on("error", reject);
    result.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`linkaccept 编译失败\n${text}`));
        return;
      }
      resolve(output);
    });
  });
}

function loadImage(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 16 || bytes[0] !== 0x5a || bytes[1] !== 0x4e || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    fail(`${file} 不是原生映像`);
  }
  if (bytes.length > bufferBytes) {
    fail(`${file} 超过运行缓冲`);
  }
  const memory = new Uint8Array(bufferBytes);
  memory.set(bytes, 0);
  return memory;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function listeningPorts() {
  return new Promise((resolve, reject) => {
    execFile("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      const found = [];
      const lines = String(stdout).split(/\r?\n/);
      for (const line of lines) {
        if (!line.includes("LISTENING") && !line.includes("侦听")) {
          continue;
        }
        for (let port = firstWatchPort; port <= lastWatchPort; port += 1) {
          const token = `:${port}`;
          const at = line.indexOf(token);
          if (at < 0) {
            continue;
          }
          const after = line[at + token.length] ?? " ";
          if (after >= "0" && after <= "9") {
            continue;
          }
          if (!found.includes(port)) {
            found.push(port);
          }
        }
      }
      resolve(found);
    });
  });
}

function releaseLock() {
  if (!lockHeld) {
    return;
  }
  lockHeld = false;
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      throw error;
    }
  }
}

function takeLock() {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd;
  try {
    fd = openSync(lockPath, "wx");
  } catch (error) {
    if (error && error.code === "EEXIST") {
      return false;
    }
    throw error;
  }
  lockHeld = true;
  try {
    writeSync(fd, `link-accept ${process.pid} ${listen}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
}

let lastWaitLog = "";
let lastWaitAt = 0;

function waitLog(text) {
  const now = Date.now();
  if (text === lastWaitLog && now - lastWaitAt < 15000) {
    return;
  }
  lastWaitLog = text;
  lastWaitAt = now;
  console.error(text);
}

async function claimRadio() {
  const deadline = Date.now() + waitLimitMs;
  while (true) {
    if (existsSync(lockPath)) {
      if (Date.now() >= deadline) {
        fail("开射频前等到 4 分钟，dev/Temp/nic-live.lock 仍在");
      }
      waitLog("dev/Temp/nic-live.lock 还在，继续等");
      await sleep(2000);
      continue;
    }
    const busy = await listeningPorts();
    if (busy.length > 0) {
      if (Date.now() >= deadline) {
        fail(`开射频前等到 4 分钟，仍有人监听 ${busy.join(",")}`);
      }
      waitLog(`127.0.0.1 上 ${busy.join(",")} 有人监听，继续等`);
      await sleep(2000);
      continue;
    }
    if (!takeLock()) {
      if (Date.now() >= deadline) {
        fail("开射频前等到 4 分钟，锁刚被拿走");
      }
      await sleep(2000);
      continue;
    }
    const again = await listeningPorts();
    if (again.length === 0) {
      console.error(`已写锁 ${lockPath}`);
      return;
    }
    releaseLock();
    if (Date.now() >= deadline) {
      fail(`开射频前等到 4 分钟，仍有人监听 ${again.join(",")}`);
    }
    waitLog(`写锁后 ${again.join(",")} 仍有人监听，先放锁再等`);
    await sleep(2000);
  }
}

function rpc(socket, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener("message", onMessage);
      reject(new Error("网卡应答超时"));
    }, 90000);
    const onMessage = (event) => {
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        resolve(new Uint8Array(data));
        return;
      }
      if (ArrayBuffer.isView(data)) {
        resolve(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        return;
      }
      reject(new Error("网卡应答不是二进制"));
    };
    socket.addEventListener("message", onMessage);
    socket.send(payload);
  });
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error("连不上网卡"));
    }, 8000);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("网卡握手失败"));
    });
  });
}

async function nic(socket, opcode, payload) {
  if (opcode !== 2 || payload.length > 0) {
    console.error(`nic op ${opcode} ${payload.length}`);
  }
  const message = new Uint8Array(1 + payload.length);
  message[0] = opcode;
  message.set(payload, 1);
  const reply = await rpc(socket, message);
  if (reply.length < 1) {
    fail("网卡收到空应答");
  }
  return reply;
}

function macText(value) {
  const bits = signed(value) & ((1n << 48n) - 1n);
  const parts = [];
  for (let shift = 40; shift >= 0; shift -= 8) {
    parts.push(Number((bits >> BigInt(shift)) & 255n).toString(16).padStart(2, "0"));
  }
  return parts.join(":");
}

function ipText(value) {
  const bits = signed(value) & 0xffffffffn;
  return [
    Number((bits >> 24n) & 255n),
    Number((bits >> 16n) & 255n),
    Number((bits >> 8n) & 255n),
    Number(bits & 255n),
  ].join(".");
}

function hexMac(bytes) {
  return Array.from(bytes, (unit) => unit.toString(16).padStart(2, "0")).join(":");
}

function macBytes(value) {
  const bits = signed(value) & ((1n << 48n) - 1n);
  const out = [];
  for (let shift = 40; shift >= 0; shift -= 8) {
    out.push(Number((bits >> BigInt(shift)) & 255n));
  }
  return out;
}

function ipBytes(value) {
  const bits = signed(value) & 0xffffffffn;
  return [
    Number((bits >> 24n) & 255n),
    Number((bits >> 16n) & 255n),
    Number((bits >> 8n) & 255n),
    Number(bits & 255n),
  ];
}

function word(memory, index) {
  return readI64(memory, resultBit + BigInt(index) * 64n);
}

function readU32(frame, offset) {
  return (((frame[offset] << 24) | (frame[offset + 1] << 16) | (frame[offset + 2] << 8) | frame[offset + 3]) >>> 0);
}

function put32(frame, offset, value) {
  const bits = value >>> 0;
  frame[offset] = (bits >>> 24) & 255;
  frame[offset + 1] = (bits >>> 16) & 255;
  frame[offset + 2] = (bits >>> 8) & 255;
  frame[offset + 3] = bits & 255;
}

function sumBytes(frame, offset, count) {
  let acc = 0;
  let index = 0;
  while (index + 1 < count) {
    acc += (frame[offset + index] << 8) | frame[offset + index + 1];
    index += 2;
  }
  if (index < count) {
    acc += frame[offset + index] << 8;
  }
  return acc;
}

function folded(sum) {
  let value = sum;
  while (Math.floor(value / 65536) > 0) {
    value = (value % 65536) + Math.floor(value / 65536);
  }
  return value;
}

function finish(sum) {
  return 65535 - folded(sum);
}

function writeSum(frame, offset, count, extra, field) {
  frame[field] = 0;
  frame[field + 1] = 0;
  let out = finish(sumBytes(frame, offset, count) + extra);
  if (out === 0) {
    out = 65535;
  }
  frame[field] = (out >> 8) & 255;
  frame[field + 1] = out & 255;
}

function verifyFrame(frame) {
  const total = (frame[16] << 8) | frame[17];
  if (finish(sumBytes(frame, 14, 20)) !== 0) {
    fail("IPv4 校验和");
  }
  const tcpLen = total - 20;
  const pseudo = ((frame[26] << 8) | frame[27]) + ((frame[28] << 8) | frame[29])
    + ((frame[30] << 8) | frame[31]) + ((frame[32] << 8) | frame[33])
    + 6 + tcpLen;
  if (finish(sumBytes(frame, 34, tcpLen) + pseudo) !== 0) {
    fail("TCP 校验和");
  }
  if (rfcChecksum(frame.subarray(14, 34)) !== 0) {
    fail("IPv4 校验和与独立算法不一致");
  }
  const pseudoBytes = new Uint8Array(12 + tcpLen);
  pseudoBytes.set(frame.subarray(26, 34), 0);
  pseudoBytes[9] = 6;
  pseudoBytes[10] = (tcpLen >> 8) & 255;
  pseudoBytes[11] = tcpLen & 255;
  pseudoBytes.set(frame.subarray(34, 34 + tcpLen), 12);
  if (rfcChecksum(pseudoBytes) !== 0) {
    fail("TCP 校验和与独立算法不一致");
  }
}

function rfcChecksum(bytes) {
  let sum = 0;
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    sum += (bytes[index] << 8) | bytes[index + 1];
  }
  if (bytes.length % 2 === 1) {
    sum += bytes[bytes.length - 1] << 8;
  }
  while (sum > 0xffff) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  return (~sum) & 0xffff;
}

function buildSegment(spec) {
  const data = spec.payload ?? new Uint8Array();
  const tcpLen = 20 + data.length;
  const total = 20 + tcpLen;
  const frame = new Uint8Array(Math.max(60, 14 + total));
  frame.set(spec.dstMac, 0);
  frame.set(spec.srcMac, 6);
  frame[12] = 0x08;
  frame[13] = 0x00;
  frame[14] = 0x45;
  frame[16] = (total >> 8) & 255;
  frame[17] = total & 255;
  frame[18] = 0x00;
  frame[19] = 0x01;
  frame[20] = 0x40;
  frame[22] = 64;
  frame[23] = 6;
  frame.set(spec.srcIp, 26);
  frame.set(spec.dstIp, 30);
  writeSum(frame, 14, 20, 0, 24);
  frame[34] = (spec.srcPort >> 8) & 255;
  frame[35] = spec.srcPort & 255;
  frame[36] = (spec.dstPort >> 8) & 255;
  frame[37] = spec.dstPort & 255;
  put32(frame, 38, spec.seq);
  put32(frame, 42, spec.ack);
  frame[46] = 0x50;
  frame[47] = spec.flags;
  frame[48] = 0xff;
  frame[49] = 0xff;
  if (data.length > 0) {
    frame.set(data, 54);
  }
  const pseudo = ((spec.srcIp[0] << 8) | spec.srcIp[1]) + ((spec.srcIp[2] << 8) | spec.srcIp[3])
    + ((spec.dstIp[0] << 8) | spec.dstIp[1]) + ((spec.dstIp[2] << 8) | spec.dstIp[3])
    + 6 + tcpLen;
  writeSum(frame, 34, tcpLen, pseudo, 50);
  return frame;
}

function selfCheck() {
  const localMac = [0x40, 0xc7, 0x3c, 0x17, 0x9b, 0x43];
  const localIp = [10, 218, 0, 57];
  const peerIp = [10, 218, 0, 200];
  const syn = buildSegment({
    dstMac: localMac,
    srcMac: localMac,
    dstIp: localIp,
    srcIp: peerIp,
    dstPort: listenPort,
    srcPort: peerPort,
    seq: peerSeq,
    ack: 0,
    flags: SYN,
    payload: new Uint8Array(),
  });
  if (syn.length !== 60) {
    fail(`SYN 长度 ${syn.length}`);
  }
  if (((syn[16] << 8) | syn[17]) !== 40) {
    fail("SYN 的 IPv4 总长度被补零改掉了");
  }
  for (let index = 54; index < 60; index += 1) {
    if (syn[index] !== 0) {
      fail("SYN 补零不是 0");
    }
  }
  verifyFrame(syn);
  const flipped = syn.slice();
  flipped[59] = 0xff;
  verifyFrame(flipped);
  if (flipped[0] !== localMac[0] || flipped[6] !== localMac[0] || flipped[30] !== localIp[0]) {
    fail("补零改了地址");
  }
  const data = buildSegment({
    dstMac: localMac,
    srcMac: localMac,
    dstIp: localIp,
    srcIp: peerIp,
    dstPort: listenPort,
    srcPort: peerPort,
    seq: (peerSeq + 1) >>> 0,
    ack: iss + 1,
    flags: PSH + ACK,
    payload,
  });
  if (data.length !== 60 || ((data[16] << 8) | data[17]) !== 44) {
    fail("数据帧长度或总长度不对");
  }
  if (data[54] !== 0x54 || data[55] !== 0x43 || data[56] !== 0x50 || data[57] !== 0x34) {
    fail("数据帧载荷");
  }
  if (data[58] !== 0 || data[59] !== 0) {
    fail("数据帧补零");
  }
  verifyFrame(data);
}

function sameBytes(left, right) {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function macEqual(left, right) {
  return sameBytes(left, right);
}

function viewTcp(frame) {
  if (frame.length < 54 || frame[12] !== 0x08 || frame[13] !== 0x00) {
    return null;
  }
  if (frame[14] !== 0x45 || frame[23] !== 6) {
    return null;
  }
  const total = (frame[16] << 8) | frame[17];
  if (total < 40 || 14 + total > frame.length) {
    return null;
  }
  const hdr = (frame[46] >> 4) * 4;
  if (hdr < 20 || 20 + hdr > total) {
    return null;
  }
  const payOff = 34 + hdr;
  const payLen = total - 20 - hdr;
  return {
    seq: readU32(frame, 38),
    ack: readU32(frame, 42),
    flags: frame[47],
    payLen,
    payload: frame.subarray(payOff, payOff + payLen),
    src: frame.subarray(6, 12),
    total,
  };
}

function payloadEqual(bytes) {
  return sameBytes(bytes, payload);
}

function classify(side, frame) {
  const tcp = viewTcp(frame);
  if (tcp === null || side.localMac === null) {
    return null;
  }
  if (!macEqual(tcp.src, side.localMac)) {
    return null;
  }
  if ((tcp.flags & RST) !== 0) {
    return { kind: "rst", tcp };
  }
  if ((tcp.flags & SYN) !== 0 && (tcp.flags & ACK) !== 0 && tcp.seq === iss && tcp.ack === ((peerSeq + 1) >>> 0)) {
    return { kind: "synack", tcp };
  }
  if (tcp.seq === iss + 1 && tcp.payLen === 4 && payloadEqual(tcp.payload)) {
    return { kind: "echo", tcp };
  }
  if ((tcp.flags & FIN) !== 0 && tcp.seq === iss + 5) {
    return { kind: "fin", tcp };
  }
  return null;
}

function refreshLocal(side) {
  const mac = word(side.memory, 0);
  const ip = word(side.memory, 1);
  if (mac !== 0n) {
    side.localMac = macBytes(mac);
  }
  if (ip !== 0n) {
    side.localIp = ipBytes(ip);
  }
}

function choosePeerIp(local, gateway) {
  const ip = local.slice();
  const avoid = new Set([local[3], gateway[3], 0, 255]);
  for (const candidate of [200, 201, 50, 49, 20, 2]) {
    if (!avoid.has(candidate)) {
      ip[3] = candidate;
      return ip;
    }
  }
  ip[3] = 2;
  return ip;
}

function ensurePeer(side) {
  if (side.peerIp !== null) {
    return;
  }
  refreshLocal(side);
  if (side.localMac === null || side.localIp === null) {
    fail("accept 时还没有本机 MAC 或 IPv4");
  }
  side.peerMac = side.localMac.slice();
  side.peerIp = choosePeerIp(side.localIp, ipBytes(word(side.memory, 5)));
}

function peerSegment(side, flags, seq, ack, data) {
  const frame = buildSegment({
    dstMac: side.localMac,
    srcMac: side.peerMac,
    dstIp: side.localIp,
    srcIp: side.peerIp,
    dstPort: listenPort,
    srcPort: peerPort,
    seq,
    ack,
    flags,
    payload: data,
  });
  verifyFrame(frame);
  return frame;
}

function noteFrame(side, frame, origin) {
  refreshLocal(side);
  const found = classify(side, frame);
  if (found === null) {
    return;
  }
  if (found.kind === "rst") {
    side.rstFromHost += 1;
    console.error(`${origin} RST 序号 ${found.tcp.seq} 确认 ${found.tcp.ack}，不当成驱动回复`);
    return;
  }
  if (frame.length < 60) {
    side.shortFrame = true;
  }
  if (found.kind === "synack") {
    side.sawSynAck = true;
    const header = ((frame[46] ?? 0) >> 4) * 4;
    if (found.tcp.total !== 20 + header + found.tcp.payLen) {
      side.badLength = true;
    }
    console.error(`${origin} SYN+ACK 序号 ${found.tcp.seq} 确认 ${found.tcp.ack} 帧长 ${frame.length} 总长度 ${found.tcp.total} 头长 ${header}`);
    return;
  }
  if (found.kind === "echo") {
    side.sawEcho = true;
    const header = ((frame[46] ?? 0) >> 4) * 4;
    if (found.tcp.total !== 20 + header + found.tcp.payLen) {
      side.badLength = true;
    }
    console.error(`${origin} 回显 4 字节 序号 ${found.tcp.seq} 帧长 ${frame.length} 总长度 ${found.tcp.total}`);
    return;
  }
  if (found.kind === "fin") {
    side.sawFin = true;
    console.error(`${origin} FIN 序号 ${found.tcp.seq} 确认 ${found.tcp.ack}`);
  }
}

function advanceOnSend(side, frame) {
  const found = classify(side, frame);
  if (found === null) {
    return;
  }
  if (found.kind === "synack" && side.phase === "syn-sent") {
    side.phase = "syn-ack";
    console.error("阶段：已看见 SYN+ACK，下一帧发第三次 ACK");
  } else if (found.kind === "echo" && side.phase === "data-sent") {
    side.phase = "echo";
    console.error("阶段：已看见 4 字节回显，下一帧确认它");
  } else if (found.kind === "fin" && side.phase === "data-acked") {
    side.phase = "fin";
    console.error("阶段：已看见 FIN，下一帧结束关闭");
  }
}

async function transmit(side, frame) {
  const reply = await nic(side.socket, 1, frame);
  if ((reply[0] ?? 5) !== 0) {
    fail(`对端帧发不出去，状态 ${reply[0] ?? 5}`);
  }
  const echo = await nic(side.socket, 2, new Uint8Array());
  const status = echo[0] ?? 5;
  if (status === 0) {
    const got = echo.subarray(1);
    if (!sameBytes(got, frame)) {
      const copy = Uint8Array.from(got);
      side.pending.push(copy);
      noteFrame(side, copy, "线路");
    }
    return;
  }
  if (status !== 1) {
    console.error(`吸收回声时网卡状态 ${status}`);
  }
}

async function inject(side, address, capacity, frame, label) {
  if (frame.length > Number(capacity)) {
    fail(`${label} 放不进接收缓冲`);
  }
  await transmit(side, frame);
  writeBytes(side.memory, address, frame);
  side.received.push(Uint8Array.from(frame));
  console.error(`交给驱动 ${label} ${frame.length} 目的 ${hexMac(frame.subarray(0, 6))} 源 ${hexMac(frame.subarray(6, 12))}`);
  return BigInt(frame.length);
}

async function takeWire(side) {
  if (side.pending.length > 0) {
    return side.pending.shift();
  }
  const reply = await nic(side.socket, 2, new Uint8Array());
  const status = reply[0] ?? 5;
  if (status === 1) {
    return null;
  }
  if (status !== 0) {
    return { error: status };
  }
  const frame = Uint8Array.from(reply.subarray(1));
  noteFrame(side, frame, "收到");
  console.error(`收到 ${frame.length} 目的 ${frame.length >= 6 ? hexMac(frame.subarray(0, 6)) : "短"} 源 ${frame.length >= 12 ? hexMac(frame.subarray(6, 12)) : "短"}`);
  return frame;
}

async function proxyRecv(side, address, capacity) {
  const got = await takeWire(side);
  if (got === null) {
    return -1n;
  }
  if (got.error !== undefined) {
    return -BigInt(got.error);
  }
  if (got.length > Number(capacity)) {
    return -4n;
  }
  writeBytes(side.memory, address, got);
  side.received.push(Uint8Array.from(got));
  return BigInt(got.length);
}

async function scriptedRecv(side, address, capacity) {
  refreshLocal(side);
  const stage = word(side.memory, 3);
  if (stage >= 3n && Number(capacity) >= 60) {
    if (side.phase === "boot") {
      ensurePeer(side);
      const frame = peerSegment(side, SYN, peerSeq, 0, new Uint8Array());
      side.phase = "syn-sent";
      return inject(side, address, capacity, frame, "SYN");
    }
    if (side.phase === "syn-ack") {
      const frame = peerSegment(side, ACK, (peerSeq + 1) >>> 0, iss + 1, new Uint8Array());
      side.phase = "established";
      return inject(side, address, capacity, frame, "第三次 ACK");
    }
    if (side.phase === "established") {
      const frame = peerSegment(side, PSH + ACK, (peerSeq + 1) >>> 0, iss + 1, payload);
      side.phase = "data-sent";
      return inject(side, address, capacity, frame, "4 字节");
    }
    if (side.phase === "echo") {
      const frame = peerSegment(side, ACK, (peerSeq + 5) >>> 0, iss + 5, new Uint8Array());
      side.phase = "data-acked";
      return inject(side, address, capacity, frame, "回显的 ACK");
    }
    if (side.phase === "fin") {
      const frame = peerSegment(side, FIN + ACK, (peerSeq + 5) >>> 0, iss + 6, new Uint8Array());
      side.phase = "fin-sent";
      return inject(side, address, capacity, frame, "FIN");
    }
  }
  return proxyRecv(side, address, capacity);
}

async function handleSvc(side, service) {
  const memory = side.memory;
  if (service === 30n) {
    if (side.clockStart === undefined) side.clockStart = Date.now();
    writeI64(memory, homeBit + 128n, BigInt(Date.now() - side.clockStart));
    return 0n;
  }
  if (service === 41n) {
    const reply = await nic(side.socket, 0, new Uint8Array());
    const status = reply[0] ?? 2;
    const frameMax = (reply[1] ?? 0) | ((reply[2] ?? 0) << 8) | ((reply[3] ?? 0) << 16) | ((reply[4] ?? 0) << 24);
    const queue = (reply[5] ?? 0) | ((reply[6] ?? 0) << 8);
    const kind = reply[7] ?? 0;
    writeI64(memory, homeBit + 192n, BigInt(frameMax));
    writeI64(memory, homeBit + 256n, BigInt(queue));
    writeI64(memory, homeBit + 320n, BigInt(kind));
    return BigInt(status);
  }
  if (service === 45n) {
    const marker = readI64(memory, homeBit + 256n);
    let text = "";
    if (marker === 77n) {
      const count = Number(readI64(memory, homeBit + 192n));
      text = Buffer.from(readBytes(memory, homeBit + 131072n, count)).toString("utf8");
      writeI64(memory, homeBit + 256n, 0n);
    } else {
      return 7n;
    }
    side.configs.push(text);
    console.error(`配置 ${text}`);
    const reply = await nic(side.socket, 3, Buffer.from(text));
    return BigInt(reply[0] ?? 7);
  }
  if (service === 42n) {
    const length = readI64(memory, homeBit + 128n);
    const address = readI64(memory, homeBit + 192n);
    if (length < 1n || length > 262144n || address < 0n) {
      return -7n;
    }
    const frame = readBytes(memory, address, length);
    const reply = await nic(side.socket, 1, frame);
    const status = reply[0] ?? 5;
    if (status === 0) {
      const copy = Uint8Array.from(frame);
      side.sent.push(copy);
      noteFrame(side, copy, "驱动发出");
      advanceOnSend(side, copy);
      return 0n;
    }
    side.sendErrors.push(status);
    console.error(`驱动发送失败 ${status} 帧长 ${frame.length}`);
    return -BigInt(status);
  }
  if (service === 43n) {
    const capacity = readI64(memory, homeBit + 128n);
    const address = readI64(memory, homeBit + 192n);
    if (capacity < 0n || capacity > 262144n || address < 0n) {
      return -7n;
    }
    return scriptedRecv(side, address, capacity);
  }
  return -1n;
}

async function handleEscape(side, escape) {
  const regs = escape.regs;
  if (escape.opcode === 1) {
    side.state.reg[regs[0]] = 0n;
    return "cont";
  }
  if (escape.opcode === 27) {
    const reg = regs[0];
    const ms = Number(signed(side.state.reg[reg] ?? 0n));
    const wait = Math.max(0, Math.min(1000, Number.isFinite(ms) ? ms : 0));
    if (wait > 0) {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
    return "cont";
  }
  if (escape.opcode === 11) {
    const seat = signed(side.state.reg[regs[1]] ?? 0n);
    const field = signed(side.state.reg[regs[2]] ?? 0n);
    side.state.reg[regs[0]] = seat === 1n && field === 8n ? homeBit : 0n;
    return "cont";
  }
  if (escape.opcode === 5) {
    const service = signed(side.state.reg[regs[1]] ?? 0n);
    const result = await handleSvc(side, service);
    side.state.reg[regs[0]] = result;
    if (service === 43n && result === -1n) {
      return "yield";
    }
    return "cont";
  }
  fail(`未实现的逃逸 ${escape.opcode}`);
}

async function slice(side, limit) {
  let steps = 0;
  while (steps < limit) {
    steps += 1;
    let outcome;
    try {
      outcome = stepNative(side.state, side.port);
    } catch (error) {
      const detail = nativeFaultDetail();
      fail(`执行异常 rip=${side.state.rip.toString()} ${detail} ${error instanceof Error ? error.message : ""}`);
    }
    if (outcome === "cont") {
      continue;
    }
    if (outcome === "halt") {
      side.halted = true;
      side.rax = signed(side.state.reg[0] ?? 0n);
      return;
    }
    if (outcome === "fault" || outcome === "syscall" || typeof outcome === "string") {
      fail(`停在 ${String(outcome)} rip=${side.state.rip.toString()} ${nativeFaultDetail()}`);
    }
    if (outcome.kind !== "escape") {
      fail("未知停止");
    }
    const action = await handleEscape(side, outcome);
    side.state.rip = outcome.next;
    if (action === "yield") {
      return;
    }
  }
}

function report(side) {
  const stage = word(side.memory, 3);
  const conn = word(side.memory, 2);
  const mac = word(side.memory, 0);
  const ip = word(side.memory, 1);
  const connOk = stage >= 4n && conn >= 0n && conn <= 3n && side.sawSynAck;
  const echoOk = side.sawEcho && !side.shortFrame && !side.badLength;
  const lines = [];
  lines.push(connOk ? `accept 连接号：${conn.toString()}` : "accept 连接号：没有");
  lines.push(echoOk ? "4 字节：回来了" : "4 字节：没有");
  lines.push(`阶段：${stage.toString()}`);
  lines.push(`类型 4 读到的 MAC：${mac === 0n ? "没读到" : macText(mac)}`);
  lines.push(`本机 IPv4：${ip === 0n ? "没有" : ipText(ip)}`);
  lines.push(`监听端口：${word(side.memory, 6).toString()}`);
  lines.push(`驱动记下的连接号：${conn.toString()}`);
  lines.push(`recv：${word(side.memory, 7).toString()} 回显 send：${word(side.memory, 8).toString()} close：${word(side.memory, 9).toString()}`);
  lines.push(`驱动 SYN+ACK：${side.sawSynAck ? "看见了" : "没有"}`);
  lines.push(`主机 RST：${side.rstFromHost.toString()}，没有当成驱动回复`);
  lines.push(`rax：${(side.rax ?? 0n).toString()}`);
  if (side.shortFrame) {
    lines.push("驱动发出的段短于 60 个八位组");
  }
  if (side.badLength) {
    lines.push("补零改了 IPv4 总长度");
  }
  if (side.sendErrors.length > 0) {
    lines.push(`发送失败状态：${side.sendErrors.join(",")}`);
  }
  if (!connOk || !echoOk) {
    lines.push("没跑通");
  }
  return { text: lines.join("\n"), ok: connOk && echoOk };
}

function stopServer(server) {
  if (server === null || server.exitCode !== null || server.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve();
    }, 3000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    server.kill();
  });
}

async function main() {
  selfCheck();
  const scratch = mkdtempSync(path.join(tmpdir(), "linkaccept-"));
  const image = await compile(path.join(scratch, "linkaccept"));
  let server = null;
  let socket = null;
  try {
    await claimRadio();
    const serverLog = [];
    server = spawn(findNic(), ["--addr", listen, "--wire", "radio"], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const waitReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("网卡服务没有起来")), 20000);
      const take = (chunk) => {
        const text = chunk.toString();
        serverLog.push(text);
        if (text.includes("ZNC2 NIC")) {
          clearTimeout(timer);
          resolve();
        }
      };
      server.stdout.on("data", take);
      server.stderr.on("data", (chunk) => {
        process.stderr.write(chunk);
        take(chunk);
      });
      server.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`网卡服务退出 ${code}\n${serverLog.join("")}`));
      });
    });
    await waitReady;
    socket = await openSocket(`ws://${listen}/nic`);
    const memory = loadImage(image);
    const side = {
      memory,
      socket,
      port: makePort(memory),
      state: freshNativeState(entryBit),
      halted: false,
      rax: 0n,
      configs: [],
      sent: [],
      received: [],
      sendErrors: [],
      pending: [],
      phase: "boot",
      localMac: null,
      localIp: null,
      peerMac: null,
      peerIp: null,
      sawSynAck: false,
      sawEcho: false,
      sawFin: false,
      rstFromHost: 0,
      shortFrame: false,
      badLength: false,
    };
    latest = side;
    const deadline = Date.now() + 180000;
    let rounds = 0;
    while (!side.halted) {
      if (Date.now() > deadline) {
        fail(`真实接受没跑完\n${report(side).text}\n${serverLog.join("")}`);
      }
      await slice(side, 2_000_000);
      rounds += 1;
      if (rounds > 100000) {
        fail(`真实接受没跑完\n${report(side).text}`);
      }
    }
    const done = report(side);
    console.log(done.text);
    return done.ok ? 0 : 1;
  } finally {
    if (socket !== null) {
      socket.close();
    }
    await stopServer(server);
    releaseLock();
  }
}

main().then((code) => {
  process.exit(code ?? 0);
}).catch((error) => {
  const text = error instanceof Error ? error.message : String(error);
  console.error(text);
  if (latest !== null && !text.includes("accept 连接号")) {
    console.log(report(latest).text);
  } else if (!text.includes("没跑通")) {
    console.log("accept 连接号：没有\n4 字节：没有\n没跑通");
  }
  process.exit(1);
});
