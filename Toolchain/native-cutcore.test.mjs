/**
 * C2 cut-core / per-instruction restore matrix.
 *
 * 1) Runs NativeFetchCheck (complete native semantics: every handled opcode,
 *    registers, PC, flags, faults and trap/escape edges).
 * 2) For each hot-block instruction family, executes a program uninterrupted
 *    and with a forced cut-core restore at an instruction boundary: clone the
 *    native register/flag/PC state onto a fresh port with a new code generation
 *    and cache, then continue; final registers, flags, PC and memory must match.
 * 3) Verifies escape traps leave the instruction pointer at the trapping
 *    instruction and retry deterministically after a state restore.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      import { ZerOS as Fetch } from "./Test/NativeFetchCheck";
      export const runNativeFast = Run.Hardware.Cpu.runNativeFast;
      export const stepNative = Run.Hardware.Cpu.stepNative;
      export const resetNativeFastCacheStats = Run.Hardware.Cpu.resetNativeFastCacheStats;
      export const fresh = State.Hardware.Cpu.freshNativeState;
      export const runNativeFetchCheck = Fetch.Hardware.Cpu.runNativeFetchCheck;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "native-cutcore-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNativeFast, stepNative, resetNativeFastCacheStats, fresh, runNativeFetchCheck } = module;

/* Complete per-instruction semantic baseline. */
resetNativeFastCacheStats();
runNativeFetchCheck();

const wordMask = (1n << 64n) - 1n;
function u64(value) {
  const bytes = [];
  let rest = BigInt(value) & wordMask;
  for (let index = 0; index < 8; index += 1) {
    bytes.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
  return bytes;
}
function i32(value) {
  const raw = Number(value) >>> 0;
  return [raw & 0xff, (raw >>> 8) & 0xff, (raw >>> 16) & 0xff, (raw >>> 24) & 0xff];
}
function i8(value) { return Number(value) & 0xff; }
function rex(w, r, x, b) {
  return 0x40 | (w ? 8 : 0) | (r ? 4 : 0) | (x ? 2 : 0) | (b ? 1 : 0);
}
function modrm(mod, reg, rm) { return ((mod & 3) << 6) | ((reg & 7) << 3) | (rm & 7); }
function sib(scale, index, base) {
  const sc = scale === 1 ? 0 : scale === 2 ? 1 : scale === 4 ? 2 : 3;
  return (sc << 6) | ((index === null ? 4 : index & 7) << 3) | (base === null ? 5 : base & 7);
}
function imm(reg, value) { return [rex(true, false, false, reg >= 8), 0xb8 + (reg & 7), ...u64(value)]; }
function movRR(opcode, dst, src) {
  return opcode === 0x89
    ? [rex(true, src >= 8, false, dst >= 8), 0x89, modrm(3, src, dst)]
    : [rex(true, dst >= 8, false, src >= 8), 0x8b, modrm(3, dst, src)];
}
function lea(dst, base, index, scale, disp) {
  const mod = disp === 0 && (base & 7) !== 5 ? 0 : disp >= -128 && disp <= 127 ? 1 : 2;
  const bytes = [rex(true, dst >= 8, index !== null && index >= 8, base >= 8), 0x8d, modrm(mod, dst, 4), sib(scale, index, base)];
  if (mod === 1) bytes.push(i8(disp));
  else if (mod === 2) bytes.push(...i32(disp));
  return bytes;
}
function scaled(opcode, reg, base, index, scale, disp) {
  const mod = disp === 0 && (base & 7) !== 5 ? 0 : disp >= -128 && disp <= 127 ? 1 : 2;
  const bytes = [rex(true, reg >= 8, index !== null && index >= 8, base >= 8), opcode, modrm(mod, reg, 4), sib(scale, index, base)];
  if (mod === 1) bytes.push(i8(disp));
  else if (mod === 2) bytes.push(...i32(disp));
  return bytes;
}
function testRR(a, b) { return [rex(true, b >= 8, false, a >= 8), 0x85, modrm(3, b, a)]; }
function alu83(op, reg, value) { return [rex(true, false, false, reg >= 8), 0x83, modrm(3, op, reg), i8(value)]; }
function alu81(op, reg, value) { return [rex(true, false, false, reg >= 8), 0x81, modrm(3, op, reg), ...i32(value)]; }
function wide(op, dest, left, right = 0) { return [0x0f, 0x3e, op, dest, left, right]; }
function esc(op, regs) { return [0x0f, 0x3f, op, ...regs]; }
function jcc(code, rel) { return [0x0f, 0x80 | (code & 15), ...i32(rel)]; }
function call(rel) { return [0xe8, ...i32(rel)]; }
function jmp(rel) { return [0xe9, ...i32(rel)]; }

function cloneState(source) {
  const dst = fresh(source.rip);
  for (let index = 0; index < 16; index += 1) dst.reg[index] = source.reg[index] ?? 0n;
  dst.cf = source.cf;
  dst.zf = source.zf;
  dst.sf = source.sf;
  dst.of = source.of;
  dst.pf = source.pf;
  dst.compat = source.compat;
  dst.fsbase = source.fsbase;
  return dst;
}

function makePort(memory, code, generation, baseBit = 0) {
  const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
  const byteOf = (bit) => {
    if (typeof bit === "bigint") {
      if (bit < 0n || (bit & 7n) !== 0n) return -1;
      const value = Number(bit / 8n);
      return Number.isSafeInteger(value) && value >= 0 && value < memory.length ? value : -1;
    }
    if (!Number.isSafeInteger(bit) || bit < 0 || (bit & 7) !== 0) return -1;
    return bit / 8;
  };
  const inRange = (at, count) => at >= 0 && at + count <= memory.length;
  return {
    limitBit: BigInt(memory.length) * 8n,
    codeBuffer: code,
    codeBaseBit: baseBit,
    codeGeneration: generation,
    codeExecutable: true,
    load(bit) { const at = byteOf(bit); return at < 0 ? -1 : memory[at] ?? -1; },
    store(bit, value) { const at = byteOf(bit); if (at >= 0) memory[at] = value & 255; },
    loadNumber(bit) { const at = byteOf(bit); return at < 0 ? -1 : memory[at] ?? -1; },
    storeNumber(bit, value) { const at = byteOf(bit); if (at >= 0) memory[at] = value & 255; },
    loadWide(bit, count) {
      const at = byteOf(bit);
      if (!inRange(at, count)) return null;
      if (count === 8) return { hit: true, ok: true, value: view.getBigUint64(at, true) };
      if (count === 4) return { hit: true, ok: true, value: BigInt(view.getUint32(at, true)) };
      if (count === 2) return { hit: true, ok: true, value: BigInt(view.getUint16(at, true)) };
      if (count === 1) return { hit: true, ok: true, value: BigInt(view.getUint8(at)) };
      return null;
    },
    storeWide(bit, count, value) {
      const at = byteOf(bit);
      if (!inRange(at, count)) return null;
      if (count === 8) view.setBigUint64(at, BigInt(value) & wordMask, true);
      else if (count === 4) view.setUint32(at, Number(BigInt.asUintN(32, BigInt(value))), true);
      else if (count === 2) view.setUint16(at, Number(BigInt.asUintN(16, BigInt(value))), true);
      else if (count === 1) view.setUint8(at, Number(BigInt.asUintN(8, BigInt(value))));
      else return null;
      return { hit: true, ok: true };
    },
    moveOctets(fromBit, toBit, count) {
      const from = byteOf(fromBit);
      const to = byteOf(toBit);
      if (!inRange(from, count) || !inRange(to, count)) return false;
      memory.copyWithin(to, from, from + count);
      return true;
    },
    spreadCells(srcBit, cellBit, attrBit, paint, count) {
      const src = byteOf(srcBit);
      const cells = byteOf(cellBit);
      const attrs = byteOf(attrBit);
      if (!inRange(src, count) || !inRange(cells, count * 4) || !inRange(attrs, count * 8)) return false;
      const paintBytes = new Uint8Array(8);
      let rest = BigInt(paint);
      for (let index = 0; index < 8; index += 1) { paintBytes[index] = Number(rest & 255n); rest >>= 8n; }
      for (let index = 0; index < count; index += 1) {
        const glyph = memory[src + index] ?? 0;
        memory[cells + index * 4] = glyph;
        memory[cells + index * 4 + 1] = 0;
        memory[cells + index * 4 + 2] = 0;
        memory[cells + index * 4 + 3] = 0;
        memory.set(paintBytes, attrs + index * 8);
      }
      return true;
    },
    repeatOctets(toBit, value, count) {
      const to = byteOf(toBit);
      if (!inRange(to, count)) return false;
      memory.fill(value & 255, to, to + count);
      return true;
    },
    spanOctets(fromBit, count, low, high) {
      const from = byteOf(fromBit);
      if (!inRange(from, count)) return 0;
      let matched = 0;
      for (let index = 0; index < count; index += 1) {
        const value = memory[from + index] ?? 0;
        if (value < low || value > high) break;
        matched += 1;
      }
      return matched;
    },
    compareOctets(leftBit, rightBit, count) {
      const left = byteOf(leftBit);
      const right = byteOf(rightBit);
      if (!inRange(left, count) || !inRange(right, count)) return 0;
      for (let index = 0; index < count; index += 1) {
        const a = memory[left + index] ?? 0;
        const b = memory[right + index] ?? 0;
        if (a !== b) return a < b ? -1 : 1;
      }
      return 0;
    },
  };
}

function runFastFull(state, port, maxCalls = 100000) {
  let steps = 0;
  for (let guard = 0; guard < maxCalls; guard += 1) {
    const result = runNativeFast(state, port, 512);
    steps += result.steps;
    if (result.kind === "halt") return { state, status: "halt", steps };
    if (result.kind === "cont") continue;
    const outcome = stepNative(state, port);
    if (outcome === "halt") return { state, status: "halt", steps };
    if (outcome === "fault") return { state, status: "fault", steps };
    if (outcome === "syscall") return { state, status: "wait", steps };
    if (typeof outcome === "object" && outcome !== null) return { state, status: "escape", steps, escape: outcome };
    steps += 1;
  }
  throw new Error("runFastFull did not stop");
}

function stateSnapshot(state) {
  return {
    rip: state.rip,
    regs: Array.from({ length: 16 }, (_, index) => state.reg[index] ?? 0n),
    flags: [state.cf, state.zf, state.sf, state.of, state.pf],
    compat: state.compat,
    fsbase: state.fsbase,
  };
}

function runCase(program, options = {}) {
  const cutAfter = options.cutAfter ?? 1;
  const initial = options.initial ?? (() => fresh(0n));
  const setup = options.setup ?? (() => {});
  const memory = new Uint8Array(options.memorySize ?? 512 * 1024);
  setup(memory);
  const code = Uint8Array.from(program);
  const port = makePort(memory, code, 1, options.baseBit ?? 0);
  const state = initialStateWith(initial());
  const baseline = runFastFull(state, port);

  /* Forced cut-core restore: execute cutAfter instructions, clone native frame,
     recreate the port/code cache with a new generation and continue. */
  const memory2 = new Uint8Array(memory.length);
  setup(memory2);
  const code2 = Uint8Array.from(program);
  const port2 = makePort(memory2, code2, 1, options.baseBit ?? 0);
  let cutState = initialStateWith(initial());
  let executed = 0;
  let cutStatus = "cont";
  for (let index = 0; index < cutAfter; index += 1) {
    const outcome = stepNative(cutState, port2);
    if (outcome === "halt") { cutStatus = "halt"; break; }
    if (outcome === "fault") { cutStatus = "fault"; break; }
    if (outcome === "syscall") { cutStatus = "wait"; break; }
    if (typeof outcome === "object" && outcome !== null) { cutStatus = "escape"; break; }
    executed += 1;
  }
  assert.equal(cutStatus, "cont", `${options.name}: cut boundary must be between instructions (executed=${executed})`);
  assert.equal(executed, cutAfter, `${options.name}: cut steps`);
  const moved = cloneState(cutState);
  const restoredPort = makePort(memory2, Uint8Array.from(code2), 9999, options.baseBit ?? 0);
  const restored = runFastFull(moved, restoredPort);

  assert.equal(restored.status, baseline.status, `${options.name}: cut status`);
  assert.equal(restored.state.rip, baseline.state.rip, `${options.name}: cut rip`);
  for (let index = 0; index < 16; index += 1) {
    assert.equal(restored.state.reg[index] ?? 0n, baseline.state.reg[index] ?? 0n, `${options.name}: cut r${index}`);
  }
  for (const flag of ["cf", "zf", "sf", "of", "pf"]) {
    assert.equal(restored.state[flag], baseline.state[flag], `${options.name}: cut ${flag}`);
  }
  assert.equal(Buffer.compare(Buffer.from(memory), Buffer.from(memory2)), 0, `${options.name}: cut memory`);
  return { baseline, restored, snapshot: stateSnapshot(baseline.state) };
}

function initialStateWith(state) { return state; }

const covered = [];
function matrix(name, program, options = {}) {
  runCase(program, { name, ...options });
  covered.push(name);
}

/* ALU / register / addressing families. */
matrix("alu-imm-test-rr", [
  ...imm(0, 0x1020304050607080n),
  ...movRR(0x89, 1, 0),
  ...movRR(0x8b, 2, 1),
  ...testRR(2, 2),
  ...alu83(0, 2, 7),
  ...alu83(5, 2, 3),
  ...alu81(4, 2, 0x12345678),
  ...alu81(6, 2, 0x0f0f0f0f),
  ...lea(3, 2, 1, 4, -32),
  0xf4,
], { cutAfter: 3 });

matrix("rex-scaled-load-store", [
  ...imm(14, 0x4000n),
  ...imm(13, 3n),
  ...imm(11, 0x1122334455667788n),
  ...scaled(0x89, 11, 14, 13, 4, -16),
  ...scaled(0x8b, 12, 14, 13, 4, -16),
  0xf4,
], { cutAfter: 4 });

matrix("wide-int-flags-compare", [
  ...imm(1, 100n),
  ...imm(2, 7n),
  ...imm(3, 5n),
  ...wide(0x01, 4, 1, 2),
  ...wide(0x02, 5, 4, 2),
  ...wide(0x03, 6, 5, 3),
  ...wide(0x04, 7, 6, 1),
  ...wide(0x05, 8, 7, 2),
  ...wide(0x06, 9, 8, 3),
  ...wide(0x0b, 10, 9, 3),
  ...wide(0x0c, 11, 10, 3),
  ...wide(0x0d, 12, 11, 11),
  ...wide(0x0e, 13, 9, 10),
  ...wide(0x0f, 14, 9, 9),
  ...wide(0x10, 15, 9, 10),
  ...wide(0x11, 0, 9, 9),
  ...wide(0x12, 1, 2, 0),
  0xf4,
], { cutAfter: 6 });

matrix("wide-memory-narrow-float", [
  ...imm(0, 0x4000n * 8n),
  ...imm(1, 0x1122334455667788n),
  ...wide(0x21, 1, 0, 0),
  ...wide(0x23, 1, 0, 0),
  ...wide(0x25, 1, 0, 0),
  ...wide(0x27, 1, 0, 0),
  ...wide(0x20, 2, 0, 0),
  ...wide(0x22, 3, 0, 0),
  ...wide(0x24, 4, 0, 0),
  ...wide(0x26, 5, 0, 0),
  ...wide(0x13, 6, 2, 0),
  ...wide(0x14, 7, 6, 6),
  0xf4,
], { cutAfter: 9 });

matrix("escapes-bulk", [
  ...imm(1, 0x5000n * 8n),
  ...imm(2, 0x4000n * 8n),
  ...imm(3, 4n),
  ...esc(62, [8, 1, 2, 3]),
  ...imm(1, 0x5000n * 8n),
  ...imm(2, 0x4000n * 8n),
  ...imm(3, 4n),
  ...esc(71, [9, 1, 2, 3]),
  ...imm(1, 0x4200n * 8n),
  ...imm(2, 4n),
  ...imm(3, 0x4800n * 8n),
  ...imm(4, 0x62n),
  ...esc(70, [10, 1, 2, 3, 4]),
  ...imm(1, 0x5100n * 8n),
  ...imm(2, 0xabn),
  ...imm(3, 4n),
  ...esc(68, [11, 1, 2, 3]),
  ...imm(1, 0x4200n * 8n),
  ...imm(2, 4n),
  ...imm(3, 0x61n),
  ...imm(4, 0x62n),
  ...esc(69, [12, 1, 2, 3, 4]),
  ...imm(1, 0x5200n * 8n),
  ...imm(2, 0x5300n * 8n),
  ...imm(3, 0x4000n * 8n),
  ...imm(4, 0x1122334455667788n),
  ...imm(5, 3n),
  ...esc(67, [13, 1, 2, 3, 4, 5]),
  ...imm(1, 0x6000n * 8n),
  ...imm(2, 0x6100n * 8n),
  ...imm(3, 2n),
  ...esc(66, [14, 1, 2, 3]),
  ...imm(1, 0x6300n * 8n),
  ...imm(2, 0x6300n * 8n),
  ...imm(3, 0x6400n * 8n),
  ...imm(4, 2n),
  ...esc(64, [15, 1, 2, 3, 4]),
  0xf4,
], {
  cutAfter: 8,
  setup(memory) {
    memory.set([0x61, 0x62, 0x63, 0x64], 0x4000);
    memory.set([0x61, 0x20, 0x62, 0x0a], 0x4200);
    const view = new DataView(memory.buffer);
    view.setBigUint64(0x6000, 0x30n, true); view.setBigUint64(0x6008, 0x40n, true);
    view.setBigUint64(0x6100, 0x0fn, true); view.setBigUint64(0x6108, 0x22n, true);
    view.setBigUint64(0x6300, 0x1122334455667788n, true); view.setBigUint64(0x6308, 0x99aabbccddeeff00n, true);
    view.setBigUint64(0x6400, 0x0102030405060708n, true); view.setBigUint64(0x6408, 0x1112131415161718n, true);
  },
});

matrix("aidx", [
  ...imm(0, 0x4000n * 8n),
  ...imm(1, 2n),
  ...esc(63, [2, 0, 1]),
  0xf4,
], {
  cutAfter: 1,
  setup(memory) { new DataView(memory.buffer).setBigUint64(0x4000, 3n, true); },
});

{
  /* imm(10) + call(5) + add(4) + halt(1) + fn(13): fn starts at offset 20, call next is offset 15 => rel=5. */
  const branchProgram = [
    ...imm(0, 6n),
    ...call(5),
    ...alu83(0, 0, 2),
    0xf4,
    ...wide(0x01, 1, 1, 0),
    ...wide(0x02, 0, 0, 1),
    0xc3,
  ];
  matrix("branch-call-ret", branchProgram, {
    cutAfter: 2,
    initial() {
      const state = fresh(0n);
      state.reg[4] = 0x3000n;
      return state;
    },
  });
}

/* Partial fault keeps PC at the failing instruction and prior state intact. */
{
  const program = [
    ...imm(0, 42n),
    ...alu83(0, 0, 1),
    0x0f, 0x3f, 0x7f, // unknown escape -> fault
    0xf4,
  ];
  const base = (() => {
    const memory = new Uint8Array(4096);
    const port = makePort(memory, Uint8Array.from(program), 1);
    const state = fresh(0n);
    const result = runFastFull(state, port);
    return { state, memory, result };
  })();
  const memory2 = new Uint8Array(4096);
  const port2 = makePort(memory2, Uint8Array.from(program), 1);
  let cutState = fresh(0n);
  assert.equal(stepNative(cutState, port2), "cont");
  const restoredState = cloneState(cutState);
  const restoredPort = makePort(memory2, Uint8Array.from(program), 77);
  const restored = runFastFull(restoredState, restoredPort);
  assert.equal(base.result.status, "fault");
  assert.equal(restored.status, "fault");
  assert.equal(restored.state.rip, base.state.rip);
  assert.equal(restored.state.rip, base.state.rip);
  for (let index = 0; index < 16; index += 1) {
    assert.equal(restored.state.reg[index] ?? 0n, base.state.reg[index] ?? 0n);
  }
  assert.equal(restored.state.reg[0], 43n);
  assert.equal(Buffer.compare(Buffer.from(memory2), Buffer.from(base.memory)), 0);
  covered.push("partial-fault-pc-regs");
}

/* Escape/trap edge: PC and registers stay at the trapping instruction and retry identically after restore. */
{
  const program = [...imm(1, 7n), ...esc(5, [1, 0]), 0xf4]; // svc escape arity 2
  const memory = new Uint8Array(4096);
  const port = makePort(memory, Uint8Array.from(program), 1);
  const state = fresh(0n);
  assert.equal(stepNative(state, port), "cont");
  const before = stateSnapshot(state);
  const trap = stepNative(state, port);
  assert.equal(trap.kind, "escape");
  assert.equal(trap.opcode, 5);
  assert.equal(state.rip, before.rip, "escape trap must leave PC on the instruction");
  assert.deepEqual(stateSnapshot(state).regs, before.regs);
  assert.deepEqual(stateSnapshot(state).flags, before.flags);
  const restored = cloneState(state);
  const restoredPort = makePort(memory, Uint8Array.from(program), 55);
  const again = stepNative(restored, restoredPort);
  assert.equal(again.kind, "escape");
  assert.equal(again.opcode, 5);
  assert.deepEqual(stateSnapshot(restored).regs, before.regs);
  assert.deepEqual(stateSnapshot(restored).flags, before.flags);
  covered.push("trap-svc-escape-retry");
}

const report = {
  capturedAt: new Date().toISOString(),
  nativeFetchCheck: "ok",
  cutCoreCases: covered,
  cutCoreCaseCount: covered.length,
  note: "Each matrix case runs uninterrupted and with a forced cut-core restore after an instruction boundary (state cloned, new code generation/cache); registers, flags, PC and memory must match. Full diagnostic boot additionally runs CpuSelfCheck/NativeCoreCheck/ContextSlotCheck via /boot/diagnostics=1.",
};
if (typeof process.env.ZEROS_C2_CUTCORE_REPORT === "string" && process.env.ZEROS_C2_CUTCORE_REPORT.length > 0) {
  const fs = await import("node:fs");
  fs.writeFileSync(process.env.ZEROS_C2_CUTCORE_REPORT, `${JSON.stringify(report, null, 2)}\n`);
}
console.log(`native-cutcore: NativeFetchCheck ok; cut-core matrix ${covered.length} cases ok (${covered.join(", ")})`);
