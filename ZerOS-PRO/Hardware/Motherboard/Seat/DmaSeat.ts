/**
 * @module ZerOS.Hardware.Motherboard.DmaSeat
 * @description 主板上的 ZDMA1 座位
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把已经落地的 DMA 寄存器按公布的窗口坐上。
 * 32 位访问交给设备。更宽或没对齐的访问命中并失败，不落到内存颗粒。
 * MachineSpec 没有 dma 设备，ZDMA1 也没有分配主板 IRQ。模型自检用的线号留在设备里，不送进 ZIRQ1。
 * 不改 trng0 和时钟的座位，也不把驱动阶段写成已经做完。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 窗口与座位
 *   3. 寄存器访问
 *   4. 段访问
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import draftSpec from "../../Machine/MachineSpec.v2.draft.json" with { type: "json" };
import { ZerOS as DmaConfigRoot } from "../../Dma/Config/DmaConfig";
import { ZerOS as WindowRoot } from "../../Dma/Config/DmaWindow";
import { ZerOS as EntropyRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as ClockWindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as DeviceHost } from "../../Dma/Host/DmaDevice";
import type { ZerOS as DeviceType } from "../../Dma/Structure/DmaDevice";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const ActiveProtocol = DmaConfigRoot.Hardware.Dma.ActiveProtocol;
      const WordBytes = DmaConfigRoot.Hardware.Dma.WordBytes;
      const MmioBits = DmaConfigRoot.Hardware.Dma.MmioBits;
      const U32Max = DmaConfigRoot.Hardware.Dma.U32Max;
      const BarBaseBytes = WindowRoot.Hardware.Dma.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Dma.BarSizeBytes;
      const AlignBytes = WindowRoot.Hardware.Dma.AlignBytes;
      const NativePageBytes = WindowRoot.Hardware.Dma.NativePageBytes;
      const TrngBaseBytes = EntropyRoot.Hardware.Entropy.BarBaseBytes;
      const TrngSizeBytes = EntropyRoot.Hardware.Entropy.BarSizeBytes;
      const ClockBaseBytes = ClockWindowRoot.Hardware.Clock.BarBaseBytes;
      const ClockSizeBytes = ClockWindowRoot.Hardware.Clock.BarSizeBytes;
      const createDmaDevice = DeviceHost.Hardware.Dma.createDmaDevice;
      const seatPrefix = "[ZerOS.Hardware.Motherboard.DmaSeat]";

      type DmaDevice = DeviceType.Hardware.Dma.DmaDevice;

      /* ------------------------------------------------------------------ */
      /* 2. 窗口与座位                                                       */
      /* ------------------------------------------------------------------ */

      /**
       * 一次访问的分流结果。
       * `hit` 为假时调用方仍走内存。命中但 `ok` 为假是总线 fault，不能改去读颗粒。
       */
      export interface DmaAccess {
        readonly hit: boolean;
        readonly ok: boolean;
        readonly value: bigint;
        readonly message: string;
      }

      /**
       * 坐上之后给自检看的窗口。
       * `protocol` 是 ZDMA1 原文。这里没有 IRQ：合同没有分配线。
       */
      export interface DmaSeatInfo {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly protocol: string;
        readonly seated: boolean;
      }

      interface SpecWindow {
        readonly apertureBase: number;
        readonly apertureBytes: number;
        readonly alignment: number;
        readonly reservedBase: number;
      }

      let device: DmaDevice | null = null;

      function fail(message: string): never {
        throw new Error(`${seatPrefix} ${message}`);
      }

      function isRecord(value: unknown): value is Record<string, unknown> {
        return typeof value === "object" && value !== null && !Array.isArray(value);
      }

      function requireCount(record: Record<string, unknown>, key: string): number {
        const value = record[key];
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
          fail(`MachineSpec ${key} is not a byte count`);
        }
        return value;
      }

      function section(key: "mmioAperture" | "iommu"): Record<string, unknown> {
        if (!Object.hasOwn(draftSpec, key)) {
          fail(`MachineSpec ${key} is missing`);
        }
        const value: unknown = draftSpec[key];
        if (!isRecord(value)) {
          fail(`MachineSpec ${key} is missing`);
        }
        return value;
      }

      /**
       * 只读这一窗要避开的两端。
       * IOMMU 平台块占对齐后的一页。trng0 和时钟的基址、长度用已经公布的常量，这里不再写一遍。
       */
      function readWindow(): SpecWindow {
        const aperture = section("mmioAperture");
        const reserved = section("iommu");
        const alignment = requireCount(aperture, "alignmentBytes");
        if (alignment !== AlignBytes) {
          fail("MMIO alignment is not the published page");
        }
        return {
          apertureBase: requireCount(aperture, "baseBytes"),
          apertureBytes: requireCount(aperture, "sizeBytes"),
          alignment,
          reservedBase: requireCount(reserved, "baseBytes"),
        };
      }

      /**
       * 在 MMIO 窗口里放 BAR0。
       * 先避开 IOMMU 那一页、trng0 的 BAR 和时钟窗，再避开这两台各自所在的整页原生页缓存。
       * 页填充拆那两页时不会把 DMA 寄存器装进缓存；装进去的 0 会让下一次读不再问设备。
       */
      function placeBar(window: SpecWindow): number {
        const trngEnd = TrngBaseBytes + TrngSizeBytes;
        const trngPage = TrngBaseBytes - (TrngBaseBytes % NativePageBytes);
        const trngPageEnd = trngPage + NativePageBytes;
        const clockEnd = ClockBaseBytes + ClockSizeBytes;
        const clockPage = ClockBaseBytes - (ClockBaseBytes % NativePageBytes);
        const clockPageEnd = clockPage + NativePageBytes;
        const reservedEnd = window.reservedBase + window.alignment;
        const limit = window.apertureBase + window.apertureBytes;
        let cursor = window.apertureBase;
        if (cursor % window.alignment !== 0) {
          cursor += window.alignment - (cursor % window.alignment);
        }
        while (cursor + BarSizeBytes <= limit) {
          const end = cursor + BarSizeBytes;
          const overlapsReserved = cursor < reservedEnd && end > window.reservedBase;
          const overlapsTrng = cursor < trngEnd && end > TrngBaseBytes;
          const sameTrngPage = cursor < trngPageEnd && end > trngPage;
          const overlapsClock = cursor < clockEnd && end > ClockBaseBytes;
          const sameClockPage = cursor < clockPageEnd && end > clockPage;
          if (!overlapsReserved && !overlapsTrng && !sameTrngPage && !overlapsClock && !sameClockPage) {
            return cursor;
          }
          cursor += window.alignment;
        }
        fail("the MMIO window has no room for the DMA window");
      }

      function miss(): DmaAccess {
        return { hit: false, ok: true, value: 0n, message: "" };
      }

      function fault(message: string): DmaAccess {
        return { hit: true, ok: false, value: 0n, message: `${seatPrefix} ${message}` };
      }

      function seatedDevice(): DmaDevice | null {
        return device;
      }

      /**
       * 坐上已经落地的 DMA 设备。
       * 重复调用直接返回，不换一台设备，也不改 trng0 和时钟。
       * 合同没有 IRQ，这里不向 ZIRQ1 登记线。
       */
      export function seatDma(): void {
        if (device !== null) {
          return;
        }
        const window = readWindow();
        const placed = placeBar(window);
        if (placed !== BarBaseBytes) {
          fail("DMA BAR base does not match the published constant");
        }
        if (placed % AlignBytes !== 0) {
          fail("DMA BAR is not page aligned");
        }
        device = createDmaDevice();
      }

      /** 当前座位。还没坐上时 `seated` 为假，基址和协议原文仍是公布的那一份。 */
      export function dmaSeatInfo(): DmaSeatInfo {
        return {
          baseBytes: BarBaseBytes,
          barBytes: BarSizeBytes,
          protocol: ActiveProtocol,
          seated: device !== null,
        };
      }

      /* ------------------------------------------------------------------ */
      /* 3. 寄存器                                                           */
      /* ------------------------------------------------------------------ */

      function byteOf(bit: bigint): number | null {
        if (bit < 0n || bit % 8n !== 0n) {
          return null;
        }
        const byte = bit / 8n;
        if (byte > BigInt(Number.MAX_SAFE_INTEGER)) {
          return null;
        }
        return Number(byte);
      }

      function overlapsBar(start: number, bytes: number): boolean {
        return start < BarBaseBytes + BarSizeBytes && start + bytes > BarBaseBytes;
      }

      function readRegister(current: DmaDevice, offset: number): number {
        const result = current.read(offset, MmioBits);
        if (!result.ok) {
          fail(`MMIO read fault ${result.fault}`);
        }
        return result.value >>> 0;
      }

      function writeRegister(current: DmaDevice, offset: number, value: number): void {
        const result = current.write(offset, MmioBits, value);
        if (!result.ok) {
          fail(`MMIO write fault ${result.fault}`);
        }
      }

      /**
       * 一次 8/16/32/64 位访问。
       * 宽度不是 32 或地址没有按 4 字节对齐时，命中并失败，不落到内存。
       */
      export function routeDmaAccess(
        address: bigint,
        widthBits: number,
        writing: boolean,
        data: bigint,
      ): DmaAccess {
        const current = seatedDevice();
        if (current === null) {
          return miss();
        }
        if (widthBits !== MmioBits) {
          const bytes = widthBits === 8 || widthBits === 16 || widthBits === 64 ? widthBits / 8 : 1;
          const start = byteOf(address);
          if (start !== null && overlapsBar(start, bytes)) {
            return fault("MMIO width is not 32");
          }
          return miss();
        }
        const start = byteOf(address);
        if (start === null) {
          return fault("MMIO address is not aligned");
        }
        if (!overlapsBar(start, WordBytes)) {
          return miss();
        }
        if (start % WordBytes !== 0 || start < BarBaseBytes || start + WordBytes > BarBaseBytes + BarSizeBytes) {
          return fault("MMIO address is not aligned");
        }
        const offset = start - BarBaseBytes;
        if (!writing) {
          return {
            hit: true,
            ok: true,
            value: BigInt(readRegister(current, offset)),
            message: "",
          };
        }
        if (data < 0n || data > BigInt(U32Max)) {
          return fault("MMIO store is not a 32-bit word");
        }
        writeRegister(current, offset, Number(data));
        return { hit: true, ok: true, value: 0n, message: "" };
      }

      /* ------------------------------------------------------------------ */
      /* 4. 段                                                               */
      /* ------------------------------------------------------------------ */

      function spanStart(address: bigint, length: number): number | null {
        if (!Number.isInteger(length) || length < 1) {
          return null;
        }
        return byteOf(address);
      }

      /**
       * 段里每个完整的 4 字节寄存器读一次。
       * 刚好 4 字节并且对准时，和单次 MMIO 读一样。
       * 窗口以外的字节留 0，不向内存颗粒要。页填充不走这条，它会先把这一窗挖掉。
       */
      export function routeDmaSpanRead(address: bigint, length: number): Uint8Array | null {
        const current = seatedDevice();
        const start = spanStart(address, length);
        if (current === null || start === null || !overlapsBar(start, length)) {
          return null;
        }
        if (address % 8n !== 0n) {
          fail("MMIO span is not aligned");
        }
        const out = new Uint8Array(length);
        const seen = new Map<number, number>();
        for (let index = 0; index < length; index += 1) {
          const absolute = start + index;
          if (absolute < BarBaseBytes || absolute >= BarBaseBytes + BarSizeBytes) {
            continue;
          }
          const aligned = absolute - (absolute % WordBytes);
          const local = aligned - start;
          if (aligned < BarBaseBytes || aligned + WordBytes > BarBaseBytes + BarSizeBytes) {
            fail("MMIO span splits a register");
          }
          if (local < 0 || local + WordBytes > length) {
            fail("MMIO span splits a register");
          }
          let word = seen.get(aligned);
          if (word === undefined) {
            word = readRegister(current, aligned - BarBaseBytes);
            seen.set(aligned, word);
          }
          const shift = (absolute - aligned) * 8;
          out[index] = (word >>> shift) & 0xff;
        }
        return out;
      }

      /**
       * 段里每个完整寄存器写一次。
       * 没有盖住窗口时返回假，调用方照旧写内存。
       * 把一个寄存器拆成半截就失败，不写进颗粒。
       */
      export function routeDmaSpanWrite(address: bigint, bytes: Uint8Array): boolean {
        const current = seatedDevice();
        const start = spanStart(address, bytes.length);
        if (current === null || start === null || !overlapsBar(start, bytes.length)) {
          return false;
        }
        if (address % 8n !== 0n) {
          fail("MMIO span is not aligned");
        }
        const length = bytes.length;
        for (let aligned = start - (start % WordBytes); aligned < start + length; aligned += WordBytes) {
          const local = aligned - start;
          const inside = aligned >= BarBaseBytes && aligned + WordBytes <= BarBaseBytes + BarSizeBytes;
          const touches = aligned < start + length && aligned + WordBytes > start && overlapsBar(aligned, WordBytes);
          if (!touches || !inside) {
            continue;
          }
          if (local < 0 || local + WordBytes > length) {
            fail("MMIO span splits a register");
          }
          let word = 0;
          for (let step = 0; step < WordBytes; step += 1) {
            word += (bytes[local + step] ?? 0) * (2 ** (step * 8));
          }
          writeRegister(current, aligned - BarBaseBytes, word >>> 0);
        }
        return true;
      }
    }
  }
}
