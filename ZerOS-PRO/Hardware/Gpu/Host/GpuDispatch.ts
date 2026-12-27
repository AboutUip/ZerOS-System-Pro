/**
 * @module ZerOS.Hardware.Gpu.GpuDispatch
 * @description 显卡线程的消息调度
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 坐上 ActiveGpuProvider。Clear / Plot / Present 都在这条线程里完成。
 * Present 把副本交给主板。view 为真时优先交位图，否则交像素。
 * 一队不返回编号的命令在这里按顺序做完，只回答一次。
 * 本文件不导入显示器，也不导入内存实现。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 消息
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ActiveRoot } from "../ActiveProvider/Provider";
import { ZerOS as AccelRoot } from "../Bootstrap/WebGpuAccel";
import { ZerOS as RuntimeRoot } from "../Bootstrap/GpuRuntime";
import { ZerOS as FontBytesRoot } from "../Font/FontBytes";
import { ZerOS as FontSessionRoot } from "../Font/FontSession";
import { ZerOS as ClockRoot } from "../Bootstrap/GpuClock";
import { ZerOS as GpuSlotRoot } from "../../Motherboard/Slot/Gpu/GpuSlot";
import { ZerOS as GpuSelfCheckRoot } from "../Test/GpuSelfCheck";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      const provider = ActiveRoot.Hardware.Gpu.ActiveGpuProvider;
      const requireRealPresent = RuntimeRoot.Hardware.Gpu.requireRealPresent;
      const gpuProtocolSnapshot = RuntimeRoot.Hardware.Gpu.gpuProtocolSnapshot;
      const gpuProtocolLoseDevice = RuntimeRoot.Hardware.Gpu.gpuProtocolLoseDevice;
      const gpuProtocolDispatch = RuntimeRoot.Hardware.Gpu.gpuProtocolDispatch;
      const gpuProtocolReduce = RuntimeRoot.Hardware.Gpu.gpuProtocolReduce;
      const gpuComputeDispatch = RuntimeRoot.Hardware.Gpu.gpuComputeDispatch;
      const gpuComputeReduce = RuntimeRoot.Hardware.Gpu.gpuComputeReduce;
      const gpuProtocolDownloadFrame = RuntimeRoot.Hardware.Gpu.gpuProtocolDownloadFrame;
      const viewOrigin = AccelRoot.Hardware.Gpu.viewOrigin;
      const takeViewBands = AccelRoot.Hardware.Gpu.takeViewBands;
      const gpuNeedsSubmit = AccelRoot.Hardware.Gpu.gpuNeedsSubmit;
      const gpuSubmitCount = AccelRoot.Hardware.Gpu.gpuSubmitCount;
      const accelResourceSnapshot = AccelRoot.Hardware.Gpu.accelResourceSnapshot;
      const accelDeviceSnapshot = AccelRoot.Hardware.Gpu.accelDeviceSnapshot;
      const accelTransferSnapshot = AccelRoot.Hardware.Gpu.accelTransferSnapshot;
      const destroyAccelDevices = AccelRoot.Hardware.Gpu.destroyDevices;
      const prepareAccelBackend = AccelRoot.Hardware.Gpu.prepareAccelBackend;
      const accelBackendSnapshot = AccelRoot.Hardware.Gpu.accelBackendSnapshot;
      const machineFontStats = FontSessionRoot.Hardware.Gpu.machineFont;
      const stageFontBytes = FontBytesRoot.Hardware.Gpu.stageFontBytes;
      const adoptOrigin = ClockRoot.Hardware.Gpu.adoptOrigin;
      const GpuSlot = GpuSlotRoot.Hardware.Motherboard.Slot.GpuSlot;
      const runGpuSelfCheck = GpuSelfCheckRoot.Hardware.Gpu.runGpuSelfCheck;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const attachTracePage = TracePageRoot.Hardware.Diagnostics.attachTracePage;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const GpuPhase = TraceOpRoot.Hardware.Diagnostics.GpuPhase;
      const seatPrefix = "[ZerOS.Hardware.Motherboard.GpuSeat]";
      /** 与 gl::resize / gl::follow 同一条加速命令。 */
      const ResizeOp = 39;
      /** 客机 ZGP2 通用计算操作码，与 AccelOp.ComputeDispatch/ComputeReduce 一致。 */
      const ComputeDispatchOp = 44;
      const ComputeReduceOp = 45;
      const ComputeWorkItemsMax = 4194304;
      /**
       * 客程序正在把固定档交给显卡时大于 0。
       * 这段时间里页面的 auto 换帧先不排，免得窗口尺寸盖住用户刚选的预设。
       */
      let fixedPending = 0;
      /** 换帧按到达顺序做完。两条同时改帧会让后完成的那条把先选的尺寸盖掉。 */
      let resizeChain: Promise<void> = Promise.resolve();
      /** 显卡线程按消息到达顺序逐条处理，避免多个批次的屏幕状态交错。 */
      const messageQueue: (() => void | Promise<void>)[] = [];
      let messageBusy = false;
      let currentRequestId: number | undefined = undefined;
      /** 诊断计数：只由显卡线程更新，随 diagnostics 回包交回页面验收读取。 */
      let messagesHandled = 0;
      let faultsPosted = 0;
      let lastFault: string | null = null;
      let batchesHandled = 0;
      let batchesFailed = 0;
      let presentsAccepted = 0;
      let framesPosted = 0;

      function pumpMessages(): void {
        if (messageBusy) {
          return;
        }
        while (messageQueue.length > 0) {
          const work = messageQueue.shift();
          if (work === undefined) {
            return;
          }
          messageBusy = true;
          let result: void | Promise<void>;
          try {
            result = work();
          } catch {
            messageBusy = false;
            continue;
          }
          if (result !== undefined) {
            void result.then(
              (): void => {
                messageBusy = false;
                pumpMessages();
              },
              (): void => {
                messageBusy = false;
                pumpMessages();
              },
            );
            return;
          }
          messageBusy = false;
        }
      }

      function enqueueMessage(work: () => void | Promise<void>): void {
        messageQueue.push(work);
        pumpMessages();
      }

      function enqueueResize(work: () => Promise<void>): Promise<void> {
        const run = resizeChain.then(work, work);
        resizeChain = run.then((): void => undefined, (): void => undefined);
        return run;
      }

      /** 加速参数是浮点位型。只取有限数的整数部分，和显卡插头的读法相同。 */
      function accelInt(bits: bigint): number | null {
        const view = new DataView(new ArrayBuffer(8));
        view.setBigInt64(0, BigInt.asIntN(64, bits), true);
        const value = view.getFloat64(0, true);
        if (!Number.isFinite(value)) {
          return null;
        }
        return Math.trunc(value);
      }

      /** 地址与打包计数必须是精确有限整数，不用截断接受小数。 */
      function accelSafeInt(bits: bigint): number | null {
        const view = new DataView(new ArrayBuffer(8));
        view.setBigInt64(0, BigInt.asIntN(64, bits), true);
        const value = view.getFloat64(0, true);
        if (!Number.isSafeInteger(value)) {
          return null;
        }
        return value;
      }

      function decodeU32(bytes: Uint8Array): Uint32Array | null {
        if (bytes.byteLength % 4 !== 0) {
          return null;
        }
        if ((bytes.byteOffset & 3) === 0) {
          return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
        }
        const copy = new Uint32Array(bytes.byteLength / 4);
        new Uint8Array(copy.buffer).set(bytes);
        return copy;
      }

      function floatBits(value: number): bigint {
        const view = new DataView(new ArrayBuffer(8));
        view.setFloat64(0, value, true);
        return view.getBigInt64(0, true);
      }

      /** gl::follow：宽高 0，第三参数 1。只通知页面，不换帧。 */
      function isFollowArm(a: bigint, b: bigint, c: bigint): boolean {
        return accelInt(a) === 0 && accelInt(b) === 0 && accelInt(c) === 1;
      }
      /** 上一次 present 之后的场景和 accel 命令数；present 时清零。 */
      let sceneCommands = 0;
      let accelCommands = 0;
      /** 上一次 present 之后各阶段累计的微秒。 */
      let sceneMicros = 0;
      let accelMicros = 0;

      function addSceneMicros(started: number): void {
        sceneMicros += Math.max(0, (performance.now() - started) * 1000);
      }

      function addAccelMicros(started: number): void {
        accelMicros += Math.max(0, (performance.now() - started) * 1000);
      }

      function emitGpuPhase(phase: number, micros: number): void {
        const value = Math.max(0, Math.min(0x7fffffff, Math.floor(micros)));
        traceInstant(TraceOp.GpuPhase, TraceLayer.Host, -1, phase, value);
      }

      function asRecord(data: unknown): Record<string, unknown> | null {
        if (typeof data !== "object" || data === null || Array.isArray(data)) {
          return null;
        }
        return data as Record<string, unknown>;
      }

      function postFault(message: string, requestId: number | undefined = currentRequestId): void {
        faultsPosted += 1;
        lastFault = message;
        const record: Record<string, unknown> = { kind: "fault", message };
        if (requestId !== undefined) {
          record["requestId"] = requestId;
        }
        globalThis.postMessage(record);
      }

      function readSupported(record: Record<string, unknown>): string[] | null {
        const value = record["supported"];
        if (!Array.isArray(value)) {
          return null;
        }
        const supported: string[] = [];
        for (const item of value) {
          if (typeof item !== "string") {
            return null;
          }
          supported.push(item);
        }
        return supported;
      }

      function onBind(record: Record<string, unknown>): Promise<void> | void {
        /* 诊断页只在开启时从主板转来；关闭时这里是空，GPU 不碰任何共享内存。 */
        const trace = record["trace"];
        if (trace instanceof SharedArrayBuffer) {
          attachTracePage(trace);
        }
        const supported = readSupported(record);
        if (supported?.includes(provider.ActiveProtocol) !== true) {
          postFault(`${seatPrefix} board does not support the GPU protocol ${provider.ActiveProtocol}`);
          return;
        }
        GpuSlot.Bind(provider);
        if (GpuSlot.GetActive() !== provider) {
          postFault(`${seatPrefix} the GPU provider is not seated`);
          return;
        }
        const origin = record["clockOrigin"];
        if (typeof origin === "number") {
          adoptOrigin(origin);
        }
        const seated: Record<string, unknown> = {
          kind: "seated",
          frameWidth: provider.FrameWidth,
          frameHeight: provider.FrameHeight,
          providerId: provider.ProviderId,
          providerVendor: provider.ProviderVendor,
          protocol: provider.ActiveProtocol,
          memoryBytes: provider.MemoryBytes,
          hertz: provider.Hertz(),
          executed: provider.Executed(),
        };
        if (currentRequestId !== undefined) {
          seated["requestId"] = currentRequestId;
        }
        globalThis.postMessage(seated);
        if (typeof prepareAccelBackend !== "function") {
          return;
        }
        /* 后端探测在 seated 之后、exercise 之前完成；消息队列保证顺序。 */
        return prepareAccelBackend(record["software"] === true).then((): void => undefined);
      }

      function postOk(extra?: {
        readonly id?: number;
        readonly value?: number;
        readonly frameWidth?: number;
        readonly frameHeight?: number;
        readonly followArm?: boolean;
        readonly bytes?: Uint8Array;
      }): void {
        const message: Record<string, unknown> = {
          kind: "ok",
          hertz: provider.Hertz(),
          executed: provider.Executed(),
        };
        if (currentRequestId !== undefined) {
          message["requestId"] = currentRequestId;
        }
        if (extra?.id !== undefined) {
          message["id"] = extra.id;
        }
        if (extra?.value !== undefined) {
          message["value"] = extra.value;
        }
        if (extra?.frameWidth !== undefined) {
          message["frameWidth"] = extra.frameWidth;
        }
        if (extra?.frameHeight !== undefined) {
          message["frameHeight"] = extra.frameHeight;
        }
        if (extra?.followArm === true) {
          message["followArm"] = true;
        }
        if (extra?.bytes !== undefined) {
          message["bytes"] = extra.bytes;
        }
        globalThis.postMessage(message);
      }

      async function onExercise(): Promise<void> {
        try {
          await runGpuSelfCheck();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} GPU self-check failed`;
          postFault(message);
          return;
        }
        postOk();
      }

      /** 像素副本或位图，连同调用方已经抄下的原点交回主板。位图和像素缓冲都只转交一次。 */
      function postHeldFrame(
        view: ImageBitmap | Uint32Array,
        originX: number,
        originY: number,
        scroll: readonly number[],
        frameWidth: number,
        frameHeight: number,
        requestId: number | undefined,
      ): void {
        const hertz = provider.Hertz();
        const executed = provider.Executed();
        if (view instanceof ImageBitmap) {
          framesPosted += 1;
          const message: Record<string, unknown> = {
            kind: "frame",
            frameWidth,
            frameHeight,
            originX,
            originY,
            scroll,
            hertz,
            executed,
            bitmap: view,
          };
          if (requestId !== undefined) {
            message["requestId"] = requestId;
          }
          globalThis.postMessage(message, { transfer: [view] });
          return;
        }
        const buffer = view.buffer;
        if (!(buffer instanceof ArrayBuffer)) {
          postFault(`${seatPrefix} the present copy could not be transferred`, requestId);
          return;
        }
        framesPosted += 1;
        const message: Record<string, unknown> = { kind: "frame", frameWidth, frameHeight, hertz, executed, pixels: view };
        if (requestId !== undefined) {
          message["requestId"] = requestId;
        }
        globalThis.postMessage(message, { transfer: [buffer] });
      }

      /** 像素副本或位图，连同节拍一起交回主板。位图和像素缓冲都只转交一次。 */
      function postFrame(
        view: ImageBitmap | Uint32Array,
        frameWidth: number,
        frameHeight: number,
        requestId: number | undefined,
      ): void {
        const hertz = provider.Hertz();
        const executed = provider.Executed();
        const scroll = takeViewBands();
        if (view instanceof ImageBitmap) {
          framesPosted += 1;
          const origin = viewOrigin();
          const message: Record<string, unknown> = {
            kind: "frame",
            frameWidth,
            frameHeight,
            originX: origin.x,
            originY: origin.y,
            scroll,
            hertz,
            executed,
            bitmap: view,
          };
          if (requestId !== undefined) {
            message["requestId"] = requestId;
          }
          globalThis.postMessage(message, { transfer: [view] });
          return;
        }
        const buffer = view.buffer;
        if (!(buffer instanceof ArrayBuffer)) {
          postFault(`${seatPrefix} the present copy could not be transferred`, requestId);
          return;
        }
        framesPosted += 1;
        const message: Record<string, unknown> = { kind: "frame", frameWidth, frameHeight, hertz, executed, pixels: view };
        if (requestId !== undefined) {
          message["requestId"] = requestId;
        }
        globalThis.postMessage(message, { transfer: [buffer] });
      }

      /**
       * 页面主动要的 Present 仍是像素。
       * 客程序带 view 时优先要位图。启动画面那一次由主板不带 view，好让页面认出六个点。
       */
      async function onPresent(record: Record<string, unknown>): Promise<void> {
        const started = performance.now();
        const requestId = currentRequestId;
        try {
          /* 同一条消息里先画再提交。分开等批处理完成，会多一次显卡往返。 */
          const commands = record["commands"];
          if (Array.isArray(commands) && commands.length > 0) {
            const painted = await onBatch({ commands, quiet: true });
            if (painted !== true) {
              return;
            }
          }
          const frameWidth = provider.FrameWidth;
          const frameHeight = provider.FrameHeight;
          /* 一次 present 交回这一段场景和 accel 的命令数，随后清零。 */
          const sceneSince = sceneCommands;
          const accelSince = accelCommands;
          traceInstant(TraceOp.GpuStage, TraceLayer.Host, -1, sceneCommands, accelCommands);
          emitGpuPhase(GpuPhase.Compose, sceneMicros);
          emitGpuPhase(GpuPhase.Accel, accelMicros);
          sceneCommands = 0;
          accelCommands = 0;
          sceneMicros = 0;
          accelMicros = 0;
          /* 场景或加速命令有新增时，不能把上一帧再交出去。没有新像素才由运行时跳过提交。 */
          if (sceneSince !== 0 || accelSince !== 0) {
            requireRealPresent();
          }
          if (record["view"] === true && record["handoff"] === true && provider.HandoffView !== undefined) {
            const hand = provider.HandoffView();
            await hand.accepted;
            const origin = viewOrigin();
            const scroll = takeViewBands();
            const accepted: Record<string, unknown> = {
              kind: "accepted",
              frameWidth,
              frameHeight,
              hertz: provider.Hertz(),
              executed: provider.Executed(),
            };
            if (requestId !== undefined) {
              accepted["requestId"] = requestId;
            }
            presentsAccepted += 1;
            globalThis.postMessage(accepted);
            /* 位图晚一点交。这一拍先结束，下一帧才能接着画。
               拷贝命令已经进队列，后面的绘制排在它后面，不会改掉这一张。 */
            void hand.picture.then((picture): void => {
              postHeldFrame(picture, origin.x, origin.y, scroll, frameWidth, frameHeight, requestId);
            }, (error: unknown): void => {
              const message = error instanceof Error ? error.message : `${seatPrefix} present handoff failed`;
              postFault(message, requestId);
            });
            return;
          }
          if (record["view"] === true) {
            postFrame(await provider.PresentView(), frameWidth, frameHeight, requestId);
            return;
          }
          postFrame(await provider.Present(), frameWidth, frameHeight, requestId);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} present failed`;
          postFault(message, requestId);
        } finally {
          emitGpuPhase(GpuPhase.Capture, (performance.now() - started) * 1000);
        }
      }

      function readNumber(record: Record<string, unknown>, key: string): number | null {
        const value = record[key];
        if (typeof value !== "number" || !Number.isInteger(value)) {
          return null;
        }
        return value;
      }

      async function onClear(record: Record<string, unknown>): Promise<void> {
        const pixel = readNumber(record, "pixel");
        if (pixel === null) {
          postFault(`${seatPrefix} clear is missing a pixel`);
          return;
        }
        try {
          await provider.Clear(pixel);
          postOk();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} clear failed`;
          postFault(message);
        }
      }

      async function onPlot(record: Record<string, unknown>): Promise<void> {
        const x = readNumber(record, "x");
        const y = readNumber(record, "y");
        const pixel = readNumber(record, "pixel");
        if (x === null || y === null || pixel === null) {
          postFault(`${seatPrefix} plot is missing a coordinate or a pixel`);
          return;
        }
        try {
          await provider.Plot(x, y, pixel);
          postOk();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} plot failed`;
          postFault(message);
        }
      }

      async function onScene(record: Record<string, unknown>, kind: string): Promise<void> {
        sceneCommands += 1;
        const started = performance.now();
        try {
          if (kind === "box") {
            const parent = readNumber(record, "parent");
            const x = readNumber(record, "x");
            const y = readNumber(record, "y");
            const width = readNumber(record, "width");
            const height = readNumber(record, "height");
            const fill = readNumber(record, "fill");
            if (parent === null || x === null || y === null || width === null || height === null || fill === null) {
              postFault(`${seatPrefix} a box is missing arguments`);
              return;
            }
            const id = await provider.SpawnBox(parent, x, y, width, height, fill);
            postOk({ id });
            return;
          }
          if (kind === "text") {
            const parent = readNumber(record, "parent");
            const x = readNumber(record, "x");
            const y = readNumber(record, "y");
            const width = readNumber(record, "width");
            const height = readNumber(record, "height");
            if (parent === null || x === null || y === null || width === null || height === null) {
              postFault(`${seatPrefix} a text node is missing arguments`);
              return;
            }
            const id = await provider.SpawnText(parent, x, y, width, height);
            postOk({ id });
            return;
          }
          if (kind === "align") {
            const node = readNumber(record, "node");
            const alignX = readNumber(record, "alignX");
            const alignY = readNumber(record, "alignY");
            if (node === null || alignX === null || alignY === null) {
              postFault(`${seatPrefix} align is missing arguments`);
              return;
            }
            await provider.Align(node, alignX, alignY);
          } else if (kind === "paint") {
            const node = readNumber(record, "node");
            const foreground = readNumber(record, "foreground");
            const background = readNumber(record, "background");
            if (node === null || foreground === null || background === null) {
              postFault(`${seatPrefix} paint is missing arguments`);
              return;
            }
            await provider.Paint(node, foreground, background);
          } else if (kind === "glyph") {
            const node = readNumber(record, "node");
            const code = readNumber(record, "code");
            if (node === null || code === null) {
              postFault(`${seatPrefix} a glyph is missing arguments`);
              return;
            }
            await provider.Glyph(node, code);
          } else if (kind === "scale") {
            const node = readNumber(record, "node");
            const factor = readNumber(record, "scale");
            if (node === null || factor === null) {
              postFault(`${seatPrefix} scale is missing arguments`);
              return;
            }
            await provider.Scale(node, factor);
          } else if (kind === "drop") {
            const node = readNumber(record, "node");
            if (node === null) {
              postFault(`${seatPrefix} drop is missing a node`);
              return;
            }
            await provider.Drop(node);
          } else {
            await provider.Compose();
          }
          postOk();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} a node command failed`;
          postFault(message);
        } finally {
          addSceneMicros(started);
        }
      }

      async function onCharacter(record: Record<string, unknown>): Promise<void> {
        const x = readNumber(record, "x");
        const y = readNumber(record, "y");
        const code = readNumber(record, "code");
        const foreground = readNumber(record, "foreground");
        const background = readNumber(record, "background");
        if (x === null || y === null || code === null || foreground === null || background === null) {
          postFault(`${seatPrefix} character is missing arguments`);
          return;
        }
        try {
          await provider.Character(x, y, code, foreground, background);
          postOk();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} character failed`;
          postFault(message);
        }
      }
      async function onHertz(record: Record<string, unknown>): Promise<void> {
        const hertz = readNumber(record, "hertz");
        if (hertz === null) {
          postFault(`${seatPrefix} GPU hertz is missing an integer`);
          return;
        }
        try {
          await provider.SetHertz(hertz);
          postOk();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} GPU hertz failed`;
          postFault(message);
        }
      }

      async function onMetric(record: Record<string, unknown>): Promise<void> {
        const metricKind = readNumber(record, "metric");
        if (metricKind === null) {
          postFault(`${seatPrefix} a GPU metric is missing its kind`);
          return;
        }
        try {
          postOk({ value: await provider.Metric(metricKind) });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} a GPU metric failed`;
          postFault(message);
        }
      }

      async function onLoadByte(record: Record<string, unknown>): Promise<void> {
        const address = readNumber(record, "address");
        if (address === null) {
          postFault(`${seatPrefix} a video read is missing an address`);
          return;
        }
        try {
          postOk({ value: await provider.ReadByte(address) });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} a video read failed`;
          postFault(message);
        }
      }

      async function onStoreByte(record: Record<string, unknown>): Promise<void> {
        const address = readNumber(record, "address");
        const value = readNumber(record, "value");
        if (address === null || value === null) {
          postFault(`${seatPrefix} a video write is missing arguments`);
          return;
        }
        try {
          await provider.WriteByte(address, value);
          postOk();
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} a video write failed`;
          postFault(message);
        }
      }

      function readBits(record: Record<string, unknown>, key: string): bigint | null {
        const value = record[key];
        if (typeof value !== "bigint") {
          return null;
        }
        return value;
      }

      /**
       * 客机 ZGP2 通用计算入口。输入缓冲由执行核心从客机内存读出后挂在 bytes 上；
       * 这里走 live GpuProtocolHost 的 ZGP2 batch 执行，并把结果字节交回主板写回客机内存。
       */
      async function onComputeAccel(
        record: Record<string, unknown>,
        op: number,
        a: bigint,
        b: bigint,
        c: bigint,
        d: bigint,
      ): Promise<void> {
        const raw = record["bytes"];
        if (!(raw instanceof Uint8Array)) {
          throw new Error(`${seatPrefix} compute command is missing input bytes`);
        }
        const dstBit = accelSafeInt(a);
        if (dstBit === null || dstBit < 0 || dstBit % 8 !== 0) {
          throw new Error(`${seatPrefix} compute destination address is invalid`);
        }
        if (typeof record["computeDst"] === "number" && record["computeDst"] !== dstBit) {
          throw new Error(`${seatPrefix} compute destination address mismatch`);
        }
        if (op === ComputeDispatchOp) {
          const leftBit = accelSafeInt(b);
          const rightBit = accelSafeInt(c);
          const packed = accelSafeInt(d);
          if (leftBit === null || rightBit === null || packed === null || leftBit < 0 || rightBit < 0) {
            throw new Error(`${seatPrefix} dispatch arguments are invalid`);
          }
          if (leftBit % 8 !== 0 || rightBit % 8 !== 0 || packed < 4) {
            throw new Error(`${seatPrefix} dispatch addresses or parameters are invalid`);
          }
          const count = Math.floor(packed / 4);
          const opArg = packed - count * 4;
          if (count < 1 || count > ComputeWorkItemsMax || opArg < 0 || opArg > 3) {
            throw new Error(`${seatPrefix} dispatch count or op is invalid`);
          }
          if (raw.byteLength !== count * 8) {
            throw new Error(`${seatPrefix} dispatch input byte length does not match count`);
          }
          const left = decodeU32(raw.subarray(0, count * 4));
          const right = decodeU32(raw.subarray(count * 4));
          if (left === null || right === null) {
            throw new Error(`${seatPrefix} dispatch input buffers are misaligned`);
          }
          const computed = await gpuComputeDispatch(left, right, opArg);
          const out = new Uint8Array(computed.values.buffer, computed.values.byteOffset, computed.values.byteLength).slice();
          if (typeof record["computeBytes"] === "number" && record["computeBytes"] !== out.byteLength) {
            throw new Error(`${seatPrefix} dispatch output byte length mismatch`);
          }
          postOk({ value: out.byteLength, bytes: out });
          return;
        }
        const srcBit = accelSafeInt(b);
        const packed = accelSafeInt(c);
        if (srcBit === null || packed === null || srcBit < 0 || packed < 4 || srcBit % 8 !== 0) {
          throw new Error(`${seatPrefix} reduce arguments are invalid`);
        }
        const count = Math.floor(packed / 4);
        const opArg = packed - count * 4;
        if (count < 1 || count > ComputeWorkItemsMax || opArg < 0 || opArg > 3) {
          throw new Error(`${seatPrefix} reduce count or op is invalid`);
        }
        if (raw.byteLength !== count * 4) {
          throw new Error(`${seatPrefix} reduce input byte length does not match count`);
        }
        const values = decodeU32(raw);
        if (values === null) {
          throw new Error(`${seatPrefix} reduce input buffer is misaligned`);
        }
        const reduced = await gpuComputeReduce(values, opArg);
        const out = new Uint8Array(4);
        new DataView(out.buffer).setUint32(0, reduced.value, true);
        if (typeof record["computeBytes"] === "number" && record["computeBytes"] !== out.byteLength) {
          throw new Error(`${seatPrefix} reduce output byte length mismatch`);
        }
        postOk({ value: out.byteLength, bytes: out });
      }

      /** 一条 WebGPU 加速命令。结果编号通过 ok 的 id 交回核心。 */
      async function onAccel(record: Record<string, unknown>): Promise<void> {
        const op = readNumber(record, "operation");
        const a = readBits(record, "a");
        const b = readBits(record, "b");
        const c = readBits(record, "c");
        const d = readBits(record, "d");
        if (op === null || a === null || b === null || c === null || d === null) {
          postFault(`${seatPrefix} an accel command is missing arguments`);
          return;
        }
        accelCommands += 1;
        const started = performance.now();
        try {
          if (op === ComputeDispatchOp || op === ComputeReduceOp) {
            await onComputeAccel(record, op, a, b, c, d);
            return;
          }
          if (op === ResizeOp && isFollowArm(a, b, c)) {
            postOk({ id: 0, followArm: true });
            return;
          }
          if (op === ResizeOp) {
            /* 固定档换帧期间，页面的 auto 提交看到 fixedPending 就先不排。 */
            fixedPending += 1;
            try {
              await enqueueResize(async (): Promise<void> => {
                const id = await provider.Accel(op, a, b, c, d);
                postOk({ id, frameWidth: provider.FrameWidth, frameHeight: provider.FrameHeight });
              });
            } finally {
              fixedPending -= 1;
            }
            return;
          }
          const raw = record["bytes"];
          stageFontBytes(raw instanceof Uint8Array ? raw : null);
          const id = await provider.Accel(op, a, b, c, d);
          postOk({ id });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} an accel command failed`;
          postFault(message);
        } finally {
          addAccelMicros(started);
        }
      }

      /**
       * 一队不返回编号的命令在这条线程里按顺序做完，只回答一次。
       * 中途失败就停，后面的命令不再画，和一条一条送时停在失败那条一样。
       * 失败的批次把还没提交的屏幕图元、横带和脏区撤回，不留半帧等下次提交。
       */
      async function onBatch(record: Record<string, unknown>): Promise<boolean | undefined> {
        const checkpoint = AccelRoot.Hardware.Gpu.beginScreenBatch();
        let keep = false;
        batchesHandled += 1;
        try {
          const result = await runBatchCommands(record);
          keep = result === true;
          if (!keep) {
            batchesFailed += 1;
          }
          return result;
        } finally {
          if (!keep) {
            AccelRoot.Hardware.Gpu.rollbackScreenBatch(checkpoint);
          }
        }
      }

      async function runBatchCommands(record: Record<string, unknown>): Promise<boolean | undefined> {
        const commands = record["commands"];
        const quiet = record["quiet"] === true;
        if (!Array.isArray(commands)) {
          postFault(`${seatPrefix} the GPU batch is incomplete`);
          return false;
        }
        let resized = false;
        let armed = false;
        try {
          for (const item of commands) {
            const command = asRecord(item);
            if (command === null) {
              postFault(`${seatPrefix} one GPU batch command is incomplete`);
              return;
            }
            const gpuOp = command["gpuOp"];
            if (gpuOp === "accel") {
              accelCommands += 1;
            } else if (
              gpuOp === "box"
              || gpuOp === "text"
              || gpuOp === "align"
              || gpuOp === "paint"
              || gpuOp === "glyph"
              || gpuOp === "drop"
              || gpuOp === "compose"
            ) {
              sceneCommands += 1;
            }
            if (gpuOp === "clear") {
              const pixel = readNumber(command, "pixel");
              if (pixel === null) {
                postFault(`${seatPrefix} clear is missing a pixel`);
                return;
              }
              await provider.Clear(pixel);
            } else if (gpuOp === "plot") {
              const x = readNumber(command, "x");
              const y = readNumber(command, "y");
              const pixel = readNumber(command, "pixel");
              if (x === null || y === null || pixel === null) {
                postFault(`${seatPrefix} plot is missing a coordinate or a pixel`);
                return;
              }
              await provider.Plot(x, y, pixel);
            } else if (gpuOp === "character") {
              const x = readNumber(command, "x");
              const y = readNumber(command, "y");
              const code = readNumber(command, "code");
              const foreground = readNumber(command, "foreground");
              const background = readNumber(command, "background");
              if (x === null || y === null || code === null || foreground === null || background === null) {
                postFault(`${seatPrefix} character is missing arguments`);
                return;
              }
              await provider.Character(x, y, code, foreground, background);
            } else if (gpuOp === "align") {
              const node = readNumber(command, "node");
              const alignX = readNumber(command, "alignX");
              const alignY = readNumber(command, "alignY");
              if (node === null || alignX === null || alignY === null) {
                postFault(`${seatPrefix} align is missing arguments`);
                return;
              }
              const sceneStarted = performance.now();
              await provider.Align(node, alignX, alignY);
              addSceneMicros(sceneStarted);
            } else if (gpuOp === "paint") {
              const node = readNumber(command, "node");
              const foreground = readNumber(command, "foreground");
              const background = readNumber(command, "background");
              if (node === null || foreground === null || background === null) {
                postFault(`${seatPrefix} paint is missing arguments`);
                return;
              }
              const sceneStarted = performance.now();
              await provider.Paint(node, foreground, background);
              addSceneMicros(sceneStarted);
            } else if (gpuOp === "glyph") {
              const node = readNumber(command, "node");
              const code = readNumber(command, "code");
              if (node === null || code === null) {
                postFault(`${seatPrefix} a glyph is missing arguments`);
                return;
              }
              const sceneStarted = performance.now();
              await provider.Glyph(node, code);
              addSceneMicros(sceneStarted);
            } else if (gpuOp === "scale") {
              const node = readNumber(command, "node");
              const factor = readNumber(command, "scale");
              if (node === null || factor === null) {
                postFault(`${seatPrefix} scale is missing arguments`);
                return;
              }
              const sceneStarted = performance.now();
              await provider.Scale(node, factor);
              addSceneMicros(sceneStarted);
            } else if (gpuOp === "drop") {
              const node = readNumber(command, "node");
              if (node === null) {
                postFault(`${seatPrefix} drop is missing a node`);
                return;
              }
              const sceneStarted = performance.now();
              await provider.Drop(node);
              addSceneMicros(sceneStarted);
            } else if (gpuOp === "compose") {
              const sceneStarted = performance.now();
              await provider.Compose();
              addSceneMicros(sceneStarted);
            } else if (gpuOp === "hertz") {
              const hertz = readNumber(command, "hertz");
              if (hertz === null) {
                postFault(`${seatPrefix} GPU hertz is missing an integer`);
                return;
              }
              await provider.SetHertz(hertz);
            } else if (gpuOp === "accel") {
              const op = readNumber(command, "operation");
              const a = readBits(command, "a");
              const b = readBits(command, "b");
              const c = readBits(command, "c");
              const d = readBits(command, "d");
              if (op === null || a === null || b === null || c === null || d === null) {
                postFault(`${seatPrefix} an accel command is missing arguments`);
                return;
              }
              if (op === ResizeOp && isFollowArm(a, b, c)) {
                armed = true;
                continue;
              }
              if (op === ResizeOp) {
                fixedPending += 1;
                const accelStarted = performance.now();
                try {
                  await enqueueResize(async (): Promise<void> => {
                    await provider.Accel(op, a, b, c, d);
                  });
                  resized = true;
                } finally {
                  fixedPending -= 1;
                  addAccelMicros(accelStarted);
                }
                continue;
              }
              const raw = command["bytes"];
              stageFontBytes(raw instanceof Uint8Array ? raw : null);
              /* 字形和进度条只往列表里追加。当场做完，避免一帧里几百次让出。 */
              const accelStarted = performance.now();
              const immediate = provider.AccelImmediate(op, a, b, c, d);
              if (immediate === null) {
                await provider.Accel(op, a, b, c, d);
              }
              addAccelMicros(accelStarted);
            } else if (gpuOp === "store") {
              const address = readNumber(command, "address");
              const value = readNumber(command, "value");
              if (address === null || value === null) {
                postFault(`${seatPrefix} a video write is missing arguments`);
                return;
              }
              await provider.WriteByte(address, value);
            } else {
              postFault(`${seatPrefix} one GPU batch command was not recognized`);
              return;
            }
          }
          if (!quiet) {
            if (resized) {
              postOk({ frameWidth: provider.FrameWidth, frameHeight: provider.FrameHeight });
            } else if (armed) {
              postOk({ followArm: true });
            } else {
              postOk();
            }
          }
          return true;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} the GPU batch failed`;
          postFault(message);
          return false;
        }
      }

      /** 把快照里的 BigInt 转成字符串，方便页面直接 JSON 化保存验收证据。 */
      function jsonSafe(value: unknown): unknown {
        if (typeof value === "bigint") {
          return value.toString();
        }
        if (Array.isArray(value)) {
          return value.map(jsonSafe);
        }
        if (value !== null && typeof value === "object") {
          const out: Record<string, unknown> = {};
          for (const [key, item] of Object.entries(value)) {
            out[key] = jsonSafe(item);
          }
          return out;
        }
        return value;
      }

      /** 验收诊断：页面上的 g3r 只读钩子通过它取字形/纹理/GPU/队列/预算计数。 */
      function collectDiagnostics(): Record<string, unknown> {
        return jsonSafe({
          worker: {
            queued: messageQueue.length,
            busy: messageBusy,
            messagesHandled,
            faultsPosted,
            lastFault,
            batchesHandled,
            batchesFailed,
            presentsAccepted,
            framesPosted,
            submitCount: gpuSubmitCount(),
            needsSubmit: gpuNeedsSubmit(),
          },
          provider: {
            id: provider.ProviderId,
            vendor: provider.ProviderVendor,
            protocol: provider.ActiveProtocol,
            memoryBytes: provider.MemoryBytes,
            frameWidth: provider.FrameWidth,
            frameHeight: provider.FrameHeight,
            hertz: provider.Hertz(),
            executed: provider.Executed(),
          },
          screen: {
            origin: viewOrigin(),
            drawn: accelResourceSnapshot().submitCount,
          },
          accel: {
            backend: typeof accelBackendSnapshot === "function" ? accelBackendSnapshot() : null,
            resource: accelResourceSnapshot(),
            device: accelDeviceSnapshot(),
            transfer: accelTransferSnapshot(),
            font: machineFontStats().stats(),
            protocol: RuntimeRoot.Hardware.Gpu.gpuProtocolSnapshot(),
          },
        }) as Record<string, unknown>;
      }

      function onDiagnostics(): void {
        globalThis.postMessage({
          kind: "diagnostics",
          requestId: currentRequestId,
          data: collectDiagnostics(),
        });
      }

      async function onDebugLoseDevice(): Promise<void> {
        try {
          const lost = await destroyAccelDevices();
          globalThis.postMessage({
            kind: "ok",
            requestId: currentRequestId,
            lost: jsonSafe(lost),
          });
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} device loss failed`;
          postFault(message);
        }
      }

      function onProtocol(record: Record<string, unknown>): void {
        const op = record["op"];
        try {
          if (op === "snapshot") {
            globalThis.postMessage({ kind: "protocol", op, snapshot: gpuProtocolSnapshot() });
            return;
          }
          if (op === "lose") {
            const generation = gpuProtocolLoseDevice();
            globalThis.postMessage({ kind: "protocol", op, generation, snapshot: gpuProtocolSnapshot() });
            return;
          }
          if (op === "download-frame") {
            globalThis.postMessage({ kind: "protocol", op, bytes: gpuProtocolDownloadFrame() });
            return;
          }
          if (op === "dispatch") {
            const left = record["left"];
            const right = record["right"];
            const operation = record["operation"];
            if (!(left instanceof Uint32Array) || !(right instanceof Uint32Array) || typeof operation !== "number") {
              postFault(`${seatPrefix} protocol dispatch is missing inputs`);
              return;
            }
            const started = performance.now();
            const computed = gpuProtocolDispatch(left, right, operation);
            globalThis.postMessage({
              kind: "protocol",
              op,
              fence: computed.fence,
              result: computed.values,
              elapsedMs: performance.now() - started,
              timings: computed.timings,
            });
            return;
          }
          if (op === "reduce") {
            const values = record["values"];
            const operation = record["operation"];
            if (!(values instanceof Uint32Array) || typeof operation !== "number") {
              postFault(`${seatPrefix} protocol reduce is missing inputs`);
              return;
            }
            const started = performance.now();
            const reduced = gpuProtocolReduce(values, operation);
            globalThis.postMessage({
              kind: "protocol",
              op,
              fence: reduced.fence,
              value: reduced.value,
              elapsedMs: performance.now() - started,
              timings: reduced.timings,
            });
            return;
          }
          postFault(`${seatPrefix} unknown protocol op ${String(op)}`);
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : `${seatPrefix} protocol request failed`;
          postFault(message);
        }
      }

      export function acceptGpuMessage(data: unknown): void {
        const record = asRecord(data);
        if (record === null) {
          return;
        }
        enqueueMessage(async (): Promise<void> => {
          messagesHandled += 1;
          const rawId = record["requestId"];
          currentRequestId = typeof rawId === "number" && Number.isInteger(rawId) ? rawId : undefined;
          const kind = record["kind"];
          if (kind === "diagnostics") {
            onDiagnostics();
            return;
          }
          if (kind === "debug-lose-device") {
            await onDebugLoseDevice();
            return;
          }
          if (kind === "bind") {
            const preparing = onBind(record);
            if (preparing !== undefined) {
              await preparing;
            }
            return;
          }
          if (kind === "exercise") {
            await onExercise();
            return;
          }
          if (kind === "present") {
            await onPresent(record);
            return;
          }
          if (kind === "clear") {
            await onClear(record);
            return;
          }
          if (kind === "plot") {
            await onPlot(record);
            return;
          }
          if (kind === "character") {
            await onCharacter(record);
            return;
          }
          if (kind === "hertz") {
            await onHertz(record);
            return;
          }
          if (kind === "metric") {
            await onMetric(record);
            return;
          }
          if (kind === "load") {
            await onLoadByte(record);
            return;
          }
          if (kind === "store") {
            await onStoreByte(record);
            return;
          }
          if (kind === "accel") {
            await onAccel(record);
            return;
          }
          if (kind === "host-resize") {
            const width = record["width"];
            const height = record["height"];
            const ticket = record["ticket"];
            if (
              typeof width !== "number"
              || typeof height !== "number"
              || typeof ticket !== "number"
              || !Number.isInteger(width)
              || !Number.isInteger(height)
              || !Number.isInteger(ticket)
              || fixedPending > 0
            ) {
              return;
            }
            await enqueueResize(async (): Promise<void> => {
              if (fixedPending > 0) {
                return;
              }
              try {
                await provider.Accel(ResizeOp, floatBits(width), floatBits(height), floatBits(0), floatBits(0));
              } catch {
                /* 边长不合法时帧不动。不发 fault，免得把客核心正在等的那条 ok 领走。 */
                return;
              }
              if (fixedPending > 0) {
                return;
              }
              globalThis.postMessage({
                kind: "host-resized",
                frameWidth: provider.FrameWidth,
                frameHeight: provider.FrameHeight,
                follow: true,
                ticket,
              });
            });
            return;
          }
          if (kind === "batch") {
            await onBatch(record);
            return;
          }
          if (kind === "protocol") {
            onProtocol(record);
            return;
          }
          if (kind === "box" || kind === "text" || kind === "align" || kind === "paint" || kind === "glyph" || kind === "scale" || kind === "drop" || kind === "compose") {
            await onScene(record, kind);
          }
        });
      }
    }
  }
}
