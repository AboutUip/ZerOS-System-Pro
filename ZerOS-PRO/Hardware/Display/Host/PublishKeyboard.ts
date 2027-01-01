/**
 * @file PublishKeyboard.ts
 * @desc 浏览器键盘事件进入 ZKP2 线格式队列，再交给主板输入环。
 *       物理键按 USB HID usage + 修饰位发送 KeyDown/KeyUp/KeyRepeat；
 *       画布的文本和 IME 组合输入发送 TextCommit/ComposePreview/ComposeClear，
 *       不再逐字符等待固定 5 槽固件环，也不经过旧 ZKP2 七字包。
 */

import { ZerOS as KindRoot } from "../../Keyboard/Enum/EventKind";
import { ZerOS as BridgeRoot } from "../../Keyboard/Host/InputHostBridge";
import { ZerOS as InputProtocolRoot } from "../../Keyboard/Structure/InputProtocol";
import { ZerOS as LayoutRoot } from "../../Keyboard/Structure/KeyboardLayout";
import { ZerOS as MotherboardRoot } from "../../Motherboard/Bootstrap/Motherboard";
import { ZerOS as TracePageRoot } from "../../Diagnostics/Host/TracePage";
import { ZerOS as PerfProbeRoot } from "../../Diagnostics/Host/PerfProbePage";
import { ZerOS as PerfProbeEntryRoot } from "../../Diagnostics/Structure/PerfProbeEntry";
import { ZerOS as TraceOpRoot } from "../../Diagnostics/Enum/TraceOp";

export namespace ZerOS {
  export namespace Hardware {
    export namespace Display {
      const EventKindDown = KindRoot.Hardware.Keyboard.EventKindDown;
      const EventKindUp = KindRoot.Hardware.Keyboard.EventKindUp;
      const page = MotherboardRoot.Hardware.Motherboard.Motherboard;
      const traceInstant = TracePageRoot.Hardware.Diagnostics.traceInstant;
      const perfMark = PerfProbeRoot.Hardware.Diagnostics.perfMark;
      const perfCounter = PerfProbeRoot.Hardware.Diagnostics.perfCounter;
      const noteProbeInput = PerfProbeRoot.Hardware.Diagnostics.noteProbeInput;
      const PerfProbeKind = PerfProbeEntryRoot.Hardware.Diagnostics.PerfProbeKind;
      const TraceOp = TraceOpRoot.Hardware.Diagnostics.TraceOp;
      const TraceLayer = TraceOpRoot.Hardware.Diagnostics.TraceLayer;
      const TraceHostEvent = TraceOpRoot.Hardware.Diagnostics.TraceHostEvent;
      const KeyboardHostQueue = BridgeRoot.Hardware.Keyboard.KeyboardHostQueue;
      const splitTextCommit = BridgeRoot.Hardware.Keyboard.splitTextCommit;
      const Zkp2Action = InputProtocolRoot.Hardware.Keyboard.Zkp2Action;
      const Zkp2Status = InputProtocolRoot.Hardware.Keyboard.Zkp2Status;
      const serializeKeyboardEvent = InputProtocolRoot.Hardware.Keyboard.serializeKeyboardEvent;
      const hidUsageOfCode = LayoutRoot.Hardware.Keyboard.hidUsageOfCode;
      type KeyboardHostCounters = BridgeRoot.Hardware.Keyboard.HostKeyboardCounters;
      type KeyboardSnapshotResult = InputProtocolRoot.Hardware.Keyboard.KeyboardSnapshotResult;

      const protocolQueue = new KeyboardHostQueue();
      const sendToBoard = (bytes: Uint8Array): void => { page.PublishKeyboardWire(bytes); };
      let publishFrame = sendToBoard;

      function emitAccepted(result: { readonly status: number; readonly accepted: number }): void {
        if (result.status === Zkp2Status.Ok && result.accepted === 1) {
          const read = protocolQueue.read(1);
          for (const event of read.events) {
            let bytes: Uint8Array;
            try {
              bytes = serializeKeyboardEvent(event);
            } catch {
              continue;
            }
            publishFrame(bytes);
          }
          return;
        }
        if (result.status === Zkp2Status.Overflow) {
          protocolQueue.snapshot();
        }
      }

      function eventModifiers(event: KeyboardEvent): number {
        let modifiers = 0;
        if (event.shiftKey) {
          modifiers += 1;
        }
        if (event.ctrlKey) {
          modifiers += 2;
        }
        if (event.altKey) {
          modifiers += 4;
        }
        if (event.metaKey) {
          modifiers += 8;
        }
        return modifiers;
      }

      function recordTextCommit(text: string): void {
        for (const chunk of splitTextCommit(text, protocolQueue.textBytesLimit)) {
          emitAccepted(protocolQueue.textCommit(chunk));
        }
      }

      function recordComposePreview(text: string): void {
        if (text.length === 0) {
          emitAccepted(protocolQueue.composeClear());
          return;
        }
        const chunks = splitTextCommit(text, protocolQueue.textBytesLimit);
        if (chunks.length === 0) {
          emitAccepted(protocolQueue.composeClear());
          return;
        }
        for (const chunk of chunks) {
          emitAccepted(protocolQueue.composePreview(chunk));
        }
      }

      function recordComposeClear(): void {
        emitAccepted(protocolQueue.composeClear());
      }

      let sequenceHint = 0;

      function nextSequenceHint(): number {
        sequenceHint = (sequenceHint + 1) & 0xffff;
        if (sequenceHint === 0) {
          sequenceHint = 1;
        }
        return sequenceHint;
      }

      function publishKey(action: number, usage: number, modifiers: number): boolean {
        const result = protocolQueue.key(action, usage, modifiers);
        emitAccepted(result);
        if (result.status !== Zkp2Status.Ok || result.accepted !== 1) return false;
        const id = nextSequenceHint();
        if (action !== Zkp2Action.KeyUp) {
          noteProbeInput(id);
          traceInstant(TraceOp.Input, TraceLayer.Host, -1, id, usage);
        }
        const kind = action === Zkp2Action.KeyUp ? EventKindUp : EventKindDown;
        perfMark(PerfProbeKind.PageKey, id, kind, usage, 0);
        perfCounter(PerfProbeKind.PageKey);
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.KeyboardPage, usage);
        return true;
      }

      /** ZKP2 队列计数，用于宿主诊断与测试。 */
      export function keyboardProtocolStats(): KeyboardHostCounters {
        return protocolQueue.stats;
      }

      /** 当前按下的键快照，并清除可能的显式失步。 */
      export function keyboardProtocolSnapshot(): KeyboardSnapshotResult {
        return protocolQueue.snapshot();
      }

      interface CanvasEditContext extends EventTarget {
        readonly text: string;
        updateText(start: number, end: number, text: string): void;
        updateSelection(start: number, end: number): void;
      }

      /** 直接在画布上接收原生文本和输入法事件。 */
      export function publishKeyboard(surface: HTMLCanvasElement, send = sendToBoard): void {
        publishFrame = send;
        const Context = (window as Window & { EditContext?: new () => CanvasEditContext }).EditContext;
        const context = typeof Context === "function" ? new Context() : null;
        surface.tabIndex = 0;
        surface.spellcheck = false;
        surface.style.outline = "none";
        surface.style.caretColor = "transparent";
        if (context !== null) Object.assign(surface, { editContext: context });
        else surface.contentEditable = "plaintext-only";
        surface.focus({ preventScroll: true });
        const held = new Map<string, number>();
        let composing = false;
        let pasteKey: string | null = null;
        const active = (): boolean => !document.hidden && document.hasFocus() && document.activeElement === surface;
        const clearText = (): void => {
          if (context !== null) {
            context.updateText(0, context.text.length, "");
            context.updateSelection(0, 0);
          } else if (surface.hasChildNodes()) surface.replaceChildren();
        };

        const editor: EventTarget = context ?? surface;
        editor.addEventListener("compositionstart", (event): void => {
          composing = event.isTrusted && active();
        }, true);
        editor.addEventListener("compositionupdate", (event): void => {
          if (context === null && event.isTrusted && composing && active()) recordComposePreview((event as CompositionEvent).data);
        }, true);
        editor.addEventListener("compositionend", (event): void => {
          if (!event.isTrusted || !composing || !active()) return;
          composing = false;
          const text = (event as CompositionEvent).data;
          clearText();
          recordComposeClear();
          if (text.length > 0) recordTextCommit(text);
        }, true);
        context?.addEventListener("textupdate", (event): void => {
          if (!event.isTrusted || !active()) return;
          const text = context.text;
          if (composing) {
            if (text.length > 0) recordComposePreview(text);
            return;
          }
          clearText();
          if (pasteKey === null && text.length > 0) recordTextCommit(text);
        }, true);
        window.addEventListener("beforeinput", (event: InputEvent): void => {
          if (!event.isTrusted || !active() || event.target !== surface || pasteKey !== null) return;
          if (context !== null) {
            if (event.inputType === "insertText" || event.inputType === "insertCompositionText") event.stopImmediatePropagation();
            return;
          }
          if (composing || event.isComposing) {
            // Don't let the display seal cancel native composition updates.
            if (event.inputType === "insertCompositionText") event.stopImmediatePropagation();
            return;
          }
          event.preventDefault();
          // IME commits belong to compositionend, not insertCompositionText / insertFromComposition.
          if (event.inputType === "insertText" && event.data !== null && event.data.length > 0) {
            recordTextCommit(event.data);
          }
        }, true);
        window.addEventListener("keydown", (event: KeyboardEvent): void => {
          if (!active() || !event.isTrusted) return;
          const textModifiers = !event.metaKey && (!(event.ctrlKey || event.altKey) || event.getModifierState("AltGraph"));
          const editing = textModifiers && (composing || event.isComposing || event.key === "Dead" || event.key === "Process"
            || Array.from(event.key).length === 1);
          // Let Chromium dispatch paste. Only the guest decides whether to request ZCB1 data.
          pasteKey = (event.ctrlKey || event.metaKey) && !event.altKey && event.code === "KeyV" ? event.code : null;
          if (!editing && pasteKey === null) event.preventDefault();
          event.stopPropagation();
          const usage = hidUsageOfCode(event.code);
          if (usage === null || event.repeat !== held.has(event.code)) return;
          if (publishKey(event.repeat ? Zkp2Action.KeyRepeat : Zkp2Action.KeyDown, usage, eventModifiers(event))) {
            held.set(event.code, usage);
          }
        }, true);
        window.addEventListener("keyup", (event: KeyboardEvent): void => {
          if (!event.isTrusted) return;
          if (event.code === pasteKey) pasteKey = null;
          const usage = held.get(event.code);
          if (usage === undefined) return;
          held.delete(event.code);
          publishKey(Zkp2Action.KeyUp, usage, eventModifiers(event));
        }, true);
        const reset = (): void => {
          // A focus reset cancels unfinished input. Deliver the cancellation
          // before the synthetic releases so they cannot complete a gesture.
          if (composing || held.size !== 0) recordComposeClear();
          for (const [code, usage] of held) {
            held.delete(code);
            let modifiers = 0;
            for (const down of held.values()) {
              if (down >= 0xe0 && down <= 0xe7) modifiers |= [2, 1, 4, 8][down & 3] ?? 0;
            }
            publishKey(Zkp2Action.KeyUp, usage, modifiers);
          }
          composing = false;
          pasteKey = null;
          clearText();
        };
        surface.addEventListener("blur", reset);
        window.addEventListener("blur", (event) => { if (event.target === window) reset(); });
        window.addEventListener("mousedown", (event) => {
          if (event.target instanceof HTMLCanvasElement) {
            event.preventDefault();
            if (document.activeElement !== surface) surface.focus({ preventScroll: true });
          }
        });
        window.addEventListener("pagehide", reset);
        document.addEventListener("visibilitychange", () => { if (document.hidden) reset(); });
      }
    }
  }
}
