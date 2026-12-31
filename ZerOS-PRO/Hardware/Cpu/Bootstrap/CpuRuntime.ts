/**
 * @module ZerOS.Hardware.Cpu.CpuRuntime
 * @description CPU 主体：调度、执行入口、核心间保持位
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只在 CPU 线程里使用。核心 Worker 由主板创建；这里保存主板交来的端口。
 * 调度和 Pass / Take 不经过主板。Place 与 Add 只改核心上的寄存器。
 * Load / Store 把一条访存命令交给那个核心，由核心送给主板。
 * install 替换另一颗核心的指令序列，不创建进程。目标正在执行时，先停在下一条指令边界再换。
 * 动态库必须用 attach 接到末尾。Hz 只作时间片基线，不按 1000/Hz 把还有指令的核心睡住。
 * 没被核心吸收的访存、查询和端口，只要后一条不读前一条写入的寄存器，就并成一次消息。
 * halt、yield、svc、gate、schedule、release、bound、slice、抢占和时间片仍是单条边界。
 * capture 与 restore 在官方标定的 64 个槽里保存或放回寄存器、下一条、已装入序列和链接目录，也不创建进程。
 * 映像用和开机相同的解码器解一次，执行时不再从那段地址取指。
 * 停机时把宿主记录发给主板线程。那不是客程序指令，也不写进客程序能读的内存。
 * 用户核 3 到 7 成为客核心之后，指令失败只停这一颗：查询上是停止、原因 0，宿主记录里的原因才是 3。
 * 自检结束后，固件、沙盒、监督核，以及还没成为客核心的装入程序，失败都送到错误帧。
 * 显卡来源不送错误帧。自检还没结束时，仍只有监督核会上报，免得探针里的预期失败画成整机停机。
 * 0 号核心正忙时，失败帧在下一条指令边界上接替它。这次接替不记成新的失败。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 核心表
 *   3. 调度与传递
 *   4. 执行
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/CpuConfig";
import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as BringupRoot } from "../../Machine/TrapCtl.generated";
import { ZerOS as ApBootRoot } from "../../Machine/ApBoot.generated";
import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as ClockConfigRoot } from "../../Clock/Config/ClockConfig";
import { ZerOS as ClockWindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as TimerRegisterRoot } from "../../Clock/Enum/TimerRegister";
import { ZerOS as CoreRunStateRoot } from "../Enum/CoreRunState";
import { ZerOS as MetricKindRoot } from "../Enum/MetricKind";
import { ZerOS as HertzRoot } from "../Structure/Hertz";
import { ZerOS as OpcodeRoot } from "../../Motherboard/Enum/MemoryOpcode";
import { ZerOS as DirectionRoot } from "../../Motherboard/Enum/ChannelDirection";
import { type ZerOS as CommandResultRoot } from "../Structure/CpuCommandResult";
import { ZerOS as InstructionValueRoot, type ZerOS as InstructionRoot } from "../Structure/CpuInstruction";
import { ZerOS as ImageContractRoot } from "../Native/ImageContract";
import { ZerOS as ZbinRuntimeRoot } from "../Native/ZbinRuntime";
import { ZerOS as Zcp3CoreRoot } from "../Native/Zcp3Core";
import { ZerOS as IrqStackWitnessRoot } from "../Native/IrqStackWitness";
import { ZerOS as SmpLockRoot } from "../Native/SmpLockPage";
import { ZerOS as InputRingRoot } from "../../Input/Host/InputRingPage";
import { ZerOS as InputLayoutRoot } from "../../Input/Config/InputWireLayout";
import { ZerOS as SyncMemoryMailboxRoot } from "../../Motherboard/Host/SyncMemoryMailbox";
import { ZerOS as PreemptLatencyRoot } from "../Native/PreemptLatency";
import { ZerOS as ZapTrapRoot } from "./ZapTrap";
import { ZerOS as CpuIrqRoot } from "./CpuIrq";
import { ZerOS as CoreBootRoot } from "../../Machine/ApBoot.cores.generated";
import { ZerOS as CoreMachineRoot } from "../../Machine/MachineLayout.cores.generated";
import { ZerOS as NativeStateRoot } from "../Structure/NativeState";
import { ZerOS as CompatRoot } from "../Structure/CompatFrame";
import { ZerOS as CompatOwnersRoot } from "../Structure/CompatOwners";
import { ZerOS as BinaryRoot } from "../Structure/ProgramBinary";
import { ZerOS as ScanvRoot } from "../Structure/Scanv";
import { ZerOS as CompareRoot } from "../../Memory/Compare";
import { ZerOS as ChecksumRoot } from "../../Memory/Checksum";
import { ZerOS as RamPagePoolRoot } from "../../Memory/Space/RamPagePool";
import { ZerOS as GpuConfigRoot } from "../../Gpu/Config/GpuConfig";
import { ZerOS as MailboxRoot } from "../../Motherboard/Host/Mailbox";
import { ZerOS as MetricPageRoot } from "../../Motherboard/Host/MetricPage";
import { ZerOS as NativeRegisterRoot } from "../Enum/NativeRegister";
import { ZerOS as StopReasonRoot } from "../Enum/StopReason";
import { ZerOS as FaultRecordRoot } from "../Structure/FaultRecord";
import { ZerOS as DebugLogRoot } from "../../Debug/Host/DebugLog";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      type CoreRunState = CoreRunStateRoot.Hardware.Cpu.CoreRunState;
      type CpuCommandResult = CommandResultRoot.Hardware.Cpu.CpuCommandResult;
      type CpuInstruction = InstructionRoot.Hardware.Cpu.CpuInstruction;
      const parseCpuInstruction = InstructionValueRoot.Hardware.Cpu.parseCpuInstruction;
      type NativeState = NativeStateRoot.Hardware.Cpu.NativeState;
      const CoreStopMessage = MailboxRoot.Hardware.Motherboard.MailMessage.CoreStop;
      const FaultMessage = MailboxRoot.Hardware.Motherboard.MailMessage.Fault;
      const FaultLogMessage = MailboxRoot.Hardware.Motherboard.MailMessage.FaultLog;
      const faultFromText = FaultRecordRoot.Hardware.Cpu.faultFromText;
      const rememberFault = DebugLogRoot.Hardware.Debug.rememberFault;
      const StopReasonHalted = StopReasonRoot.Hardware.Cpu.StopReasonHalted;
      const StopReasonYielded = StopReasonRoot.Hardware.Cpu.StopReasonYielded;
      const StopReasonWaiting = StopReasonRoot.Hardware.Cpu.StopReasonWaiting;
      const StopReasonFailed = StopReasonRoot.Hardware.Cpu.StopReasonFailed;
      const NativeRegisterCount = NativeRegisterRoot.Hardware.Cpu.NativeRegisterCount;
      const NativeRsp = NativeRegisterRoot.Hardware.Cpu.NativeRsp;
      const traceEnabled = TracePageRoot.Hardware.Diagnostics.traceEnabled;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const traceNow = TracePageRoot.Hardware.Diagnostics.traceNow;
      const traceMemStatus = TracePageRoot.Hardware.Diagnostics.traceMemStatus;
      const traceServiceMem = TracePageRoot.Hardware.Diagnostics.traceServiceMem;
      const traceSpanBegin = TracePageRoot.Hardware.Diagnostics.traceSpanBegin;
      const traceSpanEnd = TracePageRoot.Hardware.Diagnostics.traceSpanEnd;
      const traceSpanEvent = TracePageRoot.Hardware.Diagnostics.traceSpanEvent;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const TraceHostEvent = TraceOpRoot.Hardware.Diagnostics.TraceHostEvent;
      /* 只收正在取指时停到指令边界的墙钟。已经停着的核心不从这里记。 */
      const notePreemptSample = PreemptLatencyRoot.Hardware.Cpu.notePreemptSample;

      const CoreCountMin = ConfigRoot.Hardware.Cpu.Config.CoreCountMin;
      const CoreCountMax = ConfigRoot.Hardware.Cpu.Config.CoreCountMax;
      const RegisterCount = ConfigRoot.Hardware.Cpu.Config.RegisterCount;
      const OfficialSlotCount = ConfigRoot.Hardware.Cpu.Config.OfficialSlotCount;
      const OfficialHertz = ConfigRoot.Hardware.Cpu.Config.OfficialHertz;
      const adoptClock = ClockRoot.Hardware.Clock.adoptClock;
      const clockOrigin = ClockRoot.Hardware.Clock.clockOrigin;
      const waitSpan = ClockRoot.Hardware.Clock.waitSpan;
      const MetricHertz = MetricKindRoot.Hardware.Cpu.MetricHertz;
      const MetricExecuted = MetricKindRoot.Hardware.Cpu.MetricExecuted;
      const isHertz = HertzRoot.Hardware.Cpu.isHertz;
      const CoreStateHalted = CoreRunStateRoot.Hardware.Cpu.CoreStateHalted;
      const CoreStateRunning = CoreRunStateRoot.Hardware.Cpu.CoreStateRunning;
      const memoryOpcodeDirection = OpcodeRoot.Hardware.Motherboard.memoryOpcodeDirection;
      const toMemoryOpcode = OpcodeRoot.Hardware.Motherboard.toMemoryOpcode;
      const ChannelDirectionRead = DirectionRoot.Hardware.Motherboard.ChannelDirectionRead;
      const inspectImage = ImageContractRoot.Hardware.Cpu.inspectImage;
      const createImageParseCache = ImageContractRoot.Hardware.Cpu.createImageParseCache;
      const ZbinRuntimeClass = ZbinRuntimeRoot.Hardware.Cpu.ZbinRuntime;
      type ZbinRuntimeInstallation = ZbinRuntimeRoot.Hardware.Cpu.ZbinRuntimeInstallation;
      type ZbinRuntime = ZbinRuntimeRoot.Hardware.Cpu.ZbinRuntime;
      type ZbinRuntimeLibraryInput = ZbinRuntimeRoot.Hardware.Cpu.ZbinRuntimeLibraryInput;
      type Zcp3Platform = Zcp3CoreRoot.Hardware.Cpu.Zcp3Platform;
      type Zcp3RunResult = Zcp3CoreRoot.Hardware.Cpu.Zcp3RunResult;
      type Zcp3MemoryMapping = Zcp3CoreRoot.Hardware.Cpu.Zcp3MemoryMapping;
      const Zcp3Status = Zcp3CoreRoot.Hardware.Cpu.Zcp3Status;
      const Zcp3ExecError = Zcp3CoreRoot.Hardware.Cpu.Zcp3ExecError;
      const Zcp3ServiceWait = Zcp3CoreRoot.Hardware.Cpu.Zcp3ServiceWait;
      const Zcp3MemoryAccessErrorClass = Zcp3CoreRoot.Hardware.Cpu.Zcp3MemoryAccessError;
      const irqStackWitness = IrqStackWitnessRoot.Hardware.Cpu.irqStackWitness;
      const parseZapTrapHandler = ZapTrapRoot.Hardware.Cpu.parseZapTrapHandler;
      const zapTrapPageBits = ZapTrapRoot.Hardware.Cpu.zapTrapPageBits;
      const peekCpuIrq = CpuIrqRoot.Hardware.Cpu.peekCpuIrq;
      const pickCpuIrq = CpuIrqRoot.Hardware.Cpu.pickCpuIrq;
      const completeCpuIrq = CpuIrqRoot.Hardware.Cpu.completeCpuIrq;
      const eoiCpuIrq = CpuIrqRoot.Hardware.Cpu.eoiCpuIrq;
      const zirq1MmioRead = CpuIrqRoot.Hardware.Cpu.zirq1MmioRead;
      const zirq1MmioWrite = CpuIrqRoot.Hardware.Cpu.zirq1MmioWrite;
      const zirq1MmioRange = CpuIrqRoot.Hardware.Cpu.zirq1MmioRange;
      const cpuIrqNest = CpuIrqRoot.Hardware.Cpu.cpuIrqNest;
      const maskCpuIrq = CpuIrqRoot.Hardware.Cpu.maskCpuIrq;
      const unmaskCpuIrq = CpuIrqRoot.Hardware.Cpu.unmaskCpuIrq;
      const irqWaitGeneration = CpuIrqRoot.Hardware.Cpu.irqWaitGeneration;
      const irqWaitActive = CpuIrqRoot.Hardware.Cpu.irqWaitActive;
      const irqWaitComplete = CpuIrqRoot.Hardware.Cpu.irqWaitComplete;
      const irqWaitArm = CpuIrqRoot.Hardware.Cpu.irqWaitArm;
      const irqWaitCancel = CpuIrqRoot.Hardware.Cpu.irqWaitCancel;
      const irqWaitTake = CpuIrqRoot.Hardware.Cpu.irqWaitTake;
      const lineMeta = CpuIrqRoot.Hardware.Cpu.lineMeta;
      const CoreApBoot = CoreBootRoot.Hardware.Machine.CoreApBoot;
      const CoreUserCores = new Set<number>(CoreMachineRoot.Hardware.Machine.CoreLayout.UserCores);
      /* cores 把 core 1/2 从固件/沙盒改成用户核；旧拓扑里它们没有 AP record，
         所以仍保持“不是用户核”。core 3..7 两种拓扑都是用户核。 */
      function userCoreOrdinal(ordinal: number): boolean {
        if (!CoreUserCores.has(ordinal) || ordinal >= declaredCoreCount) {
          return false;
        }
        return ordinal >= 3 || apRuntimeRecords.has(ordinal) || zapCores.has(ordinal);
      }
      const CoreBootStackTopBits = 393216n;
      const CoreIrqStackTopBits = 524288n;
      const CoreCanaryReserveBits = 1048576n;
      /* SMP shared test page: one 4 KiB physical page at 139,264 B. */
      const SmpSharedPageBits = 1114112n;
      const SmpSharedPageEndBits = SmpSharedPageBits + 32768n;
      /* vIRQ page offsets used by the ZAP external handler (bits). */
      const ZapExtEoiBits = 1408n;
      const ZapExtNestBits = 1472n;
      const MailboxSpanBytes = MailboxRoot.Hardware.Motherboard.MailboxSpanBytes;
      const SpanDefaultBytes = MailboxRoot.Hardware.Motherboard.SpanDefaultBytes;
      type ProgramImage = BinaryRoot.Hardware.Cpu.ProgramImage;
      type ProgramSymbol = BinaryRoot.Hardware.Cpu.ProgramSymbol;
      const RelocateSlotBits = ConfigRoot.Hardware.Cpu.Config.RelocateSlotBits;
      const RelocateDataFloor = ConfigRoot.Hardware.Cpu.Config.RelocateDataFloor;
      const Machine = MachineLayoutRoot.Hardware.Machine;
      const FrameEdgeMax = GpuConfigRoot.Hardware.Gpu.Config.FrameEdgeMax;
      const FramePixelMaxCount = GpuConfigRoot.Hardware.Gpu.Config.FramePixelMaxCount;
      const BringupLayout = BringupRoot.Hardware.Machine.BringupLayout;
      const ApBootLayout = ApBootRoot.Hardware.Machine.ApBootLayout;
      interface ApRuntimeRecord {
        cpu: number;
        state: "booting" | "online" | "failed";
        ack: boolean;
        nonce: bigint;
        recordBits: bigint;
        kcpuBaseBits: bigint;
        ackBits: bigint;
        startedAt: number;
        status: number;
      }
      const apRuntimeRecords = new Map<number, ApRuntimeRecord>();
      const quarantinedCores = new Set<number>();
      interface ZapTrapRange {
        readonly steps: readonly CpuInstruction[];
        readonly starts: Map<number, number>;
      }
      interface ZapExternalTrap {
        readonly line: number;
        readonly vector: number;
        readonly trigger: "level" | "edge";
      }
      interface ZapCoreState {
        handlers: Map<number, readonly CpuInstruction[]>;
        range: ZapTrapRange | null;
        pageBits: bigint;
        timerArmed: boolean;
        timerIntervalMs: number;
        timerNextMs: number;
        timerFire: number;
        timerLost: number;
        ipiPending: { readonly vector: number; readonly payload: bigint } | null;
        ipiFire: number;
        trapActive: boolean;
        trapReturnCursor: number;
        trapEnd: number;
        trapRegs: bigint[] | null;
        externalActive: boolean;
        externalLine: number;
        externalVector: number;
        externalTrigger: "level" | "edge";
        externalFrameBits: bigint;
        externalFire: number;
        externalLost: number;
        lastStatus: number;
        appendCount: number;
      }
      const zapCores = new Map<number, ZapCoreState>();
      function zapCoreState(ordinal: number): ZapCoreState {
        const found = zapCores.get(ordinal);
        if (found !== undefined) {
          return found;
        }
        const created: ZapCoreState = {
          handlers: new Map<number, readonly CpuInstruction[]>(),
          range: null,
          pageBits: 0n,
          timerArmed: false,
          timerIntervalMs: 10,
          timerNextMs: 0,
          timerFire: 0,
          timerLost: 0,
          ipiPending: null,
          ipiFire: 0,
          trapActive: false,
          trapReturnCursor: 0,
          trapEnd: 0,
          trapRegs: null,
          externalActive: false,
          externalLine: -1,
          externalVector: 0,
          externalTrigger: "level",
          externalFrameBits: 0n,
          externalFire: 0,
          externalLost: 0,
          lastStatus: 0,
          appendCount: 0,
        };
        zapCores.set(ordinal, created);
        return created;
      }

      /**
       * 在目标 ZAP 核的新序列尾部追加已登记的直线 handler。
       * 只追加，不改入口 stub/原有跳转；追加后让 worker 下次重发整段。
       */
      /**
       * ????????????????????????????????????
       * ????????????????????????????????
       */
      function rememberWorkerProgram(core: MountedCore, key: string): void {
        const at = core.workerProgramKeys.indexOf(key);
        if (at >= 0) {
          core.workerProgramKeys.splice(at, 1);
        }
        core.workerProgramKeys.push(key);
        while (core.workerProgramKeys.length > 16) {
          core.workerProgramKeys.shift();
        }
      }

      // Large relocated programs contain hundreds of thousands of small objects.
      // Send the final instructions in the existing lossless ZPB1 wire format.
      function sendProgram(
        port: MessagePort, message: Record<string, unknown>, steps: readonly CpuInstruction[] | null,
        key: string | null,
      ): void {
        if (key !== null) message["programKey"] = key;
        if (steps !== null && key !== null && steps.length >= 8192) {
          const binary = BinaryRoot.Hardware.Cpu.encodeProgramBinary(steps);
          message["binarySteps"] = binary;
          port.postMessage(message, [binary.buffer]);
          return;
        }
        if (steps !== null) message["steps"] = steps;
        port.postMessage(message);
      }

      function scheduleProgramPrefetch(
        ordinal: number,
        core: MountedCore,
        steps: readonly CpuInstruction[],
        programKey: string | null = null,
      ): void {
        if (steps.length === 0) {
          return;
        }
        core.installedKey = programKey;
        if (programKey !== null && core.workerProgramKeys.includes(programKey)) {
          core.heldProgram = steps;
          core.heldProgramKey = programKey;
          return;
        }
        setTimeout((): void => {
          if (cores.get(ordinal) !== core || core.installed !== steps || core.heldProgram === steps
              || core.imports.length !== 0) {
            return;
          }
          core.heldProgram = steps;
          core.heldProgramKey = programKey;
          try {
            const known = programKey !== null && core.workerProgramKeys.includes(programKey);
            sendProgram(core.port, { kind: "prefetch" }, known ? null : steps, programKey);
            if (programKey !== null && !known) {
              rememberWorkerProgram(core, programKey);
            }
          } catch {
            if (core.heldProgram === steps) {
              core.heldProgram = null;
              core.heldProgramKey = null;
            }
          }
        }, 0);
      }

      function appendZapHandlers(ordinal: number, steps: CpuInstruction[]): CpuInstruction[] {
        const state = zapCores.get(ordinal);
        if (state === undefined || state.handlers.size === 0) {
          if (state !== undefined) {
            state.range = null;
          }
          return steps;
        }
        const appended = steps.slice();
        const starts = new Map<number, number>();
        for (const [vector, handler] of state.handlers) {
          /* 程序没有终止 halt 时先撞上守卫，不能把 handler 当普通代码执行。 */
          appended.push({ Op: "halt" });
          starts.set(vector, appended.length);
          appended.push(...handler);
        }
        state.range = { steps: appended, starts };
        state.appendCount += 1;
        state.trapActive = false;
        state.trapRegs = null;
        const core = requireOrdinal(ordinal);
        core.heldProgram = null;
        core.heldProgramKey = null;
        core.installedKey = null;
        activeProgram.delete(ordinal);
        return appended;
      }

      function clearZapRange(ordinal: number): void {
        const state = zapCores.get(ordinal);
        if (state !== undefined) {
          state.range = null;
          state.trapActive = false;
          state.trapRegs = null;
          state.timerArmed = false;
          state.ipiPending = null;
        }
      }
      const ApProbe = {
        TimerCount: 0x80,
        TimerAck: 0x88,
        NestMax: 0x90,
        NestOverflow: 0x98,
        EoiCount: 0xA0,
        DoubleEoi: 0xA8,
        Spurious: 0xB0,
        IpiCount: 0xB8,
        WorkCount: 0xC0,
        Status: 0xC8,
        IpiPending: 0xD0,
        IrqPending: 0xD8,
        IrqLine: 0xE0,
        WorkLimitHit: 0xE8,
      } as const;
      let apNonceCounter = 0n;
      /**
       * 任务窗口 kUi+158 格 = scratchWords 下标 158：编译器把 __dtor_sweep 的标号写在这里，
       * reap 变体的放回从槽里私有字节的 scratch 字组按这个下标取清扫入口（M2-(d)）。
       * 这块 kUi 格被引擎就地收进 scratch 字组，从不进私有八位组表、也从不上主板。
       */
      const DtorSweepCellIndex = 158;
      const MapEndBits = ConfigRoot.Hardware.Cpu.Config.MapEndBits;
      const CompatSpaceBytes = ConfigRoot.Hardware.Cpu.Config.CompatSpaceBytes;
      const SmpLockBaseBitBig = BigInt(SmpLockRoot.Hardware.Cpu.SmpLockBaseBit);
      const SmpLockLimitBitBig = SmpLockBaseBitBig + BigInt(SmpLockRoot.Hardware.Cpu.SmpLockBitLength);
      const smpLockReadSpan = SmpLockRoot.Hardware.Cpu.smpLockReadSpan;
      const smpLockWriteSpan = SmpLockRoot.Hardware.Cpu.smpLockWriteSpan;
      const smpLockReadByte = SmpLockRoot.Hardware.Cpu.smpLockReadByte;
      const smpLockWriteByte = SmpLockRoot.Hardware.Cpu.smpLockWriteByte;
      const smpLockView = SmpLockRoot.Hardware.Cpu.smpLockView;
      const smpLockIndex = SmpLockRoot.Hardware.Cpu.smpLockIndex;
      const InputRingBaseBitBig = BigInt(InputLayoutRoot.Hardware.Input.SharedPageBaseBit);
      const InputRingEndBitBig = BigInt(InputLayoutRoot.Hardware.Input.SharedPageEndBit);
      const inputRingReadWide = InputRingRoot.Hardware.Input.inputRingReadWide;
      const inputRingWriteWide = InputRingRoot.Hardware.Input.inputRingWriteWide;
      const inputRingReadSpan = InputRingRoot.Hardware.Input.inputRingReadSpan;
      const inputRingWriteSpan = InputRingRoot.Hardware.Input.inputRingWriteSpan;
      const SyncMemoryKind = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryKind;
      const SyncMemoryStatus = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryStatus;
      const SyncMemorySlot = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemorySlot;
      const SyncMemoryWord = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryWord;
      const SyncMemoryLaneBytes = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryLaneBytes;
      const SyncMemoryControlBytes = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryControlBytes;
      const syncMemoryControlView = SyncMemoryMailboxRoot.Hardware.Motherboard.syncMemoryControl;
      const syncMemoryWordView = SyncMemoryMailboxRoot.Hardware.Motherboard.syncMemoryWords;
      const MemoryOpcodeLoadOctet = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeLoadOctet;
      const MemoryOpcodeStoreOctet = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeStoreOctet;
      const MemoryOpcodeLoad16 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeLoad16;
      const MemoryOpcodeStore16 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeStore16;
      const MemoryOpcodeLoad32 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeLoad32;
      const MemoryOpcodeStore32 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeStore32;
      const MemoryOpcodeLoad64 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeLoad64;
      const MemoryOpcodeStore64 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeStore64;
      const KernelZbinAddressBase = 1n << 40n;
      const KernelZbinAddressLimit = KernelZbinAddressBase + (256n * 1024n * 1024n);
      const KernelZbinTrapStackBase = KernelZbinAddressBase + (240n * 1024n * 1024n);
      const KernelZbinTrapStackBytes = 65536;
      const KernelZbinTrapStackTop = KernelZbinTrapStackBase + BigInt(KernelZbinTrapStackBytes);
      const compatDescriptor = CompatRoot.Hardware.Cpu.compatDescriptor;
      const runtimePrefix = "[ZerOS.Hardware.Cpu.CpuRuntime]";
      /** 一次装入/附件与批量扫描最多处理这么多八位组；来自 MachineSpec 生成的有效映像预算。 */
      const InstallOctetLimit = Machine.ImageBudgetOctets;
      /** 供宿主 CPU 控制面与安装路径共用的有效 imageBytes 上限。 */
      export const ImageOctetLimit = InstallOctetLimit;
      /** 解释器 move 的 span 续体块上限：>1 MiB 不分配全长临时缓冲。 */
      const MoveChunkOctets = 1048576;
      /** 跨核心读取每次搬运的分块大小；不是资源长度上限，总长按实际读出动态拼接。 */
      const ReadChunkOctets = 4194304;
      const scanvBytes = ScanvRoot.Hardware.Cpu.scanvBytes;
      const scanCountLines = ScanvRoot.Hardware.Cpu.scanCountLines;
      const scanCountOther = ScanvRoot.Hardware.Cpu.scanCountOther;
      const scanCountByte = ScanvRoot.Hardware.Cpu.scanCountByte;
      const scanDelimiter = ScanvRoot.Hardware.Cpu.scanDelimiter;
      const ScanvWords = ScanvRoot.Hardware.Cpu.ScanvWords;
      const compareOctets = CompareRoot.Hardware.Memory.compareOctets;
      const sum16Octets = ChecksumRoot.Hardware.Memory.sum16Octets;
      const fold16 = ChecksumRoot.Hardware.Memory.fold16;

      /** 一批出核心访问的结果。hostFault 非空时由 CPU 线程换成原来的失败语句。 */
      interface AccessOutcome {
        readonly ok: boolean;
        readonly cursor: number;
        readonly executed: number;
        readonly message: string;
        readonly hostFault: string;
        /** 这一批里方向 2 带回了一次事件。下一拍突发写完环之后再清入站标记。 */
        readonly key: boolean;
      }

      interface Zcp3SvcVector {
        readonly address: bigint;
        readonly length: bigint;
      }

      interface Zcp3IntrinsicPending {
        readonly group: bigint;
        readonly operation: bigint;
        readonly args: readonly bigint[];
      }

      interface Zcp3SvcPending {
        readonly envelopeAddress: bigint;
        readonly header: readonly bigint[];
        readonly op: number;
        readonly objectValue: bigint;
        readonly inputs: readonly Zcp3SvcVector[];
        readonly outputs: readonly Zcp3SvcVector[];
        readonly replyAddress: bigint;
        readonly kind: "legacy" | "intrinsic";
        readonly intrinsic: Zcp3IntrinsicPending | null;
        phase: "new" | "waiting" | "ready";
        subStep: number;
        readonly partial: bigint[];
        legacyService: number;
        readyStatus: number;
        readyValue: bigint;
      }

      interface MountedCore {
        readonly port: MessagePort;
        state: CoreRunState;
        latch: bigint | null;
        /** 核心还没回答时，完成函数挂在这里。 */
        pending: ((result: CpuCommandResult) => void) | null;
        pendingReject: ((error: Error) => void) | null;
        peek: ((value: bigint) => void) | null;
        /** 把一段查询结果交给核心记住。不计入已完成命令。 */
        fill: (() => void) | null;
        fillReject: ((error: Error) => void) | null;
        /** 宿主读取寄存器映像。与命令完成分开，停止后也能读。 */
        image: ((values: readonly bigint[]) => void) | null;
        /** 一段只碰寄存器的指令在核心里跑完后的回答。 */
        burst: ((cursor: number, executed: number) => void) | null;
        burstReject: ((error: Error) => void) | null;
        /** 一批出核心的访存、查询或端口做完。失败也从这里回来，已完成条数在结果里。 */
        access: ((outcome: AccessOutcome) => void) | null;
        accessReject: ((error: Error) => void) | null;
        /** 当前频率。挂上时是官方标定，之后可以改，但不能超出协议范围。 */
        Hertz: number;
        /** 这个核心已经完成的命令条数。失败的命令不计入。 */
        Executed: number;
        /** 节拍起点。改频率时重新记下，避免沿用旧间隔。 */
        paceOrigin: number;
        /** 从起点起已经排过的拍数。只记账，不再拿它换 setTimeout。 */
        paceIndex: number;
        /** 装入后等着执行的指令序列。没有装入时是空。 */
        installed: CpuInstruction[] | null;
        /** 已经接到这颗核心上的导出。编号是当前序列里的指令下标。 */
        exports: ProgramSymbol[];
        /** 还没对上名字的调用。编号是要改的那条指令。 */
        imports: ProgramSymbol[];
        /** 正在把映像八位组从这颗核心读回来。 */
        span: ((bytes: Uint8Array) => void) | null;
        spanReject: ((error: Error) => void) | null;
        /** 正在把一段原生写入交给这颗核心，再由它一次送上主板。 */
        deposited: (() => void) | null;
        depositReject: ((error: Error) => void) | null;
        /** 客程序窗口外的写入正在一次交给主板。完成或失败都继续系统调用。 */
        dirtyDone: ((ok: boolean) => void) | null;
        /** 目标核心已经把 8 个寄存器写成 0。 */
        wiped: (() => void) | null;
        /** 目标核心已经按给出的 8 个整数写好寄存器。参数是这次是否写上。 */
        planted: ((ok: boolean) => void) | null;
        /** 读回这颗核心上别人看不见的已写入八位组、临时字和帧字。 */
        cached: ((snap: PrivateOctets) => void) | null;
        cacheReject: ((error: Error) => void) | null;
        /** 私有写入已经按槽换上，或已经清掉。参数是这次是否写上。 */
        cachePlanted: ((ok: boolean) => void) | null;
        cacheSeeded: ((ok: boolean) => void) | null;
        /** Schedule 拉起装入序列后的那一次执行。宿主用它等程序停下来。 */
        started: Promise<void> | null;
        /** 下次从这里继续。空表示从第一条重新开始。 */
        resumeCursor: number | null;
        /** 0 已经结束，1 时间片或 yield 停住，2 在等系统调用回复。 */
        stopKind: number;
        /**
         * 核心线程在这次突发里报出的失败指令编号。
         * 没有失败时是空。宿主记录读完就清掉。不是查询字段。
         */
        faultIndex: number | null;
        /** 最近一次局部执行结束时核心线程交回的 8 个寄存器。 */
        lastRegisters: readonly bigint[] | null;
        /** 交回这些寄存器的停点；未带寄存器时是空。 */
        lastBurstStop: number | null;
        /** 最近一拍的停点是 svc，且窗口外写入已由工作者交上主板。 */
        lastBurstPrepped: boolean;
        /** 最近一次 svc 前交回的编译器栈指针；没有交回时是空。 */
        lastSp: bigint | null;
        /** 0 表示一直跑到 halt。其它正数是每轮最多执行的指令数。 */
        sliceQuota: number;
        sliceLeft: number;
        /** 负长度表示还不限制访存。 */
        boundOrigin: bigint;
        boundLength: bigint;
        /** 这颗核最近一次 pass() 时的窗口起点。服务 28 用它读退出码，不读后来被换掉的 bound。 */
        passOrigin: bigint;
        /** 系统调用的回复要写进这个寄存器。空表示没在等。 */
        svcDest: number | null;
        /**
         * 监督核已经用 install 或 bound 划定过的其它核心。
         * 这种核心只能做运算、窗口内访存、停机、让出、时间片、查自己的编号和系统调用。
         * 固件所在的核心、监督核自己，以及监督核出现之前装上的核心，都不是客核心。
         */
        guest: boolean;
        /** 这颗核心的工作者里已经装上的指令序列。同一份不再重复送。 */
        heldProgram: readonly CpuInstruction[] | null;
        heldProgramKey: string | null;
        installedKey: string | null;
        workerProgramKeys: string[];
        /** 原生帧。空表示这颗核心没有正在执行的原生指令。 */
        native: NativeState | null;
        /**
         * 原生系统调用的回复要写进这个寄存器。
         * 编号是 0 至 15。空表示没在等。这不是 ZAP 的 svcDest。
         */
        nativeReply: number | null;
        /** 这段原生指令窗口的起始位地址。调度续跑时按它读回字节。空表示没有。 */
        nativeWindow: bigint | null;
        /** 装入时抄下的原生代码。取指读这里，不随后来的 bound 把入口挡在外面。 */
        nativeCode: Uint8Array | null;
        /** nativeCode[0] 对应的线性位地址。 */
        nativeBase: bigint | null;
        /** 代码代：每次装入/切上下文换序号，预解码缓存不得跨代复用。 */
        nativeGeneration: number;
        /** 刚装入、还没开始跑。停机之后不再置上，避免从第一条重跑。 */
        nativeArmed: boolean;
        /** ZBIN/ZCP3 安装；空表示这颗核心没有 ZCP3 程序。 */
        zcp3: ZbinRuntimeInstallation | null;
        /** True when the installed ZBIN is a system image with the physical bridge. */
        zcp3System: boolean;
        /** Exported ZIRQ2 external interrupt entry for a system ZBIN image. */
        zcp3IrqEntry: bigint | null;
        /** Dedicated ZCP3 trap/IRQ stack top for a system ZBIN image. */
        zcp3TrapStackTop: bigint;
        /** 该核心的 ZBIN 事务运行时（按内容解析缓存、库替换原子切换）。 */
        zcp3Runtime: ZbinRuntime | null;
        /** 刚装入、还没开始跑。停机之后不再置上，避免从第一条重跑。 */
        zcp3Armed: boolean;
        /** 最近一次 ZCP3 故障定位，供查询/错误帧读取。 */
        zcp3Fault: string | null;
        /** Guest ZBIN libraries staged before the next install/launch. */
        zcp3StagedLibraries: Uint8Array[];
        /** Pending ZCP3 svc envelope waiting for the guest supervisor reply. */
        zcp3Svc: Zcp3SvcPending | null;
        /** 监督核要求这颗核心在下一条指令边界停下。 */
        preemptRequested: boolean;
        /**
         * 系统调用还没回复时的固件空转记号。
         * 空表示没有这趟空转。调度或抢占清掉它，等待中的循环就退出。
         */
        blockToken: object | null;
        /** 已经停在边界后叫醒正在等的监督核。空表示没人在等。 */
        preemptResolve: (() => void) | null;
        /**
         * 装入正在换掉这颗核心上还在跑的映像。
         * 为真时，正在飞的宿主命令以 InstallCut 失败，取指循环退出且不再画。
         * 只在换映像的这一拍为真。退出后清掉，随后的清寄存器才能做完。
         */
        installCut: boolean;
        /** 旧取指已经退出。空表示这次装入没有在等。 */
        cutResolve: (() => void) | null;
      }

      /** 代码代序号：装入、兼容帧和上下文恢复都换一代，预解码缓存按此失效。 */
      let nativeGenerationSeq = 0;
      function nextNativeGeneration(): number {
        nativeGenerationSeq = (nativeGenerationSeq + 1) >>> 0;
        if (nativeGenerationSeq === 0) {
          nativeGenerationSeq = 1;
        }
        return nativeGenerationSeq;
      }

      /** 与公共时钟的宿主节拍相同。短于它的等待不挂起。 */
      const HostTickMs = 1;

      /** 一次突发的条数上限。再长会把抢占拖过这一宿主节拍。频率仍按实际条数记账。 */
      const BurstCap = 100000;

      /** 监督核。空表示还没有人调用 gate，这时装入和调度不设限。 */
      let gateOrdinal: number | null = null;
      /** 上次向监督核注入 timer 向量的宿主墙钟。过渡运输，换成真实 IRQ。 */
      let lastTimerInject = performance.now();
      /** 驻留监督核的宿主 timer 周期。纯计算进程靠它从闩上醒来并做时间片抢占。 */
      const HostTimerIntervalMs = 10;
      /** 监督核 timer 周期注入。只投给驻留监督核；测试或沙盒自建的 gate 仍按显式调用走。 */
      const hostTimer = { enabled: true, fire: 0, lost: 0, lateMax: 0 };
      /* Host/device activity sequence. Incremented when the board reports a
         host input or DeviceBus event; the kernel uses it to wake parked
         driver cores once per event without busy-polling. */
      let hostAttentionEpoch = 0n;
      export function noteHostAttention(): void {
        hostAttentionEpoch += 1n;
      }
      function hostTimerGate(ordinal: number): boolean {
        return hostTimer.enabled
          && gateOrdinal !== null
          && ordinal === gateOrdinal
          && ordinal === Machine.ResidentCore;
      }
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const perfMark = PerfProbeRoot.Hardware.Diagnostics.perfMark;
      const perfProbeNotePrompt = PerfProbeRoot.Hardware.Diagnostics.perfProbeNotePrompt;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;
      /** 探针页未挂上时新加的计时/计数路径只走一个布尔分支，不进入模块调用。 */
      let perfProbeActive = false;
      export function notePerfProbeActive(active: boolean): void {
        perfProbeActive = active;
      }

      /** 到点才投递 0x11；只在驻留监督核、latch 空时调用。 */
      function timerVectorDue(ordinal: number): bigint {
        if (!hostTimerGate(ordinal)) {
          return 0n;
        }
        const now = performance.now();
        const elapsed = now - lastTimerInject;
        if (elapsed < HostTimerIntervalMs) {
          return 0n;
        }
        const late = elapsed - HostTimerIntervalMs;
        if (late > hostTimer.lateMax) {
          hostTimer.lateMax = late;
        }
        lastTimerInject = now;
        hostTimer.fire += 1;
        perfCounter(24, 1);
        perfMark(26, 0, Math.round(late));
        return 0x11n;
      }
      /** latch 忙时记一次错过的 timer 周期，避免把 0x11 覆盖到真实 svc 上。 */
      function timerNoteBusy(ordinal: number): void {
        if (!hostTimerGate(ordinal)) {
          return;
        }
        const now = performance.now();
        if (now - lastTimerInject >= HostTimerIntervalMs * 2) {
          hostTimer.lost += 1;
          perfCounter(25, 1);
          lastTimerInject = now;
        }
      }
      /** 共享兼容尾区的多个任务所有者；不再限制为全机单份。 */
      const compatOwners = new CompatOwnersRoot.Hardware.Cpu.CompatOwners();
      /** 从 ZNB1 导出表解析出的固定 timer 入口（native 位地址）。 */
      const timerEntryPc = new Map<number, bigint>();
      /** 每核 TVBR sysreg #0（4 KiB 对齐的 35-bit 位地址）。 */
      const tvbrBases = new Map<number, bigint>();
      /** 从 ZNB1 导出表解析出的 IPI 入口。 */
      const ipiEntryPc = new Map<number, bigint>();
      /** M2a：从 ZNB1 导出表解析出的 ZIRQ2 外部向量入口（0x20..0x3F 共用）。 */
      const zirqEntryPc = new Map<number, bigint>();
      /** 已投递但 native 核尚未在指令边界接收的 IPI。 */
      interface NativeIpiPending {
        readonly vector: number;
        readonly payload: bigint;
      }
      const nativeIpiPending = new Map<number, NativeIpiPending>();

      /**
       * 每核一个 32 位字，挂载时交给核心线程。
       * 0 没有抢占。1 表示能吸收的突发已经在核心线程里，要在下一个 128 条边界停下。
       * 核心线程用 Atomics 读它，看见 1 就清回 0。宿主上的 preemptRequested 它看不见。
       */
      const absorbPreemptShared = new SharedArrayBuffer(CoreCountMax * 4);
      const absorbPreemptView = new Int32Array(absorbPreemptShared);

      function absorbPreemptIndex(ordinal: number): boolean {
        return Number.isInteger(ordinal) && ordinal >= 0 && ordinal < absorbPreemptView.length;
      }

      /** 突发已经交给核心线程之后，把这颗核的共享字置成 1。 */
      function publishAbsorbPreempt(ordinal: number): void {
        if (!absorbPreemptIndex(ordinal)) {
          return;
        }
        Atomics.store(absorbPreemptView, ordinal, 1);
      }

      /**
       * 新的一拍开始时，字和宿主标志一致。
       * 没有抢占就写 0，避免上一拍留下的 1 把这一拍在 128 条处截断。
       */
      function syncAbsorbPreempt(ordinal: number, requested: boolean): void {
        if (!absorbPreemptIndex(ordinal)) {
          return;
        }
        Atomics.store(absorbPreemptView, ordinal, requested ? 1 : 0);
      }
      function bytesLe64(bytes: Uint8Array, offset: number): bigint {
        let value = 0n;
        for (let index = 7; index >= 0; index -= 1) {
          value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
        }
        return value;
      }

      /**
       * 原生系统调用的续跑。
       * 由取指模块在加载时接上。这里不直接引用那个模块，避免和运行时互相导入。
       */
      let nativeResume: ((ordinal: number) => Promise<void>) | null = null;

      const LineBits = BigInt(ConfigRoot.Hardware.Cpu.Config.LineBits);

      /** 这一份实现声明的核心数。挂载不得超过它。 */
      let declaredCoreCount = 0;

      /** 正在跑一段指令的核心。固件和客程序共用，避免两段同时写同一组寄存器。 */
      const sequenceBusy = new Set<number>();
      /**
       * 这一轮测量正在等哪颗核停在指令边界。
       * 装入、换人和自然退出也走抢占等待，那些不在集合里，就不记进耗时。
       */
      const preemptMeasuring = new Set<number>();
      /** 测量中的核心已经停在取指边界。自然走完或被卸下不会写进来。 */
      const preemptBoundary = new Set<number>();
      /**
       * 吸收突发的测量探针。只在 collectAbsorbPreempt 把开关打开时写入。
       * 不参与要不要停。时间从把突发交给核心线程算起，条数在这一拍回来时记下。
       */
      let absorbProbeArmed = false;
      const absorbBurstAt = new Map<number, number>();
      const absorbBurstLimit = new Map<number, number>();
      const absorbBurstExecuted = new Map<number, number>();
      const absorbBurstGuest = new Map<number, boolean>();
      /**
       * 唤醒延迟探针。只在 collectWakeLatency 确认核心停在让出上、
       * 并且刚刚调用 schedule 之后才放上来。
       * 第一拍突发回报「正在跑且至少执行了一条」时写下墙钟。没放上来就不写。
       */
      let wakeProbeWatch: {
        ordinal: number;
        requestedAt: number;
        enteredAt: number | null;
        executed: number;
      } | null = null;
      /**
       * 监督核写在核心 2 窗口偏移 49152 的八个八位组。
       * 0 还没发布，1 是后台，2 是前台。卸下核心时清回 0。
       */
      const coreRank = [0, 0, 0, 0, 0, 0, 0, 0];
      /** 连续执行 core 的次数。空转循环会一直涨，普通程序问一次编号就清零。 */
      const idleSpins = new Map<number, number>();
      /** 空转核上一次放行一条的墙钟。放行按 30 Hz 预算限速（M2-(d)）。 */
      const idleReleaseAt = new Map<number, number>();
      /**
       * 这颗核心正停在 dwell 的墙钟上。
       * sequenceBusy 还在，但没有指令在跑。监督核不能把它当成客程序正在执行。
       */
      const dwelling = new Set<number>();
      /* 回复到达时目标序列还没退出：记下来，序列收尾时补一次调度，不能把唤醒丢掉。 */
      const pendingStart = new Set<number>();
      /* 原生系统调用的回复已经进了保持位，但这颗核还停在取指里。序列退出后再补一次调度。 */
      const pendingNativeResume = new Set<number>();
      /**
       * 30 Hz 的 core() 空转已经让出这一拍。
       * 程序还装着，核心也不拆。只是不再跟真正的指令抢这一条宿主线程。
       */
      const idleParked = new Set<number>();
      /** 空转或 dwell 在等「有真实工作了」。用微任务叫醒，避免在调用方栈上重入。 */
      const schedWaiters: (() => void)[] = [];
      /* A core owns a single fetch loop. Preemption must be able to wake that
         loop even when a different caller still occupies the supervisor latch. */
      const gateLatchWaiters = new Map<number, () => void>();
      function wakeGateSenders(): void {
        for (const wake of gateLatchWaiters.values()) wake();
        gateLatchWaiters.clear();
      }

      function interruptGateSender(ordinal: number): void {
        const wake = gateLatchWaiters.get(ordinal);
        if (wake === undefined) return;
        gateLatchWaiters.delete(ordinal);
        wake();
      }

      /**
       * 这颗核心正在执行的指令序列。
       * 只用来在停机时查出操作名。客程序读不到这张表。
       */
      const activeProgram = new Map<number, readonly CpuInstruction[]>();
      /** 最近一次失败的指令编号和操作名。停机记录发出之后，上报还要再用一次。 */
      const notedFault = new Map<number, { readonly index: number; readonly op: string }>();
      /**
       * 自检结束前只有监督核的失败送出整机。
       * 打开之后，固件、沙盒和还没成为客核心的装入程序也送。客核心任务仍然只记日志。
       */
      let faultDelivery = false;
      /**
       * 自检要把故意的除零留在本线程，不能送给主板。
       * 探针还在等 ok 时送出去，主板会把它画成整机失败，固件就起不来。
       * 探针成功的那一刻才关掉。关掉之前积下的记录不补发。
       */
      let parkFaultPosts = false;
      const parkedFaults: {
        readonly kind: string;
        readonly message: string;
        readonly core: number;
        readonly index: number;
        readonly op: string;
        readonly code: number;
        readonly at: number;
      }[] = [];
      /**
       * 等 0 号核心走到下一条指令边界后要跑的失败帧。
       * 只在 CPU 线程里读写。客程序碰不到，查询字段里也没有。
       */
      let faultFrame: readonly CpuInstruction[] | null = null;
      /** 失败帧跑完时叫醒等待的一方。空着表示当前没有人在等。 */
      let faultFrameSettle: ((outcome: { readonly Ok: boolean; readonly Message: string }) => void) | null = null;
      /** 失败帧自己正在执行。这段期间不再被后一次失败帧打断。 */
      let showingFaultFrame = false;

      const cores = new Map<number, MountedCore>();

      function fail(message: string): never {
        throw new Error(`${runtimePrefix} ${message}`);
      }

      function requireOrdinal(ordinal: number): MountedCore {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declaredCoreCount) {
          fail("core ordinal is outside the declared range");
        }
        const core = cores.get(ordinal);
        if (core === undefined) {
          fail("core is not mounted");
        }
        return core;
      }

      /** 记录实现声明的核心数。只能在坐座时写一次。 */
      export function declareCoreCount(coreCount: number): void {
        if (!Number.isInteger(coreCount) || coreCount < CoreCountMin || coreCount > CoreCountMax) {
          fail("declared core count is outside 1 to 256");
        }
        declaredCoreCount = coreCount;
      }

      export function declaredCount(): number {
        return declaredCoreCount;
      }

      let cpuId = "";
      let cpuVendor = "";
      let cpuProtocol = "";

      /** 坐座时记下插头标识。查询指令按字符读出，不在这里解释用途。 */
      export function noteCpuIdentity(id: string, vendor: string, protocol: string): void {
        cpuId = id;
        cpuVendor = vendor;
        cpuProtocol = protocol;
      }

      function identityChar(text: string, index: number): bigint {
        if (!Number.isInteger(index) || index < 0 || index >= text.length) {
          return 0n;
        }
        return BigInt(text.charCodeAt(index));
      }

      /** 座位 1 的字段。0 核心数，1 寄存器个数，2 至 4 是标识字符，5 至 7 是某个核心的状态、Hz、条数。 */
      function queryCpu(field: number, index: number): bigint {
        // Supervisor diagnostics. Field 21:0 remains the unmodified attention
        // epoch. Older hosts return a nonnegative epoch for 21:1 as well.
        if (field === 21 && index === 1) return -1n;
        if (field === 23) {
          // 21-bit physical page index and 11-bit run length minus one.
          return BigInt(RamPagePoolRoot.Hardware.Memory.residentRamPages(Math.floor(index / 2048), (index % 2048) + 1));
        }
        if (field === 0) {
          return BigInt(declaredCoreCount);
        }
        if (field === 1) {
          return BigInt(RegisterCount);
        }
        if (field === 2) {
          return identityChar(cpuId, index);
        }
        if (field === 3) {
          return identityChar(cpuVendor, index);
        }
        if (field === 4) {
          return identityChar(cpuProtocol, index);
        }
        const core = requireOrdinal(index);
        if (field === 5) {
          return BigInt(core.state);
        }
        if (field === 6) {
          return BigInt(core.Hertz);
        }
        if (field === 7) {
          return BigInt(core.Executed);
        }
        if (field === 8) {
          return core.boundOrigin;
        }
        if (field === 9) {
          return core.boundLength < 0n ? LineBits : core.boundLength;
        }
        if (field === 10) {
          return core.resumeCursor === null ? -1n : BigInt(core.resumeCursor);
        }
        if (field === 11) {
          return BigInt(core.stopKind);
        }
        if (field === 12) {
          return BigInt(core.sliceQuota);
        }
        /* 诊断字段：13 = sequenceBusy，14 = native RIP。不参与指标页发布。 */
        if (field === 13) {
          return sequenceBusy.has(index) ? 1n : 0n;
        }
        if (field === 14) {
          return core.native?.rip ?? 0n;
        }
        if (field === 15) {
          return core.native !== null ? 1n : 0n;
        }
        if (field === 16) {
          return core.nativeCode !== null ? 1n : 0n;
        }
        if (field === 17) {
          return core.nativeReply !== null ? 1n : 0n;
        }
        if (field === 18) {
          return core.svcDest !== null ? 1n : 0n;
        }
        if (field === 19) {
          return core.latch !== null ? 1n : 0n;
        }
        /* P4/ZRNG2 宿主熵源：每次查询取 64 位。 */
        if (field === 20) {
          const words = new Uint32Array(2);
          const cryptoApi = globalThis.crypto;
          if (typeof cryptoApi === "object" && typeof cryptoApi.getRandomValues === "function") {
            cryptoApi.getRandomValues(words);
          } else {
            words[0] = (Date.now() ^ Math.floor(Math.random() * 4294967296)) >>> 0;
            words[1] = Math.floor(Math.random() * 4294967296) >>> 0;
          }
          return (BigInt(words[1] ?? 0) << 32n) | BigInt(words[0] ?? 0);
        }
        if (field === 21) {
          return hostAttentionEpoch;
        }
        if (field === 22) {
          if (dwelling.has(index) || idleParked.has(index) || idleSpinner(index)) return 0n;
          if (core.stopKind === StopReasonWaiting) return 2n;
          return core.state === CoreStateRunning ? 1n : 0n;
        }
        fail("unknown CPU field");
      }

      /**
       * 上一回写进指标页的数。
       * 加载圈每一拍都要发布。八个字段、八颗核心每次都新建整数的话，垃圾会越积越多，圆圈就跟着越转越顿。
       * 没变的字段留着上次那个整数，不再写。
       */
      interface MetricSnap {
        state: number;
        hertz: number;
        executed: number;
        origin: bigint;
        length: bigint;
        cursor: number;
        stop: number;
        slice: number;
        mounted: boolean;
      }

      const metricSnaps = new Map<number, MetricSnap>();
      let metricIdentitySent = false;

      /** 卸下之后清掉快照。同一编号再挂上时要重新写「已经挂上」。 */
      function forgetCoreMetric(ordinal: number): void {
        metricSnaps.delete(ordinal);
      }

      /**
       * 把已经记下的 CPU 数值写进指标页。
       * 核心即将执行之前写一次。查询在核心里读页，不再为了每个字段回到这条线程。
       * 只有和上次不同的字段才写。正在跑的那颗通常只多了完成条数，其余核心这一拍一个字都不用动。
       */
      function publishCpuQuery(): void {
        const writeMetric = MetricPageRoot.Hardware.Motherboard.writeMetric;
        const writeCoreMounted = MetricPageRoot.Hardware.Motherboard.writeCoreMounted;
        if (!metricIdentitySent) {
          writeMetric(1, 0, 0, BigInt(declaredCoreCount));
          writeMetric(1, 1, 0, BigInt(RegisterCount));
          metricIdentitySent = true;
        }
        for (const [ordinal, core] of cores) {
          const cursor = core.resumeCursor ?? -1;
          const length = core.boundLength < 0n ? LineBits : core.boundLength;
          let snap = metricSnaps.get(ordinal);
          if (snap === undefined) {
            snap = {
              state: -1,
              hertz: -1,
              executed: -1,
              origin: -1n,
              length: -2n,
              cursor: -2,
              stop: -1,
              slice: -1,
              mounted: false,
            };
            metricSnaps.set(ordinal, snap);
          }
          if (!snap.mounted) {
            writeCoreMounted(ordinal, true);
            snap.mounted = true;
          }
          if (snap.state !== core.state) {
            writeMetric(1, 5, ordinal, BigInt(core.state));
            snap.state = core.state;
          }
          if (snap.hertz !== core.Hertz) {
            writeMetric(1, 6, ordinal, BigInt(core.Hertz));
            snap.hertz = core.Hertz;
          }
          if (snap.executed !== core.Executed) {
            writeMetric(1, 7, ordinal, BigInt(core.Executed));
            snap.executed = core.Executed;
          }
          if (snap.origin !== core.boundOrigin) {
            writeMetric(1, 8, ordinal, core.boundOrigin);
            snap.origin = core.boundOrigin;
          }
          if (snap.length !== length) {
            writeMetric(1, 9, ordinal, length);
            snap.length = length;
          }
          if (snap.cursor !== cursor) {
            writeMetric(1, 10, ordinal, BigInt(cursor));
            snap.cursor = cursor;
          }
          if (snap.stop !== core.stopKind) {
            writeMetric(1, 11, ordinal, BigInt(core.stopKind));
            snap.stop = core.stopKind;
          }
          if (snap.slice !== core.sliceQuota) {
            writeMetric(1, 12, ordinal, BigInt(core.sliceQuota));
            snap.slice = core.sliceQuota;
          }
        }
      }

      /** 挂上主板交来的指标页。没交来时查询仍走原来的单条路径。 */
      export function adoptMetricPage(buffer: SharedArrayBuffer): void {
        MetricPageRoot.Hardware.Motherboard.attachMetricPage(buffer);
        publishCpuQuery();
      }

      /**
       * 换上主板交来的 LockSharedPage。
       * 交上来的 SharedArrayBuffer 与主板 kernelRead 是同一块，CPU 的原子读写和调试读落在这一页。
       * 长度不是 32 KiB 时不换，线程本地页保持原样。调用方没交上来时不会进到这里。
       */
      export function bindSharedLock(buffer: SharedArrayBuffer): void {
        /* 长度检查在锁页模块里。失败只表示继续用线程本地页，不把坐座打成整机失败。 */
        SmpLockRoot.Hardware.Cpu.bindSmpLockBuffer(buffer);
      }

      /** 面板已经走完的拍。0 表示面板还没发布。读的是共享指标页，不走宿主往返。 */
      export function displayBeatValue(): bigint {
        const beat = MetricPageRoot.Hardware.Motherboard.readMetric(4, 3, 0);
        return beat.kind === "value" ? beat.value : 0n;
      }

      /**
       * 主板挂上一个核心后，把 CPU 这一侧的端口交进来。
       * 新核心处于停止。主板不负责把它调成执行中。
       */
      export function acceptMountedCore(ordinal: number, port: MessagePort): void {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declaredCoreCount) {
          fail("refused to mount a core past the declaration");
        }
        if (cores.has(ordinal)) {
          fail("this core is already mounted");
        }
        const core: MountedCore = {
          port,
          state: CoreStateHalted,
          latch: null,
          pending: null,
          pendingReject: null,
          peek: null,
          fill: null,
          fillReject: null,
          image: null,
          burst: null,
          burstReject: null,
          access: null,
          accessReject: null,
          Hertz: OfficialHertz,
          Executed: 0,
          paceOrigin: clockOrigin(),
          paceIndex: 0,
          installed: null,
          exports: [],
          imports: [],
          span: null,
          spanReject: null,
          deposited: null,
          depositReject: null,
          dirtyDone: null,
          wiped: null,
          planted: null,
          cached: null,
          cacheReject: null,
          cachePlanted: null,
        cacheSeeded: null,
          started: null,
          resumeCursor: null,
          stopKind: 0,
          faultIndex: null,
          lastRegisters: null,
          lastBurstStop: null,
          lastBurstPrepped: false,
          lastSp: null,
          sliceQuota: 0,
          sliceLeft: 0,
          boundOrigin: 0n,
        passOrigin: 0n,
          boundLength: -1n,
          svcDest: null,
          guest: false,
          heldProgram: null,
          heldProgramKey: null,
          installedKey: null,
          workerProgramKeys: [],
          native: null,
          nativeReply: null,
          nativeWindow: null,
          nativeCode: null,
          nativeBase: null,
          nativeGeneration: 0,
          nativeArmed: false,
          zcp3: null,
          zcp3System: false,
          zcp3IrqEntry: null,
          zcp3TrapStackTop: 0n,
          zcp3Runtime: null,
          zcp3Armed: false,
          zcp3Fault: null,
          zcp3StagedLibraries: [],
          zcp3Svc: null,
          preemptRequested: false,
          preemptResolve: null,
          installCut: false,
          cutResolve: null,
          blockToken: null,
        };
        port.onmessage = (event: MessageEvent): void => {
          onCoreMessage(core, event.data as unknown, ordinal);
        };
        cores.set(ordinal, core);
        /* 每核抢占共享字只交一次；worker 没有它时仍然走原 gate。 */
        port.postMessage({
          kind: "worker-init",
          preempt: absorbPreemptShared,
        });
        /* 卸下时标记已写成 0。不立刻写回的话，别的核心会把这颗新挂上的核心读成没有挂载。 */
        publishCpuQuery();
      }

      /** 主板强制卸载之后，这个编号立刻不可调度。 */
      export function dropCore(ordinal: number): void {
        const core = cores.get(ordinal);
        if (core === undefined) {
          return;
        }
        const reject = core.pendingReject ?? core.accessReject ?? core.fillReject ?? core.spanReject ?? core.depositReject;
        core.access = null;
        core.accessReject = null;
        const wake = core.preemptResolve;
        const cutWake = core.cutResolve;
        core.preemptResolve = null;
        core.preemptRequested = false;
        core.cutResolve = null;
        core.installCut = false;
        core.blockToken = null;
        cores.delete(ordinal);
        sequenceBusy.delete(ordinal);
        preemptMeasuring.delete(ordinal);
        preemptBoundary.delete(ordinal);
        activeProgram.delete(ordinal);
        timerEntryPc.delete(ordinal);
        ipiEntryPc.delete(ordinal);
        zirqEntryPc.delete(ordinal);
        tvbrBases.delete(ordinal);
        apRuntimeRecords.delete(ordinal);
        forgetCoreMetric(ordinal);
        MetricPageRoot.Hardware.Motherboard.writeCoreMounted(ordinal, false);
        if (wake !== null) {
          wake();
        }
        if (cutWake !== null) {
          cutWake();
        }
        if (reject !== null) {
          reject(new Error(`${runtimePrefix} core was forcibly unmounted`));
        }
      }

      function onCoreMessage(core: MountedCore, data: unknown, ordinal = -1): void {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return;
        }
        const record = data as Record<string, unknown>;
        if (record["kind"] === "boot-mark") {
          const name = record["name"];
          if (typeof name === "string") {
            globalThis.postMessage({ kind: "boot-mark", name });
          }
          return;
        }
        if (record["kind"] === "image") {
          const resolve = core.image;
          core.image = null;
          if (resolve === null) {
            return;
          }
          const values = record["registers"];
          if (!Array.isArray(values) || values.length !== RegisterCount) {
            return;
          }
          const registers: bigint[] = [];
          for (const item of values) {
            if (typeof item !== "bigint") {
              return;
            }
            registers.push(item);
          }
          resolve(registers);
          return;
        }
        if (record["kind"] === "burst") {
          const resolve = core.burst;
          const reject = core.burstReject;
          core.burst = null;
          core.burstReject = null;
          if (resolve === null || reject === null) {
            return;
          }
          core.lastBurstStop = null;
          core.lastBurstPrepped = false;
          const reportedRegisters = record["registers"];
          if (Array.isArray(reportedRegisters) && reportedRegisters.length === RegisterCount) {
            const next: bigint[] = [];
            let valid = true;
            for (const item of reportedRegisters) {
              if (typeof item !== "bigint") {
                valid = false;
                break;
              }
              next.push(item);
            }
            if (valid) {
              core.lastRegisters = next;
              const stopCursor = record["cursor"];
              if (typeof stopCursor === "number" && Number.isInteger(stopCursor)) {
                core.lastBurstStop = stopCursor;
                core.lastBurstPrepped = record["prepped"] === true;
              }
            }
          }
          if (record["ok"] !== true) {
            const message = record["message"];
            const reported = record["cursor"];
            /* 核心报出的编号用来给失败记录定位。0 可能是还没跑起来就拒绝，留给循环里的光标判断。 */
            core.faultIndex = typeof reported === "number" && Number.isInteger(reported) && reported >= 0 ? reported : null;
            reject(new Error(typeof message === "string" ? message : `${runtimePrefix} core execution failed`));
            return;
          }
          core.faultIndex = null;
          const cursor = record["cursor"];
          const executed = record["executed"];
          if (typeof cursor !== "number" || typeof executed !== "number") {
            reject(new Error(`${runtimePrefix} local execution reply is incomplete`));
            return;
          }
          resolve(cursor, executed);
          return;
        }
        if (record["kind"] === "access") {
          if (ordinal !== 0) traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 66, 0);
          const resolve = core.access;
          const reject = core.accessReject;
          core.access = null;
          core.accessReject = null;
          if (resolve === null || reject === null) {
            return;
          }
          const cursor = record["cursor"];
          const executed = record["executed"];
          const hostFault = record["hostFault"];
          const message = record["message"];
          const ok = record["ok"];
          if (typeof cursor !== "number" || typeof executed !== "number" || typeof ok !== "boolean") {
            reject(new Error(`${runtimePrefix} local execution reply is incomplete`));
            return;
          }
          resolve({
            ok,
            cursor,
            executed,
            message: typeof message === "string" ? message : "",
            hostFault: typeof hostFault === "string" ? hostFault : "",
            key: record["key"] === true,
          });
          return;
        }
        if (record["kind"] === "wiped") {
          const resolve = core.wiped;
          core.wiped = null;
          if (resolve !== null) {
            resolve();
          }
          return;
        }
        if (record["kind"] === "planted") {
          const resolve = core.planted;
          core.planted = null;
          if (resolve !== null) {
            resolve(record["ok"] === true);
          }
          return;
        }
        if (record["kind"] === "cached") {
          const resolve = core.cached;
          const reject = core.cacheReject;
          core.cached = null;
          core.cacheReject = null;
          if (resolve === null || reject === null) {
            return;
          }
          const snap = privateOctets(record);
          if (snap === null) {
            reject(new Error("capture private bytes failed"));
            return;
          }
          resolve(snap);
          return;
        }
        if (record["kind"] === "cache-planted") {
          const resolve = core.cachePlanted;
          core.cachePlanted = null;
          if (resolve !== null) {
            resolve(record["ok"] === true);
          }
          return;
        }
        if (record["kind"] === "cache-seeded") {
          const resolve = core.cacheSeeded;
          core.cacheSeeded = null;
          if (resolve !== null) {
            resolve(record["ok"] === true);
          }
          return;
        }
        if (record["kind"] === "stored") {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 91, 0);
          const resolve = core.deposited;
          const reject = core.depositReject;
          core.deposited = null;
          core.depositReject = null;
          if (resolve === null || reject === null) {
            return;
          }
          if (record["ok"] !== true) {
            const message = record["message"];
            reject(new Error(typeof message === "string" ? message : `${runtimePrefix} native store failed`));
            return;
          }
          resolve();
          return;
        }
        if (record["kind"] === "dirty-published") {
          const resolve = core.dirtyDone;
          core.dirtyDone = null;
          if (resolve !== null) {
            resolve(record["ok"] !== false);
          }
          return;
        }
        if (record["kind"] === "svc-prepped") {
          const resolve = svcPrepWait.get(core);
          svcPrepWait.delete(core);
          if (resolve !== undefined) {
            resolve(record["ok"] !== false);
          }
          return;
        }
        if (record["kind"] === "span") {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 93, 0);
          const resolve = core.span;
          const reject = core.spanReject;
          core.span = null;
          core.spanReject = null;
          if (resolve === null || reject === null) {
            return;
          }
          const bytes = record["bytes"];
          if (record["ok"] !== true || !(bytes instanceof Uint8Array)) {
            const message = record["message"];
            reject(new Error(typeof message === "string" ? message : `${runtimePrefix} install memory access failed`));
            return;
          }
          resolve(bytes);
          return;
        }
        if (record["kind"] === "published") {
          const bytes = record["bytes"];
          if (record["ok"] === true && record["present"] === true && bytes instanceof Uint8Array && bytes.length === 8) {
            let value = 0n;
            for (let index = 0; index < 8; index += 1) {
              value |= BigInt(bytes[index] ?? 0) << BigInt(index * 8);
            }
            core.lastSp = value;
          }
          const resolve = publishWait.get(core);
          publishWait.delete(core);
          if (resolve !== undefined) {
            resolve(record);
          }
          return;
        }
        if (record["kind"] === "peek") {
          const resolve = core.peek;
          core.peek = null;
          if (resolve === null) {
            return;
          }
          const value = record["value"];
          if (record["ok"] !== true || typeof value !== "bigint") {
            return;
          }
          resolve(value);
          return;
        }
        if (record["kind"] === "filled") {
          const resolve = core.fill;
          const reject = core.fillReject;
          core.fill = null;
          core.fillReject = null;
          if (resolve === null || reject === null) {
            return;
          }
          if (record["ok"] !== true) {
            const message = record["message"];
            reject(new Error(typeof message === "string" ? message : `${runtimePrefix} query record failed`));
            return;
          }
          resolve();
          return;
        }
        const resolve = core.pending;
        const reject = core.pendingReject;
        core.pending = null;
        core.pendingReject = null;
        if (resolve === null || reject === null) {
          return;
        }
        if (record["ok"] !== true) {
          const message = record["message"];
          reject(new Error(typeof message === "string" ? message : `${runtimePrefix} core execution failed`));
          return;
        }
        core.Executed += 1;
        const isStore = record["isStore"] === true;
        const value = record["value"];
        resolve({
          IsStore: isStore,
          Value: typeof value === "bigint" ? value : 0n,
        });
      }

      /**
       * 这一份八核机器上的用户核。
       * 0 是固件，1 是沙盒，2 是监督核。3 到 7 才是用户任务所在的核。
       * 用户核失败只停自己，监督核继续跑，由内核按「已停止、原因 0」收掉那个任务。
       */
      function userCore(ordinal: number): boolean {
        return ordinal >= 3 && ordinal < declaredCoreCount;
      }

      /**
       * 自检全部通过后调用。
       * 在这之前打开的话，探针里故意失败的装入会把整机画成停机。
       */
      export function openFaultDelivery(): void {
        faultDelivery = true;
      }

      /**
       * 打开时清掉上次留下的记录，并且不再把失败送出这颗 CPU 线程。
       * 关掉时不把积压补发出去。那些是自检故意制造的。
       */
      export function parkInstalledFaults(park: boolean): void {
        parkFaultPosts = park;
        if (park) {
          parkedFaults.length = 0;
        }
      }

      /** 自检读这份副本。调用方改数组不会改到线程里的原件。 */
      export function readParkedFaults(): readonly {
        readonly kind: string;
        readonly message: string;
        readonly core: number;
        readonly index: number;
        readonly op: string;
        readonly code: number;
        readonly at: number;
      }[] {
        return parkedFaults.slice();
      }

      /**
       * 在 0 号核心上呈一帧失败画面。
       * 这颗核心正忙时，先记住这段指令，等它自己的序列走到下一条边界再接替。
       * 接替只停掉正在跑的序列，不把它记成一次新的失败。核心空着就立刻跑。
       * 第二次同时进来会被拒绝，避免两帧抢同一组寄存器。
       */
      export function presentFaultFrame(steps: readonly CpuInstruction[]): Promise<void> {
        if (steps.length < 1) {
          return Promise.reject(new Error("fault picture was not drawn"));
        }
        if (faultFrame !== null || showingFaultFrame || faultFrameSettle !== null) {
          return Promise.reject(new Error("fault picture is already running"));
        }
        if (!sequenceBusy.has(0)) {
          const core = requireOrdinal(0);
          /* 留下的下一条属于被接替的程序。失败帧必须从自己的第 0 条开始。 */
          core.resumeCursor = null;
          core.svcDest = null;
          core.stopKind = 0;
          core.blockToken = null;
          showingFaultFrame = true;
          return runSequence(0, steps).then(
            (): void => {
              showingFaultFrame = false;
            },
            (error: unknown): Promise<never> => {
              showingFaultFrame = false;
              const message = error instanceof Error ? error.message : "fault picture was not drawn";
              return Promise.reject(new Error(message));
            },
          );
        }
        faultFrame = steps;
        return new Promise((resolve, reject): void => {
          faultFrameSettle = (outcome): void => {
            if (outcome.Ok) {
              resolve();
              return;
            }
            reject(new Error(outcome.Message));
          };
        });
      }

      /**
       * 0 号核心正等着让出给失败帧时，停在这条边界上。
       * 返回 true 表示调用方该结束当前序列，而且不要把它当成指令失败。
       */
      function leaveForFaultFrame(ordinal: number): boolean {
        if (ordinal !== 0 || faultFrame === null || showingFaultFrame) {
          return false;
        }
        halt(ordinal);
        return true;
      }

      /** 0 号核心是否停着，调试运行用来决定能不能借用它。不改变这颗核心。 */
      export function coreIsHalted(ordinal: number): boolean {
        const core = cores.get(ordinal);
        return core?.state === CoreStateHalted && !sequenceBusy.has(ordinal);
      }

      /** 位地址写成 0x 十六进制。空指针保持空，不写成 0。 */
      function debugHex(value: bigint | null): string | null {
        if (value === null) {
          return null;
        }
        return `0x${value.toString(16)}`;
      }

      /**
       * 取指停点用的宿主诊断。不改寄存器，也不参与客程序 ABI。
       * rip 和 nativeBase 都是位地址。两者相减再除以 8，就是 nativeCode 里的字节下标。
       * 这里抄 8 个字节，给外面的调试表对上源行。
       */
      export function debugCoreState(ordinal: number): Record<string, unknown> | null {
        const core = cores.get(ordinal);
        if (core === undefined) {
          return null;
        }
        const native = core.native;
        const rip = native?.rip ?? null;
        const base = core.nativeBase;
        let bytes = "";
        if (rip !== null && base !== null && core.nativeCode !== null && rip >= base) {
          const offset = Number((rip - base) / 8n);
          if (Number.isSafeInteger(offset) && offset >= 0 && offset < core.nativeCode.length) {
            const end = Math.min(core.nativeCode.length, offset + 8);
            const parts: string[] = [];
            for (let index = offset; index < end; index += 1) {
              parts.push((core.nativeCode[index] ?? 0).toString(16).padStart(2, "0"));
            }
            bytes = parts.join(" ");
          }
        }
        return {
          state: core.state,
          stopKind: core.stopKind,
          sequenceBusy: sequenceBusy.has(ordinal),
          installed: core.installed !== null,
          nativeCode: core.nativeCode !== null,
          native: native !== null,
          nativeReply: core.nativeReply !== null,
          svcDest: core.svcDest,
          resumeCursor: core.resumeCursor,
          guest: core.guest,
          executed: core.Executed,
          rip: debugHex(rip),
          nativeBase: debugHex(base),
          nativeWindow: debugHex(core.nativeWindow),
          dwelling: dwelling.has(ordinal),
          installCut: core.installCut,
          reg0: native === null ? null : debugHex(native.reg[0] ?? 0n),
          reg1: native === null ? null : debugHex(native.reg[1] ?? 0n),
          reg4: native === null ? null : debugHex(native.reg[4] ?? 0n),
          bytes,
        };
      }

      /**
       * 把这次失败收成记录并留在本线程。
       * 客核心只发日志，不发整机失败。自检没结束时，固件、沙盒和用户核也不发整机失败。
       * 返回 true 表示已经向主板发了整机失败。
       */
      function reportInstalledFault(ordinal: number, error: unknown): boolean {
        const zap = zapCores.get(ordinal);
        if (zap !== undefined && zap.range !== null) {
          zap.lastStatus = 2;
          zap.timerArmed = false;
          zap.trapActive = false;
          zap.trapRegs = null;
          zap.ipiPending = null;
          zap.externalActive = false;
          zap.range = null;
          quarantinedCores.add(ordinal);
          apRuntimeRecords.delete(ordinal);
          dropCore(ordinal);
        }
        const message = error instanceof Error ? error.message : "the installed program failed";
        const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
        const noted = notedFault.get(ordinal);
        const snapshot = coreSnapshot(ordinal, noted?.index ?? 0);
        const guestStack = snapshot === null
          ? []
          : [
            `pc=${snapshot.Pc}`,
            `sp=${snapshot.StackPointer}`,
            `stack=${snapshot.StackStart}..${snapshot.StackEnd}`,
            `index=${String(noted?.index ?? 0)}`,
            `op=${noted?.op ?? "-"}`,
            ...(snapshot.Registers.length > 0 ? [`registers=${snapshot.Registers.join(",")}`] : []),
            ...(snapshot.StackBytes.length > 0 ? [`stackBytes=${snapshot.StackBytes}`] : []),
          ];
        const rawPc = snapshot?.Pc ?? "";
        const fullAddress = rawPc.startsWith("0x") ? `0x${BigInt(rawPc).toString(16)}` : null;
        const record = faultFromText(message, ordinal, noted?.index ?? 0, noted?.op ?? "", stack, traceNow(), guestStack, 0, fullAddress);
        rememberFault(record);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, TraceHostEvent.Fault, record.Code);
        const guestTask = userCore(ordinal) && requireOrdinal(ordinal).guest;
        /* crash.obr 的 gate 是客核心上唯一升级成整机停机的失败：
           用户核、guest、Op=gate、Code=22 四条同时成立才升级；其它客核失败仍只记日志。
           Code 22 是 FaultCodePrivilege，Text 与 Stack 沿用上面这条记录，不在这里改写。 */
        const crashGate = guestTask && record.Op === "gate" && record.Code === 22;
        const machine = crashGate || (faultDelivery ? !guestTask : ordinal >= 2 && !userCore(ordinal));
        const kind = machine ? FaultMessage : FaultLogMessage;
        if (parkFaultPosts) {
          parkedFaults.push({
            kind,
            message,
            core: record.Core,
            index: record.Index,
            op: record.Op,
            code: record.Code,
            at: record.At,
          });
          return false;
        }
        globalThis.postMessage({
          kind,
          message,
          code: record.Code,
          source: record.Source,
          core: record.Core,
          index: record.Index,
          op: record.Op,
          site: record.Site,
          address: record.Address,
          request: record.Request,
          at: record.At,
          stack: record.Stack,
          guestStack: record.GuestStack,
          omittedHostFrames: record.OmittedHostFrames,
          omittedGuestFrames: record.OmittedGuestFrames,
          truncated: record.Truncated,
          window: record.Window,
        });
        return machine;
      }

      /**
       * Host-only M2d bridge: schedule a halted core, or a ZAP core parked in a
       * syscall when an external IRQ is actually pending. Does not consume a
       * reply and does not run an ordinary blocked ZAP core.
       */
      export function scheduleIrq(ordinal: number): boolean {
        const core = cores.get(ordinal);
        if (core === undefined || sequenceBusy.has(ordinal)) {
          return false;
        }
        if (core.state === CoreStateHalted) {
          schedule(ordinal);
          return true;
        }
        if (core.stopKind === StopReasonWaiting && core.svcDest !== null) {
          const pending = peekCpuIrq(ordinal);
          if (pending === null || pending.vector < 0x20 || pending.vector > 0x3f) {
            return false;
          }
          schedule(ordinal);
          return true;
        }
        return false;
      }

      /** 已挂载核心进入执行中。已装入且当前没在跑时，从第一条开始执行那段序列。 */
      export function schedule(ordinal: number): void {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 71, 0);
        /* 新的可运行核心要叫醒停在空转或 dwell 上的人。叫醒排到当前栈结束之后，避免重入。 */
        notifySched();
        const core = requireOrdinal(ordinal);
        const waitingZcp3 = core.zcp3Svc;
        if (waitingZcp3 !== null && waitingZcp3.phase === "waiting" && core.latch === null) {
          return;
        }
        /* 回复来了就结束固件空转，接着跑留下的客程序。 */
        core.blockToken = null;
        core.state = CoreStateRunning;
        core.port.postMessage({ kind: "state", running: true });
        const zapTimer = zapCores.get(ordinal);
        if (zapTimer?.timerArmed === true) {
          zapTimer.timerNextMs = performance.now() + zapTimer.timerIntervalMs;
        }
        /* 页上立刻改成正在跑。否则上一拍的「已停止」会留到下一次出核心访问，扫表会把刚拉起来的任务再停一次。 */
        publishCpuQuery();
        /* 原生系统调用或 yield 没有 ZAP 序列。回复到了，或让出后再次调度，都从留下的位地址继续。 */
        const nativeSvc = core.nativeReply !== null && core.installed === null;
        const nativeYield = core.installed === null
          && core.native !== null
          && core.nativeReply === null
          && core.stopKind === StopReasonYielded;
        const nativeImage = core.nativeArmed
          && core.nativeCode !== null
          && core.native !== null
          && core.installed === null
          && core.nativeReply === null
          && core.stopKind === 0;
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2017,
          (nativeSvc ? 2 : 0) + (nativeYield ? 1 : 0) + (nativeImage ? 4 : 0)
          + (sequenceBusy.has(ordinal) ? 8 : 0) + (core.nativeReply !== null ? 16 : 0));
        if ((nativeSvc || nativeYield) && core.nativeCode !== null) {
          if (sequenceBusy.has(ordinal)) {
            /* 取指还停在回复写回之前。这次调度先记下，序列退出时再续跑，避免回复丢在窗口里。 */
            if (nativeSvc && core.latch !== null) {
              pendingNativeResume.add(ordinal);
            }
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2018, 0);
            return;
          }
          if (nativeSvc && core.latch === null) {
            fail("syscall has no reply yet");
          }
          const run = startNativeImage(ordinal);
          core.started = run;
          void run.catch((error: unknown): void => {
            reportInstalledFault(ordinal, error);
          });
          return;
        }
        if (nativeImage) {
          if (sequenceBusy.has(ordinal)) {
            return;
          }
          core.nativeArmed = false;
          const run = startNativeImage(ordinal);
          core.started = run;
          void run.catch((error: unknown): void => {
            reportInstalledFault(ordinal, error);
          });
          return;
        }
        const zcp3Image = core.zcp3 !== null
          && core.installed === null
          && core.native === null
          && (core.zcp3Armed || core.stopKind === StopReasonYielded);
        if (zcp3Image) {
          if (sequenceBusy.has(ordinal)) {
            return;
          }
          core.zcp3Armed = false;
          const run = startZcp3Image(ordinal);
          core.started = run;
          void run.catch((error: unknown): void => {
            reportInstalledFault(ordinal, error);
          });
          return;
        }
        if (nativeSvc || nativeYield) {
          if (sequenceBusy.has(ordinal)) {
            return;
          }
          if (nativeSvc && core.latch === null) {
            fail("syscall has no reply yet");
          }
          if (nativeResume === null) {
            fail("native syscall cannot resume");
          }
          const run = nativeResume(ordinal);
          core.started = run;
          void run.catch((error: unknown): void => {
            reportInstalledFault(ordinal, error);
          });
          return;
        }
        if (core.installed === null || sequenceBusy.has(ordinal)) {
          return;
        }
        const steps = core.installed;
        const run = runSequence(ordinal, steps);
        core.started = run;
        void run.catch((error: unknown): void => {
          /* 客核心的任务失败只留日志。其余在自检结束后都是整机失败。 */
          reportInstalledFault(ordinal, error);
        });
      }

      /** 等最近一次由 Schedule 拉起的装入序列结束。没有拉起过就失败。 */
      export function startedRun(ordinal: number): Promise<void> {
        const started = requireOrdinal(ordinal).started;
        if (started === null) {
          fail("this core did not start the installed program");
        }
        return started;
      }

      /**
       * 把这次停下发给主板线程。
       * 页面再留成每颗核心最近的一条。这里不写寄存器，也不写客程序能读的内存。
       * 失败用原因 3，不改核心自己的 stopKind，查询字段 11 因此仍是 0、1 或 2。
       */
      function coreSnapshot(ordinal: number, index: number): { Mode: string; Registers: readonly string[]; Pc: string; StackPointer: string; StackStart: string; StackEnd: string; StackBytes: string } | null {
        const core = cores.get(ordinal);
        if (core === undefined) {
          return null;
        }
        if (core.native !== null) {
          const registers = core.native.reg.map((value: bigint): string => `0x${value.toString(16)}`);
          const stack = core.native.reg[NativeRsp] ?? 0n;
          return {
            Mode: "native",
            Registers: registers,
            Pc: `0x${core.native.rip.toString(16)}`,
            StackPointer: `0x${stack.toString(16)}`,
            StackStart: `0x${(stack > 64n ? stack - 64n : 0n).toString(16)}`,
            StackEnd: `0x${(stack + 64n).toString(16)}`,
            StackBytes: "",
          };
        }
        /* 局部执行结束时核心线程会交回寄存器映像；没有交回时只保留指令编号。 */
        const saved = core.lastRegisters;
        const registers = saved === null
          ? []
          : saved.map((value: bigint): string => `0x${value.toString(16)}`);
        const stack = core.lastSp ?? 0n;
        return {
          Mode: "interpreter",
          Registers: registers,
          Pc: String(index),
          StackPointer: `0x${stack.toString(16)}`,
          StackStart: `0x${(stack > 64n ? stack - 64n : 0n).toString(16)}`,
          StackEnd: `0x${(stack + 64n).toString(16)}`,
          StackBytes: "",
        };
      }

      /**
       * 失败停机时补读栈窗口。只读 128 字节，失败就保持空串；
       * 页面的 At 比较会挡住晚到的旧快照，不会盖掉更新的记录。
       */
      async function enrichStack(
        ordinal: number,
        reason: number,
        index: number,
        op: string,
        detail: string,
        at: number,
        snapshot: { Mode: string; Registers: readonly string[]; Pc: string; StackPointer: string; StackStart: string; StackEnd: string; StackBytes: string },
      ): Promise<void> {
        try {
          const start = BigInt(snapshot.StackStart);
          const bytes = await readSpan(ordinal, start, 128);
          if (bytes.length < 1) {
            return;
          }
          let hex = "";
          for (const byte of bytes) {
            hex += byte.toString(16).padStart(2, "0");
          }
          globalThis.postMessage({
            kind: CoreStopMessage,
            ordinal,
            reason,
            index,
            op,
            detail,
            at,
            snapshot: { ...snapshot, StackBytes: hex },
          });
        } catch {
          /* 核心已经换了状态或内存不可读时，保留没有字节的快照。 */
        }
      }

      function noteStop(ordinal: number, reason: number, index: number, op: string, detail: string): void {
        const at = traceNow();
        const snapshot = coreSnapshot(ordinal, index);
        globalThis.postMessage({
          kind: CoreStopMessage,
          ordinal,
          reason,
          index,
          op,
          detail,
          at,
          snapshot,
        });
        if (snapshot !== null && reason === StopReasonFailed && snapshot.StackStart !== "0x0") {
          void enrichStack(ordinal, reason, index, op, detail, at, snapshot);
        }
      }

      /** 正在执行的那条指令的操作名。编号越过末尾，或这颗核心没在跑序列时，是空串。 */
      function instructionOp(ordinal: number, index: number): string {
        const steps = activeProgram.get(ordinal);
        if (steps === undefined) {
          return "";
        }
        const step = steps[index];
        if (step === undefined) {
          return "";
        }
        return step.Op;
      }

      /** 已挂载核心进入停止。停止后不再执行命令。
       *  查询读的是指标页。这里不写的话，页上仍是「正在跑」，
       *  刚被抢占的客程序会一直被扫表跳过，没有人再 schedule。 */
      export function halt(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        core.state = CoreStateHalted;
        core.port.postMessage({ kind: "state", running: false });
        publishCpuQuery();
      }

      /**
       * 自检用过监督核之后把它交还。
       * 客程序没有对应指令。内核稍后自己 gate。
       */
      export function clearGate(): void {
        gateOrdinal = null;
      }

      function wakeGate(except: number): void {
        if (gateOrdinal === null || gateOrdinal === except) {
          return;
        }
        const gate = cores.get(gateOrdinal);
        if (gate === undefined) {
          return;
        }
        if (gate.installed === null || gate.resumeCursor === null || gate.stopKind !== 1) {
          return;
        }
        if (gate.state !== CoreStateHalted || sequenceBusy.has(gateOrdinal)) {
          return;
        }
        schedule(gateOrdinal);
      }

      function park(ordinal: number, cursor: number, kind: number): void {
        const core = requireOrdinal(ordinal);
        core.resumeCursor = cursor;
        core.stopKind = kind;
        halt(ordinal);
        wakeGate(ordinal);
        /* 让出/时间片/抢占的停点要交给监督核下一圈扫表换回（M2-(d)）。
           wakeGate 只叫醒已经停机的监督核；它还睡在 yieldTurn 或闩上时会整个漏掉，
           换回永远轮不到。releaseGateWait 粘一次唤醒，poke 把睡着的让出拉回来。 */
        if (kind === 1) {
          releaseGateWait();
        }
        /* 系统调用会停很久。客程序不继续，核心仍要醒着，由固件按 30 Hz 空转。 */
        if (kind === 2) {
          beginBlockedPace(ordinal);
        }
      }

      /**
       * 客程序停在系统调用里时，核心保持执行中。
       * 这一循环不取客程序指令，不改寄存器，也不增加已完成条数。
       * 大约 30 Hz 才睡一次，宿主不会被这一颗核心占满。
       */
      function beginBlockedPace(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        if (core.stopKind !== 2) {
          return;
        }
        const token = {};
        core.blockToken = token;
        core.state = CoreStateRunning;
        core.port.postMessage({ kind: "state", running: true });
        /* 系统调用把原因写成 2 之后才到这里。页上要同时看见「正在跑」和原因 2，扫表才不会把这次等待当成时间片。 */
        publishCpuQuery();
        /* 不在这里睡觉，也不空转取指。回复到达时 schedule 会清掉令牌并直接续跑。 */
      }

      function supervisor(caller: number): boolean {
        return gateOrdinal === null || caller === gateOrdinal;
      }

      /**
       * 监督核把另一颗核心装入或划定之后，那颗核心成为客核心。
       * 监督核划定自己时不标记。还没有监督核时，装入和划定都不标记。
       */
      function markGuest(target: number): void {
        if (gateOrdinal !== null && target !== gateOrdinal) {
          requireOrdinal(target).guest = true;
        }
      }

      /**
       * 客核心不能碰场景树、点阵字形、频率、映射，也不能把整数交给别的核或自己再当监督核。
       * gpu.accel 与 gpu.present 是绘制，不在这张表里。
       * 运算、访存、halt、yield、dwell、svc、slice、core 也不在。
       * 扩展口 0 的只读由 guestKeyboardRead 另放行。
       */
      function guestBlocked(op: string): boolean {
        if (op === "gpu.accel" || op === "gpu.present") {
          return false;
        }
        return op.startsWith("gpu.")
          || op === "port.state"
          || op === "port.char"
          || op === "port.byte"
          || op === "xchg"
          || op === "inbox"
          || op === "fill"
          || op === "carry"
          || op === "offer"
          || op === "mmap"
          || op === "munmap"
          || op === "mem.hertz"
          || op === "mem.metric"
          || op === "hertz"
          || op === "metric"
          || op === "pass"
          || op === "take"
          || op === "gate";
      }

      /**
       * 扩展口 0 按参考机接键盘。客核心可以读它的状态、标识，以及方向 1 的交换。
       * 方向 0 是写给设备的，仍拒绝。其它口的交换仍拒绝。
       */
      async function guestKeyboardRead(ordinal: number, step: CpuInstruction): Promise<boolean> {
        if (step.Op !== "xchg" && step.Op !== "port.state" && step.Op !== "port.char") {
          return false;
        }
        const port = await peekRegister(ordinal, step.Port);
        if (port !== 0n) {
          return false;
        }
        if (step.Op !== "xchg") {
          return true;
        }
        const direction = await peekRegister(ordinal, step.Direction);
        return direction === 1n;
      }

      function refuseGuest(ordinal: number, op: string): void {
        if (requireOrdinal(ordinal).guest && guestBlocked(op)) {
          fail("privileged instruction");
        }
      }

      /**
       * 客核心可以问 CPU 座位，以及主板已经发布的只读身份。
       * 座位 0 的字段 4、5 会改时间芯片，仍然拒绝。
       * CPU 字段 0 至 4 是整机身份，任意下标都可以。
       * CPU 字段 5 至 12 是某一颗核心的状态，下标必须是正在执行的自己。
       */
      function guestMayQuery(ordinal: number, seat: number, field: number, index: number): boolean {
        if (seat === 0) {
          return (field === 0 || field === 1 || field === 2) && index >= 0 && index < 64;
        }
        if (seat === 2) {
          return field >= 0 && field <= 6 && index >= 0 && index < 64;
        }
        if (seat === 3) {
          return field >= 0 && field <= 7 && index >= 0 && index < 64;
        }
        if (seat === 4) {
          return field >= 0 && field <= 3 && index === 0;
        }
        if (seat === 5) {
          if (field === 0) {
            return index >= 0 && index < 4;
          }
          /* 下标是口号乘 64 再加字符偏移。空口由调用方先看状态，这里不替它读。 */
          return field >= 1 && field <= 3 && index >= 0 && index < 256;
        }
        if (seat !== 1) {
          return false;
        }
        /* 字段 20：宿主熵源；只允许 index 0，不暴露核心内部状态。 */
        if (field === 20 && index === 0) {
          return true;
        }
        if (field < 0 || field > 12) {
          return false;
        }
        return field < 5 || index === ordinal;
      }

      function accessBits(opcode: number): number {
        if (opcode === 1 || opcode === 2) {
          return 1;
        }
        if (opcode === 3 || opcode === 4) {
          return 8;
        }
        if (opcode === 5 || opcode === 6) {
          return 16;
        }
        if (opcode === 7 || opcode === 8 || opcode === 11 || opcode === 12) {
          return 32;
        }
        if (opcode === 9 || opcode === 10 || opcode === 13 || opcode === 14) {
          return 64;
        }
        return 0;
      }

      function withinBound(ordinal: number, address: bigint, bits: number): void {
        if (gateOrdinal === ordinal) {
          return;
        }
        const core = requireOrdinal(ordinal);
        if (core.boundLength < 0n) {
          return;
        }
        if (address >= SmpSharedPageBits && address + BigInt(bits) <= SmpSharedPageEndBits) {
          return;
        }
        if (bits < 1 || address < core.boundOrigin || address + BigInt(bits) > core.boundOrigin + core.boundLength) {
          fail(`bound access is outside the window at ${address.toString()} window ${core.boundOrigin.toString()} length ${core.boundLength.toString()}`);
        }
      }

      function consume(ordinal: number, cursor: number, count: number): boolean {
        const core = requireOrdinal(ordinal);
        if (core.sliceQuota > 0 && count > 0) {
          core.sliceLeft -= count;
        }
        /* trap body 是原子片段：不被 slice/preempt 切成两半，收尾后再处理。 */
        if (zapCores.get(ordinal)?.trapActive === true) {
          return false;
        }
        /* 抢占和用尽的时间片都停在这一条。先应答抢占，避免监督核一直等。 */
        if (stopIfPreempted(ordinal, cursor)) {
          return true;
        }
        if (core.sliceQuota <= 0 || core.sliceLeft > 0) {
          return false;
        }
        noteStop(ordinal, StopReasonYielded, cursor, instructionOp(ordinal, cursor), "");
        park(ordinal, cursor, 1);
        return true;
      }

      /** 读取运行状态。 */
      export function coreState(ordinal: number): CoreRunState {
        return requireOrdinal(ordinal).state;
      }

      function numberFromRegister(value: bigint): number {
        if (value < -16777216n || value > 0xffffffffn) {
          fail("register integer is out of range");
        }
        return Number(value);
      }

      const publishWait = new Map<MountedCore, (record: Record<string, unknown>) => void>();
      const svcPrepWait = new Map<MountedCore, (ok: boolean) => void>();

      async function prepareSyscall(ordinal: number): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (svcPrepWait.has(core)) {
          fail("system call prepare is already waiting");
        }
        const ok = await new Promise<boolean>((resolve): void => {
          svcPrepWait.set(core, resolve);
          core.port.postMessage({ kind: "svc-prep" });
        });
        if (!ok) {
          fail("native store failed");
        }
      }

      /**
       * 客程序写在编译器窗口外的字节，系统调用前一次交上主板。
       * 壳复制环境、参数都在这段里。逐字落盘会把一条 echo 拖到数秒。
       * 交不出去时调用仍然继续，和栈指针那一支一样。
       */
      export async function publishDirty(ordinal: number): Promise<void> {
        const core = requireOrdinal(ordinal);
        for (let attempt = 0; attempt < 4; attempt += 1) {
          if (core.dirtyDone !== null) {
            fail("guest store publish is already waiting");
          }
          const ok = await new Promise<boolean>((resolve): void => {
            core.dirtyDone = (done: boolean): void => {
              resolve(done);
            };
            core.port.postMessage({ kind: "publish-dirty" });
          });
          if (ok) {
            return;
          }
          /* 栈指针那次落盘可能还没收尾。让一拍再交，不能把这次调用者的窗口当成已同步。 */
          await Promise.resolve();
        }
      }

      /**
       * 读进度字之前，把这颗核心私有缓存里的脏字节交回主板。
       * 核心没挂上，或上一次交回还没结束，就直接返回，不把测量拖进失败。
       * 超过 timeoutMs 仍没回答也返回：晚到的回答看见完成函数已经摘掉，不再改这次的结果。
       */
      export function publishDirtyBounded(ordinal: number, timeoutMs: number): Promise<boolean> {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declaredCoreCount) {
          return Promise.resolve(false);
        }
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
          return Promise.resolve(false);
        }
        const core = cores.get(ordinal);
        if (core?.dirtyDone !== null) {
          return Promise.resolve(false);
        }
        return new Promise((resolve): void => {
          let settled = false;
          const timer = setTimeout((): void => {
            if (settled) {
              return;
            }
            settled = true;
            core.dirtyDone = null;
            resolve(false);
          }, timeoutMs);
          core.dirtyDone = (done: boolean): void => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            resolve(done);
          };
          try {
            core.port.postMessage({ kind: "publish-dirty" });
          } catch {
            settled = true;
            clearTimeout(timer);
            core.dirtyDone = null;
            resolve(false);
          }
        });
      }

      /** 读执行中核心的一个寄存器。不计入命令条数，也不占一拍。 */
      function peekRegister(ordinal: number, register: number): Promise<bigint> {
        const core = requireOrdinal(ordinal);
        if (core.state !== CoreStateRunning) {
          fail("core is not running");
        }
        if (core.peek !== null || core.pending !== null) {
          fail("core still has a command in flight");
        }
        return new Promise((resolve): void => {
          core.peek = resolve;
          core.port.postMessage({ kind: "peek", register });
        });
      }

      /**
       * 把一批查询结果交给核心。
       * 标识字符问过一次之后，后面的同页重画不再逐字停下来。不计入命令条数。
       */
      function rememberQuery(
        ordinal: number,
        seat: number,
        field: number,
        index: number,
        values: readonly bigint[],
      ): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (core.state !== CoreStateRunning) {
          fail("core is not running");
        }
        if (core.pending !== null || core.peek !== null || core.fill !== null) {
          fail("core still has a command in flight");
        }
        return new Promise((resolve, reject): void => {
          core.fill = resolve;
          core.fillReject = reject;
          core.port.postMessage({ kind: "query-fill", seat, field, index, values });
        });
      }

      /**
       * 改一个已挂载核心记下的 Hz。
       * 不在 1 到 1000000000 时失败，原来的频率和节拍都不变。
       */
      export function setHertz(ordinal: number, hertz: number): void {
        const core = requireOrdinal(ordinal);
        if (!isHertz(hertz)) {
          fail("Hz is outside 1 to 1000000000");
        }
        core.Hertz = hertz;
        core.paceOrigin = performance.now();
        core.paceIndex = 0;
      }

      /**
       * 有前台停在系统调用里，且没有客程序正在取指。
       * 壳等键盘是这种。有命令在跑时仍让监督核合睡，把这条线程留给命令。
       */
      export function nativeKeyWait(self: number): boolean {
        for (const [ordinal, core] of cores) {
          if (ordinal === self || !userCoreOrdinal(ordinal) || core.Hertz < 1000) {
            continue;
          }
          if (sequenceBusy.has(ordinal)) {
            return false;
          }
        }
        for (const [ordinal, core] of cores) {
          if (ordinal === self || !userCoreOrdinal(ordinal) || core.Hertz < 1000) {
            continue;
          }
          if (core.stopKind === StopReasonWaiting && rankOf(ordinal) !== 1) {
            return true;
          }
        }
        return false;
      }

      /** 监督核刚写下的档。下标是核心号，值是 0、1 或 2。 */
      export function noteCoreRank(index: number, rank: number): void {
        if (index < 0 || index > 7) {
          return;
        }
        coreRank[index] = rank & 255;
      }

      /**
       * 内核刚写下的这一轮消息上限。0 和小于默认值的数由主板按 16MB 收下。
       * 同一个数不重复送。主板线程拿它决定下一段最多多大，并且满段时能不能立刻加倍。
       */
      let postedSpanBudget = -1;

      export function noteSpanBudget(bytes: number): void {
        if (!Number.isSafeInteger(bytes) || bytes === postedSpanBudget) {
          return;
        }
        postedSpanBudget = bytes;
        globalThis.postMessage({ kind: "span-cap", bytes });
      }

      /**
       * 监督核在档发布后面那一个八位组写下 1。
       * 这是 1 号被信号打中。失败从这颗监督核抛出，主板据此画失败帧。
       * 0 是清掉，不当成停机。
       */
      export function noteMachineHalt(code: number): void {
        if (code === 1) {
          fail("init was killed");
        }
      }

      function rankOf(ordinal: number): number {
        return coreRank[ordinal] ?? 0;
      }

      /**
       * 别的核心里有没有前台正在取指。
       * 档是 2，或者还没发布但频率不低于 1000，都算前台。档是 1 的后台不算。
       * 停在系统调用里的不算：壳在等键盘时并不要算力。
       * dwell 和空转停车也不算。sequenceBusy 在这两种等待里仍在，但核心没有在执行指令。
       * 把它们算成忙，监督核会去等一条永远不会来的调用。
       */
      function foregroundBusy(except: number): boolean {
        for (const [ordinal, core] of cores) {
          /* 0 固件，1 沙盒，2 监督核。监督核会升到 100 MHz，不能算成前台，否则客程序每次只剩 1 条。 */
          if (ordinal === except || !userCoreOrdinal(ordinal) || core.Hertz < 1000) {
            continue;
          }
          if (!sequenceBusy.has(ordinal) || core.stopKind === StopReasonWaiting) {
            continue;
          }
          if (dwelling.has(ordinal) || idleParked.has(ordinal) || idleSpinner(ordinal)) {
            continue;
          }
          if (rankOf(ordinal) === 1) {
            continue;
          }
          return true;
        }
        return false;
      }

      /**
       * 有没有停在让出上、等监督核下一圈扫表处理的客核心（M2-(d)）。
       * 停机原因 1 加保留的下一条，就是时间片、让出或抢占的停点：扫表必然换回或恢复它。
       * 等系统调用回复的核是原因 2 且仍在执行中，不在这里。
       * 监督核的 yieldTurn 见到这种现场就不能睡在入站字上——一次让出只点燃一拍，
       * 一圈扫表常跨好几拍，睡下去换回就永远轮不到（同核派生换回卡死的根因）。
       */
      export function guestYieldPending(self: number): boolean {
        for (const [ordinal, core] of cores) {
          if (ordinal === self || !userCoreOrdinal(ordinal)) {
            continue;
          }
          if (
            core.state === CoreStateHalted
            && core.stopKind === 1
            && core.resumeCursor !== null
            && !sequenceBusy.has(ordinal)
          ) {
            return true;
          }
          /* 停机但映像还在（含 __dtor_sweep 变体停机）也是扫表的新工作（M2-(d) reap 实证）：
             清扫停机的收尾（procSwept → 交回 → 回复）要跨好几拍才走完，
             睡下去就永远轮不到，等待者收不到交回。映像被摘除后这项自然清掉。 */
          if (
            core.state === CoreStateHalted
            && core.installed !== null
            && !sequenceBusy.has(ordinal)
          ) {
            return true;
          }
        }
        return false;
      }

      /**
       * 已经交给监督核、客程序还停在里面的系统调用号。
       * 读是 7。壳等键盘时只有这一号，固件要连着收键。
       * 写、查找和派生也让客程序停在同一种等待里。这段时间若仍放宽固件，
       * 每条访存都占住这一条线程，监督核要等一秒才写得完。
       */
      const openSvc = new Map<number, number>();
      const ReadService = 7;

      /** 打开或关闭一条命令的根 span。 */
      const CommandService = 36;
      /** 壳画完提示符；关闭命令 span，同时记一次 prompt。 */
      const PromptService = 35;

      interface SvcSpan {
        readonly Service: number;
        readonly Span: number;
      }

      /** 每颗核当前未回复的系统调用 span。 */
      const svcSpans = new Map<number, SvcSpan>();
      /** 每颗核当前打开的命令 span。 */
      const commandSpans = new Map<number, number>();
      /** 命令开始时各核已完成的指令条数。提示符时作差记一条 Exec。 */
      const commandExecBase = new Map<number, number>();
      /** 监督核已经从保持位取走、正在处理的 svc span。 */
      let gateSvcSpan = 0;
      /** 上一次服务边界看到的访存汇总；用来把两次边界之间的批次记到下一次调用。 */
      let svcMemCount = 0;
      let svcMemTotal = 0;
      let svcMemMax = 0;
      /** 最近打开、还没被提示符关掉的命令 span。访存兜底挂到它下面。 */
      let activeCommand = 0;
      /** A0 计时：一条命令内的首次输出/首次 flush/是否已见退出。 */
      let perfCommandOpen = false;
      let perfFirstOutputSeen = false;
      let perfFlushSeen = false;
      let perfSawExit = false;
      /**
       * A0 计时点在系统调用边界上的统一落点。
       * 注释中的阶段名与 PerfProbeKind 一一对应，不依赖 ZTrace 是否开启。
       */
      function perfServiceTraceable(service: number): boolean {
        const base = service & 0xffff;
        /* cp data uses 78/79; open 5; deferred close in exit 28; wait/reap 21.
           Idle shell console polling (7/8) is intentionally excluded so trace-off
           PerfProbe does not record a mark pair per polling syscall. */
        return base === 4 || base === 5 || base === 6
          || base === 21 || base === 28 || base === 78 || base === 79;
      }
      function perfMarkService(kind: number, ordinal: number, service: number): void {
        perfMark(kind, service & 0xffff, ordinal, 0, 0, ordinal, ordinal);
      }
      function perfBeginService(ordinal: number, service: number): void {
        if (!perfProbeActive) {
          return;
        }
        const base = service & 0xffff;
        if (perfServiceTraceable(service)) {
          perfMarkService(PerfProbeKind.SvcEnter, ordinal, service);
        }
        if (service === CommandService) {
          perfCommandOpen = true;
          perfFirstOutputSeen = false;
          perfFlushSeen = false;
          perfSawExit = false;
          perfMark(PerfProbeKind.CommandStart, service, ordinal, 0, 0, ordinal);
        } else if (base === PromptService) {
          if (perfCommandOpen && !perfSawExit) {
            perfMark(PerfProbeKind.OperationComplete, service >>> 16, ordinal, 0, 0, ordinal);
            perfCounter(PerfProbeKind.OperationComplete);
          }
          perfCommandOpen = false;
          perfMark(PerfProbeKind.Prompt, service >>> 16, ordinal, 0, 0, ordinal);
          perfCounter(PerfProbeKind.Prompt);
          perfProbeNotePrompt(service >>> 16, ordinal);
        } else if (service === 17 || service === 88) {
          perfMark(PerfProbeKind.Spawn, service, ordinal, 0, 0, ordinal);
          perfCounter(PerfProbeKind.Spawn);
        } else if (service === 28) {
          perfSawExit = true;
          perfMark(PerfProbeKind.OperationComplete, ordinal, 0, 0, 0, ordinal);
          perfCounter(PerfProbeKind.OperationComplete);
        } else if (service === 8 || service === 79) {
          if (perfCommandOpen && !perfFirstOutputSeen) {
            perfFirstOutputSeen = true;
            perfMark(PerfProbeKind.FirstOutput, service, ordinal, 0, 0, ordinal);
            perfCounter(PerfProbeKind.FirstOutput);
          }
        }
      }

      function perfEndService(ordinal: number, service: number): void {
        if (!perfProbeActive) {
          return;
        }
        const base = service & 0xffff;
        if (perfServiceTraceable(service)) {
          perfMarkService(PerfProbeKind.SvcLeave, ordinal, service);
        }
        if (service === 79 && !perfFlushSeen) {
          perfFlushSeen = true;
          perfMark(PerfProbeKind.Flush, service, ordinal, 0, 0, ordinal);
          perfCounter(PerfProbeKind.Flush);
        }
        if (base === 21) {
          perfMark(PerfProbeKind.Reap, service, ordinal, 0, 0, ordinal);
          perfCounter(PerfProbeKind.Reap);
        }
      }

      /** 当前核应该挂到哪个 span；无法确定时为 0。 */
      function traceParentOf(ordinal: number): number {
        return ordinal === gateOrdinal
          ? (gateSvcSpan !== 0 ? gateSvcSpan : activeCommand)
          : (commandSpans.get(ordinal) ?? activeCommand);
      }

      /** 原生执行器在别的文件里，借这个入口拿当前 span。 */
      export function traceParent(ordinal: number): number {
        return traceParentOf(ordinal);
      }

      /** 命令结束时把各核执行条数差记到命令 span 下。 */
      function emitCommandExec(command: number): void {
        if (command === 0) {
          return;
        }
        for (const [coreOrdinal, core] of cores) {
          const base = commandExecBase.get(coreOrdinal);
          if (base === undefined) {
            continue;
          }
          const delta = core.Executed - base;
          if (delta > 0) {
            traceSpanEvent(
              TraceOp.Exec,
              TraceLayer.Sched,
              coreOrdinal,
              command,
              0,
              delta > 0x7fffffff ? 0x7fffffff : delta,
              0,
            );
          }
        }
        commandExecBase.clear();
      }

      /**
       * 把上一次服务边界到这一次边界之间的访存批次记到这次服务名下。
       * 采集清空时计数会回零，基线也跟着回零，不会把上一条命令的尾巴带进来。
       */
      function attributeSvcMemory(service: number): void {
        const mem = traceMemStatus();
        if (mem.Count < svcMemCount) {
          svcMemCount = 0;
          svcMemTotal = 0;
          svcMemMax = 0;
        }
        const count = Math.max(0, mem.Count - svcMemCount);
        const total = Math.max(0, mem.Total - svcMemTotal);
        const max = mem.Max > svcMemMax ? mem.Max : 0;
        if (count > 0) {
          traceServiceMem(service, count, total, max);
        }
        svcMemCount = mem.Count;
        svcMemTotal = mem.Total;
        svcMemMax = mem.Max;
      }

      /**
       * 系统调用进入。普通调用挂在当前命令 span 下；
       * 服务 36 自己开命令根，服务 35 先关命令根再记提示符。
       */
      function beginSvcSpan(ordinal: number, service: number): void {
        perfBeginService(ordinal, service);
        attributeSvcMemory(service);
        const command = commandSpans.get(ordinal);
        if (service === CommandService) {
          if (command !== undefined) {
            emitCommandExec(command);
            traceSpanEnd(TraceOp.CommandEnd, TraceLayer.Host, ordinal, command, 0, 0);
          }
          const span = traceSpanBegin(TraceOp.Command, TraceLayer.Host, ordinal, 0, 0, 0);
          commandSpans.set(ordinal, span);
          activeCommand = span;
          commandExecBase.clear();
          for (const [coreOrdinal, core] of cores) {
            commandExecBase.set(coreOrdinal, core.Executed);
          }
          traceSpanEvent(TraceOp.Svc, TraceLayer.Syscall, ordinal, span, 0, service, 0);
          svcSpans.set(ordinal, { Service: service, Span: span });
          return;
        }
        if ((service & 0xffff) === PromptService) {
          if (command !== undefined) {
            emitCommandExec(command);
            traceSpanEnd(TraceOp.CommandEnd, TraceLayer.Host, ordinal, command, 0, 0);
            commandSpans.delete(ordinal);
            if (activeCommand === command) {
              activeCommand = 0;
            }
          }
          /* 提示符是命令完成的语义信号，不能依赖命令 span 还在。
             登录程序和从共享核恢复的壳都可能没有 span；漏记会让 ztrace 永远等。 */
          traceSpanEvent(TraceOp.Prompt, TraceLayer.Host, ordinal, command ?? 0, 0, service >>> 16, 0);
          const span = traceSpanBegin(TraceOp.Svc, TraceLayer.Syscall, ordinal, 0, service & 0xffff, 0);
          svcSpans.set(ordinal, { Service: service & 0xffff, Span: span });
          return;
        }
        const parent = command ?? 0;
        const span = traceSpanBegin(TraceOp.Svc, TraceLayer.Syscall, ordinal, parent, service, 0);
        svcSpans.set(ordinal, { Service: service, Span: span });
      }

      /**
       * 给刚装上程序的核继承父 span。
       * 壳派生外部命令时，宿主在装入映像的那一刻能同时看到调用核和目标核；
       * 这是真实的因果边，不靠时间窗猜。
       */
      function inheritCommand(caller: number, target: number): void {
        const open = svcSpans.get(caller);
        const parent = gateSvcSpan !== 0 ? gateSvcSpan : (open !== undefined ? open.Span : (commandSpans.get(caller) ?? 0));
        if (parent !== 0) {
          commandSpans.set(target, parent);
        }
      }

      /** 系统调用回复。按 span 编号关，不看服务号，避免跨核错配。 */
      function endSvcSpan(ordinal: number): void {
        const open = svcSpans.get(ordinal);
        if (open === undefined) {
          return;
        }
        perfEndService(ordinal, open.Service);
        attributeSvcMemory(open.Service);
        svcSpans.delete(ordinal);
        if (gateSvcSpan === open.Span) {
          gateSvcSpan = 0;
        }
        /* 回复到达就是这次 wait 的宿主侧唤醒；Span 指回同一个 svc，报告不靠核猜。 */
        traceSpanEvent(TraceOp.Wake, TraceLayer.Sched, ordinal, open.Span, 0, open.Service, 0);
        traceSpanEnd(TraceOp.SvcReply, TraceLayer.Syscall, ordinal, open.Span, open.Service, 0);
        notifySched();
      }

      /** 有前台正在取指。停在系统调用、dwell 或空转里的不算。监督核要把线程让给正在执行的客程序。 */
      export function nativeGuestBusy(self: number): boolean {
        return foregroundBusy(self);
      }

      /** 监督核的保持位里已经有一条系统调用。这时不能让出，否则没人把它取走。 */
      export function nativeGatePending(): boolean {
        if (gateOrdinal === null) {
          return false;
        }
        return requireOrdinal(gateOrdinal).latch !== null;
      }

      /**
       * 固件正等着一次交换或突发的结果。
       * 监督核再把这一拍跑满，键写进环就要等这一拍结束。
       */
      export function nativeFirmwareAwaiting(): boolean {
        const firmware = cores.get(0);
        if (firmware === undefined) {
          return false;
        }
        return firmware.pending !== null || firmware.burst !== null || firmware.access !== null;
      }

      /** 终端已经呈现过一帧。在这之前停住监督核，引导就走不完。 */
      let terminalLive = false;

      export function noteTerminalLive(): void {
        terminalLive = true;
      }

      export function nativeTerminalLive(): boolean {
        return terminalLive;
      }

      /** 前台还在取指时，监督核停在这里。系统调用写入保持位后立刻继续，不再空转扫表。
       *  等待位是一组而不是一格：固件核和用户核可能先后停在闩上，单槽会让后一个把前一个的
       *  恢复点顶掉，被顶掉的那颗要等到下一次定时器才醒（实测 300–560ms）。 */
      const gateWaits = new Set<() => void>();
      /**
       * 让出/停机/系统调用发生在监督核还没停上闩时，这次唤醒要留住（M2-(d)）。
       * releaseGateWait 原来只叫醒正在等的那一个；监督核还在自己那一拍里时唤醒整个丢掉，
       * 它随后停在闩上等一条永远不会来的调用——同核派生换回就永远轮不到。
       * 粘住一次就够：闩只在 parkForGuest 处停，消费后若又有新事件会再置位。
       */
      let gateWake = false;

      export function nativeWaitLatch(ignoreKeyRing = false): Promise<void> {
        /* 环里已经有键时不能睡。这一拍的取指还没读到，睡下去要等下一拍显示才醒。 */
        if (nativeGatePending() || (!ignoreKeyRing && keyRingFresh) || gateWake) {
          gateWake = false;
          return Promise.resolve();
        }
        if (perfProbeActive) {
          perfCounter(PerfProbeKind.PassiveBlock, 1);
        }
        return new Promise((resolve): void => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout> | null = null;
          const wake = (): void => {
            if (settled) {
              return;
            }
            settled = true;
            if (timer !== null) {
              clearTimeout(timer);
            }
            gateWaits.delete(wake);
            resolve();
          };
          if (hostTimer.enabled && gateOrdinal === Machine.ResidentCore) {
            /* 驻留监督核停在 latch 上时每 10 ms 醒一次，让 nativeTake 能投递 timer。 */
            timer = setTimeout(wake, HostTimerIntervalMs);
          }
          gateWaits.add(wake);
          if (nativeGatePending() || (!ignoreKeyRing && keyRingFresh) || gateWake) {
            gateWake = false;
            wake();
          }
        });
      }

      /**
       * 监督核正停在消息通道让出上。键、调用和显示拍要把它立刻拉回来，不能再等这一拍排到帧末。
       * 每条原生循环登记自己的恢复点（M2-(d)）：原来只有最后一个单槽，谁后启动谁占走，
       * 唤醒就落到别人头上——监督核停在 yieldTurn 的 waitAsync 分支时永远醒不来。
       */
      const yieldPokes = new Map<number, () => void>();

      export function bindYieldPoke(ordinal: number, poke: () => void): void {
        yieldPokes.set(ordinal, poke);
      }

      export function unbindYieldPoke(ordinal: number): void {
        yieldPokes.delete(ordinal);
      }

      export function pokeYield(): void {
        /* 全体叫一遍：每个恢复点自判空并只多跑一拍，不会把停机的核心拉起来。 */
        for (const poke of yieldPokes.values()) {
          poke();
        }
      }

      export function releaseGateWait(): void {
        gateWake = true;
        const pending = [...gateWaits];
        gateWaits.clear();
        for (const resume of pending) {
          resume();
        }
        pokeYield();
        notifySched();
      }

      /** 固件已经把这一次键写入环。监督核下一次读环前要丢掉自己的旧计数。 */
      let keyRingFresh = false;
      /* 入站次数只在主板上增加。监督核读到环之后才算取完。
         写环当时就记账的话，这一拍还拿着旧计数，conPump 会错过这一键。 */
      let pendingHandled = 0;
      export function noteKeyRing(): void {
        keyRingFresh = true;
        pendingHandled += 1;
      }

      /** 固件正在画设置页。其它核让出，避免把每一帧拖到数秒。 */
      let firmwareSetupHold = false;

      export function firmwareSetupHeld(): boolean {
        return firmwareSetupHold;
      }

      export function setFirmwareSetupHold(hold: boolean): void {
        firmwareSetupHold = hold;
        if (hold) {
          pokeFirmwareYield();
        }
        releaseGateWait();
        pokeYield();
      }

      /** Ctrl+C 已经写进键环。监督核这一拍若还在替客程序做调用，下一拍让出后按这个停。 */
      let supervisorBreak = false;
      /** 正在等端口或显卡的监督核。中断一到就结束这次等待，不必等对方回答。 */
      const supervisorBreakWaiters: (() => void)[] = [];
      /** 和主板同一块 4 字节。取指循环直接读，不必等这条线程处理消息。 */
      let supervisorBreakView: Int32Array | null = null;

      export function bindSupervisorBreak(buffer: SharedArrayBuffer): void {
        if (buffer.byteLength < 4) {
          return;
        }
        supervisorBreakView = new Int32Array(buffer);
      }

      export function supervisorCore(ordinal: number): boolean {
        return gateOrdinal !== null && ordinal === gateOrdinal;
      }

      /** Host-only bridge: current gate/supervisor core ordinal (null before gate()). */
      export function supervisorOrdinal(): number | null {
        return gateOrdinal;
      }

      export function requestSupervisorBreak(): void {
        supervisorBreak = true;
        machineFirmwareBreakWord = 1n;
        if (supervisorBreakView !== null) {
          Atomics.store(supervisorBreakView, 0, 1);
        }
        const waiting = supervisorBreakWaiters.splice(0, supervisorBreakWaiters.length);
        for (const wake of waiting) {
          wake();
        }
        pokeYield();
      }

      export function supervisorBreakPending(): boolean {
        return supervisorBreak;
      }

      /** 共享字或布尔旗标有一个置上，取指循环就要把 6592 交给内核。 */
      export function supervisorBreakArmed(): boolean {
        if (supervisorBreak) {
          return true;
        }
        return supervisorBreakView !== null && Atomics.load(supervisorBreakView, 0) !== 0;
      }

      /** 取走一次。空转里的轮询自己会读键环，不能让这个旗标留到下一次调用。 */
      export function takeSupervisorBreak(): boolean {
        const pending = supervisorBreak;
        supervisorBreak = false;
        return pending;
      }

      export function clearSupervisorBreakArm(): void {
        supervisorBreak = false;
        machineFirmwareBreakWord = 0n;
        if (supervisorBreakView !== null) {
          Atomics.store(supervisorBreakView, 0, 0);
        }
      }

      /** 环已经写上、监督核这一拍还没读。松开键还在收件箱里时不算，免得把回显的写出切开。 */
      export function keyUnwritten(): boolean {
        return pendingHandled > 0;
      }

      export function takeKeyRing(): number {
        if (!keyRingFresh) {
          return 0;
        }
        const taken = pendingHandled;
        keyRingFresh = false;
        pendingHandled = 0;
        return taken;
      }

      /** 环已经写上、监督核还没读。这一拍末尾不要再排一次消息通道。 */
      export function keyRingPending(): boolean {
        return keyRingFresh;
      }

      /**
       * 主板把上电记下的起点送过来。
       * 此后新挂上的核心从这一点开始记账。
       */
      export function adoptHostClock(value: number): void {
        adoptClock(value);
      }

      /**
       * 按这个核心当前的 Hz 记一拍。
       * 不再把 1000/Hz 睡进这条线程。调用方还有指令时，chargePace 立刻返回。
       */
      function waitPace(core: MountedCore): Promise<void> {
        return chargePace(core, 1);
      }

      /**
       * 把「有真实工作了」交给正在等的空转和 dwell。
       * 微任务里叫醒。若在 pass 或 schedule 的栈上直接续跑，会重入同一颗核心的寄存器。
       */
      function notifySched(): void {
        if (schedWaiters.length < 1) {
          return;
        }
        const pending = schedWaiters.splice(0, schedWaiters.length);
        for (const wake of pending) {
          queueMicrotask(wake);
        }
      }

      /** 等到下一次 notifySched。没有超时，所以不会按 Hz 冻住后来才变得可运行的客程序。 */
      function waitSched(): Promise<void> {
        if (perfProbeActive) {
          perfCounter(PerfProbeKind.PassiveBlock, 1);
        }
        return new Promise((resolve): void => {
          schedWaiters.push((): void => {
            resolve();
          });
        });
      }

      /**
       * 让出这一次 JS 回合。
       * 用消息通道，不用 setTimeout。0 毫秒定时器会被宿主抬到大约 4 毫秒，按键和命令都排在那截后面。
       * 多个等待者共用一条通道，一次投递全部叫醒。
       */
      const hostYieldWaiters: (() => void)[] = [];
      let hostYieldArmed = false;
      const hostYieldChannel = new MessageChannel();
      hostYieldChannel.port1.onmessage = (): void => {
        hostYieldArmed = false;
        const pending = hostYieldWaiters.splice(0, hostYieldWaiters.length);
        for (const wake of pending) {
          wake();
        }
      };

      function yieldHostTurn(): Promise<void> {
        if (perfProbeActive) {
          perfCounter(PerfProbeKind.ActiveWait, 1);
        }
        return new Promise((resolve): void => {
          hostYieldWaiters.push(resolve);
          if (!hostYieldArmed) {
            hostYieldArmed = true;
            hostYieldChannel.port2.postMessage(null);
          }
        });
      }

      /**
       * 固件单独一条让出。
       * 键已经进了收件箱时，监督核可以直接叫醒这一条，不必等共用通道排到下一帧。
       * 空转驱动仍走上面的共用通道，按键不会把它们整组拉起来。
       * 终端铺上之后，没人叫醒时最多再等 8 毫秒，固件不会停死。
       * 每一等带自己的代号。提前叫醒之后，这条通道里残留的旧消息不能把下一次让出也立刻放掉，
       * 否则固件会占住线程，监督核的写出就排到下一帧。
       */
      let firmwareResume: (() => void) | null = null;
      let firmwareEpoch = 0;
      /* 叫醒落在固件还在跑的时候。下一次让出不要再睡，否则这一键要等定时器。 */
      let firmwareOwed = false;
      /* 这次叫醒确实拉起了正在等的固件。监督核据此决定要不要记住这次入站计数。 */
      let firmwareCaught = false;
      let firmwareTimer: ReturnType<typeof setTimeout> | null = null;
      const firmwareChannel = new MessageChannel();
      firmwareChannel.port1.onmessage = (event: MessageEvent): void => {
        if (event.data !== firmwareEpoch) {
          return;
        }
        const resume = firmwareResume;
        firmwareResume = null;
        if (resume !== null) {
          resume();
        }
      };

      /** 刚收到一次键后的短窗口：固件正在写环，让出一次宏任务即可，不按空闲路径等 8 ms。 */
      let firmwareHotUntil = 0;

      function noteFirmwareHot(milliseconds = 12): void {
        const until = performance.now() + milliseconds;
        if (until > firmwareHotUntil) {
          firmwareHotUntil = until;
        }
      }

      function yieldFirmwareTurn(): Promise<void> {
        if (firmwareOwed) {
          firmwareOwed = false;
          return Promise.resolve();
        }
        const epoch = firmwareEpoch + 1;
        firmwareEpoch = epoch;
        return new Promise((resolve): void => {
          let settled = false;
          const finish = (): void => {
            if (settled || epoch !== firmwareEpoch) {
              return;
            }
            settled = true;
            if (firmwareTimer !== null) {
              clearTimeout(firmwareTimer);
              firmwareTimer = null;
            }
            if (firmwareResume === finish) {
              firmwareResume = null;
            }
            resolve();
          };
          firmwareResume = finish;
          /* 引导阶段靠通道，加载圈才走得动。
             终端铺上之后，入站计数一变就起来 poll。定时器只是计数没变时的退路。 */
          if (!nativeTerminalLive()) {
            if (perfProbeActive) {
              perfCounter(PerfProbeKind.ActiveWait, 1);
            }
            firmwareChannel.port2.postMessage(epoch);
            return;
          }
          const mark = MetricPageRoot.Hardware.Motherboard.keyAttentionWords();
          if (mark !== null && typeof Atomics.waitAsync === "function") {
            const current = Atomics.load(mark, 0);
            /* 已在队列里的事件不会再通知一次。等 current 改变会让当前的松开和
               下一次按下各多等一轮定时器。只交出本回合，保留其它核调度机会。 */
            if (current > 0 || performance.now() < firmwareHotUntil) {
              if (perfProbeActive) {
                perfCounter(PerfProbeKind.ActiveWait, 1);
              }
              firmwareChannel.port2.postMessage(epoch);
              return;
            }
            const waited = Atomics.waitAsync(mark, 0, current, 8);
            if (waited.async) {
              if (perfProbeActive) {
                perfCounter(PerfProbeKind.PassiveBlock, 1);
              }
              void waited.value.then((): void => {
                finish();
              });
              return;
            } else {
              finish();
              return;
            }
          }
          if (perfProbeActive) {
            perfCounter(PerfProbeKind.PassiveBlock, 1);
          }
          firmwareTimer = setTimeout(finish, 8);
        });
      }

      /** 只拉起正停在让出上的固件。这一拍还在跑时记下，下一次让出立刻继续。空转驱动不在这条上。 */
      export function pokeFirmwareYield(): void {
        const resume = firmwareResume;
        if (resume !== null) {
          firmwareResume = null;
          firmwareCaught = true;
          resume();
          return;
        }
        firmwareOwed = true;
      }

      /** 自上次读取后，有一次叫醒落在正在等待的固件上。读完就清掉。 */
      export function takeFirmwareCatch(): boolean {
        const caught = firmwareCaught;
        firmwareCaught = false;
        return caught;
      }

      /** 入站还有字、固件又停着时，显示拍顺手拉它一次。计数不归零时也不会每拍空转。 */
      export function pokeFirmwareIfAttention(): void {
        const mark = MetricPageRoot.Hardware.Motherboard.keyAttentionWords();
        if (mark === null || Atomics.load(mark, 0) === 0) {
          return;
        }
        pokeFirmwareYield();
      }

      /**
       * 低于 1000 Hz、而且已经连着执行 core() 的核心。
       * idle、session 和还没放行的 30 Hz 驱动都是这种。监督核和固件不是。
       * 监督核每圈也调用一次 core()，但夹在取调用和 frameWake 中间，频率随即升回 100 MHz。
       */
      function idleSpinner(ordinal: number): boolean {
        if (ordinal === 0 || ordinal === gateOrdinal) {
          return false;
        }
        const core = cores.get(ordinal);
        if (core === undefined || core.Hertz >= 1000) {
          return false;
        }
        return (idleSpins.get(ordinal) ?? 0) >= 2;
      }

      /** 原生循环用来在第二条 core() 之后结束这一毫秒，避免空转把切片跑满。 */
      export function idleSpinning(ordinal: number): boolean {
        return idleSpinner(ordinal);
      }

      /**
       * 客程序正在执行指令。
       * 停在系统调用、dwell 或空转停车里的都不算。壳等键盘时 stopKind 是 2，sequenceBusy 已经清掉。
       */
      function guestActuallyExecuting(except: number): boolean {
        for (const [ordinal, core] of cores) {
          if (ordinal === except || !userCoreOrdinal(ordinal)) {
            continue;
          }
          if (!sequenceBusy.has(ordinal) || core.stopKind === StopReasonWaiting) {
            continue;
          }
          if (dwelling.has(ordinal) || idleParked.has(ordinal) || idleSpinner(ordinal)) {
            continue;
          }
          return true;
        }
        return false;
      }

      /**
       * 壳停在读键盘，固件还在自己的循环里，而且不在 dwell。
       * 这时固件要 poll/keyOffer。空转核不能占住这一拍。
       */
      export function firmwareOwesKeyPoll(): boolean {
        if (!terminalLive || !sequenceBusy.has(0) || dwelling.has(0)) {
          return false;
        }
        const firmware = cores.get(0);
        if (firmware === undefined || firmware.stopKind === StopReasonWaiting) {
          return false;
        }
        for (const [ordinal, service] of openSvc) {
          if (!userCoreOrdinal(ordinal) || service !== ReadService) {
            continue;
          }
          const core = cores.get(ordinal);
          if (core?.stopKind === StopReasonWaiting && rankOf(ordinal) !== 1) {
            return true;
          }
        }
        return false;
      }

      /** 监督核正拿着一条调用，或保持位里还有没取走的。空转不能插到它前面。 */
      function supervisorNeedsCpu(): boolean {
        return nativeGatePending() || gateSvcSpan !== 0;
      }

      /**
       * 除了空转之外没有人能跑。
       * 这时不能靠 MessageChannel 空转把这条线程占满，要停在一次可被叫醒的等待上。
       */
      function onlyIdleLeft(ordinal: number): boolean {
        if (supervisorNeedsCpu() || guestActuallyExecuting(ordinal) || firmwareOwesKeyPoll()) {
          return false;
        }
        for (const [other, core] of cores) {
          if (other === ordinal || idleParked.has(other) || dwelling.has(other)) {
            continue;
          }
          if (!sequenceBusy.has(other) || core.stopKind === StopReasonWaiting || idleSpinner(other)) {
            continue;
          }
          return false;
        }
        return true;
      }

      /**
       * 记下这条是不是 core()。
       * 跳转不算工作，否则 while (core()) 中间的 jmp 会把空转计数清掉。
       * 访存、系统调用和其它转义才把计数清零。清零之后这颗核就不再被当成空转。
       */
      export function noteIdleShape(ordinal: number, coreOp: boolean): void {
        if (coreOp) {
          idleSpins.set(ordinal, (idleSpins.get(ordinal) ?? 0) + 1);
          return;
        }
        if ((idleSpins.get(ordinal) ?? 0) !== 0) {
          idleSpins.set(ordinal, 0);
        }
      }

      /**
       * 空转核在真实工作面前让路。
       * 返回 true 表示抢占已经到了，调用方要停在指令边界。
       * 返回 false 表示可以再执行一条。客程序正在算、保持位有调用、或固件欠着一次收键时，
       * 这里不执行 core()。只剩下空转时也不空转消息通道，停在 waitSched 上。
       * 壳已经在等键、但驱动还要看见放行字时，每次叫醒只放一条，随即再让开。
       */
      export async function pauseIdleSpin(ordinal: number): Promise<boolean> {
        if (!idleSpinner(ordinal)) {
          return false;
        }
        const core = requireOrdinal(ordinal);
        /* 读属性放进函数。循环和 await 之后，类型收窄会把外部写上的抢占看成永远是假。 */
        const stopNow = (): boolean => core.preemptRequested;
        if (stopNow()) {
          return true;
        }
        idleParked.add(ordinal);
        /* 停车不是真实工作，不叫醒别人（M2-(d)）：原来这里 notifySched 会把另外两个
           同样停着的空转驱动叫起来，各执行一条又停车再叫醒——三核互相叫醒的风暴，
           每秒上万条突发把观测全刷掉。真实工作（releaseGateWait/schedule/dwell 收尾）
           和监督核拍尾的 supervisorPoke（33 毫秒一拍）才叫醒它们。 */
        try {
          for (;;) {
            if (stopNow()) {
              return true;
            }
            const guest = guestActuallyExecuting(ordinal);
            const supervisor = supervisorNeedsCpu();
            const keys = firmwareOwesKeyPoll();
            if (!guest && !supervisor && !keys) {
              if (!onlyIdleLeft(ordinal)) {
                /* 别人正忙也不是真实工作：放行按 30 Hz 预算限速（M2-(d)）。
                   内核每圈 schedule 都 notifySched，不限速时停着的空转每秒被叫醒上万次、
                   每次放一条就是一个突发加一条采样，观测全被刷掉，
                   连退出码都会因为追踪环打满而取不到。 */
                const released = idleReleaseAt.get(ordinal) ?? 0;
                const now = performance.now();
                if (now - released < 33) {
                  await waitSched();
                  continue;
                }
                idleReleaseAt.set(ordinal, now);
                return false;
              }
              await waitSched();
              continue;
            }
            await waitSched();
            if (stopNow()) {
              return true;
            }
            /* 客程序还在执行，或调用还在保持位里：继续停。放行一条会把 ls 再次切开。 */
            if (guestActuallyExecuting(ordinal) || supervisorNeedsCpu()) {
              continue;
            }
            /* 键已经在收件箱里。这一拍留给固件的 poll，空转核继续停。 */
            if (MetricPageRoot.Hardware.Motherboard.keyAttention()) {
              continue;
            }
            /* 只剩固件收键。放一条，让 30 Hz 驱动能读到放行字，然后调用方必须再让出。
               同样按 30 Hz 预算限速：驱动本来就是 30 Hz 的，一次叫醒一条不会更快。 */
            {
              const released = idleReleaseAt.get(ordinal) ?? 0;
              const now = performance.now();
              if (now - released < 33) {
                await waitSched();
                continue;
              }
              idleReleaseAt.set(ordinal, now);
            }
            return false;
          }
        } finally {
          idleParked.delete(ordinal);
        }
      }

      /**
       * 监督核这一拍结束。
       * 没有客程序在执行、保持位也空着时，叫醒停着的空转，让驱动有机会看一眼放行字。
       * 客程序正在算时不叫。叫了也只会让空转立刻再睡，白占一次回合。
       */
      /** 上次把空转核叫醒的墙钟。按键路径上不能每毫秒都叫一次。 */
      let lastIdlePoke = 0;

      export function supervisorPoke(ordinal: number): void {
        if (gateOrdinal === null || ordinal !== gateOrdinal) {
          return;
        }
        if (guestActuallyExecuting(ordinal) || supervisorNeedsCpu()) {
          return;
        }
        /* 收件箱里有键时，固件的 poll 才是要执行的指令。空转核继续停。 */
        if (MetricPageRoot.Hardware.Motherboard.keyAttention()) {
          return;
        }
        const now = performance.now();
        if (now - lastIdlePoke < 33) {
          return;
        }
        lastIdlePoke = now;
        notifySched();
      }

      /**
       * 这颗核心按墙钟等完，其它核心照常跑。
       * 有客程序、未取走的调用或固件收键时，只让出 JS 回合，不把 waitSpan 压在唯一的 CPU 线程上。
       * 装入核等固件时先把停在让出上的固件拉起来，然后同样按墙钟睡剩余的毫秒。
       * 这次睡眠不挂在消息通道上，通道丢了一次叫醒也不能把期限拖过墙钟。
       * 谁都不跑时也睡剩余的毫秒，并且和 waitSched 赛跑。客程序若在睡眠中变得可运行，立刻改成让出。
       */
      async function dwellUntil(ordinal: number, milliseconds: number): Promise<void> {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 72, milliseconds);
        const deadline = performance.now() + milliseconds;
        dwelling.add(ordinal);
        notifySched();
        try {
          while (performance.now() < deadline) {
            /* 装入核在等固件把 4096 写成 1。固件若停在让出上，先把它拉起来。
               拉起之后按墙钟等剩余毫秒，不再把这次等待挂在消息通道上。
               通道那一次让出若没有回来，循环就停在 await 上，期限到了也不会再看一眼。
               固件这时已经进了加载圈，4096 也已经是 1，装入程序却走不到后面的读和 install。
               墙钟和固件自己的 dwell 用的是同一种定时器，加载圈能换帧，这一拍也就能回来。 */
            if (ordinal !== 0 && sequenceBusy.has(0) && !dwelling.has(0)) {
              pokeFirmwareYield();
            }
            const left = deadline - performance.now();
            if (left <= 0) {
              break;
            }
            if (left < HostTickMs) {
              /* A 1 ms dwell used to fall through this branch without waiting,
                 turning kernel polling loops into tens of thousands of
                 synchronous bridge round-trips per second.  Wait out the last
                 sub-tick slice with message-channel turns: Windows timers have
                 ~15.6 ms granularity, so setTimeout(1) turns every dwell(1)
                 into a 15 ms stall on the driver/input hot path. */
              while (performance.now() < deadline) {
                await yieldHostTurn();
              }
              break;
            }
            /* 等待期间不连续让出：客程序在跑时其它核的 dwell 仍走墙钟或
               waitSched，避免每秒数十万次消息通道空转和真实取指争同一线程。 */
            await Promise.race([waitSpan(left), waitSched()]);
          }
        } finally {
          dwelling.delete(ordinal);
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 73, 0);
          notifySched();
        }
      }

      /**
       * 连续完成的指令仍记下拍号，但拍号不再变成睡眠。
       *
       * Hz 只是时间片的基线。start.obr 里先 hertz(30 或面板) 再 hertz(100000000)，
       * schedDue 仍大约 33 毫秒抢占一次。宿主不再把「这条核心跑在节拍前面」翻译成
       * waitSpan(1000/Hz) 或 setTimeout。
       *
       * (1) 调用方刚执行完 count 条，自己的下一条还在。它就是一个还没结束的指令流。
       *     唯一的消费者若在这里睡觉，命令会被自己的条数按住。
       * (2) 30 Hz 时旧的 paceBudget 先得到 0，再改成 1。一条指令的到期时刻大约是 33 毫秒。
       *     这颗核心在 await 期间一直留在 sequenceBusy 里。监督核把 sequenceBusy 看成
       *     「客程序正在执行」，于是停在 nativeWaitLatch，直到有系统调用写入保持位。
       *     睡在定时器里的客程序不会交调用，conPump、take 和 frameWake 都停。
       * (3) 多个真实消费者要分这条约线程时，由大约 1 毫秒的同步切片加上消息通道让出。
       *     那不是 16 或 33 毫秒的定时器。
       * (4) 真正可以睡的只有：键盘读已经排空、显示程序停在 frameWait、核心已经停机，
       *     以及下面 dwellUntil 里「没有其它真实消费者」的那一截。空转的 core() 不是工作。
       */
      function chargePace(core: MountedCore, count: number): Promise<void> {
        if (count <= 0) {
          return Promise.resolve();
        }
        core.paceIndex += count;
        /* 拍号只留作记账。超过安全整数就拨回起点，避免以后误把一个巨大的拍号再拿去乘。 */
        if (core.paceIndex > 1000000000) {
          core.paceOrigin = performance.now();
          core.paceIndex = 0;
        }
        return Promise.resolve();
      }

      /**
       * 这一次同步突发最多多少条。
       * 旧公式 floor(Hz × 1 毫秒 / 1000) 在 30 Hz 得到 0，于是返回 1，下一条再睡 1000/Hz。
       * 现在不论频率都给到 BurstCap。真正停下来的是大约 HostTickMs 毫秒的墙钟，
       * 或者另一个真实消费者该轮到了。时间片本身仍由 slice 指令限制，不在这里改掉。
       */
      function paceBudget(hertz: number): number {
        if (!Number.isFinite(hertz)) {
          return BurstCap;
        }
        return BurstCap;
      }

      /**
       * 让正在执行的核心停在下一条指令边界。
       * 停止原因是 1，寄存器和下一条都留着。已经停着的直接返回。
       * 不等它自己执行 yield。
       */
      function preempt(target: number, why: number): Promise<void> {
        const core = requireOrdinal(target);
        /* 926 只记是谁要求停。1 卸原生 2 划界 3 兼容进入 4 抄走 5 放回 6 装原生 7 装解释序列 8 卸指令 9 借核 10 接库 11 测量轮次。 */
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, target, 926, why);
        core.blockToken = null;
        if (!sequenceBusy.has(target)) {
          /* 没在取指，多半是系统调用的空转。上一条停机记录还在，这里不再盖掉。 */
          if (core.state === CoreStateRunning) {
            halt(target);
          }
          return Promise.resolve();
        }
        /* 空转可能正停在 waitSched 上。先置位再叫醒，微任务里才看得见抢占。 */
        /* 6 装原生映像，7 装解释序列。调用方和目标共用这一条 CPU 线程。
           目标若停在自己的宿主等待上，或者正在读盘期间那条不 dwell 的固件紧循环里，
           等它自己走到抢占检查，这次等待不会返回。装入改为切断正在跑的取指。 */
        if (why === 6 || why === 7) {
          return stopRunningForInstall(core);
        }
        core.preemptRequested = true;
        /* 突发还在核心线程里时，宿主布尔要等这一拍回来才被看见。共享字它现在就能读。 */
        if (core.burst !== null) {
          publishAbsorbPreempt(target);
        }
        return new Promise((resolve): void => {
          core.preemptResolve = resolve;
          /* The supervisor cannot take the next request while awaiting this
             core's stop. Recheck the boundary before svc without ever taking
             or overwriting another core's pending request. */
          interruptGateSender(target);
          if (core.native !== null && core.installed === null) releaseGateWait();
          else notifySched();
        });
      }

      /**
       * 装入把还在跑的目标核换掉。
       * 合作式抢占要等目标自己执行到检查点。监督核这次调用占着同一条线程，
       * 目标停在交换、写出或让出上时，那个检查点不会再到。
       * 这里把正在飞的宿主命令失败掉，并叫醒让出和闩，取指循环因此退出。
       * 退出之后才 resolve。调用方接着清寄存器、放上新映像。
       * 旧循环若在退出之后继续画，画面会盖住新内核，所以飞着的绘制队列一并丢掉。
       */
      function stopRunningForInstall(core: MountedCore): Promise<void> {
        core.installCut = true;
        core.preemptRequested = true;
        paintQueue.delete(mountedOrdinal(core));
        const stopped = new Promise<void>((resolve): void => {
          core.cutResolve = resolve;
        });
        rejectInstallFlight(core);
        pokeYield();
        const ordinal = mountedOrdinal(core);
        interruptGateSender(ordinal);
        if (ordinal === 0) {
          pokeFirmwareYield();
        }
        releaseGateWait();
        notifySched();
        return stopped.then((): void => {
          /* 旧取指已经离开 sequenceBusy。停机原因若留成让出，schedule 会把旧固件再拉起来。 */
          core.stopKind = 0;
          core.nativeArmed = false;
          core.resumeCursor = null;
          core.preemptRequested = false;
          paintQueue.delete(ordinal);
          if (core.state !== CoreStateHalted) {
            halt(ordinal);
          }
        });
      }

      /** 挂载表里这颗核心的编号。切断绘制队列时用。找不到就当 0，只影响队列键。 */
      function mountedOrdinal(core: MountedCore): number {
        for (const [ordinal, mounted] of cores) {
          if (mounted === core) {
            return ordinal;
          }
        }
        return 0;
      }

      /**
       * 把目标核上还没回来的宿主等待失败掉。
       * 成功回调若先跑，取指会接着画。失败用 InstallCut，循环把它当成换映像，不当成整机失败。
       */
      function rejectInstallFlight(core: MountedCore): void {
        const cut = new InstallCut();
        const pendingReject = core.pendingReject;
        core.pending = null;
        core.pendingReject = null;
        if (pendingReject !== null) {
          pendingReject(cut);
        }
        const spanReject = core.spanReject;
        core.span = null;
        core.spanReject = null;
        if (spanReject !== null) {
          spanReject(cut);
        }
        const depositReject = core.depositReject;
        core.deposited = null;
        core.depositReject = null;
        if (depositReject !== null) {
          depositReject(cut);
        }
        const fillReject = core.fillReject;
        core.fill = null;
        core.fillReject = null;
        if (fillReject !== null) {
          fillReject(cut);
        }
        const accessReject = core.accessReject;
        core.access = null;
        core.accessReject = null;
        if (accessReject !== null) {
          accessReject(cut);
        }
        /* 解释器的这一拍在核心线程里同步跑。不把这次等待失败掉，CPU 线程会一直等它返回。 */
        const burstReject = core.burstReject;
        core.burst = null;
        core.burstReject = null;
        if (burstReject !== null) {
          burstReject(cut);
        }
        const image = core.image;
        core.image = null;
        if (image !== null) {
          const zeros: bigint[] = [];
          for (let index = 0; index < RegisterCount; index += 1) {
            zeros.push(0n);
          }
          image(zeros);
        }
      }

      /** 旧取指退出时交还装入。没有人在等就只把切断标志清掉。 */
      function settleInstallCut(ordinal: number): void {
        const core = cores.get(ordinal);
        if (core === undefined) {
          return;
        }
        const resolve = core.cutResolve;
        core.cutResolve = null;
        core.installCut = false;
        if (resolve !== null) {
          resolve();
        }
      }

      /**
       * 测量轮次才把这次停边界记下来。
       * 取指循环和解释器的 consume 都会走到这里。自然停机只叫醒等待者，不经过这里。
       */
      function noteFetchPreempt(ordinal: number): void {
        if (preemptMeasuring.has(ordinal)) {
          preemptBoundary.add(ordinal);
        }
      }

      /**
       * 把刚停在指令边界的核心拉回去继续取指。
       * 解释序列从停下的下一条继续。原生快路径只把核心停住，停止原因仍是 0，
       * schedule 只认让出，所以先标成让出再从留下的位地址续跑。
       * 没有可续的程序，或调度没有拉起序列，返回 false。
       */
      function resumeAfterFetchPreempt(ordinal: number): boolean {
        const core = cores.get(ordinal);
        if (core === undefined || sequenceBusy.has(ordinal)) {
          return false;
        }
        const zap = core.installed !== null;
        const native = core.installed === null
          && core.native !== null
          && core.nativeCode !== null
          && core.nativeBase !== null
          && core.nativeReply === null;
        if (!zap && !native) {
          return false;
        }
        /* 已经是让出的不要改。快路径留下的 0 改成让出，schedule 才会续跑原生帧。 */
        if (native && core.stopKind !== StopReasonYielded) {
          core.stopKind = StopReasonYielded;
        }
        const previous = core.started;
        try {
          schedule(ordinal);
        } catch {
          /* 取指模块还没接上，或核心状态不允许再调度。这一轮不算发生过。 */
          return false;
        }
        return sequenceBusy.has(ordinal) || core.started !== previous;
      }

      /**
       * 对正在取指的那颗核做一次抢占，再把它恢复成继续取指。
       * 没在取指就返回 false：已经停着、停在系统调用或空转里的都不算一次抢占。
       * 停下来的如果不是指令边界，或者恢复没有把序列拉起来，也返回 false。
       * 这两种都不把墙钟交给抢占耗时，调用方也就不会把没发生的次数算进去。
       */
      export async function cycleRunningPreempt(ordinal: number): Promise<boolean> {
        /* (1) 与 preempt 同一判据：sequenceBusy 才是正在取指。先发抢占会把没在跑的核停掉。 */
        if (!Number.isInteger(ordinal) || !sequenceBusy.has(ordinal)) {
          return false;
        }
        const started = performance.now();
        preemptBoundary.delete(ordinal);
        preemptMeasuring.add(ordinal);
        try {
          /* (2) 11 只出现在追踪里，表示这一轮是测量，不是装入或换人。 */
          await preempt(ordinal, 11);
        } catch {
          /* 编号越界，或等待期间核心被卸下。没有发生的抢占不记。 */
          preemptMeasuring.delete(ordinal);
          preemptBoundary.delete(ordinal);
          return false;
        }
        preemptMeasuring.delete(ordinal);
        const stopped = preemptBoundary.delete(ordinal);
        if (!stopped) {
          return false;
        }
        /* (3) 耗时只量到指令边界。恢复失败就丢掉，不把这一次算进样本。 */
        const elapsed = performance.now() - started;
        if (!resumeAfterFetchPreempt(ordinal)) {
          return false;
        }
        notePreemptSample(elapsed);
        return true;
      }

      /**
       * 量「客核正在被吸收的突发里」从置上共享抢占字到离开运行态的墙钟。
       * 字只在这一拍已经交给核心线程之后置 1。没有抢占时，1 毫秒和 10 万条上限都不改短。
       * stopIfPreempted 仍看宿主上的 preemptRequested。核心线程看的是共享字，不是这个布尔。
       * 没停在指令边界、或这一拍不是统一 1 毫秒时间片下的客核突发，都不算进样本。
       */
      export async function collectAbsorbPreempt(sampleCount: number): Promise<{
        readonly ok: boolean;
        readonly gateClaim: false;
        readonly numericBarMet: boolean;
        readonly criteria: { readonly p99Ms: 1; readonly maxMs: 5; readonly minSamples: 256 };
        readonly requested: number;
        readonly n: number;
        readonly attempts: number;
        readonly p50Ms: number | null;
        readonly p99Ms: number | null;
        readonly maxMs: number | null;
        readonly minMs: number | null;
        readonly spanP50Ms: number | null;
        readonly spanP99Ms: number | null;
        readonly spanMaxMs: number | null;
        readonly executedP50: number | null;
        readonly hitInstructionCap: number;
        readonly hitTimeCheck: number;
        readonly skipped: { readonly notInBurst: number; readonly outsideStretch: number; readonly notStopped: number };
        readonly workload: {
          readonly guestOrdinal: number;
          readonly burstCap: number;
          readonly loop: string;
          readonly stretch: string;
        };
        readonly probe: readonly string[];
        readonly attribution: string;
        readonly loopError: string;
        readonly samples: readonly {
          readonly elapsedMs: number;
          readonly stopped: true;
          readonly leftRunning: true;
          readonly resumed: boolean;
          readonly burstAgeMs: number;
          readonly burstLimit: number;
          readonly burstExecuted: number;
          readonly guest: true;
        }[];
      }> {
        const criteria = { p99Ms: 1 as const, maxMs: 5 as const, minSamples: 256 as const };
        const emptySkip = { notInBurst: 0, outsideStretch: 0, notStopped: 0 };
        const probeNote = [
          "CpuRuntime.collectAbsorbPreempt 只在突发已经交给核心线程时用 Atomics 把共享抢占字置 1。",
          "核心线程每 128 条读这个字。字是 0 时仍跑满 1 毫秒时间片或 10 万条安全上限。宿主布尔不能代替这次读取。",
          "所有解释突发共用时间切片，不再有按引导或终端状态切换的条件条数预算。",
        ] as const;
        const workload = {
          guestOrdinal: 1,
          burstCap: BurstCap,
          loop: "128 条 add 加 jmp 回到这 128 条",
          stretch: "统一 1 毫秒时间片与 10 万条安全上限；共享字为 1 时在 128 条边界停下",
        };
        const failReport = (message: string, loopError = ""): {
          ok: false;
          gateClaim: false;
          numericBarMet: false;
          criteria: typeof criteria;
          requested: number;
          n: 0;
          attempts: 0;
          p50Ms: null;
          p99Ms: null;
          maxMs: null;
          minMs: null;
          spanP50Ms: null;
          spanP99Ms: null;
          spanMaxMs: null;
          executedP50: null;
          hitInstructionCap: 0;
          hitTimeCheck: 0;
          skipped: typeof emptySkip;
          workload: typeof workload;
          probe: typeof probeNote;
          attribution: string;
          loopError: string;
          samples: readonly [];
        } => ({
          ok: false,
          gateClaim: false,
          numericBarMet: false,
          criteria,
          requested: sampleCount,
          n: 0,
          attempts: 0,
          p50Ms: null,
          p99Ms: null,
          maxMs: null,
          minMs: null,
          spanP50Ms: null,
          spanP99Ms: null,
          spanMaxMs: null,
          executedP50: null,
          hitInstructionCap: 0,
          hitTimeCheck: 0,
          skipped: emptySkip,
          workload,
          probe: probeNote,
          attribution: message,
          loopError,
          samples: [],
        });
        /* 1024 次装不下这一轮要的一万次。上限放到一万，判定本身仍在下面的循环里。 */
        if (!Number.isInteger(sampleCount) || sampleCount < 256 || sampleCount > 10000) {
          return failReport("sample count must be 256 to 10000");
        }
        if (declaredCoreCount < 2) {
          return failReport("need two mounted cores");
        }
        const guestOrdinal = 1;
        if (sequenceBusy.has(0) || sequenceBusy.has(guestOrdinal)) {
          return failReport("core 0 or core 1 is already fetching");
        }
        const guest = requireOrdinal(guestOrdinal);
        if (guest.state !== CoreStateHalted) {
          return failReport("core 1 was not halted before the probe");
        }
        const lines = (text: readonly string[]): CpuInstruction[] => {
          const steps: CpuInstruction[] = [];
          for (const line of text) {
            const step = parseCpuInstruction(line);
            if (step === null) {
              fail(`probe line is empty: ${line}`);
            }
            steps.push(step);
          }
          return steps;
        };
        /* 0 号先成为监督核，再把 1 号划成客核。划界本身不改抢占检查点。 */
        try {
          await runSequence(0, lines([
            "gate",
            "place r1, 1",
            "place r2, 0",
            "place r3, 64",
            "bound r1, r2, r3",
            "halt",
          ]));
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : "supervisor setup failed";
          return failReport(message);
        }
        if (!requireOrdinal(guestOrdinal).guest) {
          return failReport("core 1 was not marked guest");
        }
        const loopLines = [
          "place r2, 1",
          "place r3, 1",
          "place r0, 3",
        ];
        for (let index = 0; index < 128; index += 1) {
          loopLines.push("add r4, r2, r3");
        }
        loopLines.push("jmp r0");
        const loopSteps = lines(loopLines);
        guest.installed = loopSteps;
        guest.resumeCursor = null;
        guest.stopKind = 0;
        guest.sliceQuota = 0;
        guest.sliceLeft = 0;
        /* 借计时器模拟外部事件；新调度不按计时器把突发压成固定条数，仍使用统一 1 毫秒时间片。 */
        const zap = zapCoreState(guestOrdinal);
        zap.range = null;
        zap.ipiPending = null;
        zap.timerIntervalMs = 10;
        zap.timerNextMs = performance.now() + 600000;
        zap.timerArmed = true;
        let loopError = "";
        const watchLoop = (): void => {
          const started = cores.get(guestOrdinal)?.started ?? null;
          if (started === null) {
            return;
          }
          void started.then(
            (): void => undefined,
            (error: unknown): void => {
              if (loopError.length === 0) {
                loopError = error instanceof Error ? error.message : "guest loop failed";
              }
            },
          );
        };
        absorbProbeArmed = true;
        const loopRun = runSequence(guestOrdinal, loopSteps);
        requireOrdinal(guestOrdinal).started = loopRun;
        watchLoop();
        void loopRun.then(
          (): void => undefined,
          (error: unknown): void => {
            if (loopError.length === 0) {
              loopError = error instanceof Error ? error.message : "guest loop failed";
            }
          },
        );
        interface Sample {
          readonly elapsedMs: number;
          readonly stopped: true;
          readonly leftRunning: true;
          readonly resumed: boolean;
          readonly burstAgeMs: number;
          readonly burstLimit: number;
          readonly burstExecuted: number;
          readonly guest: true;
        }
        const samples: Sample[] = [];
        let attempts = 0;
        let notInBurst = 0;
        let outsideStretch = 0;
        let notStopped = 0;
        /* 1024 次及以下仍是 30 秒。更多次数按每次 30 毫秒加墙钟，避免一万次在采满前被截断。这只是采集预算，不改抢占判定，也不改 1 毫秒和 10 万条上限。 */
        const deadline = performance.now() + (sampleCount <= 1024 ? 30000 : sampleCount * 30);
        try {
          while (samples.length < sampleCount && performance.now() < deadline) {
            attempts += 1;
            if (loopError.length > 0 && !sequenceBusy.has(guestOrdinal)) {
              break;
            }
            const core = requireOrdinal(guestOrdinal);
            if (!sequenceBusy.has(guestOrdinal) && core.installed !== null && core.state === CoreStateHalted && core.stopKind === StopReasonYielded) {
              if (resumeAfterFetchPreempt(guestOrdinal)) {
                watchLoop();
              }
            }
            const seeBy = performance.now() + 20;
            while ((core.burst === null || !sequenceBusy.has(guestOrdinal)) && performance.now() < seeBy) {
              await yieldHostTurn();
            }
            /* 落在这一拍的前 0.8 毫秒里。突发若先结束，这一次不算样本。 */
            const hold = performance.now() + Math.random() * 0.8;
            while (performance.now() < hold && core.burst !== null && sequenceBusy.has(guestOrdinal)) {
              await yieldHostTurn();
            }
            if (core.burst === null || !sequenceBusy.has(guestOrdinal)) {
              notInBurst += 1;
              await yieldHostTurn();
              continue;
            }
            const limit = absorbBurstLimit.get(guestOrdinal) ?? -1;
            const markedGuest = absorbBurstGuest.get(guestOrdinal) === true;
            if (!markedGuest || limit !== BurstCap) {
              outsideStretch += 1;
              await yieldHostTurn();
              continue;
            }
            const posted = absorbBurstAt.get(guestOrdinal) ?? performance.now();
            const age = performance.now() - posted;
            const started = performance.now();
            preemptBoundary.delete(guestOrdinal);
            preemptMeasuring.add(guestOrdinal);
            /* 上面已经确认 core.burst 还在。这时突发已经交给核心线程，才把共享字置 1。 */
            publishAbsorbPreempt(guestOrdinal);
            let resolved = true;
            try {
              await preempt(guestOrdinal, 11);
            } catch {
              resolved = false;
            }
            preemptMeasuring.delete(guestOrdinal);
            const stopped = preemptBoundary.delete(guestOrdinal);
            const elapsed = performance.now() - started;
            const leftRunning = core.state === CoreStateHalted;
            if (!resolved || !stopped || !leftRunning) {
              notStopped += 1;
              /* 这次没有形成指令边界上的停止。不把耗时写成 0。 */
              if (!sequenceBusy.has(guestOrdinal) && core.installed !== null && core.state === CoreStateHalted) {
                if (resumeAfterFetchPreempt(guestOrdinal)) {
                  watchLoop();
                }
              }
              await yieldHostTurn();
              continue;
            }
            const executed = absorbBurstExecuted.get(guestOrdinal) ?? -1;
            const resumed = resumeAfterFetchPreempt(guestOrdinal);
            if (resumed) {
              watchLoop();
            }
            samples.push({
              elapsedMs: elapsed,
              stopped: true,
              leftRunning: true,
              resumed,
              burstAgeMs: age,
              burstLimit: limit,
              burstExecuted: executed,
              guest: true,
            });
            if (!resumed) {
              break;
            }
          }
        } finally {
          absorbProbeArmed = false;
          const core = cores.get(guestOrdinal);
          if (core !== undefined && sequenceBusy.has(guestOrdinal)) {
            try {
              await preempt(guestOrdinal, 11);
            } catch {
              /* 收尾抢占失败时下面仍清掉装入，避免这颗核停在测量循环里。 */
            }
          }
          const armed = zapCores.get(guestOrdinal);
          if (armed !== undefined) {
            armed.timerArmed = false;
            armed.ipiPending = null;
          }
          if (core !== undefined) {
            core.installed = null;
            core.sliceQuota = 0;
            core.sliceLeft = 0;
          }
          syncAbsorbPreempt(guestOrdinal, false);
        }
        const rankOf = (sorted: readonly number[], fraction: number): number | null => {
          if (sorted.length < 1) {
            return null;
          }
          const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
          return sorted[index] ?? null;
        };
        const elapsedSorted = samples.map((sample) => sample.elapsedMs).sort((left, right) => left - right);
        const spanSorted = samples.map((sample) => sample.burstAgeMs + sample.elapsedMs).sort((left, right) => left - right);
        const executedSorted = samples.map((sample) => sample.burstExecuted).sort((left, right) => left - right);
        const p50Ms = rankOf(elapsedSorted, 0.5);
        const p99Ms = rankOf(elapsedSorted, 0.99);
        const maxMs = elapsedSorted.length > 0 ? (elapsedSorted[elapsedSorted.length - 1] ?? null) : null;
        const minMs = elapsedSorted.length > 0 ? (elapsedSorted[0] ?? null) : null;
        const spanP50Ms = rankOf(spanSorted, 0.5);
        const spanP99Ms = rankOf(spanSorted, 0.99);
        const spanMaxMs = spanSorted.length > 0 ? (spanSorted[spanSorted.length - 1] ?? null) : null;
        const executedP50 = rankOf(executedSorted, 0.5);
        const numericBarMet = samples.length >= 256
          && p99Ms !== null && p99Ms <= 1
          && maxMs !== null && maxMs <= 5;
        const capHits = samples.filter((sample) => sample.burstExecuted >= 100000).length;
        const earlyStops = samples.length - capHits;
        const msText = (value: number): string => value.toFixed(3);
        let attribution: string;
        if (samples.length < 256) {
          attribution = loopError.length > 0
            ? `真实停下的样本只有 ${String(samples.length)}，循环先失败了。`
            : `真实停下的样本只有 ${String(samples.length)}，没有把没发生的请求算成 0。`;
        } else {
          attribution = `collectAbsorbPreempt 在突发已经交给核心线程之后用 Atomics 把共享字置 1。核心线程每 128 条读一次，读到 1 就停。字是 0 时仍跑到 1 毫秒时间片或 10 万条安全上限。${String(capHits)} 次先到了 10 万条，${String(earlyStops)} 次在 10 万条之前返回。`;
          if (p50Ms !== null && p99Ms !== null && maxMs !== null) {
            attribution += ` p50 是 ${msText(p50Ms)} 毫秒，p99 是 ${msText(p99Ms)} 毫秒，最大值是 ${msText(maxMs)} 毫秒。`;
          }
          if (p99Ms !== null && p99Ms > 1) {
            attribution += " p99 大于 1 毫秒。";
          }
          if (maxMs !== null && maxMs > 5) {
            attribution += " 最大值大于 5 毫秒。";
          }
          if (p99Ms !== null && p99Ms <= 1 && maxMs !== null && maxMs <= 5) {
            attribution += " 这组数字落在 p99 ≤ 1 毫秒且最大值 ≤ 5 毫秒里。";
          }
          attribution += " 不是门禁通过。";
        }
        return {
          ok: samples.length >= 256,
          gateClaim: false,
          numericBarMet,
          criteria,
          requested: sampleCount,
          n: samples.length,
          attempts,
          p50Ms,
          p99Ms,
          maxMs,
          minMs,
          spanP50Ms,
          spanP99Ms,
          spanMaxMs,
          executedP50,
          hitInstructionCap: samples.filter((sample) => sample.burstExecuted >= 100000).length,
          hitTimeCheck: samples.filter((sample) => sample.burstExecuted < 100000).length,
          skipped: { notInBurst, outsideStretch, notStopped },
          workload,
          probe: probeNote,
          attribution,
          loopError,
          samples,
        };
      }

      interface GuestTimerProbeHooks {
        reset(ordinal: number): void;
        arm(ordinal: number, entryPc: bigint, stackTop: bigint): string;
        disarm(ordinal: number): void;
        stackTop(ordinal: number): bigint | null;
        trace(ordinal: number): {
          readonly calls: number;
          readonly last: string;
          readonly transitions: readonly string[];
          readonly counts: Readonly<Record<string, number>>;
        };
      }

      /** NativeCore 加载时接上。探针只通过它武装定时器，不直接改影子标志。 */
      let guestTimerProbeHooks: GuestTimerProbeHooks | null = null;

      export function bindGuestTimerProbe(hooks: GuestTimerProbeHooks): void {
        guestTimerProbeHooks = hooks;
      }

      /**
       * 一颗已经在取指的客核上走完半份影子。
       * 先让循环跑起来，再武装定时器，给出合法栈顶和入口。
       * maybeTimer 第一次到期只抄一半，下一次拒绝并记下 RSP，再下一次进入并返回。
       * 计数只来自这条注入。这里不调用 noteIrqReject，也不用 dwell 把窗口撑到 10 毫秒。
       * 观察到这条路径也不是 通过。
       */
      export async function collectPartialTimer(): Promise<{
        readonly observed: boolean;
        readonly gateClaim: false;
        readonly note: string;
        readonly stoppedAt: string;
        readonly guestOrdinal: number;
        readonly guest: boolean;
        readonly fetchingBeforeArm: boolean;
        readonly maybeTimerCallsBeforeArm: number;
        readonly entryPc: string;
        readonly stackTop: string;
        readonly arm: string;
        readonly ipiPending: boolean;
        readonly loopError: string;
        readonly elapsedMs: number;
        readonly directNoteIrqReject: false;
        readonly usedDwell: false;
        readonly timer: {
          readonly calls: number;
          readonly last: string;
          readonly transitions: readonly string[];
          readonly counts: Readonly<Record<string, number>>;
        };
        readonly irqStack: ReturnType<typeof irqStackWitness>;
        readonly rejectPartial: number;
        readonly enters: number;
        readonly returns: number;
        readonly canaryMiss: number;
        readonly canaryBefore: number;
        readonly partialRejectRsp: string;
        readonly partialEnterRsp: string;
        readonly partialRspSame: boolean;
        readonly threadSp: string;
        readonly threadSpAfter: string;
        readonly sampleCanarySame: boolean;
        readonly coreState: Record<string, unknown> | null;
      }> {
        const guestOrdinal = 1;
        const emptyTrace = {
          calls: 0,
          last: "",
          transitions: [] as readonly string[],
          counts: {} as Readonly<Record<string, number>>,
        };
        const timerReturnText = (site: string): string => {
          if (site === "disarmed") return "maybeTimer 在定时器未武装时返回";
          if (site === "refuse-partial") return "maybeTimer 在 refuseUnfinishedPtRegs 拒绝半份影子后返回";
          if (site === "within-1ms") return "maybeTimer 在 1 毫秒观察窗内返回";
          if (site === "reply-pending") return "maybeTimer 在系统调用回复未写回时返回";
          if (site === "frame-open") return "maybeTimer 在帧还开着时返回";
          if (site === "not-due") return "maybeTimer 在 timerNextNs 未到时返回";
          if (site === "no-capture") return "maybeTimer 在 captureShadow 为空时返回";
          if (site === "bad-entry-or-stack") return "maybeTimer 在入口或栈顶不合法时返回";
          if (site === "shadow-half") return "maybeTimer 在 beginPtRegsShadow 之后返回";
          if (site === "capture-failed") return "maybeTimer 在 captureShadow 失败时返回";
          if (site === "entered") return "maybeTimer 已进入处理函数，trap 返回没有记上";
          if (site.length === 0) return "maybeTimer 还没有被调用";
          return `maybeTimer 停在 ${site}`;
        };
        const hex = (value: bigint): string => `0x${value.toString(16)}`;
        const blankWitness = irqStackWitness();
        let stoppedAt = "";
        let guestMarked = false;
        let fetchingBeforeArm = false;
        let callsBeforeArm = 0;
        let entryPc = "";
        let stackTopText = "";
        let armStatus = "";
        let ipiPending = false;
        let loopError = "";
        let cleanupError = "";
        const canaryBefore = blankWitness.canaryMiss[guestOrdinal] ?? 0;
        let witness = blankWitness;
        let trace = emptyTrace;
        let coreState: Record<string, unknown> | null = null;
        const startedAt = performance.now();
        const hooks = guestTimerProbeHooks;
        let armed = false;
        const cleanup = async (): Promise<void> => {
          if (hooks !== null) {
            hooks.disarm(guestOrdinal);
          }
          if (sequenceBusy.has(guestOrdinal)) {
            await Promise.race([
              preempt(guestOrdinal, 11),
              new Promise<void>((resolve): void => {
                setTimeout(resolve, 1500);
              }),
            ]);
          }
          const core = cores.get(guestOrdinal);
          if (core?.state === CoreStateHalted && !sequenceBusy.has(guestOrdinal)) {
            clearInstalled(guestOrdinal);
            restoreMounted(guestOrdinal);
          }
          clearGate();
        };
        try {
          if (hooks === null) {
            stoppedAt = "maybeTimer 的武装入口还没有接上";
          } else if (declaredCoreCount < 2) {
            stoppedAt = "没有两颗已挂载的核心";
          } else if ((blankWitness.rejectPartial[guestOrdinal] ?? 0) !== 0
            || (blankWitness.enters[guestOrdinal] ?? 0) !== 0
            || (blankWitness.returns[guestOrdinal] ?? 0) !== 0) {
            stoppedAt = "这颗核上已经有拒绝或进入，这次不把旧次数当成注入";
          } else if (sequenceBusy.has(0) || sequenceBusy.has(guestOrdinal)) {
            stoppedAt = "核心 0 或 1 已经在取指";
          } else if (requireOrdinal(guestOrdinal).state !== CoreStateHalted) {
            stoppedAt = "核心 1 在探针前不是停止";
          } else {
            const gateSteps: CpuInstruction[] = [];
            for (const line of ["gate", "halt"]) {
              const step = parseCpuInstruction(line);
              if (step === null) {
                throw new Error(`probe line is empty: ${line}`);
              }
              gateSteps.push(step);
            }
            await runSequence(0, gateSteps);
            for (let line = 0; line < 32; line += 1) {
              CpuIrqRoot.Hardware.Cpu.lowerCpuIrqLine(line);
            }
            ipiPending = nativeIpiPeek(guestOrdinal) !== null;
            const code = new Uint8Array([0xeb, 0xfe, 0x0f, 0x3f, 0x22, 0x00, 0xf4]);
            const symbol = "timerTrapEntry";
            const image = new Uint8Array(12 + code.length + 4 + 1 + symbol.length + 4 + 8);
            image[0] = 0x5a;
            image[1] = 0x4e;
            image[2] = 0x42;
            image[3] = 0x31;
            image[4] = 1;
            image[8] = code.length;
            image.set(code, 12);
            let cursor = 12 + code.length;
            image[cursor] = 1;
            cursor += 4;
            image[cursor] = symbol.length;
            cursor += 1;
            for (let index = 0; index < symbol.length; index += 1) {
              image[cursor + index] = symbol.charCodeAt(index);
            }
            cursor += symbol.length;
            image[cursor] = 2;
            cursor += 4;
            await nativeInstallTestImage(0, BigInt(guestOrdinal), image);
            guestMarked = requireOrdinal(guestOrdinal).guest;
            hooks.reset(guestOrdinal);
            let runError = "";
            const watch = (): void => {
              const started = cores.get(guestOrdinal)?.started ?? null;
              if (started === null) {
                return;
              }
              void started.then(
                (): void => undefined,
                (error: unknown): void => {
                  if (runError.length === 0) {
                    runError = error instanceof Error ? error.message : "guest loop failed";
                  }
                },
              );
            };
            schedule(guestOrdinal);
            watch();
            for (let spin = 0; spin < 8 && hooks.trace(guestOrdinal).calls < 1; spin += 1) {
              await yieldHostTurn();
            }
            const before = hooks.trace(guestOrdinal);
            callsBeforeArm = before.calls;
            fetchingBeforeArm = sequenceBusy.has(guestOrdinal) && callsBeforeArm >= 1;
            loopError = runError;
            if (!fetchingBeforeArm) {
              stoppedAt = loopError.length > 0
                ? `客核没有进入取指循环。${loopError}`
                : "客核没有进入取指循环，maybeTimer 还没有被调用";
            } else {
              const top = hooks.stackTop(guestOrdinal);
              const entry = nativeTimerEntry(guestOrdinal);
              if (top === null || entry === 0n) {
                stoppedAt = top === null ? "没有合法的 timer 栈顶" : "timer 入口是 0";
                entryPc = hex(entry);
              } else {
                entryPc = hex(entry);
                stackTopText = hex(top);
                armStatus = hooks.arm(guestOrdinal, entry, top);
                armed = armStatus === "armed";
                if (!armed) {
                  stoppedAt = `武装定时器失败：${armStatus}`;
                }
              }
            }
            if (armed) {
              const deadline = performance.now() + 2000;
              let sawReturn = false;
              while (performance.now() < deadline) {
                await yieldHostTurn();
                loopError = runError;
                const live = irqStackWitness();
                const returned = (live.returns[guestOrdinal] ?? 0) >= 1;
                const rejected = (live.rejectPartial[guestOrdinal] ?? 0) >= 1;
                if (returned && rejected) {
                  sawReturn = true;
                  break;
                }
                if (!sequenceBusy.has(guestOrdinal)) {
                  break;
                }
              }
              loopError = runError;
              if (!sawReturn && stoppedAt.length === 0) {
                const last = hooks.trace(guestOrdinal).last;
                stoppedAt = loopError.length > 0
                  ? `${timerReturnText(last)}。${loopError}`
                  : timerReturnText(last);
              }
            }
            coreState = debugCoreState(guestOrdinal);
          }
        } catch (error: unknown) {
          if (stoppedAt.length === 0) {
            stoppedAt = error instanceof Error ? error.message : "probe failed";
          }
          loopError = stoppedAt;
        } finally {
          try {
            witness = irqStackWitness();
            if (hooks !== null) {
              trace = hooks.trace(guestOrdinal);
            }
            await cleanup();
          } catch (error: unknown) {
            cleanupError = error instanceof Error ? error.message : "probe cleanup failed";
          }
        }
        const rejectPartial = witness.rejectPartial[guestOrdinal] ?? 0;
        const enters = witness.enters[guestOrdinal] ?? 0;
        const returns = witness.returns[guestOrdinal] ?? 0;
        const canaryMiss = witness.canaryMiss[guestOrdinal] ?? 0;
        const partialRejectRsp = witness.partialRejectRsp[guestOrdinal] ?? "";
        const partialEnterRsp = witness.partialEnterRsp[guestOrdinal] ?? "";
        const partialRspSame = witness.partialRspSame[guestOrdinal] === true;
        let threadSp = "";
        let threadSpAfter = "";
        let sampleCanarySame = false;
        for (const sample of witness.samples) {
          if (sample.cpu === guestOrdinal) {
            threadSp = sample.threadSp;
            threadSpAfter = sample.threadSpAfter;
            sampleCanarySame = sample.canarySame;
          }
        }
        const stackSame = threadSp.length > 0 && threadSp === threadSpAfter && sampleCanarySame;
        const observed = fetchingBeforeArm
          && guestMarked
          && armStatus === "armed"
          && (trace.counts["shadow-half"] ?? 0) >= 1
          && (trace.counts["refuse-partial"] ?? 0) >= 1
          && (trace.counts["entered"] ?? 0) >= 1
          && rejectPartial >= 1
          && enters >= 1
          && returns >= 1
          && canaryMiss === canaryBefore
          && partialRspSame
          && partialRejectRsp.length > 0
          && stackSame
          && loopError.length === 0;
        if (observed) {
          stoppedAt = "";
        } else if (stoppedAt.length === 0) {
          const extra = loopError.length > 0 ? loopError : cleanupError;
          stoppedAt = extra.length > 0
            ? `${timerReturnText(trace.last)}。${extra}`
            : timerReturnText(trace.last);
        }
        const note = observed
          ? "不是 通过。客核已经在取指，定时器由运行时武装。maybeTimer 先留下半份影子，下一次拒绝并记下 RSP，再下一次进入并返回。返回后的线程栈与进入前相同，canaryMiss 没有增加。"
          : `不是 通过。${stoppedAt}`;
        return {
          observed,
          gateClaim: false,
          note,
          stoppedAt,
          guestOrdinal,
          guest: guestMarked,
          fetchingBeforeArm,
          maybeTimerCallsBeforeArm: callsBeforeArm,
          entryPc,
          stackTop: stackTopText,
          arm: armStatus,
          ipiPending,
          loopError,
          elapsedMs: performance.now() - startedAt,
          directNoteIrqReject: false,
          usedDwell: false,
          timer: trace,
          irqStack: witness,
          rejectPartial,
          enters,
          returns,
          canaryMiss,
          canaryBefore,
          partialRejectRsp,
          partialEnterRsp,
          partialRspSame,
          threadSp,
          threadSpAfter,
          sampleCanarySame,
          coreState,
        };
      }

      /**
       * 量「客核先停在让出上，再被 schedule 拉起来，直到核心线程真的执行了下一条」的墙钟。
       * 请求之前必须是停止、没在取指、停止原因是让出。已经在跑的不调度，也不记成样本。
       * 突发回报的执行条数不到 1，或墙钟没盖上，记进 notWoken，不写 0。
       * 不改没有抢占时的 1 毫秒上限，也不改每 128 条读共享抢占字。
       */
      export async function collectWakeLatency(sampleCount: number): Promise<{
        readonly ok: boolean;
        readonly gateClaim: false;
        readonly numericBarMet: boolean;
        readonly criteria: { readonly p99Ms: 2; readonly minSamples: 256 };
        readonly requested: number;
        readonly n: number;
        readonly attempts: number;
        readonly p50: number | null;
        readonly p99: number | null;
        readonly max: number | null;
        readonly notWoken: number;
        readonly alreadyRunning: number;
        readonly notWaiting: number;
        readonly unit: "ms";
        readonly workload: {
          readonly guestOrdinal: number;
          readonly resumeAt: number;
          readonly loop: string;
        };
        readonly attribution: string;
        readonly loopError: string;
        readonly samples: readonly {
          readonly elapsedMs: number;
          readonly wasWaiting: true;
          readonly enteredRunning: true;
          readonly executed: number;
          readonly guest: true;
        }[];
      }> {
        const criteria = { p99Ms: 2 as const, minSamples: 256 as const };
        const yieldIndex = 3;
        const resumeAt = yieldIndex + 1;
        const workload = {
          guestOrdinal: 1,
          resumeAt,
          loop: "让出，醒来后做一条 add，再 jmp 回到让出",
        };
        const failReport = (message: string, loopError = ""): {
          ok: false;
          gateClaim: false;
          numericBarMet: false;
          criteria: typeof criteria;
          requested: number;
          n: 0;
          attempts: 0;
          p50: null;
          p99: null;
          max: null;
          notWoken: 0;
          alreadyRunning: 0;
          notWaiting: 0;
          unit: "ms";
          workload: typeof workload;
          attribution: string;
          loopError: string;
          samples: readonly [];
        } => ({
          ok: false,
          gateClaim: false,
          numericBarMet: false,
          criteria,
          requested: sampleCount,
          n: 0,
          attempts: 0,
          p50: null,
          p99: null,
          max: null,
          notWoken: 0,
          alreadyRunning: 0,
          notWaiting: 0,
          unit: "ms",
          workload,
          attribution: message,
          loopError,
          samples: [],
        });
        if (!Number.isInteger(sampleCount) || sampleCount < 256 || sampleCount > 1024) {
          return failReport("sample count must be 256 to 1024");
        }
        if (declaredCoreCount < 2) {
          return failReport("need two mounted cores");
        }
        const guestOrdinal = 1;
        if (sequenceBusy.has(0) || sequenceBusy.has(guestOrdinal)) {
          return failReport("core 0 or core 1 is already fetching");
        }
        const guest = requireOrdinal(guestOrdinal);
        if (guest.state !== CoreStateHalted) {
          return failReport("core 1 was not halted before the probe");
        }
        const lines = (text: readonly string[]): CpuInstruction[] => {
          const steps: CpuInstruction[] = [];
          for (const line of text) {
            const step = parseCpuInstruction(line);
            if (step === null) {
              fail(`probe line is empty: ${line}`);
            }
            steps.push(step);
          }
          return steps;
        };
        const readyToWake = (): boolean => {
          const core = cores.get(guestOrdinal);
          if (core === undefined) {
            return false;
          }
          /* 四条一起看：停着、没在取指、原因是让出、下一条是让出后面的 add。缺一条就不是这次要的等待。 */
          return core.state === CoreStateHalted
            && !sequenceBusy.has(guestOrdinal)
            && core.stopKind === StopReasonYielded
            && core.resumeCursor === resumeAt
            && core.installed !== null
            && core.guest;
        };
        try {
          await runSequence(0, lines([
            "gate",
            "place r1, 1",
            "place r2, 0",
            "place r3, 64",
            "bound r1, r2, r3",
            "halt",
          ]));
        } catch (error: unknown) {
          clearGate();
          const message = error instanceof Error ? error.message : "supervisor setup failed";
          return failReport(message);
        }
        if (!requireOrdinal(guestOrdinal).guest) {
          clearGate();
          return failReport("core 1 was not marked guest");
        }
        const loopLines = [
          "place r2, 1",
          "place r3, 1",
          `place r0, ${String(yieldIndex)}`,
          "yield",
          "add r4, r2, r3",
          "jmp r0",
        ];
        const loopSteps = lines(loopLines);
        guest.installed = loopSteps;
        guest.resumeCursor = null;
        guest.stopKind = 0;
        guest.sliceQuota = 0;
        guest.sliceLeft = 0;
        let loopError = "";
        const loopRun = runSequence(guestOrdinal, loopSteps);
        requireOrdinal(guestOrdinal).started = loopRun;
        void loopRun.then(
          (): void => undefined,
          (error: unknown): void => {
            if (loopError.length === 0) {
              loopError = error instanceof Error ? error.message : "guest yield failed";
            }
          },
        );
        const setupLimit = performance.now() + 5000;
        while (sequenceBusy.has(guestOrdinal) && performance.now() < setupLimit) {
          await yieldHostTurn();
        }
        const setupFailure = readyToWake()
          ? ""
          : (loopError.length > 0 ? loopError : "guest did not park on yield");
        interface Sample {
          readonly elapsedMs: number;
          readonly wasWaiting: true;
          readonly enteredRunning: true;
          readonly executed: number;
          readonly guest: true;
        }
        const samples: Sample[] = [];
        let attempts = 0;
        let notWoken = 0;
        let alreadyRunning = 0;
        let notWaiting = 0;
        const deadline = performance.now() + 30000;
        try {
          while (setupFailure.length === 0 && samples.length < sampleCount && performance.now() < deadline) {
            attempts += 1;
            if (loopError.length > 0 && !sequenceBusy.has(guestOrdinal) && !readyToWake()) {
              break;
            }
            const core = requireOrdinal(guestOrdinal);
            if (sequenceBusy.has(guestOrdinal) || core.state === CoreStateRunning) {
              /* 还在跑。这一次不是唤醒，不记样本，也不写成 0。 */
              alreadyRunning += 1;
              await yieldHostTurn();
              continue;
            }
            if (!readyToWake()) {
              notWaiting += 1;
              await yieldHostTurn();
              continue;
            }
            const watch = {
              ordinal: guestOrdinal,
              requestedAt: performance.now(),
              enteredAt: null as number | null,
              executed: 0,
            };
            wakeProbeWatch = watch;
            let started: Promise<void> | null = null;
            try {
              /* 到这里核心仍停在让出上。schedule 才是这次唤醒请求。 */
              schedule(guestOrdinal);
              started = requireOrdinal(guestOrdinal).started;
            } catch (error: unknown) {
              if (wakeProbeWatch === watch) {
                wakeProbeWatch = null;
              }
              if (loopError.length === 0) {
                loopError = error instanceof Error ? error.message : "wake request failed";
              }
              notWoken += 1;
              await yieldHostTurn();
              continue;
            }
            if (started !== null) {
              void started.then(
                (): void => undefined,
                (error: unknown): void => {
                  if (loopError.length === 0) {
                    loopError = error instanceof Error ? error.message : "guest wake failed";
                  }
                },
              );
            }
            const limitAt = performance.now() + 100;
            while (performance.now() < limitAt) {
              const entered = watch.enteredAt !== null;
              const busy = sequenceBusy.has(guestOrdinal);
              if (entered && !busy) {
                break;
              }
              if (!entered && !busy) {
                break;
              }
              await yieldHostTurn();
            }
            const enteredAt = watch.enteredAt;
            const executed = watch.executed;
            if (wakeProbeWatch === watch) {
              wakeProbeWatch = null;
            }
            /* 没盖上墙钟，或核心线程没执行指令：这次没醒成运行。不把耗时写成 0。 */
            if (enteredAt === null || executed < 1 || !Number.isFinite(enteredAt)) {
              notWoken += 1;
              if (sequenceBusy.has(guestOrdinal)) {
                try {
                  await preempt(guestOrdinal, 11);
                } catch {
                  /* 收不回来就结束，剩下的次数不补 0。 */
                  break;
                }
              }
              await yieldHostTurn();
              continue;
            }
            const elapsed = enteredAt - watch.requestedAt;
            if (!Number.isFinite(elapsed) || elapsed < 0) {
              notWoken += 1;
              continue;
            }
            samples.push({
              elapsedMs: elapsed,
              wasWaiting: true,
              enteredRunning: true,
              executed,
              guest: true,
            });
          }
        } finally {
          wakeProbeWatch = null;
          clearGate();
          const core = cores.get(guestOrdinal);
          if (core !== undefined && sequenceBusy.has(guestOrdinal)) {
            try {
              await preempt(guestOrdinal, 11);
            } catch {
              /* 收尾抢占失败时下面仍清掉装入，避免这颗核停在测量循环里。 */
            }
          }
          if (core?.state === CoreStateHalted && !sequenceBusy.has(guestOrdinal)) {
            try {
              clearInstalled(guestOrdinal);
            } catch {
              core.installed = null;
              core.sliceQuota = 0;
              core.sliceLeft = 0;
            }
          } else if (core !== undefined) {
            core.installed = null;
            core.sliceQuota = 0;
            core.sliceLeft = 0;
          }
        }
        const rankOf = (sorted: readonly number[], fraction: number): number | null => {
          if (sorted.length < 1) {
            return null;
          }
          const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
          return sorted[index] ?? null;
        };
        const elapsedSorted = samples.map((sample) => sample.elapsedMs).sort((left, right) => left - right);
        const p50 = rankOf(elapsedSorted, 0.5);
        const p99 = rankOf(elapsedSorted, 0.99);
        const max = elapsedSorted.length > 0 ? (elapsedSorted[elapsedSorted.length - 1] ?? null) : null;
        const numericBarMet = samples.length >= 256 && p99 !== null && p99 <= 2;
        const msText = (value: number): string => value.toFixed(3);
        let attribution: string;
        if (setupFailure.length > 0 && samples.length < 256) {
          attribution = `${setupFailure}。真实跑起来的样本只有 ${String(samples.length)}。没醒来的 ${String(notWoken)} 次没有写成 0。`;
        } else if (samples.length < 256) {
          attribution = loopError.length > 0
            ? `真实跑起来的样本只有 ${String(samples.length)}，循环先失败了。没醒来的 ${String(notWoken)} 次没有写成 0。`
            : `真实跑起来的样本只有 ${String(samples.length)}。没醒来的 ${String(notWoken)} 次没有写成 0。`;
        } else {
          attribution = "客核先停在 yield 上，停止且没在取指。唤醒请求是 schedule。墙钟停在核心线程回报这一拍至少执行了一条、并且当时状态是正在跑的时刻。";
          if (p50 !== null && p99 !== null && max !== null) {
            attribution += ` p50 是 ${msText(p50)} 毫秒，p99 是 ${msText(p99)} 毫秒，最大值是 ${msText(max)} 毫秒。`;
          }
          if (p99 !== null && p99 > 2) {
            attribution += " p99 大于 2 毫秒。";
          }
          if (p99 !== null && p99 <= 2) {
            attribution += " 这组数字落在 p99 ≤ 2 毫秒里。";
          }
          attribution += " 不是门禁通过。";
        }
        return {
          ok: samples.length >= 256,
          gateClaim: false,
          numericBarMet,
          criteria,
          requested: sampleCount,
          n: samples.length,
          attempts,
          p50,
          p99,
          max,
          notWoken,
          alreadyRunning,
          notWaiting,
          unit: "ms",
          workload,
          attribution,
          loopError,
          samples,
        };
      }

      /**
       * 抢占请求到了就停在这条。
       * 停机原因和下一个执行点先落稳；等待抢占的监督核由 runSequence 的
       * finally 在 sequenceBusy 清掉、回复落完后再叫醒，避免它抢在同一条
       * 序列收尾前读到半截寄存器或仍标记忙碌的核心。否则它看见核心仍忙。
       */
      function stopIfPreempted(ordinal: number, cursor: number): boolean {
        const core = requireOrdinal(ordinal);
        if (!core.preemptRequested) {
          return false;
        }
        noteFetchPreempt(ordinal);
        core.preemptRequested = false;
        syncAbsorbPreempt(ordinal, false);
        noteStop(ordinal, StopReasonYielded, cursor, instructionOp(ordinal, cursor), "");
        park(ordinal, cursor, 1);
        sequenceBusy.delete(ordinal);
        return true;
      }

      /**
       * 把一条命令交给执行中的核心，并等待它回答。
       * 送出之前先记下这一拍。不再按 Hz 把线程睡住，下一条指令马上交给核心。
       */
      function beginCommand(
        ordinal: number,
        message: Record<string, unknown>,
      ): Promise<CpuCommandResult> {
        const core = requireOrdinal(ordinal);
        /* 装入已经切断这颗核。不要再把命令送进工作者，否则旧固件的绘制会在换映像之后落地。 */
        if (core.installCut) {
          return Promise.reject(new InstallCut());
        }
        if (core.state !== CoreStateRunning) {
          fail("core is not running");
        }
        if (core.pending !== null) {
          fail("core still has a command in flight");
        }
        /* 中断已经置上时不再把这次端口命令送出去。调用方回到取指循环，从最近的空转继续。 */
        if (gateOrdinal === ordinal && supervisorBreakArmed()) {
          return Promise.resolve({ IsStore: false, Value: 0n });
        }
        const traceParent = traceParentOf(ordinal);
        return waitPace(core).then((): Promise<CpuCommandResult> => {
          return new Promise((resolve, reject): void => {
            core.pending = resolve;
            core.pendingReject = reject;
            publishCpuQuery();
            if (traceParent !== 0) {
              message["trace"] = traceParent;
            }
            core.port.postMessage(message);
            if (gateOrdinal !== ordinal) {
              return;
            }
            /* 这次等待还在飞。Ctrl+C 写进共享字后立刻交回，不必等端口应答。 */
            const drop = (): void => {
              if (core.pending !== resolve) {
                return;
              }
              core.pending = null;
              core.pendingReject = null;
              resolve({ IsStore: false, Value: 0n });
            };
            supervisorBreakWaiters.push(drop);
            if (supervisorBreakArmed()) {
              drop();
              return;
            }
            if (supervisorBreakView === null || typeof Atomics.waitAsync !== "function") {
              return;
            }
            const watched = Atomics.waitAsync(supervisorBreakView, 0, 0);
            if (!watched.async) {
              if (Atomics.load(supervisorBreakView, 0) !== 0) {
                drop();
              }
              return;
            }
            void watched.value.then((): void => {
              drop();
            });
          });
        });
      }

      /**
       * 读出一个核心已经记下的指标。
       * 0 是当前 Hz，1 是已完成命令条数。别的取值失败，不改记录。
       */
      export function metric(ordinal: number, kind: number): bigint {
        const core = requireOrdinal(ordinal);
        if (kind === MetricHertz) {
          return BigInt(core.Hertz);
        }
        if (kind === MetricExecuted) {
          return BigInt(core.Executed);
        }
        fail("unknown core metric");
      }

      function requireRegister(register: number): void {
        if (!Number.isInteger(register) || register < 0 || register >= RegisterCount) {
          fail("register is outside 0 to 7");
        }
      }

      /** 这条出核心指令读哪些寄存器、写哪些寄存器。不能并批的指令返回空。 */
      function effectMasks(step: CpuInstruction): { readonly read: number; readonly write: number } | null {
        if (step.Op === "load") {
          return { read: 0, write: registerBit(step.Register) };
        }
        if (step.Op === "store") {
          return { read: registerBit(step.Register), write: 0 };
        }
        if (step.Op === "ldi") {
          return { read: registerBit(step.Address), write: registerBit(step.Register) };
        }
        if (step.Op === "sti") {
          return { read: registerBit(step.Address) | registerBit(step.Register), write: 0 };
        }
        if (step.Op === "query") {
          return { read: registerBit(step.Seat) | registerBit(step.Field) | registerBit(step.Index), write: registerBit(step.Register) };
        }
        if (step.Op === "inbox") {
          return { read: 0, write: registerBit(step.Found) | registerBit(step.Value) };
        }
        if (step.Op === "xchg") {
          return { read: registerBit(step.Port) | registerBit(step.Direction) | registerBit(step.Data), write: registerBit(step.Data) };
        }
        if (step.Op === "fill") {
          return { read: registerBit(step.Port) | registerBit(step.Address) | registerBit(step.Count), write: registerBit(step.Destination) };
        }
        if (step.Op === "carry") {
          return {
            read: registerBit(step.Port) | registerBit(step.Handle) | registerBit(step.Offset) | registerBit(step.Address) | registerBit(step.Count),
            write: registerBit(step.Destination),
          };
        }
        if (step.Op === "offer") {
          return {
            read: registerBit(step.Port) | registerBit(step.Request) | registerBit(step.Length) | registerBit(step.Reply) | registerBit(step.Limit),
            write: registerBit(step.Destination),
          };
        }
        if (step.Op === "port.state") {
          return { read: registerBit(step.Port), write: registerBit(step.Destination) };
        }
        if (step.Op === "port.char") {
          return { read: registerBit(step.Port) | registerBit(step.Offset), write: registerBit(step.Destination) };
        }
        if (step.Op === "port.byte") {
          return { read: registerBit(step.Port) | registerBit(step.Field) | registerBit(step.Offset), write: registerBit(step.Destination) };
        }
        return null;
      }

      function registerBit(register: number): number {
        if (!Number.isInteger(register) || register < 0 || register >= RegisterCount) {
          return 0;
        }
        return 1 << register;
      }

      /** 立即数访存的操作码和范围。对不上就留给原来的单条路径，失败语句不变。 */
      function outboundReady(ordinal: number, step: CpuInstruction): boolean {
        if (step.Op === "load" || step.Op === "store") {
          if (!memoryReady(step.Op, step.Opcode)) {
            return false;
          }
          return boundOk(ordinal, step.Address, accessBits(step.Opcode));
        }
        if (step.Op === "ldi" || step.Op === "sti") {
          return memoryReady(step.Op, step.Opcode);
        }
        return true;
      }

      function memoryReady(op: "load" | "store" | "ldi" | "sti", opcode: number): boolean {
        const memoryOpcode = toMemoryOpcode(opcode);
        if (memoryOpcode === null) {
          return false;
        }
        const reading = memoryOpcodeDirection(memoryOpcode) === ChannelDirectionRead;
        if (op === "load" || op === "ldi") {
          return reading;
        }
        return !reading;
      }

      /**
       * 原生取指用的窗口判断，规则与 withinBound 相同。
       * 读到窗口外时调用方把这一条判失败，不能靠抛错中断整机。
       */
      export function nativeBitAllowed(ordinal: number, address: bigint, bits: number): boolean {
        return boundOk(ordinal, address, bits);
      }

      /**
       * 这颗核心的窗口盖住全部位址，逐条比较不会失败。
       * 监督核就是这样。取指时跳过这次比较，少造一次大整数。
       */
      export function nativeBoundFree(ordinal: number): boolean {
        if (gateOrdinal === ordinal) {
          return true;
        }
        return requireOrdinal(ordinal).boundLength < 0n;
      }

      /** 与 withinBound 相同，但不抛出。越界的那一条留在批外面。 */
      /** 兼容任务可以访问尾区（含页 0 的陷入帧）。页 0 只放行宿主侧的帧读写跨度；
          用户指令碰页 0 由 compatUserOfBit 单独拒掉，不靠这道窗口判断。 */
      function compatTailOk(ordinal: number, address: bigint, bits: number): boolean {
        if (!compatOwners.has(ordinal) || bits < 1) {
          return false;
        }
        const low = BigInt(MapEndBits);
        const high = BigInt(MapEndBits) + BigInt(CompatSpaceBytes) * 8n;
        return address >= low && address + BigInt(bits) <= high;
      }

      function boundOk(ordinal: number, address: bigint, bits: number): boolean {
        if (gateOrdinal === ordinal) {
          return true;
        }
        if (bits >= 1 && address >= SmpLockBaseBitBig && address + BigInt(bits) <= SmpLockLimitBitBig) {
          return true;
        }
        /* TrapCtl 是机器保留页，放在编译器映像窗口之后、核心窗口之内。
           监督核的 timer 处理函数和宿主都必须能读写它，不能受客程序 bound 限制。 */
        if (ordinal === Machine.ResidentCore) {
          const trapLow = BringupLayout.TrapCtlBaseBits;
          const trapHigh = trapLow + BringupLayout.TrapCtlTotalBytes * 8n;
          if (bits >= 1 && address >= trapLow && address + BigInt(bits) <= trapHigh) {
            return true;
          }
        }
        if (compatTailOk(ordinal, address, bits)) {
          return true;
        }
        const core = requireOrdinal(ordinal);
        if (core.boundLength < 0n) {
          return true;
        }
        if (address >= SmpSharedPageBits && address + BigInt(bits) <= SmpSharedPageEndBits) {
          return true;
        }
        if (bits < 1 || address < core.boundOrigin || address + BigInt(bits) > core.boundOrigin + core.boundLength) {
          return false;
        }
        return true;
      }

      /**
       * 从 cursor 起连续能并批的条数。
       * 后一条若读前一条写入的寄存器，就停在它前面。停机、让出和调度不在这张表里。
       */
      function gatherAccess(ordinal: number, steps: readonly CpuInstruction[], cursor: number, cap: number): number {
        const guest = requireOrdinal(ordinal).guest;
        let written = 0;
        let count = 0;
        while (count < cap && cursor + count < steps.length) {
          const step = steps[cursor + count];
          if (step === undefined) {
            break;
          }
          if (guest && guestBlocked(step.Op)) {
            break;
          }
          const effect = effectMasks(step);
          if (effect === null || !outboundReady(ordinal, step)) {
            break;
          }
          if ((effect.read & written) !== 0) {
            break;
          }
          written |= effect.write;
          count += 1;
        }
        return count;
      }

      /** 这一拍里出核心访问还能占多少条。时间片剩下的更少时，以时间片为准。 */
      function accessAllowance(ordinal: number, room: number, spent: number): number {
        let cap = room - spent;
        if (cap < 1) {
          cap = 1;
        }
        const core = requireOrdinal(ordinal);
        if (core.sliceQuota > 0 && core.sliceLeft < cap) {
          cap = core.sliceLeft;
        }
        if (cap < 1) {
          return 0;
        }
        return cap;
      }

      /**
       * 把一段出核心访问交给核心一次做完。
       * 不在这里另记节拍。调用方按实际完成条数走原来的 chargePace。
       */
      function runAccess(ordinal: number, cursor: number, count: number): Promise<AccessOutcome> {
        const core = requireOrdinal(ordinal);
        if (core.state !== CoreStateRunning) {
          fail("core is not running");
        }
        if (core.pending !== null || core.burst !== null || core.access !== null) {
          fail("core still has a command in flight");
        }
        core.faultIndex = null;
        return new Promise((resolve, reject): void => {
          core.access = resolve;
          core.accessReject = reject;
          publishCpuQuery();
          core.port.postMessage({
            kind: "access",
            cursor,
            count,
            checkBound: gateOrdinal !== ordinal,
          });
        });
      }

      /** 批里失败时换成原来的语句。已完成条数由调用方先计入。 */
      function raiseAccessFault(hostFault: string, message: string): never {
        if (hostFault === "bound") {
          fail(message.length > 0 ? `bound access is outside the window at ${message}` : "bound access is outside the window");
        }
        if (hostFault === "fill-align") {
          fail("fill address is not aligned");
        }
        if (hostFault === "fill-length") {
          fail("fill length is out of range");
        }
        if (hostFault === "carry-align") {
          fail("carry address is not aligned");
        }
        if (hostFault === "carry-length") {
          fail("carry length is out of range");
        }
        if (hostFault === "offer-align") {
          fail("offer address is not aligned");
        }
        if (hostFault === "offer-length") {
          fail("offer length is out of range");
        }
        if (hostFault === "guest") {
          fail("privileged instruction");
        }
        throw new Error(message.length > 0 ? message : `${runtimePrefix} core execution failed`);
      }

      function localOp(op: string): boolean {
        return op === "place" || op === "add" || op === "eq" || op === "sub" || op === "udiv" || op === "umod" || op === "mul" || op === "div" || op === "mod" || op === "and" || op === "or" || op === "xor" || op === "shl" || op === "shr" || op === "lt" || op === "le" || op === "gt" || op === "ge" || op === "not" || op === "itof" || op === "fadd" || op === "fsub" || op === "fmul" || op === "fdiv" || op === "fpow" || op === "fmod" || op === "feq" || op === "jz" || op === "jnz" || op === "jmp" || op === "ret" || op === "link" || op === "call";
      }

      /**
       * 把从 cursor 开始、只改寄存器的一段交给核心一次做完。
       * 不写回寄存器的显卡命令也由核心排成一队一次送出。
       * 碰到访存、端口、要回编号的显卡命令或停机就停在那一条，由调用方单独送出。
       */
      function runBurst(
        ordinal: number,
        cursor: number,
        steps: readonly CpuInstruction[] | null,
        limit: number,
        inject: { readonly register: number; readonly value: bigint } | null = null,
        programKey: string | null = null,
      ): Promise<{ readonly cursor: number; readonly executed: number }> {
        const core = requireOrdinal(ordinal);
        if (core.state !== CoreStateRunning) {
          fail("core is not running");
        }
        if (core.pending !== null || core.burst !== null) {
          fail("core still has a command in flight");
        }
        core.faultIndex = null;
        return new Promise((resolve, reject): void => {
          /* 探针只记这一拍的墙钟和上限。开关关上时不写表，停不停仍由原来的突发决定。 */
          if (absorbProbeArmed) {
            absorbBurstAt.set(ordinal, performance.now());
            absorbBurstLimit.set(ordinal, limit);
            absorbBurstGuest.set(ordinal, core.guest);
          }
          core.burst = (next, executed): void => {
            if (absorbProbeArmed) {
              absorbBurstExecuted.set(ordinal, executed);
            }
            /* 唤醒探针只盖第一次「停着的核被 schedule 拉起来之后，核心线程真的执行了指令」。
               已经在跑的核不会走到这里的新一次突发。执行条数是 0 时不盖，避免把没跑起来写成有样本。 */
            const wakeWatch = wakeProbeWatch;
            if (
              wakeWatch !== null
              && wakeWatch.ordinal === ordinal
              && wakeWatch.enteredAt === null
              && executed > 0
              && core.state === CoreStateRunning
              && sequenceBusy.has(ordinal)
            ) {
              wakeWatch.enteredAt = performance.now();
              wakeWatch.executed = executed;
            }
            resolve({ cursor: next, executed });
          };
          core.burstReject = reject;
          publishCpuQuery();
          /* 先按这一拍开始时的宿主标志写共享字，再把突发交出去。
             已经在跑的那一拍不会走到这里。置 1 发生在交出去之后。 */
          syncAbsorbPreempt(ordinal, core.preemptRequested);
          sendProgram(core.port, {
            kind: "burst",
            cursor,
            limit,
            boundOrigin: core.boundOrigin,
            boundLength: core.boundLength,
            guest: core.guest,
            trace: traceParentOf(ordinal),
            ...(inject === null ? {} : { inject }),
          }, steps, programKey);
        });
      }

      /** 把整数写入该核心的一个寄存器。不访问存储。 */
      export function place(ordinal: number, register: number, data: bigint): Promise<CpuCommandResult> {
        requireRegister(register);
        return beginCommand(ordinal, { kind: "place", register, data });
      }

      /**
       * 目的寄存器等于左、右寄存器的精确和。
       * 三个编号都先检查，再交给核心。核心先读后写。
       */
      export function add(
        ordinal: number,
        destination: number,
        left: number,
        right: number,
      ): Promise<CpuCommandResult> {
        requireRegister(destination);
        requireRegister(left);
        requireRegister(right);
        return beginCommand(ordinal, { kind: "add", destination, left, right });
      }

      /**
       * 把一条双寄存器运算交给核心。
       * 乘法、带符号除法、位运算和二进制 64 浮点都走这里。
       */
      export function binary(
        ordinal: number,
        kind: "mul" | "div" | "mod" | "and" | "or" | "xor" | "shl" | "shr" | "fadd" | "fsub" | "fmul" | "fdiv" | "fpow" | "fmod" | "lt" | "le" | "gt" | "ge" | "feq",
        destination: number,
        left: number,
        right: number,
      ): Promise<CpuCommandResult> {
        requireRegister(destination);
        requireRegister(left);
        requireRegister(right);
        return beginCommand(ordinal, { kind, destination, left, right });
      }

      /** 读访存的结果写入寄存器。写操作码在这里就被拒绝。 */
      export function load(
        ordinal: number,
        opcode: number,
        address: bigint,
        register: number,
      ): Promise<CpuCommandResult> {
        requireRegister(register);
        const memoryOpcode = toMemoryOpcode(opcode);
        if (memoryOpcode === null || memoryOpcodeDirection(memoryOpcode) !== ChannelDirectionRead) {
          fail("load only accepts a read opcode");
        }
        const bits = accessBits(opcode);
        const access = zirq1MmioRead(address, bits, requireOrdinal(ordinal).guest);
        if (access.hit) {
          if (!access.ok) {
            fail(`MMIO load rejected: ${access.code}`);
          }
          return place(ordinal, register, access.value).then((): CpuCommandResult => ({
            IsStore: false,
            Value: access.value,
          }));
        }
        withinBound(ordinal, address, bits);
        return beginCommand(ordinal, { kind: "load", opcode, address, register });
      }

      /** 把寄存器里的整数写进存储。读操作码在这里就被拒绝。 */
      export async function store(
        ordinal: number,
        opcode: number,
        address: bigint,
        register: number,
      ): Promise<CpuCommandResult> {
        requireRegister(register);
        const memoryOpcode = toMemoryOpcode(opcode);
        if (memoryOpcode === null || memoryOpcodeDirection(memoryOpcode) === ChannelDirectionRead) {
          fail("store only accepts a write opcode");
        }
        const bits = accessBits(opcode);
        if (!zirq1MmioRange(address, bits)) {
          withinBound(ordinal, address, bits);
          const stored = await beginCommand(ordinal, { kind: "store", opcode, address, register });
          /* 别的核心写下的共享固件字。核心 0 若还留着早先的 0，紧循环会一直看不见。 */
          if (ordinal !== 0 && (address === 5952n || address === 4096n)) {
            const firmware = cores.get(0);
            if (firmware !== undefined) {
              firmware.port.postMessage({ kind: "forget-shared", address });
            }
            if (address === 5952n) {
              pokeFirmwareYield();
            }
          }
          return stored;
        }
        const data = await peekRegister(ordinal, register);
        const access = zirq1MmioWrite(address, bits, data, requireOrdinal(ordinal).guest);
        if (!access.ok) {
          fail(`MMIO store rejected: ${access.code}`);
        }
        requireOrdinal(ordinal).Executed += 1;
        return { IsStore: true, Value: 0n };
      }

      /** 把一条显卡命令交给核心。核心读寄存器后送给主板，主板再交给显卡。 */
      export function gpu(ordinal: number, message: Record<string, unknown>): Promise<CpuCommandResult> {
        const gpuOp = message["gpuOp"];
        const code = gpuOp === "compose" ? 1 : gpuOp === "present" ? 2 : 0;
        const commands = message["commands"];
        const commandCount = Array.isArray(commands) ? commands.length : 0;
        const parent = traceParentOf(ordinal);
        const span = code === 0 ? 0 : traceSpanBegin(TraceOp.Gpu, TraceLayer.Host, ordinal, parent, code, commandCount);
        try {
          const pending = beginCommand(ordinal, message);
          if (span === 0) {
            return pending;
          }
          return pending.finally((): void => {
            traceSpanEnd(TraceOp.GpuEnd, TraceLayer.Host, ordinal, span, code, commandCount);
          });
        } catch (error: unknown) {
          if (span !== 0) {
            traceSpanEnd(TraceOp.GpuEnd, TraceLayer.Host, ordinal, span, code, commandCount);
          }
          throw error;
        }
      }

      /** 显卡整数参数的范围与核心读寄存器时相同。越界就失败，不把命令送出。 */
      function gpuInteger(value: bigint): number {
        if (value < -16777216n || value > 0xffffffffn) {
          fail("GPU command integer is out of range");
        }
        return Number(value);
      }

      function refuseGpu(ordinal: number): void {
        if (requireOrdinal(ordinal).guest) {
          fail("privileged instruction");
        }
      }

      /** 监督核先攒下的绘制。呈现时一次送出。打开字体面不进这队，它要回编号。 */
      const paintQueue = new Map<number, Record<string, unknown>[]>();

      /**
       * 下一次加速命令要附带的字形标量，按核心隔离。
       * 监督核在自己的缓冲里抄完再调用加速，避免每行字符串都先把数据窗刷到主板上。
       * 只活到紧接在该核心上的那一次 FontDraw，别的核心取自己的槽，不能拿走这里的字节。
       */
      const stagedFont = new Map<number, Uint8Array>();

      /** 把刚从本核心缓冲抄出的标量交给该核心下一次画字符串；null 清掉旧暂存。 */
      export function stageNativeFont(ordinal: number, bytes: Uint8Array | null): void {
        if (bytes === null) {
          stagedFont.delete(ordinal);
          return;
        }
        stagedFont.set(ordinal, bytes);
      }

      function takeStagedFont(ordinal: number): Uint8Array | null {
        const held = stagedFont.get(ordinal) ?? null;
        stagedFont.delete(ordinal);
        return held;
      }

      function queuePaint(ordinal: number, item: Record<string, unknown>): void {
        const queued = paintQueue.get(ordinal) ?? [];
        queued.push(item);
        paintQueue.set(ordinal, queued);
      }

      function takePaintQueue(ordinal: number): Record<string, unknown>[] {
        const queued = paintQueue.get(ordinal) ?? [];
        paintQueue.delete(ordinal);
        return queued;
      }

      /** 把攒下的矩形一次送进显卡。没有则直接返回。 */
      function flushPaintQueue(ordinal: number): Promise<void> {
        const queued = takePaintQueue(ordinal);
        if (queued.length === 0) {
          return Promise.resolve();
        }
        return gpu(ordinal, { kind: "gpu", gpuOp: "batch", resolved: true, commands: queued }).then((): void => undefined);
      }

      /**
       * 交出当前画面。
       * 值已经不在 ZAP 寄存器里，所以这条不经寄存器编号。客核心失败时命令不会送出。
       * 监督核前面攒下的矩形和字形跟这一次呈现走同一条消息。
       * 先单独送一队再呈现的话，每个键都要多等一次显卡往返。
       * 这条在显卡接受该帧时返回。画面副本由主板在返回之后交到页面。
       */
      async function presentHost(ordinal: number): Promise<void> {
        const queued = takePaintQueue(ordinal);
        const message: Record<string, unknown> = { kind: "gpu", gpuOp: "present", resolved: true };
        if (queued.length > 0) {
          message["commands"] = queued;
        }
        await gpu(ordinal, message);
        if (ordinal === 2) {
          noteTerminalLive();
        }
      }

      export async function nativePresent(ordinal: number): Promise<void> {
        refuseGpu(ordinal);
        await presentHost(ordinal);
      }

      /**
       * 画一个封闭点阵字形。五个整数是坐标、码位和两种颜色。
       * 核心不再从 ZAP 寄存器里读，直接把这些整数送给显卡。
       */
      export async function nativeCharacter(
        ordinal: number,
        x: bigint,
        y: bigint,
        code: bigint,
        foreground: bigint,
        background: bigint,
      ): Promise<void> {
        refuseGpu(ordinal);
        await gpu(ordinal, {
          kind: "gpu",
          gpuOp: "character",
          resolved: true,
          x: gpuInteger(x),
          y: gpuInteger(y),
          code: gpuInteger(code),
          foreground: gpuInteger(foreground),
          background: gpuInteger(background),
        });
      }

      /**
       * 做一步固定功能绘制。
       * 操作码是整数。四个参数是二进制 64 的位型。结果写回调用方的原生寄存器。
       */
      async function accelHost(
        ordinal: number,
        operation: bigint,
        a: bigint,
        b: bigint,
        c: bigint,
        d: bigint,
      ): Promise<bigint> {
        const numericOp = Number(operation);
        if (numericOp === 44 || numericOp === 45) {
          const decoded = new DataView(new ArrayBuffer(8));
          const asInt = (bits: bigint): number | null => {
            decoded.setBigInt64(0, BigInt.asIntN(64, bits), true);
            const value = decoded.getFloat64(0, true);
            if (!Number.isSafeInteger(value)) {
              return null;
            }
            return value;
          };
          const dstBit = asInt(a);
          const firstBit = asInt(b);
          let secondBit: number | null = null;
          let packed: number | null;
          if (numericOp === 44) {
            secondBit = asInt(c);
            packed = asInt(d);
          } else {
            packed = asInt(c);
          }
          if (
            dstBit === null || firstBit === null || packed === null
            || dstBit < 0 || firstBit < 0 || dstBit % 8 !== 0 || firstBit % 8 !== 0
            || (numericOp === 44 && (secondBit === null || secondBit < 0 || secondBit % 8 !== 0))
            || packed < 4
          ) {
            fail("compute arguments are invalid");
          }
          const count = Math.floor(packed / 4);
          const opArg = packed - count * 4;
          if (!Number.isSafeInteger(count) || count < 1 || count > 4194304 || opArg < 0 || opArg > 3) {
            fail("compute arguments are invalid");
          }
          const byteLength = count * 4;
          const firstBytes = await nativeReadSpan(ordinal, BigInt(firstBit), byteLength);
          if (firstBytes.length !== byteLength) {
            fail("compute input read was short");
          }
          let combined: Uint8Array;
          if (numericOp === 44) {
            const secondBytes = await nativeReadSpan(ordinal, BigInt(secondBit ?? 0), byteLength);
            if (secondBytes.length !== byteLength) {
              fail("compute input read was short");
            }
            combined = new Uint8Array(byteLength * 2);
            combined.set(firstBytes, 0);
            combined.set(secondBytes, byteLength);
          } else {
            combined = firstBytes;
          }
          await flushPaintQueue(ordinal);
          const outcomeBytes = numericOp === 44 ? byteLength : 4;
          await gpu(ordinal, {
            kind: "gpu",
            gpuOp: "accel",
            resolved: true,
            register: 0,
            operation,
            a,
            b,
            c,
            d,
            bytes: combined,
            computeDst: dstBit,
            computeBytes: outcomeBytes,
          });
          nativeForgetRange(ordinal, BigInt(dstBit), outcomeBytes);
          return BigInt(outcomeBytes);
        }
        if (numericOp === 46 || numericOp === 47 || numericOp === 48 || numericOp === 49) {
          const decoded = new DataView(new ArrayBuffer(8));
          const asInt = (bits: bigint): number | null => {
            decoded.setBigInt64(0, BigInt.asIntN(64, bits), true);
            const value = decoded.getFloat64(0, true);
            if (!Number.isSafeInteger(value)) {
              return null;
            }
            return value;
          };
          let bytes: Uint8Array | undefined;
          if (numericOp === 46) {
            const address = asInt(a);
            const width = asInt(b);
            const height = asInt(c);
            const textureId = asInt(d);
            if (
              address === null || width === null || height === null || textureId === null
              || address < 0 || address % 8 !== 0
              || width < 1 || height < 1 || width > FrameEdgeMax || height > FrameEdgeMax
              || textureId < 0 || textureId > 1048576
            ) {
              fail("texture upload arguments are invalid");
            }
            const pixels = width * height;
            if (!Number.isSafeInteger(pixels) || pixels > FramePixelMaxCount) {
              fail("texture upload size is invalid");
            }
            const byteLength = pixels * 4;
            if (!Number.isSafeInteger(byteLength) || BigInt(address) + BigInt(byteLength) * 8n > BigInt(Machine.LineBits)) {
              fail("texture upload size is invalid");
            }
            bytes = await nativeReadSpan(ordinal, BigInt(address), byteLength);
            if (bytes.length !== byteLength) {
              fail("texture upload input read was short");
            }
          } else if (numericOp === 47) {
            const verticesBit = asInt(a);
            const indicesBit = asInt(b);
            const packed = asInt(c);
            const textureId = asInt(d);
            if (
              verticesBit === null || indicesBit === null || packed === null || textureId === null
              || verticesBit < 0 || indicesBit < 0 || verticesBit % 8 !== 0 || indicesBit % 8 !== 0
              || textureId < 0 || textureId > 1048576 || packed < 1
            ) {
              fail("triangle arguments are invalid");
            }
            const vertexCount = packed % 1048576;
            const indexCount = Math.floor(packed / 1048576);
            if (
              vertexCount < 1 || vertexCount > 1048576
              || indexCount < 3 || indexCount > 1048576 || indexCount % 3 !== 0
            ) {
              fail("triangle counts are invalid");
            }
            const vertexBytes = vertexCount * 24;
            const indexBytes = indexCount * 4;
            const vertices = await nativeReadSpan(ordinal, BigInt(verticesBit), vertexBytes);
            const indices = await nativeReadSpan(ordinal, BigInt(indicesBit), indexBytes);
            if (vertices.length !== vertexBytes || indices.length !== indexBytes) {
              fail("triangle input read was short");
            }
            bytes = new Uint8Array(vertexBytes + indexBytes);
            bytes.set(vertices, 0);
            bytes.set(indices, vertexBytes);
          } else if (numericOp === 49) {
            const verticesBit = asInt(a);
            const indicesBit = asInt(b);
            const packed = asInt(c);
            const packedInstances = asInt(d);
            if (
              verticesBit === null || indicesBit === null || packed === null || packedInstances === null
              || verticesBit < 0 || indicesBit < 0 || verticesBit % 8 !== 0 || indicesBit % 8 !== 0
              || packed < 1 || packedInstances < 1048576
            ) {
              fail("instance draw arguments are invalid");
            }
            const vertexCount = packed % 1048576;
            const indexCount = Math.floor(packed / 1048576);
            const instanceCount = Math.floor(packedInstances / 1048576);
            const textureId = packedInstances % 1048576;
            if (
              vertexCount < 1 || vertexCount > 1048576
              || indexCount < 3 || indexCount > 1048576 || indexCount % 3 !== 0
              || instanceCount < 1 || instanceCount > 1048576 || textureId < 0 || textureId >= 1048576
            ) {
              fail("instance draw counts are invalid");
            }
            const vertexBytes = vertexCount * 24;
            const indexBytes = indexCount * 4;
            const instanceBytes = instanceCount * 24;
            const vertices = await nativeReadSpan(ordinal, BigInt(verticesBit), vertexBytes);
            const indices = await nativeReadSpan(ordinal, BigInt(indicesBit), indexBytes);
            const instances = await nativeReadSpan(
              ordinal,
              BigInt(indicesBit) + BigInt(indexBytes) * 8n,
              instanceBytes,
            );
            if (vertices.length !== vertexBytes || indices.length !== indexBytes || instances.length !== instanceBytes) {
              fail("instance draw input read was short");
            }
            bytes = new Uint8Array(vertexBytes + indexBytes + instanceBytes);
            bytes.set(vertices, 0);
            bytes.set(indices, vertexBytes);
            bytes.set(instances, vertexBytes + indexBytes);
          }
          await flushPaintQueue(ordinal);
          const message: Record<string, unknown> = {
            kind: "gpu",
            gpuOp: "accel",
            resolved: true,
            register: 0,
            operation,
            a,
            b,
            c,
            d,
          };
          if (bytes !== undefined) {
            message["bytes"] = bytes;
          }
          const result = await gpu(ordinal, message);
          return result.Value;
        }
        /* 字形标量只属于紧接在该核心上的 FontDraw；其它加速命令不能消费或丢弃它。 */
        let staged = operation === 42n ? takeStagedFont(ordinal) : null;
        /* 原生字体面直接按位地址读文件，字节按实际长度分块取回；参数不合法时交给显卡拒绝。 */
        if (operation === 40n && staged === null) {
          const decodedFont = new DataView(new ArrayBuffer(8));
          const fontInt = (bits: bigint): number | null => {
            decodedFont.setBigInt64(0, BigInt.asIntN(64, bits), true);
            const value = decodedFont.getFloat64(0, true);
            if (!Number.isSafeInteger(value)) {
              return null;
            }
            return value;
          };
          const address = fontInt(a);
          const length = fontInt(b);
          const ppem = fontInt(c);
          if (
            address !== null
            && length !== null
            && ppem !== null
            && address >= 0
            && address % 8 === 0
            && length >= 1
            && ppem >= 1
            && ppem <= 256
            && BigInt(address) + BigInt(length) * 8n <= BigInt(Machine.LineBits)
          ) {
            staged = await nativeReadSpan(ordinal, BigInt(address), length);
          }
        }
        /*
         * 监督核和固件的矩形、字形都先攒着，呈现时一次送进显卡。
         * 固件设置页每个字都单独往返时，一帧要几十上百次消息，画面要等 5 到 20 秒。
         * 打开字体面要马上回编号，不能进这队。
         * 监督核画字符串时，标量已经抄在 staged 里，队列带着这些字节，显卡不必再读线性位元。
         * 缓冲里缺标量时先读回八位组再入队，不把这一行单独送进显卡。
         */
        /* Frame/GenTexture/FontFace 有可观察返回值，不能混进无返回的绘制队列。 */
        const queueablePaint = operation !== 29n && operation !== 38n && operation !== 39n && operation !== 40n;
        if (ordinal === 0 && queueablePaint) {
          queuePaint(ordinal, {
            gpuOp: "accel",
            operation: Number(operation),
            a,
            b,
            c,
            d,
          });
          return 0n;
        }
        if (ordinal === 2 && queueablePaint && (operation !== 42n || staged !== null)) {
          const item: Record<string, unknown> = {
            gpuOp: "accel",
            operation: Number(operation),
            a,
            b,
            c,
            d,
          };
          if (operation === 42n && staged !== null) {
            item["bytes"] = staged;
          }
          queuePaint(ordinal, item);
          return 0n;
        }
        /*
         * 这一行有的标量已经不在本核心缓冲里。先按位地址读回八位组，再和矩形排进同一队。
         * 交给显卡去抄的话，会把前面攒下的矩形先送出去，每个键都要多等一次显卡往返。
         * 打开字体面不走这里，它要马上拿编号。
         */
        if (ordinal === 2 && operation === 42n) {
          const decoded = new DataView(new ArrayBuffer(8));
          const asInt = (bits: bigint): number | null => {
            decoded.setBigInt64(0, BigInt.asIntN(64, bits), true);
            const value = decoded.getFloat64(0, true);
            if (!Number.isSafeInteger(value)) {
              return null;
            }
            return value;
          };
          const address = asInt(a);
          const glyphs = asInt(b);
          if (
            address !== null
            && glyphs !== null
            && address >= 0
            && address % 8 === 0
            && glyphs > 0
            && glyphs <= Math.floor(Number.MAX_SAFE_INTEGER / 4)
            && BigInt(address) + BigInt(glyphs) * 32n <= BigInt(Machine.LineBits)
          ) {
            const bytes = await nativeReadSpan(ordinal, BigInt(address), glyphs * 4);
            if (bytes.length === glyphs * 4) {
              queuePaint(ordinal, {
                gpuOp: "accel",
                operation: Number(operation),
                a,
                b,
                c,
                d,
                bytes: bytes.slice(),
              });
              return 0n;
            }
          }
        }
        await flushPaintQueue(ordinal);
        const message: Record<string, unknown> = {
          kind: "gpu",
          gpuOp: "accel",
          resolved: true,
          register: 0,
          operation,
          a,
          b,
          c,
          d,
        };
        /* 字体面的文件字节已经从映射抄出。不附在这条命令上，显卡只能拒绝，终端就没有字形。 */
        if (operation === 40n && staged !== null) {
          message["bytes"] = staged;
        }
        const result = await gpu(ordinal, message);
        return result.Value;
      }

      export async function nativeAccel(
        ordinal: number,
        operation: bigint,
        a: bigint,
        b: bigint,
        c: bigint,
        d: bigint,
      ): Promise<bigint> {
        refuseGpu(ordinal);
        return await accelHost(ordinal, operation, a, b, c, d);
      }

      /** 读回借走的 ZAP 寄存器。不占一拍。 */
      async function borrowRegister(ordinal: number, slot: number): Promise<bigint> {
        return peekRegister(ordinal, slot);
      }

      async function restoreBorrowed(ordinal: number, saved: readonly bigint[]): Promise<void> {
        /* 8 个寄存器一次写完。逐个 place 的话，每次 NAS 请求收尾要 8 次宿主往返。 */
        const list: number[] = [];
        const values: bigint[] = [];
        for (let index = 0; index < saved.length; index += 1) {
          const value = saved[index];
          if (value !== undefined) {
            list.push(index);
            values.push(value);
          }
        }
        if (list.length > 0) {
          await placeMany(ordinal, list, values);
        }
      }

      /** 交换扩展口的 8 个八位组。结果是换回来的那个字。 */
      async function exchangeHost(ordinal: number, port: bigint, direction: bigint, data: bigint): Promise<bigint> {
        const result = await beginCommand(ordinal, {
          kind: "host",
          resolved: true,
          op: "xchg",
          port,
          direction,
          data,
        });
        return result.Value;
      }

      export async function nativeExchange(ordinal: number, port: bigint, direction: bigint, data: bigint): Promise<bigint> {
        refuseGuest(ordinal, "xchg");
        return await exchangeHost(ordinal, port, direction, data);
      }

      async function carryHost(
        ordinal: number,
        port: bigint,
        handle: bigint,
        offset: bigint,
        address: bigint,
        count: bigint,
      ): Promise<bigint> {
        if (address < 0n || address % 8n !== 0n) {
          fail("carry address is not aligned");
        }
        if (count < 0n || count > 268435456n) {
          fail("carry length is out of range");
        }
        if (count > 0n) {
          withinBound(ordinal, address, Number(count) * 8);
        }
        const portNumber = nativeHostNumber(port);
        const handleNumber = nativeHostNumber(handle);
        const offsetNumber = nativeHostOffset(offset);
        if (portNumber === null || handleNumber === null || offsetNumber === null) {
          fail("fill command is incomplete");
        }
        const direct = nativeDirectHost(
          ordinal,
          { kind: "carry", port: portNumber, handle: handleNumber, offset: offsetNumber, address, count: Number(count) },
          "a handle read failed",
        );
        if (direct !== null) {
          return direct;
        }
        const result = await beginCommand(ordinal, {
          kind: "host",
          resolved: true,
          op: "carry",
          port,
          handle,
          offset,
          address,
          count,
        });
        return result.Value;
      }

      export async function nativeCarry(
        ordinal: number,
        port: bigint,
        handle: bigint,
        offset: bigint,
        address: bigint,
        count: bigint,
      ): Promise<bigint> {
        refuseGuest(ordinal, "carry");
        return await carryHost(ordinal, port, handle, offset, address, count);
      }

      async function offerHost(
        ordinal: number,
        port: bigint,
        request: bigint,
        length: bigint,
        reply: bigint,
        limit: bigint,
      ): Promise<bigint> {
        if (request < 0n || request % 8n !== 0n || reply < 0n || reply % 8n !== 0n) {
          fail("offer address is not aligned");
        }
        if (length < 0n || length > 268435456n || limit < 0n || limit > 268435456n) {
          fail("offer length is out of range");
        }
        if (length > 0n) {
          withinBound(ordinal, request, Number(length) * 8);
        }
        if (limit > 0n) {
          withinBound(ordinal, reply, Number(limit) * 8);
        }
        const portNumber = nativeHostNumber(port);
        if (portNumber === null) {
          fail("offer command is incomplete");
        }
        const direct = nativeDirectHost(
          ordinal,
          {
            kind: "offer",
            port: portNumber,
            request,
            length: Number(length),
            reply,
            limit: Number(limit),
          },
          "an offer failed",
        );
        if (direct !== null) {
          return direct;
        }
        const result = await beginCommand(ordinal, {
          kind: "host",
          resolved: true,
          op: "offer",
          port,
          request,
          length,
          reply,
          limit,
        });
        return result.Value;
      }

      export async function nativeOffer(
        ordinal: number,
        port: bigint,
        request: bigint,
        length: bigint,
        reply: bigint,
        limit: bigint,
      ): Promise<bigint> {
        refuseGuest(ordinal, "offer");
        return await offerHost(ordinal, port, request, length, reply, limit);
      }

      async function fillHost(ordinal: number, port: bigint, address: bigint, count: bigint): Promise<bigint> {
        if (address < 0n || address % 8n !== 0n) {
          fail("fill address is not aligned");
        }
        if (count < 0n || count > 268435456n) {
          fail("fill length is out of range");
        }
        if (count > 0n) {
          withinBound(ordinal, address, Number(count) * 8);
        }
        const portNumber = nativeHostNumber(port);
        if (portNumber === null) {
          fail("carry command is incomplete");
        }
        const direct = nativeDirectHost(
          ordinal,
          { kind: "fill", port: portNumber, address, count: Number(count) },
          "this port cannot carry",
        );
        if (direct !== null) {
          return direct;
        }
        const result = await beginCommand(ordinal, {
          kind: "host",
          resolved: true,
          op: "fill",
          port,
          address,
          count,
        });
        return result.Value;
      }

      export async function nativeFill(ordinal: number, port: bigint, address: bigint, count: bigint): Promise<bigint> {
        refuseGuest(ordinal, "fill");
        return await fillHost(ordinal, port, address, count);
      }

      async function portStateHost(ordinal: number, port: bigint): Promise<bigint> {
        const portNumber = nativeHostNumber(port);
        if (portNumber === null) {
          fail("port state command is incomplete");
        }
        const direct = nativeDirectHost(ordinal, { kind: "port-state", port: portNumber }, "port state failed");
        if (direct !== null) {
          return direct;
        }
        const result = await beginCommand(ordinal, {
          kind: "host",
          resolved: true,
          op: "port-state",
          port,
        });
        return result.Value;
      }

      export async function nativePortState(ordinal: number, port: bigint): Promise<bigint> {
        refuseGuest(ordinal, "port.state");
        return await portStateHost(ordinal, port);
      }

      async function portCharHost(ordinal: number, port: bigint, offset: bigint): Promise<bigint> {
        const portNumber = nativeHostNumber(port);
        const offsetNumber = nativeHostNumber(offset);
        if (portNumber === null || offsetNumber === null) {
          fail("device id command is incomplete");
        }
        const direct = nativeDirectHost(
          ordinal,
          { kind: "port-char", port: portNumber, offset: offsetNumber },
          "device id read failed",
        );
        if (direct !== null) {
          return direct;
        }
        const result = await beginCommand(ordinal, {
          kind: "host",
          resolved: true,
          op: "port-char",
          port,
          offset,
        });
        return result.Value;
      }

      export async function nativePortChar(ordinal: number, port: bigint, offset: bigint): Promise<bigint> {
        refuseGuest(ordinal, "port.char");
        return await portCharHost(ordinal, port, offset);
      }

      export async function nativePortByte(ordinal: number, port: bigint, field: bigint, offset: bigint): Promise<bigint> {
        refuseGuest(ordinal, "port.byte");
        const portNumber = nativeHostNumber(port);
        const fieldNumber = nativeHostNumber(field);
        const offsetNumber = nativeHostNumber(offset);
        if (portNumber === null || fieldNumber === null || offsetNumber === null) {
          fail("device field command is incomplete");
        }
        const direct = nativeDirectHost(
          ordinal,
          { kind: "port-byte", port: portNumber, field: fieldNumber, offset: offsetNumber },
          "device field read failed",
        );
        if (direct !== null) {
          return direct;
        }
        const result = await beginCommand(ordinal, {
          kind: "host",
          resolved: true,
          op: "port-byte",
          port,
          field,
          offset,
        });
        return result.Value;
      }

      export async function nativeMap(ordinal: number, port: bigint, handle: bigint, length: bigint): Promise<bigint> {
        refuseGuest(ordinal, "mmap");
        const saved = await readRegisters(ordinal);
        try {
          await place(ordinal, 1, port);
          await place(ordinal, 2, handle);
          await place(ordinal, 3, length);
          await beginCommand(ordinal, { kind: "mmap", destination: 0, port: 1, handle: 2, length: 3 });
          return await borrowRegister(ordinal, 0);
        } finally {
          await restoreBorrowed(ordinal, saved);
        }
      }

      export async function nativeUnmap(ordinal: number, address: bigint, length: bigint): Promise<void> {
        refuseGuest(ordinal, "munmap");
        const saved = await readRegisters(ordinal);
        try {
          await place(ordinal, 0, address);
          await place(ordinal, 1, length);
          await beginCommand(ordinal, { kind: "munmap", address: 0, length: 1 });
        } finally {
          await restoreBorrowed(ordinal, saved);
        }
      }

      export async function nativeInbox(ordinal: number): Promise<{ readonly found: bigint; readonly value: bigint }> {
        refuseGuest(ordinal, "inbox");
        const saved = await readRegisters(ordinal);
        try {
          await beginCommand(ordinal, { kind: "inbox", found: 0, value: 1 });
          const found = await borrowRegister(ordinal, 0);
          const value = await borrowRegister(ordinal, 1);
          return { found, value };
        } finally {
          await restoreBorrowed(ordinal, saved);
        }
      }

      /** 按墙上的毫秒等。0 马上继续。这段等待标成 dwell，不算正在执行，别的真实消费者照常跑。 */
      export async function nativeDwell(ordinal: number, milliseconds: bigint): Promise<void> {
        if (milliseconds < 0n || milliseconds > 1000n) {
          fail("dwell is outside 0 to 1000");
        }
        requireOrdinal(ordinal).Executed += 1;
        if (milliseconds >= 1n) {
          await dwellUntil(ordinal, Number(milliseconds));
        }
      }

      export function nativeReadSpan(ordinal: number, address: bigint, length: number): Promise<Uint8Array> {
        return readSpan(ordinal, address, length);
      }

      /**
       * 把一段已经在缓冲里的八位组一次写上主板。
       * 窗口外的整段都不写。空段直接返回。比一次搬运更长的段由调用方拆开。
       */
      export function nativeWriteSpan(ordinal: number, address: bigint, bytes: Uint8Array): Promise<void> {
        if (bytes.length < 1) {
          return Promise.resolve();
        }
        if (bytes.length > MailboxSpanBytes || !boundOk(ordinal, address, bytes.length * 8)) {
          fail("native store is outside the window");
        }
        return writeSpan(ordinal, address, bytes);
      }

      /**
       * 把主板上的一段线性内存搬到另一处，不经过核心页缓存。
       * 有原生内存端口时由主板一次完成；没有端口时退回整段读和写。
       */
      export async function nativeMoveSpan(ordinal: number, from: bigint, to: bigint, length: number): Promise<void> {
        if (!Number.isInteger(length) || length < 1 || length > MailboxSpanBytes
          || from < 0n || to < 0n || from % 8n !== 0n || to % 8n !== 0n) {
          fail("native move is outside the window");
        }
        if (!boundOk(ordinal, from, length * 8) || !boundOk(ordinal, to, length * 8)) {
          fail("native move is outside the window");
        }
        if (nativeDirectEligible(ordinal)) {
          await new Promise<void>((resolve, reject): void => {
            const direct = nativeDirectSpan(ordinal, { kind: "move-span", from, to, length }, (record): void => {
              if (record["ok"] === true) {
                resolve();
                return;
              }
              reject(new Error(memoryErrorMessage(record, "native move failed")));
            });
            if (!direct) {
              reject(new Error("native move failed"));
            }
          });
          return;
        }
        const bytes = await readSpan(ordinal, from, length);
        if (bytes.length !== length) {
          fail("native move read was short");
        }
        await writeSpan(ordinal, to, bytes);
      }

      /** Host-only test write to a supervisor-hold word; bypasses a guest bound. */
      export function debugWriteSpan(ordinal: number, address: bigint, bytes: Uint8Array): Promise<void> {
        return writeSpan(ordinal, address, bytes);
      }

      /** 一次写回多段。单段仍走原来的搬运，避免引导清表多绕一圈。 */
      export function nativeWriteSpans(
        ordinal: number,
        addresses: readonly bigint[],
        parts: readonly Uint8Array[],
      ): Promise<void> {
        if (addresses.length !== parts.length || addresses.length < 1) {
          fail("native store is outside the window");
        }
        let work: Promise<void>;
        if (addresses.length === 1) {
          const address = addresses[0];
          const bytes = parts[0];
          if (address === undefined || bytes === undefined) {
            fail("native store is outside the window");
          }
          work = nativeWriteSpan(ordinal, address, bytes);
        } else {
          for (let index = 0; index < addresses.length; index += 1) {
            const address = addresses[index];
            const bytes = parts[index];
            if (
              address === undefined
              || bytes === undefined
              || bytes.length < 1
              || bytes.length > MailboxSpanBytes
              || !boundOk(ordinal, address, bytes.length * 8)
            ) {
              fail("native store is outside the window");
            }
          }
          work = writeSpans(ordinal, addresses, parts);
        }
        return work;
      }

      export function nativePaceBudget(ordinal: number): number {
        const core = requireOrdinal(ordinal);
        /* 所有核心共用统一墙钟切片：NativeCore 每 1 毫秒或 64 条检查边界返回，
           不再按监督核身份压成固定条数。显式 slice 配额仍优先。 */
        const budget = paceBudget(core.Hertz);
        if (core.sliceQuota > 0 && core.sliceLeft < budget) {
          return Math.max(core.sliceLeft, 0);
        }
        return budget;
      }

      export function nativeChargePace(ordinal: number, count: number): Promise<void> {
        return chargePace(requireOrdinal(ordinal), count);
      }

      /** 记上这一拍的条数。返回 true 时核心已经因抢占或时间片停下。 */
      export function nativeAccount(ordinal: number, count: number): boolean {
        const core = requireOrdinal(ordinal);
        core.Executed += count;
        return consume(ordinal, 0, count);
      }

      export function enterNativeImage(ordinal: number): void {
        if (sequenceBusy.has(ordinal)) {
          fail("this core is already running another program");
        }
        sequenceBusy.add(ordinal);
      }

      export function leaveNativeImage(ordinal: number): void {
        sequenceBusy.delete(ordinal);
        idleParked.delete(ordinal);
        dwelling.delete(ordinal);
        /* 窗口里监督核已经把回复放进保持位。等这次取指完全退出后再续跑，避免重入。 */
        if (pendingNativeResume.has(ordinal)) {
          queueMicrotask((): void => {
            if (!pendingNativeResume.delete(ordinal)) {
              return;
            }
            const pending = cores.get(ordinal);
            if (pending?.nativeReply === undefined || pending.nativeReply === null || pending.latch === null || pending.nativeCode === null) {
              return;
            }
            if (sequenceBusy.has(ordinal)) {
              pendingNativeResume.add(ordinal);
              return;
            }
            schedule(ordinal);
          });
        }
        /* 停在指令边界的序列把抢占等待者一并交还（M2-(d)）：同 runSequence 的收尾，
           否则从停机/让出退出的原生序列把 preempt 挂死，capture/restore 不再返回。 */
        const preemptWake = cores.get(ordinal)?.preemptResolve ?? null;
        if (preemptWake !== null) {
          const settled = cores.get(ordinal);
          if (settled !== undefined) {
            settled.preemptResolve = null;
            settled.preemptRequested = false;
          }
          preemptWake();
        }
        /* 原生客程序停机、让出或进入系统调用时，监督核可能还停在 nativeWaitLatch。
           不叫醒的话，已经没有指令在跑，监督核却要等下一次碰巧写入的调用。
           排到当前函数返回之后，避免在 finally 里面重入这颗核心。 */
        if (ordinal >= 3) {
          queueMicrotask((): void => {
            releaseGateWait();
          });
          return;
        }
        notifySched();
      }

      export function finishNativeHalt(ordinal: number): void {
        nativeReachedHalt(ordinal);
        halt(ordinal);
        wakeGate(ordinal);
      }

      export function finishNativeYield(ordinal: number): void {
        halt(ordinal);
        wakeGate(ordinal);
      }

      export function readNativeProgram(ordinal: number): { code: Uint8Array; base: bigint; state: NativeState; generation: number } | null {
        const core = requireOrdinal(ordinal);
        if (core.nativeCode === null || core.nativeBase === null || core.native === null) {
          return null;
        }
        return { code: core.nativeCode, base: core.nativeBase, state: core.native, generation: core.nativeGeneration };
      }

      /** 装入切断了还在跑的取指。不是程序失败，循环退出后由装入换上新映像。 */
      class InstallCut extends Error {
        readonly installCut = true;

        constructor() {
          super("install cut");
          this.name = "InstallCut";
        }
      }

      function isInstallCut(error: unknown): boolean {
        return error instanceof InstallCut;
      }

      /** 取指循环用来识别换映像。为真时不要再执行下一条，也不要再画。 */
      export function nativeInstallCut(ordinal: number): boolean {
        return cores.get(ordinal)?.installCut === true;
      }

      /** 旧取指的 finally 调用。把装入从切断等待里放出来。 */
      export function nativeSettleInstallCut(ordinal: number): void {
        settleInstallCut(ordinal);
      }

      function installFail(text: string): never {
        fail(`install ${text}`);
      }

      function attachFail(text: string): never {
        fail(`attach ${text}`);
      }

      function copySymbols(items: readonly ProgramSymbol[]): ProgramSymbol[] {
        const next: ProgramSymbol[] = [];
        for (const item of items) {
          next.push({ name: item.name, index: item.index });
        }
        return next;
      }

      function symbolIndex(items: readonly ProgramSymbol[], name: string): number | null {
        for (const item of items) {
          if (item.name === name) {
            return item.index;
          }
        }
        return null;
      }

      /** 跳转编号换成接入或整段换上之后的位置。不是跳转就拒绝，避免把数据指令改掉。 */
      function retarget(step: CpuInstruction, target: number, reject: (text: string) => never): CpuInstruction {
        if (step.Op === "call" || step.Op === "link") {
          return { Op: step.Op, Register: step.Register, Target: target };
        }
        if (step.Op === "jz" || step.Op === "jnz") {
          return { Op: step.Op, Condition: step.Condition, Target: target };
        }
        reject("relocation");
      }

      /** 数据立即数换成这颗核心窗口里的地址。place、load、store 以外的指令没有这份立即数。 */
      function redata(step: CpuInstruction, value: bigint, reject: (text: string) => never): CpuInstruction {
        if (step.Op === "load") {
          return { Op: "load", Opcode: step.Opcode, Address: value, Register: step.Register };
        }
        if (step.Op === "store") {
          return { Op: "store", Opcode: step.Opcode, Address: value, Register: step.Register };
        }
        if (step.Op === "place") {
          return { Op: "place", Register: step.Register, Data: value };
        }
        reject("relocation");
      }

      function shiftedTarget(addend: bigint, base: number, limit: number, reject: (text: string) => never): number {
        if (addend < 0n || addend > 0xffffffffn) {
          reject("relocation");
        }
        const target = Number(addend) + base;
        if (!Number.isSafeInteger(target) || target < 0 || target >= limit) {
          reject("relocation");
        }
        return target;
      }

      /** D1：解析结果按内容缓存（SHA-256 内容键，不看路径/时间戳）。 */
      const ProgramImageCacheEntries = 16;
      const ProgramImageCacheBytes = 8 * 1024 * 1024;
      const imageParseCache = createImageParseCache(ProgramImageCacheEntries, ProgramImageCacheBytes);
      let nextProgramImageId = 1;
      const programImageIds = new WeakMap<ProgramImage, number>();
      // ZPB1 PIE and each ZDLL number their guarded static cells from zero.
      // Relocate these module-private slots separately; stack, heap pointer,
      // scratch and argument windows remain shared by the whole program.
      // Context capture retains the instruction array, so the high-water mark
      // follows the linked program across restore without pinning old images.
      const userStaticStart = BigInt(Machine.UserStaticAtBits);
      const userStaticSize = BigInt(Machine.UserStaticStrideBits);
      const userStaticEnd = userStaticStart + userStaticSize;
      const staticUsage = new WeakMap<readonly CpuInstruction[], bigint>();
      const imageStatics = new WeakMap<ProgramImage, bigint>();
      function staticExtent(image: ProgramImage): bigint {
        const cached = imageStatics.get(image);
        if (cached !== undefined) return cached;
        let extent = 0n;
        for (const reloc of image.relocs) {
          if (reloc.field !== 0 || reloc.addend < userStaticStart || reloc.addend >= userStaticEnd) continue;
          // Each scalar has one 64-bit initialization guard and a 64-bit value.
          const end = ((reloc.addend - userStaticStart) / 128n + 1n) * 128n;
          if (end > extent) extent = end;
        }
        imageStatics.set(image, extent);
        return extent;
      }
      /** 按映像编号和窗口位移缓存已经重定位好的指令序列，反复派生同一程序不再重建对象。 */
      const relocatedProgramCache = new Map<string, CpuInstruction[]>();
      const RelocatedProgramCacheEntries = 24;

      function decodeProgramImageCached(octets: Uint8Array): ProgramImage {
        perfCounter(PerfProbeKind.CacheLookup, 1);
        const before = imageParseCache.stats();
        const inspection = inspectImage(octets, {
          role: "any",
          cache: imageParseCache,
          maxEffectiveImageBytes: BigInt(InstallOctetLimit),
        });
        const after = imageParseCache.stats();
        if (after.hits > before.hits) {
          perfCounter(PerfProbeKind.CacheHit, 1);
          perfMark(PerfProbeKind.CacheHit, after.entries, octets.length);
        } else {
          perfCounter(PerfProbeKind.CacheMiss, 1);
          perfMark(PerfProbeKind.CacheMiss, octets.length, octets.length);
        }
        if (after.evictions > before.evictions) {
          perfCounter(PerfProbeKind.CacheEvict, after.evictions - before.evictions);
        }
        if (inspection.format !== "ZPB1" || inspection.program === null) {
          fail("program image");
        }
        const image = inspection.program;
        if (!programImageIds.has(image)) {
          programImageIds.set(image, nextProgramImageId);
          nextProgramImageId += 1;
        }
        return image;
      }

      function coreOrdinal(value: bigint): number | null {
        if (value < 0n || value >= BigInt(declaredCoreCount)) {
          return null;
        }
        const ordinal = Number(value);
        if (!Number.isInteger(ordinal)) {
          return null;
        }
        return ordinal;
      }

      /**
       * 让正在执行的核心把一段八位组一次写上主板。
       * 主板落下之后才应答。应答前丢掉盖住同一段的私有字节，下一次按段读才不会看见旧值。
       */
      function writeSpan(ordinal: number, address: bigint, bytes: Uint8Array): Promise<void> {
        if (smpLockWriteSpan(address, bytes)) {
          return Promise.resolve();
        }
        const core = requireOrdinal(ordinal);
        if (core.zcp3System && core.zcp3 !== null) {
          try {
            core.zcp3.memory.writeRange(address, BigInt(bytes.length), bytes);
            return Promise.resolve();
          } catch (error: unknown) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
        if (core.installCut) {
          return Promise.reject(new InstallCut());
        }
        if (core.span !== null || core.deposited !== null || core.pending !== null) {
          installFail("memory access failed");
        }
        return new Promise<void>((resolve, reject): void => {
          const direct = nativeDirectSpan(ordinal, { kind: "store-span", address, bytes }, (record): void => {
            if (record["ok"] === true) {
              resolve();
              return;
            }
            reject(new Error(memoryErrorMessage(record, "native store failed")));
          });
          if (direct) {
            return;
          }
          core.deposited = resolve;
          core.depositReject = reject;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 90, 1);
          core.port.postMessage({ kind: "store-span", address, bytes });
        });
      }

      /**
       * 多段互不相邻的字节一次交给核心。
       * 每段仍单独落进内存，但只等一次应答。按键绘制若逐段来回，几十段就要一百多毫秒。
       */
      function writeSpans(ordinal: number, addresses: readonly bigint[], parts: readonly Uint8Array[]): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (core.zcp3System && core.zcp3 !== null) {
          try {
            for (let index = 0; index < addresses.length; index += 1) {
              const address = addresses[index];
              const bytes = parts[index];
              if (address === undefined || bytes === undefined) {
                return Promise.reject(new Error("memory access write is incomplete"));
              }
              core.zcp3.memory.writeRange(address, BigInt(bytes.length), bytes);
            }
            return Promise.resolve();
          } catch (error: unknown) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
        if (core.installCut) {
          return Promise.reject(new InstallCut());
        }
        if (core.span !== null || core.deposited !== null || core.pending !== null) {
          installFail("memory access failed");
        }
        return new Promise<void>((resolve, reject): void => {
          const direct = nativeDirectSpan(ordinal, { kind: "store-spans", addresses: addresses.slice(), parts: parts.slice() }, (record): void => {
            if (record["ok"] === true) {
              resolve();
              return;
            }
            reject(new Error(memoryErrorMessage(record, "native store failed")));
          });
          if (direct) {
            return;
          }
          core.deposited = resolve;
          core.depositReject = reject;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 90, 2);
          core.port.postMessage({ kind: "store-spans", addresses: addresses.slice(), parts: parts.slice() });
        });
      }

      /** 向正在执行的核心要一段八位组。核心先交自己写过的，其余再问主板。 */
      /** 原生映像没有解释器私有写缓存。CPU 线程直接问主板，省掉核心工作者的两次转发。 */
      let nativeMemoryPort: MessagePort | null = null;
      let nativeMemoryTag = 0;
      const nativeMemoryWaits = new Map<number, (record: Record<string, unknown>) => void>();

      export function bindNativeMemoryPort(port: MessagePort): void {
        nativeMemoryPort = port;
        port.onmessage = (event: MessageEvent): void => {
          const record = event.data as Record<string, unknown> | null;
          if (record === null || typeof record !== "object") {
            return;
          }
          const tag = record["tag"];
          if (typeof tag !== "number") {
            return;
          }
          const settle = nativeMemoryWaits.get(tag);
          if (settle === undefined) {
            return;
          }
          nativeMemoryWaits.delete(tag);
          settle(record);
        };
        port.start();
      }

      /* -------------------------------------------------------------------- */
      /* System ZBIN machine physical memory bridge                           */
      /* -------------------------------------------------------------------- */

      interface MachineMemoryBridge {
        readonly control: Int32Array;
        readonly words: BigInt64Array;
        readonly lane: Uint8Array;
      }

      let machineMemoryBridge: MachineMemoryBridge | null = null;
      let machineMemorySequence = 0;
      const machineBridgeDecoder = new TextDecoder("utf-8", { fatal: false });
      const MachineMaxSafeBig = BigInt(Number.MAX_SAFE_INTEGER);
      const ClockBarBaseBytes = ClockWindowRoot.Hardware.Clock.BarBaseBytes;
      const ClockBarEndBytes = ClockBarBaseBytes + ClockWindowRoot.Hardware.Clock.BarSizeBytes;
      const ClockBarStartBitNum = ClockBarBaseBytes * 8;
      const ClockBarEndBitNum = ClockBarEndBytes * 8;
      const ClockTimerRegister = TimerRegisterRoot.Hardware.Clock.TimerRegister;
      const ClockZclkMagic = ClockConfigRoot.Hardware.Clock.ZclkMagic;
      const ClockZclkVersion = ClockConfigRoot.Hardware.Clock.ZclkVersion;
      const ClockCoreCount = ClockConfigRoot.Hardware.Clock.CoreCount;
      const ClockTimerVector = ClockConfigRoot.Hardware.Clock.TimerVector;
      const FirmwareBreakWordBitNumber = 6592;
      let machineFirmwareBreakWord = 0n;
      let machineClockLocalActive = true;
      let machineClockCountLatch = 0n;
      let machineClockCountReady = false;
      let machineClockRealtimeLatch = 0n;
      let machineClockRealtimeReady = false;
      function machineClockSampleNow(): bigint {
        return BigInt(Math.floor(performance.now() * 1000000));
      }
      function machineClockLow32(value: bigint): bigint {
        return BigInt(Number(value & 0xffffffffn));
      }
      function machineClockHigh32(value: bigint): bigint {
        return BigInt(Number((value >> 32n) & 0xffffffffn));
      }
      function machineFirmwareBreakWrite(bitAddress: number, width: number, value: bigint): boolean {
        if (bitAddress !== FirmwareBreakWordBitNumber || width !== 8) {
          return false;
        }
        const word = BigInt.asUintN(64, value);
        machineFirmwareBreakWord = word;
        if (word === 0n) {
          clearSupervisorBreakArm();
        }
        return true;
      }
      function machineFirmwareBreakRead(bitAddress: number, width: number): bigint | null {
        if (bitAddress !== FirmwareBreakWordBitNumber || width !== 8) {
          return null;
        }
        return machineFirmwareBreakWord;
      }
      function machineClockReadWordNumber(bitAddress: number, width: number): bigint | null {
        if (!machineClockLocalActive || width !== 4 || bitAddress % 8 !== 0) {
          return null;
        }
        const byteAddress = bitAddress / 8;
        if (byteAddress < ClockBarBaseBytes || byteAddress + 4 > ClockBarEndBytes || (byteAddress - ClockBarBaseBytes) % 4 !== 0) {
          return null;
        }
        const offset = byteAddress - ClockBarBaseBytes;
        if (offset === ClockTimerRegister.Magic) return BigInt(ClockZclkMagic);
        if (offset === ClockTimerRegister.Version) return BigInt(ClockZclkVersion);
        if (offset === ClockTimerRegister.CoreCount) return BigInt(ClockCoreCount);
        if (offset === ClockTimerRegister.Vector) return BigInt(ClockTimerVector);
        if (offset === ClockTimerRegister.CoreSelect
          || offset === ClockTimerRegister.Mode
          || offset === ClockTimerRegister.Command
          || offset === ClockTimerRegister.Status
          || offset === ClockTimerRegister.DeadlineLo
          || offset === ClockTimerRegister.DeadlineHi
          || offset === ClockTimerRegister.OffsetLo
          || offset === ClockTimerRegister.OffsetHi) {
          return 0n;
        }
        if (offset === ClockTimerRegister.CountLo) {
          const sample = machineClockSampleNow();
          machineClockCountLatch = sample;
          machineClockCountReady = true;
          return machineClockLow32(sample);
        }
        if (offset === ClockTimerRegister.CountHi) {
          if (!machineClockCountReady) {
            machineClockCountLatch = machineClockSampleNow();
            machineClockCountReady = true;
          }
          return machineClockHigh32(machineClockCountLatch);
        }
        if (offset === ClockTimerRegister.RealtimeLo) {
          const sample = machineClockSampleNow();
          machineClockRealtimeLatch = sample;
          machineClockRealtimeReady = true;
          return machineClockLow32(sample);
        }
        if (offset === ClockTimerRegister.RealtimeHi) {
          if (!machineClockRealtimeReady) {
            machineClockRealtimeLatch = machineClockSampleNow();
            machineClockRealtimeReady = true;
          }
          return machineClockHigh32(machineClockRealtimeLatch);
        }
        return null;
      }
      function machineClockReadLocal(address: bigint, width: number): bigint | null {
        if (!machineClockLocalActive || width !== 4 || address < 0n || address > MachineMaxSafeBig || (address & 7n) !== 0n) {
          return null;
        }
        return machineClockReadWordNumber(Number(address), width);
      }
      const InputRingBaseBitNum = Number(InputRingBaseBitBig);
      const InputRingEndBitNum = Number(InputRingEndBitBig);
      const SmpLockBaseBitNum = Number(SmpLockBaseBitBig);
      const SmpLockLimitBitNum = Number(SmpLockLimitBitBig);
      const machinePageViews = new Map<number, DataView>();
      let machineLastPageId = -1;
      let machineLastPageView: DataView | null = null;

      function machineDirectPageView(byteAddress: number): DataView | null {
        const pageId = Math.floor(byteAddress / 4096);
        if (pageId === machineLastPageId && machineLastPageView !== null) {
          return machineLastPageView;
        }
        const known = machinePageViews.get(pageId);
        if (known !== undefined) {
          machineLastPageId = pageId;
          machineLastPageView = known;
          return known;
        }
        const page = RamPagePoolRoot.Hardware.Memory.ramPageViewNumber(pageId * 4096);
        if (page === null) {
          return null;
        }
        const view = new DataView(page.buffer, page.byteOffset, page.length);
        if (machinePageViews.size < 1024) {
          machinePageViews.set(pageId, view);
        }
        machineLastPageId = pageId;
        machineLastPageView = view;
        return view;
      }

      export function bindMachineRamPool(poolBuffer: SharedArrayBuffer, directoryBuffer: SharedArrayBuffer): void {
        RamPagePoolRoot.Hardware.Memory.bindRamPageView(poolBuffer, directoryBuffer);
      }

      export function bindMachineMemoryBridge(controlBuffer: SharedArrayBuffer, laneBuffer: SharedArrayBuffer): void {
        if (controlBuffer.byteLength < SyncMemoryControlBytes || laneBuffer.byteLength !== SyncMemoryLaneBytes) {
          machineMemoryBridge = null;
          return;
        }
        machineMemoryBridge = {
          control: syncMemoryControlView(controlBuffer),
          words: syncMemoryWordView(controlBuffer),
          lane: new Uint8Array(laneBuffer),
        };
      }

      function machineMemoryFail(status: number, message: string, address: bigint): never {
        throw new Zcp3MemoryAccessErrorClass(status, message, address);
      }

      function machineMemoryBridgeCall(
        kind: number,
        opcode: number,
        address: bigint,
        data: bigint,
        length: number,
        payload: Uint8Array | null = null,
      ): void {
        if (machineClockLocalActive && (kind === SyncMemoryKind.WordWrite || kind === SyncMemoryKind.BulkWrite)) {
          const clockStartBit = BigInt(ClockBarBaseBytes) * 8n;
          const clockEndBit = BigInt(ClockBarEndBytes) * 8n;
          const spanBits = kind === SyncMemoryKind.BulkWrite ? BigInt(Math.max(0, length)) * 8n : BigInt(Math.max(0, length));
          if (address < clockEndBit && address + spanBits > clockStartBit) {
            machineClockLocalActive = false;
          }
        }
        const bridge = machineMemoryBridge;
        const port = nativeMemoryPort;
        if (bridge === null || port === null) {
          machineMemoryFail(Zcp3Status.Denied, "machine memory bridge is not attached", address);
        }
        if (payload !== null) {
          if (payload.length > bridge.lane.length) {
            machineMemoryFail(Zcp3Status.Overflow, "machine memory bridge payload is too large", address);
          }
          bridge.lane.set(payload, 0);
        }
        machineMemorySequence += 1;
        Atomics.store(bridge.words, SyncMemoryWord.Address, BigInt.asIntN(64, address));
        Atomics.store(bridge.words, SyncMemoryWord.Data, BigInt.asIntN(64, data));
        Atomics.store(bridge.control, SyncMemorySlot.Kind, kind);
        Atomics.store(bridge.control, SyncMemorySlot.Opcode, opcode);
        Atomics.store(bridge.control, SyncMemorySlot.Length, length);
        Atomics.store(bridge.control, SyncMemorySlot.Seq, machineMemorySequence);
        Atomics.store(bridge.control, SyncMemorySlot.Status, SyncMemoryStatus.Busy);
        port.postMessage({ kind: "sync-memory" });
        const started = performance.now();
        for (;;) {
          const status = Atomics.load(bridge.control, SyncMemorySlot.Status);
          if (status === SyncMemoryStatus.Ok) {
            return;
          }
          if (status === SyncMemoryStatus.Failed) {
            const rawLength = Atomics.load(bridge.control, SyncMemorySlot.ErrorLength);
            const count = Math.max(0, Math.min(rawLength, bridge.lane.length));
            const message = machineBridgeDecoder.decode(bridge.lane.subarray(0, count));
            machineMemoryFail(
              Zcp3Status.Fault,
              message.length > 0 ? message : "machine memory access failed",
              address,
            );
          }
          if (performance.now() - started > 60000) {
            machineMemoryFail(Zcp3Status.Timeout, "machine memory bridge timed out", address);
          }
          const token = Atomics.load(bridge.control, SyncMemorySlot.Wake);
          const statusNow = Atomics.load(bridge.control, SyncMemorySlot.Status);
          if (statusNow !== SyncMemoryStatus.Busy) {
            continue;
          }
          Atomics.wait(bridge.control, SyncMemorySlot.Wake, token, 1);
        }
      }

      function machineMemoryOpcode(width: number, write: boolean): number {
        if (width === 1) return write ? MemoryOpcodeStoreOctet : MemoryOpcodeLoadOctet;
        if (width === 2) return write ? MemoryOpcodeStore16 : MemoryOpcodeLoad16;
        if (width === 4) return write ? MemoryOpcodeStore32 : MemoryOpcodeLoad32;
        return write ? MemoryOpcodeStore64 : MemoryOpcodeLoad64;
      }

      /* 共享监督页 = 旧输入环 + 紧随其后的 DeviceBus v1；位段内访问走 InputRingPage。 */
      function machineInputRingIntersects(address: bigint, endBit: bigint): boolean {
        return address < InputRingEndBitBig && endBit > InputRingBaseBitBig;
      }

      function machineSmpLockIntersects(address: bigint, endBit: bigint): boolean {
        return address < SmpLockLimitBitBig && endBit > SmpLockBaseBitBig;
      }

      function machinePhysicalReadWord(address: bigint, width: number): bigint {
        if (!Number.isInteger(width) || width < 1 || width > 8) {
          machineMemoryFail(Zcp3Status.Invalid, "machine memory word width is invalid", address);
        }
        if (width !== 1 && width !== 2 && width !== 4 && width !== 8) {
          let value = 0n;
          for (let index = 0; index < width; index += 1) {
            const byte = machinePhysicalReadWord(address + BigInt(index) * 8n, 1);
            value |= byte << BigInt(index * 8);
          }
          return value;
        }
        if (address < 0n || (address & 7n) !== 0n) {
          machineMemoryFail(Zcp3Status.Fault, "machine memory address is not octet aligned", address);
        }
        if (address <= MachineMaxSafeBig) {
          const firmware = machineFirmwareBreakRead(Number(address), width);
          if (firmware !== null) {
            return firmware;
          }
        }
        const clockLocal = machineClockReadLocal(address, width);
        if (clockLocal !== null) {
          return clockLocal;
        }
        if (address <= MachineMaxSafeBig) {
          const bitAddress = Number(address);
          const bits = width * 8;
          const endNum = bitAddress + bits;
          if (endNum <= Machine.LineBits
            && !(bitAddress < InputRingEndBitNum && endNum > InputRingBaseBitNum)
            && !(bitAddress < SmpLockLimitBitNum && endNum > SmpLockBaseBitNum)) {
            const byteAddress = bitAddress / 8;
            const offset = byteAddress & 4095;
            if (offset + width <= 4096) {
              const view = machineDirectPageView(byteAddress);
              if (view !== null) {
                if (width === 1) return BigInt(view.getUint8(offset));
                if (width === 2) return BigInt(view.getUint16(offset, true));
                if (width === 4) return BigInt(view.getUint32(offset, true));
                return view.getBigUint64(offset, true);
              }
            }
          }
        }
        const endBit = address + BigInt(width * 8);
        if (machineInputRingIntersects(address, endBit)) {
          if (address < InputRingBaseBitBig || endBit > InputRingEndBitBig) {
            machineMemoryFail(Zcp3Status.Fault, "input ring access crosses the ring boundary", address);
          }
          const raw = inputRingReadWide(Number(address), width);
          if (raw === null) {
            machineMemoryFail(Zcp3Status.Fault, "input ring read failed", address);
          }
          return BigInt.asUintN(width * 8, raw);
        }
        if (machineSmpLockIntersects(address, endBit)) {
          if (address < SmpLockBaseBitBig || endBit > SmpLockLimitBitBig) {
            machineMemoryFail(Zcp3Status.Fault, "shared lock page access crosses the page boundary", address);
          }
          let value = 0n;
          for (let index = 0; index < width; index += 1) {
            const byte = smpLockReadByte(address + BigInt(index) * 8n);
            if (byte === null) {
              machineMemoryFail(Zcp3Status.Fault, "shared lock page read failed", address);
            }
            value |= BigInt(byte) << BigInt(index * 8);
          }
          return value;
        }
        const directRead = RamPagePoolRoot.Hardware.Memory.ramReadWord(address / 8n, width);
        if (directRead !== null) {
          return directRead;
        }
        machineMemoryBridgeCall(SyncMemoryKind.WordRead, machineMemoryOpcode(width, false), address, 0n, width);
        const bridge = machineMemoryBridge;
        if (bridge === null) {
          machineMemoryFail(Zcp3Status.Denied, "machine memory bridge is not attached", address);
        }
        return BigInt.asUintN(width * 8, Atomics.load(bridge.words, SyncMemoryWord.Result));
      }

      function machinePhysicalWriteWord(address: bigint, width: number, value: bigint): void {
        if (!Number.isInteger(width) || width < 1 || width > 8) {
          machineMemoryFail(Zcp3Status.Invalid, "machine memory word width is invalid", address);
        }
        if (width !== 1 && width !== 2 && width !== 4 && width !== 8) {
          for (let index = 0; index < width; index += 1) {
            machinePhysicalWriteWord(
              address + BigInt(index) * 8n,
              1,
              (value >> BigInt(index * 8)) & 0xffn,
            );
          }
          return;
        }
        if (address < 0n || (address & 7n) !== 0n) {
          machineMemoryFail(Zcp3Status.Fault, "machine memory address is not octet aligned", address);
        }
        if (address <= MachineMaxSafeBig) {
          machineFirmwareBreakWrite(Number(address), width, value);
        }
        if (address <= MachineMaxSafeBig) {
          const bitAddress = Number(address);
          const bits = width * 8;
          const endNum = bitAddress + bits;
          if (endNum <= Machine.LineBits
            && !(bitAddress < InputRingEndBitNum && endNum > InputRingBaseBitNum)
            && !(bitAddress < SmpLockLimitBitNum && endNum > SmpLockBaseBitNum)) {
            const byteAddress = bitAddress / 8;
            const offset = byteAddress & 4095;
            if (offset + width <= 4096) {
              const view = machineDirectPageView(byteAddress);
              if (view !== null) {
                if (width === 1) {
                  view.setUint8(offset, Number(value & 0xffn));
                } else if (width === 2) {
                  view.setUint16(offset, Number(value & 0xffffn), true);
                } else if (width === 4) {
                  view.setUint32(offset, Number(value & 0xffffffffn), true);
                } else {
                  view.setBigUint64(offset, BigInt.asUintN(64, value), true);
                }
                return;
              }
            }
          }
        }
        const endBit = address + BigInt(width * 8);
        if (machineInputRingIntersects(address, endBit)) {
          if (address < InputRingBaseBitBig || endBit > InputRingEndBitBig) {
            machineMemoryFail(Zcp3Status.Fault, "input ring access crosses the ring boundary", address);
          }
          if (!inputRingWriteWide(Number(address), width, BigInt.asUintN(width * 8, value))) {
            machineMemoryFail(Zcp3Status.Fault, "input ring write failed", address);
          }
          return;
        }
        if (machineSmpLockIntersects(address, endBit)) {
          if (address < SmpLockBaseBitBig || endBit > SmpLockLimitBitBig) {
            machineMemoryFail(Zcp3Status.Fault, "shared lock page access crosses the page boundary", address);
          }
          for (let index = 0; index < width; index += 1) {
            const byte = Number((value >> BigInt(index * 8)) & 0xffn);
            if (!smpLockWriteByte(address + BigInt(index) * 8n, byte)) {
              machineMemoryFail(Zcp3Status.Fault, "shared lock page write failed", address);
            }
          }
          return;
        }
        if (RamPagePoolRoot.Hardware.Memory.ramWriteWord(address / 8n, width, value)) {
          return;
        }
        machineMemoryBridgeCall(SyncMemoryKind.WordWrite, machineMemoryOpcode(width, true), address, value, width);
      }

      function machinePhysicalRange(address: bigint, length: bigint): number {
        if (address < 0n || (address & 7n) !== 0n) {
          machineMemoryFail(Zcp3Status.Fault, "machine memory span address is not octet aligned", address);
        }
        if (length < 0n || length > BigInt(Number.MAX_SAFE_INTEGER)) {
          machineMemoryFail(Zcp3Status.Overflow, "machine memory span length is out of range", address);
        }
        const endBit = address + length * 8n;
        if (endBit > BigInt(Machine.LineBits)) {
          machineMemoryFail(Zcp3Status.Fault, "machine memory span exceeds the memory line", address);
        }
        return Number(length);
      }

      function machinePhysicalSpanRun(address: bigint, remaining: number, cap: number): number {
        let bits = BigInt(remaining < cap ? remaining : cap) * 8n;
        const endBit = address + bits;
        const boundaries = [
          InputRingBaseBitBig,
          InputRingEndBitBig,
          SmpLockBaseBitBig,
          SmpLockLimitBitBig,
          BigInt(Machine.LineBits),
        ];
        for (const boundary of boundaries) {
          if (boundary > address && boundary < endBit) {
            bits = boundary - address;
          }
        }
        const bytes = Number(bits / 8n);
        if (!Number.isSafeInteger(bytes) || bytes < 1) {
          machineMemoryFail(Zcp3Status.Fault, "machine memory span is not octet aligned", address);
        }
        return bytes;
      }

      function machinePhysicalReadSpan(address: bigint, length: bigint): Uint8Array {
        const total = machinePhysicalRange(address, length);
        const out = new Uint8Array(total);
        let offset = 0;
        while (offset < total) {
          const bitAt = address + BigInt(offset) * 8n;
          const run = machinePhysicalSpanRun(bitAt, total - offset, SyncMemoryLaneBytes);
          if (bitAt >= InputRingBaseBitBig && bitAt < InputRingEndBitBig) {
            const part = inputRingReadSpan(bitAt, run);
            if (part === null) {
              machineMemoryFail(Zcp3Status.Fault, "input ring span read failed", bitAt);
            }
            out.set(part, offset);
          } else if (bitAt >= SmpLockBaseBitBig && bitAt < SmpLockLimitBitBig) {
            const part = smpLockReadSpan(bitAt, run);
            if (part === null) {
              machineMemoryFail(Zcp3Status.Fault, "shared lock page span read failed", bitAt);
            }
            out.set(part, offset);
          } else {
            const byteBase = bitAt / 8n;
            const span = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(byteBase, run);
            if (span !== null) {
              out.set(span, offset);
            } else {
              let direct = true;
              let done = 0;
              while (done < run) {
                const address = byteBase + BigInt(done);
                const page = RamPagePoolRoot.Hardware.Memory.ramPageBytes(address);
                if (page === null) {
                  direct = false;
                  break;
                }
                const pageOffset = Number(address & 4095n);
                let take = 4096 - pageOffset;
                if (take > run - done) take = run - done;
                out.set(page.subarray(pageOffset, pageOffset + take), offset + done);
                done += take;
              }
              if (!direct) {
                machineMemoryBridgeCall(SyncMemoryKind.BulkRead, 0, bitAt, 0n, run);
                const bridge = machineMemoryBridge;
                if (bridge === null) {
                  machineMemoryFail(Zcp3Status.Denied, "machine memory bridge is not attached", bitAt);
                }
                out.set(bridge.lane.subarray(0, run), offset);
              }
            }
          }
          offset += run;
        }
        return out;
      }

      function machinePhysicalWriteSpan(address: bigint, bytes: Uint8Array): void {
        const total = machinePhysicalRange(address, BigInt(bytes.length));
        let offset = 0;
        while (offset < total) {
          const bitAt = address + BigInt(offset) * 8n;
          const run = machinePhysicalSpanRun(bitAt, total - offset, SyncMemoryLaneBytes);
          const part = bytes.subarray(offset, offset + run);
          if (bitAt >= InputRingBaseBitBig && bitAt < InputRingEndBitBig) {
            if (!inputRingWriteSpan(bitAt, part)) {
              machineMemoryFail(Zcp3Status.Fault, "input ring span write failed", bitAt);
            }
          } else if (bitAt >= SmpLockBaseBitBig && bitAt < SmpLockLimitBitBig) {
            if (!smpLockWriteSpan(bitAt, part)) {
              machineMemoryFail(Zcp3Status.Fault, "shared lock page span write failed", bitAt);
            }
          } else {
            const byteBase = bitAt / 8n;
            const span = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(byteBase, run);
            if (span !== null) {
              span.set(part);
            } else {
              let direct = true;
              let done = 0;
              while (done < run) {
                const address = byteBase + BigInt(done);
                if (RamPagePoolRoot.Hardware.Memory.ramPageBytes(address) === null) {
                  direct = false;
                  break;
                }
                const pageOffset = Number(address & 4095n);
                let take = 4096 - pageOffset;
                if (take > run - done) take = run - done;
                done += take;
              }
              if (direct) {
                done = 0;
                while (done < run) {
                  const address = byteBase + BigInt(done);
                  const page = RamPagePoolRoot.Hardware.Memory.ramPageBytes(address);
                  if (page === null) {
                    direct = false;
                    break;
                  }
                  const pageOffset = Number(address & 4095n);
                  let take = 4096 - pageOffset;
                  if (take > run - done) take = run - done;
                  page.set(part.subarray(done, done + take), pageOffset);
                  done += take;
                }
              }
              if (!direct) {
                machineMemoryBridgeCall(SyncMemoryKind.BulkWrite, 0, bitAt, 0n, run, part);
              }
            }
          }
          offset += run;
        }
      }

      function machinePhysicalFillSpan(address: bigint, length: bigint, value: number): void {
        const total = machinePhysicalRange(address, length);
        const byte = value & 0xff;
        let offset = 0;
        while (offset < total) {
          const bitAt = address + BigInt(offset) * 8n;
          const run = machinePhysicalSpanRun(bitAt, total - offset, SyncMemoryLaneBytes);
          if (bitAt >= InputRingBaseBitBig && bitAt < InputRingEndBitBig) {
            const part = new Uint8Array(run);
            part.fill(byte);
            if (!inputRingWriteSpan(bitAt, part)) {
              machineMemoryFail(Zcp3Status.Fault, "input ring span fill failed", bitAt);
            }
          } else if (bitAt >= SmpLockBaseBitBig && bitAt < SmpLockLimitBitBig) {
            const part = new Uint8Array(run);
            part.fill(byte);
            if (!smpLockWriteSpan(bitAt, part)) {
              machineMemoryFail(Zcp3Status.Fault, "shared lock page span fill failed", bitAt);
            }
          } else {
            const byteBase = bitAt / 8n;
            const span = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(byteBase, run);
            if (span !== null) {
              span.fill(byte);
            } else {
              let direct = true;
              let done = 0;
              while (done < run) {
                const address = byteBase + BigInt(done);
                if (RamPagePoolRoot.Hardware.Memory.ramPageBytes(address) === null) {
                  direct = false;
                  break;
                }
                const pageOffset = Number(address & 4095n);
                let take = 4096 - pageOffset;
                if (take > run - done) take = run - done;
                done += take;
              }
              if (direct) {
                done = 0;
                while (done < run) {
                  const address = byteBase + BigInt(done);
                  const page = RamPagePoolRoot.Hardware.Memory.ramPageBytes(address);
                  if (page === null) {
                    direct = false;
                    break;
                  }
                  const pageOffset = Number(address & 4095n);
                  let take = 4096 - pageOffset;
                  if (take > run - done) take = run - done;
                  page.fill(byte, pageOffset, pageOffset + take);
                  done += take;
                }
              }
              if (!direct) {
                const bridge = machineMemoryBridge;
                const port = nativeMemoryPort;
                if (bridge === null || port === null) {
                  machineMemoryFail(Zcp3Status.Denied, "machine memory bridge is not attached", bitAt);
                }
                bridge.lane.fill(byte, 0, run);
                machineMemoryBridgeCall(SyncMemoryKind.BulkWrite, 0, bitAt, 0n, run);
              }
            }
          }
          offset += run;
        }
      }

      function machinePhysicalCompareSpan(left: bigint, right: bigint, length: bigint): number | null {
        const total = machinePhysicalRange(left, length);
        machinePhysicalRange(right, length);
        if (total === 0) {
          return 0;
        }
        const rightEnd = right + length * 8n;
        const leftEnd = left + length * 8n;
        if ((left < InputRingEndBitBig && leftEnd > InputRingBaseBitBig)
          || (right < InputRingEndBitBig && rightEnd > InputRingBaseBitBig)
          || (left < SmpLockLimitBitBig && leftEnd > SmpLockBaseBitBig)
          || (right < SmpLockLimitBitBig && rightEnd > SmpLockBaseBitBig)) {
          return null;
        }
        const leftSpan = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(left / 8n, total);
        if (leftSpan === null) {
          return null;
        }
        const rightSpan = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(right / 8n, total);
        if (rightSpan === null) {
          return null;
        }
        let index = 0;
        if ((leftSpan.byteOffset & 3) === 0 && (rightSpan.byteOffset & 3) === 0) {
          const words = total >>> 2;
          const leftWords = new Uint32Array(leftSpan.buffer, leftSpan.byteOffset, words);
          const rightWords = new Uint32Array(rightSpan.buffer, rightSpan.byteOffset, words);
          for (let word = 0; word < words; word += 1) {
            if (leftWords[word] !== rightWords[word]) {
              const at = word * 4;
              for (let octet = at; octet < at + 4; octet += 1) {
                const difference = (leftSpan[octet] ?? 0) - (rightSpan[octet] ?? 0);
                if (difference !== 0) {
                  return difference < 0 ? -1 : 1;
                }
              }
            }
          }
          index = words * 4;
        }
        while (index < total) {
          const difference = (leftSpan[index] ?? 0) - (rightSpan[index] ?? 0);
          if (difference !== 0) {
            return difference < 0 ? -1 : 1;
          }
          index += 1;
        }
        return 0;
      }

      function machinePhysicalMoveSpan(source: bigint, dest: bigint, length: bigint): boolean {
        const total = machinePhysicalRange(source, length);
        machinePhysicalRange(dest, length);
        if (total === 0) {
          return true;
        }
        const sourceEnd = source + length * 8n;
        const destEnd = dest + length * 8n;
        if ((source < InputRingEndBitBig && sourceEnd > InputRingBaseBitBig)
          || (dest < InputRingEndBitBig && destEnd > InputRingBaseBitBig)
          || (source < SmpLockLimitBitBig && sourceEnd > SmpLockBaseBitBig)
          || (dest < SmpLockLimitBitBig && destEnd > SmpLockBaseBitBig)) {
          return false;
        }
        if ((source & 7n) !== 0n || (dest & 7n) !== 0n) {
          return false;
        }
        const sourceByte = source >> 3n;
        const destByte = dest >> 3n;
        const from = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(sourceByte, total);
        if (from === null) {
          return false;
        }
        const to = RamPagePoolRoot.Hardware.Memory.ramSpanBytes(destByte, total);
        if (to === null) {
          return false;
        }
        const sourceEndByte = sourceByte + BigInt(total);
        const destEndByte = destByte + BigInt(total);
        if (to.buffer === from.buffer && destByte < sourceEndByte && sourceByte < destEndByte) {
          return false;
        }
        if ((to.byteOffset & 7) === 0 && (from.byteOffset & 7) === 0 && (total & 7) === 0) {
          const dst64 = new Float64Array(to.buffer, to.byteOffset, total >>> 3);
          const src64 = new Float64Array(from.buffer, from.byteOffset, total >>> 3);
          dst64.set(src64);
        } else {
          to.set(from);
        }
        return true;
      }

      function machinePhysicalReadWordNumber(bitAddress: number, width: number): bigint {
        if (!Number.isInteger(width) || width < 1 || width > 8) {
          machineMemoryFail(Zcp3Status.Invalid, "machine memory word width is invalid", BigInt(bitAddress));
        }
        if (width !== 1 && width !== 2 && width !== 4 && width !== 8) {
          let value = 0n;
          for (let index = 0; index < width; index += 1) {
            value |= machinePhysicalReadWordNumber(bitAddress + index * 8, 1) << BigInt(index * 8);
          }
          return value;
        }
        if (!Number.isSafeInteger(bitAddress) || bitAddress < 0 || bitAddress % 8 !== 0) {
          machineMemoryFail(Zcp3Status.Fault, "machine memory address is not octet aligned", BigInt(bitAddress));
        }
        if (bitAddress === FirmwareBreakWordBitNumber && width === 8) {
          return machineFirmwareBreakWord;
        }
        if (machineClockLocalActive && width === 4
          && bitAddress >= ClockBarStartBitNum && bitAddress < ClockBarEndBitNum) {
          const clockLocal = machineClockReadWordNumber(bitAddress, width);
          if (clockLocal !== null) {
            return clockLocal;
          }
        }
        const bits = width * 8;
        const endNum = bitAddress + bits;
        if (endNum <= Machine.LineBits
          && !(bitAddress < InputRingEndBitNum && endNum > InputRingBaseBitNum)
          && !(bitAddress < SmpLockLimitBitNum && endNum > SmpLockBaseBitNum)) {
          const byteAddress = bitAddress / 8;
          const offset = byteAddress & 4095;
          if (offset + width <= 4096) {
            const pageId = Math.floor(byteAddress / 4096);
            let view = pageId === machineLastPageId ? machineLastPageView : null;
            view ??= machineDirectPageView(byteAddress);
            if (view !== null) {
              if (width === 1) return BigInt(view.getUint8(offset));
              if (width === 2) return BigInt(view.getUint16(offset, true));
              if (width === 4) return BigInt(view.getUint32(offset, true));
              return view.getBigUint64(offset, true);
            }
          }
        }
        return machinePhysicalReadWord(BigInt(bitAddress), width);
      }

      function machinePhysicalWriteWordNumber(bitAddress: number, width: number, value: bigint): void {
        if (!Number.isInteger(width) || width < 1 || width > 8) {
          machineMemoryFail(Zcp3Status.Invalid, "machine memory word width is invalid", BigInt(bitAddress));
        }
        if (width !== 1 && width !== 2 && width !== 4 && width !== 8) {
          for (let index = 0; index < width; index += 1) {
            machinePhysicalWriteWordNumber(
              bitAddress + index * 8,
              1,
              (value >> BigInt(index * 8)) & 0xffn,
            );
          }
          return;
        }
        if (!Number.isSafeInteger(bitAddress) || bitAddress < 0 || bitAddress % 8 !== 0) {
          machineMemoryFail(Zcp3Status.Fault, "machine memory address is not octet aligned", BigInt(bitAddress));
        }
        if (bitAddress === FirmwareBreakWordBitNumber && width === 8) {
          machineFirmwareBreakWrite(bitAddress, width, value);
          machinePhysicalWriteWord(BigInt(bitAddress), width, value);
          return;
        }
        const bits = width * 8;
        const endNum = bitAddress + bits;
        if (endNum <= Machine.LineBits
          && !(bitAddress < InputRingEndBitNum && endNum > InputRingBaseBitNum)
          && !(bitAddress < SmpLockLimitBitNum && endNum > SmpLockBaseBitNum)) {
          const byteAddress = bitAddress / 8;
          const offset = byteAddress & 4095;
          if (offset + width <= 4096) {
            const pageId = Math.floor(byteAddress / 4096);
            let view = pageId === machineLastPageId ? machineLastPageView : null;
            view ??= machineDirectPageView(byteAddress);
            if (view !== null) {
              if (width === 1) {
                view.setUint8(offset, Number(value & 0xffn));
              } else if (width === 2) {
                view.setUint16(offset, Number(value & 0xffffn), true);
              } else if (width === 4) {
                view.setUint32(offset, Number(value & 0xffffffffn), true);
              } else {
                view.setBigUint64(offset, BigInt.asUintN(64, value), true);
              }
              return;
            }
          }
        }
        machinePhysicalWriteWord(BigInt(bitAddress), width, value);
      }

      function makeMachinePhysicalBridgeMapping(): Zcp3MemoryMapping {
        return {
          kind: "bridge",
          start: 0n,
          length: BigInt(Machine.LineBits),
          readable: true,
          writable: true,
          executable: false,
          label: "machine:physical",
          read: (offset: bigint, width: number): bigint => machinePhysicalReadWord(offset, width),
          write: (offset: bigint, value: bigint, width: number): void => {
            machinePhysicalWriteWord(offset, width, value);
          },
          readNumber: (offset: number, width: number): bigint => machinePhysicalReadWordNumber(offset, width),
          writeNumber: (offset: number, value: bigint, width: number): void => {
            machinePhysicalWriteWordNumber(offset, width, value);
          },
          readBytes: (offset: bigint, length: bigint): Uint8Array => machinePhysicalReadSpan(offset, length),
          writeBytes: (offset: bigint, bytes: Uint8Array): void => {
            machinePhysicalWriteSpan(offset, bytes);
          },
          fillBytes: (offset: bigint, length: bigint, value: number): void => {
            machinePhysicalFillSpan(offset, length, value);
          },
          compareBytes: (leftOffset: bigint, rightOffset: bigint, length: bigint): number | null => {
            return machinePhysicalCompareSpan(leftOffset, rightOffset, length);
          },
          moveBytes: (sourceOffset: bigint, destOffset: bigint, length: bigint): boolean => {
            return machinePhysicalMoveSpan(sourceOffset, destOffset, length);
          },
        };
      }

      function nativeDirectEligible(ordinal: number): boolean {
        if (nativeMemoryPort === null) {
          return false;
        }
        const core = cores.get(ordinal);
        /* A firmware OBR program may start on a core that still carries the previous native logo state. */
        if (activeProgram.has(ordinal)) {
          return false;
        }
        if (core === undefined) {
          return false;
        }
        if (core.native !== null && core.installed === null && core.nativeCode !== null) {
          return true;
        }
        /* System ZCP3 kernels run on the CPU thread itself; route their device
           port commands straight to the board seat instead of bouncing through
           the per-core ZAP worker. */
        return core.zcp3System && core.zcp3 !== null && core.installed === null;
      }

      function nativeDirectSpan(
        ordinal: number,
        message: Record<string, unknown>,
        onResult: (record: Record<string, unknown>) => void,
      ): boolean {
        const port = nativeMemoryPort;
        if (port === null || !nativeDirectEligible(ordinal)) {
          return false;
        }
        /* Host service fast path is retired; FastPath perf now observes only
           this native direct-memory port fast path, never a user service reply. */
        if (perfProbeActive) {
          perfCounter(PerfProbeKind.FastPath, 1);
        }
        const tag = nativeMemoryTag + 1;
        nativeMemoryTag = tag;
        nativeMemoryWaits.set(tag, onResult);
        try {
          port.postMessage({ ...message, tag });
        } catch (error: unknown) {
          nativeMemoryWaits.delete(tag);
          onResult({ ok: false, message: error instanceof Error ? error.message : "memory access failed" });
        }
        return true;
      }

      function memoryErrorMessage(record: Record<string, unknown>, fallback: string): string {
        const message = record["message"];
        return typeof message === "string" && message.length > 0 ? message : fallback;
      }

      /** 原生核心的宿主端口不走中间核心工作者；CPU 线程直接问主板并带回同步结果。 */
      function nativeDirectHost(
        ordinal: number,
        message: Record<string, unknown>,
        fallback: string,
      ): Promise<bigint> | null {
        if (!nativeDirectEligible(ordinal)) {
          return null;
        }
        return new Promise<bigint>((resolve, reject): void => {
          const sent = nativeDirectSpan(ordinal, message, (record): void => {
            if (record["ok"] === true) {
              const value = record["value"];
              resolve(typeof value === "bigint" ? value : 0n);
              return;
            }
            reject(new Error(memoryErrorMessage(record, fallback)));
          });
          if (!sent) {
            reject(new Error(fallback));
          }
        });
      }

      function nativeHostNumber(value: bigint): number | null {
        if (value < -16777216n || value > 0xffffffffn) {
          return null;
        }
        return Number(value);
      }

      function nativeHostOffset(value: bigint): number | null {
        if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
          return null;
        }
        return Number(value);
      }

      function readSpan(ordinal: number, address: bigint, length: number): Promise<Uint8Array> {
        if (!Number.isSafeInteger(length) || length < 0) {
          return Promise.reject(new Error("memory access length is out of range"));
        }
        if (length <= ReadChunkOctets) {
          return readSpanOnce(ordinal, address, length);
        }
        return (async (): Promise<Uint8Array> => {
          const out = new Uint8Array(length);
          let offset = 0;
          while (offset < length) {
            const room = length - offset;
            const take = room < ReadChunkOctets ? room : ReadChunkOctets;
            const part = await readSpanOnce(ordinal, address + BigInt(offset) * 8n, take);
            if (part.length !== take) {
              throw new Error("memory access read was short");
            }
            out.set(part, offset);
            offset += take;
          }
          return out;
        })();
      }

      function readSpanOnce(ordinal: number, address: bigint, length: number): Promise<Uint8Array> {
        const lockSpan = smpLockReadSpan(address, length);
        if (lockSpan !== null) {
          return Promise.resolve(lockSpan);
        }
        const core = requireOrdinal(ordinal);
        if (core.zcp3System && core.zcp3 !== null) {
          try {
            return Promise.resolve(core.zcp3.memory.readRange(address, BigInt(length)));
          } catch (error: unknown) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
        if (core.installCut) {
          return Promise.reject(new InstallCut());
        }
        if (core.span !== null || core.deposited !== null || core.pending !== null) {
          installFail("memory access failed");
        }
        return new Promise<Uint8Array>((resolve, reject): void => {
          const direct = nativeDirectSpan(ordinal, { kind: "load-span", address, length }, (record): void => {
            if (record["ok"] === true && record["bytes"] instanceof Uint8Array) {
              resolve(record["bytes"]);
              return;
            }
            reject(new Error(memoryErrorMessage(record, "install memory access failed")));
          });
          if (direct) {
            return;
          }
          core.span = resolve;
          core.spanReject = reject;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 92, 0);
          core.port.postMessage({ kind: "span", address, length });
        });
      }

      /**
       * 程序二进制里的 move。四个寄存器是结果、目的位地址、源位地址、八位组个数。
       * 先按调用前的八位组整段读出，再整段写下，重叠时不会吃到刚写过的字节。
       * 个数为 0 写成 0；为负或大于 268435456 写成 -22。这两种都不读存储。
       * 地址没按 8 位对齐，或越出这颗核心的窗口时，失败且不改结果寄存器。
       */
      async function programMove(ordinal: number, result: number, toReg: number, fromReg: number, countReg: number): Promise<void> {
        requireRegister(result);
        requireRegister(toReg);
        requireRegister(fromReg);
        requireRegister(countReg);
        const to = await peekRegister(ordinal, toReg);
        const from = await peekRegister(ordinal, fromReg);
        const countRaw = await peekRegister(ordinal, countReg);
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const rawBits = countRaw & (width - 1n);
        const count = rawBits >= sign ? rawBits - width : rawBits;
        if (count < 0n || count > 268435456n) {
          await place(ordinal, result, -22n);
          return;
        }
        if (count === 0n) {
          await place(ordinal, result, 0n);
          return;
        }
        if (to < 0n || from < 0n || to % 8n !== 0n || from % 8n !== 0n) {
          fail("move address is not aligned");
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) {
          fail("move length is out of range");
        }
        withinBound(ordinal, to, countNum * 8);
        withinBound(ordinal, from, countNum * 8);
        /* 按 memmove 方向分块执行；单块封顶 1 MiB，任何长度的 move 都不分配全长临时副本。 */
        const spanBits = BigInt(countNum) * 8n;
        const backward = to > from && to < from + spanBits;
        if (!backward) {
          let done = 0;
          while (done < countNum) {
            const take = Math.min(MoveChunkOctets, countNum - done);
            const part = await readSpan(ordinal, from + BigInt(done) * 8n, take);
            if (part.length !== take) {
              fail("move length is out of range");
            }
            await writeSpan(ordinal, to + BigInt(done) * 8n, part);
            done += take;
          }
        } else {
          let remaining = countNum;
          while (remaining > 0) {
            const take = Math.min(MoveChunkOctets, remaining);
            remaining -= take;
            const part = await readSpan(ordinal, from + BigInt(remaining) * 8n, take);
            if (part.length !== take) {
              fail("move length is out of range");
            }
            await writeSpan(ordinal, to + BigInt(remaining) * 8n, part);
          }
        }
        await place(ordinal, result, count);
      }

      /** 源八位组展开成连续的 32 位格子，属性值展开成连续的 64 位。 */
      async function programSpread(
        ordinal: number,
        result: number,
        cellReg: number,
        attrReg: number,
        srcReg: number,
        paintReg: number,
        countReg: number,
      ): Promise<void> {
        requireRegister(result);
        requireRegister(cellReg);
        requireRegister(attrReg);
        requireRegister(srcReg);
        requireRegister(paintReg);
        requireRegister(countReg);
        const cells = await peekRegister(ordinal, cellReg);
        const attrs = await peekRegister(ordinal, attrReg);
        const src = await peekRegister(ordinal, srcReg);
        const paint = await peekRegister(ordinal, paintReg);
        const countRaw = await peekRegister(ordinal, countReg);
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const rawBits = countRaw & (width - 1n);
        const count = rawBits >= sign ? rawBits - width : rawBits;
        if (count < 0n || count > 268435456n) {
          await place(ordinal, result, -22n);
          return;
        }
        if (count === 0n) {
          await place(ordinal, result, 0n);
          return;
        }
        if (cells < 0n || attrs < 0n || src < 0n || cells % 32n !== 0n || attrs % 64n !== 0n || src % 8n !== 0n) {
          await place(ordinal, result, -22n);
          return;
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) {
          await place(ordinal, result, -22n);
          return;
        }
        withinBound(ordinal, cells, countNum * 32);
        withinBound(ordinal, attrs, countNum * 64);
        withinBound(ordinal, src, countNum * 8);
        const octets = await readSpan(ordinal, src, countNum);
        if (octets.length !== countNum) {
          fail("spread length is out of range");
        }
        const cellBytes = new Uint8Array(countNum * 4);
        const attrBytes = new Uint8Array(countNum * 8);
        const attrView = new DataView(attrBytes.buffer);
        const paintLow = Number(paint & 0xffffffffn);
        const paintHigh = Number((paint >> 32n) & 0xffffffffn);
        for (let index = 0; index < countNum; index += 1) {
          cellBytes[index * 4] = octets[index] ?? 0;
          attrView.setUint32(index * 8, paintLow, true);
          attrView.setUint32(index * 8 + 4, paintHigh, true);
        }
        await writeSpan(ordinal, cells, cellBytes);
        await writeSpan(ordinal, attrs, attrBytes);
        await place(ordinal, result, count);
      }

      /** 把同一个八位组的低 8 位写 count 次。个数非法时结果是 -22，不写存储。 */
      async function programRepeat(ordinal: number, result: number, toReg: number, valueReg: number, countReg: number): Promise<void> {
        requireRegister(result);
        requireRegister(toReg);
        requireRegister(valueReg);
        requireRegister(countReg);
        const to = await peekRegister(ordinal, toReg);
        const value = await peekRegister(ordinal, valueReg);
        const countRaw = await peekRegister(ordinal, countReg);
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const rawBits = countRaw & (width - 1n);
        const count = rawBits >= sign ? rawBits - width : rawBits;
        if (count < 0n || count > 268435456n) {
          await place(ordinal, result, -22n);
          return;
        }
        if (count === 0n) {
          await place(ordinal, result, 0n);
          return;
        }
        if (to < 0n || to % 8n !== 0n) {
          fail("repeat address is not aligned");
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) {
          fail("repeat length is out of range");
        }
        withinBound(ordinal, to, countNum * 8);
        const unit = Number(value & 255n);
        let filled = 0;
        while (filled < countNum) {
          const room = countNum - filled;
          const take = room < InstallOctetLimit ? room : InstallOctetLimit;
          const block = new Uint8Array(take);
          block.fill(unit);
          await writeSpan(ordinal, to + BigInt(filled) * 8n, block);
          filled += take;
        }
        await place(ordinal, result, count);
      }

      /** 数连续落在闭区间里的八位组。区间非法时结果是 -22。 */
      async function programSpan(
        ordinal: number,
        result: number,
        addressReg: number,
        countReg: number,
        lowReg: number,
        highReg: number,
      ): Promise<void> {
        requireRegister(result);
        requireRegister(addressReg);
        requireRegister(countReg);
        requireRegister(lowReg);
        requireRegister(highReg);
        const address = await peekRegister(ordinal, addressReg);
        const countRaw = await peekRegister(ordinal, countReg);
        const lowRaw = await peekRegister(ordinal, lowReg);
        const highRaw = await peekRegister(ordinal, highReg);
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const decode = (raw: bigint): bigint => {
          const bits = raw & (width - 1n);
          return bits >= sign ? bits - width : bits;
        };
        const count = decode(countRaw);
        const low = decode(lowRaw);
        const high = decode(highRaw);
        if (count < 0n || count > 268435456n || low < 0n || low > 255n || high < 0n || high > 255n) {
          await place(ordinal, result, -22n);
          return;
        }
        if (count === 0n || low > high) {
          await place(ordinal, result, 0n);
          return;
        }
        if (address < 0n || address % 8n !== 0n) {
          fail("span address is not aligned");
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) {
          fail("span length is out of range");
        }
        withinBound(ordinal, address, countNum * 8);
        const lowNum = Number(low);
        const highNum = Number(high);
        let matched = 0;
        while (matched < countNum) {
          const room = countNum - matched;
          const take = room < InstallOctetLimit ? room : InstallOctetLimit;
          const part = await readSpan(ordinal, address + BigInt(matched) * 8n, take);
          if (part.length !== take) {
            fail("span length is out of range");
          }
          for (const octet of part) {
            if (octet < lowNum || octet > highNum) {
              await place(ordinal, result, BigInt(matched));
              return;
            }
            matched += 1;
          }
        }
        await place(ordinal, result, BigInt(matched));
      }

      /** 按 mode 扫 count 个八位组。语义写在 ZerOS-PRO/Hardware/Memory/memory.mr 的 scan 声明旁。 */
      /** memory::compare：无符号八位组字典序，返回 -1 / 0 / 1。整段读回后一次比较，不逐字节往返。 */
      async function programCompare(
        ordinal: number,
        result: number,
        leftReg: number,
        rightReg: number,
        countReg: number,
      ): Promise<void> {
        requireRegister(result);
        requireRegister(leftReg);
        requireRegister(rightReg);
        requireRegister(countReg);
        const left = await peekRegister(ordinal, leftReg);
        const right = await peekRegister(ordinal, rightReg);
        const countRaw = await peekRegister(ordinal, countReg);
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const bits = countRaw & (width - 1n);
        const count = bits >= sign ? bits - width : bits;
        if (count < 0n || count > 268435456n) {
          await place(ordinal, result, -22n);
          return;
        }
        if (count === 0n) {
          await place(ordinal, result, 0n);
          return;
        }
        if (left < 0n || right < 0n || left % 8n !== 0n || right % 8n !== 0n) {
          fail("compare address is not aligned");
        }
        const total = Number(count);
        if (!Number.isSafeInteger(total) || total < 1) {
          fail("compare length is out of range");
        }
        withinBound(ordinal, left, total * 8);
        withinBound(ordinal, right, total * 8);
        let done = 0;
        let answer = 0n;
        while (done < total) {
          const room = total - done;
          const take = room < 1048576 ? room : 1048576;
          const a = await readSpan(ordinal, left + BigInt(done) * 8n, take);
          const b = await readSpan(ordinal, right + BigInt(done) * 8n, take);
          if (a.length !== take || b.length !== take) {
            fail("compare length is out of range");
          }
          const order = compareOctets(a, b);
          if (order !== 0) {
            answer = BigInt(order);
            break;
          }
          done += take;
        }
        await place(ordinal, result, answer);
      }

      /**
       * memory::sum16：RFC1071 单补码 16 位校验和累加器（不取反）。
       * 输入按大端 16 位字；末尾奇数字节作为高八位、低八位为 0。
       * seed 按无符号 64 位折叠加入；非法个数写 -22 且不读存储，个数 0 写 fold16(seed)。
       * 地址没按 8 位对齐或越出窗口时失败且不改结果寄存器。
       */
      async function programSum16(
        ordinal: number,
        result: number,
        addressReg: number,
        countReg: number,
        seedReg: number,
      ): Promise<void> {
        requireRegister(result);
        requireRegister(addressReg);
        requireRegister(countReg);
        requireRegister(seedReg);
        const address = await peekRegister(ordinal, addressReg);
        const countRaw = await peekRegister(ordinal, countReg);
        const seedRaw = await peekRegister(ordinal, seedReg);
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const bits = countRaw & (width - 1n);
        const count = bits >= sign ? bits - width : bits;
        if (count < 0n || count > 268435456n) {
          await place(ordinal, result, -22n);
          return;
        }
        const seed = seedRaw & (width - 1n);
        let sum = fold16(seed);
        if (count === 0n) {
          await place(ordinal, result, BigInt(sum));
          return;
        }
        if (address < 0n || address % 8n !== 0n) {
          fail("sum16 address is not aligned");
        }
        const total = Number(count);
        if (!Number.isSafeInteger(total) || total < 1) {
          fail("sum16 length is out of range");
        }
        withinBound(ordinal, address, total * 8);
        /* 1 MiB 是偶数长度：除最后一块外，相邻 16 位字不会跨块错位。 */
        const chunk = 1048576;
        let done = 0;
        while (done < total) {
          const room = total - done;
          const take = room < chunk ? room : chunk;
          const part = await readSpan(ordinal, address + BigInt(done) * 8n, take);
          if (part.length !== take) {
            fail("sum16 length is out of range");
          }
          sum = sum16Octets(part, BigInt(sum));
          done += take;
        }
        await place(ordinal, result, BigInt(sum));
      }

      async function programScan(
        ordinal: number,
        result: number,
        addressReg: number,
        countReg: number,
        modeReg: number,
        stateReg: number,
      ): Promise<void> {
        requireRegister(result);
        requireRegister(addressReg);
        requireRegister(countReg);
        requireRegister(modeReg);
        requireRegister(stateReg);
        const address = await peekRegister(ordinal, addressReg);
        const countRaw = await peekRegister(ordinal, countReg);
        const modeRaw = await peekRegister(ordinal, modeReg);
        const stateRaw = await peekRegister(ordinal, stateReg);
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const decode = (raw: bigint): bigint => {
          const bits = raw & (width - 1n);
          return bits >= sign ? bits - width : bits;
        };
        const count = decode(countRaw);
        const mode = decode(modeRaw);
        const modeNum = Number(mode);
        const state = decode(stateRaw);
        if (count < 0n || count > 268435456n || mode < 0n || mode > 7n) {
          await place(ordinal, result, -22n);
          return;
        }
        if (mode === 7n && (state < 0n || state % 64n !== 0n)) {
          fail("scan state is not aligned");
        }
        if (count === 0n) {
          await place(ordinal, result, 0n);
          return;
        }
        if (address < 0n || address % 8n !== 0n) {
          fail("scan address is not aligned");
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) {
          fail("scan length is out of range");
        }
        withinBound(ordinal, address, countNum * 8);
        let lines = 0;
        let words = 0;
        let longest = 0;
        let nonPrintable = 0;
        let matched = 0;
        let inWord = (state & 1n) === 1n ? 1 : 0;
        let currentLine = Number(state & 0xffffffffn);
        let need = Number(state & 3n);
        let got = Number((state >> 2n) & 3n);
        let lo = 128 + Number((state >> 4n) & 63n);
        let hi = 128 + Number((state >> 10n) & 63n);
        let chars = 0;
        const target = Number(state & 0xffn);
        /* mode 6：state 低 8 位是分隔符，高位是目标第几个。返回（分隔符总数 << 32）| 前缀长度。 */
        let foundPrefix = 0;
        let foundCount = 0;
        const findDelim = Number(state & 0xffn);
        const findTarget = Number(state >> 8n);
        /* mode 7：一次扫描同时算行、词、字符和最长行；state 指向 7 个 64 位字。 */
        let allInWord = 0;
        let allCurrentLine = 0;
        let allNeed = 0;
        let allGot = 0;
        let allLo = 128;
        let allHi = 191;
        let allLines = 0;
        let allWords = 0;
        let allChars = 0;
        let allLongest = 0;
        if (modeNum === 7) {
          const words = await readWords(ordinal, state, 7);
          allInWord = Number((words[0] ?? 0n) & 1n);
          allCurrentLine = Number((words[1] ?? 0n) & 0xffffffffn);
          const charState = Number((words[2] ?? 0n) & 0xffffn);
          allNeed = charState & 3;
          allGot = (charState >> 2) & 3;
          allLo = 128 + ((charState >> 4) & 63);
          allHi = 128 + ((charState >> 10) & 63);
          allLines = Number(words[3] ?? 0n);
          allWords = Number(words[4] ?? 0n);
          allChars = Number(words[5] ?? 0n);
          allLongest = Number(words[6] ?? 0n);
        }
        let done = 0;
        while (done < countNum) {
          const room = countNum - done;
          const take = room < InstallOctetLimit ? room : InstallOctetLimit;
          const part = await readSpan(ordinal, address + BigInt(done) * 8n, take);
          if (part.length !== take) {
            fail("scan length is out of range");
          }
          if (modeNum === 0) {
            lines += scanCountLines(part);
          } else if (modeNum === 4) {
            nonPrintable += scanCountOther(part);
          } else if (modeNum === 5) {
            matched += scanCountByte(part, target);
          } else if (modeNum === 6) {
            const packedPart = scanDelimiter(part, findDelim, findTarget);
            const partCount = Number(packedPart >> 32n);
            const partPrefix = Number(packedPart & 0xffffffffn);
            if (foundPrefix === 0 && partPrefix > 0) {
              foundPrefix = done + partPrefix;
            }
            foundCount += partCount;
          } else {
          for (const octetValue of part) {
            const octet = octetValue;
            if (modeNum === 1) {
              const blank = octet === 9 || octet === 10 || octet === 11 || octet === 12 || octet === 13 || octet === 32;
              if (!blank) {
                if (inWord === 0) {
                  words += 1;
                  inWord = 1;
                }
              } else {
                inWord = 0;
              }
            } else if (modeNum === 2) {
              if (octet === 10) {
                if (currentLine > longest) longest = currentLine;
                currentLine = 0;
              } else {
                currentLine += 1;
              }
            } else if (modeNum === 3) {
              let again = true;
              while (again) {
                again = false;
                if (need > 0) {
                  if (octet >= lo && octet <= hi) {
                    got += 1;
                    need -= 1;
                    if (need === 0) {
                      chars += 1;
                      got = 0;
                    } else {
                      lo = 128;
                      hi = 191;
                    }
                  } else {
                    chars += got;
                    got = 0;
                    need = 0;
                    again = true;
                  }
                } else if (octet < 128) {
                  chars += 1;
                } else if (octet < 194) {
                  chars += 1;
                } else if (octet < 224) {
                  need = 1;
                  got = 1;
                  lo = 128;
                  hi = 191;
                } else if (octet === 224) {
                  need = 2;
                  got = 1;
                  lo = 160;
                  hi = 191;
                } else if (octet < 237) {
                  need = 2;
                  got = 1;
                  lo = 128;
                  hi = 191;
                } else if (octet === 237) {
                  need = 2;
                  got = 1;
                  lo = 128;
                  hi = 159;
                } else if (octet < 240) {
                  need = 2;
                  got = 1;
                  lo = 128;
                  hi = 191;
                } else if (octet === 240) {
                  need = 3;
                  got = 1;
                  lo = 144;
                  hi = 191;
                } else if (octet < 244) {
                  need = 3;
                  got = 1;
                  lo = 128;
                  hi = 191;
                } else if (octet === 244) {
                  need = 3;
                  got = 1;
                  lo = 128;
                  hi = 143;
                } else {
                  chars += 1;
                }
              }
            } else if (modeNum === 7) {
              if (octet === 10) {
                allLines += 1;
                if (allCurrentLine > allLongest) allLongest = allCurrentLine;
                allCurrentLine = 0;
              } else {
                allCurrentLine += 1;
              }
              const blank = octet === 9 || octet === 10 || octet === 11 || octet === 12 || octet === 13 || octet === 32;
              if (!blank) {
                if (allInWord === 0) {
                  allWords += 1;
                  allInWord = 1;
                }
              } else {
                allInWord = 0;
              }
              let again = true;
              while (again) {
                again = false;
                if (allNeed > 0) {
                  if (octet >= allLo && octet <= allHi) {
                    allGot += 1;
                    allNeed -= 1;
                    if (allNeed === 0) {
                      allChars += 1;
                      allGot = 0;
                    } else {
                      allLo = 128;
                      allHi = 191;
                    }
                  } else {
                    allChars += allGot;
                    allGot = 0;
                    allNeed = 0;
                    again = true;
                  }
                } else if (octet < 128) {
                  allChars += 1;
                } else if (octet < 194) {
                  allChars += 1;
                } else if (octet < 224) {
                  allNeed = 1;
                  allGot = 1;
                  allLo = 128;
                  allHi = 191;
                } else if (octet === 224) {
                  allNeed = 2;
                  allGot = 1;
                  allLo = 160;
                  allHi = 191;
                } else if (octet < 237) {
                  allNeed = 2;
                  allGot = 1;
                  allLo = 128;
                  allHi = 191;
                } else if (octet === 237) {
                  allNeed = 2;
                  allGot = 1;
                  allLo = 128;
                  allHi = 159;
                } else if (octet < 240) {
                  allNeed = 2;
                  allGot = 1;
                  allLo = 128;
                  allHi = 191;
                } else if (octet === 240) {
                  allNeed = 3;
                  allGot = 1;
                  allLo = 144;
                  allHi = 191;
                } else if (octet < 244) {
                  allNeed = 3;
                  allGot = 1;
                  allLo = 128;
                  allHi = 191;
                } else if (octet === 244) {
                  allNeed = 3;
                  allGot = 1;
                  allLo = 128;
                  allHi = 143;
                } else {
                  allChars += 1;
                }
              }
            }
          }
          }
          done += take;
        }
        if (modeNum === 7) {
          const charState = BigInt(allNeed) | (BigInt(allGot) << 2n) | (BigInt(allLo - 128) << 4n) | (BigInt(allHi - 128) << 10n);
          await writeWords(ordinal, state, [
            BigInt(allInWord),
            BigInt(allCurrentLine),
            charState,
            BigInt(allLines),
            BigInt(allWords),
            BigInt(allChars),
            BigInt(allLongest),
          ]);
          await place(ordinal, result, 0n);
          return;
        }
        let packed = 0n;
        if (modeNum === 0) {
          packed = BigInt(lines);
        } else if (modeNum === 1) {
          packed = (BigInt(words) << 1n) | BigInt(inWord);
        } else if (modeNum === 2) {
          packed = (BigInt(longest) << 32n) | BigInt(currentLine);
        } else if (modeNum === 3) {
          const next = BigInt(need) | (BigInt(got) << 2n) | (BigInt(lo - 128) << 4n) | (BigInt(hi - 128) << 10n);
          packed = (next << 32n) | BigInt(chars);
        } else if (modeNum === 4) {
          packed = BigInt(nonPrintable);
        } else if (modeNum === 5) {
          packed = BigInt(matched);
        } else {
          packed = (BigInt(foundCount) << 32n) | BigInt(foundPrefix);
        }
        await place(ordinal, result, packed);
      }

      /**
       * ZCP3 scanv：读 12 字状态，按块扫描，只在整段成功后写回。
       * 非法 UTF-8 返回 INVALID(-22)，计数越界返回 OVERFLOW(-75)，状态保持不变。
       */
      async function programScanv(
        ordinal: number,
        result: number,
        addressReg: number,
        countReg: number,
        stateReg: number,
        needleReg: number,
      ): Promise<void> {
        requireRegister(result);
        requireRegister(addressReg);
        requireRegister(countReg);
        requireRegister(stateReg);
        requireRegister(needleReg);
        const address = await peekRegister(ordinal, addressReg);
        const countRaw = await peekRegister(ordinal, countReg);
        const state = await peekRegister(ordinal, stateReg);
        const needleRaw = await peekRegister(ordinal, needleReg);
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const decode = (raw: bigint): bigint => {
          const bits = raw & (width - 1n);
          return bits >= sign ? bits - width : bits;
        };
        const count = decode(countRaw);
        const needle = decode(needleRaw);
        if (count < 0n || count > 268435456n || needle < 0n || needle > 255n) {
          await place(ordinal, result, -22n);
          return;
        }
        if (count === 0n) {
          await place(ordinal, result, 0n);
          return;
        }
        if (address < 0n || address % 8n !== 0n) {
          fail("scanv address is not aligned");
        }
        if (state < 0n || state % 64n !== 0n) {
          fail("scanv state is not aligned");
        }
        const stateEnd = state + BigInt(ScanvWords) * 64n;
        const dataEnd = address + count * 8n;
        if (state < dataEnd && address < stateEnd) {
          await place(ordinal, result, -22n);
          return;
        }
        const initial = await readWords(ordinal, state, ScanvWords);
        if (initial.length !== ScanvWords) {
          fail("scanv state length is out of range");
        }
        initial[11] = needle;
        let current: readonly bigint[] = initial;
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) {
          fail("scanv length is out of range");
        }
        let done = 0;
        while (done < countNum) {
          const room = countNum - done;
          const take = room < InstallOctetLimit ? room : InstallOctetLimit;
          const part = await readSpan(ordinal, address + BigInt(done) * 8n, take);
          if (part.length !== take) {
            fail("scanv length is out of range");
          }
          const outcome = scanvBytes(part, current);
          if (!outcome.ok) {
            await place(ordinal, result, BigInt(outcome.status));
            return;
          }
          current = outcome.state;
          done += take;
        }
        await writeWords(ordinal, state, current);
        await place(ordinal, result, 0n);
      }

      /** 读 count 个 64 位字。位地址按 64 对齐，字与字相隔 64 位。 */
      async function readWords(ordinal: number, bit: bigint, count: number): Promise<bigint[]> {
        const bytes = await readSpan(ordinal, bit, count * 8);
        if (bytes.length !== count * 8) {
          fail("limb length is out of range");
        }
        const words: bigint[] = [];
        for (let index = 0; index < count; index += 1) {
          let value = 0n;
          for (let byte = 0; byte < 8; byte += 1) {
            value |= BigInt(bytes[index * 8 + byte] ?? 0) << BigInt(byte * 8);
          }
          words.push(value);
        }
        return words;
      }

      async function writeWords(ordinal: number, bit: bigint, words: readonly bigint[]): Promise<void> {
        const bytes = new Uint8Array(words.length * 8);
        const mask = (1n << 64n) - 1n;
        for (let index = 0; index < words.length; index += 1) {
          let value = (words[index] ?? 0n) & mask;
          for (let byte = 0; byte < 8; byte += 1) {
            bytes[index * 8 + byte] = Number(value & 255n);
            value >>= 8n;
          }
        }
        await writeSpan(ordinal, bit, bytes);
      }

      async function limbCount(ordinal: number, result: number, countReg: number, limit: bigint): Promise<number | null> {
        const width = 1n << 64n;
        const sign = 1n << 63n;
        const raw = (await peekRegister(ordinal, countReg)) & (width - 1n);
        const count = raw >= sign ? raw - width : raw;
        if (count < 0n || count > limit) {
          await place(ordinal, result, -22n);
          return null;
        }
        if (count === 0n) {
          await place(ordinal, result, 0n);
          return null;
        }
        const countNum = Number(count);
        if (!Number.isSafeInteger(countNum) || countNum < 1) {
          fail("limb length is out of range");
        }
        return countNum;
      }

      /**
       * 链接映像上的 prod。先读左右两段，再写 2n 个字。
       * 字数非法时结果是 -22，地址不对则失败且不改结果。
       */
      async function programProd(ordinal: number, result: number, destReg: number, leftReg: number, rightReg: number, countReg: number): Promise<void> {
        requireRegister(result);
        requireRegister(destReg);
        requireRegister(leftReg);
        requireRegister(rightReg);
        requireRegister(countReg);
        const countNum = await limbCount(ordinal, result, countReg, 32n);
        if (countNum === null) {
          return;
        }
        const dest = await peekRegister(ordinal, destReg);
        const left = await peekRegister(ordinal, leftReg);
        const right = await peekRegister(ordinal, rightReg);
        if (dest < 0n || left < 0n || right < 0n || dest % 8n !== 0n || left % 8n !== 0n || right % 8n !== 0n) {
          fail("prod address is not aligned");
        }
        withinBound(ordinal, left, countNum * 64);
        withinBound(ordinal, right, countNum * 64);
        withinBound(ordinal, dest, countNum * 128);
        const leftWords = await readWords(ordinal, left, countNum);
        const rightWords = await readWords(ordinal, right, countNum);
        const mask = (1n << 64n) - 1n;
        const out: bigint[] = [];
        for (let limb = 0; limb < countNum * 2; limb += 1) {
          let sum = 0n;
          for (let leftIndex = 0; leftIndex < countNum; leftIndex += 1) {
            const rightIndex = limb - leftIndex;
            if (rightIndex >= 0 && rightIndex < countNum) {
              sum = (sum + (leftWords[leftIndex] ?? 0n) * (rightWords[rightIndex] ?? 0n)) & mask;
            }
          }
          out.push(sum);
        }
        await writeWords(ordinal, dest, out);
        await place(ordinal, result, BigInt(countNum));
      }

      /** 链接映像上的 mac。目的字加上标量与源字的低 64 位乘积。 */
      async function programMac(ordinal: number, result: number, destReg: number, scalarReg: number, srcReg: number, countReg: number): Promise<void> {
        requireRegister(result);
        requireRegister(destReg);
        requireRegister(scalarReg);
        requireRegister(srcReg);
        requireRegister(countReg);
        const countNum = await limbCount(ordinal, result, countReg, 4096n);
        if (countNum === null) {
          return;
        }
        const dest = await peekRegister(ordinal, destReg);
        const src = await peekRegister(ordinal, srcReg);
        const scalar = await peekRegister(ordinal, scalarReg);
        if (dest < 0n || src < 0n || dest % 8n !== 0n || src % 8n !== 0n) {
          fail("mac address is not aligned");
        }
        withinBound(ordinal, dest, countNum * 64);
        withinBound(ordinal, src, countNum * 64);
        const old = await readWords(ordinal, dest, countNum);
        const from = await readWords(ordinal, src, countNum);
        const mask = (1n << 64n) - 1n;
        const out = old.map((value, index) => (value + scalar * (from[index] ?? 0n)) & mask);
        await writeWords(ordinal, dest, out);
        await place(ordinal, result, BigInt(countNum));
      }

      /** 链接映像上的 wxor。按 64 位字把源异或进目的。 */
      async function programWxor(ordinal: number, result: number, destReg: number, srcReg: number, countReg: number): Promise<void> {
        requireRegister(result);
        requireRegister(destReg);
        requireRegister(srcReg);
        requireRegister(countReg);
        const countNum = await limbCount(ordinal, result, countReg, 4096n);
        if (countNum === null) {
          return;
        }
        const dest = await peekRegister(ordinal, destReg);
        const src = await peekRegister(ordinal, srcReg);
        if (dest < 0n || src < 0n || dest % 8n !== 0n || src % 8n !== 0n) {
          fail("wxor address is not aligned");
        }
        withinBound(ordinal, dest, countNum * 64);
        withinBound(ordinal, src, countNum * 64);
        const length = countNum * 8;
        const old = await readSpan(ordinal, dest, length);
        const from = await readSpan(ordinal, src, length);
        if (old.length !== length || from.length !== length) {
          fail("limb length is out of range");
        }
        /* 按字节异或与 64 位字异或逐位相同，不需要逐字拼 BigInt。 */
        const out = new Uint8Array(length);
        for (let index = 0; index < length; index += 1) {
          out[index] = (old[index] ?? 0) ^ (from[index] ?? 0);
        }
        await writeSpan(ordinal, dest, out);
        await place(ordinal, result, BigInt(countNum));
      }

      /** 把目标核心的 8 个寄存器写成给出的整数。目标这时是停止的。 */
      function plantRegisters(ordinal: number, words: readonly bigint[]): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (core.planted !== null || core.pending !== null || words.length !== RegisterCount) {
          installFail("target core is not halted");
        }
        return new Promise((resolve, reject): void => {
          core.planted = (ok: boolean): void => {
            if (ok) {
              resolve();
              return;
            }
            reject(new Error("restore registers failed"));
          };
          core.port.postMessage({ kind: "plant", words: words.slice() });
        });
      }

      /** 从核心的回答里取出私有八位组。对不上时返回空，调用方让这条指令失败。 */
      function privateOctets(record: Record<string, unknown>): PrivateOctets | null {
        const addresses = record["addresses"];
        const bytes = record["bytes"];
        const scratch = record["scratch"];
        const frame = record["frame"];
        if (!Array.isArray(addresses) || !Array.isArray(bytes) || addresses.length !== bytes.length) {
          return null;
        }
        if (!Array.isArray(scratch) || typeof frame !== "bigint") {
          return null;
        }
        const keys: bigint[] = [];
        for (const item of addresses) {
          if (typeof item !== "bigint") {
            return null;
          }
          keys.push(item);
        }
        const octets: number[] = [];
        for (const item of bytes) {
          if (typeof item !== "number" || !Number.isInteger(item) || item < 0 || item > 255) {
            return null;
          }
          octets.push(item);
        }
        const words: bigint[] = [];
        for (const item of scratch) {
          if (typeof item !== "bigint") {
            return null;
          }
          words.push(item);
        }
        return { addresses: keys, bytes: octets, scratch: words, frameHeld: record["frameHeld"] === true, frame };
      }

      /** 读出目标核心上别人看不见的写入。不改那颗核心。 */
      function readPrivate(ordinal: number): Promise<PrivateOctets> {
        const core = requireOrdinal(ordinal);
        if (core.cached !== null || core.pending !== null) {
          contextFail("capture", "target core is not halted");
        }
        return new Promise((resolve, reject): void => {
          core.cached = resolve;
          core.cacheReject = reject;
          core.port.postMessage({ kind: "cache" });
        });
      }

      /** 用槽里的私有写入替换目标。核对失败时核心上的原表不动，这条指令失败。 */
      function plantPrivate(ordinal: number, cache: PrivateOctets): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (core.cachePlanted !== null || core.pending !== null) {
          contextFail("restore", "target core is not halted");
        }
        return new Promise((resolve, reject): void => {
          core.cachePlanted = (ok: boolean): void => {
            if (ok) {
              resolve();
              return;
            }
            reject(new Error("restore private bytes failed"));
          };
          core.port.postMessage({
            kind: "cache-plant",
            addresses: cache.addresses.slice(),
            bytes: cache.bytes.slice(),
            scratch: cache.scratch.slice(),
            frameHeld: cache.frameHeld,
            frame: cache.frame,
          });
        });
      }

      /** 装入或卸下成功后清掉上一份程序留下的私有写入。 */
      /** 把装入后的入口 kSp 值直接放进核心私有窗口缓存，第一次 prologue 就能读到。 */
      /** Direct shared-RAM write for install seeding when the target pages are mapped. */
      function directRamWriteSpan(address: bigint, bytes: Uint8Array): boolean {
        if (address < 0n || (address & 7n) !== 0n) {
          return false;
        }
        const endBit = address + BigInt(bytes.length) * 8n;
        if (endBit > BigInt(Machine.LineBits)) {
          return false;
        }
        if (address < SmpLockLimitBitBig && endBit > SmpLockBaseBitBig) {
          return false;
        }
        if (address < InputRingEndBitBig && endBit > InputRingBaseBitBig) {
          return false;
        }
        const startByte = address / 8n;
        let offset = 0;
        while (offset < bytes.length) {
          const page = RamPagePoolRoot.Hardware.Memory.ramPageBytes(startByte + BigInt(offset));
          if (page === null) {
            return false;
          }
          const pageOffset = Number((startByte + BigInt(offset)) & 4095n);
          let take = 4096 - pageOffset;
          if (take > bytes.length - offset) {
            take = bytes.length - offset;
          }
          offset += take;
        }
        offset = 0;
        while (offset < bytes.length) {
          const byteAddress = startByte + BigInt(offset);
          const page = RamPagePoolRoot.Hardware.Memory.ramPageBytes(byteAddress);
          if (page === null) {
            return false;
          }
          const pageOffset = Number(byteAddress & 4095n);
          let take = 4096 - pageOffset;
          if (take > bytes.length - offset) {
            take = bytes.length - offset;
          }
          page.set(bytes.subarray(offset, offset + take), pageOffset);
          offset += take;
        }
        return true;
      }

      function seedPrivate(ordinal: number, address: bigint, bytes: Uint8Array): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (core.cacheSeeded !== null || core.pending !== null) {
          installFail("target core is not halted");
        }
        return new Promise((resolve, reject): void => {
          core.cacheSeeded = (ok: boolean): void => {
            if (ok) {
              resolve();
              return;
            }
            reject(new Error("seed private bytes failed"));
          };
          core.port.postMessage({ kind: "cache-seed", address, bytes: bytes.slice() });
        });
      }

      function wordOctets(value: bigint): Uint8Array {
        const octets = new Uint8Array(8);
        let rest = value;
        for (let index = 0; index < 8; index += 1) {
          octets[index] = Number(rest & 0xffn);
          rest >>= 8n;
        }
        return octets;
      }

      /** 旧布局任务恢复/装入后保证 kSp 单元非 0；内存与私有缓存同时落地。 */
      async function seedLegacyStack(target: number, cache: PrivateOctets | null): Promise<void> {
        const core = requireOrdinal(target);
        if (core.boundLength < BigInt(Machine.SlotBits)) {
          return;
        }
        const floor = BigInt(RelocateDataFloor);
        const cell = core.boundOrigin + BigInt(Machine.UserSpAtBits) - floor;
        const top = core.boundOrigin + BigInt(Machine.UserStackAtBits) - floor;
        if (cell < core.boundOrigin || cell + 64n > core.boundOrigin + core.boundLength) {
          return;
        }
        const base = cell / 8n;
        let cached = -1n;
        if (cache !== null && cache.addresses.length === cache.bytes.length) {
          let word = 0n;
          let present = true;
          for (let index = 0; index < 8; index += 1) {
            const key = base + BigInt(index);
            const at = cache.addresses.findIndex((item) => item === key);
            if (at < 0) {
              present = false;
              break;
            }
            word |= BigInt(cache.bytes[at] ?? 0) << BigInt(index * 8);
          }
          if (present) {
            cached = word;
          }
        }
        if (cached > 0n) {
          await writeSpan(target, cell, wordOctets(cached));
          return;
        }
        const memory = await readSpan(target, cell, 8);
        let stored = 0n;
        for (let index = 7; index >= 0; index -= 1) {
          stored = (stored << 8n) | BigInt(memory[index] ?? 0);
        }
        const value = stored !== 0n ? stored : top;
        await writeSpan(target, cell, wordOctets(value));
        await seedPrivate(target, cell, wordOctets(value));
      }

      function clearPrivate(ordinal: number, name: "install" | "release"): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (core.cachePlanted !== null || core.pending !== null) {
          fail(`${name} target core is not halted`);
        }
        return new Promise((resolve, reject): void => {
          core.cachePlanted = (ok: boolean): void => {
            if (ok) {
              resolve();
              return;
            }
            reject(new Error(`${name} private bytes failed`));
          };
          core.port.postMessage({ kind: "cache-clear" });
        });
      }

      /** 官方标定的上下文槽。槽留下寄存器、下一条、已装入序列，以及别人读不到的写入。槽不是进程。
       *  0..255 与旧 reap 变体 256..511 保持原义；调度器扩展槽从 512 起按需在宿主槽数组里分配。 */
      const OfficialContextSlotCount = OfficialSlotCount;
      const LegacyReapSlotLimit = OfficialContextSlotCount * 2;
      const ContextSlotLimit = 65536;

      /** 一颗核心上别人读不到的八位组、临时字和帧字。地址不换算到别的核心。 */
      interface PrivateOctets {
        addresses: readonly bigint[];
        bytes: readonly number[];
        scratch: readonly bigint[];
        frameHeld: boolean;
        frame: bigint;
      }

      interface HeldContext {
        filled: boolean;
        cursor: number | null;
        registers: readonly bigint[];
        steps: InstructionRoot.Hardware.Cpu.CpuInstruction[];
        installedKey: string | null;
        exports: ProgramSymbol[];
        imports: ProgramSymbol[];
        stopKind: number;
        sliceQuota: number;
        sliceLeft: number;
        svcDest: number | null;
        latch: bigint | null;
        cache: PrivateOctets;
        native: NativeState | null;
        nativeReply: number | null;
        nativeWindow: bigint | null;
        nativeCode: Uint8Array | null;
        nativeBase: bigint | null;
        nativeGeneration: number;
        nativeArmed: boolean;
      }

      const emptyCache: PrivateOctets = { addresses: [], bytes: [], scratch: [], frameHeld: false, frame: 0n };

      function emptyContext(): HeldContext {
        return {
          filled: false,
          cursor: null,
          registers: [],
          steps: [],
          installedKey: null,
          exports: [],
          imports: [],
          stopKind: 0,
          sliceQuota: 0,
          sliceLeft: 0,
          svcDest: null,
          latch: null,
          cache: emptyCache,
          native: null,
          nativeReply: null,
          nativeWindow: null,
          nativeCode: null,
          nativeBase: null,
          nativeGeneration: 0,
          nativeArmed: false,
        };
      }

      const contextSlots: (HeldContext | undefined)[] = [];

      function contextStorage(slot: number): HeldContext {
        let held = contextSlots[slot];
        if (held === undefined) {
          held = emptyContext();
          contextSlots[slot] = held;
        }
        return held;
      }

      function copyNative(frame: NativeState | null): NativeState | null {
        if (frame === null) {
          return null;
        }
        return {
          reg: frame.reg.slice(),
          rip: frame.rip,
          cf: frame.cf,
          zf: frame.zf,
          sf: frame.sf,
          of: frame.of,
          pf: frame.pf,
          compat: frame.compat,
          fsbase: frame.fsbase,
        };
      }

      /** 读出这颗核心的原生帧。没有时是空。返回的是副本。 */
      export function readNativeFrame(ordinal: number): NativeState | null {
        return copyNative(requireOrdinal(ordinal).native);
      }

      /** 换上原生帧。传入空就是清掉。核心可以正在执行，调用方自己保证没有两条取指同时进行。 */
      export function adoptNativeFrame(ordinal: number, frame: NativeState | null): void {
        requireOrdinal(ordinal).native = copyNative(frame);
      }

      /**
       * 让一颗没有 ZAP 序列的核心进入执行中，好让原生取指使用它的访存。
       * 不启动指令数组。已有装入序列时失败，避免和那一段抢同一颗核心。
       */
      export function beginNative(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        if (core.state !== CoreStateHalted || sequenceBusy.has(ordinal) || core.installed !== null) {
          fail("native core is not free");
        }
        core.state = CoreStateRunning;
        core.port.postMessage({ kind: "state", running: true });
      }

      /** 原生取指结束。核心回到停止，不改 ZAP 寄存器。 */
      export function endNative(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        if (core.state !== CoreStateRunning || sequenceBusy.has(ordinal)) {
          fail("native core is not free");
        }
        core.state = CoreStateHalted;
        core.port.postMessage({ kind: "state", running: false });
      }

      /** 记下这段原生指令从哪个位地址开始。调度续跑时按它把字节读回来。 */
      export function noteNativeWindow(ordinal: number, baseBit: bigint): void {
        requireOrdinal(ordinal).nativeWindow = baseBit;
      }

      /** 这段原生指令的窗口起点。没有时是空。 */
      export function readNativeWindow(ordinal: number): bigint | null {
        return requireOrdinal(ordinal).nativeWindow;
      }

      /** Host-only M2c test bridge: restore the "no native window" state. */
      export function clearNativeWindow(ordinal: number): void {
        requireOrdinal(ordinal).nativeWindow = null;
      }

      /** 这颗核最近一次 pass() 时的窗口起点。没有记录时是 0。 */
      export function readPassOrigin(ordinal: number): bigint {
        return requireOrdinal(ordinal).passOrigin;
      }

      /** 调用方此刻的窗口起点。服务 28 就在这条 svc 上读退出码。 */
      export function readBoundOrigin(ordinal: number): bigint {
        return requireOrdinal(ordinal).boundOrigin;
      }

      /** 调用者当前窗口的长度，位。原生监督核在取走调用时要按这个范围丢掉旧的读缓存。 */
      export function readBoundLength(ordinal: number): bigint {
        return requireOrdinal(ordinal).boundLength;
      }

      /** 取指模块加载时接上续跑。调度发现原生系统调用的回复后调用它。 */
      export function bindNativeResume(resume: (ordinal: number) => Promise<void>): void {
        nativeResume = resume;
      }

      /** 原生取指模块的页缓存作废入口。由 NativeCore 在加载时接上。 */
      let nativeForgetHook: ((ordinal: number, address: bigint, bytes: number) => void) | null = null;

      export function bindNativeForget(hook: (ordinal: number, address: bigint, bytes: number) => void): void {
        nativeForgetHook = hook;
      }

      /** 宿主改了共享内存，目标核的原生页缓存和解释器读缓存都要丢掉这一段。 */
      export function nativeForgetRange(ordinal: number, address: bigint, bytes: number): void {
        nativeForgetHook?.(ordinal, address, bytes);
        const core = cores.get(ordinal);
        if (core !== undefined) {
          core.port.postMessage({ kind: "forget-reads" });
        }
      }

      /** 整段原生映像的执行。由取指模块在加载时接上。 */
      let nativeImageRun: ((ordinal: number) => Promise<void>) | null = null;

      export function bindNativeImage(run: (ordinal: number) => Promise<void>): void {
        nativeImageRun = run;
      }

      function startNativeImage(ordinal: number): Promise<void> {
        if (nativeImageRun === null) {
          fail("native image cannot start");
        }
        return nativeImageRun(ordinal);
      }

      /**
       * 自检收尾。
       * 结束系统调用的空转，清掉原生帧，核心若还在执行且没有 ZAP 序列就回到停止。
       */
      export function finishNative(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        core.blockToken = null;
        core.nativeReply = null;
        core.nativeWindow = null;
        core.native = null;
        core.nativeCode = null;
        core.nativeBase = null;
        core.nativeGeneration = nextNativeGeneration();
        core.nativeArmed = false;
        core.stopKind = 0;
        if (core.state === CoreStateRunning && !sequenceBusy.has(ordinal)) {
          halt(ordinal);
        }
      }

      /**
       * 取得监督权。
       * 已经有监督核时返回 false，不更换。客核心由调用方看到失败。
       */
      export function nativeGate(ordinal: number): boolean {
        refuseGuest(ordinal, "gate");
        if (gateOrdinal !== null) {
          return false;
        }
        gateOrdinal = ordinal;
        requireOrdinal(ordinal).Executed += 1;
        return true;
      }

      /** 把整数放进目标核心的空保持位。目标编号放在调用方传来的整数里。 */
      export function nativePass(ordinal: number, target: bigint, data: bigint): void {
        refuseGuest(ordinal, "pass");
        const to = coreOrdinal(target);
        if (to === null) {
          fail("pass target is not mounted");
        }
        pass(ordinal, to, data);
        if (to === gateOrdinal) {
          wakeGate(ordinal);
        }
        requireOrdinal(ordinal).Executed += 1;
      }

      /**
       * 取出本核心保持位。
       * 空的时候两个结果都是 0，这和 ZAP 的 take 一样，不把空保持位当成失败。
       */
      export function nativeTake(ordinal: number): { readonly found: bigint; readonly value: bigint } {
        refuseGuest(ordinal, "take");
        const current = requireOrdinal(ordinal);
        const found = current.latch === null ? 0n : 1n;
        const value = current.latch === null ? 0n : take(ordinal);
        if (found === 0n) {
          const timer = timerVectorDue(ordinal);
          if (timer !== 0n) {
            const timerCaller = Number(timer >> 32n);
            const timerService = Number(timer & 0xffffffffn);
            traceSpanEvent(TraceOp.Dispatch, TraceLayer.Sched, timerCaller, 0, 0, timerService, 0);
            current.Executed += 1;
            return { found: 1n, value: timer };
          }
        } else {
          timerNoteBusy(ordinal);
        }
        if (value !== 0n) {
          const caller = Number(value >> 32n);
          const service = Number(value & 0xffffffffn);
          gateSvcSpan = svcSpans.get(caller)?.Span ?? 0;
          if (gateSvcSpan !== 0) {
            traceSpanEvent(TraceOp.Dispatch, TraceLayer.Sched, caller, gateSvcSpan, 0, service, 0);
          }
        }
        current.Executed += 1;
        return { found, value };
      }

      /**
       * 原生系统调用。
       * 服务号交给监督核的保持位，回复稍后写入 reply 这个原生寄存器。
       * 核心保持执行中，只做不取下一条的空转。
       * 保持位里已经有别人的调用时返回 false，不覆盖，也不把这颗核心打成失败。
       * 调用方停在这条指令上，等监督核取走那一次再试。
       */
      export function nativeSvc(ordinal: number, service: bigint, reply: number): boolean {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 74, Number(service & 0xffn));
        if (gateOrdinal === null || gateOrdinal === ordinal) {
          fail("syscall has no supervisor");
        }
        if (service < 0n || service > 0xffffffffn) {
          fail("syscall service is out of range");
        }
        if (!Number.isInteger(reply) || reply < 0 || reply >= NativeRegisterCount) {
          fail("syscall reply register is out of range");
        }
        /* 先看保持位。满的时候什么都不记，调用方还能从同一条指令再试。 */
        if (requireOrdinal(gateOrdinal).latch !== null) {
          return false;
        }
        if (perfProbeActive) {
          perfCounter(PerfProbeKind.Fallback, 1);
        }
        beginSvcSpan(ordinal, Number(service));
        openSvc.set(ordinal, Number(service));
        pass(ordinal, gateOrdinal, (BigInt(ordinal) << 32n) | service);
        const core = requireOrdinal(ordinal);
        core.nativeReply = reply;
        core.stopKind = StopReasonWaiting;
        core.Executed += 1;
        noteStop(ordinal, StopReasonWaiting, 0, "svc", "");
        beginBlockedPace(ordinal);
        return true;
      }

      /**
       * 调度续跑时取出回复。
       * 写入哪个原生寄存器由这次等待记下。取出后清掉等待，不写 ZAP 寄存器。
       */
      export function acceptNativeReply(ordinal: number): { readonly reg: number; readonly value: bigint } {
        const core = requireOrdinal(ordinal);
        const reg = core.nativeReply;
        if (reg === null || core.latch === null || core.stopKind !== StopReasonWaiting) {
          fail("native syscall has no reply");
        }
        pendingNativeResume.delete(ordinal);
        core.blockToken = null;
        const value = take(ordinal);
        openSvc.delete(ordinal);
        endSvcSpan(ordinal);
        core.nativeReply = null;
        core.stopKind = 0;
        return { reg, value };
      }

      /** 这颗核心是否还等着把系统调用回复写进原生寄存器。 */
      export function nativeReplyPending(ordinal: number): boolean {
        return requireOrdinal(ordinal).nativeReply !== null;
      }

      /** 回复已经在保持位里，并且还没写进原生寄存器。 */
      export function nativeReplyReady(ordinal: number): boolean {
        const core = requireOrdinal(ordinal);
        return core.nativeReply !== null && core.latch !== null && core.stopKind === StopReasonWaiting;
      }

      /** 原生停机。停止原因回到 0，帧本身留着，调用方还要读寄存器。 */
      export function nativeReachedHalt(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        core.stopKind = 0;
        core.nativeReply = null;
      }

      /**
       * 调度另一颗核心。
       * 目标可以是刚装入的 ZAP 序列，也可以是停在 yield 或系统调用里的原生帧。
       * 已经在跑的原生帧，第一次调度就把 armed 清掉了。这时再调度一次不是没有程序，
       * 只是这一拍还没让出。Ctrl+C 卸掉子进程之后，迟到的 schedule 会打到空核上。
       * 这两种都不能把监督核打成整机失败，没有可恢复的程序就什么也不做。
       */
      export function nativeSchedule(ordinal: number, target: bigint): boolean {
        const to = coreOrdinal(target);
        if (to === null || !supervisor(ordinal)) {
          fail("schedule requires the supervisor");
        }
        const chosen = requireOrdinal(to);
        if (sequenceBusy.has(to)) {
          /* 回复/唤醒在目标序列还没退出时到过。记下来，序列收尾时补一次调度；
             原样丢掉的话，唤醒要等下一次扫表，实测会把一条 close 拖到五秒。 */
          if (chosen.installed !== null) {
            pendingStart.add(to);
          }
          requireOrdinal(ordinal).Executed += 1;
          return false;
        }
        const hasZap = chosen.installed !== null;
        const hasYield = chosen.native !== null && chosen.nativeReply === null && chosen.stopKind === StopReasonYielded;
        const hasSvc = chosen.nativeReply !== null || chosen.svcDest !== null;
        const hasImage = chosen.nativeArmed && chosen.nativeCode !== null && chosen.native !== null;
        const hasZcp3 = chosen.zcp3 !== null && (chosen.zcp3Armed || chosen.stopKind === StopReasonYielded);
        if (!hasZap && !hasYield && !hasSvc && !hasImage && !hasZcp3) {
          requireOrdinal(ordinal).Executed += 1;
          return false;
        }
        /* 前台已经按 Ctrl+C 卸掉，核心还记着那次系统调用，回复不会再来。
           再调度一次就跳过。停掉监督核的话，外壳的提示符也跟着没了。 */
        if ((chosen.nativeReply !== null || chosen.svcDest !== null) && chosen.latch === null) {
          requireOrdinal(ordinal).Executed += 1;
          return false;
        }
        if (!sequenceBusy.has(to)) {
          schedule(to);
        }
        requireOrdinal(ordinal).Executed += 1;
        return true;
      }

      /** 最后一个兼容任务卸下时清零整个配置尾区；多任务共享期间不清。 */
      async function zeroCompatTail(caller: number): Promise<void> {
        const chunk = SpanDefaultBytes;
        const origin = BigInt(MapEndBits);
        let offset = 0;
        while (offset < CompatSpaceBytes) {
          const take = Math.min(chunk, CompatSpaceBytes - offset);
          await writeSpan(caller, origin + BigInt(offset) * 8n, new Uint8Array(take));
          offset += take;
        }
      }

      /** 卸下另一颗已经停止的核心。可访问长度变成 0，调用方随后再交还挂载状态。 */
      /**
       * Drop a stale user service still queued on the supervisor latch for a
       * core that is being released. Removing the host pseudo-dispatch makes
       * high-frequency syscall loops (e.g. getpid) pass through the gate, so a
       * process killed by the signal pump can leave one request behind; that
       * request must not be answered into the next tenant of the same core.
       */
      function releaseDropGateService(ordinal: number): void {
        if (gateOrdinal === null || gateOrdinal === ordinal) {
          return;
        }
        const gate = cores.get(gateOrdinal);
        if (gate === undefined) {
          return;
        }
        const packed = gate.latch;
        if (packed === null) {
          return;
        }
        if (packed >= 0n && (packed >> 32n) === BigInt(ordinal)) {
          gate.latch = null;
          wakeGateSenders();
          notifySched();
        }
      }

      export async function nativeRelease(ordinal: number, target: bigint): Promise<void> {
        const to = coreOrdinal(target);
        if (to === null || to === ordinal || !supervisor(ordinal)) {
          fail("release requires the supervisor");
        }
        const chosen = requireOrdinal(to);
        await preempt(to, 1);
        if (chosen.state !== CoreStateHalted || sequenceBusy.has(to)) {
          fail("release target is not halted");
        }
        if (compatOwners.remove(to)) {
          await zeroCompatTail(ordinal);
        }
        chosen.installed = null;
        clearNativeHold(chosen);
        chosen.exports = [];
        chosen.imports = [];
        chosen.resumeCursor = null;
        chosen.stopKind = 0;
        chosen.svcDest = null;
        chosen.sliceQuota = 0;
        chosen.sliceLeft = 0;
        if (to >= 0 && to < coreRank.length) {
          coreRank[to] = 0;
        }
        chosen.boundOrigin = 0n;
        chosen.boundLength = 0n;
        chosen.latch = null;
        chosen.guest = false;
        releaseDropGateService(to);
        await wipeRegisters(to);
        await clearPrivate(to, "release");
        apRuntimeRecords.delete(to);
        timerEntryPc.delete(to);
        ipiEntryPc.delete(to);
        zirqEntryPc.delete(to);
        tvbrBases.delete(to);
        requireOrdinal(ordinal).Executed += 1;
      }

      /** 划定目标核心的可访问位元。目标不是自己时，先停在下一条边界。 */
      export async function nativeBound(ordinal: number, target: bigint, origin: bigint, length: bigint): Promise<void> {
        const to = coreOrdinal(target);
        if (to === null || !supervisor(ordinal)) {
          fail("bound requires the supervisor");
        }
        if (origin < 0n || length < 0n || origin + length < origin) {
          fail("bound range is illegal");
        }
        const chosen = requireOrdinal(to);
        if (to !== ordinal) {
          /* 已经停着、也没有序列在跑时不需要抢占；preempt 会为新窗口等一次确认。 */
          if (chosen.state !== CoreStateHalted || sequenceBusy.has(to)) {
            await preempt(to, 2);
          }
        }
        if (to !== ordinal && (chosen.state !== CoreStateHalted || sequenceBusy.has(to))) {
          fail("bound target is not halted");
        }
        chosen.boundOrigin = origin;
        chosen.boundLength = length;
        markGuest(to);
        requireOrdinal(ordinal).Executed += 1;
      }

      /** 本核心下一轮最多执行这么多条。0 表示一直跑到停机。 */
      export function nativeSlice(ordinal: number, count: bigint): void {
        if (count < 0n || count > 0xffffffffn) {
          fail("slice is out of range");
        }
        const core = requireOrdinal(ordinal);
        core.sliceQuota = Number(count);
        core.sliceLeft = core.sliceQuota;
        core.Executed += 1;
      }

      /**
       * 原生 yield。
       * 指令指针已经指到下一条。核心回到停止，停止原因是 1。再次调度从那里继续。
       */
      export function nativeYield(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        core.stopKind = StopReasonYielded;
        core.Executed += 1;
        noteStop(ordinal, StopReasonYielded, 0, "yield", "");
      }

      /**
       * 查询一个座位。
       * 座位 1 在这条线程上回答。其它座位把三个整数放进暂存寄存器，走和 ZAP 相同的查询命令，再把结果取回来。
       */
      async function nativeQuerySlow(
        ordinal: number,
        seatNumber: number,
        fieldNumber: number,
        indexNumber: number,
      ): Promise<bigint> {
        if (seatNumber !== 1) {
          if (requireOrdinal(ordinal).guest) {
            requireOrdinal(ordinal).Executed += 1;
            return 0n;
          }
          const direct = nativeDirectHost(
            ordinal,
            { kind: "query", seat: seatNumber, field: fieldNumber, index: indexNumber },
            "query command failed",
          );
          if (direct !== null) {
            return direct;
          }
          const result = await beginCommand(ordinal, {
            kind: "host",
            resolved: true,
            op: "query",
            seat: seatNumber,
            field: fieldNumber,
            index: indexNumber,
          });
          return result.Value;
        }
        const value = queryCpu(fieldNumber, indexNumber);
        if (fieldNumber === 2 || fieldNumber === 3 || fieldNumber === 4) {
          const values: bigint[] = [];
          for (let stepIndex = 0; stepIndex < 32; stepIndex += 1) {
            values.push(queryCpu(fieldNumber, indexNumber + stepIndex));
          }
          await rememberQuery(ordinal, seatNumber, fieldNumber, indexNumber, values);
        } else if (fieldNumber === 0 || fieldNumber === 1) {
          await rememberQuery(ordinal, seatNumber, fieldNumber, indexNumber, [value]);
        }
        requireOrdinal(ordinal).Executed += 1;
        return value;
      }

      export function nativeQuery(ordinal: number, seat: bigint, field: bigint, index: bigint): bigint | Promise<bigint> {
        const seatNumber = numberFromRegister(seat);
        const fieldNumber = numberFromRegister(field);
        const indexNumber = numberFromRegister(index);
        if (requireOrdinal(ordinal).guest && !guestMayQuery(ordinal, seatNumber, fieldNumber, indexNumber)) {
          fail("privileged instruction");
        }
        if (seatNumber === 1 && fieldNumber === 20 && indexNumber === 0) {
          const value = queryCpu(20, 0);
          requireOrdinal(ordinal).Executed += 1;
          return value;
        }
        if (seatNumber === 1 && fieldNumber === 21 && indexNumber === 0) {
          const value = queryCpu(21, 0);
          requireOrdinal(ordinal).Executed += 1;
          return value;
        }
        if (seatNumber === 1 && ((fieldNumber >= 5 && fieldNumber <= 19) || (fieldNumber >= 21 && fieldNumber <= 23))) {
          const live = queryCpu(fieldNumber, indexNumber);
          requireOrdinal(ordinal).Executed += 1;
          return live;
        }
        const published = MetricPageRoot.Hardware.Motherboard.readMetric(seatNumber, fieldNumber, indexNumber);
        if (published.kind === "missing") {
          if (published.reason === "port") {
            fail("expansion port is outside 0 to 3");
          }
          if (published.reason === "core-unmounted") {
            fail("core is not mounted");
          }
          fail("core ordinal is outside the declared range");
        }
        if (published.kind === "value") {
          requireOrdinal(ordinal).Executed += 1;
          return published.value;
        }
        return nativeQuerySlow(ordinal, seatNumber, fieldNumber, indexNumber);
      }

      /** 把调用方线性位元上的程序映像装到另一颗核心。成功后目标仍停止。 */
      export async function nativeInstall(ordinal: number, target: bigint, address: bigint, length: bigint): Promise<void> {
        await installImage(ordinal, target, address, length);
        requireOrdinal(ordinal).Executed += 1;
      }

      /**
       * Host-only M2c test bridge: install a ZNB1 from a host buffer onto a
       * halted target. Not a guest ABI. Used only by the debug IRQ test to
       * re-seat core 3 with the same per-AP image that boots 1/2/4..7.
       */
      export async function nativeInstallTestImage(
        ordinal: number,
        target: bigint,
        octets: Uint8Array,
      ): Promise<void> {
        const to = coreOrdinal(target);
        if (to === null || to === ordinal || !supervisor(ordinal)) {
          installFail("test image target");
        }
        const targetCore = cores.get(to);
        if (targetCore === undefined) {
          installFail("test image target");
        }
        await installNativeImage(ordinal, to, targetCore, 0n, octets);
        requireOrdinal(ordinal).Executed += 1;
      }

      /**
       * Host-only D1 test bridge: install a ZBIN AP/core image onto a halted
       * target. Candidate parsing/planning/allocation happens before the old
       * target state is released, so malformed/over-budget/unsatisfiable
       * images leave the previous core program and mappings untouched.
       */
      export async function nativeInstallTestZbinImage(
        ordinal: number,
        target: bigint,
        octets: Uint8Array,
      ): Promise<void> {
        const to = coreOrdinal(target);
        if (to === null || to === ordinal || !supervisor(ordinal)) {
          installFail("test image target");
        }
        const targetCore = cores.get(to);
        if (targetCore === undefined) {
          installFail("test image target");
        }
        const candidate = buildZbinInstallation(targetCore, to, octets, undefined, undefined, 0n, -1n);
        await nativeRelease(ordinal, target);
        targetCore.installed = null;
        clearZapRange(to);
        clearNativeHold(targetCore);
        clearZcp3Hold(targetCore);
        targetCore.zcp3 = candidate.installation;
        targetCore.zcp3System = candidate.systemImage;
        targetCore.zcp3IrqEntry = candidate.irqEntry;
        targetCore.zcp3TrapStackTop = candidate.trapStackTop;
        targetCore.zcp3Runtime = candidate.runtime;
        targetCore.zcp3Armed = true;
        targetCore.zcp3Fault = null;
        targetCore.zcp3Svc = null;
        targetCore.exports = [];
        targetCore.imports = [];
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        targetCore.boundOrigin = 0n;
        targetCore.boundLength = -1n;
        targetCore.guest = false;
        targetCore.latch = null;
        requireOrdinal(ordinal).Executed += 1;
      }

      /** 目标核心的 timer 固定入口；没有导出时为 0。 */
      function apRecordWord(bytes: Uint8Array, index: number): bigint {
        let value = 0n;
        for (let step = 0; step < 8; step += 1) {
          value |= BigInt(bytes[index * 8 + step] ?? 0) << BigInt(step * 8);
        }
        return value;
      }

      function apRecordSum(bytes: Uint8Array, words: number): bigint {
        let value = 0n;
        for (let index = 0; index < words; index += 1) {
          value = (value + apRecordWord(bytes, index)) & 0xffffffffffffffffn;
        }
        return value;
      }

      function apRecordSumV2(bytes: Uint8Array): bigint {
        return (apRecordSum(bytes, 13) + apRecordWord(bytes, 14)) & 0xffffffffffffffffn;
      }

      function apNewNonce(): bigint {
        const words = new Uint32Array(2);
        const cryptoApi = globalThis.crypto;
        if (typeof cryptoApi === "object" && typeof cryptoApi.getRandomValues === "function") {
          cryptoApi.getRandomValues(words);
          return (BigInt(words[1] ?? 0) << 32n) | BigInt(words[0] ?? 0);
        }
        apNonceCounter = (apNonceCounter + 1n) & 0xffffffffffffffffn;
        return (BigInt(Date.now() & 0xffffffff) << 32n) | apNonceCounter;
      }

      /**
       * host AP record + KCPU-shaped startup block + nonce ack 探针。
       * 只允许 gate/BSP 调用；目标固定 core 3；成功后才返回 0。
       */
      /** 这些只给 gate。未建立 gate、或调用者不是 gate，一律失败。 */
      function requireZapGate(caller: number): void {
        if (gateOrdinal === null || caller !== gateOrdinal) {
          fail("zap trap requires the gate");
        }
      }

      function zapTargetCore(caller: number, core: number): MountedCore {
        requireZapGate(caller);
        if (!Number.isInteger(core) || !CoreUserCores.has(core) || core >= declaredCoreCount) {
          fail("zap trap target is not mounted");
        }
        const target = requireOrdinal(core);
        if (target.state !== CoreStateHalted || sequenceBusy.has(core)) {
          fail("zap trap target is not halted");
        }
        return target;
      }

      /** 登记一个目标核的直线 trap body；文本从 BSP 内存读，失败不改原 handler。 */
      export async function zapTrapLoad(
        caller: number,
        core: number,
        vector: number,
        address: bigint,
        length: number,
      ): Promise<number> {
        if (!Number.isInteger(vector)
          || ((vector !== 0x11 && vector !== 0x12) && (vector < 0x20 || vector > 0x3f))) {
          return -22;
        }
        if (!Number.isInteger(length) || length < 1 || length > 8192) {
          return -22;
        }
        zapTargetCore(caller, core);
        let octets: Uint8Array;
        try {
          octets = await readSpan(caller, address, length);
        } catch {
          return -5;
        }
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(octets);
        } catch {
          return -22;
        }
        const steps = parseZapTrapHandler(text);
        if (steps === null) {
          return -22;
        }
        const state = zapCoreState(core);
        state.handlers.set(vector, steps);
        state.lastStatus = 0;
        return 0;
      }

      /** 清零 vIRQ 页并 arm timer；handler 缺失时拒绝。 */
      export async function zapTrapArm(caller: number, core: number, intervalMs: number): Promise<number> {
        if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 1000) {
          return -22;
        }
        const target = zapTargetCore(caller, core);
        const state = zapCoreState(core);
        if (!state.handlers.has(0x11)) {
          return -22;
        }
        const page = zapTrapPageBits(target.boundOrigin, target.boundLength);
        if (page === null) {
          return -22;
        }
        /* 页必须落在编译器用户映像上限之上，不能盖住 static/heap。 */
        if (page - target.boundOrigin < BigInt(Machine.UserImageLimitBits)) {
          return -22;
        }
        const bytes = new Uint8Array(4096);
        bytes[0] = 0x5a;
        bytes[1] = 0x49;
        bytes[2] = 0x52;
        bytes[3] = 0x51;
        try {
          await writeSpan(core, page, bytes);
        } catch {
          return -5;
        }
        state.pageBits = page;
        state.timerArmed = true;
        state.timerIntervalMs = intervalMs;
        state.timerNextMs = performance.now() + intervalMs;
        state.timerFire = 0;
        state.timerLost = 0;
        state.lastStatus = 0;
        return 0;
      }

      export function zapTrapDisarm(caller: number, core: number): number {
        requireZapGate(caller);
        if (!Number.isInteger(core) || !CoreUserCores.has(core) || core >= declaredCoreCount) {
          return -22;
        }
        const state = zapCoreState(core);
        state.timerArmed = false;
        return 0;
      }

      /** 单 pending IPI。目标必须已经由 AP record 记为 online。 */
      export async function zapIpiSend(caller: number, core: number, vector: number, payload: bigint): Promise<number> {
        requireZapGate(caller);
        if (!Number.isInteger(core) || !CoreUserCores.has(core) || core >= declaredCoreCount) {
          return -22;
        }
        if (vector !== 0x12) {
          return -22;
        }
        const record = apRuntimeRecords.get(core);
        if (record?.state !== "online") {
          return -22;
        }
        const target = requireOrdinal(core);
        if (target.nativeCode !== null) {
          if (nativeIpiPending.has(core)) {
            return -16;
          }
          const kcpu = CoreApBoot.KcpuBaseBits(core);
          const words = new Uint8Array(16);
          const view = new DataView(words.buffer);
          view.setBigUint64(0, BigInt(vector), true);
          view.setBigUint64(8, payload, true);
          try {
            await writeSpan(core, kcpu + 2880n, words);
          } catch {
            return -5;
          }
          nativeIpiPending.set(core, { vector, payload });
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, caller, 2015, core);
          return 0;
        }
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, caller, 2016, core);
        const state = zapCoreState(core);
        if (!state.handlers.has(0x12)) {
          return -22;
        }
        if (state.ipiPending !== null) {
          return -16;
        }
        state.ipiPending = { vector, payload };
        return 0;
      }

      /** host 真实 online 位图：gate 自己 + AP record online。 */
      export function zapOnlineMask(caller: number): number {
        requireZapGate(caller);
        let mask = 0;
        if (gateOrdinal !== null && gateOrdinal >= 0 && gateOrdinal < 32) {
          mask |= 1 << gateOrdinal;
        }
        for (const [core, record] of apRuntimeRecords) {
          if (record.state === "online" && core >= 0 && core < 32) {
            mask |= 1 << core;
          }
        }
        return mask;
      }

      /** Host-only M2d diagnostic: ZAP trap state, not a guest ABI. */
      export function debugZapState(core: number): Record<string, unknown> | null {
        if (!Number.isInteger(core) || core < 0 || core >= declaredCoreCount) {
          return null;
        }
        const state = zapCoreState(core);
        return {
          handlers: [...state.handlers.keys()],
          range: state.range !== null,
          rangeSteps: state.range?.steps.length ?? 0,
          starts: state.range === null ? [] : [...state.range.starts.keys()],
          pageBits: state.pageBits,
          trapActive: state.trapActive,
          externalActive: state.externalActive,
          externalLine: state.externalLine,
          externalVector: state.externalVector,
          externalFire: state.externalFire,
          externalLost: state.externalLost,
          timerArmed: state.timerArmed,
          ipiPending: state.ipiPending !== null,
          lastStatus: state.lastStatus,
        };
      }

      /** Host-only M2d bridge: vIRQ page bit address for a ZAP core. */
      export function zapTrapPage(core: number): bigint | null {
        if (!Number.isInteger(core) || core < 0 || core >= declaredCoreCount) {
          return null;
        }
        const page = zapCoreState(core).pageBits;
        return page === 0n ? null : page;
      }

      export function zapTrapStats(caller: number, core: number): bigint {
        requireZapGate(caller);
        if (!Number.isInteger(core) || core < 0 || core >= declaredCoreCount) {
          fail("zap trap target is not mounted");
        }
        const state = zapCoreState(core);
        return BigInt(state.timerFire)
          | (BigInt(state.timerLost & 0xffff) << 16n)
          | (BigInt(state.ipiFire & 0xffff) << 32n)
          | (state.trapActive ? (1n << 48n) : 0n)
          | (state.timerArmed ? (1n << 49n) : 0n)
          | (state.range !== null ? (1n << 50n) : 0n)
          | (state.handlers.has(0x11) ? (1n << 51n) : 0n)
          | (state.handlers.has(0x12) ? (1n << 52n) : 0n)
          | (BigInt(state.appendCount & 7) << 53n)
          | (BigInt(state.lastStatus & 0xff) << 56n);
      }

      /** 按 core + record 启动一个 AP；KCPU 在该 core slot 顶部。 */
      /** 把 TVBR 基址和 timer 向量项（0x11）发布到 AP 的槽顶表。 */
      /** BSP 也需要的 ZIRQ 向量表。只写 0x20..0x3f，不碰 timer/IPI。 */
      async function publishBspZirqVectors(cpu: number): Promise<void> {
        const zirqEntry = zirqEntryPc.get(cpu) ?? 0n;
        if (zirqEntry === 0n) {
          return;
        }
        const base = CoreApBoot.TvbrBaseBits(cpu);
        for (let vector = 0x20; vector <= 0x3f; vector += 1) {
          const entry = new Uint8Array(16);
          const view = new DataView(entry.buffer);
          view.setBigUint64(0, zirqEntry, true);
          view.setBigUint64(8, 3n, true);
          await writeSpan(cpu, base + BigInt(vector) * 128n, entry);
        }
        nativeTvbrSet(cpu, base);
      }

      async function publishCoreTvbr(cpu: number): Promise<void> {
        const base = CoreApBoot.TvbrBaseBits(cpu);
        const writeEntry = async (vector: number, handler: bigint): Promise<void> => {
          if (handler === 0n) {
            return;
          }
          const entry = new Uint8Array(16);
          const view = new DataView(entry.buffer);
          view.setBigUint64(0, handler, true);
          /* bit0 K-only，bits1-2 = 1（每 CPU IRQ 栈）。 */
          view.setBigUint64(8, 3n, true);
          await writeSpan(cpu, base + BigInt(vector) * 128n, entry);
        };
        await writeEntry(0x11, timerEntryPc.get(cpu) ?? 0n);
        await writeEntry(0x12, ipiEntryPc.get(cpu) ?? 0n);
        const zirqEntry = zirqEntryPc.get(cpu) ?? 0n;
        for (let vector = 0x20; vector <= 0x3f; vector += 1) {
          await writeEntry(vector, zirqEntry);
        }
        nativeTvbrSet(cpu, base);
      }

      export async function nativeApBootCore(ordinal: number, cpu: number, recordBits: bigint): Promise<number> {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2000, cpu);
        if (gateOrdinal === null || gateOrdinal !== ordinal) return -13;
        if (!Number.isInteger(cpu) || !CoreUserCores.has(cpu)) return -22;
        if (nativeIsQuarantined(cpu)) return -5;
        if (recordBits !== CoreApBoot.RecordBaseBits(cpu)) return -22;
        if (apRuntimeRecords.has(cpu)) return -16;
        const core = cores.get(cpu);
        if (core === undefined) return -5;
        let record: Uint8Array;
        try {
          record = await readSpan(ordinal, recordBits, 256);
        } catch {
          return -5;
        }
        if (record.length !== 256) return -5;
        const magic = apRecordWord(record, 0);
        const version = apRecordWord(record, 1);
        const recordCpu = apRecordWord(record, 2);
        const state = apRecordWord(record, 3);
        const stackTopBits = apRecordWord(record, 4);
        const kcpuBaseBits = apRecordWord(record, 5);
        const entryBits = apRecordWord(record, 6);
        const ackBits = apRecordWord(record, 7);
        const boundOriginBits = apRecordWord(record, 8);
        const boundLengthBits = apRecordWord(record, 9);
        const deadlineMs = apRecordWord(record, 10);
        const status = apRecordWord(record, 11);
        const ack = apRecordWord(record, 12);
        const checksum = apRecordWord(record, 13);
        const expectedKcpu = CoreApBoot.KcpuBaseBits(cpu);
        const expectedAck = CoreApBoot.AckBits(cpu);
        const expectedStack = expectedKcpu + CoreBootStackTopBits;
        const expectedBound = CoreApBoot.StartupWindowBaseBits(cpu);
        const expectedLength = CoreApBoot.StartupWindowBits;
        if (magic !== 0x31525041n || version !== 1n || recordCpu !== BigInt(cpu)
          || state !== 1n || ack !== 0n || status !== 0n || deadlineMs !== 5000n) {
          return -22;
        }
        if (kcpuBaseBits !== expectedKcpu || ackBits !== expectedAck
          || stackTopBits !== expectedStack
          || boundOriginBits !== expectedBound || boundLengthBits !== expectedLength) {
          return -22;
        }
        if (checksum !== apRecordSum(record, 13)) return -22;
        for (let index = 14; index < 32; index += 1) {
          if (apRecordWord(record, index) !== 0n) return -22;
        }
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2001, cpu);
        if (core.state !== CoreStateHalted || sequenceBusy.has(cpu) || core.resumeCursor !== null || core.stopKind !== 0) {
          return -16;
        }
        if (core.nativeCode === null || core.nativeBase === null || entryBits !== core.nativeBase) {
          return -22;
        }
        const nonce = apNewNonce();
        const runtime: ApRuntimeRecord = {
          cpu, state: "booting", ack: false, nonce, recordBits,
          kcpuBaseBits: expectedKcpu, ackBits: expectedAck,
          startedAt: performance.now(), status: 0,
        };
        apRuntimeRecords.set(cpu, runtime);
        const failAp = (result: number): number => {
          runtime.state = "failed";
          runtime.ack = false;
          runtime.status = result;
          return result;
        };
        try {
          const canaryBits = expectedKcpu + CoreCanaryReserveBits - 64n;
          const canary = new Uint8Array(8);
          new DataView(canary.buffer).setBigUint64(0, 0x41504b43414e4152n, true);
          await writeSpan(cpu, canaryBits, canary);
          await writeSpan(cpu, expectedKcpu, new Uint8Array(512));
          const frame = new Uint8Array(0xE0);
          const view = new DataView(frame.buffer);
          view.setBigUint64(0x000, 0x5550434bn, true);
          view.setBigUint64(0x008, 1n, true);
          view.setBigUint64(0x010, BigInt(cpu), true);
          view.setBigUint64(0x018, recordBits, true);
          view.setBigUint64(0x020, expectedAck, true);
          view.setBigUint64(0x028, expectedStack, true);
          view.setBigUint64(0x030, expectedKcpu + CoreIrqStackTopBits, true);
          view.setBigUint64(0x078, nonce, true);
          await writeSpan(cpu, expectedKcpu, frame);
          await publishCoreTvbr(cpu);
          await nativeBound(ordinal, BigInt(cpu), expectedBound, expectedLength);
          const baseline = core.Executed;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2003, cpu);
          schedule(cpu);
          const deadline = performance.now() + 5000;
          while (coreState(cpu) !== CoreStateHalted && performance.now() < deadline) {
            await new Promise<void>((resolve): void => {
              setTimeout(resolve, 1);
            });
          }
          if (coreState(cpu) !== CoreStateHalted) {
            nativeQuarantine(cpu);
            return failAp(-110);
          }
          /* schedule 后是另一条异步序列写回的停止原因，重新读取挂载核。 */
          if (requireOrdinal(cpu).stopKind !== 1 || core.Executed <= baseline) {
            return failAp(-5);
          }
          let ackBytes: Uint8Array;
          try {
            ackBytes = await readSpan(cpu, expectedAck, 0x28);
          } catch {
            return failAp(-5);
          }
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2005, apRecordWord(ackBytes, 0));
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2006, apRecordWord(ackBytes, 1));
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2007, apRecordWord(ackBytes, 2));
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2008, apRecordWord(ackBytes, 3));
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2009, core.stopKind);
          if (ackBytes.length !== 0x28
            || apRecordWord(ackBytes, 0) !== 0x32435041n
            || apRecordWord(ackBytes, 1) !== 1n
            || apRecordWord(ackBytes, 2) !== BigInt(cpu)
            || apRecordWord(ackBytes, 3) !== nonce) {
            return failAp(-5);
          }
          runtime.ack = true;
          runtime.state = "online";
          runtime.status = 0;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2004, cpu);
          return 0;
        } catch {
          return failAp(-5);
        }
      }

      /**
       * 启动已由 nativeInstallTestZbinImage 装入的 ZBIN AP/核心映像。
       * ZBIN 在 Zcp3Memory 只读映射中执行，平台启动帧/TVBR/窗口仍按同一 AP
       * 契约建立；正常 halt 且至少退休一条指令且无故障才算 online。
       */
      async function nativeApBootDirectZcp3(ordinal: number, cpu: number, core: MountedCore): Promise<number> {
        if (core.zcp3 === null) return -2;
        const kcpu = CoreApBoot.KcpuBaseBits(cpu);
        const bound = CoreApBoot.StartupWindowBaseBits(cpu);
        const length = CoreApBoot.StartupWindowBits;
        const runtime: ApRuntimeRecord = {
          cpu, state: "booting", ack: false, nonce: 0n, recordBits: 0n,
          kcpuBaseBits: kcpu, ackBits: CoreApBoot.AckBits(cpu), startedAt: performance.now(), status: 0,
        };
        apRuntimeRecords.set(cpu, runtime);
        const failAp = (result: number): number => {
          runtime.state = "failed";
          runtime.ack = false;
          runtime.status = result;
          return result;
        };
        try {
          const canaryBits = kcpu + CoreCanaryReserveBits - 64n;
          const canary = new Uint8Array(8);
          new DataView(canary.buffer).setBigUint64(0, 0x41504b43414e4152n, true);
          await writeSpan(cpu, canaryBits, canary);
          await writeSpan(cpu, kcpu, new Uint8Array(512));
          const frame = new Uint8Array(0xE0);
          const view = new DataView(frame.buffer);
          view.setBigUint64(0x000, 0x5550434bn, true);
          view.setBigUint64(0x008, 1n, true);
          view.setBigUint64(0x010, BigInt(cpu), true);
          view.setBigUint64(0x020, CoreApBoot.AckBits(cpu), true);
          view.setBigUint64(0x028, kcpu + CoreBootStackTopBits, true);
          view.setBigUint64(0x030, kcpu + CoreIrqStackTopBits, true);
          await writeSpan(cpu, kcpu, frame);
          await publishCoreTvbr(cpu);
          await nativeBound(ordinal, BigInt(cpu), bound, length);
          const baseline = core.Executed;
          core.zcp3Armed = true;
          core.stopKind = 0;
          core.zcp3Fault = null;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2003, cpu);
          schedule(cpu);
          const deadline = performance.now() + 5000;
          while (coreState(cpu) !== CoreStateHalted && performance.now() < deadline) {
            await new Promise<void>((resolve): void => {
              setTimeout(resolve, 1);
            });
          }
          if (coreState(cpu) !== CoreStateHalted) {
            nativeQuarantine(cpu);
            return failAp(-110);
          }
          if (core.Executed <= baseline) return failAp(-5);
          const report = zcp3CoreReport(cpu);
          if (report === null || !report.halted || report.faulted || report.fault !== null || report.retired <= 0) {
            return failAp(-5);
          }
          runtime.ack = true;
          runtime.state = "online";
          runtime.status = 0;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2004, cpu);
          return 0;
        } catch {
          return failAp(-5);
        }
      }

      /** 启动已装入的 AP，不需要 guest record。 */
      export async function nativeApBootDirect(ordinal: number, cpu: number): Promise<number> {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2000, cpu);
        if (gateOrdinal === null || gateOrdinal !== ordinal) return -13;
        if (!Number.isInteger(cpu) || !CoreUserCores.has(cpu)) return -22;
        if (nativeIsQuarantined(cpu)) return -5;
        if (apRuntimeRecords.has(cpu)) return -16;
        const core = cores.get(cpu);
        if (core === undefined) return -5;
        if (coreState(cpu) !== CoreStateHalted || sequenceBusy.has(cpu) || core.resumeCursor !== null || core.stopKind !== 0) {
          return -16;
        }
        if (core.zcp3 !== null) return await nativeApBootDirectZcp3(ordinal, cpu, core);
        if (core.nativeCode === null || core.nativeBase === null) return -2;
        const kcpu = CoreApBoot.KcpuBaseBits(cpu);
        const ackBits = CoreApBoot.AckBits(cpu);
        const stackTop = kcpu + CoreBootStackTopBits;
        const bound = CoreApBoot.StartupWindowBaseBits(cpu);
        const length = CoreApBoot.StartupWindowBits;
        const nonce = apNewNonce();
        const runtime: ApRuntimeRecord = {
          cpu, state: "booting", ack: false, nonce, recordBits: 0n,
          kcpuBaseBits: kcpu, ackBits, startedAt: performance.now(), status: 0,
        };
        apRuntimeRecords.set(cpu, runtime);
        const failAp = (result: number): number => {
          runtime.state = "failed";
          runtime.ack = false;
          runtime.status = result;
          return result;
        };
        try {
          const canaryBits = kcpu + CoreCanaryReserveBits - 64n;
          const canary = new Uint8Array(8);
          new DataView(canary.buffer).setBigUint64(0, 0x41504b43414e4152n, true);
          await writeSpan(cpu, canaryBits, canary);
          await writeSpan(cpu, kcpu, new Uint8Array(512));
          const frame = new Uint8Array(0xE0);
          const view = new DataView(frame.buffer);
          view.setBigUint64(0x000, 0x5550434bn, true);
          view.setBigUint64(0x008, 1n, true);
          view.setBigUint64(0x010, BigInt(cpu), true);
          view.setBigUint64(0x020, ackBits, true);
          view.setBigUint64(0x028, stackTop, true);
          view.setBigUint64(0x030, kcpu + CoreIrqStackTopBits, true);
          view.setBigUint64(0x078, nonce, true);
          await writeSpan(cpu, kcpu, frame);
          await publishCoreTvbr(cpu);
          await nativeBound(ordinal, BigInt(cpu), bound, length);
          const baseline = core.Executed;
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2003, cpu);
          schedule(cpu);
          const deadline = performance.now() + 5000;
          while (coreState(cpu) !== CoreStateHalted && performance.now() < deadline) {
            /* 启动还停在这里，监督核的取调用循环还没开始。
               客核若已经武装定时器并停在系统调用上，就把回复放回去，它才能接着进入并返回。
               服务 16 留给启动结束后的分发，这里不取。 */
            const gate = gateOrdinal;
            const supervisor = cores.get(gate);
            if (supervisor !== undefined && supervisor.latch !== null) {
              const packed = supervisor.latch;
              const service = packed & 0xffffffffn;
              const caller = Number(packed >> 32n);
              const guest = cores.get(caller);
              if (service !== 16n && guest !== undefined && guest.nativeReply !== null && guest.latch === null) {
                try {
                  take(gate);
                  pass(gate, caller, -38n);
                  schedule(caller);
                } catch {
                  /* 这一轮回复没送走。下一次循环再看保持位，不把启动直接判失败。 */
                }
              }
            }
            await new Promise<void>((resolve): void => {
              setTimeout(resolve, 1);
            });
          }
          if (coreState(cpu) !== CoreStateHalted) {
            nativeQuarantine(cpu);
            return failAp(-110);
          }
          if (requireOrdinal(cpu).stopKind !== 1 || core.Executed <= baseline) return failAp(-5);
          let ackBytes: Uint8Array;
          try {
            ackBytes = await readSpan(cpu, ackBits, 0x28);
          } catch {
            return failAp(-5);
          }
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2005, apRecordWord(ackBytes, 0));
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2006, apRecordWord(ackBytes, 1));
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2007, apRecordWord(ackBytes, 2));
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2008, apRecordWord(ackBytes, 3));
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2009, core.stopKind);
          if (ackBytes.length !== 0x28
            || apRecordWord(ackBytes, 0) !== 0x32435041n
            || apRecordWord(ackBytes, 1) !== 1n
            || apRecordWord(ackBytes, 2) !== BigInt(cpu)
            || apRecordWord(ackBytes, 3) !== nonce) {
            return failAp(-5);
          }
          /* 带 timerTrapEntry 的 AP 必须真的跑过 TVBR 0x11 计时：状态=1、
             至少 100 tick、tvbrRead 返回的基址与该核布局一致。 */
          if ((timerEntryPc.get(cpu) ?? 0n) !== 0n) {
            try {
              const statusBytes = await readSpan(cpu, kcpu + 2752n, 8);
              const tickBytes = await readSpan(cpu, kcpu + 2624n, 8);
              const tvbrBytes = await readSpan(cpu, kcpu + 2688n, 8);
              if (apRecordWord(statusBytes, 0) !== 1n
                || apRecordWord(tickBytes, 0) < 100n
                || apRecordWord(tvbrBytes, 0) !== CoreApBoot.TvbrBaseBits(cpu)) {
                return failAp(-5);
              }
            } catch {
              return failAp(-5);
            }
          }
          runtime.ack = true;
          runtime.state = "online";
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2004, cpu);
          return 0;
        } catch {
          return failAp(-5);
        }
      }

      export async function nativeApBoot(ordinal: number, recordBits: bigint): Promise<number> {
        const cpu = Number(ApBootLayout.ProbeCore);
        if (nativeIsQuarantined(cpu)) {
          return -5;
        }
        if (gateOrdinal === null || gateOrdinal !== ordinal) {
          return -13;
        }
        if (recordBits !== ApBootLayout.RecordBaseBits) {
          return -22;
        }
        if (apRuntimeRecords.has(cpu)) {
          return -16;
        }
        const core = cores.get(cpu);
        if (core === undefined) {
          return -5;
        }
        let record: Uint8Array;
        try {
          record = await readSpan(ordinal, recordBits, Number(ApBootLayout.RecordBytes));
        } catch {
          return -5;
        }
        if (record.length !== Number(ApBootLayout.RecordBytes)) {
          return -5;
        }
        const magic = apRecordWord(record, 0);
        const version = apRecordWord(record, 1);
        const recordCpu = apRecordWord(record, 2);
        const state = apRecordWord(record, 3);
        const stackTopBits = apRecordWord(record, 4);
        const kcpuBaseBits = apRecordWord(record, 5);
        const entryBits = apRecordWord(record, 6);
        const ackBits = apRecordWord(record, 7);
        const boundOriginBits = apRecordWord(record, 8);
        const boundLengthBits = apRecordWord(record, 9);
        const deadlineMs = apRecordWord(record, 10);
        const status = apRecordWord(record, 11);
        const ack = apRecordWord(record, 12);
        const checksum = apRecordWord(record, 13);
        if (magic !== 0x31525041n || recordCpu !== BigInt(cpu)) {
          return -22;
        }
        if (version !== 1n && version !== 2n) {
          return -22;
        }
        if (state !== 1n || ack !== 0n || status !== 0n || deadlineMs !== ApBootLayout.DeadlineMs) {
          return -22;
        }
        if (kcpuBaseBits !== ApBootLayout.KcpuBaseBits
          || ackBits !== ApBootLayout.KcpuBaseBits + ApBootLayout.KcpuAckOffsetBits
          || stackTopBits !== ApBootLayout.BootStackTopBits
          || boundOriginBits !== ApBootLayout.StartupWindowBaseBits
          || boundLengthBits !== ApBootLayout.StartupWindowBits) {
          return -22;
        }
        const irqProbe = version === 2n && (apRecordWord(record, 14) & 1n) === 1n;
        if (version === 2n && !irqProbe) {
          return -22;
        }
        if (version === 1n) {
          if (checksum !== apRecordSum(record, 13)) {
            return -22;
          }
          for (let index = 14; index < 32; index += 1) {
            if (apRecordWord(record, index) !== 0n) {
              return -22;
            }
          }
        } else {
          if (checksum !== apRecordSumV2(record)) {
            return -22;
          }
          for (let index = 15; index < 32; index += 1) {
            if (apRecordWord(record, index) !== 0n) {
              return -22;
            }
          }
          if (nativeTimerEntry(cpu) === 0n) {
            return -22;
          }
        }
        if (coreState(cpu) !== CoreStateHalted || sequenceBusy.has(cpu) || core.resumeCursor !== null || core.stopKind !== 0) {
          return -16;
        }
        if (core.installed === null && core.nativeCode === null) {
          return -2;
        }
        if (core.nativeCode !== null) {
          if (core.nativeBase === null || entryBits !== core.nativeBase) {
            return -22;
          }
        } else if (entryBits !== 0n) {
          return -22;
        }

        const nonce = apNewNonce();
        const runtime: ApRuntimeRecord = {
          cpu,
          state: "booting",
          ack: false,
          nonce,
          recordBits,
          kcpuBaseBits,
          ackBits,
          startedAt: performance.now(),
          status: 0,
        };
        apRuntimeRecords.set(cpu, runtime);
        const failAp = (result: number): number => {
          runtime.state = "failed";
          runtime.ack = false;
          runtime.status = result;
          return result;
        };

        try {
          const canaryBits = kcpuBaseBits + ApBootLayout.KcpuTotalBits;
          const irqGuardBits = kcpuBaseBits + (32n * 1024n + 16n * 1024n + 16n * 1024n) * 8n - 64n;
          const canary = new Uint8Array(8);
          new DataView(canary.buffer).setBigUint64(0, 0x41504b43414e4152n, true);
          await writeSpan(cpu, canaryBits, canary);
          if (irqProbe) {
            await writeSpan(cpu, irqGuardBits, canary);
          }
          const zeros = new Uint8Array(512);
          await writeSpan(cpu, kcpuBaseBits, zeros);
          const frame = new Uint8Array(0xE0);
          const view = new DataView(frame.buffer);
          view.setBigUint64(0x000, 0x5550434bn, true);
          view.setBigUint64(0x008, 1n, true);
          view.setBigUint64(0x010, BigInt(cpu), true);
          view.setBigUint64(0x018, recordBits, true);
          view.setBigUint64(0x020, ackBits, true);
          view.setBigUint64(0x028, ApBootLayout.BootStackTopBits, true);
          view.setBigUint64(0x030, ApBootLayout.IrqStackTopBits, true);
          view.setBigUint64(0x070, 1n, true);
          view.setBigUint64(0x078, nonce, true);
          if (irqProbe) {
            view.setBigUint64(ApProbe.IpiPending, 1n, true);
            view.setBigUint64(ApProbe.IrqPending, 1n, true);
          }
          await writeSpan(cpu, kcpuBaseBits, frame);
          await nativeBound(ordinal, BigInt(cpu), kcpuBaseBits, ApBootLayout.StartupWindowBits);
          const baseline = core.Executed;
          schedule(cpu);
          const startedState = coreState(cpu);
          if (startedState !== CoreStateRunning && !sequenceBusy.has(cpu)) {
            return failAp(-5);
          }
          const deadline = performance.now() + Number(ApBootLayout.DeadlineMs);
          while (coreState(cpu) !== CoreStateHalted && performance.now() < deadline) {
            await new Promise<void>((resolve): void => {
              setTimeout(resolve, 1);
            });
          }
          if (coreState(cpu) !== CoreStateHalted) {
            await Promise.race([
              preempt(cpu, 7),
              new Promise<void>((resolve): void => {
                setTimeout(resolve, 1500);
              }),
            ]);
            if (coreState(cpu) !== CoreStateHalted) {
              nativeQuarantine(cpu);
            }
            return failAp(-110);
          }
          const stoppedKind = requireOrdinal(cpu).stopKind;
          if (stoppedKind !== 1 || core.Executed <= baseline) {
            return failAp(-5);
          }
          let canaryAfter: Uint8Array;
          try {
            canaryAfter = await readSpan(cpu, canaryBits, 8);
          } catch {
            return failAp(-5);
          }
          if (canaryAfter.length !== 8
            || apRecordWord(canaryAfter, 0) !== 0x41504b43414e4152n) {
            return failAp(-5);
          }
          if (irqProbe) {
            let guardAfter: Uint8Array;
            try {
              guardAfter = await readSpan(cpu, irqGuardBits, 8);
            } catch {
              return failAp(-5);
            }
            if (guardAfter.length !== 8
              || apRecordWord(guardAfter, 0) !== 0x41504b43414e4152n) {
              return failAp(-5);
            }
            let probeBytes: Uint8Array;
            try {
              probeBytes = await readSpan(cpu, kcpuBaseBits + 0x80n * 8n, 0x80);
            } catch {
              return failAp(-5);
            }
            const probeWord = (offset: number): bigint => apRecordWord(probeBytes, (offset - 0x80) / 8);
            if (probeWord(ApProbe.Status) !== 1n
              || probeWord(ApProbe.TimerCount) < 300n
              || probeWord(ApProbe.TimerAck) !== probeWord(ApProbe.TimerCount)
              || probeWord(ApProbe.NestMax) !== 1n
              || probeWord(ApProbe.NestOverflow) !== 0n
              || probeWord(ApProbe.EoiCount) !== 1n
              || probeWord(ApProbe.DoubleEoi) !== 1n
              || probeWord(ApProbe.Spurious) !== 1n
              || probeWord(ApProbe.IpiCount) !== 1n
              || probeWord(ApProbe.WorkLimitHit) !== 0n) {
              return failAp(-5);
            }
          }
          let ackBytes: Uint8Array;
          try {
            ackBytes = await readSpan(cpu, ackBits, 0x28);
          } catch {
            return failAp(-5);
          }
          if (ackBytes.length !== 0x28) return failAp(-5);
          if (apRecordWord(ackBytes, 0) !== 0x32435041n) return failAp(-5);
          if (apRecordWord(ackBytes, 1) !== 1n) return failAp(-5);
          if (apRecordWord(ackBytes, 2) !== BigInt(cpu)) return failAp(-5);
          if (apRecordWord(ackBytes, 3) !== nonce) return failAp(-5);
          if (!irqProbe && apRecordWord(ackBytes, 4) !== apRecordSum(ackBytes, 4)) return failAp(-5);
          runtime.state = "online";
          runtime.ack = true;
          runtime.status = 0;
          requireOrdinal(ordinal).Executed += 1;
          return 0;
        } catch {
          return failAp(-5);
        }
      }

      export function nativeTimerEntry(ordinal: number): bigint {
        return timerEntryPc.get(ordinal) ?? 0n;
      }

      export function nativeIpiEntry(ordinal: number): bigint {
        return ipiEntryPc.get(ordinal) ?? 0n;
      }

      /** M2a：从 AP/内核映像导出的 ZIRQ2 外部向量入口。 */
      export function nativeZirqEntry(ordinal: number): bigint {
        return zirqEntryPc.get(ordinal) ?? 0n;
      }

      /**
       * Host-only M2a test API：改写 TVBR 表项以验证 PC/flags 拒绝路径。
       * 不进入客程序 ABI；只由调试宿主消息调用。
       */
      export async function nativeTestSetTvbrEntry(
        cpu: number,
        vector: number,
        pc: bigint,
        flags: bigint,
      ): Promise<number> {
        if (!Number.isInteger(cpu) || cpu < 0 || cpu >= declaredCoreCount
          || !Number.isInteger(vector) || vector < 0x20 || vector > 0x3f
          || pc < 0n || flags < 0n) {
          return -22;
        }
        const base = nativeTvbrBase(cpu);
        if (base === 0n) {
          return -22;
        }
        const entry = new Uint8Array(16);
        const view = new DataView(entry.buffer);
        view.setBigUint64(0, pc, true);
        view.setBigUint64(8, flags, true);
        try {
          await writeSpan(cpu, base + BigInt(vector) * 128n, entry);
          return 0;
        } catch {
          return -5;
        }
      }

      /** TVBR 表项解析后写回 timer 入口缓存。 */
      export function nativeSetTimerEntry(ordinal: number, entryPc: bigint): void {
        timerEntryPc.set(ordinal, entryPc);
      }

      export function nativeIpiPeek(ordinal: number): NativeIpiPending | null {
        return nativeIpiPending.get(ordinal) ?? null;
      }

      export function nativeIpiConsume(ordinal: number): void {
        nativeIpiPending.delete(ordinal);
      }

      export function nativeIpiDelivered(ordinal: number): void {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2013, 0);
      }

      export function nativeIpiLost(ordinal: number): void {
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2014, 0);
      }

      /** 读某核 TVBR sysreg #0；未设置时为 0。 */
      export function nativeTvbrBase(ordinal: number): bigint {
        return tvbrBases.get(ordinal) ?? 0n;
      }

      /** 写某核 TVBR。4 KiB 对齐、35-bit 位地址；0 表示清空。 */
      export function nativeTvbrSet(ordinal: number, base: bigint): number {
        if (base < 0n || base >= (1n << 35n) || base % 32768n !== 0n) {
          return -22;
        }
        if (base === 0n) {
          tvbrBases.delete(ordinal);
          return 0;
        }
        tvbrBases.set(ordinal, base);
        return 0;
      }

      /** TVBR 模式下该核的 IRQ 栈顶（KCPU 保留区的固定位置）。 */
      export function nativeTvbrStackTop(ordinal: number): bigint | null {
        if (!CoreUserCores.has(ordinal) || !tvbrBases.has(ordinal)) {
          return null;
        }
        return CoreApBoot.KcpuBaseBits(ordinal) + CoreIrqStackTopBits;
      }

      /** native loop 的抢占检查/确认。 */
      export function nativePreemptRequested(ordinal: number): boolean {
        return cores.get(ordinal)?.preemptRequested === true;
      }

      export function nativeAcknowledgePreempt(ordinal: number): void {
        /* 只有取指循环看见抢占才进来。自然停机走 leaveNativeImage，不记成一次测量。 */
        noteFetchPreempt(ordinal);
        const core = cores.get(ordinal);
        if (core === undefined) {
          return;
        }
        core.preemptRequested = false;
        const resolve = core.preemptResolve;
        core.preemptResolve = null;
        if (resolve !== null) {
          resolve();
        }
      }

      export function nativeQuarantine(ordinal: number): void {
        quarantinedCores.add(ordinal);
        dropCore(ordinal);
      }

      export function nativeIsQuarantined(ordinal: number): boolean {
        return quarantinedCores.has(ordinal);
      }

      function admitFail(text: string): never {
        fail(`admit ${text}`);
      }

      /** 把已停止的目标放成兼容任务。代码在尾区里，不抄进原生映像缓冲。 */
      function placeCompat(core: MountedCore, entry: bigint, userRsp: bigint): void {
        const rip = BigInt(MapEndBits) + entry * 8n;
        const state = NativeStateRoot.Hardware.Cpu.freshNativeState(rip);
        state.compat = true;
        state.fsbase = 0n;
        state.reg[NativeRsp] = userRsp;
        core.nativeCode = new Uint8Array(0);
        core.nativeBase = rip;
        core.nativeGeneration = nextNativeGeneration();
        core.native = state;
        core.nativeArmed = true;
      }

      /**
       * 监督核让一颗已停止的核心进入兼容任务。
       * 描述符是 32 个八位组。已经有一份兼容任务，或描述符不合格时，目标保持原样。
       */
      export async function nativeAdmit(ordinal: number, target: bigint, address: bigint, length: bigint): Promise<void> {
        if (!supervisor(ordinal)) {
          admitFail("requires the supervisor");
        }
        if (length !== 32n || address < 0n || address % 8n !== 0n) {
          admitFail("descriptor");
        }
        const to = coreOrdinal(target);
        if (to === null || to === ordinal) {
          admitFail("target core is not halted");
        }
        if (compatOwners.has(to)) {
          admitFail("compat task");
        }
        const targetCore = cores.get(to);
        if (targetCore === undefined) {
          admitFail("target core is not halted");
        }
        const bytes = await readSpan(ordinal, address, 32);
        const descriptor = compatDescriptor(bytes);
        if (descriptor === null) {
          admitFail("descriptor");
        }
        await preempt(to, 3);
        if (targetCore.state !== CoreStateHalted || sequenceBusy.has(to)) {
          admitFail("target core is not halted");
        }
        await wipeRegisters(to);
        targetCore.installed = null;
        clearZapRange(to);
        clearNativeHold(targetCore);
        placeCompat(targetCore, descriptor.entry, descriptor.rsp);
        targetCore.exports = [];
        targetCore.imports = [];
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        markGuest(to);
        compatOwners.add(to);
        requireOrdinal(ordinal).Executed += 1;
      }

      /** 把已停止核心抄进槽。目标和槽号是寄存器里的值。不改这颗核心。 */
      export async function nativeCapture(ordinal: number, target: bigint, slot: bigint): Promise<void> {
        await captureContext(ordinal, target, slot);
        requireOrdinal(ordinal).Executed += 1;
      }

      /** 把槽放回已停止核心。放回后仍然停止，要另一次调度才继续。 */
      export async function nativeRestore(ordinal: number, target: bigint, slot: bigint): Promise<void> {
        await restoreContext(ordinal, target, slot);
        requireOrdinal(ordinal).Executed += 1;
      }

      /**
       * 改一颗已挂载核心的 Hz。
       * 客核心按特权指令失败，调用前的频率保持不变。
       */
      export function nativeHertz(ordinal: number, target: bigint, hertz: bigint): void {
        if (requireOrdinal(ordinal).guest) {
          fail("privileged instruction");
        }
        const to = coreOrdinal(target);
        if (to === null) {
          fail("register integer is out of range");
        }
        setHertz(to, numberFromRegister(hertz));
        requireOrdinal(ordinal).Executed += 1;
      }

      /**
       * 把动态库接到已停止核心的指令末尾。
       * 返回第一个导出在接上之后的指令编号。调用方把它写入原生寄存器，不写 ZAP 寄存器。
       */
      export async function nativeAttach(
        ordinal: number,
        target: bigint,
        address: bigint,
        length: bigint,
      ): Promise<bigint> {
        const entry = await attachImage(ordinal, target, address, length);
        requireOrdinal(ordinal).Executed += 1;
        return entry;
      }

      /** 装入、交付或卸下时丢掉上一份原生帧，并停掉还在空转的系统调用。 */
      function clearNativeHold(core: MountedCore): void {
        core.native = null;
        core.nativeReply = null;
        core.nativeWindow = null;
        core.nativeCode = null;
        core.nativeBase = null;
        core.nativeArmed = false;
        core.blockToken = null;
      }

      function contextSlot(value: bigint): number | null {
        if (value < 0n || value >= BigInt(ContextSlotLimit)) {
          return null;
        }
        const official = BigInt(OfficialContextSlotCount);
        if (value >= official && value < BigInt(LegacyReapSlotLimit)) {
          return null;
        }
        const slot = Number(value);
        if (!Number.isInteger(slot)) {
          return null;
        }
        return slot;
      }

      function contextFail(name: string, text: string): never {
        fail(`${name} ${text}`);
      }

      /**
       * 把已停止核心抄进一个槽。
       * 抄的是 8 个寄存器、留下的下一条、停止原因、时间片、当时装入的指令序列，以及别人读不到的已写入八位组。
       * 不改目标核心，也不保存可访问范围和 Hz。
       */
      async function captureContext(caller: number, targetValue: bigint, slotValue: bigint): Promise<void> {
        if (!supervisor(caller)) {
          contextFail("capture", "requires the supervisor");
        }
        const target = coreOrdinal(targetValue);
        const slot = contextSlot(slotValue);
        if (target === null || target === caller || slot === null) {
          contextFail("capture", "target core is not halted");
        }
        await preempt(target, 4);
        const targetCore = cores.get(target);
        if (targetCore === undefined || sequenceBusy.has(target)) {
          contextFail("capture", "target core is not halted");
        }
        if (targetCore.state !== CoreStateHalted) {
          /* 系统调用停走的序列把核心留在「执行中」（blocked-pace，内核查询要看见它在跑）；
             序列已经不在了，收走前按抢占同款先停在指令边界（M2-(d)）：
             否则正常从 svc/让出退出的序列一进 capture 就判「未停机」，整条换人链停摆。 */
          halt(target);
        }
        if (targetCore.installed === null && targetCore.native === null) {
          contextFail("capture", "target has no program");
        }
        if (compatOwners.has(target)) {
          contextFail("capture", "compat task");
        }
        const zap = zapCores.get(target);
        if (zap !== undefined && zap.range !== null) {
          contextFail("capture", "zap trap core");
        }
        const registers = await readImage(target);
        const cache = await readPrivate(target);
        const held = contextStorage(slot);
        held.filled = true;
        held.cursor = targetCore.resumeCursor;
        held.registers = registers.slice();
        held.steps = targetCore.installed ?? [];
        held.installedKey = targetCore.installed === null ? null : targetCore.installedKey;
        held.native = copyNative(targetCore.native);
        held.nativeReply = targetCore.nativeReply;
        held.nativeWindow = targetCore.nativeWindow;
        held.nativeCode = targetCore.nativeCode === null ? null : targetCore.nativeCode.slice();
        held.nativeBase = targetCore.nativeBase;
        held.nativeGeneration = targetCore.nativeGeneration;
        held.nativeArmed = targetCore.nativeArmed;
        held.exports = copySymbols(targetCore.exports);
        held.imports = copySymbols(targetCore.imports);
        held.stopKind = targetCore.stopKind;
        held.sliceQuota = targetCore.sliceQuota;
        held.sliceLeft = targetCore.sliceLeft;
        held.svcDest = targetCore.svcDest;
        held.latch = targetCore.latch;
        held.cache = {
          addresses: cache.addresses.slice(),
          bytes: cache.bytes.slice(),
          scratch: cache.scratch.slice(),
          frameHeld: cache.frameHeld,
          frame: cache.frame,
        };
        /* 换人是扫表的未完工作（M2-(d)）：收走之后还有放回/交回复/调度，
           监督核在这一串走完之前不能睡进 yieldTurn，否则半截换回就永远停着。 */
        releaseGateWait();
      }

      /**
       * 把槽放回已停止的核心。放回后仍然停止，要另一次 schedule 才继续。私有写入整份替换，地址不换算。
       * 官方槽号 OfficialSlotCount（256）起是旧 reap 变体（M2 触发点 (d)，2026-11-06）：放回 槽号-256 的上下文，
       * 并把恢复 PC 换成槽内私有字节里的清扫入口（映像入口单元写下的 __dtor_sweep 标号），
       * 丢掉没回复的系统调用状态——被放弃的任务从清扫入口跑一次、清理后正常退出。
       * 0 到 255 的原语义不变；调度器扩展槽从 512 起，宿主按需增长存储。
       */
      async function restoreContext(caller: number, targetValue: bigint, slotValue: bigint): Promise<void> {
        if (!supervisor(caller)) {
          contextFail("restore", "requires the supervisor");
        }
        const official = BigInt(OfficialContextSlotCount);
        const reap = slotValue >= official && slotValue < BigInt(LegacyReapSlotLimit);
        const slot = contextSlot(reap ? slotValue - official : slotValue);
        const target = coreOrdinal(targetValue);
        if (target === null || target === caller || slot === null) {
          contextFail("restore", "target core is not halted");
        }
        await preempt(target, 5);
        const targetCore = cores.get(target);
        if (targetCore === undefined || sequenceBusy.has(target)) {
          contextFail("restore", "target core is not halted");
        }
        if (targetCore.state !== CoreStateHalted) {
          /* 同 capture：blocked-pace 的残留「执行中」按抢占同款先停（M2-(d)）。 */
          halt(target);
        }
        const held = contextSlots[slot];
        if (held?.filled !== true) {
          contextFail("restore", "slot is empty");
        }
        /* reap 变体：清扫入口从槽里的私有字节取（M2-(d)）。
           不走保持位、也不让内核按窗口地址读：同核共享换回后那格被另一任务的
           私有整份替换盖住，而且窗口里的写入从不上主板，按地址读到的永远不是它。 */
        let reapSweep = 0n;
        if (reap) {
          /* 清扫入口（kUi+158 格 = __dtor_sweep 的标号）在 scratchWords[158] 里：
             kUi 格块（ScratchBase..ScratchLimit）被引擎的 absorbScratch 就地收进 scratch 字组，
             从不进 keptOctets、也从不上主板——按窗口地址读永远是 0（M2-(d) 实证）。
             copyPrivate/replacePrivate 的 scratch 字段随上下文整份迁移，这里才是权威来源。 */
          const words = held.cache.scratch;
          const cell = words[DtorSweepCellIndex];
          reapSweep = cell ?? 0n;
        }
        if (compatOwners.has(target) || held.native?.compat === true) {
          contextFail("restore", "compat task");
        }
        await plantRegisters(target, held.registers);
        await plantPrivate(target, held.cache);
        await seedLegacyStack(target, held.cache);
        /* 换人后读缓存随上下文作废：上一份任务留下的读缓存不属于这份上下文，
           监督核又可能刚改过窗口（fd/计数/读回正文），留着会读到旧值（M2-(d) reap）。 */
        targetCore.port.postMessage({ kind: "forget-reads" });
        targetCore.installed = held.steps.length === 0 ? null : held.steps;
        targetCore.installedKey = held.installedKey;
        if (targetCore.installed !== null
          && held.installedKey !== null
          && targetCore.workerProgramKeys.includes(held.installedKey)) {
          targetCore.heldProgram = targetCore.installed;
          targetCore.heldProgramKey = held.installedKey;
        } else {
          targetCore.heldProgram = null;
          targetCore.heldProgramKey = null;
        }
        targetCore.native = copyNative(held.native);
        targetCore.nativeReply = held.nativeReply;
        targetCore.nativeWindow = held.nativeWindow;
        targetCore.nativeCode = held.nativeCode === null ? null : held.nativeCode.slice();
        targetCore.nativeBase = held.nativeBase;
        targetCore.nativeGeneration = nextNativeGeneration();
        targetCore.nativeArmed = held.nativeArmed;
        targetCore.exports = copySymbols(held.exports);
        targetCore.imports = copySymbols(held.imports);
        targetCore.resumeCursor = held.cursor;
        targetCore.stopKind = held.stopKind;
        targetCore.sliceQuota = held.sliceQuota;
        targetCore.sliceLeft = held.sliceLeft;
        targetCore.svcDest = held.svcDest;
        targetCore.latch = held.latch;
        if (reap) {
          if (reapSweep > 0n) {
            /* M2 触发点 (d)：恢复 PC 换成清扫入口（映像入口单元的 __dtor_sweep 标号），
               没回复的系统调用作废——被放弃的任务从清扫入口跑一次、清理后正常退出。
               原生帧的续跑点是帧里的 rip，不看 resumeCursor——原生映像任务（当前只有内核）
               不走放弃清扫；命令/应用都是装入序列，走这里。 */
            targetCore.resumeCursor = Number(reapSweep);
            targetCore.stopKind = 1;
          } else {
            /* 没有清扫入口：这台映像没有析构记录，没有要扫的。
               保持停机并摘掉程序，schedule 不会再跑它；
               下一次扫表按「清扫已停」走 procSwept 收尾，所有权对象泄漏，如实如此。 */
            targetCore.resumeCursor = null;
            targetCore.stopKind = 0;
            targetCore.installed = null;
            targetCore.installedKey = null;
            targetCore.heldProgram = null;
            targetCore.heldProgramKey = null;
          }
          targetCore.latch = null;
          targetCore.nativeReply = null;
          targetCore.svcDest = null;
        }
        /* 同 capture：放回之后还有交回复/调度，换人没走完之前监督核不能睡（M2-(d)）。 */
        /* 放回改了 stopKind/续跑点（reap 变体、无析构摘除都是），查询面要跟着重发：
           否则扫表还看见旧的「停在系统调用里（原因 2）」，清扫停机永远走不到 procSwept，
           等待者永远收不到交回（M2-(d) reap 实证）。 */
        publishCpuQuery();
        releaseGateWait();
      }

      /** 把目标核心的 8 个寄存器写成 0。目标这时是停止的，不能用 Place。 */
      function wipeRegisters(ordinal: number): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (core.wiped !== null || core.pending !== null) {
          installFail("target core is not halted");
        }
        return new Promise((resolve): void => {
          core.wiped = resolve;
          core.port.postMessage({ kind: "wipe" });
        });
      }

      /** 装入前一次消息里清寄存器、清私有写缓存并作废读缓存。 */
      function resetForInstall(ordinal: number): Promise<void> {
        const core = requireOrdinal(ordinal);
        if (core.wiped !== null || core.pending !== null) {
          installFail("target core is not halted");
        }
        return new Promise((resolve): void => {
          core.wiped = (): void => {
            core.wiped = null;
            core.cachePlanted = null;
            resolve();
          };
          core.port.postMessage({ kind: "reset" });
        });
      }

      /**
       * 把一份动态库接到已停止核心的指令末尾。
       * 库按 0 号核心的窗口编译。数据重定位加上 `目标编号 × 槽距`，跳转编号加上接入点。
       * 库自己的导入必须已经能在这颗核心上找到，否则整次失败，目标保持原样。
       * 同名导出已经都在时不再追加。返回值是入口编号，由调用方写入结果寄存器。
       */
      /**
       * 把 ZBIN 共享库接到当前 ZCP3 主安装：按主/库导入的未加载模块名匹配，
       * installLibrary 原子构建新安装；失败时 runtime 与 core.zcp3 保持旧状态。
       * 下一次装入新进程会新建 ZbinRuntime 并从文件系统再取库内容。
       */
      function stageZbinLibrary(
        targetCore: MountedCore,
        octets: Uint8Array,
      ): bigint {
        let inspection;
        try {
          inspection = inspectImage(octets, {
            role: "any",
            cache: imageParseCache,
            maxEffectiveImageBytes: BigInt(InstallOctetLimit),
          });
        } catch {
          attachFail("program image");
        }
        if (inspection.format !== "ZBIN" || inspection.zbin === null || inspection.kind !== 2) {
          attachFail("is not a dynamic library");
        }
        let total = 0;
        for (const item of targetCore.zcp3StagedLibraries) {
          total += item.length;
        }
        if (targetCore.zcp3StagedLibraries.length >= 64 || total + octets.length > InstallOctetLimit) {
          attachFail("too many staged libraries");
        }
        targetCore.zcp3StagedLibraries.push(Uint8Array.from(octets));
        return 0n;
      }

      async function attachImage(caller: number, targetValue: bigint, address: bigint, length: bigint): Promise<bigint> {
        if (!supervisor(caller)) {
          attachFail("requires the supervisor");
        }
        const target = coreOrdinal(targetValue);
        if (target === null || target === caller) {
          attachFail("target core is not halted");
        }
        if (address < 0n || address % 8n !== 0n) {
          attachFail("address is not 8-aligned");
        }
        if (length < 0n || length > BigInt(InstallOctetLimit)) {
          attachFail("length is out of range");
        }
        const octets = await readSpan(caller, address, Number(length));
        if (octets[0] === 0x5a && octets[1] === 0x42 && octets[2] === 0x49 && octets[3] === 0x4e) {
          const targetCore = cores.get(target);
          if (targetCore === undefined) {
            attachFail("target core is not halted");
          }
          return stageZbinLibrary(targetCore, octets);
        }
        await preempt(target, 10);
        const targetCore = cores.get(target);
        if (targetCore?.state !== CoreStateHalted || sequenceBusy.has(target)) {
          attachFail("target core is not halted");
        }
        if (targetCore.installed === null && targetCore.zcp3 === null) {
          attachFail("target has no program");
        }
        if (targetCore.installed === null) {
          attachFail("target has no program");
        }
        let image: ProgramImage;
        try {
          image = decodeProgramImageCached(octets);
        } catch {
          attachFail("program image");
        }
        if (image.kind !== 2) {
          attachFail("is not a dynamic library");
        }
        const head = image.symbols[0];
        if (head === undefined) {
          attachFail("no export");
        }
        let known = 0;
        for (const item of image.symbols) {
          if (symbolIndex(targetCore.exports, item.name) !== null) {
            known += 1;
          }
        }
        if (known === image.symbols.length) {
          const existing = symbolIndex(targetCore.exports, head.name);
          if (existing === null) {
            attachFail("no symbol");
          }
          return BigInt(existing);
        }
        if (known > 0) {
          attachFail("duplicate export");
        }
        const codeBase = targetCore.installed.length;
        const staticOffset = staticUsage.get(targetCore.installed) ?? 0n;
        const staticLimit = staticOffset + staticExtent(image);
        if (staticLimit > userStaticSize) attachFail("static storage exhausted");
        const library = image.steps.slice();
        const limit = codeBase + library.length;
        /* 任务窗口程序在 attach 之前已经 bound；动态库的数据也落到同一个窗口。 */
        const bias = targetCore.boundLength > 0n
          ? targetCore.boundOrigin - BigInt(RelocateDataFloor)
          : BigInt(target) * BigInt(RelocateSlotBits);
        for (const reloc of image.relocs) {
          const current = library[reloc.index];
          if (current === undefined) {
            attachFail("relocation");
          }
          if (reloc.field === 1) {
            library[reloc.index] = retarget(current, shiftedTarget(reloc.addend, codeBase, limit, attachFail), attachFail);
          } else {
            const local = reloc.addend >= userStaticStart && reloc.addend < userStaticEnd;
            const value = reloc.addend + bias + (local ? staticOffset : 0n);
            if (value < -9223372036854775808n || value > 9223372036854775807n) {
              attachFail("relocation");
            }
            library[reloc.index] = redata(current, value, attachFail);
          }
        }
        for (const item of image.imports) {
          const found = symbolIndex(targetCore.exports, item.name);
          const current = library[item.index];
          if (found === null || current === undefined) {
            attachFail("no symbol");
          }
          library[item.index] = retarget(current, found, attachFail);
        }
        const prefix = targetCore.installed.slice();
        const nextImports: ProgramSymbol[] = [];
        for (const item of targetCore.imports) {
          const found = symbolIndex(image.symbols, item.name);
          if (found === null) {
            nextImports.push({ name: item.name, index: item.index });
            continue;
          }
          const current = prefix[item.index];
          if (current === undefined) {
            attachFail("no symbol");
          }
          prefix[item.index] = retarget(current, found + codeBase, attachFail);
        }
        const nextExports = copySymbols(targetCore.exports);
        for (const item of image.symbols) {
          nextExports.push({ name: item.name, index: item.index + codeBase });
        }
        /* 动态库按固定顺序接入。把主映像位移和每份库的内容编号串成缓存键，
           同一命令再次装入时可直接复用核心线程里的已解码程序和紧凑表。 */
        const imageId = programImageIds.get(image) ?? 0;
        const priorKey = targetCore.installedKey;
        const attachedKey = priorKey !== null && imageId > 0
          ? `${priorKey}+l${String(imageId)}`
          : null;
        targetCore.installed = prefix.concat(library);
        staticUsage.set(targetCore.installed, staticLimit);
        scheduleProgramPrefetch(target, targetCore, targetCore.installed, attachedKey);
        targetCore.exports = nextExports;
        targetCore.imports = nextImports;
        return BigInt(head.index + codeBase);
      }

      /**
       * 新映像和旧固件共用这一核心的静态区。
       * 只清这一段，不碰堆指针：堆上的旧对象不再被引用，新的分配从当前堆顶继续。
       */
      async function zeroInstalledStatics(caller: number, target: number): Promise<void> {
        const strideBits: number = Machine.CompilerStaticStrideBits;
        if (strideBits < 8 || strideBits % 8 !== 0) {
          return;
        }
        const origin = BigInt(Machine.CompilerStaticAtBits) + BigInt(target) * BigInt(RelocateSlotBits);
        const bytes = new Uint8Array(strideBits / 8);
        await writeSpan(caller, origin, bytes);
      }

      /**
       * ZNB1 的代码从文件头之后开始。
       * 取指用装入时抄下的字节，入口位地址是文件起点加 96。
       * 头不对时还没抢占，目标核心保持原样。
       */
      async function installNativeImage(
        caller: number,
        target: number,
        targetCore: MountedCore,
        address: bigint,
        octets: Uint8Array,
      ): Promise<void> {
        if (!supervisor(caller)) {
          installFail("program image");
        }
        if (octets.length < 12 || octets.length > InstallOctetLimit) {
          installFail("program image");
        }
        let inspection;
        try {
          inspection = inspectImage(octets, {
            role: "exec",
            cache: imageParseCache,
            maxEffectiveImageBytes: BigInt(InstallOctetLimit),
          });
        } catch {
          installFail("program image");
        }
        if (inspection.format !== "ZNB1" || inspection.native === null) {
          installFail("program image");
        }
        const parsed = inspection.native;
        const code = parsed.code;
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, caller, 2010, target);
        await preempt(target, 6);
        if (targetCore.state !== CoreStateHalted || sequenceBusy.has(target)) {
          installFail("target core is not halted");
        }
        /* reset 一次消息同时清寄存器、私有写缓存并作废读缓存，少一次跨线程往返。 */
        await resetForInstall(target);
        /* 上一份程序的静态就绪标志还留在同一段地址。
           原生映像不走 ExecuteLoad 对这面标志的改写，标志仍是 1 时会跳过初始化，
           接着把长度是 0 的旧指针当下标表，检查失败就 halt。
           换上新映像之前把这一核心的静态区清成 0，新的就绪标志才会重新分配。 */
        await zeroInstalledStatics(caller, target);
        targetCore.installed = null;
        clearZapRange(target);
        clearNativeHold(targetCore);
        clearZcp3Hold(targetCore);
        placeNative(targetCore, target, code, address + 96n);
        const symbols = parsed.symbols;
        const timerEntry = symbols.find((item) => item.name === "timerTrapEntry") ?? null;
        if (timerEntry === null) {
          timerEntryPc.delete(target);
        } else {
          const nativeBase = targetCore.nativeBase;
          if (nativeBase === null) {
            installFail("native base");
          }
          const entryPc = nativeBase + BigInt(timerEntry.index) * 8n;
          timerEntryPc.set(target, entryPc);
          if (target === 2) {
            const entryBytes = new Uint8Array(8);
            const entryValue = entryPc;
            for (let index = 0; index < 8; index += 1) {
              entryBytes[index] = Number((entryValue >> BigInt(index * 8)) & 0xffn);
            }
            try {
              await writeSpan(caller, BringupLayout.TrapCtlBaseBits + BringupLayout.TrapCtlFieldBits.TimerEntryPc, entryBytes);
            } catch {
              /* TrapCtl 尚未初始化时写失败；宿主 map 仍可用。 */
            }
          }
        }
        const ipiEntry = symbols.find((item) => item.name === "ipiTrapEntry") ?? null;
        if (ipiEntry === null) {
          ipiEntryPc.delete(target);
        } else {
          const nativeBase = targetCore.nativeBase;
          if (nativeBase === null) {
            installFail("native base");
          }
          ipiEntryPc.set(target, nativeBase + BigInt(ipiEntry.index) * 8n);
        }
        const zirqEntry = symbols.find((item) => item.name === "zirqTrapEntry") ?? null;
        if (zirqEntry === null) {
          zirqEntryPc.delete(target);
        } else {
          const nativeBase = targetCore.nativeBase;
          if (nativeBase === null) {
            installFail("native base");
          }
          zirqEntryPc.set(target, nativeBase + BigInt(zirqEntry.index) * 8n);
          await publishBspZirqVectors(target);
        }
        targetCore.exports = [];
        targetCore.imports = [];
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        markGuest(target);
        inheritCommand(caller, target);
      }

      /**
       * 把映像装到另一颗核心。正在执行时先停在下一条指令边界。
       * 解码失败、重定位对不上，或目标不合格时，不改那颗核心的序列和寄存器。
       * 已经抢占之后若后续失败，目标保持停止，不自动再调度。
       * 版本 2 种类 1 的数据立即数先加上目标核心相对 0 号的窗口位移，再清寄存器。
       * 动态库不能整段换上，必须用 attach 接到已有序列后面。
       */
      async function installImage(caller: number, targetValue: bigint, address: bigint, length: bigint): Promise<void> {
        /* 装载是宿主边界。只在监督核正在处理 svc 时记，启动期没有父的装载不记。 */
        const span = gateSvcSpan === 0
          ? 0
          : traceSpanBegin(TraceOp.Install, TraceLayer.Core, caller, gateSvcSpan, targetValue, length);
        try {
          await installImageInner(caller, targetValue, address, length);
        } finally {
          if (span !== 0) {
            traceSpanEnd(TraceOp.InstallEnd, TraceLayer.Core, caller, span, 0, 0);
          }
        }
      }

      async function installImageInner(caller: number, targetValue: bigint, address: bigint, length: bigint): Promise<void> {
        if (!supervisor(caller)) {
          installFail("requires the supervisor");
        }
        const target = coreOrdinal(targetValue);
        if (target === null || target === caller) {
          installFail("target core is not halted");
        }
        const targetCore = cores.get(target);
        if (targetCore === undefined) {
          installFail("target core is not halted");
        }
        if (address < 0n || address % 8n !== 0n) {
          installFail("address is not 8-aligned");
        }
        if (length < 0n || length > BigInt(InstallOctetLimit)) {
          installFail("length is out of range");
        }
        const octets = await readSpan(caller, address, Number(length));
        if (octets[0] === 0x5a && octets[1] === 0x42 && octets[2] === 0x49 && octets[3] === 0x4e) {
          await installZbinImage(caller, target, targetCore, octets);
          return;
        }
        if (octets[0] === 0x5a && octets[1] === 0x4e && octets[2] === 0x42 && octets[3] === 0x31) {
          await installNativeImage(caller, target, targetCore, address, octets);
          return;
        }
        /* zeros.zap/1：共享契约严格校验头、可执行位、负载长度/UTF-8/摘要；无重定位，直接按行装到目标。 */
        if (octets[0] === 0x5a && octets[1] === 0x5a && octets[2] === 0x41 && octets[3] === 0x50) {
          let inspection;
          try {
            inspection = inspectImage(octets, {
              role: "exec",
              cache: imageParseCache,
              maxEffectiveImageBytes: BigInt(InstallOctetLimit),
            });
          } catch {
            installFail("program image");
          }
          if (inspection.zap === null) {
            installFail("program image");
          }
          const steps: CpuInstruction[] = [];
          for (const line of inspection.zap.lines) {
            if (line.length === 0) continue;
            const step = parseCpuInstruction(line);
            if (step !== null) steps.push(step);
          }
          if (steps.length === 0) {
            installFail("program image");
          }
          seatImage(target, steps);
          const seated = requireOrdinal(target);
          seated.installed = appendZapHandlers(target, seated.installed ?? steps);
          scheduleProgramPrefetch(target, seated, seated.installed);
          return;
        }
        let image: ProgramImage;
        try {
          image = decodeProgramImageCached(octets);
        } catch {
          installFail("program image");
        }
        if (image.kind === 2) {
          installFail("dynamic library");
        }
        /* 旧布局按核心槽重定位。任务窗口布局在 install 之前已经 bound，
           数据地址加上 windowOrigin - DataFloor；两种布局共用这条公式。 */
        const bias = targetCore.boundLength > 0n
          ? targetCore.boundOrigin - BigInt(RelocateDataFloor)
          : BigInt(target) * BigInt(RelocateSlotBits);
        const imageId = programImageIds.get(image) ?? 0;
        const hasHandlers = (zapCores.get(target)?.handlers.size ?? 0) > 0;
        const installedKey = !hasHandlers && imageId > 0 ? `img${String(imageId)}:b${bias.toString(36)}` : null;
        const cachedPlaced = installedKey === null ? undefined : relocatedProgramCache.get(installedKey);
        let placed: CpuInstruction[];
        perfCounter(PerfProbeKind.CacheLookup, 1);
        if (installedKey !== null && cachedPlaced !== undefined) {
          relocatedProgramCache.delete(installedKey);
          relocatedProgramCache.set(installedKey, cachedPlaced);
          placed = cachedPlaced;
          perfCounter(PerfProbeKind.CacheHit, 1);
          perfMark(PerfProbeKind.CacheHit, installedKey.length, targetValue, bias);
        } else {
          perfCounter(PerfProbeKind.CacheMiss, 1);
          perfMark(PerfProbeKind.CacheMiss, installedKey?.length ?? 0, targetValue, bias);
          placed = image.steps.slice();
          for (const reloc of image.relocs) {
          const current = placed[reloc.index];
          if (current === undefined) {
            installFail("relocation");
          }
          if (reloc.field === 1) {
            placed[reloc.index] = retarget(current, shiftedTarget(reloc.addend, 0, placed.length, installFail), installFail);
          } else if (reloc.field === 0) {
            const value = reloc.addend + bias;
            if (value < -9223372036854775808n || value > 9223372036854775807n) {
              installFail("relocation");
            }
            placed[reloc.index] = redata(current, value, installFail);
          } else {
            installFail("relocation");
          }
        }
        /* 只有没有重定位表的旧映像才需要推断。PIE 的表已经列出全部地址，
           未列出的立即数是常量（例如参数块偏移、1 MiB），不能再加一次窗口位移。 */
        const dataFloor = BigInt(RelocateDataFloor);
        const origin = dataFloor + bias;
        for (let index = 0; image.relocs.length === 0 && index < placed.length; index += 1) {
          const step = placed[index];
          if (step === undefined) {
            continue;
          }
          if (step.Op === "load" || step.Op === "store") {
            if (step.Address >= dataFloor && step.Address < origin) {
              placed[index] = { ...step, Address: step.Address + bias };
            }
          } else if (step.Op === "place") {
            /* 用户映像段里的地址要加窗口位移。
               FNV 初值 2166136261、一天的毫秒数 86400000 也大于该段、又小于窗口起点，
               那些是常量，不能加。
               非 PIE 的壳把 kStack、kHeap 放在 0 号槽的编译器锚点上，锚点高于用户映像上限。
               只认这几个锚点本身，不加锚点之间的普通整数。 */
            const stackAt = BigInt(Machine.CompilerStackAtBits);
            const heapAt = BigInt(Machine.CompilerHeapAtBits);
            const staticAt = BigInt(Machine.CompilerStaticAtBits);
            const heapPtrAt = BigInt(Machine.CompilerHeapPtrAtBits);
            const anchor = step.Data === stackAt || step.Data === heapAt || step.Data === staticAt || step.Data === heapPtrAt;
            if ((step.Data >= dataFloor && step.Data < BigInt(Machine.UserImageLimitBits))
              || (anchor && step.Data < origin)) {
              placed[index] = { ...step, Data: step.Data + bias };
            }
          }
        }
          if (installedKey !== null) {
            relocatedProgramCache.set(installedKey, placed);
            while (relocatedProgramCache.size > RelocatedProgramCacheEntries) {
              const oldest = relocatedProgramCache.keys().next().value;
              if (oldest === undefined) {
                break;
              }
              relocatedProgramCache.delete(oldest);
              perfCounter(PerfProbeKind.CacheEvict, 1);
            }
          }
        }
        await preempt(target, 7);
        if (targetCore.state !== CoreStateHalted || sequenceBusy.has(target)) {
          installFail("target core is not halted");
        }
        await resetForInstall(target);
        /* -pie 入口 stub 把 kStack 写进 kSp 单元。解释器的私有窗口缓存可能在
           同核 install/release 时被清掉；这里把同一个值直接写进真实内存，
           保证 prologue 读到的帧基址不是 0。 */
        const entryPlace = placed[0];
        const entryStore = placed[1];
        if (entryPlace !== undefined && entryStore !== undefined
          && entryPlace.Op === "place" && entryStore.Op === "store"
          && entryPlace.Register === entryStore.Register
          && accessBits(entryStore.Opcode) === 64) {
          const octets = new Uint8Array(8);
          let rest = entryPlace.Data < 0n ? entryPlace.Data + (1n << 64n) : entryPlace.Data;
          for (let index = 0; index < 8; index += 1) {
            octets[index] = Number(rest & 0xffn);
            rest >>= 8n;
          }
          if (!directRamWriteSpan(entryStore.Address, octets)) {
            await writeSpan(target, entryStore.Address, octets);
          }
          await seedPrivate(target, entryStore.Address, octets);
        }
        await seedLegacyStack(target, null);
        clearZcp3Hold(targetCore);
        targetCore.installed = appendZapHandlers(target, placed);
        staticUsage.set(targetCore.installed, staticExtent(image));
        scheduleProgramPrefetch(target, targetCore, targetCore.installed, installedKey);
        clearNativeHold(targetCore);
        targetCore.exports = copySymbols(image.symbols);
        targetCore.imports = copySymbols(image.imports);
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        markGuest(target);
        inheritCommand(caller, target);
      }

      /**
       * 把已经解码的程序放上一颗停止的核心，不启动。
       * 这是上电时的宿主交付，不是客程序的 install。
       * 自检里的 release 会把可访问长度收成 0。宿主交付要回到刚挂载的样子：
       * 没有窗口、不是客核心，否则装入程序的第一条写就会被收成整机失败。
       * 寄存器保持挂载时的 0，不必再走一轮清寄存器。
       * 固件循环稍后用 schedule 启动它，读盘因此不必占住换红点的那一核。
       */
      /**
       * 硬件栈放在这颗核心窗口的顶端，向低地址长。
       * 编译器的帧和堆在窗口下半段。调用只在顶端留返回地址，两边碰不到。
       */
      function hardwareRsp(ordinal: number): bigint {
        const top = BigInt(RelocateDataFloor) + BigInt(ordinal + 1) * BigInt(RelocateSlotBits);
        return top / 8n;
      }

      /** 抄下代码，入口在代码起点。栈指针先放到窗口顶端，第一条调用才有地方落。 */
      function placeNative(core: MountedCore, ordinal: number, code: Uint8Array, base: bigint): void {
        const state = NativeStateRoot.Hardware.Cpu.freshNativeState(base);
        state.reg[NativeRsp] = hardwareRsp(ordinal);
        core.nativeCode = code;
        core.nativeBase = base;
        core.nativeGeneration = nextNativeGeneration();
        core.native = state;
        core.nativeArmed = true;
      }

      /**
       * 上电时把 ZNB1 放上一颗停止的核心，不启动。
       * 和 seatImage 一样：没有窗口、不是客核心。固件稍后 schedule 它。
       * 代码不在内存里，取指用装入时抄下的字节，入口是位地址 96。
       */
      export function seatNativeImage(ordinal: number, octets: Uint8Array): void {
        const targetCore = requireOrdinal(ordinal);
        if (targetCore.state !== CoreStateHalted || sequenceBusy.has(ordinal)) {
          fail("target core is not halted");
        }
        if (octets.length < 12 || octets.length > InstallOctetLimit) {
          fail("program image");
        }
        let inspection;
        try {
          inspection = inspectImage(octets, {
            role: "exec",
            cache: imageParseCache,
            maxEffectiveImageBytes: BigInt(InstallOctetLimit),
          });
        } catch {
          fail("program image");
        }
        if (inspection.format !== "ZNB1" || inspection.native === null) {
          fail("program image");
        }
        const code = inspection.native.code;
        targetCore.installed = null;
        clearNativeHold(targetCore);
        clearZcp3Hold(targetCore);
        placeNative(targetCore, ordinal, code, 96n);
        targetCore.exports = [];
        targetCore.imports = [];
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        targetCore.boundOrigin = 0n;
        targetCore.boundLength = -1n;
        targetCore.guest = false;
        targetCore.latch = null;
      }

      export function seatImage(ordinal: number, steps: readonly CpuInstruction[]): void {
        const targetCore = requireOrdinal(ordinal);
        if (targetCore.state !== CoreStateHalted || sequenceBusy.has(ordinal)) {
          fail("target core is not halted");
        }
        targetCore.installed = steps.slice();
        clearZapRange(ordinal);
        clearNativeHold(targetCore);
        clearZcp3Hold(targetCore);
        targetCore.exports = [];
        targetCore.imports = [];
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        /* install 不改调用者已经划定的窗口；release 才清窗口。历史上这里清成
           0/-1 会让用户在 install 后丢失 home，shell4 只能靠二次 bound 补救。 */
        targetCore.guest = false;
        targetCore.latch = null;
      }

      /* -------------------------------------------------------------------- */
      /* ZBIN/ZCP3 核心装入与调度                                              */
      /* -------------------------------------------------------------------- */

      /* Guest layout inside the 8 MiB task window (LoaderProcessSpanBits =
         67,108,864 bits = 8 MiB bytes):
            [0, 1 MiB)     legacy ABI home frame, paths, bytes, args block
            [1 MiB, 2 MiB) bridge staging for paths and transfer vectors
            [2 MiB, 4 MiB) kernel guestAlloc arena (service 2 bump floor)
            [4 MiB, 8 MiB) ZBIN image, DATA/BSS and stack (address space)
         */

      const GuestZbinBaseOffsetBytes = 4194304n;
      const GuestZbinStageOffsetBytes = 1048576n;
      const GuestZbinArenaOffsetBytes = 2097152n;
      const GuestZbinArenaBytes = 2097152n;
      const Zcp3BridgeMaxTransferBytes = 1048576n;
      const Zcp3BridgeMaxVectors = 64n;

      function zcp3ReadU64(bytes: Uint8Array, at: number): bigint {
        let value = 0n;
        for (let index = 7; index >= 0; index -= 1) {
          value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
        }
        return value;
      }

      function zcp3U64Bytes(value: bigint): Uint8Array {
        const out = new Uint8Array(8);
        let current = BigInt.asUintN(64, value);
        for (let index = 0; index < 8; index += 1) {
          out[index] = Number(current & 0xffn);
          current >>= 8n;
        }
        return out;
      }

      function zcp3WireStatusFromErrno(errno: bigint): { readonly status: number; readonly detail: bigint } {
        if (errno >= 0n) {
          return { status: Zcp3Status.Ok, detail: 0n };
        }
        const detail = -errno;
        if (errno === -1n || errno === -13n) return { status: Zcp3Status.Denied, detail };
        if (errno === -2n || errno === -3n || errno === -10n) return { status: Zcp3Status.NotFound, detail };
        if (errno === -5n) return { status: 14, detail };
        if (errno === -11n) return { status: Zcp3Status.Again, detail };
        if (errno === -12n) return { status: Zcp3Status.Resource, detail };
        if (errno === -14n) return { status: Zcp3Status.Fault, detail };
        if (errno === -16n) return { status: Zcp3Status.Busy, detail };
        if (errno === -17n) return { status: 17, detail };
        if (errno === -39n) return { status: Zcp3Status.Busy, detail };
        if (errno === -22n || errno === -20n || errno === -21n) return { status: Zcp3Status.Invalid, detail };
        if (errno === -7n || errno === -34n || errno === -36n) return { status: Zcp3Status.Overflow, detail };
        if (errno === -38n) return { status: Zcp3Status.Unsupported, detail };
        if (errno === -110n) return { status: Zcp3Status.Timeout, detail };
        if (errno === -6n || errno === -9n) return { status: Zcp3Status.Invalid, detail };
        return { status: Zcp3Status.Invalid, detail };
      }

      /* Legacy guest directory services return positive compact codes (0 is
         success). Map them to registered ZX/ZCP3 status values, preserving
         the original code in CQ detail for diagnostics. */
      function zcp3WireStatusFromLegacyPositive(code: bigint): { readonly status: number; readonly detail: bigint } {
        if (code === 0n) {
          return { status: Zcp3Status.Ok, detail: 0n };
        }
        if (code === 1n) return { status: Zcp3Status.Denied, detail: code };
        if (code === 2n) return { status: Zcp3Status.NotFound, detail: code };
        if (code === 3n || code === 4n || code === 6n || code === 13n || code === 14n) {
          return { status: Zcp3Status.Invalid, detail: code };
        }
        if (code === 7n) return { status: Zcp3Status.Resource, detail: code };
        if (code === 11n) return { status: 17, detail: code };
        if (code === 12n || code === 16n) return { status: Zcp3Status.Busy, detail: code };
        return { status: 14, detail: code };
      }

      function zcp3RangesOverlap(aStart: bigint, aEnd: bigint, bStart: bigint, bEnd: bigint): boolean {
        return aStart < bEnd && bStart < aEnd;
      }

      function zcp3CheckSvcOverlap(
        envelopeAddress: bigint,
        replyAddress: bigint,
        inPointer: bigint,
        inCount: bigint,
        outPointer: bigint,
        outCount: bigint,
        inputs: readonly Zcp3SvcVector[],
        outputs: readonly Zcp3SvcVector[],
      ): void {
        const envelopeEnd = envelopeAddress + 96n;
        const replyEnd = replyAddress === 0n ? 0n : replyAddress + 64n;
        const inTableEnd = inPointer === 0n ? 0n : inPointer + inCount * 16n;
        const outTableEnd = outPointer === 0n ? 0n : outPointer + outCount * 16n;
        const overlapFail = (detail: string, address: bigint): never => {
          throw new Zcp3ExecError(Zcp3Status.Invalid, `svc overlapping storage: ${detail}`, address);
        };
        if (replyAddress !== 0n) {
          if (zcp3RangesOverlap(replyAddress, replyEnd, envelopeAddress, envelopeEnd)) {
            overlapFail("reply CQ overlaps envelope", replyAddress);
          }
          if (inPointer !== 0n && zcp3RangesOverlap(replyAddress, replyEnd, inPointer, inTableEnd)) {
            overlapFail("reply CQ overlaps input vector table", replyAddress);
          }
          if (outPointer !== 0n && zcp3RangesOverlap(replyAddress, replyEnd, outPointer, outTableEnd)) {
            overlapFail("reply CQ overlaps output vector table", replyAddress);
          }
          for (const input of inputs) {
            if (zcp3RangesOverlap(replyAddress, replyEnd, input.address, input.address + input.length)) {
              overlapFail("reply CQ overlaps input bytes", replyAddress);
            }
          }
        }
        for (let index = 0; index < outputs.length; index += 1) {
          const output = outputs[index];
          if (output === undefined) {
            continue;
          }
          const start = output.address;
          const end = start + output.length;
          if (zcp3RangesOverlap(start, end, envelopeAddress, envelopeEnd)) {
            overlapFail("output bytes overlap envelope", start);
          }
          if (replyAddress !== 0n && zcp3RangesOverlap(start, end, replyAddress, replyEnd)) {
            overlapFail("output bytes overlap reply CQ", start);
          }
          if (inPointer !== 0n && zcp3RangesOverlap(start, end, inPointer, inTableEnd)) {
            overlapFail("output bytes overlap input vector table", start);
          }
          if (outPointer !== 0n && zcp3RangesOverlap(start, end, outPointer, outTableEnd)) {
            overlapFail("output bytes overlap output vector table", start);
          }
          for (const input of inputs) {
            if (zcp3RangesOverlap(start, end, input.address, input.address + input.length)) {
              overlapFail("output bytes overlap input bytes", start);
            }
          }
          for (let other = index + 1; other < outputs.length; other += 1) {
            const next = outputs[other];
            if (next === undefined) {
              continue;
            }
            if (zcp3RangesOverlap(start, end, next.address, next.address + next.length)) {
              overlapFail("output bytes overlap another output", start);
            }
          }
        }
      }

      function zcp3TotalVectorBytes(vectors: readonly Zcp3SvcVector[]): bigint {
        let total = 0n;
        for (const vector of vectors) {
          total += vector.length;
        }
        return total;
      }

      function zcp3ReadInputBytes(installation: ZbinRuntimeInstallation, vectors: readonly Zcp3SvcVector[]): Uint8Array {
        const total = zcp3TotalVectorBytes(vectors);
        const out = new Uint8Array(Number(total));
        let at = 0;
        for (const vector of vectors) {
          const bytes = installation.readMemory(vector.address, Number(vector.length));
          out.set(bytes, at);
          at += bytes.length;
        }
        return out;
      }

      function zcp3WriteOutputBytes(
        installation: ZbinRuntimeInstallation,
        vectors: readonly Zcp3SvcVector[],
        bytes: Uint8Array,
      ): number {
        let at = 0;
        for (const vector of vectors) {
          if (at >= bytes.length) {
            break;
          }
          const take = Math.min(bytes.length - at, Number(vector.length));
          if (take > 0) {
            installation.memory.writeRange(vector.address, BigInt(take), bytes.subarray(at, at + take));
            at += take;
          }
        }
        return at;
      }

      function zcp3WriteOutputWords(
        installation: ZbinRuntimeInstallation,
        vectors: readonly Zcp3SvcVector[],
        words: readonly bigint[],
      ): number {
        const bytes = new Uint8Array(words.length * 8);
        for (let index = 0; index < words.length; index += 1) {
          bytes.set(zcp3U64Bytes(words[index] ?? 0n), index * 8);
        }
        return zcp3WriteOutputBytes(installation, vectors, bytes);
      }

      function zcp3WriteCq(
        installation: ZbinRuntimeInstallation,
        header: readonly bigint[],
        replyAddress: bigint,
        status: number,
        used: bigint,
        detail: bigint,
      ): void {
        if (replyAddress === 0n) {
          return;
        }
        const cq = new Uint8Array(64);
        for (let index = 0; index < 4; index += 1) {
          cq.set(zcp3U64Bytes(header[index] ?? 0n), index * 8);
        }
        cq.set(zcp3U64Bytes(BigInt(status)), 32);
        cq.set(zcp3U64Bytes(used), 40);
        cq.set(zcp3U64Bytes(detail), 48);
        const timestamp = BigInt(Math.floor(performance.now() * 1000000));
        cq.set(zcp3U64Bytes(timestamp), 56);
        installation.memory.writeRange(replyAddress, 64n, cq);
      }

      function zcp3ParseVectors(
        memory: ZbinRuntimeInstallation["memory"],
        pointer: bigint,
        count: bigint,
        write: boolean,
        envelopeAddress: bigint,
      ): Zcp3SvcVector[] {
        if (count === 0n) {
          if (pointer !== 0n) {
            throw new Zcp3ExecError(Zcp3Status.Invalid, "svc empty vector table pointer must be zero", envelopeAddress);
          }
          return [];
        }
        if (pointer === 0n || (pointer & 7n) !== 0n) {
          throw new Zcp3ExecError(Zcp3Status.Invalid, "svc vector table pointer is not 8-byte aligned", pointer);
        }
        if (count > Zcp3BridgeMaxVectors) {
          throw new Zcp3ExecError(Zcp3Status.Overflow, "svc vector count exceeds the bridge limit", pointer);
        }
        const tableBytes = count * 16n;
        try {
          memory.validateRange(pointer, tableBytes, { read: true, allowDevice: false });
        } catch (error: unknown) {
          if (error instanceof Zcp3MemoryAccessErrorClass) {
            throw new Zcp3ExecError(error.status, `svc vector table: ${error.detail}`, error.address);
          }
          throw error;
        }
        const table = memory.readRange(pointer, tableBytes, { allowDevice: false });
        const vectors: Zcp3SvcVector[] = [];
        let total = 0n;
        const countNumber = Number(count);
        for (let index = 0; index < countNumber; index += 1) {
          const address = zcp3ReadU64(table, index * 16);
          const length = zcp3ReadU64(table, index * 16 + 8);
          if (length === 0n) {
            throw new Zcp3ExecError(Zcp3Status.Invalid, "svc vector length must be positive", address);
          }
          total += length;
          if (total > Zcp3BridgeMaxTransferBytes) {
            throw new Zcp3ExecError(Zcp3Status.Overflow, "svc vector bytes exceed the bridge limit", address);
          }
          try {
            memory.validateRange(address, length, write ? { write: true, allowDevice: false } : { read: true, allowDevice: false });
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessErrorClass) {
              throw new Zcp3ExecError(error.status, `svc vector buffer: ${error.detail}`, error.address);
            }
            throw error;
          }
          vectors.push({ address, length });
        }
        return vectors;
      }

      function zcp3MinOutputBytes(op: number): bigint {
        if (op === 1) return 40n;
        if (op === 2 || op === 3 || op === 5 || op === 8 || op === 10 || op === 14 || op === 18) return 8n;
        if (op === 9) return 72n;
        if (op === 13) return 16n;
        return 0n;
      }

      function zcp3OpSupported(op: number): boolean {
        return op === 1 || op === 2 || op === 3 || op === 4 || op === 5 || op === 6
          || op === 7 || op === 8 || op === 9 || op === 10 || op === 13 || op === 14 || op === 18
          || op === 30 || op === 31 || op === 32 || op === 33;
      }

      function zcp3PathBytes(installation: ZbinRuntimeInstallation, inputs: readonly Zcp3SvcVector[]): Uint8Array | null {
        const bytes = zcp3ReadInputBytes(installation, inputs);
        if (bytes.length < 1 || bytes.length > 8192) {
          return null;
        }
        if (bytes.includes(0)) {
          return null;
        }
        return bytes;
      }

      function zcp3LocalReply(
        installation: ZbinRuntimeInstallation,
        header: readonly bigint[],
        replyAddress: bigint,
        status: number,
        used = 0n,
        detail = 0n,
      ): number {
        zcp3WriteCq(installation, header, replyAddress, status, used, detail);
        return status;
      }

      const zcp3IntrinsicDouble = new DataView(new ArrayBuffer(8));
      const zcp3IntrinsicMagic = 0x4f4252n;
      const zcp3IntrinsicMaxArgs = 128;

      function zcp3IntrinsicDoubleBits(value: number): bigint {
        zcp3IntrinsicDouble.setFloat64(0, value, true);
        return zcp3IntrinsicDouble.getBigUint64(0, true);
      }

      function zcp3IntrinsicIntBits(value: bigint): bigint {
        const integer = Number(BigInt.asIntN(64, value));
        if (!Number.isSafeInteger(integer)) {
          throw new Zcp3ExecError(Zcp3Status.Overflow, "intrinsic integer exceeds binary64 exact range");
        }
        return zcp3IntrinsicDoubleBits(integer);
      }

      function zcp3IntrinsicDecodeInt(bits: bigint): number | null {
        zcp3IntrinsicDouble.setBigInt64(0, BigInt.asIntN(64, bits), true);
        const value = zcp3IntrinsicDouble.getFloat64(0, true);
        return Number.isSafeInteger(value) ? value : null;
      }

      function zcp3QueuePaintSync(
        ordinal: number,
        mounted: MountedCore,
        installation: ZbinRuntimeInstallation,
        numericOp: number,
        a: bigint,
        b: bigint,
        c: bigint,
        d: bigint,
      ): bigint | null {
        if (numericOp === 44 || numericOp === 45 || numericOp === 46 || numericOp === 47
          || numericOp === 48 || numericOp === 49) {
          return null;
        }
        const queueablePaint = numericOp !== 29 && numericOp !== 38 && numericOp !== 39 && numericOp !== 40;
        if (ordinal === 0 && queueablePaint) {
          queuePaint(0, { gpuOp: "accel", operation: numericOp, a, b, c, d });
          return 0n;
        }
        if (ordinal === 2 && queueablePaint) {
          if (numericOp === 42) {
            const staged = takeStagedFont(2);
            if (staged !== null) {
              queuePaint(2, { gpuOp: "accel", operation: numericOp, a, b, c, d, bytes: staged });
              return 0n;
            }
            const decoded = new DataView(new ArrayBuffer(8));
            const asInt = (bits: bigint): number | null => {
              decoded.setBigInt64(0, BigInt.asIntN(64, bits), true);
              const value = decoded.getFloat64(0, true);
              return Number.isSafeInteger(value) ? value : null;
            };
            const address = asInt(a);
            const glyphs = asInt(b);
            if (
              address !== null
              && glyphs !== null
              && address >= 0
              && address % 8 === 0
              && glyphs > 0
              && glyphs <= Math.floor(Number.MAX_SAFE_INTEGER / 4)
              && BigInt(address) + BigInt(glyphs) * 32n <= BigInt(Machine.LineBits)
            ) {
              const byteLength = glyphs * 4;
              if (byteLength <= ReadChunkOctets) {
                const glyphBits = BigInt(address);
                const lockSpan = smpLockReadSpan(glyphBits, byteLength);
                if (lockSpan !== null && lockSpan.length === byteLength) {
                  queuePaint(2, { gpuOp: "accel", operation: numericOp, a, b, c, d, bytes: lockSpan.slice() });
                  return 0n;
                }
                if (mounted.zcp3System && mounted.zcp3 === installation) {
                  const bytes = installation.memory.readRange(glyphBits, BigInt(byteLength));
                  if (bytes.length === byteLength) {
                    queuePaint(2, { gpuOp: "accel", operation: numericOp, a, b, c, d, bytes: bytes.slice() });
                    return 0n;
                  }
                }
              }
            }
            return null;
          }
          queuePaint(2, { gpuOp: "accel", operation: numericOp, a, b, c, d });
          return 0n;
        }
        return null;
      }

      function tryZcp3IntrinsicSync(
        ordinal: number,
        mounted: MountedCore,
        installation: ZbinRuntimeInstallation,
        address: bigint,
        group: bigint,
        operation: bigint,
        args: readonly bigint[],
      ): bigint | null {
        const arg = (index: number, name: string): bigint => {
          const value = args[index];
          if (value === undefined) {
            throw new Zcp3ExecError(
              Zcp3Status.Invalid,
              `intrinsic ${name} missing argument ${String(index)}`,
              address,
            );
          }
          return value;
        };
        const exactArgs = (count: number, name: string): void => {
          if (args.length !== count) {
            throw new Zcp3ExecError(
              Zcp3Status.Invalid,
              `intrinsic ${name} expects ${String(count)} arguments, got ${String(args.length)}`,
              address,
            );
          }
        };
        try {
          if (group === 1n) {
            switch (operation) {
              case 1n:
                exactArgs(1, "os.schedule");
                nativeSchedule(ordinal, arg(0, "os.schedule"));
                return 0n;
              case 2n:
                exactArgs(1, "os.slice");
                nativeSlice(ordinal, arg(0, "os.slice"));
                return 0n;
              case 3n:
                exactArgs(2, "os.pass");
                nativePass(ordinal, arg(0, "os.pass"), arg(1, "os.pass"));
                return 0n;
              case 6n: {
                exactArgs(1, "os.take");
                const pointer = arg(0, "os.take");
                if (ordinal === gateOrdinal && mounted.latch === null) {
                  return null;
                }
                const taken = nativeTake(ordinal);
                if (pointer !== 0n) {
                  try {
                    installation.memory.validateRange(pointer, 8n, { write: true, allowDevice: false });
                    installation.memory.writeRange(pointer, 8n, zcp3U64Bytes(taken.value));
                  } catch (error: unknown) {
                    if (error instanceof Zcp3MemoryAccessErrorClass) {
                      throw new Zcp3ExecError(error.status, `os.take pointer: ${error.detail}`, error.address);
                    }
                    throw error;
                  }
                }
                return taken.found;
              }
              case 7n: {
                exactArgs(3, "os.bound");
                const targetArg = arg(0, "os.bound");
                const origin = arg(1, "os.bound");
                const length = arg(2, "os.bound");
                const to = coreOrdinal(targetArg);
                if (to !== null && supervisor(ordinal)
                  && origin >= 0n && length >= 0n && origin + length >= origin) {
                  const chosen = requireOrdinal(to);
                  if (to === ordinal || (chosen.state === CoreStateHalted && !sequenceBusy.has(to))) {
                    chosen.boundOrigin = origin;
                    chosen.boundLength = length;
                    markGuest(to);
                    requireOrdinal(ordinal).Executed += 1;
                    return 0n;
                  }
                }
                return null;
              }
              case 8n:
                exactArgs(0, "os.gate");
                if (!nativeGate(ordinal)) {
                  throw new Error("gate already has a supervisor");
                }
                return 0n;
              case 15n:
                exactArgs(0, "os.tvbrRead");
                return nativeTvbrBase(ordinal);
              case 16n:
                exactArgs(1, "os.tvbrWrite");
                return BigInt(nativeTvbrSet(ordinal, arg(0, "os.tvbrWrite")));
              case 17n:
                exactArgs(1, "os.irqMask");
                return maskCpuIrq(ordinal, numberFromRegister(arg(0, "os.irqMask"))).ok ? 0n : -22n;
              case 18n:
                exactArgs(1, "os.irqUnmask");
                return unmaskCpuIrq(ordinal, numberFromRegister(arg(0, "os.irqUnmask"))).ok ? 0n : -22n;
              case 19n:
                exactArgs(1, "os.irqEoi");
                return eoiCpuIrq(ordinal, numberFromRegister(arg(0, "os.irqEoi"))).ok ? 0n : -22n;
              case 20n:
                exactArgs(0, "os.irqNesting");
                return BigInt(cpuIrqNest(ordinal));
              case 21n: {
                exactArgs(2, "os.irqWaitGeneration");
                const cpu = numberFromRegister(arg(0, "os.irqWaitGeneration"));
                const line = numberFromRegister(arg(1, "os.irqWaitGeneration"));
                if (cpu < 0 || cpu > 255 || line < 0 || line > 31) return -22n;
                return BigInt(irqWaitGeneration(cpu, line));
              }
              case 22n: {
                exactArgs(2, "os.irqWaitActive");
                const cpu = numberFromRegister(arg(0, "os.irqWaitActive"));
                const line = numberFromRegister(arg(1, "os.irqWaitActive"));
                if (cpu < 0 || cpu > 255 || line < 0 || line > 31) return -22n;
                return BigInt(irqWaitActive(cpu, line));
              }
              case 23n: {
                exactArgs(5, "os.irqWaitArm");
                const result = irqWaitArm(
                  numberFromRegister(arg(0, "os.irqWaitArm")),
                  numberFromRegister(arg(1, "os.irqWaitArm")),
                  numberFromRegister(arg(2, "os.irqWaitArm")),
                  numberFromRegister(arg(3, "os.irqWaitArm")),
                  numberFromRegister(arg(4, "os.irqWaitArm")),
                );
                return result.status === "ARMED" ? 0n : result.status === "ALREADY_COMPLETED" ? 1n : -22n;
              }
              case 24n:
                exactArgs(1, "os.irqWaitCancel");
                return irqWaitCancel(numberFromRegister(arg(0, "os.irqWaitCancel"))) === null ? 0n : 1n;
              case 25n: {
                exactArgs(2, "os.irqWaitComplete");
                const cpu = numberFromRegister(arg(0, "os.irqWaitComplete"));
                const line = numberFromRegister(arg(1, "os.irqWaitComplete"));
                if (cpu < 0 || cpu > 255 || line < 0 || line > 31) return -22n;
                return BigInt(irqWaitComplete(cpu, line).woken[0]?.taskId ?? 0);
              }
              case 26n: {
                exactArgs(2, "os.irqWaitTake");
                const cpu = numberFromRegister(arg(0, "os.irqWaitTake"));
                const line = numberFromRegister(arg(1, "os.irqWaitTake"));
                if (cpu < 0 || cpu > 255 || line < 0 || line > 31) return -22n;
                return BigInt(irqWaitTake(cpu, line)?.taskId ?? 0);
              }
              case 29n:
                exactArgs(1, "os.zapTrapDisarm");
                return BigInt(zapTrapDisarm(ordinal, numberFromRegister(arg(0, "os.zapTrapDisarm"))));
              case 31n:
                exactArgs(0, "os.onlineMask");
                return BigInt(zapOnlineMask(ordinal));
              case 32n:
                exactArgs(1, "os.zapTrapStats");
                return zapTrapStats(ordinal, numberFromRegister(arg(0, "os.zapTrapStats")));
              case 36n:
                exactArgs(0, "os.core");
                return BigInt(ordinal);
              case 39n:
                exactArgs(2, "os.hertz");
                nativeHertz(ordinal, arg(0, "os.hertz"), arg(1, "os.hertz"));
                return 0n;
              case 43n: {
                if (mounted.guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic shared lock operation", address);
                exactArgs(1, "os.smpLoad");
                const index = smpLockIndex(arg(0, "os.smpLoad"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                return Atomics.load(smpLockView(), index);
              }
              case 44n: {
                if (mounted.guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic shared lock operation", address);
                exactArgs(2, "os.smpStore");
                const index = smpLockIndex(arg(0, "os.smpStore"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                Atomics.store(smpLockView(), index, BigInt.asIntN(64, arg(1, "os.smpStore")));
                return 0n;
              }
              case 45n: {
                if (mounted.guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic shared lock operation", address);
                exactArgs(3, "os.smpCas");
                const index = smpLockIndex(arg(0, "os.smpCas"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                const expected = BigInt.asIntN(64, arg(1, "os.smpCas"));
                const desired = BigInt.asIntN(64, arg(2, "os.smpCas"));
                const old = Atomics.compareExchange(smpLockView(), index, expected, desired);
                return old === expected ? 0n : 1n;
              }
              case 46n: {
                if (mounted.guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic shared lock operation", address);
                exactArgs(2, "os.smpFetchAdd");
                const index = smpLockIndex(arg(0, "os.smpFetchAdd"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                return Atomics.add(smpLockView(), index, BigInt.asIntN(64, arg(1, "os.smpFetchAdd")));
              }
              default:
                return null;
            }
          }
          if (group === 2n) {
            if (operation !== 1n) {
              return null;
            }
            exactArgs(3, "query");
            const seatNumber = numberFromRegister(arg(0, "query"));
            const fieldNumber = numberFromRegister(arg(1, "query"));
            const indexNumber = numberFromRegister(arg(2, "query"));
            if (mounted.guest && !guestMayQuery(ordinal, seatNumber, fieldNumber, indexNumber)) {
              fail("privileged instruction");
            }
            if (seatNumber === 1 && fieldNumber === 20 && indexNumber === 0) {
              const value = queryCpu(20, 0);
              mounted.Executed += 1;
              return value;
            }
            if (seatNumber === 1 && fieldNumber === 21 && indexNumber === 0) {
              const value = queryCpu(21, 0);
              mounted.Executed += 1;
              return value;
            }
            if (seatNumber === 1 && ((fieldNumber >= 5 && fieldNumber <= 19) || (fieldNumber >= 21 && fieldNumber <= 23))) {
              const value = queryCpu(fieldNumber, indexNumber);
              mounted.Executed += 1;
              return value;
            }
            return null;
          }
          if (group === 3n) {
            if (operation !== 1n) {
              return null;
            }
            exactArgs(5, "gpu.accel");
            const subOp = arg(0, "gpu.accel");
            return zcp3QueuePaintSync(
              ordinal,
              mounted,
              installation,
              Number(subOp),
              arg(1, "gpu.accel"),
              arg(2, "gpu.accel"),
              arg(3, "gpu.accel"),
              arg(4, "gpu.accel"),
            );
          }
          if (group === 5n) {
            if (operation === 2n) {
              exactArgs(3, "font.select");
              const a = zcp3IntrinsicIntBits(arg(0, "font.select"));
              const b = zcp3IntrinsicIntBits(arg(1, "font.select"));
              const c = zcp3IntrinsicIntBits(arg(2, "font.select"));
              const d = zcp3IntrinsicIntBits(0n);
              return zcp3QueuePaintSync(ordinal, mounted, installation, 41, a, b, c, d);
            }
            if (operation === 3n) {
              exactArgs(2, "font.draw");
              const a = zcp3IntrinsicIntBits(arg(0, "font.draw"));
              const b = zcp3IntrinsicIntBits(arg(1, "font.draw"));
              const c = zcp3IntrinsicIntBits(0n);
              const d = zcp3IntrinsicIntBits(0n);
              return zcp3QueuePaintSync(ordinal, mounted, installation, 42, a, b, c, d);
            }
            return null;
          }
          if (group === 6n) {
            if (operation === 1n) {
              exactArgs(2, "ui.clear");
              const color = BigInt.asUintN(64, arg(0, "ui.clear"));
              const alpha = BigInt.asUintN(64, arg(1, "ui.clear"));
              const red = Number(color / 65536n) / 255;
              const green = Number((color / 256n) % 256n) / 255;
              const blue = Number(color % 256n) / 255;
              const opacity = Number(alpha) / 255;
              const colored = zcp3QueuePaintSync(
                ordinal,
                mounted,
                installation,
                3,
                zcp3IntrinsicDoubleBits(red),
                zcp3IntrinsicDoubleBits(green),
                zcp3IntrinsicDoubleBits(blue),
                zcp3IntrinsicDoubleBits(opacity),
              );
              if (colored === null) return null;
              return zcp3QueuePaintSync(
                ordinal,
                mounted,
                installation,
                5,
                zcp3IntrinsicDoubleBits(1),
                zcp3IntrinsicDoubleBits(0),
                zcp3IntrinsicDoubleBits(0),
                zcp3IntrinsicDoubleBits(0),
              );
            }
            if (operation === 2n) {
              exactArgs(4, "ui.clip");
              const first = zcp3QueuePaintSync(
                ordinal,
                mounted,
                installation,
                23,
                zcp3IntrinsicIntBits(4n),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
              );
              if (first === null) return null;
              if (ordinal === 0 || ordinal === 2) {
                queuePaint(ordinal, {
                  gpuOp: "accel",
                  operation: 2,
                  a: zcp3IntrinsicIntBits(arg(0, "ui.clip")),
                  b: zcp3IntrinsicIntBits(arg(1, "ui.clip")),
                  c: zcp3IntrinsicIntBits(arg(2, "ui.clip")),
                  d: zcp3IntrinsicIntBits(arg(3, "ui.clip")),
                });
                return 0n;
              }
              return null;
            }
            if (operation === 3n) {
              exactArgs(0, "ui.unclip");
              return zcp3QueuePaintSync(
                ordinal,
                mounted,
                installation,
                24,
                zcp3IntrinsicIntBits(4n),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
              );
            }
            return null;
          }
          return null;
        } catch (error: unknown) {
          if (error instanceof Zcp3ExecError) {
            throw error;
          }
          if (error instanceof Zcp3MemoryAccessErrorClass) {
            throw new Zcp3ExecError(error.status, error.detail, error.address);
          }
          const message = error instanceof Error ? error.message : "intrinsic service failed";
          const denied = message.includes("privileged") || message.includes("requires the supervisor");
          throw new Zcp3ExecError(denied ? Zcp3Status.Denied : Zcp3Status.Invalid, message, address);
        }
      }

      function zcp3IntrinsicEnvelope(
        ordinal: number,
        mounted: MountedCore,
        installation: ZbinRuntimeInstallation,
        address: bigint,
        words: readonly bigint[],
      ): bigint | null {
        if (words[1] !== 1n) {
          throw new Zcp3ExecError(Zcp3Status.Invalid, "intrinsic envelope version must be 1", address);
        }
        for (const index of [2, 5, 8, 9, 10, 11]) {
          if ((words[index] ?? 0n) !== 0n) {
            throw new Zcp3ExecError(Zcp3Status.Invalid, `intrinsic envelope reserved word ${String(index)} must be 0`, address);
          }
        }
        const group = words[3] ?? 0n;
        const operation = words[4] ?? 0n;
        if (group < 1n || group > 6n) {
          throw new Zcp3ExecError(Zcp3Status.Invalid, "intrinsic envelope group is outside 1 to 6", address);
        }
        const argcRaw = words[7] ?? 0n;
        if (argcRaw > BigInt(zcp3IntrinsicMaxArgs)) {
          throw new Zcp3ExecError(Zcp3Status.Invalid, "intrinsic argument count exceeds the bridge limit", address);
        }
        const argc = Number(argcRaw);
        const argPtr = words[6] ?? 0n;
        const args: bigint[] = [];
        if (argc > 0) {
          if (argPtr === 0n || (argPtr & 7n) !== 0n) {
            throw new Zcp3ExecError(Zcp3Status.Invalid, "intrinsic argument pointer is not 8-byte aligned", argPtr);
          }
          const tableBytes = BigInt(argc * 8);
          try {
            installation.memory.validateRange(argPtr, tableBytes, { read: true, allowDevice: false });
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessErrorClass) {
              throw new Zcp3ExecError(error.status, `intrinsic argument array: ${error.detail}`, error.address);
            }
            throw error;
          }
          let raw: Uint8Array;
          try {
            raw = installation.memory.readRange(argPtr, tableBytes, { allowDevice: false });
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessErrorClass) {
              throw new Zcp3ExecError(error.status, `intrinsic argument array: ${error.detail}`, error.address);
            }
            throw error;
          }
          for (let index = 0; index < argc; index += 1) {
            args.push(zcp3ReadU64(raw, index * 8));
          }
        }
        const fast = tryZcp3IntrinsicSync(ordinal, mounted, installation, address, group, operation, args);
        if (fast !== null) {
          return fast;
        }
        const pending: Zcp3SvcPending = {
          envelopeAddress: address,
          header: words,
          op: 0,
          objectValue: 0n,
          inputs: [],
          outputs: [],
          replyAddress: 0n,
          kind: "intrinsic",
          intrinsic: { group, operation, args },
          phase: "new",
          subStep: 0,
          partial: [],
          legacyService: 0,
          readyStatus: 0,
          readyValue: 0n,
        };
        mounted.zcp3Svc = pending;
        return null;
      }

      async function zcp3IntrinsicWriteback(
        ordinal: number,
        core: MountedCore,
        installation: ZbinRuntimeInstallation,
        bitAddress: bigint,
        byteLength: number,
      ): Promise<void> {
        if (byteLength <= 0) {
          return;
        }
        if (bitAddress < 0n || (bitAddress & 7n) !== 0n) {
          throw new Zcp3ExecError(Zcp3Status.Invalid, "intrinsic writeback address is not 8-byte aligned", bitAddress);
        }
        /* A system ZBIN image addresses machine physical memory directly;
           the board already wrote to that physical range. */
        if (core.zcp3System && bitAddress < BigInt(Machine.LineBits)) {
          return;
        }
        const byteAddress = bitAddress / 8n;
        try {
          installation.memory.validateRange(byteAddress, BigInt(byteLength), { write: true, allowDevice: false });
        } catch (error: unknown) {
          if (error instanceof Zcp3MemoryAccessErrorClass) {
            throw new Zcp3ExecError(error.status, `intrinsic writeback: ${error.detail}`, error.address);
          }
          throw error;
        }
        const bytes = await readSpan(ordinal, bitAddress, byteLength);
        if (bytes.length !== byteLength) {
          throw new Zcp3ExecError(Zcp3Status.Fault, "intrinsic writeback read was short", bitAddress);
        }
        try {
          installation.memory.writeRange(byteAddress, BigInt(byteLength), bytes);
        } catch (error: unknown) {
          if (error instanceof Zcp3MemoryAccessErrorClass) {
            throw new Zcp3ExecError(error.status, `intrinsic writeback: ${error.detail}`, error.address);
          }
          throw error;
        }
      }

      async function executeZcp3Intrinsic(
        ordinal: number,
        core: MountedCore,
        installation: ZbinRuntimeInstallation,
        pending: Zcp3SvcPending,
      ): Promise<bigint> {
        const intrinsic = pending.intrinsic;
        if (intrinsic === null) {
          throw new Zcp3ExecError(Zcp3Status.Invalid, "intrinsic request is incomplete", pending.envelopeAddress);
        }
        const address = pending.envelopeAddress;
        const guest = core.guest;
        const group = intrinsic.group;
        const operation = intrinsic.operation;
        const args = intrinsic.args;
        const arg = (index: number, name: string): bigint => {
          const value = args[index];
          if (value === undefined) {
            throw new Zcp3ExecError(
              Zcp3Status.Invalid,
              `intrinsic ${name} missing argument ${String(index)}`,
              address,
            );
          }
          return value;
        };
        const exactArgs = (count: number, name: string): void => {
          if (args.length !== count) {
            throw new Zcp3ExecError(
              Zcp3Status.Invalid,
              `intrinsic ${name} expects ${String(count)} arguments, got ${String(args.length)}`,
              address,
            );
          }
        };
        try {
          if (group === 1n) {
            switch (operation) {
              case 1n:
                exactArgs(1, "os.schedule");
                nativeSchedule(ordinal, arg(0, "os.schedule"));
                return 0n;
              case 2n:
                exactArgs(1, "os.slice");
                nativeSlice(ordinal, arg(0, "os.slice"));
                return 0n;
              case 3n:
                exactArgs(2, "os.pass");
                nativePass(ordinal, arg(0, "os.pass"), arg(1, "os.pass"));
                return 0n;
              case 6n: {
                exactArgs(1, "os.take");
                const pointer = arg(0, "os.take");
                let taken = nativeTake(ordinal);
                if (taken.found === 0n && ordinal === gateOrdinal) {
                  await nativeWaitLatch(true);
                  taken = nativeTake(ordinal);
                }
                if (pointer !== 0n) {
                  try {
                    installation.memory.validateRange(pointer, 8n, { write: true, allowDevice: false });
                    installation.memory.writeRange(pointer, 8n, zcp3U64Bytes(taken.value));
                  } catch (error: unknown) {
                    if (error instanceof Zcp3MemoryAccessErrorClass) {
                      throw new Zcp3ExecError(error.status, `os.take pointer: ${error.detail}`, error.address);
                    }
                    throw error;
                  }
                }
                return taken.found;
              }
              case 7n:
                exactArgs(3, "os.bound");
                await nativeBound(ordinal, arg(0, "os.bound"), arg(1, "os.bound"), arg(2, "os.bound"));
                return 0n;
              case 8n:
                exactArgs(0, "os.gate");
                if (!nativeGate(ordinal)) {
                  throw new Error("gate already has a supervisor");
                }
                return 0n;
              case 9n:
                exactArgs(1, "os.release");
                await nativeRelease(ordinal, arg(0, "os.release"));
                return 0n;
              case 12n:
                exactArgs(1, "os.apBoot");
                return BigInt(await nativeApBoot(ordinal, arg(0, "os.apBoot")));
              case 13n:
                exactArgs(2, "os.apBootCore");
                return BigInt(await nativeApBootCore(ordinal, numberFromRegister(arg(0, "os.apBootCore")), arg(1, "os.apBootCore")));
              case 14n:
                exactArgs(1, "os.apBootDirect");
                return BigInt(await nativeApBootDirect(ordinal, numberFromRegister(arg(0, "os.apBootDirect"))));
              case 15n:
                exactArgs(0, "os.tvbrRead");
                return nativeTvbrBase(ordinal);
              case 16n:
                exactArgs(1, "os.tvbrWrite");
                return BigInt(nativeTvbrSet(ordinal, arg(0, "os.tvbrWrite")));
              case 17n:
                exactArgs(1, "os.irqMask");
                return maskCpuIrq(ordinal, numberFromRegister(arg(0, "os.irqMask"))).ok ? 0n : -22n;
              case 18n:
                exactArgs(1, "os.irqUnmask");
                return unmaskCpuIrq(ordinal, numberFromRegister(arg(0, "os.irqUnmask"))).ok ? 0n : -22n;
              case 19n:
                exactArgs(1, "os.irqEoi");
                return eoiCpuIrq(ordinal, numberFromRegister(arg(0, "os.irqEoi"))).ok ? 0n : -22n;
              case 20n:
                exactArgs(0, "os.irqNesting");
                return BigInt(cpuIrqNest(ordinal));
              case 21n: {
                exactArgs(2, "os.irqWaitGeneration");
                const cpu = numberFromRegister(arg(0, "os.irqWaitGeneration"));
                const line = numberFromRegister(arg(1, "os.irqWaitGeneration"));
                if (cpu < 0 || cpu > 255 || line < 0 || line > 31) return -22n;
                return BigInt(irqWaitGeneration(cpu, line));
              }
              case 22n: {
                exactArgs(2, "os.irqWaitActive");
                const cpu = numberFromRegister(arg(0, "os.irqWaitActive"));
                const line = numberFromRegister(arg(1, "os.irqWaitActive"));
                if (cpu < 0 || cpu > 255 || line < 0 || line > 31) return -22n;
                return BigInt(irqWaitActive(cpu, line));
              }
              case 23n: {
                exactArgs(5, "os.irqWaitArm");
                const result = irqWaitArm(
                  numberFromRegister(arg(0, "os.irqWaitArm")),
                  numberFromRegister(arg(1, "os.irqWaitArm")),
                  numberFromRegister(arg(2, "os.irqWaitArm")),
                  numberFromRegister(arg(3, "os.irqWaitArm")),
                  numberFromRegister(arg(4, "os.irqWaitArm")),
                );
                return result.status === "ARMED" ? 0n : result.status === "ALREADY_COMPLETED" ? 1n : -22n;
              }
              case 24n:
                exactArgs(1, "os.irqWaitCancel");
                return irqWaitCancel(numberFromRegister(arg(0, "os.irqWaitCancel"))) === null ? 0n : 1n;
              case 25n: {
                exactArgs(2, "os.irqWaitComplete");
                const cpu = numberFromRegister(arg(0, "os.irqWaitComplete"));
                const line = numberFromRegister(arg(1, "os.irqWaitComplete"));
                if (cpu < 0 || cpu > 255 || line < 0 || line > 31) return -22n;
                return BigInt(irqWaitComplete(cpu, line).woken[0]?.taskId ?? 0);
              }
              case 26n: {
                exactArgs(2, "os.irqWaitTake");
                const cpu = numberFromRegister(arg(0, "os.irqWaitTake"));
                const line = numberFromRegister(arg(1, "os.irqWaitTake"));
                if (cpu < 0 || cpu > 255 || line < 0 || line > 31) return -22n;
                return BigInt(irqWaitTake(cpu, line)?.taskId ?? 0);
              }
              case 27n:
                exactArgs(4, "os.zapTrapLoad");
                return BigInt(await zapTrapLoad(
                  ordinal,
                  numberFromRegister(arg(0, "os.zapTrapLoad")),
                  numberFromRegister(arg(1, "os.zapTrapLoad")),
                  arg(2, "os.zapTrapLoad"),
                  numberFromRegister(arg(3, "os.zapTrapLoad")),
                ));
              case 28n:
                exactArgs(2, "os.zapTrapArm");
                return BigInt(await zapTrapArm(
                  ordinal,
                  numberFromRegister(arg(0, "os.zapTrapArm")),
                  numberFromRegister(arg(1, "os.zapTrapArm")),
                ));
              case 29n:
                exactArgs(1, "os.zapTrapDisarm");
                return BigInt(zapTrapDisarm(ordinal, numberFromRegister(arg(0, "os.zapTrapDisarm"))));
              case 30n:
                exactArgs(3, "os.ipiSend");
                return BigInt(await zapIpiSend(
                  ordinal,
                  numberFromRegister(arg(0, "os.ipiSend")),
                  numberFromRegister(arg(1, "os.ipiSend")),
                  arg(2, "os.ipiSend"),
                ));
              case 31n:
                exactArgs(0, "os.onlineMask");
                return BigInt(zapOnlineMask(ordinal));
              case 32n:
                exactArgs(1, "os.zapTrapStats");
                return zapTrapStats(ordinal, numberFromRegister(arg(0, "os.zapTrapStats")));
              case 33n:
                exactArgs(1, "os.dwell");
                await nativeDwell(ordinal, arg(0, "os.dwell"));
                return 0n;
              case 34n:
                exactArgs(3, "os.mmap");
                return await nativeMap(ordinal, arg(0, "os.mmap"), arg(1, "os.mmap"), arg(2, "os.mmap"));
              case 35n:
                exactArgs(2, "os.munmap");
                await nativeUnmap(ordinal, arg(0, "os.munmap"), arg(1, "os.munmap"));
                return 0n;
              case 36n:
                exactArgs(0, "os.core");
                return BigInt(ordinal);
              case 37n:
                exactArgs(3, "os.install");
                await nativeInstall(ordinal, arg(0, "os.install"), arg(1, "os.install"), arg(2, "os.install"));
                return 0n;
              case 38n:
                exactArgs(3, "os.admit");
                await nativeAdmit(ordinal, arg(0, "os.admit"), arg(1, "os.admit"), arg(2, "os.admit"));
                return 0n;
              case 39n:
                exactArgs(2, "os.hertz");
                nativeHertz(ordinal, arg(0, "os.hertz"), arg(1, "os.hertz"));
                return 0n;
              case 40n:
                exactArgs(2, "os.capture");
                await nativeCapture(ordinal, arg(0, "os.capture"), arg(1, "os.capture"));
                return 0n;
              case 41n:
                exactArgs(2, "os.restore");
                await nativeRestore(ordinal, arg(0, "os.restore"), arg(1, "os.restore"));
                return 0n;
              case 42n:
                exactArgs(3, "os.attach");
                return await nativeAttach(ordinal, arg(0, "os.attach"), arg(1, "os.attach"), arg(2, "os.attach"));
              case 43n: {
                if (guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic shared lock operation", address);
                exactArgs(1, "os.smpLoad");
                const index = smpLockIndex(arg(0, "os.smpLoad"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                return Atomics.load(smpLockView(), index);
              }
              case 44n: {
                if (guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic shared lock operation", address);
                exactArgs(2, "os.smpStore");
                const index = smpLockIndex(arg(0, "os.smpStore"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                Atomics.store(smpLockView(), index, BigInt.asIntN(64, arg(1, "os.smpStore")));
                return 0n;
              }
              case 45n: {
                if (guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic shared lock operation", address);
                exactArgs(3, "os.smpCas");
                const index = smpLockIndex(arg(0, "os.smpCas"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                const expected = BigInt.asIntN(64, arg(1, "os.smpCas"));
                const desired = BigInt.asIntN(64, arg(2, "os.smpCas"));
                const old = Atomics.compareExchange(smpLockView(), index, expected, desired);
                return old === expected ? 0n : 1n;
              }
              case 46n: {
                if (guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic shared lock operation", address);
                exactArgs(2, "os.smpFetchAdd");
                const index = smpLockIndex(arg(0, "os.smpFetchAdd"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                return Atomics.add(smpLockView(), index, BigInt.asIntN(64, arg(1, "os.smpFetchAdd")));
              }
              default:
                throw new Zcp3ExecError(
                  Zcp3Status.Unsupported,
                  `intrinsic OS operation ${operation.toString()} is not supported`,
                  address,
                );
            }
          }
          if (group === 2n) {
            if (operation !== 1n) {
              throw new Zcp3ExecError(
                Zcp3Status.Unsupported,
                `intrinsic Query operation ${operation.toString()} is not supported`,
                address,
              );
            }
            exactArgs(3, "query");
            const result = nativeQuery(ordinal, arg(0, "query"), arg(1, "query"), arg(2, "query"));
            return typeof result === "bigint" ? result : await result;
          }
          if (group === 3n) {
            if (operation === 1n) {
              exactArgs(5, "gpu.accel");
              const subOp = arg(0, "gpu.accel");
              const a = arg(1, "gpu.accel");
              const b = arg(2, "gpu.accel");
              const c = arg(3, "gpu.accel");
              const d = arg(4, "gpu.accel");
              const result = await accelHost(ordinal, subOp, a, b, c, d);
              if (subOp === 44n || subOp === 45n) {
                const dstBit = zcp3IntrinsicDecodeInt(a);
                const packed = zcp3IntrinsicDecodeInt(subOp === 44n ? d : c);
                if (dstBit !== null && dstBit >= 0 && dstBit % 8 === 0 && packed !== null && packed >= 4) {
                  const count = Math.floor(packed / 4);
                  const outputBytes = subOp === 44n ? count * 4 : 4;
                  if (Number.isSafeInteger(outputBytes) && outputBytes > 0) {
                    await zcp3IntrinsicWriteback(ordinal, core, installation, BigInt(dstBit), outputBytes);
                  }
                }
              }
              return result;
            }
            if (operation === 2n) {
              exactArgs(0, "gpu.present");
              await presentHost(ordinal);
              return 0n;
            }
            throw new Zcp3ExecError(
              Zcp3Status.Unsupported,
              `intrinsic GPU operation ${operation.toString()} is not supported`,
              address,
            );
          }
          if (group === 4n) {
            if (guest) {
              const keyboardRead = operation === 3n && args[0] === 0n && args[1] === 1n;
              if (!keyboardRead) {
                throw new Zcp3ExecError(Zcp3Status.Denied, "privileged intrinsic port operation", address);
              }
            }
            switch (operation) {
              case 1n:
                exactArgs(1, "port.state");
                return await portStateHost(ordinal, arg(0, "port.state"));
              case 2n:
                exactArgs(2, "port.char");
                return await portCharHost(ordinal, arg(0, "port.char"), arg(1, "port.char"));
              case 3n: {
                exactArgs(3, "port.xchg");
                const direction = arg(1, "port.xchg");
                const data = arg(2, "port.xchg");
                const result = await exchangeHost(ordinal, arg(0, "port.xchg"), direction, data);
                if (direction === 2n && data >= 0n && data % 8n === 0n) {
                  await zcp3IntrinsicWriteback(ordinal, core, installation, data, 40);
                }
                return result;
              }
              case 4n:
                exactArgs(3, "port.bulk");
                return await fillHost(ordinal, arg(0, "port.bulk"), arg(1, "port.bulk"), arg(2, "port.bulk"));
              case 5n: {
                exactArgs(5, "port.offer");
                const reply = arg(3, "port.offer");
                const limit = arg(4, "port.offer");
                const result = await offerHost(
                  ordinal,
                  arg(0, "port.offer"),
                  arg(1, "port.offer"),
                  arg(2, "port.offer"),
                  reply,
                  limit,
                );
                if (limit > 0n && limit <= 268435456n && reply >= 0n && reply % 8n === 0n) {
                  await zcp3IntrinsicWriteback(ordinal, core, installation, reply, Number(limit));
                }
                return result;
              }
              case 6n: {
                exactArgs(5, "port.carry");
                const target = arg(3, "port.carry");
                const count = arg(4, "port.carry");
                const result = await carryHost(
                  ordinal,
                  arg(0, "port.carry"),
                  arg(1, "port.carry"),
                  arg(2, "port.carry"),
                  target,
                  count,
                );
                if (count > 0n && count <= 268435456n && target >= 0n && target % 8n === 0n) {
                  await zcp3IntrinsicWriteback(ordinal, core, installation, target, Number(count));
                }
                return result;
              }
              default:
                throw new Zcp3ExecError(
                  Zcp3Status.Unsupported,
                  `intrinsic Port operation ${operation.toString()} is not supported`,
                  address,
                );
            }
          }
          if (group === 5n) {
            if (operation === 1n) {
              exactArgs(3, "font.face");
              return await accelHost(
                ordinal,
                40n,
                zcp3IntrinsicIntBits(arg(0, "font.face")),
                zcp3IntrinsicIntBits(arg(1, "font.face")),
                zcp3IntrinsicIntBits(arg(2, "font.face")),
                zcp3IntrinsicIntBits(0n),
              );
            }
            if (operation === 2n) {
              exactArgs(3, "font.select");
              await accelHost(
                ordinal,
                41n,
                zcp3IntrinsicIntBits(arg(0, "font.select")),
                zcp3IntrinsicIntBits(arg(1, "font.select")),
                zcp3IntrinsicIntBits(arg(2, "font.select")),
                zcp3IntrinsicIntBits(0n),
              );
              return 0n;
            }
            if (operation === 3n) {
              exactArgs(2, "font.draw");
              await accelHost(
                ordinal,
                42n,
                zcp3IntrinsicIntBits(arg(0, "font.draw")),
                zcp3IntrinsicIntBits(arg(1, "font.draw")),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
              );
              return 0n;
            }
            throw new Zcp3ExecError(
              Zcp3Status.Unsupported,
              `intrinsic Font operation ${operation.toString()} is not supported`,
              address,
            );
          }
          if (group === 6n) {
            if (operation === 1n) {
              exactArgs(2, "ui.clear");
              const color = BigInt.asUintN(64, arg(0, "ui.clear"));
              const alpha = BigInt.asUintN(64, arg(1, "ui.clear"));
              const red = Number(color / 65536n) / 255;
              const green = Number((color / 256n) % 256n) / 255;
              const blue = Number(color % 256n) / 255;
              const opacity = Number(alpha) / 255;
              await accelHost(
                ordinal,
                3n,
                zcp3IntrinsicDoubleBits(red),
                zcp3IntrinsicDoubleBits(green),
                zcp3IntrinsicDoubleBits(blue),
                zcp3IntrinsicDoubleBits(opacity),
              );
              await accelHost(
                ordinal,
                5n,
                zcp3IntrinsicDoubleBits(1),
                zcp3IntrinsicDoubleBits(0),
                zcp3IntrinsicDoubleBits(0),
                zcp3IntrinsicDoubleBits(0),
              );
              return 0n;
            }
            if (operation === 2n) {
              exactArgs(4, "ui.clip");
              await accelHost(
                ordinal,
                23n,
                zcp3IntrinsicIntBits(4n),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
              );
              await accelHost(
                ordinal,
                2n,
                zcp3IntrinsicIntBits(arg(0, "ui.clip")),
                zcp3IntrinsicIntBits(arg(1, "ui.clip")),
                zcp3IntrinsicIntBits(arg(2, "ui.clip")),
                zcp3IntrinsicIntBits(arg(3, "ui.clip")),
              );
              return 0n;
            }
            if (operation === 3n) {
              exactArgs(0, "ui.unclip");
              await accelHost(
                ordinal,
                24n,
                zcp3IntrinsicIntBits(4n),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
                zcp3IntrinsicIntBits(0n),
              );
              return 0n;
            }
            if (operation === 4n) {
              exactArgs(0, "ui.present");
              await presentHost(ordinal);
              return 0n;
            }
            throw new Zcp3ExecError(
              Zcp3Status.Unsupported,
              `intrinsic UI operation ${operation.toString()} is not supported`,
              address,
            );
          }
          throw new Zcp3ExecError(Zcp3Status.Unsupported, "intrinsic group is not supported", address);
        } catch (error: unknown) {
          if (error instanceof Zcp3ExecError) {
            throw error;
          }
          if (error instanceof Zcp3MemoryAccessErrorClass) {
            throw new Zcp3ExecError(error.status, error.detail, error.address);
          }
          const message = error instanceof Error ? error.message : "intrinsic service failed";
          const denied = message.includes("privileged") || message.includes("requires the supervisor");
          throw new Zcp3ExecError(denied ? Zcp3Status.Denied : Zcp3Status.Invalid, message, address);
        }
      }

      function handleZcp3SvcHook(
        ordinal: number,
        envelope: Uint8Array,
        address: bigint,
        core: Zcp3CoreRoot.Hardware.Cpu.Zcp3Core,
      ): number | bigint | null {
        const mounted = requireOrdinal(ordinal);
        const installation = mounted.zcp3;
        if (installation?.core !== core) {
          throw new Zcp3ExecError(Zcp3Status.Invalid, "svc has no installed ZCP3 image", address);
        }
        const existing = mounted.zcp3Svc;
        if (existing !== null) {
          if (existing.phase === "ready" && existing.envelopeAddress === address) {
            mounted.zcp3Svc = null;
            return existing.kind === "intrinsic" ? existing.readyValue : existing.readyStatus;
          }
          throw new Zcp3ExecError(Zcp3Status.Invalid, "svc already waits for a reply", address);
        }
        const words: bigint[] = [];
        for (let index = 0; index < 12; index += 1) {
          words.push(zcp3ReadU64(envelope, index * 8));
        }
        if (words[0] === zcp3IntrinsicMagic) {
          return zcp3IntrinsicEnvelope(ordinal, mounted, installation, address, words);
        }
        const opRaw = words[4] ?? 0n;
        const objectValue = words[5] ?? 0n;
        const replyAddress = words[11] ?? 0n;
        if (replyAddress !== 0n) {
          if ((replyAddress & 7n) !== 0n) {
            throw new Zcp3ExecError(Zcp3Status.Invalid, "svc reply CQ is not 8-byte aligned", replyAddress);
          }
          try {
            installation.memory.validateRange(replyAddress, 64n, { write: true, allowDevice: false });
          } catch (error: unknown) {
            if (error instanceof Zcp3MemoryAccessErrorClass) {
              throw new Zcp3ExecError(error.status, `svc reply CQ: ${error.detail}`, error.address);
            }
            throw error;
          }
        }
        const inPointer = words[6] ?? 0n;
        const inCount = words[7] ?? 0n;
        const outPointer = words[8] ?? 0n;
        const outCount = words[9] ?? 0n;
        const inputs = zcp3ParseVectors(installation.memory, inPointer, inCount, false, address);
        const outputs = zcp3ParseVectors(installation.memory, outPointer, outCount, true, address);
        zcp3CheckSvcOverlap(address, replyAddress, inPointer, inCount, outPointer, outCount, inputs, outputs);
        const outTotal = zcp3TotalVectorBytes(outputs);
        const inTotal = zcp3TotalVectorBytes(inputs);
        const deadline = words[10] ?? 0n;
        if (deadline !== 0n) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Unsupported);
        }
        if (opRaw < 1n || opRaw > 56n) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Unsupported);
        }
        const op = Number(opRaw);
        if (!zcp3OpSupported(op)) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Unsupported);
        }
        const acceptsInput = op === 2 || op === 5 || op === 8 || op === 9 || op === 10 || op === 18
          || op === 31 || op === 32 || op === 33;
        if (!acceptsInput && inTotal !== 0n) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
        }
        if (op === 10) {
          if (inTotal !== 16n) {
            return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
          }
          const lseekInput = zcp3ReadInputBytes(installation, inputs);
          if (zcp3ReadU64(lseekInput, 8) > 2n) {
            return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
          }
        }
        if (op === 18 && (inTotal < 8n || inTotal > 16n)) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
        }
        const needed = zcp3MinOutputBytes(op);
        if (outTotal < needed) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Small, 0n, needed);
        }
        if (op === 4 && objectValue > 255n) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
        }
        if (op === 5 && objectValue > 3n) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
        }
        if (op === 18) {
          const bytes = zcp3ReadInputBytes(installation, inputs);
          const length = zcp3ReadU64(bytes, 0);
          const rights = bytes.length >= 16 ? zcp3ReadU64(bytes, 8) : 3n;
          if (objectValue !== 0n) {
            return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
          }
          if (length === 0n) {
            return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
          }
          if (length > GuestZbinArenaBytes) {
            return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Resource);
          }
          if (rights !== 3n) {
            return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Denied, 0n, rights);
          }
        }
        if (op === 2 || op === 5 || op === 9 || op === 31 || op === 32 || op === 33) {
          if (zcp3PathBytes(installation, inputs) === null) {
            return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
          }
        }
        if (gateOrdinal === null || gateOrdinal === ordinal) {
          throw new Zcp3ExecError(Zcp3Status.Unsupported, "svc has no supervisor", address);
        }
        if (mounted.boundOrigin <= 0n || mounted.boundLength <= 0n) {
          throw new Zcp3ExecError(Zcp3Status.Denied, "svc requires a bound guest window", address);
        }
        const pending: Zcp3SvcPending = {
          envelopeAddress: address,
          header: words,
          op,
          objectValue,
          inputs,
          outputs,
          replyAddress,
          kind: "legacy",
          intrinsic: null,
          phase: "new",
          subStep: 0,
          partial: [],
          legacyService: 0,
          readyStatus: 0,
          readyValue: 0n,
        };
        mounted.zcp3Svc = pending;
        return null;
      }

      function makeZcp3Platform(ordinal: number): Zcp3Platform {
        return {
          fence: (): void => undefined,
          svc: (envelope: Uint8Array, address: bigint, core: Zcp3CoreRoot.Hardware.Cpu.Zcp3Core): number | bigint | null => (
            handleZcp3SvcHook(ordinal, envelope, address, core)
          ),
        };
      }

      function clearZcp3Hold(core: MountedCore): void {
        core.zcp3 = null;
        core.zcp3System = false;
        core.zcp3IrqEntry = null;
        core.zcp3TrapStackTop = 0n;
        core.zcp3Runtime = null;
        core.zcp3Armed = false;
        core.zcp3Fault = null;
        core.zcp3Svc = null;
        core.zcp3StagedLibraries = [];
      }

      async function syncZcp3Dirty(
        ordinal: number,
        core: MountedCore,
        installation: ZbinRuntimeInstallation,
      ): Promise<void> {
        if (core.boundLength <= 0n) {
          return;
        }
        const boundStartBytes = core.boundOrigin / 8n;
        const boundEndBytes = boundStartBytes + core.boundLength / 8n;
        const ranges = installation.memory.dirtyRanges();
        const chunk = 1048576n;
        for (const range of ranges) {
          if (range.start < boundStartBytes || range.end > boundEndBytes) {
            continue;
          }
          let at = range.start;
          while (at < range.end) {
            const remaining = range.end - at;
            const take = remaining > chunk ? chunk : remaining;
            const bytes = installation.readMemory(at, Number(take));
            await writeSpan(ordinal, at * 8n, bytes);
            at += take;
          }
        }
        installation.memory.clearDirtyRanges();
      }

      async function zcp3WriteHomeWord(
        ordinal: number,
        homeBits: bigint,
        offsetBits: bigint,
        value: bigint,
      ): Promise<void> {
        await writeSpan(ordinal, homeBits + offsetBits, zcp3U64Bytes(value));
      }

      async function zcp3ReadHomeWord(ordinal: number, homeBits: bigint, offsetBits: bigint): Promise<bigint> {
        const bytes = await readSpan(ordinal, homeBits + offsetBits, 8);
        return zcp3ReadU64(bytes, 0);
      }

      async function zcp3WriteHomePath(ordinal: number, homeBits: bigint, bytes: Uint8Array): Promise<void> {
        const block = new Uint8Array(8 + bytes.length);
        block.set(zcp3U64Bytes(BigInt(bytes.length)), 0);
        block.set(bytes, 8);
        await writeSpan(ordinal, homeBits + 16384n, block);
      }

      async function prepareZcp3LegacyCall(
        ordinal: number,
        core: MountedCore,
        pending: Zcp3SvcPending,
      ): Promise<void> {
        const installation = core.zcp3;
        if (installation === null) {
          throw new Zcp3ExecError(Zcp3Status.Invalid, "svc has no installed ZCP3 image", pending.envelopeAddress);
        }
        const homeBits = core.boundOrigin;
        const homeBytes = homeBits / 8n;
        const stageBytes = homeBytes + GuestZbinStageOffsetBytes;
        const stageBits = stageBytes * 8n;
        await writeSpan(ordinal, homeBits, new Uint8Array(512));
        switch (pending.op) {
          case 1: {
            if (pending.subStep === 0) {
              await zcp3WriteHomeWord(ordinal, homeBits, 0n, 3n);
              pending.legacyService = 16;
            } else if (pending.subStep === 1) {
              await zcp3WriteHomeWord(ordinal, homeBits, 0n, 4n);
              pending.legacyService = 16;
            } else {
              pending.legacyService = 32;
            }
            return;
          }
          case 2: {
            const path = zcp3PathBytes(installation, pending.inputs);
            if (path === null) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "spawn path is invalid", pending.envelopeAddress);
            }
            await zcp3WriteHomePath(ordinal, homeBits, path);
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, pending.objectValue);
            pending.legacyService = 17;
            return;
          }
          case 3:
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, pending.objectValue);
            pending.legacyService = 21;
            return;
          case 4:
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, pending.objectValue);
            pending.legacyService = 28;
            return;
          case 5: {
            const path = zcp3PathBytes(installation, pending.inputs);
            if (path === null) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "open path is invalid", pending.envelopeAddress);
            }
            await zcp3WriteHomePath(ordinal, homeBits, path);
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, pending.objectValue);
            pending.legacyService = 5;
            return;
          }
          case 6:
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, pending.objectValue);
            pending.legacyService = 6;
            return;
          case 7: {
            const capacity = Number(zcp3TotalVectorBytes(pending.outputs));
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, pending.objectValue);
            await zcp3WriteHomeWord(ordinal, homeBits, 192n, 0n);
            await zcp3WriteHomeWord(ordinal, homeBits, 256n, BigInt(capacity));
            await zcp3WriteHomeWord(ordinal, homeBits, 384n, capacity > 0 ? stageBits : 0n);
            pending.legacyService = 78;
            return;
          }
          case 8: {
            const bytes = zcp3ReadInputBytes(installation, pending.inputs);
            if (bytes.length > 0) {
              await writeSpan(ordinal, stageBits, bytes);
            }
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, pending.objectValue);
            await zcp3WriteHomeWord(ordinal, homeBits, 192n, 0n);
            await zcp3WriteHomeWord(ordinal, homeBits, 256n, BigInt(bytes.length));
            await zcp3WriteHomeWord(ordinal, homeBits, 384n, bytes.length > 0 ? stageBits : 0n);
            pending.legacyService = 79;
            return;
          }
          case 9: {
            const path = zcp3PathBytes(installation, pending.inputs);
            if (path === null) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "stat path is invalid", pending.envelopeAddress);
            }
            await zcp3WriteHomePath(ordinal, homeBits, path);
            pending.legacyService = 4;
            return;
          }
          case 10: {
            const input = zcp3ReadInputBytes(installation, pending.inputs);
            const offset = zcp3ReadU64(input, 0);
            const whence = zcp3ReadU64(input, 8);
            if (whence > 2n) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "lseek whence is invalid", pending.envelopeAddress);
            }
            await writeSpan(ordinal, stageBits, zcp3U64Bytes(offset));
            await zcp3WriteHomeWord(ordinal, homeBits, 0n, 13n);
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, whence);
            await zcp3WriteHomeWord(ordinal, homeBits, 384n, stageBytes);
            await zcp3WriteHomeWord(ordinal, homeBits, 448n, pending.objectValue);
            await zcp3WriteHomeWord(ordinal, homeBits, 1024n, 13n);
            await zcp3WriteHomeWord(ordinal, homeBits, 1088n, 13n);
            pending.legacyService = 16;
            return;
          }
          case 13:
            pending.legacyService = 20;
            return;
          case 14:
            await zcp3WriteHomeWord(ordinal, homeBits, 128n, pending.objectValue);
            pending.legacyService = 24;
            return;
          case 18: {
            const bytes = zcp3ReadInputBytes(installation, pending.inputs);
            const length = zcp3ReadU64(bytes, 0);
            await zcp3WriteHomeWord(ordinal, homeBits, 0n, length * 8n);
            pending.legacyService = 2;
            return;
          }
          case 30:
            pending.legacyService = 29;
            return;
          case 31: {
            const path = zcp3PathBytes(installation, pending.inputs);
            if (path === null) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "chdir path is invalid", pending.envelopeAddress);
            }
            /* Legacy syscall path format: u64 byte length immediately before
               the NUL-terminated path bytes; the NAS fallback in Chdir reads
               the length word at a0-8 and the bytes at a0. */
            const staged = new Uint8Array(8 + path.length + 1);
            staged.set(zcp3U64Bytes(BigInt(path.length)), 0);
            staged.set(path, 8);
            await writeSpan(ordinal, stageBits, staged);
            await zcp3WriteHomeWord(ordinal, homeBits, 0n, 83n);
            await zcp3WriteHomeWord(ordinal, homeBits, 448n, stageBytes + 8n);
            await zcp3WriteHomeWord(ordinal, homeBits, 1024n, 83n);
            await zcp3WriteHomeWord(ordinal, homeBits, 1088n, 83n);
            pending.legacyService = 16;
            return;
          }
          case 32: {
            const path = zcp3PathBytes(installation, pending.inputs);
            if (path === null) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "mkdir path is invalid", pending.envelopeAddress);
            }
            await zcp3WriteHomePath(ordinal, homeBits, path);
            pending.legacyService = 10;
            return;
          }
          case 33: {
            const path = zcp3PathBytes(installation, pending.inputs);
            if (path === null) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "remove path is invalid", pending.envelopeAddress);
            }
            await zcp3WriteHomePath(ordinal, homeBits, path);
            pending.legacyService = 11;
            return;
          }
          default:
            throw new Zcp3ExecError(Zcp3Status.Unsupported, "svc operation is not supported", pending.envelopeAddress);
        }
      }

      async function submitZcp3LegacyCall(ordinal: number, core: MountedCore, pending: Zcp3SvcPending): Promise<void> {
        const gate = gateOrdinal;
        if (gate === null || gate === ordinal) {
          throw new Zcp3ExecError(Zcp3Status.Unsupported, "svc has no supervisor", pending.envelopeAddress);
        }
        const gateCore = requireOrdinal(gate);
        while (gateCore.latch !== null) {
          releaseGateWait();
          await yieldHostTurn();
        }
        pass(ordinal, gate, (BigInt(ordinal) << 32n) | BigInt(pending.legacyService));
        pending.phase = "waiting";
        core.zcp3Armed = true;
        core.svcDest = 0;
        park(ordinal, 0, 2);
      }

      async function processZcp3LegacyReply(
        ordinal: number,
        core: MountedCore,
        pending: Zcp3SvcPending,
        rawReplyValue: bigint,
      ): Promise<boolean> {
        /* Legacy guest services return signed errno values; ZAP register
           latches may carry them as either signed or two's-complement u64. */
        const replyValue = BigInt.asIntN(64, rawReplyValue);
        const installation = core.zcp3;
        if (installation === null) {
          return false;
        }
        const homeBits = core.boundOrigin;
        const homeBytes = homeBits / 8n;
        const stageBits = (homeBytes + GuestZbinStageOffsetBytes) * 8n;
        const finish = (status: number, used = 0n, detail = 0n): Promise<boolean> => {
          zcp3WriteCq(installation, pending.header, pending.replyAddress, status, used, detail);
          pending.readyStatus = status;
          pending.phase = "ready";
          return Promise.resolve(false);
        };
        const finishErrno = async (errno: bigint): Promise<boolean> => {
          const mapped = zcp3WireStatusFromErrno(errno);
          return await finish(mapped.status, 0n, mapped.detail);
        };
        switch (pending.op) {
          case 1: {
            if (pending.subStep === 0) {
              if (replyValue < 0n) return await finishErrno(replyValue);
              if (replyValue === 0n) return await finish(Zcp3Status.Fault);
              pending.partial[0] = replyValue;
              pending.subStep = 1;
              return true;
            }
            if (pending.subStep === 1) {
              if (replyValue < 0n) return await finishErrno(replyValue);
              pending.partial[1] = replyValue;
              pending.subStep = 2;
              return true;
            }
            if (replyValue < 0n) return await finishErrno(replyValue);
            const uid = await zcp3ReadHomeWord(ordinal, homeBits, 256n);
            const gid = await zcp3ReadHomeWord(ordinal, homeBits, 320n);
            const pid = pending.partial[0] ?? 0n;
            const ppid = pending.partial[1] ?? 0n;
            zcp3WriteOutputWords(installation, pending.outputs, [pid, ppid, pid, uid, gid]);
            return await finish(Zcp3Status.Ok, 40n);
          }
          case 2: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const pid = await zcp3ReadHomeWord(ordinal, homeBits, 192n);
            zcp3WriteOutputWords(installation, pending.outputs, [pid]);
            return await finish(Zcp3Status.Ok, 8n);
          }
          case 3: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const code = await zcp3ReadHomeWord(ordinal, homeBits, 192n);
            zcp3WriteOutputWords(installation, pending.outputs, [code]);
            return await finish(Zcp3Status.Ok, 8n);
          }
          case 4: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            return await finish(Zcp3Status.Ok);
          }
          case 5: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const fd = await zcp3ReadHomeWord(ordinal, homeBits, 192n);
            zcp3WriteOutputWords(installation, pending.outputs, [fd]);
            return await finish(Zcp3Status.Ok, 8n);
          }
          case 6: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            return await finish(Zcp3Status.Ok);
          }
          case 7: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const gotRaw = await zcp3ReadHomeWord(ordinal, homeBits, 320n);
            const capacity = Number(zcp3TotalVectorBytes(pending.outputs));
            if (gotRaw < 0n || gotRaw > BigInt(capacity)) {
              return await finish(Zcp3Status.Fault, 0n, gotRaw);
            }
            const got = Number(gotRaw);
            if (got > 0) {
              const bytes = await readSpan(ordinal, stageBits, got);
              zcp3WriteOutputBytes(installation, pending.outputs, bytes);
            }
            return await finish(Zcp3Status.Ok, gotRaw);
          }
          case 8: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const wrote = await zcp3ReadHomeWord(ordinal, homeBits, 320n);
            zcp3WriteOutputWords(installation, pending.outputs, [wrote]);
            return await finish(Zcp3Status.Ok, 8n);
          }
          case 9: {
            if (replyValue !== 0n) {
              if (replyValue < 0n) return await finishErrno(replyValue);
              const mapped = zcp3WireStatusFromLegacyPositive(replyValue);
              return await finish(mapped.status, 0n, mapped.detail);
            }
            const statWords: bigint[] = [];
            for (let index = 0; index < 9; index += 1) {
              statWords.push(await zcp3ReadHomeWord(ordinal, homeBits, 128n + BigInt(index) * 64n));
            }
            zcp3WriteOutputWords(installation, pending.outputs, statWords);
            return await finish(Zcp3Status.Ok, 72n);
          }
          case 10: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            zcp3WriteOutputWords(installation, pending.outputs, [BigInt.asUintN(64, replyValue)]);
            return await finish(Zcp3Status.Ok, 8n);
          }
          case 13: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const reading = await zcp3ReadHomeWord(ordinal, homeBits, 128n);
            const writing = await zcp3ReadHomeWord(ordinal, homeBits, 192n);
            zcp3WriteOutputWords(installation, pending.outputs, [reading, writing]);
            return await finish(Zcp3Status.Ok, 16n);
          }
          case 14: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const fd = await zcp3ReadHomeWord(ordinal, homeBits, 192n);
            zcp3WriteOutputWords(installation, pending.outputs, [fd]);
            return await finish(Zcp3Status.Ok, 8n);
          }
          case 18: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            if (replyValue === 0n) return await finish(Zcp3Status.Resource);
            const input = zcp3ReadInputBytes(installation, pending.inputs);
            const length = zcp3ReadU64(input, 0);
            const address = replyValue / 8n;
            const arenaStart = homeBytes + GuestZbinArenaOffsetBytes;
            const arenaEnd = arenaStart + GuestZbinArenaBytes;
            if (replyValue % 8n !== 0n || address < arenaStart || address + length > arenaEnd) {
              return await finish(Zcp3Status.Resource);
            }
            zcp3WriteOutputWords(installation, pending.outputs, [address]);
            return await finish(Zcp3Status.Ok, 8n);
          }
          case 30: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const lengthRaw = await zcp3ReadHomeWord(ordinal, homeBits, 256n);
            if (lengthRaw <= 0n || lengthRaw > Zcp3BridgeMaxTransferBytes) {
              return await finish(Zcp3Status.Fault, 0n, lengthRaw);
            }
            if (lengthRaw > zcp3TotalVectorBytes(pending.outputs)) {
              return await finish(Zcp3Status.Small, 0n, lengthRaw);
            }
            const bytes = await readSpan(ordinal, homeBits + 131072n, Number(lengthRaw));
            zcp3WriteOutputBytes(installation, pending.outputs, bytes);
            return await finish(Zcp3Status.Ok, lengthRaw);
          }
          case 31: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            return await finish(replyValue === 0n ? Zcp3Status.Ok : Zcp3Status.Fault, 0n, replyValue);
          }
          case 32:
          case 33: {
            if (replyValue < 0n) return await finishErrno(replyValue);
            const mapped = zcp3WireStatusFromLegacyPositive(replyValue);
            return await finish(mapped.status, 0n, mapped.detail);
          }
          default:
            return await finish(Zcp3Status.Unsupported);
        }
      }

      interface ZbinInstallationCandidate {
        readonly runtime: ZbinRuntime;
        readonly installation: ZbinRuntimeInstallation;
        readonly systemImage: boolean;
        readonly irqEntry: bigint | null;
        readonly trapStackTop: bigint;
      }

      function inferStagedZbinLibraries(
        mainInspection: ReturnType<typeof inspectImage>,
        staged: readonly Uint8Array[],
      ): ZbinRuntimeLibraryInput[] {
        if (staged.length === 0) {
          return [];
        }
        const mainImage = mainInspection.zbin;
        if (mainImage === null) {
          installFail("program image");
        }
        const requirements = new Map<string, Set<string>>();
        const addRequirements = (imports: readonly { readonly moduleName: string | null; readonly name: string }[]): void => {
          for (const symbol of imports) {
            if (symbol.moduleName === null) {
              continue;
            }
            let names = requirements.get(symbol.moduleName);
            if (names === undefined) {
              names = new Set<string>();
              requirements.set(symbol.moduleName, names);
            }
            names.add(symbol.name);
          }
        };
        addRequirements(mainImage.imports);
        if (requirements.size === 0) {
          installFail("no matching module");
        }
        const parsed = staged.map((bytes: Uint8Array): {
          readonly bytes: Uint8Array;
          readonly image: NonNullable<ReturnType<typeof inspectImage>["zbin"]>;
          used: boolean;
        } => {
          let inspection: ReturnType<typeof inspectImage>;
          try {
            inspection = inspectImage(bytes, {
              role: "any",
              cache: imageParseCache,
              maxEffectiveImageBytes: BigInt(InstallOctetLimit),
            });
          } catch {
            installFail("is not a dynamic library");
          }
          if (inspection.format !== "ZBIN" || inspection.zbin === null || inspection.kind !== 2) {
            installFail("is not a dynamic library");
          }
          return { bytes, image: inspection.zbin, used: false };
        });
        const assigned = new Map<string, ZbinRuntimeLibraryInput>();
        let progress = true;
        while (progress) {
          progress = false;
          for (const library of parsed) {
            if (library.used) {
              continue;
            }
            const exported = new Set<string>();
            for (const symbol of library.image.exports) {
              exported.add(symbol.name);
            }
            const matching: string[] = [];
            for (const [moduleName, names] of requirements) {
              if (assigned.has(moduleName)) {
                continue;
              }
              let all = true;
              for (const name of names) {
                if (!exported.has(name)) {
                  all = false;
                  break;
                }
              }
              if (all) {
                matching.push(moduleName);
              }
            }
            if (matching.length === 1) {
              const moduleName = matching[0];
              if (moduleName === undefined) {
                continue;
              }
              assigned.set(moduleName, { name: moduleName, bytes: Uint8Array.from(library.bytes) });
              library.used = true;
              addRequirements(library.image.imports);
              progress = true;
              break;
            }
          }
        }
        for (const library of parsed) {
          if (library.used) {
            continue;
          }
          const exported = new Set<string>();
          for (const symbol of library.image.exports) {
            exported.add(symbol.name);
          }
          const matching: string[] = [];
          for (const [moduleName, names] of requirements) {
            if (assigned.has(moduleName)) {
              continue;
            }
            let all = true;
            for (const name of names) {
              if (!exported.has(name)) {
                all = false;
                break;
              }
            }
            if (all) {
              matching.push(moduleName);
            }
          }
          installFail(matching.length > 1 ? "ambiguous module" : "no matching module");
        }
        return [...assigned.values()];
      }

      /**
       * 先构建候选 ZBIN 运行时与安装，不改目标核心；任何解析、规划、依赖、
       * 重定位或分配失败都保持旧安装和旧库不变。
       */
      function buildZbinInstallation(
        targetCore: MountedCore,
        targetOrdinal: number,
        octets: Uint8Array,
        libraries?: readonly ZbinRuntimeLibraryInput[],
        stagedLibraries?: readonly Uint8Array[],
        boundOrigin: bigint = targetCore.boundOrigin,
        boundLength: bigint = targetCore.boundLength,
        systemImage = false,
      ): ZbinInstallationCandidate {
        if (!(octets instanceof Uint8Array)) {
          installFail("program image");
        }
        if (octets.length < 64 || octets.length > InstallOctetLimit) {
          installFail("program image");
        }
        let inspection: ReturnType<typeof inspectImage>;
        try {
          inspection = inspectImage(octets, {
            role: "any",
            cache: imageParseCache,
            maxEffectiveImageBytes: BigInt(InstallOctetLimit),
          });
        } catch {
          installFail("program image");
        }
        if (inspection.format !== "ZBIN" || inspection.zbin === null || !inspection.loadable) {
          installFail("program image");
        }
        if (inspection.kind !== 1 && inspection.kind !== 3) {
          installFail("program image");
        }
        let effectiveLibraries = libraries;
        if ((effectiveLibraries === undefined || effectiveLibraries.length === 0)
          && stagedLibraries !== undefined && stagedLibraries.length > 0) {
          effectiveLibraries = inferStagedZbinLibraries(inspection, stagedLibraries);
        }
        const system = systemImage && boundLength <= 0n;
        let addressSpace: { start: bigint; end: bigint } | undefined;
        let memoryLimitBytes: bigint | undefined;
        let extraMappings: Zcp3MemoryMapping[] | undefined;
        if (boundLength > 0n) {
          if (boundOrigin < 0n || boundOrigin % 8n !== 0n) {
            installFail("bound is not byte aligned");
          }
          const startBytes = boundOrigin / 8n;
          const spanBytes = boundLength / 8n;
          if (spanBytes <= GuestZbinBaseOffsetBytes) {
            installFail("bound is too small for a ZBIN guest");
          }
          addressSpace = {
            start: startBytes + GuestZbinBaseOffsetBytes,
            end: startBytes + spanBytes,
          };
          memoryLimitBytes = spanBytes - GuestZbinBaseOffsetBytes;
          const arena = new Uint8Array(Number(GuestZbinArenaBytes));
          extraMappings = [{
            kind: "ram",
            start: startBytes + GuestZbinArenaOffsetBytes,
            memory: arena,
            readable: true,
            writable: true,
            executable: false,
            label: "guest:arena",
          }];
        } else if (system) {
          /* Bare-metal ZBIN system images run byte-addressed at a high base
             above the machine bit line so low numeric values stay physical
             bit addresses handled by the synchronous machine bridge. */
          addressSpace = {
            start: KernelZbinAddressBase,
            end: KernelZbinAddressLimit,
          };
          extraMappings = [
            makeMachinePhysicalBridgeMapping(),
            {
              kind: "ram",
              start: KernelZbinTrapStackBase,
              memory: new Uint8Array(KernelZbinTrapStackBytes),
              readable: true,
              writable: true,
              executable: false,
              label: "system:trap-stack",
            },
          ];
        }
        const role: "exec" | "driver" = inspection.kind === 3 ? "driver" : "exec";
        let runtime: ZbinRuntime;
        let installation: ZbinRuntimeInstallation;
        try {
          runtime = new ZbinRuntimeClass({
            parseCache: imageParseCache,
            maxEffectiveImageBytes: BigInt(InstallOctetLimit),
            platform: makeZcp3Platform(targetOrdinal),
            ...(addressSpace === undefined ? {} : { addressSpace }),
            ...(memoryLimitBytes === undefined ? {} : { memoryLimitBytes }),
            ...(extraMappings === undefined ? {} : { extraMappings }),
          });
          const loadOptions: {
            role: "exec" | "driver";
            supervisor?: boolean;
            libraries?: readonly ZbinRuntimeLibraryInput[];
          } = { role };
          if (system) {
            loadOptions.supervisor = true;
          }
          if (effectiveLibraries !== undefined && effectiveLibraries.length > 0) {
            loadOptions.libraries = effectiveLibraries;
          }
          installation = runtime.loadExecutable(octets, loadOptions);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : "program image";
          installFail(message);
        }
        let irqEntry: bigint | null = null;
        let trapStackTop = 0n;
        if (system) {
          installation.memory.setDirtyTracking(false);
          trapStackTop = KernelZbinTrapStackTop;
          installation.core.armInterruptTrapStack(trapStackTop);
          irqEntry = installation.exportAddress(null, "zirqTrapEntry");
        }
        return { runtime, installation, systemImage: system, irqEntry, trapStackTop };
      }

      /**
       * 宿主/客机 install 共用入口：先验证/构建候选，再抢占并原子换上新安装；
       * 失败时旧程序、旧库与旧地址空间保持不变。目标核心保持停止，由 schedule 启动。
       */
      async function installZbinImage(
        caller: number,
        target: number,
        targetCore: MountedCore,
        octets: Uint8Array,
      ): Promise<void> {
        const staged = targetCore.zcp3StagedLibraries;
        targetCore.zcp3StagedLibraries = [];
        const candidate = buildZbinInstallation(
          targetCore,
          target,
          octets,
          undefined,
          staged,
          targetCore.boundOrigin,
          targetCore.boundLength,
          true,
        );
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, caller, 2010, target);
        await preempt(target, 6);
        if (targetCore.state !== CoreStateHalted || sequenceBusy.has(target)) {
          installFail("target core is not halted");
        }
        await resetForInstall(target);
        targetCore.installed = null;
        clearZapRange(target);
        clearNativeHold(targetCore);
        targetCore.exports = [];
        targetCore.imports = [];
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        targetCore.zcp3 = candidate.installation;
        targetCore.zcp3System = candidate.systemImage;
        targetCore.zcp3IrqEntry = candidate.irqEntry;
        targetCore.zcp3TrapStackTop = candidate.trapStackTop;
        targetCore.zcp3Runtime = candidate.runtime;
        targetCore.zcp3Armed = true;
        targetCore.zcp3Fault = null;
        targetCore.zcp3Svc = null;
        markGuest(target);
        inheritCommand(caller, target);
      }

      /** 宿主直接装入 ZBIN 到已停止核心（CpuDispatch seat/run 与测试桥共用）。 */
      export function seatZbinImage(
        ordinal: number,
        octets: Uint8Array,
        libraries?: readonly ZbinRuntimeLibraryInput[],
      ): void {
        const targetCore = requireOrdinal(ordinal);
        if (targetCore.state !== CoreStateHalted || sequenceBusy.has(ordinal)) {
          fail("target core is not halted");
        }
        const candidate = buildZbinInstallation(targetCore, ordinal, octets, libraries);
        targetCore.installed = null;
        clearZapRange(ordinal);
        clearNativeHold(targetCore);
        targetCore.zcp3 = candidate.installation;
        targetCore.zcp3System = candidate.systemImage;
        targetCore.zcp3IrqEntry = candidate.irqEntry;
        targetCore.zcp3TrapStackTop = candidate.trapStackTop;
        targetCore.zcp3Runtime = candidate.runtime;
        targetCore.zcp3Armed = true;
        targetCore.zcp3Fault = null;
        targetCore.zcp3StagedLibraries = [];
        targetCore.zcp3Svc = null;
        targetCore.exports = [];
        targetCore.imports = [];
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        targetCore.guest = false;
        targetCore.latch = null;
      }

      async function syncZcp3Memory(
        ordinal: number,
        core: MountedCore,
        installation: ZbinRuntimeInstallation,
      ): Promise<void> {
        try {
          await syncZcp3Dirty(ordinal, core, installation);
        } catch {
          /* 旧核已卸载或内存端口瞬时忙时不把停机变成新的故障。 */
        }
      }

      async function runZcp3Image(ordinal: number): Promise<void> {
        const core = requireOrdinal(ordinal);
        const installation = core.zcp3;
        if (installation === null) {
          throw new Error("zcp3 image cannot start");
        }
        if (sequenceBusy.has(ordinal)) {
          fail("this core is already running another program");
        }
        sequenceBusy.add(ordinal);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 2018, 102);
        try {
          const pendingResume = core.zcp3Svc;
          if (pendingResume !== null && pendingResume.phase === "waiting") {
            if (core.latch === null) {
              core.zcp3Armed = true;
              core.svcDest = 0;
              park(ordinal, 0, 2);
              return;
            }
            const reply = take(ordinal);
            core.svcDest = null;
            core.stopKind = 0;
            core.zcp3Armed = false;
            const another = await processZcp3LegacyReply(ordinal, core, pendingResume, reply);
            if (another) {
              await prepareZcp3LegacyCall(ordinal, core, pendingResume);
              await submitZcp3LegacyCall(ordinal, core, pendingResume);
              return;
            }
          }
          let result: Zcp3RunResult | null = null;
          let lastIntrinsicYieldAt = performance.now();
          let activeExternalIrq: { readonly line: number; readonly vector: number; readonly trigger: string } | null = null;
          const settleExternalIrqReturn = (): void => {
            if (activeExternalIrq === null) {
              return;
            }
            if (installation.core.state().trapDepth !== 0) {
              return;
            }
            completeCpuIrq(ordinal, activeExternalIrq.line);
            activeExternalIrq = null;
          };
          for (;;) {
            settleExternalIrqReturn();
            if (activeExternalIrq === null
              && core.zcp3Svc === null
              && core.zcp3System
              && core.zcp3IrqEntry !== null
              && installation.core.state().trapDepth === 0) {
              const pending = peekCpuIrq(ordinal);
              if (pending !== null && pending.vector >= 0x20 && pending.vector <= 0x3f) {
                const delivery = pickCpuIrq(ordinal);
                if (delivery !== null) {
                  let entered = false;
                  try {
                    entered = installation.core.enterExternalTrap(
                      core.zcp3IrqEntry,
                      BigInt(lineMeta(delivery.line)),
                    );
                  } catch {
                    entered = false;
                  }
                  if (entered) {
                    activeExternalIrq = delivery;
                  } else {
                    completeCpuIrq(ordinal, delivery.line);
                  }
                }
              }
            }

            if (core.installCut) {
              core.preemptRequested = false;
              return;
            }
            if (core.preemptRequested) {
              core.preemptRequested = false;
              noteFetchPreempt(ordinal);
              core.stopKind = StopReasonYielded;
              core.zcp3Armed = true;
              noteStop(ordinal, StopReasonYielded, 0, "zcp3", "");
              halt(ordinal);
              return;
            }
            const sliceAt = performance.now();
            try {
              result = installation.runSlice(BurstCap, {
                preemptStride: 64,
                shouldPreempt: (): boolean => (
                  core.preemptRequested
                  || core.installCut
                  || performance.now() - sliceAt >= 1
                ),
              });
            } catch (error: unknown) {
              if (error instanceof Zcp3ServiceWait) {
                const pending = core.zcp3Svc;
                if (pending?.phase !== "new") {
                  throw error;
                }
                await syncZcp3Dirty(ordinal, core, installation);
                if (pending.kind === "intrinsic") {
                  let value: bigint;
                  try {
                    value = await executeZcp3Intrinsic(ordinal, core, installation, pending);
                  } catch (intrinsicError: unknown) {
                    core.zcp3Svc = null;
                    throw intrinsicError;
                  }
                  pending.readyValue = BigInt.asUintN(64, value);
                  pending.phase = "ready";
                  const consumed = installation.runSlice(1, { shouldPreempt: (): boolean => false });
                  core.Executed += consumed.steps;
                  if (consumed.kind === "halt" || consumed.kind === "yield" || consumed.kind === "fault") {
                    result = consumed;
                    break;
                  }
                  if (performance.now() - lastIntrinsicYieldAt >= HostTickMs) {
                    lastIntrinsicYieldAt = performance.now();
                    await yieldHostTurn();
                  }
                  continue;
                }
                await prepareZcp3LegacyCall(ordinal, core, pending);
                await submitZcp3LegacyCall(ordinal, core, pending);
                return;
              }
              throw error;
            }
            if (result.kind === "service-wait") {
              const pending = core.zcp3Svc;
              if (pending?.phase !== "new") {
                core.zcp3Svc = null;
                throw new Error("ZCP3 service wait has no pending request");
              }
              await syncZcp3Dirty(ordinal, core, installation);
              if (pending.kind === "intrinsic") {
                let value: bigint;
                try {
                  value = await executeZcp3Intrinsic(ordinal, core, installation, pending);
                } catch (intrinsicError: unknown) {
                  core.zcp3Svc = null;
                  throw intrinsicError;
                }
                pending.readyValue = BigInt.asUintN(64, value);
                pending.phase = "ready";
                const consumed = installation.runSlice(1, { shouldPreempt: (): boolean => false });
                core.Executed += consumed.steps;
                if (consumed.kind === "halt" || consumed.kind === "yield" || consumed.kind === "fault") {
                  result = consumed;
                  break;
                }
                if (performance.now() - lastIntrinsicYieldAt >= HostTickMs) {
                  lastIntrinsicYieldAt = performance.now();
                  await yieldHostTurn();
                }
                continue;
              }
              await prepareZcp3LegacyCall(ordinal, core, pending);
              await submitZcp3LegacyCall(ordinal, core, pending);
              return;
            }
            core.Executed += result.steps;
            if (result.kind === "limit" || result.kind === "preempted") {
              await yieldHostTurn();
              continue;
            }
            break;
          }
          const outcome: Zcp3RunResult = result;
          if (outcome.kind === "halt") {
            core.stopKind = 0;
            core.resumeCursor = null;
            core.svcDest = null;
            core.zcp3Armed = false;
            core.zcp3Fault = null;
            core.zcp3Svc = null;
            noteStop(ordinal, StopReasonHalted, 0, "zcp3", "");
            await syncZcp3Memory(ordinal, core, installation);
            halt(ordinal);
            publishCpuQuery();
            wakeGate(ordinal);
            releaseGateWait();
            return;
          }
          if (outcome.kind === "yield") {
            core.stopKind = StopReasonYielded;
            core.zcp3Armed = true;
            noteStop(ordinal, StopReasonYielded, 0, "zcp3", "");
            halt(ordinal);
            wakeGate(ordinal);
            releaseGateWait();
            return;
          }
          const fault = outcome.fault;
          const detail = fault === null
            ? "ZCP3 fault"
            : `${fault.code} at 0x${fault.pc.toString(16)}: ${fault.detail}`;
          core.zcp3Fault = detail;
          core.zcp3Armed = false;
          core.stopKind = 0;
          core.resumeCursor = null;
          core.svcDest = null;
          core.zcp3Svc = null;
          halt(ordinal);
          publishCpuQuery();
          throw new Error(detail);
        } finally {
          sequenceBusy.delete(ordinal);
          idleParked.delete(ordinal);
          const wake = core.preemptResolve;
          if (wake !== null) {
            core.preemptResolve = null;
            core.preemptRequested = false;
            wake();
          }
          const cutWake = core.cutResolve;
          if (cutWake !== null) {
            core.cutResolve = null;
            core.installCut = false;
            cutWake();
          }
        }
      }

      function startZcp3Image(ordinal: number): Promise<void> {
        return runZcp3Image(ordinal);
      }

      export interface Zcp3CoreReport {
        readonly installed: boolean;
        readonly armed: boolean;
        readonly stopKind: number;
        readonly stateCode: number;
        readonly pc: string;
        readonly retired: number;
        readonly halted: boolean;
        readonly faulted: boolean;
        readonly fault: string | null;
        readonly registers: readonly string[];
        readonly imageKind: number;
        readonly moduleOrder: readonly string[];
        readonly mappings: readonly {
          readonly label: string;
          readonly start: string;
          readonly length: string;
          readonly rights: string;
        }[];
      }

      /** Host-only diagnostic: ZCP3 core state, registers, fault and readonly mappings. */
      export function zcp3CoreReport(ordinal: number): Zcp3CoreReport | null {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declaredCoreCount) {
          return null;
        }
        const core = cores.get(ordinal);
        if (core === undefined) {
          return null;
        }
        if (core.zcp3 === null) {
          return null;
        }
        const installation = core.zcp3;
        const state = installation.core.state();
        const mappings = installation.memory.describeMappings().map((item) => ({
          label: item.label ?? "mapping",
          start: `0x${item.start.toString(16)}`,
          length: item.length.toString(),
          rights: `${item.readable ? "r" : "-"}${item.writable ? "w" : "-"}${item.executable ? "x" : "-"}`,
        }));
        return {
          installed: true,
          armed: core.zcp3Armed,
          stopKind: core.stopKind,
          stateCode: core.state,
          pc: `0x${state.pc.toString(16)}`,
          retired: state.retired,
          halted: state.halted,
          faulted: state.faulted,
          fault: core.zcp3Fault,
          registers: state.registers.map((value: bigint): string => value.toString()),
          imageKind: installation.plan.kind,
          moduleOrder: installation.moduleOrder.slice(),
          mappings,
        };
      }

      /** Host-only diagnostic: read bytes from the installed ZCP3 image mapping. */
      export function readZcp3Memory(ordinal: number, address: bigint, length: number): Uint8Array {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declaredCoreCount) {
          fail("no such core");
        }
        if (!Number.isInteger(length) || length < 0 || length > 1048576) {
          fail("zcp3 read length is out of range");
        }
        const core = requireOrdinal(ordinal);
        if (core.zcp3 === null) {
          fail("core has no zcp3 program");
        }
        return core.zcp3.readMemory(address, length);
      }

      /** Host-only diagnostic: resolve an exported symbol in the installed ZCP3 image. */
      export function zcp3ExportAddress(ordinal: number, moduleName: string | null, symbolName: string): bigint | null {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declaredCoreCount) {
          return null;
        }
        const core = cores.get(ordinal);
        if (core === undefined) {
          return null;
        }
        if (core.zcp3 === null) {
          return null;
        }
        return core.zcp3.exportAddress(moduleName, symbolName);
      }

      /**
       * 自检用过的样本程序不能留在核心上。
       * 探针结束后固件会调度这颗核，留着除零程序就会把整机画成停机。
       * 核心必须已经停止，而且没有序列还在跑。
       */
      export function clearInstalled(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        if (core.state !== CoreStateHalted || sequenceBusy.has(ordinal)) {
          fail("target core is not halted");
        }
        core.installed = null;
        clearZapRange(ordinal);
        clearNativeHold(core);
        clearZcp3Hold(core);
        core.exports = [];
        core.imports = [];
        core.resumeCursor = null;
        core.stopKind = 0;
        core.svcDest = null;
      }

      /**
       * 自检用 release 卸过的核心，可访问长度是 0。
       * 长度 0 和刚挂载时的「还没有窗口」不是一回事。刚挂载是负数，表示还没划定。
       * 引导程序和内核的第一条就是写栈，它们要的是刚挂载的状态。
       * 客程序的 install 不会改窗口，所以必须在探针返回前由自检自己交还。
       */
      export function restoreMounted(ordinal: number): void {
        const core = requireOrdinal(ordinal);
        if (core.state !== CoreStateHalted || sequenceBusy.has(ordinal)) {
          fail("target core is not halted");
        }
        core.boundOrigin = 0n;
        core.boundLength = -1n;
        core.guest = false;
      }

      /**
       * 有保留的下一条时从那里继续，否则从第 0 条开始。
       * halt 或序列结束会忘掉下一条。yield、时间片和系统调用会留下下一条。
       * dwell 按宿主毫秒等完再取下一条，等待期间核心仍是执行中。
       * 不把每一行指令文本送出线程。页面收到后会直接丢掉，
       * 而每一条都会先占住 CPU 线程，再占住主板线程，键盘和访存就排在后面。
       */
      /** 进入一次 trap。成功返回 handler 起点；失败返回 -1，不改 core。 */
      async function beginZapTrap(
        ordinal: number,
        state: ZapCoreState,
        steps: readonly CpuInstruction[],
        cursor: number,
        cause: number,
        external: ZapExternalTrap | null = null,
      ): Promise<number> {
        const range = state.range;
        if (range?.steps !== steps) {
          return -1;
        }
        const start = range.starts.get(cause);
        const handler = state.handlers.get(cause);
        if (start === undefined || handler === undefined) {
          return -1;
        }
        if (external !== null) {
          /* Validate the ZIRQ2 vector and the vIRQ frame before ack. */
          if (cause !== external.vector
            || external.vector < 0x20 || external.vector > 0x3f
            || external.line !== external.vector - 0x20
            || state.pageBits === 0n
            || state.pageBits + 2048n + 2048n > state.pageBits + BigInt(ZapTrapRoot.Hardware.Cpu.ZapTrapPageBits)) {
            return -1;
          }
        }
        const saved = await readImage(ordinal);
        if (saved.length !== 8) {
          fail("zap trap register image is incomplete");
        }
        const regs = saved.slice();
        const aux = cause === 0x12 ? state.ipiPending?.payload ?? 0n : 0n;
        const page = state.pageBits;
        if (cause === 0x12) {
          await writeSpan(ordinal, page + 0x70n * 8n, wordOctets(aux));
        }
        const handlerRegs = regs.slice();
        handlerRegs[6] = page;
        handlerRegs[7] = 0n;
        if (external !== null) {
          const delivery = pickCpuIrq(ordinal);
          if (delivery?.line !== external.line || delivery.vector !== external.vector) {
            if (delivery !== null) {
              completeCpuIrq(ordinal, delivery.line);
            }
            return -1;
          }
          const frame = page + 2048n;
          try {
            await writeSpan(ordinal, frame, wordOctets(BigInt(external.line)));
            await writeSpan(ordinal, frame + 64n, wordOctets(BigInt(external.vector)));
            await writeSpan(ordinal, frame + 128n, wordOctets(BigInt(lineMeta(external.line))));
            await writeSpan(ordinal, frame + 192n, wordOctets(BigInt(cpuIrqNest(ordinal))));
          } catch {
            completeCpuIrq(ordinal, external.line);
            return -1;
          }
          handlerRegs[7] = frame;
          state.externalActive = true;
          state.externalLine = external.line;
          state.externalVector = external.vector;
          state.externalTrigger = external.trigger;
          state.externalFrameBits = frame;
          state.externalFire += 1;
        }
        await plantRegisters(ordinal, handlerRegs);
        state.trapActive = true;
        state.trapReturnCursor = cursor;
        state.trapEnd = start + handler.length;
        state.trapRegs = regs;
        if (cause === 0x11) {
          state.timerFire += 1;
          state.timerNextMs = performance.now() + state.timerIntervalMs;
        } else if (cause === 0x12) {
          state.ipiFire += 1;
        }
        return start;
      }

      /** 从 handler 回到被打断的 cursor，并恢复 8 个 GPR。 */
      async function finishZapTrap(ordinal: number, state: ZapCoreState): Promise<number> {
        const regs = state.trapRegs;
        const resume = state.trapReturnCursor;
        if (regs === null) {
          fail("zap trap has no saved registers");
        }
        await plantRegisters(ordinal, regs);
        state.trapActive = false;
        state.trapRegs = null;
        if (state.externalActive) {
          const line = state.externalLine;
          const completion = completeCpuIrq(ordinal, line);
          if (completion === null) {
            state.lastStatus = 2;
          }
          /* Straight-line ZAP cannot execute irq.* escapes. The bridge performs
             the sole ZIRQ2 EOI for an edge line after the handler returned; a
             level line stays active until the driver lowers and EOIs it. */
          let eoiStatus = 1;
          if (state.externalTrigger === "edge") {
            const eoi = eoiCpuIrq(ordinal, line);
            eoiStatus = eoi.ok ? 0 : -22;
          }
          if (state.pageBits !== 0n) {
            try {
              await writeSpan(ordinal, state.pageBits + ZapExtEoiBits, wordOctets(BigInt(eoiStatus)));
              await writeSpan(ordinal, state.pageBits + ZapExtNestBits, wordOctets(BigInt(cpuIrqNest(ordinal))));
            } catch {
              state.lastStatus = 2;
            }
          }
          state.externalActive = false;
          state.externalLine = -1;
          state.externalVector = 0;
          state.externalFrameBits = 0n;
        }
        if (state.ipiPending !== null) {
          state.ipiPending = null;
        }
        return resume;
      }

      export async function runSequence(
        ordinal: number,
        steps: readonly CpuInstruction[],
      ): Promise<void> {
        if (sequenceBusy.has(ordinal)) {
          fail("this core is already running another program");
        }
        sequenceBusy.add(ordinal);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 68, 0);
        const started = requireOrdinal(ordinal);
        let cursor = started.resumeCursor ?? 0;
        const deliver = started.svcDest;
        const zap = zapCores.get(ordinal);
        let blockedTrap = false;
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 69, (deliver !== null ? 1 : 0) + (started.latch !== null ? 2 : 0) + (started.resumeCursor !== null ? 4 : 0));
        started.resumeCursor = null;
        started.stopKind = 0;
        /* schedule 写页时原因可能还是上一拍的让出。这里改回 0 再写一次，扫表才不会把正在跑的命令当成已经停下。 */
        publishCpuQuery();
        started.sliceLeft = started.sliceQuota;
        /* 墙钟切片。满大约 1 毫秒就让出 JS 回合，不按 Hz 睡觉。 */
        let sliceAt = performance.now();
        /* 方向 2 带回一次事件之后，下一拍突发里固件才把键写入环。写完再清入站标记。 */
        let releaseKeyAttention = false;
        let deliverReply: { readonly register: number; readonly value: bigint } | null = null;
        const settleDeliver = async (): Promise<void> => {
          if (deliverReply !== null) {
            const pending = deliverReply;
            deliverReply = null;
            await place(ordinal, pending.register, pending.value);
          }
        };
        try {
        activeProgram.set(ordinal, steps);
        clearZcp3Hold(started);
        schedule(ordinal);
        if (deliver !== null) {
          if (started.latch === null) {
            /* The shell is parked in a syscall. An external IRQ may still run
               at the saved instruction boundary; the reply stays pending. */
            let trapped = false;
            if (zap !== undefined && !zap.trapActive
              && zap.range !== null && zap.range.steps === steps) {
              const pending = peekCpuIrq(ordinal);
              if (pending !== null && pending.vector >= 0x20 && pending.vector <= 0x3f
                && zap.handlers.has(pending.vector) && zap.pageBits !== 0n) {
                const external: ZapExternalTrap = {
                  line: pending.vector - 0x20,
                  vector: pending.vector,
                  trigger: pending.trigger,
                };
                const start = await beginZapTrap(ordinal, zap, steps, cursor, pending.vector, external);
                if (start >= 0) {
                  cursor = start;
                  blockedTrap = true;
                  trapped = true;
                }
              }
            }
            if (!trapped) {
              /* A host IRQ retry may schedule a blocked ZAP core after its
                 external trap already completed. Leave the syscall pending
                 instead of turning that retry into a user fault. */
              park(ordinal, cursor, 2);
              return;
            }
          } else {
            const reply = take(ordinal);
            started.svcDest = null;
            openSvc.delete(ordinal);
            endSvcSpan(ordinal);
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 78, 0);
            deliverReply = { register: deliver, value: reply };
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, ordinal, 79, 0);
          }
        }
        while (cursor < steps.length) {
          const nextHost = globalThis as { __afterSched?: boolean };
          if (ordinal === 0 && nextHost.__afterSched === true) {
            nextHost.__afterSched = false;
            const next = steps[cursor];
            globalThis.postMessage({ kind: "boot-mark", name: "next-" + (next === undefined ? "end" : next.Op) });
          }
          if (leaveForFaultFrame(ordinal)) {
            await settleDeliver();
            return;
          }
          if (blockedTrap && zap !== undefined && !zap.trapActive) {
            await settleDeliver();
            park(ordinal, cursor, 2);
            return;
          }
          /* syscall 回复必须在任何 trap 帧保存寄存器之前写回，否则处理程序返回时会覆盖掉回复。 */
          /* 普通路径把回复随下一次突发一起注入，省掉单独 place 往返；
             只有即将进入 trap/异常帧、需要宿主先看见寄存器时才提前写回。 */
          if (deliverReply !== null && zap !== undefined
            && (zap.trapActive || zap.ipiPending !== null || zap.timerArmed || zap.range !== null)) {
            await settleDeliver();
          }
          if (zap !== undefined && zap.trapActive && cursor >= zap.trapEnd) {
            cursor = await finishZapTrap(ordinal, zap);
            continue;
          }
          if (zap !== undefined && !zap.trapActive && started.svcDest === null
            && zap.range !== null && zap.range.steps === steps) {
            const now = performance.now();
            let cause = 0;
            let external: ZapExternalTrap | null = null;
            if (zap.ipiPending !== null) {
              cause = 0x12;
            } else if (zap.timerArmed && now >= zap.timerNextMs) {
              cause = 0x11;
            } else {
              const pending = peekCpuIrq(ordinal);
              if (pending !== null && pending.vector >= 0x20 && pending.vector <= 0x3f) {
                if (zap.handlers.has(pending.vector) && zap.pageBits !== 0n) {
                  cause = pending.vector;
                  external = {
                    line: pending.vector - 0x20,
                    vector: pending.vector,
                    trigger: pending.trigger,
                  };
                } else {
                  zap.externalLost += 1;
                  zap.lastStatus = 2;
                }
              }
            }
            if (cause === 0x11) {
              const late = now - zap.timerNextMs;
              if (late >= zap.timerIntervalMs) {
                zap.timerLost += Math.floor(late / zap.timerIntervalMs);
              }
            }
            if (cause !== 0) {
              const start = await beginZapTrap(ordinal, zap, steps, cursor, cause, external);
              if (start >= 0) {
                cursor = start;
              } else if (cause === 0x11) {
                zap.timerLost += 1;
                zap.timerNextMs = now + zap.timerIntervalMs;
              } else if (cause === 0x12) {
                zap.ipiPending = null;
                zap.lastStatus = 2;
              } else {
                zap.externalLost += 1;
                zap.lastStatus = 2;
              }
            }
          }
          if (deliverReply !== null && requireOrdinal(ordinal).preemptRequested) {
            await settleDeliver();
          }
          if (zap?.trapActive !== true && stopIfPreempted(ordinal, cursor)) {
            await settleDeliver();
            return;
          }
          if (zap?.trapActive !== true && started.sliceQuota > 0 && started.sliceLeft <= 0) {
            await settleDeliver();
            noteStop(ordinal, StopReasonYielded, cursor, instructionOp(ordinal, cursor), "");
            park(ordinal, cursor, 1);
            return;
          }
          const budget = paceBudget(started.Hertz);
          let room = started.sliceQuota > 0 && started.sliceLeft < budget ? started.sliceLeft : budget;
          if (zap?.trapActive === true) {
            const left = zap.trapEnd - cursor;
            if (left < 1) {
              cursor = await finishZapTrap(ordinal, zap);
              continue;
            }
            if (room > left) {
              room = left;
            }
          }
          /*
           * Hz 不是执行上限。这一圈刚进来的核心只要还有真实指令，就继续取，
           * 不再因为「跑在节拍前面」去 waitSpan(1000/Hz)，也不再把固件整段睡 16 毫秒。
           *
           * (1) 只有一个真实消费者时，它连续跑。满大约 1 毫秒用消息通道让出一次，
           *     页面才排得进显示拍。这不是 16 或 33 毫秒的定时器。
           * (2) 多个真实消费者分同一条 CPU 线程，也是这次让出，不是每人睡一拍。
           *     固件在客程序计算或壳等键盘时仍进入这一圈，poll 和 keyOffer 不会被跳过。
           * (3) idle、session 和 30 Hz 驱动的 core() 不是工作。客程序正在执行、
           *     监督核的保持位里有调用，或固件还欠着一次收键时，pauseIdleSpin 不调度它们。
           *     程序仍装在核心上。只剩下这些空转时，停在一次可被叫醒的等待上，
           *     不用 33 毫秒的 Hz 睡眠把后来才就绪的客程序一起冻住。
           * (4) Bios 在终端旗标 6272 置上之后自己不再 dwell。这里不能把那 16 毫秒补回去。
           */
          /* 方向 2 已经把键放进寄存器。这一拍先把环写上，再让出。
             先让出的话，次数要等下一次醒来才增加，字形会晚十几毫秒。 */
          if (performance.now() - sliceAt >= HostTickMs && !(ordinal === 0 && releaseKeyAttention)) {
            /* 0 号是固件。键入队后要能单独把它拉起来去 poll，不能和空转驱动排在同一条通道后面。 */
            if (ordinal === 0) {
              await yieldFirmwareTurn();
            } else {
              await yieldHostTurn();
            }
            sliceAt = performance.now();
          }
          /* 续跑时不重复送整段程序。游标回到 0 的循环也沿用工作者里的那一份。
             后台若每次都把整段再克隆一遍，会把壳的系统调用拖长。 */
          /* 解释执行与原生执行共用 1 毫秒墙钟切片：CoreDispatch 每 128 条检查抢占字与
             切片时间，到点返回；外层再按 HostTickMs 让出并检查 ZAP 定时器/IRQ。
             不再按引导态、终端态或核身份设置条件条数预算。 */
          const coreNow = requireOrdinal(ordinal);
          const sendSteps = coreNow.heldProgram === steps ? null : steps;
          const programKey = coreNow.installed === steps ? coreNow.installedKey : null;
          const inject = deliverReply;
          deliverReply = null;
          let span: { readonly cursor: number; readonly executed: number };
          try {
            span = await runBurst(ordinal, cursor, sendSteps, room, inject, programKey);
          } catch (error) {
            if (sendSteps !== null || programKey === null || !(error instanceof Error) || !error.message.includes("cached program is missing")) {
              throw error;
            }
            /* 工作线程缓存被别的程序挤掉时补发整段，不把缓存失配变成命令失败。 */
            span = await runBurst(ordinal, cursor, steps, room, inject, programKey);
          }
          if (sendSteps !== null) {
            coreNow.heldProgram = steps;
            coreNow.heldProgramKey = programKey;
          }
          if (programKey !== null) {
            rememberWorkerProgram(coreNow, programKey);
          }
          if (span.executed < 1 && span.cursor === cursor && cursor < steps.length) {
            const stalled = steps[cursor];
            if (stalled !== undefined && localOp(stalled.Op)) {
              span = await runBurst(ordinal, cursor, steps, room);
            }
          }
          requireOrdinal(ordinal).Executed += span.executed;
          cursor = span.cursor;

          const watch = globalThis as { __watchBurst?: boolean };
          if (ordinal === 0 && watch.__watchBurst === true) {
            watch.__watchBurst = false;
            const stopped = steps[cursor];
            (globalThis as { __watchLoad?: boolean }).__watchLoad = true;
            globalThis.postMessage({
              kind: "boot-mark",
              name: "burst-" + (stopped === undefined ? "end" : stopped.Op) + "-" + String(span.executed),
            });
          }
          if (releaseKeyAttention && ordinal === 0) {
            MetricPageRoot.Hardware.Motherboard.clearKeyAttention();
            releaseKeyAttention = false;
            /* 环次数增加时由主板发 ring。松开键的 poll 也到这里，不能在这里记账，
               否则下一次按下会被当成已经取走，监督核不再让开，回显的写出也会被切开。 */
            const pending = [...gateWaits];
            gateWaits.clear();
            for (const wake of pending) {
              wake();
            }
            pokeYield();
          }
          await chargePace(requireOrdinal(ordinal), span.executed);
          if (zap !== undefined && zap.trapActive && cursor >= zap.trapEnd) {
            cursor = await finishZapTrap(ordinal, zap);
            continue;
          }
          if (consume(ordinal, cursor, span.executed)) {
            return;
          }
          if (cursor >= steps.length) {
            break;
          }
          const step = steps[cursor];
          if (step !== undefined && localOp(step.Op)) {
            if (span.executed < 1) {
              fail(`local execution did not advance at ${step.Op}`);
            }
            continue;
          }
          if (step === undefined) {
            break;
          }
          /* 突发把这一拍用满时，下一条可能还能被核心吸收。先回到突发，避免把它误送去主板。 */
          if (span.executed >= room) {
            continue;
          }
          const accessCount = gatherAccess(ordinal, steps, cursor, accessAllowance(ordinal, room, span.executed));
          if (accessCount > 0) {
            const accessStart = cursor;
            const watchLoad = globalThis as { __watchLoad?: boolean };
            if (ordinal === 0 && watchLoad.__watchLoad === true) {
              watchLoad.__watchLoad = false;
              const head = steps[cursor];
              const addr = head !== undefined && "Address" in head ? String(head.Address) : "";
              globalThis.postMessage({ kind: "boot-mark", name: "acc-" + (head === undefined ? "end" : head.Op) + "-" + addr });
            }
            const outcome = await runAccess(ordinal, accessStart, accessCount);
            const done = outcome.cursor - accessStart;
            if (!Number.isInteger(outcome.cursor) || done < 0 || done > accessCount) {
              fail("local execution reply is incomplete");
            }
            if (done > 0 || !outcome.ok) {
              requireOrdinal(ordinal).Executed += done;
              cursor = outcome.cursor;
              await chargePace(requireOrdinal(ordinal), done);
              /* 访问批里的方向 2 不经过单独的 xchg 指令。结果已经在核心寄存器里。
                 这里只记下「下一拍突发会把键写入环」，写完再清入站标记。 */
              if (ordinal === 0 && outcome.key) {
                releaseKeyAttention = true;
                noteFirmwareHot();
              }
              if (!outcome.ok) {
                requireOrdinal(ordinal).faultIndex = cursor;
                raiseAccessFault(outcome.hostFault, outcome.message);
              }
              if (zap !== undefined && zap.trapActive && cursor >= zap.trapEnd) {
                cursor = await finishZapTrap(ordinal, zap);
                continue;
              }
              if (consume(ordinal, cursor, done)) {
                return;
              }
              continue;
            }
          }
          if (requireOrdinal(ordinal).guest && guestBlocked(step.Op) && !await guestKeyboardRead(ordinal, step)) {
            fail("privileged instruction");
          }
          /* 跳转不算工作（M2-(d) 修正）：空转驱动的 while (core()) 编成 core();jnz，
             jnz 若也清零空转计数，驱动永远攒不到 2、永不停车——CPU 空烧、
             每圈回一次引擎，观测全被刷掉。访存、系统调用和其它转义仍清零。 */
          if (step.Op !== "core" && step.Op !== "jz" && step.Op !== "jnz") {
            noteIdleShape(ordinal, false);
          }
          if (step.Op === "halt") {
            const stopping = requireOrdinal(ordinal);
            stopping.resumeCursor = null;
            stopping.stopKind = 0;
            stopping.svcDest = null;
            noteStop(ordinal, StopReasonHalted, cursor, "halt", "");
            halt(ordinal);
            /* 停机改了 stopKind，查询面要跟着重发（M2-(d) reap 实证）：
               扫表读的是查询面，不重发就还看见旧的「停在系统调用里（原因 2）」，
               清扫停机永远走不到 procSwept，等待者永远收不到交回。 */
            publishCpuQuery();
            wakeGate(ordinal);
            /* 程序停机是扫表的新工作（M2-(d)）：监督核睡在 yieldTurn/闩上时 wakeGate 够不着，
               不补 releaseGateWait 就会拿着这份停机一直睡，wait 的回复永远不来。 */
            releaseGateWait();
            return;
          }
          if (step.Op === "yield") {
            requireOrdinal(ordinal).Executed += 1;
            noteStop(ordinal, StopReasonYielded, cursor, "yield", "");
            park(ordinal, cursor + 1, 1);
            return;
          }
          if (step.Op === "gate") {
            if (gateOrdinal !== null) {
              fail("gate already has a supervisor");
            }
            gateOrdinal = ordinal;
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "core") {
            /* 监督核每圈的 core() 只取编号，随后就把频率升回去，不能当成空转拆掉。
               idle、session 和 30 Hz 驱动的循环才是空转。有真实指令或未取走的调用时不调度它们。 */
            noteIdleShape(ordinal, true);
            if (await pauseIdleSpin(ordinal) && stopIfPreempted(ordinal, cursor)) {
              return;
            }
            await place(ordinal, step.Register, BigInt(ordinal));
          } else if (step.Op === "slice") {
            const count = await peekRegister(ordinal, step.Count);
            if (count < 0n || count > 0xffffffffn) {
              fail("slice is out of range");
            }
            const sliced = requireOrdinal(ordinal);
            sliced.sliceQuota = Number(count);
            sliced.sliceLeft = sliced.sliceQuota;
            sliced.Executed += 1;
            cursor += 1;
            continue;
          } else if (step.Op === "mmap") {
            await beginCommand(ordinal, {
              kind: "mmap",
              destination: step.Destination,
              port: step.Port,
              handle: step.Handle,
              length: step.Length,
            });
          } else if (step.Op === "munmap") {
            await beginCommand(ordinal, {
              kind: "munmap",
              address: step.Address,
              length: step.Length,
            });
          } else if (step.Op === "dwell") {
            /* 等的是墙上的毫秒，不按 Hz 折算。0 马上继续。
               设置页 dwell(16) 和加载画面 dwell(40) 只挡住这一颗核心。
               客程序还在算时不能 waitSpan，否则 ls 要等这一拍结束。 */
            const ms = await peekRegister(ordinal, step.Time);
            if (ms < 0n || ms > 1000n) {
              fail("dwell is outside 0 to 1000");
            }
            requireOrdinal(ordinal).Executed += 1;
            cursor += 1;
            if (ms >= 1n) {
              await dwellUntil(ordinal, Number(ms));
            }
            if (consume(ordinal, cursor, 1)) {
              return;
            }
            continue;
          } else if (step.Op === "schedule") {
            if (ordinal === 0) {
              globalThis.postMessage({ kind: "boot-mark", name: "sched-enter" });
            }
            await waitPace(requireOrdinal(ordinal));
            const target = coreOrdinal(await peekRegister(ordinal, step.Core));
            if (target === null || !supervisor(ordinal)) {
              fail("schedule requires the supervisor");
            }
            const chosen = requireOrdinal(target);
            /* 已经在跑的原生帧，第一次调度就把 armed 清掉了。再调度一次，或 Ctrl+C 之后打到空核上，
               都不是没有程序。把监督核打成整机失败没有可恢复的程序。没有可跑的就这一拍跳过。 */
            const hasZap = chosen.installed !== null;
            const hasYield = chosen.native !== null && chosen.nativeReply === null && chosen.stopKind === StopReasonYielded;
            const hasSvc = chosen.nativeReply !== null || chosen.svcDest !== null;
            const hasImage = chosen.nativeArmed && chosen.nativeCode !== null && chosen.native !== null;
            const hasZcp3 = chosen.zcp3 !== null && (chosen.zcp3Armed || chosen.stopKind === StopReasonYielded);
            if (!hasZap && !hasYield && !hasSvc && !hasImage && !hasZcp3) {
              requireOrdinal(ordinal).Executed += 1;
              cursor += 1;
              if (consume(ordinal, cursor, 1)) {
                return;
              }
              continue;
            }
            /* 和原生调度同一条：系统调用已经不会再有回复时，这一拍跳过。 */
            if (chosen.svcDest !== null && chosen.latch === null) {
              requireOrdinal(ordinal).Executed += 1;
              cursor += 1;
              if (consume(ordinal, cursor, 1)) {
                return;
              }
              continue;
            }
            if (!sequenceBusy.has(target)) {
              schedule(target);
            } else if (chosen.installed !== null) {
              /* 同 nativeSchedule：唤醒不能丢，序列收尾时补一次。 */
              pendingStart.add(target);
            }
            requireOrdinal(ordinal).Executed += 1;
            if (ordinal === 0) {
              (globalThis as { __afterSched?: boolean }).__afterSched = true;
              (globalThis as { __watchBurst?: boolean }).__watchBurst = true;
              globalThis.postMessage({ kind: "boot-mark", name: "sched-leave" });
            }
          } else if (step.Op === "release") {
            await waitPace(requireOrdinal(ordinal));
            const target = coreOrdinal(await peekRegister(ordinal, step.Core));
            if (target === null || target === ordinal || !supervisor(ordinal)) {
              fail("release requires the supervisor");
            }
            const chosen = requireOrdinal(target);
            await preempt(target, 8);
            if (chosen.state !== CoreStateHalted || sequenceBusy.has(target)) {
              fail("release target is not halted");
            }
            chosen.installed = null;
            clearNativeHold(chosen);
            clearZcp3Hold(chosen);
            chosen.exports = [];
            chosen.imports = [];
            chosen.resumeCursor = null;
            chosen.stopKind = 0;
            chosen.svcDest = null;
            chosen.sliceQuota = 0;
            chosen.sliceLeft = 0;
            chosen.boundOrigin = 0n;
            chosen.boundLength = 0n;
            chosen.latch = null;
            chosen.guest = false;
            releaseDropGateService(target);
            await wipeRegisters(target);
            await clearPrivate(target, "release");
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "bound") {
            const target = coreOrdinal(await peekRegister(ordinal, step.Core));
            const origin = await peekRegister(ordinal, step.Origin);
            const length = await peekRegister(ordinal, step.Length);
            if (target === null || !supervisor(ordinal)) {
              fail("bound requires the supervisor");
            }
            if (origin < 0n || length < 0n || origin + length < origin) {
              fail("bound range is illegal");
            }
            const chosen = requireOrdinal(target);
            if (target !== ordinal) {
              await preempt(target, 2);
            }
            if (target !== ordinal && (chosen.state !== CoreStateHalted || sequenceBusy.has(target))) {
              fail("bound target is not halted");
            }
            chosen.boundOrigin = origin;
            chosen.boundLength = length;
            markGuest(target);
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "pass") {
            const target = coreOrdinal(await peekRegister(ordinal, step.Core));
            const data = await peekRegister(ordinal, step.Value);
            if (target === null) {
              fail("pass target is not mounted");
            }
            pass(ordinal, target, data);
            if (target === gateOrdinal) {
              wakeGate(ordinal);
            }
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "take") {
            const current = requireOrdinal(ordinal);
            let found = current.latch === null ? 0n : 1n;
            let data = current.latch === null ? 0n : take(ordinal);
            /* timer 向量：监督核空闲取调用时每 10 ms 注入 0x11；换真实 IRQ。 */
            if (found === 0n && gateOrdinal !== null && ordinal === gateOrdinal) {
              const now = performance.now();
              if (now - lastTimerInject >= 10) {
                found = 1n;
                data = 0x11n;
                lastTimerInject = now;
              }
            }
            if (data !== 0n) {
              const caller = Number(data >> 32n);
              const service = Number(data & 0xffffffffn);
              gateSvcSpan = svcSpans.get(caller)?.Span ?? 0;
              if (gateSvcSpan !== 0) {
                traceSpanEvent(TraceOp.Dispatch, TraceLayer.Sched, caller, gateSvcSpan, 0, service, 0);
              }
            }
            await placePair(ordinal, step.Found, found, step.Value, data);
            current.Executed -= 1;
          } else if (step.Op === "svc") {
            if (gateOrdinal === null || gateOrdinal === ordinal) {
              fail("syscall has no supervisor");
            }
            const svcCore = requireOrdinal(ordinal);
            const freshBurst = svcCore.lastBurstStop === cursor && svcCore.lastRegisters !== null;
            const service = freshBurst
              ? (svcCore.lastRegisters?.[step.Service] ?? await peekRegister(ordinal, step.Service))
              : await peekRegister(ordinal, step.Service);
            if (service < 0n || service > 0xffffffffn) {
              fail("syscall service is out of range");
            }
            /* All user syscalls and services go through the supervisor gate; the host never answers or caches a user service result. */
            if (perfProbeActive) {
              perfCounter(PerfProbeKind.Fallback, 1);
            }
            /*
             * 退出码由 obr.proc::exit 写在 home+128，再调用服务 28。
             * 宿主在调用点直接读这个字，不依赖 guest 的单个诊断字。
             */
            if (service === 28n && traceEnabled()) {
              /* 先同步快照调用方窗口，再 await。passOrigin 是别人回传时的窗口，
                 共享核上读它会把退出码读到监督核窗口去。 */
              const home = requireOrdinal(ordinal).boundOrigin;
              if (home !== 0n) {
                try {
                  const bytes = await readSpan(ordinal, home + 128n, 8);
                  let code = 0n;
                  for (let index = 0; index < 8; index += 1) {
                    code |= BigInt(bytes[index] ?? 0) << BigInt(index * 8);
                  }
                  traceInstant(TraceOp.ProcessExit, TraceLayer.Sched, ordinal, Number(code & 0xffffn), 0);
                } catch {
                  /* 读不到就保留原有 TaskExit 路径，不阻塞退出。 */
                }
              }
            }
            /* 监督核的保持位一次只有一条。先把栈和脏页交出去，这两次等待期间别的核心可能先交上调用。
               等保持位空了再立刻交。中间不能再等待，否则刚看过是空的，交的时候又满了，这次调用会把客程序打停。 */
            if (svcCore.guest && !(freshBurst && svcCore.lastBurstPrepped)) {
              /* svc 边界作废本核心读缓存（M2-(d) reap）：监督核会在这次调用里改窗口
                 （fd、计数、读回正文），留着缓存就读到旧值。 */
              await prepareSyscall(ordinal);
            }
            const gate = requireOrdinal(gateOrdinal);
            while (gate.latch !== null) {
              /* 监督核可能正在为定时抢占等这颗核停在边界；停在 svc 前再等保持位会与
                 那次 capture 互锁。先在当前指令边界让给抢占，恢复后再重试这条 svc。 */
              if (stopIfPreempted(ordinal, cursor)) {
                return;
              }
              /* 保持位里还有上一条调用。让出这一回合，等监督核取走。
                 不设次数上限。一次呈现或装入可以比几千次消息通道更久，
                 次数一满会把还停在这条调用上的壳打成失败，提示符就出不来。
                 看见保持位满着时把误停在闩上的监督核叫醒，让它去取。 */
              releaseGateWait();
              await new Promise<void>((resolve): void => {
                gateLatchWaiters.set(ordinal, resolve);
              });
            }
            if (stopIfPreempted(ordinal, cursor)) {
              return;
            }
            pass(ordinal, gateOrdinal, (BigInt(ordinal) << 32n) | service);
            openSvc.set(ordinal, Number(service));
            beginSvcSpan(ordinal, Number(service));
            requireOrdinal(ordinal).svcDest = step.Destination;
            requireOrdinal(ordinal).Executed += 1;
            noteStop(ordinal, StopReasonWaiting, cursor, "svc", "");
            park(ordinal, cursor + 1, 2);
            return;
          }
          if (step.Op === "jz" || step.Op === "jnz") {
            await waitPace(requireOrdinal(ordinal));
            const condition = await peekRegister(ordinal, step.Condition);
            const taken = step.Op === "jz" ? condition === 0n : condition !== 0n;
            requireOrdinal(ordinal).Executed += 1;
            if (taken) {
              if (!Number.isInteger(step.Target) || step.Target < 0 || step.Target >= steps.length) {
                fail("jump target is outside this program");
              }
              cursor = step.Target;
              continue;
            }
            cursor += 1;
            continue;
          }
          if (step.Op === "link" || step.Op === "call") {
            await place(ordinal, step.Register, BigInt(cursor + 1));
            if (!Number.isInteger(step.Target) || step.Target < 0 || step.Target >= steps.length) {
              fail("jump target is outside this program");
            }
            cursor = step.Target;
            continue;
          }
          if (step.Op === "jmp" || step.Op === "ret") {
            await waitPace(requireOrdinal(ordinal));
            const target = numberFromRegister(await peekRegister(ordinal, step.Register));
            requireOrdinal(ordinal).Executed += 1;
            if (!Number.isInteger(target) || target < 0 || target >= steps.length) {
              fail("jump target is outside this program");
            }
            cursor = target;
            continue;
          }
          if (step.Op === "place") {
            await place(ordinal, step.Register, step.Data);
          } else if (step.Op === "add") {
            await add(ordinal, step.Destination, step.Left, step.Right);
          } else if (step.Op === "eq") {
            await beginCommand(ordinal, {
              kind: "eq",
              destination: step.Destination,
              left: step.Left,
              right: step.Right,
            });
          } else if (step.Op === "sub" || step.Op === "udiv" || step.Op === "umod" || step.Op === "mul" || step.Op === "div" || step.Op === "mod" || step.Op === "and" || step.Op === "or" || step.Op === "xor" || step.Op === "shl" || step.Op === "shr" || step.Op === "fadd" || step.Op === "fsub" || step.Op === "fmul" || step.Op === "fdiv" || step.Op === "fpow" || step.Op === "fmod" || step.Op === "lt" || step.Op === "le" || step.Op === "gt" || step.Op === "ge" || step.Op === "feq") {
            await beginCommand(ordinal, {
              kind: step.Op,
              destination: step.Destination,
              left: step.Left,
              right: step.Right,
            });
          } else if (step.Op === "not" || step.Op === "itof") {
            await beginCommand(ordinal, {
              kind: step.Op,
              destination: step.Destination,
              source: step.Source,
            });
          } else if (step.Op === "f32op" || step.Op === "f128op") {
            await beginCommand(ordinal, {
              kind: step.Op,
              destination: step.Destination,
              left: step.Left,
              right: step.Right,
              subop: step.Subop,
            });
          } else if (step.Op === "ldi") {
            const address = await peekRegister(ordinal, step.Address);
            const host = globalThis as { __ldi0?: number };
            if (ordinal === 0) {
              const seen = (host.__ldi0 ?? 0) + 1;
              host.__ldi0 = seen;
              if (seen === 1 || seen === 50 || seen === 200 || seen === 1000 || address === 5952n || address === 4096n) {
                globalThis.postMessage({ kind: "boot-mark", name: "ldi" + String(seen) + "-" + address.toString() });
              }
            } else if (address === 4096n || address === 5952n) {
              globalThis.postMessage({ kind: "boot-mark", name: "ldi-" + address.toString() + "-c" + String(ordinal) });
            }
            await load(ordinal, step.Opcode, address, step.Register);
          } else if (step.Op === "sti") {
            const address = await peekRegister(ordinal, step.Address);
            await store(ordinal, step.Opcode, address, step.Register);
          } else if (step.Op === "aidx") {
            /* 和原生 0F 3F 3F 同一条语义。文本映像没有那三个寄存器字节，用 Signal 区分停机和失败报告。 */
            const array = await peekRegister(ordinal, step.Array);
            const index = await peekRegister(ordinal, step.Index);
            const oldDest = await peekRegister(ordinal, step.Destination);
            const stopHere = (): void => {
              const stopping = requireOrdinal(ordinal);
              stopping.resumeCursor = null;
              stopping.stopKind = 0;
              stopping.svcDest = null;
              noteStop(ordinal, StopReasonHalted, cursor, "halt", "");
              halt(ordinal);
              publishCpuQuery();
              wakeGate(ordinal);
              releaseGateWait();
            };
            if (array === 0n) {
              stopHere();
              return;
            }
            if (array < 0n || array % 8n !== 0n) {
              fail("aidx address is not aligned");
            }
            if (step.Signal && step.Destination === 1) {
              fail("aidx status register overlaps the result");
            }
            /* 堆头可能只落在核心的私有写集合里。按同核 span 的顺序先合并这些字节，
               再读取未覆盖部分；不能以主板上的旧长度判越界，也不能提前改目的寄存器。 */
            withinBound(ordinal, array, 64);
            const bytes = await readSpan(ordinal, array, 8);
            if (bytes.length !== 8) {
              fail("aidx length read was short");
            }
            const width = 1n << 64n;
            const sign = 1n << 63n;
            const asSigned = (value: bigint): bigint => {
              const bits = value & (width - 1n);
              return bits >= sign ? bits - width : bits;
            };
            const length = asSigned(bytesLe64(bytes, 0));
            const indexSigned = asSigned(index);
            if (indexSigned < 0n || indexSigned >= length) {
              if (step.Signal) {
                if (step.Destination !== 1) {
                  await place(ordinal, step.Destination, oldDest);
                }
                await place(ordinal, 1, 1n);
              } else {
                if (step.Destination !== 0) {
                  await place(ordinal, step.Destination, oldDest);
                }
                await place(ordinal, 0, -1n);
                stopHere();
                return;
              }
            } else {
              const address = (array + 64n + indexSigned * 64n) & (width - 1n);
              await place(ordinal, step.Destination, address);
              if (step.Signal) {
                await place(ordinal, 1, 0n);
              }
            }
          } else if (step.Op === "inbox") {
            await beginCommand(ordinal, { kind: "inbox", found: step.Found, value: step.Value });
          } else if (step.Op === "xchg") {
            const host = globalThis as { __xchg0?: number };
            let xchgMark = false;
            if (ordinal === 0) {
              const seen = host.__xchg0 ?? 0;
              if (seen < 6) {
                host.__xchg0 = seen + 1;
                xchgMark = true;
                globalThis.postMessage({ kind: "boot-mark", name: "xchg-begin-" + String(seen) });
              }
            }
            const exchanged = await beginCommand(ordinal, {
              kind: "xchg",
              port: step.Port,
              direction: step.Direction,
              data: step.Data,
            });
            if (xchgMark) {
              globalThis.postMessage({ kind: "boot-mark", name: "xchg-end-" + exchanged.Value.toString() });
            }
            if (ordinal === 0 && exchanged.Value >= 0n) {
              releaseKeyAttention = true;
              noteFirmwareHot();
            } else if (ordinal === 0 && terminalLive && exchanged.Value < 0n) {
              /* 这次交换是空的。下一圈先让出，不要在同一毫秒里把收件箱再问一遍。
                 写出要走主板时，不再排在一串空轮询后面。 */
              sliceAt = 0;
            }
          } else if (step.Op === "fill") {
            const address = await peekRegister(ordinal, step.Address);
            const count = await peekRegister(ordinal, step.Count);
            if (address < 0n || address % 8n !== 0n) {
              fail("fill address is not aligned");
            }
            if (count < 0n || count > 268435456n) {
              fail("fill length is out of range");
            }
            if (count > 0n) {
              withinBound(ordinal, address, Number(count) * 8);
            }
            await beginCommand(ordinal, {
              kind: "fill",
              destination: step.Destination,
              port: step.Port,
              address: step.Address,
              count: step.Count,
            });
          } else if (step.Op === "carry") {
            const address = await peekRegister(ordinal, step.Address);
            const count = await peekRegister(ordinal, step.Count);
            if (address < 0n || address % 8n !== 0n) {
              fail("carry address is not aligned");
            }
            if (count < 0n || count > 268435456n) {
              fail("carry length is out of range");
            }
            if (count > 0n) {
              withinBound(ordinal, address, Number(count) * 8);
            }
            await beginCommand(ordinal, {
              kind: "carry",
              destination: step.Destination,
              port: step.Port,
              handle: step.Handle,
              offset: step.Offset,
              address: step.Address,
              count: step.Count,
            });
          } else if (step.Op === "offer") {
            const request = await peekRegister(ordinal, step.Request);
            const length = await peekRegister(ordinal, step.Length);
            const reply = await peekRegister(ordinal, step.Reply);
            const limit = await peekRegister(ordinal, step.Limit);
            if (request < 0n || request % 8n !== 0n || reply < 0n || reply % 8n !== 0n) {
              fail("offer address is not aligned");
            }
            if (length < 0n || length > 268435456n || limit < 0n || limit > 268435456n) {
              fail("offer length is out of range");
            }
            if (length > 0n) {
              withinBound(ordinal, request, Number(length) * 8);
            }
            if (limit > 0n) {
              withinBound(ordinal, reply, Number(limit) * 8);
            }
            await beginCommand(ordinal, {
              kind: "offer",
              destination: step.Destination,
              port: step.Port,
              request: step.Request,
              length: step.Length,
              reply: step.Reply,
              limit: step.Limit,
            });
          } else if (step.Op === "port.state") {
            await beginCommand(ordinal, { kind: "port-state", destination: step.Destination, port: step.Port });
          } else if (step.Op === "port.char") {
            await beginCommand(ordinal, {
              kind: "port-char",
              destination: step.Destination,
              port: step.Port,
              offset: step.Offset,
            });
          } else if (step.Op === "port.byte") {
            await beginCommand(ordinal, {
              kind: "port-byte",
              destination: step.Destination,
              port: step.Port,
              field: step.Field,
              offset: step.Offset,
            });
          } else if (step.Op === "query") {
            const seat = numberFromRegister(await peekRegister(ordinal, step.Seat));
            const field = numberFromRegister(await peekRegister(ordinal, step.Field));
            const index = numberFromRegister(await peekRegister(ordinal, step.Index));
            if (requireOrdinal(ordinal).guest && !guestMayQuery(ordinal, seat, field, index)) {
              fail("privileged instruction");
            }
            if (seat === 1) {
              const value = queryCpu(field, index);
              if (field === 2 || field === 3 || field === 4) {
                const values: bigint[] = [];
                for (let stepIndex = 0; stepIndex < 32; stepIndex += 1) {
                  values.push(queryCpu(field, index + stepIndex));
                }
                await rememberQuery(ordinal, seat, field, index, values);
              } else if (field === 0 || field === 1) {
                await rememberQuery(ordinal, seat, field, index, [value]);
              }
              await place(ordinal, step.Register, value);
            } else {
              const published = MetricPageRoot.Hardware.Motherboard.readMetric(seat, field, index);
              if (published.kind === "value") {
                await place(ordinal, step.Register, published.value);
              } else if (requireOrdinal(ordinal).guest) {
                /* 客核不能再把查询丢回自己。页上没有的字符是 0。 */
                await place(ordinal, step.Register, 0n);
              } else {
                await beginCommand(ordinal, {
                  kind: "query",
                  register: step.Register,
                  seat: step.Seat,
                  field: step.Field,
                  index: step.Index,
                });
              }
            }
          } else if (step.Op === "load") {
            const watchLoad = globalThis as { __watchLoad?: boolean };
            if (watchLoad.__watchLoad === true) {
              watchLoad.__watchLoad = false;
              globalThis.postMessage({ kind: "boot-mark", name: "hung-" + step.Address.toString() });
            }
            if (step.Address === 4096n || step.Address === 5952n) {
              const host = globalThis as { __ldLow?: number };
              const seen = host.__ldLow ?? 0;
              if (seen < 12) {
                host.__ldLow = seen + 1;
                globalThis.postMessage({ kind: "boot-mark", name: "ld-" + step.Address.toString() + "-c" + String(ordinal) });
              }
            }
            await load(ordinal, step.Opcode, step.Address, step.Register);
          } else if (step.Op === "store") {
            await store(ordinal, step.Opcode, step.Address, step.Register);
          } else if (step.Op === "gpu.clear") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "clear", register: step.Register });
          } else if (step.Op === "gpu.plot") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "plot", x: step.X, y: step.Y, pixel: step.Pixel });
          } else if (step.Op === "gpu.character") {
            await gpu(ordinal, {
              kind: "gpu",
              gpuOp: "character",
              x: step.X,
              y: step.Y,
              code: step.Code,
              foreground: step.Foreground,
              background: step.Background,
            });
          } else if (step.Op === "gpu.box") {
            await gpu(ordinal, {
              kind: "gpu",
              gpuOp: "box",
              register: step.Register,
              parent: step.Parent,
              x: step.X,
              y: step.Y,
              width: step.Width,
              height: step.Height,
              fill: step.Fill,
            });
          } else if (step.Op === "gpu.text") {
            await gpu(ordinal, {
              kind: "gpu",
              gpuOp: "text",
              register: step.Register,
              parent: step.Parent,
              x: step.X,
              y: step.Y,
              width: step.Width,
              height: step.Height,
            });
          } else if (step.Op === "gpu.align") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "align", node: step.Node, alignX: step.AlignX, alignY: step.AlignY });
          } else if (step.Op === "gpu.scale") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "scale", node: step.Node, scale: step.Scale });
          } else if (step.Op === "gpu.paint") {
            await gpu(ordinal, {
              kind: "gpu",
              gpuOp: "paint",
              node: step.Node,
              foreground: step.Foreground,
              background: step.Background,
            });
          } else if (step.Op === "gpu.glyph") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "glyph", node: step.Node, code: step.Code });
          } else if (step.Op === "gpu.drop") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "drop", node: step.Node });
          } else if (step.Op === "gpu.hertz") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "hertz", hertz: step.Hertz });
          } else if (step.Op === "gpu.metric") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "metric", register: step.Register, metric: step.Kind });
          } else if (step.Op === "gpu.load") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "load", register: step.Register, address: step.Address });
          } else if (step.Op === "gpu.accel") {
            await gpu(ordinal, {
              kind: "gpu",
              gpuOp: "accel",
              register: step.Register,
              operation: step.Operation,
              a: step.A,
              b: step.B,
              c: step.C,
              d: step.D,
            });
          } else if (step.Op === "gpu.store") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "store", address: step.Address, value: step.Value });
          } else if (step.Op === "mem.hertz") {
            await beginCommand(ordinal, { kind: "mem-hertz", hertz: step.Hertz });
          } else if (step.Op === "mem.metric") {
            await beginCommand(ordinal, { kind: "mem-metric", register: step.Register, metric: step.Kind });
          } else if (step.Op === "hertz") {
            await waitPace(requireOrdinal(ordinal));
            const target = numberFromRegister(await peekRegister(ordinal, step.Ordinal));
            const hertz = numberFromRegister(await peekRegister(ordinal, step.Hertz));
            setHertz(target, hertz);
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "metric") {
            const target = numberFromRegister(await peekRegister(ordinal, step.Ordinal));
            const kind = numberFromRegister(await peekRegister(ordinal, step.Kind));
            const value = metric(target, kind);
            await place(ordinal, step.Register, value);
          } else if (step.Op === "install") {
            await waitPace(requireOrdinal(ordinal));
            const target = await peekRegister(ordinal, step.Core);
            const address = await peekRegister(ordinal, step.Address);
            const length = await peekRegister(ordinal, step.Length);
            await installImage(ordinal, target, address, length);
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "admit") {
            await waitPace(requireOrdinal(ordinal));
            const target = await peekRegister(ordinal, step.Core);
            const address = await peekRegister(ordinal, step.Address);
            const length = await peekRegister(ordinal, step.Length);
            await nativeAdmit(ordinal, target, address, length);
          } else if (step.Op === "attach") {
            await waitPace(requireOrdinal(ordinal));
            const target = await peekRegister(ordinal, step.Core);
            const address = await peekRegister(ordinal, step.Address);
            const length = await peekRegister(ordinal, step.Length);
            const entry = await attachImage(ordinal, target, address, length);
            await place(ordinal, step.Destination, entry);
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "capture") {
            await waitPace(requireOrdinal(ordinal));
            const target = await peekRegister(ordinal, step.Core);
            const slot = await peekRegister(ordinal, step.Slot);
            await captureContext(ordinal, target, slot);
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "restore") {
            await waitPace(requireOrdinal(ordinal));
            const target = await peekRegister(ordinal, step.Core);
            const slot = await peekRegister(ordinal, step.Slot);
            await restoreContext(ordinal, target, slot);
            requireOrdinal(ordinal).Executed += 1;
          } else if (step.Op === "gpu.compose") {
            await gpu(ordinal, { kind: "gpu", gpuOp: "compose" });
          } else if (step.Op === "gpu.present") {
            if (ordinal === 0) {
              globalThis.postMessage({ kind: "boot-mark", name: "present-enter" });
            }
            await gpu(ordinal, { kind: "gpu", gpuOp: "present" });
            if (ordinal === 0) {
              globalThis.postMessage({ kind: "boot-mark", name: "present-leave" });
            }
          } else if (step.Op === "move") {
                        await programMove(ordinal, step.Result, step.To, step.From, step.Count);
          } else if (step.Op === "spread") {
                        await programSpread(ordinal, step.Result, step.Cells, step.Attrs, step.Src, step.Attr, step.Count);
          } else if (step.Op === "repeat") {
                        await programRepeat(ordinal, step.Result, step.To, step.Value, step.Count);
          } else if (step.Op === "span") {
                        await programSpan(ordinal, step.Result, step.Address, step.Count, step.Low, step.High);
          } else if (step.Op === "scan") {
                        await programScan(ordinal, step.Result, step.Address, step.Count, step.Mode, step.State);
          } else if (step.Op === "scanv") {
                        await programScanv(ordinal, step.Result, step.Address, step.Count, step.State, step.Needle);
          } else if (step.Op === "compare") {
                        await programCompare(ordinal, step.Result, step.Left, step.Right, step.Count);
          } else if (step.Op === "sum16") {
                        await programSum16(ordinal, step.Result, step.Address, step.Count, step.Seed);
          } else if (step.Op === "prod") {
                        await programProd(ordinal, step.Result, step.Dest, step.Left, step.Right, step.Count);
          } else if (step.Op === "mac") {
                        await programMac(ordinal, step.Result, step.Dest, step.Scalar, step.Src, step.Count);
          } else if (step.Op === "wxor") {
                        await programWxor(ordinal, step.Result, step.Dest, step.Src, step.Count);
          } else if (step.Op === "tag" || step.Op === "pass.task") {
            /* Legacy scheduler task-tag instructions are not part of the
               current ZCP3 service path. Reject them explicitly instead of
               silently advancing past an unimplemented operation. */
            fail("legacy task tag instruction is not supported");
          }
          cursor += 1;
          if (consume(ordinal, cursor, 1)) {
            return;
          }
        }
        const finished = requireOrdinal(ordinal);
        finished.resumeCursor = null;
        finished.stopKind = 0;
        finished.svcDest = null;
        noteStop(ordinal, StopReasonHalted, cursor, "", "");
        halt(ordinal);
        publishCpuQuery();
        wakeGate(ordinal);
        /* 同 halt 操作码：程序末的停机也要把睡着的监督核拉回扫表（M2-(d)）。 */
        releaseGateWait();
        } catch (error: unknown) {
          /* 装入切断了这段序列。停在这里，不当成指令失败，也不要再画。 */
          if (isInstallCut(error)) {
            const cutCore = cores.get(ordinal);
            if (cutCore !== undefined && cutCore.state !== CoreStateHalted) {
              halt(ordinal);
            }
            return;
          }
          /* 失败的那条命令可能还占着核心。先记下失败的那一条，再把回调放开。
             用户核在这里停成查询上的正常结束；异常仍抛出，由 schedule 决定不报给主板。
             编号必须在清掉正在执行的序列之前取，否则操作名对不上失败的那一条。 */
          const message = error instanceof Error ? error.message : `${runtimePrefix} instruction sequence failed`;
          const core = cores.get(ordinal);
          let index = cursor;
          if (core !== undefined && core.faultIndex !== null && core.faultIndex >= cursor) {
            index = core.faultIndex;
          }
          const failedOp = instructionOp(ordinal, index);
          notedFault.set(ordinal, { index, op: failedOp });
          noteStop(ordinal, StopReasonFailed, index, failedOp, message);
          if (core !== undefined) {
            core.faultIndex = null;
            core.pending = null;
            core.pendingReject = null;
            core.peek = null;
            core.fill = null;
            core.fillReject = null;
            core.image = null;
            core.burst = null;
            core.burstReject = null;
            core.access = null;
            core.accessReject = null;
            core.span = null;
            core.spanReject = null;
            core.deposited = null;
            core.depositReject = null;
            core.wiped = null;
            core.planted = null;
            core.cached = null;
            core.cacheReject = null;
            core.cachePlanted = null;
            core.cacheSeeded = null;
            /* 用户核要让内核看见「已经停下、原因 0、任务仍在跑」。
               原因 3 只留在上面的宿主记录里，不能写进查询字段 11。 */
            if (userCore(ordinal)) {
              core.stopKind = 0;
            }
            if (core.state === CoreStateRunning || userCore(ordinal)) {
              halt(ordinal);
            }
            /* 正在被装入抢占时，这一拍若先失败，监督核还停在 preempt 上。先叫醒它，目标已经停住。 */
            core.preemptRequested = false;
            const wake = core.preemptResolve;
            core.preemptResolve = null;
            if (wake !== null) {
              wake();
            }
          }
          throw error;
        } finally {
          /*
           * 失败帧只接替 0 号核心，而且不打断已经在画的那一帧。
           * 先放开忙碌标记，再从第 0 条跑画面。接替本身不抛错，所以上面的 catch 不会再上报一次。
           */
          const pendingFrame = ordinal === 0 && !showingFaultFrame ? faultFrame : null;
          const settleFrame = pendingFrame !== null ? faultFrameSettle : null;
          if (pendingFrame !== null) {
            faultFrame = null;
            faultFrameSettle = null;
            showingFaultFrame = true;
          }
          activeProgram.delete(ordinal);
          sequenceBusy.delete(ordinal);
          /* 回复在序列还没退出时到过：现在补一次调度，把保持位里的回复交出去。 */
          const pendingCore = cores.get(ordinal);
          if (pendingStart.delete(ordinal) && pendingCore !== undefined && pendingCore.installed !== null
            && (pendingCore.latch !== null || pendingCore.svcDest !== null)) {
            queueMicrotask((): void => {
              schedule(ordinal);
            });
          }
          /* 停在指令边界的序列把抢占等待者一并交还（M2-(d)）：preempt 的等待若只在
             stopIfPreempted 路径兑现，从 svc/让出/停机正常退出的序列会把它永远挂住，
             capture/restore 从此不返回，监督核整条换人链停摆。 */
          const preemptWake = cores.get(ordinal)?.preemptResolve ?? null;
          if (preemptWake !== null) {
            const settled = cores.get(ordinal);
            if (settled !== undefined) {
              settled.preemptResolve = null;
              settled.preemptRequested = false;
            }
            preemptWake();
          }
          idleParked.delete(ordinal);
          dwelling.delete(ordinal);
          noteIdleShape(ordinal, false);
          /* 停机不会往保持位交调用。监督核若正停着等下一条调用，这里把它叫醒，
             否则客程序已经停住，壳却要等别的核心碰巧再交一次调用。
             空转和 dwell 也从这里醒来，不会停在已经结束的客程序上。 */
          notifySched();
          if (ordinal >= 3) {
            releaseGateWait();
          }
          settleInstallCut(ordinal);
          if (pendingFrame !== null && settleFrame !== null) {
            const core = requireOrdinal(0);
            core.resumeCursor = null;
            core.svcDest = null;
            core.stopKind = 0;
            core.blockToken = null;
            void runSequence(0, pendingFrame).then(
              (): void => {
                showingFaultFrame = false;
                settleFrame({ Ok: true, Message: "" });
              },
              (error: unknown): void => {
                showingFaultFrame = false;
                const message = error instanceof Error ? error.message : "fault picture was not drawn";
                settleFrame({ Ok: false, Message: message });
              },
            );
          }
        }
      }

      /** 多个寄存器一次写完。NAS 请求的入口寄存器一起落，省掉 4 次往返。 */
      function placeMany(ordinal: number, list: readonly number[], values: readonly bigint[]): Promise<CpuCommandResult> {
        if (list.length !== values.length) {
          fail("places register list is incomplete");
        }
        const registers: number[] = [];
        const data: bigint[] = [];
        for (let index = 0; index < list.length; index += 1) {
          const register = list[index];
          const value = values[index];
          if (register === undefined || value === undefined) {
            fail("places register list is incomplete");
          }
          requireRegister(register);
          registers.push(register);
          data.push(value);
        }
        return beginCommand(ordinal, { kind: "places", registers, values: data });
      }
      /** 两个寄存器一次写完。take 的找到位和值共用一条命令。 */
      function placePair(ordinal: number, first: number, one: bigint, second: number, two: bigint): Promise<CpuCommandResult> {
        requireRegister(first);
        requireRegister(second);
        return beginCommand(ordinal, { kind: "place2", register1: first, data1: one, register2: second, data2: two });
      }

      /**
       * 读出核心当前的 8 个寄存器。
       * 不要求核心正在执行。这是宿主取映像，不是一条 ZAP 指令。
       */
      function readImage(ordinal: number): Promise<readonly bigint[]> {
        const core = requireOrdinal(ordinal);
        if (core.pending !== null || core.peek !== null || core.image !== null) {
          fail("core still has a command in flight");
        }
        return new Promise((resolve): void => {
          core.image = resolve;
          core.port.postMessage({ kind: "image" });
        });
      }

      /** 宿主读取 8 个寄存器。停止后也能读。不是一条 ZAP 指令。 */
      export function readRegisters(ordinal: number): Promise<readonly bigint[]> {
        return readImage(ordinal);
      }

      /**
       * 在指定核心上跑完一段指令，把异常留在返回值里。
       * 不向主板发送引导故障。核心正忙时直接失败，不打断已经在跑的那段。
       */
      export async function runGuest(
        ordinal: number,
        steps: readonly CpuInstruction[],
      ): Promise<{ readonly Ok: boolean; readonly Message: string; readonly Registers: readonly bigint[] }> {
        const empty = new Array<bigint>(RegisterCount).fill(0n);
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declaredCoreCount) {
          return { Ok: false, Message: `${runtimePrefix} no such core`, Registers: empty };
        }
        let ok = true;
        let message = "";
        try {
          /* 自检要的是这一段从第 0 条跑完。留下的下一条属于上一段，不能拿来跳过装入。 */
          const core = requireOrdinal(ordinal);
          if (core.state === CoreStateHalted && !sequenceBusy.has(ordinal)) {
            core.resumeCursor = null;
            core.svcDest = null;
          }
          await runSequence(ordinal, steps);
        } catch (error: unknown) {
          ok = false;
          message = error instanceof Error ? error.message : `${runtimePrefix} guest program failed`;
        }
        try {
          const registers = await readImage(ordinal);
          return { Ok: ok, Message: message, Registers: registers };
        } catch (error: unknown) {
          const imageMessage = error instanceof Error ? error.message : `${runtimePrefix} registers could not be read`;
          return {
            Ok: false,
            Message: message.length > 0 ? message : imageMessage,
            Registers: empty,
          };
        }
      }

      /**
       * 借一颗核心跑完沙盒客程序，再把原来的映像从第一条重新调度。
       * 沙盒不占住这颗核心。地址窗仍按装入时的核心号计算，跑完后空转程序自己重建栈。
       * 自检走 runGuest，不会把正在跑的固件打断。
       */
      export async function runBorrowed(
        ordinal: number,
        steps: readonly CpuInstruction[],
      ): Promise<{ readonly Ok: boolean; readonly Message: string; readonly Registers: readonly bigint[] }> {
        const empty = new Array<bigint>(RegisterCount).fill(0n);
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declaredCoreCount) {
          return { Ok: false, Message: `${runtimePrefix} no such core`, Registers: empty };
        }
        const core = requireOrdinal(ordinal);
        const shelf = core.installed;
        const shelfHertz = core.Hertz;
        let ok = true;
        let message = "";
        let registers: readonly bigint[] = empty;
        try {
          if (core.state === CoreStateRunning || sequenceBusy.has(ordinal)) {
            await preempt(ordinal, 9);
          }
          core.resumeCursor = null;
          core.stopKind = 0;
          core.svcDest = null;
          setHertz(ordinal, OfficialHertz);
          try {
            await runSequence(ordinal, steps);
          } catch (error: unknown) {
            ok = false;
            message = error instanceof Error ? error.message : `${runtimePrefix} guest program failed`;
          }
          try {
            registers = (await readImage(ordinal)).slice();
          } catch (error: unknown) {
            ok = false;
            const imageMessage = error instanceof Error ? error.message : `${runtimePrefix} registers could not be read`;
            if (message.length === 0) {
              message = imageMessage;
            }
          }
        } finally {
          const current = cores.get(ordinal);
          if (current !== undefined) {
            setHertz(ordinal, shelfHertz);
            if (shelf !== null && current.installed === shelf && !sequenceBusy.has(ordinal)) {
              current.resumeCursor = 0;
              current.stopKind = 1;
              current.svcDest = null;
              current.sliceQuota = 0;
              current.sliceLeft = 0;
              schedule(ordinal);
            }
          }
        }
        return { Ok: ok, Message: message, Registers: registers };
      }

      /**
       * 把整数放进目标核心的空保持位。
       * 保持位已有值时失败，不覆盖。来源核心也必须已挂载。
       */
      export function pass(fromOrdinal: number, toOrdinal: number, data: bigint): void {
        requireOrdinal(fromOrdinal);
        const target = requireOrdinal(toOrdinal);
        if (target.latch !== null) {
          fail("target latch is already full");
        }
        target.latch = data;
        target.passOrigin = requireOrdinal(fromOrdinal).boundOrigin;
        if (gateOrdinal !== null && toOrdinal === gateOrdinal) {
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, fromOrdinal, 70, 0);
          releaseGateWait();
        }
      }

      /** 取出并清空保持位。空的时候失败。 */
      export function take(ordinal: number): bigint {
        const core = requireOrdinal(ordinal);
        const value = core.latch;
        if (value === null) {
          fail("latch is empty");
        }
        core.latch = null;
        if (ordinal === gateOrdinal) wakeGateSenders();
        notifySched();
        return value;
      }
    }
  }
}
