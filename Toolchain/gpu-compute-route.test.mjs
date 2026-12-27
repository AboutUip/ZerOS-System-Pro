/**
 * G1 compute crossover selection test: bundle GpuRuntime with a deterministic
 * WebGPU compute stub (slow for small sizes, fast for large sizes) and the real
 * ZGP2 reference host. gpuComputeProfile must record both paths and choose the
 * reference path for small work sizes and WebGPU for large work sizes; later
 * dispatch/reduce calls must follow the recorded crossover.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

const stubAccel = `
function calls() { return (globalThis.__webgpuRouteCalls ||= []); }
function timings(elements, kind) {
  const totalMs = globalThis.__webgpuTimings ? globalThis.__webgpuTimings(elements, kind) : 0;
  return { uploadMs: 0, submitMs: 0, waitMs: 0, downloadMs: 0, cleanupMs: 0, totalMs, computeNs: 0n };
}
export const ZerOS = {
  Hardware: {
    Gpu: {
      resize() {},
      async blit() {},
      async blitCurrent() { return false; },
      async snapshot() { return null; },
      handoffSnapshot() { return { accepted: Promise.resolve(), picture: Promise.resolve(null) }; },
      gpuNeedsSubmit() { return false; },
      noteGpuPublished() {},
      async computeDispatch(left, right, op) {
        calls().push(["dispatch", left.length, op]);
        return { values: new Uint32Array(left.length), fence: 1n, timings: timings(left.length, "dispatch") };
      },
      async computeReduce(values, op) {
        calls().push(["reduce", values.length, op]);
        return { value: 0, fence: 1n, timings: timings(values.length, "reduce") };
      },
    },
  },
};
`;

const stubPlugin = {
  name: "stub-webgpu-accel",
  setup(buildApi) {
    buildApi.onResolve({ filter: /^\.\/WebGpuAccel$/ }, () => ({
      path: "stub-accel",
      namespace: "stub",
    }));
    buildApi.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
      contents: stubAccel,
      loader: "js",
    }));
  },
};

const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Bootstrap/GpuRuntime.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  plugins: [stubPlugin],
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const Gpu = module.ZerOS.Hardware.Gpu;
globalThis.__webgpuRouteCalls = [];
globalThis.__webgpuTimings = (elements) => (elements <= 65536 ? 1e9 : 0);

assert.equal(Gpu.computeRouteFor(4096), "webgpu", "unprofiled calls prefer WebGPU first");

const profiles = await Gpu.gpuComputeProfile([4096, 65536, 1048576]);
assert.equal(profiles.length, 3);
assert.equal(profiles[0].elements, 4096);
assert.equal(profiles[0].chosen, "reference");
assert.equal(profiles[1].elements, 65536);
assert.equal(profiles[1].chosen, "reference");
assert.equal(profiles[2].elements, 1048576);
assert.equal(profiles[2].chosen, "webgpu");
assert.ok(profiles[0].webgpuTotalMs !== null && profiles[0].referenceTotalMs >= 0);
assert.deepEqual(Gpu.gpuComputeProfileSnapshot().map((item) => item.chosen), ["reference", "reference", "webgpu"]);

assert.equal(Gpu.computeRouteFor(4096), "reference");
assert.equal(Gpu.computeRouteFor(65536), "reference");
assert.equal(Gpu.computeRouteFor(1048576), "webgpu");
assert.equal(Gpu.computeRouteFor(32768), "reference", "nearest calibrated size selects small route");
assert.equal(Gpu.computeRouteFor(2097152), "webgpu", "uncalibrated large size selects nearest large route");

/* Small dispatch/reduce go to the reference host without calling WebGPU. */
globalThis.__webgpuRouteCalls = [];
const smallLeft = new Uint32Array(4096).fill(3);
const smallRight = new Uint32Array(4096).fill(4);
const smallDispatch = await Gpu.gpuComputeDispatch(smallLeft, smallRight, 0);
assert.equal(smallDispatch.values[0], 7);
const smallReduce = await Gpu.gpuComputeReduce(smallLeft, 2);
assert.equal(smallReduce.value, 3);
assert.deepEqual(globalThis.__webgpuRouteCalls, [], "reference route does not invoke WebGPU compute");

/* Large dispatch/reduce go through the calibrated WebGPU route. */
const largeLeft = new Uint32Array(1048576);
const largeRight = new Uint32Array(1048576);
const largeDispatch = await Gpu.gpuComputeDispatch(largeLeft, largeRight, 1);
assert.equal(largeDispatch.values.length, 1048576);
const largeReduce = await Gpu.gpuComputeReduce(largeLeft, 2);
assert.equal(largeReduce.value, 0);
assert.deepEqual(globalThis.__webgpuRouteCalls, [
  ["dispatch", 1048576, 1],
  ["reduce", 1048576, 2],
], "webgpu route invokes the WebGPU compute kernels");

console.log("gpu-compute-route: crossover profile selects reference for small and WebGPU for large dispatch/reduce");
