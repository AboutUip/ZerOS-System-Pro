/**
 * @module ZerOS.Hardware.Motherboard.Motherboard
 * @description 主板在页面上的入口
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 页面只负责把主板线程拉起来并交给它上电。
 * 不导入内存实现，不等待内存测试。显示器因此不会被测试堵住。
 * 坐座、通道和协议名单都在主板线程里。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. Motherboard.Power
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as MailboxRoot } from "../Host/Mailbox";
import { ZerOS as MetricPageRoot } from "../Host/MetricPage";
import { ZerOS as PageCoreStopRoot } from "../../Cpu/Host/PageCoreStop";
import { type ZerOS as StopRoot } from "../../Cpu/Structure/CoreStop";
import { ZerOS as QueuedWorkerRoot } from "../Host/QueuedWorker";
import { ZerOS as DebugLogRoot } from "../../Debug/Host/DebugLog";
import { ZerOS as DebugRunRoot } from "../../Debug/Host/DebugRun";
import { ZerOS as FlagRoot } from "../../Debug/Config/DebugFlag";
import { ZerOS as FaultRecordRoot } from "../../Cpu/Structure/FaultRecord";
import { ZerOS as SevereRoot } from "../../Debug/Host/SevereConsole";
import { ZerOS as BootTraceRoot } from "../../Debug/Host/BootTrace";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";
import { ZerOS as WorkerTraceRoot } from "../../Diagnostics/Host/WorkerTrace";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const MailMessage = MailboxRoot.Hardware.Motherboard.MailMessage;
      const noteCoreStop = PageCoreStopRoot.Hardware.Cpu.noteCoreStop;
      const rememberFault = DebugLogRoot.Hardware.Debug.rememberFault;
      const readFaults = DebugLogRoot.Hardware.Debug.readFaults;
      const lastFault = DebugLogRoot.Hardware.Debug.lastFault;
      const faultFromWire = FaultRecordRoot.Hardware.Cpu.faultFromWire;
      const debugRunDecision = DebugRunRoot.Hardware.Debug.debugRunDecision;
      const debugEnabled = FlagRoot.Hardware.Debug.debugEnabled;
      const reportSevere = SevereRoot.Hardware.Debug.reportSevere;
      const acceptBootMark = BootTraceRoot.Hardware.Debug.acceptBootMark;
      const traceHostReject = WorkerTraceRoot.Hardware.Diagnostics.traceHostReject;
      const TraceRejectSource = TraceOpRoot.Hardware.Diagnostics.TraceRejectSource;
      const TraceRejectReason = TraceOpRoot.Hardware.Diagnostics.TraceRejectReason;
      type FaultRecord = FaultRecordRoot.Hardware.Cpu.FaultRecord;
      type CoreStop = StopRoot.Hardware.Cpu.CoreStop;

      /** 主板线程。第一次上电时创建。 */
      let boardWorker: Worker | null = null;

      /** 页面已经把一次上电交出去。失败回报会把它清掉，以便再次通电。 */
      let powerAccepted = false;

      /** 主板、内存、CPU 和显卡都自检通过后，页面用来启动显示器自检。 */
      let checkedListener: (() => void) | null = null;

      /**
       * 显卡 Present 到达页面时调用。主板不在这里解释像素。
       * 像素和位图最多有一个。位图是稳态画面，像素是启动画面和页面主动要的那一帧。
       */
      let frameListener: ((
        frameWidth: number,
        frameHeight: number,
        pixels: Uint32Array | null,
        bitmap: ImageBitmap | null,
        originX?: number,
        originY?: number,
        scroll?: readonly number[],
      ) => void) | null = null;

      /**
       * 显卡换成新的帧尺寸时调用。页面再把同一组宽高交给显示器。
       * follow 为真表示这次是 auto 的客户区。ticket 对不上时页面丢掉过期答复。
       */
      let panelListener: ((width: number, height: number, follow: boolean, ticket: number | null) => void) | null = null;

      /** 固件进入 auto，还没有像素。页面去量窗口客户区。 */
      let panelArmListener: (() => void) | null = null;

      /** 固件写下调试开关时调用。页面挂上或摘掉入口，并把这一位写入 /boot/debug。 */
      let debugSwitchListener: ((on: boolean) => void) | null = null;

      /** 一次扩展口交换的成功回调。同时只允许一路，避免两段结果对错号。 */
      let exchangeWait: ((word: bigint) => void) | null = null;

      /** 同一次交换失败时调用。 */
      let exchangeFail: ((error: Error) => void) | null = null;

      /** 引导开始时画出 logo 的指令。 */
      let logoLines: readonly string[] | Uint8Array | null = null;

      /** 收尾之后交给 CPU 的指令。用来把入站整数转给扩展口，并在 F12 时进入设置画面。 */
      let driveLines: readonly string[] | Uint8Array | null = null;
      /** 核心 3 的装入程序。上电时只装入，不启动。 */
      let loaderLines: Uint8Array | null = null;
      /** 三份程序的源位置。没有对照表时是空数组，失败帧上的源位置就是 `-`。 */
      let logoSites: readonly (readonly [number, number, string, number, string])[] = [];
      let driveSites: readonly (readonly [number, number, string, number, string])[] = [];
      let loaderSites: readonly (readonly [number, number, string, number, string])[] = [];
      /** 一次调试运行的结果。同时只允许一路。 */
      let debugWait: ((text: string) => void) | null = null;

      /** 调试：等待主板线程读回内核窗口字节。 */
      let kernelWait: ((bytes: Uint8Array) => void) | null = null;

      /** M2a host-only test：一次 IRQ 测试命令的答复。 */
      interface IrqTestPending {
        readonly id: number;
        readonly resolve: (result: unknown) => void;
        readonly reject: (error: Error) => void;
      }
      let irqTestWait: IrqTestPending | null = null;
      let irqTestSeq = 0;

      interface G3rPending {
        readonly id: number;
        readonly resolve: (value: unknown) => void;
        readonly reject: (error: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }
      const g3rPending = new Map<number, G3rPending>();
      let g3rSeq = 0;

      function g3rRequest(kind: string, payload: Record<string, unknown>): Promise<unknown> {
        g3rSeq += 1;
        const id = g3rSeq;
        return new Promise((resolve, reject): void => {
          const timer = setTimeout((): void => {
            if (g3rPending.delete(id)) {
              reject(new Error("[ZerOS.Hardware.Motherboard.Motherboard] g3r request timed out"));
            }
          }, 35000);
          g3rPending.set(id, { id, resolve, reject, timer });
          try {
            sendBoard({ ...payload, kind, id });
          } catch (error) {
            const entry = g3rPending.get(id);
            if (entry !== undefined) {
              clearTimeout(entry.timer);
              g3rPending.delete(id);
            }
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      }

      function messageData(event: MessageEvent): unknown {
        return event.data as unknown;
      }

      function asRecord(data: unknown): Record<string, unknown> | null {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return null;
        }
        return data as Record<string, unknown>;
      }

      /** postMessage 同步失败的原因编号。只区分能稳定认出的几类，不存原句。 */
      function sendFailureReason(error: unknown): number {
        if (error instanceof Error) {
          if (error.name === "DataCloneError") {
            return TraceRejectReason.Clone;
          }
          if (error.name === "InvalidStateError") {
            return TraceRejectReason.Shape;
          }
        }
        return TraceRejectReason.Unknown;
      }

      /**
       * 页面到主板线程的唯一发送口。
       * 同步失败时先清掉对应的等待状态，再记一条拒绝并抛回调用方；
       * 不能留下已经置位的 powerAccepted/debugWait/exchangeWait 让下一次永远被拒。
       */
      function sendBoard(message: Record<string, unknown>): void {
        try {
          ensureBoard().postMessage(message);
        } catch (error: unknown) {
          const kind = message["kind"];
          if (kind === MailMessage.Power) {
            powerAccepted = false;
          }
          if (kind === MailMessage.DebugRun) {
            debugWait = null;
          }
          if (kind === MailMessage.KernelRead) {
            kernelWait = null;
          }
          if (kind === MailMessage.IrqTest) {
            const pending = irqTestWait;
            irqTestWait = null;
            pending?.reject(error instanceof Error ? error : new Error(String(error)));
          }
          if (kind === MailMessage.Exchange) {
            exchangeWait = null;
            exchangeFail = null;
          }
          traceHostReject(TraceRejectSource.Page, sendFailureReason(error));
          throw error;
        }
      }

      /** 主板线程停下时，页面侧还在等的两类结果不能永久挂着。 */
      function failPendingBoardWork(): void {
        powerAccepted = false;
        const rejectExchange = exchangeFail;
        exchangeWait = null;
        exchangeFail = null;
        rejectExchange?.(new Error("[ZerOS.Hardware.Motherboard.Motherboard] 主板线程停了"));
        const finishDebug = debugWait;
        debugWait = null;
        finishDebug?.("debug run was interrupted");
        const pendingIrqTest = irqTestWait;
        irqTestWait = null;
        pendingIrqTest?.reject(new Error("[ZerOS.Hardware.Motherboard.Motherboard] 主板线程停了"));
        for (const pending of g3rPending.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error("[ZerOS.Hardware.Motherboard.Motherboard] 主板线程停了"));
        }
        g3rPending.clear();
      }

      /** 主板线程报回来的失败。页面不把它变成同步异常，因为 Power 已经返回。 */
      function onBoardMessage(event: MessageEvent): void {
        const record = asRecord(messageData(event));
        if (record === null) {
          return;
        }
        const kind = record["kind"];
        const message = record["message"];
        if (kind === MailMessage.Trace) {
          return;
        }
        if (kind === MailMessage.Metrics) {
          const buffer = record["buffer"];
          /* 挂上主板那一块。长度不对就保持未挂，显示器的拍号继续写不进去。 */
          if (buffer instanceof SharedArrayBuffer) {
            MetricPageRoot.Hardware.Motherboard.attachMetricPage(buffer);
          }
          return;
        }
        if (kind === MailMessage.BootMark) {
          const name = record["name"];
          const at = record["at"];
          /* 主板线程打的点送到这里才进表。页面自己打的点不走这条消息。 */
          if (typeof name === "string" && typeof at === "number") {
            acceptBootMark(name, at);
          }
          return;
        }
        if (kind === MailMessage.CoreStop) {
          const ordinal = record["ordinal"];
          const reason = record["reason"];
          const index = record["index"];
          const op = record["op"];
          const detail = record["detail"];
          /* 只留在页面上。不写客程序能读的内存，也不交给引导画面。 */
          if (typeof ordinal === "number" && typeof reason === "number" && typeof index === "number" && typeof op === "string" && typeof detail === "string") {
            noteCoreStop({
              Core: ordinal,
              Reason: reason,
              Index: index,
              Op: op,
              Detail: detail,
              At: typeof record["at"] === "number" ? record["at"] : 0,
              Snapshot: (record["snapshot"] ?? null) as CoreStop["Snapshot"],
            });
          }
          return;
        }
        if (kind === MailMessage.PanelSize) {
          const width = record["width"];
          const height = record["height"];
          if (typeof width === "number" && typeof height === "number") {
            const follow = record["follow"] === true;
            const ticket = record["ticket"];
            const replyTicket = typeof ticket === "number" && Number.isInteger(ticket) ? ticket : null;
            panelListener?.(width, height, follow, replyTicket);
          }
          return;
        }
        if (kind === MailMessage.PanelFollow) {
          panelArmListener?.();
          return;
        }
        if (kind === MailMessage.DebugSwitch) {
          const on = record["on"];
          if (typeof on === "boolean") {
            debugSwitchListener?.(on);
          }
          return;
        }
        if (kind === MailMessage.Frame) {
          const frameWidth = record["frameWidth"];
          const frameHeight = record["frameHeight"];
          const pixels = record["pixels"];
          const bitmap = record["bitmap"];
          const originX = record["originX"];
          const originY = record["originY"];
          const scroll = record["scroll"];
          const listener = frameListener;
          if (typeof frameWidth !== "number" || typeof frameHeight !== "number" || listener === null) {
            if (bitmap instanceof ImageBitmap) {
              bitmap.close();
            }
            return;
          }
          if (bitmap instanceof ImageBitmap) {
            listener(
              frameWidth,
              frameHeight,
              null,
              bitmap,
              typeof originX === "number" ? originX : 0,
              typeof originY === "number" ? originY : 0,
              Array.isArray(scroll) ? scroll.filter((item): item is number => typeof item === "number") : [],
            );
            return;
          }
          if (pixels instanceof Uint32Array) {
            listener(frameWidth, frameHeight, pixels, null);
            return;
          }
          const bands = Array.isArray(scroll) ? scroll.filter((item): item is number => typeof item === "number") : [];
          if (bands.length >= 4) {
            listener(frameWidth, frameHeight, null, null, 0, 0, bands);
          }
          return;
        }
        if (kind === MailMessage.ExchangeResult) {
          const word = record["word"];
          const failure = record["message"];
          const resolve = exchangeWait;
          const reject = exchangeFail;
          exchangeWait = null;
          exchangeFail = null;
          if (typeof failure === "string" && failure.length > 0) {
            reject?.(new Error(failure));
            return;
          }
          if (typeof word === "bigint") {
            resolve?.(word);
          }
          return;
        }
        if (kind === MailMessage.Checked) {
          const listener = checkedListener;
          checkedListener = null;
          listener?.();
          return;
        }
        if (kind === MailMessage.FaultLog && typeof message === "string") {
          rememberFault(faultFromWire(record));
          return;
        }
        if (kind === MailMessage.KernelBytes) {
          const bytes = record["bytes"];
          const wait = kernelWait;
          kernelWait = null;
          wait?.(bytes instanceof Uint8Array ? bytes : new Uint8Array(0));
          return;
        }
        if (kind === MailMessage.IrqTestResult) {
          const pending = irqTestWait;
          irqTestWait = null;
          if (pending !== null && record["id"] === pending.id) {
            pending.resolve(record["result"] ?? { ok: false, code: "NO_RESULT" });
          } else {
            pending?.reject(new Error("[ZerOS.Hardware.Motherboard.Motherboard] IRQ test reply mismatch"));
          }
          return;
        }
        if (kind === MailMessage.G3rDiagnosticsResult || kind === MailMessage.G3rLoseDeviceResult) {
          const id = record["id"];
          if (typeof id !== "number") {
            return;
          }
          const pending = g3rPending.get(id);
          if (pending === undefined) {
            return;
          }
          clearTimeout(pending.timer);
          g3rPending.delete(id);
          const failure = record["error"];
          if (typeof failure === "string" && failure.length > 0) {
            pending.reject(new Error(failure));
            return;
          }
          pending.resolve(record["data"] ?? null);
          return;
        }
        if (kind === MailMessage.DebugResult && typeof message === "string") {
          const wait = debugWait;
          debugWait = null;
          wait?.(message);
          return;
        }
        if (kind !== MailMessage.Fault || typeof message !== "string") {
          return;
        }
        rememberFault(faultFromWire(record));
        powerAccepted = false;
        if (record["window"] === false) {
          reportSevere(message);
        }
      }

      function ensureBoard(): Worker {
        if (boardWorker === null) {
          boardWorker = QueuedWorkerRoot.Hardware.Motherboard.openBoardWorker();
          /* 只用 addEventListener；onmessage 仍留给现有的板级消息处理。 */
          boardWorker.addEventListener("error", (): void => {
            failPendingBoardWork();
          });
          boardWorker.onmessage = (event: MessageEvent): void => {
            onBoardMessage(event);
          };
        }
        return boardWorker;
      }

      /**
       * 这块主板。
       * 页面上的 `Power` 只启动主板线程。Boot 只调用它。
       */
      export const Motherboard = {
        /**
         * 给主板通电。
         * 调用立即返回。内存测试在内存线程里继续。已经交出去的一次上电不会重复提交。
         */
        Power(): void {
          if (powerAccepted) {
            return;
          }
          if (logoLines === null || driveLines === null || loaderLines === null) {
            return;
          }
          powerAccepted = true;
          let softwareGpu = false;
          try {
            const query = new URLSearchParams(globalThis.location.search);
            softwareGpu = query.get("gpu") === "software" || query.get("mode") === "software";
          } catch {
            softwareGpu = false;
          }
          sendBoard({
            kind: MailMessage.Power,
            softwareGpu,
            logo: logoLines,
            drive: driveLines,
            loader: loaderLines,
            logoSites,
            driveSites,
            loaderSites,
          });
        },

        /**
         * 把诊断页交给主板线程。null 表示摘掉。
         * 只有页面在调试开关打开时调用；开关关闭后不再写。
         */
        Trace(buffer: SharedArrayBuffer | null): void {
          sendBoard({ kind: MailMessage.TracePage, buffer });
        },

        /** 把性能探针页交给主板线程。null 表示摘掉；默认关闭时页面不会调用。 */
        PerfProbe(buffer: SharedArrayBuffer | null): void {
          sendBoard({ kind: MailMessage.PerfProbe, buffer });
        },

        /** 把一条序列化的 ZKP2 键盘事件交给主板输入环。 */
        PublishKeyboardWire(frame: Uint8Array): void {
          sendBoard({
            kind: MailMessage.KeyboardWire,
            bytes: frame.slice(),
          });
        },

        /** 把一条序列化的 ZPP2 指针事件交给主板输入环。 */
        PublishPointerWire(frame: Uint8Array): void {
          sendBoard({
            kind: MailMessage.PointerWire,
            bytes: frame.slice(),
          });
        },

        /** 报上当前面板的宽、高和刷新率。主板只记下这三个整数。 */
        PublishPanel(width: number, height: number, hertz: number): void {
          sendBoard({
            kind: MailMessage.Panel,
            width,
            height,
            hertz,
          });
        },

        /**
         * 请显卡换成客户区的整数宽高。
         * 只在 auto 时由页面调用。ticket 用来丢掉已经被新一次盖住的旧答复。
         */
        ResizeFrame(width: number, height: number, ticket: number): void {
          if (!Number.isInteger(width) || !Number.isInteger(height) || !Number.isInteger(ticket)) {
            return;
          }
          sendBoard({
            kind: MailMessage.HostResize,
            width,
            height,
            ticket,
          });
        },

        /**
         * 主板线程完成自身、内存和 CPU 的自检后调用。
         * 必须在 Power 之前登记。显示器不由主板导入。
         */
        WhenChecked(listener: () => void): void {
          checkedListener = listener;
        },

        /**
         * 向主板要显卡的 Present 副本。
         * 必须在面板自检之后调用。副本由 WhenFrame 接收。
         */
        Present(): void {
          sendBoard({ kind: MailMessage.Present });
        },

        /** 登记帧的接收者。显示器模块不由主板导入。像素和位图最多有一个。 */
        WhenFrame(listener: (
          frameWidth: number,
          frameHeight: number,
          pixels: Uint32Array | null,
          bitmap: ImageBitmap | null,
          originX?: number,
          originY?: number,
          scroll?: readonly number[],
        ) => void): void {
          frameListener = listener;
        },

        /** 登记帧尺寸变化。必须在 Power 之前调用，免得第一次换尺寸没人接。 */
        WhenPanel(listener: (width: number, height: number, follow: boolean, ticket: number | null) => void): void {
          panelListener = listener;
        },

        /** 登记 auto。必须在 Power 之前调用，固件启动时读到的那一次才接得到。 */
        WhenPanelArm(listener: () => void): void {
          panelArmListener = listener;
        },

        /** 登记固件调试开关。必须在 Power 之前调用，免得启动时写下的那一档没人接。 */
        WhenDebugSwitch(listener: (on: boolean) => void): void {
          debugSwitchListener = listener;
        },

        /**
         * 登记引导开始时的程序。必须在 Power 之前调用。
         * 字符串数组是 ZAP。Uint8Array 是无扩展名二进制，CPU 不再解析助记符。
         */
        SetLogo(lines: readonly string[] | Uint8Array): void {
          logoLines = lines;
        },

        /**
         * 登记收尾之后继续执行的程序。必须在 Power 之前调用。
         * 两种形态和 SetLogo 相同。
         */
        SetDrive(lines: readonly string[] | Uint8Array): void {
          driveLines = lines;
        },

        /**
         * 登记核心 3 的装入程序。必须在 Power 之前调用。
         * 只接受二进制。上电把它装进已停止的核心 3，固件稍后自己调度。
         */
        SetLoader(binary: Uint8Array): void {
          loaderLines = binary;
        },

        /**
         * 登记三份引导程序的源位置。必须在 Power 之前调用。
         * 对照表只用于失败帧上的文件名和行号，不参与执行。
         */
        SetDebugSites(
          logo: readonly (readonly [number, number, string, number, string])[],
          drive: readonly (readonly [number, number, string, number, string])[],
          loader: readonly (readonly [number, number, string, number, string])[],
        ): void {
          logoSites = logo;
          driveSites = drive;
          loaderSites = loader;
        },

        /** 最近的失败记录。调试入口打开时由它读出。平时页面自己不展示。 */
        Faults(): readonly FaultRecord[] {
          return readFaults();
        },

        /** 最近一条失败。还没有时是 null。 */
        LastFault(): FaultRecord | null {
          return lastFault();
        },

        /**
         * 在已经停止的 0 号核心上跑一段短 ZAP。
         * 开关关闭、文本不合法时立刻拒绝，不把消息送进机器。
         */
        DebugRun(lines: readonly string[]): Promise<string> {
          const on = debugEnabled();
          const decision = debugRunDecision(on, lines, true);
          if (decision !== "") {
            return Promise.resolve(decision);
          }
          return new Promise((resolve): void => {
            if (debugWait !== null) {
              resolve("debug run was refused");
              return;
            }
            debugWait = resolve;
            sendBoard({
              kind: MailMessage.DebugRun,
              lines,
              enabled: on,
            });
          });
        },

        /** 调试：读客机内核窗口的一段字节。只给页面诊断用。 */
        ReadKernel(address: number, length: number): Promise<Uint8Array> {
          return new Promise((resolve, reject) => {
            if (kernelWait !== null) {
              reject(new Error("[ZerOS.Hardware.Motherboard.Motherboard] 上一次内核读取还没回来"));
              return;
            }
            kernelWait = resolve;
            try {
              sendBoard({ kind: MailMessage.KernelRead, address, length });
            } catch (error) {
              kernelWait = null;
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          });
        },

        /**
         * M2a host-only test API：把一条 ZIRQ2/CPU IRQ 测试命令交给 CPU 线程。
         * 只由调试入口调用；不是客程序 ABI，也不进内核协议。
         */
        IrqTest(command: unknown): Promise<unknown> {
          return new Promise((resolve, reject) => {
            if (irqTestWait !== null) {
              reject(new Error("[ZerOS.Hardware.Motherboard.Motherboard] 上一次 IRQ 测试还没回来"));
              return;
            }
            irqTestSeq += 1;
            const pending: IrqTestPending = { id: irqTestSeq, resolve, reject };
            irqTestWait = pending;
            try {
              sendBoard({ kind: MailMessage.IrqTest, id: pending.id, command });
            } catch (error) {
              if (irqTestWait === pending) {
                irqTestWait = null;
              }
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          });
        },

        /** G3-R 验收：经主板线程读取显卡线程的字形/纹理/GPU/队列/预算计数。 */
        G3rDiagnostics(): Promise<Record<string, unknown> | null> {
          return g3rRequest(MailMessage.G3rDiagnostics, {})
            .then((data): Record<string, unknown> | null => asRecord(data));
        },

        /** G3-R 验收：触发真实设备销毁与重建探针。 */
        G3rLoseDevice(): Promise<Record<string, unknown> | null> {
          return g3rRequest(MailMessage.G3rLoseDevice, {})
            .then((data): Record<string, unknown> | null => asRecord(data));
        },

        /**
         * 向已经引导的扩展口交换一个 64 位字。
         * 页面不解释字节。沙盒测试用它把程序文本送进去，并读回状态和寄存器。
         */
        Exchange(index: number, direction: number, word: bigint): Promise<bigint> {
          return new Promise((resolve, reject) => {
            if (exchangeWait !== null) {
              reject(new Error("[ZerOS.Hardware.Motherboard.Motherboard] 上一次扩展口交换还没回来"));
              return;
            }
            exchangeWait = resolve;
            exchangeFail = reject;
            sendBoard({
              kind: MailMessage.Exchange,
              index,
              direction,
              word,
            });
          });
        },
      };
    }
  }
}
