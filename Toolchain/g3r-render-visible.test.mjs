/**
 * G3-R regression: terminal scrolling must not leave ghost cursor blocks on
 * the page canvas. The GPU color target applies early draws before a CopyBand,
 * while the page shifts its older canvas before pasting the dirty patch. Any
 * draw recorded before a band therefore also needs its band-shifted bounds in
 * the patch. This test drives the real WebGpuAccel with a deterministic device
 * stub and checks the handoff patch covers the shifted cursor-erase area for
 * one band and for two consecutive bands.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

globalThis.GPUBufferUsage = { VERTEX: 32, INDEX: 16, COPY_DST: 8, COPY_SRC: 4, UNIFORM: 64, STORAGE: 128, MAP_READ: 1, QUERY_RESOLVE: 512 };
globalThis.GPUMapMode = { READ: 1 };
globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 8, COPY_SRC: 16, RENDER_ATTACHMENT: 32 };

class FakeTexture {
  constructor(descriptor) {
    this.width = descriptor.size.width;
    this.height = descriptor.size.height;
    this.format = descriptor.format;
    this.usage = descriptor.usage;
  }
  createView() { return { texture: this }; }
  destroy() {}
}

class FakeBuffer {
  constructor(descriptor) {
    this.size = descriptor.size;
    this.usage = descriptor.usage;
  }
  destroy() {}
}

class FakeCanvasContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.config = null;
  }
  configure(descriptor) { this.config = descriptor; }
  getCurrentTexture() {
    return new FakeTexture({ size: { width: this.canvas.width, height: this.canvas.height }, format: "rgba8unorm", usage: 0 });
  }
}

class FakeOffscreenCanvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.context = null;
  }
  getContext(kind) {
    if (kind !== "webgpu") return null;
    this.context ??= new FakeCanvasContext(this);
    return this.context;
  }
  transferToImageBitmap() {
    return { width: this.width, height: this.height, close() {} };
  }
}
globalThis.OffscreenCanvas = FakeOffscreenCanvas;

const submits = { count: 0 };
const fakeDevice = {
  features: { has: () => false },
  limits: { maxTextureDimension2D: 8192, maxBufferSize: 268435456, maxStorageBufferBindingSize: 134217728 },
  lost: new Promise(() => {}),
  queue: {
    writeBuffer() {},
    writeTexture() {},
    submit() { submits.count += 1; },
    async onSubmittedWorkDone() {},
  },
  createSampler() { return { sampler: true }; },
  createTexture(descriptor) { return new FakeTexture(descriptor); },
  createBuffer(descriptor) { return new FakeBuffer(descriptor); },
  createShaderModule(descriptor) { return { code: descriptor.code }; },
  createRenderPipeline(descriptor) { return { descriptor, getBindGroupLayout: () => ({ auto: true }) }; },
  createBindGroup(descriptor) { return { entries: descriptor.entries }; },
  createCommandEncoder() {
    const commands = [];
    return {
      beginRenderPass(descriptor) {
        const pass = { descriptor };
        return {
          setPipeline() {},
          setBindGroup() {},
          setViewport() {},
          setVertexBuffer() {},
          draw() {},
          end() { commands.push({ kind: "pass", pass }); },
        };
      },
      copyTextureToBuffer() { commands.push({ kind: "copy" }); },
      copyTextureToTexture() { commands.push({ kind: "copyTexture" }); },
      finish() { return { commands }; },
    };
  },
};

Object.defineProperty(globalThis, "navigator", {
  value: {
    gpu: {
      getPreferredCanvasFormat: () => "rgba8unorm",
      async requestAdapter() {
        return {
          features: { has: () => false },
          async requestDevice() { return fakeDevice; },
        };
      },
    },
  },
  configurable: true,
  writable: true,
});

const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const loaded = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const {
  accel,
  resize,
  handoffSnapshot,
  viewOrigin,
  takeViewBands,
} = loaded.ZerOS.Hardware.Gpu;

const f = (value) => {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value, true);
  return view.getBigInt64(0, true);
};

resize(640, 480);
const paperR = f(17 / 255), paperG = f(22 / 255), paperB = f(33 / 255);
const cursorR = f(129 / 255), cursorG = f(230 / 255), cursorB = f(234 / 255);
const one = f(1);

/* First frame: full paper clear and one terminal cursor at the last row. */
await accel(3, paperR, paperG, paperB, one);
await accel(5, one, 0n, 0n, 0n);
await accel(6, cursorR, cursorG, cursorB, one);
await accel(33, f(24), f(392), f(7), f(17));
const first = handoffSnapshot();
await first.accepted;
const firstBitmap = await first.picture;
assert.ok(firstBitmap !== null && firstBitmap.width === 640 && firstBitmap.height === 480, "initial full frame handoff");
assert.deepEqual(takeViewBands(), [], "initial frame has no scroll bands");

/* Second frame: erase the old cursor, then shift rows 1..17 up by 22 px. */
await accel(6, paperR, paperG, paperB, one);
await accel(33, f(24), f(392), f(7), f(17));
await accel(43, f(38), f(16), f(374), 0n);
const second = handoffSnapshot();
await second.accepted;
const secondBitmap = await second.picture;
const secondOrigin = viewOrigin();
const secondBands = takeViewBands();
assert.ok(secondBitmap !== null, "scroll handoff returns a patch bitmap");
assert.deepEqual(secondBands, [38, 16, 374, 640], "scroll band reported to the page");
/* The erased cursor lived at y=392..409; the page shift carries its stale
   pixels to y=370..387. The patch must cover both the shifted stale copy and
   the erased source cell, otherwise blue cursor blocks accumulate down column 0. */
assert.ok(secondOrigin.y <= 370, `patch starts before shifted stale cursor (origin y=${secondOrigin.y})`);
assert.ok(secondOrigin.y + secondBitmap.height >= 409, "patch reaches old cursor row");
assert.ok(secondOrigin.x <= 24 && secondOrigin.x + secondBitmap.width >= 31, "patch covers cursor columns");

/* One flush can contain several bands; each band must carry earlier pending
   draws (and their shifted copies) into the final patch bounds. */
await accel(6, paperR, paperG, paperB, one);
await accel(33, f(24), f(392), f(7), f(17));
await accel(43, f(38), f(16), f(374), 0n);
await accel(43, f(38), f(16), f(374), 0n);
const third = handoffSnapshot();
await third.accepted;
const thirdBitmap = await third.picture;
const thirdOrigin = viewOrigin();
const thirdBands = takeViewBands();
assert.ok(thirdBitmap !== null, "multi-band handoff returns a patch bitmap");
assert.deepEqual(thirdBands, [38, 16, 374, 640, 38, 16, 374, 640], "both scroll bands reported");
assert.ok(thirdOrigin.y <= 348, `patch covers second shifted cursor ghost (origin y=${thirdOrigin.y})`);
assert.ok(thirdOrigin.y + thirdBitmap.height >= 409, "patch reaches old cursor row for multi-band flush");
assert.ok(submits.count >= 3, "screen frames submitted to WebGPU");

console.log("g3r-render-visible: band dirty bounds cover pre-band erased cursor ghosts (single and multi-band)");
