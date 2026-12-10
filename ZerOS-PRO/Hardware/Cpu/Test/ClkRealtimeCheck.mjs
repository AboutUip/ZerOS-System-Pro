/**
 * 客程序读 CLOCK_REALTIME，并核对有符号偏移只加在实时钟上。
 * 用 esbuild 打一份临时脚本，映像用已经编好的 obrc.exe 编译。
 * 跑完删掉脚本和映像。记录留在 dev/Debug/clk-realtime-drv-20261210/。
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
const outDir = path.join(repo, "dev", "Debug", "clk-realtime-drv-20261210");
const bundlePath = path.join(outDir, "clk-realtime-check.bundle.mjs");
const imagePath = path.join(outDir, "clk-realtime.znb");
const logPath = path.join(outDir, "clk-realtime-check.log");
const jsonPath = path.join(outDir, "clk-realtime-check.json");
const guestPath = path.join(repo, "ZerOS-PRO", "Hardware", "Clock", "Test", "ClkRealtime.obr");
const driverPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clk.obr");
const headerPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clk.mr");

fs.mkdirSync(outDir, { recursive: true });

if (typeof globalThis.postMessage !== "function") {
  globalThis.postMessage = () => {};
}

const built = await esbuild.build({
  entryPoints: [path.join(here, "ClkRealtimeCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "clk-realtime-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] esbuild produced no bundle");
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
  return ascii.length > 0 ? ascii.slice(0, 500) : "[ZerOS.Hardware.Cpu.ClkRealtimeCheck] realtime read check failed";
}

let report = null;
let failed = null;
try {
  const header = fs.readFileSync(headerPath, "utf8");
  if (!header.includes("BarBase = 30098849792L") || !header.includes("clkRealtime")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] driver window is missing");
  }
  if (!header.includes("RealtimeLo") || !header.includes("RealtimeHi") || !header.includes("OffsetLo") || !header.includes("OffsetHi")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] realtime registers are missing");
  }
  if (!header.includes("驱动阶段还没有做完")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] driver phase was marked finished");
  }
  const driver = fs.readFileSync(driverPath, "utf8");
  if (!driver.includes("clkMonotonic") || !driver.includes("clkRealtime")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] driver read is missing");
  }
  if (!driver.includes("ClkReg::RealtimeLo") || !driver.includes("ClkReg::RealtimeHi")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] realtime halves were not read");
  }
  if (!driver.includes("ClkReg::CountLo") || !driver.includes("ClkReg::CountHi")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] monotonic read is missing");
  }
  if (driver.includes("dwell") || driver.includes("Deadline") || driver.includes("Command") || driver.includes("Vector")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] comparator or vector was pulled into the driver");
  }
  if (!driver.includes("驱动阶段还没有做完")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] driver phase was marked finished");
  }
  const guest = fs.readFileSync(guestPath, "utf8");
  if (!guest.includes("clkRealtime") || !guest.includes("clkMonotonic") || guest.includes("dwell")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] guest read is missing");
  }
  if (!guest.includes("ClkReg::OffsetLo") || !guest.includes("ClkReg::OffsetHi")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] guest did not write the offset");
  }
  execFileSync(
    path.join(repo, "Compiler", "ObrCompiler", "obrc.exe"),
    [
      guestPath,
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
  report = await loaded.ZerOS.Hardware.Cpu.runClkRealtimeCheck(image);
  if (report.complete !== false || report.zeroMatched !== true || report.onlyRealtimeShifted !== true || report.rax !== 0 || report.reads !== 16 || report.writes !== 2) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkRealtimeCheck] realtime reads did not follow the monotonic sample");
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
  passed: failed === null && report !== null && report.zeroMatched === true && report.onlyRealtimeShifted === true && report.pageExcluded === true && report.trngSeparated === true && report.reads === 16 && report.writes === 2 && report.rax === 0,
  note: "guest read CLOCK_REALTIME against the monotonic sample; offset changes only realtime; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "clock realtime read",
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
  lines.push(`before: ${String(report.before)}`);
  lines.push(`monoZero: ${String(report.monoZero)}`);
  lines.push(`realZero: ${String(report.realZero)}`);
  lines.push(`zeroGap: ${String(report.zeroGap)}`);
  lines.push(`offset: ${String(report.offset)}`);
  lines.push(`monoShift: ${String(report.monoShift)}`);
  lines.push(`realShift: ${String(report.realShift)}`);
  lines.push(`shiftGap: ${String(report.shiftGap)}`);
  lines.push(`after: ${String(report.after)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "realtime read check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
process.exit(0);
