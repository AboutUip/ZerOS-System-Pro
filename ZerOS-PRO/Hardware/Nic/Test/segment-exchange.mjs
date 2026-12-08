/* 两个原生映像在 Rust 虚拟交换机的同一段上交换帧。
   客户和对端都是已有的 net/tcp/http/httpreq，不另写一套首部。
   第一次 SYN+ACK 在交进交换机之前丢掉一次，用来看见重传。
   运行：node --import tsx ZerOS-PRO/Hardware/Nic/Test/segment-exchange.mjs */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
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
const obrc = path.join(repo, "Compiler/ObrCompiler/obrc");
const nicBin = path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/release/zeros-nic");
const includes = [
  path.join(repo, "Driver/Nic"),
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
];
const proc = path.join(repo, "Compiler/ObrCompiler/lib/obr.proc.obr");
const niclib = path.join(repo, "Driver/Nic/niclib.obr");
const net = path.join(repo, "Driver/Nic/net.obr");
const tcp = path.join(repo, "Driver/Nic/tcp.obr");
const http = path.join(repo, "Driver/Nic/http.obr");
const httpreq = path.join(repo, "Driver/Nic/httpreq.obr");

const homeBit = 16777216n;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;
const entryBit = 96n;
const bufferBytes = 20_000_000;
const sliceSteps = 2_000_000;
const roundLimit = 500_000;

const scratch = mkdtempSync(path.join(tmpdir(), "segment-"));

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

function guestWord(memory, index) {
  return readI64(memory, homeBit + 65536n + BigInt(index) * 64n);
}

function compile(name, sources) {
  const output = path.join(scratch, name);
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
        reject(new Error(`${name} 编译失败\n${text}`));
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

function readBytes(memory, bit, length) {
  const at = Number(bit / 8n);
  return Uint8Array.from(memory.subarray(at, at + Number(length)));
}

function writeBytes(memory, bit, bytes) {
  memory.set(bytes, Number(bit / 8n));
}

function hexByte(value) {
  return value.toString(16).padStart(2, "0");
}

function macText(value) {
  const bits = signed(value) & ((1n << 48n) - 1n);
  const parts = [];
  for (let shift = 40; shift >= 0; shift -= 8) {
    parts.push(hexByte(Number((bits >> BigInt(shift)) & 255n)));
  }
  return parts.join(":");
}

function ipText(bytes, offset) {
  return `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
}

function sumWords(bytes, offset, length) {
  let sum = 0;
  let index = 0;
  while (index + 1 < length) {
    sum += (bytes[offset + index] << 8) | bytes[offset + index + 1];
    index += 2;
  }
  if (index < length) {
    sum += bytes[offset + index] << 8;
  }
  while (sum > 0xffff) {
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  return sum;
}

function tcpFlags(value) {
  const names = [];
  if ((value & 1) !== 0) names.push("FIN");
  if ((value & 2) !== 0) names.push("SYN");
  if ((value & 4) !== 0) names.push("RST");
  if ((value & 8) !== 0) names.push("PSH");
  if ((value & 16) !== 0) names.push("ACK");
  return names.length === 0 ? "none" : names.join("+");
}

function isSynAck(frame) {
  if (frame.length < 54 || frame[12] !== 0x08 || frame[13] !== 0x00 || frame[23] !== 6) {
    return false;
  }
  const flags = frame[47] ?? 0;
  return (flags & 0x12) === 0x12 && (flags & 0x04) === 0;
}

function isSynOnly(frame) {
  if (frame.length < 54 || frame[12] !== 0x08 || frame[13] !== 0x00 || frame[23] !== 6) {
    return false;
  }
  return (frame[47] ?? 0) === 2;
}

function describe(frame) {
  if (frame.length >= 42 && frame[12] === 0x08 && frame[13] === 0x06) {
    const op = (frame[20] << 8) | frame[21];
    const senderMac = Array.from(frame.subarray(22, 28), hexByte).join(":");
    const senderIp = ipText(frame, 28);
    const targetIp = ipText(frame, 38);
    return op === 1 ? `ARP 请求 ${senderIp} 问 ${targetIp}，源 MAC ${senderMac}` : `ARP 应答 ${senderIp} -> ${senderMac}`;
  }
  if (frame.length >= 34 && frame[12] === 0x08 && frame[13] === 0x00 && frame[23] === 1) {
    const total = (frame[16] << 8) | frame[17];
    const icmpLen = total - 20;
    const kind = frame[34] === 8 ? "请求" : frame[34] === 0 ? "应答" : `类型 ${frame[34]}`;
    const sum = frame.length >= 34 + icmpLen ? sumWords(frame, 34, icmpLen) : -1;
    return `ICMP echo ${kind} 校验和${sum === 0xffff ? "通过" : "失败"}`;
  }
  if (frame.length >= 42 && frame[12] === 0x08 && frame[13] === 0x00 && frame[23] === 17) {
    const udpLen = ((frame[38] << 8) | frame[39]) - 8;
    const payload = Buffer.from(frame.subarray(42, 42 + Math.max(0, udpLen))).toString("utf8");
    return `UDP ${((frame[34] << 8) | frame[35])} -> ${((frame[36] << 8) | frame[37])} 「${payload}」`;
  }
  if (frame.length >= 54 && frame[12] === 0x08 && frame[13] === 0x00 && frame[23] === 6) {
    const seq = (frame[38] << 24) | (frame[39] << 16) | (frame[40] << 8) | frame[41];
    const ack = (frame[42] << 24) | (frame[43] << 16) | (frame[44] << 8) | frame[45];
    const header = ((frame[46] ?? 0) >> 4) * 4;
    const payload = frame.length - (34 + header);
    return `TCP ${((frame[34] << 8) | frame[35])} -> ${((frame[36] << 8) | frame[37])} ${tcpFlags(frame[47] ?? 0)} seq ${seq >>> 0} ack ${ack >>> 0} 载荷 ${payload}`;
  }
  return `帧 ${frame.length} 八位组`;
}

function rpc(socket, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener("message", onMessage);
      reject(new Error("网卡应答超时"));
    }, 5000);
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
      reject(new Error("连不上虚拟交换机"));
    }, 5000);
    socket.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("虚拟交换机握手失败"));
    });
  });
}

async function nic(side, opcode, payload) {
  const message = new Uint8Array(1 + payload.length);
  message[0] = opcode;
  message.set(payload, 1);
  const reply = await rpc(side.socket, message);
  if (reply.length < 1) {
    fail(`${side.name} 收到空应答`);
  }
  return reply;
}

function makeSide(name, memory, socket) {
  return {
    name,
    memory,
    socket,
    port: makePort(memory),
    state: freshNativeState(entryBit),
    halted: false,
    configs: [],
    syn: 0,
    synAck: 0,
  };
}

async function handleSvc(side, service) {
  const memory = side.memory;
  if (service === 5n) {
    return 2n;
  }
  if (service === 65n) {
    return homeBit;
  }
  if (service === 41n) {
    const reply = await nic(side, 0, new Uint8Array());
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
      const word = readI64(memory, homeBit + 128n);
      const op = Number(word & 255n);
      const mode = Number((word >> 8n) & 255n);
      if (op !== 1) {
        return 7n;
      }
      if (mode === 2) {
        text = "virtual";
      } else if (mode === 0) {
        text = "loopback";
      } else if (mode === 1) {
        const a = Number((word >> 16n) & 255n);
        const b = Number((word >> 24n) & 255n);
        const c = Number((word >> 32n) & 255n);
        const d = Number((word >> 40n) & 255n);
        const port = Number(((word >> 48n) & 255n) * 256n + ((word >> 56n) & 255n));
        text = `udp:${a}.${b}.${c}.${d}:${port}`;
      } else {
        return 7n;
      }
    }
    side.configs.push(text);
    const reply = await nic(side, 3, Buffer.from(text));
    return BigInt(reply[0] ?? 7);
  }
  if (service === 42n) {
    const length = readI64(memory, homeBit + 128n);
    const address = readI64(memory, homeBit + 192n);
    if (length < 1n || length > 262144n || address < 0n) {
      return -7n;
    }
    const frame = readBytes(memory, address, length);
    if (isSynOnly(frame)) {
      side.syn += 1;
    }
    if (isSynAck(frame)) {
      side.synAck += 1;
    }
    if (side.dropSynAck && isSynAck(frame)) {
      side.dropSynAck = false;
      side.dropped = frame;
      return 0n;
    }
    const reply = await nic(side, 1, frame);
    const status = reply[0] ?? 5;
    if (status === 0) {
      side.sent.push(frame);
      return 0n;
    }
    return -BigInt(status);
  }
  if (service === 43n) {
    const capacity = readI64(memory, homeBit + 128n);
    const address = readI64(memory, homeBit + 192n);
    if (capacity < 0n || capacity > 262144n || address < 0n) {
      return -7n;
    }
    const reply = await nic(side, 2, new Uint8Array());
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
    return "yield";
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
  fail(`${side.name} 未实现的逃逸 ${escape.opcode}`);
}

async function slice(side, limit = sliceSteps) {
  let steps = 0;
  while (steps < limit) {
    steps += 1;
    let outcome;
    try {
      outcome = stepNative(side.state, side.port);
    } catch (error) {
      const detail = nativeFaultDetail();
      fail(`${side.name} 执行异常 rip=${side.state.rip.toString()} ${detail} ${error instanceof Error ? error.message : ""}`);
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
      fail(`${side.name} 停在 ${String(outcome)} rip=${side.state.rip.toString()} ${nativeFaultDetail()}`);
    }
    if (outcome.kind !== "escape") {
      fail(`${side.name} 未知停止`);
    }
    const action = await handleEscape(side, outcome);
    side.state.rip = outcome.next;
    if (action === "yield") {
      return;
    }
  }
  fail(`${side.name} 单轮指令过多 rip=${side.state.rip.toString()}`);
}

async function runBare(file) {
  const memory = loadImage(file);
  const side = {
    name: path.basename(file),
    memory,
    socket: null,
    port: makePort(memory),
    state: freshNativeState(entryBit),
    halted: false,
    configs: [],
    syn: 0,
    synAck: 0,
    sent: [],
    received: [],
    dropSynAck: false,
  };
  let rounds = 0;
  while (!side.halted) {
    await slice(side, 80_000_000);
    rounds += 1;
    if (rounds > roundLimit) {
      fail(`${side.name} 没有停机`);
    }
  }
  return side.rax ?? 0n;
}

function expect(condition, message) {
  if (!condition) {
    fail(message);
  }
}

function findText(frames, text) {
  const needle = Buffer.from(text);
  return frames.some((frame) => Buffer.from(frame).includes(needle));
}

async function main() {
  const tcpcheck = await compile("tcpcheck", [path.join(repo, "Driver/Nic/tcpcheck.obr"), tcp, net, niclib, proc]);
  const httpcheck = await compile("httpcheck", [path.join(repo, "Driver/Nic/httpcheck.obr"), http]);
  const httpreqcheck = await compile("httpreqcheck", [
    path.join(repo, "Driver/Nic/httpreqcheck.obr"),
    httpreq,
    http,
    tcp,
    net,
    niclib,
    proc,
  ]);
  const tcpResult = await runBare(tcpcheck);
  const httpResult = await runBare(httpcheck);
  const reqResult = await runBare(httpreqcheck);
  expect(tcpResult === 0n, `tcpcheck rax ${tcpResult}`);
  expect(httpResult === 0n, `httpcheck rax ${httpResult}`);
  expect(reqResult === 0n, `httpreqcheck rax ${reqResult}`);
  console.log("离线夹具 tcpcheck/httpcheck/httpreqcheck 的 rax 都是 0");

  const clientImage = await compile("segment-client", [
    path.join(repo, "Driver/Nic/segment-client.obr"),
    net,
    tcp,
    http,
    httpreq,
    niclib,
    proc,
  ]);
  const peerImage = await compile("segment-peer", [
    path.join(repo, "Driver/Nic/segment-peer.obr"),
    net,
    tcp,
    niclib,
    proc,
  ]);

  const serverLog = [];
  const server = spawn(nicBin, ["--addr", "127.0.0.1:18766", "--wire", "virtual"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const waitReady = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("虚拟交换机没有起来")), 5000);
    const take = (chunk) => {
      const text = chunk.toString();
      serverLog.push(text);
      if (text.includes("ZNC1 NIC")) {
        clearTimeout(timer);
        resolve();
      }
    };
    server.stdout.on("data", take);
    server.stderr.on("data", take);
    server.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`虚拟交换机退出 ${code}`));
    });
  });
  try {
    await waitReady;
    const left = await openSocket("ws://127.0.0.1:18766/nic");
    const right = await openSocket("ws://127.0.0.1:18766/nic");
    const client = makeSide("客户", loadImage(clientImage), left);
    const peer = makeSide("对端", loadImage(peerImage), right);
    client.sent = [];
    client.received = [];
    peer.sent = [];
    peer.received = [];
    client.dropSynAck = false;
    peer.dropSynAck = true;
    peer.dropped = null;
    let rounds = 0;
    while (!client.halted || !peer.halted) {
      if (!client.halted) {
        await slice(client);
      }
      if (!peer.halted) {
        await slice(peer);
      }
      rounds += 1;
      if (rounds > roundLimit) {
        fail(`交换没有结束 客户阶段 ${guestWord(client.memory, 0)} 对端阶段 ${guestWord(peer.memory, 0)}`);
      }
    }
    left.close();
    right.close();

    const clientCode = guestWord(client.memory, 0);
    const peerCode = guestWord(peer.memory, 0);
    const mac = guestWord(client.memory, 1);
    const lines = [];
    lines.push("虚拟段 lab：两个端口都配置成 virtual:lab，帧经 zeros-nic 的 VirtualSwitch 交换。");
    lines.push(`客户配置 ${client.configs.join("，")}；对端配置 ${peer.configs.join("，")}`);
    lines.push(`ARP 10.0.0.1 -> ${macText(mac)}`);
    lines.push(`坏校验的 ICMP 被计为成功的次数 ${guestWord(client.memory, 2)}`);
    lines.push(`校验和正确的 ICMP 应答 ${guestWord(client.memory, 3)}`);
    lines.push(`UDP 收回 ${guestWord(client.memory, 4)} 八位组，字节相同 ${guestWord(client.memory, 5)}`);
    lines.push(`RST 的 connect 结果 ${guestWord(client.memory, 6)}`);
    lines.push(
      `TCP 连接 ${guestWord(client.memory, 7)} send ${guestWord(client.memory, 8)} recv ${guestWord(client.memory, 9)} 字节相同 ${guestWord(client.memory, 10)} close ${guestWord(client.memory, 11)}`,
    );
    lines.push(`HTTP 状态码 ${guestWord(client.memory, 12)} close ${guestWord(client.memory, 13)}`);
    lines.push(`10.0.0.9 的 ARP 结果 ${guestWord(client.memory, 14)}`);
    lines.push(`客户 SYN ${client.syn} 次，对端 SYN+ACK ${peer.synAck} 次，丢掉的 SYN+ACK ${peer.dropped === null ? 0 : 1} 次`);
    lines.push(`客户 rax ${client.rax} 阶段 ${clientCode}；对端 rax ${peer.rax} 阶段 ${peerCode}`);
    lines.push("交进交换机的帧：");
    for (const frame of client.sent) {
      lines.push(`  客户发出 ${describe(frame)}`);
    }
    if (peer.dropped !== null) {
      lines.push(`  对端发出后被丢掉 ${describe(peer.dropped)}`);
    }
    for (const frame of peer.sent) {
      lines.push(`  对端发出 ${describe(frame)}`);
    }
    console.log(lines.join("\n"));
    console.log("交换机日志：");
    console.log(serverLog.join("").trim());

    expect(clientCode === 0n && client.rax === 0n, `客户没有走完 ${clientCode} rax ${client.rax}`);
    expect(peerCode === 0n && peer.rax === 0n, `对端没有走完 ${peerCode} rax ${peer.rax}`);
    expect(mac === 35184372088833n, `ARP MAC ${macText(mac)}`);
    expect(guestWord(client.memory, 2) === 0n, "坏校验被当成了成功");
    expect(guestWord(client.memory, 3) === 1n, "正确的 ICMP 没有应答");
    expect(guestWord(client.memory, 4) === 7n && guestWord(client.memory, 5) === 1n, "UDP 字节没有对上");
    expect(guestWord(client.memory, 6) === -5n, "RST 没有失败");
    expect(guestWord(client.memory, 8) === 0n && guestWord(client.memory, 9) === 4n, "TCP 数据没有按序送到");
    expect(guestWord(client.memory, 10) === 1n && guestWord(client.memory, 11) === 0n, "TCP 字节或 FIN 没有完成");
    expect(guestWord(client.memory, 12) === 200n && guestWord(client.memory, 13) === 0n, "HTTP 状态码没有解析到");
    expect(guestWord(client.memory, 14) === 4n, "超时没有失败");
    expect(guestWord(peer.memory, 1) === 2n && guestWord(peer.memory, 2) === 1n, "对端没有答完 ARP/ICMP/UDP");
    expect(guestWord(peer.memory, 6) === 1n && guestWord(peer.memory, 11) === 1n, "对端没有对上数据或 GET");
    expect(client.configs.includes("virtual:lab") && peer.configs.includes("virtual:lab"), "两端不在 virtual:lab");
    expect(client.syn >= 2 && peer.synAck >= 2 && peer.dropped !== null, "没有观察到 SYN 重传");
    const delivered = [...client.sent, ...peer.sent];
    const badIcmp = delivered.filter((frame) => describe(frame).includes("ICMP echo 应答 校验和失败"));
    const goodIcmp = delivered.filter((frame) => describe(frame).includes("ICMP echo 应答 校验和通过"));
    expect(badIcmp.length === 1 && goodIcmp.length === 1, "线上的 ICMP 应答数量不对");
    expect(findText(delivered, "netecho"), "线上没有 UDP 载荷");
    expect(findText(delivered, "HTTP/1.1 200 OK"), "线上没有 HTTP 响应");
    expect(delivered.some((frame) => frame.length >= 54 && frame[23] === 6 && ((frame[47] ?? 0) & 1) !== 0), "线上没有 FIN");
    expect(delivered.some((frame) => frame.length >= 54 && frame[23] === 6 && ((frame[47] ?? 0) & 4) !== 0), "线上没有 RST");
    console.log("五项和失败路径都在这条虚拟段上发生过。");
  } finally {
    server.kill("SIGTERM");
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
