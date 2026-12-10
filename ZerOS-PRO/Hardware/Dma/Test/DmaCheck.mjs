/**
 * ZDMA1 参考设备自检运行器。
 * 用 esbuild 把带命名空间的 TypeScript 打成一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/dma-hw-20261210/。不占用 5173 或 5181。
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
const outDir = path.join(repo, "dev", "Debug", "dma-hw-20261210");
const bundlePath = path.join(outDir, "dma-self-check.bundle.mjs");
const logPath = path.join(outDir, "dma-self-check.log");
const jsonPath = path.join(outDir, "dma-self-check.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "DmaSelfCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "dma-self-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Dma.DmaCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = loaded.ZerOS.Hardware.Dma.runDmaSelfCheck();
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

const record = {
  protocol: "ZDMA1",
  device: "dma0",
  seated: false,
  iommu: "not-imported",
  passed: failed === null,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "ZDMA1 dma reference device self-check",
  failed === null ? "PASS" : "FAIL",
  "board: not attached",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`cases: ${report.cases.join(", ")}`);
  lines.push(`queues: ${String(report.queues)}`);
  lines.push(`ringMax: ${String(report.ringMax)}`);
  lines.push(`lengthMax: ${String(report.lengthMax)}`);
  lines.push(`magic: ${String(report.magic)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (failed !== null) {
  console.error(failed);
  process.exitCode = 1;
} else {
  console.log(`PASS ${String(report.cases.length)} cases`);
}
