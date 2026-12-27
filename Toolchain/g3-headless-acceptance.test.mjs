/**
 * G3 headless/software/protocol acceptance fixture.
 *
 * Covers the parts of G3 that can be verified without a browser or real GPU:
 *   - foreground/background queues, three-surface rotation, independent outputs,
 *     damage union (including superseded queued frames), old-frame discard feedback
 *   - zero regular readback on the real WebGpuAccel snapshot/handoff path and
 *     the live GpuProtocolHost pixel path; explicit readback is counted separately
 *   - >4096 node-equivalent scenes (SceneTree, protocol fill batch, WebGPU instances)
 *   - 16K glyph batches (FontSession FontDraw and ZGP2 DrawOp.Glyphs)
 *   - >32 MiB font face in the device font session and CJK glyphs that are not
 *     downgraded to '?' (missing CJK falls back to explicit .notdef)
 *   - cross-tile texture edges with a small device maxTextureDimension2D
 *   - transparency, depth, occlusion
 *   - resolution changes (display epoch + protocol frame + 2K host scheduling)
 *   - device loss and rebuild (protocol host generation + WebGPU accel device)
 *   - software fallback endpoint with compute disabled returns UNSUPPORTED, while
 *     basic draw/display/input still run independently of GPU
 *
 * The WebGPU device here is a deterministic in-process stub (the same method as
 * Toolchain/webgpu-*.test.mjs): real GpuAccel/GpuProtocol/Display/Font code runs
 * and produces the pixels/counters; real browser/WebGPU hardware, 2K frame
 * rate, high refresh and 60 s mixed-frame-rate runs remain external hardware-slot
 * acceptance items and are reported separately below.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

globalThis.window = {
  setTimeout: () => 0,
  clearTimeout: () => {},
};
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
globalThis.createImageBitmap = async (bitmap) => ({
  ...bitmap,
  width: bitmap.width,
  height: bitmap.height,
  cloned: true,
  close() {},
});

/* -------------------------------------------------------------------------- */
/* 1. Load the real modules through one bundle                                 */
/* -------------------------------------------------------------------------- */

const entrySource = `
export { ZerOS as Protocol } from "./ZerOS-PRO/Hardware/Gpu/Structure/GpuProtocol";
export { ZerOS as Host } from "./ZerOS-PRO/Hardware/Gpu/Host/GpuProtocolHost";
export { ZerOS as FontSessionMod } from "./ZerOS-PRO/Hardware/Gpu/Font/FontSession";
export { ZerOS as FontBytesMod } from "./ZerOS-PRO/Hardware/Gpu/Font/FontBytes";
export { ZerOS as Scene } from "./ZerOS-PRO/Hardware/Gpu/Structure/SceneTree";
export { ZerOS as SwapchainMod } from "./ZerOS-PRO/Hardware/Display/Structure/DisplaySwapchain";
export { ZerOS as DisplayProtocolMod } from "./ZerOS-PRO/Hardware/Display/Structure/DisplayProtocol";
export { ZerOS as DisplayDeviceMod } from "./ZerOS-PRO/Hardware/Display/Device/DisplayDevice";
export { ZerOS as AccelMod } from "./ZerOS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel";
export { ZerOS as InputBridgeMod } from "./ZerOS-PRO/Hardware/Keyboard/Host/InputHostBridge";
export { ZerOS as InputProtocolMod } from "./ZerOS-PRO/Hardware/Keyboard/Structure/InputProtocol";
`;
const { outputFiles } = await build({
  stdin: {
    contents: entrySource,
    resolveDir: repo,
    sourcefile: "g3-headless-acceptance-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const loaded = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));

const Protocol = loaded.Protocol.Hardware.Gpu.Protocol;
const HostModule = loaded.Host.Hardware.Gpu;
const FontSessionMod = loaded.FontSessionMod.Hardware.Gpu;
const FontBytesMod = loaded.FontBytesMod.Hardware.Gpu;
const SceneModule = loaded.Scene.Hardware.Gpu;
const DisplayModule = loaded.DisplayProtocolMod.Hardware.Display;
const SwapchainModule = loaded.SwapchainMod.Hardware.Display;
const DisplayDeviceModule = loaded.DisplayDeviceMod.Hardware.Display;
const AccelModule = loaded.AccelMod.Hardware.Gpu;

const {
  createDevice,
  createCpuReferenceEndpoint,
  encodeBatch,
  drawCommand,
  drawParamCount,
  DrawOp,
  Format,
  DispatchOp,
  ReduceOp,
  Status,
  ExtensionConfig,
  SoftwareConfig,
  packRgba,
  surfaceFormatInfo,
} = Protocol;
const {
  DisplaySwapchain,
  SwapchainSurfaceCount,
} = SwapchainModule;
const {
  createDisplayProtocolCore,
  unionDamageRects,
  Zdp2Status,
} = DisplayModule;
const { DisplayDevice } = DisplayDeviceModule;
const { createFontSession, fontParameter } = FontSessionMod;
const { stageFontBytes } = FontBytesMod;
const { resetScene, spawnBox, spawnText, paintNode, glyphNode, rasterScene } = SceneModule;
const { KeyboardHostQueue } = loaded.InputBridgeMod.Hardware.Keyboard;
const { PointerHostQueue } = loaded.InputBridgeMod.Hardware.Pointer;
const {
  accel,
  resize: resizeAccel,
  flushScreen,
  snapshot: snapshotAccel,
  handoffSnapshot,
  accelResourceSnapshot,
} = AccelModule;
const { GpuProtocolHost } = HostModule;
const { Zkp2Action } = loaded.InputProtocolMod.Hardware.Keyboard;

function expectOk(result, label) {
  assert.equal(result.ok, true, `${label}: expected ok, got ${result.code} ${result.message ?? ""}`);
  return result.value;
}

const report = {
  protocolId: "ZGP2",
  displayProtocolId: "ZDP2",
  nodes: {},
  glyphs: {},
  font: {},
  texture: {},
  graphics: {},
  frames: {},
  resolution: {},
  readback: {},
  deviceLoss: {},
  input: {},
  softwareFallback: {},
};

const floatBits = (value) => {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value, true);
  return view.getBigInt64(0, true);
};

function u32Bytes(values) {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < values.length; index += 1) view.setUint32(index * 4, values[index] >>> 0, true);
  return bytes;
}

function f32Bytes(values) {
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < values.length; index += 1) view.setFloat32(index * 4, values[index], true);
  return bytes;
}

function bytesToU32(bytes, count) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Uint32Array(count);
  for (let index = 0; index < count; index += 1) out[index] = view.getUint32(index * 4, true);
  return out;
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
    const at = index * 24;
    view.setFloat32(at, vertex.x, true);
    view.setFloat32(at + 4, vertex.y, true);
    view.setFloat32(at + 8, vertex.z, true);
    view.setFloat32(at + 12, vertex.u, true);
    view.setFloat32(at + 16, vertex.v, true);
    const rgba = vertex.rgba;
    bytes[at + 20] = rgba & 0xff;
    bytes[at + 21] = (rgba >>> 8) & 0xff;
    bytes[at + 22] = (rgba >>> 16) & 0xff;
    bytes[at + 23] = (rgba >>> 24) & 0xff;
  }
  return bytes;
}

function glyphListBytes(entries) {
  const bytes = new Uint8Array(entries.length * 48);
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const [x, y, sx, sy, w, h] of entries) {
    view.setBigUint64(at, BigInt(x), true);
    view.setBigUint64(at + 8, BigInt(y), true);
    view.setBigUint64(at + 16, BigInt(sx), true);
    view.setBigUint64(at + 24, BigInt(sy), true);
    view.setBigUint64(at + 32, BigInt(w), true);
    view.setBigUint64(at + 40, BigInt(h), true);
    at += 48;
  }
  return bytes;
}

function run(device, ...commands) {
  const submitted = expectOk(device.batch(encodeBatch(commands)), "batch");
  const waited = expectOk(device.wait(submitted.fence), "wait");
  return { fence: submitted.fence, finishedNs: waited.finishedNs };
}

/* -------------------------------------------------------------------------- */
/* 2. Synthetic TrueType font builder (small, Chinese, >32 MiB pad table)      */
/* -------------------------------------------------------------------------- */

function zeros(count) {
  const out = [];
  for (let index = 0; index < count; index += 1) out.push(0);
  return out;
}

function pushU16(out, value) {
  out.push((value >>> 8) & 0xff, value & 0xff);
}

function pushI16(out, value) {
  pushU16(out, value < 0 ? value + 0x10000 : value);
}

function pushU32(out, value) {
  out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function rectangleGlyph(xMax, yMax) {
  const body = [];
  pushI16(body, 1);
  pushI16(body, 0);
  pushI16(body, 0);
  pushI16(body, xMax);
  pushI16(body, yMax);
  pushU16(body, 3);
  pushU16(body, 0);
  body.push(0x37, 0x37, 0x37, 0x27, 0, xMax, 0, xMax, 0, 0, yMax, 0);
  return body;
}

function packGlyphs(blobs) {
  const glyf = [];
  const loca = [];
  pushU32(loca, 0);
  for (const blob of blobs) {
    for (const value of blob) glyf.push(value);
    pushU32(loca, glyf.length);
  }
  return { glyf, loca };
}

function headTable(unitsPerEm, locaFormat) {
  const body = zeros(54);
  body[0] = 0;
  body[1] = 1;
  body[12] = 0x5f;
  body[13] = 0x0f;
  body[14] = 0x3c;
  body[15] = 0xf5;
  body[18] = (unitsPerEm >> 8) & 0xff;
  body[19] = unitsPerEm & 0xff;
  body[50] = (locaFormat >> 8) & 0xff;
  body[51] = locaFormat & 0xff;
  return body;
}

function maxpTable(numGlyphs) {
  const body = zeros(32);
  body[0] = 0;
  body[1] = 1;
  body[4] = (numGlyphs >> 8) & 0xff;
  body[5] = numGlyphs & 0xff;
  return body;
}

function hheaTable(metrics) {
  const body = zeros(36);
  body[34] = (metrics >> 8) & 0xff;
  body[35] = metrics & 0xff;
  return body;
}

function hmtxTable(advances) {
  const body = [];
  for (const advance of advances) {
    pushU16(body, advance);
    pushI16(body, 0);
  }
  return body;
}

function format12(groups) {
  const body = [];
  pushU16(body, 12);
  pushU16(body, 0);
  pushU32(body, 16 + groups.length * 12);
  pushU32(body, 0);
  pushU32(body, groups.length);
  for (const group of groups) {
    pushU32(body, group.start);
    pushU32(body, group.end);
    pushU32(body, group.glyph);
  }
  return body;
}

function cmapTable(subtables) {
  const body = [];
  pushU16(body, 0);
  pushU16(body, subtables.length);
  let offset = 4 + subtables.length * 8;
  for (const subtable of subtables) {
    pushU16(body, subtable.platform);
    pushU16(body, subtable.encoding);
    pushU32(body, offset);
    offset += subtable.body.length;
  }
  for (const subtable of subtables) {
    for (const value of subtable.body) body.push(value);
  }
  return body;
}

function pow2AtMost(value) {
  let power = 1;
  while (power * 2 <= value) power *= 2;
  return power;
}

function assembleFont(parts, version = 0x00010000) {
  const count = parts.length;
  const search = pow2AtMost(count);
  const headerLength = 12 + count * 16;
  const header = new Uint8Array(headerLength);
  const view = new DataView(header.buffer);
  view.setUint32(0, version, false);
  view.setUint16(4, count, false);
  view.setUint16(6, search * 16, false);
  view.setUint16(8, Math.log2(search), false);
  view.setUint16(10, count * 16 - search * 16, false);
  let offset = headerLength;
  const bodies = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const body = part.body instanceof Uint8Array ? part.body : Uint8Array.from(part.body);
    const at = 12 + index * 16;
    for (let ch = 0; ch < 4; ch += 1) header[at + ch] = part.tag.charCodeAt(ch);
    view.setUint32(at + 4, 0, false);
    view.setUint32(at + 8, offset, false);
    view.setUint32(at + 12, body.length, false);
    const pad = (4 - (body.length % 4)) % 4;
    bodies.push({ body, pad });
    offset += body.length + pad;
  }
  const out = new Uint8Array(offset);
  out.set(header, 0);
  let cursor = headerLength;
  for (const entry of bodies) {
    out.set(entry.body, cursor);
    cursor += entry.body.length + entry.pad;
  }
  return out;
}

/** Glyph 0 is empty .notdef, glyph 1 is a full 64x64 square, glyph 2 a 32x32 square. */
function buildTestFont({ groups, padBytes = 0 }) {
  const blobs = [[], rectangleGlyph(64, 64), rectangleGlyph(32, 32)];
  const packed = packGlyphs(blobs);
  const parts = [
    { tag: "cmap", body: cmapTable([{ platform: 3, encoding: 10, body: format12(groups) }]) },
    { tag: "glyf", body: packed.glyf },
    { tag: "head", body: headTable(64, 1) },
    { tag: "hhea", body: hheaTable(blobs.length) },
    { tag: "hmtx", body: hmtxTable([0, 64, 64]) },
    { tag: "loca", body: packed.loca },
    { tag: "maxp", body: maxpTable(blobs.length) },
  ];
  if (padBytes > 0) parts.push({ tag: "pad ", body: new Uint8Array(padBytes) });
  return assembleFont(parts);
}

const chineseFont = buildTestFont({
  groups: [
    { start: 0x3f, end: 0x3f, glyph: 2 },
    { start: 0x4e2d, end: 0x4e2d, glyph: 1 },
    { start: 0x6587, end: 0x6587, glyph: 1 },
  ],
});
const bigFontBytes = buildTestFont({
  groups: [{ start: 0x41, end: 0x41, glyph: 1 }],
  padBytes: 33 * 1024 * 1024 + 4096,
});
assert.ok(bigFontBytes.length > 32 * 1024 * 1024, "big font fixture exceeds 32 MiB");

/* -------------------------------------------------------------------------- */
/* 3. Display swapchain: queues, rotation, outputs, damage union, feedback     */
/* -------------------------------------------------------------------------- */

{
  assert.equal(SwapchainSurfaceCount, 3);
  let clock = 1000;
  const swapchain = new DisplaySwapchain({ outputs: 2, nowNs: () => clock });
  assert.equal(swapchain.configure(1, 64, 32).status, Zdp2Status.Ok);
  assert.equal(swapchain.configure(2, 32, 64).status, Zdp2Status.Ok);

  /* Foreground replacement must union the discarded foreground damage. */
  swapchain.submitForeground(1, "fg-a", [{ x: 0, y: 0, w: 32, h: 32 }]);
  clock += 10;
  swapchain.submitForeground(1, "fg-b", [{ x: 32, y: 0, w: 32, h: 32 }]);
  const fgFirst = swapchain.presentNext(1);
  assert.equal(fgFirst.status, Zdp2Status.Ok);
  assert.equal(fgFirst.frame.payload, "fg-b");
  assert.equal(fgFirst.surfaceIndex, 0);
  assert.deepEqual(fgFirst.damage, [
    { x: 0, y: 0, w: 64, h: 32 },
  ], "foreground replacement keeps crossed damage union (covers full first frame)");
  assert.equal(fgFirst.frame.queuedAtNs, clock, "swapchain uses configured clock");
  swapchain.completePresent(1, fgFirst.fence, 2000);

  /* Background coalescing unions damage; foreground has priority; outputs independent. */
  swapchain.submitBackground(1, "bg-a", [{ x: 20, y: 5, w: 8, h: 8 }]);
  swapchain.submitBackground(1, "bg-b", [{ x: 40, y: 10, w: 8, h: 8 }]);
  swapchain.submitForeground(1, "fg-c", [{ x: 0, y: 16, w: 16, h: 8 }]);
  swapchain.submitForeground(2, "out2-a", [{ x: 0, y: 0, w: 32, h: 64 }]);
  const two = swapchain.presentNext(2);
  assert.equal(two.status, Zdp2Status.Ok);
  assert.equal(two.surfaceIndex, 0);
  assert.notEqual(two.surfaceId, fgFirst.surfaceId);
  swapchain.completePresent(2, two.fence, 2001);

  const fgSecond = swapchain.presentNext(1);
  assert.equal(fgSecond.status, Zdp2Status.Ok);
  assert.equal(fgSecond.frame.kind, "foreground");
  assert.equal(fgSecond.frame.payload, "fg-c");
  assert.equal(fgSecond.surfaceIndex, 1);
  /* Not completed: next present supersedes this pending ticket with visible=0 feedback. */
  const bgSecond = swapchain.presentNext(1);
  assert.equal(bgSecond.status, Zdp2Status.Ok);
  assert.equal(bgSecond.frame.kind, "background");
  assert.equal(bgSecond.frame.payload, "bg-b");
  assert.equal(bgSecond.surfaceIndex, 2);
  assert.equal(bgSecond.supersededTicket, fgSecond.ticket, "superseded pending ticket reported");
  assert.deepEqual(bgSecond.damage, [
    { x: 20, y: 5, w: 8, h: 8 },
    { x: 40, y: 10, w: 8, h: 8 },
    { x: 0, y: 16, w: 16, h: 8 },
  ], "superseded pending ticket damage is carried into the returned union");
  const supersededFeedback = swapchain.feedback(fgSecond.ticket);
  assert.equal(supersededFeedback.status, Zdp2Status.Ok);
  assert.equal(supersededFeedback.visible, 0, "old pending frame feedback reports discarded");
  swapchain.completePresent(1, bgSecond.fence, 3000);
  assert.equal(swapchain.feedback(bgSecond.ticket).visible, 1);
  assert.equal(swapchain.pending(1).ticket, 0);

  /* Third rotation returns to surface 0 after another present/complete. */
  swapchain.submitForeground(1, "fg-d", [{ x: 0, y: 0, w: 64, h: 32 }]);
  const fgThird = swapchain.presentNext(1);
  assert.equal(fgThird.surfaceIndex, 0, "three surfaces rotate 0-1-2-0");
  swapchain.completePresent(1, fgThird.fence, 3001);
  const stats = swapchain.stats();
  assert.equal(stats.discardedQueuedFrames, 2);
  assert.equal(stats.supersededTickets >= 1, true);
  assert.equal(swapchain.surfaces(1).length, 3);
  assert.equal(new Set(swapchain.surfaces(1).map((surface) => surface.id)).size, 3);
  assert.equal(swapchain.surfaces(2).length, 3);

  /* Reconfigure changes epoch and resets to surface 0. */
  const reconfigured = swapchain.configure(1, 128, 64);
  assert.equal(reconfigured.epoch, 2);
  swapchain.submitForeground(1, "fg-new", []);
  const fresh = swapchain.presentNext(1);
  assert.equal(fresh.surfaceIndex, 0);
  assert.deepEqual(fresh.damage, [{ x: 0, y: 0, w: 128, h: 64 }], "empty damage normalizes to full frame");
  swapchain.completePresent(1, fresh.fence, 4000);

  report.frames.swapchain = {
    outputs: 2,
    surfacesPerOutput: 3,
    presentedForeground: stats.presentedForeground,
    presentedBackground: stats.presentedBackground,
    discardedQueuedFrames: stats.discardedQueuedFrames,
    supersededTickets: stats.supersededTickets,
    latchedTickets: stats.latchedTickets,
    oldFrameFeedbackVisible: supersededFeedback.visible,
  };
}

/* Live DisplayDevice path: partial damage, three-surface rotation, resolution epoch. */
function makeDisplayDevice() {
  const device = new DisplayDevice();
  const context = {
    imageSmoothingEnabled: false,
    drawImage() {},
    createImageData(width, height) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    },
    putImageData(image) {
      this.lastImage = image;
      this.putCount = (this.putCount ?? 0) + 1;
    },
  };
  device.canvas = { width: 0, height: 0 };
  device.context = context;
  return { device, context };
}
{
  const { device } = makeDisplayDevice();
  device.SetResolution(64, 48);
  const external = new Uint32Array(64 * 48);
  external[0] = 0x102030;
  external[external.length - 1] = 0x405060;
  device.PresentFrame(external, [{ x: 20, y: 20, w: 10, h: 10 }, { x: 0, y: 0, w: 10, h: 10 }]);
  assert.equal(device.Epoch, 2);
  assert.deepEqual(device.LastDamage, [
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 20, y: 20, w: 10, h: 10 },
  ]);
  const partialTicket = device.LastTicket;
  assert.equal(device.Feedback(partialTicket).visible, 1);
  const patchBitmap = { width: 12, height: 8, close() {} };
  device.ShowPatch(30, 12, patchBitmap);
  assert.deepEqual(device.LastDamage, [{ x: 30, y: 12, w: 12, h: 8 }]);
  const surfaces = [];
  for (let index = 0; index < 4; index += 1) {
    device.Framebuffer[0] = index + 1;
    device.Redraw();
    surfaces.push(device.LastSurface);
  }
  assert.equal(surfaces.includes("out1-swap0") && surfaces.includes("out1-swap1") && surfaces.includes("out1-swap2"), true);
  device.SetResolution(128, 72);
  assert.equal(device.Width, 128);
  assert.equal(device.Height, 72);
  assert.equal(device.Epoch, 3);
  assert.equal(device.LastSurface, "out1-swap0", "resolution reset returns to swap0");
  assert.throws(() => device.SetResolution(0, 10), /分辨率超出协议范围/u);
  assert.equal(device.Epoch, 3);
  report.frames.display = {
    width: device.Width,
    height: device.Height,
    epoch: device.Epoch,
    surfacesObserved: surfaces,
    partialDamageRects: 1,
  };
}

/* -------------------------------------------------------------------------- */
/* 4. Protocol device: >4096 nodes, 16K glyphs, transparency/depth/occlusion   */
/* -------------------------------------------------------------------------- */

const WHITE = packRgba(255, 255, 255, 255);
const BLACK = packRgba(0, 0, 0, 255);
const RED = packRgba(255, 0, 0, 255);
const GREEN = packRgba(0, 255, 0, 255);
const BLUE = packRgba(0, 0, 255, 255);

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

{
  /* >4096 node-equivalent SceneTree: 5000 box nodes where the old cap was 4096. */
  const sceneWidth = 256;
  const sceneHeight = 256;
  resetScene(sceneWidth, sceneHeight);
  const lastNode = 5000;
  for (let index = 0; index < lastNode; index += 1) {
    const x = index % 100;
    const y = Math.floor(index / 100);
    const id = spawnBox(0, x, y, 1, 1, 0x102030);
    if (index === 0) assert.equal(id, 1);
    if (index === lastNode - 1) assert.equal(id, lastNode);
  }
  const raster = rasterScene();
  assert.equal(raster[49 * sceneWidth + 99], 0x102030, "5000-node scene rasterizes the last node");
  assert.equal(raster[0], 0x102030);

  /* >4096 node-equivalent protocol batch: 5000 fill draw commands. */
  const device = createDevice(ExtensionConfig);
  const nodeSurface = expectOk(device.surface(100n, 50n, Format.Rgba8), "node surface").handle;
  const nodeCommands = [];
  for (let index = 0; index < 5000; index += 1) {
    const x = index % 100;
    const y = Math.floor(index / 100);
    nodeCommands.push(drawCommand(DrawOp.Fill, nodeSurface, BigInt(x), BigInt(y), 1n, 1n, BigInt(packRgba(1, 2, 3, 255))));
  }
  const beforeNodes = device.counters();
  run(device, ...nodeCommands);
  assert.equal(device.counters().drawCommands - beforeNodes.drawCommands, 5000n);
  assert.equal(device.usage().readbacksBytes, 0n, "regular draw path performs zero readback");
  const lastNodePixel = expectOk(device.download(nodeSurface, BigInt(49 * 100 + 99) * 4n, 4n), "node pixel download").data;
  assert.deepEqual(Array.from(lastNodePixel), [1, 2, 3, 255]);
  assert.equal(device.usage().readbacksBytes, 4n, "only explicit download counts as readback");
  report.nodes.protocolBatch = 5000;
  report.nodes.sceneTree = lastNode;
}

{
  /* >4096 node-equivalent SceneTree glyph run: 16384 glyphs in one text node. */
  const sceneWidth = 512;
  const sceneHeight = 2048;
  resetScene(sceneWidth, sceneHeight);
  const text = spawnText(0, 0, 0, sceneWidth, sceneHeight);
  paintNode(text, 0xffffff, 0x000000);
  const glyphCount = 16384;
  for (let index = 0; index < glyphCount; index += 1) glyphNode(text, 0x41);
  const raster = rasterScene();
  const lastCellX = 63 * 8;
  const lastCellY = 255 * 8;
  let lastInk = 0;
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      if (raster[(lastCellY + y) * sceneWidth + lastCellX + x] === 0xffffff) lastInk += 1;
    }
  }
  assert.ok(lastInk > 0, "16384th glyph is rasterized in the scene tree");
  assert.throws(() => glyphNode(text, 0x7f), /字形编码不在 0x20 到 0x7E/u, "invalid glyph code is still rejected");
  report.nodes.sceneTreeGlyphs = glyphCount;
}

{
  /* 16K ZGP2 glyph batch through the protocol device. */
  const device = createDevice(ExtensionConfig);
  const dst = expectOk(device.surface(128n, 128n, Format.Rgba8), "glyph dst").handle;
  const atlas = expectOk(device.surface(1n, 1n, Format.A8), "glyph atlas").handle;
  expectOk(device.upload(atlas, 0n, Uint8Array.of(255)), "glyph atlas upload");
  const entries = [];
  for (let index = 0; index < 16384; index += 1) {
    entries.push([index % 128, Math.floor(index / 128), 0, 0, 1, 1]);
  }
  const list = expectOk(device.buffer(BigInt(16384 * 48)), "glyph list").handle;
  expectOk(device.upload(list, 0n, glyphListBytes(entries)), "glyph list upload");
  run(device, drawCommand(DrawOp.Clear, dst, BigInt(BLACK)));
  run(device, drawCommand(DrawOp.Glyphs, dst, atlas, list, 16384n, BigInt(WHITE)));
  const firstPixel = expectOk(device.download(dst, 0n, 4n), "first glyph pixel").data;
  const lastPixel = expectOk(device.download(dst, BigInt((127 * 128 + 127) * 4), 4n), "last glyph pixel").data;
  assert.deepEqual(Array.from(firstPixel), [255, 255, 255, 255]);
  assert.deepEqual(Array.from(lastPixel), [255, 255, 255, 255]);
  report.glyphs.zgp2Batch = 16384;
  report.glyphs.zgp2LastPixel = "white";
}

{
  /* Transparency, depth and occlusion on the protocol device. */
  const device = createDevice(ExtensionConfig);
  const blendDst = expectOk(device.surface(2n, 1n, Format.Rgba8), "blend dst").handle;
  const blendSrc = expectOk(device.surface(1n, 1n, Format.Rgba8), "blend src").handle;
  run(device, drawCommand(DrawOp.Clear, blendDst, BigInt(BLACK)));
  expectOk(device.upload(blendSrc, 0n, u32Bytes([packRgba(128, 0, 0, 128)])), "blend upload");
  run(device, drawCommand(DrawOp.Blend, blendDst, 0n, 0n, blendSrc, 0n, 0n, 1n, 1n));
  const blended = bytesToU32(expectOk(device.download(blendDst, 0n, 8n), "blend read").data, 2);
  assert.deepEqual(Array.from(blended), [packRgba(128, 0, 0, 255), BLACK]);

  /* Two triangles sharing a diagonal edge must cover each pixel exactly once. */
  const edgeDst = expectOk(device.surface(2n, 2n, Format.Rgba8), "shared edge dst").handle;
  run(device, drawCommand(DrawOp.Clear, edgeDst, BigInt(BLACK)));
  const edgeQuad = vertexBytes([
    { x: 0, y: 0, z: 0, u: 0, v: 0, rgba: packRgba(128, 128, 128, 128) },
    { x: 2, y: 0, z: 0, u: 1, v: 0, rgba: packRgba(128, 128, 128, 128) },
    { x: 2, y: 2, z: 0, u: 1, v: 1, rgba: packRgba(128, 128, 128, 128) },
    { x: 0, y: 2, z: 0, u: 0, v: 1, rgba: packRgba(128, 128, 128, 128) },
  ]);
  const edgeVertices = expectOk(device.buffer(BigInt(edgeQuad.length)), "edge verts").handle;
  const edgeIndices = expectOk(device.buffer(24n), "edge indices").handle;
  expectOk(device.upload(edgeVertices, 0n, edgeQuad), "edge verts upload");
  expectOk(device.upload(edgeIndices, 0n, u32Bytes([0, 1, 2, 0, 2, 3])), "edge indices upload");
  run(device, drawCommand(DrawOp.Triangles, edgeDst, edgeVertices, edgeIndices, 6n, 0n, 0n));
  const edgePixels = bytesToU32(expectOk(device.download(edgeDst, 0n, 16n), "edge pixels").data, 4);
  assert.deepEqual(Array.from(edgePixels), [
    packRgba(128, 128, 128, 255),
    packRgba(128, 128, 128, 255),
    packRgba(128, 128, 128, 255),
    packRgba(128, 128, 128, 255),
  ], "shared diagonal edge is covered exactly once");

  const depthDst = expectOk(device.surface(1n, 1n, Format.Rgba8), "depth dst").handle;
  const depth = expectOk(device.surface(1n, 1n, Format.DepthF32), "depth surface").handle;
  run(device, drawCommand(DrawOp.Clear, depthDst, BigInt(BLACK)));
  expectOk(device.upload(depth, 0n, f32Bytes([1])), "depth init");
  const near = coverTriangle(0.25, GREEN);
  const far = coverTriangle(0.75, RED);
  const nearer = coverTriangle(0.125, BLUE);
  const nearBuf = expectOk(device.buffer(72n), "near verts").handle;
  const farBuf = expectOk(device.buffer(72n), "far verts").handle;
  const nearerBuf = expectOk(device.buffer(72n), "nearer verts").handle;
  const indexBuf = expectOk(device.buffer(12n), "triangle indices").handle;
  expectOk(device.upload(nearBuf, 0n, near.vertices), "near upload");
  expectOk(device.upload(farBuf, 0n, far.vertices), "far upload");
  expectOk(device.upload(nearerBuf, 0n, nearer.vertices), "nearer upload");
  expectOk(device.upload(indexBuf, 0n, near.indices), "index upload");
  run(device, drawCommand(DrawOp.Triangles, depthDst, nearBuf, indexBuf, 3n, 0n, depth));
  assert.deepEqual(Array.from(expectOk(device.download(depthDst, 0n, 4n), "depth near pixel").data), [0, 255, 0, 255]);
  run(device, drawCommand(DrawOp.Triangles, depthDst, farBuf, indexBuf, 3n, 0n, depth));
  assert.deepEqual(Array.from(expectOk(device.download(depthDst, 0n, 4n), "occluded far pixel").data), [0, 255, 0, 255], "far fragment stays occluded");
  run(device, drawCommand(DrawOp.Triangles, depthDst, nearerBuf, indexBuf, 3n, 0n, depth));
  assert.deepEqual(Array.from(expectOk(device.download(depthDst, 0n, 4n), "nearer pixel").data), [0, 0, 255, 255]);
  assert.equal(bytesToF32(expectOk(device.download(depth, 0n, 4n), "depth read").data, 1)[0], 0.125);
  report.graphics = {
    transparencyPixel: "0x800000ff",
    depthOcclusion: "near-green > far-red-occluded > nearer-blue",
    sharedEdgeTriangles: "covered-once",
  };
}

/* -------------------------------------------------------------------------- */
/* 5. Chinese / 16K FontSession batch / >32 MiB font                           */
/* -------------------------------------------------------------------------- */

{
  const session = createFontSession();
  const opened = session.command(40, fontParameter(0), fontParameter(chineseFont.length), fontParameter(8), 0n, chineseFont);
  assert.equal(opened.ok, true);
  assert.equal(opened.id, 1);
  assert.equal(session.command(41, fontParameter(1), fontParameter(10), fontParameter(20), 0n, null).ok, true);

  /* 中文 must use the mapped square glyph, not '?' or .notdef. */
  const cjkBytes = u32Bytes([0x4e2d, 0x6587]);
  const cjk = session.command(42, fontParameter(0), fontParameter(2), 0n, 0n, cjkBytes);
  assert.equal(cjk.ok, true);
  assert.equal(cjk.ink.length, 2);
  for (const stamp of cjk.ink) {
    assert.equal(stamp.width, 8);
    assert.equal(stamp.height, 8);
    assert.equal(stamp.coverage.length, 64);
    assert.equal(stamp.coverage.every((value) => value === 255), true);
  }
  assert.equal(cjk.ink[1].x, cjk.ink[0].x + 8, "CJK pen advances by one cell");
  assert.equal(cjk.ink[0].y, cjk.ink[1].y);

  /* Missing CJK scalar falls back to explicit empty .notdef (glyph 0), not '?' glyph 2. */
  const missing = session.command(42, fontParameter(0), fontParameter(1), 0n, 0n, u32Bytes([0x9f99]));
  assert.equal(missing.ok, true);
  assert.equal(missing.ink.length, 0, "missing CJK scalar uses explicit empty .notdef, never '?'");

  /* 16K glyph batch in one FontDraw command. */
  const batchCount = 16384;
  const scalars = new Uint32Array(batchCount);
  for (let index = 0; index < batchCount; index += 1) scalars[index] = index % 2 === 0 ? 0x4e2d : 0x6587;
  const batchBytes = new Uint8Array(scalars.buffer);
  const batch = session.command(42, fontParameter(0), fontParameter(batchCount), 0n, 0n, batchBytes);
  assert.equal(batch.ok, true);
  assert.equal(batch.ink.length, batchCount, "16K FontDraw returns every glyph stamp");
  assert.equal(batch.ink[0].width, 8);
  assert.equal(batch.ink[batchCount - 1].x, batch.ink[0].x + (batchCount - 1) * 8);
  assert.equal(batch.ink[batchCount - 1].coverage[0], 255);

  /* Invalid scalar in the batch rejects the whole batch and does not move the pen. */
  const bad = new Uint8Array(batchBytes);
  new DataView(bad.buffer).setUint32((batchCount - 1) * 4, 0xd800, true);
  const penBefore = batch.ink[batchCount - 1].x + 8;
  assert.equal(session.command(42, fontParameter(0), fontParameter(batchCount), 0n, 0n, bad).ok, false);
  const afterBad = session.command(42, fontParameter(0), fontParameter(1), 0n, 0n, batchBytes.subarray(0, 4));
  assert.equal(afterBad.ok, true);
  assert.equal(afterBad.ink[0].x, penBefore, "rejected 16K batch leaves pen unchanged");

  report.font.chineseGlyphs = 2;
  report.font.missingCjkFallback = "notdef";
  report.glyphs.fontDrawBatch = batchCount;

  /* >32 MiB font face accepted by the device session and still rasterizes. */
  const bigSession = createFontSession();
  const bigLength = bigFontBytes.length;
  const bigOpened = bigSession.command(40, fontParameter(0), fontParameter(bigLength), fontParameter(8), 0n, bigFontBytes);
  assert.equal(bigOpened.ok, true, ">32 MiB font face is accepted");
  assert.equal(bigOpened.id, 1);
  assert.equal(bigSession.command(41, fontParameter(1), fontParameter(4), fontParameter(12), 0n, null).ok, true);
  const bigGlyph = bigSession.command(42, fontParameter(0), fontParameter(1), 0n, 0n, u32Bytes([0x41]));
  assert.equal(bigGlyph.ok, true);
  assert.equal(bigGlyph.ink.length, 1);
  assert.equal(bigGlyph.ink[0].width, 8);
  assert.equal(
    bigSession.command(40, fontParameter(0), fontParameter(bigLength - 1), fontParameter(8), 0n, bigFontBytes).ok,
    false,
    "declared length must match submitted bytes",
  );
  const truncated = bigFontBytes.subarray(0, bigLength - 1);
  assert.equal(
    bigSession.command(40, fontParameter(0), fontParameter(bigLength), fontParameter(8), 0n, truncated).ok,
    false,
    "submitted bytes must match declared length",
  );
  assert.equal(bigSession.command(40, fontParameter(0), fontParameter(bigLength), fontParameter(8), 0n, bigFontBytes).ok, true);
  report.font.bigFontBytes = bigLength;
  report.font.bigFontAccepted = true;
}

/* -------------------------------------------------------------------------- */
/* 6. Real WebGpuAccel with a deterministic WebGPU device stub                 */
/* -------------------------------------------------------------------------- */

const gpuState = {
  nextLimits: 64,
  devices: [],
  textures: [],
  buffers: [],
  writes: [],
  canvases: [],
  submits: 0,
  copyTextureToBuffer: 0,
};

class FakeTexture {
  constructor(descriptor, limit = 8192) {
    this.width = descriptor.size.width;
    this.height = descriptor.size.height;
    this.format = descriptor.format;
    this.usage = descriptor.usage;
    this.limit = limit;
    this.destroyed = false;
    this._data = null;
    /* Large 2K targets only need descriptor verification in headless tests. */
    this.lazy = this.width * this.height * 4 > 8 * 1024 * 1024;
    gpuState.textures.push(this);
  }

  get data() {
    if (this._data === null) this._data = new Uint8Array(this.width * this.height * 4);
    return this._data;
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
    this.destroyed = false;
    this.mapped = false;
    this._data = null;
    gpuState.buffers.push(this);
  }

  get data() {
    if (this._data === null) this._data = new Uint8Array(this.size);
    return this._data;
  }

  async mapAsync() {
    this.mapped = true;
  }

  getMappedRange() {
    if (!this.mapped) throw new Error("buffer is not mapped");
    return this.data.buffer;
  }

  unmap() {
    this.mapped = false;
  }

  destroy() {
    this.destroyed = true;
  }
}

function encodeColor(value) {
  return Math.max(0, Math.min(255, Math.round(Math.max(0, Math.min(1, value)) * 255)));
}

function edgeAt(ax, ay, bx, by, px, py) {
  return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
}

function rasterizeZgp2Draw(draw, target) {
  const vertices = draw.vertexBuffer?.data;
  const indices = draw.indexBuffer?.data;
  if (vertices === undefined || indices === undefined) return;
  const textureEntry = draw.bindGroup?.entries.find((entry) => entry.binding === 1);
  const sampled = textureEntry?.resource?.texture;
  if (sampled === undefined) return;
  const instanceData = draw.instanceBuffer?.data;
  const instanceCount = instanceData === undefined ? 1 : draw.instanceCount;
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
    for (let base = 0; base < draw.indexCount; base += 3) {
      const v0 = vertex(indexView.getUint32(base * 4, true));
      const v1 = vertex(indexView.getUint32((base + 1) * 4, true));
      const v2 = vertex(indexView.getUint32((base + 2) * 4, true));
      const area = edgeAt(v0.x, v0.y, v1.x, v1.y, v2.x, v2.y);
      if (Math.abs(area) < 1e-9) continue;
      const left = Math.max(0, Math.floor(Math.min(v0.x, v1.x, v2.x)));
      const top = Math.max(0, Math.floor(Math.min(v0.y, v1.y, v2.y)));
      const right = Math.min(target.width, Math.ceil(Math.max(v0.x, v1.x, v2.x)));
      const bottom = Math.min(target.height, Math.ceil(Math.max(v0.y, v1.y, v2.y)));
      for (let row = top; row < bottom; row += 1) {
        for (let column = left; column < right; column += 1) {
          const px = column + 0.5;
          const py = row + 0.5;
          const w0 = edgeAt(v1.x, v1.y, v2.x, v2.y, px, py) / area;
          const w1 = edgeAt(v2.x, v2.y, v0.x, v0.y, px, py) / area;
          const w2 = edgeAt(v0.x, v0.y, v1.x, v1.y, px, py) / area;
          if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) continue;
          const u = Math.max(0, Math.min(1, v0.u * w0 + v1.u * w1 + v2.u * w2));
          const v = Math.max(0, Math.min(1, v0.v * w0 + v1.v * w1 + v2.v * w2));
          const tx = Math.min(sampled.width - 1, Math.max(0, Math.floor(u * sampled.width)));
          const ty = Math.min(sampled.height - 1, Math.max(0, Math.floor(v * sampled.height)));
          const texel = (ty * sampled.width + tx) * 4;
          const texels = sampled.data;
          const sr = (v0.r * w0 + v1.r * w1 + v2.r * w2) * (texels[texel] / 255);
          const sg = (v0.g * w0 + v1.g * w1 + v2.g * w2) * (texels[texel + 1] / 255);
          const sb = (v0.b * w0 + v1.b * w1 + v2.b * w2) * (texels[texel + 2] / 255);
          const sa = Math.max(0, Math.min(1, (v0.a * w0 + v1.a * w1 + v2.a * w2) * (texels[texel + 3] / 255)));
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
    const attachment = command.descriptor.colorAttachments?.[0];
    if (attachment === undefined) return;
    const target = attachment.view.texture;
    if (attachment.loadOp === "clear" && target.format === "rgba8unorm" && !target.lazy) {
      const value = attachment.clearValue;
      const rgba = [encodeColor(value.r), encodeColor(value.g), encodeColor(value.b), encodeColor(value.a)];
      for (let index = 0; index < target.data.length; index += 4) {
        target.data[index] = rgba[0];
        target.data[index + 1] = rgba[1];
        target.data[index + 2] = rgba[2];
        target.data[index + 3] = rgba[3];
      }
    }
    for (const draw of command.draws) {
      const stride = draw.pipeline?.descriptor?.vertex?.buffers?.[0]?.arrayStride;
      if (stride === 24) rasterizeZgp2Draw(draw, target);
    }
    return;
  }
  if (command.kind === "copyTexture") {
    gpuState.copyTextureToBuffer += 1;
    const source = command.source.texture;
    if (source.lazy) return;
    const origin = command.source.origin ?? { x: 0, y: 0 };
    assert.equal(command.size.width <= 1024 && command.size.height <= 1024, true, "headless readback fixture is small");
    for (let row = 0; row < command.size.height; row += 1) {
      const from = ((origin.y + row) * source.width + origin.x) * 4;
      const to = row * command.destination.bytesPerRow;
      command.destination.buffer.data.set(source.data.subarray(from, from + command.size.width * 4), to);
    }
    return;
  }
  if (command.kind === "copyTextureToTexture") {
    const from = command.source.texture;
    const to = command.destination.texture;
    if (from.lazy || to.lazy) return;
    for (let row = 0; row < command.size.height; row += 1) {
      const sourceAt = ((command.source.origin?.y ?? 0) + row) * from.width * 4;
      const targetAt = ((command.destination.origin?.y ?? 0) + row) * to.width * 4;
      to.data.set(from.data.subarray(sourceAt, sourceAt + command.size.width * 4), targetAt);
    }
  }
}

class FakeRenderPass {
  constructor(descriptor, command, commands) {
    this.descriptor = descriptor;
    this.command = command;
    this.commands = commands;
    this.currentPipeline = null;
    this.currentBindGroup = null;
    this.currentVertexBuffer = null;
    this.currentInstanceBuffer = null;
    this.currentIndexBuffer = null;
  }

  setPipeline(pipeline) { this.currentPipeline = pipeline; }
  setBindGroup(index, group) { this.currentBindGroup = group; }
  setViewport() {}
  setScissorRect() {}
  setVertexBuffer(index, buffer) {
    if (index === 0) this.currentVertexBuffer = buffer;
    else this.currentInstanceBuffer = buffer;
  }
  setIndexBuffer(buffer) { this.currentIndexBuffer = buffer; }
  draw() {}
  drawIndexed(indexCount, instanceCount = 1) {
    this.command.draws.push({
      pipeline: this.currentPipeline,
      bindGroup: this.currentBindGroup,
      vertexBuffer: this.currentVertexBuffer,
      instanceBuffer: this.currentInstanceBuffer,
      indexBuffer: this.currentIndexBuffer,
      indexCount,
      instanceCount,
    });
  }
  end() { this.commands.push(this.command); }
}

class FakeCommandEncoder {
  constructor() { this.commands = []; }
  beginRenderPass(descriptor) {
    const command = { kind: "render", descriptor, draws: [] };
    return new FakeRenderPass(descriptor, command, this.commands);
  }
  copyTextureToBuffer(source, destination, size) {
    this.commands.push({ kind: "copyTexture", source, destination, size });
  }
  copyTextureToTexture(source, destination, size) {
    this.commands.push({ kind: "copyTextureToTexture", source, destination, size });
  }
  finish() { return { commands: this.commands }; }
}

function createFakeDevice(limit) {
  let resolveLost = null;
  const lost = new Promise((resolve) => { resolveLost = resolve; });
  const device = {
    features: { has: () => false },
    limits: {
      maxTextureDimension2D: limit,
      maxBufferSize: 536870912,
      maxStorageBufferBindingSize: 268435456,
    },
    lost,
    resolveLost,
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
        gpuState.writes.push({ width: size.width, height: size.height, texture });
        if (texture.lazy) return;
        for (let row = 0; row < size.height; row += 1) {
          const from = row * bytesPerRow;
          const to = row * texture.width * 4;
          texture.data.set(source.subarray(from, from + size.width * 4), to);
        }
      },
      submit(list) {
        gpuState.submits += 1;
        for (const encoder of list) {
          for (const command of encoder.commands) executeCommand(command);
        }
      },
      onSubmittedWorkDone() { return Promise.resolve(); },
    },
    createSampler() { return { sampler: true }; },
    createTexture(descriptor) { return new FakeTexture(descriptor, limit); },
    createBuffer(descriptor) { return new FakeBuffer(descriptor); },
    createShaderModule(descriptor) { return { code: descriptor.code }; },
    createRenderPipeline(descriptor) {
      return {
        descriptor,
        module: descriptor.vertex.module,
        getBindGroupLayout() { return { auto: true }; },
      };
    },
    createBindGroup(descriptor) { return { entries: descriptor.entries, layout: descriptor.layout }; },
    createCommandEncoder() { return new FakeCommandEncoder(); },
  };
  gpuState.devices.push(device);
  return device;
}

const fakeGpu = {
  getPreferredCanvasFormat() { return "rgba8unorm"; },
  async requestAdapter() {
    return {
      features: { has: () => false },
      async requestDevice() { return createFakeDevice(gpuState.nextLimits); },
    };
  },
};
Object.defineProperty(globalThis, "navigator", {
  value: { gpu: fakeGpu },
  configurable: true,
  writable: true,
});

class FakeCanvasContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.lastTexture = null;
  }
  configure(descriptor) { this.config = descriptor; }
  getCurrentTexture() {
    this.lastTexture = new FakeTexture({
      size: { width: this.canvas.width, height: this.canvas.height },
      format: "rgba8unorm",
      usage: 0,
    });
    return this.lastTexture;
  }
}

class FakeOffscreenCanvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.context = null;
    gpuState.canvases.push(this);
  }
  getContext(kind) {
    if (kind !== "webgpu") return null;
    if (this.context === null) this.context = new FakeCanvasContext(this);
    return this.context;
  }
  transferToImageBitmap() {
    return {
      width: this.width,
      height: this.height,
      closed: false,
      close() { this.closed = true; },
    };
  }
}
globalThis.OffscreenCanvas = FakeOffscreenCanvas;

const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });
async function loseWebGpuDevice(limit) {
  const device = gpuState.devices[gpuState.devices.length - 1];
  assert.ok(device !== undefined);
  device.resolveLost({ reason: "destroyed" });
  await tick();
  gpuState.nextLimits = limit;
}

/* 6a. Cross-tile texture edges with a 64px device texture limit. */
{
  resizeAccel(64, 64);
  const texture = new Uint8Array(128 * 128 * 4);
  for (let y = 0; y < 128; y += 1) {
    for (let x = 0; x < 128; x += 1) {
      const at = (y * 128 + x) * 4;
      texture[at] = x * 2;
      texture[at + 1] = y * 2;
      texture[at + 2] = 128;
      texture[at + 3] = 255;
    }
  }
  stageFontBytes(texture);
  const textureId = await accel(46, floatBits(0), floatBits(128), floatBits(128), floatBits(0));
  assert.equal(textureId, 1);

  const quadBytes = new Uint8Array(4 * 24 + 6 * 4);
  const quadView = new DataView(quadBytes.buffer);
  const quadVertices = [
    [0, 0, 0, 0],
    [64, 0, 1, 0],
    [64, 64, 1, 1],
    [0, 64, 0, 1],
  ];
  for (let index = 0; index < quadVertices.length; index += 1) {
    const at = index * 24;
    quadView.setFloat32(at, quadVertices[index][0], true);
    quadView.setFloat32(at + 4, quadVertices[index][1], true);
    quadView.setFloat32(at + 8, 0, true);
    quadView.setFloat32(at + 12, quadVertices[index][2], true);
    quadView.setFloat32(at + 16, quadVertices[index][3], true);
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
    await accel(47, floatBits(0), floatBits(0), floatBits(6 * 1048576 + 4), floatBits(textureId)),
    0,
    "cross-tile quad draw succeeds",
  );
  const tileWrites = gpuState.writes.filter((write) => write.width === 64 && write.height === 64);
  assert.equal(tileWrites.length, 4, "128x128 texture slices into four 64x64 tiles under the 64px limit");

  const sample = async (x, y) => accel(48, floatBits(x), floatBits(y), 0n, 0n);
  const seam = [
    [31, 31, 0x7e7e80],
    [32, 31, 0x827e80],
    [31, 32, 0x7e8280],
    [32, 32, 0x828280],
    [0, 0, 0x020280],
    [63, 63, 0xfefe80],
  ];
  for (const [x, y, expected] of seam) {
    assert.equal(await sample(x, y), expected, `cross-tile sample at (${x},${y})`);
  }
  assert.equal(gpuState.copyTextureToBuffer, seam.length, "only explicit acceptance samples read back");
  const resource = accelResourceSnapshot();
  assert.equal(resource.textureCount, 1);
  assert.equal(resource.textureGeneration, 1);
  assert.equal(resource.drawFence, 1n);
  report.texture = {
    logical: [128, 128],
    frame: [64, 64],
    deviceLimit: 64,
    tiles: tileWrites.length,
    seamSamples: seam.length,
    crossTileEdge: "exact",
  };
}

/* 6b. >4096 node-equivalent WebGPU instanced synthesis: 5000 instances. */
{
  await loseWebGpuDevice(8192);
  resizeAccel(128, 128);
  await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
  await accel(5, floatBits(1), 0n, 0n, 0n);
  const instanceCount = 5000;
  const bytes = new Uint8Array(3 * 24 + 3 * 4 + instanceCount * 24);
  const view = new DataView(bytes.buffer);
  const local = [[0, 0], [1, 0], [0, 1]];
  for (let index = 0; index < 3; index += 1) {
    const at = index * 24;
    view.setFloat32(at, local[index][0], true);
    view.setFloat32(at + 4, local[index][1], true);
    view.setFloat32(at + 8, 0, true);
    view.setFloat32(at + 12, 0, true);
    view.setFloat32(at + 16, 0, true);
    bytes[at + 20] = 255;
    bytes[at + 21] = 255;
    bytes[at + 22] = 255;
    bytes[at + 23] = 255;
  }
  const indexAt = 3 * 24;
  view.setUint32(indexAt, 0, true);
  view.setUint32(indexAt + 4, 1, true);
  view.setUint32(indexAt + 8, 2, true);
  const instanceAt = indexAt + 12;
  for (let index = 0; index < instanceCount; index += 1) {
    const at = instanceAt + index * 24;
    view.setFloat32(at, index % 128, true);
    view.setFloat32(at + 4, Math.floor(index / 128), true);
    view.setFloat32(at + 8, 1, true);
    view.setFloat32(at + 12, 1, true);
    bytes[at + 16] = 255;
    bytes[at + 17] = 255;
    bytes[at + 18] = 255;
    bytes[at + 19] = 255;
  }
  stageFontBytes(bytes);
  assert.equal(
    await accel(49, floatBits(0), floatBits(0), floatBits(3 * 1048576 + 3), floatBits(instanceCount * 1048576 + 0)),
    0,
    "5000-instance draw succeeds",
  );
  assert.equal(gpuState.devices.length, 2, "device loss creates a fresh WebGPU device lazily on next submit");
  const lastX = (instanceCount - 1) % 128;
  const lastY = Math.floor((instanceCount - 1) / 128);
  assert.equal(await accel(48, floatBits(lastX), floatBits(lastY), 0n, 0n), 0xffffff, "last of 5000 instances draws");
  assert.equal(await accel(48, floatBits(0), floatBits(0), 0n, 0n), 0xffffff, "first instance draws");
  assert.equal(await accel(48, floatBits(127), floatBits(39), 0n, 0n), 0x000000, "unused tail pixels stay clear");
  report.nodes.instances = instanceCount;
  report.glyphs.instancedNodes = instanceCount;
}

/* 6b2. Real WebGpuAccel + FontSession host path: >32 MiB face and >4096 scalars. */
{
  resizeAccel(128, 128);
  await accel(3, floatBits(0), floatBits(0), floatBits(0), floatBits(1));
  await accel(5, floatBits(1), 0n, 0n, 0n);
  await accel(6, floatBits(1), floatBits(1), floatBits(1), floatBits(1));
  stageFontBytes(bigFontBytes);
  const hostFace = await accel(40, floatBits(0), floatBits(bigFontBytes.length), floatBits(8), 0n);
  assert.ok(hostFace >= 1, "WebGpuAccel opens a >32 MiB font face");
  await accel(41, floatBits(hostFace), floatBits(4), floatBits(12), 0n);
  const hostDrawCount = 4097;
  const hostScalars = new Uint8Array(hostDrawCount * 4);
  for (let index = 0; index < hostDrawCount; index += 1) {
    hostScalars[index * 4] = 0x41;
  }
  stageFontBytes(hostScalars);
  const submitsBeforeHostFont = gpuState.submits;
  assert.equal(
    await accel(42, floatBits(0), floatBits(hostDrawCount), 0n, 0n),
    0,
    "WebGpuAccel accepts a >4096 scalar FontDraw batch",
  );
  await flushScreen();
  assert.ok(gpuState.submits > submitsBeforeHostFont, "host font draw reaches a real GPU submit");
  const badHostScalars = new Uint8Array(hostScalars);
  new DataView(badHostScalars.buffer).setUint32((hostDrawCount - 1) * 4, 0xd800, true);
  stageFontBytes(badHostScalars);
  await assert.rejects(
    () => accel(42, floatBits(0), floatBits(hostDrawCount), 0n, 0n),
    /font command was rejected/,
    "invalid scalar in the >4096 batch is rejected atomically",
  );
  report.font.hostFaceBytes = bigFontBytes.length;
  report.font.hostFontDrawBatch = hostDrawCount;
  report.font.hostPath = "WebGpuAccel+FontSession";
}

/* 6c. Device loss rebuild + handoff canvas pool reset. */
{
  const nextDeviceBefore = gpuState.devices.length;
  await loseWebGpuDevice(8192);
  resizeAccel(64, 48);
  /* The first call after loss rebuilds the target; it starts empty until redrawn. */
  assert.equal(await accel(48, floatBits(5), floatBits(5), 0n, 0n), 0, "lost target is empty before redraw");
  assert.equal(gpuState.devices.length, nextDeviceBefore + 1, "rebuild creates a fresh WebGPU device");

  await accel(3, floatBits(1), floatBits(0), floatBits(0), floatBits(1));
  await accel(6, floatBits(1), floatBits(0), floatBits(0), floatBits(1));
  await accel(33, floatBits(4), floatBits(3), floatBits(8), floatBits(6));
  const canvasesBeforeHandoff = gpuState.canvases.length;
  const handoff = handoffSnapshot();
  await handoff.accepted;
  const picture = await handoff.picture;
  assert.ok(picture !== null && picture.width === 8 && picture.height === 6, "handoff returns dirty patch dimensions");
  assert.ok(gpuState.canvases.length > canvasesBeforeHandoff, "handoff creates a canvas on the rebuilt device");

  /* Lose device again; the handoff pool must not reuse the old device's canvas. */
  await loseWebGpuDevice(8192);
  await accel(3, floatBits(1), floatBits(0), floatBits(0), floatBits(1));
  await accel(6, floatBits(0), floatBits(1), floatBits(0), floatBits(1));
  await accel(33, floatBits(5), floatBits(4), floatBits(7), floatBits(5));
  const canvasesBeforeSecondHandoff = gpuState.canvases.length;
  const secondHandoff = handoffSnapshot();
  await secondHandoff.accepted;
  const secondPicture = await secondHandoff.picture;
  assert.ok(secondPicture !== null && secondPicture.width === 7 && secondPicture.height === 5);
  assert.ok(gpuState.canvases.length > canvasesBeforeSecondHandoff, "handoff pool resets after device loss");
  report.deviceLoss.webgpuRebuilt = true;
  report.deviceLoss.webgpuDeviceCount = gpuState.devices.length;
}

/* 6d. Zero regular readback on snapshot; explicit readback is separate. */
{
  await accel(6, floatBits(1), floatBits(0), floatBits(0), floatBits(1));
  await accel(33, floatBits(10), floatBits(12), floatBits(20), floatBits(8));
  const copiesBefore = gpuState.copyTextureToBuffer;
  const submitsBefore = gpuState.submits;
  const bitmap = await snapshotAccel();
  assert.ok(bitmap !== null);
  assert.equal(bitmap.width, 20, "snapshot bitmap covers only dirty width");
  assert.equal(bitmap.height, 8, "snapshot bitmap covers only dirty height");
  assert.equal(gpuState.copyTextureToBuffer, copiesBefore, "snapshot path performs zero full-frame readback");
  assert.ok(gpuState.submits > submitsBefore, "snapshot still submits the patch copy");
  const noDrawBitmap = await snapshotAccel();
  assert.equal(noDrawBitmap, null, "clean snapshot does not resubmit");
  report.readback.webgpuSnapshotCopyTextureToBuffer = gpuState.copyTextureToBuffer - copiesBefore;
  report.readback.webgpuExplicitSamples = gpuState.copyTextureToBuffer;
}

/* 6e. 2K resolution scheduling in the real accel host path. */
{
  const makeResolutionCheck = async (label, width, height) => {
    const texturesBefore = gpuState.textures.length;
    const buffersBefore = gpuState.buffers.length;
    resizeAccel(width, height);
    await accel(6, floatBits(1), floatBits(1), floatBits(1), floatBits(1));
    await accel(33, floatBits(0), floatBits(0), floatBits(1), floatBits(1));
    await flushScreen();
    const newTextures = gpuState.textures.slice(texturesBefore);
    const colorTexture = newTextures.find((texture) => texture.width === width && texture.height === height && texture.format === "rgba8unorm");
    const depthTexture = newTextures.find((texture) => texture.width === width && texture.height === height && texture.format === "depth24plus");
    assert.ok(colorTexture !== undefined, `${label} color texture allocated at ${width}x${height}`);
    assert.ok(depthTexture !== undefined, `${label} depth texture allocated at ${width}x${height}`);
    const newBuffers = gpuState.buffers.slice(buffersBefore);
    const readback = newBuffers.find((buffer) => buffer.usage === (GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ));
    assert.ok(readback !== undefined, `${label} readback staging buffer allocated`);
    const rowBytes = Math.ceil((width * 4) / 256) * 256;
    assert.equal(readback.size, rowBytes * height);
    report.resolution[label] = {
      width,
      height,
      colorBytes: width * height * 4,
      readbackBytes: readback.size,
      hostScheduleVerified: true,
      realHardwareFps: "external-hardware-slot-pending",
    };
  };
  await makeResolutionCheck("2K", 2560, 1440);
  await makeResolutionCheck("2KMax", 2560, 1600);
}

/* -------------------------------------------------------------------------- */
/* 7. Live GpuProtocolHost: zero readback frames + device loss generation      */
/* -------------------------------------------------------------------------- */

{
  const host = new GpuProtocolHost();
  const handle = host.configureFrame(64, 48);
  assert.equal(handle >> 32n, 1n);
  const pixels = new Uint32Array(64 * 48);
  const beforeReadbacks = host.snapshot().usage.readbacksBytes;
  for (let frame = 0; frame < 3; frame += 1) {
    pixels[0] = 0x102030 + frame;
    const fence = host.presentPixels(pixels, 64, 48);
    assert.ok(fence > 0n);
  }
  assert.equal(host.snapshot().usage.readbacksBytes, beforeReadbacks, "regular frame present performs zero readback");
  const downloaded = host.downloadFrame();
  assert.equal(host.snapshot().usage.readbacksBytes, beforeReadbacks + 64n * 48n * 4n, "explicit download counts readback");
  assert.deepEqual(Array.from(downloaded.slice(0, 4)), [0x10, 0x20, 0x32, 0xff]);
  const framesBeforeLoss = host.snapshot().framesPresented;
  const newGeneration = host.loseDevice();
  assert.equal(newGeneration, 2n);
  assert.equal(host.snapshot().frameHandle, null);
  assert.equal(host.snapshot().usage.allocatedBytes, 0n);
  assert.equal(host.dropResource(handle), false, "old generation frame handle is gone");
  host.presentPixels(new Uint32Array(10 * 10).fill(0x00ff00), 10, 10);
  assert.equal(host.snapshot().generation, 2n);
  assert.equal(host.snapshot().framesPresented, framesBeforeLoss + 1);
  assert.ok((host.snapshot().frameHandle ?? 0n) >> 32n === 2n);
  report.deviceLoss.protocolHostGeneration = Number(host.snapshot().generation);
  report.deviceLoss.protocolHostRecovered = true;
  report.readback.protocolHostRegularReadbacksBytes = 0;
  report.readback.protocolHostExplicitReadbacksBytes = Number(host.snapshot().usage.readbacksBytes);
}

/* -------------------------------------------------------------------------- */
/* 8. Software fallback endpoint + input independent of GPU                    */
/* -------------------------------------------------------------------------- */

{
  const device = createCpuReferenceEndpoint();
  assert.equal(device.mode, "cpu-reference");
  assert.equal(SoftwareConfig.compute, 0);
  assert.equal(surfaceFormatInfo(Format.Rgba8)?.bytesPerPixel, 4);
  const dst = expectOk(device.surface(8n, 8n, Format.Rgba8), "software surface").handle;
  run(device, drawCommand(DrawOp.Clear, dst, BigInt(BLACK)));
  run(device, drawCommand(DrawOp.Fill, dst, 2n, 3n, 4n, 2n, BigInt(GREEN)));
  const softwarePixel = expectOk(device.download(dst, BigInt((3 * 8 + 2) * 4), 4n), "software pixel").data;
  assert.deepEqual(Array.from(softwarePixel), [0, 255, 0, 255]);
  const left = expectOk(device.buffer(8n), "software left").handle;
  const right = expectOk(device.buffer(8n), "software right").handle;
  const out = expectOk(device.buffer(8n), "software out").handle;
  expectOk(device.upload(left, 0n, u32Bytes([1, 2])), "software left upload");
  expectOk(device.upload(right, 0n, u32Bytes([3, 4])), "software right upload");
  const dispatch = device.batch(encodeBatch([drawCommand(DrawOp.Dispatch, out, left, right, 2n, 0n)]));
  assert.equal(dispatch.ok, false);
  assert.equal(dispatch.code, Status.Unsupported, "software fallback rejects compute with UNSUPPORTED");
  const reduce = device.batch(encodeBatch([drawCommand(DrawOp.Reduce, out, left, 2n, 0n)]));
  assert.equal(reduce.ok, false);
  assert.equal(reduce.code, Status.Unsupported);

  /* No feedback source must explicitly return UNSUPPORTED, not fabricate visibility. */
  const noFeedback = createDisplayProtocolCore({ feedbackSource: false });
  const epoch = noFeedback.configure(1, 16, 8).epoch;
  const presented = noFeedback.present(1, epoch, { id: "nofb", width: 16, height: 8 }, 1, []);
  assert.equal(presented.status, Zdp2Status.Ok);
  noFeedback.signalFence(1);
  assert.equal(noFeedback.latch(1, 10).status, Zdp2Status.Ok);
  assert.equal(noFeedback.feedback(presented.ticket).status, Zdp2Status.Unsupported);

  const keyboard = new KeyboardHostQueue();
  assert.equal(keyboard.key(Zkp2Action.KeyDown, 4, 0, 10).status, 0);
  assert.equal(keyboard.textCommit("中文输入", 20).status, 0);
  const keyRead = keyboard.read(4);
  assert.equal(keyRead.status, 0);
  assert.equal(new TextDecoder().decode(keyRead.events[1].text), "中文输入");
  const pointer = new PointerHostQueue();
  const merged = pointer.moveBatch([
    { x: 10, y: 20, time: 10 },
    { x: 15, y: 24, time: 20 },
    { x: 30, y: 20, time: 30 },
  ]);
  assert.equal(merged.status, 0);
  assert.equal(merged.events.length, 1);
  assert.equal(merged.events[0].x, 30n);
  report.softwareFallback = {
    mode: "cpu-reference",
    compute: "UNSUPPORTED",
    basicDraw: true,
    displayNoFeedback: "UNSUPPORTED",
    keyboardText: "中文输入",
    keyboardAccepted: keyboard.stats.accepted,
    pointerMergedEvents: merged.events.length,
  };
  report.input = {
    keyboardEvents: keyRead.events.length,
    pointerMerged: pointer.stats.merged,
  };
}

/* -------------------------------------------------------------------------- */
/* 9. Final stats                                                              */
/* -------------------------------------------------------------------------- */

report.readback.regularZero = true;
report.hardwareSlotPending = [
  "real browser + WebGPU adapter/device execution",
  "2K actual frame draw, 60 s mixed-frame-rate p95/p99, 120 Hz high refresh",
  "real GPU device loss/rebuild through browser device.lost",
  "external hardware evidence capture",
];
console.log("g3-headless-acceptance:", JSON.stringify(report));
