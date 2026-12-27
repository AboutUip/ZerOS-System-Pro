/**
 * scanv 鍘熺敓鍚庣鎵ц娴嬭瘯銆? *
 * 鐢ㄧ湡瀹?NativeRun 鎵ц mov + 0F 3F 70 + halt锛屾牳瀵?12 瀛楃姸鎬佸拰
 * INVALID/OVERFLOW 鐨勨€滅姸鎬佷笉鍙樷€濄€備笉缁忚繃娴忚鍣紝涔熶笉鍚姩鏁存満銆? */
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
    sourcefile: "native-scanv-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const bundlePath = path.resolve(here, "../dev/tmp/native-scanv-bundle.mjs");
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

function image(dataBit, count, stateBit, needle) {
  return Uint8Array.from([
    ...imm(0, 0n),
    ...imm(1, dataBit),
    ...imm(2, count),
    ...imm(3, stateBit),
    ...imm(4, needle),
    0x0f, 0x3f, 70, 0, 1, 2, 3, 4,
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

function readWords(memory, byteAt, count) {
  const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
  return Array.from({ length: count }, (_, index) => view.getBigUint64(byteAt + index * 8, true));
}

function writeWord(memory, byteAt, value) {
  const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
  view.setBigUint64(byteAt, BigInt(value), true);
}

const dataAt = 0x4000;
const stateAt = 0x5000;

/* 姝ｅ父鏂囨湰锛歛 b\n锛宯eedle=b銆?*/
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(BigInt(dataAt * 8), 4n, BigInt(stateAt * 8), 0x62n), 0);
  memory.set([0x61, 0x20, 0x62, 0x0a], dataAt);
  let result;
  try {
    result = runNative(fresh(0n), port(memory), 1_000_000);
  } catch (error) {
    console.error("native scanv threw:", error?.message ?? String(error));
    console.error((error?.stack ?? "").split("\n").slice(0, 8).join("\n"));
    throw new Error(String(error?.message ?? error));
  }
  if (result.kind !== "halt") console.error("native scanv fault", nativeFaultDetail?.(), result.state.rip);
  assert.equal(result.kind, "halt");
  assert.equal(result.state.reg[0], 0n);
  assert.deepEqual(readWords(memory, stateAt, 12), [
    1n, // lines
    2n, // words
    3n, // longest
    4n, // scalars
    1n, // other: LF
    1n, // hits: b
    0n, // inWord
    0n, // column
    0n, // need
    0n, // partial
    0n, // minCode
    0x62n, // needle
  ]);
}

/* 闈炴硶 UTF-8锛欳0锛岀粨鏋?-22锛岀姸鎬佷繚鎸侀浂銆?*/
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(BigInt(dataAt * 8), 1n, BigInt(stateAt * 8), 0n), 0);
  memory.set([0xc0], dataAt);
  const result = runNative(fresh(0n), port(memory), 1_000_000);
  assert.equal(result.kind, "halt");
  assert.equal(result.state.reg[0], BigInt.asUintN(64, -22n));
  assert.deepEqual(readWords(memory, stateAt, 12), Array(12).fill(0n));
}

/* 璁℃暟婧㈠嚭锛歭ines 宸叉槸 MAX_SAFE锛屽啀鏉ヤ竴涓?LF锛岀粨鏋?-75锛岀姸鎬佷笉鍙樸€?*/
{
  const memory = new Uint8Array(128 * 1024);
  memory.set(image(BigInt(dataAt * 8), 1n, BigInt(stateAt * 8), 0n), 0);
  memory.set([0x0a], dataAt);
  writeWord(memory, stateAt, Number.MAX_SAFE_INTEGER);
  const before = readWords(memory, stateAt, 12);
  const result = runNative(fresh(0n), port(memory), 1_000_000);
  assert.equal(result.kind, "halt");
  assert.equal(result.state.reg[0], BigInt.asUintN(64, -75n));
  assert.deepEqual(readWords(memory, stateAt, 12), before);
}

console.log("native-scanv: execution, INVALID and OVERFLOW ok");
