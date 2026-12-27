/**
 * @module ZerOS.Hardware.Gpu.SoftwareAccel
 * @description CPU software fallback accelerator for gpu.accel.
 *
 * ---------------------------------------------------------------------------
 * File responsibility
 * ---------------------------------------------------------------------------
 * Used only when the WebGPU backend is not available or explicitly disabled
 * with ?gpu=software. It renders the documented screen primitives, font stamps
 * and ZGP2 textures/triangles into an RGBA CPU color target and copies that
 * target into the video frame memory on present. It never claims a WebGPU
 * device: computeDispatch/computeReduce return null so GpuRuntime falls back
 * to the ZGP2 CPU reference device, and diagnostics mark the backend as
 * software.
 *
 * ---------------------------------------------------------------------------
 * Code organization (strict priority, top to bottom)
 * ---------------------------------------------------------------------------
 *   1. Imports
 *   2. Screen state and rasterization
 *   3. Textures and ZGP2 draws
 *   4. Backend surface (same exports as WebGpuAccel)
 */

/* -------------------------------------------------------------------------- */
/* 1. Imports                                                                  */
/* -------------------------------------------------------------------------- */

import { ZerOS as OpRoot } from "../Enum/AccelOp";
import { ZerOS as ConfigRoot } from "../Config/GpuConfig";
import { ZerOS as GlyphRoot } from "../Structure/UiGlyph";
import { ZerOS as FontBytesRoot } from "../Font/FontBytes";
import { ZerOS as FontSessionRoot } from "../Font/FontSession";
import { type ZerOS as StampRoot } from "../Structure/FontStamp";
import { ZerOS as ProtocolHostRoot } from "../Host/GpuProtocolHost";
import type { ZerOS as ProtocolHostTypes } from "../Host/GpuProtocolHost";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      const Op = OpRoot.Hardware.Gpu.AccelOp;
      const FrameEdgeMax = ConfigRoot.Hardware.Gpu.Config.FrameEdgeMax;
      const FramePixelMaxCount = ConfigRoot.Hardware.Gpu.Config.FramePixelMaxCount;
      const glyphRows = GlyphRoot.Hardware.Gpu.UiGlyphRows;
      const takeFontBytes = FontBytesRoot.Hardware.Gpu.takeFontBytes;
      const machineFont = FontSessionRoot.Hardware.Gpu.machineFont;
      const GpuProtocolHost = ProtocolHostRoot.Hardware.Gpu.GpuProtocolHost;
      type FontStamp = StampRoot.Hardware.Gpu.FontStamp;
      const softwarePrefix = "[ZerOS.Hardware.Gpu.SoftwareAccel]";
      const DefaultTextureCacheMaxEntries = 256;
      const DefaultTextureCacheMaxBytes = 64 * 1024 * 1024;
      const protocolHost = new GpuProtocolHost();

      /* ------------------------------------------------------------------ */
      /* 2. Screen state and rasterization                                   */
      /* ------------------------------------------------------------------ */

      const floatBits = new DataView(new ArrayBuffer(8));
      let width = 1;
      let height = 1;
      let sizeEpoch = 0;
      let publishedSizeEpoch = 0;
      let color: Uint8Array | null = null;
      let colorReady = false;
      let drawn = false;
      let gpuSubmits = 0;
      let readbackOps = 0;
      let readbackBytes = 0;
      let presentSnapshots = 0;
      let inkAny = false;
      let inkLeft = 0;
      let inkTop = 0;
      let inkRight = 0;
      let inkBottom = 0;
      const viewBands: number[] = [];
      let postedX = 0;
      let postedY = 0;

      let paintR = 1;
      let paintG = 1;
      let paintB = 1;
      let paintA = 1;
      let clearR = 0;
      let clearG = 0;
      let clearB = 0;
      let clearA = 1;
      let cornerRadius = 0;
      let scissorOn = false;
      let scissorX = 0;
      let scissorY = 0;
      let scissorW = 1;
      let scissorH = 1;

      let nextTexture = 1;
      let boundTexture = 0;
      let textureBytes = 0;
      let textureGeneration = 0;
      let textureCacheMaxEntries = DefaultTextureCacheMaxEntries;
      let textureCacheMaxBytes = DefaultTextureCacheMaxBytes;
      let evictedTextures = 0;
      let drawFence = 0n;
      const retiredTilesPending = 0;
      const textures = new Map<number, { readonly w: number; readonly h: number; readonly rgba: Uint8Array }>();

      interface DeviceLimitOverride {
        readonly maxTextureDimension2D?: number;
        readonly maxBufferSize?: number;
        readonly maxStorageBufferBindingSize?: number;
      }
      let deviceLimitOverride: DeviceLimitOverride | null = null;

      export interface AccelTextureCacheLimits {
        readonly maxEntries: number;
        readonly maxBytes: number;
      }

      interface SoftwareState {
        readonly color: Uint8Array | null;
        readonly colorReady: boolean;
        readonly drawn: boolean;
        readonly gpuSubmits: number;
        readonly inkAny: boolean;
        readonly inkLeft: number;
        readonly inkTop: number;
        readonly inkRight: number;
        readonly inkBottom: number;
        readonly viewBands: readonly number[];
        readonly postedX: number;
        readonly postedY: number;
        readonly paintR: number;
        readonly paintG: number;
        readonly paintB: number;
        readonly paintA: number;
        readonly clearR: number;
        readonly clearG: number;
        readonly clearB: number;
        readonly clearA: number;
        readonly cornerRadius: number;
        readonly scissorOn: boolean;
        readonly scissorX: number;
        readonly scissorY: number;
        readonly scissorW: number;
        readonly scissorH: number;
      }

      export interface ScreenBatchCheckpoint {
        readonly software: true;
        readonly state: SoftwareState;
      }

      function fail(message: string): never {
        throw new Error(`${softwarePrefix} ${message}`);
      }

      function f64(bits: bigint): number {
        floatBits.setBigInt64(0, BigInt.asIntN(64, bits), true);
        const value = floatBits.getFloat64(0, true);
        if (!Number.isFinite(value)) {
          fail("accel argument is not finite");
        }
        return value;
      }

      function iarg(bits: bigint): number {
        return Math.trunc(f64(bits));
      }

      function clampUnit(value: number): number {
        if (value < 0) {
          return 0;
        }
        if (value > 1) {
          return 1;
        }
        return value;
      }

      function allocateColor(): Uint8Array {
        if (color?.length !== width * height * 4) {
          color = new Uint8Array(width * height * 4);
          colorReady = false;
        }
        return color;
      }

      /** First pass on a fresh target clears with the recorded clear color. */
      function ensurePass(): Uint8Array {
        const target = allocateColor();
        if (!colorReady) {
          const r = Math.round(clampUnit(clearR) * 255);
          const g = Math.round(clampUnit(clearG) * 255);
          const b = Math.round(clampUnit(clearB) * 255);
          const a = Math.round(clampUnit(clearA) * 255);
          for (let index = 0; index < target.length; index += 4) {
            target[index] = r;
            target[index + 1] = g;
            target[index + 2] = b;
            target[index + 3] = a;
          }
          colorReady = true;
        }
        return target;
      }

      function clipBounds(): { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number } {
        let left = 0;
        let top = 0;
        let right = width;
        let bottom = height;
        if (scissorOn) {
          left = Math.max(left, Math.trunc(scissorX));
          top = Math.max(top, Math.trunc(scissorY));
          right = Math.min(right, Math.trunc(scissorX + scissorW));
          bottom = Math.min(bottom, Math.trunc(scissorY + scissorH));
        }
        return { left, top, right, bottom };
      }

      function markInk(x: number, y: number, w: number, h: number): void {
        const bounds = clipBounds();
        const left = Math.max(bounds.left, Math.floor(x));
        const top = Math.max(bounds.top, Math.floor(y));
        const right = Math.min(bounds.right, Math.ceil(x + w));
        const bottom = Math.min(bounds.bottom, Math.ceil(y + h));
        if (right <= left || bottom <= top) {
          return;
        }
        if (!inkAny) {
          inkLeft = left;
          inkTop = top;
          inkRight = right;
          inkBottom = bottom;
          inkAny = true;
          return;
        }
        inkLeft = Math.min(inkLeft, left);
        inkTop = Math.min(inkTop, top);
        inkRight = Math.max(inkRight, right);
        inkBottom = Math.max(inkBottom, bottom);
      }

      function markFull(): void {
        inkLeft = 0;
        inkTop = 0;
        inkRight = width;
        inkBottom = height;
        inkAny = true;
      }

      function blendPixel(target: Uint8Array, index: number, red: number, green: number, blue: number, alpha: number): void {
        if (alpha >= 1) {
          target[index] = red;
          target[index + 1] = green;
          target[index + 2] = blue;
          target[index + 3] = 255;
          return;
        }
        if (alpha <= 0) {
          return;
        }
        const inverse = 1 - alpha;
        target[index] = Math.round(red * alpha + (target[index] ?? 0) * inverse);
        target[index + 1] = Math.round(green * alpha + (target[index + 1] ?? 0) * inverse);
        target[index + 2] = Math.round(blue * alpha + (target[index + 2] ?? 0) * inverse);
        target[index + 3] = Math.round(255 * alpha + (target[index + 3] ?? 0) * inverse);
      }

      function drawRect(x: number, y: number, w: number, h: number): void {
        if (w <= 0 || h <= 0) {
          return;
        }
        const target = ensurePass();
        const bounds = clipBounds();
        const left = Math.max(bounds.left, Math.floor(x));
        const top = Math.max(bounds.top, Math.floor(y));
        const right = Math.min(bounds.right, Math.ceil(x + w));
        const bottom = Math.min(bounds.bottom, Math.ceil(y + h));
        if (right <= left || bottom <= top) {
          return;
        }
        markInk(left, top, right - left, bottom - top);
        const red = Math.round(clampUnit(paintR) * 255);
        const green = Math.round(clampUnit(paintG) * 255);
        const blue = Math.round(clampUnit(paintB) * 255);
        const alpha = clampUnit(paintA);
        if (alpha >= 1) {
          for (let row = top; row < bottom; row += 1) {
            let index = (row * width + left) * 4;
            for (let column = left; column < right; column += 1) {
              target[index] = red;
              target[index + 1] = green;
              target[index + 2] = blue;
              target[index + 3] = 255;
              index += 4;
            }
          }
        } else {
          for (let row = top; row < bottom; row += 1) {
            let index = (row * width + left) * 4;
            for (let column = left; column < right; column += 1) {
              blendPixel(target, index, red, green, blue, alpha);
              index += 4;
            }
          }
        }
        drawn = true;
        gpuSubmits += 1;
      }

      /** Pixel-center SDF matching the screen shader's round/ellipse modes. */
      function drawShape(x: number, y: number, w: number, h: number, mode: number): void {
        if (w < 0 || h < 0) {
          fail("rectangle width or height is negative");
        }
        if (w === 0 || h === 0) {
          return;
        }
        const target = ensurePass();
        const bounds = clipBounds();
        const left = Math.max(bounds.left, Math.floor(x));
        const top = Math.max(bounds.top, Math.floor(y));
        const right = Math.min(bounds.right, Math.ceil(x + w));
        const bottom = Math.min(bounds.bottom, Math.ceil(y + h));
        if (right <= left || bottom <= top) {
          return;
        }
        markInk(left, top, right - left, bottom - top);
        const red = Math.round(clampUnit(paintR) * 255);
        const green = Math.round(clampUnit(paintG) * 255);
        const blue = Math.round(clampUnit(paintB) * 255);
        const alpha = clampUnit(paintA);
        const halfW = w * 0.5;
        const halfH = h * 0.5;
        const centerX = x + halfW;
        const centerY = y + halfH;
        const radius = mode === 2 ? Math.max(0, Math.min(cornerRadius, halfW, halfH)) : 0;
        for (let row = top; row < bottom; row += 1) {
          const py = row + 0.5;
          for (let column = left; column < right; column += 1) {
            const px = column + 0.5;
            let inside: boolean;
            if (mode === 3) {
              const nx = (px - centerX) / halfW;
              const ny = (py - centerY) / halfH;
              inside = nx * nx + ny * ny <= 1;
            } else if (mode === 2) {
              const qx = Math.abs(px - centerX) - (halfW - radius);
              const qy = Math.abs(py - centerY) - (halfH - radius);
              const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
              const insidePart = Math.min(Math.max(qx, qy), 0);
              inside = outside + insidePart - radius <= 0;
            } else {
              inside = true;
            }
            if (inside) {
              blendPixel(target, (row * width + column) * 4, red, green, blue, alpha);
            }
          }
        }
        drawn = true;
        gpuSubmits += 1;
      }

      /** 5x7 glyph atlas, nearest sampled, matching the WebGPU screen path. */
      function drawScreenGlyph(code: number, x: number, y: number, size: number): void {
        if (size < 1) {
          fail("glyph size is less than 1");
        }
        if (code < 0x20 || code > 0x7e) {
          fail("glyph code point is outside 0x20 to 0x7E");
        }
        const cellWidth = size < 2 ? 1 : Math.trunc(size / 2);
        const cellHeight = size;
        if (cellWidth <= 0 || cellHeight <= 0) {
          return;
        }
        const target = ensurePass();
        const bounds = clipBounds();
        const left = Math.max(bounds.left, x);
        const top = Math.max(bounds.top, y);
        const right = Math.min(bounds.right, x + cellWidth);
        const bottom = Math.min(bounds.bottom, y + cellHeight);
        if (right <= left || bottom <= top) {
          return;
        }
        markInk(left, top, right - left, bottom - top);
        const glyph = code - 0x20;
        const red = Math.round(clampUnit(paintR) * 255);
        const green = Math.round(clampUnit(paintG) * 255);
        const blue = Math.round(clampUnit(paintB) * 255);
        const alpha = clampUnit(paintA);
        for (let row = top; row < bottom; row += 1) {
          const sourceRow = Math.min(6, Math.floor(((row + 0.5 - y) / cellHeight) * 7));
          const bits = glyphRows[glyph * 7 + sourceRow] ?? 0;
          for (let column = left; column < right; column += 1) {
            const sourceColumn = Math.min(4, Math.floor(((column + 0.5 - x) / cellWidth) * 5));
            if ((bits & (1 << (4 - sourceColumn))) === 0) {
              continue;
            }
            blendPixel(target, (row * width + column) * 4, red, green, blue, alpha);
          }
        }
        drawn = true;
        gpuSubmits += 1;
      }

      function paintStamp(stamp: FontStamp): void {
        const red = Math.round(clampUnit(paintR) * 255);
        const green = Math.round(clampUnit(paintG) * 255);
        const blue = Math.round(clampUnit(paintB) * 255);
        const alpha = clampUnit(paintA);
        const target = ensurePass();
        const bounds = clipBounds();
        for (let row = 0; row < stamp.height; row += 1) {
          let column = 0;
          while (column < stamp.width) {
            const coverage = stamp.coverage[row * stamp.width + column] ?? 0;
            if (coverage === 0) {
              column += 1;
              continue;
            }
            let end = column + 1;
            while (end < stamp.width && (stamp.coverage[row * stamp.width + end] ?? 0) === coverage) {
              end += 1;
            }
            const run = end - column;
            const x = stamp.x + column;
            const y = stamp.y + row;
            const left = Math.max(bounds.left, x);
            const top = Math.max(bounds.top, y);
            const right = Math.min(bounds.right, x + run);
            const bottom = Math.min(bounds.bottom, y + 1);
            if (right > left && bottom > top) {
              markInk(left, top, right - left, bottom - top);
              const blend = alpha * (coverage / 255);
              for (let px = left; px < right; px += 1) {
                blendPixel(target, (y * width + px) * 4, red, green, blue, blend);
              }
            }
            column = end;
          }
        }
        drawn = true;
        gpuSubmits += 1;
      }

      function paintFont(op: number, a: bigint, b: bigint, c: bigint, d: bigint): number {
        const bytes = takeFontBytes();
        const answer = machineFont().command(op, a, b, c, d, bytes);
        if (!answer.ok) {
          fail("font command was rejected");
        }
        for (const stamp of answer.ink) {
          paintStamp(stamp);
        }
        return answer.id;
      }

      function recordClear(mask: number): void {
        if ((mask & 1) === 0) {
          return;
        }
        const target = ensurePass();
        const r = Math.round(clampUnit(clearR) * 255);
        const g = Math.round(clampUnit(clearG) * 255);
        const b = Math.round(clampUnit(clearB) * 255);
        const a = Math.round(clampUnit(clearA) * 255);
        for (let index = 0; index < target.length; index += 4) {
          target[index] = r;
          target[index + 1] = g;
          target[index + 2] = b;
          target[index + 3] = a;
        }
        markFull();
        drawn = true;
        gpuSubmits += 1;
      }

      function copyBand(srcY: number, dstY: number, bandH: number, bandW: number): number {
        if (srcY < 0 || dstY < 0 || bandH < 0 || bandW < 0) {
          fail("band coordinates or dimensions are negative");
        }
        if (bandH === 0) {
          return 0;
        }
        const span = bandW === 0 ? width : bandW;
        if (srcY + bandH > height || dstY + bandH > height || span > width) {
          fail("copy band is outside the color target");
        }
        const target = ensurePass();
        const bytes = span * 4;
        const copy = target.slice();
        for (let row = 0; row < bandH; row += 1) {
          const from = (srcY + row) * width * 4;
          const to = (dstY + row) * width * 4;
          target.set(copy.subarray(from, from + bytes), to);
        }
        /* Preserve the WebGpuAccel dirty-extension rule: content drawn before
           the band shifts together with the already-painted pixels. */
        if (inkAny) {
          const shift = dstY - srcY;
          const left = inkLeft;
          const top = inkTop;
          const right = inkRight;
          const bottom = inkBottom;
          markInk(left, top + shift, right - left, bottom - top);
        }
        viewBands.push(srcY, dstY, bandH, span);
        colorReady = true;
        drawn = true;
        gpuSubmits += 1;
        return 0;
      }

      function capability(code: number, enabled: boolean): void {
        if (code === 4) {
          scissorOn = enabled;
          return;
        }
        if (code === 1 || code === 2 || code === 3 || code === 5 || code === 6) {
          return;
        }
        fail("there is no such capability");
      }

      function screenHolds(op: number): boolean {
        return op === Op.Fill
          || op === Op.CopyBand
          || op === Op.ScreenGlyph
          || op === Op.Color
          || op === Op.Corner
          || op === Op.Round
          || op === Op.Ellipse
          || op === Op.Scissor
          || op === Op.ClearColor
          || op === Op.ClearDepth
          || op === Op.Clear
          || op === Op.Frame
          || op === Op.Enable
          || op === Op.Disable;
      }

      function held(op: number, a: bigint, b: bigint, c: bigint, d: bigint): number | null {
        if (!screenHolds(op)) {
          return null;
        }
        if (op === Op.Scissor) {
          scissorX = iarg(a);
          scissorY = iarg(b);
          scissorW = iarg(c);
          scissorH = iarg(d);
          return 0;
        }
        if (op === Op.ClearColor) {
          clearR = f64(a);
          clearG = f64(b);
          clearB = f64(c);
          clearA = f64(d);
          return 0;
        }
        if (op === Op.ClearDepth) {
          return 0;
        }
        if (op === Op.Clear) {
          recordClear(iarg(a));
          return 0;
        }
        if (op === Op.Color) {
          paintR = f64(a);
          paintG = f64(b);
          paintB = f64(c);
          paintA = f64(d);
          return 0;
        }
        if (op === Op.Enable) {
          capability(iarg(a), true);
          return 0;
        }
        if (op === Op.Disable) {
          capability(iarg(a), false);
          return 0;
        }
        if (op === Op.Corner) {
          const radius = f64(a);
          if (radius < 0) {
            fail("corner radius is negative");
          }
          cornerRadius = radius;
          return 0;
        }
        if (op === Op.CopyBand) {
          return copyBand(iarg(a), iarg(b), iarg(c), iarg(d));
        }
        if (op === Op.Frame) {
          const edge = f64(a);
          if (edge === 0) {
            return width;
          }
          if (edge === 1) {
            return height;
          }
          fail("there is no such frame edge");
        }
        if (op === Op.Fill) {
          const x = iarg(a);
          const y = iarg(b);
          const w = iarg(c);
          const h = iarg(d);
          if (w < 0 || h < 0) {
            fail("rectangle width or height is negative");
          }
          drawRect(x, y, w, h);
          return 0;
        }
        if (op === Op.Round || op === Op.Ellipse) {
          drawShape(iarg(a), iarg(b), iarg(c), iarg(d), op === Op.Round ? 2 : 3);
          return 0;
        }
        if (op === Op.ScreenGlyph) {
          drawScreenGlyph(iarg(a), iarg(b), iarg(c), iarg(d));
          return 0;
        }
        fail("there is no such screen operation");
      }

      /* ------------------------------------------------------------------ */
      /* 3. Textures and ZGP2 draws                                          */
      /* ------------------------------------------------------------------ */

      function touchTexture(id: number): void {
        const image = textures.get(id);
        if (image === undefined) {
          return;
        }
        textures.delete(id);
        textures.set(id, image);
      }

      function evictTexture(id: number): boolean {
        const image = textures.get(id);
        if (image === undefined) {
          return false;
        }
        textures.delete(id);
        textureBytes = Math.max(0, textureBytes - image.rgba.byteLength);
        if (boundTexture === id) {
          boundTexture = 0;
        }
        evictedTextures += 1;
        return true;
      }

      function enforceTextureCacheLimit(): void {
        while (textures.size > 1 && (textures.size > textureCacheMaxEntries || textureBytes > textureCacheMaxBytes)) {
          const oldest = textures.keys().next().value;
          if (oldest === undefined || !evictTexture(oldest)) {
            break;
          }
        }
      }

      function registerTexture(id: number, w: number, h: number, rgba: Uint8Array): void {
        const previous = textures.get(id);
        if (previous !== undefined) {
          textureBytes = Math.max(0, textureBytes - previous.rgba.byteLength);
        }
        textures.delete(id);
        textures.set(id, { w, h, rgba });
        textureBytes += rgba.byteLength;
        textureGeneration += 1;
        if (id >= nextTexture) {
          nextTexture = id + 1;
        }
        enforceTextureCacheLimit();
      }

      function uploadTexture(w: number, h: number, requested: number): number {
        if (
          w < 1 || h < 1 || w > FrameEdgeMax || h > FrameEdgeMax
          || requested < 0 || requested > 1048576
          || !Number.isSafeInteger(w * h) || w * h > FramePixelMaxCount
        ) {
          fail("texture upload dimensions are invalid");
        }
        const raw = takeFontBytes();
        if (raw?.byteLength !== w * h * 4) {
          fail("texture upload byte length mismatch");
        }
        const id = requested === 0 ? nextTexture : requested;
        registerTexture(id, w, h, raw.slice());
        return id;
      }

      function samplePixel(x: number, y: number): number {
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= width || y >= height) {
          fail("pixel coordinate is outside the target");
        }
        if (color === null || !colorReady) {
          return 0;
        }
        const index = (y * width + x) * 4;
        readbackOps += 1;
        readbackBytes += 4;
        return ((color[index] ?? 0) << 16) | ((color[index + 1] ?? 0) << 8) | (color[index + 2] ?? 0);
      }

      function drawTriangles(raw: Uint8Array | null, packed: number, textureId: number, instanceCount = 0): void {
        if (packed < 1 || textureId < 0 || textureId > 1048576) {
          fail("triangle arguments are invalid");
        }
        const vertexCount = packed % 1048576;
        const indexCount = Math.floor(packed / 1048576);
        if (vertexCount < 1 || indexCount < 3 || indexCount % 3 !== 0 || vertexCount > 1048576 || indexCount > 1048576) {
          fail("triangle counts are invalid");
        }
        const instanced = instanceCount !== 0;
        if (instanced && (instanceCount < 1 || instanceCount > 1048576)) {
          fail("instance count is invalid");
        }
        const vertexBytes = vertexCount * 24;
        const indexBytes = indexCount * 4;
        const instanceBytes = instanced ? instanceCount * 24 : 0;
        if (raw?.byteLength !== vertexBytes + indexBytes + instanceBytes) {
          fail("triangle buffers are incomplete");
        }
        let image: { readonly w: number; readonly h: number; readonly rgba: Uint8Array } | null = null;
        if (textureId > 0) {
          const found = textures.get(textureId);
          if (found === undefined) {
            fail(`texture ${String(textureId)} is missing`);
          }
          touchTexture(textureId);
          image = found;
        }
        const target = ensurePass();
        const bounds = clipBounds();
        const vertices = new DataView(raw.buffer, raw.byteOffset, vertexBytes);
        const indices = new DataView(raw.buffer, raw.byteOffset + vertexBytes, indexBytes);
        const instances = instanced
          ? new DataView(raw.buffer, raw.byteOffset + vertexBytes + indexBytes, instanceBytes)
          : null;
        const edge = (ax: number, ay: number, bx: number, by: number, px: number, py: number): number =>
          (bx - ax) * (py - ay) - (by - ay) * (px - ax);
        const loops = instanced ? instanceCount : 1;
        for (let instance = 0; instance < loops; instance += 1) {
          let tx = 0;
          let ty = 0;
          let sx = 1;
          let sy = 1;
          let tr = 1;
          let tg = 1;
          let tb = 1;
          let ta = 1;
          if (instances !== null) {
            const at = instance * 24;
            tx = instances.getFloat32(at, true);
            ty = instances.getFloat32(at + 4, true);
            sx = instances.getFloat32(at + 8, true);
            sy = instances.getFloat32(at + 12, true);
            tr = instances.getUint8(at + 16) / 255;
            tg = instances.getUint8(at + 17) / 255;
            tb = instances.getUint8(at + 18) / 255;
            ta = instances.getUint8(at + 19) / 255;
          }
          const vertex = (index: number): {
            readonly x: number;
            readonly y: number;
            readonly u: number;
            readonly v: number;
            readonly r: number;
            readonly g: number;
            readonly b: number;
            readonly a: number;
          } => {
            const at = index * 24;
            return {
              x: vertices.getFloat32(at, true) * sx + tx,
              y: vertices.getFloat32(at + 4, true) * sy + ty,
              u: vertices.getFloat32(at + 12, true),
              v: vertices.getFloat32(at + 16, true),
              r: (vertices.getUint8(at + 20) / 255) * tr,
              g: (vertices.getUint8(at + 21) / 255) * tg,
              b: (vertices.getUint8(at + 22) / 255) * tb,
              a: (vertices.getUint8(at + 23) / 255) * ta,
            };
          };
          for (let triangle = 0; triangle < indexCount; triangle += 3) {
            const i0 = indices.getUint32(triangle * 4, true);
            const i1 = indices.getUint32((triangle + 1) * 4, true);
            const i2 = indices.getUint32((triangle + 2) * 4, true);
            if (i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
              fail("triangle index is outside vertices");
            }
            const v0 = vertex(i0);
            const v1 = vertex(i1);
            const v2 = vertex(i2);
            const area = edge(v0.x, v0.y, v1.x, v1.y, v2.x, v2.y);
            if (Math.abs(area) < 1e-9) {
              continue;
            }
            const left = Math.max(bounds.left, Math.floor(Math.min(v0.x, v1.x, v2.x)));
            const top = Math.max(bounds.top, Math.floor(Math.min(v0.y, v1.y, v2.y)));
            const right = Math.min(bounds.right, Math.ceil(Math.max(v0.x, v1.x, v2.x)));
            const bottom = Math.min(bounds.bottom, Math.ceil(Math.max(v0.y, v1.y, v2.y)));
            if (right <= left || bottom <= top) {
              continue;
            }
            markInk(left, top, right - left, bottom - top);
            for (let row = top; row < bottom; row += 1) {
              const py = row + 0.5;
              for (let column = left; column < right; column += 1) {
                const px = column + 0.5;
                const w0 = edge(v1.x, v1.y, v2.x, v2.y, px, py) / area;
                const w1 = edge(v2.x, v2.y, v0.x, v0.y, px, py) / area;
                const w2 = edge(v0.x, v0.y, v1.x, v1.y, px, py) / area;
                if (w0 < -1e-6 || w1 < -1e-6 || w2 < -1e-6) {
                  continue;
                }
                let red = v0.r * w0 + v1.r * w1 + v2.r * w2;
                let green = v0.g * w0 + v1.g * w1 + v2.g * w2;
                let blue = v0.b * w0 + v1.b * w1 + v2.b * w2;
                let alpha = Math.max(0, Math.min(1, v0.a * w0 + v1.a * w1 + v2.a * w2));
                if (image !== null) {
                  const u = v0.u * w0 + v1.u * w1 + v2.u * w2;
                  const v = v0.v * w0 + v1.v * w1 + v2.v * w2;
                  const txel = Math.min(image.w - 1, Math.max(0, Math.floor(u * image.w)));
                  const tyel = Math.min(image.h - 1, Math.max(0, Math.floor(v * image.h)));
                  const texel = (tyel * image.w + txel) * 4;
                  red *= (image.rgba[texel] ?? 0) / 255;
                  green *= (image.rgba[texel + 1] ?? 0) / 255;
                  blue *= (image.rgba[texel + 2] ?? 0) / 255;
                  alpha *= (image.rgba[texel + 3] ?? 255) / 255;
                }
                const at = (row * width + column) * 4;
                const inverse = 1 - alpha;
                /* Match the ZGP2 draw pipeline blend: srcFactor one, dstFactor one-minus-src-alpha. */
                target[at] = Math.max(0, Math.min(255, Math.round((red + (target[at] ?? 0) / 255 * inverse) * 255)));
                target[at + 1] = Math.max(0, Math.min(255, Math.round((green + (target[at + 1] ?? 0) / 255 * inverse) * 255)));
                target[at + 2] = Math.max(0, Math.min(255, Math.round((blue + (target[at + 2] ?? 0) / 255 * inverse) * 255)));
                target[at + 3] = Math.max(0, Math.min(255, Math.round((alpha + ((target[at + 3] ?? 0) / 255) * inverse) * 255)));
              }
            }
          }
        }
        drawn = true;
        gpuSubmits += 1;
        drawFence += 1n;
      }

      /* ------------------------------------------------------------------ */
      /* 4. Backend surface (same exports as WebGpuAccel)                    */
      /* ------------------------------------------------------------------ */

      export function beginScreenBatch(): ScreenBatchCheckpoint {
        const state: SoftwareState = {
          color: color === null ? null : color.slice(),
          colorReady,
          drawn,
          gpuSubmits,
          inkAny,
          inkLeft,
          inkTop,
          inkRight,
          inkBottom,
          viewBands: viewBands.slice(),
          postedX,
          postedY,
          paintR,
          paintG,
          paintB,
          paintA,
          clearR,
          clearG,
          clearB,
          clearA,
          cornerRadius,
          scissorOn,
          scissorX,
          scissorY,
          scissorW,
          scissorH,
        };
        return { software: true, state };
      }

      export function rollbackScreenBatch(checkpoint: ScreenBatchCheckpoint | null): void {
        if (checkpoint === null) {
          return;
        }
        const state = checkpoint.state;
        color = state.color === null ? null : state.color.slice();
        colorReady = state.colorReady;
        drawn = state.drawn;
        gpuSubmits = state.gpuSubmits;
        inkAny = state.inkAny;
        inkLeft = state.inkLeft;
        inkTop = state.inkTop;
        inkRight = state.inkRight;
        inkBottom = state.inkBottom;
        viewBands.length = 0;
        viewBands.push(...state.viewBands);
        postedX = state.postedX;
        postedY = state.postedY;
        paintR = state.paintR;
        paintG = state.paintG;
        paintB = state.paintB;
        paintA = state.paintA;
        clearR = state.clearR;
        clearG = state.clearG;
        clearB = state.clearB;
        clearA = state.clearA;
        cornerRadius = state.cornerRadius;
        scissorOn = state.scissorOn;
        scissorX = state.scissorX;
        scissorY = state.scissorY;
        scissorW = state.scissorW;
        scissorH = state.scissorH;
      }

      export function resize(nextWidth: number, nextHeight: number): void {
        width = nextWidth;
        height = nextHeight;
        scissorX = 0;
        scissorY = 0;
        scissorW = nextWidth;
        scissorH = nextHeight;
        color = null;
        colorReady = false;
        drawn = false;
        inkAny = false;
        viewBands.length = 0;
        sizeEpoch += 1;
      }

      export function configureAccelTextureCache(limits: Partial<AccelTextureCacheLimits> | null): AccelTextureCacheLimits {
        if (limits === null) {
          textureCacheMaxEntries = DefaultTextureCacheMaxEntries;
          textureCacheMaxBytes = DefaultTextureCacheMaxBytes;
        } else {
          if (limits.maxEntries !== undefined) {
            if (!Number.isSafeInteger(limits.maxEntries) || limits.maxEntries < 1) {
              fail("texture cache maxEntries must be a positive safe integer");
            }
            textureCacheMaxEntries = limits.maxEntries;
          }
          if (limits.maxBytes !== undefined) {
            if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 1) {
              fail("texture cache maxBytes must be a positive safe integer");
            }
            textureCacheMaxBytes = limits.maxBytes;
          }
        }
        enforceTextureCacheLimit();
        return { maxEntries: textureCacheMaxEntries, maxBytes: textureCacheMaxBytes };
      }

      export function dropAccelTexture(id: number): boolean {
        return evictTexture(id);
      }

      export function accelProtocolSnapshot(): ProtocolHostTypes.Hardware.Gpu.GpuProtocolSnapshot & { readonly textureCount: number } {
        return { ...protocolHost.snapshot(), textureCount: textures.size };
      }

      export function accelResourceSnapshot(): {
        readonly textureCount: number;
        readonly textureBytes: number;
        readonly textureGeneration: number;
        readonly evictedTextures: number;
        readonly maxTextureEntries: number;
        readonly maxTextureBytes: number;
        readonly retiredTilesPending: number;
        readonly submitCount: number;
        readonly drawFence: bigint;
      } {
        return {
          textureCount: textures.size,
          textureBytes,
          textureGeneration,
          evictedTextures,
          maxTextureEntries: textureCacheMaxEntries,
          maxTextureBytes: textureCacheMaxBytes,
          retiredTilesPending,
          submitCount: gpuSubmits,
          drawFence,
        };
      }

      export function setDeviceLimitOverride(limits: DeviceLimitOverride | null): void {
        if (limits === null) {
          deviceLimitOverride = null;
          return;
        }
        const check = (value: number | undefined, name: string): void => {
          if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
            fail(`${name} must be a positive safe integer`);
          }
        };
        check(limits.maxTextureDimension2D, "maxTextureDimension2D");
        check(limits.maxBufferSize, "maxBufferSize");
        check(limits.maxStorageBufferBindingSize, "maxStorageBufferBindingSize");
        deviceLimitOverride = {
          ...(limits.maxTextureDimension2D === undefined ? {} : { maxTextureDimension2D: limits.maxTextureDimension2D }),
          ...(limits.maxBufferSize === undefined ? {} : { maxBufferSize: limits.maxBufferSize }),
          ...(limits.maxStorageBufferBindingSize === undefined ? {} : { maxStorageBufferBindingSize: limits.maxStorageBufferBindingSize }),
        };
      }

      export function accelTransferSnapshot(): {
        readonly readbackOps: number;
        readonly readbackBytes: number;
        readonly presentSnapshots: number;
        readonly submitCount: number;
      } {
        return { readbackOps, readbackBytes, presentSnapshots, submitCount: gpuSubmits };
      }

      export async function flushScreen(): Promise<void> {
        /* CPU rasterization is immediate; nothing is queued. */
      }

      export function accelImmediate(op: number, a: bigint, b: bigint, c: bigint, d: bigint): number | null {
        if (!screenHolds(op)) {
          return null;
        }
        return held(op, a, b, c, d);
      }

      export async function accel(op: number, a: bigint, b: bigint, c: bigint, d: bigint): Promise<number> {
        await Promise.resolve();
        if (op === Op.FontFace || op === Op.FontSelect || op === Op.FontDraw) {
          return paintFont(op, a, b, c, d);
        }
        if (op === Op.TextureUpload) {
          return uploadTexture(iarg(b), iarg(c), iarg(d));
        }
        if (op === Op.DrawTriangles) {
          drawTriangles(takeFontBytes(), iarg(c), iarg(d));
          return 0;
        }
        if (op === Op.DrawInstances) {
          const packed = iarg(c);
          const packedInstances = iarg(d);
          if (packed < 1 || packedInstances < 1048576) {
            fail("instance draw arguments are invalid");
          }
          const instanceCount = Math.floor(packedInstances / 1048576);
          const textureId = packedInstances % 1048576;
          drawTriangles(takeFontBytes(), packed, textureId, instanceCount);
          return 0;
        }
        if (op === Op.SamplePixel) {
          return samplePixel(iarg(a), iarg(b));
        }
        const immediate = held(op, a, b, c, d);
        if (immediate !== null) {
          return immediate;
        }
        if (op === Op.GenTexture) {
          const id = nextTexture;
          registerTexture(id, 1, 1, Uint8Array.of(255, 255, 255, 255));
          return id;
        }
        if (op === Op.DrawArrays) {
          if (iarg(c) > 0) {
            fail("software accelerator does not implement 3D DrawArrays");
          }
          return 0;
        }
        if (op === Op.End) {
          fail("software accelerator does not implement 3D immediate batches");
        }
        if (
          op === Op.Viewport || op === Op.BindTexture || op === Op.TexImage
          || op === Op.Vertex || op === Op.TexCoord || op === Op.Normal
          || op === Op.Begin || op === Op.MatrixMode
          || op === Op.LoadIdentity || op === Op.PushMatrix || op === Op.PopMatrix
          || op === Op.Translate || op === Op.Rotate || op === Op.Scale
          || op === Op.Ortho || op === Op.OrthoDepth || op === Op.Frustum || op === Op.FrustumDepth
          || op === Op.BlendFunc || op === Op.DepthFunc || op === Op.CullFace || op === Op.FrontFace
        ) {
          return 0;
        }
        fail(`there is no such accel op ${String(op)}`);
      }

      export function gpuNeedsSubmit(): boolean {
        return sizeEpoch !== publishedSizeEpoch || drawn || inkAny || viewBands.length > 0;
      }

      export function noteGpuPublished(): void {
        publishedSizeEpoch = sizeEpoch;
      }

      export function gpuSubmitCount(): number {
        return gpuSubmits;
      }

      export function viewOrigin(): { readonly x: number; readonly y: number } {
        return { x: postedX, y: postedY };
      }

      export function takeViewBands(): readonly number[] {
        const copy = viewBands.slice();
        viewBands.length = 0;
        return copy;
      }

      export async function computeDispatch(): Promise<null> {
        await Promise.resolve();
        return null;
      }

      export async function computeReduce(): Promise<null> {
        await Promise.resolve();
        return null;
      }

      export function accelDeviceSnapshot(): {
        readonly deviceAvailable: boolean;
        readonly deviceGeneration: number;
        readonly deviceCreateCount: number;
        readonly deviceLostCount: number;
        readonly deviceLostPromiseCount: number;
        readonly lastDeviceLoss: { readonly reason: string; readonly message: string } | null;
        readonly limits: {
          readonly maxTextureDimension2D: number;
          readonly maxBufferSize: number;
          readonly maxStorageBufferBindingSize: number;
        } | null;
        readonly effectiveLimits: {
          readonly maxTextureDimension2D: number;
          readonly maxBufferSize: number;
          readonly maxStorageBufferBindingSize: number;
        } | null;
        readonly forcedLimits: DeviceLimitOverride | null;
        readonly computeDeviceAvailable: boolean;
        readonly computeDeviceCreateCount: number;
        readonly computeDeviceLostCount: number;
        readonly computeDeviceLostPromiseCount: number;
        readonly lastComputeDeviceLoss: { readonly reason: string; readonly message: string } | null;
        readonly computeTimestampSupport: boolean;
        readonly computeFence: bigint;
      } {
        return {
          deviceAvailable: false,
          deviceGeneration: 0,
          deviceCreateCount: 0,
          deviceLostCount: 0,
          deviceLostPromiseCount: 0,
          lastDeviceLoss: null,
          limits: null,
          effectiveLimits: null,
          forcedLimits: deviceLimitOverride,
          computeDeviceAvailable: false,
          computeDeviceCreateCount: 0,
          computeDeviceLostCount: 0,
          computeDeviceLostPromiseCount: 0,
          lastComputeDeviceLoss: null,
          computeTimestampSupport: false,
          computeFence: 0n,
        };
      }

      export async function destroyDevices(): Promise<{
        readonly drawLost: { readonly reason: string; readonly message: string } | null;
        readonly computeLost: { readonly reason: string; readonly message: string } | null;
      }> {
        await Promise.resolve();
        return { drawLost: null, computeLost: null };
      }

      export function handoffSnapshot(): {
        readonly accepted: Promise<void>;
        readonly picture: Promise<ImageBitmap | null>;
      } {
        return {
          accepted: Promise.resolve(),
          picture: Promise.resolve(null),
        };
      }

      export async function snapshot(): Promise<ImageBitmap | null> {
        await Promise.resolve();
        return null;
      }

      function copyColorToFrame(frame: Uint32Array, frameWidth: number, frameHeight: number): boolean {
        if (color === null || !colorReady) {
          return false;
        }
        const copyWidth = Math.min(width, frameWidth);
        const copyHeight = Math.min(height, frameHeight);
        for (let row = 0; row < copyHeight; row += 1) {
          let source = row * width * 4;
          let target = row * frameWidth;
          for (let column = 0; column < copyWidth; column += 1) {
            frame[target] = ((color[source] ?? 0) << 16) | ((color[source + 1] ?? 0) << 8) | (color[source + 2] ?? 0);
            source += 4;
            target += 1;
          }
        }
        readbackOps += 1;
        readbackBytes += copyWidth * copyHeight * 4;
        presentSnapshots += 1;
        drawn = false;
        inkAny = false;
        return true;
      }

      export async function blit(frame: Uint32Array, frameWidth: number, frameHeight: number): Promise<void> {
        await Promise.resolve();
        if (!drawn) {
          return;
        }
        copyColorToFrame(frame, frameWidth, frameHeight);
      }

      export async function blitCurrent(frame: Uint32Array, frameWidth: number, frameHeight: number): Promise<boolean> {
        await Promise.resolve();
        return copyColorToFrame(frame, frameWidth, frameHeight);
      }
    }
  }
}
