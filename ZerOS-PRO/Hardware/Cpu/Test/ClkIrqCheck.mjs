/**
 * 比较器到点后，电平进入现有 ZIRQ1。
 * 用 esbuild 打一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/clk-irq-20261210/。不占用 5173 或 5181。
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
const outDir = path.join(repo, "dev", "Debug", "clk-irq-20261210");
const bundlePath = path.join(outDir, "clk-irq-check.bundle.mjs");
const logPath = path.join(outDir, "clk-irq-check.log");
const jsonPath = path.join(outDir, "clk-irq-check.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "ClkIrqCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "clk-irq-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.ClkIrqCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

function asciiError(error) {
  const text = error instanceof Error ? error.message : String(error);
  let ascii = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code <= 126) {
      ascii += ch;
    } else if (ch === "\n" || ch === "\r" || ch === "\t") {
      ascii += " ";
    }
  }
  return ascii.length > 0 ? ascii.slice(0, 500) : "[ZerOS.Hardware.Cpu.ClkIrqCheck] clock irq check failed";
}

let report = null;
let failed = null;
try {
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = loaded.ZerOS.Hardware.Cpu.runClkIrqCheck();
  if (report.complete !== false || report.handlerRan !== false || report.delivered !== 0) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkIrqCheck] driver phase was marked finished");
  }
  if (report.lineHigh !== true || report.lineLow !== true || report.futureQuiet !== true || report.offsetQuiet !== true) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkIrqCheck] clock line did not follow the deadline");
  }
  if (report.pastStatus !== 5 || report.clearedStatus !== 0 || report.futureStatus !== 1 || report.offsetStatus !== 1) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkIrqCheck] deadline status changed");
  }
  if (report.deviceVector !== 0x11 || report.irqLine === 20 || report.baseBytes !== 3762356224 || report.barBytes !== 64) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkIrqCheck] clock window or vector changed");
  }
} catch (error) {
  failed = asciiError(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

const record = {
  device: "clock",
  driverPhase: "open",
  complete: false,
  handlerRan: false,
  passed: failed === null && report !== null && report.complete === false && report.lineHigh === true && report.lineLow === true && report.futureQuiet === true && report.offsetQuiet === true && report.trngUntouched === true && report.delivered === 0 && report.pastStatus === 5 && report.clearedStatus === 0 && report.futureStatus === 1 && report.offsetStatus === 1,
  note: "an armed deadline already behind monotonic time raised the clock line on the existing ZIRQ; cancel and a future deadline left the line low; a realtime offset did not raise it; the protocol vector stayed in the register and was not delivered; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "clock line into ZIRQ",
  record.passed ? "PASS" : "FAIL",
  "complete: false",
  "driver phase is not finished",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`baseBytes: ${String(report.baseBytes)}`);
  lines.push(`barBytes: ${String(report.barBytes)}`);
  lines.push(`irqLine: ${String(report.irqLine)}`);
  lines.push(`vector: ${String(report.vector)}`);
  lines.push(`deviceVector: ${String(report.deviceVector)}`);
  lines.push(`pastStatus: ${String(report.pastStatus)}`);
  lines.push(`clearedStatus: ${String(report.clearedStatus)}`);
  lines.push(`futureStatus: ${String(report.futureStatus)}`);
  lines.push(`offsetStatus: ${String(report.offsetStatus)}`);
  lines.push(`lineHigh: ${String(report.lineHigh)}`);
  lines.push(`lineLow: ${String(report.lineLow)}`);
  lines.push(`delivered: ${String(report.delivered)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "clock irq check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
process.exit(0);
