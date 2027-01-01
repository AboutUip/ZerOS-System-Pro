/** Validate the checked-in regression map against current sources and the test plan. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { loadTestPlan } from "./test-runner.mjs";

export const APPENDIX_AUDIT_SCHEMA = "zeros.regression-audit/1";
export const APPENDIX_MAP_SCHEMA = "zeros.regression-map/1";
const here = path.dirname(fileURLToPath(import.meta.url));
const idPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function checkedFile(root, relative) {
  if (typeof relative !== "string" || !relative || relative.includes("\\") || relative.includes("\0") ||
      /^[A-Za-z]:/.test(relative) || relative.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Invalid relative path: ${String(relative)}`);
  }
  const full = path.resolve(root, relative);
  if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing file: ${relative}`);
  const resolved = fs.realpathSync(full);
  if (!resolved.startsWith(fs.realpathSync(root) + path.sep)) throw new Error(`File escapes root: ${relative}`);
  return resolved;
}

function validateAuditManifest(data, id, relPath) {
  const errors = [];
  const warnings = [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { errors: [{ code: "audit-invalid", path: relPath, message: "audit.json is not an object" }], warnings };
  }
  let entry = null;
  if (data.items && typeof data.items === "object" && !Array.isArray(data.items)) {
    entry = data.items[id] ?? null;
  } else if (Array.isArray(data.items)) {
    entry = data.items.find((item) => item && typeof item === "object" && item.id === id) ?? null;
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    errors.push({ code: "audit-item-missing", path: relPath, id, message: `audit manifest has no entry for ${id}` });
    return { errors, warnings };
  }
  if (entry.state !== "closed" && !(entry.state === undefined && entry.ok === true)) {
    errors.push({ code: "audit-item-not-closed", path: relPath, id, message: `${id} state is ${String(entry.state)}` });
  }
  if (typeof entry.ok === "boolean" && entry.ok !== true) {
    errors.push({ code: "audit-item-not-ok", path: relPath, id, message: `${id} ok=${String(entry.ok)}` });
  }
  if (entry.staticChecks && typeof entry.staticChecks === "object") {
    for (const [name, value] of Object.entries(entry.staticChecks)) {
      if (value !== true) {
        errors.push({ code: "audit-static-check-failed", path: relPath, id, check: name, message: `staticCheck ${name}=${JSON.stringify(value)}` });
      }
    }
  }
  if (Array.isArray(entry.checks)) {
    for (const check of entry.checks) {
      if (!check || typeof check !== "object" || check.ok !== true) {
        errors.push({
          code: "audit-check-failed",
          path: relPath,
          id,
          check: check && typeof check === "object" ? String(check.name ?? "") : "",
          message: `check ${String(check && check.name ? check.name : "")} is not ok`,
        });
      }
    }
  }
  return { errors, warnings };
}

function* failedValidation(value, trail = "validation") {
  if (value && typeof value === "object") {
    if (value.ok === false || (typeof value.status === "number" && value.status !== 0)) yield trail;
    for (const [key, child] of Object.entries(value)) {
      yield* failedValidation(child, Array.isArray(value) ? `${trail}[${key}]` : `${trail}.${key}`);
    }
  }
}

function validateSummaryManifest(data, relPath) {
  const errors = [];
  const warnings = [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { errors: [{ code: "summary-invalid", path: relPath, message: "summary.json is not an object" }], warnings };
  }
  if (data.ok === false) errors.push({ code: "summary-not-ok", path: relPath, message: "summary.json reports ok=false" });
  if (data.ok === undefined) {
    warnings.push({ code: "summary-without-ok-flag", path: relPath, message: "summary.json does not report an overall result" });
  }
  for (const trail of failedValidation(data.validation)) {
    errors.push({ code: "summary-validation-failed", path: relPath, message: `${trail} reports failure` });
  }
  return { errors, warnings };
}

export function validateAppendixAudit({ repoRoot = path.dirname(here), map, evidenceRoot = repoRoot }) {
  const errors = [];
  const warnings = [];
  const items = [];
  const error = (code, message, details = {}) => errors.push({ code, message, ...details });
  if (map?.schema !== APPENDIX_MAP_SCHEMA) error("map-schema", `Expected schema ${APPENDIX_MAP_SCHEMA}`);
  if (!Array.isArray(map?.items) || !map.items.length) error("map-empty", "Expected at least one regression item");
  let steps = [];
  try {
    steps = loadTestPlan(repoRoot);
  } catch (failure) {
    error("plan-invalid", failure.message);
  }
  const planned = new Map(steps.map((step) => [step.id, step]));
  const ids = new Set();
  for (const item of Array.isArray(map?.items) ? map.items : []) {
    const id = item?.id;
    const issue = (code, message) => error(code, message, { id });
    if (typeof id !== "string" || !idPattern.test(id) || ids.has(id)) {
      issue("item-id", `Invalid or duplicate item ID: ${String(id)}`);
      continue;
    }
    ids.add(id);
    if (typeof item.purpose !== "string" || !item.purpose.trim()) issue("purpose-missing", "Missing regression purpose");
    const sources = [];
    if (!Array.isArray(item.anchors) || !item.anchors.length) issue("anchors-empty", "No source anchors");
    for (const anchor of Array.isArray(item.anchors) ? item.anchors : []) {
      try {
        const bytes = fs.readFileSync(checkedFile(repoRoot, anchor?.path));
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (bytes.includes(0) || typeof anchor.contains !== "string" || !anchor.contains || !text.includes(anchor.contains)) {
          throw new Error(`Source anchor token missing or unreadable: ${anchor.path}#${String(anchor.contains)}`);
        }
        sources.push({ path: anchor.path, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
      } catch (failure) {
        issue("source-anchor", failure.message);
      }
    }
    const reproduction = [];
    if (!Array.isArray(item.tests) || !item.tests.length) issue("reproduction-empty", "No reproduction steps");
    for (const test of Array.isArray(item.tests) ? new Set(item.tests) : []) {
      const step = planned.get(test);
      if (!step) issue("reproduction-unregistered", `Test plan has no step ${String(test)}`);
      else reproduction.push({ id: step.id, group: step.group, files: step.files });
    }
    if (item.evidence !== undefined && !Array.isArray(item.evidence)) issue("evidence-invalid", "Evidence must be a list of files");
    for (const relative of Array.isArray(item.evidence) ? item.evidence : []) {
      try {
        const file = checkedFile(evidenceRoot, relative);
        const bytes = fs.readFileSync(file);
        const kind = path.basename(file);
        if (kind === "audit.json" || kind === "summary.json") {
          const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
          const result = kind === "audit.json" ? validateAuditManifest(data, id, relative) : validateSummaryManifest(data, relative);
          for (const entry of result.errors) error(entry.code, entry.message, { id, path: relative });
          for (const entry of result.warnings) warnings.push({ ...entry, id });
        } else if (/\.(?:txt|log|md)$/.test(file)) {
          try {
            new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            if (bytes.includes(0)) throw new Error("NUL");
          } catch {
            warnings.push({ code: "evidence-text-non-utf8-or-nul", id, path: relative });
          }
        } else {
          issue("evidence-invalid", `Unsupported evidence file: ${relative}`);
        }
      } catch (failure) {
        issue("evidence-file", failure.message);
      }
    }
    items.push({ id, purpose: item.purpose, sources, reproduction, evidence: item.evidence ?? [], execution: "not-run" });
  }
  return { schema: APPENDIX_AUDIT_SCHEMA, ok: errors.length === 0, testsRun: 0, items, errors, warnings };
}

export function renderAppendixMarkdown(report) {
  const lines = ["# Regression map audit", "", `Map validation: ${report.ok ? "PASS" : "FAIL"}. Test execution: not run.`, ""];
  for (const item of report.items) {
    lines.push(`- **${item.id}**: ${item.purpose}`);
    if (item.reproduction.length) lines.push(`  - Reproduce: \`node Toolchain/test-runner.mjs ${item.reproduction.map((step) => `--only ${step.id}`).join(" ")}\``);
  }
  for (const entry of [...report.errors, ...report.warnings]) {
    lines.push(`- ${entry.code}: ${entry.id ?? "map"} ${entry.message ?? entry.path ?? ""}`);
  }
  return lines.join("\n") + "\n";
}

function main() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean" }, map: { type: "string" }, "repo-root": { type: "string" },
    "evidence-root": { type: "string" }, out: { type: "string" }, md: { type: "string" },
  } });
  if (values.help) {
    console.log("Usage: node Toolchain/i2-appendix-audit.mjs [--repo-root DIR] [--map FILE] [--evidence-root DIR] [--out FILE] [--md FILE]");
    return 0;
  }
  const repoRoot = path.resolve(values["repo-root"] ?? path.dirname(here));
  const map = JSON.parse(fs.readFileSync(values.map ?? path.join(repoRoot, "Toolchain/i2-appendix-map.json"), "utf8"));
  const report = validateAppendixAudit({ repoRoot, map, evidenceRoot: path.resolve(values["evidence-root"] ?? repoRoot) });
  for (const [file, content] of [[values.out, JSON.stringify(report, null, 2) + "\n"], [values.md, renderAppendixMarkdown(report)]]) {
    if (!file) continue;
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, content, "utf8");
  }
  for (const entry of report.errors) console.error(`${entry.id ?? "map"}: ${entry.code}: ${entry.message}`);
  for (const entry of report.warnings) console.warn(`${entry.id ?? "map"}: ${entry.code}: ${entry.message ?? entry.path}`);
  console.log(`i2-appendix-audit: map ${report.ok ? "valid" : "invalid"}; ${report.items.length} coverage items; no suites executed`);
  return report.ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`i2-appendix-audit: ${error.message}`);
    process.exitCode = 1;
  }
}
