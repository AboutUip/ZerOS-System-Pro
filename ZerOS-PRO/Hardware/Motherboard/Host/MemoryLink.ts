/**
 * @module ZerOS.Hardware.Motherboard.MemoryLink
 * @description 主板线程通往内存线程的信箱客户端
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 在主板线程里创建内存 Worker，并把一次上电或一次通道访问做成同步调用。
 * 等待用 Atomics.wait。这个调用只能发生在主板线程上，页面线程不能用。
 * 不导入内存实现。内存源码由内存 Worker 自己加载。
 * 地址落在 trng0 的 BAR 上时改交熵座位，落在时钟窗上时改交时钟座位，落在 DMA 窗上时改交 DMA 座位，落在 IOMMU 窗上时改交 IOMMU 座位，不把设备寄存器送进内存颗粒。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 链接
 *   3. 单例
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as MailboxRoot } from "./Mailbox";
import { ZerOS as QueryRoot } from "./HardwareQuery";
import { ZerOS as QueuedWorkerRoot } from "./QueuedWorker";
import { ZerOS as SpanBudgetRoot } from "./SpanBudget";
import { ZerOS as EntropySeatRoot } from "../Seat/EntropySeat";
import { ZerOS as ClockSeatRoot } from "../Seat/ClockSeat";
import { ZerOS as DmaSeatRoot } from "../Seat/DmaSeat";
import { ZerOS as Zxd2SeatRoot } from "../Seat/Zxd2Seat";
import { ZerOS as IommuSeatRoot } from "../Seat/IommuSeat";
import { ZerOS as ByteAddressRoot } from "../../Memory/Structure/ByteAddress";
import { ZerOS as RamPagePoolRoot } from "../../Memory/Space/RamPagePool";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const MailSlot = MailboxRoot.Hardware.Motherboard.MailSlot;
      const MailOp = MailboxRoot.Hardware.Motherboard.MailOp;
      const MailStatus = MailboxRoot.Hardware.Motherboard.MailStatus;
      const MailMessage = MailboxRoot.Hardware.Motherboard.MailMessage;
      const createMailbox = MailboxRoot.Hardware.Motherboard.createMailbox;
      const SpanCeilBytes = MailboxRoot.Hardware.Motherboard.SpanCeilBytes;
      const SpanLaneBytes = MailboxRoot.Hardware.Motherboard.SpanLaneBytes;
      const spanTake = SpanBudgetRoot.Hardware.Motherboard.spanTake;
      const spanFilled = SpanBudgetRoot.Hardware.Motherboard.spanFilled;
      const routeEntropyAccess = EntropySeatRoot.Hardware.Motherboard.routeEntropyAccess;
      const routeEntropySpanRead = EntropySeatRoot.Hardware.Motherboard.routeEntropySpanRead;
      const routeEntropySpanWrite = EntropySeatRoot.Hardware.Motherboard.routeEntropySpanWrite;
      const routeClockAccess = ClockSeatRoot.Hardware.Motherboard.routeClockAccess;
      const routeClockSpanRead = ClockSeatRoot.Hardware.Motherboard.routeClockSpanRead;
      const routeClockSpanWrite = ClockSeatRoot.Hardware.Motherboard.routeClockSpanWrite;
      const routeDmaAccess = DmaSeatRoot.Hardware.Motherboard.routeDmaAccess;
      const routeDmaSpanRead = DmaSeatRoot.Hardware.Motherboard.routeDmaSpanRead;
      const routeDmaSpanWrite = DmaSeatRoot.Hardware.Motherboard.routeDmaSpanWrite;
      const routeZxd2Access = Zxd2SeatRoot.Hardware.Motherboard.routeZxd2Access;
      const routeZxd2SpanRead = Zxd2SeatRoot.Hardware.Motherboard.routeZxd2SpanRead;
      const routeZxd2SpanWrite = Zxd2SeatRoot.Hardware.Motherboard.routeZxd2SpanWrite;
      const routeIommuAccess = IommuSeatRoot.Hardware.Motherboard.routeIommuAccess;
      const routeIommuSpanRead = IommuSeatRoot.Hardware.Motherboard.routeIommuSpanRead;
      const routeIommuSpanWrite = IommuSeatRoot.Hardware.Motherboard.routeIommuSpanWrite;
      const mailboxControl = MailboxRoot.Hardware.Motherboard.mailboxControl;
      const mailboxWords = MailboxRoot.Hardware.Motherboard.mailboxWords;
      const writeMailboxText = MailboxRoot.Hardware.Motherboard.writeMailboxText;
      const readMailboxText = MailboxRoot.Hardware.Motherboard.readMailboxText;
      const noteMemoryPace = QueryRoot.Hardware.Motherboard.noteMemoryPace;
      const checkedByteRange = ByteAddressRoot.Hardware.Memory.checkedByteRange;
      const bitAddressOfByte = ByteAddressRoot.Hardware.Memory.bitAddressOfByte;
      const byteAddressOfBit = ByteAddressRoot.Hardware.Memory.byteAddressOfBit;
      const ByteU32Max = 0xffffffff;

      const linkPrefix = "[ZerOS.Hardware.Motherboard.MemoryLink]";

      function requireBitOfByte(address: bigint): bigint {
        const bit = bitAddressOfByte(address);
        if (bit === null) {
          throw new Error(`${linkPrefix} byte address is outside the memory line`);
        }
        return bit;
      }

      function requireByteOfBit(address: bigint): bigint {
        const byte = byteAddressOfBit(address);
        if (byte === null) {
          throw new Error(`${linkPrefix} bit address is not an aligned byte address`);
        }
        return byte;
      }

      /**
       * 通道信箱地址：1 位通道沿用位地址协议；8/16/32/64 位通道在边界精确折算
       * 成字节 u64 地址后送内存线程，内存线程不再做整址除法。
       */
      function channelWireAddress(address: bigint, width: number): bigint {
        if (width === 1) {
          return address;
        }
        if (width === 8 || width === 16 || width === 32 || width === 64) {
          return requireByteOfBit(address);
        }
        return address;
      }

      /** 大跨度传输的超时随字节数增长，默认 30 秒加每 8 MiB 一秒。 */
      export function memorySpanTimeoutMs(bytes: number, baseMs = 30000): number {
        const safe = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
        return baseMs + Math.ceil(safe / (8 * 1024 * 1024)) * 1000;
      }

      /**
       * 主板线程持有的那一条内存链接。
       * 上电会堵住这条线程，直到内存线程把测试和初始化做完。页面线程不在这里等。
       */
      export class MemoryLink {
        private readonly buffer: SharedArrayBuffer;

        private readonly control: Int32Array;

        private readonly words: BigInt64Array;

        private readonly worker: Worker;

        /** Shared page backing and directory exposed to the CPU worker for direct RAM views. */
        public readonly ramPool: SharedArrayBuffer;

        public readonly ramDirectory: SharedArrayBuffer;

        /**
         * 和内存线程共用的搬运区。
         * 容量是这一块缓冲有多大，不是这一次必须送满的长度。不够本次那一段时再换一块更大的。
         */
        private span: Uint8Array;

        private seq = 0;

        private failed = false;

        /** 内存线程异常事件上的原句。没有时用统一的停机说明。 */
        private failText = "";

        /** 调度模块已经装完并声明可以接收信箱。 */
        private readonly whenReady: Promise<void>;

        /** 信箱已经交给内存线程。重复上电不再绑定。 */
        private bound = false;

        /**
         * 创建信箱和内存线程。
         * 不在这里发送信箱。要等对方声明就绪，否则这条消息会在监听装上之前丢掉。
         */
        public constructor() {
          if (!crossOriginIsolated) {
            throw new Error(`${linkPrefix} 硬件线程需要跨源隔离的共享内存`);
          }
          this.buffer = createMailbox();
          this.control = mailboxControl(this.buffer);
          this.words = mailboxWords(this.buffer);
          this.span = new Uint8Array(new SharedArrayBuffer(SpanLaneBytes));
          const poolBuffers = RamPagePoolRoot.Hardware.Memory.createRamPagePoolBuffers();
          this.ramPool = poolBuffers.pool;
          this.ramDirectory = poolBuffers.directory;
          this.worker = QueuedWorkerRoot.Hardware.Motherboard.openMemoryWorker();
          this.whenReady = this.listenForReady();
        }

        /**
         * 让内存线程按主板给的协议名单坐上插头并完成测试和初始化。
         * 先等就绪，再交出信箱，然后才等测试。返回时总控已经在内存线程里发布，或者抛出对方带回来的原句。
         */
        public async power(supported: readonly string[]): Promise<void> {
          await this.whenReady;
          if (!this.bound) {
            const bind = (): void => {
              this.worker.postMessage({
                kind: MailMessage.Bind,
                mailbox: this.buffer,
                span: this.span.buffer,
                ramPool: this.ramPool,
                ramDirectory: this.ramDirectory,
                clockOrigin: ClockRoot.Hardware.Clock.clockOrigin(),
              });
            };
            bind();
            try {
              this.waitUntil(MailStatus.Bound, 0, 60000, `${linkPrefix} 内存线程没有接上信箱`);
            } catch (error) {
              /* A cold Vite worker can lose the first Bind while its module graph is
                 still being transformed.  Retry once after the longer window. */
              console.error("[ZerOS.Hardware.Motherboard.MemoryLink] bind retry", String(error));
              bind();
              this.waitUntil(MailStatus.Bound, 0, 60000, `${linkPrefix} 内存线程没有接上信箱`);
            }
            this.bound = true;
          }
          this.transact(MailOp.Power, (): void => undefined, supported, 300000);
        }

        /** 上电成功后，内存线程留在文本区的观测行。 */
        public readText(): string {
          return readMailboxText(this.buffer);
        }

        /**
         * 等内存线程装完调度。
         * 这段用消息，不用 Atomics.wait，这样主板线程还能接收「就绪」。
         * 就绪之后的通道等待才进入 Atomics.wait。
         */
        private listenForReady(): Promise<void> {
          return new Promise((resolve, reject): void => {
            let settled = false;
            const timer = setTimeout((): void => {
              if (settled) {
                return;
              }
              settled = true;
              console.error("[ZerOS.Hardware.Motherboard.MemoryLink] ready timeout");
              reject(new Error(`${linkPrefix} 内存线程没有就绪`));
            }, 180000);
            this.worker.onmessage = (event: MessageEvent): void => {
              if (settled) {
                return;
              }
              const data: unknown = event.data as unknown;
              const fault = readFault(data);
              if (fault !== null) {
                settled = true;
                clearTimeout(timer);
                reject(new Error(fault));
                return;
              }
              if (!isReady(data)) {
                return;
              }
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            this.worker.onerror = (event: ErrorEvent): void => {
              this.failed = true;
              this.failText = event.message;
              console.error("[ZerOS.Hardware.Motherboard.MemoryLink] worker error", event.message, event.filename, event.lineno, event.colno);
              Atomics.add(this.control, MailSlot.Wake, 1);
              Atomics.notify(this.control, MailSlot.Wake);
              if (settled) {
                return;
              }
              settled = true;
              clearTimeout(timer);
              const detail = this.failText.length > 0 ? this.failText : "内存线程停了";
              reject(new Error(detail.startsWith("[") ? detail : `${linkPrefix} ${detail}`));
            };
          });
        }

        /** 通道读。地址和字宽先写入信箱，结果在返回值里。 */
        public read(address: bigint, width: number): bigint {
          const routed = routeEntropyAccess(address, width, false, 0n);
          if (routed.hit) {
            if (!routed.ok) {
              throw new Error(routed.message);
            }
            return routed.value;
          }
          const clock = routeClockAccess(address, width, false, 0n);
          if (clock.hit) {
            if (!clock.ok) {
              throw new Error(clock.message);
            }
            return clock.value;
          }
          /* 寄存器读若落到颗粒上，页里和返回值都会是 0。命中时留在设备上。 */
          const dma = routeDmaAccess(address, width, false, 0n);
          if (dma.hit) {
            if (!dma.ok) {
              throw new Error(dma.message);
            }
            return dma.value;
          }
          const zxd2 = routeZxd2Access(address, width, false, 0n);
          if (zxd2.hit) {
            if (!zxd2.ok) {
              throw new Error(zxd2.message);
            }
            return zxd2.value;
          }
          const iommu = routeIommuAccess(address, width, false, 0n);
          if (iommu.hit) {
            if (!iommu.ok) {
              throw new Error(iommu.message);
            }
            return iommu.value;
          }
          const wireAddress = channelWireAddress(address, width);
          this.transact(MailOp.Read, (): void => {
            this.storeWord(0, wireAddress);
            Atomics.store(this.control, MailSlot.Width, width);
          }, null, 5000);
          noteMemoryPace(readMailboxText(this.buffer));
          return this.loadWord(2);
        }

        /** 通道写。数据进信箱，内存线程在改存储体之前做自己的拒绝。 */
        public write(address: bigint, width: number, data: bigint): void {
          const routed = routeEntropyAccess(address, width, true, data);
          if (routed.hit) {
            if (!routed.ok) {
              throw new Error(routed.message);
            }
            return;
          }
          const clock = routeClockAccess(address, width, true, data);
          if (clock.hit) {
            if (!clock.ok) {
              throw new Error(clock.message);
            }
            return;
          }
          const dma = routeDmaAccess(address, width, true, data);
          if (dma.hit) {
            if (!dma.ok) {
              throw new Error(dma.message);
            }
            return;
          }
          const zxd2 = routeZxd2Access(address, width, true, data);
          if (zxd2.hit) {
            if (!zxd2.ok) {
              throw new Error(zxd2.message);
            }
            return;
          }
          const iommu = routeIommuAccess(address, width, true, data);
          if (iommu.hit) {
            if (!iommu.ok) {
              throw new Error(iommu.message);
            }
            return;
          }
          const wireAddress = channelWireAddress(address, width);
          this.transact(MailOp.Write, (): void => {
            this.storeWord(0, wireAddress);
            this.storeWord(1, data);
            Atomics.store(this.control, MailSlot.Width, width);
          }, null, 5000);
          noteMemoryPace(readMailboxText(this.buffer));
        }

        /**
         * 把一整段八位组写入连续的字节 u64 地址。
         * 每一段只送这一次用到的长度。送满当前上限并且后面还有时，立刻把上限加一倍再送下一段。
         */
        public writeByteSpan(address: bigint, bytes: Uint8Array): void {
          if (checkedByteRange(address, bytes.length) === null) {
            throw new Error(`${linkPrefix} span address is outside u64`);
          }
          const bitAddress = requireBitOfByte(address);
          if (routeEntropySpanWrite(bitAddress, bytes)) {
            return;
          }
          if (routeClockSpanWrite(bitAddress, bytes)) {
            return;
          }
          if (routeDmaSpanWrite(bitAddress, bytes)) {
            return;
          }
          if (routeZxd2SpanWrite(bitAddress, bytes)) {
            return;
          }
          if (routeIommuSpanWrite(bitAddress, bytes)) {
            return;
          }
          let offset = 0;
          while (offset < bytes.length) {
            const run = spanTake(bytes.length - offset);
            this.ensureSpan(run);
            this.span.set(bytes.subarray(offset, offset + run));
            const at = address + BigInt(offset);
            this.transact(MailOp.WriteSpan, (): void => {
              this.storeWord(0, at);
              Atomics.store(this.control, MailSlot.Width, run);
            }, null, memorySpanTimeoutMs(run));
            offset += run;
            if (offset < bytes.length) {
              spanFilled(run);
            }
          }
          if (bytes.length > 0) {
            noteMemoryPace(readMailboxText(this.buffer));
          }
        }

        /** 批量写入字节 u64 地址的段；描述符里的地址就是字节地址。 */
        public writeByteSpans(spans: readonly { readonly address: bigint; readonly bytes: Uint8Array }[]): void {
          if (spans.length === 0) {
            return;
          }
          const plain: { readonly address: bigint; readonly bytes: Uint8Array }[] = [];
          for (const span of spans) {
            if (span.bytes.length === 0) {
              continue;
            }
            if (checkedByteRange(span.address, span.bytes.length) === null) {
              throw new Error(`${linkPrefix} span address is outside u64`);
            }
            const bitAddress = requireBitOfByte(span.address);
            if (routeEntropySpanWrite(bitAddress, span.bytes)) { continue; }
            if (routeClockSpanWrite(bitAddress, span.bytes)) { continue; }
            if (routeDmaSpanWrite(bitAddress, span.bytes)) { continue; }
            if (routeZxd2SpanWrite(bitAddress, span.bytes)) { continue; }
            if (routeIommuSpanWrite(bitAddress, span.bytes)) { continue; }
            plain.push(span);
          }
          if (plain.length === 0) {
            return;
          }
          if (plain.length === 1) {
            const one = plain[0];
            if (one !== undefined) {
              this.writeByteSpan(one.address, one.bytes);
            }
            return;
          }
          if (plain.length > 128) {
            for (const span of plain) {
              this.writeByteSpan(span.address, span.bytes);
            }
            return;
          }
          let total = 4 + plain.length * 12;
          for (const span of plain) {
            total += span.bytes.length;
          }
          if (!Number.isSafeInteger(total) || total > SpanCeilBytes || spanTake(total) < total) {
            for (const span of plain) {
              this.writeByteSpan(span.address, span.bytes);
            }
            return;
          }
          this.ensureSpan(total);
          const lane = this.span;
          const view = new DataView(lane.buffer, lane.byteOffset, total);
          view.setUint32(0, plain.length, true);
          let desc = 4;
          let data = 4 + plain.length * 12;
          for (const span of plain) {
            if (span.bytes.length > ByteU32Max) {
              throw new Error(`${linkPrefix} span batch entry is too long`);
            }
            view.setBigUint64(desc, span.address, true);
            view.setUint32(desc + 8, span.bytes.length, true);
            desc += 12;
            lane.set(span.bytes, data);
            data += span.bytes.length;
          }
          this.transact(MailOp.WriteSpans, (): void => {
            this.storeWord(0, 0n);
            Atomics.store(this.control, MailSlot.Width, total);
          }, null, memorySpanTimeoutMs(total));
          noteMemoryPace(readMailboxText(this.buffer));
        }

        /**
         * 在内存线程内部直接搬一段八位组。源和目标都是字节 u64 地址；
         * 重叠由内存线程按方向分块处理，不经过搬运行，适合整块内存拷贝。
         */
        public moveByteSpan(from: bigint, to: bigint, length: number): void {
          if (!Number.isInteger(length) || length < 1 || length > SpanCeilBytes
              || checkedByteRange(from, length) === null
              || checkedByteRange(to, length) === null) {
            throw new Error(`${linkPrefix} invalid span move`);
          }
          this.transact(MailOp.MoveSpan, (): void => {
            this.storeWord(0, from);
            this.storeWord(1, to);
            Atomics.store(this.control, MailSlot.Width, length);
          }, null, memorySpanTimeoutMs(length));
          noteMemoryPace(readMailboxText(this.buffer));
        }

        /**
         * 从连续的字节 u64 地址读出一整段八位组。
         * 返回的是拷贝，搬运区可以立刻再给下一次用。
         */
        public readByteSpan(address: bigint, length: number): Uint8Array {
          const out = new Uint8Array(length);
          this.readByteSpanInto(address, length, out, 0);
          return out;
        }

        /** Read a byte-address span into a caller-owned destination without allocating a copy. */
        public readByteSpanInto(address: bigint, length: number, target: Uint8Array, targetOffset: number): void {
          if (!Number.isInteger(length) || length < 0 || checkedByteRange(address, length) === null) {
            throw new Error(`${linkPrefix} span address is outside u64`);
          }
          if (!Number.isSafeInteger(targetOffset) || targetOffset < 0 || targetOffset + length > target.length) {
            throw new Error(`${linkPrefix} span destination is too small`);
          }
          const bitAddress = requireBitOfByte(address);
          const routed: Uint8Array | null =
            routeEntropySpanRead(bitAddress, length)
            ?? routeClockSpanRead(bitAddress, length)
            ?? routeDmaSpanRead(bitAddress, length)
            ?? routeZxd2SpanRead(bitAddress, length)
            ?? routeIommuSpanRead(bitAddress, length);
          if (routed !== null) {
            target.set(routed, targetOffset);
            return;
          }
          let offset = 0;
          while (offset < length) {
            const run = spanTake(length - offset);
            this.ensureSpan(run);
            const at = address + BigInt(offset);
            this.transact(MailOp.ReadSpan, (): void => {
              this.storeWord(0, at);
              Atomics.store(this.control, MailSlot.Width, run);
            }, null, memorySpanTimeoutMs(run));
            target.set(this.span.subarray(0, run), targetOffset + offset);
            offset += run;
            if (offset < length) {
              spanFilled(run);
            }
          }
          if (length > 0) {
            noteMemoryPace(readMailboxText(this.buffer));
          }
        }

        /**
         * 搬运区装不下这一段时，换成刚好够这一段的共享缓冲。
         * 按两倍往上长，停在绝对上限，不会为了短访问去占 256MB。
         * 新缓冲先交给内存线程，再开始这一段的握手。两条消息进同一条队列，内存线程会先换缓冲再搬字节。
         */
        private ensureSpan(need: number): void {
          if (need <= this.span.length) {
            return;
          }
          let size = this.span.length;
          while (size < need && size < SpanCeilBytes) {
            const grown = size * 2;
            size = grown > SpanCeilBytes ? SpanCeilBytes : grown;
          }
          if (size < need) {
            throw new Error(`${linkPrefix} span lane cannot hold this piece`);
          }
          const shared = new SharedArrayBuffer(size);
          this.span = new Uint8Array(shared);
          this.worker.postMessage({ kind: MailMessage.SpanBind, span: shared });
        }

        /** 改内存 Hz。非法值由内存线程拒绝，已记下的频率不动。 */
        public setHertz(hertz: bigint): void {
          this.transact(MailOp.Hertz, (): void => {
            this.storeWord(0, hertz);
          }, null, 5000);
          noteMemoryPace(readMailboxText(this.buffer));
        }

        /** 读内存指标。0 是 Hz，1 是已完成条数。 */
        public metric(kind: bigint): bigint {
          this.transact(MailOp.Metric, (): void => {
            this.storeWord(0, kind);
          }, null, 5000);
          noteMemoryPace(readMailboxText(this.buffer));
          return this.loadWord(2);
        }

        /**
         * 把一次操作交给内存线程并等到它写回状态。
         * 先写参数，最后写 Seq，再发消息。内存线程即使还没开始等，完成后也会把状态留在信箱里。
         */
        private transact(
          op: number,
          fill: () => void,
          supported: readonly string[] | null,
          timeout: number,
        ): void {
          const seq = this.seq + 1;
          this.seq = seq;
          fill();
          writeMailboxText(this.buffer, "");
          Atomics.store(this.control, MailSlot.Op, op);
          Atomics.store(this.control, MailSlot.Status, MailStatus.Busy);
          Atomics.store(this.control, MailSlot.Seq, seq);
          if (supported === null) {
            this.worker.postMessage({ kind: MailMessage.Go });
          } else {
            this.worker.postMessage({ kind: MailMessage.Go, supported });
          }
          this.waitUntil(MailStatus.Ok, seq, timeout, `${linkPrefix} 内存线程没有在时限内完成`);
        }

        /** 等到这次 Seq 的状态不再是 Busy。失败状态把内存线程写来的原句抛出去。 */
        private waitUntil(expected: number, seq: number, timeout: number, timeoutMessage: string): void {
          const start = performance.now();
          for (;;) {
            if (this.failed) {
              const detail = this.failText.length > 0 ? this.failText : "内存线程停了";
              console.error("[ZerOS.Hardware.Motherboard.MemoryLink] worker failed", detail);
              throw new Error(detail.startsWith("[") ? detail : `${linkPrefix} ${detail}`);
            }
            const seen = Atomics.load(this.control, MailSlot.Seq);
            const status = Atomics.load(this.control, MailSlot.Status);
            if (seen === seq && status === expected) {
              return;
            }
            if (seen === seq && status === MailStatus.Failed) {
              const message = readMailboxText(this.buffer);
              throw new Error(message.length > 0 ? message : `${linkPrefix} 内存线程拒绝了这次操作`);
            }
            if (performance.now() - start > timeout) {
              console.error("[ZerOS.Hardware.Motherboard.MemoryLink] wait timeout", timeoutMessage, seq, status);
              throw new Error(timeoutMessage);
            }
            /* 先记下叫醒计数，再看这次是不是已经写完。
               内存线程往往比主板进入等待更快：状态已经是完成，计数也已经加过。
               若这时仍按新计数去等下一次叫醒，没人会再通知。
               计数没变而状态仍是忙，才睡。完成发生在这两次读取之间时，等的是旧计数，通知能立刻回来。 */
            const token = Atomics.load(this.control, MailSlot.Wake);
            const seenNow = Atomics.load(this.control, MailSlot.Seq);
            const statusNow = Atomics.load(this.control, MailSlot.Status);
            if (seenNow === seq && statusNow !== MailStatus.Busy) {
              continue;
            }
            /* 通知没对上时，不能把主板线程按住 50 毫秒。
               这一截里键盘交换和别的核心的读写都排在后面。
               1 毫秒后再看状态。调用方给的总时限不变。 */
            Atomics.wait(this.control, MailSlot.Wake, token, 1);
          }
        }

        /** 写入地址或数据槽。0 是地址，1 是数据。 */
        private storeWord(index: 0 | 1, value: bigint): void {
          this.words[index] = value;
        }

        /** 读出结果槽。 */
        private loadWord(index: 2): bigint {
          const value = this.words[index];
          if (value === undefined) {
            throw new Error(`${linkPrefix} 信箱整数槽不存在`);
          }
          return value;
        }
      }

      /** 内存线程已经装完调度。kind 与信箱里的 Ready 相同。 */
      function isReady(data: unknown): boolean {
        const record = asRecord(data);
        if (record === null) {
          return false;
        }
        return record["kind"] === MailMessage.Ready;
      }

      /** 引导脚本装调度失败时带回来的原句。没有这句时返回 null。 */
      function readFault(data: unknown): string | null {
        const record = asRecord(data);
        if (record?.["kind"] !== MailMessage.Fault) {
          return null;
        }
        const message = record["message"];
        if (typeof message !== "string" || message.length === 0) {
          return `${linkPrefix} 内存线程没有装上调度`;
        }
        return message;
      }

      function asRecord(data: unknown): Record<string, unknown> | null {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return null;
        }
        return data as Record<string, unknown>;
      }

      /** 这条主板线程上的唯一内存链接。 */
      let activeLink: MemoryLink | null = null;

      /** 取得或创建内存链接。重复上电不另开一条内存线程。 */
      export function sharedMemoryLink(): MemoryLink {
        return (activeLink ??= new MemoryLink());
      }
    }
  }
}
