/**
 * DMA 队列查找接到 IOMMU 域的联合自检运行器。
 * 用 esbuild 把带命名空间的 TypeScript 打成一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/dma-iommu-20261210/。不占用 5173 或 5181。
 * 通过不表示主板已经接上，也不表示虚拟硬件已经补齐。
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
const outDir = path.join(repo, "dev", "Debug", "dma-iommu-20261210");
const bundlePath = path.join(outDir, "dma-iommu-self-check.bundle.mjs");
const logPath = path.join(outDir, "dma-iommu-self-check.log");
const jsonPath = path.join(outDir, "dma-iommu-self-check.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "DmaIommuSelfCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "dma-iommu-self-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Dma.DmaIommuCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = loaded.ZerOS.Hardware.Dma.runDmaIommuSelfCheck();
  if (failed === null && report !== null) {
    failed = rejectReport(report);
  }
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

const record = {
  dma: "ZDMA1",
  iommu: "ZIOMMU1",
  seated: false,
  motherboard: "not-attached",
  driver: false,
  passed: failed === null,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "ZDMA1 queue lookup via ZIOMMU1 domain",
  "host model only; motherboard is not attached; virtual hardware is not complete",
  failed === null ? "PASS" : "FAIL",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`cases: ${report.cases.join(", ")}`);
  lines.push(`domains: ${String(report.domainCount)}`);
  lines.push(`ringMax: ${String(report.ringMax)}`);
  lines.push(`lengthMax: ${String(report.lengthMax)}`);
  lines.push(`guardBytes: ${String(report.guardBytes)}`);
  lines.push(`lookup: ${String(report.lookup)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (failed !== null) {
  console.error(failed);
  process.exitCode = 1;
} else {
  console.log(`PASS ${String(report.cases.length)} cases`);
}

function rejectReport(actual) {
  if (actual.seated !== false) {
    return "[ZerOS.Hardware.Dma.DmaIommuCheck] report claims the device is seated";
  }
  if (actual.lookup !== "iommu-domain") {
    return "[ZerOS.Hardware.Dma.DmaIommuCheck] lookup was not the IOMMU domain";
  }
  if (actual.domainCount !== 16) {
    return "[ZerOS.Hardware.Dma.DmaIommuCheck] domain count was reduced";
  }
  if (actual.ringMax !== 4096) {
    return "[ZerOS.Hardware.Dma.DmaIommuCheck] ring max was reduced";
  }
  if (actual.lengthMax !== 1048576) {
    return "[ZerOS.Hardware.Dma.DmaIommuCheck] length max was reduced";
  }
  if (actual.guardBytes !== 65536) {
    return "[ZerOS.Hardware.Dma.DmaIommuCheck] null guard was reduced";
  }
  if (actual.defaultDeny !== true || actual.identityMap !== false) {
    return "[ZerOS.Hardware.Dma.DmaIommuCheck] domain policy drifted";
  }
  if (!Array.isArray(actual.cases) || actual.cases.length !== 6) {
    return "[ZerOS.Hardware.Dma.DmaIommuCheck] case list drifted";
  }
  return null;
}
