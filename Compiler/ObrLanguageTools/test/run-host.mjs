// 不占用日常编辑器配置，不向用户的扩展目录安装任何东西。
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";
const cli = process.env.OBR_TEST_EDITOR || (windows ? join(process.env.ProgramFiles, "cursor", "Cursor.exe") : "code");
const compiler = process.env.OBRC || resolve(here, "../ObrCompiler", windows ? "obrc.exe" : "obrc");
// 某些命令行启动器会立即退出。支持在确认隔离宿主退出后，再收取同一轮结果并清理。
function collect(dir) {
  const marker = join(dir, "obr-smoke", "passed");
  if (dirname(dir) !== tmpdir() || !/^obr-extension-[\w-]{6}$/.test(basename(dir)) || !existsSync(marker)) {
    throw new Error("不是已完成的 Obr 宿主测试目录");
  }
  console.log("PASS", readFileSync(marker, "utf8"));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}
if (process.argv[2] === "--collect") {
  collect(resolve(process.argv[3]));
  process.exit(0);
}
const temp = mkdtempSync(join(tmpdir(), "obr-extension-"));
const folder = join(temp, "obr-smoke");
mkdirSync(folder);
writeFileSync(join(folder, "sample_api.mr"), "struct Pair { int left; int right; }\n/* 测试说明 */\ndeRfun sum(int x, int y): int;\n");
writeFileSync(join(folder, "sample.obr"), "import sample_api;\ndeRfun main(): int {\n  Pair p;\n  int a =p.left;\n  return sum(p.left, 2);\n}\n");
writeFileSync(join(temp, "preview.obr"), "#VERSION 2\ndeRfun main(): int { return 0; }\n");
const image = spawnSync(compiler, ["preview.obr", "-debug", "-o", "obr-smoke/preview"], { cwd: temp, stdio: "inherit" });
if (image.error || image.status !== 0) {
  console.error("宿主用例无法生成 ZBIN 预览样本：", image.error ?? image.status);
  process.exit(1);
}
const args = [
  "--new-window", "--disable-extensions", "--disable-updates", "--skip-welcome", "--skip-release-notes",
  `--user-data-dir=${join(temp, "user")}`, `--extensions-dir=${join(temp, "extensions")}`,
  `--extensionDevelopmentPath=${here}`, `--extensionTestsPath=${join(here, "test/host.js")}`, folder
];
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const res = spawnSync(cli, args, { cwd: temp, stdio: "inherit", timeout: 60000, env });
if (!existsSync(join(folder, "passed")) || res.status !== 0) {
  console.error("宿主用例未完成，隔离目录：", temp, res.error || res.status);
  process.exitCode = 1;
} else {
  collect(temp);
}
