/**
 * @module ZerOS.Hardware.Keyboard.InputProtocol
 * @description ZKP2 键盘与 ZPP2 指针事件协议纯 TypeScript 参考核心
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 键盘事件队列（按下/松开/重复/组合预览/文本提交/清空、pressed 重复计数、
 * 失步与溢出）和指针事件队列（1/256 px 有符号 64 位坐标、增量合并、
 * 活动指针快照），外加严格 UTF-8 与线格式编解码。
 * 不接触 DOM，不依赖真实设备时钟；事件批次自带单调 sequence/time。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 共享标量与 UTF-8 辅助
 *   2. ZKP2 键盘协议核心
 *   3. ZPP2 指针协议核心
 */

/* -------------------------------------------------------------------------- */
/* 1. 共享标量与 UTF-8 辅助                                                    */
/* -------------------------------------------------------------------------- */

const I64Min = -(1n << 63n);
const I64Max = (1n << 63n) - 1n;
const MaxSafeBigInt = BigInt(Number.MAX_SAFE_INTEGER);

function isPositiveSafe(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafe(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isInt64(value: bigint): boolean {
  return value >= I64Min && value <= I64Max;
}

function normalizePointerScalar(value: bigint | number): bigint | null {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      return null;
    }
    return BigInt(value);
  }
  return value;
}

function safeNumberFromBigInt(value: bigint): number | null {
  if (value < 0n || value > MaxSafeBigInt) {
    return null;
  }
  return Number(value);
}

/** 严格编码 Unicode 标量为 UTF-8；孤立代理项返回 null。 */
function encodeStrictUtf8(text: string): Uint8Array | null {
  const bytes: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const first = text.charCodeAt(index);
    let scalar = first;
    if (first >= 0xd800 && first <= 0xdbff) {
      const second = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (second < 0xdc00 || second > 0xdfff) {
        return null;
      }
      scalar = 0x10000 + ((first - 0xd800) << 10) + (second - 0xdc00);
      index += 1;
    } else if (first >= 0xdc00 && first <= 0xdfff) {
      return null;
    }
    if (scalar <= 0x7f) {
      bytes.push(scalar);
    } else if (scalar <= 0x7ff) {
      bytes.push(0xc0 | (scalar >> 6), 0x80 | (scalar & 0x3f));
    } else if (scalar <= 0xffff) {
      bytes.push(0xe0 | (scalar >> 12), 0x80 | ((scalar >> 6) & 0x3f), 0x80 | (scalar & 0x3f));
    } else {
      bytes.push(
        0xf0 | (scalar >> 18),
        0x80 | ((scalar >> 12) & 0x3f),
        0x80 | ((scalar >> 6) & 0x3f),
        0x80 | (scalar & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

/** 按 Utf8.md 校验字节串：拒绝过短编码、代理项、越界标量与截断。 */
function isValidUtf8(bytes: Uint8Array): boolean {
  let index = 0;
  while (index < bytes.length) {
    const b0 = bytes[index];
    if (b0 === undefined) {
      return false;
    }
    if (b0 <= 0x7f) {
      index += 1;
      continue;
    }
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = bytes[index + 1];
      if (b1 === undefined || b1 < 0x80 || b1 > 0xbf) {
        return false;
      }
      index += 2;
      continue;
    }
    if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = bytes[index + 1];
      const b2 = bytes[index + 2];
      if (b1 === undefined || b2 === undefined) {
        return false;
      }
      if (b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf) {
        return false;
      }
      if (b0 === 0xe0 && b1 < 0xa0) {
        return false;
      }
      if (b0 === 0xed && b1 > 0x9f) {
        return false;
      }
      index += 3;
      continue;
    }
    if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = bytes[index + 1];
      const b2 = bytes[index + 2];
      const b3 = bytes[index + 3];
      if (b1 === undefined || b2 === undefined || b3 === undefined) {
        return false;
      }
      if (b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) {
        return false;
      }
      if (b0 === 0xf0 && b1 < 0x90) {
        return false;
      }
      if (b0 === 0xf4 && b1 > 0x8f) {
        return false;
      }
      index += 4;
      continue;
    }
    return false;
  }
  return true;
}

export namespace ZerOS {
  export namespace Hardware {
    /* ---------------------------------------------------------------------- */
    /* 2. ZKP2 键盘协议核心                                                    */
    /* ---------------------------------------------------------------------- */

    export namespace Keyboard {
      export const Zkp2Protocol = "ZKP2" as const;

      export const Zkp2Status = {
        Ok: 0,
        Invalid: 1,
        Unsupported: 2,
        Overflow: 5,
        Again: 7,
        Stale: 9,
        NotFound: 10,
      } as const;

      export const Zkp2Action = {
        KeyDown: 1,
        KeyUp: 2,
        KeyRepeat: 3,
        ComposePreview: 4,
        TextCommit: 5,
        ComposeClear: 6,
      } as const;

      export const Zkp2Modifier = {
        Shift: 1,
        Control: 2,
        Alt: 4,
        Meta: 8,
      } as const;

      export const Zkp2DefaultEvents = 4096;
      export const Zkp2DefaultTextBytes = 65536;

      export interface KeyboardOptions {
        readonly events?: number;
        readonly textBytes?: number;
      }

      export interface KeyboardConfig {
        readonly events: number;
        readonly textBytes: number;
      }

      export interface KeyboardEventInput {
        readonly sequence: number;
        readonly time: number;
        readonly seat: number;
        readonly key: number;
        readonly action: number;
        readonly modifiers: number;
        readonly text?: string | Uint8Array;
      }

      export interface KeyboardEvent {
        readonly sequence: number;
        readonly time: number;
        readonly seat: number;
        readonly key: number;
        readonly action: number;
        readonly modifiers: number;
        readonly text: Uint8Array;
      }

      export interface PressedKey {
        readonly seat: number;
        readonly key: number;
      }

      export interface StatusResult {
        readonly status: number;
      }

      export interface KeyboardPushResult {
        readonly status: number;
        readonly accepted: number;
      }

      export interface KeyboardReadResult {
        readonly status: number;
        readonly events: readonly KeyboardEvent[];
      }

      export interface KeyboardSnapshotResult {
        readonly status: number;
        readonly sequence: number;
        readonly pressed: readonly PressedKey[];
      }

      export interface KeyboardParseResult {
        readonly status: number;
        readonly event: KeyboardEvent | null;
      }

      function validateKeyboardFields(
        sequence: number,
        time: number,
        seat: number,
        key: number,
        action: number,
        modifiers: number,
        text: Uint8Array,
        maxTextBytes: number,
      ): number {
        if (!isPositiveSafe(sequence) || !isNonNegativeSafe(time) || !isPositiveSafe(seat)) {
          return Zkp2Status.Invalid;
        }
        if (!Number.isInteger(key) || key < 0 || key > 65535) {
          return Zkp2Status.Invalid;
        }
        if (!Number.isInteger(action) || action < 1 || action > 6) {
          return Zkp2Status.Invalid;
        }
        if (!Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15) {
          return Zkp2Status.Invalid;
        }
        if (action === Zkp2Action.KeyDown || action === Zkp2Action.KeyUp || action === Zkp2Action.KeyRepeat) {
          if (key < 1) {
            return Zkp2Status.Invalid;
          }
        }
        if (action === Zkp2Action.ComposePreview || action === Zkp2Action.TextCommit) {
          if (text.length > maxTextBytes) {
            return Zkp2Status.Invalid;
          }
          if (action === Zkp2Action.TextCommit && text.length === 0) {
            return Zkp2Status.Invalid;
          }
          if (!isValidUtf8(text)) {
            return Zkp2Status.Invalid;
          }
        } else if (text.length !== 0) {
          return Zkp2Status.Invalid;
        }
        return Zkp2Status.Ok;
      }

      function normalizeKeyboardInput(
        input: KeyboardEventInput,
        maxTextBytes: number,
      ): KeyboardParseResult {
        let text: Uint8Array;
        if (input.text === undefined) {
          text = new Uint8Array(0);
        } else if (typeof input.text === "string") {
          const encoded = encodeStrictUtf8(input.text);
          if (encoded === null) {
            return { status: Zkp2Status.Invalid, event: null };
          }
          text = encoded;
        } else {
          text = input.text.slice();
        }
        const status = validateKeyboardFields(
          input.sequence,
          input.time,
          input.seat,
          input.key,
          input.action,
          input.modifiers,
          text,
          maxTextBytes,
        );
        if (status !== Zkp2Status.Ok) {
          return { status, event: null };
        }
        return {
          status: Zkp2Status.Ok,
          event: {
            sequence: input.sequence,
            time: input.time,
            seat: input.seat,
            key: input.key,
            action: input.action,
            modifiers: input.modifiers,
            text,
          },
        };
      }

      export class KeyboardEventQueue {
        readonly config: KeyboardConfig;

        private readonly queue: KeyboardEvent[] = [];
        private readonly pressed: PressedKey[] = [];
        private lastSequence = 0;
        private lastTime = -1;
        private overflowed = false;
        private resync = false;
        private allowJump = false;

        constructor(options: KeyboardOptions = {}) {
          const events = options.events ?? Zkp2DefaultEvents;
          const textBytes = options.textBytes ?? Zkp2DefaultTextBytes;
          if (!isPositiveSafe(events) || !isPositiveSafe(textBytes)) {
            throw new RangeError("[ZerOS.Hardware.Keyboard.InputProtocol] events 与 textBytes 必须为正整数");
          }
          this.config = { events, textBytes };
        }

        get queuedCount(): number {
          return this.queue.length;
        }

        private markOverflow(): void {
          this.queue.length = 0;
          this.overflowed = true;
          this.resync = true;
        }

        private applyPressed(event: KeyboardEvent): void {
          if (event.action === Zkp2Action.KeyDown) {
            this.pressed.push({ seat: event.seat, key: event.key });
            return;
          }
          if (event.action === Zkp2Action.KeyUp) {
            const index = this.pressed.findIndex(
              (item: PressedKey): boolean => item.seat === event.seat && item.key === event.key,
            );
            if (index >= 0) {
              this.pressed.splice(index, 1);
            }
          }
        }

        /**
         * 接收一批键盘事件。整批先校验；队满只接收前缀并回 AGAIN（背压）。
         * 序号跳号表示不可恢复丢失：清空待交付队列并进入 OVERFLOW，直到 snapshot。
         */
        pushBatch(events: readonly KeyboardEventInput[]): KeyboardPushResult {
          if (this.overflowed) {
            return { status: Zkp2Status.Overflow, accepted: 0 };
          }
          let expectedSequence = this.lastSequence + 1;
          let expectedTime = this.lastTime;
          let jumpAllowed = this.allowJump;
          const normalized: KeyboardEvent[] = [];
          for (const input of events) {
            const result = normalizeKeyboardInput(input, this.config.textBytes);
            if (result.event === null) {
              return { status: result.status, accepted: 0 };
            }
            const event = result.event;
            if (event.time < expectedTime) {
              return { status: Zkp2Status.Invalid, accepted: 0 };
            }
            if (jumpAllowed) {
              if (event.sequence <= this.lastSequence) {
                return { status: Zkp2Status.Invalid, accepted: 0 };
              }
              jumpAllowed = false;
              expectedSequence = event.sequence + 1;
            } else {
              if (event.sequence < expectedSequence) {
                return { status: Zkp2Status.Invalid, accepted: 0 };
              }
              if (event.sequence > expectedSequence) {
                this.markOverflow();
                return { status: Zkp2Status.Overflow, accepted: 0 };
              }
              expectedSequence += 1;
            }
            expectedTime = event.time;
            normalized.push(event);
          }

          const free = this.config.events - this.queue.length;
          const count = Math.min(normalized.length, free);
          for (let index = 0; index < count; index += 1) {
            const event = normalized[index];
            if (event === undefined) {
              continue;
            }
            this.queue.push(event);
            this.applyPressed(event);
            this.lastSequence = event.sequence;
            this.lastTime = event.time;
          }
          if (count > 0) {
            this.allowJump = false;
          }
          if (count < normalized.length) {
            return { status: Zkp2Status.Again, accepted: count };
          }
          return { status: Zkp2Status.Ok, accepted: count };
        }

        /** 显式报告不可恢复丢失；在 snapshot 清除失步前停止普通交付。 */
        reportOverflow(): StatusResult {
          this.markOverflow();
          return { status: Zkp2Status.Overflow };
        }

        read(limit: number): KeyboardReadResult {
          if (!isPositiveSafe(limit)) {
            return { status: Zkp2Status.Invalid, events: [] };
          }
          if (this.overflowed) {
            return { status: Zkp2Status.Overflow, events: [] };
          }
          if (this.queue.length === 0) {
            return { status: Zkp2Status.Again, events: [] };
          }
          const count = Math.min(limit, this.queue.length);
          const removed = this.queue.splice(0, count);
          return { status: Zkp2Status.Ok, events: removed };
        }

        /** 读取截点与当前按下键列表，按 (seat,key) 升序（保留重复项），并清除失步。 */
        snapshot(): KeyboardSnapshotResult {
          const pressed = this.pressed
            .map((item: PressedKey): PressedKey => ({ seat: item.seat, key: item.key }))
            .sort((left: PressedKey, right: PressedKey): number => {
              const seatOrder = left.seat - right.seat;
              return seatOrder !== 0 ? seatOrder : left.key - right.key;
            });
          const result: KeyboardSnapshotResult = {
            status: Zkp2Status.Ok,
            sequence: this.lastSequence,
            pressed,
          };
          this.overflowed = false;
          if (this.resync) {
            this.allowJump = true;
            this.resync = false;
          }
          return result;
        }
      }

      export function createKeyboardEventQueue(options?: KeyboardOptions): KeyboardEventQueue {
        return new KeyboardEventQueue(options);
      }

      /** ZKP2 单事件线格式：6 个 u64 + 文本长度 u64 + 严格 UTF-8 字节。 */
      export function serializeKeyboardEvent(event: KeyboardEvent): Uint8Array {
        const status = validateKeyboardFields(
          event.sequence,
          event.time,
          event.seat,
          event.key,
          event.action,
          event.modifiers,
          event.text,
          Number.MAX_SAFE_INTEGER,
        );
        if (status !== Zkp2Status.Ok) {
          throw new RangeError("[ZerOS.Hardware.Keyboard.InputProtocol] 键盘事件字段不合法");
        }
        const bytes = new Uint8Array(56 + event.text.length);
        const view = new DataView(bytes.buffer);
        view.setBigUint64(0, BigInt(event.sequence), true);
        view.setBigUint64(8, BigInt(event.time), true);
        view.setBigUint64(16, BigInt(event.seat), true);
        view.setBigUint64(24, BigInt(event.key), true);
        view.setBigUint64(32, BigInt(event.action), true);
        view.setBigUint64(40, BigInt(event.modifiers), true);
        view.setBigUint64(48, BigInt(event.text.length), true);
        bytes.set(event.text, 56);
        return bytes;
      }

      export function parseKeyboardEvent(bytes: Uint8Array): KeyboardParseResult {
        if (bytes.length < 56) {
          return { status: Zkp2Status.Invalid, event: null };
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const sequence = safeNumberFromBigInt(view.getBigUint64(0, true));
        const time = safeNumberFromBigInt(view.getBigUint64(8, true));
        const seat = safeNumberFromBigInt(view.getBigUint64(16, true));
        const key = safeNumberFromBigInt(view.getBigUint64(24, true));
        const action = safeNumberFromBigInt(view.getBigUint64(32, true));
        const modifiers = safeNumberFromBigInt(view.getBigUint64(40, true));
        if (
          sequence === null || time === null || seat === null
          || key === null || action === null || modifiers === null
        ) {
          return { status: Zkp2Status.Overflow, event: null };
        }
        const textLength = safeNumberFromBigInt(view.getBigUint64(48, true));
        if (textLength === null) {
          return { status: Zkp2Status.Overflow, event: null };
        }
        if (textLength !== bytes.length - 56) {
          return { status: Zkp2Status.Invalid, event: null };
        }
        const text = bytes.slice(56);
        const status = validateKeyboardFields(
          sequence,
          time,
          seat,
          key,
          action,
          modifiers,
          text,
          Number.MAX_SAFE_INTEGER,
        );
        if (status !== Zkp2Status.Ok) {
          return { status, event: null };
        }
        return {
          status: Zkp2Status.Ok,
          event: { sequence, time, seat, key, action, modifiers, text },
        };
      }
    }

    /* ---------------------------------------------------------------------- */
    /* 3. ZPP2 指针协议核心                                                    */
    /* ---------------------------------------------------------------------- */

    export namespace Pointer {
      export const Zpp2Protocol = "ZPP2" as const;

      export const Zpp2Status = {
        Ok: 0,
        Invalid: 1,
        Unsupported: 2,
        Overflow: 5,
        Again: 7,
        Stale: 9,
        NotFound: 10,
      } as const;

      export const Zpp2DefaultEvents = 4096;
      export const Zpp2DefaultPointers = 32;

      export type PointerScalar = bigint | number;

      export interface PointerOptions {
        readonly events?: number;
        readonly pointers?: number;
      }

      export interface PointerConfig {
        readonly events: number;
        readonly pointers: number;
      }

      export interface PointerEventInput {
        readonly sequence: number;
        readonly time: number;
        readonly pointer: number;
        readonly output: number;
        readonly epoch: number;
        readonly x: PointerScalar;
        readonly y: PointerScalar;
        readonly dx: PointerScalar;
        readonly dy: PointerScalar;
        readonly wheelX: PointerScalar;
        readonly wheelY: PointerScalar;
        readonly buttons: number;
      }

      export interface PointerEvent {
        readonly sequence: number;
        readonly time: number;
        readonly pointer: number;
        readonly output: number;
        readonly epoch: number;
        readonly x: bigint;
        readonly y: bigint;
        readonly dx: bigint;
        readonly dy: bigint;
        readonly wheelX: bigint;
        readonly wheelY: bigint;
        readonly buttons: number;
      }

      export interface StatusResult {
        readonly status: number;
      }

      export interface PointerPushResult {
        readonly status: number;
        readonly accepted: number;
      }

      export interface PointerReadResult {
        readonly status: number;
        readonly events: readonly PointerEvent[];
      }

      export interface PointerSnapshotResult {
        readonly status: number;
        readonly sequence: number;
        readonly active: readonly PointerEvent[];
      }

      export interface PointerParseResult {
        readonly status: number;
        readonly event: PointerEvent | null;
      }

      interface QueuedPointerEvent {
        readonly event: PointerEvent;
        readonly coalescable: boolean;
      }

      function validatePointerEvent(event: PointerEvent, maxPointers: number): number {
        if (!isPositiveSafe(event.sequence) || !isNonNegativeSafe(event.time)) {
          return Zpp2Status.Invalid;
        }
        if (!isPositiveSafe(event.pointer) || event.pointer > maxPointers) {
          return Zpp2Status.Invalid;
        }
        if (!isPositiveSafe(event.output) || !isPositiveSafe(event.epoch)) {
          return Zpp2Status.Invalid;
        }
        if (
          !isInt64(event.x) || !isInt64(event.y)
          || !isInt64(event.dx) || !isInt64(event.dy)
          || !isInt64(event.wheelX) || !isInt64(event.wheelY)
        ) {
          return Zpp2Status.Invalid;
        }
        if (!isNonNegativeSafe(event.buttons)) {
          return Zpp2Status.Invalid;
        }
        return Zpp2Status.Ok;
      }

      function normalizePointerInput(
        input: PointerEventInput,
        maxPointers: number,
      ): PointerParseResult {
        const x = normalizePointerScalar(input.x);
        const y = normalizePointerScalar(input.y);
        const dx = normalizePointerScalar(input.dx);
        const dy = normalizePointerScalar(input.dy);
        const wheelX = normalizePointerScalar(input.wheelX);
        const wheelY = normalizePointerScalar(input.wheelY);
        if (x === null || y === null || dx === null || dy === null || wheelX === null || wheelY === null) {
          return { status: Zpp2Status.Invalid, event: null };
        }
        const event: PointerEvent = {
          sequence: input.sequence,
          time: input.time,
          pointer: input.pointer,
          output: input.output,
          epoch: input.epoch,
          x,
          y,
          dx,
          dy,
          wheelX,
          wheelY,
          buttons: input.buttons,
        };
        const status = validatePointerEvent(event, maxPointers);
        if (status !== Zpp2Status.Ok) {
          return { status, event: null };
        }
        return { status: Zpp2Status.Ok, event };
      }

      function isPureMove(event: PointerEvent): boolean {
        return event.wheelX === 0n && event.wheelY === 0n;
      }

      function copyPointerEvent(event: PointerEvent): PointerEvent {
        return {
          sequence: event.sequence,
          time: event.time,
          pointer: event.pointer,
          output: event.output,
          epoch: event.epoch,
          x: event.x,
          y: event.y,
          dx: event.dx,
          dy: event.dy,
          wheelX: event.wheelX,
          wheelY: event.wheelY,
          buttons: event.buttons,
        };
      }

      export class PointerEventQueue {
        readonly config: PointerConfig;

        private readonly queue: QueuedPointerEvent[] = [];
        private readonly active = new Map<number, PointerEvent>();
        private lastSourceSequence = 0;
        private lastSourceTime = -1;
        private nextOutputSequence = 1;
        private overflowed = false;
        private resync = false;
        private allowJump = false;

        constructor(options: PointerOptions = {}) {
          const events = options.events ?? Zpp2DefaultEvents;
          const pointers = options.pointers ?? Zpp2DefaultPointers;
          if (!isPositiveSafe(events) || !isPositiveSafe(pointers)) {
            throw new RangeError("[ZerOS.Hardware.Keyboard.InputProtocol] events 与 pointers 必须为正整数");
          }
          this.config = { events, pointers };
        }

        get queuedCount(): number {
          return this.queue.length;
        }

        private markOverflow(): void {
          this.queue.length = 0;
          this.overflowed = true;
          this.resync = true;
        }

        /**
         * 接收一批指针事件。整批先校验；同指针同屏同代同键的连续纯移动合并：
         * 保留末坐标与时间、增量精确相加，沿用队尾已分配的序号（不消耗新序号）。
         * 按键变化、滚轮、输出/代变化的事件作为边界，不与相邻移动合并。
         */
        pushBatch(events: readonly PointerEventInput[]): PointerPushResult {
          if (this.overflowed) {
            return { status: Zpp2Status.Overflow, accepted: 0 };
          }
          let expectedSource = this.lastSourceSequence + 1;
          let expectedTime = this.lastSourceTime;
          let jumpAllowed = this.allowJump;
          const normalized: PointerEvent[] = [];
          for (const input of events) {
            const result = normalizePointerInput(input, this.config.pointers);
            if (result.event === null) {
              return { status: result.status, accepted: 0 };
            }
            const event = result.event;
            if (event.time < expectedTime) {
              return { status: Zpp2Status.Invalid, accepted: 0 };
            }
            if (jumpAllowed) {
              if (event.sequence <= this.lastSourceSequence) {
                return { status: Zpp2Status.Invalid, accepted: 0 };
              }
              jumpAllowed = false;
              expectedSource = event.sequence + 1;
            } else {
              if (event.sequence < expectedSource) {
                return { status: Zpp2Status.Invalid, accepted: 0 };
              }
              if (event.sequence > expectedSource) {
                this.markOverflow();
                return { status: Zpp2Status.Overflow, accepted: 0 };
              }
              expectedSource += 1;
            }
            expectedTime = event.time;
            normalized.push(event);
          }

          let accepted = 0;
          for (const incoming of normalized) {
            const previous = this.active.get(incoming.pointer);
            const boundary = previous !== undefined
              && (
                previous.buttons !== incoming.buttons
                || previous.output !== incoming.output
                || previous.epoch !== incoming.epoch
              );
            const move = !boundary && isPureMove(incoming);
            const tail = this.queue.length > 0 ? this.queue[this.queue.length - 1] : undefined;
            if (
              tail !== undefined && tail.coalescable && move
              && tail.event.pointer === incoming.pointer
              && tail.event.output === incoming.output
              && tail.event.epoch === incoming.epoch
              && tail.event.buttons === incoming.buttons
            ) {
              const mergedDx = tail.event.dx + incoming.dx;
              const mergedDy = tail.event.dy + incoming.dy;
              if (!isInt64(mergedDx) || !isInt64(mergedDy)) {
                return { status: Zpp2Status.Overflow, accepted };
              }
              const merged: PointerEvent = {
                sequence: tail.event.sequence,
                time: incoming.time,
                pointer: tail.event.pointer,
                output: tail.event.output,
                epoch: tail.event.epoch,
                x: incoming.x,
                y: incoming.y,
                dx: mergedDx,
                dy: mergedDy,
                wheelX: tail.event.wheelX,
                wheelY: tail.event.wheelY,
                buttons: tail.event.buttons,
              };
              this.queue[this.queue.length - 1] = { event: merged, coalescable: true };
              this.active.set(merged.pointer, merged);
              this.lastSourceSequence = incoming.sequence;
              this.lastSourceTime = incoming.time;
              accepted += 1;
              continue;
            }
            if (this.queue.length >= this.config.events) {
              if (accepted > 0) {
                this.allowJump = false;
              }
              return { status: Zpp2Status.Again, accepted };
            }
            const outputEvent: PointerEvent = {
              sequence: this.nextOutputSequence,
              time: incoming.time,
              pointer: incoming.pointer,
              output: incoming.output,
              epoch: incoming.epoch,
              x: incoming.x,
              y: incoming.y,
              dx: incoming.dx,
              dy: incoming.dy,
              wheelX: incoming.wheelX,
              wheelY: incoming.wheelY,
              buttons: incoming.buttons,
            };
            this.nextOutputSequence += 1;
            this.queue.push({ event: outputEvent, coalescable: move });
            this.active.set(outputEvent.pointer, outputEvent);
            this.lastSourceSequence = incoming.sequence;
            this.lastSourceTime = incoming.time;
            accepted += 1;
          }
          if (accepted > 0) {
            this.allowJump = false;
          }
          if (accepted < normalized.length) {
            return { status: Zpp2Status.Again, accepted };
          }
          return { status: Zpp2Status.Ok, accepted };
        }

        /** 显式报告不可恢复丢失；在 snapshot 清除失步前停止普通交付。 */
        reportOverflow(): StatusResult {
          this.markOverflow();
          return { status: Zpp2Status.Overflow };
        }

        read(limit: number): PointerReadResult {
          if (!isPositiveSafe(limit)) {
            return { status: Zpp2Status.Invalid, events: [] };
          }
          if (this.overflowed) {
            return { status: Zpp2Status.Overflow, events: [] };
          }
          if (this.queue.length === 0) {
            return { status: Zpp2Status.Again, events: [] };
          }
          const count = Math.min(limit, this.queue.length);
          const removed = this.queue.splice(0, count);
          return {
            status: Zpp2Status.Ok,
            events: removed.map((item: QueuedPointerEvent): PointerEvent => item.event),
          };
        }

        /** 读取截点与所有活动指针最后状态（按 pointer 升序），并清除失步。 */
        snapshot(): PointerSnapshotResult {
          const active = [...this.active.values()]
            .sort((left: PointerEvent, right: PointerEvent): number => left.pointer - right.pointer)
            .map((event: PointerEvent): PointerEvent => copyPointerEvent(event));
          const result: PointerSnapshotResult = {
            status: Zpp2Status.Ok,
            sequence: this.nextOutputSequence - 1,
            active,
          };
          this.overflowed = false;
          if (this.resync) {
            this.allowJump = true;
            this.resync = false;
          }
          return result;
        }
      }

      export function createPointerEventQueue(options?: PointerOptions): PointerEventQueue {
        return new PointerEventQueue(options);
      }

      /** ZPP2 单事件线格式：固定 12 个小端字（96 B）。 */
      export function serializePointerEvent(event: PointerEvent): Uint8Array {
        const status = validatePointerEvent(event, Number.MAX_SAFE_INTEGER);
        if (status !== Zpp2Status.Ok) {
          throw new RangeError("[ZerOS.Hardware.Keyboard.InputProtocol] 指针事件字段不合法");
        }
        const bytes = new Uint8Array(96);
        const view = new DataView(bytes.buffer);
        view.setBigUint64(0, BigInt(event.sequence), true);
        view.setBigUint64(8, BigInt(event.time), true);
        view.setBigUint64(16, BigInt(event.pointer), true);
        view.setBigUint64(24, BigInt(event.output), true);
        view.setBigUint64(32, BigInt(event.epoch), true);
        view.setBigInt64(40, event.x, true);
        view.setBigInt64(48, event.y, true);
        view.setBigInt64(56, event.dx, true);
        view.setBigInt64(64, event.dy, true);
        view.setBigInt64(72, event.wheelX, true);
        view.setBigInt64(80, event.wheelY, true);
        view.setBigUint64(88, BigInt(event.buttons), true);
        return bytes;
      }

      export function parsePointerEvent(bytes: Uint8Array): PointerParseResult {
        if (bytes.length !== 96) {
          return { status: Zpp2Status.Invalid, event: null };
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const sequence = safeNumberFromBigInt(view.getBigUint64(0, true));
        const time = safeNumberFromBigInt(view.getBigUint64(8, true));
        const pointer = safeNumberFromBigInt(view.getBigUint64(16, true));
        const output = safeNumberFromBigInt(view.getBigUint64(24, true));
        const epoch = safeNumberFromBigInt(view.getBigUint64(32, true));
        const buttons = safeNumberFromBigInt(view.getBigUint64(88, true));
        if (
          sequence === null || time === null || pointer === null
          || output === null || epoch === null || buttons === null
        ) {
          return { status: Zpp2Status.Overflow, event: null };
        }
        const event: PointerEvent = {
          sequence,
          time,
          pointer,
          output,
          epoch,
          x: view.getBigInt64(40, true),
          y: view.getBigInt64(48, true),
          dx: view.getBigInt64(56, true),
          dy: view.getBigInt64(64, true),
          wheelX: view.getBigInt64(72, true),
          wheelY: view.getBigInt64(80, true),
          buttons,
        };
        const status = validatePointerEvent(event, Number.MAX_SAFE_INTEGER);
        if (status !== Zpp2Status.Ok) {
          return { status, event: null };
        }
        return { status: Zpp2Status.Ok, event };
      }
    }
  }
}
