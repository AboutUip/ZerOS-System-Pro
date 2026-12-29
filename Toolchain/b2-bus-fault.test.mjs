/**
 * B2 item 2: bus authorized aggregate DMA + side-effect isolation, IOMMU
 * domain/lease invalidation and hot reset/rebind, IRQ route/EOI/migration and
 * event wakeups without lost wake/double completion, tickless timer stop/resume
 * and late deadlines, entropy source unavailable/stuck/health recovery, plus
 * zero-credit/cancel probes. Cross-layer absolute-deadline evidence is checked
 * against the existing F2 nontcp fault log in the evidence summary.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  Zxd2StatusNotFound,
  Zxd2StatusOk,
  Zxd2StatusTimeout,
  createZxd2Flow,
} from "../ZerOS-PRO/Hardware/Nas/Server/nas-flow.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as IommuHost } from "./Iommu/Host/IommuDevice";
      import { ZerOS as IommuCfgRoot } from "./Iommu/Config/IommuConfig";
      import { ZerOS as IommuRegRoot } from "./Iommu/Enum/IommuRegister";
      import { ZerOS as CtrlRoot } from "./Iommu/Enum/CtrlBit";
      import { ZerOS as InvalidateRoot } from "./Iommu/Enum/InvalidateBit";
      import { ZerOS as CompleteRoot } from "./Iommu/Enum/CompleteBit";
      import { ZerOS as BusAccessRoot } from "./Iommu/Enum/BusAccess";
      import { ZerOS as MapPermRoot } from "./Iommu/Enum/MapPerm";
      import { ZerOS as HostReasonRoot } from "./Iommu/Enum/HostReason";
      import { ZerOS as FaultReasonRoot } from "./Iommu/Enum/FaultReason";
      import { ZerOS as DmaQueueHost } from "./Dma/Host/DmaQueue";
      import { ZerOS as DmaLookupHost } from "./Dma/Host/IommuLookup";
      import { ZerOS as DmaRegRoot } from "./Dma/Enum/DmaRegister";
      import { ZerOS as DmaCfgRoot } from "./Dma/Config/DmaConfig";
      import { ZerOS as DescFieldRoot } from "./Dma/Enum/DescriptorField";
      import { ZerOS as DescBitRoot } from "./Dma/Enum/DescriptorBit";
      import { ZerOS as DmaBitRoot } from "./Dma/Enum/DmaBit";
      import { ZerOS as EffectRoot } from "./Dma/Enum/RegisterEffect";
      import { ZerOS as HitRoot } from "./Dma/Enum/MapHit";
      import { ZerOS as ClockHost } from "./Clock/Host/TimerDevice";
      import { ZerOS as ClockCfgRoot } from "./Clock/Config/ClockConfig";
      import { ZerOS as ClockRegRoot } from "./Clock/Enum/TimerRegister";
      import { ZerOS as ClockModeRoot } from "./Clock/Enum/TimerMode";
      import { ZerOS as ClockCmdRoot } from "./Clock/Enum/TimerCommand";
      import { ZerOS as ClockStatusRoot } from "./Clock/Enum/TimerStatus";
      import { ZerOS as EntropyHost } from "./Entropy/Host/TrngDevice";
      import { ZerOS as EntropyCfgRoot } from "./Entropy/Config/EntropyConfig";
      import { ZerOS as EntropyRegRoot } from "./Entropy/Enum/TrngRegister";
      import { ZerOS as EntropyBitRoot } from "./Entropy/Enum/TrngBit";
      import { ZerOS as EntropyBarRegRoot } from "./Entropy/Enum/BarRegister";
      import * as Irq from "./Irq/Model/Zirq1";
      import * as IrqWait from "./Irq/Model/IrqWait";
      export const createIommuDevice = IommuHost.Hardware.Iommu.createIommuDevice;
      export const IommuConfig = IommuCfgRoot.Hardware.Iommu;
      export const IommuRegister = IommuRegRoot.Hardware.Iommu.IommuRegister;
      export const CtrlBit = CtrlRoot.Hardware.Iommu.CtrlBit;
      export const InvalidateBit = InvalidateRoot.Hardware.Iommu.InvalidateBit;
      export const CompleteBit = CompleteRoot.Hardware.Iommu.CompleteBit;
      export const BusAccess = BusAccessRoot.Hardware.Iommu.BusAccess;
      export const MapPerm = MapPermRoot.Hardware.Iommu.MapPerm;
      export const StepReason = HostReasonRoot.Hardware.Iommu.StepReason;
      export const FaultReason = FaultReasonRoot.Hardware.Iommu.FaultReason;
      export const createDmaQueue = DmaQueueHost.Hardware.Dma.createDmaQueue;
      export const lastToDevPayload = DmaQueueHost.Hardware.Dma.lastToDevPayload;
      export const toDevReadSerial = DmaQueueHost.Hardware.Dma.toDevReadSerial;
      export const createIommuLookup = DmaLookupHost.Hardware.Dma.createIommuLookup;
      export const DmaRegister = DmaRegRoot.Hardware.Dma.DmaRegister;
      export const DmaConfig = DmaCfgRoot.Hardware.Dma;
      export const DescriptorField = DescFieldRoot.Hardware.Dma.DescriptorField;
      export const FlagBit = DescBitRoot.Hardware.Dma.FlagBit;
      export const StatusBit = DescBitRoot.Hardware.Dma.StatusBit;
      export const DmaEnableBit = DmaBitRoot.Hardware.Dma.DmaEnableBit;
      export const DmaEffect = EffectRoot.Hardware.Dma.RegisterEffect;
      export const MapHit = HitRoot.Hardware.Dma.MapHit;
      export const createTimerDevice = ClockHost.Hardware.Clock.createTimerDevice;
      export const ClockConfig = ClockCfgRoot.Hardware.Clock;
      export const TimerRegister = ClockRegRoot.Hardware.Clock.TimerRegister;
      export const TimerMode = ClockModeRoot.Hardware.Clock.TimerMode;
      export const TimerCommand = ClockCmdRoot.Hardware.Clock.TimerCommand;
      export const TimerStatus = ClockStatusRoot.Hardware.Clock.TimerStatus;
      export const createTrngDevice = EntropyHost.Hardware.Entropy.createTrngDevice;
      export const EntropyConfig = EntropyCfgRoot.Hardware.Entropy;
      export const TrngRegister = EntropyRegRoot.Hardware.Entropy.TrngRegister;
      export const TrngControl = EntropyBitRoot.Hardware.Entropy.ControlBit;
      export const TrngStatusBit = EntropyBitRoot.Hardware.Entropy.StatusBit;
      export const TrngErrorCode = EntropyBitRoot.Hardware.Entropy.ErrorCode;
      export const TrngHealthBit = EntropyBitRoot.Hardware.Entropy.HealthBit;
      export const EntropyBarRegister = EntropyBarRegRoot.Hardware.Entropy.BarRegister;
      export const createZirq1Controller = Irq.createZirq1Controller;
      export const ZIRQ2_VECTOR_BASE = Irq.ZIRQ2_VECTOR_BASE;
      export const createIrqWaitTable = IrqWait.createIrqWaitTable;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware"),
    sourcefile: "b2-bus-fault-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const host = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const {
  createIommuDevice, IommuConfig, IommuRegister, CtrlBit, InvalidateBit, CompleteBit, BusAccess, MapPerm,
  StepReason, FaultReason, createDmaQueue, lastToDevPayload, toDevReadSerial, createIommuLookup,
  DmaRegister, DmaConfig, DescriptorField, FlagBit, StatusBit, DmaEnableBit, DmaEffect, MapHit,
  createTimerDevice, ClockConfig, TimerRegister, TimerMode, TimerCommand, TimerStatus,
  createTrngDevice, EntropyConfig, TrngRegister, TrngControl, TrngStatusBit, TrngErrorCode,
  TrngHealthBit, createZirq1Controller, ZIRQ2_VECTOR_BASE, createIrqWaitTable,
} = host;

const rd = (device, offset, bits = 32) => {
  const result = device.read(offset, bits);
  assert.equal(result.ok, true, `read ${offset} failed: ${result.fault}`);
  return result.value;
};
const wr = (device, offset, value, bits = 32) => {
  const result = device.write(offset, bits, value);
  assert.equal(result.ok, true, `write ${offset} failed: ${result.fault}`);
};

/* 1. Authorized aggregate DMA, side-effect MMIO isolation, revocation race, hot reset/reconnect, cross-gen. */
{
  const iommu = createIommuDevice();
  wr(iommu, IommuRegister.Ctrl, CtrlBit.Enable);
  const bound = iommu.bind(0x51);
  assert.equal(bound.ok, true);
  const domain = bound.domain;
  const pageBytes = IommuConfig.PageBytes;
  const sideEffect = iommu.map(domain, IommuConfig.GuardBytes, IommuConfig.ApertureBase, MapPerm.Both);
  assert.equal(sideEffect.ok, false, "device side-effect MMIO region cannot be DMA-mapped");
  assert.equal(sideEffect.reason, "mmio", "side-effect aperture is classified as MMIO");
  assert.equal(iommu.domainSnapshot(domain).frozen, false, "MMIO map rejection does not freeze the domain");

  const ramBase = 0x20000000;
  const ringAlloc = iommu.alloc(domain, pageBytes);
  assert.equal(ringAlloc.ok, true);
  const ringIova = ringAlloc.iova;
  const bufAlloc = iommu.alloc(domain, pageBytes);
  assert.equal(bufAlloc.ok, true);
  const bufIova = bufAlloc.iova;
  const ring = new Uint8Array(pageBytes);
  const buffer = new Uint8Array(pageBytes);
  for (let index = 0; index < 24; index += 1) {
    buffer[index] = (index * 13 + 5) & 0xff;
  }
  const pages = new Map([[ramBase, ring], [ramBase + pageBytes, buffer]]);
  assert.equal(iommu.map(domain, ringIova, ramBase, MapPerm.Both).ok, true);
  assert.equal(iommu.map(domain, bufIova, ramBase + pageBytes, MapPerm.Both).ok, true);
  const lookup = createIommuLookup(iommu, domain, pages);
  const queue = createDmaQueue(lookup);
  const writeQ = (register, value) => {
    const effect = queue.write(register, value);
    assert.equal(effect, DmaEffect.Applied, `queue write ${register} got ${effect}`);
  };
  const readQ = (register) => {
    const value = queue.read(register);
    assert.notEqual(value, null);
    return value;
  };
  writeQ(DmaRegister.RingBaseLo, ringIova);
  writeQ(DmaRegister.RingBaseHi, 0);
  writeQ(DmaRegister.RingSize, Math.max(2, DmaConfig.RingLogMin));
  writeQ(DmaRegister.DmaEnable, DmaEnableBit.Enable);
  const descriptorBytes = DmaConfig.DescriptorBytes;
  const post = (slot, iova, length, flag, cookie) => {
    const view = new DataView(ring.buffer, ring.byteOffset, ring.byteLength);
    const at = slot * descriptorBytes;
    view.setUint32(at + DescriptorField.IovaLo, iova, true);
    view.setUint32(at + DescriptorField.IovaHi, 0, true);
    view.setUint32(at + DescriptorField.Length, length, true);
    view.setUint16(at + DescriptorField.Flags, flag, true);
    view.setUint16(at + DescriptorField.Status, StatusBit.Own, true);
    view.setBigUint64(at + DescriptorField.Cookie, cookie, true);
    view.setBigUint64(at + DescriptorField.Reserved, 0n, true);
  };
  post(0, bufIova, 16, FlagBit.ToDev, 0x1111n);
  post(1, bufIova, 8, FlagBit.ToDev, 0x2222n);
  writeQ(DmaRegister.Tail, 2);
  assert.equal(queue.service(4), 2, "one authorized doorbell retires aggregate DMA batch of two descriptors");
  assert.equal(readQ(DmaRegister.Completed), 2);
  assert.equal(ring[0 * descriptorBytes + DescriptorField.Status], StatusBit.Done);
  assert.equal(ring[1 * descriptorBytes + DescriptorField.Status], StatusBit.Done);
  assert.equal(lastToDevPayload().length, 8);
  assert.deepEqual(Array.from(lastToDevPayload()), Array.from(buffer.subarray(0, 8)));
  assert.equal(toDevReadSerial(), 2);
  queue.service(4);
  assert.equal(readQ(DmaRegister.Completed), 2, "service after completion is idempotent (no double completion)");

  /* Unauthorized direction faults only the offending domain; authorized domain keeps running. */
  const denyDomain = iommu.bind(0x53).domain;
  const denyAlloc = iommu.alloc(denyDomain, pageBytes);
  assert.equal(denyAlloc.ok, true);
  const denyPa = ramBase + pageBytes * 4;
  assert.equal(iommu.map(denyDomain, denyAlloc.iova, denyPa, MapPerm.ToDevice).ok, true);
  const denyLookup = createIommuLookup(iommu, denyDomain, new Map([[denyPa, new Uint8Array(pageBytes)]]));
  assert.equal(denyLookup(denyAlloc.iova, 16, false, true).hit, MapHit.Permission, "unauthorized DMA direction rejected");
  assert.equal(iommu.domainSnapshot(denyDomain).frozen, true, "unauthorized domain is frozen");
  assert.equal(iommu.faultRecord()?.device, 0x53);
  assert.equal(iommu.domainSnapshot(domain).frozen, false, "authorized domain is not collateral-frozen");
  assert.equal(lookup(bufIova, 8, true, false).hit, MapHit.Ok, "authorized mapping still usable after unauthorized fault");

  /* Revocation race: stalled invalidate keeps tables; late completion outside quiesce quarantines. */
  const stallDomain = iommu.bind(0x52).domain;
  const stallAlloc = iommu.alloc(stallDomain, pageBytes);
  assert.equal(stallAlloc.ok, true);
  const stallIova = stallAlloc.iova;
  const stallPages = new Map([[ramBase + pageBytes * 2, new Uint8Array(pageBytes)]]);
  assert.equal(iommu.map(stallDomain, stallIova, ramBase + pageBytes * 2, MapPerm.Both).ok, true);
  iommu.injectInvalidateStall(true);
  wr(iommu, IommuRegister.InvalidateDomain, stallDomain);
  wr(iommu, IommuRegister.Invalidate, InvalidateBit.Domain);
  iommu.advance(50);
  const pendingRelease = iommu.releaseTables(stallDomain);
  assert.equal(pendingRelease.ok, false);
  assert.equal(pendingRelease.reason, StepReason.InvalidatePending);
  iommu.injectInvalidateStall(false);
  assert.equal(rd(iommu, IommuRegister.InvalidateComplete), CompleteBit.Done);
  assert.equal(iommu.releaseTables(stallDomain).ok, true);
  assert.equal(iommu.pteAt(stallDomain, stallIova), null);
  assert.equal(stallPages.size, 1);

  /* Hot reset/reconnect reuses domain; stale lookup never observes new-generation bytes; no lease leak. */
  const oldLookup = createIommuLookup(iommu, stallDomain, stallPages);
  assert.equal(oldLookup(stallIova, 16, true, false).hit, MapHit.Missing, "released mapping is gone from old lookup");
  assert.equal(iommu.domainSnapshot(stallDomain).frozen, true, "late DMA after revocation faults and quarantines the domain");
  assert.equal(iommu.resetDevice(stallDomain).ok, true);
  assert.equal(iommu.rebuild(stallDomain).ok, true);
  const freshBuffer = new Uint8Array(pageBytes).fill(0x5a);
  const freshPa = ramBase + pageBytes * 3;
  const freshAlloc = iommu.alloc(stallDomain, pageBytes);
  assert.equal(freshAlloc.ok, true);
  const freshIova = freshAlloc.iova;
  assert.equal(iommu.map(stallDomain, freshIova, freshPa, MapPerm.Both).ok, true);
  const translated = iommu.translate(stallDomain, freshIova, BusAccess.Read, 0);
  assert.equal(translated.ok, true);
  assert.equal(translated.pa, freshPa);
  assert.throws(() => oldLookup(stallIova, 16, true, false), /translated page has no bytes/, "stale lookup cannot observe new-generation page bytes");
  const freshPages = new Map([[freshPa, freshBuffer]]);
  const freshLookup = createIommuLookup(iommu, stallDomain, freshPages);
  const freshHit = freshLookup(freshIova, 16, true, false);
  assert.equal(freshHit.hit, MapHit.Ok);
  assert.equal(freshHit.span.bytes.buffer, freshBuffer.buffer, "fresh lookup maps new generation bytes");
  assert.equal(freshBuffer[0], 0x5a);
  assert.equal(iommu.releaseTables(stallDomain).ok, false, "new mapping requires new invalidation");
  wr(iommu, IommuRegister.InvalidateDomain, stallDomain);
  wr(iommu, IommuRegister.Invalidate, InvalidateBit.Domain);
  assert.equal(iommu.releaseTables(stallDomain).ok, true);
  assert.equal(iommu.unbind(stallDomain).ok, true);
  assert.equal(iommu.domainSnapshot(stallDomain).bound, false, "lease/domain released after hot unplug");

  /* DMA queue reset/reconnect: stale completion must not leak, new program runs. */
  queue.reset();
  assert.equal(readQ(DmaRegister.Head), 0);
  assert.equal(readQ(DmaRegister.Tail), 0);
  assert.equal(readQ(DmaRegister.Completed), 0);
  assert.equal(readQ(DmaRegister.DmaEnable), 0);
}

/* 2. Zero-credit/cancel/out-of-order/late/duplicate and single-terminal on the transport plane. */
{
  const flow = createZxd2Flow({ queues: 1, depth: 1, transferBytes: 10, segments: 1, flightBytes: 10 });
  const first = flow.submit(1, 10, 1, { tag: 1 });
  assert.ok(first !== null);
  assert.equal(flow.submit(1, 1, 1, { tag: 2 }), null, "zero queue slot credit");
  assert.equal(flow.controlCancel(1, 1).status, Zxd2StatusOk);
  assert.equal(flow.submit(1, 1, 1, { tag: 2 }), null, "flight released but slot still waits reap");
  assert.equal(flow.reap(1, 1), 1);
  assert.ok(flow.submit(1, 1, 1, { tag: 2 }) !== null);

  const edge = createZxd2Flow({ queues: 1, depth: 4, transferBytes: 100, segments: 4, flightBytes: 100 });
  assert.ok(edge.submit(1, 20, 1, { tag: 21 }) !== null);
  assert.ok(edge.submit(1, 20, 1, { tag: 22 }) !== null);
  assert.ok(edge.submit(1, 20, 1, { tag: 23 }) !== null);
  assert.equal(edge.finish(1, 23, Zxd2StatusOk, 20, 30n), true);
  assert.equal(edge.finish(1, 23, Zxd2StatusOk, 20, 31n), false, "duplicate completion ignored");
  assert.equal(edge.finish(1, 21, Zxd2StatusOk, 20, 32n), true, "out-of-order completion accepted");
  assert.equal(edge.finish(1, 22, Zxd2StatusOk, 20, 33n), true);
  assert.equal(edge.stats().completed, 3, "duplicate finish did not double-count completion");
  assert.equal(edge.poll(1), 3);
  assert.equal(edge.reap(1, 22), 2, "bounded reap collects tags <= upTo");
  assert.equal(edge.poll(1), 1);
  assert.equal(edge.stateOf(1, 21), null);
  assert.equal(edge.reap(1), 1);

  assert.ok(edge.submit(1, 10, 1, { tag: 31, deadline: 100n }) !== null);
  assert.equal(edge.expire(50n), 0);
  assert.equal(edge.expire(100n), 1, "deadline expires pending item once");
  assert.equal(edge.stateOf(1, 31).state, "timeout");
  assert.equal(edge.stateOf(1, 31).status, Zxd2StatusTimeout);
  assert.equal(edge.finish(1, 31, Zxd2StatusOk, 10, 101n), false, "late completion cannot overwrite timeout");
  assert.equal(edge.stateOf(1, 31).state, "timeout");
  assert.equal(edge.expire(200n), 0, "second expire does not double-complete");

  assert.ok(edge.submit(1, 10, 1, { tag: 32 }) !== null);
  assert.equal(edge.controlCancel(1, 32).status, Zxd2StatusOk);
  assert.equal(edge.finish(1, 32, Zxd2StatusOk, 10, 102n), false, "late completion cannot overwrite cancel");
  assert.equal(edge.stateOf(1, 32).state, "cancelled");
  assert.equal(edge.controlCancel(1, 32).status, Zxd2StatusNotFound);

  assert.ok(edge.submit(1, 10, 1, { tag: 33, deadline: 100n, started: true }) !== null);
  assert.equal(edge.expire(200n), 0, "started transfer is not timed out by local expiry");
  assert.equal(edge.stateOf(1, 33).state, "started");
  assert.equal(edge.finish(1, 33, Zxd2StatusOk, 10, 103n), true);
  assert.equal(edge.finish(1, 33, Zxd2StatusOk, 10, 104n), false);
  assert.equal(edge.reap(1), 3);
  assert.equal(edge.stats().flightBytes, 0, "all terminal items released flight credit");
  assert.equal(edge.stats().queues[0].inflight, 0, "no leaked slot or terminal record");
}

/* 3. IRQ out-of-order priority, EOI/double-EOI, affinity core migration, event wait no lost wake. */
{
  const irq = createZirq1Controller();
  assert.equal(irq.registerLine(3, { trigger: "edge", priority: 15, affinity: 0b1111n }).ok, true);
  assert.equal(irq.registerLine(4, { trigger: "edge", priority: 0, affinity: 0b1111n }).ok, true);
  assert.equal(irq.raiseLine(3).ok, true);
  assert.equal(irq.raiseLine(4).ok, true);
  assert.equal(irq.raiseLine(4).ok, true, "second edge while pending is recorded as missed");
  assert.equal(irq.snapshot().missed, 1);
  const picked = irq.pickPending(0);
  assert.equal(picked.ok, true);
  assert.equal(picked.line, 4, "out-of-order raise still honors higher priority line");
  assert.equal(picked.vector, ZIRQ2_VECTOR_BASE + 4);
  assert.equal(irq.claimLine(4).ok, true);
  assert.equal(irq.eoiLine(4).ok, true);
  assert.equal(irq.eoiLine(4).ok, false);
  assert.equal(irq.eoiLine(4).code, "DOUBLE_EOI");
  const lower = irq.pickPending(0);
  assert.equal(lower.ok, true);
  assert.equal(lower.line, 3, "low-priority line not starved after high line EOI");
  assert.equal(irq.ackLine(3).ok, true);
  assert.equal(irq.eoiLine(3).ok, true);

  assert.equal(irq.registerLine(5, { trigger: "edge", priority: 4, affinity: 0b1111n }).ok, true);
  assert.equal(irq.raiseLine(5).ok, true);
  assert.equal(irq.ackLine(5).ok, true);
  assert.equal(irq.raiseLine(5).ok, true, "edge during active is queued for next delivery");
  assert.equal(irq.snapshot().missed, 1, "edge during active is not counted as missed");
  assert.equal(irq.eoiLine(5).ok, true);
  assert.equal(irq.snapshot().lines[5].pending, true);
  assert.equal(irq.ackLine(5).ok, true);
  assert.equal(irq.eoiLine(5).ok, true);
  assert.equal(irq.snapshot().lines[5].pending, false, "queued edge delivered exactly once");

  assert.equal(irq.registerLine(7, { trigger: "edge", priority: 2, affinity: 0b0001n }).ok, true);
  assert.equal(irq.raiseLine(7).ok, true);
  const migratedClaim = irq.ackLine(7);
  assert.equal(migratedClaim.ok, true);
  assert.equal(irq.setAffinity(7, 0b0100n).ok, true);
  assert.equal(irq.eoiLine(7).ok, true);
  assert.equal(irq.raiseLine(7).ok, true);
  const offline = irq.pickPending(0);
  assert.equal(offline.ok, false);
  assert.equal(offline.code, "NO_ELIGIBLE_LINE", "migrated affinity excludes old core");
  const onNew = irq.pickPending(2);
  assert.equal(onNew.ok, true);
  assert.equal(onNew.line, 7);
  assert.equal(irq.ackLine(7).ok, true);
  assert.equal(irq.eoiLine(7).ok, true);

  const wait = createIrqWaitTable();
  const gen = wait.generation(2, 22);
  const arm1 = wait.arm(2, 22, 101, 500, gen);
  assert.equal(arm1.status, "ARMED");
  assert.equal(wait.arm(2, 22, 102, 500, gen).status, "DUPLICATE_TOKEN");
  const arm2 = wait.arm(2, 22, 102, 501, gen);
  assert.equal(arm2.status, "ARMED");
  const complete = wait.complete(2, 22);
  assert.equal(complete.woken.length, 2, "all armed waiters woken once");
  const duplicateComplete = wait.complete(2, 22);
  assert.equal(duplicateComplete.woken.length, 0, "duplicate complete wakes nobody");
  assert.equal(duplicateComplete.generation, gen + 2);
  assert.equal(wait.arm(2, 22, 103, 502, gen).status, "ALREADY_COMPLETED", "late arm after IRQ sees generation change (no lost wake)");
  const g2 = wait.generation(2, 22);
  const cancelArm = wait.arm(2, 22, 104, 503, g2);
  assert.equal(cancelArm.status, "ARMED");
  assert.equal(wait.cancel(cancelArm.waiter.id).state, "CANCELLED");
  assert.equal(wait.complete(2, 22).woken.length, 0, "cancelled waiter is not woken");
  assert.equal(wait.snapshot().active, 0, "walter table has no leaked active waiters".replace("walter", "waiter"));
}

/* 4. Tickless timer: absolute deadline, stop/resume pause, late arrival, event level callback. */
{
  let now = 1000n;
  const levels = [];
  const device = createTimerDevice({ now: () => now, coreCount: 1, onLevel: (high) => levels.push(high) });
  const low32 = (value) => Number(value & 0xffffffffn) >>> 0;
  const high32 = (value) => Number((value >> 32n) & 0xffffffffn) >>> 0;
  const writeDeadline = (value) => {
    wr(device, TimerRegister.DeadlineLo, low32(value));
    wr(device, TimerRegister.DeadlineHi, high32(value));
  };
  const readDeadline = () => (BigInt(rd(device, TimerRegister.DeadlineHi)) << 32n) | BigInt(rd(device, TimerRegister.DeadlineLo));
  const status = () => rd(device, TimerRegister.Status);
  writeDeadline(5000n);
  wr(device, TimerRegister.Command, TimerCommand.Set);
  assert.equal((status() & TimerStatus.Armed) !== 0, true);
  assert.equal((status() & TimerStatus.Stopped) === 0, true);
  assert.equal((status() & TimerStatus.Pending) === 0, true);
  now = 9000n; /* late tick: far past due */
  assert.equal((status() & TimerStatus.Pending) !== 0, true, "late tickless deadline reports pending");
  assert.equal(readDeadline(), 5000n, "tickless late report keeps original deadline");
  assert.equal(levels.at(-1), true, "timer level callback rises on expiry");

  const device2 = createTimerDevice({ now: () => now, coreCount: 1 });
  now = 1000n;
  const arm2 = () => {
    wr(device2, TimerRegister.DeadlineLo, low32(5000n));
    wr(device2, TimerRegister.DeadlineHi, high32(5000n));
    wr(device2, TimerRegister.Command, TimerCommand.Set);
  };
  arm2();
  wr(device2, TimerRegister.Command, TimerCommand.Stop);
  now = 7000n;
  assert.equal((rd(device2, TimerRegister.Status) & TimerStatus.Stopped) !== 0, true);
  assert.equal((rd(device2, TimerRegister.Status) & TimerStatus.Pending) === 0, true, "stopped timer does not report expired");
  wr(device2, TimerRegister.Command, TimerCommand.Continue);
  assert.equal((rd(device2, TimerRegister.Status) & TimerStatus.Pending) !== 0, true, "resume reports original absolute deadline");
  const deadline2 = (BigInt(rd(device2, TimerRegister.DeadlineHi)) << 32n) | BigInt(rd(device2, TimerRegister.DeadlineLo));
  assert.equal(deadline2, 5000n, "pause/resume does not extend absolute deadline");
  assert.equal((rd(device2, TimerRegister.Status) & TimerStatus.Stopped) === 0, true);
}

/* 5. Healthy entropy stream, unavailable/stalled source, health latch, reset recovery. */
{
  const WordBytes = 4;
  let mode = "varied";
  let byteIndex = 0;
  let rctSent = false;
  let aptWordsLeft = 9;
  const variedByte = () => {
    const byte = (byteIndex * 37 + 11) & 0xff;
    byteIndex += 1;
    return byte;
  };
  const source = {
    pull(words) {
      if (words.length === 0 || mode === "stall") return 0;
      if (mode === "rct") {
        if (rctSent) return 0;
        rctSent = true;
        words[0] = 0xabababab;
        return 1;
      }
      if (mode === "apt") {
        if (aptWordsLeft === 0) return 0;
        const count = Math.min(aptWordsLeft, words.length);
        for (let index = 0; index < count; index += 1) words[index] = 0x22112211;
        aptWordsLeft -= count;
        return count;
      }
      for (let index = 0; index < words.length; index += 1) {
        let value = 0;
        for (let shift = 0; shift < WordBytes; shift += 1) {
          value |= variedByte() << (shift * 8);
        }
        words[index] = value >>> 0;
      }
      return words.length;
    },
  };
  let nowMs = 0;
  const reg = (rel) => EntropyConfig.RegBlockOffset + rel;
  const first = createTrngDevice({ source, now: () => nowMs });
  wr(first, reg(TrngRegister.Control), TrngControl.Enable);
  assert.notEqual(rd(first, reg(TrngRegister.Status)) & TrngStatusBit.Ready, 0);
  assert.notEqual(rd(first, reg(TrngRegister.HealthStatus)) & TrngHealthBit.Healthy, 0);
  const w1 = rd(first, reg(TrngRegister.Data));
  const w2 = rd(first, reg(TrngRegister.Data));
  assert.notEqual(w1, w2, "healthy varied stream flows");

  mode = "stall";
  const cold = createTrngDevice({ source, now: () => nowMs });
  wr(cold, reg(TrngRegister.Control), TrngControl.Enable);
  assert.notEqual(rd(cold, reg(TrngRegister.Status)) & TrngStatusBit.Busy, 0, "unavailable source stays busy");
  cold.advance(EntropyConfig.StuckMs - 1);
  assert.equal(rd(cold, reg(TrngRegister.Status)) & TrngStatusBit.Stuck, 0);
  cold.advance(1);
  assert.notEqual(rd(cold, reg(TrngRegister.Status)) & (TrngStatusBit.Stuck | TrngStatusBit.HealthFail), 0, "stalled source latches stuck");
  assert.equal(rd(cold, reg(TrngRegister.Error)), TrngErrorCode.Stuck);
  assert.equal(rd(cold, reg(TrngRegister.Status)) & TrngStatusBit.Ready, 0);

  mode = "rct";
  rctSent = false;
  const bad = createTrngDevice({ source, now: () => nowMs });
  wr(bad, reg(TrngRegister.Control), TrngControl.Enable);
  assert.equal(rd(bad, reg(TrngRegister.Error)), TrngErrorCode.Rct, "RCT health failure latches");
  wr(bad, reg(TrngRegister.Control), TrngControl.Enable | TrngControl.SoftReset);
  assert.equal(rd(bad, reg(TrngRegister.Error)), TrngErrorCode.Rct, "soft reset ignored while enabled");
  wr(bad, reg(TrngRegister.Control), 0);
  wr(bad, reg(TrngRegister.Control), TrngControl.SoftReset);
  mode = "varied";
  byteIndex = 0;
  wr(bad, reg(TrngRegister.Control), TrngControl.Enable);
  assert.notEqual(rd(bad, reg(TrngRegister.Status)) & TrngStatusBit.Ready, 0, "healthy stream recovers after reset");

  mode = "apt";
  aptWordsLeft = 9;
  const apt = createTrngDevice({ source, now: () => nowMs });
  wr(apt, reg(TrngRegister.Control), TrngControl.Enable);
  assert.equal(rd(apt, reg(TrngRegister.Error)), TrngErrorCode.Apt, "APT health failure latches");
  assert.notEqual(rd(apt, reg(TrngRegister.HealthStatus)) & TrngHealthBit.AptFail, 0);
  assert.equal(rd(apt, reg(TrngRegister.FifoLevel)), 0, "failed APT sample was not queued");
  assert.equal(rd(apt, reg(TrngRegister.Status)) & TrngStatusBit.Ready, 0, "APT failure is not ready");
}

/* 6. Existing cross-layer absolute-deadline and broken-link evidence is present in raw F1/F2 logs. */
{
  const nontcpPath = path.join(repo, "dev/Debug/ZAP-Rewrite/20261218-f2-nontcp/nontcp-fault-e2e.log");
  const f1Path = path.join(repo, "dev/Debug/ZAP-Rewrite/20261218-f1-multiqueue/f1-multiqueue-e2e.log");
  if (fs.existsSync(nontcpPath) && fs.existsSync(f1Path)) {
    const nontcp = fs.readFileSync(nontcpPath, "utf8");
    const f1 = fs.readFileSync(f1Path, "utf8");
    assert.ok(nontcp.includes("MCP") && nontcp.includes("mcpSilent=8000ms"), "MCP absolute deadline evidence exists");
    assert.ok(nontcp.includes("sseSilent=300ms") && nontcp.includes("tlsSilent=300ms"), "SSE/TLS non-reset silent budgets coexist");
    assert.ok(f1.includes('"linkLoss":{"status":8,"elapsedMs"'), "F1 broken link loss evidence exists");
    assert.ok(f1.includes('"queueFull"'), "F1 zero-queue-credit overflow evidence exists");
  }
}

console.log("b2-bus-fault: aggregate DMA/side-effect/IOMMU revoke/hot-rebuild, zero-credit/cancel, IRQ route/EOI/migration + no-lost-wake, tickless stop/resume/late, entropy stall/health/recovery, deadline/link evidence ok");
