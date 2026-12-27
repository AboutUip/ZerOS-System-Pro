/**
 * @module ZerOS.Hardware.Memory.PhysicalMemory
 * @description ZPMM2 参考物理内存管理：按需元数据、提交预算、pin 租约、脏区回写与分区回收
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 实现 ZPMM2 的分区分配、按页提交、固定页租约、丢弃/回收、usage 快照，以及
 * 供 ZMP2 使用的页级脏区与共享回写基础。背书的虚拟大小、物理提交与实际
 * 驻留分开记账：alloc 只建立按需元数据，commit 消耗提交预算但不立即分配
 * 数据页，真正写入时才提交物理驻留页；pin 先提交再取引用，失败回滚。
 * 脏区按字节记录并合并区间；sync 只写回调用时仍保持同一字节版本的脏字节，
 * 不会用旧的整页副本覆盖并发更新；写回失败保留脏区。
 * 普通提交扣除监督保留，supervisor 提交可使用保留预算；物理驻留不足时
 * 先回收干净缓存页，仍不足返回 RESOURCE，不静默淘汰脏页或无限重试。
 */

import { ZerOS as AddressRoot } from "../Structure/ByteAddress";
import type { ZerOS as BarrierRoot } from "./CompletionBarrier";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      const checkedByteRange = AddressRoot.Hardware.Memory.checkedByteRange;
      const toByteU64 = AddressRoot.Hardware.Memory.toByteU64;
      const ByteAddressMax = AddressRoot.Hardware.Memory.ByteAddressMax;
      const ByteRangeEndMax = AddressRoot.Hardware.Memory.ByteRangeEndMax;
      type CompletionBarrier = BarrierRoot.Hardware.Memory.CompletionBarrier;
      type CompletionLease = BarrierRoot.Hardware.Memory.CompletionLease;

      export type MemoryErrorCode = "INVALID" | "NOTFOUND" | "BUSY" | "RESOURCE" | "FAULT" | "STALE";

      export class MemoryError extends Error {
        public readonly code: MemoryErrorCode;

        public constructor(code: MemoryErrorCode, message: string) {
          super(message);
          this.name = "MemoryError";
          this.code = code;
        }
      }

      export interface BackingStore {
        read(offset: bigint, length: number): Uint8Array;
        write(offset: bigint, bytes: Uint8Array): void;
      }

      /** 把一段固定 Uint8Array 包成 backing store；越界部分读成 0。 */
      export function createByteStore(bytes: Uint8Array, base = 0): BackingStore {
        return {
          read(offset: bigint, length: number): Uint8Array {
            const out = new Uint8Array(length);
            const start = Number(offset) - base;
            if (!Number.isFinite(start) || length < 1) {
              return out;
            }
            const from = Math.max(0, start);
            const to = Math.min(bytes.length, start + length);
            if (to > from) {
              out.set(bytes.subarray(from, to), from - start);
            }
            return out;
          },
          write(offset: bigint, data: Uint8Array): void {
            const start = Number(offset) - base;
            if (!Number.isFinite(start) || start < 0 || start + data.length > bytes.length) {
              throw new MemoryError("FAULT", "backing store write is outside the store");
            }
            bytes.set(data, start);
          },
        };
      }

      export interface Zpmm2Config {
        readonly physicalBytes: bigint;
        readonly commitBytes: bigint;
        readonly reserveBytes: bigint;
        readonly nodes: number;
        readonly pageBytes?: number;
        readonly nodeBytes?: readonly bigint[];
        readonly barrier?: CompletionBarrier;
      }

      export interface BackingHandle {
        readonly id: number;
        readonly length: bigint;
        readonly node: number;
        readonly pageBytes: number;
        readonly kind: "file" | "anon";
        readonly managed: boolean;
      }

      export interface PhysicalLease {
        readonly id: number;
        readonly backingId: number;
        readonly offset: bigint;
        readonly length: bigint;
        readonly supervisor: boolean;
        readonly owner: string;
        readonly node: number;
        readonly barrierLease: CompletionLease | null;
        released: boolean;
      }

      export interface UsageSnapshot {
        readonly allocated: bigint;
        readonly committed: bigint;
        readonly pinned: bigint;
        readonly reserved: bigint;
      }

      export interface MemoryStats {
        readonly residentBytes: bigint;
        readonly committedBytes: bigint;
        readonly normalCommittedBytes: bigint;
        readonly supervisorCommittedBytes: bigint;
        readonly pinnedBytes: bigint;
        readonly physicalBytes: bigint;
        readonly backingCount: number;
        readonly pageCount: number;
        readonly leaseCount: number;
        /** Dirty resident pages that currently hold their compact dirty bitset. */
        readonly dirtyPageCount: number;
        /** Exact heap bytes of compact dirty bitsets (1 bit per page byte; max residentBytes/8). */
        readonly dirtyMetadataBytes: bigint;
      }

      interface PageState {
        committed: boolean;
        supervisor: boolean;
        data: Uint8Array | null;
        /** One bit per page byte; 1/8 of the page data instead of dirty+versions byte arrays. */
        dirty: Uint8Array | null;
        mappingRefs: number;
        pinRefs: number;
      }

      interface BackingState {
        readonly handle: BackingHandle;
        readonly store: BackingStore | null;
        readonly pages: Map<bigint, PageState>;
      }

      interface SyncChunk {
        readonly backingId: number;
        readonly page: PageState;
        readonly pageOffset: bigint;
        readonly startByte: number;
        readonly offset: bigint;
        readonly bytes: Uint8Array;
      }

      function dirtyBit(bits: Uint8Array, byteIndex: number): boolean {
        const value = bits[byteIndex >> 3];
        return value !== undefined && (value & (1 << (byteIndex & 7))) !== 0;
      }

      function setDirtyBit(bits: Uint8Array, byteIndex: number): void {
        const at = byteIndex >> 3;
        bits[at] = (bits[at] ?? 0) | (1 << (byteIndex & 7));
      }

      function clearDirtyBit(bits: Uint8Array, byteIndex: number): void {
        const at = byteIndex >> 3;
        const value = bits[at];
        const mask = 1 << (byteIndex & 7);
        if (value !== undefined && (value & mask) !== 0) {
          bits[at] = value & ~mask;
        }
      }

      function isPowerOfTwo(value: number): boolean {
        return Number.isSafeInteger(value) && value > 0 && (value & (value - 1)) === 0;
      }

      function isPowerOfTwoBig(value: bigint): boolean {
        return value > 0n && (value & (value - 1n)) === 0n;
      }

      function allZero(bytes: Uint8Array): boolean {
        for (const byte of bytes) {
          if (byte !== 0) {
            return false;
          }
        }
        return true;
      }

      export class Zpmm2Memory {
        public readonly pageBytes: number;
        public readonly physicalBytes: bigint;
        public readonly commitBytes: bigint;
        public readonly reserveBytes: bigint;
        public readonly nodes: number;
        private readonly pageSize: bigint;
        private readonly dirtyMaskBytes: number;
        private readonly nodeCap: bigint[];
        private readonly backingByNode: Set<number>[] = [];
        private readonly nodeAllocated: bigint[];
        private readonly nodeCommitted: bigint[];
        private readonly backings = new Map<number, BackingState>();
        private readonly leases = new Map<number, PhysicalLease>();
        private readonly completionBarrier: CompletionBarrier | null;
        private nextBackingId = 1;
        private nextLeaseId = 1;

        private allocatedBytes = 0n;
        private committedBytes = 0n;
        private normalCommittedBytes = 0n;
        private supervisorCommittedBytes = 0n;
        private pinnedBytes = 0n;
        private residentBytes = 0n;

        public constructor(config: Zpmm2Config) {
          const pageBytes = config.pageBytes ?? 4096;
          if (!Number.isSafeInteger(pageBytes) || pageBytes < 256 || !isPowerOfTwo(pageBytes)) {
            throw new MemoryError("INVALID", "pageBytes must be a power of two >= 256");
          }
          if (config.physicalBytes < 1n || config.physicalBytes > ByteAddressMax) {
            throw new MemoryError("INVALID", "physicalBytes is outside u64 positive range");
          }
          if (config.commitBytes < 1n || config.commitBytes > ByteAddressMax) {
            throw new MemoryError("INVALID", "commitBytes is outside u64 positive range");
          }
          if (config.reserveBytes < 1n || config.reserveBytes >= config.commitBytes) {
            throw new MemoryError("INVALID", "reserveBytes must satisfy 0 < reserveBytes < commitBytes");
          }
          if (!Number.isSafeInteger(config.nodes) || config.nodes < 1) {
            throw new MemoryError("INVALID", "nodes must be a positive integer");
          }
          this.pageBytes = pageBytes;
          this.pageSize = BigInt(pageBytes);
          this.dirtyMaskBytes = (pageBytes + 7) >> 3;
          this.physicalBytes = config.physicalBytes;
          this.commitBytes = config.commitBytes;
          this.reserveBytes = config.reserveBytes;
          this.nodes = config.nodes;
          this.completionBarrier = config.barrier ?? null;
          this.nodeCap = [];
          this.nodeAllocated = [];
          this.nodeCommitted = [];
          for (let node = 0; node < config.nodes; node += 1) {
            const cap = config.nodeBytes?.[node] ?? (config.commitBytes > config.physicalBytes ? config.commitBytes : config.physicalBytes);
            if (cap < 1n || cap > ByteAddressMax) {
              throw new MemoryError("INVALID", `node ${String(node + 1)} capacity is outside u64 positive range`);
            }
            this.nodeCap.push(cap);
            this.nodeAllocated.push(0n);
            this.nodeCommitted.push(0n);
            this.backingByNode.push(new Set<number>());
          }
        }

        private requireBacking(backing: BackingHandle): BackingState {
          const state = this.backings.get(backing.id);
          if (state === undefined) {
            throw new MemoryError("NOTFOUND", "backing object does not exist");
          }
          return state;
        }

        private requireNode(node: number): number {
          if (!Number.isSafeInteger(node) || node < 1 || node > this.nodes) {
            throw new MemoryError("INVALID", `node must be in 1..${String(this.nodes)}`);
          }
          return node - 1;
        }

        private ensurePage(state: BackingState, index: bigint): PageState {
          const existing = state.pages.get(index);
          if (existing !== undefined) {
            return existing;
          }
          const page: PageState = {
            committed: false,
            supervisor: false,
            data: null,
            dirty: null,
            mappingRefs: 0,
            pinRefs: 0,
          };
          state.pages.set(index, page);
          return page;
        }

        private hasDirty(page: PageState): boolean {
          if (page.dirty === null || page.data === null) {
            return false;
          }
          for (const byte of page.dirty) {
            if (byte !== 0) {
              return true;
            }
          }
          return false;
        }

        public alloc(
          length: bigint | number,
          alignment?: bigint | number,
          node = 0,
          options: { readonly kind?: "file" | "anon"; readonly store?: BackingStore; readonly managed?: boolean } = {},
        ): BackingHandle {
          const requested = toByteU64(length);
          if (requested === null || requested < 1n) {
            throw new MemoryError("INVALID", "alloc length must be a positive u64");
          }
          const align = toByteU64(alignment ?? BigInt(this.pageBytes));
          if (align === null || !isPowerOfTwoBig(align)) {
            throw new MemoryError("INVALID", "alloc alignment must be a power of two");
          }
          const rounded = ((requested + this.pageSize - 1n) / this.pageSize) * this.pageSize;
          const range = checkedByteRange(0n, rounded);
          if (range === null || range.end > ByteRangeEndMax) {
            throw new MemoryError("INVALID", "alloc length overflows u64");
          }
          let chosen = node;
          if (chosen === 0) {
            chosen = 0;
            for (let index = 0; index < this.nodes; index += 1) {
              const allocated = this.nodeAllocated[index];
              const capacity = this.nodeCap[index];
              if (allocated !== undefined && capacity !== undefined && allocated + rounded <= capacity) {
                chosen = index + 1;
                break;
              }
            }
            if (chosen === 0) {
              throw new MemoryError("RESOURCE", "no partition has room for the backing object");
            }
          }
          const nodeIndex = this.requireNode(chosen);
          const used = this.nodeAllocated[nodeIndex] ?? 0n;
          if (used + rounded > (this.nodeCap[nodeIndex] ?? 0n)) {
            throw new MemoryError("RESOURCE", "partition backing capacity is exhausted");
          }
          const handle: BackingHandle = {
            id: this.nextBackingId,
            length: rounded,
            node: chosen,
            pageBytes: this.pageBytes,
            kind: options.kind ?? "anon",
            managed: options.managed === true,
          };
          this.nextBackingId += 1;
          const state: BackingState = {
            handle,
            store: options.store ?? null,
            pages: new Map<bigint, PageState>(),
          };
          this.backings.set(handle.id, state);
          this.backingByNode[nodeIndex]?.add(handle.id);
          this.nodeAllocated[nodeIndex] = used + rounded;
          this.allocatedBytes += rounded;
          return handle;
        }

        private validateRange(backing: BackingHandle, offset: bigint, length: bigint, pageAligned: boolean): void {
          this.requireBacking(backing);
          const range = checkedByteRange(offset, length);
          if (range === null || length < 1n || range.end > backing.length) {
            throw new MemoryError("INVALID", "range is outside the backing object");
          }
          if (pageAligned && (!pageAlignedValue(offset, this.pageSize) || !pageAlignedValue(length, this.pageSize))) {
            throw new MemoryError("INVALID", "range must be page aligned");
          }
        }

        public commit(
          backing: BackingHandle,
          offset: bigint,
          length: bigint,
          options: { readonly supervisor?: boolean } = {},
        ): bigint {
          const state = this.requireBacking(backing);
          this.validateRange(backing, offset, length, true);
          const startPage = offset / this.pageSize;
          const count = length / this.pageSize;
          const supervisor = options.supervisor === true;
          let newPages = 0n;
          for (let index = 0n; index < count; index += 1n) {
            const page = state.pages.get(startPage + index);
            if (page?.committed !== true) {
              newPages += 1n;
            }
          }
          if (newPages === 0n) {
            return 0n;
          }
          const add = newPages * this.pageSize;
          if (supervisor) {
            if (this.committedBytes + add > this.commitBytes) {
              throw new MemoryError("RESOURCE", "supervisor commit budget exceeds commitBytes");
            }
          } else if (this.normalCommittedBytes + add > this.commitBytes - this.reserveBytes) {
            throw new MemoryError("RESOURCE", "normal commit budget exceeds commitBytes - reserveBytes");
          }
          const nodeIndex = this.requireNode(backing.node);
          const nodeCommitted = this.nodeCommitted[nodeIndex] ?? 0n;
          if (nodeCommitted + add > (this.nodeCap[nodeIndex] ?? 0n)) {
            throw new MemoryError("RESOURCE", "partition commit capacity is exhausted");
          }
          for (let index = 0n; index < count; index += 1n) {
            const page = this.ensurePage(state, startPage + index);
            if (page.committed) {
              continue;
            }
            page.committed = true;
            page.supervisor = supervisor;
          }
          this.committedBytes += add;
          if (supervisor) {
            this.supervisorCommittedBytes += add;
          } else {
            this.normalCommittedBytes += add;
          }
          this.nodeCommitted[nodeIndex] = nodeCommitted + add;
          return add;
        }

        public commitPage(backing: BackingHandle, pageIndex: bigint, options: { readonly supervisor?: boolean } = {}): bigint {
          const offset = pageIndex * this.pageSize;
          return this.commit(backing, offset, this.pageSize, options);
        }

        private ensureResident(state: BackingState, page: PageState, pageIndex: bigint): void {
          if (page.data !== null) {
            return;
          }
          if (this.residentBytes + this.pageSize > this.physicalBytes) {
            this.reclaimClean(0, this.pageSize);
          }
          if (this.residentBytes + this.pageSize > this.physicalBytes) {
            throw new MemoryError("RESOURCE", "physical resident capacity is exhausted");
          }
          const data = new Uint8Array(this.pageBytes);
          if (state.handle.kind === "file" && state.store !== null) {
            const loaded = state.store.read(pageIndex * this.pageSize, this.pageBytes);
            data.set(loaded.subarray(0, this.pageBytes));
          }
          page.data = data;
          this.residentBytes += this.pageSize;
        }

        public read(backing: BackingHandle, offset: bigint, length: bigint | number): Uint8Array {
          const state = this.requireBacking(backing);
          const size = toByteU64(length);
          if (size === null) {
            throw new MemoryError("INVALID", "read length is not a u64");
          }
          if (size === 0n) {
            return new Uint8Array(0);
          }
          const range = checkedByteRange(offset, size);
          if (range === null || range.end > backing.length) {
            throw new MemoryError("INVALID", "read range is outside the backing object");
          }
          const count = Number(size);
          if (!Number.isSafeInteger(count) || count > 268435456) {
            throw new MemoryError("INVALID", "read length exceeds bounded buffer size");
          }
          const out = new Uint8Array(count);
          let cursor = offset;
          let written = 0;
          while (written < count) {
            const pageIndex = cursor / this.pageSize;
            const inPage = Number(cursor % this.pageSize);
            const take = Math.min(this.pageBytes - inPage, count - written);
            const page = state.pages.get(pageIndex);
            if (page?.committed === true) {
              if (page.data === null && state.handle.kind === "file") {
                this.ensureResident(state, page, pageIndex);
              }
              if (page.data !== null) {
                out.set(page.data.subarray(inPage, inPage + take), written);
              }
            }
            cursor += BigInt(take);
            written += take;
          }
          return out;
        }

        public write(backing: BackingHandle, offset: bigint, bytes: Uint8Array): void {
          const state = this.requireBacking(backing);
          if (bytes.length === 0) {
            return;
          }
          const size = BigInt(bytes.length);
          const range = checkedByteRange(offset, size);
          if (range === null || range.end > backing.length) {
            throw new MemoryError("INVALID", "write range is outside the backing object");
          }
          const pagesToTouch: bigint[] = [];
          let cursor = offset;
          let consumed = 0;
          while (consumed < bytes.length) {
            const pageIndex = cursor / this.pageSize;
            const inPage = Number(cursor % this.pageSize);
            const take = Math.min(this.pageBytes - inPage, bytes.length - consumed);
            const page = state.pages.get(pageIndex);
            if (page?.committed !== true) {
              throw new MemoryError("FAULT", "write touches an uncommitted page");
            }
            pagesToTouch.push(pageIndex);
            cursor += BigInt(take);
            consumed += take;
          }
          const missingResident = (): number => {
            let missing = 0;
            for (const pageIndex of pagesToTouch) {
              if (state.pages.get(pageIndex)?.data === null) {
                missing += 1;
              }
            }
            return missing;
          };
          while (this.residentBytes + BigInt(missingResident()) * this.pageSize > this.physicalBytes) {
            const deficit = this.residentBytes + BigInt(missingResident()) * this.pageSize - this.physicalBytes;
            if (this.reclaimClean(0, deficit) === 0n) {
              throw new MemoryError("RESOURCE", "physical resident capacity is exhausted");
            }
          }
          const allocated: { readonly page: PageState; readonly pageIndex: bigint }[] = [];
          try {
            for (const pageIndex of pagesToTouch) {
              const page = state.pages.get(pageIndex);
              if (page === undefined) {
                throw new MemoryError("FAULT", "write touches a missing page");
              }
              if (page.data === null) {
                this.ensureResident(state, page, pageIndex);
                allocated.push({ page, pageIndex });
              }
            }
          } catch (error: unknown) {
            for (const item of allocated) {
              if (item.page.data !== null) {
                this.residentBytes -= this.pageSize;
                item.page.data = null;
              }
            }
            throw error;
          }
          let writeCursor = offset;
          let writeConsumed = 0;
          while (writeConsumed < bytes.length) {
            const pageIndex = writeCursor / this.pageSize;
            const inPage = Number(writeCursor % this.pageSize);
            const take = Math.min(this.pageBytes - inPage, bytes.length - writeConsumed);
            const page = state.pages.get(pageIndex);
            if (page?.data === undefined || page.data === null) {
              throw new MemoryError("FAULT", "write page is not resident");
            }
            page.dirty ??= new Uint8Array(this.dirtyMaskBytes);
            page.data.set(bytes.subarray(writeConsumed, writeConsumed + take), inPage);
            for (let index = 0; index < take; index += 1) {
              setDirtyBit(page.dirty, inPage + index);
            }
            writeCursor += BigInt(take);
            writeConsumed += take;
          }
        }

        public pin(
          backing: BackingHandle,
          offset: bigint,
          length: bigint,
          options: { readonly supervisor?: boolean; readonly owner?: string } = {},
        ): PhysicalLease {
          const state = this.requireBacking(backing);
          this.validateRange(backing, offset, length, true);
          const supervisor = options.supervisor === true;
          const startPage = offset / this.pageSize;
          const count = length / this.pageSize;
          const newlyCommittedPages: bigint[] = [];
          for (let index = 0n; index < count; index += 1n) {
            const page = state.pages.get(startPage + index);
            if (page?.committed !== true) {
              newlyCommittedPages.push(startPage + index);
            }
          }
          const newlyCommitted = this.commit(backing, offset, length, { supervisor });
          const pinnedPages: bigint[] = [];
          try {
            for (let index = 0n; index < count; index += 1n) {
              const page = state.pages.get(startPage + index);
              if (page?.committed !== true) {
                throw new MemoryError("FAULT", "pin range is not committed");
              }
              if (page.pinRefs === 0) {
                this.pinnedBytes += this.pageSize;
              }
              page.pinRefs += 1;
              pinnedPages.push(startPage + index);
            }
          } catch (error: unknown) {
            for (const pageIndex of pinnedPages) {
              const page = state.pages.get(pageIndex);
              if (page !== undefined && page.pinRefs > 0) {
                page.pinRefs -= 1;
                if (page.pinRefs === 0) {
                  this.pinnedBytes -= this.pageSize;
                }
              }
            }
            if (newlyCommitted > 0n) {
              for (const pageIndex of newlyCommittedPages) {
                const page = state.pages.get(pageIndex);
                if (page?.committed === true) {
                  page.committed = false;
                  page.supervisor = false;
                }
              }
              this.committedBytes -= newlyCommitted;
              if (supervisor) {
                this.supervisorCommittedBytes -= newlyCommitted;
              } else {
                this.normalCommittedBytes -= newlyCommitted;
              }
              const nodeIndex = this.requireNode(state.handle.node);
              this.nodeCommitted[nodeIndex] = (this.nodeCommitted[nodeIndex] ?? 0n) - newlyCommitted;
            }
            throw error;
          }
          const lease: PhysicalLease = {
            id: this.nextLeaseId,
            backingId: backing.id,
            offset,
            length,
            supervisor,
            owner: options.owner ?? "pin",
            node: backing.node,
            barrierLease: this.completionBarrier === null ? null : this.completionBarrier.registerLease(`pin:${String(backing.id)}`),
            released: false,
          };
          this.nextLeaseId += 1;
          this.leases.set(lease.id, lease);
          return lease;
        }

        public unpin(lease: PhysicalLease): void {
          const stored = this.leases.get(lease.id);
          if (stored === undefined || stored.released) {
            throw new MemoryError("STALE", "pin lease was already released");
          }
          const state = this.backings.get(stored.backingId);
          if (state !== undefined) {
            const startPage = stored.offset / this.pageSize;
            const count = stored.length / this.pageSize;
            for (let index = 0n; index < count; index += 1n) {
              const page = state.pages.get(startPage + index);
              if (page === undefined) {
                continue;
              }
              page.pinRefs -= 1;
              if (page.pinRefs === 0) {
                this.pinnedBytes -= this.pageSize;
              }
            }
          }
          stored.released = true;
          lease.released = true;
          if (stored.barrierLease !== null && this.completionBarrier !== null) {
            this.completionBarrier.complete(stored.barrierLease);
          }
          this.leases.delete(stored.id);
        }

        public leasesOnNode(node: number): readonly CompletionLease[] {
          const result: CompletionLease[] = [];
          for (const lease of this.leases.values()) {
            if (lease.node === node && lease.barrierLease !== null) {
              result.push(lease.barrierLease);
            }
          }
          return result;
        }

        public dirtyRanges(backing: BackingHandle, offset = 0n, length = backing.length): readonly { readonly start: bigint; readonly end: bigint }[] {
          const state = this.requireBacking(backing);
          this.validateRange(backing, offset, length, false);
          const ranges: { start: bigint; end: bigint }[] = [];
          const startPage = offset / this.pageSize;
          const endPage = (offset + length + this.pageSize - 1n) / this.pageSize;
          for (let pageIndex = startPage; pageIndex < endPage; pageIndex += 1n) {
            const page = state.pages.get(pageIndex);
            if (page === undefined) {
              continue;
            }
            if (!page.committed || page.dirty === null) {
              continue;
            }
            const pageStart = pageIndex * this.pageSize;
            const fromBig = offset > pageStart ? offset - pageStart : 0n;
            const toBig = offset + length - pageStart < this.pageSize ? offset + length - pageStart : this.pageSize;
            const from = Number(fromBig);
            const to = Number(toBig);
            let runStart = -1;
            for (let index = from; index < to; index += 1) {
              if (dirtyBit(page.dirty, index)) {
                if (runStart < 0) {
                  runStart = index;
                }
              } else if (runStart >= 0) {
                const start = pageStart + BigInt(runStart);
                const end = pageStart + BigInt(index);
                const last = ranges[ranges.length - 1];
                if (last?.end === start) {
                  ranges[ranges.length - 1] = { start: last.start, end };
                } else {
                  ranges.push({ start, end });
                }
                runStart = -1;
              }
            }
            if (runStart >= 0) {
              const start = pageStart + BigInt(runStart);
              const end = pageStart + BigInt(to);
              const last = ranges[ranges.length - 1];
              if (last?.end === start) {
                ranges[ranges.length - 1] = { start: last.start, end };
              } else {
                ranges.push({ start, end });
              }
            }
          }
          return ranges;
        }

        public async sync(
          backing: BackingHandle,
          offset: bigint,
          length: bigint,
          options: { readonly onWrite?: (batch: { readonly offset: bigint; readonly bytes: Uint8Array }) => Promise<void> | void } = {},
        ): Promise<bigint> {
          const state = this.requireBacking(backing);
          this.validateRange(backing, offset, length, false);
          if (state.store === null) {
            return 0n;
          }
          const chunks: SyncChunk[] = [];
          const startPage = offset / this.pageSize;
          const endPage = (offset + length + this.pageSize - 1n) / this.pageSize;
          for (let pageIndex = startPage; pageIndex < endPage; pageIndex += 1n) {
            const page = state.pages.get(pageIndex);
            if (page === undefined) {
              continue;
            }
            if (page.dirty === null || page.data === null) {
              continue;
            }
            const pageStart = pageIndex * this.pageSize;
            const fromBig = offset > pageStart ? offset - pageStart : 0n;
            const toBig = offset + length - pageStart < this.pageSize ? offset + length - pageStart : this.pageSize;
            const from = Number(fromBig);
            const to = Number(toBig);
            let runStart = -1;
            for (let index = from; index <= to; index += 1) {
              const dirty = index < to && dirtyBit(page.dirty, index);
              if (dirty && runStart < 0) {
                runStart = index;
              } else if (!dirty && runStart >= 0) {
                const bytes = page.data.slice(runStart, index);
                chunks.push({
                  backingId: backing.id,
                  page,
                  pageOffset: pageStart,
                  startByte: runStart,
                  offset: pageStart + BigInt(runStart),
                  bytes,
                });
                runStart = -1;
              }
            }
          }
          const persisted: SyncChunk[] = [];
          for (const chunk of chunks) {
            if (options.onWrite !== undefined) {
              await options.onWrite({ offset: chunk.offset, bytes: chunk.bytes.slice() });
            }
            persisted.push(chunk);
          }
          let accepted = 0n;
          for (const chunk of persisted) {
            const page = chunk.page;
            if (page.dirty === null || page.data === null) {
              continue;
            }
            let acceptedStart = -1;
            const acceptedBytes: number[] = [];
            let acceptedOffset = 0n;
            for (let index = 0; index < chunk.bytes.length; index += 1) {
              const pageByte = chunk.startByte + index;
              /* Data-byte comparison replaces the old per-byte version array:
                 a concurrent write is preserved by skipping the stale snapshot byte. */
              const unchanged = dirtyBit(page.dirty, pageByte) && page.data[pageByte] === chunk.bytes[index];
              if (unchanged) {
                if (acceptedStart < 0) {
                  acceptedStart = index;
                  acceptedOffset = chunk.offset + BigInt(index);
                }
                acceptedBytes.push(page.data[pageByte] ?? 0);
              } else if (acceptedStart >= 0) {
                state.store.write(acceptedOffset, Uint8Array.from(acceptedBytes));
                accepted += BigInt(acceptedBytes.length);
                acceptedBytes.length = 0;
                acceptedStart = -1;
              }
            }
            if (acceptedStart >= 0) {
              state.store.write(acceptedOffset, Uint8Array.from(acceptedBytes));
              accepted += BigInt(acceptedBytes.length);
            }
            for (let index = 0; index < chunk.bytes.length; index += 1) {
              const pageByte = chunk.startByte + index;
              if (dirtyBit(page.dirty, pageByte) && page.data[pageByte] === chunk.bytes[index]) {
                clearDirtyBit(page.dirty, pageByte);
              }
            }
            if (!this.hasDirty(page)) {
              page.dirty = null;
            }
          }
          return accepted;
        }

        public discard(backing: BackingHandle, offset: bigint, length: bigint): bigint {
          const state = this.requireBacking(backing);
          this.validateRange(backing, offset, length, true);
          const pageCount = Number(length / this.pageSize);
          const startPage = offset / this.pageSize;
          for (let index = 0; index < pageCount; index += 1) {
            const page = state.pages.get(startPage + BigInt(index));
            if (page?.committed !== true) {
              continue;
            }
            if (page.pinRefs > 0 || page.mappingRefs > 0) {
              throw new MemoryError("BUSY", "discard range is referenced or pinned");
            }
            if (this.hasDirty(page)) {
              throw new MemoryError("BUSY", "discard range is dirty");
            }
            if (backing.kind === "anon" && page.data !== null && !allZero(page.data)) {
              throw new MemoryError("BUSY", "anonymous nonzero content has no recoverable copy");
            }
          }
          let freed = 0n;
          const supervisorFreed: bigint[] = [];
          let freedNormal = 0n;
          let freedSupervisor = 0n;
          for (let index = 0; index < pageCount; index += 1) {
            const pageIndex = startPage + BigInt(index);
            const page = state.pages.get(pageIndex);
            if (page?.committed !== true) {
              continue;
            }
            if (page.data !== null) {
              this.residentBytes -= this.pageSize;
              page.data = null;
            }
            if (page.supervisor) {
              freedSupervisor += this.pageSize;
              supervisorFreed.push(this.pageSize);
            } else {
              freedNormal += this.pageSize;
            }
            freed += this.pageSize;
            state.pages.delete(pageIndex);
          }
          this.committedBytes -= freed;
          this.normalCommittedBytes -= freedNormal;
          this.supervisorCommittedBytes -= freedSupervisor;
          const nodeIndex = this.requireNode(backing.node);
          this.nodeCommitted[nodeIndex] = (this.nodeCommitted[nodeIndex] ?? 0n) - freed;
          return freed;
        }

        public free(backing: BackingHandle): void {
          const state = this.requireBacking(backing);
          for (const page of state.pages.values()) {
            if (page.pinRefs > 0 || page.mappingRefs > 0) {
              throw new MemoryError("BUSY", "backing object still has page references or pin leases");
            }
          }
          let committed = 0n;
          let normal = 0n;
          let supervisor = 0n;
          for (const page of state.pages.values()) {
            if (!page.committed) {
              continue;
            }
            committed += this.pageSize;
            if (page.supervisor) {
              supervisor += this.pageSize;
            } else {
              normal += this.pageSize;
            }
            if (page.data !== null) {
              this.residentBytes -= this.pageSize;
            }
          }
          this.committedBytes -= committed;
          this.normalCommittedBytes -= normal;
          this.supervisorCommittedBytes -= supervisor;
          const nodeIndex = this.requireNode(backing.node);
          this.nodeCommitted[nodeIndex] = (this.nodeCommitted[nodeIndex] ?? 0n) - committed;
          this.nodeAllocated[nodeIndex] = (this.nodeAllocated[nodeIndex] ?? 0n) - backing.length;
          this.allocatedBytes -= backing.length;
          this.backingByNode[nodeIndex]?.delete(backing.id);
          this.backings.delete(backing.id);
          for (const lease of this.leases.values()) {
            if (lease.backingId === backing.id) {
              lease.released = true;
            }
          }
        }

        public reclaimClean(node = 0, maxBytes?: bigint): bigint {
          if (node !== 0) {
            this.requireNode(node);
          }
          let freed = 0n;
          for (const state of this.backings.values()) {
            if (node !== 0 && state.handle.node !== node) {
              continue;
            }
            for (const [pageIndex, page] of state.pages) {
              if (maxBytes !== undefined && freed >= maxBytes) {
                return freed;
              }
              if (page.data === null || page.pinRefs > 0 || !page.committed || this.hasDirty(page)) {
                continue;
              }
              if (state.handle.kind === "file" || allZero(page.data)) {
                this.residentBytes -= this.pageSize;
                page.data = null;
                freed += this.pageSize;
                void pageIndex;
              }
            }
          }
          return freed;
        }

        public addPageRef(backing: BackingHandle, pageIndex: bigint, delta = 1): void {
          const state = this.requireBacking(backing);
          const page = this.ensurePage(state, pageIndex);
          page.mappingRefs += delta;
          if (page.mappingRefs < 0) {
            throw new MemoryError("FAULT", "page reference count underflow");
          }
        }

        public releasePageRef(backing: BackingHandle, pageIndex: bigint, delta = 1): void {
          const state = this.requireBacking(backing);
          const page = state.pages.get(pageIndex);
          if (page === undefined) {
            return;
          }
          page.mappingRefs -= delta;
          if (page.mappingRefs <= 0) {
            page.mappingRefs = 0;
          }
        }

        public pageCommitted(backing: BackingHandle, pageIndex: bigint): boolean {
          const state = this.requireBacking(backing);
          return state.pages.get(pageIndex)?.committed === true;
        }

        public pageResident(backing: BackingHandle, pageIndex: bigint): boolean {
          const state = this.requireBacking(backing);
          const page = state.pages.get(pageIndex);
          return page?.data !== null && page?.data !== undefined;
        }

        public pageRefCount(backing: BackingHandle, pageIndex: bigint): number {
          const state = this.requireBacking(backing);
          const page = state.pages.get(pageIndex);
          return page === undefined ? 0 : page.mappingRefs + page.pinRefs;
        }

        public pageCount(backing: BackingHandle): bigint {
          this.requireBacking(backing);
          return backing.length / this.pageSize;
        }

        public pageBytesOf(backing: BackingHandle): bigint {
          this.requireBacking(backing);
          return backing.length;
        }

        public usage(node = 0): UsageSnapshot {
          if (node === 0) {
            return {
              allocated: this.allocatedBytes,
              committed: this.committedBytes,
              pinned: this.pinnedBytes,
              reserved: this.reserveBytes,
            };
          }
          const nodeIndex = this.requireNode(node);
          let pinned = 0n;
          for (const id of this.backingByNode[nodeIndex] ?? []) {
            const state = this.backings.get(id);
            if (state === undefined) {
              continue;
            }
            for (const page of state.pages.values()) {
              if (page.pinRefs > 0) {
                pinned += this.pageSize;
              }
            }
          }
          return {
            allocated: this.nodeAllocated[nodeIndex] ?? 0n,
            committed: this.nodeCommitted[nodeIndex] ?? 0n,
            pinned,
            reserved: 0n,
          };
        }

        public stats(): MemoryStats {
          let pageCount = 0;
          let dirtyPageCount = 0;
          let dirtyMetadataBytes = 0n;
          for (const state of this.backings.values()) {
            pageCount += state.pages.size;
            for (const page of state.pages.values()) {
              if (page.data !== null && page.dirty !== null) {
                dirtyPageCount += 1;
                dirtyMetadataBytes += BigInt(page.dirty.byteLength);
              }
            }
          }
          return {
            residentBytes: this.residentBytes,
            committedBytes: this.committedBytes,
            normalCommittedBytes: this.normalCommittedBytes,
            supervisorCommittedBytes: this.supervisorCommittedBytes,
            pinnedBytes: this.pinnedBytes,
            physicalBytes: this.physicalBytes,
            backingCount: this.backings.size,
            pageCount,
            leaseCount: this.leases.size,
            dirtyPageCount,
            dirtyMetadataBytes,
          };
        }
      }

      function pageAlignedValue(value: bigint, pageSize: bigint): boolean {
        return value >= 0n && value % pageSize === 0n;
      }

      export function createPhysicalMemory(config: Zpmm2Config): Zpmm2Memory {
        return new Zpmm2Memory(config);
      }
    }
  }
}
