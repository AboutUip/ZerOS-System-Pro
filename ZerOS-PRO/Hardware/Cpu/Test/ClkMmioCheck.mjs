/**
 * 客程序连续两次读单调纳秒。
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
const outDir = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), "ClkMmioCheck-"));
const bundlePath = path.join(outDir, "clk-mmio-check.bundle.mjs");
const imagePath = path.join(outDir, "clk-read.zbin");
const logPath = path.join(outDir, "clk-mmio-check.log");
const jsonPath = path.join(outDir, "clk-mmio-check.json");
const guestPath = path.join(repo, "ZerOS-PRO", "Hardware", "Clock", "Test", "ClkRead.obr");
const driverPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clk.obr");
const headerPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clk.mr");

fs.mkdirSync(outDir, { recursive: true });

if (typeof globalThis.postMessage !== "function") {
  globalThis.postMessage = () => {};
}

const built = await esbuild.build({
  entryPoints: [path.join(here, "ClkMmioCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "clk-mmio-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.ClkMmioCheck] esbuild produced no bundle");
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
  return ascii.length > 0 ? ascii.slice(0, 500) : "[ZerOS.Hardware.Cpu.ClkMmioCheck] clock read check failed";
}

let report = null;
let failed = null;
try {
  const header = fs.readFileSync(headerPath, "utf8");
  if (!header.includes("BarBase = 9663741952L") || !header.includes("CountLo = 32") || !header.includes("CountHi = 36")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkMmioCheck] driver window is missing");
  }
  const driver = fs.readFileSync(driverPath, "utf8");
  if (!driver.includes("clkMonotonic") || !driver.includes("ClkReg::CountLo") || !driver.includes("ClkReg::CountHi")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkMmioCheck] driver read is missing");
  }
  const guest = fs.readFileSync(guestPath, "utf8");
  if (!guest.includes("clkMonotonic") || guest.includes("dwell")) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkMmioCheck] guest read is missing");
  }
  execFileSync(
    process.env.OBRC || path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"),
    [
      guestPath,
      driverPath,
      "--freestanding",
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
  report = await loaded.ZerOS.Hardware.Cpu.runClkMmioCheck(image);
  if (report.complete !== false || report.ordered !== true || report.r0 !== 0 || report.reads !== 8) {
    throw new Error("[ZerOS.Hardware.Cpu.ClkMmioCheck] monotonic reads did not stay ordered");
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
  passed: failed === null && report !== null && report.ordered === true && report.pageExcluded === true && report.trngSeparated === true && report.reads === 8 && report.r0 === 0,
  note: "guest read monotonic nanoseconds twice; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "clock monotonic read",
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
  lines.push(`before: ${String(report.before)}`);
  lines.push(`first: ${String(report.first)}`);
  lines.push(`second: ${String(report.second)}`);
  lines.push(`after: ${String(report.after)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "clock read check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
process.exit(0);
