/**
 * @module ZerOS.Hardware.Gpu.GpuRuntime
 * @description 显卡帧存储与三条绘图命令
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只在显卡线程里使用。帧存储不进入系统内存，也不写面板。
 * Clear / Plot / Image / Character 失败时一个像素都不改。Present 交出像素副本。
 * 稳态画面走 PresentView：加速器画过就交位图，没画过才退回像素副本。
 * 上一帧之后没有新像素、新损伤、分辨率变化，就直接交回那一份结果，不向 GPU 提交。
 * 首帧、新绘制，或调用方声明这段有新的场景/加速命令时，仍走原来的提交。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. 帧存储
 *   3. 命令
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as ConfigRoot } from "../Config/GpuConfig";
import { ZerOS as ClockRoot } from "./GpuClock";
import { ZerOS as MemoryRoot } from "./VideoMemory";
import { ZerOS as GlyphRoot } from "../Structure/Glyph";
import { ZerOS as PixelRoot } from "../Structure/Pixel";
import { ZerOS as SceneRoot } from "../Structure/SceneTree";
import { ZerOS as AccelRoot } from "./WebGpuAccel";
import { ZerOS as ProtocolHostRoot } from "../Host/GpuProtocolHost";
import type { ZerOS as ProtocolHostTypes } from "../Host/GpuProtocolHost";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Gpu {
      const FrameEdgeMin = ConfigRoot.Hardware.Gpu.Config.FrameEdgeMin;
      const FrameEdgeMax = ConfigRoot.Hardware.Gpu.Config.FrameEdgeMax;
      const FramePixelMaxCount = ConfigRoot.Hardware.Gpu.Config.FramePixelMaxCount;
      const isPixel = PixelRoot.Hardware.Gpu.isPixel;
      const glyphRow = GlyphRoot.Hardware.Gpu.glyphRow;
      const GlyphWidth = GlyphRoot.Hardware.Gpu.GlyphWidth;
      const GlyphHeight = GlyphRoot.Hardware.Gpu.GlyphHeight;
      const spend = ClockRoot.Hardware.Gpu.spend;
      const resizeAccel = AccelRoot.Hardware.Gpu.resize;
      const blitAccel = AccelRoot.Hardware.Gpu.blit;
      const blitCurrentAccel = AccelRoot.Hardware.Gpu.blitCurrent;
      const snapshotAccel = AccelRoot.Hardware.Gpu.snapshot;
      const handoffAccel = AccelRoot.Hardware.Gpu.handoffSnapshot;
      const gpuNeedsSubmit = AccelRoot.Hardware.Gpu.gpuNeedsSubmit;
      const noteGpuPublished = AccelRoot.Hardware.Gpu.noteGpuPublished;
      const GpuProtocolHost = ProtocolHostRoot.Hardware.Gpu.GpuProtocolHost;
      const runtimePrefix = "[ZerOS.Hardware.Gpu.GpuRuntime]";

      const protocolHost = new GpuProtocolHost();
      const ComputeWorkItemsMax = 4194304;
      export type ComputeRoute = "webgpu" | "reference";
      export interface ComputeRouteProfile {
        readonly elements: number;
        readonly webgpuTotalMs: number | null;
        readonly referenceTotalMs: number;
        readonly chosen: ComputeRoute;
      }
      const computeRouteProfiles = new Map<number, ComputeRouteProfile>();
      let lastComputeProfiles: readonly ComputeRouteProfile[] = [];

      /** 按已测交叉点选路；未标定时优先真实 WebGPU，再回退参考设备。 */
      export function computeRouteFor(elements: number): ComputeRoute {
        if (computeRouteProfiles.size === 0) {
          return "webgpu";
        }
        const exact = computeRouteProfiles.get(elements);
        if (exact !== undefined) {
          return exact.chosen;
        }
        let best: ComputeRouteProfile | null = null;
        let distance = Infinity;
        for (const profile of computeRouteProfiles.values()) {
          const current = Math.abs(profile.elements - elements);
          if (current < distance) {
            distance = current;
            best = profile;
          }
        }
        return best?.chosen ?? "webgpu";
      }

      /**
       * 对一组元素规模分别测量真实 WebGPU 与参考设备的总耗时并记录交叉点；
       * 后续 gpuComputeDispatch/gpuComputeReduce 按最近标定规模选路。
       */
      export async function gpuComputeProfile(sizes: readonly number[]): Promise<readonly ComputeRouteProfile[]> {
        const unique = [...new Set(sizes)];
        if (unique.length < 1) {
          throw new Error("[ZerOS.Hardware.Gpu.GpuRuntime] compute profile needs at least one size");
        }
        for (const size of unique) {
          if (!Number.isInteger(size) || size < 1 || size > ComputeWorkItemsMax) {
            throw new Error(`[ZerOS.Hardware.Gpu.GpuRuntime] compute profile size is invalid: ${String(size)}`);
          }
        }
        const profiles: ComputeRouteProfile[] = [];
        for (const elements of unique) {
          const left = new Uint32Array(elements);
          const right = new Uint32Array(elements);
          for (let index = 0; index < elements; index += 1) {
            left[index] = (Math.imul(index, 2654435761) + 12345) >>> 0;
            right[index] = (Math.imul(index, 40503) + (index & 0xff)) >>> 0;
          }
          const reference = protocolHost.computeDispatch(left, right, 0);
          const webgpu = await AccelRoot.Hardware.Gpu.computeDispatch(left, right, 0);
          const webgpuTotalMs = webgpu === null ? null : webgpu.timings.totalMs;
          const chosen: ComputeRoute = webgpuTotalMs !== null && webgpuTotalMs <= reference.timings.totalMs
            ? "webgpu"
            : "reference";
          profiles.push({ elements, webgpuTotalMs, referenceTotalMs: reference.timings.totalMs, chosen });
        }
        computeRouteProfiles.clear();
        for (const profile of profiles) {
          computeRouteProfiles.set(profile.elements, profile);
        }
        lastComputeProfiles = profiles;
        return profiles;
      }

      export function gpuComputeProfileSnapshot(): readonly ComputeRouteProfile[] {
        return lastComputeProfiles;
      }

      let frameWidth = 0;
      let frameHeight = 0;
      let frame: Uint32Array = new Uint32Array(0);
      let busy = false;
      /** 像素或分辨率变一次就加一。和交出去的那一帧对上，才算没有新损伤。 */
      let frameEpoch = 1;
      let heldEpoch = 0;
      let heldWidth = 0;
      let heldHeight = 0;
      let heldKind: "none" | "pixels" | "bitmap" = "none";
      let heldPixels: Uint32Array | null = null;
      let heldBitmap: ImageBitmap | null = null;
      let presentReplays = 0;
      /** 这一段有新的场景或加速命令。下一次 present 必须走原来的提交。 */
      let forceRealPresent = false;
      /** 位图交接的提交可以重叠，但复制、回收与交回页面必须保持请求顺序。 */
      let handoffTail: Promise<void> = Promise.resolve();

      function fail(message: string): never {
        throw new Error(`${runtimePrefix} ${message}`);
      }

      function edgeOk(value: number): boolean {
        return Number.isInteger(value) && value >= FrameEdgeMin && value <= FrameEdgeMax;
      }

      /**
       * 按实现声明建立全 0 的帧存储。
       * 尺寸不合法时不替换已经有的帧。
       */
      export function declareFrame(width: number, height: number, memoryBytes: number): void {
        if (!edgeOk(width) || !edgeOk(height)) {
          fail("帧边长不在 1 到 16384");
        }
        const count = width * height;
        if (count > FramePixelMaxCount) {
          fail("帧的像素个数超过 16777216");
        }
        frameWidth = width;
        frameHeight = height;
        frame = MemoryRoot.Hardware.Gpu.declareMemory(memoryBytes, count);
        dropHeld();
        touchFrame();
        SceneRoot.Hardware.Gpu.resetScene(width, height);
        resizeAccel(width, height);
        protocolHost.configureFrame(width, height);
      }

      export function videoBytes(): number {
        return MemoryRoot.Hardware.Gpu.memoryBytes();
      }

      export async function readByte(address: number): Promise<number> {
        begin();
        try {
          const value = MemoryRoot.Hardware.Gpu.readByte(address);
          await spend(1);
          return value;
        } finally {
          end();
        }
      }

      export async function writeByte(address: number, value: number): Promise<void> {
        begin();
        try {
          MemoryRoot.Hardware.Gpu.writeByte(address, value);
          if (address < frameWidth * frameHeight * 4) {
            touchFrame();
          }
          await spend(1);
        } finally {
          end();
        }
      }

      export function gpuHertz(): number {
        return ClockRoot.Hardware.Gpu.currentHertz();
      }

      export function gpuExecuted(): number {
        return ClockRoot.Hardware.Gpu.currentExecuted();
      }

      export async function metric(kind: number): Promise<number> {
        begin();
        try {
          if (kind !== 0 && kind !== 1) {
            fail("没有这种显卡指标");
          }
          await spend(1);
          return kind === 0 ? ClockRoot.Hardware.Gpu.currentHertz() : ClockRoot.Hardware.Gpu.currentExecuted();
        } finally {
          end();
        }
      }

      export async function setGpuHertz(value: number): Promise<void> {
        begin();
        try {
          ClockRoot.Hardware.Gpu.setHertz(value);
          await spend(1);
        } finally {
          end();
        }
      }

      export function frameSize(): { readonly width: number; readonly height: number } {
        return { width: frameWidth, height: frameHeight };
      }

      /**
       * 换成一块全 0 的新帧，并让加速颜色目标跟这个尺寸。
       * 边长或像素个数不合法时，原来的帧、宽高都不动。
       * 节点树换成只含新根的一棵，旧节点编号作废。
       */
      export function resizeFrame(width: number, height: number): void {
        if (!edgeOk(width) || !edgeOk(height)) {
          fail("帧边长不在 1 到 16384");
        }
        const count = width * height;
        if (count > FramePixelMaxCount) {
          fail("帧的像素个数超过 16777216");
        }
        frameWidth = width;
        frameHeight = height;
        frame = new Uint32Array(count);
        dropHeld();
        touchFrame();
        SceneRoot.Hardware.Gpu.resetScene(width, height);
        resizeAccel(width, height);
        protocolHost.configureFrame(width, height);
      }

      function begin(): void {
        if (frameWidth < 1 || frame.length !== frameWidth * frameHeight) {
          fail("帧存储还没有建立");
        }
        if (busy) {
          fail("上一条绘图命令还没完成");
        }
        busy = true;
      }

      function end(): void {
        busy = false;
      }

      /** 整帧写成同一个像素。非法像素时保持原帧。 */
      export async function clear(pixel: number): Promise<void> {
        begin();
        try {
          if (!isPixel(pixel)) {
            fail("Clear 的像素不是 0 到 16777215 的整数");
          }
          frame.fill(pixel);
          touchFrame();
          await spend(frame.length);
        } finally {
          end();
        }
      }

      /** 只改一个像素。坐标或像素非法时保持原帧。 */
      export async function plot(x: number, y: number, pixel: number): Promise<void> {
        begin();
        try {
          if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= frameWidth || y >= frameHeight) {
            fail("Plot 的坐标不在帧内");
          }
          if (!isPixel(pixel)) {
            fail("Plot 的像素不是 0 到 16777215 的整数");
          }
          const index = y * frameWidth + x;
          frame[index] = pixel;
          touchFrame();
          await spend(1);
        } finally {
          end();
        }
      }

      function touchFrame(): void {
        frameEpoch += 1;
      }

      function dropHeld(): void {
        if (heldBitmap !== null) {
          heldBitmap.close();
          heldBitmap = null;
        }
        heldPixels = null;
        heldKind = "none";
      }

      function consumeForce(): boolean {
        const forced = forceRealPresent;
        forceRealPresent = false;
        return forced;
      }

      /** 调度看到新的场景或加速命令时调用。下一次交出画面必须走原来的提交。 */
      export function requireRealPresent(): void {
        forceRealPresent = true;
      }

      /** 空 present 直接交回上一帧的次数。自检用来确认没有重画。 */
      export function presentReplayCount(): number {
        return presentReplays;
      }

      /** 当前 live ZGP2 设备快照：代、帧面、fence、占用与计数。 */
      export function gpuProtocolSnapshot(): ProtocolHostTypes.Hardware.Gpu.GpuProtocolSnapshot {
        return protocolHost.snapshot();
      }

      /** 模拟设备丢失并换代，返回新代；旧代资源全部失效。 */
      export function gpuProtocolLoseDevice(): bigint {
        return protocolHost.loseDevice();
      }

      /** 通过 live ZGP2 设备运行一次 dispatch 批并回读结果。 */
      export function gpuProtocolDispatch(
        left: Uint32Array,
        right: Uint32Array,
        op: number,
      ): ProtocolHostTypes.Hardware.Gpu.GpuComputeResult {
        return protocolHost.computeDispatch(left, right, op);
      }

      /** 通过 live ZGP2 设备运行一次 reduce 批。 */
      export function gpuProtocolReduce(
        values: Uint32Array,
        op: number,
      ): ProtocolHostTypes.Hardware.Gpu.GpuReduceResult {
        return protocolHost.computeReduce(values, op);
      }

      /**
       * 客机 ZGP2 compute 入口：有真实 WebGPU 设备时走 compute shader，
       * 不可用或设备未提供适配器时退回 live ZGP2 参考设备，不伪造硬件计时。
       */
      export async function gpuComputeDispatch(
        left: Uint32Array,
        right: Uint32Array,
        op: number,
      ): Promise<ProtocolHostTypes.Hardware.Gpu.GpuComputeResult> {
        if (computeRouteFor(left.length) === "webgpu") {
          const accelerated = await AccelRoot.Hardware.Gpu.computeDispatch(left, right, op);
          if (accelerated !== null) {
            return accelerated;
          }
        }
        return protocolHost.computeDispatch(left, right, op);
      }

      /** 客机 ZGP2 reduce 入口：按交叉点标定选路，未标定优先真实 WebGPU，失败回退参考设备。 */
      export async function gpuComputeReduce(
        values: Uint32Array,
        op: number,
      ): Promise<ProtocolHostTypes.Hardware.Gpu.GpuReduceResult> {
        if (computeRouteFor(values.length) === "webgpu") {
          const accelerated = await AccelRoot.Hardware.Gpu.computeReduce(values, op);
          if (accelerated !== null) {
            return accelerated;
          }
        }
        return protocolHost.computeReduce(values, op);
      }

      /** 读回最近一次同步的 ZGP2 帧面字节（RGBA8）。 */
      export function gpuProtocolDownloadFrame(): Uint8Array {
        return protocolHost.downloadFrame();
      }

      function pictureStable(): boolean {
        if (heldKind === "none" || frameEpoch !== heldEpoch) {
          return false;
        }
        if (frameWidth !== heldWidth || frameHeight !== heldHeight) {
          return false;
        }
        return !gpuNeedsSubmit();
      }

      function holdPixels(epoch: number, width: number, height: number): void {
        if (heldBitmap !== null) {
          heldBitmap.close();
          heldBitmap = null;
        }
        /* The frame itself is immutable while the epoch matches (touchFrame bumps
           it on every mutation), so replay slices the frame on demand instead of
           retaining a second full-frame copy. */
        heldPixels = frame;
        heldKind = "pixels";
        heldEpoch = epoch;
        heldWidth = width;
        heldHeight = height;
        noteGpuPublished();
      }

      async function holdBitmap(
        bitmap: ImageBitmap,
        epoch: number,
        width: number,
        height: number,
      ): Promise<void> {
        let clone: ImageBitmap | null = null;
        try {
          clone = await createImageBitmap(bitmap);
        } catch {
          clone = null;
        }
        if (heldBitmap !== null) {
          heldBitmap.close();
          heldBitmap = null;
        }
        heldPixels = null;
        if (clone === null) {
          heldKind = "none";
          return;
        }
        heldBitmap = clone;
        heldKind = "bitmap";
        heldEpoch = epoch;
        heldWidth = width;
        heldHeight = height;
        noteGpuPublished();
      }

      /** 上一帧的像素副本。调用方可以转交这份新缓冲，留下的那份还在。 */
      function replayPixels(): Uint32Array | null {
        if (!pictureStable() || heldKind !== "pixels" || heldPixels === null) {
          return null;
        }
        if (heldPixels.length !== frameWidth * frameHeight) {
          return null;
        }
        presentReplays += 1;
        return heldPixels.slice();
      }

      /** 复制最近一次交出的画面，不检查当前帧是否仍然稳定。 */
      async function heldViewCopy(): Promise<ImageBitmap | Uint32Array | null> {
        if (heldKind === "bitmap" && heldBitmap !== null) {
          try {
            const clone = await createImageBitmap(heldBitmap);
            presentReplays += 1;
            return clone;
          } catch {
            return null;
          }
        }
        if (heldKind === "pixels" && heldPixels !== null && heldPixels.length === frameWidth * frameHeight) {
          presentReplays += 1;
          return heldPixels.slice();
        }
        return null;
      }

      /** 上一帧的位图或像素。位图要另做一张才能再转交，不向颜色目标提交。 */
      async function replayView(): Promise<ImageBitmap | Uint32Array | null> {
        if (!pictureStable()) {
          return null;
        }
        if (heldKind === "bitmap" && heldBitmap !== null) {
          try {
            const clone = await createImageBitmap(heldBitmap);
            presentReplays += 1;
            return clone;
          } catch {
            return null;
          }
        }
        return replayPixels();
      }

      /**
       * 交出当前帧的副本。
       * 加速器若刚画过，先把颜色目标写入帧，再复制。没画过则保留节点树合成的像素。
       * 帧存储仍留在显卡线程，随后的 Clear / Plot / Image / Character 改不到这份副本。
       * 没有新像素时直接交回上一份，不再读颜色目标，也不向 GPU 提交。
       */
      export async function present(): Promise<Uint32Array> {
        const forced = consumeForce();
        begin();
        try {
          if (!forced) {
            const replay = replayPixels();
            if (replay !== null) {
              await spend(1);
              return replay;
            }
          }
          await blitAccel(frame, frameWidth, frameHeight);
          holdPixels(frameEpoch, frameWidth, frameHeight);
          protocolHost.presentPixels(frame, frameWidth, frameHeight);
          await spend(frame.length);
          return frame.slice();
        } finally {
          end();
        }
      }

      /**
       * 交出当前画面，供客程序的稳态 Present 使用。
       * 加速器画过时直接是一张位图，页面贴上画布即可，不必再拆两百多万个像素。
       * 没画过，或位图没做成，就退回和 present 一样的像素副本。
       * 位图那一拍只记 1。像素已经在显卡上画完，再按整帧字数记账，
       * 每个键和每个输出字节都要睡数毫秒，长列表会把这些睡眠加成十几秒。
       * 频率常数不动。真的逐像素复制时仍按整帧记。
       */
      export async function presentView(): Promise<ImageBitmap | Uint32Array> {
        const forced = consumeForce();
        begin();
        try {
          if (!forced) {
            const replay = await replayView();
            if (replay !== null) {
              await spend(1);
              return replay;
            }
          }
          const bitmap = await snapshotAccel();
          if (bitmap !== null) {
            const epoch = frameEpoch;
            const width = frameWidth;
            const height = frameHeight;
            await holdBitmap(bitmap, epoch, width, height);
            await spend(1);
            return bitmap;
          }
          await blitAccel(frame, frameWidth, frameHeight);
          holdPixels(frameEpoch, frameWidth, frameHeight);
          protocolHost.presentPixels(frame, frameWidth, frameHeight);
          await spend(frame.length);
          return frame.slice();
        } finally {
          end();
        }
      }

      /**
       * 提交这一帧后就结束绘图锁。位图在 picture 里稍后交回。
       * 锁若留到副本完成，下一条字形会因为上一条还没画完而失败。
       * 多个 present 可以连续提交，但复制、回收和交回页面的顺序必须与请求一致。
       */
      export function handoffView(): {
        readonly accepted: Promise<void>;
        readonly picture: Promise<ImageBitmap | Uint32Array>;
      } {
        let settled = false;
        let acceptHandoff!: () => void;
        let rejectHandoff!: (error: Error) => void;
        const accepted = new Promise<void>((resolve, reject): void => {
          acceptHandoff = (): void => {
            if (!settled) {
              settled = true;
              resolve();
            }
          };
          rejectHandoff = (error: Error): void => {
            if (!settled) {
              settled = true;
              reject(error);
            }
          };
        });
        const forced = consumeForce();
        const previous = handoffTail;
        let release!: () => void;
        const current = new Promise<void>((resolve): void => {
          release = resolve;
        });
        handoffTail = previous.then((): Promise<void> => current, (): Promise<void> => current);
        const picture = (async (): Promise<ImageBitmap | Uint32Array> => {
          let open = false;
          try {
            if (!forced && pictureStable()) {
              /* 先放开绘图锁并接受这一帧，核心不必等上一张位图再被复制出来。 */
              begin();
              end();
              acceptHandoff();
              await previous;
              const held = await replayView();
              if (held !== null) {
                await spend(1);
                return held;
              }
            }
            begin();
            open = true;
            const hand = handoffAccel();
            await hand.accepted;
            const epoch = frameEpoch;
            const width = frameWidth;
            const height = frameHeight;
            end();
            open = false;
            acceptHandoff();
            const bitmap = await hand.picture;
            await previous;
            if (bitmap !== null) {
              await holdBitmap(bitmap, epoch, width, height);
              await spend(1);
              return bitmap;
            }
            /* 没有新位图时优先复制颜色目标当前内容，不把启动时留下的旧帧当作正常画面。 */
            begin();
            open = true;
            let fallback: ImageBitmap | Uint32Array | null = null;
            if (await blitCurrentAccel(frame, width, height)) {
              holdPixels(frameEpoch, width, height);
              protocolHost.presentPixels(frame, frameWidth, frameHeight);
              await spend(frame.length);
              fallback = frame.slice();
            } else {
              fallback = await heldViewCopy();
              if (fallback !== null) {
                await spend(1);
              }
            }
            end();
            open = false;
            if (fallback === null) {
              holdPixels(frameEpoch, frameWidth, frameHeight);
              protocolHost.presentPixels(frame, frameWidth, frameHeight);
              await spend(frame.length);
              fallback = frame.slice();
            }
            return fallback;
          } catch (error: unknown) {
            if (open) {
              end();
            }
            const wrapped = error instanceof Error ? error : new Error("present handoff failed");
            rejectHandoff(wrapped);
            throw wrapped;
          } finally {
            release();
          }
        })();
        return { accepted, picture };
      }

      function inside(x: number, y: number, width: number, height: number): boolean {
        if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(width) || !Number.isInteger(height)) {
          return false;
        }
        if (width < 1 || height < 1) {
          return false;
        }
        if (x < 0 || y < 0 || x + width > frameWidth || y + height > frameHeight) {
          return false;
        }
        return true;
      }

      /**
       * 把一块像素矩形写入帧存储。
       * 矩形越界、长度不对或含有非法像素时，一个像素都不写。
       */
      export async function image(x: number, y: number, width: number, height: number, pixels: Uint32Array): Promise<void> {
        begin();
        try {
          if (!inside(x, y, width, height) || pixels.length !== width * height) {
            fail("Image 的矩形不在帧内");
          }
          for (const pixel of pixels) {
            if (!isPixel(pixel)) {
              fail("Image 含有非法像素");
            }
          }
          for (let row = 0; row < height; row += 1) {
            for (let column = 0; column < width; column += 1) {
              const pixel = pixels[row * width + column];
              if (pixel === undefined) {
                fail("Image 含有非法像素");
              }
              frame[(y + row) * frameWidth + (x + column)] = pixel;
            }
          }
          touchFrame();
          await spend(width * height);
        } finally {
          end();
        }
      }

      /**
       * 把一个字形画成 8×8。
       * 编码不在 0x20 至 0x7E，或方块越出帧时，一个像素都不写。
       * 位 7 是最左像素。1 用前景色，0 用背景色。
       */
      /** 追加填色盒子，返回节点编号。失败时树和帧都不改。 */
      export async function spawnBox(
        parent: number,
        x: number,
        y: number,
        width: number,
        height: number,
        fill: number,
      ): Promise<number> {
        begin();
        try {
          const id = SceneRoot.Hardware.Gpu.spawnBox(parent, x, y, width, height, fill);
          await spend(1);
          return id;
        } finally {
          end();
        }
      }

      /** 追加空文本，返回节点编号。失败时树和帧都不改。 */
      export async function spawnText(parent: number, x: number, y: number, width: number, height: number): Promise<number> {
        begin();
        try {
          const id = SceneRoot.Hardware.Gpu.spawnText(parent, x, y, width, height);
          await spend(1);
          return id;
        } finally {
          end();
        }
      }

      /** 设置文本对齐。 */
      export async function align(node: number, alignX: number, alignY: number): Promise<void> {
        begin();
        try {
          SceneRoot.Hardware.Gpu.alignNode(node, alignX, alignY);
          await spend(1);
        } finally {
          end();
        }
      }

      /** 给文本或盒子涂两个像素。盒子采用背景色作为填色。 */
      export async function paint(node: number, foreground: number, background: number): Promise<void> {
        begin();
        try {
          SceneRoot.Hardware.Gpu.paintNode(node, foreground, background);
          await spend(1);
        } finally {
          end();
        }
      }

      /** 停机画面把文本字形放大。普通控制台保持 1。 */
      export async function scale(node: number, factor: number): Promise<void> {
        begin();
        try {
          SceneRoot.Hardware.Gpu.scaleNode(node, factor);
          await spend(1);
        } finally {
          end();
        }
      }

      /** 给文本追加一个字形。 */
      export async function glyph(node: number, code: number): Promise<void> {
        begin();
        try {
          SceneRoot.Hardware.Gpu.glyphNode(node, code);
          await spend(1);
        } finally {
          end();
        }
      }

      /** 摘掉节点及其后代。根不能摘。 */
      export async function drop(node: number): Promise<void> {
        begin();
        try {
          SceneRoot.Hardware.Gpu.dropNode(node);
          await spend(1);
        } finally {
          end();
        }
      }

      /**
       * 用整棵树替换帧存储。
       * 先画到新缓冲，成功后一次换上。树保持不变。没盖住的像素是 0。
       */
      export async function compose(): Promise<void> {
        begin();
        try {
          const raster = SceneRoot.Hardware.Gpu.rasterScene();
          if (raster.length !== frame.length) {
            fail("合成结果和帧的字数不一致");
          }
          frame.set(raster);
          touchFrame();
          await spend(frame.length);
        } finally {
          end();
        }
      }

      export async function character(
        x: number,
        y: number,
        code: number,
        foreground: number,
        background: number,
      ): Promise<void> {
        begin();
        try {
          if (!inside(x, y, GlyphWidth, GlyphHeight)) {
            fail("Character 的字形越出帧");
          }
          if (!isPixel(foreground) || !isPixel(background)) {
            fail("Character 的颜色不是像素整数");
          }
          const rows: number[] = [];
          for (let row = 0; row < GlyphHeight; row += 1) {
            const bits = glyphRow(code, row);
            if (bits === null) {
              fail("Character 的编码不在 0x20 到 0x7E");
            }
            rows.push(bits);
          }
          for (let row = 0; row < GlyphHeight; row += 1) {
            const bits = rows[row];
            if (bits === undefined) {
              fail("Character 的编码不在 0x20 到 0x7E");
            }
            for (let column = 0; column < GlyphWidth; column += 1) {
              const ink = (bits & (1 << (7 - column))) !== 0;
              frame[(y + row) * frameWidth + (x + column)] = ink ? foreground : background;
            }
          }
          touchFrame();
          await spend(GlyphWidth * GlyphHeight);
        } finally {
          end();
        }
      }
    }
  }
}
