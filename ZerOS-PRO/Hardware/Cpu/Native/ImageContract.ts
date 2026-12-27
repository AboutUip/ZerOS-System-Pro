/**
 * @module ZerOS.Hardware.Cpu.ImageContract
 * @description 四种映像容器的共享契约、有效 imageBytes、只读映射计划与内容键解析缓存
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 统一消费 ZbinImage 的严格 ZBIN 解析/事务映射计划与 NativeHeader 的严格 ZNB1
 * 有效 imageBytes 校验；为遗留 ZPB1（ProgramBinary 解码）和 ZZAP 文本头补齐同样
 * 严格的版本、种类、权限、截断/尾部填充校验。所有上限来自 MachineSpec 生成的
 * ImageBudgetOctets（64 MiB 矩阵），不再由各消费者各写一份 32 MiB 字面量。
 * 内容键缓存只按 SHA-256 内容和长度命中，不看路径或修改时间。
 */

import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as ZbinRoot } from "./ZbinImage";
import { ZerOS as NativeHeaderRoot } from "./NativeHeader";
import { ZerOS as ProgramRoot } from "../Structure/ProgramBinary";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      type ZbinImage = ZbinRoot.Hardware.Cpu.ZbinImage;
      type ZbinLoadPlan = ZbinRoot.Hardware.Cpu.ZbinLoadPlan;
      type ZbinLoadOptions = ZbinRoot.Hardware.Cpu.ZbinLoadOptions;
      type ZbinLoadRole = ZbinRoot.Hardware.Cpu.ZbinLoadRole;
      type ZbinLibrarySource = ZbinRoot.Hardware.Cpu.ZbinLibrarySource;
      type ZbinAddressSpace = ZbinRoot.Hardware.Cpu.ZbinAddressSpace;
      type ZbinSpaceState = ZbinRoot.Hardware.Cpu.ZbinSpaceState;
      type ZbinSpaceRange = ZbinRoot.Hardware.Cpu.ZbinSpaceRange;
      type ZbinErrorClass = InstanceType<typeof ZbinRoot.Hardware.Cpu.ZbinError>;
      type ParsedNativeImage = NativeHeaderRoot.Hardware.Cpu.ParsedNativeImage;
      type ProgramImage = ProgramRoot.Hardware.Cpu.ProgramImage;

      const parseZbin = ZbinRoot.Hardware.Cpu.parseZbin;
      const planZbinLoad = ZbinRoot.Hardware.Cpu.planZbinLoad;
      const ZbinError = ZbinRoot.Hardware.Cpu.ZbinError;
      const parseNativeImage = NativeHeaderRoot.Hardware.Cpu.parseNativeImage;
      const decodeProgramImage = ProgramRoot.Hardware.Cpu.decodeProgramImage;
      const Machine = MachineLayoutRoot.Hardware.Machine;

      /** 共享有效 imageBytes 上限（字节）；与 MachineLayout.generated 的 ImageBudgetOctets 一致。 */
      export const ImageBudgetOctets = Machine.ImageBudgetOctets;

      export type ImageFormat = "ZBIN" | "ZNB1" | "ZPB1" | "ZZAP";
      export type ImageRole = "any" | "exec" | "driver" | "library";

      export class ImageContractError extends Error {
        readonly code: string;
        readonly offset: bigint;
        readonly value: bigint | null;

        constructor(code: string, offset: bigint, reason: string, value: bigint | null = null) {
          super(`${code} @${offset.toString()}: ${reason}`);
          this.name = "ImageContractError";
          this.code = code;
          this.offset = offset;
          this.value = value;
        }
      }

      function imageFail(code: string, offset: bigint, reason: string, value: bigint | null = null): never {
        throw new ImageContractError(code, offset, reason, value);
      }

      export interface ZapImageInfo {
        readonly lines: readonly string[];
        readonly entryLine: number;
        readonly flags: number;
        readonly payloadBytes: number;
        readonly digestVerified: boolean;
      }

      export interface ImageParseResult {
        readonly format: ImageFormat;
        readonly version: number;
        readonly kind: number;
        readonly kindName: string;
        readonly fileBytes: bigint;
        readonly effectiveImageBytes: bigint;
        readonly executable: boolean;
        readonly loadable: boolean;
        readonly readOnlyImage: boolean;
        readonly zbin: ZbinImage | null;
        readonly native: ParsedNativeImage | null;
        readonly program: ProgramImage | null;
        readonly zap: ZapImageInfo | null;
      }

      export interface ImageInspection extends ImageParseResult {
        readonly role: ImageRole;
        readonly plan: ZbinLoadPlan | null;
      }

      export interface ImageValidationOptions {
        readonly role?: ImageRole;
        readonly moduleName?: string;
        readonly libraries?: readonly ZbinLibrarySource[];
        readonly addressSpace?: ZbinAddressSpace;
        readonly space?: ZbinSpaceState;
        readonly memoryLimitBytes?: bigint;
        readonly pageBytes?: bigint;
        readonly allowExecute?: boolean;
        readonly maxEffectiveImageBytes?: bigint;
        readonly cache?: ImageParseCache;
      }

      export interface ImageParseCacheStats {
        readonly hits: number;
        readonly misses: number;
        readonly entries: number;
        readonly bytes: number;
        readonly evictions: number;
      }

      export interface ImageParseCache {
        parse(octets: Uint8Array): ImageParseResult;
        stats(): ImageParseCacheStats;
        clear(): void;
      }

      const Sha256K: readonly number[] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
      ];

      function sha256Block(bytes: Uint8Array, at: number, state: Uint32Array, words: Uint32Array): void {
        for (let index = 0, cursor = at; index < 16; index += 1, cursor += 4) {
          words[index] = (((bytes[cursor] ?? 0) << 24) | ((bytes[cursor + 1] ?? 0) << 16) | ((bytes[cursor + 2] ?? 0) << 8) | (bytes[cursor + 3] ?? 0)) >>> 0;
        }
        for (let index = 16; index < 64; index += 1) {
          const w15 = words[index - 15] ?? 0;
          const w2 = words[index - 2] ?? 0;
          const s0 = (((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)) >>> 0;
          const s1 = (((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)) >>> 0;
          words[index] = ((words[index - 16] ?? 0) + s0 + (words[index - 7] ?? 0) + s1) >>> 0;
        }
        let a = state[0] ?? 0;
        let b = state[1] ?? 0;
        let c = state[2] ?? 0;
        let d = state[3] ?? 0;
        let e = state[4] ?? 0;
        let f = state[5] ?? 0;
        let g = state[6] ?? 0;
        let h = state[7] ?? 0;
        for (let index = 0; index < 64; index += 1) {
          const s1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
          const ch = ((e & f) ^ (~e & g)) >>> 0;
          const temp1 = (h + s1 + ch + (Sha256K[index] ?? 0) + (words[index] ?? 0)) >>> 0;
          const s0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
          const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
          const temp2 = (s0 + maj) >>> 0;
          h = g;
          g = f;
          f = e;
          e = (d + temp1) >>> 0;
          d = c;
          c = b;
          b = a;
          a = (temp1 + temp2) >>> 0;
        }
        state[0] = ((state[0] ?? 0) + a) >>> 0;
        state[1] = ((state[1] ?? 0) + b) >>> 0;
        state[2] = ((state[2] ?? 0) + c) >>> 0;
        state[3] = ((state[3] ?? 0) + d) >>> 0;
        state[4] = ((state[4] ?? 0) + e) >>> 0;
        state[5] = ((state[5] ?? 0) + f) >>> 0;
        state[6] = ((state[6] ?? 0) + g) >>> 0;
        state[7] = ((state[7] ?? 0) + h) >>> 0;
      }

      /** 同步 SHA-256；内容键缓存与 ZZAP 可选摘要共用。 */
      export function sha256Bytes(bytes: Uint8Array): Uint8Array {
        const state = new Uint32Array([
          0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
          0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
        ]);
        const words = new Uint32Array(64);
        let offset = 0;
        while (offset + 64 <= bytes.length) {
          sha256Block(bytes, offset, state, words);
          offset += 64;
        }
        const remaining = bytes.length - offset;
        const tail = new Uint8Array(remaining <= 55 ? 64 : 128);
        tail.set(bytes.subarray(offset));
        tail[remaining] = 0x80;
        const bitLength = bytes.length * 8;
        const high = Math.floor(bitLength / 0x100000000) >>> 0;
        const low = bitLength >>> 0;
        const lengthAt = tail.length - 8;
        tail[lengthAt] = (high >>> 24) & 0xff;
        tail[lengthAt + 1] = (high >>> 16) & 0xff;
        tail[lengthAt + 2] = (high >>> 8) & 0xff;
        tail[lengthAt + 3] = high & 0xff;
        tail[lengthAt + 4] = (low >>> 24) & 0xff;
        tail[lengthAt + 5] = (low >>> 16) & 0xff;
        tail[lengthAt + 6] = (low >>> 8) & 0xff;
        tail[lengthAt + 7] = low & 0xff;
        sha256Block(tail, 0, state, words);
        if (tail.length === 128) {
          sha256Block(tail, 64, state, words);
        }
        const out = new Uint8Array(32);
        for (let index = 0; index < 8; index += 1) {
          const word = state[index] ?? 0;
          out[index * 4] = (word >>> 24) & 0xff;
          out[index * 4 + 1] = (word >>> 16) & 0xff;
          out[index * 4 + 2] = (word >>> 8) & 0xff;
          out[index * 4 + 3] = word & 0xff;
        }
        return out;
      }

      export function sha256Hex(bytes: Uint8Array): string {
        const digest = sha256Bytes(bytes);
        let text = "";
        for (const value of digest) {
          text += value.toString(16).padStart(2, "0");
        }
        return text;
      }

      function u16At(bytes: Uint8Array, at: number): number {
        return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
      }

      function u32At(bytes: Uint8Array, at: number): number {
        return (
          (bytes[at] ?? 0)
          | ((bytes[at + 1] ?? 0) << 8)
          | ((bytes[at + 2] ?? 0) << 16)
          | ((bytes[at + 3] ?? 0) << 24)
        ) >>> 0;
      }

      function decodeUtf8Strict(bytes: Uint8Array, what: string): string {
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          if (text.includes("\0")) {
            imageFail("IMAGE_UTF8", 64n, `${what} contains NUL byte`);
          }
          return text;
        } catch (error: unknown) {
          if (error instanceof ImageContractError) {
            throw error;
          }
          imageFail("IMAGE_UTF8", 64n, `${what} is not valid UTF-8`);
        }
      }

      function zbinError(code: string, offset: bigint, reason: string, value: bigint | null): never {
        throw new ImageContractError(code, offset, reason, value);
      }

      function parseZapContent(octets: Uint8Array): ImageParseResult {
        if (octets.length < 64) {
          imageFail("IMAGE_TRUNCATED", BigInt(octets.length), "ZZAP header requires 64 bytes");
        }
        if (
          octets[0] !== 0x5a || octets[1] !== 0x5a || octets[2] !== 0x41 || octets[3] !== 0x50
        ) {
          imageFail("IMAGE_MAGIC", 0n, "expected ZZAP magic");
        }
        const version = u16At(octets, 4);
        const headerBytes = u16At(octets, 6);
        const flags = u32At(octets, 8);
        const payloadBytes = u32At(octets, 12);
        if (version !== 1) {
          imageFail("IMAGE_VERSION", 4n, `unsupported ZZAP version ${version.toString()}`, BigInt(version));
        }
        if (headerBytes !== 64) {
          imageFail("IMAGE_HEADER", 6n, `ZZAP headerBytes must be 64, got ${headerBytes.toString()}`, BigInt(headerBytes));
        }
        if (flags !== 1) {
          imageFail("IMAGE_PERMISSION", 8n, `ZZAP flags must be executable-only 1, got ${flags.toString()}`, BigInt(flags));
        }
        for (let index = 20; index < 32; index += 1) {
          if ((octets[index] ?? 0) !== 0) {
            imageFail("IMAGE_RESERVED", BigInt(index), "ZZAP reserved bytes must be zero", BigInt(octets[index] ?? 0));
          }
        }
        if (payloadBytes < 1 || octets.length < 64 + payloadBytes) {
          imageFail("IMAGE_TRUNCATED", 12n, `ZZAP payload length ${payloadBytes.toString()} exceeds file`, BigInt(payloadBytes));
        }
        if (octets.length > 64 + payloadBytes) {
          imageFail("IMAGE_TRAILING_BYTES", BigInt(64 + payloadBytes), "ZZAP trailing bytes after payload", BigInt(octets.length));
        }
        const payload = octets.subarray(64);
        const text = decodeUtf8Strict(payload, "ZZAP payload");
        const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
        if (lines.length === 0) {
          imageFail("IMAGE_FORMAT", 64n, "ZZAP payload has no instructions");
        }
        const storedDigest = octets.subarray(48, 64);
        let digestVerified = false;
        let hasDigest = false;
        for (const value of storedDigest) {
          if (value !== 0) {
            hasDigest = true;
            break;
          }
        }
        if (hasDigest) {
          const digest = sha256Bytes(payload);
          for (let index = 0; index < 16; index += 1) {
            if ((digest[index] ?? 0) !== (storedDigest[index] ?? 0)) {
              imageFail("IMAGE_DIGEST", 48n, "ZZAP payload SHA-256 prefix mismatch");
            }
          }
          digestVerified = true;
        }
        return {
          format: "ZZAP",
          version,
          kind: 1,
          kindName: "text",
          fileBytes: BigInt(octets.length),
          effectiveImageBytes: BigInt(octets.length),
          executable: true,
          loadable: true,
          readOnlyImage: true,
          zbin: null,
          native: null,
          program: null,
          zap: {
            lines,
            entryLine: u32At(octets, 16),
            flags,
            payloadBytes,
            digestVerified,
          },
        };
      }

      function parseZpB1Content(octets: Uint8Array): ImageParseResult {
        let program: ProgramImage;
        try {
          program = decodeProgramImage(octets);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          imageFail("IMAGE_FORMAT", 0n, message, null);
        }
        const version = u16At(octets, 4);
        const seen = new Set<string>();
        for (const symbol of program.symbols) {
          if (seen.has(symbol.name)) {
            imageFail("IMAGE_SYMBOL", 12n, `duplicate export ${JSON.stringify(symbol.name)}`, null);
          }
          seen.add(symbol.name);
        }
        for (const reloc of program.relocs) {
          if (reloc.field === 0 && reloc.addend <= 0n) {
            imageFail("IMAGE_RELOCATION", 0n, `data relocation addend ${reloc.addend.toString()} must be positive`, reloc.addend);
          }
          if (reloc.field === 1 && (reloc.addend < 0n || reloc.addend >= BigInt(program.steps.length))) {
            imageFail("IMAGE_RELOCATION", 0n, `code relocation addend ${reloc.addend.toString()} outside steps`, reloc.addend);
          }
        }
        const kind = program.kind;
        return {
          format: "ZPB1",
          version,
          kind,
          kindName: kind === 2 ? "shared" : "executable",
          fileBytes: BigInt(octets.length),
          effectiveImageBytes: BigInt(octets.length),
          executable: kind === 1,
          loadable: true,
          readOnlyImage: true,
          zbin: null,
          native: null,
          program,
          zap: null,
        };
      }

      function parseImageContent(octets: Uint8Array): ImageParseResult {
        if (!(octets instanceof Uint8Array)) {
          imageFail("IMAGE_INPUT", 0n, "image input must be a Uint8Array");
        }
        if (octets.length < 4) {
          imageFail("IMAGE_TRUNCATED", BigInt(octets.length), "image shorter than 4-byte magic");
        }
        const magic = String.fromCharCode(
          octets[0] ?? 0,
          octets[1] ?? 0,
          octets[2] ?? 0,
          octets[3] ?? 0,
        );
        if (magic === "ZBIN") {
          let image: ZbinImage;
          try {
            image = parseZbin(octets);
          } catch (error: unknown) {
            if (error instanceof ZbinError) {
              const zbinErrorValue: ZbinErrorClass = error;
              zbinError(zbinErrorValue.code, zbinErrorValue.offset, zbinErrorValue.message, zbinErrorValue.value);
            }
            const message = error instanceof Error ? error.message : String(error);
            imageFail("ZBIN_PARSE", 0n, message, null);
          }
          const kind = image.kind;
          return {
            format: "ZBIN",
            version: image.header.formatVersion,
            kind,
            kindName: image.kindName,
            fileBytes: image.header.fileBytes,
            effectiveImageBytes: image.effectiveImageBytes,
            executable: kind === 1 || kind === 3,
            loadable: kind === 1 || kind === 2 || kind === 3,
            readOnlyImage: true,
            zbin: image,
            native: null,
            program: null,
            zap: null,
          };
        }
        if (magic === "ZNB1") {
          const parsed = parseNativeImage(octets);
          if (parsed === null) {
            imageFail("IMAGE_FORMAT", 0n, "invalid ZNB1 native image layout", null);
          }
          return {
            format: "ZNB1",
            version: 1,
            kind: 1,
            kindName: "native",
            fileBytes: BigInt(octets.length),
            effectiveImageBytes: BigInt(octets.length),
            executable: true,
            loadable: true,
            readOnlyImage: true,
            zbin: null,
            native: parsed,
            program: null,
            zap: null,
          };
        }
        if (magic === "ZPB1") {
          return parseZpB1Content(octets);
        }
        if (magic === "ZZAP") {
          return parseZapContent(octets);
        }
        imageFail("IMAGE_MAGIC", 0n, `unknown image magic ${JSON.stringify(magic)}`);
      }

      export function createImageParseCache(
        maxEntries = 16,
        maxBytes = 8 * 1024 * 1024,
      ): ImageParseCache {
        if (!Number.isInteger(maxEntries) || maxEntries < 1) {
          imageFail("IMAGE_CACHE", 0n, "maxEntries must be a positive integer", null);
        }
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
          imageFail("IMAGE_CACHE", 0n, "maxBytes must be a positive integer", null);
        }
        const entries = new Map<string, { readonly bytes: number; readonly parsed: ImageParseResult; readonly octets: Uint8Array }>();
        let bytesStored = 0;
        let hits = 0;
        let misses = 0;
        let evictions = 0;
        const sameOctets = (left: Uint8Array, right: Uint8Array): boolean => {
          if (left.length !== right.length) {
            return false;
          }
          if ((left.byteOffset & 3) === 0 && (right.byteOffset & 3) === 0) {
            const words = left.length >>> 2;
            const leftWords = new Uint32Array(left.buffer, left.byteOffset, words);
            const rightWords = new Uint32Array(right.buffer, right.byteOffset, words);
            for (let index = 0; index < words; index += 1) {
              if (leftWords[index] !== rightWords[index]) {
                return false;
              }
            }
            for (let index = words << 2; index < left.length; index += 1) {
              if (left[index] !== right[index]) {
                return false;
              }
            }
            return true;
          }
          for (let index = 0; index < left.length; index += 1) {
            if (left[index] !== right[index]) {
              return false;
            }
          }
          return true;
        };
        return {
          parse(octets: Uint8Array): ImageParseResult {
            let h1 = 2166136261 >>> 0;
            let h2 = 0x9e3779b9 >>> 0;
            let cursor = 0;
            if ((octets.byteOffset & 3) === 0) {
              const words = new Uint32Array(octets.buffer, octets.byteOffset, octets.length >>> 2);
              for (const word of words) {
                h1 = Math.imul(h1 ^ word, 16777619) >>> 0;
                h2 = Math.imul(h2 ^ (word + 0x9e3779b9), 2246822519) >>> 0;
              }
              cursor = words.length << 2;
            }
            for (; cursor < octets.length; cursor += 1) {
              const octet = octets[cursor] ?? 0;
              h1 = Math.imul(h1 ^ octet, 16777619) >>> 0;
              h2 = Math.imul(h2 ^ octet, 2246822519) >>> 0;
            }
            const key = `${octets.length.toString(36)}:${h1.toString(36)}:${h2.toString(36)}`;
            const found = entries.get(key);
            if (found !== undefined && sameOctets(found.octets, octets)) {
              hits += 1;
              entries.delete(key);
              entries.set(key, found);
              return found.parsed;
            }
            if (found !== undefined) {
              entries.delete(key);
              bytesStored -= found.bytes;
            }
            misses += 1;
            const parsed = parseImageContent(octets);
            entries.set(key, { bytes: octets.length, parsed, octets: octets.slice() });
            bytesStored += octets.length;
            while (entries.size > maxEntries || (bytesStored > maxBytes && entries.size > 1)) {
              const oldest = entries.keys().next().value;
              if (oldest === undefined) {
                break;
              }
              const dropped = entries.get(oldest);
              entries.delete(oldest);
              bytesStored -= dropped?.bytes ?? 0;
              evictions += 1;
            }
            return parsed;
          },
          stats(): ImageParseCacheStats {
            return { hits, misses, entries: entries.size, bytes: bytesStored, evictions };
          },
          clear(): void {
            entries.clear();
            bytesStored = 0;
            hits = 0;
            misses = 0;
            evictions = 0;
          },
        };
      }

      function planOptionsFor(role: ZbinLoadRole, options: ImageValidationOptions): ZbinLoadOptions {
        const result: {
          role: ZbinLoadRole;
          moduleName?: string;
          libraries?: readonly ZbinLibrarySource[];
          addressSpace?: ZbinAddressSpace;
          space?: ZbinSpaceState;
          memoryLimitBytes?: bigint;
          pageBytes?: bigint;
          allowExecute?: boolean;
        } = { role };
        if (options.moduleName !== undefined) result.moduleName = options.moduleName;
        if (options.libraries !== undefined) result.libraries = options.libraries;
        if (options.addressSpace !== undefined) result.addressSpace = options.addressSpace;
        if (options.space !== undefined) result.space = options.space;
        if (options.memoryLimitBytes !== undefined) result.memoryLimitBytes = options.memoryLimitBytes;
        if (options.pageBytes !== undefined) result.pageBytes = options.pageBytes;
        if (options.allowExecute !== undefined) result.allowExecute = options.allowExecute;
        return result;
      }

      /** 严格解析并校验映像；角色/权限、有效 imageBytes 与 ZBIN 映射计划都在返回前核对。 */
      export function inspectImage(
        octets: Uint8Array,
        options: ImageValidationOptions = {},
      ): ImageInspection {
        const role: ImageRole = options.role ?? "any";
        const budget = options.maxEffectiveImageBytes ?? BigInt(ImageBudgetOctets);
        if (budget < 0n) {
          imageFail("IMAGE_SIZE_LIMIT", 0n, "maxEffectiveImageBytes must be non-negative", budget);
        }
        if (BigInt(octets.length) > budget) {
          imageFail("IMAGE_SIZE_LIMIT", 0n, `image length ${octets.length.toString()} exceeds budget ${budget.toString()}`, BigInt(octets.length));
        }
        const parsed = options.cache === undefined ? parseImageContent(octets) : options.cache.parse(octets);
        if (parsed.effectiveImageBytes > budget) {
          imageFail(
            "IMAGE_SIZE_LIMIT",
            0n,
            `effective imageBytes ${parsed.effectiveImageBytes.toString()} exceeds budget ${budget.toString()}`,
            parsed.effectiveImageBytes,
          );
        }
        let plan: ZbinLoadPlan | null = null;
        if (parsed.format === "ZNB1") {
          if (role === "library") {
            imageFail("IMAGE_ROLE", 0n, "ZNB1 native image cannot be a shared library", null);
          }
        } else if (parsed.format === "ZPB1") {
          if (role === "library" && parsed.kind !== 2) {
            imageFail("IMAGE_ROLE", 0n, "library role requires ZPB1 shared kind 2", BigInt(parsed.kind));
          }
          if ((role === "exec" || role === "driver") && parsed.kind !== 1) {
            imageFail("IMAGE_ROLE", 0n, `${role} role requires ZPB1 executable kind 1`, BigInt(parsed.kind));
          }
        } else if (parsed.format === "ZZAP") {
          if (role === "library") {
            imageFail("IMAGE_ROLE", 0n, "ZZAP text image cannot be a shared library", null);
          }
        } else {
          if (parsed.zbin === null) {
            imageFail("ZBIN_PARSE", 0n, "parsed ZBIN payload missing", null);
          }
          if (role !== "any") {
            const planRole: ZbinLoadRole = role === "library" ? "library" : role === "driver" ? "driver" : "exec";
            try {
              plan = planZbinLoad(parsed.zbin, planOptionsFor(planRole, options));
            } catch (error: unknown) {
              if (error instanceof ZbinError) {
                const zbinErrorValue: ZbinErrorClass = error;
                zbinError(zbinErrorValue.code, zbinErrorValue.offset, zbinErrorValue.message, zbinErrorValue.value);
              }
              const message = error instanceof Error ? error.message : String(error);
              imageFail("ZBIN_PLAN", 0n, message, null);
            }
          }
        }
        return { ...parsed, role, plan };
      }

      export interface ZbinSwapOptions {
        /** 替换同名模块的旧映射；省略表示只追加，遇到任何重叠都失败。 */
        readonly replaceModule?: string;
      }

      /**
       * 把 ZBIN 事务计划一次性并入地址空间。先在局部数组检查重定位/栈/权限与
       * 已有 mapping/lease 冲突，成功才返回新空间；失败抛错且旧空间对象逐字不变。
       */
      export function applyZbinLoadPlan(
        current: ZbinSpaceState | undefined,
        plan: ZbinLoadPlan,
        options: ZbinSwapOptions = {},
      ): ZbinSpaceState {
        const currentMappings = current?.mappings ?? [];
        const currentLeases = current?.leases ?? [];
        const replacementLabel = options.replaceModule;
        const retainedMappings: ZbinSpaceRange[] = [];
        for (const range of currentMappings) {
          if (replacementLabel !== undefined && range.label?.startsWith(`${replacementLabel}:`) === true) {
            continue;
          }
          retainedMappings.push(range);
        }
        const nextRanges: ZbinSpaceRange[] = [];
        for (const mapping of plan.mappings) {
          nextRanges.push({
            start: mapping.address,
            length: mapping.mappedBytes,
            rights: mapping.rights,
            label: `${mapping.moduleName ?? "main"}:${mapping.name}`,
          });
        }
        if (plan.stack !== null) {
          nextRanges.push({
            start: plan.stack.guard.address,
            length: plan.stack.guard.bytes,
            label: "main:stack-guard",
          });
          nextRanges.push({
            start: plan.stack.address,
            length: plan.stack.mappedBytes,
            rights: plan.stack.rights,
            label: "main:stack",
          });
        }
        const existing: { readonly start: bigint; readonly end: bigint; readonly label: string; readonly rights: bigint | null }[] = [];
        for (const [index, range] of [...retainedMappings, ...currentLeases].entries()) {
          const label = range.label ?? `existing[${index.toString()}]`;
          if (range.start < 0n || range.length <= 0n) {
            imageFail("ZBIN_EXISTING_STATE", 0n, `${label} has invalid range`, null);
          }
          existing.push({ start: range.start, end: range.start + range.length, label, rights: range.rights ?? null });
        }
        for (const range of nextRanges) {
          if (range.start < 0n || range.length <= 0n) {
            imageFail("ZBIN_EXISTING_STATE", 0n, `${range.label ?? "new"} has invalid range`, null);
          }
          const end = range.start + range.length;
          for (const old of existing) {
            if (range.start < old.end && old.start < end) {
              if (old.rights !== null && range.rights !== undefined && old.rights !== range.rights
                && old.start === range.start && old.end - old.start === range.length) {
                imageFail(
                  "ZBIN_PERMISSION_CONFLICT",
                  0n,
                  `${range.label ?? "new"} rights ${range.rights.toString()} conflict with ${old.label} rights ${old.rights.toString()}`,
                  range.rights,
                );
              }
              imageFail(
                "ZBIN_TARGET_CONFLICT",
                0n,
                `${range.label ?? "new"} overlaps existing ${old.label}`,
                range.start,
              );
            }
          }
          for (const prior of nextRanges) {
            if (prior === range) continue;
            if (range.start < prior.start + prior.length && prior.start < end) {
              imageFail("ZBIN_TARGET_CONFLICT", 0n, `${range.label ?? "new"} overlaps ${prior.label ?? "new"}`, range.start);
            }
          }
        }
        return {
          mappings: [...retainedMappings, ...nextRanges],
          leases: [...currentLeases],
        };
      }
    }
  }
}
