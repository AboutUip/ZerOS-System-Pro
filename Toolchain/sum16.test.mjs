/* Production ZCP3 checksum semantics and the Obr wrapper. */
import assert from "node:assert/strict";
import { bundle, compile, coreSource, instructions, ram, runtimeSource } from "./zcp3-migration-fixture.mjs";

const { Cpu, ZbinRuntime, Check } = await bundle(`${coreSource}
${runtimeSource}
export { ZerOS as Check } from "./ZerOS-PRO/Hardware/Memory/Checksum";`);
const { fold16, sum16Octets } = Check.Hardware.Memory;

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

const base = 0x4000n;
const bytes = Buffer.from([0x12, 0x34, 0x56, 0x78]);
function execute(address, count, seed, { sliced = false } = {}) {
  const code = instructions(Cpu, ["sum16", 0, 1, 2, 3], ["halt"]);
  const core = new Cpu.Zcp3Core(new Cpu.Zcp3Memory([ram(0, code, "rx"), ram(Number(base), bytes)]));
  [123n, address, BigInt.asUintN(64, count), seed].forEach((value, register) => core.setRegister(register, value));
  if (sliced) {
    assert.equal(core.runSlice(1).kind, "limit");
    assert.equal(core.state().pc, 16n);
    assert.equal(core.getRegister(0), 0x68acn);
  }
  const stop = core.runSlice(4);
  return { stop, value: core.getRegister(0) };
}
for (const [address, count, seed, expected] of [
  [base, 4n, 0n, 0x68acn], [base, 3n, 0n, 0x6834n],
  [base + 1n, 3n, 0n, 0xac56n], // ZCP3 uses byte addresses.
  [base, 2n, 0x000100020003n, 0x123an],
  [0xffffffffffffffffn, 0n, 0x00020003n, 5n],
  [base, -1n, 0n, BigInt.asUintN(64, -22n)],
  [base, 268435457n, 0n, BigInt.asUintN(64, -22n)],
]) {
  const { stop, value } = execute(address, count, seed);
  assert.equal(stop.kind, "halt", stop.fault?.message);
  assert.equal(value, expected);
}
const fault = execute(base + 3n, 2n, 0n);
assert.equal(fault.stop.kind, "fault");
assert.equal(fault.stop.state.pc, 0n);
assert.equal(fault.value, 123n, "unmapped range must not commit the checksum");
assert.equal(execute(base, 4n, 0n, { sliced: true }).stop.kind, "halt");

const { bytes: executable } = compile(`import memory;
deRfun main(): int {
  long value = 0x78563412L;
  if (memory::sum16((long)&value, 3L, 0L) != 0x6834L) { return 1; }
  if (memory::sum16((long)&value + 1L, 3L, 0L) != 0xac56L) { return 2; }
  return 0;
}`, ["--freestanding"]);
const { core } = new ZbinRuntime().loadExecutable(executable);
const finished = core.runSlice(1000000);
assert.equal(finished.kind, "halt", finished.fault?.message);
assert.equal(core.getRegister(0), 0n);
console.log("sum16: ZCP3 checksum, odd and unaligned bytes, folding, range fault and sliced execution");
