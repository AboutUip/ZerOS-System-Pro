/* 用真实指令执行器检查装箱后的左右操作数；不以编译成功作为运行通过。 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { paths } from "./Plan.mjs";

const p = paths(fileURLToPath(new URL("../../", import.meta.url)));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-concat-"));
try {
  const image = path.join(temp, "concat");
  execFileSync(path.join(p.compiler, process.platform === "win32" ? "obrc.exe" : "obrc"),
    [path.join(p.compiler, "examples/string-char-concat.obr"), "--legacy", "-zap", "-o", image]);
  const { outputFiles } = await build({
    stdin: {
      contents: `import {ZerOS as Run} from "./Native/NativeRun";
        import {ZerOS as State} from "./Structure/NativeState";
        export const detail = Run.Hardware.Cpu.nativeFaultDetail;
        export const execute = Run.Hardware.Cpu.runNative;
        export const fresh = State.Hardware.Cpu.freshNativeState;`,
      resolveDir: path.join(p.product, "Hardware/Cpu"),
    },
    platform: "node", bundle: true, write: false, format: "esm",
  });
  const { execute, fresh, detail } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  const bytes = fs.readFileSync(image);
  assert.equal(bytes.toString("ascii", 0, 4), "ZNB1");
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(bytes);
  const result = execute(fresh(96n), {
    limitBit: BigInt(memory.byteLength) * 8n,
    load: bit => memory[Number(bit / 8n)],
    store: (bit, value) => { memory[Number(bit / 8n)] = value; },
  }, 1000000);
  if (result.kind !== "halt") {
    const pos = Number(result.state.rip / 8n);
    console.error(detail?.(), pos, bytes.subarray(pos, pos + 16), result.state.reg);
  }
  assert.equal(result.kind, "halt");
  assert.equal(result.state.reg[0], 0n);
  console.log("string-char-concat: native halt, rax=0");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
