// 只编这一条产品线。参数和 NAS 的 App 扫描器一致，不触碰系统映像或其它程序。
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installVim } from '../../../Hardware/Nas/Server/provision.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const product = resolve(here, "../../..");
const compiler = resolve(product, "../Compiler/ObrCompiler");
const output = join(product, "Hardware/Nas/Root/app/vim");
const sources = [join(here, "vim.obr")];
const dirs = ["Hardware/Memory", "Hardware/Motherboard"].map(name => join(product, name));
function collect(dir) {
  dirs.push(dir);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path);
    else if (path !== sources[0] && path.endsWith(".obr") && !path.endsWith("-check.obr")) sources.push(path);
  }
}
collect(here);
mkdirSync(dirname(output), { recursive: true });
const obrc = process.env.OBRC || join(compiler, process.platform === "win32" ? "obrc.exe" : "obrc");
const result = spawnSync(obrc, [
  ...sources, join(compiler, "lib/obr/proc/proc.obr"), "--legacy", "-pie", "-slot", "0", "-I", join(compiler, "lib"),
  ...dirs.flatMap(dir => ["-I", dir]), "-o", output,
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
if (result.status === 0) installVim();
if (result.status === 0) console.log(`${output} (${statSync(output).size} bytes, ${sources.length} app units)`);
