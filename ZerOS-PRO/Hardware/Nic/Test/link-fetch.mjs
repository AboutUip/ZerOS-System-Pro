/* 在已经关联的无线网上跑 Driver/Nic/fetch.obr。
   硬件只交类型 4 和原始以太网帧。本脚本不解析 DNS、HTTP，也不代答，也不改写 MAC。
   不调用 WlanQueryInterface。解析到的地址、状态码和响应体长度只读驱动写下的结果字。
   抓包会把本机刚发出的帧再交回来。源地址等于类型 4 的站地址时，这些帧不交给驱动。
   不连接扫描列表里的其它网络，不写密码。端口避开 5173、5181、8765。
   监听 127.0.0.1:18774。
   开射频前若 dev/Temp/nic-live.lock 存在，或 18766–18774 已有人监听，就等，最多 8 分钟。
   等到空闲后写锁，进程结束时删锁。不结束占用射频的那个进程。
   运行：npx --yes tsx ZerOS-PRO/Hardware/Nic/Test/link-fetch.mjs */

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
const listen = "127.0.0.1:18774";
const firstWatchPort = 18766;
const lastWatchPort = 18774;
const waitLimitMs = 8 * 60 * 1000;

const homeBit = 16777216n;
const resultBit = homeBit + 65536n;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;
const entryBit = 96n;
const bufferBytes = 20_000_000;

const stageStation = 1n;
const stageDhcp = 2n;
const stageDns = 3n;
const stageConnect = 4n;
const stageGet = 5n;

let lockHeld = false;

function fail(message) {
  throw new Error(message);
}

const absentLines = [
  "解析到的地址：没有",
  "状态码：没有",
  "响应体长度：没有",
  "rax：没有",
].join("\n");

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
    path.join(repo, "Driver/Nic/fetch.obr"),
    path.join(repo, "Driver/Nic/wifi.obr"),
    path.join(repo, "Driver/Nic/dhcp.obr"),
    path.join(repo, "Driver/Nic/dns.obr"),
    path.join(repo, "Driver/Nic/net.obr"),
    path.join(repo, "Driver/Nic/tcp.obr"),
    path.join(repo, "Driver/Nic/http.obr"),
    path.join(repo, "Driver/Nic/httpreq.obr"),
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
        reject(new Error(`fetch 编译失败\n${text}`));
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
  const homeByte = Number(homeBit / 8n);
  if (bytes.length >= homeByte) {
    fail(`映像有 ${bytes.length} 个八位组，盖住了调用者窗口`);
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

/* 只看 LISTENING，不连上去。连上去会占住别人的网卡服务。 */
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
    writeSync(fd, `link-fetch ${process.pid} ${listen}\n`);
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
        fail(`${absentLines}\n开射频前等到 8 分钟，dev/Temp/nic-live.lock 仍在`);
      }
      waitLog("dev/Temp/nic-live.lock 还在，继续等，不结束占用它的进程");
      await sleep(2000);
      continue;
    }
    const busy = await listeningPorts();
    if (busy.length > 0) {
      if (Date.now() >= deadline) {
        fail(`${absentLines}\n开射频前等到 8 分钟，仍有人监听 ${busy.join(",")}`);
      }
      waitLog(`127.0.0.1 上 ${busy.join(",")} 有人监听，继续等，不结束那个进程`);
      await sleep(2000);
      continue;
    }
    if (!takeLock()) {
      if (Date.now() >= deadline) {
        fail(`${absentLines}\n开射频前等到 8 分钟，锁刚被拿走`);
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
      fail(`${absentLines}\n开射频前等到 8 分钟，仍有人监听 ${again.join(",")}`);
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

async function nic(socket, opcode, payload, quiet) {
  if (quiet !== true) {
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

function sameOctets(left, right) {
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

/* 只记帧长和以太网类型，用来看有没有发出去。不从帧里读 DNS 或 HTTP。 */
function describeFrame(frame) {
  if (frame.length < 14) {
    return `短帧 ${frame.length}`;
  }
  const dst = hexMac(frame.subarray(0, 6));
  const src = hexMac(frame.subarray(6, 12));
  const ethertype = (frame[12] << 8) | frame[13];
  return `以太类型 ${ethertype.toString(16)} ${frame.length} 目的 ${dst} 源 ${src}`;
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
    let skips = 0;
    while (skips < 4096) {
      const reply = await nic(side.socket, 2, new Uint8Array(), true);
      const status = reply[0] ?? 5;
      if (status === 1) {
        return -1n;
      }
      if (status !== 0) {
        return -BigInt(status);
      }
      const frame = reply.subarray(1);
      if (frame.length === 8 && frame[0] === 4 && frame[1] === 0) {
        side.station = Uint8Array.from(frame.subarray(2, 8));
      }
      if (side.station !== null && frame.length >= 14 && sameOctets(frame.subarray(6, 12), side.station)) {
        side.skipped += 1;
        skips += 1;
        continue;
      }
      if (frame.length > Number(capacity)) {
        return -4n;
      }
      writeBytes(memory, address, frame);
      side.kept += 1;
      if (frame.length < 700) {
        console.error(`收到 ${describeFrame(frame)}`);
      }
      return BigInt(frame.length);
    }
    return -1n;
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
  const mac = word(side.memory, 0);
  const found = word(side.memory, 1);
  const status = word(side.memory, 2);
  const stage = word(side.memory, 3);
  const ip = word(side.memory, 4);
  const gateway = word(side.memory, 5);
  const mask = word(side.memory, 6);
  const body = word(side.memory, 7);
  const got = word(side.memory, 8);
  const prefix = word(side.memory, 9);
  const lines = [];
  if (found !== 0n) {
    lines.push(`解析到的地址：${ipText(found)}`);
  } else {
    lines.push("解析到的地址：没有");
  }
  if (stage === stageGet && status >= 100n && status <= 599n) {
    lines.push(`状态码：${status.toString()}`);
  } else {
    lines.push("状态码：没有");
  }
  if (body >= 0n) {
    lines.push(`响应体长度：${body.toString()}`);
  } else {
    lines.push("响应体长度：没有");
  }
  if (side.halted) {
    lines.push(`rax：${(side.rax ?? 0n).toString()}`);
  } else {
    lines.push("rax：没有");
  }
  lines.push(`类型 4 读到的 MAC：${mac === 0n ? "没读到" : macText(mac)}`);
  lines.push("目的端口 80，GET / ，Host example.com");
  if (ip !== 0n) {
    lines.push(`本机 IPv4：${ipText(ip)} 掩码 ${ipText(mask)} 前缀 ${prefix.toString()} 网关 ${gateway === 0n ? "没有" : ipText(gateway)}`);
  }
  if (!side.halted) {
    lines.push(`没有跑完。阶段 ${stage.toString()}，状态 ${status.toString()}。`);
  } else if (stage === stageStation) {
    lines.push(`类型 4 失败，状态 ${status.toString()}。`);
  } else if (stage === stageDhcp) {
    lines.push(`DHCP 返回 ${status.toString()}。`);
  } else if (stage === stageDns) {
    lines.push(`DNS 返回 ${status.toString()}。`);
  } else if (stage === stageConnect) {
    lines.push(`连接失败，驱动返回 ${status.toString()}。`);
  } else if (stage === stageGet && (status < 100n || status > 599n)) {
    lines.push(`驱动返回 ${status.toString()}。`);
  } else if (stage !== stageGet) {
    lines.push(`阶段 ${stage.toString()}，状态 ${status.toString()}。`);
  }
  if (got >= 0n) {
    lines.push(`驱动收下的响应八位组：${got.toString()}`);
  } else {
    lines.push("驱动收下的响应八位组：没有");
  }
  lines.push(`发出的帧：${side.sent.length}`);
  lines.push(`交给驱动的帧：${side.kept}`);
  lines.push(`跳过的本机发出帧：${side.skipped}`);
  if (side.sendErrors.length > 0) {
    lines.push(`发送失败状态：${side.sendErrors.join(",")}`);
  }
  return lines.join("\n");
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
  const scratch = mkdtempSync(path.join(tmpdir(), "linkfetch-"));
  const image = await compile(path.join(scratch, "fetch"));
  let server = null;
  let socket = null;
  try {
    await claimRadio();
    const serverLog = [];
    server = spawn(findNic(), ["--addr", listen, "--wire", "radio"], {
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
      sendErrors: [],
      station: null,
      kept: 0,
      skipped: 0,
    };
    const deadline = Date.now() + 240000;
    let rounds = 0;
    while (!side.halted) {
      if (Date.now() > deadline) {
        fail(`真实请求没跑完\n${report(side)}\n${serverLog.join("")}`);
      }
      await slice(side, 2_000_000);
      rounds += 1;
      if (rounds > 100000) {
        fail(`真实请求没跑完\n${report(side)}`);
      }
    }
    console.log(report(side));
    if (serverLog.length > 0) {
      console.log(serverLog.join("").trim());
    }
    for (const text of side.configs) {
      if (text !== "radio:link") {
        fail(`不该发出的配置：${text}\n${report(side)}`);
      }
    }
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
  process.exit(1);
});
