/**
 * A0 timing regression: unified monotonic epoch calibration across page and
 * Worker threads, new timing point names/counters, prompt presentation, and
 * source wiring for the full host-key -> prompt-presented chain.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Perf } from "./Host/PerfProbePage";
      import { ZerOS as Entry } from "./Structure/PerfProbeEntry";
      import { ZerOS as Config } from "./Config/PerfProbeConfig";
      export const perf = Perf.Hardware.Diagnostics;
      export const entry = Entry.Hardware.Diagnostics;
      export const config = Config.Hardware.Diagnostics.PerfProbeConfig;`,
    resolveDir: path.resolve(repo, "ZEROS-PRO/Hardware/Diagnostics"),
    sourcefile: "a0-timing-test-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const moduleUrl = "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64");
const { perf, entry, config } = await import(moduleUrl);

/* 1. New timing point/counter names and 64-byte records remain intact. */
{
  perf.openPerfProbePage(config.ModeEvent, { capacity: 512 });
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.FirstOutput], "first-output");
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.OperationComplete], "operation-complete");
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.Flush], "flush");
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.Reap], "reap");
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.PromptPresent], "prompt-present");
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.FastPath], "fast-path");
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.Fallback], "fallback");
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.ActiveWait], "active-wait");
  assert.equal(entry.PerfProbeName[entry.PerfProbeKind.PassiveBlock], "passive-block");
  perf.perfMark(entry.PerfProbeKind.FirstOutput, 1, 2, 3, 4, 5);
  perf.perfMark(entry.PerfProbeKind.OperationComplete, 1, 2, 3, 4, 5);
  perf.perfMark(entry.PerfProbeKind.Flush, 1, 2, 3, 4, 5);
  perf.perfMark(entry.PerfProbeKind.Reap, 1, 2, 3, 4, 5);
  perf.perfCounter(entry.PerfProbeKind.FastPath, 11);
  perf.perfCounter(entry.PerfProbeKind.Fallback, 7);
  perf.perfCounter(entry.PerfProbeKind.ActiveWait, 5);
  perf.perfCounter(entry.PerfProbeKind.PassiveBlock, 3);
  perf.perfProbeNotePrompt(42, 0);
  perf.notePerfPromptPresented();
  const snapshot = perf.perfProbeSnapshot(16);
  assert.deepEqual(snapshot.Entries.map((item) => item.KindName), [
    "first-output", "operation-complete", "flush", "reap", "prompt-present",
  ]);
  assert.equal(snapshot.Entries.at(-1).Id, 42);
  assert.ok(snapshot.Entries.at(-1).A >= 0);
  assert.equal(snapshot.Counters[String(entry.PerfProbeKind.FastPath)], 11);
  assert.equal(snapshot.Counters[String(entry.PerfProbeKind.Fallback)], 7);
  assert.equal(snapshot.Counters[String(entry.PerfProbeKind.ActiveWait)], 5);
  assert.equal(snapshot.Counters[String(entry.PerfProbeKind.PassiveBlock)], 3);
  assert.equal(snapshot.ClockCalibration.Samples, 0);
  assert.ok(snapshot.ClockCalibration.OwnerEpochMs > 0);
  assert.ok(snapshot.ClockCalibration.OwnerTimeOriginMs > 0);
  perf.closePerfProbePage();
}

/* 2. A real Worker attaches, calibrates through the shared header, and marks on the unified epoch. */
{
  perf.openPerfProbePage(config.ModeEvent, { capacity: 1024 });
  perf.perfMark(entry.PerfProbeKind.CommandStart, 1, 0, 0, 0, 0);
  const buffer = perf.perfProbeBuffer();
  assert.ok(buffer instanceof SharedArrayBuffer);
  const workerSource = `
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const mod = await import(workerData.moduleUrl);
      const api = mod.perf;
      api.attachPerfProbePage(workerData.buffer);
      parentPort.postMessage({ kind: "attached", state: api.perfProbeClockState() });
      const started = Date.now();
      const timer = setInterval(() => {
        const state = api.perfProbeClockState();
        if (state.Calibrated || Date.now() - started > 4000) {
          clearInterval(timer);
          const before = api.perfNowMicros();
          api.perfMark(11, 77, 1, 2, 3, 5);
          const after = api.perfNowMicros();
          parentPort.postMessage({ kind: "done", state: api.perfProbeClockState(), before, after, snapshot: api.perfProbeSnapshot(0).ClockCalibration });
        }
      }, 2);
    })().catch((error) => parentPort.postMessage({ kind: "error", message: String(error && error.stack || error) }));
  `;
  const worker = new Worker(workerSource, {
    eval: true,
    workerData: { moduleUrl, buffer },
  });
  const nextMessage = () => new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  const attached = await nextMessage();
  assert.equal(attached.kind, "attached");
  assert.equal(attached.state.Owner, false);
  const serviceTimer = setInterval(() => {
    perf.servicePerfProbeCalibration();
  }, 1);
  let done;
  try {
    done = await nextMessage();
  } finally {
    clearInterval(serviceTimer);
    await worker.terminate();
  }
  assert.equal(done.kind, "done", done.message);
  assert.equal(done.state.Calibrated, true);
  assert.ok(done.state.ErrorMicros >= 0);
  assert.ok(done.state.ErrorMicros < 60000, `calibration error bound ${String(done.state.ErrorMicros)} us`);
  assert.ok(done.snapshot.Samples >= 1);
  assert.ok(done.snapshot.MaxErrorMicros >= done.snapshot.LastErrorMicros);
  perf.perfMark(entry.PerfProbeKind.Prompt, 0, 0, 0, 0, 0);
  const afterOwner = perf.perfNowMicros();
  const snapshot = perf.perfProbeSnapshot(32);
  const workerMark = snapshot.Entries.find((item) => item.Id === 77 && item.Core === 5);
  assert.ok(workerMark !== undefined, "worker mark must be visible from the page thread");
  assert.equal(workerMark.KindName, "command-start");
  const ownerStart = snapshot.Entries.find((item) => item.Id === 1 && item.Core === 0);
  assert.ok(ownerStart !== undefined);
  const margin = done.state.ErrorMicros + 1000;
  assert.ok(ownerStart.At <= workerMark.At + margin, `owner start ${ownerStart.At} <= worker ${workerMark.At} + ${margin}`);
  assert.ok(workerMark.At <= afterOwner + margin, `worker ${workerMark.At} <= owner after ${afterOwner} + ${margin}`);
  assert.ok(done.before <= workerMark.At + done.state.ErrorMicros);
  assert.ok(done.after + done.state.ErrorMicros >= workerMark.At);
  assert.ok(snapshot.ClockCalibration.Samples >= 1);
  assert.ok(snapshot.ClockCalibration.MaxErrorMicros > 0);
  perf.closePerfProbePage();
}

/* 3. Wiring present in the runtime sources (real end-to-end probe exercises the events). */
{
  const board = read("ZerOS-PRO/Hardware/Motherboard/Host/BoardDispatch.ts");
  const cpuSeat = read("ZerOS-PRO/Hardware/Motherboard/Seat/CpuSeat.ts");
  const cpuDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch.ts");
  const coreDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");
  const cpuRuntime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
  const publisher = read("ZerOS-PRO/Hardware/Input/Host/InputWirePublisher.ts");
  const ring = read("ZerOS-PRO/Hardware/Input/Host/InputRingPage.ts");
  const accept = read("ZerOS-PRO/Hardware/Display/Host/AcceptGpuFrame.ts");
  const pageHost = read("ZerOS-PRO/Hardware/Display/Host/PageHost.ts");
  assert.ok(board.includes("PerfProbeKind.HostKey") && board.includes("attachPerfProbe(page)"));
  assert.ok(cpuSeat.includes("export function attachPerfProbe") && cpuSeat.includes("kind: \"perf-probe\""));
  assert.ok(cpuDispatch.includes("attachPerfProbePage") && coreDispatch.includes("attachPerfProbePage"));
  assert.ok(publisher.includes("PerfProbeKind.RingKey"));
  assert.ok(ring.includes("PerfProbeKind.GuestInput"));
  for (const marker of [
    "PerfProbeKind.CommandStart", "PerfProbeKind.Prompt", "PerfProbeKind.Spawn",
    "PerfProbeKind.FirstOutput", "PerfProbeKind.OperationComplete", "PerfProbeKind.Flush",
    "PerfProbeKind.Reap", "PerfProbeKind.FastPath", "PerfProbeKind.Fallback",
    "PerfProbeKind.ActiveWait", "PerfProbeKind.PassiveBlock", "perfProbeNotePrompt",
  ]) {
    assert.ok(cpuRuntime.includes(marker), `CpuRuntime wiring missing ${marker}`);
  }
  assert.ok(accept.includes("servicePerfProbeCalibration") && accept.includes("notePerfPromptPresented"));
  assert.ok(pageHost.includes("openPerfProbePage") && pageHost.includes("page.PerfProbe("));
}

console.log("a0-timing: unified epoch calibration, cross-worker records, timing points/counters and wiring ok");
