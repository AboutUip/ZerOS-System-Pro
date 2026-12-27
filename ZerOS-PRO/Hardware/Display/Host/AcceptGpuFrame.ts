/**
 * @module ZerOS.Hardware.Display.AcceptGpuFrame
 * @description 把显卡交出的帧写入面板
 *
 * ---------------------------------------------------------------------------
 * 文件职责
 * ---------------------------------------------------------------------------
 * 只在页面线程调用。像素帧必须和当前面板一致，并且每个像素合法，才整帧写入。
 * 位图帧尺寸一致就直接贴上画布，不写帧缓冲。任一条件不满足就整份丢弃。不导入显卡实现。
 *
 * ---------------------------------------------------------------------------
 * 代码组织（严格优先级，自上而下，禁止打乱）
 * ---------------------------------------------------------------------------
 *   1. 导入
 *   2. acceptGpuFrame / acceptGpuBitmap
 */

/* -------------------------------------------------------------------------- */
/* 1. 导入                                                                     */
/* -------------------------------------------------------------------------- */

import { ZerOS as DisplayRoot } from "../Bootstrap/Display";
import type { ZerOS as ProtocolRoot } from "../Structure/DisplayProtocol";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      const Display = DisplayRoot.Hardware.Display.Display;
      const framePrefix = "[ZerOS.Hardware.Display.AcceptGpuFrame]";
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const perfMark = PerfProbeRoot.Hardware.Diagnostics.perfMark;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const currentProbeInput = PerfProbeRoot.Hardware.Diagnostics.currentProbeInput;
      const servicePerfProbeCalibration = PerfProbeRoot.Hardware.Diagnostics.servicePerfProbeCalibration;
      const notePerfPromptPresented = PerfProbeRoot.Hardware.Diagnostics.notePerfPromptPresented;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      let probeFrameId = 0;

      function probeFrame(inputId: number, width: number, height: number): void {
        /* 非输入驱动的帧用独立高位命名空间，避免和输入 correlation 撞号。 */
        const id = inputId !== 0 ? inputId : 0x40000000 + (++probeFrameId);
        /* 页面线程在每次实际贴帧/提交后服务跨 Worker 时钟标定。 */
        servicePerfProbeCalibration();
        /* 页面收到一整帧，作为 host-visible 的 present 边界。 */
        perfMark(PerfProbeKind.FramePresent, id, width, height, 0);
        perfCounter(PerfProbeKind.FramePresent);
        perfMark(PerfProbeKind.HostFrame, id, width, height, 0);
        perfCounter(PerfProbeKind.HostFrame);
        notePerfPromptPresented();
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame((): void => {
            perfMark(PerfProbeKind.Raf, id, width, height, 0);
            perfCounter(PerfProbeKind.Raf);
          });
        }
      }
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const TraceHostEvent = TraceOpRoot.Hardware.Diagnostics.TraceHostEvent;
      const TraceRejectSource = TraceOpRoot.Hardware.Diagnostics.TraceRejectSource;
      const TraceRejectReason = TraceOpRoot.Hardware.Diagnostics.TraceRejectReason;

      /**
       * 面板已经接上之后调用。像素帧所有权转交给显示器；校验和 RGBA 展开在同一趟完成，
       * 不再先完整验一遍再全量复制，非法帧也不会留下半帧。
       */
      export function acceptGpuFrame(
        frameWidth: number,
        frameHeight: number,
        pixels: Uint32Array,
        damage?: readonly ProtocolRoot.Hardware.Display.DamageRect[],
      ): void {
        if (frameWidth !== Display.Width || frameHeight !== Display.Height) {
          traceInstant(TraceOp.HostReject, TraceLayer.Host, -1, TraceRejectSource.Frame, TraceRejectReason.Shape);
          throw new Error(`${framePrefix} 帧尺寸和面板不一致`);
        }
        if (pixels.length !== frameWidth * frameHeight) {
          traceInstant(TraceOp.HostReject, TraceLayer.Host, -1, TraceRejectSource.Frame, TraceRejectReason.Shape);
          throw new Error(`${framePrefix} 帧长度不是宽乘高`);
        }
        servicePerfProbeCalibration();
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.Display, frameWidth * frameHeight);
        perfMark(PerfProbeKind.ConsoleDirty, currentProbeInput(2000), frameWidth, frameHeight, 0);
        perfCounter(PerfProbeKind.ConsoleDirty);
        try {
          Display.PresentFrame(pixels, damage);
        } catch (error: unknown) {
          if (error instanceof Error && error.message.includes("非法像素")) {
            traceInstant(TraceOp.HostReject, TraceLayer.Host, -1, TraceRejectSource.Frame, TraceRejectReason.Invalid);
          }
          throw error;
        }
        probeFrame(currentProbeInput(2000), frameWidth, frameHeight);
      }

      /**
       * 稳态画面。尺寸不一致就关掉位图并丢掉，面板保持上一幅。
       * 不写入帧缓冲：这一幅已经在画布上，再拆成整数没有用。
       */
      export function acceptGpuBitmap(
        frameWidth: number,
        frameHeight: number,
        bitmap: ImageBitmap,
        originX = 0,
        originY = 0,
        damage?: readonly ProtocolRoot.Hardware.Display.DamageRect[],
      ): void {
        if (frameWidth !== Display.Width || frameHeight !== Display.Height) {
          traceInstant(TraceOp.HostReject, TraceLayer.Host, -1, TraceRejectSource.Frame, TraceRejectReason.Shape);
          bitmap.close();
          throw new Error(`${framePrefix} 位图尺寸和面板不一致`);
        }
        servicePerfProbeCalibration();
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.Display, frameWidth * frameHeight);
        /* 整幅直接盖上。只改了一块时，位图比面板小，贴在改过的那一角，其余保持上一幅。 */
        perfMark(PerfProbeKind.ConsoleDirty, currentProbeInput(2000), frameWidth, frameHeight, 0);
        perfCounter(PerfProbeKind.ConsoleDirty);
        if (originX === 0 && originY === 0 && bitmap.width === frameWidth && bitmap.height === frameHeight) {
          Display.ShowBitmap(bitmap, damage);
          probeFrame(currentProbeInput(2000), frameWidth, frameHeight);
          return;
        }
        Display.ShowPatch(originX, originY, bitmap);
        probeFrame(currentProbeInput(2000), frameWidth, frameHeight);
      }
    }
  }
}
