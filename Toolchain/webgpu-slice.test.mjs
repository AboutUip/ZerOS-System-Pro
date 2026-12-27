/**
 * G1 logical texture slicing test: with a WebGPU device limit of 64, a 128x128
 * guest texture uploads as 4 physical 64x64 tiles. The real WebGpuAccel clips
 * triangles against each tile's UV rectangle, remaps UVs to tile-local space
 * and draws all tiles into one render pass. Old tile textures are retired only
 * after queue.onSubmittedWorkDone reports the previously submitted work done.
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
  textures: [],
  buffers: [],
  writes: [],
  pendingSubmitted: [],
  submits: 0,
  reads: 0,
};

class FakeTexture {
  constructor(descriptor) {
    this.width = descriptor.size.width;
    this.height = descriptor.size.height;
    this.format = descriptor.format;
    this.data = new Uint8Array(this.width * this.height * 4);
    this.written = false;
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
    this.data = new Uint8Array(this.size);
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

function edges(ax, ay, bx, by, px, py) {
  return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
}

function rasterizeDraw(draw, target) {
  const vertices = draw.vertexBuffer?.data;
  const indices = draw.indexBuffer?.data;
  if (vertices === undefined || indices === undefined) {
    return;
  }
  const textureEntry = draw.bindGroup?.entries.find((entry) => entry.binding === 1);
  const sampled = textureEntry?.resource?.texture;
  if (sampled === undefined) {
    return;
  }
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
    const area = edges(v0.x, v0.y, v1.x, v1.y, v2.x, v2.y);
    if (Math.abs(area) < 1e-9) {
      continue;
    }
    const left = Math.max(0, Math.floor(Math.min(v0.x, v1.x, v2.x)));
    const top = Math.max(0, Math.floor(Math.min(v0.y, v1.y, v2.y)));
    const right = Math.min(target.width, Math.ceil(Math.max(v0.x, v1.x, v2.x)));
    const bottom = Math.min(target.height, Math.ceil(Math.max(v0.y, v1.y, v2.y)));
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) {
        const px = column + 0.5;
        const py = row + 0.5;
        const w0 = edges(v1.x, v1.y, v2.x, v2.y, px, py) / area;
        const w1 = edges(v2.x, v2.y, v0.x, v0.y, px, py) / area;
        const w2 = edges(v0.x, v0.y, v1.x, v1.y, px, py) / area;
        if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) {
          continue;
        }
        const u = clamp01(v0.u * w0 + v1.u * w1 + v2.u * w2);
        const v = clamp01(v0.v * w0 + v1.v * w1 + v2.v * w2);
        const tx = Math.min(sampled.width - 1, Math.floor(u * sampled.width));
        const ty = Math.min(sampled.height - 1, Math.floor(v * sampled.height));
        const texel = (ty * sampled.width + tx) * 4;
        const cr = v0.r * w0 + v1.r * w1 + v2.r * w2;
        const cg = v0.g * w0 + v1.g * w1 + v2.g * w2;
        const cb = v0.b * w0 + v1.b * w1 + v2.b * w2;
        const ca = v0.a * w0 + v1.a * w1 + v2.a * w2;
        const sr = cr * (sampled.data[texel] / 255);
        const sg = cg * (sampled.data[texel + 1] / 255);
        const sb = cb * (sampled.data[texel + 2] / 255);
        const sa = ca * (sampled.data[texel + 3] / 255);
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
      const rgba = [
        encodeColor(value.r),
        encodeColor(value.g),
        encodeColor(value.b),
        encodeColor(value.a),
      ];
      for (let index = 0; index < target.data.length; index += 1) {
        target.data[index] = rgba[index % 4] ?? 0;
      }
    }
    for (const draw of command.draws) {
      const stride = draw.pipeline?.descriptor?.vertex?.buffers?.[0]?.arrayStride;
      if (stride === 24) {
        rasterizeDraw(draw, target);
      }
    }
    return;
  }
  if (command.kind === "copyTexture") {
    state.reads += 1;
    const source = command.source.texture;
    const origin = command.source.origin ?? { x: 0, y: 0 };
    for (let row = 0; row < command.size.height; row += 1) {
      const from = ((origin.y + row) * source.width + origin.x) * 4;
      const to = row * command.destination.bytesPerRow;
      command.destination.buffer.data.set(
        source.data.subarray(from, from + command.size.width * 4),
        to,
      );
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

  end() {
    this.commands.push(this.command);
  }
}

class FakeCommandEncoder {
  constructor() {
    this.commands = [];
  }

  beginRenderPass(descriptor) {
    const command = { kind: "render", descriptor, draws: [] };
    return new FakeRenderPass(descriptor, command, this.commands);
  }

  copyTextureToBuffer(source, destination, size) {
    this.commands.push({ kind: "copyTexture", source, destination, size });
  }

  copyTextureToTexture() {}

  finish() {
    return { commands: this.commands };
  }
}

const fakeDevice = {
  features: { has: () => false },
  limits: { maxTextureDimension2D: 64, maxBufferSize: 268435456 },
  lost: new Promise(() => {}),
  queue: {
    writeBuffer(buffer, offset, data, dataOffset = 0, size = undefined) {
      const source = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset)
        : new Uint8Array(data).subarray(dataOffset, size === undefined ? undefined : dataOffset + size);
      buffer.data.set(source, offset);
    },
    writeTexture(destination, data, layout, size) {
      const texture = destination.texture;
      texture.written = true;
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
        for (const command of encoder.commands) {
          executeCommand(command);
        }
      }
    },
    onSubmittedWorkDone() {
      return new Promise((resolve) => {
        state.pendingSubmitted.push(resolve);
      });
    },
  },
  createSampler() {
    return { sampler: true };
  },
  createTexture(descriptor) {
    return new FakeTexture(descriptor);
  },
  createBuffer(descriptor) {
    return new FakeBuffer(descriptor);
  },
  createShaderModule(descriptor) {
    return { code: descriptor.code };
  },
  createRenderPipeline(descriptor) {
    return {
      descriptor,
      module: descriptor.vertex.module,
      getBindGroupLayout() { return { auto: true }; },
    };
  },
  createBindGroup(descriptor) {
    return { entries: descriptor.entries, layout: descriptor.layout };
  },
  createCommandEncoder() {
    return new FakeCommandEncoder();
  },
  createQuerySet() {
    return { destroy() {} };
  },
};

const fakeGpu = {
  async requestAdapter() {
    return {
      features: { has: () => false },
      async requestDevice() {
        return fakeDevice;
      },
    };
  },
};

Object.defineProperty(globalThis, "navigator", {
  value: { gpu: fakeGpu },
  configurable: true,
  writable: true,
});

const accelPath = path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts");
const fontPath = path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Font/FontBytes.ts");
const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Accel } from ${JSON.stringify(accelPath)};\nexport { ZerOS as Font } from ${JSON.stringify(fontPath)};\n`,
    resolveDir: here,
    loader: "js",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { accel, resize, accelResourceSnapshot } = module.Accel.Hardware.Gpu;
const { stageFontBytes } = module.Font.Hardware.Gpu;
resize(64, 64);

const floatBits = (value) => {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, value, true);
  return new DataView(buffer).getBigUint64(0, true);
};

/* 128x128 RGBA8 texture: TL red, TR green, BL blue, BR white. */
const textureBytes = new Uint8Array(128 * 128 * 4);
for (let y = 0; y < 128; y += 1) {
  for (let x = 0; x < 128; x += 1) {
    const at = (y * 128 + x) * 4;
    const top = y < 64;
    const left = x < 64;
    if (top && left) {
      textureBytes[at] = 255;
    } else if (top && !left) {
      textureBytes[at + 1] = 255;
    } else if (!top && left) {
      textureBytes[at + 2] = 255;
    } else {
      textureBytes[at] = 255;
      textureBytes[at + 1] = 255;
      textureBytes[at + 2] = 255;
    }
    textureBytes[at + 3] = 255;
  }
}
stageFontBytes(textureBytes);
const textureId = await accel(46, floatBits(0), floatBits(128), floatBits(128), floatBits(0));
assert.equal(textureId, 1);

/* Full-screen quad (screen 4..60 inside a 64x64 target), UV 0..1. */
const quad = [
  [4, 4, 0, 0],
  [60, 4, 1, 0],
  [60, 60, 1, 1],
  [4, 60, 0, 1],
];
const quadBytes = new Uint8Array(4 * 24 + 6 * 4);
const quadView = new DataView(quadBytes.buffer);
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
const quadIndices = [0, 1, 2, 0, 2, 3];
for (let index = 0; index < quadIndices.length; index += 1) {
  quadView.setUint32(4 * 24 + index * 4, quadIndices[index], true);
}
stageFontBytes(quadBytes);
assert.equal(
  await accel(47, floatBits(0), floatBits(0), floatBits(1048576 * 6 + 4), floatBits(textureId)),
  0,
);

const tileWrites = state.writes.filter((write) => write.width === 64 && write.height === 64);
assert.equal(tileWrites.length, 4, "128x128 texture is sliced into four 64x64 physical tiles");
const firstTileTextures = tileWrites.map((write) => write.texture);

const pixel = async (x, y) => accel(48, floatBits(x), floatBits(y), 0n, 0n);
assert.equal(await pixel(16, 16), 0xff0000, "top-left tile is red");
assert.equal(await pixel(48, 16), 0x00ff00, "top-right tile is green");
assert.equal(await pixel(16, 48), 0x0000ff, "bottom-left tile is blue");
assert.equal(await pixel(48, 48), 0xffffff, "bottom-right tile is white");
assert.deepEqual(accelResourceSnapshot(), {
  textureCount: 1,
  textureBytes: 128 * 128 * 4,
  textureGeneration: 1,
  evictedTextures: 0,
  maxTextureEntries: 256,
  maxTextureBytes: 64 * 1024 * 1024,
  retiredTilesPending: 0,
  submitCount: 1,
  drawFence: 1n,
});

/* Let the first draw's submitted-work callbacks finish, then overwrite the texture. */
for (const resolve of state.pendingSubmitted.splice(0)) {
  resolve();
}
await new Promise((resolve) => setTimeout(resolve, 0));

const solid = new Uint8Array(128 * 128 * 4);
for (let index = 0; index < solid.length; index += 4) {
  solid[index] = 255;
  solid[index + 1] = 255;
  solid[index + 2] = 0;
  solid[index + 3] = 255;
}
stageFontBytes(solid);
assert.equal(await accel(46, floatBits(0), floatBits(128), floatBits(128), floatBits(textureId)), textureId);
stageFontBytes(quadBytes);
assert.equal(
  await accel(47, floatBits(0), floatBits(0), floatBits(1048576 * 6 + 4), floatBits(textureId)),
  0,
);
assert.equal(await pixel(16, 16), 0xffff00, "overwritten texture uses rebuilt tiles");
assert.ok(
  firstTileTextures.every((texture) => !texture.destroyed),
  "old tile textures are not destroyed before submitted work completes",
);
assert.equal(accelResourceSnapshot().textureGeneration, 2, "texture overwrite advances resource generation");
assert.equal(accelResourceSnapshot().drawFence, 2n, "each ZGP2 draw advances the draw fence");
assert.equal(accelResourceSnapshot().retiredTilesPending, 4, "old tiles are tracked as retired until the fence completes");
for (const resolve of state.pendingSubmitted.splice(0)) {
  resolve();
}
await new Promise((resolve) => setTimeout(resolve, 0));
assert.ok(
  firstTileTextures.every((texture) => texture.destroyed),
  "old tile textures are destroyed after submitted work completes",
);
assert.equal(accelResourceSnapshot().retiredTilesPending, 0, "retired tile count drains after the fence");

console.log("webgpu-slice: 128x128 guest texture sliced into 4 tiles, clipped/remapped draws and deferred tile destroy verified");
