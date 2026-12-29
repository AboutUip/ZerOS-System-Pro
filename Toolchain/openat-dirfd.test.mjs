/* Native openat(dirfd) regression: compile the real kernel helper and execute it. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { kernelTarget, paths } from "./Build/Plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const p = paths(repo);
const outDir = path.join(repo, ".cache", "openat-dirfd");
fs.mkdirSync(outDir, { recursive: true });
const output = path.join(outDir, "openatcheck");
const target = kernelTarget(repo);
const sources = target.sources.filter((file) => path.basename(file) !== "start.obr");
sources.push(path.join(repo, "ZerOS-PRO/Kernel/Test/openatcheck.obr"));
const compiler = process.env.OBRC || path.join(p.compiler, process.platform === "win32" ? "obrc.exe" : "obrc");
execFileSync(compiler, [
  ...sources,
  "--legacy",
  ...target.linkFlags,
  ...target.includes.flatMap((dir) => ["-I", dir]),
  "-o", output,
], { cwd: repo, stdio: "pipe", maxBuffer: 16 * 1024 * 1024 });

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const run = Run.Hardware.Cpu.runNative;
      export const fresh = State.Hardware.Cpu.freshNativeState;
      export const detail = Run.Hardware.Cpu.nativeFaultDetail;`,
    resolveDir: path.join(p.product, "Hardware/Cpu"),
    sourcefile: "openat-dirfd-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const { run, fresh, detail } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const image = fs.readFileSync(output);
assert.equal(image.toString("ascii", 0, 4), "ZNB1", "openat fixture must use the native executor");
const memory = new Uint8Array(256 * 1024 * 1024);
memory.set(image);
const port = {
  limitBit: BigInt(memory.byteLength) * 8n,
  codeBuffer: image,
  codeBaseBit: 0,
  load: (bit) => memory[Number(bit / 8n)],
  store: (bit, value) => { memory[Number(bit / 8n)] = value; },
};
const result = run(fresh(96n), port, 1_000_000_000);
assert.equal(result.kind, "halt", `openat native execution fault: ${detail?.() ?? "unknown"}; rip=${result.state.rip}; regs=${result.state.reg.join(",")}`);
assert.equal(result.state.reg[0], 0n, `openatcheck case ${result.state.reg[0].toString()} failed`);
console.log("openat-dirfd: native /a cwd + /b dirfd, absolute/AT_FDCWD/errors/create/truncate/keep/permission/NAS all pass");
