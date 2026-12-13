"use strict";

const { keywordDocs, words, snippets, directives, intrinsics, typeArgs, builtinMembers, zap } = require("./builtins");
const { analyze, location } = require("./model");
const { key } = require("./project");

function atColumn(model, line, col) {
  let left = model.starts[line], right = model.starts[line + 1];
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (model.ts[mid].start <= col) left = mid + 1;
    else right = mid;
  }
  return left - 1;
}
function regionAt(model, line, col) {
  return model.source.cache[line]?.regions.find(t => col >= t.start && (col < t.end || (col === t.end && t.open)))?.kind;
}
function dedup(symbols) {
  const map = new Map();
  for (const item of symbols) {
    const sig = [item.full ?? item.name, item.kind, ...(item.params || []).map(p => p.detail.replace(/\s+\w+$/, ""))].join("#");
    if (!map.has(sig)) map.set(sig, item);
    else if (!map.get(sig).doc && item.doc) map.set(sig, { ...map.get(sig), doc: item.doc });
  }
  return [...map.values()];
}
function pathBefore(ts, i) {
  const parts = [];
  while (i >= 0 && ts[i].kind === "id") {
    parts.unshift(ts[i].value);
    if (ts[i - 1]?.value !== "::") break;
    i -= 2;
  }
  return parts.join("::");
}
function scopesAt(model, index) {
  return model.scopes.filter(s => s.first <= index && s.end >= index);
}
function localSymbols(model, index) {
  const visible = new Map();
  for (const sym of model.locals) {
    if (sym.from > index) break;
    if (sym.until >= index) visible.set(sym.name, sym);
  }
  return visible;
}
function spec(type) {
  return (type || "").replace(/^volatile\s+/, "").replace(/\s+/g, "").replace(/\*$/, "");
}
function specialize(member, generic, args) {
  if (!generic?.length || !args.length) return member;
  const replace = s => s?.replace(/\b\w+\b/g, part => args[generic.indexOf(part)] || part);
  return { ...member, type: replace(member.type), detail: replace(member.detail),
    params: member.params?.map(p => ({ ...p, detail: replace(p.detail), type: replace(p.type) })) };
}

// 参数类型只用于候选排序，绝不据此报错。复杂表达式若不能证明类型就保留原顺序。
function orderCalls(lookup, items, open, stop) {
  if (items.length < 2 || lookup.ts[open]?.value !== "(") return items;
  const ts = lookup.ts;
  const args = [];
  let first = open + 1;
  for (let i = first; i <= stop; i++) {
    if (i === stop || ts[i]?.value === ",") {
      const start = ts[first]?.value === "-" ? first + 1 : first;
      if (start < i) {
        const single = i === start + 1;
        const type = single && /^(?:true|false)$/.test(ts[start].value) ? "boolean" :
          single ? lookup.typeAt(start) : "";
        args.push(spec(type));
      } else if (i < stop) args.push("");
      first = i + 1;
    } else if (lookup.model.pairs.get(i) > i) i = lookup.model.pairs.get(i);
  }
  const complete = lookup.model.pairs.get(open) === stop;
  const score = s => {
    if (!s.params) return 0;
    let points = complete && s.params.length === args.length ? 20 : 0;
    if (s.params.length < args.length) points -= 100;
    args.forEach((type, i) => {
      if (!type) return;
      if (type === spec(s.params[i]?.type)) points += 3;
      else if (type === "int" && s.params[i]?.type === "long") points += 1;
    });
    return points;
  };
  return [...items].sort((a, b) => score(b) - score(a));
}
class Lookup {
  constructor(context, index) {
    this.context = context;
    this.model = context.model;
    this.ts = this.model.ts;
    this.index = index;
    this.models = [this.model, ...context.headers];
    this.scopes = scopesAt(this.model, index);
    this.owners = [...new Set(this.scopes.map(s => s.owner).reverse().concat(""))];
    this.locals = localSymbols(this.model, index);
  }
  accessible(m, item) { return !item.private || (m === this.model && (!item.owner || this.owners.includes(item.owner))); }
  owned(owner) {
    const result = [];
    for (const m of this.models) {
      for (const item of m.members.get(owner) || []) if (this.accessible(m, item)) result.push(item);
    }
    return result;
  }
  named(name, owner) {
    const result = [];
    for (const m of this.models) {
      for (const item of m.byName.get(name) || []) {
        if (item.owner === owner && this.accessible(m, item)) result.push(item);
      }
    }
    return result;
  }
  bare(name) {
    if (this.locals.has(name)) return [this.locals.get(name)];
    for (const owner of this.owners) {
      const candidates = this.named(name, owner);
      if (candidates.length) return candidates;
    }
    return intrinsics.filter(item => item.name === name);
  }
  members(type, seen = new Set()) {
    const clean = spec(type);
    if (!clean || seen.has(clean)) return [];
    seen.add(clean);
    const builtin = builtinMembers(clean);
    if (builtin) return builtin;
    const head = clean.split("[")[0];
    const split = head.split("::");
    const last = split.pop();
    const decl = (split.length ? this.named(last, split.join("::")) : this.bare(last))
      .find(s => ["struct", "union", "class", "interface", "enum"].includes(s.kind));
    const args = clean.includes("[") ? typeArgs(clean) : [];
    const fields = this.owned(decl?.full ?? head).map(item => specialize(item, decl?.generics, args));
    if (decl?.base) fields.push(...this.members(decl.base, seen));
    return fields;
  }
  // 消费左侧的真实词法标记和配对表，支持 a.items[i].field、make().field 与集合返回值。
  typeAt(i, depth = 0) {
    if (depth > 40 || i < 0) return "";
    const t = this.ts[i];
    if (t.value === "this") return this.owners[0];
    if (t.kind === "literal") return t.value.startsWith("'") ? "char" : "string";
    if (t.kind === "number") {
      if (/[Ll]$/.test(t.value)) return "long";
      if (!/^0x/i.test(t.value) && /[.DF]/.test(t.value)) return t.value.endsWith("D") ? "double" : "float";
      return Number(t.value) > 2147483647 ? "long" : "int";
    }
    if (t.value === ")" || t.value === "]") {
      const open = this.model.pairs.get(i);
      if (open == null) return "";
      if (t.value === ")") {
        const callee = this.ts[open - 1]?.value === "]" ? (this.model.pairs.get(open - 1) ?? open) - 1 : open - 1;
        return this.typeAt(callee, depth + 1);
      }
      const container = spec(this.typeAt(open - 1, depth + 1));
      if (container === "string") return "char";
      if (container.includes("[")) return typeArgs(container).at(-1);
      return "";
    }
    const item = this.resolve(i, depth + 1)[0];
    return item?.type || item?.full || "";
  }
  resolve(i, depth = 0) {
    if (i < 0 || depth > 40 || !this.ts[i]) return [];
    const here = this.model.declaredAt.get(i);
    if (here) return [here];
    const name = this.ts[i].value;
    const sep = this.ts[i - 1]?.value;
    if (sep === ".") {
      // 上一行正在补写的末尾点号不能吞掉下一条语句。合法的跨行链仍优先按成员解析。
      const fields = this.members(this.typeAt(i - 2, depth)).filter(s => s.name === name);
      if (fields.length || this.ts[i - 1].line === this.ts[i].line) return fields;
    }
    if (sep === "::") return this.named(name, pathBefore(this.ts, i - 2));
    if (name === "this") return this.bare(this.owners[0].split("::").at(-1));
    return this.bare(name);
  }
}

const zapItems = Object.entries(zap).map(([name, detail]) => ({ name, kind: /^r\d/.test(name) ? "variable" : "keyword", detail }));
function querySymbols(context, line, col) {
  const m = context.model;
  const index = atColumn(m, line, col);
  const t = m.ts[index];
  if (!t || t.line !== line || col > t.end) return [];
  if (t.kind === "zap") return zapItems.filter(s => s.name === t.value);
  if (t.kind === "directive") {
    const name = t.value.split(/\s/)[0];
    const doc = { "#DYN": "允许未链接的导入由动态库提供。", "#VERSION": "设置源文件的 Obr 语言版本，1 或 2。", "#LINK": "限定允许跨文件调用的来源文件。路径从 / 开始。" }[name];
    return doc ? [{ name, kind: "keyword", doc, detail: t.value }] : [];
  }
  if (t.kind !== "id") return [];
  const imp = m.imports.find(s => s.start <= index && index < s.end);
  if (imp) return context.catalog.expand(imp.name).flatMap(name => {
    const file = context.modules.get(name);
    if (!file) return [];
    const header = context.headers.find(h => h.source.file === file);
    return [{ name, file, kind: "module", at: { line: 0, start: 0, end: 0 }, detail: `import ${name};`,
      doc: `${header?.declarations.filter(d => !d.private && d.kind === "function").length ?? 0} 个函数声明` }];
  });
  const lookup = new Lookup(context, index);
  const items = lookup.resolve(index);
  if (items.length) {
    const stop = m.pairs.get(index + 1);
    return orderCalls(lookup, dedup(items), index + 1, stop ?? index + 1);
  }
  if (Object.hasOwn(keywordDocs, t.value)) return [{ name: t.value, kind: "keyword", detail: t.value, doc: keywordDocs[t.value] }];
  return [];
}

function importList(catalog, prefix) {
  const start = prefix.lastIndexOf(".") + 1;
  const parent = prefix.slice(0, start);
  const names = new Set();
  for (const name of catalog.names) {
    if (name.startsWith(parent) && name.length > start) names.add(name.slice(start));
  }
  if (/^obr\.\w+\.$/.test(parent) && names.size) names.add("*");
  return [...names].map(name => ({ name, detail: `import ${parent}${name};`, kind: "module" }));
}
function completions(context, line, col) {
  const m = context.model;
  const area = regionAt(m, line, Math.max(0, col - 1));
  const before = m.source.lines[line]?.slice(0, col) ?? "";
  if (area === "zap" || (/\.zap$/i.test(m.source.file) && !area)) return zapItems;
  if (area) return [];
  const imp = /^\s*import\s+([\w.]*)$/.exec(before);
  if (imp) return importList(context.catalog, imp[1]);
  const special = /([#@])\w*$/.exec(before);
  if (special) return Object.entries(directives[special[1]]).map(([name, snippet]) =>
    ({ name, snippet, kind: "keyword", doc: keywordDocs[name], detail: special[1] + name }));
  const idx = atColumn(m, line, Math.max(0, col - 1));
  const t = m.ts[idx];
  const typing = t?.kind === "id" && t.line === line && col > t.start && col <= t.end;
  const i = typing ? idx - 1 : idx;
  // 光标位于右花括号之后即已离开内部作用域，不能沿用上一个标记的可见局部变量。
  const lookup = new Lookup(context, Math.max(0, typing ? idx : idx + 1));
  const sep = m.ts[i]?.line === line ? m.ts[i].value : undefined;
  if (sep === ".") return dedup(lookup.members(lookup.typeAt(i - 1)));
  if (sep === "::") {
    const owner = pathBefore(m.ts, i - 1);
    const result = lookup.owned(owner);
    if (owner === "obr") {
      for (const module of context.catalog.names) {
        if (!/^obr\.\w+\.\w+$/.test(module)) continue;
        const name = module.split(".").at(-1);
        if (!result.some(s => s.name === name)) result.push({ name, full: `obr::${name}`, kind: "namespace", detail: `import ${module};` });
      }
    }
    return dedup(result);
  }
  const result = [...lookup.locals.values()];
  for (const owner of lookup.owners) {
    for (const s of lookup.owned(owner)) if (!lookup.locals.has(s.name)) result.push(s);
  }
  result.push(...intrinsics);
  for (const name of words) {
    let snippet = snippets[name];
    if (name === "deRfun" && /\.mr$/i.test(m.source.file)) snippet = "deRfun ${1:name}(${2}): ${3:void};";
    result.push({ name, snippet, kind: "keyword", doc: keywordDocs[name] });
  }
  return dedup(result);
}

function signatures(context, line, col) {
  const m = context.model;
  const pos = atColumn(m, line, col - 1);
  let parameter = 0;
  for (let i = pos; i >= 0; i--) {
    const t = m.ts[i];
    if (t.kind === "zap" || t.value === ";" || t.value === "{") break;
    if (m.pairs.get(i) < i) { i = m.pairs.get(i); continue; }
    if (t.value === ",") parameter++;
    if (t.value !== "(") continue;
    let callee = i - 1;
    if (m.ts[callee]?.value === "]") callee = (m.pairs.get(callee) ?? callee) - 1;
    const lookup = new Lookup(context, pos);
    const all = orderCalls(lookup, dedup(lookup.resolve(callee).filter(s => s.params)), i, pos + 1);
    if (!all.length) return undefined;
    const active = all.findIndex(s => s.params.length > parameter);
    return { all, active: Math.max(0, active), parameter };
  }
}

function outline(model) {
  return model.declarations.map(s => ({
    name: s.name, kind: s.kind, detail: s.detail, owner: s.owner, full: s.full, at: s.at,
    last: location(model.ts[Math.min(s.until ?? s.end - 1, model.ts.length - 1)] || model.ts[s.index])
  }));
}
function semantic(context, from, to) {
  const model = context.model;
  const result = [];
  let lookup;
  for (let i = model.starts[from] ?? 0; i < (model.starts[to + 1] ?? model.ts.length); i++) {
    const t = model.ts[i];
    if (t.kind !== "id" || words.has(t.value)) continue;
    const declared = model.declaredAt.get(i);
    if (!lookup || lookup.row !== t.line || declared) {
      lookup = new Lookup(context, i);
      lookup.row = t.line;
    }
    const s = declared || lookup.resolve(i)[0];
    if (s) result.push([t.line, t.start, t.end - t.start, s.kind, !!declared]);
  }
  return result;
}
async function request(project, message) {
  const { file, root, action, line, col, end } = message;
  if (action === "outline" || action === "diagnostics") {
    const current = analyze(project.open.get(key(file)));
    return action === "outline" ? outline(current) : current.issues;
  }
  const context = await project.context(file, root);
  const model = context.model;
  switch (action) {
    case "compiler": return { dirs: context.dirs, missing: context.missing, dependencies: [...context.dependencies] };
    case "tokens": return semantic(context, line, end);
    case "signature": return signatures(context, line, col);
    case "hover": case "definition": return querySymbols(context, line, col);
    case "implementation": return project.implementations(querySymbols(context, line, col));
    case "complete": {
      const items = completions(context, line, col);
      // 只在显式限定的标准库名下尝试尚未导入的模块，不扫描工作区 .obr。
      const match = /\bobr::(\w+)::\w*$/.exec(model.source.lines[line]?.slice(0, col));
      if (!match || items.length || regionAt(model, line, col)) return items;
      const candidates = [...context.catalog.names].filter(name => name.startsWith("obr.") && name.endsWith("." + match[1]));
      for (const name of candidates) {
        const target = context.catalog.resolve(file, name);
        if (!target || context.dependencies.has(key(target.file))) continue;
        const header = await project.header(target.file);
        for (const item of header?.members.get("obr::" + match[1]) || []) {
          if (!item.private) items.push({ ...item, autoImport: name, insertLine: importLine(model) });
        }
      }
      return dedup(items);
    }
  }
}
function importLine(model) {
  const last = model.imports.at(-1);
  if (last) return (model.ts[last.end]?.line ?? last.at.line) + 1;
  return model.ts.find(t => t.kind !== "directive")?.line ?? 0;
}

module.exports = { request, querySymbols, signatures, completions, Lookup, atColumn };
