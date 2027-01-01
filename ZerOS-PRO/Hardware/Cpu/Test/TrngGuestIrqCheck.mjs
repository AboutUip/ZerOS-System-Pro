/**
 * trng0 的 IRQ 20 进入客程序现有中断入口一次。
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
const outDir = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), "TrngGuestIrqCheck-"));
const bundlePath = path.join(outDir, "trng-guest-irq-check.bundle.mjs");
const imagePath = path.join(outDir, "guest.zbin");
const probePath = path.join(outDir, "guest-image");
const logPath = path.join(outDir, "trng-guest-irq-check.log");
const jsonPath = path.join(outDir, "trng-guest-irq-check.json");
const guestPath = path.join(here, "IrqWitness.obr");
const runtimePath = path.join(repo, "ZerOS-PRO", "Hardware", "Cpu", "Bootstrap", "CpuRuntime.ts");

fs.mkdirSync(outDir, { recursive: true });

if (typeof globalThis.postMessage !== "function") {
  globalThis.postMessage = () => {};
}

const built = await esbuild.build({
  entryPoints: [path.join(here, "TrngGuestIrqCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "trng-guest-irq-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.TrngGuestIrqCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const runtime = fs.readFileSync(runtimePath, "utf8");
  if (!runtime.includes("field === 20")) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngGuestIrqCheck] query(1, 20) is missing");
  }
  const guest = fs.readFileSync(guestPath, "utf8");
  if (!guest.includes("zirqTrapEntry") || !guest.includes("trapReturn")) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngGuestIrqCheck] guest entry is missing");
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
    throw new Error("[ZerOS.Hardware.Cpu.TrngGuestIrqCheck] guest image is not ZBIN");
  }
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = await loaded.ZerOS.Hardware.Cpu.runTrngGuestIrqCheck(image);
  if (report.complete !== true || report.handlerRan !== true || report.seen !== 1 || report.entered !== 1) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngGuestIrqCheck] guest interrupt entry did not run once");
  }
} catch (error) {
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
  failed = ascii.length > 0 ? ascii.slice(0, 400) : "[ZerOS.Hardware.Cpu.TrngGuestIrqCheck] guest irq check failed";
} finally {
  fs.rmSync(bundlePath, { force: true });
  fs.rmSync(imagePath, { force: true });
  fs.rmSync(`${imagePath}.debug`, { force: true });
  fs.rmSync(probePath, { force: true });
  fs.rmSync(`${probePath}.debug`, { force: true });
}

const record = {
  device: "trng0",
  driverPhase: "open",
  complete: failed === null && report !== null && report.complete === true,
  handlerRan: failed === null && report !== null && report.handlerRan === true,
  passed: failed === null && report !== null && report.complete === true && report.seen === 1 && report.lineHigh === true && report.lineLow === true && report.fifoAfterEntry === 64,
  note: "guest saw IRQ 20 once; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "trng0 guest IRQ 20",
  record.passed ? "PASS" : "FAIL",
  `complete: ${record.complete ? "true" : "false"}`,
  "driver phase is not finished",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`baseBytes: ${String(report.baseBytes)}`);
  lines.push(`irqLine: ${String(report.irqLine)}`);
  lines.push(`vector: ${String(report.vector)}`);
  lines.push(`seen: ${String(report.seen)}`);
  lines.push(`entered: ${String(report.entered)}`);
  lines.push(`fifoAfterEntry: ${String(report.fifoAfterEntry)}`);
  lines.push(`lineHigh: ${String(report.lineHigh)}`);
  lines.push(`lineLow: ${String(report.lineLow)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "guest irq check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
/* 取指模块的消息通道会留着。记录已经写完，这里结束进程。 */
process.exit(0);
