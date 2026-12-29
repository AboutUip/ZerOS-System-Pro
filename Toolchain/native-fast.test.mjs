/**
 * Native fast-loop regression: runNativeFast direct execution of aidx, compare,
 * move/repeat/span/spread, float and signed narrow memory wide ops, 81 imm
 * arithmetic, and local branches/call/ret. Unsupported instructions return to
 * the slow single-step path without losing state.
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
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "native-fast-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNativeFast, runNative, fresh, nativeFaultDetail } = module;

function imm(reg, value) {
  const bytes = [reg < 8 ? 0x48 : 0x49, 0xb8 + (reg & 7)];
  let rest = BigInt.asUintN(64, BigInt(value));
  for (let index = 0; index < 8; index += 1) {
    bytes.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
  return bytes;
}

function richPort(memory) {
  const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
  const byteOf = (bit) => {
    if (bit < 0n || bit % 8n !== 0n) return null;
    const value = Number(bit / 8n);
    return Number.isSafeInteger(value) && value < memory.length ? value : null;
  };
  const byteNum = (bit) => {
    if (!Number.isSafeInteger(bit) || bit < 0 || bit % 8 !== 0) return null;
    const value = bit / 8;
    return value < memory.length ? value : null;
  };
  const inRange = (byte, count) => byte !== null && byte >= 0 && byte + count <= memory.length;
  return {
    limitBit: BigInt(memory.length) * 8n,
    load(bit) {
      const at = byteOf(bit);
      return at === null ? 0 : view.getUint8(at);
    },
    store(bit, value) {
      const at = byteOf(bit);
      if (at !== null) view.setUint8(at, value & 255);
    },
    loadNumber(bit) {
      const at = bit >= 0 && (bit & 7) === 0 ? bit >> 3 : -1;
      return at >= 0 && at < memory.length ? view.getUint8(at) : -1;
    },
    storeNumber(bit, value) {
      const at = bit >= 0 && (bit & 7) === 0 ? bit >> 3 : -1;
      if (at >= 0 && at < memory.length) view.setUint8(at, value & 255);
    },
    loadWide(bit, count) {
      const at = byteOf(bit);
      if (!inRange(at, count)) return null;
      let value = 0n;
      if (count === 8) value = view.getBigUint64(at, true);
      else if (count === 4) value = BigInt(view.getUint32(at, true));
      else if (count === 2) value = BigInt(view.getUint16(at, true));
      else if (count === 1) value = BigInt(view.getUint8(at));
      else return null;
      return { hit: true, ok: true, value };
    },
    storeWide(bit, count, value) {
      const at = byteOf(bit);
      if (!inRange(at, count)) return null;
      const low = BigInt.asUintN(count * 8, value);
      if (count === 8) view.setBigUint64(at, low, true);
      else if (count === 4) view.setUint32(at, Number(low), true);
      else if (count === 2) view.setUint16(at, Number(low), true);
      else if (count === 1) view.setUint8(at, Number(low));
      else return null;
      return { hit: true, ok: true };
    },
    moveOctets(fromBit, toBit, count) {
      const from = byteNum(fromBit);
      const to = byteNum(toBit);
      if (!inRange(from, count) || !inRange(to, count)) return false;
      const copy = memory.slice(from, from + count);
      memory.set(copy, to);
      return true;
    },
    repeatOctets(toBit, value, count) {
      const to = byteNum(toBit);
      if (!inRange(to, count)) return false;
      memory.fill(value & 255, to, to + count);
      return true;
    },
    spanOctets(fromBit, count, low, high) {
      const from = byteNum(fromBit);
      if (!inRange(from, count)) return 0;
      let matched = 0;
      for (let index = 0; index < count; index += 1) {
        const value = view.getUint8(from + index);
        if (value < low || value > high) break;
        matched += 1;
      }
      return matched;
    },
    spreadCells(srcBit, cellBit, attrBit, paint, count) {
      const src = byteNum(srcBit);
      const cells = byteNum(cellBit);
      const attrs = byteNum(attrBit);
      if (!inRange(src, count) || !inRange(cells, count * 4) || !inRange(attrs, count * 8)) return false;
      const paintBytes = new Uint8Array(8);
      let rest = paint;
      for (let index = 0; index < 8; index += 1) {
        paintBytes[index] = Number(rest & 255n);
        rest >>= 8n;
      }
      for (let index = 0; index < count; index += 1) {
        view.setUint8(cells + index * 4, view.getUint8(src + index));
        view.setUint8(cells + index * 4 + 1, 0);
        view.setUint8(cells + index * 4 + 2, 0);
        view.setUint8(cells + index * 4 + 3, 0);
        for (let byte = 0; byte < 8; byte += 1) view.setUint8(attrs + index * 8 + byte, paintBytes[byte]);
      }
      return true;
    },
    compareOctets(leftBit, rightBit, count) {
      const left = byteNum(leftBit);
      const right = byteNum(rightBit);
      if (!inRange(left, count) || !inRange(right, count)) return 0;
      for (let index = 0; index < count; index += 1) {
        const a = view.getUint8(left + index);
        const b = view.getUint8(right + index);
        if (a !== b) return a < b ? -1 : 1;
      }
      return 0;
    },
    codeBuffer: memory,
    codeBaseBit: 0,
    codeByte(bit) {
      const at = bit >= 0 && (bit & 7) === 0 ? bit >> 3 : -1;
      return at >= 0 && at < memory.length ? memory[at] : undefined;
    },
  };
}

function executeFast(program, state, maxSteps = 1000, setup = null) {
  const memory = new Uint8Array(128 * 1024);
  memory.set(program, 0);
  if (setup !== null) setup(memory);
  const port = richPort(memory);
  const fast = runNativeFast(state, port, maxSteps);
  const finish = runNative(state, port, 1_000_000);
  assert.equal(finish.kind, "halt", nativeFaultDetail?.());
  return { memory, state: finish.state, fast, port };
}

/* aidx: in-range element address, signaled out-of-range, and unsignaled halt. */
{
  const arrayBit = 0x4000n * 8n;
  const program = [
    ...imm(0, arrayBit),
    ...imm(1, 2n),
    0x0f, 0x3f, 63, 2, 0, 1,
    0xf4,
  ];
  const state = fresh(0n);
  const { state: done, fast } = executeFast(program, state, 1000, (memory) => {
    new DataView(memory.buffer).setBigUint64(0x4000, 3n, true);
  });
  assert.equal(fast.kind, "slow");
  assert.equal(fast.steps, 3);
  assert.equal(done.reg[2], arrayBit + 64n + 2n * 64n);
}
{
  const arrayBit = 0x4000n * 8n;
  const program = [
    ...imm(0, arrayBit),
    ...imm(1, 5n),
    0x0f, 0x3f, 63, 0x80 | 2, 0, 1,
    0xf4,
  ];
  const state = fresh(0n);
  const memory = new Uint8Array(128 * 1024);
  memory.set(program, 0);
  new DataView(memory.buffer).setBigUint64(0x4000, 3n, true);
  const port = richPort(memory);
  const result = runNativeFast(state, port, 100);
  const finish = runNative(state, port, 1000);
  assert.equal(result.kind, "slow");
  assert.equal(result.steps, 3);
  assert.equal(finish.kind, "halt");
  assert.equal(state.reg[7], 1n);
  assert.equal(state.reg[2], 0n);
}
{
  const state = fresh(0n);
  const memory = new Uint8Array(128 * 1024);
  new DataView(memory.buffer).setBigUint64(0x4000, 3n, true);
  memory.set([...imm(0, 0x4000n * 8n), ...imm(1, 3n), 0x0f, 0x3f, 63, 2, 0, 1, 0xf4], 0);
  const port = richPort(memory);
  const fast = runNativeFast(state, port, 100);
  assert.equal(fast.steps, 2);
  const finished = runNative(state, port, 100);
  assert.equal(finished.kind, "halt", `${nativeFaultDetail?.()} rip=${state.rip} rax=${state.reg[0]}`);
  assert.equal(state.reg[0], 0xffffffffffffffffn);
}

/* compare fast path: unsigned order and invalid count. */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set([0x00, 0x7f], 0x5000);
  memory.set([0x00, 0x80], 0x5010);
  memory.set([
    ...imm(1, 0x5000n * 8n),
    ...imm(2, 0x5010n * 8n),
    ...imm(3, 2n),
    0x0f, 0x3f, 71, 0, 1, 2, 3,
    0xf4,
  ], 0);
  const state = fresh(0n);
  const port = richPort(memory);
  const fast = runNativeFast(state, port, 100);
  assert.equal(fast.steps, 4);
  const finish = runNative(state, port, 100);
  assert.equal(finish.kind, "halt");
  assert.equal(state.reg[0], 0xffffffffffffffffn);
}

/* Narrow and float wide ops execute in the fast loop and sign-extend loads. */
{
  const addr = 0x6000n * 8n;
  const program = [
    ...imm(0, 0x1122334455667788n),
    ...imm(8, addr),
    0x0f, 0x3e, 0x21, 0, 8, 0,
    0x0f, 0x3e, 0x23, 0, 8, 0,
    0x0f, 0x3e, 0x22, 2, 8, 0,
    0x0f, 0x3e, 0x24, 3, 8, 0,
    0x0f, 0x3e, 0x26, 5, 8, 0,
    0xf4,
  ];
  const state = fresh(0n);
  const { memory, state: done, fast } = executeFast(program, state);
  assert.equal(fast.steps, 7);
  assert.equal(new DataView(memory.buffer).getBigUint64(0x6000, true), 0x1122334455667788n);
  assert.equal(done.reg[2], 0xffffffffffffff88n);
  assert.equal(done.reg[3], 0x7788n);
  assert.equal(done.reg[5], 0x55667788n);
}
{
  const program = [
    ...imm(0, 5n),
    0x0f, 0x3e, 0x13, 2, 0, 0,
    ...imm(3, 0x4000000000000000n),
    0x0f, 0x3e, 0x14, 5, 2, 3,
    0xf4,
  ];
  const state = fresh(0n);
  const { state: done, fast } = executeFast(program, state);
  assert.equal(fast.steps, 4);
  assert.equal(done.reg[2], 0x4014000000000000n);
  assert.equal(done.reg[5], 0x401c000000000000n);
}

/* REX.W 81 imm32 arithmetic updates flags without leaving the fast loop. */
{
  const program = [
    ...imm(0, 10n),
    0x48, 0x81, 0xe8, 3, 0, 0, 0,
    0x48, 0x81, 0xf8, 7, 0, 0, 0,
    0x48, 0x81, 0xc8, 8, 0, 0, 0,
    0x48, 0x81, 0xe0, 0x0f, 0, 0, 0,
    0xf4,
  ];
  const state = fresh(0n);
  const { state: done, fast } = executeFast(program, state);
  assert.equal(fast.steps, 5);
  assert.equal(done.reg[0], 15n);
  assert.equal(done.zf, false);
}

/* jmp, call/ret, and repeat/span/spread remain in the fast loop. */
{
  const memory = new Uint8Array(128 * 1024);
  const code = [0xe9, 4, 0, 0, 0, 0, 0, 0, 0, 0xf4];
  memory.set(code, 0);
  const port = richPort(memory);
  const state = fresh(0n);
  const fast = runNativeFast(state, port, 10);
  assert.equal(fast.steps, 1);
  assert.equal(state.rip, 9n * 8n);
  const finish = runNative(state, port, 10);
  assert.equal(finish.kind, "halt");
}
{
  const memory = new Uint8Array(128 * 1024);
  const code = [0xe8, 5, 0, 0, 0, 0xf4, 0, 0, 0, 0, 0xc3];
  memory.set(code, 0);
  const port = richPort(memory);
  const state = fresh(0n);
  state.reg[4] = 0x3000n;
  const fast = runNativeFast(state, port, 10);
  assert.equal(fast.steps, 2);
  assert.equal(state.reg[4], 0x3000n);
  assert.equal(state.rip, 5n * 8n);
  const finish = runNative(state, port, 10);
  assert.equal(finish.kind, "halt");
}
{
  const memory = new Uint8Array(128 * 1024);
  const repeatAt = 0x7100n * 8n;
  const cellAt = 0x7200n * 8n;
  const attrAt = 0x7300n * 8n;
  const program = [
    ...imm(6, repeatAt),
    ...imm(7, 0xabn),
    ...imm(8, 4n),
    0x0f, 0x3f, 68, 9, 6, 7, 8,
    ...imm(1, 0x7000n * 8n),
    ...imm(2, 4n),
    ...imm(3, 65n),
    ...imm(5, 67n),
    0x0f, 0x3f, 69, 10, 1, 2, 3, 5,
    ...imm(1, cellAt),
    ...imm(2, attrAt),
    ...imm(3, 0x7000n * 8n),
    ...imm(4, 0x1122334455667788n),
    ...imm(6, 2n),
    0x0f, 0x3f, 67, 0, 1, 2, 3, 4, 6,
    0xf4,
  ];
  const state = fresh(0n);
  const { memory: out, state: done, fast } = executeFast(program, state, 1000, (mem) => {
    mem.set([65, 66, 67, 0], 0x7000);
  });
  assert.equal(fast.kind, "slow");
  assert.equal(fast.steps, 15);
  assert.equal(done.reg[9], 4n);
  assert.equal(done.reg[10], 3n);
  assert.equal(out[0x7100], 0xab);
  assert.equal(out[0x7103], 0xab);
  assert.equal(done.reg[0], 2n);
  assert.equal(out[0x7200], 65);
  assert.equal(out[0x7201], 0);
  assert.equal(out[0x7204], 66);
  assert.equal(out[0x7307], 0x11);
}

console.log("native-fast: aidx, compare, wide narrow/float, imm81, branches, escapes ok");
