/**
 * @module ZerOS.Hardware.Diagnostics.TracePage
 * @description 多个线程共用的可伸缩定长记录页
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 页面开页，主板和 CPU 线程挂上同一块 SharedArrayBuffer。
 * 写入只用原子加预留一格；每格先清序号、写字段、再写序号，读方两次读到同一个序号才收下。
 * 环模式满页覆盖最旧，并分别累计覆盖数和丢样数。
 * 审计模式（audit）不覆盖已有记录：满页后新样本计入 Rejected/Dropped，不静默抹掉旧账。
 * 关闭时只把启用位清 0，不释放别人的视图；下一次开页重新分配。
 * 容量按显式设置或可用内存预算伸缩，页头保存实际容量和页长。
 * 不解释事件，也不生成报告。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 开页与挂页
 *   3. 写
 *   4. 读
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/TraceConfig";
import { ZerOS as OpRoot } from "../Enum/TraceOp";
import { type ZerOS as EntryRoot } from "../Structure/TraceEntry";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Diagnostics {
      const Config = ConfigRoot.Hardware.Diagnostics.TraceConfig;
      const chooseCapacity = ConfigRoot.Hardware.Diagnostics.chooseTraceCapacity;
      const pageBytesFor = ConfigRoot.Hardware.Diagnostics.tracePageBytes;
      export const traceCapacityForMemory = ConfigRoot.Hardware.Diagnostics.traceCapacityForMemory;
      export const chooseTraceCapacity = chooseCapacity;
      type TraceCapacityOptions = ConfigRoot.Hardware.Diagnostics.TraceCapacityOptions;
      type TraceEntry = EntryRoot.Hardware.Diagnostics.TraceEntry;
      const SvcOp = OpRoot.Hardware.Diagnostics.TraceOp.Svc;
      const SvcReplyOp = OpRoot.Hardware.Diagnostics.TraceOp.SvcReply;
      const PromptOp = OpRoot.Hardware.Diagnostics.TraceOp.Prompt;
      /** exit 不回复，不能算进未回复计数；否则每条命令之后 pending 只增不减。 */
      const ExitService = 28;

      /** 头部由配置决定；当前是 1280 字节（320 个 32 位字）。 */
      const HeaderInts = Config.HeaderBytes / 4;
      /** 一条记录占 12 个 32 位字（v4，48 字节），第一个字是序号。 */
      const RecordInts = Config.RecordBytes / 4;
      type TraceValue = number | bigint;

      export interface TraceOpenOptions extends TraceCapacityOptions {
        /** 审计模式：写满后不覆盖旧记录，只累计丢样计数。 */
        readonly audit?: boolean;
      }

      function splitPayload(value: TraceValue): readonly [number, number] {
        const raw = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
        const bits = BigInt.asUintN(64, raw);
        return [
          Number(BigInt.asIntN(32, bits)),
          Number(BigInt.asIntN(32, bits >> 32n)),
        ];
      }

      function payloadBits(value: TraceValue): bigint {
        const raw = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
        return BigInt.asUintN(64, raw);
      }

      let owned: SharedArrayBuffer | null = null;
      let words: Int32Array | null = null;
      let seqs: Int32Array | null = null;
      let origin: Float64Array | null = null;
      let data: DataView | null = null;
      let capacity: number = Config.Capacity;
      let auditMode = false;

      /* ------------------------------------------------------------------ */
      /* 2. 开页与挂页                                                       */
      /* ------------------------------------------------------------------ */

      function headerBytesValid(buffer: SharedArrayBuffer): Int32Array | null {
        if (buffer.byteLength < Config.HeaderBytes) {
          return null;
        }
        try {
          return new Int32Array(buffer, 0, HeaderInts);
        } catch {
          return null;
        }
      }

      function bindValidated(buffer: SharedArrayBuffer, header: Int32Array, pageCapacity: number, audit: boolean): boolean {
        const expected = Config.HeaderBytes + pageCapacity * Config.RecordBytes;
        if (!Number.isInteger(pageCapacity) || pageCapacity < Config.MinCapacity || pageCapacity > Config.MaxCapacity) {
          return false;
        }
        if (buffer.byteLength !== expected) {
          return false;
        }
        try {
          words = header;
          seqs = new Int32Array(buffer, Config.HeaderBytes, pageCapacity * RecordInts);
          data = new DataView(buffer, Config.HeaderBytes, pageCapacity * Config.RecordBytes);
          origin = new Float64Array(buffer, Config.OriginOffset, 1);
        } catch {
          return false;
        }
        owned = buffer;
        capacity = pageCapacity;
        auditMode = audit;
        return true;
      }

      /** 从页面头恢复容量和模式并绑定；拒绝版本/魔数/长度不一致的页。 */
      function bind(buffer: SharedArrayBuffer): boolean {
        const header = headerBytesValid(buffer);
        if (header === null) {
          return false;
        }
        if (Atomics.load(header, Config.VersionSlot) !== Config.Version) {
          return false;
        }
        if (Atomics.load(header, Config.MagicSlot) !== Config.Magic) {
          return false;
        }
        const pageCapacity = Atomics.load(header, Config.CapacitySlot);
        if (!Number.isInteger(pageCapacity) || pageCapacity < Config.MinCapacity || pageCapacity > Config.MaxCapacity) {
          return false;
        }
        if (Atomics.load(header, Config.PageBytesSlot) !== buffer.byteLength) {
          return false;
        }
        const audit = Atomics.load(header, Config.AuditSlot) === 1;
        return bindValidated(buffer, header, pageCapacity, audit);
      }

      /**
       * 页面线程建立诊断页。同一模式、容量和审计设置已经建立时返回同一块。
       * statusOnly 为 true 时只记提示符计数和退出码，不写完整记录。
       * 只有页面线程调用；主板和 CPU 线程用 attachTracePage。
       */
      export function openTracePage(statusOnly = false, options: TraceOpenOptions = {}): SharedArrayBuffer {
        const want = statusOnly ? 2 : 1;
        const wantAudit = options.audit === true && !statusOnly;
        const wantCapacity = chooseCapacity(options);
        const existing = owned;
        if (existing !== null) {
          const existingHeader = headerBytesValid(existing);
          if (existingHeader !== null
            && Atomics.load(existingHeader, Config.EnabledSlot) === want
            && Atomics.load(existingHeader, Config.CapacitySlot) === wantCapacity
            && (Atomics.load(existingHeader, Config.AuditSlot) === 1) === wantAudit) {
            return existing;
          }
          if (existingHeader !== null) {
            Atomics.store(existingHeader, Config.EnabledSlot, 0);
          }
        }
        const pageBytes = pageBytesFor(wantCapacity);
        const buffer = new SharedArrayBuffer(pageBytes);
        const header = headerBytesValid(buffer);
        if (header === null || !bindValidated(buffer, header, wantCapacity, wantAudit)) {
          throw new Error("[ZerOS.Hardware.Diagnostics.TracePage] 诊断页长度不对");
        }
        const clock = origin;
        if (clock === null || words === null) {
          throw new Error("[ZerOS.Hardware.Diagnostics.TracePage] 诊断页没有建立");
        }
        header.fill(0);
        Atomics.store(header, Config.CapacitySlot, wantCapacity);
        Atomics.store(header, Config.CapacityMaxSlot, chooseCapacity({ memoryBytes: Config.MaxWindowBytes * 16 }));
        Atomics.store(header, Config.PageBytesSlot, pageBytes);
        Atomics.store(header, Config.AuditSlot, wantAudit ? 1 : 0);
        Atomics.store(header, Config.VersionSlot, Config.Version);
        Atomics.store(header, Config.MagicSlot, Config.Magic);
        clock[0] = performance.timeOrigin + performance.now();
        Atomics.store(header, Config.EnabledSlot, want);
        return buffer;
      }

      /** 主板或 CPU 线程挂上页面线程交来的那一块。 */
      export function attachTracePage(buffer: SharedArrayBuffer): void {
        if (!bind(buffer)) {
          return;
        }
        const header = words;
        if (header === null) {
          return;
        }
        /* 页版本不同说明写入方和读取方的记录布局不一致；宁可不挂，也不按错偏移读。 */
        const mode = Atomics.load(header, Config.EnabledSlot);
        if (mode !== 1 && mode !== 2) {
          detachTracePage();
        }
      }

      /** 页面关闭时调用。已经挂上的线程看到启用位变 0 后不再写。 */
      export function closeTracePage(): void {
        detachTracePage();
      }

      /** 任一持有方摘下这一页。 */
      export function detachTracePage(): void {
        const header = words;
        if (header !== null) {
          Atomics.store(header, Config.EnabledSlot, 0);
        }
        owned = null;
        words = null;
        seqs = null;
        origin = null;
        data = null;
      }

      /** 交给别的线程的那一块。没有开页时是 null。 */
      export function traceBuffer(): SharedArrayBuffer | null {
        return owned;
      }

      /** 当前挂上的页容量。 */
      export function traceCapacity(): number {
        return capacity;
      }

      /** 当前挂上的页字节数。 */
      export function tracePageBytes(): number {
        return Config.HeaderBytes + capacity * Config.RecordBytes;
      }

      /** 当前页是否按审计模式保留旧记录。 */
      export function traceAuditMode(): boolean {
        return auditMode;
      }

      /** 当前会话的微秒时间。页没建立或尚未校时时是 0。 */
      export function traceNow(): number {
        const clock = origin;
        if (clock === null) {
          return 0;
        }
        return Math.max(0, Math.floor((performance.timeOrigin + performance.now() - (clock[0] ?? 0)) * 1000));
      }

      /** 这一份视图是否在收记录。 */
      export function traceEnabled(): boolean {
        const header = words;
        return header !== null && Atomics.load(header, Config.EnabledSlot) === 1;
      }

      /** 已经被覆盖掉或拒绝掉的记录总数（兼容旧字段）。 */
      export function traceDropped(): number {
        const header = words;
        if (header === null) {
          return 0;
        }
        return Atomics.load(header, Config.DroppedSlot);
      }

      /** 已经被环覆盖掉的旧记录数。 */
      export function traceOverwritten(): number {
        const header = words;
        if (header === null) {
          return 0;
        }
        return Atomics.load(header, Config.OverwrittenSlot);
      }

      /** 审计满页后被拒绝的新样本数。 */
      export function traceRejected(): number {
        const header = words;
        if (header === null) {
          return 0;
        }
        return Atomics.load(header, Config.RejectedSlot);
      }

      /** 还没有回复的 svc 条数。命令是否跑完，先看这个。 */
      export function tracePending(): number {
        const header = words;
        if (header === null) {
          return 0;
        }
        return Atomics.load(header, Config.PendingSlot);
      }

      export interface TraceStatus {
        readonly Records: number;
        readonly Pending: number;
        readonly Dropped: number;
        readonly Overwritten: number;
        readonly Rejected: number;
        readonly Written: number;
        readonly Capacity: number;
        readonly PageBytes: number;
        readonly Audit: boolean;
        readonly Prompts: number;
        readonly Status: number;
      }

      export interface TraceMem {
        readonly Count: number;
        readonly Total: number;
        readonly Max: number;
        readonly Cores: readonly {
          readonly Core: number;
          readonly Count: number;
          readonly Total: number;
          readonly Max: number;
        }[];
        readonly Services: readonly {
          readonly Service: number;
          readonly Count: number;
          readonly Total: number;
          readonly Max: number;
        }[];
      }

      /** 轻量状态。轮询用，不生成报告。 */
      export function traceStatus(): TraceStatus {
        const header = words;
        if (header === null) {
          return {
            Records: 0,
            Pending: 0,
            Dropped: 0,
            Overwritten: 0,
            Rejected: 0,
            Written: 0,
            Capacity: 0,
            PageBytes: 0,
            Audit: false,
            Prompts: 0,
            Status: 0,
          };
        }
        const head = Atomics.load(header, Config.HeadSlot);
        return {
          Records: Math.min(Math.max(head, 0), capacity),
          Pending: Atomics.load(header, Config.PendingSlot),
          Dropped: Atomics.load(header, Config.DroppedSlot),
          Overwritten: Atomics.load(header, Config.OverwrittenSlot),
          Rejected: Atomics.load(header, Config.RejectedSlot),
          Written: Atomics.load(header, Config.WrittenSlot),
          Capacity: capacity,
          PageBytes: Config.HeaderBytes + capacity * Config.RecordBytes,
          Audit: auditMode,
          Prompts: Atomics.load(header, Config.PromptSlot),
          Status: Atomics.load(header, Config.StatusSlot),
        };
      }

      /* ------------------------------------------------------------------ */
      /* 3. 写                                                               */
      /* ------------------------------------------------------------------ */

      /**
       * 写一条记录。
       * span 为 0 表示不是 span；parent 为 0 表示没有父。
       * request 是完整 64 位请求号，0 表示没有请求号。
       */
      function writeRecord(
        op: number,
        layer: number,
        core: number,
        span: number,
        parent: number,
        a0: TraceValue,
        a1: TraceValue,
        request: TraceValue,
      ): void {
        const header = words;
        if (header === null) {
          return;
        }
        const mode = Atomics.load(header, Config.EnabledSlot);
        if (mode === 2) {
          if (op === PromptOp) {
            Atomics.store(header, Config.StatusSlot, Number(a0));
            Atomics.add(header, Config.PromptSlot, 1);
          }
          return;
        }
        if (mode !== 1) {
          return;
        }
        const marks = seqs;
        const view = data;
        const clock = origin;
        if (marks === null || view === null || clock === null) {
          return;
        }
        if (op === SvcOp && a0 !== ExitService) {
          Atomics.add(header, Config.PendingSlot, 1);
        } else if (op === SvcReplyOp && Atomics.load(header, Config.PendingSlot) > 0) {
          Atomics.sub(header, Config.PendingSlot, 1);
        }
        if (op === PromptOp) {
          Atomics.store(header, Config.StatusSlot, Number(a0));
          Atomics.add(header, Config.PromptSlot, 1);
        }
        let writtenIndex: number;
        const cap = capacity;
        if (auditMode) {
          for (;;) {
            const current = Atomics.load(header, Config.HeadSlot);
            if (current >= cap) {
              Atomics.add(header, Config.RejectedSlot, 1);
              Atomics.add(header, Config.DroppedSlot, 1);
              return;
            }
            const previous = Atomics.compareExchange(header, Config.HeadSlot, current, current + 1);
            if (previous === current) {
              writtenIndex = current;
              break;
            }
          }
        } else {
          writtenIndex = Atomics.add(header, Config.HeadSlot, 1);
          if (writtenIndex >= cap) {
            Atomics.add(header, Config.OverwrittenSlot, 1);
            Atomics.add(header, Config.DroppedSlot, 1);
          }
        }
        Atomics.add(header, Config.WrittenSlot, 1);
        const slot = writtenIndex % cap;
        const seq = Atomics.add(header, Config.SeqSlot, 1) + 1;
        const base = slot * Config.RecordBytes;
        Atomics.store(marks, slot * RecordInts, 0);
        const at = Math.max(0, Math.floor((performance.timeOrigin + performance.now() - (clock[0] ?? 0)) * 1000));
        const [a0Low, a0High] = splitPayload(a0);
        const [a1Low, a1High] = splitPayload(a1);
        view.setUint8(base + 4, op & 0xff);
        view.setUint8(base + 5, layer & 0xff);
        /* 核号 0–255；宿主事件是 -1。用有符号 16 位，读回不变成 65535。 */
        view.setInt16(base + 6, core, true);
        /* 48 字节记录：At 8..15，A0/A1 低 32 位 16..23，Span/Parent 24..31，
           A0/A1 高 32 位 32..39，完整 64 位请求号 40..47。 */
        view.setBigUint64(base + 8, BigInt(at), true);
        view.setInt32(base + 16, a0Low, true);
        view.setInt32(base + 20, a1Low, true);
        view.setUint32(base + 24, span >>> 0, true);
        view.setUint32(base + 28, parent >>> 0, true);
        view.setInt32(base + 32, a0High, true);
        view.setInt32(base + 36, a1High, true);
        view.setBigUint64(base + 40, payloadBits(request), true);
        Atomics.store(marks, slot * RecordInts, seq);
      }

      /** 只更新提示符计数和退出码；快速系统调用不经过完整记录时也要调用。 */
      export function tracePromptStatus(code: number): void {
        const header = words;
        if (header === null) {
          return;
        }
        const mode = Atomics.load(header, Config.EnabledSlot);
        if (mode !== 1 && mode !== 2) {
          return;
        }
        Atomics.store(header, Config.StatusSlot, code);
        Atomics.add(header, Config.PromptSlot, 1);
      }

      /**
       * 写一条时刻记录。
       * core 用 -1 表示宿主；a0、a1 的语义由事件码决定；request 是完整 64 位请求号。
       */
      export function traceInstant(
        op: number,
        layer: number,
        core: number,
        a0: TraceValue,
        a1: TraceValue,
        request: TraceValue = 0,
      ): void {
        writeRecord(op, layer, core, 0, 0, a0, a1, request);
      }

      /** 开一个 span，返回它的编号。parent 为 0 表示没有父。 */
      export function traceSpanBegin(
        op: number,
        layer: number,
        core: number,
        parent: number,
        a0: TraceValue,
        a1: TraceValue,
        request: TraceValue = 0,
      ): number {
        const header = words;
        if (header === null || Atomics.load(header, Config.EnabledSlot) !== 1) {
          return 0;
        }
        const span = Atomics.add(header, Config.SpanSlot, 1) + 1;
        writeRecord(op, layer, core, span, parent, a0, a1, request);
        return span;
      }

      /** 关一个 span。span 由 traceSpanBegin 交回。 */
      export function traceSpanEnd(
        op: number,
        layer: number,
        core: number,
        span: number,
        a0: TraceValue,
        a1: TraceValue,
        request: TraceValue = 0,
      ): void {
        writeRecord(op, layer, core, span, 0, a0, a1, request);
      }

      /** 写一条挂在某个 span 上、但不占新编号的事件。 */
      export function traceSpanEvent(
        op: number,
        layer: number,
        core: number,
        span: number,
        parent: number,
        a0: TraceValue,
        a1: TraceValue,
        request: TraceValue = 0,
      ): void {
        writeRecord(op, layer, core, span, parent, a0, a1, request);
      }

      /* ------------------------------------------------------------------ */
      /* 4. 读                                                               */
      /* ------------------------------------------------------------------ */

      /** 按时间顺序交回这一页里还在的记录。写到一半的格子丢掉。 */
      export function readTrace(): readonly TraceEntry[] {
        const header = words;
        const marks = seqs;
        const view = data;
        if (header === null || marks === null || view === null) {
          return [];
        }
        const head = Atomics.load(header, Config.HeadSlot);
        const count = Math.min(Math.max(head, 0), capacity);
        const start = head - count;
        const out: TraceEntry[] = [];
        for (let index = start; index < head; index += 1) {
          const slot = ((index % capacity) + capacity) % capacity;
          const before = Atomics.load(marks, slot * RecordInts);
          if (before === 0) {
            continue;
          }
          const base = slot * Config.RecordBytes;
          const entry: TraceEntry = {
            Op: view.getUint8(base + 4),
            Layer: view.getUint8(base + 5),
            Core: view.getInt16(base + 6, true),
            At: Number(view.getBigUint64(base + 8, true)),
            A0: view.getInt32(base + 16, true),
            A1: view.getInt32(base + 20, true),
            A0High: view.getInt32(base + 32, true),
            A1High: view.getInt32(base + 36, true),
            Req: view.getInt32(base + 40, true),
            ReqHigh: view.getInt32(base + 44, true),
            Span: view.getUint32(base + 24, true),
            Parent: view.getUint32(base + 28, true),
          };
          if (Atomics.load(marks, slot * RecordInts) !== before) {
            continue;
          }
          out.push(entry);
        }
        out.sort((left, right): number => left.At - right.At);
        return out;
      }

      function raiseMax(slot: number, value: number): void {
        const header = words;
        if (header === null) {
          return;
        }
        let current = Atomics.load(header, slot);
        while (value > current) {
          const previous = Atomics.compareExchange(header, slot, current, value);
          if (previous === current) {
            break;
          }
          current = previous;
        }
      }

      /** 累加访存批次的计数、总耗时和最大批。按核也留一份。不占记录环。 */
      export function traceMem(core: number, count: number, total: number, max: number): void {
        const header = words;
        if (header === null || count <= 0 || Atomics.load(header, Config.EnabledSlot) !== 1) {
          return;
        }
        Atomics.add(header, Config.MemCountSlot, count);
        Atomics.add(header, Config.MemTotalSlot, total);
        raiseMax(Config.MemMaxSlot, max);
        if (Number.isInteger(core) && core >= 0 && core < Config.MemCoreSlots) {
          Atomics.add(header, Config.MemCoreCountSlot + core, count);
          Atomics.add(header, Config.MemCoreTotalSlot + core, total);
          raiseMax(Config.MemCoreMaxSlot + core, max);
        }
      }

      /**
       * 把一段访存批次记到服务名下。
       * 服务边界由 CPU 运行时给出；这里只做累加，不判断归属。
       */
      export function traceServiceMem(service: number, count: number, total: number, max: number): void {
        const header = words;
        if (header === null || count <= 0 || Atomics.load(header, Config.EnabledSlot) !== 1) {
          return;
        }
        if (Number.isInteger(service) && service > 0 && service < Config.MemServiceSlots) {
          Atomics.add(header, Config.MemServiceCountSlot + service, count);
          Atomics.add(header, Config.MemServiceTotalSlot + service, total);
          raiseMax(Config.MemServiceMaxSlot + service, max);
        }
      }

      /** 访存批次的汇总。报告用，不参与 span 配对。 */
      export function traceMemStatus(): TraceMem {
        const header = words;
        if (header === null) {
          return { Count: 0, Total: 0, Max: 0, Cores: [], Services: [] };
        }
        const cores: { Core: number; Count: number; Total: number; Max: number }[] = [];
        for (let core = 0; core < Config.MemCoreSlots; core += 1) {
          const count = Atomics.load(header, Config.MemCoreCountSlot + core);
          if (count > 0) {
            cores.push({
              Core: core,
              Count: count,
              Total: Atomics.load(header, Config.MemCoreTotalSlot + core),
              Max: Atomics.load(header, Config.MemCoreMaxSlot + core),
            });
          }
        }
        const services: { Service: number; Count: number; Total: number; Max: number }[] = [];
        for (let service = 1; service < Config.MemServiceSlots; service += 1) {
          const count = Atomics.load(header, Config.MemServiceCountSlot + service);
          if (count > 0) {
            services.push({
              Service: service,
              Count: count,
              Total: Atomics.load(header, Config.MemServiceTotalSlot + service),
              Max: Atomics.load(header, Config.MemServiceMaxSlot + service),
            });
          }
        }
        return {
          Count: Atomics.load(header, Config.MemCountSlot),
          Total: Atomics.load(header, Config.MemTotalSlot),
          Max: Atomics.load(header, Config.MemMaxSlot),
          Cores: cores,
          Services: services,
        };
      }

      /** 清空读指针和所有格子。只在没有写入方时调用。 */
      export function clearTrace(): void {
        const header = words;
        const marks = seqs;
        if (header === null || marks === null) {
          return;
        }
        Atomics.store(header, Config.HeadSlot, 0);
        Atomics.store(header, Config.DroppedSlot, 0);
        Atomics.store(header, Config.OverwrittenSlot, 0);
        Atomics.store(header, Config.RejectedSlot, 0);
        Atomics.store(header, Config.WrittenSlot, 0);
        Atomics.store(header, Config.PendingSlot, 0);
        Atomics.store(header, Config.PromptSlot, 0);
        Atomics.store(header, Config.StatusSlot, 0);
        Atomics.store(header, Config.SpanSlot, 0);
        Atomics.store(header, Config.MemCountSlot, 0);
        Atomics.store(header, Config.MemTotalSlot, 0);
        Atomics.store(header, Config.MemMaxSlot, 0);
        for (let core = 0; core < Config.MemCoreSlots; core += 1) {
          Atomics.store(header, Config.MemCoreCountSlot + core, 0);
          Atomics.store(header, Config.MemCoreTotalSlot + core, 0);
          Atomics.store(header, Config.MemCoreMaxSlot + core, 0);
        }
        for (let service = 0; service < Config.MemServiceSlots; service += 1) {
          Atomics.store(header, Config.MemServiceCountSlot + service, 0);
          Atomics.store(header, Config.MemServiceTotalSlot + service, 0);
          Atomics.store(header, Config.MemServiceMaxSlot + service, 0);
        }
        marks.fill(0);
      }
    }
  }
}
