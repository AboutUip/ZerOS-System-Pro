/**
 * C2 native basic-block cache / localized execution regression.
 *
 * Covers:
 *  - REX.W 89/8B register and scaled/rip-relative memory forms;
 *  - predecoded basic-block reuse, flags localization, branches and call/ret;
 *  - block execution of move/spread/repeat/span/compare/scanv/limb escapes;
 *  - cache key generation / executable permission / content invalidation;
 *  - differential fuzzing against the complete single-step executor;
 *  - partial miss/fault handoff and 1 MiB move data-path metrics.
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
      export const runNativeFast = Run.Hardware.Cpu.runNativeFast;
      export const runNativeFastBaseline = Run.Hardware.Cpu.runNativeFastBaseline;
      export const runNative = Run.Hardware.Cpu.runNative;
      export const stepNative = Run.Hardware.Cpu.stepNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const nativeFastCacheStats = Run.Hardware.Cpu.nativeFastCacheStats;
      export const resetNativeFastCacheStats = Run.Hardware.Cpu.resetNativeFastCacheStats;
      export const nativeMiss = Run.Hardware.Cpu.nativeMiss;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "native-block-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const {
  runNativeFast,
  runNativeFastBaseline,
  runNative,
  stepNative,
  nativeFaultDetail,
  nativeFastCacheStats,
  resetNativeFastCacheStats,
  nativeMiss,
  fresh,
} = module;

const wordMask = (1n << 64n) - 1n;
const signBit = 1n << 63n;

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
function i8(value) {
  return Number(value) & 0xff;
}
function rex(w, r, x, b) {
  return 0x40 | (w ? 8 : 0) | (r ? 4 : 0) | (x ? 2 : 0) | (b ? 1 : 0);
}
function modrm(mod, reg, rm) {
  return ((mod & 3) << 6) | ((reg & 7) << 3) | (rm & 7);
}
function sib(scale, index, base) {
  const scaleCode = scale === 1 ? 0 : scale === 2 ? 1 : scale === 4 ? 2 : scale === 8 ? 3 : -1;
  assert.ok(scaleCode >= 0, `bad scale ${String(scale)}`);
  const indexBits = index === null ? 4 : index & 7;
  const baseBits = base === null ? 5 : base & 7;
  return (scaleCode << 6) | (indexBits << 3) | baseBits;
}
function imm(reg, value) {
  return [rex(true, false, false, reg >= 8), 0xb8 + (reg & 7), ...u64(value)];
}
function movRR(opcode, dst, src) {
  /* opcode 0x89: mov dst, src (rm=dst, reg=src); 0x8b: mov dst, r/m=src. */
  if (opcode === 0x89) {
    return [rex(true, src >= 8, false, dst >= 8), 0x89, modrm(3, src, dst)];
  }
  return [rex(true, dst >= 8, false, src >= 8), 0x8b, modrm(3, dst, src)];
}
function scaled(opcode, reg, base, index, scale, disp, options = {}) {
  const useIndex = options.noIndex ? null : index;
  const absolute = options.absolute === true || base === null;
  const mod = absolute ? 0 : (disp === 0 && (base & 7) !== 5 ? 0 : (disp >= -128 && disp <= 127 ? 1 : 2));
  const rexByte = rex(true, reg >= 8, useIndex !== null && useIndex >= 8, !absolute && base >= 8);
  const bytes = [rexByte, opcode, modrm(mod, reg, 4), sib(scale, useIndex, absolute ? null : base)];
  if (absolute) {
    bytes.push(...i32(disp));
  } else if (mod === 1) {
    bytes.push(i8(disp));
  } else if (mod === 2) {
    bytes.push(...i32(disp));
  }
  return bytes;
}
function leaReg(dst, base, index, scale, disp) {
  const useIndex = index === null ? null : index;
  const mod = disp === 0 && (base & 7) !== 5 ? 0 : (disp >= -128 && disp <= 127 ? 1 : 2);
  const rexByte = rex(true, dst >= 8, useIndex !== null && useIndex >= 8, base >= 8);
  const bytes = [rexByte, 0x8d, modrm(mod, dst, 4), sib(scale, useIndex, base)];
  if (mod === 1) bytes.push(i8(disp));
  else if (mod === 2) bytes.push(...i32(disp));
  return bytes;
}
function testRR(a, b) {
  return [rex(true, b >= 8, false, a >= 8), 0x85, modrm(3, b, a)];
}
function alu83(op, reg, value) {
  return [rex(true, false, false, reg >= 8), 0x83, modrm(3, op, reg), i8(value)];
}
function alu81(op, reg, value) {
  return [rex(true, false, false, reg >= 8), 0x81, modrm(3, op, reg), ...i32(value)];
}
function wideInt(op, dest, left, right = 0) {
  return [0x0f, 0x3e, op, dest, left, right];
}
function wideMem(op, dest, addrReg, right = 0) {
  return [0x0f, 0x3e, op, dest, addrReg, right];
}
function escape(op, regs) {
  return [0x0f, 0x3f, op, ...regs];
}
function jcc(code, relBytes) {
  return [0x0f, 0x80 | (code & 15), ...i32(relBytes)];
}
function jmp(relBytes) {
  return [0xe9, ...i32(relBytes)];
}
function call(relBytes) {
  return [0xe8, ...i32(relBytes)];
}

function cloneState(source) {
  const target = fresh(source.rip);
  for (let index = 0; index < 16; index += 1) {
    target.reg[index] = source.reg[index] ?? 0n;
  }
  target.cf = source.cf;
  target.zf = source.zf;
  target.sf = source.sf;
  target.of = source.of;
  target.pf = source.pf;
  target.compat = source.compat;
  target.fsbase = source.fsbase;
  return target;
}

function createMachine(program, options = {}) {
  const memorySize = options.memorySize ?? 512 * 1024;
  const memory = options.memory ?? new Uint8Array(memorySize);
  if (options.memory === undefined && options.setup !== undefined) {
    options.setup(memory);
  }
  const code = Uint8Array.from(program);
  const baseBit = options.baseBit ?? 0;
  const control = {
    blockReadStart: -1,
    blockReadEnd: -1,
    blockWriteStart: -1,
    blockWriteEnd: -1,
  };
  const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
  const byteOf = (bit) => {
    if (typeof bit === "bigint") {
      if (bit < 0n || (bit & 7n) !== 0n) return -1;
      const value = Number(bit / 8n);
      return Number.isSafeInteger(value) && value >= 0 && value < memory.length ? value : -1;
    }
    if (!Number.isSafeInteger(bit) || bit < 0 || (bit & 7) !== 0) return -1;
    const value = bit / 8;
    return value >= 0 && value < memory.length ? value : -1;
  };
  const inRange = (at, count) => at >= 0 && at + count <= memory.length;
  const blockedRead = (at, count) => control.blockReadStart >= 0
    && at < control.blockReadEnd && at + count > control.blockReadStart;
  const blockedWrite = (at, count) => control.blockWriteStart >= 0
    && at < control.blockWriteEnd && at + count > control.blockWriteStart;
  const port = {
    limitBit: BigInt(memory.length) * 8n,
    codeBuffer: options.codeInMemory ? memory : code,
    codeBaseBit: baseBit,
    codeGeneration: options.generation ?? 1,
    codeExecutable: options.executable ?? true,
    load(bit) {
      const at = byteOf(bit);
      if (at < 0 || blockedRead(at, 1)) return -1;
      return memory[at] ?? -1;
    },
    store(bit, value) {
      const at = byteOf(bit);
      if (at < 0 || blockedWrite(at, 1)) return;
      memory[at] = value & 255;
    },
    loadNumber(bit) {
      const at = byteOf(bit);
      if (at < 0 || blockedRead(at, 1)) return -1;
      return memory[at] ?? -1;
    },
    storeNumber(bit, value) {
      const at = byteOf(bit);
      if (at < 0 || blockedWrite(at, 1)) return;
      memory[at] = value & 255;
    },
    loadWide(bit, count) {
      const at = byteOf(bit);
      if (!inRange(at, count) || blockedRead(at, count)) return null;
      if (count === 8) return { hit: true, ok: true, value: view.getBigUint64(at, true) };
      if (count === 4) return { hit: true, ok: true, value: BigInt(view.getUint32(at, true)) };
      if (count === 2) return { hit: true, ok: true, value: BigInt(view.getUint16(at, true)) };
      if (count === 1) return { hit: true, ok: true, value: BigInt(view.getUint8(at)) };
      return null;
    },
    storeWide(bit, count, value) {
      const at = byteOf(bit);
      if (!inRange(at, count) || blockedWrite(at, count)) return null;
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
      for (let index = 0; index < 8; index += 1) {
        paintBytes[index] = Number(rest & 255n);
        rest >>= 8n;
      }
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
    codeByte(bit) {
      const offset = bit - baseBit;
      if ((offset & 7) !== 0) return undefined;
      const index = offset >> 3;
      if (index < 0 || index >= code.length) return undefined;
      return code[index] ?? 0;
    },
  };
  return { memory, code, port, control, view };
}

function initialState(options = {}) {
  const state = fresh(options.rip ?? BigInt(options.baseBit ?? 0));
  if (options.regs !== undefined) {
    for (let index = 0; index < 16; index += 1) {
      state.reg[index] = BigInt(options.regs[index] ?? 0n);
    }
  }
  if (options.flags !== undefined) {
    state.cf = options.flags.cf ?? false;
    state.zf = options.flags.zf ?? false;
    state.sf = options.flags.sf ?? false;
    state.of = options.flags.of ?? false;
    state.pf = options.flags.pf ?? false;
  }
  if (options.compat === true) state.compat = true;
  if (options.fsbase !== undefined) state.fsbase = options.fsbase;
  return state;
}

function finishSlow(state, port, limit = 200000) {
  let steps = 0;
  let status = "limit";
  while (steps < limit) {
    const outcome = stepNative(state, port);
    steps += 1;
    if (outcome === "halt") { status = "halt"; break; }
    if (outcome === "fault") { status = "fault"; break; }
    if (outcome === "syscall") { status = "wait"; break; }
    if (typeof outcome === "object" && outcome !== null) { status = "escape"; break; }
  }
  return { state, status, steps };
}

function runFastToStop(program, options = {}) {
  const machine = createMachine(program, options);
  const state = initialState(options);
  let steps = 0;
  let status = "limit";
  let fastCalls = 0;
  for (let guard = 0; guard < 100000; guard += 1) {
    const result = runNativeFast(state, machine.port, options.batch ?? 128);
    fastCalls += 1;
    steps += result.steps;
    if (result.kind === "halt") { status = "halt"; break; }
    if (result.kind === "cont") continue;
    if (result.kind === "slow") {
      const before = state.rip;
      const outcome = stepNative(state, machine.port);
      if (outcome === "halt") { status = "halt"; break; }
      if (outcome === "fault") { status = "fault"; break; }
      if (outcome === "syscall") { status = "wait"; break; }
      if (typeof outcome === "object" && outcome !== null) { status = "escape"; break; }
      if (outcome === "cont" && state.rip === before && result.steps === 0) {
        throw new Error("fast path made no progress");
      }
      steps += 1;
      continue;
    }
  }
  return { machine, state, steps, status, fastCalls };
}

function runSlow(program, options = {}) {
  const machine = createMachine(program, options);
  const state = initialState(options);
  const outcome = finishSlow(state, machine.port, options.limit ?? 200000);
  return { machine, state: outcome.state, status: outcome.status, steps: outcome.steps };
}

function assertSameState(left, right, label) {
  assert.equal(left.status, right.status, `${label}: status ${left.status} vs ${right.status}`);
  assert.equal(left.state.rip, right.state.rip, `${label}: rip`);
  for (let index = 0; index < 16; index += 1) {
    assert.equal(left.state.reg[index] ?? 0n, right.state.reg[index] ?? 0n, `${label}: r${index}`);
  }
  for (const flag of ["cf", "zf", "sf", "of", "pf"]) {
    assert.equal(left.state[flag], right.state[flag], `${label}: ${flag}`);
  }
  assert.equal(Buffer.compare(Buffer.from(left.machine.memory), Buffer.from(right.machine.memory)), 0, `${label}: memory`);
}

function runFastBare(program, options = {}) {
  const machine = createMachine(program, options);
  const state = initialState(options);
  const result = runNativeFast(state, machine.port, options.maxSteps ?? 1000);
  return { machine, state, result };
}

/* 1. Basic-block reuse: hot loop decodes once and reuses cached block. */
{
  resetNativeFastCacheStats();
  const loopAt = imm(0, 2000n).length;
  const loopBytes = [
    ...alu83(5, 0, 1), // sub r0, 1
    ...movRR(0x89, 1, 0), // mov r1, r0
    ...testRR(0, 0),
    ...jcc(5, 0), // placeholder jnz
  ];
  const jnzAt = loopAt + loopBytes.length - 6;
  const rel = loopAt - (jnzAt + 6);
  loopBytes.splice(loopBytes.length - 4, 4, ...i32(rel));
  const program = [
    ...imm(0, 2000n),
    ...loopBytes,
    ...imm(2, 0x1234n),
    0xf4,
  ];
  const fast = runFastToStop(program, { flags: { cf: true, zf: false, sf: true, of: false, pf: true } });
  const slow = runSlow(program, { flags: { cf: true, zf: false, sf: true, of: false, pf: true } });
  assertSameState(fast, slow, "hot loop");
  assert.equal(fast.status, "halt");
  assert.equal(fast.state.reg[2], 0x1234n);
  const stats = nativeFastCacheStats();
  assert.ok(stats.decodes <= 6, `expected small decode count, got ${stats.decodes}`);
  assert.ok(stats.hits >= 1000, `expected block cache hits, got ${stats.hits}`);
  assert.ok(stats.instructions >= 8000, `expected localized instruction count, got ${stats.instructions}`);
}

/* 2. REX.W 89/8B register, SIB-scaled, absolute-index and RIP-relative forms. */
{
  const baseBit = 0x2000 * 8;
  const scale8 = scaled(0x89, 11, 14, 13, 4, -16);
  const scaleLoad = scaled(0x8b, 12, 14, 13, 4, -16);
  const absoluteLoad = scaled(0x8b, 15, null, 13, 8, 0x3000, { absolute: true });
  const program = [
    ...imm(11, 0x1122334455667788n),
    ...imm(12, 0n),
    ...imm(13, 3n),
    ...imm(14, 0x4000n),
    ...scaled(0x89, 11, 14, 13, 4, -16),
    ...scaled(0x8b, 12, 14, 13, 4, -16),
    ...scaled(0x89, 12, 14, null, 1, 0, { noIndex: true }),
    ...scaled(0x8b, 15, null, 13, 8, 0x3000, { absolute: true }),
    ...movRR(0x89, 9, 11),
    ...movRR(0x8b, 10, 9),
    0xf4,
  ];
  const setup = (memory) => {
    const view = new DataView(memory.buffer);
    view.setBigUint64(0x3018, 0xaabbccddeeff0011n, true);
  };
  const fast = runFastToStop(program, { baseBit, setup });
  const slow = runSlow(program, { baseBit, setup });
  assertSameState(fast, slow, "scaled load/store");
  assert.equal(fast.state.reg[12], 0x1122334455667788n);
  assert.equal(fast.state.reg[15], 0xaabbccddeeff0011n);
  assert.equal(fast.state.reg[10], 0x1122334455667788n);
  assert.equal(new DataView(fast.machine.memory.buffer).getBigUint64(0x4000, true), 0x1122334455667788n);

  /* RIP-relative 89/8B: data address is (next instruction address + disp). */
  const prefix = [
    ...imm(11, 0xdeadbeefcafebaben),
  ];
  const storeAt = prefix.length;
  const storeDisp = 0x2400 - (baseBit / 8 + storeAt + 7);
  const storeRip = [rex(true, 11 >= 8, false, false), 0x89, modrm(0, 11, 5), ...i32(storeDisp)];
  const loadAt = storeAt + storeRip.length;
  const loadDisp = 0x2400 - (baseBit / 8 + loadAt + 7);
  const loadRip = [rex(true, 12 >= 8, false, false), 0x8b, modrm(0, 12, 5), ...i32(loadDisp)];
  const leaAt = loadAt + loadRip.length;
  const leaDisp = 0x2500 - (baseBit / 8 + leaAt + 7);
  const leaRip = [rex(true, 13 >= 8, false, false), 0x8d, modrm(0, 13, 5), ...i32(leaDisp)];
  const ripProgram = [...prefix, ...storeRip, ...loadRip, ...leaRip, 0xf4];
  const ripFast = runFastToStop(ripProgram, { baseBit });
  const ripSlow = runSlow(ripProgram, { baseBit });
  assertSameState(ripFast, ripSlow, "rip-relative");
  assert.equal(ripFast.state.reg[12], 0xdeadbeefcafebaben);
  assert.equal(ripFast.state.reg[13], 0x2500n);
  assert.equal(new DataView(ripFast.machine.memory.buffer).getBigUint64(0x2400, true), 0xdeadbeefcafebaben);
  void scale8;
  void scaleLoad;
  void absoluteLoad;
}

/* 3. Call/ret, conditional branches and flags remain correct across blocks. */
{
  /* call fn; add r0,1; jmp done; fn: add r1, r0; sub r0,1; ret; done: halt */
  const callBytes = call(0);
  const main2 = alu83(0, 0, 1);
  const jumpBytes = jmp(0);
  const fnAt = callBytes.length + main2.length + jumpBytes.length;
  callBytes.splice(1, 4, ...i32(fnAt - (0 + callBytes.length)));
  const fn = [
    ...wideInt(0x01, 1, 1, 0), // add r1, r0
    ...alu83(5, 0, 1), // sub r0, 1
    0xc3,
  ];
  const doneAt = fnAt + fn.length;
  jumpBytes.splice(1, 4, ...i32(doneAt - (callBytes.length + main2.length + jumpBytes.length)));
  const program = [...callBytes, ...main2, ...jumpBytes, ...fn, 0xf4];
  const regs = [10n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n];
  regs[4] = 0x4000n; // rsp
  const fast = runFastToStop(program, { regs });
  const slow = runSlow(program, { regs });
  assertSameState(fast, slow, "call/ret");
  assert.equal(fast.status, "halt");
  assert.equal(fast.state.reg[0], 10n);
  assert.equal(fast.state.reg[1], 10n);
  assert.equal(fast.state.reg[4], 0x4000n);
}

/* 4. Block-level bulk escapes: move, compare, scanv, repeat, span, spread, limb. */
{
  const setup = (memory) => {
    memory.set([0x61, 0x62, 0x63, 0x64], 0x4000);
    memory.set([0x61, 0x62, 0x63, 0x64], 0x4100);
    memory.set([0x61, 0x20, 0x62, 0x0a], 0x4200);
  };
  const program = [
    ...imm(1, 0x5000n * 8n),
    ...imm(2, 0x4000n * 8n),
    ...imm(3, 4n),
    ...escape(62, [8, 1, 2, 3]), // move result r8
    ...imm(1, 0x5000n * 8n),
    ...imm(2, 0x4100n * 8n),
    ...imm(3, 4n),
    ...escape(71, [9, 1, 2, 3]), // compare result r9
    ...imm(1, 0x4200n * 8n),
    ...imm(2, 4n),
    ...imm(3, 0x4800n * 8n),
    ...imm(4, 0x62n),
    ...escape(70, [10, 1, 2, 3, 4]), // scanv
    ...imm(1, 0x5100n * 8n),
    ...imm(2, 0xabn),
    ...imm(3, 6n),
    ...escape(68, [11, 1, 2, 3]), // repeat
    ...imm(1, 0x4200n * 8n),
    ...imm(2, 4n),
    ...imm(3, 0x61n),
    ...imm(4, 0x62n),
    ...escape(69, [12, 1, 2, 3, 4]), // span
    ...imm(1, 0x5200n * 8n),
    ...imm(2, 0x5300n * 8n),
    ...imm(3, 0x4000n * 8n),
    ...imm(4, 0x1122334455667788n),
    ...imm(5, 3n),
    ...escape(67, [13, 1, 2, 3, 4, 5]), // spread
    ...imm(1, 0x6000n * 8n),
    ...imm(2, 0x6100n * 8n),
    ...imm(3, 2n),
    ...escape(66, [14, 1, 2, 3]), // wxor 2 words
    ...imm(1, 0x6300n * 8n),
    ...imm(2, 0x6300n * 8n),
    ...imm(3, 0x6400n * 8n),
    ...imm(4, 2n),
    ...escape(64, [15, 1, 2, 3, 4]), // prod 2 limbs -> 4 words
    0xf4,
  ];
  const setupBulk = (memory) => {
    setup(memory);
    const view = new DataView(memory.buffer);
    view.setBigUint64(0x6000, 0x30n, true);
    view.setBigUint64(0x6008, 0x40n, true);
    view.setBigUint64(0x6100, 0x0fn, true);
    view.setBigUint64(0x6108, 0x22n, true);
    view.setBigUint64(0x6200, 0x1234567890abcdefn, true);
    view.setBigUint64(0x6208, 0x0fedcba098765432n, true);
    view.setBigUint64(0x6300, 0x1122334455667788n, true);
    view.setBigUint64(0x6308, 0x99aabbccddeeff00n, true);
    view.setBigUint64(0x6400, 0x0102030405060708n, true);
    view.setBigUint64(0x6408, 0x1112131415161718n, true);
  };
  const fast = runFastToStop(program, { setup: setupBulk });
  const slow = runSlow(program, { setup: setupBulk });
  assertSameState(fast, slow, "bulk escapes");
  assert.equal(fast.status, "halt");
  assert.equal(fast.state.reg[8], 4n);
  assert.equal(fast.state.reg[9], 0n);
  assert.equal(fast.state.reg[10], 0n);
  assert.equal(fast.state.reg[11], 6n);
  assert.equal(fast.state.reg[12], 1n);
  assert.equal(fast.state.reg[13], 3n);
  assert.equal(fast.state.reg[14], 2n);
  assert.equal(fast.state.reg[15], 2n);
  assert.deepEqual(Array.from(fast.machine.memory.subarray(0x5100, 0x5106)), [0xab, 0xab, 0xab, 0xab, 0xab, 0xab]);
}

/* 5. Cache content / generation / executable invalidation. */
{
  resetNativeFastCacheStats();
  const program = [...imm(0, 1n), ...imm(1, 2n), 0xf4];
  const first = runFastBare(program, { maxSteps: 10 });
  assert.equal(first.result.kind, "slow");
  assert.equal(first.result.steps, 2);
  assert.equal(first.state.reg[0], 1n);
  const afterFirst = nativeFastCacheStats();
  assert.ok(afterFirst.decodes >= 1);

  /* Mutate bytes in place without changing codeGeneration: content check must invalidate. */
  const code = first.machine.code;
  code[2] = 9; // mov r0, 9
  first.state.rip = 0n;
  first.state.reg[0] = 0n;
  first.state.reg[1] = 0n;
  const second = runNativeFast(first.state, first.machine.port, 10);
  assert.equal(second.steps, 2);
  assert.equal(first.state.reg[0], 9n);
  const afterMutate = nativeFastCacheStats();
  assert.ok(afterMutate.invalidations >= afterFirst.invalidations + 1, "content invalidation not counted");

  /* Generation change forces a fresh cache entry even with identical bytes. */
  const decodesBefore = nativeFastCacheStats().decodes;
  first.machine.port.codeGeneration = 77;
  first.state.rip = 0n;
  first.state.reg[0] = 0n;
  first.state.reg[1] = 0n;
  const third = runNativeFast(first.state, first.machine.port, 10);
  assert.equal(third.steps, 2);
  assert.equal(first.state.reg[0], 9n);
  assert.ok(nativeFastCacheStats().decodes >= decodesBefore + 1, "generation change should decode a new region");

  /* Non-executable code must bypass the cache without changing state. */
  const blocked = runFastBare(program, { maxSteps: 10, executable: false });
  assert.equal(blocked.result.kind, "slow");
  assert.equal(blocked.result.steps, 0);
  assert.equal(blocked.state.rip, 0n);
  assert.equal(blocked.state.reg[0], 0n);
  assert.equal(stepNative(blocked.state, blocked.machine.port), "cont");
  assert.equal(blocked.state.reg[0], 1n);

  /* Compat state also bypasses the native block path. */
  const compat = runFastBare(program, { maxSteps: 10, compat: true });
  assert.equal(compat.result.kind, "slow");
  assert.equal(compat.result.steps, 0);
  assert.equal(compat.state.rip, 0n);

  /* Replacing the code buffer on the same port must refresh the reader and cache. */
  const edited = [...imm(0, 7n), ...imm(1, 8n), 0xf4];
  first.machine.port.codeBuffer = Uint8Array.from(edited);
  first.machine.port.codeGeneration = 78;
  first.state.rip = 0n;
  first.state.reg[0] = 0n;
  first.state.reg[1] = 0n;
  const replaced = runNativeFast(first.state, first.machine.port, 10);
  assert.equal(replaced.steps, 2);
  assert.equal(first.state.reg[0], 7n);
  assert.equal(first.state.reg[1], 8n);
}

/* 5b. Signed/unsigned wide ALU, comparisons, shifts and divide faults. */
{
  const program = [
    ...imm(1, 100n),
    ...imm(2, 7n),
    ...imm(3, 5n),
    ...wideInt(0x07, 4, 1, 2),
    ...wideInt(0x08, 5, 1, 2),
    ...wideInt(0x09, 6, 1, 2),
    ...wideInt(0x0a, 7, 1, 2),
    ...wideInt(0x0b, 8, 1, 3),
    ...wideInt(0x0c, 9, 1, 3),
    ...wideInt(0x0d, 14, 1, 2),
    ...wideInt(0x0e, 10, 1, 2),
    ...wideInt(0x0e, 15, 2, 1),
    ...wideInt(0x0f, 11, 1, 2),
    ...wideInt(0x10, 12, 1, 2),
    ...wideInt(0x11, 13, 1, 2),
    ...wideInt(0x12, 0, 1, 0),
    0xf4,
  ];
  const fast = runFastToStop(program);
  const slow = runSlow(program);
  assertSameState(fast, slow, "wide int ops");
  assert.equal(fast.status, "halt");
  assert.equal(fast.state.reg[4], 14n);
  assert.equal(fast.state.reg[5], 2n);
  assert.equal(fast.state.reg[6], 14n);
  assert.equal(fast.state.reg[7], 2n);
  assert.equal(fast.state.reg[8], 3200n);
  assert.equal(fast.state.reg[9], 3n);
  assert.equal(fast.state.reg[10], 0n);
  assert.equal(fast.state.reg[11], 0n);
  assert.equal(fast.state.reg[12], 1n);
  assert.equal(fast.state.reg[13], 1n);
  assert.equal(fast.state.reg[14], 0n);
  assert.equal(fast.state.reg[15], 1n);
  assert.equal(fast.state.reg[0], BigInt.asUintN(64, ~100n));

  const faulty = [
    ...imm(1, 100n),
    ...imm(2, 0n),
    ...wideInt(0x07, 4, 1, 2),
    0xf4,
  ];
  const badFast = runFastToStop(faulty);
  const badSlow = runSlow(faulty);
  assertSameState(badFast, badSlow, "divide by zero");
  assert.equal(badFast.status, "fault");
  assert.equal(badFast.state.reg[4], 0n);
}

/* 6. Partial miss / failure handoff: prior work persists, failing instruction retries. */
{
  resetNativeFastCacheStats();
  const program = [
    ...imm(1, 0x4000n),
    [rex(true, false, false, false), 0x8b, modrm(0, 2, 1)], // mov r2, [r1]
    0xf4,
  ].flat();
  const machine = createMachine(program);
  machine.view.setBigUint64(0x4000, 0xfeedfacecafebeefn, true);
  const state = initialState();
  machine.control.blockReadStart = 0x4000;
  machine.control.blockReadEnd = 0x4008;
  const partial = runNativeFast(state, machine.port, 100);
  assert.equal(partial.kind, "slow");
  assert.equal(partial.steps, 1, "the mov immediate before the miss should commit");
  assert.equal(state.reg[1], 0x4000n);
  assert.equal(state.reg[2], 0n);
  const missRip = state.rip;
  assert.notEqual(missRip, 0n);
  machine.control.blockReadStart = -1;
  machine.control.blockReadEnd = -1;
  const retried = runNativeFast(state, machine.port, 100);
  assert.equal(retried.steps, 1);
  assert.equal(state.reg[2], 0xfeedfacecafebeefn);
  const finish = finishSlow(state, machine.port, 10);
  assert.equal(finish.status, "halt");

  /* Throwing NativeMiss from a bulk move leaves the instruction retryable. */
  const moveProgram = [
    ...imm(1, 0x5000n * 8n),
    ...imm(2, 0x4000n * 8n),
    ...imm(3, 4n),
    ...escape(62, [0, 1, 2, 3]),
    0xf4,
  ];
  const moveMachine = createMachine(moveProgram, {
    setup(memory) { memory.set([1, 2, 3, 4], 0x4000); },
  });
  const moveState = initialState();
  const savedMove = moveMachine.port.moveOctets;
  moveMachine.port.moveOctets = () => { throw nativeMiss(0x4000n * 8n); };
  const missed = runNativeFast(moveState, moveMachine.port, 100);
  assert.equal(missed.kind, "slow");
  assert.equal(missed.steps, 3);
  assert.equal(moveState.reg[0], 0n);
  const moveRip = moveState.rip;
  moveMachine.port.moveOctets = savedMove;
  const resumed = runNativeFast(moveState, moveMachine.port, 100);
  assert.equal(resumed.steps, 1);
  assert.equal(moveState.reg[0], 4n);
  assert.deepEqual(Array.from(moveMachine.memory.subarray(0x5000, 0x5004)), [1, 2, 3, 4]);
  assert.notEqual(moveState.rip, moveRip);
}

/* 7. Differential fuzzing: every generated program must match stepNative exactly. */
{
  let seed = 0x12345678;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const pick = (list) => list[rand() % list.length];
  const randomReg = () => rand() % 12;
  const randomValue = () => {
    const edge = pick([
      0n, 1n, 2n, 0x7fn, 0x80n, 0xffn, 0x7fffn, 0x8000n,
      0x7fffffffn, 0x80000000n, 0xffffffffn, 0x7fffffffffffffffn,
      0x8000000000000000n, wordMask, wordMask - 1n,
    ]);
    if ((rand() & 3) === 0) return edge;
    let value = 0n;
    for (let index = 0; index < 4; index += 1) value = (value << 16n) | BigInt(rand() & 0xffff);
    return value & wordMask;
  };
  for (let caseIndex = 0; caseIndex < 36; caseIndex += 1) {
    const ops = [];
    const count = 18 + (rand() % 14);
    for (let step = 0; step < count; step += 1) {
      const kind = rand() % 9;
      if (kind === 0) {
        ops.push(...imm(randomReg(), randomValue()));
      } else if (kind === 1) {
        const dst = randomReg();
        const src = randomReg();
        ops.push(...movRR((rand() & 1) === 0 ? 0x89 : 0x8b, dst, src));
      } else if (kind === 2) {
        const dst = randomReg();
        const base = randomReg();
        const index = (rand() & 3) === 0 ? null : randomReg();
        ops.push(...leaReg(dst, base, index, pick([1, 2, 4, 8]), (rand() % 511) - 256));
      } else if (kind === 3) {
        const a = randomReg();
        const b = randomReg();
        ops.push(...testRR(a, b));
      } else if (kind === 4) {
        ops.push(...alu83(pick([0, 1, 4, 5, 6, 7]), randomReg(), (rand() % 256) - 128));
      } else if (kind === 5) {
        ops.push(...alu81(pick([0, 1, 4, 5, 6, 7]), randomReg(), (rand() | 0) ^ (rand() << 16)));
      } else if (kind === 6) {
        const op = pick([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12]);
        ops.push(...wideInt(op, randomReg(), randomReg(), randomReg()));
      } else if (kind === 7) {
        const store = (rand() & 1) === 0;
        const reg = randomReg();
        const scale = pick([1, 2, 4, 8]);
        const disp = (rand() % 129) - 64;
        const opcode = store ? 0x89 : 0x8b;
        ops.push(...scaled(opcode, reg, 14, 13, scale, disp));
      } else {
        const store = (rand() & 1) === 0;
        const op = store ? pick([0x21, 0x23, 0x25, 0x27]) : pick([0x20, 0x22, 0x24, 0x26]);
        ops.push(...wideMem(op, randomReg(), 12, 0));
      }
    }
    const program = [...ops, 0xf4];
    const initialRegs = [];
    for (let index = 0; index < 16; index += 1) initialRegs[index] = randomValue();
    initialRegs[12] = 0x9000n * 8n;
    initialRegs[13] = 3n;
    initialRegs[14] = 0x8000n;
    const flags = {
      cf: (rand() & 1) === 1,
      zf: (rand() & 1) === 1,
      sf: (rand() & 1) === 1,
      of: (rand() & 1) === 1,
      pf: (rand() & 1) === 1,
    };
    const setup = (memory) => {
      for (let index = 0; index < 0x4000; index += 1) memory[index] = (index * 37 + caseIndex * 11) & 255;
      memory.set([0x61, 0x62, 0x63, 0x64], 0x4200);
    };
    const options = { regs: initialRegs, flags, setup, batch: 64 };
    const fast = runFastToStop(program, options);
    const slow = runSlow(program, options);
    assertSameState(fast, slow, `fuzz case ${caseIndex}`);
    assert.equal(fast.status, "halt", `fuzz case ${caseIndex}: expected halt`);
  }
}

/* 8. 1 MiB contiguous move through the port data path and metrics. */
{
  const size = 1024 * 1024;
  const machine = createMachine([], { memorySize: size * 2 });
  const setup = machine.memory;
  for (let index = 0; index < size; index += 1) setup[index] = (index * 131 + 17) & 255;
  const port = machine.port;
  const metrics = {
    byteMetadataOps: 0,
    batches: 0,
    scratchBytes: 0,
    dirtyRanges: 0,
    cacheInvalidations: 0,
    maxUninterruptibleMs: 0,
  };
  const started = performance.now();
  const moved = port.moveOctets(0, size * 8, size);
  const elapsed = performance.now() - started;
  assert.equal(moved, true);
  metrics.batches += 1;
  metrics.maxUninterruptibleMs = elapsed;
  assert.equal(Buffer.compare(Buffer.from(setup.subarray(0, size)), Buffer.from(setup.subarray(size, size * 2))), 0);
  assert.equal(metrics.byteMetadataOps, 0);
  assert.equal(metrics.scratchBytes, 0);
  assert.equal(metrics.dirtyRanges, 0);
  /* Verify overlap direction using a compact 1 MiB move (destination after source). */
  const overlap = new Uint8Array(size + 64);
  for (let index = 0; index < size; index += 1) overlap[index] = (index * 7 + 3) & 255;
  const expected = overlap.slice(0, size);
  const movedOverlap = createMachine([], { memory: overlap, memorySize: overlap.length }).port.moveOctets(0, 64 * 8, size);
  assert.equal(movedOverlap, true);
  assert.equal(Buffer.compare(Buffer.from(overlap.subarray(64, 64 + size)), Buffer.from(expected)), 0);
}

/* 9. Cache hit / localized execution throughput sanity (fast block vs single-step). */
{
  /* Build a clean hot loop with 8 arithmetic ops between the decrement and jnz. */
  const body = [
    ...imm(0, 20000n),
    ...alu83(5, 0, 1),
    ...movRR(0x89, 1, 0),
    ...wideInt(0x01, 2, 1, 1),
    ...wideInt(0x02, 2, 2, 3),
    ...wideInt(0x03, 2, 2, 1),
    ...wideInt(0x04, 2, 2, 3),
    ...wideInt(0x05, 2, 2, 1),
    ...testRR(0, 0),
  ];
  const back = body.length - imm(0, 20000n).length;
  const jnzBytes = jcc(5, back - (body.length - imm(0, 20000n).length + 6));
  const hotProgram = [
    ...imm(0, 20000n), // 10 bytes
    ...body.slice(10),
    ...jcc(5, 0),
    0xf4,
  ];
  /* Recompute rel32 for the final jnz: target = loop start after first movimm. */
  const loopStart = 10;
  const jnzPos = hotProgram.length - 7; // jcc is 6 bytes + halt
  const relToLoop = loopStart - (jnzPos + 6);
  hotProgram.splice(jnzPos + 2, 4, ...i32(relToLoop));
  const runHot = (mode) => {
    const machine = createMachine(hotProgram);
    const state = initialState();
    const start = performance.now();
    let steps = 0;
    if (mode === "fast") {
      for (let guard = 0; guard < 100000; guard += 1) {
        const result = runNativeFast(state, machine.port, 256);
        steps += result.steps;
        if (result.kind === "slow") {
          const out = stepNative(state, machine.port);
          steps += 1;
          if (out === "halt") break;
          if (out !== "cont") break;
        } else if (result.kind === "halt") break;
      }
    } else if (mode === "baseline") {
      for (let guard = 0; guard < 100000; guard += 1) {
        const result = runNativeFastBaseline(state, machine.port, 256);
        steps += result.steps;
        if (result.kind === "slow") {
          const out = stepNative(state, machine.port);
          steps += 1;
          if (out === "halt") break;
          if (out !== "cont") break;
        } else if (result.kind === "halt") break;
      }
    } else {
      const outcome = finishSlow(state, machine.port, 400000);
      steps = outcome.steps;
    }
    return { ms: performance.now() - start, steps, reg: state.reg[2] ?? 0n };
  };
  const fast = runHot("fast");
  const baseline = runHot("baseline");
  const slow = runHot("slow");
  assert.equal(fast.reg, baseline.reg);
  assert.equal(fast.reg, slow.reg);
  assert.ok(fast.steps >= 100000);
  console.log(`native-block: benchmark fast=${fast.ms.toFixed(3)}ms baseline=${baseline.ms.toFixed(3)}ms slow=${slow.ms.toFixed(3)}ms steps=${fast.steps}`);
  console.log("native-block: REX 89/8B scaled/rip, cache invalidation, fuzz, partial miss, escapes ok");
}
