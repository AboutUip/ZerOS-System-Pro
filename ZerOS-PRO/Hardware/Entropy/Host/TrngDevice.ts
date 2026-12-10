/**
 * @module ZerOS.Hardware.Entropy.TrngDevice
 * @description ZRNG1 参考 TRNG 的寄存器与 FIFO
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 上电复位后实现 BAR0：第 0 页是 ZBAR1，`0x1000` 起是 ZRNG1。
 * 宿主节拍只把原始字放进 64 字 FIFO。健康失败就停止填充并锁存。
 * 不做 ChaCha20，不做熵池，不接 CPU 查询字段 20，也不坐上主板。
 * 采样不在 DATA 读里面补字，否则空 FIFO 永远报不出来。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. createTrngDevice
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
import { ZerOS as EntropyRoot } from "./HostEntropy";
import { ZerOS as GateHostRoot } from "./HealthGate";
import type { ZerOS as MmioRoot } from "../Structure/MmioResult";
import type { ZerOS as DeviceRoot } from "../Structure/TrngDevice";
import type { ZerOS as SourceRoot } from "../Structure/RawEntropy";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Entropy {
      const BarSizeBytes = ConfigRoot.Hardware.Entropy.BarSizeBytes;
      const RegBlockOffset = ConfigRoot.Hardware.Entropy.RegBlockOffset;
      const RegBlockSizeBytes = ConfigRoot.Hardware.Entropy.RegBlockSizeBytes;
      const FifoWords = ConfigRoot.Hardware.Entropy.FifoWords;
      const WatermarkWords = ConfigRoot.Hardware.Entropy.WatermarkWords;
      const WordBytes = ConfigRoot.Hardware.Entropy.WordBytes;
      const MmioBits = ConfigRoot.Hardware.Entropy.MmioBits;
      const IrqLine = ConfigRoot.Hardware.Entropy.IrqLine;
      const BarCount = ConfigRoot.Hardware.Entropy.BarCount;
      const CapEntryBytes = ConfigRoot.Hardware.Entropy.CapEntryBytes;
      const CapVersion = ConfigRoot.Hardware.Entropy.CapVersion;
      const U32Max = ConfigRoot.Hardware.Entropy.U32Max;
      const StartupBytes = ConfigRoot.Hardware.Entropy.StartupBytes;
      const StuckMs = ConfigRoot.Hardware.Entropy.StuckMs;
      const HealthyBlockBytes = ConfigRoot.Hardware.Entropy.HealthyBlockBytes;
      const ZrngMagic = ConfigRoot.Hardware.Entropy.ZrngMagic;
      const ZrngVersion = ConfigRoot.Hardware.Entropy.ZrngVersion;
      const ZbarMagic = ConfigRoot.Hardware.Entropy.ZbarMagic;
      const ZbarAbi = ConfigRoot.Hardware.Entropy.ZbarAbi;
      const DeviceIdWord = ConfigRoot.Hardware.Entropy.DeviceIdWord;
      const DeviceRevWord = ConfigRoot.Hardware.Entropy.DeviceRevWord;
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
      const DevicePhase = BitRoot.Hardware.Entropy.DevicePhase;
      type DevicePhaseCode = BitRoot.Hardware.Entropy.DevicePhaseCode;
      type ErrorCodeValue = BitRoot.Hardware.Entropy.ErrorCodeValue;
      const MmioFault = FaultRoot.Hardware.Entropy.MmioFault;
      const HostEntropy = EntropyRoot.Hardware.Entropy.HostEntropy;
      const createHealthGate = GateHostRoot.Hardware.Entropy.createHealthGate;
      const devicePrefix = "[ZerOS.Hardware.Entropy.TrngDevice]";

      type MmioResult = MmioRoot.Hardware.Entropy.MmioResult;
      type TrngOptions = DeviceRoot.Hardware.Entropy.TrngOptions;
      type RawEntropy = SourceRoot.Hardware.Entropy.RawEntropy;

      const IrqKnown = IrqBit.Data | IrqBit.HealthFail | IrqBit.Stuck | IrqBit.Overflow | IrqBit.Underrun;
      const BarErrorMask = BarErrorBit.Unimplemented | BarErrorBit.Bus | BarErrorBit.Dma;
      const HeaderLimit = BarRegister.Error;

      /* ------------------------------------------------------------------ */
      /* 2. 设备                                                             */
      /* ------------------------------------------------------------------ */

      /**
       * 上电复位的一块 trng0。
       * 复位后 ENABLE 为 0，FIFO 为空。写 ENABLE 并通过 1024 字节自检后，DATA 才弹出宿主熵。
       * 尺寸和健康截止以 Config 为准，自检再核对它们没有偏离 MachineSpec / ADR-014。
       */
      export function createTrngDevice(options?: TrngOptions): DeviceRoot.Hardware.Entropy.TrngDevice {
        const source: RawEntropy = options?.source ?? HostEntropy;
        const now = options?.now ?? ((): number => Date.now());
        const fifo = new Uint32Array(FifoWords);
        const healthGate = createHealthGate();

        let head = 0;
        let level = 0;
        let phase: DevicePhaseCode = DevicePhase.Off;
        let enabled = false;
        let irqEnabled = false;
        let errorCode: ErrorCodeValue = ErrorCode.None;
        let irqStatus = 0;
        let irqMask = 0;
        let barError = 0;
        let healthCount = 0;
        let dropped = 0;
        let budget = 0;
        let startupAccepted = 0;
        let rctFail = false;
        let aptFail = false;
        let stuck = false;
        let startupFail = false;
        let lineHigh = false;
        let shifted = 0;
        let lastSampleAt = 0;

        function current(): number {
          return now() + shifted;
        }

        function satAdd(value: number, add: number): number {
          const sum = value + add;
          if (sum >= U32Max) {
            return U32Max;
          }
          return sum;
        }

        function syncLine(): void {
          /* 掩码位为 1 才允许对应原因把电平线拉高。复位后掩码是 0，线保持低。 */
          const armed = (irqStatus & irqMask) !== 0;
          lineHigh = irqEnabled && armed;
        }

        function relatch(): void {
          /* 水位和健康失败是持续条件。W1C 清掉之后，条件还在就立刻再置。 */
          if (level >= WatermarkWords) {
            irqStatus |= IrqBit.Data;
          }
          if (phase === DevicePhase.Failed) {
            irqStatus |= IrqBit.HealthFail;
          }
          if (stuck) {
            irqStatus |= IrqBit.Stuck;
          }
        }

        function emptyFifo(): void {
          head = 0;
          level = 0;
          fifo.fill(0);
        }

        function clearDevice(): void {
          /* SOFT_RESET 和头页 RESET_CTRL 都回到 OFF。健康锁存、计数、ERROR 一起清。 */
          emptyFifo();
          phase = DevicePhase.Off;
          enabled = false;
          irqEnabled = false;
          errorCode = ErrorCode.None;
          irqStatus = 0;
          irqMask = 0;
          healthCount = 0;
          dropped = 0;
          budget = 0;
          startupAccepted = 0;
          rctFail = false;
          aptFail = false;
          stuck = false;
          startupFail = false;
          lineHigh = false;
          lastSampleAt = current();
          healthGate.reset();
          syncLine();
        }

        function stickError(code: ErrorCodeValue): void {
          const hard = (value: number): boolean => value === ErrorCode.SelfTest
            || value === ErrorCode.Rct
            || value === ErrorCode.Apt
            || value === ErrorCode.Stuck;
          if (errorCode === ErrorCode.None || (hard(code) && !hard(errorCode))) {
            errorCode = code;
          }
        }

        function latchByte(code: ErrorCodeValue): void {
          const duringStartup = phase === DevicePhase.Warmup;
          if (code === ErrorCode.Rct) {
            rctFail = true;
          }
          if (code === ErrorCode.Apt) {
            aptFail = true;
          }
          if (duringStartup) {
            startupFail = true;
          }
          phase = DevicePhase.Failed;
          stickError(code);
          irqStatus |= IrqBit.HealthFail;
          syncLine();
        }

        function latchStuck(): void {
          const duringStartup = phase === DevicePhase.Warmup;
          stuck = true;
          if (duringStartup) {
            startupFail = true;
          }
          phase = DevicePhase.Failed;
          stickError(ErrorCode.Stuck);
          irqStatus |= IrqBit.Stuck | IrqBit.HealthFail;
          syncLine();
        }

        function noteOverflow(): void {
          dropped = satAdd(dropped, 1);
          irqStatus |= IrqBit.Overflow;
          stickError(ErrorCode.Overflow);
          syncLine();
        }

        function noteUnderrun(): void {
          dropped = satAdd(dropped, 1);
          irqStatus |= IrqBit.Underrun;
          stickError(ErrorCode.Underrun);
          syncLine();
        }

        function acceptWord(): void {
          /* 只有进了自检窗口或 FIFO 的字才计入健康块。满后丢掉的字不计。 */
          budget += WordBytes;
          while (budget >= HealthyBlockBytes) {
            budget -= HealthyBlockBytes;
            healthCount = satAdd(healthCount, 1);
          }
        }

        function wordHealthy(word: number): boolean {
          const bytes = [
            word & 0xff,
            (word >>> 8) & 0xff,
            (word >>> 16) & 0xff,
            (word >>> 24) & 0xff,
          ];
          for (const byte of bytes) {
            const code = healthGate.push(byte);
            if (code !== ErrorCode.None) {
              latchByte(code);
              return false;
            }
          }
          return true;
        }

        function pushWord(word: number): void {
          const slot = (head + level) % FifoWords;
          fifo[slot] = word >>> 0;
          level += 1;
          if (level >= WatermarkWords) {
            irqStatus |= IrqBit.Data;
          }
        }

        function pull(count: number): Uint32Array {
          if (count === 0) {
            return new Uint32Array(0);
          }
          const words = new Uint32Array(count);
          const got = source.pull(words);
          if (!Number.isInteger(got) || got < 0 || got > count) {
            throw new Error(`${devicePrefix} entropy source returned a bad count`);
          }
          if (got === 0) {
            return new Uint32Array(0);
          }
          /* 只要源给出新字，stuck 计时就从这一拍重新算。 */
          lastSampleAt = current();
          return words.subarray(0, got);
        }

        function take(words: Uint32Array, index: number): number {
          const word = words[index];
          if (word === undefined) {
            throw new Error(`${devicePrefix} entropy word is missing`);
          }
          return word;
        }

        function runStartup(): void {
          /* 自检字节只过健康门，不进 FIFO。源暂时没字就停在 WARMUP，等下一拍。 */
          let pulls = 0;
          while (phase === DevicePhase.Warmup && startupAccepted < StartupBytes) {
            pulls += 1;
            if (pulls > StartupBytes) {
              throw new Error(`${devicePrefix} startup did not advance`);
            }
            const remaining = (StartupBytes - startupAccepted) / WordBytes;
            const ask = remaining < FifoWords ? remaining : FifoWords;
            const words = pull(ask);
            if (words.length === 0) {
              return;
            }
            for (let index = 0; index < words.length; index += 1) {
              const word = take(words, index);
              if (!wordHealthy(word)) {
                return;
              }
              acceptWord();
              startupAccepted += WordBytes;
            }
          }
          if (phase === DevicePhase.Warmup && startupAccepted >= StartupBytes) {
            phase = DevicePhase.Ready;
          }
        }

        function runBurst(): void {
          /*
           * 一拍要一整条 FIFO 的新字，不是一个很小的上限。
           * 源这一拍少给就少收，下一拍再要。FIFO 已满的新字丢掉，不反压源。
           */
          const words = pull(FifoWords);
          for (let index = 0; index < words.length; index += 1) {
            const word = take(words, index);
            if (!wordHealthy(word)) {
              return;
            }
            if (level === FifoWords) {
              noteOverflow();
              continue;
            }
            acceptWord();
            pushWord(word);
          }
        }

        function produce(): void {
          if (!enabled || phase === DevicePhase.Failed || phase === DevicePhase.Off) {
            return;
          }
          if (phase === DevicePhase.Warmup) {
            runStartup();
          }
          if (phase === DevicePhase.Ready) {
            runBurst();
          }
          syncLine();
        }

        function checkStuck(): void {
          /* FIFO 已满时不叫 stuck：源的字会被丢掉，但并不是没有新字。 */
          if (!enabled || phase === DevicePhase.Off || phase === DevicePhase.Failed || level === FifoWords) {
            return;
          }
          if (current() - lastSampleAt < StuckMs) {
            return;
          }
          latchStuck();
        }

        function enterOff(): void {
          emptyFifo();
          if (phase === DevicePhase.Failed) {
            return;
          }
          phase = DevicePhase.Off;
          startupAccepted = 0;
          healthGate.reset();
        }

        function beginWarmup(): void {
          phase = DevicePhase.Warmup;
          startupAccepted = 0;
          healthGate.reset();
          produce();
        }

        function writeControl(value: number): void {
          const wantEnable = (value & ControlBit.Enable) !== 0;
          const wantIrq = (value & ControlBit.IrqEnable) !== 0;
          const wantReset = (value & ControlBit.SoftReset) !== 0;
          /* 复位只看写之前的 ENABLE。同一笔写里带着 ENABLE=0 也不能趁机清掉锁存。 */
          if (wantReset && !enabled) {
            clearDevice();
          }
          irqEnabled = wantIrq;
          if (!wantEnable) {
            enabled = false;
            enterOff();
            syncLine();
            return;
          }
          const start = !enabled || phase === DevicePhase.Off;
          enabled = true;
          if (phase === DevicePhase.Failed) {
            syncLine();
            return;
          }
          if (start) {
            beginWarmup();
          }
          syncLine();
        }

        function writeIrqStatus(value: number): void {
          const clearing = value & IrqKnown;
          irqStatus = (irqStatus & (~clearing >>> 0)) >>> 0;
          relatch();
          syncLine();
        }

        function statusWord(): number {
          let value = 0;
          if (phase === DevicePhase.Ready) {
            value |= StatusBit.Ready;
          }
          if (phase === DevicePhase.Warmup) {
            value |= StatusBit.Busy;
          }
          if (phase === DevicePhase.Failed) {
            value |= StatusBit.HealthFail;
          }
          if (stuck) {
            value |= StatusBit.Stuck;
          }
          if (level === FifoWords) {
            value |= StatusBit.FifoFull;
          }
          if (errorCode !== ErrorCode.None) {
            value |= StatusBit.Error;
          }
          return value;
        }

        function healthWord(): number {
          let value = 0;
          if (rctFail) {
            value |= HealthBit.RctFail;
          }
          if (aptFail) {
            value |= HealthBit.AptFail;
          }
          if (stuck) {
            value |= HealthBit.Stuck;
          }
          if (startupFail) {
            value |= HealthBit.StartupFail;
          }
          if (phase === DevicePhase.Warmup) {
            value |= HealthBit.Warmup;
          }
          if (phase === DevicePhase.Ready) {
            value |= HealthBit.Healthy;
          }
          return value;
        }

        function capsWord(): number {
          return (CapsBit.Data32
            | CapsBit.Rct
            | CapsBit.Apt
            | CapsBit.Stuck
            | CapsBit.LevelIrq
            | CapsBit.Fifo
            | ((FifoWords - 1) << CapsFifoDepthShift)) >>> 0;
        }

        function controlWord(): number {
          let value = 0;
          if (enabled) {
            value |= ControlBit.Enable;
          }
          if (irqEnabled) {
            value |= ControlBit.IrqEnable;
          }
          return value;
        }

        function deviceStatusWord(): number {
          let value = 0;
          if (phase === DevicePhase.Ready) {
            value |= BarStatusBit.Ready;
          }
          if (lineHigh) {
            value |= BarStatusBit.IrqPending;
          }
          return value;
        }

        function capWord(offset: number): number | null {
          if (offset < BarRegister.CapArea || offset >= BarRegister.CapArea + CapEntryBytes) {
            return null;
          }
          const index = (offset - BarRegister.CapArea) / WordBytes;
          /* 唯一的能力项：必需的 REG_BLOCK，不给用户映射，没有门铃。 */
          if (index === 0) {
            return (CapId.RegBlock | (CapVersion << 16) | (CapFlag.Required << 24)) >>> 0;
          }
          if (index === 1) {
            return RegBlockOffset;
          }
          if (index === 2) {
            return RegBlockSizeBytes;
          }
          return null;
        }

        function readData(): number {
          if (level === 0) {
            noteUnderrun();
            return 0;
          }
          const word = fifo[head];
          if (word === undefined) {
            throw new Error(`${devicePrefix} FIFO slot is missing`);
          }
          head = (head + 1) % FifoWords;
          level -= 1;
          return word;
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
            /* 能力位图没有分配给 TRNG 的位。发现寄存器块走能力链表。 */
            return 0;
          }
          if (offset === BarRegister.BarCount) {
            return BarCount;
          }
          if (offset === BarRegister.CapListOff) {
            return BarRegister.CapArea;
          }
          if (offset === BarRegister.CapListLen) {
            return CapEntryBytes;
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

        function readTrng(relative: number): number {
          if (relative === TrngRegister.Magic) {
            return ZrngMagic;
          }
          if (relative === TrngRegister.Version) {
            return ZrngVersion;
          }
          if (relative === TrngRegister.Caps) {
            return capsWord();
          }
          if (relative === TrngRegister.Control) {
            return controlWord();
          }
          if (relative === TrngRegister.Status) {
            return statusWord();
          }
          if (relative === TrngRegister.IrqStatus) {
            return irqStatus & IrqKnown;
          }
          if (relative === TrngRegister.IrqMask) {
            return irqMask & IrqKnown;
          }
          if (relative === TrngRegister.FifoLevel) {
            return level;
          }
          if (relative === TrngRegister.Data) {
            return readData();
          }
          if (relative === TrngRegister.HealthStatus) {
            return healthWord();
          }
          if (relative === TrngRegister.HealthCount) {
            return healthCount;
          }
          if (relative === TrngRegister.SamplesDropped) {
            return dropped;
          }
          if (relative === TrngRegister.Error) {
            return errorCode;
          }
          return 0;
        }

        function writeHeader(offset: number, value: number): void {
          if (offset === BarRegister.ResetCtrl) {
            if ((value & ResetCtrlBit.Trigger) !== 0) {
              clearDevice();
            }
            return;
          }
          if (offset === BarRegister.Error) {
            const clearing = value & BarErrorMask;
            barError = (barError & (~clearing >>> 0)) >>> 0;
            return;
          }
          /* 其余头寄存器只读。能力项和保留区写了也忽略，不当成未实现寄存器。 */
        }

        function writeTrng(relative: number, value: number): void {
          if (relative === TrngRegister.Control) {
            writeControl(value);
            return;
          }
          if (relative === TrngRegister.IrqStatus) {
            writeIrqStatus(value);
            return;
          }
          if (relative === TrngRegister.IrqMask) {
            irqMask = value & IrqKnown;
            syncLine();
          }
        }

        function fault(kind: FaultRoot.Hardware.Entropy.MmioFaultCode): MmioResult {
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
            if (offset <= HeaderLimit || capWord(offset) !== null) {
              return readHeader(offset);
            }
            return 0;
          }
          return readTrng(offset - RegBlockOffset);
        }

        function performWrite(offset: number, value: number): void {
          if (offset < RegBlockOffset) {
            if (offset <= HeaderLimit) {
              writeHeader(offset, value);
            }
            return;
          }
          const relative = offset - RegBlockOffset;
          if (relative < RegBlockSizeBytes) {
            writeTrng(relative, value);
          }
        }

        clearDevice();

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
          pump(): void {
            produce();
          },
          advance(milliseconds: number): void {
            if (!Number.isInteger(milliseconds) || milliseconds < 0) {
              throw new Error(`${devicePrefix} time step is negative or not an integer`);
            }
            shifted += milliseconds;
            produce();
            checkStuck();
            syncLine();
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
