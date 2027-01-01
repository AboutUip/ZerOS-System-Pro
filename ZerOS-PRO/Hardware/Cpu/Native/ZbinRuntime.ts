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
 * 不变。主模块与库均按内容键缓存解析结果。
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
import { ZerOS as ZbinRoot } from "./ZbinImage";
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
      type RamMapping = CoreRoot.Hardware.Cpu.Zcp3RamMemoryMapping;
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
        /** Additional platform mappings, checked for overlap and W^X. */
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

      function prepareSections(plan: ZbinLoadPlan): RamMapping[] {
        const buffers = new Map<ZbinSectionMapping, Uint8Array>();
        const sections = plan.mappings.map((mapping): RamMapping => {
          const label = `${mapping.moduleName ?? "main"}:${mapping.name}`;
          const memory = allocateZeroed(mapping.mappedBytes, `${label} mapping`);
          if (BigInt(mapping.section.bytes.length) !== mapping.fileSize || mapping.fileSize > mapping.mappedBytes) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", `${label} section does not fit mapping`);
          }
          memory.set(mapping.section.bytes);
          buffers.set(mapping, memory);
          return { kind: "ram", start: mapping.address, memory, readable: mapping.readable,
            writable: mapping.writable, executable: mapping.executable, label };
        });
        for (const patch of plan.relocations) {
          const mapping = plan.mappings.find(m => m.moduleName === patch.moduleName && m.sectionIndex === patch.sectionIndex);
          const buffer = mapping === undefined ? undefined : buffers.get(mapping);
          if (mapping === undefined || buffer === undefined || patch.bytes.length !== 8 || patch.address < mapping.address
            || patch.address + 8n > mapping.address + mapping.memorySize) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_RELOCATION", `invalid target for relocation ${patch.relocationIndex.toString()}`);
          }
          buffer.set(patch.bytes, Number(patch.address - mapping.address));
        }
        return sections;
      }

      function runtimeModule(plan: ZbinModulePlan): ZbinRuntimeModule {
        const exportAddresses = new Map<string, bigint>();
        for (const symbol of plan.image.exports) {
          const mapping = plan.mappings.find(m => m.sectionIndex === symbol.sectionIndex);
          if (mapping === undefined) throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", "missing export mapping");
          exportAddresses.set(symbol.name, mapping.address + symbol.offset);
        }
        return { moduleName: plan.moduleName, image: plan.image, plan, mappings: plan.mappings,
          exportAddresses, entry: plan.entry?.address ?? null };
      }

      interface ModuleState {
        readonly userExecutable: boolean;
        readonly limit: bigint;
        readonly memoryLimit: bigint;
        readonly imageLimit: bigint;
        readonly handles: ReadonlyMap<bigint, ZbinRuntimeModule>;
        readonly modules: readonly ZbinRuntimeModule[];
        readonly order: readonly string[];
        readonly originals: readonly { name: string; bytes: Uint8Array }[];
        readonly space: ZbinSpaceState;
        readonly mapped: bigint;
        readonly patches: number;
      }

      // Threads share the same memory. Fork copies this immutable snapshot;
      // a subsequent append replaces only the caller's table. No PID reuse.
      const moduleStates = new WeakMap<Zcp3Memory, ModuleState>();
      const measurements = new WeakMap<ModuleState, Uint8Array>();

      /** Only installed modules, in loader order (main first, then published additions).
       * Bind logical module names to their original private bytes before relocation. */
      export function measureInstallation(installation: ZbinRuntimeInstallation): Uint8Array | null {
        const state = moduleStates.get(installation.memory);
        if (state?.userExecutable !== true || state.originals.length === 0 || state.originals.length !== state.modules.length) return null;
        const cached = measurements.get(state);
        if (cached !== undefined) return cached.slice();
        const encoder = new TextEncoder();
        const parts: Uint8Array[] = [encoder.encode("ZBIN-closure-v1\0")];
        for (const original of state.originals) {
          const name = encoder.encode(original.name);
          const header = new Uint8Array(16);
          const view = new DataView(header.buffer);
          view.setBigUint64(0, BigInt(name.length), true);
          view.setBigUint64(8, BigInt(original.bytes.length), true);
          parts.push(header, name, original.bytes);
        }
        const digest = ContractRoot.Hardware.Cpu.sha256Parts(parts);
        measurements.set(state, digest);
        return digest.slice();
      }

      function originalLibrary(module: ZbinRuntimeModule, libraries: ReadonlyMap<string, StoredLibrary>): StoredLibrary {
        const source = module.moduleName === null ? undefined : libraries.get(module.moduleName);
        if (source?.image !== module.image) {
          throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", "missing installed module source");
        }
        return source;
      }
      let nextModule = 1n;

      function requireModules(memory: Zcp3Memory): ModuleState {
        const state = moduleStates.get(memory);
        if (state === undefined) throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", "missing module table");
        return state;
      }

      export function inheritModules(parent: ZbinRuntimeInstallation, child: ZbinRuntimeInstallation): void {
        moduleStates.set(child.memory, requireModules(parent.memory));
      }

      export function moduleSymbol(installation: ZbinRuntimeInstallation, module: bigint, name: string): bigint {
        if (module <= 0n || name.length === 0 || name.includes("\0")) return -22n;
        const state = moduleStates.get(installation.memory);
        if (state?.userExecutable !== true) return -13n;
        const provider = state.handles.get(module);
        if (provider === undefined) return -116n;
        return provider.exportAddresses.get(name) ?? -2n;
      }

      export function appendModule(installation: ZbinRuntimeInstallation, name: string, bytes: Uint8Array,
        dependencies: readonly ZbinRuntimeLibraryInput[],
        leases: readonly { address: bigint; length: bigint }[] = []): bigint {
        const memory = installation.memory;
        const state = moduleStates.get(memory);
        if (state?.userExecutable !== true || installation.stackTop === null) return -13n;
        if (!ZbinRoot.Hardware.Cpu.isModuleName(name)) return -22n;
        try {
          const sources = new Map<string, StoredLibrary>();
          const inspect = (moduleName: string, data: Uint8Array): ZbinImage => {
            if (!(data instanceof Uint8Array) || BigInt(data.length) > state.imageLimit) {
              throw new ZbinRuntimeError("ZBIN_RUNTIME_LIBRARY", "invalid module length");
            }
            const snapshot = Uint8Array.from(data);
            const image = inspectImage(snapshot, { maxEffectiveImageBytes: state.imageLimit }).zbin;
            if (image.kind !== 2) throw new ZbinRuntimeError("ZBIN_RUNTIME_LIBRARY", "expected a shared module");
            sources.set(moduleName, { name: moduleName, bytes: snapshot, image });
            return image;
          };
          const image = inspect(name, bytes);
          const existing = new Map<string, ZbinModulePlan>();
          for (const item of state.modules) if (item.moduleName !== null) existing.set(item.moduleName, item.plan);
          const names = new Set([name]);
          const libraries: ZbinLibrarySource[] = [];
          for (const dep of dependencies) {
            if (!ZbinRoot.Hardware.Cpu.isModuleName(dep.name) || names.has(dep.name)) return -22n;
            names.add(dep.name);
            const candidate = inspect(dep.name, dep.bytes);
            if (!existing.has(dep.name)) libraries.push({ name: dep.name, image: candidate });
          }
          for (const [handle, provider] of state.handles) if (provider.moduleName === name) return handle;
          const current = memory.describeMappings();
          const mappings = [...(state.space.mappings ?? []), ...current.map(m => ({ start: m.start, length: m.length }))];
          const busy = [...(state.space.leases ?? [])];
          for (const lease of leases) {
            if (lease.length < 0n || lease.address < 0n || lease.address + lease.length > ZbinRoot.Hardware.Cpu.ZbinU64Limit) return -22n;
            if (lease.length > 0n) busy.push({ start: lease.address, length: lease.length });
          }
          const plan = ZbinRoot.Hardware.Cpu.planZbinAppend(image, {
            moduleName: name, libraries, pageBytes: installation.pageBytes,
            addressSpace: { start: installation.stackTop, end: state.limit },
            space: { mappings, leases: busy }, memoryLimitBytes: state.memoryLimit - state.mapped,
          }, [...existing.values()]);
          const space = applyZbinLoadPlan(state.space, plan);
          const additions = [plan.main, ...plan.libraries].map(runtimeModule);
          const handles = new Map(state.handles);
          let cursor = nextModule;
          for (const item of additions) handles.set(cursor++, item);
          if (cursor > (1n << 63n)) return -23n;
          const candidate: ModuleState = { ...state, space, handles, modules: [...state.modules, ...additions],
            originals: [...state.originals, ...additions.map(item => originalLibrary(item, sources))],
            order: [...state.order, ...plan.moduleOrder], mapped: state.mapped + plan.totalMappedBytes,
            patches: state.patches + plan.relocations.length };
          const result = nextModule;
          memory.appendRamMappings(prepareSections(plan));
          moduleStates.set(memory, candidate);
          nextModule = cursor;
          return result;
        } catch (error: unknown) {
          if (error instanceof RangeError || (error instanceof ZbinRuntimeError && error.code === "ZBIN_RUNTIME_ALLOC")) return -12n;
          if (error instanceof ZbinRoot.Hardware.Cpu.ZbinError) {
            if (error.code === "ZBIN_ADDRESS" || error.code === "ZBIN_MEMORY_LIMIT") return -12n;
            if (error.code === "ZBIN_DEPENDENCY_CYCLE") return -40n;
          }
          return -8n;
        }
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
          if (!ZbinRoot.Hardware.Cpu.isModuleName(name)) {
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
          if (options.supervisor === true && role !== "exec") {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_FORMAT", "a driver cannot be a supervisor image");
          }
          return {
            bytes: Uint8Array.from(octets),
            role,
            supervisor: options.supervisor === true,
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
            const supplied = new Set<string>();
            for (const input of options.libraries) {
              if (supplied.has(input.name)) throw new ZbinRuntimeError("ZBIN_RUNTIME_LIBRARY", "duplicate module name");
              supplied.add(input.name);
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
          if (inspection.plan === null) {
            throw new ZbinRuntimeError(
              "ZBIN_RUNTIME_FORMAT",
              `ZCP3 ZBIN runtime requires a loadable ZBIN image, got ${inspection.format}`,
            );
          }
          const plan = inspection.plan;
          const space = applyZbinLoadPlan(effectiveSpace, plan);
          const memoryMappings: Zcp3MemoryMapping[] = prepareSections(plan);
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
          const modules = [plan.main, ...plan.libraries].map(runtimeModule);
          const mainModule = modules[0];
          if (mainModule === undefined) {
            throw new ZbinRuntimeError("ZBIN_RUNTIME_STATE", "planned image has no main module");
          }
          const cacheStats = this.cacheValue.stats();
          const handles = new Map<bigint, ZbinRuntimeModule>();
          for (const item of modules) if (item.moduleName !== null) handles.set(nextModule++, item);
          moduleStates.set(memory, { modules, handles, space, order: plan.moduleOrder,
            originals: [{ name: "", bytes: record.bytes }, ...modules.slice(1).map(item => originalLibrary(item, libraries))],
            userExecutable: plan.role === "exec" && !record.supervisor,
            limit: effectiveAddressSpace?.end ?? (1n << 63n), memoryLimit: effectiveMemoryLimit ?? (1n << 63n),
            imageLimit: this.maxEffectiveImageBytesValue ?? BigInt(ContractRoot.Hardware.Cpu.ImageBudgetOctets),
            mapped: plan.totalMappedBytes, patches: plan.relocations.length });
          return {
            plan,
            get space(): ZbinSpaceState { return requireModules(this.memory).space; },
            memory,
            core,
            entry,
            stackTop,
            get modules(): readonly ZbinRuntimeModule[] { return requireModules(this.memory).modules; },
            get moduleOrder(): readonly string[] { return requireModules(this.memory).order; },
            main: mainModule,
            readonlyImage: true,
            pageBytes: plan.pageBytes,
            get totalMappedBytes(): bigint { return requireModules(this.memory).mapped; },
            get relocationPatches(): number { return requireModules(this.memory).patches; },
            cacheStats,
            readMemory: (address: bigint, length: number): Uint8Array => memory.snapshotRam(address, length),
            wordAt: (address: bigint): bigint => bytesToWord(memory.snapshotRam(address, 8)),
            exportAddress(moduleName: string | null, symbolName: string): bigint | null {
              if (moduleName === null) {
                return mainModule.exportAddresses.get(symbolName) ?? null;
              }
              const module = moduleStates.get(this.memory)?.modules.find(candidate => candidate.moduleName === moduleName);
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
