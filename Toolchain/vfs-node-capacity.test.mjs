/**
 * L43 regression: the kernel VFS node table grows on demand, dynamic nodes no
 * longer start at hardcoded id 300, names no longer use the 512-node fixed
 * addressed region, and static-node protection uses a per-node system flag.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSupervisorCapacity } from "./fixtures/capacity-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const node = read("ZerOS-PRO/Kernel/Fs/vfs/Node.obr");
const vfs = read("ZerOS-PRO/Kernel/Fs/vfs.mr");
const init = read("ZerOS-PRO/Kernel/Fs/vfs/Init.obr");
const nasfd = read("ZerOS-PRO/Kernel/Fs/nasfd.obr");
const pathSource = read("ZerOS-PRO/Kernel/Fs/vfs/Path.obr");
const bench = read("ZerOS-PRO/Kernel/Test/bench.obr");

/* Old fixed 512 table / 512 scan end / fixed 64-byte node name region are gone. */
for (const bad of [
  "return 512L;",
  "new array[NodeEnt](512)",
  "static var[long] end = 512L",
  "value > 512L",
  "long node = 300L",
  "node < 300L",
  "node >= 300L",
  "vfsNameBits",
]) {
  assert.ok(!node.includes(bad), `Node.obr has no fixed cap pattern: ${bad}`);
}
for (const bad of ["parent < 300L", "node < 300L", "node >= 300L"]) {
  assert.ok(!nasfd.includes(bad), `nasfd.obr has no hardcoded 300 boundary: ${bad}`);
}
assert.ok(!init.includes("created < 300L"), "Init selftest has no fixed 300 boundary");

/* Dynamic table growth, dynamic string basename storage, and system flag. */
assert.ok(node.includes("const long VfsInitialSlots = 320L;"));
assert.ok(node.includes("long system;"));
assert.ok(node.includes("string baseName;"));
assert.ok(node.includes("deRfun vfsSlotsFor(long need): array[NodeEnt]"));
assert.ok(node.includes("table = next;"));
assert.ok(node.includes("table = vfsSlotsFor(nextCap);"));
assert.ok(node.includes("deRfun vfsCapacity(): long"));
assert.ok(node.includes("return (long)length(vfsSlots());"));
assert.ok(node.includes("deRfun vfsSystem(long node): long"));
assert.ok(node.includes("table[node].baseName = path.sub(start, count);"));
assert.ok(!node.includes("vfsNameBits"));
assert.ok(vfs.includes("deRfun vfsSystem(long node): long;"));
assert.ok(node.includes("if (vfsSystem(node) == 1L) {"));
assert.ok(nasfd.includes("vfsSystem(parent) == 1L"));
assert.ok(nasfd.includes("if (vfsSystem(node) == 1L) {"));

/* Hash index falls back to node scan instead of imposing the 1024 bucket cap. */
assert.ok(pathSource.includes("vfsIndexReady(3L);"));
assert.ok(pathSource.includes("vfsIndexReady(2L);"));
assert.ok(pathSource.includes("if (vfsIndexReady(0L) == 2L) {"));

/* Capacity probe crosses two growth steps and starts after installed nodes. */
assert.ok(vfs.includes("deRfun vfsCapacityCheck(): long;"));
assert.ok(node.includes("deRfun vfsCapacityCheck(): long"));
assert.ok(node.includes("while (made < 350L)"));
assert.ok(node.includes("if (first != VfsInstalledEnd)"));
assert.ok(node.includes("if (last < 640L || vfsCapacity() <= last)"));
assert.ok(node.includes("vfsResolveUser(13L, 78757500L)"));
assert.ok(bench.includes("if (mode == 7L) { return vfsCapacityCheck(); }"));

assert.equal(runSupervisorCapacity(`import vfs;
deRfun main(): int {
  if (vfsInit() != 0L) return 1;
  return (int)vfsCapacityCheck();
}`), 0, "real VFS growth/lookup/cleanup probe");

console.log("vfs-node-capacity: dynamic NodeEnt growth, string basenames, system flag, >512/>640 probe");
