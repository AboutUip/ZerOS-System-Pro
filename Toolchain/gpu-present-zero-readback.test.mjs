/**
 * G3 host integration: the steady-state view path must hand back the
 * accelerator bitmap without a full-frame pixel readback or protocol upload.
 * A stubbed WebGpuAccel proves the control flow; the real browser WebGPU
 * device remains subject to external browser/GPU acceptance.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const virtualStub = "\0zeros-gpu-accel-stub";

globalThis.createImageBitmap = async (bitmap) => ({ ...bitmap, cloned: true });
const stubCalls = { resize: 0, blit: 0, snapshot: 0, handoff: 0, released: 0 };
const stubModule = `
export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      export const __calls = globalThis.__zerosGpuAccelStubCalls;
      export function resize() { __calls.resize += 1; }
      export async function flushScreen() {}
      export async function blit() { __calls.blit += 1; }
      export async function blitCurrent() { __calls.blit += 1; return false; }
      export async function snapshot() {
        __calls.snapshot += 1;
        return { width: 64, height: 48, cloned: false };
      }
      export function handoffSnapshot() {
        __calls.handoff += 1;
        return { accepted: Promise.resolve(), picture: Promise.resolve(null) };
      }
      export function gpuNeedsSubmit() { return false; }
      export function noteGpuPublished() { __calls.released += 1; }
      export function accel() { return Promise.resolve(0); }
      export function accelImmediate() { return null; }
      export function accelProtocolSnapshot() { return { protocolId: "ZGP2", mode: "gpu-reference", generation: 1n }; }
      export function gpuSubmitCount() { return 0; }
      export function viewOrigin() { return { x: 0, y: 0 }; }
      export function takeViewBands() { return []; }
    }
  }
}
`;
globalThis.__zerosGpuAccelStubCalls = stubCalls;
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Bootstrap/GpuRuntime.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  plugins: [{
    name: "zeros-gpu-accel-stub",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /(^|\/)WebGpuAccel$/ }, () => ({ path: virtualStub, namespace: "stub" }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: stubModule, loader: "ts" }));
    },
  }],
});
const loaded = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const runtime = loaded.ZerOS.Hardware.Gpu;
runtime.declareFrame(64, 48, 64 * 48 * 4);

const first = await runtime.presentView();
assert.equal(first.width, 64);
assert.equal(first.height, 48);
assert.equal(first.cloned, false, "first view returns the accelerator snapshot");
assert.equal(stubCalls.snapshot, 1);
assert.equal(stubCalls.blit, 0, "bitmap view path must not fall back to full pixel readback");
const afterFirst = runtime.gpuProtocolSnapshot();
assert.equal(afterFirst.framesPresented, 0, "bitmap view path must not upload a full pixel frame");
assert.equal(afterFirst.usage.copiesBytes, 0n);
assert.equal(afterFirst.usage.readbacksBytes, 0n);
assert.equal(afterFirst.lastFence, 0n);

const second = await runtime.presentView();
assert.equal(second.width, 64);
assert.equal(second.cloned, true, "stable view replays the held bitmap via a clone");
assert.equal(stubCalls.snapshot, 1, "stable view must not re-read the GPU");
assert.equal(stubCalls.blit, 0);
assert.equal(runtime.gpuProtocolSnapshot().framesPresented, 0);
assert.ok(stubCalls.released >= 1);

console.log("gpu-present-zero-readback: steady view path keeps zero full-frame pixel readback");
