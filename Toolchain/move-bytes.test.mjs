/* Test the public Obr byte-address intrinsic through the compiler and ZCP3 loader. */
import assert from "node:assert/strict";
import { bundle, compile, ram, runtimeSource } from "./zcp3-migration-fixture.mjs";

const { ZbinRuntime } = await bundle(runtimeSource);
const { bytes } = compile(`#VERSION 2
import memory;
deRfun main(): int {
  if (memory::moveBytes(2147487751L, 2147487739L, 29L) != 29L) return 1;
  if (memory::moveBytes(-1L, -1L, 0L) != 0L) return 2;
  if (memory::moveBytes(2147487751L, 2147487739L, -1L) != -22L) return 3;
  if (memory::moveBytes(2147487751L, 2147487739L, 268435457L) != -22L) return 4;
  return 0;
}`);
const memory = Buffer.from(Array.from({ length: 8192 }, (_, index) => (index * 13) & 255));
const expected = Buffer.from(memory);
expected.copyWithin(4103, 4091, 4091 + 29);
const base = 0x80000000;
const instance = new ZbinRuntime({ extraMappings: [ram(base, memory.subarray(0, 4096)), ram(base + 4096, memory.subarray(4096))] })
  .loadExecutable(bytes);
const result = instance.runSlice(10000);
assert.equal(result.kind, "halt", `${result.fault?.message} address=${result.fault?.address} ${result.fault?.mnemonic}`);
assert.equal(instance.core.getRegister(0), 0n);
assert.deepEqual(memory, expected);
console.log("move-bytes: compiler ZBIN uses byte addresses; overlap, zero-length no-access and invalid counts verified");
