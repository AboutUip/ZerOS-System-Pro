/**
 * @module ZerOS.Hardware.Entropy.EntropySelfCheck
 * @description ZRNG1 参考设备自检
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 核对上电复位、ENABLE 之后的宿主熵、空 FIFO 的 UNDERRUN，以及 ADR-014 的健康锁存。
 * 不坐上主板，不写驱动，不占用预览端口。
 * 失败句子是英文 ASCII。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 报告与源
 *   3. runEntropySelfCheck
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/EntropyConfig";
import { ZerOS as BarRegRoot } from "../Enum/BarRegister";
import { ZerOS as BarBitRoot } from "../Enum/BarBit";
import { ZerOS as CapRoot } from "../Enum/Capability";
import { ZerOS as TrngRegRoot } from "../Enum/TrngRegister";
import { ZerOS as BitRoot } from "../Enum/TrngBit";
import { ZerOS as FaultRoot } from "../Enum/MmioFault";
import { ZerOS as DeviceHost } from "../Host/TrngDevice";
import type { ZerOS as DeviceType } from "../Structure/TrngDevice";
import type { ZerOS as MmioType } from "../Structure/MmioResult";
import type { ZerOS as SourceType } from "../Structure/RawEntropy";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      const FifoWords = ConfigRoot.Hardware.Entropy.FifoWords;
      const WatermarkWords = ConfigRoot.Hardware.Entropy.WatermarkWords;
      const WordBytes = ConfigRoot.Hardware.Entropy.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Entropy.MmioBits;
      const BarSizeBytes = ConfigRoot.Hardware.Entropy.BarSizeBytes;
      const RegBlockOffset = ConfigRoot.Hardware.Entropy.RegBlockOffset;
      const RegBlockSizeBytes = ConfigRoot.Hardware.Entropy.RegBlockSizeBytes;
      const StartupBytes = ConfigRoot.Hardware.Entropy.StartupBytes;
      const StuckMs = ConfigRoot.Hardware.Entropy.StuckMs;
      const HealthyBlockBytes = ConfigRoot.Hardware.Entropy.HealthyBlockBytes;
      const ZrngMagic = ConfigRoot.Hardware.Entropy.ZrngMagic;
      const ZrngVersion = ConfigRoot.Hardware.Entropy.ZrngVersion;
      const ZbarMagic = ConfigRoot.Hardware.Entropy.ZbarMagic;
      const ZbarAbi = ConfigRoot.Hardware.Entropy.ZbarAbi;
      const DeviceIdWord = ConfigRoot.Hardware.Entropy.DeviceIdWord;
      const DeviceRevWord = ConfigRoot.Hardware.Entropy.DeviceRevWord;
      const BarCount = ConfigRoot.Hardware.Entropy.BarCount;
      const CapEntryBytes = ConfigRoot.Hardware.Entropy.CapEntryBytes;
      const CapVersion = ConfigRoot.Hardware.Entropy.CapVersion;
      const IrqLine = ConfigRoot.Hardware.Entropy.IrqLine;
      const DoorbellPages = ConfigRoot.Hardware.Entropy.DoorbellPages;
      const ResetMaxMs = ConfigRoot.Hardware.Entropy.ResetMaxMs;
      const U32Max = ConfigRoot.Hardware.Entropy.U32Max;
      const BarRegister = BarRegRoot.Hardware.Entropy.BarRegister;
      const ResetCtrlBit = BarBitRoot.Hardware.Entropy.ResetCtrlBit;
      const ResetStatus = BarBitRoot.Hardware.Entropy.ResetStatus;
      const BarStatusBit = BarBitRoot.Hardware.Entropy.BarStatusBit;
      const BarErrorBit = BarBitRoot.Hardware.Entropy.BarErrorBit;
      const CapId = CapRoot.Hardware.Entropy.CapId;
      const CapFlag = CapRoot.Hardware.Entropy.CapFlag;
      const TrngRegister = TrngRegRoot.Hardware.Entropy.TrngRegister;
      const ControlBit = BitRoot.Hardware.Entropy.ControlBit;
      const StatusBit = BitRoot.Hardware.Entropy.StatusBit;
      const IrqBit = BitRoot.Hardware.Entropy.IrqBit;
      const HealthBit = BitRoot.Hardware.Entropy.HealthBit;
      const CapsBit = BitRoot.Hardware.Entropy.CapsBit;
      const CapsFifoDepthShift = BitRoot.Hardware.Entropy.CapsFifoDepthShift;
      const ErrorCode = BitRoot.Hardware.Entropy.ErrorCode;
      const MmioFault = FaultRoot.Hardware.Entropy.MmioFault;
      const createTrngDevice = DeviceHost.Hardware.Entropy.createTrngDevice;
      const checkPrefix = "[ZerOS.Hardware.Entropy.EntropySelfCheck]";

      type TrngDevice = DeviceType.Hardware.Entropy.TrngDevice;
      type MmioResult = MmioType.Hardware.Entropy.MmioResult;
      type RawEntropy = SourceType.Hardware.Entropy.RawEntropy;

      /** 自检留下的摘要。样本只记个数，不把熵写进日志。 */
      export interface EntropyCheckReport {
        readonly cases: readonly string[];
        readonly fifoWords: number;
        readonly healthCount: number;
        readonly sampleWords: number;
        readonly magic: string;
      }

      type SourceMode = "varied" | "one" | "stall" | "rct" | "apt";

      interface ScriptedSource {
        readonly entropy: RawEntropy;
        bytes(): number;
        setMode(mode: SourceMode): void;
      }

      /* ------------------------------------------------------------------ */
      /* 2. 报告与源                                                         */
      /* ------------------------------------------------------------------ */

      function fail(message: string): never {
        throw new Error(`${checkPrefix} ${message}`);
      }

      function reg(relative: number): number {
        return RegBlockOffset + relative;
      }

      function readAt(device: TrngDevice, offset: number): number {
        const result = device.read(offset, MmioBits);
        if (!result.ok) {
          fail(`read fault ${result.fault} at ${String(offset)}`);
        }
        return result.value;
      }

      function writeAt(device: TrngDevice, offset: number, value: number): void {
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

      function expectSet(actual: number, mask: number, label: string): void {
        if ((actual & mask) !== mask) {
          fail(`${label} missing bits ${String(mask)} in ${String(actual)}`);
        }
      }

      function expectClear(actual: number, mask: number, label: string): void {
        if ((actual & mask) !== 0) {
          fail(`${label} still has bits ${String(mask)} in ${String(actual)}`);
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
          if (error instanceof Error && error.message.startsWith("[ZerOS.Hardware.Entropy.")) {
            return;
          }
          fail(`${label} threw an unexpected error`);
        }
        fail(`${label} did not throw`);
      }

      /**
       * 测试台脚本源。
       * varied 的字节是 `(index * 37 + 11) mod 256`：相邻字节必不同，每 1024 字节每个值恰好 4 次。
       * 这只用来知道设备吃掉了哪些原始字节，不是设备里的混合器。
       */
      function scripted(): ScriptedSource {
        let mode: SourceMode = "varied";
        let byteIndex = 0;
        let rctSent = false;
        let aptWordsLeft = 9;

        function variedByte(): number {
          const byte = (byteIndex * 37 + 11) & 0xff;
          byteIndex += 1;
          return byte;
        }

        function packVaried(words: Uint32Array, count: number): number {
          for (let index = 0; index < count; index += 1) {
            let value = 0;
            for (let shift = 0; shift < WordBytes; shift += 1) {
              value |= variedByte() << (shift * 8);
            }
            words[index] = value >>> 0;
          }
          return count;
        }

        const entropy: RawEntropy = {
          pull(words: Uint32Array): number {
            if (words.length === 0 || mode === "stall") {
              return 0;
            }
            if (mode === "one") {
              return packVaried(words, 1);
            }
            if (mode === "varied") {
              return packVaried(words, words.length);
            }
            if (mode === "rct") {
              if (rctSent) {
                return 0;
              }
              rctSent = true;
              words[0] = 0xabababab;
              return 1;
            }
            if (aptWordsLeft === 0) {
              return 0;
            }
            const count = aptWordsLeft < words.length ? aptWordsLeft : words.length;
            for (let index = 0; index < count; index += 1) {
              words[index] = 0x22112211;
            }
            aptWordsLeft -= count;
            return count;
          },
        };

        return {
          entropy,
          bytes(): number {
            return byteIndex;
          },
          setMode(next: SourceMode): void {
            mode = next;
            rctSent = false;
            aptWordsLeft = 9;
          },
        };
      }

      function enable(device: TrngDevice, irq: boolean): void {
        const value = irq ? (ControlBit.Enable | ControlBit.IrqEnable) : ControlBit.Enable;
        writeAt(device, reg(TrngRegister.Control), value);
      }

      function drain(device: TrngDevice, count: number): number[] {
        const words: number[] = [];
        for (let index = 0; index < count; index += 1) {
          words.push(readAt(device, reg(TrngRegister.Data)));
        }
        return words;
      }

      function sameWords(left: readonly number[], right: readonly number[]): boolean {
        if (left.length !== right.length) {
          return false;
        }
        for (let index = 0; index < left.length; index += 1) {
          if (left[index] !== right[index]) {
            return false;
          }
        }
        return true;
      }

      function distinct(words: readonly number[]): number {
        const seen = new Set<number>();
        for (const word of words) {
          seen.add(word);
        }
        return seen.size;
      }

      /* ------------------------------------------------------------------ */
      /* 3. 用例                                                             */
      /* ------------------------------------------------------------------ */

      function checkContractNumbers(): void {
        expectEqual(FifoWords, 64, "FIFO depth");
        expectEqual(WatermarkWords, 32, "watermark");
        expectEqual(BarSizeBytes, 8192, "BAR size");
        expectEqual(RegBlockOffset, 0x1000, "REG_BLOCK");
        expectEqual(RegBlockSizeBytes, 4096, "REG_BLOCK length");
        expectEqual(IrqLine, 20, "IRQ line");
        expectEqual(DoorbellPages, 0, "doorbell pages");
        expectEqual(StartupBytes, 1024, "startup window");
        expectEqual(StuckMs, 100, "stuck window");
        expectEqual(ResetMaxMs, 100, "reset budget");
        expectEqual(ErrorCode.None, 0, "E0");
        expectEqual(ErrorCode.BadMagic, 1, "E1");
        expectEqual(ErrorCode.BadVersion, 2, "E2");
        expectEqual(ErrorCode.SelfTest, 3, "E3");
        expectEqual(ErrorCode.Rct, 4, "E4");
        expectEqual(ErrorCode.Apt, 5, "E5");
        expectEqual(ErrorCode.Stuck, 6, "E6");
        expectEqual(ErrorCode.Overflow, 7, "E7");
        expectEqual(ErrorCode.Underrun, 8, "E8");
        expectEqual(ErrorCode.FifoTimeout, 9, "E9");
        expectEqual(CapId.RegBlock, 1, "REG_BLOCK id");
        expectEqual(CapId.DoorbellPage, 8, "doorbell id");
        expectEqual(ResetStatus.Done, 0, "reset done");
        expectEqual(ResetStatus.Busy, 1, "reset busy");
        expectEqual(ResetStatus.Failed, 2, "reset failed");
      }

      function checkHeader(device: TrngDevice): void {
        expectEqual(readAt(device, BarRegister.Magic), ZbarMagic, "ZBAR magic");
        expectEqual(readAt(device, BarRegister.Abi), ZbarAbi, "ZBAR ABI");
        expectEqual(readAt(device, BarRegister.DeviceId), DeviceIdWord, "DEVICE_ID");
        expectEqual(readAt(device, BarRegister.DeviceRev), DeviceRevWord, "DEVICE_REV");
        expectEqual(readAt(device, BarRegister.CapBitsLo), 0, "CAP_BITS_LO");
        expectEqual(readAt(device, BarRegister.CapBitsHi), 0, "CAP_BITS_HI");
        expectEqual(readAt(device, BarRegister.BarCount), BarCount, "BAR_COUNT");
        expectEqual(readAt(device, BarRegister.CapListOff), BarRegister.CapArea, "CAP_LIST_OFF");
        expectEqual(readAt(device, BarRegister.CapListLen), CapEntryBytes, "CAP_LIST_LEN");
        expectEqual(readAt(device, BarRegister.ResetStatus), ResetStatus.Done, "RESET_STATUS");
        const packed = (CapId.RegBlock | (CapVersion << 16) | (CapFlag.Required << 24)) >>> 0;
        expectEqual(readAt(device, BarRegister.CapArea), packed, "capability id");
        expectEqual(readAt(device, BarRegister.CapArea + WordBytes), RegBlockOffset, "capability offset");
        expectEqual(readAt(device, BarRegister.CapArea + WordBytes * 2), RegBlockSizeBytes, "capability length");
        expectClear(packed, CapFlag.UserMappable | CapFlag.Writeable | CapFlag.DoorbellPage, "user map flags");
        expectEqual(readAt(device, reg(TrngRegister.Magic)), ZrngMagic, "ZRNG magic");
        expectEqual(readAt(device, reg(TrngRegister.Version)), ZrngVersion, "ZRNG version");
        expectEqual(ZrngVersion >>> 16, 1, "ZRNG major");
        const caps = readAt(device, reg(TrngRegister.Caps));
        expectSet(caps, CapsBit.Data32 | CapsBit.Rct | CapsBit.Apt | CapsBit.Stuck | CapsBit.LevelIrq | CapsBit.Fifo, "CAPS");
        expectEqual((caps >>> CapsFifoDepthShift) & 0xff, FifoWords - 1, "CAPS fifo field");
        expectEqual(device.irqLine(), IrqLine, "device IRQ line");
        expectEqual(readAt(device, reg(TrngRegister.Control)), 0, "CONTROL reset");
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), 0, "FIFO reset");
        expectEqual(readAt(device, 0x40), 0, "header reserved");
        expectEqual(readAt(device, reg(TrngRegister.Error + WordBytes)), 0, "REG_BLOCK reserved");
      }

      function checkEmptyRead(device: TrngDevice): void {
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), 0, "level before poll");
        expectEqual(readAt(device, reg(TrngRegister.IrqStatus)), 0, "IRQ before poll");
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.None, "error before poll");
        expectEqual(readAt(device, reg(TrngRegister.Data)), 0, "empty DATA");
        expectSet(readAt(device, reg(TrngRegister.IrqStatus)), IrqBit.Underrun, "UNDERRUN");
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Underrun, "E8");
        expectEqual(readAt(device, reg(TrngRegister.SamplesDropped)), 1, "underrun drop count");
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), 0, "level after empty DATA");
        writeAt(device, reg(TrngRegister.Control), ControlBit.SoftReset);
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.None, "soft reset error");
        expectEqual(readAt(device, reg(TrngRegister.SamplesDropped)), 0, "soft reset drops");
        expectEqual(readAt(device, reg(TrngRegister.IrqStatus)), 0, "soft reset IRQ");
        expectEqual(readAt(device, reg(TrngRegister.Control)), 0, "SOFT_RESET reads as zero");
      }

      function checkStartupAccounting(source: ScriptedSource, device: TrngDevice): void {
        source.setMode("varied");
        device.pump();
        expectEqual(source.bytes(), 0, "pump while off");
        enable(device, false);
        const status = readAt(device, reg(TrngRegister.Status));
        expectSet(status, StatusBit.Ready | StatusBit.FifoFull, "ready full");
        expectClear(status, StatusBit.Busy | StatusBit.HealthFail | StatusBit.Error, "ready clean");
        expectSet(readAt(device, reg(TrngRegister.HealthStatus)), HealthBit.Healthy, "healthy");
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), FifoWords, "FIFO filled to depth");
        expectEqual(readAt(device, reg(TrngRegister.SamplesDropped)), 0, "startup did not drop");
        expectEqual(source.bytes(), StartupBytes + FifoWords * WordBytes, "startup bytes were consumed");
        const health = readAt(device, reg(TrngRegister.HealthCount));
        expectEqual(health, (StartupBytes + FifoWords * WordBytes) / HealthyBlockBytes, "health blocks");
        const first = readAt(device, reg(TrngRegister.Data));
        if (first === 0) {
          fail("first DATA word was zero");
        }
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), FifoWords - 1, "DATA pops one word");
        writeAt(device, reg(TrngRegister.Data), U32Max);
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), FifoWords - 1, "DATA write is ignored");
      }

      function checkOneWordSource(): void {
        const source = scripted();
        source.setMode("one");
        const device = createTrngDevice({ source: source.entropy, now: (): number => 0 });
        enable(device, false);
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), 1, "short source still enters the FIFO");
        expectEqual(readAt(device, reg(TrngRegister.HealthCount)), StartupBytes / HealthyBlockBytes, "startup blocks before the short burst");
        let steps = 0;
        while (readAt(device, reg(TrngRegister.FifoLevel)) < FifoWords) {
          device.pump();
          steps += 1;
          if (steps > FifoWords) {
            fail("a one-word source never filled the FIFO");
          }
        }
        expectEqual(steps, FifoWords - 1, "later beats keep filling");
        expectEqual(source.bytes(), StartupBytes + FifoWords * WordBytes, "short source has no lifetime cap");
      }

      function checkHostEntropy(): number {
        const device = createTrngDevice();
        enable(device, false);
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), FifoWords, "host FIFO depth");
        expectEqual(readAt(device, reg(TrngRegister.SamplesDropped)), 0, "host startup drops");
        const health = readAt(device, reg(TrngRegister.HealthCount));
        expectEqual(health, (StartupBytes + FifoWords * WordBytes) / HealthyBlockBytes, "host health blocks");
        const first = drain(device, FifoWords);
        if (distinct(first) < 8 || first.every((word: number): boolean => word === 0)) {
          fail("host entropy was degenerate");
        }
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), 0, "drained level");
        expectEqual(readAt(device, reg(TrngRegister.Data)), 0, "drained DATA");
        expectSet(readAt(device, reg(TrngRegister.IrqStatus)), IrqBit.Underrun, "drained UNDERRUN");
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Underrun, "drained E8");
        device.pump();
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), FifoWords, "refill after underrun");
        const second = drain(device, FifoWords);
        device.pump();
        const third = drain(device, FifoWords);
        if (sameWords(first, second) || sameWords(second, third)) {
          fail("refills repeated the same FIFO");
        }
        expectEqual(first.length + second.length + third.length, FifoWords * 3, "three full FIFOs");
        return health;
      }

      function checkOverflow(source: ScriptedSource): void {
        source.setMode("varied");
        const device = createTrngDevice({ source: source.entropy, now: (): number => 0 });
        enable(device, false);
        device.pump();
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), FifoWords, "overflow keeps the FIFO full");
        expectEqual(readAt(device, reg(TrngRegister.SamplesDropped)), FifoWords, "one full burst dropped");
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Overflow, "E7");
        expectSet(readAt(device, reg(TrngRegister.Status)), StatusBit.Ready | StatusBit.Error | StatusBit.FifoFull, "overflow stays ready");
        expectClear(readAt(device, reg(TrngRegister.Status)), StatusBit.HealthFail, "overflow is not a health fail");
        writeAt(device, reg(TrngRegister.IrqStatus), IrqBit.Overflow);
        expectClear(readAt(device, reg(TrngRegister.IrqStatus)), IrqBit.Overflow, "OVERFLOW W1C");
        device.pump();
        expectEqual(readAt(device, reg(TrngRegister.SamplesDropped)), FifoWords * 2, "second burst dropped");
        expectSet(readAt(device, reg(TrngRegister.IrqStatus)), IrqBit.Overflow, "OVERFLOW returned");
      }

      function checkLevelIrq(): void {
        const source = scripted();
        const device = createTrngDevice({ source: source.entropy, now: (): number => 0 });
        writeAt(device, reg(TrngRegister.IrqMask), IrqBit.Data);
        enable(device, false);
        if (device.lineAsserted()) {
          fail("line rose without IRQ_EN");
        }
        writeAt(device, reg(TrngRegister.Control), ControlBit.Enable | ControlBit.IrqEnable);
        if (!device.lineAsserted()) {
          fail("level line stayed low at the watermark");
        }
        expectSet(readAt(device, BarRegister.DeviceStatus), BarStatusBit.Ready | BarStatusBit.IrqPending, "header IRQ");
        drain(device, FifoWords - WatermarkWords);
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), WatermarkWords, "still at watermark");
        writeAt(device, reg(TrngRegister.IrqStatus), IrqBit.Data);
        expectSet(readAt(device, reg(TrngRegister.IrqStatus)), IrqBit.Data, "DATA re-latched at watermark");
        if (!device.lineAsserted()) {
          fail("line fell while FIFO was still at the watermark");
        }
        drain(device, 1);
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), WatermarkWords - 1, "below watermark");
        expectSet(readAt(device, reg(TrngRegister.IrqStatus)), IrqBit.Data, "DATA stays until W1C");
        writeAt(device, reg(TrngRegister.IrqStatus), IrqBit.Data);
        expectClear(readAt(device, reg(TrngRegister.IrqStatus)), IrqBit.Data, "DATA cleared below watermark");
        if (device.lineAsserted()) {
          fail("level line stayed high after the source was cleared");
        }
        device.pump();
        expectSet(readAt(device, reg(TrngRegister.IrqStatus)), IrqBit.Data, "DATA re-asserted");
        if (!device.lineAsserted()) {
          fail("level line did not re-assert");
        }
        writeAt(device, reg(TrngRegister.IrqMask), 0);
        if (device.lineAsserted()) {
          fail("line stayed high with an empty mask");
        }
      }

      function checkHealthLock(source: ScriptedSource): void {
        source.setMode("rct");
        const device = createTrngDevice({ source: source.entropy, now: (): number => 0 });
        enable(device, true);
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), 0, "RCT bytes were not queued");
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Rct, "E4");
        expectSet(readAt(device, reg(TrngRegister.HealthStatus)), HealthBit.RctFail | HealthBit.StartupFail, "RCT startup");
        expectClear(readAt(device, reg(TrngRegister.HealthStatus)), HealthBit.Healthy | HealthBit.Warmup, "RCT not healthy");
        expectSet(readAt(device, reg(TrngRegister.Status)), StatusBit.HealthFail, "RCT status");
        expectClear(readAt(device, reg(TrngRegister.Status)), StatusBit.Ready | StatusBit.Busy, "RCT not ready");
        writeAt(device, reg(TrngRegister.Control), ControlBit.Enable | ControlBit.SoftReset | ControlBit.IrqEnable);
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Rct, "SOFT_RESET ignored while enabled");
        writeAt(device, reg(TrngRegister.Control), 0);
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Rct, "disable does not clear health");
        expectClear(readAt(device, reg(TrngRegister.Control)), ControlBit.Enable, "disabled");
        writeAt(device, reg(TrngRegister.Control), ControlBit.SoftReset);
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.None, "SOFT_RESET cleared E4");
        source.setMode("varied");
        enable(device, false);
        expectSet(readAt(device, reg(TrngRegister.Status)), StatusBit.Ready, "recovered");
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), FifoWords, "recovered FIFO");
      }

      function checkApt(): void {
        const source = scripted();
        source.setMode("apt");
        const device = createTrngDevice({ source: source.entropy, now: (): number => 0 });
        enable(device, false);
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Apt, "E5");
        expectSet(readAt(device, reg(TrngRegister.HealthStatus)), HealthBit.AptFail | HealthBit.StartupFail, "APT startup");
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), 0, "APT bytes were not queued");
      }

      function checkStuck(): void {
        const stalled = scripted();
        stalled.setMode("stall");
        const cold = createTrngDevice({ source: stalled.entropy, now: (): number => 0 });
        enable(cold, false);
        expectSet(readAt(cold, reg(TrngRegister.Status)), StatusBit.Busy, "waiting for startup");
        expectSet(readAt(cold, reg(TrngRegister.HealthStatus)), HealthBit.Warmup, "warmup");
        cold.advance(StuckMs - 1);
        expectClear(readAt(cold, reg(TrngRegister.Status)), StatusBit.Stuck, "99 ms is not stuck");
        cold.advance(1);
        expectSet(readAt(cold, reg(TrngRegister.Status)), StatusBit.Stuck | StatusBit.HealthFail, "100 ms stuck");
        expectSet(readAt(cold, reg(TrngRegister.HealthStatus)), HealthBit.Stuck | HealthBit.StartupFail, "startup stuck");
        expectEqual(readAt(cold, reg(TrngRegister.Error)), ErrorCode.Stuck, "E6");
        expectClear(readAt(cold, reg(TrngRegister.Status)), StatusBit.Ready, "stuck is not ready");

        const flowing = scripted();
        const warm = createTrngDevice({ source: flowing.entropy, now: (): number => 0 });
        enable(warm, false);
        flowing.setMode("stall");
        warm.advance(StuckMs);
        expectClear(readAt(warm, reg(TrngRegister.Status)), StatusBit.Stuck, "full FIFO is not stuck");
        drain(warm, 1);
        warm.advance(StuckMs);
        expectSet(readAt(warm, reg(TrngRegister.Status)), StatusBit.Stuck | StatusBit.HealthFail, "stuck after a free slot");
        expectClear(readAt(warm, reg(TrngRegister.HealthStatus)), HealthBit.StartupFail, "runtime stuck is not startup");
        expectEqual(readAt(warm, reg(TrngRegister.Error)), ErrorCode.Stuck, "runtime E6");
      }

      function checkErrorPriority(source: ScriptedSource): void {
        source.setMode("varied");
        const device = createTrngDevice({ source: source.entropy, now: (): number => 0 });
        enable(device, false);
        device.pump();
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Overflow, "warning first");
        source.setMode("rct");
        device.pump();
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Rct, "health replaces overflow");
        expectSet(readAt(device, reg(TrngRegister.Status)), StatusBit.HealthFail, "priority fail");
        expectClear(readAt(device, reg(TrngRegister.Status)), StatusBit.Ready, "priority not ready");
        const queued = readAt(device, reg(TrngRegister.FifoLevel));
        if (queued === 0) {
          fail("health fail discarded words already in the FIFO");
        }
        drain(device, queued);
        expectEqual(readAt(device, reg(TrngRegister.Data)), 0, "later empty DATA");
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.Rct, "underrun does not replace RCT");
      }

      function checkBus(device: TrngDevice): void {
        enable(device, false);
        const level = readAt(device, reg(TrngRegister.FifoLevel));
        expectFault(device.read(1, MmioBits), MmioFault.Misaligned, "misaligned");
        expectFault(device.read(0, 16), MmioFault.Width, "16-bit");
        expectFault(device.read(0, 8), MmioFault.Width, "8-bit");
        expectFault(device.read(0, 64), MmioFault.Width, "64-bit");
        expectFault(device.read(BarSizeBytes, MmioBits), MmioFault.OutOfRange, "past BAR");
        expectFault(device.read(-4, MmioBits), MmioFault.OutOfRange, "negative");
        expectSet(readAt(device, BarRegister.Error), BarErrorBit.Bus, "BUS_ERROR");
        expectClear(readAt(device, BarRegister.Error), BarErrorBit.Unimplemented | BarErrorBit.Dma, "not unimplemented");
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), level, "fault did not pop");
        writeAt(device, BarRegister.Error, BarErrorBit.Bus);
        expectEqual(readAt(device, BarRegister.Error), 0, "BUS_ERROR W1C");
        writeAt(device, reg(TrngRegister.Magic), U32Max);
        expectEqual(readAt(device, reg(TrngRegister.Magic)), ZrngMagic, "MAGIC write ignored");
        const reserved = reg(TrngRegister.Error + WordBytes);
        writeAt(device, reserved, U32Max);
        expectEqual(readAt(device, reserved), 0, "reserved write ignored");
        expectClear(readAt(device, BarRegister.Error), BarErrorBit.Unimplemented, "reserved is not unimplemented");
        expectThrow((): void => {
          device.advance(-1);
        }, "negative time");
        expectThrow((): void => {
          device.write(0, MmioBits, -1);
        }, "negative data");
        expectThrow((): void => {
          device.write(0, MmioBits, U32Max + 1);
        }, "wide data");
      }

      function checkPlatformReset(device: TrngDevice): void {
        enable(device, true);
        writeAt(device, BarRegister.ResetCtrl, ResetCtrlBit.Trigger);
        expectEqual(readAt(device, BarRegister.ResetStatus), ResetStatus.Done, "platform reset done");
        expectEqual(readAt(device, reg(TrngRegister.Control)), 0, "platform reset control");
        expectEqual(readAt(device, reg(TrngRegister.FifoLevel)), 0, "platform reset FIFO");
        expectEqual(readAt(device, reg(TrngRegister.Error)), ErrorCode.None, "platform reset error");
        expectEqual(readAt(device, reg(TrngRegister.Magic)), ZrngMagic, "magic survives reset");
        if (device.lineAsserted()) {
          fail("line stayed high across platform reset");
        }
      }

      /**
       * 跑完整份自检。
       * 任一用例失败就抛出英文错误，调用方把这句话写进记录。
       */
      export function runEntropySelfCheck(): EntropyCheckReport {
        const cases: string[] = [];
        const mark = (name: string): void => {
          cases.push(name);
        };

        mark("contract");
        checkContractNumbers();

        const header = createTrngDevice({ now: (): number => 0 });
        mark("header");
        checkHeader(header);

        mark("empty-read");
        checkEmptyRead(header);

        const startup = scripted();
        const startupDevice = createTrngDevice({ source: startup.entropy, now: (): number => 0 });
        mark("startup");
        checkStartupAccounting(startup, startupDevice);

        mark("one-word-source");
        checkOneWordSource();

        mark("host-entropy");
        const healthCount = checkHostEntropy();

        const overflow = scripted();
        mark("overflow");
        checkOverflow(overflow);

        mark("level-irq");
        checkLevelIrq();

        const health = scripted();
        mark("health-lock");
        checkHealthLock(health);

        mark("apt");
        checkApt();

        mark("stuck");
        checkStuck();

        const priority = scripted();
        mark("error-priority");
        checkErrorPriority(priority);

        const bus = createTrngDevice({ now: (): number => 0 });
        mark("bus");
        checkBus(bus);

        const resetSource = scripted();
        const resetDevice = createTrngDevice({ source: resetSource.entropy, now: (): number => 0 });
        mark("platform-reset");
        checkPlatformReset(resetDevice);

        return {
          cases,
          fifoWords: FifoWords,
          healthCount,
          sampleWords: FifoWords * 3,
          magic: `0x${ZrngMagic.toString(16)}`,
        };
      }
    }
  }
}
