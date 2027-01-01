import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { browserExecutable } from './browser-executable.mjs';
import { prepareClipboard, browserFrames, inspectGrid, inspectKeyboard } from "./terminal-browser-observe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

// Feed the real page adapter from an isolated browser model. A real OS paste
// would expose the user's clipboard to the test, and dispatchEvent is untrusted.
async function checkPasteHandoff() {
  const { outputFiles } = await build({ entryPoints:[path.join(here, '../ZerOS-PRO/Hardware/Clipboard/Host/ClipboardPage.ts')],
    bundle:true, write:false, format:'iife', globalName:'adapter', platform:'browser', target:'es2022' });
  const listeners = new Map();
  const canvas = { addEventListener() {} };
  let focused = true;
  const document = { activeElement:canvas, body:{}, hidden:false, hasFocus:() => focused, addEventListener() {} };
  const window = { addEventListener:(name, handler) => listeners.set(name, handler), setTimeout, clearTimeout, isSecureContext:true };
  const context = { window, document, navigator:{ userActivation:{ isActive:false } },
    performance, MessageChannel, SharedArrayBuffer, TextEncoder };
  const api = runInNewContext(outputFiles[0].text + '\nadapter.ZerOS.Hardware.Clipboard', context);
  let board, focus;
  api.openClipboardPage((port, memory) => { board = port; focus = new Int32Array(memory); }, canvas);
  const words = new BigInt64Array(new SharedArrayBuffer(16));
  words.set([5n, 6n]);
  let serial = 0;
  async function read(capacity = 50) {
    const id = ++serial;
    const response = new Promise(resolve => {
      board.onmessage = ({data}) => { if (data?.serial === id) resolve(data); };
    });
    board.postMessage({ serial:id, read:true, confirm:false, capacity, focus:focus[0], deadline:Date.now()+10000,
      generation:5n, lease:6n, generationIndex:0, leaseIndex:1, words });
    const reply = await response;
    return [reply.status, new TextDecoder().decode(reply.bytes)];
  }
  function paste(target) {
    let canceled = false;
    listeners.get('paste')({ target, isTrusted:true, preventDefault:() => { canceled = true; },
      clipboardData:{ getData(mime) { assert.equal(mime, 'text/plain'); return '中🙂'; } } });
    assert.ok(canceled);
  }
  try {
    paste(canvas);
    assert.deepEqual(await read(), [0, '中🙂']);
    assert.deepEqual(await read(), [7, ''], 'native data is single-use');
    paste(document.body);
    assert.deepEqual(await read(6), [3, ''], 'reject oversized UTF-8 as a whole');
    paste(canvas);
    focused = false; listeners.get('blur')();
    focused = true; listeners.get('focus')();
    assert.deepEqual(await read(), [7, ''], 'focus loss clears unread text');
    paste(canvas); listeners.get('keydown')();
    assert.deepEqual(await read(), [7, ''], 'later input cannot consume an earlier paste');
  } finally { board.close(); }
  console.log('PASS ZCB1 paste handoff without Clipboard API: plain text, single use, UTF-8 limit, focus and input changes');
}
await checkPasteHandoff();
const chromium = browserExecutable(process.env.CLIPBOARD_CHROMIUM);
const { outputFiles } = await build({ entryPoints: [path.join(here, "fixtures/clipboard-browser.ts")],
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022" });
const observeModules = {
  "/Hardware/Motherboard/Bootstrap/Motherboard.ts": `export const ZerOS={Hardware:{Motherboard:{Motherboard:{ReadKernel:(...args)=>fixture.readKernel(...args)}}}};`,
  "/Hardware/Machine/MachineLayout.generated.ts": `export const ZerOS={Hardware:{get Machine(){return fixture.machineLayout}}};`,
  "/Hardware/Display/Host/PublishKeyboard.ts": `export const ZerOS={Hardware:{Display:{keyboardProtocolStats:()=>fixture.keyboardStats()}}};`,
  "/Hardware/DeviceBus/Config/DeviceBusLayout.ts": `export const ZerOS={Hardware:{get DeviceBus(){return fixture.busLayout}}};`,
};
const server = createServer((request, response) => {
  const module = observeModules[request.url];
  const script = request.url === "/fixture.mjs" ? outputFiles[0].contents : module;
  response.writeHead(200, {
    "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp",
    "Content-Type": script ? "application/javascript" : "text/html",
  });
  response.end(script ?? '<!doctype html><canvas></canvas><script type="module" src="/fixture.mjs"></script>');
});
const scratch = path.resolve(process.env.CLIPBOARD_WORKDIR || os.tmpdir());
fs.mkdirSync(scratch, { recursive: true });
const profile = fs.mkdtempSync(path.join(scratch, "clipboard-browser-"));
let browser;
let socket;
let watchdog;

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = spawn(chromium, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-sync", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const timeout = new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error("clipboard browser fixture timed out")), 20000); });
  await Promise.race([timeout, (async () => {
    const debug = await new Promise((resolve, reject) => {
      let stderr = "";
      browser.stderr.on("data", (data) => {
        stderr += data;
        const match = /DevTools listening on ws:\/\/(127\.0\.0\.1:\d+)\//.exec(stderr);
        if (match) resolve(match[1]);
      });
      browser.once("error", reject);
      browser.once("exit", (code) => reject(new Error(`browser exit ${code}: ${stderr}`)));
    });
    const targets = await (await fetch(`http://${debug}/json/list`)).json();
    const page = targets.find((target) => target.type === "page");
    assert.ok(page);
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket, "open");
    const pending = new Map();
    const eventsByName = new EventTarget();
    let seq = 0;
    socket.onmessage = ({ data }) => {
      const reply = JSON.parse(data);
      if (reply.method) eventsByName.dispatchEvent(new Event(reply.method));
      const waiter = pending.get(reply.id);
      if (!waiter) return;
      pending.delete(reply.id);
      if (reply.error) waiter.reject(new Error(reply.error.message));
      else waiter.resolve(reply.result);
    };
    const cdp = (method, params) => new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
      return result.result.value;
    };
    await cdp("Page.enable");
    await cdp("Page.bringToFront");
    const clipboard = await prepareClipboard(cdp, evaluate);
    const frames = browserFrames(cdp, evaluate);
    const loaded = once(eventsByName, "Page.loadEventFired");
    await cdp("Page.navigate", { url: origin });
    await loaded;
    assert.equal(await evaluate("typeof fixture"), "object");
    assert.ok(await clipboard.ready());
    await clipboard.set("文🙂\r\n");
    assert.deepEqual(await evaluate("fixture.transact(true)"), { status: 7, text: "" });
    assert.deepEqual(await evaluate("fixture.transact(false, 'blocked')"), { status: 7, text: "" });
    assert.deepEqual(await evaluate("fixture.transact(true, '', true)"), { status: 2, text: "" });
    assert.deepEqual(await evaluate("fixture.transact(false, 'blocked', true)"), { status: 2, text: "" });
    assert.deepEqual(await clipboard.stats(), { reads:0, writes:0 });
    assert.ok(await clipboard.canvasOnly());
    assert.equal(await evaluate("document.activeElement.tagName"), "CANVAS");
    await evaluate(`window.addEventListener('keydown', e => {
      if (e.code === 'KeyV') globalThis.pasteDefault = !e.defaultPrevented;
    }, true)`);
    await clipboard.guardNative();
    const key = (type, code, value, options = {}) => cdp("Input.dispatchKeyEvent", { type, code, key: value, ...options });
    const physicalTap = async (code, value, options = {}) => {
      await key("rawKeyDown", code, value, options);
      await key("keyUp", code, value, options);
    };
    // Chromium's RawKeyDown intentionally carries no text, even for a printable key.
    await physicalTap("KeyA", "a");
    assert.deepEqual(await evaluate("fixture.events"), [[4, 1, 0, ""], [4, 2, 0, ""]]);
    // KeyDown with text models the browser's normal printable-key default action.
    await key("keyDown", "KeyA", "a", { text: "a" });
    await key("keyDown", "KeyA", "a", { text: "a", autoRepeat: true });
    await key("keyUp", "KeyA", "a");
    await cdp("Input.insertText", { text: "文🙂" });
    await clipboard.permission('prompt');
    assert.equal(await evaluate(`(() => {
      const data = new DataTransfer(); data.setData('text/plain','reject');
      return document.activeElement.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data,cancelable:true,bubbles:true}));
    })()`), false);
    assert.deepEqual(await evaluate("fixture.transact(true)"), { status: 1, text: "" });
    await clipboard.permission('denied');
    assert.deepEqual(await evaluate("fixture.transact(true)"), { status: 1, text: "" });
    assert.deepEqual(await clipboard.stats(), { reads:0, writes:0 });
    await clipboard.permission('granted');
    assert.deepEqual(await evaluate("fixture.transact(true)"), { status: 0, text: "文🙂\r\n" });
    assert.deepEqual(await evaluate("fixture.transact(false, 'fake write')"), { status: 0, text: "" });
    assert.deepEqual(await evaluate("fixture.transact(true)"), { status: 0, text: "fake write" });
    await clipboard.denyRead(true);
    assert.deepEqual(await evaluate("fixture.transact(true)"), { status: 1, text: "" });
    await key("rawKeyDown", "ControlLeft", "Control", { modifiers: 2 });
    await key("rawKeyDown", "ShiftLeft", "Shift", { modifiers: 10 });
    await physicalTap("KeyC", "C", { modifiers: 10 });
    // Even with a text-carrying keyboard event, the modified chord is only physical.
    await key("keyDown", "KeyV", "V", { modifiers: 10, text: "V" });
    await key("keyUp", "KeyV", "V", { modifiers: 10 });
    assert.equal(await evaluate('pasteDefault'), true);
    await key("keyUp", "ShiftLeft", "Shift", { modifiers: 2 });
    await physicalTap("KeyC", "c", { modifiers: 2 });
    await key("keyUp", "ControlLeft", "Control");
    await physicalTap("Numpad1", "End", { isKeypad: true });
    await physicalTap("End", "End");
    await key("rawKeyDown", "AltRight", "Alt", { modifiers: 1 });
    await evaluate("(() => { const input = document.activeElement; input.blur(); input.focus(); })()");
    await cdp("Input.imeSetComposition", { text: "pin", selectionStart: 3, selectionEnd: 3 });
    assert.deepEqual(await evaluate("fixture.events.at(-1)"), [0, 4, 0, "pin"]);
    await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: 20, y: 20, button: "left", clickCount: 1 });
    await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: 20, y: 20, button: "left", clickCount: 1 });
    assert.equal(await evaluate("document.activeElement.tagName"), "CANVAS");
    await cdp("Input.insertText", { text: "中文" });
    await cdp("Input.insertText", { text: "中文" }); // Independent insertion, even if identical to the IME result.
    await evaluate("document.activeElement.dispatchEvent(new InputEvent('beforeinput', {inputType:'insertFromPaste',data:'reject',bubbles:true,composed:true,cancelable:true}))");
    await key("keyUp", "AltRight", "Alt");
    const events = await evaluate("fixture.events");
    assert.deepEqual(events, [
      [4, 1, 0, ""], [4, 2, 0, ""], [4, 1, 0, ""], [0, 5, 0, "a"], [4, 3, 0, ""], [0, 5, 0, "a"], [4, 2, 0, ""], [0, 5, 0, "文🙂"],
      [224, 1, 2, ""], [225, 1, 3, ""], [6, 1, 3, ""], [6, 2, 3, ""], [25, 1, 3, ""], [25, 2, 3, ""],
      [225, 2, 2, ""], [6, 1, 2, ""], [6, 2, 2, ""], [224, 2, 0, ""], [89, 1, 0, ""], [89, 2, 0, ""], [77, 1, 0, ""], [77, 2, 0, ""],
      [230, 1, 4, ""], [0, 6, 0, ""], [230, 2, 0, ""], [0, 4, 0, "pin"], [0, 4, 0, "中文"], [0, 6, 0, ""], [0, 5, 0, "中文"], [0, 5, 0, "中文"],
    ]);
    await key('rawKeyDown', 'ShiftRight', 'Shift', { modifiers: 8 });
    await evaluate('(() => { const canvas = document.activeElement; canvas.blur(); canvas.focus(); })()');
    await key('keyUp', 'ShiftRight', 'Shift');
    assert.deepEqual(await evaluate(`fixture.events.splice(${events.length})`),
      [[229, 1, 1, ''], [0, 6, 0, ''], [229, 2, 0, '']], 'reset must cancel before releasing held keys, exactly once');
    await cdp("Input.imeSetComposition", { text: "yin", selectionStart: 3, selectionEnd: 3 });
    await cdp("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
    const cleared = (await evaluate("fixture.events")).slice(events.length);
    assert.deepEqual(cleared[0], [0, 4, 0, "yin"]);
    assert.deepEqual(cleared.at(-1), [0, 6, 0, ""]);
    assert.ok(cleared.every((event) => event[1] !== 5), "a canceled composition must not submit its preedit text");
    assert.deepEqual(await clipboard.stats(), { reads:3, writes:1 });
    assert.ok(await clipboard.canvasOnly());
    assert.equal(await clipboard.unexpectedNative(), 1, 'only the synthetic paste above reached the guard');
    const beforeFrame = await frames.frame();
    await evaluate("void (document.querySelector('canvas').style.backgroundColor = '#42c91a')");
    await frames.waitFrameChange(beforeFrame);
    await evaluate(`Promise.all([import('/Hardware/Motherboard/Bootstrap/Motherboard.ts'),
      import('/Hardware/Display/Host/PublishKeyboard.ts')]).then(() => { globalThis.__zerosBoot = [{Name:'boot'}] })`);
    assert.deepEqual(await evaluate(`(${inspectGrid})(0)`), {cols:5, rows:2, lines:['B', '中A'], text:'B\n中A'});
    assert.equal(await evaluate(`(${inspectGrid})(0,[1,2])`), 65);
    assert.equal(await evaluate(`(${inspectGrid})(0,[1,1])`), 0);
    assert.equal(await evaluate(`(${inspectGrid})(0,[0,4])`), 32);
    assert.equal(await evaluate(`(${inspectGrid})(0,[2,0])`), null);
    const keyboard = await evaluate(`(${inspectKeyboard})()`);
    assert.ok(keyboard.producer > 0 && keyboard.producer === keyboard.consumer);
    assert.deepEqual([keyboard.hostOverflow, keyboard.overflow, keyboard.invalid], [0, 0, 0]);
    console.log("Chromium ZKP2 + ZCB1: physical keys/modifiers/repeat/release, focus reset, composition, text once, activation/denial and in-memory clipboard read/write passed");
  })()]);
} finally {
  clearTimeout(watchdog);
  try {
    socket?.close();
    if (browser?.pid && browser.exitCode === null && browser.signalCode === null) {
      const exited = once(browser, "exit");
      browser.kill();
      await exited;
    }
  } finally {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
    }
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
