/**
 * ZRNG1 参考设备自检运行器。
 * 用 esbuild 把带命名空间的 TypeScript 打成一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/rng-hw-20261210/。不占用 5173。
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const esbuild = require("../../../../Toolchain/node_modules/esbuild/lib/main.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const outDir = path.join(repo, "dev", "Debug", "rng-hw-20261210");
const bundlePath = path.join(outDir, "entropy-self-check.bundle.mjs");
const logPath = path.join(outDir, "entropy-self-check.log");
const jsonPath = path.join(outDir, "entropy-self-check.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "EntropySelfCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "entropy-self-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Entropy.EntropyCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = loaded.ZerOS.Hardware.Entropy.runEntropySelfCheck();
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

const record = {
  protocol: "ZRNG1",
  device: "trng0",
  passed: failed === null,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "ZRNG1 entropy device self-check",
  failed === null ? "PASS" : "FAIL",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`cases: ${report.cases.join(", ")}`);
  lines.push(`fifoWords: ${String(report.fifoWords)}`);
  lines.push(`healthCount: ${String(report.healthCount)}`);
  lines.push(`sampleWords: ${String(report.sampleWords)}`);
  lines.push(`magic: ${String(report.magic)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (failed !== null) {
  console.error(failed);
  process.exitCode = 1;
} else {
  console.log(`PASS ${String(report.cases.length)} cases`);
}
