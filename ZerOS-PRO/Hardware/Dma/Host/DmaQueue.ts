/**
 * @module ZerOS.Hardware.Dma.DmaQueue
 * @description 一个 ZDMA1 队列的环寄存器和按序退休
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只处理一个队列：编程环、接受 TAIL、按 head 顺序退休描述符。
 * 不解码 BAR 页，不拉公共头的电平线。门铃和 REG_BLOCK 的 TAIL 走同一条发布路径。
 * 同一队列不越过还没退休的描述符。跨队列的顺序不在这里建立。
 * 映射是否合法只问构造时传入的查找。本文件不引用 IOMMU，也不保存页表。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. createDmaQueue
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/DmaConfig";
import { ZerOS as RegRoot } from "../Enum/DmaRegister";
import { ZerOS as BitRoot } from "../Enum/DescriptorBit";
import { ZerOS as DmaBitRoot } from "../Enum/DmaBit";
import { ZerOS as HitRoot } from "../Enum/MapHit";
import { ZerOS as EffectRoot } from "../Enum/RegisterEffect";
import { ZerOS as StoreRoot } from "./DescriptorStore";
import type { ZerOS as QueueRoot } from "../Structure/DmaQueue";
import type { ZerOS as MapRoot } from "../Structure/MappedRange";
import type { ZerOS as DescRoot } from "../Structure/Descriptor";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      const DescriptorBytes = ConfigRoot.Hardware.Dma.DescriptorBytes;
      const RingLogMin = ConfigRoot.Hardware.Dma.RingLogMin;
      const RingLogMax = ConfigRoot.Hardware.Dma.RingLogMax;
      const LengthMin = ConfigRoot.Hardware.Dma.LengthMin;
      const LengthMaxBytes = ConfigRoot.Hardware.Dma.LengthMaxBytes;
      const IovaSpaceBytes = ConfigRoot.Hardware.Dma.IovaSpaceBytes;
      const DmaRegister = RegRoot.Hardware.Dma.DmaRegister;
      const FlagBit = BitRoot.Hardware.Dma.FlagBit;
      const FlagKnown = BitRoot.Hardware.Dma.FlagKnown;
      const StatusBit = BitRoot.Hardware.Dma.StatusBit;
      const DmaEnableBit = DmaBitRoot.Hardware.Dma.DmaEnableBit;
      const DmaStatusBit = DmaBitRoot.Hardware.Dma.DmaStatusBit;
      const DmaErrorBit = DmaBitRoot.Hardware.Dma.DmaErrorBit;
      const MapHit = HitRoot.Hardware.Dma.MapHit;
      const RegisterEffect = EffectRoot.Hardware.Dma.RegisterEffect;
      const readDescriptor = StoreRoot.Hardware.Dma.readDescriptor;
      const writeDescriptorResult = StoreRoot.Hardware.Dma.writeDescriptorResult;
      const queuePrefix = "[ZerOS.Hardware.Dma.DmaQueue]";

      type DmaQueueEngine = QueueRoot.Hardware.Dma.DmaQueueEngine;
      type MapQuery = MapRoot.Hardware.Dma.MapQuery;
      type Descriptor = DescRoot.Hardware.Dma.Descriptor;
      type RegisterEffectCode = EffectRoot.Hardware.Dma.RegisterEffectCode;

      /** 调用方提供的 IOVA 查询。队列不持有区间表，也不知道域号。 */
      export type QueueLookup = (iova: number, length: number, toDev: boolean, fromDev: boolean) => MapQuery;

      /* ------------------------------------------------------------------ */
      /* 2. 队列                                                             */
      /* ------------------------------------------------------------------ */

      function overlaps(left: number, leftLength: number, right: number, rightLength: number): boolean {
        return leftLength > 0 && rightLength > 0 && left < right + rightLength && right < left + leftLength;
      }

      /**
       * 上电后的一个空队列。
       * `HEAD` 不单独保存。它始终是 `COMPLETED mod N`，避免出现第二套完成计数。
       */
      export function createDmaQueue(lookup: QueueLookup): DmaQueueEngine {
        let baseLo = 0;
        let baseHi = 0;
        let ringLog = 0;
        let liveBase = 0;
        let liveHi = 0;
        let liveLog = 0;
        let liveCount = 0;
        let tail = 0;
        let completed = 0;
        let enabled = false;
        let frozen = false;
        let errorBits = 0;
        let iePending = false;

        function note(bit: number): void {
          errorBits |= bit;
        }

        function headIndex(): number {
          if (liveCount === 0) {
            return 0;
          }
          return completed % liveCount;
        }

        function busy(): boolean {
          return liveCount !== 0 && tail !== headIndex();
        }

        /** 还没跑过，也没有在途描述符，才允许改环基址和长度。 */
        function canReprogram(): boolean {
          return !enabled && !frozen && completed === 0 && tail === 0;
        }

        function disarm(): void {
          liveBase = 0;
          liveHi = 0;
          liveLog = 0;
          liveCount = 0;
        }

        function known(register: number): boolean {
          return register === DmaRegister.RingBaseLo
            || register === DmaRegister.RingBaseHi
            || register === DmaRegister.RingSize
            || register === DmaRegister.Head
            || register === DmaRegister.Tail
            || register === DmaRegister.Completed
            || register === DmaRegister.DmaStatus
            || register === DmaRegister.DmaEnable
            || register === DmaRegister.ErrorCode;
        }

        /**
         * 使能前核对环。
         * 环要自然对齐、HI 为 0、log2 落在 1..12，并且整段描述符都能读能写。
         * 描述符回写是设备写内存，所以环必须双向映射。
         */
        function install(): boolean {
          if (baseHi !== 0) {
            note(DmaErrorBit.IovaHi);
            return false;
          }
          if (ringLog < RingLogMin || ringLog > RingLogMax) {
            note(DmaErrorBit.OutOfRange);
            return false;
          }
          const count = 1 << ringLog;
          if (baseLo % DescriptorBytes !== 0) {
            note(DmaErrorBit.OutOfRange);
            return false;
          }
          const found = lookup(baseLo, count * DescriptorBytes, true, true);
          if (found.hit === MapHit.Permission) {
            note(DmaErrorBit.Permission);
            return false;
          }
          if (found.hit !== MapHit.Ok || found.span === null) {
            note(DmaErrorBit.OutOfRange);
            return false;
          }
          if (liveCount !== 0) {
            /* 已经装过的环不能在有进度时被另一组影子寄存器换掉。 */
            if (baseLo !== liveBase || baseHi !== liveHi || ringLog !== liveLog) {
              note(DmaErrorBit.Permission);
              return false;
            }
            return true;
          }
          liveBase = baseLo;
          liveHi = baseHi;
          liveLog = ringLog;
          liveCount = count;
          return true;
        }

        function ringSpan(): MapQuery | null {
          if (liveCount === 0) {
            return null;
          }
          return lookup(liveBase, liveCount * DescriptorBytes, true, true);
        }

        /** 环必须整段可读可写。查不到就当这次不能退休或不能证明安全。 */
        function openSpan(found: MapQuery | null): MapRoot.Hardware.Dma.MapSpan | null {
          if (found?.hit !== MapHit.Ok) {
            return null;
          }
          return found.span;
        }

        function slotOffset(spanOffset: number, slot: number): number {
          return spanOffset + slot * DescriptorBytes;
        }

        /**
         * 发布新的 TAIL。
         * 只接受向前、并且留下一个空槽的索引。满了或向后都拒绝，不把环看成空。
         */
        function publish(newTail: number): void {
          if (!enabled || frozen || liveCount === 0) {
            note(DmaErrorBit.Permission);
            return;
          }
          if (newTail >= liveCount) {
            note(DmaErrorBit.OutOfRange);
            return;
          }
          if (newTail === tail) {
            return;
          }
          const head = headIndex();
          const forward = (newTail - tail + liveCount) % liveCount;
          const available = (head - tail - 1 + liveCount) % liveCount;
          if (forward > available) {
            note(DmaErrorBit.OutOfRange);
            return;
          }
          tail = newTail;
        }

        function problemOf(desc: Descriptor): number | null {
          /* 停在第一个违反的合同条件上，避免一次描述符叠好几种错。 */
          if (desc.iovaHi !== 0) {
            return DmaErrorBit.IovaHi;
          }
          if (desc.reserved !== 0n) {
            return DmaErrorBit.Reserved;
          }
          if ((desc.flags & ~FlagKnown) !== 0) {
            return DmaErrorBit.Reserved;
          }
          if ((desc.status & ~StatusBit.Own) !== 0) {
            return DmaErrorBit.Reserved;
          }
          if (desc.length < LengthMin || desc.length > LengthMaxBytes) {
            return DmaErrorBit.OutOfRange;
          }
          const toDev = (desc.flags & FlagBit.ToDev) !== 0;
          const fromDev = (desc.flags & FlagBit.FromDev) !== 0;
          if (!toDev && !fromDev) {
            return DmaErrorBit.Permission;
          }
          const found = lookup(desc.iovaLo, desc.length, toDev, fromDev);
          if (found.hit === MapHit.Permission) {
            return DmaErrorBit.Permission;
          }
          if (found.hit !== MapHit.Ok) {
            return DmaErrorBit.OutOfRange;
          }
          return null;
        }

        function retire(bytes: Uint8Array, offset: number, desc: Descriptor, status: number, length: number): void {
          writeDescriptorResult(bytes, offset, status, length, desc.cookie);
          completed = (completed + 1) >>> 0;
          /* IE 只在退休时拉高。FENCE 不需要额外状态：后面的槽要等这一笔退休。 */
          if ((desc.flags & FlagBit.Ie) !== 0) {
            iePending = true;
          }
        }

        function descriptorBlocks(desc: Descriptor, iova: number, length: number): boolean {
          if (desc.iovaHi !== 0 || desc.length < 1 || desc.iovaLo > IovaSpaceBytes - desc.length) {
            return true;
          }
          return overlaps(desc.iovaLo, desc.length, iova, length);
        }

        function read(register: number): number | null {
          if (!known(register)) {
            return null;
          }
          if (register === DmaRegister.RingBaseLo) {
            return baseLo >>> 0;
          }
          if (register === DmaRegister.RingBaseHi) {
            return baseHi >>> 0;
          }
          if (register === DmaRegister.RingSize) {
            return ringLog >>> 0;
          }
          if (register === DmaRegister.Head) {
            return headIndex() >>> 0;
          }
          if (register === DmaRegister.Tail) {
            return tail >>> 0;
          }
          if (register === DmaRegister.Completed) {
            /* 合同没有单独的 irq_ack。读走完成计数视为驱动已经看见这一队列的 IE。 */
            iePending = false;
            return completed >>> 0;
          }
          if (register === DmaRegister.DmaStatus) {
            return busy() ? DmaStatusBit.Busy : 0;
          }
          if (register === DmaRegister.DmaEnable) {
            return enabled ? DmaEnableBit.Enable : 0;
          }
          return errorBits >>> 0;
        }

        function write(register: number, value: number): RegisterEffectCode {
          if (!known(register)) {
            return RegisterEffect.Missing;
          }
          if (register === DmaRegister.Head || register === DmaRegister.Completed || register === DmaRegister.DmaStatus) {
            return RegisterEffect.Ignored;
          }
          if (register === DmaRegister.RingBaseLo) {
            if (!canReprogram()) {
              note(DmaErrorBit.Permission);
              return RegisterEffect.Ignored;
            }
            baseLo = value >>> 0;
            disarm();
            return RegisterEffect.Applied;
          }
          if (register === DmaRegister.RingBaseHi) {
            if (!canReprogram()) {
              note(DmaErrorBit.Permission);
              return RegisterEffect.Ignored;
            }
            baseHi = value >>> 0;
            disarm();
            return RegisterEffect.Applied;
          }
          if (register === DmaRegister.RingSize) {
            if (!canReprogram()) {
              note(DmaErrorBit.Permission);
              return RegisterEffect.Ignored;
            }
            ringLog = value >>> 0;
            disarm();
            return RegisterEffect.Applied;
          }
          if (register === DmaRegister.Tail) {
            publish(value >>> 0);
            return RegisterEffect.Applied;
          }
          if (register === DmaRegister.ErrorCode) {
            errorBits = (errorBits & (~value >>> 0)) >>> 0;
            return RegisterEffect.Applied;
          }
          /* DMA_ENABLE。bit0 以外忽略。置 1 失败时保持 0，不把非法环装进去。 */
          if ((value & DmaEnableBit.Enable) === 0) {
            enabled = false;
            return RegisterEffect.Applied;
          }
          if (frozen) {
            note(DmaErrorBit.Permission);
            return RegisterEffect.Applied;
          }
          if (install()) {
            enabled = true;
          }
          return RegisterEffect.Applied;
        }

        function service(limit: number): number {
          if (!Number.isInteger(limit) || limit < 0) {
            throw new Error(`${queuePrefix} service limit is not a valid count`);
          }
          if (frozen || liveCount === 0 || limit === 0) {
            return 0;
          }
          const span = openSpan(ringSpan());
          if (span === null) {
            /* 环在使能之后丢了映射。不能退休，也不能假装完成。 */
            note(DmaErrorBit.OutOfRange);
            frozen = true;
            return 0;
          }
          let retired = 0;
          while (retired < limit) {
            const head = headIndex();
            if (head === tail) {
              break;
            }
            const offset = slotOffset(span.offset, head);
            const desc = readDescriptor(span.bytes, offset);
            /* OWN 还没置上就停。越过它会把后面的描述符提前完成。 */
            if ((desc.status & StatusBit.Own) === 0) {
              break;
            }
            const problem = problemOf(desc);
            if (problem !== null) {
              note(problem);
              retire(span.bytes, offset, desc, StatusBit.Done | StatusBit.Error, 0);
              frozen = true;
              retired += 1;
              break;
            }
            retire(span.bytes, offset, desc, StatusBit.Done, desc.length);
            retired += 1;
          }
          return retired;
        }

        function abortPublished(): void {
          const span = openSpan(ringSpan());
          if (liveCount === 0 || span === null) {
            return;
          }
          let slot = headIndex();
          let guard = 0;
          while (slot !== tail && guard < liveCount) {
            const offset = slotOffset(span.offset, slot);
            const desc = readDescriptor(span.bytes, offset);
            if ((desc.status & StatusBit.Own) === 0) {
              break;
            }
            /* 在途描述符还没搬字节。LENGTH 回写 0，状态是 DONE|CANCELLED，不拉 IE。 */
            writeDescriptorResult(
              span.bytes,
              offset,
              StatusBit.Done | StatusBit.Cancelled,
              0,
              desc.cookie,
            );
            slot = (slot + 1) % liveCount;
            guard += 1;
          }
        }

        function reset(): void {
          enabled = false;
          abortPublished();
          baseLo = 0;
          baseHi = 0;
          ringLog = 0;
          tail = 0;
          completed = 0;
          errorBits = 0;
          frozen = false;
          iePending = false;
          disarm();
        }

        function uses(iova: number, length: number): boolean {
          if (length < 1 || liveCount === 0) {
            return false;
          }
          const inFlight = tail !== headIndex();
          if ((enabled || inFlight) && overlaps(liveBase, liveCount * DescriptorBytes, iova, length)) {
            return true;
          }
          if (!inFlight) {
            return false;
          }
          const span = openSpan(ringSpan());
          if (span === null) {
            return true;
          }
          let slot = headIndex();
          let guard = 0;
          while (slot !== tail && guard < liveCount) {
            const desc = readDescriptor(span.bytes, slotOffset(span.offset, slot));
            if (descriptorBlocks(desc, iova, length)) {
              return true;
            }
            slot = (slot + 1) % liveCount;
            guard += 1;
          }
          return false;
        }

        return {
          read,
          write,
          service,
          reset,
          uses,
          errorBits(): number {
            return errorBits >>> 0;
          },
          irqPending(): boolean {
            return iePending;
          },
        };
      }
    }
  }
}
