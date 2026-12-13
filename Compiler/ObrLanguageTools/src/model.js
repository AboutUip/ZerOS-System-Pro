"use strict";

const { tokenize } = require("./scan");
const typeHeads = new Set(["class", "struct", "interface", "enum", "union", "namespace"]);
const modifiers = new Set(["public", "private", "export", "async", "static", "const"]);
const nonTypes = new Set(["return", "new", "throw", "break", "continue", "case", "else", "goto", "if", "await",
  "while", "switch", "fallthrough", "import", "assert", "defer", "deRfun", "implements", "in", "for", "catch", "try"]);
const annotations = new Set(["Fails", "Packed", "Callfun", "Overwrite", "Destruct", "Friend"]);

function location(t) {
  return { line: t.line, start: t.start, end: t.end };
}

function documentation(source, t) {
  let row = t.line;
  let preceding = source.lines[row].slice(0, t.start).trimEnd();
  if (!preceding) preceding = source.lines[--row]?.trimEnd() || "";
  const parts = [];
  if (preceding.endsWith("*/")) {
    while (row >= 0) {
      const begin = preceding.lastIndexOf("/*");
      parts.push(begin < 0 ? preceding : preceding.slice(begin + 2));
      if (begin >= 0) break;
      preceding = source.lines[--row] || "";
    }
    parts[0] = parts[0].slice(0, -2);
  } else {
    while (preceding.trimStart().startsWith("//")) {
      parts.push(preceding.trimStart().replace(/^\/\/\/?/, ""));
      preceding = source.lines[--row] || "";
    }
  }
  return parts.reverse().map(s => s.trim().replace(/^\*\s?/, "")).join("\n").trim();
}

function analyze(source) {
  if (source.model) return source.model;
  const { tokens: ts, pairs, starts, issues } = tokenize(source);
  const declarations = [], imports = [], scopes = [], locals = [];
  const byName = new Map(), members = new Map(), declaredAt = new Map();
  const val = i => ts[i]?.value;
  const id = i => ts[i]?.kind === "id";
  const after = i => (pairs.get(i) ?? i) + 1;
  const text = (a, b) => {
    let s = "";
    for (let i = a; i < b; i++) {
      const prev = ts[i - 1], t = ts[i];
      if (i > a && (prev.line !== t.line || prev.end < t.start)) s += " ";
      s += t.value;
    }
    return s;
  };
  function qualified(i) {
    while (val(i + 1) === "::" && id(i + 2)) i += 2;
    return i;
  }
  // 跳过完整类型，而非用第一个逗号或右括号截断函数头。
  function typeEnd(i) {
    if (val(i) === "out" || val(i) === "ref") i++;
    if (val(i) === "volatile") i++;
    if (val(i) === "@" && val(i + 1) === "Fails") i += 2;
    if (!id(i) || nonTypes.has(val(i))) return -1;
    if (val(i) === "fn" && val(i + 1) === "(") {
      const at = after(i + 1);
      return val(at) === ":" ? typeEnd(at + 1) : -1;
    }
    i = qualified(i) + 1;
    if (val(i) === "[") i = after(i);
    if (val(i) === "*") i++;
    return i;
  }
  function add(index, kind, owner, first, end, extra = {}) {
    const t = ts[index];
    const name = t.value;
    const symbol = {
      name, kind, owner, full: owner ? owner + "::" + name : name,
      at: location(t), file: source.file, index, first, end,
      detail: text(first, end), doc: documentation(source, ts[first]),
      private: ts.slice(first, index).some(p => p.value === "private"),
      ...extra
    };
    declaredAt.set(index, symbol);
    if (kind === "variable" || kind === "parameter") locals.push(symbol);
    else {
      declarations.push(symbol);
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(symbol);
      if (!members.has(owner)) members.set(owner, []);
      members.get(owner).push(symbol);
    }
    return symbol;
  }
  function binding(first, i, kind, owner, until, from) {
    const name = typeEnd(i);
    if (name <= i || !id(name)) return undefined;
    let type = text(i, name).replace(/^(?:out|ref)\s+/, "");
    if (val(i) === "var" && val(i + 1) === "[") type = text(i + 2, name - 1);
    const item = add(name, kind, owner, first, name + 1, { type, until, from: from ?? name });
    return item;
  }
  function parameters(l, r, owner, from, until) {
    const params = [];
    for (let i = l + 1; i < r;) {
      const end = typeEnd(i);
      if (end > i && end < r && id(end)) {
        const param = binding(i, i, "parameter", owner, until, from);
        params.push({ name: param.name, type: param.type, detail: param.detail });
        i = end + 1;
      }
      while (i < r && val(i) !== ",") i = pairs.get(i) > i ? after(i) : i + 1;
      i++;
    }
    return params;
  }
  function body(l, r, owner) {
    const blocks = [r];
    for (let i = l + 1; i < r; i++) {
      if (val(i) === "{") { blocks.push(pairs.get(i) ?? r); continue; }
      if (val(i) === "}") { blocks.pop(); continue; }
      if (!["{", ";", "}", "(", ":"].includes(val(i - 1))) continue;
      let j = i;
      while (modifiers.has(val(j))) j++;
      const end = typeEnd(j);
      if (end <= j || !id(end) || !["=", ";", "in", ")"].includes(val(end + 1))) continue;
      let until = blocks.at(-1);
      if (val(i - 1) === "(") {
        if (!["for", "catch"].includes(val(i - 2))) continue;
        const next = after(i - 1);
        if (val(next) === "{") until = pairs.get(next) ?? until;
      }
      binding(i, j, "variable", owner, until);
      i = end;
    }
  }
  function section(begin, limit, owner, parent) {
    for (let i = begin; i < limit;) {
      if (ts[i].kind === "directive" || ts[i].kind === "zap") { i++; continue; }
      const first = i;
      while (modifiers.has(val(i)) || (val(i) === "@" && annotations.has(val(i + 1)))) {
        if (val(i) === "@") {
          i += 2;
          if (val(i) === "(") i = after(i);
        } else i++;
      }
      const head = val(i);
      if (head === "import") {
        const start = ++i;
        while (i < limit && (id(i) || val(i) === "." || val(i) === "*") && ts[i].line === ts[start].line) i++;
        if (i > start) imports.push({ name: text(start, i).replace(/\s/g, ""), start, end: i, at: location(ts[start]) });
        continue;
      }
      if (typeHeads.has(head) && id(i + 1)) {
        const name = i + 1;
        let l = name + 1;
        while (l < limit && !["{", ";", "deRfun"].includes(val(l))) l++;
        const r = pairs.get(l) ?? limit;
        const item = add(name, head, owner, first, l, { until: r });
        let j = name + 1;
        if (val(j) === "[") {
          item.generics = ts.slice(j + 1, pairs.get(j) ?? j).filter((p, k) => !k || val(j + k) === ",").map(p => p.value);
          j = after(j);
        }
        if (val(j) === ":") item.base = val(j + 1);
        if (val(l) === "{") {
          scopes.push({ first: l, end: r, owner: item.full, kind: head });
          section(l + 1, r, item.full, head);
          i = r + 1;
        } else i = l;
        continue;
      }
      if (head === "deRfun" && id(i + 1)) {
        const n = qualified(i + 1);
        let l = n + 1;
        if (val(l) === "[") l = after(l);
        if (val(l) !== "(" || !pairs.has(l)) { i = l; continue; }
        const r = pairs.get(l);
        const result = val(r + 1) === ":" ? r + 2 : r + 1;
        const end = result === r + 1 ? result : Math.max(result, typeEnd(result));
        const until = val(end) === "{" ? pairs.get(end) ?? limit : end;
        const prefix = ts.slice(i + 1, n).map(t => t.value).join("").replace(/::$/, "");
        const path = [owner, prefix].filter(Boolean).join("::");
        const method = parent === "class" || parent === "interface";
        const fn = add(n, method ? "method" : "function", path, first, end, {
          type: text(result, end), until, implementation: val(end) === "{"
        });
        fn.params = parameters(l, r, fn.full, l, until);
        if (fn.implementation) {
          scopes.push({ first: end, end: until, owner: path, kind: method ? "method" : "function" });
          body(end, until, fn.full);
        }
        i = until + 1;
        continue;
      }
      if (parent === "enum" && id(i)) {
        let end = i + 1;
        while (end < limit && val(end) !== ",") end++;
        add(i, "enumMember", owner, first, end, { type: owner });
        i = end + 1;
        continue;
      }
      if (["struct", "class", "union"].includes(parent) || ts.slice(first, i).some(t => t.value === "const")) {
        const kind = ts.slice(first, i).some(t => t.value === "const") ? "constant" : "field";
        const item = binding(first, i, kind, owner);
        if (item) {
          i = item.end;
          while (i < limit && ![";", "deRfun"].includes(val(i))) i = pairs.get(i) > i ? after(i) : i + 1;
          if (kind === "constant") item.detail = text(first, i);
          continue;
        }
      }
      i = pairs.get(i) > i ? after(i) : i + 1;
    }
  }
  section(0, ts.length, "", "");
  const model = { source, ts, pairs, starts, issues, declarations, imports, scopes, locals, byName, members, declaredAt };
  source.model = model;
  return model;
}

module.exports = { analyze, location };
