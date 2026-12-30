/**
 * @module ZerOS.Hardware.Cpu.CpuDispatch
 * @description CPU 线程的消息调度
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 坐上 ActiveCpuProvider，接收主板的挂载和强制卸载。
 * 核心之间的传递留在本线程。访存仍由核心送给主板。
 * 不导入内存实现。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 消息
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ActiveRoot } from "../ActiveProvider/Provider";
import { ZerOS as RuntimeRoot } from "../Bootstrap/CpuRuntime";
import { ZerOS as CpuIrqRoot } from "../Bootstrap/CpuIrq";
import { ZerOS as CpuSlotRoot } from "../../Motherboard/Slot/Cpu/CpuSlot";
import { ZerOS as CpuSelfCheckRoot } from "../Test/CpuSelfCheck";
import { ZerOS as InstructionRoot } from "../Structure/CpuInstruction";
import { ZerOS as ImageContractRoot } from "../Native/ImageContract";
import { ZerOS as DebugRunRoot } from "../../Debug/Host/DebugRun";
import { ZerOS as MailboxRoot } from "../../Motherboard/Host/Mailbox";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as CoreApBootRoot } from "../../Machine/ApBoot.cores.generated";
import { ZerOS as NativeCoreRoot } from "../Native/NativeCore";
import { ZerOS as StateRoot } from "../Structure/NativeState";
import { ZerOS as RegisterRoot } from "../Enum/NativeRegister";
import { ZerOS as CompatRoot } from "../Structure/CompatFrame";
import { ZerOS as ConfigRoot } from "../Config/CpuConfig";
import { ZerOS as IrqStackWitnessRoot } from "../Native/IrqStackWitness";
import { ZerOS as PreemptLatencyRoot } from "../Native/PreemptLatency";
import { ZerOS as WakeLatencyRoot } from "../Native/WakeLatency";
import { ZerOS as InputRingRoot } from "../../Input/Host/InputRingPage";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Cpu {
      const provider = ActiveRoot.Hardware.Cpu.ActiveCpuProvider;
      const CpuSlot = CpuSlotRoot.Hardware.Motherboard.Slot.CpuSlot;
      const acceptMountedCore = RuntimeRoot.Hardware.Cpu.acceptMountedCore;
      const adoptHostClock = RuntimeRoot.Hardware.Cpu.adoptHostClock;
      const bindNativeMemoryPort = RuntimeRoot.Hardware.Cpu.bindNativeMemoryPort;
      const bindMachineMemoryBridge = RuntimeRoot.Hardware.Cpu.bindMachineMemoryBridge;
      const bindMachineRamPool = RuntimeRoot.Hardware.Cpu.bindMachineRamPool;
      const noteCpuIdentity = RuntimeRoot.Hardware.Cpu.noteCpuIdentity;
      const adoptMetricPage = RuntimeRoot.Hardware.Cpu.adoptMetricPage;
      const dropCore = RuntimeRoot.Hardware.Cpu.dropCore;
      const runCpuSelfCheck = CpuSelfCheckRoot.Hardware.Cpu.runCpuSelfCheck;
      const runCpuRegisterCheck = CpuSelfCheckRoot.Hardware.Cpu.runCpuRegisterCheck;
      const parseCpuInstruction = InstructionRoot.Hardware.Cpu.parseCpuInstruction;
      const runSequence = RuntimeRoot.Hardware.Cpu.runSequence;
      const parkInstalledFaults = RuntimeRoot.Hardware.Cpu.parkInstalledFaults;
      const presentFaultFrame = RuntimeRoot.Hardware.Cpu.presentFaultFrame;
      const runBorrowed = RuntimeRoot.Hardware.Cpu.runBorrowed;
      const runGuest = RuntimeRoot.Hardware.Cpu.runGuest;
      const coreIsHalted = RuntimeRoot.Hardware.Cpu.coreIsHalted;
      const releaseGateWait = RuntimeRoot.Hardware.Cpu.releaseGateWait;
      const seatImage = RuntimeRoot.Hardware.Cpu.seatImage;
      const seatNativeImage = RuntimeRoot.Hardware.Cpu.seatNativeImage;
      const seatZbinImage = RuntimeRoot.Hardware.Cpu.seatZbinImage;
      const nativeInstallTestZbinImage = RuntimeRoot.Hardware.Cpu.nativeInstallTestZbinImage;
      const zcp3CoreReport = RuntimeRoot.Hardware.Cpu.zcp3CoreReport;
      const readZcp3Memory = RuntimeRoot.Hardware.Cpu.readZcp3Memory;
      const zcp3ExportAddress = RuntimeRoot.Hardware.Cpu.zcp3ExportAddress;
      const schedule = RuntimeRoot.Hardware.Cpu.schedule;
      const startedRun = RuntimeRoot.Hardware.Cpu.startedRun;
      const debugRunDecision = DebugRunRoot.Hardware.Debug.debugRunDecision;
      const attachTracePage = TracePageRoot.Hardware.Diagnostics.attachTracePage;
      const detachTracePage = TracePageRoot.Hardware.Diagnostics.detachTracePage;
      const attachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.attachPerfProbePage;
      const detachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.detachPerfProbePage;
      const perfProbeEnabled = PerfProbeRoot.Hardware.Diagnostics.perfProbeEnabled;
      const notePerfProbeActive = RuntimeRoot.Hardware.Cpu.notePerfProbeActive;
      const DebugRunMessage = MailboxRoot.Hardware.Motherboard.MailMessage.DebugRun;
      const DebugResultMessage = MailboxRoot.Hardware.Motherboard.MailMessage.DebugResult;
      const IrqTestMessage = MailboxRoot.Hardware.Motherboard.MailMessage.IrqTest;
      const IrqTestResultMessage = MailboxRoot.Hardware.Motherboard.MailMessage.IrqTestResult;
      const EntropyLineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.EntropyLine;
      const ClockLineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.ClockLine;
      const Zxd2LineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.Zxd2Line;
      const runCpuIrqTest = CpuIrqRoot.Hardware.Cpu.runCpuIrqTest;
      const noteDeviceLevel = CpuIrqRoot.Hardware.Cpu.noteDeviceLevel;
      const scheduleIrq = RuntimeRoot.Hardware.Cpu.scheduleIrq;
      const nativeReadSpan = RuntimeRoot.Hardware.Cpu.nativeReadSpan;
      const debugWriteSpan = RuntimeRoot.Hardware.Cpu.debugWriteSpan;
      const publishDirty = RuntimeRoot.Hardware.Cpu.publishDirty;
      const publishDirtyBounded = RuntimeRoot.Hardware.Cpu.publishDirtyBounded;
      const nativeTestSetTvbrEntry = RuntimeRoot.Hardware.Cpu.nativeTestSetTvbrEntry;
      const nativeZirqEntry = RuntimeRoot.Hardware.Cpu.nativeZirqEntry;
      const nativeRelease = RuntimeRoot.Hardware.Cpu.nativeRelease;
      const nativeInstallTestImage = RuntimeRoot.Hardware.Cpu.nativeInstallTestImage;
      const supervisorOrdinal = RuntimeRoot.Hardware.Cpu.supervisorOrdinal;
      const ImageOctetLimit = RuntimeRoot.Hardware.Cpu.ImageOctetLimit;
      const inspectImage = ImageContractRoot.Hardware.Cpu.inspectImage;
      const nativeApBootDirect = RuntimeRoot.Hardware.Cpu.nativeApBootDirect;
      const nativeBound = RuntimeRoot.Hardware.Cpu.nativeBound;
      const zapTrapPage = RuntimeRoot.Hardware.Cpu.zapTrapPage;
      const debugCoreState = RuntimeRoot.Hardware.Cpu.debugCoreState;
      const debugZapState = RuntimeRoot.Hardware.Cpu.debugZapState;
      const CompatTailOrigin = CompatRoot.Hardware.Cpu.CompatTailOrigin;
      const CompatSpaceBytes = ConfigRoot.Hardware.Cpu.Config.CompatSpaceBytes;
      const CompatProbeBase = CompatTailOrigin + 4096n * 8n;
      const readNativeFrame = RuntimeRoot.Hardware.Cpu.readNativeFrame;
      const adoptNativeFrame = RuntimeRoot.Hardware.Cpu.adoptNativeFrame;
      const readNativeWindow = RuntimeRoot.Hardware.Cpu.readNativeWindow;
      const noteNativeWindow = RuntimeRoot.Hardware.Cpu.noteNativeWindow;
      const clearNativeWindow = RuntimeRoot.Hardware.Cpu.clearNativeWindow;
      const runNativeOnCore = NativeCoreRoot.Hardware.Cpu.runNativeOnCore;
      const guestTimerArmed = NativeCoreRoot.Hardware.Cpu.guestTimerArmed;
      const guestTimerProbeTrace = NativeCoreRoot.Hardware.Cpu.guestTimerProbeTrace;
      const nativeDataPathMetrics = NativeCoreRoot.Hardware.Cpu.nativeDataPathMetrics;
      const resetNativeDataPathMetrics = NativeCoreRoot.Hardware.Cpu.resetNativeDataPathMetrics;
      const freshNativeState = StateRoot.Hardware.Cpu.freshNativeState;
      const cpuIrqSnapshot = CpuIrqRoot.Hardware.Cpu.cpuIrqSnapshot;
      const NativeRdi = RegisterRoot.Hardware.Cpu.NativeRdi;
      const NativeRdx = RegisterRoot.Hardware.Cpu.NativeRdx;
      const NativeRsp = RegisterRoot.Hardware.Cpu.NativeRsp;
      type CpuIrqTestResult = CpuIrqRoot.Hardware.Cpu.CpuIrqTestResult;
      type CpuIrqCompatOp = CpuIrqRoot.Hardware.Cpu.CpuIrqCompatOp;
      const CoreApBoot = CoreApBootRoot.Hardware.Machine.CoreApBoot;
      let gatePokeTimer: ReturnType<typeof setInterval> | null = null;
      const seatPrefix = "[ZerOS.Hardware.Motherboard.CpuSeat]";

      function asRecord(data: unknown): Record<string, unknown> | null {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return null;
        }
        return data as Record<string, unknown>;
      }

      function postFault(message: string): void {
        globalThis.postMessage({ kind: "fault", message });
      }

      function readSupported(record: Record<string, unknown>): string[] | null {
        const value = record["supported"];
        if (!Array.isArray(value)) {
          return null;
        }
        const supported: string[] = [];
        for (const item of value) {
          if (typeof item !== "string") {
            return null;
          }
          supported.push(item);
        }
        return supported;
      }

      function readLibraries(value: unknown): { readonly name: string; readonly bytes: Uint8Array }[] | null {
        if (value === undefined) {
          return [];
        }
        if (!Array.isArray(value)) {
          return null;
        }
        const libraries: { readonly name: string; readonly bytes: Uint8Array }[] = [];
        for (const item of value) {
          if (typeof item !== "object" || item === null || Array.isArray(item)) {
            return null;
          }
          const record = item as Record<string, unknown>;
          const name = record["name"];
          const bytes = record["bytes"];
          if (typeof name !== "string" || name.length < 1 || !(bytes instanceof Uint8Array)) {
            return null;
          }
          libraries.push({ name, bytes });
        }
        return libraries;
      }

      function attachCpuPerfProbe(buffer: unknown): void {
        if (buffer instanceof SharedArrayBuffer) {
          attachPerfProbePage(buffer);
          notePerfProbeActive(perfProbeEnabled());
          return;
        }
        detachPerfProbePage();
        notePerfProbeActive(false);
      }

      function onBind(record: Record<string, unknown>): void {
        const supported = readSupported(record);
        if (supported?.includes(provider.ActiveProtocol) !== true) {
          postFault(`${seatPrefix} board does not support CPU protocol ${provider.ActiveProtocol}`);
          return;
        }
        CpuSlot.Bind(provider);
        if (CpuSlot.GetActive() !== provider) {
          postFault(`${seatPrefix} the CPU provider is not seated`);
          return;
        }
        noteCpuIdentity(provider.ProviderId, provider.ProviderVendor, provider.ActiveProtocol);
        const origin = record["clockOrigin"];
        if (typeof origin === "number") {
          adoptHostClock(origin);
        }
        const metrics = record["metrics"];
        if (metrics instanceof SharedArrayBuffer) {
          adoptMetricPage(metrics);
        }
        const trace = record["trace"];
        if (trace instanceof SharedArrayBuffer) {
          attachTracePage(trace);
        }
        const perf = record["perf"];
        if (perf instanceof SharedArrayBuffer) {
          attachCpuPerfProbe(perf);
        }
        /* 与主板 kernelRead 共用同一块 LockSharedPage。没交上来就继续用线程本地页。 */
        const lock = record["lock"];
        if (lock instanceof SharedArrayBuffer) {
          RuntimeRoot.Hardware.Cpu.bindSharedLock(lock);
        }
        const inputRing = record["inputRing"];
        if (inputRing instanceof SharedArrayBuffer) {
          InputRingRoot.Hardware.Input.bindInputRingBuffer(inputRing);
        }
        const foregroundBreak = record["break"];
        if (foregroundBreak instanceof SharedArrayBuffer) {
          RuntimeRoot.Hardware.Cpu.bindSupervisorBreak(foregroundBreak);
        }
        const memoryPort = record["memoryPort"];
        if (memoryPort instanceof MessagePort) {
          bindNativeMemoryPort(memoryPort);
        }
        const syncMemoryControl = record["syncMemoryControl"];
        const syncMemoryLane = record["syncMemoryLane"];
        if (syncMemoryControl instanceof SharedArrayBuffer && syncMemoryLane instanceof SharedArrayBuffer) {
          bindMachineMemoryBridge(syncMemoryControl, syncMemoryLane);
        }
        const ramPool = record["ramPool"];
        const ramDirectory = record["ramDirectory"];
        if (ramPool instanceof SharedArrayBuffer && ramDirectory instanceof SharedArrayBuffer) {
          bindMachineRamPool(ramPool, ramDirectory);
        }
        /* 用户核 halt 时没有系统调用把它送进保持位；监督核可能睡在
           nativeWaitLatch。它只等按键和显示拍。显示拍的 writeMetric 在共享页上，
           这里每 8ms 看一次拍号，变了就交回等待。这样显示核的 frameWait 和
           控制台反馈不必等到下一次按键。 */
        if (gatePokeTimer === null) {
          let lastBeat = -1n;
          gatePokeTimer = setInterval((): void => {
            const beat = RuntimeRoot.Hardware.Cpu.displayBeatValue();
            if (beat === lastBeat) {
              return;
            }
            lastBeat = beat;
            releaseGateWait();
          }, 8);
        }
        globalThis.postMessage({ kind: "seated", coreCount: provider.CoreCount });
      }

      function onMount(record: Record<string, unknown>): void {
        const ordinal = record["ordinal"];
        const port = record["port"];
        if (typeof ordinal !== "number" || !(port instanceof MessagePort)) {
          postFault(`${seatPrefix} a mount message is missing the core or the port`);
          return;
        }
        try {
          acceptMountedCore(ordinal, port);
          port.start();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} mount failed`;
          postFault(message);
        }
      }

      function onUnload(record: Record<string, unknown>): void {
        const ordinal = record["ordinal"];
        if (typeof ordinal !== "number") {
          return;
        }
        dropCore(ordinal);
      }

      /** 挂载完成后核对调度和保持位。访存留到内存坐稳之后。 */
      function onExercise(): void {
        try {
          runCpuSelfCheck();
          globalThis.postMessage({ kind: "ok" });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} CPU self-check failed`;
          postFault(message);
        }
      }

      /**
       * 自检失败时把原文留在宿主上，再送整机失败。
       * 只靠核心停机记录看不出是哪一条断言；这里的字符串和栈是启动失败的第一现场。
       */
      function noteProbeFailure(error: unknown, message: string): void {
        const host = globalThis as {
          __zerosCpuSelfCheckError?: string;
          __zerosCpuSelfCheckStack?: string;
        };
        host.__zerosCpuSelfCheckError = message;
        host.__zerosCpuSelfCheckStack = error instanceof Error ? error.stack ?? "" : "";
        console.error(`${seatPrefix} core trial failed: ${message}`, error);
      }

      /** 内存已经坐稳之后，核对寄存器和一次八位组往返。 */
      function onProbe(diagnostics: boolean): void {
        void runCpuRegisterCheck(diagnostics).then(
          (): void => {
            /* 自检里故意的失败到此为止，不再补发。接下来固件的失败才送主板。 */
            parkInstalledFaults(false);
            globalThis.postMessage({ kind: "ok" });
          },
          (error: unknown): void => {
            parkInstalledFaults(false);
            const message = error instanceof Error ? error.message : `${seatPrefix} the core trial did not finish`;
            noteProbeFailure(error, message);
            postFault(message);
          },
        );
      }

      /**
       * 两种交付进同一条执行路径。
       * `binary` 是无扩展名程序文件的字节，直接解码。
       * `lines` 仍是 ZAP 文本，先做助记符解析。两者都缺才算不完整。
       */
      /** 二进制交付走共享 ImageContract 严格校验；ZPB1/ZZAP 都从同一内容键解析缓存取结果。 */
      function stepsOf(record: Record<string, unknown>): InstructionRoot.Hardware.Cpu.CpuInstruction[] | null {
        const binary = record["binary"];
        if (binary instanceof Uint8Array) {
          let inspection;
          try {
            inspection = inspectImage(binary, {
              role: "any",
              maxEffectiveImageBytes: BigInt(ImageOctetLimit),
            });
          } catch {
            return null;
          }
          if (inspection.program !== null) {
            return inspection.program.steps;
          }
          if (inspection.zap === null) {
            return null;
          }
          const steps: InstructionRoot.Hardware.Cpu.CpuInstruction[] = [];
          for (const line of inspection.zap.lines) {
            const step = parseCpuInstruction(line);
            if (step !== null) {
              steps.push(step);
            }
          }
          return steps;
        }
        const lines = record["lines"];
        if (!Array.isArray(lines)) {
          return null;
        }
        const steps: InstructionRoot.Hardware.Cpu.CpuInstruction[] = [];
        for (const line of lines) {
          if (typeof line !== "string") {
            return null;
          }
          const step = parseCpuInstruction(line);
          if (step !== null) {
            steps.push(step);
          }
        }
        return steps;
      }

      /**
       * 把程序装进一颗已停止的核心，不从第一条开始跑。
       * 成功回 ok。核心编号或映像不合格时回 fault，不改那颗核心。
       */
      function onSeat(record: Record<string, unknown>): void {
        const ordinal = record["ordinal"];
        if (typeof ordinal !== "number") {
          postFault(`${seatPrefix} the install target is incomplete`);
          return;
        }
        const binary = record["binary"];
        if (binary instanceof Uint8Array && binary.length >= 4 && binary[0] === 0x5a && binary[1] === 0x42 && binary[2] === 0x49 && binary[3] === 0x4e) {
          const libraries = readLibraries(record["libraries"]);
          if (libraries === null) {
            postFault(`${seatPrefix} zbin libraries are incomplete`);
            return;
          }
          try {
            seatZbinImage(ordinal, binary, libraries);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} install failed`;
            postFault(message);
            return;
          }
          globalThis.postMessage({ kind: "ok" });
          return;
        }
        if (binary instanceof Uint8Array && binary.length >= 4 && binary[0] === 0x5a && binary[1] === 0x4e && binary[2] === 0x42 && binary[3] === 0x31) {
          try {
            seatNativeImage(ordinal, binary);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} install failed`;
            postFault(message);
            return;
          }
          globalThis.postMessage({ kind: "ok" });
          return;
        }
        let steps: InstructionRoot.Hardware.Cpu.CpuInstruction[];
        try {
          const parsed = stepsOf(record);
          if (parsed === null) {
            postFault(`${seatPrefix} the program image is incomplete`);
            return;
          }
          steps = parsed;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} the program image could not be decoded`;
          postFault(message);
          return;
        }
        try {
          seatImage(ordinal, steps);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} install failed`;
          postFault(message);
          return;
        }
        globalThis.postMessage({ kind: "ok" });
      }

      /**
       * 失败帧走单独的完成消息。
       * 不发 kind 为 fault 的整机失败，否则主板会再画一次，两帧叠在一起。
       */
      function postFaultFrame(ok: boolean, message: string): void {
        globalThis.postMessage({ kind: "fault-frame-done", ok, message });
      }

      /**
       * 主板要求把失败帧画到面板上。
       * 0 号核心正跑固件时，由运行时在下一条指令边界接替，这里只等它画完。
       */
      function onFaultFrame(record: Record<string, unknown>): void {
        let steps: InstructionRoot.Hardware.Cpu.CpuInstruction[];
        try {
          const parsed = stepsOf(record);
          if (parsed === null || parsed.length < 1) {
            postFaultFrame(false, "fault picture was not drawn");
            return;
          }
          steps = parsed;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : "fault picture was not drawn";
          postFaultFrame(false, message);
          return;
        }
        void presentFaultFrame(steps).then(
          (): void => {
            postFaultFrame(true, "");
          },
          (error: unknown): void => {
            const message = error instanceof Error ? error.message : "fault picture was not drawn";
            postFaultFrame(false, message);
          },
        );
      }

      function onRun(record: Record<string, unknown>): void {
        /* Logo 已是 ZNB1。解释序列解不开它，不启动的话引导停在内存阶段。 */
        const binary = record["binary"];
        if (binary instanceof Uint8Array && binary.length >= 4
          && binary[0] === 0x5a && binary[1] === 0x42 && binary[2] === 0x49 && binary[3] === 0x4e) {
          const libraries = readLibraries(record["libraries"]);
          if (libraries === null) {
            postFault(`${seatPrefix} zbin libraries are incomplete`);
            return;
          }
          try {
            seatZbinImage(0, binary, libraries);
            schedule(0);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} ZBIN image did not start`;
            postFault(message);
            return;
          }
          void startedRun(0).then(
            (): void => {
              globalThis.postMessage({ kind: "ok" });
            },
            (error: unknown): void => {
              const message = error instanceof Error ? error.message : `${seatPrefix} ZBIN image failed`;
              postFault(message);
            },
          );
          return;
        }
        if (binary instanceof Uint8Array && binary.length >= 4
          && binary[0] === 0x5a && binary[1] === 0x4e && binary[2] === 0x42 && binary[3] === 0x31) {
          try {
            seatNativeImage(0, binary);
            schedule(0);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} native image did not start`;
            postFault(message);
            return;
          }
          void startedRun(0).then(
            (): void => {
              globalThis.postMessage({ kind: "ok" });
            },
            (error: unknown): void => {
              const message = error instanceof Error ? error.message : `${seatPrefix} native image failed`;
              postFault(message);
            },
          );
          return;
        }
        let steps: InstructionRoot.Hardware.Cpu.CpuInstruction[];
        try {
          const parsed = stepsOf(record);
          if (parsed === null) {
            postFault(`${seatPrefix} the instruction sequence is incomplete`);
            return;
          }
          steps = parsed;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} the instructions could not be decoded`;
          postFault(message);
          return;
        }
        void runSequence(0, steps).then(
          (): void => {
            globalThis.postMessage({ kind: "ok" });
          },
          (error: unknown): void => {
            const message = error instanceof Error ? error.message : `${seatPrefix} the instruction sequence failed`;
            postFault(message);
          },
        );
      }
      export function acceptCpuMessage(data: unknown): void {
        const record = asRecord(data);
        if (record === null) {
          return;
        }
        const kind = record["kind"];
        if (kind === "bind") {
          onBind(record);
          return;
        }
        if (kind === "mount") {
          onMount(record);
          return;
        }
        if (kind === "unload") {
          onUnload(record);
          return;
        }
        if (kind === "exercise") {
          onExercise();
          return;
        }
        if (kind === "probe") {
          onProbe(record["diagnostics"] !== false);
          return;
        }
        if (kind === "run") {
          onRun(record);
          return;
        }
        if (kind === "fault-frame") {
          onFaultFrame(record);
          return;
        }
        if (kind === "seat") {
          onSeat(record);
          return;
        }
        if (kind === "guest") {
          onGuest(record);
          return;
        }
        if (kind === "zbin-query") {
          onZbinQuery(record);
          return;
        }
        if (kind === "zbin-schedule") {
          onZbinSchedule(record);
          return;
        }
        if (kind === "beat") {
          RuntimeRoot.Hardware.Cpu.releaseGateWait();
          RuntimeRoot.Hardware.Cpu.pokeFirmwareIfAttention();
          return;
        }
        if (kind === "attention") {
          RuntimeRoot.Hardware.Cpu.noteHostAttention();
          /* 滚轮不进键盘环。只叫醒让出的话，监督核正停在 take 上就看不见，画面要等下一次回车。 */
          RuntimeRoot.Hardware.Cpu.pokeFirmwareYield();
          RuntimeRoot.Hardware.Cpu.releaseGateWait();
          return;
        }
        if (kind === "break") {
          RuntimeRoot.Hardware.Cpu.requestSupervisorBreak();
          RuntimeRoot.Hardware.Cpu.noteKeyRing();
          RuntimeRoot.Hardware.Cpu.releaseGateWait();
          return;
        }
        if (kind === "setup") {
          RuntimeRoot.Hardware.Cpu.setFirmwareSetupHold(record["hold"] === true);
          return;
        }
        if (kind === "ring") {
          RuntimeRoot.Hardware.Cpu.noteHostAttention();
          RuntimeRoot.Hardware.Cpu.noteKeyRing();
          /* 键盘和 svc 都可以结束监督核的等待。只唤醒 yield 会漏掉刚停在 latch 的核。 */
          RuntimeRoot.Hardware.Cpu.releaseGateWait();
          return;
        }
        if (kind === "trace") {
          const buffer = record["buffer"];
          if (buffer instanceof SharedArrayBuffer) {
            attachTracePage(buffer);
          } else {
            detachTracePage();
          }
          return;
        }
        if (kind === "perf-probe") {
          attachCpuPerfProbe(record["buffer"]);
          return;
        }
        if (kind === DebugRunMessage) {
          onDebug(record);
          return;
        }
        if (kind === IrqTestMessage) {
          onIrqTest(record);
          return;
        }
        /* 主板送来的设备电平。trng0 和时钟比较器都只送进已有控制器，不等客程序把中断取走。 */
        if (kind === EntropyLineMessage || kind === ClockLineMessage || kind === Zxd2LineMessage) {
          onDeviceLine(record);
        }
      }

      function onDeviceLine(record: Record<string, unknown>): void {
        const line = record["line"];
        const high = record["high"];
        if (typeof line !== "number" || !Number.isInteger(line) || typeof high !== "boolean") {
          return;
        }
        noteDeviceLevel(line, high);
      }

      /**
       * 调试开关打开、文本合法、并且 0 号核心已经停止时，才借用它跑这段 ZAP。
       * 用客程序那条返回，不把这段的失败画成整机停机。开关关闭时只回拒绝原因。
       */
      function onDebug(record: Record<string, unknown>): void {
        const lines = readDebugLines(record["lines"]);
        if (lines === null) {
          postDebug("debug run was refused");
          return;
        }
        /* 页面把固件开关放在消息里。这里的模块副本不是那一档。 */
        const enabled = record["enabled"] === true;
        const decision = debugRunDecision(enabled, lines, coreIsHalted(0));
        if (decision !== "") {
          postDebug(decision);
          return;
        }
        let steps: InstructionRoot.Hardware.Cpu.CpuInstruction[];
        try {
          const parsed = stepsOf({ lines });
          if (parsed === null || parsed.length < 1) {
            postDebug("debug run was refused");
            return;
          }
          steps = parsed;
        } catch (error: unknown) {
          postDebug(error instanceof Error ? error.message : "debug run was refused");
          return;
        }
        void runGuest(0, steps).then(
          (result): void => {
            postDebug(result.Ok ? "ok" : result.Message);
          },
          (error: unknown): void => {
            postDebug(error instanceof Error ? error.message : "debug run was refused");
          },
        );
      }

      function readDebugLines(value: unknown): string[] | null {
        if (!Array.isArray(value)) {
          return null;
        }
        const lines: string[] = [];
        for (const item of value) {
          if (typeof item !== "string") {
            return null;
          }
          lines.push(item);
        }
        return lines;
      }

      function postDebug(message: string): void {
        globalThis.postMessage({
          kind: DebugResultMessage,
          ok: message === "ok",
          message,
        });
      }

      /**
       * M2c compat-mode probe image. It sets a sentinel in rdx and line 31 in
       * rdi, then executes one 0F 3F irq.* escape and halts. The escape must
       * fault before either the sentinel or the instruction pointer changes.
       */
      function compatIrqImage(opcode: number, arity: number, line: number): Uint8Array {
        const bytes = [
          0x48, 0xba, 0x5a, 0x5a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x48, 0xbf, line & 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x0f, 0x3f, opcode & 0xff, NativeRdx,
        ];
        if (arity === 2) {
          bytes.push(NativeRdi);
        }
        bytes.push(0xf4);
        return Uint8Array.from(bytes);
      }

      /** Run each irq.* escape once under a real compat/U-mode native frame. */
      async function runCompatIrqPriv(cpu: number, line: number): Promise<CpuIrqCompatOp[]> {
        /* Compat code lives in the configured compat tail and the core must be able to
           fetch/store it. Temporarily widen the bound; restore it in finally. */
        const base = CompatProbeBase;
        const savedFrame = readNativeFrame(cpu);
        const savedWindow = readNativeWindow(cpu);
        const results: CpuIrqCompatOp[] = [];
        try {
          for (let attempt = 0; attempt < 100 && !coreIsHalted(cpu); attempt += 1) {
            await new Promise<void>((resolve): void => {
              setTimeout(resolve, 10);
            });
          }
          await nativeBound(0, BigInt(cpu), CompatTailOrigin, BigInt(CompatSpaceBytes) * 8n);
          const probes = [
            { op: "irq.mask", opcode: 48, arity: 2 },
            { op: "irq.unmask", opcode: 49, arity: 2 },
            { op: "irq.eoi", opcode: 50, arity: 2 },
            { op: "irq.nesting", opcode: 51, arity: 1 },
          ] as const;
          for (const probe of probes) {
            const state = freshNativeState(base);
            state.compat = true;
            state.reg[NativeRdx] = 0x5a5an;
            state.reg[NativeRdi] = BigInt(line);
            state.reg[NativeRsp] = 0x1000n;
            const stopped = await runNativeOnCore(
              cpu,
              compatIrqImage(probe.opcode, probe.arity, line),
              state,
              base,
            );
            results.push({
              op: probe.op,
              fault: stopped.kind === "fault",
              code: stopped.kind,
              dest: stopped.state.reg[NativeRdx] ?? 0n,
              rip: stopped.state.rip,
            });
          }
        } finally {
          adoptNativeFrame(cpu, savedFrame);
          if (savedWindow !== null) {
            noteNativeWindow(cpu, savedWindow);
          } else {
            clearNativeWindow(cpu);
          }
          await nativeBound(
            0,
            BigInt(cpu),
            CoreApBoot.StartupWindowBaseBits(cpu),
            CoreApBoot.StartupWindowBits,
          );
        }
        return results;
      }

      function readCommandNumber(value: unknown): number | null {
        return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
      }

      function hexOf(bytes: Uint8Array): string {
        let text = "";
        for (const byte of bytes) {
          text += byte.toString(16).padStart(2, "0");
        }
        return text;
      }

      /** Host-only M2c ops. CpuIrq validates the common command shape. */
      async function extraIrqTest(
        op: string,
        record: Record<string, unknown>,
      ): Promise<CpuIrqTestResult | null> {
        if (op === "irqStack") {
          return { ok: true, code: "OK", irqStack: IrqStackWitnessRoot.Hardware.Cpu.irqStackWitness() };
        }
        if (op === "preemptLatency") {
          return { ok: true, code: "OK", preempt: PreemptLatencyRoot.Hardware.Cpu.preemptLatency() };
        }
        if (op === "dataPathMetrics") {
          const cpu = readCommandNumber(record["cpu"]);
          const count = provider.CoreCount;
          const metrics: unknown[] = [];
          if (cpu !== null) {
            if (cpu < 0 || cpu >= count) return { ok: false, code: "INVALID_COMMAND" };
            metrics.push(nativeDataPathMetrics(cpu));
          } else {
            for (let core = 0; core < count; core += 1) metrics.push(nativeDataPathMetrics(core));
          }
          if (record["reset"] === true) {
            if (cpu !== null) resetNativeDataPathMetrics(cpu);
            else for (let core = 0; core < count; core += 1) resetNativeDataPathMetrics(core);
          }
          return { ok: true, code: "OK", dataPath: metrics };
        }
        if (op === "wakeLatency") {
          return { ok: true, code: "OK", wake: WakeLatencyRoot.Hardware.Cpu.wakeLatency() };
        }
        if (op === "absorbPreempt") {
          const count = readCommandNumber(record["count"]);
          /* 同一条探针原先最多收 1024 次。一万次只放宽请求上限，不改抢占判定。 */
          if (count === null || count < 256 || count > 10000) {
            return { ok: false, code: "INVALID_COMMAND" };
          }
          /* 只调用测量探针。没有抢占时的 1 毫秒和 10 万条上限没有改短。 */
          const report = await RuntimeRoot.Hardware.Cpu.collectAbsorbPreempt(count);
          return {
            ok: report.ok,
            code: report.ok ? "OK" : "ABSORB_PREEMPT",
            preempt: report,
          };
        }
        if (op === "partialTimer") {
          /* 只跑半份影子这条注入。不把结果写成门禁通过。 */
          const report = await RuntimeRoot.Hardware.Cpu.collectPartialTimer();
          return {
            ok: report.observed,
            code: report.observed ? "PARTIAL_OBSERVED" : "PARTIAL_STOPPED",
            message: report.note,
            irqStack: report.irqStack,
            elapsedMs: report.elapsedMs,
            coreState: report.coreState,
            preempt: report,
          };
        }
        if (op === "wakeProbe") {
          const count = readCommandNumber(record["count"]);
          if (count === null || count < 256 || count > 1024) {
            return { ok: false, code: "INVALID_COMMAND" };
          }
          /* 只调用测量探针。核心先停在让出上才记一次唤醒。 */
          const report = await RuntimeRoot.Hardware.Cpu.collectWakeLatency(count);
          return {
            ok: report.ok,
            code: report.ok ? "OK" : "WAKE_PROBE",
            wake: report,
          };
        }
        if (op === "preemptRounds") {
          const cpu = readCommandNumber(record["cpu"]);
          const count = readCommandNumber(record["count"]);
          if (cpu === null || count === null || count < 1 || count > 10000) {
            return { ok: false, code: "INVALID_COMMAND" };
          }
          /* 每一次都走正在取指的 preempt。恢复失败就停，不把没发生的次数算进去。 */
          let resumed = 0;
          for (let index = 0; index < count; index += 1) {
            const ran = await RuntimeRoot.Hardware.Cpu.cycleRunningPreempt(cpu);
            if (!ran) {
              break;
            }
            resumed += 1;
          }
          return {
            ok: true,
            code: "OK",
            rounds: resumed,
            preempt: PreemptLatencyRoot.Hardware.Cpu.preemptLatency(),
          };
        }
        if (op === "publishCores") {
          /* 全部声明核一起交回私有缓存。进度字还在核心缓冲里时，宿主直接读仍是旧值。 */
          const count = provider.CoreCount;
          const flags = new Array<string>(count).fill("0");
          const jobs: Promise<void>[] = [];
          for (let cpu = 0; cpu < count; cpu += 1) {
            const ordinal = cpu;
            jobs.push(publishDirtyBounded(ordinal, 2000).then((ok): void => {
              flags[ordinal] = ok ? "1" : "0";
            }));
          }
          await Promise.all(jobs);
          return { ok: true, code: "OK", message: flags.join("") };
        }
        if (op === "coreState") {
          const cpu = readCommandNumber(record["cpu"]);
          if (cpu === null) {
            return { ok: false, code: "INVALID_CPU" };
          }
          const state = debugCoreState(cpu);
          if (state === null) {
            return { ok: false, code: "CORE_NOT_MOUNTED" };
          }
          /* 定时器标志和 maybeTimer 的返回记录都在取指循环里。这里只读，不武装。 */
          const trace = guestTimerProbeTrace(cpu);
          return {
            ok: true,
            code: "OK",
            coreState: {
              ...state,
              timerArmed: guestTimerArmed(cpu),
              timerCalls: trace.calls,
              timerLast: trace.last,
              timerTransitions: trace.transitions,
              timerCounts: trace.counts,
            },
          };
        }
        if (op === "smpStop") {
          const bytes = new Uint8Array(8);
          new DataView(bytes.buffer).setBigUint64(0, 1n, true);
          try {
            await RuntimeRoot.Hardware.Cpu.nativeWriteSpan(0, 1114112n + 500n * 64n, bytes);
            return { ok: true, code: "OK" };
          } catch (error) {
            return { ok: false, code: "SMP_STOP_FAILED", message: String(error) };
          }
        }
        if (op === "smpDeadline") {
          const iterations = readCommandNumber(record["iterations"]);
          if (iterations === null || iterations < 1 || iterations > 6000000) {
            return { ok: false, code: "SMP_DEADLINE_INVALID" };
          }
          const bytes = new Uint8Array(8);
          new DataView(bytes.buffer).setBigUint64(0, BigInt(iterations), true);
          try {
            await RuntimeRoot.Hardware.Cpu.nativeWriteSpan(0, 1114112n + 500n * 64n, bytes);
            return { ok: true, code: "OK" };
          } catch (error) {
            return { ok: false, code: "SMP_DEADLINE_FAILED", message: String(error) };
          }
        }
        if (op === "zapState") {
          const cpu = readCommandNumber(record["cpu"]);
          if (cpu === null) {
            return { ok: false, code: "INVALID_CPU" };
          }
          const state = debugZapState(cpu);
          return state === null
            ? { ok: false, code: "ZAP_NOT_MOUNTED" }
            : { ok: true, code: "OK", zapState: state };
        }
        if (op === "reseatAp") {
          const cpu = readCommandNumber(record["cpu"]);
          const encoded = record["imageBase64"];
          if (cpu !== 3 || typeof encoded !== "string") {
            return { ok: false, code: "RESEAT_UNAVAILABLE" };
          }
          let image: Uint8Array;
          try {
            image = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
          } catch {
            return { ok: false, code: "RESEAT_IMAGE" };
          }
          /* 与 CPU install/seat 共用 ImageContract 严格校验和有效 imageBytes 预算；
             不合格的映像在释放核心 3 之前就拒绝，原程序与 Shell 保持原样。 */
          let inspection;
          try {
            inspection = inspectImage(image, {
              role: "exec",
              maxEffectiveImageBytes: BigInt(ImageOctetLimit),
            });
          } catch {
            return { ok: false, code: "RESEAT_IMAGE" };
          }
          if (image.length < 12 || image.length > ImageOctetLimit) {
            return { ok: false, code: "RESEAT_IMAGE" };
          }
          const gate = supervisorOrdinal();
          if (gate === null || gate === 3) {
            return { ok: false, code: "RESEAT_UNAVAILABLE" };
          }
          if (inspection.format === "ZNB1") {
            if (inspection.native === null) {
              return { ok: false, code: "RESEAT_IMAGE" };
            }
            await nativeRelease(gate, 3n);
            await nativeInstallTestImage(gate, 3n, image);
            const status = await nativeApBootDirect(gate, 3);
            return {
              ok: status === 0,
              code: status === 0 ? "OK" : "AP_RESEAT_FAILED",
              status,
              format: "ZNB1",
              imageBytes: inspection.effectiveImageBytes.toString(),
            };
          }
          if (inspection.format === "ZBIN") {
            if (!inspection.executable || !inspection.loadable || inspection.kind !== 1
              || inspection.zbin === null || inspection.plan === null) {
              return { ok: false, code: "RESEAT_IMAGE" };
            }
            let status = -1;
            try {
              /* 候选解析/规划/分配在释放旧核心 3 之前完成；失败保持旧程序与只读映射。 */
              await nativeInstallTestZbinImage(gate, 3n, image);
              status = await nativeApBootDirect(gate, 3);
            } catch (error: unknown) {
              return {
                ok: false,
                code: "RESEAT_FAILED",
                message: error instanceof Error ? error.message : String(error),
              };
            }
            const report = zcp3CoreReport(3);
            let dataHex: string | null = null;
            try {
              const address = zcp3ExportAddress(3, null, "data_out");
              if (address !== null) {
                dataHex = hexOf(readZcp3Memory(3, address, 32));
              }
            } catch {
              dataHex = null;
            }
            return {
              ok: status === 0,
              code: status === 0 ? "OK" : "AP_RESEAT_FAILED",
              status,
              format: "ZBIN",
              imageBytes: inspection.effectiveImageBytes.toString(),
              readonlyImage: inspection.readOnlyImage,
              zcp3: report,
              dataHex,
            };
          }
          return { ok: false, code: "RESEAT_IMAGE" };
        }
        if (op === "zbinState") {
          const cpu = readCommandNumber(record["cpu"]);
          if (cpu === null) {
            return { ok: false, code: "INVALID_CPU" };
          }
          const report = zcp3CoreReport(cpu);
          let dataHex: string | null = null;
          const symbol = record["symbol"];
          if (report !== null && typeof symbol === "string") {
            const moduleName = typeof record["module"] === "string" ? record["module"] : null;
            const address = zcp3ExportAddress(cpu, moduleName, symbol);
            if (address !== null) {
              const length = readCommandNumber(record["length"]) ?? 32;
              if (length >= 1 && length <= 4096) {
                try {
                  dataHex = hexOf(readZcp3Memory(cpu, address, length));
                } catch {
                  dataHex = null;
                }
              }
            }
          }
          return { ok: true, code: "OK", coreState: debugCoreState(cpu), zbinState: report, dataHex };
        }
        if (op === "guestSpan") {
          const cpu = readCommandNumber(record["cpu"]);
          const offsetBits = readCommandNumber(record["offsetBits"]);
          const length = readCommandNumber(record["length"]);
          if (cpu === null || offsetBits === null || length === null
            || offsetBits < 0 || length < 1 || length > 4096) {
            return { ok: false, code: "GUEST_SPAN_INVALID" };
          }
          const base = CoreApBoot.KcpuBaseBits(cpu) + BigInt(offsetBits);
          const bytes = await nativeReadSpan(cpu, base, length);
          if (bytes.length !== length) {
            return { ok: false, code: "GUEST_SPAN_FAILED" };
          }
          return { ok: true, code: "OK", guestHex: hexOf(bytes) };
        }
        if (op === "zapPageBase") {
          const cpu = readCommandNumber(record["cpu"]);
          if (cpu === null) {
            return { ok: false, code: "ZAP_PAGE_INVALID" };
          }
          const page = zapTrapPage(cpu);
          return page === null
            ? { ok: false, code: "ZAP_PAGE_UNAVAILABLE" }
            : { ok: true, code: "OK", zapPageBase: page };
        }
        if (op === "zapPage") {
          const cpu = readCommandNumber(record["cpu"]);
          const offsetBits = readCommandNumber(record["offsetBits"]);
          const length = readCommandNumber(record["length"]);
          if (cpu === null || offsetBits === null || length === null
            || offsetBits < 0 || length < 1 || length > 4096) {
            return { ok: false, code: "ZAP_PAGE_INVALID" };
          }
          const page = zapTrapPage(cpu);
          if (page === null) {
            return { ok: false, code: "ZAP_PAGE_UNAVAILABLE" };
          }
          for (let attempt = 0; attempt < 20; attempt += 1) {
            try {
              await publishDirty(cpu);
              const bytes = await nativeReadSpan(cpu, page + BigInt(offsetBits), length);
              if (bytes.length === length) {
                return { ok: true, code: "OK", guestHex: hexOf(bytes), zapPageBase: page };
              }
            } catch {
              /* Core may still be parked in a syscall; retry after a turn. */
            }
            await new Promise<void>((resolve): void => {
              setTimeout(resolve, 10);
            });
          }
          return { ok: false, code: "ZAP_PAGE_FAILED", zapPageBase: page };
        }
        if (op === "mmioPriv") {
          const cpu = readCommandNumber(record["cpu"]);
          if (cpu === null) {
            return { ok: false, code: "INVALID_CPU" };
          }
          const base = CompatProbeBase;
          const savedFrame = readNativeFrame(cpu);
          const savedWindow = readNativeWindow(cpu);
          try {
            for (let attempt = 0; attempt < 100 && !coreIsHalted(cpu); attempt += 1) {
              await new Promise<void>((resolve): void => { setTimeout(resolve, 10); });
            }
            await nativeBound(0, BigInt(cpu), CompatTailOrigin, BigInt(CompatSpaceBytes) * 8n);
            const image = Uint8Array.from([0x0f, 0x3e, 0x27, 0x01, 0x00, 0x00, 0xf4]);
            const state = freshNativeState(base);
            state.compat = true;
            state.reg[0] = 0xffff0000n;
            state.reg[1] = 1n;
            state.reg[NativeRsp] = 0x1000n;
            const stopped = await runNativeOnCore(cpu, image, state, base);
            return {
              ok: stopped.kind === "fault",
              code: stopped.kind,
              message: stopped.kind === "fault" ? "user MMIO store faulted" : "user MMIO store was not rejected",
            };
          } finally {
            adoptNativeFrame(cpu, savedFrame);
            if (savedWindow !== null) {
              noteNativeWindow(cpu, savedWindow);
            } else {
              clearNativeWindow(cpu);
            }
            await nativeBound(
              0,
              BigInt(cpu),
              CoreApBoot.StartupWindowBaseBits(cpu),
              CoreApBoot.StartupWindowBits,
            );
          }
        }
        if (op === "upriv") {
          const cpu = readCommandNumber(record["cpu"]);
          if (cpu === null) {
            return { ok: false, code: "INVALID_CPU" };
          }
          const before = cpuIrqSnapshot();
          const ops = await runCompatIrqPriv(cpu, 31);
          const after = cpuIrqSnapshot();
          const snapshotKey = (value: unknown): string => JSON.stringify(
            value,
            (_key, item: unknown) => typeof item === "bigint" ? item.toString() : item,
          );
          const unchanged = snapshotKey(before) === snapshotKey(after);
          const expectedRip = CompatProbeBase + 160n;
          const allFault = ops.length === 4
            && ops.every((item) => item.fault
              && item.code === "fault"
              && item.dest === 0x5a5an
              && item.rip === expectedRip);
          const beforeCpu = before.cpus.find((item) => item.cpu === cpu);
          const afterCpu = after.cpus.find((item) => item.cpu === cpu);
          return {
            ok: allFault && unchanged,
            code: !allFault ? "PRIV_MISSED" : unchanged ? "PRIV_OK" : "PRIV_STATE_CHANGED",
            compatOps: ops,
            compatBase: CompatProbeBase,
            ...(beforeCpu === undefined ? {} : { compatBefore: beforeCpu }),
            ...(afterCpu === undefined ? {} : { compatAfter: afterCpu }),
            compatControllerBefore: before.controller,
            compatControllerAfter: after.controller,
            compatUnchanged: unchanged,
          };
        }
        return null;
      }

      /**
       * M2a host-only test bridge. The command is validated in CpuIrq; this
       * function only supplies CPU runtime hooks (schedule, TVBR tamper, guest
       * counter read). Not a guest ABI.
       */
      function onIrqTest(record: Record<string, unknown>): void {
        const id = record["id"];
        if (typeof id !== "number" || !Number.isInteger(id)) {
          return;
        }
        const delay = (ms: number): Promise<void> => new Promise((resolve): void => {
          setTimeout(resolve, ms);
        });
        const writeTvbr = async (cpu: number, vector: number, pc: bigint, flags: bigint): Promise<number> => {
          let status = -1;
          for (let attempt = 0; attempt < 20; attempt += 1) {
            status = await nativeTestSetTvbrEntry(cpu, vector, pc, flags);
            if (status === 0) {
              return 0;
            }
            await delay(10);
          }
          return status;
        };
        const command = record["command"];
        void runCpuIrqTest(command, {
          schedule: (cpu: number): void => {
            scheduleIrq(cpu);
          },
          setTvbrEntry: (cpu: number, vector: number, pc: bigint, flags: bigint): Promise<number> => (
            writeTvbr(cpu, vector, pc, flags)
          ),
          restoreTvbrEntry: (cpu: number, vector: number): Promise<number> => (
            writeTvbr(cpu, vector, nativeZirqEntry(cpu), 3n)
          ),
          readGuestWord: async (cpu: number, offsetBits: number): Promise<bigint | null> => {
            try {
              for (let attempt = 0; attempt < 4; attempt += 1) {
                try {
                  await publishDirty(cpu);
                  break;
                } catch {
                  await delay(10);
                }
              }
              const base = CoreApBoot.KcpuBaseBits(cpu);
              const bytes = await nativeReadSpan(cpu, base + BigInt(offsetBits), 8);
              if (bytes.length !== 8) {
                return null;
              }
              let value = 0n;
              for (let index = 0; index < 8; index += 1) {
                value |= BigInt(bytes[index] ?? 0) << BigInt(index * 8);
              }
              return value;
            } catch {
              return null;
            }
          },
          writeGuestWord: async (cpu: number, offsetBits: number, value: bigint): Promise<boolean> => {
            try {
              const base = CoreApBoot.KcpuBaseBits(cpu);
              const bytes = new Uint8Array(8);
              let word = BigInt.asUintN(64, value);
              for (let index = 0; index < 8; index += 1) {
                bytes[index] = Number(word & 0xffn);
                word >>= 8n;
              }
              await debugWriteSpan(cpu, base + BigInt(offsetBits), bytes);
              return true;
            } catch {
              return false;
            }
          },
          extra: extraIrqTest,
        }).then(
          (result): void => {
            globalThis.postMessage({ kind: IrqTestResultMessage, id, result });
          },
          (error: unknown): void => {
            globalThis.postMessage({
              kind: IrqTestResultMessage,
              id,
              result: { ok: false, code: "TEST_FAILED", message: error instanceof Error ? error.message : String(error) },
            });
          },
        );
      }

      /**
       * 在另一颗核心上跑一段指令。
       * 成功或失败都用 guest-done 送回，不用引导故障那条消息，避免客程序把固件循环打崩。
       */
      function onGuest(record: Record<string, unknown>): void {
        const ordinal = record["ordinal"];
        const ticket = record["ticket"];
        if (typeof ordinal !== "number" || typeof ticket !== "number") {
          postGuest(ticketOf(record), false, `${seatPrefix} the guest program is incomplete`, []);
          return;
        }
        let steps: InstructionRoot.Hardware.Cpu.CpuInstruction[];
        try {
          const parsed = stepsOf(record);
          if (parsed === null) {
            postGuest(ticket, false, `${seatPrefix} the guest program is incomplete`, []);
            return;
          }
          steps = parsed;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} the instructions could not be decoded`;
          postGuest(ticket, false, message, []);
          return;
        }
        void runBorrowed(ordinal, steps).then(
          (result): void => {
            postGuest(ticket, result.Ok, result.Message, result.Registers);
          },
          (error: unknown): void => {
            const message = error instanceof Error ? error.message : `${seatPrefix} the guest program failed`;
            postGuest(ticket, false, message, []);
          },
        );
      }

      function ticketOf(record: Record<string, unknown>): number {
        const ticket = record["ticket"];
        return typeof ticket === "number" ? ticket : 0;
      }

      /** Schedule an already-seated ZBIN/ZCP3 core and report when its run settles. */
      function onZbinSchedule(record: Record<string, unknown>): void {
        const ticket = ticketOf(record);
        const ordinal = readCommandNumber(record["ordinal"]);
        if (ordinal === null) {
          globalThis.postMessage({ kind: "zbin-scheduled", ticket, ok: false, message: `${seatPrefix} invalid zbin schedule core` });
          return;
        }
        let run: Promise<void>;
        try {
          schedule(ordinal);
          run = startedRun(ordinal);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} zbin schedule failed`;
          globalThis.postMessage({ kind: "zbin-scheduled", ticket, ok: false, message });
          return;
        }
        void run.then(
          (): void => {
            globalThis.postMessage({ kind: "zbin-scheduled", ticket, ok: true, message: "" });
          },
          (error: unknown): void => {
            const message = error instanceof Error ? error.message : `${seatPrefix} zbin run failed`;
            globalThis.postMessage({ kind: "zbin-scheduled", ticket, ok: false, message });
          },
        );
      }

      /** Host-only ZBIN/ZCP3 state/memory/export query for probes and diagnostics. */
      function onZbinQuery(record: Record<string, unknown>): void {
        const ticket = ticketOf(record);
        const ordinal = readCommandNumber(record["ordinal"]);
        if (ordinal === null) {
          globalThis.postMessage({ kind: "zbin-result", ticket, ok: false, message: `${seatPrefix} invalid zbin query core` });
          return;
        }
        const report = zcp3CoreReport(ordinal);
        if (report === null) {
          globalThis.postMessage({ kind: "zbin-result", ticket, ok: false, message: `${seatPrefix} core has no zbin program` });
          return;
        }
        let memoryHex: string | null = null;
        const address = record["address"];
        const length = record["length"];
        if (typeof address === "bigint" && typeof length === "number") {
          try {
            memoryHex = hexOf(readZcp3Memory(ordinal, address, length));
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} zbin memory read failed`;
            globalThis.postMessage({ kind: "zbin-result", ticket, ok: false, message, report });
            return;
          }
        }
        let exportAddress: string | null = null;
        const symbol = record["symbol"];
        if (typeof symbol === "string") {
          const module = record["module"];
          const moduleName = typeof module === "string" ? module : null;
          const resolved = zcp3ExportAddress(ordinal, moduleName, symbol);
          exportAddress = resolved === null ? null : `0x${resolved.toString(16)}`;
        }
        globalThis.postMessage({
          kind: "zbin-result",
          ticket,
          ok: true,
          report,
          memoryHex,
          exportAddress,
        });
      }

      function postGuest(ticket: number, ok: boolean, message: string, registers: readonly bigint[]): void {
        globalThis.postMessage({
          kind: "guest-done",
          ticket,
          ok,
          message,
          registers,
        });
      }
    }
  }
}
