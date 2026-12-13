// 编译产物逐字节门禁（拆分回归用）
//   node Compiler/ObrCompiler/tools/golden-check.mjs --write   首次记录 examples/ 全部编译产物哈希
//   node Compiler/ObrCompiler/tools/golden-check.mjs           重新编译并与记录比对
//
// 对 examples/ 下每个 .obr 用 obrc.exe 编译，记录：
//   - 编译退出码与诊断首行（负例必须 compile-reject 且诊断逐字不变）；
//   - 编译产物二进制的 SHA-256（正例；纯结构重构必须逐字节一致）。
// 记录写在 tools/golden/examples-sha256.json（与 pristine/ 同为拆分对照依据）。
// 比对任一不一致即退出码 1；全部一致退出码 0。
//
// 调用方式与 regress.mjs 保持一致：从仓库根目录运行，输入路径带 Compiler/ObrCompiler/ 前缀，
// 产物写到临时目录，不落在 examples/ 里。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..", "..");        // 仓库根
const examplesDir = path.join(root, "Compiler/ObrCompiler/examples");
const obrc = path.join(root, "Compiler/ObrCompiler/obrc.exe");
const recordPath = path.join(here, "golden", "examples-sha256.json");
const write = process.argv.includes("--write");

const files = fs.readdirSync(examplesDir).filter((f) => f.endsWith(".obr")).sort();
const libDir = path.join(root, "Compiler/ObrCompiler/lib");
function extraLibsFor(file) {
  const source = fs.readFileSync(path.join(examplesDir, file), "utf8");
  const extra = [];
  if (source.includes("import obr.text.fmt")) {
    extra.push(path.join(libDir, "obr", "text", "fmt.obr"), path.join(libDir, "obr", "text", "text.obr"));
  }
  if (source.includes("import obr.sys.io")) {
    extra.push(path.join(libDir, "obr", "sys", "io.obr"), path.join(libDir, "obr", "sys", "print.obr"),
      path.join(libDir, "obr", "proc", "proc.obr"), path.join(libDir, "obr", "sys", "oct.obr"), path.join(libDir, "obr", "text", "text.obr"));
  }
  if (source.includes("import obr.sys.oct") && !source.includes("import obr.sys.io")) {
    extra.push(path.join(libDir, "obr", "sys", "oct.obr"));
  }
  return extra;
}
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "obrc-golden-"));
const outcomes = {};
for (const file of files) {
  const name = file.replace(/\.obr$/, "");
  const out = path.join(scratch, `${name}.bin`);
  const extra = extraLibsFor(file);
  const args = [`Compiler/ObrCompiler/examples/${file}`, ...extra];
  if (extra.length > 0) {
    args.push("-I", "ZerOS-PRO/Hardware/Memory", "-I", "ZerOS-PRO/Hardware/Motherboard");
  }
  const compile = spawnSync(obrc, [...args, "-o", out], { encoding: "utf8" });
  const diag = `${compile.stderr || ""}${compile.stdout || ""}`.trim().split(/\r?\n/)[0] || "";
  if (compile.status !== 0) {
    outcomes[name] = { status: "reject", diag };
    continue;
  }
  const bytes = fs.readFileSync(out);
  outcomes[name] = {
    status: "ok",
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}
fs.rmSync(scratch, { recursive: true, force: true });

if (write) {
  fs.mkdirSync(path.dirname(recordPath), { recursive: true });
  fs.writeFileSync(recordPath, JSON.stringify(outcomes, null, 2) + "\n", "utf8");
  console.log(`golden 记录已写：${path.relative(root, recordPath)}（${Object.keys(outcomes).length} 例）`);
  process.exit(0);
}
if (!fs.existsSync(recordPath)) {
  console.error("没有 golden 记录，先跑 --write");
  process.exit(2);
}
const golden = JSON.parse(fs.readFileSync(recordPath, "utf8"));
let bad = 0;
const names = [...new Set([...Object.keys(golden), ...Object.keys(outcomes)])].sort();
for (const name of names) {
  const before = golden[name];
  const after = outcomes[name];
  const same = JSON.stringify(before) === JSON.stringify(after);
  if (same) continue;
  bad += 1;
  console.log(`DIFF ${name}\n  golden : ${JSON.stringify(before)}\n  current: ${JSON.stringify(after)}`);
}
const neg = Object.entries(outcomes).filter(([n]) => n.startsWith("bad-"));
const negOk = neg.filter(([, v]) => v.status === "reject").length;
console.log(`对比 ${names.length} 例：${bad === 0 ? "编译产物逐字节一致" : `${bad} 例不一致`}；负例 ${negOk}/${neg.length} 编译期拒绝`);
process.exit(bad === 0 ? 0 : 1);
