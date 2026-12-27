/**
 * Host-side ZIRQ2 bridge regression: 64 CPU slots, priority/affinity MMIO
 * read/write, affinity filtering across CPUs above the old 8-core limit, and
 * the single EOI path.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Irq } from "./Bootstrap/CpuIrq";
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
assert.equal(completeCpuIrq(63, 23)?.line, 23);
assert.equal(eoiCpuIrq(63, 23).ok, true);

await runCpuIrqTest({ op: "reset" });
console.log("cpu-irq host test ok: 64 cpu slots, priority/affinity mmio, affinity routing, eoi");
