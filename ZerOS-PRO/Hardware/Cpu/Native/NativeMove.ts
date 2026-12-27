/**
 * @module ZerOS.Hardware.Cpu.NativeMove
 * @description NativeCore 的连续页搬运与脏区范围。
 *
 * 只处理已装入的 64 KiB 页。源或目的页缺失时先返回 miss，调用方装页后整段重试，
 * 不留下半段写入。源/目的重叠时用一次快照，非重叠时直接 Uint8Array.set。
 * 脏区用区间合并，1 MiB move 不再逐字节进 Set。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      export const NativePageOctets = 65536;
      const pageBase = (octet: number): number => octet - (octet % NativePageOctets);

      export interface NativeCopyResult {
        readonly ok: boolean;
        /** 缺页时的八位组地址；不是缺页时为 -1。 */
        readonly missOctet: number;
        /** 源区间里有 sparse 覆盖，调用方应走逐字节/快照回退。 */
        readonly sparseSource: boolean;
        readonly copied: number;
      }

      /**
       * C2 数据路径计数。调用方传入同一个对象累计一次操作；
       * byteMetadataOps 在连续页快路里必须保持 0。
       */
      export interface NativeCopyMetrics {
        byteMetadataOps: number;
        batches: number;
        scratchBytes: number;
        /** 当次操作后的脏区段数；由持有 BulkRanges 的调用方填写。 */
        dirtyRanges: number;
        /** 当次操作使代码/页缓存失效的次数；由 NativeCore 填写。 */
        cacheInvalidations: number;
        /** 操作不可抢占的最长墙钟毫秒；调用方用单调时钟填写。 */
        maxUninterruptibleMs: number;
      }

      function fail(missOctet: number, sparseSource: boolean): NativeCopyResult {
        return { ok: false, missOctet, sparseSource, copied: 0 };
      }

      /**
       * 把已装入的连续页从 fromOctet 搬到 toOctet。地址单位是八位组。
       * 任一源/目的页不在 pages 里时返回 missOctet，且不写任何字节。
       * sparse 只检查源区间；目的区间的 sparse 由调用方在成功后删除。
       *
       * 重叠搬运按 memmove 方向逐页/逐段执行，不申请整段临时缓冲；
       * 同页内交给 TypedArray.set 的重叠语义处理。
       */
      export function copyContiguous(
        pages: ReadonlyMap<number, Uint8Array>,
        fromOctet: number,
        toOctet: number,
        count: number,
        sparse?: ReadonlyMap<number, number>,
        metrics?: NativeCopyMetrics,
      ): NativeCopyResult {
        if (!Number.isSafeInteger(fromOctet) || !Number.isSafeInteger(toOctet) || !Number.isSafeInteger(count) || count < 1) {
          return fail(-1, false);
        }
        const fromEnd = fromOctet + count;
        const toEnd = toOctet + count;
        if (!Number.isSafeInteger(fromEnd) || !Number.isSafeInteger(toEnd)) {
          return fail(-1, false);
        }
        if (sparse !== undefined) {
          for (const key of sparse.keys()) {
            if (key >= fromOctet && key < fromEnd) {
              return fail(-1, true);
            }
          }
        }
        for (let base = pageBase(fromOctet); base < fromEnd; base += NativePageOctets) {
          if (!pages.has(base)) {
            return fail(base, false);
          }
        }
        for (let base = pageBase(toOctet); base < toEnd; base += NativePageOctets) {
          if (!pages.has(base)) {
            return fail(base, false);
          }
        }

        const overlapping = toOctet < fromEnd && fromOctet < toEnd;
        const backward = overlapping && toOctet > fromOctet;
        let offset = backward ? count : 0;
        const stop = backward ? 0 : count;
        while (offset !== stop) {
          let fromAt: number;
          let toAt: number;
          let take: number;
          if (backward) {
            const fromLast = fromOctet + offset - 1;
            const toLast = toOctet + offset - 1;
            const fromBase = pageBase(fromLast);
            const toBase = pageBase(toLast);
            take = Math.min(fromLast - fromBase + 1, toLast - toBase + 1, offset);
            offset -= take;
            fromAt = fromOctet + offset;
            toAt = toOctet + offset;
          } else {
            fromAt = fromOctet + offset;
            toAt = toOctet + offset;
            const fromBase = pageBase(fromAt);
            const toBase = pageBase(toAt);
            take = Math.min(NativePageOctets - (fromAt - fromBase), NativePageOctets - (toAt - toBase), count - offset);
          }
          const fromBase = pageBase(fromAt);
          const toBase = pageBase(toAt);
          const fromPage = pages.get(fromBase);
          const toPage = pages.get(toBase);
          if (fromPage === undefined || toPage === undefined) {
            return fail(fromPage === undefined ? fromBase : toBase, false);
          }
          const fromOffset = fromAt - fromBase;
          const toOffset = toAt - toBase;
          toPage.set(fromPage.subarray(fromOffset, fromOffset + take), toOffset);
          if (metrics !== undefined) {
            metrics.batches += 1;
          }
          if (!backward) {
            offset += take;
          }
        }
        return { ok: true, missOctet: -1, sparseSource: false, copied: count };
      }

      /**
       * 合并后的半开区间 [start,end)。区间数远小于字节数，适合 1 MiB 级块写。
       */
      export class BulkRanges {
        private runs: [number, number][] = [];

        public isEmpty(): boolean {
          return this.runs.length === 0;
        }

        /** 当前已合并的脏区段数。 */
        public get size(): number {
          return this.runs.length;
        }

        public clear(): void {
          this.runs.length = 0;
        }

        public addRange(start: number, count: number): void {
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || count < 1) {
            return;
          }
          const end = start + count;
          if (!Number.isSafeInteger(end)) {
            return;
          }
          /* 有序插入 + 原地合并：热路径不排序、不重建整张区间表。 */
          let low = 0;
          let high = this.runs.length;
          while (low < high) {
            const mid = (low + high) >>> 1;
            const run = this.runs[mid];
            if (run !== undefined && run[1] < start) {
              low = mid + 1;
            } else {
              high = mid;
            }
          }
          const first = low;
          let mergedStart = start;
          let mergedEnd = end;
          let index = first;
          while (index < this.runs.length) {
            const run = this.runs[index];
            if (run === undefined || run[0] > mergedEnd) {
              break;
            }
            if (run[0] < mergedStart) {
              mergedStart = run[0];
            }
            if (run[1] > mergedEnd) {
              mergedEnd = run[1];
            }
            index += 1;
          }
          if (index > first) {
            const head = this.runs[first];
            if (head !== undefined) {
              head[0] = mergedStart;
              head[1] = mergedEnd;
            }
            if (index - first > 1) {
              this.runs.splice(first + 1, index - first - 1);
            }
            return;
          }
          this.runs.splice(first, 0, [mergedStart, mergedEnd]);
        }

        public snapshot(): [number, number][] {
          return this.runs.map((run) => [run[0], run[1]]);
        }

        public has(octet: number): boolean {
          let low = 0;
          let high = this.runs.length - 1;
          while (low <= high) {
            const mid = (low + high) >> 1;
            const run = this.runs[mid];
            if (run === undefined) {
              return false;
            }
            if (octet < run[0]) {
              high = mid - 1;
            } else if (octet >= run[1]) {
              low = mid + 1;
            } else {
              return true;
            }
          }
          return false;
        }

        public removeRange(start: number, end: number): void {
          if (end <= start || this.runs.length === 0) {
            return;
          }
          /* 反向扫描并原地删/拆，写索引不会追上尚未读取的区间。 */
          for (let index = this.runs.length - 1; index >= 0; index -= 1) {
            const run = this.runs[index];
            if (run === undefined || run[1] <= start || run[0] >= end) {
              continue;
            }
            const keepLeft = run[0] < start;
            const keepRight = run[1] > end;
            if (keepLeft && keepRight) {
              this.runs[index] = [run[0], start];
              this.runs.splice(index + 1, 0, [end, run[1]]);
            } else if (keepLeft) {
              run[1] = start;
            } else if (keepRight) {
              run[0] = end;
            } else {
              this.runs.splice(index, 1);
            }
          }
        }

        /** 与 [start,end) 相交的八位组个数。 */
        public countIn(start: number, end: number): number {
          let count = 0;
          for (const run of this.runs) {
            if (run[1] <= start || run[0] >= end) {
              continue;
            }
            count += Math.min(run[1], end) - Math.max(run[0], start);
          }
          return count;
        }
      }
    }
  }
}
