/**
 * G1 host integration: live GPU protocol host tracks frame generations,
 * RGBA8 frame upload/fence, texture surfaces, device loss and 1M compute.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Host/GpuProtocolHost.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { GpuProtocolHost } = module.ZerOS.Hardware.Gpu;

/* Frame surface upload, generation, fence and device loss. */
{
  const host = new GpuProtocolHost();
  assert.equal(host.generation, 1n);
  const handle = host.configureFrame(64, 48);
  assert.equal(handle >> 32n, 1n);
  const pixels = new Uint32Array(64 * 48);
  pixels[0] = 0x123456;
  pixels[1] = 0xabcdef;
  const fence = host.presentPixels(pixels, 64, 48);
  assert.ok(fence > 0n);
  const snapshot = host.snapshot();
  assert.equal(snapshot.protocolId, "ZGP2");
  assert.equal(snapshot.mode, "gpu-reference");
  assert.equal(snapshot.frameWidth, 64);
  assert.equal(snapshot.frameHeight, 48);
  assert.equal(snapshot.frameBytes, 64n * 48n * 4n);
  assert.equal(snapshot.framesPresented, 1);
  assert.equal(snapshot.lastFence, fence);
  const bytes = host.downloadFrame();
  assert.equal(bytes.length, 64 * 48 * 4);
  assert.deepEqual(Array.from(bytes.slice(0, 8)), [0x12, 0x34, 0x56, 0xff, 0xab, 0xcd, 0xef, 0xff]);

  const old = handle;
  const resized = host.configureFrame(100, 80);
  assert.notEqual(resized, old);
  assert.equal(host.snapshot().frameWidth, 100);
  assert.equal(host.dropResource(old), false, "old frame surface was dropped on resize");
  const zeros = new Uint32Array(100 * 80);
  zeros[7999] = 0x010203;
  host.presentPixels(zeros, 100, 80);
  const resizedBytes = host.downloadFrame();
  assert.deepEqual(Array.from(resizedBytes.slice(7999 * 4, 7999 * 4 + 4)), [1, 2, 3, 255]);
  assert.equal(host.snapshot().framesPresented, 2);

  const lost = host.loseDevice();
  assert.equal(lost, 2n);
  assert.equal(host.generation, 2n);
  const afterLoss = host.snapshot();
  assert.equal(afterLoss.generation, 2n);
  assert.equal(afterLoss.frameHandle, null);
  assert.equal(afterLoss.usage.allocatedBytes, 0n);
  assert.equal(host.dropResource(resized), false, "old generation surface is gone after loss");
  const recovered = host.configureFrame(4, 4);
  assert.equal(recovered >> 32n, 2n);
  host.presentPixels(new Uint32Array(16), 4, 4);
  assert.equal(host.downloadFrame().length, 64);
}

/* Texture surface lifecycle and readback. */
{
  const host = new GpuProtocolHost();
  const surface = host.createSurface(2, 2, 1);
  assert.equal(surface >> 32n, 1n);
  const texels = Uint8Array.from([10, 20, 30, 255, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  host.uploadResource(surface, texels);
  assert.deepEqual(Array.from(host.downloadResource(surface, texels.length)), Array.from(texels));
  const usage = host.snapshot().usage;
  assert.equal(usage.allocatedBytes, 16n);
  assert.equal(usage.residentBytes, 16n);
  assert.equal(host.dropResource(surface), true);
  assert.equal(host.snapshot().usage.allocatedBytes, 0n);
}

/* Resident protocol buffer lifecycle. */
{
  const host = new GpuProtocolHost();
  const buffer = host.createBuffer(8);
  assert.equal(buffer >> 32n, 1n);
  host.uploadResource(buffer, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.deepEqual(Array.from(host.downloadResource(buffer, 8)), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(host.snapshot().usage.allocatedBytes, 8n);
  assert.equal(host.dropResource(buffer), true);
  assert.equal(host.snapshot().usage.allocatedBytes, 0n);
}

/* 1M-element generic dispatch/reduce through the protocol device, with pure-execution vs total timings. */
{
  const N = 1024 * 1024;
  const left = new Uint32Array(N);
  const right = new Uint32Array(N);
  for (let index = 0; index < N; index += 1) {
    left[index] = (index * 2654435761 + 12345) >>> 0;
    right[index] = (index * 40503 + (index & 0xff)) >>> 0;
  }
  const host = new GpuProtocolHost();
  host.configureFrame(2, 2);
  const before = host.snapshot().usage.allocatedBytes;
  const dispatch = host.computeDispatch(left, right, 0);
  assert.equal(dispatch.values.length, N);
  for (let index = 0; index < N; index += 7) {
    assert.equal(dispatch.values[index], (left[index] + right[index]) >>> 0);
  }
  assert.ok(dispatch.fence > 0n);
  assert.ok(dispatch.timings.totalMs >= 0);
  assert.ok(dispatch.timings.uploadMs >= 0);
  assert.ok(dispatch.timings.submitMs >= 0);
  assert.ok(dispatch.timings.waitMs >= 0);
  assert.ok(dispatch.timings.downloadMs >= 0);
  assert.ok(dispatch.timings.cleanupMs >= 0);
  assert.ok(dispatch.timings.computeNs > 0n, "device dispatchNs uses a real host clock");
  assert.equal(host.snapshot().usage.allocatedBytes, before, "dispatch buffers reclaimed after readback");
  assert.equal(host.snapshot().lastCompute?.kind, "dispatch");
  assert.equal(host.snapshot().lastCompute?.elements, N);
  let wantedXor = 0;
  for (let index = 0; index < N; index += 1) wantedXor = (wantedXor ^ left[index]) >>> 0;
  const reduce = host.computeReduce(left, 3);
  assert.equal(reduce.value, wantedXor);
  assert.ok(reduce.fence > dispatch.fence);
  assert.ok(reduce.timings.computeNs > 0n, "device reduceNs uses a real host clock");
  assert.ok(reduce.timings.totalMs >= 0);
  const counters = host.snapshot().counters;
  assert.equal(counters.dispatchCalls, 1n);
  assert.equal(counters.dispatchedElements, BigInt(N));
  assert.equal(counters.reduceCalls, 1n);
  assert.equal(counters.reducedElements, BigInt(N));
  assert.equal(host.snapshot().lastCompute?.kind, "reduce");
  assert.equal(host.snapshot().lastCompute?.result, wantedXor);
}

/* >1M elements through the reference ZGP2 host: 2,097,152 work items. */
{
  const N = 2 * 1024 * 1024;
  const left = new Uint32Array(N);
  const right = new Uint32Array(N);
  for (let index = 0; index < N; index += 1) {
    left[index] = (Math.imul(index, 2654435761) + 99) >>> 0;
    right[index] = (Math.imul(index, 40503) + (index & 0xff)) >>> 0;
  }
  const host = new GpuProtocolHost();
  const dispatched = host.computeDispatch(left, right, 3);
  assert.equal(dispatched.values.length, N);
  for (const index of [0, 1, 1048576, N - 1]) {
    assert.equal(dispatched.values[index], (left[index] ^ right[index]) >>> 0);
  }
  assert.equal(dispatched.timings.computeNs > 0n, true);
  let wantedXor = 0;
  for (let index = 0; index < N; index += 1) wantedXor = (wantedXor ^ left[index]) >>> 0;
  const reduced = host.computeReduce(left, 3);
  assert.equal(reduced.value, wantedXor);
  assert.equal(host.snapshot().lastCompute?.elements, N);
  assert.equal(host.snapshot().usage.allocatedBytes, 0n, "2M compute buffers are reclaimed");
}

console.log("gpu-host-protocol: ZGP2 live frame/texture/generation/1M+2M compute verified");
