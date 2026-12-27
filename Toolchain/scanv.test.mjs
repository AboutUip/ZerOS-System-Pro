/**
 * ZCP3 scanv 纯扫描器测试。
 *
 * 覆盖 12 字状态的计数、跨块 UTF-8 续传、非法序列/代理区/超范围拒绝、
 * needle/hits、不可打印计数和 OVERFLOW。运行时 handler 另行通过
 * ProgramBinary 覆盖与客机构建验证。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Cpu/Structure/Scanv.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { scanvBytes, ScanvWords, ScanvStatusOk, ScanvStatusInvalid, ScanvStatusOverflow } = module.ZerOS.Hardware.Cpu;

function state(overrides = {}) {
  const words = Array.from({ length: ScanvWords }, () => 0n);
  for (const [index, value] of Object.entries(overrides)) {
    words[Number(index)] = BigInt(value);
  }
  return words;
}

function bytes(...values) {
  return new Uint8Array(values);
}

/* 基本计数：a b\ncc\n。 */
const basic = scanvBytes(bytes(0x61, 0x20, 0x62, 0x0a, 0x63, 0x63, 0x0a), state());
assert.equal(basic.ok, true);
assert.equal(basic.status, ScanvStatusOk);
assert.deepEqual(basic.state, [
  2n, // lines
  3n, // words
  3n, // longest
  7n, // scalars
  2n, // other: two LF
  0n, // hits
  0n, // inWord
  0n, // column
  0n, // need
  0n, // partial
  0n, // minCode（首块为零）
  0n, // needle
]);

/* 前导空白、单词跳变和 needle/hits。 */
const words = scanvBytes(bytes(0x20, 0x20, 0x41, 0x20, 0x42), state({ 11: 0x41 }));
assert.equal(words.ok, true);
assert.equal(words.state[1], 2n);
assert.equal(words.state[5], 1n);
assert.equal(words.state[6], 1n);
assert.equal(words.state[7], 5n);

/* 合法 UTF-8：é = C3 A9。 */
const eacute = scanvBytes(bytes(0xc3, 0xa9), state());
assert.equal(eacute.ok, true);
assert.equal(eacute.state[3], 1n);
assert.equal(eacute.state[4], 2n);
assert.equal(eacute.state[7], 2n);

/* 跨块：€ = E2 82 AC，第一块只剩头。 */
const euroFirst = scanvBytes(bytes(0xe2), state());
assert.equal(euroFirst.ok, true);
assert.equal(euroFirst.state[8], 2n);
const euroSecond = scanvBytes(bytes(0x82, 0xac), euroFirst.state);
assert.equal(euroSecond.ok, true);
assert.equal(euroSecond.state[3], 1n);
assert.equal(euroSecond.state[8], 0n);
const euroMid = scanvBytes(bytes(0xe2, 0x82), state());
assert.equal(euroMid.state[8], 1n);
const euroDone = scanvBytes(bytes(0xac), euroMid.state);
assert.equal(euroDone.ok, true);
assert.equal(euroDone.state[3], 1n);
assert.equal(euroDone.state[8], 0n);

/* 非法序列：C0、代理区 ED A0 80、超过 U+10FFFF 的 F4 90 80 80。 */
for (const bad of [
  bytes(0xc0),
  bytes(0xed, 0xa0, 0x80),
  bytes(0xf4, 0x90, 0x80, 0x80),
]) {
  const before = state({ 0: 7, 3: 9, 8: 0 });
  const result = scanvBytes(bad, before);
  assert.equal(result.ok, false);
  assert.equal(result.status, ScanvStatusInvalid);
  assert.deepEqual(result.state, before);
}

/* 不完整序列不算错误，块末 need 非零，由调用方收尾检查。 */
const partial = scanvBytes(bytes(0xe2, 0x82), state());
assert.equal(partial.ok, true);
assert.equal(partial.state[8], 1n);

/* 计数溢出：MAX_SAFE + 1 次换行。 */
const overflowState = state({ 0: Number.MAX_SAFE_INTEGER });
const overflow = scanvBytes(bytes(0x0a), overflowState);
assert.equal(overflow.ok, false);
assert.equal(overflow.status, ScanvStatusOverflow);
assert.deepEqual(overflow.state, overflowState);

console.log("scanv test ok: 12-word state, UTF-8 carry, INVALID/OVERFLOW atomic");
