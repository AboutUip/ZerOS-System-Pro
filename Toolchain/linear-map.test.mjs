/**
 * B1/C2 boundary regression for LinearMap: final-page EOF zero fill, logical
 * length fault, and stale accesses after unmap.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  entryPoints: [path.join(repo, "ZerOS-PRO/Hardware/Cpu/Map/LinearMap.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { createLinearMap, bringIn, bringInRanges } = module.ZerOS.Hardware.Cpu;

const page = 4096;
const origin = 0x100000n;
const map = createLinearMap(origin, origin + BigInt(page * 2));
const address = map.map(7, 9, 100);
assert.equal(address, origin);
assert.equal(map.touch(address, 100).kind, "fill");

const memory = new Uint8Array(page);
const bytes = new Uint8Array(100).map((_, index) => (index * 13 + 7) & 0xff);
await bringIn(
  map,
  address,
  1,
  async (request) => {
    assert.equal(request.offset, 0n);
    assert.equal(request.count, 100);
    return bytes.slice();
  },
  (at, data) => {
    const offset = Number(at - address);
    memory.set(data, offset);
  },
);
assert.deepEqual(Array.from(memory.subarray(0, 100)), Array.from(bytes), "payload copied");
assert.ok(memory.subarray(100).every((value) => value === 0), "EOF tail within final page zero-filled");
assert.equal(map.touch(address, 1).kind, "ready", "resident page ready");
assert.equal(map.touch(address + 99n, 1).kind, "ready", "last logical byte ready");
assert.equal(map.touch(address + 100n, 1).kind, "fault", "byte after logical EOF faults");
assert.equal(map.touch(address + BigInt(page), 1).kind, "fault", "padded final page beyond EOF faults");

map.unmap(address, 100);
assert.equal(map.touch(address, 1).kind, "fault", "unmapped range faults");

/* A carry that resolves after unmap must not write or resurrect the mapping. */
const staleMap = createLinearMap(origin, origin + BigInt(page));
const staleAddress = staleMap.map(2, 3, 32);
assert.equal(staleAddress, origin);
let releaseCarry = null;
let staleWrites = 0;
const pending = bringIn(
  staleMap,
  staleAddress,
  1,
  async () => {
    await new Promise((resolve) => {
      releaseCarry = resolve;
    });
    return new Uint8Array(32);
  },
  () => {
    staleWrites += 1;
  },
);
await Promise.resolve();
assert.ok(staleMap.unmap(staleAddress, 32));
releaseCarry();
await assert.rejects(pending, /map request was rejected/);
assert.equal(staleWrites, 0, "stale carry did not write");
assert.equal(staleMap.liveCount(), 0, "stale carry did not resurrect mapping");
assert.equal(staleMap.map(2, 3, 32), staleAddress, "same address remaps with a fresh generation");
assert.equal(staleMap.touch(staleAddress, 1).kind, "fill", "remapped address is not marked resident by stale carry");

/* The shipped machine arena reserves at least the single-map maximum and
   accepts mappings above the old 64 MiB pool. */
const layoutBuilt = await build({
  entryPoints: [path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const layoutModule = await import("data:text/javascript;base64," + Buffer.from(layoutBuilt.outputFiles[0].contents).toString("base64"));
const machine = layoutModule.ZerOS.Hardware.Machine;
const header = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Mm/machine.mr"), "utf8");
const bounds = new Map([...header.matchAll(/^const long MachineMapArena(Origin|End)Bytes = (\d+)L;/gm)]
  .map(([, name, value]) => [name, BigInt(value)]));
const machineOrigin = bounds.get("Origin");
const machineEnd = bounds.get("End");
assert.equal(machineOrigin * 8n, BigInt(machine.MapArenaOriginBits));
assert.equal(machineEnd * 8n, BigInt(machine.MapArenaEndBits));
const machineArena = createLinearMap(machineOrigin, machineEnd);
assert.ok(machineEnd - machineOrigin >= 256n * 1024n * 1024n, "map arena holds the 256 MiB single-map maximum");
const big = machineArena.map(1, 2, 65 * 1024 * 1024);
assert.equal(big, machineOrigin);
const bigRegion = machineArena.region(big, 65 * 1024 * 1024);
assert.ok(bigRegion && bigRegion.octets >= 65 * 1024 * 1024);
assert.ok(machineArena.unmap(big, 65 * 1024 * 1024));
const full = machineArena.map(1, 2, 268435456);
assert.equal(full, machineOrigin);
assert.equal(machineArena.map(1, 2, 1), null, "arena at single-map max is full");
assert.ok(machineArena.unmap(full, 268435456));

/* BigInt byte addresses past 4 GiB and past 2^53 stay exact; only local page indices become Number. */
for (const origin of [0x800000000n + 8n, 0x100000000n + 8n, (1n << 53n) + 0x1000n, (1n << 60n) + 0x80n]) {
  const huge = createLinearMap(origin, origin + BigInt(page * 2));
  const mapped = huge.map(5, 6, page);
  assert.equal(mapped, origin);
  assert.equal(huge.touch(origin + 8n, 8).kind, "fill");
  assert.equal(huge.touch(origin + BigInt(page) + 8n, 1).kind, "fault");
  assert.equal(huge.region(mapped, page).octets, BigInt(page));
  const fill = huge.touch(origin + 8n, 8);
  assert.equal(fill.kind, "fill");
  assert.equal(fill.pages[0].address, origin);
  assert.equal(fill.pages[0].offset, 0n);
}
/* Aligned 1 MiB cold mapping must coalesce contiguous missing pages into one carry. */
const coldOrigin = 0x200000000n;
const coldMap = createLinearMap(coldOrigin, coldOrigin + 1024n * 1024n);
const coldAddress = coldMap.map(4, 5, 1024 * 1024);
assert.equal(coldAddress, coldOrigin);
let coldCarries = 0;
const coldWrites = [];
const coldImage = new Uint8Array(1024 * 1024);
await bringInRanges(
  coldMap,
  coldAddress,
  1024 * 1024,
  async (run) => {
    coldCarries += 1;
    assert.equal(run.pageCount, 256);
    assert.equal(run.count, 1024 * 1024);
    assert.equal(run.offset, 0n);
    return coldImage.slice();
  },
  (at, bytes) => {
    coldWrites.push({ at, bytes });
  },
);
assert.equal(coldCarries, 1, "aligned 1 MiB cold map uses one carry request");
assert.equal(coldWrites.length, 1);
assert.equal(coldWrites[0].bytes.length, 1024 * 1024);
assert.equal(coldMap.touch(coldAddress, 1).kind, "ready");

/* Random one-byte page accesses are measured separately: each distinct page costs one page carry. */
const randomMap = createLinearMap(coldOrigin, coldOrigin + 1024n * 1024n);
const randomAddress = randomMap.map(4, 6, 1024 * 1024);
let randomCarries = 0;
let randomFetched = 0;
const pages = [255, 3, 127, 0, 64, 191, 17, 200, 88, 45, 230, 101, 150, 72, 9, 248];
for (const pageIndex of pages) {
  await bringInRanges(
    randomMap,
    randomAddress + BigInt(pageIndex * 4096),
    1,
    async (run) => {
      randomCarries += 1;
      assert.equal(run.pageCount, 1);
      assert.equal(run.offset, BigInt(pageIndex * 4096));
      randomFetched += run.count;
      return new Uint8Array(run.count);
    },
    () => {},
  );
}
assert.equal(randomCarries, pages.length);
assert.equal(randomFetched, pages.length * 4096);
for (const pageIndex of pages) {
  assert.equal(randomMap.touch(randomAddress + BigInt(pageIndex * 4096), 1).kind, "ready");
}
const randomRequested = pages.length;
const randomAmplification = randomFetched / randomRequested;

/* Mapping 256 MiB reserves only metadata; no backing ArrayBuffer is allocated up front. */
const beforeLazy = process.memoryUsage();
const lazyOrigin = 0x500000000n;
const lazyMap = createLinearMap(lazyOrigin, lazyOrigin + BigInt(256 * 1024 * 1024));
const lazyAddress = lazyMap.map(8, 9, 256 * 1024 * 1024);
assert.equal(lazyAddress, lazyOrigin);
const afterLazy = process.memoryUsage();
const lazyHeapDelta = afterLazy.heapUsed - beforeLazy.heapUsed;
const lazyArrayDelta = afterLazy.arrayBuffers - beforeLazy.arrayBuffers;
assert.ok(lazyHeapDelta < 32 * 1024 * 1024, `256MiB map needs only metadata, heap delta=${lazyHeapDelta}`);
assert.ok(lazyArrayDelta < 1024 * 1024, `256MiB map must not allocate backing ArrayBuffer, delta=${lazyArrayDelta}`);
assert.equal(lazyMap.touch(lazyAddress + BigInt(255 * 4096), 1).kind, "fill", "only touched page faults");

/* Same handle mapped at two addresses is an alias with independent resident pages, never overlapping. */
const aliasOrigin = 0x600000000n;
const aliasMap2 = createLinearMap(aliasOrigin, aliasOrigin + BigInt(4096 * 3));
const aliasA = aliasMap2.map(3, 7, 4096);
const aliasB = aliasMap2.map(3, 7, 4096);
assert.equal(aliasA, aliasOrigin);
assert.equal(aliasB, aliasOrigin + BigInt(4096));
assert.notEqual(aliasA, aliasB);
assert.equal(aliasMap2.touch(aliasA, 1).kind, "fill");
assert.equal(aliasMap2.touch(aliasB, 1).kind, "fill", "alias page resident state is per mapping");
await bringInRanges(aliasMap2, aliasA, 1, async () => new Uint8Array(4096), () => {});
assert.equal(aliasMap2.touch(aliasA, 1).kind, "ready");
assert.equal(aliasMap2.touch(aliasB, 1).kind, "fill");
assert.ok(aliasMap2.unmap(aliasA, 4096));
assert.equal(aliasMap2.touch(aliasA, 1).kind, "fault");
assert.equal(aliasMap2.touch(aliasB, 1).kind, "fill");
const aliasReuse = aliasMap2.map(4, 8, 4096);
assert.equal(aliasReuse, aliasA, "freed alias range is reused non-overlapping");
assert.equal(aliasMap2.map(5, 9, 8192), null, "overlapping/oversized mapping is rejected");

/* Tail page: partial EOF byte remains fault, zero-fill covers padded page only. */
const tailOrigin = 0x700000000n;
const tailMap = createLinearMap(tailOrigin, tailOrigin + BigInt(4096 * 2));
const tailAddress = tailMap.map(2, 3, 4100);
let tailCarry = 0;
let tailWrite = null;
await bringInRanges(tailMap, tailAddress, 4100, async (run) => {
  tailCarry += 1;
  assert.equal(run.count, 4100);
  assert.equal(run.pageCount, 2);
  const bytes = new Uint8Array(run.count);
  bytes.fill(0x5a, 0, 4);
  return bytes;
}, (at, bytes) => {
  if (at === tailAddress) tailWrite = bytes;
  if (at > tailAddress) assert.ok(bytes.every((value) => value === 0), "tail pad zero-filled");
});
assert.equal(tailCarry, 1);
assert.equal(tailWrite?.length, 4100);
assert.equal(tailMap.touch(tailAddress + BigInt(4099), 1).kind, "ready");
assert.equal(tailMap.touch(tailAddress + BigInt(4100), 1).kind, "fault");
assert.equal(tailMap.touch(tailAddress + BigInt(4096), 4).kind, "ready");
assert.equal(tailMap.touch(tailAddress + BigInt(4096), 5).kind, "fault");

console.log(`linear-map: byte-u64 EOF zero-fill/fault, 256 MiB arena and >2^53 byte address ok; 1MiB-cold carries=${coldCarries}; random-pages carries=${randomCarries} amplification=${randomAmplification}x; lazy-256M heapDelta=${lazyHeapDelta}B arrayDelta=${lazyArrayDelta}B; aliasOverlap=rejected tail=ok`);
