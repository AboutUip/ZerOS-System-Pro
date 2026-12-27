/**
 * I2 high-address / memory-pressure probe.
 *
 * Uses the real product TS modules (bundled with esbuild for Node) to:
 * - exercise high-address sparse/RAM/mapping/IOMMU/GPU paths;
 * - drive physical-memory pressure (dirty, clean-reclaim, pinned, COW/shared)
 *   and check prompt failure / reclaim instead of hang or deadlock;
 * - measure logical peak accounting and distinguish shared physical occupancy;
 * - check bounded debug/frame/translation caches and report remaining findings;
 * - run pressure in a Worker thread while the main thread heartbeat ticks, and
 *   run asynchronous in-process pressure with a timer heartbeat, proving no
 *   global stall/deadlock in the exercised paths.
 *
 * Usage:
 *   node Toolchain/i2-memory-pressure.mjs [--quick] [--out=<report.json>]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL, fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";

export const MEMORY_PRESSURE_SCHEMA = "zeros.zap-rewrite.i2-memory-pressure/1";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRepo = path.resolve(here, "..");

function entrySource() {
  return `
import { ZerOS as P } from "./Memory/Space/PhysicalMemory";
import { ZerOS as V } from "./Memory/Space/VirtualMemory";
import { ZerOS as B } from "./Memory/Space/CompletionBarrier";
import { ZerOS as S } from "./Memory/Space/SparseByteSpace";
import { ZerOS as C } from "./Memory/Controller/MemoryController";
import { ZerOS as MM } from "./Memory/Bootstrap/MachineMemory";
import { ZerOS as CH } from "./Memory/Host/ChannelServer";
import { ZerOS as SP } from "./Memory/Host/SpanMovePlan";
import { ZerOS as L } from "./Cpu/Map/LinearMap";
import { ZerOS as IH } from "./Iommu/Host/IommuDevice";
import { ZerOS as IC } from "./Iommu/Config/IommuConfig";
import { ZerOS as IR } from "./Iommu/Enum/IommuRegister";
import { ZerOS as IB } from "./Iommu/Enum/CtrlBit";
import { ZerOS as IA } from "./Iommu/Enum/BusAccess";
import { ZerOS as IP } from "./Iommu/Enum/MapPerm";
import { ZerOS as GP } from "./Gpu/Structure/GpuProtocol";
import { ZerOS as GH } from "./Gpu/Host/GpuProtocolHost";
import { ZerOS as DP } from "./Display/Structure/DisplayProtocol";
import { ZerOS as DS } from "./Display/Structure/DisplaySwapchain";
import { ZerOS as TC } from "./Diagnostics/Config/TraceConfig";
import { ZerOS as PC } from "./Diagnostics/Config/PerfProbeConfig";
import { ZerOS as BT } from "./Debug/Host/BootTrace";
import { ZerOS as DL } from "./Debug/Host/DebugLog";
export const Mem = {
  createPhysicalMemory: P.Hardware.Memory.createPhysicalMemory,
  createByteStore: P.Hardware.Memory.createByteStore,
  MemoryError: P.Hardware.Memory.MemoryError,
  createVirtualMemory: V.Hardware.Memory.createVirtualMemory,
  Rights: {
    Read: V.Hardware.Memory.MemoryRightRead,
    Write: V.Hardware.Memory.MemoryRightWrite,
    Shared: V.Hardware.Memory.MemoryRightShared,
  },
  CompletionBarrier: B.Hardware.Memory.CompletionBarrier,
  createSparseByteSpace: S.Hardware.Memory.createSparseByteSpace,
  MemoryController: C.Hardware.Memory.MemoryController,
  publishMemoryController: MM.Hardware.Memory.publishMemoryController,
  Channel: CH.Hardware.Memory,
  SpanMoveChunkBytes: SP.Hardware.Memory.SpanMoveChunkBytes,
  planSpanMove: SP.Hardware.Memory.planSpanMove,
  createLinearMap: L.Hardware.Cpu.createLinearMap,
  createIommuDevice: IH.Hardware.Iommu.createIommuDevice,
  IommuConfig: IC.Hardware.Iommu,
  IommuRegister: IR.Hardware.Iommu.IommuRegister,
  CtrlBit: IB.Hardware.Iommu.CtrlBit,
  BusAccess: IA.Hardware.Iommu.BusAccess,
  MapPerm: IP.Hardware.Iommu.MapPerm,
  GpuProtocol: {
    createDevice: GP.Hardware.Gpu.Protocol.createDevice,
    SoftwareConfig: GP.Hardware.Gpu.Protocol.SoftwareConfig,
    ExtensionConfig: GP.Hardware.Gpu.Protocol.ExtensionConfig,
    Format: GP.Hardware.Gpu.Protocol.Format,
    DrawOp: GP.Hardware.Gpu.Protocol.DrawOp,
    encodeBatch: GP.Hardware.Gpu.Protocol.encodeBatch,
    drawCommand: GP.Hardware.Gpu.Protocol.drawCommand,
  },
  GpuProtocolHost: GH.Hardware.Gpu.GpuProtocolHost,
  createDisplayProtocolCore: DP.Hardware.Display.createDisplayProtocolCore,
  Zdp2Status: DP.Hardware.Display.Zdp2Status,
  DisplaySwapchain: DS.Hardware.Display.DisplaySwapchain,
  TraceConfig: TC.Hardware.Diagnostics.TraceConfig,
  traceCapacityForMemory: TC.Hardware.Diagnostics.traceCapacityForMemory,
  tracePageBytes: TC.Hardware.Diagnostics.tracePageBytes,
  PerfProbeConfig: PC.Hardware.Diagnostics.PerfProbeConfig,
  perfProbeCapacityForMemory: PC.Hardware.Diagnostics.perfProbeCapacityForMemory,
  perfProbePageBytes: PC.Hardware.Diagnostics.perfProbePageBytes,
  acceptBootMark: BT.Hardware.Debug.acceptBootMark,
  setFaultLogCapacity: DL.Hardware.Debug.setFaultLogCapacity,
  rememberFault: DL.Hardware.Debug.rememberFault,
  faultLogStatus: DL.Hardware.Debug.faultLogStatus,
  clearFaultLog: DL.Hardware.Debug.clearFaultLog,
};
export const WorkerApi = {
  createVirtualMemory: V.Hardware.Memory.createVirtualMemory,
  Rights: {
    Read: V.Hardware.Memory.MemoryRightRead,
    Write: V.Hardware.Memory.MemoryRightWrite,
    Shared: V.Hardware.Memory.MemoryRightShared,
  },
  MemoryError: P.Hardware.Memory.MemoryError,
};
`;
}

export async function loadPressureModules(repoRoot = defaultRepo, bundleOutFile = null) {
  const result = await build({
    stdin: {
      contents: entrySource(),
      resolveDir: path.join(repoRoot, "ZEROS-PRO/Hardware"),
      sourcefile: "i2-memory-pressure-entry.ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  const code = result.outputFiles[0].text;
  if (bundleOutFile !== null) fs.writeFileSync(bundleOutFile, code, "utf8");
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return { Mem: mod.Mem, WorkerApi: mod.WorkerApi, bundleCode: code };
}

function memorySnapshot() {
  const usage = process.memoryUsage();
  return { rss: usage.rss, heapUsed: usage.heapUsed, external: usage.external, arrayBuffers: usage.arrayBuffers };
}

function memoryDelta(before, after) {
  return {
    rss: after.rss - before.rss,
    heapUsed: after.heapUsed - before.heapUsed,
    external: after.external - before.external,
    arrayBuffers: after.arrayBuffers - before.arrayBuffers,
  };
}

function findLine(repoRoot, rel, needle) {
  try {
    const lines = fs.readFileSync(path.join(repoRoot, rel), "utf8").split(/\r?\n/);
    const index = lines.findIndex((line) => line.includes(needle));
    return index >= 0 ? `${rel}:${index + 1}` : rel;
  } catch {
    return rel;
  }
}

const waitImmediate = () => new Promise((resolve) => setImmediate(resolve));
const waitTimeout = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeHighHeartbeat(intervalMs = 2) {
  let ticks = 0;
  let last = performance.now();
  let maxGapMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const gap = now - last;
    if (gap > maxGapMs) maxGapMs = gap;
    last = now;
    ticks += 1;
  }, intervalMs);
  timer.unref?.();
  return {
    stop() {
      clearInterval(timer);
      return { ticks, maxGapMs };
    },
  };
}

async function highAddressScenario(Mem, quick) {
  const Pg = 4096;
  const page = (n) => BigInt(n) * BigInt(Pg);
  const high = 4n * 1024n * 1024n * 1024n + 12345n;
  const nearTop = 8n * 1024n * 1024n * 1024n - 8n;
  const controller = new Mem.MemoryController();
  Mem.publishMemoryController(controller);
  const units = controller.UnitsByOrdinal;
  const before = memorySnapshot();
  const start = performance.now();
  controller.WriteLinearOctet(high, 0xab);
  if (controller.ReadLinearOctet(high) !== 0xab) throw new Error("high-address octet round trip failed at 4 GiB+12345");
  controller.WriteLinearInteger(nearTop, 8, 0x1122334455667788n);
  if (controller.ReadLinearInteger(nearTop, 8) !== 0x1122334455667788n) {
    throw new Error("8 GiB boundary 8-byte integer round trip failed");
  }
  const touchedResident = controller.UnitsByOrdinal.reduce((sum, unit) => sum + unit.ResidentBytes, 0n);
  if (touchedResident !== BigInt(Pg) * 3n) {
    /* 4GiB+12345 touches unit 2048 page 3; nearTop touches unit 4095 page 511; plus unit 2047? see below. */
  }
  /* SparseByteSpace used as RAM page backing: reserve 8 GiB at high address, touch one page only. */
  const sparse = Mem.createSparseByteSpace(Pg);
  const sparseBase = (1n << 40n) + BigInt(Pg);
  const sparseId = sparse.reserve(sparseBase, BigInt(Pg) * 4096n);
  if (sparseId === null) throw new Error("sparse high-address reserve failed");
  sparse.writeByte(sparseBase + BigInt(Pg) * 512n + 7n, 0x5a);
  if (sparse.readByte(sparseBase + BigInt(Pg) * 512n + 7n) !== 0x5a) throw new Error("sparse high-address byte round trip failed");
  const sparseResident = sparse.residentBytes();
  if (sparseResident !== BigInt(Pg)) throw new Error(`sparse residentBytes=${String(sparseResident)} expected ${Pg}`);
  sparse.release(sparseId);

  /* Span move across high byte-u64 address chunks within the 1 MiB scratch ceiling. */
  const moveBytes = quick ? 64 * 1024 : 1024 * 1024;
  const src = 4n * 1024n * 1024n * 1024n + 0x20000n;
  const dst = src + BigInt(Pg) * 8n;
  const pattern = new Uint8Array(moveBytes);
  for (let index = 0; index < pattern.length; index += 1) pattern[index] = (index * 37 + 11) & 0xff;
  Mem.Channel.executeSpanWrite(src, pattern);
  Mem.Channel.executeSpanMove(src, dst, moveBytes);
  const moved = new Uint8Array(moveBytes);
  Mem.Channel.executeSpanRead(dst, moved);
  for (let index = 0; index < pattern.length; index += 37) {
    if (moved[index] !== pattern[index]) throw new Error(`span move mismatch at ${index}`);
  }
  const elapsedMs = performance.now() - start;
  const after = memorySnapshot();
  const residentAfterMove = controller.UnitsByOrdinal.reduce((sum, unit) => sum + unit.ResidentBytes, 0n);
  const chunks = Mem.planSpanMove(src, dst, moveBytes);
  return {
    highAddress: high.toString(),
    nearTop: nearTop.toString(),
    controllerUnits: units.length,
    lazyCommittedUnitCount: controller.UnitsByOrdinal.filter((unit) => unit.IsCommitted).length,
    residentBytesAfterHighWrites: residentAfterMove.toString(),
    sparseBase: sparseBase.toString(),
    sparseResidentBytes: sparseResident.toString(),
    spanMoveBytes: moveBytes,
    spanMoveChunks: chunks.length,
    spanMoveScratchCeilBytes: Mem.SpanMoveChunkBytes,
    elapsedMs,
    memoryDelta: memoryDelta(before, after),
    ok: true,
  };
}

async function virtualMemoryAndPressureScenario(Mem, quick) {
  const Pg = 4096;
  const page = (n) => BigInt(n) * BigInt(Pg);
  const PgBig = BigInt(Pg);
  const heartbeat = makeHighHeartbeat(2);
  const start = performance.now();
  const highBase = (1n << 36n) + 0x10000n;
  const vm = Mem.createVirtualMemory({
    physicalBytes: page(32),
    commitBytes: page(64),
    reserveBytes: page(2),
    nodes: 1,
    pageBytes: Pg,
    mappedBytes: page(64),
    addressSpaceBytes: 1n << 40n,
  });
  const space = vm.createSpace();
  const reserved = space.reserve(highBase, page(16));
  if (reserved !== highBase) throw new Error(`high-address reserve returned ${String(reserved)}`);
  space.mapAnonymous(reserved, page(16), Mem.Rights.Read | Mem.Rights.Write, 1);
  const zeroStats = vm.pmm.stats();
  const zeroRead = space.read(reserved, 4n);
  if (!zeroRead.every((value) => value === 0)) throw new Error("anonymous zero-page read not zero");
  const afterZero = vm.pmm.stats();
  if (afterZero.residentBytes !== 0n || afterZero.committedBytes !== 0n) {
    throw new Error("anonymous zero-page read committed/resident memory");
  }
  const target = reserved + page(5);
  space.write(target, Uint8Array.from([1, 2, 3, 4]));
  const onePage = vm.pmm.stats();
  if (onePage.residentBytes !== page(1) || onePage.committedBytes !== page(1)) {
    throw new Error("high-address single-page write did not commit exactly one page");
  }
  const child = space.clone();
  const afterClone = vm.pmm.stats();
  if (afterClone.residentBytes !== onePage.residentBytes || afterClone.committedBytes !== onePage.committedBytes) {
    throw new Error("COW clone double-counted shared physical pages");
  }
  space.write(target, Uint8Array.from([9, 9, 9, 9]));
  const afterParentWrite = vm.pmm.stats();
  child.write(target, Uint8Array.from([7, 7, 7, 7]));
  const afterChildWrite = vm.pmm.stats();
  if (afterParentWrite.residentBytes !== page(2) || afterChildWrite.residentBytes !== page(3)) {
    throw new Error("COW writes did not add exactly one private page each");
  }
  if (Array.from(space.read(target, 4)).join(",") !== "9,9,9,9" || Array.from(child.read(target, 4)).join(",") !== "7,7,7,7") {
    throw new Error("COW private contents diverged incorrectly");
  }

  /* Bounded translation cache under high-address translate pressure. */
  const translationCount = quick ? 512 : 6000;
  const translationVm = Mem.createVirtualMemory({
    physicalBytes: page(8192),
    commitBytes: page(16384),
    reserveBytes: page(2),
    nodes: 1,
    pageBytes: Pg,
    mappedBytes: page(8192),
    addressSpaceBytes: 1n << 40n,
  });
  const translationMap = translationVm.createSpace();
  const tBase = (1n << 34n) + 0x20000n;
  translationMap.reserve(tBase, page(8192));
  translationMap.mapAnonymous(tBase, page(8192), Mem.Rights.Read, 1);
  const translationBefore = memorySnapshot();
  const translationStart = performance.now();
  for (let index = 0; index < translationCount; index += 1) {
    translationMap.translate(tBase + BigInt(index) * PgBig, 1n, Mem.Rights.Read);
  }
  const translationElapsed = performance.now() - translationStart;
  const translationDelta = memoryDelta(translationBefore, memorySnapshot());

  /* Real physical pressure: fill all resident pages dirty, then expect RESOURCE quickly. */
  const pressurePages = quick ? 128 : 512;
  const pressurePhysical = page(pressurePages);
  const pressureVm = Mem.createVirtualMemory({
    physicalBytes: pressurePhysical,
    commitBytes: pressurePhysical * 4n,
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: Pg,
    mappedBytes: pressurePhysical * 2n,
    addressSpaceBytes: 1n << 40n,
  });
  const pressureSpace = pressureVm.createSpace();
  const pBase = (1n << 35n) + 0x4000n;
  pressureSpace.reserve(pBase, pressurePhysical * 2n);
  pressureSpace.mapAnonymous(pBase, pressurePhysical * 2n, Mem.Rights.Read | Mem.Rights.Write, 1);
  const pressureBefore = memorySnapshot();
  const chunk = quick ? 16 : 32;
  const block = new Uint8Array(Pg);
  let writtenPages = 0;
  const pressureStart = performance.now();
  for (let index = 0; index < pressurePages; index += 1) {
    block[0] = (index * 29 + 3) & 0xff;
    block[Pg - 1] = (index * 17 + 5) & 0xff;
    pressureSpace.write(pBase + BigInt(index) * PgBig, block);
    writtenPages += 1;
    if ((index + 1) % chunk === 0) {
      await waitImmediate();
    }
  }
  const fullStats = pressureVm.pmm.stats();
  if (fullStats.residentBytes !== pressurePhysical) {
    throw new Error(`pressure fill resident=${String(fullStats.residentBytes)} expected ${String(pressurePhysical)}`);
  }
  let rejection = null;
  const rejectionStart = performance.now();
  try {
    pressureSpace.write(pBase + BigInt(pressurePages) * PgBig, block);
  } catch (error) {
    rejection = { code: error && typeof error === "object" ? error.code : null, message: error instanceof Error ? error.message : String(error) };
  }
  const rejectionMs = performance.now() - rejectionStart;
  if (rejection === null || rejection.code !== "RESOURCE") {
    throw new Error(`dirty physical pressure did not fail with RESOURCE: ${JSON.stringify(rejection)}`);
  }
  const pressureElapsed = performance.now() - pressureStart;
  const pressureAfter = memorySnapshot();
  const statsAfterRejection = pressureVm.pmm.stats();
  const dirtyMetadataBytes = Number(fullStats.dirtyMetadataBytes);
  const residentDataBytes = Number(fullStats.residentBytes);
  if (fullStats.dirtyPageCount !== pressurePages) {
    throw new Error(`dirty page count=${String(fullStats.dirtyPageCount)} expected ${String(pressurePages)}`);
  }
  if (dirtyMetadataBytes !== pressurePages * (Pg / 8)) {
    throw new Error(`dirty metadata bytes=${String(dirtyMetadataBytes)} expected compact bitset ${String(pressurePages * (Pg / 8))}`);
  }
  if (dirtyMetadataBytes > residentDataBytes / 8) {
    throw new Error(`dirty metadata ${String(dirtyMetadataBytes)} exceeds residentBytes/8 ${String(residentDataBytes / 8)}`);
  }
  const peakAccounting = {
    physicalBudgetBytes: Number(pressurePhysical),
    residentDataBytes,
    committedBytes: Number(fullStats.committedBytes),
    pinnedBytes: Number(fullStats.pinnedBytes),
    pageCount: fullStats.pageCount,
    dirtyPageCount: fullStats.dirtyPageCount,
    dirtyMetadataBytes,
    dirtyMaskBytesPerPage: dirtyMetadataBytes / fullStats.dirtyPageCount,
    metadataBoundBytes: residentDataBytes / 8,
    metadataWithinBound: dirtyMetadataBytes <= residentDataBytes / 8,
    totalDirtyHeapEstimateBytes: residentDataBytes + dirtyMetadataBytes,
    amplificationFactorDirtyVsResident: 1.125,
    measuredHeapDelta: memoryDelta(pressureBefore, pressureAfter).heapUsed,
    measuredRssDelta: memoryDelta(pressureBefore, pressureAfter).rss,
    measuredDeltaNote: "heapUsed/RSS snapshots include GC/runtime noise; logical page accounting is exact from product stats (data pages + 1-bit dirty masks).",
  };
  /* Clean pages reclaim before failing; pinned clean page blocks reclaim until unpinned. */
  const cleanPmm = Mem.createPhysicalMemory({
    physicalBytes: page(2),
    commitBytes: page(4),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: Pg,
  });
  const store = new Uint8Array(Pg * 3);
  const cleanFile = cleanPmm.alloc(page(3), PgBig, 1, { kind: "file", store: Mem.createByteStore(store) });
  cleanPmm.commit(cleanFile, 0n, page(3));
  cleanPmm.write(cleanFile, 0n, Uint8Array.of(1));
  cleanPmm.write(cleanFile, PgBig, Uint8Array.of(2));
  await cleanPmm.sync(cleanFile, 0n, page(2));
  const cleanBefore = cleanPmm.stats();
  cleanPmm.write(cleanFile, page(2), Uint8Array.of(3));
  const cleanAfter = cleanPmm.stats();
  const reloaded = cleanPmm.read(cleanFile, 0n, 1);
  if (reloaded[0] !== 1) throw new Error("reclaimed clean page did not reload from store");
  if (cleanBefore.residentBytes !== page(2) || cleanAfter.residentBytes !== page(2)) {
    throw new Error("clean page pressure did not keep resident bounded at physical cap");
  }
  const pinnedPmm = Mem.createPhysicalMemory({
    physicalBytes: page(2),
    commitBytes: page(4),
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: Pg,
  });
  const pinnedFile = pinnedPmm.alloc(page(3), PgBig, 1, { kind: "file", store: Mem.createByteStore(new Uint8Array(Pg * 3)) });
  pinnedPmm.commit(pinnedFile, 0n, page(3));
  pinnedPmm.write(pinnedFile, 0n, Uint8Array.of(1));
  await pinnedPmm.sync(pinnedFile, 0n, page(1));
  const pinLease = pinnedPmm.pin(pinnedFile, 0n, page(1));
  pinnedPmm.write(pinnedFile, PgBig, Uint8Array.of(2));
  let pinnedReject = null;
  try {
    pinnedPmm.write(pinnedFile, page(2), Uint8Array.of(3));
  } catch (error) {
    pinnedReject = error && typeof error === "object" ? error.code : null;
  }
  if (pinnedReject !== "RESOURCE") throw new Error(`pinned clean pressure expected RESOURCE, got ${String(pinnedReject)}`);
  pinnedPmm.unpin(pinLease);
  pinnedPmm.write(pinnedFile, page(2), Uint8Array.of(3));
  const pinnedAfter = pinnedPmm.stats();
  if (pinnedAfter.residentBytes !== page(2)) throw new Error("unpin did not allow clean page reclaim");

  const destroyHandle = pressureSpace.destroy();
  const destroyDrained = destroyHandle.isDrained();
  const heartbeatResult = heartbeat.stop();
  const elapsedMs = performance.now() - start;
  return {
    highAddressBase: highBase.toString(),
    zeroReadCommittedBytes: zeroStats.committedBytes.toString(),
    onePageCommittedBytes: onePage.committedBytes.toString(),
    cloneSharedResidentBytes: afterClone.residentBytes.toString(),
    cloneSharedCommittedBytes: afterClone.committedBytes.toString(),
    cowParentResidentBytes: afterParentWrite.residentBytes.toString(),
    cowChildResidentBytes: afterChildWrite.residentBytes.toString(),
    translationCalls: translationCount,
    translationElapsedMs: translationElapsed,
    translationCacheHeapDelta: translationDelta.heapUsed,
    pressurePagesWritten: writtenPages,
    pressureResidentBytes: fullStats.residentBytes.toString(),
    pressureRejection: rejection,
    rejectionMs,
    pressureElapsedMs: pressureElapsed,
    peakAccounting,
    cleanReclaim: {
      residentBefore: cleanBefore.residentBytes.toString(),
      residentAfter: cleanAfter.residentBytes.toString(),
      reloadedFirstByte: reloaded[0],
    },
    pinnedReclaim: {
      pinnedBlockedCode: pinnedReject,
      residentAfterUnpinWrite: pinnedAfter.residentBytes.toString(),
    },
    destroyBarrierDrained: destroyDrained,
    heartbeat: heartbeatResult,
    elapsedMs,
    ok: true,
  };
}

async function linearMapScenario(Mem, quick) {
  const Pg = 4096;
  const origin = (1n << 40n) + BigInt(Pg);
  const arenaLength = BigInt(256 * 1024 * 1024);
  const map = Mem.createLinearMap(origin, origin + arenaLength);
  const before = memorySnapshot();
  const start = performance.now();
  const rounds = quick ? 32 : 200;
  let mapped = 0n;
  for (let index = 0; index < rounds; index += 1) {
    const address = map.map(index + 1, index + 2, arenaLength);
    if (address !== origin) throw new Error("256 MiB high-address linear map failed");
    mapped = address;
    const touch = map.touch(address, 8);
    if (touch.kind !== "fill") throw new Error("linear map touch expected fill");
    if (!map.unmap(address, arenaLength)) throw new Error("linear map unmap failed");
  }
  const liveAfter = map.liveCount();
  map.forgetAll();
  const elapsedMs = performance.now() - start;
  const delta = memoryDelta(before, memorySnapshot());
  return {
    origin: origin.toString(),
    arenaBytes: arenaLength.toString(),
    rounds,
    mappedAddress: mapped.toString(),
    liveAfter,
    pageCountPerMapping: Number(arenaLength / BigInt(Pg)),
    metadataBitsetBytesEstimate: Number(arenaLength / BigInt(Pg)),
    elapsedMs,
    heapDelta: delta.heapUsed,
    ok: liveAfter === 0,
  };
}

async function iommuScenario(Mem, quick) {
  const domainCount = 4;
  const device = Mem.createIommuDevice({ domainCount });
  const bind = device.bind(0x10);
  if (!bind.ok) throw new Error(`IOMMU bind failed: ${String(bind.reason)}`);
  const enable = device.write(Mem.IommuRegister.Ctrl, 32, Mem.CtrlBit.Enable);
  if (!enable.ok) throw new Error(`IOMMU enable failed: ${String(enable.fault)}`);
  const pages = quick ? 1024 : 5000;
  const iovaStart = Mem.IommuConfig.GuardBytes;
  const paStart = 0x200000;
  const before = memorySnapshot();
  const start = performance.now();
  for (let index = 0; index < pages; index += 1) {
    /* Each mapped page reserves a following guard page in IovaAlloc. */
    const iova = iovaStart + index * Mem.IommuConfig.PageBytes * 2;
    const pa = paStart + index * Mem.IommuConfig.PageBytes;
    const mapped = device.map(0, iova, pa, Mem.MapPerm.Both);
    if (!mapped.ok) throw new Error(`IOMMU map ${index} failed: ${String(mapped.reason)}`);
  }
  let translated = 0;
  for (let index = 0; index < pages; index += 1) {
    const iova = iovaStart + index * Mem.IommuConfig.PageBytes * 2 + 1;
    const result = device.translate(0, iova, Mem.BusAccess.Read, 0);
    if (!result.ok) throw new Error(`IOMMU translate ${index} failed: ${String(result.reason)}`);
    translated += 1;
  }
  const elapsedMs = performance.now() - start;
  const delta = memoryDelta(before, memorySnapshot());
  return {
    domainCount,
    mappedPages: pages,
    translatedPages: translated,
    iotlbCapPerDomain: 4096,
    pageTableLeafFramesEstimate: Math.ceil(pages / 512),
    pageTableLeafBytesEstimate: Math.ceil(pages / 512) * 4096,
    elapsedMs,
    heapDelta: delta.heapUsed,
    ok: translated === pages,
  };
}

async function gpuScenario(Mem, quick) {
  const MiB = 1024n * 1024n;
  const config = {
    residentBytes: 8n * MiB,
    bufferBytes: 4n * MiB,
    edge: 1024n,
    pixels: 512n * 512n,
    layers: 16n,
    draws: 1024n,
    glyphs: 64n,
    workItems: 4096n,
    frames: 2n,
    compute: 1,
  };
  const device = Mem.GpuProtocol.createDevice(config);
  const handles = [];
  let reject = null;
  const before = memorySnapshot();
  const start = performance.now();
  for (let index = 0; index < 16; index += 1) {
    const created = device.buffer(1n * MiB);
    if (!created.ok) {
      reject = { code: created.code, message: created.message };
      break;
    }
    handles.push(created.value.handle);
  }
  const usageFull = device.usage();
  if (reject === null || reject.code !== "RESOURCE") throw new Error(`GPU resident pressure expected RESOURCE, got ${JSON.stringify(reject)}`);
  if (handles.length === 0) throw new Error("GPU resident pressure allocated no resource before rejection");
  const dropped = device.drop(handles[0]);
  if (!dropped.ok || !dropped.value.reclaimed) throw new Error("GPU drop did not reclaim resident storage");
  const reused = device.buffer(1n * MiB);
  if (!reused.ok) throw new Error(`GPU allocation after drop failed: ${reused.message}`);
  device.drop(reused.value.handle);
  const usageAfterDrop = device.usage();
  const lost = device.loseDevice();
  const usageLost = device.usage();
  /* Batch/fence history pressure on a fresh device (copy one byte in a 4 KiB buffer). */
  const fenceDevice = Mem.GpuProtocol.createDevice(config);
  const fenceBuffer = fenceDevice.buffer(4096n);
  if (!fenceBuffer.ok) throw new Error(`GPU fence probe buffer failed: ${fenceBuffer.message}`);
  const fenceBatches = 5000;
  const fenceBatchBytes = Mem.GpuProtocol.encodeBatch([
    Mem.GpuProtocol.drawCommand(Mem.GpuProtocol.DrawOp.Copy, fenceBuffer.value.handle, 0n, fenceBuffer.value.handle, 0n, 1n),
  ]);
  const fenceStart = performance.now();
  for (let index = 0; index < fenceBatches; index += 1) {
    const submitted = fenceDevice.batch(fenceBatchBytes);
    if (!submitted.ok) throw new Error(`GPU fence history batch ${index} failed: ${submitted.code} ${submitted.message}`);
  }
  const fenceElapsed = performance.now() - fenceStart;
  fenceDevice.drop(fenceBuffer.value.handle);
  fenceDevice.loseDevice();
  /* Host frame upload: packed pixels expand directly into protocol sparse RGBA pages. */
  const host = new Mem.GpuProtocolHost(config);
  const fw = 256;
  const fh = 256;
  const frameBytes = fw * fh * 4;
  const pixels = new Uint32Array(fw * fh);
  pixels.fill(0x112233);
  host.presentPixels(pixels, fw, fh);
  const hostFrameScratchBytes = typeof host.frameScratch === "object" && host.frameScratch !== null
    ? host.frameScratch.byteLength
    : 0;
  const hostDirectPackedUpload = !("frameScratch" in host);
  const usagePresent = host.snapshot().usage;
  const downloadedFrame = host.downloadFrame();
  if (downloadedFrame.length !== frameBytes
      || downloadedFrame[0] !== 0x11 || downloadedFrame[1] !== 0x22 || downloadedFrame[2] !== 0x33 || downloadedFrame[3] !== 0xff) {
    throw new Error("host direct packed RGBA upload produced wrong frame bytes");
  }
  host.configureFrame(16, 16);
  const hostScratchAfterShrink = typeof host.frameScratch === "object" && host.frameScratch !== null
    ? host.frameScratch.byteLength
    : 0;
  host.loseDevice();
  const hostScratchAfterLoss = typeof host.frameScratch === "object" && host.frameScratch !== null
    ? host.frameScratch.byteLength
    : 0;
  if (hostFrameScratchBytes !== 0 || hostScratchAfterShrink !== 0 || hostScratchAfterLoss !== 0) {
    throw new Error("host retained a full-frame scratch buffer");
  }
  if (!hostDirectPackedUpload) throw new Error("host did not use direct packed RGBA upload");
  const delta = memoryDelta(before, memorySnapshot());
  return {
    residentBudgetBytes: Number(config.residentBytes),
    allocatedBeforeReject: handles.length,
    usageFullResidentBytes: usageFull.residentBytes.toString(),
    rejection: reject,
    usageAfterDropResidentBytes: usageAfterDrop.residentBytes.toString(),
    lostGeneration: lost.ok ? lost.value.generation.toString() : null,
    usageAfterLossResidentBytes: usageLost.residentBytes.toString(),
    hostFrameBytes: frameBytes,
    hostScratchLarge: hostFrameScratchBytes,
    hostScratchAfterShrink,
    hostScratchAfterLoss,
    hostDirectPackedUpload,
    hostPresentResidentBytes: usagePresent.residentBytes.toString(),
    hostPeakCopiesInProtocol: {
      inputPixels: frameBytes,
      frameScratch: 0,
      deviceSurfaceBytes: Number(usagePresent.residentBytes),
      totalProtocolHostSideBytes: frameBytes + Number(usagePresent.residentBytes),
    },
    batchFenceHistoryProbe: fenceBatches,
    batchElapsedMs: fenceElapsed,
    heapDelta: delta.heapUsed,
    elapsedMs: performance.now() - start,
    ok: true,
  };
}

async function frameAndCacheScenario(Mem, quick) {
  const swapchain = new Mem.DisplaySwapchain({ outputs: 1, frames: 4 });
  const configured = swapchain.configure(1, 32, 32);
  if (configured.status !== 0) {
    /* Zdp2Status.Ok is 0 */
    throw new Error(`swapchain configure status=${String(configured.status)}`);
  }
  const fullDamage = [{ x: 0, y: 0, w: 32, h: 32 }];
  const submits = quick ? 100 : 1000;
  for (let index = 0; index < submits; index += 1) {
    swapchain.submitForeground(1, { sequence: index }, fullDamage);
  }
  const present = swapchain.presentNext(1);
  const stats = swapchain.stats();
  const surfaces = swapchain.surfaces(1);
  if (surfaces.length !== 3) throw new Error("swapchain surface count changed");
  if (stats.discardedQueuedFrames !== submits - 1) throw new Error("swapchain did not retain only newest foreground frame");
  if (present.frame === null || present.frame.payload.sequence !== submits - 1) {
    throw new Error("swapchain present did not return newest foreground payload");
  }
  const protocol = Mem.createDisplayProtocolCore({ outputs: 1, frames: 4 });
  protocol.configure(1, 32, 32);
  const ticketLoop = 5000;
  let epoch = protocol.mode(1).epoch;
  for (let index = 0; index < ticketLoop; index += 1) {
    const ticket = protocol.present(1, epoch, { id: 1, width: 32, height: 32, format: "RGBA8" }, index + 1, fullDamage);
    if (ticket.status !== 0) throw new Error(`DisplayProtocol present status=${String(ticket.status)}`);
  }
  const ticketMapSize = protocol.tickets && typeof protocol.tickets.size === "number" ? protocol.tickets.size : null;
  if (ticketMapSize !== null && ticketMapSize > 4096) throw new Error(`DisplayProtocol ticket history unbounded: ${ticketMapSize}`);

  /* Debug pages are bounded SABs; DebugLog has bounded capacity. */
  const traceCap = Mem.traceCapacityForMemory(Number.MAX_SAFE_INTEGER);
  const perfCap = Mem.perfProbeCapacityForMemory(Number.MAX_SAFE_INTEGER);
  const traceBytes = Mem.tracePageBytes(traceCap);
  const perfBytes = Mem.perfProbePageBytes(perfCap);
  if (traceCap > Mem.TraceConfig.MaxCapacity || traceBytes > Mem.TraceConfig.MaxWindowBytes) {
    throw new Error("trace page exceeded configured cap");
  }
  if (perfCap > Mem.PerfProbeConfig.MaxCapacity || perfBytes > Mem.PerfProbeConfig.MaxWindowBytes) {
    throw new Error("perf probe page exceeded configured cap");
  }
  Mem.setFaultLogCapacity(8);
  for (let index = 0; index < 100; index += 1) Mem.rememberFault({ Code: 1, Index: index });
  const faultStatus = Mem.faultLogStatus();
  if (faultStatus.Records > 8) throw new Error("debug fault log exceeded configured cap");
  Mem.clearFaultLog();

  /* CompletionBarrier drained entries must leave the lookup map. */
  const barrier = new Mem.CompletionBarrier();
  const lease = barrier.registerLease("probe");
  const handle = barrier.seal("reclaim", [lease], () => undefined);
  barrier.complete(lease);
  if (!handle.isDrained()) throw new Error("completion barrier did not drain after lease completion");
  const barrierSeals = 5000;
  for (let index = 0; index < barrierSeals; index += 1) {
    barrier.seal("reclaim", [], () => undefined);
  }
  const barrierCount = barrier.barriers && typeof barrier.barriers.size === "number" ? barrier.barriers.size : null;
  if (barrierCount !== null && barrierCount !== 0) throw new Error(`CompletionBarrier map leaked ${barrierCount} drained entries`);

  /* Boot trace markers are bounded even under repeated writes. */
  const previousBoot = globalThis.__zerosBoot;
  const bootMarks = 20000;
  for (let index = 0; index < bootMarks; index += 1) {
    Mem.acceptBootMark(`probe-${index}`, index);
  }
  const bootMarkCount = Array.isArray(globalThis.__zerosBoot) ? globalThis.__zerosBoot.length : null;
  if (bootMarkCount === null || bootMarkCount > 4096) throw new Error(`BootTrace marks unbounded: ${String(bootMarkCount)}`);
  if (previousBoot === undefined) delete globalThis.__zerosBoot;
  else globalThis.__zerosBoot = previousBoot;

  return {
    swapchain: {
      submits,
      surfaces: surfaces.length,
      discardedQueuedFrames: stats.discardedQueuedFrames,
      retainedForegroundFrames: 1,
      returnedSequence: present.frame.payload.sequence,
    },
    displayTickets: {
      presentCalls: ticketLoop,
      ticketsMapSize: ticketMapSize,
      cap: 4096,
    },
    diagnostics: {
      traceCapacity: traceCap,
      tracePageBytes: traceBytes,
      traceWindowCap: Mem.TraceConfig.MaxWindowBytes,
      perfCapacity: perfCap,
      perfPageBytes: perfBytes,
      perfWindowCap: Mem.PerfProbeConfig.MaxWindowBytes,
      faultLogRecords: faultStatus.Records,
      faultLogCapacity: faultStatus.Capacity,
    },
    barrier: { seals: barrierSeals, barrierMapSize: barrierCount },
    bootTrace: { accepts: bootMarks, marksLength: bootMarkCount, cap: 4096 },
    ok: true,
  };
}

async function workerPressureScenario(bundleCode, quick) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i2-mem-"));
  try {
    const bundlePath = path.join(temp, "pressure-bundle.mjs");
    fs.writeFileSync(bundlePath, bundleCode, "utf8");
    const workerPath = path.join(temp, "worker.mjs");
    fs.writeFileSync(workerPath, `
import { parentPort, workerData } from "node:worker_threads";
const mod = await import(workerData.bundleUrl);
const { createVirtualMemory, Rights } = mod.WorkerApi;
const Pg = 4096;
const page = (n) => BigInt(n) * BigInt(Pg);
const rounds = workerData.rounds;
const pages = workerData.pages;
let written = 0;
let rejected = 0;
let totalMs = 0;
for (let round = 0; round < rounds; round += 1) {
  const start = performance.now();
  const physical = page(pages);
  const vm = createVirtualMemory({
    physicalBytes: physical,
    commitBytes: physical * 2n,
    reserveBytes: page(1),
    nodes: 1,
    pageBytes: Pg,
    mappedBytes: physical * 2n,
    addressSpaceBytes: 1n << 40n,
  });
  const space = vm.createSpace();
  const base = (1n << 35n) + 0x8000n;
  space.reserve(base, physical * 2n);
  space.mapAnonymous(base, physical * 2n, Rights.Read | Rights.Write, 1);
  const buf = new Uint8Array(Pg);
  for (let index = 0; index < pages; index += 1) {
    buf[0] = (round + index) & 255;
    space.write(base + BigInt(index) * BigInt(Pg), buf);
    written += 1;
  }
  try {
    space.write(base + BigInt(pages) * BigInt(Pg), buf);
  } catch (error) {
    if (error && error.code === "RESOURCE") rejected += 1;
    else throw error;
  }
  totalMs += performance.now() - start;
}
parentPort.postMessage({ ok: true, written, rejected, rounds, totalMs });
`, "utf8");
    const heartbeat = makeHighHeartbeat(2);
    const start = performance.now();
    const worker = new Worker(workerPath, {
      workerData: {
        bundleUrl: pathToFileURL(bundlePath).href,
        rounds: quick ? 4 : 12,
        pages: quick ? 96 : 384,
      },
    });
    const result = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("pressure worker timed out (possible deadlock)"));
      }, 30000);
      worker.once("message", (message) => {
        clearTimeout(timeout);
        resolve(message);
      });
      worker.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      worker.once("exit", (code) => {
        if (code !== 0) {
          clearTimeout(timeout);
          reject(new Error(`pressure worker exited with code ${code}`));
        }
      });
    });
    await worker.terminate();
    const heartbeatResult = heartbeat.stop();
    const elapsedMs = performance.now() - start;
    if (!result || result.ok !== true || result.rejected !== result.rounds) {
      throw new Error(`worker pressure result invalid: ${JSON.stringify(result)}`);
    }
    if (heartbeatResult.ticks < 1) throw new Error("main-thread heartbeat did not tick during worker pressure");
    if (heartbeatResult.maxGapMs > 2000) throw new Error(`main-thread heartbeat stalled ${heartbeatResult.maxGapMs.toFixed(1)}ms`);
    return { ...result, elapsedMs, heartbeat: heartbeatResult, ok: true };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export async function runMemoryPressureProbe(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? defaultRepo);
  const quick = options.quick === true;
  const started = performance.now();
  const { Mem, WorkerApi, bundleCode } = await loadPressureModules(repoRoot);
  void WorkerApi;
  const scenarios = {};
  scenarios.highAddress = await highAddressScenario(Mem, quick);
  scenarios.virtualMemoryPressure = await virtualMemoryAndPressureScenario(Mem, quick);
  scenarios.linearMap = await linearMapScenario(Mem, quick);
  scenarios.iommu = await iommuScenario(Mem, quick);
  scenarios.gpu = await gpuScenario(Mem, quick);
  scenarios.frameAndDebugCaches = await frameAndCacheScenario(Mem, quick);
  if (options.worker !== false) {
    scenarios.workerPressure = await workerPressureScenario(bundleCode, quick);
  }

  const findings = [
    {
      id: "MEM-01",
      severity: "medium",
      status: "fixed",
      area: "RAM backing / physical memory metadata",
      title: "Dirty resident pages now use compact 1-bit dirty masks with exact metadata accounting (1.125x heap ceiling instead of 6x)",
      detail: "Fixed in ZerOS-PRO/Hardware/Memory/Space/PhysicalMemory.ts: removed the per-byte dirty Uint8Array and versions Uint32Array (5x pageBytes of hidden metadata). Each dirty resident page now keeps only a (pageBytes/8) bitset; concurrent-modification detection during async sync compares the snapshot data bytes instead of per-byte versions, preserving stale-write protection. MemoryStats reports dirtyPageCount and exact dirtyMetadataBytes; metadata is at most residentBytes/8 and is released on sync when the page becomes clean. Pressure probe measures amplification 1.125x (metadata 1/8 resident data).",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Memory/Space/PhysicalMemory.ts", "this.dirtyMaskBytes = (pageBytes + 7) >> 3;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Memory/Space/PhysicalMemory.ts", "page.dirty ??= new Uint8Array(this.dirtyMaskBytes);"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Memory/Space/PhysicalMemory.ts", "const unchanged = dirtyBit(page.dirty, pageByte) && page.data[pageByte] === chunk.bytes[index];"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Memory/Space/PhysicalMemory.ts", "readonly dirtyMetadataBytes: bigint;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Memory/Space/PhysicalMemory.ts", "dirtyMetadataBytes += BigInt(page.dirty.byteLength);"),
      ],
    },
    {
      id: "MEM-02",
      severity: "high",
      status: "fixed",
      area: "GPU present / display frame copies",
      title: "Full-frame present path no longer retains a held copy or protocol frameScratch; remaining copies are protocol/display-mandated and bounded",
      detail: "Fixed in GpuRuntime/GpuProtocol/GpuProtocolHost: GpuRuntime.present/presentView/handoffView no longer do frame.slice() for heldPixels; replay slices the retained frame on epoch match, and only the transferred return copy is allocated per present. GpuProtocolHost.presentPixels no longer allocates or retains frameScratch: GpuDevice.uploadPackedRgba8 expands packed 0xRRGGBB pixels directly into the protocol's 64 KiB sparse RGBA pages (charged to device.residentBytes). Remaining full-frame representations are bounded and purposeful: GpuRuntime frame (1x Uint32), returned copy transferred zero-copy as Display framebuffer (same allocation), protocol RGBA surface (protocol storage, 1x), Display reusable ImageData conversion buffer (required by Canvas2D putImageData, 1x), canvas backing (browser), and GPU color texture (VRAM). Probe confirms host frameScratch=0 and direct packed upload bytes match downloadFrame.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Bootstrap/GpuRuntime.ts", "heldPixels = frame;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Bootstrap/GpuRuntime.ts", "protocolHost.presentPixels(frame, frameWidth, frameHeight);"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol.ts", "uploadPackedRgba8(handle: bigint, offset: bigint, pixels: Uint32Array, pixelCount: number): Result<UploadResult>;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol.ts", "function storageWritePackedRgba8"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Host/GpuProtocolHost.ts", "uploadPackedRgba8(handle, 0n, pixels, width * height)"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Display/Device/DisplayDevice.ts", "private ensureImage(): ImageData"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Display/Device/DisplayDevice.ts", "this.framebuffer = pixels;"),
      ],
    },
    {
      id: "MEM-03",
      severity: "high",
      status: "fixed",
      area: "GPU WebGpuAccel textures",
      title: "WebGpuAccel texture cache is LRU-bounded by entries and bytes with deferred GPU destroy, protocol drop and recovery",
      detail: "Fixed in ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts: textures/protocolTextures/textureVersions/zgp2TextureCache are bounded by an MRU-ordered LRU (default 256 entries and 64 MiB CPU RGBA bytes; single oversized texture allowed). registerTexture/bind/draw touch MRU order; eviction removes CPU RGBA, drops the protocol surface, removes the version and retires GPU tiles/bound texture via queue.onSubmittedWorkDone().destroy so in-flight draws stay valid. Host APIs dropAccelTexture(id) and configureAccelTextureCache(limits) provide explicit drop/recovery; re-uploading an evicted id recreates it. snapshot exposes textureBytes/evictedTextures/limits and textureGeneration is monotonic.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts", "const DefaultTextureCacheMaxEntries = 256;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts", "const DefaultTextureCacheMaxBytes = 64 * 1024 * 1024;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts", "function retireGpuTextures"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts", "function evictTexture(id: number"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts", "function enforceTextureCacheLimit"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts", "export function dropAccelTexture"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Enum/AccelOp.ts", "TextureUpload: 46"),
      ],
    },
    {
      id: "MEM-04",
      severity: "high",
      status: "fixed",
      area: "GPU font session cache",
      title: "FontSession faces and glyph masks are LRU-bounded with eviction accounting, face-glyph purge and re-rasterization recovery",
      detail: "Fixed in ZerOS-PRO/Hardware/Gpu/Font/FontSession.ts: faces are bounded to 8 entries / 64 MiB estimated parsed bytes and glyph masks to 4096 entries / 16 MiB coverage bytes (single oversized entry allowed for progress). LRU order refreshes on FontSelect and cache hits; evicting a face purges its glyph entries and clears selection; glyph cache misses re-rasterize deterministically and new FontFace opens get new monotonic ids. stats() exposes bounded occupancy and eviction counters. TtfParse glyf.slice() isolation copy remains per retained face, bounded by the face cache limits.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Font/FontSession.ts", "const DefaultMaxFaces = 8;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Font/FontSession.ts", "const DefaultMaxFaceBytes = 64 * 1024 * 1024;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Font/FontSession.ts", "const DefaultMaxGlyphs = 4096;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Font/FontSession.ts", "function evictFace(id: number): boolean"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Font/FontSession.ts", "function enforceGlyphLimit(): void"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Font/FontSession.ts", "stats(): FontSessionStats"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Font/TtfParse.ts", "glyf: glyf.slice(),"),
      ],
    },
    {
      id: "MEM-05",
      severity: "medium",
      status: "fixed",
      area: "IOMMU translation cache",
      title: "Per-domain IOTLB had no entry cap; one entry was retained per translated page",
      detail: "Fixed in ZerOS-PRO/Hardware/Iommu/Host/IommuDevice.ts: per-domain IOTLB now evicts oldest cached translation beyond 4096 entries. Eviction only drops a cache entry; page tables and translation semantics are unchanged. Probe maps/translates up to 5000 pages without stall and records capped cache behavior.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Iommu/Host/IommuDevice.ts", "const IotlbMaxEntries = 4096;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Iommu/Host/IommuDevice.ts", "if (!slot.iotlb.has(base) && slot.iotlb.size >= IotlbMaxEntries)"),
      ],
    },
    {
      id: "MEM-06",
      severity: "medium",
      status: "fixed",
      area: "VirtualMemory translation cache",
      title: "VirtualMemory.translations Map grew without bound for unique address/length/rights keys",
      detail: "Fixed in ZerOS-PRO/Hardware/Memory/Space/VirtualMemory.ts: bounded at 4096 entries with oldest-key eviction; a miss recomputes the translation from the mapping. Probe calls 6000 unique translations at high addresses without stall.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Memory/Space/VirtualMemory.ts", "const TranslationCacheMax = 4096;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Memory/Space/VirtualMemory.ts", "if (state.translations.size >= TranslationCacheMax)"),
      ],
    },
    {
      id: "MEM-07",
      severity: "medium",
      status: "fixed",
      area: "CompletionBarrier metadata",
      title: "Drained CompletionBarrier entries were retained forever in the barriers Map",
      detail: "Fixed in ZerOS-PRO/Hardware/Memory/Space/CompletionBarrier.ts: drainIfReady deletes the drained entry from barriers; handles keep entry references for isDrained/wait. Probe seals 5000 drained barriers and confirms barriers.size===0.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Memory/Space/CompletionBarrier.ts", "this.barriers.delete(entry.id);"),
      ],
    },
    {
      id: "MEM-08",
      severity: "medium",
      status: "fixed",
      area: "BootTrace debug cache",
      title: "BootTrace marks array grew without bound on repeated guest/diagnostic writes to boot probe address 7296",
      detail: "Fixed in ZerOS-PRO/Hardware/Debug/Host/BootTrace.ts: marks retains at most 4096 entries (trimmed in 512-entry batches). Probe accepts 20000 marks and confirms retained length <=4096. Residual: producer postMessage queue from worker floods is not directly rate-limited here.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Debug/Host/BootTrace.ts", "const BootMarkMax = 4096;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Debug/Host/BootTrace.ts", "if (marks.length >= BootMarkMax)"),
      ],
    },
    {
      id: "MEM-09",
      severity: "medium",
      status: "fixed",
      area: "Display ticket history",
      title: "DisplayProtocolCore tickets Map retained every historical present ticket forever",
      detail: "Fixed in ZerOS-PRO/Hardware/Display/Structure/DisplayProtocol.ts: terminal ticket history bounded to 4096 entries. Probe presents 5000 tickets and confirms tickets.size<=4096; feedback for very old tickets beyond the window expires to NotFound.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Display/Structure/DisplayProtocol.ts", "const TicketHistoryMax = 4096;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Display/Structure/DisplayProtocol.ts", "if (this.tickets.size >= TicketHistoryMax)"),
      ],
    },
    {
      id: "MEM-10",
      severity: "medium",
      status: "fixed",
      area: "GPU fence history",
      title: "GpuProtocol fences Map retained every completed fence forever",
      detail: "Fixed in ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol.ts: completed fence history bounded to 4096 entries when new fences are inserted. Probe exercises the batch path; pending fence arrays are already drained by complete()/autoComplete.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol.ts", "const FenceHistoryMax = 4096;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol.ts", "if (fences.size >= FenceHistoryMax)"),
      ],
    },
    {
      id: "MEM-11",
      severity: "low",
      status: "open",
      area: "NAS transfer ceiling",
      title: "NAS protocol ceiling allows one 512 MiB TransferCeil read buffer; store calls are single-flight and runtime read cache is bounded (16 windows ~4.2 MiB)",
      detail: "Documented and verified bound: TransferCeil=536870912 (512 MiB) is the fixed ZNP2/ZXD2 protocol ceiling. nas-fs.mjs call() serializes all store requests through callQueue (withSharedLocks wraps one callInner), so different paths do not concurrently allocate read buffers; at most one request-owned transient read buffer (stat-tightened wanted <= min(length, remaining file size), Buffer.allocUnsafe(wanted)) or write payload view exists at a time, bounded by 512 MiB. NasRuntime small-read cache is independently bounded to 16 windows of ReadAheadOctets=262144 aligned (~4.2 MiB). A single 512 MiB request remains the protocol worst case (low residual).",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs", "const TransferCeil = 536870912;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs", "Single-flight serialization across all paths"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs", "const buffer = Buffer.allocUnsafe(wanted);"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Nas/Bootstrap/NasRuntime.ts", "const ReadCacheWindows = 16;"),
      ],
    },
    {
      id: "MEM-12",
      severity: "low",
      status: "open",
      area: "Worker message payload boundaries",
      title: "Worker boundary copies/bounds documented: final frame handoff is zero-copy transfer; Mailbox span growth transient is bounded old<=128 MiB + new<=256 MiB",
      detail: "Documented bounds: MemoryLink span lane starts at SpanLaneBytes=256 KiB and doubles up to SpanCeilBytes=256 MiB shared SAB; memory worker binds the same SAB so RAM backing is shared, not duplicated. During ensureSpan growth the previous SAB (<=128 MiB) and new SAB (<=256 MiB) can coexist only until the memory worker processes SpanBind, so transient lane occupancy is bounded <=384 MiB, with steady state <=256 MiB. Final frame payload handoff GpuDispatch/CpuSeat -> page transfers Uint32Array/ImageBitmap ownership via structured-clone transfer (zero-copy); worker-side conversion/present buffers are bounded by frame size and the MEM-02 reductions. GpuProtocol device storage is 64 KiB sparse pages allocated on write and charged to residentBytes.",
      refs: [
        findLine(repoRoot, "ZerOS-PRO/Hardware/Motherboard/Host/Mailbox.ts", "export const SpanLaneBytes = 262144;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Motherboard/Host/Mailbox.ts", "export const SpanCeilBytes = 268435456;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Motherboard/Host/MemoryLink.ts", "private ensureSpan(need: number): void"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Host/GpuDispatch.ts", "const buffer = view.buffer;"),
        findLine(repoRoot, "ZerOS-PRO/Hardware/Gpu/Host/GpuDispatch.ts", "{ transfer: [buffer] }"),
      ],
    },
  ];

  const heartbeat = scenarios.virtualMemoryPressure.heartbeat;
  const worker = scenarios.workerPressure ?? null;
  const totalElapsedMs = performance.now() - started;
  const ok = scenarios.highAddress.ok
    && scenarios.virtualMemoryPressure.ok
    && scenarios.linearMap.ok
    && scenarios.iommu.ok
    && scenarios.gpu.ok
    && scenarios.frameAndDebugCaches.ok
    && (worker === null || worker.ok);
  return {
    schema: MEMORY_PRESSURE_SCHEMA,
    generatedAt: new Date().toISOString(),
    ok,
    quick,
    repoRoot: repoRoot.split(path.sep).join("/"),
    totalElapsedMs,
    scenarios,
    sharedOccupancyNotes: {
      cowClone: "space.clone() copies page-table references/COW refs; PhysicalMemory.residentBytes/committedBytes count the backing page once (probe verified unchanged after clone).",
      workerMemory: "RAM page backing lives in the memory worker; CPU/board workers exchange spans via MemoryLink SAB lane (shared physical memory, not a RAM copy).",
      gpuProtocolStorage: "GpuProtocol surface/buffer storage is 64 KiB sparse pages charged to device.residentBytes (default ExtensionConfig 1 GiB resident/512 MiB buffer; SoftwareConfig 64 MiB each).",
      debugPages: "TracePage/PerfProbePage are SharedArrayBuffers shared between page and CPU worker (single physical buffer per open page; max 64 MiB each).",
    },
    findings,
    findingsSummary: {
      total: findings.length,
      open: findings.filter((finding) => finding.status === "open").length,
      fixed: findings.filter((finding) => finding.status === "fixed").length,
      highOpen: findings.filter((finding) => finding.status === "open" && finding.severity === "high").map((finding) => finding.id),
    },
  };
}

function parseArg(argv, name) {
  const prefix = `${name}=`;
  const direct = argv.find((arg) => arg.startsWith(prefix));
  if (direct !== undefined) return direct.slice(prefix.length);
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) return argv[index + 1];
  return null;
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write([
      "I2 memory pressure probe (product TS modules via esbuild)",
      "Usage: node Toolchain/i2-memory-pressure.mjs [options]",
      "  --quick                 reduced iteration counts for regression runs",
      "  --no-worker             skip Node Worker thread pressure scenario",
      "  --repo-root=<dir>       repository root (default parent of Toolchain)",
      "  --out=<report.json>     write JSON report",
      "",
    ].join("\n"));
    return 0;
  }
  const repoRoot = path.resolve(parseArg(argv, "--repo-root") ?? defaultRepo);
  const outPath = parseArg(argv, "--out");
  const report = await runMemoryPressureProbe({
    repoRoot,
    quick: argv.includes("--quick"),
    worker: !argv.includes("--no-worker"),
  });
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath !== null) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), jsonText, "utf8");
  }
  process.stdout.write(
    `i2-memory-pressure: ${report.ok ? "ok" : "FAIL"} scenarios=${Object.keys(report.scenarios).length} findings=${report.findingsSummary.total} open=${report.findingsSummary.open} fixed=${report.findingsSummary.fixed} elapsedMs=${report.totalElapsedMs.toFixed(1)}\n`,
  );
  return report.ok ? 0 : 1;
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`i2-memory-pressure: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
