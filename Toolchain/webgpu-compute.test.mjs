/**
 * G1 WebGPU compute path test: bundle the real WebGpuAccel.ts against a small
 * deterministic WebGPU device stub, verify the dispatch/reduce WGSL contracts,
 * workgroup counts, buffer upload/readback and timestamp timings. The stub
 * executes the same ZGP2 arithmetic in JS so the orchestration and byte layout
 * are exercised without a browser; real browser GPU acceptance still requires
 * an external WebGPU environment.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));

globalThis.GPUBufferUsage = {
  VERTEX: 32,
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
  modules: [],
  pipelines: [],
  buffers: [],
  querySets: [],
  dispatches: [],
  timestampSupport: true,
};

class FakeBuffer {
  constructor(size, usage) {
    this.size = size;
    this.usage = usage;
    this.data = new Uint8Array(size);
    this.destroyed = false;
    this.mapped = false;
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
  const workgroupSize = 64;
  gpuState.dispatches.push({ kind: isReduce ? "reduce" : "dispatch", n, op, workgroups, workgroupSize });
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
    querySet.values[timestampWrites.endOfPassWriteIndex] = 100000n + BigInt(Math.max(1, n)) * 3n;
  }
}

class FakeCommandEncoderFixed {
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
    const source = command.querySet.values;
    const view = new DataView(command.destination.data.buffer);
    for (let index = 0; index < command.queryCount; index += 1) {
      view.setBigUint64(command.offset + index * 8, source[command.firstQuery + index] ?? 0n, true);
    }
    return;
  }
  if (command.kind === "copy") {
    const slice = command.source.data.slice(command.sourceOffset, command.sourceOffset + command.size);
    command.destination.data.set(slice, command.destinationOffset);
  }
}

const fakeDevice = {
  features: { has: (name) => gpuState.timestampSupport && name === "timestamp-query" },
  limits: { maxBufferSize: 268435456, maxStorageBufferBindingSize: 134217728 },
  lost: new Promise(() => {}),
  queue: {
    writeBuffer(buffer, offset, data, dataOffset = 0, size = undefined) {
      const source = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset)
        : new Uint8Array(data).subarray(dataOffset, size === undefined ? undefined : dataOffset + size);
      buffer.data.set(source, offset);
    },
    submit(list) {
      for (const encoder of list) {
        for (const command of encoder.commands) {
          executeCommand(command);
        }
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
    const pipeline = { layout: descriptor.layout, module: descriptor.compute.module, entryPoint: descriptor.compute.entryPoint };
    gpuState.pipelines.push(pipeline);
    return {
      module: pipeline.module,
      getBindGroupLayout() { return { auto: true }; },
    };
  },
  createBuffer(descriptor) {
    const buffer = new FakeBuffer(descriptor.size, descriptor.usage);
    gpuState.buffers.push(buffer);
    return buffer;
  },
  createBindGroup(descriptor) { return { entries: descriptor.entries, layout: descriptor.layout }; },
  createCommandEncoder() { return new FakeCommandEncoderFixed(); },
  createQuerySet(descriptor) {
    const querySet = { count: descriptor.count, type: descriptor.type, values: new Array(descriptor.count).fill(0n), destroyed: false, destroy() { this.destroyed = true; } };
    gpuState.querySets.push(querySet);
    return querySet;
  },
};

const fakeGpu = {
  async requestAdapter() {
    return {
      features: { has: (name) => gpuState.timestampSupport && name === "timestamp-query" },
      async requestDevice(descriptor) {
        if (descriptor?.requiredFeatures?.includes("timestamp-query") && !gpuState.timestampSupport) {
          throw new Error("timestamp-query not supported");
        }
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

/* Dispatch shader and reduce shader are real WGSL compute programs. */
assert.ok(gpuState.modules.length === 0);
const left = new Uint32Array([1, 2, 0xffffffff, 10, 0]);
const right = new Uint32Array([5, 7, 2, 3, 9]);
for (const [op, expected] of [
  [0, (a, b) => (a + b) >>> 0],
  [1, (a, b) => (a - b) >>> 0],
  [2, (a, b) => Math.imul(a, b) >>> 0],
  [3, (a, b) => (a ^ b) >>> 0],
]) {
  const result = await Gpu.computeDispatch(left, right, op);
  assert.ok(result !== null, "WebGPU dispatch must use accelerator when adapter exists");
  assert.equal(result.values.length, left.length);
  for (let index = 0; index < left.length; index += 1) {
    assert.equal(result.values[index], expected(left[index], right[index]));
  }
  assert.ok(result.timings.totalMs >= 0);
  assert.ok(result.timings.uploadMs >= 0);
  assert.ok(result.timings.submitMs >= 0);
  assert.ok(result.timings.waitMs >= 0);
  assert.ok(result.timings.downloadMs >= 0);
  assert.ok(result.timings.cleanupMs >= 0);
  assert.ok(result.timings.computeNs > 0n, "timestamp query should measure pure compute ns");
}
assert.ok(gpuState.dispatches.some((item) => item.kind === "dispatch" && item.workgroups === 1 && item.workgroupSize === 64));
assert.ok(gpuState.buffers.every((buffer) => buffer.destroyed), "compute buffers are destroyed after readback");
assert.ok(gpuState.querySets.every((querySet) => querySet.destroyed), "timestamp query sets are destroyed");

/* Reduce ops including min/max identity. */
const values = new Uint32Array([5, 17, 3, 99, 8]);
for (const [op, expected] of [
  [0, values.reduce((acc, value) => (acc + value) >>> 0, 0)],
  [1, Math.min(...values)],
  [2, Math.max(...values)],
  [3, values.reduce((acc, value) => (acc ^ value) >>> 0, 0)],
]) {
  const result = await Gpu.computeReduce(values, op);
  assert.ok(result !== null);
  assert.equal(result.value, expected);
  assert.ok(result.timings.computeNs > 0n);
}
assert.ok(gpuState.dispatches.some((item) => item.kind === "reduce"));
assert.ok(gpuState.pipelines.length >= 2);

/* Shader contracts: workgroup size 64, all four operations, atomic reduce. */
const dispatchCode = gpuState.modules.find((item) => !item.code.includes("atomicAdd"))?.code ?? "";
const reduceCode = gpuState.modules.find((item) => item.code.includes("atomicAdd"))?.code ?? "";
for (const code of [dispatchCode, reduceCode]) {
  assert.ok(code.includes("@compute @workgroup_size(64)"));
  assert.ok(code.includes("fn main"));
  assert.equal((code.match(/\{/g) ?? []).length, (code.match(/\}/g) ?? []).length);
}
assert.ok(dispatchCode.includes("params.op == 0u") && dispatchCode.includes("a * b") && dispatchCode.includes("a ^ b"));
assert.ok(reduceCode.includes("atomicAdd") && reduceCode.includes("atomicMin") && reduceCode.includes("atomicMax") && reduceCode.includes("atomicXor"));
assert.ok(dispatchCode.includes("array<u32>") && reduceCode.includes("array<atomic<u32>>"));

/* >1M elements: 2,097,152 work items still take the real WebGPU compute path. */
const bigN = 2 * 1024 * 1024;
const bigLeft = new Uint32Array(bigN);
const bigRight = new Uint32Array(bigN);
for (let index = 0; index < bigN; index += 1) {
  bigLeft[index] = (Math.imul(index, 2654435761) + 7) >>> 0;
  bigRight[index] = (Math.imul(index, 40503) + (index & 0xff)) >>> 0;
}
const bigResult = await Gpu.computeDispatch(bigLeft, bigRight, 0);
assert.ok(bigResult !== null);
assert.equal(bigResult.values.length, bigN);
for (const index of [0, 1, 65537, 1048576, bigN - 1]) {
  assert.equal(bigResult.values[index], (bigLeft[index] + bigRight[index]) >>> 0);
}
assert.ok(gpuState.dispatches.some((item) => item.kind === "dispatch" && item.n === bigN && item.workgroups === bigN / 64));
let bigXor = 0;
for (let index = 0; index < bigN; index += 1) bigXor = (bigXor ^ bigLeft[index]) >>> 0;
const bigReduce = await Gpu.computeReduce(bigLeft, 3);
assert.ok(bigReduce !== null);
assert.equal(bigReduce.value, bigXor);

/* Without timestamp-query the compute path still works and reports zero GPU ns. */
gpuState.timestampSupport = false;
const querySetCount = gpuState.querySets.length;
const fallbackModule = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64") + "#fallback");
const fallbackGpu = fallbackModule.ZerOS.Hardware.Gpu;
const fallbackLeft = new Uint32Array([9, 4, 7]);
const fallbackRight = new Uint32Array([1, 2, 3]);
const fallbackResult = await fallbackGpu.computeDispatch(fallbackLeft, fallbackRight, 0);
assert.ok(fallbackResult !== null);
assert.deepEqual(Array.from(fallbackResult.values), [10, 6, 10]);
assert.equal(fallbackResult.timings.computeNs, 0n, "no timestamp-query means no hardware compute ns");
assert.equal(gpuState.querySets.length, querySetCount, "no query set is allocated without timestamp-query");
const fallbackReduce = await fallbackGpu.computeReduce(new Uint32Array([4, 9, 1]), 2);
assert.ok(fallbackReduce !== null);
assert.equal(fallbackReduce.value, 9);
assert.equal(fallbackReduce.timings.computeNs, 0n);

console.log("webgpu-compute: WGSL dispatch/reduce pipelines, buffers, timings and workgroup counts verified (with and without timestamp-query)");
