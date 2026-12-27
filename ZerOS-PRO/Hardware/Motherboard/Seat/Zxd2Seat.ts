/**
 * @module ZerOS.Hardware.Motherboard.Zxd2Seat
 * @description 主板上的 ZXD2 BAR 座位
 *
 * BAR 放在 IOMMU 原生页之后。SQ/CQ 在 BAR 自己的页里，门铃写只发布累计
 * 下标；处理由设备异步完成，完成后写 CQ 并拉线 23。
 */

import machineSpec from "../../Machine/MachineSpec.json" with { type: "json" };
import { ZerOS as ConfigRoot } from "../../Expansion/Config/Zxd2Config";
import { ZerOS as WindowRoot } from "../../Expansion/Config/Zxd2Window";
import { ZerOS as EntropyRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as ClockWindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as DmaWindowRoot } from "../../Dma/Config/DmaWindow";
import { ZerOS as IommuWindowRoot } from "../../Iommu/Config/IommuWindow";
import { ZerOS as PortRoot } from "../Slot/Expansion/ExpansionPort";
import { ZerOS as LineRoot } from "./Zxd2Line";
import { ZerOS as IommuSeatRoot } from "./IommuSeat";
import { ZerOS as DeviceHost } from "../../Expansion/Host/Zxd2Device";
import type { ZerOS as DeviceType } from "../../Expansion/Host/Zxd2Device";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const BarBaseBytes = WindowRoot.Hardware.Expansion.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Expansion.BarSizeBytes;
      const AlignBytes = WindowRoot.Hardware.Expansion.AlignBytes;
      const NativePageBytes = WindowRoot.Hardware.Expansion.NativePageBytes;
      const WordBytes = ConfigRoot.Hardware.Expansion.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Expansion.MmioBits;
      const U32Max = ConfigRoot.Hardware.Expansion.U32Max;
      const PortIndex = ConfigRoot.Hardware.Expansion.PortIndex;
      const IrqBaseLine = ConfigRoot.Hardware.Expansion.IrqBaseLine;
      const IrqLineCount = ConfigRoot.Hardware.Expansion.IrqLineCount;
      const createZxd2Device = DeviceHost.Hardware.Expansion.createZxd2Device;
      const publishZxd2Line = LineRoot.Hardware.Motherboard.publishZxd2Line;
      const seatPrefix = "[ZerOS.Hardware.Motherboard.Zxd2Seat]";

      type Zxd2Device = DeviceType.Hardware.Expansion.Zxd2Device;

      export interface Zxd2Access {
        readonly hit: boolean;
        readonly ok: boolean;
        readonly value: bigint;
        readonly message: string;
      }

      export interface Zxd2SeatInfo {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly protocol: string;
        readonly irqLine: number;
        readonly seated: boolean;
      }

      interface SpecWindow {
        readonly apertureBase: number;
        readonly apertureBytes: number;
        readonly alignment: number;
        readonly reservedBase: number;
      }

      let device: Zxd2Device | null = null;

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

      /** ZXD2 必须在 IOMMU 整页之后，且不碰已公布的四台设备。 */
      function placeBar(window: SpecWindow): number {
        const limit = window.apertureBase + window.apertureBytes;
        const reservedEnd = Math.max(
          window.reservedBase + window.alignment,
          IommuWindowRoot.Hardware.Iommu.BarBaseBytes + NativePageBytes,
        );
        let cursor = Math.max(window.apertureBase, reservedEnd);
        if (cursor % window.alignment !== 0) {
          cursor += window.alignment - (cursor % window.alignment);
        }
        const others: readonly [number, number][] = [
          [EntropyRoot.Hardware.Entropy.BarBaseBytes, EntropyRoot.Hardware.Entropy.BarSizeBytes],
          [ClockWindowRoot.Hardware.Clock.BarBaseBytes, ClockWindowRoot.Hardware.Clock.BarSizeBytes],
          [DmaWindowRoot.Hardware.Dma.BarBaseBytes, DmaWindowRoot.Hardware.Dma.BarSizeBytes],
          [IommuWindowRoot.Hardware.Iommu.BarBaseBytes, IommuWindowRoot.Hardware.Iommu.BarSizeBytes],
        ];
        while (cursor + BarSizeBytes <= limit) {
          const end = cursor + BarSizeBytes;
          let clash = false;
          for (const [base, size] of others) {
            if (cursor < base + size && end > base) {
              clash = true;
              break;
            }
          }
          if (!clash) {
            return cursor;
          }
          cursor += window.alignment;
        }
        fail("the MMIO window has no room for the ZXD2 BAR");
      }

      function miss(): Zxd2Access {
        return { hit: false, ok: true, value: 0n, message: "" };
      }

      function fault(message: string): Zxd2Access {
        return { hit: true, ok: false, value: 0n, message: `${seatPrefix} ${message}` };
      }

      function seatedDevice(): Zxd2Device | null {
        return device;
      }

      export function seatZxd2(): void {
        if (device !== null) {
          return;
        }
        const window = readWindow();
        const placed = placeBar(window);
        if (placed !== BarBaseBytes) {
          fail("ZXD2 BAR base does not match the published constant");
        }
        if (placed % AlignBytes !== 0) {
          fail("ZXD2 BAR is not page aligned");
        }
        device = createZxd2Device({
          queue: async (queue, op, object, inputs, outputs) => {
            const provider = PortRoot.Hardware.Motherboard.Slot.Get(PortIndex);
            if (provider?.Queue === undefined) {
              return { status: 2, detail: 0, result: new Uint8Array(0) };
            }
            try {
              const reply = await PortRoot.Hardware.Motherboard.Slot.Queue(PortIndex, queue, op, object, inputs, outputs);
              if (reply === null) {
                return { status: 2, detail: 0, result: new Uint8Array(0) };
              }
              return { status: reply.status, detail: reply.detail, result: reply.result };
            } catch {
              return { status: 7, detail: 0, result: new Uint8Array(0) };
            }
          },
          onLevel: (line, high): void => {
            publishZxd2Line(line, high);
          },
          iommu: IommuSeatRoot.Hardware.Motherboard.iommuSeatedDevice() ?? undefined,
        });
        /* 先低电平登记 9 条队列完成线 22..30；客机 unmask 时 CPU 线程已经有这些线。 */
        for (let line = 0; line < IrqLineCount; line += 1) {
          publishZxd2Line(IrqBaseLine + line, false);
        }
      }

      export function zxd2SeatInfo(): Zxd2SeatInfo {
        return {
          baseBytes: BarBaseBytes,
          barBytes: BarSizeBytes,
          protocol: ConfigRoot.Hardware.Expansion.ActiveProtocol,
          irqLine: IrqBaseLine,
          seated: device !== null,
        };
      }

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

      function readRegister(current: Zxd2Device, offset: number): number {
        const result = current.read(offset, MmioBits);
        if (!result.ok) {
          fail(`MMIO read fault ${result.fault}`);
        }
        return result.value >>> 0;
      }

      function writeRegister(current: Zxd2Device, offset: number, value: number): void {
        const result = current.write(offset, MmioBits, value);
        if (!result.ok) {
          fail(`MMIO write fault ${result.fault}`);
        }
      }

      export function routeZxd2Access(
        address: bigint,
        widthBits: number,
        writing: boolean,
        data: bigint,
      ): Zxd2Access {
        const current = seatedDevice();
        if (current === null) {
          return miss();
        }
        if (widthBits !== 32 && widthBits !== 64) {
          const bytes = widthBits === 8 || widthBits === 16 ? widthBits / 8 : 1;
          const start = byteOf(address);
          if (start !== null && overlapsBar(start, bytes)) {
            return fault("MMIO width is not 32 or 64");
          }
          return miss();
        }
        const widthBytes = widthBits / 8;
        const start = byteOf(address);
        if (start === null) {
          return fault("MMIO address is not aligned");
        }
        if (!overlapsBar(start, widthBytes)) {
          return miss();
        }
        if (start % widthBytes !== 0 || start < BarBaseBytes || start + widthBytes > BarBaseBytes + BarSizeBytes) {
          return fault("MMIO address is not aligned");
        }
        const offset = start - BarBaseBytes;
        if (!writing) {
          if (widthBits === 32) {
            return { hit: true, ok: true, value: BigInt(readRegister(current, offset)), message: "" };
          }
          const lo = readRegister(current, offset);
          const hi = readRegister(current, offset + 4);
          return { hit: true, ok: true, value: BigInt(lo) | (BigInt(hi) << 32n), message: "" };
        }
        if (widthBits === 32) {
          if (data < 0n || data > BigInt(U32Max)) {
            return fault("MMIO store is not a 32-bit word");
          }
          writeRegister(current, offset, Number(data));
          return { hit: true, ok: true, value: 0n, message: "" };
        }
        if (data < 0n || data > 0xffffffffffffffffn) {
          return fault("MMIO store is not a 64-bit word");
        }
        writeRegister(current, offset, Number(data & 0xffffffffn));
        writeRegister(current, offset + 4, Number(data >> 32n));
        return { hit: true, ok: true, value: 0n, message: "" };
      }

      function spanStart(address: bigint, length: number): number | null {
        if (!Number.isInteger(length) || length < 1) {
          return null;
        }
        return byteOf(address);
      }

      export function routeZxd2SpanRead(address: bigint, length: number): Uint8Array | null {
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
          out[index] = (word >>> ((absolute - aligned) * 8)) & 0xff;
        }
        return out;
      }

      export function routeZxd2SpanWrite(address: bigint, bytes: Uint8Array): boolean {
        const current = seatedDevice();
        const start = spanStart(address, bytes.length);
        if (current === null || start === null || !overlapsBar(start, bytes.length)) {
          return false;
        }
        if (address % 8n !== 0n) {
          fail("MMIO span is not aligned");
        }
        for (let aligned = start - (start % WordBytes); aligned < start + bytes.length; aligned += WordBytes) {
          const local = aligned - start;
          const inside = aligned >= BarBaseBytes && aligned + WordBytes <= BarBaseBytes + BarSizeBytes;
          const touches = aligned < start + bytes.length && aligned + WordBytes > start && overlapsBar(aligned, WordBytes);
          if (!touches || !inside) {
            continue;
          }
          if (local < 0 || local + WordBytes > bytes.length) {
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
