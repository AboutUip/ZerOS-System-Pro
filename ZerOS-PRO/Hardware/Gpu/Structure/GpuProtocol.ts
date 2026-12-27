/**
 * @module ZerOS.Hardware.Gpu.GpuProtocol
 * @description ZGP2 纯 TypeScript 参考核心
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 驻留缓冲区/二维面资源表、GPOperation 1..8、批命令解码校验、严格递增的
 * 完成 fence、延迟回收、换代丢失语义，以及 CPU 参考计算与基础软件绘制。
 * 不触碰 DOM、WebGPU 或现有 ZGP2 显卡路径。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 协议常量与类型
 *   2. 配置与布局
 *   3. 分页后备
 *   4. 批编解码与像素规则
 *   5. CPU 参考计算
 *   6. 设备与端点
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      export namespace Protocol {
        /* ------------------------------------------------------------------ */
        /* 1. 协议常量与类型                                                   */
        /* ------------------------------------------------------------------ */

        export const ProtocolId = "ZGP2";
        export const U64Max = 18446744073709551615n;

        export const Op = {
          Buffer: 1,
          Surface: 2,
          Upload: 3,
          Download: 4,
          Batch: 5,
          Wait: 6,
          Drop: 7,
          Usage: 8,
        } as const;

        export const DrawOp = {
          Clear: 1,
          Fill: 2,
          Blit: 3,
          Blend: 4,
          Compose: 5,
          Glyphs: 6,
          Triangles: 7,
          Dispatch: 8,
          Reduce: 9,
          Copy: 10,
        } as const;

        export const Format = {
          Rgba8: 1,
          A8: 2,
          DepthF32: 3,
        } as const;

        export const DispatchOp = {
          Add: 0,
          Sub: 1,
          Mul: 2,
          Xor: 3,
        } as const;

        export const ReduceOp = {
          Add: 0,
          Min: 1,
          Max: 2,
          Xor: 3,
        } as const;

        export const Status = {
          Ok: "OK",
          Invalid: "INVALID",
          Overflow: "OVERFLOW",
          Resource: "RESOURCE",
          Lost: "LOST",
          Unsupported: "UNSUPPORTED",
          Timeout: "TIMEOUT",
        } as const;

        export type ProtocolCode = (typeof Status)[keyof typeof Status];
        export type ErrorCode = Exclude<ProtocolCode, "OK">;

        export interface Ok<T> {
          readonly ok: true;
          readonly code: "OK";
          readonly value: T;
        }

        export interface Failure {
          readonly ok: false;
          readonly code: ErrorCode;
          readonly message: string;
        }

        export type Result<T> = Ok<T> | Failure;

        function ok<T>(value: T): Ok<T> {
          return { ok: true, code: "OK", value };
        }

        function fail(code: ErrorCode, message: string): Failure {
          return { ok: false, code, message };
        }

        export interface GpuConfig {
          readonly residentBytes: bigint;
          readonly bufferBytes: bigint;
          readonly edge: bigint;
          readonly pixels: bigint;
          readonly layers: bigint;
          readonly draws: bigint;
          readonly glyphs: bigint;
          readonly workItems: bigint;
          readonly frames: bigint;
          readonly compute: number;
        }

        export interface GpuConfigInput {
          readonly residentBytes: unknown;
          readonly bufferBytes: unknown;
          readonly edge: unknown;
          readonly pixels: unknown;
          readonly layers: unknown;
          readonly draws: unknown;
          readonly glyphs: unknown;
          readonly workItems: unknown;
          readonly frames: unknown;
          readonly compute: unknown;
        }

        /** 扩展配置下限：驻留 1 GiB、单缓冲 512 MiB、8K 面、compute=1 与 4 Mi 工作项。 */
        export const ExtensionConfig: GpuConfig = {
          residentBytes: 1073741824n,
          bufferBytes: 536870912n,
          edge: 32768n,
          pixels: 67108864n,
          layers: 256n,
          draws: 65536n,
          glyphs: 16384n,
          workItems: 4194304n,
          frames: 3n,
          compute: 1,
        };

        /** 无 GPU 时的软件基础绘制配置，默认关闭计算。 */
        export const SoftwareConfig: GpuConfig = {
          residentBytes: 67108864n,
          bufferBytes: 67108864n,
          edge: 4096n,
          pixels: 16777216n,
          layers: 256n,
          draws: 65536n,
          glyphs: 16384n,
          workItems: 1048576n,
          frames: 4n,
          compute: 0,
        };

        export interface UsageSnapshot {
          readonly residentBytes: bigint;
          readonly allocatedBytes: bigint;
          readonly copiesBytes: bigint;
          readonly readbacksBytes: bigint;
        }

        export interface ResourceInfo {
          readonly handle: bigint;
          readonly id: bigint;
          readonly generation: bigint;
          readonly kind: "buffer" | "surface";
          readonly format: number;
          readonly bytes: bigint;
          readonly refs: number;
          readonly dropped: boolean;
          readonly residentBytes: bigint;
          readonly layout: SurfaceLayout | null;
        }

        export interface CreatedResource {
          readonly handle: bigint;
          readonly kind: "buffer" | "surface";
          readonly bytes: bigint;
          readonly layout: SurfaceLayout | null;
        }

        export interface UploadResult {
          readonly written: bigint;
        }

        export interface DownloadResult {
          readonly data: Uint8Array;
          readonly bytes: bigint;
        }

        export interface BatchPreview {
          readonly commandCount: number;
          readonly fence: bigint;
        }

        export interface BatchResult {
          readonly fence: bigint;
        }

        export interface WaitResult {
          readonly finishedNs: bigint;
        }

        export interface DropResult {
          readonly reclaimed: boolean;
          readonly pendingRefs: number;
        }

        export interface CompleteResult {
          readonly completed: bigint;
        }

        export interface LoseResult {
          readonly generation: bigint;
        }

        export interface DeviceCounters {
          readonly batches: bigint;
          readonly drawCommands: bigint;
          readonly dispatchCalls: bigint;
          readonly dispatchedElements: bigint;
          readonly reduceCalls: bigint;
          readonly reducedElements: bigint;
          readonly dispatchNs: bigint;
          readonly reduceNs: bigint;
        }

        export interface DeviceOptions {
          readonly autoComplete?: boolean;
          readonly generation?: bigint;
          readonly nowNs?: () => bigint;
        }

        export interface CpuEndpointOptions extends DeviceOptions {
          readonly config?: GpuConfig;
        }

        export interface GpuDevice {
          readonly protocolId: "ZGP2";
          readonly mode: "gpu-reference" | "cpu-reference";
          readonly generation: bigint;
          readonly config: GpuConfig;
          buffer(length: bigint): Result<CreatedResource>;
          surface(width: bigint, height: bigint, format: number): Result<CreatedResource>;
          upload(handle: bigint, offset: bigint, data: Uint8Array): Result<UploadResult>;
          /** Paged RGB24 (0xRRGGBB) pixel upload expanded to RGBA8 without a full-frame scratch buffer. */
          uploadPackedRgba8(handle: bigint, offset: bigint, pixels: Uint32Array, pixelCount: number): Result<UploadResult>;
          download(handle: bigint, offset: bigint, length: bigint): Result<DownloadResult>;
          validateBatch(commands: Uint8Array): Result<BatchPreview>;
          batch(commands: Uint8Array): Result<BatchResult>;
          wait(fence: bigint, timeoutMs?: number): Result<WaitResult>;
          drop(handle: bigint): Result<DropResult>;
          usage(): UsageSnapshot;
          inspect(handle: bigint): Result<ResourceInfo>;
          surfaceLayout(handle: bigint): Result<SurfaceLayout>;
          complete(fence?: bigint): Result<CompleteResult>;
          counters(): DeviceCounters;
          loseDevice(): Result<LoseResult>;
        }

        /* ------------------------------------------------------------------ */
        /* 2. 配置与布局                                                       */
        /* ------------------------------------------------------------------ */

        function configU64(value: unknown, name: string): Result<bigint> {
          if (typeof value !== "bigint" || value < 1n || value > U64Max) {
            return fail(Status.Invalid, `${name} must be u64 in [1, 2^64-1]`);
          }
          return ok(value);
        }

        export function validateConfig(input: GpuConfigInput): Result<GpuConfig> {
          const residentBytes = configU64(input.residentBytes, "residentBytes");
          if (!residentBytes.ok) return residentBytes;
          const bufferBytes = configU64(input.bufferBytes, "bufferBytes");
          if (!bufferBytes.ok) return bufferBytes;
          const edge = configU64(input.edge, "edge");
          if (!edge.ok) return edge;
          const pixels = configU64(input.pixels, "pixels");
          if (!pixels.ok) return pixels;
          const layers = configU64(input.layers, "layers");
          if (!layers.ok) return layers;
          const draws = configU64(input.draws, "draws");
          if (!draws.ok) return draws;
          const glyphs = configU64(input.glyphs, "glyphs");
          if (!glyphs.ok) return glyphs;
          const workItems = configU64(input.workItems, "workItems");
          if (!workItems.ok) return workItems;
          const frames = configU64(input.frames, "frames");
          if (!frames.ok) return frames;
          if (input.compute !== 0 && input.compute !== 1) {
            return fail(Status.Invalid, "compute must be 0 or 1");
          }
          return ok({
            residentBytes: residentBytes.value,
            bufferBytes: bufferBytes.value,
            edge: edge.value,
            pixels: pixels.value,
            layers: layers.value,
            draws: draws.value,
            glyphs: glyphs.value,
            workItems: workItems.value,
            frames: frames.value,
            compute: input.compute === 1 ? 1 : 0,
          });
        }

        export interface SurfaceFormatInfo {
          readonly format: number;
          readonly name: string;
          readonly bytesPerPixel: number;
        }

        const FormatTable: readonly (SurfaceFormatInfo | null)[] = [
          null,
          { format: Format.Rgba8, name: "rgba8", bytesPerPixel: 4 },
          { format: Format.A8, name: "a8", bytesPerPixel: 1 },
          { format: Format.DepthF32, name: "depth-f32", bytesPerPixel: 4 },
        ];

        export function surfaceFormatInfo(format: number): SurfaceFormatInfo | null {
          if (!Number.isInteger(format) || format < 1 || format > 3) return null;
          return FormatTable[format] ?? null;
        }

        export const TileEdge = 64n;

        export interface SurfaceLayout {
          readonly width: bigint;
          readonly height: bigint;
          readonly format: number;
          readonly formatName: string;
          readonly bytesPerPixel: number;
          readonly rowBytes: bigint;
          readonly logicalBytes: bigint;
          readonly tileEdge: bigint;
          readonly tilesX: bigint;
          readonly tilesY: bigint;
          readonly tileCount: bigint;
          readonly tiled: boolean;
        }

        export function computeSurfaceLayout(width: bigint, height: bigint, format: number): Result<SurfaceLayout> {
          if (width < 1n || height < 1n) return fail(Status.Invalid, "surface dimensions must be positive");
          if (width > U64Max || height > U64Max) return fail(Status.Overflow, "surface dimension exceeds u64");
          const info = surfaceFormatInfo(format);
          if (info === null) return fail(Status.Invalid, "unknown surface format");
          const rowBytes = width * BigInt(info.bytesPerPixel);
          if (rowBytes > U64Max) return fail(Status.Overflow, "surface row bytes overflow");
          const logicalBytes = rowBytes * height;
          if (logicalBytes > U64Max) return fail(Status.Overflow, "surface logical bytes overflow");
          const tilesX = (width - 1n) / TileEdge + 1n;
          const tilesY = (height - 1n) / TileEdge + 1n;
          return ok({
            width,
            height,
            format,
            formatName: info.name,
            bytesPerPixel: info.bytesPerPixel,
            rowBytes,
            logicalBytes,
            tileEdge: TileEdge,
            tilesX,
            tilesY,
            tileCount: tilesX * tilesY,
            tiled: true,
          });
        }

        /* ------------------------------------------------------------------ */
        /* 3. 分页后备                                                         */
        /* ------------------------------------------------------------------ */

        const PageSize = 65536;
        const PageSizeBig = 65536n;

        interface Storage {
          readonly bytes: bigint;
          readonly pages: Map<bigint, Uint8Array>;
        }

        interface ResourceRecord {
          readonly handle: bigint;
          readonly id: bigint;
          readonly generation: bigint;
          readonly kind: "buffer" | "surface";
          readonly storage: Storage;
          readonly bytes: bigint;
          readonly layout: SurfaceLayout | null;
          readonly format: number;
          readonly width: number;
          readonly height: number;
          readonly rowBytes: number;
          readonly bpp: number;
          refs: number;
          dropped: boolean;
        }

        function createStorage(bytes: bigint): Storage {
          return { bytes, pages: new Map<bigint, Uint8Array>() };
        }

        function storageByte(storage: Storage, offset: bigint): number {
          const page = storage.pages.get(offset / PageSizeBig);
          if (page === undefined) return 0;
          return page[Number(offset % PageSizeBig)] ?? 0;
        }

        function ensureStoragePage(storage: Storage, index: bigint): Uint8Array {
          let page = storage.pages.get(index);
          if (page === undefined) {
            page = new Uint8Array(PageSize);
            storage.pages.set(index, page);
          }
          return page;
        }

        function storageSetByte(storage: Storage, offset: bigint, value: number): void {
          const page = ensureStoragePage(storage, offset / PageSizeBig);
          page[Number(offset % PageSizeBig)] = value & 0xff;
        }

        function storageWritePackedRgba8(storage: Storage, offset: bigint, pixels: Uint32Array, pixelCount: number): void {
          if (offset % 4n === 0n) {
            const basePixel = offset / 4n;
            let pixelIndex = 0;
            while (pixelIndex < pixelCount) {
              const absolutePixel = basePixel + BigInt(pixelIndex);
              const pageIndex = (absolutePixel * 4n) / PageSizeBig;
              const inner = Number((absolutePixel * 4n) % PageSizeBig);
              const inPage = Math.min((PageSize - inner) >> 2, pixelCount - pixelIndex);
              const page = ensureStoragePage(storage, pageIndex);
              for (let index = 0; index < inPage; index += 1) {
                const pixel = pixels[pixelIndex + index] ?? 0;
                const at = inner + index * 4;
                page[at] = (pixel >>> 16) & 0xff;
                page[at + 1] = (pixel >>> 8) & 0xff;
                page[at + 2] = pixel & 0xff;
                page[at + 3] = 0xff;
              }
              pixelIndex += inPage;
            }
            return;
          }
          let at = offset;
          for (let index = 0; index < pixelCount; index += 1) {
            const pixel = pixels[index] ?? 0;
            storageSetByte(storage, at, (pixel >>> 16) & 0xff);
            storageSetByte(storage, at + 1n, (pixel >>> 8) & 0xff);
            storageSetByte(storage, at + 2n, pixel & 0xff);
            storageSetByte(storage, at + 3n, 0xff);
            at += 4n;
          }
        }

        function storageRead(storage: Storage, offset: bigint, length: number): Uint8Array {
          const out = new Uint8Array(length);
          let at = offset;
          let pos = 0;
          while (pos < length) {
            const index = at / PageSizeBig;
            const inner = Number(at % PageSizeBig);
            const chunk = Math.min(PageSize - inner, length - pos);
            const page = storage.pages.get(index);
            if (page !== undefined) out.set(page.subarray(inner, inner + chunk), pos);
            at += BigInt(chunk);
            pos += chunk;
          }
          return out;
        }

        function storageWrite(storage: Storage, offset: bigint, data: Uint8Array): void {
          let at = offset;
          let pos = 0;
          while (pos < data.length) {
            const index = at / PageSizeBig;
            const inner = Number(at % PageSizeBig);
            const chunk = Math.min(PageSize - inner, data.length - pos);
            let page = storage.pages.get(index);
            if (page === undefined) {
              page = new Uint8Array(PageSize);
              storage.pages.set(index, page);
            }
            page.set(data.subarray(pos, pos + chunk), inner);
            at += BigInt(chunk);
            pos += chunk;
          }
        }

        function storageReadU32(storage: Storage, offset: bigint): number {
          return (
            storageByte(storage, offset) |
            (storageByte(storage, offset + 1n) << 8) |
            (storageByte(storage, offset + 2n) << 16) |
            (storageByte(storage, offset + 3n) << 24)
          ) >>> 0;
        }

        function storageWriteU32(storage: Storage, offset: bigint, value: number): void {
          storageSetByte(storage, offset, value);
          storageSetByte(storage, offset + 1n, value >>> 8);
          storageSetByte(storage, offset + 2n, value >>> 16);
          storageSetByte(storage, offset + 3n, value >>> 24);
        }

        function storageReadU64(storage: Storage, offset: bigint): bigint {
          let value = 0n;
          for (let index = 0; index < 8; index += 1) {
            value |= BigInt(storageByte(storage, offset + BigInt(index))) << BigInt(index * 8);
          }
          return value;
        }

        function readRangeBytes(storage: Storage, offset: bigint, length: bigint): Result<Uint8Array> {
          if (length > BigInt(Number.MAX_SAFE_INTEGER)) return fail(Status.Overflow, "range too large for host buffer");
          try {
            return ok(storageRead(storage, offset, Number(length)));
          } catch {
            return fail(Status.Resource, "host buffer allocation failed");
          }
        }

        const floatScratch = new DataView(new ArrayBuffer(4));

        function readF32(storage: Storage, offset: bigint): number {
          floatScratch.setUint32(0, storageReadU32(storage, offset), true);
          return floatScratch.getFloat32(0, true);
        }

        function writeF32(storage: Storage, offset: bigint, value: number): void {
          floatScratch.setFloat32(0, value, true);
          storageWriteU32(storage, offset, floatScratch.getUint32(0, true));
        }

        /* ------------------------------------------------------------------ */
        /* 4. 批编解码与像素规则                                               */
        /* ------------------------------------------------------------------ */

        export interface DrawCommand {
          readonly op: number;
          readonly args: readonly bigint[];
        }

        export interface DecodedCommand {
          readonly op: number;
          readonly args: readonly bigint[];
        }

        export function drawCommand(op: number, ...args: bigint[]): DrawCommand {
          return { op, args };
        }

        const DrawParamCounts: readonly number[] = [0, 2, 6, 8, 8, 3, 5, 6, 5, 4, 5];

        export function drawParamCount(op: number): number | null {
          if (!Number.isInteger(op) || op < 1 || op > 10) return null;
          return DrawParamCounts[op] ?? null;
        }

        export function encodeBatch(commands: readonly DrawCommand[]): Uint8Array {
          let words = 0;
          for (const command of commands) words += 2 + command.args.length;
          const bytes = new Uint8Array(words * 8);
          const view = new DataView(bytes.buffer);
          let offset = 0;
          const writeWord = (value: bigint): void => {
            view.setBigUint64(offset, value, true);
            offset += 8;
          };
          for (const command of commands) {
            writeWord(BigInt(command.op));
            writeWord(BigInt(command.args.length));
            for (const arg of command.args) writeWord(arg);
          }
          return bytes;
        }

        export function decodeBatch(bytes: Uint8Array): Result<{ commands: DecodedCommand[] }> {
          if (bytes.length === 0) return fail(Status.Invalid, "batch must not be empty");
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const commands: DecodedCommand[] = [];
          let offset = 0;
          while (offset < bytes.length) {
            if (bytes.length - offset < 16) return fail(Status.Invalid, "truncated command header");
            const op = view.getBigUint64(offset, true);
            offset += 8;
            const count = view.getBigUint64(offset, true);
            offset += 8;
            if (op < 1n || op > 10n) return fail(Status.Unsupported, "unknown draw operation");
            const opNumber = Number(op);
            const expected = drawParamCount(opNumber);
            if (expected === null) return fail(Status.Unsupported, "unknown draw operation");
            if (count !== BigInt(expected)) return fail(Status.Invalid, "parameter count mismatch");
            if (bytes.length - offset < expected * 8) return fail(Status.Invalid, "truncated command parameters");
            const args: bigint[] = [];
            for (let index = 0; index < expected; index += 1) {
              args.push(view.getBigUint64(offset, true));
              offset += 8;
            }
            commands.push({ op: opNumber, args });
          }
          return ok({ commands });
        }

        export interface Rgba {
          readonly r: number;
          readonly g: number;
          readonly b: number;
          readonly a: number;
        }

        export function packRgba(r: number, g: number, b: number, a: number): number {
          return ((r & 0xff) | ((g & 0xff) << 8) | ((b & 0xff) << 16) | ((a & 0xff) << 24)) >>> 0;
        }

        function parseRgbaWord(word: bigint): Rgba | null {
          if (word < 0n || word > 0xffffffffn) return null;
          const packed = Number(word);
          const r = packed & 0xff;
          const g = (packed >>> 8) & 0xff;
          const b = (packed >>> 16) & 0xff;
          const a = (packed >>> 24) & 0xff;
          if (r > a || g > a || b > a) return null;
          return { r, g, b, a };
        }

        function clampByte(value: number): number {
          if (value < 0) return 0;
          if (255 < value) return 255;
          return value;
        }

        function roundHalfEven(value: number): number {
          const lower = Math.floor(value);
          const fraction = value - lower;
          if (fraction > 0.5) return lower + 1;
          if (fraction < 0.5) return lower;
          return lower % 2 === 0 ? lower : lower + 1;
        }

        function blendExactChannel(s: number, d: number, sa: number): number {
          const numerator = s * 255 + d * (255 - sa);
          const lower = Math.floor(numerator / 255);
          const remainder = numerator - lower * 255;
          const twice = remainder * 2;
          let result = lower;
          if (twice > 255) result = lower + 1;
          else if (twice === 255) result = lower % 2 === 0 ? lower : lower + 1;
          return clampByte(result);
        }

        function blendFloatChannel(s: number, d: number, sa: number): number {
          return clampByte(roundHalfEven(s + d * (1 - sa / 255)));
        }

        function pixelByteOffset(record: ResourceRecord, x: number, y: number): bigint {
          return BigInt(y) * BigInt(record.rowBytes) + BigInt(x * record.bpp);
        }

        function readPixel(record: ResourceRecord, x: number, y: number): Rgba {
          const offset = pixelByteOffset(record, x, y);
          const storage = record.storage;
          return {
            r: storageByte(storage, offset),
            g: storageByte(storage, offset + 1n),
            b: storageByte(storage, offset + 2n),
            a: storageByte(storage, offset + 3n),
          };
        }

        function writePixel(record: ResourceRecord, x: number, y: number, r: number, g: number, b: number, a: number): void {
          const offset = pixelByteOffset(record, x, y);
          const storage = record.storage;
          storageSetByte(storage, offset, r);
          storageSetByte(storage, offset + 1n, g);
          storageSetByte(storage, offset + 2n, b);
          storageSetByte(storage, offset + 3n, a);
        }

        function fillSurfaceRect(record: ResourceRecord, x: number, y: number, w: number, h: number, rgba: Rgba): void {
          for (let row = 0; row < h; row += 1) {
            for (let col = 0; col < w; col += 1) {
              writePixel(record, x + col, y + row, rgba.r, rgba.g, rgba.b, rgba.a);
            }
          }
        }

        function blendRects(
          dst: ResourceRecord,
          src: ResourceRecord,
          dx: number,
          dy: number,
          sx: number,
          sy: number,
          w: number,
          h: number,
        ): void {
          for (let row = 0; row < h; row += 1) {
            for (let col = 0; col < w; col += 1) {
              const s = readPixel(src, sx + col, sy + row);
              if ((s.r | s.g | s.b | s.a) === 0) continue;
              const d = readPixel(dst, dx + col, dy + row);
              const r = blendExactChannel(s.r, d.r, s.a);
              const g = blendExactChannel(s.g, d.g, s.a);
              const b = blendExactChannel(s.b, d.b, s.a);
              const a = blendExactChannel(s.a, d.a, s.a);
              writePixel(dst, dx + col, dy + row, r, g, b, a);
            }
          }
        }

        function copyPixel(dst: ResourceRecord, dx: number, dy: number, src: ResourceRecord, sx: number, sy: number): void {
          const srcOffset = pixelByteOffset(src, sx, sy);
          const dstOffset = pixelByteOffset(dst, dx, dy);
          for (let index = 0; index < dst.bpp; index += 1) {
            storageSetByte(dst.storage, dstOffset + BigInt(index), storageByte(src.storage, srcOffset + BigInt(index)));
          }
        }

        function blitRects(
          dst: ResourceRecord,
          src: ResourceRecord,
          dx: number,
          dy: number,
          sx: number,
          sy: number,
          w: number,
          h: number,
        ): void {
          const same = dst === src;
          const deltaX = dx - sx;
          const deltaY = dy - sy;
          if (same && deltaX === 0 && deltaY === 0) return;
          const reverseY = same && deltaY > 0;
          const reverseX = same && deltaY === 0 && deltaX > 0;
          const rowStart = reverseY ? h - 1 : 0;
          const rowEnd = reverseY ? -1 : h;
          const rowStep = reverseY ? -1 : 1;
          const colStart = reverseX ? w - 1 : 0;
          const colEnd = reverseX ? -1 : w;
          const colStep = reverseX ? -1 : 1;
          for (let row = rowStart; row !== rowEnd; row += rowStep) {
            for (let col = colStart; col !== colEnd; col += colStep) {
              copyPixel(dst, dx + col, dy + row, src, sx + col, sy + row);
            }
          }
        }

        interface GlyphEntry {
          readonly x: number;
          readonly y: number;
          readonly sx: number;
          readonly sy: number;
          readonly w: number;
          readonly h: number;
        }

        function drawGlyphs(dst: ResourceRecord, atlas: ResourceRecord, entries: readonly GlyphEntry[], rgba: Rgba): void {
          for (const entry of entries) {
            for (let row = 0; row < entry.h; row += 1) {
              for (let col = 0; col < entry.w; col += 1) {
                const coverage = storageByte(atlas.storage, pixelByteOffset(atlas, entry.sx + col, entry.sy + row));
                if (coverage === 0) continue;
                const factor = coverage / 255;
                const sa = rgba.a * factor;
                const d = readPixel(dst, entry.x + col, entry.y + row);
                const r = blendFloatChannel(rgba.r * factor, d.r, sa);
                const g = blendFloatChannel(rgba.g * factor, d.g, sa);
                const b = blendFloatChannel(rgba.b * factor, d.b, sa);
                const a = blendFloatChannel(sa, d.a, sa);
                writePixel(dst, entry.x + col, entry.y + row, r, g, b, a);
              }
            }
          }
        }

        interface Vertex {
          readonly x: number;
          readonly y: number;
          readonly z: number;
          readonly u: number;
          readonly v: number;
          readonly r: number;
          readonly g: number;
          readonly b: number;
          readonly a: number;
        }

        function parseVertex(bytes: Uint8Array): Vertex | null {
          const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const x = view.getFloat32(0, true);
          const y = view.getFloat32(4, true);
          const z = view.getFloat32(8, true);
          const u = view.getFloat32(12, true);
          const v = view.getFloat32(16, true);
          const r = bytes[20] ?? 0;
          const g = bytes[21] ?? 0;
          const b = bytes[22] ?? 0;
          const a = bytes[23] ?? 0;
          if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
          if (!Number.isFinite(u) || !Number.isFinite(v)) return null;
          if (z < 0 || 1 < z) return null;
          if (r > a || g > a || b > a) return null;
          return { x, y, z, u, v, r, g, b, a };
        }

        function readVertexAt(record: ResourceRecord, index: bigint): Result<Vertex> {
          const bytes = readRangeBytes(record.storage, index * 24n, 24n);
          if (!bytes.ok) return bytes;
          const vertex = parseVertex(bytes.value);
          if (vertex === null) return fail(Status.Invalid, "vertex record is invalid");
          return ok(vertex);
        }

        function validateDepthSurface(record: ResourceRecord): Failure | null {
          const count = record.width * record.height;
          for (let index = 0; index < count; index += 1) {
            const value = readF32(record.storage, BigInt(index * 4));
            if (!Number.isFinite(value) || value < 0 || 1 < value) {
              return fail(Status.Invalid, "depth surface contains non-finite or out-of-range value");
            }
          }
          return null;
        }

        function edgeAt(ax: number, ay: number, bx: number, by: number, px: number, py: number): number {
          return (bx - ax) * (py - ay) - (by - ay) * (px - ax);
        }

        function isTopLeft(ax: number, ay: number, bx: number, by: number): boolean {
          return by < ay || (by === ay && bx > ax);
        }

        function rasterizeTriangle(
          dst: ResourceRecord,
          texture: ResourceRecord | null,
          depth: ResourceRecord | null,
          input0: Vertex,
          input1: Vertex,
          input2: Vertex,
        ): void {
          const a = input0;
          let b = input1;
          let c = input2;
          let area = edgeAt(a.x, a.y, b.x, b.y, c.x, c.y);
          if (area === 0) return;
          if (area < 0) {
            const swap = b;
            b = c;
            c = swap;
            area = -area;
          }
          const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x)));
          const maxX = Math.min(dst.width - 1, Math.ceil(Math.max(a.x, b.x, c.x)));
          const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y)));
          const maxY = Math.min(dst.height - 1, Math.ceil(Math.max(a.y, b.y, c.y)));
          const topBC = isTopLeft(b.x, b.y, c.x, c.y);
          const topCA = isTopLeft(c.x, c.y, a.x, a.y);
          const topAB = isTopLeft(a.x, a.y, b.x, b.y);
          for (let py = minY; py <= maxY; py += 1) {
            for (let px = minX; px <= maxX; px += 1) {
              const cx = px + 0.5;
              const cy = py + 0.5;
              const e0 = edgeAt(b.x, b.y, c.x, c.y, cx, cy);
              const e1 = edgeAt(c.x, c.y, a.x, a.y, cx, cy);
              const e2 = edgeAt(a.x, a.y, b.x, b.y, cx, cy);
              const in0 = e0 > 0 || (e0 === 0 && topBC);
              const in1 = e1 > 0 || (e1 === 0 && topCA);
              const in2 = e2 > 0 || (e2 === 0 && topAB);
              if (!in0 || !in1 || !in2) continue;
              const wa = e0 / area;
              const wb = e1 / area;
              const wc = e2 / area;
              const z = a.z * wa + b.z * wb + c.z * wc;
              if (depth !== null) {
                const depthOffset = pixelByteOffset(depth, px, py);
                const current = readF32(depth.storage, depthOffset);
                if (!(z < current)) continue;
                writeF32(depth.storage, depthOffset, z);
              }
              let sr = a.r * wa + b.r * wb + c.r * wc;
              let sg = a.g * wa + b.g * wb + c.g * wc;
              let sb = a.b * wa + b.b * wb + c.b * wc;
              let sa = a.a * wa + b.a * wb + c.a * wc;
              if (texture !== null) {
                const u = a.u * wa + b.u * wb + c.u * wc;
                const v = a.v * wa + b.v * wb + c.v * wc;
                let tx = Math.floor(u * texture.width);
                let ty = Math.floor(v * texture.height);
                if (tx < 0) tx = 0;
                else if (tx >= texture.width) tx = texture.width - 1;
                if (ty < 0) ty = 0;
                else if (ty >= texture.height) ty = texture.height - 1;
                const texel = readPixel(texture, tx, ty);
                sr = (sr * texel.r) / 255;
                sg = (sg * texel.g) / 255;
                sb = (sb * texel.b) / 255;
                sa = (sa * texel.a) / 255;
              }
              const d = readPixel(dst, px, py);
              writePixel(
                dst,
                px,
                py,
                blendFloatChannel(sr, d.r, sa),
                blendFloatChannel(sg, d.g, sa),
                blendFloatChannel(sb, d.b, sa),
                blendFloatChannel(sa, d.a, sa),
              );
            }
          }
        }

        function copyBytes(
          dst: ResourceRecord,
          dstOffset: bigint,
          src: ResourceRecord,
          srcOffset: bigint,
          length: bigint,
        ): void {
          if (dst === src && dstOffset === srcOffset) return;
          const forward = dst !== src || dstOffset < srcOffset;
          if (forward) {
            let position = 0n;
            let remaining = length;
            while (remaining > 0n) {
              const chunkBig = remaining > PageSizeBig ? PageSizeBig : remaining;
              const bytes = storageRead(src.storage, srcOffset + position, Number(chunkBig));
              storageWrite(dst.storage, dstOffset + position, bytes);
              position += chunkBig;
              remaining -= chunkBig;
            }
            return;
          }
          let remaining = length;
          while (remaining > 0n) {
            const chunkBig = remaining > PageSizeBig ? PageSizeBig : remaining;
            remaining -= chunkBig;
            const bytes = storageRead(src.storage, srcOffset + remaining, Number(chunkBig));
            storageWrite(dst.storage, dstOffset + remaining, bytes);
          }
        }

        /* ------------------------------------------------------------------ */
        /* 5. CPU 参考计算                                                     */
        /* ------------------------------------------------------------------ */

        export interface ComputeCounters {
          dispatchCalls: number;
          dispatchedElements: bigint;
          reduceCalls: number;
          reducedElements: bigint;
          dispatchNs: bigint;
          reduceNs: bigint;
        }

        export function createComputeCounters(): ComputeCounters {
          return {
            dispatchCalls: 0,
            dispatchedElements: 0n,
            reduceCalls: 0,
            reducedElements: 0n,
            dispatchNs: 0n,
            reduceNs: 0n,
          };
        }

        export function computeElement(op: number, left: number, right: number): number {
          switch (op) {
            case DispatchOp.Add:
              return (left + right) >>> 0;
            case DispatchOp.Sub:
              return (left - right) >>> 0;
            case DispatchOp.Mul:
              return Math.imul(left, right) >>> 0;
            case DispatchOp.Xor:
              return (left ^ right) >>> 0;
            default:
              return 0;
          }
        }

        function reduceIdentity(op: number): number {
          return op === ReduceOp.Min ? 0xffffffff : 0;
        }

        export function computeReduceStep(op: number, accumulator: number, value: number): number {
          switch (op) {
            case ReduceOp.Add:
              return (accumulator + value) >>> 0;
            case ReduceOp.Min:
              return value < accumulator ? value : accumulator;
            case ReduceOp.Max:
              return value > accumulator ? value : accumulator;
            case ReduceOp.Xor:
              return (accumulator ^ value) >>> 0;
            default:
              return accumulator;
          }
        }

        export interface ComputeDispatchOptions {
          readonly leftOffset?: number;
          readonly rightOffset?: number;
          readonly dstOffset?: number;
          readonly counters?: ComputeCounters;
          readonly nowNs?: () => bigint;
        }

        export interface ComputeDispatchResult {
          readonly elements: number;
          readonly elapsedNs: bigint;
        }

        export interface ComputeReduceOptions {
          readonly srcOffset?: number;
          readonly counters?: ComputeCounters;
          readonly nowNs?: () => bigint;
        }

        export interface ComputeReduceResult {
          readonly value: number;
          readonly elements: number;
          readonly elapsedNs: bigint;
        }

        export function referenceDispatch(
          left: Uint32Array,
          right: Uint32Array,
          dst: Uint32Array,
          n: number,
          op: number,
          options?: ComputeDispatchOptions,
        ): Result<ComputeDispatchResult> {
          if (!Number.isInteger(n) || n < 1) return fail(Status.Invalid, "element count must be >= 1");
          if (!Number.isSafeInteger(n)) return fail(Status.Overflow, "element count exceeds safe integer");
          if (op !== DispatchOp.Add && op !== DispatchOp.Sub && op !== DispatchOp.Mul && op !== DispatchOp.Xor) {
            return fail(Status.Invalid, "unknown dispatch op");
          }
          const leftOffset = options?.leftOffset ?? 0;
          const rightOffset = options?.rightOffset ?? 0;
          const dstOffset = options?.dstOffset ?? 0;
          if (
            !Number.isSafeInteger(leftOffset) || leftOffset < 0 ||
            !Number.isSafeInteger(rightOffset) || rightOffset < 0 ||
            !Number.isSafeInteger(dstOffset) || dstOffset < 0
          ) {
            return fail(Status.Invalid, "invalid dispatch offset");
          }
          if (leftOffset > left.length || n > left.length - leftOffset) {
            return fail(Status.Invalid, "left range outside array");
          }
          if (rightOffset > right.length || n > right.length - rightOffset) {
            return fail(Status.Invalid, "right range outside array");
          }
          if (dstOffset > dst.length || n > dst.length - dstOffset) {
            return fail(Status.Invalid, "destination range outside array");
          }
          const clock = options?.nowNs;
          const started = clock !== undefined ? clock() : 0n;
          for (let index = 0; index < n; index += 1) {
            const a = left[leftOffset + index] ?? 0;
            const b = right[rightOffset + index] ?? 0;
            dst[dstOffset + index] = computeElement(op, a, b);
          }
          const finished = clock !== undefined ? clock() : 0n;
          const elapsedNs = finished > started ? finished - started : 0n;
          const counters = options?.counters;
          if (counters !== undefined) {
            counters.dispatchCalls += 1;
            counters.dispatchedElements += BigInt(n);
            counters.dispatchNs += elapsedNs;
          }
          return ok({ elements: n, elapsedNs });
        }

        export function referenceReduce(
          src: Uint32Array,
          n: number,
          op: number,
          options?: ComputeReduceOptions,
        ): Result<ComputeReduceResult> {
          if (!Number.isInteger(n) || n < 1) return fail(Status.Invalid, "element count must be >= 1");
          if (!Number.isSafeInteger(n)) return fail(Status.Overflow, "element count exceeds safe integer");
          if (op !== ReduceOp.Add && op !== ReduceOp.Min && op !== ReduceOp.Max && op !== ReduceOp.Xor) {
            return fail(Status.Invalid, "unknown reduce op");
          }
          const srcOffset = options?.srcOffset ?? 0;
          if (!Number.isSafeInteger(srcOffset) || srcOffset < 0) return fail(Status.Invalid, "invalid source offset");
          if (srcOffset > src.length || n > src.length - srcOffset) {
            return fail(Status.Invalid, "source range outside array");
          }
          const clock = options?.nowNs;
          const started = clock !== undefined ? clock() : 0n;
          let accumulator = reduceIdentity(op);
          for (let index = 0; index < n; index += 1) {
            accumulator = computeReduceStep(op, accumulator, src[srcOffset + index] ?? 0);
          }
          const finished = clock !== undefined ? clock() : 0n;
          const elapsedNs = finished > started ? finished - started : 0n;
          const counters = options?.counters;
          if (counters !== undefined) {
            counters.reduceCalls += 1;
            counters.reducedElements += BigInt(n);
            counters.reduceNs += elapsedNs;
          }
          return ok({ value: accumulator >>> 0, elements: n, elapsedNs });
        }

        /* ------------------------------------------------------------------ */
        /* 6. 设备与端点                                                       */
        /* ------------------------------------------------------------------ */

        interface Rect {
          readonly x: number;
          readonly y: number;
          readonly w: number;
          readonly h: number;
        }

        interface ComposeEntry {
          readonly src: ResourceRecord;
          readonly dstRect: Rect;
          readonly srcRect: Rect;
        }

        interface PreparedBase {
          readonly references: readonly ResourceRecord[];
        }

        interface PreparedClear extends PreparedBase {
          readonly kind: "clear";
          readonly dst: ResourceRecord;
          readonly rgba: Rgba;
        }

        interface PreparedFill extends PreparedBase {
          readonly kind: "fill";
          readonly dst: ResourceRecord;
          readonly rect: Rect;
          readonly rgba: Rgba;
        }

        interface PreparedBlit extends PreparedBase {
          readonly kind: "blit";
          readonly dst: ResourceRecord;
          readonly src: ResourceRecord;
          readonly dstRect: Rect;
          readonly srcRect: Rect;
        }

        interface PreparedBlend extends PreparedBase {
          readonly kind: "blend";
          readonly dst: ResourceRecord;
          readonly src: ResourceRecord;
          readonly dstRect: Rect;
          readonly srcRect: Rect;
        }

        interface PreparedCompose extends PreparedBase {
          readonly kind: "compose";
          readonly dst: ResourceRecord;
          readonly entries: readonly ComposeEntry[];
        }

        interface PreparedGlyphs extends PreparedBase {
          readonly kind: "glyphs";
          readonly dst: ResourceRecord;
          readonly atlas: ResourceRecord;
          readonly entries: readonly GlyphEntry[];
          readonly rgba: Rgba;
        }

        interface PreparedTriangles extends PreparedBase {
          readonly kind: "triangles";
          readonly dst: ResourceRecord;
          readonly texture: ResourceRecord | null;
          readonly depth: ResourceRecord | null;
          readonly vertices: ReadonlyMap<number, Vertex>;
          readonly indices: readonly number[];
        }

        interface PreparedDispatch extends PreparedBase {
          readonly kind: "dispatch";
          readonly dst: ResourceRecord;
          readonly left: ResourceRecord;
          readonly right: ResourceRecord;
          readonly n: number;
          readonly op: number;
        }

        interface PreparedReduce extends PreparedBase {
          readonly kind: "reduce";
          readonly dst: ResourceRecord;
          readonly src: ResourceRecord;
          readonly n: number;
          readonly op: number;
        }

        interface PreparedCopy extends PreparedBase {
          readonly kind: "copy";
          readonly dst: ResourceRecord;
          readonly src: ResourceRecord;
          readonly offset: bigint;
          readonly start: bigint;
          readonly length: bigint;
        }

        type PreparedCommand =
          | PreparedClear
          | PreparedFill
          | PreparedBlit
          | PreparedBlend
          | PreparedCompose
          | PreparedGlyphs
          | PreparedTriangles
          | PreparedDispatch
          | PreparedReduce
          | PreparedCopy;

        interface FenceEntry {
          readonly fence: bigint;
          readonly generation: bigint;
          completed: boolean;
          finishedNs: bigint;
        }

        interface PendingBatch {
          readonly fence: bigint;
          readonly prepared: readonly PreparedCommand[];
        }

        interface MutableCounters {
          batches: bigint;
          drawCommands: bigint;
          dispatchCalls: bigint;
          dispatchedElements: bigint;
          reduceCalls: bigint;
          reducedElements: bigint;
          dispatchNs: bigint;
          reduceNs: bigint;
        }

        function rangeFailure(record: ResourceRecord, offset: bigint, length: bigint, label: string): Failure | null {
          if (offset < 0n || length < 0n) return fail(Status.Invalid, `${label} range must be non-negative`);
          if (offset > U64Max || length > U64Max) return fail(Status.Overflow, `${label} range exceeds u64`);
          const end = offset + length;
          if (end > U64Max) return fail(Status.Overflow, `${label} range overflow`);
          if (end > record.bytes) return fail(Status.Invalid, `${label} range outside resource`);
          return null;
        }

        export function createDevice(configInput: GpuConfig, options?: DeviceOptions): GpuDevice {
          const configResult = validateConfig(configInput);
          if (!configResult.ok) throw new Error(`[ZGP2] invalid config: ${configResult.message}`);
          const config = configResult.value;
          const autoComplete = options?.autoComplete ?? true;
          const startGeneration = options?.generation ?? 1n;
          if (startGeneration < 1n || startGeneration >= 0xffffffffn) {
            throw new Error("[ZGP2] generation must be in [1, 2^32-2]");
          }
          const nowSource = options?.nowNs;
          let logicalNow = 0n;
          let lastNow = 0n;
          const clock = (): bigint => {
            const raw = nowSource !== undefined ? nowSource() : (logicalNow += 1n);
            if (raw > lastNow) lastNow = raw;
            return lastNow;
          };

          let generation = startGeneration;
          let nextResourceId = 1n;
          let nextFence = 1n;
          const live = new Map<bigint, ResourceRecord>();
          const retired = new Map<bigint, ResourceRecord>();
          const fences = new Map<bigint, FenceEntry>();
          const pending: PendingBatch[] = [];
          let allocatedBytes = 0n;
          let residentBytes = 0n;
          let copiesBytes = 0n;
          let readbacksBytes = 0n;
          const FenceHistoryMax = 4096;
          const counterState: MutableCounters = {
            batches: 0n,
            drawCommands: 0n,
            dispatchCalls: 0n,
            dispatchedElements: 0n,
            reduceCalls: 0n,
            reducedElements: 0n,
            dispatchNs: 0n,
            reduceNs: 0n,
          };

          function resolve(handle: bigint, kind?: "buffer" | "surface"): Result<ResourceRecord> {
            if (handle <= 0n || handle > U64Max) return fail(Status.Invalid, "invalid resource handle");
            const handleGeneration = handle >> 32n;
            if (handleGeneration < generation) return fail(Status.Lost, "resource belongs to a lost generation");
            if (handleGeneration !== generation) return fail(Status.Invalid, "resource generation mismatch");
            const record = live.get(handle);
            if (record === undefined) return fail(Status.Invalid, "resource handle is not live");
            if (kind !== undefined && record.kind !== kind) return fail(Status.Invalid, `resource must be a ${kind}`);
            return ok(record);
          }

          function reclaim(record: ResourceRecord): void {
            allocatedBytes -= record.bytes;
            residentBytes -= record.bytes;
            record.storage.pages.clear();
            live.delete(record.handle);
            retired.delete(record.handle);
          }

          function addReferences(prepared: readonly PreparedCommand[]): void {
            for (const command of prepared) {
              for (const record of command.references) record.refs += 1;
            }
          }

          function releaseReferences(prepared: readonly PreparedCommand[]): void {
            for (const command of prepared) {
              for (const record of command.references) {
                record.refs -= 1;
                if (record.dropped && record.refs === 0) reclaim(record);
              }
            }
          }

          function validateRect(record: ResourceRecord, x: bigint, y: bigint, w: bigint, h: bigint, label: string): Result<Rect> {
            if (w < 1n || h < 1n) return fail(Status.Invalid, `${label} rectangle must be positive`);
            if (x < 0n || y < 0n) return fail(Status.Invalid, `${label} rectangle must be non-negative`);
            if (x > U64Max || y > U64Max || w > U64Max || h > U64Max) {
              return fail(Status.Overflow, `${label} rectangle exceeds u64`);
            }
            const xEnd = x + w;
            const yEnd = y + h;
            if (xEnd > U64Max || yEnd > U64Max) return fail(Status.Overflow, `${label} rectangle overflow`);
            if (xEnd > BigInt(record.width) || yEnd > BigInt(record.height)) {
              return fail(Status.Invalid, `${label} rectangle outside surface`);
            }
            return ok({ x: Number(x), y: Number(y), w: Number(w), h: Number(h) });
          }

          function requireFormat(record: ResourceRecord, format: number, label: string): Failure | null {
            if (record.format !== format) return fail(Status.Invalid, `${label} has wrong format`);
            return null;
          }

          function allocateRecord(
            kind: "buffer" | "surface",
            format: number,
            bytes: bigint,
            layout: SurfaceLayout | null,
            width: number,
            height: number,
            rowBytes: number,
            bpp: number,
          ): Result<CreatedResource> {
            if (allocatedBytes + bytes > config.residentBytes) {
              return fail(Status.Resource, "residentBytes budget exceeded");
            }
            if (nextResourceId > 0xffffffffn) return fail(Status.Overflow, "resource id exhausted");
            const id = nextResourceId;
            nextResourceId += 1n;
            const handle = (generation << 32n) | id;
            const record: ResourceRecord = {
              handle,
              id,
              generation,
              kind,
              storage: createStorage(bytes),
              bytes,
              layout,
              format,
              width,
              height,
              rowBytes,
              bpp,
              refs: 1,
              dropped: false,
            };
            live.set(handle, record);
            allocatedBytes += bytes;
            residentBytes += bytes;
            return ok({ handle, kind, bytes, layout });
          }

          function prepareCommand(command: DecodedCommand): Result<PreparedCommand> {
            const args = command.args;
            switch (command.op) {
              case DrawOp.Clear: {
                const dstResult = resolve(args[0] ?? 0n, "surface");
                if (!dstResult.ok) return dstResult;
                const dst = dstResult.value;
                const formatFailure = requireFormat(dst, Format.Rgba8, "clear destination");
                if (formatFailure !== null) return formatFailure;
                const rgba = parseRgbaWord(args[1] ?? 0n);
                if (rgba === null) return fail(Status.Invalid, "clear rgba is invalid");
                return ok({ kind: "clear", dst, rgba, references: [dst] });
              }
              case DrawOp.Fill: {
                const dstResult = resolve(args[0] ?? 0n, "surface");
                if (!dstResult.ok) return dstResult;
                const dst = dstResult.value;
                const formatFailure = requireFormat(dst, Format.Rgba8, "fill destination");
                if (formatFailure !== null) return formatFailure;
                const rect = validateRect(dst, args[1] ?? 0n, args[2] ?? 0n, args[3] ?? 0n, args[4] ?? 0n, "fill");
                if (!rect.ok) return rect;
                const rgba = parseRgbaWord(args[5] ?? 0n);
                if (rgba === null) return fail(Status.Invalid, "fill rgba is invalid");
                return ok({ kind: "fill", dst, rect: rect.value, rgba, references: [dst] });
              }
              case DrawOp.Blit: {
                const dstResult = resolve(args[0] ?? 0n, "surface");
                if (!dstResult.ok) return dstResult;
                const srcResult = resolve(args[3] ?? 0n, "surface");
                if (!srcResult.ok) return srcResult;
                const dst = dstResult.value;
                const src = srcResult.value;
                if (dst.format !== src.format) return fail(Status.Invalid, "blit formats differ");
                const dstRect = validateRect(dst, args[1] ?? 0n, args[2] ?? 0n, args[6] ?? 0n, args[7] ?? 0n, "blit destination");
                if (!dstRect.ok) return dstRect;
                const srcRect = validateRect(src, args[4] ?? 0n, args[5] ?? 0n, args[6] ?? 0n, args[7] ?? 0n, "blit source");
                if (!srcRect.ok) return srcRect;
                return ok({ kind: "blit", dst, src, dstRect: dstRect.value, srcRect: srcRect.value, references: [dst, src] });
              }
              case DrawOp.Blend: {
                const dstResult = resolve(args[0] ?? 0n, "surface");
                if (!dstResult.ok) return dstResult;
                const srcResult = resolve(args[3] ?? 0n, "surface");
                if (!srcResult.ok) return srcResult;
                const dst = dstResult.value;
                const src = srcResult.value;
                if (dst === src) return fail(Status.Invalid, "blend source and destination must differ");
                const dstFormat = requireFormat(dst, Format.Rgba8, "blend destination");
                if (dstFormat !== null) return dstFormat;
                const srcFormat = requireFormat(src, Format.Rgba8, "blend source");
                if (srcFormat !== null) return srcFormat;
                const dstRect = validateRect(dst, args[1] ?? 0n, args[2] ?? 0n, args[6] ?? 0n, args[7] ?? 0n, "blend destination");
                if (!dstRect.ok) return dstRect;
                const srcRect = validateRect(src, args[4] ?? 0n, args[5] ?? 0n, args[6] ?? 0n, args[7] ?? 0n, "blend source");
                if (!srcRect.ok) return srcRect;
                return ok({ kind: "blend", dst, src, dstRect: dstRect.value, srcRect: srcRect.value, references: [dst, src] });
              }
              case DrawOp.Compose: {
                const dstResult = resolve(args[0] ?? 0n, "surface");
                if (!dstResult.ok) return dstResult;
                const listResult = resolve(args[1] ?? 0n, "buffer");
                if (!listResult.ok) return listResult;
                const dst = dstResult.value;
                const list = listResult.value;
                const dstFormat = requireFormat(dst, Format.Rgba8, "compose destination");
                if (dstFormat !== null) return dstFormat;
                const count = args[2] ?? 0n;
                if (count < 1n) return fail(Status.Invalid, "compose count must be positive");
                if (count > config.layers) return fail(Status.Overflow, "compose count exceeds layers");
                if (count > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 56))) {
                  return fail(Status.Overflow, "compose list too large");
                }
                const needed = count * 56n;
                if (needed > U64Max) return fail(Status.Overflow, "compose list bytes overflow");
                if (list.bytes < needed) return fail(Status.Invalid, "compose list outside buffer");
                const entries: ComposeEntry[] = [];
                const references: ResourceRecord[] = [dst, list];
                const countNumber = Number(count);
                for (let index = 0; index < countNumber; index += 1) {
                  const base = BigInt(index * 56);
                  const srcResult = resolve(storageReadU64(list.storage, base), "surface");
                  if (!srcResult.ok) return srcResult;
                  const src = srcResult.value;
                  if (src === dst) return fail(Status.Invalid, "compose source and destination must differ");
                  const srcFormat = requireFormat(src, Format.Rgba8, "compose source");
                  if (srcFormat !== null) return srcFormat;
                  const dstRect = validateRect(
                    dst,
                    storageReadU64(list.storage, base + 8n),
                    storageReadU64(list.storage, base + 16n),
                    storageReadU64(list.storage, base + 40n),
                    storageReadU64(list.storage, base + 48n),
                    "compose destination",
                  );
                  if (!dstRect.ok) return dstRect;
                  const srcRect = validateRect(
                    src,
                    storageReadU64(list.storage, base + 24n),
                    storageReadU64(list.storage, base + 32n),
                    storageReadU64(list.storage, base + 40n),
                    storageReadU64(list.storage, base + 48n),
                    "compose source",
                  );
                  if (!srcRect.ok) return srcRect;
                  entries.push({ src, dstRect: dstRect.value, srcRect: srcRect.value });
                  references.push(src);
                }
                return ok({ kind: "compose", dst, entries, references });
              }
              case DrawOp.Glyphs: {
                const dstResult = resolve(args[0] ?? 0n, "surface");
                if (!dstResult.ok) return dstResult;
                const atlasResult = resolve(args[1] ?? 0n, "surface");
                if (!atlasResult.ok) return atlasResult;
                const listResult = resolve(args[2] ?? 0n, "buffer");
                if (!listResult.ok) return listResult;
                const dst = dstResult.value;
                const atlas = atlasResult.value;
                const list = listResult.value;
                const dstFormat = requireFormat(dst, Format.Rgba8, "glyphs destination");
                if (dstFormat !== null) return dstFormat;
                const atlasFormat = requireFormat(atlas, Format.A8, "glyphs atlas");
                if (atlasFormat !== null) return atlasFormat;
                if (dst === atlas) return fail(Status.Invalid, "glyphs source and destination must differ");
                const rgba = parseRgbaWord(args[4] ?? 0n);
                if (rgba === null) return fail(Status.Invalid, "glyphs rgba is invalid");
                const count = args[3] ?? 0n;
                if (count < 1n) return fail(Status.Invalid, "glyphs count must be positive");
                if (count > config.glyphs) return fail(Status.Overflow, "glyphs count exceeds glyphs");
                if (count > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 48))) {
                  return fail(Status.Overflow, "glyphs list too large");
                }
                const needed = count * 48n;
                if (needed > U64Max) return fail(Status.Overflow, "glyphs list bytes overflow");
                if (list.bytes < needed) return fail(Status.Invalid, "glyphs list outside buffer");
                const entries: GlyphEntry[] = [];
                const countNumber = Number(count);
                for (let index = 0; index < countNumber; index += 1) {
                  const base = BigInt(index * 48);
                  const x = storageReadU64(list.storage, base);
                  const y = storageReadU64(list.storage, base + 8n);
                  const sx = storageReadU64(list.storage, base + 16n);
                  const sy = storageReadU64(list.storage, base + 24n);
                  const w = storageReadU64(list.storage, base + 32n);
                  const h = storageReadU64(list.storage, base + 40n);
                  const dstRect = validateRect(dst, x, y, w, h, "glyphs destination");
                  if (!dstRect.ok) return dstRect;
                  const srcRect = validateRect(atlas, sx, sy, w, h, "glyphs atlas");
                  if (!srcRect.ok) return srcRect;
                  entries.push({
                    x: dstRect.value.x,
                    y: dstRect.value.y,
                    sx: srcRect.value.x,
                    sy: srcRect.value.y,
                    w: dstRect.value.w,
                    h: dstRect.value.h,
                  });
                }
                return ok({ kind: "glyphs", dst, atlas, entries, rgba, references: [dst, atlas, list] });
              }
              case DrawOp.Triangles: {
                const dstResult = resolve(args[0] ?? 0n, "surface");
                if (!dstResult.ok) return dstResult;
                const verticesResult = resolve(args[1] ?? 0n, "buffer");
                if (!verticesResult.ok) return verticesResult;
                const indicesResult = resolve(args[2] ?? 0n, "buffer");
                if (!indicesResult.ok) return indicesResult;
                const dst = dstResult.value;
                const verticesRecord = verticesResult.value;
                const indicesRecord = indicesResult.value;
                const dstFormat = requireFormat(dst, Format.Rgba8, "triangles destination");
                if (dstFormat !== null) return dstFormat;
                const count = args[3] ?? 0n;
                if (count < 1n || count % 3n !== 0n) {
                  return fail(Status.Invalid, "triangles count must be positive multiple of 3");
                }
                if (count > BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 4))) {
                  return fail(Status.Overflow, "triangles index count too large");
                }
                const indexBytes = count * 4n;
                if (indexBytes > U64Max) return fail(Status.Overflow, "triangles index bytes overflow");
                if (indicesRecord.bytes < indexBytes) return fail(Status.Invalid, "triangles indices outside buffer");
                if (verticesRecord.bytes % 24n !== 0n || verticesRecord.bytes === 0n) {
                  return fail(Status.Invalid, "triangles vertices buffer must hold 24-byte records");
                }
                const vertexCount = verticesRecord.bytes / 24n;
                const textureArg = args[4] ?? 0n;
                let texture: ResourceRecord | null = null;
                if (textureArg !== 0n) {
                  const textureResult = resolve(textureArg, "surface");
                  if (!textureResult.ok) return textureResult;
                  texture = textureResult.value;
                  if (texture === dst) return fail(Status.Invalid, "triangles texture and destination must differ");
                  const textureFormat = requireFormat(texture, Format.Rgba8, "triangles texture");
                  if (textureFormat !== null) return textureFormat;
                }
                const depthArg = args[5] ?? 0n;
                let depth: ResourceRecord | null = null;
                if (depthArg !== 0n) {
                  const depthResult = resolve(depthArg, "surface");
                  if (!depthResult.ok) return depthResult;
                  depth = depthResult.value;
                  if (depth === dst) return fail(Status.Invalid, "triangles depth and destination must differ");
                  const depthFormat = requireFormat(depth, Format.DepthF32, "triangles depth");
                  if (depthFormat !== null) return depthFormat;
                  if (depth.width !== dst.width || depth.height !== dst.height) {
                    return fail(Status.Invalid, "triangles depth surface size differs from destination");
                  }
                  const depthFailure = validateDepthSurface(depth);
                  if (depthFailure !== null) return depthFailure;
                }
                const indexBytesResult = readRangeBytes(indicesRecord.storage, 0n, indexBytes);
                if (!indexBytesResult.ok) return indexBytesResult;
                const indexView = new DataView(
                  indexBytesResult.value.buffer,
                  indexBytesResult.value.byteOffset,
                  indexBytesResult.value.byteLength,
                );
                const countNumber = Number(count);
                const indices: number[] = [];
                const vertexMap = new Map<number, Vertex>();
                for (let index = 0; index < countNumber; index += 1) {
                  const raw = indexView.getUint32(index * 4, true);
                  if (BigInt(raw) >= vertexCount) return fail(Status.Invalid, "triangles index outside vertices");
                  indices.push(raw);
                  if (!vertexMap.has(raw)) {
                    const vertex = readVertexAt(verticesRecord, BigInt(raw));
                    if (!vertex.ok) return vertex;
                    vertexMap.set(raw, vertex.value);
                  }
                }
                const references: ResourceRecord[] = [dst, verticesRecord, indicesRecord];
                if (texture !== null) references.push(texture);
                if (depth !== null) references.push(depth);
                return ok({ kind: "triangles", dst, texture, depth, vertices: vertexMap, indices, references });
              }
              case DrawOp.Dispatch: {
                if (config.compute !== 1) return fail(Status.Unsupported, "compute is disabled");
                const opArg = args[4] ?? 0n;
                if (opArg > 3n) return fail(Status.Invalid, "unknown dispatch op");
                const n = args[3] ?? 0n;
                if (n < 1n) return fail(Status.Invalid, "dispatch count must be positive");
                if (n > config.workItems) return fail(Status.Overflow, "dispatch count exceeds workItems");
                if (n > BigInt(Number.MAX_SAFE_INTEGER) || n > U64Max / 4n) {
                  return fail(Status.Overflow, "dispatch byte range overflow");
                }
                const byteLength = n * 4n;
                const dstResult = resolve(args[0] ?? 0n, "buffer");
                if (!dstResult.ok) return dstResult;
                const leftResult = resolve(args[1] ?? 0n, "buffer");
                if (!leftResult.ok) return leftResult;
                const rightResult = resolve(args[2] ?? 0n, "buffer");
                if (!rightResult.ok) return rightResult;
                const dst = dstResult.value;
                const left = leftResult.value;
                const right = rightResult.value;
                if (dst === left || dst === right) {
                  return fail(Status.Invalid, "dispatch destination must not overlap sources");
                }
                if (left.bytes < byteLength || right.bytes < byteLength || dst.bytes < byteLength) {
                  return fail(Status.Invalid, "dispatch range outside buffer");
                }
                return ok({
                  kind: "dispatch",
                  dst,
                  left,
                  right,
                  n: Number(n),
                  op: Number(opArg),
                  references: [dst, left, right],
                });
              }
              case DrawOp.Reduce: {
                if (config.compute !== 1) return fail(Status.Unsupported, "compute is disabled");
                const opArg = args[3] ?? 0n;
                if (opArg > 3n) return fail(Status.Invalid, "unknown reduce op");
                const n = args[2] ?? 0n;
                if (n < 1n) return fail(Status.Invalid, "reduce count must be positive");
                if (n > config.workItems) return fail(Status.Overflow, "reduce count exceeds workItems");
                if (n > BigInt(Number.MAX_SAFE_INTEGER) || n > U64Max / 4n) {
                  return fail(Status.Overflow, "reduce byte range overflow");
                }
                const byteLength = n * 4n;
                const dstResult = resolve(args[0] ?? 0n, "buffer");
                if (!dstResult.ok) return dstResult;
                const srcResult = resolve(args[1] ?? 0n, "buffer");
                if (!srcResult.ok) return srcResult;
                const dst = dstResult.value;
                const src = srcResult.value;
                if (dst === src) return fail(Status.Invalid, "reduce destination must not overlap source");
                if (src.bytes < byteLength || dst.bytes < 4n) {
                  return fail(Status.Invalid, "reduce range outside buffer");
                }
                return ok({
                  kind: "reduce",
                  dst,
                  src,
                  n: Number(n),
                  op: Number(opArg),
                  references: [dst, src],
                });
              }
              case DrawOp.Copy: {
                const dstResult = resolve(args[0] ?? 0n, "buffer");
                if (!dstResult.ok) return dstResult;
                const srcResult = resolve(args[2] ?? 0n, "buffer");
                if (!srcResult.ok) return srcResult;
                const dst = dstResult.value;
                const src = srcResult.value;
                const offset = args[1] ?? 0n;
                const start = args[3] ?? 0n;
                const length = args[4] ?? 0n;
                if (length < 1n) return fail(Status.Invalid, "copy length must be positive");
                const dstFailure = rangeFailure(dst, offset, length, "copy destination");
                if (dstFailure !== null) return dstFailure;
                const srcFailure = rangeFailure(src, start, length, "copy source");
                if (srcFailure !== null) return srcFailure;
                return ok({ kind: "copy", dst, src, offset, start, length, references: [dst, src] });
              }
              default:
                return fail(Status.Unsupported, "unknown draw operation");
            }
          }

          function prepareBatch(commandsBytes: Uint8Array): Result<PreparedCommand[]> {
            const decoded = decodeBatch(commandsBytes);
            if (!decoded.ok) return decoded;
            if (BigInt(decoded.value.commands.length) > config.draws) {
              return fail(Status.Overflow, "batch command count exceeds draws");
            }
            const prepared: PreparedCommand[] = [];
            for (const command of decoded.value.commands) {
              const result = prepareCommand(command);
              if (!result.ok) return result;
              prepared.push(result.value);
            }
            return ok(prepared);
          }

          function executeDispatch(command: PreparedDispatch): void {
            const started = clock();
            const chunkElements = 4096;
            let position = 0;
            while (position < command.n) {
              const count = Math.min(chunkElements, command.n - position);
              const byteOffset = BigInt(position) * 4n;
              const leftBytes = storageRead(command.left.storage, byteOffset, count * 4);
              const rightBytes = storageRead(command.right.storage, byteOffset, count * 4);
              const leftView = new DataView(leftBytes.buffer, leftBytes.byteOffset, leftBytes.byteLength);
              const rightView = new DataView(rightBytes.buffer, rightBytes.byteOffset, rightBytes.byteLength);
              const out = new Uint8Array(count * 4);
              const outView = new DataView(out.buffer);
              for (let index = 0; index < count; index += 1) {
                const left = leftView.getUint32(index * 4, true);
                const right = rightView.getUint32(index * 4, true);
                outView.setUint32(index * 4, computeElement(command.op, left, right), true);
              }
              storageWrite(command.dst.storage, byteOffset, out);
              position += count;
            }
            const finished = clock();
            counterState.dispatchCalls += 1n;
            counterState.dispatchedElements += BigInt(command.n);
            counterState.dispatchNs += finished - started;
          }

          function executeReduce(command: PreparedReduce): void {
            const started = clock();
            const chunkElements = 4096;
            let accumulator = reduceIdentity(command.op);
            let position = 0;
            while (position < command.n) {
              const count = Math.min(chunkElements, command.n - position);
              const bytes = storageRead(command.src.storage, BigInt(position) * 4n, count * 4);
              const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
              for (let index = 0; index < count; index += 1) {
                accumulator = computeReduceStep(command.op, accumulator, view.getUint32(index * 4, true));
              }
              position += count;
            }
            storageWriteU32(command.dst.storage, 0n, accumulator);
            const finished = clock();
            counterState.reduceCalls += 1n;
            counterState.reducedElements += BigInt(command.n);
            counterState.reduceNs += finished - started;
          }

          function executeCommand(command: PreparedCommand): void {
            switch (command.kind) {
              case "clear":
                fillSurfaceRect(command.dst, 0, 0, command.dst.width, command.dst.height, command.rgba);
                break;
              case "fill":
                fillSurfaceRect(
                  command.dst,
                  command.rect.x,
                  command.rect.y,
                  command.rect.w,
                  command.rect.h,
                  command.rgba,
                );
                break;
              case "blit":
                blitRects(
                  command.dst,
                  command.src,
                  command.dstRect.x,
                  command.dstRect.y,
                  command.srcRect.x,
                  command.srcRect.y,
                  command.dstRect.w,
                  command.dstRect.h,
                );
                copiesBytes += BigInt(command.dstRect.w) * BigInt(command.dstRect.h) * BigInt(command.dst.bpp);
                break;
              case "blend":
                blendRects(
                  command.dst,
                  command.src,
                  command.dstRect.x,
                  command.dstRect.y,
                  command.srcRect.x,
                  command.srcRect.y,
                  command.dstRect.w,
                  command.dstRect.h,
                );
                break;
              case "compose":
                for (const entry of command.entries) {
                  blendRects(
                    command.dst,
                    entry.src,
                    entry.dstRect.x,
                    entry.dstRect.y,
                    entry.srcRect.x,
                    entry.srcRect.y,
                    entry.dstRect.w,
                    entry.dstRect.h,
                  );
                }
                break;
              case "glyphs":
                drawGlyphs(command.dst, command.atlas, command.entries, command.rgba);
                break;
              case "triangles": {
                for (let index = 0; index < command.indices.length; index += 3) {
                  const i0 = command.indices[index];
                  const i1 = command.indices[index + 1];
                  const i2 = command.indices[index + 2];
                  if (i0 === undefined || i1 === undefined || i2 === undefined) continue;
                  const v0 = command.vertices.get(i0);
                  const v1 = command.vertices.get(i1);
                  const v2 = command.vertices.get(i2);
                  if (v0 === undefined || v1 === undefined || v2 === undefined) continue;
                  rasterizeTriangle(command.dst, command.texture, command.depth, v0, v1, v2);
                }
                break;
              }
              case "dispatch":
                executeDispatch(command);
                break;
              case "reduce":
                executeReduce(command);
                break;
              case "copy":
                copyBytes(command.dst, command.offset, command.src, command.start, command.length);
                copiesBytes += command.length;
                break;
            }
          }

          function executePrepared(prepared: readonly PreparedCommand[]): void {
            for (const command of prepared) executeCommand(command);
          }

          return {
            protocolId: ProtocolId,
            mode: "gpu-reference",
            get generation(): bigint {
              return generation;
            },
            config,
            buffer(length: bigint): Result<CreatedResource> {
              if (length < 1n) return fail(Status.Invalid, "buffer length must be positive");
              if (length > U64Max) return fail(Status.Overflow, "buffer length exceeds u64");
              if (length > config.bufferBytes) return fail(Status.Resource, "buffer length exceeds bufferBytes");
              return allocateRecord("buffer", 0, length, null, 0, 0, 0, 0);
            },
            surface(width: bigint, height: bigint, format: number): Result<CreatedResource> {
              const layoutResult = computeSurfaceLayout(width, height, format);
              if (!layoutResult.ok) return layoutResult;
              const layout = layoutResult.value;
              if (layout.width > config.edge || layout.height > config.edge || layout.width * layout.height > config.pixels) {
                return fail(Status.Overflow, "surface dimensions exceed configured bounds");
              }
              if (
                layout.width > BigInt(Number.MAX_SAFE_INTEGER) ||
                layout.height > BigInt(Number.MAX_SAFE_INTEGER) ||
                layout.logicalBytes > BigInt(Number.MAX_SAFE_INTEGER)
              ) {
                return fail(Status.Overflow, "surface exceeds host indexing range");
              }
              return allocateRecord(
                "surface",
                format,
                layout.logicalBytes,
                layout,
                Number(layout.width),
                Number(layout.height),
                Number(layout.rowBytes),
                layout.bytesPerPixel,
              );
            },
            upload(handle: bigint, offset: bigint, data: Uint8Array): Result<UploadResult> {
              const resource = resolve(handle);
              if (!resource.ok) return resource;
              const length = BigInt(data.length);
              const failure = rangeFailure(resource.value, offset, length, "upload");
              if (failure !== null) return failure;
              storageWrite(resource.value.storage, offset, data);
              return ok({ written: length });
            },
            uploadPackedRgba8(handle: bigint, offset: bigint, pixels: Uint32Array, pixelCount: number): Result<UploadResult> {
              const resource = resolve(handle);
              if (!resource.ok) return resource;
              if (!Number.isSafeInteger(pixelCount) || pixelCount < 0 || pixels.length < pixelCount) {
                return fail(Status.Invalid, "packed pixel upload count is invalid");
              }
              const length = BigInt(pixelCount) * 4n;
              const failure = rangeFailure(resource.value, offset, length, "upload");
              if (failure !== null) return failure;
              storageWritePackedRgba8(resource.value.storage, offset, pixels, pixelCount);
              return ok({ written: length });
            },
            download(handle: bigint, offset: bigint, length: bigint): Result<DownloadResult> {
              const resource = resolve(handle);
              if (!resource.ok) return resource;
              const failure = rangeFailure(resource.value, offset, length, "download");
              if (failure !== null) return failure;
              const bytes = readRangeBytes(resource.value.storage, offset, length);
              if (!bytes.ok) return bytes;
              readbacksBytes += length;
              return ok({ data: bytes.value, bytes: length });
            },
            validateBatch(commands: Uint8Array): Result<BatchPreview> {
              const prepared = prepareBatch(commands);
              if (!prepared.ok) return prepared;
              return ok({ commandCount: prepared.value.length, fence: nextFence });
            },
            batch(commands: Uint8Array): Result<BatchResult> {
              const prepared = prepareBatch(commands);
              if (!prepared.ok) return prepared;
              const fence = nextFence;
              nextFence += 1n;
              const commandList = prepared.value;
              addReferences(commandList);
              counterState.batches += 1n;
              counterState.drawCommands += BigInt(commandList.length);
              const entry: FenceEntry = { fence, generation, completed: false, finishedNs: 0n };
              if (fences.size >= FenceHistoryMax) {
                for (const [oldFence, oldEntry] of fences) {
                  if (fences.size < FenceHistoryMax) {
                    break;
                  }
                  if (oldEntry.completed) {
                    fences.delete(oldFence);
                  }
                }
              }
              fences.set(fence, entry);
              if (autoComplete) {
                executePrepared(commandList);
                entry.completed = true;
                entry.finishedNs = clock();
                releaseReferences(commandList);
              } else {
                pending.push({ fence, prepared: commandList });
              }
              return ok({ fence });
            },
            wait(fence: bigint, timeoutMs?: number): Result<WaitResult> {
              if (fence < 1n || fence > U64Max) return fail(Status.Invalid, "invalid fence");
              if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
                return fail(Status.Invalid, "invalid timeout");
              }
              const entry = fences.get(fence);
              if (entry === undefined) return fail(Status.Invalid, "unknown fence");
              if (entry.generation !== generation) return fail(Status.Lost, "fence belongs to a lost generation");
              if (!entry.completed) return fail(Status.Timeout, "fence has not completed");
              return ok({ finishedNs: entry.finishedNs });
            },
            drop(handle: bigint): Result<DropResult> {
              const resource = resolve(handle);
              if (!resource.ok) return resource;
              const record = resource.value;
              record.dropped = true;
              record.refs -= 1;
              live.delete(handle);
              let reclaimed = false;
              if (record.refs === 0) {
                reclaim(record);
                reclaimed = true;
              } else {
                retired.set(handle, record);
              }
              return ok({ reclaimed, pendingRefs: record.refs });
            },
            usage(): UsageSnapshot {
              return { residentBytes, allocatedBytes, copiesBytes, readbacksBytes };
            },
            inspect(handle: bigint): Result<ResourceInfo> {
              const resource = resolve(handle);
              if (!resource.ok) return resource;
              const record = resource.value;
              return ok({
                handle: record.handle,
                id: record.id,
                generation: record.generation,
                kind: record.kind,
                format: record.format,
                bytes: record.bytes,
                refs: record.refs,
                dropped: record.dropped,
                residentBytes: record.bytes,
                layout: record.layout,
              });
            },
            surfaceLayout(handle: bigint): Result<SurfaceLayout> {
              const resource = resolve(handle, "surface");
              if (!resource.ok) return resource;
              const layout = resource.value.layout;
              if (layout === null) return fail(Status.Invalid, "resource has no surface layout");
              return ok(layout);
            },
            complete(fence?: bigint): Result<CompleteResult> {
              if (fence !== undefined) {
                if (fence < 1n || fence > U64Max) return fail(Status.Invalid, "invalid fence");
                const target = fences.get(fence);
                if (target === undefined) return fail(Status.Invalid, "unknown fence");
                if (target.generation !== generation) return fail(Status.Lost, "fence belongs to a lost generation");
              }
              let completed = 0n;
              while (pending.length > 0) {
                const next = pending[0];
                if (next === undefined) break;
                if (fence !== undefined && next.fence > fence) break;
                pending.shift();
                executePrepared(next.prepared);
                const entry = fences.get(next.fence);
                if (entry !== undefined) {
                  entry.completed = true;
                  entry.finishedNs = clock();
                }
                releaseReferences(next.prepared);
                completed += 1n;
              }
              return ok({ completed });
            },
            counters(): DeviceCounters {
              return {
                batches: counterState.batches,
                drawCommands: counterState.drawCommands,
                dispatchCalls: counterState.dispatchCalls,
                dispatchedElements: counterState.dispatchedElements,
                reduceCalls: counterState.reduceCalls,
                reducedElements: counterState.reducedElements,
                dispatchNs: counterState.dispatchNs,
                reduceNs: counterState.reduceNs,
              };
            },
            loseDevice(): Result<LoseResult> {
              if (generation >= 0xfffffffen) return fail(Status.Overflow, "generation exhausted");
              generation += 1n;
              nextResourceId = 1n;
              live.clear();
              retired.clear();
              pending.length = 0;
              allocatedBytes = 0n;
              residentBytes = 0n;
              return ok({ generation });
            },
          };
        }

        export function createCpuReferenceEndpoint(options?: CpuEndpointOptions): GpuDevice {
          const device = createDevice(options?.config ?? SoftwareConfig, options);
          return {
            ...device,
            mode: "cpu-reference",
            get generation(): bigint {
              return device.generation;
            },
          };
        }
      }
    }
  }
}
