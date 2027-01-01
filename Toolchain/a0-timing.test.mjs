/**
 * A0 timing regression: unified monotonic epoch calibration across page and
 * Worker threads, new timing point names/counters, prompt presentation, and
 * source wiring for the full host-key -> prompt-presented chain.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { terminalPrompt, terminalOutput, terminalObserverExpression, projectCanvasCrop } from "./i1-terminal-observe.mjs";
import { probePorts, redirectGuestEndpoints } from "./i1-vite.mjs";
import { configureTerminal, requireTerminalGuest } from "./i1-guest-root.mjs";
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
    resolveDir: path.resolve(repo, "ZerOS-PRO/Hardware/Diagnostics"),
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
  perf.perfMark(entry.PerfProbeKind.HostKey, 1, 0, 0, 0, 0);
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
          api.perfMark(mod.entry.PerfProbeKind.FramePresent, 77, 1, 2, 3, 5);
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
  perf.perfMark(entry.PerfProbeKind.FramePresent, 0, 0, 0, 0, 0);
  const afterOwner = perf.perfNowMicros();
  const snapshot = perf.perfProbeSnapshot(32);
  const workerMark = snapshot.Entries.find((item) => item.Id === 77 && item.Core === 5);
  assert.ok(workerMark !== undefined, "worker mark must be visible from the page thread");
  assert.equal(workerMark.KindName, "frame-present");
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

/* A boot/terminal-up signal does not attest a ready shell. Completion needs
 * the current prompt nonce and the status actually printed by that shell. */
assert.equal(terminalPrompt(["term-up", "login:"]), null);
assert.equal(terminalPrompt(["root@zeros:/# "]).line, "root@zeros:/#");
assert.equal(terminalPrompt(["\u250c\u2500\u2500(guest@zeros)\u2500[~]", "\u2514\u2500$ "]).line, "\u2514\u2500$");
assert.equal(terminalPrompt(["I1_abc123abc123:0> ", "still running"], "abc123abc123"), null);
assert.equal(terminalPrompt(["I1_abc123abc123:0> "], "def456def456"), null);
assert.equal(terminalPrompt(["PS1='I1_abc123abc123:0> '; false"], "abc123abc123"), null);
assert.deepEqual(terminalPrompt(["I1_abc123abc123:7> "], "abc123abc123"), { line: "I1_abc123abc123:7>", status: 7 });
assert.deepEqual(terminalOutput(["old", "# pwd", ""], ["# pwd", "/", "I1_abc123abc123:0> ", ""]), { text: "/", truncated: false });
assert.equal(terminalOutput(["old"], ["tail", "I1_abc123abc123:0> "]).truncated, true);
assert.doesNotThrow(() => new vm.Script(terminalObserverExpression()));

const ports = probePorts({ nic: true }, {});
assert.notEqual(ports.nas, 8765);
assert.throws(() => probePorts({}, { ZEROS_I1_NAS_PORT: "8765" }), /non-product/);
assert.throws(() => probePorts({}, { ZEROS_I1_NAS_PORT: String(ports.preview) }), /distinct/);
const nasSource = read("ZerOS-PRO/Hardware/Nas/Config/NasConfig.ts");
const isolatedNas = redirectGuestEndpoints(nasSource, "/Nas/Config/NasConfig.ts", ports);
assert.ok(isolatedNas.includes(`ws://127.0.0.1:${ports.nas}/fs`));
assert.ok(!isolatedNas.includes("ws://127.0.0.1:8765/"));
assert.deepEqual(projectCanvasCrop({ x: 10, y: 20, sx: 1, sy: 1, width: 1280, height: 900 },
  { x: 6, y: 4, w: 12, h: 30 }), { x: 16, y: 24, width: 12, height: 30 });
assert.throws(() => projectCanvasCrop({ x: 0, y: 0, sx: 1, sy: 1, width: 30, height: 30 },
  { x: 26, y: 0, w: 12, h: 30 }), /viewport/);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-terminal-init-"));
try {
  for (const dir of ["etc", "bin", "os"]) fs.mkdirSync(path.join(root, dir));
  for (const file of ["bin/term", "os/sh"]) fs.writeFileSync(path.join(root, file), "ZBIN");
  const configFile = path.join(root, "etc/init.conf");
  const original = "[console-login]\r\nexec=/bin/term\r\narg=/bin/login\r\nconsole=1\r\n[worker]\r\nexec=/bin/worker\r\nconsole=0\r\n";
  fs.writeFileSync(configFile, original);
  assert.throws(() => requireTerminalGuest(root), /configure-terminal/);
  configureTerminal(root, false);
  requireTerminalGuest(root);
  const configured = fs.readFileSync(configFile, "utf8");
  assert.match(configured, /console=3/);
  assert.match(configured, /exec=\/bin\/worker/);
  assert.doesNotMatch(configured, /login/);
  configureTerminal(root, true);
  assert.equal(fs.readFileSync(configFile, "utf8"), original);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("a0-timing: calibrated page/worker clock, current shell completion, output truncation and isolated endpoints");
