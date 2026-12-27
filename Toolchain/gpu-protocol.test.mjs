/**
 * ZGP2 GPU 协议参考核心回归测试。
 *
 * 覆盖配置/布局边界与溢出、分页资源/驻留与复制回读计量、任意代/fence/drop、
 * 延迟回收与设备丢失 LOST、整批原子拒绝、绘制登记校验与像素规则、
 * 1,048,576 元素 CPU 参考计算、无 GPU 软件端点与 compute=0 的 UNSUPPORTED。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const P = module.ZerOS.Hardware.Gpu.Protocol;
const {
  ProtocolId,
  U64Max,
  Op,
  DrawOp,
  Format,
  DispatchOp,
  ReduceOp,
  Status,
  ExtensionConfig,
  SoftwareConfig,
  validateConfig,
  surfaceFormatInfo,
  computeSurfaceLayout,
  decodeBatch,
  encodeBatch,
  drawCommand,
  drawParamCount,
  packRgba,
  referenceDispatch,
  referenceReduce,
  createComputeCounters,
  createDevice,
  createCpuReferenceEndpoint,
} = P;

function expectOk(result, label) {
  assert.equal(result.ok, true, `${label}: 应成功，实际 ${result.code} ${result.message ?? ""}`);
  return result.value;
}

function expectFail(result, code, label) {
  assert.equal(result.ok, false, `${label}: 应失败`);
  if (code !== undefined) assert.equal(result.code, code, `${label}: 期望 ${code}，实际 ${result.code} ${result.message ?? ""}`);
  return result;
}

function newBuffer(device, length) {
  return expectOk(device.buffer(BigInt(length)), "buffer").handle;
}

function newSurface(device, width, height, format) {
  return expectOk(device.surface(BigInt(width), BigInt(height), format), "surface").handle;
}

function upload(device, handle, offset, bytes) {
  return expectOk(device.upload(handle, BigInt(offset), bytes), "upload");
}

function download(device, handle, offset, length) {
  return expectOk(device.download(handle, BigInt(offset), BigInt(length)), "download").data;
}

function submit(device, ...commands) {
  return expectOk(device.batch(encodeBatch(commands)), "batch");
}

function run(device, ...commands) {
  const submitted = submit(device, ...commands);
  const waited = expectOk(device.wait(submitted.fence), "wait");
  return { fence: submitted.fence, finishedNs: waited.finishedNs };
}

function wordBytes(words) {
  const bytes = new Uint8Array(words.length * 8);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < words.length; index += 1) {
    view.setBigUint64(index * 8, BigInt(words[index]), true);
  }
  return bytes;
}

function composeListBytes(entries) {
  const words = [];
  for (const entry of entries) {
    const [src, x, y, sx, sy, w, h] = entry;
    words.push(src, x, y, sx, sy, w, h);
  }
  return wordBytes(words);
}

function glyphListBytes(entries) {
  const words = [];
  for (const [x, y, sx, sy, w, h] of entries) words.push(x, y, sx, sy, w, h);
  return wordBytes(words);
}

function u32Bytes(values) {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < values.length; index += 1) view.setUint32(index * 4, values[index] >>> 0, true);
  return bytes;
}

function bytesToU32(bytes, count) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Uint32Array(count);
  for (let index = 0; index < count; index += 1) out[index] = view.getUint32(index * 4, true);
  return out;
}

function f32Bytes(values) {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < values.length; index += 1) view.setFloat32(index * 4, values[index], true);
  return bytes;
}

function bytesToF32(bytes, count) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(count);
  for (let index = 0; index < count; index += 1) out[index] = view.getFloat32(index * 4, true);
  return out;
}

function vertexBytes(vertices) {
  const bytes = new Uint8Array(vertices.length * 24);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < vertices.length; index += 1) {
    const vertex = vertices[index];
    const offset = index * 24;
    view.setFloat32(offset, vertex.x, true);
    view.setFloat32(offset + 4, vertex.y, true);
    view.setFloat32(offset + 8, vertex.z, true);
    view.setFloat32(offset + 12, vertex.u, true);
    view.setFloat32(offset + 16, vertex.v, true);
    const rgba = vertex.rgba;
    bytes[offset + 20] = rgba & 0xff;
    bytes[offset + 21] = (rgba >>> 8) & 0xff;
    bytes[offset + 22] = (rgba >>> 16) & 0xff;
    bytes[offset + 23] = (rgba >>> 24) & 0xff;
  }
  return bytes;
}

function quadGeometry(color, z = 0) {
  return {
    vertices: vertexBytes([
      { x: 0, y: 0, z, u: 0, v: 0, rgba: color },
      { x: 2, y: 0, z, u: 1, v: 0, rgba: color },
      { x: 2, y: 2, z, u: 1, v: 1, rgba: color },
      { x: 0, y: 2, z, u: 0, v: 1, rgba: color },
    ]),
    indices: u32Bytes([0, 1, 2, 0, 2, 3]),
  };
}

function coverTriangle(z, color) {
  return {
    vertices: vertexBytes([
      { x: -1, y: -1, z, u: 0, v: 0, rgba: color },
      { x: 3, y: -1, z, u: 0, v: 0, rgba: color },
      { x: -1, y: 3, z, u: 0, v: 0, rgba: color },
    ]),
    indices: u32Bytes([0, 1, 2]),
  };
}

const WHITE = packRgba(255, 255, 255, 255);
const BLACK = packRgba(0, 0, 0, 255);
const RED = packRgba(255, 0, 0, 255);
const GREEN = packRgba(0, 255, 0, 255);
const BLUE = packRgba(0, 0, 255, 255);

/* -------------------------------------------------------------------------- */
/* 1. 配置、格式与分页布局                                                     */
/* -------------------------------------------------------------------------- */
{
  assert.equal(ProtocolId, "ZGP2");
  assert.equal(Op.Batch, 5);
  assert.equal(DrawOp.Copy, 10);
  assert.equal(Format.DepthF32, 3);
  assert.equal(DispatchOp.Xor, 3);
  assert.equal(ReduceOp.Xor, 3);

  expectOk(validateConfig(ExtensionConfig), "extension config");
  expectOk(validateConfig(SoftwareConfig), "software config");
  assert.ok(ExtensionConfig.residentBytes >= 1073741824n);
  assert.ok(ExtensionConfig.bufferBytes >= 536870912n);
  assert.ok(ExtensionConfig.edge >= 32768n);
  assert.ok(ExtensionConfig.pixels >= 67108864n);
  assert.ok(ExtensionConfig.layers >= 256n);
  assert.ok(ExtensionConfig.draws >= 65536n);
  assert.ok(ExtensionConfig.glyphs >= 16384n);
  assert.ok(ExtensionConfig.workItems >= 1048576n);
  assert.ok(ExtensionConfig.frames >= 1n);
  assert.equal(ExtensionConfig.compute, 1);
  assert.equal(SoftwareConfig.compute, 0);

  const unit = {
    residentBytes: 1n, bufferBytes: 1n, edge: 1n, pixels: 1n, layers: 1n,
    draws: 1n, glyphs: 1n, workItems: 1n, frames: 1n, compute: 0,
  };
  expectOk(validateConfig({ ...unit, compute: 0 }), "config min compute 0");
  expectOk(validateConfig({ ...unit, compute: 1 }), "config min compute 1");
  expectOk(validateConfig({ ...unit, residentBytes: U64Max }), "config u64 max");
  expectFail(validateConfig({ ...unit, compute: 2 }), Status.Invalid, "compute 2");
  expectFail(validateConfig({ ...unit, compute: -1 }), Status.Invalid, "compute -1");
  for (const field of ["residentBytes", "bufferBytes", "edge", "pixels", "layers", "draws", "glyphs", "workItems", "frames"]) {
    expectFail(validateConfig({ ...unit, [field]: 0n }), Status.Invalid, `${field}=0`);
    expectFail(validateConfig({ ...unit, [field]: -1n }), Status.Invalid, `${field}=-1`);
    expectFail(validateConfig({ ...unit, [field]: U64Max + 1n }), Status.Invalid, `${field}>u64`);
    expectOk(validateConfig({ ...unit, [field]: U64Max }), `${field}=u64max`);
  }
  /* 高于扩展下限的单项配置不得被当封顶常量。 */
  const above = validateConfig({
    ...ExtensionConfig, edge: 65536n, pixels: 1073741824n, residentBytes: 2147483648n,
    bufferBytes: 1073741824n, workItems: 2097152n, layers: 512n, draws: 131072n, glyphs: 32768n, frames: 4n,
  });
  expectOk(above, "above extension config");
  const aboveDevice = createDevice(above.value);
  const wide = expectOk(aboveDevice.surface(32769n, 1n, Format.A8), "surface above edge minimum");
  assert.equal(wide.layout.logicalBytes, 32769n);
  expectOk(aboveDevice.drop(wide.handle), "drop wide");

  assert.deepEqual(surfaceFormatInfo(Format.Rgba8), { format: 1, name: "rgba8", bytesPerPixel: 4 });
  assert.deepEqual(surfaceFormatInfo(Format.A8), { format: 2, name: "a8", bytesPerPixel: 1 });
  assert.deepEqual(surfaceFormatInfo(Format.DepthF32), { format: 3, name: "depth-f32", bytesPerPixel: 4 });
  assert.equal(surfaceFormatInfo(0), null);
  assert.equal(surfaceFormatInfo(4), null);

  const rgba = expectOk(computeSurfaceLayout(5n, 3n, Format.Rgba8), "layout rgba8");
  assert.equal(rgba.rowBytes, 20n);
  assert.equal(rgba.logicalBytes, 60n);
  assert.equal(rgba.tileEdge, 64n);
  assert.equal(rgba.tilesX, 1n);
  assert.equal(rgba.tilesY, 1n);
  assert.equal(rgba.tileCount, 1n);
  assert.equal(rgba.tiled, true);
  const a8 = expectOk(computeSurfaceLayout(5n, 3n, Format.A8), "layout a8");
  assert.equal(a8.rowBytes, 5n);
  assert.equal(a8.logicalBytes, 15n);
  const depth = expectOk(computeSurfaceLayout(5n, 3n, Format.DepthF32), "layout depth");
  assert.equal(depth.formatName, "depth-f32");
  assert.equal(depth.rowBytes, 20n);
  assert.equal(depth.logicalBytes, 60n);
  const tiled = expectOk(computeSurfaceLayout(130n, 65n, Format.Rgba8), "layout tiled");
  assert.equal(tiled.tilesX, 3n);
  assert.equal(tiled.tilesY, 2n);
  assert.equal(tiled.tileCount, 6n);
  assert.equal(tiled.logicalBytes, 33800n);
  expectFail(computeSurfaceLayout(0n, 1n, Format.A8), Status.Invalid, "surface width 0");
  expectFail(computeSurfaceLayout(1n, 0n, Format.A8), Status.Invalid, "surface height 0");
  expectFail(computeSurfaceLayout(1n, 1n, 4), Status.Invalid, "surface bad format");
  expectFail(computeSurfaceLayout(1n << 32n, 1n << 32n, Format.A8), Status.Overflow, "surface product overflow");
  expectFail(computeSurfaceLayout(U64Max, 2n, Format.Rgba8), Status.Overflow, "surface row overflow");

  /* 8K 与 512 MiB 只建稀疏元数据，不按逻辑最大尺寸预分配。 */
  const big = createDevice(ExtensionConfig);
  const bigSurface = expectOk(big.surface(7680n, 4320n, Format.Rgba8), "8k surface");
  assert.equal(bigSurface.layout.logicalBytes, 132710400n);
  assert.equal(bigSurface.layout.tilesX, 120n);
  assert.equal(bigSurface.layout.tilesY, 68n);
  assert.equal(bigSurface.layout.tileCount, 8160n);
  assert.equal(big.usage().allocatedBytes, 132710400n);
  assert.equal(big.usage().residentBytes, 132710400n);
  expectOk(big.drop(bigSurface.handle), "drop 8k");
  const bigBuffer = expectOk(big.buffer(536870912n), "512 MiB buffer");
  assert.equal(big.usage().allocatedBytes, 536870912n);
  assert.equal(big.inspect(bigBuffer.handle).value.bytes, 536870912n);
  expectOk(big.drop(bigBuffer.handle), "drop 512 MiB");
  assert.equal(big.usage().allocatedBytes, 0n);
  expectFail(big.surface(32769n, 1n, Format.A8), Status.Overflow, "surface edge bound");
  expectFail(big.surface(10000n, 10000n, Format.Rgba8), Status.Overflow, "surface pixel bound");
  expectFail(big.buffer(536870913n), Status.Resource, "buffer cap");
  expectFail(big.buffer(0n), Status.Invalid, "buffer zero");
  expectFail(big.surface(4n, 4n, 4), Status.Invalid, "surface bad format");

  const tight = createDevice({ ...ExtensionConfig, residentBytes: 300n, bufferBytes: 100n, edge: 64n, pixels: 4096n });
  expectFail(tight.surface(9n, 9n, Format.Rgba8), Status.Resource, "surface resident budget");
  expectFail(tight.buffer(101n), Status.Resource, "buffer cap tight");
}

/* -------------------------------------------------------------------------- */
/* 2. 资源表、上传下载与计量                                                   */
/* -------------------------------------------------------------------------- */
{
  const device = createDevice({ ...ExtensionConfig, draws: 32n, layers: 4n, glyphs: 8n }, { generation: 0x12345n });
  assert.equal(device.generation, 0x12345n);
  assert.equal(device.protocolId, "ZGP2");

  const buf = expectOk(device.buffer(100n), "buffer 100");
  assert.equal(buf.kind, "buffer");
  assert.equal(buf.layout, null);
  assert.equal(buf.handle >> 32n, 0x12345n);
  const info = expectOk(device.inspect(buf.handle), "inspect buffer");
  assert.equal(info.kind, "buffer");
  assert.equal(info.id, buf.handle & 0xffffffffn);
  assert.equal(info.generation, 0x12345n);
  assert.equal(info.refs, 1);
  assert.equal(info.bytes, 100n);
  assert.equal(info.residentBytes, 100n);
  assert.equal(info.dropped, false);
  assert.equal(info.format, 0);
  assert.equal(info.layout, null);

  const surf = expectOk(device.surface(7n, 3n, Format.Rgba8), "surface rgba8");
  const a8 = expectOk(device.surface(2n, 2n, Format.A8), "surface a8");
  const depth = expectOk(device.surface(2n, 2n, Format.DepthF32), "surface depth");
  assert.equal(surf.bytes, 84n);
  assert.equal(a8.bytes, 4n);
  assert.equal(depth.bytes, 16n);
  assert.equal(expectOk(device.surfaceLayout(surf.handle), "surface layout").rowBytes, 28n);
  assert.equal(expectOk(device.surfaceLayout(depth.handle), "depth layout").format, Format.DepthF32);
  assert.deepEqual(device.usage(), {
    residentBytes: 204n, allocatedBytes: 204n, copiesBytes: 0n, readbacksBytes: 0n,
  });
  expectFail(device.surfaceLayout(buf.handle), Status.Invalid, "buffer has no surface layout");

  const zero = download(device, buf.handle, 0, 16);
  assert.deepEqual(zero, new Uint8Array(16));
  const payload = Uint8Array.from([1, 2, 3, 4, 5]);
  assert.equal(upload(device, buf.handle, 10, payload).written, 5n);
  assert.deepEqual(download(device, buf.handle, 10, 5), payload);
  assert.deepEqual(download(device, buf.handle, 0, 10), new Uint8Array(10));
  assert.equal(upload(device, buf.handle, 100, new Uint8Array(0)).written, 0n);
  expectFail(device.upload(buf.handle, 100n, Uint8Array.of(1)), Status.Invalid, "upload past end");
  expectFail(device.upload(buf.handle, -1n, Uint8Array.of(1)), Status.Invalid, "upload negative");
  expectFail(device.download(buf.handle, 0n, 101n), Status.Invalid, "download past end");
  expectFail(device.upload(buf.handle, U64Max, Uint8Array.of(1, 2)), Status.Overflow, "upload range overflow");
  expectFail(device.download(buf.handle, U64Max, 1n), Status.Overflow, "download range overflow");
  assert.equal(device.usage().copiesBytes, 0n);
  assert.equal(device.usage().readbacksBytes, 16n + 5n + 10n);

  /* 面也按线性字节上传下载；清零初始值。 */
  const surfaceBytes = Uint8Array.from({ length: 84 }, (_, index) => index & 0xff);
  assert.deepEqual(download(device, surf.handle, 0, 84), new Uint8Array(84));
  upload(device, surf.handle, 0, surfaceBytes);
  assert.deepEqual(download(device, surf.handle, 0, 84), surfaceBytes);
  const a8Bytes = Uint8Array.of(0, 128, 255, 1);
  upload(device, a8.handle, 0, a8Bytes);
  assert.deepEqual(download(device, a8.handle, 0, 4), a8Bytes);
  const depthRaw = f32Bytes([0, 0.5, 1, 0.25]);
  upload(device, depth.handle, 0, depthRaw);
  assert.deepEqual(Array.from(bytesToF32(download(device, depth.handle, 0, 16), 4)), [0, 0.5, 1, 0.25]);

  /* 复制与 blit 计入 copies，回读计入 readbacks，上传不计入复制。 */
  const beforeCopy = device.usage();
  const copySrc = newBuffer(device, 32);
  const copyDst = newBuffer(device, 32);
  upload(device, copySrc, 0, Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2]));
  run(device, drawCommand(DrawOp.Copy, copyDst, 4n, copySrc, 0n, 8n));
  assert.deepEqual(download(device, copyDst, 4, 8), Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2]));
  let usage = device.usage();
  assert.equal(usage.copiesBytes, beforeCopy.copiesBytes + 8n);
  assert.equal(usage.readbacksBytes, beforeCopy.readbacksBytes + 8n);
  const delta = device.usage().allocatedBytes - beforeCopy.allocatedBytes;
  assert.equal(delta, 64n);

  const blitDst = newSurface(device, 4n, 4n, Format.Rgba8);
  run(device, drawCommand(DrawOp.Blit, blitDst, 0n, 0n, surf.handle, 0n, 0n, 4n, 3n));
  usage = device.usage();
  assert.equal(usage.copiesBytes, beforeCopy.copiesBytes + 8n + 48n);
  /* blit 同面重叠如快照。 */
  const rowSurf = newSurface(device, 4n, 1n, Format.Rgba8);
  const p0 = packRgba(10, 11, 12, 20);
  const p1 = packRgba(30, 0, 0, 30);
  const p2 = packRgba(0, 40, 0, 40);
  const p3 = packRgba(0, 0, 50, 50);
  const rowBytes = new Uint8Array(16);
  const rowWords = [p0, p1, p2, p3];
  for (let index = 0; index < 4; index += 1) new DataView(rowBytes.buffer).setUint32(index * 4, rowWords[index], true);
  upload(device, rowSurf, 0, rowBytes);
  run(device, drawCommand(DrawOp.Blit, rowSurf, 1n, 0n, rowSurf, 0n, 0n, 3n, 1n));
  assert.deepEqual(Array.from(bytesToU32(download(device, rowSurf, 0, 16), 4)), [p0, p0, p1, p2]);
  /* A8 与深度同格式可 blit；不同格式拒绝。 */
  const a8Dst = newSurface(device, 2n, 2n, Format.A8);
  run(device, drawCommand(DrawOp.Blit, a8Dst, 0n, 0n, a8.handle, 0n, 0n, 2n, 2n));
  assert.deepEqual(Array.from(download(device, a8Dst, 0, 4)), Array.from(a8Bytes));
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Blit, rowSurf, 0n, 0n, a8.handle, 0n, 0n, 1n, 1n)])), Status.Invalid, "blit format mismatch");

  /* drop 立即回收；同句柄二次引用拒绝。 */
  const allocatedBeforeDrop = device.usage().allocatedBytes;
  const dropped = expectOk(device.drop(a8Dst), "drop a8Dst");
  assert.equal(dropped.reclaimed, true);
  assert.equal(dropped.pendingRefs, 0);
  assert.equal(device.usage().allocatedBytes, allocatedBeforeDrop - 4n);
  expectFail(device.drop(a8Dst), Status.Invalid, "double drop");
  expectFail(device.inspect(a8Dst), Status.Invalid, "inspect dropped");
  expectFail(device.upload(a8Dst, 0n, Uint8Array.of(1)), Status.Invalid, "upload dropped");
}

/* -------------------------------------------------------------------------- */
/* 3. 批编解码、fence 严格递增与整批原子拒绝                                   */
/* -------------------------------------------------------------------------- */
{
  expectFail(decodeBatch(new Uint8Array(0)), Status.Invalid, "empty batch");
  expectFail(decodeBatch(Uint8Array.of(1, 2, 3)), Status.Invalid, "short header");
  expectFail(decodeBatch(wordBytes([DrawOp.Clear, 1n, 1n])), Status.Invalid, "param count mismatch");
  expectFail(decodeBatch(wordBytes([11n, 0n])), Status.Unsupported, "unknown draw op");
  expectFail(decodeBatch(wordBytes([DrawOp.Fill, 6n, 1n])), Status.Invalid, "truncated params");
  const decoded = expectOk(decodeBatch(encodeBatch([
    drawCommand(DrawOp.Clear, 5n, 7n),
    drawCommand(DrawOp.Copy, 1n, 2n, 3n, 4n, 5n),
  ])), "decode roundtrip");
  assert.equal(decoded.commands.length, 2);
  assert.equal(decoded.commands[0].op, DrawOp.Clear);
  assert.deepEqual(decoded.commands[0].args, [5n, 7n]);
  assert.equal(decoded.commands[1].op, DrawOp.Copy);
  assert.deepEqual(decoded.commands[1].args, [1n, 2n, 3n, 4n, 5n]);
  assert.equal(drawParamCount(1), 2);
  assert.equal(drawParamCount(10), 5);
  assert.equal(drawParamCount(11), null);
  assert.equal(drawParamCount(0), null);

  const device = createDevice({ ...ExtensionConfig, draws: 4n, layers: 4n, glyphs: 4n, workItems: 8n });
  const dst = newSurface(device, 4n, 4n, Format.Rgba8);
  const src = newSurface(device, 4n, 4n, Format.Rgba8);
  const srcBytes = Uint8Array.from({ length: 64 }, (_, index) => index);
  upload(device, src, 0, srcBytes);
  run(device, drawCommand(DrawOp.Clear, dst, BigInt(packRgba(9, 8, 7, 9))));
  const baseline = download(device, dst, 0, 64);
  const baselineUsage = device.usage();
  const baselineCounters = device.counters();
  const baselineSrcInfo = expectOk(device.inspect(src), "inspect src");
  assert.equal(baselineSrcInfo.refs, 1);

  const preview = expectOk(device.validateBatch(encodeBatch([drawCommand(DrawOp.Fill, dst, 0n, 0n, 1n, 1n, BigInt(RED))])), "preview");
  assert.deepEqual(preview, { commandCount: 1, fence: 2n });
  const previewAgain = expectOk(device.validateBatch(encodeBatch([drawCommand(DrawOp.Fill, dst, 0n, 0n, 1n, 1n, BigInt(RED))])), "preview again");
  assert.deepEqual(previewAgain, { commandCount: 1, fence: 2n });

  /* 第一条有效 copy，第二条越界 fill：整批不提交。 */
  const badBatch = encodeBatch([
    drawCommand(DrawOp.Copy, src, 0n, dst, 0n, 16n),
    drawCommand(DrawOp.Fill, dst, 3n, 0n, 2n, 1n, BigInt(RED)),
  ]);
  expectFail(device.batch(badBatch), Status.Invalid, "atomic reject invalid fill");
  assert.deepEqual(download(device, dst, 0, 64), baseline);
  assert.equal(device.usage().residentBytes, baselineUsage.residentBytes);
  assert.equal(device.usage().allocatedBytes, baselineUsage.allocatedBytes);
  assert.equal(device.usage().copiesBytes, baselineUsage.copiesBytes);
  assert.equal(device.usage().readbacksBytes, baselineUsage.readbacksBytes + 64n, "仅显式 download 计入回读");
  assert.deepEqual(device.counters(), baselineCounters);
  assert.equal(expectOk(device.inspect(src), "inspect src after reject").refs, 1, "失败批不增加引用");
  const previewAfter = expectOk(device.validateBatch(encodeBatch([drawCommand(DrawOp.Fill, dst, 0n, 0n, 1n, 1n, BigInt(RED))])), "preview after reject");
  assert.equal(previewAfter.fence, 2n, "失败不消耗 fence");

  /* 第一条有效 dispatch，第二条非法 copy：计数与数据均不变。 */
  const left = newBuffer(device, 32);
  const right = newBuffer(device, 32);
  const out = newBuffer(device, 32);
  upload(device, left, 0, u32Bytes([1, 2, 3, 4, 5, 6, 7, 8]));
  upload(device, right, 0, u32Bytes([8, 7, 6, 5, 4, 3, 2, 1]));
  const countersBefore = device.counters();
  const outBefore = download(device, out, 0, 32);
  expectFail(device.batch(encodeBatch([
    drawCommand(DrawOp.Dispatch, out, left, right, 8n, 0n),
    drawCommand(DrawOp.Copy, out, 0n, left, 0n, 33n),
  ])), Status.Invalid, "atomic reject dispatch+copy");
  assert.deepEqual(download(device, out, 0, 32), outBefore);
  assert.deepEqual(device.counters().dispatchCalls, countersBefore.dispatchCalls);
  assert.equal(device.counters().dispatchedElements, countersBefore.dispatchedElements);
  assert.deepEqual(device.counters().batches, countersBefore.batches);

  /* 批命令数上限 draws 与原子拒绝。 */
  const fill = (x) => drawCommand(DrawOp.Fill, dst, BigInt(x), 0n, 1n, 1n, BigInt(RED));
  const two = run(device, fill(0), fill(1));
  assert.equal(two.fence, 2n);
  const beforeOverflow = download(device, dst, 0, 64);
  expectFail(device.batch(encodeBatch([fill(0), fill(1), fill(2), fill(3), fill(0)])), Status.Overflow, "draws overflow");
  assert.deepEqual(download(device, dst, 0, 64), beforeOverflow);
  expectOk(device.validateBatch(encodeBatch([fill(2)])), "preview 3");
  assert.equal(expectOk(device.validateBatch(encodeBatch([fill(2)])), "preview 3 again").fence, 3n);

  /* fence 严格递增、按任意已发 fence 等待、单调完成时间。 */
  const first = submit(device, fill(0));
  const second = submit(device, fill(1));
  const third = submit(device, fill(2));
  assert.equal(first.fence, 3n);
  assert.equal(second.fence, 4n);
  assert.equal(third.fence, 5n);
  const waitThird = expectOk(device.wait(third.fence), "wait third");
  const waitFirst = expectOk(device.wait(first.fence, 0), "wait first timeout 0");
  const waitSecond = expectOk(device.wait(second.fence, 10), "wait second");
  assert.ok(waitFirst.finishedNs <= waitSecond.finishedNs);
  assert.ok(waitSecond.finishedNs <= waitThird.finishedNs);
  assert.equal(expectOk(device.wait(second.fence), "wait repeat").finishedNs, waitSecond.finishedNs);
  expectFail(device.wait(0n), Status.Invalid, "wait fence 0");
  expectFail(device.wait(99n), Status.Invalid, "wait unknown fence");
  expectFail(device.wait(third.fence, -1), Status.Invalid, "wait negative timeout");
  expectFail(device.wait(third.fence, Number.NaN), Status.Invalid, "wait NaN timeout");
  assert.equal(submit(device, fill(3)).fence, 6n);
}

/* -------------------------------------------------------------------------- */
/* 4. 延迟回收、挂起批与超时                                                   */
/* -------------------------------------------------------------------------- */
{
  const device = createDevice({ ...ExtensionConfig, draws: 4n, workItems: 4n }, { autoComplete: false, generation: 9n });
  const surface = newSurface(device, 2n, 2n, Format.Rgba8);
  const buffer = newBuffer(device, 8);
  assert.equal(device.usage().allocatedBytes, 24n);

  const submitted = submit(
    device,
    drawCommand(DrawOp.Clear, surface, BigInt(BLACK)),
    drawCommand(DrawOp.Fill, surface, 0n, 0n, 1n, 1n, BigInt(WHITE)),
    drawCommand(DrawOp.Fill, surface, 1n, 0n, 1n, 1n, BigInt(WHITE)),
    drawCommand(DrawOp.Copy, buffer, 0n, buffer, 0n, 8n),
  );
  assert.equal(submitted.fence, 1n);
  /* 失败批不增加引用。 */
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Fill, surface, 3n, 0n, 1n, 1n, BigInt(WHITE))])), Status.Invalid, "pending reject");
  assert.equal(expectOk(device.inspect(surface), "inspect pending surface").refs, 1 + 3);
  assert.equal(expectOk(device.inspect(buffer), "inspect pending buffer").refs, 1 + 2);
  assert.equal(device.usage().allocatedBytes, 24n);

  expectFail(device.wait(1n, 0), Status.Timeout, "pending wait timeout 0");
  expectFail(device.wait(1n, 100), Status.Timeout, "pending wait timeout");
  expectFail(device.complete(99n), Status.Invalid, "complete unknown fence");

  const dropped = expectOk(device.drop(surface), "drop pending surface");
  assert.equal(dropped.reclaimed, false);
  assert.equal(dropped.pendingRefs, 3);
  assert.equal(device.usage().allocatedBytes, 24n, "最后引用结束前仍计驻留");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Fill, surface, 0n, 0n, 1n, 1n, BigInt(WHITE))])), Status.Invalid, "dropped new ref rejected");

  const completed = expectOk(device.complete(1n), "complete fence 1");
  assert.equal(completed.completed, 1n);
  assert.equal(device.usage().allocatedBytes, 8n, "surface 已回收，buffer 仍驻留");
  const waited = expectOk(device.wait(1n), "wait completed");
  assert.ok(waited.finishedNs > 0n);
  assert.equal(expectOk(device.complete(1n), "complete already done").completed, 0n);
}

/* -------------------------------------------------------------------------- */
/* 5. 设备丢失、换代与 LOST                                                    */
/* -------------------------------------------------------------------------- */
{
  const device = createDevice({ ...ExtensionConfig, draws: 8n }, { autoComplete: false, generation: 7n });
  const oldSurface = newSurface(device, 2n, 2n, Format.Rgba8);
  const oldBuffer = newBuffer(device, 16);
  upload(device, oldBuffer, 0, Uint8Array.from([1, 2, 3, 4]));

  const f1 = submit(device, drawCommand(DrawOp.Clear, oldSurface, BigInt(RED)));
  expectOk(device.complete(f1.fence), "complete f1");
  expectOk(device.wait(f1.fence), "wait f1");
  const f2 = submit(device, drawCommand(DrawOp.Fill, oldSurface, 0n, 0n, 1n, 1n, BigInt(WHITE)));
  assert.equal(f1.fence, 1n);
  assert.equal(f2.fence, 2n);

  const lost = expectOk(device.loseDevice(), "lose device");
  assert.equal(lost.generation, 8n);
  assert.equal(device.generation, 8n);
  assert.equal(device.usage().residentBytes, 0n);
  assert.equal(device.usage().allocatedBytes, 0n);
  expectFail(device.wait(f1.fence), Status.Lost, "old completed fence LOST");
  expectFail(device.wait(f2.fence), Status.Lost, "old pending fence LOST");
  expectFail(device.complete(f2.fence), Status.Lost, "complete old fence LOST");
  expectFail(device.upload(oldBuffer, 0n, Uint8Array.of(9)), Status.Lost, "old handle upload LOST");
  expectFail(device.download(oldBuffer, 0n, 4n), Status.Lost, "old handle download LOST");
  expectFail(device.drop(oldSurface), Status.Lost, "old handle drop LOST");
  expectFail(device.inspect(oldSurface), Status.Lost, "old handle inspect LOST");
  expectFail(device.surfaceLayout(oldSurface), Status.Lost, "old handle layout LOST");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Fill, oldSurface, 0n, 0n, 1n, 1n, BigInt(WHITE))])), Status.Lost, "old handle batch LOST");

  const freshSurface = newSurface(device, 1n, 1n, Format.Rgba8);
  const freshBuffer = newBuffer(device, 8);
  assert.notEqual(freshSurface, oldSurface);
  assert.equal(freshSurface >> 32n, 8n);
  assert.equal(oldSurface >> 32n, 7n);
  assert.equal(expectOk(device.inspect(freshSurface), "inspect new surface").refs, 1);
  const f3 = submit(device, drawCommand(DrawOp.Clear, freshSurface, BigInt(BLUE)));
  assert.equal(f3.fence, 3n, "fence 在绑定内继续严格递增");
  expectOk(device.complete(f3.fence), "complete f3");
  expectOk(device.wait(f3.fence), "wait f3");
  upload(device, freshBuffer, 0, Uint8Array.of(7, 8));
  assert.deepEqual(Array.from(download(device, freshBuffer, 0, 2)), [7, 8]);
  assert.deepEqual(Array.from(download(device, freshSurface, 0, 4)), [0, 0, 255, 255]);

  const lostAgain = expectOk(device.loseDevice(), "lose again");
  assert.equal(lostAgain.generation, 9n);
  expectFail(device.wait(f3.fence), Status.Lost, "gen8 fence LOST after gen9");
  expectFail(device.upload(freshBuffer, 0n, Uint8Array.of(1)), Status.Lost, "gen8 handle LOST after gen9");

  /* 任意初始代与异常参数。 */
  const arbitrary = createDevice(ExtensionConfig, { generation: 0xabcdefn });
  const handle = newBuffer(arbitrary, 4);
  assert.equal(handle >> 32n, 0xabcdefn);
  const direct = newSurface(arbitrary, 1n, 1n, Format.Rgba8);
  run(arbitrary, drawCommand(DrawOp.Clear, direct, BigInt(RED)));
  assert.deepEqual(Array.from(download(arbitrary, direct, 0, 4)), [255, 0, 0, 255]);
  assert.throws(() => createDevice(ExtensionConfig, { generation: 0n }));
  assert.throws(() => createDevice(ExtensionConfig, { generation: 0xffffffffn }));
  assert.throws(() => createDevice({ ...ExtensionConfig, compute: 2 }));
}

/* -------------------------------------------------------------------------- */
/* 6. Draw 登记：clear/fill/blend/compose/glyphs/copy 像素与校验               */
/* -------------------------------------------------------------------------- */
{
  const device = createDevice(ExtensionConfig);
  const dst = newSurface(device, 4n, 4n, Format.Rgba8);
  run(device, drawCommand(DrawOp.Clear, dst, BigInt(WHITE)));
  run(device, drawCommand(DrawOp.Fill, dst, 1n, 1n, 2n, 2n, BigInt(RED)));
  const pixels = bytesToU32(download(device, dst, 0, 64), 16);
  assert.equal(pixels[0], WHITE);
  assert.equal(pixels[1], WHITE);
  assert.equal(pixels[5], RED);
  assert.equal(pixels[6], RED);
  assert.equal(pixels[9], RED);
  assert.equal(pixels[10], RED);
  assert.equal(pixels[15], WHITE);
  assert.equal(pixels[4], WHITE);

  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Clear, dst, 0x100000000n)])), Status.Invalid, "rgba high word");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Clear, dst, BigInt(packRgba(255, 0, 0, 128)))])), Status.Invalid, "rgba non-premultiplied");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Fill, dst, 0n, 0n, 0n, 1n, BigInt(RED))])), Status.Invalid, "fill zero width");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Fill, dst, 3n, 0n, 2n, 1n, BigInt(RED))])), Status.Invalid, "fill out of bounds");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Fill, dst, U64Max, 0n, 1n, 1n, BigInt(RED))])), Status.Overflow, "fill rect overflow");

  /* blend 精确：预乘红 alpha=128 覆盖不透明黑。 */
  const blendDst = newSurface(device, 2n, 1n, Format.Rgba8);
  const blendSrc = newSurface(device, 1n, 1n, Format.Rgba8);
  run(device, drawCommand(DrawOp.Clear, blendDst, BigInt(BLACK)));
  const redHalf = packRgba(128, 0, 0, 128);
  upload(device, blendSrc, 0, u32Bytes([redHalf]));
  run(device, drawCommand(DrawOp.Blend, blendDst, 0n, 0n, blendSrc, 0n, 0n, 1n, 1n));
  const blended = bytesToU32(download(device, blendDst, 0, 8), 2);
  assert.deepEqual(Array.from(blended), [packRgba(128, 0, 0, 255), BLACK]);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Blend, blendDst, 0n, 0n, blendDst, 0n, 0n, 1n, 1n)])), Status.Invalid, "blend self");
  const a8Surf = newSurface(device, 1n, 1n, Format.A8);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Blend, a8Surf, 0n, 0n, blendSrc, 0n, 0n, 1n, 1n)])), Status.Invalid, "blend dst format");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Blend, blendDst, 0n, 0n, a8Surf, 0n, 0n, 1n, 1n)])), Status.Invalid, "blend src format");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Clear, a8Surf, BigInt(WHITE))])), Status.Invalid, "clear A8 invalid");

  /* compose 依序混合与列表校验。 */
  const composeDst = newSurface(device, 3n, 1n, Format.Rgba8);
  const composeSrc1 = newSurface(device, 1n, 1n, Format.Rgba8);
  const composeSrc2 = newSurface(device, 1n, 1n, Format.Rgba8);
  run(device, drawCommand(DrawOp.Clear, composeDst, BigInt(BLACK)));
  upload(device, composeSrc1, 0, u32Bytes([redHalf]));
  upload(device, composeSrc2, 0, u32Bytes([GREEN]));
  const list = newBuffer(device, 112);
  upload(device, list, 0, composeListBytes([
    [composeSrc1, 0, 0, 0, 0, 1, 1],
    [composeSrc2, 2, 0, 0, 0, 1, 1],
  ]));
  run(device, drawCommand(DrawOp.Compose, composeDst, list, 2n));
  assert.deepEqual(Array.from(bytesToU32(download(device, composeDst, 0, 12), 3)), [
    packRgba(128, 0, 0, 255), BLACK, GREEN,
  ]);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Compose, composeDst, list, 0n)])), Status.Invalid, "compose count 0");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Compose, composeDst, list, 257n)])), Status.Overflow, "compose layers overflow");
  const shortList = newBuffer(device, 56);
  upload(device, shortList, 0, composeListBytes([[composeSrc1, 0, 0, 0, 0, 1, 1]]));
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Compose, composeDst, shortList, 2n)])), Status.Invalid, "compose list short");
  const selfList = newBuffer(device, 56);
  upload(device, selfList, 0, composeListBytes([[composeDst, 0, 0, 0, 0, 1, 1]]));
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Compose, composeDst, selfList, 1n)])), Status.Invalid, "compose self src");

  /* glyphs：A8 覆盖率调制颜色后 blend，列表从缓冲起点读。 */
  const glyphDst = newSurface(device, 3n, 1n, Format.Rgba8);
  const atlas = newSurface(device, 2n, 1n, Format.A8);
  run(device, drawCommand(DrawOp.Clear, glyphDst, BigInt(BLACK)));
  upload(device, atlas, 0, Uint8Array.of(255, 128));
  const glyphList = newBuffer(device, 96);
  upload(device, glyphList, 0, glyphListBytes([[0, 0, 0, 0, 1, 1], [1, 0, 1, 0, 1, 1]]));
  run(device, drawCommand(DrawOp.Glyphs, glyphDst, atlas, glyphList, 2n, BigInt(WHITE)));
  assert.deepEqual(Array.from(bytesToU32(download(device, glyphDst, 0, 12), 3)), [
    packRgba(255, 255, 255, 255), packRgba(128, 128, 128, 255), BLACK,
  ]);
  const wrongAtlas = newSurface(device, 1n, 1n, Format.Rgba8);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Glyphs, glyphDst, wrongAtlas, glyphList, 1n, BigInt(WHITE))])), Status.Invalid, "glyphs atlas format");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Glyphs, glyphDst, atlas, glyphList, 1n, BigInt(packRgba(255, 0, 0, 128)))])), Status.Invalid, "glyphs rgba invalid");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Glyphs, glyphDst, atlas, glyphList, 0n, BigInt(WHITE))])), Status.Invalid, "glyphs count 0");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Glyphs, glyphDst, atlas, glyphList, 16385n, BigInt(WHITE))])), Status.Overflow, "glyphs limit overflow");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Glyphs, glyphDst, atlas, glyphList, 3n, BigInt(WHITE))])), Status.Invalid, "glyphs list short");

  /* copy 重叠如快照。 */
  const scratch = newBuffer(device, 8);
  const bytes8 = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  upload(device, scratch, 0, bytes8);
  run(device, drawCommand(DrawOp.Copy, scratch, 2n, scratch, 0n, 6n));
  assert.deepEqual(Array.from(download(device, scratch, 0, 8)), [1, 2, 1, 2, 3, 4, 5, 6]);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Copy, scratch, 0n, scratch, 0n, 0n)])), Status.Invalid, "copy zero length");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Copy, dst, 0n, dst, 0n, 8n)])), Status.Invalid, "copy surface invalid");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Copy, scratch, U64Max, scratch, 0n, 1n)])), Status.Overflow, "copy range overflow");
}

/* -------------------------------------------------------------------------- */
/* 7. triangles：共享边、深度、贴图、几何校验与 4096 节点批                     */
/* -------------------------------------------------------------------------- */
{
  const device = createDevice(ExtensionConfig);
  const quad = quadGeometry(packRgba(128, 128, 128, 128));
  const verticesBuf = newBuffer(device, quad.vertices.length);
  const indicesBuf = newBuffer(device, quad.indices.length);
  upload(device, verticesBuf, 0, quad.vertices);
  upload(device, indicesBuf, 0, quad.indices);
  const dst = newSurface(device, 2n, 2n, Format.Rgba8);
  run(device, drawCommand(DrawOp.Clear, dst, BigInt(BLACK)));
  run(device, drawCommand(DrawOp.Triangles, dst, verticesBuf, indicesBuf, 6n, 0n, 0n));
  const covered = bytesToU32(download(device, dst, 0, 16), 4);
  for (const pixel of covered) {
    assert.deepEqual(
      [pixel & 0xff, (pixel >>> 8) & 0xff, (pixel >>> 16) & 0xff, (pixel >>> 24) & 0xff],
      [128, 128, 128, 255],
      "共享对角边与上下左边必须恰好覆盖一次",
    );
  }

  /* 深度：初始 1.0，严格小于才更新。 */
  const depthDst = newSurface(device, 1n, 1n, Format.Rgba8);
  const depth = newSurface(device, 1n, 1n, Format.DepthF32);
  run(device, drawCommand(DrawOp.Clear, depthDst, BigInt(BLACK)));
  upload(device, depth, 0, f32Bytes([1]));
  const nearVerts = coverTriangle(0.25, GREEN);
  const farVerts = coverTriangle(0.75, RED);
  const nearerVerts = coverTriangle(0.125, BLUE);
  const nearV = newBuffer(device, 72);
  const farV = newBuffer(device, 72);
  const nearerV = newBuffer(device, 72);
  const triIndices = newBuffer(device, 12);
  upload(device, nearV, 0, nearVerts.vertices);
  upload(device, farV, 0, farVerts.vertices);
  upload(device, nearerV, 0, nearerVerts.vertices);
  upload(device, triIndices, 0, nearVerts.indices);
  run(device, drawCommand(DrawOp.Triangles, depthDst, nearV, triIndices, 3n, 0n, depth));
  assert.deepEqual(Array.from(bytesToU32(download(device, depthDst, 0, 4), 1)), [GREEN]);
  assert.deepEqual(Array.from(bytesToF32(download(device, depth, 0, 4), 1)), [0.25]);
  run(device, drawCommand(DrawOp.Triangles, depthDst, farV, triIndices, 3n, 0n, depth));
  assert.deepEqual(Array.from(bytesToU32(download(device, depthDst, 0, 4), 1)), [GREEN], "较远深度不更新");
  assert.deepEqual(Array.from(bytesToF32(download(device, depth, 0, 4), 1)), [0.25]);
  run(device, drawCommand(DrawOp.Triangles, depthDst, nearerV, triIndices, 3n, 0n, depth));
  assert.deepEqual(Array.from(bytesToU32(download(device, depthDst, 0, 4), 1)), [BLUE]);
  assert.deepEqual(Array.from(bytesToF32(download(device, depth, 0, 4), 1)), [0.125]);

  /* 深度数据必须有限且 [0,1]；错误格式/尺寸/句柄拒绝。 */
  const badDepth = newSurface(device, 1n, 1n, Format.DepthF32);
  upload(device, badDepth, 0, f32Bytes([Number.NaN]));
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, depthDst, nearV, triIndices, 3n, 0n, badDepth)])), Status.Invalid, "depth NaN");
  upload(device, badDepth, 0, f32Bytes([1.5]));
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, depthDst, nearV, triIndices, 3n, 0n, badDepth)])), Status.Invalid, "depth >1");
  upload(device, badDepth, 0, f32Bytes([-0.1]));
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, depthDst, nearV, triIndices, 3n, 0n, badDepth)])), Status.Invalid, "depth <0");
  const wrongDepthFormat = newSurface(device, 1n, 1n, Format.Rgba8);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, depthDst, nearV, triIndices, 3n, 0n, wrongDepthFormat)])), Status.Invalid, "depth format");
  const wrongDepthSize = newSurface(device, 2n, 1n, Format.DepthF32);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, depthDst, nearV, triIndices, 3n, 0n, wrongDepthSize)])), Status.Invalid, "depth size");

  /* 贴图：1x1 红贴图乘白顶点色。 */
  const texDst = newSurface(device, 1n, 1n, Format.Rgba8);
  run(device, drawCommand(DrawOp.Clear, texDst, BigInt(BLACK)));
  const texture = newSurface(device, 1n, 1n, Format.Rgba8);
  upload(device, texture, 0, u32Bytes([RED]));
  const whiteVerts = coverTriangle(0.5, WHITE);
  const whiteV = newBuffer(device, 72);
  upload(device, whiteV, 0, whiteVerts.vertices);
  run(device, drawCommand(DrawOp.Triangles, texDst, whiteV, triIndices, 3n, texture, 0n));
  assert.deepEqual(Array.from(bytesToU32(download(device, texDst, 0, 4), 1)), [RED]);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, whiteV, triIndices, 3n, texDst, 0n)])), Status.Invalid, "texture self");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, whiteV, triIndices, 3n, depth, 0n)])), Status.Invalid, "texture format");

  /* 几何与索引校验。 */
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, whiteV, triIndices, 0n, 0n, 0n)])), Status.Invalid, "triangles count 0");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, whiteV, triIndices, 4n, 0n, 0n)])), Status.Invalid, "triangles count not multiple 3");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, whiteV, triIndices, 6n, 0n, 0n)])), Status.Invalid, "indices buffer short");
  const badIndex = newBuffer(device, 12);
  upload(device, badIndex, 0, u32Bytes([0, 1, 3]));
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, whiteV, badIndex, 3n, 0n, 0n)])), Status.Invalid, "index out of range");
  const badVertexBuf = newBuffer(device, 24);
  const badVertices = vertexBytes([{ x: 0, y: 0, z: 1.5, u: 0, v: 0, rgba: WHITE }]);
  upload(device, badVertexBuf, 0, badVertices);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, badVertexBuf, triIndices, 3n, 0n, 0n)])), Status.Invalid, "vertex z range");
  const badColorBuf = newBuffer(device, 24);
  upload(device, badColorBuf, 0, vertexBytes([{ x: 0, y: 0, z: 0.5, u: 0, v: 0, rgba: packRgba(255, 0, 0, 128) }]));
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, badColorBuf, triIndices, 3n, 0n, 0n)])), Status.Invalid, "vertex color premultiplied");
  const ragged = newBuffer(device, 25);
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Triangles, texDst, ragged, triIndices, 3n, 0n, 0n)])), Status.Invalid, "vertex buffer size");

  /* 4096 节点等价：单批 4096 条绘制命令不受旧节点常数限制。 */
  const nodeSurf = newSurface(device, 64n, 64n, Format.Rgba8);
  const nodeCommands = [];
  for (let index = 0; index < 4096; index += 1) {
    const x = index % 64;
    const y = Math.floor(index / 64);
    nodeCommands.push(drawCommand(DrawOp.Fill, nodeSurf, BigInt(x), BigInt(y), 1n, 1n, BigInt(packRgba(1, 0, 0, 1))));
  }
  const beforeNodes = device.counters();
  run(device, ...nodeCommands);
  assert.equal(device.counters().drawCommands - beforeNodes.drawCommands, 4096n);
  assert.deepEqual(Array.from(download(device, nodeSurf, 64 * 63 * 4 + 63 * 4, 4)), [1, 0, 0, 1]);
  /* 合成 256 层恰好持满 layers 上限。 */
  const layerSrc = newSurface(device, 1n, 1n, Format.Rgba8);
  upload(device, layerSrc, 0, u32Bytes([packRgba(1, 0, 0, 1)]));
  const layerList = newBuffer(device, 256 * 56);
  const layerEntries = Array.from({ length: 256 }, () => [layerSrc, 0, 0, 0, 0, 1, 1]);
  upload(device, layerList, 0, composeListBytes(layerEntries));
  const layerDst = newSurface(device, 1n, 1n, Format.Rgba8);
  run(device, drawCommand(DrawOp.Clear, layerDst, BigInt(BLACK)));
  run(device, drawCommand(DrawOp.Compose, layerDst, layerList, 256n));
  const layered = bytesToU32(download(device, layerDst, 0, 4), 1)[0];
  assert.equal((layered >>> 24) & 0xff, 255, "不透明底上合成后 alpha 保持 255");
  assert.ok((layered & 0xff) > 0, "256 层源色必须累积");
  expectOk(device.batch(encodeBatch([drawCommand(DrawOp.Compose, layerDst, layerList, 256n)])), "256 layers at limit");
  expectFail(device.batch(encodeBatch([drawCommand(DrawOp.Compose, layerDst, layerList, 257n)])), Status.Overflow, "layers 256+1");
}

/* -------------------------------------------------------------------------- */
/* 8. CPU 参考计算：1,048,576 元素、独立计数与设备批                            */
/* -------------------------------------------------------------------------- */
{
  const N = 1048576;
  const left = new Uint32Array(N);
  const right = new Uint32Array(N);
  const dst = new Uint32Array(N);
  for (let index = 0; index < N; index += 1) {
    left[index] = (index * 2654435761 + 12345) >>> 0;
    right[index] = (index * 40503 + (index & 0xff)) >>> 0;
  }
  const expected = {
    [DispatchOp.Add]: (a, b) => (a + b) >>> 0,
    [DispatchOp.Sub]: (a, b) => (a - b) >>> 0,
    [DispatchOp.Mul]: (a, b) => Math.imul(a, b) >>> 0,
    [DispatchOp.Xor]: (a, b) => (a ^ b) >>> 0,
  };
  const counters = createComputeCounters();
  const clock = () => process.hrtime.bigint();
  const dispatchTimes = [];
  for (const op of [DispatchOp.Add, DispatchOp.Sub, DispatchOp.Mul, DispatchOp.Xor]) {
    dst.fill(0xdeadbeef);
    const started = clock();
    const result = expectOk(referenceDispatch(left, right, dst, N, op, { counters, nowNs: clock }), `dispatch op ${op}`);
    dispatchTimes.push(clock() - started);
    assert.equal(result.elements, N);
    assert.ok(result.elapsedNs >= 0n);
    for (let index = 0; index < N; index += 1) {
      if (dst[index] !== expected[op](left[index], right[index])) {
        assert.fail(`dispatch op ${op} 元素 ${index} 不匹配`);
      }
    }
  }
  assert.equal(counters.dispatchCalls, 4);
  assert.equal(counters.dispatchedElements, BigInt(N * 4));
  assert.equal(counters.reduceCalls, 0);
  assert.equal(counters.reducedElements, 0n);
  assert.ok(counters.dispatchNs > 0n);
  assert.equal(counters.reduceNs, 0n);

  const reduceExpected = {
    [ReduceOp.Add]: (acc, value) => (acc + value) >>> 0,
    [ReduceOp.Min]: (acc, value) => (value < acc ? value : acc),
    [ReduceOp.Max]: (acc, value) => (value > acc ? value : acc),
    [ReduceOp.Xor]: (acc, value) => (acc ^ value) >>> 0,
  };
  const reduceIdentity = { [ReduceOp.Add]: 0, [ReduceOp.Min]: 0xffffffff, [ReduceOp.Max]: 0, [ReduceOp.Xor]: 0 };
  for (const op of [ReduceOp.Add, ReduceOp.Min, ReduceOp.Max, ReduceOp.Xor]) {
    let want = reduceIdentity[op];
    for (let index = 0; index < N; index += 1) want = reduceExpected[op](want, left[index]);
    const result = expectOk(referenceReduce(left, N, op, { counters, nowNs: clock }), `reduce op ${op}`);
    assert.equal(result.value >>> 0, want >>> 0, `reduce op ${op}`);
    assert.equal(result.elements, N);
    assert.ok(result.elapsedNs >= 0n);
  }
  assert.equal(counters.dispatchCalls, 4, "reduce 不改变 dispatch 计数");
  assert.equal(counters.dispatchedElements, BigInt(N * 4));
  assert.equal(counters.reduceCalls, 4);
  assert.equal(counters.reducedElements, BigInt(N * 4));
  assert.ok(counters.reduceNs > 0n);
  console.log(`gpu-protocol: 1M standalone dispatch x4=${counters.dispatchNs}ns (${dispatchTimes.map((ns) => String(ns)).join("/")}ns) reduce x4=${counters.reduceNs}ns`);
  const conformance = expectOk(referenceReduce(Uint32Array.of(0xffffffff, 2), 2, ReduceOp.Add), "reduce 0xffffffff+2");
  assert.equal(conformance.value, 1, "0xffffffff + 2 = 1");

  expectFail(referenceDispatch(left, right, dst, 0, 0), Status.Invalid, "dispatch n=0");
  expectFail(referenceDispatch(left, right, dst, 4, 4), Status.Invalid, "dispatch op 4");
  expectFail(referenceDispatch(left, right, dst, N + 1, 0), Status.Invalid, "dispatch range");
  expectFail(referenceReduce(left, 0, 0), Status.Invalid, "reduce n=0");
  expectFail(referenceReduce(left, 4, 4), Status.Invalid, "reduce op 4");
  expectFail(referenceReduce(left, N + 1, 0), Status.Invalid, "reduce range");
  assert.equal(counters.dispatchCalls, 4, "失败不增加计数");
  assert.equal(counters.reduceCalls, 4);

  /* 设备批内 1M 元素 dispatch / reduce 与单独计数。 */
  const device = createDevice(ExtensionConfig);
  const byteLength = N * 4;
  const leftBuf = newBuffer(device, byteLength);
  const rightBuf = newBuffer(device, byteLength);
  const outBuf = newBuffer(device, byteLength);
  upload(device, leftBuf, 0, u32Bytes(left));
  upload(device, rightBuf, 0, u32Bytes(right));
  const before = device.counters();
  const preview = expectOk(device.validateBatch(encodeBatch([
    drawCommand(DrawOp.Dispatch, outBuf, leftBuf, rightBuf, BigInt(N), BigInt(DispatchOp.Add)),
  ])), "device 1M preview");
  assert.equal(preview.commandCount, 1);
  assert.equal(preview.fence, 1n);
  const dispatchBatch = expectOk(device.batch(encodeBatch([
    drawCommand(DrawOp.Dispatch, outBuf, leftBuf, rightBuf, BigInt(N), BigInt(DispatchOp.Add)),
  ])), "device 1M dispatch batch");
  assert.equal(dispatchBatch.fence, 1n);
  assert.ok(expectOk(device.wait(dispatchBatch.fence), "wait device dispatch").finishedNs > 0n);
  const outValues = bytesToU32(download(device, outBuf, 0, byteLength), N);
  for (let index = 0; index < N; index += 1) {
    if (outValues[index] !== ((left[index] + right[index]) >>> 0)) {
      assert.fail(`device dispatch 元素 ${index} 不匹配`);
    }
  }
  const afterDispatch = device.counters();
  assert.equal(afterDispatch.dispatchCalls - before.dispatchCalls, 1n);
  assert.equal(afterDispatch.dispatchedElements - before.dispatchedElements, BigInt(N));
  assert.equal(afterDispatch.reduceCalls - before.reduceCalls, 0n);
  assert.equal(afterDispatch.reducedElements - before.reducedElements, 0n);
  assert.ok(afterDispatch.dispatchNs > before.dispatchNs, "默认逻辑时钟记录 dispatch 耗时");
  assert.equal(afterDispatch.dispatchNs - before.dispatchNs, 1n, "dispatch 起止各一次时钟");

  const resultBuf = newBuffer(device, 4);
  const reduceBatch = expectOk(device.batch(encodeBatch([
    drawCommand(DrawOp.Reduce, resultBuf, leftBuf, BigInt(N), BigInt(ReduceOp.Xor)),
  ])), "device 1M reduce batch");
  assert.equal(reduceBatch.fence, 2n);
  expectOk(device.wait(reduceBatch.fence), "wait device reduce");
  let wantedXor = 0;
  for (let index = 0; index < N; index += 1) wantedXor = (wantedXor ^ left[index]) >>> 0;
  assert.equal(bytesToU32(download(device, resultBuf, 0, 4), 1)[0], wantedXor);
  const afterReduce = device.counters();
  assert.equal(afterReduce.reduceCalls - afterDispatch.reduceCalls, 1n);
  assert.equal(afterReduce.reducedElements - afterDispatch.reducedElements, BigInt(N));
  assert.equal(afterReduce.dispatchCalls - afterDispatch.dispatchCalls, 0n, "reduce 不改 dispatch 计数");
  assert.ok(afterReduce.reduceNs > afterDispatch.reduceNs);
  /* 归约同批目标与源重叠拒绝。 */
  expectFail(device.batch(encodeBatch([
    drawCommand(DrawOp.Reduce, leftBuf, leftBuf, BigInt(N), BigInt(ReduceOp.Add)),
  ])), Status.Invalid, "reduce overlap");
  expectFail(device.batch(encodeBatch([
    drawCommand(DrawOp.Dispatch, leftBuf, leftBuf, rightBuf, BigInt(N), BigInt(DispatchOp.Add)),
  ])), Status.Invalid, "dispatch overlap dst");
  expectFail(device.batch(encodeBatch([
    drawCommand(DrawOp.Dispatch, outBuf, leftBuf, rightBuf, ExtensionConfig.workItems + 1n, BigInt(DispatchOp.Add)),
  ])), Status.Overflow, "dispatch workItems overflow");

  /* workItems 与缓冲边界小配置。 */
  const small = createDevice({ ...ExtensionConfig, workItems: 8n, draws: 8n, compute: 1 });
  const sLeft = newBuffer(small, 32);
  const sRight = newBuffer(small, 32);
  const sOut = newBuffer(small, 32);
  upload(small, sLeft, 0, u32Bytes([1, 2, 3, 4, 5, 6, 7, 8]));
  upload(small, sRight, 0, u32Bytes([8, 8, 8, 8, 8, 8, 8, 8]));
  run(small, drawCommand(DrawOp.Dispatch, sOut, sLeft, sRight, 8n, BigInt(DispatchOp.Add)));
  assert.deepEqual(Array.from(bytesToU32(download(small, sOut, 0, 32), 8)), [9, 10, 11, 12, 13, 14, 15, 16]);
  expectFail(small.batch(encodeBatch([drawCommand(DrawOp.Dispatch, sOut, sLeft, sRight, 9n, 0n)])), Status.Overflow, "workItems 8+1");
  expectFail(small.batch(encodeBatch([drawCommand(DrawOp.Dispatch, sOut, sLeft, sRight, 0n, 0n)])), Status.Invalid, "workItems 0");
  const tooSmall = newBuffer(small, 28);
  expectFail(small.batch(encodeBatch([drawCommand(DrawOp.Dispatch, sOut, sLeft, tooSmall, 8n, 0n)])), Status.Invalid, "dispatch buffer short");
  run(small, drawCommand(DrawOp.Reduce, tooSmall, sLeft, 8n, 0n));
  assert.equal(bytesToU32(download(small, tooSmall, 0, 4), 1)[0], 36, "reduce 输出一个字，目标只需 4 B");
  const tiny = newBuffer(small, 2);
  expectFail(small.batch(encodeBatch([drawCommand(DrawOp.Reduce, tiny, sLeft, 8n, 0n)])), Status.Invalid, "reduce dst < 4");
  expectFail(small.batch(encodeBatch([drawCommand(DrawOp.Dispatch, sOut, sLeft, sRight, 8n, 4n)])), Status.Invalid, "dispatch bad op");
}

/* -------------------------------------------------------------------------- */
/* 9. no-GPU / compute=0：图形可用，计算明确 UNSUPPORTED                         */
/* -------------------------------------------------------------------------- */
{
  const disabled = createDevice({ ...ExtensionConfig, compute: 0, draws: 8n });
  const surf = newSurface(disabled, 2n, 2n, Format.Rgba8);
  const buf = newBuffer(disabled, 16);
  run(disabled, drawCommand(DrawOp.Clear, surf, BigInt(GREEN)));
  run(disabled, drawCommand(DrawOp.Fill, surf, 0n, 0n, 1n, 1n, BigInt(RED)));
  const pixels = bytesToU32(download(disabled, surf, 0, 16), 4);
  assert.deepEqual(Array.from(pixels), [RED, GREEN, GREEN, GREEN]);
  run(disabled, drawCommand(DrawOp.Copy, buf, 0n, buf, 0n, 16n));
  const buf2 = newBuffer(disabled, 16);
  upload(disabled, buf2, 0, Uint8Array.from([1, 2, 3, 4]));
  run(disabled, drawCommand(DrawOp.Copy, buf, 4n, buf2, 0n, 4n));
  assert.deepEqual(Array.from(download(disabled, buf, 4, 4)), [1, 2, 3, 4]);
  const fenceBefore = disabled.counters().batches;
  const computeBuffer = newBuffer(disabled, 16);
  expectFail(disabled.batch(encodeBatch([
    drawCommand(DrawOp.Dispatch, computeBuffer, computeBuffer, computeBuffer, 4n, 0n),
    drawCommand(DrawOp.Clear, surf, BigInt(BLUE)),
  ])), Status.Unsupported, "compute disabled dispatch");
  expectFail(disabled.batch(encodeBatch([
    drawCommand(DrawOp.Reduce, computeBuffer, computeBuffer, 4n, 0n),
  ])), Status.Unsupported, "compute disabled reduce");
  assert.equal(disabled.counters().batches, fenceBefore, "UNSUPPORTED 批不提交");
  assert.deepEqual(Array.from(bytesToU32(download(disabled, surf, 0, 16), 4)), [RED, GREEN, GREEN, GREEN], "同批图形也不得部分提交");
  expectOk(disabled.validateBatch(encodeBatch([drawCommand(DrawOp.Fill, surf, 1n, 1n, 1n, 1n, BigInt(BLUE))])), "preview graphics still ok");

  /* 无 GPU 基础软件绘制端点：默认 compute=0，图形照常，计算 UNSUPPORTED。 */
  const cpu = createCpuReferenceEndpoint();
  assert.equal(cpu.mode, "cpu-reference");
  assert.equal(cpu.protocolId, "ZGP2");
  assert.equal(cpu.config.compute, 0);
  assert.ok(cpu.config.edge >= SoftwareConfig.edge);
  const cpuSurface = newSurface(cpu, 4n, 4n, Format.Rgba8);
  run(cpu, drawCommand(DrawOp.Clear, cpuSurface, BigInt(WHITE)));
  run(cpu, drawCommand(DrawOp.Fill, cpuSurface, 0n, 0n, 2n, 2n, BigInt(RED)));
  assert.deepEqual(Array.from(bytesToU32(download(cpu, cpuSurface, 0, 64), 16)).slice(0, 5), [
    RED, RED, WHITE, WHITE, RED,
  ]);
  const cpuBuf = newBuffer(cpu, 16);
  expectFail(cpu.batch(encodeBatch([
    drawCommand(DrawOp.Dispatch, cpuBuf, cpuBuf, cpuBuf, 4n, 0n),
  ])), Status.Unsupported, "cpu endpoint compute disabled");
  expectFail(cpu.batch(encodeBatch([
    drawCommand(DrawOp.Reduce, cpuBuf, cpuBuf, 4n, 0n),
  ])), Status.Unsupported, "cpu endpoint reduce disabled");
  const cpuFence = submit(cpu, drawCommand(DrawOp.Fill, cpuSurface, 3n, 3n, 1n, 1n, BigInt(BLUE)));
  expectOk(cpu.wait(cpuFence.fence, 0), "cpu endpoint wait");
  assert.equal(cpu.mode, "cpu-reference");
  assert.equal(cpu.generation, 1n);
  const cpuLost = expectOk(cpu.loseDevice(), "cpu lose device");
  assert.equal(cpuLost.generation, 2n);
  assert.equal(cpu.generation, 2n, "CPU 端点代必须随丢失更新");
  expectFail(cpu.wait(cpuFence.fence), Status.Lost, "cpu old fence LOST");
  expectFail(cpu.upload(cpuSurface, 0n, Uint8Array.of(1)), Status.Lost, "cpu old handle LOST");
}

/* -------------------------------------------------------------------------- */
/* 10. 计量细节：复制、回读与回收精确合计                                       */
/* -------------------------------------------------------------------------- */
{
  const device = createDevice({ ...ExtensionConfig, draws: 8n });
  const buf = newBuffer(device, 100);
  const rgba = newSurface(device, 4n, 4n, Format.Rgba8);
  const a8 = newSurface(device, 2n, 2n, Format.A8);
  const depth = newSurface(device, 2n, 2n, Format.DepthF32);
  assert.deepEqual(device.usage(), { residentBytes: 184n, allocatedBytes: 184n, copiesBytes: 0n, readbacksBytes: 0n });
  upload(device, buf, 0, new Uint8Array(10));
  assert.deepEqual(device.usage(), { residentBytes: 184n, allocatedBytes: 184n, copiesBytes: 0n, readbacksBytes: 0n });
  download(device, buf, 0, 3n);
  assert.deepEqual(device.usage(), { residentBytes: 184n, allocatedBytes: 184n, copiesBytes: 0n, readbacksBytes: 3n });
  const dstBuf = newBuffer(device, 32);
  run(device, drawCommand(DrawOp.Copy, dstBuf, 0n, buf, 0n, 8n));
  assert.equal(device.usage().copiesBytes, 8n);
  run(device, drawCommand(DrawOp.Blit, rgba, 0n, 0n, rgba, 0n, 0n, 2n, 2n));
  assert.equal(device.usage().copiesBytes, 8n + 16n);
  expectOk(device.drop(a8), "drop a8");
  assert.equal(device.usage().allocatedBytes, 216n - 4n);
  assert.equal(device.usage().residentBytes, 216n - 4n);
  expectOk(device.drop(depth), "drop depth");
  expectOk(device.drop(rgba), "drop rgba");
  expectOk(device.drop(buf), "drop buf");
  expectOk(device.drop(dstBuf), "drop dstBuf");
  assert.deepEqual(device.usage(), { residentBytes: 0n, allocatedBytes: 0n, copiesBytes: 24n, readbacksBytes: 3n });
}

console.log("gpu-protocol: ZGP2 resources/fences/compute/draw validation ok");
