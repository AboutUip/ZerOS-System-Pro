/**
 * 跑 v1 全命令语料。
 *
 * 用法：
 *   node Compiler/Debugger/Tools/ztrace-corpus.mjs --out ztrace-out/ztrace-corpus
 *
 * 一份语料验证命令能回到提示符，并拒绝「调用未回复、监督核只剩固件」的记录。
 * 不比较标准输出文本。开机后第二条命令和同核再派生见 ztrace-sched-gate.mjs。
 * 采集仍由 ztrace.mjs 完成；本脚本只负责清单覆盖校验、进程级硬超时和结果汇总。
 */
import { runCaptureChild } from "./ztrace-child.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { abandonedSyscall } from "./ztrace-sched-gate.mjs";
import { assertOutput, previewInputs, regularFile } from "./ztrace-preview.mjs";
import { commandCompleted, commandOutcome, currentCapture } from "./ztrace-completion.mjs";
import { REPO_ROOT } from "./ztrace-guest.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_PATH = path.join(SCRIPT_DIR, "ztrace-corpus.json");
const ZTRACE_PATH = path.join(SCRIPT_DIR, "ztrace.mjs");
const BIN_DIR = path.join(REPO_ROOT, "ZerOS-PRO", "Resource", "Bin");
const CORPUS_SCHEMA = "zeros.ztrace.corpus/1";
const RESULT_SCHEMA = "zeros.ztrace.corpus-result/1";

class CliError extends Error {}

function usage() {
  return [
    "ZerOS 全命令语料",
    "",
    "用法：",
    "  node Compiler/Debugger/Tools/ztrace-corpus.mjs [选项]",
    "",
    "选项：",
    "  --out <dir>           输出目录，默认 ./ztrace-corpus",
    "  --timeout <ms>        每条命令的硬超时，默认 45000",
    "  --total-timeout <ms>  整个语料进程的硬超时，默认按条数推算",
    "  --key-delay <ms>      逐键输入的间隔，默认 200；0 使用浏览器文本输入",
    "  --chrome <path>       浏览器可执行文件；省略时由 ztrace 自动查找",
    "  --only <name,...>     只跑指定命令，用于定位；结果会标 incomplete",
    "  --require-exit-codes  把预期退出码纳入 pass/fail；v1 完成基线不加",
    "  --list                只列出语料，不启动浏览器",
    "  --help                显示本说明",
    "  设置绝对路径 ZEROS_GUEST_ROOT 和 ZEROS_FIRMWARE_DIR；两处为只读安装输入。",
    "",
    "输出：capture.json、report.txt、capture.log、corpus-summary.json、corpus-summary.txt",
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
    out: path.resolve(process.cwd(), "ztrace-corpus"),
    timeoutMs: 45000,
    totalTimeoutMs: 0,
    keyDelay: 200,
    chrome: null,
    only: [],
    requireExitCodes: false,
    list: false,
    help: false,
  };
  const valueFlags = new Set(["--out", "--timeout", "--total-timeout", "--key-delay", "--chrome", "--only"]);
  const noValueFlags = new Set(["--require-exit-codes", "--list", "--help"]);
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? "";
    const equal = raw.indexOf("=");
    const flag = equal >= 0 ? raw.slice(0, equal) : raw;
    if (!valueFlags.has(flag) && !noValueFlags.has(flag)) {
      throw new CliError(`未知参数 ${JSON.stringify(raw)}`);
    }
    if (noValueFlags.has(flag)) {
      if (equal >= 0) throw new CliError(`${flag} 不接受值`);
      if (flag === "--require-exit-codes") options.requireExitCodes = true;
      else if (flag === "--list") options.list = true;
      else options.help = true;
      continue;
    }
    let value;
    if (equal >= 0) {
      value = raw.slice(equal + 1);
    } else {
      value = argv[index + 1];
      if (value === undefined) throw new CliError(`${flag} 缺少值`);
      index += 1;
    }
    if (flag === "--out") {
      if (value.length < 1) throw new CliError("--out 不能为空");
      options.out = path.resolve(process.cwd(), value);
    } else if (flag === "--timeout") {
      options.timeoutMs = parseInteger(value, "--timeout", 1);
    } else if (flag === "--total-timeout") {
      options.totalTimeoutMs = parseInteger(value, "--total-timeout", 1);
    } else if (flag === "--key-delay") {
      options.keyDelay = parseInteger(value, "--key-delay", 0);
    } else if (flag === "--chrome") {
      options.chrome = value;
    } else if (flag === "--only") {
      options.only = value.split(",").map((item) => item.trim()).filter((item) => item.length > 0);
    }
  }
  return options;
}

function readCorpus() {
  let corpus;
  try {
    corpus = JSON.parse(fs.readFileSync(CORPUS_PATH, "utf8"));
  } catch (error) {
    throw new CliError(`读取语料失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (corpus?.schema !== CORPUS_SCHEMA) {
    throw new CliError(`语料 schema 不是 ${CORPUS_SCHEMA}`);
  }
  if (!Array.isArray(corpus.commands)) {
    throw new CliError("语料 commands 不是数组");
  }
  const seen = new Set();
  const invocations = new Set();
  for (let index = 0; index < corpus.commands.length; index += 1) {
    const item = corpus.commands[index];
    if (item === null || typeof item !== "object") {
      throw new CliError(`commands[${String(index)}] 不是对象`);
    }
    if (typeof item.name !== "string" || item.name.length < 1) {
      throw new CliError(`commands[${String(index)}].name 缺失`);
    }
    if (typeof item.command !== "string" || item.command.length < 1) {
      throw new CliError(`commands[${String(index)}].command 缺失`);
    }
    if (!Number.isInteger(item.exit) || item.exit < 0 || item.exit > 255) {
      throw new CliError(`Invalid expected guest exit code: ${item.name}`);
    }
    if (seen.has(item.name)) {
      throw new CliError(`语料里重复的命令名 ${JSON.stringify(item.name)}`);
    }
    seen.add(item.name);
    if (invocations.has(item.command)) throw new CliError(`Ambiguous duplicate invocation: ${item.name}`);
    invocations.add(item.command);
  }
  return corpus;
}

function binNames() {
  if (!fs.existsSync(BIN_DIR)) {
    throw new CliError(`找不到命令目录 ${BIN_DIR}`);
  }
  return new Set(
    fs.readdirSync(BIN_DIR)
      .filter((name) => name.endsWith(".obr"))
      .filter((name) => /\bdeRfun\s+main\s*\(/u.test(fs.readFileSync(path.join(BIN_DIR, name), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "")))
      .map((name) => name.slice(0, -4)),
  );
}

function validateCoverage(corpus) {
  const expected = binNames();
  const actual = new Set(corpus.commands.map((item) => item.name));
  const missing = [...expected].filter((name) => !actual.has(name)).sort();
  const extra = [...actual].filter((name) => !expected.has(name)).sort();
  if (missing.length > 0 || extra.length > 0) {
    throw new CliError(`语料与 /bin 不一致；缺少 ${missing.join(", ") || "无"}；多出 ${extra.join(", ") || "无"}`);
  }
}

function selectCorpus(corpus, only) {
  if (only.length < 1) {
    return corpus.commands;
  }
  const wanted = new Set(only);
  const selected = corpus.commands.filter((item) => wanted.has(item.name));
  const unknown = only.filter((name) => !corpus.commands.some((item) => item.name === name));
  if (unknown.length > 0) {
    throw new CliError(`--only 里有未知命令 ${unknown.join(", ")}`);
  }
  return selected;
}

function buildZtraceArgs(options, commands) {
  const args = [
    ZTRACE_PATH,
    "--out", options.out,
    "--fixtures",
    "--timeout", String(options.timeoutMs),
    "--key-delay", String(options.keyDelay),
    "--keep-going",
  ];
  if (options.chrome !== null) {
    args.push("--chrome", options.chrome);
  }
  for (const item of commands) {
    args.push("--command", item.command);
  }
  return args;
}

function runZtrace(options, commands) {
  return runCaptureChild(buildZtraceArgs(options, commands), options.totalTimeoutMs, { stream: true });
}

function readCapture(outDir) {
  const file = path.join(outDir, "capture.json");
  let capture;
  try {
    capture = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new CliError(`读取 capture.json 失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!currentCapture(capture)) throw new CliError("Expected current ZBIN/ZCP3/ZKABI2 debug capture");
  if (!Array.isArray(capture.commands)) {
    throw new CliError("capture.json 的 commands 不是数组");
  }
  return capture;
}

function resultOf(item, record, requireExitCodes, duplicate) {
  if (record === undefined) {
    return {
      name: item.name,
      command: item.command,
      captured: false,
      outcome: "missing",
      completed: false,
      passed: false,
      timeout: false,
      error: "capture 里没有这条命令",
      elapsedMs: 0,
      records: 0,
      stops: 0,
      expectedExit: typeof item.exit === "number" ? item.exit : null,
      exitCode: null,
      exitMatch: false,
    };
  }
  const error = typeof record.error === "string" ? record.error : "";
  const outcome = duplicate ? "duplicate" : commandOutcome(record);
  const timeout = outcome === "timeout";
  const expectedExit = typeof item.exit === "number" ? item.exit : null;
  const exitCode = !duplicate && Number.isInteger(record.exitCode) ? record.exitCode : null;
  const exitMatch = expectedExit !== null && exitCode === expectedExit;
  const abandoned = abandonedSyscall(record);
  const completed = !duplicate && commandCompleted(record);
  const diagnostics = typeof record.report === "string" && record.report.length > 0
    && Array.isArray(record.entries) && record.entries.length > 0 && Array.isArray(record.stops);
  const passed = error.length === 0
    && completed
    && abandoned === null
    && diagnostics
    && (!requireExitCodes || exitMatch);
  const detail = [duplicate ? "duplicate command records" : error || (!completed ? outcome : !diagnostics ? "missing command diagnostics" : ""),
    ...(abandoned ?? []), ...(completed && requireExitCodes && !exitMatch ? ["exit code mismatch"] : [])].filter(Boolean).join("; ");
  return {
    name: item.name,
    command: item.command,
    captured: true,
    outcome,
    completed,
    passed,
    timeout,
    error: detail,
    failureStage: record.failureStage ?? null,
    elapsedMs: Number.isFinite(record.elapsedMs) ? record.elapsedMs : 0,
    records: Array.isArray(record.entries) ? record.entries.length : 0,
    stops: Array.isArray(record.stops) ? record.stops.length : 0,
    completion: completed ? record.completion : null,
    expectedExit,
    exitCode,
    exitMatch,
  };
}

export function buildSummary(corpus, selected, capture, run, options, captureError = null) {
  const planned = new Map(selected.map(item => [item.command, item.name]));
  const byCommand = new Map();
  const duplicates = new Set();
  let unexpected = 0;
  for (const record of capture?.commands ?? []) {
    if (!planned.has(record?.command)) {
      unexpected += 1;
    } else if (byCommand.has(record.command)) {
      duplicates.add(planned.get(record.command));
    } else {
      byCommand.set(record.command, record);
    }
  }
  const results = selected.map((item) => resultOf(item, byCommand.get(item.command), options.requireExitCodes, duplicates.has(item.name)));
  const failed = results.filter((item) => !item.passed);
  const timeouts = results.filter((item) => item.timeout);
  const missing = results.filter(item => !item.captured).map(item => item.name);
  const completed = results.filter(item => item.completed).length;
  const complete = selected.length === corpus.commands.length && completed === selected.length && missing.length === 0
    && duplicates.size === 0 && unexpected === 0 && !run.killed && captureError === null;
  return {
    schema: RESULT_SCHEMA,
    corpusSchema: corpus.schema,
    startedAt: new Date().toISOString(),
    complete,
    expected: corpus.commands.length,
    selected: selected.length,
    captured: byCommand.size,
    completed,
    missing,
    duplicates: [...duplicates],
    unexpected,
    captureError,
    passed: results.length - failed.length,
    failed: failed.length,
    timeouts: timeouts.length,
    processExit: run.code,
    killedByWatchdog: run.killed,
    requireExitCodes: options.requireExitCodes,
    totalTimeoutMs: options.totalTimeoutMs,
    commandTimeoutMs: options.timeoutMs,
    capture: path.join(options.out, "capture.json"),
    results,
  };
}

function writeSummary(options, summary) {
  const jsonPath = path.join(options.out, "corpus-summary.json");
  const textPath = path.join(options.out, "corpus-summary.txt");
  fs.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, { flag: "wx" });
  const lines = [];
  lines.push(`corpus: ${summary.passed}/${summary.selected} passed  captured=${summary.captured}/${summary.expected}  completed=${summary.completed}  missing=${summary.missing.length}  failed=${summary.failed}  timeouts=${summary.timeouts}  complete=${summary.complete}`);
  if (summary.duplicates.length || summary.unexpected) lines.push(`coverage: duplicates=${summary.duplicates.join(",") || "none"} unexpected=${summary.unexpected}`);
  if (summary.captureError) lines.push(`capture: ${summary.captureError}`);
  lines.push(`process: exit=${String(summary.processExit)}  watchdog=${String(summary.killedByWatchdog)}  exitCodes=${summary.requireExitCodes ? "required" : "informational"}  commandTimeout=${String(summary.commandTimeoutMs)}ms  totalTimeout=${String(summary.totalTimeoutMs)}ms`);
  lines.push("");
  for (const item of summary.results) {
    const state = !item.captured ? "MISS" : item.passed ? "ok  " : "FAIL";
    const tail = `  outcome=${item.outcome}` + (item.error.length > 0 ? `  ${item.error}` : "");
    lines.push(`${state} ${item.name.padEnd(10)} ${String(Math.round(item.elapsedMs)).padStart(7)}ms  exit=${item.exitCode === null ? "?" : String(item.exitCode)}/${item.expectedExit === null ? "?" : String(item.expectedExit)}  records=${String(item.records)}  stops=${String(item.stops)}${tail}`);
  }
  lines.push("");
  fs.writeFileSync(textPath, `${lines.join("\n")}\n`, { flag: "wx" });
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`ztrace-corpus: ${error instanceof Error ? error.message : String(error)}\n\n${usage()}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  let corpus;
  let selected;
  try {
    corpus = readCorpus();
    validateCoverage(corpus);
    selected = selectCorpus(corpus, options.only);
  } catch (error) {
    process.stderr.write(`ztrace-corpus: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (options.totalTimeoutMs === 0) {
    options.totalTimeoutMs = options.timeoutMs * selected.length + 120000;
  }
  if (options.list) {
    for (const item of selected) {
      process.stdout.write(`${item.name.padEnd(10)} ${item.command}\n`);
    }
    return 0;
  }
  try {
    const inputs = previewInputs();
    assertOutput(inputs, options.out);
    const absent = selected.filter(item => !regularFile(inputs.source, path.join("bin", item.name)));
    if (absent.length) throw new CliError(`Missing installed corpus programs: ${absent.map(item => item.name).join(", ")}`);
  } catch (error) {
    process.stderr.write(`ztrace-corpus: 无法准备 /temp/test：${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  try {
    fs.mkdirSync(options.out, { recursive: true });
    if (fs.readdirSync(options.out).length > 0) throw new CliError("Use a fresh output directory");
  } catch (error) {
    process.stderr.write(`ztrace-corpus: 无法建立输出目录：${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  let run = { code: null, killed: false };
  let capture = null;
  let captureError = null;
  try {
    run = await runZtrace(options, selected);
    capture = readCapture(options.out);
  } catch (error) {
    captureError = error instanceof Error ? error.message : String(error);
  }
  const summary = buildSummary(corpus, selected, capture, run, options, captureError);
  writeSummary(options, summary);
  return summary.failed === 0 && summary.complete && run.code === 0 && !run.killed ? 0 : 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = await main();
  } catch (error) {
    process.stderr.write(`ztrace-corpus: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
