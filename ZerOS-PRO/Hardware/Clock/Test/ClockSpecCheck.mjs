/**
 * ZCLK1 规格读回自检运行器。
 * 用 esbuild 把带命名空间的 TypeScript 打成一份临时脚本，子进程跑完就删掉。
 * 记录留在 dev/Debug/clk-spec-20261210/。不占用 5173 或 5181。
 * 这一步没有驱动，没有向 CPU 投递，也没有记账。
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
const outDir = path.join(repo, "dev", "Debug", "clk-spec-20261210");
const bundlePath = path.join(outDir, "clock-spec-check.bundle.mjs");
const entryPath = path.join(outDir, "clock-spec-check.entry.mjs");
const logPath = path.join(outDir, "clock-spec-check.log");
const jsonPath = path.join(outDir, "clock-spec-check.json");
const specPath = path.join(repo, "ZerOS-PRO", "Hardware", "Machine", "MachineSpec.v2.draft.json");

const expectedCases = [
  "identity",
  "host-source",
  "shared-count",
  "count-latch",
  "stage-set",
  "tickless-fire",
  "cancel",
  "stop-continue",
  "fixed-tick",
  "fixed-stop",
  "core-split",
  "counter-limit",
  "reject",
  "realtime-zero",
  "realtime-offset",
  "realtime-deadline",
  "spec-readback",
];

fs.mkdirSync(outDir, { recursive: true });

const built = await esbuild.build({
  entryPoints: [path.join(here, "TimerSelfCheck.ts")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  write: false,
  outfile: "clock-spec-check.js",
  logLevel: "silent",
});

const output = built.outputFiles?.[0]?.text;
if (typeof output !== "string" || output.length === 0) {
  throw new Error("[ZerOS.Hardware.Clock.ClockSpecCheck] esbuild produced no bundle");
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
    if (failed === null) {
      failed = compareSpec(report);
    }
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
  spec: "clock",
  seated: false,
  driver: false,
  delivery: false,
  accounting: false,
  passed: failed === null,
  error: failed,
  report,
};
fs.writeFileSync(jsonPath, `${JSON.stringify(record, null, 2)}\n`);

const lines = [
  "ZCLK1 clock spec self-check",
  failed === null ? "PASS" : "FAIL",
  "seated: no",
  "driver: no",
  "delivery: no",
  "accounting: no",
];
if (failed !== null) {
  lines.push(failed);
}
if (report !== null) {
  lines.push(`cases: ${report.cases.join(", ")}`);
  lines.push(`source: ${String(report.source)}`);
  lines.push(`hz: ${String(report.hz)}`);
  lines.push(`seed: ${String(report.seed)}`);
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

function compareSpec(actual) {
  const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
  const clock = spec.clock;
  if (clock === null || typeof clock !== "object") {
    return "[ZerOS.Hardware.Clock.ClockSpecCheck] clock section is missing";
  }
  const rows = [
    [clock.source, actual.source, "source"],
    [clock.hz, actual.hz, "hz"],
    [clock.seed, actual.seed, "seed"],
  ];
  for (const row of rows) {
    if (row[0] !== row[1]) {
      return `[ZerOS.Hardware.Clock.ClockSpecCheck] spec ${String(row[2])} is ${String(row[0])} report ${String(row[1])}`;
    }
  }
  if (actual.seated !== false) {
    return "[ZerOS.Hardware.Clock.ClockSpecCheck] device was reported seated";
  }
  if (actual.fixedTickHz !== 1000) {
    return `[ZerOS.Hardware.Clock.ClockSpecCheck] debug tick is ${String(actual.fixedTickHz)}`;
  }
  if (actual.hz === actual.fixedTickHz) {
    return "[ZerOS.Hardware.Clock.ClockSpecCheck] spec hz collapsed onto the debug tick";
  }
  if (!Array.isArray(actual.cases) || actual.cases.length !== expectedCases.length) {
    return `[ZerOS.Hardware.Clock.ClockSpecCheck] case count ${String(actual.cases?.length)}`;
  }
  for (let index = 0; index < expectedCases.length; index += 1) {
    if (actual.cases[index] !== expectedCases[index]) {
      return `[ZerOS.Hardware.Clock.ClockSpecCheck] case ${String(index)} is ${String(actual.cases[index])}`;
    }
  }
  return null;
}
