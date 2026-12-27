/**
 * @module ZerOS.Hardware.Input.InputWirePublisher
 * @description Board-side producer for the ZKP2 / ZPP2 guest event rings.
 *
 * Frames are copied into the SharedArrayBuffer ring without going through the
 * memory worker. The producer sequence is published last with an atomic store;
 * the supervisor reads it with an atomic load and then consumes the slot.
 */
import { ZerOS as LayoutRoot } from "../Config/InputWireLayout";
import { ZerOS as PageRoot } from "./InputRingPage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Input {
      const Layout = LayoutRoot.Hardware.Input;
      const Header = Layout.InputHeaderOffset;
      const inputRingBytes = PageRoot.Hardware.Input.inputRingBytes;
      const inputRingData = PageRoot.Hardware.Input.inputRingData;
      const inputRingWords = PageRoot.Hardware.Input.inputRingWords;
      const perfMark = PerfProbeRoot.Hardware.Diagnostics.perfMark;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;

      export type InputWireKind = "keyboard" | "pointer";

      export interface InputWirePublisherOptions {
        readonly onPushed?: (frame: Uint8Array) => void;
      }

      export interface InputWireStats {
        readonly pushed: number;
        readonly pending: number;
        readonly overflow: number;
        readonly dropped: number;
      }

      export class InputWirePublisher {
        private readonly kind: InputWireKind;
        private readonly baseOffset: number;
        private readonly maxFrames: number;
        private readonly maxBytes: number;
        private readonly onPushed: ((frame: Uint8Array) => void) | null;
        private readonly pending: Uint8Array[] = [];
        private pendingBytes = 0;
        private tail = 0n;
        private arenaTail = 0;
        private ready = false;
        private stats = { pushed: 0, overflow: 0, dropped: 0 };

        public constructor(kind: InputWireKind, options: InputWirePublisherOptions = {}) {
          this.kind = kind;
          this.baseOffset = kind === "keyboard"
            ? Layout.InputKeyboardBaseOffsetBytes
            : Layout.InputPointerBaseOffsetBytes;
          this.maxFrames = kind === "keyboard" ? Layout.InputKeyboardSlots : Layout.InputPointerSlots;
          this.maxBytes = kind === "keyboard" ? Layout.InputKeyboardArenaBytes : Layout.InputPointerSlots * 96;
          this.onPushed = options.onPushed ?? null;
        }

        public get pendingCount(): number {
          return this.pending.length;
        }

        public get pendingByteCount(): number {
          return this.pendingBytes;
        }

        public get statistics(): InputWireStats {
          return {
            pushed: this.stats.pushed,
            pending: this.pending.length,
            overflow: this.stats.overflow,
            dropped: this.stats.dropped,
          };
        }

        private headerIndex(offset: number): number {
          return (this.baseOffset + offset) >>> 3;
        }

        private loadHeader(offset: number): bigint {
          return Atomics.load(inputRingWords(), this.headerIndex(offset));
        }

        private storeHeader(offset: number, value: bigint): void {
          Atomics.store(inputRingWords(), this.headerIndex(offset), BigInt.asIntN(64, value));
        }

        private isReady(): boolean {
          if (this.ready) {
            return true;
          }
          const magic = this.kind === "keyboard" ? Layout.InputMagicKeyboard : Layout.InputMagicPointer;
          if (this.loadHeader(Header.Magic) !== magic) {
            return false;
          }
          if (this.loadHeader(Header.Ready) !== 1n) {
            return false;
          }
          const producer = this.loadHeader(Header.Producer);
          const consumer = this.loadHeader(Header.Consumer);
          if (consumer > producer) {
            return false;
          }
          this.tail = producer;
          this.arenaTail = 0;
          this.ready = true;
          return true;
        }

        private noteOverflow(): void {
          this.stats = { ...this.stats, overflow: this.stats.overflow + 1, dropped: this.stats.dropped + 1 };
          this.storeHeader(Header.Overflow, 1n);
          this.storeHeader(Header.OverflowCount, this.loadHeader(Header.OverflowCount) + 1n);
        }

        private writeFrame(frame: Uint8Array): boolean {
          const bytes = inputRingBytes();
          const view = inputRingData();
          const producer = this.loadHeader(Header.Producer);
          const consumer = this.loadHeader(Header.Consumer);
          if (producer < this.tail || consumer > producer) {
            this.tail = producer;
            this.arenaTail = 0;
          }
          const queued = this.tail - consumer;
          if (queued >= BigInt(this.maxFrames)) {
            this.noteOverflow();
            return false;
          }
          const seq = this.tail + 1n;
          const slot = Number((seq - 1n) % BigInt(this.maxFrames));
          if (this.kind === "keyboard") {
            if (frame.length < 56 || frame.length > 56 + Layout.InputKeyboardTextBytes) {
              this.stats = { ...this.stats, dropped: this.stats.dropped + 1 };
              return false;
            }
            if (this.tail === consumer) {
              this.arenaTail = 0;
            }
            if (this.arenaTail + frame.length > this.maxBytes) {
              this.noteOverflow();
              return false;
            }
            const arenaAt = Layout.InputKeyboardArenaOffsetBytes + this.arenaTail;
            bytes.set(frame, arenaAt);
            const descAt = Layout.InputKeyboardDescOffsetBytes + slot * 8;
            const desc = BigInt(this.arenaTail) | (BigInt(frame.length) << 32n);
            view.setBigUint64(descAt, desc, true);
            this.arenaTail += frame.length;
          } else {
            if (frame.length !== 96) {
              this.stats = { ...this.stats, dropped: this.stats.dropped + 1 };
              return false;
            }
            const eventAt = Layout.InputPointerEventsOffsetBytes + slot * 96;
            bytes.set(frame, eventAt);
          }
          this.tail = seq;
          this.storeHeader(Header.Producer, seq);
          const key = this.kind === "keyboard" && frame.length >= 56
            ? Number(new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getBigUint64(24, true))
            : 0;
          const action = this.kind === "keyboard" && frame.length >= 56
            ? Number(new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getBigUint64(32, true))
            : 0;
          perfMark(PerfProbeKind.RingKey, Number(seq), key, action, this.kind === "keyboard" ? 0 : 1);
          perfCounter(PerfProbeKind.RingKey);
          this.stats = { ...this.stats, pushed: this.stats.pushed + 1 };
          this.onPushed?.(frame);
          return true;
        }

        private queuePending(frame: Uint8Array): void {
          if (this.pending.length >= 8192 || this.pendingBytes + frame.length > 8 * 1024 * 1024) {
            this.stats = { ...this.stats, dropped: this.stats.dropped + 1 };
            return;
          }
          const copy = frame.slice();
          this.pending.push(copy);
          this.pendingBytes += copy.length;
        }

        /** Queue or immediately publish one serialized ZKP2/ZPP2 event. */
        public push(frame: Uint8Array): boolean {
          if (!this.isReady()) {
            this.queuePending(frame);
            return false;
          }
          if (this.pending.length === 0) {
            return this.writeFrame(frame);
          }
          this.queuePending(frame);
          this.flush();
          return true;
        }

        /** Drain frames queued while the guest ring was not ready yet. */
        public flush(): number {
          if (this.pending.length === 0) {
            return 0;
          }
          if (!this.isReady()) {
            return 0;
          }
          let pushed = 0;
          while (this.pending.length > 0) {
            const frame = this.pending[0];
            if (frame === undefined) {
              break;
            }
            if (!this.writeFrame(frame)) {
              // Overflow is surfaced to the guest by the header flag; do not
              // keep retrying the same frame forever.
              this.pending.shift();
              this.pendingBytes -= frame.length;
              continue;
            }
            this.pending.shift();
            this.pendingBytes -= frame.length;
            pushed += 1;
          }
          return pushed;
        }
      }
    }
  }
}
