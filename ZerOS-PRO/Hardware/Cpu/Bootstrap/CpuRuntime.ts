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
 * ZBIN candidates are validated before switching. Each ZCP3 task owns its mappings,
 * registers, entry snapshot and outstanding Wire request across context migration.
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
import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { clockReaderRevoked, clockReadView, readPublishedClock } from "../../Clock/Host/ClockReadPage";
import { ZerOS as ClockWindowRoot } from "../../Clock/Config/ClockWindow";
import { ZerOS as CoreRunStateRoot } from "../Enum/CoreRunState";
import { ZerOS as MetricKindRoot } from "../Enum/MetricKind";
import { ZerOS as HertzRoot } from "../Structure/Hertz";
import { ZerOS as OpcodeRoot } from "../../Motherboard/Enum/MemoryOpcode";
import { ZerOS as DirectionRoot } from "../../Motherboard/Enum/ChannelDirection";
import { type ZerOS as CommandResultRoot } from "../Structure/CpuCommandResult";
import { ZerOS as ImageContractRoot } from "../Native/ImageContract";
import { ZerOS as ZbinImageRoot } from "../Native/ZbinImage";
import { isWireStatus, zcp3ReadU64, zcp3U64Bytes, zcp3CheckSvcOverlap, zcp3TotalVectorBytes, zcp3WriteOutputBytes, zcp3ParseVectors, zcp3LocalReply, type Zcp3SvcVector } from "../Native/ServiceWire";
import { ZerOS as ZbinRuntimeRoot } from "../Native/ZbinRuntime";
import { ZerOS as Zcp3CoreRoot } from "../Native/Zcp3Core";
import { ZerOS as SmpLockRoot } from "../Native/SmpLockPage";
import { ZerOS as InputRingRoot } from "../../Input/Host/InputRingPage";
import { ZerOS as InputLayoutRoot } from "../../Input/Config/InputWireLayout";
import { ZerOS as SyncMemoryMailboxRoot } from "../../Motherboard/Host/SyncMemoryMailbox";
import { ZerOS as PreemptLatencyRoot } from "../Native/PreemptLatency";
import { ZerOS as CpuIrqRoot } from "./CpuIrq";
import { ZerOS as CoreBootRoot } from "../../Machine/ApBoot.cores.generated";
import { ZerOS as CoreMachineRoot } from "../../Machine/MachineLayout.cores.generated";
import { ZerOS as RamPagePoolRoot } from "../../Memory/Space/RamPagePool";
import { ZerOS as GpuConfigRoot } from "../../Gpu/Config/GpuConfig";
import { ZerOS as MailboxRoot } from "../../Motherboard/Host/Mailbox";
import { ZerOS as MetricPageRoot } from "../../Motherboard/Host/MetricPage";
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
      const CoreStopMessage = MailboxRoot.Hardware.Motherboard.MailMessage.CoreStop;
      const FaultMessage = MailboxRoot.Hardware.Motherboard.MailMessage.Fault;
      const FaultLogMessage = MailboxRoot.Hardware.Motherboard.MailMessage.FaultLog;
      const faultFromText = FaultRecordRoot.Hardware.Cpu.faultFromText;
      const rememberFault = DebugLogRoot.Hardware.Debug.rememberFault;
      const StopReasonHalted = StopReasonRoot.Hardware.Cpu.StopReasonHalted;
      const StopReasonYielded = StopReasonRoot.Hardware.Cpu.StopReasonYielded;
      const StopReasonWaiting = StopReasonRoot.Hardware.Cpu.StopReasonWaiting;
      const StopReasonFailed = StopReasonRoot.Hardware.Cpu.StopReasonFailed;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const traceNow = TracePageRoot.Hardware.Diagnostics.traceNow;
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
      const Zcp3MemoryAccessErrorClass = Zcp3CoreRoot.Hardware.Cpu.Zcp3MemoryAccessError;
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
      const CoreBootStackTopBytes = 49152n;
      const CoreIrqStackTopBytes = 65536n;
      const CoreCanaryReserveBytes = 131072n;
      /* SMP shared test page: one 4 KiB physical page at 139,264 B. */
      const SmpSharedPageBytes = 139264n;
      const SmpSharedPageEndBytes = SmpSharedPageBytes + 4096n;
      const MailboxSpanBytes = MailboxRoot.Hardware.Motherboard.MailboxSpanBytes;
      const Machine = MachineLayoutRoot.Hardware.Machine;
      const FrameEdgeMax = GpuConfigRoot.Hardware.Gpu.Config.FrameEdgeMax;
      const FramePixelMaxCount = GpuConfigRoot.Hardware.Gpu.Config.FramePixelMaxCount;
      const BringupLayout = BringupRoot.Hardware.Machine.BringupLayout;
      interface ApRuntimeRecord {
        cpu: number;
        state: "booting" | "online" | "failed";
        ack: boolean;
        nonce: bigint;
        recordBytes: bigint;
        kcpuBaseBytes: bigint;
        ackBytes: bigint;
        startedAt: number;
        status: number;
      }
      const apRuntimeRecords = new Map<number, ApRuntimeRecord>();
      const quarantinedCores = new Set<number>();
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
      const runtimePrefix = "[ZerOS.Hardware.Cpu.CpuRuntime]";
      /** 一次装入/附件与批量扫描最多处理这么多八位组；来自 MachineSpec 生成的有效映像预算。 */
      const InstallOctetLimit = Machine.ImageBudgetOctets;
      /** 供宿主 CPU 控制面与安装路径共用的有效 imageBytes 上限。 */
      export const ImageOctetLimit = InstallOctetLimit;
      /** 跨核心读取每次搬运的分块大小；不是资源长度上限，总长按实际读出动态拼接。 */
      const ReadChunkOctets = 4194304;

      interface Zcp3SvcPending {
        readonly envelopeAddress: bigint;
        readonly header: readonly bigint[];
        readonly inputs: readonly Zcp3SvcVector[];
        readonly outputs: readonly Zcp3SvcVector[];
        readonly replyAddress: bigint;
        mappingGeneration: bigint;
        phase: "new" | "waiting" | "ready";
        readyStatus: number;
        mirror?: { readonly address: bigint; readonly length: bigint; readonly cq: bigint; readonly output: bigint };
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
        /** 当前频率。挂上时是官方标定，之后可以改，但不能超出协议范围。 */
        Hertz: number;
        /** 这个核心已经完成的命令条数。失败的命令不计入。 */
        Executed: number;
        /** 节拍起点。改频率时重新记下，避免沿用旧间隔。 */
        paceOrigin: number;
        /** 从起点起已经排过的拍数。只记账，不再拿它换 setTimeout。 */
        paceIndex: number;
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
        /** 私有写入已经按槽换上，或已经清掉。参数是这次是否写上。 */
        cachePlanted: ((ok: boolean) => void) | null;
        /** Schedule 拉起装入序列后的那一次执行。宿主用它等程序停下来。 */
        started: Promise<void> | null;
        /** 下次从这里继续。空表示从第一条重新开始。 */
        resumeCursor: number | null;
        /** 0 已经结束，1 时间片或 yield 停住，2 在等系统调用回复。 */
        stopKind: number;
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
        zcp3StagedLibraries: ZbinRuntimeLibraryInput[];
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
      /** TVBR holds a 4 KiB aligned byte address; zero clears it. */
      const tvbrBases = new Map<number, bigint>();

      const LineBytes = BigInt(Machine.LineBytes);

      /** Only the lower machine bus and its generated layout use bit coordinates. */
      export function busByteAddress(bit: bigint): bigint {
        if (bit < 0n || bit > BigInt(Machine.LineBits) || (bit & 7n) !== 0n) throw new RangeError("invalid physical bit address");
        return bit / 8n;
      }

      function busBitAddress(address: bigint, bytes: bigint): bigint {
        if (address < 0n || bytes < 0n || address > LineBytes - bytes) {
          throw new Zcp3MemoryAccessErrorClass(Zcp3Status.Fault, "physical range exceeds memory line", address);
        }
        return address * 8n;
      }

      /** 这一份实现声明的核心数。挂载不得超过它。 */
      let declaredCoreCount = 0;

      /** 正在跑一段指令的核心。固件和客程序共用，避免两段同时写同一组寄存器。 */
      const sequenceBusy = new Set<number>();

      function countStandaloneCommand(ordinal: number): void {
        if (!sequenceBusy.has(ordinal)) requireOrdinal(ordinal).Executed += 1;
      }
      /**
       * 这一轮测量正在等哪颗核停在指令边界。
       * 装入、换人和自然退出也走抢占等待，那些不在集合里，就不记进耗时。
       */
      const preemptMeasuring = new Set<number>();
      /** 测量中的核心已经停在取指边界。自然走完或被卸下不会写进来。 */
      const preemptBoundary = new Set<number>();
      /**
       * 监督核写在核心 2 窗口偏移 49152 的八个八位组。
       * 0 还没发布，1 是后台，2 是前台。卸下核心时清回 0。
       */
      const coreRank = [0, 0, 0, 0, 0, 0, 0, 0];
      /** 连续执行 core 的次数。空转循环会一直涨，普通程序问一次编号就清零。 */
      const idleSpins = new Map<number, number>();
      /**
       * 这颗核心正停在 dwell 的墙钟上。
       * sequenceBusy 还在，但没有指令在跑。监督核不能把它当成客程序正在执行。
       */
      const dwelling = new Set<number>();
      /**
       * 30 Hz 的 core() 空转已经让出这一拍。
       * 程序还装着，核心也不拆。只是不再跟真正的指令抢这一条宿主线程。
       */
      const idleParked = new Set<number>();
      /** 空转或 dwell 在等「有真实工作了」。用微任务叫醒，避免在调用方栈上重入。 */
      const schedWaiters: (() => void)[] = [];
      /* FIFO admission to the supervisor's single latch. Keep the head entry
         until admission so a newly scheduled guest cannot overtake a woken one. */
      const gateLatchWaiters = new Map<number, () => void>();
      function wakeGateSender(): void {
        if (gateOrdinal !== null && cores.get(gateOrdinal)?.latch === null) {
          gateLatchWaiters.values().next().value?.();
        }
      }

      function interruptGateSender(ordinal: number): void {
        const wake = gateLatchWaiters.get(ordinal);
        if (wake === undefined) return;
        gateLatchWaiters.delete(ordinal);
        wake();
        wakeGateSender();
      }

      /**
       * 这颗核心正在执行的指令序列。
       * 只用来在停机时查出操作名。客程序读不到这张表。
       */
      /** 最近一次失败的指令编号和操作名。停机记录发出之后，上报还要再用一次。 */
      const notedFault = new Map<number, { readonly index: number; readonly op: string }>();
      /**
       * 自检结束前只有监督核的失败送出整机。
       * 打开之后，固件、沙盒和还没成为客核心的装入程序也送。客核心任务仍然只记日志。
       */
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
          return core.boundLength < 0n ? LineBytes : core.boundLength;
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
          return core.zcp3?.core.state().pc ?? 0n;
        }
        if (field === 15) {
          return core.zcp3 !== null ? 1n : 0n;
        }
        if (field === 16) {
          return core.zcp3Armed ? 1n : 0n;
        }
        if (field === 17) {
          return core.zcp3Svc !== null || (core.zcp3 !== null && core.zcp3.core.pendingPlatformCall !== null) ? 1n : 0n;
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
          const length = core.boundLength < 0n ? LineBytes : core.boundLength;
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
          Hertz: OfficialHertz,
          Executed: 0,
          paceOrigin: clockOrigin(),
          paceIndex: 0,
          span: null,
          spanReject: null,
          deposited: null,
          depositReject: null,
          dirtyDone: null,
          wiped: null,
          cachePlanted: null,
          started: null,
          resumeCursor: null,
          stopKind: 0,
          sliceQuota: 0,
          sliceLeft: 0,
          boundOrigin: 0n,
        passOrigin: 0n,
          boundLength: -1n,
          svcDest: null,
          guest: false,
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
          blockToken: null,
        };
        port.onmessage = (event: MessageEvent): void => {
          onCoreMessage(core, event.data as unknown, ordinal);
        };
        cores.set(ordinal, core);
        /* 卸下时标记已写成 0。不立刻写回的话，别的核心会把这颗新挂上的核心读成没有挂载。 */
        publishCpuQuery();
      }

      /** 主板强制卸载之后，这个编号立刻不可调度。 */
      export function dropCore(ordinal: number): void {
        const core = cores.get(ordinal);
        if (core === undefined) {
          return;
        }
        const reject = core.pendingReject ?? core.fillReject ?? core.spanReject ?? core.depositReject;
        const wake = core.preemptResolve;
        core.preemptResolve = null;
        core.preemptRequested = false;
        core.blockToken = null;
        clearZcp3Hold(core);
        cores.delete(ordinal);
        interruptGateSender(ordinal);
        if (gateOrdinal === ordinal) clearGate();
        sequenceBusy.delete(ordinal);
        preemptMeasuring.delete(ordinal);
        preemptBoundary.delete(ordinal);
        tvbrBases.delete(ordinal);
        apRuntimeRecords.delete(ordinal);
        forgetCoreMetric(ordinal);
        MetricPageRoot.Hardware.Motherboard.writeCoreMounted(ordinal, false);
        if (wake !== null) {
          wake();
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
        if (record["kind"] === "wiped") {
          const resolve = core.wiped;
          core.wiped = null;
          if (resolve !== null) {
            resolve();
          }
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
        countStandaloneCommand(ordinal);
        const isStore = record["isStore"] === true;
        const value = record["value"];
        resolve({
          IsStore: isStore,
          Value: typeof value === "bigint" ? value : 0n,
        });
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

      // ErrorPicture's fixed drawing vocabulary. No jumps, memory, service or program execution.
      const drawingOps = new Map<string, readonly string[]>([
        ["gpu.box", ["register", "parent", "x", "y", "width", "height", "fill"]],
        ["gpu.text", ["register", "parent", "x", "y", "width", "height"]],
        ["gpu.scale", ["node", "scale"]], ["gpu.paint", ["node", "foreground", "background"]],
        ["gpu.glyph", ["node", "code"]], ["gpu.compose", []], ["gpu.present", []],
      ]);

      export async function presentFaultFrame(lines: unknown): Promise<void> {
        if (showingFaultFrame || !Array.isArray(lines) || lines.length < 3
          || lines.at(-3) !== "gpu.compose" || lines.at(-2) !== "gpu.present" || lines.at(-1) !== "halt") {
          fail("fault picture unavailable");
        }
        const commands: Record<string, unknown>[] = [];
        for (const line of lines.slice(0, -1)) {
          if (typeof line !== "string") fail("invalid drawing");
          const literal = /^place r([0-7]), ([0-9]{1,10})$/u.exec(line);
          if (literal !== null) {
            commands.push({ kind: "place", register: Number(literal[1]), data: BigInt(literal[2] ?? "0") });
            continue;
          }
          const [name = "", ...args] = line.split(/,? /u);
          const fields = drawingOps.get(name);
          if (fields?.length !== args.length) fail("invalid drawing operation");
          const command: Record<string, unknown> = { kind: "gpu", gpuOp: name.slice(4) };
          fields.forEach((field, index) => {
            const arg = args[index] ?? "";
            if (!/^r[0-7]$/u.test(arg)) fail("invalid drawing register");
            command[field] = Number(arg.slice(1));
          });
          commands.push(command);
        }
        showingFaultFrame = true;
        try {
          await preempt(0, 8);
          clearInstalled(0);
          const ordinal = 0;
          schedule(ordinal);
          for (const command of commands) {
            if (command["kind"] === "gpu") await gpu(ordinal, command);
            else await beginCommand(ordinal, command);
          }
        } finally {
          showingFaultFrame = false;
          halt(0);
        }
      }

      /** 核心处于停止状态且没有在途取指。 */
      export function coreIsHalted(ordinal: number): boolean {
        const core = cores.get(ordinal);
        return core?.state === CoreStateHalted && !sequenceBusy.has(ordinal);
      }

      /** 字节地址写成 0x 十六进制。空指针保持空，不写成 0。 */
      function debugHex(value: bigint | null): string | null {
        if (value === null) {
          return null;
        }
        return `0x${value.toString(16)}`;
      }

      /** PC and register addresses use the installed byte address space. */
      export function debugCoreState(ordinal: number): Record<string, unknown> | null {
        const core = cores.get(ordinal);
        if (core === undefined) {
          return null;
        }
        const snapshot = core.zcp3?.core.state();
        return {
          state: core.state,
          stopKind: core.stopKind,
          sequenceBusy: sequenceBusy.has(ordinal),
          installed: snapshot !== undefined,
          waiting: core.zcp3Svc?.phase === "waiting" || (core.zcp3 !== null && core.zcp3.core.pendingPlatformCall !== null),
          svcDest: core.svcDest,
          resumeCursor: core.resumeCursor,
          guest: core.guest,
          executed: core.Executed,
          pc: debugHex(snapshot?.pc ?? null),
          dwelling: dwelling.has(ordinal),
          reg0: debugHex(snapshot?.registers[0] ?? null),
          reg1: debugHex(snapshot?.registers[1] ?? null),
        };
      }

      /**
       * 把这次失败收成记录并留在本线程。
       * 客核心只发日志，不发整机失败。自检没结束时，固件、沙盒和用户核也不发整机失败。
       * 返回 true 表示已经向主板发了整机失败。
       */
      function reportInstalledFault(ordinal: number, error: unknown): boolean {
        const message = error instanceof Error ? error.message : "the installed program failed";
        const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
        const noted = notedFault.get(ordinal);
        const snapshot = coreSnapshot(ordinal);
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
        const machine = !requireOrdinal(ordinal).guest;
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

      /** Resume only an armed ZCP3 installation. A blocked request retains its lease. */
      export function scheduleIrq(ordinal: number): boolean {
        const core = cores.get(ordinal);
        if (core === undefined || sequenceBusy.has(ordinal)) {
          return false;
        }
        if (core.state === CoreStateHalted && core.zcp3Armed && core.zcp3Svc === null) {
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
        /* 页上立刻改成正在跑。否则上一拍的「已停止」会留到下一次出核心访问，扫表会把刚拉起来的任务再停一次。 */
        publishCpuQuery();
        const zcp3Image = core.zcp3 !== null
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
      function coreSnapshot(ordinal: number): { Mode: string; Registers: readonly string[]; Pc: string; StackPointer: string; StackStart: string; StackEnd: string; StackBytes: string } | null {
        const core = cores.get(ordinal);
        if (core === undefined) {
          return null;
        }
        const state = core.zcp3?.core.state();
        if (state === undefined) return null;
        const stack = state.registers[63] ?? 0n;
        return {
          Mode: "zcp3",
          Registers: state.registers.map(value => "0x" + value.toString(16)),
          Pc: "0x" + state.pc.toString(16),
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
      function enrichStack(
        ordinal: number,
        reason: number,
        index: number,
        op: string,
        detail: string,
        at: number,
        snapshot: { Mode: string; Registers: readonly string[]; Pc: string; StackPointer: string; StackStart: string; StackEnd: string; StackBytes: string },
      ): void {
        try {
          const start = BigInt(snapshot.StackStart);
          const bytes = readZcp3Memory(ordinal, start, 128);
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
        const snapshot = coreSnapshot(ordinal);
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
          enrichStack(ordinal, reason, index, op, detail, at, snapshot);
        }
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
        for (const wake of gateLatchWaiters.values()) wake();
        gateLatchWaiters.clear();
      }

      function wakeGate(except: number): void {
        if (gateOrdinal === null || gateOrdinal === except) {
          return;
        }
        const gate = cores.get(gateOrdinal);
        if (gate === undefined) {
          return;
        }
        if (gate.zcp3 === null || !gate.zcp3Armed || gate.stopKind !== StopReasonYielded) {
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
        if (kind === 2) {
          // Keep the helper's read-cache invalidation without publishing a
          // fictitious halt/running pair for a single observable stop.
          forgetReads(ordinal);
          beginBlockedPace(ordinal);
          return;
        }
        halt(ordinal);
        wakeGate(ordinal);
        /* 让出/时间片/抢占的停点要交给监督核下一圈扫表换回（M2-(d)）。
           wakeGate 只叫醒已经停机的监督核；它还睡在 yieldTurn 或闩上时会整个漏掉，
           换回永远轮不到。releaseGateWait 粘一次唤醒，poke 把睡着的让出拉回来。 */
        if (kind === 1) {
          releaseGateWait();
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
        if (core.state !== CoreStateRunning) {
          core.state = CoreStateRunning;
          core.port.postMessage({ kind: "state", running: true });
        }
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

      function withinBound(ordinal: number, address: bigint, bytes: number): void {
        if (gateOrdinal === ordinal) {
          return;
        }
        const core = requireOrdinal(ordinal);
        if (core.boundLength < 0n) {
          return;
        }
        if (address >= SmpSharedPageBytes && address + BigInt(bytes) <= SmpSharedPageEndBytes) {
          return;
        }
        if (bytes < 1 || address < core.boundOrigin || address + BigInt(bytes) > core.boundOrigin + core.boundLength) {
          fail(`bound access is outside the window at ${address.toString()} window ${core.boundOrigin.toString()} length ${core.boundLength.toString()}`);
        }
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

      /** Wait for pending core span operations before diagnostic readback. */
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
          /* A previous span may still be completing. */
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

      interface SvcSpan {
        readonly Service: number;
        readonly Span: number;
      }

      /** 每颗核当前未回复的系统调用 span。 */
      const svcSpans = new Map<number, SvcSpan>();
      /** 每颗核当前打开的命令 span。 */
      const commandSpans = new Map<number, number>();
      /** 监督核已经从保持位取走、正在处理的 svc span。 */
      let gateSvcSpan = 0;
      /** 最近打开、还没被提示符关掉的命令 span。访存兜底挂到它下面。 */
      const activeCommand = 0;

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

      /** 监督核的保持位里已经有一条系统调用。这时不能让出，否则没人把它取走。 */
      export function nativeGatePending(): boolean {
        if (gateOrdinal === null) {
          return false;
        }
        return requireOrdinal(gateOrdinal).latch !== null;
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
      export function noteKeyRing(): void {
        keyRingFresh = true;
      }

      /** 固件正在画设置页。其它核让出，避免把每一帧拖到数秒。 */

      export function setFirmwareSetupHold(hold: boolean): void {
        if (hold) {
          pokeFirmwareYield();
        }
        releaseGateWait();
        pokeYield();
      }

      /** Host-only bridge: current gate/supervisor core ordinal (null before gate()). */
      export function supervisorOrdinal(): number | null {
        return gateOrdinal;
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

      export function pokeFirmwareYield(): void {
        notifySched();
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
        core.preemptRequested = true;
        return new Promise((resolve): void => {
          core.preemptResolve = resolve;
          /* The supervisor cannot take the next request while awaiting this
             core's stop. Recheck the boundary before svc without ever taking
             or overwriting another core's pending request. */
          interruptGateSender(target);
          if (core.zcp3System) releaseGateWait();
          else notifySched();
        });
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
       * schedule 只认让出，所以先标成让出再从留下的字节地址续跑。
       * 没有可续的程序，或调度没有拉起序列，返回 false。
       */
      function resumeAfterFetchPreempt(ordinal: number): boolean {
        const core = cores.get(ordinal);
        if (core === undefined || sequenceBusy.has(ordinal)) {
          return false;
        }
        if (!core.zcp3Armed || core.stopKind !== StopReasonYielded) return false;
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
       * 把一条命令交给执行中的核心，并等待它回答。
       * 送出之前先记下这一拍。不再按 Hz 把线程睡住，下一条指令马上交给核心。
       */
      function beginCommand(
        ordinal: number,
        message: Record<string, unknown>,
      ): Promise<CpuCommandResult> {
        const core = requireOrdinal(ordinal);
        /* 装入已经切断这颗核。不要再把命令送进工作者，否则旧固件的绘制会在换映像之后落地。 */
        if (core.state !== CoreStateRunning) {
          fail("core is not running");
        }
        if (core.pending !== null) {
          fail("core still has a command in flight");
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

      /** 与 withinBound 相同，但不抛出。越界的那一条留在批外面。 */

      function boundOk(ordinal: number, address: bigint, bytes: number): boolean {
        if (gateOrdinal === ordinal) {
          return true;
        }
        if (bytes >= 1 && address >= busByteAddress(SmpLockBaseBitBig) && address + BigInt(bytes) <= busByteAddress(SmpLockLimitBitBig)) {
          return true;
        }
        /* TrapCtl 是机器保留页，放在监督数据区之后、核心窗口之内。
           监督核的 timer 处理函数和宿主都必须能读写它，不能受客程序 bound 限制。 */
        if (ordinal === Machine.ResidentCore) {
          const trapLow = busByteAddress(BringupLayout.TrapCtlBaseBits);
          const trapHigh = trapLow + BringupLayout.TrapCtlTotalBytes;
          if (bytes >= 1 && address >= trapLow && address + BigInt(bytes) <= trapHigh) {
            return true;
          }
        }
        const core = requireOrdinal(ordinal);
        if (core.boundLength < 0n) {
          return true;
        }
        if (address >= SmpSharedPageBytes && address + BigInt(bytes) <= SmpSharedPageEndBytes) {
          return true;
        }
        if (bytes < 1 || address < core.boundOrigin || address + BigInt(bytes) > core.boundOrigin + core.boundLength) {
          return false;
        }
        return true;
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
        withinBound(ordinal, busByteAddress(address), Math.ceil(bits / 8));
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
          withinBound(ordinal, busByteAddress(address), Math.ceil(bits / 8));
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
        countStandaloneCommand(ordinal);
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

      /** 监督核先攒下的绘制。呈现时一次送出。打开字体面不进这队，它要回编号。 */
      const paintQueue = new Map<number, Record<string, unknown>[]>();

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
       * 值已经不在 工作者寄存器里，所以这条不经寄存器编号。客核心失败时命令不会送出。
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
          const dstAddress = asInt(a);
          const firstAddress = asInt(b);
          let secondAddress: number | null = null;
          let packed: number | null;
          if (numericOp === 44) {
            secondAddress = asInt(c);
            packed = asInt(d);
          } else {
            packed = asInt(c);
          }
          if (
            dstAddress === null || firstAddress === null || packed === null
            || dstAddress < 0 || firstAddress < 0
            || (numericOp === 44 && (secondAddress === null || secondAddress < 0))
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
          const outcomeBytes = numericOp === 44 ? byteLength : 4;
          // The board compares the encoded destination with computeDst. The
          // compute protocol carries bit addresses, including the source fields.
          const targetBit = busBitAddress(BigInt(dstAddress), BigInt(outcomeBytes));
          const firstBit = busBitAddress(BigInt(firstAddress), BigInt(byteLength));
          const secondBit = secondAddress === null ? null : busBitAddress(BigInt(secondAddress), BigInt(byteLength));
          const firstBytes = await nativeReadSpan(ordinal, BigInt(firstAddress), byteLength);
          if (firstBytes.length !== byteLength) {
            fail("compute input read was short");
          }
          let combined: Uint8Array;
          if (numericOp === 44) {
            const secondBytes = await nativeReadSpan(ordinal, BigInt(secondAddress ?? 0), byteLength);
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
          await gpu(ordinal, {
            kind: "gpu",
            gpuOp: "accel",
            resolved: true,
            register: 0,
            operation,
            a: platformIntBits(targetBit),
            b: platformIntBits(firstBit),
            c: secondBit === null ? c : platformIntBits(secondBit),
            d,
            bytes: combined,
            computeDst: Number(targetBit),
            computeBytes: outcomeBytes,
          });
          forgetReads(ordinal);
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
              || address < 0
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
            if (!Number.isSafeInteger(byteLength)) {
              fail("texture upload size is invalid");
            }
            bytes = await nativeReadSpan(ordinal, BigInt(address), byteLength);
            if (bytes.length !== byteLength) {
              fail("texture upload input read was short");
            }
          } else if (numericOp === 47) {
            const verticesAddress = asInt(a);
            const indicesAddress = asInt(b);
            const packed = asInt(c);
            const textureId = asInt(d);
            if (
              verticesAddress === null || indicesAddress === null || packed === null || textureId === null
              || verticesAddress < 0 || indicesAddress < 0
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
            const vertices = await nativeReadSpan(ordinal, BigInt(verticesAddress), vertexBytes);
            const indices = await nativeReadSpan(ordinal, BigInt(indicesAddress), indexBytes);
            if (vertices.length !== vertexBytes || indices.length !== indexBytes) {
              fail("triangle input read was short");
            }
            bytes = new Uint8Array(vertexBytes + indexBytes);
            bytes.set(vertices, 0);
            bytes.set(indices, vertexBytes);
          } else if (numericOp === 49) {
            const verticesAddress = asInt(a);
            const indicesAddress = asInt(b);
            const packed = asInt(c);
            const packedInstances = asInt(d);
            if (
              verticesAddress === null || indicesAddress === null || packed === null || packedInstances === null
              || verticesAddress < 0 || indicesAddress < 0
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
            const vertices = await nativeReadSpan(ordinal, BigInt(verticesAddress), vertexBytes);
            const indices = await nativeReadSpan(ordinal, BigInt(indicesAddress), indexBytes);
            const instances = await nativeReadSpan(
              ordinal,
              BigInt(indicesAddress) + BigInt(indexBytes),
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
        // Snapshot font input from the calling installation. This covers both
        // the physical mapping and private image/stack pointers without guessing.
        const staged = fontInput(operation, a, b, c);
        const bytes = staged === null ? null : await nativeReadSpan(ordinal, staged.address, staged.length);
        const queueablePaint = operation !== 29n && operation !== 38n && operation !== 39n && operation !== 40n;
        if ((ordinal === 0 || ordinal === Machine.ResidentCore) && queueablePaint) {
          queuePaint(ordinal, { gpuOp: "accel", operation: Number(operation), a, b, c, d, ...(bytes === null ? {} : { bytes }) });
          return 0n;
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
        if (bytes !== null) message["bytes"] = bytes;
        const result = await gpu(ordinal, message);
        return result.Value;
      }

      /** 读回借走的 工作者寄存器。不占一拍。 */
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

      export function readRegisters(ordinal: number): Promise<readonly bigint[]> {
        return readImage(ordinal);
      }

      /**
       * 在指定核心上跑完一段指令，把异常留在返回值里。
       * 不向主板发送引导故障。核心正忙时直接失败，不打断已经在跑的那段。
       */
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
          data: direction === 2n ? busBitAddress(data, 40n) : data,
        });
        return result.Value;
      }

      async function carryHost(
        ordinal: number,
        port: bigint,
        handle: bigint,
        offset: bigint,
        address: bigint,
        count: bigint,
      ): Promise<bigint> {

        if (count < 0n || count > 268435456n) {
          fail("carry length is out of range");
        }
        if (count > 0n) {
          withinBound(ordinal, address, Number(count));
        }
        const portNumber = nativeHostNumber(port);
        const handleNumber = nativeHostNumber(handle);
        const offsetNumber = nativeHostOffset(offset);
        if (portNumber === null || handleNumber === null || offsetNumber === null) {
          fail("fill command is incomplete");
        }
        const direct = nativeDirectHost(
          ordinal,
          { kind: "carry", port: portNumber, handle: handleNumber, offset: offsetNumber, address: busBitAddress(address, count), count: Number(count) },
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
          address: busBitAddress(address, count),
          count,
        });
        return result.Value;
      }

      async function offerHost(
        ordinal: number,
        port: bigint,
        request: bigint,
        length: bigint,
        reply: bigint,
        limit: bigint,
      ): Promise<bigint> {

        if (length < 0n || length > 268435456n || limit < 0n || limit > 268435456n) {
          fail("offer length is out of range");
        }
        if (length > 0n) {
          withinBound(ordinal, request, Number(length));
        }
        if (limit > 0n) {
          withinBound(ordinal, reply, Number(limit));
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
            request: busBitAddress(request, length),
            length: Number(length),
            reply: busBitAddress(reply, limit),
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
          request: busBitAddress(request, length),
          length,
          reply: busBitAddress(reply, limit),
          limit,
        });
        return result.Value;
      }

      async function fillHost(ordinal: number, port: bigint, address: bigint, count: bigint): Promise<bigint> {

        if (count < 0n || count > 268435456n) {
          fail("fill length is out of range");
        }
        if (count > 0n) {
          withinBound(ordinal, address, Number(count));
        }
        const portNumber = nativeHostNumber(port);
        if (portNumber === null) {
          fail("carry command is incomplete");
        }
        const direct = nativeDirectHost(
          ordinal,
          { kind: "fill", port: portNumber, address: busBitAddress(address, count), count: Number(count) },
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
          address: busBitAddress(address, count),
          count,
        });
        return result.Value;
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

      export async function nativeMap(ordinal: number, port: bigint, handle: bigint, length: bigint): Promise<bigint> {
        refuseGuest(ordinal, "mmap");
        const saved = await readRegisters(ordinal);
        try {
          await place(ordinal, 1, port);
          await place(ordinal, 2, handle);
          await place(ordinal, 3, length);
          await beginCommand(ordinal, { kind: "mmap", destination: 0, port: 1, handle: 2, length: 3 });
          const result = BigInt.asIntN(64, await borrowRegister(ordinal, 0));
          return result < 0n ? result : busByteAddress(result);
        } finally {
          await restoreBorrowed(ordinal, saved);
        }
      }

      export async function nativeUnmap(ordinal: number, address: bigint, length: bigint): Promise<void> {
        refuseGuest(ordinal, "munmap");
        const saved = await readRegisters(ordinal);
        try {
          await place(ordinal, 0, busBitAddress(address, length));
          await place(ordinal, 1, length);
          await beginCommand(ordinal, { kind: "munmap", address: 0, length: 1 });
        } finally {
          await restoreBorrowed(ordinal, saved);
        }
      }

      /** 按墙上的毫秒等。0 马上继续。这段等待标成 dwell，不算正在执行，别的真实消费者照常跑。 */
      export async function nativeDwell(ordinal: number, milliseconds: bigint): Promise<void> {
        if (milliseconds < 0n || milliseconds > 1000n) {
          fail("dwell is outside 0 to 1000");
        }
        countStandaloneCommand(ordinal);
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
        if (bytes.length > MailboxSpanBytes || !boundOk(ordinal, address, bytes.length)) {
          fail("native store is outside the window");
        }
        return writeSpan(ordinal, address, bytes);
      }

      /** Host-only test write to a supervisor-hold word; bypasses a guest bound. */
      export function debugWriteSpan(ordinal: number, address: bigint, bytes: Uint8Array): Promise<void> {
        return writeSpan(ordinal, address, bytes);
      }

      function installFail(text: string): never {
        fail(`install ${text}`);
      }

      const ProgramImageCacheEntries = 16;
      const ProgramImageCacheBytes = 8 * 1024 * 1024;
      const imageParseCache = createImageParseCache(ProgramImageCacheEntries, ProgramImageCacheBytes);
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

        const core = requireOrdinal(ordinal);
        if (core.zcp3System && core.zcp3 !== null) {
          try {
            core.zcp3.memory.writeRange(address, BigInt(bytes.length), bytes);
            return Promise.resolve();
          } catch (error: unknown) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
        if (core.span !== null || core.deposited !== null || core.pending !== null) {
          installFail("memory access failed");
        }
        return new Promise<void>((resolve, reject): void => {
          const direct = nativeDirectSpan(ordinal, { kind: "store-span", address: busBitAddress(address, BigInt(bytes.length)), bytes }, (record): void => {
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
          core.port.postMessage({ kind: "store-span", address: busBitAddress(address, BigInt(bytes.length)), bytes });
        });
      }

      /** 向正在执行的核心要一段八位组。核心先交自己写过的，其余再问主板。 */
      /** 原生映像没有解释器私有写缓存。CPU 线程直接问主板，省掉核心工作者的两次转发。 */
      let nativeMemoryPort: MessagePort | null = null;
      let nativeMemoryTag = 0;
      const nativeMemoryWaits = new Map<number, (record: Record<string, unknown>) => void>();

      export function bindNativeMemoryPort(port: MessagePort): void {
        if (nativeMemoryPort !== null && nativeMemoryPort !== port) unbindMachineMemoryBridge();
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
      let clockReader: BigInt64Array | null = null;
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
        machinePageViews.clear();
        machineLastPageId = -1;
        machineLastPageView = null;
        RamPagePoolRoot.Hardware.Memory.bindRamPageView(poolBuffer, directoryBuffer);
      }

      export function unbindMachineMemoryBridge(): void {
        clockReader = null;
        machineMemoryBridge = null;
      }

      export function bindMachineMemoryBridge(controlBuffer: SharedArrayBuffer, laneBuffer: SharedArrayBuffer,
        clockPage?: SharedArrayBuffer): void {
        clockReader = null;
        if (controlBuffer.byteLength < SyncMemoryControlBytes || laneBuffer.byteLength !== SyncMemoryLaneBytes) {
          machineMemoryBridge = null;
          return;
        }
        if (clockPage !== undefined && nativeMemoryPort !== null) clockReader = clockReadView(clockPage);
        machineMemoryBridge = {
          control: syncMemoryControlView(controlBuffer),
          words: syncMemoryWordView(controlBuffer),
          lane: new Uint8Array(laneBuffer),
        };
      }

      function machineMemoryFail(status: number, message: string, address: bigint): never {
        throw new Zcp3MemoryAccessErrorClass(status, message, busByteAddress(address));
      }

      function machineMemoryBridgeCall(
        kind: number,
        opcode: number,
        address: bigint,
        data: bigint,
        length: number,
        payload: Uint8Array | null = null,
      ): void {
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
        if (length !== 0n && (endBit > BigInt(Machine.RamBits)
          || (address < irqBusEnd && endBit > irqBusStart)
          || (machineSmpLockIntersects(address, endBit) && (address < SmpLockBaseBitBig || endBit > SmpLockLimitBitBig))
          || (machineInputRingIntersects(address, endBit) && (address < InputRingBaseBitBig || endBit > InputRingEndBitBig)))) {
          machineMemoryFail(Zcp3Status.Fault, "block transfer crosses a device boundary", address);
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
      const { baseBits: irqBusStart, endBits: irqBusEnd } = CpuIrqRoot.Hardware.Cpu.zirq1MmioSnapshot();
      const irqStart = Number(irqBusStart);
      const irqEnd = Number(irqBusEnd);

      function systemBitNumber(address: number, width: number): number {
        if (!Number.isSafeInteger(width) || width < 1 || width > 8
          || !Number.isSafeInteger(address) || address < 0 || address > Machine.LineBytes - width) {
          throw new RangeError("physical access exceeds memory line");
        }
        const bit = address * 8;
        const end = bit + width * 8;
        if (bit >= ClockBarStartBitNum && bit < ClockBarEndBitNum && clockReader !== null && clockReaderRevoked(clockReader)) {
          machineMemoryFail(Zcp3Status.Denied, "clock binding was revoked", BigInt(bit));
        }
        if ((bit < irqStart && end > irqStart) || (bit < irqEnd && end > irqEnd)
          || (bit < Machine.RamBits && end > Machine.RamBits)
          || (bit < InputRingBaseBitNum && end > InputRingBaseBitNum) || (bit < InputRingEndBitNum && end > InputRingEndBitNum)
          || (bit < SmpLockBaseBitNum && end > SmpLockBaseBitNum) || (bit < SmpLockLimitBitNum && end > SmpLockLimitBitNum)
          || (bit >= Machine.RamBits && width !== 1 && width !== 2 && width !== 4 && width !== 8)
          || (bit < ClockBarEndBitNum && end > ClockBarStartBitNum && (width !== 4 || address % 4 !== 0))) {
          machineMemoryFail(Zcp3Status.Fault, "invalid MMIO word", BigInt(bit));
        }
        return bit;
      }

      function readSystemWord(address: number, width: number): bigint {
        const bit = systemBitNumber(address, width);
        if (clockReader !== null && bit >= ClockBarStartBitNum && bit < ClockBarEndBitNum) {
          const word = readPublishedClock(clockReader, address - ClockBarBaseBytes, width);
          if (word !== null) return word;
        }
        if (bit >= irqStart && bit < irqEnd) {
          const result = zirq1MmioRead(BigInt(bit), width * 8);
          if (!result.ok) machineMemoryFail(Zcp3Status.Fault, result.code, BigInt(bit));
          return result.value;
        }
        return machinePhysicalReadWordNumber(bit, width);
      }

      // Board-observed words must reach settleOne even when RAM is directly mapped.
      function writeSystemWord(address: number, value: bigint, width: number): void {
        const offset = systemBitNumber(address, width);
        if (offset >= irqStart && offset < irqEnd) {
          const result = zirq1MmioWrite(BigInt(offset), width * 8, value);
          if (!result.ok) machineMemoryFail(Zcp3Status.Fault, result.code, BigInt(offset));
          return;
        }
        if (width === 8 && (address === 512 || address === 552 || address === 744 || address === 776 || address === 784
          || address === 792 || address === 912 || address === 1016)) {
          machineMemoryBridgeCall(SyncMemoryKind.WordWrite, machineMemoryOpcode(width, true), BigInt(offset), value, width);
          return;
        }
        machinePhysicalWriteWordNumber(offset, width, value);
      }

      function makeMachinePhysicalBridgeMapping(): Zcp3MemoryMapping {
        return {
          kind: "bridge",
          start: 0n,
          length: LineBytes,
          readable: true,
          writable: true,
          executable: false,
          label: "machine:physical",
          // The complete machine line fits in a safe JS integer. Zcp3Memory
          // checks mapping bounds before dispatch; both scalar paths agree.
          read: (offset: bigint, width: number): bigint => readSystemWord(Number(offset), width),
          write: (offset: bigint, value: bigint, width: number): void => {
            writeSystemWord(Number(offset), value, width);
          },
          readNumber: readSystemWord,
          writeNumber: writeSystemWord,
          readBytes: (offset: bigint, length: bigint): Uint8Array => readPhysicalBytes(offset, length),
          writeBytes: (offset: bigint, bytes: Uint8Array): void => {
            writePhysicalBytes(offset, bytes);
          },
          fillBytes: (offset: bigint, length: bigint, value: number): void => {
            machinePhysicalFillSpan(busBitAddress(offset, length), length, value);
          },
          compareBytes: (leftOffset: bigint, rightOffset: bigint, length: bigint): number | null => {
            return machinePhysicalCompareSpan(busBitAddress(leftOffset, length), busBitAddress(rightOffset, length), length);
          },
          moveBytes: (sourceOffset: bigint, destOffset: bigint, length: bigint): boolean => {
            return machinePhysicalMoveSpan(busBitAddress(sourceOffset, length), busBitAddress(destOffset, length), length);
          },
        };
      }

      function nativeDirectEligible(ordinal: number): boolean {
        if (nativeMemoryPort === null) {
          return false;
        }
        const core = cores.get(ordinal);
        if (core === undefined) {
          return false;
        }
        return core.zcp3System && core.zcp3 !== null;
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
        const core = requireOrdinal(ordinal);
        if (core.zcp3System && core.zcp3 !== null) {
          core.zcp3.memory.validateRange(address, BigInt(length), { read: true, allowDevice: false });
        } else if (address < 0n || address > LineBytes - BigInt(length)) {
          return Promise.reject(new RangeError("physical span exceeds memory line"));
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
            const part = await readSpanOnce(ordinal, address + BigInt(offset), take);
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

        const core = requireOrdinal(ordinal);
        if (core.zcp3System && core.zcp3 !== null) {
          try {
            return Promise.resolve(core.zcp3.memory.readRange(address, BigInt(length)));
          } catch (error: unknown) {
            return Promise.reject(error instanceof Error ? error : new Error(String(error)));
          }
        }
        if (core.span !== null || core.deposited !== null || core.pending !== null) {
          installFail("memory access failed");
        }
        return new Promise<Uint8Array>((resolve, reject): void => {
          const direct = nativeDirectSpan(ordinal, { kind: "load-span", address: busBitAddress(address, BigInt(length)), length }, (record): void => {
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
          core.port.postMessage({ kind: "span", address: busBitAddress(address, BigInt(length)), length });
        });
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
      const ContextSlotLimit = 65536;

      interface HeldContext {
        task?: Pick<MountedCore, "zcp3" | "zcp3Runtime" | "zcp3Armed" | "zcp3Svc" | "zcp3Fault" | "passOrigin">;
        filled: boolean;
        cursor: number | null;
        stopKind: number;
        sliceQuota: number;
        sliceLeft: number;
        svcDest: number | null;
        latch: bigint | null;
      }

      function emptyContext(): HeldContext {
        return {
          filled: false,
          cursor: null,
          stopKind: 0,
          sliceQuota: 0,
          sliceLeft: 0,
          svcDest: null,
          latch: null,
        };
      }

      const contextSlots = new Map<number, HeldContext>();

      /** 宿主改了共享内存，目标核的原生页缓存和解释器读缓存都要丢掉这一段。 */
      function forgetReads(ordinal: number): void {
        const core = cores.get(ordinal);
        if (core !== undefined) {
          core.port.postMessage({ kind: "forget-reads" });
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
        countStandaloneCommand(ordinal);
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
        countStandaloneCommand(ordinal);
      }

      /**
       * 取出本核心保持位。
       * 空的时候两个结果都是 0，不把空保持位当成失败。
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
            countStandaloneCommand(ordinal);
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
        countStandaloneCommand(ordinal);
        return { found, value };
      }

      export function nativeSchedule(ordinal: number, target: bigint): boolean {
        const to = coreOrdinal(target);
        if (to === null || !supervisor(ordinal)) {
          fail("schedule requires the supervisor");
        }
        const chosen = requireOrdinal(to);
        countStandaloneCommand(ordinal);
        if (sequenceBusy.has(to) || chosen.zcp3 === null || !chosen.zcp3Armed
          || (chosen.svcDest !== null && chosen.latch === null)) return false;
        schedule(to);
        return true;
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
          wakeGateSender();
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
        clearZcp3Hold(chosen);
        chosen.blockToken = null;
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
        tvbrBases.delete(to);
        countStandaloneCommand(ordinal);
      }

      /** 划定目标核心的可访问字节。目标不是自己时，先停在下一条边界。 */
      export async function nativeBound(ordinal: number, target: bigint, origin: bigint, length: bigint): Promise<void> {
        const to = coreOrdinal(target);
        if (to === null || !supervisor(ordinal)) {
          fail("bound requires the supervisor");
        }
        if (origin < 0n || length < 0n || origin > LineBytes - length) {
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
        countStandaloneCommand(ordinal);
      }

      /** 本核心下一轮最多执行这么多条。0 表示一直跑到停机。 */
      export function nativeSlice(ordinal: number, count: bigint): void {
        if (count < 0n || count > 0xffffffffn) {
          fail("slice is out of range");
        }
        const core = requireOrdinal(ordinal);
        core.sliceQuota = Number(count);
        core.sliceLeft = core.sliceQuota;
        countStandaloneCommand(ordinal);
      }

      /**
       * 查询一个座位。
       * 座位 1 在这条线程上回答。其它座位把三个整数放进暂存寄存器，走主板查询命令，再把结果取回来。
       */
      async function nativeQuerySlow(
        ordinal: number,
        seatNumber: number,
        fieldNumber: number,
        indexNumber: number,
      ): Promise<bigint> {
        if (seatNumber !== 1) {
          if (requireOrdinal(ordinal).guest) {
            countStandaloneCommand(ordinal);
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
        countStandaloneCommand(ordinal);
        return value;
      }

      export function nativeQuery(ordinal: number, seat: bigint, field: bigint, index: bigint): bigint | Promise<bigint> {
        const seatNumber = numberFromRegister(seat);
        const fieldNumber = numberFromRegister(field);
        if (seatNumber === 1 && fieldNumber >= 24 && fieldNumber <= 26) {
          const value = queryTaskMemory(ordinal, fieldNumber, index);
          countStandaloneCommand(ordinal);
          return value;
        }
        const indexNumber = numberFromRegister(index);
        if (requireOrdinal(ordinal).guest && !guestMayQuery(ordinal, seatNumber, fieldNumber, indexNumber)) {
          fail("privileged instruction");
        }
        if (seatNumber === 1 && fieldNumber === 20 && indexNumber === 0) {
          const value = queryCpu(20, 0);
          countStandaloneCommand(ordinal);
          return value;
        }
        if (seatNumber === 1 && fieldNumber === 21 && indexNumber === 0) {
          const value = queryCpu(21, 0);
          countStandaloneCommand(ordinal);
          return value;
        }
        if (seatNumber === 1 && ((fieldNumber >= 5 && fieldNumber <= 19) || (fieldNumber >= 21 && fieldNumber <= 23))) {
          const live = queryCpu(fieldNumber, indexNumber);
          countStandaloneCommand(ordinal);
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
          countStandaloneCommand(ordinal);
          return published.value;
        }
        return nativeQuerySlow(ordinal, seatNumber, fieldNumber, indexNumber);
      }

      /** 把调用方线性内存中的程序映像装到另一颗核心。成功后目标仍停止。 */
      export async function nativeInstallTestZbinImage(
        ordinal: number,
        target: bigint,
        octets: Uint8Array,
        bus?: Zcp3CoreRoot.Hardware.Cpu.Zcp3BridgeMemoryMapping,
      ): Promise<void> {
        const to = coreOrdinal(target);
        if (to === null || to === ordinal || !supervisor(ordinal)) {
          installFail("test image target");
        }
        const targetCore = cores.get(to);
        if (targetCore === undefined) {
          installFail("test image target");
        }
        const candidate = buildZbinInstallation(targetCore, to, octets, undefined, 0n, -1n, true, bus);
        await nativeRelease(ordinal, target);
        targetCore.blockToken = null;
        clearZcp3Hold(targetCore);
        targetCore.zcp3 = candidate.installation;
        targetCore.zcp3System = candidate.systemImage;
        targetCore.zcp3IrqEntry = candidate.irqEntry;
        targetCore.zcp3TrapStackTop = candidate.trapStackTop;
        targetCore.zcp3Runtime = candidate.runtime;
        targetCore.zcp3Armed = true;
        targetCore.zcp3Fault = null;
        targetCore.zcp3Svc = null;
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        targetCore.boundOrigin = 0n;
        targetCore.boundLength = -1n;
        targetCore.guest = false;
        targetCore.latch = null;
        countStandaloneCommand(ordinal);
      }

      /**
       * host AP record + KCPU-shaped startup block + nonce ack 探针。
       * 只允许 gate/BSP 调用；目标固定 core 3；成功后才返回 0。
       */
      /** 这些只给 gate。未建立 gate、或调用者不是 gate，一律失败。 */
      function requireGate(caller: number): void {
        if (gateOrdinal === null || caller !== gateOrdinal) {
          fail("operation requires the gate");
        }
      }

      /** host 真实 online 位图：gate 自己 + AP record online。 */
      export function onlineMask(caller: number): number {
        requireGate(caller);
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

      /** 按 core + record 启动一个 AP；KCPU 在该 core slot 顶部。 */
      /** 把 TVBR 基址和 timer 向量项（0x11）发布到 AP 的槽顶表。 */
      /** BSP 也需要的 ZIRQ 向量表。只写 0x20..0x3f，不碰 timer/IPI。 */
      async function publishCoreTvbr(cpu: number): Promise<void> {
        const base = busByteAddress(CoreApBoot.TvbrBaseBits(cpu));
        const writeEntry = async (vector: number, handler: bigint): Promise<void> => {
          if (handler === 0n) {
            return;
          }
          const entry = new Uint8Array(16);
          const view = new DataView(entry.buffer);
          view.setBigUint64(0, handler, true);
          /* bit0 K-only，bits1-2 = 1（每 CPU IRQ 栈）。 */
          view.setBigUint64(8, 3n, true);
          await writeSpan(cpu, base + BigInt(vector) * 16n, entry);
        };
        const zirqEntry = nativeZirqEntry(cpu);
        for (let vector = 0x20; vector <= 0x3f; vector += 1) {
          await writeEntry(vector, zirqEntry);
        }
        nativeTvbrSet(cpu, base);
      }

      /**
       * 启动已由 nativeInstallTestZbinImage 装入的 ZBIN AP/核心映像。
       * ZBIN 在 Zcp3Memory 只读映射中执行，平台启动帧/TVBR/窗口仍按同一 AP
       * 契约建立；正常 halt 且至少退休一条指令且无故障才算 online。
       */
      async function nativeApBootDirectZcp3(ordinal: number, cpu: number, core: MountedCore): Promise<number> {
        if (core.zcp3 === null) return -2;
        const kcpu = busByteAddress(CoreApBoot.KcpuBaseBits(cpu));
        const bound = busByteAddress(CoreApBoot.StartupWindowBaseBits(cpu));
        const length = busByteAddress(CoreApBoot.StartupWindowBits);
        const runtime: ApRuntimeRecord = {
          cpu, state: "booting", ack: false, nonce: 0n, recordBytes: 0n,
          kcpuBaseBytes: kcpu, ackBytes: busByteAddress(CoreApBoot.AckBits(cpu)), startedAt: performance.now(), status: 0,
        };
        apRuntimeRecords.set(cpu, runtime);
        const failAp = (result: number): number => {
          runtime.state = "failed";
          runtime.ack = false;
          runtime.status = result;
          return result;
        };
        try {
          const canaryBytes = kcpu + CoreCanaryReserveBytes - 8n;
          const canary = new Uint8Array(8);
          new DataView(canary.buffer).setBigUint64(0, 0x41504b43414e4152n, true);
          await writeSpan(cpu, canaryBytes, canary);
          await writeSpan(cpu, kcpu, new Uint8Array(512));
          const frame = new Uint8Array(0xE0);
          const view = new DataView(frame.buffer);
          view.setBigUint64(0x000, 0x5550434bn, true);
          view.setBigUint64(0x008, 1n, true);
          view.setBigUint64(0x010, BigInt(cpu), true);
          view.setBigUint64(0x020, busByteAddress(CoreApBoot.AckBits(cpu)), true);
          view.setBigUint64(0x028, kcpu + CoreBootStackTopBytes, true);
          view.setBigUint64(0x030, kcpu + CoreIrqStackTopBytes, true);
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
        return await nativeApBootDirectZcp3(ordinal, cpu, core);
      }

      /** M2a：从 AP/内核映像导出的 ZIRQ2 外部向量入口。 */
      export function nativeZirqEntry(ordinal: number): bigint {
        return cores.get(ordinal)?.zcp3IrqEntry ?? 0n;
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
          await writeSpan(cpu, base + BigInt(vector) * 16n, entry);
          return 0;
        } catch {
          return -5;
        }
      }

      /** 读某核 TVBR sysreg #0；未设置时为 0。 */
      export function nativeTvbrBase(ordinal: number): bigint {
        return tvbrBases.get(ordinal) ?? 0n;
      }

      /** TVBR holds a 4 KiB aligned byte address; zero clears it. */
      export function nativeTvbrSet(ordinal: number, base: bigint): number {
        if (base < 0n || base >= (1n << 32n) || base % 4096n !== 0n) {
          return -22;
        }
        if (base === 0n) {
          tvbrBases.delete(ordinal);
          return 0;
        }
        tvbrBases.set(ordinal, base);
        return 0;
      }

      export function nativeQuarantine(ordinal: number): void {
        quarantinedCores.add(ordinal);
        dropCore(ordinal);
      }

      export function nativeIsQuarantined(ordinal: number): boolean {
        return quarantinedCores.has(ordinal);
      }

      /** 把已停止核心抄进槽。目标和槽号是寄存器里的值。不改这颗核心。 */
      export async function nativeCapture(ordinal: number, target: bigint, slot: bigint): Promise<void> {
        await captureContext(ordinal, target, slot);
        countStandaloneCommand(ordinal);
      }

      /** 把槽放回已停止核心。放回后仍然停止，要另一次调度才继续。 */
      export async function nativeRestore(ordinal: number, target: bigint, slot: bigint): Promise<void> {
        await restoreContext(ordinal, target, slot);
        countStandaloneCommand(ordinal);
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
        countStandaloneCommand(ordinal);
      }

      function contextSlot(value: bigint): number | null {
        if (value < 0n || value >= BigInt(ContextSlotLimit)) {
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

      async function captureContext(caller: number, targetValue: bigint, slotValue: bigint): Promise<void> {
        if (!supervisor(caller)) {
          contextFail("capture", "requires the supervisor");
        }
        const target = coreOrdinal(targetValue);
        const slot = contextSlot(slotValue);
        if (target === null || target === caller || slot === null) {
          contextFail("capture", "target core is not halted");
        }
        if (contextSlots.has(slot)) contextFail("capture", "slot is occupied");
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
        if (targetCore.zcp3 !== null) {
          const task = guestTasks.get(targetCore.zcp3);
          if (task === undefined || !ownsTask(targetCore, task)) contextFail("capture", "not a bound user context");
          // Transfer sole ownership of the registers, private mappings and suspended svc.
          const held = emptyContext();
          const { zcp3, zcp3Runtime, zcp3Armed, zcp3Svc, zcp3Fault, passOrigin } = targetCore;
          held.task = { zcp3, zcp3Runtime, zcp3Armed, zcp3Svc, zcp3Fault, passOrigin };
          held.filled = true;
          held.cursor = targetCore.resumeCursor;
          held.stopKind = targetCore.stopKind;
          held.sliceQuota = targetCore.sliceQuota;
          held.sliceLeft = targetCore.sliceLeft;
          held.svcDest = targetCore.svcDest;
          held.latch = targetCore.latch;
          contextSlots.set(slot, held);
          clearZcp3Hold(targetCore);
          targetCore.latch = null;
          targetCore.svcDest = null;
          targetCore.resumeCursor = null;
          releaseGateWait();
          return;
        }
        contextFail("capture", "target has no ZBIN context");
      }

      async function restoreContext(caller: number, targetValue: bigint, slotValue: bigint): Promise<void> {
        if (!supervisor(caller)) {
          contextFail("restore", "requires the supervisor");
        }
        const slot = contextSlot(slotValue);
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
        const held = contextSlots.get(slot);
        if (held?.filled !== true) {
          contextFail("restore", "slot is empty");
        }
        if (held.task !== undefined) {
          const task = held.task.zcp3 === null ? undefined : guestTasks.get(held.task.zcp3);
          if (task === undefined || !ownsTask(targetCore, task)) contextFail("restore", "task window mismatch");
          targetCore.blockToken = null;
          clearZcp3Hold(targetCore);
          Object.assign(targetCore, held.task);
          targetCore.resumeCursor = held.cursor;
          targetCore.stopKind = held.stopKind;
          targetCore.sliceQuota = held.sliceQuota;
          targetCore.sliceLeft = held.sliceLeft;
          targetCore.svcDest = held.svcDest;
          targetCore.latch = held.latch;
          contextSlots.delete(slot);
          publishCpuQuery();
          releaseGateWait();
          return;
        }
        contextFail("restore", "slot has no ZBIN context");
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

      /** Consume the batch before any await or validation. A failed transaction
       * cannot leak a previous library, even if the next exec reuses this core. */
      async function loadTransaction(caller: number, operation: bigint, args: readonly bigint[]): Promise<bigint> {
        if (!supervisor(caller)) return -13n;
        const target = coreOrdinal(args[0] ?? -1n);
        if (target === null || target === caller) return -22n;
        const core = cores.get(target);
        if (core === undefined) return -22n;
        const batch = core.zcp3StagedLibraries;
        const empty: ZbinRuntimeLibraryInput[] = [];
        core.zcp3StagedLibraries = empty;
        const attach = operation === 42n;
        if (args.length !== (attach ? 5 : 3)) return -22n;
        const [, address = 0n, length = 0n, nameAt = 0n, nameBytes = 0n] = args;
        const physical = (base: bigint, size: bigint): boolean => base >= 0n && size > 0n
          && size <= BigInt(InstallOctetLimit) && base <= BigInt(Machine.RamBytes) - size;
        if (!physical(address, length) || (attach && !physical(nameAt, nameBytes))) return -22n;
        if (!installReady(core, target)) return -16n;
        const installed = core.zcp3;
        const origin = core.boundOrigin;
        const limit = core.boundLength;
        let octets: Uint8Array;
        let name = "";
        try {
          if (attach) {
            const raw = await readSpan(caller, nameAt, Number(nameBytes));
            if (raw.length !== Number(nameBytes)) return -14n;
            if (raw.some(byte => byte > 127)) return -22n;
            name = new TextDecoder().decode(raw);
            if (!ZbinImageRoot.Hardware.Cpu.isModuleName(name)) return -22n;
            if (batch.some(item => item.name === name)) return -17n;
            if (batch.length >= 256 || batch.reduce((sum, item) => sum + item.bytes.length, Number(length)) > InstallOctetLimit) return -12n;
          }
          octets = await readSpan(caller, address, Number(length));
        } catch (error: unknown) {
          return error instanceof RangeError ? -12n : -14n;
        }
        if (octets.length !== Number(length)) return -14n;
        if (core !== cores.get(target) || !installReady(core, target) || core.zcp3 !== installed
          || origin !== core.boundOrigin || limit !== core.boundLength || core.zcp3StagedLibraries !== empty) return -16n;
        const span = gateSvcSpan === 0 ? 0 : traceSpanBegin(TraceOp.Install, TraceLayer.Core, caller, gateSvcSpan, BigInt(target), length);
        try {
          if (attach) {
            const inspection = inspectImage(octets, { role: "any", cache: imageParseCache });
            if (inspection.kind !== 2) return -8n;
            core.zcp3StagedLibraries = [...batch, { name, bytes: octets.slice() }];
          } else {
            installZbinImage(caller, target, core, octets, batch);
          }
          return 0n;
        } catch (error: unknown) {
          return error instanceof RangeError ? -12n : -8n;
        } finally {
          if (span !== 0) traceSpanEnd(TraceOp.InstallEnd, TraceLayer.Core, caller, span, 0, 0);
        }
      }

      function installReady(core: MountedCore, target: number): boolean {
        return core.wiped === null && core.pending === null && !sequenceBusy.has(target);
      }

      /** Startup data and the image use disjoint byte ranges in the bound task. */
      const GuestZbinBaseOffsetBytes = BigInt(Machine.TaskImageOffsetBytes);
      const GuestEntryLimitBytes = BigInt(Machine.TaskEntryLimitBytes);
      // Per-address-space VA only. The supervisor accounts for live pages and
      // process limits; the loader's physical window still bounds the image.
      const GuestAnonymousStart = 0x1000000000n;
      const GuestAnonymousEnd = 0x2000000000n;
      const platformDouble = new DataView(new ArrayBuffer(8));

      function platformDoubleBits(value: number): bigint {
        platformDouble.setFloat64(0, value, true);
        return platformDouble.getBigUint64(0, true);
      }

      function platformIntBits(value: bigint): bigint {
        const integer = Number(BigInt.asIntN(64, value));
        if (!Number.isSafeInteger(integer)) {
          throw new Zcp3ExecError(Zcp3Status.Overflow, "platform integer exceeds binary64 exact range");
        }
        return platformDoubleBits(integer);
      }

      function fontInput(operation: bigint, a: bigint, b: bigint, c: bigint): { address: bigint; length: number } | null {
        if (operation !== 40n && operation !== 42n) return null;
        const decode = (bits: bigint): number => {
          platformDouble.setBigInt64(0, bits, true);
          return platformDouble.getFloat64(0, true);
        };
        const address = decode(a);
        const count = decode(b);
        const length = operation === 42n ? count * 4 : count;
        const ppem = decode(c);
        if (!Number.isSafeInteger(address) || address < 0 || !Number.isSafeInteger(count) || count < 0
          || !Number.isSafeInteger(length) || (operation === 40n && (count === 0 || !Number.isSafeInteger(ppem) || ppem < 1 || ppem > 256))) {
          fail("invalid font input");
        }
        return { address: BigInt(address), length };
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
        if ((ordinal !== 0 && ordinal !== Machine.ResidentCore) || !mounted.zcp3System || mounted.zcp3 !== installation
          || numericOp === 29 || numericOp === 38 || numericOp === 39 || numericOp === 40) return null;
        const input = fontInput(BigInt(numericOp), a, b, c);
        if (input !== null && input.length > ReadChunkOctets) return null;
        const bytes = input === null ? null : installation.memory.readRange(input.address, BigInt(input.length));
        queuePaint(ordinal, { gpuOp: "accel", operation: numericOp, a, b, c, d, ...(bytes === null ? {} : { bytes }) });
        return 0n;
      }

      function tryPlatformSync(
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
              `platform ${name} missing argument ${String(index)}`,
              address,
            );
          }
          return value;
        };
        const exactArgs = (count: number, name: string): void => {
          if (args.length !== count) {
            throw new Zcp3ExecError(
              Zcp3Status.Invalid,
              `platform ${name} expects ${String(count)} arguments, got ${String(args.length)}`,
              address,
            );
          }
        };
        try {
          if (group === 1n) {
            switch (operation) {
              case 1n:
                exactArgs(1, "os.schedule");
                return nativeSchedule(ordinal, arg(0, "os.schedule")) ? 0n : -16n;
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
                installation.memory.validateRange(pointer, 8n, { write: true, ramOnly: true });
                if (ordinal === gateOrdinal && mounted.latch === null) {
                  return null;
                }
                const taken = nativeTake(ordinal);
                installation.memory.writeRange(pointer, 8n, zcp3U64Bytes(taken.value));
                return taken.found;
              }
              case 7n: {
                exactArgs(3, "os.bound");
                const targetArg = arg(0, "os.bound");
                const origin = arg(1, "os.bound");
                const length = arg(2, "os.bound");
                const to = coreOrdinal(targetArg);
                if (to !== null && supervisor(ordinal)
                  && origin >= 0n && length >= 0n && origin <= LineBytes - length) {
                  const chosen = requireOrdinal(to);
                  if (to === ordinal || (chosen.state === CoreStateHalted && !sequenceBusy.has(to))) {
                    chosen.boundOrigin = origin;
                    chosen.boundLength = length;
                    markGuest(to);
                    return 0n;
                  }
                }
                return null;
              }
              case 8n:
                exactArgs(0, "os.gate");
                if (!nativeGate(ordinal)) {
                  throw new Zcp3ExecError(Zcp3Status.Denied, "gate already has a supervisor", address);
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
              case 31n:
                exactArgs(0, "os.onlineMask");
                return BigInt(onlineMask(ordinal));
              case 36n:
                exactArgs(0, "os.core");
                return BigInt(ordinal);
              case 39n:
                exactArgs(2, "os.hertz");
                nativeHertz(ordinal, arg(0, "os.hertz"), arg(1, "os.hertz"));
                return 0n;
              case 43n: {
                if (mounted.guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged platform shared lock operation", address);
                exactArgs(1, "os.smpLoad");
                const index = smpLockIndex(arg(0, "os.smpLoad"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                return Atomics.load(smpLockView(), index);
              }
              case 44n: {
                if (mounted.guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged platform shared lock operation", address);
                exactArgs(2, "os.smpStore");
                const index = smpLockIndex(arg(0, "os.smpStore"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                Atomics.store(smpLockView(), index, BigInt.asIntN(64, arg(1, "os.smpStore")));
                return 0n;
              }
              case 45n: {
                if (mounted.guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged platform shared lock operation", address);
                exactArgs(3, "os.smpCas");
                const index = smpLockIndex(arg(0, "os.smpCas"));
                if (index === null) throw new Zcp3ExecError(Zcp3Status.Invalid, "shared lock offset is invalid", address);
                const expected = BigInt.asIntN(64, arg(1, "os.smpCas"));
                const desired = BigInt.asIntN(64, arg(2, "os.smpCas"));
                const old = Atomics.compareExchange(smpLockView(), index, expected, desired);
                return old === expected ? 0n : 1n;
              }
              case 47n:
                exactArgs(3, "os.entry");
                return publishEntry(ordinal, arg(0, "os.entry"), arg(1, "os.entry"), arg(2, "os.entry"));
              case 48n:
                exactArgs(1, "os.request");
                return currentRequest(ordinal, arg(0, "os.request"));
              case 49n:
                exactArgs(5, "os.mapRange");
                return mapTaskRange(ordinal, arg(0, "os.mapRange"), arg(1, "os.mapRange"), arg(2, "os.mapRange"),
                  arg(3, "os.mapRange"), arg(4, "os.mapRange"));
              case 51n:
              case 52n:
              case 53n:
              case 54n:
              case 55n:
                return taskOperation(ordinal, operation, args);
              case 46n: {
                if (mounted.guest) throw new Zcp3ExecError(Zcp3Status.Denied, "privileged platform shared lock operation", address);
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
            if (seatNumber === 1 && fieldNumber >= 24 && fieldNumber <= 26) {
              return queryTaskMemory(ordinal, fieldNumber, arg(2, "query"));
            }
            const indexNumber = numberFromRegister(arg(2, "query"));
            if (mounted.guest && !guestMayQuery(ordinal, seatNumber, fieldNumber, indexNumber)) {
              fail("privileged instruction");
            }
            if (seatNumber === 1 && fieldNumber === 20 && indexNumber === 0) {
              const value = queryCpu(20, 0);
              return value;
            }
            if (seatNumber === 1 && fieldNumber === 21 && indexNumber === 0) {
              const value = queryCpu(21, 0);
              return value;
            }
            if (seatNumber === 1 && ((fieldNumber >= 5 && fieldNumber <= 19) || (fieldNumber >= 21 && fieldNumber <= 23))) {
              const value = queryCpu(fieldNumber, indexNumber);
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
              const a = platformIntBits(arg(0, "font.select"));
              const b = platformIntBits(arg(1, "font.select"));
              const c = platformIntBits(arg(2, "font.select"));
              const d = platformIntBits(0n);
              return zcp3QueuePaintSync(ordinal, mounted, installation, 41, a, b, c, d);
            }
            if (operation === 3n) {
              exactArgs(2, "font.draw");
              const a = platformIntBits(arg(0, "font.draw"));
              const b = platformIntBits(arg(1, "font.draw"));
              const c = platformIntBits(0n);
              const d = platformIntBits(0n);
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
                platformDoubleBits(red),
                platformDoubleBits(green),
                platformDoubleBits(blue),
                platformDoubleBits(opacity),
              );
              if (colored === null) return null;
              return zcp3QueuePaintSync(
                ordinal,
                mounted,
                installation,
                5,
                platformDoubleBits(1),
                platformDoubleBits(0),
                platformDoubleBits(0),
                platformDoubleBits(0),
              );
            }
            if (operation === 2n) {
              exactArgs(4, "ui.clip");
              const first = zcp3QueuePaintSync(
                ordinal,
                mounted,
                installation,
                23,
                platformIntBits(4n),
                platformIntBits(0n),
                platformIntBits(0n),
                platformIntBits(0n),
              );
              if (first === null) return null;
              queuePaint(ordinal, {
                gpuOp: "accel",
                operation: 2,
                a: platformIntBits(arg(0, "ui.clip")),
                b: platformIntBits(arg(1, "ui.clip")),
                c: platformIntBits(arg(2, "ui.clip")),
                d: platformIntBits(arg(3, "ui.clip")),
              });
              return 0n;
            }
            if (operation === 3n) {
              exactArgs(0, "ui.unclip");
              return zcp3QueuePaintSync(
                ordinal,
                mounted,
                installation,
                24,
                platformIntBits(4n),
                platformIntBits(0n),
                platformIntBits(0n),
                platformIntBits(0n),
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
          const message = error instanceof Error ? error.message : "platform service failed";
          const denied = message.includes("privileged") || message.includes("requires the supervisor");
          throw new Zcp3ExecError(denied ? Zcp3Status.Denied : Zcp3Status.Invalid, message, address);
        }
      }

      /** The core has validated and frozen the argument table before dispatch. */
      async function executePlatformAsync(
        ordinal: number,
        core: MountedCore,
        installation: ZbinRuntimeInstallation,
        pending: Zcp3CoreRoot.Hardware.Cpu.Zcp3PlatformCall,
      ): Promise<bigint> {
        const { address, group, operation, args } = pending;
        if (!core.zcp3System || core.guest || core.zcp3 !== installation || !installation.core.inSupervisorMode()
          || installation.core.pendingPlatformCall !== pending) {
          throw new Zcp3ExecError(Zcp3Status.Denied, "invalid platform owner", address);
        }
        const arg = (index: number, name: string): bigint => {
          const value = args[index];
          if (value === undefined) {
            throw new Zcp3ExecError(
              Zcp3Status.Invalid,
              `platform ${name} missing argument ${String(index)}`,
              address,
            );
          }
          return value;
        };
        const exactArgs = (count: number, name: string): void => {
          if (args.length !== count) {
            throw new Zcp3ExecError(
              Zcp3Status.Invalid,
              `platform ${name} expects ${String(count)} arguments, got ${String(args.length)}`,
              address,
            );
          }
        };
        try {
          if (group === 1n) {
            switch (operation) {
              case 6n: {
                exactArgs(1, "os.take");
                const pointer = arg(0, "os.take");
                installation.memory.validateRange(pointer, 8n, { write: true, ramOnly: true });
                // take() on the preceding request has already woken the head
                // sender; let its admission run before sampling an empty latch.
                if (ordinal === gateOrdinal && core.latch === null && gateLatchWaiters.size !== 0) await Promise.resolve();
                let taken = nativeTake(ordinal);
                if (taken.found === 0n && ordinal === gateOrdinal) {
                  await nativeWaitLatch(true);
                  taken = nativeTake(ordinal);
                }
                installation.memory.writeRange(pointer, 8n, zcp3U64Bytes(taken.value));
                return taken.found;
              }
              case 7n:
                exactArgs(3, "os.bound");
                await nativeBound(ordinal, arg(0, "os.bound"), arg(1, "os.bound"), arg(2, "os.bound"));
                return 0n;
              case 9n:
                exactArgs(1, "os.release");
                await nativeRelease(ordinal, arg(0, "os.release"));
                return 0n;
              case 50n: {
                exactArgs(4, "os.gpuQueue");
                if (ordinal !== gateOrdinal) return -13n;
                const [action, binding, address, bytes] = args;
                const result = nativeDirectHost(ordinal, { kind: "gpu-queue", action, binding, address, bytes }, "GPU queue unavailable");
                return result === null ? -19n : await result;
              }
              case 14n:
                exactArgs(1, "os.apBootDirect");
                return BigInt(await nativeApBootDirect(ordinal, numberFromRegister(arg(0, "os.apBootDirect"))));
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
              case 37n:
              case 42n:
                return await loadTransaction(ordinal, operation, args);
              case 40n:
                exactArgs(2, "os.capture");
                await nativeCapture(ordinal, arg(0, "os.capture"), arg(1, "os.capture"));
                return 0n;
              case 41n:
                exactArgs(2, "os.restore");
                await nativeRestore(ordinal, arg(0, "os.restore"), arg(1, "os.restore"));
                return 0n;
              default:
                throw new Zcp3ExecError(
                  Zcp3Status.Unsupported,
                  `platform OS operation ${operation.toString()} is not supported`,
                  address,
                );
            }
          }
          if (group === 2n) {
            if (operation !== 1n) {
              throw new Zcp3ExecError(
                Zcp3Status.Unsupported,
                `platform Query operation ${operation.toString()} is not supported`,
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
              return result;
            }
            if (operation === 2n) {
              exactArgs(0, "gpu.present");
              await presentHost(ordinal);
              return 0n;
            }
            throw new Zcp3ExecError(
              Zcp3Status.Unsupported,
              `platform GPU operation ${operation.toString()} is not supported`,
              address,
            );
          }
          if (group === 4n) {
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
                return result;
              }
              default:
                throw new Zcp3ExecError(
                  Zcp3Status.Unsupported,
                  `platform Port operation ${operation.toString()} is not supported`,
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
                platformIntBits(arg(0, "font.face")),
                platformIntBits(arg(1, "font.face")),
                platformIntBits(arg(2, "font.face")),
                platformIntBits(0n),
              );
            }
            if (operation === 2n) {
              exactArgs(3, "font.select");
              await accelHost(
                ordinal,
                41n,
                platformIntBits(arg(0, "font.select")),
                platformIntBits(arg(1, "font.select")),
                platformIntBits(arg(2, "font.select")),
                platformIntBits(0n),
              );
              return 0n;
            }
            if (operation === 3n) {
              exactArgs(2, "font.draw");
              await accelHost(
                ordinal,
                42n,
                platformIntBits(arg(0, "font.draw")),
                platformIntBits(arg(1, "font.draw")),
                platformIntBits(0n),
                platformIntBits(0n),
              );
              return 0n;
            }
            throw new Zcp3ExecError(
              Zcp3Status.Unsupported,
              `platform Font operation ${operation.toString()} is not supported`,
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
                platformDoubleBits(red),
                platformDoubleBits(green),
                platformDoubleBits(blue),
                platformDoubleBits(opacity),
              );
              await accelHost(
                ordinal,
                5n,
                platformDoubleBits(1),
                platformDoubleBits(0),
                platformDoubleBits(0),
                platformDoubleBits(0),
              );
              return 0n;
            }
            if (operation === 2n) {
              exactArgs(4, "ui.clip");
              await accelHost(
                ordinal,
                23n,
                platformIntBits(4n),
                platformIntBits(0n),
                platformIntBits(0n),
                platformIntBits(0n),
              );
              await accelHost(
                ordinal,
                2n,
                platformIntBits(arg(0, "ui.clip")),
                platformIntBits(arg(1, "ui.clip")),
                platformIntBits(arg(2, "ui.clip")),
                platformIntBits(arg(3, "ui.clip")),
              );
              return 0n;
            }
            if (operation === 3n) {
              exactArgs(0, "ui.unclip");
              await accelHost(
                ordinal,
                24n,
                platformIntBits(4n),
                platformIntBits(0n),
                platformIntBits(0n),
                platformIntBits(0n),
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
              `platform UI operation ${operation.toString()} is not supported`,
              address,
            );
          }
          throw new Zcp3ExecError(Zcp3Status.Unsupported, "platform group is not supported", address);
        } catch (error: unknown) {
          if (error instanceof Zcp3ExecError) {
            throw error;
          }
          if (error instanceof Zcp3MemoryAccessErrorClass) {
            throw new Zcp3ExecError(error.status, error.detail, error.address);
          }
          const message = error instanceof Error ? error.message : "platform service failed";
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
            return existing.readyStatus;
          }
          throw new Zcp3ExecError(Zcp3Status.Invalid, "svc already waits for a reply", address);
        }
        const words: bigint[] = [];
        for (let index = 0; index < 12; index += 1) {
          words.push(zcp3ReadU64(envelope, index * 8));
        }
        const replyAddress = words[11] ?? 0n;
        const inPointer = words[6] ?? 0n;
        const inCount = words[7] ?? 0n;
        const outPointer = words[8] ?? 0n;
        const outCount = words[9] ?? 0n;
        const inputs = zcp3ParseVectors(installation.memory, inPointer, inCount, false, address);
        const outputs = zcp3ParseVectors(installation.memory, outPointer, outCount, true, address);
        zcp3CheckSvcOverlap(address, replyAddress, inPointer, inCount, outPointer, outCount, inputs, outputs);
        const task = guestTasks.get(installation);
        if (task?.published !== true || gateOrdinal === null || gateOrdinal === ordinal || !ownsTask(mounted, task)) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Denied);
        }
        if ((words[3] ?? 0n) <= task.lastTag) {
          return zcp3LocalReply(installation, words, replyAddress, Zcp3Status.Invalid);
        }
        const pending: Zcp3SvcPending = {
          envelopeAddress: address,
          header: words,
          inputs,
          outputs,
          replyAddress,
          mappingGeneration: installation.memory.mappingGeneration,
          phase: "new",
          readyStatus: 0,
        };
        mounted.zcp3Svc = pending;
        return null;
      }

      function makeZcp3Platform(ordinal: number): Zcp3Platform {
        return {
          fence: (): void => undefined,
          platformCall: (group, operation, args, core, address): bigint | null => {
            const mounted = requireOrdinal(ordinal);
            const installation = mounted.zcp3;
            if (installation?.core !== core || !mounted.zcp3System || mounted.guest || !core.inSupervisorMode()) {
              throw new Zcp3ExecError(Zcp3Status.Denied, "platform requires a mounted supervisor", address);
            }
            if (mounted.zcp3Svc !== null || core.pendingPlatformCall !== null) {
              throw new Zcp3ExecError(Zcp3Status.Invalid, "platform call already pending", address);
            }
            return tryPlatformSync(ordinal, mounted, installation, address, group, operation, args);
          },
          svc: (envelope: Uint8Array, address: bigint, core: Zcp3CoreRoot.Hardware.Cpu.Zcp3Core): number | bigint | null => (
            handleZcp3SvcHook(cores.get(ordinal)?.zcp3?.core === core ? ordinal : ownerOfZcp3(core), envelope, address, core)
          ),
        };
      }

      function ownerOfZcp3(core: Zcp3CoreRoot.Hardware.Cpu.Zcp3Core): number {
        for (const [ordinal, mounted] of cores) if (mounted.zcp3?.core === core) return ordinal;
        throw new Error("unmounted ZCP3 context");
      }

      function clearZcp3Hold(core: MountedCore): void {
        const previous = core.zcp3;
        core.zcp3 = null;
        releaseSpace(previous);
        core.zcp3System = false;
        core.zcp3IrqEntry = null;
        core.zcp3TrapStackTop = 0n;
        core.zcp3Runtime = null;
        core.zcp3Armed = false;
        core.zcp3Fault = null;
        core.zcp3Svc = null;
        core.zcp3StagedLibraries = [];
      }

      interface GuestTask {
        readonly origin: bigint;
        readonly length: bigint;
        published: boolean;
        started: boolean;
        lastTag: bigint;
        entryAddress: bigint;
        stack: Zcp3SvcVector;
      }
      const guestTasks = new WeakMap<ZbinRuntimeInstallation, GuestTask>();
      const sharedPages = new Zcp3CoreRoot.Hardware.Cpu.Zcp3SharedPages();

      function releaseSpace(image: ZbinRuntimeInstallation | null): void {
        if (image === null || !guestTasks.has(image)) return;
        for (const context of taskContexts()) if (context.zcp3?.memory === image.memory) return;
        image.memory.dispose();
      }

      function ownsTask(core: MountedCore, task: GuestTask): boolean {
        return core.guest && core.boundOrigin === task.origin && core.boundLength === task.length;
      }

      // This selector alone admits a 33-bit slot encoding. Never publish task data on metric pages.
      function queryTaskMemory(caller: number, field: number, index: bigint): bigint {
        if (requireOrdinal(caller).guest) fail("privileged instruction");
        requireGate(caller);
        const slotBase = 1n << 32n;
        const slot = contextSlot(index - slotBase);
        const ordinal = coreOrdinal(index);
        const core = ordinal === null ? undefined : cores.get(ordinal);
        const held = slot === null ? undefined : contextSlots.get(slot);
        const image = held?.filled === true ? held.task?.zcp3 : core?.zcp3;
        if (image === undefined || image === null) return -1n;
        const task = guestTasks.get(image);
        if (task?.published !== true || (core !== undefined && !ownsTask(core, task))) return -1n;
        const usage = image.memory.memoryUsage(image.pageBytes, task.origin, task.length);
        return field === 24 ? usage.residentBytes : field === 25 ? usage.sharedBytes : usage.virtualBytes;
      }

      type TaskContext = Pick<MountedCore, "zcp3" | "zcp3Svc">;
      function* taskContexts(): Generator<TaskContext> {
        for (const core of cores.values()) if (core.zcp3 !== null && guestTasks.has(core.zcp3)) yield core;
        for (const held of contextSlots.values()) if (held.task !== undefined) yield held.task;
      }

      function wireLeases(pending: Zcp3SvcPending): Zcp3SvcVector[] {
        return [
          { address: pending.envelopeAddress, length: 96n },
          { address: pending.replyAddress, length: 64n },
          { address: pending.header[6] ?? 0n, length: BigInt(pending.inputs.length * 16) },
          { address: pending.header[8] ?? 0n, length: BigInt(pending.outputs.length * 16) },
          ...pending.inputs, ...pending.outputs,
        ];
      }

      function overlaps(leases: readonly Zcp3SvcVector[], start: bigint, length: bigint): boolean {
        return leases.some(v => v.length > 0n && start < v.address + v.length && v.address < start + length);
      }

      function taskLeases(image: ZbinRuntimeInstallation, stacks: boolean): Zcp3SvcVector[] {
        const result: Zcp3SvcVector[] = [];
        for (const context of taskContexts()) {
          if (context.zcp3?.memory !== image.memory) continue;
          const task = guestTasks.get(context.zcp3);
          if (stacks && task !== undefined) result.push(task.stack);
          if (context.zcp3Svc !== null) result.push(...wireLeases(context.zcp3Svc));
        }
        return result;
      }

      // Changes have been checked against every outstanding lease in this space.
      // Never revalidate a lease that was stale before this transaction.
      function refreshLeases(image: ZbinRuntimeInstallation, prior: bigint): void {
        for (const context of taskContexts()) {
          if (context.zcp3?.memory === image.memory && context.zcp3Svc?.mappingGeneration === prior) {
            context.zcp3Svc.mappingGeneration = image.memory.mappingGeneration;
          }
        }
      }

      function readPhysicalBytes(address: bigint, length: bigint): Uint8Array {
        return machinePhysicalReadSpan(busBitAddress(address, length), length);
      }

      function writePhysicalBytes(address: bigint, bytes: Uint8Array): void {
        machinePhysicalWriteSpan(busBitAddress(address, BigInt(bytes.length)), bytes);
      }

      function ordinaryRam(address: bigint, bytes: bigint): boolean {
        if (address < 4096n || bytes < 1n || address > BigInt(Machine.RamBytes) - bytes) return false;
        const start = busBitAddress(address, bytes);
        const end = start + bytes * 8n;
        return !machineInputRingIntersects(start, end) && !machineSmpLockIntersects(start, end)
          && !(start < irqBusEnd && end > irqBusStart)
          && !(start < BigInt(Machine.MapArenaEndBits) && end > BigInt(Machine.MapArenaOriginBits));
      }

      function transferTask(image: ZbinRuntimeInstallation, action: bigint, address: bigint, physical: bigint, bytes: bigint): bigint {
        if (action < 1n || action > 6n || bytes <= 0n) return -22n;
        const digestRequest = action === 5n || action === 6n;
        if (action === 6n && (address !== 0n || bytes !== 32n)) return -22n;
        if (digestRequest) {
          if (bytes > 4194304n) return -22n;
          if (address < 0n || address > (1n << 63n) - bytes || physical < 0n || physical > (1n << 63n) - 32n
            || (physical + 32n) * 8n > BigInt(Machine.TaskPoolOriginBits)) return -14n;
          if (action === 5n && image.memory.hasSharedRange(address, bytes)) return -13n;
        }
        if (action === 3n && (bytes !== 8n || (address & 7n) !== 0n)) return -22n;
        const physicalBytes = digestRequest ? 32n : action === 4n ? 24n : bytes;
        if (!ordinaryRam(physical, physicalBytes)) return -14n;
        if (action === 4n && overlaps(taskLeases(image, true), address, bytes)) return -16n;
        for (const context of taskContexts()) {
          if (digestRequest && context.zcp3 !== null) {
            const owner = guestTasks.get(context.zcp3);
            if (owner !== undefined && physical < owner.origin + owner.length && owner.origin < physical + 32n) return -16n;
          }
          const pending = context.zcp3Svc;
          if (pending === null || context.zcp3 === null) continue;
          const leases = wireLeases(pending);
          const peer = context.zcp3.memory;
          if (action !== 6n && leases.some(v => image.memory.aliases(address, bytes, peer, v.address, v.length))) return -16n;
          if (overlaps(pending.mirror === undefined ? leases : [pending.mirror], physical, physicalBytes)) return -16n;
        }
        if (action === 4n) {
          const desc = readPhysicalBytes(physical, physicalBytes);
          const prior = image.memory.mappingGeneration;
          const result = image.memory.shareAnonymous(sharedPages, address, bytes, zcp3ReadU64(desc, 0),
            zcp3ReadU64(desc, 8), zcp3ReadU64(desc, 16), image.pageBytes);
          if (result > 0n) refreshLeases(image, prior);
          return result;
        }
        if (action !== 6n) image.memory.validateRange(address, bytes, { ramOnly: true, read: action !== 2n, write: action === 2n });
        if (digestRequest) {
          // Synchronous snapshot and digest: no yield from currentRequest through the single RAM write.
          const digest = action === 6n ? ZbinRuntimeRoot.Hardware.Cpu.measureInstallation(image)
            : ImageContractRoot.Hardware.Cpu.sha256Bytes(image.memory.readRange(address, bytes));
          if (digest === null) return -116n;
          writePhysicalBytes(physical, digest);
          return 32n;
        }
        if (action === 2n) {
          image.memory.writeRange(address, bytes, readPhysicalBytes(physical, bytes));
        } else {
          // All virtual cores execute on this worker; no yield between validation and the aligned read.
          const data = action === 3n ? zcp3U64Bytes(image.memory.loadWord(address, 8)) : image.memory.readRange(address, bytes);
          writePhysicalBytes(physical, data);
        }
        return bytes;
      }

      let nextTaskContext = 2n;
      function branchTask(parent: ZbinRuntimeInstallation, pending: Zcp3SvcPending, slotValue: bigint,
        entry: bigint, stack: bigint, argument: bigint): bigint {
        const task = guestTasks.get(parent);
        const slot = contextSlot(slotValue);
        if (slot === null || task === undefined || !task.published || parent.plan.role !== "exec") return -22n;
        if (contextSlots.has(slot)) return -16n;
        const fork = entry === 0n && stack === 0n && argument === 0n;
        let stackRange = task.stack;
        if (fork) {
          if (zcp3TotalVectorBytes(pending.outputs) < 8n) return -22n;
          if (parent.memory.hasSharedRange(pending.replyAddress, 64n)
            || pending.outputs.some(v => parent.memory.hasSharedRange(v.address, v.length))) return -16n;
        } else {
          if (entry === 0n || (entry & 15n) !== 0n || stack < 32n || (stack & 15n) !== 0n) return -22n;
          parent.memory.validateExecutableTarget(entry);
          const writable = parent.memory.describeMappings().find(m => m.kind === "ram" && m.writable && m.readable
            && m.start <= stack - 32n && m.start + m.length >= stack);
          if (writable === undefined) return -14n;
          stackRange = { address: writable.start, length: stack - writable.start };
          if (parent.memory.hasSharedRange(stackRange.address, stackRange.length)
            || overlaps(taskLeases(parent, true), stackRange.address, stackRange.length)) return -16n;
        }
        const memory = fork ? parent.memory.forkMemory() : parent.memory;
        try {
          const core = parent.core.branchUser(memory, nextTaskContext++, entry, stack, argument);
          return publishBranch(parent, task, pending, slot, core, fork, stackRange, stack);
        } catch (error: unknown) {
          if (fork) memory.dispose();
          throw error;
        }
      }

      function publishBranch(parent: ZbinRuntimeInstallation, task: GuestTask, pending: Zcp3SvcPending, slot: number,
        core: ZbinRuntimeInstallation["core"], fork: boolean, stackRange: Zcp3SvcVector, stack: bigint): bigint {
        const memory = core.memory;
        const child: ZbinRuntimeInstallation = {
          ...parent, memory, core,
          readMemory: (where, length): Uint8Array => memory.snapshotRam(where, length),
          wordAt: (where): bigint => memory.loadWord(where, 8),
          runSlice: (steps, hooks): Zcp3RunResult => core.runSlice(steps, hooks),
        };
        // Keep the runtime's live module getters bound to the new installation.
        for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(parent))) {
          if (descriptor.get !== undefined) Object.defineProperty(child, key, descriptor);
        }
        const held = emptyContext();
        held.task = { zcp3: child, zcp3Runtime: null, zcp3Armed: true, zcp3Svc: null, zcp3Fault: null, passOrigin: 0n };
        held.filled = true;
        guestTasks.set(child, { ...task, lastTag: fork ? task.lastTag : 0n, stack: stackRange });
        if (fork) {
          ZbinRuntimeRoot.Hardware.Cpu.inheritModules(parent, child);
          zcp3WriteOutputBytes(child, pending.outputs, new Uint8Array(8));
          zcp3LocalReply(child, pending.header, pending.replyAddress, Zcp3Status.Ok, 8n);
        } else {
          const thread = new Uint8Array(16);
          thread.set(zcp3U64Bytes(task.entryAddress));
          memory.writeRange(stack - 16n, 16n, thread);
        }
        contextSlots.set(slot, held);
        return 0n;
      }

      function taskOperation(caller: number, operation: bigint, args: readonly bigint[]): bigint {
        if (caller !== gateOrdinal) return -13n;
        if (operation === 53n) {
          const slot = contextSlot(args[0] ?? -1n);
          if (args.length !== 1 || slot === null) return -22n;
          const image = contextSlots.get(slot)?.task?.zcp3;
          if (image === undefined || image === null || !contextSlots.delete(slot)) return -116n;
          releaseSpace(image);
          return 0n;
        }
        const [target = -1n, first = 0n, second = 0n, third = 0n, fourth = 0n] = args;
        const to = coreOrdinal(target);
        if (to === null || to === caller) return -22n;
        const mounted = cores.get(to);
        if (mounted === undefined) return -116n;
        const dependencies = mounted.zcp3StagedLibraries;
        if (operation === 54n) mounted.zcp3StagedLibraries = [];
        if (args.length !== (operation === 55n ? 4 : 5)) return -22n;
        const image = mounted.zcp3;
        const pending = mounted.zcp3Svc;
        if (image === null || pending?.mappingGeneration !== image.memory.mappingGeneration
          || currentRequest(caller, target) === 0n || sequenceBusy.has(to)) return -116n;
        if (operation === 51n && (first === 5n || first === 6n)) {
          const task = guestTasks.get(image);
          if (requireOrdinal(caller).guest || task?.published !== true) return -13n;
          // Direct requests have a checked physical lease for each span;
          // only out-of-window or overlapping vectors require a packed mirror.
          if (pending.mirror === undefined && !wireLeases(pending).every(v => directWireSpan(task, v))) return -13n;
        }
        try {
          if (operation === 51n) return transferTask(image, first, second, third, fourth);
          if (operation === 52n) return branchTask(image, pending, first, second, third, fourth);
          const nameAt = operation === 54n ? third : second;
          const size = operation === 54n ? fourth : third;
          if (size > BigInt(InstallOctetLimit) || !ordinaryRam(nameAt, size)) return -14n;
          const raw = readPhysicalBytes(nameAt, size);
          let name: string;
          try { name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw); } catch { return -22n; }
          if (operation === 55n) return ZbinRuntimeRoot.Hardware.Cpu.moduleSymbol(image, first, name);
          if (!ZbinImageRoot.Hardware.Cpu.isModuleName(name)) return -22n;
          if (second > BigInt(InstallOctetLimit) || !ordinaryRam(first, second)) return -14n;
          const result = ZbinRuntimeRoot.Hardware.Cpu.appendModule(image, name,
            readPhysicalBytes(first, second), dependencies, taskLeases(image, true));
          if (result > 0n) refreshLeases(image, pending.mappingGeneration);
          return result;
        } catch (error: unknown) {
          return error instanceof RangeError ? -12n : -14n;
        }
      }

      function publishEntry(caller: number, target: bigint, address: bigint, bytes: bigint): bigint {
        const to = coreOrdinal(target);
        if (caller !== gateOrdinal || to === null || to === caller) return -1n;
        const core = cores.get(to);
        if (core === undefined) return -1n;
        const image = core.zcp3;
        if (image === null || !core.zcp3Armed || core.state !== CoreStateHalted || sequenceBusy.has(to)) return -1n;
        const task = guestTasks.get(image);
        if (task === undefined || task.started || task.published || !ownsTask(core, task)) return -1n;
        const base = task.origin;
        if (address === 0n || (address & 7n) !== 0n || bytes < 40n || address < base
          || bytes > base + GuestEntryLimitBytes - address || bytes > base + task.length - address) return -1n;
        try {
          const block = readPhysicalBytes(address, bytes);
          image.memory.mapReadOnlySnapshot(address, block, "guest:entry");
          image.core.setRegister(1, address);
          task.entryAddress = address;
          task.published = true;
          return 0n;
        } catch {
          return -1n;
        }
      }

      function currentRequest(caller: number, target: bigint): bigint {
        const to = coreOrdinal(target);
        if (caller !== gateOrdinal || to === null || to === caller) return 0n;
        const core = cores.get(to);
        if (core === undefined) return 0n;
        const request = core.zcp3Svc;
        const task = core.zcp3 === null ? undefined : guestTasks.get(core.zcp3);
        return task !== undefined && ownsTask(core, task) && core.latch === null && request !== null && request.phase === "waiting"
          ? request.mirror?.address ?? request.envelopeAddress : 0n;
      }

      function mapTaskRange(caller: number, target: bigint, action: bigint, address: bigint, bytes: bigint, rights: bigint): bigint {
        if (currentRequest(caller, target) === 0n) return -13n;
        const core = requireOrdinal(Number(target));
        const image = core.zcp3;
        const pending = core.zcp3Svc;
        if (image === null || pending?.mappingGeneration !== image.memory.mappingGeneration) return -116n;
        const leases = taskLeases(image, true);
        // Even an otherwise empty machine cannot back a single larger request.
        if (action === 2n && bytes > BigInt(Machine.RamBytes)) return -12n;
        const result = image.memory.anonymousRange(action, address, bytes, rights,
          GuestAnonymousStart, GuestAnonymousEnd, image.pageBytes, leases);
        if (result >= 0n) refreshLeases(image, pending.mappingGeneration);
        return result;
      }

      function directWireSpan(task: GuestTask, item: Zcp3SvcVector): boolean {
        return item.length === 0n || (item.address >= task.origin + GuestEntryLimitBytes
          && item.address <= task.origin + task.length - item.length && ordinaryRam(item.address, item.length));
      }

      // Guest RAM is private to the installation. Mirror only validated data and
      // control spans into the task's physical window before notifying the gate.
      function publishRequest(image: ZbinRuntimeInstallation, task: GuestTask, pending: Zcp3SvcPending): boolean {
        const busy: Zcp3SvcVector[] = [];
        for (const context of taskContexts()) {
          const other = context.zcp3Svc;
          if (other === null || other === pending || other.phase !== "waiting") continue;
          if (other.mirror !== undefined) busy.push(other.mirror);
          else busy.push(...wireLeases(other));
        }
        // The entire entry reservation remains private even when a guest uses
        // its read-only startup data as input. Never publish physical grants there.
        const mirrorFloor = task.origin + GuestEntryLimitBytes;
        const end = task.origin + task.length;
        const direct = wireLeases(pending).every(item => directWireSpan(task, item)
          && (item.length === 0n || !overlaps(busy, item.address, item.length)));
        if (direct) {
          // A sibling may have changed the SQ or vector tables while the gate
          // was occupied. Publish only the control words validated at svc.
          const publishWords = (address: bigint, words: readonly bigint[]): void => {
            if (words.length === 0) return;
            const view = new DataView(new ArrayBuffer(words.length * 8));
            words.forEach((word, i) => { view.setBigUint64(i * 8, word, true); });
            writePhysicalBytes(address, new Uint8Array(view.buffer));
          };
          for (const input of pending.inputs) writePhysicalBytes(input.address, image.memory.readRange(input.address, input.length));
          publishWords(pending.header[6] ?? 0n, pending.inputs.flatMap(v => [v.address, v.length]));
          publishWords(pending.header[8] ?? 0n, pending.outputs.flatMap(v => [v.address, v.length]));
          writePhysicalBytes(pending.replyAddress, new Uint8Array(64));
          publishWords(pending.envelopeAddress, pending.header);
          return true;
        }
        // High anonymous pointers and concurrent fork requests need a private
        // physical copy. Keep virtual leases for map/transfer and completion.
        const inputTable = 160;
        const outputTable = inputTable + pending.inputs.length * 16;
        const data = outputTable + pending.outputs.length * 16;
        const output = data + Number(zcp3TotalVectorBytes(pending.inputs));
        const length = BigInt(output) + zcp3TotalVectorBytes(pending.outputs);
        let start = (mirrorFloor + 7n) & ~7n;
        for (const item of busy.sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0)) {
          if (item.length === 0n) continue;
          if (item.address >= start + length) break;
          if (item.address + item.length > start) start = (item.address + item.length + 7n) & ~7n;
        }
        if (start > end - length || !ordinaryRam(start, length)) return false;
        const snapshot = new Uint8Array(Number(length));
        const view = new DataView(snapshot.buffer);
        pending.header.forEach((word, index) => { view.setBigUint64(index * 8, word, true); });
        const table = (items: readonly Zcp3SvcVector[], offset: number, field: number, cursor: number, copy: boolean): void => {
          if (items.length !== 0) view.setBigUint64(field, start + BigInt(offset), true);
          for (const item of items) {
            view.setBigUint64(offset, start + BigInt(cursor), true);
            view.setBigUint64(offset + 8, item.length, true);
            if (copy) snapshot.set(image.memory.readRange(item.address, item.length), cursor);
            offset += 16;
            cursor += Number(item.length);
          }
        };
        table(pending.inputs, inputTable, 48, data, true);
        table(pending.outputs, outputTable, 64, output, false);
        view.setBigUint64(88, start + 96n, true);
        writePhysicalBytes(start, snapshot);
        pending.mirror = { address: start, length, cq: start + 96n, output: start + BigInt(output) };
        return true;
      }

      function submitWire(ordinal: number, core: MountedCore, pending: Zcp3SvcPending): boolean {
        if (cores.get(ordinal) !== core) return true;
        const gate = gateOrdinal;
        const image = core.zcp3;
        if (gate === null || gate === ordinal || image === null) throw new Error("svc has no supervisor");
        const gateCore = requireOrdinal(gate);
        if (core.preemptRequested) {
          core.zcp3Svc = null;
          core.zcp3Armed = true;
          park(ordinal, 0, StopReasonYielded);
          return true;
        }
        const head = gateLatchWaiters.keys().next().value;
        if (gateCore.latch !== null || (head !== undefined && head !== ordinal)) return false;
        gateLatchWaiters.delete(ordinal);
        const task = guestTasks.get(image);
        if (task === undefined || !ownsTask(core, task) || gate !== gateOrdinal) throw new Error("svc task changed");
        if (!publishRequest(image, task, pending)) {
          pending.readyStatus = zcp3LocalReply(image, pending.header, pending.replyAddress, Zcp3Status.Resource);
          pending.phase = "ready";
          wakeGateSender();
          return true;
        }
        task.lastTag = pending.header[3] ?? 0n;
        pending.phase = "waiting";
        core.zcp3Armed = true;
        core.svcDest = 0;
        pass(ordinal, gate, BigInt(ordinal) << 32n);
        park(ordinal, 0, 2);
        return true;
      }

      function completeWire(core: MountedCore, pending: Zcp3SvcPending, reply: bigint): void {
        const image = core.zcp3;
        const task = image === null ? undefined : guestTasks.get(image);
        if (image === null || task === undefined || !ownsTask(core, task)) throw new Error("stale svc completion");
        const cq = readPhysicalBytes((pending.mirror?.cq ?? pending.replyAddress), 64n);
        const status = zcp3ReadU64(cq, 32);
        const used = zcp3ReadU64(cq, 40);
        if (pending.mappingGeneration !== image.memory.mappingGeneration
          || pending.header.slice(0, 4).some((value, index) => value !== zcp3ReadU64(cq, index * 8))
          || status !== reply || !isWireStatus(status) || used > zcp3TotalVectorBytes(pending.outputs)
          || (status !== 0n ? used !== 0n : zcp3ReadU64(cq, 48) !== 0n)) {
          pending.readyStatus = zcp3LocalReply(image, pending.header, pending.replyAddress, Zcp3Status.Fault);
        } else {
          let result: Uint8Array;
          if (pending.mirror !== undefined) {
            result = readPhysicalBytes(pending.mirror.output, used);
          } else {
            result = new Uint8Array(Number(used));
            let offset = 0;
            for (const output of pending.outputs) {
              if (offset === result.length) break;
              const count = Math.min(result.length - offset, Number(output.length));
              result.set(readPhysicalBytes(output.address, BigInt(count)), offset);
              offset += count;
            }
          }
          zcp3WriteOutputBytes(image, pending.outputs, result);
          image.memory.writeRange(pending.replyAddress, 64n, cq);
          pending.readyStatus = Number(status);
        }
        pending.phase = "ready";
      }

      interface ZbinInstallationCandidate {
        readonly runtime: ZbinRuntime;
        readonly installation: ZbinRuntimeInstallation;
        readonly systemImage: boolean;
        readonly irqEntry: bigint | null;
        readonly trapStackTop: bigint;
      }

      function buildZbinInstallation(
        targetCore: MountedCore,
        targetOrdinal: number,
        octets: Uint8Array,
        libraries?: readonly ZbinRuntimeLibraryInput[],
        boundOrigin: bigint = targetCore.boundOrigin,
        boundLength: bigint = targetCore.boundLength,
        systemImage = false,
        bus?: Zcp3CoreRoot.Hardware.Cpu.Zcp3BridgeMemoryMapping,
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
        if (!inspection.loadable) {
          installFail("program image");
        }
        // Only the supervisor's bound loader may stage a driver. ROM, Worker run,
        // sandbox and AP startup all require executable kind 1.
        const driver = inspection.kind === 3 && systemImage && boundLength > 0n && gateOrdinal !== null;
        if (inspection.kind !== 1 && !driver) {
          installFail("program image");
        }
        const system = systemImage && boundLength <= 0n;
        let addressSpace: { start: bigint; end: bigint } | undefined;
        let memoryLimitBytes: bigint | undefined;
        let extraMappings: Zcp3MemoryMapping[] | undefined;
        if (boundLength > 0n) {
          if (boundOrigin < 0n || boundOrigin > BigInt(Machine.RamBytes) - boundLength) {
            installFail("bound is not a byte-aligned RAM interval");
          }
          const startBytes = boundOrigin;
          const spanBytes = boundLength;
          if (spanBytes <= GuestZbinBaseOffsetBytes) {
            installFail("bound is too small for a ZBIN guest");
          }
          addressSpace = {
            start: startBytes + GuestZbinBaseOffsetBytes,
            end: startBytes + spanBytes,
          };
          memoryLimitBytes = spanBytes - GuestZbinBaseOffsetBytes;
        } else if (system) {
          // Only the low byte window is bridged; image and trap stack remain private RAM.
          addressSpace = {
            start: KernelZbinAddressBase,
            end: KernelZbinAddressLimit,
          };
          extraMappings = [
            bus ?? makeMachinePhysicalBridgeMapping(),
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
        const role = driver ? "driver" : "exec";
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
          if (libraries !== undefined && libraries.length > 0) {
            loadOptions.libraries = libraries;
          }
          installation = runtime.loadExecutable(octets, loadOptions);
        } catch (error: unknown) {
          if (error instanceof RangeError) throw error;
          if (error instanceof ZbinRuntimeRoot.Hardware.Cpu.ZbinRuntimeError && error.code === "ZBIN_RUNTIME_ALLOC") {
            throw new RangeError(error.message);
          }
          const message = error instanceof Error ? error.message : "program image";
          installFail(message);
        }
        let irqEntry: bigint | null = null;
        let trapStackTop = 0n;
        installation.memory.setDirtyTracking(false);
        if (boundLength > 0n) {
          const stack = installation.plan.stack;
          if (stack === null) installFail("missing user stack");
          guestTasks.set(installation, {
            origin: boundOrigin, length: boundLength, published: false, started: false, lastTag: 0n, entryAddress: 0n,
            stack: { address: stack.address, length: stack.mappedBytes },
          });
        }
        if (system) {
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
      function installZbinImage(
        caller: number,
        target: number,
        targetCore: MountedCore,
        octets: Uint8Array,
        staged: readonly ZbinRuntimeLibraryInput[],
      ): void {
        if (gateOrdinal === null && requireOrdinal(caller).zcp3System && targetCore.boundLength > 0n) {
          installFail("firmware cannot install a bound guest");
        }
        const candidate = buildZbinInstallation(
          targetCore,
          target,
          octets,
          staged,
          targetCore.boundOrigin,
          targetCore.boundLength,
          true,
        );
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, caller, 2010, target);
        // No await between the last guard and commit. A suspended svc may be replaced by exec.
        if (sequenceBusy.has(target)) installFail("target core is busy");
        if (targetCore.state !== CoreStateHalted) halt(target);
        targetCore.blockToken = null;
        releaseDropGateService(target);
        targetCore.latch = null;
        targetCore.zcp3StagedLibraries = [];
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        clearZcp3Hold(targetCore);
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
        firmware = false,
      ): void {
        const targetCore = requireOrdinal(ordinal);
        if (targetCore.state !== CoreStateHalted || sequenceBusy.has(ordinal)) {
          fail("target core is not halted");
        }
        if (firmware && (targetCore.boundLength > 0n || gateOrdinal !== null || (libraries?.length ?? 0) > 0)) {
          fail("firmware requires an unbound core before supervisor handoff");
        }
        const candidate = buildZbinInstallation(targetCore, ordinal, octets, libraries,
          targetCore.boundOrigin, targetCore.boundLength, firmware);
        targetCore.blockToken = null;
        clearZcp3Hold(targetCore);
        targetCore.zcp3 = candidate.installation;
        targetCore.zcp3System = candidate.systemImage;
        targetCore.zcp3IrqEntry = candidate.irqEntry;
        targetCore.zcp3TrapStackTop = candidate.trapStackTop;
        targetCore.zcp3Runtime = candidate.runtime;
        targetCore.zcp3Armed = true;
        targetCore.zcp3Fault = null;
        targetCore.zcp3StagedLibraries = [];
        targetCore.zcp3Svc = null;
        targetCore.resumeCursor = null;
        targetCore.stopKind = 0;
        targetCore.svcDest = null;
        targetCore.sliceQuota = 0;
        targetCore.sliceLeft = 0;
        targetCore.guest = false;
        targetCore.latch = null;
      }

      const externalLines = new WeakMap<ZbinRuntimeInstallation, number[]>();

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
        notedFault.delete(ordinal);
        try {
          const task = guestTasks.get(installation);
          if (task !== undefined) {
            if (!ownsTask(core, task)) throw new Error("stale task window");
            task.started = true;
          }
          const pendingResume = core.zcp3Svc;
          if (pendingResume !== null && core.svcDest !== null) {
            if (core.latch === null) {
              core.zcp3Armed = true;
              core.svcDest = 0;
              park(ordinal, 0, 2);
              return;
            }
            if (pendingResume.phase !== "ready") throw new Error("missing supervisor completion");
            take(ordinal);
            core.svcDest = null;
            core.stopKind = 0;
            core.zcp3Armed = false;
          }
          let result: Zcp3RunResult | null = null;
          // Native helpers may also run as standalone commands. During ZCP3
          // execution only architectural retirement contributes to field 7.
          let retired = installation.core.retired;
          const account = (slice: Zcp3RunResult): void => {
            const delta = slice.state.retired - retired;
            core.Executed += delta;
            retired = slice.state.retired;
            if (core.sliceQuota !== 0) core.sliceLeft = Math.max(0, core.sliceLeft - delta);
          };
          let lastPlatformYieldAt = performance.now();
          const active = externalLines.get(installation) ?? [];
          externalLines.set(installation, active);
          const settleExternalIrqReturn = (): void => {
            if (active.length === 0) return;
            const depth = installation.core.state().trapDepth;
            while (active.length > depth) {
              const line = active.pop();
              if (line !== undefined) completeCpuIrq(ordinal, line);
            }
          };
          for (;;) {
            settleExternalIrqReturn();
            if (core.zcp3Svc === null && installation.core.pendingPlatformCall === null
              && core.zcp3System
              && core.zcp3IrqEntry !== null
              && installation.core.state().trapDepth === 0) {
              for (;;) {
                const pending = peekCpuIrq(ordinal);
                if (pending === null || pending.vector < 0x20 || pending.vector > 0x3f) break;
                const delivery = pickCpuIrq(ordinal);
                if (delivery === null) break;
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
                  active.push(delivery.line);
                } else {
                  completeCpuIrq(ordinal, delivery.line);
                  break;
                }
              }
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
            if (core.sliceLeft === 0) core.sliceLeft = core.sliceQuota;
            const budget = core.sliceLeft === 0 ? BurstCap : Math.min(BurstCap, core.sliceLeft);
            result = installation.runSlice(budget, {
              preemptStride: 64,
              shouldPreempt: (): boolean => core.preemptRequested || performance.now() - sliceAt >= 1,
            });
            account(result);
            if (result.kind === "service-wait") {
              const call = installation.core.pendingPlatformCall;
              if (call !== null) {
                let completion: bigint | Zcp3CoreRoot.Hardware.Cpu.Zcp3ExecError;
                try {
                  completion = await executePlatformAsync(ordinal, core, installation, call);
                } catch (error: unknown) {
                  completion = error instanceof Zcp3ExecError ? error
                    : new Zcp3ExecError(Zcp3Status.Unsupported, "platform operation failed", call.address);
                }
                if (cores.get(ordinal) !== core || core.zcp3 !== installation) return;
                installation.core.completePlatformCall(call, completion);
                const consumed = installation.runSlice(1, { shouldPreempt: (): boolean => false });
                account(consumed);
                if (consumed.kind === "halt" || consumed.kind === "yield" || consumed.kind === "fault") {
                  result = consumed;
                  break;
                }
                if ((core.sliceQuota !== 0 && core.sliceLeft === 0) || performance.now() - lastPlatformYieldAt >= HostTickMs) {
                  lastPlatformYieldAt = performance.now();
                  await yieldHostTurn();
                }
                continue;
              }
              const pending = core.zcp3Svc;
              if (pending?.phase !== "new") throw new Error("ZCP3 service wait has no pending request");
              // A successful pass wakes the gate. Leave sequenceBusy synchronously
              // before it can capture, release or resume this task.
              while (!submitWire(ordinal, core, pending)) {
                await new Promise<void>(resolve => { gateLatchWaiters.set(ordinal, resolve); });
              }
              if (core.zcp3Svc?.phase === "ready") continue;
              if (core.zcp3Svc?.phase === "waiting") queueMicrotask(() => { wakeGate(ordinal); });
              return;
            }
            if (result.kind === "limit" || result.kind === "preempted") {
              await yieldHostTurn();
              continue;
            }
            break;
          }
          // trapret may share a slice with the interrupted program's halt/yield.
          settleExternalIrqReturn();
          const outcome: Zcp3RunResult = result;
          if (outcome.kind === "halt") {
            core.stopKind = 0;
            core.resumeCursor = null;
            core.svcDest = null;
            core.zcp3Armed = false;
            core.zcp3Fault = null;
            core.zcp3Svc = null;
            noteStop(ordinal, StopReasonHalted, 0, "zcp3", "");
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
          if (fault !== null) notedFault.set(ordinal, { index: fault.instructionIndex, op: fault.mnemonic ?? "zcp3" });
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
          if (cores.get(ordinal) === core) {
            sequenceBusy.delete(ordinal);
            idleParked.delete(ordinal);
            wakeGateSender();
          }
          const wake = core.preemptResolve;
          if (wake !== null) {
            core.preemptResolve = null;
            core.preemptRequested = false;
            wake();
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
        core.blockToken = null;
        clearZcp3Hold(core);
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
       * 把整数放进目标核心的空保持位。
       * 保持位已有值时失败，不覆盖。来源核心也必须已挂载。
       */
      export function pass(fromOrdinal: number, toOrdinal: number, data: bigint): void {
        requireOrdinal(fromOrdinal);
        const target = requireOrdinal(toOrdinal);
        if (target.latch !== null) {
          fail("target latch is already full");
        }
        if (target.zcp3Svc !== null) {
          if (fromOrdinal !== gateOrdinal || target.zcp3Svc.phase !== "waiting") fail("invalid svc reply");
          // Freeze the result at pass, before the gate can recycle its backing window.
          completeWire(target, target.zcp3Svc, data);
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
        if (ordinal === gateOrdinal) wakeGateSender();
        notifySched();
        return value;
      }
    }
  }
}
