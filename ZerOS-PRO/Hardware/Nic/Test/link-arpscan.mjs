/* 在已经关联的无线网上跑 Driver/Nic/arpscan.obr。
   硬件只交类型 4 和原始以太网帧。本脚本不解析 ARP、DHCP，也不代答，不改写 MAC。
   有应答的地址只读驱动写下的结果字，不从帧里现编。
   不连接别的网络，不写密码，不调用 WlanQueryInterface。
   端口是 127.0.0.1:18770，避开 5173、5181、8765。
   开射频前若 dev/Temp/nic-live.lock 还在，或 18766–18772 已有人监听，就等，最多 4 分钟。
   运行：npx --yes tsx ZerOS-PRO/Hardware/Nic/Test/link-arpscan.mjs */

import { spawn, execFile } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, writeSync, closeSync, unlinkSync } from "node:fs";
import { mkdtempSync } from "node:fs";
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
const listen = "127.0.0.1:18770";
const watchPorts = [18766, 18767, 18768, 18769, 18770, 18771, 18772];
const lockWaitMs = 4 * 60 * 1000;

const homeBit = 16777216n;
const resultBit = homeBit + 65536n;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;
const entryBit = 96n;
const bufferBytes = 20_000_000;
const wordMac = 0;
const wordStage = 1;
const wordStatus = 2;
const wordIp = 3;
const wordMaskWord = 4;
const wordGateway = 5;
const wordPrefix = 6;
const wordScanned = 7;
const wordReplies = 8;
const wordWindow = 9;
const wordWindowSpan = 10;
const wordNetwork = 11;
const wordBroadcast = 12;
const headerWords = 13;

function fail(message) {
  throw new Error(message);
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
    path.join(repo, "Driver/Nic/arpscan.obr"),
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
        reject(new Error(`arpscan 编译失败\n${text}`));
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

function hexMac(bytes) {
  return Array.from(bytes, (unit) => unit.toString(16).padStart(2, "0")).join(":");
}

function ipv4Text(bytes, offset) {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

/* 只读帧里的字段，用来对照这次 ARP。不改字节，也不代答。 */
function describeArp(frame) {
  if (frame.length < 14) {
    return "";
  }
  const ethertype = (frame[12] << 8) | frame[13];
  if (ethertype !== 0x0806 || frame.length < 42) {
    return "";
  }
  const dst = hexMac(frame.subarray(0, 6));
  const src = hexMac(frame.subarray(6, 12));
  const opcode = (frame[20] << 8) | frame[21];
  const senderMac = hexMac(frame.subarray(22, 28));
  const senderIp = ipv4Text(frame, 28);
  const targetMac = hexMac(frame.subarray(32, 38));
  const targetIp = ipv4Text(frame, 38);
  const kind = opcode === 1 ? "请求" : opcode === 2 ? "应答" : `操作 ${opcode}`;
  return `ARP ${kind} ${frame.length} 目的 ${dst} 以太网源 ${src} 发送方 MAC ${senderMac} 发送方 IP ${senderIp} 目标 MAC ${targetMac} 目标 IP ${targetIp}`;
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

function netstatText() {
  return new Promise((resolve, reject) => {
    execFile("netstat", ["-ano", "-p", "TCP"], { windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

/* 只认 LISTENING 行里的本地端口。连接一下再关掉会碰到别人的网卡服务。 */
async function busyListenPort() {
  const text = await netstatText();
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes("LISTENING")) {
      continue;
    }
    for (const port of watchPorts) {
      const marker = `:${port}`;
      const at = line.indexOf(marker);
      if (at < 0) {
        continue;
      }
      const after = line[at + marker.length];
      if (after === undefined || after === " " || after === "\t") {
        return port;
      }
    }
  }
  return 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* 锁文件在，或 18766–18772 有人听，就继续等。到点仍占着就失败，不开射频。 */
async function acquireRadio() {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + lockWaitMs;
  while (true) {
    const held = existsSync(lockPath);
    const busy = held ? 0 : await busyListenPort();
    if (!held && busy === 0) {
      try {
        const fd = openSync(lockPath, "wx");
        writeSync(fd, `${process.pid} ${listen}\n`);
        closeSync(fd);
        return;
      } catch (error) {
        if (error.code !== "EEXIST") {
          throw error;
        }
        if (Date.now() >= deadline) {
          fail("4 分钟内没有拿到射频写锁：dev/Temp/nic-live.lock 一直在");
        }
        console.error("射频锁还在，等待");
        await sleep(1000);
      }
    } else if (Date.now() >= deadline) {
      if (held) {
        fail("4 分钟内没有拿到射频写锁：dev/Temp/nic-live.lock 一直在");
      }
      fail(`4 分钟内没有拿到射频写锁：127.0.0.1:${busy} 仍有人监听`);
    } else {
      console.error(held ? "射频锁还在，等待" : `127.0.0.1:${busy} 有人监听，等待`);
      await sleep(1000);
    }
  }
}

function releaseRadio() {
  try {
    const text = readFileSync(lockPath, "utf8");
    if (text.startsWith(`${process.pid} `)) {
      unlinkSync(lockPath);
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error(`射频锁没有删掉：${error instanceof Error ? error.message : String(error)}`);
    }
  }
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
      side.sent += 1;
      return 0n;
    }
    side.sendErrors.push(status);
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
    side.received += 1;
    if (frame.length >= 42 && frame[12] === 0x08 && frame[13] === 0x06 && frame[21] === 2) {
      const text = describeArp(frame);
      side.arpLog.push(`收到 ${text}`);
      console.error(`收到 ${text}`);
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

function word(memory, index) {
  return readI64(memory, resultBit + BigInt(index) * 64n);
}

function report(side) {
  const mac = word(side.memory, wordMac);
  const stage = word(side.memory, wordStage);
  const status = word(side.memory, wordStatus);
  const ip = word(side.memory, wordIp);
  const mask = word(side.memory, wordMaskWord);
  const gateway = word(side.memory, wordGateway);
  const prefix = word(side.memory, wordPrefix);
  const scanned = word(side.memory, wordScanned);
  const replies = word(side.memory, wordReplies);
  const lines = [];
  lines.push(`类型 4 读到的 MAC：${mac === 0n ? "没读到" : macText(mac)}`);
  if (ip !== 0n || mask !== 0n || gateway !== 0n) {
    const gatewayText = gateway === 0n ? "没有" : ipText(gateway);
    lines.push(`本机 IPv4：${ipText(ip)} 掩码 ${ipText(mask)} 前缀 ${prefix.toString()} 网关 ${gatewayText}`);
  }
  if (stage >= 3n) {
    const base = word(side.memory, wordWindow);
    const span = word(side.memory, wordWindowSpan);
    const network = word(side.memory, wordNetwork);
    const broadcast = word(side.memory, wordBroadcast);
    lines.push(`窗口：${ipText(base)} 起 ${span.toString()} 个地址，网络地址 ${ipText(network)}，广播地址 ${ipText(broadcast)}`);
  }
  const scanFinished = side.halted && stage === 4n && status === 0n && scanned > 0n;
  lines.push(`扫了 ${scanned.toString()} 个地址`);
  if (!side.halted) {
    lines.push("扫描没有跑完。下面只列已经写下的应答。");
  } else if (stage === 1n) {
    lines.push(`扫描没有开始。类型 4 失败，状态 ${status.toString()}。`);
  } else if (stage === 2n) {
    lines.push(`扫描没有开始。DHCP 返回 ${status.toString()}。`);
  } else if (!scanFinished) {
    lines.push(`扫描没有做完。阶段 ${stage.toString()}，状态 ${status.toString()}。`);
  }
  if (scanFinished && replies <= 0n) {
    lines.push("有应答：没有");
  } else if (replies > 0n) {
    lines.push(`有应答：${replies.toString()} 个`);
    const count = Number(replies);
    for (let index = 0; index < count; index += 1) {
      const hitIp = word(side.memory, headerWords + index * 2);
      const hitMac = word(side.memory, headerWords + index * 2 + 1);
      lines.push(`${ipText(hitIp)} ${macText(hitMac)}`);
    }
  }
  lines.push(`发出的帧：${side.sent}`);
  lines.push(`收到的帧：${side.received}`);
  if (side.sendErrors.length > 0) {
    lines.push(`发送失败状态：${side.sendErrors.join(",")}`);
  }
  lines.push(`rax：${(side.rax ?? 0n).toString()}`);
  return lines.join("\n");
}

async function main() {
  const scratch = mkdtempSync(path.join(tmpdir(), "linkarpscan-"));
  const image = await compile(path.join(scratch, "arpscan"));
  await acquireRadio();
  let locked = true;
  const serverLog = [];
  const server = spawn(findNic(), ["--addr", listen, "--wire", "radio"], {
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
      sent: 0,
      received: 0,
      sendErrors: [],
      arpLog: [],
    };
    const deadline = Date.now() + 180 * 60 * 1000;
    let rounds = 0;
    let noted = Date.now();
    while (!side.halted) {
      if (Date.now() > deadline) {
        fail(`扫描没有在时限内跑完\n${report(side)}`);
      }
      if (Date.now() - noted > 15000) {
        noted = Date.now();
        console.error(`进行中，已扫 ${word(side.memory, wordScanned).toString()} 个，应答 ${word(side.memory, wordReplies).toString()} 个，发出 ${side.sent} 帧`);
      }
      await slice(side, 2_000_000);
      rounds += 1;
      if (rounds > 2000000) {
        fail(`轮次过多\n${report(side)}`);
      }
    }
    console.log(report(side));
  } finally {
    if (socket !== null) {
      socket.close();
    }
    server.kill();
    if (locked) {
      releaseRadio();
      locked = false;
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
