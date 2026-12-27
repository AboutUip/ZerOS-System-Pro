/**
 * L46 regression: pipe slots and each pipe's byte ring grow on demand; the old
 * fixed 64-pipe/64 KiB layout and the 4 KiB small-write atomic threshold are gone.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const pipe = read("ZEROS-PRO/Kernel/Fs/pipe.obr");
const header = read("ZEROS-PRO/Kernel/Fs/pipe.mr");
const bench = read("ZEROS-PRO/Kernel/Test/bench.obr");
const machine = read("ZEROS-PRO/Kernel/Mm/machine.mr");
const spec = JSON.parse(read("ZEROS-PRO/Hardware/Machine/MachineSpec.json"));
const generator = read("Toolchain/gen-machine-layout.mjs");

/* Old fixed caps, fixed layout region and fixed 4 KiB threshold leave the main path. */
assert.ok(!header.includes("PipeOctets = 65536L"), "pipe header has no fixed 64 KiB capacity");
assert.ok(!pipe.includes("MachinePipeCount"), "pipe table does not use fixed MachinePipeCount");
assert.ok(!pipe.includes("MachineMemSlotTableOriginBits"), "pipe ring no longer sits in a fixed layout slot");
assert.ok(!pipe.includes("PipeOctets"), "pipe implementation has no fixed PipeOctets constant");
assert.ok(!pipe.includes("new array[PipeBuffer](64)"), "pipe slot table is not fixed at 64 slots");
assert.ok(!pipe.includes("count <= 4096L"), "small-write atomic threshold is not fixed at 4 KiB");
assert.ok(!pipe.includes("MachinePipe"), "pipe uses no fixed machine pipe region");
for (const key of ["PipeCount", "PipeStrideBits", "PipeBaseBits", "PipeBytes", "PipeDataBaseBits", "PipeDataBytes"]) {
  assert.ok(!machine.includes(`Machine${key}`), `machine layout retires ${key}`);
  assert.ok(!generator.includes(`pipe${key.slice(0, 1).toLowerCase()}${key.slice(1)}`), `generator retires pipe${key}`);
}
assert.ok(!("pipeCount" in spec.kernel), "MachineSpec has no fixed pipeCount");
assert.ok(!("pipeStrideBits" in spec.kernel), "MachineSpec has no fixed pipeStrideBits");

/* Dynamic slot table and dynamic packed byte ring. */
assert.ok(header.includes("const long PipeInitialSlots = 8L;"));
assert.ok(header.includes("const long PipeInitialOctets = 8192L;"));
assert.ok(header.includes("deRfun pipeCapacity(): long;"));
assert.ok(header.includes("deRfun pipeSlotCapacity(long id): long;"));
assert.ok(header.includes("deRfun pipeAtomicBytes(long id): long;"));
assert.ok(pipe.includes("deRfun pipeSlots(long need): array[PipeBuffer]"));
assert.ok(pipe.includes("new array[PipeBuffer](PipeInitialSlots)"));
assert.ok(pipe.includes("buffers = next;"));
assert.ok(pipe.includes("deRfun pipeGrow(PipeBuffer ring, long need): long"));
assert.ok(pipe.includes("kernelArenaAlloc(nextCap * 8L)"));
assert.ok(pipe.includes("memory::move(ring.ringBase + ringPos * 8L, sourceBit, len)"));
assert.ok(pipe.includes("memory::move(destBit, ring.ringBase + ringPos * 8L, len)"));
assert.ok(pipe.includes("kernelArenaFree(ring.ringBase, ring.cap * 8L)"));
assert.ok(pipe.includes("ring.ringBase = nextBase;"));
assert.ok(pipe.includes("ring.cap = nextCap;"));
assert.ok(pipe.includes("deRfun pipeSend(long id, long pos, long count): long"));
assert.ok(pipe.includes("if (count > ring.cap)"));
assert.ok(pipe.includes("pipeGrow(ring, count)"));
assert.ok(pipe.includes("if (count > room)"));
assert.ok(pipe.includes("return -11L;"));
assert.ok(pipe.includes("deRfun pipePut(long id, long value): long"));
assert.ok(pipe.includes("ring.count >= ring.cap"));
assert.ok(pipe.includes("deRfun pipeAtomicBytes(long id): long"));
assert.ok(pipe.includes("return pipeSlotCapacity(id);"));

/* Kernel capacity probe covers >64 simultaneous pipes, 1 MiB pipe, >4 KiB atomic
   write behavior and wrap/cleanup; benchGate mode 8 exposes it to the real guest. */
assert.ok(bench.includes("if (mode == 8L) { return benchPipeCapacity(); }"));
assert.ok(bench.includes("deRfun benchPipeCapacity(): long"));
assert.ok(bench.includes("while (made < 70L)"));
assert.ok(bench.includes("pipeCapacity() < 70L"));
assert.ok(bench.includes("long big = 1048576L;"));
assert.ok(bench.includes("pipeSend(bigId, srcBit, big)"));
assert.ok(bench.includes("pipeSend(small, patternBit, 5000L) != -11L"));
assert.ok(bench.includes("while (moved < big)"));
assert.ok(bench.includes("memory::compare(chunkBit, srcBit + moved * 8L, chunk) != 0L"));
assert.ok(bench.includes("pipeSlotCapacity(small) != 0L"));

console.log("pipe-capacity: dynamic pipe slots/rings, no fixed 64/64KiB/4KiB threshold, >64/1MiB/5KiB probes");
