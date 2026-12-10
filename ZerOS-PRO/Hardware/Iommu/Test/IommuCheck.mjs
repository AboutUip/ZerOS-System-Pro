/**
 * ZIOMMU1 参考设备自检运行器。
 * 用 esbuild 把带命名空间的 TypeScript 打成一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/iommu-hw-20261210/。不占用 5173 或 5181。
 * 这一台设备没有接上主板，也不包含 DMA。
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
const outDir = path.join(repo, "dev", "Debug", "iommu-hw-20261210");
const bundlePath = path.join(outDir, "iommu-self-check.bundle.mjs");
const logPath = path.join(outDir, "iommu-self-check.log");
const jsonPath = path.join(outDir, "iommu-self-check.json");
const specPath = path.join(repo, "ZerOS-PRO", "Hardware", "Machine", "MachineSpec.v2.draft.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "IommuSelfCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "iommu-self-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Iommu.IommuCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = loaded.ZerOS.Hardware.Iommu.runIommuSelfCheck();
  if (failed === null && report !== null) {
    failed = compareSpec(report);
  }
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

const record = {
  protocol: "ZIOMMU1",
  device: "iommu",
  attached: false,
  dma: false,
  passed: failed === null,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "ZIOMMU1 iommu device self-check",
  "host model only; motherboard and DMA are not attached",
  failed === null ? "PASS" : "FAIL",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`cases: ${report.cases.join(", ")}`);
  lines.push(`domains: ${String(report.domainCount)}`);
  lines.push(`faultIrq: ${String(report.faultIrq)}`);
  lines.push(`baseBytes: ${String(report.baseBytes)}`);
  lines.push(`rogueBlocked: ${String(report.rogueBlocked)}`);
  lines.push(`auditCount: ${String(report.auditCount)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (failed !== null) {
  console.error(failed);
  process.exitCode = 1;
} else {
  console.log(`PASS ${String(report.cases.length)} cases`);
}

function compareSpec(actual) {
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
  const iommu = spec.iommu;
  const aperture = spec.mmioAperture;
  const expect = [
    [iommu.iovaBits, actual.iovaBits, "iovaBits"],
    [iommu.pageBits, actual.pageBits, "pageBits"],
    [iommu.levels, actual.levels, "levels"],
    [iommu.pteBytes, actual.pteBytes, "pteBytes"],
    [iommu.tableEntries, actual.tableEntries, "tableEntries"],
    [iommu.guardBytes, actual.guardBytes, "guardBytes"],
    [iommu.domains, actual.domains, "domains"],
    [iommu.defaultDeny, actual.defaultDeny, "defaultDeny"],
    [iommu.identityMap, actual.identityMap, "identityMap"],
    [iommu.baseBytes, actual.baseBytes, "baseBytes"],
    [iommu.fault_irq, actual.faultIrq, "fault_irq"],
    [iommu.domain_count, actual.domainCount, "domain_count"],
    [aperture.baseBytes, actual.apertureBase, "mmioAperture.baseBytes"],
    [aperture.sizeBytes, actual.apertureBytes, "mmioAperture.sizeBytes"],
  ];
  for (const row of expect) {
    if (row[0] !== row[1]) {
      return `[ZerOS.Hardware.Iommu.IommuCheck] spec ${String(row[2])} is ${String(row[0])} report ${String(row[1])}`;
    }
  }
  if (actual.domainCount !== 16) {
    return "[ZerOS.Hardware.Iommu.IommuCheck] domain count was reduced";
  }
  if (actual.rogueBlocked !== 1000) {
    return `[ZerOS.Hardware.Iommu.IommuCheck] rogue blocked ${String(actual.rogueBlocked)}`;
  }
  return null;
}
