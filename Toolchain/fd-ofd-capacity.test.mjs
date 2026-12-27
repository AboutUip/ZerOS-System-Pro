/**
 * L45 regression: per-process FD tables and the global OFD table grow on demand;
 * the old fixed 256 FD and 8192/16384 OFD boundaries are gone, and CLOEXEC is not
 * packed into the OFD id.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const fd = read("ZEROS-PRO/Kernel/Fs/fd.obr");
const fdHeader = read("ZEROS-PRO/Kernel/Fs/fd.mr");
const bench = read("ZEROS-PRO/Kernel/Test/bench.obr");
const auth = read("ZEROS-PRO/Kernel/Sys/auth.obr");

/* No fixed old caps or CLOEXEC id packing. */
assert.ok(!fd.includes("new array[FdSlot](256)"), "FD table is not fixed to 256 slots");
assert.ok(!fd.includes("new array[OfdSlot](8192)"), "OFD table is not fixed to 8192 slots");
assert.ok(!fd.includes("FdSlotCloexec"), "CLOEXEC is not packed into the OFD number");
assert.ok(!fd.includes("fdBareOfd"), "no OFD id bit-unpacking helper remains");
assert.ok(!fd.includes("fdCloexecPacked"), "no packed CLOEXEC helper remains");
for (const bad of ["fd >= 256L", "target >= 256L", "first >= 256L", "index < 256L", "index < start && index < 256L", "ofd >= 8192L", "index < 8192L", "value > 256L", "value > 8192L", "value > 8192L"]) {
  assert.ok(!fd.includes(bad), `no fixed cap pattern: ${bad}`);
}
assert.ok(!auth.includes("ttyFd >= 256L"), "authMint does not reject valid high tty FDs by a fixed cap");
assert.ok(!auth.includes("sessionFd >= 256L"), "authCommit does not reject valid high session FDs by a fixed cap");

/* Dynamic growth structures. */
assert.ok(fd.includes("const long FdInitialSlots = 64L;"));
assert.ok(fd.includes("const long OfdInitialSlots = 64L;"));
assert.ok(fd.includes("long used;\n  long ofd;\n  long cloexec;"));
assert.ok(fd.includes("deRfun fdSlotsFor(long table, long need): array[FdSlot]"));
assert.ok(fd.includes("tables[table].slots = next;"));
assert.ok(fd.includes("tables[index].slots = new array[FdSlot](FdInitialSlots);"));
assert.ok(fd.includes("deRfun ofdTable(long need): array[OfdSlot]"));
assert.ok(fd.includes("new array[OfdSlot](OfdInitialSlots)"));
assert.ok(fd.includes("table = next;"));
assert.ok(fd.includes("array[OfdSlot] grown = ofdTable(nextCap);"));
assert.ok(fd.includes("deRfun ofdAlloc(long node, long flags, long pipeId): long"));
assert.ok(fd.includes("at.cloexec = flags == FdCloexec ? 1L : 0L;"));
assert.ok(fd.includes("to.cloexec = from.cloexec;"));
assert.ok(fd.includes("at.cloexec == 1L"));

/* Capacity checks cover >256 FD, >512 target, OFD >8192 and >16384, and cleanup negatives. */
assert.ok(fdHeader.includes("deRfun fdCapacityCheck(): long;"));
assert.ok(fd.includes("deRfun fdCapacityCheck(): long"));
assert.ok(fd.includes("while (opened < 260L)"));
assert.ok(fd.includes("last < 256L"));
assert.ok(fd.includes("fdDup3(table, first, 300L, FdCloexec)"));
assert.ok(fd.includes("fdDup2(table, first, 600L)"));
assert.ok(fd.includes("while (got < 16400L)"));
assert.ok(fd.includes("highOfd < 16384L"));
assert.ok(fd.includes("ofdRef(highOfd) != -9L || ofdPut(highOfd) != -9L"));
assert.ok(bench.includes("if (mode == 6L) { return fdCapacityCheck(); }"));

console.log("fd-ofd-capacity: dynamic FD/OFD growth, independent CLOEXEC, >256/>8192/>16384 probes");
