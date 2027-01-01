// Build the whole Vim application into an explicit artifact path.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const product = resolve(here, "../../..");
const compiler = resolve(product, "../Compiler/ObrCompiler");
if (process.argv.length !== 3) throw new Error("usage: node build.mjs <output-zbin>");
const output = resolve(process.argv[2]);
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
const obrc = resolve(process.env.OBRC || join(compiler, process.platform === "win32" ? "obrc.exe" : "obrc"));
const result = spawnSync(obrc, [
  ...sources, "--heap-bytes", "50331648", "-I", join(compiler, "lib"),
  ...dirs.flatMap(dir => ["-I", dir]), "-o", output,
], { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
if (result.status === 0) console.log(`${output} (${statSync(output).size} bytes, ${sources.length} app units)`);
