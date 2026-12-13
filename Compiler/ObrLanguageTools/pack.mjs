// 白名单暂存，避免把测试语料、本地路径、其它版本的 VSIX 或共享工作树打进包。
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const stage = mkdtempSync(join(tmpdir(), "obr-tools-"));
try {
  const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
  delete pkg.scripts;
  for (const asset of ["src", "syntaxes", "codecs", "icons", "theme.json", "language.json", "README.md"]) {
    cpSync(join(here, asset), join(stage, asset), { recursive: true });
  }
  cpSync(resolve(here, "../../LICENSE"), join(stage, "LICENSE"));
  writeFileSync(join(stage, "package.json"), JSON.stringify(pkg, null, 2));
  writeFileSync(join(stage, ".vscodeignore"), "**/*.vsix\n**/*.test.js\n**/*.log\n");
  const args = ["package", "--no-dependencies", "--allow-missing-repository", "--out", "extension.vsix"];
  const windows = process.platform === "win32";
  execFileSync(windows ? "cmd.exe" : "vsce", windows ? ["/d", "/c", "vsce.cmd", ...args] : args,
    { cwd: stage, stdio: "inherit" });
  const output = join(here, `${pkg.name}-${pkg.version}.vsix`);
  cpSync(join(stage, "extension.vsix"), output);
  console.log(output);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
