import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { paths, resolveObrc } from "./Plan.mjs";

export const repo = fileURLToPath(new URL("../../", import.meta.url));
export const p = paths(repo);
export const hardware = path.join(p.product, "Hardware");

export function compilerTool(name) {
  const obrc = resolveObrc(repo);
  if (name === "obrc") return obrc;
  const suffix = process.platform === "win32" ? ".exe" : "";
  const tool = process.env[name.toUpperCase().replaceAll("-", "_")]?.trim();
  return path.resolve(repo, tool || path.join(path.dirname(obrc), name + suffix));
}

export async function loadHardware(exports) {
  const { outputFiles } = await build({
    stdin: {
      contents: Object.entries({ Runtime: "Cpu/Native/ZbinRuntime", ...exports })
        .map(([name, entry]) => `export { ZerOS as ${name} } from ${JSON.stringify(`./${entry}`)};`).join("\n"),
      resolveDir: hardware,
    },
    platform: "node", bundle: true, write: false, format: "esm",
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
}

export function compileCheck(name, sources, options = []) {
  const temp = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP || os.tmpdir(), "zeros-check-"));
  try {
    const output = path.join(temp, name);
    execFileSync(compilerTool("obrc"), [...sources, "--freestanding", "-I", p.lib, ...options, "-o", output], {
      cwd: repo, stdio: "inherit", timeout: 180000,
    });
    const image = fs.readFileSync(output);
    assert.equal(image.toString("ascii", 0, 4), "ZBIN");
    assert.equal(image.readUInt16LE(6), 1);
    return image;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

export async function checkExample(name, source) {
  const image = compileCheck(name, [path.join(p.compiler, "examples", source)]);
  const { Runtime } = await loadHardware();
  const installed = new Runtime.Hardware.Cpu.ZbinRuntime().loadExecutable(image);
  const result = installed.core.runSlice(1000000);
  assert.equal(result.kind, "halt", result.fault?.message);
  assert.equal(installed.core.getRegister(0), 0n, `${name}: case ${installed.core.getRegister(0)} failed`);
  console.log(`${name}: ZCP3 halt, r0=0`);
}
