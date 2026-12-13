/**
 * ZTrace Perf — 可执行程序性能剖析入口。
 *
 * 这是 ztrace 的同目录兄弟产品线，不改 ztrace.mjs：
 *   1. 预检服务与 boot/debug；
 *   2. 用现有 ztrace 抓 warmup / baseline / repeat；
 *   3. 读取 capture.json，做程序窗口、阶段、服务、执行、采样和镜像归因；
 *   4. 写 perf.txt / perf.json / perf.log 和原始 capture。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDebugMap,
  GUEST_ROOT,
  imageBrief,
  loadDebugMap,
  REPO_ROOT,
  resolveProgram,
} from "./ztrace-perf-image.mjs";
import { aggregateSamples, analyzeCommand, compareReports, PERF_SCHEMA, renderText } from "./ztrace-perf-core.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ZTRACE_PATH = path.join(SCRIPT_DIR, "ztrace.mjs");
const DEBUG_PATH = path.join(GUEST_ROOT, "boot/debug");

class CliError extends Error {}
class PreflightError extends Error {}

function usage() {
  return [
    "ZTrace Perf — 测量一个 Guest 可执行程序的耗时归因",
    "",
    "用法：",
    "  node Compiler/Debugger/Tools/ztrace-perf.mjs --program /bin/id --repeat 5 --profile deep",
    "  node Compiler/Debugger/Tools/ztrace-perf.mjs --program /bin/top --arg --once --profile deep",
    "",
    "必选：",
    "  --program <guest-path>   可执行程序，如 /bin/top、/bin/ls、/app/foo、/os/sh；",
    "                           没有斜杠时按 /bin/<名字> 解析",
    "",
    "载荷：",
    "  --args <text>            参数文本（空白分隔；支持简单单/双引号）",
    "  --arg <one>              单个参数，可重复；与 --args 合用",
    "  --stdin <guest-file>     追加 < guest-file",
    "",
    "采样：",
    "  --repeat <n>             正式样本数，默认 3；性能决策建议 5（每个样本独立浏览器会话）",
    "  --warmup <n>             预热样本数，默认 1",
    "  --retry <n>              单样本失败后在新会话重试次数，默认 1",
    "  --baseline <guest-path|none|auto>  默认 auto=/bin/true；none 关闭",
    "  --timeout <ms>           单条命令硬超时，默认 30000",
    "  --key-delay <ms>         打字间隔，默认 1000；长路径可调大（键盘环只有 5 个槽）",
    "",
    "分析：",
    "  --profile quick|deep     quick 默认；deep 用 obrc -debug -zap 重建目标并校验哈希，",
    "                           生成函数/源行映射和静态 opcode 统计",
    "  --map <host-file>        显式 .debug；不会做二进制哈希校验，报告标 verified:false",
    "  --probe                  读取硬件 PerfProbe：输入/显示/帧时间戳（需 Debug 开）",
    "  --probe-mode event|counter|off  探针模式，默认 event；counter 只留计数，off 完全不开探针页",
    "  --scenario <file>        事件驱动场景：按键/文本时间线（ztrace --scenario，CDP 键盘）",
    "  --compare <perf.json>    与另一份结果比较；差值不超过两边范围一半时标 within-noise",
    "",
    "输出：",
    "  --out <dir>              默认 ztrace-perf-out/<程序>-<时间戳>",
    "  --json                   终端只打印 perf.json",
    "  --explain                打印指标口径和自动诊断规则，不运行",
    "  --help",
    "",
    "退出码：0 至少一个有效样本并写出报告；1 没有有效样本/程序失败；2 预检或参数错误。",
  ].join("\n");
}

function explain() {
  return [
    "# ztrace-perf 指标口径",
    "",
    "command 窗口：Command.At → CommandEnd.At；不用 elapsedMs（它包含按键和采集）。",
    "shell_parse：command 起点 → svc 17 起点。",
    "spawn：svc 17 起点 → Install 起点。",
    "install：Install → InstallEnd。",
    "program：InstallEnd → 目标核 ProcessExit/TaskExit；没有退出事件时用 CommandEnd 并标 derived。",
    "teardown：program 结束 → CommandEnd。",
    "services：程序窗口内、父链属于命令/spawn/install，或目标核上的 svc；inclusive 时长。",
    "wait：CoreStop(wait) → Wake 的配对；与 svc 可能重叠，不重复相加。",
    "residual：program 窗口 − services − display；是“用户执行/未细分”的残差，不是精确 CPU 时间。",
    "exec：trace 的 Exec 计数，按核；目标核与壳共享时，计数包含同核壳/服务，报告标 shared-core。",
    "insn：目标核程序窗口内的 Insn 采样；ZPB1 用指令号映射 .debug，ZNB1 用位地址/八位组偏移。",
    "static/executed：镜像静态指令数 / 目标核执行条数；只作候选指标，不是因果。",
    "memory：报告里的宿主访存批次总耗时；是宿主侧批次，可能与其他 span 重叠。",
    "display：Gpu/Frame span 的最大值，避免嵌套重复相加。",
    "",
    "自动诊断只给 candidate/limitation，置信等级最多 E2；没有对照/机制解释时不是 E4。",
  ].join("\n");
}

function parseInteger(value, flag, min) {
  if (!/^\d+$/.test(String(value))) throw new CliError(`${flag} 需要非负整数，收到 ${JSON.stringify(value)}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min) throw new CliError(`${flag} 超出范围：${value}`);
  return number;
}

function splitArgs(value) {
  const text = String(value ?? "").trim();
  if (text.length === 0) return [];
  const out = [];
  let current = "";
  let quote = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (quote !== null) throw new CliError(`--args 引号不闭合：${value}`);
  if (current.length > 0) out.push(current);
  return out;
}

function quoteGuest(value) {
  const text = String(value);
  if (text.length === 0) return "''";
  if (/[\x00-\x1f\x7f]/.test(text)) throw new CliError(`参数含控制字符：${JSON.stringify(text)}`);
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, "'\\''")}'`;
}

function parseArgs(argv) {
  const options = {
    program: null,
    args: "",
    argList: [],
    stdin: null,
    repeat: 3,
    warmup: 1,
    retry: 1,
    baseline: "auto",
    timeoutMs: 30000,
    keyDelay: 1000,
    profile: "quick",
    map: null,
    compare: null,
    probe: false,
    probeMode: "event",
    scenario: null,
    out: null,
    json: false,
    explain: false,
    help: false,
  };
  const values = new Set(["--program", "--args", "--arg", "--stdin", "--repeat", "--warmup", "--retry", "--baseline", "--timeout", "--key-delay", "--profile", "--map", "--compare", "--scenario", "--probe-mode", "--out"]);
  const flags = new Set(["--json", "--probe", "--explain", "--help"]);
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? "";
    const equal = raw.indexOf("=");
    const flag = equal >= 0 ? raw.slice(0, equal) : raw;
    if (flags.has(flag)) {
      if (equal >= 0) throw new CliError(`${flag} 不接受值`);
      if (flag === "--json") options.json = true;
      else if (flag === "--probe") options.probe = true;
      else if (flag === "--explain") options.explain = true;
      else options.help = true;
      continue;
    }
    if (!values.has(flag)) throw new CliError(`未知参数 ${JSON.stringify(raw)}`);
    let value;
    if (equal >= 0) {
      value = raw.slice(equal + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined) throw new CliError(`${flag} 缺少值`);
      index += 1;
    }
    if (flag === "--program") options.program = value;
    else if (flag === "--args") options.args = value;
    else if (flag === "--arg") options.argList.push(value);
    else if (flag === "--stdin") options.stdin = value;
    else if (flag === "--repeat") options.repeat = parseInteger(value, flag, 1);
    else if (flag === "--warmup") options.warmup = parseInteger(value, flag, 0);
    else if (flag === "--retry") options.retry = parseInteger(value, flag, 0);
    else if (flag === "--baseline") options.baseline = value;
    else if (flag === "--timeout") options.timeoutMs = parseInteger(value, flag, 1000);
    else if (flag === "--key-delay") options.keyDelay = parseInteger(value, flag, 0);
    else if (flag === "--profile") {
      if (value !== "quick" && value !== "deep") throw new CliError("--profile 只支持 quick 或 deep");
      options.profile = value;
    } else if (flag === "--map") options.map = value;
    else if (flag === "--compare") options.compare = path.resolve(process.cwd(), value);
    else if (flag === "--scenario") options.scenario = path.resolve(process.cwd(), value);
    else if (flag === "--probe-mode") {
      if (value !== "event" && value !== "counter" && value !== "off") throw new CliError("--probe-mode 只支持 event、counter 或 off");
      options.probeMode = value;
      options.probe = value !== "off";
    }
    else if (flag === "--out") options.out = path.resolve(process.cwd(), value);
  }
  if (!options.help && !options.explain && options.program === null) throw new CliError("--program 必填");
  return options;
}

function logLine(lines, message) {
  const line = `${new Date().toISOString()} ${message}`;
  lines.push(line);
  if (process.env.ZTRACE_PERF_DEBUG === "1") process.stderr.write(`${line}\n`);
}

async function checkHttp(url, expected, label) {
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    throw new PreflightError(`${label} ${url} 不可达：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    await response.body?.cancel();
  } catch {
    /* 只关心状态码。 */
  }
  if (response.status !== expected) {
    throw new PreflightError(`${label} ${url} 返回 ${response.status}，需要 ${expected}`);
  }
}

async function preflight(options, lines) {
  if (Number(process.versions.node.split(".")[0]) < 22) {
    throw new PreflightError(`需要 Node 22+，当前 ${process.versions.node}`);
  }
  await checkHttp("http://localhost:5173/", 200, "预览");
  await checkHttp("http://127.0.0.1:8765/", 426, "NAS");
  if (!fs.existsSync(DEBUG_PATH)) throw new PreflightError(`缺少 ${DEBUG_PATH}`);
  const bytes = fs.readFileSync(DEBUG_PATH);
  if (bytes.length !== 1 || bytes[0] !== 1) {
    throw new PreflightError(`${DEBUG_PATH} 必须是单个字节 0x01；当前 ${bytes.toString("hex")}`);
  }
  if (!fs.existsSync(ZTRACE_PATH)) throw new PreflightError(`找不到 ${ZTRACE_PATH}`);
  logLine(lines, `preflight ok url=5173 nas=426 debug=01`);
}

function guestFileExists(guest) {
  const clean = String(guest).replace(/^\/+/, "");
  const host = path.join(GUEST_ROOT, ...clean.split("/"));
  return fs.existsSync(host);
}

function loadScenario(file) {
  let scenario;
  try {
    scenario = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new CliError(`--scenario 读取失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (scenario === null || typeof scenario !== "object" || !Array.isArray(scenario.events)) {
    throw new CliError("--scenario 需要 { events: [...] }");
  }
  for (const event of scenario.events) {
    if (event === null || typeof event !== "object") throw new CliError("--scenario 事件必须是对象");
    if (event.type !== "key" && event.type !== "text" && event.type !== "wait" && event.type !== "mark") {
      throw new CliError(`--scenario 不支持事件类型 ${JSON.stringify(event.type)}`);
    }
  }
  return scenario;
}

function buildCommand(program, options) {
  const args = [...splitArgs(options.args), ...options.argList];
  let text = [program.guest, ...args.map(quoteGuest)].join(" ");
  if (options.stdin !== null) {
    if (!guestFileExists(options.stdin)) throw new CliError(`--stdin 目标不存在：${options.stdin}`);
    text += ` < ${quoteGuest(options.stdin)}`;
  }
  if (/[\x00-\x1f\x7f]/.test(text)) throw new CliError("命令含控制字符");
  return text;
}

function runZtrace(command, outDir, options, lines) {
  const args = [
    ZTRACE_PATH,
    "--out", outDir,
    "--timeout", String(options.timeoutMs),
    "--key-delay", String(options.keyDelay),
    "--keep-going",
    "--url",
    options.probeMode === "counter"
      ? "http://localhost:5173/?perf=counter"
      : options.probeMode === "off"
        ? "http://localhost:5173/?perf=off"
        : "http://localhost:5173/",
    "--command", command,
  ];
  if (options.scenarioFile) {
    args.push("--scenario", options.scenarioFile);
  }
  if (options.probe) {
    args.push(
      "--eval",
      "(() => { const p = globalThis.ZerOSDebug?.perf; return p ? p.snapshot(8192) : null; })()",
    );
  }
  logLine(lines, `run ztrace command=${JSON.stringify(command)} out=${outDir}`);
  const result = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: Math.max(180000, options.timeoutMs + 180000),
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) throw new Error(`ztrace 启动失败：${result.error.message}`);
  if (result.stdout) logLine(lines, `ztrace stdout: ${String(result.stdout).trim().split(/\r?\n/).slice(-3).join(" | ")}`);
  if (result.stderr) logLine(lines, `ztrace stderr: ${String(result.stderr).trim().split(/\r?\n/).slice(-3).join(" | ")}`);
  logLine(lines, `ztrace exit=${result.status}`);
  const capturePath = path.join(outDir, "capture.json");
  if (!fs.existsSync(capturePath)) {
    throw new Error(`ztrace 没有写出 capture.json；见 ${path.join(outDir, "capture.log")}`);
  }
  return { capturePath, status: result.status };
}

function validCommand(command) {
  if (!command || typeof command !== "object") return "missing command";
  if (typeof command.error === "string" && command.error.length > 0) return command.error;
  if (!command.windows || !Number.isFinite(Number(command.windows.commandMs))) return "no command window";
  const commandMs = Number(command.windows.commandMs);
  if (commandMs <= 1) return `command window too short (${commandMs}ms)`;
  const start = Number(command.windows.commandStartAt);
  const end = Number(command.windows.commandEndAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return "invalid command window ordering";
  if (Number(command.status?.Dropped ?? 0) > 0) return `dropped=${command.status.Dropped}`;
  if (Array.isArray(command.faults) && command.faults.length > 0) return `faults=${command.faults.length}`;
  return null;
}

function probeSnapshotFromCapture(capture) {
  const evals = Array.isArray(capture?.evals) ? capture.evals : [];
  for (let index = evals.length - 1; index >= 0; index -= 1) {
    const item = evals[index];
    if (item?.phase === "final" && item.value !== null && typeof item.value === "object" && Array.isArray(item.value.Entries)) {
      return item.value;
    }
  }
  return null;
}

function resolveBaseline(value, target) {
  if (value === "none") return null;
  if (value === "auto") {
    if (target.guest === "/bin/true") return null;
    return resolveProgram("/bin/true");
  }
  return resolveProgram(value);
}

function makeOutDir(options, program) {
  if (options.out !== null) return options.out;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const name = program.guest.replace(/^\/+/, "").replace(/[/\\]+/g, "-") || "program";
  return path.join(process.cwd(), "ztrace-perf-out", `${name}-${stamp}`);
}

function appendLimitation(list, text) {
  if (!list.includes(text)) list.push(text);
}

/** 启动时间线：全部来自 __zerosBoot 的绝对毫秒，promptAt 由 ztrace 在首提示符时记录。 */
function bootTimeline(capture) {
  const marks = Array.isArray(capture?.boot?.marks) ? capture.boot.marks : [];
  const promptAt = Number(capture?.boot?.promptAt ?? 0);
  const t0 = marks.length > 0 ? Number(marks[0].At ?? 0) : 0;
  const byName = new Map(marks.map((mark) => [String(mark.Name), Number(mark.At)]));
  const at = (name) => (byName.has(name) ? byName.get(name) : null);
  const interval = (a, b) => {
    const x = at(a);
    const y = at(b);
    return x !== null && y !== null ? Number((y - x).toFixed(1)) : null;
  };
  const rel = (value) => (t0 > 0 && Number.isFinite(value) ? Number((value - t0).toFixed(1)) : null);
  return {
    markCount: marks.length,
    pageAt: t0 > 0 ? t0 : null,
    promptAt: promptAt > 0 ? promptAt : null,
    pageToLogoMs: interval("page", "logo"),
    logoToTermUpMs: interval("logo", "term-up") ?? interval("logo", "prompt"),
    pageToTermUpMs: interval("page", "term-up") ?? interval("page", "prompt"),
    termUpToPromptMs: promptAt > 0 && at("term-up") !== null ? Number((promptAt - at("term-up")).toFixed(1)) : null,
    pageToPromptMs: promptAt > 0 && t0 > 0 ? Number((promptAt - t0).toFixed(1)) : null,
    marks: marks.map((mark) => ({ name: String(mark.Name), atMs: rel(Number(mark.At)) })),
  };
}

function bootText(boot) {
  if (boot === null || boot === undefined || !boot.markCount) return "";
  const f = (value) => (value === null || value === undefined ? "?" : `${Number(value).toFixed(1)}ms`);
  return [
    "",
    "启动时间线（页面 __zerosBoot）:",
    `  page -> logo        ${f(boot.pageToLogoMs)}`,
    `  logo -> ready       ${f(boot.logoToTermUpMs)}   (Starting 可见时长；无 term-up 时用 prompt 标记)`,
    `  term-up -> prompt   ${f(boot.termUpToPromptMs)}`,
    `  page -> prompt      ${f(boot.pageToPromptMs)}`,
  ].join("\n");
}

function buildReport({ outDir, capturePath, capture, options, program, debugInfo, analyses, invalid, baseline }) {
  const aggregate = aggregateSamples(analyses, { baseline });
  const verdict = aggregate.findings.find((finding) => finding.level === "candidate") ?? aggregate.findings[0] ?? null;
  const limitations = [];
  if (debugInfo === null) {
    appendLimitation(limitations, "没有 .debug 源行映射；热点只到指令地址。用 --profile deep 生成并校验。");
  } else if (debugInfo.status !== "ok") {
    appendLimitation(limitations, `源行映射不可用：${debugInfo.status}${debugInfo.message ? `：${debugInfo.message}` : ""}`);
  } else if (debugInfo.verified !== true) {
    appendLimitation(limitations, "源行映射未做二进制哈希校验（--map 显式文件）。");
  }
  if (aggregate.quality.sharedCoreRuns > 0) {
    appendLimitation(limitations, "目标核与命令壳共享；Exec 计数包含同核壳/服务，程序执行条数不能精确分割。");
  }
  if (aggregate.quality.exitKnownRuns < aggregate.quality.validRuns) {
    appendLimitation(limitations, "部分样本没有 ProcessExit/TaskExit；退出码未知，完成性只按提示符判断。");
  }
  if (analyses.some((analysis) => analysis.spawn?.replyObserved === false)) {
    appendLimitation(limitations, "部分样本没有观察到 svc 17 的 SvcReply；spawn 时长由 svc 起点到 Install 起点推导。");
  }
  if (options.probe) {
    const probes = analyses.map((analysis) => analysis.probe).filter((probe) => probe !== null);
    if (probes.length === 0) {
      appendLimitation(limitations, "本批样本没有读到 PerfProbe 快照；输入/显示链路未覆盖。");
    } else {
      if (probes.some((probe) => probe.dropped > 0)) appendLimitation(limitations, "部分样本 PerfProbe 有 dropped；输入/显示覆盖不完整。");
      if (probes.some((probe) => probe.counts.pageKey > 0 && probe.counts.hostFrame === 0)) {
        appendLimitation(limitations, "部分样本有输入记录但没有 host frame；输入到显示链路未覆盖。");
      }
    }
  }
  if (aggregate.quality.minTargetSamples < 100) {
    appendLimitation(limitations, "目标核 Insn 采样少于 100 条；短程序热点置信度低。");
  }
  if (aggregate.quality.dropped > 0) appendLimitation(limitations, `trace dropped=${aggregate.quality.dropped}；样本不完整。`);
  if (aggregate.quality.faults > 0) appendLimitation(limitations, `命令窗口 fault=${aggregate.quality.faults}；样本只作结构线索。`);
  appendLimitation(limitations, "trace 始终开启；绝对时间包含观测开销，本版未做开/关对照，不能声称绝对无扰动。");
  appendLimitation(limitations, "memory 批次来自 report 文本，是宿主侧批次总耗时，可能与其他 span 重叠。");
  appendLimitation(limitations, "residual 不是精确 CPU 时间；它是程序窗口减去服务/显示后的残差。");
  appendLimitation(limitations, "所有自动结论最高 E2；E3/E4 需要对照实验和机制解释。");
  return {
    schema: PERF_SCHEMA,
    generatedAt: new Date().toISOString(),
    git: capture ? String(capture.git?.commit ?? "") : "",
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      url: "http://localhost:5173/",
      captureSchema: capture?.schema ?? null,
      debug: capture?.debug ?? null,
      probeMode: options.probeMode,
      keyDelayMs: options.keyDelay,
      timeoutMs: options.timeoutMs,
    },
    program: {
      guest: program.guest,
      host: program.host,
      targetId: program.targetId,
      image: imageBrief(program.image),
      source: program.source,
      map: debugInfo === null ? null : {
        status: debugInfo.status ?? "ok",
        verified: debugInfo.verified === true,
        path: debugInfo.path ?? null,
        hash: debugInfo.hash ?? null,
        debugBytes: debugInfo.debugBytes ?? null,
        zapBytes: debugInfo.zapBytes ?? null,
      },
    },
    capturePath,
    outDir,
    scenario: options.scenario === null ? null : {
      path: options.scenario,
      startDelayMs: options.scenarioStartDelayMs ?? null,
    },
    warmup: options.warmup,
    invalid,
    verdict,
    aggregate,
    boot: bootTimeline(capture),
    probe: aggregate.representative?.probe ?? null,
    findings: aggregate.findings,
    limitations,
    baseline: baseline ?? null,
    runs: analyses,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  if (options.explain) {
    process.stdout.write(`${explain()}\n`);
    return 0;
  }
  const logLines = [];
  let program;
  try {
    program = resolveProgram(options.program);
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error));
  }
  const outDir = makeOutDir(options, program);
  fs.mkdirSync(outDir, { recursive: true });
  const logPath = path.join(outDir, "perf.log");
  const flushLog = () => fs.writeFileSync(logPath, `${logLines.join("\n")}\n`);
  logLine(logLines, `program ${program.guest} host=${program.host}`);
  logLine(logLines, `image ${program.image.kind}/${program.image.mode} bytes=${program.image.bytes} instr=${program.image.instructions}`);
  await preflight(options, logLines);

  let debugInfo = null;
  if (options.map !== null) {
    debugInfo = loadDebugMap(options.map);
    logLine(logLines, `map explicit=${options.map} verified=false`);
  } else if (options.profile === "deep") {
    logLine(logLines, "building verified debug map");
    debugInfo = await buildDebugMap(program);
    logLine(logLines, `map status=${debugInfo.status}${debugInfo.verified ? " verified" : ""}`);
  } else {
    const sidecar = `${program.host}.debug`;
    if (fs.existsSync(sidecar)) {
      debugInfo = loadDebugMap(sidecar);
      logLine(logLines, `map sidecar=${sidecar} verified=false`);
    }
  }

  let scenario = null;
  if (options.scenario !== null) {
    scenario = loadScenario(options.scenario);
    options.scenarioFile = options.scenario;
    options.scenarioStartDelayMs = Number.isFinite(Number(scenario.startDelayMs)) ? Number(scenario.startDelayMs) : 1000;
    logLine(logLines, `scenario ${options.scenario} events=${scenario.events.length} startDelay=${options.scenarioStartDelayMs}ms`);
  }
  const targetCommand = buildCommand(program, options);
  const planned = [];
  for (let index = 0; index < options.warmup; index += 1) planned.push({ role: "warmup", command: targetCommand });
  const baselineProgram = resolveBaseline(options.baseline, program);
  let baselineCount = 0;
  if (baselineProgram !== null) {
    baselineCount = options.profile === "deep" ? Math.max(1, Math.min(options.repeat, 3)) : 1;
    const baselineCommand = buildCommand(baselineProgram, { ...options, args: "", argList: [], stdin: null });
    for (let index = 0; index < baselineCount; index += 1) planned.push({ role: "baseline", command: baselineCommand });
  }
  for (let index = 0; index < options.repeat; index += 1) planned.push({ role: "target", command: targetCommand });
  logLine(logLines, `payload roles=${planned.map((item) => item.role).join(",")}`);
  flushLog();

  const analyses = [];
  const invalid = [];
  const baselineAnalyses = [];
  let firstCapture = null;
  const capturesDir = path.join(outDir, "captures");
  fs.mkdirSync(capturesDir, { recursive: true });
  for (let index = 0; index < planned.length; index += 1) {
    const item = planned[index];
    let lastReason = "unknown";
    let accepted = null;
    for (let attempt = 0; attempt <= options.retry; attempt += 1) {
      const suffix = attempt === 0 ? "" : `-retry${attempt}`;
      const runDir = path.join(capturesDir, `${String(index).padStart(2, "0")}-${item.role}${suffix}`);
      fs.mkdirSync(runDir, { recursive: true });
      let run;
      try {
        run = runZtrace(item.command, runDir, options, logLines);
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error);
        logLine(logLines, `ztrace failed ${index} ${item.role} attempt=${attempt}: ${lastReason}`);
        flushLog();
        continue;
      }
      let capture;
      try {
        capture = JSON.parse(fs.readFileSync(run.capturePath, "utf8"));
      } catch (error) {
        lastReason = `capture.json 读取失败：${error instanceof Error ? error.message : String(error)}`;
        logLine(logLines, `capture failed ${index} ${item.role} attempt=${attempt}`);
        flushLog();
        continue;
      }
      if (firstCapture === null) firstCapture = capture;
      const command = capture.commands?.[0];
      const reason = validCommand(command);
      if (reason !== null) {
        lastReason = reason;
        logLine(logLines, `invalid ${index} ${item.role} attempt=${attempt}: ${reason}`);
        flushLog();
        continue;
      }
      try {
        let analysis;
        if (item.role === "baseline" && baselineProgram !== null) {
          analysis = analyzeCommand(capture, { commandIndex: 0, program: baselineProgram, debugMap: null });
        } else {
          analysis = analyzeCommand(capture, {
            commandIndex: 0,
            program,
            debugMap: debugInfo?.status === "ok" ? debugInfo.debug : null,
            zapProfile: debugInfo?.status === "ok" ? debugInfo.zap : null,
            probe: options.probe ? probeSnapshotFromCapture(capture) : null,
          });
        }
        if (analysis.spawn === null || analysis.install === null || analysis.program.wallMs <= 1 || analysis.exec.total === 0) {
          throw new Error(`没有有效的 spawn/install/program 窗口（spawn=${analysis.spawn !== null}, install=${analysis.install !== null}, program=${analysis.program.wallMs}ms, exec=${analysis.exec.total}）`);
        }
        analysis.capturePath = run.capturePath;
        analysis.runIndex = index;
        analysis.attempt = attempt;
        accepted = { item, analysis };
        break;
      } catch (error) {
        lastReason = error instanceof Error ? error.message : String(error);
        logLine(logLines, `analysis failed ${index} ${item.role} attempt=${attempt}: ${lastReason}`);
      }
      flushLog();
    }
    if (accepted === null) {
      invalid.push({ index, role: item.role, command: item.command, reason: lastReason });
      logLine(logLines, `invalid final ${index} ${item.role}: ${lastReason}`);
      flushLog();
      continue;
    }
    if (accepted.item.role === "target") analyses.push(accepted.analysis);
    else if (accepted.item.role === "baseline") baselineAnalyses.push(accepted.analysis);
    flushLog();
  }
  if (analyses.length === 0) {
    flushLog();
    throw new Error(`没有有效目标样本；invalid=${JSON.stringify(invalid)}`);
  }
  let baseline = null;
  if (baselineAnalyses.length > 0) {
    const median = [...baselineAnalyses].sort((a, b) => a.commandMs - b.commandMs)[Math.floor(baselineAnalyses.length / 2)].commandMs;
    baseline = {
      program: baselineProgram.guest,
      samples: baselineAnalyses.length,
      medianMs: median,
      runs: baselineAnalyses.map((analysis) => ({ commandMs: analysis.commandMs, programMs: analysis.phases.programMs })),
    };
    logLine(logLines, `baseline ${baseline.program} median=${median.toFixed(1)}ms`);
  }
  const report = buildReport({
    outDir,
    capturePath: capturesDir,
    capture: firstCapture,
    options,
    program,
    debugInfo,
    analyses,
    invalid,
    baseline,
  });
  if (options.compare !== null) {
    let base;
    try {
      base = JSON.parse(fs.readFileSync(options.compare, "utf8"));
    } catch (error) {
      throw new Error(`--compare 读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
    report.comparison = compareReports(base, report);
    report.limitations.push("对比来自两次独立会话；changed 只表示超出组内范围，未控制系统性会话漂移，不能单独当作因果。");
    logLine(logLines, `comparison ${report.comparison.base.program} -> ${report.comparison.head.program} verdict=${report.comparison.verdict}`);
  }
  const text = renderText(report) + bootText(report.boot);
  fs.writeFileSync(path.join(outDir, "perf.json"), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, "perf.txt"), `${text}\n`);
  logLine(logLines, `report ok valid=${analyses.length} invalid=${invalid.length}`);
  flushLog();
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${text}\n`);
    process.stdout.write(`\nperf.json: ${path.join(outDir, "perf.json")}\n`);
    process.stdout.write(`perf.txt:  ${path.join(outDir, "perf.txt")}\n`);
  }
  return 0;
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  if (error instanceof PreflightError) {
    process.stderr.write(`ztrace-perf preflight: ${error.message}\n`);
    process.stderr.write("启动 Vite/NAS，并确认 boot/debug 是单个字节 0x01。\n");
    process.exitCode = 2;
    return;
  }
  if (error instanceof CliError) {
    process.stderr.write(`ztrace-perf: ${error.message}\n\n${usage()}\n`);
    process.exitCode = 2;
    return;
  }
  process.stderr.write(`ztrace-perf: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
