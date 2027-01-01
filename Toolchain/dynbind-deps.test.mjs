/** Real Obr dynamic dependencies in the product ZBIN installation transaction. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repo = fileURLToPath(new URL("../", import.meta.url));
const compiler = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"));
const { outputFiles } = await build({ stdin: {
  contents: 'export { ZerOS } from "./ZbinRuntime";', resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu/Native"),
}, bundle: true, write: false, format: "esm", platform: "node" });
const { ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const { ZbinRuntime } = ZerOS.Hardware.Cpu;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "zbin-dynbind-"));
try {
  function compile(name, body, mode, modules = []) {
    fs.writeFileSync(path.join(work, `${name}.obr`), `#VERSION 2\n${modules.length ? "#DYN\n" : ""}` +
      modules.map(module => `import ${module};\n`).join("") + `${body}\n`);
    const output = `${name}.zbin`;
    execFileSync(compiler, [`${name}.obr`, ...mode, "-I", ".", "-o", output], { cwd: work, windowsHide: true });
    return fs.readFileSync(path.join(work, output));
  }
  for (const name of ["leaf", "mid", "top", "cyca", "cycb"]) {
    fs.writeFileSync(path.join(work, `${name}.mr`), `deRfun ${name}Value(): int;\n`);
  }
  const shared = (name, code, modules = []) => compile(name, `export deRfun ${name}Value(): int { return ${code}; }`, ["-shared"], modules);
  const exec = (name, code, modules = []) => compile(name, `deRfun main(): int { return ${code}; }`, [], modules);
  const leaf = shared("leaf", "40");
  const mid = shared("mid", "leafValue() + 2", ["leaf"]);
  const top = shared("top", "midValue() + leafValue()", ["mid", "leaf"]);
  const chain = exec("chain", "topValue()", ["top"]);
  const single = exec("single", "leafValue()", ["leaf"]);
  const wrongExport = shared("wrong", "1");
  const cyca = shared("cyca", "cycbValue()", ["cycb"]);
  const cycb = shared("cycb", "cycaValue()", ["cyca"]);
  const cycle = exec("cycle", "cycaValue()", ["cyca"]);
  const placeholder = exec("plain", "19");
  const library = (name, bytes) => ({ name, bytes });
  const diamond = [library("top", top), library("mid", mid), library("leaf", leaf)];
  const runtime = new ZbinRuntime();
  const run = (owner, expected) => {
    const result = owner.runSlice(100_000);
    assert.equal(result.kind, "halt", result.fault?.message);
    assert.equal(owner.current().core.getRegister(0), BigInt(expected));
  };
  runtime.loadExecutable(placeholder);
  const original = runtime.current();
  for (const [image, libraries, failure] of [
    [chain, diamond.slice(0, 2), /ZBIN_MISSING_DEPENDENCY.*leaf/],
    [chain, [...diamond.slice(0, 2), library("leaf", wrongExport)], /ZBIN.*leafValue/],
    [chain, [...diamond.slice(0, 2), library("leaf", leaf.subarray(0, -1))], /ZBIN.*fileBytes/],
    [chain, [...diamond.slice(0, 2), library("leaf", placeholder)], /ZBIN_ROLE.*shared kind 2/],
    [cycle, [library("cyca", cyca), library("cycb", cycb)], /ZBIN_DEPENDENCY_CYCLE/],
  ]) {
    assert.throws(() => runtime.loadExecutable(image, { libraries }), error => {
      assert.match(error.message, failure);
      return true;
    });
    assert.equal(runtime.current(), original, "failed dependency transaction replaced the live core");
    assert.deepEqual(runtime.libraryNames(), [], "failed dependency transaction published a partial closure");
  }
  run(runtime, 19);
  runtime.loadExecutable(chain, { libraries: diamond });
  run(runtime, 82);
  const loaded = runtime.current();
  assert.throws(() => runtime.replaceLibrary("leaf", wrongExport), /ZBIN.*leafValue/);
  assert.equal(runtime.current(), loaded);
  assert.deepEqual(runtime.libraryNames().sort(), ["leaf", "mid", "top"]);
  runtime.loadExecutable(chain);
  run(runtime, 82);
  runtime.loadExecutable(single);
  run(runtime, 40);
  runtime.replaceLibrary("leaf", shared("leaf", "41"));
  run(runtime, 41);
  console.log("dynbind-deps: real ZBIN diamond and single library; missing export/module, malformed role, cycle and failed swap remain atomic");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
