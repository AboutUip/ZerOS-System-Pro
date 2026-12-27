/**
 * 客机 NAS 库的 list/release 入口至少要被真实 obrc 编译进 offer。
 * 运行路径放在仓库内 ASCII 目录，避免 Windows 临时目录含非 ASCII 字符时 obrc 的路径限制。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const work = path.join(repo, "dev", "tmp", `nas-guest-${String(process.pid)}`);
const source = path.join(work, "list.obr");
const image = path.join(work, "list.bin");
fs.mkdirSync(work, { recursive: true });
try {
  fs.writeFileSync(source, `#VERSION 2
import obr.sys.nas;

deRfun main(): int {
  long snapshot = 0L;
  long next = 0L;
  long ended = 0L;
  long got = 0L;
  var[span[byte]] buf = span[byte](1048576L, 4096L);
  long total = 0L;
  long body = 0L;
  long status = obr::nas::listAt(1048576L, 0L, 0L, 4071L, buf, &snapshot, &next, &ended, &total, &body);
  if (status != 0L) return (int)status;
  if (snapshot < 1L || next < 0L || total < 0L) return 90;
  long kind = 0L;
  long size = 0L;
  long stat = obr::nas::stat64("/", &kind, &size);
  if (stat != 0L || kind != 2L) return 91;
  return (int)obr::nas::release(snapshot);
}
`, "utf8");
  const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
  const built = spawnSync(compiler, [
    source,
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "--legacy",
    "-zap",
    "-o", image,
  ], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const zap = fs.readFileSync(`${image}.zap`, "utf8");
  assert.match(zap, /^offer r/m);
  console.log("nas-guest-list: list/release compiled to offer");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
