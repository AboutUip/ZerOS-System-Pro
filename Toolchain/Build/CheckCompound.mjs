/* 用原生 CPU 执行复合赋值回归。示例中每种左值有独立的非零失败码。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { paths } from "./Plan.mjs";

const p = paths(fileURLToPath(new URL("../../", import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "obr-compound-"));
try {
  const compiler = process.env.OBRC || path.join(p.compiler, process.platform === "win32" ? "obrc.exe" : "obrc");
  execFileSync(compiler, [path.join(p.compiler, "examples/compound-location.obr"), "--legacy", "-o", "compound"], { cwd: tmp });
  const { outputFiles } = await build({
    stdin: {
      contents: `import { ZerOS as Run } from "./Native/NativeRun";
        import { ZerOS as State } from "./Structure/NativeState";
        export const run = Run.Hardware.Cpu.runNative;
        export const fresh = State.Hardware.Cpu.freshNativeState;`,
      resolveDir: path.join(p.product, "Hardware/Cpu"),
    },
    platform: "node", bundle: true, write: false, format: "esm",
  });
  const { run, fresh } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const image = fs.readFileSync(path.join(tmp, "compound"));
  assert.equal(image.toString("ascii", 0, 4), "ZNB1");
  const mem = new Uint8Array(32 * 1024 * 1024);
  mem.set(image);
  const result = run(fresh(96n), {
    limitBit: BigInt(mem.byteLength) * 8n,
    load: bit => mem[Number(bit / 8n)],
    store: (bit, value) => { mem[Number(bit / 8n)] = value; },
  }, 1000000);
  assert.equal(result.kind, "halt");
  assert.equal(result.state.reg[0], 0n, `compound-location: case ${result.state.reg[0]} failed`);
  console.log("compound-location: native halt, rax=0");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
