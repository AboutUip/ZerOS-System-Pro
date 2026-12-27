/**
 * @module ZerOS.Hardware.Keyboard.InputHostBridge
 * @description Host-side adapters for ZKP2 keyboard and ZPP2 pointer queues.
 *
 * Browser publishers normalize DOM events into protocol events through these
 * adapters. The queue remains the single place for order, UTF-8 validation,
 * pressed-key snapshots, pointer merging and overflow semantics. The legacy
 * guest word stream is emitted alongside until the guest drivers consume the
 * protocol wire directly.
 */
import { ZerOS as InputRoot } from "../Structure/InputProtocol";

export namespace ZerOS {
  export namespace Hardware {
    /* ------------------------------------------------------------------ */
    /* ZKP2 keyboard host queue                                           */
    /* ------------------------------------------------------------------ */
    export namespace Keyboard {
      const Zkp2Status = InputRoot.Hardware.Keyboard.Zkp2Status;
      const Zkp2Action = InputRoot.Hardware.Keyboard.Zkp2Action;
      type KeyboardEventQueueOptions = InputRoot.Hardware.Keyboard.KeyboardOptions;
      type KeyboardReadResult = InputRoot.Hardware.Keyboard.KeyboardReadResult;
      type KeyboardSnapshotResult = InputRoot.Hardware.Keyboard.KeyboardSnapshotResult;
      type KeyboardPushResult = InputRoot.Hardware.Keyboard.KeyboardPushResult;

      export interface HostKeyboardCounters {
        readonly pushed: number;
        readonly accepted: number;
        readonly rejected: number;
        readonly overflow: number;
        readonly textEvents: number;
        readonly textBytes: number;
      }

      export class KeyboardHostQueue {
        private readonly queue: ReturnType<typeof InputRoot.Hardware.Keyboard.createKeyboardEventQueue>;
        private sequence = 0;
        private lastTime = -1;
        private counters: HostKeyboardCounters = {
          pushed: 0,
          accepted: 0,
          rejected: 0,
          overflow: 0,
          textEvents: 0,
          textBytes: 0,
        };

        public constructor(options?: KeyboardEventQueueOptions) {
          this.queue = InputRoot.Hardware.Keyboard.createKeyboardEventQueue(options);
        }

        public get queuedCount(): number {
          return this.queue.queuedCount;
        }

        public get textBytesLimit(): number {
          return this.queue.config.textBytes;
        }

        public get stats(): HostKeyboardCounters {
          return this.counters;
        }

        private nextTime(time?: number): number {
          const candidate = time ?? Math.round(performance.now() * 1e6);
          const value = candidate >= 0 && Number.isSafeInteger(candidate) ? candidate : this.lastTime;
          const monotonic = value < this.lastTime ? this.lastTime : value;
          this.lastTime = monotonic;
          return monotonic;
        }

        private pushOne(input: {
          readonly action: number;
          readonly key: number;
          readonly modifiers: number;
          readonly time?: number | undefined;
          readonly seat?: number;
          readonly text?: string | Uint8Array | undefined;
        }): KeyboardPushResult {
          this.sequence += 1;
          this.counters = { ...this.counters, pushed: this.counters.pushed + 1 };
          const event = {
            sequence: this.sequence,
            time: this.nextTime(input.time),
            seat: input.seat ?? 1,
            key: input.key,
            action: input.action,
            modifiers: input.modifiers,
            ...(input.text === undefined ? {} : { text: input.text }),
          };
          const result = this.queue.pushBatch([event]);
          if (result.status === Zkp2Status.Ok) {
            let bytes = 0;
            if (input.text !== undefined) {
              bytes = typeof input.text === "string" ? new TextEncoder().encode(input.text).length : input.text.length;
            }
            this.counters = {
              ...this.counters,
              accepted: this.counters.accepted + result.accepted,
              textEvents: this.counters.textEvents + (input.action === Zkp2Action.TextCommit ? 1 : 0),
              textBytes: this.counters.textBytes + bytes,
            };
          } else if (result.status === Zkp2Status.Again) {
            this.counters = {
              ...this.counters,
              accepted: this.counters.accepted + result.accepted,
              rejected: this.counters.rejected + 1,
            };
          } else {
            this.counters = {
              ...this.counters,
              rejected: this.counters.rejected + 1,
              overflow: this.counters.overflow + (result.status === Zkp2Status.Overflow ? 1 : 0),
            };
            if (result.status === Zkp2Status.Overflow) {
              this.queue.snapshot();
            }
          }
          return result;
        }

        public key(
          action: number,
          key: number,
          modifiers: number,
          time?: number,
          seat = 1,
        ): KeyboardPushResult {
          return this.pushOne({
            action,
            key,
            modifiers,
            seat,
            ...(time === undefined ? {} : { time }),
          });
        }

        public textCommit(
          text: string | Uint8Array,
          time?: number,
          seat = 1,
        ): KeyboardPushResult {
          return this.pushOne({
            action: Zkp2Action.TextCommit,
            key: 0,
            modifiers: 0,
            text,
            seat,
            ...(time === undefined ? {} : { time }),
          });
        }

        public composePreview(
          text: string | Uint8Array,
          time?: number,
          seat = 1,
        ): KeyboardPushResult {
          return this.pushOne({
            action: Zkp2Action.ComposePreview,
            key: 0,
            modifiers: 0,
            text,
            seat,
            ...(time === undefined ? {} : { time }),
          });
        }

        public composeClear(time?: number, seat = 1): KeyboardPushResult {
          return this.pushOne({
            action: Zkp2Action.ComposeClear,
            key: 0,
            modifiers: 0,
            seat,
            ...(time === undefined ? {} : { time }),
          });
        }

        public read(limit: number): KeyboardReadResult {
          return this.queue.read(limit);
        }

        public snapshot(): KeyboardSnapshotResult {
          return this.queue.snapshot();
        }

        public reportOverflow(): number {
          const result = this.queue.reportOverflow();
          this.counters = { ...this.counters, overflow: this.counters.overflow + 1 };
          return result.status;
        }
      }

      const utf8Encoder = new TextEncoder();

      /**
       * Split arbitrary UTF-8 text into protocol-sized commit chunks without
       * cutting a scalar value in the middle of its encoded bytes.
       */
      export function splitTextCommit(text: string, maxBytes: number): readonly string[] {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 4) {
          throw new RangeError("[ZerOS.Hardware.Keyboard.InputHostBridge] maxBytes must be at least 4");
        }
        const chunks: string[] = [];
        let current = "";
        let bytes = 0;
        for (const character of text) {
          const size = utf8Encoder.encode(character).length;
          if (size > maxBytes) {
            continue;
          }
          if (bytes + size > maxBytes) {
            if (current.length > 0) {
              chunks.push(current);
            }
            current = character;
            bytes = size;
          } else {
            current += character;
            bytes += size;
          }
        }
        if (current.length > 0) {
          chunks.push(current);
        }
        return chunks;
      }
    }

    /* ------------------------------------------------------------------ */
    /* ZPP2 pointer host queue                                            */
    /* ------------------------------------------------------------------ */
    export namespace Pointer {
      const Zpp2Status = InputRoot.Hardware.Pointer.Zpp2Status;
      const Zpp2DefaultEvents = InputRoot.Hardware.Pointer.Zpp2DefaultEvents;
      const Zpp2DefaultPointers = InputRoot.Hardware.Pointer.Zpp2DefaultPointers;
      type PointerEventQueueOptions = InputRoot.Hardware.Pointer.PointerOptions;
      type PointerEvent = InputRoot.Hardware.Pointer.PointerEvent;
      type PointerInput = InputRoot.Hardware.Pointer.PointerEventInput;
      type PointerReadResult = InputRoot.Hardware.Pointer.PointerReadResult;
      type PointerSnapshotResult = InputRoot.Hardware.Pointer.PointerSnapshotResult;

      export interface HostPointerCounters {
        readonly pushed: number;
        readonly accepted: number;
        readonly merged: number;
        readonly rejected: number;
        readonly overflow: number;
      }

      export interface HostPointerPoint {
        readonly x: number;
        readonly y: number;
        readonly time?: number;
      }

      export class PointerHostQueue {
        private readonly queue: ReturnType<typeof InputRoot.Hardware.Pointer.createPointerEventQueue>;
        private readonly pointerLimit: number;
        private sequence = 0;
        private lastTime = -1;
        private x = 0n;
        private y = 0n;
        private buttons = 0;
        private pointer = 1;
        private output = 1;
        private epoch = 1;
        private counters: HostPointerCounters = {
          pushed: 0,
          accepted: 0,
          merged: 0,
          rejected: 0,
          overflow: 0,
        };

        public constructor(options?: PointerEventQueueOptions) {
          this.queue = InputRoot.Hardware.Pointer.createPointerEventQueue(options);
          this.pointerLimit = this.queue.config.pointers;
        }

        public get pointersLimit(): number {
          return this.pointerLimit;
        }

        public get queuedCount(): number {
          return this.queue.queuedCount;
        }

        public get stats(): HostPointerCounters {
          return this.counters;
        }

        public get position(): { readonly x: bigint; readonly y: bigint; readonly buttons: number } {
          return { x: this.x, y: this.y, buttons: this.buttons };
        }

        public setPointerIdentity(pointer: number, output: number, epoch: number): void {
          if (Number.isInteger(pointer) && pointer >= 1 && pointer <= this.pointerLimit) {
            this.pointer = pointer;
          }
          if (output >= 1 && Number.isSafeInteger(output)) {
            this.output = output;
          }
          if (epoch >= 1 && Number.isSafeInteger(epoch)) {
            this.epoch = epoch;
          }
        }

        private nextTime(time?: number): number {
          const candidate = time ?? Math.round(performance.now() * 1e6);
          const value = candidate >= 0 && Number.isSafeInteger(candidate) ? candidate : this.lastTime;
          const monotonic = value < this.lastTime ? this.lastTime : value;
          this.lastTime = monotonic;
          return monotonic;
        }

        private makeInput(
          x: number,
          y: number,
          dx: bigint,
          dy: bigint,
          wheelX: bigint,
          wheelY: bigint,
          buttons: number,
          time?: number,
        ): PointerInput {
          return {
            sequence: 0,
            time: this.nextTime(time),
            pointer: this.pointer,
            output: this.output,
            epoch: this.epoch,
            x: BigInt(Math.trunc(x)),
            y: BigInt(Math.trunc(y)),
            dx,
            dy,
            wheelX,
            wheelY,
            buttons,
          };
        }

        private submit(batch: readonly Omit<PointerInput, "sequence">[]): {
          readonly status: number;
          readonly accepted: number;
          readonly events: readonly PointerEvent[];
        } {
          const inputs: PointerInput[] = [];
          let firstSequence = 0;
          for (const item of batch) {
            this.sequence += 1;
            if (firstSequence === 0) {
              firstSequence = this.sequence;
            }
            inputs.push({ ...item, sequence: this.sequence });
          }
          this.counters = { ...this.counters, pushed: this.counters.pushed + inputs.length };
          const result = this.queue.pushBatch(inputs);
          if (result.status === Zpp2Status.Ok || result.status === Zpp2Status.Again) {
            this.counters = {
              ...this.counters,
              accepted: this.counters.accepted + result.accepted,
              merged: this.counters.merged + Math.max(0, result.accepted - this.queue.queuedCount),
              rejected: this.counters.rejected + (result.status === Zpp2Status.Again ? 1 : 0),
            };
            const read = this.queue.read(Math.max(1, result.accepted));
            if (result.status === Zpp2Status.Ok && read.events.length > 0) {
              const last = read.events[read.events.length - 1];
              if (last !== undefined) {
                this.x = last.x;
                this.y = last.y;
                this.buttons = last.buttons;
              }
            }
            return { status: result.status, accepted: result.accepted, events: read.events };
          }
          this.counters = {
            ...this.counters,
            rejected: this.counters.rejected + 1,
            overflow: this.counters.overflow + (result.status === Zpp2Status.Overflow ? 1 : 0),
          };
          if (result.status === Zpp2Status.Overflow) {
            this.queue.snapshot();
          }
          return { status: result.status, accepted: result.accepted, events: [] };
        }

        public move(x: number, y: number, time?: number): {
          readonly status: number;
          readonly events: readonly PointerEvent[];
        } {
          const dx = BigInt(Math.trunc(x)) - this.x;
          const dy = BigInt(Math.trunc(y)) - this.y;
          return this.submit([this.makeInput(x, y, dx, dy, 0n, 0n, this.buttons, time)]);
        }

        public moveBatch(points: readonly HostPointerPoint[]): {
          readonly status: number;
          readonly events: readonly PointerEvent[];
        } {
          if (points.length === 0) {
            return { status: Zpp2Status.Invalid, events: [] };
          }
          let prevX = this.x;
          let prevY = this.y;
          const batch: Omit<PointerInput, "sequence">[] = [];
          for (const point of points) {
            const px = BigInt(Math.trunc(point.x));
            const py = BigInt(Math.trunc(point.y));
            batch.push(this.makeInput(point.x, point.y, px - prevX, py - prevY, 0n, 0n, this.buttons, point.time));
            prevX = px;
            prevY = py;
          }
          return this.submit(batch);
        }

        public button(button: number, down: boolean, x?: number, y?: number, time?: number): {
          readonly status: number;
          readonly events: readonly PointerEvent[];
        } {
          if (button < 1 || button > 5) {
            return { status: Zpp2Status.Invalid, events: [] };
          }
          const nextButtons = down
            ? this.buttons | (1 << (button - 1))
            : this.buttons & ~(1 << (button - 1));
          const targetX = x === undefined ? this.x : BigInt(Math.trunc(x));
          const targetY = y === undefined ? this.y : BigInt(Math.trunc(y));
          const result = this.submit([
            this.makeInput(Number(targetX), Number(targetY), 0n, 0n, 0n, 0n, nextButtons, time),
          ]);
          return result;
        }

        public wheel(
          x: number,
          y: number,
          wheelX: bigint,
          wheelY: bigint,
          time?: number,
        ): {
          readonly status: number;
          readonly events: readonly PointerEvent[];
        } {
          return this.submit([
            this.makeInput(x, y, 0n, 0n, wheelX, wheelY, this.buttons, time),
          ]);
        }

        public read(limit: number): PointerReadResult {
          return this.queue.read(limit);
        }

        public snapshot(): PointerSnapshotResult {
          return this.queue.snapshot();
        }

        public reportOverflow(): number {
          const result = this.queue.reportOverflow();
          this.counters = { ...this.counters, overflow: this.counters.overflow + 1 };
          return result.status;
        }
      }

      export const HostPointerDefaults = {
        events: Zpp2DefaultEvents,
        pointers: Zpp2DefaultPointers,
      } as const;
    }
  }
}
