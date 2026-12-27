/**
 * G1 WebGPU draw path test: bundle the real WebGpuAccel.ts against a small
 * deterministic WebGPU device stub and exercise guest ZGP2 texture upload
 * (op 46), indexed triangle draw (op 47) and explicit pixel readback (op 48).
 * The stub rasterizes the documented ZGP2 vertex/texture format in JS and
 * serves copyTextureToBuffer, so the real JS-side WebGPU command schedule,
 * bind groups, texture row padding and pixel readback path are exercised
 * without a browser; real hardware acceptance still needs an external WebGPU
 * environment.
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
  modules: [],
  pipelines: [],
  textures: [],
  buffers: [],
  submits: 0,
  reads: 0,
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

function rasterizeTriangles(pass, target) {
  const vertices = pass.vertexBuffer?.data;
  const indices = pass.indexBuffer?.data;
  if (vertices === undefined || indices === undefined) {
    return;
  }
  const textureEntry = pass.bindGroup?.entries.find((entry) => entry.binding === 1);
  const sampled = textureEntry?.resource?.texture;
  if (sampled === undefined) {
    return;
  }
  const instanceData = pass.instanceBuffer?.data;
  const instanceCount = instanceData === undefined ? 1 : pass.instanceCount;
  const vertexView = new DataView(vertices.buffer, vertices.byteOffset, vertices.byteLength);
  const indexView = new DataView(indices.buffer, indices.byteOffset, indices.byteLength);
  const instanceView = instanceData === undefined
    ? null
    : new DataView(instanceData.buffer, instanceData.byteOffset, instanceData.byteLength);
  for (let instance = 0; instance < instanceCount; instance += 1) {
    let ox = 0;
    let oy = 0;
    let sx = 1;
    let sy = 1;
    let tr = 1;
    let tg = 1;
    let tb = 1;
    let ta = 1;
    if (instanceView !== null) {
      const at = instance * 24;
      ox = instanceView.getFloat32(at, true);
      oy = instanceView.getFloat32(at + 4, true);
      sx = instanceView.getFloat32(at + 8, true);
      sy = instanceView.getFloat32(at + 12, true);
      tr = instanceData[at + 16] / 255;
      tg = instanceData[at + 17] / 255;
      tb = instanceData[at + 18] / 255;
      ta = instanceData[at + 19] / 255;
    }
    const vertex = (index) => {
      const at = index * 24;
      return {
        x: vertexView.getFloat32(at, true) * sx + ox,
        y: vertexView.getFloat32(at + 4, true) * sy + oy,
        u: vertexView.getFloat32(at + 12, true),
        v: vertexView.getFloat32(at + 16, true),
        r: (vertices[at + 20] / 255) * tr,
        g: (vertices[at + 21] / 255) * tg,
        b: (vertices[at + 22] / 255) * tb,
        a: (vertices[at + 23] / 255) * ta,
      };
    };
    for (let base = 0; base < pass.indexCount; base += 3) {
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
          const texX = Math.min(sampled.width - 1, Math.floor(u * sampled.width));
          const texY = Math.min(sampled.height - 1, Math.floor(v * sampled.height));
          const texel = (texY * sampled.width + texX) * 4;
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
      for (let index = 0; index < target.data.length; index += 4) {
        target.data.set(rgba, index);
      }
    }
    const stride = command.pipeline?.descriptor?.vertex?.buffers?.[0]?.arrayStride;
    if (stride === 24) {
      rasterizeTriangles(command, target);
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

class FakeCommandEncoder {
  constructor() {
    this.commands = [];
  }

  beginRenderPass(descriptor) {
    const commands = this.commands;
    const command = {
      kind: "render",
      descriptor,
      pipeline: null,
      bindGroup: null,
      vertexBuffer: null,
      instanceBuffer: null,
      indexBuffer: null,
      indexCount: 0,
      instanceCount: 1,
    };
    return {
      setPipeline(pipeline) { command.pipeline = pipeline; },
      setBindGroup(index, group) { command.bindGroup = group; },
      setViewport() {},
      setVertexBuffer(index, buffer) {
        if (index === 0) {
          command.vertexBuffer = buffer;
        } else {
          command.instanceBuffer = buffer;
        }
      },
      setIndexBuffer(buffer) { command.indexBuffer = buffer; },
      draw() {},
      drawIndexed(count, instanceCount = 1) {
        command.indexCount = count;
        command.instanceCount = instanceCount;
      },
      end() { commands.push(command); },
    };
  }

  copyTextureToBuffer(source, destination, size) {
    this.commands.push({ kind: "copyTexture", source, destination, size });
  }

  copyTextureToTexture(source, destination, size) {
    const from = source.texture;
    const to = destination.texture;
    for (let row = 0; row < size.height; row += 1) {
      const sourceAt = ((source.origin?.y ?? 0) + row) * from.width * 4;
      const targetAt = ((destination.origin?.y ?? 0) + row) * to.width * 4;
      to.data.set(from.data.subarray(sourceAt, sourceAt + size.width * 4), targetAt);
    }
  }

  finish() {
    return { commands: this.commands };
  }
}

let resolveLost = null;
const lostPromise = new Promise((resolve) => {
  resolveLost = resolve;
});
const fakeDevice = {
  features: { has: () => false },
  limits: { maxTextureDimension2D: 8192, maxBufferSize: 268435456 },
  lost: lostPromise,
  queue: {
    writeBuffer(buffer, offset, data, dataOffset = 0, size = undefined) {
      const source = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset)
        : new Uint8Array(data).subarray(dataOffset, size === undefined ? undefined : dataOffset + size);
      buffer.data.set(source, offset);
    },
    writeTexture(destination, data, layout, size) {
      const texture = destination.texture;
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
    async onSubmittedWorkDone() {},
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
  createBindGroup(descriptor) {
    return { entries: descriptor.entries, layout: descriptor.layout };
  },
  createCommandEncoder() {
    return new FakeCommandEncoder();
  },
};

let requestedDevice = 0;
const fakeGpu = {
  async requestAdapter() {
    return {
      features: { has: () => false },
      async requestDevice() {
        requestedDevice += 1;
        if (requestedDevice === 1) {
          return fakeDevice;
        }
        return { ...fakeDevice, lost: new Promise(() => {}) };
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
const { accel, resize } = module.Accel.Hardware.Gpu;
const { stageFontBytes } = module.Font.Hardware.Gpu;
resize(640, 480);

const floatBits = (value) => {
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setFloat64(0, value, true);
  return new DataView(buffer).getBigUint64(0, true);
};

/* 2x2 texture: TL red, TR green, BL blue, BR white. */
const rgba = new Uint8Array([
  255, 0, 0, 255, 0, 255, 0, 255,
  0, 0, 255, 255, 255, 255, 255, 255,
]);
stageFontBytes(rgba);
const textureId = await accel(46, floatBits(0), floatBits(2), floatBits(2), floatBits(0));
assert.equal(textureId, 1, "texture upload creates a new texture id");

const vertexBuffer = new ArrayBuffer(3 * 24);
const vertexView = new DataView(vertexBuffer);
const list = [
  [4, 4, 0, 0],
  [60, 4, 1, 0],
  [4, 60, 0, 1],
];
for (let index = 0; index < 3; index += 1) {
  const at = index * 24;
  const item = list[index];
  vertexView.setFloat32(at, item[0], true);
  vertexView.setFloat32(at + 4, item[1], true);
  vertexView.setFloat32(at + 8, 0, true);
  vertexView.setFloat32(at + 12, item[2], true);
  vertexView.setFloat32(at + 16, item[3], true);
  vertexView.setUint8(at + 20, 255);
  vertexView.setUint8(at + 21, 255);
  vertexView.setUint8(at + 22, 255);
  vertexView.setUint8(at + 23, 255);
}
const indices = new Uint32Array([0, 1, 2]);
const drawBytes = new Uint8Array(vertexBuffer.byteLength + indices.byteLength);
drawBytes.set(new Uint8Array(vertexBuffer), 0);
drawBytes.set(new Uint8Array(indices.buffer), vertexBuffer.byteLength);
stageFontBytes(drawBytes);
assert.equal(
  await accel(47, floatBits(0), floatBits(0), floatBits(1048576 * 3 + 3), floatBits(textureId)),
  0,
  "indexed triangle draw returns zero",
);

const pixel = async (x, y) => accel(48, floatBits(x), floatBits(y), 0n, 0n);
assert.equal(await pixel(10, 10), 0xff0000, "TL texel is sampled at left/top");
assert.equal(await pixel(50, 10), 0x00ff00, "TR texel is sampled at right/top");
assert.equal(await pixel(10, 50), 0x0000ff, "BL texel is sampled at left/bottom");
assert.equal(await pixel(50, 50), 0x000000, "outside the triangle stays the cleared color");

/* The ZGP2 triangle pipeline is a dedicated 24-byte indexed pipeline. */
const trianglePipeline = state.pipelines.find((item) => item.descriptor.vertex?.buffers?.[0]?.arrayStride === 24);
assert.ok(trianglePipeline !== undefined, "ZGP2 triangle pipeline was created");
assert.equal(trianglePipeline.descriptor.primitive.topology, "triangle-list");
assert.equal(trianglePipeline.descriptor.vertex.buffers[0].attributes.length, 3);
assert.equal(trianglePipeline.descriptor.vertex.buffers[0].attributes[2].format, "unorm8x4");
assert.ok(trianglePipeline.module.code.includes("@vertex fn vs"));
assert.ok(trianglePipeline.module.code.includes("@fragment fn fs"));
assert.ok(trianglePipeline.module.code.includes("textureSample"));
assert.ok(trianglePipeline.module.code.includes("i.color * sampled"));
assert.equal(
  (trianglePipeline.module.code.match(/\{/g) ?? []).length,
  (trianglePipeline.module.code.match(/\}/g) ?? []).length,
);

/* Overwriting the same texture id refreshes cached GPU texture. */
const green = new Uint8Array([0, 255, 0, 255]);
stageFontBytes(green);
assert.equal(await accel(46, floatBits(0), floatBits(1), floatBits(1), floatBits(textureId)), textureId);
const overwriteBuffer = new ArrayBuffer(3 * 24);
const overwriteView = new DataView(overwriteBuffer);
const overwriteList = [
  [4, 4, 0, 0],
  [100, 4, 1, 0],
  [4, 100, 0, 1],
];
for (let index = 0; index < 3; index += 1) {
  const at = index * 24;
  overwriteView.setFloat32(at, overwriteList[index][0], true);
  overwriteView.setFloat32(at + 4, overwriteList[index][1], true);
  overwriteView.setFloat32(at + 8, 0, true);
  overwriteView.setFloat32(at + 12, overwriteList[index][2], true);
  overwriteView.setFloat32(at + 16, overwriteList[index][3], true);
  overwriteView.setUint8(at + 20, 255);
  overwriteView.setUint8(at + 21, 255);
  overwriteView.setUint8(at + 22, 255);
  overwriteView.setUint8(at + 23, 255);
}
const overwriteIndices = new Uint32Array([0, 1, 2]);
const overwriteBytes = new Uint8Array(overwriteBuffer.byteLength + overwriteIndices.byteLength);
overwriteBytes.set(new Uint8Array(overwriteBuffer), 0);
overwriteBytes.set(new Uint8Array(overwriteIndices.buffer), overwriteBuffer.byteLength);
stageFontBytes(overwriteBytes);
assert.equal(
  await accel(47, floatBits(0), floatBits(0), floatBits(1048576 * 3 + 3), floatBits(textureId)),
  0,
);
assert.equal(await pixel(10, 10), 0x00ff00, "overwritten texture id is sampled by later draw");

/* textureId 0 uses the white texture multiplied by vertex RGB. */
const solidBuffer = new ArrayBuffer(3 * 24);
const solidView = new DataView(solidBuffer);
const solidList = [
  [4, 4, 0, 0, 255, 128, 0, 255],
  [100, 4, 1, 0, 255, 128, 0, 255],
  [4, 100, 0, 1, 255, 128, 0, 255],
];
for (let index = 0; index < 3; index += 1) {
  const at = index * 24;
  solidView.setFloat32(at, solidList[index][0], true);
  solidView.setFloat32(at + 4, solidList[index][1], true);
  solidView.setFloat32(at + 8, 0, true);
  solidView.setFloat32(at + 12, solidList[index][2], true);
  solidView.setFloat32(at + 16, solidList[index][3], true);
  solidView.setUint8(at + 20, solidList[index][4]);
  solidView.setUint8(at + 21, solidList[index][5]);
  solidView.setUint8(at + 22, solidList[index][6]);
  solidView.setUint8(at + 23, solidList[index][7]);
}
const solidIndices = new Uint32Array([0, 1, 2]);
const solidBytes = new Uint8Array(solidBuffer.byteLength + solidIndices.byteLength);
solidBytes.set(new Uint8Array(solidBuffer), 0);
solidBytes.set(new Uint8Array(solidIndices.buffer), solidBuffer.byteLength);
stageFontBytes(solidBytes);
assert.equal(
  await accel(47, floatBits(0), floatBits(0), floatBits(1048576 * 3 + 3), floatBits(0)),
  0,
);
assert.equal(await pixel(20, 20), 0xff8000, "texture id 0 uses vertex color with white texture");

/* Instanced draw: clear first, then two instances of a white triangle tinted red and blue. */
await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
await accel(5, floatBits(1), floatBits(0), floatBits(0), floatBits(0));
const instancedBytes = new Uint8Array(3 * 24 + 3 * 4 + 2 * 24);
const instancedView = new DataView(instancedBytes.buffer);
const localVertices = [[0, 0], [20, 0], [0, 20]];
for (let index = 0; index < localVertices.length; index += 1) {
  const at = index * 24;
  instancedView.setFloat32(at, localVertices[index][0], true);
  instancedView.setFloat32(at + 4, localVertices[index][1], true);
  instancedView.setFloat32(at + 8, 0, true);
  instancedView.setFloat32(at + 12, 0, true);
  instancedView.setFloat32(at + 16, 0, true);
  instancedView.setUint8(at + 20, 255);
  instancedView.setUint8(at + 21, 255);
  instancedView.setUint8(at + 22, 255);
  instancedView.setUint8(at + 23, 255);
}
const instancedIndexAt = 3 * 24;
instancedView.setUint32(instancedIndexAt, 0, true);
instancedView.setUint32(instancedIndexAt + 4, 1, true);
instancedView.setUint32(instancedIndexAt + 8, 2, true);
const instanceAt = instancedIndexAt + 12;
const instances = [
  { x: 4, y: 4, sx: 1, sy: 1, rgba: [255, 0, 0, 255] },
  { x: 30, y: 4, sx: 1, sy: 1, rgba: [0, 0, 255, 255] },
];
for (let index = 0; index < instances.length; index += 1) {
  const at = instanceAt + index * 24;
  const item = instances[index];
  instancedView.setFloat32(at, item.x, true);
  instancedView.setFloat32(at + 4, item.y, true);
  instancedView.setFloat32(at + 8, item.sx, true);
  instancedView.setFloat32(at + 12, item.sy, true);
  instancedView.setUint8(at + 16, item.rgba[0]);
  instancedView.setUint8(at + 17, item.rgba[1]);
  instancedView.setUint8(at + 18, item.rgba[2]);
  instancedView.setUint8(at + 19, item.rgba[3]);
}
stageFontBytes(instancedBytes);
assert.equal(
  await accel(
    49,
    floatBits(0),
    floatBits(0),
    floatBits(1048576 * 3 + 3),
    floatBits(1048576 * 2 + 0),
  ),
  0,
);
assert.equal(await pixel(10, 10), 0xff0000, "first instance is red");
assert.equal(await pixel(35, 10), 0x0000ff, "second instance is blue");
assert.equal(await pixel(27, 10), 0x000000, "pixels between instances stay empty");
const instancedPipeline = state.pipelines.find(
  (item) => item.descriptor.vertex?.buffers?.[1]?.stepMode === "instance",
);
assert.ok(instancedPipeline !== undefined, "instanced pipeline was created");
assert.equal(instancedPipeline.descriptor.vertex.buffers[1].arrayStride, 24);
assert.ok(instancedPipeline.module.code.includes("inst.transform.z"));
assert.ok(instancedPipeline.module.code.includes("v.color * inst.tint"));

/* Device loss invalidates GPU resources; the next call rebuilds on demand. */
const texturesBeforeLoss = state.textures.length;
resolveLost({ reason: "destroyed" });
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(await pixel(20, 20), 0x000000, "a lost and recreated color target is empty until redrawn");
assert.ok(state.textures.length > texturesBeforeLoss, "device loss drops cached GPU textures and recreates them");
stageFontBytes(solidBytes);
assert.equal(
  await accel(47, floatBits(0), floatBits(0), floatBits(1048576 * 3 + 3), floatBits(0)),
  0,
);
assert.equal(await pixel(20, 20), 0xff8000, "draw and readback recover after device loss");

assert.ok(state.reads >= 7, "explicit pixel readbacks use copyTextureToBuffer");
assert.ok(state.buffers.some((buffer) => buffer.destroyed), "per-draw vertex/index buffers are destroyed");
assert.ok(state.textures.some((texture) => texture.destroyed), "overwritten GPU texture is destroyed");

console.log("webgpu-draw: texture upload, indexed triangles, overwrite refresh and pixel readback verified");
