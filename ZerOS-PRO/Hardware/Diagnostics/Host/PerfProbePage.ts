/**
 * PerfProbe 独立页。页面线程开页，主板线程挂同一块 SAB。
 *
 * 默认关闭；关闭时不分配、不读时钟、不写记录。
 * 记录写入不加锁，靠 seq 的两次一致读防止读到半条。
 */
import { ZerOS as ConfigRoot } from "../Config/PerfProbeConfig";
import { ZerOS as EntryRoot } from "../Structure/PerfProbeEntry";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Diagnostics {
      const Config = ConfigRoot.Hardware.Diagnostics.PerfProbeConfig;
      type PerfProbeRecord = EntryRoot.Hardware.Diagnostics.PerfProbeRecord;
      type PerfProbeSnapshot = EntryRoot.Hardware.Diagnostics.PerfProbeSnapshot;
      const KindName = EntryRoot.Hardware.Diagnostics.PerfProbeName;

      let owned: SharedArrayBuffer | null = null;
      let header: Int32Array | null = null;
      let ints: Int32Array | null = null;
      let data: DataView | null = null;
      let origin: Float64Array | null = null;

      function bind(buffer: SharedArrayBuffer): boolean {
        if (buffer.byteLength !== Config.PageBytes) return false;
        owned = buffer;
        header = new Int32Array(buffer, 0, Config.HeaderBytes / 4);
        ints = new Int32Array(buffer);
        data = new DataView(buffer);
        origin = new Float64Array(buffer, Config.OriginOffset, 1);
        return true;
      }

      export function openPerfProbePage(mode: number = Config.ModeEvent): SharedArrayBuffer {
        if (owned !== null) {
          if (Atomics.load(header ?? new Int32Array(1), Config.EnabledSlot) === 1) return owned;
        }
        const buffer = new SharedArrayBuffer(Config.PageBytes);
        if (!bind(buffer)) {
          throw new Error("[ZerOS.Hardware.Diagnostics.PerfProbePage] 探针页长度不对");
        }
        const words = header;
        const clock = origin;
        if (words === null || clock === null) {
          throw new Error("[ZerOS.Hardware.Diagnostics.PerfProbePage] 探针页没有建立");
        }
        words.fill(0);
        Atomics.store(words, Config.CapacitySlot, Config.Capacity);
        Atomics.store(words, Config.VersionSlot, Config.Version);
        Atomics.store(words, Config.MagicSlot, Config.Magic);
        Atomics.store(words, Config.ModeSlot, mode === Config.ModeCounter ? Config.ModeCounter : Config.ModeEvent);
        clock[0] = performance.timeOrigin + performance.now();
        Atomics.store(words, Config.EnabledSlot, 1);
        return buffer;
      }

      export function attachPerfProbePage(buffer: SharedArrayBuffer | null): void {
        if (buffer === null) {
          detachPerfProbePage();
          return;
        }
        const version = new Int32Array(buffer, 0, 8);
        if (Atomics.load(version, Config.VersionSlot) !== Config.Version) return;
        if (!bind(buffer)) return;
        const words = header;
        if (words === null) return;
        Atomics.store(words, Config.EnabledSlot, 1);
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
      }

      export function perfProbeEnabled(): boolean {
        const words = header;
        return words !== null && Atomics.load(words, Config.EnabledSlot) === 1;
      }

      function nowMicros(): number {
        const clock = origin;
        if (clock === null) return 0;
        return Math.max(0, Math.floor((performance.timeOrigin + performance.now() - (clock[0] ?? 0)) * 1000));
      }

      /** 写一条探针记录。默认关闭时立即返回，不读时钟。 */
      export function perfMark(kind: number, id = 0, a = 0, b = 0, c = 0, core = -1): void {
        const words = header;
        const view = data;
        const seqs = ints;
        const clock = origin;
        if (words === null || view === null || seqs === null || clock === null) return;
        if (Atomics.load(words, Config.EnabledSlot) !== 1) return;
        if (Atomics.load(words, Config.ModeSlot) !== Config.ModeEvent) return;
        const at = nowMicros();
        const head = Atomics.add(words, Config.HeadSlot, 1);
        const slot = head % Config.Capacity;
        if (head >= Config.Capacity) Atomics.add(words, Config.DroppedSlot, 1);
        const base = Config.HeaderBytes + slot * Config.RecordBytes;
        const seqIndex = base / 4;
        Atomics.store(seqs, seqIndex, 0);
        view.setUint16(base + 4, kind & 0xffff, true);
        view.setInt16(base + 6, core, true);
        view.setFloat64(base + 8, at, true);
        view.setFloat64(base + 16, id, true);
        view.setInt32(base + 24, a | 0, true);
        view.setInt32(base + 28, b | 0, true);
        view.setInt32(base + 32, c | 0, true);
        Atomics.store(seqs, seqIndex, head + 1);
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
        Atomics.add(words, Config.CounterOffset / 4 + kind, delta | 0);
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
        const a = view.getInt32(base + 24, true);
        const b = view.getInt32(base + 28, true);
        const c = view.getInt32(base + 32, true);
        if (Atomics.load(seqs, seqIndex) !== first) return null;
        return {
          Seq: first,
          Kind: kind,
          KindName: KindName[kind] ?? `kind-${String(kind)}`,
          Core: core,
          At: at,
          Id: id,
          A: a,
          B: b,
          C: c,
        };
      }

      /** 返回最近 limit 条可读记录；不复制整页。 */
      export function perfProbeSnapshot(limit = 8192): PerfProbeSnapshot {
        const words = header;
        if (words === null || data === null) {
          return { Enabled: false, Records: 0, Dropped: 0, Capacity: Config.Capacity, Clock: 0, Entries: [], Counters: {} };
        }
        const head = Atomics.load(words, Config.HeadSlot);
        const records = Math.min(Math.max(head, 0), Config.Capacity);
        const count = Math.min(records, Math.max(0, limit));
        const start = records - count;
        const entries: PerfProbeRecord[] = [];
        for (let index = 0; index < count; index += 1) {
          const entry = readEntry((start + index) % Config.Capacity);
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
          Capacity: Config.Capacity,
          Clock: origin?.[0] ?? 0,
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
        words.fill(0);
        Atomics.store(words, Config.CapacitySlot, Config.Capacity);
        Atomics.store(words, Config.VersionSlot, Config.Version);
        Atomics.store(words, Config.MagicSlot, Config.Magic);
        Atomics.store(words, Config.ModeSlot, mode === Config.ModeCounter ? Config.ModeCounter : Config.ModeEvent);
        clock[0] = performance.timeOrigin + performance.now();
        Atomics.store(words, Config.EnabledSlot, enabled === 1 ? 1 : 0);
      }
    }
  }
}
