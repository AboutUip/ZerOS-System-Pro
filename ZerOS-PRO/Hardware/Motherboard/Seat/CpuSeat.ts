/**
 * @module ZerOS.Hardware.Motherboard.CpuSeat
 * @description 主板上的 CPU 座
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 按实现声明的 CoreCount 挂载核心，每个核心一条 Worker。
 * 主板只挂载和强制卸载。调度、传递由 CPU 线程负责。
 * 核心发出的访存命令在这里进入已经有的内存指令。
 * 一批出核心的访存、查询和端口也在这里按原顺序做完，中间失败就停下。这不是客机能看见的新指令。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 坐座与卸载
 *   3. 访存命令
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as BoardSupportRoot } from "../Config/BoardSupport";
import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as ExecuteRoot } from "../Channel/ExecuteMemoryInstruction";
import { ZerOS as GpuSeatRoot } from "./GpuSeat";
import { ZerOS as InboxRoot } from "../Host/Inbox";
import { ZerOS as InstructionRoot } from "../Structure/MemoryInstruction";
import { ZerOS as MailboxRoot } from "../Host/Mailbox";
import { ZerOS as EntropyLineRoot } from "./EntropyLine";
import { ZerOS as ClockLineRoot } from "./ClockLine";
import { ZerOS as Zxd2LineRoot } from "./Zxd2Line";
import { ZerOS as MemoryLinkRoot } from "../Host/MemoryLink";
import { ZerOS as SyncMemoryMailboxRoot } from "../Host/SyncMemoryMailbox";
import { ZerOS as SpanBudgetRoot } from "../Host/SpanBudget";
import { ZerOS as OpcodeRoot } from "../Enum/MemoryOpcode";
import { ZerOS as MapRoot } from "../../Cpu/Map/LinearMap";
import { ZerOS as SmpLockRoot } from "../../Cpu/Native/SmpLockPage";
import { ZerOS as InputRingRoot } from "../../Input/Host/InputRingPage";
import { ZerOS as PortRoot } from "../Slot/Expansion/ExpansionPort";
import { ZerOS as QueryRoot } from "../Host/HardwareQuery";
import { ZerOS as SandboxRuntimeRoot } from "../../Sandbox/Bootstrap/SandboxRuntime";
import { ZerOS as QueuedRoot } from "../Host/QueuedWorker";
import { ZerOS as MetricPageRoot } from "../Host/MetricPage";
import { ZerOS as BootTraceRoot } from "../../Debug/Host/BootTrace";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";
import { ZerOS as ByteAddressRoot } from "../../Memory/Structure/ByteAddress";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const seatPrefix = "[ZerOS.Hardware.Motherboard.CpuSeat]";
      const byteAddressOfBit = ByteAddressRoot.Hardware.Memory.byteAddressOfBit;
      const bitAddressOfByte = ByteAddressRoot.Hardware.Memory.bitAddressOfByte;

      function requireByteAddressOfBit(address: bigint): bigint {
        const byteAddress = byteAddressOfBit(address);
        if (byteAddress === null) {
          throw new Error(`${seatPrefix} address is not an aligned byte address`);
        }
        return byteAddress;
      }
      const createMemoryInstruction = InstructionRoot.Hardware.Motherboard.createMemoryInstruction;
      const ExecuteLoad = ExecuteRoot.Hardware.Motherboard.ExecuteLoad;
      const ExecuteStore = ExecuteRoot.Hardware.Motherboard.ExecuteStore;
      const presentFrame = GpuSeatRoot.Hardware.Motherboard.presentFrame;
      const beginHandoff = GpuSeatRoot.Hardware.Motherboard.beginHandoff;
      /**
       * 第一份客程序画面按像素读回。
       * 那一帧是启动 logo，页面靠像素认出六个点并换色。之后的 BIOS 和加载画面改交位图。
       */
      let splashReadback = true;
      const applyGpuCommand = GpuSeatRoot.Hardware.Motherboard.applyGpuCommand;
      const applyGpuBatch = GpuSeatRoot.Hardware.Motherboard.applyGpuBatch;
      const queueGpuBatch = GpuSeatRoot.Hardware.Motherboard.queueGpuBatch;
      const pullInbox = InboxRoot.Hardware.Motherboard.pullInbox;
      const drainInboxThrough = InboxRoot.Hardware.Motherboard.drainInboxThrough;
      const Exchange = PortRoot.Hardware.Motherboard.Slot.Exchange;
      const Drain = PortRoot.Hardware.Motherboard.Slot.Drain;
      const Carry = PortRoot.Hardware.Motherboard.Slot.Carry;
      const Offer = PortRoot.Hardware.Motherboard.Slot.Offer;
      const Identity = PortRoot.Hardware.Motherboard.Slot.Identity;
      const FieldChar = PortRoot.Hardware.Motherboard.Slot.FieldChar;
      const State = PortRoot.Hardware.Motherboard.Slot.State;
      const queryHardware = QueryRoot.Hardware.Motherboard.queryHardware;
      const sharedMemoryLink = MemoryLinkRoot.Hardware.Motherboard.sharedMemoryLink;
      const SyncMemoryKind = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryKind;
      const SyncMemoryStatus = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryStatus;
      const SyncMemorySlot = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemorySlot;
      const SyncMemoryWord = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryWord;
      const SyncMemoryLaneBytes = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryLaneBytes;
      const SyncMemoryControlBytes = SyncMemoryMailboxRoot.Hardware.Motherboard.SyncMemoryControlBytes;
      const syncMemoryControlView = SyncMemoryMailboxRoot.Hardware.Motherboard.syncMemoryControl;
      const syncMemoryWordView = SyncMemoryMailboxRoot.Hardware.Motherboard.syncMemoryWords;
      const watchEntropyLine = EntropyLineRoot.Hardware.Motherboard.watchEntropyLine;
      const watchClockLine = ClockLineRoot.Hardware.Motherboard.watchClockLine;
      const watchZxd2Line = Zxd2LineRoot.Hardware.Motherboard.watchZxd2Line;
      const EntropyLineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.EntropyLine;
      const ClockLineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.ClockLine;
      const Zxd2LineMessage = MailboxRoot.Hardware.Motherboard.MailMessage.Zxd2Line;

      /* One NAS OFFER is normally in flight at a time; reuse its request copy so
         multi-megabyte writes do not churn the young generation every command. */
      let offerRequestScratch = new Uint8Array(0);
      let offerRequestBusy = false;
      const releaseNothing = (): void => undefined;
      const DirectCarryDetachThreshold = 262144;

      /* Large direct CARRY replies arrive as fresh WebSocket ArrayBuffers.
         They are copied into published memory here and are never cached, so
         release the backing store immediately instead of letting external
         memory accumulate until a major GC pause lands inside a read. */
      function releaseDirectCarryReply(bytes: Uint8Array): void {
        if (bytes.length <= DirectCarryDetachThreshold) {
          return;
        }
        const buffer = bytes.buffer;
        if (!(buffer instanceof ArrayBuffer) || buffer.byteLength <= DirectCarryDetachThreshold) {
          return;
        }
        const detachable = buffer as unknown as {
          readonly detached?: boolean;
          transfer?: (newLength?: number) => unknown;
        };
        if (detachable.detached === true || typeof detachable.transfer !== "function") {
          return;
        }
        try {
          detachable.transfer(0);
        } catch {
          /* Older engines may refuse; the bytes were already copied. */
        }
      }

      function acquireOfferRequest(address: bigint, length: number): { readonly request: Uint8Array; readonly release: () => void } {
        if (length === 0) {
          return { request: new Uint8Array(0), release: releaseNothing };
        }
        const byteAddress = requireByteAddressOfBit(address);
        if (offerRequestBusy) {
          return { request: sharedMemoryLink().readByteSpan(byteAddress, length), release: releaseNothing };
        }
        if (offerRequestScratch.length < length) {
          offerRequestScratch = new Uint8Array(length);
        }
        const request = offerRequestScratch.subarray(0, length);
        offerRequestBusy = true;
        try {
          sharedMemoryLink().readByteSpanInto(byteAddress, length, request, 0);
        } catch (error: unknown) {
          offerRequestBusy = false;
          throw error;
        }
        return {
          request,
          release: (): void => {
            offerRequestBusy = false;
          },
        };
      }

      /**
       * 方向 2：空队列返回 -1。有事件时交出 40 个八位组，调用方先回复核心再写入共享内存。
       * 快照先留在核心的读缓存里，固件不必为这五个字再走一趟内存。
       */
      export function finishDirectionTwo(
        portIndex: number,
        destination: bigint,
        exchange: (direction: number, word: bigint) => Uint8Array,
      ): { readonly value: bigint; readonly snapshot: Uint8Array | null } {
        const value = drainInboxThrough(exchange);
        if (value < 0n || destination < 0n || destination % 8n !== 0n) {
          return { value, snapshot: null };
        }
        const drained = Drain(portIndex, 40);
        if (drained?.status !== 0) {
          return { value, snapshot: null };
        }
        if (drained.bytes.length < 40) {
          return { value, snapshot: null };
        }
        const snapshot = new Uint8Array(40);
        snapshot.set(drained.bytes.subarray(0, 40));
        return { value, snapshot };
      }

      /** 快照已经交给核心之后再写入共享内存，避免这次搬运挡住固件读缓存。 */
      export function commitDirectionSnapshot(destination: bigint, snapshot: Uint8Array): void {
        sharedMemoryLink().writeByteSpan(requireByteAddressOfBit(destination), snapshot);
      }

      /**
       * 这一次方向 2 的快照还没进共享内存。
       * 键环先落地，监督核才能读到按下。快照留到键环写完再补，不挡在前面。
       */
      let pendingSnapshots: { at: bigint; bytes: Uint8Array }[] = [];

      function rememberSnapshot(at: bigint, bytes: Uint8Array): void {
        pendingSnapshots.push({ at, bytes });
      }

      function flushSnapshots(): void {
        const waiting = pendingSnapshots;
        if (waiting.length === 0) {
          return;
        }
        pendingSnapshots = [];
        for (const item of waiting) {
          commitDirectionSnapshot(item.at, item.bytes);
        }
      }

      interface SyncMemoryChannel {
        readonly controlView: Int32Array;
        readonly words: BigInt64Array;
        readonly lane: Uint8Array;
      }
      let syncMemoryChannel: SyncMemoryChannel | null = null;

      /**
       * Handle a synchronous machine-memory request from a system ZBIN image.
       * The CPU worker blocks on the shared mailbox while the board performs
       * the same word/span access path used by native core commands.
       */
      function onSyncMemoryRequest(): void {
        const channel = syncMemoryChannel;
        if (channel === null) {
          return;
        }
        const control = channel.controlView;
        const words = channel.words;
        const lane = channel.lane;
        const kind = Atomics.load(control, SyncMemorySlot.Kind);
        const opcode = Atomics.load(control, SyncMemorySlot.Opcode);
        const length = Atomics.load(control, SyncMemorySlot.Length);
        const address = Atomics.load(words, SyncMemoryWord.Address);
        const data = Atomics.load(words, SyncMemoryWord.Data);
        void (async (): Promise<void> => {
          try {
            if (kind === SyncMemoryKind.WordRead) {
              const one = await settleOne(1, opcode, address, 0n, 0, 0, 0, 0);
              Atomics.store(words, SyncMemoryWord.Result, BigInt.asUintN(64, one.value));
            } else if (kind === SyncMemoryKind.WordWrite) {
              await settleOne(1, opcode, address, data, 0, 0, 0, 0);
            } else if (kind === SyncMemoryKind.BulkRead) {
              if (!Number.isInteger(length) || length < 0 || length > SyncMemoryLaneBytes) {
                throw new Error(`${seatPrefix} sync memory bulk read length is out of range`);
              }
              const byteAddress = requireByteAddressOfBit(address);
              await demandBytes(address, length);
              sharedMemoryLink().readByteSpanInto(byteAddress, length, lane, 0);
              if (length > 0) {
                noteModeSpan(address, lane.subarray(0, length), "span-r");
              }
            } else if (kind === SyncMemoryKind.BulkWrite) {
              if (!Number.isInteger(length) || length < 0 || length > SyncMemoryLaneBytes) {
                throw new Error(`${seatPrefix} sync memory bulk write length is out of range`);
              }
              const byteAddress = requireByteAddressOfBit(address);
              await demandBytes(address, length);
              const bytes = lane.subarray(0, length);
              sharedMemoryLink().writeByteSpan(byteAddress, bytes);
              if (length > 0) {
                noteModeSpan(address, bytes, "span-w");
                noteDebugSpan(address, bytes);
                noteFirmwareSpan(address, bytes);
                flushSnapshots();
              }
            } else {
              throw new Error(`${seatPrefix} sync memory request kind is invalid`);
            }
            Atomics.store(control, SyncMemorySlot.Status, SyncMemoryStatus.Ok);
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} machine memory access failed`;
            const encoded = new TextEncoder().encode(message);
            const count = Math.min(encoded.length, lane.length);
            if (count > 0) {
              lane.set(encoded.subarray(0, count), 0);
            }
            Atomics.store(control, SyncMemorySlot.ErrorLength, count);
            Atomics.store(control, SyncMemorySlot.Status, SyncMemoryStatus.Failed);
          }
          Atomics.add(control, SyncMemorySlot.Wake, 1);
          Atomics.notify(control, SyncMemorySlot.Wake);
        })();
      }
      const MailMessage = MailboxRoot.Hardware.Motherboard.MailMessage;
      const SpanCeilBytes = MailboxRoot.Hardware.Motherboard.SpanCeilBytes;
      const spanApply = SpanBudgetRoot.Hardware.Motherboard.spanApply;
      const memoryOpcodeDirection = OpcodeRoot.Hardware.Motherboard.memoryOpcodeDirection;
      const MemoryOpcodeStore64 = OpcodeRoot.Hardware.Motherboard.MemoryOpcodeStore64;
      /** 固件调试开关。BIOS 用整字写成 0 或 1。不是协议字段。 */
      const DebugSwitchAddress = 8128n;
      /**
       * 引导探针。键盘环五个槽停在这个字前面，显示器尺寸从 7360 起。
       * 装入程序、固件和监督核按阶段写入编号。不是协议字段。
       */
      const BootProbeAddress = 7296n;
      /** 启动结束标志。核心 2 或 3 写成 1。和探针一样从邮箱段里认。 */
      const SharedBootFlag = 5952n;
      /** 准备完成。1 号进入等待后写成 1。 */
      const SharedInstallWord = 6208n;
      /** 监督核请固件停笔。 */
      const SharedStopWord = 6272n;
      /** 固件已经停笔。 */
      const SharedStopAck = 6336n;
      const markGuestStage = BootTraceRoot.Hardware.Debug.markGuestStage;
      const markBoot = BootTraceRoot.Hardware.Debug.markBoot;
      const traceBuffer = TracePageRoot.Hardware.Diagnostics.traceBuffer;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const perfMark = PerfProbeRoot.Hardware.Diagnostics.perfMark;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const perfProbeBuffer = PerfProbeRoot.Hardware.Diagnostics.perfProbeBuffer;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      /** 这四个字在引导之后仍会被反复写成 1。只记第一次。 */
      let sawBootFlag = false;
      let sawInstallFlag = false;
      let sawStopFlag = false;
      let sawAckFlag = false;
      /** 客程序 GPU Present 的探针关联号；与输入 correlation 分开。 */
      let probeFrameId = 0;

      /** 共享标志从 0 变成 1 的那一次。后面的重复写入不再入表。 */
      function noteFlagOnce(which: "done" | "install" | "stop" | "ack"): void {
        if (which === "done") {
          if (sawBootFlag) {
            return;
          }
          sawBootFlag = true;
          markBoot("flag-done");
          return;
        }
        if (which === "install") {
          if (sawInstallFlag) {
            return;
          }
          sawInstallFlag = true;
          markBoot("flag-install");
          return;
        }
        if (which === "stop") {
          if (sawStopFlag) {
            return;
          }
          sawStopFlag = true;
          markBoot("flag-stop");
          return;
        }
        if (sawAckFlag) {
          return;
        }
        sawAckFlag = true;
        markBoot("flag-ack");
      }

      /**
       * 整字编号才对上阶段名。
       * 超出 0 到 64 仍记下原值，避免一次写错把后面的阶段全部丢掉。
       */
      function noteBootProbe(value: bigint): void {
        if (value >= 0n && value <= 64n) {
          markGuestStage(Number(value));
          return;
        }
        markBoot("raw-" + value.toString());
      }

      /**
       * 任务级诊断字。4416 在固件格子表里，位于键盘完成次数 4352 和键盘口 4480 之间。
       * 不占用引导探针 7296，也不伸进显示器尺寸 7360。
       * 一个 64 位字装四个 16 位字段：种类、a、b、c；一次事件只写一个字。
       * 见 Kernel/Proc/sig.obr。
       */
      const TaskDiagBase = 4416n;

      /** 和 Bios 的 6592、内核 FirmwareBreak 是同一个字。主板只置共享旗标，监督核自己把 1 写进这个字。 */
      const foregroundBreakShared = new SharedArrayBuffer(4);
      const foregroundBreakView = new Int32Array(foregroundBreakShared);

      function emitTaskDiagWord(word: bigint): void {
        const kind = Number(word % 16n);
        const a = Number((word / 16n) % 65536n);
        const b = Number((word / 65536n) % 65536n);
        const c = Number((word / 4294967296n) % 65536n);
        if (kind === 1) {
          traceInstant(TraceOp.TaskWait, TraceLayer.Sched, -1, a, b - 2);
        } else if (kind === 2) {
          traceInstant(TraceOp.TaskExit, TraceLayer.Sched, -1, a * 65536 + c, b);
        } else if (kind === 3) {
          traceInstant(TraceOp.TaskSleep, TraceLayer.Sched, -1, a, b);
        } else if (kind === 4) {
          traceInstant(TraceOp.TaskWake, TraceLayer.Sched, -1, a, b);
        } else if (kind === 5) {
          traceInstant(TraceOp.PointerConsumed, TraceLayer.Host, -1, a, b * 65536 + c);
        }
      }

      /** 整字写诊断字。 */
      function noteTaskDiagWord(address: bigint, value: bigint): void {
        if (address === TaskDiagBase) {
          emitTaskDiagWord(value);
        }
      }

      /** 原生核整段写回时，取出诊断字那一个整字。 */
      function noteTaskDiagSpan(address: bigint, bytes: Uint8Array): void {
        const word = spanWord(address, bytes, TaskDiagBase);
        if (word !== null) {
          emitTaskDiagWord(word);
        }
      }

      /** 4096 的前几次读。conShow 空转会一直读，只留开头几次，避免把启动表刷满。 */
      let modeReads = 0;

      /** 模式字落到主板上的值。装入程序和固件各写一次，监督核再读。 */
      function noteModeStore(address: bigint, value: bigint): void {
        if (address !== 4096n) {
          return;
        }
        markBoot("mode-w-" + value.toString());
      }

      /** 主板上读到的模式字。用来核对装入程序看见的值和监督核后来读到的是不是同一个。 */
      function noteModeLoad(address: bigint, value: bigint): void {
        if (address !== 4096n || modeReads >= 12) {
          return;
        }
        modeReads += 1;
        markBoot("mode-r-" + value.toString());
      }

      /** 整段搬运盖住 4096 时取出那一个字。原生核按页读，单字路径看不见。 */
      let modeSpans = 0;

      function noteModeSpan(address: bigint, bytes: Uint8Array, kind: "span-r" | "span-w"): void {
        if (modeSpans >= 8) {
          return;
        }
        const bits = BigInt(bytes.length) * 8n;
        if (address > 4096n || address + bits < 4160n) {
          return;
        }
        const offset = Number((4096n - address) / 8n);
        if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
          return;
        }
        modeSpans += 1;
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(bytes[offset + index] ?? 0) << BigInt(index * 8);
        }
        markBoot("mode-" + kind + "-" + value.toString());
      }

      /** 整字落在共享标志上时记下宿主时刻。值为 1 才算这一段结束。 */
      function noteFirmwareWord(address: bigint, value: bigint): void {
        noteModeStore(address, value);
        noteTaskDiagWord(address, value);
        if (address === BootProbeAddress) {
          noteBootProbe(value);
        }
        if (address === SharedBootFlag && value === 1n) {
          noteFlagOnce("done");
        }
        if (address === SharedInstallWord && value === 1n) {
          noteFlagOnce("install");
        }
        if (address === SharedStopWord && value === 1n) {
          noteFlagOnce("stop");
        }
        if (address === SharedStopAck && value === 1n) {
          noteFlagOnce("ack");
        }
      }

      /**
       * 从一段里取出对齐的 64 位小端整数。
       * 盖不住目标字时返回 null。原生核一次送出的邮箱里常常夹着这个字。
       */
      function spanWord(address: bigint, bytes: Uint8Array, target: bigint): bigint | null {
        const bits = BigInt(bytes.length) * 8n;
        if (address > target || address + bits < target + 64n) {
          return null;
        }
        const offset = Number((target - address) / 8n);
        if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
          return null;
        }
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(bytes[offset + index] ?? 0) << BigInt(index * 8);
        }
        return value;
      }

      /** 原生核整段写回时，探针、诊断块和四格共享标志都在这里认。 */
      function noteFirmwareSpan(address: bigint, bytes: Uint8Array): void {
        noteTaskDiagSpan(address, bytes);
        const probe = spanWord(address, bytes, BootProbeAddress);
        if (probe !== null) {
          noteBootProbe(probe);
        }
        const done = spanWord(address, bytes, SharedBootFlag);
        if (done === 1n) {
          noteFlagOnce("done");
        }
        const install = spanWord(address, bytes, SharedInstallWord);
        if (install === 1n) {
          noteFlagOnce("install");
        }
        const stop = spanWord(address, bytes, SharedStopWord);
        if (stop === 1n) {
          noteFlagOnce("stop");
        }
        const ack = spanWord(address, bytes, SharedStopAck);
        if (ack === 1n) {
          noteFlagOnce("ack");
        }
      }

      /** 整字是 0 或 1 时告诉页面。其它值不改开关。 */
      function noteDebugWord(value: bigint): void {
        if (value !== 0n && value !== 1n) {
          return;
        }
        globalThis.postMessage({ kind: MailMessage.DebugSwitch, on: value === 1n });
      }

      /**
       * 原生核把这一字拆成八位组再整段写回。
       * 段里盖住 8128 的那八个八位组仍是同一个小端整数。
       */
      function noteDebugSpan(address: bigint, bytes: Uint8Array): void {
        const bits = BigInt(bytes.length) * 8n;
        if (address > DebugSwitchAddress || address + bits < DebugSwitchAddress + 64n) {
          return;
        }
        const offset = Number((DebugSwitchAddress - address) / 8n);
        if (!Number.isInteger(offset) || offset < 0 || offset + 8 > bytes.length) {
          return;
        }
        let value = 0n;
        for (let index = 0; index < 8; index += 1) {
          value |= BigInt(bytes[offset + index] ?? 0) << BigInt(index * 8);
        }
        noteDebugWord(value);
      }
      const toMemoryOpcode = OpcodeRoot.Hardware.Motherboard.toMemoryOpcode;
      const memoryOpcodeWidth = OpcodeRoot.Hardware.Motherboard.memoryOpcodeWidth;
      const inputRingContainsBit = InputRingRoot.Hardware.Input.inputRingContainsBit;
      const inputRingReadWide = InputRingRoot.Hardware.Input.inputRingReadWide;
      const inputRingWriteWide = InputRingRoot.Hardware.Input.inputRingWriteWide;
      const machineMap = MapRoot.Hardware.Cpu.machineMap;
      const bringInRanges = MapRoot.Hardware.Cpu.bringInRanges;
      const ChannelDirectionRead = 0;

      /**
       * ZKP2/ZPP2 输入环和后续 DeviceBus v1 不在主存阵列里，而在 InputRingPage
       * 的独立共享页上。解释执行的固件（Bios）访存会经主板的内存通道；这里把
       * 落在共享页位段的读写直接送到共享页，原生内核则由 NativeCore 走同一份字节。
       * 宽度与主存通道一致：16/32/64 位读按有符号扩展回寄存器。
       */
      function inputRingMemory(
        opcode: number,
        address: bigint,
        data: bigint,
      ): { readonly hit: false } | { readonly hit: true; readonly isStore: boolean; readonly value: bigint } {
        if (address < 0n || address % 8n !== 0n || !inputRingContainsBit(Number(address))) {
          return { hit: false };
        }
        const memoryOpcode = toMemoryOpcode(opcode);
        if (memoryOpcode === null) {
          return { hit: false };
        }
        const bits = memoryOpcodeWidth(memoryOpcode);
        if (bits !== 8 && bits !== 16 && bits !== 32 && bits !== 64) {
          return { hit: false };
        }
        const count = bits / 8;
        if (memoryOpcodeDirection(memoryOpcode) === ChannelDirectionRead) {
          const raw = inputRingReadWide(Number(address), count);
          if (raw === null) {
            throw new Error(`${seatPrefix} input ring read is outside the page`);
          }
          return { hit: true, isStore: false, value: count === 1 ? raw : BigInt.asIntN(bits, raw) };
        }
        if (!inputRingWriteWide(Number(address), count, data)) {
          throw new Error(`${seatPrefix} input ring write is outside the page`);
        }
        return { hit: true, isStore: true, value: 0n };
      }

      interface LiveCore {
        readonly worker: Worker;
        readonly boardPort: MessagePort;
      }

      let cpuWorker: Worker | null = null;
      let entropyLineWatching = false;
      let clockLineWatching = false;
      let zxd2LineWatching = false;
      let declared = 0;
      const live = new Map<number, LiveCore>();

      function asRecord(data: unknown): Record<string, unknown> | null {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return null;
        }
        return data as Record<string, unknown>;
      }

      /** Array.isArray 的元素是 any。收成 unknown 之后再按字段辨认，避免把 any 传进后面的判断。 */
      function isUnknownList(value: unknown): value is readonly unknown[] {
        return Array.isArray(value);
      }

      function waitMessage(
        worker: Worker,
        accept: (record: Record<string, unknown>) => boolean,
        timeoutMessage: string,
        side?: (record: Record<string, unknown>) => void,
      ): Promise<Record<string, unknown>> {
        return new Promise((resolve, reject): void => {
          const timer = setTimeout((): void => {
            reject(new Error(timeoutMessage));
          }, 30000);
          worker.onmessage = (event: MessageEvent): void => {
            const record = asRecord(event.data as unknown);
            if (record === null) {
              return;
            }
            if (record["kind"] === "trace") {
              side?.(record);
              return;
            }
            if (record["kind"] === "fault" && typeof record["message"] === "string") {
              clearTimeout(timer);
              reject(new Error(record["message"]));
              return;
            }
            if (!accept(record)) {
              return;
            }
            clearTimeout(timer);
            resolve(record);
          };
        });
      }

      /**
       * 把 CPU 线程的停机记录转到页面。
       * 用 addEventListener，不用 onmessage。waitMessage 和常驻固件都会换掉 onmessage，
       * 换掉之后这条监听还在，固件跑起来以后的停机也不会被吃掉。
       */
      function forwardCoreStop(data: unknown): void {
        const record = asRecord(data);
        if (record?.["kind"] !== MailMessage.CoreStop) {
          return;
        }
        const ordinal = record["ordinal"];
        const reason = record["reason"];
        const index = record["index"];
        const op = record["op"];
        const detail = record["detail"];
        if (typeof ordinal !== "number" || typeof reason !== "number" || typeof index !== "number" || typeof op !== "string" || typeof detail !== "string") {
          return;
        }
        traceInstant(TraceOp.CoreStop, TraceLayer.Sched, ordinal, reason, index);
        globalThis.postMessage({
          kind: MailMessage.CoreStop,
          ordinal,
          reason,
          index,
          op,
          detail,
          at: record["at"] ?? 0,
          snapshot: record["snapshot"] ?? null,
        });
      }

      /**
       * 客核心的失败日志和调试运行的结果也从这条监听转出。
       * 常驻固件会换掉 onmessage，换掉之后这两种消息仍要到页面。
       */
      /**
       * CPU 线程看见内核写下的消息上限后，从这里交到主板。
       * 上限立刻生效。下一次搬运按新上限截断，已经加过的段如果超出新上限也马上收回。
       */
      function acceptSpanCap(data: unknown): void {
        const record = asRecord(data);
        if (record?.["kind"] !== "span-cap") {
          return;
        }
        const bytes = record["bytes"];
        if (typeof bytes !== "number") {
          return;
        }
        spanApply(bytes);
      }

      function forwardHostNote(data: unknown): void {
        const record = asRecord(data);
        const kind = record?.["kind"];
        if (kind !== MailMessage.FaultLog && kind !== MailMessage.DebugResult && kind !== MailMessage.IrqTestResult) {
          return;
        }
        globalThis.postMessage(record);
      }

      function postExchangeResult(port: MessagePort, result: Uint8Array): void {
        if (result.length !== 8) {
          port.postMessage({ kind: "port-result", ok: false, value: 0n, message: `${seatPrefix} exchange result is not 8 octets` });
          return;
        }
        let value = 0n;
        for (let octet = 0; octet < 8; octet += 1) {
          value += BigInt(result[octet] ?? 0) << BigInt(octet * 8);
        }
        port.postMessage({ kind: "port-result", ok: true, value, message: "" });
      }

      function replyCore(port: MessagePort, ok: boolean, isStore: boolean, value: bigint, message: string): void {
        port.postMessage({ kind: "exec-result", ok, isStore, value, message });
      }

      /**
       * 把一帧送到页面。
       * 位图和像素缓冲都是转交：送出之后这里不能再读。两边都没有就失败。
       */
      function publishFrame(
        frameWidth: number,
        frameHeight: number,
        pixels: Uint32Array | null,
        bitmap: ImageBitmap | null,
        originX = 0,
        originY = 0,
        scroll: readonly number[] = [],
      ): boolean {
        if (bitmap !== null) {
          globalThis.postMessage(
            {
              kind: MailMessage.Frame,
              frameWidth,
              frameHeight,
              originX,
              originY,
              scroll,
              bitmap,
            },
            { transfer: [bitmap] },
          );
          return true;
        }
        if (pixels === null) {
          return false;
        }
        const buffer = pixels.buffer;
        if (!(buffer instanceof ArrayBuffer)) {
          return false;
        }
        globalThis.postMessage(
          {
            kind: MailMessage.Frame,
            frameWidth,
            frameHeight,
            pixels,
          },
          { transfer: [buffer] },
        );
        return true;
      }

      function onCoreGpu(port: MessagePort, record: Record<string, unknown>): void {
        const gpuOp = record["gpuOp"];
        if (typeof gpuOp !== "string") {
          replyCore(port, false, true, 0n, `${seatPrefix} the gpu command is incomplete`);
          return;
        }
        void (async (): Promise<void> => {
          try {
            if (gpuOp === "present") {
              const probeId = ++probeFrameId;
              perfMark(PerfProbeKind.FrameStart, probeId, 0, 0, 0);
              perfCounter(PerfProbeKind.FrameStart);
              const commands = record["commands"];
              const batch: Record<string, unknown>[] = [];
              if (Array.isArray(commands) && commands.length > 0) {
                for (const item of commands) {
                  if (typeof item !== "object" || item === null || Array.isArray(item)) {
                    replyCore(port, false, true, 0n, `${seatPrefix} one GPU batch command is incomplete`);
                    return;
                  }
                  batch.push(item as Record<string, unknown>);
                }
                /* 启动那一次仍先画完再按像素交回。之后的帧把命令和提交放在同一条消息里。 */
                if (splashReadback) {
                  await applyGpuBatch(batch);
                }
              }
              if (splashReadback) {
                splashReadback = false;
                const frame = await Promise.race([
                  presentFrame().then((value) => value, (): null => null),
                  new Promise<null>((resolve): void => {
                    setTimeout((): void => { resolve(null); }, 250);
                  }),
                ]);
                if (frame === null) {
                  replyCore(port, true, true, 0n, "");
                  return;
                }
                perfMark(PerfProbeKind.GpuPresent, probeId, frame.frameWidth, frame.frameHeight, 0);
                perfCounter(PerfProbeKind.GpuPresent);
                if (!publishFrame(frame.frameWidth, frame.frameHeight, frame.pixels, null)) {
                  replyCore(port, false, true, 0n, `${seatPrefix} the frame copy could not be transferred`);
                  return;
                }
                replyCore(port, true, true, 0n, "");
                return;
              }
              /* 提交即完成。副本稍后送到页面，监督核不必等这一帧扫完。 */
              const hand = beginHandoff(batch);
              void hand.accepted.catch((): void => undefined);
              void hand.frame.then((frame): void => {
                perfMark(PerfProbeKind.GpuPresent, probeId, frame.frameWidth, frame.frameHeight, 0);
                perfCounter(PerfProbeKind.GpuPresent);
                if (!publishFrame(frame.frameWidth, frame.frameHeight, frame.pixels, frame.bitmap, frame.originX, frame.originY, frame.scroll)) {
                  frame.bitmap?.close();
                }
              }, (): void => undefined);
              /* 提交即交回：命令和提交已经在同一条消息里进入显卡线程，监督核
                 不再等返回 accepted；帧由 hand.frame 在显卡完成后送回。 */
              replyCore(port, true, true, 0n, "");
              return;
            }
            const outcome = await applyGpuCommand(record);
            const outputBytes = outcome.bytes;
            const computeDst = record["computeDst"];
            if (outputBytes !== null) {
              if (typeof computeDst !== "number" || !Number.isSafeInteger(computeDst) || computeDst < 0 || computeDst % 8 !== 0) {
                replyCore(port, false, true, 0n, `${seatPrefix} compute output address is invalid`);
                return;
              }
              const expected = record["computeBytes"];
              if (typeof expected === "number" && expected !== outputBytes.byteLength) {
                replyCore(port, false, true, 0n, `${seatPrefix} compute output byte length mismatch`);
                return;
              }
              const target = BigInt(computeDst);
              await demandBytes(target, outputBytes.byteLength);
              sharedMemoryLink().writeByteSpan(requireByteAddressOfBit(target), outputBytes);
              noteModeSpan(target, outputBytes, "span-w");
              noteDebugSpan(target, outputBytes);
              noteFirmwareSpan(target, outputBytes);
              flushSnapshots();
              replyCore(port, true, false, BigInt(outputBytes.byteLength), "");
              return;
            }
            const id = outcome.value;
            if (id === null) {
              replyCore(port, true, true, 0n, "");
              return;
            }
            replyCore(port, true, false, BigInt(id), "");
            return;
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} the gpu command failed`;
            /* 画启动画面的命令若不应，固件会停在 present 前面，进不了看 5952 的循环。
               这次当成画完，让固件继续把 4096 写成 1。 */
            if (message.includes("did not finish")) {
              replyCore(port, true, true, 0n, "");
              return;
            }
            replyCore(port, false, true, 0n, message);
          }
        })();
      }

      function onCoreGpuBatch(port: MessagePort, record: Record<string, unknown>): void {
        const commands = record["commands"];
        /* 核心已经按指令顺序抄好整数。这里只负责一次送进显卡，再一次把成败交回核心。 */
        if (!Array.isArray(commands)) {
          port.postMessage({ kind: "gpu-batch-result", ok: false, message: `${seatPrefix} the GPU batch is incomplete` });
          return;
        }
        const batch: Record<string, unknown>[] = [];
        for (const item of commands) {
          if (typeof item !== "object" || item === null || Array.isArray(item)) {
            port.postMessage({ kind: "gpu-batch-result", ok: false, message: `${seatPrefix} one GPU batch command is incomplete` });
            return;
          }
          batch.push(item as Record<string, unknown>);
        }
        try {
          queueGpuBatch(batch);
          port.postMessage({ kind: "gpu-batch-result", ok: true, message: "" });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} the GPU batch failed`;
          port.postMessage({ kind: "gpu-batch-result", ok: false, message });
        }
      }

      /**
       * 映射区里还没调入的页，在这次读或写之前用一次搬运补齐。
       * 搬运失败不写半页。普通内存地址直接返回。
       */
      async function demandBytes(address: bigint, byteCount: number): Promise<void> {
        const byteAddress = byteAddressOfBit(address);
        if (byteAddress === null) {
          return;
        }
        await bringInRanges(
          machineMap(),
          byteAddress,
          byteCount,
          async (run): Promise<Uint8Array | null> => {
            try {
              if (run.offset > BigInt(Number.MAX_SAFE_INTEGER)) {
                return null;
              }
              const carried = await Carry(run.port, run.handle, Number(run.offset), run.count);
              if (carried === null) {
                return null;
              }
              if (carried.status !== 0 || carried.bytes.length !== run.count) {
                return null;
              }
              return carried.bytes;
            } catch {
              return null;
            }
          },
          (at, bytes): void => {
            sharedMemoryLink().writeByteSpan(at, bytes);
          },
        );
      }

      /** 按访存字宽算出覆盖的八位组，再调页。负地址留给原来的内存拒绝。 */
      async function demandAccess(address: bigint, opcode: number): Promise<void> {
        if (address < 0n) {
          return;
        }
        const memoryOpcode = toMemoryOpcode(opcode);
        if (memoryOpcode === null) {
          return;
        }
        const bits = memoryOpcodeWidth(memoryOpcode);
        const aligned = address - (address % 8n);
        const endBit = address + BigInt(bits);
        const remainder = endBit % 8n;
        const end = remainder === 0n ? endBit : endBit + (8n - remainder);
        const count = Number((end - aligned) / 8n);
        if (!Number.isSafeInteger(count) || count < 1) {
          return;
        }
        await demandBytes(aligned, count);
      }

      function onCoreMap(port: MessagePort, record: Record<string, unknown>): void {
        const kind = record["kind"];
        if (kind === "mmap") {
          const index = record["port"];
          const handle = record["handle"];
          const length = record["length"];
          if (typeof index !== "number" || typeof handle !== "number" || typeof length !== "number") {
            port.postMessage({ kind: "port-result", ok: false, value: 0n, message: "map request was rejected" });
            return;
          }
          const address = machineMap().map(index, handle, length);
          if (address === null) {
            port.postMessage({ kind: "port-result", ok: false, value: 0n, message: "map request was rejected" });
            return;
          }
          const bitAddress = bitAddressOfByte(address);
          if (bitAddress === null) {
            port.postMessage({ kind: "port-result", ok: false, value: 0n, message: "map request was rejected" });
            return;
          }
          port.postMessage({ kind: "port-result", ok: true, value: bitAddress, message: "" });
          return;
        }
        const address = record["address"];
        const length = record["length"];
        if (typeof address !== "bigint" || typeof length !== "number") {
          port.postMessage({ kind: "port-result", ok: false, value: 0n, message: "map request was rejected" });
          return;
        }
        const byteAddress = byteAddressOfBit(address);
        if (byteAddress === null) {
          port.postMessage({ kind: "port-result", ok: false, value: 0n, message: "map request was rejected" });
          return;
        }
        const region = machineMap().region(byteAddress, length);
        if (region === null) {
          port.postMessage({ kind: "port-result", ok: false, value: 0n, message: "map request was rejected" });
          return;
        }
        try {
          /* Zero in bounded chunks instead of allocating the whole mapping. */
          const zero = new Uint8Array(1024 * 1024);
          let cleared = 0n;
          while (cleared < region.octets) {
            const remaining = region.octets - cleared;
            const take = remaining < BigInt(zero.length) ? Number(remaining) : zero.length;
            sharedMemoryLink().writeByteSpan(region.address + cleared, zero.subarray(0, take));
            cleared += BigInt(take);
          }
        } catch {
          port.postMessage({ kind: "port-result", ok: false, value: 0n, message: "map request was rejected" });
          return;
        }
        if (!machineMap().unmap(byteAddress, length)) {
          port.postMessage({ kind: "port-result", ok: false, value: 0n, message: "map request was rejected" });
          return;
        }
        port.postMessage({ kind: "port-result", ok: true, value: 0n, message: "" });
      }

      function onCorePort(port: MessagePort, record: Record<string, unknown>): void {
        const kind = record["kind"];
        if (kind === "mmap" || kind === "munmap") {
          onCoreMap(port, record);
          return;
        }
        try {
          if (kind === "carry") {
            const index = record["port"];
            const handle = record["handle"];
            const offset = record["offset"];
            const address = record["address"];
            const count = record["count"];
            if (typeof index !== "number" || typeof handle !== "number" || typeof offset !== "number" || typeof address !== "bigint" || typeof count !== "number") {
              throw new Error(`${seatPrefix} fill command is incomplete`);
            }
            const byteAddress = byteAddressOfBit(address);
            if (byteAddress === null) {
              throw new Error(`${seatPrefix} fill address is not an aligned byte address`);
            }
            void Carry(index, handle, offset, count).then(async (carried) => {
              if (carried === null) {
                port.postMessage({ kind: "port-result", ok: false, value: 0n, message: `${seatPrefix} this port cannot fill` });
                return;
              }
              if (carried.status !== 0) {
                port.postMessage({ kind: "port-result", ok: true, value: BigInt(-carried.status), message: "" });
                return;
              }
              try {
                /* 整段一次写完时，主板线程停在内存事务里，F12 和设置页的绘制都要等这次装入结束。
                   每 32KiB 让出一次消息循环，键盘和固件交换才能插进来。 */
                const piece = 1048576;
                const bytes = carried.bytes;
                if (bytes.length <= piece) {
                  sharedMemoryLink().writeByteSpan(byteAddress, bytes);
                } else {
                  let cursor = 0;
                  while (cursor < bytes.length) {
                    const next = Math.min(bytes.length, cursor + piece);
                    sharedMemoryLink().writeByteSpan(byteAddress + BigInt(cursor), bytes.subarray(cursor, next));
                    cursor = next;
                    if (cursor < bytes.length) {
                      await new Promise<void>((resolve): void => {
                        setTimeout(resolve, 0);
                      });
                    }
                  }
                }
                const carriedLength = bytes.length;
                releaseDirectCarryReply(bytes);
                port.postMessage({ kind: "port-result", ok: true, value: BigInt(carriedLength), message: "" });
              } catch (error: unknown) {
                const message = error instanceof Error ? error.message : `${seatPrefix} a handle read failed`;
                port.postMessage({ kind: "port-result", ok: false, value: 0n, message });
              }
            }).catch((error: unknown) => {
              const message = error instanceof Error ? error.message : `${seatPrefix} a handle read failed`;
              port.postMessage({ kind: "port-result", ok: false, value: 0n, message });
            });
            return;
          }
          if (kind === "offer") {
            const index = record["port"];
            const requestAddress = record["request"];
            const requestLength = record["length"];
            const replyAddress = record["reply"];
            const replyMax = record["limit"];
            if (typeof index !== "number" || typeof requestAddress !== "bigint" || typeof requestLength !== "number" || typeof replyAddress !== "bigint" || typeof replyMax !== "number") {
              throw new Error(`${seatPrefix} offer command is incomplete`);
            }
            if (requestLength < 0 || replyMax < 0 || requestLength > 268435456 || replyMax > 268435456) {
              throw new Error(`${seatPrefix} offer length is out of range`);
            }
            const lease = acquireOfferRequest(requestAddress, requestLength);
            void Offer(index, lease.request, replyMax).then((offered) => {
              if (offered === null) {
                port.postMessage({ kind: "port-result", ok: false, value: 0n, message: `${seatPrefix} this port cannot offer` });
                return;
              }
              if (offered.status !== 0 || offered.bytes.length > replyMax) {
                const status = offered.status !== 0 ? offered.status : 7;
                port.postMessage({ kind: "port-result", ok: true, value: BigInt(-status), message: "" });
                return;
              }
              try {
                if (offered.bytes.length > 0) {
                  sharedMemoryLink().writeByteSpan(requireByteAddressOfBit(replyAddress), offered.bytes);
                }
                port.postMessage({ kind: "port-result", ok: true, value: BigInt(offered.bytes.length), message: "" });
              } catch (error: unknown) {
                const message = error instanceof Error ? error.message : `${seatPrefix} an offer failed`;
                port.postMessage({ kind: "port-result", ok: false, value: 0n, message });
              }
            }).catch((error: unknown) => {
              const message = error instanceof Error ? error.message : `${seatPrefix} an offer failed`;
              port.postMessage({ kind: "port-result", ok: false, value: 0n, message });
            }).finally(lease.release);
            return;
          }
          if (kind === "fill") {
            const index = record["port"];
            const address = record["address"];
            const count = record["count"];
            if (typeof index !== "number" || typeof address !== "bigint" || typeof count !== "number") {
              throw new Error(`${seatPrefix} carry command is incomplete`);
            }
            const drained = Drain(index, count);
            if (drained === null) {
              throw new Error(`${seatPrefix} this port cannot carry`);
            }
            if (drained.status !== 0) {
              port.postMessage({ kind: "port-result", ok: true, value: BigInt(-drained.status), message: "" });
              return;
            }
            sharedMemoryLink().writeByteSpan(requireByteAddressOfBit(address), drained.bytes);
            port.postMessage({ kind: "port-result", ok: true, value: BigInt(drained.bytes.length), message: "" });
            return;
          }
          if (kind === "port-state") {
            const index = record["port"];
            if (typeof index !== "number") {
              throw new Error(`${seatPrefix} port ordinal is incomplete`);
            }
            port.postMessage({ kind: "port-result", ok: true, value: BigInt(State(index)), message: "" });
            return;
          }
          if (kind === "port-char") {
            const index = record["port"];
            const offset = record["offset"];
            if (typeof index !== "number" || typeof offset !== "number") {
              throw new Error(`${seatPrefix} device id read is incomplete`);
            }
            port.postMessage({ kind: "port-result", ok: true, value: BigInt(Identity(index, offset)), message: "" });
            return;
          }
          if (kind === "port-byte") {
            const index = record["port"];
            const field = record["field"];
            const offset = record["offset"];
            if (typeof index !== "number" || typeof field !== "number" || typeof offset !== "number") {
              throw new Error(`${seatPrefix} device field read is incomplete`);
            }
            port.postMessage({ kind: "port-result", ok: true, value: BigInt(FieldChar(index, field, offset)), message: "" });
            return;
          }
          if (kind === "query") {
            const seat = record["seat"];
            const field = record["field"];
            const index = record["index"];
            if (typeof seat !== "number" || typeof field !== "number" || typeof index !== "number") {
              throw new Error(`${seatPrefix} query command is incomplete`);
            }
            port.postMessage({ kind: "port-result", ok: true, value: queryHardware(seat, field, index), message: "" });
            return;
          }
          if (kind === "query-span") {
            const seat = record["seat"];
            const field = record["field"];
            const index = record["index"];
            const count = record["count"];
            if (typeof seat !== "number" || typeof field !== "number" || typeof index !== "number" || typeof count !== "number") {
              throw new Error(`${seatPrefix} query command is incomplete`);
            }
            if (!Number.isInteger(count) || count < 1 || count > 32) {
              throw new Error(`${seatPrefix} query span is outside 1 to 32`);
            }
            const values: bigint[] = [];
            for (let step = 0; step < count; step += 1) {
              values.push(queryHardware(seat, field, index + step));
            }
            const first = values[0] ?? 0n;
            port.postMessage({ kind: "port-result", ok: true, value: first, values, message: "" });
            return;
          }
          const index = record["port"];
          const direction = record["direction"];
          const data = record["data"];
          if (typeof index !== "number" || typeof direction !== "number" || typeof data !== "bigint") {
            throw new Error(`${seatPrefix} exchange command is incomplete`);
          }
          if (data < 0n || data > 0xffffffffffffffffn) {
            throw new Error(`${seatPrefix} exchange integer does not fit in 64 bits`);
          }
          if (direction === 2) {
            const done = finishDirectionTwo(index, data, (way, word): Uint8Array => {
              const packed = new Uint8Array(8);
              let rest = word;
              for (let octet = 0; octet < 8; octet += 1) {
                packed[octet] = Number(rest & 0xffn);
                rest >>= 8n;
              }
              const exchanged = Exchange(index, way, packed);
              if (exchanged instanceof Promise) {
                throw new Error(`${seatPrefix} the expansion exchange is not ready`);
              }
              return exchanged;
            });
            port.postMessage({
              kind: "port-result",
              ok: true,
              value: done.value,
              bytes: done.snapshot ?? undefined,
              message: "",
            });
            if (done.snapshot !== null) {
              commitDirectionSnapshot(data, done.snapshot);
            }
            return;
          }
          const payload = new Uint8Array(8);
          let rest = data;
          for (let octet = 0; octet < 8; octet += 1) {
            payload[octet] = Number(rest & 0xffn);
            rest >>= 8n;
          }
          const result = Exchange(index, direction, payload);
          if (result instanceof Promise) {
            void result.then((value: Uint8Array) => {
              postExchangeResult(port, value);
            }).catch((error: unknown) => {
              const message = error instanceof Error ? error.message : `${seatPrefix} an expansion access failed`;
              port.postMessage({ kind: "port-result", ok: false, value: 0n, message });
            });
            return;
          }
          postExchangeResult(port, result);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} an expansion access failed`;
          port.postMessage({ kind: "port-result", ok: false, value: 0n, message });
        }
      }

      function onCoreMemoryClock(port: MessagePort, record: Record<string, unknown>): void {
        const link = sharedMemoryLink();
        try {
          if (record["kind"] === "mem-hertz") {
            const hertz = record["hertz"];
            if (typeof hertz !== "number") {
              replyCore(port, false, true, 0n, `${seatPrefix} the memory hertz message is incomplete`);
              return;
            }
            link.setHertz(BigInt(hertz));
            replyCore(port, true, true, 0n, "");
            return;
          }
          const metric = record["metric"];
          if (typeof metric !== "number") {
            replyCore(port, false, false, 0n, `${seatPrefix} the memory metric message is incomplete`);
            return;
          }
          const value = link.metric(BigInt(metric));
          replyCore(port, true, false, value, "");
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} memory hertz failed`;
          replyCore(port, false, true, 0n, message);
        }
      }

      interface SettledAccess {
        readonly value: bigint;
        readonly found: number;
        readonly span: bigint[] | null;
      }

      function batchBytes(value: unknown, length: number): Uint8Array | null {
        if (!(value instanceof Uint8Array) || value.length !== length) {
          return null;
        }
        return value;
      }

      function batchNumbers(value: unknown, length: number): number[] | null {
        if (!Array.isArray(value) || value.length !== length) {
          return null;
        }
        const numbers: number[] = [];
        for (let index = 0; index < length; index += 1) {
          const item: unknown = value[index];
          if (typeof item !== "number" || !Number.isInteger(item)) {
            return null;
          }
          numbers.push(item);
        }
        return numbers;
      }

      function batchBigints(value: unknown, length: number): bigint[] | null {
        if (!Array.isArray(value) || value.length !== length) {
          return null;
        }
        const words: bigint[] = [];
        for (const item of value) {
          if (typeof item !== "bigint") {
            return null;
          }
          words.push(item);
        }
        return words;
      }

      /**
       * 做批里的一条。失败抛出原来的语句，调用方停在这一条，不继续后面的。
       * 种类编号与核心里的 AccessExec 起一组相同，只在这条内部消息上使用。
       */
      async function settleOne(
        tag: number,
        opcode: number,
        address: bigint,
        data: bigint,
        a: number,
        b: number,
        c: number,
        d: number,
      ): Promise<SettledAccess> {
        if (tag === 1) {
          const ring = inputRingMemory(opcode, address, data);
          if (ring.hit) {
            if (!ring.isStore) {
              noteModeLoad(address, ring.value);
            }
            return { value: ring.value, found: 0, span: null };
          }
          /* 编译器帧指针格是普通内存。装入程序占着 NAS 搬运时，按页调入会一直等。 */
          if (address !== 70729728n) {
            await demandAccess(address, opcode);
          }
          const instruction = createMemoryInstruction(opcode, address, data);
          const direction = memoryOpcodeDirection(instruction.Opcode);
          if (direction === ChannelDirectionRead) {
            const loaded = ExecuteLoad(instruction);
            noteModeLoad(address, loaded);
            return { value: loaded, found: 0, span: null };
          }
          ExecuteStore(instruction);
          /* 只认整字。拆开的八位组由另一条路径拼回去，避免高位的 0 把开关盖掉。 */
          if (opcode === MemoryOpcodeStore64 && address === DebugSwitchAddress) {
            noteDebugWord(data);
          }
          if (opcode === MemoryOpcodeStore64) {
            noteFirmwareWord(address, data);
          }
          return { value: 0n, found: 0, span: null };
        }
        if (tag === 2) {
          if (d > 1) {
            if (!Number.isInteger(d) || d > 32) {
              throw new Error(`${seatPrefix} query span is outside 1 to 32`);
            }
            const span: bigint[] = [];
            for (let step = 0; step < d; step += 1) {
              span.push(queryHardware(a, b, c + step));
            }
            return { value: span[0] ?? 0n, found: 0, span };
          }
          return { value: queryHardware(a, b, c), found: 0, span: null };
        }
        if (tag === 3) {
          const word = pullInbox();
          return { value: word ?? 0n, found: word === null ? 0 : 1, span: null };
        }
        if (tag === 4) {
          if (data < 0n || data > 0xffffffffffffffffn) {
            throw new Error(`${seatPrefix} exchange integer does not fit in 64 bits`);
          }
          /* 方向 2 把入站队列按方向 0 送进这个口，并把快照写到载荷给出的位地址。设备不看见方向 2。 */
          if (b === 2) {
            const done = finishDirectionTwo(a, data, (direction, word): Uint8Array => {
              const payload = new Uint8Array(8);
              let rest = word;
              for (let octet = 0; octet < 8; octet += 1) {
                payload[octet] = Number(rest & 0xffn);
                rest >>= 8n;
              }
              const exchanged = Exchange(a, direction, payload);
              if (exchanged instanceof Promise) {
                throw new Error(`${seatPrefix} the expansion exchange is not ready`);
              }
              return exchanged;
            });
            /* 快照随结果带回。共享内存的补写等键环落地后再做，不挡这一次回复。 */
            if (done.snapshot !== null && done.snapshot.length >= 40 && done.value >= 0n) {
              rememberSnapshot(data, done.snapshot);
              const words: bigint[] = [];
              for (let step = 0; step < 5; step += 1) {
                let packed = 0n;
                for (let octet = 0; octet < 8; octet += 1) {
                  packed |= BigInt(done.snapshot[step * 8 + octet] ?? 0) << BigInt(octet * 8);
                }
                words.push(packed);
              }
              return { value: done.value, found: 0, span: words };
            }
            return { value: done.value, found: 0, span: null };
          }
          const payload = new Uint8Array(8);
          let rest = data;
          for (let octet = 0; octet < 8; octet += 1) {
            payload[octet] = Number(rest & 0xffn);
            rest >>= 8n;
          }
          const exchanged = Exchange(a, b, payload);
          const bytes = exchanged instanceof Promise ? await exchanged : exchanged;
          if (bytes.length !== 8) {
            throw new Error(`${seatPrefix} exchange result is not 8 octets`);
          }
          let value = 0n;
          for (let octet = 0; octet < 8; octet += 1) {
            value += BigInt(bytes[octet] ?? 0) << BigInt(octet * 8);
          }
          return { value, found: 0, span: null };
        }
        if (tag === 5) {
          const drained = Drain(a, c);
          if (drained === null) {
            throw new Error(`${seatPrefix} this port cannot carry`);
          }
          if (drained.status !== 0) {
            return { value: BigInt(-drained.status), found: 0, span: null };
          }
          sharedMemoryLink().writeByteSpan(requireByteAddressOfBit(address), drained.bytes);
          return { value: BigInt(drained.bytes.length), found: 0, span: null };
        }
        if (tag === 6) {
          const carried = await Carry(a, b, c, d);
          if (carried === null) {
            throw new Error(`${seatPrefix} this port cannot fill`);
          }
          if (carried.status !== 0) {
            return { value: BigInt(-carried.status), found: 0, span: null };
          }
          sharedMemoryLink().writeByteSpan(requireByteAddressOfBit(address), carried.bytes);
          const carriedLength = carried.bytes.length;
          releaseDirectCarryReply(carried.bytes);
          return { value: BigInt(carriedLength), found: 0, span: null };
        }
        if (tag === 10) {
          if (!Number.isInteger(b) || !Number.isInteger(c) || b < 0 || c < 0 || b > 268435456 || c > 268435456) {
            throw new Error(`${seatPrefix} offer length is out of range`);
          }
          const lease = acquireOfferRequest(address, b);
          let offered: Awaited<ReturnType<typeof Offer>>;
          try {
            offered = await Offer(a, lease.request, c);
          } finally {
            lease.release();
          }
          if (offered === null) {
            throw new Error(`${seatPrefix} this port cannot offer`);
          }
          if (offered.status !== 0 || offered.bytes.length > c) {
            const status = offered.status !== 0 ? offered.status : 7;
            return { value: BigInt(-status), found: 0, span: null };
          }
          if (offered.bytes.length > 0) {
            sharedMemoryLink().writeByteSpan(requireByteAddressOfBit(data), offered.bytes);
          }
          return { value: BigInt(offered.bytes.length), found: 0, span: null };
        }
        if (tag === 7) {
          return { value: BigInt(State(a)), found: 0, span: null };
        }
        if (tag === 8) {
          return { value: BigInt(Identity(a, c)), found: 0, span: null };
        }
        if (tag === 9) {
          return { value: BigInt(FieldChar(a, b, c)), found: 0, span: null };
        }
        throw new Error(`${seatPrefix} memory command is incomplete`);
      }

      function postAccessBatch(
        port: MessagePort,
        ok: boolean,
        done: number,
        attempted: boolean,
        message: string,
        value: readonly bigint[],
        found: Uint8Array,
        spanAt: readonly number[],
        spanList: readonly bigint[][],
      ): void {
        port.postMessage({
          kind: "access-batch-result",
          ok,
          done,
          attempted,
          message,
          value,
          found,
          spanAt,
          spanList,
        });
      }

      /**
       * 按客程序顺序做完一批已经离开核心的访问。
       * 某一条失败时，它前面的结果留下，这一条和后面的不再做。
       */
      async function runAccessBatch(port: MessagePort, record: Record<string, unknown>): Promise<void> {
        const tag = record["tag"];
        if (!(tag instanceof Uint8Array) || tag.length < 1 || tag.length > 100000) {
          postAccessBatch(port, false, 0, false, `${seatPrefix} memory command is incomplete`, [], new Uint8Array(0), [], []);
          return;
        }
        const length = tag.length;
        const opcode = batchBytes(record["opcode"], length);
        const address = batchBigints(record["address"], length);
        const data = batchBigints(record["data"], length);
        const a = batchNumbers(record["a"], length);
        const b = batchNumbers(record["b"], length);
        const c = batchNumbers(record["c"], length);
        const d = batchNumbers(record["d"], length);
        if (opcode === null || address === null || data === null || a === null || b === null || c === null || d === null) {
          postAccessBatch(port, false, 0, false, `${seatPrefix} memory command is incomplete`, [], new Uint8Array(0), [], []);
          return;
        }
        const value: bigint[] = [];
        const found = new Uint8Array(length);
        const spanAt: number[] = [];
        const spanList: bigint[][] = [];
        for (let index = 0; index < length; index += 1) {
          try {
            const one = await settleOne(
              tag[index] ?? 0,
              opcode[index] ?? 0,
              address[index] ?? 0n,
              data[index] ?? 0n,
              a[index] ?? 0,
              b[index] ?? 0,
              c[index] ?? 0,
              d[index] ?? 0,
            );
            value.push(one.value);
            found[index] = one.found;
            if (one.span !== null) {
              spanAt.push(index);
              spanList.push(one.span);
            }
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} a memory access failed`;
            postAccessBatch(port, false, index, true, message, value, found.slice(0, index), spanAt, spanList);
            return;
          }
        }
        postAccessBatch(port, true, length, false, "", value, found, spanAt, spanList);
      }

      function onCoreExec(port: MessagePort, data: unknown): void {
        const record = asRecord(data);
        if (record?.["kind"] === "sync-memory") {
          onSyncMemoryRequest();
          return;
        }
        if (record?.["kind"] === "inbox") {
          const word = pullInbox();
          port.postMessage({
            kind: "inbox-result",
            found: word === null ? 0n : 1n,
            value: word ?? 0n,
          });
          return;
        }
        if (record?.["kind"] === "mem-hertz" || record?.["kind"] === "mem-metric") {
          onCoreMemoryClock(port, record);
          return;
        }
        if (record?.["kind"] === "xchg" || record?.["kind"] === "fill" || record?.["kind"] === "carry" || record?.["kind"] === "offer" || record?.["kind"] === "mmap" || record?.["kind"] === "munmap" || record?.["kind"] === "port-state" || record?.["kind"] === "port-char" || record?.["kind"] === "port-byte" || record?.["kind"] === "query" || record?.["kind"] === "query-span") {
          const tag = record["tag"];
          if (typeof tag === "number") {
            const raw = port;
            const tagged = {
              postMessage(message: unknown): void {
                if (typeof message === "object" && message !== null) {
                  raw.postMessage({ ...(message as Record<string, unknown>), tag });
                } else {
                  raw.postMessage(message);
                }
              },
            } as unknown as MessagePort;
            onCorePort(tagged, record);
          } else {
            onCorePort(port, record);
          }
          return;
        }
        if (record?.["kind"] === "gpu") {
          onCoreGpu(port, record);
          return;
        }
        if (record?.["kind"] === "gpu-batch") {
          onCoreGpuBatch(port, record);
          return;
        }
        if (record?.["kind"] === "access-batch") {
          void runAccessBatch(port, record);
          return;
        }
        if (record?.["kind"] === "store-span") {
          const address = record["address"];
          const bytes = record["bytes"];
          if (typeof address !== "bigint" || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > SpanCeilBytes || address < 0n || address % 8n !== 0n) {
            port.postMessage({ kind: "store-span-result", ok: false, message: `${seatPrefix} native store failed`, tag: record["tag"] });
            return;
          }
          void (async (): Promise<void> => {
            try {
              await demandBytes(address, bytes.length);
              sharedMemoryLink().writeByteSpan(requireByteAddressOfBit(address), bytes);
              noteModeSpan(address, bytes, "span-w");
              noteDebugSpan(address, bytes);
              noteFirmwareSpan(address, bytes);
              flushSnapshots();
              port.postMessage({ kind: "store-span-result", ok: true, message: "", tag: record["tag"] });
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : `${seatPrefix} native store failed`;
              port.postMessage({ kind: "store-span-result", ok: false, message, tag: record["tag"] });
            }
          })();
          return;
        }
        if (record?.["kind"] === "store-spans") {
          const addresses = record["addresses"];
          const parts = record["parts"];
          if (!isUnknownList(addresses) || !isUnknownList(parts) || addresses.length !== parts.length || addresses.length < 2 || addresses.length > 128) {
            port.postMessage({ kind: "store-spans-result", ok: false, message: `${seatPrefix} native store failed`, tag: record["tag"] });
            return;
          }
          const runs: { readonly address: bigint; readonly bytes: Uint8Array }[] = [];
          for (let index = 0; index < addresses.length; index += 1) {
            const address = addresses[index];
            const bytes = parts[index];
            if (typeof address !== "bigint" || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > SpanCeilBytes || address < 0n || address % 8n !== 0n) {
              port.postMessage({ kind: "store-spans-result", ok: false, message: `${seatPrefix} native store failed` });
              return;
            }
            runs.push({ address, bytes });
          }
          void (async (): Promise<void> => {
            try {
              for (const run of runs) {
                await demandBytes(run.address, run.bytes.length);
              }
              sharedMemoryLink().writeByteSpans(
                runs.map((run): { readonly address: bigint; readonly bytes: Uint8Array } => ({
                  address: requireByteAddressOfBit(run.address),
                  bytes: run.bytes,
                })),
              );
              for (const run of runs) {
                noteModeSpan(run.address, run.bytes, "span-w");
                noteDebugSpan(run.address, run.bytes);
                noteFirmwareSpan(run.address, run.bytes);
              }
              flushSnapshots();
              port.postMessage({ kind: "store-spans-result", ok: true, message: "", tag: record["tag"] });
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : `${seatPrefix} native store failed`;
              port.postMessage({ kind: "store-spans-result", ok: false, message, tag: record["tag"] });
            }
          })();
          return;
        }
        if (record?.["kind"] === "load-span") {
          const address = record["address"];
          const length = record["length"];
          if (typeof address !== "bigint" || typeof length !== "number" || !Number.isInteger(length) || length < 1 || length > SpanCeilBytes || address < 0n || address % 8n !== 0n) {
            port.postMessage({ kind: "load-span-result", ok: false, bytes: null, message: `${seatPrefix} install memory access`, tag: record["tag"] });
            return;
          }
          void (async (): Promise<void> => {
            try {
              await demandBytes(address, length);
              const bytes = sharedMemoryLink().readByteSpan(requireByteAddressOfBit(address), length);
              noteModeSpan(address, bytes, "span-r");
              port.postMessage({ kind: "load-span-result", ok: true, bytes, message: "", tag: record["tag"] });
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : `${seatPrefix} install memory access`;
              port.postMessage({ kind: "load-span-result", ok: false, bytes: null, message, tag: record["tag"] });
            }
          })();
          return;
        }
        if (record?.["kind"] === "move-span") {
          const from = record["from"];
          const to = record["to"];
          const length = record["length"];
          if (typeof from !== "bigint" || typeof to !== "bigint" || typeof length !== "number"
            || !Number.isInteger(length) || length < 1 || length > SpanCeilBytes
            || from < 0n || to < 0n || from % 8n !== 0n || to % 8n !== 0n) {
            port.postMessage({ kind: "move-span-result", ok: false, message: `${seatPrefix} native move failed`, tag: record["tag"] });
            return;
          }
          void (async (): Promise<void> => {
            try {
              await demandBytes(from, length);
              await demandBytes(to, length);
              sharedMemoryLink().moveByteSpan(requireByteAddressOfBit(from), requireByteAddressOfBit(to), length);
              flushSnapshots();
              port.postMessage({ kind: "move-span-result", ok: true, message: "", tag: record["tag"] });
            } catch (error: unknown) {
              const message = error instanceof Error ? error.message : `${seatPrefix} native move failed`;
              port.postMessage({ kind: "move-span-result", ok: false, message, tag: record["tag"] });
            }
          })();
          return;
        }
        if (record?.["kind"] !== "exec") {
          return;
        }
        const opcode = record["opcode"];
        const address = record["address"];
        const word = record["data"];
        if (typeof opcode !== "number" || typeof address !== "bigint" || typeof word !== "bigint") {
          port.postMessage({
            kind: "exec-result",
            ok: false,
            isStore: false,
            value: 0n,
            message: `${seatPrefix} memory command is incomplete`,
          });
          return;
        }
        void (async (): Promise<void> => {
          try {
            const ring = inputRingMemory(opcode, address, word);
            if (ring.hit) {
              if (!ring.isStore) {
                noteModeLoad(address, ring.value);
              }
              port.postMessage({
                kind: "exec-result",
                ok: true,
                isStore: ring.isStore,
                value: ring.value,
                message: "",
              });
              return;
            }
            /* 编译器帧指针格是普通内存。装入程序占着 NAS 搬运时，按页调入会一直等。 */
            if (address !== 70729728n) {
              await demandAccess(address, opcode);
            }
            const instruction = createMemoryInstruction(opcode, address, word);
            const direction = memoryOpcodeDirection(instruction.Opcode);
            if (direction === ChannelDirectionRead) {
              const value = ExecuteLoad(instruction);
              noteModeLoad(address, value);
              port.postMessage({ kind: "exec-result", ok: true, isStore: false, value, message: "" });
              return;
            }
            ExecuteStore(instruction);
            if (opcode === MemoryOpcodeStore64 && address === DebugSwitchAddress) {
              noteDebugWord(word);
            }
            if (opcode === MemoryOpcodeStore64) {
              noteFirmwareWord(address, word);
            }
            port.postMessage({ kind: "exec-result", ok: true, isStore: true, value: 0n, message: "" });
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : `${seatPrefix} a memory access failed`;
            port.postMessage({ kind: "exec-result", ok: false, isStore: false, value: 0n, message });
          }
        })();
      }

      /** 页面把诊断页交来时，转发给 CPU 线程。CPU 还没起来时，seatCpu 的 bind 会再带一次。 */
      export function attachTrace(buffer: SharedArrayBuffer | null): void {
        const worker = cpuWorker;
        if (worker === null) {
          return;
        }
        worker.postMessage({ kind: "trace", buffer });
      }

      /** 把性能探针页交给 CPU 线程与全部核心线程；未创建时绑定消息会补带。 */
      export function attachPerfProbe(buffer: SharedArrayBuffer | null): void {
        const worker = cpuWorker;
        if (worker !== null) {
          worker.postMessage({ kind: "perf-probe", buffer });
        }
        for (const entry of live.values()) {
          entry.worker.postMessage({ kind: "perf-probe", buffer });
        }
      }

      function mountOne(ordinal: number): void {
        const worker = QueuedRoot.Hardware.Motherboard.openCoreWorker(ordinal);
        const boardChannel = new MessageChannel();
        const cpuChannel = new MessageChannel();
        const cpu = cpuWorker;
        if (cpu === null) {
          throw new Error(`${seatPrefix} CPU thread is not up`);
        }
        boardChannel.port1.onmessage = (event: MessageEvent): void => {
          onCoreExec(boardChannel.port1, event.data as unknown);
        };
        boardChannel.port1.start();
        worker.postMessage(
          {
            kind: "core",
            ordinal,
            boardPort: boardChannel.port2,
            cpuPort: cpuChannel.port2,
            metrics: QueryRoot.Hardware.Motherboard.openQueryPage(),
            trace: traceBuffer(),
            perf: perfProbeBuffer(),
            ramPool: sharedMemoryLink().ramPool,
            ramDirectory: sharedMemoryLink().ramDirectory,
          },
          [boardChannel.port2, cpuChannel.port2],
        );
        cpu.postMessage({ kind: "mount", ordinal, port: cpuChannel.port1 }, [cpuChannel.port1]);
        live.set(ordinal, { worker, boardPort: boardChannel.port1 });
      }

      /**
       * 坐上 CPU，并按它声明的核心数逐个挂载。
       * 挂载完成后由 CPU 自己调度 0 号核心做一次读位元。
       */
      export async function seatCpu(): Promise<void> {
        const supported = BoardSupportRoot.Hardware.Motherboard.SupportedCpuProtocols;
        const worker = QueuedRoot.Hardware.Motherboard.openCpuWorker();
        cpuWorker = worker;
        /* 电平在主板线程上变。转到 CPU 线程，由那一台已经存在的 ZIRQ2 登记并跟随。 */
        if (!entropyLineWatching) {
          entropyLineWatching = true;
          watchEntropyLine((line, high): void => {
            const current = cpuWorker;
            if (current === null) {
              return;
            }
            current.postMessage({ kind: EntropyLineMessage, line, high });
          });
        }
        if (!clockLineWatching) {
          clockLineWatching = true;
          watchClockLine((line, high): void => {
            const current = cpuWorker;
            if (current === null) {
              return;
            }
            current.postMessage({ kind: ClockLineMessage, line, high });
          });
        }
        if (!zxd2LineWatching) {
          zxd2LineWatching = true;
          watchZxd2Line((line, high): void => {
            const current = cpuWorker;
            if (current === null) {
              return;
            }
            current.postMessage({ kind: Zxd2LineMessage, line, high });
          });
        }
        MetricPageRoot.Hardware.Motherboard.onDisplayBeat((): void => {
          worker.postMessage({ kind: "beat" });
        });
        worker.addEventListener("message", (event: MessageEvent): void => {
          acceptSpanCap(event.data as unknown);
          forwardCoreStop(event.data as unknown);
          forwardHostNote(event.data as unknown);
          const record = asRecord(event.data);
          if (record?.["kind"] === "boot-mark" && typeof record["name"] === "string") {
            markBoot(record["name"]);
          }
        });
        const ready = waitMessage(
          worker,
          (record): boolean => record["kind"] === "ready",
          `${seatPrefix} the CPU thread is not ready`,
        );
        await ready;
        const memoryChannel = new MessageChannel();
        memoryChannel.port1.onmessage = (event: MessageEvent): void => {
          onCoreExec(memoryChannel.port1, event.data as unknown);
        };
        memoryChannel.port1.start();
        const syncMemoryControl = new SharedArrayBuffer(SyncMemoryControlBytes);
        const syncMemoryLane = new SharedArrayBuffer(SyncMemoryLaneBytes);
        syncMemoryChannel = {
          controlView: syncMemoryControlView(syncMemoryControl),
          words: syncMemoryWordView(syncMemoryControl),
          lane: new Uint8Array(syncMemoryLane),
        };
        const memoryLink = sharedMemoryLink();
        worker.postMessage({
          kind: "bind",
          supported,
          clockOrigin: ClockRoot.Hardware.Clock.clockOrigin(),
          metrics: QueryRoot.Hardware.Motherboard.openQueryPage(),
          trace: traceBuffer(),
          perf: perfProbeBuffer(),
          /* 主板与 CPU 线程共用同一块 32 KiB 锁页，kernelRead 才能读到 Smp 页。 */
          lock: SmpLockRoot.Hardware.Cpu.smpLockBuffer(),
          /* ZKP2/ZPP2 客机输入环共享页。宿主写帧，监督核直接读取同一份字节。 */
          inputRing: InputRingRoot.Hardware.Input.inputRingBuffer(),
          break: foregroundBreakShared,
          memoryPort: memoryChannel.port2,
          syncMemoryControl,
          syncMemoryLane,
          ramPool: memoryLink.ramPool,
          ramDirectory: memoryLink.ramDirectory,
        }, [memoryChannel.port2]);
        const seated = await waitMessage(
          worker,
          (record): boolean => record["kind"] === "seated",
          `${seatPrefix} the CPU is not seated`,
        );
        const coreCount = seated["coreCount"];
        if (typeof coreCount !== "number" || !Number.isInteger(coreCount) || coreCount < 1) {
          throw new Error(`${seatPrefix} CPU did not declare a legal core count`);
        }
        declared = coreCount;
        for (let ordinal = 0; ordinal < coreCount; ordinal += 1) {
          mountOne(ordinal);
        }
        worker.postMessage({ kind: "exercise" });
        await waitMessage(
          worker,
          (record): boolean => record["kind"] === "ok",
          `${seatPrefix} CPU trial did not finish`,
        );
      }

      /**
       * 内存坐稳并且引导 logo 已经送上面板之后，补做寄存器和访存核对。
       */
      export async function probeCpu(diagnostics = true): Promise<void> {
        const worker = cpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} CPU is not seated`);
        }
        worker.postMessage({ kind: "probe", diagnostics });
        await waitMessage(
          worker,
          (record): boolean => record["kind"] === "ok",
          `${seatPrefix} CPU probe did not finish`,
        );
      }

      /**
       * 把一段指令文本交给 CPU。CPU 自己从第一条执行到 halt。
       * 主板不解释 ZAP。CPU 不再逐条把指令文本送出来。
       */
      /**
       * 把无扩展名程序二进制交给 CPU。CPU 按记录解码，不再解析助记符。
       * 字节必须已经展开标号。主板不解释这些字节。
       */
      export async function runInstructionBinary(binary: Uint8Array): Promise<void> {
        const worker = cpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} CPU is not seated`);
        }
        worker.postMessage({ kind: "run", binary });
        await waitMessage(
          worker,
          (record): boolean => record["kind"] === "ok",
          `${seatPrefix} instruction sequence did not finish`,
          (record): void => {
            const text = record["text"];
            if (typeof text === "string") {
              globalThis.postMessage({ kind: "trace", text });
            }
          },
        );
      }

      /**
       * 把失败帧交给 CPU，并且不换掉常驻固件的 onmessage。
       * 用另一条监听等 fault-frame-done。这段期间别的失败仍进原来的处理函数，
       * 显卡故障因此还能写到控制台，不会被这次等待吃掉。
       */
      export function runFaultPicture(lines: readonly string[]): Promise<void> {
        const worker = cpuWorker;
        if (worker === null) {
          return Promise.reject(new Error(`${seatPrefix} CPU is not seated`));
        }
        return new Promise((resolve, reject): void => {
          let timer = 0;
          const onMessage = (event: MessageEvent): void => {
            const record = asRecord(event.data as unknown);
            const done = record?.["kind"] === "fault-frame-done" ? record : null;
            if (done === null) {
              return;
            }
            clearTimeout(timer);
            worker.removeEventListener("message", onMessage);
            if (done["ok"] === true) {
              resolve();
              return;
            }
            const message = done["message"];
            reject(new Error(typeof message === "string" ? message : `${seatPrefix} fault picture was not drawn`));
          };
          timer = setTimeout((): void => {
            worker.removeEventListener("message", onMessage);
            reject(new Error(`${seatPrefix} fault picture did not finish`));
          }, 30000);
          worker.addEventListener("message", onMessage);
          worker.postMessage({ kind: "fault-frame", lines });
        });
      }

      export async function runInstructionLines(lines: readonly string[]): Promise<void> {
        const worker = cpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} CPU is not seated`);
        }
        worker.postMessage({ kind: "run", lines });
        await waitMessage(
          worker,
          (record): boolean => record["kind"] === "ok",
          `${seatPrefix} instruction sequence did not finish`,
          (record): void => {
            const text = record["text"];
            if (typeof text === "string") {
              globalThis.postMessage({ kind: "trace", text });
            }
          },
        );
      }

      /**
       * 把二进制装进一颗已停止的核心，不启动。
       * 等 CPU 回 ok。固件循环再 schedule 这一核，读盘和换红点因此不绑在同一次循环上。
       */
      export async function seatBinary(ordinal: number, binary: Uint8Array): Promise<void> {
        const worker = cpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} CPU is not seated`);
        }
        /* 先接上回答，再把程序送过去。核心线程和这条线程并行，倒过来的话 ok 会被上一次等待的处理函数吃掉。 */
        const seated = waitMessage(
          worker,
          (record): boolean => record["kind"] === "ok",
          `${seatPrefix} installed program did not finish`,
        );
        worker.postMessage({ kind: "seat", ordinal, binary });
        await seated;
      }

      /** 交给 CPU 一段不主动 halt 的二进制固件。不等待结束。失败时把整条消息交给调用方。 */
      export function startResidentBinary(binary: Uint8Array, onFault: (data: Record<string, unknown>) => void): void {
        const worker = cpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} CPU is not seated`);
        }
        worker.onmessage = (event: MessageEvent): void => {
          const record = asRecord(event.data as unknown);
          if (record === null) {
            return;
          }
          if (record["kind"] === "guest-done") {
            noteGuest(record);
            return;
          }
          if (record["kind"] === "fault" && typeof record["message"] === "string") {
            onFault(record);
          }
        };
        worker.postMessage({ kind: "run", binary });
      }

      /**
       * 交给 CPU 一段不主动 halt 的固件。
       * 不等待结束。失败时调用 onFault，由调用方决定要不要再画异常画面。
       */
      export function startResidentLines(lines: readonly string[], onFault: (data: Record<string, unknown>) => void): void {
        const worker = cpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} CPU is not seated`);
        }
        worker.onmessage = (event: MessageEvent): void => {
          const record = asRecord(event.data as unknown);
          if (record === null) {
            return;
          }
          if (record["kind"] === "guest-done") {
            noteGuest(record);
            return;
          }
          if (record["kind"] === "fault" && typeof record["message"] === "string") {
            onFault(record);
          }
        };
        worker.postMessage({ kind: "run", lines });
      }

      /**
       * 把一段调试 ZAP 交给 CPU。不等待。
       * 结果由上面的监听转到页面。enabled 是页面当时的固件开关，CPU 再看一次核心是否已停止。
       */
      export function requestDebugRun(lines: readonly string[], enabled: boolean): void {
        const worker = cpuWorker;
        if (worker === null) {
          globalThis.postMessage({
            kind: MailMessage.DebugResult,
            ok: false,
            message: "debug run was refused",
          });
          return;
        }
        worker.postMessage({ kind: MailMessage.DebugRun, lines, enabled });
      }

      /**
       * M2a host-only test API：把 IRQ 测试命令交给 CPU 线程。
       * 答复由 CPU 线程以 IrqTestResult 回来，forwardHostNote 再转给页面。
       */
      export function requestIrqTest(id: number, command: unknown): void {
        const worker = cpuWorker;
        if (worker === null) {
          globalThis.postMessage({
            kind: MailMessage.IrqTestResult,
            id,
            result: { ok: false, code: "CPU_NOT_SEATED" },
          });
          return;
        }
        worker.postMessage({ kind: MailMessage.IrqTest, id, command });
      }

      /**
       * 让一颗不在跑固件的核心执行一段 ZAP。
       * 结果稍后以 guest-done 回来，写进沙盒。这里不等待，也不把失败画成引导故障。
       */
      export function startGuest(ordinal: number, lines: readonly string[], ticket: number): void {
        const worker = cpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} CPU is not seated`);
        }
        worker.postMessage({ kind: "guest", ordinal, lines, ticket });
      }

      function noteGuest(record: Record<string, unknown>): void {
        const ticket = record["ticket"];
        const ok = record["ok"] === true;
        const message = record["message"];
        const incoming = record["registers"];
        if (typeof ticket !== "number" || typeof message !== "string" || !Array.isArray(incoming)) {
          return;
        }
        const registers: bigint[] = [];
        for (const item of incoming) {
          if (typeof item !== "bigint") {
            return;
          }
          registers.push(item);
        }
        SandboxRuntimeRoot.Hardware.Sandbox.noteGuestResult(ticket, ok, message, registers);
      }

      /**
       * 强制卸载一个已挂载核心。
       * 编号超出该实现声明的范围时拒绝。卸载通知 CPU，主板不转交它的保持位。
       */
      export function ForceUnload(ordinal: number): void {
        if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal >= declared) {
          throw new Error(`${seatPrefix} cannot unmount a core outside the declaration`);
        }
        const core = live.get(ordinal);
        if (core === undefined) {
          throw new Error(`${seatPrefix} this core is not seated`);
        }
        core.worker.terminate();
        live.delete(ordinal);
        const cpu = cpuWorker;
        if (cpu !== null) {
          cpu.postMessage({ kind: "unload", ordinal });
        }
      }

      /** F12 在终端接画面之前进入设置。直接把模式写成 2，不等固件下一次交换才看见这个键。 */
      export function noteFirmwareSetup(): void {
        try {
          const link = sharedMemoryLink();
          const handed = link.readByteSpan(792n, 8);
          if ((handed[0] ?? 0) !== 0) {
            return;
          }
          const mode = new Uint8Array(8);
          mode[0] = 2;
          link.writeByteSpan(512n, mode);
        } catch {
          return;
        }
        const cpu = cpuWorker;
        if (cpu !== null) {
          cpu.postMessage({ kind: "setup", hold: true });
        }
        notifyCpuAttention();
      }

      /** 浏览器已经收到 Ctrl+C。先置共享旗标，再叫醒 CPU。取指循环不必等这条消息才看得见。 */
      export function noteForegroundBreak(): void {
        Atomics.store(foregroundBreakView, 0, 1);
        /* 先叫醒 CPU。写共享字要等内存线程，写在后面会把这次中断一直挡在收件箱里。 */
        notifyCpuBreak();
        /* 监督核用普通 load 读 6592。旗标被清掉之后，这一份 1 仍要能从共享内存读回来。 */
        const bytes = new Uint8Array(8);
        bytes[0] = 1;
        try {
          sharedMemoryLink().writeByteSpan(824n, bytes);
        } catch {
          /* 共享页还没接上时，旗标仍能把正在做的调用拉回空转。 */
        }
      }

      /** Ctrl+C 已在环里。监督核正在做调用时，CPU 线程用这个决定要不要回到空转。 */
      export function notifyCpuBreak(): void {
        const cpu = cpuWorker;
        if (cpu === null) {
          return;
        }
        cpu.postMessage({ kind: "break" });
      }

      /** 键盘环次数增加。松开键不走这里。 */
      export function notifyCpuRing(): void {
        const cpu = cpuWorker;
        if (cpu === null) {
          return;
        }
        cpu.postMessage({ kind: "ring" });
      }

      /** 收件箱刚放进一次按键。叫醒 CPU 上停着的固件，不必等它自己再问。 */
      export function notifyCpuAttention(): void {
        const cpu = cpuWorker;
        if (cpu === null) {
          return;
        }
        cpu.postMessage({ kind: "attention" });
      }
    }
  }
}
