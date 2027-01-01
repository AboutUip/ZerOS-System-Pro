import { canvasCrop, captureCompositedCrop, installTerminalObservation, isTraceClosed, waitForTerminal } from "./i1-terminal-observe.mjs";
import { probePort, probePorts, isolatedViteArguments } from "./i1-vite.mjs";
/**
 * I1 input-to-first-correct-glyph latency probe (headed real product page).
 *
 * Boots the current worktree's real page on fixed Vite preview port 15181 and a
 * single NAS instance on 18765, clean temporary Chrome profile, closed host
 * trace (boot/debug=0), and a headed Chrome window at <=2K.  Characters are
 * fed one at a time as continuous input (no Enter, no synthetic DOM events).
 * The display canvas 2D paint methods are wrapped on the page only for this
 * probe; each paint checks the exact cell pixels of the calibrated glyph via a
 * small crop (12x30 at 2K), never using rAF callbacks as presentation proof.
 *
 * Calibration captures the exact expected glyph cell pixels for every
 * character from real key events.  Scored events require pixel-exact equality
 * with the calibrated glyph at the current terminal cell, then immediately
 * continue to the next cell.  Timeouts/crashes/mismatches are retained as
 * non-ok samples, never dropped or zero-filled.
 *
 * /boot/debug and /boot/display are restored byte-for-byte in finally; the
 * temporary Chrome profile and all child processes are removed.
 *
 * Usage:
 *   node Toolchain/i1-input-latency-probe.mjs --out=<dir> [options]
 */
import { isolatedGuestRoot, nasArguments, prepareEvidenceDirectory, requireBuiltGuest, requireTerminalGuest } from "./i1-guest-root.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { summarizeSamples } from "./i1-bench-lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");

export const I1_INPUT_PROBE_SCHEMA = "zeros.performance.i1-input-latency-probe/1";
export const I1_INPUT_FIXED_PORTS = probePorts();
export const I1_INPUT_GATES = Object.freeze({
  continuousEventsMin: 1000,
  glyphP95Ms: 33,
  glyphP99Ms: 50,
  glyphMaxMs: 1000,
});

const BUILD_ID = "i1-input-latency-probe";
const MAX_WIDTH = 2560;
const MAX_HEIGHT = 1600;
const DEBUG_PORT_DEFAULT = probePort("debug", 19421);
const PROBE_TIMEOUT_MS = 4000;
const TERM_EDGE = 6;
const TERM_TOP = 4;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

function cleanText(value) {
  return String(value ?? "").replace(/\u0000/g, "");
}

function findChromeExecutable() {
  const explicit = process.env.ZEROS_I1_CHROME;
  if (typeof explicit === "string" && explicit.length > 0 && fs.existsSync(explicit)) return path.resolve(explicit);
  const bases = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
    .filter((value) => typeof value === "string" && value.length > 0);
  const relatives = [
    ["Google", "Chrome", "Application", "chrome.exe"],
    ["Microsoft", "Edge", "Application", "msedge.exe"],
    ["Chromium", "Application", "chrome.exe"],
  ];
  for (const base of bases) {
    for (const relative of relatives) {
      const candidate = path.join(base, ...relative);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function parseArgs(argv) {
  const valueFlags = new Set([
    "--out",
    "--root",
    "--chrome",
    "--events",
    "--warmup",
    "--width",
    "--height",
    "--chars",
    "--debug-port",
  ]);
  const options = {
    out: null,
    root: repo,
    chrome: findChromeExecutable(),
    events: 1000,
    warmup: 20,
    width: 2560,
    height: 1440,
    chars: "abcdefghij",
    debugPort: DEBUG_PORT_DEFAULT,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === "--help" || raw === "-h") {
      options.help = true;
      continue;
    }
    const equal = raw.indexOf("=");
    const flag = equal >= 0 ? raw.slice(0, equal) : raw;
    if (!valueFlags.has(flag)) throw new Error(`unknown option ${JSON.stringify(raw)}`);
    let value;
    if (equal >= 0) value = raw.slice(equal + 1);
    else {
      value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      index += 1;
    }
    if (flag === "--out") options.out = path.resolve(value);
    else if (flag === "--root") options.root = path.resolve(value);
    else if (flag === "--chrome") options.chrome = path.resolve(value);
    else if (flag === "--events") options.events = Number(value);
    else if (flag === "--warmup") options.warmup = Number(value);
    else if (flag === "--width") options.width = Number(value);
    else if (flag === "--height") options.height = Number(value);
    else if (flag === "--chars") options.chars = value;
    else if (flag === "--debug-port") options.debugPort = Number(value);
  }
  if (options.help) return options;
  if (options.out === null) throw new Error("--out=<dir> is required");
  if (!Number.isSafeInteger(options.events) || options.events < 1) throw new Error("--events must be a positive integer");
  if (!Number.isSafeInteger(options.warmup) || options.warmup < 0) throw new Error("--warmup must be a non-negative integer");
  if (!Number.isSafeInteger(options.width) || options.width < 640 || options.width > MAX_WIDTH) {
    throw new Error(`--width must be an integer in [640, ${MAX_WIDTH}]`);
  }
  if (!Number.isSafeInteger(options.height) || options.height < 480 || options.height > MAX_HEIGHT) {
    throw new Error(`--height must be an integer in [480, ${MAX_HEIGHT}]`);
  }
  if (typeof options.chars !== "string" || !/^[a-z]{1,26}$/.test(options.chars)) {
    throw new Error("--chars must be 1..26 unique lowercase ASCII letters");
  }
  if (new Set(options.chars).size !== options.chars.length) throw new Error("--chars must not repeat characters");
  if (!Number.isSafeInteger(options.debugPort) || options.debugPort < 1024 || options.debugPort > 65535) {
    throw new Error("--debug-port must be a valid TCP port");
  }
  if (options.debugPort === I1_INPUT_FIXED_PORTS.preview || options.debugPort === I1_INPUT_FIXED_PORTS.nas) {
    throw new Error("--debug-port collides with fixed NAS/preview port");
  }
  if (options.debugPort === I1_INPUT_FIXED_PORTS.forbiddenPreview) {
    throw new Error("--debug-port collides with forbidden preview port 5173");
  }
  if (options.chrome === null || !fs.existsSync(options.chrome)) {
    throw new Error("chrome executable not found; pass --chrome=<path> or set ZEROS_I1_CHROME");
  }
  return options;
}

export function usage() {
  return [
    "I1 input-to-first-correct-glyph latency probe",
    "Usage: node Toolchain/i1-input-latency-probe.mjs --out=<dir> [options]",
    "",
    "Options:",
    "  --out=<dir>          Evidence directory (required)",
    "  --root=<dir>         Product worktree root (default current worktree)",
    "  --chrome=<path>      Chrome/Edge executable (default auto-detect or ZEROS_I1_CHROME)",
    "  --events=<n>         Scored continuous glyph events (default 1000, gate >=1000)",
    "  --warmup=<n>         Discarded warmup glyph events (default 20)",
    "  --width=<n>          Canvas/display width in [640, 2560] (default 2560)",
    "  --height=<n>         Canvas/display height in [480, 1600] (default 1440)",
    "  --chars=<letters>    Unique lowercase characters to calibrate/cycle (default abcdefghij)",
    "  --debug-port=<n>     CDP port (default 19421; fixed preview/NAS ports are 15181/18765)",
    "",
    "Fixed ports 15181 (Vite preview) and 18765 (single NAS instance) are enforced; 5173 is forbidden.",
  ].join("\n");
}

function variantPaths(root) {
  const nasRoot = isolatedGuestRoot(root);
  return {
    root,
    nasServer: path.join(root, "ZerOS-PRO", "Hardware", "Nas", "Server", "serve.mjs"),
    nasRoot,
    viteCli: path.join(root, "Toolchain", "node_modules", "vite", "bin", "vite.js"),
    debugFlag: path.join(nasRoot, "boot", "debug"),
    displayFlag: path.join(nasRoot, "boot", "display"),
    kernel: path.join(nasRoot, "kernel", "start"),
    osSh: path.join(nasRoot, "os", "sh"),
  };
}

function fileInfo(file) {
  if (!fs.existsSync(file)) return null;
  const data = fs.readFileSync(file);
  return { path: file, bytes: data.length, sha256: sha256(data) };
}

function flagInfo(file) {
  if (!fs.existsSync(file)) return null;
  const data = fs.readFileSync(file);
  return { path: file, bytes: data.length, hex: data.toString("hex"), values: [...data] };
}

function readFlagBytes(file) {
  return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function restoreFlagBytes(file, bytes) {
  if (bytes === null) {
    fs.rmSync(file, { force: true });
    return !fs.existsSync(file);
  }
  fs.writeFileSync(file, bytes);
  return Buffer.compare(fs.readFileSync(file), bytes) === 0;
}

function displayAutoBytes(width, height) {
  return Buffer.from([width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255, 1]);
}

function displayFixedBytes(width, height) {
  return Buffer.from([width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255]);
}

async function isPortOpen(port) {
  return await new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(600);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
    socket.connect(port, "127.0.0.1");
  });
}

async function waitHttp(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1200) });
      if (new URL(url).pathname === "/fs" ? response.status === 426 : response.ok) return response.status;
    } catch {
      /* wait */
    }
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}

function startLoggedProcess(name, command, args, cwd, logs, processes) {
  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: process.env,
  });
  logs[name] = "";
  child.stdout?.on("data", (chunk) => {
    logs[name] += cleanText(chunk.toString());
  });
  child.stderr?.on("data", (chunk) => {
    logs[name] += cleanText(chunk.toString());
  });
  processes.push({ name, child });
  return child;
}

function killProcessTree(pid) {
  if (pid === undefined || pid === null) return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 10000, windowsHide: true });
  } catch {
    /* best-effort cleanup */
  }
}

function powershellText(script) {
  const result = spawnSync("powershell", ["-NoProfile", "-Command", script], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  return cleanText(result.stdout ?? "").trim();
}

function detectHostInfo(chromePath) {
  let chromeVersion = null;
  try {
    const out = powershellText(`(Get-Item -LiteralPath ${JSON.stringify(chromePath)}).VersionInfo.ProductVersion`);
    if (out.length > 0) chromeVersion = out.split(/\r?\n/)[0].trim();
  } catch {
    /* ignore */
  }
  let gpu = [];
  let cpuModel = null;
  let logicalCpus = os.cpus().length;
  let powerSchemeGuid = null;
  try {
    const raw = powershellText(
      "Get-CimInstance Win32_VideoController | Select-Object Name,CurrentHorizontalResolution,CurrentVerticalResolution,CurrentRefreshRate,DriverVersion | ConvertTo-Json -Depth 3 -Compress",
    );
    if (raw.length > 0) gpu = JSON.parse(raw);
    if (!Array.isArray(gpu)) gpu = gpu ? [gpu] : [];
  } catch {
    gpu = [];
  }
  try {
    const raw = powershellText("Get-CimInstance Win32_Processor | Select-Object -First 1 Name,NumberOfLogicalProcessors | ConvertTo-Json -Compress");
    if (raw.length > 0) {
      const info = JSON.parse(raw);
      if (typeof info.Name === "string") cpuModel = info.Name.trim();
      if (Number.isFinite(info.NumberOfLogicalProcessors)) logicalCpus = info.NumberOfLogicalProcessors;
    }
  } catch {
    /* ignore */
  }
  try {
    const raw = powershellText("powercfg /getactivescheme");
    const match = raw.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
    if (match) powerSchemeGuid = match[0];
  } catch {
    /* ignore */
  }
  return {
    host: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    nodeVersion: process.version,
    cpuModel,
    logicalCpus,
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
    gpu: gpu.map((item) => ({
      name: String(item?.Name ?? ""),
      currentWidth: item?.CurrentHorizontalResolution ?? null,
      currentHeight: item?.CurrentVerticalResolution ?? null,
      currentRefreshRate: item?.CurrentRefreshRate ?? null,
      driverVersion: String(item?.DriverVersion ?? ""),
    })),
    powerSchemeGuid,
    chromePath,
    chromeVersion,
  };
}

function kernelInfo(root) {
  const file = variantPaths(root).kernel;
  if (!fs.existsSync(file)) return null;
  const data = fs.readFileSync(file);
  let format = "unknown";
  if (data.length >= 4) {
    const magic = data.subarray(0, 4).toString("latin1");
    if (magic === "ZBIN") format = "ZBIN";
  }
  return { path: file, bytes: data.length, sha256: sha256(data), format };
}

function keyInfo(character) {
  if (character === "\b") return { key: "Backspace", code: "Backspace", keyCode: 8 };
  if (typeof character !== "string" || character.length !== 1) return null;
  if (/[a-z]/.test(character)) {
    const upper = character.toUpperCase();
    return { key: character, code: `Key${upper}`, keyCode: upper.charCodeAt(0) };
  }
  return null;
}

class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Runtime.evaluate failed";
      throw new Error(String(detail));
    }
    return result.result?.value;
  }
}

function probeInstallExpression() {
  return `(() => {
    if (globalThis.__i1InputProbe) return { already: true };
    const canvas = document.querySelector('canvas');
    if (!canvas) throw new Error('display canvas missing');
    const ctx = canvas.getContext('2d', { alpha: false }) || canvas.getContext('2d');
    if (!ctx) throw new Error('display canvas has no 2d context');
    const probe = {
      canvas: { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight },
      crop: null,
      expected: new Map(),
      expectedMeta: new Map(),
      paints: 0,
      lastPaintAt: null,
      paintMethods: {},
      keydowns: 0,
      lastKeydown: null,
      mode: 'idle',
      pendingChar: null,
      glyphResult: null,
      resolveGlyph: null,
      paintsAtArm: 0,
      errors: [],
    };
    globalThis.__i1InputProbe = probe;

    function b64(u8) {
      let s = '';
      const chunk = 0x8000;
      for (let i = 0; i < u8.length; i += chunk) {
        s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
      }
      return btoa(s);
    }
    function equal(a, b) {
      if (!a || !b || a.length !== b.length || a.length === 0) return false;
      for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
      return true;
    }
    function readCrop() {
      if (!probe.crop) return null;
      const c = probe.crop;
      const img = ctx.getImageData(c.x, c.y, c.w, c.h);
      return new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength).slice();
    }
    function brightPixelsIn(data) {
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] >= 160 && data[i + 1] >= 160 && data[i + 2] >= 160) count += 1;
      }
      return count;
    }
    function resolveGlyphResult(result) {
      probe.mode = 'idle';
      probe.glyphResult = result;
      const resolve = probe.resolveGlyph;
      probe.resolveGlyph = null;
      if (resolve) resolve(result);
    }
    function onPaint(at) {
      if (probe.mode !== 'awaitGlyph') return;
      const expected = probe.expected.get(probe.pendingChar);
      if (!expected) return;
      const cur = readCrop();
      if (equal(cur, expected)) {
        resolveGlyphResult({
          at,
          keydown: probe.lastKeydown,
          char: probe.pendingChar,
          matchedExpected: true,
          paintsAtArm: probe.paintsAtArm,
          paintsNow: probe.paints,
        });
      }
    }
    for (const name of ['drawImage', 'putImageData', 'fillRect', 'clearRect']) {
      const original = ctx[name];
      if (typeof original !== 'function') continue;
      try {
        Object.defineProperty(ctx, name, {
          configurable: true,
          value: function (...args) {
            const out = original.apply(ctx, args);
            const at = performance.now();
            probe.paints += 1;
            probe.lastPaintAt = at;
            onPaint(at);
            return out;
          },
        });
        probe.paintMethods[name] = true;
      } catch (error) {
        probe.errors.push('patch ' + name + ': ' + String(error));
      }
    }
    window.addEventListener('keydown', (event) => {
      const record = {
        at: performance.now(),
        ts: event.timeStamp,
        key: event.key,
        code: event.code,
        repeat: event.repeat,
      };
      probe.lastKeydown = record;
      probe.keydowns += 1;
    }, true);

    probe.setCell = (crop) => {
      probe.crop = { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
      return probe.crop;
    };
    probe.setExpected = (char, base64) => {
      const raw = atob(base64);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
      probe.expected.set(char, bytes);
      probe.expectedMeta.set(char, { bytes: bytes.length });
      return bytes.length;
    };
    probe.armExpected = (char) => {
      if (!probe.expected.has(char)) throw new Error('no expected glyph for ' + char);
      probe.mode = 'awaitGlyph';
      probe.pendingChar = char;
      probe.glyphResult = null;
      probe.lastKeydown = null;
      probe.paintsAtArm = probe.paints;
      return true;
    };
    probe.awaitGlyph = (timeoutMs) => new Promise((resolve) => {
      if (probe.glyphResult) {
        resolve(probe.glyphResult);
        return;
      }
      if (probe.mode !== 'awaitGlyph') {
        resolve({ error: 'not armed for glyph', mode: probe.mode });
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        probe.resolveGlyph = null;
        resolve({ timeout: true, mode: probe.mode, paints: probe.paints });
      }, timeoutMs || ${PROBE_TIMEOUT_MS});
      probe.resolveGlyph = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
    });
    probe.readCropBase64 = () => b64(readCrop());
    probe.waitGlyphLikeInCrop = async (timeoutMs) => {
      const end = performance.now() + (timeoutMs || 3000);
      while (performance.now() < end) {
        const data = readCrop();
        const bright = brightPixelsIn(data);
        if (bright > 0) {
          return { ok: true, brightPixels: bright, at: performance.now(), paints: probe.paints, lastKeydown: probe.lastKeydown };
        }
        await new Promise((resolve) => setTimeout(resolve, 4));
      }
      return { ok: false, timeout: true, paints: probe.paints, lastKeydown: probe.lastKeydown };
    };
    probe.currentCropBrightPixels = () => brightPixelsIn(readCrop());
    probe.snapshot = () => ({
      canvas: probe.canvas,
      crop: probe.crop,
      paints: probe.paints,
      lastPaintAt: probe.lastPaintAt,
      paintMethods: probe.paintMethods,
      keydowns: probe.keydowns,
      expectedChars: [...probe.expected.keys()],
      expectedMeta: Object.fromEntries([...probe.expectedMeta.entries()]),
      errors: probe.errors,
      mode: probe.mode,
    });
    return {
      ok: true,
      canvas: probe.canvas,
      paintMethods: probe.paintMethods,
      errors: probe.errors,
    };
  })()`;
}

function setCellExpression(crop) {
  return `JSON.stringify(window.__i1InputProbe.setCell(${JSON.stringify(crop)}))`;
}

function setExpectedExpression(char, base64) {
  return `window.__i1InputProbe.setExpected(${JSON.stringify(char)}, ${JSON.stringify(base64)})`;
}

async function sendKeyBurst(cdp, character) {
  const info = keyInfo(character);
  if (info === null) throw new Error(`unsupported key ${JSON.stringify(character)}`);
  const common = {
    key: info.key,
    code: info.code,
    windowsVirtualKeyCode: info.keyCode,
    nativeVirtualKeyCode: info.keyCode,
    modifiers: 0,
  };
  const messages = [
    cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...common }),
    cdp.send("Input.dispatchKeyEvent", {
      type: "char",
      key: character,
      code: "",
      text: character,
      unmodifiedText: character,
    }),
    cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...common }),
  ];
  await Promise.all(messages);
  return messages.length;
}

function terminalGeometry(width, height) {
  const fontSize = width < 800 ? 16 : (width < 1024 ? 18 : (width < 1600 ? 20 : 24));
  const cellWidth = fontSize / 2;
  const rowHeight = fontSize + 6;
  const cols = Math.floor((width - TERM_EDGE * 2) / cellWidth);
  const rows = Math.floor((height - TERM_TOP * 2) / rowHeight);
  return { fontSize, cellWidth, rowHeight, cols, rows, termEdge: TERM_EDGE, termTop: TERM_TOP };
}

function cellPositionAt(geometry, position) {
  const offset = geometry.promptRow * geometry.cols + geometry.inputCol + position;
  const row = Math.floor(offset / geometry.cols);
  const col = offset % geometry.cols;
  return {
    row,
    col,
    x: geometry.termEdge + col * geometry.cellWidth,
    y: geometry.termTop + row * geometry.rowHeight,
    w: geometry.cellWidth,
    h: geometry.rowHeight,
  };
}

function evaluateThresholds(samples, gates) {
  const valid = samples.filter((sample) => sample.status === "ok" && Number.isFinite(sample.latencyMs));
  const values = valid.map((sample) => sample.latencyMs);
  const stats = values.length > 0 ? summarizeSamples(values) : null;
  const mean = values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const fromEventValues = valid.map((sample) => sample.latencyFromEventTsMs).filter(Number.isFinite);
  const keyToQueueValues = valid.map((sample) => sample.keyToQueueMs).filter(Number.isFinite);
  const failed = [];
  if (samples.length < gates.continuousEventsMin) failed.push(`scored samples ${samples.length} < ${gates.continuousEventsMin}`);
  if (valid.length !== samples.length) failed.push(`valid samples ${valid.length} != ${samples.length}`);
  if (stats === null) failed.push("no valid latency samples");
  else {
    if (stats.p95 > gates.glyphP95Ms) failed.push(`p95 ${stats.p95} ms > ${gates.glyphP95Ms} ms`);
    if (stats.p99 > gates.glyphP99Ms) failed.push(`p99 ${stats.p99} ms > ${gates.glyphP99Ms} ms`);
    if (stats.max >= gates.glyphMaxMs) failed.push(`max ${stats.max} ms >= ${gates.glyphMaxMs} ms`);
  }
  return {
    ok: failed.length === 0,
    failed,
    gates,
    count: samples.length,
    validCount: valid.length,
    invalidCount: samples.length - valid.length,
    summary: stats ? { ...stats, mean } : null,
    latencyFromEventTs: fromEventValues.length > 0
      ? { ...summarizeSamples(fromEventValues), mean: fromEventValues.reduce((a, b) => a + b, 0) / fromEventValues.length }
      : null,
    keyToQueueMs: keyToQueueValues.length > 0
      ? { ...summarizeSamples(keyToQueueValues), mean: keyToQueueValues.reduce((a, b) => a + b, 0) / keyToQueueValues.length }
      : null,
  };
}

function listRelativeFiles(dir, prefix = "") {
  const entries = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix.length > 0 ? `${prefix}/${name}` : name;
    const stat = fs.statSync(full);
    if (stat.isDirectory()) entries.push(...listRelativeFiles(full, rel));
    else if (stat.isFile()) entries.push(rel);
  }
  return entries;
}

export function writeSha256Sums(dir) {
  const lines = [];
  for (const rel of listRelativeFiles(dir)) {
    if (rel === "SHA256SUMS") continue;
    const full = path.join(dir, ...rel.split("/"));
    const data = fs.readFileSync(full);
    if (data.includes(0)) throw new Error(`evidence file contains NUL: ${rel}`);
    lines.push(`${sha256File(full)}  ${rel}`);
  }
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), `${lines.join("\n")}\n`, "utf8");
  return lines.length;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function consoleErrorsFrom(events) {
  const errors = [];
  for (const event of events) {
    if (event.method === "Runtime.exceptionThrown") {
      errors.push({ source: "exception", text: cleanText(event.params?.exceptionDetails?.exception?.description ?? event.params?.exceptionDetails?.text ?? "unknown") });
    } else if (event.method === "Log.entryAdded" && event.params?.entry?.level === "error") {
      const entry = event.params.entry;
      const text = cleanText(entry.text ?? "");
      const url = cleanText(entry.url ?? "");
      errors.push({ source: entry.source ?? "log", text, url });
    }
  }
  return errors;
}

// Protocol counters may be decimal strings from the product's JSON-safe snapshot.
function counter(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function inputDiagnosticEvidence(before, after) {
  const readbacks = snapshot => snapshot?.accel?.protocol?.usage?.readbacksBytes;
  const copies = snapshot => snapshot?.accel?.protocol?.usage?.copiesBytes;
  const delta = select => {
    const start = counter(select(before)), end = counter(select(after));
    return start !== null && end !== null && end >= start ? end - start : null;
  };
  const inputRingsClean = [before, after].every(snapshot => ["keyboard", "pointer"].every(ring =>
    ["overflow", "overflowCount", "invalid"].every(field => counter(snapshot?.input?.ring?.[ring]?.[field]) === 0)));
  return { delta, inputRingsClean, protocolReadbacksBytes: delta(readbacks), protocolCopiesBytes: delta(copies) };
}

async function runProbe(options) {
  const outDir = options.out;
  prepareEvidenceDirectory(outDir);
  const logDir = path.join(outDir, "process-logs");
  fs.mkdirSync(logDir, { recursive: true });
  const paths = variantPaths(options.root);
  await requireBuiltGuest(options.root, paths.nasRoot);
  requireTerminalGuest(paths.nasRoot);
  if (!fs.existsSync(paths.nasServer)) throw new Error(`NAS server not found: ${paths.nasServer}`);
  if (!fs.existsSync(paths.viteCli)) throw new Error(`Vite CLI not found: ${paths.viteCli}`);

  const chars = Array.from(options.chars);
  const geometry = terminalGeometry(options.width, options.height);
  const totalPositions = chars.length + options.warmup + options.events;

  const report = {
    schema: I1_INPUT_PROBE_SCHEMA,
    buildId: BUILD_ID,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    ok: false,
    error: null,
    options: {
      root: options.root,
      chrome: options.chrome,
      events: options.events,
      warmup: options.warmup,
      width: options.width,
      height: options.height,
      chars: options.chars,
      debugPort: options.debugPort,
    },
    fixedPorts: { ...I1_INPUT_FIXED_PORTS },
    geometry,
    provenance: {
      root: options.root,
      guestRoot: paths.nasRoot,
      toolSha256: sha256File(fileURLToPath(import.meta.url)),
      toolPath: fileURLToPath(import.meta.url),
      kernel: kernelInfo(options.root),
      osSh: fileInfo(paths.osSh),
      debugBefore: flagInfo(paths.debugFlag),
      displayBefore: flagInfo(paths.displayFlag),
      debugWrittenHex: "00",
      displayWrittenHex: null,
      debugRestored: false,
      displayRestored: false,
      profileRemoved: false,
      browserForeground: false,
    },
    environment: detectHostInfo(options.chrome),
    setup: null,
    calibration: [],
    warmup: [],
    samples: [],
    summary: null,
    thresholds: null,
    page: null,
    diagnostics: null,
    traceStatus: null,
    inputEvents: { keydownListenerCount: 0, dispatchedKeyEvents: 0, calibrationKeydowns: chars.length, scoredGlyphKeydowns: 0 },
    checks: {},
  };

  const debugBefore = readFlagBytes(paths.debugFlag);
  const displayBefore = readFlagBytes(paths.displayFlag);
  const displayFixedPresets = [[640, 480], [800, 600], [1024, 768], [1280, 720], [1920, 1080]];
  const isFixedPreset = displayFixedPresets.some(([w, h]) => w === options.width && h === options.height);
  const writtenDisplay = isFixedPreset ? displayFixedBytes(options.width, options.height) : displayAutoBytes(options.width, options.height);
  report.provenance.displayWrittenHex = writtenDisplay.toString("hex");

  const logs = {};
  const processes = [];
  let profile = null;
  let ws = null;
  let cdp = null;
  let failure = null;

  try {
    for (const port of [I1_INPUT_FIXED_PORTS.preview, I1_INPUT_FIXED_PORTS.nas, options.debugPort]) {
      if (await isPortOpen(port)) throw new Error(`port ${port} is already in use`);
    }
    fs.writeFileSync(paths.debugFlag, Buffer.from([0]));
    fs.writeFileSync(paths.displayFlag, writtenDisplay);
    profile = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-input-"));

    startLoggedProcess("nas", process.execPath, nasArguments(paths.nasServer, paths.nasRoot, I1_INPUT_FIXED_PORTS.nas), options.root, logs, processes);
    await waitHttp(`http://127.0.0.1:${I1_INPUT_FIXED_PORTS.nas}/fs`, 30000);
    startLoggedProcess("vite", process.execPath, isolatedViteArguments(paths.viteCli, I1_INPUT_FIXED_PORTS), path.join(options.root, "Toolchain"), logs, processes);
    await waitHttp(`http://127.0.0.1:${I1_INPUT_FIXED_PORTS.preview}/`, 120000);

    const chromeArgs = [
      `--remote-debugging-port=${options.debugPort}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=2560,1600",
      "--window-position=0,0",
      "--force-device-scale-factor=1",
      "--new-window",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-features=CalculateNativeWinOcclusion",
      "about:blank",
    ];
    report.provenance.chromeArgs = chromeArgs;
    startLoggedProcess("chrome", options.chrome, chromeArgs, options.root, logs, processes);

    let target = null;
    for (let attempt = 0; attempt < 300 && target === null; attempt += 1) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${options.debugPort}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        target = list.find((item) => item.type === "page") ?? null;
      } catch {
        /* wait for devtools */
      }
      if (target === null) await sleep(100);
    }
    if (target === null) throw new Error("no CDP page target");
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    cdp = new CdpSession(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");
    try {
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    } catch {
      /* best-effort focus emulation; CDP key input still dispatches to page */
    }
    report.provenance.browserForeground = true;
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: options.width,
      height: options.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await installTerminalObservation(cdp);
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${I1_INPUT_FIXED_PORTS.preview}/?g3r=1` });
    const terminal = await waitForTerminal(cdp);
    Object.assign(geometry, { rows: terminal.rows, cols: terminal.cols, promptRow: terminal.promptRow, inputCol: terminal.inputCol });
    const capacity = geometry.rows * geometry.cols - (geometry.promptRow * geometry.cols + geometry.inputCol);
    if (totalPositions + 2 > capacity) throw new Error(`workload does not fit visible terminal: positions=${totalPositions} capacity=${capacity}`);
    const marks = await cdp.evaluate("globalThis.__zerosBoot ?? []");
    await sleep(1200);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 100, y: 100, button: "left", clickCount: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 100, y: 100, button: "left", clickCount: 1 });
    await sleep(200);

    const displayState = JSON.parse(await cdp.evaluate(`(() => {
      const g = globalThis.__zerosG3R || null;
      const c = document.querySelector('canvas');
      return JSON.stringify({
        hook: g !== null,
        status: g ? g.status() : null,
        faults: g ? g.faultCount() : null,
        display: g ? g.display() : null,
        canvas: c ? { w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight } : null,
        devicePixelRatio: window.devicePixelRatio,
        inner: { w: window.innerWidth, h: window.innerHeight },
      });
    })()`));
    if (!displayState.hook) throw new Error("?g3r=1 diagnostic hook unavailable");
    if (!displayState.canvas || displayState.canvas.w !== options.width || displayState.canvas.h !== options.height) {
      throw new Error(`canvas size mismatch: ${JSON.stringify(displayState.canvas)} expected ${options.width}x${options.height}`);
    }
    const install = JSON.parse(await cdp.evaluate(`JSON.stringify(${probeInstallExpression()})`));
    if (!install.ok) throw new Error(`probe install failed: ${JSON.stringify(install)}`);
    if (Object.keys(install.paintMethods ?? {}).length === 0) throw new Error("no canvas paint methods could be instrumented");

    const diagnosticsBefore = JSON.parse(await cdp.evaluate("(async()=>JSON.stringify(await globalThis.__zerosG3R.diagnostics()))()"));
    const traceBefore = JSON.parse(await cdp.evaluate("JSON.stringify(globalThis.__zerosG3R.status())"));
    const faultsBefore = await cdp.evaluate("globalThis.__zerosG3R.faultCount()");

    let dispatched = 0;
    const expectedHashes = new Map();
    const expectedCompositorHashes = new Map();
    const evidenceDir = path.join(outDir, "compositor-calibration");
    fs.mkdirSync(evidenceDir);
    const pageEpoch = await cdp.evaluate("performance.timeOrigin");

    /* Calibrate exact expected cell pixels for every character, sequentially
       at the real first cells of the interactive line. */
    for (let index = 0; index < chars.length; index += 1) {
      const char = chars[index];
      const cell = cellPositionAt(geometry, index);
      await cdp.evaluate(setCellExpression(cell));
      /* The character has no expected buffer yet; poll its bright glyph pixels. */
      await sendKeyBurst(cdp, char);
      dispatched += 3;
      const wait = JSON.parse(await cdp.evaluate(`(async()=>JSON.stringify(await window.__i1InputProbe.waitGlyphLikeInCrop(3000)))()`));
      if (!wait || !wait.ok || wait.brightPixels <= 0) {
        throw new Error(`calibration glyph not observed for ${char} at position ${index}: ${JSON.stringify(wait)}`);
      }
      await sleep(20);
      const base64 = await cdp.evaluate("window.__i1InputProbe.readCropBase64()");
      const glyphBytes = Buffer.from(String(base64), "base64");
      if (glyphBytes.length !== cell.w * cell.h * 4) {
        throw new Error(`calibration crop length ${glyphBytes.length} != ${cell.w * cell.h * 4}`);
      }
      const glyphHash = sha256(glyphBytes);
      const crop = await canvasCrop(cdp, cell);
      const composition = await captureCompositedCrop(cdp, crop);
      const compositorFile = `compositor-calibration/glyph-${index}.png.base64`;
      fs.writeFileSync(path.join(outDir, compositorFile), `${composition.image.toString("base64")}\n`);
      expectedCompositorHashes.set(char, composition.sha256);
      await cdp.evaluate(setExpectedExpression(char, base64));
      expectedHashes.set(char, glyphHash);
      report.calibration.push({
        stage: "glyph",
        position: index,
        char,
        cell,
        glyphBufferBytes: glyphBytes.length,
        glyphBufferSha256: glyphHash,
        glyphBufferBase64: base64,
        compositorFile,
        compositorSha256: composition.sha256,
        brightPixels: wait.brightPixels,
        keydownAt: wait.lastKeydown?.at ?? null,
        keydownTs: wait.lastKeydown?.ts ?? null,
      });
    }

    const runEvent = async (phase, index, position, char) => {
      const cell = cellPositionAt(geometry, position);
      const crop = await canvasCrop(cdp, cell);
      const expectedComposition = expectedCompositorHashes.get(char);
      const beforeComposition = await captureCompositedCrop(cdp, crop);
      await cdp.evaluate(setCellExpression(cell));
      await cdp.evaluate(`window.__i1InputProbe.armExpected(${JSON.stringify(char)})`);
      await sendKeyBurst(cdp, char);
      dispatched += 3;
      const glyph = JSON.parse(await cdp.evaluate(`(async()=>JSON.stringify(await window.__i1InputProbe.awaitGlyph(${PROBE_TIMEOUT_MS})))()`));
      const keydown = glyph?.keydown ?? null;
      const base = {
        phase,
        index,
        position,
        char,
        cell,
        keyAt: keydown?.at ?? null,
        eventTs: keydown?.ts ?? null,
        glyphAt: glyph?.at ?? null,
        paintsAtGlyph: glyph?.paintsNow ?? null,
        matchedExpected: glyph?.matchedExpected === true,
        glyphSha256: expectedHashes.get(char) ?? null,
      };
      if (!glyph || glyph.timeout || glyph.error || !glyph.matchedExpected) {
        return { ...base, status: glyph?.timeout ? "timeout" : "invalid", message: `glyph match failed: ${JSON.stringify(glyph)}` };
      }
      if (!keydown || !Number.isFinite(keydown.at) || !Number.isFinite(glyph.at)) {
        return { ...base, status: "invalid", message: "missing keydown or glyph timestamp" };
      }
      const latencyMs = glyph.at - keydown.at;
      const latencyFromEventTsMs = keydown.ts !== undefined ? glyph.at - keydown.ts : null;
      const keyToQueueMs = keydown.ts !== undefined ? keydown.at - keydown.ts : null;
      if (!Number.isFinite(latencyMs) || latencyMs <= 0) {
        return { ...base, status: "invalid", message: `non-positive latency ${String(latencyMs)}` };
      }
      if (!Number.isFinite(latencyFromEventTsMs) || latencyFromEventTsMs <= 0) {
        return { ...base, status: "invalid", message: `invalid event timestamp latency ${String(latencyFromEventTsMs)}` };
      }
      let composition = null;
      if (beforeComposition.sha256 !== expectedComposition) {
        const deadline = pageEpoch + keydown.at + PROBE_TIMEOUT_MS;
        while (performance.timeOrigin + performance.now() < deadline) {
          const candidate = await captureCompositedCrop(cdp, crop);
          if (candidate.sha256 === expectedComposition) { composition = candidate; break; }
        }
      }
      return {
        ...base,
        status: "ok",
        latencyMs,
        latencyFromEventTsMs,
        keyToQueueMs,
        compositedAtEpochMs: composition?.end ?? null,
        compositorLatencyUpperBoundMs: composition ? composition.end - (pageEpoch + keydown.at) : null,
        compositorSha256: composition?.sha256 ?? null,
      };
    };

    const warmupBase = chars.length;
    for (let slot = 0; slot < options.warmup; slot += 1) {
      const char = chars[slot % chars.length];
      let entry;
      try {
        entry = await runEvent("warmup", slot, warmupBase + slot, char);
      } catch (error) {
        entry = { phase: "warmup", index: slot, position: warmupBase + slot, char, status: "crash", message: error instanceof Error ? error.message : String(error) };
      }
      report.warmup.push(entry);
    }

    const scoredBase = chars.length + options.warmup;
    const events = [];
    for (let index = 0; index < options.events; index += 1) {
      const char = chars[index % chars.length];
      let entry;
      try {
        entry = await runEvent("scored", index, scoredBase + index, char);
      } catch (error) {
        entry = { phase: "scored", index, position: scoredBase + index, char, status: "crash", message: error instanceof Error ? error.message : String(error) };
      }
      events.push(entry);
      report.samples.push(entry);
      if (index > 0 && index % 200 === 0) {
        process.stderr.write(`[i1-input] ${index}/${options.events} ok=${events.filter((item) => item.status === "ok").length}\n`);
      }
    }

    const pageSnapshot = JSON.parse(await cdp.evaluate("JSON.stringify(window.__i1InputProbe.snapshot())"));
    const gridText = await cdp.evaluate("globalThis.__i1Terminal?.text(0)");
    const expectedInput = chars.join("") + report.warmup.map(sample => sample.char).join("") + events.map(sample => sample.char).join("");
    const diagnosticsAfter = JSON.parse(await cdp.evaluate("(async()=>JSON.stringify(await globalThis.__zerosG3R.diagnostics()))()"));
    const traceAfter = JSON.parse(await cdp.evaluate("JSON.stringify(globalThis.__zerosG3R.status())"));
    const faultsAfter = await cdp.evaluate("globalThis.__zerosG3R.faultCount()");
    const displayAfter = JSON.parse(await cdp.evaluate("JSON.stringify(globalThis.__zerosG3R.display())"));
    const hostAfter = detectHostInfo(options.chrome);

    const thresholds = evaluateThresholds(events, I1_INPUT_GATES);
    const allConsoleErrors = consoleErrorsFrom(cdp.events);
    const { delta, inputRingsClean, protocolReadbacksBytes, protocolCopiesBytes } = inputDiagnosticEvidence(diagnosticsBefore, diagnosticsAfter);
    const diagnosticsReadbackDelta = {
      transferReadbackOps: delta(snapshot => snapshot?.accel?.transfer?.readbackOps),
      transferReadbackBytes: delta(snapshot => snapshot?.accel?.transfer?.readbackBytes),
      protocolReadbacksBytes,
      protocolCopiesBytes,
      protocolAllocatedBytesDelta: delta(snapshot => snapshot?.accel?.protocol?.usage?.allocatedBytes),
      drawCommands: delta(snapshot => snapshot?.accel?.protocol?.counters?.drawCommands),
      batches: delta(snapshot => snapshot?.accel?.protocol?.counters?.batches),
      submitCount: delta(snapshot => snapshot?.accel?.resource?.submitCount),
      batchesHandled: delta(snapshot => snapshot?.worker?.batchesHandled),
      framesPosted: delta(snapshot => snapshot?.worker?.framesPosted),
      presentsAccepted: delta(snapshot => snapshot?.worker?.presentsAccepted),
    };
    const checks = {
      eventsAtLeast1000: events.length >= I1_INPUT_GATES.continuousEventsMin,
      allGlyphsMatchedExpected: events.every((sample) => sample.status === "ok" && sample.matchedExpected === true),
      thresholdsPassed: thresholds.ok,
      noConsoleErrors: allConsoleErrors.length === 0,
      traceClosed: isTraceClosed(traceBefore) && isTraceClosed(traceAfter),
      terminalGridMatchesInput: typeof gridText === "string" && gridText.replaceAll("\n", "").endsWith(expectedInput),
      inputScriptComplete: Array.isArray(pageSnapshot?.errors) && pageSnapshot.errors.length === 0
        && Number.isInteger(pageSnapshot.keydowns) && pageSnapshot.keydowns >= totalPositions,
      noFaults: faultsBefore === 0 && faultsAfter === 0,
      inputRingsClean,
      activeDisplayMatchesTarget: Number(displayAfter?.width) === options.width && Number(displayAfter?.height) === options.height,
      onlySmallCropReadback: Number.isInteger(pageSnapshot?.crop?.w) && Number.isInteger(pageSnapshot?.crop?.h)
        && pageSnapshot.crop.w > 0 && pageSnapshot.crop.h > 0 && pageSnapshot.crop.w * pageSnapshot.crop.h <= 4096,
      productProtocolReadbacksZero: diagnosticsReadbackDelta.protocolReadbacksBytes === 0,
      productProtocolCopiesZero: diagnosticsReadbackDelta.protocolCopiesBytes === 0,
      environmentStable: report.environment.cpuModel === hostAfter.cpuModel && report.environment.totalMemBytes === hostAfter.totalMemBytes,
      debugFlagRestored: false,
      displayFlagRestored: false,
      profileRemoved: false,
    };
    const preCleanupChecks = Object.entries(checks)
      .filter(([key]) => !key.endsWith("Restored") && key !== "profileRemoved")
      .every(([, value]) => value === true);
    report.canvasDiagnosticOk = preCleanupChecks && thresholds.ok;
    const compositorThresholds = evaluateThresholds(events.map(sample => ({
      status: sample.status, latencyMs: sample.compositorLatencyUpperBoundMs,
    })), I1_INPUT_GATES);
    report.visiblePresentation = { basis: "chromium-compositor-surface-wall-upper-bound", physicalDisplayMeasured: false,
      measured: compositorThresholds.validCount === events.length, thresholds: compositorThresholds };
    report.checks = checks;
    report.summary = thresholds.summary;
    report.thresholds = thresholds;
    report.page = pageSnapshot;
    report.setup = {
      marks: marks.length,
      displayState,
      displayAfter,
      install,
      traceBefore,
      traceAfter,
      faultsBefore,
      faultsAfter,
      consoleErrors: allConsoleErrors,
      hostAfter,
    };
    report.diagnostics = {
      before: diagnosticsBefore,
      after: diagnosticsAfter,
      deltas: diagnosticsReadbackDelta,
      readbackNote: "Only a small explicit glyph-cell crop (getImageData) is read by the probe for pixel acceptance; product GPU protocol readbacks/copies must stay zero and no full-frame readback is performed.",
    };
    report.inputEvents = {
      keydownListenerCount: pageSnapshot?.keydowns ?? null,
      dispatchedKeyEvents: dispatched,
      calibrationKeydowns: chars.length,
      warmupKeydowns: options.warmup,
      scoredGlyphKeydowns: events.length,
    };
    report.provenance.browserForeground = true;
    report.ok = report.canvasDiagnosticOk && compositorThresholds.ok;
    report.error = report.ok ? null : [
      ...thresholds.failed, ...compositorThresholds.failed,
      ...Object.keys(checks).filter(key => !key.endsWith("Restored") && key !== "profileRemoved" && checks[key] !== true),
    ].join("; ");
  } catch (error) {
    failure = error;
    report.error = error instanceof Error ? error.stack ?? error.message : String(error);
    if (cdp) {
      try {
        report.diagnostics = {
          ...(report.diagnostics ?? {}),
          consoleEvents: consoleErrorsFrom(cdp.events).slice(0, 50),
        };
      } catch {
        /* ignore */
      }
    }
  } finally {
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    for (const entry of processes) killProcessTree(entry.child?.pid);
    await sleep(500);
    try {
      if (profile !== null) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      /* ignore */
    }
    let debugRestored = false;
    let displayRestored = false;
    try {
      debugRestored = restoreFlagBytes(paths.debugFlag, debugBefore);
      displayRestored = restoreFlagBytes(paths.displayFlag, displayBefore);
    } catch {
      /* recorded below */
    }
    const profileRemoved = profile === null || !fs.existsSync(profile);
    report.provenance.debugRestored = debugRestored;
    report.provenance.displayRestored = displayRestored;
    report.provenance.profileRemoved = profileRemoved;
    report.checks.debugFlagRestored = debugRestored;
    report.checks.displayFlagRestored = displayRestored;
    report.checks.profileRemoved = profileRemoved;
    report.finishedAt = new Date().toISOString();
    report.canvasDiagnosticOk = report.canvasDiagnosticOk === true && failure === null
      && debugRestored && displayRestored && profileRemoved;
    report.ok = report.ok && report.canvasDiagnosticOk;
    for (const [name, text] of Object.entries(logs)) {
      fs.writeFileSync(path.join(logDir, `${name}.log`), cleanText(text), "utf8");
    }
    writeJson(path.join(outDir, "report.json"), report);
    writeJson(path.join(outDir, "source-state.json"), {
      schema: "zeros.performance.i1-input-source-state/1",
      generatedAt: new Date().toISOString(),
      guestRoot: paths.nasRoot,
      files: {
        "Toolchain/i1-input-latency-probe.mjs": fileInfo(fileURLToPath(import.meta.url)),
        "Toolchain/i1-bench-lib.mjs": fileInfo(path.join(here, "i1-bench-lib.mjs")),
        "ZerOS-PRO/Hardware/Display/Host/PageHost.ts": fileInfo(path.join(options.root, "ZerOS-PRO", "Hardware", "Display", "Host", "PageHost.ts")),
        "ZerOS-PRO/Hardware/Display/Host/PublishKeyboard.ts": fileInfo(path.join(options.root, "ZerOS-PRO", "Hardware", "Display", "Host", "PublishKeyboard.ts")),
        "ZerOS-PRO/Hardware/Keyboard/Structure/KeyboardLayout.ts": fileInfo(path.join(options.root, "ZerOS-PRO", "Hardware", "Keyboard", "Structure", "KeyboardLayout.ts")),
        "ZerOS-PRO/Kernel/Fs/termtheme.mr": fileInfo(path.join(options.root, "ZerOS-PRO", "Kernel", "Fs", "termtheme.mr")),
        "ZerOS-PRO/Kernel/Fs/termface.obr": fileInfo(path.join(options.root, "ZerOS-PRO", "Kernel", "Fs", "termface.obr")),
        "guest:/kernel/start": fileInfo(paths.kernel),
        "guest:/os/sh": fileInfo(paths.osSh),
      },
    });
    fs.writeFileSync(path.join(outDir, "notes.md"), buildNotes(report), "utf8");
    writeJson(path.join(outDir, "summary.json"), {
      schema: "zeros.performance.i1-input-latency-summary/1",
      ok: report.ok,
      canvasDiagnosticOk: report.canvasDiagnosticOk,
      visiblePresentation: report.visiblePresentation ?? { measured: false },
      samples: report.samples.length,
      statistics: report.summary,
      error: report.error,
    });
    const count = writeSha256Sums(outDir);
    process.stdout.write(`${JSON.stringify({
      ok: report.ok,
      canvasDiagnosticOk: report.canvasDiagnosticOk,
      visiblePresentation: report.visiblePresentation ?? { measured: false },
      error: report.error,
      outDir,
      summary: report.summary,
      thresholdsOk: report.thresholds?.ok ?? null,
      failed: report.thresholds?.failed ?? null,
      checks: report.checks,
      events: report.samples.length,
      warmup: report.warmup.length,
      sha256sumsEntries: count,
    }, null, 2)}\n`);
    if (!report.ok) process.exitCode = 1;
  }
}

function buildNotes(report) {
  const lines = [];
  lines.push("# I1 input-to-first-correct-glyph latency probe");
  lines.push("");
  lines.push(`- schema: \`${report.schema}\``);
  lines.push(`- started: ${report.startedAt} / finished: ${report.finishedAt}`);
  lines.push(`- ok: **${report.ok}**${report.error ? ` — ${String(report.error).split(/\r?\n/)[0]}` : ""}`);
  lines.push(`- root: \`${report.options.root}\``);
  lines.push(`- canvas/display: ${report.options.width}x${report.options.height}; fixed ports preview=${report.fixedPorts.preview}, nas=${report.fixedPorts.nas}, forbidden=${report.fixedPorts.forbiddenPreview}`);
  lines.push(`- guest root: \`${report.provenance.guestRoot}\`; kernel: ${report.provenance.kernel?.format} ${report.provenance.kernel?.sha256} (${report.provenance.kernel?.bytes} B)`);
  lines.push(`- flags before/after: debug ${JSON.stringify(report.provenance.debugBefore?.hex)} -> ${report.provenance.debugRestored}, display ${JSON.stringify(report.provenance.displayBefore?.hex)} -> ${report.provenance.displayRestored} (written ${report.provenance.displayWrittenHex}); profileRemoved=${report.provenance.profileRemoved}`);
  lines.push("");
  lines.push("## Method");
  lines.push("- Backing-canvas latency is separate from the Chromium compositor crop upper bound. Physical scanout is unmeasured.");
  lines.push("- Real headed Chrome, clean temporary profile, single NAS on 18765, preview on 15181, host trace closed (boot/debug=0), 2K canvas/display.");
  lines.push("- The display canvas 2D paint methods (drawImage/putImageData/fillRect/clearRect) are wrapped on the page only for this probe; every observed paint is compared against the calibrated glyph cell pixels via a small cell crop (no rAF as proof, no full-frame readback).");
  lines.push("- Characters are sent sequentially across the real terminal grid (12x30 px cells at 2560x1440) as rawKeyDown/char/keyUp; calibration captures each character's exact glyph cell bytes, scored events require pixel-exact equality at the next cell and continue immediately without Enter.");
  lines.push("- Latency = first paint timestamp where the cell crop exactly matches the expected glyph minus the page keydown event handler timestamp; event.timeStamp deltas and key-to-handler times are reported separately.");
  lines.push("");
  lines.push("## Results");
  if (report.summary) {
    lines.push(`- scored events: ${report.samples.length}, valid: ${report.thresholds.validCount}, timeout/crash/invalid: ${report.thresholds.invalidCount}`);
    lines.push(`- latency ms: p50=${report.summary.p50}, p95=${report.summary.p95}, p99=${report.summary.p99}, max=${report.summary.max}, min=${report.summary.min}, mean=${report.summary.mean}`);
    if (report.thresholds.latencyFromEventTs) lines.push(`- latency from event.timeStamp ms: p50=${report.thresholds.latencyFromEventTs.p50}, p95=${report.thresholds.latencyFromEventTs.p95}, p99=${report.thresholds.latencyFromEventTs.p99}, max=${report.thresholds.latencyFromEventTs.max}`);
    if (report.thresholds.keyToQueueMs) lines.push(`- keydown event.timeStamp -> handler ms: p50=${report.thresholds.keyToQueueMs.p50}, p95=${report.thresholds.keyToQueueMs.p95}, max=${report.thresholds.keyToQueueMs.max}`);
    lines.push(`- gates: p95<=${I1_INPUT_GATES.glyphP95Ms}, p99<=${I1_INPUT_GATES.glyphP99Ms}, max<${I1_INPUT_GATES.glyphMaxMs} ms, continuous events >=${I1_INPUT_GATES.continuousEventsMin}; passed=${report.thresholds.ok}${report.thresholds.failed.length ? ` (${report.thresholds.failed.join("; ")})` : ""}`);
  } else {
    lines.push("- no valid latency summary was produced");
  }
  lines.push(`- dispatch count: ${JSON.stringify(report.inputEvents)}`);
  lines.push(`- geometry: ${JSON.stringify(report.geometry)}`);
  lines.push(`- checks: ${JSON.stringify(report.checks)}`);
  if (report.diagnostics?.deltas) lines.push(`- diagnostics deltas: ${JSON.stringify(report.diagnostics.deltas)}`);
  lines.push("");
  lines.push("## Files");
  lines.push("- `report.json`: full raw samples, calibration glyph buffers/hashes, setup, diagnostics, environment, checks");
  lines.push("- `source-state.json`: hashes of probe tool and relevant product/shipped files");
  lines.push("- `process-logs/{nas,vite,chrome}.log`; `SHA256SUMS` covers all files in this directory.");
  return `${lines.join("\n")}\n`;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  await runProbe(options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
