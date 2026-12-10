/**
 * trng0 电平线 20 进入现有 ZIRQ1。
 * 用 esbuild 打一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/rng-irq-20261210/。不占用 5173 或 5181。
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
const outDir = path.join(repo, "dev", "Debug", "rng-irq-20261210");
const bundlePath = path.join(outDir, "trng-irq-check.bundle.mjs");
const logPath = path.join(outDir, "trng-irq-check.log");
const jsonPath = path.join(outDir, "trng-irq-check.json");
const runtimePath = path.join(repo, "ZerOS-PRO", "Hardware", "Cpu", "Bootstrap", "CpuRuntime.ts");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "TrngIrqCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "trng-irq-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.TrngIrqCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const runtime = fs.readFileSync(runtimePath, "utf8");
  if (!runtime.includes("field === 20")) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngIrqCheck] query(1, 20) is missing");
  }
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = loaded.ZerOS.Hardware.Cpu.runTrngIrqCheck();
  if (report.complete !== false || report.handlerRan !== false) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngIrqCheck] driver phase was marked finished");
  }
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

const record = {
  device: "trng0",
  driverPhase: "open",
  complete: false,
  handlerRan: false,
  passed: failed === null && report !== null && report.complete === false && report.lineHigh === true && report.lineLow === true,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "trng0 IRQ 20 into ZIRQ",
  record.passed ? "PASS" : "FAIL",
  "complete: false",
  "driver phase is not finished",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`baseBytes: ${String(report.baseBytes)}`);
  lines.push(`irqLine: ${String(report.irqLine)}`);
  lines.push(`vector: ${String(report.vector)}`);
  lines.push(`lineHigh: ${String(report.lineHigh)}`);
  lines.push(`lineLow: ${String(report.lineLow)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "irq check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
