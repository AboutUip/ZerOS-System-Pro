// 方法度量与拆分盘点脚本（门禁用）
//   node Compiler/ObrCompiler/tools/method-meter.mjs           盘点 src/ 全部方法，输出每方法行数
//   node Compiler/ObrCompiler/tools/method-meter.mjs --top N   只打印最长的 N 个
//   node Compiler/ObrCompiler/tools/method-meter.mjs --quiet   只打印超长方法与结论
//
// 度量口径：剥离注释与字符串字面量后做大括号配对，得到方法定义的起止行；
//           行数 = 起止行跨度（含签名行到右花括号行）；code = 跨度内剥离后非空行。
// 门禁口径：任一方法行数 > 200 即退出码 1（全部 ≤ 200 才退出 0）。
//
// 防重跑护栏：
//   1) pristine 备份只在首次运行时写入 tools/pristine/，已存在的备份绝不覆盖；
//      备份是拆分前的原始输入，供逐字节对照与回滚使用（见 tools/pristine/README.md）。
//   2) 已拆过的文件不再动：与 pristine 不同的文件列入「已拆分」清单，
//      本脚本只读源码，从不改写 src/，也不会对已拆分文件再提拆分建议。
//
// 退出码：0 = 无 >200 行方法；1 = 仍有 >200 行方法；2 = 用法/输入错误。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");                 // Compiler/ObrCompiler
const srcDir = path.join(root, "src");
const pristineDir = path.join(here, "pristine");
const LIMIT = 200;

const args = process.argv.slice(2);
const quiet = args.includes("--quiet");
let top = 0;
const topAt = args.indexOf("--top");
if (topAt >= 0) top = Number(args[topAt + 1]) || 0;

// ---- 剥离注释与字符串，保留换行与列偏移（原字符位替换为空格） ----
function stripCode(text) {
  const out = text.split("");
  let i = 0;
  const blank = (index) => {
    if (out[index] !== "\n" && out[index] !== "\r") out[index] = " ";
  };
  while (i < text.length) {
    const c = text[i];
    const next = i + 1 < text.length ? text[i + 1] : "";
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") blank(i), i += 1;
      continue;
    }
    if (c === "/" && next === "*") {
      blank(i); blank(i + 1); i += 2;
      while (i < text.length && !(text[i] === "*" && i + 1 < text.length && text[i + 1] === "/")) blank(i), i += 1;
      if (i < text.length) blank(i), i += 1;
      if (i < text.length) blank(i), i += 1;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      blank(i); i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") blank(i), i += 1;
        if (i < text.length) blank(i), i += 1;
      }
      if (i < text.length) blank(i), i += 1;
      continue;
    }
    i += 1;
  }
  return out.join("");
}

// ---- 找函数定义：剥离后按大括号配对；命名空间/extern 块头不含括号形参表，不误认 ----
function findFunctions(text) {
  const stripped = stripCode(text);
  const lines = text.split(/\r\n|\r|\n/);
  const lineOf = (offset) => {
    let line = 1;
    for (let i = 0; i < offset && i < text.length; i += 1) if (text[i] === "\n") line += 1;
    return line;
  };
  const functions = [];
  let depth = 0;
  let declStart = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const c = stripped[i];
    if (c === "{") {
      const header = stripped.slice(declStart, i);
      if (isDefinitionHeader(header)) {
        const close = matchBrace(stripped, i);
        const name = qualifyName(header);
        let sigStart = declStart;
        while (sigStart < i && stripped[sigStart] <= " ") sigStart += 1;
        functions.push({
          name,
          startLine: lineOf(sigStart),
          endLine: lineOf(close),
          signature: header.trim().replace(/\s+/g, " "),
        });
        i = close;
        declStart = close + 1;
        continue;
      }
      depth += 1;
      declStart = i + 1;
      continue;
    }
    if (c === "}") {
      if (depth > 0) depth -= 1;
      declStart = i + 1;
      continue;
    }
    if (c === ";") declStart = i + 1;
  }
  for (const fn of functions) {
    fn.lines = fn.endLine - fn.startLine + 1;
    fn.code = countCodeLines(stripped, fn.startLine, fn.endLine);
  }
  return { functions };
}

function matchBrace(stripped, open) {
  let depth = 0;
  for (let i = open; i < stripped.length; i += 1) {
    if (stripped[i] === "{") depth += 1;
    else if (stripped[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error("大括号不配对");
}

function isDefinitionHeader(header) {
  const h = header.trim();
  if (!h || h.startsWith("#")) return false;
  if (!/[({]/.test(h) || !h.includes("(")) return false;
  // 排除 if/for/while/switch/catch/else 之类控制头（它们只出现在函数体内，深度不会是 0）
  if (/^(if|for|while|switch|catch|else|do)\b/.test(h)) return false;
  // 必须是「名字(参数表)」形态，允许 const/noexcept/-> 返回/尾随限定
  if (!/[A-Za-z_~][A-Za-z0-9_:~]*\s*\(/.test(h)) return false;
  return true;
}

function qualifyName(header) {
  const h = header.trim().replace(/\s+/g, " ");
  const m = h.match(/([A-Za-z_~][A-Za-z0-9_:~]*)\s*\([^;]*$/);
  return m ? m[1] : "?";
}

function countCodeLines(stripped, startLine, endLine) {
  const clean = stripped.split(/\r\n|\r|\n/);
  let count = 0;
  for (let line = startLine; line <= endLine && line - 1 < clean.length; line += 1) {
    if (clean[line - 1].trim() !== "") count += 1;
  }
  return count;
}

function walk(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (/\.(cpp|hpp)$/.test(entry.name)) files.push(full);
  }
  return files.sort();
}

// ---- pristine 备份（只在首次运行写入，绝不覆盖；之后新增的文件不再补录） ----
function backupPristine(files) {
  let added = 0;
  const firstRun = !fs.existsSync(pristineDir) || fs.readdirSync(pristineDir).length === 0;
  if (!firstRun) return 0;
  for (const file of files) {
    const rel = path.relative(root, file);
    const dest = path.join(pristineDir, rel);
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(file, dest);
    added += 1;
  }
  const readme = path.join(pristineDir, "README.md");
  if (!fs.existsSync(readme)) {
    fs.mkdirSync(pristineDir, { recursive: true });
    fs.writeFileSync(readme, [
      "# pristine/ —— 拆分前的原始输入备份",
      "",
      "本目录由 `tools/method-meter.mjs` 在首次运行时自动写入，内容是 `src/` 各源文件",
      "在本轮「编译器源码治理」拆分之前的逐字节副本。",
      "",
      "- 用途：拆分前后逐字节对照、回滚依据、以及「已拆过不再动」判定的基准。",
      "- 护栏：已存在的备份绝不覆盖；重新拆分不会重写本目录（防重跑）。",
      "- 生成脚本：`tools/method-meter.mjs`（备份动作只在文件缺失时执行）。",
      "",
    ].join("\n"), "utf8");
  }
  return added;
}

// ---- 防重跑：与 pristine 不同的文件 = 已拆分，不再动 ----
function splitState(files) {
  const done = [];
  const pending = [];
  for (const file of files) {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const backup = path.join(pristineDir, rel);
    if (!fs.existsSync(backup)) pending.push(rel);
    else if (fs.readFileSync(backup, "utf8") !== fs.readFileSync(file, "utf8")) done.push(rel);
    else pending.push(rel);
  }
  return { done, pending };
}

const files = walk(srcDir);
if (files.length === 0) {
  console.error("src/ 下没有源文件");
  process.exit(2);
}
backupPristine(files);
const state = splitState(files);

const rows = [];
for (const file of files) {
  const rel = path.relative(root, file).replace(/\\/g, "/");
  const text = fs.readFileSync(file, "utf8");
  const { functions } = findFunctions(text);
  for (const fn of functions) rows.push({ file: rel, ...fn });
}

const over = rows.filter((row) => row.lines > LIMIT).sort((a, b) => b.lines - a.lines);
const ordered = top > 0
  ? [...rows].sort((a, b) => b.lines - a.lines).slice(0, top)
  : [...rows].sort((a, b) => b.lines - a.lines);

if (!quiet) {
  console.log(`盘点 ${files.length} 个文件，${rows.length} 个方法定义（度量口径：剥离注释/字符串后大括号配对的行跨度）`);
  for (const row of ordered) {
    console.log(`${String(row.lines).padStart(5)} 行  code ${String(row.code).padStart(4)}  ${row.file}:${row.startLine}-${row.endLine}  ${row.name}`);
  }
}
console.log("");
console.log(`已拆分（与 pristine 不同，不再动）：${state.done.length} 个文件${state.done.length ? "：" + state.done.join(", ") : ""}`);
console.log(`> ${LIMIT} 行方法：${over.length} 个`);
for (const row of over) {
  console.log(`  ${row.lines} 行  code ${row.code}  ${row.file}:${row.startLine}-${row.endLine}  ${row.name}`);
}
process.exit(over.length === 0 ? 0 : 1);
