/**
 * @module ZerOS.Hardware.Nic.TcpModel
 * @description ZAP-Rewrite F2 TCP 滑窗、拥塞控制与重传参考状态机。
 *
 * 纯内存状态机，不读写帧、不访问时钟。所有时间由调用方以绝对毫秒注入：
 * `nextDeadline()` 返回最早的定时器绝对时刻，`tick(now)` 到点触发重传/延迟 ACK/
 * 零窗口探测。发送/接收缓冲使用字节环与字节区间，窗口与 MSS 逐连接协商，不假设 4096。
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Nic {
      export const TcpFin = 1;
      export const TcpSyn = 2;
      export const TcpRst = 4;
      export const TcpPsh = 8;
      export const TcpAck = 16;

      export const TcpStateClosed = 0;
      export const TcpStateSynSent = 1;
      export const TcpStateEstablished = 2;
      export const TcpStateSynReceived = 8;

      export const TcpDefaultMss = 1460;
      export const TcpDefaultPeerMss = 536;

      export interface TcpSegment {
        readonly seq: number;
        readonly ack: number;
        readonly flags: number;
        readonly window: number;
        readonly payload?: Uint8Array;
        /** SYN / SYN+ACK 携带的 MSS 选项，其余段不使用。 */
        readonly mss?: number;
      }

      export interface TcpModelConfig {
        readonly iss?: number;
        /** 被动端：Closed 收到 SYN 后回 SYN+ACK。 */
        readonly passive?: boolean;
        readonly localMss?: number;
        /** 对端未携带 MSS 选项时的回退值，默认 RFC 默认 536。 */
        readonly peerMss?: number;
        readonly receiveWindow?: number;
        readonly sendBufferBytes?: number;
        /** 字节；未设置时按 4 * 协商 MSS 初始化。 */
        readonly initialCwnd?: number;
        /** 字节；未设置时为无穷大。 */
        readonly initialSsthresh?: number;
        readonly rtoInitialMs?: number;
        readonly rtoMinMs?: number;
        readonly rtoMaxMs?: number;
        readonly clockGranularityMs?: number;
        readonly delayedAckMs?: number;
        /** 触发放弃前的最大重传次数；0 表示首次超时即放弃。 */
        readonly maxRetransmits?: number;
      }

      interface SentSegment {
        readonly seqOff: number;
        readonly length: number;
        readonly sentAt: number;
        readonly retransmits: number;
        readonly retransmitted: boolean;
      }

      interface RxChunk {
        offset: number;
        bytes: Uint8Array;
      }

      const EmptyPayload = new Uint8Array(0);

      function positiveInt(value: number | undefined, fallback: number): number {
        if (value === undefined || !Number.isFinite(value) || value <= 0) {
          return fallback;
        }
        return Math.max(1, Math.floor(value));
      }

      function nonNegativeInt(value: number | undefined, fallback: number): number {
        if (value === undefined || !Number.isFinite(value) || value < 0) {
          return fallback;
        }
        return Math.floor(value);
      }

      function normalizeWindow(value: number): number {
        if (!Number.isFinite(value) || value <= 0) {
          return 0;
        }
        return Math.floor(value);
      }

      /** 32 位序号差，结果落在 [-2^31, 2^31)。 */
      function seqDelta(a: number, b: number): number {
        const diff = ((a >>> 0) - (b >>> 0)) >>> 0;
        return diff >= 0x80000000 ? diff - 0x100000000 : diff;
      }

      /** 发送字节环：从 sndUna 起保存未确认与待发送字节，ACK 后释放前缀。 */
      class ByteRing {
        private readonly storage: Uint8Array;
        private start = 0;
        private count = 0;

        constructor(capacity: number) {
          this.storage = new Uint8Array(Math.max(1, Math.floor(capacity)));
        }

        get length(): number {
          return this.count;
        }

        write(data: Uint8Array): number {
          const take = Math.min(data.length, this.storage.length - this.count);
          if (take <= 0) {
            return 0;
          }
          const tail = (this.start + this.count) % this.storage.length;
          const first = Math.min(take, this.storage.length - tail);
          this.storage.set(data.subarray(0, first), tail);
          if (take > first) {
            this.storage.set(data.subarray(first, take), 0);
          }
          this.count += take;
          return take;
        }

        readAt(offset: number, length: number): Uint8Array {
          const available = Math.max(0, Math.min(length, this.count - offset));
          const out = new Uint8Array(available);
          if (available <= 0) {
            return out;
          }
          let source = (this.start + offset) % this.storage.length;
          let written = 0;
          while (written < available) {
            const chunk = Math.min(available - written, this.storage.length - source);
            out.set(this.storage.subarray(source, source + chunk), written);
            written += chunk;
            source = (source + chunk) % this.storage.length;
          }
          return out;
        }

        dropPrefix(bytes: number): void {
          const drop = Math.max(0, Math.min(bytes, this.count));
          this.start = (this.start + drop) % this.storage.length;
          this.count -= drop;
        }
      }

      export class TcpConnection {
        private readonly localIss: number;
        private readonly localDataBase: number;
        private readonly isPassive: boolean;
        private readonly localMss: number;
        private readonly fallbackPeerMss: number;
        private readonly receiveCapacityValue: number;
        private readonly sendRing: ByteRing;
        private readonly initialCwndConfig: number | undefined;
        private readonly initialSsthreshConfig: number;
        private readonly rtoMinMs: number;
        private readonly rtoMaxMs: number;
        private readonly clockGranularityMs: number;
        private readonly delayedAckMs: number;
        private readonly maxRetransmits: number;

        private stateValue = TcpStateClosed;
        private negotiatedMss: number;
        private peerIss = 0;
        private rcvBase = 0;
        private sndUnaOff = 0;
        private sndNxtOff = 0;
        private unacked: SentSegment[] = [];
        private peerWndValue = 0;
        private cwndValue = 0;
        private ssthreshValue: number;
        private dupAckCountValue = 0;
        private inRecovery = false;
        private recoverOff = 0;

        private rttSrtt = 0;
        private rttVar = 0;
        private hasRttSample = false;
        private baseRto: number;
        private rtoValue: number;
        private rtoDeadlineValue: number | null = null;
        private synRetries = 0;
        private retransmitTotal = 0;

        private rcvNxtOff = 0;
        private rxReadOff = 0;
        private rxChunks: RxChunk[] = [];
        private rxBuffered = 0;
        private ackPending = false;
        private ackImmediate = false;
        private delayedAckDeadlineValue: number | null = null;
        private delAckSegments = 0;
        private persistDeadlineValue: number | null = null;
        private persistRto = 0;
        private probeCount = 0;
        private nowMs = 0;

        constructor(config: TcpModelConfig = {}) {
          this.localIss = (config.iss ?? 1000) >>> 0;
          this.localDataBase = (this.localIss + 1) >>> 0;
          this.isPassive = config.passive ?? false;
          this.localMss = positiveInt(config.localMss, TcpDefaultMss);
          this.fallbackPeerMss = positiveInt(config.peerMss, TcpDefaultPeerMss);
          this.negotiatedMss = this.localMss;
          this.receiveCapacityValue = positiveInt(config.receiveWindow, 65535);
          this.sendRing = new ByteRing(positiveInt(config.sendBufferBytes, 65535));
          this.initialCwndConfig = config.initialCwnd;
          this.initialSsthreshConfig = config.initialSsthresh ?? Number.POSITIVE_INFINITY;
          this.ssthreshValue = this.initialSsthreshConfig;
          this.rtoMinMs = positiveInt(config.rtoMinMs, 200);
          this.rtoMaxMs = Math.max(this.rtoMinMs, positiveInt(config.rtoMaxMs, 60000));
          this.clockGranularityMs = positiveInt(config.clockGranularityMs, 1);
          this.delayedAckMs = nonNegativeInt(config.delayedAckMs, 40);
          this.maxRetransmits = nonNegativeInt(config.maxRetransmits, 8);
          this.baseRto = Math.min(
            this.rtoMaxMs,
            Math.max(this.rtoMinMs, positiveInt(config.rtoInitialMs, 1000)),
          );
          this.rtoValue = this.baseRto;
        }

        get state(): number {
          return this.stateValue;
        }

        get sendMss(): number {
          return this.negotiatedMss;
        }

        get sndUna(): number {
          return this.wireSend(this.sndUnaOff);
        }

        get sndNxt(): number {
          return this.wireSend(this.sndNxtOff);
        }

        get rcvNxt(): number {
          return this.wireReceive(this.rcvNxtOff);
        }

        get flightBytes(): number {
          return this.sndNxtOff - this.sndUnaOff;
        }

        get queuedBytes(): number {
          return this.unsentBytes();
        }

        get peerWindow(): number {
          return this.peerWndValue;
        }

        get localWindow(): number {
          return this.advertisedWindow();
        }

        get receiveCapacity(): number {
          return this.receiveCapacityValue;
        }

        get bufferedReceiveBytes(): number {
          return this.rxBuffered;
        }

        get cwnd(): number {
          return this.cwndValue;
        }

        get ssthresh(): number {
          return this.ssthreshValue;
        }

        get rto(): number {
          return this.rtoValue;
        }

        get srtt(): number | null {
          return this.hasRttSample ? this.rttSrtt : null;
        }

        get retransmits(): number {
          return this.retransmitTotal;
        }

        get probes(): number {
          return this.probeCount;
        }

        get duplicateAcks(): number {
          return this.dupAckCountValue;
        }

        get unackedCount(): number {
          return this.unacked.length;
        }

        /** 主动打开：发出带 MSS 选项的 SYN，进入 SYN_SENT。 */
        connect(now: number): TcpSegment[] {
          this.nowMs = now;
          if (this.stateValue !== TcpStateClosed) {
            return [];
          }
          this.stateValue = TcpStateSynSent;
          this.synRetries = 0;
          this.rtoValue = this.baseRto;
          this.rtoDeadlineValue = now + this.rtoValue;
          return [this.makeSynSegment()];
        }

        /** 入队待发送字节；可接受数量受发送缓冲容量限制。 */
        write(data: Uint8Array): number {
          if (this.stateValue !== TcpStateEstablished) {
            return 0;
          }
          return this.sendRing.write(data);
        }

        /** 取走按序已交付的应用数据，释放接收窗口。 */
        read(maxBytes?: number): Uint8Array {
          const available = this.rcvNxtOff - this.rxReadOff;
          if (available <= 0) {
            return new Uint8Array(0);
          }
          const cap = maxBytes === undefined ? available : Math.max(0, Math.floor(maxBytes));
          const want = Math.min(available, cap);
          if (want <= 0) {
            return new Uint8Array(0);
          }
          const freeBefore = this.advertisedWindow();
          const out = new Uint8Array(want);
          let copied = 0;
          while (copied < want) {
            const chunk = this.rxChunks[0];
            if (chunk === undefined) {
              break;
            }
            const take = Math.min(want - copied, chunk.bytes.length);
            out.set(chunk.bytes.subarray(0, take), copied);
            copied += take;
            this.rxBuffered -= take;
            this.rxReadOff += take;
            if (take === chunk.bytes.length) {
              this.rxChunks.shift();
            } else {
              this.rxChunks[0] = { offset: chunk.offset + take, bytes: chunk.bytes.slice(take) };
            }
          }
          if (freeBefore === 0 && this.advertisedWindow() > 0) {
            this.ackPending = true;
            this.ackImmediate = true;
            this.delayedAckDeadlineValue = null;
            this.delAckSegments = 0;
          }
          return copied === want ? out : out.slice(0, copied);
        }

        /**
         * 处理输入段，返回必须立即发送的 ACK / 快速重传段。
         * 新数据在收到 ACK 打开窗口后由 `flush(now)` 发送。
         */
        receive(segment: TcpSegment, now: number): TcpSegment[] {
          this.nowMs = now;
          const flags = segment.flags;
          if ((flags & TcpRst) !== 0) {
            this.abort();
            return [];
          }
          if (this.stateValue === TcpStateClosed) {
            if (this.isPassive && (flags & TcpSyn) !== 0 && (flags & TcpAck) === 0) {
              return this.acceptSyn(segment, now);
            }
            return [];
          }
          if (this.stateValue === TcpStateSynSent) {
            return this.receiveSynSent(segment, now);
          }
          if (this.stateValue === TcpStateSynReceived) {
            return this.receiveSynReceived(segment, now);
          }
          if (this.stateValue === TcpStateEstablished) {
            return this.receiveEstablished(segment, now);
          }
          return [];
        }

        /** 发送当前窗口/拥塞窗口允许的新数据；延迟 ACK 可被数据捎带。 */
        flush(now: number): TcpSegment[] {
          this.nowMs = now;
          if (this.stateValue !== TcpStateEstablished) {
            return [];
          }
          const outputs: TcpSegment[] = [];
          if (this.peerWndValue === 0) {
            if (this.unsentBytes() > 0) {
              this.ensurePersist(now);
            }
          } else {
            this.clearPersist();
            while (this.unsentBytes() > 0) {
              const limit = Math.min(this.peerWndValue, Math.floor(this.cwndValue));
              const usable = limit - this.flightBytes;
              if (usable <= 0) {
                break;
              }
              const length = Math.min(this.negotiatedMss, this.unsentBytes(), usable);
              if (length <= 0) {
                break;
              }
              const seqOff = this.sndNxtOff;
              const payload = this.sendRing.readAt(seqOff - this.sndUnaOff, length);
              if (payload.length !== length) {
                break;
              }
              outputs.push(this.makeDataSegment(this.wireSend(seqOff), payload));
              this.unacked.push({
                seqOff,
                length,
                sentAt: now,
                retransmits: 0,
                retransmitted: false,
              });
              this.sndNxtOff += length;
              this.rtoDeadlineValue ??= now + this.rtoValue;
              this.clearPendingAck();
            }
          }
          if (
            outputs.length === 0 &&
            this.ackPending &&
            (this.ackImmediate ||
              (this.delayedAckDeadlineValue !== null && this.delayedAckDeadlineValue <= now))
          ) {
            this.clearPendingAck();
            outputs.push(this.buildAck());
          }
          if (this.peerWndValue === 0 && this.unsentBytes() > 0) {
            this.ensurePersist(now);
          }
          return outputs;
        }

        /** 到达绝对时刻 now 时触发所有到期定时器：延迟 ACK、零窗口探测、RTO 重传。 */
        tick(now: number): TcpSegment[] {
          this.nowMs = now;
          const outputs: TcpSegment[] = [];
          if (
            this.ackPending &&
            (this.ackImmediate ||
              (this.delayedAckDeadlineValue !== null && this.delayedAckDeadlineValue <= now))
          ) {
            this.clearPendingAck();
            outputs.push(this.buildAck());
          }
          if (this.stateValue === TcpStateSynSent || this.stateValue === TcpStateSynReceived) {
            if (this.rtoDeadlineValue !== null && this.rtoDeadlineValue <= now) {
              if (this.synRetries >= this.maxRetransmits) {
                this.abort();
                return outputs;
              }
              this.synRetries += 1;
              const segment =
                this.stateValue === TcpStateSynSent
                  ? this.makeSynSegment()
                  : this.makeSynAckSegment();
              this.rtoValue = Math.min(this.rtoMaxMs, this.rtoValue * 2);
              this.rtoDeadlineValue = now + this.rtoValue;
              this.clearPendingAck();
              outputs.push(segment);
            }
            return outputs;
          }
          if (this.stateValue !== TcpStateEstablished) {
            return outputs;
          }

          let probeEmitted = false;
          if (this.persistDeadlineValue !== null && this.persistDeadlineValue <= now) {
            if (this.peerWndValue === 0 && this.unsentBytes() > 0) {
              outputs.push(this.buildProbe());
              this.probeCount += 1;
              probeEmitted = true;
              this.persistRto = Math.min(this.rtoMaxMs, Math.max(1, this.persistRto * 2));
              this.persistDeadlineValue = now + this.persistRto;
            } else {
              this.persistDeadlineValue = null;
            }
          }

          if (this.rtoDeadlineValue !== null && this.rtoDeadlineValue <= now) {
            if (this.unacked.length === 0) {
              this.rtoDeadlineValue = null;
            } else if (this.peerWndValue === 0) {
              if (!probeEmitted) {
                outputs.push(this.buildProbe());
                this.probeCount += 1;
                probeEmitted = true;
              }
              this.rtoValue = Math.min(this.rtoMaxMs, this.rtoValue * 2);
              this.rtoDeadlineValue = now + this.rtoValue;
              if (this.unsentBytes() > 0) {
                this.ensurePersist(now);
              }
            } else {
              const first = this.unacked[0];
              if (first !== undefined) {
                if (first.retransmits >= this.maxRetransmits) {
                  this.abort();
                  return outputs;
                }
                const flight = this.sndNxtOff - this.sndUnaOff;
                this.ssthreshValue = Math.max(Math.floor(flight / 2), 2 * this.negotiatedMss);
                this.cwndValue = this.negotiatedMss;
                this.inRecovery = false;
                this.dupAckCountValue = 0;
                const segment = this.retransmitOldest();
                if (segment !== null) {
                  outputs.push(segment);
                }
                this.rtoValue = Math.min(this.rtoMaxMs, this.rtoValue * 2);
                this.rtoDeadlineValue = now + this.rtoValue;
              }
            }
          }
          if (this.peerWndValue === 0 && this.unsentBytes() > 0) {
            this.ensurePersist(now);
          }
          return outputs;
        }

        /**
         * 最早到期的绝对时刻；没有定时器返回 null。
         * 立即 ACK 挂起时返回最近一次模型时间，调用方应 `flush()` 或 `tick()`。
         */
        nextDeadline(): number | null {
          let earliest: number | null = null;
          if (this.ackPending) {
            const ackAt = this.ackImmediate ? this.nowMs : this.delayedAckDeadlineValue;
            if (ackAt !== null) {
              earliest = ackAt;
            }
          }
          if (this.persistDeadlineValue !== null) {
            earliest =
              earliest === null
                ? this.persistDeadlineValue
                : Math.min(earliest, this.persistDeadlineValue);
          }
          if (this.rtoDeadlineValue !== null) {
            earliest =
              earliest === null
                ? this.rtoDeadlineValue
                : Math.min(earliest, this.rtoDeadlineValue);
          }
          return earliest;
        }

        private wireSend(offset: number): number {
          return (this.localDataBase + offset) >>> 0;
        }

        private wireReceive(offset: number): number {
          return (this.rcvBase + offset) >>> 0;
        }

        private unsentBytes(): number {
          return this.sndUnaOff + this.sendRing.length - this.sndNxtOff;
        }

        private advertisedWindow(): number {
          return Math.max(0, this.receiveCapacityValue - this.rxBuffered);
        }

        private negotiateMss(option: number | undefined): void {
          let peerMss = this.fallbackPeerMss;
          if (option !== undefined && Number.isFinite(option) && option >= 1) {
            peerMss = Math.floor(option);
          }
          this.negotiatedMss = Math.max(1, Math.min(this.localMss, peerMss));
        }

        private enterEstablished(now: number): void {
          this.nowMs = now;
          this.stateValue = TcpStateEstablished;
          this.rtoDeadlineValue = null;
          this.synRetries = 0;
          this.rtoValue = this.baseRto;
          this.dupAckCountValue = 0;
          this.inRecovery = false;
          const configured = this.initialCwndConfig;
          this.cwndValue =
            configured !== undefined && Number.isFinite(configured) && configured > 0
              ? Math.floor(configured)
              : 4 * this.negotiatedMss;
          this.ssthreshValue = this.initialSsthreshConfig;
        }

        private abort(): void {
          this.stateValue = TcpStateClosed;
          this.rtoDeadlineValue = null;
          this.persistDeadlineValue = null;
          this.ackPending = false;
          this.ackImmediate = false;
          this.delayedAckDeadlineValue = null;
          this.unacked = [];
          this.inRecovery = false;
          this.dupAckCountValue = 0;
        }

        private clearPendingAck(): void {
          this.ackPending = false;
          this.ackImmediate = false;
          this.delayedAckDeadlineValue = null;
          this.delAckSegments = 0;
        }

        private ensurePersist(now: number): void {
          if (
            this.persistDeadlineValue === null &&
            this.peerWndValue === 0 &&
            this.unsentBytes() > 0
          ) {
            this.persistRto = Math.max(1, this.rtoValue);
            this.persistDeadlineValue = now + this.persistRto;
          }
        }

        private clearPersist(): void {
          this.persistDeadlineValue = null;
          this.persistRto = 0;
        }

        private buildAck(): TcpSegment {
          return {
            seq: this.wireSend(this.sndNxtOff),
            ack: this.wireReceive(this.rcvNxtOff),
            flags: TcpAck,
            window: this.advertisedWindow(),
            payload: EmptyPayload,
          };
        }

        private makeDataSegment(seq: number, payload: Uint8Array): TcpSegment {
          return {
            seq,
            ack: this.wireReceive(this.rcvNxtOff),
            flags: TcpAck,
            window: this.advertisedWindow(),
            payload,
          };
        }

        private makeSynSegment(): TcpSegment {
          return {
            seq: this.localIss,
            ack: 0,
            flags: TcpSyn,
            window: this.advertisedWindow(),
            payload: EmptyPayload,
            mss: this.localMss,
          };
        }

        private makeSynAckSegment(): TcpSegment {
          return {
            seq: this.localIss,
            ack: this.wireReceive(0),
            flags: TcpSyn | TcpAck,
            window: this.advertisedWindow(),
            payload: EmptyPayload,
            mss: this.localMss,
          };
        }

        private buildProbe(): TcpSegment {
          let payload: Uint8Array = new Uint8Array([0]);
          if (this.unsentBytes() > 0) {
            const one = this.sendRing.readAt(this.sndNxtOff - this.sndUnaOff, 1);
            if (one.length === 1) {
              payload = one;
            }
          }
          this.clearPendingAck();
          return {
            seq: this.wireSend(this.sndUnaOff - 1),
            ack: this.wireReceive(this.rcvNxtOff),
            flags: TcpAck,
            window: this.advertisedWindow(),
            payload,
          };
        }

        private acceptSyn(segment: TcpSegment, now: number): TcpSegment[] {
          this.peerIss = segment.seq >>> 0;
          this.rcvBase = (this.peerIss + 1) >>> 0;
          this.peerWndValue = normalizeWindow(segment.window);
          this.negotiateMss(segment.mss);
          this.stateValue = TcpStateSynReceived;
          this.synRetries = 0;
          this.rtoValue = this.baseRto;
          this.rtoDeadlineValue = now + this.rtoValue;
          return [this.makeSynAckSegment()];
        }

        private receiveSynSent(segment: TcpSegment, now: number): TcpSegment[] {
          const flags = segment.flags;
          if ((flags & TcpSyn) === 0 || (flags & TcpAck) === 0) {
            return [];
          }
          if ((segment.ack >>> 0) !== this.localDataBase) {
            return [];
          }
          this.peerIss = segment.seq >>> 0;
          this.rcvBase = (this.peerIss + 1) >>> 0;
          this.negotiateMss(segment.mss);
          this.enterEstablished(now);
          this.peerWndValue = normalizeWindow(segment.window);
          const payload = segment.payload ?? EmptyPayload;
          if (payload.length > 0) {
            this.ingestData(segment, now, true);
          }
          this.clearPendingAck();
          return [this.buildAck()];
        }

        private receiveSynReceived(segment: TcpSegment, now: number): TcpSegment[] {
          const flags = segment.flags;
          if (
            (flags & TcpSyn) !== 0 &&
            (flags & TcpAck) === 0 &&
            (segment.seq >>> 0) === this.peerIss
          ) {
            return [this.makeSynAckSegment()];
          }
          if ((flags & TcpAck) !== 0 && (flags & TcpSyn) === 0 && (segment.ack >>> 0) === this.localDataBase) {
            this.enterEstablished(now);
            return this.receiveEstablished(segment, now);
          }
          return [];
        }

        private receiveEstablished(segment: TcpSegment, now: number): TcpSegment[] {
          const outputs: TcpSegment[] = [];
          const flags = segment.flags;
          if ((flags & TcpSyn) !== 0) {
            if ((flags & TcpAck) !== 0) {
              this.clearPendingAck();
              return [this.buildAck()];
            }
            return [];
          }
          const segWindow = normalizeWindow(segment.window);
          const payload = segment.payload ?? EmptyPayload;
          const payloadLen = payload.length;
          const oldPeerWnd = this.peerWndValue;
          let immediateAck = false;

          if ((flags & TcpAck) !== 0) {
            const ackOff = seqDelta(segment.ack, this.localDataBase);
            if (ackOff >= this.sndUnaOff && ackOff <= this.sndNxtOff) {
              this.peerWndValue = segWindow;
              if (oldPeerWnd === 0 && segWindow > 0) {
                this.clearPersist();
              }
              if (ackOff > this.sndUnaOff) {
                const partial = this.processNewAck(ackOff, now);
                if (partial !== null) {
                  outputs.push(partial);
                }
              } else if (
                this.unacked.length > 0 &&
                payloadLen === 0 &&
                (flags & TcpFin) === 0 &&
                segWindow > 0
              ) {
                this.dupAckCountValue += 1;
                if (!this.inRecovery && this.dupAckCountValue === 3) {
                  const fast = this.fastRetransmit();
                  if (fast !== null) {
                    outputs.push(fast);
                  }
                } else if (this.inRecovery && this.dupAckCountValue > 3) {
                  this.cwndValue += this.negotiatedMss;
                }
              }
            }
          }

          if (payloadLen > 0) {
            immediateAck = this.ingestData(segment, now, false);
          }
          if (this.peerWndValue === 0 && this.unsentBytes() > 0) {
            this.ensurePersist(now);
          }
          if (immediateAck) {
            this.clearPendingAck();
            outputs.push(this.buildAck());
          }
          return outputs;
        }

        private updateRtt(sample: number): void {
          if (!this.hasRttSample) {
            this.hasRttSample = true;
            this.rttSrtt = sample;
            this.rttVar = sample / 2;
          } else {
            this.rttVar = 0.75 * this.rttVar + 0.25 * Math.abs(this.rttSrtt - sample);
            this.rttSrtt = 0.875 * this.rttSrtt + 0.125 * sample;
          }
          const computed =
            this.rttSrtt + Math.max(this.clockGranularityMs, 4 * this.rttVar);
          this.baseRto = Math.min(this.rtoMaxMs, Math.max(this.rtoMinMs, computed));
        }

        private processNewAck(ackOff: number, now: number): TcpSegment | null {
          let partialRetransmit: TcpSegment | null = null;
          const acked = ackOff - this.sndUnaOff;
          let latestSentAt: number | null = null;
          let sawRetransmitted = false;
          while (this.unacked.length > 0) {
            const first = this.unacked[0];
            if (first === undefined || first.seqOff >= ackOff) {
              break;
            }
            const end = first.seqOff + first.length;
            if (first.retransmitted) {
              sawRetransmitted = true;
            } else {
              latestSentAt = first.sentAt;
            }
            if (end <= ackOff) {
              this.unacked.shift();
            } else {
              this.unacked[0] = {
                seqOff: ackOff,
                length: end - ackOff,
                sentAt: first.sentAt,
                retransmits: first.retransmits,
                retransmitted: first.retransmitted,
              };
              break;
            }
          }
          this.sendRing.dropPrefix(acked);
          this.sndUnaOff = ackOff;
          if (!sawRetransmitted && latestSentAt !== null) {
            this.updateRtt(Math.max(0, now - latestSentAt));
          }
          this.rtoValue = this.baseRto;
          if (this.inRecovery) {
            if (ackOff >= this.recoverOff) {
              this.inRecovery = false;
              this.cwndValue = this.ssthreshValue;
            } else {
              this.cwndValue = Math.max(this.ssthreshValue, this.cwndValue - acked);
              partialRetransmit = this.retransmitOldest();
            }
          } else if (this.cwndValue < this.ssthreshValue) {
            this.cwndValue += Math.min(acked, this.negotiatedMss);
          } else {
            this.cwndValue += Math.max(
              1,
              Math.floor((this.negotiatedMss * acked) / this.cwndValue),
            );
          }
          this.dupAckCountValue = 0;
          if (this.unacked.length > 0) {
            this.rtoDeadlineValue = now + this.rtoValue;
          } else {
            this.rtoDeadlineValue = null;
          }
          return partialRetransmit;
        }

        private fastRetransmit(): TcpSegment | null {
          const flight = this.sndNxtOff - this.sndUnaOff;
          this.ssthreshValue = Math.max(Math.floor(flight / 2), 2 * this.negotiatedMss);
          this.cwndValue = this.ssthreshValue + 3 * this.negotiatedMss;
          this.inRecovery = true;
          this.recoverOff = this.sndNxtOff;
          return this.retransmitOldest();
        }

        private retransmitOldest(): TcpSegment | null {
          if (this.peerWndValue === 0) {
            return null;
          }
          const first = this.unacked[0];
          if (first === undefined) {
            return null;
          }
          const payload = this.sendRing.readAt(first.seqOff - this.sndUnaOff, first.length);
          if (payload.length !== first.length) {
            return null;
          }
          const segment = this.makeDataSegment(this.wireSend(first.seqOff), payload);
          this.unacked[0] = {
            seqOff: first.seqOff,
            length: first.length,
            sentAt: first.sentAt,
            retransmits: first.retransmits + 1,
            retransmitted: true,
          };
          this.retransmitTotal += 1;
          this.clearPendingAck();
          return segment;
        }

        private ingestData(segment: TcpSegment, now: number, forceImmediateAck: boolean): boolean {
          const payload = segment.payload ?? EmptyPayload;
          const length = payload.length;
          if (length === 0) {
            return false;
          }
          const synBytes = (segment.flags & TcpSyn) !== 0 ? 1 : 0;
          const dataOff = seqDelta(segment.seq, this.rcvBase) + synBytes;
          const freeBefore = this.advertisedWindow();
          const beforeRcvNxt = this.rcvNxtOff;
          const start = Math.max(dataOff, this.rcvNxtOff);
          const end = Math.min(dataOff + length, this.rcvNxtOff + freeBefore);
          let accepted = false;
          if (start < end) {
            const slice = payload.slice(start - dataOff, end - dataOff);
            this.insertRx(start, slice);
            accepted = true;
          }
          this.advanceRcvNxt();
          const advanced = this.rcvNxtOff > beforeRcvNxt;
          if (forceImmediateAck) {
            return true;
          }
          if (dataOff > beforeRcvNxt || !advanced) {
            return true;
          }
          if (accepted) {
            this.delAckSegments += 1;
            if (this.delayedAckMs === 0 || this.delAckSegments >= 2) {
              return true;
            }
            if (!this.ackPending) {
              this.ackPending = true;
              this.ackImmediate = false;
              this.delayedAckDeadlineValue = now + this.delayedAckMs;
              return false;
            }
            if (this.ackImmediate) {
              return true;
            }
          }
          return !advanced;
        }

        private insertRx(offset: number, data: Uint8Array): void {
          const fresh: RxChunk = { offset, bytes: data };
          const all: RxChunk[] = [];
          let inserted = false;
          for (const chunk of this.rxChunks) {
            if (!inserted && fresh.offset < chunk.offset) {
              all.push(fresh);
              inserted = true;
            }
            all.push(chunk);
          }
          if (!inserted) {
            all.push(fresh);
          }
          const merged: RxChunk[] = [];
          for (const chunk of all) {
            const last = merged[merged.length - 1];
            if (last === undefined) {
              merged.push({ offset: chunk.offset, bytes: chunk.bytes.slice() });
              continue;
            }
            const lastEnd = last.offset + last.bytes.length;
            if (chunk.offset > lastEnd) {
              merged.push({ offset: chunk.offset, bytes: chunk.bytes.slice() });
              continue;
            }
            const chunkEnd = chunk.offset + chunk.bytes.length;
            if (chunkEnd > lastEnd) {
              const overlap = lastEnd - chunk.offset;
              const combined = new Uint8Array(last.bytes.length + chunkEnd - lastEnd);
              combined.set(last.bytes, 0);
              combined.set(chunk.bytes.subarray(overlap), last.bytes.length);
              last.bytes = combined;
            }
          }
          this.rxChunks = merged;
          this.rxBuffered = 0;
          for (const chunk of merged) {
            this.rxBuffered += chunk.bytes.length;
          }
        }

        private advanceRcvNxt(): void {
          for (const chunk of this.rxChunks) {
            const end = chunk.offset + chunk.bytes.length;
            if (chunk.offset <= this.rcvNxtOff && end > this.rcvNxtOff) {
              this.rcvNxtOff = end;
            }
          }
        }
      }
    }
  }
}
