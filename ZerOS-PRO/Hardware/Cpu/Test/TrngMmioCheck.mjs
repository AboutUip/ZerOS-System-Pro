/**
 * 原生 CPU 对 trng0 的 32 位访问。
 * 用 esbuild 打一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/rng-mmio-20261210/。不占用 5173 或 5181。
 * 不把驱动阶段记成已经做完。
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const esbuild = require("../../../../Toolchain/node_modules/esbuild/lib/main.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const outDir = path.join(repo, "dev", "Debug", "rng-mmio-20261210");
const bundlePath = path.join(outDir, "trng-mmio-check.bundle.mjs");
const logPath = path.join(outDir, "trng-mmio-check.log");
const jsonPath = path.join(outDir, "trng-mmio-check.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "TrngMmioCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "trng-mmio-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.TrngMmioCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = await loaded.ZerOS.Hardware.Cpu.runTrngMmioCheck();
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

const record = {
  device: "trng0",
  driverPhase: "open",
  complete: false,
  irqDelivered: false,
  passed: failed === null && report !== null && report.complete === false && report.irqDelivered === false,
  compilerOccupant: "none",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "trng0 native MMIO",
  record.passed ? "PASS" : "FAIL",
  "complete: false",
  "irqDelivered: false",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`baseBytes: ${String(report.baseBytes)}`);
  lines.push(`ready: ${String(report.ready)}`);
  lines.push(`rawWord: ${String(report.rawWord)}`);
  lines.push(`levelAfterSeed: ${String(report.levelAfterSeed)}`);
  lines.push(`levelAfterRefill: ${String(report.levelAfterRefill)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "mmio check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
