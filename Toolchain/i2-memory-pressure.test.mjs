/**
 * I2 high-address / memory-pressure regression test.
 *
 * Runs the real product-module probe in quick mode (including a Worker-thread
 * pressure run with main-thread heartbeat) and asserts:
 * - high-address sparse/RAM/linear map/IOMMU/GPU paths stay in bounded metadata;
 * - dirty physical pressure returns RESOURCE promptly, clean reclaim and pin
 *   accounting behave, COW shared occupancy is not double-counted;
 * - bounded debug/frame/translation caches stay bounded (CompletionBarrier,
 *   BootTrace, DisplayProtocol tickets, GpuProtocolHost frameScratch);
 * - main-thread and worker pressure scenarios complete with heartbeat progress
 *   (no global stall/deadlock).
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MEMORY_PRESSURE_SCHEMA, runMemoryPressureProbe } from "./i2-memory-pressure.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

const report = await runMemoryPressureProbe({ repoRoot, quick: true });
assert.equal(report.schema, MEMORY_PRESSURE_SCHEMA);
assert.equal(report.ok, true, JSON.stringify(report.findingsSummary));

const high = report.scenarios.highAddress;
assert.ok(BigInt(high.highAddress) > 4n * 1024n * 1024n * 1024n);
assert.equal(high.sparseResidentBytes, "4096", "sparse high-address write commits one page only");
assert.equal(high.lazyCommittedUnitCount, 2, "only touched 8 GiB memory units committed");
assert.ok(high.spanMoveChunks >= 1);
assert.equal(high.spanMoveScratchCeilBytes, 1024 * 1024);

const vm = report.scenarios.virtualMemoryPressure;
assert.equal(vm.zeroReadCommittedBytes, "0", "anonymous zero read commits nothing");
assert.equal(vm.onePageCommittedBytes, "4096");
assert.equal(vm.cloneSharedResidentBytes, "4096", "COW clone counts shared physical page once");
assert.equal(vm.cloneSharedCommittedBytes, "4096");
assert.equal(vm.cowParentResidentBytes, "8192");
assert.equal(vm.cowChildResidentBytes, "12288");
assert.equal(vm.pressureRejection.code, "RESOURCE", "dirty physical pressure rejects promptly");
assert.ok(vm.rejectionMs < 1000, `pressure rejection took ${vm.rejectionMs}ms`);
assert.equal(vm.peakAccounting.amplificationFactorDirtyVsResident, 1.125);
assert.equal(vm.peakAccounting.dirtyMetadataBytes, vm.peakAccounting.residentDataBytes / 8);
assert.equal(vm.peakAccounting.metadataWithinBound, true);
assert.equal(vm.peakAccounting.totalDirtyHeapEstimateBytes, vm.peakAccounting.residentDataBytes + vm.peakAccounting.dirtyMetadataBytes);
assert.equal(vm.peakAccounting.dirtyMaskBytesPerPage, 4096 / 8);
assert.equal(vm.cleanReclaim.reloadedFirstByte, 1, "reclaimed clean page reloads from store");
assert.equal(vm.pinnedReclaim.pinnedBlockedCode, "RESOURCE", "pinned clean page blocks reclaim");
assert.equal(vm.destroyBarrierDrained, true);
assert.ok(vm.heartbeat.ticks >= 1, "in-process async pressure kept heartbeat ticking");
assert.ok(vm.heartbeat.maxGapMs < 2000, `in-process heartbeat stalled ${vm.heartbeat.maxGapMs}ms`);

assert.equal(report.scenarios.linearMap.liveAfter, 0);
assert.equal(report.scenarios.linearMap.pageCountPerMapping, 65536);
assert.equal(report.scenarios.linearMap.metadataBitsetBytesEstimate, 65536);
assert.equal(report.scenarios.iommu.ok, true);
assert.equal(report.scenarios.iommu.mappedPages, report.scenarios.iommu.translatedPages);
assert.equal(report.scenarios.iommu.iotlbCapPerDomain, 4096);

const gpu = report.scenarios.gpu;
assert.equal(gpu.rejection.code, "RESOURCE");
assert.equal(gpu.usageAfterDropResidentBytes, String(Number(gpu.usageFullResidentBytes) - 1024 * 1024));
assert.equal(gpu.usageAfterLossResidentBytes, "0");
assert.equal(gpu.hostScratchLarge, 0, "present path keeps no frameScratch buffer");
assert.equal(gpu.hostScratchAfterShrink, 0, "configureFrame keeps no frameScratch");
assert.equal(gpu.hostScratchAfterLoss, 0, "loseDevice keeps no frameScratch");
assert.equal(gpu.hostDirectPackedUpload, true, "packed pixels expand directly into protocol sparse pages");
assert.equal(
  gpu.hostPeakCopiesInProtocol.totalProtocolHostSideBytes,
  gpu.hostFrameBytes + gpu.hostPeakCopiesInProtocol.deviceSurfaceBytes,
  "protocol host transient is only the caller frame plus protocol surface",
);
assert.equal(gpu.hostPeakCopiesInProtocol.frameScratch, 0);
assert.equal(gpu.batchFenceHistoryProbe, 5000);

const caches = report.scenarios.frameAndDebugCaches;
assert.equal(caches.swapchain.surfaces, 3);
assert.equal(caches.swapchain.retainedForegroundFrames, 1);
assert.equal(caches.swapchain.discardedQueuedFrames, caches.swapchain.submits - 1);
assert.ok(caches.displayTickets.ticketsMapSize <= caches.displayTickets.cap, "ticket history bounded");
assert.ok(caches.diagnostics.tracePageBytes <= caches.diagnostics.traceWindowCap);
assert.ok(caches.diagnostics.perfPageBytes <= caches.diagnostics.perfWindowCap);
assert.equal(caches.diagnostics.faultLogRecords, 8);
assert.equal(caches.barrier.barrierMapSize, 0, "drained completion barriers leave map");
assert.ok(caches.bootTrace.marksLength <= caches.bootTrace.cap, "boot trace marks bounded");

const worker = report.scenarios.workerPressure;
assert.equal(worker.ok, true);
assert.equal(worker.rejected, worker.rounds, "worker pressure rejected every over-cap allocation");
assert.ok(worker.heartbeat.ticks >= 1, "main-thread heartbeat ticked during worker pressure");
assert.ok(worker.heartbeat.maxGapMs < 2000, `main thread stalled ${worker.heartbeat.maxGapMs}ms during worker pressure`);

const byId = new Map(report.findings.map((finding) => [finding.id, finding]));
for (const id of ["MEM-01", "MEM-02", "MEM-03", "MEM-04"]) {
  assert.equal(byId.get(id)?.status, "fixed", `${id} should be reported fixed`);
  assert.ok(byId.get(id)?.detail.length > 40, `${id} has before/after remediation detail`);
}
assert.equal(byId.get("MEM-02")?.severity, "high");
assert.equal(byId.get("MEM-03")?.severity, "high");
assert.equal(byId.get("MEM-04")?.severity, "high");
for (const id of ["MEM-05", "MEM-06", "MEM-07", "MEM-08", "MEM-09", "MEM-10"]) {
  assert.equal(byId.get(id)?.status, "fixed", `${id} should be reported fixed`);
}
for (const id of ["MEM-11", "MEM-12"]) {
  assert.equal(byId.get(id)?.status, "open", `${id} low-severity documented bound remains tracked`);
  assert.equal(byId.get(id)?.severity, "low");
}
assert.equal(report.findingsSummary.open, 2);
assert.equal(report.findingsSummary.fixed, 10);
assert.deepEqual(report.findingsSummary.highOpen, []);

console.log(
  `i2-memory-pressure: high-address sparse/COW/RESOURCE pressure ok; clean reclaim + pin; bounded caches; worker heartbeat ticks=${worker.heartbeat.ticks} maxGapMs=${worker.heartbeat.maxGapMs.toFixed(1)}; open findings=${report.findingsSummary.open} fixed=${report.findingsSummary.fixed}`,
);
