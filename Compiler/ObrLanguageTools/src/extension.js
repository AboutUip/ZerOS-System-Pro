"use strict";

const vscode = require("vscode");
const path = require("node:path");
const { Client, supported, config, rootOf } = require("./client");
const { registerProviders } = require("./providers");
const { check, CompilerQueue, parseDiagnostic, executable } = require("./compiler");
const { key } = require("./project");

function diagnostics(items, source) {
  return items.map(t => {
    const severity = t.severity === "warning" ? vscode.DiagnosticSeverity.Warning :
      (t.severity === "info" || t.severity === "hint" ? vscode.DiagnosticSeverity.Information : vscode.DiagnosticSeverity.Error);
    const help = t.help !== undefined && t.help !== null
      ? "\n" + (typeof t.help === "string" ? t.help : JSON.stringify(t.help)) : "";
    const entry = new vscode.Diagnostic(new vscode.Range(t.line, t.start, t.line, t.end), t.message + help, severity);
    entry.source = source;
    if (t.code !== undefined && t.code !== null) entry.code = t.code;
    return entry;
  });
}

function activate(context) {
  const output = vscode.window.createOutputChannel("Obr Language Tools");
  const client = new Client(output);
  const local = vscode.languages.createDiagnosticCollection("obr.lexical");
  const compiler = vscode.languages.createDiagnosticCollection("obr.compiler");
  const jobs = new CompilerQueue();
  const timers = new Map();
  const dependencies = new Map();
  const statuses = new Map();
  const status = vscode.languages.createLanguageStatusItem("obr.check", "objective-r-obr");
  status.name = "Obr 编译检查";
  status.command = { command: "objectiveR.showOutput", title: "查看 Obr 日志" };
  function showStatus() {
    const doc = vscode.window.activeTextEditor?.document;
    const state = doc && statuses.get(doc.uri.fsPath);
    status.text = state?.text ?? "Obr";
    status.detail = state?.detail ?? "Obr Language Tools";
    status.busy = state?.busy ?? false;
    status.severity = state?.warning ? vscode.LanguageStatusSeverity.Warning : vscode.LanguageStatusSeverity.Information;
  }
  function update(file, state) {
    if (state) statuses.set(file, state);
    else statuses.delete(file);
    if (vscode.window.activeTextEditor?.document.uri.fsPath === file) showStatus();
  }
  showStatus();
  const workspace = vscode.workspace;
  const source = doc => supported(doc) && doc.languageId !== "zap";
  const log = error => output.appendLine(String(error.stack ?? error));
  let settingsEpoch = 0;
  function reset(doc) {
    const id = doc.uri.fsPath;
    clearTimeout(timers.get(id));
    timers.delete(id);
    local.delete(doc.uri);
    compiler.delete(doc.uri);
    jobs.cancel(id);
    dependencies.delete(id);
    update(id);
  }
  function changedHeader(file) {
    if (!/\.mr$/i.test(file)) return;
    client.post({ action: "invalidate", file });
    for (const [id, files] of dependencies) {
      if (files.includes(key(file))) {
        jobs.cancel(id);
        compiler.delete(vscode.Uri.file(id));
        dependencies.delete(id);
        update(id);
      }
    }
  }
  async function lint(doc, epoch) {
    const issues = await client.ask(doc, "diagnostics");
    if (issues && !doc.isClosed && epoch === settingsEpoch) local.set(doc.uri, diagnostics(issues, "Obr"));
  }
  function schedule(doc, immediate = false) {
    if (!source(doc)) return;
    const cfg = config(doc);
    if (!cfg.get("diagnostics.enable", true) || !cfg.get("diagnostics.structural", true)) return;
    const id = doc.uri.fsPath;
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      void lint(doc, settingsEpoch).catch(log);
    }, immediate ? 0 : cfg.get("diagnostics.delay", 300)));
  }
  function onOpen(doc) {
    if (!supported(doc)) return;
    client.open(doc);
    schedule(doc, true);
    if (source(doc)) void client.catalog(doc);
  }
  function refresh() {
    settingsEpoch++;
    jobs.clear();
    client.refresh();
    compiler.clear();
    local.clear();
    dependencies.clear();
    statuses.clear();
    showStatus();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const doc of workspace.textDocuments) if (source(doc)) {
      void client.catalog(doc);
      schedule(doc, true);
    }
  }
  function compile(doc, manual = false) {
    const cfg = config(doc);
    const file = doc.uri.fsPath, version = doc.version;
    const note = text => {
      output.appendLine(`${file}：${text}`);
      update(file, { text: "Obr: 查看日志", detail: text.split(/\r?\n/)[0], warning: true });
      if (manual) vscode.window.setStatusBarMessage(`Obr: ${text.split(/\r?\n/)[0]}`, 5000);
    };
    if (!cfg.get("diagnostics.enable", true)) return;
    if (!manual && !cfg.get("diagnostics.compiler", true)) return;
    if (!workspace.isTrusted) { if (manual) note("受限模式不运行 obrc"); return; }
    if (doc.languageId !== "objective-r-obr" || doc.uri.scheme !== "file") {
      if (manual) note("已请求结构检查。obrc 仅检查有磁盘路径的 .obr 文件。");
      return;
    }
    if (!manual && /^bad-.*\.obr$/i.test(path.basename(file))) return;
    compiler.delete(doc.uri);
    const binary = executable(rootOf(doc), cfg.get("compiler.path", ""));
    jobs.enqueue(file, async signal => {
      const valid = () => !signal.aborted && !doc.isClosed && (manual || !doc.isDirty) && doc.version === version && workspace.isTrusted;
      if (!valid()) return;
      const info = await client.ask(doc, "compiler");
      if (!valid() || !info) return;
      dependencies.set(file, info.dependencies);
      if (info.missing.length) { note("无法唯一确定模块目录，未运行 obrc：" + info.missing.join(", ")); return; }
      if (workspace.textDocuments.some(d => d !== doc && d.isDirty && info.dependencies.includes(key(d.uri.fsPath)))) {
        note("依赖有未保存修改，已跳过磁盘检查。");
        return;
      }
      update(file, { text: "Obr: 检查中", detail: "obrc lint", busy: true });
      const result = await check({ compiler: binary, file, dirs: info.dirs, signal, snapshot: doc.isDirty ? doc.getText() : undefined });
      if (!result || !valid()) return;
      const items = result.diagnostics ?? parseDiagnostic(result.output, file, doc.getText().split(/\r\n|\r|\n/));
      if (result.ok) {
        if (items.length) compiler.set(doc.uri, diagnostics(items, "obrc"));
        const detail = result.mode === "lint-json" ? "obrc --lint 检查通过。" : "obrc 单文件检查通过，不含链接。";
        update(file, { text: items.length ? `Obr: 通过（${items.length} 个警告）` : "Obr: 通过", detail });
        if (manual) vscode.window.setStatusBarMessage(items.length ? `Obr: obrc 检查通过（${items.length} 个警告）` : "Obr: obrc 检查通过", 4000);
        return;
      }
      const summary = result.mode === "lint-json" && items.length
        ? items.map(t => `${t.line + 1}: ${t.message}${t.code !== undefined ? ` [${t.code}]` : ""}`).join("\n")
        : result.output;
      note(summary);
      if (items.length) compiler.set(doc.uri, diagnostics(items, "obrc"));
      else if (manual) output.show(true);
    }, error => note(error.message));
  }
  const watcher = workspace.createFileSystemWatcher("**/*.mr");
  let reloadTimer;
  const reload = uri => {
    changedHeader(uri.fsPath);
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(refresh, 150);
  };
  context.subscriptions.push(
    output, client, local, compiler, watcher, status,
    vscode.window.onDidChangeActiveTextEditor(showStatus),
    watcher.onDidChange(uri => changedHeader(uri.fsPath)),
    watcher.onDidCreate(reload), watcher.onDidDelete(reload),
    workspace.onDidChangeWorkspaceFolders(refresh),
    workspace.onDidGrantWorkspaceTrust(refresh),
    workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration("objectiveR")) refresh(); }),
    workspace.onDidOpenTextDocument(onOpen),
    workspace.onDidChangeTextDocument(({ document: doc, contentChanges }) => {
      if (!supported(doc) || !contentChanges.length) return;
      reset(doc);
      changedHeader(doc.uri.fsPath);
      client.edit(doc, contentChanges);
      schedule(doc);
    }),
    workspace.onDidSaveTextDocument(doc => {
      if (!source(doc)) return;
      changedHeader(doc.uri.fsPath);
      schedule(doc, true);
      if (doc.languageId === "objective-r-obr") compile(doc);
    }),
    workspace.onDidCloseTextDocument(doc => {
      if (!supported(doc)) return;
      reset(doc);
      changedHeader(doc.uri.fsPath);
      client.close(doc);
    }),
    vscode.commands.registerCommand("objectiveR.reloadModules", refresh),
    vscode.commands.registerCommand("objectiveR.showOutput", () => output.show()),
    vscode.commands.registerCommand("objectiveR.checkCurrentFile", () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (doc && source(doc)) { schedule(doc, true); compile(doc, true); }
    }),
    vscode.commands.registerCommand("objectiveR.openZapBinary", uri => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri;
      if (target) return require("./preview").open(target);
    }),
    { dispose() {
      settingsEpoch++;
      jobs.clear();
      clearTimeout(reloadTimer);
      for (const timer of timers.values()) clearTimeout(timer);
    } }
  );
  registerProviders(context, client);
  for (const doc of workspace.textDocuments) onOpen(doc);
}
module.exports = { activate };
