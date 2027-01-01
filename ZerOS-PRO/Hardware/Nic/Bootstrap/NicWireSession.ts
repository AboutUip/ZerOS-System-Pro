/**
 * @module ZerOS.Hardware.Nic.NicWireSession
 * @description ZNC2 WebSocket session driven by the NicWire codecs.
 *
 * The live Rust NIC server exposes `/nic2`: the first binary message is the
 * 68-byte ZNC2 config frame, then link/tx/rx/stats operations use the exact
 * binary frames from Structure/NicWire.ts. This module keeps one FIFO request
 * stream and returns decoded replies without duplicating wire parsing.
 */
import { ZerOS as WireRoot } from "../Structure/NicWire";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nic {
      const encodeNicConfig = WireRoot.Hardware.Nic.encodeNicConfig;
      const encodeNicRequest = WireRoot.Hardware.Nic.encodeNicRequest;
      const decodeNicLinkReply = WireRoot.Hardware.Nic.decodeNicLinkReply;
      const decodeNicTxReply = WireRoot.Hardware.Nic.decodeNicTxReply;
      const decodeNicRxReply = WireRoot.Hardware.Nic.decodeNicRxReply;
      const decodeNicStatsReply = WireRoot.Hardware.Nic.decodeNicStatsReply;
      const encodeNicBatch = WireRoot.Hardware.Nic.encodeNicBatch;
      const NicOpLink = WireRoot.Hardware.Nic.NicOpLink;
      const NicOpTx = WireRoot.Hardware.Nic.NicOpTx;
      const NicOpRx = WireRoot.Hardware.Nic.NicOpRx;
      const NicOpStats = WireRoot.Hardware.Nic.NicOpStats;
      const NicOpTxQueue = WireRoot.Hardware.Nic.NicOpTxQueue;
      const NicOpRxQueue = WireRoot.Hardware.Nic.NicOpRxQueue;
      const NicOpStatsQueue = WireRoot.Hardware.Nic.NicOpStatsQueue;
      type NicU64 = WireRoot.Hardware.Nic.NicU64;
      type NicWireEndpointInput = WireRoot.Hardware.Nic.NicWireEndpointInput;
      type NicLinkReply = WireRoot.Hardware.Nic.NicLinkReply;
      type NicTxReply = WireRoot.Hardware.Nic.NicTxReply;
      type NicRxReply = WireRoot.Hardware.Nic.NicRxReply;
      type NicStatsReply = WireRoot.Hardware.Nic.NicStatsReply;
      type NicBatchLimits = WireRoot.Hardware.Nic.NicBatchLimits;

      export interface NicWireSessionOptions {
        readonly timeoutMs?: number;
      }

      /** 已建立会话在远端关闭/链路错误时唤醒等待者的错误。 */
      export class NicWireLostError extends Error {
        constructor(message: string) {
          super(message);
          this.name = "NicWireLostError";
        }
      }

      interface ReplyWaiter {
        readonly resolve: (bytes: Uint8Array<ArrayBuffer>) => void;
        readonly reject: (error: Error) => void;
        readonly timer: ReturnType<typeof setTimeout>;
      }

      function asReplyBytes(data: unknown): Uint8Array<ArrayBuffer> | null {
        if (data instanceof ArrayBuffer) {
          return new Uint8Array(data);
        }
        if (data instanceof Uint8Array) {
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          return copy;
        }
        return null;
      }

      export class NicWireSession {
        readonly url: string;
        readonly config: NicWireEndpointInput;
        readonly timeoutMs: number;
        private socket: WebSocket | null = null;
        private opening: Promise<WebSocket> | null = null;
        private readonly waiters: ReplyWaiter[] = [];
        private closed = false;

        constructor(url: string, config: NicWireEndpointInput, options: NicWireSessionOptions = {}) {
          if (typeof url !== "string" || url.length === 0) {
            throw new Error("[ZerOS.Hardware.Nic.NicWireSession] URL 不能为空");
          }
          this.url = url;
          this.config = config;
          this.timeoutMs = options.timeoutMs ?? 3000;
          if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
            throw new Error("[ZerOS.Hardware.Nic.NicWireSession] timeoutMs 必须为正数");
          }
        }

        get isOpen(): boolean {
          return this.socket !== null && this.socket.readyState === WebSocket.OPEN && !this.closed;
        }

        private rejectWaiters(error: Error): void {
          const pending = this.waiters.splice(0, this.waiters.length);
          for (const waiter of pending) {
            clearTimeout(waiter.timer);
            waiter.reject(error);
          }
        }

        private attach(socket: WebSocket): void {
          socket.addEventListener("message", (event: MessageEvent): void => {
            const waiter = this.waiters.shift();
            if (waiter === undefined) {
              return;
            }
            const bytes = asReplyBytes(event.data);
            if (bytes === null) {
              clearTimeout(waiter.timer);
              waiter.reject(new Error("[ZerOS.Hardware.Nic.NicWireSession] 服务答复不是字节"));
              return;
            }
            clearTimeout(waiter.timer);
            waiter.resolve(bytes);
          });
          socket.addEventListener("close", (): void => {
            if (this.socket === socket) {
              this.socket = null;
            }
            const error = this.closed
              ? new Error("[ZerOS.Hardware.Nic.NicWireSession] 会话已关闭")
              : new NicWireLostError("[ZerOS.Hardware.Nic.NicWireSession] 服务已断开");
            this.rejectWaiters(error);
          });
          socket.addEventListener("error", (): void => {
            if (this.closed) {
              this.rejectWaiters(new Error("[ZerOS.Hardware.Nic.NicWireSession] 会话已关闭"));
            } else {
              this.rejectWaiters(new NicWireLostError("[ZerOS.Hardware.Nic.NicWireSession] 服务没有应答"));
            }
          });
        }

        open(): Promise<WebSocket> {
          if (this.closed) {
            return Promise.reject(new Error("[ZerOS.Hardware.Nic.NicWireSession] 会话已关闭"));
          }
          if (this.socket !== null && this.socket.readyState === WebSocket.OPEN) {
            return Promise.resolve(this.socket);
          }
          if (this.opening !== null) {
            return this.opening;
          }
          const pending = new Promise<WebSocket>((resolve, reject): void => {
            let settled = false;
            const fail = (error: Error): void => {
              if (settled) {
                return;
              }
              settled = true;
              if (this.opening === pending) {
                this.opening = null;
              }
              reject(error);
            };
            const socket = new WebSocket(this.url);
            socket.binaryType = "arraybuffer";
            this.socket = socket;
            this.attach(socket);
            const timer = setTimeout((): void => {
              socket.close();
              fail(new Error("[ZerOS.Hardware.Nic.NicWireSession] 连接超时"));
            }, this.timeoutMs);
            socket.addEventListener("open", (): void => {
              if (settled) {
                return;
              }
              if (this.closed) {
                clearTimeout(timer);
                fail(new Error("ZNC2 session closed"));
                socket.close();
                return;
              }
              try {
                socket.send(encodeNicConfig(this.config));
              } catch {
                fail(new Error("[ZerOS.Hardware.Nic.NicWireSession] 配置发送失败"));
                socket.close();
                return;
              }
              settled = true;
              clearTimeout(timer);
              this.socket = socket;
              if (this.opening === pending) {
                this.opening = null;
              }
              resolve(socket);
            });
            socket.addEventListener("error", (): void => {
              clearTimeout(timer);
              fail(new Error("[ZerOS.Hardware.Nic.NicWireSession] 连接失败"));
            });
            socket.addEventListener("close", (): void => {
              clearTimeout(timer);
              fail(new Error("[ZerOS.Hardware.Nic.NicWireSession] 服务关闭了连接"));
            });
          });
          this.opening = pending;
          return pending;
        }

        private async exchange(
          request: Uint8Array<ArrayBuffer>,
          timeoutMs?: number,
        ): Promise<Uint8Array<ArrayBuffer>> {
          const limitMs = timeoutMs ?? this.timeoutMs;
          const socket = await this.open();
          return await new Promise<Uint8Array<ArrayBuffer>>((resolve, reject): void => {
            const waiter: ReplyWaiter = {
              resolve,
              reject,
              timer: setTimeout((): void => {
                this.rejectWaiters(new Error("[ZerOS.Hardware.Nic.NicWireSession] 服务没有应答"));
                socket.close();
              }, limitMs),
            };
            this.waiters.push(waiter);
            try {
              socket.send(request);
            } catch {
              const index = this.waiters.indexOf(waiter);
              if (index >= 0) {
                this.waiters.splice(index, 1);
              }
              clearTimeout(waiter.timer);
              reject(new Error("[ZerOS.Hardware.Nic.NicWireSession] 发送失败"));
            }
          });
        }

        private limits(): NicBatchLimits {
          return {
            frameBytes: this.config.frameBytes,
            batchBytes: this.config.batchBytes,
            packets: this.config.packets,
          };
        }

        /** Exchange a validated ZNC2 request from the supervisor port. */
        request(request: Uint8Array<ArrayBuffer>, waitMs?: bigint): Promise<Uint8Array<ArrayBuffer>> {
          return this.exchange(request, this.receiveTimeout(waitMs));
        }

        async link(): Promise<NicLinkReply> {
          const reply = await this.exchange(encodeNicRequest({ op: NicOpLink }));
          return decodeNicLinkReply(reply);
        }

        async sendFrames(frames: readonly Uint8Array[]): Promise<NicTxReply> {
          const batch = encodeNicBatch(frames, this.limits());
          return await this.sendBatch(batch);
        }

        async sendBatch(batch: Uint8Array<ArrayBuffer>): Promise<NicTxReply> {
          const request = encodeNicRequest({ op: NicOpTx, batch });
          const reply = await this.exchange(request);
          return decodeNicTxReply(reply);
        }

        async sendBatchQueue(queue: NicU64, batch: Uint8Array<ArrayBuffer>): Promise<NicTxReply> {
          const request = encodeNicRequest({ op: NicOpTxQueue, queue, batch });
          const reply = await this.exchange(request);
          return decodeNicTxReply(reply);
        }

        async sendFramesQueue(queue: NicU64, frames: readonly Uint8Array[]): Promise<NicTxReply> {
          const batch = encodeNicBatch(frames, this.limits());
          return await this.sendBatchQueue(queue, batch);
        }

        private receiveTimeout(waitMs?: number | bigint): number {
          let timeoutMs = this.timeoutMs;
          if (waitMs !== undefined) {
            const waitNumber = Number(waitMs);
            if (Number.isFinite(waitNumber) && waitNumber > 0) {
              /* The server may hold an event wait up to its own clamp; keep
                 the transport reply timer strictly above the requested wait. */
              timeoutMs = Math.max(this.timeoutMs, Math.min(waitNumber, 60000) + 1000);
            }
          }
          return timeoutMs;
        }

        async receive(limit: number | bigint, waitMs?: number | bigint): Promise<NicRxReply> {
          const request = waitMs === undefined
            ? encodeNicRequest({ op: NicOpRx, limit })
            : encodeNicRequest({ op: NicOpRx, limit, waitMs });
          const reply = await this.exchange(request, this.receiveTimeout(waitMs));
          return decodeNicRxReply(reply, this.limits());
        }

        async receiveQueue(queue: NicU64, limit: number | bigint, waitMs?: number | bigint): Promise<NicRxReply> {
          const request = waitMs === undefined
            ? encodeNicRequest({ op: NicOpRxQueue, queue, limit })
            : encodeNicRequest({ op: NicOpRxQueue, queue, limit, waitMs });
          const reply = await this.exchange(request, this.receiveTimeout(waitMs));
          return decodeNicRxReply(reply, this.limits());
        }

        async stats(): Promise<NicStatsReply> {
          const reply = await this.exchange(encodeNicRequest({ op: NicOpStats }));
          return decodeNicStatsReply(reply);
        }

        async statsQueue(queue: NicU64): Promise<NicStatsReply> {
          const reply = await this.exchange(encodeNicRequest({ op: NicOpStatsQueue, queue }));
          return decodeNicStatsReply(reply);
        }

        close(): void {
          this.closed = true;
          const old = this.socket;
          this.socket = null;
          this.rejectWaiters(new Error("[ZerOS.Hardware.Nic.NicWireSession] 会话已关闭"));
          if (old !== null) {
            old.close();
          }
        }
      }

      export function openNicWireSession(
        url: string,
        config: NicWireEndpointInput,
        options?: NicWireSessionOptions,
      ): NicWireSession {
        return new NicWireSession(url, config, options);
      }
    }
  }
}
