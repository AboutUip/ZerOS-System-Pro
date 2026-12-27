/**
 * @module ZerOS.Hardware.Dma.DmaIommuSelfCheck
 * @description DMA 队列查找接到 IOMMU 域的联合自检
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 先在 IOMMU 域里装映射，再让 DMA 队列用这次查找完成描述符。
 * 未映射的 IOVA 失败。方向不对按 `MapHit.Permission`。故障冻住的域不能再当成成功映射。
 * DMA 原来的测试映射不在这里。那 10 项仍由 `DmaSelfCheck` 自己跑。
 * 不写驱动，不接主板，不占用预览端口。失败句子是英文 ASCII。
 * 通过也不表示虚拟硬件已经补齐。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告与字节辅助
 *   3. 用例
 *   4. runDmaIommuSelfCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as DmaConfigRoot } from "../Config/DmaConfig";
import { ZerOS as FieldRoot } from "../Enum/DescriptorField";
import { ZerOS as DescBitRoot } from "../Enum/DescriptorBit";
import { ZerOS as DmaBitRoot } from "../Enum/DmaBit";
import { ZerOS as DmaRegRoot } from "../Enum/DmaRegister";
import { ZerOS as HitRoot } from "../Enum/MapHit";
import { ZerOS as EffectRoot } from "../Enum/RegisterEffect";
import { ZerOS as LookupHost } from "../Host/IommuLookup";
import { ZerOS as QueueHost } from "../Host/DmaQueue";
import { ZerOS as IommuConfigRoot } from "../../Iommu/Config/IommuConfig";
import { ZerOS as CtrlRoot } from "../../Iommu/Enum/CtrlBit";
import { ZerOS as ReasonHost } from "../../Iommu/Enum/HostReason";
import { ZerOS as PermRoot } from "../../Iommu/Enum/MapPerm";
import { ZerOS as PteRoot } from "../../Iommu/Enum/PteBit";
import { ZerOS as IommuRegRoot } from "../../Iommu/Enum/IommuRegister";
import { ZerOS as IommuHost } from "../../Iommu/Host/IommuDevice";
import type { ZerOS as CommandType } from "../../Iommu/Structure/CommandResult";
import type { ZerOS as IommuType } from "../../Iommu/Structure/IommuDevice";
import type { ZerOS as MapType } from "../Structure/MappedRange";
import type { ZerOS as QueueType } from "../Structure/DmaQueue";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Dma {
      const DmaProtocol = DmaConfigRoot.Hardware.Dma.ActiveProtocol;
      const DescriptorBytes = DmaConfigRoot.Hardware.Dma.DescriptorBytes;
      const RingCountMin = DmaConfigRoot.Hardware.Dma.RingCountMin;
      const RingCountMax = DmaConfigRoot.Hardware.Dma.RingCountMax;
      const RingLogMin = DmaConfigRoot.Hardware.Dma.RingLogMin;
      const RingLogMax = DmaConfigRoot.Hardware.Dma.RingLogMax;
      const LengthMin = DmaConfigRoot.Hardware.Dma.LengthMin;
      const LengthMaxBytes = DmaConfigRoot.Hardware.Dma.LengthMaxBytes;
      const NullGuardBytes = DmaConfigRoot.Hardware.Dma.NullGuardBytes;
      const DescriptorField = FieldRoot.Hardware.Dma.DescriptorField;
      const FlagBit = DescBitRoot.Hardware.Dma.FlagBit;
      const StatusBit = DescBitRoot.Hardware.Dma.StatusBit;
      const DmaEnableBit = DmaBitRoot.Hardware.Dma.DmaEnableBit;
      const DmaErrorBit = DmaBitRoot.Hardware.Dma.DmaErrorBit;
      const DmaRegister = DmaRegRoot.Hardware.Dma.DmaRegister;
      const MapHit = HitRoot.Hardware.Dma.MapHit;
      const RegisterEffect = EffectRoot.Hardware.Dma.RegisterEffect;
      const createIommuLookup = LookupHost.Hardware.Dma.createIommuLookup;
      const createDmaQueue = QueueHost.Hardware.Dma.createDmaQueue;
      const IommuProtocol = IommuConfigRoot.Hardware.Iommu.ActiveProtocol;
      const DefaultDeny = IommuConfigRoot.Hardware.Iommu.DefaultDeny;
      const IdentityMap = IommuConfigRoot.Hardware.Iommu.IdentityMap;
      const DomainCount = IommuConfigRoot.Hardware.Iommu.DomainCount;
      const GuardBytes = IommuConfigRoot.Hardware.Iommu.GuardBytes;
      const PageBytes = IommuConfigRoot.Hardware.Iommu.PageBytes;
      const PaLimit = IommuConfigRoot.Hardware.Iommu.PaLimit;
      const ApertureBase = IommuConfigRoot.Hardware.Iommu.ApertureBase;
      const MmioBits = IommuConfigRoot.Hardware.Iommu.MmioBits;
      const CtrlBit = CtrlRoot.Hardware.Iommu.CtrlBit;
      const MapReason = ReasonHost.Hardware.Iommu.MapReason;
      const MapPerm = PermRoot.Hardware.Iommu.MapPerm;
      const PteBit = PteRoot.Hardware.Iommu.PteBit;
      const IommuRegister = IommuRegRoot.Hardware.Iommu.IommuRegister;
      const createIommuDevice = IommuHost.Hardware.Iommu.createIommuDevice;
      const checkPrefix = "[ZerOS.Hardware.Dma.DmaIommuSelfCheck]";

      type IommuDevice = IommuType.Hardware.Iommu.IommuDevice;
      type MapResult = CommandType.Hardware.Iommu.MapResult;
      type MapQuery = MapType.Hardware.Dma.MapQuery;
      type MapSpan = MapType.Hardware.Dma.MapSpan;
      type DmaQueueEngine = QueueType.Hardware.Dma.DmaQueueEngine;

      /**
       * 联合自检的摘要。
       * `seated` 固定为 false：这一步没有把 DMA 或 IOMMU 装上主板。
       */
      export interface DmaIommuCheckReport {
        readonly protocol: string;
        readonly iommuProtocol: string;
        readonly cases: readonly string[];
        readonly domainCount: number;
        readonly ringMax: number;
        readonly lengthMax: number;
        readonly guardBytes: number;
        readonly defaultDeny: boolean;
        readonly identityMap: boolean;
        readonly lookup: "iommu-domain";
        readonly seated: false;
      }

      interface Posted {
        readonly iovaLo: number;
        readonly length: number;
        readonly flags: number;
        readonly cookie: bigint;
      }

      interface PageSpan {
        readonly pa: number;
        readonly bytes: Uint8Array;
      }

      /** 与 IOMMU 自检同一段 RAM，并且低于 MMIO 窗口。不是新的地址合同。 */
      const RamBase = 0x20000000;
      const RingIova = GuardBytes;
      const BufIova = GuardBytes + (PageBytes * 4);
      const HoleIova = GuardBytes + (PageBytes * 8);
      const CrossLength = PageBytes + 8;

      /* ------------------------------------------------------------------ */
      /* 2. 报告与字节辅助                                                   */
      /* ------------------------------------------------------------------ */

      let nextPa = RamBase;

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function widen(value: number): number {
        return value;
      }

      function text(value: string): string {
        return value;
      }

      function flag(value: boolean): boolean {
        return value;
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

      function expectTrue(value: boolean, label: string): void {
        if (!value) {
          fail(`${label} is false`);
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

      function enable(device: IommuDevice): void {
        writeAt(device, IommuRegister.Ctrl, CtrlBit.Enable);
        expectEqual(readAt(device, IommuRegister.Ctrl), CtrlBit.Enable, "ctrl enable");
      }

      function bind(device: IommuDevice, deviceId: number): number {
        const result = device.bind(deviceId);
        if (!result.ok) {
          fail(`bind ${String(deviceId)} ${result.reason}`);
        }
        return result.domain;
      }

      function mapPage(device: IommuDevice, domain: number, iova: number, pa: number, perm: PermRoot.Hardware.Iommu.MapPermCode): void {
        const result = device.map(domain, iova, pa, perm);
        if (!result.ok) {
          fail(`map ${String(iova)} ${result.reason}`);
        }
      }

      /**
       * 连续的几页要先按这一域的 IOVA 分配留出来。
       * 单独 `map` 一页会把下一页留成保护页，不能再装成相邻映射。这是设备上已有的分配，不是新写的内核分配器。
       */
      function allocIova(device: IommuDevice, domain: number, bytes: number): number {
        const result = device.alloc(domain, bytes);
        if (!result.ok) {
          fail(`alloc ${String(bytes)} ${result.reason}`);
        }
        if (result.iova % PageBytes !== 0 || result.bytes !== bytes) {
          fail(`alloc ${String(bytes)} returned ${String(result.iova)}`);
        }
        return result.iova;
      }

      function expectMapReason(result: MapResult, reason: string, label: string): void {
        if (result.ok) {
          fail(`${label} mapped`);
        }
        if (result.reason !== reason) {
          fail(`${label} got ${result.reason} expected ${reason}`);
        }
      }

      function expectFrozen(device: IommuDevice, domain: number, frozen: boolean, label: string): void {
        if (device.domainSnapshot(domain).frozen !== frozen) {
          fail(`${label} freeze`);
        }
      }

      function present(device: IommuDevice, domain: number, iova: number): boolean {
        const pte = device.pteAt(domain, iova);
        return pte !== null && (pte & PteBit.Present) !== 0n;
      }

      function takePa(): number {
        const pa = nextPa;
        if (!Number.isInteger(pa) || pa < RamBase || pa >= ApertureBase) {
          fail("physical page entered the mmio aperture");
        }
        nextPa += PageBytes;
        return pa;
      }

      /** 连续物理页，并且是同一块字节的相邻视图。跨页描述符要靠这个回写。 */
      function takeSpan(pages: Map<number, Uint8Array>, count: number): PageSpan {
        if (count < 1) {
          fail("page count is empty");
        }
        const bytes = new Uint8Array(PageBytes * count);
        const pa = takePa();
        pages.set(pa, bytes.subarray(0, PageBytes));
        for (let index = 1; index < count; index += 1) {
          const next = takePa();
          if (next !== pa + (index * PageBytes)) {
            fail("physical pages are not contiguous");
          }
          const begin = index * PageBytes;
          pages.set(next, bytes.subarray(begin, begin + PageBytes));
        }
        return { pa, bytes };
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
        view.setUint32(at + DescriptorField.IovaHi, 0, true);
        view.setUint32(at + DescriptorField.Length, posted.length, true);
        view.setUint16(at + DescriptorField.Flags, posted.flags, true);
        view.setUint16(at + DescriptorField.Status, StatusBit.Own, true);
        view.setBigUint64(at + DescriptorField.Cookie, posted.cookie, true);
        view.setBigUint64(at + DescriptorField.Reserved, 0n, true);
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

      function readQ(queue: DmaQueueEngine, register: number): number {
        const value = queue.read(register);
        if (value === null) {
          fail(`queue read ${String(register)} missing`);
        }
        return value;
      }

      function writeQ(queue: DmaQueueEngine, register: number, value: number): void {
        const effect = queue.write(register, value);
        if (effect !== RegisterEffect.Applied) {
          fail(`queue write ${String(register)} ${effect}`);
        }
      }

      function program(queue: DmaQueueEngine, ringIova: number, log: number): void {
        writeQ(queue, DmaRegister.RingBaseLo, ringIova);
        writeQ(queue, DmaRegister.RingBaseHi, 0);
        writeQ(queue, DmaRegister.RingSize, log);
        writeQ(queue, DmaRegister.DmaEnable, DmaEnableBit.Enable);
      }

      function expectHit(query: MapQuery, hit: string, label: string): void {
        if (query.hit !== hit) {
          fail(`${label} hit ${query.hit}`);
        }
        if (hit === MapHit.Ok) {
          if (query.span === null) {
            fail(`${label} ok without bytes`);
          }
          return;
        }
        if (query.span !== null) {
          fail(`${label} failure returned bytes`);
        }
      }

      function expectNotOk(query: MapQuery, label: string): void {
        if (query.hit === MapHit.Ok) {
          fail(`${label} counted as mapped`);
        }
      }

      function requireSpan(query: MapQuery, label: string): MapSpan {
        if (query.hit !== MapHit.Ok || query.span === null) {
          fail(`${label} hit ${query.hit}`);
        }
        return query.span;
      }

      function spanByte(span: MapSpan, index: number, label: string): number {
        const value = span.bytes[span.offset + index];
        if (value === undefined) {
          fail(`${label} byte ${String(index)} is missing`);
        }
        return value;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 用例                                                             */
      /* ------------------------------------------------------------------ */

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
        if (widen(GuardBytes) !== 65536 || widen(NullGuardBytes) !== 65536) {
          fail("null guard left 64 KiB");
        }
        if (widen(DomainCount) !== 16) {
          fail("domain count was reduced");
        }
        if (!flag(DefaultDeny) || flag(IdentityMap)) {
          fail("domain policy drifted");
        }
        if (text(DmaProtocol) !== "ZDMA2" || text(IommuProtocol) !== "ZIOMMU2") {
          fail("protocol name drifted");
        }
        if (CrossLength > LengthMaxBytes) {
          fail("cross-page length exceeds the protocol maximum");
        }
      }

      /**
       * 域里先装好环和两页缓冲，队列再按这次查找退休。
       * 缓冲的两页来自一次分配，中间不再插保护页。一笔只读、一笔跨页只写，用来看到方向匹配。
       * 形状错误不能把域冻住。
       */
      function checkMapped(device: IommuDevice): void {
        const pages = new Map<number, Uint8Array>();
        const ring = takeSpan(pages, 1);
        const buffer = takeSpan(pages, 2);
        const domain = bind(device, 0xd1);
        mapPage(device, domain, RingIova, ring.pa, MapPerm.Both);
        const bufIova = allocIova(device, domain, PageBytes * 2);
        mapPage(device, domain, bufIova, buffer.pa, MapPerm.Both);
        mapPage(device, domain, bufIova + PageBytes, buffer.pa + PageBytes, MapPerm.Both);
        const lookup = createIommuLookup(device, domain, pages);
        expectHit(lookup(0, 0, true, false), MapHit.Overflow, "zero length");
        expectHit(lookup(-1, 1, true, false), MapHit.Overflow, "negative iova");
        expectHit(lookup(0xfffffff0, 64, true, true), MapHit.Overflow, "past 32-bit space");
        expectFrozen(device, domain, false, "shape check");
        expectHit(lookup(bufIova, 16, false, false), MapHit.Permission, "no direction");
        expectFrozen(device, domain, false, "no direction");
        const marker = 0x5a;
        const second = 0xa5;
        buffer.bytes[16] = marker;
        buffer.bytes[PageBytes] = second;
        const head = requireSpan(lookup(bufIova + 16, 8, true, false), "offset");
        expectEqual(spanByte(head, 0, "offset"), marker, "offset byte");
        if (head.bytes.buffer !== buffer.bytes.buffer) {
          fail("lookup copied the buffer");
        }
        const crossed = requireSpan(lookup(bufIova, CrossLength, false, true), "cross page");
        expectEqual(spanByte(crossed, PageBytes, "cross page"), second, "second page");
        if (crossed.bytes.buffer !== buffer.bytes.buffer) {
          fail("cross page copied the buffer");
        }
        const queue = createDmaQueue(lookup);
        program(queue, RingIova, 2);
        expectEqual(readQ(queue, DmaRegister.DmaEnable), DmaEnableBit.Enable, "enable");
        expectEqual(readQ(queue, DmaRegister.ErrorCode), 0, "enable clean");
        const firstCookie = 0x0102030405060708n;
        const secondCookie = 0x1112131415161718n;
        post(ring.bytes, 0, {
          iovaLo: bufIova,
          length: 16,
          flags: FlagBit.ToDev,
          cookie: firstCookie,
        });
        post(ring.bytes, 1, {
          iovaLo: bufIova,
          length: CrossLength,
          flags: FlagBit.FromDev,
          cookie: secondCookie,
        });
        writeQ(queue, DmaRegister.Tail, 2);
        expectEqual(queue.service(4), 2, "retire both");
        expectEqual(statusAt(ring.bytes, 0), StatusBit.Done, "read done");
        expectEqual(lengthAt(ring.bytes, 0), 16, "read length");
        expectSame(cookieAt(ring.bytes, 0), firstCookie, "read cookie");
        expectEqual(statusAt(ring.bytes, 1), StatusBit.Done, "write done");
        expectEqual(lengthAt(ring.bytes, 1), CrossLength, "write length");
        expectSame(cookieAt(ring.bytes, 1), secondCookie, "write cookie");
        expectEqual(readQ(queue, DmaRegister.Completed), 2, "completed");
        expectEqual(readQ(queue, DmaRegister.Head), 2, "head");
        expectEqual(readQ(queue, DmaRegister.ErrorCode), 0, "no error");
        expectEqual(queue.service(4), 0, "idle");
        expectEqual(readQ(queue, DmaRegister.Completed), 2, "completed stays");
        expectFrozen(device, domain, false, "success");
        expectTrue(device.faultRecord() === null, "no fault after success");
        expectTrue(present(device, domain, RingIova), "ring leaf");
        expectTrue(present(device, domain, bufIova + PageBytes), "second leaf");
      }

      /** 只读页上的设备写先直接给出 Permission，再让队列把同一件事收成权限错误。 */
      function checkDirection(device: IommuDevice): void {
        const directPages = new Map<number, Uint8Array>();
        const directBuf = takeSpan(directPages, 1);
        const directDomain = bind(device, 0xd2);
        mapPage(device, directDomain, BufIova, directBuf.pa, MapPerm.ToDevice);
        const direct = createIommuLookup(device, directDomain, directPages);
        directBuf.bytes[0] = 0x3c;
        const readable = requireSpan(direct(BufIova, 16, true, false), "to device");
        expectEqual(spanByte(readable, 0, "to device"), 0x3c, "to device byte");
        expectHit(direct(BufIova, 16, false, true), MapHit.Permission, "from device");
        expectNotOk(direct(BufIova, 16, true, false), "frozen read");
        expectFrozen(device, directDomain, true, "direction");
        const pte = device.pteAt(directDomain, BufIova);
        if (pte === null || (pte & PteBit.Present) === 0n
            || (pte & PteBit.Read) === 0n || (pte & PteBit.Write) !== 0n) {
          fail("permission fault rewrote the leaf");
        }

        const pages = new Map<number, Uint8Array>();
        const ring = takeSpan(pages, 1);
        const buffer = takeSpan(pages, 1);
        const domain = bind(device, 0xd3);
        mapPage(device, domain, RingIova, ring.pa, MapPerm.Both);
        mapPage(device, domain, BufIova, buffer.pa, MapPerm.ToDevice);
        const lookup = createIommuLookup(device, domain, pages);
        const queue = createDmaQueue(lookup);
        program(queue, RingIova, RingLogMin);
        expectEqual(readQ(queue, DmaRegister.DmaEnable), DmaEnableBit.Enable, "direction enable");
        const cookie = 0x2222n;
        post(ring.bytes, 0, {
          iovaLo: BufIova,
          length: 8,
          flags: FlagBit.FromDev,
          cookie,
        });
        writeQ(queue, DmaRegister.Tail, 1);
        expectEqual(queue.service(4), 1, "direction retire");
        expectEqual(statusAt(ring.bytes, 0), StatusBit.Done | StatusBit.Error, "direction status");
        expectEqual(lengthAt(ring.bytes, 0), 0, "direction length");
        expectSame(cookieAt(ring.bytes, 0), cookie, "direction cookie");
        expectEqual(readQ(queue, DmaRegister.ErrorCode) & DmaErrorBit.Permission, DmaErrorBit.Permission, "permission bit");
        expectEqual(readQ(queue, DmaRegister.ErrorCode) & DmaErrorBit.OutOfRange, 0, "permission is not out of range");
        expectEqual(queue.service(4), 0, "direction queue frozen");
        expectFrozen(device, domain, true, "direction dma");
        expectTrue(present(device, domain, BufIova), "direction leaf");
        expectNotOk(lookup(RingIova, RingCountMin * DescriptorBytes, true, true), "direction ring");
      }

      /** 空域拒绝一次从未映射的 IOVA。另一域让队列退休这条失败，而不是把它完成。 */
      /** DMA 查找必须保留 4 GiB 以上的物理地址，不能又被收成 32 位。 */
      function checkHighPhysical(device: IommuDevice): void {
        const domain = bind(device, 0xd8);
        const iova = GuardBytes + PageBytes * 12;
        const pa = 0x1_4000_0000;
        const bytes = new Uint8Array(PageBytes);
        const pages = new Map<number, Uint8Array>([[pa, bytes]]);
        mapPage(device, domain, iova, pa, MapPerm.Both);
        const lookup = createIommuLookup(device, domain, pages);
        const query = lookup(iova + 8, 16, false, true);
        const span = requireSpan(query, "high pa lookup");
        for (let index = 0; index < 16; index += 1) {
          span.bytes[span.offset + index] = 0xa0 + index;
        }
        for (let index = 0; index < 16; index += 1) {
          expectEqual(bytes[8 + index] ?? -1, 0xa0 + index, "high pa byte");
        }
        const topIova = iova + PageBytes * 4;
        const topPa = PaLimit - PageBytes;
        const top = new Uint8Array(PageBytes);
        top[0] = 0x5a;
        const topPages = new Map<number, Uint8Array>([[topPa, top]]);
        mapPage(device, domain, topIova, topPa, MapPerm.Both);
        const topLookup = createIommuLookup(device, domain, topPages);
        const topSpan = requireSpan(topLookup(topIova, 1, true, false), "top pa lookup");
        expectEqual(topSpan.bytes[topSpan.offset] ?? -1, 0x5a, "top pa byte");
      }

      function checkUnmapped(device: IommuDevice): void {
        const empty = new Map<number, Uint8Array>();
        const naked = bind(device, 0xd4);
        const nakedLookup = createIommuLookup(device, naked, empty);
        expectHit(nakedLookup(HoleIova, 16, true, false), MapHit.Missing, "default deny");
        expectFrozen(device, naked, true, "default deny");
        expectTrue(device.pteAt(naked, HoleIova) === 0n, "default deny leaf");
        expectMapReason(device.map(naked, RingIova, takePa(), MapPerm.Both), MapReason.Frozen, "deny stays frozen");

        const pages = new Map<number, Uint8Array>();
        const ring = takeSpan(pages, 1);
        const domain = bind(device, 0xd5);
        mapPage(device, domain, RingIova, ring.pa, MapPerm.Both);
        const lookup = createIommuLookup(device, domain, pages);
        const queue = createDmaQueue(lookup);
        program(queue, RingIova, RingLogMin);
        expectEqual(readQ(queue, DmaRegister.ErrorCode), 0, "unmapped enable");
        const cookie = 0x3333n;
        post(ring.bytes, 0, {
          iovaLo: HoleIova,
          length: 16,
          flags: FlagBit.ToDev,
          cookie,
        });
        writeQ(queue, DmaRegister.Tail, 1);
        expectEqual(queue.service(4), 1, "unmapped retire");
        expectEqual(statusAt(ring.bytes, 0), StatusBit.Done | StatusBit.Error, "unmapped status");
        expectEqual(lengthAt(ring.bytes, 0), 0, "unmapped length");
        expectSame(cookieAt(ring.bytes, 0), cookie, "unmapped cookie");
        expectEqual(readQ(queue, DmaRegister.ErrorCode) & DmaErrorBit.OutOfRange, DmaErrorBit.OutOfRange, "unmapped bit");
        expectEqual(readQ(queue, DmaRegister.ErrorCode) & DmaErrorBit.Permission, 0, "unmapped is not permission");
        expectEqual(queue.service(4), 0, "unmapped queue frozen");
        expectFrozen(device, domain, true, "unmapped dma");
        expectTrue(present(device, domain, RingIova), "unmapped ring leaf");
        expectTrue(!present(device, domain, HoleIova), "hole stays unmapped");
        expectNotOk(lookup(RingIova, RingCountMin * DescriptorBytes, true, true), "unmapped ring");
      }

      /**
       * 先证明这一页能查成功，再让跨出这一页的访问把域冻住。
       * 叶项还在，但新的队列不能再把同一段 IOVA 当成可以退休的环。
       */
      function checkFrozen(device: IommuDevice): void {
        const pages = new Map<number, Uint8Array>();
        const ring = takeSpan(pages, 1);
        const domain = bind(device, 0xd6);
        mapPage(device, domain, RingIova, ring.pa, MapPerm.Both);
        const lookup = createIommuLookup(device, domain, pages);
        const ringBytes = RingCountMin * DescriptorBytes;
        expectHit(lookup(RingIova, ringBytes, true, true), MapHit.Ok, "before fault");
        expectHit(lookup(RingIova, PageBytes + 1, true, true), MapHit.Missing, "cross into a hole");
        expectFrozen(device, domain, true, "after hole");
        expectTrue(present(device, domain, RingIova), "frozen leaf remains");
        expectNotOk(lookup(RingIova, ringBytes, true, true), "after freeze");
        const cookie = 0x77n;
        post(ring.bytes, 0, {
          iovaLo: RingIova,
          length: 16,
          flags: FlagBit.ToDev,
          cookie,
        });
        const queue = createDmaQueue(lookup);
        program(queue, RingIova, RingLogMin);
        expectEqual(readQ(queue, DmaRegister.DmaEnable), 0, "frozen enable");
        expectEqual(readQ(queue, DmaRegister.ErrorCode) & DmaErrorBit.OutOfRange, DmaErrorBit.OutOfRange, "frozen ring");
        expectEqual(readQ(queue, DmaRegister.ErrorCode) & DmaErrorBit.Permission, 0, "frozen ring is not permission");
        expectEqual(queue.service(4), 0, "frozen retire");
        expectEqual(readQ(queue, DmaRegister.Completed), 0, "frozen completed");
        expectEqual(statusAt(ring.bytes, 0), StatusBit.Own, "frozen descriptor");
        expectSame(cookieAt(ring.bytes, 0), cookie, "frozen cookie");
      }

      /** IOVA 0 到 64 KiB 不能装成映射。一旦访问，域冻住后也不能改口。 */
      function checkGuard(device: IommuDevice): void {
        const domain = bind(device, 0xd7);
        const lookup = createIommuLookup(device, domain, new Map<number, Uint8Array>());
        expectMapReason(device.map(domain, 0, takePa(), MapPerm.Both), MapReason.NullGuard, "iova 0");
        expectFrozen(device, domain, false, "reject does not freeze");
        expectHit(lookup(0, 1, true, false), MapHit.Guard, "iova 0 lookup");
        expectFrozen(device, domain, true, "guard access");
        expectHit(lookup(GuardBytes - 1, 1, true, false), MapHit.Guard, "last guard byte");
        expectNotOk(lookup(GuardBytes, 16, true, false), "first legal byte after freeze");
        expectMapReason(device.map(domain, RingIova, takePa(), MapPerm.Both), MapReason.Frozen, "guard stays frozen");
      }

      /* ------------------------------------------------------------------ */
      /* 4. 入口                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 跑完 DMA 查找和 IOMMU 域的联合用例。
       * 成功路径先跑，它要求这块设备还没有故障记录。后面的用例会故意让域故障。
       * 抛出的句子是英文 ASCII。通过不表示主板已经接上。
       */
      export function runDmaIommuSelfCheck(): DmaIommuCheckReport {
        checkLimits();
        const device = createIommuDevice();
        enable(device);
        expectEqual(readAt(device, IommuRegister.DomainCount), DomainCount, "DOMAIN_COUNT");
        const cases = [
          "limits",
          "mapped-complete",
          "direction",
          "high-pa",
          "unmapped",
          "frozen",
          "guard",
        ];
        checkMapped(device);
        checkDirection(device);
        checkHighPhysical(device);
        checkUnmapped(device);
        checkFrozen(device);
        checkGuard(device);
        expectEqual(readAt(device, IommuRegister.DomainCount), DomainCount, "DOMAIN_COUNT after faults");
        expectEqual(readAt(device, IommuRegister.Ctrl), CtrlBit.Enable, "CTRL after faults");
        return {
          protocol: DmaProtocol,
          iommuProtocol: IommuProtocol,
          cases,
          domainCount: DomainCount,
          ringMax: RingCountMax,
          lengthMax: LengthMaxBytes,
          guardBytes: GuardBytes,
          defaultDeny: DefaultDeny,
          identityMap: IdentityMap,
          lookup: "iommu-domain",
          seated: false,
        };
      }
    }
  }
}
