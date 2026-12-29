/**
 * F1 multi-queue / batch / MTU / link-loss end-to-end evidence.
 *
 * Layers exercised against a real zeros-nic.exe /nic2 server:
 *   - ZNC2 wire + NicWireSession: explicit TX/RX/stats queues, mixed sizes
 *     above external MTU, flow ordering, dual-end concurrent batches,
 *     loopback overflow/drop accounting, and a live server link-loss wake.
 *   - Obr device ring (K/Drv/nic.obr): 300-entry scalable queue, 2 MiB ring
 *     frame ceiling, full/complete/reuse, queue isolation.
 *   - Obr niccore driver -> expansion Offer/Carry/Exchange escapes ->
 *     ReferenceNicProvider -> NicRuntime -> NicWireSession -> Rust server:
 *     probe queue counts, explicit RX/TX queue selection, a 300000 B internal
 *     frame batch plus small/MTU frames, guest batch receive and order check.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { createRequire } from "node:module";

import { ZerOS as NativeRoot } from "../../Cpu/Native/NativeRun.ts";
import { ZerOS as StateRoot } from "../../Cpu/Structure/NativeState.ts";

const stepNative = NativeRoot.Hardware.Cpu.stepNative;
const nativeFaultDetail = NativeRoot.Hardware.Cpu.nativeFaultDetail;
const freshNativeState = StateRoot.Hardware.Cpu.freshNativeState;

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const toolchainRequire = createRequire(path.join(repo, "Toolchain/package.json"));
const { build } = toolchainRequire("esbuild");
const obrc = path.join(repo, "Compiler/ObrCompiler/obrc.exe");
const binaries = process.platform === "win32"
  ? [
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/x86_64-pc-windows-gnu/release/zeros-nic.exe"),
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/release/zeros-nic.exe"),
    ]
  : [
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/release/zeros-nic"),
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/x86_64-pc-windows-gnu/release/zeros-nic"),
    ];
const binary = binaries.find((candidate) => existsSync(candidate));
if (binary === undefined) fail("zeros-nic binary missing; build Server first");
if (!existsSync(obrc)) fail("obrc.exe missing");

const scratch = mkdtempSync(path.join(repo, "dev", "tmp", "f1-"));
const homeBit = 16777216n;
const resultAt = 65536n;
const entryBit = 96n;
const bufferBytes = 20_000_000;
const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;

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

function readBitBytes(memory, bit, length) {
  const at = Number(bit / 8n);
  const end = at + length;
  if (at < 0 || end > memory.length) fail(`guest read out of range ${bit.toString()} + ${length}`);
  return Uint8Array.from(memory.subarray(at, end));
}

function writeBitBytes(memory, bit, bytes) {
  const at = Number(bit / 8n);
  if (at < 0 || at + bytes.length > memory.length) fail(`guest write out of range ${bit.toString()}`);
  memory.set(bytes, at);
}

function sameBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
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

async function startServer() {
  const port = await freePort();
  const child = spawn(binary, ["--addr", `127.0.0.1:${String(port)}`, "--wire", "virtual"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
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
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`zeros-nic exited ${String(code)}: ${logs.join("")}`));
    });
  });
  return {
    port,
    child,
    url: `ws://127.0.0.1:${String(port)}/nic2`,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

/* ---- TS bundle (real runtime/session/provider) ---- */
const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Session } from "./Bootstrap/NicWireSession";
      export { ZerOS as Wire } from "./Structure/NicWire";
      export { ZerOS as Runtime } from "./Bootstrap/NicRuntime";
      export { ZerOS as Provider } from "./Provider/ReferenceNicProvider";`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Nic"),
    sourcefile: "f1-multiqueue-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { NicWireSession } = module.Session.Hardware.Nic;
const Wire = module.Wire.Hardware.Nic;
const runtime = module.Runtime.Hardware.Nic;
const Provider = module.Provider.Hardware.Nic.ReferenceNicProvider;

const config = {
  endpoint: 1n,
  generation: 1n,
  frameBytes: 1024n * 1024n,
  batchBytes: 16n * 1024n * 1024n,
  packets: 1024n,
  rxQueues: 8n,
  txQueues: 8n,
};

function makeFrame(tag, length, seedOffset = 0) {
  assert.ok(length >= 14);
  const frame = new Uint8Array(length);
  frame.fill(0xff, 0, 6);
  frame[6] = 0x02;
  frame[7] = 0x00;
  frame[8] = 0x00;
  frame[9] = 0x00;
  frame[10] = 0x00;
  frame[11] = 0x01;
  frame[12] = 0x08;
  frame[13] = 0x00;
  for (let index = 14; index < length; index += 1) {
    frame[index] = (tag * 31 + index * 17 + seedOffset) & 0xff;
  }
  return frame;
}

function flowFrame(seq, length, dstPort) {
  const frame = new Uint8Array(Math.max(54, length));
  frame[0] = 0x02;
  frame[1] = 0x00;
  frame[2] = 0x00;
  frame[3] = 0x00;
  frame[4] = 0x00;
  frame[5] = 0x01;
  frame[6] = 0x02;
  frame[7] = 0x00;
  frame[8] = 0x00;
  frame[9] = 0x00;
  frame[10] = 0x00;
  frame[11] = 0x02;
  frame[12] = 0x08;
  frame[13] = 0x00;
  frame[14] = 0x45;
  frame[23] = 6;
  frame[26] = 10;
  frame[29] = 2;
  frame[30] = 10;
  frame[33] = 1;
  frame[34] = 0x11;
  frame[35] = 0x5c;
  frame[36] = (dstPort >>> 8) & 0xff;
  frame[37] = dstPort & 0xff;
  frame[38] = (seq >>> 24) & 0xff;
  frame[39] = (seq >>> 16) & 0xff;
  frame[40] = (seq >>> 8) & 0xff;
  frame[41] = seq & 0xff;
  for (let index = 54; index < frame.length; index += 1) {
    frame[index] = (seq * 13 + index * 7) & 0xff;
  }
  return frame;
}

function fnvMix(hash, bytes) {
  let value = hash;
  for (const byte of bytes) {
    value ^= BigInt(byte);
    value = BigInt.asUintN(64, value * 0x100000001b3n);
  }
  return value;
}

/* Mirrors Rust switch::flow_hash so tests can target a specific RX queue. */
function steerQueue(frame, rxQueues) {
  let hash = 0xcbf29ce484222325n;
  if (frame.length >= 14) {
    hash = fnvMix(hash, frame.subarray(12, 14));
    if (frame[12] === 0x08 && frame[13] === 0x00 && frame.length >= 34) {
      const ihl = (frame[14] & 0x0f) * 4;
      hash = fnvMix(hash, frame.subarray(23, 24));
      hash = fnvMix(hash, frame.subarray(26, 34));
      if ((frame[23] === 6 || frame[23] === 17) && ihl >= 20 && frame.length >= 14 + ihl + 4) {
        const at = 14 + ihl;
        hash = fnvMix(hash, frame.subarray(at, at + 4));
      } else if (frame.length > 14) {
        hash = fnvMix(hash, frame.subarray(14, Math.min(frame.length, 42)));
      }
    } else {
      hash = fnvMix(hash, frame.subarray(0, Math.min(frame.length, 42)));
    }
  } else {
    hash = fnvMix(hash, frame);
  }
  return 1 + Number(hash % BigInt(rxQueues));
}

function findFlowPort(seq, length, targetQueue) {
  for (let port = 10000; port < 20000; port += 1) {
    const frame = flowFrame(seq, length, port);
    if (steerQueue(frame, 8) === targetQueue) return { frame, port };
  }
  fail(`no port targets queue ${targetQueue}`);
}

async function openPair(url) {
  const a = new NicWireSession(url, { ...config, endpoint: 11n, generation: 1n }, { timeoutMs: 5000 });
  const b = new NicWireSession(url, { ...config, endpoint: 12n, generation: 1n }, { timeoutMs: 5000 });
  await Promise.all([a.open(), b.open()]);
  return { a, b };
}

function closeSessions(...sessions) {
  for (const session of sessions) {
    try {
      session.close();
    } catch {
      /* close is idempotent enough for cleanup */
    }
  }
}

/* ---- Native Obr harness ---- */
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
      const index = bit >> 3;
      if (index < 0 || index >= memory.length) fail(`write out of range ${bit}`);
      memory[index] = value & 255;
    },
  };
}

function loadNative(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 16 || bytes[0] !== 0x5a || bytes[1] !== 0x4e || bytes[2] !== 0x42 || bytes[3] !== 0x31) {
    fail(`${file} is not a native image`);
  }
  if (bytes.length > bufferBytes) fail(`${file} too large`);
  const memory = new Uint8Array(bufferBytes);
  memory.set(bytes, 0);
  return memory;
}

function compileNative(name, sourcePath, extraSources = []) {
  const output = path.join(scratch, name);
  const includes = [
    path.join(repo, "Driver/Nic"),
    path.join(repo, "ZerOS-PRO/Kernel/Drv"),
    path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    path.join(repo, "Compiler/ObrCompiler/lib"),
  ];
  const args = [
    sourcePath,
    ...extraSources,
    ...includes.flatMap((dir) => ["-I", dir]),
    "-o",
    output,
  ];
  const result = spawnSync(obrc, args, { cwd: repo, encoding: "utf8" });
  if (result.status !== 0) {
    fail(`${name} compile failed\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  return output;
}

async function runProbe(name, image, hooks = {}) {
  const memory = loadNative(image);
  const port = makePort(memory);
  const state = freshNativeState(entryBit);
  const side = { name, memory, port, state, rax: 0n };
  let steps = 0;
  const limit = 20_000_000;

  const escapeValue = (regs, index) => {
    const slot = regs[index];
    return slot === undefined ? null : state.reg[slot] ?? 0n;
  };

  while (steps < limit) {
    steps += 1;
    let outcome;
    try {
      outcome = stepNative(state, port);
    } catch (error) {
      fail(`${name} fault rip=${state.rip.toString()} ${nativeFaultDetail()} ${error instanceof Error ? error.message : ""}`);
    }
    if (outcome === "cont") continue;
    if (outcome === "halt") {
      side.rax = signed(state.reg[0] ?? 0n);
      side.steps = steps;
      return side;
    }
    if (outcome === "fault" || outcome === "syscall" || typeof outcome === "string") {
      fail(`${name} stopped ${String(outcome)} rip=${state.rip.toString()} ${nativeFaultDetail()}`);
    }
    if (outcome.kind !== "escape") fail(`${name} unknown stop`);
    const escape = outcome;
    const regs = escape.regs;
    let action = "cont";
    try {
    if (escape.opcode === 1) {
      state.reg[regs[0]] = 0n;
    } else if (escape.opcode === 11) {
      const seat = Number(signed(escapeValue(regs, 1) ?? 0n));
      const field = Number(signed(escapeValue(regs, 2) ?? 0n));
      state.reg[regs[0]] = seat === 1 && field === 8 ? homeBit : 0n;
    } else if (escape.opcode === 20) {
      const portNumber = Number(escapeValue(regs, 0) ?? 0n);
      const direction = Number(escapeValue(regs, 1) ?? 0n);
      const data = escapeValue(regs, 2) ?? 0n;
      if (portNumber !== 1 || direction !== 0) fail(`${name} unexpected exchange port/direction ${portNumber}/${direction}`);
      const payload = new Uint8Array(8);
      let rest = BigInt.asUintN(64, data);
      for (let index = 0; index < 8; index += 1) {
        payload[index] = Number(rest & 0xffn);
        rest >>= 8n;
      }
      const exchanged = await Provider.Exchange(direction, payload);
      if (!(exchanged instanceof Uint8Array) || exchanged.length !== 8) fail(`${name} exchange reply not 8 B`);
      let value = 0n;
      for (let index = 0; index < 8; index += 1) {
        value |= BigInt(exchanged[index] ?? 0) << BigInt(index * 8);
      }
      state.reg[regs[2]] = value;
    } else if (escape.opcode === 21) {
      const portNumber = Number(escapeValue(regs, 1) ?? 0n);
      const handle = Number(escapeValue(regs, 2) ?? 0n);
      const offset = Number(escapeValue(regs, 3) ?? 0n);
      const address = escapeValue(regs, 4) ?? 0n;
      const count = Number(escapeValue(regs, 5) ?? 0n);
      if (portNumber !== 1) fail(`${name} unexpected carry port ${portNumber}`);
      const carried = await Provider.Carry(handle, offset, count);
      if (carried === null) fail(`${name} carry returned null`);
      let value;
      if (carried.status !== 0) {
        value = BigInt(-carried.status);
      } else {
        writeBitBytes(memory, address, carried.bytes);
        value = BigInt(carried.bytes.length);
      }
      state.reg[regs[0]] = value;
      if (hooks.afterCarry !== undefined) {
        hooks.afterCarry({ handle, offset, count, status: carried.status, bytes: carried.bytes, side });
      }
    } else if (escape.opcode === 22) {
      const portNumber = Number(escapeValue(regs, 1) ?? 0n);
      state.reg[regs[0]] = portNumber === 1 ? 2n : 0n;
    } else if (escape.opcode === 31) {
      const portNumber = Number(escapeValue(regs, 1) ?? 0n);
      const requestAddress = escapeValue(regs, 2) ?? 0n;
      const length = Number(escapeValue(regs, 3) ?? 0n);
      const replyAddress = escapeValue(regs, 4) ?? 0n;
      const replyLimit = Number(escapeValue(regs, 5) ?? 0n);
      if (portNumber !== 1) fail(`${name} unexpected offer port ${portNumber}`);
      const request = readBitBytes(memory, requestAddress, length);
      const offered = await Provider.Offer(request, replyLimit);
      let value;
      if (offered.status !== 0) {
        value = BigInt(-offered.status);
      } else if (offered.bytes.length > replyLimit) {
        value = -7n;
      } else {
        if (offered.bytes.length > 0) writeBitBytes(memory, replyAddress, offered.bytes);
        value = BigInt(offered.bytes.length);
      }
      state.reg[regs[0]] = value;
      if (hooks.afterOffer !== undefined) {
        hooks.afterOffer({ request, length, status: offered.status, bytes: offered.bytes, side });
      }
    } else if (escape.opcode === 27) {
      const ms = Number(signed(escapeValue(regs, 0) ?? 0n));
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(1000, ms))));
    } else if (escape.opcode === 5) {
      fail(`${name} unexpected svc escape`);
    } else {
      fail(`${name} unimplemented escape opcode ${escape.opcode}`);
    }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(`${name} escape ${escape.opcode} regs=${JSON.stringify(regs)} failed: ${message}`);
    }
    state.rip = escape.next;
    if (action !== "cont") fail(`${name} unexpected action`);
  }
  fail(`${name} too many instructions rip=${state.rip.toString()}`);
}

/* ---- Obr probe sources ---- */
const ringSource = `
import nicdesc;
import memory;
const long Home = 16777216L;
const long Result = Home + 65536L;
deRfun put(long index, long value): void { memory::store64(value, Result + index * 64L); }
deRfun main(): int {
  long init = nicInit();
  put(0L, init);
  if (init != 0L) { return 1; }
  put(1L, nicRingMax());
  if (nicRingSetMax(300000L) != 0L) { put(2L, -1L); return 2; }
  if (nicRingSetDepth(9L, 0L, 300L) != 0L) { put(2L, -2L); return 2; }
  if (nicTxQueue(9L, 1L, 300001L) != -22L) { put(2L, -20L); return 2; }
  long index = 0L;
  while (index < 300L) {
    long tx = nicTxQueue(9L, index + 1L, 300000L);
    if (tx != 0L) { put(2L, -3L); put(3L, index); return 3; }
    index = index + 1L;
  }
  if (nicTxQueue(9L, 301L, 64L) != -28L) { put(2L, -4L); return 4; }
  if (nicTxPendingQueue(9L) != 300L || nicTxCountQueue(9L) != 300L) { put(2L, -5L); return 5; }
  if (nicCompleteTxQueue(9L, 1L, 300000L) != 0L || nicTxQueue(9L, 301L, 64L) != 0L) {
    put(2L, -6L); return 6;
  }
  if (nicTxPendingQueue(9L) != 300L || nicTxCountQueue(9L) != 301L) { put(2L, -7L); return 7; }
  put(2L, 0L);
  put(3L, nicTxPendingQueue(9L));
  put(4L, nicTxCountQueue(9L));
  put(5L, nicRingQueueCount());
  put(6L, nicErrors());
  if (nicRingSetMax(1048576L) != 0L) { put(2L, -8L); return 2; }
  put(7L, nicRxQueue(10L, 1L, 1048576L));
  put(8L, nicRxPendingQueue(10L));
  put(9L, nicRingQueueCount());
  return 0;
}
`;

const niccoreSource = `
import niccore;
import memory;
const long Home = 16777216L;
const long Result = 65536L;
const long BatchAt = 131072L;
const long Q2At = 3145728L;
const long BatchRxAt = 3276800L;
deRfun put(long index, long value): void { memory::store64(value, Home + Result + index * 64L); }
deRfun fill(long base, long size, long seed): void {
  long index = 0L;
  while (index < size) {
    memory::storeOctet((seed + index * 3L) % 256L, base + index * 8L);
    index = index + 1L;
  }
}
deRfun main(): int {
  long home = Home;
  long status = niccore::probe(home);
  put(0L, status);
  put(1L, memory::load64(home + 576L));
  put(2L, memory::load64(home + 640L));
  if (status != 0L) { return 1; }

  /* First explicit queue-2 receive is empty: enables deterministic RX steering. */
  memory::store64(4096L, home + 128L);
  memory::store64(home + Q2At, home + 192L);
  memory::store64(0L, home + 384L);
  memory::store64(2L, home + 448L);
  memory::store64(0L, home + 512L);
  put(3L, niccore::receive(home));

  memory::store64(4096L, home + 128L);
  memory::store64(home + Q2At, home + 192L);
  memory::store64(1000L, home + 384L);
  memory::store64(2L, home + 448L);
  memory::store64(0L, home + 512L);
  put(4L, niccore::receive(home));

  /* Raw frame on TX queue 2 (zero-copy from guest buffer). */
  fill(home + BatchAt, 64L, 11L);
  memory::store64(64L, home + 128L);
  memory::store64(home + BatchAt, home + 192L);
  memory::store64(2L, home + 448L);
  memory::store64(0L, home + 512L);
  put(5L, niccore::send(home));

  /* Internal batch: 64 B + 1500 B + 300000 B (crosses old 256 KiB and MTU). */
  long total = 0L;
  memory::store64(64L, home + BatchAt + total * 8L);
  fill(home + BatchAt + (total + 8L) * 8L, 64L, 17L);
  total = total + 8L + 64L;
  memory::store64(1500L, home + BatchAt + total * 8L);
  fill(home + BatchAt + (total + 8L) * 8L, 1500L, 33L);
  total = total + 8L + 1500L;
  memory::store64(300000L, home + BatchAt + total * 8L);
  fill(home + BatchAt + (total + 8L) * 8L, 300000L, 49L);
  total = total + 8L + 300000L;
  memory::store64(total, home + 128L);
  memory::store64(home + BatchAt, home + 192L);
  memory::store64(3L, home + 448L);
  memory::store64(1L, home + 512L);
  long batchStatus = niccore::send(home);
  put(6L, batchStatus);
  put(7L, memory::load64(home + 320L));

  /* Guest batch receive on queue 1 (max 64 KiB); peer sends five same-flow frames. */
  memory::store64(65536L, home + 128L);
  memory::store64(home + BatchRxAt, home + 192L);
  memory::store64(1000L, home + 384L);
  memory::store64(1L, home + 448L);
  memory::store64(1L, home + 512L);
  put(8L, niccore::receive(home));
  return 0;
}
`;

async function main() {
  const metrics = {};
  const server = await startServer();
  const url = server.url;
  try {
    /* ---------- 1. TS multi-queue mixed frames, flow order, dual-end concurrency ---------- */
    {
      const { a, b } = await openPair(url);
      try {
        const enable = await b.receiveQueue(1, 4096);
        assert.equal(enable.status, Wire.NicWireStatus.Again);
        const frames = [
          makeFrame(1, 60),
          makeFrame(2, 1500),
          makeFrame(3, 9000),
          makeFrame(4, 65536),
          makeFrame(5, 512 * 1024),
        ].map((frame) => flowFrame(1, frame.length, 7000));
        /* Use valid same-flow frames so all five land on one RX queue in order. */
        const flowFrames = frames.map((_, index) => flowFrame(index + 1, [60, 1500, 9000, 65536, 512 * 1024][index], 7000));
        const sent = await a.sendFramesQueue(5, flowFrames);
        assert.equal(sent.status, Wire.NicWireStatus.Ok);
        assert.equal(sent.sent, 5n);
        let activeQueue = 0;
        for (let queue = 1; queue <= 8; queue += 1) {
          const stats = await b.statsQueue(queue);
          assert.equal(stats.status, Wire.NicWireStatus.Ok);
          if ((stats.stats?.backlog ?? 0n) > 0n) {
            assert.equal(activeQueue, 0, "same flow must stay on one RX queue");
            activeQueue = queue;
            assert.equal(stats.stats?.backlog, 5n);
          }
        }
        assert.ok(activeQueue > 0, "queued frames not found in any RX queue");
        const limit = flowFrames.reduce((sum, frame) => sum + 8 + frame.length, 0);
        const got = await b.receiveQueue(activeQueue, limit);
        assert.equal(got.status, Wire.NicWireStatus.Ok);
        assert.equal(got.frames?.length, 5);
        for (let index = 0; index < flowFrames.length; index += 1) {
          assert.equal(sameBytes(got.frames[index], flowFrames[index]), true, `mixed frame ${index}`);
        }
        const empty = await b.receiveQueue(activeQueue, 4096);
        assert.equal(empty.status, Wire.NicWireStatus.Again);
        metrics.mixedFrames = { frames: 5, bytes: limit, queue: activeQueue };
      } finally {
        closeSessions(a, b);
      }
    }

    {
      const { a, b } = await openPair(url);
      try {
        await b.receiveQueue(1, 1024);
        const all = [];
        const flows = 8;
        const perFlow = 3;
        for (let flow = 0; flow < flows; flow += 1) {
          const { port } = findFlowPort(1, 80, (flow % 8) + 1);
          for (let seq = 0; seq < perFlow; seq += 1) {
            all.push({ flow, seq, frame: flowFrame(flow * 16 + seq, 60 + flow * 137 + seq, port + flow * 100) });
          }
        }
        /* Keep each flow a single hash bucket: port changes by 100 do not change the flow? Rebuild per-flow stable port. */
        all.length = 0;
        const expected = new Map();
        for (let flow = 0; flow < flows; flow += 1) {
          const { port } = findFlowPort(1, 80, (flow % 8) + 1);
          expected.set(flow, []);
          for (let seq = 0; seq < perFlow; seq += 1) {
            const frame = flowFrame(flow * 16 + seq, 60 + flow * 137 + seq, port);
            all.push(frame);
            expected.get(flow).push(frame);
          }
        }
        const sent = await a.sendFramesQueue(2, all);
        assert.equal(sent.status, Wire.NicWireStatus.Ok);
        assert.equal(sent.sent, BigInt(all.length));
        const receivedByFlow = new Map();
        const usedQueues = new Set();
        for (let queue = 1; queue <= 8; queue += 1) {
          for (;;) {
            const chunk = await b.receiveQueue(queue, 262144);
            if (chunk.status === Wire.NicWireStatus.Again) break;
            assert.equal(chunk.status, Wire.NicWireStatus.Ok);
            usedQueues.add(queue);
            for (const frame of chunk.frames ?? []) {
              const seq = ((frame[38] << 24) | (frame[39] << 16) | (frame[40] << 8) | frame[41]) >>> 0;
              const flow = seq >> 4;
              if (!receivedByFlow.has(flow)) receivedByFlow.set(flow, []);
              receivedByFlow.get(flow).push(frame);
            }
          }
        }
        assert.ok(usedQueues.size >= 2, "flows did not spread over multiple RX queues");
        assert.equal(receivedByFlow.size, flows);
        for (let flow = 0; flow < flows; flow += 1) {
          const got = receivedByFlow.get(flow) ?? [];
          const want = expected.get(flow);
          assert.equal(got.length, want.length, `flow ${flow} frame count`);
          for (let index = 0; index < want.length; index += 1) {
            assert.equal(sameBytes(got[index], want[index]), true, `flow ${flow} frame ${index} order`);
          }
        }
        metrics.flowSpread = { flows, frames: all.length, queuesUsed: [...usedQueues].sort() };
      } finally {
        closeSessions(a, b);
      }
    }

    {
      const { a, b } = await openPair(url);
      try {
        const batchA = Array.from({ length: 64 }, (_, index) => makeFrame(index, 600 + (index % 5) * 17, 3));
        const batchB = Array.from({ length: 64 }, (_, index) => makeFrame(100 + index, 900 + (index % 3) * 31, 7));
        const t0 = performance.now();
        const [sentA, sentB] = await Promise.all([
          a.sendFramesQueue(2, batchA),
          b.sendFramesQueue(3, batchB),
        ]);
        assert.equal(sentA.status, Wire.NicWireStatus.Ok);
        assert.equal(sentA.sent, 64n);
        assert.equal(sentB.status, Wire.NicWireStatus.Ok);
        assert.equal(sentB.sent, 64n);
        const limitA = batchA.reduce((sum, frame) => sum + 8 + frame.length, 0) + 64;
        const limitB = batchB.reduce((sum, frame) => sum + 8 + frame.length, 0) + 64;
        const [gotA, gotB] = await Promise.all([
          a.receive(limitB, 2000),
          b.receive(limitA, 2000),
        ]);
        const elapsedMs = performance.now() - t0;
        assert.equal(gotA.status, Wire.NicWireStatus.Ok);
        assert.equal(gotB.status, Wire.NicWireStatus.Ok);
        assert.equal(gotA.frames?.length, 64);
        assert.equal(gotB.frames?.length, 64);
        for (let index = 0; index < 64; index += 1) {
          assert.equal(sameBytes(gotA.frames[index], batchB[index]), true, `concurrent B->A ${index}`);
          assert.equal(sameBytes(gotB.frames[index], batchA[index]), true, `concurrent A->B ${index}`);
        }
        metrics.concurrent = { directionFrames: 128, elapsedMs: Number(elapsedMs.toFixed(3)) };
      } finally {
        closeSessions(a, b);
      }
    }

    {
      const { a, b } = await openPair(url);
      try {
        const batchSize = 200;
        const rounds = 48;
        const frames = Array.from({ length: batchSize }, (_, index) => makeFrame(index, 1460, 5));
        const batchBytes = frames.reduce((sum, frame) => sum + 8 + frame.length, 0);
        const t0 = performance.now();
        let totalFrames = 0;
        let totalBytes = 0;
        for (let round = 0; round < rounds; round += 1) {
          const sent = await a.sendFramesQueue(4, frames);
          assert.equal(sent.status, Wire.NicWireStatus.Ok);
          assert.equal(sent.sent, BigInt(batchSize));
          const got = await b.receive(batchBytes, 2000);
          assert.equal(got.status, Wire.NicWireStatus.Ok);
          assert.equal(got.frames?.length, batchSize);
          assert.equal(sameBytes(got.frames[0], frames[0]), true);
          assert.equal(sameBytes(got.frames[batchSize - 1], frames[batchSize - 1]), true);
          totalFrames += batchSize;
          totalBytes += batchBytes;
        }
        const elapsedMs = performance.now() - t0;
        const Mbps = (totalBytes * 8) / (elapsedMs / 1000) / 1e6;
        const payloadBytes = totalFrames * 1460;
        metrics.throughput = {
          rounds,
          requests: rounds * 2,
          batchFrames: batchSize,
          frames: totalFrames,
          payloadBytes,
          wireBytes: totalBytes,
          elapsedMs: Number(elapsedMs.toFixed(3)),
          MbitPerSecond: Number(Mbps.toFixed(1)),
          occupancy: { queues: 8, queueDepthPerQueue: 256, frameBytes: 1048576, batchBytes: 16777216 },
          copyAccounting: {
            switchEnqueueBytes: payloadBytes,
            rxBatchEncodeBytes: payloadBytes,
            totalReferenceCopiesPerDeliveredFrame: 2,
            note: "switch queue to_vec + encode_batch reply; WebSocket/OS transfers excluded",
          },
        };
      } finally {
        closeSessions(a, b);
      }
    }

    {
      const loop = new NicWireSession(`${url}?wire=loopback`, { ...config, endpoint: 21n, generation: 1n, rxQueues: 1n, txQueues: 1n, packets: 1024n }, { timeoutMs: 5000 });
      try {
        await loop.open();
        const frames = Array.from({ length: 300 }, (_, index) => {
          const frame = new Uint8Array(32 + (index % 7));
          frame[0] = 0xff;
          frame[1] = 0xff;
          frame[2] = 0xff;
          frame[3] = 0xff;
          frame[4] = 0xff;
          frame[5] = 0xff;
          frame[6] = 0x02;
          frame[11] = 0x01;
          frame[12] = 0x08;
          frame[13] = 0x00;
          frame[14] = index & 0xff;
          frame[15] = (index >>> 8) & 0xff;
          return frame;
        });
        const sent = await loop.sendFrames(frames);
        assert.equal(sent.status, Wire.NicWireStatus.Ok);
        assert.equal(sent.sent, 300n);
        const stats = await loop.stats();
        assert.equal(stats.status, Wire.NicWireStatus.Ok);
        assert.equal(stats.stats?.dropped, 44n);
        assert.equal(stats.stats?.backlog, 256n);
        const queueStats = await loop.statsQueue(1);
        assert.equal(queueStats.status, Wire.NicWireStatus.Ok);
        assert.equal(queueStats.stats?.txFrames, 300n);
        assert.equal(queueStats.stats?.rxFrames, 0n);
        assert.equal(queueStats.stats?.dropped, 44n);
        assert.equal(queueStats.stats?.backlog, 256n);
        const rx = await loop.receive(65536);
        assert.equal(rx.status, Wire.NicWireStatus.Ok);
        assert.equal(rx.frames?.length, 256);
        for (let index = 0; index < 256; index += 1) {
          assert.equal(rx.frames[index][14], (index + 44) & 0xff, `loopback order ${index}`);
          assert.equal(rx.frames[index][15], ((index + 44) >>> 8) & 0xff);
        }
        metrics.queueFull = { sent: 300, dropped: 44, backlog: 256, firstTag: 44, lastTag: 299 };
      } finally {
        closeSessions(loop);
      }
    }

    /* ---------- 2. Device ring Obr probe ---------- */
    {
      const sourcePath = path.join(scratch, "ring-probe.obr");
      writeFileSync(sourcePath, ringSource, "utf8");
      const image = compileNative("ring-probe", sourcePath, [path.join(repo, "ZerOS-PRO/Kernel/Drv/nic.obr")]);
      const result = await runProbe("ring", image);
      assert.equal(result.rax, 0n);
      const value = (index) => Number(readI64(result.memory, homeBit + resultAt + BigInt(index) * 64n));
      assert.equal(value(0), 0);
      assert.equal(value(1), 1048576);
      assert.equal(value(2), 0);
      assert.equal(value(3), 300);
      assert.equal(value(4), 301);
      assert.equal(value(5), 5);
      assert.equal(value(7), 0);
      assert.equal(value(8), 1);
      assert.equal(value(9), 6);
      metrics.deviceRing = {
        initialMax: value(1),
        queue9Pending: value(3),
        queue9Count: value(4),
        queuesCreated: value(9),
        errors: value(6),
        rxQueue10Pending: value(8),
      };
    }

    /* ---------- 3. Obr niccore -> Provider -> Runtime -> Rust full chain ---------- */
    {
      runtime.setNicServiceUrl(url);
      runtime.configureWire("virtual");
      const peer = new NicWireSession(url, { ...config, endpoint: 31n, generation: 1n }, { timeoutMs: 5000 });
      await peer.open();
      const targetQueue2 = findFlowPort(1, 300, 2).frame;
      const basePort1 = findFlowPort(1, 80, 1).port;
      const q1Frames = [
        flowFrame(1, 60, basePort1),
        flowFrame(2, 100, basePort1),
        flowFrame(3, 1500, basePort1),
        flowFrame(4, 4096, basePort1),
        flowFrame(5, 9000, basePort1),
      ];
      const expectedRaw = new Uint8Array(64);
      for (let index = 0; index < 64; index += 1) expectedRaw[index] = (11 + index * 3) & 0xff;
      const expectedBatchFrames = [
        { size: 64, seed: 17 },
        { size: 1500, seed: 33 },
        { size: 300000, seed: 49 },
      ].map(({ size, seed }) => {
        const frame = new Uint8Array(size);
        for (let index = 0; index < size; index += 1) frame[index] = (seed + index * 3) & 0xff;
        return frame;
      });
      const scheduled = [];
      const state = { q2Scheduled: false, batchOfferSeen: false };
      const sourcePath = path.join(scratch, "niccore-probe.obr");
      writeFileSync(sourcePath, niccoreSource, "utf8");
      const image = compileNative("niccore-probe", sourcePath, [path.join(repo, "Driver/Nic/niccore.obr")]);
      try {
        const probeResult = await runProbe("niccore", image, {
          afterCarry(info) {
            if (!state.q2Scheduled && info.offset === 2 && info.handle === 0) {
              state.q2Scheduled = true;
              setTimeout(() => {
                scheduled.push(peer.sendFrames([targetQueue2]).then((reply) => {
                  assert.equal(reply.status, Wire.NicWireStatus.Ok);
                  assert.equal(reply.sent, 1n);
                }));
              }, 10);
            }
          },
          afterOffer(info) {
            if (!state.batchOfferSeen && info.length > 1000) {
              state.batchOfferSeen = true;
              setTimeout(() => {
                scheduled.push(peer.sendFrames(q1Frames).then((reply) => {
                  assert.equal(reply.status, Wire.NicWireStatus.Ok);
                  assert.equal(reply.sent, BigInt(q1Frames.length));
                }));
              }, 10);
            }
          },
        });
        await Promise.all(scheduled);
        assert.equal(probeResult.rax, 0n, "niccore probe return code");
        const value = (index) => Number(readI64(probeResult.memory, homeBit + resultAt + BigInt(index) * 64n));
        assert.equal(value(0), 0);
        assert.equal(value(1), 8);
        assert.equal(value(2), 8);
        assert.equal(value(3), -1);
        assert.equal(value(4), targetQueue2.length);
        assert.equal(value(5), 0);
        assert.equal(value(6), 0);
        assert.equal(value(7), 3);
        assert.ok(value(8) > 0);
        const q2Seen = readBitBytes(probeResult.memory, homeBit + 3145728n, targetQueue2.length);
        assert.equal(sameBytes(q2Seen, targetQueue2), true, "guest explicit queue-2 receive");
        const batchRx = readBitBytes(probeResult.memory, homeBit + 3276800n, value(8));
        const decodedBatch = Wire.decodeNicBatch(batchRx, {
          frameBytes: config.frameBytes,
          batchBytes: config.batchBytes,
          packets: config.packets,
          minFrameBytes: 14,
        });
        assert.equal(decodedBatch.length, q1Frames.length);
        for (let index = 0; index < q1Frames.length; index += 1) {
          assert.equal(sameBytes(decodedBatch[index], q1Frames[index]), true, `guest batch receive order ${index}`);
        }
        /* Peer session still has the guest raw + batch frames queued (legacy RX queue1). */
        const peerLimit = 512 * 1024;
        const got = await peer.receive(peerLimit, 2000);
        assert.equal(got.status, Wire.NicWireStatus.Ok);
        assert.equal(got.frames?.length, 4);
        assert.equal(sameBytes(got.frames[0], expectedRaw), true, "peer raw frame from Obr queue2");
        for (let index = 0; index < expectedBatchFrames.length; index += 1) {
          assert.equal(sameBytes(got.frames[index + 1], expectedBatchFrames[index]), true, `peer batch frame ${index}`);
        }
        const batchFramesBytes = expectedBatchFrames.reduce((sum, frame) => sum + frame.length, 0);
        metrics.obrChain = {
          probeStatus: value(0),
          rxQueues: value(1),
          txQueues: value(2),
          explicitQueue2Bytes: value(4),
          batchSent: value(7),
          batchReceivedBytes: value(8),
          batchFrames: decodedBatch.length,
          rawBytes: expectedRaw.length,
          batchFrameBytes: expectedBatchFrames.map((frame) => frame.length),
          copyAccounting: {
            clientBatchCopyIntoGuestBuffer: batchFramesBytes,
            switchEnqueueBytes: expectedRaw.length + batchFramesBytes,
            rxBatchEncodeBytes: q1Frames.reduce((sum, frame) => sum + frame.length, 0),
            providerBatchReplyCopyBytes: value(8),
            guestMemoryWriteBytes: value(4) + value(8),
          },
        };
      } finally {
        try {
          runtime.closeNicService();
        } catch {
          /* ignore */
        }
        closeSessions(peer);
      }
    }

    /* ---------- 4. Live server link loss wakes a blocking receive with LOST ---------- */
    {
      const lossServer = await startServer();
      try {
        runtime.setNicServiceUrl(lossServer.url);
        runtime.configureWire("virtual");
        const waiting = Provider.Carry(5000, 1, 64);
        await new Promise((resolve) => setTimeout(resolve, 120));
        const started = performance.now();
        lossServer.child.kill();
        const reply = await waiting;
        const elapsedMs = performance.now() - started;
        await lossServer.stop();
        assert.equal(reply.status, 8, `lost status ${reply.status}`);
        metrics.linkLoss = { status: reply.status, elapsedMs: Number(elapsedMs.toFixed(1)) };
      } finally {
        runtime.closeNicService();
        await lossServer.stop();
      }
    }

    console.log(`F1_RESULT ${JSON.stringify(metrics)}`);
    console.log("f1-multiqueue-e2e ok: real Rust /nic2 multi-queue + Obr ring + Obr niccore chain + overflow + link loss");
  } finally {
    runtime.closeNicService();
    await server.stop();
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const stack = (error instanceof Error ? error.stack ?? "" : "")
    .split("\n")
    .map((line) => (line.length > 240 ? `${line.slice(0, 240)}...` : line))
    .join("\n");
  console.error(`F1_FAIL ${message}\n${stack}`);
  process.exitCode = 1;
}
