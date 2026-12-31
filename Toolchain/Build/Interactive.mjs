/**
 * 生成当前交互环境的用户态制品。不碰固件、内核、用户数据或旧版备份。
 * 只把源码库加入编译单元；#DYN 的库保留调用点，由客机装入时解析。
 * 先在同卷临时目录完成整批编译和导入检查，失败不发布半套映像。
 */
import { execFile } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { promisify } from "node:util";
import { availableParallelism } from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { guestTargets, paths } from "./Plan.mjs";
import { copyFonts, installVim, seedProfile } from "../../ZerOS-PRO/Hardware/Nas/Server/provision.mjs";

const exec = promisify(execFile);
const p = paths(fileURLToPath(new URL("../../", import.meta.url)));
const resource = path.join(p.product, "Resource");
const bin = path.join(resource, "Bin");
const user = path.join(resource, "User", "Pie");
const compiler = path.join(p.compiler, process.platform === "win32" ? "obrc.exe" : "obrc");
const dynamic = new Set(["obr.sys.print", "obr.sys.io", "obr.sys.oct", "obr.fs.path", "obr.text.line", "netlib", "curl"]);
const include = [p.memory, p.board, p.nic, p.curl, p.time, user, bin, path.join(bin, "lib"), p.lib];
const source = file => fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "");
const imports = file => [...source(file).matchAll(/^\s*import\s+([\w.]+)\s*;/gmu)].map(m => m[1]);
const lib = name => path.join(p.lib, ...name.split(".")) + ".obr";
// 交互程序使用与整卷构建相同的源顺序、导入选择和链接参数。
const planned = new Map(guestTargets(p.repoRoot)
  .filter(t => ["os/sh", "bin/sh", "bin/nc", "bin/ps", "bin/top", "app/vim", "app/pi", "lib/obr.text.line", "lib/obr.proc.exit", "lib/netlib", "lib/curl"].includes(t.id))
  .map(t => [t.linkFlags.includes("-shared") ? t.id + ".zdll" : t.id, t]));
const targets = new Map([...planned].map(([id, target]) => [id, target.sources]));
for (const file of fs.readdirSync(bin).sort()) {
  if (file.endsWith(".obr") && /\bdeRfun\s+main\s*\(/u.test(source(path.join(bin, file)))) {
    targets.set("bin/" + file.slice(0, -4), [path.join(bin, file)]);
  }
}
for (const name of dynamic) {
  if (!targets.has(`lib/${name}.zdll`)) targets.set(`lib/${name}.zdll`, [lib(name)]);
}

function units(files, shared) {
  const all = new Set(files);
  const linked = !shared && files.some(file => /^#DYN\b/mu.test(source(file)));
  for (const file of all) {
    for (const name of imports(file)) {
      if (linked && dynamic.has(name)) continue;
      if (name === "obr.draw.font") continue;
      if (name === "obr.sys") {
        all.add(path.join(user, "obr.sys.obr"));
      } else if (name === "arg") {
        all.add(path.join(bin, "lib", "argblock.obr"));
      } else if (name === "nic") {
        all.add(path.join(p.nic, "niclib.obr"));
      } else if (name === "netlib") {
        all.add(path.join(p.nic, "netlib.obr"));
      } else if (name === "curl") {
        all.add(path.join(p.curl, "curl.obr"));
      } else if (name.startsWith("obr.")) {
        if (fs.existsSync(lib(name))) all.add(lib(name));
      } else {
        for (const dir of [path.join(bin, "lib"), p.nic, p.time]) {
          const impl = path.join(dir, `${name}.obr`);
          if (fs.existsSync(impl)) all.add(impl);
        }
      }
    }
  }
  return [...all];
}

// 编译成功仍可能把缺失的源码函数悄悄写成导入，不能在用户第一次调用时才停在 halt。
function checkImports(file) {
  const b = fs.readFileSync(file);
  if (b.toString("ascii", 0, 4) !== "ZPB1") throw new Error(`unexpected program format: ${file}`);
  if (b.readUInt16LE(4) !== 3) return;
  let pos = 16 + b.readUInt32LE(12);
  const exports = b.readUInt32LE(pos + 4);
  const count = b.readUInt32LE(pos + 8);
  pos += 16;
  const name = () => {
    const n = b.readUInt8(pos++);
    const start = pos;
    pos += n;
    return b.toString("utf8", start, pos);
  };
  for (let i = 0; i < exports; ++i) { name(); pos += 4; }
  for (let i = 0; i < count; ++i) {
    const symbol = name();
    const module = name();
    if (!dynamic.has(module) && !planned.has(`lib/${module}.zdll`)) throw new Error(`unlinked source: ${module} (${symbol})`);
    pos += 4;
  }
}

const args = process.argv.slice(2);
const selected = args.filter(arg => !arg.startsWith("--"));
const batch = selected.length ? selected : [...targets.keys()];
for (const name of batch) if (!targets.has(name)) throw new Error(`unknown target: ${name}`);
const temp = fs.mkdtempSync(path.join(p.root, ".interactive-"));
const failures = [];
let next = 0;
async function worker() {
  while (next < batch.length) {
    const name = batch[next++];
    const dest = path.join(temp, name);
    const shared = name.endsWith(".zdll");
    const target = planned.get(name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      const sources = target?.sources ?? units(targets.get(name), shared);
      // PIE 和共享库都以 UserSpAtBits 为栈指针单元。普通 ZPB1 即使有导入也可能
      // 使用 CompilerSpAtBits；这两种栈布局不能通过补齐几个重定位项混用。
      const flags = target?.flags ?? [shared ? "-shared" : "-pie", "-slot", "0", ...include.flatMap(dir => ["-I", dir])];
      await exec(compiler, [...sources, "--legacy", ...flags, "-o", dest], { windowsHide: true });
      if (!shared) checkImports(dest);
    } catch (error) {
      failures.push([name, (error.stderr || error.stdout || error.message).trim()]);
    }
  }
}
try {
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), batch.length) }, worker));
  if (failures.length) {
    for (const [name, message] of failures.sort()) console.error(name, message);
    process.exitCode = 1;
  } else if (!args.includes("--check")) {
    // 交互构建也必须提供客机字体及许可；只同步字体，不重置其它 NAS 内容。
    if (batch.includes("os/sh")) { copyFonts(); seedProfile(); }
    for (const name of batch) {
      fs.mkdirSync(path.dirname(path.join(p.root, name)), { recursive: true });
      fs.renameSync(path.join(temp, name), path.join(p.root, name));
      if (fs.existsSync(path.join(temp, name + '.obrmeta'))) fs.renameSync(path.join(temp, name + '.obrmeta'), path.join(p.root, name + '.obrmeta'));
    }
    if (batch.includes("app/vim")) installVim();
  }
  console.log(`interactive: ${batch.length - failures.length}/${batch.length} compiled, ${failures.length} failed`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
