"use strict";

// 列始终是 UTF-16 偏移，与 VS Code 的 Position 对齐。行缓存只保存行内位置，
// 插入换行不会迫使后面每一个标记平移或重新分词。
const identifier = /[A-Za-z_][A-Za-z_0-9]*/y;
// 与 Lexer.cpp 的字面量口径对齐：十六进制/十进制、科学计数法、
// U/L/UL/LU/ULL 无符号与长整数后缀，以及 F32/LD 浮点后缀。
const numeric = /(?:0[xX][0-9a-fA-F]+(?:[uU][lL]{0,2}|[lL][uU]?)?|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:(?:[fF]32|[lL][dD]|[fFdD])|(?:[uU][lL]{0,2}|[lL][uU]?))?)/y;
const zapToken = /[A-Za-z_][\w.]*|0x[\da-f]+|\d+|[^\s]/gi;
const closing = new Map([["(", ")"], ["[", "]"], ["{", "}"]]);
const ends = new Set(closing.values());

function lexLine(text, input) {
  const tokens = [];
  const regions = [];
  let state = input;
  let i = 0;
  function emit(start, kind, end = i) {
    tokens.push({ value: text.slice(start, end), start, end, kind });
  }
  function mark(start, kind, open = false) {
    regions.push({ start, end: i, kind, open });
  }
  while (i < text.length) {
    const start = i;
    const c = text[i];
    if (state === "zapStart") {
      if (/\s/.test(c)) { i++; continue; }
      state = "";
      if (c === "{") { state = "zap"; i++; continue; }
    }
    if (state === "zap" || state === "asm") {
      if (state === "zap" && text.slice(i).trim() === "}") {
        state = "";
        break;
      }
      zapToken.lastIndex = i;
      let item;
      while ((item = zapToken.exec(text))) {
        if (item[0] === ";" || text.startsWith("//", item.index)) {
          regions.push({ start: item.index, end: text.length, kind: "comment", open: true });
          break;
        }
        emit(item.index, "zap", zapToken.lastIndex);
      }
      i = text.length;
      mark(start, "zap", true);
      break;
    }
    if (state === "comment" || (!state && text.startsWith("/*", i))) {
      const next = text.indexOf("*/", i + (state ? 0 : 2));
      i = next < 0 ? text.length : next + 2;
      state = next < 0 ? "comment" : "";
      mark(start, "comment", next < 0);
      continue;
    }
    if (state === '"' || c === '"' || c === "'") {
      const quote = state || c;
      if (!state) i++;
      let closed = false;
      while (i < text.length) {
        const ch = text[i++];
        if (ch === quote) { closed = true; break; }
        if (ch === "\\" && i < text.length) i++;
      }
      state = !closed && quote === '"' ? quote : "";
      mark(start, quote === '"' ? "string" : "char", !closed);
      emit(start, "literal");
      continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    if (text.startsWith("//", i)) {
      i = text.length;
      mark(start, "comment", true);
      break;
    }
    // #LINK 的斜杠路径是原样文本，不能按除法、注释或括号解析。
    if (c === "#") {
      i = text.length;
      emit(start, "directive");
      break;
    }
    identifier.lastIndex = numeric.lastIndex = i;
    if (identifier.test(text)) {
      i = identifier.lastIndex;
      emit(start, "id");
      if (tokens.at(-1).value === "__zap__") state = "zapStart";
    } else if (numeric.test(text)) {
      i = numeric.lastIndex;
      emit(start, "number");
    } else {
      i += text.startsWith("::", i) ? 2 : 1;
      emit(start, "punct");
    }
  }
  return { text, input, state, tokens, regions };
}

class Source {
  constructor(file, text, version = 0) {
    this.file = file;
    this.lines = text.split(/\r\n|\n|\r/);
    this.cache = [];
    this.firstDirty = 0;
    this.lastDirty = this.lines.length - 1;
    this.version = version;
  }

  // 一次编辑的所有 range 都相对于同一旧快照。从后往前替换，保留未触及的行对象。
  edit(changes, version) {
    const ordered = [...changes].sort((a, b) => b.start.line - a.start.line || b.start.character - a.start.character);
    for (const { start, end, text } of ordered) {
      const from = start.line;
      const take = end.line - from + 1;
      const value = this.lines[from].slice(0, start.character) + text + this.lines[end.line].slice(end.character);
      const rows = value.split(/\r\n|\n|\r/);
      if (take === 1 && rows.length === 1) {
        this.lines[from] = value;
      } else {
        this.lines = this.lines.slice(0, from).concat(rows, this.lines.slice(end.line + 1));
        this.cache = this.cache.slice(0, from).concat(new Array(rows.length), this.cache.slice(end.line + 1));
      }
      this.firstDirty = Math.min(this.firstDirty, from);
      this.lastDirty = Math.max(from + rows.length - 1, this.lastDirty + rows.length - take);
    }
    this.version = version;
    this.model = undefined;
  }

  scan() {
    let state = this.firstDirty ? this.cache[this.firstDirty - 1]?.state : (/\.zap$/i.test(this.file) ? "asm" : "");
    let scanned = 0;
    for (let row = this.firstDirty; row < this.lines.length; row++) {
      const old = this.cache[row];
      const text = this.lines[row];
      if (old && old.input === state && old.text === text) {
        if (row > this.lastDirty) break;
        state = old.state;
        continue;
      }
      const line = lexLine(text, state);
      this.cache[row] = line;
      state = line.state;
      scanned++;
    }
    this.firstDirty = this.lines.length;
    this.lastDirty = -1;
    this.lastScanCount = scanned;
    return this.cache;
  }
}

// 只有能定位到词法事实的错误才画线。没有把某个调用解析出来不代表它非法。
function tokenize(source) {
  const lines = source.scan();
  const tokens = [];
  const starts = [];
  const stack = [];
  const pairs = new Map();
  const issues = [];
  let opened;
  let mismatch = false;
  function issue(line, start, end, message) {
    issues.push({ line, start, end, message });
  }
  for (let row = 0; row < lines.length; row++) {
    const line = lines[row];
    starts.push(tokens.length);
    if (line.state && line.state !== "asm" && line.state !== "zapStart" &&
        (line.state !== line.input || (line.state !== "zap" && line.regions.length > 1))) {
      const region = line.regions.at(-1);
      opened = { row, col: line.state === "zap" ? Math.max(0, line.text.indexOf("{", line.text.lastIndexOf("__zap__"))) : region?.start ?? 0 };
    }
    for (const r of line.regions) {
      if (r.kind === "char" && r.open) issue(row, r.start, r.end, "字符字面量没有结束");
    }
    for (const t of line.tokens) {
      const index = tokens.length;
      t.line = row;
      tokens.push(t);
      if (t.kind === "directive") {
        if (/^#VERSION\b/.test(t.value) && !/^#VERSION\s+[12]\s*$/.test(t.value)) {
          issue(row, t.start, t.end, "#VERSION 只接受 1 或 2");
        } else if (/^#DYN\b/.test(t.value) && !/^#DYN\s*$/.test(t.value)) {
          issue(row, t.start, t.end, "#DYN 不接受参数");
        }
      }
      if (t.kind !== "punct") continue;
      if (closing.has(t.value)) stack.push(index);
      else if (ends.has(t.value)) {
        const left = stack.at(-1);
        if (left === undefined || closing.get(tokens[left].value) !== t.value) {
          if (!mismatch) issue(row, t.start, t.end, `没有与 ${t.value} 配对的左括号`);
          mismatch = true;
        } else {
          stack.pop();
          pairs.set(left, index);
          pairs.set(index, left);
        }
      }
    }
  }
  starts.push(tokens.length);
  const state = lines.at(-1)?.state;
  if (opened && state && state !== "asm" && state !== "zapStart") {
    issue(opened.row, opened.col, opened.col + 1, state === "comment" ? "块注释没有结束" : state === "zap" ? "__zap__ 块没有结束" : "字符串没有结束");
  } else if (stack.length && !mismatch) {
    const t = tokens[stack.at(-1)];
    issue(t.line, t.start, t.end, `缺少 ${closing.get(t.value)}`);
  }
  return { tokens, starts, pairs, issues };
}

module.exports = { Source, tokenize };
