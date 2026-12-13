"use strict";

const vscode = require("vscode");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { executable } = require("./compiler");

const ids = ["objective-r-obr", "objective-r-mr", "zap"];
const supported = doc => ids.includes(doc.languageId) && ["file", "untitled"].includes(doc.uri.scheme);
const config = doc => vscode.workspace.getConfiguration("objectiveR", doc?.uri);
const rootOf = doc => vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath || path.dirname(doc.uri.fsPath);
const exclude = "**/{node_modules,.git,.cache,dev,build,build-lib,Dist,work,out,target,Root,.tmp-cx}/**";

function includePaths(root, settings) {
  const explicit = vscode.workspace.isTrusted ? settings.get("includePaths", []) : [];
  const dirs = explicit.map(dir => path.resolve(root, dir));
  if (vscode.workspace.isTrusted && settings.get("compiler.path")) {
    dirs.push(path.join(path.dirname(executable(root, settings.get("compiler.path"))), "lib"));
  }
  return [...new Set(dirs)];
}

class Client {
  constructor(output) {
    this.worker = new Worker(path.join(__dirname, "worker.js"));
    this.pending = new Map();
    this.opened = new Map();
    this.catalogs = new Map();
    this.output = output;
    this.id = 0;
    this.worker.on("message", ({ id, error, data }) => {
      if (error) output.appendLine(error);
      this.pending.get(id)?.(data);
    });
    this.worker.on("error", error => output.appendLine(`语言服务异常：${error.stack || error}`));
    this.worker.on("exit", () => {
      this.stopped = true;
      for (const finish of this.pending.values()) finish();
    });
  }
  post(message) {
    if (!this.stopped) this.worker.postMessage(message);
  }
  open(doc) {
    if (!supported(doc)) return;
    this.opened.set(doc.uri.fsPath, doc.version);
    this.post({ action: "open", file: doc.uri.fsPath, version: doc.version, text: doc.getText() });
  }
  edit(doc, changes) {
    const file = doc.uri.fsPath;
    if (!this.opened.has(file)) return this.open(doc);
    this.opened.set(file, doc.version);
    const point = p => ({ line: p.line, character: p.character });
    this.post({ action: "edit", file, version: doc.version, changes: changes.map(c =>
      ({ start: point(c.range.start), end: point(c.range.end), text: c.text })) });
  }
  close(doc) {
    const file = doc.uri.fsPath;
    this.opened.delete(file);
    this.post({ action: "close", file });
  }
  refresh() {
    this.catalogs.clear();
    this.post({ action: "refresh" });
  }
  catalog(doc) {
    const root = rootOf(doc);
    const active = this.catalogs.get(root);
    if (active) return active;
    const includes = includePaths(root, config(doc));
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    const patterns = folder ? [new vscode.RelativePattern(folder, "**/*.mr")] :
      (doc.uri.scheme === "file" ? [new vscode.RelativePattern(root, "*.mr")] : []);
    for (const dir of includes) {
      if (!folder || path.relative(root, dir).startsWith("..") || path.isAbsolute(path.relative(root, dir))) {
        patterns.push(new vscode.RelativePattern(dir, "**/*.mr"));
      }
    }
    const pending = Promise.all(patterns.map(pattern => vscode.workspace.findFiles(pattern, exclude))).then(groups => {
      if (this.catalogs.get(root) !== pending) return;
      const files = [...new Set(groups.flat().map(uri => uri.fsPath))];
      this.post({ action: "configure", root, files, includes });
      this.output.appendLine(`${root}：登记 ${files.length} 份头文件路径，内容按导入加载。`);
    }).catch(error => {
      if (this.catalogs.get(root) === pending) this.catalogs.delete(root);
      this.output.appendLine(`目录读取失败：${error.message}`);
    });
    this.catalogs.set(root, pending);
    return pending;
  }
  async ask(doc, action, args = {}, token) {
    if (!supported(doc) || this.stopped || token?.isCancellationRequested) return;
    const file = doc.uri.fsPath, version = doc.version;
    if (this.opened.get(file) !== version) this.open(doc);
    if (!["diagnostics", "outline"].includes(action) && doc.languageId !== "zap") await this.catalog(doc);
    if (doc.isClosed || doc.version !== version || token?.isCancellationRequested || this.stopped) return;
    const id = ++this.id;
    return new Promise(resolve => {
      let subscription;
      const finish = data => {
        this.pending.delete(id);
        subscription?.dispose();
        resolve(!doc.isClosed && doc.version === version && !token?.isCancellationRequested ? data : undefined);
      };
      this.pending.set(id, finish);
      subscription = token?.onCancellationRequested(() => { this.post({ action: "cancel", id }); finish(); });
      this.post({ id, file, root: rootOf(doc), version, action, ...args });
    });
  }
  dispose() {
    this.stopped = true;
    for (const finish of this.pending.values()) finish();
    void this.worker.terminate();
  }
}
module.exports = { Client, ids, supported, config, rootOf };
