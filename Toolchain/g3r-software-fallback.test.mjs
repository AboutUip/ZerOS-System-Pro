/**
 * G3-R regression: without WebGPU the product accelerator must select the
 * honest CPU software backend, render real pixels into the video frame, report
 * no hardware device, reject hardware-ish compute claims (return null so the
 * caller uses the ZGP2 reference device), and roll back failed batches.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

Object.defineProperty(globalThis, "navigator", {
  value: {},
  configurable: true,
  writable: true,
});

const { outputFiles } = await build({
  stdin: {
    contents: [
      'export { ZerOS as AccelMod } from "../ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel";',
      'export { ZerOS as FontBytesMod } from "../ZerOS-PRO/Hardware/Gpu/Font/FontBytes";',
    ].join("\n"),
    resolveDir: here,
    loader: "js",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const loaded = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const gpu = loaded.AccelMod.Hardware.Gpu;
const stageFontBytes = loaded.FontBytesMod.Hardware.Gpu.stageFontBytes;

const f = (value) => {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value, true);
  return view.getBigInt64(0, true);
};

const prepared = await gpu.prepareAccelBackend(false);
assert.equal(prepared.backend, "software");
assert.equal(prepared.reason, "no-webgpu");
assert.deepEqual(gpu.accelBackendSnapshot(), {
  backend: "software",
  reason: "no-webgpu",
  software: true,
  hardware: false,
  prepared: true,
});
assert.equal(gpu.accelDeviceSnapshot().deviceAvailable, false, "software backend never claims a GPU device");
assert.equal(gpu.accelDeviceSnapshot().computeDeviceAvailable, false, "software backend never claims a compute device");
assert.equal(await gpu.computeDispatch(new Uint32Array([1]), new Uint32Array([2]), 0), null, "compute asks caller for reference fallback");
assert.equal(await gpu.computeReduce(new Uint32Array([1, 2]), 0), null, "reduce asks caller for reference fallback");

gpu.resize(64, 64);
await gpu.accel(3, f(0), f(0), f(0), f(1));
await gpu.accel(5, f(1), 0n, 0n, 0n);
await gpu.accel(6, f(1), f(0), f(0), f(1));
await gpu.accel(33, f(4), f(4), f(10), f(10));
assert.equal(await gpu.accel(48, f(4), f(4), 0n, 0n), 0xff0000, "fill writes real red pixels");
assert.equal(await gpu.accel(48, f(40), f(40), 0n, 0n), 0x000000, "outside fill remains clear color");

let batch = gpu.beginScreenBatch();
await gpu.accel(6, f(0), f(1), f(0), f(1));
await gpu.accel(33, f(16), f(4), f(10), f(10));
assert.equal(await gpu.accel(48, f(16), f(4), 0n, 0n), 0x00ff00, "uncommitted batch draws before rollback");
gpu.rollbackScreenBatch(batch);
assert.equal(await gpu.accel(48, f(16), f(4), 0n, 0n), 0x000000, "failed batch restores previous pixels");

/* ZGP2 texture upload + indexed triangle draw through the software rasterizer. */
const rgba = Uint8Array.of(
  255, 0, 0, 255, 0, 255, 0, 255,
  0, 0, 255, 255, 255, 255, 255, 255,
);
stageFontBytes(rgba);
const textureId = await gpu.accel(46, 0n, f(2), f(2), f(0));
assert.ok(textureId >= 1, "software texture upload returns a logical id");
assert.equal(gpu.accelResourceSnapshot().textureGeneration, 1);

const vertices = new Uint8Array(3 * 24);
const vview = new DataView(vertices.buffer);
const putVertex = (index, x, y, u, v) => {
  const at = index * 24;
  vview.setFloat32(at, x, true);
  vview.setFloat32(at + 4, y, true);
  vview.setFloat32(at + 8, 0, true);
  vview.setFloat32(at + 12, u, true);
  vview.setFloat32(at + 16, v, true);
  vertices[at + 20] = 255;
  vertices[at + 21] = 255;
  vertices[at + 22] = 255;
  vertices[at + 23] = 255;
};
putVertex(0, 4, 4, 0, 0);
putVertex(1, 60, 4, 1, 0);
putVertex(2, 4, 60, 0, 1);
const indices = new Uint8Array(3 * 4);
const iview = new DataView(indices.buffer);
iview.setUint32(0, 0, true);
iview.setUint32(4, 1, true);
iview.setUint32(8, 2, true);
const triangleBytes = new Uint8Array(vertices.byteLength + indices.byteLength);
triangleBytes.set(vertices, 0);
triangleBytes.set(indices, vertices.byteLength);

await gpu.accel(5, f(1), 0n, 0n, 0n);
stageFontBytes(triangleBytes);
await gpu.accel(47, 0n, 0n, f(3 * 1048576 + 3), f(textureId));
assert.equal(await gpu.accel(48, f(10), f(10), 0n, 0n), 0xff0000, "triangle samples red texel");
assert.equal(await gpu.accel(48, f(50), f(10), 0n, 0n), 0x00ff00, "triangle samples green texel");
assert.equal(await gpu.accel(48, f(10), f(50), 0n, 0n), 0x0000ff, "triangle samples blue texel");
assert.equal(await gpu.accel(48, f(50), f(50), 0n, 0n), 0x000000, "outside triangle stays clear");
assert.equal(gpu.accelResourceSnapshot().drawFence, 1n);

/* Software handoff returns a pixel copy (no bitmap) with real frame contents. */
const hand = gpu.handoffSnapshot();
await hand.accepted;
assert.equal(await hand.picture, null, "software handoff has no hardware ImageBitmap");
const frame = new Uint32Array(64 * 64);
assert.equal(await gpu.blitCurrent(frame, 64, 64), true, "software blit current copies the color target");
assert.equal(frame[10 * 64 + 10], 0xff0000, "frame copy carries the rendered red texel");
assert.equal(frame[10 * 64 + 50], 0x00ff00, "frame copy carries the rendered green texel");
assert.equal(frame[50 * 64 + 10], 0x0000ff, "frame copy carries the rendered blue texel");
assert.equal(gpu.accelTransferSnapshot().presentSnapshots > 0, true);
assert.deepEqual(await gpu.destroyDevices(), { drawLost: null, computeLost: null });
assert.equal(gpu.accelResourceSnapshot().evictedTextures, 0);
gpu.configureAccelTextureCache({ maxEntries: 1 });
stageFontBytes(Uint8Array.of(1, 2, 3, 4));
await gpu.accel(46, 0n, f(1), f(1), f(0));
assert.equal(gpu.accelResourceSnapshot().textureCount, 1);
assert.equal(gpu.accelResourceSnapshot().evictedTextures, 1, "software texture cache obeys its LRU bound");

console.log("g3r-software-fallback: no-WebGPU backend, pixels, texture/triangle, rollback, frame copy and LRU verified");
