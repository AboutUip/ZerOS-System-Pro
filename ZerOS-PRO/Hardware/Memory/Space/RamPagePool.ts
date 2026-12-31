/**
 * @module ZerOS.Hardware.Memory.RamPagePool
 * @description Shared RAM page backing for direct machine-physical reads/writes.
 *
 * The memory worker remains the owner of RAM page allocation and participates in
 * all bridge/device paths. Pages touched through SparseByteSpace are carved from
 * a SharedArrayBuffer pool and published in a shared directory keyed by physical
 * page index. CPU workers keep read/write views of the same buffers so ordinary
 * RAM loads/stores do not need a synchronous round trip to the memory worker.
 *
 * Pages outside the pool (or in the firmware/map windows that carry board side
 * effects and demand paging) return null and stay on the existing bridge path.
 */

import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      const MachineLayout = MachineLayoutRoot.Hardware.Machine;
      const PageBytes = 4096;
      const bytesPerUnit = MachineLayout.UnitSizeBytes;
      const pagesPerUnit = Math.floor(bytesPerUnit / PageBytes);
      const directoryEntries = Math.floor(MachineLayout.RamBytes / PageBytes);
      const directoryBytes = directoryEntries * 4;
      const poolBytes = 512 * 1024 * 1024;
      const mapOriginBytes = Math.floor(MachineLayout.MapArenaOriginBits / 8);
      const mapEndBytes = Math.floor(MachineLayout.MapArenaEndBits / 8);
      const ramBytes = MachineLayout.RamBytes;
      const ramBytesBig = BigInt(ramBytes);

      let allocationPool: Uint8Array | null = null;
      let allocationDirectory: Int32Array | null = null;
      let nextSlot = 1;

      let viewPool: Uint8Array | null = null;
      let viewPoolData: DataView | null = null;
      let viewDirectory: Int32Array | null = null;

      export const RamPagePoolConstants = {
        PageBytes,
        pagesPerUnit,
        directoryEntries,
        directoryBytes,
        poolBytes,
      } as const;

      export function createRamPagePoolBuffers(): {
        readonly pool: SharedArrayBuffer;
        readonly directory: SharedArrayBuffer;
      } {
        return {
          pool: new SharedArrayBuffer(poolBytes),
          directory: new SharedArrayBuffer(directoryBytes),
        };
      }

      /** Memory-worker side: accept the shared pool and page directory. */
      export function bindRamPageAllocator(
        poolBuffer: SharedArrayBuffer | null,
        directoryBuffer: SharedArrayBuffer | null,
      ): boolean {
        if (
          poolBuffer === null
          || directoryBuffer === null
          || poolBuffer.byteLength < PageBytes
          || poolBuffer.byteLength % PageBytes !== 0
          || directoryBuffer.byteLength < directoryBytes
        ) {
          allocationPool = null;
          allocationDirectory = null;
          return false;
        }
        allocationPool = new Uint8Array(poolBuffer);
        allocationDirectory = new Int32Array(directoryBuffer, 0, directoryEntries);
        nextSlot = 1;
        return true;
      }

      /**
       * Allocate one shared page for a linear physical page index. Returns null
       * when the allocator is not attached or the fixed pool is exhausted.
       */
      export function allocateRamPage(globalPageIndex: number): Uint8Array | null {
        const pool = allocationPool;
        const directory = allocationDirectory;
        if (
          pool === null
          || directory === null
          || !Number.isInteger(globalPageIndex)
          || globalPageIndex < 0
          || globalPageIndex >= directoryEntries
        ) {
          return null;
        }
        const maxSlots = Math.floor(pool.length / PageBytes);
        if (nextSlot > maxSlots) {
          // SparseByteSpace will allocate a private page. Negative entries are
          // resident but are never used as offsets into the shared pool.
          Atomics.store(directory, globalPageIndex, -1);
          return null;
        }
        const slot = nextSlot;
        nextSlot += 1;
        const offset = (slot - 1) * PageBytes;
        Atomics.store(directory, globalPageIndex, slot);
        return pool.subarray(offset, offset + PageBytes);
      }

      /** Count materialized pages without faulting them in. -1 means no directory. */
      export function residentRamPages(first: number, count: number): number {
        const directory = viewDirectory;
        if (directory === null || !Number.isSafeInteger(first) || !Number.isSafeInteger(count)
          || first < 0 || count < 0 || first + count > directory.length) return -1;
        let total = 0;
        for (let i = first; i < first + count; i += 1) {
          if (Atomics.load(directory, i) !== 0) total += 1;
        }
        return total;
      }

      /** CPU-worker side: map the same shared pool and directory. */
      export function bindRamPageView(
        poolBuffer: SharedArrayBuffer | null,
        directoryBuffer: SharedArrayBuffer | null,
      ): boolean {
        if (
          poolBuffer === null
          || directoryBuffer === null
          || poolBuffer.byteLength < PageBytes
          || poolBuffer.byteLength % PageBytes !== 0
          || directoryBuffer.byteLength < directoryBytes
        ) {
          viewPool = null;
          viewPoolData = null;
          viewDirectory = null;
          return false;
        }
        viewPool = new Uint8Array(poolBuffer);
        viewPoolData = new DataView(poolBuffer);
        viewDirectory = new Int32Array(directoryBuffer, 0, directoryEntries);
        return true;
      }

      function directEligible(byteAddress: bigint): boolean {
        if (byteAddress < 4096n || byteAddress >= ramBytesBig) {
          return false;
        }
        const numeric = Number(byteAddress);
        if (!Number.isSafeInteger(numeric)) {
          return false;
        }
        if (numeric >= mapOriginBytes && numeric < mapEndBytes) {
          return false;
        }
        return true;
      }

      /** Return the shared page bytes for a physical byte address, if mapped. */
      export function ramPageBytes(byteAddress: bigint): Uint8Array | null {
        const pool = viewPool;
        const directory = viewDirectory;
        if (pool === null || directory === null || !directEligible(byteAddress)) {
          return null;
        }
        const page = Number(byteAddress >> 12n);
        if (!Number.isSafeInteger(page) || page < 0 || page >= directory.length) {
          return null;
        }
        const slot = Atomics.load(directory, page);
        if (slot <= 0) {
          return null;
        }
        const offset = (slot - 1) * PageBytes;
        if (offset < 0 || offset + PageBytes > pool.length) {
          return null;
        }
        return pool.subarray(offset, offset + PageBytes);
      }

      /** Return one contiguous view when every page of the span is published in
          adjacent pool slots; otherwise null so callers fall back per page. */
      export function ramSpanBytes(byteAddress: bigint, length: number): Uint8Array | null {
        const pool = viewPool;
        const directory = viewDirectory;
        if (pool === null || directory === null || !Number.isInteger(length) || length < 0) {
          return null;
        }
        if (length === 0) {
          return new Uint8Array(0);
        }
        if (!directEligible(byteAddress)) {
          return null;
        }
        const numeric = Number(byteAddress);
        if (!Number.isSafeInteger(numeric) || byteAddress + BigInt(length) > ramBytesBig) {
          return null;
        }
        const endNumeric = numeric + length;
        if (numeric < mapEndBytes && endNumeric > mapOriginBytes) {
          return null;
        }
        const firstPage = Math.floor(numeric / PageBytes);
        const lastPage = Math.floor((endNumeric - 1) / PageBytes);
        if (firstPage < 0 || lastPage >= directory.length) {
          return null;
        }
        const firstSlot = Atomics.load(directory, firstPage);
        if (firstSlot <= 0) {
          return null;
        }
        for (let page = firstPage + 1; page <= lastPage; page += 1) {
          if (Atomics.load(directory, page) !== firstSlot + (page - firstPage)) {
            return null;
          }
        }
        const offset = (firstSlot - 1) * PageBytes + (numeric - firstPage * PageBytes);
        if (offset < 0 || offset + length > pool.length) {
          return null;
        }
        return pool.subarray(offset, offset + length);
      }

      /**
       * Copy a span between two non-overlapping published physical ranges by
       * coalescing adjacent pool slots into runs. Returns false (without
       * modifying memory) when either range is not fully published or crosses
       * the map arena.
       */
      export function ramCopySpan(toByteAddress: bigint, fromByteAddress: bigint, length: number): boolean {
        const pool = viewPool;
        const directory = viewDirectory;
        if (pool === null || directory === null || !Number.isInteger(length) || length < 1) return false;
        if (!directEligible(toByteAddress) || !directEligible(fromByteAddress)) return false;
        const toNumeric = Number(toByteAddress);
        const fromNumeric = Number(fromByteAddress);
        if (!Number.isSafeInteger(toNumeric) || !Number.isSafeInteger(fromNumeric)) return false;
        if (toNumeric + length > ramBytes || fromNumeric + length > ramBytes) return false;
        if (toNumeric < mapEndBytes && toNumeric + length > mapOriginBytes) return false;
        if (fromNumeric < mapEndBytes && fromNumeric + length > mapOriginBytes) return false;
        const toLast = Math.floor((toNumeric + length - 1) / PageBytes);
        const fromLast = Math.floor((fromNumeric + length - 1) / PageBytes);
        if (toLast >= directory.length || fromLast >= directory.length) return false;
        const toFirst = Math.floor(toNumeric / PageBytes);
        const fromFirst = Math.floor(fromNumeric / PageBytes);
        for (let page = toFirst; page <= toLast; page += 1) {
          if (Atomics.load(directory, page) <= 0) return false;
        }
        for (let page = fromFirst; page <= fromLast; page += 1) {
          if (Atomics.load(directory, page) <= 0) return false;
        }
        let done = 0;
        while (done < length) {
          const toByte = toNumeric + done;
          const fromByte = fromNumeric + done;
          const toPage = Math.floor(toByte / PageBytes);
          const fromPage = Math.floor(fromByte / PageBytes);
          const toOff = toByte - toPage * PageBytes;
          const fromOff = fromByte - fromPage * PageBytes;
          const toSlot = Atomics.load(directory, toPage);
          const fromSlot = Atomics.load(directory, fromPage);
          let take = PageBytes - toOff;
          if (PageBytes - fromOff < take) take = PageBytes - fromOff;
          if (length - done < take) take = length - done;
          if (toOff + take === PageBytes && fromOff + take === PageBytes) {
            let nextToPage = toPage + 1;
            let nextFromPage = fromPage + 1;
            let expectedToSlot = toSlot + 1;
            let expectedFromSlot = fromSlot + 1;
            while (done + take + PageBytes <= length
              && nextToPage <= toLast && nextFromPage <= fromLast
              && Atomics.load(directory, nextToPage) === expectedToSlot
              && Atomics.load(directory, nextFromPage) === expectedFromSlot) {
              take += PageBytes;
              nextToPage += 1;
              nextFromPage += 1;
              expectedToSlot += 1;
              expectedFromSlot += 1;
            }
          }
          const srcOffset = (fromSlot - 1) * PageBytes + fromOff;
          const dstOffset = (toSlot - 1) * PageBytes + toOff;
          if (srcOffset < 0 || dstOffset < 0 || srcOffset + take > pool.length || dstOffset + take > pool.length) {
            return false;
          }
          pool.copyWithin(dstOffset, srcOffset, srcOffset + take);
          done += take;
        }
        return true;
      }

      /** Return one raw byte when its page is published in the shared pool, or -1. */
      export function ramReadOctet(byteAddress: bigint): number {
        const pool = viewPool;
        const directory = viewDirectory;
        if (pool === null || directory === null || !directEligible(byteAddress)) {
          return -1;
        }
        const page = Number(byteAddress >> 12n);
        if (!Number.isSafeInteger(page) || page < 0 || page >= directory.length) {
          return -1;
        }
        const slot = Atomics.load(directory, page);
        if (slot <= 0) {
          return -1;
        }
        const offset = (slot - 1) * PageBytes + Number(byteAddress & 4095n);
        if (offset < 0 || offset >= pool.length) {
          return -1;
        }
        return pool[offset] ?? -1;
      }

      /** Return the shared page bytes for a numeric physical byte address. */
      export function ramPageViewNumber(byteAddress: number): Uint8Array | null {
        const pool = viewPool;
        const directory = viewDirectory;
        if (
          pool === null
          || directory === null
          || !Number.isInteger(byteAddress)
          || byteAddress < PageBytes
          || byteAddress >= ramBytes
        ) {
          return null;
        }
        if (byteAddress >= mapOriginBytes && byteAddress < mapEndBytes) {
          return null;
        }
        const page = Math.floor(byteAddress / PageBytes);
        if (page < 0 || page >= directory.length) {
          return null;
        }
        const slot = Atomics.load(directory, page);
        if (slot <= 0) {
          return null;
        }
        const offset = (slot - 1) * PageBytes;
        if (offset < 0 || offset + PageBytes > pool.length) {
          return null;
        }
        return pool.subarray(offset, offset + PageBytes);
      }

      /** Read a 1/2/4/8-byte little-endian word when the page is shared. */
      export function ramReadWord(byteAddress: bigint, width: number): bigint | null {
        const page = ramPageBytes(byteAddress);
        const data = viewPoolData;
        const pool = viewPool;
        if (page === null || data === null || pool === null) {
          return null;
        }
        const offset = Number(byteAddress & 4095n);
        if (offset + width > PageBytes) {
          return null;
        }
        const base = data.byteOffset + page.byteOffset - pool.byteOffset;
        if (width === 1) return BigInt(data.getUint8(base + offset));
        if (width === 2) return BigInt(data.getUint16(base + offset, true));
        if (width === 4) return BigInt(data.getUint32(base + offset, true));
        if (width === 8) return data.getBigUint64(base + offset, true);
        return null;
      }

      /** Write a 1/2/4/8-byte little-endian word when the page is shared. */
      export function ramWriteWord(byteAddress: bigint, width: number, value: bigint): boolean {
        const page = ramPageBytes(byteAddress);
        const data = viewPoolData;
        const pool = viewPool;
        if (page === null || data === null || pool === null) {
          return false;
        }
        const offset = Number(byteAddress & 4095n);
        if (offset + width > PageBytes) {
          return false;
        }
        const base = data.byteOffset + page.byteOffset - pool.byteOffset;
        if (width === 1) {
          data.setUint8(base + offset, Number(value & 0xffn));
          return true;
        }
        if (width === 2) {
          data.setUint16(base + offset, Number(value & 0xffffn), true);
          return true;
        }
        if (width === 4) {
          data.setUint32(base + offset, Number(value & 0xffffffffn), true);
          return true;
        }
        if (width === 8) {
          data.setBigUint64(base + offset, BigInt.asUintN(64, value), true);
          return true;
        }
        return false;
      }
    }
  }
}
