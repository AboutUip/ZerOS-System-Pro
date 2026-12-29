/**
 * Regression: legacy native runtime scratch slots must not overlap the code
 * image. Large string literals can make a program larger than the old fixed
 * sconcat/sfrom scratch addresses; those helpers then overwrote future code.
 * Both string concatenation and obr::text::from are compiled as large native
 * probes and executed on NativeRun, expecting a clean zero exit.
 * The compiler can be overridden with OBRC for isolated builds.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = process.env.OBRC
  ? path.resolve(process.env.OBRC)
  : path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryDir = path.join(repo, "ZEROS-PRO/Hardware/Memory");
const tempRoot = path.join(repo, "dev/tmp");
fs.mkdirSync(tempRoot, { recursive: true });
const work = fs.mkdtempSync(path.join(tempRoot, "obr-legacy-large-probe-"));

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Run } from "./Native/NativeRun";
      import { ZerOS as State } from "./Structure/NativeState";
      export const runNative = Run.Hardware.Cpu.runNative;
      export const nativeFaultDetail = Run.Hardware.Cpu.nativeFaultDetail;
      export const fresh = State.Hardware.Cpu.freshNativeState;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-legacy-large-probe-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { runNative, fresh, nativeFaultDetail } = runtime;

const literalSize = 20_000;
const oldFromScratchByte = 598_016;
const bigLiteral = "a".repeat(literalSize);

function checkProbe(name, source) {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, `${name}`);
  fs.writeFileSync(input, source, "utf8");
  const compiled = spawnSync(compiler, [
    input, "--legacy", "-zap", "-slot", "0", "-I", lib, "-I", memoryDir, "-o", output,
  ], { encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(compiled.status, 0, `${name} compile failed: ${compiled.stderr || compiled.stdout}`);
  const image = fs.readFileSync(output);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZNB1", `${name} uses native image`);
  assert.ok(image.length > oldFromScratchByte, `${name} image crosses old scratch area (${image.length})`);
  const memory = new Uint8Array(32 * 1024 * 1024);
  memory.set(image, 0);
  const result = runNative(fresh(96n), {
    limitBit: BigInt(memory.length) * 8n,
    load: (bit) => memory[Number(bit / 8n)] ?? 0,
    store: (bit, value) => { memory[Number(bit / 8n)] = value & 255; },
  }, 80_000_000);
  assert.equal(result.kind, "halt", `${name}: ${nativeFaultDetail?.() ?? "native fault"}`);
  const code = BigInt.asIntN(64, result.state.reg[0]);
  assert.equal(code, 0n, `${name} native exit code ${code}`);
}

try {
  checkProbe("large-concat", `#VERSION 2
deRfun big(): string {
  return "${bigLiteral}";
}

deRfun main(): int {
  string left = "he";
  string right = "llo";
  string joined = left + right;
  if (joined != "hello") { return 92; }
  string huge = big();
  if (length(huge) != ${literalSize}) { return 91; }
  if (huge[0] != 'a' || huge[${literalSize - 1}] != 'a') { return 93; }
  return 0;
}
`);

  checkProbe("large-from", `#VERSION 2
import memory;
import obr.text.text;

deRfun big(): string {
  return "${bigLiteral}";
}

deRfun main(): int {
  array[long] scalars = new array[long](3);
  scalars[0] = 65L;
  scalars[1] = 66L;
  scalars[2] = 67L;
  string text = obr::text::from(scalars, 3);
  if (text != "ABC") { return 93; }
  string huge = big();
  if (length(huge) != ${literalSize}) { return 91; }
  return 0;
}
`);

  console.log("obr-legacy-large-probe: large concat/from native probes ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
