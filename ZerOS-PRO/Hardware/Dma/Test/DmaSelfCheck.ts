/**
 * @module ZerOS.Hardware.Dma.DmaSelfCheck
 * @description ZDMA2 参考设备自检
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 核对 32 字节描述符、环的 2..4096、LENGTH 的 1..1 MiB、同队列不越序、
 * HEAD/TAIL/COMPLETED，以及门铃只写 TAIL。
 * 第一声门铃的 16 字节 TO_DEV 还要核对退休时读到的那一份。只数描述符、没看见字节，不算通过。
 * 未映射的 IOVA 按越界报错。映射表是设备自己的测试映射，不引用 IOMMU。
 * 不坐上主板，不写驱动，不占用预览端口，也不新增寄存器。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告与字节辅助
 *   3. 用例
 *   4. runDmaSelfCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/DmaConfig";
import { ZerOS as BarRegRoot } from "../Enum/BarRegister";
import { ZerOS as BarBitRoot } from "../Enum/BarBit";
import { ZerOS as CapRoot } from "../Enum/Capability";
import { ZerOS as FaultRoot } from "../Enum/MmioFault";
import { ZerOS as DmaRegRoot } from "../Enum/DmaRegister";
import { ZerOS as FieldRoot } from "../Enum/DescriptorField";
import { ZerOS as DescBitRoot } from "../Enum/DescriptorBit";
import { ZerOS as DmaBitRoot } from "../Enum/DmaBit";
import { ZerOS as DeviceHost } from "../Host/DmaDevice";
import { ZerOS as QueueHost } from "../Host/DmaQueue";
import type { ZerOS as DeviceType } from "../Structure/DmaDevice";
import type { ZerOS as MmioType } from "../Structure/MmioResult";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      const ActiveProtocol = ConfigRoot.Hardware.Dma.ActiveProtocol;
      const BarProtocol = ConfigRoot.Hardware.Dma.BarProtocol;
      const ZbarMagic = ConfigRoot.Hardware.Dma.ZbarMagic;
      const ZbarAbi = ConfigRoot.Hardware.Dma.ZbarAbi;
      const DeviceIdWord = ConfigRoot.Hardware.Dma.DeviceIdWord;
      const DeviceRevWord = ConfigRoot.Hardware.Dma.DeviceRevWord;
      const IrqLine = ConfigRoot.Hardware.Dma.IrqLine;
      const MinBarBytes = ConfigRoot.Hardware.Dma.MinBarBytes;
      const BarSizeBytes = ConfigRoot.Hardware.Dma.BarSizeBytes;
      const PageBytes = ConfigRoot.Hardware.Dma.PageBytes;
      const WordBytes = ConfigRoot.Hardware.Dma.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Dma.MmioBits;
      const RegBlockOffset = ConfigRoot.Hardware.Dma.RegBlockOffset;
      const RegBlockSizeBytes = ConfigRoot.Hardware.Dma.RegBlockSizeBytes;
      const QueueCount = ConfigRoot.Hardware.Dma.QueueCount;
      const DoorbellPages = ConfigRoot.Hardware.Dma.DoorbellPages;
      const BarCount = ConfigRoot.Hardware.Dma.BarCount;
      const CapEntryBytes = ConfigRoot.Hardware.Dma.CapEntryBytes;
      const CapVersion = ConfigRoot.Hardware.Dma.CapVersion;
      const DescriptorBytes = ConfigRoot.Hardware.Dma.DescriptorBytes;
      const ReservedBytes = ConfigRoot.Hardware.Dma.ReservedBytes;
      const RingCountMin = ConfigRoot.Hardware.Dma.RingCountMin;
      const RingCountMax = ConfigRoot.Hardware.Dma.RingCountMax;
      const RingLogMin = ConfigRoot.Hardware.Dma.RingLogMin;
      const RingLogMax = ConfigRoot.Hardware.Dma.RingLogMax;
      const LengthMin = ConfigRoot.Hardware.Dma.LengthMin;
      const LengthMaxBytes = ConfigRoot.Hardware.Dma.LengthMaxBytes;
      const NullGuardBytes = ConfigRoot.Hardware.Dma.NullGuardBytes;
      const BarRegister = BarRegRoot.Hardware.Dma.BarRegister;
      const ResetCtrlBit = BarBitRoot.Hardware.Dma.ResetCtrlBit;
      const ResetStatus = BarBitRoot.Hardware.Dma.ResetStatus;
      const BarStatusBit = BarBitRoot.Hardware.Dma.BarStatusBit;
      const BarErrorBit = BarBitRoot.Hardware.Dma.BarErrorBit;
      const CapId = CapRoot.Hardware.Dma.CapId;
      const CapFlag = CapRoot.Hardware.Dma.CapFlag;
      const MmioFault = FaultRoot.Hardware.Dma.MmioFault;
      const DmaRegister = DmaRegRoot.Hardware.Dma.DmaRegister;
      const DmaQueueStride = DmaRegRoot.Hardware.Dma.DmaQueueStride;
      const DoorbellTail = DmaRegRoot.Hardware.Dma.DoorbellTail;
      const DescriptorField = FieldRoot.Hardware.Dma.DescriptorField;
      const FlagBit = DescBitRoot.Hardware.Dma.FlagBit;
      const StatusBit = DescBitRoot.Hardware.Dma.StatusBit;
      const DmaEnableBit = DmaBitRoot.Hardware.Dma.DmaEnableBit;
      const DmaStatusBit = DmaBitRoot.Hardware.Dma.DmaStatusBit;
      const DmaErrorBit = DmaBitRoot.Hardware.Dma.DmaErrorBit;
      const createDmaDevice = DeviceHost.Hardware.Dma.createDmaDevice;
      const lastToDevPayload = QueueHost.Hardware.Dma.lastToDevPayload;
      const toDevReadSerial = QueueHost.Hardware.Dma.toDevReadSerial;
      const checkPrefix = "[ZerOS.Hardware.Dma.DmaSelfCheck]";

      type DmaDevice = DeviceType.Hardware.Dma.DmaDevice;
      type MmioResult = MmioType.Hardware.Dma.MmioResult;

      /** 自检摘要。队列数是这一份模型的发布数，不是协议把队列收成这个数。 */
      export interface DmaCheckReport {
        readonly protocol: string;
        readonly barProtocol: string;
        readonly cases: readonly string[];
        readonly queues: number;
        readonly ringMax: number;
        readonly lengthMax: number;
        readonly magic: string;
        readonly seated: false;
      }

      interface Posted {
        readonly iovaLo: number;
        readonly iovaHi: number;
        readonly length: number;
        readonly flags: number;
        readonly cookie: bigint;
        readonly reserved: bigint;
      }

      const IdMask = 0xffff;
      const VersionShift = 16;
      const FlagShift = 24;
      const ByteMask = 0xff;
      const DoorbellFlags = CapFlag.Required | CapFlag.UserMappable | CapFlag.Writeable | CapFlag.DoorbellPage;
      const KnownCapFlags = DoorbellFlags;

      /* ------------------------------------------------------------------ */
      /* 2. 报告与字节辅助                                                   */
      /* ------------------------------------------------------------------ */

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function open(): DmaDevice {
        return createDmaDevice();
      }

      function readAt(device: DmaDevice, offset: number): number {
        const result = device.read(offset, MmioBits);
        if (!result.ok) {
          fail(`read fault ${result.fault} at ${String(offset)}`);
        }
        return result.value;
      }

      function writeAt(device: DmaDevice, offset: number, value: number): void {
        const result = device.write(offset, MmioBits, value);
        if (!result.ok) {
          fail(`write fault ${result.fault} at ${String(offset)}`);
        }
      }

      function expectEqual(actual: number, expected: number, label: string): void {
        if (actual !== expected) {
          fail(`${label} got ${String(actual)} expected ${String(expected)}`);
        }
      }

      function expectSame(actual: bigint, expected: bigint, label: string): void {
        if (actual !== expected) {
          fail(`${label} cookie mismatch`);
        }
      }

      /** 退休抄下来的字节必须逐个相同。长度不对也失败，空读数不能冒充成功。 */
      function expectBytes(actual: Uint8Array, expected: readonly number[], label: string): void {
        if (actual.length !== expected.length) {
          fail(`${label} length got ${String(actual.length)} expected ${String(expected.length)}`);
        }
        for (let index = 0; index < expected.length; index += 1) {
          const seen = actual[index];
          const want = expected[index];
          if (seen === undefined || want === undefined || seen !== want) {
            fail(`${label} byte ${String(index)} got ${String(seen)} expected ${String(want)}`);
          }
        }
      }

      function expectFault(result: MmioResult, fault: string, label: string): void {
        if (result.ok) {
          fail(`${label} did not fault`);
        }
        if (result.fault !== fault) {
          fail(`${label} fault ${result.fault}`);
        }
      }

      function expectThrow(body: () => void, label: string): void {
        try {
          body();
        } catch (error: unknown) {
          if (error instanceof Error && error.message.startsWith("[ZerOS.Hardware.Dma.")) {
            return;
          }
          fail(`${label} threw an unexpected error`);
        }
        fail(`${label} did not throw`);
      }

      function reg(queue: number, register: number): number {
        return RegBlockOffset + (queue * DmaQueueStride) + register;
      }

      function doorbell(queue: number): number {
        return RegBlockOffset + RegBlockSizeBytes + (queue * PageBytes) + DoorbellTail;
      }

      function viewOf(bytes: Uint8Array): DataView {
        return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      }

      function post(bytes: Uint8Array, slot: number, posted: Posted): void {
        const at = slot * DescriptorBytes;
        if (at + DescriptorBytes > bytes.length) {
          fail("descriptor slot is outside the ring");
        }
        const view = viewOf(bytes);
        view.setUint32(at + DescriptorField.IovaLo, posted.iovaLo, true);
        view.setUint32(at + DescriptorField.IovaHi, posted.iovaHi, true);
        view.setUint32(at + DescriptorField.Length, posted.length, true);
        view.setUint16(at + DescriptorField.Flags, posted.flags, true);
        view.setUint16(at + DescriptorField.Status, StatusBit.Own, true);
        view.setBigUint64(at + DescriptorField.Cookie, posted.cookie, true);
        view.setBigUint64(at + DescriptorField.Reserved, posted.reserved, true);
      }

      function statusAt(bytes: Uint8Array, slot: number): number {
        return viewOf(bytes).getUint16((slot * DescriptorBytes) + DescriptorField.Status, true);
      }

      function lengthAt(bytes: Uint8Array, slot: number): number {
        return viewOf(bytes).getUint32((slot * DescriptorBytes) + DescriptorField.Length, true);
      }

      function cookieAt(bytes: Uint8Array, slot: number): bigint {
        return viewOf(bytes).getBigUint64((slot * DescriptorBytes) + DescriptorField.Cookie, true);
      }

      function byteAt(bytes: Uint8Array, index: number): number {
        const value = bytes[index];
        if (value === undefined) {
          fail(`byte ${String(index)} is missing`);
        }
        return value;
      }

      function clearQueueError(device: DmaDevice, queue: number): void {
        writeAt(device, reg(queue, DmaRegister.ErrorCode), readAt(device, reg(queue, DmaRegister.ErrorCode)));
      }

      function clearBarError(device: DmaDevice): void {
        writeAt(device, BarRegister.Error, readAt(device, BarRegister.Error));
      }

      function mapBytes(device: DmaDevice, iova: number, bytes: Uint8Array, toDev: boolean, fromDev: boolean): void {
        device.mapRegion({
          iova,
          length: bytes.length,
          toDev,
          fromDev,
          bytes,
        });
      }

      function arm(device: DmaDevice, queue: number, ringIova: number, log: number): void {
        writeAt(device, reg(queue, DmaRegister.RingBaseLo), ringIova);
        writeAt(device, reg(queue, DmaRegister.RingBaseHi), 0);
        writeAt(device, reg(queue, DmaRegister.RingSize), log);
        /* bit1 合同没有定义。写进去不能锁存，读回只有 ENABLE。 */
        writeAt(device, reg(queue, DmaRegister.DmaEnable), DmaEnableBit.Enable | (DmaEnableBit.Enable << 1));
        expectEqual(readAt(device, reg(queue, DmaRegister.DmaEnable)), DmaEnableBit.Enable, "enable readback");
      }

      function expectProgress(device: DmaDevice, queue: number, completed: number, count: number): void {
        expectEqual(readAt(device, reg(queue, DmaRegister.Completed)), completed, "completed");
        expectEqual(readAt(device, reg(queue, DmaRegister.Head)), completed % count, "head");
      }

      function coveringPower(end: number): number {
        let size = MinBarBytes;
        while (size < end) {
          size *= 2;
        }
        return size;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 用例                                                             */
      /* ------------------------------------------------------------------ */

      /** 把字面量常量收成 number / string，比较才不会被类型检查当成永假。 */
      function widen(value: number): number {
        return value;
      }

      function text(value: string): string {
        return value;
      }

      function checkLimits(): void {
        if ((1 << RingLogMin) !== RingCountMin || (1 << RingLogMax) !== RingCountMax) {
          fail("ring log does not match the protocol count");
        }
        if (widen(RingCountMin) !== 2 || widen(RingCountMax) !== 4096) {
          fail("ring count left the protocol range");
        }
        if (widen(LengthMin) !== 1 || widen(LengthMaxBytes) !== 1048576) {
          fail("length left the protocol range");
        }
        if (widen(NullGuardBytes) !== 65536 || widen(DescriptorBytes) !== 32 || widen(ReservedBytes) !== 8) {
          fail("descriptor or guard size drifted");
        }
        if (DescriptorField.Reserved + ReservedBytes !== DescriptorBytes) {
          fail("reserved bytes do not end the descriptor");
        }
        if (text(ActiveProtocol) !== "ZDMA2" || text(BarProtocol) !== "ZBAR2") {
          fail("protocol name drifted");
        }
      }

      function checkLayout(device: DmaDevice): void {
        const end = RegBlockOffset + RegBlockSizeBytes + (DoorbellPages * PageBytes);
        expectEqual(BarSizeBytes, coveringPower(end), "bar size");
        expectEqual(DoorbellPages, QueueCount, "doorbell pages");
        expectEqual(readAt(device, BarRegister.Magic), ZbarMagic, "magic");
        expectEqual(readAt(device, BarRegister.Abi), ZbarAbi, "abi");
        expectEqual(readAt(device, BarRegister.DeviceId), DeviceIdWord, "device id");
        expectEqual(readAt(device, BarRegister.DeviceRev), DeviceRevWord, "device rev");
        expectEqual(readAt(device, BarRegister.BarCount), BarCount, "bar count");
        expectEqual(readAt(device, BarRegister.CapListOff), BarRegister.CapArea, "cap list");
        expectEqual(readAt(device, BarRegister.ResetCtrl), 0, "reset ctrl");
        expectEqual(readAt(device, BarRegister.ResetStatus), ResetStatus.Done, "reset status");
        expectEqual(readAt(device, BarRegister.DeviceStatus), BarStatusBit.Ready, "ready");
        expectEqual(readAt(device, BarRegister.Error), 0, "bar error");
        if (device.lineAsserted() || device.irqLine() !== IrqLine) {
          fail("irq line is not idle");
        }
        for (let queue = 0; queue < QueueCount; queue += 1) {
          expectEqual(readAt(device, reg(queue, DmaRegister.DmaEnable)), 0, "enable");
          expectEqual(readAt(device, reg(queue, DmaRegister.Head)), 0, "head");
          expectEqual(readAt(device, reg(queue, DmaRegister.Tail)), 0, "tail");
          expectEqual(readAt(device, reg(queue, DmaRegister.Completed)), 0, "completed");
          expectEqual(readAt(device, reg(queue, DmaRegister.DmaStatus)), 0, "status");
        }
        const listOff = readAt(device, BarRegister.CapListOff);
        const listLen = readAt(device, BarRegister.CapListLen);
        if (listOff % WordBytes !== 0 || listLen % CapEntryBytes !== 0 || listLen === 0) {
          fail("capability list is not aligned");
        }
        let previousOffset = -1;
        let previousEnd = 0;
        let sawReg = false;
        let sawDma = false;
        let doorbells = 0;
        const entries = listLen / CapEntryBytes;
        for (let entry = 0; entry < entries; entry += 1) {
          const base = listOff + (entry * CapEntryBytes);
          const packed = readAt(device, base);
          const offset = readAt(device, base + WordBytes);
          const length = readAt(device, base + (WordBytes * 2));
          const id = packed & IdMask;
          const version = (packed >>> VersionShift) & ByteMask;
          const flags = (packed >>> FlagShift) & ByteMask;
          if (version !== CapVersion) {
            fail("capability version drifted");
          }
          if ((flags & ~KnownCapFlags) !== 0 || offset % WordBytes !== 0) {
            fail("capability flags or offset are illegal");
          }
          if (offset <= previousOffset || offset < previousEnd) {
            fail("capability ranges are not ascending");
          }
          previousOffset = offset;
          previousEnd = offset + length;
          if (id === CapId.RegBlock) {
            sawReg = offset === RegBlockOffset && length === RegBlockSizeBytes && flags === CapFlag.Required;
          }
          if (id === CapId.Dma && flags === CapFlag.Required && length === 0) {
            sawDma = true;
          }
          if (id === CapId.DoorbellPage) {
            const expected = RegBlockOffset + RegBlockSizeBytes + (doorbells * PageBytes);
            if (offset !== expected || length !== PageBytes || flags !== DoorbellFlags) {
              fail("doorbell capability is not behind REG_BLOCK");
            }
            doorbells += 1;
          }
        }
        if (!sawReg || !sawDma || doorbells !== DoorbellPages) {
          fail("capability chain is missing REG_BLOCK, DMA, or a doorbell");
        }
        if (previousEnd > BarSizeBytes) {
          fail("capability range leaves the BAR");
        }
      }

      function checkMmio(device: DmaDevice): void {
        expectFault(device.write(BarRegister.Magic, 16, 0), MmioFault.Width, "width 16");
        expectEqual(readAt(device, BarRegister.Error) & BarErrorBit.Bus, BarErrorBit.Bus, "bus after width");
        clearBarError(device);
        expectFault(device.write(BarRegister.Magic, 8, 0), MmioFault.Width, "width 8");
        clearBarError(device);
        expectFault(device.write(BarRegister.Magic, 64, 0), MmioFault.Width, "width 64");
        clearBarError(device);
        expectFault(device.read(RegBlockOffset + 2, MmioBits), MmioFault.Misaligned, "misaligned");
        clearBarError(device);
        expectFault(device.read(-4, MmioBits), MmioFault.OutOfRange, "negative");
        clearBarError(device);
        expectFault(device.read(BarSizeBytes, MmioBits), MmioFault.OutOfRange, "past bar");
        clearBarError(device);
        expectFault(device.read(doorbell(0), MmioBits), MmioFault.Doorbell, "doorbell read");
        clearBarError(device);
        expectFault(device.write(doorbell(0) + WordBytes, MmioBits, 1), MmioFault.Doorbell, "doorbell skip");
        clearBarError(device);
        expectEqual(readAt(device, BarRegister.Magic), ZbarMagic, "magic after faults");
        const hole = RegBlockOffset + (QueueCount * DmaQueueStride);
        expectEqual(readAt(device, hole), 0, "hole read");
        expectEqual(readAt(device, BarRegister.Error) & BarErrorBit.Unimplemented, BarErrorBit.Unimplemented, "unimplemented");
        clearBarError(device);
        writeAt(device, hole, 1);
        expectEqual(readAt(device, hole), 0, "hole still zero");
        expectEqual(readAt(device, BarRegister.Error) & BarErrorBit.Unimplemented, BarErrorBit.Unimplemented, "unimplemented write");
        clearBarError(device);
        for (let queue = 0; queue < QueueCount; queue += 1) {
          for (const register of [DmaRegister.Head, DmaRegister.Completed, DmaRegister.DmaStatus]) {
            const offset = reg(queue, register);
            const before = readAt(device, offset);
            writeAt(device, offset, 0xffffffff);
            expectEqual(readAt(device, offset), before, `queue ${String(queue)} read-only register ${String(register)}`);
          }
        }
        expectThrow(() => {
          device.write(BarRegister.Magic, MmioBits, -1);
        }, "non word");
      }

      function checkDoorbellAndOrder(device: DmaDevice): void {
        const count = 4;
        const ringIova = 0x00100000;
        const bufIova = 0x00200000;
        const ring = new Uint8Array(count * DescriptorBytes);
        const buffer = new Uint8Array(64);
        mapBytes(device, ringIova, ring, true, true);
        mapBytes(device, bufIova, buffer, true, false);
        arm(device, 0, ringIova, 2);
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)), 0, "clean enable");
        writeAt(device, reg(0, DmaRegister.RingSize), 3);
        expectEqual(readAt(device, reg(0, DmaRegister.RingSize)), 2, "size locked");
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.Permission, DmaErrorBit.Permission, "reprogram");
        clearQueueError(device, 0);
        const cookie = 0x0807060504030201n;
        /* 发布前写入已知的 16 字节。源缓冲自己持有它们，核对源缓冲证明不了退休读过。 */
        const PayloadBytes = 16;
        const payload = [
          0x5a, 0x44, 0x4d, 0x41, 0x20, 0x54, 0x4f, 0x44,
          0x45, 0x56, 0x20, 0x42, 0x59, 0x54, 0x45, 0x53,
        ];
        if (payload.length !== PayloadBytes) {
          fail("payload pattern is not 16 bytes");
        }
        for (let index = 0; index < payload.length; index += 1) {
          const value = payload[index];
          if (value === undefined) {
            fail("payload pattern is short");
          }
          buffer[index] = value;
        }
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: PayloadBytes,
          flags: FlagBit.ToDev | FlagBit.Fence | FlagBit.First | FlagBit.Last,
          cookie,
          reserved: 0n,
        });
        const readsBefore = toDevReadSerial();
        writeAt(device, doorbell(0), 1);
        expectEqual(readAt(device, reg(0, DmaRegister.Tail)), 1, "doorbell tail");
        expectEqual(statusAt(ring, 0) & StatusBit.Own, StatusBit.Own, "still owned");
        expectEqual(readAt(device, reg(0, DmaRegister.Completed)), 0, "doorbell did not complete");
        expectEqual(readAt(device, reg(0, DmaRegister.DmaStatus)), DmaStatusBit.Busy, "busy");
        expectEqual(device.service(0, 1), 1, "first retire");
        expectEqual(toDevReadSerial(), readsBefore + 1, "to-dev read");
        expectBytes(lastToDevPayload(), payload, "to-dev payload");
        expectEqual(statusAt(ring, 0), StatusBit.Done, "done");
        expectEqual(byteAt(ring, DescriptorField.Flags), FlagBit.ToDev | FlagBit.Fence | FlagBit.First | FlagBit.Last, "flags");
        expectEqual(byteAt(ring, DescriptorField.Status), StatusBit.Done, "status byte");
        expectEqual(byteAt(ring, DescriptorField.IovaLo), 0x00, "iova b0");
        expectEqual(byteAt(ring, DescriptorField.IovaLo + 2), 0x20, "iova b2");
        expectEqual(byteAt(ring, DescriptorField.Length), 16, "length byte");
        expectEqual(byteAt(ring, DescriptorField.Cookie), 0x01, "cookie b0");
        expectEqual(byteAt(ring, DescriptorField.Cookie + 7), 0x08, "cookie b7");
        expectSame(cookieAt(ring, 0), cookie, "cookie");
        expectProgress(device, 0, 1, count);
        writeAt(device, reg(0, DmaRegister.DmaEnable), 0);
        writeAt(device, doorbell(0), 2);
        expectEqual(readAt(device, reg(0, DmaRegister.Tail)), 1, "tail while disabled");
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.Permission, DmaErrorBit.Permission, "disabled submit");
        clearQueueError(device, 0);
        writeAt(device, reg(0, DmaRegister.DmaEnable), DmaEnableBit.Enable);
        const second = 0xffffffff00000001n;
        post(ring, 1, {
          iovaLo: bufIova + 16,
          iovaHi: 0,
          length: 8,
          flags: FlagBit.ToDev,
          cookie: second,
          reserved: 0n,
        });
        writeAt(device, reg(0, DmaRegister.Tail), 2);
        expectEqual(device.service(0, 1), 1, "second retire");
        expectEqual(statusAt(ring, 0), StatusBit.Done, "first stays first");
        expectEqual(statusAt(ring, 1), StatusBit.Done, "second done");
        expectSame(cookieAt(ring, 1), second, "second cookie");
        expectProgress(device, 0, 2, count);
        expectEqual(readAt(device, reg(1, DmaRegister.Tail)), 0, "other queue tail");
      }

      function checkFaults(device: DmaDevice): void {
        const readsAtFaults = toDevReadSerial();
        const count = 4;
        const ringIova = 0x00300000;
        const bufIova = 0x00400000;
        const ring = new Uint8Array(count * DescriptorBytes);
        const buffer = new Uint8Array(32);
        mapBytes(device, ringIova, ring, true, true);
        mapBytes(device, bufIova, buffer, true, false);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: 0x80000000,
          iovaHi: 0,
          length: 16,
          flags: FlagBit.ToDev,
          cookie: 11n,
          reserved: 0n,
        });
        post(ring, 1, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 16,
          flags: FlagBit.ToDev,
          cookie: 12n,
          reserved: 0n,
        });
        writeAt(device, doorbell(0), 2);
        expectEqual(device.service(0, 4), 1, "stop after fault");
        expectEqual(statusAt(ring, 0), StatusBit.Done | StatusBit.Error, "unmapped status");
        expectEqual(lengthAt(ring, 0), 0, "no bytes on fault");
        expectSame(cookieAt(ring, 0), 11n, "fault cookie");
        expectEqual(statusAt(ring, 1) & StatusBit.Own, StatusBit.Own, "next still owned");
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.OutOfRange, DmaErrorBit.OutOfRange, "out of range");
        expectEqual(readAt(device, BarRegister.Error) & BarErrorBit.Dma, BarErrorBit.Dma, "bar dma");
        expectEqual(device.service(0, 4), 0, "frozen");
        clearQueueError(device, 0);
        writeAt(device, doorbell(0), 3);
        expectEqual(readAt(device, reg(0, DmaRegister.Tail)), 2, "tail frozen");
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.Permission, DmaErrorBit.Permission, "submit while frozen");
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 1,
          length: 4,
          flags: FlagBit.ToDev,
          cookie: 13n,
          reserved: 0n,
        });
        writeAt(device, reg(0, DmaRegister.Tail), 1);
        device.service(0, 1);
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.IovaHi, DmaErrorBit.IovaHi, "iova hi");
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 4,
          flags: FlagBit.ToDev,
          cookie: 14n,
          reserved: 1n,
        });
        writeAt(device, reg(0, DmaRegister.Tail), 1);
        device.service(0, 1);
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.Reserved, DmaErrorBit.Reserved, "reserved");
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 4,
          flags: FlagBit.ToDev | (FlagBit.Last << 1),
          cookie: 15n,
          reserved: 0n,
        });
        writeAt(device, reg(0, DmaRegister.Tail), 1);
        device.service(0, 1);
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.Reserved, DmaErrorBit.Reserved, "flag reserved");
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 4,
          flags: FlagBit.FromDev,
          cookie: 16n,
          reserved: 0n,
        });
        writeAt(device, reg(0, DmaRegister.Tail), 1);
        device.service(0, 1);
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.Permission, DmaErrorBit.Permission, "direction");
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 0,
          flags: FlagBit.ToDev,
          cookie: 17n,
          reserved: 0n,
        });
        writeAt(device, reg(0, DmaRegister.Tail), 1);
        device.service(0, 1);
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.OutOfRange, DmaErrorBit.OutOfRange, "length zero");
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: LengthMaxBytes + 1,
          flags: FlagBit.ToDev,
          cookie: 18n,
          reserved: 0n,
        });
        writeAt(device, reg(0, DmaRegister.Tail), 1);
        device.service(0, 1);
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.OutOfRange, DmaErrorBit.OutOfRange, "length above 1 MiB");
        expectThrow(() => {
          mapBytes(device, NullGuardBytes - 1, new Uint8Array(1), true, true);
        }, "null guard");
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: 0x1000,
          iovaHi: 0,
          length: 1,
          flags: FlagBit.ToDev,
          cookie: 19n,
          reserved: 0n,
        });
        writeAt(device, reg(0, DmaRegister.Tail), 1);
        device.service(0, 1);
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.OutOfRange, DmaErrorBit.OutOfRange, "guard iova");
        expectEqual(toDevReadSerial(), readsAtFaults, "fault path did not read");
      }

      function checkCapacity(device: DmaDevice): void {
        const ringIova = 0x00500000;
        const bufIova = 0x00600000;
        const ring = new Uint8Array(RingCountMin * DescriptorBytes);
        const buffer = new Uint8Array(16);
        mapBytes(device, ringIova, ring, true, true);
        mapBytes(device, bufIova, buffer, true, true);
        writeAt(device, reg(0, DmaRegister.RingBaseLo), ringIova);
        writeAt(device, reg(0, DmaRegister.RingSize), 0);
        writeAt(device, reg(0, DmaRegister.DmaEnable), DmaEnableBit.Enable);
        expectEqual(readAt(device, reg(0, DmaRegister.DmaEnable)), 0, "log 0 rejected");
        clearQueueError(device, 0);
        writeAt(device, reg(0, DmaRegister.RingSize), RingLogMax + 1);
        writeAt(device, reg(0, DmaRegister.DmaEnable), DmaEnableBit.Enable);
        expectEqual(readAt(device, reg(0, DmaRegister.DmaEnable)), 0, "log 13 rejected");
        clearQueueError(device, 0);
        writeAt(device, reg(0, DmaRegister.RingSize), RingLogMin);
        writeAt(device, reg(0, DmaRegister.DmaEnable), DmaEnableBit.Enable);
        expectEqual(readAt(device, reg(0, DmaRegister.DmaEnable)), DmaEnableBit.Enable, "log 1 accepted");
        expectEqual(device.service(0, 1), 0, "empty");
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 4,
          flags: FlagBit.ToDev | FlagBit.FromDev,
          cookie: 21n,
          reserved: 0n,
        });
        writeAt(device, doorbell(0), 1);
        writeAt(device, doorbell(0), 0);
        expectEqual(readAt(device, reg(0, DmaRegister.Tail)), 1, "full tail");
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)) & DmaErrorBit.OutOfRange, DmaErrorBit.OutOfRange, "full");
        clearQueueError(device, 0);
        expectEqual(device.service(0, 2), 1, "drain one");
        expectProgress(device, 0, 1, RingCountMin);
        post(ring, 1, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 4,
          flags: FlagBit.FromDev,
          cookie: 22n,
          reserved: 0n,
        });
        writeAt(device, doorbell(0), 0);
        const readsBeforeFromDev = toDevReadSerial();
        expectEqual(device.service(0, 1), 1, "wrap");
        expectEqual(toDevReadSerial(), readsBeforeFromDev, "from-dev did not read");
        expectProgress(device, 0, 2, RingCountMin);
        expectEqual(statusAt(ring, 1), StatusBit.Done, "wrapped slot");
      }

      function checkMaxRing(device: DmaDevice): void {
        const ringIova = 0x01000000;
        const ring = new Uint8Array(RingCountMax * DescriptorBytes);
        mapBytes(device, ringIova, ring, true, true);
        arm(device, 0, ringIova, RingLogMax);
        expectEqual(readAt(device, reg(0, DmaRegister.RingSize)), RingLogMax, "max ring");
        expectEqual(readAt(device, reg(0, DmaRegister.DmaEnable)), DmaEnableBit.Enable, "max ring enabled");
      }

      function checkMebibyte(device: DmaDevice): void {
        const ringIova = 0x00700000;
        const bufIova = 0x00800000;
        const ring = new Uint8Array(RingCountMin * DescriptorBytes);
        const buffer = new Uint8Array(LengthMaxBytes);
        mapBytes(device, ringIova, ring, true, true);
        mapBytes(device, bufIova, buffer, true, false);
        arm(device, 0, ringIova, RingLogMin);
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: LengthMaxBytes,
          flags: FlagBit.ToDev,
          cookie: 31n,
          reserved: 0n,
        });
        writeAt(device, doorbell(0), 1);
        expectEqual(device.service(0, 1), 1, "1 MiB");
        expectEqual(statusAt(ring, 0), StatusBit.Done, "1 MiB done");
        expectEqual(lengthAt(ring, 0), LengthMaxBytes, "1 MiB length");
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)), 0, "1 MiB clean");
      }

      function checkCrossQueue(device: DmaDevice): void {
        const count = 4;
        const ring0 = 0x01100000;
        const ring1 = 0x01200000;
        const buf0 = 0x01300000;
        const buf1 = 0x01400000;
        const bytes0 = new Uint8Array(count * DescriptorBytes);
        const bytes1 = new Uint8Array(count * DescriptorBytes);
        const data0 = new Uint8Array(16);
        const data1 = new Uint8Array(16);
        mapBytes(device, ring0, bytes0, true, true);
        mapBytes(device, ring1, bytes1, true, true);
        mapBytes(device, buf0, data0, true, false);
        mapBytes(device, buf1, data1, true, false);
        arm(device, 0, ring0, 2);
        arm(device, 1, ring1, 2);
        post(bytes0, 0, {
          iovaLo: 0x80010000,
          iovaHi: 0,
          length: 8,
          flags: FlagBit.ToDev,
          cookie: 41n,
          reserved: 0n,
        });
        post(bytes0, 1, {
          iovaLo: buf0,
          iovaHi: 0,
          length: 8,
          flags: FlagBit.ToDev,
          cookie: 42n,
          reserved: 0n,
        });
        post(bytes1, 0, {
          iovaLo: buf1,
          iovaHi: 0,
          length: 8,
          flags: FlagBit.ToDev | FlagBit.Ie,
          cookie: 43n,
          reserved: 0n,
        });
        writeAt(device, doorbell(0), 2);
        writeAt(device, reg(1, DmaRegister.Tail), 1);
        expectEqual(device.service(1, 1), 1, "queue 1 completes");
        expectEqual(statusAt(bytes1, 0), StatusBit.Done, "queue 1 done");
        if (!device.lineAsserted()) {
          fail("ie did not raise the line");
        }
        expectEqual(device.service(0, 4), 1, "queue 0 stops");
        expectEqual(statusAt(bytes0, 1) & StatusBit.Own, StatusBit.Own, "queue 0 did not pass the fault");
        post(bytes1, 1, {
          iovaLo: buf1,
          iovaHi: 0,
          length: 4,
          flags: FlagBit.ToDev | FlagBit.Ie,
          cookie: 44n,
          reserved: 0n,
        });
        writeAt(device, doorbell(1), 2);
        expectEqual(device.service(1, 1), 1, "queue 1 still runs");
        expectEqual(device.service(0, 1), 0, "queue 0 stays frozen");
        expectEqual(statusAt(bytes0, 1) & StatusBit.Own, StatusBit.Own, "still owned after other queue");
        if (!device.lineAsserted()) {
          fail("line dropped before completed was read");
        }
        const completed = readAt(device, reg(1, DmaRegister.Completed));
        if (device.lineAsserted()) {
          fail("reading completed left the line high");
        }
        expectEqual(completed, 2, "queue 1 completed");
      }

      function checkResetAndUnmap(device: DmaDevice): void {
        const count = 4;
        const ringIova = 0x01500000;
        const bufIova = 0x01600000;
        const ring = new Uint8Array(count * DescriptorBytes);
        const buffer = new Uint8Array(32);
        mapBytes(device, ringIova, ring, true, true);
        mapBytes(device, bufIova, buffer, true, false);
        arm(device, 0, ringIova, 2);
        post(ring, 0, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 8,
          flags: FlagBit.ToDev | FlagBit.Ie,
          cookie: 51n,
          reserved: 0n,
        });
        post(ring, 1, {
          iovaLo: bufIova + 8,
          iovaHi: 0,
          length: 8,
          flags: FlagBit.ToDev | FlagBit.Ie,
          cookie: 52n,
          reserved: 0n,
        });
        writeAt(device, doorbell(0), 2);
        expectThrow(() => {
          device.unmapRegion(bufIova);
        }, "unmap in flight");
        expectEqual(device.service(0, 2), 2, "coalesced");
        if (!device.lineAsserted()) {
          fail("two ie completions did not leave the line high");
        }
        expectProgress(device, 0, 2, count);
        if (device.lineAsserted()) {
          fail("completed read did not drop the line");
        }
        expectThrow(() => {
          device.unmapRegion(ringIova);
        }, "unmap enabled ring");
        writeAt(device, reg(0, DmaRegister.DmaEnable), 0);
        device.unmapRegion(ringIova);
        mapBytes(device, ringIova, ring, true, true);
        writeAt(device, reg(0, DmaRegister.DmaEnable), DmaEnableBit.Enable);
        post(ring, 2, {
          iovaLo: bufIova,
          iovaHi: 0,
          length: 4,
          flags: FlagBit.ToDev,
          cookie: 53n,
          reserved: 0n,
        });
        post(ring, 3, {
          iovaLo: bufIova + 4,
          iovaHi: 0,
          length: 4,
          flags: FlagBit.ToDev,
          cookie: 54n,
          reserved: 0n,
        });
        writeAt(device, doorbell(0), 0);
        expectEqual(device.service(0, 1), 1, "one of two");
        const magic = readAt(device, BarRegister.Magic);
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        expectEqual(readAt(device, BarRegister.Magic), magic, "magic across reset");
        expectEqual(readAt(device, BarRegister.ResetStatus), ResetStatus.Done, "reset done");
        for (let queue = 0; queue < QueueCount; queue += 1) {
          expectEqual(readAt(device, reg(queue, DmaRegister.DmaEnable)), 0, `queue ${String(queue)} enable cleared`);
          expectEqual(readAt(device, reg(queue, DmaRegister.Head)), 0, `queue ${String(queue)} head cleared`);
          expectEqual(readAt(device, reg(queue, DmaRegister.Tail)), 0, `queue ${String(queue)} tail cleared`);
          expectEqual(readAt(device, reg(queue, DmaRegister.Completed)), 0, `queue ${String(queue)} completed cleared`);
        }
        expectEqual(statusAt(ring, 2), StatusBit.Done, "retired descriptor stays done");
        expectEqual(statusAt(ring, 3), StatusBit.Done | StatusBit.Cancelled, "inflight cancelled");
        expectEqual(lengthAt(ring, 3), 0, "cancelled length");
        expectSame(cookieAt(ring, 3), 54n, "cancelled cookie");
        if (device.lineAsserted()) {
          fail("reset left the line high");
        }
        device.unmapRegion(bufIova);
        device.unmapRegion(ringIova);
      }

      function checkGuardEdge(device: DmaDevice): void {
        const ringIova = 0x01800000;
        const edge = NullGuardBytes;
        const ring = new Uint8Array(RingCountMin * DescriptorBytes);
        const buffer = new Uint8Array(1);
        mapBytes(device, ringIova, ring, true, true);
        mapBytes(device, edge, buffer, true, false);
        arm(device, 0, ringIova, RingLogMin);
        post(ring, 0, {
          iovaLo: edge,
          iovaHi: 0,
          length: LengthMin,
          flags: FlagBit.ToDev,
          cookie: 61n,
          reserved: 0n,
        });
        writeAt(device, doorbell(0), 1);
        expectEqual(device.service(0, 1), 1, "first byte after guard");
        expectEqual(statusAt(ring, 0), StatusBit.Done, "edge done");
        expectEqual(readAt(device, reg(0, DmaRegister.ErrorCode)), 0, "edge clean");
      }

      /* ------------------------------------------------------------------ */
      /* 4. 入口                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 跑完这一份参考模型的合同用例。
       * 抛出的句子是英文 ASCII。通过不表示主板或其余虚拟硬件已经接上。
       */
      export function runDmaSelfCheck(): DmaCheckReport {
        checkLimits();
        const cases = [
          "layout",
          "mmio",
          "doorbell-order",
          "faults",
          "capacity",
          "max-ring",
          "one-mebibyte",
          "cross-queue",
          "reset-unmap",
          "guard-edge",
        ];
        checkLayout(open());
        checkMmio(open());
        checkDoorbellAndOrder(open());
        checkFaults(open());
        checkCapacity(open());
        checkMaxRing(open());
        checkMebibyte(open());
        checkCrossQueue(open());
        checkResetAndUnmap(open());
        checkGuardEdge(open());
        return {
          protocol: ActiveProtocol,
          barProtocol: BarProtocol,
          cases,
          queues: QueueCount,
          ringMax: RingCountMax,
          lengthMax: LengthMaxBytes,
          magic: ZbarMagic.toString(16),
          seated: false,
        };
      }
    }
  }
}
