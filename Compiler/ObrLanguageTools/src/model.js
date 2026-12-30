"use strict";

const { tokenize } = require("./scan");
const typeHeads = new Set(["class", "struct", "interface", "enum", "union", "namespace"]);
const modifiers = new Set(["public", "private", "export", "async", "static"]);
const annotations = new Set(["Fails", "Packed", "Callfun", "Overwrite", "Destruct", "Friend"]);
const typeConstructors = new Set(["array", "list", "set", "map", "span", "tuple", "Option", "Result", "complex", "fixed", "vector"]);
const nonTypes = new Set([
  "return", "new", "throw", "break", "continue", "case", "else", "goto", "if", "await",
  "while", "switch", "fallthrough", "import", "assert", "defer", "implements", "in", "for",
  "catch", "try", "using", "namespace", "class", "struct", "interface", "enum", "union",
  "public", "private", "export", "async", "static", "const", "out", "ref", "var", "deRfun",
  "lambda", "true", "false", "null", "undefined", "this", "__zap__", "panic"
]);
const statementStarters = new Set([
  "return", "if", "else", "while", "for", "switch", "case", "default", "break", "continue",
  "goto", "defer", "assert", "panic", "try", "throw", "var", "const", "static", "using",
  "namespace", "deRfun", "struct", "class", "interface", "enum", "union"
]);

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

function formatTokens(ts, a, b) {
  let s = "";
  for (let i = a; i < b; i++) {
    const prev = ts[i - 1], t = ts[i];
    if (i > a && (prev.line !== t.line || prev.end < t.start)) s += " ";
    s += t.value;
  }
  return s;
}

// 从 token 位置读取一个完整类型（含 const/volatile、@Fails fn/closure、
// 泛型/限定名、长类型、任意层指针），返回结束位置与源文本。
function readTypeAt(ts, pairs, start, limit, depth = 0) {
  if (depth > 24 || start >= limit) return null;
  const val = i => ts[i]?.value;
  const isId = i => ts[i]?.kind === "id";
  let i = start;
  const qualifiers = [];
  while (i < limit && (val(i) === "const" || val(i) === "volatile")) {
    qualifiers.push(val(i));
    i++;
  }
  let fails = false;
  if (val(i) === "@" && isId(i + 1)) {
    if (val(i + 1) !== "Fails") return null;
    fails = true;
    i += 2;
  }
  if (i >= limit || !isId(i)) return null;
  const word = val(i);
  if (nonTypes.has(word)) return null;
  let base;
  if (word === "fn" || word === "closure") {
    if (val(i + 1) !== "(" || !pairs.has(i + 1)) return null;
    const close = pairs.get(i + 1);
    if (close >= limit) return null;
    let j = close + 1;
    if (val(j) !== ":") return null;
    const ret = readTypeAt(ts, pairs, j + 1, limit, depth + 1);
    if (!ret) return null;
    i = ret.end;
    base = word;
  } else if (word === "long" && val(i + 1) === "double") {
    i += 2;
    base = "long double";
  } else if (typeConstructors.has(word) && val(i + 1) === "[" && pairs.has(i + 1)) {
    const close = pairs.get(i + 1);
    if (close >= limit) return null;
    i = close + 1;
    base = word;
  } else {
    i++;
    while (val(i) === "::" && isId(i + 1)) i += 2;
    if (val(i) === "[" && pairs.has(i)) {
      const close = pairs.get(i);
      if (close >= limit) return null;
      i = close + 1;
    }
    base = "named";
  }
  let stars = 0;
  while (i < limit && ts[i].value && /^\*+$/.test(ts[i].value) && ts[i].kind === "punct") {
    stars += ts[i].value.length;
    i++;
  }
  return {
    start, end: i, base, stars, qualifiers, fails,
    text: formatTokens(ts, start, i)
  };
}

function parseTypeParams(ts, pairs, open, close) {
  const out = [];
  const val = i => ts[i]?.value;
  const id = i => ts[i]?.kind === "id";
  let i = open + 1;
  while (i < close) {
    if (val(i) === ",") { i++; continue; }
    if (!id(i)) {
      i = pairs.get(i) > i ? pairs.get(i) + 1 : i + 1;
      continue;
    }
    const index = i;
    const name = val(i++);
    let bound = "";
    if (val(i) === ":") {
      const bstart = ++i;
      while (i < close && val(i) !== ",") i = pairs.get(i) > i ? pairs.get(i) + 1 : i + 1;
      bound = formatTokens(ts, bstart, i).trim();
    }
    out.push({ name, index, bound });
    while (i < close && val(i) !== ",") i = pairs.get(i) > i ? pairs.get(i) + 1 : i + 1;
    if (val(i) === ",") i++;
  }
  return out;
}

function analyze(source) {
  if (source.model) return source.model;
  const { tokens: ts, pairs, starts, issues: tokenIssues } = tokenize(source);
  const declarations = [], imports = [], scopes = [], locals = [], usings = [];
  const byName = new Map(), members = new Map(), declaredAt = new Map();
  const issues = [...tokenIssues];
  const val = i => ts[i]?.value;
  const id = i => ts[i]?.kind === "id";
  const text = (a, b) => formatTokens(ts, a, b);
  const after = i => (pairs.get(i) ?? i) + 1;
  const qualified = i => {
    while (val(i + 1) === "::" && id(i + 2)) i += 2;
    return i;
  };
  const qualifiedPath = start => {
    let i = start;
    const parts = [];
    if (id(i)) parts.push(val(i++));
    while (val(i) === "::" && id(i + 1)) {
      i++;
      parts.push(val(i++));
    }
    return { path: parts.join("::"), end: i, last: i - 1 };
  };
  function issueAt(index, message, endIndex = index) {
    const t = ts[index] ?? ts[Math.max(0, Math.min(index, ts.length - 1))];
    if (!t) return;
    const endT = ts[endIndex] ?? t;
    issues.push({ line: t.line, start: t.start, end: Math.max(t.end, endT.end), message });
  }
  function add(index, kind, owner, first, end, extra = {}) {
    const t = ts[index];
    const name = t.value;
    const symbol = {
      name, kind, owner, full: owner ? owner + "::" + name : name,
      at: location(t), file: source.file, index, first, end,
      detail: text(first, end), doc: documentation(source, ts[first]),
      private: ts.slice(first, index).some(p => p.value === "private")
    };
    Object.assign(symbol, extra);
    declaredAt.set(index, symbol);
    if (kind === "variable" || kind === "parameter" || kind === "typeParameter") locals.push(symbol);
    else {
      declarations.push(symbol);
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(symbol);
      if (!members.has(owner)) members.set(owner, []);
      members.get(owner).push(symbol);
    }
    return symbol;
  }
  function addLocal(index, kind, owner, first, end, extra = {}) {
    return add(index, kind, owner, first, end, extra);
  }
  function addTypeParams(list, owner, until) {
    for (const p of list) {
      addLocal(p.index, "typeParameter", owner, p.index, p.index + 1, {
        type: p.bound || "type parameter",
        bound: p.bound || "",
        detail: p.bound ? `类型参数 ${p.name} : ${p.bound}` : `类型参数 ${p.name}`,
        from: p.index, until
      });
    }
  }
  function declType(meta) {
    if (!meta) return "";
    let type = meta.text;
    if (meta.stars === 0 && meta.qualifiers.includes("const") && !meta.qualifiers.includes("volatile")) {
      type = type.replace(/^const\s+/, "");
    }
    return type;
  }

  function parsePrefix(start, limit) {
    const prefix = { first: start, modifiers: [], annotations: [], end: start };
    let i = start;
    while (i < limit) {
      const w = val(i);
      if (modifiers.has(w)) {
        prefix.modifiers.push({ value: w, index: i });
        i++;
        continue;
      }
      if (w === "@" && id(i + 1)) {
        const at = i, nameIdx = i + 1, name = val(nameIdx);
        let j = i + 2;
        let args = null;
        if (val(j) === "(" && pairs.has(j)) {
          args = { open: j, close: pairs.get(j) };
          j = pairs.get(j) + 1;
        }
        prefix.annotations.push({ name, at, nameIdx, start: at, end: j, args });
        i = j;
        continue;
      }
      break;
    }
    prefix.end = i;
    return prefix;
  }

  function validateAnnotations(list, target, parent) {
    for (const ann of list) {
      const where = `@${ann.name}`;
      if (!annotations.has(ann.name)) {
        issueAt(ann.at, `未知注解 ${where}（只接受 @Callfun、@Fails、@Friend、@Packed、@Overwrite、@Destruct）`, ann.nameIdx);
        continue;
      }
      if (ann.name === "Packed") {
        if (target !== "struct") issueAt(ann.at, "@Packed 只能写在 struct 声明前", ann.nameIdx);
        else if (ann.args) issueAt(ann.at, "@Packed 不接受参数", ann.args.close);
        continue;
      }
      if (ann.name === "Fails") {
        if (target !== "function" && target !== "method") issueAt(ann.at, "@Fails 只能写在函数、方法、函数指针、闭包或 lambda 前", ann.nameIdx);
        else if (ann.args) issueAt(ann.at, "@Fails 不接受参数", ann.args.close);
        continue;
      }
      if (ann.name === "Overwrite" || ann.name === "Destruct") {
        if (target !== "method" || parent !== "class") issueAt(ann.at, `类方法才能写 ${where}`, ann.nameIdx);
        else if (ann.args) issueAt(ann.at, `${where} 不接受参数`, ann.args.close);
        continue;
      }
      if (ann.name === "Friend") {
        const allowed = target === "class" || ((target === "field" || target === "method") && (parent === "class" || parent === "struct"));
        if (!allowed) issueAt(ann.at, "@Friend 只能写在类声明或成员前", ann.nameIdx);
        if (!ann.args) {
          issueAt(ann.at, "@Friend 缺少 (", ann.nameIdx);
        } else {
          let ok = false, expectName = true, j = ann.args.open + 1;
          while (j < ann.args.close) {
            if (expectName) {
              if (id(j)) { ok = true; expectName = false; j++; }
              else { issueAt(j, "@Friend 缺少名字", j); break; }
            } else if (val(j) === ",") { expectName = true; j++; }
            else { issueAt(j, "@Friend 写法不对", j); break; }
          }
          if (!ok) issueAt(ann.at, "@Friend 缺少名字", ann.nameIdx);
          else if (expectName && ann.args.open + 1 < ann.args.close) issueAt(ann.args.close, "@Friend 缺少名字", ann.args.close);
        }
        continue;
      }
      if (ann.name === "Callfun") {
        if (target !== "function" && target !== "method") issueAt(ann.at, "@Callfun 只能写在函数或方法前。", ann.nameIdx);
        else if (target === "method" && parent === "interface") issueAt(ann.at, "接口方法只能写 @Fails", ann.nameIdx);
        if (!ann.args) {
          issueAt(ann.at, "@Callfun 缺少 (", ann.nameIdx);
        } else if (ann.args.open + 1 === ann.args.close) {
          issueAt(ann.at, "@Callfun 缺少文件名或 *", ann.nameIdx);
        } else {
          let j = ann.args.open + 1;
          const close = ann.args.close;
          while (j < close) {
            if (val(j) === "*") {
              j++;
            } else if (val(j) === "!" && val(j + 1) === "*") {
              j += 2;
            } else if (id(j)) {
              j++;
              while (val(j) === "." && id(j + 1)) j += 2;
            } else {
              issueAt(j, "@Callfun 文件名或 !* 写法不对", j);
              break;
            }
            if (j >= close) break;
            if (val(j) !== ",") { issueAt(j, "@Callfun 缺少 , 或 )", j); break; }
            j++;
            if (j >= close) { issueAt(close, "@Callfun 缺少文件名", close); break; }
          }
        }
        continue;
      }
    }
  }
  function validatePrefix(prefix, target, parent) {
    validateAnnotations(prefix.annotations, target, parent);
    for (const m of prefix.modifiers) {
      if (m.value === "export" && target !== "function" && target !== "method") issueAt(m.index, "export 只能写在函数或方法前");
      if (m.value === "async" && target !== "function" && target !== "method") issueAt(m.index, "async 只能写在函数或方法前");
    }
  }

  function parseParamSpecs(l, r) {
    const specs = [];
    let i = l + 1;
    while (i < r) {
      while (i < r && val(i) === ",") i++;
      if (i >= r) break;
      const start = i;
      let mode = "";
      if (val(i) === "out" || val(i) === "ref") { mode = val(i); i++; }
      const meta = readTypeAt(ts, pairs, i, r);
      if (!meta) {
        while (i < r && val(i) !== ",") i = pairs.get(i) > i ? pairs.get(i) + 1 : i + 1;
        if (val(i) === ",") i++;
        continue;
      }
      const nameIdx = meta.end;
      if (nameIdx < r && id(nameIdx)) {
        const type = meta.text;
        specs.push({
          start, nameIdx, name: val(nameIdx), type, mode,
          detail: text(start, nameIdx + 1)
        });
        i = nameIdx + 1;
      } else {
        i = Math.max(i + 1, nameIdx);
      }
      while (i < r && val(i) !== ",") i = pairs.get(i) > i ? pairs.get(i) + 1 : i + 1;
      if (val(i) === ",") i++;
    }
    return specs;
  }

  function parseFunction(headIndex, first, prefix, ownerContext, parent, scope) {
    const isMethod = parent === "class" || parent === "interface";
    let i = headIndex + 1;
    if (!id(i)) {
      issueAt(headIndex, "函数缺少名字");
      return headIndex + 1;
    }
    const segments = [i];
    i++;
    while (val(i) === "::" && id(i + 1)) {
      i++;
      segments.push(i);
      i++;
    }
    const nameIdx = segments.at(-1);
    const prefixSegments = segments.slice(0, -1).map(idx => val(idx));
    const path = [ownerContext, ...prefixSegments].filter(Boolean).join("::");
    let typeParams = [];
    if (val(i) === "[" && pairs.has(i)) {
      const close = pairs.get(i);
      typeParams = parseTypeParams(ts, pairs, i, close);
      i = close + 1;
    }
    let paramsSpecs = [];
    if (val(i) === "(" && pairs.has(i)) {
      const close = pairs.get(i);
      paramsSpecs = parseParamSpecs(i, close);
      i = close + 1;
    } else {
      issueAt(i < ts.length ? i : nameIdx, "函数参数缺少 (");
    }
    let returnType = "void";
    if (val(i) === ":") {
      const ret = readTypeAt(ts, pairs, i + 1, ts.length);
      if (ret) { returnType = ret.text; i = ret.end; }
      else {
        issueAt(i + 1 < ts.length ? i + 1 : i, "函数返回值类型不完整");
        i++;
      }
    } else {
      issueAt(i < ts.length ? i : nameIdx, "函数缺少返回类型");
    }
    const signatureEnd = i;
    let implementation = false;
    let bodyL = -1, bodyR = -1, until = signatureEnd;
    if (val(i) === "{") {
      implementation = true;
      bodyL = i;
      bodyR = pairs.get(i) ?? Math.max(i + 1, Math.min(ts.length - 1, i + 1));
      until = bodyR;
    } else if (val(i) === ";") {
      until = i;
    } else {
      issueAt(i < ts.length ? i : nameIdx, "函数头缺少 ; 或函数体缺少 {");
    }
    const annotationsList = prefix.annotations.map(a => a.name);
    const async = prefix.modifiers.some(m => m.value === "async") || annotationsList.includes("async");
    const exported = prefix.modifiers.some(m => m.value === "export");
    const kind = isMethod ? "method" : "function";
    const ownerIsClass = parent === "class";
    const isConstructor = ownerIsClass && path && val(nameIdx) === path.split("::").at(-1);
    const fn = add(nameIdx, kind, path, first, signatureEnd, {
      type: returnType, until, implementation,
      generics: typeParams.map(p => p.name),
      async, exported,
      annotations: annotationsList,
      constructor: isConstructor,
      signatureEnd
    });
    fn.params = paramsSpecs.map(spec => ({ name: spec.name, type: spec.type, detail: spec.detail }));
    addTypeParams(typeParams, path, implementation ? until : signatureEnd);
    for (const spec of paramsSpecs) {
      const sym = addLocal(spec.nameIdx, "parameter", path, spec.start, spec.nameIdx + 1, {
        type: spec.type, detail: spec.detail, from: spec.start,
        until: implementation ? until : signatureEnd,
        ...(spec.mode ? { mode: spec.mode } : {})
      });
      // 保持 params 中的 detail 与局部参数一致。
      spec.symbol = sym;
    }
    if (implementation) {
      scopes.push({
        first: bodyL, end: bodyR, owner: path, kind: isConstructor ? "constructor" : kind,
        ownerFull: fn.full
      });
      scanBody(bodyL, bodyR, path, fn.full);
      return Math.min(until + 1, ts.length);
    }
    return Math.min(until + 1, ts.length);
  }

  function parseLambdaAt(index, owner, limit) {
    const open = index + 1;
    if (val(open) !== "(" || !pairs.has(open)) return index + 1;
    const close = pairs.get(open);
    if (close >= limit) return index + 1;
    const specs = parseParamSpecs(open, close);
    let i = close + 1;
    if (val(i) !== ":") return i;
    const ret = readTypeAt(ts, pairs, i + 1, limit);
    if (!ret) return i + 1;
    i = ret.end;
    if (val(i) !== "{" || !pairs.has(i)) return i;
    const bodyL = i, bodyR = pairs.get(i);
    if (bodyR >= limit) return i + 1;
    const lambdaStart = index;
    for (const spec of specs) {
      addLocal(spec.nameIdx, "parameter", owner, spec.start, spec.nameIdx + 1, {
        type: spec.type, detail: spec.detail, from: lambdaStart, until: bodyR,
        ...(spec.mode ? { mode: spec.mode } : {})
      });
    }
    scanBody(bodyL, bodyR, owner, owner);
    return bodyR;
  }

  function skipToSemicolon(start, limit) {
    let j = start;
    while (j < limit) {
      if (val(j) === ";") return j;
      if (val(j) === "}" ) break;
      if (pairs.get(j) > j) j = pairs.get(j) + 1;
      else j++;
    }
    return -1;
  }

  function checkLocalSemicolon(nameIdx, blockEnd) {
    let j = nameIdx + 1;
    if (val(j) === ";") return;
    if (val(j) !== "=") {
      if (val(j) === "in" || val(j) === ")" || val(j) === ",") return;
      issueAt(nameIdx, "声明缺少 ;", Math.max(nameIdx, j - 1));
      return;
    }
    j++;
    if (val(j) === ";" || j >= blockEnd) {
      issueAt(nameIdx, "声明缺少 ;");
      return;
    }
    while (j < blockEnd) {
      if (val(j) === ";") return;
      if (statementStarters.has(val(j))) {
        issueAt(Math.max(nameIdx, j - 1), "声明缺少 ;", j - 1);
        return;
      }
      if (j > nameIdx + 1 && id(j) && ts[j].line > ts[j - 1].line) {
        const candidate = readTypeAt(ts, pairs, j, blockEnd);
        if (candidate && id(candidate.end) && (val(candidate.end + 1) === "=" || val(candidate.end + 1) === ";")) {
          issueAt(j - 1, "声明缺少 ;", j - 1);
          return;
        }
      }
      if (pairs.get(j) > j) j = pairs.get(j) + 1;
      else j++;
    }
    issueAt(nameIdx, "声明缺少 ;");
  }

  function parseVarBracket(i, blockEnd, owner, first = i) {
    const open = i + 1;
    if (val(open) !== "[" || !pairs.has(open)) {
      issueAt(i, "var 声明要写成 var[类型]");
      return i + 1;
    }
    const close = pairs.get(open);
    const inner = readTypeAt(ts, pairs, open + 1, close);
    const nameIdx = close + 1;
    if (!id(nameIdx)) {
      issueAt(close, "var 声明缺少变量名");
      return Math.min(close + 1, blockEnd);
    }
    const type = inner ? inner.text : text(open + 1, close);
    addLocal(nameIdx, "variable", owner, first, nameIdx + 1, {
      type, from: nameIdx, until: blockEnd
    });
    checkLocalSemicolon(nameIdx, blockEnd);
    return nameIdx + 1;
  }

  function parseTupleDestructure(i, limit, owner) {
    const open = i + 1;
    if (val(open) !== "(" || !pairs.has(open)) return i + 1;
    const close = pairs.get(open);
    const names = [];
    let j = open + 1;
    let expectName = true;
    while (j < close) {
      if (val(j) === ",") {
        if (expectName) issueAt(j, "元组解构缺少变量名");
        expectName = true;
        j++;
        continue;
      }
      if (!id(j)) {
        issueAt(j, "元组解构缺少变量名");
        j = pairs.get(j) > j ? pairs.get(j) + 1 : j + 1;
        continue;
      }
      if (!expectName) issueAt(j, "元组解构缺少 ,");
      names.push({ name: val(j), index: j });
      expectName = false;
      j++;
    }
    if (expectName && names.length && j === close) issueAt(close, "元组解构缺少变量名");
    if (names.length < 2) issueAt(open, "元组解构至少需要两个变量");
    const seen = new Set();
    for (const n of names) {
      if (seen.has(n.name)) issueAt(n.index, `元组解构变量重复 ${n.name}`);
      seen.add(n.name);
    }
    j = close + 1;
    if (val(j) !== "=") {
      issueAt(j < limit ? j : close, "元组解构缺少 =");
      const semi = skipToSemicolon(j, limit);
      return semi >= 0 ? semi + 1 : Math.min(limit, close + 1);
    }
    const rhsStart = ++j;
    const semi = skipToSemicolon(rhsStart, limit);
    if (val(rhsStart) === ";" || val(rhsStart) === "}" || rhsStart >= limit) {
      issueAt(Math.min(rhsStart, limit - 1), "元组解构缺少右侧表达式");
    }
    if (semi < 0) issueAt(close, "元组解构缺少 ;");
    let tupleEnd = semi >= 0 ? semi - 1 : limit - 1;
    while (tupleEnd > rhsStart && (val(tupleEnd) === ";" || val(tupleEnd) === ",")) tupleEnd--;
    const from = semi >= 0 ? semi + 1 : close + 1;
    names.forEach((n, index) => {
      addLocal(n.index, "variable", owner, i, n.index + 1, {
        type: "", detail: `var ${n.name}`, from, until: limit,
        destructured: true, tupleIndex: index,
        tupleStart: rhsStart, tupleEnd: Math.max(rhsStart, tupleEnd)
      });
    });
    return semi >= 0 ? semi + 1 : Math.min(limit, close + 1);
  }

  function headerBodyEnd(headerClose, limit) {
    const next = headerClose + 1;
    if (val(next) === "{" && pairs.has(next)) return pairs.get(next);
    return limit;
  }

  function parseHeaderDeclaration(keywordIndex, headerClose, limit, owner) {
    const until = headerBodyEnd(headerClose, limit);
    let i = keywordIndex + 2;
    if (val(keywordIndex) === "catch") {
      const meta = readTypeAt(ts, pairs, i, headerClose);
      if (meta && id(meta.end) && meta.end < headerClose) {
        const nameIdx = meta.end;
        addLocal(nameIdx, "variable", owner, i, nameIdx + 1, {
          type: meta.text, from: keywordIndex, until,
          caught: true
        });
      }
      return;
    }
    let split = -1, kind = "semi";
    for (let j = i; j < headerClose; j++) {
      if (val(j) === ";" || val(j) === "in") {
        split = j;
        kind = val(j) === "in" ? "in" : "semi";
        break;
      }
      if (pairs.get(j) > j && val(j) !== "(") j = pairs.get(j);
    }
    const end = split < 0 ? headerClose : split;
    if (end <= i) return;
    let first = i, j = i;
    if (val(j) === "static" || ((val(j) === "public" || val(j) === "private") && val(j + 1) === "static")) {
      j += val(j) === "static" ? 1 : 2;
    }
    if (j >= end) return;
    if (val(j) === "var" && val(j + 1) === "[") {
      const open = j + 1;
      if (!pairs.has(open)) return;
      const close = pairs.get(open);
      if (close >= end) return;
      const inner = readTypeAt(ts, pairs, open + 1, close);
      const nameIdx = close + 1;
      if (id(nameIdx)) {
        addLocal(nameIdx, "variable", owner, first, nameIdx + 1, {
          type: inner ? inner.text : text(open + 1, close),
          from: nameIdx, until
        });
      }
      return;
    }
    const meta = readTypeAt(ts, pairs, j, end);
    if (!meta || meta.end >= end || !id(meta.end)) return;
    const nameIdx = meta.end;
    // 仅当名字后是初始化、分隔、in 或右括号时，才把这段认作声明。
    const next = val(nameIdx + 1);
    if (!["=", ";", ",", "in", ")"].includes(next)) return;
    addLocal(nameIdx, "variable", owner, first, nameIdx + 1, {
      type: declType(meta), from: nameIdx, until
    });
  }

  function scanBody(l, r, owner) {
    let i = l + 1;
    while (i < r) {
      const t = ts[i];
      if (t.kind === "directive" || t.kind === "zap") { i++; continue; }
      if (val(i) === "@") {
        if (val(i + 1) === "Fails" && val(i + 2) === "lambda") { i += 2; continue; }
        if (val(i + 1) === "Fails" && (val(i + 2) === "fn" || val(i + 2) === "closure")) {
          const meta = readTypeAt(ts, pairs, i, r);
          if (meta && meta.end < r && id(meta.end) && ["=", ";", ",", ")", "in"].includes(val(meta.end + 1))) {
            const nameIdx = meta.end;
            addLocal(nameIdx, "variable", owner, i, nameIdx + 1, {
              type: declType(meta), from: nameIdx, until: r
            });
            checkLocalSemicolon(nameIdx, r);
            i = nameIdx + 1;
            continue;
          }
        }
        const name = id(i + 1) ? val(i + 1) : "";
        if (name && annotations.has(name) && name !== "Fails") issueAt(i, `@${name} 不能写在语句中`, i + 1);
        else issueAt(i, "表达式位的 @ 只接受 @Fails lambda(...)", name ? i + 1 : i);
        i += name ? 2 : 1;
        continue;
      }
      if (val(i) === "lambda" && val(i + 1) === "(" && pairs.has(i + 1)) {
        const end = parseLambdaAt(i, owner, r);
        i = Math.max(i + 1, end + 1);
        continue;
      }
      if (val(i) === "using") {
        issueAt(i, "using 只能写在文件顶层或 namespace 顶层");
        const semi = skipToSemicolon(i, r);
        i = semi >= 0 ? semi + 1 : i + 1;
        continue;
      }
      if (val(i) === "namespace") {
        issueAt(i, "namespace 只能写在文件顶层或 namespace 顶层");
        const semi = skipToSemicolon(i, r);
        i = semi >= 0 ? semi + 1 : i + 1;
        continue;
      }
      if (val(i) === "{") {
        const end = pairs.get(i);
        if (end != null && end < r) {
          scanBody(i, end, owner);
          i = end + 1;
          continue;
        }
        i++;
        continue;
      }
      if (val(i) === "var" && val(i + 1) === "(") {
        const next = parseTupleDestructure(i, r, owner);
        i = Math.max(i + 1, next);
        continue;
      }
      if ((val(i) === "for" || val(i) === "catch") && val(i + 1) === "(" && pairs.has(i + 1)) {
        const close = pairs.get(i + 1);
        if (close < r) parseHeaderDeclaration(i, close, r, owner);
        i = close + 1;
        continue;
      }
      const prev = val(i - 1);
      const allowedStart = i === l + 1 || prev === ";" || prev === "{" || prev === "}" || prev === ":" ||
        prev === ")" || (prev === "(" && (val(i - 2) === "for" || val(i - 2) === "catch")) ||
        (ts[i].line > ts[i - 1]?.line && (prev === "." || prev === "::"));
      if (allowedStart) {
        let first = i, j = i;
        if (val(j) === "static" || ((val(j) === "public" || val(j) === "private") && val(j + 1) === "static")) {
          j += val(j) === "static" ? 1 : 2;
          if (val(j) === "var" && val(j + 1) === "(") {
            issueAt(first, "static 不支持元组解构");
            const semi = skipToSemicolon(j, r);
            i = semi >= 0 ? semi + 1 : j + 1;
            continue;
          }
        }
        if (val(j) === "var" && val(j + 1) === "[") {
          const next = parseVarBracket(j, r, owner, first);
          i = Math.max(i + 1, next);
          continue;
        }
        if (val(j) === "var" && val(j + 1) !== "(" && val(j + 1) !== "[") {
          issueAt(j, "var 声明要写成 var[类型]");
          i = j + 1;
          continue;
        }
        const meta = readTypeAt(ts, pairs, j, r);
        if (meta && meta.end < r && id(meta.end)) {
          const nameIdx = meta.end;
          const next = val(nameIdx + 1);
          if (["=", ";", ",", ")", "in"].includes(next)) {
            const type = declType(meta);
            addLocal(nameIdx, "variable", owner, first, nameIdx + 1, {
              type, from: nameIdx, until: r
            });
            checkLocalSemicolon(nameIdx, r);
            i = nameIdx + 1;
            continue;
          }
        }
      }
      i++;
    }
  }

  function parseImport(headIndex, first, limit, scope) {
    let i = headIndex + 1;
    const start = i;
    if (!id(i)) {
      issueAt(headIndex, "import 缺少模块名");
      return headIndex + 1;
    }
    i++;
    while (val(i) === "." && (id(i + 1) || val(i + 1) === "*")) {
      i += 2;
      if (val(i - 1) === "*") break;
    }
    const name = text(start, i).replace(/\s/g, "");
    let constraint = "";
    if (val(i) === "@") {
      if (val(i) === "@" && ts[i + 1]?.kind === "literal") {
        constraint = ts[i + 1].value.replace(/^"|"$/g, "");
        i += 2;
      } else {
        issueAt(i, "import 版本约束要写成字符串，例如 @ \">=1.0.0\"");
        i++;
      }
    }
    if (val(i) !== ";") {
      issueAt(headIndex, "import 缺少 ;", Math.max(headIndex, i - 1));
    }
    imports.push({
      name, start, end: start === i ? start : Math.max(start, i),
      at: location(ts[start]), constraint, first
    });
    return val(i) === ";" ? i + 1 : Math.max(i, headIndex + 1);
  }

  function parseUsing(headIndex, first, prefix, limit, scope) {
    if (prefix.modifiers.length) issueAt(prefix.modifiers[0].index, "using 前不能写可见性");
    let i = headIndex + 1;
    if (val(i) === "namespace") {
      i++;
      const path = qualifiedPath(i);
      if (!path.path) issueAt(i, "using namespace 缺少命名空间名");
      const end = path.end;
      if (val(end) !== ";") issueAt(headIndex, "using 缺少 ;", Math.max(headIndex, end - 1));
      usings.push({
        kind: "namespace", target: path.path, name: path.path.split("::").at(-1) || "",
        owner: scope.owner, scopeFirst: scope.first, scopeEnd: scope.end,
        at: location(ts[headIndex]), start: headIndex, end, first
      });
      return val(end) === ";" ? end + 1 : Math.max(end, headIndex + 1);
    }
    if (!id(i)) {
      issueAt(headIndex, "using 缺少名字");
      return headIndex + 1;
    }
    const firstPath = qualifiedPath(i);
    const bracketAfterName = val(firstPath.end) === "[";
    if (bracketAfterName) {
      issueAt(firstPath.end, "泛型类型别名暂不支持（后续）", pairs.has(firstPath.end) ? pairs.get(firstPath.end) : firstPath.end);
    }
    let j = bracketAfterName && pairs.has(firstPath.end) ? pairs.get(firstPath.end) + 1 : firstPath.end;
    if (val(j) === "=") {
      if (firstPath.path.includes("::")) issueAt(i, "类型别名名字不能带命名空间限定", firstPath.end - 1);
      const aliasIdx = firstPath.last;
      const typeStart = j + 1;
      const meta = readTypeAt(ts, pairs, typeStart, limit);
      let end = typeStart;
      if (!meta) {
        issueAt(typeStart < limit ? typeStart : aliasIdx, "using 类型别名缺少目标类型");
        end = Math.min(limit, typeStart + 1);
      } else {
        end = meta.end;
      }
      if (val(end) !== ";") issueAt(headIndex, "using 缺少 ;", Math.max(aliasIdx, end - 1));
      const targetType = meta ? meta.text : "";
      add(aliasIdx, "typeAlias", scope.owner, first, end, {
        type: targetType, aliasTarget: targetType, until: end,
        isAlias: true
      });
      return val(end) === ";" ? end + 1 : Math.max(end, aliasIdx + 1);
    }
    if (!firstPath.path.includes("::")) {
      issueAt(i, "using 引入的名字必须带命名空间限定（例如 using app::name;）", firstPath.last);
    }
    const end = firstPath.end;
    if (val(end) !== ";") issueAt(headIndex, "using 缺少 ;", Math.max(headIndex, end - 1));
    usings.push({
      kind: "single", target: firstPath.path, name: firstPath.path.split("::").at(-1) || "",
      owner: scope.owner, scopeFirst: scope.first, scopeEnd: scope.end,
      at: location(ts[i]), start: i, end, first
    });
    return val(end) === ";" ? end + 1 : Math.max(end, headIndex + 1);
  }

  function parseConstDecl(headIndex, first, prefix, limit, owner) {
    const meta = readTypeAt(ts, pairs, headIndex + 1, limit);
    if (!meta) {
      issueAt(headIndex, "常量缺少类型");
      return headIndex + 1;
    }
    let i = meta.end;
    if (!id(i)) {
      issueAt(i < limit ? i : headIndex, "常量缺少名字");
      return Math.max(headIndex + 1, i);
    }
    const nameIdx = i++;
    if (val(i) !== "=") issueAt(nameIdx, "常量缺少 =");
    const semi = skipToSemicolon(i, limit);
    const declEnd = semi >= 0 ? semi : Math.max(i, nameIdx + 1);
    add(nameIdx, "constant", owner, first, declEnd, {
      type: declType(meta), until: declEnd,
      value: text(i, declEnd)
    });
    if (semi < 0) issueAt(nameIdx, "常量声明缺少 ;");
    return semi >= 0 ? semi + 1 : Math.max(declEnd, nameIdx + 1);
  }

  function parseField(i, limit, owner, parent, prefix) {
    const meta = readTypeAt(ts, pairs, i, limit);
    if (!meta) return i;
    const nameIdx = meta.end;
    if (nameIdx >= limit || !id(nameIdx)) return Math.max(i + 1, meta.end);
    if (val(nameIdx + 1) !== ";") {
      issueAt(nameIdx, "字段缺少 ;", Math.max(nameIdx, meta.end));
    }
    add(nameIdx, "field", owner, prefix.first, nameIdx + 1, {
      type: declType(meta), until: nameIdx + 1
    });
    if (val(nameIdx + 1) === ";") return nameIdx + 2;
    return nameIdx + 1;
  }

  function parseNamespace(headIndex, first, prefix, limit, owner, parent) {
    if (prefix.modifiers.length) issueAt(prefix.modifiers[0].index, "namespace 前不能写可见性");
    let i = headIndex + 1;
    if (!id(i)) {
      issueAt(headIndex, "namespace 缺少名字");
      return headIndex + 1;
    }
    const nameIdx = i++;
    let l = i;
    if (val(l) === "{") {
      const closed = pairs.has(l);
      const r = closed ? pairs.get(l) : ts.length;
      const item = add(nameIdx, "namespace", owner, first, l, { until: r, type: "namespace" });
      scopes.push({ first: l, end: r, owner: item.full, kind: "namespace" });
      section(l + 1, r, item.full, "namespace", { first: l, end: r, owner: item.full });
      if (closed && val(r + 1) === ";") {
        issueAt(r + 1, "namespace 的 } 后面不能写 ;");
        return r + 2;
      }
      return Math.min(r + 1, ts.length);
    }
    issueAt(l < limit ? l : nameIdx, "namespace 缺少 {");
    const item = add(nameIdx, "namespace", owner, first, nameIdx + 1, { type: "namespace" });
    item.until = nameIdx + 1;
    return Math.max(headIndex + 1, l);
  }

  function parseEnum(headIndex, first, prefix, limit, owner) {
    let i = headIndex + 1;
    if (!id(i)) {
      issueAt(headIndex, "enum 缺少名字");
      return headIndex + 1;
    }
    const nameIdx = i++;
    let underlying = "int";
    if (val(i) === ":") {
      if (id(i + 1)) underlying = val(i + 1);
      else issueAt(i, "enum 缺少底层类型");
      i += 2;
    }
    if (val(i) !== "{") {
      issueAt(i < limit ? i : nameIdx, "enum 缺少 {");
      const item = add(nameIdx, "enum", owner, first, nameIdx + 1, { type: underlying, underlying });
      item.until = nameIdx + 1;
      return Math.max(headIndex + 1, i + 1);
    }
    const closed = pairs.has(i);
    const r = closed ? pairs.get(i) : ts.length;
    const item = add(nameIdx, "enum", owner, first, i, { type: underlying, underlying, until: r });
    scopes.push({ first: i, end: r, owner: item.full, kind: "enum" });
    let j = i + 1;
    while (j < r) {
      while (j < r && val(j) === ",") j++;
      if (j >= r) break;
      if (!id(j)) {
        issueAt(j, "枚举值缺少名字");
        j = pairs.get(j) > j ? pairs.get(j) + 1 : j + 1;
        continue;
      }
      const memberIdx = j++;
      let end = j;
      while (end < r && val(end) !== "," && val(end) !== "}") {
        end = pairs.get(end) > end ? pairs.get(end) + 1 : end + 1;
      }
      if (val(end) === "," || end >= r) {
        add(memberIdx, "enumMember", item.full, memberIdx, end, { type: item.full });
      } else {
        add(memberIdx, "enumMember", item.full, memberIdx, end, { type: item.full });
        issueAt(memberIdx, "枚举值缺少 ,", end);
      }
      j = end;
      if (val(j) === ",") j++;
    }
    return r + 1;
  }

  function parseTypeDecl(headIndex, first, prefix, limit, owner, parent) {
    const head = val(headIndex);
    if (head === "enum") return parseEnum(headIndex, first, prefix, limit, owner);
    let i = headIndex + 1;
    if (!id(i)) {
      issueAt(headIndex, `${head} 缺少名字`);
      return headIndex + 1;
    }
    const nameIdx = i++;
    let typeParams = [];
    if (val(i) === "[" && pairs.has(i)) {
      const close = pairs.get(i);
      typeParams = parseTypeParams(ts, pairs, i, close);
      i = close + 1;
    }
    let base = "", interfaces = [];
    if (head === "class") {
      if (val(i) === ":") {
        if (id(i + 1)) base = val(i + 1);
        i += 2;
        if (val(i) === "[" && pairs.has(i)) i = pairs.get(i) + 1;
      }
      if (val(i) === "implements") {
        i++;
        for (;;) {
          if (id(i)) {
            let name = val(i++);
            while (val(i) === "::" && id(i + 1)) name += "::" + val(i + 1), i += 2;
            if (val(i) === "[" && pairs.has(i)) i = pairs.get(i) + 1;
            interfaces.push(name);
          } else break;
          if (val(i) !== ",") break;
          i++;
        }
      }
    }
    let l = i;
    while (l < limit && val(l) !== "{" && val(l) !== ";") {
      l = pairs.get(l) > l ? pairs.get(l) + 1 : l + 1;
    }
    const hasBody = val(l) === "{";
    const r = hasBody ? (pairs.get(l) ?? ts.length) : l;
    const item = add(nameIdx, head, owner, first, hasBody ? l : (val(l) === ";" ? l : nameIdx + 1), {
      until: hasBody ? r : (val(l) === ";" ? l : nameIdx + 1),
      generics: typeParams.map(p => p.name),
      ...(base ? { base } : {}),
      ...(interfaces.length ? { interfaces } : {}),
      ...(head === "enum" ? { underlying: "int" } : {})
    });
    addTypeParams(typeParams, item.full, hasBody ? r : item.until);
    if (!hasBody) {
      if (val(l) !== ";") issueAt(l < limit ? l : nameIdx, `${head} 缺少 {`);
      return Math.max(headIndex + 1, l + 1);
    }
    scopes.push({ first: l, end: r, owner: item.full, kind: head });
    section(l + 1, r, item.full, head, { first: l, end: r, owner: item.full });
    return Math.min(r + 1, ts.length);
  }

  function section(begin, limit, owner, parent, scope) {
    let i = begin;
    while (i < limit) {
      if (val(i) === ";") { i++; continue; }
      if (ts[i]?.kind === "directive" || ts[i]?.kind === "zap" || ts[i]?.kind === "literal" || ts[i]?.kind === "number") {
        i++;
        continue;
      }
      if (val(i) === "@" && !id(i + 1)) {
        issueAt(i, "特性缺少名字");
        i++;
        continue;
      }
      if (parent === "enum" && id(i)) {
        // enum 在 parseEnum 中单独解析，这里仅作容错入口。
        i++;
        continue;
      }
      const first = i;
      const prefix = parsePrefix(i, limit);
      i = prefix.end;
      if (i >= limit) break;
      const head = val(i);
      if (head === "import") {
        if (parent !== "") issueAt(i, "import 只能写在文件顶层");
        validatePrefix(prefix, "import", parent);
        i = parseImport(i, first, limit, scope);
        continue;
      }
      if (head === "using") {
        if (parent !== "" && parent !== "namespace") issueAt(i, "using 只能写在文件顶层或 namespace 顶层");
        validatePrefix(prefix, "using", parent);
        i = parseUsing(i, first, prefix, limit, scope);
        continue;
      }
      if (head === "namespace") {
        if (parent !== "" && parent !== "namespace") issueAt(i, "namespace 只能写在文件顶层或 namespace 顶层");
        validatePrefix(prefix, "namespace", parent);
        i = parseNamespace(i, first, prefix, limit, owner, parent);
        continue;
      }
      if (head === "const" && (parent === "" || parent === "namespace")) {
        validatePrefix(prefix, "const", parent);
        i = parseConstDecl(i, first, prefix, limit, owner);
        continue;
      }
      if (head === "deRfun") {
        validatePrefix(prefix, parent === "class" || parent === "interface" ? "method" : "function", parent);
        i = parseFunction(i, first, prefix, owner, parent, scope);
        continue;
      }
      if (typeHeads.has(head)) {
        validatePrefix(prefix, head, parent);
        i = parseTypeDecl(i, first, prefix, limit, owner, parent);
        continue;
      }
      if ((parent === "struct" || parent === "class" || parent === "union") && head !== "}" && head !== undefined) {
        const target = "field";
        validatePrefix(prefix, target, parent);
        const next = parseField(i, limit, owner, parent, { ...prefix, first });
        if (next > i) { i = next; continue; }
      }
      if (parent === "interface") {
        // 接口里只能是 deRfun/注解；其它 token 容错跳过，不误报为字段。
        i = pairs.get(i) > i ? pairs.get(i) + 1 : i + 1;
        continue;
      }
      // 顶层或 namespace 内未知结构：跳过完整括号对，保持容错。
      i = pairs.get(i) > i ? pairs.get(i) + 1 : i + 1;
    }
  }

  const rootScope = { first: 0, end: ts.length, owner: "" };
  section(0, ts.length, "", "", rootScope);
  locals.sort((a, b) => (a.from ?? a.index) - (b.from ?? b.index) || a.index - b.index);
  const model = {
    source, ts, pairs, starts, issues, declarations, imports, usings, scopes, locals,
    byName, members, declaredAt
  };
  source.model = model;
  return model;
}

module.exports = { analyze, location, readTypeAt, formatTokens };
