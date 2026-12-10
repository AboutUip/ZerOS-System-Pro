/**
 * trng0 座位核对。
 * 用 esbuild 打一份临时脚本，跑完立刻删掉。
 * 记录留在 dev/Debug/rng-drv-20261210/。不占用 5173 或 5181。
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
const outDir = path.join(repo, "dev", "Debug", "rng-drv-20261210");
const bundlePath = path.join(outDir, "entropy-seat-check.bundle.mjs");
const objectPath = path.join(outDir, "rng-check.zlo");
const logPath = path.join(outDir, "entropy-seat-check.log");
const jsonPath = path.join(outDir, "entropy-seat-check.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "EntropySeatCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "entropy-seat-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Motherboard.EntropySeatCheck] esbuild produced no bundle");
}

fs.writeFileSync(bundlePath, output);

let report = null;
let failed = null;
try {
  const loaded = await import(pathToFileURL(bundlePath).href);
  report = loaded.ZerOS.Hardware.Motherboard.runEntropySeatCheck();
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
}

const header = fs.readFileSync(path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "rng.mr"), "utf8");
const driverBar = header.includes("BarBase = 30098653184L");
let compiled = false;
let compileError = null;
if (failed === null) {
  try {
    execFileSync(
      path.join(repo, "Compiler", "ObrCompiler", "obrc.exe"),
      [
        "-c",
        "-version",
        "2",
        "-I",
        path.join(repo, "ZerOS-PRO", "Hardware", "Memory"),
        "-o",
        objectPath,
        path.join(repo, "ZerOS-PRO", "Kernel", "Drv", "rng.obr"),
      ],
      { stdio: "pipe" },
    );
    compiled = true;
  } catch (error) {
    compileError = error instanceof Error ? error.message : String(error);
    failed = "rng.obr did not compile";
  } finally {
    fs.rmSync(objectPath, { force: true });
  }
}

const record = {
  device: "trng0",
  driverPhase: "seated",
  complete: false,
  passed: failed === null && driverBar && compiled,
  driverBar,
  compiled,
  compileError,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "trng0 seat and DATA port",
  record.passed ? "PASS" : "FAIL",
  "complete: false",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`baseBytes: ${String(report.baseBytes)}`);
  lines.push(`irqLine: ${String(report.irqLine)}`);
  lines.push(`fifoWords: ${String(report.fifoWords)}`);
  lines.push(`levelAfterSeed: ${String(report.levelAfterSeed)}`);
  lines.push(`levelAfterRefill: ${String(report.levelAfterRefill)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (!record.passed) {
  console.error(failed ?? "seat check failed");
  process.exit(1);
}
console.log(lines.join("\n"));
