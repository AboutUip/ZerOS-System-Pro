/**
 * 从源码验证工具链、隔离客根、ZBIN 整机与语言工具。所有必测入口随源码提供。
 * 只在内部创建的工作目录运行客根构建，绝不以用户正在使用的卷做测试。
 *
 * 用法：
 *   node Toolchain/gate.mjs             跑全部步骤；
 *   node Toolchain/gate.mjs --only 1,3  只跑子集（回归定位用）；
 *   node Toolchain/gate.mjs --list      只列步骤，不执行。
 * 退出码：全过 0；任一失败非 0；参数错误 2。
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const devRoot = process.env.ZEROS_DEV_ROOT
  ? path.resolve(process.env.ZEROS_DEV_ROOT)
  : path.join(repoRoot, "dev");

/** 步骤号保持稳定。源码检查与客根构建共用同批工具。 */
const STEPS = [
  {
    id: 1,
    name: "编译器构建与 ctest（仓库内）",
    run: () => process.platform === "win32"
      ? { file: "powershell", args: ["-ExecutionPolicy", "Bypass", "-File", "Compiler/ObrCompiler/build.ps1"], cwd: repoRoot }
      : { file: "bash", args: ["Compiler/ObrCompiler/build.sh"], cwd: repoRoot }
  },
  {
    id: 3,
    name: "ZBIN 客根全量构建与验证",
    run: () => ({ file: process.execPath, args: ["ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs", "--full", "--verify", "--root", env.ZEROS_GUEST_ROOT], cwd: repoRoot })
  },
  {
    id: 2,
    name: "工具链与协议回归",
    run: () => npmTest()
  },
  {
    id: 4,
    name: "ZBIN 整机启动、动态库、输入与文件读回",
    run: () => ({ file: process.execPath, args: ["Toolchain/zbin-system.test.mjs"], cwd: repoRoot })
  },
  {
    id: 5,
    name: "Obr Language Tools 测试（仓库内）",
    run: () => {
      const cwd = path.join(repoRoot, "Compiler/ObrLanguageTools");
      const tests = fs.readdirSync(path.join(cwd, "test")).filter(name => name.endsWith(".test.js")).sort();
      if (!tests.length) throw new Error("缺少 Obr Language Tools 测试");
      return { file: process.execPath, args: ["--test", ...tests.map(name => path.join("test", name))], cwd };
    }
  }
];

/** ② 跑真 npm test：npm run 里用 npm_execpath 直调，独立执行退回 PATH 上的 npm。 */
function npmTest() {
  const exec = process.env.npm_execpath;
  if (exec && /\.(c|m)?js$/.test(exec)) {
    return { file: process.execPath, args: [exec, "test"], cwd: here };
  }
  return { file: process.platform === "win32" ? "npm.cmd" : "npm", args: ["test"], cwd: here, shell: true };
}

function parseOnly(argv) {
  const at = argv.indexOf("--only");
  if (at < 0) return null;
  const spec = argv[at + 1];
  if (!spec) {
    process.stderr.write("--only 需要编号列表，例如 --only 1,3\n");
    process.exit(2);
  }
  const picked = [];
  for (const part of spec.split(",")) {
    const n = Number(part.trim());
    if (!Number.isInteger(n) || n < 1 || n > STEPS.length) {
      process.stderr.write(`--only 里的编号 ${part} 不在 1-${STEPS.length}\n`);
      process.exit(2);
    }
    if (!picked.includes(n)) picked.push(n);
  }
  return picked;
}

const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === "--list") {
  for (const step of STEPS) {
    console.log(`${step.id}  ${step.name}`);
  }
  process.exit(0);
}
if (argv.length && (argv.length !== 2 || argv[0] !== "--only")) {
  process.stderr.write("用法：node Toolchain/gate.mjs [--list | --only 1,3]\n");
  process.exit(2);
}
const only = parseOnly(argv);
// Preserve the numbered steps while using a single verified guest build for
// the source checks, browser run and any explicitly requested guest probes.
const chosen = STEPS.filter(step => !only || only.includes(step.id));
const env = { ...process.env };
if (chosen.some(step => step.id === 3)) {
  const runs = path.join(devRoot, "Debug", "gate");
  fs.mkdirSync(runs, { recursive: true });
  const work = fs.mkdtempSync(path.join(runs, "run-"));
  env.ZEROS_DEV_ROOT = work;
  env.ZEROS_GUEST_ROOT = path.join(work, "Root");
  process.stdout.write(`隔离客根：${env.ZEROS_GUEST_ROOT}\n`);
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

const results = [];
for (const step of chosen) {
  process.stdout.write(`\n▶ [${step.id}/${STEPS.length}] ${step.name}\n`);
  const started = Date.now();
  const cmd = step.run();
  const proc = spawnSync(cmd.file, cmd.args, {
    cwd: cmd.cwd || repoRoot,
    env,
    stdio: "inherit",
    shell: cmd.shell === true
  });
  const ms = Date.now() - started;
  const ok = proc.status === 0;
  results.push({ step, ms, ok, status: proc.status, error: proc.error });
  if (!ok) {
    if (proc.error) process.stderr.write(`启动失败：${proc.error.message}\n`);
    process.stderr.write(`\n✗ [${step.id}] 第 ${step.id} 件「${step.name}」失败` +
      `（${proc.error ? "启动失败" : `退出码 ${String(proc.status)}`}，耗时 ${seconds(ms)}）\n`);
    break;
  }
  process.stdout.write(`✓ [${step.id}] 通过（${seconds(ms)}）\n`);
}

process.stdout.write("\n门禁汇总：\n");
for (const { step, ms, ok } of results) {
  process.stdout.write(`  ${ok ? "通过" : "失败"}  [${step.id}] ${step.name}  ${seconds(ms)}\n`);
}
const failed = results.find((item) => !item.ok);
if (failed) {
  process.stderr.write(`门禁失败：第 ${failed.step.id} 件「${failed.step.name}」\n`);
  process.exit(1);
}
const scope = results.length === STEPS.length ? "全部门禁通过" : "所选子集通过";
process.stdout.write(`${scope}（${results.length}/${STEPS.length}）\n`);
