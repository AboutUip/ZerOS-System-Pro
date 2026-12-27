/**
 * @module ZerOS.Hardware.Memory.SparseByteSpace
 * @description 稀疏字节区间、连续段与页内视图的 u64 寻址空间
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 用 64 位字节地址区间描述可访问空间：每个区间只有元数据，物理页在第一次
 * 写入/填充时才按页分配，不为整个区间创建巨大 ArrayBuffer，也不为稀疏地址
 * 预分配页表。读取未提交页返回零页语义但不分配内存；写入越过区间边界整体
 * 拒绝，不留下半段写入。
 * 区间选择只用 bigint 比较；页内偏移、页长与每次搬运块长在证明不超过页/块
 * 范围后才转 Number 下标。move 支持重叠并按方向分块，使用有界暂存区。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入与形状
 *   2. 稀疏区间与页管理
 *   3. 读写、填充、页内视图与搬运
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入与形状                                                               */
/* -------------------------------------------------------------------------- */

import { ZerOS as AddressRoot } from "../Structure/ByteAddress";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      const ByteAddressMax = AddressRoot.Hardware.Memory.ByteAddressMax;
      const checkedByteRange = AddressRoot.Hardware.Memory.checkedByteRange;
      const requireByteRange = AddressRoot.Hardware.Memory.requireByteRange;
      const toPositiveByteLength = AddressRoot.Hardware.Memory.toPositiveByteLength;
      const findInterval = AddressRoot.Hardware.Memory.findInterval;
      const localOffsetToNumber = AddressRoot.Hardware.Memory.localOffsetToNumber;

      /** 一个已保留的稀疏区间。start/end/length 都是字节 u64。 */
      export interface SparseExtent {
        readonly id: number;
        readonly start: bigint;
        readonly end: bigint;
        readonly length: bigint;
      }

      /** 页内视图：页地址、页内偏移和（按需分配的）页字节。 */
      export interface SparsePageView {
        readonly extentId: number;
        readonly pageAddress: bigint;
        readonly offset: number;
        readonly validBytes: number;
        readonly bytes: Uint8Array | null;
      }

      /** 一段落在单页内的访问切片。offset + length <= pageBytes。 */
      export interface SparsePageSlice {
        readonly extentId: number;
        readonly address: bigint;
        readonly pageAddress: bigint;
        readonly offset: number;
        readonly length: number;
        readonly bytes: Uint8Array | null;
      }

      export interface SparseByteSpace {
        readonly pageBytes: number;
        /** 保留一个区间；非法、零长或与现有区间重叠时返回 null。 */
        reserve(start: bigint, length: bigint | number): number | null;
        /** 释放一个区间及其所有页。 */
        release(id: number): boolean;
        /** 按起点升序的区间表。 */
        extents(): readonly SparseExtent[];
        /** 整段是否全部落在已保留区间内。 */
        covers(start: bigint, length: bigint | number): boolean;
        /** 已分配的物理页总字节数。 */
        residentBytes(): bigint;
        readByte(address: bigint): number;
        writeByte(address: bigint, value: number): void;
        /** 读入目标缓冲；未提交页按零页返回，不分配。 */
        readInto(address: bigint, length: bigint | number, target: Uint8Array, targetOffset?: number): void;
        /** 从源缓冲写入；按需分配页，预先验证整段覆盖。 */
        write(address: bigint, source: Uint8Array, sourceOffset?: number, length?: bigint | number): void;
        fill(address: bigint, length: bigint | number, value: number): void;
        readInteger(address: bigint, width: number): bigint;
        writeInteger(address: bigint, width: number, value: bigint): void;
        /** 取某地址所在页的页内视图；create=false 时未提交页返回 bytes=null。 */
        viewPage(address: bigint, create?: boolean): SparsePageView;
        /** Install a backing-page provider for future allocations. */
        setPageAllocator(allocator: ((pageIndex: bigint) => Uint8Array | null) | null): void;
        /** 将地址起的一小段解析为逐页切片，供调用方按页视图处理。 */
        slices(address: bigint, length: bigint | number): readonly SparsePageSlice[];
        /** 重叠安全分块搬运；两边整段必须已保留。 */
        move(from: bigint, to: bigint, length: bigint | number, chunkBytes?: number): void;
      }

      interface LiveExtent extends SparseExtent {
        readonly pages: Map<bigint, Uint8Array>;
      }

      const DefaultChunkBytes = 1024 * 1024;

      /* -------------------------------------------------------------------- */
      /* 2. 稀疏区间与页管理                                                   */
      /* -------------------------------------------------------------------- */

      export function createSparseByteSpace(pageBytes = 4096): SparseByteSpace {
        if (!Number.isSafeInteger(pageBytes) || pageBytes < 256 || (pageBytes & (pageBytes - 1)) !== 0) {
          throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] pageBytes must be a power of two >= 256");
        }
        const pageSize = BigInt(pageBytes);
        const intervals: LiveExtent[] = [];
        let nextId = 1;
        let pageAllocator: ((pageIndex: bigint) => Uint8Array | null) | null = null;

        function requireCoverage(start: bigint, length: bigint | number): ReturnType<typeof requireByteRange> {
          const range = requireByteRange(start, length);
          if (range.length === 0n) {
            return range;
          }
          let cursor = range.start;
          let remaining = range.length;
          while (remaining > 0n) {
            const hit = findInterval(intervals, cursor);
            if (hit === null) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] access is outside reserved extents");
            }
            const available = hit.interval.end - cursor;
            const take = remaining < available ? remaining : available;
            cursor += take;
            remaining -= take;
          }
          return range;
        }

        function pageFor(extent: LiveExtent, pageIndex: bigint, create: boolean): Uint8Array | null {
          const existing = extent.pages.get(pageIndex);
          if (existing !== undefined) {
            return existing;
          }
          if (!create) {
            return null;
          }
          const provided = pageAllocator === null ? null : pageAllocator(pageIndex);
          const fresh = provided !== null && provided.length === pageBytes
            ? provided
            : new Uint8Array(pageBytes);
          extent.pages.set(pageIndex, fresh);
          return fresh;
        }

        function visitSlices(
          start: bigint,
          length: bigint | number,
          create: boolean,
          visit: (slice: SparsePageSlice, extent: LiveExtent, pageIndex: bigint) => void,
        ): void {
          const range = requireCoverage(start, length);
          let cursor = range.start;
          let remaining = range.length;
          while (remaining > 0n) {
            const hit = findInterval(intervals, cursor);
            if (hit === null) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] access is outside reserved extents");
            }
            const extent = hit.interval;
            const available = extent.end - cursor;
            const extentTake = remaining < available ? remaining : available;
            let local = hit.localOffset;
            let left = extentTake;
            while (left > 0n) {
              const pageIndex = local / pageSize;
              const inPage = local % pageSize;
              const pageRemain = pageSize - inPage;
              const piece = left < pageRemain ? left : pageRemain;
              const offset = localOffsetToNumber(inPage, pageSize);
              const count = localOffsetToNumber(piece, pageSize + 1n);
              if (offset === null || count === null) {
                throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] local page index exceeded safe range");
              }
              const pageAddress = extent.start + pageIndex * pageSize;
              const page = pageFor(extent, pageIndex, create);
              visit(
                {
                  extentId: extent.id,
                  address: cursor,
                  pageAddress,
                  offset,
                  length: count,
                  bytes: page === null ? null : (page.length === pageBytes ? page : page.subarray(0, pageBytes)),
                },
                extent,
                pageIndex,
              );
              cursor += piece;
              local += piece;
              left -= piece;
              remaining -= piece;
            }
          }
        }

        function byteAt(extent: LiveExtent, address: bigint): number {
          const local = address - extent.start;
          const pageIndex = local / pageSize;
          const inPage = localOffsetToNumber(local % pageSize, pageSize);
          if (inPage === null) {
            throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] local byte offset exceeded safe range");
          }
          const page = extent.pages.get(pageIndex);
          return page === undefined ? 0 : (page[inPage] ?? 0);
        }

        function putByte(extent: LiveExtent, address: bigint, value: number): void {
          const local = address - extent.start;
          const pageIndex = local / pageSize;
          const inPage = localOffsetToNumber(local % pageSize, pageSize);
          if (inPage === null) {
            throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] local byte offset exceeded safe range");
          }
          const page = pageFor(extent, pageIndex, true);
          if (page === null) {
            throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] could not allocate page");
          }
          page[inPage] = value & 0xff;
        }

        return {
          pageBytes,
          reserve(start: bigint, length: bigint | number): number | null {
            const size = toPositiveByteLength(length);
            if (size === null) {
              return null;
            }
            const range = checkedByteRange(start, size);
            if (range === null) {
              return null;
            }
            for (const item of intervals) {
              if (range.start < item.end && item.start < range.end) {
                return null;
              }
            }
            const id = nextId;
            nextId += 1;
            intervals.push({
              id,
              start: range.start,
              end: range.end,
              length: range.length,
              pages: new Map<bigint, Uint8Array>(),
            });
            intervals.sort((left, right): number => {
              if (left.start < right.start) {
                return -1;
              }
              if (left.start > right.start) {
                return 1;
              }
              return 0;
            });
            return id;
          },
          release(id: number): boolean {
            const index = intervals.findIndex((item): boolean => item.id === id);
            if (index < 0) {
              return false;
            }
            intervals.splice(index, 1);
            return true;
          },
          extents(): readonly SparseExtent[] {
            return intervals.map((item): SparseExtent => ({
              id: item.id,
              start: item.start,
              end: item.end,
              length: item.length,
            }));
          },
          covers(start: bigint, length: bigint | number): boolean {
            try {
              requireCoverage(start, length);
              return true;
            } catch {
              return false;
            }
          },
          residentBytes(): bigint {
            let total = 0n;
            for (const item of intervals) {
              total += BigInt(item.pages.size) * pageSize;
            }
            return total;
          },
          readByte(address: bigint): number {
            if (address < 0n || address > ByteAddressMax) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] byte address is outside u64");
            }
            const hit = findInterval(intervals, address);
            if (hit === null) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] byte address is not reserved");
            }
            return byteAt(hit.interval, address);
          },
          writeByte(address: bigint, value: number): void {
            if (address < 0n || address > ByteAddressMax) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] byte address is outside u64");
            }
            const hit = findInterval(intervals, address);
            if (hit === null) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] byte address is not reserved");
            }
            putByte(hit.interval, address, value);
          },
          readInto(address: bigint, length: bigint | number, target: Uint8Array, targetOffset = 0): void {
            const size = toPositiveByteLength(length);
            if (size === null) {
              return;
            }
            const count = localOffsetToNumber(size, BigInt(Number.MAX_SAFE_INTEGER) + 1n);
            if (count === null || !Number.isSafeInteger(targetOffset) || targetOffset < 0 || targetOffset + count > target.length) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] read length exceeds destination");
            }
            let written = 0;
            visitSlices(address, length, false, (slice): void => {
              if (slice.bytes === null) {
                target.fill(0, targetOffset + written, targetOffset + written + slice.length);
              } else {
                target.set(slice.bytes.subarray(slice.offset, slice.offset + slice.length), targetOffset + written);
              }
              written += slice.length;
            });
          },
          write(address: bigint, source: Uint8Array, sourceOffset = 0, length: bigint | number = source.length - sourceOffset): void {
            const size = toPositiveByteLength(length);
            if (size === null) {
              return;
            }
            const count = localOffsetToNumber(size, BigInt(Number.MAX_SAFE_INTEGER) + 1n);
            if (count === null || !Number.isSafeInteger(sourceOffset) || sourceOffset < 0 || sourceOffset + count > source.length) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] write length exceeds source");
            }
            requireCoverage(address, length);
            let consumed = 0;
            visitSlices(address, length, true, (slice): void => {
              const page = slice.bytes;
              if (page === null) {
                throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] page was not allocated for write");
              }
              page.set(source.subarray(sourceOffset + consumed, sourceOffset + consumed + slice.length), slice.offset);
              consumed += slice.length;
            });
          },
          fill(address: bigint, length: bigint | number, value: number): void {
            const size = toPositiveByteLength(length);
            if (size === null) {
              return;
            }
            const byte = value & 0xff;
            requireCoverage(address, length);
            /* 零填充未提交页本来就是零页，不为了清零分配新页。 */
            visitSlices(address, length, byte !== 0, (slice): void => {
              const page = slice.bytes;
              if (page === null) {
                return;
              }
              page.fill(byte, slice.offset, slice.offset + slice.length);
            });
          },
          readInteger(address: bigint, width: number): bigint {
            if (width !== 2 && width !== 4 && width !== 8) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] integer width must be 2, 4 or 8");
            }
            const buffer = new Uint8Array(width);
            this.readInto(address, BigInt(width), buffer, 0);
            let packed = 0n;
            for (let index = width - 1; index >= 0; index -= 1) {
              packed = (packed << 8n) | BigInt(buffer[index] ?? 0);
            }
            return packed;
          },
          writeInteger(address: bigint, width: number, value: bigint): void {
            if (width !== 2 && width !== 4 && width !== 8) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] integer width must be 2, 4 or 8");
            }
            const buffer = new Uint8Array(width);
            let rest = value;
            for (let index = 0; index < width; index += 1) {
              buffer[index] = Number(rest & 0xffn);
              rest >>= 8n;
            }
            this.write(address, buffer, 0, BigInt(width));
          },
          viewPage(address: bigint, create = false): SparsePageView {
            if (address < 0n || address > ByteAddressMax) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] page address is outside u64");
            }
            const hit = findInterval(intervals, address);
            if (hit === null) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] page address is not reserved");
            }
            const extent = hit.interval;
            const pageIndex = hit.localOffset / pageSize;
            const inPage = localOffsetToNumber(hit.localOffset % pageSize, pageSize);
            const pageStartLocal = pageIndex * pageSize;
            const remaining = extent.length - pageStartLocal;
            const validBig = remaining < pageSize ? remaining : pageSize;
            const validBytes = localOffsetToNumber(validBig, pageSize + 1n);
            if (inPage === null || validBytes === null) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] local page offset exceeded safe range");
            }
            const page = pageFor(extent, pageIndex, create);
            return {
              extentId: extent.id,
              pageAddress: extent.start + pageStartLocal,
              offset: inPage,
              validBytes,
              bytes: page === null ? null : page.subarray(0, validBytes),
            };
          },
          slices(address: bigint, length: bigint | number): readonly SparsePageSlice[] {
            const result: SparsePageSlice[] = [];
            visitSlices(address, length, false, (slice): void => {
              result.push(slice);
            });
            return result;
          },
          setPageAllocator(allocator: ((pageIndex: bigint) => Uint8Array | null) | null): void {
            pageAllocator = allocator;
          },
          move(from: bigint, to: bigint, length: bigint | number, chunkBytes = DefaultChunkBytes): void {
            const size = toPositiveByteLength(length);
            if (size === null) {
              return;
            }
            if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > DefaultChunkBytes) {
              throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] chunkBytes is outside the bounded range");
            }
            requireCoverage(from, size);
            requireCoverage(to, size);
            if (from === to) {
              return;
            }
            const scratch = new Uint8Array(chunkBytes);
            const copyChunk = (offset: bigint, count: number): void => {
              this.readInto(from + offset, BigInt(count), scratch, 0);
              this.write(to + offset, scratch, 0, BigInt(count));
            };
            if (to < from) {
              let offset = 0n;
              while (offset < size) {
                const left = size - offset;
                const countBig = left < BigInt(chunkBytes) ? left : BigInt(chunkBytes);
                const count = localOffsetToNumber(countBig, BigInt(chunkBytes) + 1n);
                if (count === null) {
                  throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] move chunk exceeded safe range");
                }
                copyChunk(offset, count);
                offset += countBig;
              }
            } else {
              let offset = size;
              while (offset > 0n) {
                const countBig = offset < BigInt(chunkBytes) ? offset : BigInt(chunkBytes);
                const start = offset - countBig;
                const count = localOffsetToNumber(countBig, BigInt(chunkBytes) + 1n);
                if (count === null) {
                  throw new RangeError("[ZerOS.Hardware.Memory.SparseByteSpace] move chunk exceeded safe range");
                }
                copyChunk(start, count);
                offset = start;
              }
            }
          },
        };
      }
    }
  }
}
