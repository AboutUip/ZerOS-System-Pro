/**
 * Compile large UTF-8 string literals and exercise concatenation and
 * obr::text::from in the resulting ZBIN executables.
 * The compiler can be overridden with OBRC for isolated builds.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { languageTestWork } from "./obr-language-test-work.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = process.env.OBRC
  ? path.resolve(process.env.OBRC)
  : path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const memoryDir = path.join(repo, "ZerOS-PRO/Hardware/Memory");
const work = languageTestWork("obr-large-string");

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as Zbin } from "./Native/ZbinRuntime";
      export const ZbinRuntime = Zbin.Hardware.Cpu.ZbinRuntime;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
    sourcefile: "obr-large-string-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const runtime = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { ZbinRuntime } = runtime;

const literalSize = 20_000;
const bigLiteral = "a".repeat(literalSize);

function checkProbe(name, source) {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, `${name}.zbin`);
  fs.writeFileSync(input, source, "utf8");
  const compiled = spawnSync(compiler, [
    input, "-I", lib, "-I", memoryDir, "-o", output,
  ], { cwd: work, encoding: "utf8", timeout: 120000, windowsHide: true });
  assert.equal(compiled.status, 0, `${name} compile failed: ${compiled.stderr || compiled.stdout}`);
  const image = fs.readFileSync(output);
  assert.equal(image.subarray(0, 4).toString("ascii"), "ZBIN", `${name} uses ZBIN`);
  const installed = new ZbinRuntime().loadExecutable(image, { sourceFile: path.basename(output) });
  const result = installed.core.runSlice(80_000_000);
  assert.equal(result.kind, "halt", `${name}: ${result.fault?.message ?? result.kind}`);
  assert.equal(installed.core.getRegister(0), 0n, `${name} exit code`);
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

  console.log("obr-large-string: large literal, concatenation and text::from execute on ZBIN");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
