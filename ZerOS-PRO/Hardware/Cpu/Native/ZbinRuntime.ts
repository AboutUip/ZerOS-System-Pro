/**
 * @module ZerOS.Hardware.Cpu.ZbinRuntime
 * @description ZBIN 运行时装入核心：ImageContract/ZbinImage 规划到 ZCP3 可执行映像的原子安装
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 桥接 ImageContract.inspectImage（内容键解析缓存）、ZbinImage.planZbinLoad/
 * applyZbinLoadPlan 事务映射计划与 Zcp3Core 执行器。把 ZBIN CODE/RO/DATA/STR/SYM/REL
 * 按规划映射装入新的 Zcp3Memory，只读映像段不可写、可执行段只读可执行、栈映射
 * 可读写且守卫页不映射；重定位补丁在映像冻结前写入。装载/换库全部先在候选状态
 * 构建，任何解析、规划、目标冲突、空间冲突、重定位或分配失败都保持旧安装与旧库
 * 不变。主模块与库均按内容键缓存解析结果。非 ZBIN 遗留映像（ZNB1/ZPB1/ZZAP）
 * 仍由 ImageContract 校验并由既有 CPU 路径执行；本模块的 ZCP3 执行入口明确拒绝
 * 它们而不是误当 ZBIN 运行。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入、常量、错误与接口
 *   2. 选项与结构辅助
 *   3. 映像、重定位、映射与核心实例构建
 *   4. ZbinRuntime 事务安装与缓存
 */

import { ZerOS as ContractRoot } from "./ImageContract";
import type { ZerOS as ZbinRoot } from "./ZbinImage";
import { ZerOS as CoreRoot } from "./Zcp3Core";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      /* -------------------------------------------------------------------- */
      /* 1. 导入、常量、错误与接口                                            */
      /* -------------------------------------------------------------------- */

      type ImageInspection = ContractRoot.Hardware.Cpu.ImageInspection;
      type ImageParseCache = ContractRoot.Hardware.Cpu.ImageParseCache;
      type ImageParseCacheStats = ContractRoot.Hardware.Cpu.ImageParseCacheStats;
      type ImageRole = ContractRoot.Hardware.Cpu.ImageRole;
      type ImageValidationOptions = ContractRoot.Hardware.Cpu.ImageValidationOptions;
      type ZbinImage = ZbinRoot.Hardware.Cpu.ZbinImage;
      type ZbinLoadPlan = ZbinRoot.Hardware.Cpu.ZbinLoadPlan;
      type ZbinLibrarySource = ZbinRoot.Hardware.Cpu.ZbinLibrarySource;
      type ZbinSpaceState = ZbinRoot.Hardware.Cpu.ZbinSpaceState;
      type ZbinAddressSpace = ZbinRoot.Hardware.Cpu.ZbinAddressSpace;
      type ZbinSectionMapping = ZbinRoot.Hardware.Cpu.ZbinSectionMapping;
      type ZbinModulePlan = ZbinRoot.Hardware.Cpu.ZbinModulePlan;
      type Zcp3Core = CoreRoot.Hardware.Cpu.Zcp3Core;
      type Zcp3Memory = CoreRoot.Hardware.Cpu.Zcp3Memory;
      type Zcp3SourceSite = CoreRoot.Hardware.Cpu.Zcp3SourceSite;
      type Zcp3RunHooks = CoreRoot.Hardware.Cpu.Zcp3RunHooks;
      type Zcp3RunResult = CoreRoot.Hardware.Cpu.Zcp3RunResult;
      type Zcp3MemoryMapping = CoreRoot.Hardware.Cpu.Zcp3MemoryMapping;
      type Zcp3Platform = CoreRoot.Hardware.Cpu.Zcp3Platform;

      const inspectImage = ContractRoot.Hardware.Cpu.inspectImage;
      const ImageContractErrorClass = ContractRoot.Hardware.Cpu.ImageContractError;
      const createImageParseCache = ContractRoot.Hardware.Cpu.createImageParseCache;
      const applyZbinLoadPlan = ContractRoot.Hardware.Cpu.applyZbinLoadPlan;
      /* ZCP3 opcode execution (including f32op/f128op extension opcodes) is owned by
         Zcp3Core; ZbinRuntime has no separate opcode whitelist and only maps sections. */
      const Zcp3CoreClass = CoreRoot.Hardware.Cpu.Zcp3Core;
      const Zcp3MemoryClass = CoreRoot.Hardware.Cpu.Zcp3Memory;

      export type ZbinRuntimeErrorCode =
        | "ZBIN_RUNTIME_FORMAT"
        | "ZBIN_RUNTIME_LIBRARY"
        | "ZBIN_RUNTIME_ALLOC"
        | "ZBIN_RUNTIME_RELOCATION"
        | "ZBIN_RUNTIME_STATE";

      export class ZbinRuntimeError extends Error {
        readonly code: ZbinRuntimeErrorCode;

        constructor(code: ZbinRuntimeErrorCode, message: string) {
          super(`${code}: ${message}`);
          this.name = "ZbinRuntimeError";
          this.code = code;
        }
      }

      export interface ZbinRuntimeOptions {
        readonly cacheEntries?: number;
        readonly cacheBytes?: number;
        readonly parseCache?: ImageParseCache;
        readonly maxEffectiveImageBytes?: bigint;
        readonly pageBytes?: bigint;
        readonly addressSpace?: ZbinAddressSpace;
        readonly space?: ZbinSpaceState;
        readonly memoryLimitBytes?: bigint;
        readonly blockBytes?: bigint;
        readonly vectors?: bigint;
        readonly platform?: Zcp3Platform;
        /** Extra RAM mappings (for example the guest legacy alloc arena). */
        readonly extraMappings?: readonly Zcp3MemoryMapping[];
      }

      export interface ZbinRuntimeLibraryInput {
        readonly name: string;
        readonly bytes: Uint8Array;
      }

      export interface ZbinLoadExecutableOptions {
        readonly role?: "exec" | "driver";
        readonly supervisor?: boolean;
        readonly pageBytes?: bigint;
        readonly addressSpace?: ZbinAddressSpace;
        readonly space?: ZbinSpaceState;
        readonly memoryLimitBytes?: bigint;
        readonly sourceSites?: readonly Zcp3SourceSite[];
        readonly sourceFile?: string;
        readonly libraries?: readonly ZbinRuntimeLibraryInput[];
        readonly registers?: readonly bigint[];
        readonly blockBytes?: bigint;
        readonly vectors?: bigint;
      }

      export interface ZbinRuntimeModule {
        readonly moduleName: string | null;
        readonly image: ZbinImage;
        readonly plan: ZbinModulePlan;
        readonly mappings: readonly ZbinSectionMapping[];
        readonly exportAddresses: ReadonlyMap<string, bigint>;
        readonly entry: bigint | null;
      }

      export interface ZbinRuntimeInstallation {
        readonly plan: ZbinLoadPlan;
        readonly space: ZbinSpaceState;
        readonly memory: Zcp3Memory;
        readonly core: Zcp3Core;
        readonly entry: bigint;
        readonly stackTop: bigint | null;
        readonly modules: readonly ZbinRuntimeModule[];
        readonly moduleOrder: readonly string[];
        readonly main: ZbinRuntimeModule;
        readonly readonlyImage: true;
        readonly pageBytes: bigint;
        readonly totalMappedBytes: bigint;
        readonly relocationPatches: number;
        readonly cacheStats: ImageParseCacheStats;
        readMemory(address: bigint, length: number): Uint8Array;
        wordAt(address: bigint): bigint;
        exportAddress(moduleName: string | null, symbolName: string): bigint | null;
        runSlice(maxSteps: number, hooks?: Zcp3RunHooks): Zcp3RunResult;
      }

      /* -------------------------------------------------------------------- */
      /* 2. 选项与结构辅助                                                    */
      /* -------------------------------------------------------------------- */

      interface MutableImageValidationOptions {
        role?: ImageRole;
        moduleName?: string;
        libraries?: readonly ZbinLibrarySource[];
        addressSpace?: ZbinAddressSpace;
        space?: ZbinSpaceState;
        memoryLimitBytes?: bigint;
        pageBytes?: bigint;
        allowExecute?: boolean;
        maxEffectiveImageBytes?: bigint;
        cache?: ImageParseCache;
      }

      interface MutableCoreOptions {
        pc?: bigint;
        mode?: 0 | 1;
        space?: bigint;
        epoch?: bigint;
        context?: bigint;
        stackTop?: bigint;
        codeBase?: bigint;
        sourceFile?: string;
        sourceSites?: readonly (Zcp3SourceSite | null)[];
        blockBytes?: bigint;
        vectors?: bigint;
        platform?: Zcp3Platform;
        registers?: readonly bigint[];
        trapEntry?: bigint;
        trapStackTop?: bigint;
      }

      interface StoredLibrary {
        readonly name: string;
        readonly bytes: Uint8Array;
        readonly image: ZbinImage;
      }

      interface StoredExecutable {
        readonly bytes: Uint8Array;
        readonly role: "exec" | "driver";
        readonly supervisor: boolean;
        readonly pageBytes: bigint | null;
        readonly addressSpace: ZbinAddressSpace | null;
        readonly space: ZbinSpaceState | null;
        readonly memoryLimitBytes: bigint | null;
        readonly sourceSites: readonly Zcp3SourceSite[] | null;
        readonly sourceFile: string | null;
        readonly registers: readonly bigint[] | null;
        readonly blockBytes: bigint | null;
        readonly vectors: bigint | null;
      }

      function allocateZeroed(length: bigint, what: string): Uint8Array {
        if (length < 0n || length > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new ZbinRuntimeError(
            "ZBIN_RUNTIME_ALLOC",
            `${what} size ${length.toString()} exceeds host capacity`,
          );
        }
        const count = Number(length);
        try {
          return new Uint8Array(count);
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new ZbinRuntimeError("ZBIN_RUNTIME_ALLOC", `${what} allocation failed: ${detail}`);
        }
      }

      function bytesToWord(bytes: Uint8Array): bigint {
        let value = 0n;
        for (let index = bytes.length - 1; index >= 0; index -= 1) {
          value = (value << 8n) | BigInt(bytes[index] ?? 0);
        }
        return value;
      }

      /* -------------------------------------------------------------------- */
      /* 3. 映像、重定位、映射与核心实例构建                                  */
      /* -------------------------------------------------------------------- */

      export class ZbinRuntime {
        private readonly cacheValue: ImageParseCache;
        private readonly maxEffectiveImageBytesValue: bigint | undefined;
        private readonly pageBytesValue: bigint | undefined;
        private readonly addressSpaceValue: ZbinAddressSpace | undefined;
        private readonly baseSpaceValue: ZbinSpaceState | undefined;
        private readonly memoryLimitBytesValue: bigint | undefined;
        private readonly blockBytesValue: bigint | undefined;
        private readonly vectorsValue: bigint | undefined;
        private readonly platformValue: Zcp3Platform | undefined;
        private readonly extraMappingsValue: readonly Zcp3MemoryMapping[];
        private librariesValue: Map<string, StoredLibrary>;
        private mainRecordValue: StoredExecutable | null;
        private currentValue: ZbinRuntimeInstallation | null;

        constructor(options: ZbinRuntimeOptions = {}) {
          this.cacheValue = options.parseCache
            ?? createImageParseCache(options.cacheEntries ?? 16, options.cacheBytes ?? 8 * 1024 * 1024);
          this.maxEffectiveImageBytesValue = options.maxEffectiveImageBytes;
          this.pageBytesValue = options.pageBytes;
          this.addressSpaceValue = options.addressSpace;
          this.baseSpaceValue = options.space;
          this.memoryLimitBytesValue = options.memoryLimitBytes;
          this.blockBytesValue = options.blockBytes;
          this.vectorsValue = options.vectors;
          this.platformValue = options.platform;
          this.extraMappingsValue = options.extraMappings === undefined ? [] : options.extraMappings.slice();
          this.librariesValue = new Map<string, StoredLibrary>();
          this.mainRecordValue = null;
          this.currentValue = null;
        }

        current(): ZbinRuntimeInstallation | null {
          return this.currentValue;
        }

        libraryNames(): readonly string[] {
          return [...this.librariesValue.keys()];
        }

        cacheStats(): ImageParseCacheStats {
          return this.cacheValue.stats();
        }

        inspect(octets: Uint8Array, options: ImageValidationOptions = {}): ImageInspection {
          const merged: MutableImageValidationOptions = {};
          if (options.role !== undefined) merged.role = options.role;
          if (options.moduleName !== undefined) merged.moduleName = options.moduleName;
          if (options.libraries !== undefined) merged.libraries = options.libraries;
          if (options.addressSpace !== undefined) merged.addressSpace = options.addressSpace;
          if (options.space !== undefined) merged.space = options.space;
          if (options.memoryLimitBytes !== undefined) merged.memoryLimitBytes = options.memoryLimitBytes;
          if (options.pageBytes !== undefined) merged.pageBytes = options.pageBytes;
          if (options.allowExecute !== undefined) merged.allowExecute = options.allowExecute;
          if (options.maxEffectiveImageBytes !== undefined) {
            merged.maxEffectiveImageBytes = options.maxEffectiveImageBytes;
          }
          merged.cache = options.cache ?? this.cacheValue;
          if (merged.maxEffectiveImageBytes === undefined && this.maxEffectiveImageBytesValue !== undefined) {
            merged.maxEffectiveImageBytes = this.maxEffectiveImageBytesValue;
          }
          if (merged.pageBytes === undefined && this.pageBytesValue !== undefined) {
            merged.pageBytes = this.pageBytesValue;
          }
          if (merged.addressSpace === undefined && this.addressSpaceValue !== undefined) {
            merged.addressSpace = this.addressSpaceValue;
          }
          if (merged.space === undefined && this.baseSpaceValue !== undefined) {
            merged.space = this.baseSpaceValue;
          }
          if (merged.memoryLimitBytes === undefined && this.memoryLimitBytesValue !== undefined) {
            merged.memoryLimitBytes = this.memoryLimitBytesValue;
          }
          return inspectImage(octets, merged);
        }

        private validateLibrary(name: string, octets: Uint8Array): StoredLibrary {
          if (typeof name !== "string" || name.length === 0) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_LIBRARY", "library name must be a non-empty string");
          }
          if (!(octets instanceof Uint8Array)) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_LIBRARY", `library ${JSON.stringify(name)} bytes must be a Uint8Array`);
          }
          const bytes = Uint8Array.from(octets);
          let validName = true;
          for (const segment of name.split(".")) {
            if (segment.length === 0) {
              validName = false;
              break;
            }
            for (let index = 0; index < segment.length; index += 1) {
              const code = segment.charCodeAt(index);
              const letter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
              const digit = index > 0 && code >= 0x30 && code <= 0x39;
              if (!letter && !digit) {
                validName = false;
                break;
              }
            }
            if (!validName) break;
          }
          if (!validName) {
            throw new ImageContractErrorClass("ZBIN_MODULE_NAME", 0n, `invalid moduleName ${JSON.stringify(name)}`, null);
          }
          /* A library may import other modules supplied in the same load. Validate
             its own image bytes and role here; dependency closure and relocations are
             planned together with the executable in buildInstallation. */
          const options: MutableImageValidationOptions = {
            role: "any",
            cache: this.cacheValue,
          };
          if (this.maxEffectiveImageBytesValue !== undefined) {
            options.maxEffectiveImageBytes = this.maxEffectiveImageBytesValue;
          }
          const inspection = inspectImage(bytes, options);
          if (inspection.format !== "ZBIN" || inspection.zbin === null) {
            throw new ZbinRuntimeError(
              "ZBIN_RUNTIME_FORMAT",
              `library ${JSON.stringify(name)} must be ZBIN, got ${inspection.format}`,
            );
          }
          const kind = inspection.zbin.kind;
          if (kind !== 2) {
            if (kind === 1 || kind === 3) {
              throw new ImageContractErrorClass(
                "ZBIN_ROLE",
                0n,
                `library role requires shared kind 2, got ${inspection.zbin.kindName} kind ${String(kind)}`,
                BigInt(kind),
              );
            }
            throw new ImageContractErrorClass(
              "ZBIN_NOT_LOADABLE",
              0n,
              `${inspection.zbin.kindName} kind ${String(kind)} is not directly loadable`,
              BigInt(kind),
            );
          }
          return { name, bytes, image: inspection.zbin };
        }

        installLibrary(name: string, octets: Uint8Array): ZbinRuntimeInstallation | null {
          const library = this.validateLibrary(name, octets);
          const candidate = new Map<string, StoredLibrary>(this.librariesValue);
          candidate.set(name, library);
          return this.commitLibraryMap(candidate);
        }

        replaceLibrary(name: string, octets: Uint8Array): ZbinRuntimeInstallation | null {
          if (!this.librariesValue.has(name)) {
            throw new ZbinRuntimeError(
              "ZBIN_RUNTIME_LIBRARY",
              `library ${JSON.stringify(name)} is not installed; use installLibrary for a new library`,
            );
          }
          return this.installLibrary(name, octets);
        }

        private commitLibraryMap(candidate: Map<string, StoredLibrary>): ZbinRuntimeInstallation | null {
          if (this.mainRecordValue === null) {
            this.librariesValue = candidate;
            return null;
          }
          const installation = this.buildInstallation(this.mainRecordValue, candidate);
          this.librariesValue = candidate;
          this.currentValue = installation;
          return installation;
        }

        private normalizeExecutable(octets: Uint8Array, options: ZbinLoadExecutableOptions): StoredExecutable {
          if (!(octets instanceof Uint8Array)) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_FORMAT", "executable image must be a Uint8Array");
          }
          const role: "exec" | "driver" = options.role ?? "exec";
          return {
            bytes: Uint8Array.from(octets),
            role,
            supervisor: options.supervisor ?? false,
            pageBytes: options.pageBytes ?? null,
            addressSpace: options.addressSpace ?? null,
            space: options.space ?? null,
            memoryLimitBytes: options.memoryLimitBytes ?? null,
            sourceSites: options.sourceSites === undefined ? null : options.sourceSites.slice(),
            sourceFile: options.sourceFile ?? null,
            registers: options.registers === undefined ? null : options.registers.slice(),
            blockBytes: options.blockBytes ?? null,
            vectors: options.vectors ?? null,
          };
        }

        loadExecutable(
          octets: Uint8Array,
          options: ZbinLoadExecutableOptions = {},
        ): ZbinRuntimeInstallation {
          const record = this.normalizeExecutable(octets, options);
          const candidate = new Map<string, StoredLibrary>(this.librariesValue);
          if (options.libraries !== undefined) {
            for (const input of options.libraries) {
              const library = this.validateLibrary(input.name, input.bytes);
              candidate.set(input.name, library);
            }
          }
          const installation = this.buildInstallation(record, candidate);
          this.mainRecordValue = record;
          this.librariesValue = candidate;
          this.currentValue = installation;
          return installation;
        }

        private buildInstallation(
          record: StoredExecutable,
          libraries: ReadonlyMap<string, StoredLibrary>,
        ): ZbinRuntimeInstallation {
          const librarySources: ZbinLibrarySource[] = [];
          for (const library of libraries.values()) {
            librarySources.push({ name: library.name, image: library.image });
          }
          const effectivePageBytes = record.pageBytes ?? this.pageBytesValue;
          const effectiveAddressSpace = record.addressSpace ?? this.addressSpaceValue;
          const effectiveSpace = record.space ?? this.baseSpaceValue;
          const effectiveMemoryLimit = record.memoryLimitBytes ?? this.memoryLimitBytesValue;
          const imageOptions: MutableImageValidationOptions = {
            role: record.role,
            cache: this.cacheValue,
          };
          if (librarySources.length > 0) {
            imageOptions.libraries = librarySources;
          }
          if (effectivePageBytes !== undefined) imageOptions.pageBytes = effectivePageBytes;
          if (effectiveAddressSpace !== undefined) imageOptions.addressSpace = effectiveAddressSpace;
          if (effectiveSpace !== undefined) imageOptions.space = effectiveSpace;
          if (effectiveMemoryLimit !== undefined) imageOptions.memoryLimitBytes = effectiveMemoryLimit;
          if (this.maxEffectiveImageBytesValue !== undefined) {
            imageOptions.maxEffectiveImageBytes = this.maxEffectiveImageBytesValue;
          }
          const inspection = inspectImage(record.bytes, imageOptions);
          if (inspection.format !== "ZBIN" || inspection.zbin === null || inspection.plan === null) {
            throw new ZbinRuntimeError(
              "ZBIN_RUNTIME_FORMAT",
              `ZCP3 ZBIN runtime requires a loadable ZBIN image, got ${inspection.format}`,
            );
          }
          const plan = inspection.plan;
          const space = applyZbinLoadPlan(effectiveSpace, plan);
          const memoryMappings: Zcp3MemoryMapping[] = [];
          const buffers = new Map<ZbinSectionMapping, Uint8Array>();
          for (const mapping of plan.mappings) {
            const label = `${mapping.moduleName ?? "main"}:${mapping.name}`;
            const buffer = allocateZeroed(mapping.mappedBytes, `${label} mapping`);
            const fileSize = Number(mapping.fileSize);
            if (!Number.isSafeInteger(fileSize) || mapping.section.bytes.length !== fileSize || fileSize > buffer.length) {
              throw new ZbinRuntimeError(
                "ZBIN_RUNTIME_STATE",
                `${label} section file size ${mapping.fileSize.toString()} does not fit mapping ${mapping.mappedBytes.toString()}`,
              );
            }
            buffer.set(mapping.section.bytes, 0);
            buffers.set(mapping, buffer);
            memoryMappings.push({
              kind: "ram",
              start: mapping.address,
              memory: buffer,
              readable: mapping.readable,
              writable: mapping.writable,
              executable: mapping.executable,
              label,
            });
          }
          for (const patch of plan.relocations) {
            const mapping = plan.mappings.find(
              (candidate: ZbinSectionMapping): boolean =>
                patch.address >= candidate.address
                && patch.address < candidate.address + candidate.mappedBytes,
            );
            if (mapping === undefined) {
              throw new ZbinRuntimeError(
                "ZBIN_RUNTIME_RELOCATION",
                `relocation ${patch.relocationIndex.toString()} at 0x${patch.address.toString(16)} has no mapping`,
              );
            }
            const buffer = buffers.get(mapping);
            if (buffer === undefined) {
              throw new ZbinRuntimeError(
                "ZBIN_RUNTIME_RELOCATION",
                `relocation ${patch.relocationIndex.toString()} target mapping has no buffer`,
              );
            }
            const offset = patch.address - mapping.address;
            if (patch.bytes.length !== 8 || offset < 0n || offset + 8n > mapping.mappedBytes) {
              throw new ZbinRuntimeError(
                "ZBIN_RUNTIME_RELOCATION",
                `relocation ${patch.relocationIndex.toString()} at 0x${patch.address.toString(16)} is outside mapping ${mapping.name}`,
              );
            }
            buffer.set(patch.bytes, Number(offset));
          }
          let stackTop: bigint | null = null;
          if (plan.stack !== null) {
            const stackBuffer = allocateZeroed(plan.stack.mappedBytes, "main stack mapping");
            memoryMappings.push({
              kind: "ram",
              start: plan.stack.address,
              memory: stackBuffer,
              readable: true,
              writable: true,
              executable: false,
              label: "main:stack",
            });
            stackTop = plan.stack.topAddress;
          }
          for (const extra of this.extraMappingsValue) {
            memoryMappings.push(extra);
          }
          const memory = new Zcp3MemoryClass(memoryMappings);
          const mainCode = plan.main.mappings.find(
            (mapping: ZbinSectionMapping): boolean => mapping.sectionType === 1,
          );
          if (mainCode === undefined) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", "planned main module has no CODE mapping");
          }
          const entry = plan.main.entry?.address;
          if (entry === undefined) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", "planned executable has no entry address");
          }
          const registers = new Array<bigint>(CoreRoot.Hardware.Cpu.Zcp3RegisterCount).fill(0n);
          if (stackTop !== null) {
            registers[63] = stackTop;
          }
          if (record.registers !== null) {
            for (let index = 0; index < record.registers.length && index < registers.length; index += 1) {
              const value = record.registers[index];
              if (value !== undefined) {
                registers[index] = BigInt.asUintN(64, value);
              }
            }
          }
          const coreOptions: MutableCoreOptions = {
            pc: entry,
            mode: record.supervisor ? 1 : 0,
            codeBase: mainCode.address,
            stackTop: stackTop ?? 0n,
            registers,
            sourceSites: record.sourceSites ?? [],
          };
          const effectiveBlockBytes = record.blockBytes ?? this.blockBytesValue;
          if (effectiveBlockBytes !== undefined) {
            coreOptions.blockBytes = effectiveBlockBytes;
          }
          const effectiveVectors = record.vectors ?? this.vectorsValue;
          if (effectiveVectors !== undefined) {
            coreOptions.vectors = effectiveVectors;
          }
          if (record.sourceFile !== null) {
            coreOptions.sourceFile = record.sourceFile;
          }
          if (this.platformValue !== undefined) {
            coreOptions.platform = this.platformValue;
          }
          const core = new Zcp3CoreClass(memory, coreOptions);
          const modulePlans = [plan.main, ...plan.libraries];
          const modules: ZbinRuntimeModule[] = [];
          for (const modulePlan of modulePlans) {
            const exportAddresses = new Map<string, bigint>();
            for (const symbol of modulePlan.image.exports) {
              if (symbol.sectionIndex === null) continue;
              const mapping = modulePlan.mappings.find(
                (candidate: ZbinSectionMapping): boolean => candidate.sectionIndex === symbol.sectionIndex,
              );
              if (mapping !== undefined) {
                exportAddresses.set(symbol.name, mapping.address + symbol.offset);
              }
            }
            modules.push({
              moduleName: modulePlan.moduleName,
              image: modulePlan.image,
              plan: modulePlan,
              mappings: modulePlan.mappings,
              exportAddresses,
              entry: modulePlan.entry?.address ?? null,
            });
          }
          const mainModule = modules[0];
          if (mainModule === undefined) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", "planned image has no main module");
          }
          const cacheStats = this.cacheValue.stats();
          return {
            plan,
            space,
            memory,
            core,
            entry,
            stackTop,
            modules,
            moduleOrder: plan.moduleOrder,
            main: mainModule,
            readonlyImage: true,
            pageBytes: plan.pageBytes,
            totalMappedBytes: plan.totalMappedBytes,
            relocationPatches: plan.relocations.length,
            cacheStats,
            readMemory: (address: bigint, length: number): Uint8Array => memory.snapshotRam(address, length),
            wordAt: (address: bigint): bigint => bytesToWord(memory.snapshotRam(address, 8)),
            exportAddress: (moduleName: string | null, symbolName: string): bigint | null => {
              if (moduleName === null) {
                return mainModule.exportAddresses.get(symbolName) ?? null;
              }
              const module = modules.find((candidate: ZbinRuntimeModule): boolean => candidate.moduleName === moduleName);
              if (module === undefined) {
                return null;
              }
              return module.exportAddresses.get(symbolName) ?? null;
            },
            runSlice: (maxSteps: number, hooks?: Zcp3RunHooks): Zcp3RunResult => core.runSlice(maxSteps, hooks),
          };
        }

        runSlice(maxSteps: number, hooks?: Zcp3RunHooks): Zcp3RunResult {
          if (this.currentValue === null) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", "no executable ZBIN image is installed");
          }
          return this.currentValue.core.runSlice(maxSteps, hooks);
        }
      }
    }
  }
}
