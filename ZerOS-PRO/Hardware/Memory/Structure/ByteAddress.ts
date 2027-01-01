/**
 * @module ZerOS.Hardware.Memory.ByteAddress
 * @description 64 位字节地址、长度、偏移的有界运算与区间选择
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 内存组的字节寻址层统一使用 bigint 承载 0..2^64-1 的字节地址、长度与偏移。
 * 区间判断、溢出判断和区间二分都在 bigint 上完成；只有已经证明落在局部
 * 页/段/缓冲范围内的偏移才允许转成 Number 下标。
 * 物理通道和位元端口通过显式换算跨越位、字节边界，失败不截断。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 常量与形状
 *   2. u64 门闩与区间运算
 *   3. 物理位地址换算
 *   4. 稀疏区间选择
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Memory {
      /* -------------------------------------------------------------------- */
      /* 1. 常量与形状                                                         */
      /* -------------------------------------------------------------------- */

      /** 单个 u64 字节地址上界：2^64 - 1。 */
      export const ByteAddressMax = 18446744073709551615n;

      /** u64 半开终点上界：2^64。区间 [start, end) 的 end 可以等于它。 */
      export const ByteRangeEndMax = 18446744073709551616n;

      /** 2^53 - 1，Number 能精确表示的最大整数。 */
      export const SafeIntegerMax = 9007199254740991n;

      /** 半开区间 [start, end)；end 可以等于 ByteRangeEndMax。 */
      export interface ByteRange {
        readonly start: bigint;
        readonly end: bigint;
        readonly length: bigint;
      }

      /** 找到覆盖某个地址的区间及区间内 bigint 偏移。 */
      export interface IntervalHit<T> {
        readonly interval: T;
        readonly localOffset: bigint;
      }

      /* -------------------------------------------------------------------- */
      /* 2. u64 门闩与区间运算                                                 */
      /* -------------------------------------------------------------------- */

      export function isByteU64(value: bigint): boolean {
        return typeof value === "bigint" && value >= 0n && value <= ByteAddressMax;
      }

      /** 把地址/长度/偏移收成 u64。Number 只接受安全非负整数。 */
      export function toByteU64(value: bigint | number): bigint | null {
        if (typeof value === "bigint") {
          return isByteU64(value) ? value : null;
        }
        if (!Number.isSafeInteger(value) || value < 0) {
          return null;
        }
        return BigInt(value);
      }

      /** 长度必须为正的 u64。 */
      export function toPositiveByteLength(value: bigint | number): bigint | null {
        const gated = toByteU64(value);
        if (gated === null || gated < 1n) {
          return null;
        }
        return gated;
      }

      /**
       * 检查字节半开区间 [start, start+length)。
       * start 必须是 u64 地址；正长度的最后一字节也必须是 u64 地址，
       * 因此 end 允许等于 2^64（表示最后一字节 2^64-1 之后）。
       * 长度为零只要求 start 是 u64。
       */
      export function checkedByteRange(start: bigint, length: bigint | number): ByteRange | null {
        if (!isByteU64(start)) {
          return null;
        }
        const size = toByteU64(length);
        if (size === null) {
          return null;
        }
        if (size === 0n) {
          return { start, end: start, length: 0n };
        }
        const end = start + size;
        if (end > ByteRangeEndMax) {
          return null;
        }
        return { start, end, length: size };
      }

      /** 同 checkedByteRange，失败抛 RangeError；调用方需要区分错误时用 checked 版本。 */
      export function requireByteRange(start: bigint, length: bigint | number): ByteRange {
        const range = checkedByteRange(start, length);
        if (range === null) {
          throw new RangeError("[ZerOS.Hardware.Memory.ByteAddress] byte range is outside u64");
        }
        return range;
      }

      /** 有界字节加法；结果不是 u64 时返回 null。 */
      export function addByteAddress(address: bigint, offset: bigint | number): bigint | null {
        const range = checkedByteRange(address, offset);
        if (range === null) {
          return null;
        }
        return range.end;
      }

      /**
       * 只有在偏移已经由区间选择证明落在局部对象内，且局部对象上界不超过
       * Number.MAX_SAFE_INTEGER 时才转 Number 索引。
       */
      export function localOffsetToNumber(offset: bigint, localBound: bigint): number | null {
        if (offset < 0n || localBound < 1n || localBound > SafeIntegerMax + 1n) {
          return null;
        }
        if (offset >= localBound || offset > SafeIntegerMax) {
          return null;
        }
        return Number(offset);
      }

      /* -------------------------------------------------------------------- */
      /* 3. 物理位地址换算                                                     */
      /* -------------------------------------------------------------------- */

      /** 字节地址转位地址（×8）；超过 u64 位地址线返回 null。 */
      export function bitAddressOfByte(byteAddress: bigint): bigint | null {
        if (!isByteU64(byteAddress)) {
          return null;
        }
        const bit = byteAddress * 8n;
        return bit <= ByteAddressMax ? bit : null;
      }

      /** 位地址转字节地址（÷8）；onlyAligned 为真时非整八位组返回 null。 */
      export function byteAddressOfBit(bitAddress: bigint, onlyAligned = true): bigint | null {
        if (!isByteU64(bitAddress)) {
          return null;
        }
        if (onlyAligned && bitAddress % 8n !== 0n) {
          return null;
        }
        return bitAddress / 8n;
      }

      /** 整机物理位下标分解；仅把已知为 0..7 的余数转换成 Number。 */
      export function splitBitAddress(bitAddress: bigint): {
        readonly byteAddress: bigint;
        readonly bit: number;
      } | null {
        const byteAddress = byteAddressOfBit(bitAddress, false);
        return byteAddress === null ? null : { byteAddress, bit: Number(bitAddress % 8n) };
      }

      /* -------------------------------------------------------------------- */
      /* 4. 稀疏区间选择                                                       */
      /* -------------------------------------------------------------------- */

      /**
       * 在按 start 升序、互不重叠的区间表里找覆盖 address 的区间。
       * 只比较 bigint；localOffset = address - interval.start 保持 bigint。
       */
      export function findInterval<T extends { readonly start: bigint; readonly end: bigint }>(
        intervals: readonly T[],
        address: bigint,
      ): IntervalHit<T> | null {
        if (!isByteU64(address)) {
          return null;
        }
        let low = 0;
        let high = intervals.length - 1;
        while (low <= high) {
          const mid = low + ((high - low) >> 1);
          const item = intervals[mid];
          if (item === undefined) {
            return null;
          }
          if (address < item.start) {
            high = mid - 1;
          } else if (address >= item.end) {
            low = mid + 1;
          } else {
            return { interval: item, localOffset: address - item.start };
          }
        }
        return null;
      }
    }
  }
}
