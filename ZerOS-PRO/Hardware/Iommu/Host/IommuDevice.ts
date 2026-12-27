/**
 * @module ZerOS.Hardware.Iommu.IommuDevice
 * @description ZIOMMU2 平台块
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 上电后提供合同点名的控制寄存器、16 个空域和三级 64 位页表。
 * 故障只冻住该域并记住第一笔地址和原因，不改页表，也不自动再映射。
 * 失效只丢掉 IOTLB。页表和 IOVA 要等 INVALIDATE_COMPLETE，并且这次失效盖住了该域，才释放。
 * 不导入 Dma，不接主板，也不发客机中断。故障线只在本块的状态里置位。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. createIommuDevice
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/IommuConfig";
import { ZerOS as AccessRoot } from "../Enum/BusAccess";
import { ZerOS as CompleteRoot } from "../Enum/CompleteBit";
import { ZerOS as CtrlRoot } from "../Enum/CtrlBit";
import { ZerOS as FaultIrqRoot } from "../Enum/FaultIrqBit";
import { ZerOS as ReasonRoot } from "../Enum/FaultReason";
import { ZerOS as FaultStatusRoot } from "../Enum/FaultStatusBit";
import { ZerOS as HostReasonRoot } from "../Enum/HostReason";
import { ZerOS as InvalidateRoot } from "../Enum/InvalidateBit";
import { ZerOS as MmioFaultRoot } from "../Enum/MmioFault";
import { ZerOS as PermRoot } from "../Enum/MapPerm";
import { ZerOS as PteRoot } from "../Enum/PteBit";
import { ZerOS as RegisterRoot } from "../Enum/IommuRegister";
import { ZerOS as StatusRoot } from "../Enum/StatusBit";
import { ZerOS as AllocRoot } from "./IovaAlloc";
import { ZerOS as TableRoot } from "./PageTable";
import type { ZerOS as CommandType } from "../Structure/CommandResult";
import type { ZerOS as SnapshotType } from "../Structure/DomainSnapshot";
import type { ZerOS as FaultType } from "../Structure/FaultRecord";
import type { ZerOS as DeviceType } from "../Structure/IommuDevice";
import type { ZerOS as MmioType } from "../Structure/MmioResult";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      const PageBytes = ConfigRoot.Hardware.Iommu.PageBytes;
      const GuardBytes = ConfigRoot.Hardware.Iommu.GuardBytes;
      const DomainCount = ConfigRoot.Hardware.Iommu.DomainCount;
      const FaultIrqLine = ConfigRoot.Hardware.Iommu.FaultIrq;
      const BaseBytes = ConfigRoot.Hardware.Iommu.BaseBytes;
      const BlockBytes = ConfigRoot.Hardware.Iommu.BlockBytes;
      const WordBytes = ConfigRoot.Hardware.Iommu.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Iommu.MmioBits;
      const U32Max = ConfigRoot.Hardware.Iommu.U32Max;
      const QuiesceMs = ConfigRoot.Hardware.Iommu.QuiesceMs;
      const PaLimit = ConfigRoot.Hardware.Iommu.PaLimit;
      const IovaLimit = ConfigRoot.Hardware.Iommu.IovaLimit;
      const ApertureBase = ConfigRoot.Hardware.Iommu.ApertureBase;
      const ApertureBytes = ConfigRoot.Hardware.Iommu.ApertureBytes;
      const BusAccess = AccessRoot.Hardware.Iommu.BusAccess;
      const CompleteBit = CompleteRoot.Hardware.Iommu.CompleteBit;
      const CtrlBit = CtrlRoot.Hardware.Iommu.CtrlBit;
      const FaultIrqBit = FaultIrqRoot.Hardware.Iommu.FaultIrqBit;
      const FaultReason = ReasonRoot.Hardware.Iommu.FaultReason;
      const FaultStatusBit = FaultStatusRoot.Hardware.Iommu.FaultStatusBit;
      const BindReason = HostReasonRoot.Hardware.Iommu.BindReason;
      const MapReason = HostReasonRoot.Hardware.Iommu.MapReason;
      const StepReason = HostReasonRoot.Hardware.Iommu.StepReason;
      const InvalidateBit = InvalidateRoot.Hardware.Iommu.InvalidateBit;
      const MmioFault = MmioFaultRoot.Hardware.Iommu.MmioFault;
      const MapPerm = PermRoot.Hardware.Iommu.MapPerm;
      const PteBit = PteRoot.Hardware.Iommu.PteBit;
      const IommuRegister = RegisterRoot.Hardware.Iommu.IommuRegister;
      const StatusBit = StatusRoot.Hardware.Iommu.StatusBit;
      const ReservePage = AllocRoot.Hardware.Iommu.ReservePage;
      const createIovaAlloc = AllocRoot.Hardware.Iommu.createIovaAlloc;
      const createPageTables = TableRoot.Hardware.Iommu.createPageTables;
      const encodeLeaf = TableRoot.Hardware.Iommu.encodeLeaf;
      const devicePrefix = "[ZerOS.Hardware.Iommu.IommuDevice]";

      type MmioResult = MmioType.Hardware.Iommu.MmioResult;
      type BindResult = CommandType.Hardware.Iommu.BindResult;
      type MapResult = CommandType.Hardware.Iommu.MapResult;
      type AllocResult = CommandType.Hardware.Iommu.AllocResult;
      type TranslateResult = CommandType.Hardware.Iommu.TranslateResult;
      type StepResult = CommandType.Hardware.Iommu.StepResult;
      type FaultRecord = FaultType.Hardware.Iommu.FaultRecord;
      type DomainSnapshot = SnapshotType.Hardware.Iommu.DomainSnapshot;
      type IommuDevice = DeviceType.Hardware.Iommu.IommuDevice;
      type MapPermCode = PermRoot.Hardware.Iommu.MapPermCode;
      type BusAccessCode = AccessRoot.Hardware.Iommu.BusAccessCode;
      type FaultReasonCode = ReasonRoot.Hardware.Iommu.FaultReasonCode;
      type MapReasonCode = HostReasonRoot.Hardware.Iommu.MapReasonCode;
      type StepReasonCode = HostReasonRoot.Hardware.Iommu.StepReasonCode;
      type PageTables = TableRoot.Hardware.Iommu.PageTables;
      type IovaAlloc = AllocRoot.Hardware.Iommu.IovaAlloc;
      type WalkResult = TableRoot.Hardware.Iommu.WalkResult;

      const InvalidateKnown = InvalidateBit.Address | InvalidateBit.Domain | InvalidateBit.All;
      /** Bounded per-domain IOTLB; eviction drops only a cache entry. */
      const IotlbMaxEntries = 4096;

      /** 一次翻译留下的 IOTLB 项。失效会删它，但不会因此放掉页表。 */
      interface Cached {
        readonly paBase: number;
        readonly read: boolean;
        readonly write: boolean;
      }

      /**
       * 一个域的私有状态。
       * 不是协议对象。页表和 IOVA 分配器分开拿着，释放时两份一起交还。
       */
      interface Slot {
        bound: boolean;
        device: number;
        frozen: boolean;
        isolated: boolean;
        deviceReset: boolean;
        repeatFaults: number;
        /** 最近一次盖住整域的失效已经完成。新映射会把它清掉。 */
        covered: boolean;
        readonly tables: PageTables;
        readonly iova: IovaAlloc;
        readonly iotlb: Map<number, Cached>;
      }

      interface OpenSlot {
        readonly ok: true;
        readonly slot: Slot;
      }

      interface ClosedMap {
        readonly ok: false;
        readonly reason: MapReasonCode;
      }

      function u32(value: number): number {
        return value >>> 0;
      }

      function pageBase(value: number): number {
        /* `~` 的结果要先变回无符号，否则高半区 IOVA 会被当成负数。 */
        return value - (value % PageBytes);
      }

      function wantsWrite(access: BusAccessCode): boolean {
        switch (access) {
          case BusAccess.Read:
            return false;
          case BusAccess.Write:
            return true;
        }
      }

      function permBits(perm: MapPermCode): { readonly read: boolean; readonly write: boolean } {
        switch (perm) {
          case MapPerm.ToDevice:
            return { read: true, write: false };
          case MapPerm.FromDevice:
            return { read: false, write: true };
          case MapPerm.Both:
            return { read: true, write: true };
        }
      }

      /* ------------------------------------------------------------------ */
      /* 2. 设备                                                             */
      /* ------------------------------------------------------------------ */

      /** 可标定的参考模型能力。domainCount 缺省取 MachineSpec 的 16 域。 */
      export interface IommuDeviceOptions {
        readonly domainCount?: number;
      }

      /**
       * 上电复位的一块 IOMMU。
       * 域是空的，翻译关闭，所以不会出现恒等映射。
       * 域数缺省取 Config，也可按设备配置覆盖；线号和基址仍取 Config。
       */
      export function createIommuDevice(options: IommuDeviceOptions = {}): IommuDevice {
        const domainCount = options.domainCount ?? DomainCount;
        /* STATUS 的已绑定域计数只有 bit8..15 八位，寄存器能力上限为 255。 */
        if (!Number.isInteger(domainCount) || domainCount < 1 || domainCount > 255) {
          throw new RangeError(`${devicePrefix} domainCount must be an integer in 1..255`);
        }
        const slots: Slot[] = [];
        for (let index = 0; index < domainCount; index += 1) {
          slots.push({
            bound: false,
            device: 0,
            frozen: false,
            isolated: false,
            deviceReset: false,
            repeatFaults: 0,
            covered: false,
            tables: createPageTables(),
            iova: createIovaAlloc(),
            iotlb: new Map(),
          });
        }

        let ctrlEnable = false;
        let ctrlFaultIrq = false;
        let faultValid = false;
        let faultBits = 0;
        let faultAddr = 0;
        let faultDomain = 0;
        let faultDevice = 0;
        let storedReason: FaultReasonCode = FaultReason.OutOfRange;
        let irqPending = false;
        let invAddr = 0;
        let invDomain = 0;
        let invCommand = 0;
        let complete = true;
        let inflight = false;
        let timedOut = false;
        let stall = false;
        let startedAt = 0;
        let commandError = false;
        let audit = 0;
        let clock = 0;

        function current(): number {
          return clock;
        }

        function slotAt(domain: number): Slot | null {
          if (!Number.isInteger(domain) || domain < 0 || domain >= domainCount) {
            return null;
          }
          const slot = slots[domain];
          if (slot === undefined) {
            return null;
          }
          return slot;
        }

        function requireSlot(domain: number): Slot {
          const slot = slotAt(domain);
          if (slot === null) {
            throw new Error(`${devicePrefix} domain is outside the block`);
          }
          return slot;
        }

        function anyFrozen(): boolean {
          for (const slot of slots) {
            if (slot.frozen) {
              return true;
            }
          }
          return false;
        }

        function boundCount(): number {
          let count = 0;
          for (const slot of slots) {
            if (slot.bound) {
              count += 1;
            }
          }
          return count;
        }

        function clearFaultIfQuiet(): void {
          /* 还有域冻着就不能清第一笔记录，否则线号和地址会对不上。 */
          if (anyFrozen()) {
            return;
          }
          faultValid = false;
          faultBits = 0;
          faultAddr = 0;
          faultDomain = 0;
          faultDevice = 0;
          irqPending = false;
        }

        function reasonBit(reason: FaultReasonCode): number {
          switch (reason) {
            case FaultReason.OutOfRange:
              return FaultStatusBit.OutOfRange;
            case FaultReason.Permission:
              return FaultStatusBit.Permission;
            case FaultReason.Reserved:
              return FaultStatusBit.Reserved;
            case FaultReason.IovaHi:
              return FaultStatusBit.IovaHi;
          }
        }

        function noteFault(slot: Slot, domain: number, iova: number, reason: FaultReasonCode): void {
          audit += 1;
          /* 丢掉这个域的 IOTLB，避免冻结之后还命中旧的成功项。页表不动。 */
          slot.iotlb.clear();
          irqPending = true;
          if (slot.frozen) {
            slot.repeatFaults += 1;
            slot.isolated = true;
            return;
          }
          slot.frozen = true;
          if (!faultValid) {
            faultValid = true;
            faultBits = FaultStatusBit.Valid | reasonBit(reason);
            faultAddr = u32(iova);
            faultDomain = domain;
            faultDevice = slot.device;
            storedReason = reason;
          }
        }

        function hitsMmio(pa: number): boolean {
          const pageEnd = pa + PageBytes;
          const apertureEnd = ApertureBase + ApertureBytes;
          return pa < apertureEnd && pageEnd > ApertureBase;
        }

        function checkIova(iova: number): MapReasonCode | null {
          if (!Number.isInteger(iova) || iova < 0 || iova > U32Max) {
            return MapReason.BadAddress;
          }
          if ((iova % PageBytes) !== 0) {
            return MapReason.Misaligned;
          }
          if (iova < GuardBytes) {
            return MapReason.NullGuard;
          }
          return null;
        }

        function checkPa(pa: number): MapReasonCode | null {
          if (!Number.isInteger(pa) || pa < 0 || (pa % PageBytes) !== 0) {
            return MapReason.BadAddress;
          }
          /* MMIO 先判：高地址窗口不能被 DMA 映射，也不应报成普通越界。 */
          if (hitsMmio(pa)) {
            return MapReason.Mmio;
          }
          if (pa + PageBytes > PaLimit) {
            return MapReason.BadAddress;
          }
          return null;
        }

        function gate(domain: number): OpenSlot | ClosedMap {
          const slot = slotAt(domain);
          if (slot === null) {
            return { ok: false, reason: MapReason.BadDomain };
          }
          if (!slot.bound) {
            return { ok: false, reason: MapReason.Unbound };
          }
          if (slot.frozen) {
            return { ok: false, reason: MapReason.Frozen };
          }
          if (slot.deviceReset) {
            return { ok: false, reason: MapReason.Resetting };
          }
          if (!slot.tables.held()) {
            return { ok: false, reason: MapReason.NoTables };
          }
          return { ok: true, slot };
        }

        function boundSlot(domain: number): OpenSlot | { readonly ok: false; readonly reason: StepReasonCode } {
          const slot = slotAt(domain);
          if (slot === null) {
            return { ok: false, reason: StepReason.BadDomain };
          }
          if (!slot.bound) {
            return { ok: false, reason: StepReason.Unbound };
          }
          return { ok: true, slot };
        }

        function reserve(slot: Slot, iova: number): MapReasonCode | null {
          const reserved = slot.iova.reservePage(iova);
          if (reserved === ReservePage.Ok) {
            return null;
          }
          if (reserved === ReservePage.Guard) {
            return MapReason.Guard;
          }
          if (reserved === ReservePage.Busy) {
            return MapReason.Overlap;
          }
          return MapReason.BadAddress;
        }

        function platformReset(): void {
          for (const slot of slots) {
            slot.bound = false;
            slot.device = 0;
            slot.frozen = false;
            slot.isolated = false;
            slot.deviceReset = false;
            slot.repeatFaults = 0;
            slot.covered = false;
            slot.tables.release();
            slot.iova.releaseAll();
            slot.iotlb.clear();
          }
          ctrlEnable = false;
          ctrlFaultIrq = false;
          faultValid = false;
          faultBits = 0;
          faultAddr = 0;
          faultDomain = 0;
          faultDevice = 0;
          storedReason = FaultReason.OutOfRange;
          irqPending = false;
          invAddr = 0;
          invDomain = 0;
          invCommand = 0;
          complete = true;
          inflight = false;
          timedOut = false;
          startedAt = 0;
          commandError = false;
          audit = 0;
        }

        function retire(cmd: number): void {
          const all = (cmd & InvalidateBit.All) !== 0;
          const domainBit = (cmd & InvalidateBit.Domain) !== 0;
          const addressBit = (cmd & InvalidateBit.Address) !== 0;
          if (all) {
            for (const slot of slots) {
              slot.iotlb.clear();
              if (slot.bound) {
                slot.covered = true;
              }
            }
          } else {
            const slot = slotAt(invDomain);
            /* 域号无效就退回命令。完成位置上，这样软件不会一直等。页表仍不释放。 */
            if (slot === null) {
              commandError = true;
              inflight = false;
              complete = true;
              return;
            }
            if (!slot.bound) {
              commandError = true;
              inflight = false;
              complete = true;
              return;
            }
            if (domainBit) {
              slot.iotlb.clear();
              slot.covered = true;
            }
            if (addressBit) {
              slot.iotlb.delete(pageBase(invAddr));
            }
          }
          commandError = false;
          inflight = false;
          complete = true;
        }

        function settle(): void {
          if (!inflight || timedOut || stall) {
            return;
          }
          /* 等于或超过 100 ms 只隔离，不把完成位置上，也就不能进入释放。 */
          if (current() - startedAt >= QuiesceMs) {
            timedOut = true;
            return;
          }
          retire(invCommand);
        }

        function writeCtrl(value: number): void {
          const reset = (value & CtrlBit.Reset) !== 0;
          const enable = (value & CtrlBit.Enable) !== 0;
          const irq = (value & CtrlBit.FaultIrqEnable) !== 0;
          if (reset) {
            if (inflight || timedOut) {
              /* 失效还没完成或已经超时，平台复位不能把页表清掉。 */
              return;
            }
            platformReset();
          }
          ctrlEnable = enable;
          ctrlFaultIrq = irq;
        }

        function writeFaultIrq(value: number): void {
          if ((value & FaultIrqBit.Ack) === 0) {
            return;
          }
          /* 电平源还在。确认之后如果域仍冻着，状态位保持。 */
          if (anyFrozen()) {
            irqPending = true;
            return;
          }
          irqPending = false;
        }

        function writeInvalidate(value: number): void {
          invCommand = value & InvalidateKnown;
          if (invCommand === 0 || timedOut || inflight) {
            return;
          }
          inflight = true;
          complete = false;
          startedAt = current();
          if (stall) {
            return;
          }
          settle();
        }

        function ctrlWord(): number {
          let word = 0;
          if (ctrlEnable) {
            word |= CtrlBit.Enable;
          }
          if (ctrlFaultIrq) {
            word |= CtrlBit.FaultIrqEnable;
          }
          return word;
        }

        function statusWord(): number {
          let word = boundCount() << StatusBit.CountShift;
          if (ctrlEnable && !timedOut && !inflight) {
            word |= StatusBit.Ready;
          }
          if (timedOut || commandError || anyFrozen()) {
            word |= StatusBit.Error;
          }
          return word;
        }

        function faultIrqWord(): number {
          let word = FaultIrqLine & FaultIrqBit.LineMask;
          if (irqPending) {
            word |= FaultIrqBit.Pending;
          }
          return word;
        }

        function performRead(offset: number): number {
          if (offset === IommuRegister.Ctrl) {
            return ctrlWord();
          }
          if (offset === IommuRegister.Status) {
            return statusWord();
          }
          if (offset === IommuRegister.FaultStatus) {
            return faultValid ? faultBits : 0;
          }
          if (offset === IommuRegister.FaultAddr) {
            return faultAddr;
          }
          if (offset === IommuRegister.FaultDomain) {
            return faultDomain;
          }
          if (offset === IommuRegister.FaultIrq) {
            return faultIrqWord();
          }
          if (offset === IommuRegister.Invalidate) {
            return invCommand;
          }
          if (offset === IommuRegister.InvalidateAddr) {
            return invAddr;
          }
          if (offset === IommuRegister.InvalidateDomain) {
            return invDomain;
          }
          if (offset === IommuRegister.InvalidateComplete) {
            return complete ? CompleteBit.Done : 0;
          }
          if (offset === IommuRegister.DomainCount) {
            return domainCount;
          }
          return 0;
        }

        function performWrite(offset: number, value: number): void {
          if (offset === IommuRegister.Ctrl) {
            writeCtrl(value);
            return;
          }
          if (offset === IommuRegister.FaultIrq) {
            writeFaultIrq(value);
            return;
          }
          if (offset === IommuRegister.Invalidate) {
            writeInvalidate(value);
            return;
          }
          if (offset === IommuRegister.InvalidateAddr) {
            invAddr = value;
            return;
          }
          if (offset === IommuRegister.InvalidateDomain) {
            invDomain = value;
          }
        }

        function faulted(kind: MmioFaultRoot.Hardware.Iommu.MmioFaultCode): MmioResult {
          return { ok: false, fault: kind };
        }

        function checkAccess(offset: number, bits: number): MmioResult | null {
          if (!Number.isInteger(bits) || bits !== MmioBits) {
            return faulted(MmioFault.Width);
          }
          if (!Number.isInteger(offset) || offset < 0 || offset > BlockBytes - WordBytes) {
            return faulted(MmioFault.OutOfRange);
          }
          if (offset % WordBytes !== 0) {
            return faulted(MmioFault.Misaligned);
          }
          return null;
        }

        function failTranslate(reason: FaultReasonCode): TranslateResult {
          return { ok: false, reason };
        }

        function translateSlot(
          slot: Slot,
          domain: number,
          iova: number,
          access: BusAccessCode,
          iovaHi: number,
        ): TranslateResult {
          /* 已经冻住就直接失败。不再走路表去装一次新的成功翻译。 */
          if (slot.frozen) {
            noteFault(slot, domain, iova, storedReason);
            if (faultValid && faultDomain === domain) {
              return failTranslate(storedReason);
            }
            return failTranslate(FaultReason.OutOfRange);
          }
          if (iovaHi !== 0) {
            noteFault(slot, domain, iova, FaultReason.IovaHi);
            return failTranslate(FaultReason.IovaHi);
          }
          if (!ctrlEnable || slot.deviceReset || iova < GuardBytes) {
            noteFault(slot, domain, iova, FaultReason.OutOfRange);
            return failTranslate(FaultReason.OutOfRange);
          }
          const base = pageBase(iova);
          const cached = slot.iotlb.get(base);
          const write = wantsWrite(access);
          if (cached !== undefined) {
            const allowed = write ? cached.write : cached.read;
            if (!allowed) {
              noteFault(slot, domain, iova, FaultReason.Permission);
              return failTranslate(FaultReason.Permission);
            }
            return { ok: true, pa: cached.paBase + (iova % PageBytes) };
          }
          const walked: WalkResult = slot.tables.walk(iova);
          if (walked.kind === "miss") {
            noteFault(slot, domain, iova, FaultReason.OutOfRange);
            return failTranslate(FaultReason.OutOfRange);
          }
          if (walked.kind === "reserved") {
            noteFault(slot, domain, iova, FaultReason.Reserved);
            return failTranslate(FaultReason.Reserved);
          }
          const allowed = write ? walked.write : walked.read;
          if (!allowed) {
            noteFault(slot, domain, iova, FaultReason.Permission);
            return failTranslate(FaultReason.Permission);
          }
          if (!slot.iotlb.has(base) && slot.iotlb.size >= IotlbMaxEntries) {
            const oldest = slot.iotlb.keys().next().value;
            if (oldest !== undefined) {
              slot.iotlb.delete(oldest);
            }
          }
          slot.iotlb.set(base, {
            paBase: pageBase(walked.pa),
            read: walked.read,
            write: walked.write,
          });
          return { ok: true, pa: walked.pa };
        }

        function install(slot: Slot, iova: number, pte: bigint, grantRead: boolean, grantWrite: boolean): MapResult {
          const reserved = reserve(slot, iova);
          if (reserved !== null) {
            return { ok: false, reason: reserved };
          }
          slot.tables.writeLeaf(iova, pte, grantRead, grantWrite);
          slot.iotlb.delete(pageBase(iova));
          /* 新页表项不能沿用上一次失效的完成许可。 */
          slot.covered = false;
          return { ok: true };
        }

        return {
          read(offset: number, bits: number): MmioResult {
            const bad = checkAccess(offset, bits);
            if (bad !== null) {
              return bad;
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
            performWrite(offset, value >>> 0);
            return { ok: true, value: 0 };
          },
          bind(deviceId: number): BindResult {
            if (!Number.isInteger(deviceId) || deviceId < 0 || deviceId > U32Max) {
              return { ok: false, reason: BindReason.BadDevice };
            }
            for (const slot of slots) {
              if (slot.bound && slot.device === deviceId) {
                return { ok: false, reason: BindReason.Busy };
              }
            }
            for (let domain = 0; domain < domainCount; domain += 1) {
              const slot = slots[domain];
              if (slot === undefined || slot.bound) {
                continue;
              }
              slot.bound = true;
              slot.device = deviceId;
              slot.frozen = false;
              slot.isolated = false;
              slot.deviceReset = false;
              slot.repeatFaults = 0;
              slot.covered = false;
              slot.tables.hold();
              slot.iova.releaseAll();
              slot.iotlb.clear();
              return { ok: true, domain };
            }
            return { ok: false, reason: BindReason.Full };
          },
          map(domain: number, iova: number, pa: number, perm: MapPermCode): MapResult {
            const gated = gate(domain);
            if (!gated.ok) {
              return gated;
            }
            const iovaFault = checkIova(iova);
            if (iovaFault !== null) {
              return { ok: false, reason: iovaFault };
            }
            const paFault = checkPa(pa);
            if (paFault !== null) {
              return { ok: false, reason: paFault };
            }
            const existing = gated.slot.tables.readLeaf(iova);
            if (existing === null) {
              return { ok: false, reason: MapReason.NoTables };
            }
            if ((existing & PteBit.Present) !== 0n) {
              return { ok: false, reason: MapReason.Overlap };
            }
            const bits = permBits(perm);
            return install(gated.slot, iova, encodeLeaf(pa, bits.read, bits.write), bits.read, bits.write);
          },
          plantPte(domain: number, iova: number, pte: bigint): MapResult {
            if (typeof pte !== "bigint" || pte < 0n || pte > 0xffffffffffffffffn) {
              throw new Error(`${devicePrefix} PTE is not a 64-bit word`);
            }
            const gated = gate(domain);
            if (!gated.ok) {
              return gated;
            }
            const iovaFault = checkIova(iova);
            if (iovaFault !== null) {
              return { ok: false, reason: iovaFault };
            }
            /* 原始叶项可以带上禁止位。上一级仍给 R|W，行走才会走到这一项而不是提前缺页。 */
            return install(gated.slot, iova, pte, true, true);
          },
          plantPgdBits(domain: number, iova: number, bits: bigint): MapResult {
            if (typeof bits !== "bigint" || bits < 0n || bits > 0xffffffffffffffffn) {
              throw new Error(`${devicePrefix} PGD bits are not a 64-bit word`);
            }
            const gated = gate(domain);
            if (!gated.ok) {
              return gated;
            }
            const iovaFault = checkIova(iova);
            if (iovaFault !== null) {
              return { ok: false, reason: iovaFault };
            }
            if (!gated.slot.tables.orPgd(iova, bits)) {
              return { ok: false, reason: MapReason.BadAddress };
            }
            gated.slot.iotlb.clear();
            gated.slot.covered = false;
            return { ok: true };
          },
          translate(domain: number, iova: number, access: BusAccessCode, iovaHi: number): TranslateResult {
            const slot = slotAt(domain);
            if (slot === null) {
              return { ok: false, reason: "bad-domain" };
            }
            if (!slot.bound) {
              return { ok: false, reason: "unbound" };
            }
            if (!Number.isInteger(iova) || iova < 0 || iova > U32Max) {
              throw new Error(`${devicePrefix} IOVA is not a 32-bit address`);
            }
            if (!Number.isInteger(iovaHi)) {
              throw new Error(`${devicePrefix} IOVA_HI is not an integer`);
            }
            return translateSlot(slot, domain, iova, access, iovaHi);
          },
          alloc(domain: number, bytes: number): AllocResult {
            const gated = gate(domain);
            if (!gated.ok) {
              return gated;
            }
            if (!Number.isInteger(bytes) || bytes <= 0 || (bytes % PageBytes) !== 0 || bytes > IovaLimit) {
              return { ok: false, reason: MapReason.BadSize };
            }
            const iova = gated.slot.iova.alloc(bytes);
            if (iova === null) {
              return { ok: false, reason: MapReason.NoSpace };
            }
            /* 新分出去的 IOVA 还没被这次之前的失效盖住，不能沿用旧的完成许可。 */
            gated.slot.covered = false;
            return { ok: true, iova, bytes };
          },
          releaseTables(domain: number): StepResult {
            const opened = boundSlot(domain);
            if (!opened.ok) {
              return opened;
            }
            if (!complete || inflight || timedOut) {
              return { ok: false, reason: StepReason.InvalidatePending };
            }
            if (!opened.slot.covered) {
              return { ok: false, reason: StepReason.NotCovered };
            }
            opened.slot.tables.release();
            opened.slot.iova.releaseAll();
            opened.slot.iotlb.clear();
            opened.slot.covered = false;
            return { ok: true };
          },
          unbind(domain: number): StepResult {
            const opened = boundSlot(domain);
            if (!opened.ok) {
              return opened;
            }
            if (opened.slot.tables.held()) {
              return { ok: false, reason: StepReason.TablesHeld };
            }
            opened.slot.bound = false;
            opened.slot.device = 0;
            opened.slot.frozen = false;
            opened.slot.isolated = false;
            opened.slot.deviceReset = false;
            opened.slot.repeatFaults = 0;
            opened.slot.covered = false;
            opened.slot.iotlb.clear();
            opened.slot.iova.releaseAll();
            clearFaultIfQuiet();
            return { ok: true };
          },
          resetDevice(domain: number): StepResult {
            const opened = boundSlot(domain);
            if (!opened.ok) {
              return opened;
            }
            opened.slot.deviceReset = true;
            return { ok: true };
          },
          rebuild(domain: number): StepResult {
            const opened = boundSlot(domain);
            if (!opened.ok) {
              return opened;
            }
            if (!opened.slot.deviceReset) {
              return { ok: false, reason: StepReason.NeedReset };
            }
            if (opened.slot.tables.held()) {
              return { ok: false, reason: StepReason.TablesHeld };
            }
            opened.slot.frozen = false;
            opened.slot.isolated = false;
            opened.slot.deviceReset = false;
            opened.slot.repeatFaults = 0;
            opened.slot.covered = false;
            opened.slot.tables.hold();
            opened.slot.iova.releaseAll();
            opened.slot.iotlb.clear();
            clearFaultIfQuiet();
            return { ok: true };
          },
          injectInvalidateStall(on: boolean): void {
            stall = on;
            if (!on) {
              settle();
            }
          },
          advance(milliseconds: number): void {
            if (!Number.isInteger(milliseconds) || milliseconds < 0) {
              throw new Error(`${devicePrefix} clock step is negative or not an integer`);
            }
            clock += milliseconds;
            if (!inflight || timedOut) {
              return;
            }
            if (current() - startedAt >= QuiesceMs) {
              timedOut = true;
              return;
            }
            if (!stall) {
              retire(invCommand);
            }
          },
          lineAsserted(): boolean {
            return irqPending && ctrlFaultIrq;
          },
          irqLine(): number {
            return FaultIrqLine;
          },
          baseBytes(): number {
            return BaseBytes;
          },
          faultRecord(): FaultRecord | null {
            if (!faultValid) {
              return null;
            }
            return {
              device: faultDevice,
              domain: faultDomain,
              iova: faultAddr,
              reason: storedReason,
            };
          },
          auditCount(): number {
            return audit;
          },
          domainSnapshot(domain: number): DomainSnapshot {
            const slot = requireSlot(domain);
            return {
              bound: slot.bound,
              device: slot.device,
              frozen: slot.frozen,
              isolated: slot.isolated,
              deviceReset: slot.deviceReset,
              tablesHeld: slot.tables.held(),
              repeatFaults: slot.repeatFaults,
            };
          },
          pteAt(domain: number, iova: number): bigint | null {
            if (!Number.isInteger(iova) || iova < 0 || iova > U32Max) {
              throw new Error(`${devicePrefix} IOVA is not a 32-bit address`);
            }
            return requireSlot(domain).tables.readLeaf(iova);
          },
        };
      }
    }
  }
}
