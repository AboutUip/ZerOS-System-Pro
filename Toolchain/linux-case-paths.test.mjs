/**
 * Linux case-sensitive path regression.
 *
 * Windows treats ZerOS-PRO/ZEROS-PRO and Foo.ts/foo.ts as the same path, so
 * wrong casing can pass local tests and fail on Linux. This check walks the
 * real directory entries with exact string comparisons instead of fs.existsSync:
 *
 * - executable/build source paths (JS/TS/MJS/CMake/shell/PS1 and package config)
 *   must reference the real ZerOS-PRO directory and its existing segments with
 *   exact case;
 * - static relative imports/exports/requires in JS/TS/MJS must resolve with
 *   exact case through the actual filesystem;
 * - C/C++ quoted #include files and CMake source/test fixture paths under
 *   Compiler/ObrCompiler must keep exact case.
 *
 * All checks use Node built-ins only and behave the same on Windows and Linux.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const product = path.join(repo, "ZerOS-PRO");
const productName = "ZerOS-PRO";

const skipDirs = new Set(["node_modules", ".git", "zoneinfo", "dev"]);
const skipPrefixes = [
  "ZerOS-PRO/Hardware/Nas/Root/",
  "ZerOS-PRO/Hardware/Nic/Server/target/",
  "Compiler/ObrCompiler/build/",
  "Compiler/ObrCompiler/out/",
  "Compiler/Installer/work/",
  "Compiler/Installer/out/",
  "Toolchain/Dist/",
  "Toolchain/Zap/",
  "Toolchain/.vite/",
];
const codeExts = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts"]);
const scriptExts = new Set([".sh", ".bash", ".ps1", ".bat", ".cmd", ".cmake"]);
const configNames = new Set(["CMakeLists.txt", "CMakePresets.json", "package.json", "tsconfig.json", "tsconfig.node.json"]);
const binaryExts = new Set([".png", ".jpg", ".jpeg", ".gif", ".ttf", ".otf", ".woff", ".woff2", ".ico", ".exe", ".dll", ".so", ".a", ".o", ".obj", ".lib", ".bin", ".zip", ".gz", ".xz", ".bz2", ".pdf", ".wasm", ".class", ".jar", ".zlo", ".zbin", ".zap", ".obrmeta", ".zdll", ".pyc"]);

function listEntries(dir) {
  try {
    return new Set(fs.readdirSync(dir));
  } catch {
    return null;
  }
}

/** Return the first existing segment whose case differs, or null when exact/missing. */
function caseMismatch(baseDir, segments) {
  let cur = baseDir;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") continue;
    const entries = listEntries(cur);
    if (entries === null) return null;
    if (entries.has(seg)) {
      cur = path.join(cur, seg);
      continue;
    }
    const actual = [...entries].find((name) => name.toLowerCase() === seg.toLowerCase());
    if (actual === undefined) return null;
    return {
      at: path.relative(repo, cur).split(path.sep).join("/") || ".",
      segment: seg,
      actual,
    };
  }
  return null;
}

function exactExists(absPath) {
  const resolved = path.resolve(absPath);
  const root = path.parse(resolved).root;
  const segments = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let cur = root;
  for (const seg of segments) {
    const entries = listEntries(cur);
    if (entries === null || !entries.has(seg)) return false;
    cur = path.join(cur, seg);
  }
  return true;
}

function walk(dir, files) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(repo, full).split(path.sep).join("/");
    if (ent.isDirectory()) {
      if (skipDirs.has(ent.name)) continue;
      if (skipPrefixes.some((prefix) => (rel + "/").startsWith(prefix))) continue;
      walk(full, files);
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      if (binaryExts.has(ext)) continue;
      const stat = fs.statSync(full);
      if (stat.size > 3 * 1024 * 1024) continue;
      const bytes = fs.readFileSync(full);
      if (bytes.includes(0)) continue;
      files.push({ full, rel, name: ent.name, ext, text: bytes.toString("utf8") });
    }
  }
}

function isExecutableSource(file) {
  if (file.rel.startsWith("Documents/")) return false;
  if (file.ext === ".md" || file.ext === ".markdown") return false;
  if (file.ext === ".obr" || file.ext === ".mr") return false;
  return codeExts.has(file.ext) || scriptExts.has(file.ext) || configNames.has(file.name);
}

/** Mask comments while keeping string/template contents (needed to inspect paths in code). */
function maskCodeComments(text) {
  const out = [...text];
  const blank = (from, to) => {
    for (let k = from; k < Math.min(to, out.length); k += 1) {
      if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
    }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const start = i;
      while (i < text.length && text[i] !== "\n") i += 1;
      blank(start, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i = Math.min(text.length, i + 2);
      blank(start, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") i += 2;
        else i += 1;
      }
      i = Math.min(text.length, i + 1);
      continue;
    }
    if (ch === "`") {
      i += 1;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "\\") i += 2;
        else i += 1;
      }
      i = Math.min(text.length, i + 1);
      continue;
    }
    if (ch === "/") {
      let j = i - 1;
      while (j >= 0 && /\s/.test(text[j])) j -= 1;
      const prev = j >= 0 ? text[j] : "";
      const wordMatch = /([A-Za-z_$][\w$]*)$/.exec(text.slice(Math.max(0, j - 12), j + 1));
      const prevWord = wordMatch === null ? "" : wordMatch[1];
      const regexAllowed = prev === "" || "(,=:[!&|?{};+-*%^~<>".includes(prev)
        || ["return", "typeof", "case", "throw", "switch", "else", "do", "in", "of", "new", "delete", "void"].includes(prevWord);
      if (regexAllowed) {
        const start = i;
        i += 1;
        let inClass = false;
        while (i < text.length && text[i] !== "\n") {
          if (text[i] === "\\") {
            i += 2;
            continue;
          }
          if (text[i] === "[") inClass = true;
          else if (text[i] === "]") inClass = false;
          else if (text[i] === "/" && !inClass) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < text.length && /[a-z]/i.test(text[i])) i += 1;
        blank(start, i);
        continue;
      }
    }
    i += 1;
  }
  return out.join("");
}

/** Mask JS/TS comments and template literal bodies for static import scanning. */
function maskCodeForImports(text) {
  const out = [...text];
  const blank = (from, to) => {
    for (let k = from; k < Math.min(to, out.length); k += 1) {
      if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
    }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "/") {
      const start = i;
      while (i < text.length && text[i] !== "\n") i += 1;
      blank(start, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i = Math.min(text.length, i + 2);
      blank(start, i);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") i += 2;
        else i += 1;
      }
      i = Math.min(text.length, i + 1);
      continue;
    }
    if (ch === "`") {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== "`") {
        if (text[i] === "\\") i += 2;
        else i += 1;
      }
      i = Math.min(text.length, i + 1);
      blank(start, i);
      continue;
    }
    if (ch === "/") {
      let j = i - 1;
      while (j >= 0 && /\s/.test(text[j])) j -= 1;
      const prev = j >= 0 ? text[j] : "";
      const wordMatch = /([A-Za-z_$][\w$]*)$/.exec(text.slice(Math.max(0, j - 12), j + 1));
      const prevWord = wordMatch === null ? "" : wordMatch[1];
      const regexAllowed = prev === "" || "(,=:[!&|?{};+-*%^~<>".includes(prev)
        || ["return", "typeof", "case", "throw", "switch", "else", "do", "in", "of", "new", "delete", "void"].includes(prevWord);
      if (regexAllowed) {
        const start = i;
        i += 1;
        let inClass = false;
        while (i < text.length && text[i] !== "\n") {
          if (text[i] === "\\") {
            i += 2;
            continue;
          }
          if (text[i] === "[") inClass = true;
          else if (text[i] === "]") inClass = false;
          else if (text[i] === "/" && !inClass) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < text.length && /[a-z]/i.test(text[i])) i += 1;
        blank(start, i);
        continue;
      }
    }
    i += 1;
  }
  return out.join("");
}

/** Mask # comments outside quotes for shell/CMake/PowerShell scripts. */
function maskHashComments(text) {
  const out = [...text];
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === "\\" && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") {
        out[i] = " ";
        i += 1;
      }
    }
  }
  return out.join("");
}

/** Tokenize JS/TS well enough to find import/export/require specifiers outside strings/comments/templates. */
function tokenizeCode(text) {
  const tokens = [];
  let line = 1;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") line += 1;
        i += 1;
      }
      i = Math.min(n, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      i += 1;
      let value = "";
      while (i < n && text[i] !== quote) {
        if (text[i] === "\\" && i + 1 < n) {
          value += text[i + 1];
          if (text[i + 1] === "\n") line += 1;
          i += 2;
        } else {
          value += text[i];
          if (text[i] === "\n") line += 1;
          i += 1;
        }
      }
      i = Math.min(n, i + 1);
      tokens.push({ type: "str", value, line: startLine });
      continue;
    }
    if (ch === "`") {
      const startLine = line;
      i += 1;
      while (i < n && text[i] !== "`") {
        if (text[i] === "\\") i += 2;
        else {
          if (text[i] === "\n") line += 1;
          i += 1;
        }
      }
      i = Math.min(n, i + 1);
      tokens.push({ type: "template", value: "", line: startLine });
      continue;
    }
    if (ch === "/") {
      let j = i - 1;
      while (j >= 0 && /\s/.test(text[j])) j -= 1;
      const prev = j >= 0 ? text[j] : "";
      const prevToken = tokens[tokens.length - 1];
      const prevWord = prevToken !== undefined && prevToken.type === "id" ? prevToken.value : "";
      const regexAllowed = prev === "" || "(,=:[!&|?{};+-*%^~<>".includes(prev)
        || ["return", "typeof", "case", "throw", "switch", "else", "do", "in", "of", "new", "delete", "void"].includes(prevWord);
      if (regexAllowed) {
        i += 1;
        let inClass = false;
        while (i < n && text[i] !== "\n") {
          if (text[i] === "\\") {
            i += 2;
            continue;
          }
          if (text[i] === "[") inClass = true;
          else if (text[i] === "]") inClass = false;
          else if (text[i] === "/" && !inClass) {
            i += 1;
            break;
          }
          i += 1;
        }
        while (i < n && /[a-z]/i.test(text[i])) i += 1;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < n && /[\w$]/.test(text[i])) i += 1;
      tokens.push({ type: "id", value: text.slice(start, i), line });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i += 1;
      while (i < n && /[\w.]/.test(text[i])) i += 1;
      tokens.push({ type: "num", value: "", line });
      continue;
    }
    tokens.push({ type: "punct", value: ch, line });
    i += 1;
  }
  return tokens;
}

function extractModuleSpecifiers(text) {
  const masked = maskCodeForImports(text);
  const tokens = tokenizeCode(masked);
  const specs = [];
  const statementEnd = new Set(["import", "export", "const", "let", "var", "function", "class"]);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "id") continue;
    if (token.value === "import") {
      const next = tokens[i + 1];
      if (next !== undefined && next.type === "punct" && next.value === "(") {
        const arg = tokens[i + 2];
        if (arg !== undefined && arg.type === "str") specs.push({ spec: arg.value, line: arg.line });
        continue;
      }
      if (next !== undefined && next.type === "str") {
        specs.push({ spec: next.value, line: next.line });
        continue;
      }
      for (let j = i + 1; j < Math.min(tokens.length, i + 400); j += 1) {
        const hit = tokens[j];
        if (hit.type === "punct" && hit.value === ";") break;
        if (hit.type === "id" && hit.value === "from" && tokens[j + 1]?.type === "str") {
          specs.push({ spec: tokens[j + 1].value, line: tokens[j + 1].line });
          break;
        }
        if (j > i + 1 && hit.type === "id" && statementEnd.has(hit.value)) break;
      }
    } else if (token.value === "export") {
      for (let j = i + 1; j < Math.min(tokens.length, i + 400); j += 1) {
        const hit = tokens[j];
        if (hit.type === "punct" && hit.value === ";") break;
        if (hit.type === "id" && hit.value === "from" && tokens[j + 1]?.type === "str") {
          specs.push({ spec: tokens[j + 1].value, line: tokens[j + 1].line });
          break;
        }
        if (hit.type === "id" && statementEnd.has(hit.value)) break;
      }
    } else if (token.value === "require") {
      if (tokens[i + 1]?.type === "punct" && tokens[i + 1].value === "("
        && tokens[i + 2]?.type === "str"
        && tokens[i + 3]?.type === "punct" && tokens[i + 3].value === ")") {
        specs.push({ spec: tokens[i + 2].value, line: tokens[i + 2].line });
      }
    }
  }
  return specs;
}

function resolveRelativeImport(file, spec) {
  const base = path.resolve(path.dirname(file.full), spec);
  const targetRel = path.relative(repo, base).split(path.sep).join("/");
  if (targetRel.startsWith("../")) return { skip: true };
  if (targetRel.includes("node_modules/")) return { skip: true };
  const extension = path.extname(spec).toLowerCase();
  const knownExtensions = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", ".json"]);
  const candidates = [base];
  if (!knownExtensions.has(extension)) {
    for (const suffix of [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx", ".json", "/index.ts", "/index.tsx", "/index.js", "/index.mjs", "/index.json"]) {
      candidates.push(base + suffix);
    }
  }
  let hint = null;
  for (const candidate of candidates) {
    if (exactExists(candidate)) return { ok: true };
    if (hint === null) {
      const rel = path.relative(repo, candidate).split(path.sep).join("/");
      const mismatch = caseMismatch(repo, rel.split("/"));
      if (mismatch !== null) hint = `segment "${mismatch.segment}" should be "${mismatch.actual}" under "${mismatch.at}"`;
    }
  }
  return { ok: false, hint, target: targetRel };
}

const files = [];
walk(repo, files);

assert.ok(listEntries(repo).has(productName), `repository root must contain ${productName} with exact case`);
assert.ok(exactExists(product), `${productName} directory must exist`);

const failures = [];
const addFailure = (message) => {
  if (!failures.includes(message)) failures.push(message);
};

const pathScanFiles = files.filter((file) => file.rel !== "Toolchain/linux-case-paths.test.mjs" && isExecutableSource(file));

for (const file of pathScanFiles) {
  let scanned = file.text;
  if (codeExts.has(file.ext)) scanned = maskCodeComments(scanned);
  else if (scriptExts.has(file.ext) || configNames.has(file.name)) scanned = maskHashComments(scanned);

  const lines = scanned.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNo = index + 1;
    const re = /zeros-pro/gi;
    let match;
    while ((match = re.exec(line)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const prev = start > 0 ? line[start - 1] : "";
      const next = end < line.length ? line[end] : "";
      const followedBySeparator = next === "/" || next === "\\";
      const before = start > 1 ? line[start - 2] : "";
      const bareQuotedLiteral = (prev === '"' || prev === "'" || prev === "`")
        && next === prev
        && (before === "" || /[\s([{:;,=]/.test(before));
      const trailingDirectory = (prev === "/" || prev === "\\")
        && (next === "" || /[\s"'`),;\]}]/.test(next));
      if (!followedBySeparator && !bareQuotedLiteral && !trailingDirectory) continue;

      if (match[0] !== productName) {
        addFailure(`${file.rel}:${lineNo}: path segment "${match[0]}" should be "${productName}"`);
        continue;
      }

      let token = line.slice(start);
      const stop = token.search(/[^A-Za-z0-9_.$@{}\\/~*\-]/);
      if (stop >= 0) token = token.slice(0, stop);
      const dynamic = token.search(/\$\{|\$[A-Za-z_@]|%[A-Za-z_]+%|\*/);
      if (dynamic >= 0) token = token.slice(0, dynamic);
      const segments = token.replaceAll("\\", "/").split("/").filter(Boolean);
      const mismatch = caseMismatch(repo, segments);
      if (mismatch !== null) {
        addFailure(`${file.rel}:${lineNo}: path "${token}" has segment "${mismatch.segment}" but filesystem has "${mismatch.actual}" under "${mismatch.at}"`);
      }
    }
  }

  if (codeExts.has(file.ext)) {
    for (const { spec, line } of extractModuleSpecifiers(file.text)) {
      if (!(spec.startsWith("./") || spec.startsWith("../"))) continue;
      const resolved = resolveRelativeImport(file, spec);
      if (resolved.skip) continue;
      if (resolved.ok) continue;
      if (resolved.hint !== null && resolved.hint !== undefined) {
        addFailure(`${file.rel}:${line}: import "${spec}" has case mismatch: ${resolved.hint}`);
      } else {
        addFailure(`${file.rel}:${line}: import "${spec}" does not resolve to an exact file (${resolved.target})`);
      }
    }
  }

  if (scriptExts.has(file.ext) || configNames.has(file.name)) {
    const rootNames = ["zeros-pro", "compiler", "toolchain", "driver", "release", "documents"];
    const tokenRe = /[A-Za-z0-9_.${}@~*/\\-]+(?:[\\/][A-Za-z0-9_.${}@~*/\\-]+)+/g;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      let match;
      tokenRe.lastIndex = 0;
      while ((match = tokenRe.exec(line)) !== null) {
        let token = match[0].replaceAll("\\", "/");
        if (token.toLowerCase().includes("zeros-pro")) continue; // covered above from the ZerOS-PRO segment
        const dynamic = token.search(/\$\{|\$[A-Za-z_@]|%[A-Za-z_]+%|\*/);
        if (dynamic >= 0) token = token.slice(0, dynamic);
        if (token.startsWith("./")) token = token.slice(2);
        else if (token.startsWith("../")) continue;
        else if (token.startsWith("$") || token.startsWith("%")) {
          const slash = token.indexOf("/");
          if (slash < 0) continue;
          token = token.slice(slash + 1);
        }
        const segments = token.split("/").filter(Boolean);
        if (segments.length < 2) continue;
        const first = segments[0].toLowerCase();
        if (rootNames.includes(first)) {
          const mismatch = caseMismatch(repo, segments);
          if (mismatch !== null) addFailure(`${file.rel}:${index + 1}: path "${match[0]}" has segment "${mismatch.segment}" but filesystem has "${mismatch.actual}" under "${mismatch.at}"`);
        }
      }
    }
  }
}

/* C/C++ quoted includes used to compile Compiler/ObrCompiler. */
const compilerRoot = path.join(repo, "Compiler", "ObrCompiler");
const cppExts = new Set([".cpp", ".cc", ".cxx", ".h", ".hpp", ".hh"]);
for (const file of files) {
  if (!file.rel.startsWith("Compiler/ObrCompiler/")) continue;
  if (!cppExts.has(file.ext)) continue;
  const lines = file.text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s*#\s*include\s*"([^"]+)"/.exec(lines[index]);
    if (match === null) continue;
    const include = match[1];
    const bases = [path.dirname(file.full), path.join(compilerRoot, "src"), compilerRoot];
    let found = false;
    let hint = null;
    for (const base of bases) {
      const candidate = path.resolve(base, include);
      if (exactExists(candidate)) {
        found = true;
        break;
      }
      if (hint === null) {
        const rel = path.relative(repo, candidate).split(path.sep).join("/");
        if (!rel.startsWith("../")) {
          const mismatch = caseMismatch(repo, rel.split("/"));
          if (mismatch !== null) hint = `segment "${mismatch.segment}" should be "${mismatch.actual}" under "${mismatch.at}"`;
        }
      }
    }
    if (!found) {
      addFailure(`${file.rel}:${index + 1}: #include "${include}" unresolved${hint === null ? "" : ` (${hint})`}`);
    }
  }
}

/* CMake source lists and test fixture paths under Compiler/ObrCompiler. */
for (const file of files) {
  if (!file.rel.startsWith("Compiler/ObrCompiler/")) continue;
  if (file.ext !== ".cmake" && file.name !== "CMakeLists.txt") continue;
  const lines = file.text.split(/\r?\n/);
  const vars = new Map([
    ["SOURCE", compilerRoot],
    ["CMAKE_CURRENT_SOURCE_DIR", compilerRoot],
    ["REPO", repo],
  ]);
  for (const line of lines) {
    const setMatch = /^\s*set\((\w+)\s+"?\$\{(SOURCE|CMAKE_CURRENT_SOURCE_DIR|REPO)\}\/([^")]+)"?\)/.exec(line);
    if (setMatch !== null) vars.set(setMatch[1], path.join(vars.get(setMatch[2]), setMatch[3]));
  }
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const tokenRe = /[A-Za-z0-9_.${}@~*/\\-]+/g;
    let match;
    while ((match = tokenRe.exec(line)) !== null) {
      const token = match[0];
      let candidate = null;
      const varMatch = /^\$\{(\w+)\}\/(.+)$/.exec(token);
      if (varMatch !== null && vars.has(varMatch[1])) {
        let tail = varMatch[2];
        const dynamic = tail.search(/\$\{|\*/);
        if (dynamic >= 0) tail = tail.slice(0, dynamic);
        tail = tail.replace(/[),;]+$/g, "").replace(/\/+$/g, "");
        if (tail.length > 0) candidate = path.join(vars.get(varMatch[1]), tail);
      } else if (/\.(?:cpp|cc|cxx|h|hpp|hh|cmake|obr|mr)$/.test(token) && !token.startsWith("$") && !token.includes("${")) {
        candidate = path.join(compilerRoot, token);
      }
      if (candidate === null) continue;
      if (exactExists(candidate)) continue;
      const rel = path.relative(repo, candidate).split(path.sep).join("/");
      if (rel.startsWith("../")) continue;
      const mismatch = caseMismatch(repo, rel.split("/"));
      if (mismatch !== null) {
        addFailure(`${file.rel}:${index + 1}: CMake path "${token}" has segment "${mismatch.segment}" but filesystem has "${mismatch.actual}" under "${mismatch.at}"`);
      }
    }
  }
}

assert.deepEqual(failures, [], `case-sensitive path mismatches:\n${failures.slice(0, 40).join("\n")}`);
console.log(`linux-case-paths: ${pathScanFiles.length} source/script files checked; ZerOS-PRO paths, relative imports, C++ includes, CMake paths exact-case ok`);
