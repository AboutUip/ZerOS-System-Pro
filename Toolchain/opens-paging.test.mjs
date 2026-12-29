/**
 * L50 regression: opens lists all processes/FDs/paths via cursor pagination,
 * instead of scanning only 128 PIDs / 32 FDs / 64 rows / 4096 bytes / 48-byte paths.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const opens = read("ZerOS-PRO/Kernel/Fs/opens.obr");
const opensHeader = read("ZerOS-PRO/Kernel/Fs/opens.mr");
const lsof = read("ZerOS-PRO/Resource/Bin/lsof.obr");
const procLib = read("Compiler/ObrCompiler/lib/obr/proc/proc.obr");
const procHeader = read("Compiler/ObrCompiler/lib/obr/proc/proc.mr");
const guestsvc = read("ZerOS-PRO/Kernel/Exec/guestsvc.obr");
const fd = read("ZerOS-PRO/Kernel/Fs/fd.obr");
const fdHeader = read("ZerOS-PRO/Kernel/Fs/fd.mr");

/* Old per-listing caps leave opens.obr and lsof.obr. */
for (const needle of ["pid <= 128L", "slot < 32L", "rows < 64L", "long cap = 4096L", "if (n > 48)", "cap = 4096L"]) {
  assert.ok(!opens.includes(needle), `opens.obr retires fixed listing cap: ${needle}`);
}
assert.ok(!opens.includes("前 32"), "opens comment no longer claims 32 slots");
assert.ok(!opens.includes("最长 48"), "opens comment no longer claims 48-byte path");
assert.ok(!lsof.includes("bytes > 4096L"), "lsof no longer truncates page at 4096 bytes");

/* Cursor paging across all live processes and their actual dynamic FD tables. */
assert.ok(opens.includes("const long OpensCursorStride = 4294967296L;"));
assert.ok(opens.includes("deRfun opensFill(long home, long caller): long"));
assert.ok(opens.includes("deRfun opensRowLen("));
assert.ok(opens.includes("deRfun opensRow("));
assert.ok(opens.includes("fdSlotCount(table)"));
assert.ok(opens.includes("procFdTable(pid)"));
assert.ok(opens.includes("procCapacity()"));
assert.ok(opens.includes("query(1L, 9L, caller)"));
assert.ok(opens.includes("memory::store64(used, home + 128L);"));
assert.ok(opens.includes("memory::store64(next, home + 320L);"));
assert.ok(opens.includes("return -28L;"));
assert.ok(opens.includes("vfsPathOf(node)"));
assert.ok(!opens.includes("if (n > 48)"));
assert.ok(opensHeader.includes("opensFill(long home, long caller): long;"));
assert.ok(opensHeader.includes("+192") && opensHeader.includes("+256") && opensHeader.includes("+320"));

assert.ok(fd.includes("deRfun fdSlotCount(long table): long"));
assert.ok(fdHeader.includes("deRfun fdSlotCount(long table): long;"));
assert.ok(procLib.includes("deRfun obr::proc::lsofPage(long home, long cursor, long capacity): long"));
assert.ok(procLib.includes("memory::store64(cursor, home + 192L);"));
assert.ok(procLib.includes("memory::store64(capacity, home + 256L);"));
assert.ok(procHeader.includes("lsofPage(long home, long cursor, long capacity): long;"));
assert.ok(guestsvc.includes("return opensFill(home, caller);"));

/* lsof streams every page and handles short writes with writeFrom. */
assert.ok(lsof.includes("const long LsofPageBytes = 32768L;"));
assert.ok(lsof.includes("long cursor = 0L;"));
assert.ok(lsof.includes("obr::proc::lsofPage(home, cursor, LsofPageBytes)"));
assert.ok(lsof.includes("obr::proc::slot(home, 128L)"));
assert.ok(lsof.includes("obr::proc::slot(home, 320L)"));
assert.ok(lsof.includes("obr::proc::writeFrom(home, 1L, 0L, home + 131072L + sent * 8L, bytes - sent)"));
assert.ok(lsof.includes("if (next == 0L)"));
assert.ok(lsof.includes("cursor = next;"));

console.log("opens-paging: opens scans all PIDs/FD capacities/full paths via cursor pages; lsof streams every page; old 128/32/64/4096/48 caps retired");
