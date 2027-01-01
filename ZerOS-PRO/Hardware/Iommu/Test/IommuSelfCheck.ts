/**
 * @module ZerOS.Hardware.Iommu.IommuSelfCheck
 * @description ZIOMMU2 参考设备自检
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 直接操作这一台平台块：空域拒绝、空指针保护区、故障冻结、失效完成前不放页表。
 * 不坐上主板，不写驱动，不导入 Dma，不占用预览端口。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告与断言
 *   3. 用例
 *   4. runIommuSelfCheck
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
import { ZerOS as PermRoot } from "../Enum/MapPerm";
import { ZerOS as MmioFaultRoot } from "../Enum/MmioFault";
import { ZerOS as PteRoot } from "../Enum/PteBit";
import { ZerOS as RegisterRoot } from "../Enum/IommuRegister";
import { ZerOS as StatusRoot } from "../Enum/StatusBit";
import { ZerOS as DeviceHost } from "../Host/IommuDevice";
import type { ZerOS as CommandType } from "../Structure/CommandResult";
import type { ZerOS as DeviceType } from "../Structure/IommuDevice";
import type { ZerOS as MmioType } from "../Structure/MmioResult";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Iommu {
      const ActiveProtocol = ConfigRoot.Hardware.Iommu.ActiveProtocol;
      const DomainBinding = ConfigRoot.Hardware.Iommu.DomainBinding;
      const DefaultDeny = ConfigRoot.Hardware.Iommu.DefaultDeny;
      const IdentityMap = ConfigRoot.Hardware.Iommu.IdentityMap;
      const BaseBytes = ConfigRoot.Hardware.Iommu.BaseBytes;
      const FaultIrq = ConfigRoot.Hardware.Iommu.FaultIrq;
      const DomainCount = ConfigRoot.Hardware.Iommu.DomainCount;
      const IovaBits = ConfigRoot.Hardware.Iommu.IovaBits;
      const ApertureBase = ConfigRoot.Hardware.Iommu.ApertureBase;
      const ApertureBytes = ConfigRoot.Hardware.Iommu.ApertureBytes;
      const PageBits = ConfigRoot.Hardware.Iommu.PageBits;
      const PageBytes = ConfigRoot.Hardware.Iommu.PageBytes;
      const Levels = ConfigRoot.Hardware.Iommu.Levels;
      const PteBytes = ConfigRoot.Hardware.Iommu.PteBytes;
      const TableEntries = ConfigRoot.Hardware.Iommu.TableEntries;
      const GuardBytes = ConfigRoot.Hardware.Iommu.GuardBytes;
      const PaLimit = ConfigRoot.Hardware.Iommu.PaLimit;
      const QuiesceMs = ConfigRoot.Hardware.Iommu.QuiesceMs;
      const BlockBytes = ConfigRoot.Hardware.Iommu.BlockBytes;
      const MmioBits = ConfigRoot.Hardware.Iommu.MmioBits;
      const BusAccess = AccessRoot.Hardware.Iommu.BusAccess;
      const CompleteBit = CompleteRoot.Hardware.Iommu.CompleteBit;
      const CtrlBit = CtrlRoot.Hardware.Iommu.CtrlBit;
      const FaultIrqBit = FaultIrqRoot.Hardware.Iommu.FaultIrqBit;
      const FaultReason = ReasonRoot.Hardware.Iommu.FaultReason;
      const FaultStatusBit = FaultStatusRoot.Hardware.Iommu.FaultStatusBit;
      const MapReason = HostReasonRoot.Hardware.Iommu.MapReason;
      const StepReason = HostReasonRoot.Hardware.Iommu.StepReason;
      const BindReason = HostReasonRoot.Hardware.Iommu.BindReason;
      const InvalidateBit = InvalidateRoot.Hardware.Iommu.InvalidateBit;
      const MapPerm = PermRoot.Hardware.Iommu.MapPerm;
      const MmioFault = MmioFaultRoot.Hardware.Iommu.MmioFault;
      const PteBit = PteRoot.Hardware.Iommu.PteBit;
      const PtePfn = PteRoot.Hardware.Iommu.PtePfn;
      const IommuRegister = RegisterRoot.Hardware.Iommu.IommuRegister;
      const StatusBit = StatusRoot.Hardware.Iommu.StatusBit;
      const createIommuDevice = DeviceHost.Hardware.Iommu.createIommuDevice;
      const checkPrefix = "[ZerOS.Hardware.Iommu.IommuSelfCheck]";

      type IommuDevice = DeviceType.Hardware.Iommu.IommuDevice;
      type MmioResult = MmioType.Hardware.Iommu.MmioResult;
      type MapResult = CommandType.Hardware.Iommu.MapResult;
      type StepResult = CommandType.Hardware.Iommu.StepResult;
      type TranslateResult = CommandType.Hardware.Iommu.TranslateResult;
      type BusAccessCode = AccessRoot.Hardware.Iommu.BusAccessCode;
      type MapReasonCode = HostReasonRoot.Hardware.Iommu.MapReasonCode;
      type StepReasonCode = HostReasonRoot.Hardware.Iommu.StepReasonCode;

      const RamA = 0x20000000;
      const RamB = 0x20001000;
      const RamC = 0x20002000;
      const FirstIova = GuardBytes;
      const SecondIova = GuardBytes + PageBytes * 2;
      const ThirdIova = GuardBytes + PageBytes * 4;

      /** 自检留给记录文件的摘要。形状数字要和 MachineSpec 对上。 */
      export interface IommuCheckReport {
        readonly cases: readonly string[];
        readonly protocol: string;
        readonly domainCount: number;
        readonly faultIrq: number;
        readonly baseBytes: number;
        readonly iovaBits: number;
        readonly pageBits: number;
        readonly levels: number;
        readonly pteBytes: number;
        readonly tableEntries: number;
        readonly guardBytes: number;
        readonly domains: string;
        readonly defaultDeny: boolean;
        readonly identityMap: boolean;
        readonly apertureBase: number;
        readonly apertureBytes: number;
        readonly rogueBlocked: number;
        readonly auditCount: number;
      }

      /* ------------------------------------------------------------------ */
      /* 2. 报告与断言                                                       */
      /* ------------------------------------------------------------------ */

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function expectEqual(actual: number, expected: number, label: string): void {
        if (actual !== expected) {
          fail(`${label} got ${String(actual)} expected ${String(expected)}`);
        }
      }

      function expectTrue(value: boolean, label: string): void {
        if (!value) {
          fail(`${label} is false`);
        }
      }

      function expectBigEqual(actual: bigint, expected: bigint, label: string): void {
        if (actual !== expected) {
          fail(`${label} got ${String(actual)} expected ${String(expected)}`);
        }
      }

      function readAt(device: IommuDevice, offset: number): number {
        const result = device.read(offset, MmioBits);
        if (!result.ok) {
          fail(`read fault ${result.fault} at ${String(offset)}`);
        }
        return result.value;
      }

      function writeAt(device: IommuDevice, offset: number, value: number): void {
        const result = device.write(offset, MmioBits, value);
        if (!result.ok) {
          fail(`write fault ${result.fault} at ${String(offset)}`);
        }
      }

      function expectFault(result: MmioResult, fault: string, label: string): void {
        if (result.ok) {
          fail(`${label} did not fault`);
        }
        if (result.fault !== fault) {
          fail(`${label} fault ${result.fault} expected ${fault}`);
        }
      }

      function bind(device: IommuDevice, deviceId: number): number {
        const result = device.bind(deviceId);
        if (!result.ok) {
          fail(`bind ${String(deviceId)} ${result.reason}`);
        }
        return result.domain;
      }

      function mapAt(
        device: IommuDevice,
        domain: number,
        iova: number,
        pa: number,
        perm: PermRoot.Hardware.Iommu.MapPermCode,
      ): void {
        const result = device.map(domain, iova, pa, perm);
        if (!result.ok) {
          fail(`map ${String(iova)} ${result.reason}`);
        }
      }

      function expectMap(result: MapResult, reason: MapReasonCode, label: string): void {
        if (result.ok) {
          fail(`${label} mapped`);
        }
        if (result.reason !== reason) {
          fail(`${label} got ${result.reason} expected ${reason}`);
        }
      }

      function expectStep(result: StepResult, reason: StepReasonCode, label: string): void {
        if (result.ok) {
          fail(`${label} succeeded`);
        }
        if (result.reason !== reason) {
          fail(`${label} got ${result.reason} expected ${reason}`);
        }
      }

      function expectTranslate(
        device: IommuDevice,
        domain: number,
        iova: number,
        access: BusAccessCode,
        reason: string,
      ): void {
        const result = device.translate(domain, iova, access, 0);
        if (result.ok) {
          fail(`translate ${String(iova)} succeeded`);
        }
        if (result.reason !== reason) {
          fail(`translate ${String(iova)} got ${result.reason} expected ${reason}`);
        }
      }

      function expectPa(
        device: IommuDevice,
        domain: number,
        iova: number,
        access: BusAccessCode,
        pa: number,
      ): void {
        const result: TranslateResult = device.translate(domain, iova, access, 0);
        if (!result.ok) {
          fail(`translate ${String(iova)} ${result.reason}`);
        }
        expectEqual(result.pa, pa, `pa ${String(iova)}`);
      }

      function enable(device: IommuDevice, irq: boolean): void {
        let word = CtrlBit.Enable;
        if (irq) {
          word |= CtrlBit.FaultIrqEnable;
        }
        writeAt(device, IommuRegister.Ctrl, word);
      }

      function leaf(device: IommuDevice, domain: number, iova: number): bigint {
        const pte = device.pteAt(domain, iova);
        if (pte === null) {
          fail(`pte missing at ${String(iova)}`);
        }
        return pte;
      }

      function invalidateDomain(device: IommuDevice, domain: number): void {
        writeAt(device, IommuRegister.InvalidateDomain, domain);
        writeAt(device, IommuRegister.Invalidate, InvalidateBit.Domain);
      }

      /* ------------------------------------------------------------------ */
      /* 3. 用例                                                             */
      /* ------------------------------------------------------------------ */

      function checkPowerOn(device: IommuDevice): void {
        expectEqual(readAt(device, IommuRegister.DomainCount), DomainCount, "DOMAIN_COUNT");
        expectEqual(readAt(device, IommuRegister.Ctrl), 0, "CTRL");
        expectEqual(readAt(device, IommuRegister.Status), 0, "STATUS");
        expectEqual(readAt(device, IommuRegister.FaultStatus), 0, "FAULT_STATUS");
        expectEqual(readAt(device, IommuRegister.FaultAddr), 0, "FAULT_ADDR");
        expectEqual(readAt(device, IommuRegister.FaultDomain), 0, "FAULT_DOMAIN");
        expectEqual(readAt(device, IommuRegister.FaultIrq) & FaultIrqBit.LineMask, FaultIrq, "FAULT_IRQ line");
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), CompleteBit.Done, "COMPLETE idle");
        expectEqual(device.irqLine(), FaultIrq, "irqLine");
        expectEqual(device.baseBytes(), BaseBytes, "baseBytes");
        expectEqual(device.auditCount(), 0, "audit");
        expectTrue(device.faultRecord() === null, "no fault yet");
        writeAt(device, IommuRegister.DomainCount, 1);
        expectEqual(readAt(device, IommuRegister.DomainCount), DomainCount, "DOMAIN_COUNT sticky");
        writeAt(device, IommuRegister.Ctrl, CtrlBit.Enable | CtrlBit.FaultIrqEnable);
        expectEqual(readAt(device, IommuRegister.Ctrl), CtrlBit.Enable | CtrlBit.FaultIrqEnable, "CTRL readback");
        expectEqual(readAt(device, IommuRegister.Status) & StatusBit.Ready, StatusBit.Ready, "READY");
      }

      function checkBus(device: IommuDevice): void {
        const before = readAt(device, IommuRegister.DomainCount);
        expectFault(device.read(IommuRegister.Ctrl, 8), MmioFault.Width, "8-bit read");
        expectFault(device.read(IommuRegister.Ctrl, 16), MmioFault.Width, "16-bit read");
        expectFault(device.write(IommuRegister.Ctrl, 64, 0), MmioFault.Width, "64-bit write");
        expectFault(device.read(1, MmioBits), MmioFault.Misaligned, "misaligned read");
        expectFault(device.read(-1, MmioBits), MmioFault.OutOfRange, "negative read");
        expectFault(device.read(BlockBytes, MmioBits), MmioFault.OutOfRange, "past the page");
        const hole = IommuRegister.DomainCount + 4;
        writeAt(device, hole, 0xffffffff);
        expectEqual(readAt(device, hole), 0, "hole");
        expectEqual(readAt(device, IommuRegister.DomainCount), before, "count after faults");
      }

      function checkDomains(device: IommuDevice): void {
        const ids: number[] = [];
        for (let index = 0; index < DomainCount; index += 1) {
          const domain = bind(device, 1000 + index);
          expectEqual(domain, index, "domain id");
          ids.push(domain);
          const snap = device.domainSnapshot(domain);
          expectTrue(snap.bound, "bound");
          expectTrue(snap.tablesHeld, "empty tables held");
          expectEqual(snap.device, 1000 + index, "device id");
          expectTrue(device.pteAt(domain, FirstIova) === 0n, "empty leaf");
        }
        const extra = device.bind(1000);
        if (extra.ok) {
          fail("duplicate device got a second domain");
        }
        if (extra.reason !== BindReason.Busy) {
          fail(`duplicate bind ${extra.reason}`);
        }
        const full = device.bind(9);
        if (full.ok) {
          fail("domain 17 was accepted");
        }
        if (full.reason !== BindReason.Full) {
          fail(`full bind ${full.reason}`);
        }
        const status = readAt(device, IommuRegister.Status);
        expectEqual((status & StatusBit.CountMask) >> StatusBit.CountShift, DomainCount, "bound count");
        expectEqual(ids.length, DomainCount, "bound ids");
      }

      function checkGuard(device: IommuDevice): void {
        const domain = bind(device, 21);
        expectMap(device.map(domain, 0, RamA, MapPerm.Both), MapReason.NullGuard, "iova 0");
        expectMap(device.map(domain, 0xf000, RamA, MapPerm.Both), MapReason.NullGuard, "iova 0xF000");
        expectMap(device.map(domain, 0xffff, RamA, MapPerm.Both), MapReason.Misaligned, "iova 0xFFFF");
        expectTrue(!device.domainSnapshot(domain).frozen, "reject does not freeze");
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        enable(device, false);
        expectPa(device, domain, FirstIova + 0x10, BusAccess.Read, RamA + 0x10);
        expectTranslate(device, domain, 0, BusAccess.Read, FaultReason.OutOfRange);
        expectTranslate(device, domain, 0xffff, BusAccess.Write, FaultReason.OutOfRange);
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) !== 0n, "mapped page remains");
        expectEqual(device.faultRecord()?.iova ?? -1, 0, "first guard fault sticks");
      }

      function checkIdentity(device: IommuDevice): void {
        const domain = bind(device, 22);
        enable(device, false);
        expectTranslate(device, domain, RamA, BusAccess.Read, FaultReason.OutOfRange);
        expectTrue(device.pteAt(domain, RamA) === 0n, "no identity pte");
        const record = device.faultRecord();
        if (record === null) {
          fail("identity miss left no record");
        }
        expectEqual(record.device, 22, "identity device");
        expectEqual(record.reason === FaultReason.OutOfRange ? 1 : 0, 1, "identity reason");
      }

      function checkMmio(device: IommuDevice): void {
        const domain = bind(device, 23);
        expectMap(device.map(domain, FirstIova, BaseBytes, MapPerm.Both), MapReason.Mmio, "iommu window");
        expectMap(device.map(domain, FirstIova, ApertureBase, MapPerm.FromDevice), MapReason.Mmio, "aperture base");
        expectTrue(!device.domainSnapshot(domain).frozen, "mmio reject does not freeze");
        mapAt(device, domain, FirstIova, RamA, MapPerm.ToDevice);
        expectTrue(device.pteAt(domain, FirstIova) !== null, "ram page stored");
      }

      function checkPermissions(device: IommuDevice): void {
        const domain = bind(device, 24);
        mapAt(device, domain, FirstIova, RamA, MapPerm.ToDevice);
        mapAt(device, domain, SecondIova, RamB, MapPerm.FromDevice);
        mapAt(device, domain, ThirdIova, RamC, MapPerm.Both);
        enable(device, false);
        expectPa(device, domain, FirstIova, BusAccess.Read, RamA);
        expectPa(device, domain, SecondIova, BusAccess.Write, RamB);
        expectPa(device, domain, ThirdIova, BusAccess.Read, RamC);
        expectPa(device, domain, ThirdIova, BusAccess.Write, RamC);
        const both = leaf(device, domain, ThirdIova);
        expectTrue((both & (PteBit.Execute | PteBit.User)) === 0n, "no X or U");
        const installed = PteBit.Present | PteBit.Accessed | PteBit.Dirty;
        expectTrue((both & installed) === installed, "A and D installed");
        const from = leaf(device, domain, SecondIova);
        expectTrue((from & PteBit.Read) === 0n, "from-device stays write-only");
        expectTranslate(device, domain, SecondIova, BusAccess.Read, FaultReason.Permission);
        const after = leaf(device, domain, SecondIova);
        expectBigEqual(after, from, "permission fault does not remap");
        expectTrue(device.domainSnapshot(domain).frozen, "permission freezes");
        expectEqual(device.faultRecord()?.iova ?? -1, SecondIova, "permission address");
      }

      function checkThreeLevel(device: IommuDevice): void {
        const low = 0x003ff000;
        /* 0x00400000 是上一页的保护页。下一张 PGD 从再后一页开始，仍然跨过 22 位边界。 */
        const high = 0x00401000;
        const domain = bind(device, 25);
        mapAt(device, domain, low, RamA, MapPerm.Both);
        mapAt(device, domain, high, RamB, MapPerm.Both);
        enable(device, false);
        expectPa(device, domain, 0x003fffff, BusAccess.Read, RamA + 0xfff);
        expectPa(device, domain, high, BusAccess.Write, RamB);
        expectTrue(leaf(device, domain, low) !== leaf(device, domain, high), "two leaves");
      }

      /** 5 GiB 页和 RAM 最后一页都能装进 64 位 PTE；8 GiB 之外仍拒绝。 */
      function checkHighPhysical(device: IommuDevice): void {
        const domain = bind(device, 55);
        const highIova = GuardBytes + PageBytes * 12;
        const highPa = 0x1_4000_0000;
        mapAt(device, domain, highIova, highPa, MapPerm.Both);
        enable(device, false);
        expectPa(device, domain, highIova + 0x123, BusAccess.Write, highPa + 0x123);
        const highPte = leaf(device, domain, highIova);
        expectBigEqual((highPte >> PtePfn.Shift) & PtePfn.Mask, BigInt(Math.floor(highPa / PageBytes)), "high pfn");
        const topIova = highIova + PageBytes * 4;
        const topPa = PaLimit - PageBytes;
        mapAt(device, domain, topIova, topPa, MapPerm.Both);
        expectPa(device, domain, topIova + 0x20, BusAccess.Read, topPa + 0x20);
        expectMap(device.map(domain, topIova + PageBytes, PaLimit, MapPerm.Both), MapReason.BadAddress, "past PaLimit");
      }

      function checkDisabled(device: IommuDevice): void {
        const domain = bind(device, 26);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        expectTranslate(device, domain, FirstIova, BusAccess.Read, FaultReason.OutOfRange);
        const before = leaf(device, domain, FirstIova);
        enable(device, true);
        expectTranslate(device, domain, FirstIova, BusAccess.Read, FaultReason.OutOfRange);
        expectBigEqual(leaf(device, domain, FirstIova), before, "frozen page is not rewritten");
        expectBigEqual((before >> PtePfn.Shift) & PtePfn.Mask, BigInt(Math.floor(RamA / PageBytes)), "pfn unchanged");
      }

      function checkReservedLeaf(device: IommuDevice): void {
        const domain = bind(device, 27);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        enable(device, false);
        const planted = leaf(device, domain, FirstIova) | PteBit.Execute;
        const wrote = device.plantPte(domain, FirstIova, planted);
        if (!wrote.ok) {
          fail(`plant leaf ${wrote.reason}`);
        }
        expectTranslate(device, domain, FirstIova, BusAccess.Read, FaultReason.Reserved);
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Execute) === PteBit.Execute, "X bit stays");
        expectTranslate(device, domain, FirstIova, BusAccess.Read, FaultReason.Reserved);
        const snap = device.domainSnapshot(domain);
        expectTrue(snap.isolated, "repeat fault isolates");
        expectEqual(snap.repeatFaults, 1, "one repeat");
      }

      function checkReservedPgd(device: IommuDevice): void {
        const domain = bind(device, 28);
        mapAt(device, domain, FirstIova, RamA, MapPerm.ToDevice);
        enable(device, false);
        expectPa(device, domain, FirstIova, BusAccess.Read, RamA);
        const planted = device.plantPgdBits(domain, FirstIova, PteBit.Global);
        if (!planted.ok) {
          fail(`plant pgd ${planted.reason}`);
        }
        expectTranslate(device, domain, FirstIova, BusAccess.Read, FaultReason.Reserved);
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) !== 0n, "leaf remains after pgd fault");
      }

      function checkIovaHi(device: IommuDevice): void {
        const domain = bind(device, 29);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        enable(device, false);
        const result = device.translate(domain, FirstIova, BusAccess.Read, 1);
        if (result.ok) {
          fail("IOVA_HI translated");
        }
        if (result.reason !== FaultReason.IovaHi) {
          fail(`IOVA_HI reason ${result.reason}`);
        }
        const record = device.faultRecord();
        if (record === null) {
          fail("IOVA_HI left no record");
        }
        expectEqual(record.iova, FirstIova, "IOVA_HI low half");
        expectEqual(readAt(device, IommuRegister.FaultStatus) & FaultStatusBit.IovaHi, FaultStatusBit.IovaHi, "FAULT_STATUS hi");
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) === PteBit.Present, "hi fault keeps pte");
      }

      function checkIrq(device: IommuDevice): void {
        const domain = bind(device, 30);
        mapAt(device, domain, FirstIova, RamA, MapPerm.ToDevice);
        writeAt(device, IommuRegister.Ctrl, CtrlBit.FaultIrqEnable);
        expectEqual(readAt(device, IommuRegister.Ctrl), CtrlBit.FaultIrqEnable, "arm only the fault line");
        enable(device, true);
        expectTrue(!device.lineAsserted(), "line low before fault");
        expectTranslate(device, domain, SecondIova, BusAccess.Read, FaultReason.OutOfRange);
        expectTrue(device.lineAsserted(), "line high");
        const pending = readAt(device, IommuRegister.FaultIrq);
        expectEqual(pending & FaultIrqBit.LineMask, FaultIrq, "line number");
        expectEqual(pending & FaultIrqBit.Pending, FaultIrqBit.Pending, "pending");
        writeAt(device, IommuRegister.FaultIrq, FaultIrqBit.Ack);
        expectTrue(device.lineAsserted(), "level line stays");
        expectEqual(readAt(device, IommuRegister.FaultIrq) & FaultIrqBit.Pending, FaultIrqBit.Pending, "ack does not clear a frozen source");
        writeAt(device, IommuRegister.Ctrl, CtrlBit.Enable);
        expectTrue(!device.lineAsserted(), "mask lowers the line");
        expectEqual(readAt(device, IommuRegister.FaultIrq) & FaultIrqBit.Pending, FaultIrqBit.Pending, "status remains readable");
        expectEqual(device.faultRecord()?.device ?? -1, 30, "fault device");
        expectEqual(device.faultRecord()?.domain ?? -1, domain, "fault domain");
      }

      function checkInvalidate(device: IommuDevice): void {
        const domain = bind(device, 31);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        enable(device, false);
        expectPa(device, domain, FirstIova, BusAccess.Read, RamA);
        writeAt(device, IommuRegister.InvalidateAddr, FirstIova + 0x20);
        writeAt(device, IommuRegister.InvalidateDomain, domain);
        writeAt(device, IommuRegister.Invalidate, InvalidateBit.Address);
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), CompleteBit.Done, "address complete");
        expectPa(device, domain, FirstIova, BusAccess.Read, RamA);
        expectStep(device.releaseTables(domain), StepReason.NotCovered, "address invalidate");
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) !== 0n, "pte after address invalidate");
        invalidateDomain(device, domain);
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), CompleteBit.Done, "domain complete");
        const released = device.releaseTables(domain);
        if (!released.ok) {
          fail(`release ${released.reason}`);
        }
        expectTrue(device.pteAt(domain, FirstIova) === null, "tables released");
        expectTranslate(device, domain, FirstIova, BusAccess.Read, FaultReason.OutOfRange);
      }

      function checkInvalidateAll(device: IommuDevice): void {
        const first = bind(device, 55);
        const second = bind(device, 56);
        mapAt(device, first, FirstIova, RamA, MapPerm.Both);
        mapAt(device, second, FirstIova, RamB, MapPerm.Both);
        enable(device, false);
        expectPa(device, first, FirstIova, BusAccess.Read, RamA);
        expectPa(device, second, FirstIova, BusAccess.Read, RamB);
        writeAt(device, IommuRegister.Invalidate, InvalidateBit.All);
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), CompleteBit.Done, "all complete");
        expectEqual(readAt(device, IommuRegister.Status) & StatusBit.Error, 0, "all status");
        for (const domain of [first, second]) {
          expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) !== 0n, "invalidate all keeps tables");
          expectTrue(device.releaseTables(domain).ok, "invalidate all covers both domains");
        }
      }

      function checkStaleCover(device: IommuDevice): void {
        const domain = bind(device, 32);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        enable(device, false);
        invalidateDomain(device, domain);
        mapAt(device, domain, SecondIova, RamB, MapPerm.Both);
        expectStep(device.releaseTables(domain), StepReason.NotCovered, "stale complete");
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) !== 0n, "old pte remains");
        expectTrue((leaf(device, domain, SecondIova) & PteBit.Present) !== 0n, "new pte remains");
      }

      function checkStall(device: IommuDevice): bigint {
        const domain = bind(device, 33);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        enable(device, true);
        device.injectInvalidateStall(true);
        invalidateDomain(device, domain);
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), 0, "stalled complete");
        expectStep(device.releaseTables(domain), StepReason.InvalidatePending, "stall release");
        device.advance(QuiesceMs - 1);
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), 0, "99 ms still pending");
        expectStep(device.releaseTables(domain), StepReason.InvalidatePending, "99 ms release");
        device.advance(1);
        expectEqual(readAt(device, IommuRegister.Status) & StatusBit.Error, StatusBit.Error, "timeout error");
        expectEqual(readAt(device, IommuRegister.Status) & StatusBit.Ready, 0, "timeout not ready");
        expectStep(device.releaseTables(domain), StepReason.InvalidatePending, "timeout release");
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) !== 0n, "timeout keeps pte");
        writeAt(device, IommuRegister.Ctrl, CtrlBit.Reset);
        expectEqual(readAt(device, IommuRegister.Ctrl) & CtrlBit.Enable, CtrlBit.Enable, "reset ignored while timed out");
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) !== 0n, "reset does not free a timed-out domain");
        device.injectInvalidateStall(false);
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), 0, "unstall does not finish a quarantine");
        expectStep(device.releaseTables(domain), StepReason.InvalidatePending, "quarantine release");
        return leaf(device, domain, FirstIova);
      }

      function checkStallRecovers(device: IommuDevice): void {
        const domain = bind(device, 34);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        device.injectInvalidateStall(true);
        invalidateDomain(device, domain);
        device.advance(50);
        device.injectInvalidateStall(false);
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), CompleteBit.Done, "stall lifted in time");
        const released = device.releaseTables(domain);
        if (!released.ok) {
          fail(`timely release ${released.reason}`);
        }
        expectTrue(device.pteAt(domain, FirstIova) === null, "released after a timely invalidate");
      }

      function checkRecovery(device: IommuDevice): void {
        const domain = bind(device, 35);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        enable(device, false);
        expectTranslate(device, domain, SecondIova, BusAccess.Write, FaultReason.OutOfRange);
        const pte = leaf(device, domain, FirstIova);
        expectStep(device.releaseTables(domain), StepReason.NotCovered, "release before invalidate");
        expectStep(device.rebuild(domain), StepReason.NeedReset, "rebuild before reset");
        const marked = device.resetDevice(domain);
        if (!marked.ok) {
          fail(`resetDevice ${marked.reason}`);
        }
        expectBigEqual(leaf(device, domain, FirstIova), pte, "device reset keeps tables");
        expectTranslate(device, domain, FirstIova, BusAccess.Read, FaultReason.OutOfRange);
        invalidateDomain(device, domain);
        const released = device.releaseTables(domain);
        if (!released.ok) {
          fail(`recovery release ${released.reason}`);
        }
        expectTrue(device.pteAt(domain, FirstIova) === null, "released after complete");
        const rebuilt = device.rebuild(domain);
        if (!rebuilt.ok) {
          fail(`rebuild ${rebuilt.reason}`);
        }
        expectTrue(device.faultRecord() === null, "record cleared after rebuild");
        mapAt(device, domain, FirstIova, RamB, MapPerm.Both);
        expectPa(device, domain, FirstIova, BusAccess.Read, RamB);
      }

      function checkRogue(device: IommuDevice): { readonly blocked: number; readonly audit: number } {
        const kept = bind(device, 40);
        const rogue = bind(device, 41);
        mapAt(device, kept, FirstIova, RamA, MapPerm.Both);
        enable(device, true);
        expectPa(device, kept, FirstIova, BusAccess.Read, RamA);
        const first = 0x80000000;
        const passes = 1000;
        for (let index = 0; index < passes; index += 1) {
          const iova = first + index * PageBytes;
          const result = device.translate(rogue, iova, BusAccess.Read, 0);
          if (result.ok) {
            fail(`rogue ${String(iova)} was translated`);
          }
        }
        expectEqual(device.faultRecord()?.iova ?? -1, first, "rogue address sticks");
        expectEqual(device.faultRecord()?.domain ?? -1, rogue, "rogue domain");
        expectEqual(device.faultRecord()?.device ?? -1, 41, "rogue device");
        const snap = device.domainSnapshot(rogue);
        expectTrue(snap.frozen, "rogue frozen");
        expectTrue(snap.isolated, "rogue isolated");
        expectEqual(snap.repeatFaults, passes - 1, "rogue repeats");
        expectPa(device, kept, FirstIova, BusAccess.Write, RamA);
        expectEqual(device.auditCount(), passes, "rogue audit");
        return { blocked: passes, audit: device.auditCount() };
      }

      function checkAlloc(device: IommuDevice): void {
        const domain = bind(device, 42);
        const first = device.alloc(domain, PageBytes);
        if (!first.ok) {
          fail(`alloc ${first.reason}`);
        }
        const second = device.alloc(domain, PageBytes);
        if (!second.ok) {
          fail(`second alloc ${second.reason}`);
        }
        expectEqual(first.iova, FirstIova, "first iova");
        expectEqual(second.iova, FirstIova + PageBytes * 2, "guard between allocs");
        mapAt(device, domain, first.iova, RamA, MapPerm.Both);
        expectMap(device.map(domain, first.iova + PageBytes, RamB, MapPerm.Both), MapReason.Guard, "guard page");
        const zero = device.alloc(domain, 0);
        if (zero.ok) {
          fail("zero alloc was accepted");
        }
        if (zero.reason !== MapReason.BadSize) {
          fail(`zero alloc ${zero.reason}`);
        }
        const short = device.alloc(domain, 100);
        if (short.ok) {
          fail("short alloc was accepted");
        }
        if (short.reason !== MapReason.BadSize) {
          fail(`short alloc ${short.reason}`);
        }
        const bad = device.bind(-1);
        if (bad.ok) {
          fail("negative device bound");
        }
        if (bad.reason !== BindReason.BadDevice) {
          fail(`bad device ${bad.reason}`);
        }
      }

      function checkReuse(device: IommuDevice): void {
        const first = bind(device, 50);
        bind(device, 51);
        mapAt(device, first, FirstIova, RamA, MapPerm.ToDevice);
        expectStep(device.unbind(first), StepReason.TablesHeld, "unbind with tables");
        invalidateDomain(device, first);
        const released = device.releaseTables(first);
        if (!released.ok) {
          fail(`reuse release ${released.reason}`);
        }
        const unbound = device.unbind(first);
        if (!unbound.ok) {
          fail(`unbind ${unbound.reason}`);
        }
        const again = bind(device, 52);
        expectEqual(again, first, "domain id waits for unbind");
        expectTrue(device.domainSnapshot(1).bound, "second domain still bound");
      }

      function checkBadCommand(device: IommuDevice): void {
        const domain = bind(device, 53);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        writeAt(device, IommuRegister.InvalidateDomain, DomainCount);
        writeAt(device, IommuRegister.Invalidate, InvalidateBit.Domain);
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), CompleteBit.Done, "bad domain completes");
        expectEqual(readAt(device, IommuRegister.Status) & StatusBit.Error, StatusBit.Error, "bad domain error");
        expectStep(device.releaseTables(domain), StepReason.NotCovered, "bad domain does not cover");
        expectTrue((leaf(device, domain, FirstIova) & PteBit.Present) !== 0n, "bad command keeps pte");
      }

      function checkIdleReset(device: IommuDevice): void {
        const domain = bind(device, 54);
        mapAt(device, domain, FirstIova, RamA, MapPerm.Both);
        enable(device, true);
        /* 没有失效在飞，COMPLETE 已经是 1。这是整块掉电，不是软件提前 free。 */
        writeAt(device, IommuRegister.Ctrl, CtrlBit.Reset);
        expectEqual(readAt(device, IommuRegister.Ctrl), 0, "reset clears enable");
        expectTrue(!device.domainSnapshot(domain).bound, "reset unbinds");
        expectTrue(device.pteAt(domain, FirstIova) === null, "idle reset drops tables");
        expectEqual(readAt(device, IommuRegister.DomainCount), DomainCount, "count survives reset");
        expectEqual(readAt(device, IommuRegister.InvalidateComplete), CompleteBit.Done, "complete after reset");
      }

      /* ------------------------------------------------------------------ */
      /* 4. 入口                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 跑完整份自检。
       * 任一用例失败就抛出英文错误，调用方把这句话写进记录。
       */
      export function runIommuSelfCheck(): IommuCheckReport {
        const cases: string[] = [];
        const mark = (name: string): void => {
          cases.push(name);
        };

        mark("power-on");
        const power = createIommuDevice();
        checkPowerOn(power);

        mark("bus");
        checkBus(power);

        mark("domains");
        checkDomains(createIommuDevice());

        mark("null-guard");
        checkGuard(createIommuDevice());

        mark("identity");
        checkIdentity(createIommuDevice());

        mark("mmio-window");
        checkMmio(createIommuDevice());

        mark("permissions");
        checkPermissions(createIommuDevice());

        mark("three-level");
        checkThreeLevel(createIommuDevice());

        mark("high-pa");
        checkHighPhysical(createIommuDevice());

        mark("disabled");
        checkDisabled(createIommuDevice());

        mark("reserved-leaf");
        checkReservedLeaf(createIommuDevice());

        mark("reserved-pgd");
        checkReservedPgd(createIommuDevice());

        mark("iova-hi");
        checkIovaHi(createIommuDevice());

        mark("irq");
        checkIrq(createIommuDevice());

         mark("invalidate");
         checkInvalidate(createIommuDevice());

         mark("invalidate-all");
         checkInvalidateAll(createIommuDevice());

         mark("stale-cover");
        checkStaleCover(createIommuDevice());

        mark("stall-timeout");
        const kept = checkStall(createIommuDevice());
        expectTrue(kept !== 0n, "quarantine pte");

        mark("stall-recover");
        checkStallRecovers(createIommuDevice());

        mark("recovery");
        checkRecovery(createIommuDevice());

        mark("rogue");
        const rogue = checkRogue(createIommuDevice());

        mark("alloc");
        checkAlloc(createIommuDevice());

        mark("reuse");
        checkReuse(createIommuDevice());

        mark("bad-command");
        checkBadCommand(createIommuDevice());

        mark("idle-reset");
        checkIdleReset(createIommuDevice());

        return {
          cases,
          protocol: ActiveProtocol,
          domainCount: DomainCount,
          faultIrq: FaultIrq,
          baseBytes: BaseBytes,
          iovaBits: IovaBits,
          pageBits: PageBits,
          levels: Levels,
          pteBytes: PteBytes,
          tableEntries: TableEntries,
          guardBytes: GuardBytes,
          domains: DomainBinding,
          defaultDeny: DefaultDeny,
          identityMap: IdentityMap,
          apertureBase: ApertureBase,
          apertureBytes: ApertureBytes,
          rogueBlocked: rogue.blocked,
          auditCount: rogue.audit,
        };
      }
    }
  }
}
