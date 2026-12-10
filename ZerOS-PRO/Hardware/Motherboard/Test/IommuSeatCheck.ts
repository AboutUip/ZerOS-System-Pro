/**
 * @module ZerOS.Hardware.Motherboard.IommuSeatCheck
 * @description ZIOMMU1 座位与一次寄存器读
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 核对座位基址、长度和协议原文 ZIOMMU1，并确认一次 32 位读打到设备，而不是内存颗粒。
 * 同时核对原生页填充把这一窗挖掉，避免寄存器读留成 0。
 * 不登记 IRQ，不编译驱动，不占用预览端口，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runIommuSeatCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as IommuConfigRoot } from "../../Iommu/Config/IommuConfig";
import { ZerOS as WindowRoot } from "../../Iommu/Config/IommuWindow";
import { ZerOS as RegisterRoot } from "../../Iommu/Enum/IommuRegister";
import { ZerOS as EntropyRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as ClockWindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as DmaWindowRoot } from "../../Dma/Config/DmaWindow";
import { ZerOS as SeatRoot } from "../Seat/IommuSeat";
import { ZerOS as GateRoot } from "../../Cpu/Native/IommuGate";
import { ZerOS as TrngGateRoot } from "../../Cpu/Native/TrngGate";
import { ZerOS as ClkGateRoot } from "../../Cpu/Native/ClkGate";
import { ZerOS as DmaGateRoot } from "../../Cpu/Native/DmaGate";
import { ZerOS as NativeRoot } from "../../Cpu/Native/NativeRun";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const DomainCount = IommuConfigRoot.Hardware.Iommu.DomainCount;
      const WordBytes = IommuConfigRoot.Hardware.Iommu.WordBytes;
      const MmioBits = IommuConfigRoot.Hardware.Iommu.MmioBits;
      const SpacerBaseBytes = IommuConfigRoot.Hardware.Iommu.BaseBytes;
      const BarBaseBytes = WindowRoot.Hardware.Iommu.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Iommu.BarSizeBytes;
      const NativePageBytes = WindowRoot.Hardware.Iommu.NativePageBytes;
      const AlignBytes = WindowRoot.Hardware.Iommu.AlignBytes;
      const IommuRegister = RegisterRoot.Hardware.Iommu.IommuRegister;
      const TrngBaseBytes = EntropyRoot.Hardware.Entropy.BarBaseBytes;
      const TrngSizeBytes = EntropyRoot.Hardware.Entropy.BarSizeBytes;
      const ClockBaseBytes = ClockWindowRoot.Hardware.Clock.BarBaseBytes;
      const ClockSizeBytes = ClockWindowRoot.Hardware.Clock.BarSizeBytes;
      const DmaBaseBytes = DmaWindowRoot.Hardware.Dma.BarBaseBytes;
      const DmaSizeBytes = DmaWindowRoot.Hardware.Dma.BarSizeBytes;
      const seatIommu = SeatRoot.Hardware.Motherboard.seatIommu;
      const iommuSeatInfo = SeatRoot.Hardware.Motherboard.iommuSeatInfo;
      const routeIommuAccess = SeatRoot.Hardware.Motherboard.routeIommuAccess;
      const routeIommuSpanRead = SeatRoot.Hardware.Motherboard.routeIommuSpanRead;
      const createIommuGate = GateRoot.Hardware.Cpu.createIommuGate;
      const splitAroundIommu = GateRoot.Hardware.Cpu.splitAroundIommu;
      const iommuOctet = GateRoot.Hardware.Cpu.iommuOctet;
      const splitAroundTrng = TrngGateRoot.Hardware.Cpu.splitAroundTrng;
      const splitAroundClk = ClkGateRoot.Hardware.Cpu.splitAroundClk;
      const splitAroundDma = DmaGateRoot.Hardware.Cpu.splitAroundDma;
      const isNativeMiss = NativeRoot.Hardware.Cpu.isNativeMiss;
      const checkPrefix = "[ZerOS.Hardware.Motherboard.IommuSeatCheck]";

      /**
       * 这一刀的摘要。
       * `complete` 保持假：驱动还没做，IRQ 也没有登记。
       */
      export interface IommuSeatReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly protocol: string;
        readonly domainCount: number;
        readonly registerHit: true;
        readonly missedBeforeSeat: true;
        readonly pageExcluded: true;
        readonly uncachedHit: true;
        readonly neighborMiss: true;
        readonly widthFault: true;
        readonly clearOfTrng: true;
        readonly clearOfClock: true;
        readonly clearOfDma: true;
        readonly clearOfSpacer: true;
        /** 合同没有把线号分配给这台设备，座位没有向 ZIRQ1 登记。 */
        readonly irqWired: false;
        readonly complete: false;
      }

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function bitOf(byteOffset: number): bigint {
        return BigInt(BarBaseBytes + byteOffset) * 8n;
      }

      function overlaps(start: number, bytes: number, other: number, otherBytes: number): boolean {
        return start < other + otherBytes && start + bytes > other;
      }

      function readWord(byteOffset: number): number {
        const routed = routeIommuAccess(bitOf(byteOffset), MmioBits, false, 0n);
        if (!routed.hit || !routed.ok) {
          fail(`read missed at ${String(byteOffset)}`);
        }
        return Number(routed.value);
      }

      function writeWord(byteOffset: number, value: number): void {
        const routed = routeIommuAccess(bitOf(byteOffset), MmioBits, true, BigInt(value));
        if (!routed.hit || !routed.ok) {
          fail(`write missed at ${String(byteOffset)}`);
        }
      }

      /**
       * 页缓存若盖住这一窗，整段会把 DOMAIN_COUNT 读成 0。
       * 拆开之后两边仍是普通内存，窗本身不在任何一段里。
       */
      function checkPageExcluded(): void {
        if (!iommuOctet(BarBaseBytes) || !iommuOctet(BarBaseBytes + BarSizeBytes - 1)) {
          fail("IOMMU window endpoints were not excluded");
        }
        if (iommuOctet(BarBaseBytes - 1) || iommuOctet(BarBaseBytes + BarSizeBytes)) {
          fail("bytes outside the IOMMU window were treated as registers");
        }
        const page = BarBaseBytes - (BarBaseBytes % NativePageBytes);
        const pieces = splitAroundIommu(page, NativePageBytes);
        if (pieces === null) {
          fail("the native page was not split around the IOMMU window");
        }
        let covered = 0;
        for (const piece of pieces) {
          const end = piece.start + piece.count;
          if (piece.start < BarBaseBytes + BarSizeBytes && end > BarBaseBytes) {
            fail("a page fill still covered the IOMMU window");
          }
          covered += piece.count;
        }
        if (covered !== NativePageBytes - BarSizeBytes) {
          fail("page split dropped ordinary bytes");
        }
      }

      /**
       * 别的设备那一页的拆分碰不到这一窗。
       * 窗口也不盖住 IOMMU 占位页，也不和 DMA 共用一整页原生页缓存。
       */
      function checkSeparation(): void {
        const trngPage = TrngBaseBytes - (TrngBaseBytes % NativePageBytes);
        const clockPage = ClockBaseBytes - (ClockBaseBytes % NativePageBytes);
        const dmaPage = DmaBaseBytes - (DmaBaseBytes % NativePageBytes);
        const dmaPageEnd = dmaPage + NativePageBytes;
        const windowEnd = BarBaseBytes + BarSizeBytes;
        if (BarBaseBytes < dmaPageEnd) {
          fail("IOMMU window is not after the DMA native page");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, trngPage, NativePageBytes)) {
          fail("IOMMU window shares the trng native page");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, clockPage, NativePageBytes)) {
          fail("IOMMU window shares the clock native page");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, dmaPage, NativePageBytes)) {
          fail("IOMMU window shares the DMA native page");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, TrngBaseBytes, TrngSizeBytes)) {
          fail("IOMMU window overlaps trng0");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, ClockBaseBytes, ClockSizeBytes)) {
          fail("IOMMU window overlaps the clock");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, DmaBaseBytes, DmaSizeBytes)) {
          fail("IOMMU window overlaps DMA");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, SpacerBaseBytes, AlignBytes)) {
          fail("IOMMU window reused the platform spacer");
        }
        const trngPieces = splitAroundTrng(trngPage, NativePageBytes);
        if (trngPieces === null) {
          fail("trng page fill was not split");
        }
        for (const piece of trngPieces) {
          const end = piece.start + piece.count;
          if (piece.start < windowEnd && end > BarBaseBytes) {
            fail("trng page fill covers the IOMMU window");
          }
        }
        const clockPieces = splitAroundClk(clockPage, NativePageBytes);
        if (clockPieces === null) {
          fail("clock page fill was not split");
        }
        for (const piece of clockPieces) {
          const end = piece.start + piece.count;
          if (piece.start < windowEnd && end > BarBaseBytes) {
            fail("clock page fill covers the IOMMU window");
          }
        }
        const dmaPieces = splitAroundDma(dmaPage, NativePageBytes);
        if (dmaPieces === null) {
          fail("DMA page fill was not split");
        }
        for (const piece of dmaPieces) {
          const end = piece.start + piece.count;
          if (piece.start < windowEnd && end > BarBaseBytes) {
            fail("DMA page fill covers the IOMMU window");
          }
        }
      }

      /**
       * 32 位读先缺页，往返只拿 4 个八位组。
       * 重试必须拿到设备上的 DOMAIN_COUNT。拿到 0 说明读的是页缓存或内存颗粒。
       */
      async function checkUncached(): Promise<void> {
        const gate = createIommuGate();
        const bit = bitOf(IommuRegister.DomainCount);
        let missed = false;
        try {
          const wide = gate.loadWide(bit, WordBytes);
          if (wide !== null) {
            fail("uncached read returned before the device was asked");
          }
        } catch (error: unknown) {
          if (!isNativeMiss(error)) {
            throw error;
          }
          missed = true;
        }
        if (!missed) {
          fail("uncached read did not leave the page cache");
        }
        const served = await gate.finish(
          bit,
          (address: bigint, length: number): Promise<Uint8Array> => {
            const bytes = routeIommuSpanRead(address, length);
            if (bytes === null) {
              fail("uncached read fell through to RAM");
            }
            return Promise.resolve(bytes);
          },
          (): Promise<void> => {
            fail("uncached read became a write");
          },
        );
        if (!served) {
          fail("uncached read was not served");
        }
        const replay = gate.loadWide(bit, WordBytes);
        if (replay === null || !replay.ok || replay.value !== BigInt(DomainCount)) {
          fail("uncached replay was not the device register");
        }
      }

      /**
       * 坐上 ZIOMMU1，读 DOMAIN_COUNT。
       * 复位后的 STATUS 是 0，和颗粒里的 0 分不开，所以用域数这一个非零只读字。
       * 坐上之前同一次访问不命中，那条路径才会进内存颗粒。
       */
      export async function runIommuSeatCheck(): Promise<IommuSeatReport> {
        const before = routeIommuAccess(bitOf(IommuRegister.DomainCount), MmioBits, false, 0n);
        if (before.hit) {
          fail("IOMMU register was claimed before the device was seated");
        }
        seatIommu();
        const info = iommuSeatInfo();
        if (!info.seated || info.baseBytes !== BarBaseBytes || info.barBytes !== BarSizeBytes) {
          fail("IOMMU seat does not match the published BAR");
        }
        if (info.protocol !== "ZIOMMU1") {
          fail("IOMMU protocol text is not ZIOMMU1");
        }
        checkSeparation();
        checkPageExcluded();
        const domainCount = readWord(IommuRegister.DomainCount);
        if (domainCount !== DomainCount) {
          fail("DOMAIN_COUNT read did not hit the device");
        }
        const wide = routeIommuAccess(bitOf(IommuRegister.DomainCount), 64, false, 0n);
        if (!wide.hit || wide.ok) {
          fail("64-bit MMIO was accepted");
        }
        const neighbor = routeIommuAccess(bitOf(BarSizeBytes), MmioBits, false, 0n);
        if (neighbor.hit) {
          fail("the byte after the BAR was claimed as a register");
        }
        await checkUncached();
        /* 地址字能留下，说明第二次坐下没有换掉这一台。换掉的话这个字会回到 0。 */
        const marker = 0x10000;
        writeWord(IommuRegister.InvalidateAddr, marker);
        seatIommu();
        if (readWord(IommuRegister.InvalidateAddr) !== marker) {
          fail("seating again replaced the device");
        }
        if (readWord(IommuRegister.DomainCount) !== domainCount) {
          fail("seating again replaced the device");
        }
        return {
          baseBytes: info.baseBytes,
          barBytes: info.barBytes,
          protocol: info.protocol,
          domainCount,
          registerHit: true,
          missedBeforeSeat: true,
          pageExcluded: true,
          uncachedHit: true,
          neighborMiss: true,
          widthFault: true,
          clearOfTrng: true,
          clearOfClock: true,
          clearOfDma: true,
          clearOfSpacer: true,
          irqWired: false,
          complete: false,
        };
      }
    }
  }
}
