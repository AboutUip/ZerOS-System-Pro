/**
 * W36 G1 compute logical slicing + compute device generation/fence test.
 *
 * Bundles the real WebGpuAccel.ts against a deterministic WebGPU stub whose
 * storage binding / buffer limits are far below the 100-element workload:
 * both dispatch and reduce must slice into logical chunks (<= 16 elements),
 * execute the real WGSL pipeline per chunk, combine partial reductions, keep
 * one fence per call and destroy every transient buffer/query set. Also
 * exercises the acceptance limit override, device snapshot and real
 * device.lost promise resolution/rebuild through destroyDevices().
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

const gpuState = {
  devices: [],
  modules: [],
  buffers: [],
  querySets: [],
  dispatches: [],
  timestampSupport: true,
};

class FakeBuffer {
  constructor(descriptor) {
    this.size = descriptor.size;
    this.usage = descriptor.usage;
    this.data = new Uint8Array(descriptor.size);
    this.destroyed = false;
    this.mapped = false;
    gpuState.buffers.push(this);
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

function bufferOF(entries, binding) {
  const entry = entries.find((item) => item.binding === binding);
  if (entry === undefined) {
    throw new Error(`binding ${String(binding)} missing`);
  }
  const buffer = entry.resource.buffer;
  if (!(buffer instanceof FakeBuffer)) {
    throw new Error(`binding ${String(binding)} is not a buffer`);
  }
  return buffer;
}

function executeCompute(pipeline, bindGroup, workgroups, timestampWrites) {
  const code = pipeline.module.code;
  const isReduce = code.includes("atomicAdd");
  const params = bufferOF(bindGroup.entries, isReduce ? 2 : 3);
  const paramsView = new DataView(params.data.buffer);
  const n = paramsView.getUint32(0, true);
  const op = paramsView.getUint32(4, true);
  gpuState.dispatches.push({ kind: isReduce ? "reduce" : "dispatch", n, op, workgroups, workgroupSize: 64 });
  if (isReduce) {
    const src = bufferOF(bindGroup.entries, 0);
    const dst = bufferOF(bindGroup.entries, 1);
    const srcView = new DataView(src.data.buffer);
    const dstView = new DataView(dst.data.buffer);
    let acc = dstView.getUint32(0, true);
    for (let index = 0; index < n; index += 1) {
      const value = srcView.getUint32(index * 4, true);
      if (op === 0) acc = (acc + value) >>> 0;
      else if (op === 1) acc = Math.min(acc, value);
      else if (op === 2) acc = Math.max(acc, value);
      else acc = (acc ^ value) >>> 0;
    }
    dstView.setUint32(0, acc, true);
  } else {
    const left = bufferOF(bindGroup.entries, 0);
    const right = bufferOF(bindGroup.entries, 1);
    const dst = bufferOF(bindGroup.entries, 2);
    const leftView = new DataView(left.data.buffer);
    const rightView = new DataView(right.data.buffer);
    const dstView = new DataView(dst.data.buffer);
    for (let index = 0; index < n; index += 1) {
      const a = leftView.getUint32(index * 4, true);
      const b = rightView.getUint32(index * 4, true);
      let value = 0;
      if (op === 0) value = (a + b) >>> 0;
      else if (op === 1) value = (a - b) >>> 0;
      else if (op === 2) value = Math.imul(a, b) >>> 0;
      else value = (a ^ b) >>> 0;
      dstView.setUint32(index * 4, value, true);
    }
  }
  if (timestampWrites !== undefined) {
    const querySet = timestampWrites.querySet;
    querySet.values[timestampWrites.beginningOfPassWriteIndex] = 100000n;
    querySet.values[timestampWrites.endOfPassWriteIndex] = 100000n + BigInt(Math.max(1, n)) * 5n;
  }
}

class FakeCommandEncoder {
  constructor() {
    this.commands = [];
  }

  beginComputePass(descriptor) {
    const commands = this.commands;
    const command = {
      kind: "compute",
      pipeline: null,
      bindGroup: null,
      workgroups: 0,
      timestampWrites: descriptor?.timestampWrites,
    };
    return {
      setPipeline(pipeline) { command.pipeline = pipeline; },
      setBindGroup(index, group) { command.bindGroup = group; },
      dispatchWorkgroups(x) { command.workgroups = x; },
      end() { commands.push(command); },
    };
  }

  resolveQuerySet(querySet, firstQuery, queryCount, destination, offset) {
    this.commands.push({ kind: "resolve", querySet, firstQuery, queryCount, destination, offset });
  }

  copyBufferToBuffer(source, sourceOffset, destination, destinationOffset, size) {
    this.commands.push({ kind: "copy", source, sourceOffset, destination, destinationOffset, size });
  }

  finish() {
    return { commands: this.commands };
  }
}

function executeCommand(command) {
  if (command.kind === "compute") {
    executeCompute(command.pipeline, command.bindGroup, command.workgroups, command.timestampWrites);
    return;
  }
  if (command.kind === "resolve") {
    const view = new DataView(command.destination.data.buffer);
    for (let index = 0; index < command.queryCount; index += 1) {
      view.setBigUint64(command.offset + index * 8, command.querySet.values[command.firstQuery + index] ?? 0n, true);
    }
    return;
  }
  if (command.kind === "copy") {
    const slice = command.source.data.slice(command.sourceOffset, command.sourceOffset + command.size);
    command.destination.data.set(slice, command.destinationOffset);
  }
}

function createDevice(limits) {
  let resolveLost = null;
  const lost = new Promise((resolve) => {
    resolveLost = resolve;
  });
  const device = {
    limits,
    features: { has: (name) => gpuState.timestampSupport && name === "timestamp-query" },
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
      submit(list) {
        for (const encoder of list) {
          for (const command of encoder.commands) executeCommand(command);
        }
      },
      async onSubmittedWorkDone() {},
    },
    createShaderModule(descriptor) {
      const module = { code: descriptor.code };
      gpuState.modules.push(module);
      return module;
    },
    createComputePipeline(descriptor) {
      return {
        module: descriptor.compute.module,
        getBindGroupLayout() { return { auto: true }; },
      };
    },
    createBuffer(descriptor) {
      return new FakeBuffer(descriptor);
    },
    createBindGroup(descriptor) {
      return { entries: descriptor.entries, layout: descriptor.layout };
    },
    createCommandEncoder() {
      return new FakeCommandEncoder();
    },
    createQuerySet(descriptor) {
      const querySet = {
        count: descriptor.count,
        type: descriptor.type,
        values: new Array(descriptor.count).fill(0n),
        destroyed: false,
        destroy() { this.destroyed = true; },
      };
      gpuState.querySets.push(querySet);
      return querySet;
    },
  };
  gpuState.devices.push(device);
  return device;
}

const fakeGpu = {
  async requestAdapter() {
    return {
      features: { has: (name) => gpuState.timestampSupport && name === "timestamp-query" },
      async requestDevice() {
        return createDevice({ maxTextureDimension2D: 64, maxBufferSize: 256, maxStorageBufferBindingSize: 64 });
      },
    };
  },
};

Object.defineProperty(globalThis, "navigator", {
  value: { gpu: fakeGpu },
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
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const Gpu = module.ZerOS.Hardware.Gpu;

const count = 100;
const chunkElements = 16;
const chunks = Math.ceil(count / chunkElements);
const left = new Uint32Array(count);
const right = new Uint32Array(count);
for (let index = 0; index < count; index += 1) {
  left[index] = (Math.imul(index + 1, 2654435761) + 7) >>> 0;
  right[index] = (Math.imul(index + 3, 40503) + (index & 0xff)) >>> 0;
}
const expectedDispatch = (a, b, op) => {
  if (op === 0) return (a + b) >>> 0;
  if (op === 1) return (a - b) >>> 0;
  if (op === 2) return Math.imul(a, b) >>> 0;
  return (a ^ b) >>> 0;
};
const expectedReduce = (values, op) => {
  let acc = op === 1 ? 0xffffffff : 0;
  for (const value of values) {
    if (op === 0) acc = (acc + value) >>> 0;
    else if (op === 1) acc = Math.min(acc, value);
    else if (op === 2) acc = Math.max(acc, value);
    else acc = (acc ^ value) >>> 0;
  }
  return acc >>> 0;
};

let fence = 0n;
for (let op = 0; op < 4; op += 1) {
  const before = gpuState.dispatches.length;
  const result = await Gpu.computeDispatch(left, right, op);
  assert.ok(result !== null);
  fence += 1n;
  assert.equal(result.fence, fence);
  const added = gpuState.dispatches.slice(before);
  assert.equal(added.length, chunks, `dispatch op ${op} slices into ${chunks} chunks`);
  assert.equal(added.every((item) => item.kind === "dispatch" && item.n <= chunkElements), true);
  assert.equal(added.reduce((sum, item) => sum + item.n, 0), count);
  for (let index = 0; index < count; index += 1) {
    assert.equal(result.values[index], expectedDispatch(left[index], right[index], op));
  }
  assert.ok(result.timings.computeNs > 0n, "chunk timestamps are summed into computeNs");
  for (const key of ["uploadMs", "submitMs", "waitMs", "downloadMs", "cleanupMs", "totalMs"]) {
    assert.equal(typeof result.timings[key], "number");
    assert.ok(result.timings[key] >= 0);
  }
}

for (let op = 0; op < 4; op += 1) {
  const before = gpuState.dispatches.length;
  const result = await Gpu.computeReduce(left, op);
  assert.ok(result !== null);
  fence += 1n;
  assert.equal(result.fence, fence);
  const added = gpuState.dispatches.slice(before);
  assert.equal(added.length, chunks, `reduce op ${op} slices into ${chunks} chunks`);
  assert.equal(added.every((item) => item.kind === "reduce" && item.n <= chunkElements), true);
  assert.equal(result.value, expectedReduce(left, op), `reduce op ${op} combines partial chunk results`);
  assert.ok(result.timings.computeNs > 0n);
}
assert.ok(gpuState.buffers.every((buffer) => buffer.destroyed), "sliced compute buffers are destroyed after each call");
assert.ok(gpuState.querySets.every((querySet) => querySet.destroyed), "sliced timestamp resources are destroyed");

/* Acceptance limit override forces smaller chunks on the same real device limits. */
Gpu.setDeviceLimitOverride({ maxStorageBufferBindingSize: 32 });
let snapshot = Gpu.accelDeviceSnapshot();
assert.equal(snapshot.forcedLimits?.maxStorageBufferBindingSize, 32);
const beforeOverride = gpuState.dispatches.length;
const sliced = await Gpu.computeDispatch(left.subarray(0, 20), right.subarray(0, 20), 0);
assert.ok(sliced !== null);
assert.equal(gpuState.dispatches.length - beforeOverride, 3, "32-byte binding limit slices 20 elements into 3 chunks");
for (let index = 0; index < 20; index += 1) {
  assert.equal(sliced.values[index], expectedDispatch(left[index], right[index], 0));
}
Gpu.setDeviceLimitOverride(null);
snapshot = Gpu.accelDeviceSnapshot();
assert.equal(snapshot.forcedLimits, null);

/* Real device.lost promise through destroyDevices(), then lazy compute rebuild. */
const lostPromise = Gpu.destroyDevices();
const afterDestroy = await lostPromise;
assert.equal(afterDestroy.computeLost?.reason, "destroyed", "compute device.lost promise resolved");
assert.equal(gpuState.devices[0].destroyed, true);
snapshot = Gpu.accelDeviceSnapshot();
assert.equal(snapshot.computeDeviceAvailable, false);
assert.equal(snapshot.computeDeviceLostCount, 1);
assert.equal(snapshot.computeDeviceLostPromiseCount >= 1, true);
const rebuilt = await Gpu.computeReduce(left.subarray(0, 40), 3);
assert.ok(rebuilt !== null);
assert.equal(rebuilt.value, expectedReduce(left.subarray(0, 40), 3));
assert.equal(gpuState.devices.length, 2, "a fresh compute device is requested lazily after loss");
snapshot = Gpu.accelDeviceSnapshot();
assert.equal(snapshot.computeDeviceAvailable, true);
assert.equal(snapshot.computeDeviceCreateCount, 2);

console.log("g1-compute-slice: 100-element dispatch/reduce sliced at 64/32-byte binding limits, chunks combined, device.lost rebuilt");
