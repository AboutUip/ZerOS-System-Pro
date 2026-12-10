/**
 * 客程序设置绝对期限，读回同一个数，并核对到点和取消。
 * 用 esbuild 打一份临时脚本，映像用已经编好的 obrc.exe 编译。
 * 跑完删掉脚本和映像。记录留在 dev/Debug/clk-deadline-20261210/。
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
const outDir = path.join(repo, "dev", "Debug", "clk-deadline-20261210");
const bundlePath = path.join(outDir, "clk-deadline-check.bundle.mjs");
const imagePath = path.join(outDir, "clk-deadline.znb");
const logPath = path.join(outDir, "clk-deadline-check.log");
const jsonPath = path.join(outDir, "clk-deadline-check.json");
const guestPath = path.join(repo, "ZerOS-PRO", "Hardware", "Clock", "Test", "ClkDeadline.obr");
const readPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clk.obr");
const driverPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clkdeadline.obr");
const headerPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clk.mr");
const deadlineHeaderPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clkdeadline.mr");

fs.mkdirSync(outDir, { recursive: true });

if (typeof globalThis.postMessage !== "function") {
  globalThis.postMessage = () => {};
}

const built = await esbuild.build({
  entryPoints: [path.join(here, "ClkDeadlineCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "clk-deadline-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] esbuild produced no bundle");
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
  return ascii.length > 0 ? ascii.slice(0, 500) : "[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline check failed";
}

let report = null;
let failed = null;
try {
  const header = fs.readFileSync(headerPath, "utf8");
  if (!header.includes("BarBase = 30098849792L") || !header.includes("DeadlineLo = 40") || !header.includes("DeadlineHi = 44")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline registers are missing");
  }
  if (!header.includes("Command = 24") || !header.includes("Status = 28")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] command and status registers are missing");
  }
  if (!header.includes("驱动阶段还没有做完") || header.includes("Vector =")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] driver phase was marked finished");
  }
  const deadlineHeader = fs.readFileSync(deadlineHeaderPath, "utf8");
  if (!deadlineHeader.includes("clkDeadlineSet") || !deadlineHeader.includes("clkDeadline") || !deadlineHeader.includes("clkStatus") || !deadlineHeader.includes("clkCancel")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline entry points are missing");
  }
  if (!deadlineHeader.includes("Set = 1") || !deadlineHeader.includes("Cancel = 2") || !deadlineHeader.includes("Pending = 4")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline enums are missing");
  }
  if (!deadlineHeader.includes("驱动阶段还没有做完") || deadlineHeader.includes("dwell") || deadlineHeader.includes("Vector")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline header delivers or waits");
  }
  const reader = fs.readFileSync(readPath, "utf8");
  if (!reader.includes("clkMonotonic") || !reader.includes("clkRealtime") || reader.includes("dwell")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] monotonic read was dropped");
  }
  const driver = fs.readFileSync(driverPath, "utf8");
  if (!driver.includes("clkDeadlineSet") || !driver.includes("clkDeadline") || !driver.includes("clkStatus") || !driver.includes("clkCancel")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline driver is missing");
  }
  if (!driver.includes("ClkReg::DeadlineLo") || !driver.includes("ClkReg::DeadlineHi") || !driver.includes("ClkCommand::Set") || !driver.includes("ClkCommand::Cancel")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline was not committed through the registers");
  }
  if (driver.includes("dwell") || driver.includes("Vector") || driver.includes("zirq") || !driver.includes("驱动阶段还没有做完")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline driver delivers or was marked finished");
  }
  const guest = fs.readFileSync(guestPath, "utf8");
  if (!guest.includes("clkDeadlineSet") || !guest.includes("clkDeadline") || !guest.includes("clkStatus") || !guest.includes("clkCancel") || guest.includes("dwell")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] guest deadline program is missing");
  }
  if (!guest.includes("ClkReg::OffsetLo") || !guest.includes("ClkReg::OffsetHi")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] guest did not move the realtime offset");
  }
  execFileSync(
    path.join(repo, "Compiler", "ObrCompiler", "obrc.exe"),
    [
      guestPath,
      readPath,
      driverPath,
      "-version",
      "2",
      "-slot",
      "0",
      "-I",
      path.join(repo, "Compiler", "ObrCompiler", "lib"),
      "-I",
      path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
      "-I",
      path.join(repo, "ZerOS-PRO", "Kernel", "Drv"),
      "-o",
      imagePath,
    ],
    { stdio: "pipe" },
  );
  const image = fs.readFileSync(imagePath);
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = await loaded.ZerOS.Hardware.Cpu.runClkDeadlineCheck(image);
  if (report.complete !== false || report.pastDue !== true || report.cancelQuiet !== true || report.futureHeld !== true || report.futureQuiet !== true || report.offsetQuiet !== true || report.vectors !== 0 || report.rax !== 0 || report.reads !== 46 || report.writes !== 9) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkDeadlineCheck] deadline status did not follow the monotonic deadline");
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
  passed: failed === null && report !== null && report.pastDue === true && report.cancelQuiet === true && report.futureHeld === true && report.futureQuiet === true && report.offsetQuiet === true && report.vectors === 0 && report.pageExcluded === true && report.trngSeparated === true && report.reads === 46 && report.writes === 9 && report.rax === 0,
  note: "guest programmed an absolute monotonic deadline and read the same value back; status shows due only when that deadline is already behind monotonic time; cancel stays quiet after the deadline; a realtime offset does not make it due; no vector was delivered; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "clock deadline",
  record.passed ? "PASS" : "FAIL",
  "complete: false",
  "driver phase is not finished",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`baseBytes: ${String(report.baseBytes)}`);
  lines.push(`reads: ${String(report.reads)}`);
  lines.push(`writes: ${String(report.writes)}`);
  lines.push(`vectors: ${String(report.vectors)}`);
  lines.push(`monoFirst: ${String(report.monoFirst)}`);
  lines.push(`pastDeadline: ${String(report.pastDeadline)}`);
  lines.push(`pastStatus: ${String(report.pastStatus)}`);
  lines.push(`dueDeadline: ${String(report.dueDeadline)}`);
  lines.push(`clearedStatus: ${String(report.clearedStatus)}`);
  lines.push(`keptDeadline: ${String(report.keptDeadline)}`);
  lines.push(`monoSample: ${String(report.monoSample)}`);
  lines.push(`futureDeadline: ${String(report.futureDeadline)}`);
  lines.push(`futureRead: ${String(report.futureRead)}`);
  lines.push(`futureStatus: ${String(report.futureStatus)}`);
  lines.push(`offsetStatus: ${String(report.offsetStatus)}`);
  lines.push(`monoAfter: ${String(report.monoAfter)}`);
  lines.push(`offset: ${String(report.offset)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "deadline check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
process.exit(0);
