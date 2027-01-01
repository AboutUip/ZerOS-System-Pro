/**
 * 时钟线 18 为高时，客程序的现有中断入口进去一次。
 * 用 esbuild 打一份临时脚本，客程序用已经编好的 obrc.exe 编译。
 * 诊断输出写入独立临时目录。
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
import os from "node:os";
const outDir = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), "ClkGuestIrqCheck-"));
const bundlePath = path.join(outDir, "clk-guest-irq-check.bundle.mjs");
const imagePath = path.join(outDir, "guest.zbin");
const logPath = path.join(outDir, "clk-guest-irq-check.log");
const jsonPath = path.join(outDir, "clk-guest-irq-check.json");
const guestPath = path.join(here, "IrqWitness.obr");

fs.mkdirSync(outDir, { recursive: true });

if (typeof globalThis.postMessage !== "function") {
  globalThis.postMessage = () => {};
}

const built = await esbuild.build({
  entryPoints: [path.join(here, "ClkGuestIrqCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "clk-guest-irq-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] esbuild produced no bundle");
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
  return ascii.length > 0 ? ascii.slice(0, 500) : "[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] guest irq check failed";
}

let report = null;
let failed = null;
try {
  const guest = fs.readFileSync(guestPath, "utf8");
  if (!guest.includes("zirqTrapEntry") || !guest.includes("trapReturn")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] guest entry is missing");
  }
  if (guest.includes("ClkReg") || guest.includes("Cancel") || guest.includes("Deadline")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] guest handler touches the clock");
  }
  execFileSync(
    process.env.OBRC || path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"),
    [
      guestPath,
      "--freestanding",
      "-I",
      path.join(repo, "Compiler", "ObrCompiler", "lib"),
      "-I",
      path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
      "-I",
      path.join(repo, "ZerOS-PRO", "Hardware", "Motherboard"),
      "-o",
      imagePath,
    ],
    { stdio: "pipe" },
  );
  const image = fs.readFileSync(imagePath);
  if (image.length < 12 || image.subarray(0, 4).toString("latin1") !== "ZBIN") {
    throw new Error("[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] guest image is not ZBIN");
  }
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = await loaded.ZerOS.Hardware.Cpu.runClkGuestIrqCheck(image);
  if (report.complete !== false || report.handlerRan !== true || report.seen !== 1 || report.entered !== 1 || report.delivered !== 1) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] guest interrupt entry did not run once");
  }
  if (report.pastStatus !== 5 || report.clearedStatus !== 0 || report.futureStatus !== 1 || report.offsetStatus !== 1) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] deadline status changed");
  }
  if (report.deviceVector !== 0x11 || report.vector !== 50 || report.irqLine !== 18) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] clock vector or line changed");
  }
  if (report.lineHigh !== true || report.lineLow !== true || report.futureQuiet !== true || report.offsetQuiet !== true || report.statusAfterEntry !== 5) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkGuestIrqCheck] clock line did not follow the deadline");
  }
} catch (error) {
  failed = asciiError(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
  fs.rmSync(imagePath, { force: true });
  fs.rmSync(`${imagePath}.debug`, { force: true });
}

const record = {
  device: "clock",
  driverPhase: "open",
  complete: false,
  handlerRan: failed === null && report !== null && report.handlerRan === true,
  passed: failed === null && report !== null && report.complete === false && report.handlerRan === true && report.seen === 1 && report.entered === 1 && report.delivered === 1 && report.eoi === 0 && report.lineHigh === true && report.lineLow === true && report.futureQuiet === true && report.offsetQuiet === true && report.trngUntouched === true && report.pastStatus === 5 && report.clearedStatus === 0 && report.futureStatus === 1 && report.offsetStatus === 1 && report.statusAfterEntry === 5 && report.deviceVector === 0x11 && report.vector === 50 && report.irqLine === 18,
  note: "guest interrupt entry ran once while clock line 18 was high; the handler only recorded the sighting and returned on the same frame; cancel and a future deadline left the line low; a realtime offset did not raise it; the protocol vector stayed in the register; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "clock guest IRQ 18",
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
  lines.push(`seen: ${String(report.seen)}`);
  lines.push(`entered: ${String(report.entered)}`);
  lines.push(`delivered: ${String(report.delivered)}`);
  lines.push(`eoi: ${String(report.eoi)}`);
  lines.push(`lineHigh: ${String(report.lineHigh)}`);
  lines.push(`lineLow: ${String(report.lineLow)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "guest irq check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
process.exit(0);
