/* 在已经关联的无线网上跑 Driver/Nic/listen.obr。
   类型 4 读 MAC，dhcp::request 取地址，然后等。
   本脚本自己组一帧 ARP request 和一帧 ICMP echo request，目的 MAC 和目的 IP 是本机。
   这条连接刚发出的帧会被抓包扣掉一份，驱动收不到自己刚送出的请求。
   探针从同一块 Npcap 设备的另一条句柄发出，字节仍交给这块已经打开的无线网卡。
   那条句柄发不出去时，再走这条连接的发送。然后看驱动有没有回 ARP reply 和 echo reply。
   Rust 不解析这些帧，不代答，不改写 MAC。不调用 WlanQueryInterface，
   不连接其它网络，不写密码。端口用 127.0.0.1:18772，避开 5173、5181、8765。
   开射频前若 dev/Temp/nic-live.lock 还在，或 18766–18772 已有人监听，就等，最多 4 分钟。
   运行：npx --yes tsx ZerOS-PRO/Hardware/Nic/Test/link-listen.mjs */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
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

const homeBit = 16777216n;
const resultBit = homeBit + 65536n;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;
const entryBit = 96n;
const bufferBytes = 20_000_000;
const listen = "127.0.0.1:18772";
const probeMac = [0x02, 0x00, 0x00, 0x00, 0x00, 0x77];
const probeIp = [192, 0, 2, 1];

function fail(message) {
  throw new Error(message);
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

function compile(output) {
  const includes = [
    path.join(repo, "Driver/Nic"),
    path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    path.join(repo, "Compiler/ObrCompiler/lib"),
  ];
  const sources = [
    path.join(repo, "Driver/Nic/listen.obr"),
    path.join(repo, "Driver/Nic/wifi.obr"),
    path.join(repo, "Driver/Nic/dhcp.obr"),
    path.join(repo, "Driver/Nic/net.obr"),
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
        reject(new Error(`listen 编译失败\n${text}`));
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

function macBytes(value) {
  const bits = signed(value) & ((1n << 48n) - 1n);
  const bytes = [];
  for (let shift = 40; shift >= 0; shift -= 8) {
    bytes.push(Number((bits >> BigInt(shift)) & 255n));
  }
  return bytes;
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

function sameBytes(frame, offset, bytes) {
  for (let index = 0; index < bytes.length; index += 1) {
    if (frame[offset + index] !== bytes[index]) {
      return false;
    }
  }
  return true;
}

function hexMac(bytes) {
  return Array.from(bytes, (unit) => unit.toString(16).padStart(2, "0")).join(":");
}

function ipv4Text(bytes, offset) {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

/* 只读字段，用来对照发出去的回复。不改字节。 */
function describeFrame(frame) {
  if (frame.length < 14) {
    return `短帧 ${frame.length}`;
  }
  const dst = hexMac(frame.subarray(0, 6));
  const src = hexMac(frame.subarray(6, 12));
  const ethertype = (frame[12] << 8) | frame[13];
  if (ethertype === 0x0806 && frame.length >= 42) {
    const opcode = (frame[20] << 8) | frame[21];
    const kind = opcode === 1 ? "请求" : opcode === 2 ? "应答" : `操作 ${opcode}`;
    return `ARP ${kind} ${frame.length} 目的 ${dst} 源 ${src} 发送方 ${ipv4Text(frame, 28)} 目标 ${ipv4Text(frame, 38)}`;
  }
  if (ethertype === 0x0800 && frame.length >= 35 && frame[23] === 1) {
    const type = frame[34];
    const name = type === 8 ? "echo request" : type === 0 ? "echo reply" : `类型 ${type}`;
    return `ICMP ${name} ${frame.length} 目的 ${dst} 源 ${src} ${ipv4Text(frame, 26)} -> ${ipv4Text(frame, 30)}`;
  }
  return `以太类型 ${ethertype.toString(16)} ${frame.length} 目的 ${dst} 源 ${src}`;
}

function internetChecksum(bytes, offset, count) {
  let sum = 0;
  let index = 0;
  while (index + 1 < count) {
    sum += (bytes[offset + index] << 8) | bytes[offset + index + 1];
    index += 2;
  }
  if (index < count) {
    sum += bytes[offset + index] << 8;
  }
  while (sum > 0xffff) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  return (~sum) & 0xffff;
}

function putChecksum(bytes, start, count, field) {
  bytes[field] = 0;
  bytes[field + 1] = 0;
  const sum = internetChecksum(bytes, start, count);
  bytes[field] = sum >> 8;
  bytes[field + 1] = sum & 255;
}

/* 目的 MAC、目的 IP 都是本机。以太网源先用探测地址；发不出去时再改成本机 MAC，ARP/IP 的对端地址不动。 */
function buildArpRequest(localMac, localIp, ethernetSrc) {
  const frame = new Uint8Array(60);
  frame.set(localMac, 0);
  frame.set(ethernetSrc, 6);
  frame[12] = 0x08;
  frame[13] = 0x06;
  frame[14] = 0x00;
  frame[15] = 0x01;
  frame[16] = 0x08;
  frame[17] = 0x00;
  frame[18] = 6;
  frame[19] = 4;
  frame[20] = 0x00;
  frame[21] = 0x01;
  frame.set(probeMac, 22);
  frame.set(probeIp, 28);
  frame.set(localIp, 38);
  return frame;
}

function buildEchoRequest(localMac, localIp, ethernetSrc) {
  const frame = new Uint8Array(60);
  frame.set(localMac, 0);
  frame.set(ethernetSrc, 6);
  frame[12] = 0x08;
  frame[13] = 0x00;
  frame[14] = 0x45;
  frame[17] = 28;
  frame[19] = 1;
  frame[22] = 64;
  frame[23] = 1;
  frame.set(probeIp, 26);
  frame.set(localIp, 30);
  putChecksum(frame, 14, 20, 24);
  frame[34] = 8;
  frame[38] = 0x20;
  frame[39] = 0x01;
  frame[41] = 1;
  putChecksum(frame, 34, 8, 36);
  if (internetChecksum(frame, 14, 20) !== 0 || internetChecksum(frame, 34, 8) !== 0) {
    fail("echo request 校验和不是 0");
  }
  return frame;
}

function checkChecksumVector() {
  const sample = [
    0x45, 0x00, 0x00, 0x3c, 0x1c, 0x46, 0x40, 0x00, 0x40, 0x06,
    0x00, 0x00, 0xac, 0x10, 0x0a, 0x63, 0xac, 0x10, 0x0a, 0x0c,
  ];
  const sum = internetChecksum(sample, 0, 20);
  if (sum !== 0xb1e6) {
    fail(`校验和自检得到 ${sum.toString(16)}`);
  }
}

function isArpReply(frame, localMac, localIp) {
  if (frame.length < 42 || frame[12] !== 0x08 || frame[13] !== 0x06) {
    return false;
  }
  const opcode = (frame[20] << 8) | frame[21];
  if (opcode !== 2) {
    return false;
  }
  return sameBytes(frame, 6, localMac)
    && sameBytes(frame, 22, localMac)
    && sameBytes(frame, 28, localIp);
}

function isEchoReply(frame, localMac, localIp) {
  if (frame.length < 42 || frame[12] !== 0x08 || frame[13] !== 0x00 || frame[23] !== 1) {
    return false;
  }
  if (frame[14] !== 0x45 || frame[34] !== 0) {
    return false;
  }
  return sameBytes(frame, 6, localMac) && sameBytes(frame, 26, localIp);
}

function portListening(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(400);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function busyPorts() {
  const ports = [];
  for (let port = 18766; port <= 18772; port += 1) {
    ports.push(port);
  }
  const hits = await Promise.all(ports.map(async (port) => (await portListening(port)) ? port : 0));
  return hits.filter((port) => port !== 0);
}

function releaseLock() {
  try {
    if (!existsSync(lockPath)) {
      return;
    }
    const pid = Number(readFileSync(lockPath, "utf8").trim().split(/\s+/)[0]);
    if (pid === process.pid) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    /* 锁已经不在。 */
  }
}

/* 锁文件里的进程已经不在，并且 18766–18772 都没有人听，这份锁是上次没删掉的。 */
function abandonedLock() {
  if (!existsSync(lockPath)) {
    return false;
  }
  let text = "";
  try {
    text = readFileSync(lockPath, "utf8");
  } catch {
    return false;
  }
  const pid = Number(text.trim().split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

async function acquireRadio() {
  const deadline = Date.now() + 4 * 60 * 1000;
  let noted = "";
  while (Date.now() < deadline) {
    const busy = await busyPorts();
    if (abandonedLock() && busy.length === 0) {
      rmSync(lockPath, { force: true });
    }
    const lock = existsSync(lockPath);
    if (!lock && busy.length === 0) {
      mkdirSync(path.dirname(lockPath), { recursive: true });
      try {
        writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      const again = await busyPorts();
      if (again.length === 0) {
        return;
      }
      releaseLock();
    }
    const why = lock ? "nic-live.lock" : busy.length > 0 ? `端口 ${busy.join(",")}` : "刚被拿走";
    if (why !== noted) {
      console.error(`射频占用：${why}，继续等`);
      noted = why;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  fail("等了 4 分钟，射频仍被占用");
}

function word(memory, index) {
  return readI64(memory, resultBit + BigInt(index) * 64n);
}

async function handleSvc(side, service) {
  const memory = side.memory;
  if (service === 30n) {
    if (side.clockStart === undefined) side.clockStart = Date.now();
    writeI64(memory, homeBit + 128n, BigInt(Date.now() - side.clockStart));
    return 0n;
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
      side.sent.push(frame);
      if (frame.length >= 14) {
        console.error(`发出 ${describeFrame(frame)}`);
      }
      return 0n;
    }
    side.sendErrors.push(status);
    console.error(`发送失败 ${status} ${describeFrame(frame)}`);
    return -BigInt(status);
  }
  if (service === 43n) {
    const capacity = readI64(memory, homeBit + 128n);
    const address = readI64(memory, homeBit + 192n);
    if (capacity < 0n || capacity > 262144n || address < 0n) {
      return -7n;
    }
    const reply = await nic(side.socket, 2, new Uint8Array());
    const status = reply[0] ?? 5;
    if (status === 1) {
      return -1n;
    }
    if (status !== 0) {
      return -BigInt(status);
    }
    const frame = reply.subarray(1);
    if (frame.length > Number(capacity)) {
      return -4n;
    }
    writeBytes(memory, address, frame);
    const copy = Uint8Array.from(frame);
    side.received.push(copy);
    if (copy.length >= 14) {
      const ethertype = (copy[12] << 8) | copy[13];
      if (ethertype === 0x0806 || (ethertype === 0x0800 && copy[23] === 1)) {
        console.error(`收到 ${describeFrame(copy)}`);
      }
    }
    return BigInt(frame.length);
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

function wpcapPath() {
  const root = process.env.SystemRoot || process.env.WINDIR;
  if (!root) return "";
  const primary = path.join(root, "System32", "Npcap", "wpcap.dll");
  const secondary = path.join(root, "System32", "wpcap.dll");
  if (existsSync(primary)) {
    return primary;
  }
  if (existsSync(secondary)) {
    return secondary;
  }
  return "";
}

function npcapDevice(log) {
  const matched = log.join("").match(/radio: Npcap ethernet (\\Device\\NPF_\{[0-9A-Fa-f-]+\})/);
  return matched?.[1] ?? "";
}

/* 另一条句柄只发送调用方已经组好的字节。不读抓包，不改 MAC。 */
function sendOnAdapter(device, frames) {
  const dll = wpcapPath();
  if (dll === "" || device === "") {
    return 2;
  }
  const scratch = mkdtempSync(path.join(tmpdir(), "listen-cap-"));
  const source = path.join(scratch, "cap.cs");
  const payload = path.join(scratch, "frames.txt");
  writeFileSync(source, `
using System;
using System.Runtime.InteropServices;
public static class Cap {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern IntPtr LoadLibrary(string path);
  [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
  public static extern IntPtr pcap_open_live(string device, int snaplen, int promisc, int toMs, byte[] errbuf);
  [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
  public static extern int pcap_sendpacket(IntPtr capture, byte[] data, int size);
  [DllImport("wpcap.dll", CallingConvention = CallingConvention.Cdecl)]
  public static extern void pcap_close(IntPtr capture);
  public static int Send(string library, string adapter, string body) {
    if (LoadLibrary(library) == IntPtr.Zero) return 2;
    byte[] err = new byte[256];
    IntPtr handle = pcap_open_live(adapter, 65535, 0, 1, err);
    if (handle == IntPtr.Zero) return 3;
    string[] lines = body.Split(new char[] { '\\n', '\\r' }, StringSplitOptions.RemoveEmptyEntries);
    foreach (string line in lines) {
      byte[] raw = Convert.FromBase64String(line.Trim());
      if (pcap_sendpacket(handle, raw, raw.Length) != 0) {
        pcap_close(handle);
        return 4;
      }
    }
    pcap_close(handle);
    return 0;
  }
}
`);
  writeFileSync(payload, frames.map((frame) => Buffer.from(frame).toString("base64")).join("\n"));
  const command = [
    "Add-Type -Path '" + source + "'",
    "exit [Cap]::Send('" + dll + "', '" + device + "', [IO.File]::ReadAllText('" + payload + "'))",
  ].join("; ");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  rmSync(scratch, { recursive: true, force: true });
  if (result.status !== 0) {
    const detail = `${result.stdout || ""}${result.stderr || ""}`.trim();
    console.error(`探针句柄 ${result.status ?? "无"}${detail === "" ? "" : ` ${detail}`}`);
  }
  return result.status ?? 5;
}

async function sendProbe(socket, frame) {
  const reply = await nic(socket, 1, frame);
  const status = reply[0] ?? 5;
  console.error(`探针 ${status} ${describeFrame(frame)}`);
  return status;
}

async function sendPair(socket, log, localMac, localIp) {
  const arp = buildArpRequest(localMac, localIp, probeMac);
  const echo = buildEchoRequest(localMac, localIp, probeMac);
  const device = npcapDevice(log);
  const adapterStatus = sendOnAdapter(device, [arp, echo]);
  console.error(`探针 ${adapterStatus} ${device === "" ? "没有 Npcap 设备" : device} ${describeFrame(arp)} / ${describeFrame(echo)}`);
  if (adapterStatus === 0) {
    return { arpStatus: 0, echoStatus: 0 };
  }
  let arpStatus = await sendProbe(socket, arp);
  if (arpStatus !== 0) {
    arpStatus = await sendProbe(socket, buildArpRequest(localMac, localIp, localMac));
  }
  let echoStatus = await sendProbe(socket, echo);
  if (echoStatus !== 0) {
    echoStatus = await sendProbe(socket, buildEchoRequest(localMac, localIp, localMac));
  }
  return { arpStatus, echoStatus };
}

function report(side) {
  const mac = word(side.memory, 0);
  const status = word(side.memory, 1);
  const stage = word(side.memory, 2);
  const ip = word(side.memory, 3);
  const localMac = mac === 0n ? [] : macBytes(mac);
  const localIp = ip === 0n ? [] : ipBytes(ip);
  const arp = localMac.length === 6 && side.sent.some((frame) => isArpReply(frame, localMac, localIp));
  const echo = localMac.length === 6 && side.sent.some((frame) => isEchoReply(frame, localMac, localIp));
  const lines = [];
  lines.push(`ARP reply：${arp ? "有" : "没有"}`);
  lines.push(`ICMP echo reply：${echo ? "有" : "没有"}`);
  lines.push(`类型 4 的 MAC：${mac === 0n ? "没有" : macText(mac)}`);
  lines.push(`本机 IPv4：${ip === 0n ? "没有" : ipText(ip)}`);
  lines.push(`阶段 ${stage.toString()} 状态 ${status.toString()} rax ${(side.rax ?? 0n).toString()}`);
  lines.push(`驱动发出 ${side.sent.length} 帧，收到 ${side.received.length} 帧`);
  if (side.sendErrors.length > 0) {
    lines.push(`发送失败状态：${side.sendErrors.join(",")}`);
  }
  if (side.probeStatus.length > 0) {
    lines.push(`探针状态：${side.probeStatus.map((item) => `ARP ${item.arpStatus} ICMP ${item.echoStatus}`).join("；")}`);
  }
  return lines.join("\n");
}

function stopServer(server) {
  if (server === null) {
    return Promise.resolve();
  }
  if (server.exitCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    server.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    server.kill();
  });
}

async function main() {
  checkChecksumVector();
  buildEchoRequest([0x02, 0x00, 0x00, 0x00, 0x00, 0x01], [10, 0, 0, 2], probeMac);
  const scratch = mkdtempSync(path.join(tmpdir(), "linklisten-"));
  const image = await compile(path.join(scratch, "listen"));
  await acquireRadio();
  const serverLog = [];
  const server = spawn(findNic(), ["--addr", listen, "--wire", "radio"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const waitReady = new Promise((resolve, reject) => {
    let ready = false;
    const timer = setTimeout(() => reject(new Error("网卡服务没有起来")), 20000);
    const take = (chunk) => {
      const text = chunk.toString();
      serverLog.push(text);
      if (!ready && text.includes("ZNC2 NIC")) {
        ready = true;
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
      if (!ready) {
        clearTimeout(timer);
        reject(new Error(`网卡服务退出 ${code}\n${serverLog.join("")}`));
      }
    });
  });
  let socket = null;
  try {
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
      probeStatus: [],
    };
    const deadline = Date.now() + 120000;
    let rounds = 0;
    let probes = 0;
    let lastProbe = 0;
    while (!side.halted) {
      if (Date.now() > deadline) {
        console.error("120 秒到了，按已经看见的帧交回");
        break;
      }
      await slice(side, 80_000);
      rounds += 1;
      if (rounds > 20000) {
        console.error("轮次到了，按已经看见的帧交回");
        break;
      }
      const stage = word(memory, 2);
      const mac = word(memory, 0);
      const ip = word(memory, 3);
      if (stage === 3n && mac !== 0n && ip !== 0n && probes < 6 && (probes === 0 || Date.now() - lastProbe >= 1500)) {
        const status = await sendPair(socket, serverLog, macBytes(mac), ipBytes(ip));
        side.probeStatus.push(status);
        probes += 1;
        lastProbe = Date.now();
      }
    }
    console.log(report(side));
  } finally {
    if (socket !== null) {
      socket.close();
    }
    await stopServer(server);
    releaseLock();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  releaseLock();
  process.exit(1);
});
