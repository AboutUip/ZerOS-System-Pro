/**
 * ZCLK1 定时器自检运行器。
 * 用 esbuild 把带命名空间的 TypeScript 打成一份临时脚本，子进程跑完就删掉。
 * 记录留在 dev/Debug/clk-realtime-20261210/。不占用 5173 或 5181。
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const esbuild = require("../../../../Toolchain/node_modules/esbuild/lib/main.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../../..");
const outDir = path.join(repo, "dev", "Debug", "clk-realtime-20261210");
const bundlePath = path.join(outDir, "timer-self-check.bundle.mjs");
const entryPath = path.join(outDir, "timer-self-check.entry.mjs");
const logPath = path.join(outDir, "timer-self-check.log");
const jsonPath = path.join(outDir, "timer-self-check.json");

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "TimerSelfCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "timer-self-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Clock.TimerCheck] esbuild produced no bundle");
}

const entrySource = [
  'import { pathToFileURL } from "node:url";',
  `const loaded = await import(pathToFileURL(${JSON.stringify(bundlePath)}).href);`,
  "const report = loaded.ZerOS.Hardware.Clock.runTimerSelfCheck();",
  "process.stdout.write(JSON.stringify(report));",
  "",
].join("\n");

let report = null;
let failed = null;
try {
  fs.writeFileSync(bundlePath, output);
  fs.writeFileSync(entryPath, entrySource);
  const child = spawnSync(process.execPath, [entryPath], {
    encoding: "utf8",
    timeout: 20000,
    windowsHide: true,
  });
  if (child.error) {
    failed = child.error.message;
  } else if ((child.status ?? 1) !== 0) {
    const detail = child.stderr.trim();
    failed = detail.length > 0 ? detail : `self-check exited ${String(child.status)}`;
  } else {
    report = JSON.parse(child.stdout);
  }
} catch (error) {
  failed = error instanceof Error ? error.message : String(error);
} finally {
  fs.rmSync(bundlePath, { force: true });
  fs.rmSync(entryPath, { force: true });
}

const record = {
  protocol: "ZCLK1",
  device: "timer",
  realtime: "monotonic-plus-signed-offset",
  seated: false,
  driver: false,
  passed: failed === null,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "ZCLK1 realtime offset self-check",
  failed === null ? "PASS" : "FAIL",
  "seated: no",
  "driver: no",
  "realtime: monotonic plus signed offset",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`cases: ${report.cases.join(", ")}`);
  lines.push(`vector: ${String(report.vector)}`);
  lines.push(`cores: ${String(report.cores)}`);
  lines.push(`fixedTickHz: ${String(report.fixedTickHz)}`);
  lines.push(`hostSample: ${String(report.hostSample)}`);
}
fs.writeFileSync(logPath, `${lines.join("\n")}\n`);

if (failed !== null) {
  console.error(failed);
  process.exitCode = 1;
} else {
  console.log(`PASS ${String(report.cases.length)} cases`);
}
