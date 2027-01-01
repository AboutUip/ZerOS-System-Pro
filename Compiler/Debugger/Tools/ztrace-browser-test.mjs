/** Opt-in Chrome regression over a read-only, disposable installation. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCaptureChild } from "./ztrace-child.mjs";
import { previewInputs } from "./ztrace-preview.mjs";

const tools = path.dirname(fileURLToPath(import.meta.url));
const { rom } = previewInputs();
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ztrace-regression-"));
const read = (out, name) => JSON.parse(fs.readFileSync(path.join(out, name), "utf8"));
const cases = new Set(process.argv.slice(2));
const known = ["capture", "corpus", "fixtures", "perf", "source", "printf"];
const selected = name => cases.size === 0 || cases.has(name);

function localTool(name, args) {
  return spawnSync(process.execPath, [path.join(tools, name), ...args], {
    encoding: "utf8", windowsHide: true, timeout: 15000,
  });
}

async function capture(name, tool, args, report, expectedExit = 0) {
  const out = path.join(work, name);
  const run = await runCaptureChild([path.join(tools, tool), "--out", out, ...args], 140000);
  if (run.code !== expectedExit || run.killed || !fs.existsSync(path.join(out, report))) {
    const evidence = ["capture.log", "perf.log"].flatMap(file => {
      const log = path.join(out, file);
      return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\n").slice(-4) : [];
    });
    throw new Error(`${name}: exit=${run.code} watchdog=${run.killed} ${evidence.join(" | ")}`);
  }
  return out;
}

try {
  assert.ok([...cases].every(name => known.includes(name)), `Expected: ${known.join(", ")}`);
  if (selected("printf")) {
    const item = read(tools, "ztrace-corpus.json").commands.find(row => row.name === "printf");
    assert.equal(item.command, "printf hi");
    const out = await capture("printf", "ztrace.mjs", ["--timeout", "45000", "--key-delay", "200",
      "--command", item.command, "--command", "/bin/false"], "capture.json");
    const { commands } = read(out, "capture.json");
    assert.deepEqual(commands.map(row => [row.command, row.completion, row.exitCodeSource, row.exitCode]), [
      [item.command, "terminal-grid", "shell-status", 0], ["/bin/false", "terminal-grid", "shell-status", 1],
    ]);
    assert.ok(commands.every(row => row.entries.length > 0 && row.status.Dropped === 0));
    const check = localTool("ztrace-check.mjs", ["--file", path.join(out, "capture.json")]);
    assert.equal(check.status, 0, check.stderr.trim());
    console.log(JSON.stringify({ case: "printf", exits: commands.map(row => row.exitCode), records: commands.map(row => row.entries.length) }));
  }
  if (selected("capture")) {
    const out = await capture("capture", "ztrace.mjs", ["--command", "/bin/true", "--command", "/bin/false", "--timeout", "18000"], "capture.json");
    const result = read(out, "capture.json");
    assert.deepEqual(result.commands.map(command => [command.completion, command.exitCodeSource, command.exitCode]), [
      ["terminal-grid", "shell-status", 0], ["terminal-grid", "shell-status", 1],
    ]);
    const check = localTool("ztrace-check.mjs", ["--file", path.join(out, "capture.json")]);
    assert.equal(check.status, 0, check.stderr.trim());
    assert.ok(result.commands.every(command => command.entries.length > 0 && command.windows.observedMs > 0));
    assert.match(result.url, /^http:\/\/127\.0\.0\.1:\d+\//u);
    assert.ok(!["5173", "8765"].includes(new URL(result.url).port));
    assert.ok(Number.isInteger(result.environment.nasPort) && result.environment.nasPort > 0);
    assert.notEqual(result.environment.nasPort, 8765);
    assert.notEqual(result.environment.nasPort, Number(new URL(result.url).port));
    console.log(JSON.stringify({ case: "capture", exitCodes: [0, 1], records: result.commands.map(command => command.entries.length),
      windows: result.commands.map(command => command.windows.source), sourceMaps: result.sourceMaps }));
  }
  if (selected("corpus")) {
    const out = await capture("corpus", "ztrace-corpus.mjs", ["--only", "true,false", "--require-exit-codes", "--timeout", "18000"], "corpus-summary.json", 1);
    const result = read(out, "corpus-summary.json");
    const manifestCount = read(tools, "ztrace-corpus.json").commands.length;
    assert.equal(result.expected, manifestCount);
    assert.deepEqual([result.selected, result.passed, result.failed, result.complete], [2, 2, 0, false]);
    assert.deepEqual([result.captured, result.completed, result.missing], [2, 2, []]);
    assert.ok(result.results.every(command => command.exitMatch && command.completion === "terminal-grid"));
    assert.equal(result.processExit, 0, "subset runner exits 1 for incomplete coverage, not for collection errors");
    console.log(JSON.stringify({ case: "corpus", expected: result.expected, selected: result.selected, passed: result.passed,
      exitCodes: result.results.map(command => command.exitCode) }));
  }
  if (selected("fixtures")) {
    const manifest = new Map(read(tools, "ztrace-corpus.json").commands.map(item => [item.name, item.command]));
    const negative = "/temp/test/logname-negative.txt";
    const positive = "/temp/test/logname-positive.txt";
    const out = await capture("fixtures", "ztrace.mjs", ["--fixtures", "--timeout", "45000",
      "--command", "/bin/fuser /temp/test/test.txt",
      "--command", manifest.get("fuser"),
      "--command", `${manifest.get("logname")} 2> ${negative}`,
      "--command", `LOGNAME=ztrace-worker USER=ztrace-worker /bin/logname > ${positive}`,
      "--command", "/bin/test -e /var/mail/root",
      "--command", manifest.get("mailx"),
      "--command", "/bin/test -s /var/mail/root",
      "--command", "yes --help",
      "--command", manifest.get("yes"),
      "--check-file", negative, "--check-file", positive], "capture.json");
    const result = read(out, "capture.json");
    assert.deepEqual(result.commands.map(command => command.exitCode), [1, 0, 1, 0, 1, 0, 0, 0, 1]);
    const sha256 = text => createHash("sha256").update(text).digest("hex");
    assert.deepEqual(result.checks.map(check => check.sha256), [sha256("logname: no login name\n"), sha256("ztrace-worker\n")]);
    console.log(JSON.stringify({ case: "fixtures", fuserWithoutHolder: 1, fuserWithHolder: 0,
      lognameWithoutIdentity: 1, lognameWithIdentity: 0, verifiedMailboxDelivery: true, yesHelp: 0, yesInvalidOption: 1 }));
  }
  if (selected("perf")) {
    const out = await capture("perf", "ztrace-perf.mjs", ["--program", "/bin/true", "--repeat", "1", "--warmup", "0",
      "--retry", "0", "--baseline", "none", "--probe-mode", "counter", "--timeout", "18000"], "perf.json");
    const result = read(out, "perf.json");
    const sample = result.aggregate.representative;
    assert.equal(result.aggregate.quality.validRuns, 1);
    assert.equal(sample.quality.exitCode, 0);
    assert.equal(sample.quality.exitCodeSource, "shell-status");
    if (!sample.install) {
      assert.equal(sample.program.windowSource, "unconfirmed");
      assert.equal(sample.phases.programMs, null);
      assert.equal(result.aggregate.summary["phases.programMs"].count, 0);
    }
    assert.equal(sample.probe?.mode, "counter", "expected real counter-mode probe");
    console.log(JSON.stringify({ case: "perf", valid: 1, exitCode: sample.quality.exitCode, window: sample.windowSource,
      installed: Boolean(sample.install), probe: "counter", sourceMap: result.program.map.status }));
  }
  if (selected("source")) {
    const image = path.join(rom, "Bios");
    const args = ["--image", image, "--debug", `${image}.debug`, "--code-base", "0x1000", "--json"];
    const positive = localTool("ztrace-zbin-map.mjs", ["map", ...args, "--pc", "0x1010"]);
    assert.equal(positive.status, 0);
    const site = JSON.parse(positive.stdout);
    assert.equal(path.win32.basename(site.file), "Bios.obr");
    const source = fs.readFileSync(path.resolve(tools, '../../../ZerOS-PRO/Boot/Bios.obr'), 'utf8');
    const definition = source.split(/\r?\n/u).findIndex(line => /^deRfun putnum\(/u.test(line));
    assert.ok(definition >= 0, 'missing BIOS putnum definition');
    assert.equal(site.function, 'putnum');
    assert.equal(site.line, definition + 1);
    const negative = localTool("ztrace-zbin-map.mjs", ["map", ...args, "--pc", "0x1011"]);
    assert.equal(negative.status, 1);
    assert.match(negative.stderr, /not an instruction/u);
    console.log(JSON.stringify({ case: "source", file: "Bios.obr", line: site.line, unalignedRejected: true }));
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
