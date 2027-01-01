"use strict";

// 由 --extensionTestsPath 调用，只对临时测试工作区执行语言提供器命令。
const vscode = require("vscode");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

exports.run = async () => {
  const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
  assert.equal(path.basename(root), "obr-smoke");
  const file = vscode.Uri.file(path.join(root, "sample.obr"));
  const doc = await vscode.workspace.openTextDocument(file);
  assert.equal(doc.languageId, "objective-r-obr");
  const extension = vscode.extensions.getExtension("kitepromiss.objective-r-file-support");
  await extension.activate();
  const ask = (command, row, col) => vscode.commands.executeCommand("vscode.execute" + command + "Provider", file, new vscode.Position(row, col));
  const title = x => typeof x.label === "string" ? x.label : x.label.label;
  const completion = await ask("CompletionItem", 3, 11);
  assert.ok(completion.items.some(x => title(x) === "left"), "Pair.left completion");
  const hover = await ask("Hover", 4, 10);
  assert.ok(hover.some(h => h.contents.some(c => c.value?.includes("测试说明"))), "header documentation");
  const defs = await ask("Definition", 4, 10);
  assert.ok(defs.some(d => path.basename((d.uri ?? d.targetUri).fsPath) === "sample_api.mr"), "definition link");
  const signature = await ask("SignatureHelp", 4, 21);
  assert.ok(signature.signatures.some(s => s.parameters.length === 2), "signature help");
  const outline = await vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", file);
  assert.ok(outline.some(s => s.name === "main"), "outline");
  const header = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, "sample_api.mr")));
  const change = new vscode.WorkspaceEdit();
  change.replace(header.uri, new vscode.Range(0, 18, 0, 22), "other");
  assert.ok(await vscode.workspace.applyEdit(change));
  const after = await ask("CompletionItem", 3, 11);
  assert.ok(after.items.some(x => title(x) === "other"), "unsaved header updated");
  await header.save();
  const broken = new vscode.WorkspaceEdit();
  broken.insert(file, doc.positionAt(doc.getText().length), "\n/*");
  const issue = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { sub.dispose(); reject(new Error("no diagnostic")); }, 5000);
    const sub = vscode.languages.onDidChangeDiagnostics(() => {
      const messages = vscode.languages.getDiagnostics(file);
      if (messages.some(d => d.source === "Obr" && d.message.includes("注释"))) {
        clearTimeout(timer);
        sub.dispose();
        resolve();
      }
    });
  });
  assert.ok(await vscode.workspace.applyEdit(broken));
  await issue;
  const repair = new vscode.WorkspaceEdit();
  repair.insert(file, doc.positionAt(doc.getText().length), "*/");
  await vscode.workspace.applyEdit(repair);
  assert.ok(!vscode.languages.getDiagnostics(file).some(d => d.source === "Obr"), "stale diagnostic cleared");
  await doc.save();
  const preview = await vscode.commands.executeCommand("objectiveR.openZapBinary", vscode.Uri.file(path.join(root, "preview")));
  assert.equal(preview.document.languageId, "zap-binary");
  assert.match(preview.document.getText(), /ZBIN format=1 kind=1\(executable\)/);
  assert.match(preview.document.getText(), /ZCP3 disassembly/);
  assert.match(preview.document.getText(), /debug #\d+ pc=.*preview\.obr/);
  fs.writeFileSync(path.join(root, "passed"), "completion hover definition signature outline unsaved-header diagnostics ZBIN preview");
};
