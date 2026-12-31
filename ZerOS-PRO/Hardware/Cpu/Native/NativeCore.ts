/**
 * @module ZerOS.Hardware.Cpu.NativeCore
 * @description 在一颗核心的线性位元上跑原生指令
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 指令字节先经这颗核心写入，再读回来执行。
 * 0F 3F 的监督、保持位和系统调用在这里直接完成，不编成 ZAP 指令。
 * 不替换这颗核心上的 ZAP 寄存器。普通停机后核心停止。系统调用期间核心保持执行中。
 * trng0 的 8192 字节不进页缓存。ZDMA2 和 ZIOMMU2 的窗口同样不进页缓存。32 位访问交给设备寄存器，ZIRQ 窗口仍按原来的解码。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 访存
 *   3. 执行
 */

/* -------------------------------------------------------------------------- */
/**
 * @module ZerOS.Hardware.Cpu.NativeCore
 * @description 在一颗核心的线性位元上跑原生指令
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 指令字节先经这颗核心写入，再读回来执行。
 * 0F 3F 的监督、保持位和系统调用在这里直接完成，不编成 ZAP 指令。
 * 不替换这颗核心上的 ZAP 寄存器。普通停机后核心停止。系统调用期间核心保持执行中。
 * trng0 的 8192 字节不进页缓存。ZDMA2 和 ZIOMMU2 的窗口同样不进页缓存。32 位访问交给设备寄存器，ZIRQ 窗口仍按原来的解码。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 访存
 *   3. 执行
 */
/* -------------------------------------------------------------------------- */

import { ZerOS as CheckedEntryRoot } from "../Structure/CheckedEntry";
import { ZerOS as ConfigRoot } from "../Config/CpuConfig";
import { ZerOS as MailboxRoot } from "../../Motherboard/Host/Mailbox";
import { ZerOS as EscapeRoot } from "../Enum/NativeEscape";
import { ZerOS as RegisterRoot } from "../Enum/NativeRegister";
import { ZerOS as CompatRoot } from "../Structure/CompatFrame";
import { ZerOS as NativeRoot } from "../Native/NativeRun";
import { ZerOS as NativeMoveRoot } from "./NativeMove";
import { ZerOS as TrngGateRoot } from "../Native/TrngGate";
import { ZerOS as ClkGateRoot } from "../Native/ClkGate";
import { ZerOS as DmaGateRoot } from "../Native/DmaGate";
import { ZerOS as Zxd2GateRoot } from "../Native/Zxd2Gate";
import { ZerOS as IommuGateRoot } from "../Native/IommuGate";
import { ZerOS as SmpLockRoot } from "../Native/SmpLockPage";
import { ZerOS as InputRingRoot } from "../../Input/Host/InputRingPage";
import { ZerOS as InputLayoutRoot } from "../../Input/Config/InputWireLayout";
import { ZerOS as IrqStackWitnessRoot } from "../Native/IrqStackWitness";
import { ZerOS as OpcodeRoot } from "../../Motherboard/Enum/MemoryOpcode";
import { ZerOS as RuntimeRoot } from "../Bootstrap/CpuRuntime";
import { ZerOS as CpuIrqRoot } from "../Bootstrap/CpuIrq";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";
import { ZerOS as MetricRoot } from "../../Motherboard/Host/MetricPage";
import { ZerOS as BringupRoot } from "../../Machine/TrapCtl.generated";
import { ZerOS as ApBootRoot } from "../../Machine/ApBoot.generated";
import { ZerOS as MachineRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as TrngConfigRoot } from "../../Entropy/Config/EntropyConfig";
import { ZerOS as ClockConfigRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as DmaConfigRoot } from "../../Dma/Config/DmaWindow";
import { ZerOS as IommuConfigRoot } from "../../Iommu/Config/IommuWindow";
import { ZerOS as Zxd2ConfigRoot } from "../../Expansion/Config/Zxd2Config";
import type { ZerOS as StateRoot } from "../Structure/NativeState";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const checkedEntry = CheckedEntryRoot.Hardware.Cpu.checkedEntry;
      const RelocateDataFloor = ConfigRoot.Hardware.Cpu.Config.RelocateDataFloor;
      const RelocateSlotBits = ConfigRoot.Hardware.Cpu.Config.RelocateSlotBits;
      const MapEndBits = ConfigRoot.Hardware.Cpu.Config.MapEndBits;
      const Machine = MachineRoot.Hardware.Machine;
      const CoreSlots = Machine.CoreCount;
      const gateFloorOctet = Math.min(
        TrngConfigRoot.Hardware.Entropy.BarBaseBytes,
        ClockConfigRoot.Hardware.Clock.BarBaseBytes,
        DmaConfigRoot.Hardware.Dma.BarBaseBytes,
        IommuConfigRoot.Hardware.Iommu.BarBaseBytes,
        Zxd2ConfigRoot.Hardware.Expansion.BarBaseBytes,
      );
      const gateCeilOctet = Math.max(
        TrngConfigRoot.Hardware.Entropy.BarBaseBytes + TrngConfigRoot.Hardware.Entropy.BarSizeBytes,
        ClockConfigRoot.Hardware.Clock.BarBaseBytes + ClockConfigRoot.Hardware.Clock.BarSizeBytes,
        DmaConfigRoot.Hardware.Dma.BarBaseBytes + DmaConfigRoot.Hardware.Dma.BarSizeBytes,
        IommuConfigRoot.Hardware.Iommu.BarBaseBytes + IommuConfigRoot.Hardware.Iommu.BarSizeBytes,
        Zxd2ConfigRoot.Hardware.Expansion.BarBaseBytes + Zxd2ConfigRoot.Hardware.Expansion.BarSizeBytes,
      );
      const gateFloorBit = gateFloorOctet * 8;
      const NativeRax = RegisterRoot.Hardware.Cpu.NativeRax;
      const encodeCompatFrame = CompatRoot.Hardware.Cpu.encodeCompatFrame;
      const applyCompatFrame = CompatRoot.Hardware.Cpu.applyCompatFrame;
      const MailboxSpanBytes = MailboxRoot.Hardware.Motherboard.MailboxSpanBytes;
      const stepNative = NativeRoot.Hardware.Cpu.stepNative;
      const runNativeFast = NativeRoot.Hardware.Cpu.runNativeFast;
      const isNativeMiss = NativeRoot.Hardware.Cpu.isNativeMiss;
      const nativeMiss = NativeRoot.Hardware.Cpu.nativeMiss;
      const nativeFaultDetail = NativeRoot.Hardware.Cpu.nativeFaultDetail;
      const traceEnabled = TracePageRoot.Hardware.Diagnostics.traceEnabled;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const traceSpanEvent = TracePageRoot.Hardware.Diagnostics.traceSpanEvent;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const traceParent = RuntimeRoot.Hardware.Cpu.traceParent;
      /** B1 原生采样累计：每 1024 条记一条，不逐条写。 */
      let nativeTraceCarry = 0;
      const NativeInsnStride = 16384;

      /**
       * 从本核心私有缓冲收集连续标量字节：按块增长，只按实际找到的字节分配，
       * 不再设全局标量个数的固定门槛。任一字节缺失返回 null，交给主板补读。
       */
      function recallContiguousSpan(
        recall: (index: number) => number | undefined,
        start: number,
        octets: number,
      ): Uint8Array | null {
        const chunks: Uint8Array[] = [];
        let collected = 0;
        while (collected < octets) {
          const room = octets - collected;
          const take = room < 65536 ? room : 65536;
          const chunk = new Uint8Array(take);
          for (let step = 0; step < take; step += 1) {
            const found = recall(start + collected + step);
            if (found === undefined) {
              return null;
            }
            chunk[step] = found;
          }
          chunks.push(chunk);
          collected += take;
        }
        if (chunks.length === 1) {
          return chunks[0] ?? new Uint8Array(0);
        }
        const out = new Uint8Array(octets);
        let at = 0;
        for (const chunk of chunks) {
          out.set(chunk, at);
          at += chunk.length;
        }
        return out;
      }

      /** 原生指令采样。pc 是相对装入基址的八位组偏移，不是绝对位地址。 */
      function noteNativeInsn(ordinal: number, state: NativeState, baseBit: number, count: number): void {
        nativeTraceCarry += count;
        if (nativeTraceCarry < NativeInsnStride) {
          return;
        }
        nativeTraceCarry = 0;
        const pc = Math.floor(Number(state.rip - BigInt(Math.trunc(baseBit))));
        if (!Number.isInteger(pc) || pc < 0) {
          return;
        }
        traceSpanEvent(TraceOp.Insn, TraceLayer.Core, ordinal, traceParent(ordinal), 0, pc, 1);
      }
      const NativeEscapeCore = EscapeRoot.Hardware.Cpu.NativeEscapeCore;
      const NativeEscapeGate = EscapeRoot.Hardware.Cpu.NativeEscapeGate;
      const NativeEscapePass = EscapeRoot.Hardware.Cpu.NativeEscapePass;
      const NativeEscapeTake = EscapeRoot.Hardware.Cpu.NativeEscapeTake;
      const NativeEscapeSvc = EscapeRoot.Hardware.Cpu.NativeEscapeSvc;
      const MemoryOpcodeLoadOctet = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeLoadOctet;
      const MemoryOpcodeStoreOctet = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeStoreOctet;
      const beginNative = RuntimeRoot.Hardware.Cpu.beginNative;
      const endNative = RuntimeRoot.Hardware.Cpu.endNative;
      const adoptNativeFrame = RuntimeRoot.Hardware.Cpu.adoptNativeFrame;
      const noteNativeWindow = RuntimeRoot.Hardware.Cpu.noteNativeWindow;
      const readNativeWindow = RuntimeRoot.Hardware.Cpu.readNativeWindow;
      const readBoundOrigin = RuntimeRoot.Hardware.Cpu.readBoundOrigin;
      const readBoundLength = RuntimeRoot.Hardware.Cpu.readBoundLength;
      const readNativeFrame = RuntimeRoot.Hardware.Cpu.readNativeFrame;
      const bindNativeResume = RuntimeRoot.Hardware.Cpu.bindNativeResume;
      const nativeGate = RuntimeRoot.Hardware.Cpu.nativeGate;
      const nativePass = RuntimeRoot.Hardware.Cpu.nativePass;
      const nativeTake = RuntimeRoot.Hardware.Cpu.nativeTake;
      const nativeSvc = RuntimeRoot.Hardware.Cpu.nativeSvc;
      const acceptNativeReply = RuntimeRoot.Hardware.Cpu.acceptNativeReply;
      const nativeReplyPending = RuntimeRoot.Hardware.Cpu.nativeReplyPending;
      const nativeReplyReady = RuntimeRoot.Hardware.Cpu.nativeReplyReady;
      const nativeReachedHalt = RuntimeRoot.Hardware.Cpu.nativeReachedHalt;
      const nativeSchedule = RuntimeRoot.Hardware.Cpu.nativeSchedule;
      const nativeRelease = RuntimeRoot.Hardware.Cpu.nativeRelease;
      const nativeBound = RuntimeRoot.Hardware.Cpu.nativeBound;
      const nativeSlice = RuntimeRoot.Hardware.Cpu.nativeSlice;
      const nativeYield = RuntimeRoot.Hardware.Cpu.nativeYield;
      const nativeQuery = RuntimeRoot.Hardware.Cpu.nativeQuery;
      const nativeInstall = RuntimeRoot.Hardware.Cpu.nativeInstall;
      const nativeApBoot = RuntimeRoot.Hardware.Cpu.nativeApBoot;
      const nativeAdmit = RuntimeRoot.Hardware.Cpu.nativeAdmit;
      const nativeCapture = RuntimeRoot.Hardware.Cpu.nativeCapture;
      const nativeRestore = RuntimeRoot.Hardware.Cpu.nativeRestore;
      const nativeHertz = RuntimeRoot.Hardware.Cpu.nativeHertz;
      const nativeAttach = RuntimeRoot.Hardware.Cpu.nativeAttach;
      const nativePresent = RuntimeRoot.Hardware.Cpu.nativePresent;
      const nativeCharacter = RuntimeRoot.Hardware.Cpu.nativeCharacter;
      const nativeAccel = RuntimeRoot.Hardware.Cpu.nativeAccel;
      const nativeBitAllowed = RuntimeRoot.Hardware.Cpu.nativeBitAllowed;
      const nativeBoundFree = RuntimeRoot.Hardware.Cpu.nativeBoundFree;
      const nativeExchange = RuntimeRoot.Hardware.Cpu.nativeExchange;
      const nativeCarry = RuntimeRoot.Hardware.Cpu.nativeCarry;
      const nativeOffer = RuntimeRoot.Hardware.Cpu.nativeOffer;
      const nativeFill = RuntimeRoot.Hardware.Cpu.nativeFill;
      const nativePortState = RuntimeRoot.Hardware.Cpu.nativePortState;
      const nativePortChar = RuntimeRoot.Hardware.Cpu.nativePortChar;
      const nativePortByte = RuntimeRoot.Hardware.Cpu.nativePortByte;
      const nativeMap = RuntimeRoot.Hardware.Cpu.nativeMap;
      const nativeUnmap = RuntimeRoot.Hardware.Cpu.nativeUnmap;
      const nativeInbox = RuntimeRoot.Hardware.Cpu.nativeInbox;
      const nativeDwell = RuntimeRoot.Hardware.Cpu.nativeDwell;
      const nativeTimerEntry = RuntimeRoot.Hardware.Cpu.nativeTimerEntry;
      const nativePreemptRequested = RuntimeRoot.Hardware.Cpu.nativePreemptRequested;
      const nativeInstallCut = RuntimeRoot.Hardware.Cpu.nativeInstallCut;
      const copyContiguous = NativeMoveRoot.Hardware.Cpu.copyContiguous;
      const BulkRanges = NativeMoveRoot.Hardware.Cpu.BulkRanges;
      const nativeSettleInstallCut = RuntimeRoot.Hardware.Cpu.nativeSettleInstallCut;
      const nativeAcknowledgePreempt = RuntimeRoot.Hardware.Cpu.nativeAcknowledgePreempt;
      const nativeReadSpan = RuntimeRoot.Hardware.Cpu.nativeReadSpan;
      const nativeWriteSpan = RuntimeRoot.Hardware.Cpu.nativeWriteSpan;
      const nativeMoveSpan = RuntimeRoot.Hardware.Cpu.nativeMoveSpan;
      const nativeWriteSpans = RuntimeRoot.Hardware.Cpu.nativeWriteSpans;
      const nativePaceBudget = RuntimeRoot.Hardware.Cpu.nativePaceBudget;
      const nativeChargePace = RuntimeRoot.Hardware.Cpu.nativeChargePace;
      const noteIdleShape = RuntimeRoot.Hardware.Cpu.noteIdleShape;
      const pauseIdleSpin = RuntimeRoot.Hardware.Cpu.pauseIdleSpin;
      const idleSpinning = RuntimeRoot.Hardware.Cpu.idleSpinning;
      const supervisorPoke = RuntimeRoot.Hardware.Cpu.supervisorPoke;
      const nativeGuestBusy = RuntimeRoot.Hardware.Cpu.nativeGuestBusy;
      const nativeGatePending = RuntimeRoot.Hardware.Cpu.nativeGatePending;
      const nativeWaitLatch = RuntimeRoot.Hardware.Cpu.nativeWaitLatch;
      const nativeTerminalLive = RuntimeRoot.Hardware.Cpu.nativeTerminalLive;
      const noteCoreRank = RuntimeRoot.Hardware.Cpu.noteCoreRank;
      const noteSpanBudget = RuntimeRoot.Hardware.Cpu.noteSpanBudget;
      const noteMachineHalt = RuntimeRoot.Hardware.Cpu.noteMachineHalt;
      const nativeAccount = RuntimeRoot.Hardware.Cpu.nativeAccount;
      const enterNativeImage = RuntimeRoot.Hardware.Cpu.enterNativeImage;
      const leaveNativeImage = RuntimeRoot.Hardware.Cpu.leaveNativeImage;
      const finishNativeHalt = RuntimeRoot.Hardware.Cpu.finishNativeHalt;
      const finishNativeYield = RuntimeRoot.Hardware.Cpu.finishNativeYield;
      const readNativeProgram = RuntimeRoot.Hardware.Cpu.readNativeProgram;
      const bindNativeImage = RuntimeRoot.Hardware.Cpu.bindNativeImage;
      const haltCore = RuntimeRoot.Hardware.Cpu.halt;
      const NativeEscapeSchedule = EscapeRoot.Hardware.Cpu.NativeEscapeSchedule;
      const NativeEscapeRelease = EscapeRoot.Hardware.Cpu.NativeEscapeRelease;
      const NativeEscapeBound = EscapeRoot.Hardware.Cpu.NativeEscapeBound;
      const NativeEscapeSlice = EscapeRoot.Hardware.Cpu.NativeEscapeSlice;
      const NativeEscapeYield = EscapeRoot.Hardware.Cpu.NativeEscapeYield;
      const NativeEscapeQuery = EscapeRoot.Hardware.Cpu.NativeEscapeQuery;
      const NativeEscapeInstall = EscapeRoot.Hardware.Cpu.NativeEscapeInstall;
      const NativeEscapeAdmit = EscapeRoot.Hardware.Cpu.NativeEscapeAdmit;
      const NativeEscapeCapture = EscapeRoot.Hardware.Cpu.NativeEscapeCapture;
      const NativeEscapeRestore = EscapeRoot.Hardware.Cpu.NativeEscapeRestore;
      const NativeEscapeHertz = EscapeRoot.Hardware.Cpu.NativeEscapeHertz;
      const NativeEscapeAttach = EscapeRoot.Hardware.Cpu.NativeEscapeAttach;
      const NativeEscapePresent = EscapeRoot.Hardware.Cpu.NativeEscapePresent;
      const NativeEscapeCharacter = EscapeRoot.Hardware.Cpu.NativeEscapeCharacter;
      const NativeEscapeAccel = EscapeRoot.Hardware.Cpu.NativeEscapeAccel;
      const NativeEscapeExchange = EscapeRoot.Hardware.Cpu.NativeEscapeExchange;
      const NativeEscapeCarry = EscapeRoot.Hardware.Cpu.NativeEscapeCarry;
      const NativeEscapeOffer = EscapeRoot.Hardware.Cpu.NativeEscapeOffer;
      const NativeEscapePortState = EscapeRoot.Hardware.Cpu.NativeEscapePortState;
      const NativeEscapePortChar = EscapeRoot.Hardware.Cpu.NativeEscapePortChar;
      const NativeEscapePortByte = EscapeRoot.Hardware.Cpu.NativeEscapePortByte;
      const NativeEscapeMap = EscapeRoot.Hardware.Cpu.NativeEscapeMap;
      const NativeEscapeUnmap = EscapeRoot.Hardware.Cpu.NativeEscapeUnmap;
      const NativeEscapeDwell = EscapeRoot.Hardware.Cpu.NativeEscapeDwell;
      const NativeEscapeTrapReturn = EscapeRoot.Hardware.Cpu.NativeEscapeTrapReturn;
      const NativeEscapeTrapArm = EscapeRoot.Hardware.Cpu.NativeEscapeTrapArm;
      const NativeEscapeTrapDisarm = EscapeRoot.Hardware.Cpu.NativeEscapeTrapDisarm;
      const NativeEscapeApBoot = EscapeRoot.Hardware.Cpu.NativeEscapeApBoot;
      const NativeEscapeApBootCore = EscapeRoot.Hardware.Cpu.NativeEscapeApBootCore;
      const NativeEscapeApBootDirect = EscapeRoot.Hardware.Cpu.NativeEscapeApBootDirect;
      const NativeEscapeTvbrGet = EscapeRoot.Hardware.Cpu.NativeEscapeTvbrGet;
      const NativeEscapeTvbrSet = EscapeRoot.Hardware.Cpu.NativeEscapeTvbrSet;
      const NativeEscapeIrqMask = EscapeRoot.Hardware.Cpu.NativeEscapeIrqMask;
      const NativeEscapeIrqUnmask = EscapeRoot.Hardware.Cpu.NativeEscapeIrqUnmask;
      const NativeEscapeIrqEoi = EscapeRoot.Hardware.Cpu.NativeEscapeIrqEoi;
      const NativeEscapeIrqNesting = EscapeRoot.Hardware.Cpu.NativeEscapeIrqNesting;
      const NativeEscapeIrqWaitGeneration = EscapeRoot.Hardware.Cpu.NativeEscapeIrqWaitGeneration;
      const NativeEscapeIrqWaitArm = EscapeRoot.Hardware.Cpu.NativeEscapeIrqWaitArm;
      const NativeEscapeIrqWaitCancel = EscapeRoot.Hardware.Cpu.NativeEscapeIrqWaitCancel;
      const NativeEscapeIrqWaitComplete = EscapeRoot.Hardware.Cpu.NativeEscapeIrqWaitComplete;
      const NativeEscapeIrqWaitActive = EscapeRoot.Hardware.Cpu.NativeEscapeIrqWaitActive;
      const NativeEscapeIrqWaitTake = EscapeRoot.Hardware.Cpu.NativeEscapeIrqWaitTake;
      const NativeEscapeSmpLoad = EscapeRoot.Hardware.Cpu.NativeEscapeSmpLoad;
      const NativeEscapeSmpStore = EscapeRoot.Hardware.Cpu.NativeEscapeSmpStore;
      const NativeEscapeSmpCas = EscapeRoot.Hardware.Cpu.NativeEscapeSmpCas;
      const NativeEscapeSmpAdd = EscapeRoot.Hardware.Cpu.NativeEscapeSmpAdd;
      /** L2-0 LockSharedPage: 32 KiB SAB owned by the CPU thread. */
      const smpLockView = SmpLockRoot.Hardware.Cpu.smpLockView;
      const smpLockIndex = SmpLockRoot.Hardware.Cpu.smpLockIndex;
      const smpLockReadByte = SmpLockRoot.Hardware.Cpu.smpLockReadByte;
      const smpLockWriteByte = SmpLockRoot.Hardware.Cpu.smpLockWriteByte;
      const smpLockBaseBit = SmpLockRoot.Hardware.Cpu.SmpLockBaseBit;
      const smpLockLimitBit = smpLockBaseBit + SmpLockRoot.Hardware.Cpu.SmpLockBitLength;
      /* 共享监督页 = 旧输入环 + 紧随其后的 DeviceBus v1，两者都由 InputRingPage 承载。 */
      const inputRingBaseNumber = InputLayoutRoot.Hardware.Input.SharedPageBaseBit;
      const inputRingEndNumber = InputLayoutRoot.Hardware.Input.SharedPageEndBit;
      const inputRingBaseBit = BigInt(inputRingBaseNumber);
      const inputRingEndBit = BigInt(inputRingEndNumber);
      const inputRingContainsBit = InputRingRoot.Hardware.Input.inputRingContainsBit;
      const inputRingReadByteAt = InputRingRoot.Hardware.Input.inputRingReadByteAt;
      const inputRingWriteByteAt = InputRingRoot.Hardware.Input.inputRingWriteByteAt;
      const inputRingReadWide = InputRingRoot.Hardware.Input.inputRingReadWide;
      const inputRingWriteWide = InputRingRoot.Hardware.Input.inputRingWriteWide;
      function readInputWide(bit: bigint, count: number): bigint | null {
        if (bit < inputRingBaseBit || bit >= inputRingEndBit || bit % 8n !== 0n) {
          return null;
        }
        return inputRingReadWide(Number(bit), count);
      }
      function writeInputWide(bit: bigint, count: number, value: bigint): boolean | null {
        if (bit < inputRingBaseBit || bit >= inputRingEndBit || bit % 8n !== 0n) {
          return null;
        }
        return inputRingWriteWide(Number(bit), count, value);
      }
      const cpuIrqNest = CpuIrqRoot.Hardware.Cpu.cpuIrqNest;
      const maskCpuIrq = CpuIrqRoot.Hardware.Cpu.maskCpuIrq;
      const unmaskCpuIrq = CpuIrqRoot.Hardware.Cpu.unmaskCpuIrq;
      const eoiCpuIrq = CpuIrqRoot.Hardware.Cpu.eoiCpuIrq;
      const irqWaitGeneration = CpuIrqRoot.Hardware.Cpu.irqWaitGeneration;
      const irqWaitActive = CpuIrqRoot.Hardware.Cpu.irqWaitActive;
      const irqWaitArm = CpuIrqRoot.Hardware.Cpu.irqWaitArm;
      const irqWaitCancel = CpuIrqRoot.Hardware.Cpu.irqWaitCancel;
      const irqWaitComplete = CpuIrqRoot.Hardware.Cpu.irqWaitComplete;
      const irqWaitTake = CpuIrqRoot.Hardware.Cpu.irqWaitTake;
      const nativeApBootCore = RuntimeRoot.Hardware.Cpu.nativeApBootCore;
      const nativeApBootDirect = RuntimeRoot.Hardware.Cpu.nativeApBootDirect;
      const nativeTvbrBase = RuntimeRoot.Hardware.Cpu.nativeTvbrBase;
      const nativeTvbrSet = RuntimeRoot.Hardware.Cpu.nativeTvbrSet;
      const nativeSetTimerEntry = RuntimeRoot.Hardware.Cpu.nativeSetTimerEntry;
      const nativeTvbrStackTop = RuntimeRoot.Hardware.Cpu.nativeTvbrStackTop;
      const nativeIpiPeek = RuntimeRoot.Hardware.Cpu.nativeIpiPeek;
      const nativeIpiConsume = RuntimeRoot.Hardware.Cpu.nativeIpiConsume;
      const nativeIpiDelivered = RuntimeRoot.Hardware.Cpu.nativeIpiDelivered;
      const nativeIpiLost = RuntimeRoot.Hardware.Cpu.nativeIpiLost;
      const nativeZirqEntry = RuntimeRoot.Hardware.Cpu.nativeZirqEntry;
      const peekCpuIrq = CpuIrqRoot.Hardware.Cpu.peekCpuIrq;
      const pickCpuIrq = CpuIrqRoot.Hardware.Cpu.pickCpuIrq;
      const completeCpuIrq = CpuIrqRoot.Hardware.Cpu.completeCpuIrq;
      const lineMeta = CpuIrqRoot.Hardware.Cpu.lineMeta;
      const zapTrapLoad = RuntimeRoot.Hardware.Cpu.zapTrapLoad;
      const zapTrapArm = RuntimeRoot.Hardware.Cpu.zapTrapArm;
      const zapTrapDisarm = RuntimeRoot.Hardware.Cpu.zapTrapDisarm;
      const zapIpiSend = RuntimeRoot.Hardware.Cpu.zapIpiSend;
      const zapOnlineMask = RuntimeRoot.Hardware.Cpu.zapOnlineMask;
      const zapTrapStats = RuntimeRoot.Hardware.Cpu.zapTrapStats;
      const NativeEscapeZapTrapLoad = EscapeRoot.Hardware.Cpu.NativeEscapeZapTrapLoad;
      const NativeEscapeZapTrapArm = EscapeRoot.Hardware.Cpu.NativeEscapeZapTrapArm;
      const NativeEscapeZapTrapDisarm = EscapeRoot.Hardware.Cpu.NativeEscapeZapTrapDisarm;
      const NativeEscapeIpiSend = EscapeRoot.Hardware.Cpu.NativeEscapeIpiSend;
      const NativeEscapeOnlineMask = EscapeRoot.Hardware.Cpu.NativeEscapeOnlineMask;
      const NativeEscapeZapTrapStats = EscapeRoot.Hardware.Cpu.NativeEscapeZapTrapStats;
      const BringupLayout = BringupRoot.Hardware.Machine.BringupLayout;
      const ApBootLayout = ApBootRoot.Hardware.Machine.ApBootLayout;
      const nowNs = ClockRoot.Hardware.Clock.nowNs;
      const noteIrqEnter = IrqStackWitnessRoot.Hardware.Cpu.noteIrqEnter;
      const noteIrqReturn = IrqStackWitnessRoot.Hardware.Cpu.noteIrqReturn;
      const noteIrqReject = IrqStackWitnessRoot.Hardware.Cpu.noteIrqReject;
      const irqStackWitness = IrqStackWitnessRoot.Hardware.Cpu.irqStackWitness;
      interface PendingTrapState {
        valid: boolean;
        cause: number;
        gpr: bigint[];
        pc: bigint;
        sp: bigint;
        flags: bigint;
        restore: (() => Promise<void> | void) | null;
      }
      const timerNextNs = new Array<bigint>(CoreSlots).fill(0n);
      const timerLastCheckNs = new Array<bigint>(CoreSlots).fill(0n);
      const timerArmed = new Array<boolean>(CoreSlots).fill(false);
      const timerStackTopBits = new Array<bigint>(CoreSlots).fill(0n);
      const timerInTrap = new Array<boolean>(CoreSlots).fill(false);
      const timerLost = new Array<number>(CoreSlots).fill(0);
      const timerLateMaxNs = new Array<bigint>(CoreSlots).fill(0n);
      const pendingTraps: PendingTrapState[] = [];
      for (let index = 0; index < CoreSlots; index += 1) {
        pendingTraps.push({
          valid: false,
          cause: 0,
          gpr: [],
          pc: 0n,
          sp: 0n,
          flags: 0n,
          restore: null,
        });
      }
      const timerDebugCounts = new Array<number>(CoreSlots).fill(0);
      const timerPathLogs = new Array<number>(CoreSlots).fill(0);
      /**
       * 处理函数的局部槽从帧基址往高地址长。
       * 只留 256 字节会顶出 irqStackTop，写到线程栈上的栈指针字。
       * 1024 字节仍在 16 KiB 的 IRQ 栈里面。
       */
      const IrqShadowFrameBits = 8192n;
      /**
       * 宿主把编译器栈指针字写回之后再对照。
       * 处理函数改过、但写回后和进入前相同，仍是 true。写回后仍不同才是 false。
       */
      const canarySame = new Array<boolean>(CoreSlots).fill(true);
      /**
       * 每核一个字，核心线程用 Atomics 读。
       * 1 表示 pt_regs 影子已经开始抄、还没抄完。0 表示没有这扇窗口。
       * 普通布尔只活在抄写那一帧调用栈上，下一次注入点看不见。
       */
      const ptRegsPartial = new Int32Array(new SharedArrayBuffer(CoreSlots * 4));
      /** 已经抄出的前一半 GPR。抄完或放弃后清空。 */
      const partialGpr: (bigint[] | null)[] = new Array<(bigint[] | null)>(CoreSlots).fill(null);
      /** 这颗核已经开过一次没抄完的窗口。之后的注入整段抄完再进入。 */
      const partialWindowUsed = new Array<boolean>(CoreSlots).fill(false);
      /** 拒绝之后，下一次注入要进入。不再等 10 毫秒的新期限。 */
      const deliverAfterPartial = new Array<boolean>(CoreSlots).fill(false);
      /**
       * 只给宿主探针看 maybeTimer 停在哪一次返回。
       * 客程序读不到。次数从 0 开始，不在测试里改。
       * 连续相同的返回只记一次变迁，避免未武装时每 64 条把表撑满。
       */
      const timerProbeCalls = new Array<number>(CoreSlots).fill(0);
      const timerProbeLast = new Array<string>(CoreSlots).fill("");
      const timerProbeTransitions: string[][] = [];
      const timerProbeCounts: Record<string, number>[] = [];
      for (let index = 0; index < CoreSlots; index += 1) {
        timerProbeTransitions.push([]);
        timerProbeCounts.push({});
      }

      /**
       * C2 数据路径计数：连续 RAM move/repeat/spread 的批次数、临时字节、
       * 脏区段、页缓存失效、最长不可抢占墙钟与 JS 字节级元数据操作数。
       * 正常的已装入连续页路径 byteMetadataOps 必须保持 0。
       */
      export interface NativeDataMetrics {
        byteMetadataOps: number;
        batches: number;
        scratchBytes: number;
        dirtyRanges: number;
        cacheInvalidations: number;
        maxUninterruptibleMs: number;
        moves: number;
        moveBytes: number;
        repeats: number;
        repeatBytes: number;
        spreads: number;
        spreadGlyphs: number;
      }
      function freshNativeDataMetrics(): NativeDataMetrics {
        return {
          byteMetadataOps: 0,
          batches: 0,
          scratchBytes: 0,
          dirtyRanges: 0,
          cacheInvalidations: 0,
          maxUninterruptibleMs: 0,
          moves: 0,
          moveBytes: 0,
          repeats: 0,
          repeatBytes: 0,
          spreads: 0,
          spreadGlyphs: 0,
        };
      }
      const nativeDataMetrics: NativeDataMetrics[] = [];
      for (let index = 0; index < CoreSlots; index += 1) {
        nativeDataMetrics.push(freshNativeDataMetrics());
      }
      export function nativeDataPathMetrics(ordinal: number): NativeDataMetrics {
        const metrics = nativeDataMetrics[ordinal];
        return metrics === undefined ? freshNativeDataMetrics() : { ...metrics };
      }
      export function resetNativeDataPathMetrics(ordinal: number): void {
        const metrics = nativeDataMetrics[ordinal];
        if (metrics === undefined) {
          return;
        }
        metrics.byteMetadataOps = 0;
        metrics.batches = 0;
        metrics.scratchBytes = 0;
        metrics.dirtyRanges = 0;
        metrics.cacheInvalidations = 0;
        metrics.maxUninterruptibleMs = 0;
        metrics.moves = 0;
        metrics.moveBytes = 0;
        metrics.repeats = 0;
        metrics.repeatBytes = 0;
        metrics.spreads = 0;
        metrics.spreadGlyphs = 0;
      }

      function noteTimerProbe(ordinal: number, site: string): void {
        if (ordinal < 0 || ordinal >= timerProbeCalls.length) {
          return;
        }
        timerProbeCalls[ordinal] = (timerProbeCalls[ordinal] ?? 0) + 1;
        const counts = timerProbeCounts[ordinal];
        if (counts !== undefined) {
          counts[site] = (counts[site] ?? 0) + 1;
        }
        if (timerProbeLast[ordinal] !== site) {
          const transitions = timerProbeTransitions[ordinal];
          if (transitions !== undefined && transitions.length < 16) {
            transitions.push(site);
          }
          timerProbeLast[ordinal] = site;
        }
      }
      interface ExternalTrapFrame {
        gpr: bigint[];
        pc: bigint;
        sp: bigint;
        flags: bigint;
        line: number;
        vector: number;
        restore: (() => Promise<void> | void) | null;
      }
      const externalTraps: ExternalTrapFrame[][] = [];
      for (let index = 0; index < CoreSlots; index += 1) {
        externalTraps.push([]);
      }
      /** 快路写共享 sample 环后，要求这颗核丢掉对应的原生页缓存。 */
      const nativeForgetHooks = new Map<number, (address: bigint, bytes: bigint) => void>();
      const NativeEscapeInbox = EscapeRoot.Hardware.Cpu.NativeEscapeInbox;
      const NativeEscapeFill = EscapeRoot.Hardware.Cpu.NativeEscapeFill;
      const load = RuntimeRoot.Hardware.Cpu.load;
      const store = RuntimeRoot.Hardware.Cpu.store;
      const place = RuntimeRoot.Hardware.Cpu.place;
      const readRegisters = RuntimeRoot.Hardware.Cpu.readRegisters;
      type NativeState = StateRoot.Hardware.Cpu.NativeState;
      type NativeEscape = StateRoot.Hardware.Cpu.NativeEscape;
      type NativeOctetPort = StateRoot.Hardware.Cpu.NativeOctetPort;
      type NativeStop = StateRoot.Hardware.Cpu.NativeStop;

      /** 代码和栈都放在这 528 个八位组里。栈顶在起点之后 512 个八位组。 */
      const windowOctets = 0x210;

      /** 续跑时从留下的指令指针起读回这么多个八位组，够一条停机指令。 */
      const resumeOctets = 32;

      async function savedRegisters(ordinal: number): Promise<bigint[]> {
        const image = await readRegisters(ordinal);
        return image.slice();
      }

      async function restoreRegisters(ordinal: number, saved: readonly bigint[]): Promise<void> {
        for (let index = 0; index < saved.length; index += 1) {
          const value = saved[index];
          if (value !== undefined) {
            await place(ordinal, index, value);
          }
        }
      }

      async function readOctet(ordinal: number, bit: bigint): Promise<number> {
        await load(ordinal, MemoryOpcodeLoadOctet, bit, 0);
        const image = await readRegisters(ordinal);
        return Number((image[0] ?? 0n) & 0xffn);
      }

      async function writeOctet(ordinal: number, bit: bigint, value: number): Promise<void> {
        await place(ordinal, 0, BigInt(value & 0xff));
        await store(ordinal, MemoryOpcodeStoreOctet, bit, 0);
      }

      /**
       * 经这颗核心读一段八位组。核心必须是停止的，而且没有装入 ZAP 序列。
       * 读完仍停止。ZAP 寄存器恢复成调用前的值。
       */
      export async function readNativeOctets(ordinal: number, bit: bigint, count: number): Promise<Uint8Array> {
        const saved = await savedRegisters(ordinal);
        const out = new Uint8Array(count);
        beginNative(ordinal);
        try {
          for (let index = 0; index < count; index += 1) {
            out[index] = await readOctet(ordinal, bit + BigInt(index) * 8n);
          }
          return out;
        } finally {
          await restoreRegisters(ordinal, saved);
          endNative(ordinal);
        }
      }

      /** 经这颗核心写一段八位组。调用前后都是停止。 */
      export async function writeNativeOctets(ordinal: number, bit: bigint, octets: Uint8Array): Promise<void> {
        const saved = await savedRegisters(ordinal);
        beginNative(ordinal);
        try {
          for (let index = 0; index < octets.length; index += 1) {
            await writeOctet(ordinal, bit + BigInt(index) * 8n, octets[index] ?? 0);
          }
        } finally {
          await restoreRegisters(ordinal, saved);
          endNative(ordinal);
        }
      }

      /** 取出转义操作数。编号越界或寄存器帧里没有这一格时是空。 */
      /**
       * 每 1 ms 检查 TrapCtl；safe=1 且到期时在指令边界构造 256 B 帧，
       * 跳到 timerEntryPc。只用于 BSP（core 2）。返回 true 表示已注入。
       */
      /** CPU-local shadow。只接受 TrapCtl IRQ 栈顶的 2048-bit 对齐位地址。 */
      function validTimerStackTop(ordinal: number, top: bigint): boolean {
        if (top < 0n || top >= (1n << 35n) || top % 2048n !== 0n) {
          return false;
        }
        const tvbrTop = nativeTvbrStackTop(ordinal);
        if (tvbrTop !== null) {
          return top === tvbrTop;
        }
        if (ordinal === 3) {
          return top === ApBootLayout.IrqStackTopBits;
        }
        const base = BringupLayout.TrapCtlBaseBits;
        const stackBase = base + 256n * 8n;
        const stackEnd = base + BringupLayout.TrapCtlTotalBytes * 8n;
        return top >= stackBase + 2048n && top <= stackEnd;
      }

      /**
       * 抄写从这里切开。前 8 个 GPR 进影子，后 8 个留给下一次注入点。
       * 标志用 Atomics 发布，核心线程的注入点读得到。这里不改 RSP。
       */
      function beginPtRegsShadow(ordinal: number, state: NativeState): void {
        const half: bigint[] = [];
        for (let index = 0; index < 8; index += 1) {
          half.push(state.reg[index] ?? 0n);
        }
        partialGpr[ordinal] = half;
        Atomics.store(ptRegsPartial, ordinal, 1);
      }

      /**
       * 注入点看见影子还没抄完。
       * 先记拒绝和当时的 RSP，再把剩下的 GPR 抄完并清标志。
       * 不切换 RSP，不进入处理函数。
       */
      function refuseUnfinishedPtRegs(ordinal: number, state: NativeState): boolean {
        if (ordinal < 0 || ordinal >= ptRegsPartial.length || Atomics.load(ptRegsPartial, ordinal) !== 1) {
          return false;
        }
        const threadSp = state.reg[4] ?? 0n;
        noteIrqReject(ordinal, "partial", threadSp);
        const full: bigint[] = [];
        const half = partialGpr[ordinal] ?? null;
        if (half !== null) {
          for (const word of half) {
            full.push(word);
          }
        }
        for (let index = full.length; index < 16; index += 1) {
          full.push(state.reg[index] ?? 0n);
        }
        partialGpr[ordinal] = null;
        Atomics.store(ptRegsPartial, ordinal, 0);
        deliverAfterPartial[ordinal] = true;
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 98, full.length === 16 ? 14 : 15);
        return true;
      }

      async function maybeTimer(
        ordinal: number,
        state: NativeState,
        captureShadow: (() => Promise<boolean>) | null = null,
      ): Promise<boolean> {
        const stop = (site: string, delivered: boolean): boolean => {
          noteTimerProbe(ordinal, site);
          return delivered;
        };
        if (!checkedEntry(timerArmed[ordinal])) {
          return stop("disarmed", false);
        }
        /* 上一次把影子停在半路。这一次拒绝，RSP 保持进入函数时的值。 */
        if (refuseUnfinishedPtRegs(ordinal, state)) {
          return stop("refuse-partial", false);
        }
        const deliverNow = deliverAfterPartial[ordinal] === true;
        const now = nowNs();
        /* 拒绝之后的进入不再等下一次 1 毫秒观察，也不把抄写空转到 10 毫秒。 */
        if (!deliverNow && now - checkedEntry(timerLastCheckNs[ordinal]) < 1000000n) {
          return stop("within-1ms", false);
        }
        timerLastCheckNs[ordinal] = now;
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, 7);
        if (checkedEntry(timerPathLogs[ordinal]) < 6) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, captureShadow === null ? 1 : 3);
          timerPathLogs[ordinal] = checkedEntry(timerPathLogs[ordinal]) + 1;
        }
        const pending = checkedEntry(pendingTraps[ordinal]);
        /* 系统调用的回复还没写回寄存器。不切栈，避免处理函数写到线程栈上。 */
        if (nativeReplyPending(ordinal)) {
          if (!deliverNow && now >= checkedEntry(timerNextNs[ordinal])) {
            /* 回复还在等写回。记下当时的线程 RSP，不改 reg[4]，也不切到 IRQ 栈。 */
            noteIrqReject(ordinal, "syscall", state.reg[4] ?? 0n);
            timerLost[ordinal] = checkedEntry(timerLost[ordinal]) + 1;
            timerNextNs[ordinal] = checkedEntry(timerNextNs[ordinal]) + 10000000n;
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 98, 13);
          }
          return stop("reply-pending", false);
        }
        if (checkedEntry(timerInTrap[ordinal]) || pending.valid || checkedEntry(externalTraps[ordinal]).length > 0) {
          if (!deliverNow && now >= checkedEntry(timerNextNs[ordinal])) {
            noteIrqReject(ordinal, "frame-open");
            timerLost[ordinal] = checkedEntry(timerLost[ordinal]) + 1;
            timerNextNs[ordinal] = checkedEntry(timerNextNs[ordinal]) + 10000000n;
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 98, 10);
          }
          return stop("frame-open", false);
        }
        if (!deliverNow && now < checkedEntry(timerNextNs[ordinal])) {
          return stop("not-due", false);
        }
        if (captureShadow === null) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, 13);
          return stop("no-capture", false);
        }
        const entry = nativeTimerEntry(ordinal);
        const top = checkedEntry(timerStackTopBits[ordinal]);
        if (entry === 0n || entry >= (1n << 35n) || !validTimerStackTop(ordinal, top)) {
          if (deliverNow) {
            deliverAfterPartial[ordinal] = false;
          }
          timerLost[ordinal] = checkedEntry(timerLost[ordinal]) + 1;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 98, 10);
          return stop("bad-entry-or-stack", false);
        }
        /* 第一次到期只抄前一半。下一次注入点看见标志就拒绝，这次不切 RSP。 */
        if (partialWindowUsed[ordinal] !== true) {
          partialWindowUsed[ordinal] = true;
          beginPtRegsShadow(ordinal, state);
          return stop("shadow-half", false);
        }
        if (deliverNow) {
          deliverAfterPartial[ordinal] = false;
        }
        if (!(await captureShadow())) {
          timerLost[ordinal] = checkedEntry(timerLost[ordinal]) + 1;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 98, 12);
          return stop("capture-failed", false);
        }
        const late = now > checkedEntry(timerNextNs[ordinal]) ? now - checkedEntry(timerNextNs[ordinal]) : 0n;
        if (late > checkedEntry(timerLateMaxNs[ordinal])) {
          timerLateMaxNs[ordinal] = late;
        }
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, 20);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, entry);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, top);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, top - IrqShadowFrameBits);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, state.reg[4] ?? 0n);
        if (checkedEntry(timerDebugCounts[ordinal]) < 3) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 999, checkedEntry(timerDebugCounts[ordinal]));
          for (let index = 0; index < 16; index += 1) {
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 1000 + index, state.reg[index] ?? 0n);
          }
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 1016, state.rip);
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 1017, state.reg[4] ?? 0n);
        }
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 98, 11);
        pending.gpr = state.reg.slice();
        pending.cause = 0x11;
        pending.pc = state.rip;
        pending.sp = state.reg[4] ?? 0n;
        let flags = 0x20n;
        if (state.cf) flags |= 1n;
        if (state.zf) flags |= 2n;
        if (state.sf) flags |= 4n;
        if (state.of) flags |= 8n;
        if (state.pf) flags |= 16n;
        pending.flags = flags;
        pending.valid = true;
        const frameBits = top - IrqShadowFrameBits;
        const threadSp = state.reg[4] ?? 0n;
        state.reg[0] = 0n;
        state.reg[7] = frameBits;
        state.reg[4] = frameBits / 8n;
        state.rip = entry;
        timerInTrap[ordinal] = true;
        canarySame[ordinal] = true;
        noteIrqEnter(ordinal, threadSp, state.reg[4], top);
        timerNextNs[ordinal] = checkedEntry(timerNextNs[ordinal]) + 10000000n;
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, 6);
        return stop("entered", true);
      }

      /** 宿主让出这一小段，不走客程序的 dwell。监督核和别的核心才能在同一条线程上接着跑。 */
      function hostDelay(milliseconds: number): Promise<void> {
        return new Promise((resolve): void => {
          setTimeout(resolve, milliseconds);
        });
      }

      /**
       * 定时器已经武装，而这颗核停在系统调用回复写回寄存器之前。
       * 等到这次已经写好的期限，再让 maybeTimer 看一眼。
       * 期限比 15 毫秒还远就只看一次，不另加一段 10 毫秒把窗口撑开。
       * 这里不改 RSP。拒绝由 maybeTimer 自己记。
       */
      async function holdArmedTimerThroughReply(
        ordinal: number,
        state: NativeState,
        captureShadow: (() => Promise<boolean>) | null,
      ): Promise<void> {
        if (timerArmed[ordinal] !== true || !nativeReplyPending(ordinal)) {
          return;
        }
        // 等待中可能解除武装，每轮都要重新读数组，不能沿用入口处的类型收窄。
        const armed = (): boolean => timerArmed[ordinal] === true;
        const before = irqStackWitness().rejectSyscall[ordinal] ?? 0;
        const started = nowNs();
        const deadline = timerNextNs[ordinal] ?? started;
        const span = deadline > started ? deadline - started : 0n;
        if (span > 15000000n) {
          await maybeTimer(ordinal, state, captureShadow);
          return;
        }
        const wallCap = performance.now() + 25;
        while (performance.now() < wallCap && nativeReplyPending(ordinal) && armed()) {
          const now = nowNs();
          if (now < deadline) {
            /* 按 1 毫秒让出，直到这次期限。不是客程序 dwell，也不把等待加成固定的 10 毫秒。 */
            await hostDelay(1);
            continue;
          }
          await maybeTimer(ordinal, state, captureShadow);
          const rejected = irqStackWitness().rejectSyscall[ordinal] ?? 0;
          if (rejected > before) {
            break;
          }
          const site = timerProbeLast[ordinal] ?? "";
          if (site === "within-1ms" || site === "not-due" || site === "refuse-partial" || site === "reply-pending") {
            await hostDelay(1);
            continue;
          }
          break;
        }
      }

      /** native IPI 在指令边界按 TVBR 0x12 注入，走和 timer 同样的 IRQ 栈帧。 */
      async function maybeIpi(
        ordinal: number,
        state: NativeState,
        captureShadow: (() => Promise<boolean>) | null,
      ): Promise<boolean> {
        if (checkedEntry(timerInTrap[ordinal]) || checkedEntry(pendingTraps[ordinal]).valid || checkedEntry(externalTraps[ordinal]).length > 0) {
          return false;
        }
        const ipi = nativeIpiPeek(ordinal);
        if (ipi === null) {
          return false;
        }
        /* 没有待注入的 IPI 时不能清半份影子。空读会让 maybeTimer 看不见这次拒绝。 */
        if (refuseUnfinishedPtRegs(ordinal, state)) {
          return false;
        }
        const tvbr = nativeTvbrBase(ordinal);
        if (tvbr === 0n) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2017, 0);
          nativeIpiConsume(ordinal);
          nativeIpiLost(ordinal);
          return false;
        }
        let entry: Uint8Array;
        try {
          entry = await nativeReadSpan(ordinal, tvbr + BigInt(ipi.vector) * 128n, 16);
        } catch {
          nativeIpiConsume(ordinal);
          nativeIpiLost(ordinal);
          return false;
        }
        if (entry.length !== 16) {
          nativeIpiConsume(ordinal);
          nativeIpiLost(ordinal);
          return false;
        }
        const view = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
        const pc = view.getBigUint64(0, true);
        const flags = view.getBigUint64(8, true);
        if (pc === 0n || pc >= (1n << 35n) || pc % 8n !== 0n
          || (flags & 0x1n) === 0n
          || ((flags >> 1n) & 3n) !== 1n
          || (flags & ~0x1fn) !== 0n) {
          nativeIpiConsume(ordinal);
          nativeIpiLost(ordinal);
          return false;
        }
        const top = nativeTvbrStackTop(ordinal);
        if (top === null || captureShadow === null || !(await captureShadow())) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2018, 0);
          nativeIpiConsume(ordinal);
          nativeIpiLost(ordinal);
          return false;
        }
        const pending = checkedEntry(pendingTraps[ordinal]);
        pending.gpr = state.reg.slice();
        pending.cause = ipi.vector;
        pending.pc = state.rip;
        pending.sp = state.reg[4] ?? 0n;
        let packFlags = 0x20n;
        if (state.cf) packFlags |= 1n;
        if (state.zf) packFlags |= 2n;
        if (state.sf) packFlags |= 4n;
        if (state.of) packFlags |= 8n;
        if (state.pf) packFlags |= 16n;
        pending.flags = packFlags;
        pending.valid = true;
        const frameBits = top - IrqShadowFrameBits;
        const threadSp = state.reg[4] ?? 0n;
        state.reg[0] = 0n;
        state.reg[7] = frameBits;
        state.reg[4] = frameBits / 8n;
        state.rip = pc;
        timerInTrap[ordinal] = true;
        canarySame[ordinal] = true;
        noteIrqEnter(ordinal, threadSp, state.reg[4], top);
        nativeIpiConsume(ordinal);
        nativeIpiDelivered(ordinal);
        return true;
      }

      /**
       * M2a：在指令边界从 ZIRQ2 取一条外部线，读 TVBR 0x20，校验入口/栈后
       * 构造 256 B 帧并跳到 handler。电平/边沿都由 CpuIrq 记录；电平线不在
       * top half EOI。
       */
      async function maybeExternalIrq(
        ordinal: number,
        state: NativeState,
        captureShadow: (() => Promise<boolean>) | null,
      ): Promise<boolean> {
        if (checkedEntry(timerInTrap[ordinal]) || checkedEntry(pendingTraps[ordinal]).valid) {
          return false;
        }
        const depth = checkedEntry(externalTraps[ordinal]).length;
        if (depth >= 8 || captureShadow === null) {
          return false;
        }
        const peek = peekCpuIrq(ordinal);
        if (peek === null) {
          return false;
        }
        /* 没有待注入的外部线时不能清半份影子。拒绝要留给这次已经到期的 maybeTimer。 */
        if (refuseUnfinishedPtRegs(ordinal, state)) {
          return false;
        }
        const expected = nativeZirqEntry(ordinal);
        const tvbr = nativeTvbrBase(ordinal);
        if (expected === 0n || tvbr === 0n) {
          return false;
        }
        let entry: Uint8Array;
        try {
          entry = await nativeReadSpan(ordinal, tvbr + BigInt(peek.vector) * 128n, 16);
        } catch {
          return false;
        }
        if (entry.length !== 16) {
          return false;
        }
        const view = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
        const pc = view.getBigUint64(0, true);
        const flags = view.getBigUint64(8, true);
        /* ADR-002 D2：bit0 K-only；bits1-2 栈模式，1 = 每 CPU IRQ 栈；其余保留位必须 0。 */
        if (pc !== expected
          || pc === 0n || pc >= (1n << 35n) || pc % 8n !== 0n
          || (flags & 0x1n) === 0n
          || ((flags >> 1n) & 3n) !== 1n
          || (flags & ~0x1fn) !== 0n) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2021, pc);
          return false;
        }
        const top = nativeTvbrStackTop(ordinal);
        if (top === null || !validTimerStackTop(ordinal, top)) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2021, 1);
          return false;
        }
        /* 每次嵌套向 IRQ 栈低地址走 256 B；第 8 层仍落在 16 KiB IRQ 栈内。 */
        const frameBits = top - 2048n * BigInt(depth + 1);
        if (frameBits < top - 2048n * 8n || frameBits % 8n !== 0n) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2021, 3);
          return false;
        }
        if (!(await captureShadow())) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2021, 2);
          return false;
        }
        const delivery = pickCpuIrq(ordinal);
        if (delivery?.vector !== peek.vector) {
          checkedEntry(pendingTraps[ordinal]).restore = null;
          return false;
        }
        let packFlags = 0x20n;
        if (state.cf) packFlags |= 1n;
        if (state.zf) packFlags |= 2n;
        if (state.sf) packFlags |= 4n;
        if (state.of) packFlags |= 8n;
        if (state.pf) packFlags |= 16n;
        const restore = checkedEntry(pendingTraps[ordinal]).restore;
        checkedEntry(pendingTraps[ordinal]).restore = null;
        checkedEntry(externalTraps[ordinal]).push({
          gpr: state.reg.slice(),
          pc: state.rip,
          sp: state.reg[4] ?? 0n,
          flags: packFlags,
          line: delivery.line,
          vector: delivery.vector,
          restore,
        });
        const threadSp = state.reg[4] ?? 0n;
        state.reg[0] = 0n;
        state.reg[6] = BigInt(lineMeta(delivery.line));
        state.reg[7] = frameBits;
        state.reg[4] = frameBits / 8n;
        state.rip = pc;
        canarySame[ordinal] = true;
        noteIrqEnter(ordinal, threadSp, state.reg[4], top);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2020, delivery.line);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2020, delivery.vector);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2020, frameBits);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2020, checkedEntry(externalTraps[ordinal]).length);
        return true;
      }

      async function trapReturnFromShadow(ordinal: number, state: NativeState): Promise<"cont" | "fault"> {
        const external = checkedEntry(externalTraps[ordinal]);
        if (external.length > 0) {
          const frame = checkedEntry(external.pop());
          for (let index = 0; index < 16; index += 1) {
            if (index === 4) {
              continue;
            }
            state.reg[index] = frame.gpr[index] ?? 0n;
          }
          state.reg[4] = frame.sp;
          state.rip = frame.pc;
          const flags = frame.flags;
          if ((flags & 0x20n) === 0n || (flags >> 6n) !== 0n) {
            return "fault";
          }
          state.cf = (flags & 1n) !== 0n;
          state.zf = (flags & 2n) !== 0n;
          state.sf = (flags & 4n) !== 0n;
          state.of = (flags & 8n) !== 0n;
          state.pf = (flags & 16n) !== 0n;
          if (frame.restore !== null) {
            await frame.restore();
          }
          noteIrqReturn(ordinal, state.reg[4], canarySame[ordinal] ?? false);
          const done = completeCpuIrq(ordinal, frame.line);
          if (done !== null) {
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2022, done.line);
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2022, done.needsEoi ? 1 : 0);
          }
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2022, external.length);
          return "cont";
        }

        const pending = checkedEntry(pendingTraps[ordinal]);
        if (!checkedEntry(timerInTrap[ordinal]) || !pending.valid) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, 5);
          return "fault";
        }
        const gpr = pending.gpr;
        for (let index = 0; index < 16; index += 1) {
          if (index === 4) {
            continue;
          }
          state.reg[index] = gpr[index] ?? 0n;
        }
        state.reg[4] = pending.sp;
        state.rip = pending.pc;
        const flags = pending.flags;
        if ((flags & 0x20n) === 0n || (flags >> 6n) !== 0n) {
          return "fault";
        }
        state.cf = (flags & 1n) !== 0n;
        state.zf = (flags & 2n) !== 0n;
        state.sf = (flags & 4n) !== 0n;
        state.of = (flags & 8n) !== 0n;
        state.pf = (flags & 16n) !== 0n;
        const restore = pending.restore;
        pending.restore = null;
        if (restore !== null) {
          await restore();
        }
        noteIrqReturn(ordinal, state.reg[4], canarySame[ordinal] ?? false);
        if (checkedEntry(timerDebugCounts[ordinal]) < 3) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 1999, checkedEntry(timerDebugCounts[ordinal]));
          for (let index = 0; index < 16; index += 1) {
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2000 + index, state.reg[index] ?? 0n);
          }
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2016, state.rip);
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2017, state.reg[4] & 0xffffffffffffffffn);
        }
        timerDebugCounts[ordinal] = checkedEntry(timerDebugCounts[ordinal]) + 1;
        pending.valid = false;
        timerInTrap[ordinal] = false;
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, 4);
        return "cont";
      }

      function readReg(state: NativeState, regs: readonly number[], index: number): bigint | null {
        const slot = regs[index];
        if (slot === undefined) {
          return null;
        }
        return state.reg[slot] ?? null;
      }

      /**
       * 兼容任务的 0F 05。
       * 帧写到尾区页 0，再以服务号 27 通知监督核。回复寄存器只是把保持位交回去，续跑时改读这帧。
       */
      async function trapCompat(ordinal: number, state: NativeState): Promise<boolean> {
        await nativeWriteSpan(ordinal, BigInt(MapEndBits), encodeCompatFrame(state));
        return nativeSvc(ordinal, 27n, NativeRax);
      }

      /**
       * 做完一条 0F 3F。
       * 成功才把指令指针改到下一条。系统调用留下等待，yield 留下停止。
       * 装入、卸下、划定、抄槽和接入要等访存结束，所以这里是异步的。
       */
      async function applyEscape(
        ordinal: number,
        state: NativeState,
        escape: NativeEscape,
      ): Promise<"cont" | "wait" | "yield" | "fault"> {
        const regs = escape.regs;
        if (escape.opcode === NativeEscapeCore) {
          const dest = regs[0];
          if (dest === undefined) {
            return "fault";
          }
          state.reg[dest] = BigInt(ordinal);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeGate) {
          if (!nativeGate(ordinal)) {
            return "fault";
          }
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapePass) {
          const target = readReg(state, regs, 0);
          const data = readReg(state, regs, 1);
          if (target === null || data === null) {
            return "fault";
          }
          nativePass(ordinal, target, data);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeTake) {
          const foundIndex = regs[0];
          const valueIndex = regs[1];
          if (foundIndex === undefined || valueIndex === undefined) {
            return "fault";
          }
          const taken = nativeTake(ordinal);
          state.reg[foundIndex] = taken.found;
          state.reg[valueIndex] = taken.value;
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeSvc) {
          const reply = regs[0];
          const service = readReg(state, regs, 1);
          if (reply === undefined || service === null) {
            return "fault";
          }
          /* 服务 28 的退出码在 native home+128；调试打开时一次读回 8 个八位组。 */
          if (service === 28n && traceEnabled()) {
            /* 同步快照，避免 await 后 bound 被换掉。 */
            const home = readBoundOrigin(ordinal);
            if (home !== 0n) {
              try {
                const bytes = await nativeReadSpan(ordinal, home + 128n, 8);
                let code = 0n;
                for (let index = 0; index < 8; index += 1) {
                  code |= BigInt(bytes[index] ?? 0) << BigInt(index * 8);
                }
                traceInstant(TraceOp.ProcessExit, TraceLayer.Sched, ordinal, Number(code & 0xffffn), 0);
              } catch {
                /* 读不到就保留原有退出路径。 */
              }
            }
          }
          if (!nativeSvc(ordinal, service, reply)) {
            /* 指针留在这条调用上。让出之后监督核先把保持位取走，再调度回来重试。 */
            nativeYield(ordinal);
            return "yield";
          }
          state.rip = escape.next;
          return "wait";
        }
        if (escape.opcode === NativeEscapeSchedule) {
          const target = readReg(state, regs, 0);
          if (target === null) {
            return "fault";
          }
          nativeSchedule(ordinal, target);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeRelease) {
          const target = readReg(state, regs, 0);
          if (target === null) {
            return "fault";
          }
          await nativeRelease(ordinal, target);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeBound) {
          const target = readReg(state, regs, 0);
          const origin = readReg(state, regs, 1);
          const length = readReg(state, regs, 2);
          if (target === null || origin === null || length === null) {
            return "fault";
          }
          await nativeBound(ordinal, target, origin, length);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeSlice) {
          const count = readReg(state, regs, 0);
          if (count === null) {
            return "fault";
          }
          nativeSlice(ordinal, count);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeYield) {
          state.rip = escape.next;
          nativeYield(ordinal);
          return "yield";
        }
        if (escape.opcode === NativeEscapeSmpLoad) {
          if (state.compat) return "fault";
          const dest = regs[0];
          const offset = readReg(state, regs, 1);
          const index = offset === null ? null : smpLockIndex(offset);
          if (dest === undefined || index === null) return "fault";
          state.reg[dest] = Atomics.load(smpLockView(), index);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeSmpStore) {
          if (state.compat) return "fault";
          const offset = readReg(state, regs, 0);
          const value = readReg(state, regs, 1);
          const index = offset === null ? null : smpLockIndex(offset);
          if (index === null || value === null) return "fault";
          Atomics.store(smpLockView(), index, value);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeSmpCas) {
          if (state.compat) return "fault";
          const dest = regs[0];
          const offset = readReg(state, regs, 1);
          const expected = readReg(state, regs, 2);
          const desired = readReg(state, regs, 3);
          const index = offset === null ? null : smpLockIndex(offset);
          if (dest === undefined || index === null || expected === null || desired === null) return "fault";
          const old = Atomics.compareExchange(smpLockView(), index, expected, desired);
          state.reg[dest] = old === expected ? 0n : 1n;
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeSmpAdd) {
          if (state.compat) return "fault";
          const dest = regs[0];
          const offset = readReg(state, regs, 1);
          const delta = readReg(state, regs, 2);
          const index = offset === null ? null : smpLockIndex(offset);
          if (dest === undefined || index === null || delta === null) return "fault";
          state.reg[dest] = Atomics.add(smpLockView(), index, delta);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeQuery) {
          const dest = regs[0];
          const seat = readReg(state, regs, 1);
          const field = readReg(state, regs, 2);
          const index = readReg(state, regs, 3);
          if (dest === undefined || seat === null || field === null || index === null) {
            return "fault";
          }
          const queried = nativeQuery(ordinal, seat, field, index);
          const value = typeof queried === "bigint" ? queried : await queried;
          state.reg[dest] = value;
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeInstall) {
          let target = readReg(state, regs, 0);
          const address = readReg(state, regs, 1);
          const length = readReg(state, regs, 2);
          if (target === null || address === null || length === null) {
            return "fault";
          }
          /* 字面核心号 0 被排到这条 install 后面的 mov r0, imm64。
             调用当时 r0 仍是刚重载的长度，和长度寄存器相同，且不是核心编号。
             下一条若是 mov r0, 0..15，那个立即数才是目标核心。 */
          if (target === length && (target < 0n || target > 15n)) {
            const program = readNativeProgram(ordinal);
            if (program !== null) {
              const next = Number((escape.next - program.base) / 8n);
              const image = program.code;
              if (Number.isSafeInteger(next) && next >= 0 && next + 10 <= image.length
                && image[next] === 0x48 && image[next + 1] === 0xb8) {
                let immediate = 0n;
                for (let step = 0; step < 8; step += 1) {
                  immediate |= BigInt(image[next + 2 + step] ?? 0) << BigInt(step * 8);
                }
                if (immediate >= 0n && immediate <= 15n) {
                  target = immediate;
                }
              }
            }
          }
          await nativeInstall(ordinal, target, address, length);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeAdmit) {
          const target = readReg(state, regs, 0);
          const address = readReg(state, regs, 1);
          const length = readReg(state, regs, 2);
          if (target === null || address === null || length === null) {
            return "fault";
          }
          await nativeAdmit(ordinal, target, address, length);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeCapture) {
          const target = readReg(state, regs, 0);
          const slot = readReg(state, regs, 1);
          if (target === null || slot === null) {
            return "fault";
          }
          await nativeCapture(ordinal, target, slot);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeRestore) {
          const target = readReg(state, regs, 0);
          const slot = readReg(state, regs, 1);
          if (target === null || slot === null) {
            return "fault";
          }
          await nativeRestore(ordinal, target, slot);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeHertz) {
          const target = readReg(state, regs, 0);
          const hertz = readReg(state, regs, 1);
          if (target === null || hertz === null) {
            return "fault";
          }
          nativeHertz(ordinal, target, hertz);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeAttach) {
          const dest = regs[0];
          const target = readReg(state, regs, 1);
          const address = readReg(state, regs, 2);
          const length = readReg(state, regs, 3);
          if (dest === undefined || target === null || address === null || length === null) {
            return "fault";
          }
          state.reg[dest] = await nativeAttach(ordinal, target, address, length);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapePresent) {
          await nativePresent(ordinal);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeCharacter) {
          const x = readReg(state, regs, 0);
          const y = readReg(state, regs, 1);
          const code = readReg(state, regs, 2);
          const foreground = readReg(state, regs, 3);
          const background = readReg(state, regs, 4);
          if (x === null || y === null || code === null || foreground === null || background === null) {
            return "fault";
          }
          await nativeCharacter(ordinal, x, y, code, foreground, background);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeAccel) {
          const dest = regs[0];
          const operation = readReg(state, regs, 1);
          const a = readReg(state, regs, 2);
          const b = readReg(state, regs, 3);
          const c = readReg(state, regs, 4);
          const d = readReg(state, regs, 5);
          if (dest === undefined || operation === null || a === null || b === null || c === null || d === null) {
            return "fault";
          }
          state.reg[dest] = await nativeAccel(ordinal, operation, a, b, c, d);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeExchange) {
          const port = readReg(state, regs, 0);
          const direction = readReg(state, regs, 1);
          const data = readReg(state, regs, 2);
          const dest = regs[2];
          if (port === null || direction === null || data === null || dest === undefined) {
            return "fault";
          }
          state.reg[dest] = await nativeExchange(ordinal, port, direction, data);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeCarry) {
          const dest = regs[0];
          const port = readReg(state, regs, 1);
          const handle = readReg(state, regs, 2);
          const offset = readReg(state, regs, 3);
          const address = readReg(state, regs, 4);
          const count = readReg(state, regs, 5);
          if (dest === undefined || port === null || handle === null || offset === null || address === null || count === null) {
            return "fault";
          }
          state.reg[dest] = await nativeCarry(ordinal, port, handle, offset, address, count);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeOffer) {
          const dest = regs[0];
          const port = readReg(state, regs, 1);
          const request = readReg(state, regs, 2);
          const length = readReg(state, regs, 3);
          const reply = readReg(state, regs, 4);
          const limit = readReg(state, regs, 5);
          if (dest === undefined || port === null || request === null || length === null || reply === null || limit === null) {
            return "fault";
          }
          state.reg[dest] = await nativeOffer(ordinal, port, request, length, reply, limit);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeFill) {
          const dest = regs[0];
          const port = readReg(state, regs, 1);
          const address = readReg(state, regs, 2);
          const count = readReg(state, regs, 3);
          if (dest === undefined || port === null || address === null || count === null) {
            return "fault";
          }
          state.reg[dest] = await nativeFill(ordinal, port, address, count);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapePortState) {
          const dest = regs[0];
          const port = readReg(state, regs, 1);
          if (dest === undefined || port === null) {
            return "fault";
          }
          state.reg[dest] = await nativePortState(ordinal, port);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapePortChar) {
          const dest = regs[0];
          const port = readReg(state, regs, 1);
          const offset = readReg(state, regs, 2);
          if (dest === undefined || port === null || offset === null) {
            return "fault";
          }
          state.reg[dest] = await nativePortChar(ordinal, port, offset);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapePortByte) {
          const dest = regs[0];
          const port = readReg(state, regs, 1);
          const field = readReg(state, regs, 2);
          const offset = readReg(state, regs, 3);
          if (dest === undefined || port === null || field === null || offset === null) {
            return "fault";
          }
          state.reg[dest] = await nativePortByte(ordinal, port, field, offset);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeMap) {
          const dest = regs[0];
          const port = readReg(state, regs, 1);
          const handle = readReg(state, regs, 2);
          const length = readReg(state, regs, 3);
          if (dest === undefined || port === null || handle === null || length === null) {
            return "fault";
          }
          state.reg[dest] = await nativeMap(ordinal, port, handle, length);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeUnmap) {
          const address = readReg(state, regs, 0);
          const length = readReg(state, regs, 1);
          if (address === null || length === null) {
            return "fault";
          }
          await nativeUnmap(ordinal, address, length);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeInbox) {
          const foundIndex = regs[0];
          const valueIndex = regs[1];
          if (foundIndex === undefined || valueIndex === undefined) {
            return "fault";
          }
          const taken = await nativeInbox(ordinal);
          state.reg[foundIndex] = taken.found;
          state.reg[valueIndex] = taken.value;
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeDwell) {
          const milliseconds = readReg(state, regs, 0);
          if (milliseconds === null) {
            return "fault";
          }
          /* Bare kernels use dwell 0 as memory::fence: publish the core's
             pending guest stores before the next wait boundary. */
          await nativeDwell(ordinal, milliseconds);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeTrapArm) {
          const dest = regs[0];
          const top = readReg(state, regs, 1);
          if (dest === undefined || top === null) {
            return "fault";
          }
          if (checkedEntry(timerInTrap[ordinal]) || checkedEntry(pendingTraps[ordinal]).valid || checkedEntry(externalTraps[ordinal]).length > 0) {
            state.reg[dest] = -16n;
            state.rip = escape.next;
            return "cont";
          }
          let entryPc = nativeTimerEntry(ordinal);
          const tvbr = nativeTvbrBase(ordinal);
          if (tvbr !== 0n) {
            let entry: Uint8Array;
            try {
              entry = await nativeReadSpan(ordinal, tvbr + 0x11n * 128n, 16);
            } catch {
              state.reg[dest] = -5n;
              state.rip = escape.next;
              return "cont";
            }
            if (entry.length !== 16) {
              state.reg[dest] = -5n;
              state.rip = escape.next;
              return "cont";
            }
            const view = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);
            const pc = view.getBigUint64(0, true);
            const flags = view.getBigUint64(8, true);
            /* ADR-002 D2：bit0 K-only；bits1-2 栈模式，1 = 每 CPU IRQ 栈；其余保留位必须 0。 */
            if (pc === 0n || pc >= (1n << 35n) || pc % 8n !== 0n
              || (flags & 0x1n) === 0n
              || ((flags >> 1n) & 3n) !== 1n
              || (flags & ~0x1fn) !== 0n) {
              state.reg[dest] = -22n;
              state.rip = escape.next;
              return "cont";
            }
            nativeSetTimerEntry(ordinal, pc);
            entryPc = pc;
          }
          if (entryPc === 0n) {
            state.reg[dest] = -2n;
            state.rip = escape.next;
            return "cont";
          }
          if (!validTimerStackTop(ordinal, top)) {
            state.reg[dest] = -22n;
            state.rip = escape.next;
            return "cont";
          }
          timerArmed[ordinal] = true;
          timerStackTopBits[ordinal] = top;
          timerNextNs[ordinal] = nowNs();
          timerLastCheckNs[ordinal] = 0n;
          timerLost[ordinal] = 0;
          timerLateMaxNs[ordinal] = 0n;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, 1);
          state.reg[dest] = 0n;
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeTrapDisarm) {
          timerArmed[ordinal] = false;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, 2);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeApBoot) {
          const dest = regs[0];
          const record = readReg(state, regs, 1);
          if (dest === undefined || record === null) {
            return "fault";
          }
          state.reg[dest] = BigInt(await nativeApBoot(ordinal, record));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeApBootDirect) {
          const dest = regs[0];
          const core = readReg(state, regs, 1);
          if (dest === undefined || core === null) {
            return "fault";
          }
          state.reg[dest] = BigInt(await nativeApBootDirect(ordinal, Number(core)));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeApBootCore) {
          const dest = regs[0];
          const core = readReg(state, regs, 1);
          const record = readReg(state, regs, 2);
          if (dest === undefined || core === null || record === null) {
            return "fault";
          }
          state.reg[dest] = BigInt(await nativeApBootCore(ordinal, Number(core), record));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeTvbrGet) {
          const dest = regs[0];
          if (dest === undefined) {
            return "fault";
          }
          /* U 模式（compat）读写 TVBR 是 #PRIV；这里直接 fault。 */
          if (state.compat) {
            return "fault";
          }
          state.reg[dest] = nativeTvbrBase(ordinal);
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeTvbrSet) {
          const dest = regs[0];
          const base = readReg(state, regs, 1);
          if (dest === undefined || base === null) {
            return "fault";
          }
          if (state.compat) {
            return "fault";
          }
          state.reg[dest] = BigInt(nativeTvbrSet(ordinal, base));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeZapTrapLoad) {
          const dest = regs[0];
          const core = readReg(state, regs, 1);
          const vector = readReg(state, regs, 2);
          const address = readReg(state, regs, 3);
          const length = readReg(state, regs, 4);
          if (dest === undefined || core === null || vector === null || address === null || length === null) {
            return "fault";
          }
          state.reg[dest] = BigInt(await zapTrapLoad(ordinal, Number(core), Number(vector), address, Number(length)));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeZapTrapArm) {
          const dest = regs[0];
          const core = readReg(state, regs, 1);
          const interval = readReg(state, regs, 2);
          if (dest === undefined || core === null || interval === null) {
            return "fault";
          }
          state.reg[dest] = BigInt(await zapTrapArm(ordinal, Number(core), Number(interval)));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeZapTrapDisarm) {
          const dest = regs[0];
          const core = readReg(state, regs, 1);
          if (dest === undefined || core === null) {
            return "fault";
          }
          state.reg[dest] = BigInt(zapTrapDisarm(ordinal, Number(core)));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeIpiSend) {
          const dest = regs[0];
          const core = readReg(state, regs, 1);
          const vector = readReg(state, regs, 2);
          const payload = readReg(state, regs, 3);
          if (dest === undefined || core === null || vector === null || payload === null) {
            return "fault";
          }
          state.reg[dest] = BigInt(await zapIpiSend(ordinal, Number(core), Number(vector), payload));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeOnlineMask) {
          const dest = regs[0];
          if (dest === undefined) {
            return "fault";
          }
          state.reg[dest] = BigInt(zapOnlineMask(ordinal));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeZapTrapStats) {
          const dest = regs[0];
          const core = readReg(state, regs, 1);
          if (dest === undefined || core === null) {
            return "fault";
          }
          state.reg[dest] = zapTrapStats(ordinal, Number(core));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeIrqMask || escape.opcode === NativeEscapeIrqUnmask
          || escape.opcode === NativeEscapeIrqEoi) {
          if (state.compat) {
            return "fault";
          }
          const dest = regs[0];
          const lineValue = readReg(state, regs, 1);
          if (dest === undefined || lineValue === null) {
            return "fault";
          }
          const line = Number(lineValue);
          const result = escape.opcode === NativeEscapeIrqMask
            ? maskCpuIrq(ordinal, line)
            : escape.opcode === NativeEscapeIrqUnmask
              ? unmaskCpuIrq(ordinal, line)
              : eoiCpuIrq(ordinal, line);
          state.reg[dest] = result.ok ? 0n : -22n;
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeIrqNesting) {
          if (state.compat) {
            return "fault";
          }
          const dest = regs[0];
          if (dest === undefined) {
            return "fault";
          }
          state.reg[dest] = BigInt(cpuIrqNest(ordinal));
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeIrqWaitGeneration || escape.opcode === NativeEscapeIrqWaitActive
          || escape.opcode === NativeEscapeIrqWaitComplete || escape.opcode === NativeEscapeIrqWaitTake) {
          if (state.compat) {
            return "fault";
          }
          const dest = regs[0];
          const cpuValue = readReg(state, regs, 1);
          const lineValue = readReg(state, regs, 2);
          if (dest === undefined || cpuValue === null || lineValue === null) {
            return "fault";
          }
          const cpu = Number(cpuValue);
          const line = Number(lineValue);
          if (escape.opcode === NativeEscapeIrqWaitComplete) {
            const completed = irqWaitComplete(cpu, line);
            const first = completed.woken[0];
            state.reg[dest] = BigInt(first === undefined ? 0 : first.taskId);
          } else if (escape.opcode === NativeEscapeIrqWaitTake) {
            const waiter = irqWaitTake(cpu, line);
            state.reg[dest] = BigInt(waiter?.taskId ?? 0);
          } else {
            state.reg[dest] = BigInt(escape.opcode === NativeEscapeIrqWaitGeneration
              ? irqWaitGeneration(cpu, line)
              : irqWaitActive(cpu, line));
          }
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeIrqWaitArm) {
          if (state.compat) {
            return "fault";
          }
          const dest = regs[0];
          const cpuValue = readReg(state, regs, 1);
          const lineValue = readReg(state, regs, 2);
          const taskValue = readReg(state, regs, 3);
          const tokenValue = readReg(state, regs, 4);
          const generationValue = readReg(state, regs, 5);
          if (dest === undefined || cpuValue === null || lineValue === null || taskValue === null
            || tokenValue === null || generationValue === null) {
            return "fault";
          }
          const result = irqWaitArm(Number(cpuValue), Number(lineValue), Number(taskValue), Number(tokenValue), Number(generationValue));
          const code = result.status === "ARMED" ? 0n
            : result.status === "ALREADY_COMPLETED" ? 1n
              : -22n;
          state.reg[dest] = code;
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeIrqWaitCancel) {
          if (state.compat) {
            return "fault";
          }
          const dest = regs[0];
          const waiterValue = readReg(state, regs, 1);
          if (dest === undefined || waiterValue === null) {
            return "fault";
          }
          state.reg[dest] = irqWaitCancel(Number(waiterValue)) === null ? 0n : 1n;
          state.rip = escape.next;
          return "cont";
        }
        if (escape.opcode === NativeEscapeTrapReturn) {
          const frame = readReg(state, regs, 0);
          if (frame === null) {
            return "fault";
          }
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 99, 3);
          return await trapReturnFromShadow(ordinal, state);
        }
        return "fault";
      }

      /**
       * 核心已经在执行。
       * preload 有值时先写进线性位元再读回。空则从当前指令指针读回续跑所需的字节。
       * 系统调用会留下执行中；其余结束时核心停止。
       */
      async function runPrepared(
        ordinal: number,
        state: NativeState,
        baseBit: bigint,
        preload: Uint8Array | null,
      ): Promise<NativeStop> {
        const memory = new Uint8Array(windowOctets);
        const dirty = new Uint8Array(windowOctets);
        let saved: readonly bigint[] | null = null;
        let waiting = false;
        try {
          saved = await savedRegisters(ordinal);
          if (preload !== null) {
            memory.set(preload, 0);
            for (let index = 0; index < preload.length; index += 1) {
              await writeOctet(ordinal, baseBit + BigInt(index) * 8n, memory[index] ?? 0);
            }
            for (let index = 0; index < preload.length; index += 1) {
              memory[index] = await readOctet(ordinal, baseBit + BigInt(index) * 8n);
            }
          } else {
            const origin = Number((state.rip - baseBit) / 8n);
            if (!Number.isInteger(origin) || origin < 0 || origin + resumeOctets > windowOctets) {
              return { kind: "fault", state };
            }
            for (let index = 0; index < resumeOctets; index += 1) {
              memory[origin + index] = await readOctet(ordinal, baseBit + BigInt(origin + index) * 8n);
            }
          }
        const port: NativeOctetPort = {
            limitBit: baseBit + BigInt(windowOctets) * 8n,
            loadWide(bit: bigint, count: number) {
              const access = CpuIrqRoot.Hardware.Cpu.zirq1MmioRead(bit, count * 8, state.compat);
              return access.hit ? { hit: true, ok: access.ok, value: access.value } : null;
            },
            storeWide(bit: bigint, count: number, value: bigint) {
              const access = CpuIrqRoot.Hardware.Cpu.zirq1MmioWrite(bit, count * 8, value, state.compat);
              return access.hit ? { hit: true, ok: access.ok } : null;
            },
            load(bit: bigint): number {
              if (bit < baseBit || !nativeBitAllowed(ordinal, bit, 8)) {
                return -1;
              }
              const index = Number((bit - baseBit) / 8n);
              if (!Number.isInteger(index) || index < 0 || index >= windowOctets) {
                return -1;
              }
              return memory[index] ?? 0;
            },
            store(bit: bigint, value: number): void {
              if (bit < baseBit || !nativeBitAllowed(ordinal, bit, 8)) {
                return;
              }
              const index = Number((bit - baseBit) / 8n);
              if (!Number.isInteger(index) || index < 0 || index >= windowOctets) {
                return;
              }
              memory[index] = value;
              dirty[index] = 1;
            },
          };
          let steps = 0;
          let stopped: NativeStop = { kind: "fault", state };
          const tracing = traceEnabled();
          while (steps < 64) {
            steps += 1;
            /*
             * runPrepared 的 port 只覆盖当前栈附近的 528 字节窗口，
             * 够不到 timerTrapEntry 所在代码页，也没有 CompilerSp/CompilerFrame
             * 的同步 shadow。timer 注入只发生在 runNativeImage；这里的到期
             * timer 由下一次 runNativeImage 检查点接手（见 maybeTimer 的
             * captureShadow === null 分支），不会丢失，也不会破坏编译器帧。
             */
            if (tracing) {
              noteNativeInsn(ordinal, state, Number(baseBit), 1);
            }
            const outcome = stepNative(state, port);
            if (outcome === "halt") {
              nativeReachedHalt(ordinal);
              stopped = { kind: "halt", state };
              break;
            }
            if (outcome === "cont") {
              continue;
            }
            if (outcome === "fault") {
              stopped = { kind: "fault", state };
              break;
            }
            if (outcome === "syscall") {
              const posted = await trapCompat(ordinal, state);
              if (!posted) {
                /* 0F 05 已经走过。退回这两字节，让出后从同一条再试。 */
                state.rip -= 2n;
                nativeYield(ordinal);
                stopped = { kind: "yield", state };
                break;
              }
              waiting = true;
              stopped = { kind: "wait", state };
              break;
            }
            const applied = await applyEscape(ordinal, state, outcome);
            if (applied === "fault") {
              stopped = { kind: "fault", state };
              break;
            }
            if (applied === "wait") {
              waiting = true;
              stopped = { kind: "wait", state };
              break;
            }
            if (applied === "yield") {
              stopped = { kind: "yield", state };
              break;
            }
          }
          for (let index = 0; index < windowOctets; index += 1) {
            if (dirty[index] === 1) {
              await writeOctet(ordinal, baseBit + BigInt(index) * 8n, memory[index] ?? 0);
            }
          }
          adoptNativeFrame(ordinal, state);
          noteNativeWindow(ordinal, baseBit);
          return stopped;
        } finally {
          if (saved !== null) {
            await restoreRegisters(ordinal, saved);
          }
          if (!waiting) {
            endNative(ordinal);
          }
        }
      }

      /**
       * 把 image 写到 baseBit，读回后再按位地址执行。
       * 停机或失败后核心停止。系统调用则保持执行中，等调度写入回复。
       */
      export async function runNativeOnCore(
        ordinal: number,
        image: Uint8Array,
        state: NativeState,
        baseBit: bigint,
      ): Promise<NativeStop> {
        if (image.length > windowOctets || baseBit % 8n !== 0n) {
          return { kind: "fault", state };
        }
        beginNative(ordinal);
        return runPrepared(ordinal, state, baseBit, image);
      }

      /**
       * 跑装入时抄下的整段原生代码。
       * 取指不看后来的 bound。数据访存先落在这一侧的缓冲里，一条指令成功后再写回。
       * 节拍、抢占和时间片与 ZAP 序列同一套。
       */
      async function runNativeImage(ordinal: number): Promise<void> {
        const program = readNativeProgram(ordinal);
        if (program === null) {
          throw new Error("native image cannot start");
        }
        enterNativeImage(ordinal);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2018, 100);
        const state = program.state;
        const code = program.code;
        const base = program.base;
        const codeGeneration = program.generation;
        const dataMetrics = nativeDataMetrics[ordinal] ?? freshNativeDataMetrics();
        if (nativeReplyPending(ordinal)) {
          const reply = acceptNativeReply(ordinal);
          if (state.compat) {
            const frameBytes = await nativeReadSpan(ordinal, BigInt(MapEndBits), 152);
            if (!applyCompatFrame(state, frameBytes)) {
              leaveNativeImage(ordinal);
              /* 帧读回时要能看见是哪一个字不合法：rip 低于用户页或越出尾区都走这一支。 */
              const view = new DataView(frameBytes.buffer, frameBytes.byteOffset, frameBytes.byteLength);
              const badRip = frameBytes.length >= 136 ? view.getBigUint64(16 * 8, true) : 0n;
              const badRax = frameBytes.length >= 8 ? view.getBigUint64(0, true) : 0n;
              throw new Error(`native syscall cannot resume (rip=0x${badRip.toString(16)} rax=0x${badRax.toString(16)} octets=${String(frameBytes.length)})`);
            }
          } else {
            const slot = state.reg[reply.reg];
            if (slot === undefined) {
              leaveNativeImage(ordinal);
              throw new Error("native syscall cannot resume");
            }
            state.reg[reply.reg] = reply.value;
          }
        }
        /*
         * 一页六万多个八位组如果各占一条表项，表会留在老生代。
         * 核心 2 升到 100 MHz 时取指分配很快，垃圾回收会把 CPU 线程停住大约 100 毫秒。
         * 固件的 dwell 排在同一条线程上，设置画面就跟着停。降回 30 Hz 时几乎不再分配，回收也不来。
         * 整页放进一块字节数组，回收不再扫这张大表。频率仍由客程序自己改。
         */
        const pageOctets = 65536n;
        const pageMask = pageOctets - 1n;
        const pageOctetsN = 65536;
        const pageMaskN = 65535;
        const pageBaseN = (value: number): number => value - (value % pageOctetsN);
        const pageOffsetN = (value: number): number => value % pageOctetsN;
        const pageCeilN = (value: number): number => value + ((pageOctetsN - (value % pageOctetsN)) % pageOctetsN);
        /* 键盘环在位址 6528 的次数和 6656 起五个槽，到 7296 为止。
           缓存下标是八位组。7296 是引导阶段字，不能算进环里。 */
        const keyRingCount = 6528 / 8;
        const keyRingSlots = 6656 / 8;
        const keyRingSlotsEnd = 7296 / 8;
        const keyRingOctet = (index: number): boolean => {
          if (index >= keyRingCount && index < keyRingCount + 8) {
            return true;
          }
          return index >= keyRingSlots && index < keyRingSlotsEnd;
        };
        /* 页键用安全整数。大整数做键时，每次取数都要散列一个堆对象，监督核的循环会被这截拖住。
           trng0 单独一格：整页读回去的 STATUS 是 0，重播种会当成没就绪然后关闭。 */
        const trngGate = TrngGateRoot.Hardware.Cpu.createTrngGate();
        const splitAroundTrng = TrngGateRoot.Hardware.Cpu.splitAroundTrng;
        const clkGate = ClkGateRoot.Hardware.Cpu.createClkGate();
        const splitAroundClk = ClkGateRoot.Hardware.Cpu.splitAroundClk;
        const dmaGate = DmaGateRoot.Hardware.Cpu.createDmaGate();
        const splitAroundDma = DmaGateRoot.Hardware.Cpu.splitAroundDma;
        const zxd2Gate = Zxd2GateRoot.Hardware.Cpu.createZxd2Gate();
        const splitAroundZxd2 = Zxd2GateRoot.Hardware.Cpu.splitAroundZxd2;
        const iommuGate = IommuGateRoot.Hardware.Cpu.createIommuGate();
        const splitAroundIommu = IommuGateRoot.Hardware.Cpu.splitAroundIommu;
        const pages = new Map<number, Uint8Array>();
        const sparse = new Map<number, number>();
        const sparsePages = new Map<number, number>();
        let sparseHigh = 0;
        const sparseSet = (key: number, value: number): void => {
          if (!sparse.has(key)) {
            const page = pageBaseN(key);
            sparsePages.set(page, (sparsePages.get(page) ?? 0) + 1);
            if (key >= 1024) {
              sparseHigh += 1;
            }
          }
          sparse.set(key, value);
        };
        const sparseDel = (key: number): void => {
          if (sparse.delete(key)) {
            const page = pageBaseN(key);
            const left = (sparsePages.get(page) ?? 1) - 1;
            if (left <= 0) {
              sparsePages.delete(page);
            } else {
              sparsePages.set(page, left);
            }
            if (key >= 1024) {
              sparseHigh -= 1;
            }
          }
        };
        const sparseClear = (): void => {
          sparse.clear();
          sparsePages.clear();
          sparseHigh = 0;
        };
        const sharedOctet = BigInt(RelocateDataFloor) / 8n;
        const sharedN = Number(sharedOctet);
        const ownN = Number((BigInt(RelocateDataFloor) + BigInt(ordinal) * BigInt(RelocateSlotBits)) / 8n);
        const ownEndN = ownN + Number(BigInt(RelocateSlotBits) / 8n);
        /** 低地址共享邮箱单独一张表，mailboxOnly flush 不再扫描高地址正文。 */
        const dirtyLow = new Set<number>();
        /** 高地址正文按 64 KiB 页分组，每页 64 KiB 位图 + 稠密清单；按页 flush 只碰那一页。 */
        interface DirtyPage {
          bits: Uint32Array;
          list: number[];
          count: number;
        }
        const dirtyHigh = new Map<number, DirtyPage>();
        let dirtyHighCount = 0;
        const dirtyPageBit = (index: number): number => 1 << (index & 31);
        const markDirtyOctet = (index: number): void => {
          if (index < sharedN) {
            dirtyLow.add(index);
            return;
          }
          const base = pageBaseN(index);
          let page = dirtyHigh.get(base);
          if (page === undefined) {
            page = { bits: new Uint32Array(pageOctetsN >>> 5), list: [], count: 0 };
            dirtyHigh.set(base, page);
          }
          const offset = index - base;
          const word = offset >>> 5;
          const bit = dirtyPageBit(index);
          const old = page.bits[word] ?? 0;
          if ((old & bit) === 0) {
            page.bits[word] = old | bit;
            page.list.push(index);
            page.count += 1;
            dirtyHighCount += 1;
          }
        };
        const markDirtyRun = (octet: number, count: number): void => {
          if (octet >= ownKeepStart && octet + count <= ownKeepStop) {
            for (let index = octet; index < octet + count; index += 1) {
              ownDirty.add(index);
            }
            return;
          }
          if (octet + count <= sharedN) {
            for (let index = octet; index < octet + count; index += 1) {
              dirtyLow.add(index);
            }
            return;
          }
          const base = pageBaseN(octet);
          let page = dirtyHigh.get(base);
          if (page === undefined) {
            page = { bits: new Uint32Array(pageOctetsN >>> 5), list: [], count: 0 };
            dirtyHigh.set(base, page);
          }
          for (let index = octet; index < octet + count; index += 1) {
            const offset = index - base;
            const word = offset >>> 5;
            const bit = dirtyPageBit(index);
            const old = page.bits[word] ?? 0;
            if ((old & bit) === 0) {
              page.bits[word] = old | bit;
              page.list.push(index);
              page.count += 1;
              dirtyHighCount += 1;
            }
          }
        };
        const unmarkDirtyOctet = (index: number): void => {
          if (index < sharedN) {
            dirtyLow.delete(index);
            return;
          }
          const base = pageBaseN(index);
          const page = dirtyHigh.get(base);
          if (page === undefined) {
            return;
          }
          const offset = index - base;
          const word = offset >>> 5;
          const bit = dirtyPageBit(index);
          const old = page.bits[word] ?? 0;
          if ((old & bit) !== 0) {
            page.bits[word] = old & ~bit;
            page.count -= 1;
            dirtyHighCount -= 1;
            if (page.count === 0) {
              dirtyHigh.delete(base);
            } else if (page.list.length > 64 && page.count * 2 < page.list.length) {
              page.list = page.list.filter((octet): boolean => {
                const at = octet - base;
                return (((page.bits[at >>> 5] ?? 0) & dirtyPageBit(octet)) !== 0);
              });
            }
          }
        };
        const dirtyHas = (index: number): boolean => {
          if (index < sharedN) {
            return dirtyLow.has(index);
          }
          const base = pageBaseN(index);
          const page = dirtyHigh.get(base);
          if (page === undefined) {
            return false;
          }
          return (((page.bits[(index - base) >>> 5] ?? 0) & dirtyPageBit(index)) !== 0);
        };
        /** 本核窗口里改过的字节。送邮箱和调度时不走这张表，避免每次按键都扫一遍控制台。 */
        const ownDirty = new Set<number>();
        /* 大块搬运不逐字节进 Set；这里只记区间，flush 时再合并。 */
        const bulkDirty = new BulkRanges();
        const bulkOwnDirty = new BulkRanges();
        const markBulkRange = (start: number, bytes: number): void => {
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(bytes) || bytes < 1) {
            return;
          }
          const end = start + bytes;
          if (!Number.isSafeInteger(end)) {
            return;
          }
          if (start < ownKeepStart) {
            bulkDirty.addRange(start, Math.min(end, ownKeepStart) - start);
          }
          const ownStart = Math.max(start, ownKeepStart);
          const ownEnd = Math.min(end, ownKeepStop);
          if (ownStart < ownEnd) {
            bulkOwnDirty.addRange(ownStart, ownEnd - ownStart);
          }
          if (end > ownKeepStop) {
            const sharedStart = Math.max(start, ownKeepStop);
            bulkDirty.addRange(sharedStart, end - sharedStart);
          }
          dataMetrics.dirtyRanges = bulkDirty.size + bulkOwnDirty.size;
        };
        const sparseDeleteRange = (start: number, end: number): void => {
          if (sparse.size === 0 || end <= start) {
            return;
          }
          for (const key of sparse.keys()) {
            if (key >= start && key < end) {
              sparseDel(key);
            }
          }
        };
        const noteDataTime = (startedAt: number): void => {
          const elapsed = performance.now() - startedAt;
          if (elapsed > dataMetrics.maxUninterruptibleMs) {
            dataMetrics.maxUninterruptibleMs = elapsed;
          }
        };
        let waiting = false;
        let hot: Uint8Array | null = null;
        let hotBase = -1;
        let hot2: Uint8Array | null = null;
        let hot2Base = -1;
        let localView: DataView | null = null;
        let localBase = -1;
        const dropPageCache = (): void => {
          if (hot !== null || hot2 !== null) {
            dataMetrics.cacheInvalidations += 1;
          }
          hot = null;
          hotBase = -1;
          hot2 = null;
          hot2Base = -1;
          localView = null;
          localBase = -1;
        };
        const recallNum = (index: number): number | undefined => {
          if (index >= gateFloorOctet && index < gateCeilOctet) {
            if (trngGate.containsOctet(index)) { return undefined; }
            if (clkGate.containsOctet(index)) { return undefined; }
            if (dmaGate.containsOctet(index)) { return undefined; }
            if (zxd2Gate.containsOctet(index)) { return undefined; }
            if (iommuGate.containsOctet(index)) { return undefined; }
          }
          if (keyRingOctet(index)) {
            return sparse.get(index);
          }
          if (index >= 1024 ? sparseHigh > 0 : sparse.size !== 0) {
            const lone = sparse.get(index);
            if (lone !== undefined) {
              return lone;
            }
          }
          const local = index - hotBase;
          if (hot !== null && (local >>> 0) < pageOctetsN) {
            return hot[local];
          }
          const base = pageBaseN(index);
          if (hot2 !== null && base === hot2Base) {
            const page = hot2;
            hot2 = hot;
            hot2Base = hotBase;
            hot = page;
            hotBase = base;
            return page[index - base];
          }
          const page = pages.get(base);
          if (page === undefined) {
            return undefined;
          }
          hot2 = hot;
          hot2Base = hotBase;
          hot = page;
          hotBase = base;
          return page[index - base];
        };
        const forgetRange = (address: bigint, count: bigint): void => {
          if (count <= 0n || address < 0n) {
            return;
          }
          const start = Number(address / 8n);
          const bytes = Number(count);
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(bytes) || bytes < 1) {
            pages.clear();
            sparseClear();
            bulkDirty.clear();
            bulkOwnDirty.clear();
            dropPageCache();
            return;
          }
          const end = start + bytes;
          dropPageCache();
          bulkDirty.removeRange(start, end);
          bulkOwnDirty.removeRange(start, end);
          for (const key of sparse.keys()) {
            if (key >= start && key < end) {
              sparseDel(key);
            }
          }
          const first = pageBaseN(start);
          const last = pageCeilN(end);
          for (let page = first; page < last; page += pageOctetsN) {
            pages.delete(page);
          }
        };
        const recall = (octet: bigint): number | undefined => {
          return recallNum(Number(octet));
        };
        nativeForgetHooks.set(ordinal, (address: bigint, bytes: bigint): void => {
          forgetRange(address, bytes);
        });
        /* 自己的窗口不进脏表。每次 store 都算一遍大整数会把写出拖慢，这里只算一次。 */
        const ownKeepStart = ownN;
        const ownKeepStop = ownEndN;
        /* 核心 2 的数据起点是 1048576 + 2×268435456。档发布在这之后 49152 位，八个八位组。
           49344 位是内核发布的这一轮消息上限，小端 8 个八位组。颗粒游标占到 49343，再往后才是这个字。 */
        const rankPublishN = 67246080;
        const spanWordN = rankPublishN + 24;
        const keep = (index: number, value: number): void => {
          if (index >= gateFloorOctet && index < gateCeilOctet) {
            if (trngGate.containsOctet(index) || clkGate.containsOctet(index)
              || dmaGate.containsOctet(index) || zxd2Gate.containsOctet(index)
              || iommuGate.containsOctet(index)) {
              return;
            }
          }
          const stored = value & 0xff;
          if (index >= rankPublishN && index < rankPublishN + 8) {
            noteCoreRank(index - rankPublishN, stored);
          }
          if (index === rankPublishN + 8) {
            noteMachineHalt(stored);
          }
          const base = pageBaseN(index);
          const page = base === hotBase && hot !== null
            ? hot
            : base === hot2Base && hot2 !== null
              ? hot2
              : pages.get(base);
          if (page !== undefined) {
            if (page !== hot) {
              hot2 = hot;
              hot2Base = hotBase;
              hot = page;
              hotBase = base;
            }
            page[index - base] = stored;
            if (sparse.size !== 0) {
              sparseDel(index);
            }
          } else {
            sparseSet(index, stored);
          }
          if (index >= ownKeepStart && index < ownKeepStop) {
            ownDirty.add(index);
          } else {
            markDirtyOctet(index);
          }
          if (index >= spanWordN && index < spanWordN + 8) {
            let word = 0;
            let high = false;
            for (let step = 0; step < 8; step += 1) {
              const byte = recallNum(spanWordN + step);
              if (byte === undefined) {
                word = -1;
                break;
              }
              if (step < 4) {
                word += byte << (step * 8);
              } else if (byte !== 0) {
                high = true;
              }
            }
            if (word >= 0) {
              noteSpanBudget(high ? 0 : word);
            }
          }
        };
        const install = (origin: bigint, bytes: Uint8Array): void => {
          const originN = Number(origin);
          dropPageCache();
          bulkDirty.removeRange(originN, originN + bytes.length);
          bulkOwnDirty.removeRange(originN, originN + bytes.length);
          if (bytes.length === pageOctetsN && originN % pageOctetsN === 0) {
            pages.set(originN, new Uint8Array(bytes));
            const end = originN + pageOctetsN;
            for (const key of sparse.keys()) {
              if (key >= originN && key < end) {
                sparseDel(key);
              }
            }
            return;
          }
          for (let step = 0; step < bytes.length; step += 1) {
            const octet = originN + step;
            const stored = bytes[step] ?? 0;
            const base = pageBaseN(octet);
            const page = pages.get(base);
            if (page !== undefined) {
              page[octet - base] = stored;
              sparseDel(octet);
            } else {
              sparseSet(octet, stored);
            }
          }
        };
        const flush = async (mailboxOnly = false, onlyPage: bigint | null = null, skipOwn = false): Promise<void> => {
          const includeOwn = !mailboxOnly && !skipOwn;
          if (dirtyLow.size === 0 && dirtyHighCount === 0 && bulkDirty.isEmpty()
            && (!includeOwn || (ownDirty.size === 0 && bulkOwnDirty.isEmpty()))) {
            return;
          }
          /* 连续脏字节收成一段。段与段不相邻时一次消息写回，不再每段等一次主板。
             降频、空转和还没画字形的矩形只送邮箱，数据窗留到取出、调度、查询或字形绘制。
             缺页时只送即将被整页换掉的那一页，别的页继续攒着。
             引导清表的脏字节远超上限，那种调用不会走这条。邮箱每次都送，固件才能看见。 */
          const onlyN = onlyPage === null ? null : Number(onlyPage);
          const pending: number[] = [];
          for (const octet of dirtyLow) {
            pending.push(octet);
          }
          if (!mailboxOnly) {
            const collectPage = (page: DirtyPage): void => {
              for (const octet of page.list) {
                if (skipOwn && octet >= ownN && octet < ownEndN) {
                  continue;
                }
                const offset = pageOffsetN(octet);
                if (((page.bits[offset >>> 5] ?? 0) & dirtyPageBit(octet)) === 0) {
                  continue;
                }
                pending.push(octet);
              }
            };
            if (onlyN === null) {
              for (const page of dirtyHigh.values()) {
                collectPage(page);
              }
            } else {
              const page = dirtyHigh.get(onlyN);
              if (page !== undefined) {
                collectPage(page);
              }
            }
          }
          if (includeOwn) {
            for (const octet of ownDirty) {
              pending.push(octet);
            }
          }
          if (pending.length === 0 && bulkDirty.isEmpty() && bulkOwnDirty.isEmpty()) {
            return;
          }
          pending.sort((left, right): number => left - right);
          const addresses: bigint[] = [];
          const parts: Uint8Array[] = [];
          /* 调用还没返回时，相邻的几个字中间常常空着一两个没改的字节。
             这些字节本核心已经有，并进同一段，一次搬运就能带走整条记录。
             没读过的空洞不能用旧值盖掉，仍从这里切开。调用之外不并空洞。 */
          const holeLimit = serving ? 64 : 0;
          let index = 0;
          while (index < pending.length) {
            const origin = pending[index];
            if (origin === undefined) {
              break;
            }
            let end = origin;
            let scan = index;
            while (scan < pending.length && end - origin < MailboxSpanBytes) {
              const key = pending[scan];
              if (key === undefined) {
                break;
              }
              if (key > end) {
                const gap = key - end;
                if (!Number.isSafeInteger(gap) || gap > holeLimit || key - origin >= MailboxSpanBytes) {
                  break;
                }
                let cached = true;
                for (let step = 0; step < gap; step += 1) {
                  if (recallNum(end + step) === undefined) {
                    cached = false;
                    break;
                  }
                }
                if (!cached) {
                  break;
                }
                end = key;
              }
              while (scan < pending.length && pending[scan] === end && end - origin < MailboxSpanBytes) {
                end += 1;
                scan += 1;
              }
            }
            const count = end - origin;
            if (!Number.isSafeInteger(count) || count < 1) {
              break;
            }
            const bytes = new Uint8Array(count);
            for (let step = 0; step < count; step += 1) {
              bytes[step] = recallNum(origin + step) ?? 0;
            }
            addresses.push(BigInt(origin) * 8n);
            parts.push(bytes);
            for (let step = 0; step < count; step += 1) {
              const key = origin + step;
              unmarkDirtyOctet(key);
              ownDirty.delete(key);
            }
            index = scan;
          }
          /* 大块搬运的区间已经合并过，直接按区间生成一次 bytes，不再逐字节走 Set。 */
          const processBulk = (tracker: InstanceType<typeof BulkRanges>): void => {
            const emit = (start: number, end: number): void => {
              if (end <= start) {
                return;
              }
              for (let at = start; at < end; at += MailboxSpanBytes) {
                const take = Math.min(MailboxSpanBytes, end - at);
                const bytes = new Uint8Array(take);
                for (let step = 0; step < take; step += 1) {
                  bytes[step] = recallNum(at + step) ?? 0;
                }
                addresses.push(BigInt(at) * 8n);
                parts.push(bytes);
                tracker.removeRange(at, at + take);
              }
            };
            for (const [start, end] of tracker.snapshot()) {
              const runs: [number, number][] = [];
              if (skipOwn) {
                if (start < ownN) {
                  runs.push([start, Math.min(end, ownN)]);
                }
                if (end > ownEndN) {
                  runs.push([Math.max(start, ownEndN), end]);
                }
              } else {
                runs.push([start, end]);
              }
              for (const [runStart, runEnd] of runs) {
                let from = runStart;
                let to = runEnd;
                if (mailboxOnly) {
                  to = Math.min(to, sharedN);
                }
                if (from < to && onlyN !== null) {
                  if (from < sharedN) {
                    emit(from, Math.min(to, sharedN));
                    from = Math.max(from, sharedN);
                  }
                  if (from < to) {
                    from = Math.max(from, onlyN);
                    to = Math.min(to, onlyN + pageMaskN + 1);
                  }
                }
                if (from < to) {
                  emit(from, to);
                }
              }
            }
          };
          processBulk(bulkDirty);
          if (includeOwn) {
            processBulk(bulkOwnDirty);
          }
          let cursor = 0;
          while (cursor < addresses.length) {
            const end = Math.min(addresses.length, cursor + 128);
            await nativeWriteSpans(ordinal, addresses.slice(cursor, end), parts.slice(cursor, end));
            cursor = end;
          }
        };
        /* 环的通知已经到了，但这一圈读到的次数还没比上次更大。
           读环返回真时，主循环自己记下次数已经前进。 */
        let ringUnseen = false;
        let ringAdvanced = false;
        let lastRingCount = -1;
        const fillMoveRange = async (move: { readonly fromStart: number; readonly fromEnd: number; readonly toStart: number; readonly toEnd: number }): Promise<void> => {
          const loadRange = async (start: number, end: number): Promise<void> => {
            if (start >= end) {
              return;
            }
            let base = start;
            while (base < end) {
              if (pages.has(base)) {
                base += pageOctetsN;
                continue;
              }
              const runStart = base;
              while (base < end && !pages.has(base)) {
                await flush(false, BigInt(base));
                base += pageOctetsN;
              }
              const bytes = await nativeReadSpan(ordinal, BigInt(runStart) * 8n, base - runStart);
              if (bytes.length !== base - runStart) {
                throw new Error("native move page fill failed");
              }
              dropPageCache();
              bulkDirty.removeRange(runStart, base);
              bulkOwnDirty.removeRange(runStart, base);
              for (let at = runStart; at < base; at += pageOctetsN) {
                const page = new Uint8Array(pageOctetsN);
                page.set(bytes.subarray(at - runStart, at - runStart + pageOctetsN));
                pages.set(at, page);
              }
              if (sparse.size !== 0) {
                for (const [key, value] of sparse) {
                  if (key >= runStart && key < base) {
                    const page = pages.get(pageBaseN(key));
                    if (page !== undefined) {
                      page[pageOffsetN(key)] = value;
                    }
                  }
                }
              }
            }
          };
          await loadRange(move.fromStart, move.fromEnd);
          await loadRange(move.toStart, move.toEnd);
        };
        const fill = async (bit: bigint): Promise<boolean> => {
          const octet = Number(bit / 8n);
          if (keyRingOctet(octet)) {
            /* 次数、栅栏和五个槽一起读。一次只读一个字的话，conPump 要来回三四趟，一字节就要二十多毫秒。 */
            /* ??? 6528 ? 7296????? 96 ??????????????????? */
            const ringBytes = 96;
            const bytes = await nativeReadSpan(ordinal, 6528n, ringBytes);
            const base = 6528 / 8;
            const width = bytes.length < ringBytes ? bytes.length : ringBytes;
            for (let step = 0; step < width; step += 1) {
              if (keyRingOctet(base + step)) {
                sparseSet(base + step, bytes[step] ?? 0);
              }
            }
            /* 6528 是写入次数。通知已经到了而次数没变，就不能睡。 */
            if (bytes.length >= 4) {
              let count = 0;
              for (let step = 0; step < 4; step += 1) {
                count += (bytes[step] ?? 0) * (2 ** (step * 8));
              }
              if (count > lastRingCount) {
                lastRingCount = count;
                return true;
              }
            }
            return false;
          }
          /* 只把这一页已经改过的字节送出去。整份脏缓冲一起送的话，每次缺页都会把还没写完的记录切成几十字节。 */
          const dirtyPage = (bit / 8n) & ~pageMask;
          await flush(false, dirtyPage);
          /* 整页都在窗口里才一次读回。窗口边按还能放下的最长一段读，不能退成每个八位组一次往返。 */
          let page = (bit / 8n) & ~pageMask;
          let count = Number(pageOctets);
          const last = page + pageOctets - 1n;
          if (!nativeBitAllowed(ordinal, page * 8n, 8) || !nativeBitAllowed(ordinal, last * 8n, 8)) {
            const octet = Number(bit / 8n);
            const room = Number(pageOctets) - (octet - Number(page));
            let take = room < 4096 ? room : 4096;
            while (take > 1 && !nativeBitAllowed(ordinal, bit, take * 8)) {
              take = Math.floor(take / 2);
            }
            if (take < 1) {
              take = 1;
            }
            page = bit / 8n;
            count = take;
          }
          /* 整页若盖住 trng0，主板会把这一段都当成设备段，窗外的字节读成 0，STATUS 和 DATA 也不弹出。
             只读窗两边的普通内存。窗里的 32 位访问另走设备，不在这里装页。
             时钟窗不和 trng0 同一页。盖住时钟的那一页同样只装窗两边，避免把一次采样留成 0。
             DMA 窗在时钟那一页之后。盖住 DMA 的页也只装窗两边，避免把寄存器读成 0。
             IOMMU 窗在 DMA 那一页之后。盖住 IOMMU 的页同样只装窗两边。 */
          const installOutsideZxd2 = async (start: number, bytes: number): Promise<void> => {
            const pieces = splitAroundZxd2(start, bytes);
            const parts = pieces ?? [{ start, count: bytes }];
            for (const part of parts) {
              if (part.count < 1) {
                continue;
              }
              install(BigInt(part.start), await nativeReadSpan(ordinal, BigInt(part.start) * 8n, part.count));
            }
          };
          const installOutsideIommu = async (start: number, bytes: number): Promise<void> => {
            const iommuPieces = splitAroundIommu(start, bytes);
            const parts = iommuPieces ?? [{ start, count: bytes }];
            for (const part of parts) {
              if (part.count < 1) {
                continue;
              }
              await installOutsideZxd2(part.start, part.count);
            }
          };
          const installOutsideDma = async (start: number, bytes: number): Promise<void> => {
            const dmaPieces = splitAroundDma(start, bytes);
            const parts = dmaPieces ?? [{ start, count: bytes }];
            for (const part of parts) {
              if (part.count < 1) {
                continue;
              }
              await installOutsideIommu(part.start, part.count);
            }
          };
          const trngPieces = splitAroundTrng(Number(page), count);
          if (trngPieces !== null) {
            for (const piece of trngPieces) {
              const narrower = splitAroundClk(piece.start, piece.count);
              const parts = narrower ?? [piece];
              for (const part of parts) {
                await installOutsideDma(part.start, part.count);
              }
            }
            return false;
          }
          const clockPieces = splitAroundClk(Number(page), count);
          if (clockPieces !== null) {
            for (const piece of clockPieces) {
              await installOutsideDma(piece.start, piece.count);
            }
            return false;
          }
          const dmaPieces = splitAroundDma(Number(page), count);
          if (dmaPieces !== null) {
            for (const piece of dmaPieces) {
              await installOutsideIommu(piece.start, piece.count);
            }
            return false;
          }
          const iommuPieces = splitAroundIommu(Number(page), count);
          if (iommuPieces !== null) {
            for (const piece of iommuPieces) {
              if (piece.count < 1) {
                continue;
              }
              install(BigInt(piece.start), await nativeReadSpan(ordinal, BigInt(piece.start) * 8n, piece.count));
            }
            return false;
          }
          await installOutsideZxd2(Number(page), count);
          return false;
        };
        const dropShared = (): void => {
          dropPageCache();
          for (const key of sparse.keys()) {
            /* 键盘环有独立的发布通知和 forgetKeyRing；普通切片不必重新读 104 字节。 */
            if (key < sharedN && !keyRingOctet(key)) {
              sparseDel(key);
            }
          }
          for (const key of pages.keys()) {
            if (key < sharedN) {
              pages.delete(key);
            }
          }
        };
        /** 固件刚发布的键盘环不能沿用这一拍早先读到的字节。 */
        const forgetKeyRing = (): void => {
          const stale: number[] = [];
          for (const key of sparse.keys()) {
            if (keyRingOctet(key)) {
              stale.push(key);
            }
          }
          for (const key of stale) {
            sparseDel(key);
          }
        };
        /*
         * 监督核的数据缓冲只可信自己窗口里的字。
         * 客程序的参数写在别的核心的窗口里。上一次系统调用读过的那一页会留在缓冲中，
         * 客程序随后改掉的标志和描述符，下一次取出时仍是旧值。
         * 取出到一条调用后先丢掉窗外的页，分发再读到的就是客程序刚写上的字。
         * 自己窗口里的任务表不丢，那些字已经在取出前写回。
         */
        const dropForeign = (): void => {
          dropPageCache();
          for (const key of sparse.keys()) {
            if (key < ownN || key >= ownEndN) {
              sparseDel(key);
            }
          }
          for (const key of pages.keys()) {
            if (key < ownN || key >= ownEndN) {
              pages.delete(key);
            }
          }
        };
        /* 客程序的参数只在它自己的窗口里。丢掉整份窗外缓存的话，终端格子每次按键都要重新读回。 */
        const dropCaller = (caller: number): void => {
          if (!Number.isInteger(caller) || caller < 0 || caller > 31) {
            dropForeign();
            return;
          }
          const start = Number((BigInt(RelocateDataFloor) + BigInt(caller) * BigInt(RelocateSlotBits)) / 8n);
          const end = start + Number(BigInt(RelocateSlotBits) / 8n);
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) {
            dropForeign();
            return;
          }
          dropPageCache();
          for (const key of sparse.keys()) {
            if (key >= start && key < end) {
              sparseDel(key);
            }
          }
          for (const key of pages.keys()) {
            if (key >= start && key < end && (key < ownN || key >= ownEndN)) {
              pages.delete(key);
            }
          }
          /* 全局池任务的窗口不在它自己那颗核心的老槽位上。监督核上一步可能
             刚把 0 写进新窗口，读缓存里留着这份 0；子任务已经写了新的值，
             不按真实 bound 丢掉这一段就会一直读到 0。 */
          const legacyOrigin = BigInt(RelocateDataFloor) + BigInt(caller) * BigInt(RelocateSlotBits);
          const boundOrigin = readBoundOrigin(caller);
          const boundBits = readBoundLength(caller);
          if (boundOrigin !== legacyOrigin && boundOrigin > 0n && boundBits > 0n) {
            const bytes = boundBits / 8n;
            if (bytes > 0n) {
              const first = Number(boundOrigin / 8n);
              if (Number.isSafeInteger(first)) {
                forgetRange(boundOrigin, bytes);
              }
            }
          }
        };
        /*
         * 同步切片大约 1 毫秒，然后用消息通道让出。
         * Hz 不再把这一拍睡成 16 或 33 毫秒。以前取出调用后把切片放到 32 毫秒，
         * 是因为每次让出都要等别的核心把 Hz 睡眠跑完。那种睡眠已经去掉，
         * 1 毫秒的让出足够把显示拍和固件的 poll 排进来。
         * serving 只决定脏字节能不能并进同一段搬运，不再把同步切片放到 32 毫秒。
         */
        const sliceMs = 1;
        let serving = false;
        const sliceCheck = 64;
        /* 空转 take 没取到调用时的帧。Ctrl+C 落在一次还没返回的调用里时，回到这里。 */
        let anchor: {
          readonly reg: bigint[];
          readonly rip: bigint;
          readonly cf: boolean;
          readonly zf: boolean;
          readonly sf: boolean;
          readonly of: boolean;
          readonly pf: boolean;
        } | null = null;
        /* 6592 是前台中断字。稀疏字节优先于页缓存，监督核下一条 load 就能看见 1。 */
        const plantBreakWord = (): void => {
          const octet = 6592 / 8;
          for (let index = 0; index < 8; index += 1) {
            sparseSet(octet + index, index === 0 ? 1 : 0);
          }
          const base = pageBaseN(octet);
          const page = pages.get(base);
          if (page !== undefined) {
            const off = octet - base;
            page[off] = 1;
            for (let index = 1; index < 8; index += 1) {
              page[off + index] = 0;
            }
          }
          if (hot !== null && octet >= hotBase && octet + 8 <= hotBase + pageOctetsN) {
            const local = octet - hotBase;
            hot[local] = 1;
            for (let index = 1; index < 8; index += 1) {
              hot[local + index] = 0;
            }
          }
          if (hot2 !== null && octet >= hot2Base && octet + 8 <= hot2Base + pageOctetsN) {
            const local = octet - hot2Base;
            hot2[local] = 1;
            for (let index = 1; index < 8; index += 1) {
              hot2[local + index] = 0;
            }
          }
        };
        const restoreAnchor = (): void => {
          const saved = anchor;
          if (saved === null) {
            return;
          }
          for (let index = 0; index < saved.reg.length; index += 1) {
            state.reg[index] = saved.reg[index] ?? 0n;
          }
          state.rip = saved.rip;
          state.cf = saved.cf;
          state.zf = saved.zf;
          state.sf = saved.sf;
          state.of = saved.of;
          state.pf = saved.pf;
        };
        /* 拉回空转之后还要再跑几拍。客程序若还占着核，下一拍就会睡进闩里，内核来不及读 6592。 */
        let forceRun = 0;
        const consumeBreak = (): boolean => {
          if (!RuntimeRoot.Hardware.Cpu.supervisorCore(ordinal)) {
            return false;
          }
          if (!RuntimeRoot.Hardware.Cpu.supervisorBreakArmed()) {
            return false;
          }
          /* 还没有空转锚点时先留着。清掉之后这次调用就没有机会再被拉回去。 */
          if (serving && anchor === null) {
            return false;
          }
          plantBreakWord();
          /* 旗标留到内核把 6592 写成 0。在这里清掉的话，拍尾丢掉缓存之后，load 又读回 0。 */
          forceRun = 12;
          return true;
        };
        /*
         * 平时用消息通道让出，监督核的空转不会每拍都吃掉 4 毫秒。
         * 消息通道会插到定时器前面。终端铺上之后仍只用通道，避免按键路径上堆定时器。
         * 终端还没铺上时，固件的加载圈和设置界面都停在 dwell 上。
         * 通道若完全不让，圆圈画出一帧就停住，字体的网络读也完不成。
         * 这一段大约每 32 毫秒才走一次定时器，其余仍走通道。频率和每拍条数都不改。
         */
        let yieldResume: (() => void) | null = null;
        let yieldForced = false;
        const yieldForcedNow = (): boolean => yieldForced;
        let timerYieldAt = 0;
        /* 只记住已经写进环的按下次数。松开不加这个序号，回显的写出不会被切开。
           还有按下没进环时，这一拍满 1 毫秒就交给固件。 */
        let attentionSeen = 0;
        const keyArrived = (): boolean => {
          return MetricRoot.Hardware.Motherboard.keySerialNow() !== attentionSeen
            || RuntimeRoot.Hardware.Cpu.keyUnwritten();
        };
        const yieldChannel = new MessageChannel();
        yieldChannel.port1.onmessage = (): void => {
          const resume = yieldResume;
          yieldResume = null;
          if (resume !== null) {
            resume();
          }
        };
        /* 键进来之后这几毫秒继续跑。环里的次数往往比通知晚一点才读得到。
           过了这几毫秒就停在入站通知和显示拍上，不再自己发消息。 */
        let hotUntil = 0;
        const noteHot = (): void => {
          const until = performance.now() + 8;
          if (until > hotUntil) {
            hotUntil = until;
          }
        };
        RuntimeRoot.Hardware.Cpu.bindYieldPoke(ordinal, (): void => {
          /* 落在同步切片里时，这一拍还没进等待。记下，拍尾不要再排一帧。 */
          yieldForced = true;
          const resume = yieldResume;
          yieldResume = null;
          if (resume !== null) {
            resume();
          }
        });
        /* firmware 为真时必须真的让出，固件才能来收键。这时不能因为入站标记已经是 1 就立刻返回。 */
        const yieldTurn = (firmware: boolean): Promise<void> => {
          /* 调用已经在保持位里，或上一拍的叫醒落在同步切片中。这一拍直接继续，去取调用。
          入站标记不算：环还没写上，立刻返回会把固件的 poll 锁死。 */
          /* 固件还等着交换结果时，不能用已经解决的承诺立刻再跑。
             那会占住微任务，方向 2 的结果进不了队，键写进环要等十几毫秒。 */
          if (
            !firmware
            && (yieldForced || nativeGatePending() || RuntimeRoot.Hardware.Cpu.keyRingPending())
          ) {
            yieldForced = false;
            /* 固件还等着交换结果时，不能用已经解决的承诺立刻再跑。
               那会占住微任务，方向 2 的结果进不了队。
               只让出一个宏任务，结果落地后马上读环。睡到下一拍显示，字形会晚二十多毫秒。 */
            if (RuntimeRoot.Hardware.Cpu.nativeFirmwareAwaiting()) {
              return new Promise((resolve): void => {
                let settled = false;
                const finish = (): void => {
                  if (settled) {
                    return;
                  }
                  settled = true;
                  if (yieldResume === finish) {
                    yieldResume = null;
                  }
                  resolve();
                };
                yieldResume = finish;
                yieldChannel.port2.postMessage(null);
              });
            }
            return Promise.resolve();
          }
          /* 终端还没铺上时，大约每 32 毫秒才把队列让给定时器一次。
             固件的 30 Hz 圆圈和字体的网络读仍排得进。
             其余节拍走消息通道。每拍都用定时器的话，宿主会把 0 毫秒抬到大约 4 毫秒，引导就被这截间隙拖住。
             终端铺上之后仍只用通道，避免按键路径上堆定时器。 */
          if (!firmware && !nativeTerminalLive() && performance.now() - timerYieldAt >= 32) {
            timerYieldAt = performance.now();
            return new Promise((resolve): void => {
              setTimeout(resolve, 0);
            });
          }
          return new Promise((resolve): void => {
            let settled = false;
            const finish = (): void => {
              if (settled) {
                return;
              }
              settled = true;
              if (yieldResume === finish) {
                yieldResume = null;
              }
              resolve();
            };
            yieldResume = finish;
            /* 决定让出之后，调用可能已经放进保持位。poke 若早于这一行，只把 yieldForced 留下。
               这里再看一次。已经在分发的延后回复不算：那一拍仍要睡到子任务真正把下一次调用放进来。 */
            if (yieldForced || nativeGatePending()) {
              finish();
              return;
            }
            /* 这一拍的指令预算用完了，调用还在分发。不能睡到下一次按键，
               否则 spawn 停在清表上。让出一个宏任务再接着分发。 */
            if (serving && !firmware) {
              yieldChannel.port2.postMessage(null);
              return;
            }
            /* 键已经进环，这一圈的 conPump 还没跑完。
               睡在入站字上会一直等到下一次按下，这一字节就卡在环里。 */
            if (!firmware && ringUnseen) {
              yieldChannel.port2.postMessage(null);
              return;
            }
            if (firmware) {
              /* 等当前这次让出挂上之后再拉固件，避免在监督核的栈上重入 poll。 */
              yieldChannel.port2.postMessage(null);
              queueMicrotask((): void => {
                RuntimeRoot.Hardware.Cpu.pokeFirmwareYield();
              });
              return;
            }
            const mark = MetricRoot.Hardware.Motherboard.keyAttentionWords();
            /* 走通道时不再同时登记 waitAsync。否则第一键会唤醒整个引导阶段
               留下的所有等待者，已经被叫醒的旧切片还会重复通知固件。 */
            if (mark === null || typeof Atomics.waitAsync !== "function"
              || !nativeTerminalLive() || performance.now() < hotUntil
              || (ordinal >= 3 && !idleSpinning(ordinal))) {
              yieldChannel.port2.postMessage(null);
              return;
            }
            /* 等这一格发生变化。键入队会加一，不论当前是 0 还是上次没减干净的数。
               已经变了就只叫醒固件。计数不归零时立刻结束会转成空转。 */
            const current = Atomics.load(mark, 0);
            // 显示拍和 svc 也会提前叫醒。超时只回收等待者，不增加输入等待。
            const waited = Atomics.waitAsync(mark, 0, current, 32);
            if (waited.async) {
              void waited.value.then((reason): void => {
                if (settled) { return; }
                if (reason === "ok") {
                  noteHot();
                  RuntimeRoot.Hardware.Cpu.pokeFirmwareYield();
                }
                finish();
              });
            } else {
              noteHot();
              RuntimeRoot.Hardware.Cpu.pokeFirmwareYield();
              finish();
            }
          });
        };
        const baseNum = Number(base);
        const boundFree = nativeBoundFree(ordinal);
        const bytesAt = (rip: bigint): string => {
          const offset = Math.floor((Number(rip) - baseNum) / 8);
          if (!Number.isInteger(offset) || offset < 0 || offset >= code.length) {
            return "outside";
          }
          return Array.from(code.slice(offset, Math.min(code.length, offset + 16)))
            .map((value) => value.toString(16).padStart(2, "0"))
            .join(" ");
        };
        let lastAccess = "none";
        /* 固件模式、加载完成和停笔请求/确认都是跨核发布的整字。
           对这几个字只读一次八字节快照，不为读一个标志反复搬整页。 */
        const bootWord = (bit: number): boolean => bit === 4096 || bit === 5952 || bit === 6272 || bit === 6336;
        const sharedReload = new Set<number>();
        const loadNumber = (bit: number): number => {
          if (bit < 0 || (bit & 7) !== 0) {
            lastAccess = `load ${String(bit)} reject-align`;
            return -1;
          }
          if (bit >= inputRingBaseNumber && bit < inputRingEndNumber) {
            if (!boundFree && !nativeBitAllowed(ordinal, BigInt(bit), 8)) {
              lastAccess = `load ${String(bit)} input reject-bound`;
              return -1;
            }
            const direct = inputRingReadByteAt(bit);
            lastAccess = `load ${String(bit)} input`;
            return direct ?? 0;
          }
          const octet = bit / 8;
          if (!state.compat && boundFree && bit >= 8192 && bit < gateFloorBit
            && (bit < smpLockBaseBit || bit >= smpLockLimitBit)) {
            const local = octet - hotBase;
            if (hot !== null && (local >>> 0) < pageOctetsN) {
              return hot[local] ?? 0;
            }
            const local2 = octet - hot2Base;
            if (hot2 !== null && (local2 >>> 0) < pageOctetsN) {
              const page = hot2;
              hot2 = hot;
              hot2Base = hotBase;
              hot = page;
              hotBase = pageBaseN(octet);
              return page[local2] ?? 0;
            }
            if (sparseHigh > 0) {
              const lone = sparse.get(octet);
              if (lone !== undefined) {
                return lone;
              }
            }
            const base = pageBaseN(octet);
            const page = pages.get(base);
            if (page !== undefined) {
              hot2 = hot;
              hot2Base = hotBase;
              hot = page;
              hotBase = base;
              return page[octet - base] ?? 0;
            }
          }
          if (bit >= 6592 && bit < 6656 && RuntimeRoot.Hardware.Cpu.supervisorBreakArmed()) {
            return bit === 6592 ? 1 : 0;
          }
          if (!state.compat && bit >= smpLockBaseBit && bit < smpLockLimitBit) {
            const lockByte = smpLockReadByte(BigInt(bit));
            if (lockByte !== null) {
              lastAccess = `load ${String(bit)} lock`;
              return lockByte;
            }
          }
          if (!boundFree && !nativeBitAllowed(ordinal, BigInt(bit), 8)) {
            lastAccess = `load ${String(bit)} data reject-bound`;
            return -1;
          }
          if (octet >= gateFloorOctet && octet < gateCeilOctet) {
            if (trngGate.containsOctet(octet) || clkGate.containsOctet(octet)
              || dmaGate.containsOctet(octet) || zxd2Gate.containsOctet(octet)
              || iommuGate.containsOctet(octet)) {
              lastAccess = `load ${String(bit)} mmio`;
              return -1;
            }
          }
          if (bootWord(bit) && !dirtyHas(octet) && !bulkDirty.has(octet) && !bulkOwnDirty.has(octet)) {
            if (sharedReload.has(bit)) {
              sharedReload.delete(bit);
            } else {
              lastAccess = `load ${String(bit)} data miss`;
              throw nativeMiss(BigInt(bit));
            }
          }
          const found = recallNum(octet);
          if (found !== undefined) {
            return found;
          }
          lastAccess = `load ${String(bit)} data miss`;
          throw nativeMiss(BigInt(bit));
        };
        const storeNumber = (bit: number, value: number): void => {
          if (bit < 0 || (bit & 7) !== 0) {
            lastAccess = `store ${String(bit)}=${String(value)} reject-align`;
            return;
          }
          if (bit >= inputRingBaseNumber && bit < inputRingEndNumber) {
            if (!boundFree && !nativeBitAllowed(ordinal, BigInt(bit), 8)) {
              lastAccess = `store ${String(bit)}=${String(value)} input reject-bound`;
              return;
            }
            inputRingWriteByteAt(bit, value);
            lastAccess = `store ${String(bit)}=${String(value)} input`;
            return;
          }
          const octet = bit / 8;
          if (!state.compat && boundFree && bit >= 8192 && bit < gateFloorBit
            && (bit < smpLockBaseBit || bit >= smpLockLimitBit)
            && (octet < rankPublishN || octet >= rankPublishN + 32)) {
            const stored = value & 0xff;
            const local = octet - hotBase;
            if (hot !== null && (local >>> 0) < pageOctetsN) {
              hot[local] = stored;
              if (sparseHigh > 0) {
                sparseDel(octet);
              }
              if (octet >= ownKeepStart && octet < ownKeepStop) {
                ownDirty.add(octet);
              } else {
                markDirtyOctet(octet);
              }
              return;
            }
            if (hot2 !== null) {
              const local2 = octet - hot2Base;
              if ((local2 >>> 0) < pageOctetsN) {
                hot2[local2] = stored;
                if (sparse.size !== 0) {
                  sparseDel(octet);
                }
                if (octet >= ownKeepStart && octet < ownKeepStop) {
                  ownDirty.add(octet);
                } else {
                  markDirtyOctet(octet);
                }
                return;
              }
            }
            const base = pageBaseN(octet);
            const page = pages.get(base);
            if (page !== undefined) {
              page[octet - base] = stored;
              hot2 = hot;
              hot2Base = hotBase;
              hot = page;
              hotBase = base;
              if (sparseHigh > 0) {
                sparseDel(octet);
              }
              if (octet >= ownKeepStart && octet < ownKeepStop) {
                ownDirty.add(octet);
              } else {
                markDirtyOctet(octet);
              }
              return;
            }
          }
          if (bit >= 6592 && bit < 6656 && value === 0) {
            RuntimeRoot.Hardware.Cpu.clearSupervisorBreakArm();
          }
          if (!state.compat && bit >= smpLockBaseBit && bit < smpLockLimitBit) {
            if (smpLockWriteByte(BigInt(bit), value)) {
              lastAccess = `store ${String(bit)}=${String(value)} lock`;
              return;
            }
          }
          if (!boundFree && !nativeBitAllowed(ordinal, BigInt(bit), 8)) {
            lastAccess = `store ${String(bit)}=${String(value)} reject-bound`;
            return;
          }
          if (octet >= gateFloorOctet && octet < gateCeilOctet) {
            if (trngGate.containsOctet(octet) || clkGate.containsOctet(octet)
              || dmaGate.containsOctet(octet) || zxd2Gate.containsOctet(octet)
              || iommuGate.containsOctet(octet)) {
              lastAccess = `store ${String(bit)}=${String(value)} mmio`;
              return;
            }
          }
          if (ordinal === 0 && bit === 4096) {
            RuntimeRoot.Hardware.Cpu.setFirmwareSetupHold(value === 2);
          }
          keep(octet, value);
        };
        const wordViews = new WeakMap<Uint8Array, DataView>();
        const localWord = (bit: bigint, count: number): DataView | null => {
          if (!boundFree || state.compat
            || (count !== 1 && count !== 2 && count !== 4 && count !== 8)) {
            return null;
          }
          const address = Number(bit);
          if (!Number.isSafeInteger(address) || (address & 7) !== 0 || address < 8192
            || address + count * 8 > gateFloorBit
            || inputRingContainsBit(address)
            || (address < smpLockLimitBit && address + count * 8 > smpLockBaseBit)) {
            return null;
          }
          const octet = address / 8;
          if (octet + count > rankPublishN && octet < rankPublishN + 32) {
            return null;
          }
          if (pageOffsetN(octet) + count > pageOctetsN) {
            return null;
          }
          const base = pageBaseN(octet);
          if (sparsePages.size !== 0 && (sparsePages.get(base) ?? 0) !== 0) {
            for (let index = 0; index < count; index += 1) {
              if (sparse.has(octet + index)) {
                return null;
              }
            }
          }
          if (base === localBase && localView !== null) {
            return localView;
          }
          const page = base === hotBase && hot !== null
            ? hot
            : base === hot2Base && hot2 !== null
              ? hot2
              : pages.get(base);
          if (page === undefined) {
            return null;
          }
          let view = wordViews.get(page);
          if (view === undefined) {
            view = new DataView(page.buffer, page.byteOffset, page.byteLength);
            wordViews.set(page, view);
          }
          localView = view;
          localBase = base;
          return view;
        };
        const loadWideHit = { hit: true, ok: true, value: 0n };
        const storeWideHit = { hit: true, ok: true };
        const port: NativeOctetPort = {
          limitBit: 1n << 48n,
          loadWide(bit: bigint, count: number) {
            const directInput = bit >= inputRingBaseBit && bit < inputRingEndBit
              && (boundFree || nativeBitAllowed(ordinal, bit, count * 8))
              ? readInputWide(bit, count)
              : null;
            if (directInput !== null) {
              loadWideHit.value = directInput;
              return loadWideHit;
            }
            const view = localWord(bit, count);
            if (view !== null) {
              const offset = pageOffsetN(Number(bit) / 8);
              loadWideHit.value = count === 8 ? view.getBigUint64(offset, true)
                : count === 4 ? BigInt(view.getUint32(offset, true))
                  : count === 2 ? BigInt(view.getUint16(offset, true))
                    : BigInt(view.getUint8(offset));
              return loadWideHit;
            }
            const access = CpuIrqRoot.Hardware.Cpu.zirq1MmioRead(bit, count * 8, state.compat);
            if (access.hit) {
              return { hit: true, ok: access.ok, value: access.value };
            }
            /* ZIRQ 没有认领时才看 trng0。不是这一窗就再看时钟，然后是 DMA，然后是 IOMMU。都不是才返回空，普通内存照旧进页缓存。 */
            const trngWide = trngGate.loadWide(bit, count);
            if (trngWide !== null) {
              return trngWide;
            }
            const clockWide = clkGate.loadWide(bit, count);
            if (clockWide !== null) {
              return clockWide;
            }
            const dmaWide = dmaGate.loadWide(bit, count);
            if (dmaWide !== null) {
              return dmaWide;
            }
            const zxd2Wide = zxd2Gate.loadWide(bit, count);
            if (zxd2Wide !== null) {
              return zxd2Wide;
            }
            return iommuGate.loadWide(bit, count);
          },
          storeWide(bit: bigint, count: number, value: bigint) {
            const directInput = bit >= inputRingBaseBit && bit < inputRingEndBit
              && (boundFree || nativeBitAllowed(ordinal, bit, count * 8))
              ? writeInputWide(bit, count, value)
              : null;
            if (directInput !== null) {
              storeWideHit.ok = directInput;
              return storeWideHit;
            }
            const view = localWord(bit, count);
            if (view !== null) {
              const octet = Number(bit) / 8;
              const offset = pageOffsetN(octet);
              if (count === 8) {
                view.setBigUint64(offset, value, true);
              } else if (count === 4) {
                view.setUint32(offset, Number(BigInt.asUintN(32, value)), true);
              } else if (count === 2) {
                view.setUint16(offset, Number(BigInt.asUintN(16, value)), true);
              } else {
                view.setUint8(offset, Number(BigInt.asUintN(8, value)));
              }
              storeWideHit.ok = true;
              markDirtyRun(octet, count);
              return storeWideHit;
            }
            const access = CpuIrqRoot.Hardware.Cpu.zirq1MmioWrite(bit, count * 8, value, state.compat);
            if (access.hit) {
              return { hit: true, ok: access.ok };
            }
            const trngWide = trngGate.storeWide(bit, count, value);
            if (trngWide !== null) {
              return trngWide;
            }
            const clockWide = clkGate.storeWide(bit, count, value);
            if (clockWide !== null) {
              return clockWide;
            }
            const dmaWide = dmaGate.storeWide(bit, count, value);
            if (dmaWide !== null) {
              return dmaWide;
            }
            const zxd2Wide = zxd2Gate.storeWide(bit, count, value);
            if (zxd2Wide !== null) {
              return zxd2Wide;
            }
            return iommuGate.storeWide(bit, count, value);
          },
          loadNumber,
          storeNumber,
          codeBuffer: code,
          codeBaseBit: baseNum,
          codeGeneration,
          codeExecutable: !state.compat,
          codeByte(bit: number): number | undefined {
            const offset = bit - baseNum;
            if ((offset & 7) !== 0) {
              return undefined;
            }
            const index = offset / 8;
            if (index >= 0 && index < code.length) {
              return code[index] ?? 0;
            }
            return undefined;
          },
          load(bit: bigint): number {
            return loadNumber(Number(bit));
          },
          store(bit: bigint, value: number): void {
            storeNumber(Number(bit), value);
          },
          /* 整段搬运。逐个八位组写进还没装入的页会各建一条稀疏脏项，
             一行 160 格乘几百行就把监督核停住。缺页仍抛给外层去装页，装好再整段重做。 */
          moveOctets(fromBit: number, toBit: number, count: number): boolean {
            if (!Number.isSafeInteger(fromBit) || !Number.isSafeInteger(toBit) || !Number.isSafeInteger(count) || count < 1) {
              return false;
            }
            const metricStarted = performance.now();
            const fromOctet = fromBit / 8;
            const toOctet = toBit / 8;
            const lastFrom = fromOctet + count - 1;
            const lastTo = toOctet + count - 1;
            if (inputRingContainsBit(fromBit) || inputRingContainsBit(lastFrom * 8)
              || inputRingContainsBit(toBit) || inputRingContainsBit(lastTo * 8)) {
              for (let index = 0; index < count; index += 1) {
                const value = loadNumber(fromBit + index * 8);
                if (value < 0) {
                  return false;
                }
                storeNumber(toBit + index * 8, value);
              }
              dataMetrics.byteMetadataOps += count * 2;
              dataMetrics.moves += 1;
              dataMetrics.moveBytes += count;
              noteDataTime(metricStarted);
              return true;
            }
            const gated = (octet: number): boolean => {
              return trngGate.containsOctet(octet)
                || clkGate.containsOctet(octet)
                || dmaGate.containsOctet(octet)
                || zxd2Gate.containsOctet(octet)
                || iommuGate.containsOctet(octet);
            };
            const gatedRange = (start: number, end: number): boolean => {
              for (let octet = start; octet < end; octet += pageOctetsN) {
                const pageEnd = Math.min(octet + pageOctetsN, end);
                if (gated(octet) || gated(pageEnd - 1)) {
                  return true;
                }
              }
              return false;
            };
            if (gatedRange(fromOctet, lastFrom + 1) || gatedRange(toOctet, lastTo + 1)) {
              const gatedBytes = new Uint8Array(count);
              dataMetrics.scratchBytes += count;
              dataMetrics.byteMetadataOps += count * 2;
              for (let index = 0; index < count; index += 1) {
                const value = loadNumber(fromBit + index * 8);
                if (value < 0) {
                  return false;
                }
                gatedBytes[index] = value;
              }
              for (let index = 0; index < count; index += 1) {
                storeNumber(toBit + index * 8, gatedBytes[index] ?? 0);
              }
              dataMetrics.moves += 1;
              dataMetrics.moveBytes += count;
              noteDataTime(metricStarted);
              return true;
            }
            /* 连续页走 TypedArray.set；缺页在写之前返回，由外层装页后整段重做。 */
            const fast = copyContiguous(pages, fromOctet, toOctet, count, sparse, dataMetrics);
            if (fast.ok) {
              sparseDeleteRange(toOctet, toOctet + count);
              markBulkRange(toOctet, count);
              const lastBase = pageBaseN(lastTo);
              const nextHot = pages.get(lastBase) ?? null;
              if (nextHot !== hot) {
                hot2 = hot;
                hot2Base = hotBase;
                hot = nextHot;
                hotBase = lastBase;
              }
              dataMetrics.moves += 1;
              dataMetrics.moveBytes += count;
              noteDataTime(metricStarted);
              return true;
            }
            /* 大块冷内存搬运直接交给主板的内存线程，避免先把两侧页取进
               核心缓存再整页回写。CpuSeat 侧保留边界与映射检查。 */
            if (count >= 65536 && fromOctet >= sharedN && toOctet >= sharedN
                && nativeBitAllowed(ordinal, BigInt(fromBit), count * 8)
                && nativeBitAllowed(ordinal, BigInt(toBit), count * 8)) {
              throw nativeMiss(0n, {
                fromStart: fromOctet,
                fromEnd: lastFrom + 1,
                toStart: toOctet,
                toEnd: lastTo + 1,
                host: { fromOctet, toOctet, count },
              });
            }
            if (!fast.sparseSource && fast.missOctet >= 0) {
              const safeBulk = fromOctet >= sharedN && toOctet >= sharedN
                && count <= 8 * pageOctetsN
                && !gatedRange(fromOctet, lastFrom + 1) && !gatedRange(toOctet, lastTo + 1);
              if (safeBulk) {
                const fromStart = pageBaseN(fromOctet);
                const fromEnd = pageBaseN(lastFrom) + pageOctetsN;
                const toStart = pageBaseN(toOctet);
                const toEnd = (pageBaseN(lastTo)) + pageOctetsN;
                throw nativeMiss(BigInt(fast.missOctet * 8), { fromStart, fromEnd, toStart, toEnd });
              }
              throw nativeMiss(BigInt(fast.missOctet * 8));
            }
            /* 源区间有 sparse 覆盖时，退回逐字节快照，保持原语义。 */
            const scratch = new Uint8Array(count);
            dataMetrics.scratchBytes += count;
            dataMetrics.byteMetadataOps += count * 2;
            for (let index = 0; index < count; index += 1) {
              const value = recallNum(fromOctet + index);
              if (value === undefined) {
                throw nativeMiss(BigInt(fromBit + index * 8));
              }
              scratch[index] = value;
            }
            for (let base = pageBaseN(toOctet); base <= (pageBaseN(lastTo)); base += pageOctetsN) {
              if (pages.get(base) === undefined) {
                const missing = Math.max(toOctet, base);
                throw nativeMiss(BigInt(missing * 8));
              }
            }
            for (let index = 0; index < count; index += 1) {
              const octet = toOctet + index;
              const base = pageBaseN(octet);
              const page = base === hotBase && hot !== null ? hot : pages.get(base);
              if (page === undefined) {
                throw nativeMiss(BigInt(toBit + index * 8));
              }
              hot = page;
              hotBase = base;
              page[octet - base] = scratch[index] ?? 0;
              sparseDel(octet);
              if (octet >= ownKeepStart && octet < ownKeepStop) {
                ownDirty.add(octet);
              } else {
                markDirtyOctet(octet);
              }
            }
            dataMetrics.moves += 1;
            dataMetrics.moveBytes += count;
            noteDataTime(metricStarted);
            return true;
          },
          /* 格子和属性写进已经装入的页。缺一页就抛给外层装页，不逐字节走邮箱。 */
          spreadCells(srcBit: number, cellBit: number, attrBit: number, paint: bigint, count: number): boolean {
            if (!Number.isSafeInteger(srcBit) || !Number.isSafeInteger(cellBit) || !Number.isSafeInteger(attrBit) || !Number.isSafeInteger(count) || count < 1) {
              return false;
            }
            const metricStarted = performance.now();
            const srcOctet = srcBit / 8;
            const cellOctet = cellBit / 8;
            const attrOctet = attrBit / 8;
            if (srcBit % 8 !== 0 || cellBit % 32 !== 0 || attrBit % 64 !== 0) {
              return false;
            }
            const bytes = new Uint8Array(count);
            dataMetrics.scratchBytes += count;
            for (let index = 0; index < count; index += 1) {
              const value = recallNum(srcOctet + index);
              if (value === undefined) {
                throw nativeMiss(BigInt(srcBit + index * 8));
              }
              bytes[index] = value;
            }
            const cellEnd = cellOctet + count * 4;
            const attrEnd = attrOctet + count * 8;
            let missingAt = Number.MAX_SAFE_INTEGER;
            for (let base = pageBaseN(cellOctet); base < cellEnd; base += pageOctetsN) {
              if (!pages.has(base)) {
                missingAt = Math.min(missingAt, Math.max(cellOctet, base));
              }
            }
            for (let base = pageBaseN(attrOctet); base < attrEnd; base += pageOctetsN) {
              if (!pages.has(base)) {
                missingAt = Math.min(missingAt, Math.max(attrOctet, base));
              }
            }
            if (missingAt !== Number.MAX_SAFE_INTEGER) {
              throw nativeMiss(BigInt(missingAt * 8));
            }
            const paintBytes = new Uint8Array(8);
            for (let byte = 0; byte < 8; byte += 1) {
              paintBytes[byte] = Number((paint >> BigInt(byte * 8)) & 255n);
            }
            sparseDeleteRange(cellOctet, cellEnd);
            sparseDeleteRange(attrOctet, attrEnd);
            const poke = (octet: number, value: number): void => {
              const base = pageBaseN(octet);
              const page = base === hotBase && hot !== null ? hot : pages.get(base);
              if (page === undefined) {
                throw nativeMiss(BigInt(octet * 8));
              }
              hot = page;
              hotBase = base;
              page[octet - base] = value;
            };
            if (cellOctet < attrEnd && attrOctet < cellEnd) {
              /* 格子与属性区间重叠是罕见但合法的别名：保持原先逐格写入次序。 */
              for (let index = 0; index < count; index += 1) {
                const glyph = bytes[index] ?? 0;
                const cellAt = cellOctet + index * 4;
                poke(cellAt, glyph);
                poke(cellAt + 1, 0);
                poke(cellAt + 2, 0);
                poke(cellAt + 3, 0);
                const attrAt = attrOctet + index * 8;
                for (let byte = 0; byte < 8; byte += 1) {
                  poke(attrAt + byte, paintBytes[byte] ?? 0);
                }
              }
              markBulkRange(cellOctet, count * 4);
              markBulkRange(attrOctet, count * 8);
              dataMetrics.byteMetadataOps += count * 12;
              dataMetrics.spreads += 1;
              dataMetrics.spreadGlyphs += count;
              noteDataTime(metricStarted);
              return true;
            }
            const pattern = new Uint8Array(4096);
            for (let at = 0; at < pattern.length; at += 8) {
              pattern[at] = paintBytes[0] ?? 0;
              pattern[at + 1] = paintBytes[1] ?? 0;
              pattern[at + 2] = paintBytes[2] ?? 0;
              pattern[at + 3] = paintBytes[3] ?? 0;
              pattern[at + 4] = paintBytes[4] ?? 0;
              pattern[at + 5] = paintBytes[5] ?? 0;
              pattern[at + 6] = paintBytes[6] ?? 0;
              pattern[at + 7] = paintBytes[7] ?? 0;
            }
            dataMetrics.scratchBytes += pattern.length;
            for (let base = pageBaseN(cellOctet); base < cellEnd; base += pageOctetsN) {
              const page = pages.get(base);
              if (page === undefined) {
                throw nativeMiss(BigInt(Math.max(cellOctet, base) * 8));
              }
              const start = Math.max(cellOctet, base);
              const end = Math.min(cellEnd, base + pageOctetsN);
              page.fill(0, start - base, end - base);
              const first = (start - cellOctet) / 4;
              const last = (end - cellOctet) / 4;
              for (let index = first; index < last; index += 1) {
                page[cellOctet + index * 4 - base] = bytes[index] ?? 0;
              }
              dataMetrics.batches += 1;
              hot = page;
              hotBase = base;
            }
            for (let base = pageBaseN(attrOctet); base < attrEnd; base += pageOctetsN) {
              const page = pages.get(base);
              if (page === undefined) {
                throw nativeMiss(BigInt(Math.max(attrOctet, base) * 8));
              }
              const start = Math.max(attrOctet, base);
              const end = Math.min(attrEnd, base + pageOctetsN);
              let cursor = start - base;
              let remain = end - start;
              while (remain > 0) {
                const take = Math.min(remain, pattern.length);
                page.set(take === pattern.length ? pattern : pattern.subarray(0, take), cursor);
                cursor += take;
                remain -= take;
              }
              dataMetrics.batches += 1;
              hot = page;
              hotBase = base;
            }
            markBulkRange(cellOctet, count * 4);
            markBulkRange(attrOctet, count * 8);
            dataMetrics.spreads += 1;
            dataMetrics.spreadGlyphs += count;
            noteDataTime(metricStarted);
            return true;
          },
          repeatOctets(toBit: number, value: number, count: number): boolean {
            if (!Number.isSafeInteger(toBit) || !Number.isSafeInteger(count) || count < 1 || (toBit & 7) !== 0) {
              return false;
            }
            const metricStarted = performance.now();
            const toOctet = Math.floor(toBit / 8);
            const last = toOctet + count - 1;
            const gated = (octet: number): boolean => {
              return trngGate.containsOctet(octet)
                || clkGate.containsOctet(octet)
                || dmaGate.containsOctet(octet)
                || zxd2Gate.containsOctet(octet)
                || iommuGate.containsOctet(octet);
            };
            const unit = value & 255;
            if (gated(toOctet) || gated(last)) {
              dataMetrics.byteMetadataOps += count;
              for (let index = 0; index < count; index += 1) {
                storeNumber(toBit + index * 8, unit);
              }
              dataMetrics.repeats += 1;
              dataMetrics.repeatBytes += count;
              noteDataTime(metricStarted);
              return true;
            }
            const end = toOctet + count;
            for (let base = pageBaseN(toOctet); base < end; base += pageOctetsN) {
              if (!pages.has(base)) {
                throw nativeMiss(BigInt(Math.max(toOctet, base) * 8));
              }
            }
            sparseDeleteRange(toOctet, end);
            for (let base = pageBaseN(toOctet); base < end; base += pageOctetsN) {
              const page = pages.get(base);
              if (page === undefined) {
                throw nativeMiss(BigInt(Math.max(toOctet, base) * 8));
              }
              const start = Math.max(toOctet, base);
              const stop = Math.min(end, base + pageOctetsN);
              page.fill(unit, start - base, stop - base);
              dataMetrics.batches += 1;
              hot = page;
              hotBase = base;
            }
            markBulkRange(toOctet, count);
            dataMetrics.repeats += 1;
            dataMetrics.repeatBytes += count;
            noteDataTime(metricStarted);
            return true;
          },
          spanOctets(fromBit: number, count: number, low: number, high: number): number {
            if (!Number.isSafeInteger(fromBit) || !Number.isSafeInteger(count) || count < 1 || (fromBit & 7) !== 0) {
              return 0;
            }
            const fromOctet = Math.floor(fromBit / 8);
            const last = fromOctet + count - 1;
            const gated = (octet: number): boolean => {
              return trngGate.containsOctet(octet)
                || clkGate.containsOctet(octet)
                || dmaGate.containsOctet(octet)
                || zxd2Gate.containsOctet(octet)
                || iommuGate.containsOctet(octet);
            };
            if (gated(fromOctet) || gated(last)) {
              let matched = 0;
              for (let index = 0; index < count; index += 1) {
                const value = loadNumber(fromBit + index * 8);
                if (value < 0 || value < low || value > high) {
                  break;
                }
                matched += 1;
              }
              return matched;
            }
            let matched = 0;
            for (let index = 0; index < count; index += 1) {
              const value = recallNum(fromOctet + index);
              if (value === undefined) {
                throw nativeMiss(BigInt(fromBit + index * 8));
              }
              if (value < low || value > high) {
                break;
              }
              matched += 1;
            }
            return matched;
          },
        };
        /*
         * trap 处理函数用普通编译器调用约定，会改写编译器 ABI 的两格
         * （栈指针字、当前帧字）。trapReturn 跳回被打断的指令，处理函数的
         * epilogue 不会运行，所以这两格要随 shadow 一起保存和还原。
         * 栈指针字的对照放在这两格写回之后。写回前的改写不是返回时线程看见的值。
         */
        const trapCellBits: readonly bigint[] = [
          BigInt(Machine.CompilerSpAtBits) + BigInt(ordinal) * BigInt(RelocateSlotBits),
          BigInt(Machine.CompilerFrameAtBits) + BigInt(ordinal) * BigInt(RelocateSlotBits),
        ];
        const cellWord = (bytes: Uint8Array): number => {
          let value = 0;
          for (let step = 0; step < 4; step += 1) {
            value += (bytes[step] ?? 0) * (2 ** (step * 8));
          }
          return value >>> 0;
        };
        const readTrapCell = async (bit: bigint): Promise<Uint8Array | null> => {
          const base = Number(bit / 8n);
          let missing = false;
          for (let step = 0; step < 8; step += 1) {
            if (recallNum(base + step) === undefined) {
              missing = true;
              break;
            }
          }
          if (missing) {
            try {
              await fill(bit);
            } catch {
              return null;
            }
          }
          const bytes = new Uint8Array(8);
          for (let step = 0; step < 8; step += 1) {
            const value = recallNum(base + step);
            if (value === undefined) {
              return null;
            }
            bytes[step] = value;
          }
          return bytes;
        };
        let trapShadowLogged = 0;
        const captureTrapShadow = async (): Promise<boolean> => {
          const spCell = await readTrapCell(trapCellBits[0] ?? 0n);
          const frameCell = await readTrapCell(trapCellBits[1] ?? 0n);
          if (spCell === null || frameCell === null) {
            checkedEntry(pendingTraps[ordinal]).restore = null;
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, 2);
            return false;
          }
          checkedEntry(pendingTraps[ordinal]).restore = async (): Promise<void> => {
            /* (1) 先把进入前抄下的栈指针字和帧字写回去。
               (2) 再读栈指针字。写回后仍和进入前不同，noteIrqReturn 才加 canaryMiss。
               拒绝注入和 RSP 切换不在这条回调里。 */
            for (let step = 0; step < 8; step += 1) {
              storeNumber(Number(trapCellBits[0] ?? 0n) + step * 8, spCell[step] ?? 0);
            }
            for (let step = 0; step < 8; step += 1) {
              storeNumber(Number(trapCellBits[1] ?? 0n) + step * 8, frameCell[step] ?? 0);
            }
            const live = await readTrapCell(trapCellBits[0] ?? 0n);
            let same = live !== null && live.length === spCell.length;
            if (same && live !== null) {
              for (let index = 0; index < live.length; index += 1) {
                if (live[index] !== spCell[index]) {
                  same = false;
                  break;
                }
              }
            }
            canarySame[ordinal] = same;
            if (trapShadowLogged < 3) {
              traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, 100 + trapShadowLogged);
              traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, cellWord(spCell));
              traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, cellWord(frameCell));
            }
          };
          if (trapShadowLogged < 3) {
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, 10 + trapShadowLogged);
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, cellWord(spCell));
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 96, cellWord(frameCell));
          }
          trapShadowLogged += 1;
          return true;
        };
        try {
          /* 数据窗里已经改过、还没送出的字节。邮箱和监督核自己的窗口不算。
             自己窗口里的格子留在缓冲里，不能因为它们超过 64KB 就把一次按键的回复整段写回去。 */
          const dataOctets = (): number => {
            return dirtyHighCount + bulkDirty.countIn(sharedN, Number.MAX_SAFE_INTEGER);
          };
          /* 画字符串的参数是 itof 之后的位型。先还原成整数，再按八位组去本地缓冲里抄。 */
          const fontBits = new DataView(new ArrayBuffer(8));
          const floatInteger = (bits: bigint): number | null => {
            fontBits.setBigInt64(0, BigInt.asIntN(64, bits), true);
            const value = fontBits.getFloat64(0, true);
            if (!Number.isSafeInteger(value)) {
              return null;
            }
            return value;
          };
          /* 这些出口会让别的核心或设备读刚才写下的字节，必须先整段送出。
             pass 只改本核心的保持位，紧接着的调度仍会送出。降频、空转和查询只碰邮箱。 */
          const mustExpose = (opcode: number): boolean => {
            /* yield 把核心交回宿主后私有缓存就丢了；本核窗口里的写必须先落到共享内存，
               否则 AP 的 KCPU ack 这类写会随缓存一起消失。 */
            return opcode === NativeEscapeYield
              || opcode === NativeEscapeSchedule
              || opcode === NativeEscapePresent
              || opcode === NativeEscapeCharacter
              || opcode === NativeEscapeExchange
              || opcode === NativeEscapeCarry
              || opcode === NativeEscapeOffer
              || opcode === NativeEscapeFill
              || opcode === NativeEscapeInstall
              || opcode === NativeEscapeAdmit
              || opcode === NativeEscapeAttach
              || opcode === NativeEscapeCapture
              || opcode === NativeEscapeRestore;
          };
          /* 客程序正在执行指令、保持位里又没有新调用：监督核停在这里。
             读键盘、dwell 和已经去掉的 Hz 定时器都不算执行。
             提示符处不能停：键写进环之后还要 conPump 把这一字节交回壳。
             客程序只是可运行、还没取指时也不能睡，否则没人 schedule。
             停机和系统调用都会放开这把闩。 */
          const parkForGuest = async (): Promise<boolean> => {
            /* 已经取走的调用还在分发。键和客程序都不能把这一次回复截掉。 */
            if (serving || nativePreemptRequested(ordinal)) {
              return false;
            }
            if (forceRun > 0) {
              forceRun -= 1;
              return false;
            }
            if (!nativeTerminalLive() || !nativeGuestBusy(ordinal) || nativeGatePending()) {
              return false;
            }
            if (dataOctets() > 0) {
              await flush(false);
            }
            if (nativePreemptRequested(ordinal)) { return false; }
            serving = false;
            await nativeWaitLatch();
            /* 回来先走一圈。拍号可能已经变了，再睡会把显示程序留到下一次系统调用。 */
            return false;
          };
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2018, 101);
          const externalIrqFast = (): boolean => {
            if (checkedEntry(timerInTrap[ordinal]) || checkedEntry(pendingTraps[ordinal]).valid) {
              return false;
            }
            if (checkedEntry(externalTraps[ordinal]).length >= 8) {
              return false;
            }
            return peekCpuIrq(ordinal) !== null;
          };
          const ipiFast = (): boolean => {
            if (checkedEntry(timerInTrap[ordinal]) || checkedEntry(pendingTraps[ordinal]).valid || checkedEntry(externalTraps[ordinal]).length > 0) {
              return false;
            }
            return nativeIpiPeek(ordinal) !== null;
          };
          const timerFast = (): boolean => {
            if (!checkedEntry(timerArmed[ordinal])) {
              return false;
            }
            if (deliverAfterPartial[ordinal] === true) {
              return true;
            }
            if (nativeReplyPending(ordinal)) {
              return false;
            }
            if (checkedEntry(timerInTrap[ordinal]) || checkedEntry(pendingTraps[ordinal]).valid || checkedEntry(externalTraps[ordinal]).length > 0) {
              return false;
            }
            const now = nowNs();
            if (now - checkedEntry(timerLastCheckNs[ordinal]) < 1000000n) {
              return false;
            }
            return now >= checkedEntry(timerNextNs[ordinal]);
          };
          /* 装入要换掉这颗核。停在下一条宿主往返之前，避免旧固件再画一帧。 */
          const cutFetch = (): boolean => {
            if (!nativeInstallCut(ordinal)) {
              return false;
            }
            finishNativeYield(ordinal);
            return true;
          };
          for (;;) {
            if (cutFetch()) {
              return;
            }
            /* 设置页打开时，装入核和监督核把线程让给固件。否则每一帧要排在读盘和分发后面。 */
            if (ordinal !== 0 && RuntimeRoot.Hardware.Cpu.firmwareSetupHeld()) {
              await yieldTurn(false);
              continue;
            }
            /* 30 Hz 的 core() 空转。有真实指令或未取走的调用时不进入下面的取指。 */
            if (await pauseIdleSpin(ordinal)) {
              if (nativeAccount(ordinal, 0)) {
                return;
              }
            }
            if (await parkForGuest()) {
              continue;
            }
            if (cutFetch()) {
              return;
            }
            const budget = nativePaceBudget(ordinal);
            if (budget < 1) {
              await flush();
              dropShared();
              if (nativeAccount(ordinal, 0)) {
                return;
              }
              await yieldTurn(false);
              continue;
            }
            let ran = 0;
            let sliceAt = performance.now();
            /* 刚从闩上回来时，这一拍的第一条指令之前就把中断字交给内核。 */
            if (consumeBreak() && serving && anchor !== null) {
              restoreAnchor();
              serving = false;
            }
            /* 这一拍已经把下一条调用放进保持位时，先取走再让出。
               写出的回复会顺手叫醒显示。若在降频处把线程交出去，呈现要等下一拍，字形就晚十几毫秒。
               每拍只多取一次，后面的调用仍把线程还给固件。 */
            let pendingTake = 0;
            /* 环的通知先到，这一圈的读可能还在飞，读到的是旧次数。
               这一圈先跑完，下一圈再读一次，不要睡到下一拍显示。 */
            let pumpAgain = false;
            /* 这一圈已经走到给自己升频。中途按 1 毫秒停掉的不算，conPump 可能还停在缺页上。 */
            let sawEpilogue = false;
            /* 没人在取指时，主循环尾上把频率升回去就结束这一拍。
               同一毫秒里再转圈会把线程占满，固件和回收都排在后面。 */
            let restHigh = false;
            /* 入站有字时先把线程交给固件，键盘环才写得上。
               保持位里已经有调用时不再让。那次让出会把已经提交的写出拖过这一拍，字形跟着晚十几毫秒。
               固件写完环就会清掉入站标记。只看入站的话，这一拍读到的旧计数会留到下一次按键。
               写环留下的标记单独丢掉本地副本，这一圈读到的是刚写上的计数。 */
            const pressed = MetricRoot.Hardware.Motherboard.keySerialNow();
            const published = RuntimeRoot.Hardware.Cpu.takeKeyRing();
            /* 只在这一拍真有新键时丢掉环的副本。每拍都丢的话，conPump 每次都要再读一整圈。 */
            if (published > 0) {
              forgetKeyRing();
            }
            if (published > 0) {
              attentionSeen += published;
              pumpAgain = true;
              ringUnseen = true;
              /* 这一圈之前读到的次数不算数。要等通知之后再读到更大的次数。 */
              ringAdvanced = false;
              noteHot();
            }
            if (keyArrived()) {
              noteHot();
            }
            if (!nativeGatePending() && (pressed !== attentionSeen || RuntimeRoot.Hardware.Cpu.keyUnwritten())) {
              /* 叫醒没落到等待上就不记次数。下一拍再试，键不用干等那 8 毫秒。
                 这里不记住计数。环没写上之前，调用仍按 1 毫秒让出。 */
              await yieldTurn(true);
              RuntimeRoot.Hardware.Cpu.takeFirmwareCatch();
              forgetKeyRing();
            }
            const tracing = traceEnabled();
            while (ran < budget) {
              if ((ran & 63) === 0 && (nativeInstallCut(ordinal) || nativePreemptRequested(ordinal))) {
                if (nativePreemptRequested(ordinal)) {
                  nativeAcknowledgePreempt(ordinal);
                }
                finishNativeYield(ordinal);
                return;
              }
              if ((ran & 63) === 0) {
                let interrupted = false;
                if (externalIrqFast()) {
                  interrupted = await maybeExternalIrq(ordinal, state, captureTrapShadow);
                }
                if (!interrupted && ipiFast()) {
                  interrupted = await maybeIpi(ordinal, state, captureTrapShadow);
                }
                if (!interrupted && timerFast()) {
                  interrupted = await maybeTimer(ordinal, state, captureTrapShadow);
                }
                if (interrupted) {
                  ran += 1;
                  continue;
                }
              }
              if (tracing) {
                noteNativeInsn(ordinal, state, baseNum, 1);
              }
              const fastLimit = Math.min(sliceCheck - (ran & (sliceCheck - 1)), budget - ran);
              let fastHalt = false;
              if (fastLimit > 0) {
                const fast = runNativeFast(state, port, fastLimit);
                if (fast.steps > 0) {
                  ran += fast.steps;
                  if (fast.kind === "cont") {
                    if ((ran & (sliceCheck - 1)) === 0) {
                      if (
                        !RuntimeRoot.Hardware.Cpu.supervisorCore(ordinal)
                        && RuntimeRoot.Hardware.Cpu.supervisorBreakArmed()
                      ) {
                        break;
                      }
                      if (performance.now() - sliceAt >= sliceMs) {
                        if (serving) {
                          if (yieldForcedNow() || nativeGatePending() || RuntimeRoot.Hardware.Cpu.keyRingPending()
                            || RuntimeRoot.Hardware.Cpu.nativeFirmwareAwaiting()) {
                            await yieldTurn(false);
                            if (consumeBreak() && anchor !== null) {
                              restoreAnchor();
                              serving = false;
                            }
                          }
                          sliceAt = performance.now();
                        } else {
                          break;
                        }
                      }
                    }
                    continue;
                  }
                }
                if (fast.kind === "halt") {
                  fastHalt = true;
                }
              }
              let outcome: ReturnType<typeof stepNative>;
              if (fastHalt) {
                outcome = "halt";
              } else try {
                outcome = stepNative(state, port);
              } catch (error: unknown) {
                if (!isNativeMiss(error)) {
                  throw error;
                }
                if (error.move !== null) {
                  const host = error.move.host;
                  if (host !== undefined) {
                    await flush(false);
                    forgetRange(BigInt(host.fromOctet) * 8n, BigInt(host.count));
                    forgetRange(BigInt(host.toOctet) * 8n, BigInt(host.count));
                    const hostMoveStarted = performance.now();
                    await nativeMoveSpan(ordinal, BigInt(host.fromOctet) * 8n, BigInt(host.toOctet) * 8n, host.count);
                    dataMetrics.moves += 1;
                    dataMetrics.moveBytes += host.count;
                    dataMetrics.batches += 1;
                    const hostMoveElapsed = performance.now() - hostMoveStarted;
                    if (hostMoveElapsed > dataMetrics.maxUninterruptibleMs) {
                      dataMetrics.maxUninterruptibleMs = hostMoveElapsed;
                    }
                    state.reg[host.resultReg ?? 0] = BigInt(host.count);
                    if (host.nextRip !== undefined) {
                      state.rip = host.nextRip;
                    }
                    continue;
                  }
                  await fillMoveRange(error.move);
                  continue;
                }
                /* 32 位寄存器往返只送 4 个八位组。不把这一页装进缓存，也不占这一拍的 1 毫秒。 */
                if (trngGate.claims(error.bit)) {
                  const served = await trngGate.finish(
                    error.bit,
                    (address, length): Promise<Uint8Array> => nativeReadSpan(ordinal, address, length),
                    (address, bytes): Promise<void> => nativeWriteSpan(ordinal, address, bytes),
                  );
                  if (!served) {
                    throw new Error("native MMIO failed bit=" + String(error.bit));
                  }
                  sliceAt = performance.now();
                  continue;
                }
                if (clkGate.claims(error.bit)) {
                  const served = await clkGate.finish(
                    error.bit,
                    (address, length): Promise<Uint8Array> => nativeReadSpan(ordinal, address, length),
                    (address, bytes): Promise<void> => nativeWriteSpan(ordinal, address, bytes),
                  );
                  if (!served) {
                    throw new Error("native clock MMIO failed bit=" + String(error.bit));
                  }
                  sliceAt = performance.now();
                  continue;
                }
                if (dmaGate.claims(error.bit)) {
                  const served = await dmaGate.finish(
                    error.bit,
                    (address, length): Promise<Uint8Array> => nativeReadSpan(ordinal, address, length),
                    (address, bytes): Promise<void> => nativeWriteSpan(ordinal, address, bytes),
                  );
                  if (!served) {
                    throw new Error("native dma MMIO failed bit=" + String(error.bit));
                  }
                  sliceAt = performance.now();
                  continue;
                }
                if (zxd2Gate.claims(error.bit)) {
                  const served = await zxd2Gate.finish(
                    error.bit,
                    (address, length): Promise<Uint8Array> => nativeReadSpan(ordinal, address, length),
                    (address, bytes): Promise<void> => nativeWriteSpan(ordinal, address, bytes),
                  );
                  if (!served) {
                    throw new Error("native zxd2 MMIO failed bit=" + String(error.bit));
                  }
                  sliceAt = performance.now();
                  continue;
                }
                if (iommuGate.claims(error.bit)) {
                  const served = await iommuGate.finish(
                    error.bit,
                    (address, length): Promise<Uint8Array> => nativeReadSpan(ordinal, address, length),
                    (address, bytes): Promise<void> => nativeWriteSpan(ordinal, address, bytes),
                  );
                  if (!served) {
                    throw new Error("native iommu MMIO failed bit=" + String(error.bit));
                  }
                  sliceAt = performance.now();
                  continue;
                }
                const missed = Number(error.bit);
                if (bootWord(missed)) {
                  const bytes = await nativeReadSpan(ordinal, error.bit, 8);
                  if (bytes.length !== 8) {
                    throw new Error("short boot mailbox read");
                  }
                  sparseSet(missed / 8, bytes[0] ?? 0);
                  for (let i = 1; i < bytes.length; ++i) {
                    sparseSet(missed / 8 + i, bytes[i] ?? 0);
                  }
                  sharedReload.add(missed);
                  continue;
                }
                if (await fill(error.bit)) { ringAdvanced = true; }
                if (recall(error.bit / 8n) === undefined) {
                  throw new Error("native fetch failed bit=" + String(error.bit) + " rip=" + String(state.rip) + " bytes=" + bytesAt(state.rip) + " last=" + lastAccess);
                }
                /* 键盘环刚读回来。下一拍开头会丢掉这份副本。
                   这一条 load 还没把次数写进寄存器就停的话，conPump 看不见已经进环的键，
                   监督核接着睡到下一次按下。这一条必须马上再执行。
                   别的缺页仍按 1 毫秒把线程还给固件，避免一长串缺页占住写环。 */
                if (keyRingOctet(Number(error.bit / 8n))) {
                  /* 读环的往返不占这一拍的 1 毫秒。占了的话，次数刚进寄存器，后面的 conWake 又被截掉。 */
                  sliceAt = performance.now();
                  continue;
                }
                /* 让出切片会撤销共享页，所以必须先重试引发缺页的那条指令。
                   否则一次往返超过切片就陷入「填页、丢页、再填页」。 */
                if (error.bit / 8n >= sharedOctet && performance.now() - sliceAt >= sliceMs && !serving) {
                  break;
                }
                continue;
              }
              if (outcome === "cont") {
                ran += 1;
                if ((ran & (sliceCheck - 1)) === 0) {
                  if (
                    !RuntimeRoot.Hardware.Cpu.supervisorCore(ordinal)
                    && RuntimeRoot.Hardware.Cpu.supervisorBreakArmed()
                  ) {
                    break;
                  }
                  if (performance.now() - sliceAt >= sliceMs) {
                    if (serving) {
                      /* 只有别的核/键/固件真的在等这个线程时才让出到宏任务；
                         普通一次客机调用在 1 ms 切片上反复排 MessageChannel 会把几毫秒的服务拖慢数倍。 */
                      if (yieldForcedNow() || nativeGatePending() || RuntimeRoot.Hardware.Cpu.keyRingPending()
                        || RuntimeRoot.Hardware.Cpu.nativeFirmwareAwaiting()
                        || RuntimeRoot.Hardware.Cpu.supervisorCore(ordinal)) {
                        await yieldTurn(false);
                        if (consumeBreak() && anchor !== null) {
                          restoreAnchor();
                          serving = false;
                        }
                      }
                      sliceAt = performance.now();
                    } else {
                      break;
                    }
                  }
                }
                continue;
              }
              noteIdleShape(ordinal, typeof outcome === "object" && outcome.opcode === NativeEscapeCore);
              /* 换映像已经切断这颗核。这条转义若是绘制或写出，不能再送出去。 */
              if (cutFetch()) {
                return;
              }
              /* 连续的存储先留在本核心。每一拍结束都整段送出的话，一次调用会被切成几十次二十字节的往返。
                 回复、调度、绘制、搬运和装入之前整段送出。打开字体面仍先送出。
                 画字符串时标量已经抄齐就留在本核心，缺字才送出，避免抄到空页。攒过 64KB 仍马上送。 */
              let mailboxOnly = false;
              let stagedFont = false;
              let fillFont: { readonly start: number; readonly glyphs: number } | null = null;
              /* 这一行的标量还在本核心缓冲里。抄齐了就交给绘制队列，避免每行再向主板读一次。
                 缺任何一个八位组就先把脏页写回，再读回这一行并留在缓冲里。下一行就能抄齐。 */
              if (typeof outcome === "object" && outcome.opcode === NativeEscapeAccel && ordinal === 2) {
                const operation = readReg(state, outcome.regs, 1);
                if (operation === 42n) {
                  RuntimeRoot.Hardware.Cpu.stageNativeFont(ordinal, null);
                  const rawAddress = readReg(state, outcome.regs, 2);
                  const rawCount = readReg(state, outcome.regs, 3);
                  if (rawAddress !== null && rawCount !== null) {
                    const address = floatInteger(rawAddress);
                    const glyphs = floatInteger(rawCount);
                    if (
                      address !== null
                      && glyphs !== null
                      && address >= 0
                      && address % 8 === 0
                      && glyphs > 0
                      && glyphs <= Math.floor(Number.MAX_SAFE_INTEGER / 4)
                      && BigInt(address) + BigInt(glyphs) * 32n <= BigInt(Machine.LineBits)
                    ) {
                      const octets = glyphs * 4;
                      const start = address / 8;
                      const bytes = recallContiguousSpan(recallNum, start, octets);
                      if (bytes !== null) {
                        RuntimeRoot.Hardware.Cpu.stageNativeFont(ordinal, bytes);
                        stagedFont = true;
                      } else {
                        fillFont = { start, glyphs };
                      }
                    }
                  }
                }
              }
              if (typeof outcome === "object") {
                const opcode = outcome.opcode;
                let expose = mustExpose(opcode) || dataOctets() >= 65536;
                if (opcode === NativeEscapeAccel) {
                  const operation = readReg(state, outcome.regs, 1);
                  if (operation === 40n || (operation === 42n && !stagedFont)) {
                    expose = true;
                  }
                }
                const quiet = opcode === NativeEscapeHertz
                  || opcode === NativeEscapeCore
                  || opcode === NativeEscapeQuery
                  || opcode === NativeEscapeDwell
                  || opcode === NativeEscapeInbox
                  || opcode === NativeEscapePortState
                  || opcode === NativeEscapePortChar
                  || opcode === NativeEscapePortByte;
                mailboxOnly = dataOctets() < 65536 && (quiet || !expose);
                if (opcode === NativeEscapeDwell) {
                  const dwellMs = readReg(state, outcome.regs, 0);
                  if (dwellMs === 0n) {
                    /* memory::fence in a bare kernel: publish all pending
                       octets, including the supervisor's low test words. */
                    mailboxOnly = false;
                  }
                }
              }
              /* 调度、矩形和呈现读不到监督核窗口里的格子。那些字留到这一拍结束再送。
                 客程序窗口里的返回值仍在这一次送出。 */
              const skipOwn = typeof outcome === "object"
                && (outcome.opcode === NativeEscapeSchedule
                  || outcome.opcode === NativeEscapePresent
                  || outcome.opcode === NativeEscapeCharacter)
                && dataOctets() < 65536;
              await flush(mailboxOnly, null, skipOwn);
              if (typeof outcome === "object" && outcome.opcode === NativeEscapeDwell) {
                const fenceMs = readReg(state, outcome.regs, 0);
                if (fenceMs === 0n) {
                  dropShared();
                  forgetRange(1114112n, 4096n);
                }
              }
              /* 缓冲里缺的那一行已经写回主板。读回来留在本核心，绘制队列直接带上这些字节。 */
              if (fillFont !== null) {
                const filled = await nativeReadSpan(ordinal, BigInt(fillFont.start) * 8n, fillFont.glyphs * 4);
                if (filled.length === fillFont.glyphs * 4) {
                  install(BigInt(fillFont.start), filled);
                  RuntimeRoot.Hardware.Cpu.stageNativeFont(ordinal, filled);
                }
              }
              if (outcome === "halt") {
                finishNativeHalt(ordinal);
                return;
              }
              if (outcome === "fault") {
                const detail = nativeFaultDetail();
                throw new Error("native fault rip=" + String(state.rip) + " bytes=" + bytesAt(state.rip) + " last=" + lastAccess + " regs=" + state.reg.map((value) => value.toString(16)).join(",") + (detail.length > 0 ? " detail=" + detail : ""));
              }
              if (outcome === "syscall") {
                await flush();
                const posted = await trapCompat(ordinal, state);
                if (!posted) {
                  state.rip -= 2n;
                  nativeYield(ordinal);
                  finishNativeYield(ordinal);
                  return;
                }
                /* 兼容调用也停在回复写回之前。定时器若已武装，就在这个窗口里等到本次期限。 */
                await holdArmedTimerThroughReply(ordinal, state, captureTrapShadow);
                waiting = true;
                return;
              }
              /* hertz(30) 再 hertz(100000000) 不再按低频率补睡。chargePace 只记账。 */
              const applied = await applyEscape(ordinal, state, outcome);
              /* 这条转义可能就是装入。回来时映像已经换过，不能再按旧固件往下做。 */
              if (cutFetch()) {
                return;
              }
              if (outcome.opcode === NativeEscapeCarry || outcome.opcode === NativeEscapeFill || outcome.opcode === NativeEscapeOffer) {
                const addressSlot = outcome.opcode === NativeEscapeFill ? 2 : 4;
                const countSlot = outcome.opcode === NativeEscapeFill ? 3 : 5;
                const address = readReg(state, outcome.regs, addressSlot);
                const count = readReg(state, outcome.regs, countSlot);
                if (address === null || count === null) {
                  pages.clear();
                  sparseClear();
                  dropPageCache();
                } else {
                  forgetRange(address, count);
                  /* 搬回的数据可能写在调用者的用户缓冲里，调用者自己的页缓存
                     也要按同一范围作废，避免下一次读到陈旧字节。 */
                  for (const [otherOrdinal, hook] of nativeForgetHooks) {
                    if (otherOrdinal !== ordinal) {
                      hook(address, count);
                    }
                  }
                }
              }
              let tookCall = false;
              if (outcome.opcode === NativeEscapeTake) {
                const foundSlot = outcome.regs[0];
                const found = foundSlot === undefined ? 0n : state.reg[foundSlot] ?? 0n;
                if (found === 1n) {
                  const packedSlot = outcome.regs[1];
                  const packed = packedSlot === undefined ? 0n : state.reg[packedSlot] ?? 0n;
                  dropCaller(Number(packed >> 32n));
                  /* 调用号已经在寄存器里。分发紧挨着这条 take，不要先让出再做。
                     切片仍是 1 毫秒。不再放到 32 毫秒，否则固件的 poll 要等分发跑完。 */
                  serving = true;
                  tookCall = true;
                } else {
                  anchor = {
                    reg: state.reg.slice(),
                    rip: state.rip,
                    cf: state.cf,
                    zf: state.zf,
                    sf: state.sf,
                    of: state.of,
                    pf: state.pf,
                  };
                  if (ringAdvanced) {
                    /* 新的监督循环读完键盘后必经 take，不再以调频作为唯一收尾信号。 */
                    sawEpilogue = true;
                  }
                }
              }
              /* 只有给自己降频或升频，才表示主循环这一圈已经走完。
                 spawn 里给子核设 1000000 也是 hertz。把它当成收尾的话，
                 schedWake 还没执行，监督核就睡到下一次按键，壳停在 spawn。 */
              const hertzTarget = outcome.opcode === NativeEscapeHertz
                ? readReg(state, outcome.regs, 0)
                : null;
              const selfHertz = hertzTarget === BigInt(ordinal);
              /* 给自己升频是主循环这一圈的收尾，分发函数已经返回。
                 同核 spawn 可以不回复就返回，那一拍仍要结束，子任务才跑得起来。 */
              if (selfHertz || outcome.opcode === NativeEscapePass
                  || (outcome.opcode === NativeEscapeTake && !tookCall)) {
                serving = false;
              }
              if (applied === "fault") {
                throw new Error("native escape fault rip=" + String(state.rip) + " bytes=" + bytesAt(state.rip) + " last=" + lastAccess + " regs=" + state.reg.map((value) => value.toString(16)).join(","));
              }
              if (applied === "wait") {
                /* 回复还没写进寄存器。先等已经武装的定时器到期，再决定是就地写回还是交回调度。 */
                await holdArmedTimerThroughReply(ordinal, state, captureTrapShadow);
                if (!state.compat && nativeReplyReady(ordinal)) {
                  const reply = acceptNativeReply(ordinal);
                  if (state.reg[reply.reg] === undefined) {
                    throw new Error("native syscall cannot resume");
                  }
                  state.reg[reply.reg] = reply.value;
                  continue;
                }
                waiting = true;
                return;
              }
              if (applied === "yield") {
                finishNativeYield(ordinal);
                return;
              }
              if (tookCall && performance.now() - sliceAt < sliceMs) {
                continue;
              }
              /* 查询不离开这一拍。调度每圈要问好几次核心状态，每次都让出会把按键推迟到下一次空转。
                 已经攒下的绘制同样留在这一拍里。一行一次让出，滚屏会把换行拖到好几秒。
                 打开字体面要等编号，不在这里连着做。 */
              if (outcome.opcode === NativeEscapeQuery && performance.now() - sliceAt < sliceMs) {
                continue;
              }
              if (outcome.opcode === NativeEscapeAccel && performance.now() - sliceAt < sliceMs) {
                const operation = readReg(state, outcome.regs, 1);
                if (operation !== 40n) {
                  continue;
                }
              }
              /* 固件还等着交换结果时，不能用已经解决的承诺立刻再跑。
             那会占住微任务，方向 2 的结果进不了队，键写进环要等十几毫秒。 */
              if (
                outcome.opcode === NativeEscapeCore
                && nativeTerminalLive()
                && !nativeGuestBusy(ordinal)
                && !RuntimeRoot.Hardware.Cpu.nativeGatePending()
                && !RuntimeRoot.Hardware.Cpu.keyRingPending()
              ) {
                restHigh = true;
              }
              if (
                (selfHertz || outcome.opcode === NativeEscapeCore)
                && performance.now() - sliceAt < sliceMs
                && !(outcome.opcode === NativeEscapeCore && idleSpinning(ordinal))
              ) {
                /* 自己的 core() 后面那次升频已经跑完。这一拍到此为止，去等键或显示拍。
                   给别的核设频率不是这一拍的收尾。 */
                if (!(restHigh && selfHertz)) {
                  continue;
                }
                restHigh = false;
                sawEpilogue = true;
              }
              /* 这次调用还没走到降频或 core。中间让出会把写出和呈现切成十几毫秒。
                 收尾那次给自己升频已经把 serving 清掉。同核 spawn 没回复也一样，
                 否则子任务的下一次调用进不了这一条线程。
                 按下还没进环才切开。松开键的交换还在飞时不要切，呈现会被切成十几毫秒。
                 正在分发时仍每 1 毫秒让出一个宏任务，Ctrl+C 才能写进环。
                 这一拍不按「有任意键」睡到下一次按下，spawn 才不会停在清表上。 */
              if (!serving && performance.now() - sliceAt >= sliceMs && keyArrived()) {
                break;
              }
              /* 不离开这一拍的数据窗。只让出一个宏任务，让 Ctrl+C 写进环，然后接着做这次调用。 */
              if (consumeBreak() && serving && anchor !== null) {
                restoreAnchor();
                serving = false;
              }
              if (serving && performance.now() - sliceAt >= sliceMs) {
                if (yieldForcedNow() || nativeGatePending() || RuntimeRoot.Hardware.Cpu.keyRingPending()
                  || RuntimeRoot.Hardware.Cpu.nativeFirmwareAwaiting()
                  || RuntimeRoot.Hardware.Cpu.supervisorCore(ordinal)) {
                  await yieldTurn(false);
                  if (consumeBreak() && anchor !== null) {
                    restoreAnchor();
                    serving = false;
                  }
                }
                sliceAt = performance.now();
                continue;
              }
              if (serving) {
                continue;
              }
              /* pass 之后的收尾（尤其 schedule）仍在同一段内核逻辑里。
                 立刻让出会把子核唤醒拖到下一次宿主回合；继续跑到空 take 或时间片用完。 */
              if (outcome.opcode === NativeEscapePass && performance.now() - sliceAt < sliceMs) {
                continue;
              }
              if (nativeGatePending() && pendingTake < 1) {
                pendingTake += 1;
                continue;
              }
              break;
            }
            if (cutFetch()) {
              return;
            }
            /* 这一拍被系统调用或查询打断时，数据窗继续留着。
               以前只要这一拍不是被钟截断就会整段送出，相邻的几个字被拆成二十字节一次。
               超过 64KB 仍送，引导清表不会堆在缓冲里。
               调用中间没送出的格子留在缓冲里，绘制队列已经抄过。不在这一拍结束时再搬一次。 */
            await flush(dataOctets() < 65536);
            dropShared();
            await nativeChargePace(ordinal, ran);
            if (nativeAccount(ordinal, ran)) {
              return;
            }
            /* 客程序正在执行指令时，监督核停在保持位上。空转扫表会把线程从命令手里抢走。
               调用写入保持位后立刻继续。客程序还没跑起来、或正停在读键盘里时不在这里等。 */
            if (await parkForGuest()) {
              continue;
            }
            /* 通知之后至少要读到一次更大的次数，并且那一圈已经走完主循环。
               只走到升频还不够：升频前的 conPump 可能仍拿着旧次数。 */
            if (ringUnseen && ringAdvanced && sawEpilogue && published === 0) {
              ringUnseen = false;
              ringAdvanced = false;
            }
            supervisorPoke(ordinal);
            if (pumpAgain) {
              pumpAgain = false;
              continue;
            }
            /* 正在处理一条客机调用时，没有别的核/键/固件等待就不切宏任务；
               一次调用在固定条数边界反复排 MessageChannel 会把每次读写拖慢数毫秒；
               现在由 1 毫秒墙钟切片统一决定何时让出。 */
            if (!serving || yieldForcedNow() || nativeGatePending() || RuntimeRoot.Hardware.Cpu.keyRingPending()
              || RuntimeRoot.Hardware.Cpu.nativeFirmwareAwaiting()) {
              await yieldTurn(false);
            }
            /* 空转自己会读键环，把旗标清掉，避免下一次调用刚开始就被拉回。
               这次调用还在做、而且 Ctrl+C 已经进环：回到最近一次空转 take，让监督循环去终止前台。 */
            /* 只有监督核能清这面旗。客核每拍都清的话，中断在监督核看见之前就没了。 */
            if (RuntimeRoot.Hardware.Cpu.supervisorCore(ordinal)) {
              if (consumeBreak() && serving && anchor !== null) {
                restoreAnchor();
                serving = false;
              }
            }
          }
        } catch (error: unknown) {
          /* 装入切断。停机后退出，不要把这次当成原生故障再抛给调度。 */
          if (typeof error === "object" && error !== null && (error as { installCut?: unknown }).installCut === true) {
            finishNativeYield(ordinal);
            return;
          }
          if (!waiting) {
            haltCore(ordinal);
          }
          throw error;
        } finally {
          nativeForgetHooks.delete(ordinal);
          leaveNativeImage(ordinal);
          nativeSettleInstallCut(ordinal);
        }
      }

      /**
       * 调度在回复已经放进保持位之后调用。
       * 回复写入原生寄存器，再从留下的位地址继续，直到停机或再一次系统调用。
       */
      async function resumeNative(ordinal: number): Promise<void> {
        const frame = readNativeFrame(ordinal);
        const baseBit = readNativeWindow(ordinal);
        if (frame === null || baseBit === null) {
          throw new Error("native syscall cannot resume");
        }
        if (nativeReplyPending(ordinal)) {
          const reply = acceptNativeReply(ordinal);
          if (frame.reg[reply.reg] === undefined) {
            throw new Error("native syscall cannot resume");
          }
          frame.reg[reply.reg] = reply.value;
        }
        const stopped = await runPrepared(ordinal, frame, baseBit, null);
        if (stopped.kind === "yield") {
          finishNativeYield(ordinal);
          return;
        }
        if (stopped.kind === "fault") {
          throw new Error("native resume faulted");
        }
      }

      /**
       * 宿主探针用的 IRQ 栈顶。
       * 已经有 TVBR 时必须用那颗核的栈顶。
       * 否则留出 1024 字节帧，并且满足 2048 位对齐。和 maybeTimer 用的是同一条校验。
       */
      export function probeTimerStackTop(ordinal: number): bigint | null {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= CoreSlots) {
          return null;
        }
        const tvbrTop = nativeTvbrStackTop(ordinal);
        if (tvbrTop !== null) {
          return validTimerStackTop(ordinal, tvbrTop) ? tvbrTop : null;
        }
        if (ordinal === 3) {
          const top = ApBootLayout.IrqStackTopBits;
          return validTimerStackTop(ordinal, top) ? top : null;
        }
        const stackBase = BringupLayout.TrapCtlBaseBits + 256n * 8n;
        const top = stackBase + IrqShadowFrameBits;
        return validTimerStackTop(ordinal, top) ? top : null;
      }

      /** 清掉这颗核的 maybeTimer 返回记录。不改拒绝和进入次数。 */
      export function resetGuestTimerProbe(ordinal: number): void {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= timerProbeCalls.length) {
          return;
        }
        timerProbeCalls[ordinal] = 0;
        timerProbeLast[ordinal] = "";
        const transitions = timerProbeTransitions[ordinal];
        if (transitions !== undefined) {
          transitions.length = 0;
        }
        timerProbeCounts[ordinal] = {};
      }

      /**
       * 宿主把定时器武装到一颗已经在取指的核上。
       * 期限写成已经到期，这样下一次 maybeTimer 不用等 10 毫秒。
       * 半份影子窗口从关着开始，第一次到期只抄一半。
       */
      export function armGuestTimerProbe(ordinal: number, entryPc: bigint, stackTop: bigint): string {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= CoreSlots) {
          return "bad-ordinal";
        }
        if (entryPc <= 0n || entryPc >= (1n << 35n) || entryPc % 8n !== 0n) {
          return "bad-entry";
        }
        if (!validTimerStackTop(ordinal, stackTop)) {
          return "bad-stack";
        }
        if (timerInTrap[ordinal] === true || checkedEntry(pendingTraps[ordinal]).valid || checkedEntry(externalTraps[ordinal]).length > 0) {
          return "frame-open";
        }
        nativeSetTimerEntry(ordinal, entryPc);
        timerStackTopBits[ordinal] = stackTop;
        timerNextNs[ordinal] = 0n;
        timerLastCheckNs[ordinal] = 0n;
        partialGpr[ordinal] = null;
        partialWindowUsed[ordinal] = false;
        deliverAfterPartial[ordinal] = false;
        Atomics.store(ptRegsPartial, ordinal, 0);
        timerArmed[ordinal] = true;
        return "armed";
      }

      export function disarmGuestTimerProbe(ordinal: number): void {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= timerArmed.length) {
          return;
        }
        timerArmed[ordinal] = false;
      }

      /** 这颗核的定时器现在是不是武装着。只给宿主探针看，不改标志。 */
      export function guestTimerArmed(ordinal: number): boolean {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= timerArmed.length) {
          return false;
        }
        return timerArmed[ordinal] === true;
      }

      export function guestTimerProbeTrace(ordinal: number): {
        readonly calls: number;
        readonly last: string;
        readonly transitions: readonly string[];
        readonly counts: Readonly<Record<string, number>>;
      } {
        const counts = timerProbeCounts[ordinal] ?? {};
        const copy: Record<string, number> = {};
        for (const key of Object.keys(counts)) {
          copy[key] = counts[key] ?? 0;
        }
        return {
          calls: timerProbeCalls[ordinal] ?? 0,
          last: timerProbeLast[ordinal] ?? "",
          transitions: (timerProbeTransitions[ordinal] ?? []).slice(),
          counts: copy,
        };
      }

      const bindGuestTimerProbe = RuntimeRoot.Hardware.Cpu.bindGuestTimerProbe;
      const bindNativeForget = RuntimeRoot.Hardware.Cpu.bindNativeForget;
      bindNativeResume((ordinal: number): Promise<void> => resumeNative(ordinal));
      bindNativeImage((ordinal: number): Promise<void> => runNativeImage(ordinal));
      bindGuestTimerProbe({
        reset: resetGuestTimerProbe,
        arm: armGuestTimerProbe,
        disarm: disarmGuestTimerProbe,
        stackTop: probeTimerStackTop,
        trace: guestTimerProbeTrace,
      });
      bindNativeForget((ordinal: number, address: bigint, bytes: number): void => {
        const hook = nativeForgetHooks.get(ordinal);
        if (hook !== undefined) {
          hook(address, BigInt(bytes));
        }
      });
    }
  }
}
