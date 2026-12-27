/**
 * 五件套一键门禁（Toolchain/gate.mjs，Toolchain 下 npm run gate）。
 *
 * 五件套是什么（顺序即执行顺序，任一失败立即以非 0 退出并标注是哪一件）：
 *   ① 编译器构建与 ctest：仓库内 build.ps1 / build.sh；
 *   ② Toolchain npm test：check-consistency + ztrace-corpus 语料表 + repo-checks
 *      + protocol-check + lint-SKILL 单源一致性；
 *   ③ 客根映像：node ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs；
 *   ④ m2d 探针 9 例：$ZEROS_DEV_ROOT/Debug/plan2/m2d-record-probe.mjs——本地探针，缺失时跳过；
 *   ⑤ Obr Language Tools 测试：仓库内 node --test。
 *
 * 本地探针根目录：环境变量 ZEROS_DEV_ROOT；未设置时沿用仓库根已忽略的默认本地目录。
 * 探针目录属于本地工作区，不随仓库交付，干净克隆会自动跳过第 4 件。
 *
 * 何时必须跑：任何编译器（Compiler/ObrCompiler）、内核（ZerOS-PRO/Kernel 等）、宿主
 * （ZerOS-PRO/Hardware/Nas/Server 等）改动后，合入前必须五件套全绿。语言表面变更还要
 * 同一轮同步插件（tmLanguage / semanticTokens / hoverDocs / compilerLint）与
 * SKILL / README，再跑本门禁。
 *
 * 用法：
 *   node Toolchain/gate.mjs           顺序跑全部五件；
 *   node Toolchain/gate.mjs --only 1,3  只跑子集（回归定位用），编号 1-5，逗号分隔；
 *   node Toolchain/gate.mjs --list      只列五件的编号与命令，不执行。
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

/** 五件套的命令清单。cwd 除②在 Toolchain 外都是仓库根。probe 相对 devRoot。 */
const STEPS = [
  {
    id: 1,
    name: "编译器构建与 ctest（仓库内）",
    run: () => process.platform === "win32"
      ? { file: "powershell", args: ["-ExecutionPolicy", "Bypass", "-File", "Compiler/ObrCompiler/build.ps1"], cwd: repoRoot }
      : { file: "bash", args: ["Compiler/ObrCompiler/build.sh"], cwd: repoRoot }
  },
  {
    id: 2,
    name: "Toolchain npm test（consistency + 语料表 + repo-checks + protocol-check + lint-SKILL 一致性）",
    run: () => npmTest()
  },
  {
    id: 3,
    name: "客根映像 build-guest.mjs",
    run: () => ({ file: process.execPath, args: ["ZerOS-PRO/Hardware/Nas/Server/build-guest.mjs"], cwd: repoRoot })
  },
  {
    id: 4,
    name: "m2d 探针（本地探针，缺失时跳过）",
    probe: "Debug/plan2/m2d-record-probe.mjs",
    run: (probe) => ({ file: process.execPath, args: [probe], cwd: repoRoot })
  },
  {
    id: 5,
    name: "Obr Language Tools 测试（仓库内）",
    run: () => ({
      file: process.execPath,
      args: [
        "--test",
        "Compiler/ObrLanguageTools/test/language.test.js",
        "Compiler/ObrLanguageTools/test/compiler.test.js"
      ],
      cwd: repoRoot
    })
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
if (argv.includes("--list")) {
  for (const step of STEPS) {
    console.log(`${step.id}  ${step.name}`);
  }
  process.exit(0);
}
const only = parseOnly(argv);
const chosen = only ? STEPS.filter((step) => only.includes(step.id)) : STEPS;

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

const results = [];
for (const step of chosen) {
  const probe = step.probe ? path.join(devRoot, step.probe) : null;
  if (probe !== null && !fs.existsSync(probe)) {
    process.stdout.write(
      `\n↷ [${step.id}/${STEPS.length}] 跳过：${probe} 不存在（本地探针不随仓库交付；` +
      "可设置 ZEROS_DEV_ROOT 指向本地工作区）\n"
    );
    results.push({ step, ms: 0, ok: true, skipped: true });
    continue;
  }
  process.stdout.write(`\n▶ [${step.id}/${STEPS.length}] ${step.name}\n`);
  const started = Date.now();
  const cmd = step.run(probe);
  const proc = spawnSync(cmd.file, cmd.args, {
    cwd: cmd.cwd || repoRoot,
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
for (const { step, ms, ok, skipped } of results) {
  process.stdout.write(`  ${skipped ? "跳过" : ok ? "过" : "挂"}  [${step.id}] ${step.name}  ${seconds(ms)}\n`);
}
const failed = results.find((item) => !item.ok);
if (failed) {
  process.stderr.write(`门禁失败：第 ${failed.step.id} 件「${failed.step.name}」\n`);
  process.exit(1);
}
const skippedCount = results.filter((item) => item.skipped).length;
process.stdout.write(`五件套全过（跑了 ${results.length - skippedCount}/${STEPS.length} 件，跳过 ${skippedCount} 件）\n`);
