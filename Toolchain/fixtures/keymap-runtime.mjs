import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { build } = require("esbuild");
const { parseZbin } = require(path.join(repo, "Compiler/ObrLanguageTools/codecs/zbinView.js"));
const compilerDir = path.join(repo, "Compiler/ObrCompiler");
const suffix = process.platform === "win32" ? ".exe" : "";

export async function runKeyboardFixture(fixture, modules) {
  const preferred = path.join(os.tmpdir(), "opencode");
  const work = fs.mkdtempSync(path.join(fs.existsSync(preferred) ? preferred : os.tmpdir(), "keyboard-zbin-"));
  const lib = path.join(compilerDir, "lib");
  function tool(name, args) {
    const executable = process.env[name.toUpperCase()] || path.join(compilerDir, name + suffix);
    const result = spawnSync(path.resolve(executable), args, {
      cwd: work, encoding: "utf8", windowsHide: true, timeout: 120_000,
    });
    assert.equal(result.status, 0, `${name} ${args.join(" ")}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  }
  try {
    const libraries = modules.map((module) => {
      const name = module.replaceAll("/", ".");
      const output = path.join(work, `${name}.zdll`);
      tool("obrc", [path.join(lib, `${module}.obr`), "-I", lib, "-shared", "-o", output]);
      const bytes = fs.readFileSync(output);
      const image = parseZbin(bytes);
      assert.equal(image.kind, 2);
      assert.equal(image.symbols.filter((symbol) => symbol.bindingName === "import").length, 0);
      assert.ok(image.symbols.some((symbol) => symbol.bindingName === "export"));
      return { name, bytes };
    });
    const object = path.join(work, "fixture.zlo");
    const output = path.join(work, "fixture.zbin");
    tool("obrc", [fileURLToPath(new URL(fixture, import.meta.url)), "-I", lib, "-c", "-o", object]);
    tool("obrld", [object, "--entry", "main", ...libraries.flatMap(({ name }) => ["--dynamic-module", name]), "-o", output]);
    const bytes = fs.readFileSync(output);
    const image = parseZbin(bytes);
    assert.equal(image.kind, 1);
    const imports = image.symbols.filter((symbol) => symbol.bindingName === "import");
    assert.deepEqual([...new Set(imports.map((symbol) => symbol.moduleName))].sort(), libraries.map(({ name }) => name).sort());

    // A full compile expands manifests, while -c above does not. Both paths
    // must leave the same public calls to be resolved by the dynamic loader.
    const direct = path.join(work, "direct.zbin");
    tool("obrc", [fileURLToPath(new URL(fixture, import.meta.url)), "-I", lib, "-o", direct]);
    const full = parseZbin(fs.readFileSync(direct));
    const importNames = symbols => symbols.filter(symbol => symbol.bindingName === "import")
      .map(symbol => `${symbol.moduleName}:${symbol.name}`).sort();
    assert.deepEqual(importNames(full.symbols), importNames(image.symbols), "full builds must preserve dynamic imports");

    const { outputFiles } = await build({
      stdin: {
        contents: 'export { ZerOS } from "./ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts";',
        resolveDir: repo,
      },
      bundle: true, write: false, format: "esm", platform: "node", target: "node22",
    });
    const { ZerOS } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
    const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime();
    assert.throws(() => runtime.loadExecutable(bytes), /import|missing|module|dependency/i);
    const { core, moduleOrder } = runtime.loadExecutable(bytes, { libraries });
    assert.deepEqual([...moduleOrder].sort(), libraries.map(({ name }) => name).sort());
    let result;
    for (let slice = 0; slice < 64; slice += 1) {
      result = core.runSlice(1_000_000);
      if (result.kind !== "limit" && result.kind !== "yield") break;
    }
    assert.equal(result.kind, "halt", JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value));
    assert.equal(core.getRegister(0), 0n, `${fixture}: guest assertion number`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
