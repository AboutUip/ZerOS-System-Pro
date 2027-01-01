"use strict";

const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { promisify } = require("node:util");
const run = promisify(execFile);
const { key } = require("./project");

function executable(root, configured) {
  return configured ? path.resolve(root, configured) :
    path.join(root, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
}

function normalized(file) {
  return key(path.normalize(String(file))).replace(/\\/g, "/").replace(/\/+/g, "/");
}
function sameFile(origin, file, aliases = []) {
  if (typeof origin !== "string" || !origin.trim()) return false;
  const raw = origin.trim().replace(/^file:\/\//i, "");
  const target = key(path.resolve(file));
  const targetNorm = normalized(path.resolve(file));
  const rawNorm = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!rawNorm) return false;
  if (path.isAbsolute(raw) && key(path.resolve(raw)) === target) return true;
  if (diffPath(path.resolve(path.dirname(file), rawNorm), target)) return true;
  for (const alias of aliases) {
    if (!alias) continue;
    const aliasAbs = path.resolve(alias);
    if (diffPath(path.resolve(path.dirname(file), rawNorm), aliasAbs)) return true;
    if (diffPath(path.resolve(path.dirname(aliasAbs), rawNorm), aliasAbs)) return true;
    if (path.isAbsolute(raw) && key(path.resolve(raw)) === key(aliasAbs)) return true;
  }
  const lowerRaw = normalized(rawNorm);
  const lowerTarget = targetNorm;
  if (lowerRaw === lowerTarget || lowerTarget.endsWith("/" + lowerRaw)) return true;
  return false;
}
function diffPath(left, right) {
  return key(path.resolve(left)) === key(path.resolve(right));
}

function jsonPayload(input) {
  if (input && typeof input === "object") {
    if (Array.isArray(input)) return input;
    if (Array.isArray(input.diagnostics)) return input.diagnostics;
    return null;
  }
  if (typeof input !== "string") return null;
  const text = input.replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  const attempt = value => {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.diagnostics)) return parsed.diagnostics;
    } catch { /* 不是 JSON，继续尝试外层截取 */ }
    return null;
  };
  const direct = attempt(text);
  if (direct) return direct;
  // 容忍编译器在 JSON 前后附带一两行日志；只截取包含 diagnostics 的对象。
  const marker = text.indexOf('"diagnostics"');
  if (marker < 0) return null;
  const start = text.lastIndexOf("{", marker);
  if (start < 0) return null;
  let end = text.lastIndexOf("}");
  while (end > start) {
    const parsed = attempt(text.slice(start, end + 1));
    if (parsed) return parsed;
    end = text.lastIndexOf("}", end - 1);
  }
  return null;
}

// 只将当前翻译单元内有可靠位置的 lint JSON 映射为编辑器诊断。
function parseJsonDiagnostics(input, file, lines, options = {}) {
  const diagnostics = jsonPayload(input);
  if (diagnostics === null) return null;
  const aliases = options.aliases || [];
  const results = [];
  for (const raw of diagnostics) {
    if (!raw || typeof raw !== "object") continue;
    const origin = raw.file ?? raw.filename ?? raw.path ?? raw.source;
    if (!sameFile(origin, file, aliases)) continue;
    const lineNumber = Number(raw.line ?? raw.lineNumber);
    if (!Number.isInteger(lineNumber) || lineNumber < 1 || lineNumber > lines.length) continue;
    const text = lines[lineNumber - 1] ?? "";
    const columnValue = raw.column ?? raw.col ?? raw.startColumn;
    const hasColumn = columnValue !== undefined && columnValue !== null && columnValue !== "";
    let start;
    if (hasColumn) {
      const column = Number(columnValue);
      if (!Number.isInteger(column) || column < 1) continue;
      start = column - 1;
    } else {
      start = text.length - text.trimStart().length;
    }
    if (start < 0 || start > text.length) continue;
    const message = typeof raw.message === "string" ? raw.message.trim() : String(raw.message ?? "").trim();
    if (!message) continue;
    const sevValue = typeof raw.severity === "string" ? raw.severity.trim().toLowerCase() : "";
    const severity = sevValue === "warn" ? "warning" : (sevValue || "error");
    const item = {
      line: lineNumber - 1, start,
      end: hasColumn ? Math.min(start + 1, text.length) : text.length,
      message, severity
    };
    if (raw.code !== undefined && raw.code !== null) item.code = raw.code;
    if (raw.help !== undefined && raw.help !== null) item.help = raw.help;
    if (raw.stage !== undefined && raw.stage !== null) item.stage = raw.stage;
    results.push(item);
  }
  return results;
}

function quoteCmd(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}
function compilerInvocation(compiler, args) {
  if (/\.(?:[cm]?js)$/i.test(compiler)) return { command: process.execPath, args: [compiler, ...args] };
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(compiler)) {
    // cmd.exe /s 会剥掉最外层引号；windowsVerbatimArguments 避免 Node 再按 C 运行库规则转义。
    const commandLine = `"${quoteCmd(compiler)} ${args.map(quoteCmd).join(" ")}"`;
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", commandLine],
      windowsVerbatimArguments: true
    };
  }
  return { command: compiler, args };
}
async function invoke(compiler, args, options) {
  const invocation = compilerInvocation(compiler, args);
  const runOptions = invocation.windowsVerbatimArguments
    ? { ...options, windowsVerbatimArguments: true } : options;
  try {
    const result = await run(invocation.command, invocation.args, runOptions);
    return { code: 0, stdout: result.stdout || "", stderr: result.stderr || "" };
  } catch (error) {
    if (options.signal?.aborted) return undefined;
    return {
      code: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout || "",
      stderr: error.stderr || "",
      killed: !!error.killed,
      message: error.message || ""
    };
  }
}

async function check({ compiler, file, dirs = [], signal, snapshot }) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "obr-check-"));
  try {
    let input = file;
    let lines;
    if (snapshot !== undefined) {
      // MinGW 的窄字符 argv 不能可靠表示中文用户目录。由系统设置工作目录，
      // 快照只传相对文件名，仍以原文件的父目录为第一条 -I。
      input = "." + path.sep + path.basename(file);
      await fs.writeFile(path.join(temp, input), snapshot, "utf8");
      dirs = [...new Set([path.dirname(file), ...dirs])];
      lines = snapshot.split(/\r\n|\r|\n/);
    } else {
      const text = await fs.readFile(file, "utf8").catch(() => "");
      lines = text.split(/\r\n|\r|\n/);
    }
    const aliases = [path.resolve(temp, input), path.resolve(temp, path.basename(file))];
    const options = {
      cwd: temp, windowsHide: true, timeout: 15000, encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024, signal
    };
    const lintArgs = ["--lint", "--diagnostic-format=json", input, ...dirs.flatMap(dir => ["-I", dir])];
    const lint = await invoke(compiler, lintArgs, options);
    if (signal?.aborted || !lint) return undefined;
    if (lint.killed) return { ok: false, output: "obrc 超时，已终止。", diagnostics: [], mode: "lint-json" };
    let json = parseJsonDiagnostics(lint.stdout, file, lines, { aliases });
    if (json === null) json = parseJsonDiagnostics(lint.stderr, file, lines, { aliases });
    const raw = [lint.stdout, lint.stderr].filter(Boolean).join("\n").trim();
    const output = raw.replaceAll(input, file);
    if (json !== null) {
      const hasError = json.some(item => item.severity === "error" || !["warning", "info", "hint"].includes(item.severity));
      const ok = lint.code === 0 && !hasError;
      const fallbackOutput = output || json.map(item => `${file}:${item.line + 1}: ${item.message}`).join("\n");
      return { ok, output: ok ? "" : fallbackOutput, diagnostics: json, mode: "lint-json", exitCode: lint.code };
    }
    const detail = output || lint.message;
    return {
      ok: false, diagnostics: [], mode: "lint-json", exitCode: lint.code,
      output: `obrc 未返回有效的 lint JSON。${detail ? `\n${detail}` : ""}`
    };
  } finally {
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 });
  }
}

// 保存风暴期间同一文件只保留最新请求。每次最多一个 obrc，避免批量保存抢占所有 CPU。
class CompilerQueue {
  constructor() {
    this.pending = new Map();
    this.active = undefined;
  }
  cancel(file) {
    this.pending.delete(file);
    if (this.active?.file === file) this.active.controller.abort();
  }
  clear() {
    this.pending.clear();
    this.active?.controller.abort();
  }
  enqueue(file, job, report) {
    this.cancel(file);
    this.pending.set(file, { job, report });
    void this.drain();
  }
  async drain() {
    if (this.active) return;
    while (this.pending.size) {
      const [file, { job, report }] = this.pending.entries().next().value;
      this.pending.delete(file);
      const controller = new AbortController();
      this.active = { file, controller };
      try { await job(controller.signal); }
      catch (error) { if (!controller.signal.aborted) report(error); }
      finally { this.active = undefined; }
    }
  }
}

module.exports = { CompilerQueue, check, parseJsonDiagnostics, executable };
