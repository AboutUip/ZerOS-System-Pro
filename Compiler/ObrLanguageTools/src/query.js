"use strict";

const {
  keywordDocs, words, snippets, directives, intrinsics, typeArgs,
  builtinMembers, staticMembers, builtinNamespaces, zap
} = require("./builtins");
const { analyze, location, readTypeAt, formatTokens } = require("./model");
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
    if ((sym.from ?? sym.index) > index) break;
    if (sym.until >= index) visible.set(sym.name, sym);
  }
  return visible;
}
const nonCallable = new Set([
  "return", "if", "else", "while", "for", "switch", "case", "default", "catch", "new", "throw",
  "assert", "defer", "in", "using", "namespace", "class", "struct", "union", "enum", "interface",
  "implements", "public", "private", "static", "const", "var", "out", "ref", "async", "await",
  "export", "goto", "break", "continue", "fallthrough", "panic", "try", "lambda", "fn", "closure"
]);

function canonicalType(type) {
  return (type || "").trim().replace(/\s+/g, " ")
    .replace(/\s*([\[\](),:*])\s*/g, "$1")
    .replace(/\s*::\s*/g, "::");
}
function spec(type) {
  return canonicalType(type).replace(/^(?:(?:const|volatile)\s+)+/, "").replace(/\*+$/, "");
}
function specialize(member, generic, args) {
  if (!generic?.length || !args.length) return member;
  const replace = s => s?.replace(/\b\w+\b/g, part => args[generic.indexOf(part)] || part);
  return { ...member, type: replace(member.type), detail: replace(member.detail),
    params: member.params?.map(p => ({ ...p, detail: replace(p.detail), type: replace(p.type) })) };
}
function numberType(value) {
  const upper = value.toUpperCase();
  if (upper.endsWith("F32")) return "float32";
  if (upper.endsWith("LD")) return "long double";
  if (upper.endsWith("ULL") || upper.endsWith("UL") || upper.endsWith("LU")) return "ulong";
  if (upper.endsWith("U")) return "uint";
  if (upper.endsWith("L")) return "long";
  if (upper.endsWith("D")) return "double";
  if (upper.endsWith("F")) return "float";
  if (upper.includes(".") || /[Ee]/.test(upper.slice(upper.startsWith("0X") ? 2 : 0))) {
    // 科学计数法的 E 只在十进制出现，十六进制可能包含 E 数字。
    if (!upper.startsWith("0X")) return "float";
  }
  let valueBig;
  try {
    valueBig = BigInt(value.replace(/[uUlL]+$/, ""));
  } catch {
    return "int";
  }
  if (valueBig <= 2147483647n) return "int";
  if (valueBig <= 9223372036854775807n) return "long";
  return "ulong";
}
function typeArgsText(text) {
  return typeArgs(canonicalType(text));
}
function tupleLiteralTypes(lookup, open, close) {
  const ts = lookup.ts;
  const parts = [];
  let start = open + 1;
  for (let i = open + 1; i <= close; i++) {
    if (i === close || ts[i].value === ",") {
      if (i > start) {
        const last = i - 1;
        parts.push(lookup.typeAt(last) || "unknown");
      }
      start = i + 1;
    } else if (lookup.model.pairs.get(i) > i) i = lookup.model.pairs.get(i);
  }
  return parts.length >= 2 ? `tuple[${parts.join(", ")}]` : "";
}
function callableReturnType(type) {
  const clean = canonicalType(type);
  if (!/^(?:@Fails\s+)?(?:fn|closure)\(/.test(clean)) return clean;
  const open = clean.indexOf("(");
  let depth = 0, close = -1;
  for (let i = open; i < clean.length; i++) {
    if (clean[i] === "(") depth++;
    else if (clean[i] === ")") { depth--; if (!depth) { close = i; break; } }
  }
  if (close < 0 || clean[close + 1] !== ":") return clean;
  return clean.slice(close + 2);
}
function paramsFromCallableType(type) {
  const clean = canonicalType(type);
  if (!/^(?:@Fails\s+)?(?:fn|closure)\(/.test(clean)) return null;
  const open = clean.indexOf("(");
  let depth = 0, close = -1;
  for (let i = open; i < clean.length; i++) {
    if (clean[i] === "(" || clean[i] === "[") depth++;
    else if (clean[i] === ")" || clean[i] === "]") {
      depth--;
      if (!depth && clean[i] === ")") { close = i; break; }
    }
  }
  if (close < 0 || clean[close + 1] !== ":") return null;
  const body = clean.slice(open + 1, close).trim();
  if (!body) return [];
  const parts = [];
  let start = 0, level = 0;
  for (let i = 0; i <= body.length; i++) {
    if (i === body.length || (body[i] === "," && level === 0)) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    } else if ("([".includes(body[i])) level++;
    else if (")]".includes(body[i])) level--;
  }
  return parts.filter(Boolean).map((detail, index) => {
    const mode = /^(out|ref)\s+/.exec(detail);
    const type = detail.replace(/^(?:out|ref)\s+/, "");
    return { detail, type, name: `arg${index + 1}`, ...(mode ? { mode: mode[1] } : {}) };
  });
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
      else if (type === "int" && spec(s.params[i]?.type) === "long") points += 1;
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
    this.usings = this.model.usings.filter(s => s.scopeFirst <= index && s.scopeEnd >= index);
  }
  accessible(m, item) { return !item.private || (m === this.model && (!item.owner || this.owners.includes(item.owner))); }
  namedIn(m, name, owner) {
    return (m.byName.get(name) || []).filter(item => item.owner === owner && this.accessible(m, item));
  }
  owned(owner) {
    const result = [];
    for (const m of this.models) {
      for (const item of m.members.get(owner) || []) if (this.accessible(m, item)) result.push(item);
    }
    return result;
  }
  named(name, owner) {
    const result = [];
    for (const m of this.models) result.push(...this.namedIn(m, name, owner));
    return result;
  }
  usingCandidates(name) {
    const result = [];
    for (const using of this.usings) {
      if (using.kind === "single" && using.name === name) {
        const parts = using.target.split("::");
        const short = parts.pop();
        const owner = parts.join("::");
        result.push(...this.named(short, owner));
      }
    }
    for (const using of this.usings) {
      if (using.kind !== "namespace") continue;
      result.push(...this.named(name, using.target));
      // 目标命名空间是用户声明时也允许继续按全限定名查找。
    }
    return result;
  }
  bare(name) {
    if (this.locals.has(name)) return [this.enrich(this.locals.get(name))];
    for (const owner of this.owners) {
      if (!owner) continue;
      const candidates = this.named(name, owner);
      if (candidates.length) return candidates;
    }
    const own = this.namedIn(this.model, name, "");
    if (own.length) return own;
    const using = this.usingCandidates(name);
    if (using.length) return using;
    for (const m of this.models.slice(1)) {
      const candidates = this.namedIn(m, name, "");
      if (candidates.length) return candidates;
    }
    return intrinsics.filter(item => item.name === name);
  }
  findAlias(name) {
    if (!/^[A-Za-z_]\w*(?:::\w+)*$/.test(name)) return undefined;
    const parts = name.split("::");
    const short = parts.pop();
    if (parts.length) {
      const found = this.named(short, parts.join("::")).find(s => s.kind === "typeAlias");
      if (found) return found;
    } else {
      for (const owner of this.owners) {
        if (!owner) continue;
        const found = this.named(short, owner).find(s => s.kind === "typeAlias");
        if (found) return found;
      }
      const own = this.namedIn(this.model, short, "").find(s => s.kind === "typeAlias");
      if (own) return own;
      for (const using of this.usings) {
        if (using.kind === "single" && using.name === short) {
          const p = using.target.split("::");
          const n = p.pop();
          const found = this.named(n, p.join("::")).find(s => s.kind === "typeAlias");
          if (found) return found;
        }
        if (using.kind === "namespace") {
          const found = this.named(short, using.target).find(s => s.kind === "typeAlias");
          if (found) return found;
        }
      }
      for (const m of this.models.slice(1)) {
        const found = this.namedIn(m, short, "").find(s => s.kind === "typeAlias");
        if (found) return found;
      }
    }
    return undefined;
  }
  resolveAliasType(type, seen = new Set()) {
    const clean = canonicalType(type);
    if (!clean || seen.has(clean)) return clean;
    seen.add(clean);
    const alias = this.findAlias(clean);
    if (alias?.aliasTarget) return this.resolveAliasType(alias.aliasTarget, seen);
    return clean;
  }
  members(type, seen = new Set()) {
    let clean = canonicalType(type);
    if (!clean || seen.has(clean)) return [];
    const bracket = clean.indexOf("[");
    if (bracket > 0) {
      const baseAlias = this.findAlias(clean.slice(0, bracket));
      if (baseAlias?.aliasTarget) {
        const target = this.resolveAliasType(baseAlias.aliasTarget);
        const combined = target.includes("[") ? target : target + clean.slice(bracket);
        if (combined !== clean) {
          seen.add(clean);
          return this.members(combined, seen);
        }
      }
    }
    const alias = this.findAlias(clean);
    if (alias?.aliasTarget) {
      seen.add(clean);
      return this.members(alias.aliasTarget, seen);
    }
    // 成员访问支持指向结构体的指针：Pair* / const Pair*。
    clean = clean.replace(/^(?:(?:const|volatile)\s+)+/, "").replace(/\*+$/, "");
    if (!clean || seen.has(clean)) return [];
    seen.add(clean);
    const builtin = builtinMembers(clean);
    if (builtin) return builtin.map(item => ({ ...item, owner: item.owner ?? clean }));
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
  firstArgType(openIndex, closeIndex, depth = 0) {
    let end = -1;
    for (let j = openIndex + 1; j < closeIndex; j++) {
      if (this.ts[j].value === ",") break;
      if (this.model.pairs.get(j) > j) j = this.model.pairs.get(j);
      end = j + 1;
    }
    return end > openIndex + 1 ? this.typeAt(end - 1, depth + 1) : "";
  }
  typeExprEndingAt(endIndex) {
    const ts = this.ts, pairs = this.model.pairs;
    let i = endIndex;
    if (i < 0) return null;
    if (ts[i]?.value === "]") {
      const open = pairs.get(i);
      if (open == null || open <= 0) return null;
      const baseIdx = open - 1;
      if (ts[baseIdx]?.kind !== "id") return null;
      let start = baseIdx;
      while (start >= 2 && ts[start - 1]?.value === "::" && ts[start - 2]?.kind === "id") start -= 2;
      const base = ts[baseIdx].value;
      return {
        start, baseIdx, base, bracketOpen: open, bracketClose: i,
        text: formatTokens(ts, start, i + 1),
        hasArgs: true
      };
    }
    if (ts[i]?.kind === "id") {
      let start = i;
      while (start >= 2 && ts[start - 1]?.value === "::" && ts[start - 2]?.kind === "id") start -= 2;
      return {
        start, baseIdx: i, base: ts[i].value,
        text: formatTokens(ts, start, i + 1).replace(/\s/g, ""),
        hasArgs: false
      };
    }
    return null;
  }
  // 返回 :: 左侧的命名空间或参数化类型文本；sepIndex 是 :: token 的下标。
  qualifierBefore(sepIndex) {
    if (sepIndex <= 0) return "";
    const ts = this.ts, pairs = this.model.pairs;
    let i = sepIndex - 1;
    if (ts[i]?.value === "]") {
      const open = pairs.get(i);
      if (open == null || open <= 0) return "";
      const baseIdx = open - 1;
      if (ts[baseIdx]?.kind !== "id") return "";
      let start = baseIdx;
      while (start >= 2 && ts[start - 1]?.value === "::" && ts[start - 2]?.kind === "id") start -= 2;
      return formatTokens(ts, start, i + 1);
    }
    if (ts[i]?.kind === "id") {
      let start = i;
      while (start >= 2 && ts[start - 1]?.value === "::" && ts[start - 2]?.kind === "id") start -= 2;
      return formatTokens(ts, start, i + 1).replace(/\s/g, "");
    }
    return "";
  }
  staticFor(typeText) {
    const resolved = this.resolveAliasType(typeText);
    const statics = staticMembers(resolved);
    return statics;
  }
  resolveQualified(ownerText, name, depth) {
    if (!ownerText) return [];
    const statics = this.staticFor(ownerText);
    if (statics) {
      const hit = statics.filter(s => s.name === name);
      if (hit.length) return hit;
    }
    const resolved = this.resolveAliasType(ownerText);
    const owners = [...new Set([canonicalType(ownerText), canonicalType(resolved)])];
    for (const owner of owners) {
      if (!owner) continue;
      if (builtinNamespaces[owner]) {
        const found = builtinNamespaces[owner].filter(s => s.name === name);
        if (found.length) return found;
      }
      const direct = this.named(name, owner);
      if (direct.length) return direct;
    }
    return [];
  }
  resolve(i, depth = 0) {
    if (i < 0 || depth > 40 || !this.ts[i]) return [];
    const here = this.model.declaredAt.get(i);
    if (here) return [this.enrich(here)];
    const name = this.ts[i].value;
    const sep = this.ts[i - 1]?.value;
    if (sep === ".") {
      const fields = this.members(this.typeAt(i - 2, depth)).filter(s => s.name === name);
      if (fields.length || this.ts[i - 1].line === this.ts[i].line) return fields;
    }
    if (sep === "::") {
      const ownerText = this.qualifierBefore(i - 1);
      const found = this.resolveQualified(ownerText, name, depth);
      if (found.length) return found;
      return [];
    }
    if (name === "this") return this.bare(this.owners[0].split("::").at(-1));
    const result = this.bare(name);
    if (result.length) return result;
    if (this.ts[i + 1]?.value === "::" && builtinNamespaces[name]) {
      return [{
        name, kind: "namespace", full: name, detail: `namespace ${name}`,
        doc: name === "memory"
          ? "内存指令声明命名空间（ZerOS-PRO/Hardware/Memory/memory.mr 与 lib/obr/sys/oct.mr、atomic.mr 提供的 memory::* 接口）。"
          : `命名空间 ${name}`
      }];
    }
    return [];
  }
  // 消费左侧的真实词法标记和配对表，支持 a.items[i].field、make().field 与集合返回值。
  typeAt(i, depth = 0) {
    if (depth > 40 || i < 0) return "";
    const ts = this.ts;
    const t = ts[i];
    if (!t) return "";
    if (t.value === "this") return this.owners[0] || "";
    if (t.value === "true" || t.value === "false") return "boolean";
    if (t.value === "null") return "null";
    if (t.kind === "literal") return t.value.startsWith("'") ? "char" : "string";
    if (t.kind === "number") return numberType(t.value);
    if (t.value === "[") return "";
    if (t.value === ")") {
      const open = this.model.pairs.get(i);
      if (open == null) return "";
      const before = ts[open - 1];
      const callable = open > 0 && before &&
        ((before.kind === "id" && !nonCallable.has(before.value)) || before.value === "]" || before.value === ")");
      if (callable) {
        const expr = this.typeExprEndingAt(open - 1);
        if (expr) {
          const base = expr.base;
          if (["complex", "fixed", "vector", "span", "array", "Option", "Result", "tuple"].includes(base) &&
              expr.hasArgs && !this.resolve(expr.baseIdx, depth + 1).some(s => s.kind === "function" || s.kind === "method")) {
            return canonicalType(expr.text);
          }
          if (!expr.hasArgs && base === "complex") {
            const component = this.firstArgType(open, i, depth);
            if (component) return `complex[${component}]`;
          }
          const callee = expr.baseIdx;
          const found = this.resolve(callee, depth + 1);
          const item = found[0];
          if (item) {
            let type = item.type || item.full || "";
            const explicitArgs = expr.hasArgs
              ? typeArgsText(formatTokens(ts, expr.bracketOpen, expr.bracketClose + 1)) : [];
            if (base === "none" && explicitArgs.length) {
              type = `Option[${explicitArgs[0]}]`;
            } else if ((base === "ok" || base === "err") && explicitArgs.length >= 2) {
              type = `Result[${explicitArgs[0]},${explicitArgs[1]}]`;
            } else if (base === "some") {
              const valueType = this.firstArgType(open, i, depth);
              const elem = explicitArgs[0] || (valueType && valueType !== "unknown" ? valueType : "");
              if (elem) type = `Option[${elem}]`;
            } else if (item.generics?.length && expr.hasArgs) {
              if (explicitArgs.length) type = specialize({ type }, item.generics, explicitArgs).type;
            }
            return callableReturnType(type);
          }
        } else if (before?.value === ")") {
          const inner = this.model.pairs.get(open - 1);
          if (inner != null) return callableReturnType(this.typeAt(open - 1, depth + 1));
        }
        const fallback = this.typeAt(open - 1, depth + 1);
        return callableReturnType(fallback);
      }
      const tupleType = tupleLiteralTypes(this, open, i);
      if (tupleType) return tupleType;
      const meta = readTypeAt(ts, this.model.pairs, open + 1, i);
      if (meta && meta.end === i) return meta.text;
      return this.typeAt(i - 1, depth + 1);
    }
    if (t.value === "]") {
      const open = this.model.pairs.get(i);
      if (open == null) return "";
      const raw = this.resolveAliasType(this.typeAt(open - 1, depth + 1));
      if (!raw) return "";
      const base = raw.split("[")[0];
      if (base === "tuple") {
        const indexTokens = ts.slice(open + 1, i);
        if (indexTokens.length === 1 && indexTokens[0].kind === "number") {
          const index = Number(indexTokens[0].value);
          if (Number.isInteger(index) && index >= 0) return typeArgs(raw)[index] || "";
        }
        return "";
      }
      if (raw === "string") return "char";
      if (base === "map") return typeArgs(raw)[1] || "";
      if (["array", "list", "span", "set", "vector"].includes(base)) return typeArgs(raw)[0] || "";
      const pointer = raw.replace(/^(?:(?:const|volatile)\s+)+/, "").replace(/^(.*?)\*+$/, "$1").trim();
      if (pointer && pointer !== raw && !raw.includes("[")) return pointer;
      return "";
    }
    const item = this.resolve(i, depth + 1)[0];
    if (!item) {
      if (t.kind === "id" && /^(?:@Fails\s+)?(?:fn|closure)\(/.test(t.value)) return "";
      return "";
    }
    return this.enrich(item).type || item.full || "";
  }
  enrich(item) {
    if (!item?.destructured || item.type) return item;
    const cache = this._enriched ??= new Map();
    if (cache.has(item)) return cache.get(item);
    cache.set(item, item);
    let type = "";
    try {
      const base = this.resolveAliasType(this.typeAt(item.tupleEnd, 1));
      if (base && base.split("[")[0] === "tuple") type = typeArgs(base)[item.tupleIndex] || "";
    } catch { /* 容错：无法推断时保留未标注变量 */ }
    const result = type ? { ...item, type, detail: `${type} ${item.name}` } : item;
    cache.set(item, result);
    return result;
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
  const using = m.usings.find(s => s.start <= index && index < s.end);
  if (using) {
    return [{
      name: t.value, kind: "namespace", file: context.model.source.file, at: location(m.ts[index]),
      detail: `using ${using.kind === "namespace" ? "namespace " : ""}${using.target};`,
      doc: using.kind === "namespace"
        ? `using namespace 把 ${using.target} 的名字加入当前作用域。`
        : `using 引入 ${using.target}；编译期解析，不改变目标的全限定名。`
    }];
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
  if (sep === ".") return dedup(lookup.members(lookup.typeAt(i - 1)).map(s => lookup.enrich(s)));
  if (sep === "::") {
    const owner = lookup.qualifierBefore(i);
    const statics = lookup.staticFor(owner);
    const resolvedOwner = lookup.resolveAliasType(owner);
    const result = [];
    if (statics) result.push(...statics);
    for (const candidate of new Set([owner, canonicalType(resolvedOwner)])) {
      if (!candidate) continue;
      if (builtinNamespaces[candidate]) result.push(...builtinNamespaces[candidate]);
      result.push(...lookup.owned(candidate));
    }
    if (owner === "obr" && !result.length) {
      for (const module of context.catalog.names) {
        if (!/^obr\.\w+\.\w+$/.test(module)) continue;
        const name = module.split(".").at(-1);
        if (!result.some(s => s.name === name)) result.push({ name, full: `obr::${name}`, kind: "namespace", detail: `import ${module};` });
      }
    }
    return dedup(result);
  }
  const result = [...lookup.locals.values()].map(s => lookup.enrich(s));
  for (const owner of lookup.owners) {
    for (const s of lookup.owned(owner)) if (!lookup.locals.has(s.name)) result.push(s);
  }
  for (const using of lookup.usings) {
    if (using.kind === "single") {
      const parts = using.target.split("::");
      const short = parts.pop();
      result.push(...lookup.named(short, parts.join("::")));
    } else if (using.kind === "namespace") {
      result.push(...lookup.owned(using.target));
    }
  }
  result.push(...intrinsics);
  for (const name of words) {
    let snippet = snippets[name];
    if (name === "deRfun" && /\.mr$/i.test(m.source.file)) snippet = "deRfun ${1:name}(${2}): ${3:void};";
    result.push({ name, snippet, kind: "keyword", doc: keywordDocs[name] });
  }
  return dedup(result);
}

function builtinConstructorSignature(lookup, expr) {
  const ts = lookup.ts;
  const raw = canonicalType(formatTokens(ts, expr.start, expr.bracketClose + 1));
  const args = typeArgs(raw);
  const T = args[0] || "T";
  const make = (name, detail, type, rawParams, doc) => ({
    name, kind: "constructor", detail, type, doc,
    params: rawParams.map(({ detail: pdetail, name: pname, type: ptype }) =>
      ({ detail: pdetail, name: pname, type: ptype }))
  });
  if (expr.base === "complex") {
    return make(`complex[${T}]`, `complex[${T}](re, im): complex[${T}]`, `complex[${T}]`,
      [{ detail: `${T} re`, name: "re", type: T }, { detail: `${T} im`, name: "im", type: T }],
      keywordDocs.complex);
  }
  if (expr.base === "fixed") {
    return make(`fixed[${T}]`, `fixed[${T}](value): fixed[${T}]`, `fixed[${T}]`,
      [{ detail: "value", name: "value", type: "" }], keywordDocs.fixed);
  }
  if (expr.base === "vector") {
    const N = Number(args[1]);
    const params = Number.isInteger(N) && N >= 1 && N <= 16
      ? Array.from({ length: N }, (_, i) => ({ detail: `${T} e${i}`, name: `e${i}`, type: T }))
      : [{ detail: `${T} scalar`, name: "scalar", type: T }];
    return make(`vector[${T},${args[1] || "N"}]`, `vector[${T}, ${args[1] || "N"}](...lanes): vector[${T}, ${args[1] || "N"}]`,
      `vector[${T},${args[1] || "N"}]`, params, keywordDocs.vector);
  }
  if (expr.base === "span") {
    return make(`span[${T}]`, `span[${T}](address, count): span[${T}]`, `span[${T}]`,
      [{ detail: "long address", name: "address", type: "long" }, { detail: "long count", name: "count", type: "long" }],
      keywordDocs.span);
  }
  return null;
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
    const lookup = new Lookup(context, pos);
    let ctor = null;
    if (m.ts[callee]?.value === "]") {
      const expr = lookup.typeExprEndingAt(callee);
      if (expr) ctor = builtinConstructorSignature(lookup, expr);
      callee = expr ? expr.baseIdx : (m.pairs.get(callee) ?? callee) - 1;
    }
    const resolved = ctor ? [ctor] : dedup(lookup.resolve(callee));
    let callable = resolved.filter(s => s.params);
    if (!callable.length) {
      callable = resolved.map(s => {
        if (s.params || !s.type) return null;
        const params = paramsFromCallableType(s.type);
        return params ? { ...s, params } : null;
      }).filter(Boolean);
    }
    const all = orderCalls(lookup, callable, i, pos + 1);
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
    if (t.kind !== "id") continue;
    const declared = model.declaredAt.get(i);
    const word = t.value;
    if (!lookup || lookup.row !== t.line || declared) {
      lookup = new Lookup(context, i);
      lookup.row = t.line;
    }
    const s = declared || lookup.resolve(i)[0];
    if (s) {
      result.push([t.line, t.start, t.end - t.start, s.kind, !!declared]);
      continue;
    }
    if (words.has(word) || Object.hasOwn(keywordDocs, word)) {
      result.push([t.line, t.start, t.end - t.start, "keyword", false]);
    }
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
