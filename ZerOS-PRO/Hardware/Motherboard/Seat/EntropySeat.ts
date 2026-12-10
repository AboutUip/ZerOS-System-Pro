/**
 * @module ZerOS.Hardware.Motherboard.EntropySeat
 * @description 主板上的 trng0 座位
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只把已经落地的 ZRNG1 参考设备按 MachineSpec 的 BAR 和 IRQ 20 坐上。
 * 座位提供原始熵。ChaCha20 仍在内核驱动里，不搬进这里。
 * 不改其它设备的座位，也不把驱动阶段写成已经做完。
 * 电平变化只发布给监听。CPU 线程上已有的那一台 ZIRQ1 自己登记并跟随，这里不另做控制器。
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
import { ZerOS as ConfigRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as TrngRegRoot } from "../../Entropy/Enum/TrngRegister";
import { ZerOS as DeviceHost } from "../../Entropy/Host/TrngDevice";
import type { ZerOS as DeviceType } from "../../Entropy/Structure/TrngDevice";
import { ZerOS as EntropyLineRoot } from "./EntropyLine";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const BarBaseBytes = ConfigRoot.Hardware.Entropy.BarBaseBytes;
      const BarSizeBytes = ConfigRoot.Hardware.Entropy.BarSizeBytes;
      const RegBlockOffset = ConfigRoot.Hardware.Entropy.RegBlockOffset;
      const PageBytes = ConfigRoot.Hardware.Entropy.PageBytes;
      const WordBytes = ConfigRoot.Hardware.Entropy.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Entropy.MmioBits;
      const IrqLine = ConfigRoot.Hardware.Entropy.IrqLine;
      const U32Max = ConfigRoot.Hardware.Entropy.U32Max;
      const TrngRegister = TrngRegRoot.Hardware.Entropy.TrngRegister;
      const createTrngDevice = DeviceHost.Hardware.Entropy.createTrngDevice;
      const publishEntropyLine = EntropyLineRoot.Hardware.Motherboard.publishEntropyLine;
      const seatPrefix = "[ZerOS.Hardware.Motherboard.EntropySeat]";

      type TrngDevice = DeviceType.Hardware.Entropy.TrngDevice;

      const fifoOffset = RegBlockOffset + TrngRegister.FifoLevel;
      const dataOffset = RegBlockOffset + TrngRegister.Data;
      const statusOffset = RegBlockOffset + TrngRegister.Status;

      /* ------------------------------------------------------------------ */
      /* 2. 窗口与座位                                                       */
      /* ------------------------------------------------------------------ */

      /**
       * 一次访问的分流结果。
       * `hit` 为假时调用方仍走内存。命中但 `ok` 为假是总线 fault，不能改去读颗粒。
       */
      export interface EntropyAccess {
        readonly hit: boolean;
        readonly ok: boolean;
        readonly value: bigint;
        readonly message: string;
      }

      /** 坐上之后给驱动和自检看的窗口。线号是规格上的那一条。驱动阶段还没做完。 */
      export interface EntropySeatInfo {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly irqLine: number;
        readonly seated: boolean;
      }

      interface SpecWindow {
        readonly apertureBase: number;
        readonly apertureBytes: number;
        readonly alignment: number;
        readonly reservedBase: number;
      }

      let device: TrngDevice | null = null;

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
       * 只读这一台要避开的窗口。
       * IOMMU 平台块的长度不在 devices 里。规格的对齐就是一页，参考块也是这一页。
       */
      function readWindow(): SpecWindow {
        const aperture = section("mmioAperture");
        const reserved = section("iommu");
        const alignment = requireCount(aperture, "alignmentBytes");
        if (alignment !== PageBytes) {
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
       * 在 MMIO 窗口里放 8 KiB，并且不盖住 IOMMU 那一页。
       * 算出来必须等于已经写给驱动的基址，否则驱动会读到别的空地址。
       */
      function placeBar(window: SpecWindow): number {
        const reservedEnd = window.reservedBase + window.alignment;
        const limit = window.apertureBase + window.apertureBytes;
        let cursor = window.apertureBase;
        while (cursor + BarSizeBytes <= limit) {
          const overlaps = cursor < reservedEnd && cursor + BarSizeBytes > window.reservedBase;
          if (!overlaps) {
            return cursor;
          }
          cursor += window.alignment;
        }
        fail("the MMIO window has no room for trng0");
      }

      function miss(): EntropyAccess {
        return { hit: false, ok: true, value: 0n, message: "" };
      }

      function fault(message: string): EntropyAccess {
        return { hit: true, ok: false, value: 0n, message: `${seatPrefix} ${message}` };
      }

      function seatedDevice(): TrngDevice | null {
        return device;
      }

      /**
       * 坐上 trng0。
       * 重复调用直接返回，不换一块新的 FIFO，也不改别的设备。
       */
      export function seatEntropy(): void {
        if (device !== null) {
          return;
        }
        const window = readWindow();
        const placed = placeBar(window);
        if (placed !== BarBaseBytes) {
          fail("trng0 BAR base does not match the published constant");
        }
        if (placed % PageBytes !== 0) {
          fail("trng0 BAR is not page aligned");
        }
        const created = createTrngDevice();
        if (created.irqLine() !== IrqLine) {
          fail("trng0 IRQ line does not match MachineSpec");
        }
        device = created;
        /* 刚坐上时线是低的。监听若已接上 ZIRQ1，会按现有登记把这条线记成未拉高。 */
        noteLine(created);
      }

      /** 当前座位。还没坐上时 `seated` 为假，基址仍是公布的那个数。 */
      export function entropySeatInfo(): EntropySeatInfo {
        return {
          baseBytes: BarBaseBytes,
          barBytes: BarSizeBytes,
          irqLine: IrqLine,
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

      /**
       * FIFO 空了才要一整条新字。
       * 里面还剩字时再要 64 个，装不下的会记成溢出并把 ERROR 粘住，驱动就会关死。
       */
      function refill(current: TrngDevice): void {
        const level = current.read(fifoOffset, MmioBits);
        if (!level.ok || level.value !== 0) {
          return;
        }
        current.pump();
      }

      /**
       * 读一个已对齐的寄存器。
       * 页填充不是 DATA 读：那种段里 DATA 和 STATUS 保持 0。
       * 这样填页既不会抽干 FIFO，也不会让驱动把缓存里的 0 字当成已经就绪的种子。
       * 只有单独的 32 位读才弹出 DATA，并在读水位之前把空 FIFO 补满。
       */
      /**
       * 设备自己决定电平。这里只把结果交出去。
       * 相同电平不会重复发布，所以一条一直为高的线不会被连续拉高。
       */
      function noteLine(current: TrngDevice): void {
        publishEntropyLine(current.irqLine(), current.lineAsserted());
      }

      function readRegister(current: TrngDevice, offset: number, sideEffect: boolean): number {
        if (!sideEffect && (offset === dataOffset || offset === statusOffset)) {
          return 0;
        }
        if (sideEffect && offset === fifoOffset) {
          refill(current);
        }
        const result = current.read(offset, MmioBits);
        if (!result.ok) {
          fail(`MMIO read fault ${result.fault}`);
        }
        /* 读 DATA 或补 FIFO 都可能改电平。发布发生在这一次访问之后，调用方不用再等。 */
        noteLine(current);
        return result.value >>> 0;
      }

      function writeRegister(current: TrngDevice, offset: number, value: number): void {
        const result = current.write(offset, MmioBits, value);
        if (!result.ok) {
          fail(`MMIO write fault ${result.fault}`);
        }
        noteLine(current);
      }

      /**
       * 一次 8/16/32/64 位访问。
       * 宽度不是 32 或地址没有按 4 字节对齐时，命中并失败，不落到内存。
       */
      export function routeEntropyAccess(
        address: bigint,
        widthBits: number,
        writing: boolean,
        data: bigint,
      ): EntropyAccess {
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
            value: BigInt(readRegister(current, offset, true)),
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
       * 长段里的 DATA 不弹出。刚好 4 字节并且对准 DATA 时，和单次 MMIO 读一样弹出。
       * 窗口里 BAR 以外的字节读成 0，不向内存颗粒要。
       */
      export function routeEntropySpanRead(address: bigint, length: number): Uint8Array | null {
        const current = seatedDevice();
        const start = spanStart(address, length);
        if (current === null || start === null || !overlapsBar(start, length)) {
          return null;
        }
        if (address % 8n !== 0n) {
          fail("MMIO span is not aligned");
        }
        const out = new Uint8Array(length);
        const sideEffect = length === WordBytes;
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
            word = readRegister(current, aligned - BarBaseBytes, sideEffect);
            seen.set(aligned, word);
          }
          const shift = (absolute - aligned) * 8;
          out[index] = (word >>> shift) & 0xff;
        }
        return out;
      }

      /**
       * 段里每个完整寄存器写一次。
       * 没有盖住 BAR 时返回假，调用方照旧写内存。
       * 把一个寄存器拆成半截就失败，不写进颗粒。
       */
      export function routeEntropySpanWrite(address: bigint, bytes: Uint8Array): boolean {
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
