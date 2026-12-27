/**
 * @module ZerOS.Hardware.Display.DisplaySwapchain
 * @description ZDP2 三面交换链与前后台队列（纯 TypeScript，无 DOM/GPU 依赖）。
 *
 * - 每个输出独立拥有 3 个轮换 surface；连续 present 按 0→1→2→0 轮换。
 * - 前台队列只保留最新一帧；被覆盖的旧前台帧计为丢弃。
 * - 后台队列合并脏区（并集）并只保留最新一帧；旧后台脏区不会丢。
 * - 未被 latch 的旧 ticket 在再次 present 时由协议核心终结，feedback 返回 visible=0，
 *   把“旧帧丢弃”显式反馈给调用方。
 * - 所有状态推进仍由 DisplayProtocolCore 校验代/epoch/fence/锁/损伤并集。
 */

import { ZerOS as ProtocolRoot } from "./DisplayProtocol";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      const createDisplayProtocolCore = ProtocolRoot.Hardware.Display.createDisplayProtocolCore;
      const unionDamageRects = ProtocolRoot.Hardware.Display.unionDamageRects;
      const Zdp2Status = ProtocolRoot.Hardware.Display.Zdp2Status;
      type DamageRect = ProtocolRoot.Hardware.Display.DamageRect;
      type FeedbackResult = ProtocolRoot.Hardware.Display.FeedbackResult;
      type PendingInfo = ProtocolRoot.Hardware.Display.PendingInfo;
      type ModeResult = ProtocolRoot.Hardware.Display.ModeResult;
      type StatusResult = ProtocolRoot.Hardware.Display.StatusResult;

      export const SwapchainSurfaceCount = 3 as const;

      export interface SwapchainOptions {
        readonly outputs?: number;
        readonly edge?: number;
        readonly pixels?: number;
        readonly frames?: number;
        readonly nowNs?: () => number;
      }

      export interface SwapchainFrame<T> {
        readonly sequence: number;
        readonly kind: "foreground" | "background";
        readonly payload: T;
        readonly damage: readonly DamageRect[];
        readonly queuedAtNs: number;
      }

      export interface SwapchainSurface {
        readonly output: number;
        readonly index: number;
        readonly id: string;
        state: "free" | "presented";
        ticket: number;
        fence: number;
        sequence: number;
      }

      export interface SwapchainPresentResult<T> {
        readonly status: number;
        readonly ticket: number;
        readonly fence: number;
        readonly surfaceIndex: number;
        readonly surfaceId: string;
        readonly frame: SwapchainFrame<T> | null;
        readonly damage: readonly DamageRect[];
        readonly discardedQueuedFrames: number;
        readonly supersededTicket: number;
      }

      export interface SwapchainCompleteResult {
        readonly status: number;
        readonly ticket: number;
        readonly feedback: FeedbackResult;
      }

      export interface SwapchainStats {
        readonly submittedForeground: number;
        readonly submittedBackground: number;
        readonly presentedForeground: number;
        readonly presentedBackground: number;
        readonly discardedQueuedFrames: number;
        readonly supersededTickets: number;
        readonly latchedTickets: number;
      }

      interface OutputState<T> {
        configured: boolean;
        width: number;
        height: number;
        epoch: number;
        cursor: number;
        foreground: SwapchainFrame<T> | null;
        background: SwapchainFrame<T> | null;
        readonly surfaces: SwapchainSurface[];
      }

      export class DisplaySwapchain<T = Uint32Array> {
        private readonly protocol: ReturnType<typeof createDisplayProtocolCore>;
        private readonly outputs: Map<number, OutputState<T>>;
        private readonly nowFn: () => number;
        private nextFence = 1;
        private nextSequence = 1;
        private submittedForeground = 0;
        private submittedBackground = 0;
        private presentedForeground = 0;
        private presentedBackground = 0;
        private discardedQueuedFrames = 0;
        private supersededTickets = 0;
        private latchedTickets = 0;

        public constructor(options: SwapchainOptions = {}) {
          const outputs = options.outputs ?? 1;
          const frames = options.frames ?? Math.max(4, outputs);
          const protocolOptions: {
            outputs: number;
            frames: number;
            edge?: number;
            pixels?: number;
            nowNs?: () => number;
          } = { outputs, frames };
          if (options.edge !== undefined) {
            protocolOptions.edge = options.edge;
          }
          if (options.pixels !== undefined) {
            protocolOptions.pixels = options.pixels;
          }
          if (options.nowNs !== undefined) {
            protocolOptions.nowNs = options.nowNs;
          }
          this.protocol = createDisplayProtocolCore(protocolOptions);
          this.nowFn = options.nowNs ?? ((): number => Math.round(performance.now() * 1e6));
          this.outputs = new Map();
          for (let id = 1; id <= outputs; id += 1) {
            const surfaces: SwapchainSurface[] = [];
            for (let index = 0; index < SwapchainSurfaceCount; index += 1) {
              surfaces.push({
                output: id,
                index,
                id: `out${String(id)}-swap${String(index)}`,
                state: "free",
                ticket: 0,
                fence: 0,
                sequence: 0,
              });
            }
            this.outputs.set(id, {
              configured: false,
              width: 0,
              height: 0,
              epoch: 0,
              cursor: 0,
              foreground: null,
              background: null,
              surfaces,
            });
          }
        }

        public configure(output: number, width: number, height: number): { readonly status: number; readonly epoch: number } {
          const state = this.outputOf(output);
          if (state === null) {
            return { status: Zdp2Status.Invalid, epoch: 0 };
          }
          const configured = this.protocol.configure(output, width, height);
          if (configured.status !== Zdp2Status.Ok) {
            return configured;
          }
          state.configured = true;
          state.width = width;
          state.height = height;
          state.epoch = configured.epoch;
          state.cursor = 0;
          state.foreground = null;
          state.background = null;
          for (const surface of state.surfaces) {
            surface.state = "free";
            surface.ticket = 0;
            surface.fence = 0;
            surface.sequence = 0;
          }
          return configured;
        }

        public setPeriod(output: number, periodNs: number): StatusResult {
          return this.protocol.setPeriod(output, periodNs);
        }

        public epochOf(output: number): number {
          return this.outputOf(output)?.epoch ?? 0;
        }

        public mode(output: number): ModeResult {
          return this.protocol.mode(output);
        }

        public pending(output: number): PendingInfo {
          return this.protocol.pending(output);
        }

        public feedback(ticket: number): FeedbackResult {
          return this.protocol.feedback(ticket);
        }

        public surfaces(output: number): readonly SwapchainSurface[] {
          const state = this.outputOf(output);
          return state === null ? [] : state.surfaces.map((surface) => ({ ...surface }));
        }

        /** 提交前台帧：只留最新一帧，被覆盖的旧前台帧丢弃并计入统计；跨过的损伤取并集。 */
        public submitForeground(output: number, payload: T, damage: readonly DamageRect[] = []): number {
          const state = this.requireOutput(output);
          let merged = damage;
          if (state.foreground !== null) {
            merged = unionDamageRects([...state.foreground.damage, ...damage]);
            this.discardedQueuedFrames += 1;
          }
          const frame: SwapchainFrame<T> = {
            sequence: this.nextSequence++,
            kind: "foreground",
            payload,
            damage: merged.map((rect) => ({ ...rect })),
            queuedAtNs: this.now(),
          };
          state.foreground = frame;
          this.submittedForeground += 1;
          return frame.sequence;
        }

        /** 提交后台合成帧：旧后台帧被替换时把脏区并集带到新帧。 */
        public submitBackground(output: number, payload: T, damage: readonly DamageRect[] = []): number {
          const state = this.requireOutput(output);
          let merged = damage;
          if (state.background !== null) {
            merged = unionDamageRects([...state.background.damage, ...damage]);
            this.discardedQueuedFrames += 1;
          }
          const frame: SwapchainFrame<T> = {
            sequence: this.nextSequence++,
            kind: "background",
            payload,
            damage: merged.map((rect) => ({ ...rect })),
            queuedAtNs: this.now(),
          };
          state.background = frame;
          this.submittedBackground += 1;
          return frame.sequence;
        }

        /**
         * 从该输出轮换到下一个三面槽位并呈现队首帧（前台优先）。
         * 未 latch 的旧 pending ticket 会被协议核心终结为 visible=0，结果里返回 supersededTicket。
         */
        public presentNext(output: number): SwapchainPresentResult<T> {
          const state = this.outputOf(output);
          if (state?.configured !== true) {
            return this.emptyPresent(Zdp2Status.Stale);
          }
          const frame = state.foreground ?? state.background;
          if (frame === null) {
            return this.emptyPresent(Zdp2Status.Again);
          }
          const previousPending = this.protocol.pending(output).ticket;
          const surface = state.surfaces[state.cursor] ?? state.surfaces[0];
          if (surface === undefined) {
            return this.emptyPresent(Zdp2Status.Invalid);
          }
          const fence = this.nextFence;
          const presented = this.protocol.present(
            output,
            state.epoch,
            { id: surface.id, width: state.width, height: state.height, format: "RGBA8" },
            fence,
            frame.damage,
          );
          if (presented.status !== Zdp2Status.Ok) {
            return this.emptyPresent(presented.status);
          }
          this.nextFence += 1;
          if (frame.kind === "foreground") {
            state.foreground = null;
            this.presentedForeground += 1;
          } else {
            state.background = null;
            this.presentedBackground += 1;
          }
          if (previousPending !== 0 && previousPending !== presented.ticket) {
            this.supersededTickets += 1;
            const old = state.surfaces.find((item) => item.ticket === previousPending);
            if (old !== undefined) {
              old.state = "free";
              old.ticket = 0;
            }
          }
          surface.state = "presented";
          surface.ticket = presented.ticket;
          surface.fence = fence;
          surface.sequence = frame.sequence;
          state.cursor = (state.cursor + 1) % SwapchainSurfaceCount;
          /* 协议核心把被替代 pending ticket 的损伤并入了新 ticket，返回同一份归一化并集。 */
          const damage = this.protocol.pending(output).damage;
          return {
            status: Zdp2Status.Ok,
            ticket: presented.ticket,
            fence,
            surfaceIndex: surface.index,
            surfaceId: surface.id,
            frame,
            damage,
            discardedQueuedFrames: this.discardedQueuedFrames,
            supersededTicket: previousPending,
          };
        }

        /** 提交 fence 并 latch 该输出当前 pending ticket，释放对应三面槽位。 */
        public completePresent(output: number, fence: number, timestampNs?: number): SwapchainCompleteResult {
          const state = this.outputOf(output);
          if (state === null) {
            return { status: Zdp2Status.Invalid, ticket: 0, feedback: { status: Zdp2Status.Invalid, visible: 0, timestamp: 0 } };
          }
          const signaled = this.protocol.signalFence(fence);
          if (signaled.status !== Zdp2Status.Ok) {
            return { status: signaled.status, ticket: 0, feedback: this.protocol.feedback(0) };
          }
          const latched = this.protocol.latch(output, timestampNs);
          if (latched.status !== Zdp2Status.Ok) {
            return { status: latched.status, ticket: latched.ticket, feedback: this.protocol.feedback(latched.ticket) };
          }
          this.latchedTickets += 1;
          const surface = state.surfaces.find((item) => item.ticket === latched.ticket);
          if (surface !== undefined) {
            surface.state = "free";
          }
          return {
            status: Zdp2Status.Ok,
            ticket: latched.ticket,
            feedback: this.protocol.feedback(latched.ticket),
          };
        }

        public stats(): SwapchainStats {
          return {
            submittedForeground: this.submittedForeground,
            submittedBackground: this.submittedBackground,
            presentedForeground: this.presentedForeground,
            presentedBackground: this.presentedBackground,
            discardedQueuedFrames: this.discardedQueuedFrames,
            supersededTickets: this.supersededTickets,
            latchedTickets: this.latchedTickets,
          };
        }

        private outputOf(output: number): OutputState<T> | null {
          return this.outputs.get(output) ?? null;
        }

        private requireOutput(output: number): OutputState<T> {
          const state = this.outputOf(output);
          if (state?.configured !== true) {
            throw new RangeError("[ZerOS.Hardware.Display.DisplaySwapchain] output is not configured");
          }
          return state;
        }

        private now(): number {
          return this.nowFn();
        }

        private emptyPresent(status: number): SwapchainPresentResult<T> {
          return {
            status,
            ticket: 0,
            fence: 0,
            surfaceIndex: -1,
            surfaceId: "",
            frame: null,
            damage: [],
            discardedQueuedFrames: this.discardedQueuedFrames,
            supersededTicket: 0,
          };
        }
      }
    }
  }
}
