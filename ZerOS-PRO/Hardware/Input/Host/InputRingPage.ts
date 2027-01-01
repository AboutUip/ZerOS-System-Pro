/**
 * @module ZerOS.Hardware.Input.InputRingPage
 * @description SharedArrayBuffer carrier for the guest-visible input rings.
 *
 * The board worker writes ZKP2/ZPP2 frames into this page and the CPU worker
 * reads them directly from the same SharedArrayBuffer. Unaligned/byte accesses
 * use ordinary shared views; the small ring header uses Atomics on 64-bit
 * words for publish/consume ordering.
 */
import { ZerOS as LayoutRoot } from "../Config/InputWireLayout";
import { ZerOS as DeviceBusLayoutRoot } from "../../DeviceBus/Config/DeviceBusLayout";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Input {
      const Layout = LayoutRoot.Hardware.Input;
      /* 共享页现在覆盖旧输入环 + DeviceBus；输入环函数仍可按全页范围访问，
         旧输入环自身的基址/头布局/偏移常量完全没有变化。 */
      const BaseBit = Layout.SharedPageBaseBit;
      const EndBit = Layout.SharedPageEndBit;
      const PageBytes = Layout.InputRingPageBytes;
      const KeyboardBaseOffset = Layout.InputKeyboardBaseOffsetBytes;
      const PointerBaseOffset = Layout.InputPointerBaseOffsetBytes;
      const HeaderBytes = 128;
      const DeviceBusBaseOffset = Layout.DeviceBusBaseOffsetBytes;
      const DeviceBusEndOffset = DeviceBusBaseOffset + Layout.DeviceBusBytes;
      const DeviceBusSlotTableBytes = 16 * 512;
      const DeviceBusMailboxConfig = DeviceBusLayoutRoot.Hardware.DeviceBus;
      const DeviceBusMailboxStride = DeviceBusMailboxConfig.DeviceBusMailboxByte.SlotStride;
      const DeviceBusMailboxHeaderBytes = DeviceBusMailboxConfig.DeviceBusMailboxByte.HeaderBytes;
      const DeviceBusMailboxSecondRing = DeviceBusMailboxConfig.DeviceBusMailboxByte.SecondRing;
      const KeyboardConsumerOffset = KeyboardBaseOffset + Layout.InputHeaderOffset.Consumer;
      const PointerConsumerOffset = PointerBaseOffset + Layout.InputHeaderOffset.Consumer;
      // Host-only doorbell in the reserved tail of the shared bus region.
      const ActivityIndex = (DeviceBusEndOffset - 8) >>> 3;
      const perfMark = PerfProbeRoot.Hardware.Diagnostics.perfMark;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;

      let ringShared = new SharedArrayBuffer(PageBytes);
      let ringBytes = new Uint8Array(ringShared);
      let ringView = new DataView(ringShared);
      let ringAtoms = new BigInt64Array(ringShared);

      export function inputRingBuffer(): SharedArrayBuffer {
        return ringShared;
      }

      export function mailboxActivity(): bigint {
        return Atomics.load(ringAtoms, ActivityIndex);
      }

      export function notifyMailboxActivity(): void {
        Atomics.add(ringAtoms, ActivityIndex, 1n);
        Atomics.notify(ringAtoms, ActivityIndex);
      }

      export async function waitMailboxActivity(observed: bigint): Promise<void> {
        await Atomics.waitAsync(ringAtoms, ActivityIndex, observed).value;
      }

      function notifyGuestStore(offset: number): void {
        if (offset === KeyboardConsumerOffset || offset === PointerConsumerOffset) {
          notifyMailboxActivity();
          return;
        }
        const local = offset - DeviceBusBaseOffset - DeviceBusMailboxConfig.DeviceBusMailboxByte.Base;
        if (local < 0 || local >= DeviceBusMailboxStride * 16) return;
        const within = local % DeviceBusMailboxStride;
        if (within === DeviceBusMailboxConfig.DeviceBusMailboxByte.Consumer
          || within === DeviceBusMailboxSecondRing + DeviceBusMailboxConfig.DeviceBusMailboxByte.Producer
          || within === DeviceBusMailboxSecondRing + 32) {
          notifyMailboxActivity();
        }
      }

      function initializeRing(baseOffset: number, magic: bigint, events: bigint, param: bigint): void {
        const h = Layout.InputHeaderOffset;
        const index = (offset: number): number => (baseOffset + offset) >>> 3;
        if (Atomics.load(ringAtoms, index(h.Magic)) === magic) {
          if (Atomics.load(ringAtoms, index(h.Ready)) !== 1n) {
            Atomics.store(ringAtoms, index(h.Ready), 1n);
          }
          return;
        }
        Atomics.store(ringAtoms, index(h.Generation), 1n);
        Atomics.store(ringAtoms, index(h.Events), events);
        Atomics.store(ringAtoms, index(h.Param), param);
        Atomics.store(ringAtoms, index(h.Producer), 0n);
        Atomics.store(ringAtoms, index(h.Consumer), 0n);
        Atomics.store(ringAtoms, index(h.Overflow), 0n);
        Atomics.store(ringAtoms, index(h.OverflowCount), 0n);
        Atomics.store(ringAtoms, index(h.Invalid), 0n);
        Atomics.store(ringAtoms, index(h.Magic), magic);
        Atomics.store(ringAtoms, index(h.Ready), 1n);
      }

      /**
       * Board-side early initialization: firmware can consume ZKP2/ZPP2 events
       * before the kernel reaches inputWireInit, and inputWireInit preserves
       * an already initialized ring's producer/consumer counters.
       */
      export function initializeInputRings(): void {
        initializeRing(KeyboardBaseOffset, Layout.InputMagicKeyboard, Layout.InputHeaderEvents, Layout.InputHeaderTextBytes);
        initializeRing(PointerBaseOffset, Layout.InputMagicPointer, Layout.InputHeaderEvents, Layout.InputHeaderPointers);
      }

      export function bindInputRingBuffer(buffer: SharedArrayBuffer): boolean {
        if (buffer.byteLength !== PageBytes) {
          return false;
        }
        ringShared = buffer;
        ringBytes = new Uint8Array(buffer);
        ringView = new DataView(buffer);
        ringAtoms = new BigInt64Array(buffer);
        return true;
      }

      /** Direct byte view for the board-side producer. */
      export function inputRingBytes(): Uint8Array {
        return ringBytes;
      }

      /** Direct data view for the board-side producer. */
      export function inputRingData(): DataView {
        return ringView;
      }

      /** 64-bit atomic view for shared ring headers. */
      export function inputRingWords(): BigInt64Array {
        return ringAtoms;
      }

      /** 只读验收快照：两条输入环的发布/消费序号与溢出/非法计数。 */
      export function inputRingSnapshot(): Record<string, unknown> {
        const h = Layout.InputHeaderOffset;
        const read = (baseOffset: number, offset: number): string => {
          const value = Atomics.load(ringAtoms, (baseOffset + offset) >>> 3);
          return value.toString();
        };
        const ring = (baseOffset: number): Record<string, string> => ({
          producer: read(baseOffset, h.Producer),
          consumer: read(baseOffset, h.Consumer),
          overflow: read(baseOffset, h.Overflow),
          overflowCount: read(baseOffset, h.OverflowCount),
          invalid: read(baseOffset, h.Invalid),
        });
        return {
          keyboard: ring(KeyboardBaseOffset),
          pointer: ring(PointerBaseOffset),
        };
      }

      export function inputRingContainsBit(bit: number): boolean {
        return bit >= BaseBit && bit < EndBit;
      }

      export function inputRingContainsOctet(octet: number): boolean {
        return octet >= BaseBit / 8 && octet < EndBit / 8;
      }

      function headerOctet(offset: number): boolean {
        return (offset >= KeyboardBaseOffset && offset < KeyboardBaseOffset + HeaderBytes)
          || (offset >= PointerBaseOffset && offset < PointerBaseOffset + HeaderBytes);
      }

      /** DeviceBus 元数据/邮箱环头与旧输入环环头走同一套共享内存原子访问。 */
      function deviceBusAtomicOctet(offset: number): boolean {
        if (offset < DeviceBusBaseOffset || offset >= DeviceBusEndOffset) {
          return false;
        }
        const local = offset - DeviceBusBaseOffset;
        if (local < 128) {
          return true;
        }
        if (local >= 128 && local < 128 + DeviceBusSlotTableBytes) {
          return true;
        }
        if (local >= DeviceBusMailboxConfig.DeviceBusMailboxByte.Base) {
          const rel = local - DeviceBusMailboxConfig.DeviceBusMailboxByte.Base;
          const slot = Math.floor(rel / DeviceBusMailboxStride);
          if (slot < 16) {
            const within = rel - slot * DeviceBusMailboxStride;
            if (within < DeviceBusMailboxHeaderBytes) {
              return true;
            }
            if (within >= DeviceBusMailboxSecondRing && within < DeviceBusMailboxSecondRing + DeviceBusMailboxHeaderBytes) {
              return true;
            }
          }
        }
        return false;
      }

      function atomicOctet(offset: number): boolean {
        return headerOctet(offset) || deviceBusAtomicOctet(offset);
      }

      export function inputRingReadByteAt(bit: number): number | null {
        const offset = (bit - BaseBit) / 8;
        if (!Number.isInteger(offset) || offset < 0 || offset >= (EndBit - BaseBit) / 8) {
          return null;
        }
        if (atomicOctet(offset)) {
          const word = Atomics.load(ringAtoms, offset >>> 3);
          const shift = BigInt((offset & 7) * 8);
          return Number((word >> shift) & 0xffn);
        }
        return ringBytes[offset] ?? 0;
      }

      export function inputRingWriteByteAt(bit: number, value: number): boolean {
        const offset = (bit - BaseBit) / 8;
        if (!Number.isInteger(offset) || offset < 0 || offset >= (EndBit - BaseBit) / 8) {
          return false;
        }
        if (atomicOctet(offset)) {
          const index = offset >>> 3;
          const shift = BigInt((offset & 7) * 8);
          const mask = 0xffn << shift;
          let current = Atomics.load(ringAtoms, index);
          for (;;) {
            const next = (current & ~mask) | (BigInt(value & 0xff) << shift);
            const seen = Atomics.compareExchange(ringAtoms, index, current, next);
            if (seen === current) {
               if (next !== current) notifyGuestStore(index * 8);
               return true;
            }
            current = seen;
          }
        }
        ringBytes[offset] = value & 0xff;
        return true;
      }

      export function inputRingReadWide(bit: number, count: number): bigint | null {
        if (count !== 1 && count !== 2 && count !== 4 && count !== 8) {
          return null;
        }
        if (bit % 8 !== 0) {
          return null;
        }
        const offset = (bit - BaseBit) / 8;
        const total = (EndBit - BaseBit) / 8;
        if (!Number.isInteger(offset) || offset < 0 || offset + count > total) {
          return null;
        }
        if (count === 8 && offset % 8 === 0 && atomicOctet(offset)) {
          return BigInt.asUintN(64, Atomics.load(ringAtoms, offset >>> 3));
        }
        if (count === 8) {
          return ringView.getBigUint64(offset, true);
        }
        if (count === 4) {
          return BigInt(ringView.getUint32(offset, true));
        }
        if (count === 2) {
          return BigInt(ringView.getUint16(offset, true));
        }
        return BigInt(ringBytes[offset] ?? 0);
      }

      export function inputRingWriteWide(bit: number, count: number, value: bigint): boolean {
        if (count !== 1 && count !== 2 && count !== 4 && count !== 8) {
          return false;
        }
        if (bit % 8 !== 0) {
          return false;
        }
        const offset = (bit - BaseBit) / 8;
        const total = (EndBit - BaseBit) / 8;
        if (!Number.isInteger(offset) || offset < 0 || offset + count > total) {
          return false;
        }
        if (count === 8 && offset % 8 === 0 && atomicOctet(offset)) {
          const previous = Atomics.load(ringAtoms, offset >>> 3);
          const next = BigInt.asIntN(64, value);
          Atomics.store(ringAtoms, offset >>> 3, next);
          if (next !== previous) notifyGuestStore(offset);
          if (offset === KeyboardConsumerOffset && next !== previous) {
            perfMark(PerfProbeKind.GuestInput, Number(BigInt.asUintN(64, next)), Number(BigInt.asUintN(64, previous)), 0, 0);
            perfCounter(PerfProbeKind.GuestInput);
          }
          return true;
        }
        if (count === 8) {
          ringView.setBigUint64(offset, BigInt.asUintN(64, value), true);
        } else if (count === 4) {
          ringView.setUint32(offset, Number(BigInt.asUintN(32, value)), true);
        } else if (count === 2) {
          ringView.setUint16(offset, Number(BigInt.asUintN(16, value)), true);
        } else {
          ringBytes[offset] = Number(BigInt.asUintN(8, value));
        }
        return true;
      }

      export function inputRingReadSpan(bit: bigint, length: number): Uint8Array | null {
        const start = Number((bit - BigInt(BaseBit)) / 8n);
        if (bit % 8n !== 0n || !Number.isSafeInteger(start) || length < 0) {
          return null;
        }
        const total = (EndBit - BaseBit) / 8;
        if (start < 0 || start + length > total) {
          return null;
        }
        const out = new Uint8Array(length);
        out.set(ringBytes.subarray(start, start + length));
        return out;
      }

      export function inputRingWriteSpan(bit: bigint, bytes: Uint8Array): boolean {
        const start = Number((bit - BigInt(BaseBit)) / 8n);
        if (bit % 8n !== 0n || !Number.isSafeInteger(start)) {
          return false;
        }
        const total = (EndBit - BaseBit) / 8;
        if (start < 0 || start + bytes.length > total) {
          return false;
        }
        ringBytes.set(bytes, start);
        return true;
      }

      export function inputRingHeaderLoad(byteOffset: number): bigint {
        if (byteOffset % 8 !== 0) {
          return 0n;
        }
        return Atomics.load(ringAtoms, byteOffset >>> 3);
      }

      export function inputRingHeaderStore(byteOffset: number, value: bigint): void {
        if (byteOffset % 8 !== 0) {
          return;
        }
        Atomics.store(ringAtoms, byteOffset >>> 3, BigInt.asIntN(64, value));
      }
    }
  }
}
