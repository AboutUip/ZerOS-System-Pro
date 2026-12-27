/**
 * memory::sum16 原生后端与纯帮助函数测试。
 * 用真实 NativeRun 执行 mov + 0F 3F 48 + halt，核对大端字、奇数字节、
 * seed 折叠、非法个数 -22、未对齐/越界停机不改结果，以及块缓存快路。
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
      import { ZerOS as Check } from "../Memory/Checksum";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const runNativeFast = Run.Hardware.Cpu.runNativeFast;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;
      export const fold16 = Check.Hardware.Memory.fold16;
      export const sum16Octets = Check.Hardware.Memory.sum16Octets;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "sum16-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNative, runNativeFast, nativeFaultDetail, fresh, fold16, sum16Octets } = module;

/* 纯帮助函数：RFC1071 单补码累加与折回。 */
assert.equal(fold16(0n), 0);
assert.equal(fold16(0xffffn), 0xffff);
assert.equal(fold16(0x10000n), 1);
assert.equal(fold16(0x1ffffn), 1);
assert.equal(fold16(0x0001000200030004n), 10);
assert.equal(fold16(0xffffffffffffffffn), 0xffff);

const data = Uint8Array.from([0x12, 0x34, 0x56, 0x78]);
assert.equal(sum16Octets(data, 0n), 0x68ac);
assert.equal(sum16Octets(Uint8Array.from([0x12, 0x34, 0x56]), 0n), 0x6834);
assert.equal(sum16Octets(Uint8Array.from([0xff, 0xff, 0x00, 0x01]), 0n), 1);
assert.equal(sum16Octets(Uint8Array.from([0xff, 0xff]), 0xffffn), 0xffff);
assert.equal(sum16Octets(Uint8Array.from([0x00, 0x01]), 0x0000000100020003n), 7);
assert.equal(sum16Octets(new Uint8Array(0), 0x00020003n), 5);

function imm(reg, value) {
  const bytes = [reg < 8 ? 0x48 : 0x49, 0xb8 + (reg & 7)];
  let rest = BigInt(value);
  for (let index = 0; index < 8; index += 1) {
    bytes.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
  return bytes;
}

function image(address, count, seed) {
  return Uint8Array.from([
    ...imm(1, address),
    ...imm(2, count),
    ...imm(3, seed),
    0x0f, 0x3f, 0x48, 0, 1, 2, 3,
    0xf4,
  ]);
}

function port(memory, numeric) {
  const base = {
    limitBit: BigInt(memory.length) * 8n,
    load(bit) {
      return memory[Number(bit / 8n)] ?? 0;
    },
    store(bit, value) {
      memory[Number(bit / 8n)] = value;
    },
    codeBuffer: memory,
    codeBaseBit: 0,
    codeGeneration: 0,
  };
  if (numeric) {
    base.loadNumber = (bit) => memory[bit >> 3] ?? 0;
  }
  return base;
}

const at = 0x4000;
const aligned = BigInt(at * 8);

for (const numeric of [true, false]) {
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(aligned, 4n, 0n), 0);
  memory.set([0x12, 0x34, 0x56, 0x78], at);
  const result = runNative(fresh(0n), port(memory, numeric), 1_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.());
  assert.equal(result.state.reg[0], BigInt(0x68ac));
}

/* 奇数字节：末尾字节作高八位。 */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(aligned, 3n, 0n), 0);
  memory.set([0x12, 0x34, 0x56], at);
  const result = runNative(fresh(0n), port(memory, true), 1_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.());
  assert.equal(result.state.reg[0], BigInt(0x6834));
}

/* 大于 16 位的 seed 先折叠再加入；count=0 返回 fold16(seed)。 */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(aligned, 2n, 0x0000000100020003n), 0);
  memory.set([0x00, 0x01], at);
  const result = runNative(fresh(0n), port(memory, true), 1_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.());
  assert.equal(result.state.reg[0], 7n);
}
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(aligned + 1n, 0n, 0x00020003n), 0);
  const result = runNative(fresh(0n), port(memory, true), 1_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.());
  assert.equal(result.state.reg[0], 5n);
}

/* 非法 count 写 -22；地址未对齐或越界停机且不改结果寄存器。 */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(aligned, BigInt.asUintN(64, -1n), 0n), 0);
  const result = runNative(fresh(0n), port(memory, true), 1_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.());
  assert.equal(result.state.reg[0], BigInt.asUintN(64, -22n));
}
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(aligned + 1n, 1n, 0n), 0);
  const state = fresh(0n);
  state.reg[0] = 123n;
  const result = runNative(state, port(memory, true), 1_000_000);
  assert.equal(result.kind, "fault");
  assert.equal(result.state.reg[0], 123n);
  assert.equal(result.state.rip, 240n);
}
{
  const memory = new Uint8Array(128 * 1024);
  const end = BigInt(memory.length * 8 - 8);
  memory.set(image(end, 2n, 0n), 0);
  const state = fresh(0n);
  state.reg[0] = 123n;
  const result = runNative(state, port(memory, true), 1_000_000);
  assert.equal(result.kind, "fault");
  assert.equal(result.state.reg[0], 123n);
}

/* 快路：基本块缓存包含 sum16 并一次做完。 */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(aligned, 4n, 0n), 0);
  memory.set([0x12, 0x34, 0x56, 0x78], at);
  const state = fresh(0n);
  const fastPort = port(memory, true);
  const fast = runNativeFast(state, fastPort, 100);
  assert.equal(fast.kind, "slow");
  assert.equal(fast.steps, 4);
  assert.equal(state.reg[0], BigInt(0x68ac));
  const finished = runNative(state, fastPort, 100);
  assert.equal(finished.kind, "halt", nativeFaultDetail?.());
}

console.log("native-sum16: checksum helper, native execution, faults and fast block ok");
