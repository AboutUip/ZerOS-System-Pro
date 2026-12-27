/**
 * @module ZerOS.Hardware.Dma.DmaDevice
 * @description ZDMA2 参考设备的 BAR0
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 上电复位后实现 BAR0：第 0 页是 ZBAR2，`0x1000` 起是两个队列的环寄存器，
 * 寄存器页后面紧跟两页门铃。门铃页只写 offset 0 的 TAIL。
 * 不接主板，不写驱动。这一台设备自己的映射判断仍用测试映射，原来的自检继续走这条路径。
 * 把队列查找接到 IOMMU 域的适配在 `IommuLookup`，不从这里接主板。
 * 这一台设备不是“虚拟硬件已经补齐”。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. createDmaDevice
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
import { ZerOS as EffectRoot } from "../Enum/RegisterEffect";
import { ZerOS as MapHost } from "./TestMap";
import { ZerOS as QueueHost } from "./DmaQueue";
import type { ZerOS as MmioRoot } from "../Structure/MmioResult";
import type { ZerOS as DeviceRoot } from "../Structure/DmaDevice";
import type { ZerOS as QueueRoot } from "../Structure/DmaQueue";
import type { ZerOS as MapRoot } from "../Structure/MappedRange";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      const BarSizeBytes = ConfigRoot.Hardware.Dma.BarSizeBytes;
      const MinBarBytes = ConfigRoot.Hardware.Dma.MinBarBytes;
      const PageBytes = ConfigRoot.Hardware.Dma.PageBytes;
      const WordBytes = ConfigRoot.Hardware.Dma.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Dma.MmioBits;
      const U32Max = ConfigRoot.Hardware.Dma.U32Max;
      const RegBlockOffset = ConfigRoot.Hardware.Dma.RegBlockOffset;
      const RegBlockSizeBytes = ConfigRoot.Hardware.Dma.RegBlockSizeBytes;
      const QueueCount = ConfigRoot.Hardware.Dma.QueueCount;
      const ZbarMagic = ConfigRoot.Hardware.Dma.ZbarMagic;
      const ZbarAbi = ConfigRoot.Hardware.Dma.ZbarAbi;
      const DeviceIdWord = ConfigRoot.Hardware.Dma.DeviceIdWord;
      const DeviceRevWord = ConfigRoot.Hardware.Dma.DeviceRevWord;
      const IrqLine = ConfigRoot.Hardware.Dma.IrqLine;
      const CapEntryBytes = ConfigRoot.Hardware.Dma.CapEntryBytes;
      const CapVersion = ConfigRoot.Hardware.Dma.CapVersion;
      const BarRegister = BarRegRoot.Hardware.Dma.BarRegister;
      const ResetCtrlBit = BarBitRoot.Hardware.Dma.ResetCtrlBit;
      const ResetStatus = BarBitRoot.Hardware.Dma.ResetStatus;
      const BarStatusBit = BarBitRoot.Hardware.Dma.BarStatusBit;
      const BarErrorBit = BarBitRoot.Hardware.Dma.BarErrorBit;
      const CapId = CapRoot.Hardware.Dma.CapId;
      const CapFlag = CapRoot.Hardware.Dma.CapFlag;
      const MmioFault = FaultRoot.Hardware.Dma.MmioFault;
      const DmaQueueStride = DmaRegRoot.Hardware.Dma.DmaQueueStride;
      const DoorbellTail = DmaRegRoot.Hardware.Dma.DoorbellTail;
      const DmaRegister = DmaRegRoot.Hardware.Dma.DmaRegister;
      const RegisterEffect = EffectRoot.Hardware.Dma.RegisterEffect;
      const createTestMap = MapHost.Hardware.Dma.createTestMap;
      const createDmaQueue = QueueHost.Hardware.Dma.createDmaQueue;
      const devicePrefix = "[ZerOS.Hardware.Dma.DmaDevice]";

      type MmioResult = MmioRoot.Hardware.Dma.MmioResult;
      type MmioFaultCode = FaultRoot.Hardware.Dma.MmioFaultCode;
      type MappedRange = MapRoot.Hardware.Dma.MappedRange;
      type DmaQueueEngine = QueueRoot.Hardware.Dma.DmaQueueEngine;

      interface CapEntry {
        readonly id: number;
        readonly flags: number;
        readonly offset: number;
        readonly length: number;
      }

      const DoorbellBase = RegBlockOffset + RegBlockSizeBytes;
      const BarErrorMask = BarErrorBit.Unimplemented | BarErrorBit.Bus | BarErrorBit.Dma;
      const DoorbellFlags = CapFlag.Required | CapFlag.UserMappable | CapFlag.Writeable | CapFlag.DoorbellPage;

      /* ------------------------------------------------------------------ */
      /* 2. 设备                                                             */
      /* ------------------------------------------------------------------ */

      function assertLayout(): void {
        /* 用合同公式现算覆盖大小，避免把已经写死的比较交给类型检查当成永真。 */
        const end = DoorbellBase + (QueueCount * PageBytes);
        let size = MinBarBytes;
        while (size < end) {
          size *= 2;
        }
        if (size !== BarSizeBytes) {
          throw new Error(`${devicePrefix} register file does not fit the BAR`);
        }
      }

      /**
       * 能力链按 offset 升序，区间不重叠。
       * COHERENCY 和 DMA 没有自己的寄存器窗，length 为 0，排在 REG_BLOCK 前面。
       * 门铃页紧跟 REG_BLOCK，每队列一页。
       */
      function capabilityList(): readonly CapEntry[] {
        const beforeBlock = RegBlockOffset;
        return [
          {
            id: CapId.Reset,
            flags: CapFlag.Required,
            offset: BarRegister.ResetCtrl,
            length: BarRegister.ResetStatus - BarRegister.ResetCtrl + WordBytes,
          },
          {
            id: CapId.Irq,
            flags: CapFlag.Required,
            offset: BarRegister.DeviceStatus,
            length: WordBytes,
          },
          {
            id: CapId.Coherency,
            flags: CapFlag.Required,
            offset: beforeBlock - (WordBytes * 2),
            length: 0,
          },
          {
            id: CapId.Dma,
            flags: CapFlag.Required,
            offset: beforeBlock - WordBytes,
            length: 0,
          },
          {
            id: CapId.RegBlock,
            flags: CapFlag.Required,
            offset: RegBlockOffset,
            length: RegBlockSizeBytes,
          },
          {
            id: CapId.DoorbellPage,
            flags: DoorbellFlags,
            offset: DoorbellBase,
            length: PageBytes,
          },
          {
            id: CapId.DoorbellPage,
            flags: DoorbellFlags,
            offset: DoorbellBase + PageBytes,
            length: PageBytes,
          },
        ];
      }

      /**
       * 上电复位的一块 dma0。
       * 复位后两个队列的 DMA_ENABLE 都是 0。写门铃只推进 TAIL，退休要等 `service`。
       */
      export function createDmaDevice(options: { readonly batchBytes?: number } = {}): DeviceRoot.Hardware.Dma.DmaDevice {
        assertLayout();
        const map = createTestMap();
        const queues: DmaQueueEngine[] = [];
        for (let index = 0; index < QueueCount; index += 1) {
          queues.push(createDmaQueue((iova, length, toDev, fromDev) => map.lookup(iova, length, toDev, fromDev), options));
        }
        const caps = capabilityList();
        let barError = 0;
        let lineHigh = false;

        function queueAt(index: number): DmaQueueEngine {
          if (!Number.isInteger(index) || index < 0 || index >= QueueCount) {
            throw new Error(`${devicePrefix} queue index is out of range`);
          }
          const queue = queues[index];
          if (queue === undefined) {
            throw new Error(`${devicePrefix} queue index is out of range`);
          }
          return queue;
        }

        function refreshLine(): void {
          let high = false;
          for (const queue of queues) {
            if (queue.irqPending()) {
              high = true;
            }
          }
          lineHigh = high;
        }

        function watch<T>(queue: DmaQueueEngine, body: () => T): T {
          const before = queue.errorBits();
          const value = body();
          /* 只有新出现的队列错误才汇总到 BAR。W1C 把位清掉时不另报一次 DMA 错。 */
          const raised = queue.errorBits() & (~before >>> 0);
          if (raised !== 0) {
            barError |= BarErrorBit.Dma;
          }
          return value;
        }

        function resetDevice(): void {
          /* 合同顺序里这一台做得到的部分：先掩掉电平，再关 DMA，再中止在途，然后寄存器回到默认。 */
          lineHigh = false;
          for (const queue of queues) {
            queue.reset();
          }
          barError = 0;
          refreshLine();
        }

        function doorbellIndex(offset: number): number | null {
          if (offset < DoorbellBase || offset >= DoorbellBase + (QueueCount * PageBytes)) {
            return null;
          }
          return Math.floor((offset - DoorbellBase) / PageBytes);
        }

        function capWord(offset: number): number | null {
          const span = caps.length * CapEntryBytes;
          if (offset < BarRegister.CapArea || offset >= BarRegister.CapArea + span) {
            return null;
          }
          const index = (offset - BarRegister.CapArea) / WordBytes;
          const entryIndex = Math.floor(index / (CapEntryBytes / WordBytes));
          const part = index % (CapEntryBytes / WordBytes);
          const entry = caps[entryIndex];
          if (entry === undefined) {
            return null;
          }
          if (part === 0) {
            return (entry.id | (CapVersion << 16) | (entry.flags << 24)) >>> 0;
          }
          if (part === 1) {
            return entry.offset >>> 0;
          }
          return entry.length >>> 0;
        }

        function deviceStatusWord(): number {
          let value = BarStatusBit.Ready;
          if (lineHigh) {
            value |= BarStatusBit.IrqPending;
          }
          return value;
        }

        function readHeader(offset: number): number {
          const packed = capWord(offset);
          if (packed !== null) {
            return packed;
          }
          if (offset === BarRegister.Magic) {
            return ZbarMagic;
          }
          if (offset === BarRegister.Abi) {
            return ZbarAbi;
          }
          if (offset === BarRegister.DeviceId) {
            return DeviceIdWord;
          }
          if (offset === BarRegister.DeviceRev) {
            return DeviceRevWord;
          }
          if (offset === BarRegister.CapBitsLo || offset === BarRegister.CapBitsHi) {
            return 0;
          }
          if (offset === BarRegister.BarCount) {
            return ConfigRoot.Hardware.Dma.BarCount;
          }
          if (offset === BarRegister.CapListOff) {
            return BarRegister.CapArea;
          }
          if (offset === BarRegister.CapListLen) {
            return caps.length * CapEntryBytes;
          }
          if (offset === BarRegister.ResetCtrl) {
            return 0;
          }
          if (offset === BarRegister.ResetStatus) {
            /* 复位在模型里同步做完，读的时候已经是完成，不会停在忙。 */
            return ResetStatus.Done;
          }
          if (offset === BarRegister.DeviceStatus) {
            return deviceStatusWord();
          }
          if (offset === BarRegister.Error) {
            return barError & BarErrorMask;
          }
          return 0;
        }

        function decodeQueue(relative: number): { queue: number; register: number } | null {
          if (relative < 0 || relative >= QueueCount * DmaQueueStride) {
            return null;
          }
          const queue = Math.floor(relative / DmaQueueStride);
          const register = relative - (queue * DmaQueueStride);
          if (register !== DmaRegister.RingBaseLo
            && register !== DmaRegister.RingBaseHi
            && register !== DmaRegister.RingSize
            && register !== DmaRegister.Head
            && register !== DmaRegister.Tail
            && register !== DmaRegister.Completed
            && register !== DmaRegister.DmaStatus
            && register !== DmaRegister.DmaEnable
            && register !== DmaRegister.ErrorCode) {
            return null;
          }
          return { queue, register };
        }

        function noteUnimplemented(): void {
          barError |= BarErrorBit.Unimplemented;
        }

        function readQueue(relative: number): number {
          const decoded = decodeQueue(relative);
          if (decoded === null) {
            noteUnimplemented();
            return 0;
          }
          const queue = queueAt(decoded.queue);
          const value = queue.read(decoded.register);
          if (value === null) {
            noteUnimplemented();
            return 0;
          }
          if (decoded.register === DmaRegister.Completed) {
            refreshLine();
          }
          return value >>> 0;
        }

        function writeHeader(offset: number, value: number): void {
          if (offset === BarRegister.ResetCtrl) {
            if ((value & ResetCtrlBit.Trigger) !== 0) {
              resetDevice();
            }
            return;
          }
          if (offset === BarRegister.Error) {
            const clearing = value & BarErrorMask;
            barError = (barError & (~clearing >>> 0)) >>> 0;
          }
          /* 其余头寄存器只读。能力项和未占用字节写了也忽略，不当成未实现寄存器。 */
        }

        function writeQueue(relative: number, value: number): void {
          const decoded = decodeQueue(relative);
          if (decoded === null) {
            noteUnimplemented();
            return;
          }
          const queue = queueAt(decoded.queue);
          const effect = watch(queue, (): EffectRoot.Hardware.Dma.RegisterEffectCode => {
            return queue.write(decoded.register, value);
          });
          if (effect === RegisterEffect.Missing) {
            noteUnimplemented();
          }
        }

        function fault(kind: MmioFaultCode): MmioResult {
          barError |= BarErrorBit.Bus;
          return { ok: false, fault: kind };
        }

        function checkAccess(offset: number, bits: number): MmioResult | null {
          if (!Number.isInteger(bits) || bits !== MmioBits) {
            return fault(MmioFault.Width);
          }
          if (!Number.isInteger(offset) || offset < 0 || offset > BarSizeBytes - WordBytes) {
            return fault(MmioFault.OutOfRange);
          }
          if (offset % WordBytes !== 0) {
            return fault(MmioFault.Misaligned);
          }
          return null;
        }

        function performRead(offset: number): number {
          if (offset < RegBlockOffset) {
            return readHeader(offset);
          }
          if (offset < DoorbellBase) {
            return readQueue(offset - RegBlockOffset);
          }
          return 0;
        }

        function performWrite(offset: number, value: number): void {
          if (offset < RegBlockOffset) {
            writeHeader(offset, value);
            return;
          }
          if (offset < DoorbellBase) {
            writeQueue(offset - RegBlockOffset, value);
          }
        }

        resetDevice();

        return {
          read(offset: number, bits: number): MmioResult {
            const bad = checkAccess(offset, bits);
            if (bad !== null) {
              return bad;
            }
            /* 门铃页没有读口。读任何偏移都是 fault，包括 TAIL 那个字。 */
            if (doorbellIndex(offset) !== null) {
              return fault(MmioFault.Doorbell);
            }
            return { ok: true, value: performRead(offset) >>> 0 };
          },
          write(offset: number, bits: number, value: number): MmioResult {
            if (!Number.isInteger(value) || value < 0 || value > U32Max) {
              throw new Error(`${devicePrefix} MMIO data is not a 32-bit word`);
            }
            const bad = checkAccess(offset, bits);
            if (bad !== null) {
              return bad;
            }
            const doorbell = doorbellIndex(offset);
            if (doorbell !== null) {
              const pageOffset = offset - (DoorbellBase + (doorbell * PageBytes));
              if (pageOffset !== DoorbellTail) {
                return fault(MmioFault.Doorbell);
              }
              /* 门铃只推进这一队列的 TAIL，不在这次写里退休描述符。 */
              const queue = queueAt(doorbell);
              watch(queue, () => {
                queue.write(DmaRegister.Tail, value >>> 0);
              });
              return { ok: true, value: 0 };
            }
            performWrite(offset, value >>> 0);
            return { ok: true, value: 0 };
          },
          mapRegion(region: MappedRange): void {
            map.mapRegion(region);
          },
          unmapRegion(iova: number): void {
            const existing = map.region(iova);
            if (existing === null) {
              throw new Error(`${devicePrefix} unknown iova`);
            }
            for (const queue of queues) {
              if (queue.uses(existing.iova, existing.length)) {
                throw new Error(`${devicePrefix} unmap before quiesce`);
              }
            }
            map.unmap(iova);
          },
          service(queue: number, limit: number): number {
            const engine = queueAt(queue);
            const retired = watch(engine, (): number => engine.service(limit));
            refreshLine();
            return retired;
          },
          lineAsserted(): boolean {
            return lineHigh;
          },
          irqLine(): number {
            return IrqLine;
          },
        };
      }
    }
  }
}
