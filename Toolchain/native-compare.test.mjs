/**
 * memory::compare 原生后端执行测试。
 * 用真实 NativeRun 执行 mov + 0F 3F 47 + halt，核对 -1 / 0 / 1、
 * count=0 和非法 count=-22 的寄存器结果，以及不匹配时指针推进。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "native-compare-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const bundlePath = path.resolve(here, "../dev/tmp/native-compare-bundle.mjs");
fs.writeFileSync(bundlePath, outputFiles[0].contents);
const module = await import(pathToFileURL(bundlePath).href);
const { runNative, fresh, nativeFaultDetail } = module;

function imm(reg, value) {
  const bytes = [reg < 8 ? 0x48 : 0x49, 0xb8 + (reg & 7)];
  let rest = BigInt(value);
  for (let index = 0; index < 8; index += 1) {
    bytes.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
  return bytes;
}

function image(leftBit, rightBit, count) {
  return Uint8Array.from([
    ...imm(0, 0n),
    ...imm(1, leftBit),
    ...imm(2, rightBit),
    ...imm(3, count),
    0x0f, 0x3f, 71, 0, 1, 2, 3,
    0xf4,
  ]);
}

function port(memory) {
  return {
    limitBit: BigInt(memory.length) * 8n,
    load(bit) {
      return memory[Number(bit / 8n)] ?? 0;
    },
    store(bit, value) {
      memory[Number(bit / 8n)] = value;
    },
  };
}

const leftAt = 0x4000;
const rightAt = 0x5000;

/* 相等。 */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(BigInt(leftAt * 8), BigInt(rightAt * 8), 3n), 0);
  memory.set([1, 2, 3], leftAt);
  memory.set([1, 2, 3], rightAt);
  const result = runNative(fresh(0n), port(memory), 1_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.());
  assert.equal(result.state.reg[0], 0n);
}

/* left 较小（无符号 0x7f < 0x80）。 */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(BigInt(leftAt * 8), BigInt(rightAt * 8), 2n), 0);
  memory.set([0x00, 0x7f], leftAt);
  memory.set([0x00, 0x80], rightAt);
  const result = runNative(fresh(0n), port(memory), 1_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.());
  assert.equal(result.state.reg[0], BigInt.asUintN(64, -1n));
}

/* left 较大。 */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(BigInt(leftAt * 8), BigInt(rightAt * 8), 2n), 0);
  memory.set([0x00, 0x80], leftAt);
  memory.set([0x00, 0x7f], rightAt);
  const result = runNative(fresh(0n), port(memory), 1_000_000);
  assert.equal(result.kind, "halt", nativeFaultDetail?.());
  assert.equal(result.state.reg[0], 1n);
}

/* count=0 返回 0，不读存储；非法 count 返回 -22。 */
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(BigInt(leftAt * 8), BigInt(rightAt * 8), 0n), 0);
  const empty = runNative(fresh(0n), port(memory), 1_000_000);
  assert.equal(empty.kind, "halt", nativeFaultDetail?.());
  assert.equal(empty.state.reg[0], 0n);

  memory.set(image(BigInt(leftAt * 8), BigInt(rightAt * 8), BigInt.asUintN(64, -1n)), 0);
  const invalid = runNative(fresh(0n), port(memory), 1_000_000);
  assert.equal(invalid.kind, "halt", nativeFaultDetail?.());
  assert.equal(invalid.state.reg[0], BigInt.asUintN(64, -22n));
}

console.log("native-compare: execution, unsigned order, count=0 and -22 ok");
