/**
 * Host-side ZIRQ2 bridge regression: 64 CPU slots, priority/affinity MMIO
 * read/write, affinity filtering across CPUs above the old 8-core limit, and
 * the single EOI path.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { coreSource, instructions, ram } from "./zcp3-migration-fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `${coreSource.replace("./ZerOS-PRO/Hardware/Cpu/Native/Zcp3Core", "./Native/Zcp3Core")}
      import { ZerOS as Irq } from "./Bootstrap/CpuIrq";
      export const runCpuIrqTest = Irq.Hardware.Cpu.runCpuIrqTest;
      export const zirq1MmioRead = Irq.Hardware.Cpu.zirq1MmioRead;
      export const zirq1MmioWrite = Irq.Hardware.Cpu.zirq1MmioWrite;
      export const peekCpuIrq = Irq.Hardware.Cpu.peekCpuIrq;
      export const pickCpuIrq = Irq.Hardware.Cpu.pickCpuIrq;
      export const completeCpuIrq = Irq.Hardware.Cpu.completeCpuIrq;
      export const eoiCpuIrq = Irq.Hardware.Cpu.eoiCpuIrq;
      export const cpuIrqSnapshot = Irq.Hardware.Cpu.cpuIrqSnapshot;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "cpu-irq-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const {
  Cpu,
  runCpuIrqTest,
  zirq1MmioRead,
  zirq1MmioWrite,
  peekCpuIrq,
  pickCpuIrq,
  completeCpuIrq,
  eoiCpuIrq,
  cpuIrqSnapshot,
} = module;

const RegisterPageBits = 0xffff0000n;
const regAddress = (offset) => RegisterPageBits + BigInt(offset) * 8n;
const mmioRead = (offset) => zirq1MmioRead(regAddress(offset), 32);
const mmioWrite = (offset, value) => zirq1MmioWrite(regAddress(offset), 32, BigInt(value >>> 0));

const reset = await runCpuIrqTest({ op: "reset" });
assert.equal(reset.ok, true);

/* 64 CPU slots are addressable, including CPUs above the old 8-core limit. */
const empty = cpuIrqSnapshot();
assert.equal(empty.cpus.length, 64);
assert.equal(empty.cpus[63].cpu, 63);

/* Register line 22 on CPU 14 only. */
let result = await runCpuIrqTest({ op: "register", line: 22, trigger: "level", priority: 5, affinity: "0x4000" });
assert.equal(result.ok, true);

const priorityOffset = 0x100 + 22 * 4;
const affinityOffset = 0x180 + 22 * 8;
assert.equal(mmioRead(priorityOffset).value, 5n);
assert.equal(mmioRead(affinityOffset).value, 0x4000n);
assert.equal(mmioRead(affinityOffset + 4).value, 0n);

/* PRIO write, invalid PRIO rejection, and affinity low/high writes. */
assert.equal(mmioWrite(priorityOffset, 7).code, "OK");
assert.equal(mmioRead(priorityOffset).value, 7n);
const badPriority = mmioWrite(priorityOffset, 16);
assert.equal(badPriority.ok, true);
assert.equal(badPriority.code, "INVALID_PRIORITY");
assert.equal(mmioRead(priorityOffset).value, 7n);

assert.equal(mmioWrite(affinityOffset, 0x4000).code, "OK");
assert.equal(mmioWrite(affinityOffset + 4, 0x100).code, "OK");
assert.equal(mmioRead(affinityOffset).value, 0x4000n);
assert.equal(mmioRead(affinityOffset + 4).value, 0x100n);
assert.equal(cpuIrqSnapshot().controller.lines[22].affinity, 0x10000004000n);

/* Route back to CPU 14 only and raise through the MMIO RAISE register. */
assert.equal(mmioWrite(affinityOffset, 0x4000).code, "OK");
assert.equal(mmioWrite(affinityOffset + 4, 0).code, "OK");
assert.equal(mmioWrite(0x030, 1 << 22).code, "OK");
assert.equal(peekCpuIrq(13), null);
assert.equal(peekCpuIrq(15), null);
const peek = peekCpuIrq(14);
assert.equal(peek?.line, 22);
assert.equal(peek?.vector, 54);
const picked = pickCpuIrq(14);
assert.equal(picked?.line, 22);
const completed = completeCpuIrq(14, 22);
assert.equal(completed?.line, 22);
assert.equal(completed?.needsEoi, true);
assert.equal(eoiCpuIrq(14, 22).ok, true);
assert.equal(cpuIrqSnapshot().cpus[14].delivered >= 1, true);

/* Destination bit above 31 is accepted by the 64-bit affinity mask. */
result = await runCpuIrqTest({ op: "register", line: 23, trigger: "level", priority: 3, affinity: "0x8000000000000000" });
assert.equal(result.ok, true);
assert.equal(mmioWrite(0x030, 1 << 23).code, "OK");
assert.equal(peekCpuIrq(32), null);
const high = peekCpuIrq(63);
assert.equal(high?.line, 23);
assert.equal(high?.vector, 55);
assert.equal(pickCpuIrq(63)?.line, 23);
const irqStack = Buffer.alloc(4096);
const scratch = Buffer.alloc(8);
const entry = 32n;
const code = instructions(Cpu,
  ["add", 4, 4, 5], ["halt"],
  ["store", 0, 3, 2, 0, 8], ["const", 4, 0, 0, 0, 0, 999n], ["trapret", 0, 1]);
const core = new Cpu.Zcp3Core(new Cpu.Zcp3Memory([ram(0, code, "rx"), ram(4096, irqStack), ram(8192, scratch)]));
core.setRegister(3, 8192n);
core.setRegister(4, 11n);
core.setRegister(5, 7n);
core.armInterruptTrapStack(8192n);
const interrupted = core.state();
assert.equal(core.enterExternalTrap(8192n, BigInt(high.vector)), false, "non-executable handler is refused");
assert.deepEqual(core.state(), interrupted);
assert.equal(core.enterExternalTrap(entry, BigInt(high.vector)), true);
const outer = core.state();
assert.equal(core.enterExternalTrap(entry, 1n), true, "simultaneously pending IRQ stacks a second frame");
assert.equal(core.state().trapDepth, 2);
assert.equal(core.getRegister(1), outer.registers[1] - BigInt(Cpu.Zcp3TrapFrameBytes));
core.runSlice(1);
const busy = core.state();
assert.equal(core.enterExternalTrap(entry, 2n), false, "no new entry can overwrite a live handler's locals");
assert.deepEqual(core.state(), busy);
assert.equal(scratch.readBigUInt64LE(), 1n);
core.runSlice(2);
assert.deepEqual({ ...core.state(), retired: outer.retired }, outer, "trapret restores the intact outer frame");
const restored = core.runSlice(3);
assert.equal(restored.kind, "limit");
assert.equal(scratch.readBigUInt64LE(), 55n);
assert.deepEqual({ ...restored.state, retired: interrupted.retired }, interrupted);
assert.equal(completeCpuIrq(63, 23)?.line, 23);
assert.equal(eoiCpuIrq(63, 23).ok, true);
assert.equal(core.runSlice(2).kind, "halt");
assert.equal(core.getRegister(4), 18n);

await runCpuIrqTest({ op: "reset" });
console.log("cpu-irq: 64 CPU slots, priority/affinity MMIO, ZCP3 handler/trapret, executable protection and EOI");
