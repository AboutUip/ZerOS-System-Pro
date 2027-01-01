/**
 * @module ZerOS.Hardware.Motherboard.ClockSeat
 * @description 主板上的时钟窗口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 把已经落地的定时器寄存器按公布的窗口坐上。
 * 时间源仍是 HostClock.nowNs，这里不另记起点，也不另造一只钟。
 * 32 位访问交给设备。更宽或没对齐的访问命中并失败，不落到内存颗粒。
 * 设备算出的电平只发布给监听。CPU 线程上已有的那一台 ZIRQ2 自己登记并跟随。
 * 不把协议向量 0x11 送进客程序，不改 trng0 的座位，也不把驱动阶段写成已经做完。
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

import machineSpec from "../../Machine/MachineSpec.json" with { type: "json" };
import { ZerOS as ClockConfigRoot } from "../../Clock/Config/ClockConfig";
import { ZerOS as WindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as EntropyRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as DeviceHost } from "../../Clock/Host/TimerDevice";
import { ClockReadPage } from "../../Clock/Host/ClockReadPage";
import type { ZerOS as DeviceType } from "../../Clock/Structure/TimerDevice";
import { ZerOS as ClockLineRoot } from "./ClockLine";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const RegisterBytes = ClockConfigRoot.Hardware.Clock.RegisterBytes;
      const WordBytes = ClockConfigRoot.Hardware.Clock.WordBytes;
      const MmioBits = ClockConfigRoot.Hardware.Clock.MmioBits;
      const U32Max = ClockConfigRoot.Hardware.Clock.U32Max;
      const IrqLine = ClockConfigRoot.Hardware.Clock.IrqLine;
      const BarBaseBytes = WindowRoot.Hardware.Clock.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Clock.BarSizeBytes;
      const AlignBytes = WindowRoot.Hardware.Clock.AlignBytes;
      const NativePageBytes = WindowRoot.Hardware.Clock.NativePageBytes;
      const TrngBaseBytes = EntropyRoot.Hardware.Entropy.BarBaseBytes;
      const TrngSizeBytes = EntropyRoot.Hardware.Entropy.BarSizeBytes;
      const createTimerDevice = DeviceHost.Hardware.Clock.createTimerDevice;
      const publishClockLine = ClockLineRoot.Hardware.Motherboard.publishClockLine;
      const seatPrefix = "[ZerOS.Hardware.Motherboard.ClockSeat]";

      type TimerDevice = DeviceType.Hardware.Clock.TimerDevice;

      /* ------------------------------------------------------------------ */
      /* 2. 窗口与座位                                                       */
      /* ------------------------------------------------------------------ */

      /**
       * 一次访问的分流结果。
       * `hit` 为假时调用方仍走内存。命中但 `ok` 为假是总线 fault，不能改去读颗粒。
       */
      export interface ClockAccess {
        readonly hit: boolean;
        readonly ok: boolean;
        readonly value: bigint;
        readonly message: string;
      }

      /** 坐上之后给驱动和自检看的窗口。线号进现有 ZIRQ2。协议向量不从这里送进客程序。 */
      export interface ClockSeatInfo {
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

      let device: TimerDevice | null = null;
      let page: ClockReadPage | null = null;
      let countHigh: number | null = null;
      let realtimeHigh: number | null = null;

      /** CPU binding precedes seatClock during cold boot. Publish only after
       * the BAR, source, protocol and IRQ have passed the normal seat checks. */
      export function bindClockReader(): SharedArrayBuffer {
        page?.revoke();
        page = new ClockReadPage();
        page.publish(false, countHigh);
        page.publish(true, realtimeHigh);
        if (device !== null) page.activate();
        return page.buffer;
      }

      export function powerOffClock(): void {
        page?.revoke();
        page = null;
        countHigh = realtimeHigh = null;
        const previous = device;
        device = null;
        previous?.powerOff();
      }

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
        if (!Object.hasOwn(machineSpec, key)) {
          fail(`MachineSpec ${key} is missing`);
        }
        const value: unknown = machineSpec[key];
        if (!isRecord(value)) {
          fail(`MachineSpec ${key} is missing`);
        }
        return value;
      }

      /**
       * 只读这一窗要避开的两端。
       * IOMMU 平台块占对齐后的一页。trng0 的基址和长度用已经公布的常量，这里不再写一遍。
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
       * 在 MMIO 窗口里放寄存器块。
       * 先避开 IOMMU 那一页和 trng0 的 BAR，再避开 trng0 所在的整页原生页缓存。
       * 这样 trng0 的页填充仍只拆自己的 BAR，不会把时钟采样装进缓存。
       */
      function placeBar(window: SpecWindow): number {
        const trngEnd = TrngBaseBytes + TrngSizeBytes;
        const trngPage = TrngBaseBytes - (TrngBaseBytes % NativePageBytes);
        const trngPageEnd = trngPage + NativePageBytes;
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
          const sameNativePage = cursor < trngPageEnd && end > trngPage;
          if (!overlapsReserved && !overlapsTrng && !sameNativePage) {
            return cursor;
          }
          cursor += window.alignment;
        }
        fail("the MMIO window has no room for the clock");
      }

      function miss(): ClockAccess {
        return { hit: false, ok: true, value: 0n, message: "" };
      }

      function fault(message: string): ClockAccess {
        return { hit: true, ok: false, value: 0n, message: `${seatPrefix} ${message}` };
      }

      function seatedDevice(): TimerDevice | null {
        return device;
      }

      /**
       * 坐上已经落地的定时器。
       * 重复调用直接返回，不换一只钟，也不改 trng0。
       * 默认读口是 HostClock.nowNs。
       */
      export function seatClock(): void {
        if (device !== null) {
          return;
        }
        if (BarSizeBytes !== RegisterBytes) {
          fail("clock register block does not match the published window");
        }
        const window = readWindow();
        const placed = placeBar(window);
        if (placed !== BarBaseBytes) {
          fail("clock BAR base does not match the published constant");
        }
        if (placed % AlignBytes !== 0) {
          fail("clock BAR is not page aligned");
        }
        const created = createTimerDevice({
          onLatch(realtime, high): void {
            if (realtime) realtimeHigh = high;
            else countHigh = high;
            page?.publish(realtime, high);
          },
          onLevel(high: boolean): void {
            publishClockLine(IrqLine, high);
          },
        });
        if (created.irqLine() !== IrqLine) {
          fail("clock IRQ line does not match the published constant");
        }
        device = created;
        page?.activate();
      }

      /** 当前座位。还没坐上时 `seated` 为假，基址仍是公布的那个数。 */
      export function clockSeatInfo(): ClockSeatInfo {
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

      function readRegister(current: TimerDevice, offset: number): number {
        const result = current.read(offset, MmioBits);
        if (!result.ok) {
          fail(`MMIO read fault ${result.fault}`);
        }
        return result.value >>> 0;
      }

      function writeRegister(current: TimerDevice, offset: number, value: number): void {
        const result = current.write(offset, MmioBits, value);
        if (!result.ok) {
          fail(`MMIO write fault ${result.fault}`);
        }
      }

      /**
       * 一次 8/16/32/64 位访问。
       * 宽度不是 32 或地址没有按 4 字节对齐时，命中并失败，不落到内存。
       */
      export function routeClockAccess(
        address: bigint,
        widthBits: number,
        writing: boolean,
        data: bigint,
      ): ClockAccess {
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
       * 刚好 4 字节并且对准时，和单次 MMIO 读一样采样。
       * 窗口以外的字节留 0，不向内存颗粒要。页填充不走这条，它会先把这一窗挖掉。
       */
      export function routeClockSpanRead(address: bigint, length: number): Uint8Array | null {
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
      export function routeClockSpanWrite(address: bigint, bytes: Uint8Array): boolean {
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
