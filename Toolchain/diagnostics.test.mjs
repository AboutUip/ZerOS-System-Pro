/**
 * H2 diagnostics regression: scalable ZTrace/PerfProbe rings, audit no-overwrite,
 * full 64-bit addresses/request ids, fault/error-frame/crash-log text, source map.
 * No browser/DOM required.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Perf } from "./Host/PerfProbePage";
      import { ZerOS as Trace } from "./Host/TracePage";
      import { ZerOS as TraceOpRoot } from "./Enum/TraceOp";
      import { ZerOS as Config } from "./Config/PerfProbeConfig";
      import { ZerOS as TraceConfigRoot } from "./Config/TraceConfig";
      import { ZerOS as Entry } from "./Structure/TraceEntry";
      import { ZerOS as Fault } from "../Cpu/Structure/FaultRecord";
      import { ZerOS as Picture } from "../Motherboard/Host/ErrorPicture";
      import { ZerOS as DebugMap } from "../Debug/Host/DebugMap";
      import { ZerOS as DebugLog } from "../Debug/Host/DebugLog";
      import { ZerOS as Delivery } from "../Motherboard/Host/FaultDelivery";
      import { ZerOS as Report } from "./Host/TraceReport";
      import { ZerOS as MemLink } from "../Motherboard/Host/MemoryLink";
      import { ZerOS as NasRuntime } from "../Nas/Bootstrap/NasRuntime";
      export const memLink = MemLink.Hardware.Motherboard;
      export const nasRuntime = NasRuntime.Hardware.Nas;
      export const report = Report.Hardware.Diagnostics;
      export const perf = Perf.Hardware.Diagnostics;
      export const trace = Trace.Hardware.Diagnostics;
      export const events = TraceOpRoot.Hardware.Diagnostics;
      export const config = Config.Hardware.Diagnostics.PerfProbeConfig;
      export const traceConfig = TraceConfigRoot.Hardware.Diagnostics.TraceConfig;
      export const traceEntry = Entry.Hardware.Diagnostics;
      export const fault = Fault.Hardware.Cpu;
      export const picture = Picture.Hardware.Motherboard;
      export const debugMap = DebugMap.Hardware.Debug;
      export const debugLog = DebugLog.Hardware.Debug;
      export const delivery = Delivery.Hardware.Motherboard;`,
    resolveDir: path.resolve(here, "../ZerOS-PRO/Hardware/Diagnostics"),
    sourcefile: "diagnostics-test-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { perf, trace, config, traceConfig, traceEntry, fault, picture, debugMap, debugLog, delivery, report, memLink, nasRuntime } = module;

/* PerfProbe: fill past capacity and verify the snapshot returns the newest window. */
{
  perf.openPerfProbePage(config.ModeEvent);
  const total = config.Capacity + 5;
  for (let index = 0; index < total; index += 1) {
    perf.perfMark(7, index + 1, index);
  }
  const snapshot = perf.perfProbeSnapshot(4);
  assert.equal(snapshot.Enabled, true);
  assert.equal(snapshot.Mode, "event");
  assert.equal(snapshot.Records, config.Capacity);
  assert.equal(snapshot.Dropped, 5);
  assert.equal(snapshot.Overwritten, 5);
  assert.equal(snapshot.Rejected, 0);
  assert.equal(snapshot.Written, total);
  assert.equal(snapshot.Capacity, config.Capacity);
  assert.equal(snapshot.PageBytes, config.HeaderBytes + config.Capacity * config.RecordBytes);
  assert.equal(snapshot.Entries.length, 4);
  assert.deepEqual(snapshot.Entries.map((entry) => entry.Id), [total - 3, total - 2, total - 1, total]);
  assert.deepEqual(snapshot.Entries.map((entry) => entry.A), [total - 4, total - 3, total - 2, total - 1]);
  assert.deepEqual(snapshot.Entries.map((entry) => entry.Seq), [total - 3, total - 2, total - 1, total]);
  perf.perfCounter(3, 7);
  perf.perfCounter(3, -2);
  assert.equal(perf.perfProbeSnapshot(1).Counters["3"], 5);
  perf.clearPerfProbe();
  assert.equal(perf.perfProbeSnapshot(4).Records, 0);
  perf.closePerfProbePage();
}

/* PerfProbe v2: scalable capacity, 64-bit wide fields/request, explicit audit drops and cache counters. */
{
  const buffer = perf.openPerfProbePage(config.ModeEvent, { capacity: 512, audit: true });
  assert.equal(buffer.byteLength, config.HeaderBytes + 512 * config.RecordBytes);
  assert.equal(perf.perfProbeCapacity(), 512);
  const wideA = 0x123456789abn;
  const wideB = 0x7edcba987654321n;
  const wideC = -2n;
  const wideReq = 0x1122334455667788n;
  perf.perfMark(32, 1, wideA, wideB, wideC, 3, wideReq);
  for (let index = 0; index < 511; index += 1) {
    perf.perfMark(7, 2, index);
  }
  const full = perf.perfProbeSnapshot(512);
  assert.equal(full.Records, 512);
  assert.equal(full.Overwritten, 0);
  assert.equal(full.Rejected, 0);
  assert.equal(full.Audit, true);
  assert.equal(BigInt(full.Entries[0].A), wideA);
  assert.equal(BigInt(full.Entries[0].B), wideB);
  assert.equal(BigInt(full.Entries[0].C), wideC);
  assert.equal(BigInt(full.Entries[0].Request), wideReq);
  assert.equal(full.Entries[0].RequestHex, "0x1122334455667788");
  assert.equal(full.Entries[0].AHex, "0x123456789ab");
  assert.equal(full.Entries[0].Core, 3);
  assert.equal(full.Entries[0].Seq, 1);
  assert.equal(full.Written, 512);
  /* audit mode must keep the first record and count later samples as dropped. */
  perf.perfMark(7, 3, 99);
  perf.perfMark(7, 4, 100);
  const rejected = perf.perfProbeSnapshot(512);
  assert.equal(rejected.Records, 512);
  assert.equal(rejected.Written, 512);
  assert.equal(rejected.Overwritten, 0);
  assert.equal(rejected.Rejected, 2);
  assert.equal(rejected.Dropped, 2);
  assert.equal(BigInt(rejected.Entries[0].A), wideA, "audit mode keeps the oldest record intact");
  assert.equal(rejected.Entries[rejected.Entries.length - 1].A, 510);
  perf.perfCounterAlways(28, 1);
  perf.perfCounterAlways(29, 1);
  assert.equal(perf.perfProbeSnapshot(1).Counters["28"], 1);
  assert.equal(perf.perfProbeSnapshot(1).Counters["29"], 1);
  perf.closePerfProbePage();

  /* Memory-budget scaling is clamped and rounds to 256 slots. */
  assert.equal(perf.perfProbeCapacityForMemory(1024), config.MinCapacity);
  assert.ok(perf.perfProbeCapacityForMemory(4 * 1024 * 1024) >= config.MinCapacity);
  assert.ok(perf.perfProbeCapacityForMemory(1024 * 1024 * 1024) > config.Capacity);
  const scaled = perf.openPerfProbePage(config.ModeEvent, { memoryBytes: 128 * 1024 * 1024 });
  assert.equal(perf.perfProbeCapacity(), perf.perfProbeCapacityForMemory(128 * 1024 * 1024));
  assert.equal(scaled.byteLength, perf.perfProbeSnapshot(1).PageBytes);
  perf.closePerfProbePage();
}

/* TracePage: pending calls and full 64-bit A0/A1 and request id. */
{
  trace.openTracePage();
  trace.traceInstant(1, 0, -1, 11, 22);
  assert.equal(trace.traceStatus().Pending, 1);
  trace.traceSpanBegin(2, 1, 3, 0, 0x123456789abn, -2n, 0x123456789abcdef0n);
  const status = trace.traceStatus();
  assert.equal(status.Pending, 0);
  assert.deepEqual(Object.keys(status).sort(), ["Audit", "Capacity", "Dropped", "Overwritten", "PageBytes", "Pending", "Records", "Rejected", "Written"]);
  assert.equal(status.Records, 2);
  assert.ok(status.Capacity > 0);
  const entries = trace.readTrace();
  assert.equal(entries.length, 2);
  assert.ok(entries[0].At <= entries[1].At);
  assert.equal(entries[0].A0, 11);
  assert.equal(entries[1].A1, -2);
  const hi = BigInt(entries[1].A0High >>> 0);
  const lo = BigInt(entries[1].A0 & 0xffffffff);
  assert.equal((hi << 32n) | lo, 0x123456789abn, "full 64-bit A0 payload must survive trace page");
  assert.equal(entries[1].A1High, -1, "signed 64-bit -2 high word");
  assert.equal(traceEntry.traceEntryRequest(entries[1]), 0x123456789abcdef0n, "full 64-bit request id must survive");
  assert.equal(traceEntry.formatTraceRequest(entries[1]), "0x123456789abcdef0");
  trace.clearTrace();
  assert.equal(trace.traceStatus().Records, 0);
  trace.closeTracePage();
}

/* ZKABI2 operation numbers and request identity remain independent of shell status. */
{
  const { TraceOp, traceServiceName } = module.events;
  assert.equal(traceServiceName(4), "exit");
  assert.equal(traceServiceName(35), "resize");
  assert.equal(traceServiceName(36), "setmeta");
  trace.openTracePage({ capacity: 256 });
  trace.traceInstant(TraceOp.Svc, 4, 3, 4, 0);
  trace.traceInstant(TraceOp.Svc, 4, 3, 4n, 0);
  assert.equal(trace.traceStatus().Pending, 0, "exit receives no reply");
  const request = 0x123456789abcdef0n;
  const span = trace.traceSpanBegin(TraceOp.Svc, 4, 3, 0, 35, 0, request);
  assert.equal(trace.traceStatus().Pending, 1);
  assert.match(report.reportTrace(), /pending: 1/u);
  trace.traceSpanEnd(TraceOp.SvcReply, 4, 3, span, 0, 0, request);
  assert.equal(trace.traceStatus().Pending, 0);
  assert.deepEqual(trace.readTrace().slice(-2).map(traceEntry.traceEntryRequest), [request, request]);
  assert.match(report.reportTrace(), /resize/u);
  trace.traceInstant(TraceOp.SvcReply, 4, 3, 0, 0);
  assert.equal(trace.traceStatus().Pending, 0, "unpaired reply must not underflow");
  trace.traceInstant(TraceOp.Svc, 4, 3, 28, 0);
  assert.equal(trace.traceStatus().Pending, 1, "operation 28 is not ZKABI2 exit");
  trace.clearTrace();
  assert.equal(trace.traceStatus().Pending, 0);
  assert.equal(trace.traceStatus().Records, 0);
  trace.closeTracePage();
  trace.traceInstant(TraceOp.Svc, 4, 3, 35, 0);
  assert.equal(trace.traceStatus().Records, 0);
  assert.equal(trace.traceStatus().Pending, 0);
}

/* TracePage ring overflow must count overwritten/dropped records and keep the newest ring. */
{
  trace.openTracePage();
  for (let index = 0; index < traceConfig.Capacity + 5; index += 1) {
    trace.traceInstant(1, 0, -1, index, 0);
  }
  const status = trace.traceStatus();
  assert.equal(status.Records, traceConfig.Capacity);
  assert.equal(status.Dropped, 5);
  assert.equal(status.Overwritten, 5);
  assert.equal(status.Rejected, 0);
  assert.equal(status.Written, traceConfig.Capacity + 5);
  assert.equal(status.Capacity, traceConfig.Capacity);
  const entries = trace.readTrace();
  assert.equal(entries.length, traceConfig.Capacity);
  assert.ok(entries.some((entry) => entry.A0 === traceConfig.Capacity + 4));
  assert.equal(entries.some((entry) => entry.A0 === 0), false, "oldest five records must be overwritten");
  trace.closeTracePage();
}

/* TracePage v4 audit mode/scalable capacity: never overwrite old audit records silently. */
{
  const buffer = trace.openTracePage({ capacity: 512, audit: true });
  assert.equal(buffer.byteLength, traceConfig.HeaderBytes + 512 * traceConfig.RecordBytes);
  assert.equal(trace.traceCapacity(), 512);
  assert.equal(trace.traceAuditMode(), true);
  for (let index = 0; index < 514; index += 1) {
    trace.traceInstant(7, 1, 2, index, 0, BigInt(index) + 0x100000000n);
  }
  const status = trace.traceStatus();
  assert.equal(status.Audit, true);
  assert.equal(status.Capacity, 512);
  assert.equal(status.Records, 512);
  assert.equal(status.Written, 512);
  assert.equal(status.Overwritten, 0);
  assert.equal(status.Rejected, 2);
  assert.equal(status.Dropped, 2);
  const entries = trace.readTrace();
  assert.equal(entries.length, 512);
  assert.equal(entries[0].A0, 0, "first audit record must survive");
  assert.equal(entries[511].A0, 511);
  assert.equal(traceEntry.traceEntryRequest(entries[0]), 0x100000000n);
  assert.equal(traceEntry.traceEntryRequest(entries[511]), 0x1000001ffn);
  trace.closeTracePage();

  /* Ring mode with explicit capacity and memory-budget scaling. */
  trace.openTracePage({ capacity: 512 });
  assert.equal(trace.traceAuditMode(), false);
  for (let index = 0; index < 514; index += 1) {
    trace.traceInstant(1, 0, -1, index, 0);
  }
  const ring = trace.traceStatus();
  assert.equal(ring.Overwritten, 2);
  assert.equal(ring.Rejected, 0);
  assert.equal(ring.Dropped, 2);
  const kept = trace.readTrace();
  assert.equal(kept[0].A0, 2);
  assert.equal(kept[511].A0, 513);
  trace.closeTracePage();

  assert.ok(trace.traceCapacityForMemory(1024 * 1024 * 1024) > traceConfig.Capacity);
  const scaled = trace.openTracePage({ memoryBytes: 128 * 1024 * 1024 });
  assert.equal(trace.traceCapacity(), trace.traceCapacityForMemory(128 * 1024 * 1024));
  assert.equal(trace.tracePageBytes(), scaled.byteLength);
  trace.closeTracePage();
}

/* FaultRecord/error frame/crash log: full addresses, request ids, explicit stack truncation/counters. */
{
  const frames = Array.from({ length: 40 }, (_, index) => `at frame ${String(index)}`);
  const record = fault.faultFromText(
    "privileged instruction",
    3,
    12345678901,
    "hertz",
    frames.join("\n"),
    987654321,
    ["pc=0x123456789a", "sp=0x1234567800"],
    0x123456789abcdef0n,
    0x89abcdef01234567n,
  );
  assert.equal(record.Code, 22);
  assert.equal(record.Source, 1);
  assert.equal(record.Request, "1311768467463790320");
  assert.equal(record.Address, "0x89abcdef01234567");
  assert.equal(record.HostStack.length, 32);
  assert.equal(record.OmittedHostFrames, 8);
  assert.equal(record.Truncated, true);
  const severe = fault.formatSevere(record);
  assert.ok(severe.includes("req=1311768467463790320"));
  assert.ok(severe.includes("addr=0x89abcdef01234567"));
  assert.ok(severe.includes("truncated=yes"));
  const crash = delivery.formatCrashLog(record);
  assert.ok(crash.includes("[crash] address=0x89abcdef01234567"));
  assert.ok(crash.includes("[crash] request=1311768467463790320"));
  assert.ok(crash.includes("[crash] stackCount=32"));
  assert.ok(crash.includes("[crash] stackOmitted=8"));
  assert.ok(crash.includes("[crash] guestStackCount=2"));
  assert.ok(crash.includes("[crash] truncated=yes"));
  assert.ok(crash.endsWith("[crash] end\n"));
  const pictureLines = picture.errorPicture(record, 1280, 800);
  assert.ok(pictureLines.includes("gpu.present"));
  assert.ok(pictureLines.some((line) => line.includes("gpu.glyph")), "error frame must paint fields");
  const wire = fault.faultFromWire({
    message: "jump target is outside this program",
    code: 1,
    source: 1,
    core: 3,
    index: 7,
    op: "jmp",
    site: "trapuser.obr:12 main",
    address: "0x123456789a",
    request: "0x1122334455667788",
    stack: ["at a", "at b"],
    guestStack: ["pc=0x123456789a"],
    omittedHostFrames: 3,
    truncated: true,
    window: true,
  });
  assert.equal(wire.Address, "0x123456789a");
  assert.equal(wire.Request, "1234605616436508552");
  assert.equal(wire.OmittedHostFrames, 3);
  assert.equal(wire.Truncated, true);
  assert.equal(fault.normalizeFaultRequest("42"), "42");
  assert.equal(fault.normalizeFaultAddress(255), "0xff");
}

/* Source map keeps full site text and lookup detail. */
{
  const runs = debugMap.parseDebugText([
    "obr-debug 1",
    "0\ttrapuser.obr\t12\tmain",
    "1\ttrapuser.obr\t12\tmain",
  ].join("\n"));
  const details = debugMap.lookupSiteRun(runs, 1);
  assert.equal(details?.File, "trapuser.obr");
  assert.equal(details?.Line, 12);
  assert.equal(debugMap.lookupSite(runs, 1), "trapuser.obr:12 main");
  const longName = "very_long_function_name_".repeat(4);
  const longRuns = debugMap.parseDebugText(`obr-debug 1\n0\tlong.obr\t1\t${longName}\n`);
  assert.ok(debugMap.lookupSite(longRuns, 0).length > 80, "source site must not be clipped at old 80 chars");
}

/* DebugLog overwrite is counted and capacity is configurable. */
{
  debugLog.clearFaultLog();
  debugLog.setFaultLogCapacity(2);
  const one = fault.faultFromText("divisor is 0", 3, 1, "div", "");
  debugLog.rememberFault(one);
  debugLog.rememberFault({ ...one, Index: 2 });
  debugLog.rememberFault({ ...one, Index: 3 });
  const logStatus = debugLog.faultLogStatus();
  assert.equal(logStatus.Records, 2);
  assert.equal(logStatus.Capacity, 2);
  assert.equal(logStatus.Written, 3);
  assert.equal(logStatus.Overwritten, 1);
  assert.equal(debugLog.readFaults()[0].Index, 2);
  assert.equal(debugLog.lastFault()?.Index, 3);
  debugLog.setFaultLogCapacity(32);
  debugLog.clearFaultLog();
}

/* Timeout limits scale with transfer size; debug NAS default limit is resource-scaled. */
{
  assert.equal(memLink.memorySpanTimeoutMs(0), 30000);
  assert.equal(memLink.memorySpanTimeoutMs(64 * 1024 * 1024), 38000);
  assert.equal(nasRuntime.nasTimeoutForBytes(0, 3000), 3000);
  assert.equal(nasRuntime.nasTimeoutForBytes(8 * 1024 * 1024, 3000), 5000);
  assert.equal(nasRuntime.defaultNasTextLimit(), 64 * 1024 * 1024);
  assert.deepEqual(nasRuntime.nasDiagnostics().Timeouts, 0);
}

/* TraceReport includes capacity/overwrite counters, full request/address fields and source-mapped faults. */
{
  trace.openTracePage({ capacity: 256 });
  trace.traceInstant(1, 4, 3, 0x100000007n, 2, 0xabc);
  debugLog.clearFaultLog();
  const withRequest = fault.faultFromWire({
    message: "privileged instruction",
    code: 22,
    source: 1,
    core: 3,
    index: 765,
    op: "hertz",
    site: "trapuser.obr:12 main",
    address: "0x123456789a",
    request: "0xabc",
    stack: ["at a"],
    guestStack: ["pc=765", "op=hertz"],
    window: true,
  });
  debugLog.rememberFault(withRequest);
  const text = report.reportTrace();
  assert.ok(text.includes("capacity=256"));
  assert.ok(text.includes("written=1"));
  assert.ok(text.includes("overwritten=0"));
  assert.ok(text.includes("rejected=0"));
  assert.ok(text.includes("audit=off"));
  assert.ok(text.includes("req=2748"));
  assert.ok(text.includes("addr=0x123456789a"));
  assert.ok(text.includes("site=trapuser.obr:12 main"));
  assert.ok(text.includes("guestFrames=2"));
  trace.closeTracePage();
  debugLog.clearFaultLog();
}

console.log("diagnostics test ok: PerfProbe/ZTrace scalable rings, audit/no-overwrite, 64-bit addresses/requests, fault/crash/source-map");
