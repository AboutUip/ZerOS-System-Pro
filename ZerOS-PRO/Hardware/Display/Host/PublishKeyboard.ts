/**
 * @file PublishKeyboard.ts
 * @desc 浏览器键盘事件进入 ZKP2 线格式队列，再交给主板输入环。
 *       物理键按 USB HID usage + 修饰位发送 KeyDown/KeyUp/KeyRepeat；
 *       beforeinput 的 insertText 和 IME 组合输入发送 TextCommit/ComposePreview/ComposeClear，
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
      const EventKindPress = KindRoot.Hardware.Keyboard.EventKindPress;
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
      const keypadUsage = LayoutRoot.Hardware.Keyboard.keypadUsage;
      type KeyboardHostCounters = BridgeRoot.Hardware.Keyboard.HostKeyboardCounters;
      type KeyboardSnapshotResult = InputProtocolRoot.Hardware.Keyboard.KeyboardSnapshotResult;

      const protocolQueue = new KeyboardHostQueue();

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
            page.PublishKeyboardWire(bytes);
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

      // 按住小键盘键时切换 NumLock 或 Shift，松开仍需配对按下时发布的 usage。
      const heldKeypad = new Map<string, number>();
      function eventUsage(kind: number, event: KeyboardEvent): number | null {
        if (!event.code.startsWith("Numpad")) return hidUsageOfCode(event.code);
        const held = heldKeypad.get(event.code);
        if (kind === EventKindUp) {
          heldKeypad.delete(event.code);
          return held ?? keypadUsage(event.code, event.key);
        }
        if (event.repeat && held !== undefined) return held;
        const usage = keypadUsage(event.code, event.key);
        if (usage !== null) heldKeypad.set(event.code, usage);
        return usage;
      }

      function recordProtocolKey(kind: number, event: KeyboardEvent, usage: number): boolean {
        if (kind === EventKindPress) {
          return false;
        }
        const action = kind === EventKindUp
          ? Zkp2Action.KeyUp
          : event.repeat
            ? Zkp2Action.KeyRepeat
            : Zkp2Action.KeyDown;
        const result = protocolQueue.key(action, usage, eventModifiers(event));
        emitAccepted(result);
        return result.status === Zkp2Status.Ok && result.accepted === 1;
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

      /** 刚处理过的字符按下。紧随其后的同文 beforeinput 不再发第二遍。 */
      let keydownText: string | null = null;
      let composing = false;
      let sequenceHint = 0;

      function nextSequenceHint(): number {
        sequenceHint = (sequenceHint + 1) & 0xffff;
        if (sequenceHint === 0) {
          sequenceHint = 1;
        }
        return sequenceHint;
      }

      function publishInsertedText(event: InputEvent): void {
        if (event.inputType !== "insertText" || typeof event.data !== "string" || event.data.length === 0) {
          return;
        }
        const characters = Array.from(event.data);
        const prior = keydownText;
        keydownText = null;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (composing) {
          return;
        }
        if (prior !== null && characters.length === 1 && characters[0] === prior) {
          return;
        }
        recordTextCommit(event.data);
      }

      function publishCompositionPreview(event: CompositionEvent): void {
        if (typeof event.data !== "string") {
          return;
        }
        recordComposePreview(event.data);
      }

      /** 截住这次键盘事件并按 ZKP2 发布。页面上的其它监听不再看见它。 */
      function publish(kind: number, event: KeyboardEvent): void {
        event.preventDefault();
        event.stopPropagation();
        if (composing) {
          return;
        }
        /* 只有按下/连按产生字形与输入；松开只更新协议按下快照。 */
        const usage = eventUsage(kind, event);
        if (usage === null) return;
        const accepted = recordProtocolKey(kind, event, usage);
        if (!accepted && kind !== EventKindUp) {
          return;
        }
        const id = nextSequenceHint();
        if (kind === EventKindDown) {
          noteProbeInput(id);
        }
        perfMark(PerfProbeKind.PageKey, id, kind, usage, 0);
        perfCounter(PerfProbeKind.PageKey);
        if (kind !== EventKindUp) {
          traceInstant(TraceOp.Input, TraceLayer.Host, -1, id, usage);
        }
        traceInstant(TraceOp.HostEvent, TraceLayer.Host, -1, TraceHostEvent.KeyboardPage, usage);
      }

      /** ZKP2 队列计数，用于宿主诊断与测试。 */
      export function keyboardProtocolStats(): KeyboardHostCounters {
        return protocolQueue.stats;
      }

      /** 当前按下的键快照，并清除可能的显式失步。 */
      export function keyboardProtocolSnapshot(): KeyboardSnapshotResult {
        return protocolQueue.snapshot();
      }

      /**
       * 接上键盘监听。必须在本页封印之前调用。
       * IME 组合输入用 compositionstart/update/end 转成协议事件，不再逐键等待固定环。
       */
      export function publishKeyboard(): void {
        const host = globalThis as typeof globalThis & { ZerOSFeedText?: (text: string) => Promise<number> };
        host.ZerOSFeedText = (text: string): Promise<number> => {
          const count = Array.from(text).length;
          recordTextCommit(text);
          return Promise.resolve(count);
        };
        window.addEventListener("compositionstart", (): void => {
          composing = true;
          keydownText = null;
        }, true);
        window.addEventListener("compositionupdate", (event: Event): void => {
          composing = true;
          keydownText = null;
          publishCompositionPreview(event as CompositionEvent);
        }, true);
        window.addEventListener("compositionend", (event: Event): void => {
          const data = (event as CompositionEvent).data;
          composing = false;
          keydownText = null;
          if (typeof data === "string" && data.length > 0) {
            recordTextCommit(data);
          } else {
            recordComposeClear();
          }
        }, true);
        window.addEventListener("beforeinput", (event: Event): void => {
          publishInsertedText(event as InputEvent);
        }, true);
        // 仅消费用户发起的粘贴事件。正文经 TextCommit 到客机；过滤控制序列，
        // 避免剪贴板中的 ESC 提前退出粘贴模式。普通 Ctrl-V 保留给编辑器的块选择。
        window.addEventListener("paste", (event: ClipboardEvent): void => {
          const value = event.clipboardData?.getData("text/plain");
          if (value === undefined || value.length === 0 || composing) return;
          event.preventDefault();
          event.stopPropagation();
          const text = Array.from(value.replace(/\r\n?/gu, "\n")).filter((c) => {
            const code = c.codePointAt(0) ?? 0;
            return code === 9 || code === 10 || (code >= 32 && code !== 127);
          }).join("");
          recordTextCommit(`\u001b[200~${text}\u001b[201~`);
        }, true);
        window.addEventListener("keydown", (event: KeyboardEvent): void => {
          if ((event.code === "KeyV" && (event.metaKey || (event.ctrlKey && event.shiftKey)))
            || (event.code === "Insert" && event.shiftKey)) return;
          if (composing) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          const chars = Array.from(event.key);
          keydownText = chars.length === 1 ? event.key : null;
          queueMicrotask((): void => {
            keydownText = null;
          });
          publish(EventKindDown, event);
        }, true);
        window.addEventListener("keyup", (event: KeyboardEvent): void => {
          if (composing) {
            return;
          }
          publish(EventKindUp, event);
        }, true);
      }
    }
  }
}
