import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bootVim } from "./vim-zbin-wire.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { build } = require("esbuild");
const { parseZbin } = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const compiler = path.join(repo, "Compiler/ObrCompiler");
const obrc = path.resolve(process.env.OBRC || path.join(compiler, process.platform === "win32" ? "obrc.exe" : "obrc"));
const lib = path.join(compiler, "lib");

export async function withVim(check) {
  const preferred = path.join(os.tmpdir(), "opencode");
  const work = fs.mkdtempSync(path.join(fs.existsSync(preferred) ? preferred : os.tmpdir(), "vim-zbin-"));
  function tool(exe, args) {
    const result = spawnSync(exe, args, { cwd: work, encoding: "utf8", timeout: 180_000, windowsHide: true, env: { ...process.env, OBRC: obrc } });
    assert.equal(result.status, 0, `${exe} ${args.join(" ")}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  }
  try {
    const installed = process.env.ZEROS_VIM_IMAGE_ROOT;
    const filename = installed ? path.join(installed, 'bin/vim') : path.join(work, "vim.zbin");
    if (!installed) tool(process.execPath, [path.join(repo, "ZerOS-PRO/Resource/App/vim/build.mjs"), filename]);
    const executable = fs.readFileSync(filename);
    const image = parseZbin(executable);
    assert.equal(image.kind, 1);
    const imports = image.symbols.filter(s => s.bindingName === "import");
    const modules = new Map([["obr.clipboard", "clipboard"], ["obr.keymap", "keymap"], ["obr.term.key", "term/key"]]);
    assert.deepEqual([...new Set(imports.map(s => s.moduleName))].sort(), [...modules.keys()].sort());
    assert.ok(image.symbols.every(s => s.bindingName === "import" || !/^obr_(clipboard|term_key|keymap)_/.test(s.name)));
    const libraries = [];
    for (const [name, source] of modules) {
      const output = path.join(installed ? path.join(installed, 'lib') : work, name + ".zdll");
      if (!installed) tool(obrc, [path.join(lib, `obr/${source}.obr`), "-I", lib, "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
        "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"), "-shared", "--module-name", name, "-o", output]);
      const bytes = fs.readFileSync(output);
      assert.equal(parseZbin(bytes).kind, 2);
      libraries.push({ name, bytes });
    }
    const runtime = path.join(work, "runtime.mjs");
    await build({
      stdin: { contents: 'export { ZerOS } from "./ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts"; export * as wire from "./ZerOS-PRO/Hardware/Cpu/Native/ServiceWire.ts";', resolveDir: repo },
      outfile: runtime, bundle: true, platform: "node", format: "esm", target: "node22",
    });
    const { ZerOS, wire } = await import(pathToFileURL(runtime));
    const Runtime = ZerOS.Hardware.Cpu.ZbinRuntime;
    assert.throws(() => new Runtime().loadExecutable(executable, { libraries: libraries.slice(1) }), /import|dependency|missing|module/i);
    await check((args, settings) => bootVim(Runtime, executable, libraries, ["vim", ...args], { ...settings, wire, image }), work,
      { Runtime, libraries, wire, repo, lib, tool, obrc });
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Historical scripts express physical Escape independently of the text that
// follows it. Encode it as Kitty after the explicit negotiation response.
export function keys(text) { return text.replaceAll("\x1b", "\x1b[27u"); }
