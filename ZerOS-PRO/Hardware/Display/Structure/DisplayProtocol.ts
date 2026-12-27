/**
 * @module ZerOS.Hardware.Display.DisplayProtocol
 * @description ZDP2 显示输出协议纯 TypeScript 参考核心
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 多输出、代（epoch）、损伤区域、surface 锁、fence 顺序与呈现反馈。
 * 不接触 DOM，也不绑定真实 GPU 或时钟；调度方用 signalFence/latch 推进状态。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 常量与类型
 *   2. 几何/编码辅助
 *   3. 显示协议核心
 */

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      /* ------------------------------------------------------------------ */
      /* 1. 常量与类型                                                       */
      /* ------------------------------------------------------------------ */

      export const Zdp2Protocol = "ZDP2" as const;

      export const Zdp2Status = {
        Ok: 0,
        Invalid: 1,
        Unsupported: 2,
        Overflow: 5,
        Again: 7,
        Busy: 8,
        Stale: 9,
        NotFound: 10,
      } as const;

      export interface DisplayConfig {
        readonly outputs: number;
        readonly edge: number;
        readonly pixels: number;
        readonly frames: number;
      }

      export interface DisplayProtocolOptions {
        readonly outputs?: number;
        readonly edge?: number;
        readonly pixels?: number;
        readonly frames?: number;
        readonly feedbackSource?: boolean;
        readonly nowNs?: () => number;
      }

      /** 半开损伤矩形 [x, x+w) × [y, y+h)，左上原点。 */
      export interface DamageRect {
        readonly x: number;
        readonly y: number;
        readonly w: number;
        readonly h: number;
      }

      export interface DisplaySurfaceInfo {
        readonly id: number | string;
        readonly width: number;
        readonly height: number;
        readonly format?: "RGBA8";
      }

      export type DisplaySurface = number | DisplaySurfaceInfo;

      export interface StatusResult {
        readonly status: number;
      }

      export interface ConfigureResult {
        readonly status: number;
        readonly epoch: number;
      }

      export interface PresentResult {
        readonly status: number;
        readonly ticket: number;
      }

      export interface FeedbackResult {
        readonly status: number;
        readonly visible: number;
        readonly timestamp: number;
      }

      export interface ModeResult {
        readonly status: number;
        readonly epoch: number;
        readonly width: number;
        readonly height: number;
        readonly period: number;
      }

      export interface PendingInfo {
        readonly status: number;
        readonly ticket: number;
        readonly epoch: number;
        readonly fence: number;
        readonly fenceComplete: boolean;
        readonly damage: readonly DamageRect[];
      }

      export interface LatchResult {
        readonly status: number;
        readonly ticket: number;
      }

      export interface HotSwitchResult {
        readonly status: number;
        readonly superseded: number;
      }

      export interface DecodeDamageResult {
        readonly status: number;
        readonly rects: readonly DamageRect[];
      }

      /* ------------------------------------------------------------------ */
      /* 2. 几何/编码辅助                                                    */
      /* ------------------------------------------------------------------ */

      function isPositiveSafe(value: number): boolean {
        return Number.isSafeInteger(value) && value > 0;
      }

      function isNonNegativeSafe(value: number): boolean {
        return Number.isSafeInteger(value) && value >= 0;
      }

      function damageArea(rects: readonly DamageRect[]): number {
        let total = 0;
        for (const rect of rects) {
          total += rect.w * rect.h;
        }
        return total;
      }

      /**
       * 求矩形并集并归一化为不相交矩形，按 y 再 x 升序。
       * 使用坐标压缩扫描线，避免按像素建表。
       */
      export function unionDamageRects(rects: readonly DamageRect[]): readonly DamageRect[] {
        if (rects.length === 0) {
          return [];
        }
        const xSet = new Set<number>();
        const ySet = new Set<number>();
        for (const rect of rects) {
          xSet.add(rect.x);
          xSet.add(rect.x + rect.w);
          ySet.add(rect.y);
          ySet.add(rect.y + rect.h);
        }
        const xs = [...xSet].sort((left: number, right: number): number => left - right);
        const ys = [...ySet].sort((left: number, right: number): number => left - right);
        const result: { x: number; y: number; w: number; h: number }[] = [];
        for (let yi = 0; yi + 1 < ys.length; yi += 1) {
          const y0 = ys[yi];
          const y1 = ys[yi + 1];
          if (y0 === undefined || y1 === undefined) {
            continue;
          }
          const intervals: { x: number; w: number }[] = [];
          let openStart: number | null = null;
          let openEnd = 0;
          for (let xi = 0; xi + 1 < xs.length; xi += 1) {
            const x0 = xs[xi];
            const x1 = xs[xi + 1];
            if (x0 === undefined || x1 === undefined) {
              continue;
            }
            let covered = false;
            for (const rect of rects) {
              if (
                rect.x <= x0 && x1 <= rect.x + rect.w
                && rect.y <= y0 && y1 <= rect.y + rect.h
              ) {
                covered = true;
                break;
              }
            }
            if (covered) {
              openStart ??= x0;
              openEnd = x1;
            } else if (openStart !== null) {
              intervals.push({ x: openStart, w: openEnd - openStart });
              openStart = null;
            }
          }
          if (openStart !== null) {
            intervals.push({ x: openStart, w: openEnd - openStart });
          }
          for (const interval of intervals) {
            let extended = false;
            for (let index = result.length - 1; index >= 0; index -= 1) {
              const existed = result[index];
              if (existed === undefined) {
                continue;
              }
              if (existed.x === interval.x && existed.w === interval.w && existed.y + existed.h === y0) {
                existed.h += y1 - y0;
                extended = true;
                break;
              }
            }
            if (!extended) {
              result.push({ x: interval.x, y: y0, w: interval.w, h: y1 - y0 });
            }
          }
        }
        result.sort((left, right): number => {
          const vertical = left.y - right.y;
          return vertical !== 0 ? vertical : left.x - right.x;
        });
        return result;
      }

      function validateRect(rect: DamageRect, width: number, height: number): boolean {
        if (!Number.isSafeInteger(rect.x) || !Number.isSafeInteger(rect.y)
          || !Number.isSafeInteger(rect.w) || !Number.isSafeInteger(rect.h)) {
          return false;
        }
        if (rect.x < 0 || rect.y < 0 || rect.w < 1 || rect.h < 1) {
          return false;
        }
        return rect.x + rect.w <= width && rect.y + rect.h <= height;
      }

      function normalizeFrameDamage(
        damage: readonly DamageRect[],
        width: number,
        height: number,
      ): { readonly ok: boolean; readonly rects: readonly DamageRect[]; readonly full: boolean } {
        if (damage.length === 0) {
          const fullRect: DamageRect = { x: 0, y: 0, w: width, h: height };
          return { ok: true, rects: [fullRect], full: true };
        }
        for (const rect of damage) {
          if (!validateRect(rect, width, height)) {
            return { ok: false, rects: [], full: false };
          }
        }
        const rects = unionDamageRects(damage);
        const full = damageArea(rects) === width * height;
        return { ok: true, rects, full };
      }

      /** 把损伤字序列编码为每矩形 32 B（x,y,w,h 四个小端 u64）。 */
      export function encodeDamageRects(rects: readonly DamageRect[]): Uint8Array {
        const bytes = new Uint8Array(rects.length * 32);
        const view = new DataView(bytes.buffer);
        let offset = 0;
        for (const rect of rects) {
          for (const value of [rect.x, rect.y, rect.w, rect.h]) {
            if (!isNonNegativeSafe(value)) {
              throw new RangeError("[ZerOS.Hardware.Display.DisplayProtocol] 损伤字段超出安全无符号整数");
            }
            view.setBigUint64(offset, BigInt(value), true);
            offset += 8;
          }
        }
        return bytes;
      }

      export function decodeDamageRects(bytes: Uint8Array): DecodeDamageResult {
        if (bytes.length % 32 !== 0) {
          return { status: Zdp2Status.Invalid, rects: [] };
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const rects: DamageRect[] = [];
        const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
        for (let offset = 0; offset < bytes.length; offset += 32) {
          const values: number[] = [];
          for (let word = 0; word < 4; word += 1) {
            const raw = view.getBigUint64(offset + word * 8, true);
            if (raw > maxSafe) {
              return { status: Zdp2Status.Overflow, rects: [] };
            }
            values.push(Number(raw));
          }
          const x = values[0];
          const y = values[1];
          const w = values[2];
          const h = values[3];
          if (x === undefined || y === undefined || w === undefined || h === undefined) {
            return { status: Zdp2Status.Invalid, rects: [] };
          }
          rects.push({ x, y, w, h });
        }
        return { status: Zdp2Status.Ok, rects };
      }

      /* ------------------------------------------------------------------ */
      /* 3. 显示协议核心                                                     */
      /* ------------------------------------------------------------------ */

      interface OutputState {
        readonly id: number;
        configured: boolean;
        epochCounter: number;
        epoch: number;
        width: number;
        height: number;
        period: number;
        firstFrame: boolean;
        lastFence: number;
        lastLatchTime: number;
        pendingTicket: number;
        pendingDamage: readonly DamageRect[];
      }

      interface TicketState {
        readonly id: number;
        readonly output: number;
        readonly epoch: number;
        readonly surfaceKey: string;
        readonly fence: number;
        terminal: boolean;
        visible: number;
        timestamp: number;
      }

      /** Terminal ticket history is bounded; feedback for very old tickets expires. */
      const TicketHistoryMax = 4096;

      export class DisplayProtocolCore {
        readonly config: DisplayConfig;

        private readonly feedbackSource: boolean;
        private readonly nowFn: () => number;
        private readonly outputs: Map<number, OutputState>;
        private readonly tickets: Map<number, TicketState>;
        private readonly surfaceLocks: Map<string, number>;
        private readonly defaultClock: boolean;
        private clock = 0;
        private lastTimestamp = 0;
        private completedFence = -1;
        private nextTicket = 1;

        constructor(options: DisplayProtocolOptions = {}) {
          const config: DisplayConfig = {
            outputs: options.outputs ?? 2,
            edge: options.edge ?? 32768,
            pixels: options.pixels ?? 67108864,
            frames: options.frames ?? 4,
          };
          if (
            !isPositiveSafe(config.outputs)
            || !isPositiveSafe(config.edge)
            || !isPositiveSafe(config.pixels)
            || !isPositiveSafe(config.frames)
          ) {
            throw new RangeError("[ZerOS.Hardware.Display.DisplayProtocol] 配置字段必须为正整数");
          }
          this.config = config;
          this.feedbackSource = options.feedbackSource ?? true;
          this.defaultClock = options.nowNs === undefined;
          this.nowFn = options.nowNs ?? ((): number => 0);
          this.outputs = new Map();
          for (let id = 1; id <= config.outputs; id += 1) {
            this.outputs.set(id, {
              id,
              configured: false,
              epochCounter: 0,
              epoch: 0,
              width: 0,
              height: 0,
              period: 0,
              firstFrame: true,
              lastFence: -1,
              lastLatchTime: -1,
              pendingTicket: 0,
              pendingDamage: [],
            });
          }
          this.tickets = new Map();
          this.surfaceLocks = new Map();
        }

        private currentClock(): number {
          if (this.defaultClock) {
            this.clock += 1;
            return this.clock;
          }
          return this.nowFn();
        }

        private resolveTimestamp(explicit?: number): number {
          let candidate = explicit ?? this.currentClock();
          if (!isNonNegativeSafe(candidate)) {
            candidate = this.lastTimestamp;
          }
          if (candidate < this.lastTimestamp) {
            candidate = this.lastTimestamp;
          }
          this.lastTimestamp = candidate;
          return candidate;
        }

        private outputOf(id: number): OutputState | null {
          if (!isPositiveSafe(id) || id > this.config.outputs) {
            return null;
          }
          return this.outputs.get(id) ?? null;
        }

        private pendingTicketCount(): number {
          let count = 0;
          for (const output of this.outputs.values()) {
            if (output.pendingTicket !== 0) {
              count += 1;
            }
          }
          return count;
        }

        /** 结束并丢弃当前待呈现帧，返回是否需要继承其损伤并集。 */
        private terminatePending(output: OutputState, timestamp: number, carryDamage: boolean): readonly DamageRect[] {
          const damage = carryDamage ? output.pendingDamage : [];
          const ticketId = output.pendingTicket;
          if (ticketId !== 0) {
            const ticket = this.tickets.get(ticketId);
            if (ticket !== undefined && !ticket.terminal) {
              ticket.terminal = true;
              ticket.visible = 0;
              ticket.timestamp = timestamp;
            }
            if (ticket !== undefined && this.surfaceLocks.get(ticket.surfaceKey) === ticketId) {
              this.surfaceLocks.delete(ticket.surfaceKey);
            }
          }
          output.pendingTicket = 0;
          output.pendingDamage = [];
          return damage;
        }

        private surfaceKeyOf(surface: DisplaySurface, output: OutputState): string | null {
          if (typeof surface === "number") {
            if (!isNonNegativeSafe(surface)) {
              return null;
            }
            return `n:${surface.toString()}`;
          }
          const id = surface.id;
          if (typeof id === "number") {
            if (!isPositiveSafe(id)) {
              return null;
            }
          } else if (id.length === 0) {
            return null;
          }
          if (!isPositiveSafe(surface.width) || !isPositiveSafe(surface.height)) {
            return null;
          }
          if (surface.width !== output.width || surface.height !== output.height) {
            return null;
          }
          const format: string | undefined = surface.format;
          if (format !== undefined && format !== "RGBA8") {
            return null;
          }
          const idText = typeof id === "string" ? id : id.toString();
          return `o:${idText}`;
        }

        configure(output: number, width: number, height: number): ConfigureResult {
          const state = this.outputOf(output);
          if (state === null) {
            return { status: Zdp2Status.Invalid, epoch: 0 };
          }
          if (!isPositiveSafe(width) || !isPositiveSafe(height)) {
            return { status: Zdp2Status.Invalid, epoch: 0 };
          }
          if (width > this.config.edge || height > this.config.edge) {
            return { status: Zdp2Status.Invalid, epoch: 0 };
          }
          const area = width * height;
          if (!Number.isSafeInteger(area) || area > this.config.pixels) {
            return { status: Zdp2Status.Invalid, epoch: 0 };
          }
          if (state.pendingTicket !== 0) {
            this.terminatePending(state, this.resolveTimestamp(), false);
          }
          state.epochCounter += 1;
          state.epoch = state.epochCounter;
          state.width = width;
          state.height = height;
          state.period = 0;
          state.firstFrame = true;
          state.lastFence = -1;
          state.lastLatchTime = -1;
          state.pendingDamage = [];
          state.configured = true;
          return { status: Zdp2Status.Ok, epoch: state.epoch };
        }

        present(
          output: number,
          epoch: number,
          surface: DisplaySurface,
          fence: number,
          damage: readonly DamageRect[],
        ): PresentResult {
          const state = this.outputOf(output);
          if (state === null) {
            return { status: Zdp2Status.Invalid, ticket: 0 };
          }
          if (!state.configured || !isPositiveSafe(epoch) || epoch !== state.epoch) {
            return { status: Zdp2Status.Stale, ticket: 0 };
          }
          const surfaceKey = this.surfaceKeyOf(surface, state);
          if (surfaceKey === null) {
            return { status: Zdp2Status.Invalid, ticket: 0 };
          }
          if (!isNonNegativeSafe(fence) || fence < state.lastFence) {
            return { status: Zdp2Status.Invalid, ticket: 0 };
          }
          const normalized = normalizeFrameDamage(damage, state.width, state.height);
          if (!normalized.ok) {
            return { status: Zdp2Status.Invalid, ticket: 0 };
          }
          if (state.firstFrame && !normalized.full) {
            return { status: Zdp2Status.Invalid, ticket: 0 };
          }
          const oldPending = state.pendingTicket;
          const lockOwner = this.surfaceLocks.get(surfaceKey);
          if (lockOwner !== undefined && lockOwner !== oldPending) {
            return { status: Zdp2Status.Busy, ticket: 0 };
          }
          if (oldPending === 0 && this.pendingTicketCount() >= this.config.frames) {
            return { status: Zdp2Status.Again, ticket: 0 };
          }

          let carriedDamage: readonly DamageRect[] = [];
          if (oldPending !== 0) {
            carriedDamage = this.terminatePending(state, this.resolveTimestamp(), true);
          }
          const combined = unionDamageRects([...carriedDamage, ...normalized.rects]);
          const ticketId = this.nextTicket;
          this.nextTicket += 1;
          const ticket: TicketState = {
            id: ticketId,
            output: state.id,
            epoch: state.epoch,
            surfaceKey,
            fence,
            terminal: false,
            visible: 0,
            timestamp: 0,
          };
          if (this.tickets.size >= TicketHistoryMax) {
            for (const [oldId, oldTicket] of this.tickets) {
              if (this.tickets.size < TicketHistoryMax) {
                break;
              }
              if (oldId !== ticketId && oldTicket.terminal) {
                this.tickets.delete(oldId);
              }
            }
          }
          this.tickets.set(ticketId, ticket);
          state.pendingTicket = ticketId;
          state.pendingDamage = combined;
          state.lastFence = fence;
          state.firstFrame = false;
          this.surfaceLocks.set(surfaceKey, ticketId);
          return { status: Zdp2Status.Ok, ticket: ticketId };
        }

        signalFence(fence: number): StatusResult {
          if (!isNonNegativeSafe(fence)) {
            return { status: Zdp2Status.Invalid };
          }
          if (fence < this.completedFence) {
            return { status: Zdp2Status.Invalid };
          }
          this.completedFence = fence;
          return { status: Zdp2Status.Ok };
        }

        latch(output: number, timestampNs?: number): LatchResult {
          const state = this.outputOf(output);
          if (state === null) {
            return { status: Zdp2Status.Invalid, ticket: 0 };
          }
          if (!state.configured) {
            return { status: Zdp2Status.Stale, ticket: 0 };
          }
          if (timestampNs !== undefined && !isNonNegativeSafe(timestampNs)) {
            return { status: Zdp2Status.Invalid, ticket: 0 };
          }
          const ticketId = state.pendingTicket;
          if (ticketId === 0) {
            return { status: Zdp2Status.Again, ticket: 0 };
          }
          const ticket = this.tickets.get(ticketId);
          if (ticket === undefined) {
            return { status: Zdp2Status.Again, ticket: 0 };
          }
          if (ticket.fence > this.completedFence) {
            return { status: Zdp2Status.Again, ticket: 0 };
          }
          const timestamp = this.resolveTimestamp(timestampNs);
          ticket.terminal = true;
          ticket.visible = 1;
          ticket.timestamp = timestamp;
          if (this.surfaceLocks.get(ticket.surfaceKey) === ticketId) {
            this.surfaceLocks.delete(ticket.surfaceKey);
          }
          if (state.lastLatchTime >= 0 && timestamp > state.lastLatchTime) {
            state.period = timestamp - state.lastLatchTime;
          }
          state.lastLatchTime = timestamp;
          state.pendingTicket = 0;
          state.pendingDamage = [];
          return { status: Zdp2Status.Ok, ticket: ticketId };
        }

        feedback(ticket: number): FeedbackResult {
          if (!this.feedbackSource) {
            return { status: Zdp2Status.Unsupported, visible: 0, timestamp: 0 };
          }
          const record = this.tickets.get(ticket);
          if (record === undefined) {
            return { status: Zdp2Status.NotFound, visible: 0, timestamp: 0 };
          }
          if (!record.terminal) {
            return { status: Zdp2Status.Again, visible: 0, timestamp: 0 };
          }
          return { status: Zdp2Status.Ok, visible: record.visible, timestamp: record.timestamp };
        }

        mode(output: number): ModeResult {
          const state = this.outputOf(output);
          if (state === null) {
            return { status: Zdp2Status.Invalid, epoch: 0, width: 0, height: 0, period: 0 };
          }
          if (!state.configured) {
            return { status: Zdp2Status.Ok, epoch: 0, width: 0, height: 0, period: 0 };
          }
          return {
            status: Zdp2Status.Ok,
            epoch: state.epoch,
            width: state.width,
            height: state.height,
            period: state.period,
          };
        }

        setPeriod(output: number, periodNs: number): StatusResult {
          const state = this.outputOf(output);
          if (state === null || !state.configured || !isNonNegativeSafe(periodNs)) {
            return { status: Zdp2Status.Invalid };
          }
          state.period = periodNs;
          return { status: Zdp2Status.Ok };
        }

        pending(output: number): PendingInfo {
          const state = this.outputOf(output);
          if (state === null) {
            return {
              status: Zdp2Status.Invalid,
              ticket: 0,
              epoch: 0,
              fence: 0,
              fenceComplete: false,
              damage: [],
            };
          }
          const ticketId = state.pendingTicket;
          if (ticketId === 0) {
            return {
              status: Zdp2Status.Ok,
              ticket: 0,
              epoch: state.epoch,
              fence: 0,
              fenceComplete: false,
              damage: [],
            };
          }
          const ticket = this.tickets.get(ticketId);
          const fence = ticket?.fence ?? 0;
          return {
            status: Zdp2Status.Ok,
            ticket: ticketId,
            epoch: ticket?.epoch ?? state.epoch,
            fence,
            fenceComplete: fence <= this.completedFence,
            damage: state.pendingDamage.map((rect: DamageRect): DamageRect => ({
              x: rect.x,
              y: rect.y,
              w: rect.w,
              h: rect.h,
            })),
          };
        }

        hotSwitch(output?: number): HotSwitchResult {
          if (output !== undefined) {
            const state = this.outputOf(output);
            if (state === null) {
              return { status: Zdp2Status.Invalid, superseded: 0 };
            }
            const superseded = this.resetOutput(state);
            return { status: Zdp2Status.Ok, superseded };
          }
          let superseded = 0;
          for (const state of this.outputs.values()) {
            superseded += this.resetOutput(state);
          }
          return { status: Zdp2Status.Ok, superseded };
        }

        private resetOutput(state: OutputState): number {
          let superseded = 0;
          if (state.pendingTicket !== 0) {
            this.terminatePending(state, this.resolveTimestamp(), false);
            superseded = 1;
          }
          state.configured = false;
          state.epoch = 0;
          state.width = 0;
          state.height = 0;
          state.period = 0;
          state.firstFrame = true;
          state.lastFence = -1;
          state.lastLatchTime = -1;
          state.pendingDamage = [];
          return superseded;
        }
      }

      export function createDisplayProtocolCore(options?: DisplayProtocolOptions): DisplayProtocolCore {
        return new DisplayProtocolCore(options);
      }
    }
  }
}
