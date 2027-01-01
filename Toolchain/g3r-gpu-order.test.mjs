/**
 * G3-R regression: GPU worker message serialization, request id correlation,
 * ordered handoff publication, and non-stale fallback pixels.
 * Uses deterministic stubs for the ActiveProvider/WebGpuAccel boundary while
 * bundling the real GpuRuntime/GpuDispatch code.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

/* -------------------------------------------------------------------------- */
/* 1. GpuRuntime: handoff completion order + current-target fallback            */
/* -------------------------------------------------------------------------- */

const orderState = {
  mode: "ordered",
  handoffs: [],
  order: [],
  blitCalls: 0,
  blitCurrentCalls: 0,
};
globalThis.__g3rOrderState = orderState;
globalThis.createImageBitmap = async (bitmap) => {
  orderState.order.push(`clone:${bitmap.tag}`);
  return { ...bitmap, cloned: true };
};

const runtimeStub = `
const state = globalThis.__g3rOrderState;
export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      export function resize() {}
      export async function blit() {
        state.blitCalls += 1;
      }
      export async function blitCurrent(frame: Uint32Array, frameWidth: number, frameHeight: number): Promise<boolean> {
        state.blitCurrentCalls += 1;
        frame[0] = 0x112233;
        return true;
      }
      export async function flushScreen() {}
      export async function snapshot() { return null; }
      export function handoffSnapshot() {
        if (state.mode === "fallback") {
          return { accepted: Promise.resolve(), picture: Promise.resolve(null) };
        }
        let resolvePicture!: (value: unknown) => void;
        const picture = new Promise((resolve) => { resolvePicture = resolve; });
        state.handoffs.push({ resolvePicture });
        return { accepted: Promise.resolve(), picture };
      }
      export function gpuNeedsSubmit() { return false; }
      export function noteGpuPublished() {}
      export function accel() { return Promise.resolve(0); }
      export function accelImmediate() { return null; }
      export async function computeDispatch() { return null; }
      export async function computeReduce() { return null; }
      export function accelProtocolSnapshot() { return { protocolId: "ZGP2", mode: "gpu-reference", generation: 1n }; }
      export function gpuSubmitCount() { return 0; }
      export function viewOrigin() { return { x: 0, y: 0 }; }
      export function takeViewBands() { return []; }
    }
  }
}
`;

const runtimeBundle = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Bootstrap/GpuRuntime.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  plugins: [{
    name: "stub-webgpu-accel",
    setup(buildApi) {
      buildApi.onResolve({ filter: /(^|\/)WebGpuAccel$/ }, () => ({ path: "runtime-stub", namespace: "g3r-runtime-stub" }));
      buildApi.onLoad({ filter: /.*/, namespace: "g3r-runtime-stub" }, () => ({ contents: runtimeStub, loader: "ts" }));
    },
  }],
});
const runtimeMod = await import("data:text/javascript;base64," + Buffer.from(runtimeBundle.outputFiles[0].contents).toString("base64"));
const runtime = runtimeMod.ZerOS.Hardware.Gpu;
runtime.declareFrame(16, 16, 16 * 16 * 4);

const firstHandoff = runtime.handoffView();
await firstHandoff.accepted;
const secondHandoff = runtime.handoffView();
await secondHandoff.accepted;
assert.equal(orderState.handoffs.length, 2, "two handoffs submitted");
const firstResolved = [];
const secondResolved = [];
const firstWait = firstHandoff.picture.then((value) => {
  firstResolved.push("first");
  return value;
});
const secondWait = secondHandoff.picture.then((value) => {
  secondResolved.push("second");
  return value;
});
const bitmap = (tag) => ({ width: 16, height: 16, tag, close() {} });
/* Resolve the later picture first. It must still wait for the earlier frame
   to be cloned and committed so pages never receive an older patch last. */
orderState.handoffs[1].resolvePicture(bitmap("second"));
await Promise.resolve();
await Promise.resolve();
assert.deepEqual(orderState.order, [], "second frame must not clone before first completes");
orderState.handoffs[0].resolvePicture(bitmap("first"));
await Promise.all([firstWait, secondWait]);
assert.deepEqual(orderState.order, ["clone:first", "clone:second"], "handoff clones stay in request order");
assert.deepEqual(firstResolved, ["first"]);
assert.deepEqual(secondResolved, ["second"]);

orderState.mode = "fallback";
runtime.requireRealPresent();
const fallback = runtime.handoffView();
await fallback.accepted;
const fallbackFrame = await fallback.picture;
assert.ok(fallbackFrame instanceof Uint32Array, "pixel fallback returns current frame copy");
assert.equal(fallbackFrame[0], 0x112233, "fallback copies current GPU target instead of stale frame");
assert.equal(orderState.blitCurrentCalls, 1, "fallback uses current-target copy");
assert.equal(orderState.blitCalls, 0, "fallback does not depend on legacy blit");

/* Font bytes must be captured from the issuing installation before queuing. */
const cpuSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts"), "utf8");
assert.match(cpuSource, /operation !== 40n && operation !== 42n\) return null;/u, 'only font selection and drawing accept font input');
assert.match(cpuSource, /operation === 42n \? count \* 4 : count;/u, 'only FontDraw consumes four-byte glyphs');
assert.match(cpuSource, /const staged = fontInput\(operation, a, b, c\);\s*const bytes = staged === null \? null : await nativeReadSpan\(ordinal, staged\.address, staged\.length\);[\s\S]*?queuePaint\(ordinal, [^\n]+\{ bytes \}/u, 'async paint captures a private snapshot from the issuing core');
assert.match(cpuSource, /mounted\.zcp3 !== installation[\s\S]*?installation\.memory\.readRange\(input\.address, BigInt\(input\.length\)\);\s*queuePaint\(ordinal, [^\n]+\{ bytes \}/u, 'synchronous draw snapshots only the installed address space');

/* -------------------------------------------------------------------------- */
/* 2. GpuDispatch: one message handler at a time, replies echo requestId       */
/* -------------------------------------------------------------------------- */

const dispatchState = {
  active: 0,
  maxActive: 0,
  calls: [],
  releaseClear: null,
  rejectClear: null,
  clearGate: null,
};
globalThis.__g3rDispatchState = dispatchState;
const providerStub = `
import { ZerOS as AccelRoot } from "real-accel";
const state = globalThis.__g3rDispatchState;
globalThis.__g3rRealAccel = AccelRoot.Hardware.Gpu;
let firstClear = true;
const provider = {
  ProviderId: "Stub-Gpu",
  ProviderVendor: "ZerOS-Test",
  ActiveProtocol: "ZGP2",
  FrameWidth: 64,
  FrameHeight: 48,
  MemoryBytes: 1024,
  Hertz() { return 100000000; },
  Executed() { return 0; },
  async Clear(pixel) {
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    state.calls.push(["clear:start", pixel]);
    try {
      if (firstClear) {
        firstClear = false;
        await new Promise((resolve, reject) => { state.releaseClear = resolve; state.rejectClear = reject; });
      } else if (state.failNextClear) {
        state.failNextClear = false;
        throw new Error("clear failed");
      }
    } finally {
      state.active -= 1;
      state.calls.push(["clear:end", pixel]);
    }
  },
  async Plot(x, y, pixel) { state.calls.push(["plot", x, y, pixel]); },
  async Image() {},
  async Character() {},
  async SpawnBox() { return 1; },
  async SpawnText() { return 2; },
  async Align() {},
  async Paint() {},
  async Glyph() {},
  async Scale() {},
  async Drop() {},
  async Compose() {},
  async Present() { return new Uint32Array(64 * 48); },
  async PresentView() { return new Uint32Array(64 * 48); },
  async Accel(op, a, b, c, d) { return AccelRoot.Hardware.Gpu.accel(op, a, b, c, d); },
  AccelImmediate(op, a, b, c, d) { return AccelRoot.Hardware.Gpu.accelImmediate(op, a, b, c, d); },
  async SetHertz() {},
  async Metric() { return 0; },
  async ReadByte() { return 0; },
  async WriteByte() {},
};
export const ZerOS = { Hardware: { Gpu: { ActiveGpuProvider: provider } } };
`;
const replies = [];
globalThis.postMessage = (message) => { replies.push(message); };
const dispatchBundle = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Host/GpuDispatch.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  plugins: [{
    name: "stub-provider",
    setup(buildApi) {
      buildApi.onResolve({ filter: /(^|\/)ActiveProvider\/Provider$/ }, () => ({ path: "provider-stub", namespace: "g3r-provider-stub" }));
      buildApi.onLoad({ filter: /.*/, namespace: "g3r-provider-stub" }, () => ({ contents: providerStub, loader: "js" }));
      buildApi.onResolve({ filter: /^real-accel$/ }, () => ({
        path: path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts"),
      }));
    },
  }],
});
const dispatchMod = await import("data:text/javascript;base64," + Buffer.from(dispatchBundle.outputFiles[0].contents).toString("base64"));
const { acceptGpuMessage } = dispatchMod.ZerOS.Hardware.Gpu;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const waitFor = async (predicate, label) => {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timeout: ${label}`);
};

acceptGpuMessage({ kind: "bind", supported: ["ZGP2"], clockOrigin: performance.timeOrigin, trace: null, requestId: 10 });
assert.equal(replies.length, 1, "bind reply is synchronous");
assert.equal(replies[0].kind, "seated");
assert.equal(replies[0].requestId, 10, "seated echoes requestId");

replies.length = 0;
dispatchState.calls.length = 0;
acceptGpuMessage({ kind: "clear", pixel: 0x112233, requestId: 11 });
acceptGpuMessage({ kind: "plot", x: 1, y: 2, pixel: 0x445566, requestId: 12 });
acceptGpuMessage({ kind: "clear", pixel: 0x778899, requestId: 13 });
await waitFor(() => dispatchState.calls.some((call) => call[0] === "clear:start"), "first clear starts");
assert.equal(dispatchState.calls.some((call) => call[0] === "plot"), false, "plot waits for an awaited clear");
assert.equal(replies.length, 0, "no early reply while first message is pending");
dispatchState.releaseClear();
await waitFor(() => dispatchState.calls.some((call) => call[0] === "plot"), "plot runs after clear ends");
await waitFor(() => replies.length >= 3, "all three replies");
assert.equal(dispatchState.maxActive, 1, "GPU message handlers never overlap");
assert.deepEqual(replies.map((reply) => reply.requestId), [11, 12, 13], "each reply echoes its requestId");
assert.equal(replies[0].kind, "ok");
assert.equal(replies[1].kind, "ok");
assert.equal(replies[2].kind, "ok");
assert.deepEqual(dispatchState.calls.slice(0, 4), [
  ["clear:start", 0x112233],
  ["clear:end", 0x112233],
  ["plot", 1, 2, 0x445566],
  ["clear:start", 0x778899],
]);

replies.length = 0;
dispatchState.calls.length = 0;
/* Provider Clear for request 14 rejects: verify the reply is a fault with id 14. */
/* Make the next clear reject: its fault must carry only its own requestId. */
dispatchState.failNextClear = true;
acceptGpuMessage({ kind: "clear", pixel: 1, requestId: 14 });
await waitFor(() => replies.length >= 1, "fault reply");
assert.equal(replies[0].kind, "fault");
assert.equal(replies[0].requestId, 14, "fault echoes only its requestId");

function bits(value) {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value, true);
  return view.getBigInt64(0, true);
}

/* A failed batch must roll back screen passes/ink/bands it recorded before the
   failing command. The first two commands are held accel ops (clear + fill) that
   normally flush as a full-screen frame; the third fails validation. */
const realAccel = globalThis.__g3rRealAccel;
assert.ok(realAccel !== undefined, "real accel module captured from stub provider");
assert.equal(realAccel.gpuNeedsSubmit(), false, "fresh real accel has no pending draws");
replies.length = 0;
acceptGpuMessage({
  kind: "batch",
  requestId: 20,
  commands: [
    { gpuOp: "accel", operation: 5, a: bits(1), b: bits(0), c: bits(0), d: bits(0) },
    { gpuOp: "accel", operation: 43, a: bits(0), b: bits(0), c: bits(1), d: bits(1) },
    { gpuOp: "accel", operation: 33, a: bits(0), b: bits(0), c: bits(0.5), d: bits(0.5) },
    { gpuOp: "plot", x: 1, y: 2 },
  ],
});
await waitFor(() => replies.length >= 1, "failed batch fault");
assert.equal(replies[0].kind, "fault");
assert.equal(replies[0].requestId, 20, "batch fault echoes request id");
assert.equal(realAccel.gpuNeedsSubmit(), false, "failed batch rolls back clear/fill passes and ink");

/* A successful held batch keeps its pending draws for the next flush. */
replies.length = 0;
acceptGpuMessage({
  kind: "batch",
  requestId: 21,
  commands: [
    { gpuOp: "accel", operation: 5, a: bits(1), b: bits(0), c: bits(0), d: bits(0) },
    { gpuOp: "accel", operation: 33, a: bits(0), b: bits(0), c: bits(0.5), d: bits(0.5) },
  ],
});
await waitFor(() => replies.length >= 1, "successful batch reply");
assert.equal(replies[0].kind, "ok");
assert.equal(replies[0].requestId, 21);
assert.equal(realAccel.gpuNeedsSubmit(), true, "successful batch keeps its pending draws");

console.log("g3r-gpu-order: handoff order/fallback, message serialization, request-id replies and batch rollback verified");
