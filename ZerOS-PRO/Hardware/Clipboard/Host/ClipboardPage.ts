import { ZerOS as ProtocolRoot } from "../Structure/ClipboardProtocol";

export namespace ZerOS.Hardware.Clipboard {
  const Protocol = ProtocolRoot.Hardware.Clipboard;
  type ClipboardCall = ProtocolRoot.Hardware.Clipboard.ClipboardCall;
  type ClipboardReply = ProtocolRoot.Hardware.Clipboard.ClipboardReply;
  type Status = ProtocolRoot.Hardware.Clipboard.ClipboardStatus;
  const Code = Protocol.ClipboardStatus;

  export interface BrowserClipboard {
    readText(): Promise<string>;
    writeText(text: string): Promise<void>;
  }

  function validity(call: ClipboardCall, focus: Int32Array): Status {
    if (Atomics.load(focus, 0) !== call.focus || (call.focus & 1) === 0
      || Atomics.load(call.words, call.generationIndex) !== call.generation
      || Atomics.load(call.words, call.leaseIndex) !== call.lease) return Code.Stale;
    return Date.now() >= call.deadline ? Code.Expired : Code.Ok;
  }

  function result(call: ClipboardCall, status: Status, bytes = new Uint8Array(0)): ClipboardReply {
    return { serial: call.serial, status, bytes };
  }

  function readResult(call: ClipboardCall, text: string): ClipboardReply {
    if (text.length > call.capacity) return result(call, Code.TooLarge);
    const output = new Uint8Array(Math.min(call.capacity, text.length * 3));
    const { read, written } = new TextEncoder().encodeInto(text, output);
    return read === text.length ? result(call, Code.Ok, output.subarray(0, written)) : result(call, Code.TooLarge);
  }

  export async function invokeBrowserClipboard(
    call: ClipboardCall,
    focus: Int32Array,
    clipboard: BrowserClipboard | undefined,
    activated: boolean,
  ): Promise<ClipboardReply> {
    const reply = (status: Status): ClipboardReply => result(call, status);
    const before = validity(call, focus);
    if (before !== Code.Ok) return reply(before);
    if (clipboard === undefined) return reply(Code.Unavailable);
    if (!activated) return reply(Code.ActivationRequired);

    try {
      if (call.read) {
        const text = await clipboard.readText();
        const after = validity(call, focus);
        if (after !== Code.Ok) return reply(after);
        return readResult(call, text);
      }
      await clipboard.writeText(call.text);
      return reply(validity(call, focus));
    } catch (error: unknown) {
      const after = validity(call, focus);
      if (after !== Code.Ok) return reply(after);
      if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
        return reply(Code.Denied);
      }
      return reply(Code.Failed);
    }
  }

  /** Owns browser focus and API access; the board alone owns the DeviceBus slot. */
  export function openClipboardPage(attach: (port: MessagePort, focus: SharedArrayBuffer) => void, canvas: HTMLCanvasElement): void {
    if (typeof SharedArrayBuffer === "undefined" || typeof Atomics.waitAsync !== "function") return;
    const channel = new MessageChannel();
    const focus = new Int32Array(new SharedArrayBuffer(4));
    const lifetime = 1500;
    let snapshot: { text: string | null; expires: number } | null = null;
    let timer: number | undefined;
    let pageVisible = true;
    function discard(): void {
      snapshot = null;
      window.clearTimeout(timer);
    }
    function respond(reply: ClipboardReply): void {
      channel.port1.postMessage(reply, [reply.bytes.buffer]);
    }
    function setFocus(active: boolean): void {
      const current = Atomics.load(focus, 0);
      if ((current & 1) === Number(active)) return;
      Atomics.store(focus, 0, ((current & ~1) + 2) | Number(active));
      discard();
      channel.port1.postMessage(null);
    }
    const syncFocus = (): void => { setFocus(pageVisible && !document.hidden && document.hasFocus() && document.activeElement === canvas); };
    canvas.addEventListener("focus", syncFocus);
    canvas.addEventListener("blur", () => { setFocus(false); });
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", () => { setFocus(false); });
    window.addEventListener("pagehide", () => { pageVisible = false; setFocus(false); });
    window.addEventListener("pageshow", () => { pageVisible = true; syncFocus(); });
    document.addEventListener("visibilitychange", syncFocus);
    syncFocus();

    window.addEventListener("keydown", discard, true);
    window.addEventListener("pointerdown", discard, true);
    window.addEventListener("paste", (event): void => {
      event.preventDefault();
      // With no DOM selection Chromium can target the body. Focus must still belong to the canvas.
      if (!event.isTrusted || (event.target !== canvas && event.target !== document.body)) return;
      discard();
      syncFocus();
      if ((Atomics.load(focus, 0) & 1) === 0) return;
      const text = event.clipboardData?.getData("text/plain") ?? "";
      snapshot = { text: text.length <= Protocol.ClipboardTextLimit ? text : null, expires: performance.now() + lifetime };
      timer = window.setTimeout(discard, lifetime);
    }, true);

    async function perform(call: ClipboardCall): Promise<ClipboardReply> {
      const before = validity(call, focus);
      if (before !== Code.Ok) return result(call, before);
      const paste = snapshot;
      discard();
      if (call.confirm) return result(call, Code.Unavailable);
      if (call.read && paste !== null && performance.now() < paste.expires) {
        return paste.text === null ? result(call, Code.TooLarge) : readResult(call, paste.text);
      }
      if (!navigator.userActivation.isActive) return result(call, Code.ActivationRequired);
      const api = window.isSecureContext ? navigator.clipboard : undefined;
      if (typeof api?.[call.read ? "readText" : "writeText"] !== "function") return result(call, Code.Unavailable);
      if (call.read) {
        try {
          const permission = await navigator.permissions.query({ name: "clipboard-read" as PermissionName });
          if (permission.state !== "granted") return result(call, Code.Denied);
        } catch {
          return result(call, Code.Denied);
        }
        syncFocus();
      }
      return invokeBrowserClipboard(call, focus, api, navigator.userActivation.isActive);
    }

    channel.port1.onmessage = (event: MessageEvent<ClipboardCall | null>): void => {
      syncFocus();
      if (event.data === null) discard();
      else void perform(event.data).then(respond);
    };
    attach(channel.port2, focus.buffer);
  }
}
