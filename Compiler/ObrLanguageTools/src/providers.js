"use strict";

const vscode = require("vscode");
const { ids, config } = require("./client");
const kinds = {
  namespace: "Module", module: "Module", function: "Function", method: "Method",
  constructor: "Constructor", variable: "Variable", parameter: "Variable",
  typeParameter: "TypeParameter", typeAlias: "TypeParameter",
  field: "Field", constant: "Constant", struct: "Struct", union: "Struct",
  enum: "Enum", enumMember: "EnumMember", class: "Class", interface: "Interface",
  keyword: "Keyword"
};
const rank = { parameter: 0, variable: 0, typeParameter: 0, field: 1, method: 1, function: 2, typeAlias: 2, keyword: 5 };
const args = p => ({ line: p.line, col: p.character });
const range = p => new vscode.Range(p.line, p.start, p.line, p.end);

// 来自源文件的注释只追加为纯文本，不让 Markdown 链接或 HTML 在工作区中执行。
function describe(item, full = true) {
  const md = new vscode.MarkdownString();
  md.isTrusted = false;
  md.supportHtml = false;
  if (full && item.detail) md.appendCodeblock(item.detail, "objective-r-obr");
  if (item.doc) md.appendText(item.doc);
  if (item.file) {
    const where = item.at ? `:${item.at.line + 1}` : "";
    md.appendMarkdown("\n\n");
    md.appendText([item.owner, vscode.workspace.asRelativePath(item.file) + where].filter(Boolean).join(" · "));
  } else if (item.owner) {
    md.appendMarkdown("\n\n");
    md.appendText(item.owner);
  }
  return md;
}
function completion(item, doc, pos) {
  const label = item.params ? { label: item.name, detail: "(" + item.params.map(p => p.detail).join(", ") + ")", description: item.type } : item.name;
  const entry = new vscode.CompletionItem(label, vscode.CompletionItemKind[kinds[item.kind]] ?? vscode.CompletionItemKind.Text);
  entry.detail = item.autoImport ? `自动导入 ${item.autoImport}` : item.detail;
  entry.sortText = `${item.autoImport ? 6 : rank[item.kind] ?? 3}_${item.name}`;
  // 列表滚到具体候选时才生成 Markdown 与相对路径，避免每键格式化整个 API。
  if (item.doc || item.file) entry.obrSymbol = item;
  if (item.snippet) entry.insertText = new vscode.SnippetString(item.snippet);
  else if (item.params && !/^\s*[(\[]/.test(doc.lineAt(pos.line).text.slice(pos.character))) {
    const snippet = new vscode.SnippetString().appendText(item.name + "(");
    item.params.forEach((p, i) => {
      if (i) snippet.appendText(", ");
      snippet.appendPlaceholder(p.name);
    });
    entry.insertText = snippet.appendText(")").appendTabstop(0);
    if (item.params.length) entry.command = { command: "editor.action.triggerParameterHints", title: "参数提示" };
  }
  if (item.autoImport && item.insertLine <= pos.line) {
    const eol = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    entry.additionalTextEdits = [vscode.TextEdit.insert(new vscode.Position(item.insertLine, 0), `import ${item.autoImport};${eol}`)];
  }
  return entry;
}

function registerProviders(context, client) {
  const api = vscode.languages;
  const selector = ids.flatMap(language => ["file", "untitled"].map(scheme => ({ language, scheme })));
  const tokenTypes = Object.keys(kinds).filter(k => k !== "module");
  const semanticType = k => k === "field" ? "property" :
    (k === "union" || k === "typeAlias") ? "type" : k === "constructor" ? "method" : k;
  const legend = new vscode.SemanticTokensLegend(tokenTypes.map(semanticType), ["declaration"]);
  const navigate = action => async (doc, pos, token) => {
    const items = await client.ask(doc, action, args(pos), token);
    return items?.filter(s => s.file && s.at).map(s => new vscode.Location(
      s.file === doc.uri.fsPath ? doc.uri : vscode.Uri.file(s.file), range(s.at)));
  };
  context.subscriptions.push(
    api.registerCompletionItemProvider(selector, {
      async provideCompletionItems(doc, pos, token, trigger) {
        if (!config(doc).get("completion.enable", true)) return;
        if (trigger.triggerCharacter === " " && !/^\s*import\s+$/.test(doc.lineAt(pos.line).text.slice(0, pos.character))) return;
        if (trigger.triggerCharacter === ":" && !doc.lineAt(pos.line).text.slice(0, pos.character).endsWith("::")) return;
        const items = await client.ask(doc, "complete", args(pos), token);
        return items?.map(item => completion(item, doc, pos));
      },
      resolveCompletionItem(item) {
        if (item.obrSymbol) item.documentation = describe(item.obrSymbol, false);
        return item;
      }
    }, ".", ":", "@", "#", " "),
    api.registerHoverProvider(selector, {
      async provideHover(doc, pos, token) {
        const items = await client.ask(doc, "hover", args(pos), token);
        if (!items?.length) return;
        const word = doc.getWordRangeAtPosition(pos, /[a-zA-Z_][a-zA-Z_0-9]*/);
        return new vscode.Hover(items.map(s => describe(s)), word);
      }
    }),
    api.registerDefinitionProvider(selector, { provideDefinition: navigate("definition") }),
    api.registerImplementationProvider(selector, { provideImplementation: navigate("implementation") }),
    api.registerSignatureHelpProvider(selector, {
      async provideSignatureHelp(doc, pos, token) {
        const item = await client.ask(doc, "signature", args(pos), token);
        if (!item) return;
        const result = new vscode.SignatureHelp();
        result.signatures = item.all.map(s => {
          const sig = new vscode.SignatureInformation(s.detail, describe(s, false));
          sig.parameters = s.params.map(p => new vscode.ParameterInformation(p.detail));
          return sig;
        });
        result.activeParameter = item.parameter;
        result.activeSignature = item.active;
        return result;
      }
    }, "(", ","),
    api.registerDocumentSymbolProvider(selector, {
      async provideDocumentSymbols(doc, token) {
        const symbols = await client.ask(doc, "outline", {}, token);
        if (!symbols) return;
        const groups = new Map(), roots = [];
        for (const s of symbols) {
          const at = range(s.at);
          const symbol = new vscode.DocumentSymbol(s.name, s.detail, vscode.SymbolKind[kinds[s.kind]] ?? vscode.SymbolKind.Variable,
            at.union(range(s.last)), at);
          const parent = groups.get(s.owner);
          if (parent?.range.contains(at)) parent.children.push(symbol);
          else roots.push(symbol);
          groups.set(s.full, symbol);
        }
        return roots;
      }
    }),
    api.registerDocumentRangeSemanticTokensProvider(selector, {
      async provideDocumentRangeSemanticTokens(doc, visible, token) {
        if (!config(doc).get("semanticHighlighting.enable", true) || doc.languageId === "zap") return;
        const data = await client.ask(doc, "tokens", { line: visible.start.line, end: visible.end.line }, token);
        if (!data) return;
        const builder = new vscode.SemanticTokensBuilder(legend);
        for (const [row, start, length, type, decl] of data) {
          const index = tokenTypes.indexOf(type);
          if (index >= 0) builder.push(row, start, length, index, decl ? 1 : 0);
        }
        return builder.build();
      }
    }, legend)
  );
}
module.exports = { registerProviders };
