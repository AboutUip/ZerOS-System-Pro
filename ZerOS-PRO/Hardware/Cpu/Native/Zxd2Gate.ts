/**
 * @module ZerOS.Hardware.Cpu.Zxd2Gate
 * @description 原生取指对 ZXD2 BAR 的 32 位访问
 */

import { ZerOS as WindowRoot } from "../../Expansion/Config/Zxd2Window";
import { ZerOS as NativeRoot } from "./NativeRun";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const BarBaseBytes = WindowRoot.Hardware.Expansion.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Expansion.BarSizeBytes;
      const nativeMiss = NativeRoot.Hardware.Cpu.nativeMiss;

      const barBit = BigInt(BarBaseBytes) * 8n;
      const barEndBit = barBit + BigInt(BarSizeBytes) * 8n;
      const gatePrefix = "[ZerOS.Hardware.Cpu.Zxd2Gate]";

      export interface Zxd2Span {
        readonly start: number;
        readonly count: number;
      }

      export function zxd2Octet(index: number): boolean {
        return index >= BarBaseBytes && index < BarBaseBytes + BarSizeBytes;
      }

      export function splitAroundZxd2(start: number, count: number): readonly Zxd2Span[] | null {
        if (!Number.isInteger(start) || !Number.isInteger(count) || count < 1 || start < 0) {
          return null;
        }
        const end = start + count;
        const barEnd = BarBaseBytes + BarSizeBytes;
        if (end <= BarBaseBytes || start >= barEnd) {
          return null;
        }
        const pieces: Zxd2Span[] = [];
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

      function alignedWord(bit: bigint, count: number): boolean {
        if (bit < barBit) {
          return false;
        }
        if (count === 4) {
          return bit % 32n === 0n && bit + 32n <= barEndBit;
        }
        if (count === 8) {
          return bit % 64n === 0n && bit + 64n <= barEndBit;
        }
        return false;
      }

      function wordOf(bytes: Uint8Array): bigint {
        let value = 0n;
        for (let index = bytes.length - 1; index >= 0; index -= 1) {
          value = (value << 8n) | BigInt(bytes[index] ?? 0);
        }
        return value;
      }

      function bytesOf(value: bigint, count: number): Uint8Array {
        const out = new Uint8Array(count);
        let bits = value;
        for (let index = 0; index < count; index += 1) {
          out[index] = Number(bits & 0xffn);
          bits >>= 8n;
        }
        return out;
      }

      interface ReadShot {
        readonly op: "read";
        readonly bit: bigint;
        readonly count: number;
        readonly value: bigint;
      }

      interface WriteShot {
        readonly op: "write";
        readonly bit: bigint;
        readonly count: number;
      }

      export class Zxd2Gate {
        private shot: ReadShot | WriteShot | null = null;

        private pendingWrite: { readonly bit: bigint; readonly count: number; readonly value: bigint } | null = null;

        private pendingReadCount = 0;

        public containsOctet(index: number): boolean {
          return zxd2Octet(index);
        }

        public claims(bit: bigint): boolean {
          if (this.pendingWrite !== null) {
            return true;
          }
          return bit >= barBit && bit < barEndBit;
        }

        public loadWide(
          bit: bigint,
          count: number,
        ): { readonly hit: true; readonly ok: boolean; readonly value: bigint } | null {
          if (!overlaps(bit, count)) {
            return null;
          }
          if (!alignedWord(bit, count)) {
            return { hit: true, ok: false, value: 0n };
          }
          if (this.shot !== null && this.shot.op === "read" && this.shot.bit === bit && this.shot.count === count) {
            const value = this.shot.value;
            this.shot = null;
            return { hit: true, ok: true, value };
          }
          this.pendingReadCount = count;
          throw nativeMiss(bit);
        }

        public storeWide(
          bit: bigint,
          count: number,
          value: bigint,
        ): { readonly hit: true; readonly ok: boolean } | null {
          if (!overlaps(bit, count)) {
            return null;
          }
          if (!alignedWord(bit, count)) {
            return { hit: true, ok: false };
          }
          if (this.shot !== null && this.shot.op === "write" && this.shot.bit === bit && this.shot.count === count) {
            this.shot = null;
            return { hit: true, ok: true };
          }
          this.pendingWrite = { bit, count, value };
          throw nativeMiss(bit);
        }

        public async finish(
          bit: bigint,
          read: (address: bigint, length: number) => Promise<Uint8Array>,
          write: (address: bigint, bytes: Uint8Array) => Promise<void>,
        ): Promise<boolean> {
          const pending = this.pendingWrite;
          if (pending !== null) {
            this.pendingWrite = null;
            await write(pending.bit, bytesOf(pending.value, pending.count));
            this.shot = { op: "write", bit: pending.bit, count: pending.count };
            return true;
          }
          const count = this.pendingReadCount;
          this.pendingReadCount = 0;
          if ((count !== 4 && count !== 8) || !alignedWord(bit, count)) {
            return false;
          }
          const bytes = await read(bit, count);
          if (bytes.length !== count) {
            throw new Error(`${gatePrefix} MMIO read is short`);
          }
          this.shot = { op: "read", bit, count, value: wordOf(bytes) };
          return true;
        }
      }

      export function createZxd2Gate(): Zxd2Gate {
        return new Zxd2Gate();
      }
    }
  }
}
