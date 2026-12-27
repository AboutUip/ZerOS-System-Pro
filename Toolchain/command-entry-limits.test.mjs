/**
 * L42 regression: ls has no fixed per-directory entry or operand count cap,
 * and tree allocates per-level arrays from the actual directory size.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const ls = read("ZerOS-PRO/Resource/Bin/ls.obr");
const tree = read("ZerOS-PRO/Resource/Bin/tree.obr");

/* No fixed 1024/65536 entry caps, no fixed operand-array limits. */
assert.ok(!ls.includes("LsMaxEntries"), "ls has no fixed LsMaxEntries index cap");
assert.ok(!ls.includes("LsNamePools"), "ls has no fixed name-pool count");
assert.ok(!ls.includes("dirN >= 64L"), "ls does not cap directory operands at 64");
assert.ok(!ls.includes("fileN >= 1024L"), "ls does not cap file operands at 1024");
assert.ok(!ls.includes("too many entries"), "ls no longer reports a fixed entry cap");
assert.ok(!ls.includes("too many arguments"), "ls no longer reports an operand-array cap");
assert.ok(!ls.includes("65536L * 256L"), "ls recursive child pool is not a fixed 2 MiB");

/* Dynamic page maps, dynamic operand lists and dynamically grown index table. */
assert.ok(ls.includes("const long LsMapSlots = 512L;"));
assert.ok(ls.includes("deRfun mapBlockAlloc(): long"));
assert.ok(ls.includes("deRfun mapBlock(long root, long index, long allocBits): long"));
assert.ok(ls.includes("long block = mapBlock(base, chunk, LsEntryChunk * LsEntryStride)"));
assert.ok(ls.includes("long block = mapBlock(opt + LsNameTable, pool, LsNamePoolBits + 64L)"));
assert.ok(ls.includes("list[long] dirAts = new list[long]();"));
assert.ok(ls.includes("list[long] dirLens = new list[long]();"));
assert.ok(ls.includes("path = obr::proc::alloc(home, n * 8L);"));
assert.ok(ls.includes("deRfun orderEntries(long home, long opt, long base, long n): long"));
assert.ok(ls.includes("long block = obr::proc::alloc(home, nextCap * 64L);"));
assert.ok(ls.includes("memory::move(next, pool, at / 8L);"));
assert.ok(ls.includes("一层的项数和操作数个数按实际需要动态分配"));

/* tree already allocates per-level arrays from the actual entry list. */
assert.ok(tree.includes("list[string] found = new list[string]();"));
assert.ok(tree.includes("found = obr::dir::names(path);"));
assert.ok(tree.includes("int capacity = total < 1 ? 1 : total;"));
assert.ok(tree.includes("array[string] names = new array[string](capacity);"));
assert.ok(!tree.includes("stored >= 256"), "tree no longer stops at 256 entries");
assert.ok(!tree.includes("too many entries"), "tree no longer reports a 256-entry cap");
assert.ok(tree.includes("不再停在 256"));

console.log("command-entry-limits: ls dynamic entry/operand/index tables; tree per-level dynamic arrays");
