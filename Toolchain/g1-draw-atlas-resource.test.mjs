/**
 * W36 G1 draw/atlas/resource test with deterministic device stub.
 *
 * Exercises the real WebGpuAccel + FontSession + FontBytes + TtfCheck paths:
 *  - acceptance limit override forces 128x128 guest texture slicing at a
 *    64px effective limit while the actual device limit is 8192; seam pixels
 *    are read back and the override restores the real limit;
 *  - screen glyph atlas is built once as 475x7 texture and used by the real
 *    WGSL screen pipeline; >32 MiB font face + >4096 scalar FontDraw and CJK
 *    glyphs submit real screen batches with no error;
 *  - resource texture generation / draw fence / deferred tile destroy;
 *  - real device.lost promise resolution and lazy WebGpuAccel rebuild via
 *    destroyDevices().
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

globalThis.GPUBufferUsage = {
  VERTEX: 32,
  INDEX: 16,
  COPY_DST: 8,
  COPY_SRC: 4,
  UNIFORM: 64,
  STORAGE: 128,
  MAP_READ: 1,
  QUERY_RESOLVE: 512,
};
globalThis.GPUMapMode = { READ: 1 };
globalThis.GPUTextureUsage = {
  TEXTURE_BINDING: 4,
  COPY_DST: 8,
  COPY_SRC: 16,
  RENDER_ATTACHMENT: 32,
};

const state = {
  devices: [],
  textures: [],
  buffers: [],
  writes: [],
  submits: 0,
  copyTextureToBuffer: 0,
  pendingSubmitted: [],
  modules: [],
  pipelines: [],
};

class FakeTexture {
  constructor(descriptor) {
    this.width = descriptor.size.width;
    this.height = descriptor.size.height;
    this.format = descriptor.format;
    this.usage = descriptor.usage;
    this.data = new Uint8Array(this.width * this.height * 4);
    this.destroyed = false;
    state.textures.push(this);
  }

  createView() {
    return { texture: this };
  }

  destroy() {
    this.destroyed = true;
  }
}

class FakeBuffer {
  constructor(descriptor) {
    this.size = descriptor.size;
    this.usage = descriptor.usage;
    this.data = new Uint8Array(descriptor.size);
    this.destroyed = false;
    this.mapped = false;
    state.buffers.push(this);
  }

  async mapAsync() {
    this.mapped = true;
  }

  getMappedRange() {
    if (!this.mapped) {
      throw new Error("buffer is not mapped");
    }
    return this.data.buffer;
  }

  unmap() {
    this.mapped = false;
  }

  destroy() {
    this.destroyed = true;
  }
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function encodeColor(value) {
  return Math.max(0, Math.min(255, Math.round(clamp01(value) * 255)));
}

function edge(ax, ay, bx, by, px, py) {
  return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
}

function rasterizeTriangles(draw, target) {
  const vertices = draw.vertexBuffer?.data;
  const indices = draw.indexBuffer?.data;
  if (vertices === undefined || indices === undefined) return;
  const textureEntry = draw.bindGroup?.entries.find((entry) => entry.binding === 1);
  const sampled = textureEntry?.resource?.texture;
  if (sampled === undefined) return;
  const vertexView = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  const indexView = new DataView(indices.buffer, indices.byteOffset, indices.byteLength);
  const vertex = (index) => {
    const at = index * 24;
    return {
      x: vertexView.getFloat32(at, true),
      y: vertexView.getFloat32(at + 4, true),
      u: vertexView.getFloat32(at + 12, true),
      v: vertexView.getFloat32(at + 16, true),
      r: vertices[at + 20] / 255,
      g: vertices[at + 21] / 255,
      b: vertices[at + 22] / 255,
      a: vertices[at + 23] / 255,
    };
  };
  for (let base = 0; base < draw.indexCount; base += 3) {
    const v0 = vertex(indexView.getUint32(base * 4, true));
    const v1 = vertex(indexView.getUint32((base + 1) * 4, true));
    const v2 = vertex(indexView.getUint32((base + 2) * 4, true));
    const area = edge(v0.x, v0.y, v1.x, v1.y, v2.x, v2.y);
    if (Math.abs(area) < 1e-9) continue;
    const left = Math.max(0, Math.floor(Math.min(v0.x, v1.x, v2.x)));
    const top = Math.max(0, Math.floor(Math.min(v0.y, v1.y, v2.y)));
    const right = Math.min(target.width, Math.ceil(Math.max(v0.x, v1.x, v2.x)));
    const bottom = Math.min(target.height, Math.ceil(Math.max(v0.y, v1.y, v2.y)));
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) {
        const px = column + 0.5;
        const py = row + 0.5;
        const w0 = edge(v1.x, v1.y, v2.x, v2.y, px, py) / area;
        const w1 = edge(v2.x, v2.y, v0.x, v0.y, px, py) / area;
        const w2 = edge(v0.x, v0.y, v1.x, v1.y, px, py) / area;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
        const u = clamp01(v0.u * w0 + v1.u * w1 + v2.u * w2);
        const v = clamp01(v0.v * w0 + v1.v * w1 + v2.v * w2);
        const tx = Math.min(sampled.width - 1, Math.max(0, Math.floor(u * sampled.width)));
        const ty = Math.min(sampled.height - 1, Math.max(0, Math.floor(v * sampled.height)));
        const texel = (ty * sampled.width + tx) * 4;
        const sr = (v0.r * w0 + v1.r * w1 + v2.r * w2) * (sampled.data[texel] / 255);
        const sg = (v0.g * w0 + v1.g * w1 + v2.g * w2) * (sampled.data[texel + 1] / 255);
        const sb = (v0.b * w0 + v1.b * w1 + v2.b * w2) * (sampled.data[texel + 2] / 255);
        const sa = clamp01((v0.a * w0 + v1.a * w1 + v2.a * w2) * (sampled.data[texel + 3] / 255));
        const at = (row * target.width + column) * 4;
        const inverse = 1 - sa;
        target.data[at] = encodeColor(sr + (target.data[at] / 255) * inverse);
        target.data[at + 1] = encodeColor(sg + (target.data[at + 1] / 255) * inverse);
        target.data[at + 2] = encodeColor(sb + (target.data[at + 2] / 255) * inverse);
        target.data[at + 3] = encodeColor(sa + (target.data[at + 3] / 255) * inverse);
      }
    }
  }
}

function executeCommand(command) {
  if (command.kind === "render") {
    const attachment = command.descriptor.colorAttachments[0];
    const target = attachment.view.texture;
    if (attachment.loadOp === "clear" && target.format === "rgba8unorm") {
      const value = attachment.clearValue;
      const rgba = [encodeColor(value.r), encodeColor(value.g), encodeColor(value.b), encodeColor(value.a)];
      for (let index = 0; index < target.data.length; index += 4) target.data.set(rgba, index);
    }
    for (const draw of command.draws) {
      const stride = draw.pipeline?.descriptor?.vertex?.buffers?.[0]?.arrayStride;
      if (stride === 24) rasterizeTriangles(draw, target);
    }
    return;
  }
  if (command.kind === "copyTexture") {
    state.copyTextureToBuffer += 1;
    const source = command.source.texture;
    const origin = command.source.origin ?? { x: 0, y: 0 };
    for (let row = 0; row < command.size.height; row += 1) {
      const from = ((origin.y + row) * source.width + origin.x) * 4;
      const to = row * command.destination.bytesPerRow;
      command.destination.buffer.data.set(source.data.subarray(from, from + command.size.width * 4), to);
    }
  }
}

class FakeRenderPass {
  constructor(descriptor, command, commands) {
    this.descriptor = descriptor;
    this.command = command;
    this.commands = commands;
    this.pipeline = null;
    this.bindGroup = null;
    this.vertexBuffer = null;
    this.indexBuffer = null;
  }

  setPipeline(pipeline) { this.pipeline = pipeline; }
  setBindGroup(index, group) { this.bindGroup = group; }
  setViewport() {}
  setScissorRect() {}
  setVertexBuffer(index, buffer) { this.vertexBuffer = buffer; }
  setIndexBuffer(buffer) { this.indexBuffer = buffer; }
  draw() {}
  drawIndexed(indexCount) {
    this.command.draws.push({
      pipeline: this.pipeline,
      bindGroup: this.bindGroup,
      vertexBuffer: this.vertexBuffer,
      indexBuffer: this.indexBuffer,
      indexCount,
    });
  }

  end() { this.commands.push(this.command); }
}

class FakeCommandEncoder {
  constructor() { this.commands = []; }

  beginRenderPass(descriptor) {
    const command = { kind: "render", descriptor, draws: [], pipeline: null };
    return new FakeRenderPass(descriptor, command, this.commands);
  }

  copyTextureToBuffer(source, destination, size) {
    this.commands.push({ kind: "copyTexture", source, destination, size });
  }

  finish() { return { commands: this.commands }; }
}

function createFakeDevice(limits) {
  let resolveLost = null;
  const lost = new Promise((resolve) => {
    resolveLost = resolve;
  });
  const device = {
    features: { has: () => false },
    limits,
    lost,
    destroyed: false,
    destroy() {
      this.destroyed = true;
      resolveLost({ reason: "destroyed", message: "stub destroy" });
    },
    queue: {
      writeBuffer(buffer, offset, data, dataOffset = 0, size = undefined) {
        const source = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset)
          : new Uint8Array(data).subarray(dataOffset, size === undefined ? undefined : dataOffset + size);
        buffer.data.set(source, offset);
      },
      writeTexture(destination, data, layout, size) {
        const texture = destination.texture;
        state.writes.push({ width: size.width, height: size.height, texture });
        const source = ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
        const bytesPerRow = layout.bytesPerRow ?? size.width * 4;
        for (let row = 0; row < size.height; row += 1) {
          const from = row * bytesPerRow;
          const to = row * texture.width * 4;
          texture.data.set(source.subarray(from, from + size.width * 4), to);
        }
      },
      submit(list) {
        state.submits += 1;
        for (const encoder of list) {
          for (const command of encoder.commands) executeCommand(command);
        }
      },
      onSubmittedWorkDone() {
        return new Promise((resolve) => {
          state.pendingSubmitted.push(resolve);
        });
      },
    },
    createSampler() { return { sampler: true }; },
    createTexture(descriptor) { return new FakeTexture(descriptor); },
    createBuffer(descriptor) { return new FakeBuffer(descriptor); },
    createShaderModule(descriptor) {
      const module = { code: descriptor.code };
      state.modules.push(module);
      return module;
    },
    createRenderPipeline(descriptor) {
      const pipeline = {
        descriptor,
        module: descriptor.vertex.module,
        getBindGroupLayout() { return { auto: true }; },
      };
      state.pipelines.push(pipeline);
      return pipeline;
    },
    createBindGroup(descriptor) { return { entries: descriptor.entries, layout: descriptor.layout }; },
    createCommandEncoder() { return new FakeCommandEncoder(); },
  };
  state.devices.push(device);
  return device;
}

const fakeGpu = {
  async requestAdapter() {
    return {
      features: { has: () => false },
      async requestDevice() {
        return createFakeDevice({ maxTextureDimension2D: 8192, maxBufferSize: 268435456, maxStorageBufferBindingSize: 134217728 });
      },
    };
  },
};

Object.defineProperty(globalThis, "navigator", {
  value: { gpu: fakeGpu },
  configurable: true,
  writable: true,
});

const entrySource = `
export { ZerOS as AccelMod } from "./ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel";
export { ZerOS as FontBytesMod } from "./ZerOS-PRO/Hardware/Gpu/Font/FontBytes";
export { ZerOS as TtfCheckMod } from "./ZerOS-PRO/Hardware/Gpu/Test/TtfCheck";
`;
const { outputFiles } = await build({
  stdin: {
    contents: entrySource,
    resolveDir: path.resolve(here, ".."),
    sourcefile: "g1-draw-atlas-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const Accel = module.AccelMod.Hardware.Gpu;
const { stageFontBytes } = module.FontBytesMod.Hardware.Gpu;
const { squareFontBytes, cjkFontBytes } = module.TtfCheckMod.Hardware.Gpu;
const { accel, resize, flushScreen, accelResourceSnapshot, accelDeviceSnapshot, setDeviceLimitOverride, destroyDevices, accelTransferSnapshot } = Accel;

const floatBits = (value) => {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, value, true);
  return new DataView(buffer).getBigUint64(0, true);
};
const pixel = async (x, y) => accel(48, floatBits(x), floatBits(y), 0n, 0n);

/* 1. 128x128 guest texture under a forced 64px effective limit (actual 8192). */
setDeviceLimitOverride({ maxTextureDimension2D: 64 });
resize(64, 64);
const textureBytes = new Uint8Array(128 * 128 * 4);
for (let y = 0; y < 128; y += 1) {
  for (let x = 0; x < 128; x += 1) {
    const at = (y * 128 + x) * 4;
    textureBytes[at] = x * 2;
    textureBytes[at + 1] = y * 2;
    textureBytes[at + 2] = 128;
    textureBytes[at + 3] = 255;
  }
}
stageFontBytes(textureBytes);
const textureId = await accel(46, floatBits(0), floatBits(128), floatBits(128), floatBits(0));
assert.equal(textureId, 1);
const quadBytes = new Uint8Array(4 * 24 + 6 * 4);
const quadView = new DataView(quadBytes.buffer);
const quad = [[0, 0, 0, 0], [64, 0, 1, 0], [64, 64, 1, 1], [0, 64, 0, 1]];
for (let index = 0; index < quad.length; index += 1) {
  const at = index * 24;
  quadView.setFloat32(at, quad[index][0], true);
  quadView.setFloat32(at + 4, quad[index][1], true);
  quadView.setFloat32(at + 8, 0, true);
  quadView.setFloat32(at + 12, quad[index][2], true);
  quadView.setFloat32(at + 16, quad[index][3], true);
  quadView.setUint8(at + 20, 255);
  quadView.setUint8(at + 21, 255);
  quadView.setUint8(at + 22, 255);
  quadView.setUint8(at + 23, 255);
}
const indices = [0, 1, 2, 0, 2, 3];
for (let index = 0; index < indices.length; index += 1) {
  quadView.setUint32(4 * 24 + index * 4, indices[index], true);
}
stageFontBytes(quadBytes);
await accel(47, floatBits(0), floatBits(0), floatBits(6 * 1048576 + 4), floatBits(textureId));
const tileWrites = state.writes.filter((write) => write.width === 64 && write.height === 64);
assert.equal(tileWrites.length, 4, "128x128 texture slices into four 64x64 tiles under a forced limit");
assert.equal(await pixel(31, 31), 0x7e7e80, "seam sample before tile boundary");
assert.equal(await pixel(32, 31), 0x827e80, "seam sample after tile boundary");
const deviceSnapshot = accelDeviceSnapshot();
assert.equal(deviceSnapshot.limits?.maxTextureDimension2D, 8192);
assert.equal(deviceSnapshot.effectiveLimits?.maxTextureDimension2D, 64);
assert.equal(deviceSnapshot.forcedLimits?.maxTextureDimension2D, 64);
setDeviceLimitOverride(null);
assert.equal(accelDeviceSnapshot().effectiveLimits?.maxTextureDimension2D, 8192);

/* 2. Resource generation, fence and deferred tile destroy. */
const beforeOverwriteResources = accelResourceSnapshot();
const solid = new Uint8Array(128 * 128 * 4);
for (let index = 0; index < solid.length; index += 4) {
  solid[index] = 255;
  solid[index + 1] = 255;
  solid[index + 2] = 0;
  solid[index + 3] = 255;
}
stageFontBytes(solid);
await accel(46, floatBits(0), floatBits(128), floatBits(128), floatBits(textureId));
stageFontBytes(quadBytes);
await accel(47, floatBits(0), floatBits(0), floatBits(6 * 1048576 + 4), floatBits(textureId));
assert.equal(await pixel(16, 16), 0xffff00);
const afterOverwrite = accelResourceSnapshot();
assert.equal(afterOverwrite.textureGeneration, beforeOverwriteResources.textureGeneration + 1);
assert.equal(afterOverwrite.drawFence, beforeOverwriteResources.drawFence + 1n);
assert.equal(afterOverwrite.retiredTilesPending, 4);
for (const resolve of state.pendingSubmitted.splice(0)) resolve();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(accelResourceSnapshot().retiredTilesPending, 0);
assert.equal(tileWrites.every((write) => write.texture.destroyed), true);

/* 3. Screen glyph atlas built once; >32 MiB font + >4096 scalars; CJK glyphs. */
resize(128, 64);
await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
await accel(5, floatBits(1), 0n, 0n, 0n);
await accel(6, floatBits(1), floatBits(1), floatBits(1), floatBits(1));
const submitsBeforeAtlas = state.submits;
const pipelineCountBefore = state.pipelines.length;
await accel(34, floatBits(0x41), floatBits(0), floatBits(0), floatBits(8));
await flushScreen();
assert.equal(state.pipelines.length - pipelineCountBefore, 1, "screen glyph atlas pipeline created once");
const atlasWrite = state.writes.find((write) => write.width === 475 && write.height === 7);
assert.ok(atlasWrite !== undefined, "5x7 font atlas uploaded as 475x7 texture");
const screenPipeline = state.pipelines[state.pipelines.length - 1];
assert.ok(screenPipeline.module.code.includes("textureSample"), "screen shader samples the glyph atlas");
assert.ok(state.submits > submitsBeforeAtlas, "screen glyph batch reaches a GPU submit");

await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
await accel(5, floatBits(1), 0n, 0n, 0n);
await accel(6, floatBits(1), floatBits(1), floatBits(1), floatBits(1));
const baseFont = squareFontBytes();
const bigLength = 32 * 1024 * 1024 + 4096;
const bigFont = new Uint8Array(bigLength);
bigFont.set(baseFont, 0);
stageFontBytes(bigFont);
const face = await accel(40, floatBits(0), floatBits(bigLength), floatBits(8), 0n);
assert.ok(face >= 1, ">32 MiB font face opens");
await accel(41, floatBits(face), floatBits(0), floatBits(0), 0n);
const scalarCount = 4097;
const scalars = new Uint8Array(scalarCount * 4);
for (let index = 0; index < scalarCount; index += 1) scalars[index * 4] = 0x41;
stageFontBytes(scalars);
const submitsBeforeFontDraw = state.submits;
await accel(42, floatBits(0), floatBits(scalarCount), 0n, 0n);
await flushScreen();
assert.ok(state.submits > submitsBeforeFontDraw, ">4096 scalar FontDraw submits one screen batch");

await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
await accel(5, floatBits(1), 0n, 0n, 0n);
stageFontBytes(cjkFontBytes());
const cjkFace = await accel(40, floatBits(0), floatBits(cjkFontBytes().length), floatBits(8), 0n);
assert.ok(cjkFace >= 1, "CJK test font face opens");
await accel(41, floatBits(cjkFace), floatBits(0), floatBits(0), 0n);
const cjkScalars = new Uint8Array(8);
new DataView(cjkScalars.buffer).setUint32(0, 0x4e2d, true);
new DataView(cjkScalars.buffer).setUint32(4, 0x6587, true);
stageFontBytes(cjkScalars);
await accel(42, floatBits(0), floatBits(2), 0n, 0n);
await flushScreen();

/* 4. Real device.lost promise resolution and lazy rebuild. */
const transferBefore = accelTransferSnapshot();
assert.equal(transferBefore.readbackOps >= 3, true, "explicit pixel samples are counted separately");
const drawBefore = accelDeviceSnapshot();
assert.equal(drawBefore.deviceAvailable, true);
const drawLost = await destroyDevices();
assert.equal(drawLost.drawLost?.reason, "destroyed");
const drawAfter = accelDeviceSnapshot();
assert.equal(drawAfter.deviceAvailable, false);
assert.equal(drawAfter.deviceLostCount, 1);
assert.equal(drawAfter.deviceLostPromiseCount >= 1, true);
assert.equal(state.devices[0].destroyed, true);

resize(8, 8);
await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
await accel(5, floatBits(1), 0n, 0n, 0n);
await accel(6, floatBits(1), floatBits(1), floatBits(1), floatBits(1));
const whiteBytes = new Uint8Array([255, 255, 255, 255]);
stageFontBytes(whiteBytes);
const whiteTexture = await accel(46, floatBits(0), floatBits(1), floatBits(1), floatBits(0));
const solidQuad = new Uint8Array(3 * 24 + 3 * 4);
const solidView = new DataView(solidQuad.buffer);
const tri = [[0, 0, 0, 0], [8, 0, 1, 0], [0, 8, 0, 1]];
for (let index = 0; index < tri.length; index += 1) {
  const at = index * 24;
  solidView.setFloat32(at, tri[index][0], true);
  solidView.setFloat32(at + 4, tri[index][1], true);
  solidView.setFloat32(at + 8, 0, true);
  solidView.setFloat32(at + 12, tri[index][2], true);
  solidView.setFloat32(at + 16, tri[index][3], true);
  solidView.setUint8(at + 20, 255);
  solidView.setUint8(at + 21, 0);
  solidView.setUint8(at + 22, 0);
  solidView.setUint8(at + 23, 255);
}
for (let index = 0; index < 3; index += 1) solidView.setUint32(3 * 24 + index * 4, index, true);
stageFontBytes(solidQuad);
await accel(47, floatBits(0), floatBits(0), floatBits(1048576 * 3 + 3), floatBits(whiteTexture));
assert.equal(await pixel(1, 1), 0xff0000, "pixel recovers on the lazily rebuilt device");
const rebuilt = accelDeviceSnapshot();
assert.equal(rebuilt.deviceAvailable, true);
assert.equal(rebuilt.deviceCreateCount, 2);
assert.equal(state.devices.length, 2);

console.log("g1-draw-atlas-resource: forced-limit texture slicing, atlas, >32MiB font/>4096 glyphs, CJK, fence/generation and device.lost rebuild verified");
