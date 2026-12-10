/**
 * @module ZerOS.Hardware.Cpu.TrngGate
 * @description 原生取指对 trng0 寄存器窗的一次访问
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只判断地址落不落在已经公布的 trng0 BAR 上，并在缺页往返里完成一次 32 位访问。
 * 不保存 FIFO，不采样，也不向 CPU 投递 IRQ 20。
 * 页缓存不经过这里。调用方自己别把这 8192 字节装进页。
 * ZIRQ 窗口不在这里解码。调用方先问 ZIRQ，没有命中再问这里。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 窗口
 *   3. 一次访问
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as NativeRoot } from "./NativeRun";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const BarBaseBytes = ConfigRoot.Hardware.Entropy.BarBaseBytes;
      const BarSizeBytes = ConfigRoot.Hardware.Entropy.BarSizeBytes;
      const nativeMiss = NativeRoot.Hardware.Cpu.nativeMiss;

      const barBit = BigInt(BarBaseBytes) * 8n;
      const barEndBit = barBit + BigInt(BarSizeBytes) * 8n;
      const gatePrefix = "[ZerOS.Hardware.Cpu.TrngGate]";

      /* ------------------------------------------------------------------ */
      /* 2. 窗口                                                             */
      /* ------------------------------------------------------------------ */

      /** 页填充要避开的一段。起点是八位组下标，长度是字节数。 */
      export interface TrngSpan {
        readonly start: number;
        readonly count: number;
      }

      /**
       * 这一字节落在 trng0 的 BAR 里。
       * 下标是位地址除以 8，和页缓存的键相同。
       */
      export function trngOctet(index: number): boolean {
        return index >= BarBaseBytes && index < BarBaseBytes + BarSizeBytes;
      }

      /**
       * 把一次页读拆开，使送去主板的段不再盖住 trng0。
       * 没有重叠时返回空，调用方按原来的整页去读。
       * 整段都在 BAR 里时返回空数组，调用方什么都不装进缓存。
       */
      export function splitAroundTrng(start: number, count: number): readonly TrngSpan[] | null {
        if (!Number.isInteger(start) || !Number.isInteger(count) || count < 1 || start < 0) {
          return null;
        }
        const end = start + count;
        const barEnd = BarBaseBytes + BarSizeBytes;
        if (end <= BarBaseBytes || start >= barEnd) {
          return null;
        }
        const pieces: TrngSpan[] = [];
        if (start < BarBaseBytes) {
          pieces.push({ start, count: Math.min(end, BarBaseBytes) - start });
        }
        if (end > barEnd) {
          const from = Math.max(start, barEnd);
          pieces.push({ start: from, count: end - from });
        }
        return pieces;
      }

      function overlaps(bit: bigint, count: number): boolean {
        if (bit < 0n || bit % 8n !== 0n || count < 1) {
          return false;
        }
        const end = bit + BigInt(count) * 8n;
        return bit < barEndBit && end > barBit;
      }

      function alignedWord(bit: bigint): boolean {
        return bit >= barBit && bit % 32n === 0n && bit + 32n <= barEndBit;
      }

      function wordOf(bytes: Uint8Array): bigint {
        const word = ((bytes[0] ?? 0)
          + ((bytes[1] ?? 0) * 256)
          + ((bytes[2] ?? 0) * 65536)
          + ((bytes[3] ?? 0) * 16777216)) >>> 0;
        return BigInt(word);
      }

      function bytesOf(value: bigint): Uint8Array {
        const word = Number(value & 0xffffffffn) >>> 0;
        return new Uint8Array([
          word & 0xff,
          (word >>> 8) & 0xff,
          (word >>> 16) & 0xff,
          (word >>> 24) & 0xff,
        ]);
      }

      interface ReadShot {
        readonly op: "read";
        readonly bit: bigint;
        readonly value: bigint;
      }

      interface WriteShot {
        readonly op: "write";
        readonly bit: bigint;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 一次访问                                                         */
      /* ------------------------------------------------------------------ */

      /**
       * 原生宽读写和缺页往返之间的那一格。
       * 宽读写当时不能等主板。先抛缺页，往返把 4 个八位组交给设备，重试同一条时用这一格，不再读第二次。
       * DATA 因此只弹出一次。更宽的段不从这里读，页填充也不会把 STATUS 的 0 留在缓存里。
       */
      export class TrngGate {
        private shot: ReadShot | WriteShot | null = null;

        private pendingWrite: { readonly bit: bigint; readonly value: bigint } | null = null;

        /** 页缓存的键落在 trng0 的 8192 字节里。这种字节不装页，也不从页里读。 */
        public containsOctet(index: number): boolean {
          return trngOctet(index);
        }

        /** 缺页抛出来的位地址是不是这一窗，或是不是还没送出的写。 */
        public claims(bit: bigint): boolean {
          if (this.pendingWrite !== null) {
            return true;
          }
          return bit >= barBit && bit < barEndBit;
        }

        /**
         * 32 位读。
         * 不是这一窗就返回空，调用方继续走普通内存。
         * 宽度不是 32 或没有按 4 字节对齐时命中并失败，不落到页缓存，也不读设备。
         */
        public loadWide(
          bit: bigint,
          count: number,
        ): { readonly hit: true; readonly ok: boolean; readonly value: bigint } | null {
          if (!overlaps(bit, count)) {
            return null;
          }
          if (count !== 4 || !alignedWord(bit)) {
            return { hit: true, ok: false, value: 0n };
          }
          if (this.shot !== null && this.shot.op === "read" && this.shot.bit === bit) {
            const value = this.shot.value;
            this.shot = null;
            return { hit: true, ok: true, value };
          }
          throw nativeMiss(bit);
        }

        /**
         * 32 位写。
         * 重试看见写格就当作已经送出，不再写第二次。ENABLE 因此只进设备一次。
         */
        public storeWide(
          bit: bigint,
          count: number,
          value: bigint,
        ): { readonly hit: true; readonly ok: boolean } | null {
          if (!overlaps(bit, count)) {
            return null;
          }
          if (count !== 4 || !alignedWord(bit)) {
            return { hit: true, ok: false };
          }
          if (this.shot !== null && this.shot.op === "write" && this.shot.bit === bit) {
            this.shot = null;
            return { hit: true, ok: true };
          }
          this.pendingWrite = { bit, value };
          throw nativeMiss(bit);
        }

        /**
         * 缺页处理。返回真表示这一条要重试，设备已经看过这一次 32 位访问。
         * 读和写都只送 4 个八位组。更长的段不会从这里发出，DATA 也不会被页填充弹出。
         */
        public async finish(
          bit: bigint,
          read: (address: bigint, length: number) => Promise<Uint8Array>,
          write: (address: bigint, bytes: Uint8Array) => Promise<void>,
        ): Promise<boolean> {
          const pending = this.pendingWrite;
          if (pending !== null) {
            this.pendingWrite = null;
            await write(pending.bit, bytesOf(pending.value));
            this.shot = { op: "write", bit: pending.bit };
            return true;
          }
          if (!alignedWord(bit)) {
            return false;
          }
          const bytes = await read(bit, 4);
          if (bytes.length !== 4) {
            throw new Error(`${gatePrefix} MMIO read is short`);
          }
          this.shot = { op: "read", bit, value: wordOf(bytes) };
          return true;
        }
      }

      /** 这一次原生映像自己的一格。两颗核各有各的，不共用上一次的读值。 */
      export function createTrngGate(): TrngGate {
        return new TrngGate();
      }
    }
  }
}
