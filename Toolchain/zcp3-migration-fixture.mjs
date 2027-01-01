/* Standalone CPU and compiler fixtures for ZCP3 regressions. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const repo = fileURLToPath(new URL("..", import.meta.url));
const compiler = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"));

export async function bundle(source, options = {}) {
  const { outputFiles } = await build({
    stdin: { contents: source, resolveDir: repo, sourcefile: "zcp3-regression.ts" },
    bundle: true, write: false, format: "esm", platform: "node", target: "es2022", ...options,
  });
  const result = `${outputFiles[0].text}\n//# sourceURL=zcp3-regression-bundle.mjs\n`;
  return import(`data:text/javascript;base64,${Buffer.from(result).toString("base64")}`);
}

export const coreSource = `import { ZerOS as CoreRoot } from './ZerOS-PRO/Hardware/Cpu/Native/Zcp3Core';
  export const Cpu = CoreRoot.Hardware.Cpu;`;
export const runtimeSource = `import { ZerOS as RuntimeRoot } from './ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime';
  export const ZbinRuntime = RuntimeRoot.Hardware.Cpu.ZbinRuntime;`;

export function compile(source, extra = []) {
  const work = fs.mkdtempSync(path.join(process.env.ZEROS_M_TEST_TMP ?? os.tmpdir(), "zcp3-regression-"));
  try {
    const output = path.join(work, "test.zbin");
    const input = path.join(work, "test.obr");
    fs.writeFileSync(input, source);
    const result = spawnSync(compiler, [input, ...extra, "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
      "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"), "-debug", "-o", output],
    { cwd: work, encoding: "utf8", timeout: 60000, windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    return { bytes: fs.readFileSync(output), debug: fs.readFileSync(`${output}.debug`) };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export function instructions(Cpu, ...rows) {
  return Buffer.concat(rows.map(([name, D = 0, A = 0, B = 0, C = 0, W = 0, I = 0n]) => {
    const opcode = Cpu.Zcp3Opcodes.find((entry) => entry.name === name).opcode;
    return Cpu.encodeZcp3({ opcode, D, A, B, C, W, I: BigInt.asUintN(64, I) });
  }));
}

export function ram(start, bytes, rights = "rw") {
  return { kind: "ram", start: BigInt(start), memory: bytes,
    readable: rights.includes("r"), writable: rights.includes("w"), executable: rights.includes("x") };
}
