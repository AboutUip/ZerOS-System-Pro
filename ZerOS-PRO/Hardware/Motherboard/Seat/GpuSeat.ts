/**
 * @module ZerOS.Hardware.Motherboard.GpuSeat
 * @description 主板上的显卡座
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 坐上显卡线程，等它做完 Clear / Plot 自检。
 * Present 时把副本原样交回主板调度。这里不读像素，也不写面板。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 坐座与 Present
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as BoardSupportRoot } from "../Config/BoardSupport";
import { ZerOS as MetricPageRoot } from "../Host/MetricPage";
import { ZerOS as ClockRoot } from "../../Clock/Bootstrap/HostClock";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as MailboxRoot } from "../Host/Mailbox";
import { ZerOS as QueuedRoot } from "../Host/QueuedWorker";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Motherboard {
      const seatPrefix = "[ZerOS.Hardware.Motherboard.GpuSeat]";
      const PanelSize = MailboxRoot.Hardware.Motherboard.MailMessage.PanelSize;
      const PanelFollow = MailboxRoot.Hardware.Motherboard.MailMessage.PanelFollow;
      const writeMetric = MetricPageRoot.Hardware.Motherboard.writeMetric;
      const traceBuffer = TracePageRoot.Hardware.Diagnostics.traceBuffer;

      let gpuWorker: Worker | null = null;
      let softwareGpu = false;

      /** 页面 ?gpu=software 只影响显卡线程选路，不改协议或客机服务列表。 */
      export function setSoftwareGpu(enabled: boolean): void {
        softwareGpu = enabled;
      }

      /**
       * 显卡线程一次只能有一个 onmessage。
       * 以前每次等待都把这个函数换掉。监督核正在等一批矩形时，固件或下一次呈现再等，
       * 前一个等待就收不到回复，写终端的系统调用会空等直到超时，目录已经画出来，提示符却不回来。
       * 这里改成一条监听、一队等待。回复交给第一个认领它的等待，别的等待继续留着。
       */
      interface GpuWaiter {
        readonly requestId: number;
        accept: (record: Record<string, unknown>) => boolean;
        resolve: (record: Record<string, unknown>) => void;
        reject: (error: Error) => void;
        timer: number;
      }

      const gpuWaiters: GpuWaiter[] = [];
      let gpuHooked = false;
      let nextGpuRequestId = 1;

      function allocateGpuRequestId(): number {
        const id = nextGpuRequestId;
        nextGpuRequestId += 1;
        if (nextGpuRequestId > 0x7fffffff) {
          nextGpuRequestId = 1;
        }
        return id;
      }
      let gpuWidth = 0;
      let gpuHeight = 0;
      let gpuMemoryBytes = 0;
      let gpuHertz = 0;
      let gpuExecuted = 0;
      let gpuId = "";
      let gpuVendor = "";
      let gpuProtocol = "";

      /** 坐稳之后留给查询指令读。频率和已完成条数随每次回答更新。 */
      export function gpuInfo(): {
        readonly width: number;
        readonly height: number;
        readonly memoryBytes: number;
        readonly hertz: number;
        readonly executed: number;
        readonly id: string;
        readonly vendor: string;
        readonly protocol: string;
      } {
        return {
          width: gpuWidth,
          height: gpuHeight,
          memoryBytes: gpuMemoryBytes,
          hertz: gpuHertz,
          executed: gpuExecuted,
          id: gpuId,
          vendor: gpuVendor,
          protocol: gpuProtocol,
        };
      }

      /**
       * 换帧成功时，查询用的宽高跟着变，并请页面把显示器调成同一尺寸。
       * 没有这两个字段的回答保持原来的面板。
       */
      function noteFrame(record: Record<string, unknown>): void {
        /* 宽高为 0、第三参数为 1 的加速命令。页面自己去量客户区，这里还没有新帧。 */
        if (record["followArm"] === true) {
          globalThis.postMessage({ kind: PanelFollow });
          return;
        }
        const width = record["frameWidth"];
        const height = record["frameHeight"];
        if (typeof width !== "number" || typeof height !== "number") {
          return;
        }
        gpuWidth = width;
        gpuHeight = height;
        /* 宽高先不写进查询页。页面把画布换成这个尺寸之后，notePanel 才发布。
           客机若提前看到新边，会在画布被清空之前交一帧，尺寸对不上就被丢掉，画面一直黑到下一次按键。 */
        const follow = record["follow"] === true;
        const ticket = record["ticket"];
        const note: Record<string, unknown> = { kind: PanelSize, width, height, follow };
        if (typeof ticket === "number" && Number.isInteger(ticket)) {
          note["ticket"] = ticket;
        }
        globalThis.postMessage(note);
      }

      function notePace(record: Record<string, unknown>): void {
        const hertz = record["hertz"];
        const executed = record["executed"];
        if (typeof hertz === "number") {
          gpuHertz = hertz;
        }
        if (typeof executed === "number") {
          gpuExecuted = executed;
        }
        publishGpu();
      }

      /** 频率和显存记在查询页上。宽高由面板落地时发布，避免客机早于画布换帧。 */
      function publishGpu(): void {
        writeMetric(3, 5, 0, BigInt(gpuMemoryBytes));
        writeMetric(3, 6, 0, BigInt(gpuHertz));
        writeMetric(3, 7, 0, BigInt(gpuExecuted));
      }

      function asRecord(data: unknown): Record<string, unknown> | null {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return null;
        }
        return data as Record<string, unknown>;
      }

      function hookGpu(worker: Worker): void {
        if (gpuHooked) {
          return;
        }
        gpuHooked = true;
        worker.addEventListener("message", (event: MessageEvent): void => {
          const record = asRecord(event.data as unknown);
          if (record === null) {
            return;
          }
          /* 页面发起的换帧不走客核心的等待队列，避免把下一条 ok 领走。 */
          if (record["kind"] === "host-resized") {
            noteFrame(record);
            return;
          }
          if (record["kind"] === "fault" && typeof record["message"] === "string") {
            const replyId = record["requestId"];
            const index = typeof replyId === "number" && Number.isInteger(replyId)
              ? gpuWaiters.findIndex((waiter): boolean => waiter.requestId === replyId)
              : 0;
            if (index < 0 || index >= gpuWaiters.length) {
              return;
            }
            const waiter = gpuWaiters[index];
            if (waiter === undefined) {
              return;
            }
            gpuWaiters.splice(index, 1);
            clearTimeout(waiter.timer);
            waiter.reject(new Error(record["message"]));
            return;
          }
          const replyId = record["requestId"];
          let index = -1;
          if (typeof replyId === "number" && Number.isInteger(replyId)) {
            index = gpuWaiters.findIndex((waiter): boolean => waiter.requestId === replyId && waiter.accept(record));
          }
          if (index < 0) {
            index = gpuWaiters.findIndex((waiter): boolean => waiter.accept(record)
              && (waiter.requestId === -1 || typeof replyId !== "number"));
          }
          if (index < 0) {
            return;
          }
          const waiter = gpuWaiters[index];
          if (waiter === undefined) {
            return;
          }
          gpuWaiters.splice(index, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(record);
        });
      }

      function waitMessage(
        worker: Worker,
        accept: (record: Record<string, unknown>) => boolean,
        timeoutMessage: string,
        timeoutMs = 30000,
        requestId = -1,
      ): Promise<Record<string, unknown>> {
        hookGpu(worker);
        return new Promise((resolve, reject): void => {
          const waiter = {
            requestId,
            accept,
            resolve,
            reject,
            timer: 0,
          };
          waiter.timer = setTimeout((): void => {
            const index = gpuWaiters.indexOf(waiter);
            if (index >= 0) {
              gpuWaiters.splice(index, 1);
            }
            reject(new Error(timeoutMessage));
          }, timeoutMs);
          gpuWaiters.push(waiter);
        });
      }

      /**
       * 坐上显卡并完成它自己的 Clear / Plot 自检。
       * 这一步不 Present。帧要等面板自检之后再交出。
       */
      export async function seatGpu(): Promise<void> {
        const supported = BoardSupportRoot.Hardware.Motherboard.SupportedGpuProtocols;
        const worker = QueuedRoot.Hardware.Motherboard.openGpuWorker();
        gpuWorker = worker;
        await waitMessage(
          worker,
          (record): boolean => record["kind"] === "ready",
          `${seatPrefix} the GPU thread is not ready`,
        );
        const bindId = allocateGpuRequestId();
        worker.postMessage({
          kind: "bind",
          supported,
          software: softwareGpu,
          clockOrigin: ClockRoot.Hardware.Clock.clockOrigin(),
          trace: traceBuffer(),
          requestId: bindId,
        });
        const seated = await waitMessage(
          worker,
          (record): boolean => record["kind"] === "seated",
          `${seatPrefix} the GPU is not seated`,
          30000,
          bindId,
        );
        const frameWidth = seated["frameWidth"];
        const frameHeight = seated["frameHeight"];
        if (typeof frameWidth !== "number" || typeof frameHeight !== "number") {
          throw new Error(`${seatPrefix} the GPU did not declare a frame size`);
        }
        const providerId = seated["providerId"];
        const providerVendor = seated["providerVendor"];
        const protocol = seated["protocol"];
        if (typeof providerId !== "string" || typeof providerVendor !== "string" || typeof protocol !== "string") {
          throw new Error(`${seatPrefix} the GPU did not declare an identity`);
        }
        gpuWidth = frameWidth;
        gpuHeight = frameHeight;
        const memoryBytes = seated["memoryBytes"];
        gpuMemoryBytes = typeof memoryBytes === "number" ? memoryBytes : 0;
        notePace(seated);
        gpuId = providerId;
        gpuVendor = providerVendor;
        gpuProtocol = protocol;
        const exerciseId = allocateGpuRequestId();
        worker.postMessage({ kind: "exercise", requestId: exerciseId });
        const exercised = await waitMessage(
          worker,
          (record): boolean => record["kind"] === "ok",
          `${seatPrefix} the GPU self-check did not finish`,
          30000,
          exerciseId,
        );
        notePace(exercised);
      }

      /**
       * 向显卡要一份 Present 副本。
       * 不检查像素值。尺寸和像素数组原样返回给页面侧。
       */
      export async function presentFrame(): Promise<{
        readonly frameWidth: number;
        readonly frameHeight: number;
        readonly pixels: Uint32Array;
      }> {
        const worker = gpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} the GPU is not seated yet`);
        }
        const requestId = allocateGpuRequestId();
        worker.postMessage({ kind: "present", requestId });
        const frame = await waitMessage(
          worker,
          (record): boolean => record["kind"] === "frame",
          `${seatPrefix} the GPU did not present a frame`,
          30000,
          requestId,
        );
        const frameWidth = frame["frameWidth"];
        const frameHeight = frame["frameHeight"];
        const pixels = frame["pixels"];
        if (typeof frameWidth !== "number" || typeof frameHeight !== "number" || !(pixels instanceof Uint32Array)) {
          throw new Error(`${seatPrefix} the frame copy is incomplete`);
        }
        notePace(frame);
        return { frameWidth, frameHeight, pixels };
      }

      /**
       * 向显卡要当前画面。加速器画过时是一张位图，否则仍是像素副本。
       * 两种都带尺寸。调用方负责把位图或像素缓冲转交给页面，不能两边都留着。
       */
      export async function presentSurface(): Promise<{
        readonly frameWidth: number;
        readonly frameHeight: number;
        readonly originX: number;
        readonly originY: number;
        readonly scroll: readonly number[];
        readonly pixels: Uint32Array | null;
        readonly bitmap: ImageBitmap | null;
      }> {
        const worker = gpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} the GPU is not seated yet`);
        }
        const requestId = allocateGpuRequestId();
        worker.postMessage({ kind: "present", view: true, requestId });
        const frame = await waitMessage(
          worker,
          (record): boolean => record["kind"] === "frame",
          `${seatPrefix} the GPU did not present a picture`,
          30000,
          requestId,
        );
        const frameWidth = frame["frameWidth"];
        const frameHeight = frame["frameHeight"];
        const bitmap = frame["bitmap"];
        const pixels = frame["pixels"];
        const originX = frame["originX"];
        const originY = frame["originY"];
        const scroll = frame["scroll"];
        if (typeof frameWidth !== "number" || typeof frameHeight !== "number") {
          throw new Error(`${seatPrefix} the picture size is incomplete`);
        }
        notePace(frame);
        const patchX = typeof originX === "number" ? originX : 0;
        const patchY = typeof originY === "number" ? originY : 0;
        const bands = Array.isArray(scroll) ? scroll.filter((item): item is number => typeof item === "number") : [];
        if (bitmap instanceof ImageBitmap) {
          return { frameWidth, frameHeight, originX: patchX, originY: patchY, scroll: bands, pixels: null, bitmap };
        }
        if (pixels instanceof Uint32Array) {
          return { frameWidth, frameHeight, originX: 0, originY: 0, scroll: [], pixels, bitmap: null };
        }
        throw new Error(`${seatPrefix} the frame is incomplete`);
      }

      function readSurface(frame: Record<string, unknown>): {
        readonly frameWidth: number;
        readonly frameHeight: number;
        readonly originX: number;
        readonly originY: number;
        readonly scroll: readonly number[];
        readonly pixels: Uint32Array | null;
        readonly bitmap: ImageBitmap | null;
      } {
        const frameWidth = frame["frameWidth"];
        const frameHeight = frame["frameHeight"];
        const bitmap = frame["bitmap"];
        const pixels = frame["pixels"];
        const originX = frame["originX"];
        const originY = frame["originY"];
        const scroll = frame["scroll"];
        if (typeof frameWidth !== "number" || typeof frameHeight !== "number") {
          throw new Error(`${seatPrefix} the picture size is incomplete`);
        }
        notePace(frame);
        const patchX = typeof originX === "number" ? originX : 0;
        const patchY = typeof originY === "number" ? originY : 0;
        const bands = Array.isArray(scroll) ? scroll.filter((item): item is number => typeof item === "number") : [];
        if (bitmap instanceof ImageBitmap) {
          return { frameWidth, frameHeight, originX: patchX, originY: patchY, scroll: bands, pixels: null, bitmap };
        }
        if (pixels instanceof Uint32Array) {
          return { frameWidth, frameHeight, originX: 0, originY: 0, scroll: [], pixels, bitmap: null };
        }
        throw new Error(`${seatPrefix} the frame is incomplete`);
      }

      /**
       * 把这一帧交给显卡。accepted 在提交完成时结束，frame 在副本交回时结束。
       * 下一次呈现可以在副本交回之前发出。画布只有一张时，显卡自己等上一张位图被拿走。
       */
      export function beginHandoff(commands?: readonly Record<string, unknown>[]): {
        readonly accepted: Promise<void>;
        readonly frame: Promise<{
          readonly frameWidth: number;
          readonly frameHeight: number;
          readonly originX: number;
          readonly originY: number;
          readonly scroll: readonly number[];
          readonly pixels: Uint32Array | null;
          readonly bitmap: ImageBitmap | null;
        }>;
      } {
        const worker = gpuWorker;
        if (worker === null) {
          const missing = Promise.reject(new Error(`${seatPrefix} the GPU is not seated yet`));
          return { accepted: missing, frame: missing };
        }
        const requestId = allocateGpuRequestId();
        const accepted = waitMessage(
          worker,
          (record): boolean => record["kind"] === "accepted",
          `${seatPrefix} the GPU did not accept the picture`,
          30000,
          requestId,
        ).then((): void => undefined);
        const frame = accepted.then((): Promise<{
          readonly frameWidth: number;
          readonly frameHeight: number;
          readonly originX: number;
          readonly originY: number;
          readonly scroll: readonly number[];
          readonly pixels: Uint32Array | null;
          readonly bitmap: ImageBitmap | null;
        }> => {
          return waitMessage(
            worker,
            (record): boolean => record["kind"] === "frame",
            `${seatPrefix} the GPU did not present a picture`,
            30000,
            requestId,
          ).then((pict) => readSurface(pict));
        });
        worker.postMessage({
          kind: "present",
          view: true,
          handoff: true,
          commands: commands ?? [],
          requestId,
        });
        return { accepted, frame };
      }

      /**
       * 页面在 auto 时把客户区宽高送进显卡线程。
       * 不等待。结果以 host-resized 回来，再转成面板尺寸。
       */
      export function postHostResize(width: number, height: number, ticket: number): void {
        const worker = gpuWorker;
        if (worker === null || !Number.isInteger(width) || !Number.isInteger(height) || !Number.isInteger(ticket)) {
          return;
        }
        worker.postMessage({ kind: "host-resize", width, height, ticket });
      }

      /**
       * 一条显卡命令的答复。普通命令只有数值；ZGP2 计算还带回写回客机内存的输出字节。
       */
      export interface GpuCommandReply {
        readonly value: number | null;
        readonly bytes: Uint8Array | null;
      }

      /**
       * 把一条显卡命令原样送进显卡线程。
       * clear / plot / character 成功时只等 ok，不读像素。
       */
      export async function applyGpuCommand(record: Record<string, unknown>): Promise<GpuCommandReply> {
        const worker = gpuWorker;
        const gpuOp = record["gpuOp"];
        if (worker === null || typeof gpuOp !== "string") {
          throw new Error(`${seatPrefix} the gpu command is incomplete`);
        }
        const requestId = allocateGpuRequestId();
        if (gpuOp === "clear") {
          worker.postMessage({ kind: "clear", pixel: record["pixel"], requestId });
        } else if (gpuOp === "plot") {
          worker.postMessage({ kind: "plot", x: record["x"], y: record["y"], pixel: record["pixel"], requestId });
        } else if (gpuOp === "character") {
          worker.postMessage({
            kind: "character",
            x: record["x"],
            y: record["y"],
            code: record["code"],
            foreground: record["foreground"],
            background: record["background"],
            requestId,
          });
        } else if (
          gpuOp === "box"
          || gpuOp === "text"
          || gpuOp === "align"
          || gpuOp === "paint"
          || gpuOp === "glyph"
          || gpuOp === "scale"
          || gpuOp === "drop"
          || gpuOp === "compose"
          || gpuOp === "hertz"
          || gpuOp === "metric"
          || gpuOp === "load"
          || gpuOp === "store"
          || gpuOp === "accel"
        ) {
          worker.postMessage({ ...record, kind: gpuOp, requestId });
        } else {
          throw new Error(`${seatPrefix} the gpu command was not recognized`);
        }
        const quick = gpuOp === "character" || gpuOp === "glyph" || gpuOp === "clear" || gpuOp === "plot"
          || gpuOp === "box" || gpuOp === "text" || gpuOp === "paint";
        const reply = await waitMessage(
          worker,
          (message): boolean => message["kind"] === "ok",
          `${seatPrefix} the gpu command did not finish`,
          quick ? 400 : 30000,
          requestId,
        );
        const id = reply["id"];
        notePace(reply);
        noteFrame(reply);
        const rawBytes = reply["bytes"];
        const bytes = rawBytes instanceof Uint8Array ? rawBytes.slice() : null;
        if (typeof id === "number") {
          return { value: id, bytes };
        }
        const value = reply["value"];
        if (typeof value === "number") {
          return { value, bytes };
        }
        return { value: null, bytes };
      }

      /**
       * 把一队已经填好整数的显卡命令一次送进显卡线程。
       * 显卡按原顺序做完，只回答一次。命令本身仍是一条一条的，像素和现在相同。
       */
      export async function applyGpuBatch(commands: readonly Record<string, unknown>[]): Promise<void> {
        const worker = gpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} the GPU is not seated yet`);
        }
        const requestId = allocateGpuRequestId();
        worker.postMessage({ kind: "batch", commands, requestId });
        const reply = await waitMessage(
          worker,
          (message): boolean => message["kind"] === "ok",
          `${seatPrefix} the GPU batch did not finish`,
          30000,
          requestId,
        );
        notePace(reply);
        noteFrame(reply);
      }

      /**
       * Queue a GPU batch in FIFO order without waiting for the GPU worker.
       * Later GPU messages posted by this seat follow it in the same queue, so
       * presents and readbacks keep their submission order.
       */
      export function queueGpuBatch(commands: readonly Record<string, unknown>[]): void {
        const worker = gpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} the GPU is not seated yet`);
        }
        const requestId = allocateGpuRequestId();
        worker.postMessage({ kind: "batch", commands, requestId });
      }

      /** G3-R 验收只读诊断：取显卡线程里的字形/纹理/GPU/队列/预算计数。 */
      export async function readGpuDiagnostics(): Promise<Record<string, unknown> | null> {
        const worker = gpuWorker;
        if (worker === null) {
          return null;
        }
        const requestId = allocateGpuRequestId();
        worker.postMessage({ kind: "diagnostics", requestId });
        const reply = await waitMessage(
          worker,
          (message): boolean => message["kind"] === "diagnostics",
          `${seatPrefix} the GPU diagnostics did not finish`,
          30000,
          requestId,
        );
        return asRecord(reply["data"]);
      }

      /** G3-R 验收钩子：模拟真实 device.lost 并等待重建前的销毁完成。 */
      export async function debugLoseGpuDevice(): Promise<Record<string, unknown>> {
        const worker = gpuWorker;
        if (worker === null) {
          throw new Error(`${seatPrefix} the GPU is not seated yet`);
        }
        const requestId = allocateGpuRequestId();
        worker.postMessage({ kind: "debug-lose-device", requestId });
        const reply = await waitMessage(
          worker,
          (message): boolean => message["kind"] === "ok",
          `${seatPrefix} the GPU device loss did not finish`,
          30000,
          requestId,
        );
        return reply;
      }
    }
  }
}
