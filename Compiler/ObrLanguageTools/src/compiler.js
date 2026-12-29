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

// 旧版 obrc 常只发中文错误消息，不能把它猜成首行或名称的第一次出现。
// 只接受当前翻译单元具名、可定位的结果；头文件或链接错误仍完整保留在输出通道。
function parseDiagnostic(stderr, file, lines) {
  const results = [];
  for (const raw of stderr.split(/\r?\n/)) {
    const match = /^(.+?\.(?:obr|mr)):(\d+)(?::(\d+))?:\s*(.*)$/i.exec(raw.trim());
    if (!match) continue;
    const [, origin, row, col, message] = match;
    if (key(path.resolve(path.dirname(file), origin)) !== key(path.resolve(file))) continue;
    const line = Number(row) - 1;
    if (line < 0 || line >= lines.length || !message) continue;
    const text = lines[line];
    const start = col ? Number(col) - 1 : text.length - text.trimStart().length;
    if (start < 0 || start > text.length) continue;
    results.push({ line, start, end: col ? Math.min(start + 1, text.length) : text.length, message });
  }
  return results;
}

async function check({ compiler, file, dirs, signal, snapshot }) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "obr-check-"));
  try {
    let input = file;
    if (snapshot !== undefined) {
      // MinGW 的窄字符 argv 不能可靠表示中文用户目录。由系统设置工作目录，
      // 快照和对象分别只传相对文件名，仍以原文件的父目录为第一条 -I。
      input = "." + path.sep + path.basename(file);
      await fs.writeFile(path.join(temp, input), snapshot, "utf8");
      dirs = [...new Set([path.dirname(file), ...dirs])];
    }
    /* -S 是旧后端的 source-object 模式；语言服务只做前端诊断，不需要 ZBIN 代码生成。 */
    const args = ["--legacy", "-c", "-S", input, ...dirs.flatMap(dir => ["-I", dir]), "-o", "unit.zlo"];
    try {
      await run(compiler, args, {
        cwd: temp, windowsHide: true, timeout: 15000, encoding: "utf8",
        maxBuffer: 1024 * 1024, signal
      });
      return { ok: true, output: "" };
    } catch (error) {
      if (signal.aborted) return undefined;
      const output = (error.stderr || error.stdout || error.message).trim();
      return { ok: false, output: error.killed ? "obrc 超时，已终止。" : output.replaceAll(input, file) };
    }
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

module.exports = { CompilerQueue, check, parseDiagnostic, executable };
