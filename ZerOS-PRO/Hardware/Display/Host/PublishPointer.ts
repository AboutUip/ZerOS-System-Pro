/**
 * @file PublishPointer.ts
 * @desc 浏览器指针事件进入 ZPP2 线格式队列（1/256 逻辑像素、有符号 64 位），
 *       再把校验/合并后的 96 B 事件交给主板指针输入环。不再打旧 ZPP2 七字包。
 */

import { ZerOS as KindRoot } from "../../Pointer/Enum/EventKind";
import { ZerOS as ButtonRoot } from "../../Pointer/Enum/Button";
import { ZerOS as BridgeRoot } from "../../Keyboard/Host/InputHostBridge";
import { ZerOS as InputProtocolRoot } from "../../Keyboard/Structure/InputProtocol";
import { ZerOS as MotherboardRoot } from "../../Motherboard/Bootstrap/Motherboard";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      const EventKindMove = KindRoot.Hardware.Pointer.EventKindMove;
      const EventKindDown = KindRoot.Hardware.Pointer.EventKindDown;
      const EventKindUp = KindRoot.Hardware.Pointer.EventKindUp;
      const EventKindWheel = KindRoot.Hardware.Pointer.EventKindWheel;
      const ButtonNone = ButtonRoot.Hardware.Pointer.ButtonNone;
      const ButtonLeft = ButtonRoot.Hardware.Pointer.ButtonLeft;
      const ButtonRight = ButtonRoot.Hardware.Pointer.ButtonRight;
      const ButtonMiddle = ButtonRoot.Hardware.Pointer.ButtonMiddle;
      const ButtonBack = ButtonRoot.Hardware.Pointer.ButtonBack;
      const ButtonForward = ButtonRoot.Hardware.Pointer.ButtonForward;
      const page = MotherboardRoot.Hardware.Motherboard.Motherboard;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const TraceHostEvent = TraceOpRoot.Hardware.Diagnostics.TraceHostEvent;
      const PointerHostQueue = BridgeRoot.Hardware.Pointer.PointerHostQueue;
      const Zpp2Status = InputProtocolRoot.Hardware.Pointer.Zpp2Status;
      const serializePointerEvent = InputProtocolRoot.Hardware.Pointer.serializePointerEvent;
      type PointerHostCounters = BridgeRoot.Hardware.Pointer.HostPointerCounters;
      type PointerSnapshotResult = InputProtocolRoot.Hardware.Pointer.PointerSnapshotResult;
      type ProtocolPointerEvent = InputProtocolRoot.Hardware.Pointer.PointerEvent;

      const pointerProtocol = new PointerHostQueue();
      const CoordScale = 256;

      function quantizeWheelAxis(value: number): number {
        if (!Number.isFinite(value)) {
          return 0;
        }
        if (value > 0 && value < 1) {
          return 1;
        }
        if (value < 0 && value > -1) {
          return -1;
        }
        const whole = Math.trunc(value);
        if (!Number.isSafeInteger(whole)) {
          return whole > 0 ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
        }
        return whole;
      }

      function emitPointerEvents(events: readonly ProtocolPointerEvent[]): void {
        for (const event of events) {
          let bytes: Uint8Array;
          try {
            bytes = serializePointerEvent(event);
          } catch {
            continue;
          }
          page.PublishPointerWire(bytes);
        }
      }

      function recordProtocolPointer(kind: number, button: number, point: { readonly x: number; readonly y: number }): void {
        const x = point.x * CoordScale;
        const y = point.y * CoordScale;
        if (kind === EventKindMove) {
          const result = pointerProtocol.move(x, y);
          emitPointerEvents(result.events);
          return;
        }
        if (kind === EventKindDown) {
          const result = pointerProtocol.button(button, true, x, y);
          emitPointerEvents(result.events);
          return;
        }
        if (kind === EventKindUp) {
          const result = pointerProtocol.button(button, false, x, y);
          emitPointerEvents(result.events);
        }
      }

      /** 浏览器键号收成 ZPP2 的键号；不认识的键不发布。 */
      function buttonOf(button: number): number | null {
        if (button === 0) {
          return ButtonLeft;
        }
        if (button === 1) {
          return ButtonMiddle;
        }
        if (button === 2) {
          return ButtonRight;
        }
        if (button === 3) {
          return ButtonBack;
        }
        if (button === 4) {
          return ButtonForward;
        }
        return null;
      }

      /**
       * 把宿主坐标收成画布像素。
       * 松开可以落在画布外，这时夹到边上，好让按住掩码能清掉。
       * 移动和按下出了画布就不发布。
       */
      function locate(event: MouseEvent, clamp: boolean): { readonly x: number; readonly y: number } | null {
        const canvas = document.querySelector("canvas");
        if (!(canvas instanceof HTMLCanvasElement)) {
          return null;
        }
        const rect = canvas.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1 || canvas.width < 1 || canvas.height < 1) {
          return null;
        }
        let x = Math.floor(((event.clientX - rect.left) * canvas.width) / rect.width);
        let y = Math.floor(((event.clientY - rect.top) * canvas.height) / rect.height);
        const inside = x >= 0 && y >= 0 && x < canvas.width && y < canvas.height;
        if (!inside && !clamp) {
          return null;
        }
        if (x < 0) {
          x = 0;
        }
        if (y < 0) {
          y = 0;
        }
        if (x >= canvas.width) {
          x = canvas.width - 1;
        }
        if (y >= canvas.height) {
          y = canvas.height - 1;
        }
        return { x, y };
      }

      /** 关联号只在一次页面会话内唯一；16 位足够覆盖一次采集。 */
      let nextCorrelation = 0;

      function correlation(): number {
        nextCorrelation = nextCorrelation % 65535 + 1;
        return nextCorrelation;
      }

      /** 截住这次鼠标事件并发布。页面上的其它监听不再看见它。 */
      function publish(_kind: number, button: number, event: MouseEvent, _wheel: bigint, clamp: boolean): void {
        event.preventDefault();
        event.stopPropagation();
        const point = locate(event, clamp);
        if (point === null || _kind === EventKindWheel) {
          return;
        }
        recordProtocolPointer(_kind, button, point);
        const id = correlation();
        /* pointermove 太密，只记按下/松开，避免把环冲掉。 */
        if (_kind !== EventKindMove) {
          traceInstant(TraceOp.Input, TraceLayer.Host, -1, id, _kind);
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.PointerPage, _kind);
        }
      }

      /** ZPP2 指针队列计数，供宿主诊断使用。 */
      export function pointerProtocolStats(): PointerHostCounters {
        return pointerProtocol.stats;
      }

      /** 当前指针活动快照。 */
      export function pointerProtocolSnapshot(): PointerSnapshotResult {
        return pointerProtocol.snapshot();
      }

      /** 接上指针的移动、按下、松开和滚轮。必须在封印之后调用。 */
      export function publishPointer(): void {
        window.addEventListener("pointermove", (event: PointerEvent): void => {
          publish(EventKindMove, ButtonNone, event, 0n, false);
        }, true);
        window.addEventListener("pointerdown", (event: PointerEvent): void => {
          const button = buttonOf(event.button);
          if (button === null) {
            return;
          }
          publish(EventKindDown, button, event, 0n, false);
        }, true);
        window.addEventListener("pointerup", (event: PointerEvent): void => {
          const button = buttonOf(event.button);
          if (button === null) {
            return;
          }
          publish(EventKindUp, button, event, 0n, true);
        }, true);
        window.addEventListener("wheel", (event: WheelEvent): void => {
          event.preventDefault();
          event.stopPropagation();
          const point = locate(event, false);
          if (point === null || (event.deltaX === 0 && event.deltaY === 0)) {
            return;
          }
          const wheelXUnits = BigInt(quantizeWheelAxis(event.deltaX)) * BigInt(CoordScale);
          const wheelYUnits = BigInt(quantizeWheelAxis(event.deltaY)) * BigInt(CoordScale);
          const wheelResult = pointerProtocol.wheel(
            point.x * CoordScale,
            point.y * CoordScale,
            wheelXUnits,
            wheelYUnits,
          );
          if (wheelResult.status !== Zpp2Status.Ok) {
            return;
          }
          emitPointerEvents(wheelResult.events);
          const id = correlation();
          traceInstant(TraceOp.Input, TraceLayer.Host, -1, id, EventKindWheel);
          traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.PointerPage, EventKindWheel);
        }, { capture: true, passive: false });
        window.addEventListener("contextmenu", (event: MouseEvent): void => {
          event.preventDefault();
          event.stopPropagation();
        }, true);
      }
    }
  }
}
