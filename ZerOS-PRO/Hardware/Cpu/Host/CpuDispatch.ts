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
import { ZerOS as ImageContractRoot } from "../Native/ImageContract";
import { ZerOS as MailboxRoot } from "../../Motherboard/Host/Mailbox";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as CoreApBootRoot } from "../../Machine/ApBoot.cores.generated";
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
      const parkInstalledFaults = RuntimeRoot.Hardware.Cpu.parkInstalledFaults;
      const presentFaultFrame = RuntimeRoot.Hardware.Cpu.presentFaultFrame;
      const releaseGateWait = RuntimeRoot.Hardware.Cpu.releaseGateWait;
      const seatZbinImage = RuntimeRoot.Hardware.Cpu.seatZbinImage;
      const nativeInstallTestZbinImage = RuntimeRoot.Hardware.Cpu.nativeInstallTestZbinImage;
      const zcp3CoreReport = RuntimeRoot.Hardware.Cpu.zcp3CoreReport;
      const readZcp3Memory = RuntimeRoot.Hardware.Cpu.readZcp3Memory;
      const zcp3ExportAddress = RuntimeRoot.Hardware.Cpu.zcp3ExportAddress;
      const schedule = RuntimeRoot.Hardware.Cpu.schedule;
      const startedRun = RuntimeRoot.Hardware.Cpu.startedRun;
      const attachTracePage = TracePageRoot.Hardware.Diagnostics.attachTracePage;
      const detachTracePage = TracePageRoot.Hardware.Diagnostics.detachTracePage;
      const attachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.attachPerfProbePage;
      const detachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.detachPerfProbePage;
      const perfProbeEnabled = PerfProbeRoot.Hardware.Diagnostics.perfProbeEnabled;
      const notePerfProbeActive = RuntimeRoot.Hardware.Cpu.notePerfProbeActive;
      const IrqTestMessage = MailboxRoot.Hardware.Motherboard.MailMessage.IrqTest;
      const IrqTestResultMessage = MailboxRoot.Hardware.Motherboard.MailMessage.IrqTestResult;
      const EntropyLineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.EntropyLine;
      const ClockLineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.ClockLine;
      const Zxd2LineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.Zxd2Line;
      const runCpuIrqTest = CpuIrqRoot.Hardware.Cpu.runCpuIrqTest;
      const noteDeviceLevel = CpuIrqRoot.Hardware.Cpu.noteDeviceLevel;
      const scheduleIrq = RuntimeRoot.Hardware.Cpu.scheduleIrq;
      const busByteAddress = RuntimeRoot.Hardware.Cpu.busByteAddress;
      const nativeReadSpan = RuntimeRoot.Hardware.Cpu.nativeReadSpan;
      const debugWriteSpan = RuntimeRoot.Hardware.Cpu.debugWriteSpan;
      const publishDirty = RuntimeRoot.Hardware.Cpu.publishDirty;
      const publishDirtyBounded = RuntimeRoot.Hardware.Cpu.publishDirtyBounded;
      const nativeTestSetTvbrEntry = RuntimeRoot.Hardware.Cpu.nativeTestSetTvbrEntry;
      const nativeZirqEntry = RuntimeRoot.Hardware.Cpu.nativeZirqEntry;
      const supervisorOrdinal = RuntimeRoot.Hardware.Cpu.supervisorOrdinal;
      const ImageOctetLimit = RuntimeRoot.Hardware.Cpu.ImageOctetLimit;
      const inspectImage = ImageContractRoot.Hardware.Cpu.inspectImage;
      const nativeApBootDirect = RuntimeRoot.Hardware.Cpu.nativeApBootDirect;
      const debugCoreState = RuntimeRoot.Hardware.Cpu.debugCoreState;
      type CpuIrqTestResult = CpuIrqRoot.Hardware.Cpu.CpuIrqTestResult;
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
        const memoryPort = record["memoryPort"];
        if (memoryPort instanceof MessagePort) {
          bindNativeMemoryPort(memoryPort);
        }
        const syncMemoryControl = record["syncMemoryControl"];
        const syncMemoryLane = record["syncMemoryLane"];
        const clockPage = record["clockReadPage"];
        if (syncMemoryControl instanceof SharedArrayBuffer && syncMemoryLane instanceof SharedArrayBuffer) {
          bindMachineMemoryBridge(syncMemoryControl, syncMemoryLane,
            clockPage instanceof SharedArrayBuffer && memoryPort instanceof MessagePort ? clockPage : undefined);
        } else {
          RuntimeRoot.Hardware.Cpu.unbindMachineMemoryBridge();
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

      function loadBinary(record: Record<string, unknown>, ordinal: number, run: boolean): void {
        const binary = record["binary"];
        const libraries = readLibraries(record["libraries"]);
        if (!(binary instanceof Uint8Array) || libraries === null || record["lines"] !== undefined) {
          postFault(`${seatPrefix} expected a complete ZBIN executable`);
          return;
        }
        try {
          seatZbinImage(ordinal, binary, libraries, record["firmware"] === true);
          if (!run) {
            globalThis.postMessage({ kind: "ok" });
            return;
          }
          schedule(ordinal);
          void startedRun(ordinal).then(
            (): void => { globalThis.postMessage({ kind: "ok" }); },
            (error: unknown): void => { postFault(error instanceof Error ? error.message : "ZBIN run failed"); },
          );
        } catch (error: unknown) {
          postFault(error instanceof Error ? error.message : "ZBIN install failed");
        }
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
        void presentFaultFrame(record["lines"]).then(
          (): void => {
            postFaultFrame(true, "");
          },
          (error: unknown): void => {
            const message = error instanceof Error ? error.message : "fault picture was not drawn";
            postFaultFrame(false, message);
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
          loadBinary(record, 0, true);
          return;
        }
        if (kind === "fault-frame") {
          onFaultFrame(record);
          return;
        }
        if (kind === "seat") {
          const ordinal = record["ordinal"];
          if (typeof ordinal === "number" && Number.isInteger(ordinal)) loadBinary(record, ordinal, false);
          else postFault("invalid target core");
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
        if (op === "wakeLatency") {
          return { ok: true, code: "OK", wake: WakeLatencyRoot.Hardware.Cpu.wakeLatency() };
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
          return { ok: true, code: "OK", coreState: state };
        }
        if (op === "smpStop") {
          const bytes = new Uint8Array(8);
          new DataView(bytes.buffer).setBigUint64(0, 1n, true);
          try {
            await RuntimeRoot.Hardware.Cpu.nativeWriteSpan(0, 139264n + 500n * 8n, bytes);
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
            await RuntimeRoot.Hardware.Cpu.nativeWriteSpan(0, 139264n + 500n * 8n, bytes);
            return { ok: true, code: "OK" };
          } catch (error) {
            return { ok: false, code: "SMP_DEADLINE_FAILED", message: String(error) };
          }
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
          if (!inspection.executable || !inspection.loadable || inspection.kind !== 1
            || inspection.plan === null) {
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
          const offsetBytes = readCommandNumber(record["offsetBytes"]);
          const length = readCommandNumber(record["length"]);
          if (cpu === null || offsetBytes === null || length === null
            || offsetBytes < 0 || length < 1 || length > 4096) {
            return { ok: false, code: "GUEST_SPAN_INVALID" };
          }
          const base = busByteAddress(CoreApBoot.KcpuBaseBits(cpu)) + BigInt(offsetBytes);
          const bytes = await nativeReadSpan(cpu, base, length);
          if (bytes.length !== length) {
            return { ok: false, code: "GUEST_SPAN_FAILED" };
          }
          return { ok: true, code: "OK", guestHex: hexOf(bytes) };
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
          readGuestWord: async (cpu: number, offsetBytes: number): Promise<bigint | null> => {
            try {
              for (let attempt = 0; attempt < 4; attempt += 1) {
                try {
                  await publishDirty(cpu);
                  break;
                } catch {
                  await delay(10);
                }
              }
              const base = busByteAddress(CoreApBoot.KcpuBaseBits(cpu));
              const bytes = await nativeReadSpan(cpu, base + BigInt(offsetBytes), 8);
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
          writeGuestWord: async (cpu: number, offsetBytes: number, value: bigint): Promise<boolean> => {
            try {
              const base = busByteAddress(CoreApBoot.KcpuBaseBits(cpu));
              const bytes = new Uint8Array(8);
              let word = BigInt.asUintN(64, value);
              for (let index = 0; index < 8; index += 1) {
                bytes[index] = Number(word & 0xffn);
                word >>= 8n;
              }
              await debugWriteSpan(cpu, base + BigInt(offsetBytes), bytes);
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

    }
  }
}
