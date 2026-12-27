/**
 * B1 item 2: ZPMM2/ZMP2 reference memory manager.
 * Covers virtual reserve vs physical commit vs resident, fixed pin leases with
 * rollback, anonymous zero page, COW clone/shared clone, generation/lease
 * invalidation, shared writeback with concurrent updates, dirty-range merge,
 * contiguous prefetch, partition reclaim, supervisor reserve, unified
 * completion barriers (revoke/exit/hot-unplug), and physical pressure.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as V } from "./Space/VirtualMemory";
      import { ZerOS as P } from "./Space/PhysicalMemory";
      import { ZerOS as B } from "./Space/CompletionBarrier";
      export const createVirtualMemory = V.Hardware.Memory.createVirtualMemory;
      export const createPhysicalMemory = P.Hardware.Memory.createPhysicalMemory;
      export const createByteStore = P.Hardware.Memory.createByteStore;
      export const MemoryError = P.Hardware.Memory.MemoryError;
      export const Rights = {
        Read: V.Hardware.Memory.MemoryRightRead,
        Write: V.Hardware.Memory.MemoryRightWrite,
        Exec: V.Hardware.Memory.MemoryRightExec,
        Shared: V.Hardware.Memory.MemoryRightShared,
      };
      export const CompletionBarrier = B.Hardware.Memory.CompletionBarrier;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    sourcefile: "virtual-memory-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const moon = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { createVirtualMemory, createPhysicalMemory, createByteStore, MemoryError, Rights, CompletionBarrier } = moon;

const P = 256;
const page = (n) => BigInt(n) * BigInt(P);
const expectCode = (fn, code, label) => {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof MemoryError, `${label}: expected MemoryError, got ${String(caught)}`);
  assert.equal(caught.code, code, `${label}: expected ${code}, got ${caught.code} (${caught.message})`);
};
const expectReject = async (promise, code, label) => {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof MemoryError, `${label}: expected MemoryError, got ${String(caught)}`);
  assert.equal(caught.code, code, `${label}: expected ${code}, got ${caught.code} (${caught.message})`);
};

/* 1. Physical allocation metadata, commit budget, supervisor reserve, pin/counting rollback. */
{
  const pmm = createPhysicalMemory({
    physicalBytes: page(8),
    commitBytes: page(4),
    reserveBytes: page(1),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(4), page(2)],
  });
  assert.deepEqual(pmm.usage(0), { allocated: 0n, committed: 0n, pinned: 0n, reserved: page(1) });
  const b = pmm.alloc(page(4), BigInt(P), 1, { kind: "anon" });
  assert.equal(b.length, page(4));
  assert.equal(pmm.stats().pageCount, 0, "alloc creates metadata only");
  assert.equal(pmm.usage(1).allocated, page(4));
  expectCode(() => pmm.commit(b, 0n, page(4)), "RESOURCE", "normal commit beyond reserve limit");
  assert.equal(pmm.usage(0).committed, 0n, "failed commit leaves counters unchanged");
  assert.equal(pmm.commit(b, 0n, page(3)), page(3));
  assert.equal(pmm.stats().residentBytes, 0n, "commit is separate from actual residency");
  assert.equal(pmm.commit(b, 0n, page(1)), 0n, "repeat commit returns 0");
  assert.equal(pmm.stats().committedBytes, page(3));
  expectCode(() => pmm.write(b, page(3), Uint8Array.of(1)), "FAULT", "write to uncommitted page");
  pmm.write(b, 10n, Uint8Array.from([1, 2, 3, 4]));
  assert.equal(pmm.stats().residentBytes, page(1));
  assert.deepEqual(pmm.dirtyRanges(b), [{ start: 10n, end: 14n }]);
  expectCode(() => pmm.commit(b, page(3), page(1)), "RESOURCE", "normal budget exhausted");
  assert.equal(pmm.commit(b, page(3), page(1), { supervisor: true }), page(1));
  assert.equal(pmm.stats().supervisorCommittedBytes, page(1));
  assert.equal(pmm.usage(0).committed, page(4));

  const b2 = pmm.alloc(page(2), BigInt(P), 2, { kind: "anon" });
  expectCode(() => pmm.pin(b2, 0n, page(1)), "RESOURCE", "failed pin commit must roll back");
  assert.deepEqual(pmm.usage(2), { allocated: page(2), committed: 0n, pinned: 0n, reserved: 0n });
  assert.equal(pmm.stats().leaseCount, 0);
  const lease1 = pmm.pin(b, 0n, page(2), { owner: "core0" });
  assert.equal(pmm.usage(0).pinned, page(2), "pinnedBytes counts physical pages once");
  const lease2 = pmm.pin(b, page(1), page(1), { owner: "core1" });
  assert.equal(pmm.usage(0).pinned, page(2), "overlapping pin counts unique page once");
  assert.equal(pmm.pageRefCount(b, 1n), 2, "overlapping pin leases each count one reference");
  pmm.unpin(lease1);
  assert.equal(pmm.usage(0).pinned, page(1));
  pmm.unpin(lease2);
  assert.equal(pmm.usage(0).pinned, 0n);
  expectCode(() => pmm.unpin(lease2), "STALE", "duplicate unpin rejected");
}

/* 2. Dirty merge, concurrent byte update during sync, writeback failure retention. */
{
  const storeBytes = new Uint8Array(P * 2);
  const pmm = createPhysicalMemory({
    physicalBytes: page(8),
    commitBytes: page(4),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: P,
  });
  const backing = pmm.alloc(page(2), BigInt(P), 1, { kind: "file", store: createByteStore(storeBytes) });
  pmm.commit(backing, 0n, page(2));
  pmm.write(backing, 0n, Uint8Array.from([0x11, 0x11, 0x11, 0x11]));
  pmm.write(backing, 4n, Uint8Array.from([0x22, 0x22]));
  assert.deepEqual(pmm.dirtyRanges(backing), [{ start: 0n, end: 6n }], "adjacent dirty bytes merge");

  let release;
  let snapshot = null;
  const pending = pmm.sync(backing, 0n, page(2), {
    onWrite: async (batch) => {
      snapshot = { offset: batch.offset, bytes: Array.from(batch.bytes) };
      await new Promise((resolve) => { release = resolve; });
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(release !== undefined, "sync reached async writeback hook");
  assert.deepEqual(snapshot, { offset: 0n, bytes: [0x11, 0x11, 0x11, 0x11, 0x22, 0x22] });
  pmm.write(backing, 2n, Uint8Array.of(0x99));
  release();
  const persisted = await pending;
  assert.equal(persisted, 5n, "only bytes unchanged since snapshot are persisted");
  assert.deepEqual(Array.from(storeBytes.subarray(0, 6)), [0x11, 0x11, 0x00, 0x11, 0x22, 0x22], "stale whole-page snapshot does not overwrite concurrent byte");
  assert.deepEqual(pmm.dirtyRanges(backing), [{ start: 2n, end: 3n }]);
  assert.equal(await pmm.sync(backing, 0n, page(2)), 1n);
  assert.equal(storeBytes[2], 0x99);
  assert.deepEqual(pmm.dirtyRanges(backing), []);

  pmm.write(backing, 10n, Uint8Array.from([0xaa, 0xbb]));
  await expectReject(pmm.sync(backing, 0n, page(2), { onWrite: async () => { throw new MemoryError("FAULT", "disk write failed"); } }), "FAULT", "sync failure propagates");
  assert.deepEqual(pmm.dirtyRanges(backing), [{ start: 10n, end: 12n }], "failed sync retains dirty range");
  assert.equal(storeBytes[10], 0, "failed sync wrote nothing");

  const failingBytes = new Uint8Array(P);
  const inner = createByteStore(failingBytes);
  let failWrites = true;
  const flaky = {
    read: (offset, length) => inner.read(offset, length),
    write: (offset, data) => {
      if (failWrites) {
        throw new MemoryError("FAULT", "backing write failed");
      }
      inner.write(offset, data);
    },
  };
  const flakyBacking = pmm.alloc(page(1), BigInt(P), 1, { kind: "file", store: flaky });
  pmm.commit(flakyBacking, 0n, page(1));
  pmm.write(flakyBacking, 0n, Uint8Array.of(0x5a));
  await expectReject(pmm.sync(flakyBacking, 0n, page(1)), "FAULT", "store write failure propagates");
  assert.deepEqual(pmm.dirtyRanges(flakyBacking), [{ start: 0n, end: 1n }], "store failure retains dirty bytes");
  assert.equal(failingBytes[0], 0, "store failure leaves target untouched");
  failWrites = false;
  assert.equal(await pmm.sync(flakyBacking, 0n, page(1)), 1n);
  assert.equal(failingBytes[0], 0x5a);
}

/* 3. Discard/reclaim constraints, clean page cache reload, partition reclaim. */
{
  const store = new Uint8Array(P * 2);
  const pmm = createPhysicalMemory({
    physicalBytes: page(16),
    commitBytes: page(16),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(8), page(8)],
  });
  const anon = pmm.alloc(page(1), BigInt(P), 1, { kind: "anon" });
  pmm.commit(anon, 0n, page(1));
  pmm.write(anon, 0n, Uint8Array.of(1));
  expectCode(() => pmm.discard(anon, 0n, page(1)), "BUSY", "anonymous nonzero page is not discardable");
  const anonCold = pmm.alloc(page(1), BigInt(P), 1, { kind: "anon" });
  pmm.commit(anonCold, 0n, page(1));
  assert.equal(pmm.discard(anonCold, 0n, page(1)), page(1), "clean anonymous zero page can be discarded");

  const file1 = pmm.alloc(page(2), BigInt(P), 1, { kind: "file", store: createByteStore(store) });
  const file2 = pmm.alloc(page(1), BigInt(P), 2, { kind: "file", store: createByteStore(new Uint8Array(P)) });
  pmm.commit(file1, 0n, page(2));
  pmm.commit(file2, 0n, page(1));
  const first = Uint8Array.from({ length: P }, (_, i) => (i * 5 + 7) & 0xff);
  pmm.write(file1, 0n, first);
  pmm.write(file1, page(1), Uint8Array.from([1, 2, 3]));
  pmm.write(file2, 0n, Uint8Array.from([9, 8, 7]));
  assert.equal(await pmm.sync(file1, 0n, page(2)), page(1) + 3n, "sync persists only dirty bytes");
  assert.equal(await pmm.sync(file2, 0n, page(1)), 3n);
  assert.equal(pmm.discard(file1, 0n, page(1)), page(1), "clean file page can be discarded");
  assert.equal(pmm.usage(1).committed, page(2));
  assert.equal(pmm.commit(file1, 0n, page(1)), page(1));
  const reloaded = pmm.read(file1, 0n, P);
  assert.deepEqual(Array.from(reloaded), Array.from(first), "re-committed file page reloads from store");
  assert.ok(pmm.pageResident(file1, 0n), "read reloads resident page");
  const pinLease = pmm.pin(file1, 0n, page(1));
  expectCode(() => pmm.discard(file1, 0n, page(1)), "BUSY", "pinned page discard rejected");
  pmm.reclaimClean(1);
  assert.equal(pmm.pageResident(file1, 0n), true, "pinned clean page is not reclaimed");
  pmm.unpin(pinLease);
  pmm.addPageRef(file1, 0n, 1);
  expectCode(() => pmm.discard(file1, 0n, page(1)), "BUSY", "mapped page discard rejected");
  pmm.releasePageRef(file1, 0n, 1);
  assert.equal(pmm.reclaimClean(1, page(1)), page(1), "clean page reclaim respects maxBytes");
  assert.equal(pmm.pageResident(file1, 0n), false);
  const beforeNode1 = pmm.stats().residentBytes;
  const reclaimed2 = pmm.reclaimClean(2);
  assert.equal(reclaimed2, page(1), "partition reclaim frees only node 2 clean pages");
  assert.equal(pmm.stats().residentBytes, beforeNode1 - page(1));
  assert.equal(pmm.pageResident(file2, 0n), false);
  assert.equal(pmm.usage(2).committed, page(1), "reclaim keeps commitment metadata");
  assert.deepEqual(Array.from(pmm.read(file2, 0n, 3)), [9, 8, 7], "node 2 page reloads from store");

  const dirtySpace = pmm.alloc(page(2), BigInt(P), 1, { kind: "file", store: createByteStore(new Uint8Array(P * 2)) });
  pmm.commit(dirtySpace, 0n, page(2));
  pmm.write(dirtySpace, 0n, Uint8Array.of(5));
  pmm.write(dirtySpace, page(1), Uint8Array.of(6));
  await pmm.sync(dirtySpace, 0n, page(1));
  expectCode(() => pmm.discard(dirtySpace, 0n, page(2)), "BUSY", "discard range with a dirty page is all-or-nothing");
  assert.equal(pmm.discard(dirtySpace, 0n, page(1)), page(1), "clean half remains discardable after rejected range");
}

/* 4. Physical pressure: clean cache first, dirty pages never silently evicted. */
{
  const cleanPmm = createPhysicalMemory({
    physicalBytes: page(2),
    commitBytes: page(4),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: P,
    nodeBytes: [page(4)],
  });
  const store = new Uint8Array(P * 3);
  const cleanFile = cleanPmm.alloc(page(3), BigInt(P), 1, { kind: "file", store: createByteStore(store) });
  cleanPmm.commit(cleanFile, 0n, page(3));
  cleanPmm.write(cleanFile, 0n, Uint8Array.from([1, 1, 1]));
  cleanPmm.write(cleanFile, page(1), Uint8Array.from([2, 2, 2]));
  await cleanPmm.sync(cleanFile, 0n, page(2));
  assert.equal(cleanPmm.stats().residentBytes, page(2));
  cleanPmm.write(cleanFile, page(2), Uint8Array.from([3, 3]));
  assert.equal(cleanPmm.stats().residentBytes, page(2), "write under physical pressure reclaims clean cache");
  assert.deepEqual(Array.from(cleanPmm.read(cleanFile, 0n, 3)), [1, 1, 1], "reclaimed page reloads from store");

  const dirtyPmm = createPhysicalMemory({
    physicalBytes: page(2),
    commitBytes: page(4),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: P,
    nodeBytes: [page(4)],
  });
  const dirtyFile = dirtyPmm.alloc(page(3), BigInt(P), 1, { kind: "file", store: createByteStore(new Uint8Array(P * 3)) });
  dirtyPmm.commit(dirtyFile, 0n, page(3));
  dirtyPmm.write(dirtyFile, 0n, Uint8Array.of(1));
  dirtyPmm.write(dirtyFile, page(1), Uint8Array.of(2));
  assert.equal(dirtyPmm.stats().residentBytes, page(2));
  expectCode(() => dirtyPmm.write(dirtyFile, page(2), Uint8Array.of(3)), "RESOURCE", "dirty pages are not silently evicted under pressure");
  assert.equal(dirtyPmm.pageResident(dirtyFile, 0n), true);
  assert.equal(dirtyPmm.pageResident(dirtyFile, 1n), true);
  await dirtyPmm.sync(dirtyFile, 0n, page(2));
  dirtyPmm.write(dirtyFile, page(2), Uint8Array.of(3));
  assert.equal(dirtyPmm.stats().residentBytes, page(2));

  const onePagePmm = createPhysicalMemory({
    physicalBytes: page(1),
    commitBytes: page(3),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: P,
  });
  const spanBacking = onePagePmm.alloc(page(2), BigInt(P), 1, { kind: "file", store: createByteStore(new Uint8Array(P * 2)) });
  onePagePmm.commit(spanBacking, 0n, page(2));
  expectCode(() => onePagePmm.write(spanBacking, 0n, new Uint8Array(P * 2)), "RESOURCE", "multi-page write exceeding resident cap fails before mutation");
  assert.equal(onePagePmm.stats().residentBytes, 0n, "failed multi-page write leaves no partially allocated resident pages");
  assert.deepEqual(onePagePmm.dirtyRanges(spanBacking), []);
}

/* 5. Virtual reserve/map/protect, anonymous zero page, generation invalidation. */
{
  const vm = createVirtualMemory({
    physicalBytes: page(32),
    commitBytes: page(16),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(24), page(8)],
    extentBytes: page(4),
    mappedBytes: page(32),
    addressSpaceBytes: page(1024),
  });
  const space = vm.createSpace();
  const a0 = space.reserve(0n, page(4));
  const a1 = space.reserve(0n, page(2));
  assert.equal(a0, BigInt(P), "auto reserve starts at first aligned page");
  assert.equal(a1, a0 + page(4), "auto reserve searches after previous interval");
  expectCode(() => space.reserve(a0, page(1)), "BUSY", "overlapping reservation rejected");
  expectCode(() => space.reserve(1n, page(1)), "INVALID", "unaligned reservation base rejected");
  expectCode(() => space.reserve(0n, 1n), "INVALID", "unaligned reservation length rejected");
  assert.equal(vm.reservationCount(space), 2);

  const gen0 = space.mapAnonymous(a0, page(4), Rights.Read | Rights.Write, 1);
  assert.equal(vm.pmm.usage(1).committed, 0n, "mapping anonymous pages commits nothing");
  assert.deepEqual(Array.from(space.read(a0, page(1))), new Array(P).fill(0), "anonymous read uses zero page");
  assert.equal(vm.pmm.usage(1).committed, 0n, "zero-page read does not commit");
  assert.equal(vm.pmm.stats().residentBytes, 0n, "zero-page read allocates no resident page");
  space.write(a0, Uint8Array.from([7, 8, 9, 10]));
  assert.equal(vm.pmm.usage(1).committed, page(1), "writing anonymous page commits only that page");
  assert.equal(vm.pmm.stats().residentBytes, page(1));
  assert.deepEqual(Array.from(space.read(a0, 4)), [7, 8, 9, 10]);
  assert.deepEqual(Array.from(space.read(a0 + page(1), 4)), [0, 0, 0, 0], "untouched private anon page reads zero");
  assert.equal(vm.pmm.usage(1).committed, page(1), "reading untouched anon page does not commit it");
  const trOld = space.translate(a0, 4n, Rights.Read);
  assert.equal(trOld.generation, gen0);
  const protectedGen = space.protect(a0, page(4), Rights.Read);
  assert.equal(space.current(a0, gen0), false, "protect invalidates old mapping generation");
  assert.equal(space.current(a0, protectedGen), true);
  const trNew = space.translate(a0, 4n, Rights.Read);
  assert.notEqual(trNew.epoch, trOld.epoch, "translation cache key changes with epoch");
  assert.deepEqual(Array.from(space.read(a0, 4)), [7, 8, 9, 10], "protect preserves page content");
  expectCode(() => space.write(a0, Uint8Array.of(1)), "FAULT", "read-only mapping rejects write");
  const writeGen = space.protect(a0, page(4), Rights.Read | Rights.Write);
  space.write(a0, Uint8Array.of(11, 12));
  assert.deepEqual(Array.from(space.read(a0, 4)), [11, 12, 9, 10]);
  assert.equal(space.current(a0, writeGen), true);
  expectCode(() => space.mapAnonymous(a0, page(1), Rights.Read, 1), "BUSY", "overlapping mapping rejected");
  expectCode(() => space.map(a1 + page(2), vm.allocateBacking(page(1), 1, "anon"), 0n, page(1), Rights.Read), "FAULT", "unreserved mapping rejected");
  const writeBase = space.reserve(0n, page(1));
  space.mapAnonymous(writeBase, page(1), Rights.Write, 1);
  space.write(writeBase, Uint8Array.of(0x44, 0x55));
  expectCode(() => space.read(writeBase, 2n), "FAULT", "write-only mapping rejects read");
  const writeOnlyGen = space.protect(writeBase, page(1), Rights.Read | Rights.Write);
  assert.deepEqual(Array.from(space.read(writeBase, 2)), [0x44, 0x55], "write-only mapping content survives adding read right");
  assert.equal(space.current(writeBase, writeOnlyGen), true);
}

/* 6. COW clone and shared mapping clone. */
{
  const vm = createVirtualMemory({
    physicalBytes: page(32),
    commitBytes: page(16),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(24), page(8)],
  });
  const space = vm.createSpace();
  const addr = space.reserve(0n, page(4));
  const originalGen = space.mapAnonymous(addr, page(4), Rights.Read | Rights.Write, 1);
  space.write(addr, new TextEncoder().encode("AAAA"));
  const committedBefore = vm.pmm.usage(1).committed;
  const epochBefore = space.epoch();
  const child = space.clone();
  assert.equal(vm.pmm.usage(1).committed, committedBefore, "clone does not commit or copy physical pages up front");
  assert.equal(space.current(addr, originalGen), false, "clone invalidates parent mapping generation");
  assert.ok(space.epoch() > epochBefore, "clone advances parent space epoch");
  assert.equal(new TextDecoder().decode(space.read(addr, 4)), "AAAA");
  assert.equal(new TextDecoder().decode(child.read(addr, 4)), "AAAA");
  space.write(addr, new TextEncoder().encode("BBBB"));
  assert.equal(new TextDecoder().decode(space.read(addr, 4)), "BBBB");
  assert.equal(new TextDecoder().decode(child.read(addr, 4)), "AAAA", "parent COW write stays private to clone");
  child.write(addr, new TextEncoder().encode("CCCC"));
  assert.equal(new TextDecoder().decode(child.read(addr, 4)), "CCCC");
  assert.equal(new TextDecoder().decode(space.read(addr, 4)), "BBBB", "child COW write stays private to parent");
  assert.equal(vm.pmm.usage(1).committed, committedBefore + page(2), "both COW branches allocate their own private pages");

  const sharedSpace = vm.createSpace();
  const sharedAddr = sharedSpace.reserve(0n, page(1));
  sharedSpace.mapAnonymous(sharedAddr, page(1), Rights.Read | Rights.Write | Rights.Shared, 1);
  sharedSpace.write(sharedAddr, new TextEncoder().encode("SSSS"));
  const sharedChild = sharedSpace.clone();
  sharedChild.write(sharedAddr, new TextEncoder().encode("TTTT"));
  assert.equal(new TextDecoder().decode(sharedSpace.read(sharedAddr, 4)), "TTTT", "shared clone writes are visible to both");
  sharedSpace.write(sharedAddr, new TextEncoder().encode("UUUU"));
  assert.equal(new TextDecoder().decode(sharedChild.read(sharedAddr, 4)), "UUUU");
}

/* 7. Shared writeback: per-byte dirty snapshots do not overwrite concurrent update. */
{
  const vm = createVirtualMemory({
    physicalBytes: page(32),
    commitBytes: page(16),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(24), page(8)],
  });
  const store = new Uint8Array(P * 4);
  const backing = vm.allocateFileBacking(page(4), 1, createByteStore(store));
  const space = vm.createSpace();
  const addr = space.reserve(0n, page(4));
  space.map(addr, backing, 0n, page(4), Rights.Read | Rights.Write | Rights.Shared);
  space.write(addr, Uint8Array.from([1, 2, 3, 4, 5]));
  let release;
  let snapshot = null;
  const pending = space.sync(addr, page(4), {
    onWrite: async (batch) => {
      snapshot = { offset: batch.offset, bytes: Array.from(batch.bytes) };
      await new Promise((resolve) => { release = resolve; });
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(release !== undefined);
  assert.equal(snapshot.offset, 0n);
  assert.deepEqual(snapshot.bytes, [1, 2, 3, 4, 5]);
  space.write(addr + 2n, Uint8Array.of(0x99));
  release();
  const persisted = await pending;
  assert.equal(persisted, 4n, "four unchanged bytes persisted; concurrent byte stays dirty");
  assert.deepEqual(Array.from(store.subarray(0, 5)), [1, 2, 0, 4, 5]);
  assert.deepEqual(Array.from(space.read(addr, 5)), [1, 2, 0x99, 4, 5]);
  assert.deepEqual(vm.pmm.dirtyRanges(backing), [{ start: 2n, end: 3n }]);
  assert.equal(await space.sync(addr, page(4)), 1n);
  assert.equal(store[2], 0x99);
  assert.deepEqual(vm.pmm.dirtyRanges(backing), []);
}

/* 8. Lease/revoke/remap/barrier/discard and same-address remap isolation. */
{
  const vm = createVirtualMemory({
    physicalBytes: page(32),
    commitBytes: page(16),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(24), page(8)],
  });
  const store = new Uint8Array(P * 4);
  const backing = vm.allocateFileBacking(page(4), 1, createByteStore(store));
  const space = vm.createSpace();
  const addr = space.reserve(0n, page(4));
  const oldGen = space.map(addr, backing, 0n, page(4), Rights.Read | Rights.Write | Rights.Shared);
  space.write(addr, new TextEncoder().encode("OLD!"));
  await space.sync(addr, 4n);
  const leaseA = space.acquireLease(addr, page(4), 0, Rights.Read);
  const leaseB = space.acquireLease(addr, page(4), 1, Rights.Read);
  const unmapped = space.unmap(addr, page(4));
  assert.equal(unmapped.barrier.isDrained(), false, "unmap barrier waits for active leases on all cores");
  assert.throws(() => space.acquireLease(addr, page(1)), (error) => error instanceof MemoryError && error.code === "STALE");
  assert.equal(space.current(addr, oldGen), false);
  assert.equal(vm.reservationCount(space), 0, "unmap releases reservation");
  assert.equal(new TextDecoder().decode(space.readLease(leaseA, 0n, 4n)), "OLD!", "old lease still finishes on retired mapping");
  space.reserve(addr, page(4));
  const newGen = space.mapAnonymous(addr, page(4), Rights.Read | Rights.Write, 1);
  assert.notEqual(newGen, oldGen);
  assert.deepEqual(Array.from(space.read(addr, 4)), [0, 0, 0, 0], "same-address remap does not see old writes");
  space.completeLease(leaseA);
  assert.equal(unmapped.barrier.isDrained(), false, "one core still holds a lease");
  space.completeLease(leaseB);
  assert.equal(unmapped.barrier.isDrained(), true);
  await unmapped.barrier.wait();
  assert.throws(() => space.readLease(leaseA, 0n, 1n), (error) => error instanceof MemoryError && error.code === "STALE");
  assert.equal(vm.pmm.pageRefCount(backing, 0n), 0, "barrier drain released old mapping page refs");
  assert.equal(vm.pmm.discard(backing, 0n, page(4)), page(1), "clean committed old backing page can be reclaimed after barrier drain");
}

/* 9. Exit barrier and hot-unplug barrier share leases with physical pin leases. */
{
  const vm = createVirtualMemory({
    physicalBytes: page(32),
    commitBytes: page(16),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(24), page(8)],
  });
  const space = vm.createSpace();
  const addr = space.reserve(0n, page(1));
  space.mapAnonymous(addr, page(1), Rights.Read | Rights.Write, 1);
  space.write(addr, new TextEncoder().encode("EXIT"));
  const lease = space.acquireLease(addr, page(1), 2, Rights.Read);
  const exitBarrier = space.destroy();
  assert.equal(exitBarrier.isDrained(), false, "destroy waits for active space leases");
  expectCode(() => space.read(addr, 1n), "STALE", "destroyed space rejects new operations");
  assert.equal(new TextDecoder().decode(space.readLease(lease, 0n, 4n)), "EXIT");
  space.completeLease(lease);
  assert.equal(exitBarrier.isDrained(), true);
  await exitBarrier.wait();

  const hot = createVirtualMemory({
    physicalBytes: page(16),
    commitBytes: page(12),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(8), page(8)],
  });
  const pinBacking = hot.allocateAnonymousBacking(page(1), 2);
  hot.pmm.commit(pinBacking, 0n, page(1));
  const pinLease = hot.pmm.pin(pinBacking, 0n, page(1), { supervisor: false, owner: "reclaim" });
  const hotSpace = hot.createSpace();
  const hotAddr = hotSpace.reserve(0n, page(1));
  hotSpace.mapAnonymous(hotAddr, page(1), Rights.Read | Rights.Write, 2);
  hotSpace.write(hotAddr, Uint8Array.of(42));
  const hotLease = hotSpace.acquireLease(hotAddr, page(1), 3, Rights.Read);
  const unplug = hot.unplugNode(2);
  assert.equal(unplug.isDrained(), false, "hot-unplug waits for both page pin and mapping leases");
  expectCode(() => hot.allocateAnonymousBacking(page(1), 2), "BUSY", "draining node rejects new allocations");
  expectCode(() => hotSpace.acquireLease(hotAddr, page(1), 0, Rights.Read), "BUSY", "draining node rejects new access leases");
  hotSpace.completeLease(hotLease);
  assert.equal(unplug.isDrained(), false, "physical pin lease still holds the same barrier");
  hot.pmm.unpin(pinLease);
  assert.equal(unplug.isDrained(), true);
  await unplug.wait();
}

/* 10. Contiguous prefetch scheduling does not change visibility or commit state. */
{
  const vm = createVirtualMemory({
    physicalBytes: page(32),
    commitBytes: page(16),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(24), page(8)],
    extentBytes: page(4),
  });
  const store = new Uint8Array(P * 4);
  store[P] = 77;
  const backing = vm.allocateFileBacking(page(4), 1, createByteStore(store));
  const space = vm.createSpace();
  const addr = space.reserve(0n, page(4));
  space.map(addr, backing, 0n, page(4), Rights.Read | Rights.Shared);
  const before = vm.stats();
  const runs = [];
  const scheduled = space.prefetch(addr, page(4), (run) => runs.push(run));
  assert.equal(scheduled, page(4));
  assert.equal(runs.length, 1, "four contiguous missing file pages aggregate into one prefetch run");
  assert.equal(runs[0].length, page(4));
  assert.equal(vm.stats().committedBytes, before.committedBytes, "prefetch schedules reads without changing commitment");
  assert.equal(vm.stats().residentBytes, before.residentBytes);

  vm.pmm.commitPage(backing, 1n);
  vm.pmm.write(backing, page(1), Uint8Array.of(77));
  const runs2 = [];
  const before2 = vm.stats();
  const scheduled2 = space.prefetch(addr, page(4), (run) => runs2.push(run));
  assert.equal(scheduled2, page(3));
  assert.deepEqual(runs2.map((run) => Number(run.length)), [P, P * 2], "resident page splits contiguous prefetch into two runs");
  assert.equal(vm.stats().committedBytes, before2.committedBytes);
  assert.equal(vm.stats().residentBytes, before2.residentBytes);
  assert.equal(space.read(addr + page(1), 1)[0], 77, "prefetched content remains readable in order");

  const extentVm = createVirtualMemory({
    physicalBytes: page(32),
    commitBytes: page(16),
    reserveBytes: page(2),
    nodes: 2,
    pageBytes: P,
    nodeBytes: [page(24), page(8)],
    extentBytes: page(2),
  });
  const extentBacking = extentVm.allocateFileBacking(page(4), 1, createByteStore(new Uint8Array(P * 4)));
  const extentSpace = extentVm.createSpace();
  const extentAddr = extentSpace.reserve(0n, page(4));
  extentSpace.map(extentAddr, extentBacking, 0n, page(4), Rights.Read | Rights.Shared);
  const extentRuns = [];
  assert.equal(extentSpace.prefetch(extentAddr, page(4), (run) => extentRuns.push(run)), page(4));
  assert.deepEqual(extentRuns.map((run) => Number(run.length)), [P * 2, P * 2], "prefetch batches respect extentBytes");
}

/* 11. Shared completion barrier primitive seals new drains and resolves on last lease. */
{
  const barrier = new CompletionBarrier();
  const l1 = barrier.registerLease("core0");
  const l2 = barrier.registerLease("core1");
  let drained = 0;
  const handle = barrier.seal("reclaim", [l1, l2], () => { drained += 1; });
  assert.equal(handle.isDrained(), false);
  assert.equal(barrier.complete(l1), true);
  assert.equal(barrier.complete(l1), false, "duplicate completion rejected");
  assert.equal(handle.isDrained(), false);
  barrier.complete(l2);
  assert.equal(handle.isDrained(), true);
  assert.equal(drained, 1);
  await handle.wait();

  const shared = barrier.registerLease("shared");
  let reclaims = 0;
  let revokes = 0;
  const reclaimHandle = barrier.seal("reclaim", [shared], () => { reclaims += 1; });
  const revokeHandle = barrier.seal("revoke", [shared], () => { revokes += 1; });
  assert.equal(reclaimHandle.isDrained(), false);
  assert.equal(revokeHandle.isDrained(), false);
  barrier.complete(shared);
  assert.equal(reclaimHandle.isDrained(), true);
  assert.equal(revokeHandle.isDrained(), true);
  assert.equal(reclaims, 1);
  assert.equal(revokes, 1);
}

/* 12. Protect/clone cleanup ownership: no premature frees, all backings reclaimed. */
{
  const vm = createVirtualMemory({
    physicalBytes: page(16),
    commitBytes: page(8),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: P,
  });
  const space = vm.createSpace();
  const addr = space.reserve(0n, page(4));
  space.mapAnonymous(addr, page(4), Rights.Read | Rights.Write, 1);
  space.protect(addr, page(4), Rights.Read | Rights.Write);
  space.write(addr, new TextEncoder().encode("KEEP"));
  assert.equal(new TextDecoder().decode(space.read(addr, 4)), "KEEP", "protect before writes preserves future writes");
  space.protect(addr, page(4), Rights.Read);
  assert.equal(new TextDecoder().decode(space.read(addr, 4)), "KEEP", "protect to read-only preserves content");
  expectCode(() => space.write(addr, Uint8Array.of(1)), "FAULT", "protected read-only page rejects write");
  expectCode(() => space.protect(addr, page(4), Rights.Read | Rights.Write | Rights.Shared), "INVALID", "protect cannot change shared class");
  space.protect(addr, page(4), Rights.Read | Rights.Write);
  space.write(addr, new TextEncoder().encode("NEXT"));
  assert.equal(new TextDecoder().decode(space.read(addr, 4)), "NEXT");
  const dropped = space.unmap(addr, page(4));
  await dropped.barrier.wait();
  assert.equal(vm.pmm.stats().backingCount, 0, "unmap releases all COW/protect target backings");
  space.destroy();

  const parentVm = createVirtualMemory({
    physicalBytes: page(16),
    commitBytes: page(8),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: P,
  });
  const parent = parentVm.createSpace();
  const paddr = parent.reserve(0n, page(1));
  parent.mapAnonymous(paddr, page(1), Rights.Read | Rights.Write, 1);
  parent.write(paddr, new TextEncoder().encode("PQRS"));
  const child = parent.clone();
  await parent.destroy().wait();
  assert.equal(parentVm.pmm.stats().backingCount > 0, true, "child keeps shared COW source backing alive");
  assert.equal(new TextDecoder().decode(child.read(paddr, 4)), "PQRS", "child survives parent exit");
  child.write(paddr, new TextEncoder().encode("ZZZZ"));
  assert.equal(new TextDecoder().decode(child.read(paddr, 4)), "ZZZZ", "child COW copy works after parent exit");
  await child.destroy().wait();
  assert.equal(parentVm.pmm.stats().backingCount, 0, "parent-before-child destruction frees every backing");

  const vm2 = createVirtualMemory({
    physicalBytes: page(16),
    commitBytes: page(8),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: P,
  });
  const leased = vm2.createSpace();
  const laddr = leased.reserve(0n, page(1));
  leased.mapAnonymous(laddr, page(1), Rights.Read | Rights.Write, 1);
  leased.write(laddr, new TextEncoder().encode("OLD!"));
  const lease = leased.acquireLease(laddr, page(1), 0, Rights.Read);
  const oldGen = leased.translate(laddr, 1n, Rights.Read).generation;
  const newGen = leased.protect(laddr, page(1), Rights.Read);
  assert.notEqual(newGen, oldGen);
  assert.equal(leased.current(laddr, oldGen), false);
  assert.equal(new TextDecoder().decode(leased.read(laddr, 4)), "OLD!", "protect keeps content for new mapping");
  assert.equal(new TextDecoder().decode(leased.readLease(lease, 0n, 4n)), "OLD!", "revoke barrier lets in-flight lease finish");
  assert.equal(vm2.pmm.stats().backingCount > 0, true, "retired mapping backing kept until lease completes");
  leased.completeLease(lease);
  await leased.destroy().wait();
  assert.equal(vm2.pmm.stats().backingCount, 0, "protect/destroy cleanup releases retired pages");
}

/* 13. Async sync holds a lease so unmap barrier waits for in-flight writeback. */
{
  const vm = createVirtualMemory({
    physicalBytes: page(16),
    commitBytes: page(8),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: P,
  });
  const store = new Uint8Array(P);
  const backing = vm.allocateFileBacking(page(1), 1, createByteStore(store));
  const space = vm.createSpace();
  const addr = space.reserve(0n, page(1));
  space.map(addr, backing, 0n, page(1), Rights.Read | Rights.Write | Rights.Shared);
  space.write(addr, Uint8Array.of(1, 2, 3, 4, 5));
  let release;
  const pending = space.sync(addr, page(1), {
    onWrite: async () => {
      await new Promise((resolve) => { release = resolve; });
    },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(release !== undefined);
  const unmapped = space.unmap(addr, page(1));
  assert.equal(unmapped.barrier.isDrained(), false, "unmap waits for async sync lease");
  expectCode(() => space.read(addr, 1n), "FAULT", "unmapped address rejects new reads");
  expectCode(() => space.translate(addr, 1n), "STALE", "unmapped address translation is stale");
  release();
  assert.equal(await pending, 5n);
  assert.equal(unmapped.barrier.isDrained(), true, "sync completion drains unmap barrier");
  await unmapped.barrier.wait();
  assert.deepEqual(Array.from(store.subarray(0, 5)), [1, 2, 3, 4, 5]);
}

console.log("virtual-memory: reserve/commit/resident/pin separated; COW/shared clone, zero page, super reserve, dirty sync concurrent merge, reclaim/prefetch/barriers ok");
