/** Run the clock driver against the real clock and preserve the IOMMU checks. */
import assert from "node:assert/strict";
import path from "node:path";
import { compileCheck, hardware, loadHardware, p } from "./CheckRuntime.mjs";

const driver = path.join(p.product, "Kernel/Drv");
const image = compileCheck("clock", [path.join(hardware, "Clock/Test/ClkDeadline.obr"),
  ...["clk", "clkdeadline"].map((name) => path.join(driver, `${name}.obr`))],
["-I", driver, "-I", p.memory]);
globalThis.postMessage ??= () => {};
const { Runtime, Seat, Window, Registers, Commands, Status, Host, Entropy, EntropySeat, Iommu, IommuSeat, Combined } = await loadHardware({
  Seat: "Motherboard/Seat/ClockSeat", Window: "Clock/Config/ClockWindow", Registers: "Clock/Enum/TimerRegister",
  Commands: "Clock/Enum/TimerCommand", Status: "Clock/Enum/TimerStatus", Host: "Clock/Bootstrap/HostClock",
  Entropy: "Entropy/Config/EntropyConfig", EntropySeat: "Motherboard/Seat/EntropySeat",
  Iommu: "Iommu/Test/IommuSelfCheck", IommuSeat: "Motherboard/Seat/IommuSeat", Combined: "Dma/Test/DmaIommuSelfCheck",
});
const { seatClock, routeClockAccess } = Seat.Hardware.Motherboard;
const { BarBaseBytes, BarSizeBytes } = Window.Hardware.Clock;
const reg = Registers.Hardware.Clock.TimerRegister;
const { Set, Cancel } = Commands.Hardware.Clock.TimerCommand;
const { Armed, Pending } = Status.Hardware.Clock.TimerStatus;
const { nowNs } = Host.Hardware.Clock;
const access = [];
const address = (offset) => BigInt(BarBaseBytes + Number(offset));
// The seat still takes a physical bit address and a width in bits.
const physical = offset => address(offset) * 8n;
const marks = new DataView(new ArrayBuffer(12 * 8));
seatClock();
assert.equal(BarBaseBytes % 4096, 0);
assert.equal(routeClockAccess(physical(1), 32, false, 0n).ok, false);
assert.equal(routeClockAccess(physical(2), 32, true, 0n).ok, false);
const wide = routeClockAccess(physical(reg.Magic), 64, false, 0n);
assert.equal(wide.hit, true);
assert.equal(wide.ok, false);
function transfer(offset, width, write, value = 0n) {
  assert.equal(width, 4);
  assert.equal(offset % 4n, 0n);
  const byte = Number(offset);
  const result = routeClockAccess(physical(byte), 32, write, value);
  assert.ok(result.hit && result.ok);
  access.push([write ? "w" : "r", byte, write ? BigInt.asUintN(32, value) : result.value]);
  return result.value;
}
const installed = new Runtime.Hardware.Cpu.ZbinRuntime({ extraMappings: [{
  kind: "bridge", start: 78762000n, length: BigInt(marks.byteLength), readable: false, writable: true,
  write(offset, value, width) {
    assert.equal(width, 8);
    assert.equal(offset % 8n, 0n);
    marks.setBigUint64(Number(offset), value, true);
  },
}, {
  kind: "bridge", start: BigInt(BarBaseBytes), length: BigInt(BarSizeBytes), readable: true, writable: true,
  read: (offset, width) => transfer(offset, width, false),
  write: (offset, value, width) => transfer(offset, width, true, value),
}] }).loadExecutable(image);
const before = nowNs();
const result = installed.core.runSlice(400000);
const after = nowNs();
assert.equal(result.kind, "halt", result.fault?.message);
assert.equal(installed.core.getRegister(0), 0n, "guest deadline assertions");

const r = (...offsets) => offsets.map((offset) => ["r", offset]);
const w = (...offsets) => offsets.map((offset) => ["w", offset]);
const id = r(reg.Magic, reg.Version);
const mono = [...id, ...r(reg.CountLo, reg.CountHi)];
const program = [...id, ...w(reg.DeadlineLo, reg.DeadlineHi, reg.Command)];
const deadline = [...id, ...r(reg.DeadlineLo, reg.DeadlineHi)];
const status = [...id, ...r(reg.Status)];
assert.deepEqual(access.map(([op, offset]) => [op, offset]), [
  ...mono, ...program, ...deadline, ...status, ...deadline, ...id, ...w(reg.Command), ...status, ...deadline,
  ...mono, ...program, ...deadline, ...status, ...w(reg.OffsetLo, reg.OffsetHi), ...status, ...mono,
]);
const words = (op, offset) => access.filter(([kind, regOffset]) => kind === op && regOffset === offset).map((entry) => entry[2]);
function halves(op, low, high) {
  const upper = words(op, high);
  return words(op, low).map((lo, index) => upper[index] << 32n | lo);
}
const [first, sample, last] = halves("r", reg.CountLo, reg.CountHi);
const future = sample + 60000000000n;
assert.ok(0n < first && before <= first && first <= sample && sample <= last && last <= after && after < future);
assert.deepEqual(halves("r", reg.DeadlineLo, reg.DeadlineHi), [0n, 0n, 0n, future]);
assert.deepEqual(halves("w", reg.DeadlineLo, reg.DeadlineHi), [0n, future]);
assert.deepEqual(words("r", reg.Status), [BigInt(Armed | Pending), 0n, BigInt(Armed), BigInt(Armed)]);
assert.deepEqual(words("w", reg.Command), [BigInt(Set), BigInt(Cancel), BigInt(Set)]);
assert.deepEqual(halves("w", reg.OffsetLo, reg.OffsetHi), [3600000000000n]);
assert.deepEqual(Array.from({ length: 12 }, (_, i) => marks.getBigUint64(i * 8, true)),
  [first, 0n, BigInt(Armed | Pending), 0n, 0n, 0n, sample, future, future, BigInt(Armed), BigInt(Armed), last]);
const reads = access.filter(([op]) => op === "r").length;
assert.equal(reads, 46);
assert.equal(access.length - reads, 9);
// The clock bridge must not cover either neighboring address or the TRNG window.
const trng = BigInt(Entropy.Hardware.Entropy.BarBaseBytes);
for (const outside of [address(-1), address(BarSizeBytes), trng]) {
  assert.throws(() => installed.memory.loadWord(outside, 1), /unmapped memory/u);
}
assert.equal(routeClockAccess(trng * 8n, 32, false, 0n).hit, false);
assert.equal(EntropySeat.Hardware.Motherboard.routeEntropyAccess(physical(reg.Magic), 32, false, 0n).hit, false);
const mapping = Iommu.Hardware.Iommu.runIommuSelfCheck();
const dma = Combined.Hardware.Dma.runDmaIommuSelfCheck();
const { seatIommu, iommuSeatInfo, routeIommuAccess } = IommuSeat.Hardware.Motherboard;
seatIommu();
const { baseBytes, barBytes } = iommuSeatInfo();
assert.equal(baseBytes % 4096, 0);
const ioBase = BigInt(baseBytes);
assert.equal(routeIommuAccess(ioBase * 8n, 64, false, 0n).ok, false);
assert.equal(routeIommuAccess((ioBase + 1n) * 8n, 32, true, 0n).ok, false);
const holes = compileCheck('iommu-hole', [path.join(driver, 'iommuhole.obr')], ['-I', driver]);
const ioOps = [];
function ioTransfer(offset, width, writing, data) {
  assert.equal(width, 4);
  assert.equal(offset % 4n, 0n);
  const result = routeIommuAccess((ioBase + offset) * 8n, 32, writing, data);
  assert.ok(result.hit && result.ok);
  ioOps.push([writing, Number(offset), writing ? data : result.value]);
  return result.value;
}
const holeMachine = new Runtime.Hardware.Cpu.ZbinRuntime({ extraMappings: [{
  kind: 'bridge', start: ioBase, length: BigInt(barBytes), readable: true, writable: true,
  read: (offset, width) => ioTransfer(offset, width, false, 0n),
  write: (offset, data, width) => ioTransfer(offset, width, true, data),
}] }).loadExecutable(holes);
const holeResult = holeMachine.core.runSlice(100000);
assert.equal(holeResult.kind, 'halt', holeResult.fault?.message);
assert.equal(holeMachine.core.getRegister(0), 0n);
assert.deepEqual(ioOps, [[false, 44, 0n], [true, 44, 7n], [false, 44, 0n]]);
console.log(JSON.stringify({ reads, writes: 9, r0: 0, iommu: mapping.cases, dma: dma.cases }));
