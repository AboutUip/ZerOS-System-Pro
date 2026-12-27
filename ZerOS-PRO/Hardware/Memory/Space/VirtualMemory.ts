/**
 * @module ZerOS.Hardware.Memory.VirtualMemory
 * @description ZMP2 参考虚拟内存：预留/映射/权限、COW、映射代失效、回写与统一完成屏障
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 在 ZPMM2 物理内存之上实现 ZMP2 地址空间。虚拟预留只保存区间元数据；
 * 提交与驻留由物理层分开记账；缺页按需提交和装载，匿名读走零页不提交。
 * 映射代（space epoch + mapping generation）失效后旧翻译与新租约被拒绝，
 * 同址重映使用新的页表，不会看到旧写；撤权/撤映射/退出/热拔都先封新租约，
 * 再由 CompletionBarrier 等旧租约完成才回收。
 * 私有映射使用写时复制：clone 复制页表引用并把原页标记为共享 COW，写时
 * 复制到映射自己的匿名后备页；共享映射保留共享属性并回写同一后备对象。
 * 脏区由字节掩码记录，sync 只写回版本未变的脏字节，避免旧整页覆盖并发更新。
 */

import { ZerOS as BarrierRoot } from "./CompletionBarrier";
import { ZerOS as PhysicalRoot } from "./PhysicalMemory";
import { ZerOS as AddressRoot } from "../Structure/ByteAddress";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      const MemoryError = PhysicalRoot.Hardware.Memory.MemoryError;
      const checkedByteRange = AddressRoot.Hardware.Memory.checkedByteRange;
      const toByteU64 = AddressRoot.Hardware.Memory.toByteU64;
      const ByteRangeEndMax = AddressRoot.Hardware.Memory.ByteRangeEndMax;

      type CompletionBarrier = BarrierRoot.Hardware.Memory.CompletionBarrier;
      type CompletionBarrierHandle = BarrierRoot.Hardware.Memory.CompletionBarrierHandle;
      type CompletionLease = BarrierRoot.Hardware.Memory.CompletionLease;
      type CompletionKind = BarrierRoot.Hardware.Memory.CompletionKind;
      type Zpmm2Memory = PhysicalRoot.Hardware.Memory.Zpmm2Memory;
      type BackingHandle = PhysicalRoot.Hardware.Memory.BackingHandle;
      type BackingStore = PhysicalRoot.Hardware.Memory.BackingStore;

      export const MemoryRightRead = 1;
      export const MemoryRightWrite = 2;
      export const MemoryRightExec = 4;
      export const MemoryRightShared = 8;
      export const MemoryRightsAll = MemoryRightRead | MemoryRightWrite | MemoryRightExec | MemoryRightShared;
      /** Bounded translation cache; evicted keys are recomputed on demand. */
      const TranslationCacheMax = 4096;

      export interface Zmp2Config {
        readonly physicalBytes: bigint;
        readonly commitBytes: bigint;
        readonly reserveBytes: bigint;
        readonly nodes: number;
        readonly pageBytes?: number;
        readonly extentBytes?: bigint;
        readonly mappedBytes?: bigint;
        readonly addressSpaceBytes?: bigint;
        readonly nodeBytes?: readonly bigint[];
      }

      interface Reservation {
        start: bigint;
        end: bigint;
      }

      interface PageRef {
        backingId: number;
        pageIndex: bigint;
        cow: boolean;
      }

      interface MappingState {
        readonly id: number;
        readonly address: bigint;
        readonly length: bigint;
        readonly offset: bigint;
        readonly backingId: number;
        readonly rights: number;
        readonly shared: boolean;
        generation: number;
        readonly sourceBackingId: number | null;
        targetBackingId: number | null;
        readonly pageTable: Map<bigint, PageRef>;
        readonly leases: Set<VirtualLeaseState>;
        readonly ownedBackings: Set<number>;
        revoking: boolean;
        valid: boolean;
      }

      interface SpaceState {
        readonly id: number;
        epoch: number;
        readonly reservations: Reservation[];
        readonly mappings: MappingState[];
        readonly translations: Map<string, Translation>;
        destroyed: boolean;
        mappedBytes: bigint;
      }

      interface VirtualLeaseState {
        readonly id: number;
        readonly spaceId: number;
        readonly mappingId: number;
        readonly generation: number;
        readonly address: bigint;
        readonly length: bigint;
        readonly rights: number;
        readonly core: number;
        readonly mapping: MappingState;
        readonly barrierLease: CompletionLease;
        active: boolean;
      }

      export interface Translation {
        readonly spaceId: number;
        readonly epoch: number;
        readonly mappingId: number;
        readonly generation: number;
        readonly address: bigint;
        readonly length: bigint;
        readonly rights: number;
      }

      export interface AccessLease {
        readonly id: number;
        readonly spaceId: number;
        readonly mappingId: number;
        readonly generation: number;
        readonly address: bigint;
        readonly length: bigint;
        readonly rights: number;
        readonly core: number;
        readonly active: boolean;
      }

      export interface UnmapResult {
        readonly epoch: number;
        readonly barrier: CompletionBarrierHandle;
      }

      export interface PrefetchRun {
        readonly spaceId: number;
        readonly mappingId: number;
        readonly generation: number;
        readonly address: bigint;
        readonly length: bigint;
        readonly backingKind: "file" | "anon";
      }

      interface RangeSegment {
        readonly mapping: MappingState;
        readonly address: bigint;
        readonly offset: bigint;
        readonly length: bigint;
      }

      interface VirtualStats {
        readonly spaces: number;
        readonly activeLeases: number;
        readonly residentBytes: bigint;
        readonly committedBytes: bigint;
        readonly pinnedBytes: bigint;
        readonly pageCacheBytes: bigint;
      }

      function isPowerOfTwo(value: number): boolean {
        return Number.isSafeInteger(value) && value > 0 && (value & (value - 1)) === 0;
      }

      function requireRights(rights: number): number {
        if (!Number.isSafeInteger(rights) || rights < 0 || (rights & ~MemoryRightsAll) !== 0) {
          throw new MemoryError("INVALID", "rights contain an unregistered bit");
        }
        return rights;
      }

      export class VirtualMemoryManager {
        public readonly pmm: Zpmm2Memory;
        public readonly barrier: CompletionBarrier;
        public readonly pageBytes: number;
        private readonly pageSize: bigint;
        private readonly extentBytes: bigint;
        private readonly mappedBytes: bigint;
        private readonly addressSpaceBytes: bigint;
        private readonly spaces = new Map<number, SpaceState>();
        private readonly backings = new Map<number, BackingHandle>();
        private readonly unpluggedNodes = new Set<number>();
        private readonly ownedUses = new Map<number, number>();
        private nextSpaceId = 1;
        private nextMappingId = 1;
        private nextLeaseId = 1;

        public constructor(config: Zmp2Config) {
          const pageBytes = config.pageBytes ?? 4096;
          if (!Number.isSafeInteger(pageBytes) || pageBytes < 256 || !isPowerOfTwo(pageBytes)) {
            throw new MemoryError("INVALID", "pageBytes must be a power of two >= 256");
          }
          this.pageBytes = pageBytes;
          this.pageSize = BigInt(pageBytes);
          const extent = config.extentBytes ?? BigInt(pageBytes * 16);
          if (extent < this.pageSize || extent % this.pageSize !== 0n) {
            throw new MemoryError("INVALID", "extentBytes must be a positive multiple of pageBytes");
          }
          this.extentBytes = extent;
          const mapped = config.mappedBytes ?? config.physicalBytes;
          if (mapped < 1n) {
            throw new MemoryError("INVALID", "mappedBytes must be positive");
          }
          this.mappedBytes = mapped;
          const addressSpace = config.addressSpaceBytes ?? ByteRangeEndMax;
          if (addressSpace < this.pageSize || addressSpace > ByteRangeEndMax || addressSpace % this.pageSize !== 0n) {
            throw new MemoryError("INVALID", "addressSpaceBytes must be page aligned u64 capacity");
          }
          this.addressSpaceBytes = addressSpace;
          const barrier = new BarrierRoot.Hardware.Memory.CompletionBarrier();
          this.barrier = barrier;
          this.pmm = new PhysicalRoot.Hardware.Memory.Zpmm2Memory({
            physicalBytes: config.physicalBytes,
            commitBytes: config.commitBytes,
            reserveBytes: config.reserveBytes,
            nodes: config.nodes,
            pageBytes,
            barrier,
            ...(config.nodeBytes === undefined ? {} : { nodeBytes: config.nodeBytes }),
          });
        }

        public createSpace(): VirtualSpace {
          const id = this.nextSpaceId;
          this.nextSpaceId += 1;
          const state: SpaceState = {
            id,
            epoch: 1,
            reservations: [],
            mappings: [],
            translations: new Map<string, Translation>(),
            destroyed: false,
            mappedBytes: 0n,
          };
          this.spaces.set(id, state);
          return new VirtualSpace(this, id);
        }

        private requireSpace(space: VirtualSpace): SpaceState {
          const state = this.spaces.get(space.id);
          if (state === undefined) {
            throw new MemoryError("NOTFOUND", "virtual space does not exist");
          }
          return state;
        }

        private requireLiveSpace(space: VirtualSpace): SpaceState {
          const state = this.requireSpace(space);
          if (state.destroyed) {
            throw new MemoryError("STALE", "virtual space was destroyed");
          }
          return state;
        }

        private requireBacking(id: number): BackingHandle {
          const handle = this.backings.get(id);
          if (handle === undefined) {
            throw new MemoryError("NOTFOUND", "backing handle is not registered in this memory manager");
          }
          return handle;
        }

        public importBacking(backing: BackingHandle): BackingHandle {
          this.backings.set(backing.id, backing);
          return backing;
        }

        public allocateBacking(
          length: bigint,
          node: number,
          kind: "file" | "anon",
          options: { readonly store?: BackingStore; readonly managed?: boolean } = {},
        ): BackingHandle {
          if (this.unpluggedNodes.has(node)) {
            throw new MemoryError("BUSY", "node is hot-unplugged or draining");
          }
          const handle = this.pmm.alloc(length, this.pageSize, node, {
            kind,
            ...(options.store === undefined ? {} : { store: options.store }),
            managed: options.managed === true,
          });
          this.backings.set(handle.id, handle);
          return handle;
        }

        public allocateFileBacking(length: bigint, node: number, store: BackingStore): BackingHandle {
          return this.allocateBacking(length, node, "file", { store });
        }

        public allocateAnonymousBacking(length: bigint, node: number): BackingHandle {
          return this.allocateBacking(length, node, "anon");
        }

        public reserve(space: VirtualSpace, base: bigint, length: bigint): bigint {
          const state = this.requireLiveSpace(space);
          if (length < 1n || length % this.pageSize !== 0n) {
            throw new MemoryError("INVALID", "reserve length must be a positive page multiple");
          }
          if (base !== 0n && base % this.pageSize !== 0n) {
            throw new MemoryError("INVALID", "reserve base must be page aligned");
          }
          let address = base;
          if (address === 0n) {
            address = this.pageSize;
            const ordered = state.reservations.slice().sort((left, right): number => left.start < right.start ? -1 : left.start > right.start ? 1 : 0);
            for (const item of ordered) {
              if (address + length <= item.start) {
                break;
              }
              if (item.end > address) {
                address = item.end;
              }
            }
          }
          const range = checkedByteRange(address, length);
          if (range === null || range.end > this.addressSpaceBytes || range.end > ByteRangeEndMax) {
            throw new MemoryError("INVALID", "reservation overflows address space");
          }
          for (const item of state.reservations) {
            if (range.start < item.end && item.start < range.end) {
              throw new MemoryError("BUSY", "reservation overlaps an existing interval");
            }
          }
          state.reservations.push({ start: range.start, end: range.end });
          state.reservations.sort((left, right): number => left.start < right.start ? -1 : left.start > right.start ? 1 : 0);
          return range.start;
        }

        private requireReservation(state: SpaceState, address: bigint, length: bigint): void {
          const range = checkedByteRange(address, length);
          if (range === null) {
            throw new MemoryError("INVALID", "mapping address range is invalid");
          }
          for (const item of state.reservations) {
            if (item.start <= range.start && range.end <= item.end) {
              return;
            }
          }
          throw new MemoryError("FAULT", "mapping range is not reserved");
        }

        private removeReservationRange(state: SpaceState, start: bigint, end: bigint): void {
          const kept: Reservation[] = [];
          for (const item of state.reservations) {
            if (end <= item.start || item.end <= start) {
              kept.push(item);
              continue;
            }
            if (item.start < start) {
              kept.push({ start: item.start, end: start });
            }
            if (end < item.end) {
              kept.push({ start: end, end: item.end });
            }
          }
          state.reservations.splice(0, state.reservations.length, ...kept);
          state.reservations.sort((left, right): number => left.start < right.start ? -1 : left.start > right.start ? 1 : 0);
        }

        private overlappingMapping(state: SpaceState, start: bigint, end: bigint): MappingState | null {
          for (const mapping of state.mappings) {
            if (!mapping.valid) {
              continue;
            }
            const mappingEnd = mapping.address + mapping.length;
            if (start < mappingEnd && mapping.address < end) {
              return mapping;
            }
          }
          return null;
        }

        private addOwned(mapping: MappingState, id: number): void {
          const backing = this.backings.get(id);
          if (backing === undefined || !backing.managed || mapping.ownedBackings.has(id)) {
            return;
          }
          mapping.ownedBackings.add(id);
          this.ownedUses.set(id, (this.ownedUses.get(id) ?? 0) + 1);
        }

        private claimMappingBackings(mapping: MappingState): void {
          this.addOwned(mapping, mapping.backingId);
          if (mapping.sourceBackingId !== null) {
            this.addOwned(mapping, mapping.sourceBackingId);
          }
          if (mapping.targetBackingId !== null) {
            this.addOwned(mapping, mapping.targetBackingId);
          }
          for (const entry of mapping.pageTable.values()) {
            this.addOwned(mapping, entry.backingId);
          }
        }

        private makeMapping(
          state: SpaceState,
          address: bigint,
          length: bigint,
          offset: bigint,
          backing: BackingHandle,
          rights: number,
          shared: boolean,
          sourceBackingId: number | null,
          targetBackingId: number | null,
          pageTable: Map<bigint, PageRef>,
        ): MappingState {
          const generation = state.epoch + 1;
          const mapping: MappingState = {
            id: this.nextMappingId,
            address,
            length,
            offset,
            backingId: backing.id,
            rights,
            shared,
            generation,
            sourceBackingId,
            targetBackingId,
            pageTable,
            leases: new Set<VirtualLeaseState>(),
            ownedBackings: new Set<number>(),
            revoking: false,
            valid: true,
          };
          this.claimMappingBackings(mapping);
          this.nextMappingId += 1;
          state.epoch = generation;
          state.translations.clear();
          return mapping;
        }

        public map(
          space: VirtualSpace,
          address: bigint,
          backing: BackingHandle,
          offset: bigint,
          length: bigint,
          rights: number,
        ): number {
          const state = this.requireLiveSpace(space);
          const acceptedRights = requireRights(rights);
          const liveBacking = this.requireBacking(backing.id);
          if (address % this.pageSize !== 0n || length < 1n || length % this.pageSize !== 0n || offset % this.pageSize !== 0n) {
            throw new MemoryError("INVALID", "map address, offset and length must be page aligned");
          }
          const range = checkedByteRange(address, length);
          if (range === null || range.end > this.addressSpaceBytes) {
            throw new MemoryError("INVALID", "map range is outside the address space");
          }
          const sourceRange = checkedByteRange(offset, length);
          if (sourceRange === null || sourceRange.end > liveBacking.length) {
            throw new MemoryError("INVALID", "map offset/length is outside the backing object");
          }
          if (this.unpluggedNodes.has(liveBacking.node)) {
            throw new MemoryError("BUSY", "backing node is draining");
          }
          this.requireReservation(state, address, length);
          if (this.overlappingMapping(state, range.start, range.end) !== null) {
            throw new MemoryError("BUSY", "map range overlaps an existing mapping");
          }
          if (state.mappedBytes + length > this.mappedBytes) {
            throw new MemoryError("RESOURCE", "mappedBytes capacity exceeded");
          }
          const shared = (acceptedRights & MemoryRightShared) !== 0;
          let sourceBackingId: number | null = liveBacking.id;
          let targetBackingId: number | null = null;
          let baseBacking = liveBacking;
          if (!shared) {
            const target = this.allocateBacking(length, liveBacking.node, "anon", { managed: true });
            targetBackingId = target.id;
          } else {
            sourceBackingId = liveBacking.id;
            baseBacking = liveBacking;
          }
          const mapping = this.makeMapping(
            state,
            address,
            length,
            offset,
            baseBacking,
            acceptedRights,
            shared,
            sourceBackingId,
            targetBackingId,
            new Map<bigint, PageRef>(),
          );
          state.mappings.push(mapping);
          state.mappings.sort((left, right): number => left.address < right.address ? -1 : left.address > right.address ? 1 : 0);
          state.mappedBytes += length;
          return mapping.generation;
        }

        public mapAnonymous(
          space: VirtualSpace,
          address: bigint,
          length: bigint,
          rights: number,
          node = 1,
        ): number {
          const state = this.requireLiveSpace(space);
          const acceptedRights = requireRights(rights);
          if (address % this.pageSize !== 0n || length < 1n || length % this.pageSize !== 0n) {
            throw new MemoryError("INVALID", "mapAnonymous address and length must be page aligned");
          }
          const range = checkedByteRange(address, length);
          if (range === null || range.end > this.addressSpaceBytes) {
            throw new MemoryError("INVALID", "mapAnonymous range is outside the address space");
          }
          if (this.unpluggedNodes.has(node)) {
            throw new MemoryError("BUSY", "node is draining");
          }
          this.requireReservation(state, address, length);
          if (this.overlappingMapping(state, range.start, range.end) !== null) {
            throw new MemoryError("BUSY", "mapAnonymous range overlaps an existing mapping");
          }
          if (state.mappedBytes + length > this.mappedBytes) {
            throw new MemoryError("RESOURCE", "mappedBytes capacity exceeded");
          }
          const shared = (acceptedRights & MemoryRightShared) !== 0;
          let backing: BackingHandle;
          let sourceBackingId: number | null = null;
          let targetBackingId: number | null = null;
          if (shared) {
            backing = this.allocateBacking(length, node, "anon", { managed: true });
            sourceBackingId = backing.id;
          } else {
            const target = this.allocateBacking(length, node, "anon", { managed: true });
            backing = target;
            targetBackingId = target.id;
          }
          const mapping = this.makeMapping(
            state,
            address,
            length,
            0n,
            backing,
            acceptedRights,
            shared,
            sourceBackingId,
            targetBackingId,
            new Map<bigint, PageRef>(),
          );
          state.mappings.push(mapping);
          state.mappings.sort((left, right): number => left.address < right.address ? -1 : left.address > right.address ? 1 : 0);
          state.mappedBytes += length;
          return mapping.generation;
        }

        private findMapping(state: SpaceState, address: bigint, length: bigint): MappingState | null {
          const range = checkedByteRange(address, length);
          if (range === null || length < 1n) {
            return null;
          }
          for (const mapping of state.mappings) {
            if (!mapping.valid) {
              continue;
            }
            if (mapping.address <= range.start && range.end <= mapping.address + mapping.length) {
              return mapping;
            }
          }
          return null;
        }

        private segmentsFor(state: SpaceState, address: bigint, length: bigint, needWrite: boolean): readonly RangeSegment[] {
          const range = checkedByteRange(address, length);
          if (range === null || length < 1n) {
            throw new MemoryError("INVALID", "access range is invalid");
          }
          const result: RangeSegment[] = [];
          let cursor = range.start;
          while (cursor < range.end) {
            const mapping = this.findMapping(state, cursor, 1n);
            if (mapping === null) {
              throw new MemoryError("FAULT", "address range is not mapped");
            }
            const mappingBacking = this.backings.get(mapping.backingId);
            if (mappingBacking !== undefined && this.unpluggedNodes.has(mappingBacking.node)) {
              throw new MemoryError("BUSY", "mapping node is draining");
            }
            if (needWrite) {
              if ((mapping.rights & MemoryRightWrite) === 0) {
                throw new MemoryError("FAULT", "mapping is not writable");
              }
            } else if ((mapping.rights & MemoryRightRead) === 0) {
              throw new MemoryError("FAULT", "mapping is not readable");
            }
            const mappingEnd = mapping.address + mapping.length;
            const takeEnd = range.end < mappingEnd ? range.end : mappingEnd;
            const take = takeEnd - cursor;
            result.push({
              mapping,
              address: cursor,
              offset: cursor - mapping.address,
              length: take,
            });
            cursor = takeEnd;
          }
          return result;
        }

        private sourcePageIndex(mapping: MappingState, pageIndex: bigint): bigint {
          return mapping.offset / this.pageSize + pageIndex;
        }

        private readPage(mapping: MappingState, pageIndex: bigint, inPage: number, count: number): Uint8Array {
          let backing: BackingHandle;
          let index: bigint;
          if (mapping.shared) {
            backing = this.requireBacking(mapping.sourceBackingId ?? mapping.backingId);
            index = this.sourcePageIndex(mapping, pageIndex);
            if (backing.kind === "file" && !this.pmm.pageCommitted(backing, index)) {
              this.pmm.commitPage(backing, index);
            }
          } else {
            const entry = mapping.pageTable.get(pageIndex);
            if (entry !== undefined) {
              backing = this.requireBacking(entry.backingId);
              index = entry.pageIndex;
            } else if (mapping.sourceBackingId !== null) {
              backing = this.requireBacking(mapping.sourceBackingId);
              index = this.sourcePageIndex(mapping, pageIndex);
              if (backing.kind === "file" && !this.pmm.pageCommitted(backing, index)) {
                this.pmm.commitPage(backing, index);
              }
            } else {
              return new Uint8Array(count);
            }
          }
          return this.pmm.read(backing, index * this.pageSize + BigInt(inPage), count);
        }

        private writePage(mapping: MappingState, pageIndex: bigint, inPage: number, bytes: Uint8Array): void {
          if ((mapping.rights & MemoryRightWrite) === 0) {
            throw new MemoryError("FAULT", "mapping is not writable");
          }
          if (this.unpluggedNodes.has(this.requireBacking(mapping.backingId).node)) {
            throw new MemoryError("BUSY", "mapping node is draining");
          }
          if (mapping.shared) {
            const backing = this.requireBacking(mapping.sourceBackingId ?? mapping.backingId);
            const index = this.sourcePageIndex(mapping, pageIndex);
            this.pmm.commitPage(backing, index);
            let entry = mapping.pageTable.get(pageIndex);
            if (entry === undefined) {
              entry = { backingId: backing.id, pageIndex: index, cow: false };
              mapping.pageTable.set(pageIndex, entry);
              this.pmm.addPageRef(backing, index, 1);
              this.addOwned(mapping, backing.id);
            }
            this.pmm.write(backing, index * this.pageSize + BigInt(inPage), bytes);
            return;
          }
          const targetId = mapping.targetBackingId;
          if (targetId === null) {
            throw new MemoryError("FAULT", "private mapping has no COW target backing");
          }
          const target = this.requireBacking(targetId);
          let entry = mapping.pageTable.get(pageIndex);
          const targetPageIndex = pageIndex;
          if (entry === undefined) {
            this.pmm.commitPage(target, targetPageIndex);
            const copied = this.copySourcePage(mapping, pageIndex);
            this.pmm.write(target, targetPageIndex * this.pageSize, copied);
            this.pmm.addPageRef(target, targetPageIndex, 1);
            entry = { backingId: target.id, pageIndex: targetPageIndex, cow: false };
            mapping.pageTable.set(pageIndex, entry);
          } else if (entry.cow) {
            const oldBacking = this.requireBacking(entry.backingId);
            const copied = this.pmm.read(oldBacking, entry.pageIndex * this.pageSize, this.pageBytes);
            this.pmm.commitPage(target, targetPageIndex);
            this.pmm.write(target, targetPageIndex * this.pageSize, copied);
            this.pmm.releasePageRef(oldBacking, entry.pageIndex, 1);
            this.pmm.addPageRef(target, targetPageIndex, 1);
            entry = { backingId: target.id, pageIndex: targetPageIndex, cow: false };
            mapping.pageTable.set(pageIndex, entry);
          } else {
            this.pmm.commitPage(target, entry.pageIndex);
          }
          const activeEntry = mapping.pageTable.get(pageIndex);
          if (activeEntry === undefined) {
            throw new MemoryError("FAULT", "private mapping page entry disappeared");
          }
          const writeBacking = this.requireBacking(activeEntry.backingId);
          this.pmm.write(writeBacking, activeEntry.pageIndex * this.pageSize + BigInt(inPage), bytes);
        }

        private copySourcePage(mapping: MappingState, pageIndex: bigint): Uint8Array {
          if (mapping.sourceBackingId === null) {
            return new Uint8Array(this.pageBytes);
          }
          const source = this.requireBacking(mapping.sourceBackingId);
          const index = this.sourcePageIndex(mapping, pageIndex);
          if (source.kind === "file" && !this.pmm.pageCommitted(source, index)) {
            this.pmm.commitPage(source, index);
          }
          return this.pmm.read(source, index * this.pageSize, this.pageBytes);
        }

        public read(space: VirtualSpace, address: bigint, length: bigint | number): Uint8Array {
          const state = this.requireLiveSpace(space);
          const size = toByteU64(length);
          if (size === null) {
            throw new MemoryError("INVALID", "read length is not u64");
          }
          if (size === 0n) {
            return new Uint8Array(0);
          }
          const count = Number(size);
          if (!Number.isSafeInteger(count) || count > 268435456) {
            throw new MemoryError("INVALID", "read length exceeds bounded buffer");
          }
          const out = new Uint8Array(count);
          let written = 0;
          for (const segment of this.segmentsFor(state, address, size, false)) {
            let offset = 0n;
            while (offset < segment.length) {
              const at = segment.address + offset;
              const mapping = segment.mapping;
              const pageIndex = (at - mapping.address) / this.pageSize;
              const inPage = Number((at - mapping.address) % this.pageSize);
              const take = Math.min(this.pageBytes - inPage, Number(segment.length - offset), count - written);
              const bytes = this.readPage(mapping, pageIndex, inPage, take);
              out.set(bytes, written);
              written += take;
              offset += BigInt(take);
            }
          }
          return out;
        }

        public write(space: VirtualSpace, address: bigint, bytes: Uint8Array): void {
          const state = this.requireLiveSpace(space);
          if (bytes.length === 0) {
            return;
          }
          const size = BigInt(bytes.length);
          let consumed = 0;
          for (const segment of this.segmentsFor(state, address, size, true)) {
            let offset = 0n;
            while (offset < segment.length) {
              const at = segment.address + offset;
              const mapping = segment.mapping;
              const pageIndex = (at - mapping.address) / this.pageSize;
              const inPage = Number((at - mapping.address) % this.pageSize);
              const take = Math.min(this.pageBytes - inPage, Number(segment.length - offset));
              const source = consumed + Number(offset);
              this.writePage(mapping, pageIndex, inPage, bytes.subarray(source, source + take));
              offset += BigInt(take);
            }
            consumed += Number(segment.length);
          }
        }

        public protect(space: VirtualSpace, address: bigint, length: bigint, rights: number): number {
          const state = this.requireLiveSpace(space);
          const acceptedRights = requireRights(rights);
          const mapping = this.findMapping(state, address, length);
          if (mapping === null) {
            throw new MemoryError("FAULT", "protect range is not wholly mapped");
          }
          const oldMapping = mapping;
          const shared = (acceptedRights & MemoryRightShared) !== 0;
          if (oldMapping.shared !== shared) {
            throw new MemoryError("INVALID", "protect cannot change the shared attribute; unmap and remap instead");
          }
          const baseBacking = this.requireBacking(oldMapping.backingId);
          let sourceBackingId = oldMapping.sourceBackingId;
          let targetBackingId = oldMapping.targetBackingId;
          if (!shared) {
            const target = this.allocateBacking(oldMapping.length, baseBacking.node, "anon", { managed: true });
            targetBackingId = target.id;
          }
          oldMapping.valid = false;
          oldMapping.revoking = true;
          const idx = state.mappings.indexOf(oldMapping);
          if (idx >= 0) {
            state.mappings.splice(idx, 1);
          }
          const pageTable = new Map<bigint, PageRef>();
          if (!shared) {
            sourceBackingId = oldMapping.sourceBackingId;
            for (const [pageIndex, entry] of oldMapping.pageTable) {
              const backing = this.requireBacking(entry.backingId);
              this.pmm.addPageRef(backing, entry.pageIndex, 1);
              pageTable.set(pageIndex, { backingId: entry.backingId, pageIndex: entry.pageIndex, cow: true });
            }
            for (const entry of oldMapping.pageTable.values()) {
              entry.cow = true;
            }
          } else {
            targetBackingId = null;
            sourceBackingId = oldMapping.sourceBackingId ?? oldMapping.backingId;
            for (const [pageIndex, entry] of oldMapping.pageTable) {
              const backing = this.requireBacking(entry.backingId);
              this.pmm.addPageRef(backing, entry.pageIndex, 1);
              pageTable.set(pageIndex, { backingId: entry.backingId, pageIndex: entry.pageIndex, cow: false });
            }
          }
          const replacement = this.makeMapping(
            state,
            oldMapping.address,
            oldMapping.length,
            oldMapping.offset,
            baseBacking,
            acceptedRights,
            shared,
            sourceBackingId,
            targetBackingId,
            pageTable,
          );
          state.mappings.push(replacement);
          state.mappings.sort((left, right): number => left.address < right.address ? -1 : left.address > right.address ? 1 : 0);
          this.rememberRetiredMapping(state.id, oldMapping);
          this.sealRetiredMapping(state.id, oldMapping, "revoke");
          return replacement.generation;
        }

        public unmap(space: VirtualSpace, address: bigint, length: bigint): UnmapResult {
          const state = this.requireLiveSpace(space);
          const mapping = this.findMapping(state, address, length);
          if (mapping === null) {
            throw new MemoryError("FAULT", "unmap range is not wholly mapped");
          }
          const exact = mapping.address === address && mapping.length === length;
          if (!exact) {
            throw new MemoryError("INVALID", "partial unmap requires splitting the mapping; use exact range");
          }
          mapping.valid = false;
          mapping.revoking = true;
          const index = state.mappings.indexOf(mapping);
          if (index >= 0) {
            state.mappings.splice(index, 1);
          }
          state.epoch += 1;
          state.translations.clear();
          state.mappedBytes -= mapping.length;
          this.removeReservationRange(state, address, address + length);
          this.rememberRetiredMapping(state.id, mapping);
          const barrier = this.sealRetiredMapping(state.id, mapping, "revoke");
          return { epoch: state.epoch, barrier };
        }

        private cleanupMapping(mapping: MappingState): void {
          for (const entry of mapping.pageTable.values()) {
            const backing = this.backings.get(entry.backingId);
            if (backing !== undefined) {
              this.pmm.releasePageRef(backing, entry.pageIndex, 1);
            }
          }
          mapping.pageTable.clear();
          for (const id of mapping.ownedBackings) {
            const remaining = (this.ownedUses.get(id) ?? 1) - 1;
            if (remaining > 0) {
              this.ownedUses.set(id, remaining);
              continue;
            }
            this.ownedUses.delete(id);
            const backing = this.backings.get(id);
            if (backing === undefined) {
              continue;
            }
            try {
              this.pmm.free(backing);
              this.backings.delete(id);
            } catch (error: unknown) {
              if (!(error instanceof MemoryError) || error.code !== "BUSY") {
                throw error;
              }
            }
          }
          mapping.ownedBackings.clear();
          mapping.leases.clear();
        }

        private forgetRetiredMapping(spaceId: number, mapping: MappingState): void {
          const list = this.retiredMappings.get(spaceId);
          if (list === undefined) {
            return;
          }
          const index = list.indexOf(mapping);
          if (index >= 0) {
            list.splice(index, 1);
          }
          if (list.length === 0) {
            this.retiredMappings.delete(spaceId);
          }
        }

        private sealRetiredMapping(spaceId: number, mapping: MappingState, kind: CompletionKind): CompletionBarrierHandle {
          const leases = [...mapping.leases];
          return this.barrier.seal(kind, leases.map((lease): CompletionLease => lease.barrierLease), (): void => {
            this.cleanupMapping(mapping);
            this.forgetRetiredMapping(spaceId, mapping);
          });
        }

        public translate(space: VirtualSpace, address: bigint, length: bigint, rightsNeeded = 0): Translation {
          const state = this.requireLiveSpace(space);
          const mapping = this.findMapping(state, address, length);
          if (mapping === null || mapping.revoking) {
            throw new MemoryError("STALE", "address range has no current mapping");
          }
          if ((mapping.rights & rightsNeeded) !== rightsNeeded) {
            throw new MemoryError("FAULT", "mapping rights do not cover translation request");
          }
          const key = `${String(state.epoch)}:${String(mapping.id)}:${String(mapping.generation)}:${address.toString()}:${length.toString()}:${String(rightsNeeded)}`;
          const cached = state.translations.get(key);
          if (cached !== undefined) {
            return cached;
          }
          const translation: Translation = {
            spaceId: state.id,
            epoch: state.epoch,
            mappingId: mapping.id,
            generation: mapping.generation,
            address,
            length,
            rights: mapping.rights,
          };
          if (state.translations.size >= TranslationCacheMax) {
            const oldest = state.translations.keys().next().value;
            if (oldest !== undefined) {
              state.translations.delete(oldest);
            }
          }
          state.translations.set(key, translation);
          return translation;
        }

        public isCurrent(space: VirtualSpace, address: bigint, generation: number): boolean {
          const state = this.spaces.get(space.id);
          if (state === undefined || state.destroyed) {
            return false;
          }
          const mapping = this.findMapping(state, address, 1n);
          return mapping !== null && !mapping.revoking && mapping.generation === generation;
        }

        public currentEpoch(space: VirtualSpace): number {
          return this.requireSpace(space).epoch;
        }

        public acquireLease(
          space: VirtualSpace,
          address: bigint,
          length: bigint,
          core = 0,
          rightsNeeded = MemoryRightRead,
        ): AccessLease {
          const state = this.requireLiveSpace(space);
          const mapping = this.findMapping(state, address, length);
          if (mapping === null || mapping.revoking) {
            throw new MemoryError("STALE", "mapping was sealed or does not exist");
          }
          if ((mapping.rights & rightsNeeded) !== rightsNeeded) {
            throw new MemoryError("FAULT", "lease rights are not granted by the mapping");
          }
          if (!Number.isSafeInteger(core) || core < 0) {
            throw new MemoryError("INVALID", "core index is invalid");
          }
          const backing = this.requireBacking(mapping.backingId);
          if (this.unpluggedNodes.has(backing.node)) {
            throw new MemoryError("BUSY", "node is draining");
          }
          const leaseId = this.nextLeaseId;
          this.nextLeaseId += 1;
          const barrierLease = this.barrier.registerLease(`space:${String(state.id)}:mapping:${String(mapping.generation)}`);
          const lease: VirtualLeaseState = {
            id: leaseId,
            spaceId: state.id,
            mappingId: mapping.id,
            generation: mapping.generation,
            address,
            length,
            rights: rightsNeeded,
            core,
            mapping,
            barrierLease,
            active: true,
          };
          mapping.leases.add(lease);
          return {
            id: leaseId,
            spaceId: state.id,
            mappingId: mapping.id,
            generation: mapping.generation,
            address,
            length,
            rights: rightsNeeded,
            core,
            get active(): boolean {
              return lease.active;
            },
          };
        }

        public completeLease(space: VirtualSpace, lease: AccessLease): boolean {
          const state = this.spaces.get(space.id);
          if (state === undefined) {
            return false;
          }
          for (const mapping of [...state.mappings, ...(this.retiredMappings.get(state.id) ?? [])]) {
            for (const item of mapping.leases) {
              if (item.id !== lease.id) {
                continue;
              }
              if (!item.active) {
                return false;
              }
              item.active = false;
              mapping.leases.delete(item);
              this.barrier.complete(item.barrierLease);
              return true;
            }
          }
          return false;
        }

        private readonly retiredMappings = new Map<number, MappingState[]>();

        private rememberRetiredMapping(spaceId: number, mapping: MappingState): void {
          const list = this.retiredMappings.get(spaceId) ?? [];
          list.push(mapping);
          this.retiredMappings.set(spaceId, list);
        }

        public readLease(space: VirtualSpace, lease: AccessLease, offset: bigint, length: bigint): Uint8Array {
          const item = this.findLease(space, lease);
          if (item === null) {
            throw new MemoryError("STALE", "lease is no longer active");
          }
          const range = checkedByteRange(offset, length);
          if (range === null || range.start < 0n || range.end > item.length) {
            throw new MemoryError("INVALID", "lease read is outside lease range");
          }
          if ((item.rights & MemoryRightRead) === 0) {
            throw new MemoryError("FAULT", "lease has no read right");
          }
          if (length > 268435456n) {
            throw new MemoryError("INVALID", "lease read length exceeds bounded buffer");
          }
          const out = new Uint8Array(Number(length));
          const base = item.address + offset;
          let written = 0;
          for (let local = 0n; local < length; local += BigInt(Math.min(Number(length - local), this.pageBytes))) {
            const at = base + local;
            const pageIndex = (at - item.mapping.address) / this.pageSize;
            const inPage = Number((at - item.mapping.address) % this.pageSize);
            const take = Math.min(this.pageBytes - inPage, Number(length - local));
            const bytes = this.readPage(item.mapping, pageIndex, inPage, take);
            out.set(bytes, written);
            written += take;
          }
          return out;
        }

        private findLease(space: VirtualSpace, lease: AccessLease): VirtualLeaseState | null {
          const state = this.spaces.get(space.id);
          if (state === undefined) {
            return null;
          }
          const mappings = [...state.mappings, ...(this.retiredMappings.get(space.id) ?? [])];
          for (const mapping of mappings) {
            for (const item of mapping.leases) {
              if (item.id === lease.id && item.active) {
                return item;
              }
            }
          }
          return null;
        }

        public async sync(
          space: VirtualSpace,
          address: bigint,
          length: bigint,
          options: { readonly onWrite?: (batch: { readonly offset: bigint; readonly bytes: Uint8Array }) => Promise<void> | void } = {},
        ): Promise<bigint> {
          const state = this.requireLiveSpace(space);
          if (length < 1n) {
            throw new MemoryError("INVALID", "sync length must be positive");
          }
          let total = 0n;
          for (const segment of this.segmentsFor(state, address, length, false)) {
            const lease = this.acquireLease(space, segment.address, segment.length, 0, MemoryRightRead);
            try {
              const mapping = segment.mapping;
              if (mapping.shared) {
                const backing = this.requireBacking(mapping.sourceBackingId ?? mapping.backingId);
                const offset = mapping.offset + segment.offset;
                total += await this.pmm.sync(backing, offset, segment.length, options);
              } else {
                const targetId = mapping.targetBackingId;
                if (targetId === null) {
                  continue;
                }
                const target = this.requireBacking(targetId);
                total += await this.pmm.sync(target, segment.offset, segment.length, options);
              }
            } finally {
              this.completeLease(space, lease);
            }
          }
          return total;
        }

        public prefetch(
          space: VirtualSpace,
          address: bigint,
          length: bigint,
          onRun: (run: PrefetchRun) => void = (): void => undefined,
        ): bigint {
          const state = this.requireLiveSpace(space);
          let scheduled = 0n;
          for (const segment of this.segmentsFor(state, address, length, false)) {
            const mapping = segment.mapping;
            let cursor = segment.address;
            const end = segment.address + segment.length;
            let runStart: bigint | null = null;
            let runEnd = 0n;
            const emitRun = (start: bigint, stop: bigint): void => {
              onRun({
                spaceId: state.id,
                mappingId: mapping.id,
                generation: mapping.generation,
                address: start,
                length: stop - start,
                backingKind: "file",
              });
            };
            while (cursor < end) {
              const mappingOffset = cursor - mapping.address;
              const pageIndex = mappingOffset / this.pageSize;
              const pageLimit = mapping.address + (pageIndex + 1n) * this.pageSize;
              const pageEnd = end < pageLimit ? end : pageLimit;
              const pageLength = pageEnd - cursor;
              let backing: BackingHandle;
              let backingPage: bigint;
              if (mapping.shared) {
                backing = this.requireBacking(mapping.sourceBackingId ?? mapping.backingId);
                backingPage = this.sourcePageIndex(mapping, pageIndex);
              } else {
                const entry = mapping.pageTable.get(pageIndex);
                if (entry !== undefined) {
                  backing = this.requireBacking(entry.backingId);
                  backingPage = entry.pageIndex;
                } else if (mapping.sourceBackingId !== null) {
                  backing = this.requireBacking(mapping.sourceBackingId);
                  backingPage = this.sourcePageIndex(mapping, pageIndex);
                } else {
                  cursor = pageEnd;
                  continue;
                }
              }
              const missing = (backing.kind === "file" && !this.pmm.pageResident(backing, backingPage))
                || (!this.pmm.pageCommitted(backing, backingPage) && backing.kind === "file");
              if (missing) {
                if (runStart !== null && pageEnd - runStart > this.extentBytes) {
                  emitRun(runStart, runEnd);
                  runStart = null;
                }
                runStart ??= cursor;
                runEnd = pageEnd;
                scheduled += pageLength;
              } else if (runStart !== null) {
                emitRun(runStart, runEnd);
                runStart = null;
              }
              cursor = pageEnd;
            }
            if (runStart !== null) {
              emitRun(runStart, runEnd);
            }
          }
          return scheduled;
        }

        public cloneSpace(space: VirtualSpace): VirtualSpace {
          const parent = this.requireLiveSpace(space);
          const child = this.createSpace();
          const childState = this.requireLiveSpace(child);
          childState.epoch = 1;
          for (const reservation of parent.reservations) {
            childState.reservations.push({ start: reservation.start, end: reservation.end });
          }
          for (const mapping of parent.mappings) {
            if (!mapping.valid) {
              continue;
            }
            const baseBacking = this.requireBacking(mapping.backingId);
            const pageTable = new Map<bigint, PageRef>();
            let sourceBackingId = mapping.sourceBackingId;
            let targetBackingId = mapping.targetBackingId;
            if (mapping.shared) {
              for (const [pageIndex, entry] of mapping.pageTable) {
                const backing = this.requireBacking(entry.backingId);
                this.pmm.addPageRef(backing, entry.pageIndex, 1);
                pageTable.set(pageIndex, { backingId: entry.backingId, pageIndex: entry.pageIndex, cow: false });
              }
            } else {
              const target = this.allocateBacking(mapping.length, baseBacking.node, "anon", { managed: true });
              targetBackingId = target.id;
              sourceBackingId = mapping.sourceBackingId;
              for (const [pageIndex, entry] of mapping.pageTable) {
                const backing = this.requireBacking(entry.backingId);
                this.pmm.addPageRef(backing, entry.pageIndex, 1);
                pageTable.set(pageIndex, { backingId: entry.backingId, pageIndex: entry.pageIndex, cow: true });
                entry.cow = true;
              }
              const parentTarget = this.allocateBacking(mapping.length, baseBacking.node, "anon", { managed: true });
              this.addOwned(mapping, parentTarget.id);
              mapping.targetBackingId = parentTarget.id;
              mapping.generation += 1;
              parent.epoch += 1;
              parent.translations.clear();
            }
            const created = this.makeMapping(
              childState,
              mapping.address,
              mapping.length,
              mapping.offset,
              baseBacking,
              mapping.rights,
              mapping.shared,
              sourceBackingId,
              targetBackingId,
              pageTable,
            );
            childState.mappings.push(created);
            childState.mappedBytes += mapping.length;
          }
          childState.mappings.sort((left, right): number => left.address < right.address ? -1 : left.address > right.address ? 1 : 0);
          return child;
        }

        public destroySpace(space: VirtualSpace): CompletionBarrierHandle {
          const state = this.requireSpace(space);
          if (state.destroyed) {
            return this.barrier.seal("exit", []);
          }
          state.destroyed = true;
          state.epoch += 1;
          state.translations.clear();
          const leases: CompletionLease[] = [];
          for (const mapping of state.mappings) {
            mapping.valid = false;
            mapping.revoking = true;
            for (const lease of mapping.leases) {
              leases.push(lease.barrierLease);
            }
            this.rememberRetiredMapping(state.id, mapping);
          }
          state.mappings.splice(0, state.mappings.length);
          state.mappedBytes = 0n;
          return this.barrier.seal("exit", leases, (): void => {
            const retired = this.retiredMappings.get(state.id) ?? [];
            for (const mapping of retired) {
              this.cleanupMapping(mapping);
            }
            this.retiredMappings.delete(state.id);
          });
        }

        public unplugNode(node: number): CompletionBarrierHandle {
          if (!Number.isSafeInteger(node) || node < 1 || node > this.pmm.nodes) {
            throw new MemoryError("INVALID", "node is outside configured nodes");
          }
          this.unpluggedNodes.add(node);
          const leases: CompletionLease[] = [...this.pmm.leasesOnNode(node)];
          for (const state of this.spaces.values()) {
            const mappings = [...state.mappings, ...(this.retiredMappings.get(state.id) ?? [])];
            for (const mapping of mappings) {
              const backing = this.backings.get(mapping.backingId);
              if (backing?.node !== node) {
                continue;
              }
              for (const lease of mapping.leases) {
                leases.push(lease.barrierLease);
              }
            }
          }
          return this.barrier.seal("hot-unplug", leases);
        }

        public stats(): VirtualStats {
          const physical = this.pmm.stats();
          let activeLeases = 0;
          for (const state of this.spaces.values()) {
            const mappings = [...state.mappings, ...(this.retiredMappings.get(state.id) ?? [])];
            for (const mapping of mappings) {
              activeLeases += mapping.leases.size;
            }
          }
          return {
            spaces: this.spaces.size,
            activeLeases,
            residentBytes: physical.residentBytes,
            committedBytes: physical.committedBytes,
            pinnedBytes: physical.pinnedBytes,
            pageCacheBytes: physical.residentBytes,
          };
        }

        public backingOf(id: number): BackingHandle {
          return this.requireBacking(id);
        }

        public reservationCount(space: VirtualSpace): number {
          return this.requireSpace(space).reservations.length;
        }
      }

      export class VirtualSpace {
        public readonly id: number;
        private readonly manager: VirtualMemoryManager;

        public constructor(manager: VirtualMemoryManager, id: number) {
          this.manager = manager;
          this.id = id;
        }

        public reserve(base: bigint, length: bigint | number): bigint {
          const size = toByteU64(length);
          if (size === null) {
            throw new MemoryError("INVALID", "reserve length is not u64");
          }
          return this.manager.reserve(this, base, size);
        }

        public map(
          address: bigint,
          backing: BackingHandle,
          offset: bigint,
          length: bigint,
          rights: number,
        ): number {
          return this.manager.map(this, address, backing, offset, length, rights);
        }

        public mapAnonymous(address: bigint, length: bigint, rights: number, node = 1): number {
          return this.manager.mapAnonymous(this, address, length, rights, node);
        }

        public protect(address: bigint, length: bigint, rights: number): number {
          return this.manager.protect(this, address, length, rights);
        }

        public unmap(address: bigint, length: bigint): UnmapResult {
          return this.manager.unmap(this, address, length);
        }

        public read(address: bigint, length: bigint | number): Uint8Array {
          return this.manager.read(this, address, length);
        }

        public write(address: bigint, bytes: Uint8Array): void {
          this.manager.write(this, address, bytes);
        }

        public translate(address: bigint, length: bigint, rightsNeeded = 0): Translation {
          return this.manager.translate(this, address, length, rightsNeeded);
        }

        public current(address: bigint, generation: number): boolean {
          return this.manager.isCurrent(this, address, generation);
        }

        public epoch(): number {
          return this.manager.currentEpoch(this);
        }

        public acquireLease(address: bigint, length: bigint, core = 0, rightsNeeded = MemoryRightRead): AccessLease {
          return this.manager.acquireLease(this, address, length, core, rightsNeeded);
        }

        public completeLease(lease: AccessLease): boolean {
          return this.manager.completeLease(this, lease);
        }

        public readLease(lease: AccessLease, offset: bigint, length: bigint): Uint8Array {
          return this.manager.readLease(this, lease, offset, length);
        }

        public async sync(
          address: bigint,
          length: bigint,
          options: { readonly onWrite?: (batch: { readonly offset: bigint; readonly bytes: Uint8Array }) => Promise<void> | void } = {},
        ): Promise<bigint> {
          return await this.manager.sync(this, address, length, options);
        }

        public prefetch(address: bigint, length: bigint, onRun: (run: PrefetchRun) => void = (): void => undefined): bigint {
          return this.manager.prefetch(this, address, length, onRun);
        }

        public clone(): VirtualSpace {
          return this.manager.cloneSpace(this);
        }

        public destroy(): CompletionBarrierHandle {
          return this.manager.destroySpace(this);
        }
      }

      export function createVirtualMemory(config: Zmp2Config): VirtualMemoryManager {
        return new VirtualMemoryManager(config);
      }
    }
  }
}
