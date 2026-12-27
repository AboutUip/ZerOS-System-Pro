/**
 * @module ZerOS.Hardware.Cpu.NativeHeader
 * @description 认出 ZNB1 映像头并取出代码和导出表
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只看文件头与目录，不执行。nativeCodeBytes 只取代码段，供只关心指令字节的调用方；
 * parseNativeImage 校验完整 ZNB1 布局（代码、导出表、尾部保留字、有效 imageBytes），
 * 供 install/attach/seat/reseat 共用。版本、标志、长度、符号、尾部任一不符返回空，
 * 调用方保持目标核心原样。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 取出代码
 *   2. 精确解析
 */

/* -------------------------------------------------------------------------- */
/* 1. 取出代码                                                                 */
/* -------------------------------------------------------------------------- */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /**
       * 头是 12 个八位组：魔数 5A 4E 42 31、版本 1、标志 0、代码八位组数。
       * 代码从第 12 个八位组开始，长度至少 1，并且必须落在文件里。
       * 返回的是拷贝。文件后面的导出表留在原处，不进入这段。
       */
      export function nativeCodeBytes(octets: Uint8Array): Uint8Array | null {
        if (octets.length < 12) {
          return null;
        }
        if (octets[0] !== 0x5a || octets[1] !== 0x4e || octets[2] !== 0x42 || octets[3] !== 0x31) {
          return null;
        }
        const version = (octets[4] ?? 0) | ((octets[5] ?? 0) << 8);
        const flags = (octets[6] ?? 0) | ((octets[7] ?? 0) << 8);
        const codeLength = ((octets[8] ?? 0) | ((octets[9] ?? 0) << 8) | ((octets[10] ?? 0) << 16) | ((octets[11] ?? 0) << 24)) >>> 0;
        if (version !== 1 || flags !== 0 || codeLength < 1 || 12 + codeLength > octets.length) {
          return null;
        }
        return octets.slice(12, 12 + codeLength);
      }

      export interface NativeSymbol {
        readonly name: string;
        readonly index: number;
      }

      export interface ParsedNativeImage {
        readonly code: Uint8Array;
        readonly symbols: readonly NativeSymbol[];
      }

      const NativeSymbolLimit = 65536;

      function nativeU16(octets: Uint8Array, at: number): number {
        return (octets[at] ?? 0) | ((octets[at + 1] ?? 0) << 8);
      }

      function nativeU32(octets: Uint8Array, at: number): number {
        return (
          (octets[at] ?? 0)
          | ((octets[at + 1] ?? 0) << 8)
          | ((octets[at + 2] ?? 0) << 16)
          | ((octets[at + 3] ?? 0) << 24)
        ) >>> 0;
      }

      /**
       * 精确校验 ZNB1 的整份有效 imageBytes：
       * 头 12 B + codeLength B 代码，随后要么恰好结束，要么是可选的导出表
       * （u32 count、count × (u8 nameLen + ASCII name + u32 offset)、u32 reserved0、u32 reserved1）。
       * count 上限 65536，名字 1..64 个可打印 ASCII 且唯一，offset < codeLength；
       * 末尾保留字必须为 0，任何多余或截短字节都拒绝。
       */
      export function parseNativeImage(octets: Uint8Array): ParsedNativeImage | null {
        if (octets.length < 12) {
          return null;
        }
        if (octets[0] !== 0x5a || octets[1] !== 0x4e || octets[2] !== 0x42 || octets[3] !== 0x31) {
          return null;
        }
        if (nativeU16(octets, 4) !== 1 || nativeU16(octets, 6) !== 0) {
          return null;
        }
        const codeLength = nativeU32(octets, 8);
        if (codeLength < 1 || codeLength > octets.length - 12) {
          return null;
        }
        const codeEnd = 12 + codeLength;
        const symbols: NativeSymbol[] = [];
        let cursor = codeEnd;
        if (cursor !== octets.length) {
          if (cursor + 4 > octets.length) {
            return null;
          }
          const count = nativeU32(octets, cursor);
          cursor += 4;
          if (count > NativeSymbolLimit) {
            return null;
          }
          const seen = new Set<string>();
          for (let index = 0; index < count; index += 1) {
            if (cursor >= octets.length) {
              return null;
            }
            const nameLength = octets[cursor] ?? 0;
            cursor += 1;
            if (nameLength < 1 || nameLength > 64 || cursor + nameLength + 4 > octets.length) {
              return null;
            }
            let name = "";
            for (let offset = 0; offset < nameLength; offset += 1) {
              const code = octets[cursor + offset] ?? 0;
              if (code < 0x21 || code > 0x7e) {
                return null;
              }
              name += String.fromCharCode(code);
            }
            cursor += nameLength;
            const symbolIndex = nativeU32(octets, cursor);
            cursor += 4;
            if (symbolIndex >= codeLength || seen.has(name)) {
              return null;
            }
            seen.add(name);
            symbols.push({ name, index: symbolIndex });
          }
          if (cursor + 8 > octets.length) {
            return null;
          }
          if (nativeU32(octets, cursor) !== 0 || nativeU32(octets, cursor + 4) !== 0) {
            return null;
          }
          cursor += 8;
        }
        if (cursor !== octets.length) {
          return null;
        }
        return { code: octets.slice(12, codeEnd), symbols };
      }

      /** 读出 ZNB1 代码段后面的导出表；没有表返回空数组，格式坏返回 null。 */
      export function nativeSymbols(octets: Uint8Array): NativeSymbol[] | null {
        const parsed = parseNativeImage(octets);
        if (parsed === null) {
          return null;
        }
        return parsed.symbols.slice();
      }
    }
  }
}
