/**
 * I2 appendix audit regression tests:
 * - synthetic 86-item plan/map/repo/evidence fixture passes;
 * - missing/duplicate coverage, owner/status/handling metadata gaps, missing
 *   source anchors, missing source text, missing reproduction/evidence paths,
 *   failed audit/summary manifests and extra IDs are rejected;
 * - non-UTF-8/NUL text evidence is flagged as a warning/finding;
 * - CLI writes JSON/Markdown and exits nonzero for broken inputs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  APPENDIX_MAP_SCHEMA,
  EXPECTED_APPENDIX_COUNT,
  KNOWN_OWNERS,
  parsePlanSection,
  renderAppendixMarkdown,
  validateAppendixAudit,
} from "./i2-appendix-audit.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "i2-appendix-audit.mjs");
const owners = ["E2", "E1", "B1", "B2", "C1", "C2", "D1", "D2", "F1", "F2", "G1", "G2", "G3", "A1", "H2"];

function makeFixture() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i2-appendix-"));
  const repo = path.join(temp, "repo");
  const dev = path.join(temp, "dev");
  fs.mkdirSync(path.join(repo, "Toolchain"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(dev, "Plan", "ZAP-Rewrite"), { recursive: true });
  fs.mkdirSync(path.join(dev, "Debug", "ZAP-Rewrite", "fixture-evidence"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "anchor.txt"), "semantic-anchor-token\n", "utf8");
  fs.writeFileSync(path.join(repo, "Toolchain", "fixture.test.mjs"), "// fixture test\n", "utf8");
  fs.writeFileSync(
    path.join(repo, "Toolchain", "package.json"),
    `${JSON.stringify({ name: "fixture", scripts: { test: "node ./fixture.test.mjs" } }, null, 2)}\n`,
    "utf8",
  );
  const planLines = ["# Fixture plan", "", "## 七、普查追踪单 · 交付后逐条销项", ""];
  const items = [];
  for (let index = 1; index <= EXPECTED_APPENDIX_COUNT; index += 1) {
    const id = `L${String(index).padStart(2, "0")}`;
    const owner = owners[(index - 1) % owners.length];
    planLines.push(`- [x] ${id} → ${owner}：fixture item ${id} requires semantic handling。（2026-12-18 续做 XLVII：${id} 修复完成，语义验证通过。）`);
    items.push({
      id,
      owner,
      status: "closed",
      planDate: "2026-12-18",
      planPhase: "XLVII",
      handling: `${id} 修复完成，语义验证通过`,
      sourceAnchors: [{ path: "src/anchor.txt", contains: "semantic-anchor-token" }],
      reproduction: ["node Toolchain/fixture.test.mjs"],
      evidence: ["dev/Debug/ZAP-Rewrite/fixture-evidence/audit.json"],
      findings: [],
    });
  }
  planLines.push("", "## 八、next section", "");
  const planText = `${planLines.join("\n")}\n`;
  fs.writeFileSync(path.join(dev, "Plan", "ZAP-Rewrite", "ToDo-Plan.md"), planText, "utf8");
  const auditItems = {};
  for (const item of items) {
    auditItems[item.id] = { state: "closed", staticChecks: { anchorOk: true }, checks: [{ name: "ok", ok: true }] };
  }
  fs.writeFileSync(
    path.join(dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "audit.json"),
    `${JSON.stringify({ ok: true, items: auditItems }, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "audit.log"),
    "fixture audit ok\n",
    "utf8",
  );
  const map = { schema: APPENDIX_MAP_SCHEMA, expectedCount: EXPECTED_APPENDIX_COUNT, items };
  return { temp, repo, dev, planText, map, auditItems };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function expectCode(report, code, label) {
  assert.equal(report.ok, false, `${label}: expected failed report`);
  assert.ok(report.errors.some((error) => error.code === code), `${label}: expected ${code}, got ${JSON.stringify(report.errors.map((error) => error.code))}`);
}

const fixture = makeFixture();
try {
  /* 1. Valid synthetic 86-item fixture passes and exposes summary metadata. */
  {
    const parsed = parsePlanSection(fixture.planText);
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.items.length, EXPECTED_APPENDIX_COUNT);
    assert.equal(parsed.items[0].id, "L01");
    assert.equal(parsed.items[85].id, "L86");
    assert.equal(parsed.items[0].owner, owners[0]);
    assert.equal(parsed.items[0].date, "2026-12-18");
    assert.equal(parsed.items[0].phase, "XLVII");
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map: fixture.map, planText: fixture.planText });
    assert.equal(report.ok, true, JSON.stringify(report.errors));
    assert.equal(report.summary.items, EXPECTED_APPENDIX_COUNT);
    assert.equal(report.summary.itemsOk, EXPECTED_APPENDIX_COUNT);
    assert.equal(report.summary.sourceAnchors, EXPECTED_APPENDIX_COUNT);
    assert.equal(report.summary.reproductionEntries, EXPECTED_APPENDIX_COUNT);
    assert.equal(report.summary.evidencePaths, EXPECTED_APPENDIX_COUNT);
    assert.ok(KNOWN_OWNERS.includes(report.items[0].owner));
    const markdown = renderAppendixMarkdown(report);
    assert.ok(markdown.includes("# I2 Appendix Audit (L01–L86)"));
    assert.ok(markdown.includes("| L86 |"));
  }

  /* 2. Coverage/count/sequence negative cases. */
  {
    const map = clone(fixture.map);
    map.items.pop();
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText });
    expectCode(report, "map-count", "map 85 items");
    expectCode(report, "map-item-missing", "map missing L86");
  }
  {
    const planText = fixture.planText.replace(/^- \[x\] L86 .*$/m, "");
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map: fixture.map, planText });
    expectCode(report, "appendix-count", "plan 85 items");
    expectCode(report, "plan-item-missing", "plan missing L86");
  }
  {
    const map = clone(fixture.map);
    map.items[1].id = "L01";
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText });
    expectCode(report, "map-duplicate-id", "duplicate map id");
    expectCode(report, "map-item-missing", "map missing L02");
  }
  {
    const map = clone(fixture.map);
    map.items.push({ id: "L87", owner: "E2", status: "closed" });
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText });
    expectCode(report, "map-extra-id", "extra map id");
  }
  {
    const planText = fixture.planText.replace("- [x] L02 ", "- [ ] L02 ");
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map: fixture.map, planText });
    expectCode(report, "plan-item-unchecked", "unchecked plan item");
    expectCode(report, "status-mismatch", "unchecked/status mismatch");
  }

  /* 3. Owner/status/handling/phase metadata negatives. */
  {
    const map = clone(fixture.map);
    map.items[0].owner = "ZZ";
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "owner-invalid", "invalid owner");
  }
  {
    const map = clone(fixture.map);
    map.items[0].owner = "E1";
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "owner-mismatch", "owner mismatch");
  }
  {
    const map = clone(fixture.map);
    delete map.items[0].handling;
    delete map.items[0].status;
    delete map.items[0].planDate;
    delete map.items[0].planPhase;
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText });
    expectCode(report, "handling-missing", "handling missing");
    expectCode(report, "status-missing", "status missing");
    expectCode(report, "plan-date-missing", "date missing");
    expectCode(report, "plan-phase-missing", "phase missing");
  }
  {
    const map = clone(fixture.map);
    map.schema = "wrong";
    map.expectedCount = 85;
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText });
    expectCode(report, "map-schema", "map schema");
    expectCode(report, "map-expected-count", "map expectedCount");
  }

  /* 4. Source anchor negatives. */
  {
    const map = clone(fixture.map);
    map.items[0].sourceAnchors = [];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "source-anchors-empty", "empty anchors");
  }
  {
    const map = clone(fixture.map);
    map.items[0].sourceAnchors = [{ path: "src/missing.txt", contains: "x" }];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "source-anchor-missing-file", "missing anchor file");
  }
  {
    const map = clone(fixture.map);
    map.items[0].sourceAnchors = [{ path: "src/anchor.txt", contains: "not-present-token" }];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "source-anchor-missing-text", "missing anchor text");
  }
  {
    const map = clone(fixture.map);
    map.items[0].sourceAnchors = [{ path: "../escape.txt", contains: "x" }];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "source-anchor-invalid-path", "unsafe anchor path");
  }

  /* 5. Reproduction negatives. */
  {
    const map = clone(fixture.map);
    map.items[0].reproduction = [];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "reproduction-empty", "empty reproduction");
  }
  {
    const map = clone(fixture.map);
    map.items[0].reproduction = ["node Toolchain/missing.test.mjs"];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "reproduction-missing-path", "missing reproduction test");
  }
  {
    const map = clone(fixture.map);
    map.items[0].reproduction = ["node dev/Debug/ZAP-Rewrite/missing-run.mjs"];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "reproduction-missing-dev-path", "missing dev reproduction");
  }
  {
    const map = clone(fixture.map);
    map.items[0].reproduction = ["echo nothing to check"];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "reproduction-unverifiable", "unverifiable reproduction");
  }

  /* 6. Evidence negatives: missing path, audit/summary failure, NUL text warning. */
  {
    const map = clone(fixture.map);
    map.items[0].evidence = ["dev/Debug/ZAP-Rewrite/missing-evidence/audit.json"];
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "evidence-missing", "missing evidence file");
  }
  {
    const map = clone(fixture.map);
    const items = clone(fixture.auditItems);
    items.L01 = { state: "open", staticChecks: { anchorOk: true }, checks: [{ name: "ok", ok: true }] };
    items.L02 = { state: "closed", staticChecks: { anchorOk: false }, checks: [{ name: "ok", ok: true }] };
    items.L03 = { state: "closed", staticChecks: { anchorOk: true }, checks: [{ name: "bad", ok: false }] };
    fs.writeFileSync(path.join(fixture.dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "audit.json"), `${JSON.stringify({ ok: true, items }, null, 2)}\n`, "utf8");
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText });
    expectCode(report, "audit-item-not-closed", "audit open item");
    expectCode(report, "audit-static-check-failed", "audit static check failed");
    expectCode(report, "audit-check-failed", "audit check failed");
    fs.writeFileSync(
      path.join(fixture.dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "audit.json"),
      `${JSON.stringify({ ok: true, items: fixture.auditItems }, null, 2)}\n`,
      "utf8",
    );
  }
  {
    const map = clone(fixture.map);
    map.items[0].evidence = ["dev/Debug/ZAP-Rewrite/fixture-evidence/summary.json"];
    fs.writeFileSync(path.join(fixture.dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "summary.json"), `${JSON.stringify({ ok: false })}\n`, "utf8");
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "summary-not-ok", "summary ok=false");
    fs.writeFileSync(
      path.join(fixture.dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "summary.json"),
      `${JSON.stringify({ validation: [{ command: "fixture", status: 1 }] })}\n`,
      "utf8",
    );
    expectCode(validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText }), "summary-validation-failed", "summary validation failed");
    fs.rmSync(path.join(fixture.dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "summary.json"));
  }
  {
    const map = clone(fixture.map);
    map.items[0].evidence = ["dev/Debug/ZAP-Rewrite/fixture-evidence/nul.log"];
    fs.writeFileSync(path.join(fixture.dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "nul.log"), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText });
    assert.equal(report.ok, true, "non-UTF-8/NUL text evidence is a warning/finding, not a structural path error");
    assert.ok(report.warnings.some((warning) => warning.code === "evidence-text-non-utf8-or-nul" && warning.id === "L01"));
    fs.rmSync(path.join(fixture.dev, "Debug", "ZAP-Rewrite", "fixture-evidence", "nul.log"));
  }
  {
    const map = clone(fixture.map);
    map.items[0].findings = ["historical evidence stale"];
    const report = validateAppendixAudit({ repoRoot: fixture.repo, devRoot: fixture.dev, map, planText: fixture.planText });
    assert.equal(report.ok, true);
    assert.equal(report.summary.findings, 1);
    assert.equal(report.staleOrStaleRiskFindings[0].id, "L01");
  }

  /* 7. CLI output and nonzero exit on failure. */
  {
    const outPath = path.join(fixture.temp, "out.json");
    const mdPath = path.join(fixture.temp, "out.md");
    const mapPath = path.join(fixture.temp, "map.json");
    const planPath = path.join(fixture.dev, "Plan", "ZAP-Rewrite", "ToDo-Plan.md");
    const valid = spawnSync(process.execPath, [
      script,
      `--repo-root=${fixture.repo}`,
      `--dev-root=${fixture.dev}`,
      `--plan=${planPath}`,
      `--map=${mapPath}`,
      `--out=${outPath}`,
      `--md=${mdPath}`,
    ], { encoding: "utf8" });
    /* map.json does not exist yet: CLI must fail cleanly without writing outputs. */
    assert.notEqual(valid.status, 0);
    fs.writeFileSync(mapPath, `${JSON.stringify(fixture.map, null, 2)}\n`, "utf8");
    const okRun = spawnSync(process.execPath, [
      script,
      `--repo-root=${fixture.repo}`,
      `--dev-root=${fixture.dev}`,
      `--plan=${planPath}`,
      `--map=${mapPath}`,
      `--out=${outPath}`,
      `--md=${mdPath}`,
    ], { encoding: "utf8" });
    assert.equal(okRun.status, 0, `CLI valid fixture failed: ${okRun.stderr}`);
    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(parsed.ok, true);
    assert.equal(parsed.summary.items, EXPECTED_APPENDIX_COUNT);
    assert.ok(fs.readFileSync(mdPath, "utf8").includes("# I2 Appendix Audit"));
    const brokenMap = clone(fixture.map);
    brokenMap.items[0].sourceAnchors = [{ path: "src/missing.txt", contains: "x" }];
    fs.writeFileSync(mapPath, `${JSON.stringify(brokenMap, null, 2)}\n`, "utf8");
    const badRun = spawnSync(process.execPath, [
      script,
      `--repo-root=${fixture.repo}`,
      `--dev-root=${fixture.dev}`,
      `--plan=${planPath}`,
      `--map=${mapPath}`,
      `--out=${outPath}`,
      `--md=${mdPath}`,
    ], { encoding: "utf8" });
    assert.notEqual(badRun.status, 0);
    assert.equal(JSON.parse(fs.readFileSync(outPath, "utf8")).ok, false);
  }

  /* 8. Committed map metadata is complete for all 86 IDs. */
  {
    const committedPath = path.join(here, "i2-appendix-map.json");
    const committed = JSON.parse(fs.readFileSync(committedPath, "utf8"));
    assert.equal(committed.schema, APPENDIX_MAP_SCHEMA);
    assert.equal(committed.expectedCount, EXPECTED_APPENDIX_COUNT);
    assert.equal(committed.items.length, EXPECTED_APPENDIX_COUNT);
    const seen = new Set();
    for (let index = 0; index < EXPECTED_APPENDIX_COUNT; index += 1) {
      const item = committed.items[index];
      assert.equal(item.id, `L${String(index + 1).padStart(2, "0")}`);
      assert.equal(seen.has(item.id), false);
      seen.add(item.id);
      assert.ok(KNOWN_OWNERS.includes(item.owner), `${item.id} owner`);
      assert.equal(typeof item.handling, "string");
      assert.ok(item.handling.length > 0);
      assert.equal(typeof item.status, "string");
      assert.equal(typeof item.planDate, "string");
      assert.equal(typeof item.planPhase, "string");
      assert.ok(Array.isArray(item.sourceAnchors) && item.sourceAnchors.length > 0);
      assert.ok(Array.isArray(item.reproduction) && item.reproduction.length > 0);
      assert.ok(Array.isArray(item.evidence) && item.evidence.length > 0);
      assert.ok(Array.isArray(item.findings));
      for (const anchor of item.sourceAnchors) {
        assert.equal(typeof anchor.path, "string");
        assert.equal(typeof anchor.contains, "string");
        assert.ok(anchor.path.length > 0 && anchor.contains.length > 0);
      }
    }
  }

  console.log(
    `i2-appendix-audit: 86-item fixture ok; coverage/owner/status/anchor/reproduction/evidence negatives rejected; NUL text warning; CLI json+md; committed map metadata complete`,
  );
} finally {
  fs.rmSync(fixture.temp, { recursive: true, force: true });
}
