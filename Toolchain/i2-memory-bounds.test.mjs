/**
 * W41 follow-up memory-bound regression tests:
 * - PhysicalMemory dirty metadata is a compact bitset (1/8 pageBytes) and is
 *   accounted/released by product stats;
 * - FontSession faces and glyph masks are LRU-bounded with purge/recovery;
 * - WebGpuAccel textures are LRU-bounded by entries/bytes with protocol drop,
 *   deferred GPU texture destroy, explicit drop API and recovery.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

async function bundle(entry, extra = "") {
  const target = path.join(repo, entry);
  const { outputFiles } = await build({
    stdin: {
      contents: `export { ZerOS as M } from ${JSON.stringify(target)};${extra}`,
      resolveDir: here,
      loader: "js",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
  });
  return import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
}

/* -------------------------------------------------------------------------- */
/* 1. PhysicalMemory compact dirty metadata                                   */
/* -------------------------------------------------------------------------- */
{
  const { M } = await bundle("ZEROS-PRO/Hardware/Memory/Space/PhysicalMemory.ts");
  const Mem = M.Hardware.Memory;
  const P = 4096;
  const pmm = Mem.createPhysicalMemory({
    physicalBytes: 8n * BigInt(P),
    commitBytes: 16n * BigInt(P),
    reserveBytes: BigInt(P),
    nodes: 1,
    pageBytes: P,
  });
  const store = new Uint8Array(3 * P);
  const backing = pmm.alloc(3n * BigInt(P), BigInt(P), 1, { kind: "file", store: Mem.createByteStore(store) });
  pmm.commit(backing, 0n, 3n * BigInt(P));
  const pageA = new Uint8Array(P).fill(0x5a);
  pmm.write(backing, 0n, pageA);
  pmm.write(backing, BigInt(P), pageA);
  pmm.write(backing, 2n * BigInt(P), pageA);
  const dirty = pmm.stats();
  assert.equal(dirty.residentBytes, 3n * BigInt(P));
  assert.equal(dirty.dirtyPageCount, 3);
  assert.equal(dirty.dirtyMetadataBytes, 3n * BigInt(P / 8), "one bit per page byte");
  assert.ok(dirty.dirtyMetadataBytes <= dirty.residentBytes / 8n, "dirty metadata stays within residentBytes/8");
  assert.deepEqual(pmm.dirtyRanges(backing, 0n, BigInt(P)), [{ start: 0n, end: BigInt(P) }]);
  assert.equal(await pmm.sync(backing, 0n, 3n * BigInt(P)), 3n * BigInt(P));
  const clean = pmm.stats();
  assert.equal(clean.residentBytes, 3n * BigInt(P), "sync keeps clean resident pages");
  assert.equal(clean.dirtyPageCount, 0, "sync frees dirty metadata once clean");
  assert.equal(clean.dirtyMetadataBytes, 0n);
  assert.deepEqual(pmm.dirtyRanges(backing), []);
  assert.ok(store.subarray(0, P).every((value) => value === 0x5a));
}

/* -------------------------------------------------------------------------- */
/* 2. FontSession faces / glyph cache bounds and recovery                     */
/* -------------------------------------------------------------------------- */
function u16(value) {
  return [(value >>> 8) & 0xff, value & 0xff];
}
function u32(value) {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}
function zeroBytes(count) {
  return new Uint8Array(count);
}
function rectangleGlyph(xMax, yMax) {
  const body = [];
  body.push(...u16(1), ...u16(0), ...u16(0), ...u16(xMax), ...u16(yMax), ...u16(3), ...u16(0));
  body.push(0x37, 0x37, 0x37, 0x27, 0, xMax, 0, xMax, 0, 0, yMax, 0);
  return body;
}
function packGlyphs(blobs) {
  const glyf = [];
  const loca = [];
  loca.push(...u32(0));
  for (const blob of blobs) {
    for (const value of blob) glyf.push(value);
    loca.push(...u32(glyf.length));
  }
  return { glyf, loca };
}
function headTable(unitsPerEm, locaFormat) {
  const body = zeroBytes(54);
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
  const body = zeroBytes(32);
  body[0] = 0;
  body[1] = 1;
  body[4] = (numGlyphs >> 8) & 0xff;
  body[5] = numGlyphs & 0xff;
  return body;
}
function hheaTable(metrics) {
  const body = zeroBytes(36);
  body[34] = (metrics >> 8) & 0xff;
  body[35] = metrics & 0xff;
  return body;
}
function hmtxTable(advances) {
  const body = [];
  for (const advance of advances) {
    body.push(...u16(advance), ...u16(0));
  }
  return body;
}
function format12(groups) {
  const body = [];
  body.push(...u16(12), ...u16(0), ...u32(16 + groups.length * 12), ...u32(0), ...u32(groups.length));
  for (const group of groups) {
    body.push(...u32(group.start), ...u32(group.end), ...u32(group.glyph));
  }
  return body;
}
function cmapTable(groups) {
  const subtable = format12(groups);
  const body = [...u16(0), ...u16(1), ...u16(3), ...u16(10), ...u32(12), ...subtable];
  return body;
}
function assembleFont(parts) {
  const count = parts.length;
  let search = 1;
  while (search * 2 <= count) search *= 2;
  const headerLength = 12 + count * 16;
  const header = zeroBytes(headerLength);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x00010000, false);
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
function buildTestFont() {
  const blobs = [[], rectangleGlyph(64, 64), rectangleGlyph(32, 32)];
  const packed = packGlyphs(blobs);
  return assembleFont([
    {
      tag: "cmap",
      body: cmapTable([
        { start: 0x41, end: 0x41, glyph: 1 },
        { start: 0x42, end: 0x42, glyph: 2 },
        { start: 0x43, end: 0x43, glyph: 1 },
      ]),
    },
    { tag: "glyf", body: packed.glyf },
    { tag: "head", body: headTable(64, 1) },
    { tag: "hhea", body: hheaTable(blobs.length) },
    { tag: "hmtx", body: hmtxTable([0, 64, 64]) },
    { tag: "loca", body: packed.loca },
    { tag: "maxp", body: maxpTable(blobs.length) },
  ]);
}

{
  const { M } = await bundle("ZEROS-PRO/Hardware/Gpu/Font/FontSession.ts");
  const Font = M.Hardware.Gpu;
  const font = buildTestFont();
  const defaults = Font.createFontSession().stats();
  assert.equal(defaults.maxFaces, 8);
  assert.equal(defaults.maxFaceBytes, 64 * 1024 * 1024);
  assert.equal(defaults.maxGlyphs, 4096);
  assert.equal(defaults.maxGlyphBytes, 16 * 1024 * 1024);

  const session = Font.createFontSession({ maxFaces: 2, maxGlyphs: 2 });
  const open = (bytes) => session.command(40, 0n, Font.fontParameter(bytes.length), Font.fontParameter(64), 0n, bytes);
  const select = (id) => session.command(41, Font.fontParameter(id), 0n, 0n, 0n, null);
  const draw = (...scalars) => {
    const bytes = new Uint8Array(scalars.length * 4);
    const view = new DataView(bytes.buffer);
    scalars.forEach((scalar, index) => view.setUint32(index * 4, scalar, true));
    return session.command(42, 0n, Font.fontParameter(scalars.length), 0n, 0n, bytes);
  };
  const first = open(font);
  const second = open(font);
  assert.equal(first.ok, true);
  assert.equal(first.id, 1);
  assert.equal(second.ok, true);
  assert.equal(second.id, 2);
  assert.equal(select(first.id).ok, true, "selecting face 1 refreshes its MRU order");
  const third = open(font);
  assert.equal(third.ok, true);
  assert.equal(third.id, 3);
  let stats = session.stats();
  assert.equal(stats.faces, 2, "face LRU entry cap enforced");
  assert.ok(stats.faceEvictions >= 1);
  assert.equal(select(second.id).ok, false, "least-recently-used face 2 was evicted");
  assert.equal(select(first.id).ok, true, "MRU face 1 survived");
  const aFirst = draw(0x41);
  const bFirst = draw(0x42);
  assert.equal(aFirst.ok, true);
  assert.equal(bFirst.ok, true);
  const aMask = Uint8Array.from(aFirst.ink[0].coverage);
  const bMask = Uint8Array.from(bFirst.ink[0].coverage);
  assert.equal(draw(0x43).ok, true, "third distinct glyph exceeds the two-entry cache");
  stats = session.stats();
  assert.ok(stats.glyphs <= 2, "glyph cache entry cap enforced");
  assert.ok(stats.glyphEvictions >= 1);
  const aAgain = draw(0x41);
  assert.equal(aAgain.ok, true, "evicted glyph re-rasterizes on demand");
  assert.deepEqual(Uint8Array.from(aAgain.ink[0].coverage), aMask, "re-rasterized glyph is byte-identical");
  const bAgain = draw(0x42);
  assert.equal(bAgain.ok, true);
  assert.deepEqual(Uint8Array.from(bAgain.ink[0].coverage), bMask);
  assert.ok(draw().ok, "empty FontDraw still succeeds");

  const byteCapped = Font.createFontSession({ maxFaces: 8, maxGlyphs: 10, maxGlyphBytes: 4096 });
  byteCapped.command(40, 0n, Font.fontParameter(font.length), Font.fontParameter(64), 0n, font);
  byteCapped.command(41, Font.fontParameter(1), 0n, 0n, 0n, null);
  const bytesA = new Uint8Array(4);
  new DataView(bytesA.buffer).setUint32(0, 0x41, true);
  const bytesB = new Uint8Array(4);
  new DataView(bytesB.buffer).setUint32(0, 0x42, true);
  assert.equal(byteCapped.command(42, 0n, Font.fontParameter(1), 0n, 0n, bytesA).ok, true);
  assert.equal(byteCapped.command(42, 0n, Font.fontParameter(1), 0n, 0n, bytesB).ok, true);
  const byteStats = byteCapped.stats();
  assert.ok(byteStats.glyphs <= 1, "glyph cache byte budget evicts LRU mask");
  assert.ok(byteStats.glyphBytes <= byteStats.maxGlyphBytes, "glyph bytes stay within byte budget");
  assert.ok(byteStats.glyphEvictions >= 1);

  const faceByte = Font.createFontSession({ maxFaces: 8, maxFaceBytes: 1 });
  const fb1 = faceByte.command(40, 0n, Font.fontParameter(font.length), Font.fontParameter(8), 0n, font);
  const fb2 = faceByte.command(40, 0n, Font.fontParameter(font.length), Font.fontParameter(8), 0n, font);
  assert.equal(fb1.ok, true);
  assert.equal(fb2.ok, true);
  assert.equal(faceByte.stats().faces, 1, "face byte budget keeps a single bounded face");
  assert.equal(faceByte.command(41, Font.fontParameter(fb1.id), 0n, 0n, 0n, null).ok, false);
  assert.equal(faceByte.command(41, Font.fontParameter(fb2.id), 0n, 0n, 0n, null).ok, true);

  const oneFace = Font.createFontSession({ maxFaces: 1 });
  const only1 = oneFace.command(40, 0n, Font.fontParameter(font.length), Font.fontParameter(8), 0n, font);
  assert.equal(only1.ok, true);
  assert.equal(oneFace.command(41, Font.fontParameter(only1.id), 0n, 0n, 0n, null).ok, true);
  assert.equal(oneFace.command(40, 0n, Font.fontParameter(font.length), Font.fontParameter(8), 0n, font).ok, true);
  const evictedSelection = oneFace.command(42, 0n, Font.fontParameter(1), 0n, 0n, bytesA);
  assert.equal(evictedSelection.ok, false, "evicting the selected face clears selection");
}

/* -------------------------------------------------------------------------- */
/* 3. WebGpuAccel texture cache bounds, deferred destroy and recovery         */
/* -------------------------------------------------------------------------- */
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
  textures: [],
  buffers: [],
  submits: 0,
};
let queueHold = false;
let pendingQueueResolvers = [];

class FakeTexture {
  constructor(descriptor) {
    this.width = descriptor.size.width;
    this.height = descriptor.size.height;
    this.usage = descriptor.usage;
    this.destroyed = false;
    gpuState.textures.push(this);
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
    gpuState.buffers.push(this);
  }
  destroy() {
    this.destroyed = true;
  }
}
const fakeDevice = {
  features: { has: () => false },
  limits: { maxTextureDimension2D: 8192, maxBufferSize: 268435456 },
  lost: new Promise(() => {}),
  queue: {
    writeBuffer() {},
    writeTexture() {},
    submit() {
      gpuState.submits += 1;
    },
    onSubmittedWorkDone() {
      if (!queueHold) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        pendingQueueResolvers.push(resolve);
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
    return { descriptor, getBindGroupLayout() { return {}; } };
  },
  createBindGroup(descriptor) {
    return { entries: descriptor.entries };
  },
  createCommandEncoder() {
    return {
      beginRenderPass() {
        return {
          setPipeline() {},
          setBindGroup() {},
          setVertexBuffer() {},
          setIndexBuffer() {},
          drawIndexed() {},
          end() {},
        };
      },
      finish() {
        return {};
      },
    };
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

async function flushQueue() {
  const resolvers = pendingQueueResolvers;
  pendingQueueResolvers = [];
  for (const resolve of resolvers) resolve();
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.resolve();
}

{
  const accelPath = path.join(repo, "ZEROS-PRO/Hardware/Gpu/Bootstrap/WebGpuAccel.ts");
  const fontPath = path.join(repo, "ZEROS-PRO/Hardware/Gpu/Font/FontBytes.ts");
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
  const loaded = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const Accel = loaded.Accel.Hardware.Gpu;
  const { stageFontBytes } = loaded.Font.Hardware.Gpu;
  const {
    accel,
    resize,
    accelResourceSnapshot,
    accelProtocolSnapshot,
    configureAccelTextureCache,
    dropAccelTexture,
  } = Accel;
  resize(64, 64);
  const bits = (value) => {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value, true);
    return view.getBigUint64(0, true);
  };
  const upload = async (requested, size = 1, color = 0x112233) => {
    const rgba = new Uint8Array(size * size * 4);
    for (let index = 0; index < size * size; index += 1) {
      rgba[index * 4] = (color >>> 16) & 0xff;
      rgba[index * 4 + 1] = (color >>> 8) & 0xff;
      rgba[index * 4 + 2] = color & 0xff;
      rgba[index * 4 + 3] = 0xff;
    }
    stageFontBytes(rgba);
    return accel(46, bits(0), bits(size), bits(size), bits(requested));
  };
  const triangle = () => {
    const bytes = new Uint8Array(3 * 24 + 3 * 4);
    const view = new DataView(bytes.buffer);
    const positions = [[4, 4, 0, 0], [60, 4, 1, 0], [4, 60, 0, 1]];
    positions.forEach((item, index) => {
      const at = index * 24;
      view.setFloat32(at, item[0], true);
      view.setFloat32(at + 4, item[1], true);
      view.setFloat32(at + 8, 0, true);
      view.setFloat32(at + 12, item[2], true);
      view.setFloat32(at + 16, item[3], true);
      bytes.set([255, 255, 255, 255], at + 20);
    });
    bytes.set(new Uint8Array(new Uint32Array([0, 1, 2]).buffer), 3 * 24);
    return bytes;
  };
  const drawTexture = async (textureId) => {
    stageFontBytes(triangle());
    return accel(47, bits(0), bits(0), bits(1048576 * 3 + 3), bits(textureId));
  };

  configureAccelTextureCache(null);
  let snapshot = accelResourceSnapshot();
  assert.equal(snapshot.maxTextureEntries, 256);
  assert.equal(snapshot.maxTextureBytes, 64 * 1024 * 1024);
  assert.equal(snapshot.textureGeneration, 0);

  assert.deepEqual(configureAccelTextureCache({ maxEntries: 3 }), {
    maxEntries: 3,
    maxBytes: 64 * 1024 * 1024,
  });
  assert.equal(await upload(0), 1);
  assert.equal(await upload(0), 2);
  assert.equal(await upload(0), 3);
  assert.equal(await upload(0), 4);
  snapshot = accelResourceSnapshot();
  assert.equal(snapshot.textureCount, 3, "entry cap evicts LRU texture id 1");
  assert.equal(snapshot.textureBytes, 12);
  assert.equal(snapshot.evictedTextures, 1);
  assert.equal(snapshot.textureGeneration, 4, "texture generation stays monotonic");
  assert.equal(accelProtocolSnapshot().textureCount, 3, "protocol surfaces follow texture eviction");
  await assert.rejects(() => drawTexture(1));
  assert.equal(await upload(1), 1, "re-uploading an evicted id recovers it");
  assert.equal(await drawTexture(1), 0, "recovered texture draws again");
  snapshot = accelResourceSnapshot();
  assert.equal(snapshot.textureCount, 3);
  assert.equal(snapshot.textureGeneration, 5);

  /* Deferred destroy keeps retired tiles alive until submitted work completes. */
  configureAccelTextureCache({ maxEntries: 2, maxBytes: 1024 * 1024 });
  assert.equal(await upload(10), 10);
  const texturesBeforeDraw = gpuState.textures.length;
  assert.equal(await drawTexture(10), 0);
  const tileCandidates = gpuState.textures.slice(texturesBeforeDraw);
  assert.ok(tileCandidates.length >= 1, "draw created a GPU texture tile");
  assert.equal(await upload(11), 11);
  assert.equal(await drawTexture(11), 0);
  queueHold = true;
  assert.equal(await upload(12), 12, "upload id 12 evicts LRU texture id 10");
  snapshot = accelResourceSnapshot();
  assert.ok(snapshot.retiredTilesPending > 0, "evicted GPU tiles wait for submitted work");
  assert.ok(tileCandidates.some((texture) => !texture.destroyed), "tiles are not destroyed synchronously");
  await flushQueue();
  snapshot = accelResourceSnapshot();
  assert.equal(snapshot.retiredTilesPending, 0, "retired tiles drain after queue completion");
  assert.ok(tileCandidates.some((texture) => texture.destroyed), "retired tile textures are destroyed");
  queueHold = false;
  await flushQueue();

  /* Byte budget and single oversized texture progress. */
  configureAccelTextureCache({ maxEntries: 100, maxBytes: 8 });
  assert.equal(await upload(20), 20);
  assert.equal(await upload(21), 21);
  assert.equal(await upload(22), 22);
  snapshot = accelResourceSnapshot();
  assert.equal(snapshot.textureCount, 2, "byte cap evicts oldest 4-byte texture");
  assert.equal(snapshot.textureBytes, 8);
  configureAccelTextureCache({ maxEntries: 100, maxBytes: 4 });
  assert.equal(await upload(30, 4), 30);
  snapshot = accelResourceSnapshot();
  assert.equal(snapshot.textureCount, 1);
  assert.equal(snapshot.textureBytes, 64, "single oversized texture is allowed to make progress");
  assert.equal(await upload(31, 4), 31);
  snapshot = accelResourceSnapshot();
  assert.equal(snapshot.textureCount, 1, "second oversized texture evicts the previous one");
  assert.equal(snapshot.textureBytes, 64);

  /* Explicit host drop and protocol surface cleanup. */
  configureAccelTextureCache({ maxEntries: 1, maxBytes: 1024 * 1024 });
  assert.equal(await upload(40), 40);
  const evictedBeforeDrop = accelResourceSnapshot().evictedTextures;
  assert.equal(dropAccelTexture(40), true);
  snapshot = accelResourceSnapshot();
  assert.equal(snapshot.textureCount, 0);
  assert.equal(snapshot.textureBytes, 0);
  assert.equal(snapshot.evictedTextures, evictedBeforeDrop + 1);
  assert.equal(accelProtocolSnapshot().textureCount, 0);
  assert.equal(dropAccelTexture(40), false);
  assert.deepEqual(configureAccelTextureCache(null), {
    maxEntries: 256,
    maxBytes: 64 * 1024 * 1024,
  });
}

console.log(
  "i2-memory-bounds: compact dirty metadata; FontSession face/glyph LRU + recovery; WebGpuAccel texture LRU, deferred destroy, drop and recovery",
);
