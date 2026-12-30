/**
 * @module ZerOS.Hardware.Motherboard.BoardDispatch
 * @description 主板线程上的消息调度
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 页面只送来上电。这里调用主板运行时，失败时把原句送回页面。
 * 运行时、内存座和通道仍是独立文件。本文件不导入内存实现，也不导入显示器。
 * 锁页调试读走 CPU 与主板共用的 LockSharedPage，不把原子页写进普通内存。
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

import { ZerOS as ErrorPictureRoot } from "./ErrorPicture";
import { ZerOS as FaultDeliveryRoot } from "./FaultDelivery";
import { ZerOS as FaultRecordRoot } from "../../Cpu/Structure/FaultRecord";
import { ZerOS as DebugMapRoot } from "../../Debug/Host/DebugMap";
import { ZerOS as DebugRunRoot } from "../../Debug/Host/DebugRun";
import { ZerOS as BoardRuntimeRoot } from "../Bootstrap/BoardRuntime";
import { ZerOS as CpuSeatRoot } from "../Seat/CpuSeat";
import { ZerOS as DeviceBusSeatRoot } from "../Seat/DeviceBusSeat";
import { ZerOS as GpuSeatRoot } from "../Seat/GpuSeat";
import { ZerOS as MemoryLinkRoot } from "./MemoryLink";
import { ZerOS as MailboxRoot } from "./Mailbox";
import { ZerOS as PortRoot } from "../Slot/Expansion/ExpansionPort";
import { ZerOS as QueryRoot } from "./HardwareQuery";
import { ZerOS as BootTraceRoot } from "../../Debug/Host/BootTrace";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";
import { ZerOS as SmpLockRoot } from "../../Cpu/Native/SmpLockPage";
import { ZerOS as InputRingRoot } from "../../Input/Host/InputRingPage";
import { ZerOS as InputWireRoot } from "../../Input/Host/InputWirePublisher";
import { ZerOS as MetricPageRoot } from "./MetricPage";
import { ZerOS as MachineLayoutRoot } from "../../Machine/MachineLayout.generated";
import { ZerOS as ByteAddressRoot } from "../../Memory/Structure/ByteAddress";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const MailMessage = MailboxRoot.Hardware.Motherboard.MailMessage;
      const powerBoard = BoardRuntimeRoot.Hardware.Motherboard.powerBoard;
      const presentFrame = GpuSeatRoot.Hardware.Motherboard.presentFrame;
      const readGpuDiagnostics = GpuSeatRoot.Hardware.Motherboard.readGpuDiagnostics;
      const debugLoseGpuDevice = GpuSeatRoot.Hardware.Motherboard.debugLoseGpuDevice;
      const runInstructionLines = CpuSeatRoot.Hardware.Motherboard.runInstructionLines;
      const runFaultPicture = CpuSeatRoot.Hardware.Motherboard.runFaultPicture;
      const runInstructionBinary = CpuSeatRoot.Hardware.Motherboard.runInstructionBinary;
      const startResidentLines = CpuSeatRoot.Hardware.Motherboard.startResidentLines;
      const startResidentBinary = CpuSeatRoot.Hardware.Motherboard.startResidentBinary;
      const requestDebugRun = CpuSeatRoot.Hardware.Motherboard.requestDebugRun;
      const seatBinary = CpuSeatRoot.Hardware.Motherboard.seatBinary;
      const notePanel = QueryRoot.Hardware.Motherboard.notePanel;
      const panelInfo = QueryRoot.Hardware.Motherboard.panelInfo;
      const exchangePort = PortRoot.Hardware.Motherboard.Slot.Exchange;
      const sharedMemoryLink = MemoryLinkRoot.Hardware.Motherboard.sharedMemoryLink;
      const byteAddressOfBit = ByteAddressRoot.Hardware.Memory.byteAddressOfBit;
      const inputRingReadSpan = InputRingRoot.Hardware.Input.inputRingReadSpan;
      const initializeInputRings = InputRingRoot.Hardware.Input.initializeInputRings;
      const CompilerStaticAtBits = MachineLayoutRoot.Hardware.Machine.CompilerStaticAtBits;
      const CompilerStaticStrideBits = MachineLayoutRoot.Hardware.Machine.CompilerStaticStrideBits;
      const InputWirePublisher = InputWireRoot.Hardware.Input.InputWirePublisher;
      type InputWirePublisherType = InputWireRoot.Hardware.Input.InputWirePublisher;
      let keyboardPublisher: InputWirePublisherType | null = null;
      let pointerPublisher: InputWirePublisherType | null = null;
      let inputFlushTimer: ReturnType<typeof setTimeout> | null = null;
      let virtualFlushTimer: ReturnType<typeof setTimeout> | null = null;
      const VirtualFlushDelayMs = 1;
      const noteHostKeyAttention = MetricPageRoot.Hardware.Motherboard.raiseKeyAttention;
      const notifyKeyRing = CpuSeatRoot.Hardware.Motherboard.notifyCpuRing;
      const notifyInputAttention = CpuSeatRoot.Hardware.Motherboard.notifyCpuAttention;
      const noteHostForegroundBreak = CpuSeatRoot.Hardware.Motherboard.noteForegroundBreak;
      const bootDeviceBus = DeviceBusSeatRoot.Hardware.Motherboard.bootDeviceBus;
      const publishVirtualKeyboardFrame = DeviceBusSeatRoot.Hardware.Motherboard.publishVirtualKeyboardFrame;
      const publishVirtualPointerFrame = DeviceBusSeatRoot.Hardware.Motherboard.publishVirtualPointerFrame;
      const flushVirtualInputFrames = DeviceBusSeatRoot.Hardware.Motherboard.flushVirtualInputFrames;
      const pendingVirtualInputBytes = DeviceBusSeatRoot.Hardware.Motherboard.pendingVirtualInputBytes;

      function wakeBoardInput(): void {
        noteHostKeyAttention(true);
        notifyKeyRing();
      }

      function onKeyboardWirePushed(frame: Uint8Array): void {
        const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
        const key = Number(view.getBigUint64(24, true));
        const action = Number(view.getBigUint64(32, true));
        const modifiers = Number(view.getBigUint64(40, true));
        wakeBoardInput();
        if ((action === 1 || action === 3) && key === 0x06 && (modifiers & 2) !== 0) {
          noteHostForegroundBreak();
        }
      }

      function onPointerWirePushed(_frame: Uint8Array): void {
        notifyInputAttention();
      }

      function ensureInputPublishers(): void {
        initializeInputRings();
        bootDeviceBus();
        keyboardPublisher ??= new InputWirePublisher("keyboard", { onPushed: onKeyboardWirePushed });
        pointerPublisher ??= new InputWirePublisher("pointer", { onPushed: onPointerWirePushed });
      }

      function scheduleInputFlush(): void {
        if (inputFlushTimer !== null) {
          return;
        }
        inputFlushTimer = setTimeout((): void => {
          inputFlushTimer = null;
          flushInputPublishers();
        }, 20);
      }

      /* DeviceBus 大帧分片只在环满时等下一次重试；正常 <4 KiB 帧是立即写入，
         不经过这条 1 ms 定时器。禁止 100 ms 级粗轮询进入主路径。 */
      function scheduleVirtualFlush(): void {
        if (virtualFlushTimer !== null) {
          return;
        }
        virtualFlushTimer = setTimeout((): void => {
          virtualFlushTimer = null;
          flushVirtualInputFrames();
          if (pendingVirtualInputBytes() > 0) {
            scheduleVirtualFlush();
          }
        }, VirtualFlushDelayMs);
      }

      function flushInputPublishers(): void {
        let pending = 0;
        if (keyboardPublisher !== null) {
          keyboardPublisher.flush();
          pending += keyboardPublisher.pendingCount;
        }
        if (pointerPublisher !== null) {
          pointerPublisher.flush();
          pending += pointerPublisher.pendingCount;
        }
        flushVirtualInputFrames();
        if (pendingVirtualInputBytes() > 0) {
          scheduleVirtualFlush();
        }
        if (pending > 0) {
          scheduleInputFlush();
        }
      }

      function receiveKeyboardWire(record: Record<string, unknown>): void {
        const bytes = record["bytes"];
        if (!(bytes instanceof Uint8Array) || bytes.length < 56) {
          traceInstant(TraceOp.HostReject, TraceLayer.Host, -1, TraceRejectSource.Inbox, TraceRejectReason.Shape);
          return;
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const keySeq = Number(view.getBigUint64(0, true));
        const key = Number(view.getBigUint64(24, true));
        const action = Number(view.getBigUint64(32, true));
        perfMark(PerfProbeKind.HostKey, keySeq, key, action, 0);
        perfCounter(PerfProbeKind.HostKey);
        ensureInputPublishers();
        const mirrored = keyboardPublisher?.push(bytes) === true;
        // 两条传输各自背压。旧环暂时没有信用时，已交给 DeviceBus 的按键仍需唤醒输入核。
        if (publishVirtualKeyboardFrame(bytes) && !mirrored) {
          onKeyboardWirePushed(bytes);
        }
        if ((keyboardPublisher?.pendingCount ?? 0) > 0) {
          scheduleInputFlush();
        }
        if (pendingVirtualInputBytes() > 0) {
          scheduleVirtualFlush();
        }
      }

      function receivePointerWire(record: Record<string, unknown>): void {
        const bytes = record["bytes"];
        if (!(bytes instanceof Uint8Array) || bytes.length !== 96) {
          traceInstant(TraceOp.HostReject, TraceLayer.Host, -1, TraceRejectSource.Pointer, TraceRejectReason.Shape);
          return;
        }
        ensureInputPublishers();
        const mirrored = pointerPublisher?.push(bytes) === true;
        if (publishVirtualPointerFrame(bytes) && !mirrored) {
          onPointerWirePushed(bytes);
        }
        if ((pointerPublisher?.pendingCount ?? 0) > 0) {
          scheduleInputFlush();
        }
        if (pendingVirtualInputBytes() > 0) {
          scheduleVirtualFlush();
        }
      }
      /* 12288 是固件设置页的页目录，不是鼠标环。往这里 writeSpan 会改掉页起点，
         设置页随后按坏地址去读，主板又停在内存信箱里，光标要等这一次超时才动。
         固件的 pointer:: 读的是官方鼠标口，事件只进那个口。 */
      const errorPicture = ErrorPictureRoot.Hardware.Motherboard.errorPicture;
      const gpuInfo = GpuSeatRoot.Hardware.Motherboard.gpuInfo;
      const faultChannel = FaultDeliveryRoot.Hardware.Motherboard.faultChannel;
      const faultFromText = FaultRecordRoot.Hardware.Cpu.faultFromText;
      const faultFromWire = FaultRecordRoot.Hardware.Cpu.faultFromWire;
      const formatSevere = FaultRecordRoot.Hardware.Cpu.formatSevere;
      const readDebugSites = DebugMapRoot.Hardware.Debug.readDebugSites;
      const applySite = DebugMapRoot.Hardware.Debug.applySite;
      const debugRunDecision = DebugRunRoot.Hardware.Debug.debugRunDecision;
      const attachTracePage = TracePageRoot.Hardware.Diagnostics.attachTracePage;
      const detachTracePage = TracePageRoot.Hardware.Diagnostics.detachTracePage;
      const attachPerfProbePage = PerfProbeRoot.Hardware.Diagnostics.attachPerfProbePage;
      const perfMark = PerfProbeRoot.Hardware.Diagnostics.perfMark;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const traceSpanBegin = TracePageRoot.Hardware.Diagnostics.traceSpanBegin;
      const traceSpanEnd = TracePageRoot.Hardware.Diagnostics.traceSpanEnd;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const TraceHostEvent = TraceOpRoot.Hardware.Diagnostics.TraceHostEvent;
      const TraceBoardKind = TraceOpRoot.Hardware.Diagnostics.TraceBoardKind;
      const TraceRejectSource = TraceOpRoot.Hardware.Diagnostics.TraceRejectSource;
      const TraceRejectReason = TraceOpRoot.Hardware.Diagnostics.TraceRejectReason;
      type DebugSiteRun = DebugMapRoot.Hardware.Debug.DebugSiteRun;
      type FaultRecord = FaultRecordRoot.Hardware.Cpu.FaultRecord;
      let errorShown = false;
      /** 各核心当前程序的源位置。0 号先是 logo，固件循环换上之后改成固件表。 */
      const siteMaps = new Map<number, readonly DebugSiteRun[]>();
      let driveSites: readonly DebugSiteRun[] = [];

      /** 从共享内存读 64 位字状态（字地址是位地址）。 */
      function readSharedWord(bitAddress: bigint): bigint {
        const byteAddress = byteAddressOfBit(bitAddress);
        if (byteAddress === null) {
          return 0n;
        }
        const bytes = sharedMemoryLink().readByteSpan(byteAddress, 8);
        if (bytes.length !== 8) {
          return 0n;
        }
        return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true);
      }

      /** 写共享内存 64 位字状态，先写负载再交给检查方。 */
      function writeSharedWord(bitAddress: bigint, value: bigint): void {
        const byteAddress = byteAddressOfBit(bitAddress);
        if (byteAddress === null) {
          return;
        }
        const bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setBigUint64(0, value, true);
        sharedMemoryLink().writeByteSpan(byteAddress, bytes);
      }

      /**
       * 错误屏之前先停固件笔：写 6272，等固件在 6336 回执。
       * 内核还没交出画笔时固件可能仍在 Starting/Logo 循环，不响应停笔请求，
       * 这时不空等，随后 runFaultPicture 仍会接管 0 号核心并 halt 固件。
       */
      async function stopFirmwarePen(): Promise<void> {
        try {
          if (readSharedWord(6336n) === 1n) {
            return;
          }
          const handed = readSharedWord(5952n) === 1n;
          writeSharedWord(6272n, 1n);
          if (!handed) {
            return;
          }
          const deadline = Date.now() + 1000;
          while (Date.now() < deadline) {
            if (readSharedWord(6336n) === 1n) {
              return;
            }
            await new Promise<void>((resolve): void => {
              setTimeout(resolve, 10);
            });
          }
        } catch {
          /* 共享内存尚未坐稳时仍允许后续故障帧或控制台路径处理。 */
        }
      }

      /**
       * 能画就画一帧。显卡来源或这一帧自己失败，只写控制台，不再求显卡画第二次。
       * 控制台这一行带错误码、来源、核心、指令编号和源位置。普通失败不走这里。
       * 画错前先停固件笔，再用最近发布的面板帧宽度排版 ASCII 错误屏。
       */
      function showFault(record: FaultRecord): void {
        const placed = applySite(record, siteMaps);
        const channel = faultChannel(placed, errorShown);
        if (channel === "drop") {
          return;
        }
        if (channel === "console") {
          const line = formatSevere(placed);
          console.error(line);
          reportFault(line, false, placed);
          return;
        }
        /* 只在真的去画的时候记住。显卡故障走控制台，不能因此挡住后面还能画的失败。 */
        errorShown = true;
        /* 帧宽高跟已经发布的那一档面板；未发布时才退回显卡当前帧。 */
        const panel = panelInfo();
        const gpu = gpuInfo();
        const width = panel.width >= 320 && panel.height >= 240 ? panel.width : gpu.width;
        const height = panel.width >= 320 && panel.height >= 240 ? panel.height : gpu.height;
        const lines = errorPicture(placed, width, height);
        void stopFirmwarePen().then((): Promise<void> => runFaultPicture(lines)).then(
          (): void => {
            reportFault(placed.Text, true, placed);
          },
          (error: unknown): void => {
            const text = error instanceof Error ? error.message : "fault picture was not drawn";
            const line = `${formatSevere(placed)} draw=${text}`;
            console.error(line);
            reportFault(line, false, placed);
          },
        );
      }

      function showError(message: string): void {
        showFault(faultFromText(message, -1, 0, "", ""));
      }

      /**
       * 调试运行先在这条线程上拒绝非法文本和关闭的开关。
       * 核心是否停着由 CPU 再判一次。这里把 halted 传真，只是还没问到那颗核心。
       */
      function onDebugRun(record: Record<string, unknown>): void {
        const incoming = record["lines"];
        const lines: string[] = [];
        if (!Array.isArray(incoming)) {
          traceInstant(TraceOp.HostReject, TraceLayer.Host, -1, TraceRejectSource.Debug, TraceRejectReason.Shape);
          globalThis.postMessage({ kind: MailMessage.DebugResult, ok: false, message: "debug run was refused" });
          return;
        }
        for (const line of incoming) {
          if (typeof line !== "string") {
            globalThis.postMessage({ kind: MailMessage.DebugResult, ok: false, message: "debug run was refused" });
            return;
          }
          lines.push(line);
        }
        /* 只认页面放进消息的那一档。这条线程自己的模块副本不会跟着固件变。 */
        const enabled = record["enabled"] === true;
        const decision = debugRunDecision(enabled, lines, true);
        if (decision !== "") {
          globalThis.postMessage({ kind: MailMessage.DebugResult, ok: false, message: decision });
          return;
        }
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.Debug, lines.length);
        requestDebugRun(lines, enabled);
      }

      function asRecord(data: unknown): Record<string, unknown> | null {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return null;
        }
        return data as Record<string, unknown>;
      }

      function readKind(record: Record<string, unknown>): string | null {
        const value = record["kind"];
        if (typeof value !== "string") {
          return null;
        }
        return value;
      }

      /** 板级生命周期消息编号；普通帧/输入/交换已有专门点，不在这里重复。 */
      function boardEventCode(kind: string): number {
        if (kind === MailMessage.Power) {
          return TraceBoardKind.Power;
        }
        if (kind === MailMessage.Fault) {
          return TraceBoardKind.Fault;
        }
        if (kind === MailMessage.Bind) {
          return TraceBoardKind.Bind;
        }
        if (kind === MailMessage.Go) {
          return TraceBoardKind.Go;
        }
        if (kind === MailMessage.Ready) {
          return TraceBoardKind.Ready;
        }
        if (kind === MailMessage.Checked) {
          return TraceBoardKind.Checked;
        }
        if (kind === MailMessage.Trace) {
          return TraceBoardKind.Trace;
        }
        if (kind === MailMessage.TracePage) {
          return TraceBoardKind.TracePage;
        }
        if (kind === MailMessage.Panel) {
          return TraceBoardKind.Panel;
        }
        if (kind === MailMessage.DebugRun) {
          return TraceBoardKind.DebugRun;
        }
        if (kind === MailMessage.DebugSwitch) {
          return TraceBoardKind.DebugSwitch;
        }
        if (kind === MailMessage.DebugResult) {
          return TraceBoardKind.DebugResult;
        }
        if (kind === MailMessage.FaultLog) {
          return TraceBoardKind.FaultLog;
        }
        if (kind === MailMessage.BootMark) {
          return TraceBoardKind.BootMark;
        }
        return 0;
      }

      /**
       * 把失败送回页面。
       * window 为假时页面只能写控制台：错误帧没有画出来，或者这一次本来就不能画。
       */
      function reportFault(text: string, window: boolean, record: FaultRecord | null = null): void {
        const message: Record<string, unknown> = {
          kind: MailMessage.Fault,
          message: text,
          window,
        };
        if (record !== null) {
          message["code"] = record.Code;
          message["source"] = record.Source;
          message["core"] = record.Core;
          message["index"] = record.Index;
          message["op"] = record.Op;
          message["site"] = record.Site;
          message["address"] = record.Address;
          message["request"] = record.Request;
          message["at"] = record.At;
          message["stack"] = record.Stack;
          message["guestStack"] = record.GuestStack;
          message["omittedHostFrames"] = record.OmittedHostFrames;
          message["omittedGuestFrames"] = record.OmittedGuestFrames;
          message["truncated"] = record.Truncated;
        }
        globalThis.postMessage(message);
      }

      /** ZAP 行或程序二进制。二进制原样交给 CPU，文本仍走助记符解析。 */
      function readProgram(value: unknown): readonly string[] | Uint8Array | null {
        if (value instanceof Uint8Array) {
          return value;
        }
        if (!Array.isArray(value)) {
          return null;
        }
        const text: string[] = [];
        for (const line of value) {
          if (typeof line !== "string") {
            return null;
          }
          text.push(line);
        }
        return text;
      }

      function runProgram(program: readonly string[] | Uint8Array): Promise<void> {
        if (program instanceof Uint8Array) {
          return runInstructionBinary(program);
        }
        return runInstructionLines(program);
      }

      function onRun(record: Record<string, unknown>): void {
        const program = readProgram(record["binary"] ?? record["lines"]);
        if (program === null) {
          showError("instruction sequence is incomplete");
          return;
        }
        void runProgram(program).catch((error: unknown): void => {
          const message = error instanceof Error ? error.message : "instruction sequence failed";
          showError(message);
        });
      }
      let powering = false;
      let probeFrameId = 0;

      /** 显卡已经坐上之后才接受 Present。副本原样送回页面。 */
      function onPresent(): void {
        const span = traceSpanBegin(TraceOp.Frame, TraceLayer.Host, -1, 0, 0, 0);
        const probeId = ++probeFrameId;
        perfMark(PerfProbeKind.FrameStart, probeId, 0, 0, 0);
        perfCounter(PerfProbeKind.FrameStart);
        void presentFrame().then(
          (frame): void => {
            perfMark(PerfProbeKind.FramePresent, probeId, frame.frameWidth, frame.frameHeight, 0);
            perfCounter(PerfProbeKind.FramePresent);
            const pixels = frame.pixels;
            const buffer = pixels.buffer;
            if (!(buffer instanceof ArrayBuffer)) {
              traceSpanEnd(TraceOp.FrameEnd, TraceLayer.Host, -1, span, 0, 0);
              showError("gpu frame could not be transferred");
              return;
            }
            globalThis.postMessage(
              {
                kind: MailMessage.Frame,
                frameWidth: frame.frameWidth,
                frameHeight: frame.frameHeight,
                pixels,
              },
              { transfer: [buffer] },
            );
            traceSpanEnd(TraceOp.FrameEnd, TraceLayer.Host, -1, span, 0, 0);
          },
          (error: unknown): void => {
            traceSpanEnd(TraceOp.FrameEnd, TraceLayer.Host, -1, span, 0, 0);
            const text = error instanceof Error ? error.message : "gpu did not present a frame";
            showError(text);
          },
        );
      }

      /** 把一个 64 位字按小端交给扩展口，再把返回的 8 个八位组拼回一个字。 */
      function onExchange(record: Record<string, unknown>): void {
        const index = record["index"];
        const direction = record["direction"];
        const word = record["word"];
        if (typeof index !== "number" || typeof direction !== "number" || typeof word !== "bigint") {
          traceInstant(TraceOp.HostReject, TraceLayer.Host, -1, TraceRejectSource.Exchange, TraceRejectReason.Shape);
          globalThis.postMessage({
            kind: MailMessage.ExchangeResult,
            word: 0n,
            message: "the expansion exchange is incomplete",
          });
          return;
        }
        const payload = new Uint8Array(8);
        let rest = word;
        for (let octet = 0; octet < 8; octet += 1) {
          payload[octet] = Number(rest & 0xffn);
          rest >>= 8n;
        }
        const span = traceSpanBegin(TraceOp.Exchange, TraceLayer.Protocol, -1, 0, index, direction);
        const deliver = (packed: bigint, message: string): void => {
          traceSpanEnd(TraceOp.ExchangeReply, TraceLayer.Protocol, -1, span, index, direction);
          globalThis.postMessage({
            kind: MailMessage.ExchangeResult,
            word: packed,
            message,
          });
        };
        const packOctets = (result: Uint8Array): bigint => {
          let packed = 0n;
          for (let octet = 0; octet < result.length && octet < 8; octet += 1) {
            packed += BigInt(result[octet] ?? 0) << BigInt(octet * 8);
          }
          return packed;
        };
        try {
          if (direction === 2) {
            const done = CpuSeatRoot.Hardware.Motherboard.finishDirectionTwo(index, word, (way, item): Uint8Array => {
              const packed = new Uint8Array(8);
              let rest = item;
              for (let octet = 0; octet < 8; octet += 1) {
                packed[octet] = Number(rest & 0xffn);
                rest >>= 8n;
              }
              const accepted = exchangePort(index, way, packed);
              if (accepted instanceof Promise) {
                throw new Error("the expansion exchange is not ready");
              }
              return accepted;
            });
            if (done.snapshot !== null) {
              CpuSeatRoot.Hardware.Motherboard.commitDirectionSnapshot(word, done.snapshot);
            }
            deliver(done.value, "");
            return;
          }
          const result = exchangePort(index, direction, payload);
          if (result instanceof Promise) {
            void result.then((value: Uint8Array) => {
              deliver(packOctets(value), "");
            }).catch((error: unknown) => {
              const text = error instanceof Error ? error.message : "the expansion exchange failed";
              deliver(0n, text);
            });
            return;
          }
          deliver(packOctets(result), "");
        } catch (error: unknown) {
          const text = error instanceof Error ? error.message : "the expansion exchange failed";
          deliver(0n, text);
        }
      }

      /**
       * 接收一条上电消息。
       * 上电在这条线程里等到内存坐稳。失败只回报，不让这条线程退出。
       * 等待就绪的那一段会把事件循环交出去，所以不能在收到消息的同一瞬间 Atomics.wait。
       */
      export function acceptBoardMessage(data: unknown): void {
        const record = asRecord(data);
        if (record === null) {
          return;
        }
        const incomingKind = readKind(record);
        if (incomingKind !== null) {
          const code = boardEventCode(incomingKind);
          if (code !== 0) {
            traceInstant(TraceOp.HostMessage, TraceLayer.Host, -1, code, 0);
          }
        }
        if (readKind(record) === MailMessage.KernelRead) {
          /* 调试：从内存线程读客机内核窗口的一段字节。只给页面诊断用。 */
          const address = record["address"];
          const length = record["length"];
          if (typeof address === "number" && typeof length === "number"
            && Number.isInteger(address) && Number.isInteger(length) && length > 0 && length <= 65536) {
            try {
              /* 锁页和输入环活在 SAB 上，先读共享页；普通 readSpan 读到的是另一份内存。 */
              const inputBytes = inputRingReadSpan(BigInt(address), length);
              const lockBytes = inputBytes ?? SmpLockRoot.Hardware.Cpu.smpLockReadSpan(BigInt(address), length);
              const byteAddress = byteAddressOfBit(BigInt(address));
              if (lockBytes === null && byteAddress === null) {
                throw new Error("[ZerOS.Hardware.Motherboard.BoardDispatch] kernel read address is not an aligned byte address");
              }
              const bytes = lockBytes ?? (byteAddress === null ? new Uint8Array(0) : sharedMemoryLink().readByteSpan(byteAddress, length));
              globalThis.postMessage({ kind: MailMessage.KernelBytes, bytes });
            } catch {
              globalThis.postMessage({ kind: MailMessage.KernelBytes, bytes: new Uint8Array(0) });
            }
          }
          return;
        }
        if (readKind(record) === MailMessage.KeyboardWire) {
          receiveKeyboardWire(record);
          return;
        }
        if (readKind(record) === MailMessage.PointerWire) {
          receivePointerWire(record);
          return;
        }
        if (readKind(record) === MailMessage.IrqTest) {
          /* M2a host-only test: forward to the CPU thread; it replies with IrqTestResult. */
          const id = record["id"];
          if (typeof id === "number" && Number.isInteger(id)) {
            CpuSeatRoot.Hardware.Motherboard.requestIrqTest(id, record["command"]);
          }
          return;
        }
        if (readKind(record) === MailMessage.G3rDiagnostics) {
          const id = record["id"];
          if (typeof id === "number" && Number.isInteger(id)) {
            void readGpuDiagnostics().then(
              (data): void => {
                const input = {
                  keyboardHost: keyboardPublisher?.statistics ?? null,
                  pointerHost: pointerPublisher?.statistics ?? null,
                  ring: InputRingRoot.Hardware.Input.inputRingSnapshot(),
                };
                globalThis.postMessage({ kind: MailMessage.G3rDiagnosticsResult, id, data: { ...(data ?? {}), input } });
              },
              (error: unknown): void => {
                const message = error instanceof Error ? error.message : "gpu diagnostics failed";
                globalThis.postMessage({ kind: MailMessage.G3rDiagnosticsResult, id, error: message });
              },
            );
          }
          return;
        }
        if (readKind(record) === MailMessage.G3rLoseDevice) {
          const id = record["id"];
          if (typeof id === "number" && Number.isInteger(id)) {
            void debugLoseGpuDevice().then(
              (data): void => {
                globalThis.postMessage({ kind: MailMessage.G3rLoseDeviceResult, id, data });
              },
              (error: unknown): void => {
                const message = error instanceof Error ? error.message : "gpu device loss failed";
                globalThis.postMessage({ kind: MailMessage.G3rLoseDeviceResult, id, error: message });
              },
            );
          }
          return;
        }
        if (readKind(record) === MailMessage.Run) {
          onRun(record);
          return;
        }
        if (readKind(record) === MailMessage.Present) {
          onPresent();
          return;
        }
        if (readKind(record) === MailMessage.Exchange) {
          onExchange(record);
          return;
        }
        if (readKind(record) === MailMessage.Panel) {
          const width = record["width"];
          const height = record["height"];
          const hertz = record["hertz"];
          if (typeof width === "number" && typeof height === "number" && typeof hertz === "number") {
            traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.Panel, width);
            notePanel(width, height, hertz);
          }
          return;
        }
        if (readKind(record) === MailMessage.HostResize) {
          const width = record["width"];
          const height = record["height"];
          const ticket = record["ticket"];
          if (
            typeof width === "number"
            && typeof height === "number"
            && typeof ticket === "number"
            && Number.isInteger(width)
            && Number.isInteger(height)
            && Number.isInteger(ticket)
          ) {
            GpuSeatRoot.Hardware.Motherboard.postHostResize(width, height, ticket);
          }
          return;
        }
        if (readKind(record) === MailMessage.DebugRun) {
          onDebugRun(record);
          return;
        }
        if (readKind(record) === MailMessage.TracePage) {
          const buffer = record["buffer"];
          if (buffer instanceof SharedArrayBuffer) {
            attachTracePage(buffer);
            CpuSeatRoot.Hardware.Motherboard.attachTrace(buffer);
          } else {
            detachTracePage();
            CpuSeatRoot.Hardware.Motherboard.attachTrace(null);
          }
          return;
        }
        if (readKind(record) === MailMessage.PerfProbe) {
          const buffer = record["buffer"];
          const page = buffer instanceof SharedArrayBuffer ? buffer : null;
          attachPerfProbePage(page);
          CpuSeatRoot.Hardware.Motherboard.attachPerfProbe(page);
          return;
        }
        if (readKind(record) !== MailMessage.Power) {
          return;
        }
        GpuSeatRoot.Hardware.Motherboard.setSoftwareGpu(record["softwareGpu"] === true);
        if (powering) {
          return;
        }
        const logo = readProgram(record["logo"]);
        const drive = readProgram(record["drive"]);
        const loader = record["loader"];
        if (logo === null || drive === null || !(loader instanceof Uint8Array)) {
          showError("boot program is incomplete");
          return;
        }
        siteMaps.set(0, readDebugSites(record["logoSites"]));
        driveSites = readDebugSites(record["driveSites"]);
        siteMaps.set(3, readDebugSites(record["loaderSites"]));
        powering = true;
        void powerBoard(logo).then(
          async (): Promise<void> => {
            powering = false;
            globalThis.postMessage({ kind: MailMessage.Checked });
            try {
              const onFault = (data: Record<string, unknown>): void => {
                showFault(faultFromWire(data));
              };
              /* 核心 3 与 Load.obr 的 -slot、固件的 schedule(3) 是同一个编号。先装上，等固件自己启动。 */
              await seatBinary(3, loader);
              BootTraceRoot.Hardware.Debug.markBoot("loader");
              /* 引导画面已经结束。0 号核心接下来跑的是固件循环，源位置改对这份程序。 */
              siteMaps.set(0, driveSites);
              BootTraceRoot.Hardware.Debug.markBoot("bios");
              /* Logo 是原生映像，Bios 是解释映像；两者共用 0 号核编译器静态区。
                 静态槽的就绪标志在上一份固件里可能已经置 1，换到 Bios 前先清空该区，
                 否则槽位顺序不同会让新程序跳过初始化并拿旧值当指针。 */
              sharedMemoryLink().writeByteSpan(
                BigInt(CompilerStaticAtBits) / 8n,
                new Uint8Array(CompilerStaticStrideBits / 8),
              );
              if (drive instanceof Uint8Array) {
                startResidentBinary(drive, onFault);
              } else {
                startResidentLines(drive, onFault);
              }
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : "instruction sequence failed";
              showError(message);
            }
          },
          (error: unknown): void => {
            powering = false;
            const text = error instanceof Error ? error.message : "board thread failed";
            showError(text);
          },
        );
      }
    }
  }
}
