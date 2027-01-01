import assert from "node:assert/strict";
import path from "node:path";
import { compileCheck, hardware, loadHardware, p } from "../../../../Toolchain/Build/CheckRuntime.mjs";

const driver = path.join(p.product, "Kernel/Drv");
const image = compileCheck("clock-command-sequence", [
  path.join(hardware, "Clock/Test/ClkCommandSequence.obr"), path.join(driver, "clkdeadline.obr"),
], ["-I", driver]);
const { Runtime, Timer, Window, Registers, Commands } = await loadHardware({
  Timer: "Clock/Host/TimerDevice", Window: "Clock/Config/ClockWindow",
  Registers: "Clock/Enum/TimerRegister", Commands: "Clock/Enum/TimerCommand",
});
const timer = Timer.Hardware.Clock.createTimerDevice({ now: () => 1n, coreCount: 1 });
const { BarBaseBytes, BarSizeBytes } = Window.Hardware.Clock;
const reg = Registers.Hardware.Clock.TimerRegister;
const { Set, Cancel, Stop, Continue } = Commands.Hardware.Clock.TimerCommand;
const accesses = [];

function access(offset, width, writing, value = 0n) {
  assert.equal(width, 4);
  assert.equal(offset % 4n, 0n);
  const byte = Number(offset);
  const word = Number(BigInt.asUintN(32, value));
  const result = writing ? timer.write(byte, 32, word) : timer.read(byte, 32);
  assert.equal(result.ok, true, `clock register ${byte}`);
  accesses.push(writing ? ["write", byte, word] : ["read", byte]);
  return BigInt(result.value ?? 0);
}

const { core } = new Runtime.Hardware.Cpu.ZbinRuntime({ extraMappings: [{
  kind: "bridge", start: BigInt(BarBaseBytes), length: BigInt(BarSizeBytes), readable: true, writable: true,
  read: (offset, width) => access(offset, width, false),
  write: (offset, data, width) => access(offset, width, true, data),
}] }).loadExecutable(image);
const result = core.runSlice(100000);
assert.equal(result.kind, "halt", result.fault?.message);
assert.equal(core.getRegister(0), 0n, "guest command, readback and closed-window assertions");
const read = (...offsets) => offsets.map(offset => ["read", offset]);
assert.deepEqual(accesses, [
  ["write", reg.DeadlineLo, 7], ["write", reg.DeadlineHi, 7],
  ...[Set, Cancel, Stop, Continue, Set, Stop, Continue]
    .flatMap(command => [["write", reg.Command, command], ["read", reg.Status]]),
  ...read(reg.DeadlineLo, reg.DeadlineHi, reg.CoreSelect, reg.Mode),
  ...read(reg.Magic, reg.Version, reg.Status, reg.DeadlineLo, reg.DeadlineHi),
]);
console.log(`ZCLK2 command sequence: 7 commands, ${accesses.length} aligned 4 B accesses, r0=0`);
