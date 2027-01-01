import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { APPENDIX_MAP_SCHEMA, renderAppendixMarkdown, validateAppendixAudit } from "./i2-appendix-audit.mjs";
import { validateDeletions } from "./deletion-ledger-check.mjs";
import { loadTestPlan } from "./test-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-regression-audit-"));
const toolchain = path.join(fixture, "Toolchain");
const write = (file, content) => fs.writeFileSync(path.join(fixture, file), content);
const writeJson = (file, value) => write(file, JSON.stringify(value));
const run = (script, args, cwd = fixture) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", windowsHide: true });
const audit = (map) => validateAppendixAudit({ repoRoot: fixture, map });
const expectError = (report, code) => {
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((entry) => entry.code === code), JSON.stringify(report.errors));
};

try {
  fs.mkdirSync(toolchain);
  fs.copyFileSync(path.join(here, "test-runner.mjs"), path.join(toolchain, "test-runner.mjs"));
  writeJson("Toolchain/package.json", { scripts: { test: "node ./test-runner.mjs", "nas:test": "node ./NasCheck.mjs && node --test ./nas.test.mjs" } });
  const plan = { local: [["good.test.mjs", "two words"], "bad.test.mjs", "later.test.mjs"], nas: [{ npm: "nas:test" }] };
  writeJson("Toolchain/test-plan.json", plan);
  write("Toolchain/good.test.mjs", 'import assert from "node:assert/strict"; import path from "node:path"; assert.equal(path.basename(process.cwd()), "Toolchain"); assert.equal(process.argv[2], "two words"); console.log("literal argument and cwd verified");');
  write("Toolchain/bad.test.mjs", "process.exit(7);");
  write("Toolchain/later.test.mjs", 'console.log("later step executed");');
  write("Toolchain/NasCheck.mjs", 'console.log("isolated NAS preflight");');
  write("Toolchain/nas.test.mjs", 'import test from "node:test"; test("isolated NAS child", () => {});');
  write("anchor.txt", "semantic-anchor-token\n");

  const map = { schema: APPENDIX_MAP_SCHEMA, items: [{
    id: "fixture", purpose: "Fixture regression", anchors: [{ path: "anchor.txt", contains: "semantic-anchor-token" }], tests: ["good", "nas:test"],
  }] };
  const report = audit(map);
  assert.equal(report.ok, true, JSON.stringify(report.errors));
  assert.equal(report.testsRun, 0);
  assert.equal(report.items[0].execution, "not-run");
  assert.deepEqual(report.items[0].reproduction[1].files, ["Toolchain/NasCheck.mjs", "Toolchain/nas.test.mjs"]);
  assert.match(renderAppendixMarkdown(report), /Test execution: not run/);
  assert.match(renderAppendixMarkdown(report), /--only good --only nas:test/);

  const steps = loadTestPlan(fixture);
  const ledger = { schema: "zeros.deletion-ledger/2", retired: [
    { path: "Toolchain/retired.test.mjs", reason: "Replaced by fixture", tests: ["good"] },
  ] };
  assert.deepEqual(validateDeletions(fixture, ledger, steps), []);
  write("Toolchain/retired.test.mjs", "");
  assert.match(validateDeletions(fixture, ledger, steps)[0], /Retired path still exists/);
  fs.unlinkSync(path.join(toolchain, "retired.test.mjs"));
  const brokenLedger = structuredClone(ledger);
  brokenLedger.retired[0].tests = ["unknown"];
  assert.match(validateDeletions(fixture, brokenLedger, steps)[0], /Unknown replacement test/);

  for (const [code, mutate] of [
    ["map-empty", (value) => { value.items = []; }],
    ["map-schema", (value) => { value.schema = "wrong"; }],
    ["item-id", (value) => value.items.push(value.items[0])],
    ["purpose-missing", (value) => { delete value.items[0].purpose; }],
    ["anchors-empty", (value) => { value.items[0].anchors = []; }],
    ["source-anchor", (value) => { value.items[0].anchors[0].path = "../escape"; }],
    ["source-anchor", (value) => { value.items[0].anchors[0].path = "missing.txt"; }],
    ["source-anchor", (value) => { value.items[0].anchors[0].contains = "wrong"; }],
    ["reproduction-empty", (value) => { value.items[0].tests = []; }],
    ["reproduction-unregistered", (value) => { value.items[0].tests = ["not-in-plan"]; }],
    ["evidence-file", (value) => { value.items[0].evidence = ["missing.log"]; }],
  ]) {
    const changed = structuredClone(map);
    mutate(changed);
    expectError(audit(changed), code);
  }

  const withEvidence = structuredClone(map);
  withEvidence.items[0].evidence = ["audit.json", "summary.json", "output.log"];
  writeJson("audit.json", { items: { fixture: { state: "open", checks: [{ name: "broken", ok: false }] } } });
  writeJson("summary.json", { ok: false, validation: [{ status: 7 }] });
  write("output.log", Buffer.from([0x00, 0xff]));
  const invalidEvidence = audit(withEvidence);
  for (const code of ["audit-item-not-closed", "audit-check-failed", "summary-not-ok", "summary-validation-failed"]) {
    expectError(invalidEvidence, code);
  }
  assert.equal(invalidEvidence.warnings[0].code, "evidence-text-non-utf8-or-nul");
  writeJson("audit.json", { items: { fixture: { state: "closed", staticChecks: { token: true }, checks: [{ name: "fixture", ok: true }] } } });
  writeJson("summary.json", { ok: true });
  write("output.log", "synthetic fixture output");
  assert.equal(audit(withEvidence).ok, true);
  assert.equal(audit(withEvidence).testsRun, 0);

  writeJson("Toolchain/i2-appendix-map.json", map);
  const auditScript = path.join(here, "i2-appendix-audit.mjs");
  const argumentsForAudit = ["--repo-root", fixture, "--out", "report.json", "--md", "report.md"];
  const cli = run(auditScript, argumentsForAudit);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture, "report.json"))).testsRun, 0);
  assert.match(fs.readFileSync(path.join(fixture, "report.md"), "utf8"), /Map validation: PASS/);
  writeJson("Toolchain/i2-appendix-map.json", { schema: APPENDIX_MAP_SCHEMA, items: [] });
  assert.equal(run(auditScript, argumentsForAudit).status, 1);

  const runner = path.join(toolchain, "test-runner.mjs");
  const listed = run(runner, ["--list", "--group", "local"]);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Plan validated: 3\/4 listed; no suites executed/);
  assert.doesNotMatch(listed.stdout, /later step executed|literal argument and cwd verified/);
  const selected = run(runner, ["--only", "good"]);
  assert.equal(selected.status, 0, selected.stderr);
  assert.match(selected.stdout, /literal argument and cwd verified/);
  assert.match(selected.stdout, /Selected subset: 1 passed, 0 failed, 0 not run; 1\/4 selected/);
  const nas = run(runner, ["--group", "nas"]);
  assert.equal(nas.status, 0, nas.stderr);
  assert.match(nas.stdout, /isolated NAS preflight[\s\S]*isolated NAS child/);
  assert.match(nas.stdout, /nas:test: exit 0/);
  const stopped = run(runner, ["--group", "local"]);
  assert.equal(stopped.status, 1);
  assert.match(stopped.stdout, /bad: exit 7/);
  assert.doesNotMatch(stopped.stdout, /later step executed/);
  assert.match(stopped.stdout, /1 passed, 1 failed, 1 not run/);
  const continued = run(runner, ["--group", "local", "--keep-going"]);
  assert.equal(continued.status, 1);
  assert.match(continued.stdout, /later step executed/);
  assert.match(continued.stdout, /2 passed, 1 failed, 0 not run/);
  assert.equal(run(runner, ["--only", "unknown"]).status, 2);
  writeJson("Toolchain/test-plan.json", { ...plan, local: ["missing.test.mjs"] });
  assert.match(run(runner, ["--check"]).stderr, /Missing Node script/);
  writeJson("Toolchain/test-plan.json", plan);
  writeJson("Toolchain/package.json", { scripts: { test: "node ./test-runner.mjs" } });
  assert.match(run(runner, ["--check"]).stderr, /Missing npm script: nas:test/);

  const committed = JSON.parse(fs.readFileSync(path.join(here, "i2-appendix-map.json"), "utf8"));
  const committedReport = validateAppendixAudit({ map: committed });
  assert.equal(committedReport.ok, true, JSON.stringify(committedReport.errors));
  assert.equal(committedReport.testsRun, 0);
  console.log(`i2-appendix-audit: ${committedReport.items.length} committed coverage items validated; negative mutations, CLI reports and isolated runner checks passed`);
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}
