/**
 * 同一份链接里，向量 50 进时钟记账，向量 52 进重播种。
 * 用 esbuild 打一份临时脚本，映像用已经编好的 obrc.exe 编译。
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
const outDir = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), "IrqDispatchCheck-"));
const bundlePath = path.join(outDir, "irq-dispatch-check.bundle.mjs");
const imagePath = path.join(outDir, "dispatch.zbin");
const logPath = path.join(outDir, "irq-dispatch-check.log");
const jsonPath = path.join(outDir, "irq-dispatch-check.json");
const waitPath = path.join(here, "IrqDispatchWait.obr");
const dispatchPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "irqdispatch.obr");
const clockPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clkirq.obr");
const clockHeaderPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clkirq.mr");
const rngPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "rng.obr");
const rngHeaderPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "rng.mr");

fs.mkdirSync(outDir, { recursive: true });

if (typeof globalThis.postMessage !== "function") {
  globalThis.postMessage = () => {};
}

const built = await esbuild.build({
  entryPoints: [path.join(here, "IrqDispatchCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "irq-dispatch-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] esbuild produced no bundle");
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
  return ascii.length > 0 ? ascii.slice(0, 500) : "[ZerOS.Hardware.Cpu.IrqDispatchCheck] dispatch check failed";
}

function linesOf(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

let report = null;
let failed = null;
try {
  const dispatch = linesOf(dispatchPath);
  if (!dispatch.includes("export deRfun zirqTrapEntry") || !dispatch.includes("trapReturn") || !dispatch.includes("clkIrqAccount(") || !dispatch.includes("rngIrqReseed()")) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] dispatch entry is missing");
  }
  if (!dispatch.includes("驱动阶段还没有做完") || dispatch.includes("已经做完")) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] driver phase was marked finished");
  }
  const clock = linesOf(clockPath);
  if (clock.includes("zirqTrapEntry") || clock.includes("trapReturn") || !clock.includes("export deRfun clkIrqAccount") || !clock.includes("ClkIrq::Line")) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] clock accounting is no longer its own function");
  }
  if (!clock.includes("ClkReg::Status") || !clock.includes("ClkReg::DeadlineLo") || !clock.includes("ClkReg::DeadlineHi") || !clock.includes("驱动阶段还没有做完")) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] clock record changed");
  }
  const clockHeader = linesOf(clockHeaderPath);
  if (!clockHeader.includes("Base = 78765000") || !clockHeader.includes("Line = 18") || !clockHeader.includes("Vector = 50") || !clockHeader.includes("clkIrqAccount")) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] clock witness layout is missing");
  }
  const rng = linesOf(rngPath);
  if (rng.includes("zirqTrapEntry") || rng.includes("trapReturn") || !rng.includes("export deRfun rngIrqReseed") || !rng.includes("0x61707865L")) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] reseed steps changed or still export the entry");
  }
  const rngHeader = linesOf(rngHeaderPath);
  if (!rngHeader.includes("Base = 78753750") || !rngHeader.includes("Words = 10") || !rngHeader.includes("Vector = 52") || !rngHeader.includes("rngIrqReseed")) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] reseed witness layout is missing");
  }
  const wait = linesOf(waitPath);
  if (wait.includes("zirqTrapEntry") || wait.includes("ClkReg") || wait.includes("RngReg::Data") || wait.includes("dwell")) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] wait program is the interrupt entry");
  }
  execFileSync(
    process.env.OBRC || path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"),
    [
      waitPath,
      dispatchPath,
      clockPath,
      rngPath,
      "--freestanding",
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
  const debugLines = debug.split(/\n/);
  const entryLines = debugLines.filter((line) => line.includes("zirqTrapEntry"));
  const clockLines = debugLines.filter((line) => line.includes("clkIrqAccount"));
  const reseedLines = debugLines.filter((line) => line.includes("rngIrqReseed"));
  if (entryLines.length === 0 || entryLines.some((line) => !line.includes("irqdispatch.obr") || line.includes("clkirq.obr") || line.includes("rng.obr") || line.includes("IrqDispatchWait.obr"))) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] zirqTrapEntry is not only in irqdispatch.obr");
  }
  if (clockLines.length === 0 || clockLines.some((line) => !line.includes("clkirq.obr"))) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] clock accounting is not in clkirq.obr");
  }
  if (reseedLines.length === 0 || reseedLines.some((line) => !line.includes("rng.obr"))) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] reseed is not in rng.obr");
  }
  const image = fs.readFileSync(imagePath);
  if (image.length < 12 || image.subarray(0, 4).toString("latin1") !== "ZBIN") {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] dispatch image is not ZBIN");
  }
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = await loaded.ZerOS.Hardware.Cpu.runIrqDispatchCheck(image);
  if (report.sameLink !== true || report.clockEntered !== true || report.reseedEntered !== true || report.complete !== false || report.driverFinished !== false) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] both vectors did not run in the same link");
  }
  if (report.notedLine !== 18 || report.notedStatus !== 5 || report.notedDeadline !== 0 || report.notedCount !== 1 || report.statusAfterEntry !== 5 || report.deadlineAfterEntry !== 0) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] clock record did not match the deadline");
  }
  if (report.reseedCount !== 1 || report.fifoAfter !== 54 || report.seedFromData !== true || report.seedWords !== 10) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] reseed did not run from vector 52");
  }
  if (report.delivered !== 2 || report.completed !== 2 || report.eoi !== 0 || report.lastVector !== 52 || report.clockVector !== 50 || report.reseedVector !== 52) {
    throw new Error("[ZerOS.Hardware.Cpu.IrqDispatchCheck] the two vectors did not both return");
  }
} catch (error) {
  failed = asciiError(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
  fs.rmSync(imagePath, { force: true });
  fs.rmSync(`${imagePath}.debug`, { force: true });
}

const passed = failed === null && report !== null && report.sameLink === true && report.clockEntered === true && report.reseedEntered === true && report.complete === false && report.driverFinished === false && report.notedLine === 18 && report.notedStatus === 5 && report.notedDeadline === 0 && report.notedCount === 1 && report.statusAfterEntry === 5 && report.deadlineAfterEntry === 0 && report.reseedCount === 1 && report.fifoAfter === 54 && report.seedFromData === true && report.delivered === 2 && report.completed === 2 && report.eoi === 0 && report.lastVector === 52;
const record = {
  device: "clock+trng0",
  driverPhase: "open",
  complete: false,
  sameLink: failed === null && report !== null && report.sameLink === true,
  clockEntered: failed === null && report !== null && report.clockEntered === true,
  reseedEntered: failed === null && report !== null && report.reseedEntered === true,
  passed,
  note: "one link: vector 50 entered the clock accounting and recorded line 18, status 5, deadline 0, count 1; vector 52 entered the existing reseed; other vectors leave through trapReturn; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "irq dispatch vectors 50 and 52",
  passed ? "PASS" : "FAIL",
  "complete: false",
  "driver phase is not finished",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`clockVector: ${String(report.clockVector)}`);
  lines.push(`reseedVector: ${String(report.reseedVector)}`);
  lines.push(`notedLine: ${String(report.notedLine)}`);
  lines.push(`notedStatus: ${String(report.notedStatus)}`);
  lines.push(`notedDeadline: ${String(report.notedDeadline)}`);
  lines.push(`notedCount: ${String(report.notedCount)}`);
  lines.push(`fifoBefore: ${String(report.fifoBefore)}`);
  lines.push(`fifoAfter: ${String(report.fifoAfter)}`);
  lines.push(`reseedCount: ${String(report.reseedCount)}`);
  lines.push(`delivered: ${String(report.delivered)}`);
  lines.push(`completed: ${String(report.completed)}`);
  lines.push(`lastVector: ${String(report.lastVector)}`);
  lines.push(`eoi: ${String(report.eoi)}`);
  lines.push(`seedFromData: ${String(report.seedFromData)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!passed) {
  console.error(failed ?? "dispatch check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
process.exit(0);
