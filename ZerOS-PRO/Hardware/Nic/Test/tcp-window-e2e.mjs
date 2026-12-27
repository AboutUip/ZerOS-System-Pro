/* F2 live TCP E2E over real compiled Obr guest images and a deterministic
   virtual Ethernet link. Covers MSS negotiation, narrow/wide windows,
   pipelined send + cumulative ACK, delayed ACK, controlled 0/20/80 ms RTT
   RTO deadlines, fast retransmit, timeout retransmit, zero-window probes,
   and a single IPv4 TCP frame larger than the old 4200-byte receive cap.
   Run: npx --yes tsx ZerOS-PRO/Hardware/Nic/Test/tcp-window-e2e.mjs */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ZerOS as NativeRoot } from "../../Cpu/Native/NativeRun.ts";
import { ZerOS as StateRoot } from "../../Cpu/Structure/NativeState.ts";
import { ZerOS as ChecksumRoot } from "../../Memory/Checksum.ts";

const stepNative = NativeRoot.Hardware.Cpu.stepNative;
const runNativeFast = NativeRoot.Hardware.Cpu.runNativeFast;
const nativeFaultDetail = NativeRoot.Hardware.Cpu.nativeFaultDetail;
const freshNativeState = StateRoot.Hardware.Cpu.freshNativeState;
const sum16Octets = ChecksumRoot.Hardware.Memory.sum16Octets;

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const obrc = path.join(repo, "Compiler/ObrCompiler/obrc");
const includes = [
  path.join(repo, "Driver/Nic"),
  path.join(repo, "ZerOS-PRO/Hardware/Memory"),
  path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
  path.join(repo, "Compiler/ObrCompiler/lib"),
];
const proc = path.join(repo, "Compiler/ObrCompiler/lib/obr/proc/proc.obr");
const niclib = path.join(repo, "Driver/Nic/niclib.obr");
const net = path.join(repo, "Driver/Nic/net.obr");
const tcp = path.join(repo, "Driver/Nic/tcp.obr");
const scratch = mkdtempSync(path.join(repo, "dev", "tmp", "tcp-window-"));

const homeBit = 16777216n;
/* Keep the send payload clear of the legacy image, argv/env, stack/static,
   heap and the TCP receive rings/maps (which start at home + 1 MiB). */
const payloadAt = 37748736n;
const statsAt = 649984n;
const resultAt = 65536n;
const entryBit = 96n;
const bufferBytes = 20_000_000;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;

const clientMac = 2199023255553n; // 02:00:00:00:00:01
const peerMac = 35184372088833n; // 20:00:00:00:00:01
const clientIp = 167772162; // 10.0.0.2
const peerIp = 167772161; // 10.0.0.1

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

function resultWord(side, index) {
  return readI64(side.memory, homeBit + resultAt + BigInt(index) * 64n);
}

function statWord(side, index) {
  return readI64(side.memory, homeBit + statsAt + BigInt(index) * 64n);
}

function compile(name, source) {
  const sourcePath = path.join(scratch, `${name}.obr`);
  const output = path.join(scratch, name);
  writeFileSync(sourcePath, source, "utf8");
  const args = [sourcePath, tcp, net, niclib, proc, "--legacy", ...includes.flatMap((dir) => ["-I", dir]), "-o", output];
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) {
    fail(`${name} compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return output;
}

function clientSource(options) {
  return `import net;
import tcp;
import memory;
const long Home = 16777216L;
const long PayloadAt = ${payloadAt}L;
const long StatsAt = 649984L;
deRfun put(long index, long value): void { memory::store64(value, Home + 65536L + index * 64L); }
deRfun main(): int {
  long home = Home;
  if (tcp::setOptions(home, ${options.window}, ${options.mss}) != 0L) { put(0L, -100L); return 1; }
  if (tcp::setTiming(home, ${options.initialRto}, ${options.minRto}, ${options.maxRto}, ${options.delayedAck}, ${options.maxRetransmits}) != 0L) { put(0L, -101L); return 1; }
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
  long conn = tcp::connect(home, cfg, 167772161L, 7000L, ${options.connectMs});
  put(1L, conn);
  if (conn < 0L) { return 3; }
  long sent = tcp::send(home, conn, home + PayloadAt, ${options.payload});
  put(2L, sent);
  if (tcp::stats(home, conn, home + StatsAt) != 0L) { return 4; }
  return sent == 0L ? 0 : 5;
}
`;
}

function serverSource(options) {
  return `import net;
import tcp;
import memory;
const long Home = 16777216L;
const long StatsAt = 649984L;
const long DeliveryAt = 262144L;
const long Expect = ${options.payload}L;
const long AfterWait = ${options.afterWait ?? 0}L;
deRfun put(long index, long value): void { memory::store64(value, Home + 65536L + index * 64L); }
deRfun octet(long address): long { return memory::loadOctet(address) & 255L; }
deRfun main(): int {
  long home = Home;
  if (tcp::setOptions(home, ${options.window}, ${options.mss}) != 0L) { put(0L, -100L); return 1; }
  if (tcp::setTiming(home, ${options.initialRto}, ${options.minRto}, ${options.maxRto}, ${options.delayedAck}, ${options.maxRetransmits}) != 0L) { put(0L, -101L); return 1; }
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
  long conn = tcp::accept(home, cfg, 7000L, ${options.acceptMs});
  put(1L, conn);
  if (conn < 0L) { return 3; }
  long got = 0L;
  long ok = 1L;
  while (got < Expect) {
    long n = tcp::recv(home, conn, ${options.recvMs});
    if (n <= 0L) { put(4L, n); return 4; }
    long at = 0L;
    while (at < n) {
      if (got >= Expect) { ok = 0L; }
      if (got < Expect) {
        long want = (got * 3L + 7L) % 256L;
        if (octet(home + DeliveryAt + at * 8L) != want) { ok = 0L; }
        got = got + 1L;
      }
      at = at + 1L;
    }
  }
  put(2L, got);
  put(3L, ok);
  if (AfterWait > 0L) {
    long more = tcp::recv(home, conn, AfterWait);
    put(5L, more);
  }
  if (tcp::stats(home, conn, home + StatsAt) != 0L) { return 5; }
  return ok == 1L ? 0 : 6;
}
`;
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
    codeBuffer: memory,
    codeBaseBit: 0,
    codeGeneration: 1,
    codeExecutable: true,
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
  };
}

function makeGuest(name, file) {
  const memory = loadImage(file);
  return {
    name,
    script: false,
    memory,
    socket: null,
    port: makePort(memory),
    state: freshNativeState(entryBit),
    halted: false,
    rax: 0n,
    waiting: false,
    wakeAt: 0,
    rxQueue: [],
    pendingWaitMs: 0,
  };
}

function makeNet(oneWayMs = 0) {
  return {
    now: 0,
    oneWayMs,
    order: 0,
    timers: [],
    nodes: [],
    frames: [],
    drops: [],
    dropOnce: null,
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

function sendFromGuest(net, from, frame) {
  const copy = Uint8Array.from(frame);
  net.frames.push({ from: from.name, to: (net.nodes.find((node) => node !== from) ?? {}).name ?? "", frame: copy, at: net.now });
  if (net.dropOnce !== null && !net.dropOnce.done && net.dropOnce.from === from.name && net.dropOnce.test(copy)) {
    net.dropOnce.done = true;
    net.drops.push({ from: from.name, frame: copy, at: net.now });
    return;
  }
  const dest = net.nodes.find((node) => node !== from);
  if (dest === undefined) return;
  const arp = parseArp(copy);
  if (!dest.script && arp !== null && arp.op === 1 && arp.targetIp === peerIp) {
    scheduleToGuest(net, from, buildArpReply(clientMac, clientIp), net.now + net.oneWayMs * 2);
    return;
  }
  const at = net.now + net.oneWayMs;
  if (dest.script) {
    net.timers.push({
      at,
      order: net.order,
      run: () => dest.onFrame(copy, at),
    });
    net.order += 1;
  } else {
    scheduleToGuest(net, dest, copy, at);
  }
}

function sendFromScript(net, from, frame, atTime) {
  const copy = Uint8Array.from(frame);
  const dest = net.nodes.find((node) => node !== from);
  net.frames.push({ from: from.name, to: dest?.name ?? "", frame: copy, at: net.now });
  if (dest === undefined || dest.script) return;
  scheduleToGuest(net, dest, copy, atTime);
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

async function handleSvc(net, side, service) {
  const memory = side.memory;
  if (service === 5n) return 2n;
  if (service === 30n) {
    writeI64(memory, homeBit + 128n, BigInt(net.now));
    return 0n;
  }
  if (service === 65n) return homeBit;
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
    const frame = readBytes(memory, address, Number(length));
    sendFromGuest(net, side, frame);
    return 0n;
  }
  if (service === 43n) {
    const capacity = readI64(memory, homeBit + 128n);
    const address = readI64(memory, homeBit + 192n);
    if (capacity < 0n || capacity > 262144n || address < 0n) return -7n;
    while (side.rxQueue.length > 0 && side.rxQueue[0].at <= net.now) {
      const item = side.rxQueue.shift();
      if (item.frame.length > Number(capacity)) return -4n;
      writeBytes(memory, address, item.frame);
      return BigInt(item.frame.length);
    }
    const waitRaw = Number(readI64(memory, homeBit + 384n));
    side.pendingWaitMs = Number.isFinite(waitRaw) && waitRaw > 0 ? waitRaw : 0;
    return -1n;
  }
  fail(`${side.name} unimplemented service ${service}`);
}

async function handleEscape(net, side, escape) {
  const regs = escape.regs;
  if (escape.opcode === 1) {
    side.state.reg[regs[0]] = 0n;
    return "cont";
  }
  if (escape.opcode === 5) {
    const service = signed(side.state.reg[regs[1]] ?? 0n);
    const result = await handleSvc(net, side, service);
    side.state.reg[regs[0]] = result;
    if (service === 43n && result === -1n) {
      const waitMs = side.pendingWaitMs ?? 0;
      side.pendingWaitMs = 0;
      if (waitMs > 0) {
        side.waiting = true;
        side.wakeAt = net.now + waitMs;
        if (side.rxQueue.length > 0 && side.rxQueue[0].at < side.wakeAt) {
          side.wakeAt = Math.max(net.now, side.rxQueue[0].at);
        }
      }
      return "yield";
    }
    return "cont";
  }
  if (escape.opcode === 11) {
    const seat = signed(side.state.reg[regs[1]] ?? 0n);
    const field = signed(side.state.reg[regs[2]] ?? 0n);
    side.state.reg[regs[0]] = seat === 1n && field === 8n ? homeBit : 0n;
    return "cont";
  }
  if (escape.opcode === 27) {
    const ms = Number(signed(side.state.reg[regs[0]] ?? 0n));
    const wait = Math.max(0, Math.min(1000, Number.isFinite(ms) ? ms : 0));
    side.waiting = true;
    side.wakeAt = net.now + wait;
    return "yield";
  }
  fail(`${side.name} unimplemented escape opcode ${escape.opcode}`);
}

function preparePayload(guest, length) {
  const at = Number((homeBit + payloadAt) / 8n);
  for (let index = 0; index < length; index += 1) {
    guest.memory[at + index] = (index * 3 + 7) & 255;
  }
}

async function slice(net, side, limit = 50_000_000) {
  let steps = 0;
  while (steps < limit) {
    let outcome;
    try {
      const fast = runNativeFast(side.state, side.port, limit - steps);
      if (fast.steps > 0) {
        steps += fast.steps;
        if (fast.kind === "cont") continue;
        if (fast.kind === "halt") {
          side.halted = true;
          side.rax = signed(side.state.reg[0] ?? 0n);
          return;
        }
      }
      steps += 1;
      outcome = stepNative(side.state, side.port);
    } catch (error) {
      fail(`${side.name} fault rip=${side.state.rip.toString()} ${nativeFaultDetail()} ${error instanceof Error ? error.message : ""}`);
    }
    if (outcome === "cont") continue;
    if (outcome === "halt") {
      side.halted = true;
      side.rax = signed(side.state.reg[0] ?? 0n);
      return;
    }
    if (outcome === "fault" || outcome === "syscall" || typeof outcome === "string") {
      fail(`${side.name} stopped ${String(outcome)} rip=${side.state.rip.toString()} ${nativeFaultDetail()}`);
    }
    if (outcome.kind !== "escape") fail(`${side.name} unknown stop`);
    const action = await handleEscape(net, side, outcome);
    side.state.rip = outcome.next;
    if (action === "yield") return;
  }
  fail(`${side.name} too many instructions rip=${side.state.rip.toString()} now=${net.now} wait=${side.waiting}:${side.wakeAt} rx=${side.rxQueue.length} regs=${side.state.reg.slice(0, 8).map((v) => v.toString()).join(",")}`);
}

async function runNet(net) {
  let guard = 0;
  while (true) {
    const guests = net.nodes.filter((node) => !node.script);
    if (guests.every((guest) => guest.halted)) return;
    while (fireDueTimer(net)) {
      guard += 1;
      if (guard > 500000) fail("net timer guard");
    }
    for (const guest of guests) {
      if (guest.halted) continue;
      if (!guest.waiting || guest.wakeAt <= net.now) {
        guest.waiting = false;
        await slice(net, guest);
        guard += 1;
        if (guard > 500000) fail("net slice guard");
      }
    }
    while (fireDueTimer(net)) {
      guard += 1;
      if (guard > 500000) fail("net timer guard 2");
    }
    if (guests.every((guest) => guest.halted)) return;
    const runnable = guests.some((guest) => !guest.halted && (!guest.waiting || guest.wakeAt <= net.now));
    if (runnable) continue;
    let next = Number.POSITIVE_INFINITY;
    for (const guest of guests) {
      if (!guest.halted && guest.waiting && guest.wakeAt < next) next = guest.wakeAt;
      if (guest.rxQueue.length > 0 && guest.rxQueue[0].at < next) next = guest.rxQueue[0].at;
    }
    for (const timer of net.timers) {
      if (timer.at < next) next = timer.at;
    }
    if (!Number.isFinite(next)) {
      fail(`virtual time deadlock now=${net.now} guests=${guests.map((guest) => `${guest.name}:halt=${guest.halted},wait=${guest.waiting},wake=${guest.wakeAt}`).join(";")}`);
    }
    net.now = Math.max(net.now, next);
  }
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

function sumBytes(bytes, offset, length, acc = 0) {
  let sum = acc;
  let index = 0;
  while (index + 1 < length) {
    sum += get16(bytes, offset + index);
    index += 2;
  }
  if (index < length) sum += (bytes[offset + index] ?? 0) << 8;
  return sum;
}

function buildTcpFrame(fields) {
  const option = (fields.flags & 2) !== 0 && fields.mss !== undefined ? 4 : 0;
  const payload = fields.payload ?? new Uint8Array(0);
  const length = payload.length;
  const tcpLength = 20 + option + length;
  const ipTotal = 20 + tcpLength;
  const frame = new Uint8Array(Math.max(60, 14 + ipTotal));
  putMac(frame, 0, fields.dstMac);
  putMac(frame, 6, fields.srcMac);
  put16(frame, 12, 0x0800);
  put8(frame, 14, 69);
  put8(frame, 15, 0);
  put16(frame, 16, ipTotal);
  put16(frame, 18, fields.ident & 0xffff);
  put16(frame, 20, 0x4000);
  put8(frame, 22, 64);
  put8(frame, 23, 6);
  put16(frame, 24, 0);
  put32(frame, 26, fields.srcIp);
  put32(frame, 30, fields.dstIp);
  put16(frame, 24, fold16(sumBytes(frame, 14, 20, 0)) ^ 0xffff);
  put16(frame, 34, fields.srcPort);
  put16(frame, 36, fields.dstPort);
  put32(frame, 38, fields.seq >>> 0);
  put32(frame, 42, fields.ack >>> 0);
  put8(frame, 46, (5 + option / 4) * 16);
  put8(frame, 47, fields.flags);
  put16(frame, 48, fields.window ?? 0);
  put16(frame, 50, 0);
  put16(frame, 52, 0);
  if (option === 4) {
    put8(frame, 54, 2);
    put8(frame, 55, 4);
    put16(frame, 56, fields.mss);
  }
  frame.set(payload, 54 + option);
  let pseudo = 0;
  pseudo = fold16(pseudo + ((fields.srcIp >>> 16) & 0xffff));
  pseudo = fold16(pseudo + (fields.srcIp & 0xffff));
  pseudo = fold16(pseudo + ((fields.dstIp >>> 16) & 0xffff));
  pseudo = fold16(pseudo + (fields.dstIp & 0xffff));
  pseudo = fold16(pseudo + 6 + tcpLength);
  let sum = sumBytes(frame, 34, tcpLength, pseudo);
  sum = fold16(sum);
  let checksum = (~sum) & 0xffff;
  if (checksum === 0) checksum = 0xffff;
  put16(frame, 50, checksum);
  return frame;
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

function parseTcp(frame) {
  if (frame.length < 54 || get16(frame, 12) !== 0x0800 || frame[23] !== 6) return null;
  const total = get16(frame, 16);
  const header = ((frame[46] ?? 0) >> 4) * 4;
  if (header < 20 || total < 20 + header || frame.length < 14 + total) return null;
  const payloadLength = total - 20 - header;
  let mss = null;
  let wscale = null;
  let option = 20;
  while (option < header) {
    const kind = frame[34 + option] ?? 0;
    if (kind === 0) break;
    if (kind === 1) {
      option += 1;
      continue;
    }
    if (option + 1 >= header) break;
    const length = frame[34 + option + 1] ?? 0;
    if (length < 2 || option + length > header) break;
    if (kind === 2 && length === 4) mss = get16(frame, 34 + option + 2);
    if (kind === 3 && length === 3) wscale = frame[34 + option + 2] ?? 0;
    option += length;
  }
  return {
    srcMac: frame.subarray(6, 12),
    srcPort: get16(frame, 34),
    dstPort: get16(frame, 36),
    seq: get32(frame, 38),
    ack: get32(frame, 42),
    flags: frame[47] ?? 0,
    window: get16(frame, 48),
    mss,
    wscale,
    payload: Uint8Array.from(frame.subarray(34 + header, 34 + header + payloadLength)),
  };
}

function parseArp(frame) {
  if (frame.length < 42 || get16(frame, 12) !== 0x0806) return null;
  return {
    op: get16(frame, 20),
    senderMac: frame.subarray(22, 28),
    senderIp: get32(frame, 28),
    targetIp: get32(frame, 38),
  };
}

function clientDataFrames(net, from) {
  const out = [];
  for (const entry of net.frames) {
    if (entry.from !== from) continue;
    const tcpInfo = parseTcp(entry.frame);
    if (tcpInfo !== null && tcpInfo.payload.length > 0) out.push({ at: entry.at, info: tcpInfo, frame: entry.frame });
  }
  return out;
}

function expect(condition, message) {
  if (!condition) fail(message);
}

function baseOptions(overrides = {}) {
  return {
    window: 16384,
    mss: 1460,
    initialRto: 1000,
    minRto: 200,
    maxRto: 60000,
    delayedAck: 40,
    maxRetransmits: 8,
    payload: 100,
    connectMs: 5000,
    acceptMs: 5000,
    recvMs: 3000,
    afterWait: 0,
    ...overrides,
  };
}

async function runPair(name, clientOptions, serverOptions, oneWayMs, configure = () => {}) {
  const clientFile = compile(`${name}-client`, clientSource(clientOptions));
  const serverFile = compile(`${name}-server`, serverSource(serverOptions));
  const net = makeNet(oneWayMs);
  const client = makeGuest("client", clientFile);
  const server = makeGuest("server", serverFile);
  preparePayload(client, clientOptions.payload);
  net.nodes.push(client, server);
  configure(net, client, server);
  await runNet(net);
  return { net, client, server, clientOptions, serverOptions };
}

async function testWide() {
  const options = baseOptions({ payload: 2048, mss: 256, window: 16384 });
  const { net, client, server } = await runPair("wide", options, options, 0);
  expect(client.rax === 0n && resultWord(client, 2) === 0n, `wide client send ${resultWord(client, 2)} rax ${client.rax}`);
  expect(server.rax === 0n && resultWord(server, 2) === 2048n && resultWord(server, 3) === 1n, `wide server got ${resultWord(server, 2)} ok ${resultWord(server, 3)} rax ${server.rax}`);
  expect(statWord(client, 10) === 0n, `wide retransmits ${statWord(client, 10)}`);
  const syn = net.frames.find((entry) => entry.from === "client" && ((entry.frame[47] ?? 0) & 0x12) === 0x02);
  const synAck = net.frames.find((entry) => entry.from === "server" && ((entry.frame[47] ?? 0) & 0x12) === 0x12);
  expect(syn !== undefined && parseTcp(syn.frame)?.mss === 256 && parseTcp(syn.frame)?.window === 16384, "wide client SYN MSS/window");
  expect(synAck !== undefined && parseTcp(synAck.frame)?.mss === 256 && parseTcp(synAck.frame)?.window === 16384, "wide server SYN+ACK MSS/window");
  const data = clientDataFrames(net, "client");
  expect(data.length >= 8, `wide data segments ${data.length}`);
  const firstFlight = data.slice(0, 4).map((entry) => entry.info.payload.length);
  expect(JSON.stringify(firstFlight) === JSON.stringify([256, 256, 256, 256]), `wide first flight ${firstFlight.join(",")}`);
  const ackFrames = net.frames
    .filter((entry) => entry.from === "server")
    .map((entry) => parseTcp(entry.frame))
    .filter((info) => info !== null && (info.flags & 0x10) !== 0 && info.payload.length === 0);
  const maxAck = ackFrames.reduce((best, info) => Math.max(best, info.ack), 0);
  expect(maxAck >= 11097 + 512, `wide cumulative ACK ${maxAck}`);
  console.log(`wide-window: ${data.length} segments, first flight [${firstFlight.join(",")}], cumulative ack ${maxAck - 11097}, retransmits ${statWord(client, 10)}`);
}

async function testNarrow() {
  const clientOptions = baseOptions({ payload: 400, window: 16384, mss: 1460 });
  const serverOptions = baseOptions({ payload: 400, window: 137, mss: 64 });
  const { net, client, server } = await runPair("narrow", clientOptions, serverOptions, 0);
  expect(client.rax === 0n && resultWord(client, 2) === 0n, `narrow client send ${resultWord(client, 2)} rax ${client.rax}`);
  expect(server.rax === 0n && resultWord(server, 2) === 400n && resultWord(server, 3) === 1n, `narrow server got ${resultWord(server, 2)} ok ${resultWord(server, 3)} rax ${server.rax}`);
  expect(statWord(client, 13) === 64n, `narrow negotiated MSS ${statWord(client, 13)}`);
  const synAck = net.frames.find((entry) => entry.from === "server" && ((entry.frame[47] ?? 0) & 0x12) === 0x12);
  expect(synAck !== undefined && parseTcp(synAck.frame)?.mss === 64 && parseTcp(synAck.frame)?.window === 137, "narrow SYN+ACK MSS/window");
  const data = clientDataFrames(net, "client");
  const first = data.slice(0, 3).map((entry) => entry.info.payload.length);
  expect(JSON.stringify(first) === JSON.stringify([64, 64, 9]), `narrow first flight ${first.join(",")}`);
  expect(data.length >= 6, `narrow segment count ${data.length}`);
  console.log(`narrow-window: SYN+ACK window 137 mss 64, first flight [${first.join(",")}], ${data.length} data segments`);
}

async function testRtt() {
  const summary = [];
  const expected = new Map([[0, 5], [20, 60], [80, 240]]);
  for (const rtt of [0, 20, 80]) {
    const options = baseOptions({ payload: 100, window: 16384, mss: 1460, initialRto: 1000, minRto: 5, maxRto: 10000, delayedAck: 0, maxRetransmits: 8 });
    const { client, server } = await runPair(`rtt${rtt}`, options, options, rtt / 2);
    expect(client.rax === 0n && resultWord(client, 2) === 0n, `rtt ${rtt} client rax ${client.rax} send ${resultWord(client, 2)}`);
    expect(server.rax === 0n && resultWord(server, 2) === 100n && resultWord(server, 3) === 1n, `rtt ${rtt} server got ${resultWord(server, 2)} ok ${resultWord(server, 3)} rax ${server.rax}`);
    expect(statWord(client, 9) === BigInt(rtt), `rtt ${rtt} srtt ${statWord(client, 9)}`);
    expect(statWord(client, 8) === BigInt(expected.get(rtt)), `rtt ${rtt} rto ${statWord(client, 8)}`);
    expect(statWord(client, 10) === 0n, `rtt ${rtt} retransmits ${statWord(client, 10)}`);
    summary.push(`${rtt}ms:srtt=${statWord(client, 9)}:rto=${statWord(client, 8)}`);
  }
  console.log(`controlled-rtt: ${summary.join(" ")}`);
}

async function testFastRetransmit() {
  const options = baseOptions({ payload: 500, window: 16384, mss: 100, initialRto: 1000, minRto: 50, maxRto: 2000, delayedAck: 0, maxRetransmits: 8 });
  let droppedAt = -1;
  let droppedSeq = -1;
  const { net, client, server } = await runPair("fast", options, options, 10, (net) => {
    net.dropOnce = {
      from: "client",
      done: false,
      test(frame) {
        const info = parseTcp(frame);
        if (info === null || info.payload.length === 0) return false;
        droppedSeq = info.seq;
        return true;
      },
    };
  });
  expect(client.rax === 0n && resultWord(client, 2) === 0n, `fast client send ${resultWord(client, 2)} rax ${client.rax}`);
  expect(server.rax === 0n && resultWord(server, 2) === 500n && resultWord(server, 3) === 1n, `fast server got ${resultWord(server, 2)} ok ${resultWord(server, 3)} rax ${server.rax}`);
  expect(net.drops.length === 1, `fast drops ${net.drops.length}`);
  droppedAt = net.drops[0].at;
  expect(statWord(client, 10) >= 1n, `fast retransmits ${statWord(client, 10)}`);
  expect(statWord(client, 12) >= 3n, `fast dup acks ${statWord(client, 12)}`);
  const resend = clientDataFrames(net, "client").find((entry) => entry.info.seq === droppedSeq && entry.at > droppedAt);
  expect(resend !== undefined, "fast retransmit frame missing");
  const delayMs = resend.at - droppedAt;
  expect(delayMs < 200, `fast retransmit too late ${delayMs}ms`);
  console.log(`fast-retransmit: dropped seq ${droppedSeq}, dupAcks ${statWord(client, 12)}, resend after ${delayMs}ms, retransmits ${statWord(client, 10)}`);
}

async function testTimeoutRetransmit() {
  const options = baseOptions({ payload: 100, window: 16384, mss: 100, initialRto: 100, minRto: 50, maxRto: 1000, delayedAck: 0, maxRetransmits: 5 });
  let droppedSeq = -1;
  const { net, client, server } = await runPair("timeout", options, options, 10, (net) => {
    net.dropOnce = {
      from: "client",
      done: false,
      test(frame) {
        const info = parseTcp(frame);
        if (info === null || info.payload.length === 0) return false;
        droppedSeq = info.seq;
        return true;
      },
    };
  });
  expect(client.rax === 0n && resultWord(client, 2) === 0n, `timeout client send ${resultWord(client, 2)} rax ${client.rax}`);
  expect(server.rax === 0n && resultWord(server, 2) === 100n && resultWord(server, 3) === 1n, `timeout server got ${resultWord(server, 2)} ok ${resultWord(server, 3)} rax ${server.rax}`);
  expect(net.drops.length === 1, `timeout drops ${net.drops.length}`);
  const droppedAt = net.drops[0].at;
  const resend = clientDataFrames(net, "client").find((entry) => entry.info.seq === droppedSeq && entry.at > droppedAt);
  expect(resend !== undefined, "timeout retransmit frame missing");
  const delayMs = resend.at - droppedAt;
  expect(delayMs >= 100, `timeout retransmit too early ${delayMs}ms`);
  expect(statWord(client, 10) === 1n, `timeout retransmits ${statWord(client, 10)}`);
  expect(statWord(client, 12) === 0n, `timeout dup acks ${statWord(client, 12)}`);
  console.log(`timeout-retransmit: dropped seq ${droppedSeq}, resend after ${delayMs}ms, retransmits ${statWord(client, 10)}`);
}

async function testDelayedAck() {
  const clientOptions = baseOptions({ payload: 100, window: 16384, mss: 100, initialRto: 1000, minRto: 50, maxRto: 2000, delayedAck: 0, maxRetransmits: 8 });
  const serverOptions = baseOptions({ payload: 100, window: 16384, mss: 100, initialRto: 1000, minRto: 50, maxRto: 2000, delayedAck: 40, maxRetransmits: 8, afterWait: 80 });
  const { net, client, server } = await runPair("delayack", clientOptions, serverOptions, 0);
  expect(client.rax === 0n && resultWord(client, 2) === 0n, `delayack client send ${resultWord(client, 2)} rax ${client.rax}`);
  expect(server.rax === 0n && resultWord(server, 2) === 100n && resultWord(server, 3) === 1n && resultWord(server, 5) === -4n, `delayack server got ${resultWord(server, 2)} ok ${resultWord(server, 3)} after ${resultWord(server, 5)} rax ${server.rax}`);
  const dataEntry = net.frames.find((entry) => entry.from === "client" && parseTcp(entry.frame)?.payload.length === 100);
  expect(dataEntry !== undefined, "delayack data frame missing");
  const dataSeq = parseTcp(dataEntry.frame).seq;
  const ackEntry = net.frames.find((entry) => {
    if (entry.from !== "server") return false;
    const info = parseTcp(entry.frame);
    return info !== null && info.payload.length === 0 && (info.flags & 0x10) !== 0 && info.ack === ((dataSeq + 100) >>> 0);
  });
  expect(ackEntry !== undefined, "delayack ACK frame missing");
  const elapsed = ackEntry.at - dataEntry.at;
  expect(elapsed >= 40, `delayack ACK too early ${elapsed}ms`);
  expect(statWord(client, 9) === 40n, `delayack client srtt ${statWord(client, 9)}`);
  console.log(`delayed-ack: ack after ${elapsed}ms, client srtt ${statWord(client, 9)}, server wait ${resultWord(server, 5)}`);
}

async function testZeroWindowProbe() {
  const options = baseOptions({ payload: 300, window: 16384, mss: 100, initialRto: 100, minRto: 50, maxRto: 500, delayedAck: 0, maxRetransmits: 8 });
  const clientFile = compile("zerowin-client", clientSource(options));
  const net = makeNet(0);
  const client = makeGuest("client", clientFile);
  preparePayload(client, options.payload);
  let peerIss = 9000;
  let clientIss = -1;
  let clientNext = 0;
  let clientPort = 0;
  let established = false;
  let probeCount = 0;
  let opened = false;
  const received = [];
  let ident = 100;
  const peer = {
    name: "script-peer",
    script: true,
    onFrame(frame, time) {
      const arp = parseArp(frame);
      if (arp !== null) {
        if (arp.op === 1 && arp.targetIp === peerIp) {
          sendFromScript(net, peer, buildArpReply(clientMac, clientIp), time);
        }
        return;
      }
      const info = parseTcp(frame);
      if (info === null || info.dstPort !== 7000) return;
      if ((info.flags & 0x02) !== 0 && (info.flags & 0x10) === 0) {
        clientIss = info.seq;
        clientNext = (clientIss + 1) >>> 0;
        clientPort = info.srcPort;
        sendFromScript(net, peer, buildTcpFrame({
          dstMac: clientMac,
          srcMac: peerMac,
          srcIp: peerIp,
          dstIp: clientIp,
          srcPort: 7000,
          dstPort: clientPort,
          seq: peerIss,
          ack: clientNext,
          flags: 0x12,
          window: 0,
          mss: 100,
          ident: ident++,
        }), time);
        return;
      }
      if ((info.flags & 0x10) === 0) return;
      if (!established) {
        if (info.ack === ((peerIss + 1) >>> 0) && info.seq === clientNext) {
          established = true;
        }
        return;
      }
      if (info.payload.length === 1 && info.seq === clientIss) {
        probeCount += 1;
        if (probeCount >= 2) opened = true;
        sendFromScript(net, peer, buildTcpFrame({
          dstMac: clientMac,
          srcMac: peerMac,
          srcIp: peerIp,
          dstIp: clientIp,
          srcPort: 7000,
          dstPort: clientPort,
          seq: peerIss + 1,
          ack: clientNext,
          flags: 0x10,
          window: opened ? 137 : 0,
          ident: ident++,
        }), time);
        return;
      }
      if (info.payload.length > 0) {
        if (info.seq === clientNext) {
          for (const value of info.payload) received.push(value);
          clientNext = (clientNext + info.payload.length) >>> 0;
        }
        sendFromScript(net, peer, buildTcpFrame({
          dstMac: clientMac,
          srcMac: peerMac,
          srcIp: peerIp,
          dstIp: clientIp,
          srcPort: 7000,
          dstPort: clientPort,
          seq: peerIss + 1,
          ack: clientNext,
          flags: 0x10,
          window: 16384,
          ident: ident++,
        }), time);
      }
    },
  };
  net.nodes.push(client, peer);
  await runNet(net);
  expect(client.rax === 0n && resultWord(client, 2) === 0n, `zerowin client send ${resultWord(client, 2)} rax ${client.rax}`);
  expect(probeCount >= 2, `zerowin probes observed ${probeCount}`);
  expect(received.length === 300, `zerowin peer got ${received.length}`);
  for (let index = 0; index < 300; index += 1) {
    expect(received[index] === ((index * 3 + 7) & 255), `zerowin byte ${index}`);
  }
  expect(statWord(client, 11) >= 2n, `zerowin stats probes ${statWord(client, 11)}`);
  expect(statWord(client, 10) === 0n, `zerowin retransmits ${statWord(client, 10)}`);
  console.log(`zero-window: probes=${probeCount}, data=${received.length}, statsProbes=${statWord(client, 11)}, retransmits=${statWord(client, 10)}`);
}

async function testLargeSingleFrame() {
  const source = `import net;
import tcp;
import memory;
const long Home = 16777216L;
const long DeliveryAt = 262144L;
deRfun put(long index, long value): void { memory::store64(value, Home + 65536L + index * 64L); }
deRfun main(): int {
  long home = Home;
  if (tcp::setTiming(home, 1000L, 200L, 60000L, 40L, 8L) != 0L) { put(0L, -101L); return 1; }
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
  long conn = tcp::connect(home, cfg, 167772161L, 7000L, 3000L);
  put(1L, conn);
  if (conn < 0L) { return 3; }
  long got = tcp::recv(home, conn, 3000L);
  put(2L, got);
  long ok = got == 6000L ? 1L : 0L;
  long index = 0L;
  while (index < 6000L) {
    long want = (index * 3L + 7L) % 256L;
    if ((long)(memory::loadOctet(home + DeliveryAt + index * 8L) & 255L) != want) { ok = 0L; }
    index = index + 1L;
  }
  put(3L, ok);
  tcp::closeTimeout(home, conn, 0L);
  return ok == 1L ? 0 : 4;
}
`;
  const clientFile = compile("large-frame-client", source);
  const net = makeNet(0);
  const client = makeGuest("client", clientFile);
  const payload = Uint8Array.from({ length: 6000 }, (_, index) => (index * 3 + 7) & 255);
  const peerIss = 9000;
  let clientIss = -1;
  let clientNext = 0;
  let clientPort = 0;
  let established = false;
  let sentData = false;
  let ident = 200;
  const peer = {
    name: "script-peer",
    script: true,
    onFrame(frame, time) {
      const arp = parseArp(frame);
      if (arp !== null) {
        if (arp.op === 1 && arp.targetIp === peerIp) sendFromScript(net, peer, buildArpReply(clientMac, clientIp), time);
        return;
      }
      const info = parseTcp(frame);
      if (info === null || info.dstPort !== 7000) return;
      if ((info.flags & 0x02) !== 0 && (info.flags & 0x10) === 0) {
        clientIss = info.seq;
        clientNext = (clientIss + 1) >>> 0;
        clientPort = info.srcPort;
        sendFromScript(net, peer, buildTcpFrame({
          dstMac: clientMac,
          srcMac: peerMac,
          srcIp: peerIp,
          dstIp: clientIp,
          srcPort: 7000,
          dstPort: clientPort,
          seq: peerIss,
          ack: clientNext,
          flags: 0x12,
          window: 16384,
          mss: 1460,
          ident: ident++,
        }), time);
        return;
      }
      if ((info.flags & 0x10) === 0) return;
      if (!established) {
        if (info.ack === ((peerIss + 1) >>> 0) && info.seq === clientNext) {
          established = true;
          if (!sentData) {
            sentData = true;
            sendFromScript(net, peer, buildTcpFrame({
              dstMac: clientMac,
              srcMac: peerMac,
              srcIp: peerIp,
              dstIp: clientIp,
              srcPort: 7000,
              dstPort: clientPort,
              seq: peerIss + 1,
              ack: clientNext,
              flags: 0x18,
              window: 16384,
              payload,
              ident: ident++,
            }), time);
          }
        }
        return;
      }
    },
  };
  net.nodes.push(client, peer);
  await runNet(net);
  expect(client.rax === 0n, `large-frame rax ${client.rax}`);
  expect(resultWord(client, 1) === 0n, `large-frame conn ${resultWord(client, 1)}`);
  expect(resultWord(client, 2) === 6000n, `large-frame recv ${resultWord(client, 2)}`);
  expect(resultWord(client, 3) === 1n, `large-frame payload ok ${resultWord(client, 3)}`);
  const dataFrame = net.frames.find((entry) => entry.from === "script-peer" && (parseTcp(entry.frame)?.payload.length ?? 0) === 6000);
  expect(dataFrame !== undefined, "large-frame 6000-byte single segment missing");
  console.log("large-frame: accepted one 6054-byte Ethernet TCP frame with 6000-byte payload (>4200 old cap)");
}

async function testScaledBdpWindow() {
  /* 262144 B receive capability > 250000 B BDP (100 Mbit/s x 20 ms RTT):
     both sides must negotiate RFC 7323 window scaling (shift 3), advertise
     a raw unscaled SYN window, then advertise/apply scaled windows so the
     sender's peer-window grows above the 16-bit 65535 ceiling. */
  const options = baseOptions({
    payload: 100,
    window: 262144,
    mss: 1460,
    initialRto: 1000,
    minRto: 5,
    maxRto: 10000,
    delayedAck: 0,
    maxRetransmits: 8,
    recvMs: 5000,
  });
  const { net, client, server } = await runPair("scaledbdp", options, options, 10);
  expect(client.rax === 0n && resultWord(client, 2) === 0n, `scaled client send ${resultWord(client, 2)} rax ${client.rax}`);
  expect(server.rax === 0n && resultWord(server, 2) === 100n && resultWord(server, 3) === 1n, `scaled server got ${resultWord(server, 2)} ok ${resultWord(server, 3)} rax ${server.rax}`);
  expect(statWord(client, 15) === 262144n && statWord(server, 15) === 262144n, `scaled capacities ${statWord(client, 15)}/${statWord(server, 15)}`);
  expect(statWord(client, 5) > 65535n && statWord(client, 5) <= 262144n, `scaled client peer window ${statWord(client, 5)}`);
  expect(statWord(server, 5) > 65535n && statWord(server, 5) <= 262144n, `scaled server peer window ${statWord(server, 5)}`);
  expect(statWord(client, 10) === 0n && statWord(server, 10) === 0n, `scaled retransmits ${statWord(client, 10)}/${statWord(server, 10)}`);
  const syn = net.frames.find((entry) => entry.from === "client" && ((entry.frame[47] ?? 0) & 0x12) === 0x02);
  const synAck = net.frames.find((entry) => entry.from === "server" && ((entry.frame[47] ?? 0) & 0x12) === 0x12);
  const synInfo = syn === undefined ? null : parseTcp(syn.frame);
  const synAckInfo = synAck === undefined ? null : parseTcp(synAck.frame);
  expect(synInfo !== null && synInfo.wscale === 3 && synInfo.window === 65535, `scaled SYN ${JSON.stringify(synInfo && { wscale: synInfo.wscale, window: synInfo.window })}`);
  expect(synAckInfo !== null && synAckInfo.wscale === 3 && synAckInfo.window === 65535, `scaled SYN+ACK ${JSON.stringify(synAckInfo && { wscale: synAckInfo.wscale, window: synAckInfo.window })}`);
  const data = clientDataFrames(net, "client");
  expect(data.length >= 1, `scaled data segments ${data.length}`);
  expect(data.every((entry) => entry.info.window <= 65535), "scaled advertised window field must fit 16 bits");
  const serverAcks = net.frames
    .filter((entry) => entry.from === "server")
    .map((entry) => parseTcp(entry.frame))
    .filter((info) => info !== null && (info.flags & 0x10) !== 0 && info.payload.length === 0);
  const firstClientSeq = data[0]?.info.seq ?? 0;
  expect(serverAcks.some((info) => info.ack > firstClientSeq), "scaled transfer must advance cumulative ACK");
  console.log(`scaled-bdp-window: SYN scale=${synInfo.wscale}/${synAckInfo.wscale}, client peerWnd=${statWord(client, 5)}, server window field=${serverAcks[serverAcks.length - 1]?.window}, ${data.length} data segments, retransmits=${statWord(client, 10)}`);
}

async function main() {
  await testWide();
  await testNarrow();
  await testRtt();
  await testFastRetransmit();
  await testTimeoutRetransmit();
  await testDelayedAck();
  await testZeroWindowProbe();
  await testLargeSingleFrame();
  await testScaledBdpWindow();
  console.log("tcp-window-e2e: wide/narrow windows, scaled BDP window, cumulative ACK, RTT deadlines, fast/timeout retransmit, delayed ACK, zero-window probe and large single frame ok");
}

try {
  await main();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
