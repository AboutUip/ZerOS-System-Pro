/**
 * @module ZerOS.Hardware.Nic.NicRuntime
 * @description ZNC2 会话与参考服务
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 用一条 WebSocket 把原始以太网帧交给 Rust 网卡，再把帧取回来。
 * 只搬八位组；不解析以太网、IP、TCP、UDP、ARP、DNS。
 * 服务没启动时返回未就绪，不抛出到引导。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 类型
 *   3. 会话
 *   4. 帧操作
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/NicConfig";
import { ZerOS as StatusRoot } from "../Enum/NicStatus";
import { ZerOS as WireRoot } from "../Structure/NicWire";
import { ZerOS as SessionRoot } from "./NicWireSession";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nic {
      const ServiceUrlZNC2 = ConfigRoot.Hardware.Nic.NicConfig.ServiceUrlZNC2;
      const ServiceTimeoutMs = ConfigRoot.Hardware.Nic.NicConfig.ServiceTimeoutMs;
      const RadioTimeoutMs = ConfigRoot.Hardware.Nic.NicConfig.RadioTimeoutMs;
      const FrameMax = ConfigRoot.Hardware.Nic.NicConfig.FrameMax;
      const QueueDepth = ConfigRoot.Hardware.Nic.NicConfig.QueueDepth;
      const WordOctets = ConfigRoot.Hardware.Nic.NicConfig.WordOctets;
      const ZNC2FrameBytes = BigInt(ConfigRoot.Hardware.Nic.NicConfig.ZNC2FrameBytes);
      const ZNC2BatchBytes = BigInt(ConfigRoot.Hardware.Nic.NicConfig.ZNC2BatchBytes);
      const ZNC2Packets = BigInt(ConfigRoot.Hardware.Nic.NicConfig.ZNC2Packets);
      const ZNC2Queues = BigInt(ConfigRoot.Hardware.Nic.NicConfig.ZNC2Queues);
      const NicStatusOk = StatusRoot.Hardware.Nic.NicStatusOk;
      const NicStatusEmpty = StatusRoot.Hardware.Nic.NicStatusEmpty;
      const NicStatusNotReady = StatusRoot.Hardware.Nic.NicStatusNotReady;
      const NicStatusTooLong = StatusRoot.Hardware.Nic.NicStatusTooLong;
      const NicStatusBusy = StatusRoot.Hardware.Nic.NicStatusBusy;
      const NicStatusIo = StatusRoot.Hardware.Nic.NicStatusIo;
      const NicStatusBadArgument = StatusRoot.Hardware.Nic.NicStatusBadArgument;
      const NicStatusLost = StatusRoot.Hardware.Nic.NicStatusLost;
      const WireStatus = WireRoot.Hardware.Nic.NicWireStatus;
      const ControlInfo = ConfigRoot.Hardware.Nic.NicConfig.ControlInfo;
      const ControlConfig = ConfigRoot.Hardware.Nic.NicConfig.ControlConfig;
      const ControlSelect = ConfigRoot.Hardware.Nic.NicConfig.ControlSelect;
      const ControlQueues = ConfigRoot.Hardware.Nic.NicConfig.ControlQueues;
      const decodeNicBatch = WireRoot.Hardware.Nic.decodeNicBatch;
      const encodeNicBatch = WireRoot.Hardware.Nic.encodeNicBatch;
      const NicFrameHeaderBytes = WireRoot.Hardware.Nic.NicFrameHeaderBytes;
      const WireLoopback = ConfigRoot.Hardware.Nic.NicConfig.WireLoopback;
      const WireUdp = ConfigRoot.Hardware.Nic.NicConfig.WireUdp;
      const WireVirtual = ConfigRoot.Hardware.Nic.NicConfig.WireVirtual;
      const WireRadio = ConfigRoot.Hardware.Nic.NicConfig.WireRadio;

      /* -------------------------------------------------------------------- */
      /* 2. 类型                                                               */
      /* -------------------------------------------------------------------- */

      /** 一次探测的能力答复。 */
      export interface NicInfo {
        readonly status: number;
        readonly frameMax: number;
        readonly queueDepth: number;
        readonly wireKind: number;
      }

      /** 一次原始帧操作的答复。status 不是 0 时 bytes 为空。 */
      export interface NicReply {
        readonly status: number;
        readonly bytes: Uint8Array;
      }

      /* -------------------------------------------------------------------- */
      /* 3. ZNC2 会话                                                          */
      /* -------------------------------------------------------------------- */

      let session: SessionRoot.Hardware.Nic.NicWireSession | null = null;
      let sessionUrl: string | null = null;
      let serviceUrlZNC2: string = ServiceUrlZNC2;
      let generation = 0n;
      let wireText = "radio";
      let wireKind: number = WireRadio;
      let selectedTxQueue = 1;
      let selectedTxMode = 0;
      const pendingByQueue = new Map<number, Uint8Array[]>();
      const queueCount = Number(ZNC2Queues);

      function pendingFor(queue: number): Uint8Array[] {
        let list = pendingByQueue.get(queue);
        if (list === undefined) {
          list = [];
          pendingByQueue.set(queue, list);
        }
        return list;
      }

      function validQueue(queue: number): boolean {
        return Number.isInteger(queue) && queue >= 1 && queue <= queueCount;
      }

      function clearPending(): void {
        pendingByQueue.clear();
      }

      function errorStatus(error: unknown): number {
        if (error instanceof Error && error.name === "NicWireLostError") {
          return NicStatusLost;
        }
        return NicStatusNotReady;
      }

      /** 选择后续 raw/batch 发送使用的 TX 队列和模式；由 guest 控制字设置。 */
      export function selectTx(queue: number, mode = 0): number {
        if (!validQueue(queue) || (mode !== 0 && mode !== 1)) {
          return NicStatusBadArgument;
        }
        selectedTxQueue = queue;
        selectedTxMode = mode;
        return NicStatusOk;
      }

      export function txSelection(): { readonly queue: number; readonly mode: number } {
        return { queue: selectedTxQueue, mode: selectedTxMode };
      }

      export function queueCounts(): { readonly rx: number; readonly tx: number } {
        return { rx: queueCount, tx: queueCount };
      }

      /** 测试和嵌入环境切换 ZNC2 端点；关闭旧会话。 */
      export function setNicServiceUrl(url: string): void {
        if (typeof url !== "string" || !url.startsWith("ws://")) {
          throw new Error("[ZerOS.Hardware.Nic.NicRuntime] ZNC2 URL 必须以 ws:// 开头");
        }
        closeSession();
        serviceUrlZNC2 = url;
      }

      /** 关闭当前 ZNC2 会话，下一笔操作重新连接。 */
      export function closeNicService(): void {
        closeSession();
      }

      function empty(): Uint8Array {
        return new Uint8Array(0);
      }

      function mapWireStatus(status: number): number {
        if (status === WireStatus.Ok) {
          return NicStatusOk;
        }
        if (status === WireStatus.Again) {
          return NicStatusBusy;
        }
        if (status === WireStatus.Small) {
          return NicStatusTooLong;
        }
        if (status === WireStatus.Invalid) {
          return NicStatusBadArgument;
        }
        if (status === WireStatus.Lost) {
          return NicStatusLost;
        }
        if (status === WireStatus.Io || status === WireStatus.Fault) {
          return NicStatusIo;
        }
        return NicStatusNotReady;
      }

      function sessionUrlFor(text: string): string {
        const separator = serviceUrlZNC2.includes("?") ? "&" : "?";
        return `${serviceUrlZNC2}${separator}wire=${encodeURIComponent(text)}`;
      }

      function closeSession(): void {
        const old = session;
        session = null;
        sessionUrl = null;
        clearPending();
        if (old !== null) {
          old.close();
        }
      }

      function sessionTimeoutFor(text: string): number {
        const lower = text.trim().toLowerCase();
        if (lower === "radio" || lower === "radio:scan" || lower === "radio:data") {
          return Math.max(ServiceTimeoutMs, RadioTimeoutMs);
        }
        return ServiceTimeoutMs;
      }

      export function createChannelSession(text: string, rxQueues: bigint, txQueues: bigint): SessionRoot.Hardware.Nic.NicWireSession {
        generation += 1n;
        return new SessionRoot.Hardware.Nic.NicWireSession(sessionUrlFor(text), {
          endpoint: 1n, generation, frameBytes: ZNC2FrameBytes,
          batchBytes: ZNC2BatchBytes, packets: ZNC2Packets, rxQueues, txQueues,
        }, { timeoutMs: sessionTimeoutFor(text) });
      }

      async function ensureSession(): Promise<SessionRoot.Hardware.Nic.NicWireSession> {
        const url = sessionUrlFor(wireText);
        if (session !== null && sessionUrl === url && session.isOpen) {
          return session;
        }
        if (session !== null) {
          closeSession();
        }
        const next = createChannelSession(wireText, ZNC2Queues, ZNC2Queues);
        try {
          await next.open();
        } catch (error: unknown) {
          next.close();
          throw error instanceof Error ? error : new Error("ZNC2 session failed");
        }
        session = next;
        sessionUrl = url;
        clearPending();
        return next;
      }

      /* -------------------------------------------------------------------- */
      /* 4. 帧操作                                                             */
      /* -------------------------------------------------------------------- */

      function u32(bytes: Uint8Array, at: number): number {
        return (bytes[at] ?? 0)
          + (bytes[at + 1] ?? 0) * 256
          + (bytes[at + 2] ?? 0) * 65536
          + (bytes[at + 3] ?? 0) * 16777216;
      }

      function u16(bytes: Uint8Array, at: number): number {
        return (bytes[at] ?? 0) + (bytes[at + 1] ?? 0) * 256;
      }

      /** 把 8 个能力八位组收成一份。短答复按未就绪处理。 */
      export function decodeInfo(bytes: Uint8Array): NicInfo {
        if (bytes.length < WordOctets) {
          return { status: NicStatusNotReady, frameMax: 0, queueDepth: 0, wireKind: 0 };
        }
        return {
          status: bytes[0] ?? NicStatusNotReady,
          frameMax: u32(bytes, 1),
          queueDepth: u16(bytes, 5),
          wireKind: bytes[7] ?? 0,
        };
      }

      /** 把一份能力收成 8 个八位组。自检和离线测试使用。 */
      export function encodeInfo(info: NicInfo): Uint8Array {
        const bytes = new Uint8Array(WordOctets);
        bytes[0] = info.status & 255;
        bytes[1] = info.frameMax & 255;
        bytes[2] = (info.frameMax >>> 8) & 255;
        bytes[3] = (info.frameMax >>> 16) & 255;
        bytes[4] = (info.frameMax >>> 24) & 255;
        bytes[5] = info.queueDepth & 255;
        bytes[6] = (info.queueDepth >>> 8) & 255;
        bytes[7] = info.wireKind & 255;
        return bytes;
      }

      /** 读取能力。服务没启动时返回未就绪，不抛出。 */
      export async function readInfo(): Promise<NicInfo> {
        try {
          const current = await ensureSession();
          const reply = await current.link();
          if (reply.status !== WireStatus.Ok || reply.link?.up !== true) {
            return { status: NicStatusNotReady, frameMax: 0, queueDepth: 0, wireKind: 0 };
          }
          return { status: NicStatusOk, frameMax: FrameMax, queueDepth: QueueDepth, wireKind };
        } catch {
          return { status: NicStatusNotReady, frameMax: 0, queueDepth: 0, wireKind: 0 };
        }
      }

      function statusWord(status: number): Uint8Array {
        const bytes = new Uint8Array(WordOctets);
        bytes[0] = status & 255;
        return bytes;
      }

      const VirtualPrefix = "virtual:";
      const VirtualTextMax = 96;

      function segmentChar(code: number): boolean {
        const digit = code >= 48 && code <= 57;
        const upper = code >= 65 && code <= 90;
        const lower = code >= 97 && code <= 122;
        return digit || upper || lower || code === 45 || code === 95;
      }

      /**
       * 控制字配置要送进 configureWire 的文本。
       * 调用方已经核对过 8 个八位组。裸 virtual 只看线种类 2，后面 6 个八位组仍是 UDP 的地址和端口。
       * 线种类 3 是 radio，沿用已经关联的链路。认不出的线种类返回 null。
       */
      export function controlConfigText(payload: Uint8Array): string | null {
        const wire = payload[1] ?? 0;
        if (wire === WireLoopback) {
          return "loopback";
        }
        if (wire === WireVirtual) {
          return "virtual";
        }
        if (wire === WireRadio) {
          return "radio:link";
        }
        if (wire !== WireUdp) {
          return null;
        }
        const a = payload[2] ?? 0;
        const b = payload[3] ?? 0;
        const c = payload[4] ?? 0;
        const d = payload[5] ?? 0;
        const port = (payload[6] ?? 0) * 256 + (payload[7] ?? 0);
        return `udp:${String(a)}.${String(b)}.${String(c)}.${String(d)}:${String(port)}`;
      }

      /**
       * offer 上来的整段如果正好是主机射频命令，原样返回。
       * 只认 radio、radio:scan、radio:link。长一字节或短一字节都不是命令。
       */
      export function offeredRadioText(bytes: Uint8Array): string | null {
        if (bytes.length !== 5 && bytes.length !== 10) {
          return null;
        }
        let text = "";
        for (const code of bytes) {
          if (code < 32 || code > 126) {
            return null;
          }
          text += String.fromCharCode(code);
        }
        if (text === "radio" || text === "radio:scan" || text === "radio:link") {
          return text;
        }
        return null;
      }

      /**
       * offer 上来的整段如果就是 virtual: 文本，原样返回。
       * 含有非可打印字节，或不是这个前缀，就按普通以太网帧处理，返回 null。
       */
      export function offeredVirtualText(bytes: Uint8Array): string | null {
        if (bytes.length < VirtualPrefix.length || bytes.length > VirtualTextMax) {
          return null;
        }
        let text = "";
        for (const code of bytes) {
          if (code < 32 || code > 126) {
            return null;
          }
          text += String.fromCharCode(code);
        }
        if (!text.startsWith(VirtualPrefix)) {
          return null;
        }
        return text;
      }

      /**
       * 段名规则与交换机相同：去掉首尾空白并转成小写后，是 1 到 32 个字母、数字、减号或下划线。
       * 空名、超长、空格和路径字符返回 false。这里不改原文。
       */
      export function virtualSegmentAllowed(text: string): boolean {
        const trimmed = text.trim().toLowerCase();
        if (!trimmed.startsWith(VirtualPrefix)) {
          return false;
        }
        const name = trimmed.slice(VirtualPrefix.length).trim();
        if (name.length < 1 || name.length > 32) {
          return false;
        }
        for (let index = 0; index < name.length; index += 1) {
          if (!segmentChar(name.charCodeAt(index))) {
            return false;
          }
        }
        return true;
      }

      /**
       * 一次控制字交换。返回正好 8 个八位组，失败也是 8 个。
       * 第一个八位组是操作：0 读能力，1 配置线。
       */
      export async function control(direction: number, payload: Uint8Array): Promise<Uint8Array> {
        if (direction !== 0 || payload.length !== WordOctets) {
          return statusWord(NicStatusBadArgument);
        }
        const op = payload[0] ?? NicStatusBadArgument;
        if (op === ControlInfo) {
          return encodeInfo(await readInfo());
        }
        if (op === ControlSelect) {
          const queue = (payload[1] ?? 0) + (payload[2] ?? 0) * 256;
          const mode = payload[3] ?? 0;
          return statusWord(selectTx(queue, mode));
        }
        if (op === ControlQueues) {
          const bytes = new Uint8Array(WordOctets);
          bytes[0] = NicStatusOk;
          bytes[1] = queueCount & 255;
          bytes[2] = (queueCount >>> 8) & 255;
          bytes[3] = queueCount & 255;
          bytes[4] = (queueCount >>> 8) & 255;
          return bytes;
        }
        if (op !== ControlConfig) {
          return statusWord(NicStatusBadArgument);
        }
        const text = controlConfigText(payload);
        if (text === null) {
          return statusWord(NicStatusBadArgument);
        }
        return statusWord(configureWire(text));
      }

      function batchLimits(): {
        readonly frameBytes: bigint;
        readonly batchBytes: bigint;
        readonly packets: bigint;
        readonly minFrameBytes: number;
      } {
        return {
          frameBytes: ZNC2FrameBytes,
          batchBytes: ZNC2BatchBytes,
          packets: ZNC2Packets,
          minFrameBytes: NicFrameHeaderBytes,
        };
      }

      /** 发送一帧原始以太网报文到指定队列，返回状态。 */
      export async function sendRawFrame(frame: Uint8Array, queue = 1): Promise<number> {
        /* 射频命令和 virtual:NAME 都走已有的 configureWire，不新造操作码。
           这两段都不是以太网帧，不能交给发送路径。 */
        const radioText = offeredRadioText(frame);
        if (radioText !== null) {
          return configureWire(radioText);
        }
        const wireOffer = offeredVirtualText(frame);
        if (wireOffer !== null) {
          if (!virtualSegmentAllowed(wireOffer)) {
            return NicStatusBadArgument;
          }
          return configureWire(wireOffer);
        }
        if (!validQueue(queue)) {
          return NicStatusBadArgument;
        }
        if (frame.length > FrameMax) {
          return NicStatusTooLong;
        }
        try {
          const current = await ensureSession();
          const reply = queue === 1
            ? await current.sendFrames([frame])
            : await current.sendFramesQueue(queue, [frame]);
          if (reply.status !== WireStatus.Ok || reply.sent !== 1n) {
            return mapWireStatus(reply.status);
          }
          return NicStatusOk;
        } catch (error: unknown) {
          return errorStatus(error);
        }
      }

      /** 发送一帧原始以太网报文。返回状态，不返回帧。 */
      export async function sendFrame(frame: Uint8Array): Promise<number> {
        return await sendRawFrame(frame, 1);
      }

      /** 发送已编码的 ZNC2 批帧到指定 TX 队列，返回状态和已接收前缀帧数。 */
      export async function sendBatchBytes(
        batch: Uint8Array,
        queue = 1,
      ): Promise<{ readonly status: number; readonly sent: bigint }> {
        if (!validQueue(queue)) {
          return { status: NicStatusBadArgument, sent: 0n };
        }
        let owned: Uint8Array<ArrayBuffer>;
        if (batch.buffer instanceof ArrayBuffer) {
          owned = new Uint8Array(batch.buffer, batch.byteOffset, batch.byteLength);
        } else {
          const copy = new Uint8Array(batch.byteLength);
          copy.set(batch);
          owned = copy;
        }
        try {
          decodeNicBatch(owned, batchLimits());
        } catch {
          return { status: NicStatusBadArgument, sent: 0n };
        }
        try {
          const current = await ensureSession();
          const reply = await current.sendBatchQueue(queue, owned);
          if (reply.status !== WireStatus.Ok || reply.sent === null) {
            return { status: mapWireStatus(reply.status), sent: 0n };
          }
          return { status: NicStatusOk, sent: reply.sent };
        } catch (error: unknown) {
          return { status: errorStatus(error), sent: 0n };
        }
      }

      /**
       * ZNC2 SMALL 按协议保留队头大帧，以便调用方加缓冲重试。客机协议栈的固定
       * 小缓冲（ARP/DHCP/ping）只会忽略 -4 继续等，保留会让队头永久堵住并空转。
       * 这里用完整帧上限把队头取出来丢掉，把同批多取的后续帧放回 pending。
       */
      async function discardOversizedHead(
        current: SessionRoot.Hardware.Nic.NicWireSession,
        queue: number,
      ): Promise<number> {
        try {
          const fullLimit = 8 + FrameMax;
          const drained = queue === 1
            ? await current.receive(fullLimit)
            : await current.receiveQueue(queue, fullLimit);
          if (drained.status === WireStatus.Ok && drained.frames !== null && drained.frames.length > 0) {
            const pending = pendingFor(queue);
            for (let index = 1; index < drained.frames.length; index += 1) {
              const extra = drained.frames[index];
              if (extra !== undefined) {
                const copy = new Uint8Array(extra.length);
                copy.set(extra);
                pending.push(copy);
              }
            }
            return NicStatusTooLong;
          }
          if (drained.status === WireStatus.Again) {
            return NicStatusTooLong;
          }
          return mapWireStatus(drained.status);
        } catch (error: unknown) {
          return errorStatus(error);
        }
      }

      /** 从指定队列取出一帧原始以太网报文。没有帧时状态是空。 */
      export async function receiveFrameQueue(
        queue: number,
        limit: number,
        waitMs?: number,
      ): Promise<NicReply> {
        if (!validQueue(queue) || !Number.isInteger(limit) || limit < 0) {
          return { status: NicStatusBadArgument, bytes: empty() };
        }
        if (waitMs !== undefined && (!Number.isInteger(waitMs) || waitMs < 0)) {
          return { status: NicStatusBadArgument, bytes: empty() };
        }
        const wait = waitMs === undefined ? 0 : Math.min(waitMs, 60000);
        const capacity = Math.min(limit, FrameMax);
        try {
          /* Opening a session clears pending frames; take the queue reference
             only after ensureSession so extra frames from this reply stay in
             the live per-queue list instead of an orphaned array. */
          const current = await ensureSession();
          const pending = pendingFor(queue);
          const queued = pending.shift();
          if (queued !== undefined) {
            if (queued.length > capacity) {
              /* Drop the oversized head so the next frame can make progress. */
              return { status: NicStatusTooLong, bytes: empty() };
            }
            return { status: NicStatusOk, bytes: queued };
          }
          const reply = queue === 1
            ? await current.receive(8 + capacity, wait > 0 ? wait : undefined)
            : await current.receiveQueue(queue, 8 + capacity, wait > 0 ? wait : undefined);
          if (reply.status === WireStatus.Again) {
            return { status: NicStatusEmpty, bytes: empty() };
          }
          if (reply.status === WireStatus.Small) {
            const status = await discardOversizedHead(current, queue);
            return { status, bytes: empty() };
          }
          if (reply.status !== WireStatus.Ok || reply.frames === null || reply.frames.length === 0) {
            return { status: mapWireStatus(reply.status), bytes: empty() };
          }
          const first = reply.frames[0];
          if (first === undefined) {
            return { status: NicStatusEmpty, bytes: empty() };
          }
          for (let index = 1; index < reply.frames.length; index += 1) {
            const extra = reply.frames[index];
            if (extra !== undefined) {
              const copy = new Uint8Array(extra.length);
              copy.set(extra);
              pending.push(copy);
            }
          }
          if (first.length > capacity) {
            return { status: NicStatusTooLong, bytes: empty() };
          }
          const bytes = new Uint8Array(first.length);
          bytes.set(first);
          return { status: NicStatusOk, bytes };
        } catch (error: unknown) {
          return { status: errorStatus(error), bytes: empty() };
        }
      }

      /** 取走一帧原始以太网报文（默认队列 1）。没有帧时状态是空。 */
      export async function receiveFrame(limit: number, waitMs?: number): Promise<NicReply> {
        return await receiveFrameQueue(1, limit, waitMs);
      }

      /**
       * 取指定队列的一批帧，bytes 为 ZNC2 批编码 `(u64 size, frame)`。
       * 先在已预取帧中组批；不足时向会话请求，limit 为批字节上限。
       */
      export async function receiveBatch(
        queue: number,
        limit: number,
        waitMs?: number,
      ): Promise<NicReply> {
        if (!validQueue(queue) || !Number.isInteger(limit) || limit < 0) {
          return { status: NicStatusBadArgument, bytes: empty() };
        }
        if (waitMs !== undefined && (!Number.isInteger(waitMs) || waitMs < 0)) {
          return { status: NicStatusBadArgument, bytes: empty() };
        }
        const wait = waitMs === undefined ? 0 : Math.min(waitMs, 60000);
        const pending = pendingFor(queue);
        if (pending.length > 0) {
          const chosen: Uint8Array[] = [];
          let total = 0;
          for (const frame of pending) {
            if (chosen.length >= Number(ZNC2Packets)) {
              break;
            }
            const need = 8 + frame.length;
            if (total + need > limit || BigInt(total + need) > ZNC2BatchBytes) {
              if (chosen.length === 0) {
                /* Drop a frame that cannot fit the batch limit; keeping it at
                   the head would make every later small-limit call fail. */
                pending.shift();
                return { status: NicStatusTooLong, bytes: empty() };
              }
              break;
            }
            chosen.push(frame);
            total += need;
          }
          pending.splice(0, chosen.length);
          const encoded = encodeNicBatch(chosen, batchLimits());
          return { status: NicStatusOk, bytes: encoded };
        }
        try {
          const current = await ensureSession();
          const requestLimit = Math.min(limit, Number(ZNC2BatchBytes));
          const reply = queue === 1
            ? await current.receive(requestLimit, wait > 0 ? wait : undefined)
            : await current.receiveQueue(queue, requestLimit, wait > 0 ? wait : undefined);
          if (reply.status === WireStatus.Again) {
            return { status: NicStatusEmpty, bytes: empty() };
          }
          if (reply.status === WireStatus.Small) {
            const status = await discardOversizedHead(current, queue);
            return { status, bytes: empty() };
          }
          if (reply.status !== WireStatus.Ok || reply.batch === null || reply.batch.length === 0) {
            return { status: mapWireStatus(reply.status), bytes: empty() };
          }
          if (reply.batch.length > limit) {
            return { status: NicStatusTooLong, bytes: empty() };
          }
          const out = new Uint8Array(reply.batch.length);
          out.set(reply.batch);
          return { status: NicStatusOk, bytes: out };
        } catch (error: unknown) {
          return { status: errorStatus(error), bytes: empty() };
        }
      }

      export async function statsQueue(queue: number): Promise<{
        readonly status: number;
        readonly stats: {
          readonly txFrames: bigint;
          readonly rxFrames: bigint;
          readonly dropped: bigint;
          readonly backlog: bigint;
        } | null;
      }> {
        if (!validQueue(queue)) {
          return { status: NicStatusBadArgument, stats: null };
        }
        try {
          const current = await ensureSession();
          const reply = await current.statsQueue(queue);
          if (reply.status !== WireStatus.Ok || reply.stats === null) {
            return { status: mapWireStatus(reply.status), stats: null };
          }
          return { status: NicStatusOk, stats: reply.stats };
        } catch (error: unknown) {
          return { status: errorStatus(error), stats: null };
        }
      }

      /** 配置网卡的线。载荷是 ASCII：loopback、virtual、virtual:NAME、udp:HOST:PORT、radio、radio:scan、radio:link。 */
      export function configureWire(text: string): number {
        const trimmed = text.trim().toLowerCase();
        if (trimmed === "loopback" || trimmed === "lo") {
          closeSession();
          wireText = "loopback";
          wireKind = WireLoopback;
          return NicStatusOk;
        }
        if (trimmed === "virtual") {
          closeSession();
          wireText = "virtual";
          wireKind = WireVirtual;
          return NicStatusOk;
        }
        if (trimmed.startsWith("virtual:")) {
          if (!virtualSegmentAllowed(trimmed)) {
            return NicStatusBadArgument;
          }
          closeSession();
          wireText = trimmed;
          wireKind = WireVirtual;
          return NicStatusOk;
        }
        if (trimmed.startsWith("udp:") || trimmed.startsWith("udp=")) {
          const address = trimmed.slice(4);
          if (address.length === 0 || address.length > 128) {
            return NicStatusBadArgument;
          }
          closeSession();
          wireText = trimmed;
          wireKind = WireUdp;
          return NicStatusOk;
        }
        if (trimmed === "radio" || trimmed === "radio:scan" || trimmed === "radio:link") {
          closeSession();
          wireText = trimmed;
          wireKind = WireRadio;
          return NicStatusOk;
        }
        /* 未登记文本明确失败，保留当前会话，不回退到 virtual 或 loopback。 */
        return NicStatusBadArgument;
      }

      /** 探活。 */
      export async function ping(): Promise<number> {
        try {
          const current = await ensureSession();
          const reply = await current.stats();
          return reply.status === WireStatus.Ok ? NicStatusOk : mapWireStatus(reply.status);
        } catch (error: unknown) {
          return errorStatus(error);
        }
      }

      /** 参考实现的队列深度。能力上限交给驱动，这里只暴露标定值。 */
      export function queueDepth(): number {
        return QueueDepth;
      }

      /** 一帧上界。 */
      export function frameMax(): number {
        return FrameMax;
      }

      /** 接收空帧时使用的状态。自检使用。 */
      export function emptyStatus(): number {
        return NicStatusEmpty;
      }
    }
  }
}
