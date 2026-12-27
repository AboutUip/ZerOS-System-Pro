/* 在已经关联的无线网上跑 Driver/Nic/dnscheck.obr。
   先跑不上网的夹具：坏报文只在内存里，这一段不启动网卡服务。
   夹具通过之后才等射频锁。硬件只交类型 4 和原始以太网帧。
   本脚本不解析 DNS，不代答，不改写 MAC，也不调用 WlanQueryInterface。
   解析出的 IPv4 只读驱动写下的结果字。
   不连接扫描列表里的其它网络，不写密码。端口避开 5173、5181、8765。
   监听 127.0.0.1:18771。
   开射频前若 dev/Temp/nic-live.lock 还在，或 18766–18772 已有人监听，就等，最多 4 分钟。
   拿到写锁才启动射频，结束时只删自己写下的那把锁。
   运行：npx --yes tsx ZerOS-PRO/Hardware/Nic/Test/link-dns.mjs */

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
const listen = "127.0.0.1:18771";
const watchPorts = [18766, 18767, 18768, 18769, 18770, 18771, 18772];
const lockWaitMs = 4 * 60 * 1000;

const homeBit = 16777216n;
const resultBit = homeBit + 65536n;
/* 与 dnscheck.obr 的 DnsLiveGate 是同一个位地址：5 MiB。 */
const liveGate = 41943040n;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;
const entryBit = 96n;
const bufferBytes = 20_000_000;
let radioHeld = false;

process.on("exit", () => {
  if (radioHeld) {
    releaseRadio();
  }
});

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
    path.join(repo, "Driver/Nic/dnscheck.obr"),
    path.join(repo, "Driver/Nic/dns.obr"),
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
        reject(new Error(`dnscheck 编译失败\n${text}`));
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
  if (bytes.length >= 4 * 1024 * 1024) {
    fail(`映像有 ${bytes.length} 个八位组，盖住了夹具缓冲`);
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
  console.error(`nic op ${opcode} ${payload.length}`);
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

/* 只看以太网头，用来确认帧出去了。不读 UDP，也不读 DNS。 */
function describeFrame(frame) {
  if (frame.length < 14) {
    return `短帧 ${frame.length}`;
  }
  const dst = hexMac(frame.subarray(0, 6));
  const src = hexMac(frame.subarray(6, 12));
  const ethertype = (frame[12] << 8) | frame[13];
  return `以太类型 ${ethertype.toString(16)} ${frame.length} 目的 ${dst} 源 ${src}`;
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

/* 只认 LISTENING。不向这些端口发起连接，避免碰到别人的网卡服务。 */
async function busyListenPorts() {
  const text = await netstatText();
  const hits = [];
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
      if ((after === undefined || after === " " || after === "\t") && !hits.includes(port)) {
        hits.push(port);
      }
    }
  }
  return hits;
}

function releaseRadio() {
  try {
    if (!existsSync(lockPath)) {
      return;
    }
    const pid = Number(readFileSync(lockPath, "utf8").trim().split(/\s+/)[0]);
    if (pid === process.pid) {
      unlinkSync(lockPath);
    }
  } catch {
    /* 锁已经不在。 */
  }
}

/* 写下锁的进程已经不在。端口仍有人听时不删，那一把可能还护着活着的服务。 */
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
  const deadline = Date.now() + lockWaitMs;
  let noted = "";
  while (Date.now() < deadline) {
    const busy = await busyListenPorts();
    if (abandonedLock() && busy.length === 0) {
      try {
        unlinkSync(lockPath);
      } catch {
        /* 下一轮再看。 */
      }
    }
    const lock = existsSync(lockPath);
    if (!lock && busy.length === 0) {
      mkdirSync(path.dirname(lockPath), { recursive: true });
      let fd;
      try {
        fd = openSync(lockPath, "wx");
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      const again = await busyListenPorts();
      if (again.length === 0) {
        return;
      }
      releaseRadio();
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
    side.received.push(Uint8Array.from(frame));
    console.error(`收到 ${describeFrame(frame)}`);
    return BigInt(frame.length);
  }
  return -1n;
}

async function handleEscape(side, escape) {
  const regs = escape.regs;
  if (side.socket === null) {
    if (escape.opcode === 1) {
      side.state.reg[regs[0]] = 0n;
      return "cont";
    }
    fail(`夹具碰到了逃逸 ${escape.opcode}`);
  }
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

function answerLine(side) {
  if (!side.halted) {
    return "example.com：没有";
  }
  const status = word(side.memory, 2);
  const found = word(side.memory, 1);
  const stage = word(side.memory, 3);
  if (stage === 3n && (status === 1n || status === 2n)) {
    return `example.com：${ipText(found)}`;
  }
  return "example.com：没有";
}

function report(side) {
  const mac = word(side.memory, 0);
  const found = word(side.memory, 1);
  const status = word(side.memory, 2);
  const stage = word(side.memory, 3);
  const ip = word(side.memory, 4);
  const gateway = word(side.memory, 5);
  const mask = word(side.memory, 6);
  const lines = [];
  lines.push(answerLine(side));
  lines.push("夹具：通过");
  lines.push(`类型 4 读到的 MAC：${mac === 0n ? "没读到" : macText(mac)}`);
  if (stage >= 2n && ip !== 0n) {
    lines.push(`本机 IPv4：${ipText(ip)} 掩码 ${ipText(mask)} 网关 ${gateway === 0n ? "没有" : ipText(gateway)}`);
  }
  if (stage === 3n && status === 1n) {
    lines.push(`来源：网关 ${ipText(found)}`);
  } else if (stage === 3n && status === 2n) {
    lines.push(`来源：8.8.8.8 ${ipText(found)}`);
  } else if (stage === 3n) {
    lines.push(`来源：没有。驱动返回 ${status.toString()}。`);
  } else if (stage === 2n) {
    lines.push(`来源：没有。DHCP 返回 ${status.toString()}。`);
  } else if (stage === 1n) {
    lines.push(`来源：没有。类型 4 失败，状态 ${status.toString()}。`);
  } else {
    lines.push(`来源：没有。阶段 ${stage.toString()}，状态 ${status.toString()}。`);
  }
  if (side.configs.length > 0) {
    lines.push(`配置：${side.configs.join(" | ")}`);
  }
  lines.push(`发出的帧：${side.sent.length}`);
  lines.push(`收到的帧：${side.received.length}`);
  if (side.sendErrors.length > 0) {
    lines.push(`发送失败状态：${side.sendErrors.join(",")}`);
  }
  lines.push(`rax：${(side.rax ?? 0n).toString()}`);
  return lines.join("\n");
}

async function runFixture(file) {
  const memory = loadImage(file);
  const side = {
    memory,
    socket: null,
    port: makePort(memory),
    state: freshNativeState(entryBit),
    halted: false,
    rax: 0n,
    configs: [],
    sent: [],
    received: [],
    sendErrors: [],
  };
  const deadline = Date.now() + 20000;
  let rounds = 0;
  while (!side.halted) {
    if (Date.now() > deadline || rounds > 30) {
      fail("夹具没有跑完");
    }
    await slice(side, 2_000_000);
    rounds += 1;
  }
  if (side.rax !== 0n) {
    fail(`夹具失败 ${side.rax.toString()}`);
  }
}

async function main() {
  const scratch = mkdtempSync(path.join(tmpdir(), "linkdns-"));
  const image = await compile(path.join(scratch, "dnscheck"));
  await runFixture(image);
  console.error("夹具通过，等待射频");
  await acquireRadio();
  radioHeld = true;
  const serverLog = [];
  const server = spawn(findNic(), ["--addr", listen, "--wire", "radio"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ready = false;
  const waitReady = new Promise((resolve, reject) => {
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
      if (ready) {
        return;
      }
      clearTimeout(timer);
      reject(new Error(`网卡服务退出 ${code}\n${serverLog.join("")}`));
    });
  });
  let socket = null;
  try {
    await waitReady;
    socket = await openSocket(`ws://${listen}/nic`);
    const memory = loadImage(image);
    writeI64(memory, liveGate, 1n);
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
    };
    const deadline = Date.now() + 180000;
    let rounds = 0;
    while (!side.halted) {
      if (Date.now() > deadline) {
        fail(`真实查询没跑完\n${report(side)}\n${serverLog.join("")}`);
      }
      await slice(side, 2_000_000);
      rounds += 1;
      if (rounds > 100000) {
        fail(`真实查询没跑完\n${report(side)}`);
      }
    }
    for (const text of side.configs) {
      if (text !== "radio:link") {
        fail(`不该发出的配置：${text}\n${report(side)}`);
      }
    }
    console.log(report(side));
    if (serverLog.length > 0) {
      console.log(serverLog.join("").trim());
    }
  } finally {
    if (socket !== null) {
      socket.close();
    }
    server.kill();
    releaseRadio();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
