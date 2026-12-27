/**
 * I1 independent cold-start probe (ToDo-Plan line 94 / I1 method contract).
 *
 * Measures independent cold starts of the current build in a fixed environment:
 * one NAS instance on 8765, one Vite preview server on 5181, headed Chrome in
 * the foreground, a fresh temporary Chrome profile and fresh browser process
 * for every start, and boot/debug=0 for a status-only trace. Each start waits
 * for the product page's `prompt` boot mark and records:
 *   - page timeOrigin -> prompt boot mark (page performance.timeOrigin clock);
 *   - host Chrome spawn -> prompt boot mark (same epoch clock);
 *   - raw boot marks, trace status, console errors, canvas/viewport state.
 *
 * Timeouts, crashes and invalid samples are retained as raw non-ok start
 * objects, never dropped or zero-filled. The summary uses nearest-rank
 * p50/p95/p99/max. /boot/debug and /boot/display are restored byte-for-byte in
 * finally, every temporary profile and child process is removed, and all
 * evidence files are UTF-8 without NUL and covered by SHA256SUMS.
 *
 * `--old-root` is optional provenance metadata only; old/new alternation is
 * intentionally out of scope for this single-build cold-start probe.
 *
 * Usage:
 *   node Toolchain/i1-cold-start-probe.mjs --out=<dir> [options]
 */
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

export const I1_COLD_START_SCHEMA = "zeros.zap-rewrite.i1-cold-start-probe/1";
export const I1_COLD_START_PLAN_SCHEMA = "zeros.zap-rewrite.i1-cold-start-plan/1";
export const I1_COLD_START_SOURCE_STATE_SCHEMA = "zeros.zap-rewrite.i1-cold-start-source-state/1";
export const I1_COLD_START_FIXED_PORTS = Object.freeze({ preview: 5181, nas: 8765, forbiddenPreview: 5173 });
export const I1_COLD_START_MIN_STARTS = 10;
export const I1_COLD_START_GATES = Object.freeze({ startsMin: I1_COLD_START_MIN_STARTS });

const BUILD_ID = "2026-12-22-w7-i1-cold-start-v1";
const MAX_WIDTH = 2560;
const MAX_HEIGHT = 1600;
const DEBUG_PORT_DEFAULT = 9421;
const START_TIMEOUT_MS_DEFAULT = 180000;
const POLL_MS_DEFAULT = 50;
const DISPLAY_FIXED_PRESETS = Object.freeze([[640, 480], [800, 600], [1024, 768], [1280, 720], [1920, 1080]]);

const BOOT_SNAPSHOT_EXPR = `(() => {
  const marks = Array.isArray(globalThis.__zerosBoot) ? globalThis.__zerosBoot : [];
  const prompt = marks.find((mark) => mark && mark.Name === "prompt" && Number.isFinite(mark.At)) ?? null;
  const g = globalThis.__zerosG3R ?? null;
  let traceStatus = null;
  try {
    traceStatus = g && typeof g.status === "function" ? g.status() : null;
  } catch {
    traceStatus = null;
  }
  const canvas = document.querySelector("canvas");
  return JSON.stringify({
    timeOrigin: performance.timeOrigin,
    now: performance.now(),
    marks,
    prompt,
    traceStatus,
    canvas: canvas ? { width: canvas.width, height: canvas.height, clientWidth: canvas.clientWidth, clientHeight: canvas.clientHeight } : null,
    devicePixelRatio: window.devicePixelRatio,
    inner: { w: window.innerWidth, h: window.innerHeight },
    url: location.href,
    readyState: document.readyState,
  });
})()`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function epochNowMs() {
  return performance.timeOrigin + performance.now();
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

function findChromeExecutable(env = process.env) {
  const explicit = env.ZEROS_I1_CHROME;
  if (typeof explicit === "string" && explicit.length > 0 && fs.existsSync(explicit)) return path.resolve(explicit);
  const bases = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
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

export function parseArgs(argv, env = process.env) {
  const valueFlags = new Set([
    "--out",
    "--root",
    "--old-root",
    "--chrome",
    "--starts",
    "--width",
    "--height",
    "--timeout",
    "--poll",
    "--debug-port",
  ]);
  const envOldRoot = typeof env.ZEROS_I1_OLD_ROOT === "string" && env.ZEROS_I1_OLD_ROOT.length > 0
    ? path.resolve(env.ZEROS_I1_OLD_ROOT)
    : null;
  const options = {
    out: null,
    root: repo,
    oldRoot: envOldRoot,
    chrome: findChromeExecutable(env),
    starts: I1_COLD_START_MIN_STARTS,
    width: 2560,
    height: 1440,
    timeoutMs: START_TIMEOUT_MS_DEFAULT,
    pollMs: POLL_MS_DEFAULT,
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
    else if (flag === "--old-root") options.oldRoot = path.resolve(value);
    else if (flag === "--chrome") options.chrome = path.resolve(value);
    else if (flag === "--starts") options.starts = Number(value);
    else if (flag === "--width") options.width = Number(value);
    else if (flag === "--height") options.height = Number(value);
    else if (flag === "--timeout") options.timeoutMs = Number(value);
    else if (flag === "--poll") options.pollMs = Number(value);
    else if (flag === "--debug-port") options.debugPort = Number(value);
  }
  if (options.help) return options;
  if (options.out === null) throw new Error("--out=<dir> is required");
  if (!Number.isSafeInteger(options.starts) || options.starts < 1) throw new Error("--starts must be a positive integer");
  if (!Number.isSafeInteger(options.width) || options.width < 640 || options.width > MAX_WIDTH) {
    throw new Error(`--width must be an integer in [640, ${MAX_WIDTH}]`);
  }
  if (!Number.isSafeInteger(options.height) || options.height < 480 || options.height > MAX_HEIGHT) {
    throw new Error(`--height must be an integer in [480, ${MAX_HEIGHT}]`);
  }
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
    throw new Error("--timeout must be a positive integer (ms)");
  }
  if (!Number.isSafeInteger(options.pollMs) || options.pollMs < 5 || options.pollMs > 5000) {
    throw new Error("--poll must be an integer in [5, 5000] ms");
  }
  if (!Number.isSafeInteger(options.debugPort) || options.debugPort < 1024 || options.debugPort > 65535) {
    throw new Error("--debug-port must be a valid TCP port");
  }
  if (options.debugPort === I1_COLD_START_FIXED_PORTS.preview || options.debugPort === I1_COLD_START_FIXED_PORTS.nas) {
    throw new Error("--debug-port collides with fixed NAS/preview port");
  }
  if (options.debugPort === I1_COLD_START_FIXED_PORTS.forbiddenPreview) {
    throw new Error("--debug-port collides with forbidden preview port 5173");
  }
  if (options.chrome === null || !fs.existsSync(options.chrome)) {
    throw new Error("chrome executable not found; pass --chrome=<path> or set ZEROS_I1_CHROME");
  }
  return options;
}

export function usage() {
  return [
    "I1 independent cold-start probe (fixed environment)",
    "Usage: node Toolchain/i1-cold-start-probe.mjs --out=<dir> [options]",
    "",
    "Options:",
    "  --out=<dir>          Evidence directory (required)",
    "  --root=<dir>         Current product worktree root (default current worktree)",
    "  --old-root=<dir>     Optional sealed old root metadata only (or ZEROS_I1_OLD_ROOT)",
    "  --chrome=<path>      Chrome/Edge executable (default auto-detect or ZEROS_I1_CHROME)",
    `  --starts=<n>         Independent cold starts (default ${I1_COLD_START_MIN_STARTS}, evidence gate >=${I1_COLD_START_MIN_STARTS})`,
    `  --width=<n>          Display width in [640, ${MAX_WIDTH}] (default 2560)`,
    `  --height=<n>         Display height in [480, ${MAX_HEIGHT}] (default 1440)`,
    `  --timeout=<ms>       Per-start prompt timeout (default ${START_TIMEOUT_MS_DEFAULT})`,
    `  --poll=<ms>          Prompt poll interval in [5, 5000] (default ${POLL_MS_DEFAULT})`,
    "  --debug-port=<n>     CDP port (default 9421; must not collide with 5181/8765/5173)",
    "",
    "Fixed ports 5181 (Vite preview) and 8765 (single NAS instance) are enforced; 5173 is forbidden.",
    "Each start uses a fresh Chrome process and fresh temporary profile; boot/debug=0 status-only trace.",
  ].join("\n");
}

function variantPaths(root) {
  const nasRoot = path.join(root, "ZEROS-PRO", "Hardware", "Nas", "Root");
  return {
    root,
    nasServer: path.join(root, "ZEROS-PRO", "Hardware", "Nas", "Server", "serve.mjs"),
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

function displayFixedBytes(width, height) {
  return Buffer.from([width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255]);
}

function displayAutoBytes(width, height) {
  return Buffer.from([width & 255, (width >> 8) & 255, height & 255, (height >> 8) & 255, 1]);
}

function displayBytesInfo(width, height) {
  const fixed = DISPLAY_FIXED_PRESETS.some(([w, h]) => w === width && h === height);
  const bytes = fixed ? displayFixedBytes(width, height) : displayAutoBytes(width, height);
  return { bytes, hex: bytes.toString("hex"), length: bytes.length, mode: fixed ? "fixed" : "auto" };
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

async function waitPortClosed(port, timeoutMs) {
  const deadline = epochNowMs() + timeoutMs;
  while (epochNowMs() < deadline) {
    if (!(await isPortOpen(port))) return true;
    await sleep(150);
  }
  return !(await isPortOpen(port));
}

async function waitHttp(url, timeoutMs) {
  const end = epochNowMs() + timeoutMs;
  while (epochNowMs() < end) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1200) });
      if (response.status > 0) return response.status;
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
  child.on("error", (error) => {
    child.__spawnError = error;
    logs[name] = `${logs[name] ?? ""}\n[spawn error] ${cleanText(error.message)}\n`;
  });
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

async function waitForProcessesExit(processes, timeoutMs) {
  const done = () => processes.every((entry) => {
    const child = entry?.child;
    if (child === undefined || child === null) return true;
    if (child.__spawnError !== undefined) return true;
    return child.exitCode !== null || child.signalCode !== null;
  });
  const deadline = epochNowMs() + timeoutMs;
  while (!done() && epochNowMs() < deadline) {
    await sleep(100);
  }
  return done();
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

function gitValue(root, args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8", timeout: 15000, windowsHide: true });
  return result.status === 0 ? cleanText(result.stdout).trim() : null;
}

function kernelInfo(root) {
  const file = variantPaths(root).kernel;
  if (!fs.existsSync(file)) return null;
  const data = fs.readFileSync(file);
  let format = "unknown";
  if (data.length >= 4) {
    const magic = data.subarray(0, 4).toString("latin1");
    if (magic === "ZBIN") format = "ZBIN";
    else if (magic.startsWith("ZNB")) format = magic;
    else if (magic === "ZPB1") format = "ZPB1";
  }
  return { path: file, bytes: data.length, sha256: sha256(data), format };
}

function rootProvenance(root) {
  if (root === null) return null;
  const status = gitValue(root, ["status", "--porcelain"]);
  return {
    path: root,
    exists: fs.existsSync(root),
    gitHead: gitValue(root, ["rev-parse", "HEAD"]),
    dirty: status === null ? null : status.length > 0,
    kernel: kernelInfo(root),
    osSh: fileInfo(variantPaths(root).osSh),
  };
}

function chromeArgsTemplate(options) {
  return [
    `--remote-debugging-port=${options.debugPort}`,
    "--user-data-dir=<fresh-profile-per-start>",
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
}

function chromeArgsFor(options, profile) {
  const template = chromeArgsTemplate(options);
  return template.map((arg) => (arg === "--user-data-dir=<fresh-profile-per-start>" ? `--user-data-dir=${profile}` : arg));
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

export function planColdStarts(options) {
  const display = displayBytesInfo(options.width, options.height);
  const slots = [];
  for (let index = 0; index < options.starts; index += 1) {
    const start = index + 1;
    slots.push({
      start,
      variant: "new",
      root: options.root,
      profilePrefix: `zeros-i1-cold-${String(start).padStart(2, "0")}-`,
    });
  }
  return {
    schema: I1_COLD_START_PLAN_SCHEMA,
    mode: "new",
    root: options.root,
    oldRoot: options.oldRoot ?? null,
    oldRootRole: options.oldRoot ? "provenance-metadata-only" : null,
    starts: options.starts,
    minimumStarts: I1_COLD_START_MIN_STARTS,
    display: { width: options.width, height: options.height, flagBytes: display.length, flagHex: display.hex, mode: display.mode },
    fixedPorts: { ...I1_COLD_START_FIXED_PORTS },
    debugPort: options.debugPort,
    trace: { debugFlag: 0, mode: "status-only" },
    environmentPolicy: {
      singleNasInstance: true,
      singleViteInstance: true,
      freshChromeProfilePerStart: true,
      freshChromeProcessPerStart: true,
      headedChromeForeground: true,
      restoreBootDebugAndDisplayBytes: true,
    },
    order: slots.map((slot) => slot.variant),
    slots,
  };
}

function finiteStats(values) {
  if (values.length === 0) return null;
  const base = summarizeSamples(values);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return { ...base, mean };
}

export function summarizeColdStarts(starts, expectedStarts = Array.isArray(starts) ? starts.length : 0) {
  const list = Array.isArray(starts) ? starts : [];
  const valid = list.filter((item) => item !== null && typeof item === "object"
    && item.status === "ok"
    && Number.isFinite(item.timeOriginToPromptMs)
    && Number.isFinite(item.hostSpawnToPromptMs));
  const pick = (key) => valid.map((item) => item[key]).filter(Number.isFinite);
  return {
    startsRequested: expectedStarts,
    startsCompleted: list.length,
    validCount: valid.length,
    failedCount: list.length - valid.length,
    startsMinimum: I1_COLD_START_MIN_STARTS,
    validStartsMetMinimum: valid.length >= I1_COLD_START_MIN_STARTS && list.length >= I1_COLD_START_MIN_STARTS,
    pageTimeOriginToPromptMs: finiteStats(pick("timeOriginToPromptMs")),
    hostSpawnToPromptMs: finiteStats(pick("hostSpawnToPromptMs")),
    hostSpawnToTimeOriginMs: finiteStats(pick("hostSpawnToTimeOriginMs")),
  };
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

function consoleErrorsFrom(events) {
  const errors = [];
  for (const event of events) {
    if (event.method === "Runtime.exceptionThrown") {
      errors.push({ source: "exception", text: cleanText(event.params?.exceptionDetails?.exception?.description ?? event.params?.exceptionDetails?.text ?? "unknown") });
    } else if (event.method === "Log.entryAdded" && event.params?.entry?.level === "error") {
      const entry = event.params.entry;
      const text = cleanText(entry.text ?? "");
      const url = cleanText(entry.url ?? "");
      /* Optional external shell bridge (ws://127.0.0.1:8773/session) is not
         started by this fixed-port cold-start probe; record it separately. */
      if (entry.source === "network" && /127\.0\.0\.1:8773\/session/.test(text)) {
        errors.push({ source: "optional-shell-bridge", text, url, ignored: true });
      } else {
        errors.push({ source: entry.source ?? "log", text, url, ignored: false });
      }
    }
  }
  return errors;
}

function traceStatusIsStatusOnly(status) {
  return status !== null && typeof status === "object"
    && Number(status.Records) === 0
    && Number(status.Dropped) === 0
    && Number(status.Overwritten) === 0
    && Number(status.Rejected) === 0
    && Number(status.Prompts) >= 1;
}

function applySnapshotDebugFields(result, snapshot) {
  if (!snapshot || typeof snapshot !== "object") return;
  result.bootMarks = Array.isArray(snapshot.marks) ? snapshot.marks : [];
  result.markNames = result.bootMarks.map((mark) => (mark && typeof mark.Name === "string" ? mark.Name : null));
  result.traceStatus = snapshot.traceStatus ?? null;
  result.traceStatusOk = traceStatusIsStatusOnly(result.traceStatus);
  result.canvas = snapshot.canvas ?? null;
  result.devicePixelRatio = snapshot.devicePixelRatio ?? null;
  result.inner = snapshot.inner ?? null;
  result.url = snapshot.url ?? null;
  result.readyState = snapshot.readyState ?? null;
  if (Number.isFinite(snapshot.timeOrigin)) result.pageTimeOrigin = snapshot.timeOrigin;
}

async function runColdStart(options, paths, slot, logDir, allProfiles) {
  const startIndex = slot.start;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), slot.profilePrefix));
  allProfiles.push(profile);
  const debugPort = options.debugPort;
  const pad = String(startIndex).padStart(2, "0");
  const logs = { chrome: "" };
  const processes = [];
  let ws = null;
  let cdp = null;
  const result = {
    start: startIndex,
    variant: slot.variant,
    root: options.root,
    status: "crash",
    message: null,
    profile,
    profilePrefix: slot.profilePrefix,
    debugPort,
    chromePid: null,
    chromeArgs: chromeArgsFor(options, profile),
    spawnedAtEpochMs: null,
    spawnedAtIso: null,
    spawnReturnedAtEpochMs: null,
    promptBootMark: null,
    pageTimeOrigin: null,
    pageTimeOriginIso: null,
    promptAt: null,
    promptAtIso: null,
    timeOriginToPromptMs: null,
    hostSpawnToPromptMs: null,
    hostSpawnToTimeOriginMs: null,
    detectedAfterPromptMs: null,
    bootMarks: [],
    markNames: [],
    traceStatus: null,
    traceStatusOk: false,
    canvas: null,
    devicePixelRatio: null,
    inner: null,
    url: null,
    readyState: null,
    browserForeground: false,
    debugFlagHexAtPrompt: null,
    displayFlagHexAtPrompt: null,
    consoleErrors: [],
    realConsoleErrors: 0,
    ignoredConsoleErrors: 0,
    processLog: `process-logs/chrome-start-${pad}.log`,
    cleanup: {
      profileRemoved: false,
      chromeProcessExited: false,
      debugPortReleased: false,
      processRemoved: false,
    },
  };
  try {
    if (await isPortOpen(debugPort)) throw new Error(`debug port ${debugPort} is already in use`);
    const spawnedAt = epochNowMs();
    result.spawnedAtEpochMs = spawnedAt;
    result.spawnedAtIso = new Date(spawnedAt).toISOString();
    const chrome = startLoggedProcess("chrome", options.chrome, result.chromeArgs, options.root, logs, processes);
    result.chromePid = chrome.pid ?? null;
    result.spawnReturnedAtEpochMs = epochNowMs();

    let target = null;
    while (target === null && epochNowMs() < spawnedAt + options.timeoutMs) {
      if (chrome.__spawnError !== undefined || chrome.exitCode !== null || chrome.signalCode !== null) break;
      try {
        const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
        target = list.find((item) => item.type === "page") ?? null;
      } catch {
        /* wait for devtools */
      }
      if (target === null) await sleep(100);
    }
    if (target === null) {
      if (chrome.__spawnError !== undefined) throw new Error(`chrome failed to spawn: ${cleanText(chrome.__spawnError.message)}`);
      if (chrome.exitCode !== null || chrome.signalCode !== null) {
        throw new Error(`chrome exited before CDP target (exit=${String(chrome.exitCode)})`);
      }
      throw new Error("no CDP page target");
    }
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP websocket open timeout")), 10000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("CDP websocket error"));
      }, { once: true });
    });
    cdp = new CdpSession(ws);
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");
    result.browserForeground = true;
    try {
      await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    } catch {
      /* best-effort focus emulation; CDP still keeps the page foreground */
    }
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: options.width,
      height: options.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: `http://localhost:${I1_COLD_START_FIXED_PORTS.preview}/?g3r=1` });

    let snapshot = null;
    let lastSnapshot = null;
    let lastEvalError = null;
    const deadline = spawnedAt + options.timeoutMs;
    while (epochNowMs() < deadline) {
      if (chrome.__spawnError !== undefined || chrome.exitCode !== null || chrome.signalCode !== null) {
        lastEvalError = new Error(`chrome exited before prompt (exit=${String(chrome.exitCode)})`);
        break;
      }
      try {
        const raw = await cdp.evaluate(BOOT_SNAPSHOT_EXPR);
        if (typeof raw === "string" && raw.length > 0) {
          const parsed = JSON.parse(raw);
          lastSnapshot = parsed;
          if (parsed && parsed.prompt && Number.isFinite(parsed.prompt.At)) {
            snapshot = parsed;
            break;
          }
        }
      } catch (error) {
        lastEvalError = error;
      }
      await sleep(options.pollMs);
    }

    if (snapshot === null) {
      if (lastSnapshot !== null) applySnapshotDebugFields(result, lastSnapshot);
      const names = result.markNames;
      const detail = lastEvalError === null
        ? ""
        : `; last eval error: ${cleanText(lastEvalError instanceof Error ? lastEvalError.message : String(lastEvalError))}`;
      result.status = "timeout";
      result.message = cleanText(`page did not reach prompt mark within ${options.timeoutMs} ms; marks=${names.slice(-12).join(",")}${detail}`);
    } else {
      applySnapshotDebugFields(result, snapshot);
      const timeOrigin = Number(snapshot.timeOrigin);
      const promptAt = Number(snapshot.prompt?.At);
      result.promptBootMark = { Name: String(snapshot.prompt?.Name ?? "prompt"), At: Number.isFinite(promptAt) ? promptAt : null };
      result.pageTimeOrigin = Number.isFinite(timeOrigin) ? timeOrigin : null;
      result.pageTimeOriginIso = Number.isFinite(timeOrigin) ? new Date(timeOrigin).toISOString() : null;
      result.promptAt = Number.isFinite(promptAt) ? promptAt : null;
      result.promptAtIso = Number.isFinite(promptAt) ? new Date(promptAt).toISOString() : null;
      const timeOriginToPromptMs = Number.isFinite(timeOrigin) && Number.isFinite(promptAt) ? promptAt - timeOrigin : NaN;
      const hostSpawnToPromptMs = Number.isFinite(promptAt) ? promptAt - result.spawnedAtEpochMs : NaN;
      const hostSpawnToTimeOriginMs = Number.isFinite(timeOrigin) ? timeOrigin - result.spawnedAtEpochMs : NaN;
      const observedAtEpochMs = Number.isFinite(timeOrigin) && Number.isFinite(Number(snapshot.now))
        ? timeOrigin + Number(snapshot.now)
        : NaN;
      const detectedAfterPromptMs = Number.isFinite(observedAtEpochMs) && Number.isFinite(promptAt)
        ? observedAtEpochMs - promptAt
        : NaN;
      result.timeOriginToPromptMs = Number.isFinite(timeOriginToPromptMs) ? timeOriginToPromptMs : null;
      result.hostSpawnToPromptMs = Number.isFinite(hostSpawnToPromptMs) ? hostSpawnToPromptMs : null;
      result.hostSpawnToTimeOriginMs = Number.isFinite(hostSpawnToTimeOriginMs) ? hostSpawnToTimeOriginMs : null;
      result.detectedAfterPromptMs = Number.isFinite(detectedAfterPromptMs) ? detectedAfterPromptMs : null;

      /* Post-prompt settle only for status/canvas readback; timing is already fixed. */
      let traceStatus = result.traceStatus;
      let canvas = result.canvas;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const traceOk = traceStatusIsStatusOnly(traceStatus);
        const canvasOk = canvas !== null && canvas !== undefined
          && Number(canvas.width) === options.width && Number(canvas.height) === options.height;
        if (traceOk && canvasOk) break;
        if (traceStatus !== null && typeof traceStatus === "object" && Number(traceStatus.Prompts) >= 1 && canvasOk) break;
        await sleep(50);
        try {
          const refreshedRaw = await cdp.evaluate(BOOT_SNAPSHOT_EXPR);
          if (typeof refreshedRaw === "string" && refreshedRaw.length > 0) {
            const refreshed = JSON.parse(refreshedRaw);
            if (refreshed && refreshed.traceStatus !== undefined) traceStatus = refreshed.traceStatus;
            if (refreshed && refreshed.canvas !== undefined) canvas = refreshed.canvas;
            if (refreshed && refreshed.canvas !== undefined) result.canvas = refreshed.canvas;
          }
        } catch {
          /* keep last known readback */
        }
      }
      result.traceStatus = traceStatus;
      result.traceStatusOk = traceStatusIsStatusOnly(traceStatus);
      result.canvas = canvas;
      result.debugFlagHexAtPrompt = flagInfo(paths.debugFlag)?.hex ?? null;
      result.displayFlagHexAtPrompt = flagInfo(paths.displayFlag)?.hex ?? null;

      const allErrors = consoleErrorsFrom(cdp.events);
      result.consoleErrors = allErrors;
      result.realConsoleErrors = allErrors.filter((item) => item.ignored !== true).length;
      result.ignoredConsoleErrors = allErrors.filter((item) => item.ignored === true).length;

      if (!Number.isFinite(timeOriginToPromptMs) || timeOriginToPromptMs <= 0) {
        result.status = "invalid";
        result.message = cleanText(`invalid page timeOrigin->prompt mark ${String(timeOriginToPromptMs)} ms`);
      } else if (!Number.isFinite(hostSpawnToPromptMs) || hostSpawnToPromptMs <= 0) {
        result.status = "invalid";
        result.message = cleanText(`invalid host spawn->prompt mark ${String(hostSpawnToPromptMs)} ms`);
      } else {
        result.status = "ok";
      }
    }
  } catch (error) {
    if (result.status !== "timeout" && result.status !== "invalid") result.status = "crash";
    result.message = cleanText(error instanceof Error ? error.stack ?? error.message : String(error));
    if (cdp) {
      try {
        const allErrors = consoleErrorsFrom(cdp.events);
        result.consoleErrors = allErrors;
        result.realConsoleErrors = allErrors.filter((item) => item.ignored !== true).length;
        result.ignoredConsoleErrors = allErrors.filter((item) => item.ignored === true).length;
      } catch {
        /* ignore */
      }
    }
  } finally {
    try {
      if (cdp) await Promise.race([cdp.send("Browser.close"), sleep(1500)]);
    } catch {
      /* ignore */
    }
    try {
      ws?.close();
    } catch {
      /* ignore */
    }
    for (const entry of processes) killProcessTree(entry.child?.pid);
    await sleep(300);
    let exited = await waitForProcessesExit(processes, 3000);
    if (!exited) {
      for (const entry of processes) killProcessTree(entry.child?.pid);
      exited = await waitForProcessesExit(processes, 3000);
    }
    const portReleased = await waitPortClosed(debugPort, 5000);
    let profileRemoved = false;
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      profileRemoved = !fs.existsSync(profile);
    } catch {
      profileRemoved = !fs.existsSync(profile);
    }
    result.cleanup = {
      profileRemoved,
      chromeProcessExited: exited,
      debugPortReleased: portReleased,
      processRemoved: exited && portReleased,
    };
    try {
      fs.writeFileSync(path.join(logDir, `chrome-start-${pad}.log`), cleanText(logs.chrome ?? ""), "utf8");
    } catch {
      /* keep cleanup best-effort; report carries the start result */
    }
  }
  return result;
}

async function runProbe(options) {
  const paths = variantPaths(options.root);
  if (!fs.existsSync(paths.nasServer)) throw new Error(`NAS server not found: ${paths.nasServer}`);
  if (!fs.existsSync(paths.viteCli)) throw new Error(`Vite CLI not found: ${paths.viteCli}`);
  if (options.oldRoot !== null && !fs.existsSync(options.oldRoot)) {
    throw new Error(`--old-root directory not found: ${options.oldRoot}`);
  }

  const outDir = options.out;
  const resolvedRoot = path.resolve(options.root);
  const resolvedOut = path.resolve(outDir);
  if (resolvedOut === resolvedRoot || resolvedRoot.startsWith(`${resolvedOut}${path.sep}`)) {
    throw new Error("--out must not be the product root or one of its parents");
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const logDir = path.join(outDir, "process-logs");
  fs.mkdirSync(logDir, { recursive: true });

  const plan = planColdStarts(options);
  const debugBefore = readFlagBytes(paths.debugFlag);
  const displayBefore = readFlagBytes(paths.displayFlag);
  const displayWritten = displayBytesInfo(options.width, options.height);
  const writtenDisplayBytes = displayWritten.bytes;
  const oldRootInfo = rootProvenance(options.oldRoot);

  const report = {
    schema: I1_COLD_START_SCHEMA,
    buildId: BUILD_ID,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    ok: false,
    error: null,
    options: {
      root: options.root,
      oldRoot: options.oldRoot,
      chrome: options.chrome,
      starts: options.starts,
      width: options.width,
      height: options.height,
      timeoutMs: options.timeoutMs,
      pollMs: options.pollMs,
      debugPort: options.debugPort,
    },
    fixedPorts: { ...I1_COLD_START_FIXED_PORTS },
    plan,
    provenance: {
      root: options.root,
      gitHead: gitValue(options.root, ["rev-parse", "HEAD"]),
      dirty: (() => {
        const status = gitValue(options.root, ["status", "--porcelain"]);
        return status === null ? null : status.length > 0;
      })(),
      oldRoot: oldRootInfo,
      toolSha256: sha256File(fileURLToPath(import.meta.url)),
      toolPath: fileURLToPath(import.meta.url),
      kernel: kernelInfo(options.root),
      osSh: fileInfo(paths.osSh),
      debugBefore: flagInfo(paths.debugFlag),
      displayBefore: flagInfo(paths.displayFlag),
      debugWrittenHex: "00",
      displayWrittenHex: displayWritten.hex,
      displayWrittenMode: displayWritten.mode,
      debugDuringHex: null,
      displayDuringHex: null,
      debugAfter: null,
      displayAfter: null,
      debugRestored: false,
      displayRestored: false,
      profilesRemoved: false,
      processesRemoved: false,
      serverPortsReleased: false,
      debugPortReleased: false,
      browserForeground: false,
      chromeArgsTemplate: chromeArgsTemplate(options),
    },
    environment: detectHostInfo(options.chrome),
    environmentAfter: null,
    servers: {
      nas: {
        port: I1_COLD_START_FIXED_PORTS.nas,
        url: `http://127.0.0.1:${I1_COLD_START_FIXED_PORTS.nas}/fs`,
        pid: null,
        startedAt: null,
        readyMs: null,
        log: "process-logs/nas.log",
      },
      vite: {
        port: I1_COLD_START_FIXED_PORTS.preview,
        url: `http://localhost:${I1_COLD_START_FIXED_PORTS.preview}/`,
        pid: null,
        startedAt: null,
        readyMs: null,
        log: "process-logs/vite.log",
      },
    },
    starts: [],
    summary: null,
    gates: {
      ...I1_COLD_START_GATES,
      allStartsValid: true,
      statusOnlyTrace: "boot/debug=0 (Records/Dropped/Overwritten/Rejected=0, Prompts>=1)",
      freshChromeProfilePerStart: true,
      singleNasInstance: true,
      singleViteInstance: true,
    },
    checks: {},
  };

  const serverLogs = { nas: "", vite: "" };
  const serverProcesses = [];
  const allProfiles = [];
  let failure = null;

  try {
    for (const port of [I1_COLD_START_FIXED_PORTS.preview, I1_COLD_START_FIXED_PORTS.nas, options.debugPort]) {
      if (await isPortOpen(port)) throw new Error(`port ${port} is already in use`);
    }
    fs.mkdirSync(path.dirname(paths.debugFlag), { recursive: true });
    fs.mkdirSync(path.dirname(paths.displayFlag), { recursive: true });
    fs.writeFileSync(paths.debugFlag, Buffer.from([0]));
    fs.writeFileSync(paths.displayFlag, writtenDisplayBytes);

    const nasStartedAt = epochNowMs();
    const nas = startLoggedProcess("nas", process.execPath, [paths.nasServer], options.root, serverLogs, serverProcesses);
    report.servers.nas.pid = nas.pid ?? null;
    report.servers.nas.startedAt = new Date(nasStartedAt).toISOString();
    await waitHttp(`http://127.0.0.1:${I1_COLD_START_FIXED_PORTS.nas}/fs`, 30000);
    report.servers.nas.readyMs = epochNowMs() - nasStartedAt;

    const viteStartedAt = epochNowMs();
    const vite = startLoggedProcess(
      "vite",
      process.execPath,
      [paths.viteCli, "--port", String(I1_COLD_START_FIXED_PORTS.preview), "--strictPort"],
      path.join(options.root, "Toolchain"),
      serverLogs,
      serverProcesses,
    );
    report.servers.vite.pid = vite.pid ?? null;
    report.servers.vite.startedAt = new Date(viteStartedAt).toISOString();
    await waitHttp(`http://localhost:${I1_COLD_START_FIXED_PORTS.preview}/`, 120000);
    report.servers.vite.readyMs = epochNowMs() - viteStartedAt;

    for (let index = 0; index < options.starts; index += 1) {
      const slot = plan.slots[index];
      const result = await runColdStart(options, paths, slot, logDir, allProfiles);
      report.starts.push(result);
      const pageMs = result.timeOriginToPromptMs === null ? "null" : result.timeOriginToPromptMs.toFixed(1);
      const hostMs = result.hostSpawnToPromptMs === null ? "null" : result.hostSpawnToPromptMs.toFixed(1);
      process.stderr.write(`[i1-cold] start ${result.start}/${options.starts} status=${result.status} page=${pageMs}ms host=${hostMs}ms\n`);
    }
  } catch (error) {
    failure = error;
    report.error = error instanceof Error ? error.stack ?? error.message : String(error);
  } finally {
    try {
      for (const entry of serverProcesses) killProcessTree(entry.child?.pid);
    } catch {
      /* ignore */
    }
    await sleep(500);
    let serversExited = false;
    try {
      serversExited = await waitForProcessesExit(serverProcesses, 5000);
    } catch {
      serversExited = false;
    }
    let debugDuringHex = null;
    let displayDuringHex = null;
    try {
      debugDuringHex = flagInfo(paths.debugFlag)?.hex ?? null;
      displayDuringHex = flagInfo(paths.displayFlag)?.hex ?? null;
    } catch {
      /* ignore */
    }
    let debugRestored = false;
    let displayRestored = false;
    try {
      debugRestored = restoreFlagBytes(paths.debugFlag, debugBefore);
    } catch {
      debugRestored = false;
    }
    try {
      displayRestored = restoreFlagBytes(paths.displayFlag, displayBefore);
    } catch {
      displayRestored = false;
    }
    let debugAfter = null;
    let displayAfter = null;
    try {
      debugAfter = flagInfo(paths.debugFlag);
      displayAfter = flagInfo(paths.displayFlag);
    } catch {
      /* ignore */
    }
    for (const profilePath of allProfiles) {
      try {
        fs.rmSync(profilePath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch {
        /* best-effort sweep */
      }
    }
    const profilesRemoved = allProfiles.every((profilePath) => !fs.existsSync(profilePath))
      && report.starts.every((item) => item.cleanup?.profileRemoved === true);
    const serverPortsReleased = !(await isPortOpen(I1_COLD_START_FIXED_PORTS.preview))
      && !(await isPortOpen(I1_COLD_START_FIXED_PORTS.nas));
    const debugPortReleased = !(await isPortOpen(options.debugPort));
    const processesRemoved = serversExited
      && serverPortsReleased
      && debugPortReleased
      && report.starts.every((item) => item.cleanup?.processRemoved === true);

    report.provenance.debugDuringHex = debugDuringHex;
    report.provenance.displayDuringHex = displayDuringHex;
    report.provenance.debugAfter = debugAfter;
    report.provenance.displayAfter = displayAfter;
    report.provenance.debugRestored = debugRestored;
    report.provenance.displayRestored = displayRestored;
    report.provenance.profilesRemoved = profilesRemoved;
    report.provenance.processesRemoved = processesRemoved;
    report.provenance.serverPortsReleased = serverPortsReleased;
    report.provenance.debugPortReleased = debugPortReleased;
    try {
      fs.writeFileSync(path.join(logDir, "nas.log"), cleanText(serverLogs.nas ?? ""), "utf8");
      fs.writeFileSync(path.join(logDir, "vite.log"), cleanText(serverLogs.vite ?? ""), "utf8");
    } catch {
      /* ignore */
    }
  }

  const environmentAfter = detectHostInfo(options.chrome);
  const summary = summarizeColdStarts(report.starts, options.starts);
  const validStarts = report.starts.filter((item) => item.status === "ok");
  const stableKeys = ["host", "platform", "release", "arch", "cpuModel", "logicalCpus", "totalMemBytes", "chromeVersion"];
  const environmentStable = stableKeys.every((key) => report.environment?.[key] === environmentAfter?.[key]);
  const checks = {
    startsRequestedAtLeastMinimum: options.starts >= I1_COLD_START_MIN_STARTS,
    startsCompleted: report.starts.length === options.starts,
    validStartsAtLeastMinimum: summary.validCount >= I1_COLD_START_MIN_STARTS
      && summary.validCount === report.starts.length
      && report.starts.length === options.starts,
    allStartsOk: report.starts.length === options.starts && report.starts.every((item) => item.status === "ok"),
    pageTimingPositive: validStarts.length > 0
      && validStarts.every((item) => Number.isFinite(item.timeOriginToPromptMs) && item.timeOriginToPromptMs > 0),
    hostTimingPositive: validStarts.length > 0
      && validStarts.every((item) => Number.isFinite(item.hostSpawnToPromptMs) && item.hostSpawnToPromptMs > 0),
    timingBreakdownConsistent: validStarts.length > 0
      && validStarts.every((item) => Number.isFinite(item.hostSpawnToTimeOriginMs)
        && Math.abs(item.hostSpawnToTimeOriginMs + item.timeOriginToPromptMs - item.hostSpawnToPromptMs) < 0.001),
    statusOnlyTraceAll: report.starts.length === options.starts
      && report.starts.every((item) => item.status === "ok" && item.traceStatusOk === true),
    debugFlagZero: report.provenance.debugWrittenHex === "00"
      && report.starts.every((item) => item.status !== "ok" || item.debugFlagHexAtPrompt === "00"),
    displayFixed: validStarts.length > 0
      && validStarts.every((item) => item.canvas !== null && item.canvas !== undefined
        && Number(item.canvas.width) === options.width && Number(item.canvas.height) === options.height),
    browserForeground: validStarts.length > 0 && validStarts.every((item) => item.browserForeground === true),
    noConsoleErrors: validStarts.length > 0 && validStarts.every((item) => item.realConsoleErrors === 0),
    freshProfileEveryStart: report.starts.length > 0
      && new Set(report.starts.map((item) => item.profile)).size === report.starts.length,
    freshChromeProcessEveryStart: report.starts.length === options.starts
      && report.starts.every((item) => Number.isSafeInteger(item.chromePid) && item.spawnedAtEpochMs !== null),
    singleNasAndVite: report.servers.nas.port === I1_COLD_START_FIXED_PORTS.nas
      && report.servers.vite.port === I1_COLD_START_FIXED_PORTS.preview
      && report.servers.nas.pid !== null
      && report.servers.vite.pid !== null,
    environmentStable,
    debugFlagRestored: report.provenance.debugRestored === true,
    displayFlagRestored: report.provenance.displayRestored === true,
    profilesRemoved: report.provenance.profilesRemoved === true,
    processesRemoved: report.provenance.processesRemoved === true,
  };
  report.environmentAfter = environmentAfter;
  report.summary = summary;
  report.checks = checks;
  report.provenance.browserForeground = report.starts.some((item) => item.browserForeground === true);
  report.finishedAt = new Date().toISOString();
  const uniqueChromeProcesses = new Set(report.starts.map((item) => item.chromePid).filter((pid) => Number.isSafeInteger(pid))).size;
  report.diagnostics = {
    uniqueChromeProcesses,
    uniqueProfiles: new Set(report.starts.map((item) => item.profile)).size,
    validStarts: validStarts.length,
    traceStatusOnlyStarts: report.starts.filter((item) => item.status === "ok" && item.traceStatusOk === true).length,
    failedStarts: report.starts.filter((item) => item.status !== "ok").length,
  };
  const failedChecks = Object.entries(checks).filter(([, value]) => value !== true).map(([key]) => key);
  report.ok = failure === null && report.error === null && failedChecks.length === 0;
  if (failure !== null) report.ok = false;
  if (!report.ok && report.error === null) {
    report.error = failedChecks.length > 0
      ? `one or more cold-start checks failed: ${failedChecks.join(", ")}`
      : "cold-start probe did not pass";
  }

  writeJson(path.join(outDir, "report.json"), report);
  writeJson(path.join(outDir, "source-state.json"), {
    schema: I1_COLD_START_SOURCE_STATE_SCHEMA,
    generatedAt: new Date().toISOString(),
    gitHead: report.provenance.gitHead,
    dirty: report.provenance.dirty,
    oldRoot: oldRootInfo,
    files: {
      "Toolchain/i1-cold-start-probe.mjs": fileInfo(fileURLToPath(import.meta.url)),
      "Toolchain/i1-bench-lib.mjs": fileInfo(path.join(here, "i1-bench-lib.mjs")),
      "Toolchain/vite.config.ts": fileInfo(path.join(options.root, "Toolchain", "vite.config.ts")),
      "ZEROS-PRO/Hardware/Nas/Server/serve.mjs": fileInfo(paths.nasServer),
      "ZEROS-PRO/Hardware/Display/Host/PageHost.ts": fileInfo(path.join(options.root, "ZEROS-PRO", "Hardware", "Display", "Host", "PageHost.ts")),
      "ZEROS-PRO/Hardware/Debug/Host/BootTrace.ts": fileInfo(path.join(options.root, "ZEROS-PRO", "Hardware", "Debug", "Host", "BootTrace.ts")),
      "ZEROS-PRO/Hardware/Diagnostics/Host/TracePage.ts": fileInfo(path.join(options.root, "ZEROS-PRO", "Hardware", "Diagnostics", "Host", "TracePage.ts")),
      "ZEROS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts": fileInfo(path.join(options.root, "ZEROS-PRO", "Hardware", "Cpu", "Bootstrap", "CpuRuntime.ts")),
      "ZEROS-PRO/Hardware/Nas/Root/kernel/start": fileInfo(paths.kernel),
      "ZEROS-PRO/Hardware/Nas/Root/os/sh": fileInfo(paths.osSh),
    },
  });
  fs.writeFileSync(path.join(outDir, "notes.md"), buildNotes(report), "utf8");
  const shaCount = writeSha256Sums(outDir);
  report.sha256sumsEntries = shaCount;
  return { report, shaCount, outDir };
}

function buildNotes(report) {
  const lines = [];
  lines.push("# I1 independent cold-start probe (ToDo-Plan line 94)");
  lines.push("");
  lines.push(`- schema: \`${report.schema}\``);
  lines.push(`- started: ${report.startedAt} / finished: ${report.finishedAt}`);
  lines.push(`- ok: **${report.ok}**${report.error ? ` — ${String(report.error).split(/\r?\n/)[0]}` : ""}`);
  lines.push(`- root: \`${report.options.root}\`${report.options.oldRoot ? `; old-root metadata: \`${report.options.oldRoot}\`` : ""}`);
  lines.push(`- fixed ports: preview=${report.fixedPorts.preview}, nas=${report.fixedPorts.nas}, forbidden=${report.fixedPorts.forbiddenPreview}; single NAS + single Vite; fresh Chrome process/profile per start`);
  lines.push(`- trace: boot/debug=0 status-only (Records/Dropped/Overwritten/Rejected=0, Prompts>=1); display flag ${report.provenance.displayWrittenMode} ${report.options.width}x${report.options.height} hex=${report.provenance.displayWrittenHex}`);
  lines.push(`- flags before/during/after: debug ${JSON.stringify(report.provenance.debugBefore?.hex ?? null)} / ${JSON.stringify(report.provenance.debugDuringHex)} / ${JSON.stringify(report.provenance.debugAfter?.hex ?? null)} restored=${report.provenance.debugRestored}; display ${JSON.stringify(report.provenance.displayBefore?.hex ?? null)} / ${JSON.stringify(report.provenance.displayDuringHex)} / ${JSON.stringify(report.provenance.displayAfter?.hex ?? null)} restored=${report.provenance.displayRestored}`);
  lines.push(`- cleanup: profilesRemoved=${report.provenance.profilesRemoved}, processesRemoved=${report.provenance.processesRemoved}, serverPortsReleased=${report.provenance.serverPortsReleased}, debugPortReleased=${report.provenance.debugPortReleased}`);
  lines.push(`- gitHead: ${report.provenance.gitHead} dirty=${report.provenance.dirty}; toolSha256=${report.provenance.toolSha256}; kernel: ${report.provenance.kernel?.format ?? "missing"} ${report.provenance.kernel?.sha256 ?? "null"} (${report.provenance.kernel?.bytes ?? "null"} B)`);
  lines.push("");
  lines.push("## Method");
  lines.push("- Fixed environment: headed Chrome foreground, clean temporary Chrome profile and fresh Chrome process per start, single NAS instance on 8765, single Vite preview server on 5181, boot/debug=0 status-only trace.");
  lines.push("- Each start navigates a fresh page to the current build; timing ends at the page `prompt` boot mark. Raw start objects retain timeouts/crashes/invalid samples.");
  lines.push("- page timeOrigin->prompt = prompt.At - performance.timeOrigin; host spawn->prompt = prompt.At - host Chrome spawn timestamp on the same epoch clock; host spawn->timeOrigin is recorded for breakdown.");
  lines.push("");
  lines.push("## Results");
  const summary = report.summary;
  if (summary !== null) {
    lines.push(`- starts requested/completed/valid: ${summary.startsRequested}/${summary.startsCompleted}/${summary.validCount}; failed=${summary.failedCount}; minimum=${summary.startsMinimum}`);
    if (summary.pageTimeOriginToPromptMs !== null) {
      const s = summary.pageTimeOriginToPromptMs;
      lines.push(`- page timeOrigin->prompt ms (nearest-rank): count=${s.count}, min=${s.min}, p50=${s.p50}, p95=${s.p95}, p99=${s.p99}, max=${s.max}, mean=${s.mean}`);
    }
    if (summary.hostSpawnToPromptMs !== null) {
      const s = summary.hostSpawnToPromptMs;
      lines.push(`- host spawn->prompt ms (nearest-rank): count=${s.count}, min=${s.min}, p50=${s.p50}, p95=${s.p95}, p99=${s.p99}, max=${s.max}, mean=${s.mean}`);
    }
    if (summary.hostSpawnToTimeOriginMs !== null) {
      const s = summary.hostSpawnToTimeOriginMs;
      lines.push(`- host spawn->page timeOrigin ms (nearest-rank): count=${s.count}, min=${s.min}, p50=${s.p50}, p95=${s.p95}, p99=${s.p99}, max=${s.max}, mean=${s.mean}`);
    }
  } else {
    lines.push("- no starts were recorded");
  }
  lines.push(`- checks: ${JSON.stringify(report.checks)}`);
  lines.push(`- diagnostics: ${JSON.stringify(report.diagnostics)}`);
  lines.push("");
  lines.push("## Files");
  lines.push("- `report.json`: full raw per-start objects, plan, provenance, environment, servers, summary and checks");
  lines.push("- `source-state.json`: SHA-256 hashes of probe/product/shipped inputs");
  lines.push("- `process-logs/{nas,vite,chrome-start-XX}.log`; `SHA256SUMS` covers all files in this directory.");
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
  const { report, shaCount, outDir } = await runProbe(options);
  process.stdout.write(`${JSON.stringify({
    ok: report.ok,
    error: report.error,
    outDir,
    summary: report.summary,
    checks: report.checks,
    starts: report.starts.length,
    sha256sumsEntries: shaCount,
  }, null, 2)}\n`);
  if (!report.ok) process.exitCode = 1;
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
