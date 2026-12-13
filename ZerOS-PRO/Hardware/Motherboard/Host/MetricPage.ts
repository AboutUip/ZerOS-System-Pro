/**
 * @module ZerOS.Hardware.Motherboard.MetricPage
 * @description 查询指令可读的已发布整数
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 每个数值字段占一格。座位在改写记录时写入，核心直接读，不必为了读数停下绘制。
 * 内存、显卡和扩展口的标识字符也在这一页。还没写过的格子保持未发布。
 * 座位 0 的墙上时钟与写入控制不占格子，查询直接交主板时钟芯片。
 * 不解释其余字段含义，也不执行查询指令。布局是实现约定，不是协议。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 格子
 *   3. 读写
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as CpuConfigRoot } from "../../Cpu/Config/CpuConfig";
import { ZerOS as ExpansionConfigRoot } from "../Config/ExpansionConfig";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      /* ---------------------------------------------------------------------- */
      /* 2. 格子                                                                 */
      /* ---------------------------------------------------------------------- */

      const CoreMax = CpuConfigRoot.Hardware.Cpu.Config.CoreCountMax;
      const PortMax = ExpansionConfigRoot.Hardware.Motherboard.ExpansionConfig.PortCount;

      /**
       * 座位 1 从字段 5 起连续 8 项：状态、Hz、已完成条数、范围起点、范围长度、下一条、停止原因、时间片。
       * 每个已挂载核心一组。
       */
      const CpuFieldCount = 8;

      /** 座位 1 的声明核心数和寄存器个数。下标忽略，各占一格。 */
      const CpuCountSlot = 2;
      const CpuRegisterSlot = 3;

      /** 每个核心一格：1 表示已经挂上。没挂上时字段 5 至 12 必须失败。 */
      const CpuMountedBase = 4;
      const CpuCoreBase = CpuMountedBase + CoreMax;
      const AfterCpu = CpuCoreBase + CoreMax * CpuFieldCount;

      /** 座位 2：已初始化、标识非空、Hz、已完成访问。 */
      const MemoryBase = AfterCpu;

      /** 座位 3：帧宽、帧高、显存字节、Hz、已完成命令。 */
      const GpuBase = MemoryBase + 4;

      /** 座位 4：面板宽、高、刷新率，以及已经走完的拍。 */
      const PanelBase = GpuBase + 5;

      /** 座位 5 字段 0：每个口的状态。 */
      const PortBase = PanelBase + 4;

      /** 标识字符。每段 48 个，读过末尾的格子是 0。 */
      const IdentLen = 48;
      const MemoryIdent = PortBase + PortMax;
      const GpuIdent = MemoryIdent + 3 * IdentLen;
      const PortIdent = GpuIdent + 3 * IdentLen;

      const SlotCount = PortIdent + PortMax * 3 * IdentLen;

      /**
       * 数值在前，发布标记在后。
       * 标记用 Atomics，避免核心读到写了一半的 64 位。
       * 页尾两个整数：入站队列里有还没取走的字，以及只增不减的入站序号。
       * 都不是查询字段。序号用来区分「这一次已经写进环」和「后面又来的键」。
       */
      const ValueBytes = SlotCount * 8;
      const FlagBytes = SlotCount * 4;
      const PageBytes = ValueBytes + FlagBytes + 8;

      let owned: SharedArrayBuffer | null = null;
      let values: BigInt64Array | null = null;
      let flags: Int32Array | null = null;
      let attention: Int32Array | null = null;
      let keySerial: Int32Array | null = null;

      function bind(buffer: SharedArrayBuffer): void {
        owned = buffer;
        values = new BigInt64Array(buffer, 0, SlotCount);
        flags = new Int32Array(buffer, ValueBytes, SlotCount);
        attention = new Int32Array(buffer, ValueBytes + FlagBytes, 1);
        keySerial = new Int32Array(buffer, ValueBytes + FlagBytes + 4, 1);
      }

      /**
       * 这一格在页里的下标。
       * 不是已发布的数值字段时返回空，调用方继续走原来的查询。
       */
      function slotOf(seat: number, field: number, index: number): number | null {
        if (seat === 0 && (field === 0 || field === 1)) {
          return field;
        }
        if (seat === 1 && field === 0) {
          return CpuCountSlot;
        }
        if (seat === 1 && field === 1) {
          return CpuRegisterSlot;
        }
        if (seat === 1 && field >= 5 && field <= 12) {
          if (!Number.isInteger(index) || index < 0 || index >= CoreMax) {
            return null;
          }
          return CpuCoreBase + index * CpuFieldCount + (field - 5);
        }
        if (seat === 2 && field === 0) {
          return MemoryBase;
        }
        if (seat === 2 && field === 1) {
          return MemoryBase + 1;
        }
        if (seat === 2 && field === 5) {
          return MemoryBase + 2;
        }
        if (seat === 2 && field === 6) {
          return MemoryBase + 3;
        }
        if (seat === 3 && field === 0) {
          return GpuBase;
        }
        if (seat === 3 && field === 1) {
          return GpuBase + 1;
        }
        if (seat === 3 && field === 5) {
          return GpuBase + 2;
        }
        if (seat === 3 && field === 6) {
          return GpuBase + 3;
        }
        if (seat === 3 && field === 7) {
          return GpuBase + 4;
        }
        if (seat === 4 && field >= 0 && field <= 3) {
          return PanelBase + field;
        }
        if (seat === 5 && field === 0) {
          if (!Number.isInteger(index) || index < 0 || index >= PortMax) {
            return null;
          }
          return PortBase + index;
        }
        if ((seat === 2 || seat === 3) && field >= 2 && field <= 4) {
          if (!Number.isInteger(index) || index < 0 || index >= IdentLen) {
            return null;
          }
          const origin = seat === 2 ? MemoryIdent : GpuIdent;
          return origin + (field - 2) * IdentLen + index;
        }
        if (seat === 5 && field >= 1 && field <= 3) {
          if (!Number.isInteger(index) || index < 0) {
            return null;
          }
          const port = Math.floor(index / 64);
          const offset = index % 64;
          if (port < 0 || port >= PortMax || offset >= IdentLen) {
            return null;
          }
          return PortIdent + (port * 3 + (field - 1)) * IdentLen + offset;
        }
        return null;
      }

      function mountedSlot(index: number): number | null {
        if (!Number.isInteger(index) || index < 0 || index >= CoreMax) {
          return null;
        }
        return CpuMountedBase + index;
      }

      /* ---------------------------------------------------------------------- */
      /* 3. 读写                                                                 */
      /* ---------------------------------------------------------------------- */

      /** 主板线程创建这一页。其它线程拿到同一块缓冲后再挂上。 */
      export function openMetricPage(): SharedArrayBuffer {
        if (owned === null) {
          bind(new SharedArrayBuffer(PageBytes));
        }
        const buffer = owned;
        if (buffer === null) {
          throw new Error("[ZerOS.Hardware.Motherboard.MetricPage] 指标页没有建立");
        }
        return buffer;
      }

      /** 核心、CPU 或页面线程挂上主板交来的那一块。长度不符就保持原样。 */
      export function attachMetricPage(buffer: SharedArrayBuffer): void {
        if (buffer.byteLength !== PageBytes) {
          return;
        }
        bind(buffer);
      }

      export type MetricRead =
        | { readonly kind: "skip" }
        | { readonly kind: "missing"; readonly reason: "core-range" | "core-unmounted" | "port" }
        | { readonly kind: "value"; readonly value: bigint };

      /**
       * 读一格已发布的数。
       * skip：这一字段不是页上的数，或还没人写过。
       * missing：是页上的数，但下标没有挂上，查询必须失败。
       */
      export function readMetric(seat: number, field: number, index: number): MetricRead {
        const words = values;
        const marks = flags;
        if (words === null || marks === null) {
          return { kind: "skip" };
        }
        if (seat === 1 && field >= 5 && field <= 12) {
          const mounted = mountedSlot(index);
          if (mounted === null) {
            return { kind: "missing", reason: "core-range" };
          }
          const declared = Atomics.load(words, CpuCountSlot);
          if (Atomics.load(marks, CpuCountSlot) !== 0 && BigInt(index) >= declared) {
            return { kind: "missing", reason: "core-range" };
          }
          if (Atomics.load(marks, mounted) === 0) {
            return { kind: "skip" };
          }
          if (Atomics.load(words, mounted) === 0n) {
            return { kind: "missing", reason: "core-unmounted" };
          }
        }
        const slot = slotOf(seat, field, index);
        if (slot === null) {
          if (seat === 5 && field === 0) {
            return { kind: "missing", reason: "port" };
          }
          if (seat === 1 && field >= 5 && field <= 12) {
            return { kind: "missing", reason: "core-range" };
          }
          return { kind: "skip" };
        }
        if (Atomics.load(marks, slot) === 0) {
          return { kind: "skip" };
        }
        return { kind: "value", value: Atomics.load(words, slot) };
      }

      /** 座位改写记录时调用。写上之后，核心下一次查询就看见这个数。 */
      export function writeMetric(seat: number, field: number, index: number, value: bigint): void {
        const words = values;
        const marks = flags;
        if (words === null || marks === null) {
          return;
        }
        const slot = slotOf(seat, field, index);
        if (slot === null) {
          return;
        }
        Atomics.store(words, slot, value);
        Atomics.store(marks, slot, 1);
      }

      /** 页面把新的一拍写上之后通知监督核。监督核停在客程序后面时，才能把已经到期的等待交回去。 */
      let beatNotify: (() => void) | null = null;

      export function onDisplayBeat(notify: () => void): void {
        beatNotify = notify;
      }

      export function raiseDisplayBeat(): void {
        if (beatNotify !== null) {
          beatNotify();
        }
      }

      /** 核心挂上或卸下。卸下后字段 5 至 12 失败，不再把旧数交出去。 */
      export function writeCoreMounted(index: number, mounted: boolean): void {
        const words = values;
        const marks = flags;
        if (words === null || marks === null) {
          return;
        }
        const slot = mountedSlot(index);
        if (slot === null) {
          return;
        }
        Atomics.store(words, slot, mounted ? 1n : 0n);
        Atomics.store(marks, slot, 1);
      }

      /**
       * 入站队列有新的字。监督核正在做调用时看见它就让出，固件才能来取。
       * press 只在按下和连按时为真。松开仍叫醒固件去取走，但不增加按下序号。
       */
      export function raiseKeyAttention(press: boolean): void {
        const mark = attention;
        if (mark === null) {
          return;
        }
        if (press) {
          const serial = keySerial;
          if (serial !== null) {
            Atomics.add(serial, 0, 1);
          }
        }
        Atomics.add(mark, 0, 1);
        /* 序号先加上，再通知。醒来的监督核要已经看得见这次按下，否则会先睡回去，键要等下一拍。 */
        Atomics.notify(mark, 0);
      }

      /** 入站序号。只增不减。固件每完成一次取出才在 CPU 上追上。 */
      export function keySerialNow(): number {
        const serial = keySerial;
        if (serial === null) {
          return 0;
        }
        return Atomics.load(serial, 0);
      }

      /** 固件已经把这一次事件写进环，或这次交换后面的指令已经跑完。只减一次。 */
      export function clearKeyAttention(): void {
        const mark = attention;
        if (mark === null) {
          return;
        }
        for (;;) {
          const current = Atomics.load(mark, 0);
          if (current <= 0) {
            return;
          }
          if (Atomics.compareExchange(mark, 0, current, current - 1) === current) {
            return;
          }
        }
      }

      /** 入站标记本身。监督核在让出时等这一格，键一进队列就醒，不必等消息通道的下一帧。 */
      export function keyAttentionWords(): Int32Array | null {
        return attention;
      }

      /** 还有没取走的入站字。不清除，取空时由队列自己清。 */
      export function keyAttention(): boolean {
        const mark = attention;
        if (mark === null) {
          return false;
        }
        return Atomics.load(mark, 0) !== 0;
      }

      /** 这一页已经挂上。没挂上时不能把「标记是 0」当成队列空。 */
      export function keyAttentionAttached(): boolean {
        return attention !== null;
      }
    }
  }
}
