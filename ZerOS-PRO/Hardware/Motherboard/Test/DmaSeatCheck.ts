/**
 * @module ZerOS.Hardware.Motherboard.DmaSeatCheck
 * @description ZDMA1 座位与一次寄存器读
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 核对座位基址、长度和协议原文 ZDMA1，并确认一次 32 位读打到设备，而不是内存颗粒。
 * 同时核对原生页填充把这一窗挖掉，避免寄存器读留成 0。
 * 不登记 IRQ，不编译驱动，不占用预览端口，也不把驱动阶段记成已经做完。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. runDmaSeatCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as DmaConfigRoot } from "../../Dma/Config/DmaConfig";
import { ZerOS as WindowRoot } from "../../Dma/Config/DmaWindow";
import { ZerOS as BarRegRoot } from "../../Dma/Enum/BarRegister";
import { ZerOS as DmaRegRoot } from "../../Dma/Enum/DmaRegister";
import { ZerOS as EntropyRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as ClockWindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as IommuRoot } from "../../Iommu/Config/IommuConfig";
import { ZerOS as SeatRoot } from "../Seat/DmaSeat";
import { ZerOS as GateRoot } from "../../Cpu/Native/DmaGate";
import { ZerOS as TrngGateRoot } from "../../Cpu/Native/TrngGate";
import { ZerOS as ClkGateRoot } from "../../Cpu/Native/ClkGate";
import { ZerOS as NativeRoot } from "../../Cpu/Native/NativeRun";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const ZbarMagic = DmaConfigRoot.Hardware.Dma.ZbarMagic;
      const WordBytes = DmaConfigRoot.Hardware.Dma.WordBytes;
      const MmioBits = DmaConfigRoot.Hardware.Dma.MmioBits;
      const RegBlockOffset = DmaConfigRoot.Hardware.Dma.RegBlockOffset;
      const BarBaseBytes = WindowRoot.Hardware.Dma.BarBaseBytes;
      const BarSizeBytes = WindowRoot.Hardware.Dma.BarSizeBytes;
      const NativePageBytes = WindowRoot.Hardware.Dma.NativePageBytes;
      const AlignBytes = WindowRoot.Hardware.Dma.AlignBytes;
      const BarRegister = BarRegRoot.Hardware.Dma.BarRegister;
      const DmaRegister = DmaRegRoot.Hardware.Dma.DmaRegister;
      const TrngBaseBytes = EntropyRoot.Hardware.Entropy.BarBaseBytes;
      const TrngSizeBytes = EntropyRoot.Hardware.Entropy.BarSizeBytes;
      const ClockBaseBytes = ClockWindowRoot.Hardware.Clock.BarBaseBytes;
      const ClockSizeBytes = ClockWindowRoot.Hardware.Clock.BarSizeBytes;
      const IommuBaseBytes = IommuRoot.Hardware.Iommu.BaseBytes;
      const seatDma = SeatRoot.Hardware.Motherboard.seatDma;
      const dmaSeatInfo = SeatRoot.Hardware.Motherboard.dmaSeatInfo;
      const routeDmaAccess = SeatRoot.Hardware.Motherboard.routeDmaAccess;
      const routeDmaSpanRead = SeatRoot.Hardware.Motherboard.routeDmaSpanRead;
      const createDmaGate = GateRoot.Hardware.Cpu.createDmaGate;
      const splitAroundDma = GateRoot.Hardware.Cpu.splitAroundDma;
      const dmaOctet = GateRoot.Hardware.Cpu.dmaOctet;
      const splitAroundTrng = TrngGateRoot.Hardware.Cpu.splitAroundTrng;
      const splitAroundClk = ClkGateRoot.Hardware.Cpu.splitAroundClk;
      const isNativeMiss = NativeRoot.Hardware.Cpu.isNativeMiss;
      const checkPrefix = "[ZerOS.Hardware.Motherboard.DmaSeatCheck]";

      /**
       * 这一刀的摘要。
       * `complete` 保持假：驱动还没做，IRQ 也没有登记。
       */
      export interface DmaSeatReport {
        readonly baseBytes: number;
        readonly barBytes: number;
        readonly protocol: string;
        readonly magic: number;
        readonly registerHit: true;
        readonly missedBeforeSeat: true;
        readonly pageExcluded: true;
        readonly uncachedHit: true;
        readonly neighborMiss: true;
        readonly widthFault: true;
        readonly clearOfTrng: true;
        readonly clearOfClock: true;
        readonly clearOfIommu: true;
        /** 合同没有线号，座位没有向 ZIRQ1 登记。 */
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
        const routed = routeDmaAccess(bitOf(byteOffset), MmioBits, false, 0n);
        if (!routed.hit || !routed.ok) {
          fail(`read missed at ${String(byteOffset)}`);
        }
        return Number(routed.value);
      }

      function writeWord(byteOffset: number, value: number): void {
        const routed = routeDmaAccess(bitOf(byteOffset), MmioBits, true, BigInt(value));
        if (!routed.hit || !routed.ok) {
          fail(`write missed at ${String(byteOffset)}`);
        }
      }

      /**
       * 页缓存若盖住这一窗，整段会把 MAGIC 读成 0。
       * 拆开之后两边仍是普通内存，窗本身不在任何一段里。
       */
      function checkPageExcluded(): void {
        if (!dmaOctet(BarBaseBytes) || !dmaOctet(BarBaseBytes + BarSizeBytes - 1)) {
          fail("DMA window endpoints were not excluded");
        }
        if (dmaOctet(BarBaseBytes - 1) || dmaOctet(BarBaseBytes + BarSizeBytes)) {
          fail("bytes outside the DMA window were treated as registers");
        }
        const page = BarBaseBytes - (BarBaseBytes % NativePageBytes);
        const pieces = splitAroundDma(page, NativePageBytes);
        if (pieces === null) {
          fail("the native page was not split around the DMA window");
        }
        let covered = 0;
        for (const piece of pieces) {
          const end = piece.start + piece.count;
          if (piece.start < BarBaseBytes + BarSizeBytes && end > BarBaseBytes) {
            fail("a page fill still covered the DMA window");
          }
          covered += piece.count;
        }
        if (covered !== NativePageBytes - BarSizeBytes) {
          fail("page split dropped ordinary bytes");
        }
      }

      /**
       * trng0 和时钟各自那一页的拆分碰不到这一窗。
       * 窗口也不盖住 IOMMU 平台页。盖住的话，那一页的填充会把寄存器留成 0。
       */
      function checkSeparation(): void {
        const trngPage = TrngBaseBytes - (TrngBaseBytes % NativePageBytes);
        const clockPage = ClockBaseBytes - (ClockBaseBytes % NativePageBytes);
        const dmaEnd = BarBaseBytes + BarSizeBytes;
        if (overlaps(BarBaseBytes, BarSizeBytes, trngPage, NativePageBytes)) {
          fail("DMA window shares the trng native page");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, clockPage, NativePageBytes)) {
          fail("DMA window shares the clock native page");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, TrngBaseBytes, TrngSizeBytes)) {
          fail("DMA window overlaps trng0");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, ClockBaseBytes, ClockSizeBytes)) {
          fail("DMA window overlaps the clock");
        }
        if (overlaps(BarBaseBytes, BarSizeBytes, IommuBaseBytes, AlignBytes)) {
          fail("DMA window overlaps the IOMMU platform page");
        }
        const trngPieces = splitAroundTrng(trngPage, NativePageBytes);
        if (trngPieces === null) {
          fail("trng page fill was not split");
        }
        for (const piece of trngPieces) {
          const end = piece.start + piece.count;
          if (piece.start < dmaEnd && end > BarBaseBytes) {
            fail("trng page fill covers the DMA window");
          }
        }
        const clockPieces = splitAroundClk(clockPage, NativePageBytes);
        if (clockPieces === null) {
          fail("clock page fill was not split");
        }
        for (const piece of clockPieces) {
          const end = piece.start + piece.count;
          if (piece.start < dmaEnd && end > BarBaseBytes) {
            fail("clock page fill covers the DMA window");
          }
        }
      }

      /**
       * 32 位读先缺页，往返只拿 4 个八位组。
       * 重试必须拿到设备上的 MAGIC。拿到 0 说明读的是页缓存或内存颗粒。
       */
      async function checkUncached(): Promise<void> {
        const gate = createDmaGate();
        const bit = bitOf(BarRegister.Magic);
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
            const bytes = routeDmaSpanRead(address, length);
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
        if (replay === null || !replay.ok || replay.value !== BigInt(ZbarMagic)) {
          fail("uncached replay was not the device register");
        }
      }

      /**
       * 坐上 ZDMA1，读 MAGIC。
       * 坐上之前同一次访问不命中，那条路径才会进内存颗粒。
       */
      export async function runDmaSeatCheck(): Promise<DmaSeatReport> {
        const before = routeDmaAccess(bitOf(BarRegister.Magic), MmioBits, false, 0n);
        if (before.hit) {
          fail("DMA register was claimed before the device was seated");
        }
        seatDma();
        const info = dmaSeatInfo();
        if (!info.seated || info.baseBytes !== BarBaseBytes || info.barBytes !== BarSizeBytes) {
          fail("DMA seat does not match the published BAR");
        }
        if (info.protocol !== "ZDMA1") {
          fail("DMA protocol text is not ZDMA1");
        }
        checkSeparation();
        checkPageExcluded();
        const magic = readWord(BarRegister.Magic);
        if (magic !== ZbarMagic) {
          fail("MAGIC read did not hit the device");
        }
        const wide = routeDmaAccess(bitOf(BarRegister.Magic), 64, false, 0n);
        if (!wide.hit || wide.ok) {
          fail("64-bit MMIO was accepted");
        }
        const neighbor = routeDmaAccess(bitOf(BarSizeBytes), MmioBits, false, 0n);
        if (neighbor.hit) {
          fail("the byte after the BAR was claimed as a register");
        }
        await checkUncached();
        /* 环基址能留下，说明第二次坐下没有换掉这一台。换掉的话这个字会回到 0。 */
        const ring = RegBlockOffset + DmaRegister.RingBaseLo;
        const marker = 0x10000;
        writeWord(ring, marker);
        seatDma();
        if (readWord(ring) !== marker) {
          fail("seating again replaced the device");
        }
        if (readWord(BarRegister.Magic) !== magic) {
          fail("seating again replaced the device");
        }
        return {
          baseBytes: info.baseBytes,
          barBytes: info.barBytes,
          protocol: info.protocol,
          magic,
          registerHit: true,
          missedBeforeSeat: true,
          pageExcluded: true,
          uncachedHit: true,
          neighborMiss: true,
          widthFault: true,
          clearOfTrng: true,
          clearOfClock: true,
          clearOfIommu: true,
          irqWired: false,
          complete: false,
        };
      }
    }
  }
}
