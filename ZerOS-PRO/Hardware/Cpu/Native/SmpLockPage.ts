/**
 * @module ZerOS.Hardware.Cpu.SmpLockPage
 * @description L2-0 LockSharedPage 的 32 KiB 共享页
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只拥有一个 32 KiB `SharedArrayBuffer` 和它的 64 位字视图。
 * 只做偏移检查；读写顺序由调用方的 Atomics 操作决定。
 * 不导入内存实现，不决定挂载。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 页面
 *   2. 访问
 * ---------------------------------------------------------------------------
 */

/* -------------------------------------------------------------------------- */
/* 1. 页面                                                                     */
/* -------------------------------------------------------------------------- */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const pageBytes = 32768;
      /* 默认缓冲只给同线程测试。真机由主板创建一块，bind 之后 CPU 与 kernelRead 共用。 */
      let lockShared = new SharedArrayBuffer(pageBytes);
      let lockWords = new BigInt64Array(lockShared);

      /** 32 KiB LockSharedPage 的底层 SAB。CPU 线程内的 NativeCore 直接使用它。 */
      export function smpLockBuffer(): SharedArrayBuffer {
        return lockShared;
      }

      /**
       * 换上主板交来的那一块 SAB。
       * 长度必须是 32 KiB。成功后本模块的原子读写都落到这块上。
       */
      export function bindSmpLockBuffer(buffer: SharedArrayBuffer): boolean {
        if (buffer.byteLength !== pageBytes) {
          return false;
        }
        lockShared = buffer;
        lockWords = new BigInt64Array(lockShared);
        return true;
      }

      /* -------------------------------------------------------------------- */
      /* 2. 访问                                                               */
      /* -------------------------------------------------------------------- */

      /** 按 64 位字访问 LockSharedPage。 */
      export function smpLockView(): BigInt64Array {
        return lockWords;
      }

      /** 字节偏移 -> 64 位字下标。越界、负数或未按 8 字节对齐返回 null。 */
      export function smpLockIndex(offset: bigint): number | null {
        if (offset < 0n || (offset & 7n) !== 0n || offset + 8n > BigInt(pageBytes)) {
          return null;
        }
        return Number(offset / 8n);
      }

      /** LockSharedPage 的 guest bit 地址起点。 */
      export const SmpLockBaseBit = 16777216;
      /** LockSharedPage 的 bit 长度。 */
      export const SmpLockBitLength = pageBytes * 8;

      /** guest bit 地址 -> 页内字节偏移。越界或未按八位组对齐返回 null。 */
      export function smpLockByteOffset(bit: bigint): number | null {
        const base = BigInt(SmpLockBaseBit);
        if (bit < base || bit + 8n > base + BigInt(SmpLockBitLength) || (bit & 7n) !== 0n) {
          return null;
        }
        return Number((bit - base) / 8n);
      }

      /** 读页内一个八位组；越界/未对齐返回 null。 */
      export function smpLockReadByte(bit: bigint): number | null {
        const offset = smpLockByteOffset(bit);
        if (offset === null) {
          return null;
        }
        const word = Atomics.load(lockWords, offset >>> 3);
        return Number((word >> BigInt((offset & 7) * 8)) & 0xffn);
      }

      /** 写页内一个八位组；返回是否命中页面。 */
      export function smpLockWriteByte(bit: bigint, value: number): boolean {
        const offset = smpLockByteOffset(bit);
        if (offset === null) {
          return false;
        }
        const index = offset >>> 3;
        const shift = BigInt((offset & 7) * 8);
        const mask = 0xffn << shift;
        let current = Atomics.load(lockWords, index);
        for (;;) {
          const next = (current & ~mask) | (BigInt(value & 0xff) << shift);
          const seen = Atomics.compareExchange(lockWords, index, current, next);
          if (seen === current) {
            return true;
          }
          current = seen;
        }
      }

      /** 读页内一段连续八位组；越界/未对齐返回 null。 */
      export function smpLockReadSpan(bit: bigint, length: number): Uint8Array | null {
        if (!Number.isInteger(length) || length < 0) {
          return null;
        }
        const first = smpLockByteOffset(bit);
        if (first === null || first + length > pageBytes) {
          return null;
        }
        const out = new Uint8Array(length);
        for (let index = 0; index < length; index += 1) {
          out[index] = smpLockReadByte(bit + BigInt(index) * 8n) ?? 0;
        }
        return out;
      }

      /** 写页内一段连续八位组；返回是否命中页面。 */
      export function smpLockWriteSpan(bit: bigint, bytes: Uint8Array): boolean {
        const first = smpLockByteOffset(bit);
        if (first === null || first + bytes.length > pageBytes) {
          return false;
        }
        for (let index = 0; index < bytes.length; index += 1) {
          smpLockWriteByte(bit + BigInt(index) * 8n, bytes[index] ?? 0);
        }
        return true;
      }
    }
  }
}
