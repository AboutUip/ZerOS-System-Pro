/* ZCP3 move matches memmove across byte pages; range faults do not partially write. */
import assert from "node:assert/strict";
import { bundle, coreSource, instructions, ram } from "./zcp3-migration-fixture.mjs";

const { Cpu } = await bundle(coreSource);
const code = instructions(Cpu, ["move", 4, 1, 2, 3], ["halt"]);
const start = 0x1000;
const page = 4096;
const count = 1024 * 1024;
const seed = Buffer.alloc(count + 3 * page);
let state = 123456;
for (let i = 0; i < seed.length; i += 1) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  seed[i] = state >>> 24;
}

for (const [dest, src] of [[page - 19, page + 11], [page + 11, page - 19]]) {
  const bytes = Buffer.from(seed);
  const expected = Buffer.from(seed);
  expected.copyWithin(dest, src, src + count);
  const pages = [];
  for (let index = 0; index < bytes.length; index += page) {
    pages.push(ram(start + index, bytes.subarray(index, index + page)));
  }
  const core = new Cpu.Zcp3Core(new Cpu.Zcp3Memory([ram(0, code, "rx"), ...pages]));
  core.setRegister(1, BigInt(start + dest));
  core.setRegister(2, BigInt(start + src));
  core.setRegister(3, BigInt(count));
  assert.equal(core.runSlice(2).kind, "halt");
  assert.equal(core.getRegister(4), BigInt(count));
  assert.deepEqual(bytes, expected, `overlapping move dest=${dest} src=${src}`);
}

for (const deniedSide of ["destination", "source"]) {
  const dest = Buffer.alloc(page * 2, 0x3c);
  const src = Buffer.alloc(page * 2, 0xe7);
  const destMaps = [ram(start, dest.subarray(0, page))];
  const srcStart = start + page * 2;
  const srcMaps = [ram(srcStart, src.subarray(0, page))];
  if (deniedSide === "destination") {
    destMaps.push(ram(start + page, dest.subarray(page), "r"));
    srcMaps.push(ram(srcStart + page, src.subarray(page)));
  } else {
    destMaps.push(ram(start + page, dest.subarray(page)));
  }
  const core = new Cpu.Zcp3Core(new Cpu.Zcp3Memory([ram(0, code, "rx"), ...destMaps, ...srcMaps]));
  core.setRegister(1, BigInt(start + page - 7));
  core.setRegister(2, BigInt(srcStart + page - 9));
  core.setRegister(3, 32n);
  core.setRegister(4, 99n);
  const result = core.runSlice(2);
  assert.equal(result.kind, "fault");
  assert.equal(result.fault.status, deniedSide === "source" ? Cpu.Zcp3Status.Fault : Cpu.Zcp3Status.Denied);
  assert.equal(result.fault.pc, 0n);
  assert.equal(result.state.retired, 0);
  assert.equal(core.getRegister(4), 99n);
  assert.deepEqual(dest, Buffer.alloc(dest.length, 0x3c));
}
const limitedBytes = Buffer.alloc(32, 0xa5);
const limited = new Cpu.Zcp3Core(new Cpu.Zcp3Memory([ram(0, code, "rx"), ram(start, limitedBytes)]));
limited.setRegister(1, BigInt(start));
limited.setRegister(2, Cpu.Zcp3U64Max - 7n);
limited.setRegister(3, 17n);
const limit = limited.runSlice(2);
assert.equal(limit.kind, "fault");
assert.equal(limit.fault.status, Cpu.Zcp3Status.Overflow);
assert.deepEqual(limitedBytes, Buffer.alloc(32, 0xa5));
console.log("core-move: ZCP3 1 MiB cross-page overlap both ways; unmapped source, RO destination and range overflow are atomic");
