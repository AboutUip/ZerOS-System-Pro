/* Ordered comparison across page/tail boundaries against an independent byte oracle. */
import assert from "node:assert/strict";
import { bundle, coreSource, instructions, ram } from "./zcp3-migration-fixture.mjs";

const { Cpu } = await bundle(coreSource);
const page = 4096;
const size = 1024 * 1024 + page;
const leftStart = page;
const rightStart = 2 * 1024 * 1024;
const code = instructions(Cpu, ["compare", 4, 1, 2, 3], ["halt"]);
const left = Buffer.alloc(size);
const right = Buffer.alloc(size);
let state = 456789;
const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
for (let i = 0; i < size; i += 1) left[i] = random() >>> 24;
const mappings = [ram(0, code, "rx")];
for (let i = 0; i < size; i += page) {
  mappings.push(ram(leftStart + i, left.subarray(i, i + page), "r"), ram(rightStart + i, right.subarray(i, i + page), "r"));
}
const memory = new Cpu.Zcp3Memory(mappings);

function compare(a, b, length) {
  const core = new Cpu.Zcp3Core(memory);
  core.setRegister(1, BigInt(a));
  core.setRegister(2, BigInt(b));
  core.setRegister(3, BigInt(length));
  core.setRegister(4, 123n);
  const result = core.runSlice(2);
  return { result, value: BigInt.asIntN(64, core.getRegister(4)) };
}

for (const length of [1, 7, 8, 9, 31, 32, 33, 4095, 4096, 4097, 1024 * 1024]) {
  const a = 1;
  const b = 3;
  left.copy(right, b, a, a + length);
  assert.equal(compare(leftStart + a, rightStart + b, length).value, 0n);
  left[a + length - 1] = 0xff;
  right[b + length - 1] = 0x7f;
  assert.equal(compare(leftStart + a, rightStart + b, length).value, 1n);
  assert.equal(compare(rightStart + b, leftStart + a, length).value, -1n);
}
for (let test = 0; test < 64; test += 1) {
  const length = 3 + random() % 16000;
  const a = random() % 8192;
  const b = random() % 8192;
  left.copy(right, b, a, a + length);
  right[b + (random() % length)] ^= 0x80;
  const expected = Buffer.compare(left.subarray(a, a + length), right.subarray(b, b + length));
  const { result, value } = compare(leftStart + a, rightStart + b, length);
  assert.equal(result.kind, "halt");
  assert.equal(value, BigInt(expected));
}
assert.equal(compare(0xffffffff, 0xffffffff, 0).value, 0n);
const invalid = compare(leftStart, rightStart + size - 1, 2);
assert.equal(invalid.result.kind, "fault");
assert.equal(invalid.result.fault.status, Cpu.Zcp3Status.Fault);
assert.equal(invalid.value, 123n);
console.log("compare: ZCP3 unsigned order, page/tail boundaries, 1 MiB, 64 seeded cases and range failure");
