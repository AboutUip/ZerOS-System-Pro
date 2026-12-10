/**
 * 向量 50 进入分发文件，再记下 clkirq.obr 里的这一次到点。
 * 用 esbuild 打一份临时脚本，映像用已经编好的 obrc.exe 编译。
 * 跑完删掉脚本和映像。记录留在 dev/Debug/clk-driver-irq-20261210/。
 * 不占用 5173 或 5181。不把驱动阶段记成已经做完。
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const esbuild = require("../../../../Toolchain/node_modules/esbuild/lib/main.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const outDir = path.join(repo, "dev", "Debug", "clk-driver-irq-20261210");
const bundlePath = path.join(outDir, "clk-driver-irq-check.bundle.mjs");
const imagePath = path.join(outDir, "driver.znb");
const logPath = path.join(outDir, "clk-driver-irq-check.log");
const jsonPath = path.join(outDir, "clk-driver-irq-check.json");
const waitPath = path.join(here, "ClkDriverIrqWait.obr");
const entryPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clkirq.obr");
const entryHeaderPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clkirq.mr");
const dispatchPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "irqdispatch.obr");
const rngPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "rng.obr");
const readPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clk.obr");
const deadlinePath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clkdeadline.obr");

fs.mkdirSync(outDir, { recursive: true });

if (typeof globalThis.postMessage !== "function") {
  globalThis.postMessage = () => {};
}

const built = await esbuild.build({
  entryPoints: [path.join(here, "ClkDriverIrqCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "clk-driver-irq-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

function asciiError(error) {
  const stderr = error !== null && typeof error === "object" && "stderr" in error
    ? String(error.stderr ?? "")
    : "";
  const text = `${error instanceof Error ? error.message : String(error)} ${stderr}`;
  let ascii = "";
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code >= 32 && code <= 126) {
      ascii += ch;
    } else if (ch === "\n" || ch === "\r" || ch === "\t") {
      ascii += " ";
    }
  }
  return ascii.length > 0 ? ascii.slice(0, 500) : "[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] driver irq check failed";
}

let report = null;
let failed = null;
try {
  const entry = fs.readFileSync(entryPath, "utf8");
  if (entry.includes("zirqTrapEntry") || entry.includes("trapReturn") || !entry.includes("clkIrqAccount") || !entry.includes("ClkIrq::Line")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] driver entry is missing");
  }
  const dispatch = fs.readFileSync(dispatchPath, "utf8");
  if (!dispatch.includes("zirqTrapEntry") || !dispatch.includes("trapReturn") || !dispatch.includes("clkIrqAccount")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] dispatch entry is missing");
  }
  if (!entry.includes("ClkReg::Status") || !entry.includes("ClkReg::DeadlineLo") || !entry.includes("ClkReg::DeadlineHi")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] driver entry does not record the expiry");
  }
  if (entry.includes("dwell") || entry.includes("ClkCommand") || entry.includes("Cancel") || !entry.includes("驱动阶段还没有做完")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] driver entry waits or was marked finished");
  }
  const header = fs.readFileSync(entryHeaderPath, "utf8");
  if (!header.includes("Base = 630120000") || !header.includes("Line = 18") || !header.includes("Vector = 50")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] driver witness layout is missing");
  }
  if (!header.includes("驱动阶段还没有做完")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] driver phase was marked finished");
  }
  const wait = fs.readFileSync(waitPath, "utf8");
  if (wait.includes("zirqTrapEntry") || wait.includes("ClkReg") || wait.includes("Cancel") || wait.includes("dwell")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] wait program is the interrupt entry");
  }
  const reader = fs.readFileSync(readPath, "utf8");
  if (!reader.includes("clkMonotonic") || reader.includes("zirqTrapEntry")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] clock read driver changed");
  }
  const deadline = fs.readFileSync(deadlinePath, "utf8");
  if (deadline.includes("zirqTrapEntry") || deadline.includes("dwell")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] deadline driver became the interrupt entry");
  }
  execFileSync(
    path.join(repo, "Compiler", "ObrCompiler", "obrc.exe"),
    [
      waitPath,
      readPath,
      deadlinePath,
      entryPath,
      rngPath,
      dispatchPath,
      "-version",
      "2",
      "-slot",
      "0",
      "-I",
      path.join(repo, "Compiler", "ObrCompiler", "lib"),
      "-I",
      path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
      "-I",
      path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
      "-I",
      path.join(repo, "ZerOS-PRO", "Kernel", "Drv"),
      "-debug",
      "-o",
      imagePath,
    ],
    { stdio: "pipe" },
  );
  const debug = fs.readFileSync(`${imagePath}.debug`, "utf8");
  const entryLines = debug.split(/\n/).filter((line) => line.includes("zirqTrapEntry"));
  const driverHandles = entryLines.length > 0 && entryLines.every((line) => line.includes("irqdispatch.obr"));
  if (!driverHandles || entryLines.some((line) => line.includes("ClkDriverIrqWait.obr") || line.includes("clkirq.obr"))) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] zirqTrapEntry is not in irqdispatch.obr");
  }
  const image = fs.readFileSync(imagePath);
  if (image.length < 12 || image.subarray(0, 4).toString("latin1") !== "ZNB1") {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] driver image is not ZNB1");
  }
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = await loaded.ZerOS.Hardware.Cpu.runClkDriverIrqCheck(image);
  if (report.complete !== false || report.driverEntry !== true || report.seen !== 1 || report.entered !== 1 || report.delivered !== 1) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] driver interrupt entry did not run once");
  }
  if (report.pastStatus !== 5 || report.clearedStatus !== 0 || report.futureStatus !== 1 || report.offsetStatus !== 1) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] deadline status changed");
  }
  if (report.notedStatus !== 5 || report.notedDeadline !== 0 || report.notedLine !== 18 || report.notedCount !== 1 || report.statusAfterEntry !== 5 || report.deadlineAfterEntry !== 0) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] expiry record did not match the deadline");
  }
  if (report.deviceVector !== 0x11 || report.vector !== 50 || report.irqLine !== 18) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] clock vector or line changed");
  }
  if (report.lineHigh !== true || report.lineLow !== true || report.futureQuiet !== true || report.offsetQuiet !== true || report.eoi !== 0) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDriverIrqCheck] clock line did not follow the deadline");
  }
} catch (error) {
  failed = asciiError(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
  fs.rmSync(imagePath, { force: true });
  fs.rmSync(`${imagePath}.debug`, { force: true });
  fs.rmSync(`${imagePath}.zap`, { force: true });
}

const record = {
  device: "clock",
  driverPhase: "open",
  complete: false,
  driverEntry: failed === null && report !== null && report.driverEntry === true,
  passed: failed === null && report !== null && report.complete === false && report.driverEntry === true && report.seen === 1 && report.entered === 1 && report.delivered === 1 && report.eoi === 0 && report.lineHigh === true && report.lineLow === true && report.futureQuiet === true && report.offsetQuiet === true && report.trngUntouched === true && report.pastStatus === 5 && report.clearedStatus === 0 && report.futureStatus === 1 && report.offsetStatus === 1 && report.statusAfterEntry === 5 && report.deadlineAfterEntry === 0 && report.notedStatus === 5 && report.notedDeadline === 0 && report.notedLine === 18 && report.notedCount === 1 && report.deviceVector === 0x11 && report.vector === 50 && report.irqLine === 18,
  note: "vector 50 ran the clock driver entry and recorded one expiry; status stayed 5 and the deadline stayed 0 after return; cancel and a future deadline left the line low; a realtime offset did not raise it; the protocol vector stayed in the register; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "clock driver IRQ 50",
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
  lines.push(`statusAfterEntry: ${String(report.statusAfterEntry)}`);
  lines.push(`deadlineAfterEntry: ${String(report.deadlineAfterEntry)}`);
  lines.push(`notedLine: ${String(report.notedLine)}`);
  lines.push(`notedStatus: ${String(report.notedStatus)}`);
  lines.push(`notedDeadline: ${String(report.notedDeadline)}`);
  lines.push(`notedCount: ${String(report.notedCount)}`);
  lines.push(`seen: ${String(report.seen)}`);
  lines.push(`entered: ${String(report.entered)}`);
  lines.push(`delivered: ${String(report.delivered)}`);
  lines.push(`eoi: ${String(report.eoi)}`);
  lines.push(`lineHigh: ${String(report.lineHigh)}`);
  lines.push(`lineLow: ${String(report.lineLow)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "driver irq check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
process.exit(0);
