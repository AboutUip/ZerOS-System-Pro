/**
 * 向量 52 进入分发文件，再调用 rng.obr 里已经写好的重播种。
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
const outDir = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), "TrngReseedIrqCheck-"));
const bundlePath = path.join(outDir, "trng-reseed-irq-check.bundle.mjs");
const imagePath = path.join(outDir, "driver.zbin");
const logPath = path.join(outDir, "trng-reseed-irq-check.log");
const jsonPath = path.join(outDir, "trng-reseed-irq-check.json");
const waitPath = path.join(here, "ReseedIrqWait.obr");
const driverPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "rng.obr");
const headerPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "rng.mr");
const dispatchPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "irqdispatch.obr");
const clockPath = path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "clkirq.obr");
const runtimePath = path.join(repo, "ZerOS-PRO", "Hardware", "Cpu", "Bootstrap", "CpuRuntime.ts");

fs.mkdirSync(outDir, { recursive: true });

if (typeof globalThis.postMessage !== "function") {
  globalThis.postMessage = () => {};
}

const built = await esbuild.build({
  entryPoints: [path.join(here, "TrngReseedIrqCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "trng-reseed-irq-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] esbuild produced no bundle");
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
  return ascii.length > 0 ? ascii.slice(0, 500) : "[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] reseed irq check failed";
}

let report = null;
let failed = null;
try {
  const runtime = fs.readFileSync(runtimePath, "utf8");
  if (!runtime.includes("field === 20")) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] query(1, 20) is missing");
  }
  const driver = fs.readFileSync(driverPath, "utf8");
  if (driver.includes("zirqTrapEntry") || !driver.includes("rngIrqReseed") || !driver.includes("rngReseed()") || !driver.includes("0x61707865L")) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] driver reseed entry is missing");
  }
  const dispatch = fs.readFileSync(dispatchPath, "utf8");
  if (!dispatch.includes("zirqTrapEntry") || !dispatch.includes("rngIrqReseed()")) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] dispatch entry is missing");
  }
  const header = fs.readFileSync(headerPath, "utf8");
  if (!header.includes("Base = 78753750") || !header.includes("Words = 10") || !header.includes("Vector = 52")) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] driver witness layout is missing");
  }
  const wait = fs.readFileSync(waitPath, "utf8");
  if (wait.includes("zirqTrapEntry") || wait.includes("RngReg::Data")) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] wait program is the interrupt entry");
  }
  execFileSync(
    process.env.OBRC || path.join(repo, "Compiler", "ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"),
    [
      waitPath,
      driverPath,
      clockPath,
      dispatchPath,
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
  const entryLines = debug.split(/\n/).filter((line) => line.includes("zirqTrapEntry"));
  const driverHandles = entryLines.length > 0 && entryLines.every((line) => line.includes("irqdispatch.obr"));
  if (!driverHandles || entryLines.some((line) => line.includes("rng.obr"))) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] zirqTrapEntry is not in irqdispatch.obr");
  }
  const image = fs.readFileSync(imagePath);
  if (image.length < 12 || image.subarray(0, 4).toString("latin1") !== "ZBIN") {
    throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] driver image is not ZBIN");
  }
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = await loaded.ZerOS.Hardware.Cpu.runTrngReseedIrqCheck(image);
  if (report.reseedRan !== true || report.seedFromData !== true || report.fifoAfter !== 54 || report.driverFinished !== false) {
    throw new Error("[ZerOS.Hardware.Cpu.TrngReseedIrqCheck] reseed did not run from vector 52");
  }
} catch (error) {
  failed = asciiError(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
  fs.rmSync(imagePath, { force: true });
  fs.rmSync(`${imagePath}.debug`, { force: true });
}

const record = {
  device: "trng0",
  driverPhase: "open",
  complete: failed === null && report !== null && report.reseedRan === true,
  reseedRan: failed === null && report !== null && report.reseedRan === true,
  seedFromData: failed === null && report !== null && report.seedFromData === true,
  passed: failed === null && report !== null && report.reseedRan === true && report.seedFromData === true && report.fifoAfter === 54 && report.entered === 1 && report.driverFinished === false,
  note: "vector 52 ran the driver reseed steps; driver phase is not finished",
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "trng0 vector 52 reseed",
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
  lines.push(`entered: ${String(report.entered)}`);
  lines.push(`fifoBefore: ${String(report.fifoBefore)}`);
  lines.push(`fifoAfter: ${String(report.fifoAfter)}`);
  lines.push(`reseedCount: ${String(report.reseedCount)}`);
  lines.push(`seedFromData: ${String(report.seedFromData)}`);
  lines.push(`driverFinished: false`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "reseed irq check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
process.exit(0);
