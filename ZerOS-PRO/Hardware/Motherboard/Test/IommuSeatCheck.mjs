/**
 * ZIOMMU1 座位核对。
 * 用 esbuild 打一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/iommu-seat-20261210/。不占用 5173、5181 或 8765。
 */

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const esbuild = require("../../../../Toolchain/node_modules/esbuild/lib/main.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const outDir = path.join(repo, "dev", "Debug", "iommu-seat-20261210");
const bundlePath = path.join(outDir, "iommu-seat-check.bundle.mjs");
const logPath = path.join(outDir, "iommu-seat-check.log");
const jsonPath = path.join(outDir, "iommu-seat-check.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "IommuSeatCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "iommu-seat-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Motherboard.IommuSeatCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = await loaded.ZerOS.Hardware.Motherboard.runIommuSeatCheck();
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

if (failed === null) {
  if (
    report === null
    || report.protocol !== "ZIOMMU1"
    || report.complete !== false
    || report.irqWired !== false
    || report.registerHit !== true
    || report.uncachedHit !== true
    || report.pageExcluded !== true
    || report.missedBeforeSeat !== true
    || report.clearOfSpacer !== true
    || report.clearOfDma !== true
  ) {
    failed = "seat report did not match the published window";
  }
}

const record = {
  device: "iommu",
  protocol: "ZIOMMU1",
  complete: false,
  irqWired: false,
  passed: failed === null,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "ZIOMMU1 seat",
  record.passed ? "PASS" : "FAIL",
  "complete: false",
  "irq: none",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`baseBytes: ${String(report.baseBytes)}`);
  lines.push(`barBytes: ${String(report.barBytes)}`);
  lines.push(`protocol: ${String(report.protocol)}`);
  lines.push(`domainCount: ${String(report.domainCount)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "seat check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
