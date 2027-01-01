/** Capture the real terminal and diagnostics from an isolated preview. */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { guestFile } from "../../../Toolchain/i1-guest-root.mjs";
import { REPO_ROOT } from "./ztrace-guest.mjs";
import { assertOutput, previewInputs, regularFile, withPreview } from "./ztrace-preview.mjs";
import { commandEcho, shellPrompt } from "./ztrace-completion.mjs";

const SCHEMA = "zeros.ztrace.capture/2";
const BOOT_TIMEOUT_MS = 120000;
const SURFACE_TIMEOUT_MS = 30000;
const COLLECT_TIMEOUT_MS = 60000;

/* -------------------------------------------------------------------------- */
/* 入口                                                                       */
/* -------------------------------------------------------------------------- */

class CliError extends Error {}

class PreflightError extends Error {}

class TimeoutError extends Error {
  constructor(ms, label) {
    super(`timeout after ${ms}ms: ${label}`);
    this.name = "TimeoutError";
    this.timedOut = true;
  }
}

function usage() {
  return [
    "ZerOS trace capture",
    "",
    "用法：",
    "  node Compiler/Debugger/Tools/ztrace.mjs [选项]",
    "",
    "选项：",
    "  --command <text>   要输入的命令，可重复；省略时只抓启动报告",
    "  --out <dir>        输出目录，默认 ./ztrace-out（相对当前目录）",
    "  --timeout <ms>     每条命令的硬超时，默认 120000",
    "  --key-delay <ms>   逐键间隔；默认 0，使用浏览器文本输入",
    "  --max-ms <ms>      每条命令的窗口预算；超出时 capture 记 timing，退出码 2",
    "  --check-file <path> 检查临时客根文件（可重复），记大小和 SHA-256",
    "  --eval <js>        在页面里求值并记下结果（可重复）；启动后和命令跑完各执行一次",
    "  --scenario <file>  命令回车后按 CDP 键盘事件执行场景（可选，不改变默认路径）",
    "  --probe-mode <event|counter|off>  isolated preview probe mode",
    "  Requires absolute ZEROS_GUEST_ROOT and ZEROS_FIRMWARE_DIR.",
    "  --chrome <path>    浏览器可执行文件；省略时自动找 Chrome/Edge",
    "  --keep-going       命令超时或出错后继续下一条；默认中止",
    "  --self-test        不启动浏览器，检查整段文字不会被切成超过键盘环的按键",
    "  --help             显示本说明",
    "",
    "前置：",
    "",
    "示例：",
    '  node Compiler/Debugger/Tools/ztrace.mjs --out ztrace-out/ztrace-boot',
    '  node Compiler/Debugger/Tools/ztrace.mjs --command "seq 1 5" --out ztrace-out/ztrace-test --key-delay 200 --timeout 60000',
    '  node Compiler/Debugger/Tools/ztrace.mjs --command "id" --command "pwd"',
    "",
    "输出：capture.json、report.txt、capture.log",
  ].join("\n");
}

function parseInteger(value, flag, min) {
  if (!/^\d+$/.test(value)) {
    throw new CliError(`${flag} 需要非负整数，收到 ${JSON.stringify(value)}`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min) {
    throw new CliError(`${flag} 超出范围，收到 ${JSON.stringify(value)}`);
  }
  return number;
}

function parseArgs(argv) {
  const options = {
    commands: [],
    out: path.resolve(process.cwd(), "ztrace-out"),
    timeoutMs: 120000,
    keyDelay: 0,
    maxMs: 0,
    checkFiles: [],
    evals: [],
    scenario: null,
    probeMode: "event",
    fixtures: false,
    fixtureInput: null,
    probe: false,
    chrome: null,
    keepGoing: false,
    pointerAutoplay: false,
    pointerPulse: false,
    help: false,
  };
  const valueFlags = new Set(["--command", "--out", "--timeout", "--key-delay", "--key-mode", "--max-ms", "--check-file", "--eval", "--scenario", "--probe-mode", "--fixture-input", "--chrome"]);
  const noValueFlags = new Set(["--probe", "--fixtures", "--keep-going", "--pointer-autoplay", "--pointer-pulse", "--help"]);

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? "";
    const equal = raw.indexOf("=");
    const flag = equal >= 0 ? raw.slice(0, equal) : raw;
    if (!valueFlags.has(flag) && !noValueFlags.has(flag)) {
      throw new CliError(`未知参数 ${JSON.stringify(raw)}`);
    }
    if (noValueFlags.has(flag)) {
      if (equal >= 0) {
        throw new CliError(`${flag} 不接受值`);
      }
      if (flag === "--probe") options.probe = true;
      else if (flag === "--fixtures") options.fixtures = true;
      else if (flag === "--keep-going") options.keepGoing = true;
      else if (flag === "--pointer-autoplay") options.pointerAutoplay = true;
      else if (flag === "--pointer-pulse") options.pointerPulse = true;
      else options.help = true;
      continue;
    }
    let value;
    if (equal >= 0) {
      value = raw.slice(equal + 1);
    } else {
      const next = argv[index + 1];
      if (next === undefined || (next.startsWith("--") && (valueFlags.has(next.split("=")[0]) || noValueFlags.has(next.split("=")[0])))) {
        throw new CliError(`${flag} 缺少值`);
      }
      value = next;
      index += 1;
    }
    if (flag === "--command") {
      options.commands.push(value);
    } else if (flag === "--out") {
      if (value.length === 0) throw new CliError("--out 不能为空");
      options.out = path.resolve(process.cwd(), value);
    } else if (flag === "--timeout") {
      options.timeoutMs = parseInteger(value, "--timeout", 1);
    } else if (flag === "--key-delay") {
      options.keyDelay = parseInteger(value, "--key-delay", 0);
    } else if (flag === "--key-mode") {
      if (value !== "raw" && value !== "browser") {
        throw new CliError("--key-mode 只支持 raw 或 browser");
      }
      // Accept historical values; printable keys use browser text delivery.
    } else if (flag === "--max-ms") {
      options.maxMs = parseInteger(value, "--max-ms", 0);
    } else if (flag === "--check-file") {
      if (value.length === 0) throw new CliError("--check-file 不能为空");
      options.checkFiles.push(value);
    } else if (flag === "--eval") {
      if (value.trim().length === 0) throw new CliError("--eval 不能为空");
      options.evals.push(value);
    } else if (flag === "--scenario") {
      const file = path.resolve(process.cwd(), value);
      try {
        options.scenario = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (error) {
        throw new CliError(`--scenario 读取失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (flag === "--probe-mode") {
      if (!["event", "counter", "off"].includes(value)) throw new CliError("Invalid --probe-mode");
      options.probeMode = value;
    } else if (flag === "--fixture-input") {
      if (!/^\/(?:temp\/test|share\/man)\//u.test(value)) throw new CliError("Expected a synthetic stdin fixture");
      options.fixtureInput = value;
    } else if (flag === "--chrome") {
      options.chrome = value;
    }
  }

  for (const command of options.commands) {
    if (!command.trim() || /[\x00-\x1f\x7f]/u.test(command)) throw new CliError("Expected a non-empty single-line command");
  }
  return options;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function clip(text, limit = 400) {
  const oneLine = String(text).replace(/\s+/g, " ").trim();
  if (oneLine.length <= limit) return oneLine;
  return `${oneLine.slice(0, limit)}...`;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function throwIfAborted(signal) {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
  }
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new TimeoutError(ms, label));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/* -------------------------------------------------------------------------- */
/* preflight                                                                  */
/* -------------------------------------------------------------------------- */

const TRACE_SURFACE = `(() => {
  const api = globalThis.ZerOSDebug;
  if (api === null || typeof api !== "object") return null;
  const trace = api.trace;
  if (trace === null || typeof trace !== "object") return null;
  return {
    report: typeof trace.report,
    dump: typeof trace.dump,
    clear: typeof trace.clear,
    status: typeof trace.status,
  };
})()`;

const TRACE_STATUS = `(() => {
  const api = globalThis.ZerOSDebug;
  if (api === null || typeof api !== "object" || api.trace === null || typeof api.trace !== "object") return null;
  if (typeof api.trace.status !== "function") return null;
  return api.trace.status();
})()`;

const TRACE_REPORT = `(() => {
  const api = globalThis.ZerOSDebug;
  if (api === null || typeof api !== "object" || api.trace === null || typeof api.trace !== "object") {
    throw new Error("ZerOSDebug.trace.report 不可用");
  }
  return api.trace.report();
})()`;

const TRACE_DUMP = `(() => {
  const api = globalThis.ZerOSDebug;
  if (api === null || typeof api !== "object" || api.trace === null || typeof api.trace !== "object") {
    throw new Error("ZerOSDebug.trace.dump 不可用");
  }
  return api.trace.dump();
})()`;

const DEBUG_FAULTS = `(() => {
  const api = globalThis.ZerOSDebug;
  if (api === null || typeof api !== "object" || typeof api.faults !== "function") {
    throw new Error("ZerOSDebug.faults 不可用");
  }
  return api.faults();
})()`;

/* 启动阶段的通用时间线：页面上的 __zerosBoot 每项都是绝对毫秒
   （performance.timeOrigin + performance.now()）。 */
const BOOT_MARKS = "JSON.stringify(globalThis.__zerosBoot ?? [])";
const PAGE_CLOCK = "performance.timeOrigin + performance.now()";

const DEBUG_STOPS = `(() => {
  const api = globalThis.ZerOSDebug;
  if (api === null || typeof api !== "object" || typeof api.stop !== "function") {
    throw new Error("ZerOSDebug.stop 不可用");
  }
  const stops = [];
  for (let core = 0; core < 8; core += 1) {
    const stop = api.stop(core);
    if (stop === null || typeof stop !== "object") continue;
    stops.push({ ...stop, Core: typeof stop.Core === "number" ? stop.Core : core });
  }
  return stops;
})()`;

const TRACE_CLEAR = `(() => {
  const api = globalThis.ZerOSDebug;
  if (api === null || typeof api !== "object" || api.trace === null || typeof api.trace !== "object") {
    throw new Error("ZerOSDebug.trace.clear 不可用");
  }
  api.trace.clear();
  return true;
})()`;

function normalizeStatus(value) {
  if (value === null || typeof value !== "object") {
    throw new Error("trace.status() 没有返回对象");
  }
  const keys = ["Records", "Pending", "Dropped"];
  const status = {};
  for (const key of keys) {
    const number = value[key];
    if (!Number.isSafeInteger(number) || number < 0) {
      throw new Error(`trace.status().${key} 不是数字`);
    }
    status[key] = number;
  }
  for (const key of ["Overwritten", "Rejected", "Written", "Capacity", "PageBytes"]) {
    if (value[key] !== undefined && Number.isFinite(Number(value[key]))) {
      status[key] = Number(value[key]);
    }
  }
  if (typeof value.Audit === "boolean") {
    status.Audit = value.Audit;
  }
  return status;
}

async function readStatus(cdp, signal) {
  const value = await cdp.evaluate(TRACE_STATUS, signal);
  if (value === null) throw new Error("ZerOSDebug.trace.status 不可用");
  return normalizeStatus(value);
}

async function readReport(cdp, signal) {
  const value = await cdp.evaluate(TRACE_REPORT, signal);
  if (typeof value !== "string") throw new Error("ZerOSDebug.trace.report() 没有返回文本");
  return value;
}

async function readDump(cdp, signal) {
  const value = await cdp.evaluate(TRACE_DUMP, signal);
  if (!Array.isArray(value)) throw new Error("ZerOSDebug.trace.dump() 没有返回数组");
  return value;
}

async function readFaults(cdp, signal) {
  const value = await cdp.evaluate(DEBUG_FAULTS, signal);
  if (!Array.isArray(value)) throw new Error("ZerOSDebug.faults() 没有返回数组");
  return value;
}

async function readStops(cdp, signal) {
  const value = await cdp.evaluate(DEBUG_STOPS, signal);
  if (!Array.isArray(value)) throw new Error("ZerOSDebug.stop() 没有返回数组");
  return value;
}

async function clearTrace(cdp, signal) {
  const value = await cdp.evaluate(TRACE_CLEAR, signal);
  if (value !== true) throw new Error("ZerOSDebug.trace.clear() 没有成功");
}

async function waitForSurface(cdp) {
  const deadline = Date.now() + SURFACE_TIMEOUT_MS;
  let lastError = "";
  let sawReport = false;
  while (Date.now() < deadline) {
    let surface;
    try {
      surface = await withTimeout(cdp.evaluate(TRACE_SURFACE), 5000, "surface probe");
    } catch (error) {
      lastError = errorMessage(error);
      surface = null;
    }
    if (surface !== null && typeof surface === "object") {
      sawReport = surface.report === "function";
      if (surface.dump !== "function") {
        throw new Error("ZerOSDebug.trace.dump 不可用；当前预览不是带 dump 的实现，先更新页面代码");
      }
      if (surface.report === "function" && surface.clear === "function" && surface.status === "function") {
        return;
      }
    }
    await sleep(200);
  }
  const hint = sawReport
    ? "trace 入口在，但 dump/clear/status 不完整"
    : "没有 ZerOSDebug；确认 /boot/debug 是字节 1 且页面已重新加载";
  throw new Error(`等待 ZerOSDebug 超时（${String(SURFACE_TIMEOUT_MS)}ms）：${hint}${lastError.length > 0 ? `：${clip(lastError)}` : ""}`);
}

async function waitGrid(cdp, predicate, signal) {
  for (;;) {
    signal.throwIfAborted();
    const grid = await withTimeout(cdp.grid(), 5000, "terminal grid");
    if (grid && predicate(grid)) return grid;
    await sleep(50, signal);
  }
}

async function submit(cdp, command, options, signal) {
  await typeText(cdp, command, options.keyDelay, signal);
  await waitGrid(cdp, grid => commandEcho(grid, command), signal);
  const at = await cdp.traceNow();
  await pressEnter(cdp, signal);
  return at;
}

async function shellStatus(cdp, options, signal) {
  const token = "ZT_" + randomBytes(8).toString("hex");
  await submit(cdp, "echo " + token + ":$?", { ...options, keyDelay: 0 }, signal);
  let status;
  await waitGrid(cdp, grid => {
    if (!shellPrompt(grid)) return false;
    for (const line of grid.lines) {
      const match = new RegExp("^" + token + ":(\\d{1,3})$").exec(line);
      if (match) { status = Number(match[1]); return status <= 255; }
    }
    return false;
  }, signal);
  return status;
}

const SHIFTED = {
  "!": ["Digit1", 49],
  "@": ["Digit2", 50],
  "#": ["Digit3", 51],
  "$": ["Digit4", 52],
  "%": ["Digit5", 53],
  "^": ["Digit6", 54],
  "&": ["Digit7", 55],
  "*": ["Digit8", 56],
  "(": ["Digit9", 57],
  ")": ["Digit0", 48],
  "_": ["Minus", 189],
  "+": ["Equal", 187],
  "{": ["BracketLeft", 219],
  "}": ["BracketRight", 221],
  "|": ["Backslash", 220],
  ":": ["Semicolon", 186],
  '"': ["Quote", 222],
  "<": ["Comma", 188],
  ">": ["Period", 190],
  "?": ["Slash", 191],
  "~": ["Backquote", 192],
};

const PLAIN = {
  " ": ["Space", 32],
  "-": ["Minus", 189],
  "=": ["Equal", 187],
  "[": ["BracketLeft", 219],
  "]": ["BracketRight", 221],
  "\\": ["Backslash", 220],
  ";": ["Semicolon", 186],
  "'": ["Quote", 222],
  ",": ["Comma", 188],
  ".": ["Period", 190],
  "/": ["Slash", 191],
  "`": ["Backquote", 192],
};

function keyInfo(character) {
  /* 语料里允许写 \n / \t / \b：分别当 Enter、Tab、Backspace 发。
     宿主 PublishKeyboard 把 Backspace 收成短名 Back，固件按短名识别。 */
  if (character === "\n" || character === "\r") {
    return { key: "Enter", code: "Enter", keyCode: 13, shift: false };
  }
  if (character === "\t") {
    return { key: "Tab", code: "Tab", keyCode: 9, shift: false };
  }
  if (character === "\b" || character === "\u007f") {
    return { key: "Backspace", code: "Backspace", keyCode: 8, shift: false };
  }
  if (character >= "a" && character <= "z") {
    return { key: character, code: `Key${character.toUpperCase()}`, keyCode: character.toUpperCase().charCodeAt(0), shift: false };
  }
  if (character >= "A" && character <= "Z") {
    return { key: character, code: `Key${character}`, keyCode: character.charCodeAt(0), shift: true };
  }
  if (character >= "0" && character <= "9") {
    return { key: character, code: `Digit${character}`, keyCode: character.charCodeAt(0), shift: false };
  }
  const shifted = SHIFTED[character];
  if (shifted !== undefined) {
    return { key: character, code: shifted[0], keyCode: shifted[1], shift: true };
  }
  const plain = PLAIN[character];
  if (plain !== undefined) {
    return { key: character, code: plain[0], keyCode: plain[1], shift: false };
  }
  return null;
}

async function dispatchKey(cdp, type, info, signal, text) {
  await cdp.send(
    "Input.dispatchKeyEvent",
    {
      type,
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.keyCode,
      nativeVirtualKeyCode: info.keyCode,
      modifiers: info.shift ? 8 : 0,
      text,
    },
    signal,
  );
}

async function typeMappedKey(cdp, character, signal) {
  const info = keyInfo(character);
  if (info === null) {
    const code = (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
    throw new Error(`没有按键映射：U+${code}（${JSON.stringify(character)}）；当前只支持可打印 ASCII 与 \\n/\\t/\\b`);
  }
  const printable = Array.from(character).length === 1 && !/\p{Cc}/u.test(character);
  await dispatchKey(cdp, printable ? "keyDown" : "rawKeyDown", info, signal, printable ? character : undefined);
  await dispatchKey(cdp, "keyUp", info, signal);
}

async function typeTextByKeys(cdp, text, keyDelay, signal) {
  /* 提示符事件到达时壳还没回到读行；先等一拍再敲第一个键，否则首个字符会丢。 */
  if (keyDelay > 0) {
    await sleep(keyDelay, signal);
  }
  for (const character of Array.from(text)) {
    throwIfAborted(signal);
    await typeMappedKey(cdp, character, signal);
    if (keyDelay > 0) await sleep(keyDelay, signal);
  }
}

async function typeText(cdp, text, keyDelay, signal) {
  if (keyDelay > 0) {
    await typeTextByKeys(cdp, text, keyDelay, signal);
    return;
  }
  // Normal browser text editing, with controls kept on the physical key path.
  for (const [part] of text.matchAll(/[^\r\n]+|\r\n|[\r\n]/gu)) {
    signal?.throwIfAborted();
    if (/^[\r\n]/u.test(part)) await pressEnter(cdp, signal);
    else await cdp.send("Input.insertText", { text: part }, signal);
  }
}

async function pressEnter(cdp, signal) {
  const info = { key: "Enter", code: "Enter", keyCode: 13, shift: false };
  await dispatchKey(cdp, "rawKeyDown", info, signal);
  await dispatchKey(cdp, "keyUp", info, signal);
}

/** 命令回车后，用 CDP 键盘事件执行可选场景；默认路径不调用。 */
async function runScenario(cdp, scenario, signal) {
  if (scenario === null || typeof scenario !== "object" || !Array.isArray(scenario.events)) {
    throw new CliError("--scenario 需要 { events: [...] }");
  }
  const startDelay = Number.isFinite(Number(scenario.startDelayMs)) ? Number(scenario.startDelayMs) : 1000;
  const started = Date.now();
  let cursor = 0;
  for (const event of scenario.events) {
    if (event === null || typeof event !== "object") throw new CliError("--scenario 事件必须是对象");
    if (event.type !== "key" && event.type !== "text" && event.type !== "wait" && event.type !== "mark") {
      throw new CliError(`--scenario 不支持事件类型 ${JSON.stringify(event.type)}`);
    }
    const at = Number.isFinite(Number(event.at)) ? Number(event.at) : cursor;
    cursor = Math.max(cursor, at + 60);
    const wait = startDelay + at - (Date.now() - started);
    if (wait > 0) await sleep(wait, signal);
    if (event.type === "text") {
      await typeText(cdp, String(event.text ?? ""), 0, signal);
      continue;
    }
    if (event.type === "key") {
      const key = String(event.key ?? "");
      let info = keyInfo(key);
      if (info === null && key === "Escape") {
        info = { key: "Escape", code: "Escape", keyCode: 27, shift: false };
      }
      if (info === null && key === "Enter") {
        info = { key: "Enter", code: "Enter", keyCode: 13, shift: false };
      }
      if (info === null && key === "Tab") {
        info = { key: "Tab", code: "Tab", keyCode: 9, shift: false };
      }
      if (info === null && key === "Backspace") {
        info = { key: "Backspace", code: "Backspace", keyCode: 8, shift: false };
      }
      if (info === null) throw new CliError(`--scenario 没有按键映射：${JSON.stringify(key)}`);
      await dispatchKey(cdp, "rawKeyDown", info, signal);
      await dispatchKey(cdp, "keyUp", info, signal);
      continue;
    }
    if (event.type === "mark") {
      const id = Number(event.id ?? 0);
      await cdp.evaluate(`(() => { const p = globalThis.ZerOSDebug?.perf; if (p) p.mark(100, ${String(id)}, 0, 0, 0); return true; })()`);
      continue;
    }
    /* wait 只消耗 at 时间；不写事件。 */
  }
}

/** 打一串固定 pointer 脉冲：让真实鼠标设备产生一批事件后停下，不持续占门核。 */
async function pulsePointer(cdp, signal) {
  for (let index = 0; index < 8; index += 1) {
    const x = 320 + (index % 2) * 240;
    const y = 240 + (index % 4) * 40;
    await cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x, y, button: "none", buttons: 0 },
      signal,
    );
    await sleep(30, signal);
  }
  await sleep(300, signal);
}

/* -------------------------------------------------------------------------- */
/* 命令                                                                       */
/* -------------------------------------------------------------------------- */

function decodeTaskExit(entry) {
  const packed = Number(entry.A0);
  const pid = Math.floor(packed / 65536);
  const code = packed - pid * 65536;
  return {
    at: Number(entry.At),
    pid,
    code,
    parent: Number(entry.A1),
  };
}

function commandWindows(entries, submittedAt, observedAt) {
  const traceStartAt = entries[0]?.At ?? null;
  const start = entries.find(entry => entry.Op === 7 && entry.At >= submittedAt && entry.At <= observedAt);
  const end = start && entries.find(entry => entry.Op === 8 && entry.Span === start.Span
    && entry.Core === start.Core && entry.At >= start.At && entry.At <= observedAt);
  const taskExits = entries.filter(entry => entry.Op === 26).map(decodeTaskExit);
  const hostExits = entries.filter(entry => entry.Op === 34).map(entry => ({
    at: entry.At, pid: -1, core: entry.Core, code: entry.A0, parent: -1, source: "process-exit",
  }));
  return {
    traceStartAt,
    commandStartAt: end ? start.At : null,
    commandEndAt: end?.At ?? null,
    commandMs: end ? (end.At - start.At) / 1000 : null,
    exitEvents: [...taskExits, ...hostExits].sort((left, right) => left.at - right.at),
  };
}

/* 只保留命令窗口内新发生的失败。启动自检留下的旧 fault 不再混进每条命令。
   命令起点没记到时，用 traceStartAt 兜底；traceStartAt 也没有就不把任何旧记录算进命令。 */
function faultsInWindow(faults, start, end, fallbackStart) {
  if (!Array.isArray(faults)) return [];
  const begin = typeof start === "number" ? start : (typeof fallbackStart === "number" ? fallbackStart : null);
  if (begin === null) return [];
  return faults
    .filter((fault) => {
      const at = typeof fault?.At === "number" ? fault.At : 0;
      if (at <= 0) return false;
      return at >= begin && (typeof end !== "number" || at <= end);
    })
    .map((fault) => ({ ...fault, Scope: "command" }));
}

/* 只保留命令窗口内新发生的停机。启动自检的旧现场不再跟着每条命令走。 */
function stopsInWindow(stops, start, end, fallbackStart) {
  if (!Array.isArray(stops)) return [];
  const begin = typeof start === "number" ? start : (typeof fallbackStart === "number" ? fallbackStart : null);
  if (begin === null) return [];
  return stops
    .filter((stop) => {
      const at = typeof stop?.At === "number" ? stop.At : 0;
      if (at <= 0) return false;
      return at >= begin && (typeof end !== "number" || at <= end);
    })
    .map((stop) => ({ ...stop, Scope: "command" }));
}

async function captureCommand(cdp, command, options, lifetime) {
  const started = Date.now();
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any([lifetime, deadline]);
  const result = {
    command, completion: null, windows: null, exitCode: null, exitCodeSource: "none",
    exitEvents: [], outputCaptured: false, status: null, report: "", entries: [], faults: [], stops: [],
  };
  let submittedAt = null;
  let observedAt = null;
  let stage = "initial prompt";
  try {
    await waitGrid(cdp, shellPrompt, signal);
    await clearTrace(cdp, signal);
    if (options.pointerPulse) await pulsePointer(cdp, signal);
    stage = "command input echo";
    submittedAt = await submit(cdp, command, options, signal);
    stage = "foreground completion";
    if (options.scenario !== null) await runScenario(cdp, options.scenario, signal);
    await waitGrid(cdp, shellPrompt, signal);
    observedAt = await cdp.traceNow();
    stage = "collect diagnostics";
    await collect(signal);
    // Snapshot the probe before submitting the separate status command.
    if (options.probe) result.probe = await cdp.evaluate("globalThis.ZerOSDebug?.perf?.snapshot(8192) ?? null", signal);
    stage = "shell exit status";
    result.exitCode = await shellStatus(cdp, options, signal);
    result.exitCodeSource = "shell-status";
    result.completion = "terminal-grid";
  } catch (error) {
    result.error = deadline.aborted ? "timeout after " + options.timeoutMs + "ms" : clip(errorMessage(error), 600);
    result.failureStage = stage;
    if (result.status === null && !lifetime.aborted) {
      try { await withTimeout(collect(AbortSignal.timeout(5000)), 5000, "failure diagnostics"); } catch { /* partial diagnostics */ }
    }
  }
  result.elapsedMs = Date.now() - started;
  return result;

  async function collect(abort) {
    result.status = await readStatus(cdp, abort);
    result.report = await readReport(cdp, abort);
    result.entries = await readDump(cdp, abort);
    const metrics = commandWindows(result.entries, submittedAt, observedAt);
    const bounded = submittedAt > 0 && observedAt >= submittedAt;
    const paired = metrics.commandMs !== null;
    const start = paired ? metrics.commandStartAt : bounded ? submittedAt : null;
    const end = paired ? metrics.commandEndAt : bounded ? observedAt : null;
    result.windows = {
      traceStartAt: metrics.traceStartAt, inputStartAt: null, inputStartSource: "not-instrumented",
      commandStartAt: start, commandEndAt: end, promptAt: bounded ? observedAt : null,
      commandMs: paired ? metrics.commandMs : null,
      source: paired ? "trace-command-span" : bounded ? "submit-to-visible-prompt" : "unavailable",
      observedMs: bounded ? (observedAt - submittedAt) / 1000 : null,
    };
    result.exitEvents = metrics.exitEvents;
    result.faults = faultsInWindow(await readFaults(cdp, abort), start, end, metrics.traceStartAt);
    result.stops = stopsInWindow(await readStops(cdp, abort), start, end, metrics.traceStartAt);
  }
}

function buildReportText(capture) {
  const lines = [];
  lines.push("# boot");
  lines.push("");
  lines.push(capture.boot.report.trimEnd());
  for (let index = 0; index < capture.commands.length; index += 1) {
    const item = capture.commands[index];
    lines.push("");
    lines.push(`# command ${String(index + 1)}: ${item.command}`);
    lines.push("");
    if (typeof item.error === "string") {
      lines.push(`error: ${item.error}`);
      lines.push("");
    }
    lines.push(item.report.trimEnd());
  }
  if (Array.isArray(capture.checks) && capture.checks.length > 0) {
    lines.push("");
    lines.push("# file checks");
    lines.push("");
    for (const check of capture.checks) {
      lines.push(`${check.exists ? "ok" : "missing"} ${check.path} size=${String(check.size)} sha256=${check.sha256}`);
    }
  }
  if (capture.timing !== undefined && capture.timing.maxMs > 0) {
    lines.push("");
    lines.push("# timing budget");
    lines.push("");
    lines.push(`maxMs=${String(capture.timing.maxMs)} violations=${String(capture.timing.violations.length)}`);
    for (const violation of capture.timing.violations) {
      lines.push(`  over ${violation.command} commandMs=${violation.commandMs.toFixed(1)}`);
    }
  }
  if (Array.isArray(capture.evals) && capture.evals.length > 0) {
    lines.push("");
    lines.push("# page evals");
    lines.push("");
    for (const probe of capture.evals) {
      if (typeof probe.error === "string") {
        lines.push(`error [${probe.phase}] ${probe.expression} :: ${probe.error}`);
      } else {
        lines.push(`ok [${probe.phase}] ${probe.expression} => ${JSON.stringify(probe.value)}`);
      }
    }
  }
  lines.push("");
  return lines.join("\n");
}

async function main() {
  let options;
  let inputs;
  try {
    options = parseArgs(process.argv.slice(2));
    if (options.help) { console.log(usage()); return 0; }
    if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("Requires Node 22+");
    inputs = previewInputs();
    assertOutput(inputs, options.out);
    for (const guestPath of options.checkFiles) {
      if (!/^\/(?:temp|tmp|var\/log)\//u.test(guestPath)) throw new CliError("--check-file is limited to synthetic guest output directories");
      guestFile(options.out, guestPath);
    }
    fs.mkdirSync(options.out, { recursive: true });
  } catch (error) {
    console.error("ztrace: " + errorMessage(error));
    return 2;
  }

  const { out } = options;
  const startedAt = new Date().toISOString();
  const logPath = path.join(out, "capture.log");
  const capturePath = path.join(out, "capture.json");
  const reportPath = path.join(out, "report.txt");
  if ([logPath, capturePath, reportPath].some(file => fs.lstatSync(file, { throwIfNoEntry: false }))) {
    console.error("ztrace: use a fresh output directory");
    return 2;
  }
  fs.writeFileSync(logPath, "", { flag: "wx" });
  const logLines = [];
  const log = message => {
    const line = new Date().toISOString() + " " + message;
    logLines.push(line);
    fs.appendFileSync(logPath, line + "\n");
    console.log(line);
  };
  const lifetime = new AbortController();
  const interrupt = () => lifetime.abort(new Error("Interrupted"));
  const onMessage = message => { if (message === "stop-capture") interrupt(); };
  if (process.send) process.on("message", onMessage);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  let exitCode = 0;
  let capture;
  try {
    log("starting isolated preview (validated ROM)");
    await withPreview(inputs, options, lifetime.signal, async cdp => {
      const bootSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(BOOT_TIMEOUT_MS)]);
      await waitGrid(cdp, shellPrompt, bootSignal);
      if (!await cdp.clipboard.ready()) throw new Error("Synthetic clipboard was not installed");
      await cdp.clipboard.guardNative();
      const promptAt = await cdp.evaluate(PAGE_CLOCK);
      await waitForSurface(cdp);
      const collect = (promise, label) => withTimeout(promise, COLLECT_TIMEOUT_MS, label);
      const boot = {
        status: await collect(readStatus(cdp), "boot status"),
        report: await collect(readReport(cdp), "boot report"),
        entries: await collect(readDump(cdp), "boot entries"),
        faults: (await collect(readFaults(cdp), "boot faults")).map(fault => ({ ...fault, Scope: "boot" })),
        stops: (await collect(readStops(cdp), "boot stops")).map(stop => ({ ...stop, Scope: "boot" })),
        marks: JSON.parse(await collect(cdp.evaluate(BOOT_MARKS), "boot marks")),
        promptAt,
      };
      log("boot ready; records=" + boot.entries.length);
      const evals = [];
      async function runEvals(phase) {
        for (const expression of options.evals) {
          try {
            const value = await withTimeout(cdp.evaluate(expression), 15000, "page evaluation");
            evals.push({ phase, expression, value });
          } catch (error) {
            evals.push({ phase, expression, error: errorMessage(error) });
            exitCode = 1;
          }
        }
      }
      await runEvals("boot");
      const commands = [];
      let pointerTimer;
      if (options.pointerAutoplay) {
        let alternate = false;
        pointerTimer = setInterval(() => {
          const x = alternate ? 560 : 320;
          const y = alternate ? 400 : 240;
          alternate = !alternate;
          void cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 }, lifetime.signal)
            .catch(() => {});
        }, 60);
      }
      try {
        for (const command of options.commands) {
          lifetime.signal.throwIfAborted();
          const result = await captureCommand(cdp, command, options, lifetime.signal);
          commands.push(result);
          const index = commands.length + "/" + options.commands.length;
          if (result.error) {
            log(index + " error at " + result.failureStage + ": " + result.error);
            exitCode = 1;
            if (!options.keepGoing || lifetime.signal.aborted || commands.length === options.commands.length) break;
            try {
              const recovery = AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]);
              const info = { key: "c", code: "KeyC", keyCode: 67 };
              for (const type of ["rawKeyDown", "keyUp"]) {
                await cdp.send("Input.dispatchKeyEvent", { type, ...info, modifiers: 2 }, recovery);
              }
              await waitGrid(cdp, shellPrompt, recovery);
              await shellStatus(cdp, options, recovery);
            } catch {
              log("terminal did not resynchronize; remaining commands skipped");
              break;
            }
          } else {
            log(index + " completed; exit=" + result.exitCode + " records=" + result.entries.length);
          }
        }
      } finally {
        clearInterval(pointerTimer);
      }
      await runEvals("final");
      const checks = options.checkFiles.map(guestPath => {
        const local = guestFile(cdp.root, guestPath);
        const file = regularFile(cdp.root, path.relative(cdp.root, local));
        if (!file) return { path: guestPath, exists: false, size: 0, sha256: "" };
        const bytes = fs.readFileSync(file);
        return { path: guestPath, exists: true, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      });
      const violations = options.maxMs > 0 ? commands.flatMap(item => {
        const ms = item.windows?.commandMs ?? item.windows?.observedMs;
        return ms > options.maxMs ? [{ command: item.command, commandMs: ms, source: item.windows.source }] : [];
      }) : [];
      capture = {
        schema: SCHEMA, protocols: { image: "ZBIN", cpu: "ZCP3", syscall: "ZKABI2" },
        url: cdp.url, startedAt, debug: true,
        environment: { node: process.version, platform: process.platform, arch: process.arch,
          browser: path.basename(cdp.browser), nasPort: cdp.nasPort },
        sourceMaps: /^  source maps: (.+)$/m.exec(boot.report)?.[1].trim() ?? "unknown",
        boot, commands, checks, timing: { maxMs: options.maxMs, violations }, evals, log: logLines,
      };
      if (violations.length && exitCode === 0) exitCode = 2;
    });
  } catch (error) {
    log("capture failed: " + clip(errorMessage(error), 800));
    exitCode = 1;
  } finally {
    process.off("message", onMessage);
    if (process.connected) process.disconnect();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  if (capture) {
    fs.writeFileSync(capturePath, JSON.stringify(capture, null, 2) + "\n", { flag: "wx" });
    fs.writeFileSync(reportPath, buildReportText(capture), { flag: "wx" });
  }
  return lifetime.signal.aborted ? 130 : exitCode;
}

async function runTypePlanSelfTest() {
  const calls = [];
  const cdp = { send: async (method, params) => { calls.push({ method, params }); } };
  await typeText(cdp, "long-terminal-input\nnext", 0);
  const expected = ["Input.insertText", "Input.dispatchKeyEvent", "Input.dispatchKeyEvent", "Input.insertText"];
  if (JSON.stringify(calls.map(call => call.method)) !== JSON.stringify(expected)
      || calls[1].params.key !== "Enter" || calls[3].params.text !== "next") throw new Error("Browser text input sequencing");
  calls.length = 0;
  await typeText(cdp, "abcdefgh", 1);
  const typed = calls.filter(call => call.params.type === "keyDown").map(call => call.params.text).join("");
  if (typed !== "abcdefgh") throw new Error("Paced browser input sequencing");
  console.log("type plan self-test: ok");
  return 0;
}

const code = process.argv.includes("--self-test")
  ? await runTypePlanSelfTest()
  : await main();
process.exitCode = code;
