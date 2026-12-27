/**
 * PerfProbe 独立页。页面线程开页，主板线程与 CPU/核心线程挂同一块 SAB。
 *
 * 默认关闭；关闭时不分配、不读时钟、不写记录。
 * 记录写入不加锁，靠 seq 的两次一致读防止读到半条。
 * v2 记录保存完整 64 位请求号与三个宽字段；容量可按内存预算伸缩。
 * 环模式满页覆盖最旧并记 Overwritten/Dropped；审计模式满页拒绝新样本并记 Rejected/Dropped。
 * A0 计时点共享页线程单调纪元；每个 Worker 挂页时通过共享槽做 ping-pong 标定，
 * 记录偏移与单程误差上界，所有记录统一到同一单调时间轴。
 */
import { ZerOS as ConfigRoot } from "../Config/PerfProbeConfig";
import { ZerOS as EntryRoot } from "../Structure/PerfProbeEntry";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Diagnostics {
      const Config = ConfigRoot.Hardware.Diagnostics.PerfProbeConfig;
      const chooseCapacity = ConfigRoot.Hardware.Diagnostics.choosePerfProbeCapacity;
      const pageBytesFor = ConfigRoot.Hardware.Diagnostics.perfProbePageBytes;
      export const perfProbeCapacityForMemory = ConfigRoot.Hardware.Diagnostics.perfProbeCapacityForMemory;
      export const choosePerfProbeCapacity = chooseCapacity;
      type PerfProbeCapacityOptions = ConfigRoot.Hardware.Diagnostics.PerfProbeCapacityOptions;
      type PerfProbeRecord = EntryRoot.Hardware.Diagnostics.PerfProbeRecord;
      type PerfProbeSnapshot = EntryRoot.Hardware.Diagnostics.PerfProbeSnapshot;
      type PerfProbeWide = EntryRoot.Hardware.Diagnostics.PerfProbeWide;
      const KindName = EntryRoot.Hardware.Diagnostics.PerfProbeName;
      const PerfProbeKind = EntryRoot.Hardware.Diagnostics.PerfProbeKind;
      type WideInput = number | bigint | string;

      export interface PerfProbeOpenOptions extends PerfProbeCapacityOptions {
        readonly audit?: boolean;
      }

      export interface PerfProbeClockState {
        readonly Owner: boolean;
        readonly Calibrated: boolean;
        readonly OffsetMicros: number;
        readonly ErrorMicros: number;
      }

      let owned: SharedArrayBuffer | null = null;
      let header: Int32Array | null = null;
      let ints: Int32Array | null = null;
      let data: DataView | null = null;
      let origin: Float64Array | null = null;
      let headerDoubles: Float64Array | null = null;
      let capacity: number = Config.Capacity;
      let auditMode = false;
      let owner = false;
      let clockOffsetMs = 0;
      let clockErrorMs = 0;
      let clockCalibrated = false;
      let calibrationPending = false;
      /* 单程误差超过 50 ms 的样本说明 Worker 或页线程被长任务挡住；丢弃并重试，不污染统一纪元。 */
      const MaxCalibrationErrorMs = 50;

      function toBigInt(value: WideInput): bigint {
        if (typeof value === "bigint") {
          return value;
        }
        if (typeof value === "string") {
          try {
            return BigInt(value);
          } catch {
            return 0n;
          }
        }
        if (!Number.isFinite(value)) {
          return 0n;
        }
        return BigInt(Math.trunc(value));
      }

      function wideBits(value: WideInput): bigint {
        return BigInt.asUintN(64, toBigInt(value));
      }

      function wideOutput(bits: bigint): PerfProbeWide {
        const signed = BigInt.asIntN(64, bits);
        if (signed >= BigInt(Number.MIN_SAFE_INTEGER) && signed <= BigInt(Number.MAX_SAFE_INTEGER)) {
          return Number(signed);
        }
        return signed.toString(10);
      }

      function hexOf(bits: bigint): string {
        return `0x${BigInt.asUintN(64, bits).toString(16)}`;
      }

      function toIdNumber(value: WideInput): number {
        const raw = typeof value === "bigint" ? Number(value) : typeof value === "string" ? Number(value) : value;
        return Number.isFinite(raw) ? raw : 0;
      }

      function headerOf(buffer: SharedArrayBuffer): Int32Array | null {
        if (buffer.byteLength < Config.HeaderBytes) return null;
        try {
          return new Int32Array(buffer, 0, Config.HeaderBytes / 4);
        } catch {
          return null;
        }
      }

      function bindValidated(buffer: SharedArrayBuffer, words: Int32Array, pageCapacity: number, audit: boolean): boolean {
        if (!Number.isInteger(pageCapacity) || pageCapacity < Config.MinCapacity || pageCapacity > Config.MaxCapacity) {
          return false;
        }
        if (buffer.byteLength !== pageBytesFor(pageCapacity)) {
          return false;
        }
        try {
          ints = new Int32Array(buffer);
          data = new DataView(buffer);
          origin = new Float64Array(buffer, Config.OriginOffset, 1);
          headerDoubles = new Float64Array(buffer, 0, Config.HeaderBytes / 8);
        } catch {
          return false;
        }
        owned = buffer;
        header = words;
        capacity = pageCapacity;
        auditMode = audit;
        return true;
      }

      function bind(buffer: SharedArrayBuffer): boolean {
        const words = headerOf(buffer);
        if (words === null) return false;
        if (Atomics.load(words, Config.VersionSlot) !== Config.Version) return false;
        if (Atomics.load(words, Config.MagicSlot) !== Config.Magic) return false;
        const pageCapacity = Atomics.load(words, Config.CapacitySlot);
        if (Atomics.load(words, Config.PageBytesSlot) !== buffer.byteLength) return false;
        const audit = Atomics.load(words, Config.AuditSlot) === 1;
        return bindValidated(buffer, words, pageCapacity, audit);
      }

      function doubleAt(byteOffset: number): number {
        const doubles = headerDoubles;
        if (doubles === null) return 0;
        const value = doubles[byteOffset / 8];
        return typeof value === "number" && Number.isFinite(value) ? value : 0;
      }

      function writeDouble(byteOffset: number, value: number): void {
        const doubles = headerDoubles;
        if (doubles === null || !Number.isFinite(value)) return;
        doubles[byteOffset / 8] = value;
      }

      function writeOwnerEpoch(epochMs: number, wallMs: number): void {
        writeDouble(Config.OwnerTimeOriginOffset, performance.timeOrigin);
        writeDouble(Config.OwnerEpochOffset, epochMs);
        const clock = origin;
        if (clock !== null) {
          clock[0] = wallMs;
        }
      }

      function requestCalibration(): void {
        const words = header;
        const doubles = headerDoubles;
        if (words === null || doubles === null || owner) return;
        if (Atomics.load(words, Config.EnabledSlot) !== 1) return;
        if (Atomics.load(words, Config.CalibrationLockSlot) !== 0) return;
        if (Atomics.compareExchange(words, Config.CalibrationLockSlot, 0, 1) !== 0) return;
        const next = (Atomics.load(words, Config.CalibrationRequestSeqSlot) + 1) | 0;
        const seq = next === 0 ? 1 : next;
        doubles[Config.CalibrationT0Offset / 8] = performance.now();
        Atomics.store(words, Config.CalibrationRequestSeqSlot, seq);
        calibrationPending = true;
      }

      function pollCalibration(): void {
        const words = header;
        const doubles = headerDoubles;
        if (words === null || doubles === null || owner) return;
        if (!calibrationPending) {
          requestCalibration();
          return;
        }
        const request = Atomics.load(words, Config.CalibrationRequestSeqSlot);
        const reply = Atomics.load(words, Config.CalibrationReplySeqSlot);
        if (request === 0) {
          calibrationPending = false;
          requestCalibration();
          return;
        }
        if (reply !== request) return;
        const t0 = doubles[Config.CalibrationT0Offset / 8] ?? 0;
        const t1 = doubles[Config.CalibrationT1Offset / 8] ?? 0;
        const t2 = doubles[Config.CalibrationT2Offset / 8] ?? 0;
        const t3 = performance.now();
        Atomics.store(words, Config.CalibrationLockSlot, 0);
        calibrationPending = false;
        if (!Number.isFinite(t0) || !Number.isFinite(t1) || !Number.isFinite(t2) || !Number.isFinite(t3)) {
          return;
        }
        const offset = ((t1 - t0) + (t2 - t3)) / 2;
        if (!Number.isFinite(offset)) return;
        const error = Math.max(0, ((t3 - t0) - (t2 - t1)) / 2);
        if (!Number.isFinite(error) || error > MaxCalibrationErrorMs) {
          return;
        }
        clockOffsetMs = offset;
        clockErrorMs = error;
        clockCalibrated = true;
        const micros = Math.max(0, Math.round(clockErrorMs * 1000));
        const offsetMicros = Math.round(clockOffsetMs * 1000);
        doubles[Config.ClockLastOffsetOffset / 8] = offsetMicros;
        doubles[Config.ClockLastErrorOffset / 8] = micros;
        const previousMax = doubles[Config.ClockMaxErrorOffset / 8] ?? 0;
        if (micros > previousMax) {
          doubles[Config.ClockMaxErrorOffset / 8] = micros;
        }
        Atomics.add(words, Config.CalibrationSamplesSlot, 1);
      }

      export function openPerfProbePage(mode: number = Config.ModeEvent, options: PerfProbeOpenOptions = {}): SharedArrayBuffer {
        const normalizedMode = mode === Config.ModeCounter ? Config.ModeCounter : Config.ModeEvent;
        const wantAudit = options.audit === true;
        const wantCapacity = chooseCapacity(options);
        if (owned !== null && header !== null) {
          if (Atomics.load(header, Config.EnabledSlot) === 1
            && Atomics.load(header, Config.ModeSlot) === normalizedMode
            && Atomics.load(header, Config.CapacitySlot) === wantCapacity
            && (Atomics.load(header, Config.AuditSlot) === 1) === wantAudit) {
            owner = true;
            return owned;
          }
          Atomics.store(header, Config.EnabledSlot, 0);
        }
        const buffer = new SharedArrayBuffer(pageBytesFor(wantCapacity));
        const words = headerOf(buffer);
        if (words === null || !bindValidated(buffer, words, wantCapacity, wantAudit)) {
          throw new Error("[ZerOS.Hardware.Diagnostics.PerfProbePage] 探针页长度不对");
        }
        const clock = origin;
        const doubles = headerDoubles;
        if (clock === null || doubles === null) {
          throw new Error("[ZerOS.Hardware.Diagnostics.PerfProbePage] 探针页没有建立");
        }
        words.fill(0);
        Atomics.store(words, Config.CapacitySlot, wantCapacity);
        Atomics.store(words, Config.PageBytesSlot, buffer.byteLength);
        Atomics.store(words, Config.AuditSlot, wantAudit ? 1 : 0);
        Atomics.store(words, Config.VersionSlot, Config.Version);
        Atomics.store(words, Config.MagicSlot, Config.Magic);
        Atomics.store(words, Config.ModeSlot, normalizedMode);
        const now = performance.now();
        writeOwnerEpoch(now, performance.timeOrigin + now);
        owner = true;
        clockOffsetMs = 0;
        clockErrorMs = 0;
        clockCalibrated = true;
        calibrationPending = false;
        Atomics.store(words, Config.EnabledSlot, 1);
        return buffer;
      }

      export function attachPerfProbePage(buffer: SharedArrayBuffer | null): void {
        if (buffer === null) {
          detachPerfProbePage();
          return;
        }
        if (!bind(buffer)) return;
        const words = header;
        const doubles = headerDoubles;
        if (words === null || doubles === null) return;
        const mode = Atomics.load(words, Config.ModeSlot);
        if (mode !== Config.ModeEvent && mode !== Config.ModeCounter) {
          detachPerfProbePage();
          return;
        }
        owner = false;
        const ownerTimeOrigin = doubles[Config.OwnerTimeOriginOffset / 8] ?? 0;
        clockOffsetMs = Number.isFinite(ownerTimeOrigin) && ownerTimeOrigin > 0
          ? performance.timeOrigin - ownerTimeOrigin
          : 0;
        clockErrorMs = 0;
        clockCalibrated = false;
        calibrationPending = false;
        Atomics.store(words, Config.EnabledSlot, 1);
        requestCalibration();
      }

      export function closePerfProbePage(): void {
        detachPerfProbePage();
      }

      export function detachPerfProbePage(): void {
        const words = header;
        if (words !== null) Atomics.store(words, Config.EnabledSlot, 0);
        owned = null;
        header = null;
        ints = null;
        data = null;
        origin = null;
        headerDoubles = null;
        owner = false;
        clockOffsetMs = 0;
        clockErrorMs = 0;
        clockCalibrated = false;
        calibrationPending = false;
      }

      /** 把一段标定应答写回共享槽；仅页线程调用。 */
      export function servicePerfProbeCalibration(): void {
        if (!owner) return;
        const words = header;
        const doubles = headerDoubles;
        if (words === null || doubles === null) return;
        if (Atomics.load(words, Config.EnabledSlot) !== 1) return;
        if (Atomics.load(words, Config.CalibrationLockSlot) !== 1) return;
        const request = Atomics.load(words, Config.CalibrationRequestSeqSlot);
        if (request === 0 || Atomics.load(words, Config.CalibrationReplySeqSlot) === request) return;
        const t1 = performance.now();
        doubles[Config.CalibrationT1Offset / 8] = t1;
        doubles[Config.CalibrationT2Offset / 8] = performance.now();
        Atomics.store(words, Config.CalibrationReplySeqSlot, request);
      }

      export function perfProbeBuffer(): SharedArrayBuffer | null {
        return owned;
      }

      export function perfProbeClockState(): PerfProbeClockState {
        if (!owner && !clockCalibrated) {
          pollCalibration();
        }
        return {
          Owner: owner,
          Calibrated: clockCalibrated,
          OffsetMicros: Math.round(clockOffsetMs * 1000),
          ErrorMicros: Math.round(clockErrorMs * 1000),
        };
      }

      export function perfProbeEnabled(): boolean {
        const words = header;
        return words !== null && Atomics.load(words, Config.EnabledSlot) === 1;
      }

      export function perfProbeCapacity(): number {
        return capacity;
      }

      function nowMicros(): number {
        const doubles = headerDoubles;
        if (doubles === null) return 0;
        const epoch = doubles[Config.OwnerEpochOffset / 8] ?? 0;
        if (!Number.isFinite(epoch)) return 0;
        const elapsed = performance.now() + clockOffsetMs - epoch;
        return Math.max(0, Math.floor(elapsed * 1000));
      }

      /** 当前线程在统一单调纪元上的微秒时间；未挂页时为 0。 */
      export function perfNowMicros(): number {
        if (!perfProbeEnabled()) return 0;
        return nowMicros();
      }

      /** 写一条探针记录。默认关闭时立即返回，不读时钟。 */
      export function perfMark(
        kind: number,
        id: WideInput = 0,
        a: WideInput = 0,
        b: WideInput = 0,
        c: WideInput = 0,
        core = -1,
        request: WideInput = 0,
      ): void {
        const words = header;
        const view = data;
        const seqs = ints;
        const clock = origin;
        if (words === null || view === null || seqs === null || clock === null) return;
        if (Atomics.load(words, Config.EnabledSlot) !== 1) return;
        if (Atomics.load(words, Config.ModeSlot) !== Config.ModeEvent) return;
        if (!owner && !clockCalibrated) {
          pollCalibration();
        }
        let writtenIndex: number;
        if (auditMode) {
          for (;;) {
            const current = Atomics.load(words, Config.HeadSlot);
            if (current >= capacity) {
              Atomics.add(words, Config.RejectedSlot, 1);
              Atomics.add(words, Config.DroppedSlot, 1);
              return;
            }
            const previous = Atomics.compareExchange(words, Config.HeadSlot, current, current + 1);
            if (previous === current) {
              writtenIndex = current;
              break;
            }
          }
        } else {
          writtenIndex = Atomics.add(words, Config.HeadSlot, 1);
          if (writtenIndex >= capacity) {
            Atomics.add(words, Config.OverwrittenSlot, 1);
            Atomics.add(words, Config.DroppedSlot, 1);
          }
        }
        Atomics.add(words, Config.WrittenSlot, 1);
        const at = nowMicros();
        const slot = writtenIndex % capacity;
        const base = Config.HeaderBytes + slot * Config.RecordBytes;
        const seqIndex = base / 4;
        Atomics.store(seqs, seqIndex, 0);
        view.setUint16(base + 4, kind & 0xffff, true);
        view.setInt16(base + 6, core, true);
        view.setFloat64(base + 8, at, true);
        view.setFloat64(base + 16, toIdNumber(id), true);
        view.setBigUint64(base + 24, wideBits(request), true);
        view.setBigUint64(base + 32, wideBits(a), true);
        view.setBigUint64(base + 40, wideBits(b), true);
        view.setBigUint64(base + 48, wideBits(c), true);
        view.setBigUint64(base + 56, 0n, true);
        Atomics.store(seqs, seqIndex, writtenIndex + 1);
      }

      /** 记录提示符已进入显存/输出队列，等待实际呈现。 */
      export function perfProbeNotePrompt(id: number, _code: number): void {
        const words = header;
        const doubles = headerDoubles;
        if (words === null || doubles === null) return;
        if (Atomics.load(words, Config.EnabledSlot) !== 1) return;
        doubles[Config.PromptPendingAtOffset / 8] = nowMicros();
        doubles[Config.PromptPendingIdOffset / 8] = id;
        Atomics.store(words, Config.PromptPendingSlot, 1);
      }

      /** 页面/无头呈现回调在提示符帧真正提交后调用；消费待呈现提示符。 */
      export function notePerfPromptPresented(): void {
        const words = header;
        const doubles = headerDoubles;
        if (words === null || doubles === null) return;
        if (Atomics.load(words, Config.EnabledSlot) !== 1) return;
        if (Atomics.exchange(words, Config.PromptPendingSlot, 0) !== 1) return;
        const id = doubles[Config.PromptPendingIdOffset / 8] ?? 0;
        const stagedAt = doubles[Config.PromptPendingAtOffset / 8] ?? 0;
        const latency = Math.max(0, nowMicros() - stagedAt);
        perfMark(PerfProbeKind.PromptPresent, id, latency, 0, 0, -1);
        perfCounter(PerfProbeKind.PromptPresent);
      }

      let lastInputId = 0;
      let lastInputAt = 0;

      /** 页面线程记下最近一次输入关联号，供下一帧使用；不参与 guest 状态。 */
      export function noteProbeInput(id: number): void {
        lastInputId = id;
        lastInputAt = performance.now();
      }

      /** 返回最近一次输入的关联号；超过 maxAgeMs 时返回 0。 */
      export function currentProbeInput(maxAgeMs = 2000): number {
        if (lastInputId === 0) return 0;
        return performance.now() - lastInputAt <= maxAgeMs ? lastInputId : 0;
      }

      export function perfCounter(kind: number, delta = 1): void {
        const words = header;
        if (words === null || kind < 0 || kind >= Config.CounterSlots) return;
        if (Atomics.load(words, Config.EnabledSlot) !== 1) return;
        if (!owner && !clockCalibrated) {
          pollCalibration();
        }
        Atomics.add(words, Config.CounterOffset / 4 + kind, Math.trunc(delta) | 0);
      }

      /** 即使模式是 event 也直接累加计数，供调试计数器和缓存命中统计使用。 */
      export function perfCounterAlways(kind: number, delta = 1): void {
        const words = header;
        if (words === null || kind < 0 || kind >= Config.CounterSlots) return;
        if (Atomics.load(words, Config.EnabledSlot) !== 1) return;
        if (!owner && !clockCalibrated) {
          pollCalibration();
        }
        Atomics.add(words, Config.CounterOffset / 4 + kind, Math.trunc(delta) | 0);
      }

      function readEntry(slot: number): PerfProbeRecord | null {
        const view = data;
        const seqs = ints;
        if (view === null || seqs === null) return null;
        const base = Config.HeaderBytes + slot * Config.RecordBytes;
        const seqIndex = base / 4;
        const first = Atomics.load(seqs, seqIndex);
        if (first === 0) return null;
        const kind = view.getUint16(base + 4, true);
        const core = view.getInt16(base + 6, true);
        const at = view.getFloat64(base + 8, true);
        const id = view.getFloat64(base + 16, true);
        const requestBits = view.getBigUint64(base + 24, true);
        const aBits = view.getBigUint64(base + 32, true);
        const bBits = view.getBigUint64(base + 40, true);
        const cBits = view.getBigUint64(base + 48, true);
        if (Atomics.load(seqs, seqIndex) !== first) return null;
        return {
          Seq: first,
          Kind: kind,
          KindName: KindName[kind] ?? `kind-${String(kind)}`,
          Core: core,
          At: at,
          Id: id,
          Request: wideOutput(requestBits),
          RequestHex: hexOf(requestBits),
          A: wideOutput(aBits),
          B: wideOutput(bBits),
          C: wideOutput(cBits),
          AHex: hexOf(aBits),
          BHex: hexOf(bBits),
          CHex: hexOf(cBits),
        };
      }

      function clockCalibrationSnapshot(): {
        readonly Samples: number;
        readonly LastOffsetMicros: number;
        readonly LastErrorMicros: number;
        readonly MaxErrorMicros: number;
        readonly OwnerTimeOriginMs: number;
        readonly OwnerEpochMs: number;
      } {
        const words = header;
        return {
          Samples: words === null ? 0 : Atomics.load(words, Config.CalibrationSamplesSlot),
          LastOffsetMicros: doubleAt(Config.ClockLastOffsetOffset),
          LastErrorMicros: doubleAt(Config.ClockLastErrorOffset),
          MaxErrorMicros: doubleAt(Config.ClockMaxErrorOffset),
          OwnerTimeOriginMs: doubleAt(Config.OwnerTimeOriginOffset),
          OwnerEpochMs: doubleAt(Config.OwnerEpochOffset),
        };
      }

      /** 返回最近 limit 条可读记录；不复制整页。 */
      export function perfProbeSnapshot(limit = 8192): PerfProbeSnapshot {
        const words = header;
        if (words === null || data === null) {
          return {
            Enabled: false,
            Records: 0,
            Dropped: 0,
            Overwritten: 0,
            Rejected: 0,
            Written: 0,
            Capacity: 0,
            PageBytes: 0,
            Audit: false,
            Clock: 0,
            ClockCalibration: {
              Samples: 0,
              LastOffsetMicros: 0,
              LastErrorMicros: 0,
              MaxErrorMicros: 0,
              OwnerTimeOriginMs: 0,
              OwnerEpochMs: 0,
            },
            Entries: [],
            Counters: {},
          };
        }
        const head = Atomics.load(words, Config.HeadSlot);
        const records = Math.min(Math.max(head, 0), capacity);
        const count = Math.min(records, Math.max(0, limit));
        /* head 是累计写入数；覆盖后最近 count 条从 head-count 开始，不能从 records-count。 */
        const start = Math.max(0, head) - count;
        const entries: PerfProbeRecord[] = [];
        for (let index = 0; index < count; index += 1) {
          const slot = ((start + index) % capacity + capacity) % capacity;
          const entry = readEntry(slot);
          if (entry !== null) entries.push(entry);
        }
        const counters: Record<string, number> = {};
        for (let index = 0; index < Config.CounterSlots; index += 1) {
          const value = Atomics.load(words, Config.CounterOffset / 4 + index);
          if (value !== 0) counters[String(index)] = value;
        }
        return {
          Enabled: Atomics.load(words, Config.EnabledSlot) === 1,
          Mode: Atomics.load(words, Config.ModeSlot) === Config.ModeCounter ? "counter" : "event",
          Records: records,
          Dropped: Atomics.load(words, Config.DroppedSlot),
          Overwritten: Atomics.load(words, Config.OverwrittenSlot),
          Rejected: Atomics.load(words, Config.RejectedSlot),
          Written: Atomics.load(words, Config.WrittenSlot),
          Capacity: capacity,
          PageBytes: pageBytesFor(capacity),
          Audit: auditMode,
          Clock: origin?.[0] ?? 0,
          ClockCalibration: clockCalibrationSnapshot(),
          Entries: entries,
          Counters: counters,
        };
      }

      export function clearPerfProbe(): void {
        const words = header;
        const clock = origin;
        if (words === null || clock === null) return;
        const enabled = Atomics.load(words, Config.EnabledSlot);
        const mode = Atomics.load(words, Config.ModeSlot);
        const pageBytes = pageBytesFor(capacity);
        const audit = auditMode;
        const samples = Atomics.load(words, Config.CalibrationSamplesSlot);
        const savedOffset = doubleAt(Config.ClockLastOffsetOffset);
        const savedError = doubleAt(Config.ClockLastErrorOffset);
        const savedMax = doubleAt(Config.ClockMaxErrorOffset);
        const savedTimeOrigin = doubleAt(Config.OwnerTimeOriginOffset);
        words.fill(0);
        Atomics.store(words, Config.CapacitySlot, capacity);
        Atomics.store(words, Config.PageBytesSlot, pageBytes);
        Atomics.store(words, Config.AuditSlot, audit ? 1 : 0);
        Atomics.store(words, Config.VersionSlot, Config.Version);
        Atomics.store(words, Config.MagicSlot, Config.Magic);
        Atomics.store(words, Config.ModeSlot, mode === Config.ModeCounter ? Config.ModeCounter : Config.ModeEvent);
        const now = performance.now();
        writeOwnerEpoch(now, performance.timeOrigin + now);
        if (owner && savedTimeOrigin > 0) {
          writeDouble(Config.OwnerTimeOriginOffset, savedTimeOrigin);
        }
        writeDouble(Config.ClockLastOffsetOffset, savedOffset);
        writeDouble(Config.ClockLastErrorOffset, savedError);
        writeDouble(Config.ClockMaxErrorOffset, savedMax);
        Atomics.store(words, Config.CalibrationSamplesSlot, samples);
        clock[0] = performance.timeOrigin + now;
        clockOffsetMs = owner ? 0 : clockOffsetMs;
        clockErrorMs = owner ? 0 : clockErrorMs;
        calibrationPending = false;
        Atomics.store(words, Config.EnabledSlot, enabled === 1 ? 1 : 0);
      }
    }
  }
}
