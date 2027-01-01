/**
 * @module ZerOS.Hardware.Cpu.ZbinImage
 * @description ZBIN v1 五种容器的严格解析、校验与事务映射计划
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只读字节并返回新的不可变语义对象；不执行、不写调用方缓冲区或状态。
 * parseZbin 严格校验 64 B 头、48 B 目录、七种段、权限、STR/SYM/REL、
 * 目标文件、静态归档与动态库导出/依赖信息。全部 u64 字段保持 BigInt，
 * 所有乘加和区间末端按数学整数检查，不回绕、不经 Number 精度丢失。
 * planZbinLoad 先做角色/权限/依赖闭包/栈/合计内存/重定位/目标冲突的全部
 * 校验，再一次性返回分段映射计划；任何失败不生成部分计划、不改已有空间。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 常量、类型与错误
 *   2. 字节、UTF-8 与模块名基础
 *   3. 段表、STR/SYM/REL 与归档解析
 *   4. parseZbin 主流程
 *   5. 事务映射计划 planZbinLoad
 */

/* -------------------------------------------------------------------------- */
/* 1. 常量、类型与错误                                                        */
/* -------------------------------------------------------------------------- */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      export const ZbinFormatVersion = 1;
      export const ZbinHeaderBytes = 64n;
      export const ZbinDirectoryEntryBytes = 48n;
      export const ZbinSectionEntryBytes = 48n;
      export const ZbinRelocationEntryBytes = 40n;
      export const ZbinU64Limit = 1n << 64n;
      export const ZbinU64Max = ZbinU64Limit - 1n;
      export const ZbinI64Min = -(1n << 63n);
      export const ZbinI64Max = (1n << 63n) - 1n;
      export const ZbinWireRightsMask = 31n;
      export const ZbinExecutableCodeRights = 5n;
      export const ZbinReadOnlyRights = 1n;
      export const ZbinDataRights = 3n;
      export const ZbinDefaultPageBytes = 4096n;

      export type ZbinKind = 1 | 2 | 3 | 4 | 5;
      export type ZbinKindName = "executable" | "shared" | "driver" | "object" | "archive";
      export type ZbinSectionType = 1 | 2 | 3 | 4 | 5 | 6 | 7;
      export type ZbinSectionName = "CODE" | "RO" | "DATA" | "STR" | "SYM" | "REL" | "MEMBERS";
      export type ZbinProtection = "r-x" | "r--" | "rw-";
      export type ZbinBinding = 0 | 1 | 2;
      export type ZbinRelocationKind = 1 | 2;
      export type ZbinLoadRole = "exec" | "driver" | "library";

      export type ZbinErrorCode =
        | "ZBIN_INPUT"
        | "ZBIN_TRUNCATED_HEADER"
        | "ZBIN_MAGIC"
        | "ZBIN_VERSION"
        | "ZBIN_KIND"
        | "ZBIN_FILE_BYTES"
        | "ZBIN_TRUNCATED"
        | "ZBIN_TRAILING_BYTES"
        | "ZBIN_DIRECTORY"
        | "ZBIN_COUNT"
        | "ZBIN_FLAGS"
        | "ZBIN_RESERVED"
        | "ZBIN_SECTION_TYPE"
        | "ZBIN_SECTION_ORDER"
        | "ZBIN_SECTION_ALIGNMENT"
        | "ZBIN_SECTION_RIGHTS"
        | "ZBIN_SECTION_OFFSET"
        | "ZBIN_SECTION_SIZE"
        | "ZBIN_SECTION_MEMORY"
        | "ZBIN_SECTION_GAP"
        | "ZBIN_SECTION_REQUIRED"
        | "ZBIN_ENTRY"
        | "ZBIN_STACK"
        | "ZBIN_SIZE_OVERFLOW"
        | "ZBIN_STR_TRUNCATED"
        | "ZBIN_STR_EMPTY"
        | "ZBIN_UTF8"
        | "ZBIN_SYM_SIZE"
        | "ZBIN_SYM_WITHOUT_STR"
        | "ZBIN_REL_WITHOUT_SYM"
        | "ZBIN_SYM_NAME"
        | "ZBIN_SYM_BINDING"
        | "ZBIN_SYM_MODULE"
        | "ZBIN_SYM_SECTION"
        | "ZBIN_SYM_RANGE"
        | "ZBIN_SYM_ALIGN"
        | "ZBIN_SYM_DUPLICATE_EXPORT"
        | "ZBIN_SYM_IMPORT"
        | "ZBIN_SYM_UNRESOLVED"
        | "ZBIN_MODULE_NAME"
        | "ZBIN_REL_SIZE"
        | "ZBIN_REL_KIND"
        | "ZBIN_REL_SECTION"
        | "ZBIN_REL_SYMBOL"
        | "ZBIN_REL_ALIGN"
        | "ZBIN_REL_RANGE"
        | "ZBIN_REL_ORDER"
        | "ZBIN_REL_OVERLAP"
        | "ZBIN_ARCHIVE_TRUNCATED"
        | "ZBIN_ARCHIVE_NAME"
        | "ZBIN_ARCHIVE_DUPLICATE"
        | "ZBIN_ARCHIVE_MEMBER"
        | "ZBIN_ARCHIVE_NESTED"
        | "ZBIN_ARCHIVE_EMPTY"
        | "ZBIN_SHARED_EXPORTS"
        | "ZBIN_NOT_LOADABLE"
        | "ZBIN_ROLE"
        | "ZBIN_PERMISSION"
        | "ZBIN_MISSING_DEPENDENCY"
        | "ZBIN_UNRESOLVED_SYMBOL"
        | "ZBIN_DEPENDENCY_CYCLE"
        | "ZBIN_AMBIGUOUS_MODULE"
        | "ZBIN_NOT_SHARED_MODULE"
        | "ZBIN_PAGE"
        | "ZBIN_ADDRESS"
        | "ZBIN_TARGET_CONFLICT"
        | "ZBIN_PERMISSION_CONFLICT"
        | "ZBIN_EXISTING_STATE"
        | "ZBIN_MEMORY_LIMIT"
        | "ZBIN_RELOCATION_OVERFLOW";

      export class ZbinError extends Error {
        readonly code: ZbinErrorCode;
        readonly offset: bigint;
        readonly value: bigint | null;

        constructor(code: ZbinErrorCode, offset: bigint, reason: string, value: bigint | null = null) {
          super(`${code} @${offset.toString()} (0x${offset.toString(16)}): ${reason}`);
          this.name = "ZbinError";
          this.code = code;
          this.offset = offset;
          this.value = value;
        }
      }

      function fail(code: ZbinErrorCode, offset: bigint, reason: string, value: bigint | null = null): never {
        throw new ZbinError(code, offset, reason, value);
      }

      export interface ZbinHeader {
        readonly magic: "ZBIN";
        readonly formatVersion: 1;
        readonly kind: ZbinKind;
        readonly fileBytes: bigint;
        readonly entry: bigint;
        readonly directory: bigint;
        readonly count: bigint;
        readonly stackBytes: bigint;
        readonly flags: bigint;
        readonly reserved: bigint;
      }

      export interface ZbinSection {
        readonly index: number;
        readonly type: ZbinSectionType;
        readonly name: ZbinSectionName;
        readonly offset: bigint;
        readonly fileSize: bigint;
        readonly memorySize: bigint;
        readonly alignment: bigint;
        readonly rights: bigint;
        readonly protection: ZbinProtection;
        readonly readable: boolean;
        readonly writable: boolean;
        readonly executable: boolean;
        readonly directoryOffset: bigint;
        readonly bytes: Uint8Array;
      }

      export interface ZbinStringEntry {
        readonly index: number;
        readonly offset: bigint;
        readonly length: bigint;
        readonly text: string;
      }

      export interface ZbinSymbol {
        readonly index: number;
        readonly name: string;
        readonly nameOffset: bigint;
        readonly section: bigint;
        readonly sectionIndex: number | null;
        readonly sectionType: ZbinSectionType | null;
        readonly offset: bigint;
        readonly size: bigint;
        readonly binding: ZbinBinding;
        readonly module: bigint;
        readonly moduleName: string | null;
        readonly unresolved: boolean;
        readonly fileOffset: bigint;
      }

      export interface ZbinRelocation {
        readonly index: number;
        readonly section: bigint;
        readonly sectionIndex: number;
        readonly sectionType: ZbinSectionType;
        readonly offset: bigint;
        readonly symbol: bigint;
        readonly symbolIndex: number;
        readonly kind: ZbinRelocationKind;
        readonly addend: bigint;
        readonly fileOffset: bigint;
      }

      export interface ZbinObjectInfo {
        readonly strings: readonly ZbinStringEntry[];
        readonly symbols: readonly ZbinSymbol[];
        readonly relocations: readonly ZbinRelocation[];
        readonly exports: readonly ZbinSymbol[];
        readonly imports: readonly ZbinSymbol[];
        readonly unresolved: readonly ZbinSymbol[];
        readonly dependencies: readonly string[];
      }

      export interface ZbinLibraryInfo {
        readonly exports: readonly ZbinSymbol[];
        readonly imports: readonly ZbinSymbol[];
        readonly dependencies: readonly string[];
      }

      export interface ZbinArchiveMember {
        readonly index: number;
        readonly name: string;
        readonly nameLength: bigint;
        readonly nameOffset: bigint;
        readonly objectOffset: bigint;
        readonly objectSize: bigint;
        readonly object: ZbinImage;
      }

      export interface ZbinImage {
        readonly kind: ZbinKind;
        readonly kindName: ZbinKindName;
        readonly header: ZbinHeader;
        readonly sections: readonly ZbinSection[];
        readonly imageBytes: bigint;
        readonly effectiveImageBytes: bigint;
        readonly metadataBytes: bigint;
        readonly sectionFileBytes: bigint;
        readonly sectionMemoryBytes: bigint;
        readonly stackBytes: bigint;
        readonly entry: bigint;
        readonly entrySectionIndex: number | null;
        readonly strings: readonly ZbinStringEntry[];
        readonly symbols: readonly ZbinSymbol[];
        readonly relocations: readonly ZbinRelocation[];
        readonly exports: readonly ZbinSymbol[];
        readonly imports: readonly ZbinSymbol[];
        readonly dependencies: readonly string[];
        readonly object: ZbinObjectInfo | null;
        readonly library: ZbinLibraryInfo | null;
        readonly members: readonly ZbinArchiveMember[];
        readonly objects: readonly ZbinImage[];
      }

/* -------------------------------------------------------------------------- */
/* 2. 字节、UTF-8 与模块名基础                                                */
/* -------------------------------------------------------------------------- */

      function u16At(bytes: Uint8Array, at: number): number {
        return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
      }

      function u64At(bytes: Uint8Array, at: number): bigint {
        let value = 0n;
        for (let index = 7; index >= 0; index -= 1) {
          value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
        }
        return value;
      }

      function zbinKindName(kind: ZbinKind): ZbinKindName {
        if (kind === 1) return "executable";
        if (kind === 2) return "shared";
        if (kind === 3) return "driver";
        if (kind === 4) return "object";
        return "archive";
      }

      function sectionTypeOf(raw: bigint, offset: bigint): ZbinSectionType {
        switch (raw) {
          case 1n: return 1;
          case 2n: return 2;
          case 3n: return 3;
          case 4n: return 4;
          case 5n: return 5;
          case 6n: return 6;
          case 7n: return 7;
          default: return fail("ZBIN_SECTION_TYPE", offset, `unknown section type ${raw.toString()}`, raw);
        }
      }

      function sectionName(type: ZbinSectionType): ZbinSectionName {
        switch (type) {
          case 1: return "CODE";
          case 2: return "RO";
          case 3: return "DATA";
          case 4: return "STR";
          case 5: return "SYM";
          case 6: return "REL";
          case 7: return "MEMBERS";
        }
      }

      function sectionRights(type: ZbinSectionType): bigint {
        if (type === 1) return ZbinExecutableCodeRights;
        if (type === 3) return ZbinDataRights;
        return ZbinReadOnlyRights;
      }

      function sectionAlignmentMin(type: ZbinSectionType): bigint {
        return type === 1 ? 16n : 1n;
      }

      function sectionSizeMultiple(type: ZbinSectionType): bigint {
        return type === 1 ? 16n : 1n;
      }

      function sectionProtection(type: ZbinSectionType): ZbinProtection {
        if (type === 1) return "r-x";
        if (type === 3) return "rw-";
        return "r--";
      }

      function isPowerOfTwo(value: bigint): boolean {
        return value > 0n && (value & (value - 1n)) === 0n;
      }

      export function isModuleName(name: string): boolean {
        if (name.length === 0) return false;
        const segments = name.split(".");
        for (const segment of segments) {
          if (segment.length === 0) return false;
          for (let index = 0; index < segment.length; index += 1) {
            const code = segment.charCodeAt(index);
            const letter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
            const digit = index > 0 && code >= 0x30 && code <= 0x39;
            if (!letter && !digit) return false;
          }
        }
        return true;
      }

      function decodeStrictUtf8(bytes: Uint8Array, baseOffset: bigint, what: string): string {
        const chars: string[] = [];
        let index = 0;
        while (index < bytes.length) {
          const lead = bytes[index] ?? 0;
          const leadOffset = baseOffset + BigInt(index);
          if (lead === 0) {
            fail("ZBIN_UTF8", leadOffset, `${what} contains NUL byte`, 0n);
          }
          if (lead < 0x80) {
            chars.push(String.fromCharCode(lead));
            index += 1;
            continue;
          }
          let need = 0;
          let codePoint = 0;
          let secondMin = 0x80;
          let secondMax = 0xbf;
          if (lead >= 0xc2 && lead <= 0xdf) {
            need = 1;
            codePoint = lead & 0x1f;
          } else if (lead === 0xe0) {
            need = 2;
            codePoint = lead & 0x0f;
            secondMin = 0xa0;
          } else if ((lead >= 0xe1 && lead <= 0xec) || (lead >= 0xee && lead <= 0xef)) {
            need = 2;
            codePoint = lead & 0x0f;
          } else if (lead === 0xed) {
            need = 2;
            codePoint = lead & 0x0f;
            secondMax = 0x9f;
          } else if (lead === 0xf0) {
            need = 3;
            codePoint = lead & 0x07;
            secondMin = 0x90;
          } else if (lead >= 0xf1 && lead <= 0xf3) {
            need = 3;
            codePoint = lead & 0x07;
          } else if (lead === 0xf4) {
            need = 3;
            codePoint = lead & 0x07;
            secondMax = 0x8f;
          } else {
            fail("ZBIN_UTF8", leadOffset, `${what} has invalid UTF-8 lead byte 0x${lead.toString(16)}`, BigInt(lead));
          }
          if (index + need >= bytes.length) {
            fail("ZBIN_UTF8", baseOffset + BigInt(bytes.length), `${what} has truncated UTF-8 sequence`, BigInt(lead));
          }
          const second = bytes[index + 1] ?? 0;
          if (second < secondMin || second > secondMax) {
            fail("ZBIN_UTF8", baseOffset + BigInt(index + 1), `${what} has invalid UTF-8 continuation byte`, BigInt(second));
          }
          codePoint = (codePoint << 6) | (second & 0x3f);
          for (let step = 2; step <= need; step += 1) {
            const next = bytes[index + step] ?? 0;
            if (next < 0x80 || next > 0xbf) {
              fail("ZBIN_UTF8", baseOffset + BigInt(index + step), `${what} has invalid UTF-8 continuation byte`, BigInt(next));
            }
            codePoint = (codePoint << 6) | (next & 0x3f);
          }
          if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
            fail("ZBIN_UTF8", leadOffset, `${what} has non-scalar UTF-8 code point`, BigInt(codePoint));
          }
          chars.push(String.fromCodePoint(codePoint));
          index += need + 1;
        }
        return chars.join("");
      }

/* -------------------------------------------------------------------------- */
/* 3. 段表、STR/SYM/REL 与归档解析                                            */
/* -------------------------------------------------------------------------- */

      interface ParsedStringTable {
        readonly entries: readonly ZbinStringEntry[];
        readonly byOffset: ReadonlyMap<bigint, ZbinStringEntry>;
      }

      function parseStringTable(section: ZbinSection, origin: bigint): ParsedStringTable {
        const bytes = section.bytes;
        const size = BigInt(bytes.length);
        let cursor = 0n;
        let index = 0;
        const entries: ZbinStringEntry[] = [];
        const byOffset = new Map<bigint, ZbinStringEntry>();
        while (cursor < size) {
          const fieldOffset = origin + section.offset + cursor;
          if (size - cursor < 8n) {
            fail("ZBIN_STR_TRUNCATED", fieldOffset, "STR length word is truncated", size - cursor);
          }
          const byteOffset = Number(cursor);
          const length = u64At(bytes, byteOffset);
          if (length === 0n) {
            fail("ZBIN_STR_EMPTY", fieldOffset, "STR name length must be positive", length);
          }
          const dataStart = cursor + 8n;
          if (dataStart > size || length > size - dataStart) {
            fail("ZBIN_STR_TRUNCATED", fieldOffset, `STR name length ${length.toString()} exceeds section`, length);
          }
          const startNumber = Number(dataStart);
          const endNumber = startNumber + Number(length);
          const text = decodeStrictUtf8(bytes.subarray(startNumber, endNumber), origin + section.offset + dataStart, "STR name");
          const entry: ZbinStringEntry = { index, offset: cursor, length, text };
          entries.push(entry);
          byOffset.set(cursor, entry);
          cursor = dataStart + length;
          index += 1;
        }
        return { entries, byOffset };
      }

      function sectionAtIndex(sections: readonly ZbinSection[], raw: bigint): ZbinSection | null {
        if (raw >= BigInt(sections.length)) return null;
        const index = Number(raw);
        return sections[index] ?? null;
      }

      function zbinBinding(raw: bigint, offset: bigint): ZbinBinding {
        if (raw === 0n) return 0;
        if (raw === 1n) return 1;
        if (raw === 2n) return 2;
        return fail("ZBIN_SYM_BINDING", offset, `unknown symbol binding ${raw.toString()}`, raw);
      }

      interface ParsedSymbolTable {
        readonly symbols: readonly ZbinSymbol[];
        readonly exports: readonly ZbinSymbol[];
        readonly imports: readonly ZbinSymbol[];
      }

      function parseSymbolTable(
        kind: ZbinKind,
        section: ZbinSection,
        sections: readonly ZbinSection[],
        strings: ParsedStringTable,
        origin: bigint,
      ): ParsedSymbolTable {
        if (section.fileSize % ZbinSectionEntryBytes !== 0n) {
          fail(
            "ZBIN_SYM_SIZE",
            origin + section.directoryOffset + 16n,
            `SYM size ${section.fileSize.toString()} is not a multiple of 48`,
            section.fileSize,
          );
        }
        const count = Number(section.fileSize / ZbinSectionEntryBytes);
        const symbols: ZbinSymbol[] = [];
        const exports: ZbinSymbol[] = [];
        const imports: ZbinSymbol[] = [];
        const exportNames = new Set<string>();
        for (let index = 0; index < count; index += 1) {
          const recordOffset = index * 48;
          const fileOffset = section.offset + BigInt(recordOffset);
          const field = (delta: bigint): bigint => origin + fileOffset + delta;
          const nameOffset = u64At(section.bytes, recordOffset);
          const sectionRaw = u64At(section.bytes, recordOffset + 8);
          const symbolOffset = u64At(section.bytes, recordOffset + 16);
          const symbolSize = u64At(section.bytes, recordOffset + 24);
          const bindingRaw = u64At(section.bytes, recordOffset + 32);
          const moduleRaw = u64At(section.bytes, recordOffset + 40);
          const nameEntry = strings.byOffset.get(nameOffset);
          if (nameEntry === undefined) {
            fail("ZBIN_SYM_NAME", field(0n), `symbol name offset ${nameOffset.toString()} does not point to STR entry start`, nameOffset);
          }
          const binding = zbinBinding(bindingRaw, field(32n));
          if (binding === 0 || binding === 1) {
            if (moduleRaw !== 0n) {
              fail("ZBIN_SYM_MODULE", field(40n), `definition symbol ${JSON.stringify(nameEntry.text)} must have module 0`, moduleRaw);
            }
            const target = sectionAtIndex(sections, sectionRaw);
            if (target === null) {
              fail("ZBIN_SYM_SECTION", field(8n), `symbol section index ${sectionRaw.toString()} is out of range`, sectionRaw);
            }
            if (target.type !== 1 && target.type !== 2 && target.type !== 3) {
              fail("ZBIN_SYM_SECTION", field(8n), `definition symbol must be in CODE/RO/DATA, got ${target.name}`, sectionRaw);
            }
            if (symbolSize === 0n) {
              fail("ZBIN_SYM_RANGE", field(24n), `definition symbol ${JSON.stringify(nameEntry.text)} size must be positive`, symbolSize);
            }
            const extent = target.memorySize;
            if (symbolOffset > extent || symbolSize > extent - symbolOffset) {
              fail(
                "ZBIN_SYM_RANGE",
                field(16n),
                `definition symbol ${JSON.stringify(nameEntry.text)} range [${symbolOffset.toString()}, ${symbolSize.toString()}) exceeds ${target.name} extent ${extent.toString()}`,
                symbolOffset,
              );
            }
            if (target.type === 1) {
              if (symbolOffset % 16n !== 0n) {
                fail("ZBIN_SYM_ALIGN", field(16n), `CODE symbol offset ${symbolOffset.toString()} must be 16-byte aligned`, symbolOffset);
              }
              if (symbolSize % 16n !== 0n) {
                fail("ZBIN_SYM_ALIGN", field(24n), `CODE symbol size ${symbolSize.toString()} must be a multiple of 16`, symbolSize);
              }
            }
            const symbol: ZbinSymbol = {
              index,
              name: nameEntry.text,
              nameOffset,
              section: sectionRaw,
              sectionIndex: target.index,
              sectionType: target.type,
              offset: symbolOffset,
              size: symbolSize,
              binding,
              module: 0n,
              moduleName: null,
              unresolved: false,
              fileOffset,
            };
            symbols.push(symbol);
            if (binding === 1) {
              if (exportNames.has(nameEntry.text)) {
                fail("ZBIN_SYM_DUPLICATE_EXPORT", field(0n), `duplicate export ${JSON.stringify(nameEntry.text)}`, nameOffset);
              }
              exportNames.add(nameEntry.text);
              exports.push(symbol);
            }
            continue;
          }
          if (sectionRaw !== 0n) {
            fail("ZBIN_SYM_IMPORT", field(8n), `import symbol section must be 0, got ${sectionRaw.toString()}`, sectionRaw);
          }
          if (symbolOffset !== 0n) {
            fail("ZBIN_SYM_IMPORT", field(16n), `import symbol offset must be 0, got ${symbolOffset.toString()}`, symbolOffset);
          }
          if (symbolSize !== 0n) {
            fail("ZBIN_SYM_IMPORT", field(24n), `import symbol size must be 0, got ${symbolSize.toString()}`, symbolSize);
          }
          let moduleName: string | null = null;
          let unresolved = false;
          if (moduleRaw === 0n) {
            if (kind !== 4) {
              fail(
                "ZBIN_SYM_UNRESOLVED",
                field(40n),
                `unresolved strong symbol ${JSON.stringify(nameEntry.text)} is only allowed as a static unresolved item in object kind 4`,
                0n,
              );
            }
            unresolved = true;
          } else {
            const moduleEntry = strings.byOffset.get(moduleRaw - 1n);
            if (moduleEntry === undefined) {
              fail("ZBIN_SYM_MODULE", field(40n), `import module value ${moduleRaw.toString()} does not point to STR entry start`, moduleRaw);
            }
            if (!isModuleName(moduleEntry.text)) {
              fail("ZBIN_MODULE_NAME", field(40n), `invalid module name ${JSON.stringify(moduleEntry.text)}`, moduleRaw);
            }
            moduleName = moduleEntry.text;
          }
          const symbol: ZbinSymbol = {
            index,
            name: nameEntry.text,
            nameOffset,
            section: 0n,
            sectionIndex: null,
            sectionType: null,
            offset: 0n,
            size: 0n,
            binding: 2,
            module: moduleRaw,
            moduleName,
            unresolved,
            fileOffset,
          };
          symbols.push(symbol);
          imports.push(symbol);
        }
        return { symbols, exports, imports };
      }

      function parseRelocationTable(
        section: ZbinSection,
        sections: readonly ZbinSection[],
        symbols: readonly ZbinSymbol[],
        origin: bigint,
      ): readonly ZbinRelocation[] {
        if (section.fileSize % ZbinRelocationEntryBytes !== 0n) {
          fail(
            "ZBIN_REL_SIZE",
            origin + section.directoryOffset + 16n,
            `REL size ${section.fileSize.toString()} is not a multiple of 40`,
            section.fileSize,
          );
        }
        const count = Number(section.fileSize / ZbinRelocationEntryBytes);
        const relocations: ZbinRelocation[] = [];
        let previousSection = -1;
        let previousOffset = 0n;
        let previousEnd = 0n;
        for (let index = 0; index < count; index += 1) {
          const recordOffset = index * 40;
          const fileOffset = section.offset + BigInt(recordOffset);
          const field = (delta: bigint): bigint => origin + fileOffset + delta;
          const sectionRaw = u64At(section.bytes, recordOffset);
          const patchOffset = u64At(section.bytes, recordOffset + 8);
          const symbolRaw = u64At(section.bytes, recordOffset + 16);
          const kindRaw = u64At(section.bytes, recordOffset + 24);
          const addend = BigInt.asIntN(64, u64At(section.bytes, recordOffset + 32));
          let kind: ZbinRelocationKind;
          if (kindRaw === 1n) {
            kind = 1;
          } else if (kindRaw === 2n) {
            kind = 2;
          } else {
            fail("ZBIN_REL_KIND", field(24n), `unknown relocation kind ${kindRaw.toString()}`, kindRaw);
          }
          const target = sectionAtIndex(sections, sectionRaw);
          if (target === null) {
            fail("ZBIN_REL_SECTION", field(0n), `relocation section index ${sectionRaw.toString()} is out of range`, sectionRaw);
          }
          if (target.type !== 1 && target.type !== 2 && target.type !== 3) {
            fail("ZBIN_REL_SECTION", field(0n), `relocation target must be CODE/RO/DATA, got ${target.name}`, sectionRaw);
          }
          if (symbolRaw >= BigInt(symbols.length)) {
            fail("ZBIN_REL_SYMBOL", field(16n), `relocation symbol index ${symbolRaw.toString()} is out of range`, symbolRaw);
          }
          const symbolIndex = Number(symbolRaw);
          if (target.type === 1) {
            if (patchOffset % 16n !== 8n) {
              fail("ZBIN_REL_ALIGN", field(8n), `CODE relocation offset ${patchOffset.toString()} must address the I field (offset % 16 == 8)`, patchOffset);
            }
          } else if (patchOffset % 8n !== 0n) {
            fail("ZBIN_REL_ALIGN", field(8n), `${target.name} relocation offset ${patchOffset.toString()} must be 8-byte aligned`, patchOffset);
          }
          const extent = target.type === 3 ? target.memorySize : target.fileSize;
          const patchEnd = patchOffset + 8n;
          if (patchOffset > extent || patchEnd > extent) {
            fail(
              "ZBIN_REL_RANGE",
              field(8n),
              `relocation patch [${patchOffset.toString()}, ${patchEnd.toString()}) exceeds ${target.name} extent ${extent.toString()}`,
              patchOffset,
            );
          }
          if (previousSection >= 0) {
            if (target.index < previousSection) {
              fail("ZBIN_REL_ORDER", field(0n), `relocations must be sorted by section and offset (section ${String(target.index)} after ${String(previousSection)})`, sectionRaw);
            }
            if (target.index === previousSection) {
              if (patchOffset < previousOffset) {
                fail("ZBIN_REL_ORDER", field(8n), `relocations must be sorted by section and offset (${patchOffset.toString()} after ${previousOffset.toString()})`, patchOffset);
              }
              if (patchOffset < previousEnd) {
                fail(
                  "ZBIN_REL_OVERLAP",
                  field(8n),
                  `relocation patch [${patchOffset.toString()}, ${patchEnd.toString()}) overlaps previous patch ending at ${previousEnd.toString()}`,
                  patchOffset,
                );
              }
            }
          }
          previousSection = target.index;
          previousOffset = patchOffset;
          previousEnd = patchEnd;
          relocations.push({
            index,
            section: sectionRaw,
            sectionIndex: target.index,
            sectionType: target.type,
            offset: patchOffset,
            symbol: symbolRaw,
            symbolIndex,
            kind,
            addend,
            fileOffset,
          });
        }
        return relocations;
      }

      function parseArchiveMembers(
        bytes: Uint8Array,
        baseOffset: bigint,
        depth: number,
      ): readonly ZbinArchiveMember[] {
        const size = BigInt(bytes.length);
        let cursor = 0n;
        let index = 0;
        const members: ZbinArchiveMember[] = [];
        const names = new Set<string>();
        while (cursor < size) {
          if (size - cursor < 8n) {
            fail("ZBIN_ARCHIVE_TRUNCATED", baseOffset + cursor, "archive member name length is truncated", size - cursor);
          }
          const nameLength = u64At(bytes, Number(cursor));
          if (nameLength === 0n) {
            fail("ZBIN_ARCHIVE_NAME", baseOffset + cursor, "archive member name must be non-empty", 0n);
          }
          const nameDataStart = cursor + 8n;
          if (nameDataStart > size || nameLength > size - nameDataStart) {
            fail("ZBIN_ARCHIVE_TRUNCATED", baseOffset + cursor, `archive member name length ${nameLength.toString()} exceeds MEMBERS`, nameLength);
          }
          const nameStart = Number(nameDataStart);
          const nameEnd = nameStart + Number(nameLength);
          const nameBytes = bytes.subarray(nameStart, nameEnd);
          const name = decodeStrictUtf8(nameBytes, baseOffset + nameDataStart, "archive member name");
          const slash = nameBytes.indexOf(0x2f);
          if (slash >= 0) {
            fail("ZBIN_ARCHIVE_NAME", baseOffset + nameDataStart + BigInt(slash), `archive member name ${JSON.stringify(name)} contains '/'`, BigInt(slash));
          }
          if (names.has(name)) {
            fail("ZBIN_ARCHIVE_DUPLICATE", baseOffset + nameDataStart, `duplicate archive member name ${JSON.stringify(name)}`, nameLength);
          }
          names.add(name);
          const objectLengthAt = nameDataStart + nameLength;
          if (size - objectLengthAt < 8n) {
            fail("ZBIN_ARCHIVE_TRUNCATED", baseOffset + objectLengthAt, "archive member object length is truncated", size - objectLengthAt);
          }
          const objectLength = u64At(bytes, Number(objectLengthAt));
          if (objectLength === 0n) {
            fail("ZBIN_ARCHIVE_MEMBER", baseOffset + objectLengthAt, "archive member object length must be positive", 0n);
          }
          const objectStart = objectLengthAt + 8n;
          if (objectLength > size - objectStart) {
            fail("ZBIN_ARCHIVE_TRUNCATED", baseOffset + objectLengthAt, `archive member object length ${objectLength.toString()} exceeds MEMBERS`, objectLength);
          }
          const objectStartNumber = Number(objectStart);
          const objectLengthNumber = Number(objectLength);
          const object = parseZbinCore(
            bytes,
            objectStartNumber,
            objectLengthNumber,
            baseOffset + objectStart,
            depth + 1,
          );
          if (object.kind !== 4) {
            fail("ZBIN_ARCHIVE_MEMBER", baseOffset + objectStart + 6n, `archive member must be a complete kind 4 object, got kind ${String(object.kind)}`, BigInt(object.kind));
          }
          members.push({
            index,
            name,
            nameLength,
            nameOffset: cursor + 8n,
            objectOffset: objectStart,
            objectSize: objectLength,
            object,
          });
          index += 1;
          cursor = objectStart + objectLength;
        }
        if (members.length === 0) {
          fail("ZBIN_ARCHIVE_EMPTY", baseOffset, "archive MEMBERS must contain at least one member", 0n);
        }
        return members;
      }

/* -------------------------------------------------------------------------- */
/* 4. parseZbin 主流程                                                        */
/* -------------------------------------------------------------------------- */

      function parseZbinCore(
        source: Uint8Array,
        viewStart: number,
        viewLength: number,
        origin: bigint,
        depth: number,
      ): ZbinImage {
        if (viewLength < 64) {
          fail(
            "ZBIN_TRUNCATED_HEADER",
            origin + BigInt(viewLength),
            `ZBIN header requires 64 bytes, got ${viewLength.toString()}`,
            BigInt(viewLength),
          );
        }
        const at = (relative: number): number => viewStart + relative;
        if (
          source[at(0)] !== 0x5a
          || source[at(1)] !== 0x42
          || source[at(2)] !== 0x49
          || source[at(3)] !== 0x4e
        ) {
          fail("ZBIN_MAGIC", origin, "magic must be ASCII ZBIN");
        }
        const formatVersion = u16At(source, at(4));
        if (formatVersion !== ZbinFormatVersion) {
          fail("ZBIN_VERSION", origin + 4n, `formatVersion must be 1, got ${formatVersion.toString()}`, BigInt(formatVersion));
        }
        const kindRaw = u16At(source, at(6));
        if (kindRaw < 1 || kindRaw > 5) {
          fail("ZBIN_KIND", origin + 6n, `unknown ZBIN kind ${kindRaw.toString()}`, BigInt(kindRaw));
        }
        const kind: ZbinKind = kindRaw === 1 ? 1 : kindRaw === 2 ? 2 : kindRaw === 3 ? 3 : kindRaw === 4 ? 4 : 5;
        if (depth > 0) {
          if (depth > 1) {
            fail("ZBIN_ARCHIVE_NESTED", origin + 6n, "nested archives are forbidden", BigInt(kind));
          }
          if (kind !== 4) {
            fail("ZBIN_ARCHIVE_MEMBER", origin + 6n, `archive member must be kind 4 object, got kind ${String(kind)}`, BigInt(kind));
          }
        }
        const kindName = zbinKindName(kind);
        const fileBytes = u64At(source, at(8));
        const entry = u64At(source, at(16));
        const directory = u64At(source, at(24));
        const count = u64At(source, at(32));
        const stackBytes = u64At(source, at(40));
        const flags = u64At(source, at(48));
        const reserved = u64At(source, at(56));
        if (fileBytes !== BigInt(viewLength)) {
          if (fileBytes > BigInt(viewLength)) {
            fail(
              "ZBIN_TRUNCATED",
              origin + 8n,
              `fileBytes ${fileBytes.toString()} exceeds actual length ${viewLength.toString()}`,
              fileBytes,
            );
          }
          fail(
            "ZBIN_TRAILING_BYTES",
            origin + 8n,
            `actual length ${viewLength.toString()} exceeds fileBytes ${fileBytes.toString()}`,
            fileBytes,
          );
        }
        if (directory !== ZbinHeaderBytes) {
          fail("ZBIN_DIRECTORY", origin + 24n, `directory must be 64, got ${directory.toString()}`, directory);
        }
        if (count === 0n) {
          fail("ZBIN_COUNT", origin + 32n, "section count must be positive", count);
        }
        if (flags !== 0n) {
          fail("ZBIN_FLAGS", origin + 48n, `flags must be 0, got ${flags.toString()}`, flags);
        }
        if (reserved !== 0n) {
          fail("ZBIN_RESERVED", origin + 56n, `reserved must be 0, got ${reserved.toString()}`, reserved);
        }
        const metadataBytes = ZbinHeaderBytes + count * ZbinDirectoryEntryBytes;
        if (metadataBytes > fileBytes) {
          fail(
            "ZBIN_COUNT",
            origin + 32n,
            `directory end ${metadataBytes.toString()} exceeds fileBytes ${fileBytes.toString()}`,
            count,
          );
        }
        const countNumber = Number(count);
        const sections: ZbinSection[] = [];
        let cursor = metadataBytes;
        let previousType = 0;
        for (let index = 0; index < countNumber; index += 1) {
          const entryRelative = 64 + index * 48;
          const entryOffset = origin + BigInt(entryRelative);
          const fieldBase = at(entryRelative);
          const typeRaw = u64At(source, fieldBase);
          const type = sectionTypeOf(typeRaw, entryOffset);
          if (index > 0) {
            if (type === previousType) {
              fail("ZBIN_SECTION_ORDER", entryOffset, `duplicate section type ${type.toString()}`, typeRaw);
            }
            if (type < previousType) {
              fail("ZBIN_SECTION_ORDER", entryOffset, `section type ${type.toString()} is not strictly ascending after ${previousType.toString()}`, typeRaw);
            }
          }
          const offset = u64At(source, fieldBase + 8);
          const fileSize = u64At(source, fieldBase + 16);
          const memorySize = u64At(source, fieldBase + 24);
          const alignment = u64At(source, fieldBase + 32);
          const rights = u64At(source, fieldBase + 40);
          const expectedRights = sectionRights(type);
          if (rights !== expectedRights) {
            fail(
              "ZBIN_SECTION_RIGHTS",
              entryOffset + 40n,
              `${sectionName(type)} rights must be ${expectedRights.toString()}, got ${rights.toString()}`,
              rights,
            );
          }
          if (!isPowerOfTwo(alignment)) {
            fail("ZBIN_SECTION_ALIGNMENT", entryOffset + 32n, `alignment ${alignment.toString()} must be a positive power of two`, alignment);
          }
          const alignmentMin = sectionAlignmentMin(type);
          if (alignment < alignmentMin) {
            fail(
              "ZBIN_SECTION_ALIGNMENT",
              entryOffset + 32n,
              `${sectionName(type)} alignment must be at least ${alignmentMin.toString()}, got ${alignment.toString()}`,
              alignment,
            );
          }
          if (fileSize === 0n) {
            fail("ZBIN_SECTION_SIZE", entryOffset + 16n, `${sectionName(type)} fileSize must be positive`, fileSize);
          }
          const sizeMultiple = sectionSizeMultiple(type);
          if (fileSize % sizeMultiple !== 0n) {
            fail(
              "ZBIN_SECTION_SIZE",
              entryOffset + 16n,
              `${sectionName(type)} fileSize must be a multiple of ${sizeMultiple.toString()}, got ${fileSize.toString()}`,
              fileSize,
            );
          }
          if (memorySize < fileSize) {
            fail(
              "ZBIN_SECTION_MEMORY",
              entryOffset + 24n,
              `${sectionName(type)} memorySize ${memorySize.toString()} is smaller than fileSize ${fileSize.toString()}`,
              memorySize,
            );
          }
          if (type !== 3 && memorySize !== fileSize) {
            fail(
              "ZBIN_SECTION_MEMORY",
              entryOffset + 24n,
              `only DATA may zero-fill extend; ${sectionName(type)} memorySize ${memorySize.toString()} != fileSize ${fileSize.toString()}`,
              memorySize,
            );
          }
          if (offset < cursor) {
            const reason = index === 0
              ? `first section offset ${offset.toString()} is before directory end ${metadataBytes.toString()}`
              : `section offset ${offset.toString()} overlaps previous section ending at ${cursor.toString()}`;
            fail("ZBIN_SECTION_OFFSET", entryOffset + 8n, reason, offset);
          }
          if (offset % alignment !== 0n) {
            fail(
              "ZBIN_SECTION_ALIGNMENT",
              entryOffset + 8n,
              `section offset ${offset.toString()} is not a multiple of alignment ${alignment.toString()}`,
              offset,
            );
          }
          const end = offset + fileSize;
          if (end > fileBytes) {
            fail(
              "ZBIN_SECTION_OFFSET",
              entryOffset + 8n,
              `section [${offset.toString()}, ${end.toString()}) exceeds fileBytes ${fileBytes.toString()}`,
              offset,
            );
          }
          const gapStart = Number(cursor);
          const gapEnd = Number(offset);
          for (let position = gapStart; position < gapEnd; position += 1) {
            const value = source[at(position)] ?? 0;
            if (value !== 0) {
              fail(
                "ZBIN_SECTION_GAP",
                origin + BigInt(position),
                `non-zero gap byte 0x${value.toString(16)} before ${sectionName(type)} section`,
                BigInt(value),
              );
            }
          }
          const startNumber = Number(offset);
          const endNumber = Number(end);
          const protection = sectionProtection(type);
          const section: ZbinSection = {
            index,
            type,
            name: sectionName(type),
            offset,
            fileSize,
            memorySize,
            alignment,
            rights,
            protection,
            readable: true,
            writable: type === 3,
            executable: type === 1,
            directoryOffset: 64n + BigInt(index * 48),
            bytes: source.slice(viewStart + startNumber, viewStart + endNumber),
          };
          sections.push(section);
          cursor = end;
          previousType = type;
        }
        if (cursor !== fileBytes) {
          fail(
            "ZBIN_TRAILING_BYTES",
            origin + cursor,
            `last section ends at ${cursor.toString()}, fileBytes is ${fileBytes.toString()}`,
            cursor,
          );
        }
        const byType = new Map<ZbinSectionType, ZbinSection>();
        for (const section of sections) {
          byType.set(section.type, section);
        }
        const codeSection = byType.get(1) ?? null;
        const membersSection = byType.get(7) ?? null;
        if (kind === 5) {
          if (membersSection === null || sections.length !== 1) {
            const other = sections.find((section) => section.type !== 7);
            const offset = other !== undefined ? origin + other.directoryOffset : origin + 64n;
            fail(
              "ZBIN_SECTION_REQUIRED",
              offset,
              "archive kind 5 must contain only a single MEMBERS section",
              other !== undefined ? BigInt(other.type) : null,
            );
          }
        } else {
          if (membersSection !== null) {
            fail(
              "ZBIN_SECTION_REQUIRED",
              origin + membersSection.directoryOffset,
              `only archive kind 5 may contain MEMBERS, got kind ${kindName}`,
              7n,
            );
          }
          if (codeSection === null) {
            fail(
              "ZBIN_SECTION_REQUIRED",
              origin + 64n,
              `${kindName} requires a CODE section`,
              BigInt(kind),
            );
          }
        }
        if (kind === 1 || kind === 3) {
          if (stackBytes === 0n || stackBytes % 16n !== 0n) {
            fail(
              "ZBIN_STACK",
              origin + 40n,
              `${kindName} stackBytes must be a positive multiple of 16, got ${stackBytes.toString()}`,
              stackBytes,
            );
          }
          if (entry % 16n !== 0n) {
            fail("ZBIN_ENTRY", origin + 16n, `${kindName} entry must be 16-byte aligned, got ${entry.toString()}`, entry);
          }
          const code = codeSection;
          if (code === null) {
            fail("ZBIN_SECTION_REQUIRED", origin + 64n, `${kindName} requires a CODE section`, BigInt(kind));
          }
          if (entry > code.fileSize || entry + 16n > code.fileSize) {
            fail(
              "ZBIN_ENTRY",
              origin + 16n,
              `${kindName} entry ${entry.toString()} is outside CODE fileSize ${code.fileSize.toString()}`,
              entry,
            );
          }
        } else {
          if (entry !== 0n) {
            fail("ZBIN_ENTRY", origin + 16n, `entry must be 0 for ${kindName}, got ${entry.toString()}`, entry);
          }
          if (stackBytes !== 0n) {
            fail("ZBIN_STACK", origin + 40n, `stackBytes must be 0 for ${kindName}, got ${stackBytes.toString()}`, stackBytes);
          }
        }
        let sectionFileBytes = 0n;
        let sectionMemoryBytes = 0n;
        for (const section of sections) {
          sectionFileBytes += section.fileSize;
          if (sectionFileBytes > ZbinU64Max) {
            fail(
              "ZBIN_SIZE_OVERFLOW",
              origin + section.directoryOffset + 16n,
              `section file bytes sum overflows u64: ${sectionFileBytes.toString()}`,
              sectionFileBytes,
            );
          }
          sectionMemoryBytes += section.memorySize;
          if (sectionMemoryBytes > ZbinU64Max) {
            fail(
              "ZBIN_SIZE_OVERFLOW",
              origin + section.directoryOffset + 24n,
              `section memory bytes sum overflows u64: ${sectionMemoryBytes.toString()}`,
              sectionMemoryBytes,
            );
          }
        }
        let imageBytes = sectionMemoryBytes + stackBytes;
        if (imageBytes > ZbinU64Max) {
          fail(
            "ZBIN_SIZE_OVERFLOW",
            origin + 40n,
            `imageBytes (sections + stack) overflows u64: ${imageBytes.toString()}`,
            imageBytes,
          );
        }
        imageBytes += metadataBytes;
        if (imageBytes > ZbinU64Max) {
          fail(
            "ZBIN_SIZE_OVERFLOW",
            origin + 8n,
            `imageBytes (sections + stack + metadata) overflows u64: ${imageBytes.toString()}`,
            imageBytes,
          );
        }
        let strings: readonly ZbinStringEntry[] = [];
        let symbols: readonly ZbinSymbol[] = [];
        let relocations: readonly ZbinRelocation[] = [];
        let exports: readonly ZbinSymbol[] = [];
        let imports: readonly ZbinSymbol[] = [];
        let dependencies: readonly string[] = [];
        let object: ZbinObjectInfo | null = null;
        let library: ZbinLibraryInfo | null = null;
        let members: readonly ZbinArchiveMember[] = [];
        let objects: readonly ZbinImage[] = [];
        if (kind !== 5) {
          const strSection = byType.get(4) ?? null;
          const symSection = byType.get(5) ?? null;
          const relSection = byType.get(6) ?? null;
          let stringTable: ParsedStringTable = { entries: [], byOffset: new Map<bigint, ZbinStringEntry>() };
          if (strSection !== null) {
            stringTable = parseStringTable(strSection, origin);
          }
          strings = stringTable.entries;
          if (symSection !== null) {
            if (strSection === null) {
              fail("ZBIN_SYM_WITHOUT_STR", origin + symSection.directoryOffset, "SYM requires STR", null);
            }
            const parsedSymbols = parseSymbolTable(kind, symSection, sections, stringTable, origin);
            symbols = parsedSymbols.symbols;
            exports = parsedSymbols.exports;
            imports = parsedSymbols.imports;
          }
          if (relSection !== null) {
            if (symSection === null) {
              fail("ZBIN_REL_WITHOUT_SYM", origin + relSection.directoryOffset, "REL requires SYM", null);
            }
            relocations = parseRelocationTable(relSection, sections, symbols, origin);
          }
          const seenDependencies = new Set<string>();
          const dependencyList: string[] = [];
          for (const symbol of imports) {
            if (symbol.moduleName !== null && !seenDependencies.has(symbol.moduleName)) {
              seenDependencies.add(symbol.moduleName);
              dependencyList.push(symbol.moduleName);
            }
          }
          dependencies = dependencyList;
          if (kind === 2 && (strSection === null || symSection === null || exports.length === 0)) {
            const offset = symSection !== null ? origin + symSection.directoryOffset : origin + 64n;
            fail("ZBIN_SHARED_EXPORTS", offset, "shared library requires an export symbol table", exports.length === 0 ? 0n : null);
          }
          if (kind === 4) {
            object = {
              strings,
              symbols,
              relocations,
              exports,
              imports,
              unresolved: imports.filter((symbol) => symbol.unresolved),
              dependencies,
            };
          }
          if (kind === 2) {
            library = {
              exports,
              imports,
              dependencies,
            };
          }
        } else {
          const section = membersSection;
          if (section === null) {
            fail("ZBIN_SECTION_REQUIRED", origin + 64n, "archive requires MEMBERS section", null);
          }
          members = parseArchiveMembers(section.bytes, origin + section.offset, depth);
          objects = members.map((member) => member.object);
        }
        const header: ZbinHeader = {
          magic: "ZBIN",
          formatVersion: 1,
          kind,
          fileBytes,
          entry,
          directory,
          count,
          stackBytes,
          flags,
          reserved,
        };
        const entrySectionIndex = (kind === 1 || kind === 3) && codeSection !== null ? codeSection.index : null;
        return {
          kind,
          kindName,
          header,
          sections,
          imageBytes,
          effectiveImageBytes: imageBytes,
          metadataBytes,
          sectionFileBytes,
          sectionMemoryBytes,
          stackBytes,
          entry,
          entrySectionIndex,
          strings,
          symbols,
          relocations,
          exports,
          imports,
          dependencies,
          object,
          library,
          members,
          objects,
        };
      }

      /**
       * 严格解析并校验完整 ZBIN 容器。任何错误抛出带 code、offset、value 的
       * ZbinError；不修改 octets。offset 是相对输入起点的字节偏移。
       */
      export function parseZbin(octets: Uint8Array): ZbinImage {
        if (!(octets instanceof Uint8Array)) {
          throw new ZbinError("ZBIN_INPUT", 0n, "parseZbin expects a Uint8Array");
        }
        return parseZbinCore(octets, 0, octets.length, 0n, 0);
      }

/* -------------------------------------------------------------------------- */
/* 5. 事务映射计划 planZbinLoad                                               */
/* -------------------------------------------------------------------------- */

      export interface ZbinSpaceRange {
        readonly start: bigint;
        readonly length: bigint;
        readonly rights?: bigint;
        readonly label?: string;
      }

      export interface ZbinSpaceState {
        readonly mappings?: readonly ZbinSpaceRange[];
        readonly leases?: readonly ZbinSpaceRange[];
      }

      export interface ZbinLibrarySource {
        readonly name: string;
        readonly image: ZbinImage | Uint8Array;
      }

      export interface ZbinAddressSpace {
        readonly start: bigint;
        readonly end: bigint;
      }

      export interface ZbinLoadOptions {
        readonly role?: ZbinLoadRole;
        readonly moduleName?: string;
        readonly pageBytes?: bigint;
        readonly addressSpace?: ZbinAddressSpace;
        readonly space?: ZbinSpaceState;
        readonly memoryLimitBytes?: bigint;
        readonly libraries?: readonly ZbinLibrarySource[];
        readonly allowExecute?: boolean;
      }

      export interface ZbinSectionMapping {
        readonly moduleName: string | null;
        readonly sectionIndex: number;
        readonly sectionType: ZbinSectionType;
        readonly name: ZbinSectionName;
        readonly address: bigint;
        readonly mappedBytes: bigint;
        readonly fileSize: bigint;
        readonly memorySize: bigint;
        readonly zeroFillBytes: bigint;
        readonly alignment: bigint;
        readonly mappingAlignment: bigint;
        readonly pageBytes: bigint;
        readonly rights: bigint;
        readonly protection: ZbinProtection;
        readonly readable: boolean;
        readonly writable: boolean;
        readonly executable: boolean;
        readonly fileOffset: bigint;
        readonly section: ZbinSection;
      }

      export interface ZbinStackGuard {
        readonly address: bigint;
        readonly bytes: bigint;
      }

      export interface ZbinStackMapping {
        readonly address: bigint;
        readonly sizeBytes: bigint;
        readonly mappedBytes: bigint;
        readonly topAddress: bigint;
        readonly rights: bigint;
        readonly protection: "rw-";
        readonly guard: ZbinStackGuard;
      }

      export interface ZbinEntryPlan {
        readonly sectionIndex: number;
        readonly offset: bigint;
        readonly address: bigint;
      }

      export interface ZbinRelocationPatch {
        readonly moduleName: string | null;
        readonly relocationIndex: number;
        readonly sectionIndex: number;
        readonly sectionType: ZbinSectionType;
        readonly offset: bigint;
        readonly address: bigint;
        readonly symbolIndex: number;
        readonly symbolName: string;
        readonly symbolAddress: bigint;
        readonly kind: ZbinRelocationKind;
        readonly addend: bigint;
        readonly value: bigint;
        readonly bytes: Uint8Array;
      }

      export interface ZbinModulePlan {
        readonly moduleName: string | null;
        readonly image: ZbinImage;
        readonly mappings: readonly ZbinSectionMapping[];
        readonly stack: ZbinStackMapping | null;
        readonly entry: ZbinEntryPlan | null;
        readonly relocations: readonly ZbinRelocationPatch[];
      }

      export interface ZbinLoadPlan {
        readonly role: ZbinLoadRole;
        readonly kind: ZbinKind;
        readonly kindName: ZbinKindName;
        readonly pageBytes: bigint;
        readonly imageBytes: bigint;
        readonly totalImageBytes: bigint;
        /** 所有文件支撑段按声明权限只读/可执行映射，绝不产生 W+X 页。 */
        readonly readonlyImage: true;
        readonly totalMappedBytes: bigint;
        readonly totalReservedBytes: bigint;
        readonly main: ZbinModulePlan;
        readonly libraries: readonly ZbinModulePlan[];
        readonly moduleOrder: readonly string[];
        readonly mappings: readonly ZbinSectionMapping[];
        readonly relocations: readonly ZbinRelocationPatch[];
        readonly stack: ZbinStackMapping | null;
        readonly entry: ZbinEntryPlan | null;
      }

      interface NormalizedExistingRange {
        readonly start: bigint;
        readonly end: bigint;
        readonly length: bigint;
        readonly rights: bigint | null;
        readonly label: string;
        readonly kind: "mapping" | "lease";
      }

      interface PlannedReservation {
        readonly start: bigint;
        readonly end: bigint;
        readonly length: bigint;
        readonly rights: bigint | null;
        readonly label: string;
      }

      interface GraphNode {
        readonly name: string | null;
        readonly image: ZbinImage;
        readonly main: boolean;
      }

      interface ModuleDraft {
        readonly node: GraphNode;
        readonly mappings: readonly ZbinSectionMapping[];
        readonly mappingBySection: ReadonlyMap<number, ZbinSectionMapping>;
        readonly stack: ZbinStackMapping | null;
        readonly entry: ZbinEntryPlan | null;
      }

      function normalizeSpaceState(space: ZbinSpaceState | undefined): readonly NormalizedExistingRange[] {
        if (space === undefined) return [];
        const ranges: NormalizedExistingRange[] = [];
        const normalize = (
          source: readonly ZbinSpaceRange[] | undefined,
          kind: "mapping" | "lease",
        ): void => {
          if (source === undefined) return;
          for (let index = 0; index < source.length; index += 1) {
            const range = source[index];
            if (range === undefined) continue;
            const label = range.label ?? `${kind}[${String(index)}]`;
            if (range.start < 0n || range.start >= ZbinU64Limit) {
              fail("ZBIN_EXISTING_STATE", 0n, `${label} start ${range.start.toString()} is outside u64 address space`, range.start);
            }
            if (range.length <= 0n) {
              fail("ZBIN_EXISTING_STATE", 0n, `${label} length ${range.length.toString()} must be positive`, range.length);
            }
            const end = range.start + range.length;
            if (end > ZbinU64Limit) {
              fail("ZBIN_EXISTING_STATE", 0n, `${label} range [${range.start.toString()}, ${end.toString()}) wraps past 2^64`, end);
            }
            let rights: bigint | null = null;
            if (range.rights !== undefined) {
              const value = range.rights;
              if (value <= 0n || (value & ZbinWireRightsMask) !== value || ((value & 2n) !== 0n && (value & 4n) !== 0n)) {
                fail("ZBIN_EXISTING_STATE", 0n, `${label} has invalid rights ${value.toString()}`, value);
              }
              rights = value;
            }
            ranges.push({ start: range.start, end, length: range.length, rights, label, kind });
          }
        };
        normalize(space.mappings, "mapping");
        normalize(space.leases, "lease");
        return ranges;
      }

      function alignUp(value: bigint, alignment: bigint): bigint {
        const remainder = value % alignment;
        return remainder === 0n ? value : value + (alignment - remainder);
      }

      function addChecked(total: bigint, value: bigint, label: string): bigint {
        const next = total + value;
        if (next > ZbinU64Max) {
          fail("ZBIN_SIZE_OVERFLOW", 0n, `${label} overflows u64: ${next.toString()}`, next);
        }
        return next;
      }

      function encodePatchValue(kind: ZbinRelocationKind, value: bigint): Uint8Array {
        const encoded = new Uint8Array(8);
        const bits = kind === 2 ? BigInt.asUintN(64, value) : value;
        for (let index = 0; index < 8; index += 1) {
          encoded[index] = Number((bits >> BigInt(index * 8)) & 0xffn);
        }
        return encoded;
      }

      function validateImageImports(
        image: ZbinImage,
        nodes: ReadonlyMap<string, GraphNode>,
        label: string,
      ): void {
        for (const symbol of image.imports) {
          if (symbol.moduleName === null) {
            fail("ZBIN_UNRESOLVED_SYMBOL", symbol.fileOffset, `${label}: unresolved strong symbol ${JSON.stringify(symbol.name)}`, null);
          }
          const provider = nodes.get(symbol.moduleName);
          if (provider === undefined) {
            fail(
              "ZBIN_MISSING_DEPENDENCY",
              symbol.fileOffset,
              `${label}: missing dependency module ${JSON.stringify(symbol.moduleName)} for symbol ${JSON.stringify(symbol.name)}`,
              null,
            );
          }
          const exported = provider.image.exports.some((candidate) => candidate.name === symbol.name);
          if (!exported) {
            fail(
              "ZBIN_UNRESOLVED_SYMBOL",
              symbol.fileOffset,
              `${label}: module ${JSON.stringify(symbol.moduleName)} does not export ${JSON.stringify(symbol.name)}`,
              null,
            );
          }
        }
      }

      function imageDependencies(image: ZbinImage): readonly string[] {
        const seen = new Set<string>();
        const result: string[] = [];
        for (const symbol of image.imports) {
          if (symbol.moduleName !== null && !seen.has(symbol.moduleName)) {
            seen.add(symbol.moduleName);
            result.push(symbol.moduleName);
          }
        }
        return result;
      }

      /**
       * 为可装入映像生成事务性映射计划。传入 raw 字节时先严格解析；传入已解析
       * 映像时只读。校验顺序：角色/权限、依赖闭包与导出、各模块段与栈分配、
       * 已有 mapping/lease 冲突、合计内存、全部重定位值与溢出。失败抛 ZbinError，
       * 不返回部分计划，也不修改 octets / ZbinImage / options / existing state。
       */
      export function planZbinLoad(
        input: ZbinImage | Uint8Array,
        options: ZbinLoadOptions = {},
      ): ZbinLoadPlan {
        return planModules(input, options);
      }

      /** Only the new closure is relocated. Published providers retain their
       * original addresses, even if their writable sections have changed. */
      export function planZbinAppend(
        input: ZbinImage, options: ZbinLoadOptions, resident: readonly ZbinModulePlan[],
      ): ZbinLoadPlan {
        return planModules(input, { ...options, role: "library" }, resident);
      }

      function planModules(
        input: ZbinImage | Uint8Array, options: ZbinLoadOptions, resident?: readonly ZbinModulePlan[],
      ): ZbinLoadPlan {
        const image = input instanceof Uint8Array ? parseZbin(input) : input;
        const role: ZbinLoadRole = options.role ?? "exec";
        const pageBytes = options.pageBytes ?? ZbinDefaultPageBytes;
        if (!isPowerOfTwo(pageBytes) || pageBytes > ZbinU64Max) {
          fail("ZBIN_PAGE", 0n, `pageBytes must be a positive power of two, got ${pageBytes.toString()}`, pageBytes);
        }
        const addressSpace = options.addressSpace ?? { start: 0n, end: ZbinU64Limit };
        if (addressSpace.start < 0n || addressSpace.end > ZbinU64Limit || addressSpace.start >= addressSpace.end) {
          fail(
            "ZBIN_ADDRESS",
            0n,
            `addressSpace [${addressSpace.start.toString()}, ${addressSpace.end.toString()}) is invalid`,
            addressSpace.end,
          );
        }
        if (options.memoryLimitBytes !== undefined && options.memoryLimitBytes < 0n) {
          fail("ZBIN_MEMORY_LIMIT", 0n, `memoryLimitBytes must be non-negative, got ${options.memoryLimitBytes.toString()}`, options.memoryLimitBytes);
        }
        if (options.moduleName !== undefined && !isModuleName(options.moduleName)) {
          fail("ZBIN_MODULE_NAME", 0n, `invalid moduleName ${JSON.stringify(options.moduleName)}`, null);
        }
        const allowExecute = options.allowExecute ?? true;
        if (!allowExecute) {
          fail("ZBIN_PERMISSION", 0n, "executable mappings are not permitted by options", ZbinExecutableCodeRights);
        }
        if (role === "exec") {
          if (image.kind === 3) {
            fail("ZBIN_ROLE", 0n, "ordinary exec must reject driver kind 3", 3n);
          }
          if (image.kind === 2) {
            fail("ZBIN_ROLE", 0n, "shared library kind 2 cannot be a startup entry", 2n);
          }
          if (image.kind !== 1) {
            fail("ZBIN_NOT_LOADABLE", 0n, `${image.kindName} kind ${String(image.kind)} is not directly loadable`, BigInt(image.kind));
          }
        } else if (role === "driver") {
          if (image.kind !== 3) {
            if (image.kind === 1 || image.kind === 2) {
              fail("ZBIN_ROLE", 0n, `driver role requires driver kind 3, got ${image.kindName} kind ${String(image.kind)}`, BigInt(image.kind));
            }
            fail("ZBIN_NOT_LOADABLE", 0n, `${image.kindName} kind ${String(image.kind)} is not directly loadable`, BigInt(image.kind));
          }
        } else {
          if (image.kind !== 2) {
            if (image.kind === 1 || image.kind === 3) {
              fail("ZBIN_ROLE", 0n, `library role requires shared kind 2, got ${image.kindName} kind ${String(image.kind)}`, BigInt(image.kind));
            }
            fail("ZBIN_NOT_LOADABLE", 0n, `${image.kindName} kind ${String(image.kind)} is not directly loadable`, BigInt(image.kind));
          }
          if (options.moduleName === undefined) {
            fail("ZBIN_MODULE_NAME", 0n, "library role requires options.moduleName", null);
          }
        }
        const mainModuleName: string | null = role === "library" ? (options.moduleName ?? null) : null;
        if (role === "library" && mainModuleName === null) {
          fail("ZBIN_MODULE_NAME", 0n, "library role requires options.moduleName", null);
        }
        const existing = normalizeSpaceState(options.space);
        const libraryNodes = new Map<string, GraphNode>();
        const librarySources = options.libraries ?? [];
        for (const source of librarySources) {
          if (!isModuleName(source.name)) {
            fail("ZBIN_MODULE_NAME", 0n, `invalid library module name ${JSON.stringify(source.name)}`, null);
          }
          if (libraryNodes.has(source.name)) {
            fail("ZBIN_AMBIGUOUS_MODULE", 0n, `duplicate library module ${JSON.stringify(source.name)}`, null);
          }
          const libraryImage = source.image instanceof Uint8Array ? parseZbin(source.image) : source.image;
          if (libraryImage.kind !== 2) {
            fail(
              "ZBIN_NOT_SHARED_MODULE",
              0n,
              `library ${JSON.stringify(source.name)} must be shared kind 2, got ${libraryImage.kindName} kind ${String(libraryImage.kind)}`,
              BigInt(libraryImage.kind),
            );
          }
          libraryNodes.set(source.name, { name: source.name, image: libraryImage, main: false });
        }
        const nodes = new Map<string, GraphNode>(libraryNodes);
        const mainNode: GraphNode = { name: mainModuleName, image, main: true };
        if (mainModuleName !== null) {
          if (nodes.has(mainModuleName)) {
            fail("ZBIN_AMBIGUOUS_MODULE", 0n, `library source duplicates main module ${JSON.stringify(mainModuleName)}`, null);
          }
          nodes.set(mainModuleName, mainNode);
        }
        const orderedLibraries: GraphNode[] = [];
        const states = new Map<string, 1 | 2>();
        const exportAddresses = new Map<string, Map<string, bigint>>();
        for (const provider of resident ?? []) {
          const name = provider.moduleName;
          if (name === null || nodes.has(name) || provider.image.kind !== 2) {
            fail("ZBIN_AMBIGUOUS_MODULE", 0n, "invalid or duplicate resident module", null);
          }
          nodes.set(name, { name, image: provider.image, main: false });
          states.set(name, 2);
          const addresses = new Map<string, bigint>();
          for (const symbol of provider.image.exports) {
            const section = provider.mappings.find(m => m.sectionIndex === symbol.sectionIndex);
            if (section === undefined) fail("ZBIN_SYM_SECTION", symbol.fileOffset, "missing resident export mapping", null);
            addresses.set(symbol.name, section.address + symbol.offset);
          }
          exportAddresses.set(name, addresses);
        }
        const stackNames: string[] = [];
        const visit = (name: string): void => {
          const state = states.get(name);
          if (state === 2) return;
          if (state === 1) {
            const cycleStart = stackNames.indexOf(name);
            const path = [...stackNames.slice(cycleStart), name].join(" -> ");
            fail("ZBIN_DEPENDENCY_CYCLE", 0n, `dependency cycle: ${path}`, null);
          }
          const node = nodes.get(name);
          if (node === undefined) {
            fail("ZBIN_MISSING_DEPENDENCY", 0n, `missing library module ${JSON.stringify(name)}`, null);
          }
          states.set(name, 1);
          stackNames.push(name);
          const dependencies = imageDependencies(node.image);
          for (const dependency of dependencies) {
            const provider = nodes.get(dependency);
            if (provider === undefined) {
              const first = node.image.imports.find((symbol) => symbol.moduleName === dependency);
              fail(
                "ZBIN_MISSING_DEPENDENCY",
                first?.fileOffset ?? 0n,
                `${name}: missing dependency module ${JSON.stringify(dependency)}`,
                null,
              );
            }
            visit(dependency);
          }
          validateImageImports(node.image, nodes, name);
          stackNames.pop();
          states.set(name, 2);
          orderedLibraries.push(node);
        };
        if (mainModuleName !== null) {
          visit(mainModuleName);
        } else {
          for (const dependency of imageDependencies(image)) {
            if (!nodes.has(dependency)) {
              const first = image.imports.find((symbol) => symbol.moduleName === dependency);
              fail(
                "ZBIN_MISSING_DEPENDENCY",
                first?.fileOffset ?? 0n,
                `main: missing dependency module ${JSON.stringify(dependency)}`,
                null,
              );
            }
            visit(dependency);
          }
          validateImageImports(image, nodes, "main");
        }
        const dependencyNodes = orderedLibraries.filter((node) => !node.main);
        if (resident !== undefined && dependencyNodes.length !== libraryNodes.size) {
          fail("ZBIN_AMBIGUOUS_MODULE", 0n, "staged library outside the requested closure", null);
        }
        const occupied = resident !== undefined ? [...existing].sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0) : [];
        const modulesToPlan: GraphNode[] = [mainNode, ...dependencyNodes];
        let cursor = addressSpace.start;
        const reservations: PlannedReservation[] = [];
        const drafts: ModuleDraft[] = [];
        let totalMappedBytes = 0n;
        let totalGuardBytes = 0n;
        for (const node of modulesToPlan) {
          const moduleImage = node.image;
          const mappings: ZbinSectionMapping[] = [];
          const mappingBySection = new Map<number, ZbinSectionMapping>();
          for (const section of moduleImage.sections) {
            const mappedBytes = alignUp(section.memorySize, pageBytes);
            if (mappedBytes > ZbinU64Max) {
              fail(
                "ZBIN_SIZE_OVERFLOW",
                0n,
                `${node.name ?? "main"} ${section.name} page-rounded size ${mappedBytes.toString()} overflows u64`,
                mappedBytes,
              );
            }
            const mappingAlignment = section.alignment > pageBytes ? section.alignment : pageBytes;
            let address = alignUp(cursor, mappingAlignment);
            for (const range of occupied) {
              if (address + mappedBytes <= range.start) break;
              if (address < range.end) address = alignUp(range.end, mappingAlignment);
            }
            if (address >= addressSpace.end) {
              fail(
                "ZBIN_ADDRESS",
                0n,
                `${node.name ?? "main"} ${section.name} address ${address.toString()} is outside [${addressSpace.start.toString()}, ${addressSpace.end.toString()})`,
                address,
              );
            }
            const end = address + mappedBytes;
            if (end > addressSpace.end) {
              fail(
                "ZBIN_ADDRESS",
                0n,
                `${node.name ?? "main"} ${section.name} mapping [${address.toString()}, ${end.toString()}) exceeds address space end ${addressSpace.end.toString()}`,
                end,
              );
            }
            cursor = end;
            const mapping: ZbinSectionMapping = {
              moduleName: node.name,
              sectionIndex: section.index,
              sectionType: section.type,
              name: section.name,
              address,
              mappedBytes,
              fileSize: section.fileSize,
              memorySize: section.memorySize,
              zeroFillBytes: section.memorySize - section.fileSize,
              alignment: section.alignment,
              mappingAlignment,
              pageBytes,
              rights: section.rights,
              protection: section.protection,
              readable: section.readable,
              writable: section.writable,
              executable: section.executable,
              fileOffset: section.offset,
              section,
            };
            mappings.push(mapping);
            mappingBySection.set(section.index, mapping);
            reservations.push({
              start: address,
              end,
              length: mappedBytes,
              rights: section.rights,
              label: `${node.name ?? "main"}:${section.name}`,
            });
            totalMappedBytes = addChecked(totalMappedBytes, mappedBytes, `total mapped bytes for ${node.name ?? "main"}:${section.name}`);
          }
          let stack: ZbinStackMapping | null = null;
          if (!node.main) {
            if (moduleImage.stackBytes !== 0n) {
              fail("ZBIN_STACK", 0n, `library ${JSON.stringify(node.name ?? "")} must not carry stackBytes`, moduleImage.stackBytes);
            }
          } else if (moduleImage.kind === 1 || moduleImage.kind === 3) {
            const stackLogical = moduleImage.stackBytes;
            if (stackLogical === 0n || stackLogical % 16n !== 0n) {
              fail("ZBIN_STACK", 0n, `invalid stackBytes ${stackLogical.toString()}`, stackLogical);
            }
            const stackMapped = alignUp(stackLogical, pageBytes);
            if (stackMapped > ZbinU64Max) {
              fail("ZBIN_SIZE_OVERFLOW", 0n, `page-rounded stack size ${stackMapped.toString()} overflows u64`, stackMapped);
            }
            const stackAlignment = pageBytes >= 16n ? pageBytes : 16n;
            const guardAddress = alignUp(cursor, pageBytes);
            if (guardAddress >= addressSpace.end) {
              fail("ZBIN_ADDRESS", 0n, `stack guard address ${guardAddress.toString()} is outside address space`, guardAddress);
            }
            const guardEnd = guardAddress + pageBytes;
            if (guardEnd > addressSpace.end) {
              fail("ZBIN_ADDRESS", 0n, `stack guard [${guardAddress.toString()}, ${guardEnd.toString()}) exceeds address space`, guardEnd);
            }
            const stackAddress = alignUp(guardEnd, stackAlignment);
            if (stackAddress >= addressSpace.end) {
              fail("ZBIN_ADDRESS", 0n, `stack address ${stackAddress.toString()} is outside address space`, stackAddress);
            }
            const stackEnd = stackAddress + stackMapped;
            if (stackEnd > addressSpace.end) {
              fail("ZBIN_ADDRESS", 0n, `stack mapping [${stackAddress.toString()}, ${stackEnd.toString()}) exceeds address space`, stackEnd);
            }
            cursor = stackEnd;
            stack = {
              address: stackAddress,
              sizeBytes: stackLogical,
              mappedBytes: stackMapped,
              topAddress: stackEnd,
              rights: ZbinDataRights,
              protection: "rw-",
              guard: { address: guardAddress, bytes: pageBytes },
            };
            reservations.push({
              start: guardAddress,
              end: guardEnd,
              length: pageBytes,
              rights: null,
              label: `${node.name ?? "main"}:stack-guard`,
            });
            reservations.push({
              start: stackAddress,
              end: stackEnd,
              length: stackMapped,
              rights: ZbinDataRights,
              label: `${node.name ?? "main"}:stack`,
            });
            totalMappedBytes = addChecked(totalMappedBytes, stackMapped, "total mapped stack bytes");
            totalGuardBytes = addChecked(totalGuardBytes, pageBytes, "total guard reservation bytes");
          }
          let entry: ZbinEntryPlan | null = null;
          if (node.main && (moduleImage.kind === 1 || moduleImage.kind === 3)) {
            const code = moduleImage.sections.find((section) => section.type === 1);
            if (code === undefined) {
              fail("ZBIN_SECTION_REQUIRED", 0n, "executable/driver requires CODE", null);
            }
            const codeMapping = mappingBySection.get(code.index);
            if (codeMapping === undefined) {
              fail("ZBIN_SECTION_REQUIRED", 0n, "CODE section has no mapping plan", null);
            }
            const entryAddress = codeMapping.address + moduleImage.entry;
            if (entryAddress >= ZbinU64Limit || entryAddress < codeMapping.address) {
              fail("ZBIN_ADDRESS", 0n, `entry address ${entryAddress.toString()} overflows u64`, entryAddress);
            }
            entry = { sectionIndex: code.index, offset: moduleImage.entry, address: entryAddress };
          }
          const draft: ModuleDraft = { node, mappings, mappingBySection, stack, entry };
          drafts.push(draft);
        }
        for (const reservation of reservations) {
          for (const range of existing) {
            if (reservation.start < range.end && range.start < reservation.end) {
              if (
                range.kind === "mapping"
                && range.rights !== null
                && reservation.rights !== null
                && range.start === reservation.start
                && range.length === reservation.length
                && range.rights !== reservation.rights
              ) {
                fail(
                  "ZBIN_PERMISSION_CONFLICT",
                  0n,
                  `${reservation.label} rights ${reservation.rights.toString()} conflict with existing ${range.label} rights ${range.rights.toString()}`,
                  reservation.rights,
                );
              }
              fail(
                "ZBIN_TARGET_CONFLICT",
                0n,
                `${reservation.label} [${reservation.start.toString()}, ${reservation.end.toString()}) overlaps existing ${range.kind} ${range.label} [${range.start.toString()}, ${range.end.toString()})`,
                reservation.start,
              );
            }
          }
        }
        if (options.memoryLimitBytes !== undefined && totalMappedBytes > options.memoryLimitBytes) {
          fail(
            "ZBIN_MEMORY_LIMIT",
            0n,
            `total mapped bytes ${totalMappedBytes.toString()} exceed memory limit ${options.memoryLimitBytes.toString()}`,
            totalMappedBytes,
          );
        }
        const totalReservedBytes = addChecked(totalMappedBytes, totalGuardBytes, "total reserved bytes");
        let totalImageBytes = 0n;
        for (const node of modulesToPlan) {
          totalImageBytes = addChecked(totalImageBytes, node.image.imageBytes, `total imageBytes for ${node.name ?? "main"}`);
        }
        for (const draft of drafts) {
          const addresses = new Map<string, bigint>();
          for (const symbol of draft.node.image.exports) {
            if (symbol.sectionIndex === null) continue;
            const mapping = draft.mappingBySection.get(symbol.sectionIndex);
            if (mapping === undefined) {
              fail("ZBIN_SYM_SECTION", symbol.fileOffset, `export ${JSON.stringify(symbol.name)} has no mapping`, null);
            }
            const address = mapping.address + symbol.offset;
            if (address >= ZbinU64Limit) {
              fail("ZBIN_ADDRESS", symbol.fileOffset, `export ${JSON.stringify(symbol.name)} address overflows u64`, address);
            }
            if (addresses.has(symbol.name)) {
              fail("ZBIN_SYM_DUPLICATE_EXPORT", symbol.fileOffset, `duplicate export ${JSON.stringify(symbol.name)}`, null);
            }
            addresses.set(symbol.name, address);
          }
          if (draft.node.name !== null) {
            exportAddresses.set(draft.node.name, addresses);
          }
        }
        const modulePlans: ZbinModulePlan[] = [];
        const globalRelocations: ZbinRelocationPatch[] = [];
        for (const draft of drafts) {
          const moduleImage = draft.node.image;
          const patches: ZbinRelocationPatch[] = [];
          for (const relocation of moduleImage.relocations) {
            const targetMapping = draft.mappingBySection.get(relocation.sectionIndex);
            if (targetMapping === undefined) {
              fail("ZBIN_REL_SECTION", relocation.fileOffset, "relocation target section has no mapping", null);
            }
            const patchAddress = targetMapping.address + relocation.offset;
            const patchEnd = patchAddress + 8n;
            if (patchEnd > targetMapping.address + targetMapping.memorySize || patchEnd > ZbinU64Limit) {
              fail(
                "ZBIN_REL_RANGE",
                relocation.fileOffset + 8n,
                `relocation patch [${patchAddress.toString()}, ${patchEnd.toString()}) outside mapped section`,
                patchAddress,
              );
            }
            const symbol = moduleImage.symbols[relocation.symbolIndex];
            if (symbol === undefined) {
              fail("ZBIN_REL_SYMBOL", relocation.fileOffset + 16n, "relocation symbol index out of range", BigInt(relocation.symbolIndex));
            }
            let symbolAddress: bigint;
            if (symbol.binding === 2) {
              if (symbol.moduleName === null) {
                fail("ZBIN_UNRESOLVED_SYMBOL", symbol.fileOffset, `relocation references unresolved symbol ${JSON.stringify(symbol.name)}`, null);
              }
              const exportedAddress = exportAddresses.get(symbol.moduleName)?.get(symbol.name);
              if (exportedAddress === undefined) {
                fail(
                  "ZBIN_UNRESOLVED_SYMBOL",
                  symbol.fileOffset,
                  `relocation unresolved symbol ${JSON.stringify(symbol.name)} in module ${JSON.stringify(symbol.moduleName)}`,
                  null,
                );
              }
              symbolAddress = exportedAddress;
            } else {
              if (symbol.sectionIndex === null) {
                fail("ZBIN_SYM_SECTION", symbol.fileOffset, `symbol ${JSON.stringify(symbol.name)} has no section`, null);
              }
              const symbolMapping = draft.mappingBySection.get(symbol.sectionIndex);
              if (symbolMapping === undefined) {
                fail("ZBIN_SYM_SECTION", symbol.fileOffset, `symbol ${JSON.stringify(symbol.name)} has no mapping`, null);
              }
              symbolAddress = symbolMapping.address + symbol.offset;
              if (symbolAddress >= ZbinU64Limit) {
                fail("ZBIN_ADDRESS", symbol.fileOffset, `symbol ${JSON.stringify(symbol.name)} address overflows u64`, symbolAddress);
              }
            }
            let value: bigint;
            if (relocation.kind === 1) {
              value = symbolAddress + relocation.addend;
              if (value < 0n || value > ZbinU64Max) {
                fail(
                  "ZBIN_RELOCATION_OVERFLOW",
                  relocation.fileOffset + 32n,
                  `kind 1 relocation overflow: ${symbolAddress.toString()} + ${relocation.addend.toString()} = ${value.toString()}`,
                  value,
                );
              }
            } else {
              value = symbolAddress + relocation.addend - patchEnd;
              if (value < ZbinI64Min || value > ZbinI64Max) {
                fail(
                  "ZBIN_RELOCATION_OVERFLOW",
                  relocation.fileOffset + 32n,
                  `kind 2 relocation overflow: ${symbolAddress.toString()} + ${relocation.addend.toString()} - ${patchEnd.toString()} = ${value.toString()}`,
                  value,
                );
              }
            }
            const patch: ZbinRelocationPatch = {
              moduleName: draft.node.name,
              relocationIndex: relocation.index,
              sectionIndex: relocation.sectionIndex,
              sectionType: relocation.sectionType,
              offset: relocation.offset,
              address: patchAddress,
              symbolIndex: relocation.symbolIndex,
              symbolName: symbol.name,
              symbolAddress,
              kind: relocation.kind,
              addend: relocation.addend,
              value,
              bytes: encodePatchValue(relocation.kind, value),
            };
            patches.push(patch);
            globalRelocations.push(patch);
          }
          modulePlans.push({
            moduleName: draft.node.name,
            image: moduleImage,
            mappings: draft.mappings,
            stack: draft.stack,
            entry: draft.entry,
            relocations: patches,
          });
        }
        const mainPlan = modulePlans[0];
        if (mainPlan === undefined) {
          fail("ZBIN_NOT_LOADABLE", 0n, "plan produced no main module", null);
        }
        const libraryPlans = modulePlans.slice(1);
        const mappings: ZbinSectionMapping[] = [];
        for (const modulePlan of modulePlans) {
          for (const mapping of modulePlan.mappings) {
            mappings.push(mapping);
          }
        }
        const moduleOrder: string[] = [];
        for (const draft of drafts) {
          if (draft.node.name !== null) moduleOrder.push(draft.node.name);
        }
        for (const mapping of mappings) {
          if ((mapping.rights & 2n) !== 0n && (mapping.rights & 4n) !== 0n) {
            fail("ZBIN_PERMISSION", 0n, `${mapping.moduleName ?? "main"}:${mapping.name} must never be writable and executable`, mapping.rights);
          }
          if ((mapping.sectionType === 1 || mapping.sectionType === 2) && mapping.writable) {
            fail("ZBIN_PERMISSION", 0n, `${mapping.moduleName ?? "main"}:${mapping.name} file-backed image section must be mapped read-only`, mapping.rights);
          }
        }
        return {
          role,
          kind: mainPlan.image.kind,
          kindName: mainPlan.image.kindName,
          pageBytes,
          imageBytes: mainPlan.image.imageBytes,
          totalImageBytes,
          readonlyImage: true,
          totalMappedBytes,
          totalReservedBytes,
          main: mainPlan,
          libraries: libraryPlans,
          moduleOrder,
          mappings,
          relocations: globalRelocations,
          stack: mainPlan.stack,
          entry: mainPlan.entry,
        };
      }
    }
  }
}
