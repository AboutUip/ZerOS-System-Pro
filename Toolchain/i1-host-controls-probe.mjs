/**
 * I1 same-host controls probe (ToDo-Plan line 95 / I1 94).
 *
 * Runs identical host-side controls in alternating old/new session slots on
 * the fixed host/browser environment (fixed preview port 5181, single NAS port
 * 8765, clean temporary Chrome profile each session, headed Chrome foreground):
 *
 *   - TypedArray.set / copyWithin / fill (64 MiB, same direction/length)
 *   - binary file stream copy (1 MiB deterministic incompressible fixture)
 *   - host batched WebGPU compute (1 MiB x 16 dispatches under one submission)
 *   - device empty command-buffer roundtrip (submit + onSubmittedWorkDone)
 *
 * Host controls are not old-system guest workloads; the alternating old/new
 * slots measure repeatability/environment control and every raw sample keeps
 * its own phase breakdown. Effective payload bytes are counted once for copies
 * and throughput is always computed from wall clock, never from summed phases.
 * Product old/new speedups are only valid for workloads the old system can run.
 *
 * Usage:
 *   node Toolchain/i1-host-controls-probe.mjs --out=<dir> [options]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  computeThroughput,
  effectiveTransferBytes,
  environmentFingerprint,
  summarizeSamples,
} from "./i1-bench-lib.mjs";
import { I1_RUNNER_SAMPLES_SCHEMA, buildSamplePlan } from "./i1-bench-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const runnerScript = path.join(here, "i1-bench-runner.mjs");

export const I1_HOST_CONTROLS_SCHEMA = "zeros.zap-rewrite.i1-host-controls-probe/1";
export const I1_HOST_FIXED_PORTS = Object.freeze({ preview: 5181, nas: 8765, forbiddenPreview: 5173 });
export const I1_HOST_CONTROLS = Object.freeze({
  "typedarray-set": Object.freeze({
    id: "typedarray-set",
    control: "TypedArray.set",
    title: "TypedArray.set 64 MiB copy",
    typedBytes: 64 * 1024 * 1024,
    throughput: Object.freeze({ operation: "copy", payloadBytes: 64 * 1024 * 1024, operations: 1, internalLegs: ["read", "write"] }),
    load: Object.freeze({ bytes: 64 * 1024 * 1024, direction: "forward", elementType: "Uint8Array", copyCountedOnce: true }),
  }),
  "typedarray-copywithin": Object.freeze({
    id: "typedarray-copywithin",
    control: "TypedArray.copyWithin",
    title: "TypedArray.copyWithin 64 MiB copy",
    typedBytes: 64 * 1024 * 1024,
    throughput: Object.freeze({ operation: "copy", payloadBytes: 64 * 1024 * 1024, operations: 1, internalLegs: ["read", "write"] }),
    load: Object.freeze({ bytes: 64 * 1024 * 1024, direction: "forward target>source", elementType: "Uint8Array", copyCountedOnce: true }),
  }),
  "typedarray-fill": Object.freeze({
    id: "typedarray-fill",
    control: "TypedArray.fill",
    title: "TypedArray.fill 64 MiB fill",
    typedBytes: 64 * 1024 * 1024,
    throughput: Object.freeze({ operation: "fill", payloadBytes: 64 * 1024 * 1024, operations: 1, internalLegs: ["write"] }),
    load: Object.freeze({ bytes: 64 * 1024 * 1024, elementType: "Uint8Array", fillByte: 0x5a }),
  }),
  "binary-file-stream": Object.freeze({
    id: "binary-file-stream",
    control: "binary-file-stream",
    title: "host binary file stream copy 1 MiB",
    fileBytes: 1 * 1024 * 1024,
    chunkBytes: 64 * 1024,
    throughput: Object.freeze({ operation: "copy", payloadBytes: 1 * 1024 * 1024, operations: 1, internalLegs: ["read", "write"] }),
    load: Object.freeze({ bytes: 1 * 1024 * 1024, chunkBytes: 64 * 1024, fixture: "deterministic incompressible bytes", copyCountedOnce: true }),
  }),
  "host-batched-gpu": Object.freeze({
    id: "host-batched-gpu",
    control: "host-batched-gpu",
    title: "host batched WebGPU compute (1 MiB x 16 dispatches)",
    gpuElements: 262144,
    gpuBytes: 1024 * 1024,
    gpuBatch: 16,
    throughput: Object.freeze({ operation: "compute", payloadBytes: 1024 * 1024, operations: 16, internalLegs: ["compute"] }),
    load: Object.freeze({ payloadBytesPerOperation: 1024 * 1024, operationsPerBatch: 16, workgroupSize: 256, effectiveBytes: 16 * 1024 * 1024 }),
  }),
  "device-empty-roundtrip": Object.freeze({
    id: "device-empty-roundtrip",
    control: "device-empty-roundtrip",
    title: "WebGPU device empty command-buffer roundtrip",
    throughput: null,
    load: Object.freeze({ operation: "empty-submit", payloadBytes: 0, hostQueueSubmissionWait: true }),
  }),
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

function cleanText(value) {
  return String(value ?? "").replace(/\u0000/g, "");
}

function findChromeExecutable() {
  const explicit = process.env.ZEROS_I1_CHROME;
  if (typeof explicit === "string" && explicit.length > 0 && fs.existsSync(explicit)) return path.resolve(explicit);
  const bases = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
    .filter((value) => typeof value === "string" && value.length > 0);
  const relatives = [
    ["Google", "Chrome", "Application", "chrome.exe"],
    ["Microsoft", "Edge", "Application", "msedge.exe"],
    ["Chromium", "Application", "chrome.exe"],
  ];
  for (const base of bases) {
    for (const relative of relatives) {
      const candidate = path.join(base, ...relative);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function parseArgs(argv) {
  const valueFlags = new Set(["--out", "--root", "--chrome", "--old-root", "--rounds", "--first", "--limit-runs", "--generated-at"]);
  const options = {
    out: null,
    root: repo,
    oldRoot: process.env.ZEROS_I1_OLD_ROOT ?? null,
    chrome: findChromeExecutable(),
    rounds: 5,
    first: "old",
    limitRuns: null,
    generatedAt: undefined,
    help: false,
    planOnly: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "--help" || raw === "-h") { options.help = true; continue; }
    if (raw === "--plan-only") { options.planOnly = true; continue; }
    const equal = raw.indexOf("=");
    const flag = equal >= 0 ? raw.slice(0, equal) : raw;
    if (!valueFlags.has(flag)) throw new Error(`unknown option ${JSON.stringify(raw)}`);
    const value = equal >= 0 ? raw.slice(equal + 1) : argv[++index];
    if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
    if (flag === "--out") options.out = path.resolve(value);
    else if (flag === "--root") options.root = path.resolve(value);
    else if (flag === "--old-root") options.oldRoot = path.resolve(value);
    else if (flag === "--chrome") options.chrome = path.resolve(value);
    else if (flag === "--rounds") options.rounds = Number(value);
    else if (flag === "--first") options.first = value;
    else if (flag === "--limit-runs") options.limitRuns = Number(value);
    else if (flag === "--generated-at") options.generatedAt = value;
  }
  if (options.help) return options;
  if (options.out === null) throw new Error("--out=<dir> is required");
  if (options.first !== "old" && options.first !== "new") throw new Error("--first must be old or new");
  if (!Number.isSafeInteger(options.rounds) || options.rounds < 1) throw new Error("--rounds must be a positive integer");
  if (options.limitRuns !== null && (!Number.isSafeInteger(options.limitRuns) || options.limitRuns < 1)) throw new Error("--limit-runs must be a positive integer");
  if (options.chrome === null || !fs.existsSync(options.chrome)) throw new Error("chrome executable not found; pass --chrome=<path> or set ZEROS_I1_CHROME");
  return options;
}

export function usage() {
  return [
    "I1 same-host controls probe",
    "Usage: node Toolchain/i1-host-controls-probe.mjs --out=<dir> [options]",
    "",
    "Options:",
    "  --out=<dir>          Evidence directory (required)",
    "  --root=<dir>         Product worktree root (default current worktree)",
    "  --old-root=<dir>     Optional sealed old root for provenance (host controls run identical code in old/new slots)",
    "  --chrome=<path>      Chrome/Edge executable",
    "  --rounds=<n>         Hot rounds per variant (default 5, min 5)",
    "  --first=<old|new>    Alternation first slot (default old)",
    "  --limit-runs=<n>     Debug only: stop after N planned runs (incomplete evidence)",
    "  --plan-only          Write plan.json only",
    "",
    "Fixed ports 5181 (host probe page) and 8765 (single NAS instance); 5173 is forbidden.",
  ].join("\n");
}

function detectHostInfo(chromePath) {
  const powershellText = (script) => {
    const result = spawnSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", timeout: 20000, windowsHide: true });
    return cleanText(result.stdout ?? "").trim();
  };
  let chromeVersion = null;
  try {
    const out = powershellText(`(Get-Item -LiteralPath ${JSON.stringify(chromePath)}).VersionInfo.ProductVersion`);
    if (out.length > 0) chromeVersion = out.split(/\r?\n/)[0].trim();
  } catch { /* ignore */ }
  let gpu = [];
  let cpuModel = null;
  let logicalCpus = os.cpus().length;
  let powerSchemeGuid = null;
  try {
    const raw = powershellText("Get-CimInstance Win32_VideoController | Select-Object Name,CurrentHorizontalResolution,CurrentVerticalResolution,CurrentRefreshRate,DriverVersion | ConvertTo-Json -Depth 3 -Compress");
    if (raw.length > 0) gpu = JSON.parse(raw);
    if (!Array.isArray(gpu)) gpu = gpu ? [gpu] : [];
  } catch { gpu = []; }
  try {
    const raw = powershellText("Get-CimInstance Win32_Processor | Select-Object -First 1 Name,NumberOfLogicalProcessors | ConvertTo-Json -Compress");
    if (raw.length > 0) {
      const info = JSON.parse(raw);
      if (typeof info.Name === "string") cpuModel = info.Name.trim();
      if (Number.isFinite(info.NumberOfLogicalProcessors)) logicalCpus = info.NumberOfLogicalProcessors;
    }
  } catch { /* ignore */ }
  try {
    const raw = powershellText("powercfg /getactivescheme");
    const match = raw.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
    if (match) powerSchemeGuid = match[0];
  } catch { /* ignore */ }
  return {
    host: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    nodeVersion: process.version,
    cpuModel,
    logicalCpus,
    totalMemBytes: os.totalmem(),
    gpu: gpu.map((item) => ({
      name: String(item?.Name ?? ""),
      currentWidth: item?.CurrentHorizontalResolution ?? null,
      currentHeight: item?.CurrentVerticalResolution ?? null,
      currentRefreshRate: item?.CurrentRefreshRate ?? null,
      driverVersion: String(item?.DriverVersion ?? ""),
    })),
    powerSchemeGuid,
    chromePath,
    chromeVersion,
  };
}

function gitValue(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 15000, windowsHide: true });
  return result.status === 0 ? cleanText(result.stdout).trim() : null;
}

async function isPortOpen(port) {
  return await new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(600);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("timeout", () => { socket.destroy(); resolve(false); });
    socket.once("error", () => resolve(false));
    socket.connect(port, "127.0.0.1");
  });
}

async function waitHttp(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(1200) }); if (r.status > 0) return r.status; } catch { /* wait */ }
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}

function startLoggedProcess(name, command, args, cwd, logs, processes) {
  const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: process.env });
  logs[name] = "";
  child.stdout?.on("data", (chunk) => { logs[name] += cleanText(chunk.toString()); });
  child.stderr?.on("data", (chunk) => { logs[name] += cleanText(chunk.toString()); });
  processes.push({ name, child });
  return child;
}

function killTree(pid) {
  if (!pid) return;
  try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 10000, windowsHide: true }); } catch { /* ignore */ }
}

function listRelativeFiles(dir, prefix = "") {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const stat = fs.statSync(full);
    if (stat.isDirectory()) out.push(...listRelativeFiles(full, rel));
    else if (stat.isFile()) out.push(rel);
  }
  return out;
}

export function writeSha256Sums(dir) {
  const lines = [];
  for (const rel of listRelativeFiles(dir)) {
    if (rel === "SHA256SUMS") continue;
    const full = path.join(dir, ...rel.split("/"));
    const data = fs.readFileSync(full);
    if (data.includes(0)) throw new Error(`evidence file contains NUL: ${rel}`);
    lines.push(`${sha256File(full)}  ${rel}`);
  }
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");
  return lines.length;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function buildHostControlHtml() {
  const cfg = {
    typedBytes: I1_HOST_CONTROLS["typedarray-set"].typedBytes,
    fileBytes: I1_HOST_CONTROLS["binary-file-stream"].fileBytes,
    gpuElements: I1_HOST_CONTROLS["host-batched-gpu"].gpuElements,
    gpuBytes: I1_HOST_CONTROLS["host-batched-gpu"].gpuBytes,
    gpuBatch: I1_HOST_CONTROLS["host-batched-gpu"].gpuBatch,
  };
  const script = String.raw`
(() => {
  const CFG = window.__HOST_CONTROL_CFG;
  function now() { return performance.now(); }
  function makeGpuInfo(adapter, device) {
    const limits = {};
    const names = ["maxTextureDimension2D", "maxBufferSize", "maxStorageBufferBindingSize", "maxComputeWorkgroupsPerDimension", "maxComputeInvocationsPerWorkgroup"];
    for (const name of names) {
      try { limits[name] = adapter.limits[name]; } catch (e) {}
    }
    let info = {};
    try {
      const ai = adapter.info || {};
      info = { vendor: ai.vendor || "", architecture: ai.architecture || "", device: ai.device || "", description: ai.description || "", isFallbackAdapter: adapter.isFallbackAdapter === true };
    } catch (e) {}
    return { info, limits, features: Array.from(adapter.features || []), deviceLost: false };
  }
  const H = {
    ready: false,
    typedSetSrc: null,
    typedSetDst: null,
    typedCopy: null,
    typedFill: null,
    empty: new Uint8Array(0),
    gpu: null,
    async init() {
      if (this.ready) return this.info;
      const bytes = CFG.typedBytes;
      this.typedSetSrc = new Uint8Array(bytes);
      this.typedSetDst = new Uint8Array(bytes);
      this.typedCopy = new Uint8Array(bytes * 2);
      this.typedFill = new Uint8Array(bytes);
      for (let i = 0; i < bytes; i += 1) {
        const v = (i * 31 + 7) & 255;
        this.typedSetSrc[i] = v;
        this.typedCopy[i] = v;
      }
      if (!navigator.gpu) throw new Error("navigator.gpu is unavailable");
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) throw new Error("no WebGPU adapter");
      const adapterFeatures = Array.from(adapter.features || []);
      const hasTimestamp = adapterFeatures.includes("timestamp-query");
      let device = null;
      let timestampRequested = false;
      if (hasTimestamp) {
        try {
          device = await adapter.requestDevice({ requiredFeatures: ["timestamp-query"] });
          timestampRequested = true;
        } catch (e) {
          device = await adapter.requestDevice();
        }
      } else {
        device = await adapter.requestDevice();
      }
      const module = device.createShaderModule({ code: [
        "@group(0) @binding(0) var<storage, read> src: array<u32>;",
        "@group(0) @binding(1) var<storage, read_write> dst: array<u32>;",
        "@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
        "  let i = gid.x;",
        "  if (i < arrayLength(&src)) { dst[i] = src[i] ^ 0x5a5a5a5au; }",
        "}"
      ].join("\n") });
      const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module, entryPoint: "main" } });
      const inputBuf = device.createBuffer({ size: CFG.gpuBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      const outputBuf = device.createBuffer({ size: CFG.gpuBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
      const staging = device.createBuffer({ size: CFG.gpuBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const bindGroup = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: inputBuf } },
        { binding: 1, resource: { buffer: outputBuf } },
      ] });
      const inputU32 = new Uint32Array(CFG.gpuElements);
      for (let i = 0; i < inputU32.length; i += 1) inputU32[i] = Math.imul(i + 1, 2654435761) >>> 0;
      const inputBytes = new Uint8Array(inputU32.buffer);
      device.queue.writeBuffer(inputBuf, 0, inputBytes);
      let querySet = null;
      let resolveBuf = null;
      let queryStaging = null;
      if (timestampRequested) {
        try {
          querySet = device.createQuerySet({ type: "timestamp", count: 2 });
          resolveBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
          queryStaging = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        } catch (e) {
          querySet = null; resolveBuf = null; queryStaging = null;
        }
      }
      this.gpu = { device, adapter, pipeline, bindGroup, inputBuf, outputBuf, staging, inputBytes, inputU32, groups: Math.ceil(CFG.gpuElements / 256), querySet, resolveBuf, queryStaging };
      this.info = { adapter: makeGpuInfo(adapter, device), timestampQueryRequested: timestampRequested, timestampQueryAvailable: querySet !== null, cpu: navigator.hardwareConcurrency };
      await device.queue.onSubmittedWorkDone();
      this.ready = true;
      return this.info;
    },
    async measureGpuTiming() {
      if (!this.gpu || !this.gpu.querySet) return { supported: false, deviceServiceMs: null, note: "timestamp-query unavailable" };
      const g = this.gpu;
      try {
        const encoder = g.device.createCommandEncoder();
        const pass = encoder.beginComputePass({ timestampWrites: { querySet: g.querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } });
        pass.setPipeline(g.pipeline);
        pass.setBindGroup(0, g.bindGroup);
        for (let i = 0; i < CFG.gpuBatch; i += 1) pass.dispatchWorkgroups(g.groups);
        pass.end();
        encoder.resolveQuerySet(g.querySet, 0, 2, g.resolveBuf, 0);
        encoder.copyBufferToBuffer(g.resolveBuf, 0, g.queryStaging, 0, 16);
        g.device.queue.submit([encoder.finish()]);
        await g.queryStaging.mapAsync(1);
        const copy = new Uint8Array(g.queryStaging.getMappedRange().slice(0));
        g.queryStaging.unmap();
        const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
        const start = view.getBigUint64(0, true);
        const end = view.getBigUint64(8, true);
        const ns = Number(end - start);
        return { supported: true, deviceServiceMs: ns / 1e6, startNs: String(start), endNs: String(end), note: "timestamp-query begin/end compute pass" };
      } catch (e) {
        return { supported: false, deviceServiceMs: null, note: "timestamp-query failed: " + String(e) };
      }
    },
    async verifyGpu() {
      const g = this.gpu;
      const encoder = g.device.createCommandEncoder();
      encoder.copyBufferToBuffer(g.outputBuf, 0, g.staging, 0, CFG.gpuBytes);
      g.device.queue.submit([encoder.finish()]);
      await g.staging.mapAsync(1);
      const copy = new Uint8Array(g.staging.getMappedRange().slice(0));
      g.staging.unmap();
      let ok = true;
      const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
      for (let i = 0; i < CFG.gpuElements; i += 1) {
        if (view.getUint32(i * 4, true) !== ((g.inputU32[i] ^ 0x5a5a5a5a) >>> 0)) { ok = false; break; }
      }
      const digest = await crypto.subtle.digest("SHA-256", copy);
      const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
      return { ok, resultSha256: hex, bytes: copy.length };
    },
    verifyTyped() {
      const bytes = CFG.typedBytes;
      let setOk = true;
      for (let i = 0; i < bytes; i += 1) if (this.typedSetDst[i] !== this.typedSetSrc[i]) { setOk = false; break; }
      let copyOk = true;
      for (let i = 0; i < bytes; i += 1) if (this.typedCopy[bytes + i] !== this.typedCopy[i]) { copyOk = false; break; }
      let fillOk = true;
      for (let i = 0; i < bytes; i += 1) if (this.typedFill[i] !== 0x5a) { fillOk = false; break; }
      return { setOk, copyWithinOk: copyOk, fillOk };
    },
    sampleTypedSet() {
      const t0 = now();
      this.typedSetDst.set(this.empty);
      const t1 = now();
      this.typedSetDst.set(this.typedSetSrc);
      const t2 = now();
      return { value: t2 - t1, phases: { fixedSubmissionMs: t1 - t0, memoryCopyMs: t2 - t1, queueWaitMs: null, deviceServiceMs: null, drawMs: null, persistenceMs: null } };
    },
    sampleTypedCopyWithin() {
      const bytes = CFG.typedBytes;
      const t0 = now();
      this.typedCopy.copyWithin(0, 0, 0);
      const t1 = now();
      this.typedCopy.copyWithin(bytes, 0, bytes);
      const t2 = now();
      return { value: t2 - t1, phases: { fixedSubmissionMs: t1 - t0, memoryCopyMs: t2 - t1, queueWaitMs: null, deviceServiceMs: null, drawMs: null, persistenceMs: null } };
    },
    sampleTypedFill() {
      const t0 = now();
      this.typedFill.fill(0, 0, 0);
      const t1 = now();
      this.typedFill.fill(0x5a);
      const t2 = now();
      return { value: t2 - t1, phases: { fixedSubmissionMs: t1 - t0, memoryCopyMs: t2 - t1, queueWaitMs: null, deviceServiceMs: null, drawMs: null, persistenceMs: null } };
    },
    async sampleGpuBatch(gpuTiming) {
      const g = this.gpu;
      const t0 = now();
      g.device.queue.writeBuffer(g.inputBuf, 0, g.inputBytes);
      const t1 = now();
      const encoder = g.device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(g.pipeline);
      pass.setBindGroup(0, g.bindGroup);
      for (let i = 0; i < CFG.gpuBatch; i += 1) pass.dispatchWorkgroups(g.groups);
      pass.end();
      const cmd = encoder.finish();
      const t2 = now();
      g.device.queue.submit([cmd]);
      const t3 = now();
      await g.device.queue.onSubmittedWorkDone();
      const t4 = now();
      const encodeMs = t2 - t1;
      const submitCallMs = t3 - t2;
      const uploadMs = t1 - t0;
      const waitMs = t4 - t3;
      return {
        value: t4 - t0,
        phases: {
          fixedSubmissionMs: encodeMs + submitCallMs,
          memoryCopyMs: uploadMs,
          queueWaitMs: null,
          deviceServiceMs: gpuTiming && Number.isFinite(gpuTiming.deviceServiceMs) ? gpuTiming.deviceServiceMs : null,
          drawMs: null,
          persistenceMs: null,
          uploadMs,
          encodeMs,
          submitCallMs,
          waitCombinedMs: waitMs,
          waitMs,
        },
      };
    },
    async sampleEmptyRoundtrip() {
      const g = this.gpu;
      const t0 = now();
      const encoder = g.device.createCommandEncoder();
      const cmd = encoder.finish();
      const t1 = now();
      g.device.queue.submit([cmd]);
      const t2 = now();
      await g.device.queue.onSubmittedWorkDone();
      const t3 = now();
      return {
        value: t3 - t0,
        phases: {
          fixedSubmissionMs: (t1 - t0) + (t2 - t1),
          memoryCopyMs: 0,
          queueWaitMs: t3 - t2,
          deviceServiceMs: 0,
          drawMs: null,
          persistenceMs: null,
          encodeMs: t1 - t0,
          submitCallMs: t2 - t1,
          waitMs: t3 - t2,
        },
      };
    },
    async runRound(config) {
      const warmup = config.warmup;
      const scored = config.scored;
      const out = {
        typedarraySet: { warmup: [], scored: [] },
        typedarrayCopyWithin: { warmup: [], scored: [] },
        typedarrayFill: { warmup: [], scored: [] },
        hostBatchedGpu: { warmup: [], scored: [] },
        deviceEmptyRoundtrip: { warmup: [], scored: [] },
      };
      const gpuTiming = await this.measureGpuTiming();
      const phasesWarmup = [
        ["typedarraySet", () => this.sampleTypedSet(), "copy", CFG.typedBytes, 1, 1],
        ["typedarrayCopyWithin", () => this.sampleTypedCopyWithin(), "copy", CFG.typedBytes, 1, 1],
        ["typedarrayFill", () => this.sampleTypedFill(), "fill", CFG.typedBytes, 1, 1],
        ["hostBatchedGpu", () => this.sampleGpuBatch(gpuTiming), "compute", CFG.gpuBytes, CFG.gpuBatch, CFG.gpuBatch],
        ["deviceEmptyRoundtrip", () => this.sampleEmptyRoundtrip(), null, 0, 1, 1],
      ];
      for (const [name, fn, operation, payloadBytes, operations, effectiveBytes] of phasesWarmup) {
        for (let i = 0; i < warmup; i += 1) {
          const s = await fn();
          out[name].warmup.push({ status: "ok", value: s.value, raw: { control: name, operation, payloadBytes, operations, effectiveBytes, countedOnce: operation !== null, phases: s.phases, gpuTiming } });
        }
        for (let i = 0; i < scored; i += 1) {
          const s = await fn();
          out[name].scored.push({ status: "ok", value: s.value, raw: { control: name, operation, payloadBytes, operations, effectiveBytes, countedOnce: operation !== null, phases: s.phases, gpuTiming } });
        }
      }
      const typed = this.verifyTyped();
      const gpu = await this.verifyGpu();
      return { controls: out, gpuTiming, typedCorrectness: typed, gpuCorrectness: gpu, adapter: this.info };
    }
  };
  window.__i1HostControls = H;
})();
`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>I1 Host Controls</title>
<script>window.__HOST_CONTROL_CFG=${JSON.stringify(cfg)};</script>
<script>${script}</script>
</head><body><pre id="status">host-controls</pre></body></html>`;
}

function createHostPageServer() {
  const html = buildHostControlHtml();
  const server = http.createServer((req, res) => {
    if (req.url === "/favicon.ico") { res.writeHead(204); res.end(); return; }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    });
    res.end(html);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(I1_HOST_FIXED_PORTS.preview, "127.0.0.1", () => resolve(server));
  });
}

class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
      }
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Runtime.evaluate failed";
      throw new Error(String(detail));
    }
    return result.result?.value;
  }
}

async function launchRound(options, runIndex) {
  const debugPort = 9430 + runIndex;
  if (await isPortOpen(debugPort)) throw new Error(`debug port ${debugPort} already in use`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-host-"));
  const spawnAt = performance.now();
  const chrome = spawn(options.chrome, [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1280,900",
    "--window-position=20,20",
    "--new-window",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-features=CalculateNativeWinOcclusion",
    `http://localhost:${I1_HOST_FIXED_PORTS.preview}/`,
  ], { cwd: options.root, stdio: ["ignore", "pipe", "pipe"], windowsHide: false, env: process.env });
  let chromeLog = "";
  chrome.stdout?.on("data", (chunk) => { chromeLog += cleanText(chunk.toString()); });
  chrome.stderr?.on("data", (chunk) => { chromeLog += cleanText(chunk.toString()); });
  let ws = null;
  let cdp = null;
  try {
    let target = null;
    for (let attempt = 0; attempt < 250 && target === null; attempt += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        target = list.find((item) => item.type === "page" && String(item.url).includes(`localhost:${I1_HOST_FIXED_PORTS.preview}`)) ?? list.find((item) => item.type === "page") ?? null;
      } catch { /* wait */ }
      if (target === null) await sleep(100);
    }
    if (target === null) throw new Error("no CDP page target");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    cdp = new CdpSession(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");
    try { await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }); } catch { /* best-effort */ }
    let ready = false;
    for (let attempt = 0; attempt < 200 && !ready; attempt += 1) {
      try {
        const val = await cdp.evaluate("typeof window.__i1HostControls === 'object' && typeof window.__i1HostControls.init === 'function'");
        if (val === true) ready = true;
      } catch { /* wait */ }
      if (!ready) await sleep(50);
    }
    if (!ready) throw new Error("host control page did not load");
    const init = JSON.parse(await cdp.evaluate("(async()=>JSON.stringify(await window.__i1HostControls.init()))()"));
    const launchMs = performance.now() - spawnAt;
    return { chrome, ws, cdp, profile, debugPort, init, launchMs, chromeLog };
  } catch (error) {
    try { ws?.close(); } catch { /* ignore */ }
    killTree(chrome.pid);
    await sleep(300);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); } catch { /* ignore */ }
    throw error;
  }
}

async function closeRound(session) {
  try { await session.cdp?.send("Browser.close"); } catch { /* ignore */ }
  try { session.ws?.close(); } catch { /* ignore */ }
  await sleep(200);
  killTree(session.chrome?.pid);
  await sleep(300);
  try { fs.rmSync(session.profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); } catch { /* ignore */ }
  if (fs.existsSync(session.profile)) {
    try { spawnSync("powershell", ["-NoProfile", "-Command", `Remove-Item -LiteralPath '${session.profile.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue`], { timeout: 10000, windowsHide: true }); } catch { /* ignore */ }
  }
  return !fs.existsSync(session.profile);
}

function createFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-host-files-"));
  const src = path.join(dir, "source.bin");
  const dst = path.join(dir, "copy.bin");
  const bytes = I1_HOST_CONTROLS["binary-file-stream"].fileBytes;
  const buf = Buffer.allocUnsafe(bytes);
  let state = 0x12345678;
  for (let i = 0; i < bytes; i += 1) {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    buf[i] = state & 0xff;
  }
  fs.writeFileSync(src, buf);
  return { dir, src, dst, sourceSha256: sha256(buf), bytes };
}

async function runFileSample(fixture) {
  const fsp = fs.promises;
  const chunkBytes = I1_HOST_CONTROLS["binary-file-stream"].chunkBytes;
  const buf = Buffer.allocUnsafe(chunkBytes);
  const t0 = performance.now();
  const srcHandle = await fsp.open(fixture.src, "r");
  const dstHandle = await fsp.open(fixture.dst, "w");
  const openMs = performance.now() - t0;
  let readMs = 0;
  let writeMs = 0;
  let bytes = 0;
  try {
    for (;;) {
      const tr = performance.now();
      const { bytesRead } = await srcHandle.read(buf, 0, chunkBytes, null);
      readMs += performance.now() - tr;
      if (bytesRead === 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const tw = performance.now();
        const { bytesWritten } = await dstHandle.write(buf, offset, bytesRead - offset);
        writeMs += performance.now() - tw;
        offset += bytesWritten;
      }
      bytes += bytesRead;
    }
    const ts = performance.now();
    await dstHandle.sync();
    const syncMs = performance.now() - ts;
    const tc = performance.now();
    await srcHandle.close();
    await dstHandle.close();
    const closeMs = performance.now() - tc;
    const wallMs = performance.now() - t0;
    if (bytes !== fixture.bytes) throw new Error(`file stream bytes ${bytes} != ${fixture.bytes}`);
    return {
      value: wallMs,
      phases: {
        fixedSubmissionMs: openMs,
        memoryCopyMs: null,
        queueWaitMs: null,
        deviceServiceMs: null,
        drawMs: null,
        persistenceMs: syncMs + closeMs,
        openMs,
        readStreamMs: readMs,
        writeStreamMs: writeMs,
        fsyncMs: syncMs,
        closeMs,
      },
    };
  } catch (error) {
    try { await srcHandle.close(); } catch { /* ignore */ }
    try { await dstHandle.close(); } catch { /* ignore */ }
    throw error;
  }
}

function runRunner(args) {
  const result = spawnSync(process.execPath, [runnerScript, ...args], {
    cwd: repo,
    encoding: "utf8",
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return { status: result.status ?? 1, stdout: cleanText(result.stdout ?? ""), stderr: cleanText(result.stderr ?? "") };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function typedExpectedSha256(mode) {
  const bytes = I1_HOST_CONTROLS["typedarray-set"].typedBytes;
  const buf = Buffer.allocUnsafe(bytes);
  if (mode === "fill") {
    buf.fill(0x5a);
  } else {
    for (let i = 0; i < bytes; i += 1) buf[i] = (i * 31 + 7) & 255;
  }
  return sha256(buf);
}

function buildRoundSamples(controlId, rawSamples, planRun, runIndex) {
  const mapped = (list) => list.map((sample, slot) => ({
    ...sample,
    phase: undefined,
    value: sample.value,
    status: sample.status ?? "ok",
    slot,
    round: planRun.round,
    variant: planRun.variant,
    control: controlId,
  }));
  return {
    label: planRun.label,
    variant: planRun.variant,
    warmup: mapped(rawSamples.warmup),
    scored: mapped(rawSamples.scored),
  };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage()}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const plan = buildSamplePlan({
    workloadIds: ["host-controls-same-host"],
    first: options.first,
    rounds: options.rounds,
    generatedAt: options.generatedAt,
  });
  const outDir = options.out;
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  writeJson(path.join(outDir, "plan.json"), plan);
  if (options.planOnly) {
    process.stdout.write(`${JSON.stringify({ ok: true, outDir, plan: path.join(outDir, "plan.json"), selection: plan.selection }, null, 2)}\n`);
    return 0;
  }
  const planWorkload = plan.workloads[0];
  const planRuns = planWorkload.collection.runs;
  const plannedRunCount = options.limitRuns === null ? planRuns.length : Math.min(options.limitRuns, planRuns.length);
  const hostBefore = detectHostInfo(options.chrome);
  const debugPath = path.join(options.root, "ZEROS-PRO/Hardware/Nas/Root/boot/debug");
  const displayPath = path.join(options.root, "ZEROS-PRO/Hardware/Nas/Root/boot/display");
  const debugBefore = fs.existsSync(debugPath) ? fs.readFileSync(debugPath) : null;
  const displayBefore = fs.existsSync(displayPath) ? fs.readFileSync(displayPath) : null;
  const processes = [];
  const logs = {};
  let nasServer = null;
  let hostServer = null;
  let fixture = null;
  let failure = null;
  const roundData = [];
  const startedAt = new Date().toISOString();
  const profileRemovedAll = [];
  try {
    if (await isPortOpen(I1_HOST_FIXED_PORTS.preview)) throw new Error(`port ${I1_HOST_FIXED_PORTS.preview} already in use`);
    if (await isPortOpen(I1_HOST_FIXED_PORTS.nas)) throw new Error(`port ${I1_HOST_FIXED_PORTS.nas} already in use`);
    if (debugBefore !== null) fs.writeFileSync(debugPath, Buffer.from([0]));
    nasServer = startLoggedProcess("nas", process.execPath, [path.join(options.root, "ZEROS-PRO/Hardware/Nas/Server/serve.mjs")], options.root, logs, processes);
    await waitHttp(`http://127.0.0.1:${I1_HOST_FIXED_PORTS.nas}/fs`, 30000);
    hostServer = await createHostPageServer();
    await waitHttp(`http://localhost:${I1_HOST_FIXED_PORTS.preview}/`, 10000);
    fixture = createFixture();
    for (let runIndex = 0; runIndex < plannedRunCount; runIndex += 1) {
      const planRun = planRuns[runIndex];
      const warmup = planRun.warmup;
      const scored = planRun.scored;
      const session = await launchRound(options, runIndex);
      let pageRound = null;
      try {
        await sleep(100);
        pageRound = JSON.parse(await session.cdp.evaluate(`(async()=>JSON.stringify(await window.__i1HostControls.runRound(${JSON.stringify({ warmup, scored })})))()`));
      } finally {
        profileRemovedAll.push(await closeRound(session));
      }
      const fileWarmup = [];
      const fileScored = [];
      for (let i = 0; i < warmup; i += 1) {
        const s = await runFileSample(fixture);
        fileWarmup.push({ status: "ok", value: s.value, raw: { control: "binary-file-stream", operation: "copy", payloadBytes: fixture.bytes, operations: 1, effectiveBytes: fixture.bytes, countedOnce: true, phases: s.phases } });
      }
      for (let i = 0; i < scored; i += 1) {
        const s = await runFileSample(fixture);
        fileScored.push({ status: "ok", value: s.value, raw: { control: "binary-file-stream", operation: "copy", payloadBytes: fixture.bytes, operations: 1, effectiveBytes: fixture.bytes, countedOnce: true, phases: s.phases } });
      }
      const fileCorrect = sha256File(fixture.dst) === fixture.sourceSha256;
      roundData.push({
        planRun,
        page: pageRound,
        file: { warmup: fileWarmup, scored: fileScored, correctness: { ok: fileCorrect, resultSha256: sha256File(fixture.dst) } },
        launchMs: session.launchMs,
        profileRemoved: profileRemovedAll[profileRemovedAll.length - 1],
      });
      process.stderr.write(`[host-controls] ${planRun.label} variant=${planRun.variant} round=${planRun.round} typedOk=${JSON.stringify(pageRound.typedCorrectness)} gpuOk=${pageRound.gpuCorrectness?.ok} fileOk=${fileCorrect}\n`);
    }
  } catch (error) {
    failure = error;
    process.stderr.write(`[host-controls] error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  } finally {
    if (hostServer) await new Promise((resolve) => hostServer.close(resolve));
    for (const entry of processes) killTree(entry.child?.pid);
    await sleep(300);
    if (fixture) { try { fs.rmSync(fixture.dir, { recursive: true, force: true }); } catch { /* ignore */ } }
    if (debugBefore !== null) fs.writeFileSync(debugPath, debugBefore);
    if (displayBefore !== null) fs.writeFileSync(displayPath, displayBefore);
  }
  const debugRestored = debugBefore === null ? !fs.existsSync(debugPath) : Buffer.compare(fs.readFileSync(debugPath), debugBefore) === 0;
  const displayRestored = displayBefore === null ? !fs.existsSync(displayPath) : Buffer.compare(fs.readFileSync(displayPath), displayBefore) === 0;
  const hostAfter = detectHostInfo(options.chrome);
  const oldVersionFile = options.oldRoot === null ? null : path.join(options.oldRoot, "VERSION");
  const oldVersion = oldVersionFile !== null && fs.existsSync(oldVersionFile) ? fs.readFileSync(oldVersionFile, "utf8").trim() : null;
  const environment = {
    ...hostBefore,
    runConditions: {
      previewPort: I1_HOST_FIXED_PORTS.preview,
      nasPort: I1_HOST_FIXED_PORTS.nas,
      forbiddenPreviewPort: I1_HOST_FIXED_PORTS.forbiddenPreview,
      singleNasInstance: true,
      foregroundBrowser: true,
      cleanTemporaryBrowserProfile: true,
      hostControlPage: true,
      controlScope: "host-controls-same-host",
      oldNewSlotMeaning: "identical host-control code executed in alternating old/new session slots; not old-system guest samples",
      rounds: plan.rounds,
      warmupPerRound: plan.gates.warmupPerRoundMin,
      scoredPerRound: plan.gates.scoredPerRoundMin,
      typedArrayBytes: I1_HOST_CONTROLS["typedarray-set"].typedBytes,
      fileBytes: I1_HOST_CONTROLS["binary-file-stream"].bytes ?? I1_HOST_CONTROLS["binary-file-stream"].fileBytes,
      gpuBytes: I1_HOST_CONTROLS["host-batched-gpu"].gpuBytes,
      gpuBatch: I1_HOST_CONTROLS["host-batched-gpu"].gpuBatch,
      firstSlot: options.first,
      limitRuns: options.limitRuns,
    },
  };
  const environmentAfter = { ...hostAfter, runConditions: environment.runConditions };
  const build = {
    id: `i1-host-controls-${String(gitValue(options.root, ["rev-parse", "HEAD"]) ?? "unknown").slice(0, 12)}`,
    tool: "Toolchain/i1-host-controls-probe.mjs",
    toolSha256: sha256File(fileURLToPath(import.meta.url)),
    commit: gitValue(options.root, ["rev-parse", "HEAD"]),
    dirty: (gitValue(options.root, ["status", "--porcelain"]) ?? "").length > 0,
    oldRoot: options.oldRoot,
    oldVersion,
    controls: Object.keys(I1_HOST_CONTROLS),
    fixtureSourceSha256: fixture?.sourceSha256 ?? null,
    generatedAt: plan.generatedAt,
  };
  const envFp = environmentFingerprint(environment);
  const buildFp = environmentFingerprint(build);
  const controlsRaw = {};
  for (const id of Object.keys(I1_HOST_CONTROLS)) controlsRaw[id] = [];
  for (const data of roundData) {
    const pageControls = data.page.controls;
    controlsRaw["typedarray-set"].push(buildRoundSamples("typedarray-set", pageControls.typedarraySet, data.planRun, 0));
    controlsRaw["typedarray-copywithin"].push(buildRoundSamples("typedarray-copywithin", pageControls.typedarrayCopyWithin, data.planRun, 0));
    controlsRaw["typedarray-fill"].push(buildRoundSamples("typedarray-fill", pageControls.typedarrayFill, data.planRun, 0));
    controlsRaw["binary-file-stream"].push(buildRoundSamples("binary-file-stream", data.file, data.planRun, 0));
    controlsRaw["host-batched-gpu"].push(buildRoundSamples("host-batched-gpu", pageControls.hostBatchedGpu, data.planRun, 0));
    controlsRaw["device-empty-roundtrip"].push(buildRoundSamples("device-empty-roundtrip", pageControls.deviceEmptyRoundtrip, data.planRun, 0));
  }

  const controlSummaries = {};
  for (const [id, def] of Object.entries(I1_HOST_CONTROLS)) {
    const dir = path.join(outDir, id);
    fs.mkdirSync(dir, { recursive: true });
    writeJson(path.join(dir, "plan.json"), plan);
    const rounds = controlsRaw[id];
    const allSamples = rounds.flatMap((round) => [...round.warmup, ...round.scored]);
    const validScored = allSamples.filter((s) => s.status === "ok" && s.phase !== "warmup").map((s) => s.value);
    const phaseNames = ["fixedSubmissionMs", "memoryCopyMs", "queueWaitMs", "deviceServiceMs", "drawMs", "persistenceMs", "uploadMs", "encodeMs", "submitCallMs", "waitCombinedMs", "openMs", "readStreamMs", "writeStreamMs", "fsyncMs", "closeMs"];
    const phaseSummary = {};
    for (const name of phaseNames) {
      const values = [];
      for (const round of rounds) {
        for (const sample of [...round.warmup, ...round.scored]) {
          const v = sample.raw?.phases?.[name];
          if (typeof v === "number" && Number.isFinite(v)) values.push(v);
        }
      }
      if (values.length > 0) phaseSummary[name] = summarizeSamples(values);
    }
    const typedOk = roundData.every((d) => d.page.typedCorrectness && (id === "typedarray-set" ? d.page.typedCorrectness.setOk : id === "typedarray-copywithin" ? d.page.typedCorrectness.copyWithinOk : id === "typedarray-fill" ? d.page.typedCorrectness.fillOk : true));
    const gpuOk = roundData.every((d) => d.page.gpuCorrectness?.ok === true);
    const fileOk = roundData.every((d) => d.file.correctness.ok === true);
    const resultSha = id.startsWith("typedarray")
      ? typedExpectedSha256(id === "typedarray-fill" ? "fill" : "copy")
      : id === "binary-file-stream" ? roundData[0]?.file?.correctness?.resultSha256 ?? null
        : id === "host-batched-gpu" ? roundData[0]?.page?.gpuCorrectness?.resultSha256 ?? null : null;
    const entry = {
      benchmark: {
        id: "host-controls-same-host",
        kind: planWorkload.kind,
        unit: planWorkload.sampleUnit,
        metric: planWorkload.metric,
        unitLabel: planWorkload.unit,
        load: { ...def.load, control: def.control, scope: "host-control" },
      },
      rounds,
      correctness: {
        ok: id.startsWith("typedarray") ? typedOk : id === "binary-file-stream" ? fileOk : id === "host-batched-gpu" ? gpuOk : true,
        exitCode: 0,
        ...(resultSha === null ? {} : { resultSha256: resultSha }),
        eventCompleteness: rounds.length === plannedRunCount && rounds.every((r) => r.warmup.length === plan.gates.warmupPerRoundMin && r.scored.length === plan.gates.scoredPerRoundMin),
        ...(id === "binary-file-stream" ? { writePersistence: fileOk } : {}),
      },
      ...(def.throughput === null ? {} : { throughput: def.throughput }),
      phaseSummary,
      ...(id === "host-batched-gpu" ? { gpuTiming: roundData.map((d) => ({ variant: d.planRun.variant, round: d.planRun.round, timing: d.page.gpuTiming, adapter: d.page.adapter?.adapter })) } : {}),
    };
    const run = {
      schema: I1_RUNNER_SAMPLES_SCHEMA,
      generatedAt: plan.generatedAt,
      environment,
      environmentAfter,
      environmentFingerprintSha256: envFp,
      build,
      buildFingerprintSha256: buildFp,
      plan,
      gates: plan.gates,
      workloads: { "host-controls-same-host": entry },
      ...(failure === null ? {} : { failures: [{ kind: "probe-error", status: "crash", scope: "run", message: failure instanceof Error ? failure.message : String(failure) }] }),
    };
    writeJson(path.join(dir, "run.json"), run);
    writeSha256Sums(dir);
    const verifyRun = runRunner(["--verify", `--run-dir=${dir}`, "--require-hashes"]);
    fs.writeFileSync(path.join(dir, "verify.json"), verifyRun.stdout, "utf8");
    const reportRun = runRunner(["--report", `--run-dir=${dir}`, "--require-hashes"]);
    fs.writeFileSync(path.join(dir, "report.json"), reportRun.stdout, "utf8");
    let verify = null;
    let report = null;
    try { verify = JSON.parse(verifyRun.stdout); } catch { verify = { ok: false, parseError: verifyRun.stdout.slice(0, 400), stderr: verifyRun.stderr }; }
    try { report = JSON.parse(reportRun.stdout); } catch { report = { ok: false, parseError: reportRun.stdout.slice(0, 400), stderr: reportRun.stderr }; }
    const entryReport = report?.workloads?.find((w) => w.id === "host-controls-same-host") ?? report?.workloads?.["host-controls-same-host"] ?? null;
    const scoredStats = validScored.length > 0 ? summarizeSamples(validScored) : null;
    let throughput = null;
    if (def.throughput !== null && scoredStats !== null) {
      try {
        const transfer = effectiveTransferBytes(def.throughput);
        const overall = computeThroughput({ ...def.throughput, wallMs: scoredStats.p50 });
        throughput = { ...transfer, wallMs: scoredStats.p50, overall };
      } catch (error) {
        throughput = { error: error instanceof Error ? error.message : String(error) };
      }
    }
    const summary = {
      schema: "zeros.zap-rewrite.i1-host-controls-control-summary/1",
      id,
      title: def.title,
      control: def.control,
      scope: "host-control-same-host",
      runDir: dir,
      rounds: rounds.length,
      expectedRounds: planRuns.length,
      samples: allSamples.length,
      validScoredCount: validScored.length,
      sampleStats: scoredStats,
      phaseSummary,
      throughput,
      correctness: entry.correctness,
      runnerVerify: { ok: verify?.ok === true, exitCode: verifyRun.status },
      runnerReport: { ok: report?.ok === true, exitCode: reportRun.status, workload: entryReport },
      errors: {
        verifyStderr: cleanText(verifyRun.stderr).slice(0, 2000),
        reportStderr: cleanText(reportRun.stderr).slice(0, 2000),
      },
    };
    writeJson(path.join(dir, "summary.json"), summary);
    writeSha256Sums(dir);
    controlSummaries[id] = summary;
  }
  const logsDir = path.join(outDir, "process-logs");
  fs.mkdirSync(logsDir, { recursive: true });
  for (const [name, text] of Object.entries(logs)) fs.writeFileSync(path.join(logsDir, `${name}.log`), cleanText(text), "utf8");
  const overallSummary = {
    schema: I1_HOST_CONTROLS_SCHEMA,
    generatedAt: new Date().toISOString(),
    startedAt,
    ok: failure === null
      && roundData.length === planRuns.length
      && Object.values(controlSummaries).every((s) => s.runnerVerify.ok && s.runnerReport.ok && s.correctness.ok === true && s.sampleStats !== null),
    error: failure === null ? null : (failure instanceof Error ? failure.message : String(failure)),
    outDir,
    options: { ...options },
    fixedPorts: { ...I1_HOST_FIXED_PORTS },
    plan: { rounds: plan.rounds, gates: plan.gates, selection: plan.selection },
    environmentFingerprintSha256: envFp,
    buildFingerprintSha256: buildFp,
    hostBefore,
    hostAfter,
    build,
    debugRestored,
    displayRestored,
    profilesRemoved: profileRemovedAll.every(Boolean),
    fixtureRemoved: fixture ? !fs.existsSync(fixture.dir) : true,
    runsExecuted: roundData.length,
    rounds: roundData.map((d) => ({
      label: d.planRun.label,
      variant: d.planRun.variant,
      round: d.planRun.round,
      launchMs: d.launchMs,
      profileRemoved: d.profileRemoved,
      typedCorrectness: d.page.typedCorrectness,
      gpuCorrectness: d.page.gpuCorrectness,
      gpuTiming: d.page.gpuTiming,
      adapter: d.page.adapter?.adapter,
      fileCorrectness: d.file.correctness,
    })),
    controls: controlSummaries,
    notes: "Host controls are same-host environment controls, not old-system guest workloads. Old/new slots execute identical host-control code to check environment repeatability; old/new speedup in runner reports is a control repeatability ratio, not a product speedup. Copy effective bytes counted once; throughput uses wall-clock p50; phase breakdowns are reported separately and never summed into a fake critical path.",
  };
  writeJson(path.join(outDir, "summary.json"), overallSummary);
  writeJson(path.join(outDir, "environment.json"), { environment, environmentAfter, hostBefore, hostAfter });
  const notes = [
    "# I1 same-host controls probe (W53 / I1 94)",
    "",
    `- ok: **${overallSummary.ok}**${overallSummary.error ? ` — ${overallSummary.error}` : ""}`,
    `- fixed ports: page ${I1_HOST_FIXED_PORTS.preview}, NAS ${I1_HOST_FIXED_PORTS.nas}, forbidden ${I1_HOST_FIXED_PORTS.forbiddenPreview}; single NAS instance; clean temporary Chrome profile each session; headed foreground Chrome; host-control HTTP page on 5181`,
    `- slots: ${plan.rounds} rounds, first=${options.first}, warmup=${plan.gates.warmupPerRoundMin}, scored=${plan.gates.scoredPerRoundMin}; old/new slots execute identical host-control code (environment repeatability controls, not old guest workloads)`,
    `- build head: ${build.commit} dirty=${build.dirty}; chrome=${hostBefore.chromeVersion}; toolSha256=${build.toolSha256}`,
    "",
    "## Controls",
  ];
  for (const [id, s] of Object.entries(controlSummaries)) {
    notes.push(`- \`${id}\`: ok=${s.correctness.ok} samples=${s.samples} validScored=${s.validScoredCount} p50/p95/p99/max=${s.sampleStats?.p50 ?? "null"}/${s.sampleStats?.p95 ?? "null"}/${s.sampleStats?.p99 ?? "null"}/${s.sampleStats?.max ?? "null"} ms; throughput=${s.throughput === null ? "not applicable (empty roundtrip)" : JSON.stringify(s.throughput.overall?.mibPerSecond ?? s.throughput)}; verify=${s.runnerVerify.ok} report=${s.runnerReport.ok}`);
    if (Object.keys(s.phaseSummary).length > 0) notes.push(`  - phases: ${JSON.stringify(s.phaseSummary)}`);
  }
  notes.push("", "## Semantics");
  notes.push("- TypedArray set/copyWithin/fill use 64 MiB same element type/direction/length; effective bytes counted once; fixed empty-call overhead recorded separately from memory/copy time.");
  notes.push("- Binary file stream copies a deterministic 1 MiB incompressible fixture with 64 KiB chunks; open/close, stream read/write, fsync persistence separated; write persistence verified by SHA-256 outside timed samples.");
  notes.push("- Host batched GPU: 16 x 1 MiB WebGPU compute dispatches in one submission; upload, encode/submit fixed call, combined wait, separate timestamp device service where supported; download not in scored path; correctness readback+SHA-256 once per round outside timed samples.");
  notes.push("- Device empty roundtrip: empty command buffer submit + queue.onSubmittedWorkDone; latency only (no throughput, never zero-filled); fixed encode/submit call and queue wait separated; device service is zero because no work is encoded.");
  notes.push("- Phases are reported separately and never added into a fake critical path; wall-clock timing is authoritative for throughput.");
  notes.push("- Runner `--verify --require-hashes` and `--report --require-hashes` are run per control directory; `SHA256SUMS` covers all files; text UTF-8 no NUL.");
  fs.writeFileSync(path.join(outDir, "notes.md"), `${notes.join("\n")}\n`, "utf8");
  const shaCount = writeSha256Sums(outDir);
  process.stdout.write(`${JSON.stringify({ ok: overallSummary.ok, error: overallSummary.error, outDir, runsExecuted: roundData.length, shaCount, controls: Object.fromEntries(Object.entries(controlSummaries).map(([id, s]) => [id, { ok: s.correctness.ok, verify: s.runnerVerify.ok, report: s.runnerReport.ok, p50: s.sampleStats?.p50 ?? null, p95: s.sampleStats?.p95 ?? null, mibPerSecond: s.throughput?.overall?.mibPerSecond ?? null }])) }, null, 2)}\n`);
  return overallSummary.ok ? 0 : 1;
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
