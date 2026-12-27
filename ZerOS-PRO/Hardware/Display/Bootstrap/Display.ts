/**
 * @file Display.ts
 * @desc 显示器对外入口。协议字段从这里读。页面宿主负责接上画布。
 *       本模块不导入 Boot、主板或内核。
 */

import { ZerOS as DeviceRoot } from "../Device/DisplayDevice";
import type { ZerOS as ProtocolRoot } from "../Structure/DisplayProtocol";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      const device = DeviceRoot.Hardware.Display.displayDevice;

      /** ZDP2 规定的字段与方法，外加官方的 Attach。 */
      export const Display = {
        /** 当前宽度。 */
        get Width(): number {
          return device.Width;
        },

        /** 当前高度。 */
        get Height(): number {
          return device.Height;
        },

        /** 当前刷新率。 */
        get Hertz(): number {
          return device.Hertz;
        },

        /** 当前帧缓冲。 */
        get Framebuffer(): Uint32Array {
          return device.Framebuffer;
        },

        get Epoch(): number {
          return device.Epoch;
        },

        get LastTicket(): number {
          return device.LastTicket;
        },

        get LastDamage(): readonly ProtocolRoot.Hardware.Display.DamageRect[] {
          return device.LastDamage;
        },

        Feedback(ticket: number): ProtocolRoot.Hardware.Display.FeedbackResult {
          return device.Feedback(ticket);
        },

        Pending(): ProtocolRoot.Hardware.Display.PendingInfo {
          return device.Pending();
        },

        Mode(): ProtocolRoot.Hardware.Display.ModeResult {
          return device.Mode();
        },

        /**
         * 接上这一页的画布。
         * 这是官方宿主步骤，不是 ZDP2 方法名。
         */
        Attach(canvas: HTMLCanvasElement): void {
          device.Attach(canvas);
        },

        /** 提交分辨率。 */
        SetResolution(width: number, height: number): void {
          device.SetResolution(width, height);
        },

        /** 提交刷新率。 */
        SetHertz(hertz: number): void {
          device.SetHertz(hertz);
        },

        /** 呈现当前帧缓冲。 */
        Redraw(damage?: readonly ProtocolRoot.Hardware.Display.DamageRect[]): void {
          device.Redraw(damage);
        },

        /**
         * 接管一份已经转交的完整 24 位像素帧；不再复制整帧。
         * 调用方交出 pixels 后不得再读写同一缓冲。
         */
        PresentFrame(pixels: Uint32Array, damage?: readonly ProtocolRoot.Hardware.Display.DamageRect[]): void {
          device.PresentFrame(pixels, damage);
        },

        /**
         * 把显卡交来的位图贴上面板。
         * 这是宿主呈现，不是 ZDP2 方法名。帧缓冲仍留着上一份像素。
         */
        ShowBitmap(bitmap: ImageBitmap, damage?: readonly ProtocolRoot.Hardware.Display.DamageRect[]): void {
          device.ShowBitmap(bitmap, damage);
        },

        /**
         * 固件刚切到加载画面时由页面接手动画。
         * 这是宿主行为，不是 ZDP2 方法名。
         */
        BeginLoading(): void {
          device.BeginLoading();
        },

        /** 终端已经铺好，交还正常的位图路径。这是宿主行为，不是 ZDP2 方法名。 */
        EndLoading(): void {
          device.EndLoading();
        },

        /**
         * 把一块比面板小的位图贴到指定位置。
         * 这是宿主呈现，不是 ZDP2 方法名。没改到的像素留着上一幅。
         */
        ShowPatch(originX: number, originY: number, bitmap: ImageBitmap): void {
          device.ShowPatch(originX, originY, bitmap);
        },

        /**
         * 按显卡横带把已经贴上的像素挪到目的位置。
         * 每四个数是源 y、目的 y、高、宽。空出来的像素留着，随后的补丁盖上。
         */
        ShiftBands(scroll: readonly number[]): void {
          device.ShiftBands(scroll);
        },
      };
    }
  }
}
