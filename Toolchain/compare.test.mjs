/**
 * ZCP3 memory::compare 纯八位组比较测试。
 *
 * 覆盖相等、无符号字典序、首尾差异、非 4 字节对齐的视图和随机语料；
 * 运行时和原生后端都复用 compareOctets 的同一规则。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Memory/Compare.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { compareOctets, MemoryCompareMaxOctets } = module.ZerOS.Hardware.Memory;

assert.equal(MemoryCompareMaxOctets, 268435456);
assert.equal(compareOctets(new Uint8Array(0), new Uint8Array(0)), 0);
assert.equal(compareOctets(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3])), 0);
assert.equal(compareOctets(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])), -1);
assert.equal(compareOctets(new Uint8Array([1, 2, 4]), new Uint8Array([1, 2, 3])), 1);
/* 无符号八位组：0x80 > 0x7f，不能按有符号 char 比较。 */
assert.equal(compareOctets(new Uint8Array([0x7f]), new Uint8Array([0x80])), -1);
assert.equal(compareOctets(new Uint8Array([0x80]), new Uint8Array([0x7f])), 1);
assert.equal(compareOctets(new Uint8Array([0]), new Uint8Array([0xff])), -1);
/* 长度不等先比公共前缀。 */
assert.equal(compareOctets(new Uint8Array([1, 2]), new Uint8Array([1, 2, 0])), -1);
assert.equal(compareOctets(new Uint8Array([1, 2, 0]), new Uint8Array([1, 2])), 1);
assert.equal(compareOctets(new Uint8Array([1, 3]), new Uint8Array([1, 2, 9])), 1);

/* 非 4 字节对齐的视图和 0..15 长度尾字节。 */
for (let length = 0; length <= 16; length += 1) {
  const base = new Uint8Array(64).fill(0x5a);
  const left = base.subarray(1, 1 + length);
  const right = base.subarray(17, 17 + length);
  assert.equal(compareOctets(left, right), 0, `unaligned equal length=${String(length)}`);
  if (length > 0) {
    const changed = new Uint8Array(right);
    changed[length - 1] = 0x5b;
    assert.equal(compareOctets(left, changed), -1, `tail less length=${String(length)}`);
    changed[length - 1] = 0x59;
    assert.equal(compareOctets(left, changed), 1, `tail greater length=${String(length)}`);
  }
}

/* 1 MiB 等长：最后 1 字节差异与随机扫描与宿主 Buffer.compare 一致。 */
const bigLeft = new Uint8Array(1024 * 1024);
const bigRight = new Uint8Array(1024 * 1024);
for (let index = 0; index < bigLeft.length; index += 1) {
  const value = (index * 131 + 17) & 0xff;
  bigLeft[index] = value;
  bigRight[index] = value;
}
assert.equal(compareOctets(bigLeft, bigRight), 0);
bigRight[bigRight.length - 1] = (bigRight[bigRight.length - 1] + 1) & 0xff;
assert.equal(compareOctets(bigLeft, bigRight), -1);
assert.equal(Buffer.compare(bigLeft, bigRight), -1);
bigRight[bigRight.length - 1] = (bigLeft[bigLeft.length - 1] - 1) & 0xff;
assert.equal(compareOctets(bigLeft, bigRight), 1);
assert.equal(Buffer.compare(bigLeft, bigRight), 1);

let seed = 0x12345678;
function randomByte() {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed & 0xff;
}
for (let round = 0; round < 200; round += 1) {
  const length = round % 137;
  const common = Uint8Array.from({ length }, () => randomByte());
  const left = new Uint8Array(common);
  const right = new Uint8Array(common);
  const at = length > 0 ? round % length : -1;
  if (at >= 0) {
    right[at] = (right[at] + 1) & 0xff;
  }
  const expected = Buffer.compare(left, right);
  const sign = expected < 0 ? -1 : expected > 0 ? 1 : 0;
  assert.equal(compareOctets(left, right), sign, `random round=${String(round)}`);
}

console.log("compare test ok: unsigned order, tails, unaligned views, 1 MiB, random");
