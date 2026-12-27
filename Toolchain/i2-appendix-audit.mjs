/**
 * I2 appendix audit: ToDo-Plan section 7 tracking items L01..L86.
 *
 * Verifies all 86 appendix items have complete owner/status/handling metadata,
 * current source anchors exist and contain the anchored semantic token, every
 * reproduction entry points at an existing test/script, and every evidence path
 * exists and (for audit/summary manifests) reports the item closed with passing
 * checks. Findings recorded in the map (historical/stale evidence) are output
 * alongside the validation result instead of being silently ignored.
 *
 * Usage:
 *   node Toolchain/i2-appendix-audit.mjs [--plan=<ToDo-Plan.md>]
 *     [--map=i2-appendix-map.json] [--dev-root=<dev>] [--repo-root=<repo>]
 *     [--out=<audit.json>] [--md=<audit.md>]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const APPENDIX_AUDIT_SCHEMA = "zeros.zap-rewrite.i2-appendix-audit/1";
export const APPENDIX_MAP_SCHEMA = "zeros.zap-rewrite.i2-appendix-map/1";
export const EXPECTED_APPENDIX_COUNT = 86;
export const KNOWN_OWNERS = Object.freeze([
  "A1", "B1", "B2", "C1", "C2", "D1", "D2", "E1", "E2", "F1", "F2", "G1", "G2", "G3", "H2",
]);
const OWNER_SET = new Set(KNOWN_OWNERS);
const REPO_PATH_RE = /(?:Toolchain|ZerOS-PRO|Compiler|Driver|Documents)\/[A-Za-z0-9_./-]+\.(?:mjs|js|ts|obr|mr|json|rs|cpp|hpp|md)/g;
const DEV_PATH_RE = /dev\/Debug\/[A-Za-z0-9_./-]+/g;

function sha256Text(text) {
  return crypto.createHash("sha256").update(text).digest("hex");
}

function safeRepoPath(repoRoot, rel) {
  if (typeof rel !== "string" || rel.length === 0) return null;
  if (rel.includes("\\") || rel.includes("\0") || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return null;
  const parts = rel.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) return null;
  const full = path.resolve(repoRoot, ...parts);
  const resolvedRoot = path.resolve(repoRoot);
  if (full !== resolvedRoot && !full.startsWith(`${resolvedRoot}${path.sep}`)) return null;
  return full;
}

function safeDevPath(devRoot, rel) {
  if (typeof rel !== "string" || !rel.startsWith("dev/")) return null;
  const rest = rel.slice("dev/".length);
  if (rest.length === 0 || rest.includes("\\") || rest.includes("\0")) return null;
  const parts = rest.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) return null;
  const full = path.resolve(devRoot, ...parts);
  const resolvedRoot = path.resolve(devRoot);
  if (full !== resolvedRoot && !full.startsWith(`${resolvedRoot}${path.sep}`)) return null;
  return full;
}

function readTextNoNul(file) {
  const bytes = fs.readFileSync(file);
  return { bytes, hasNul: bytes.includes(0), text: bytes.toString("utf8") };
}

export function parsePlanSection(planText) {
  const errors = [];
  const lines = String(planText).replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^##\s+七、/.test(line));
  if (start < 0) {
    errors.push({ code: "plan-section-missing", message: "ToDo-Plan section 七 heading was not found" });
    return { items: [], errors, sectionStartLine: null };
  }
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index])) {
      end = index;
      break;
    }
  }
  const items = [];
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index];
    const match = line.match(/^- \[([ x])\] (L\d+) → ([^：]+)：(.*)$/);
    if (!match) continue;
    const [, checked, id, owner, body] = match;
    const dateMatch = line.match(/（(\d{4}-\d{2}-\d{2}) 续做 ([^：]+)：/);
    items.push({
      id,
      line: index + 1,
      checked: checked === "x",
      owner: owner.trim(),
      date: dateMatch ? dateMatch[1] : null,
      phase: dateMatch ? dateMatch[2].trim() : null,
      handlingLength: body.length,
      raw: line,
    });
  }
  if (items.length === 0) errors.push({ code: "plan-items-empty", message: "no L01..L86 items parsed from section 七" });
  return { items, errors, sectionStartLine: start + 1 };
}

function validateAuditManifest(data, id, relPath) {
  const errors = [];
  const warnings = [];
  let state = null;
  let checksOk = null;
  let checksCount = 0;
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { errors: [{ code: "audit-invalid", path: relPath, message: "audit.json is not an object" }], warnings, state, checksOk, checksCount };
  }
  let entry = null;
  if (data.items && typeof data.items === "object" && !Array.isArray(data.items)) {
    entry = data.items[id] ?? null;
  } else if (Array.isArray(data.items)) {
    entry = data.items.find((item) => item && typeof item === "object" && item.id === id) ?? null;
  }
  if (entry === null) {
    errors.push({ code: "audit-item-missing", path: relPath, id, message: `audit manifest has no entry for ${id}` });
    return { errors, warnings, state, checksOk, checksCount };
  }
  state = typeof entry.state === "string" ? entry.state : (entry.ok === true ? "closed" : null);
  if (typeof entry.state === "string" && entry.state !== "closed") {
    errors.push({ code: "audit-item-not-closed", path: relPath, id, state: entry.state, message: `${id} state is ${entry.state}` });
  }
  if (typeof entry.ok === "boolean" && entry.ok !== true) {
    errors.push({ code: "audit-item-not-ok", path: relPath, id, message: `${id} ok=${String(entry.ok)}` });
  }
  if (entry.staticChecks && typeof entry.staticChecks === "object") {
    const checks = Object.entries(entry.staticChecks);
    checksCount = checks.length;
    checksOk = checks.every(([, value]) => value === true);
    for (const [name, value] of checks) {
      if (value !== true) {
        errors.push({ code: "audit-static-check-failed", path: relPath, id, check: name, message: `staticCheck ${name}=${JSON.stringify(value)}` });
      }
    }
  }
  if (Array.isArray(entry.checks)) {
    checksCount += entry.checks.length;
    let allOk = true;
    for (const check of entry.checks) {
      if (!check || typeof check !== "object" || check.ok !== true) {
        allOk = false;
        errors.push({
          code: "audit-check-failed",
          path: relPath,
          id,
          check: check && typeof check === "object" ? String(check.name ?? "") : "",
          message: `check ${String(check && check.name ? check.name : "")} is not ok`,
        });
      }
    }
    checksOk = checksOk === null ? allOk : checksOk && allOk;
  }
  return { errors, warnings, state, checksOk, checksCount };
}

function findValidationProblems(value, trail = "validation", out = []) {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      if (entry && typeof entry === "object") {
        if (typeof entry.status === "number" && entry.status !== 0) {
          out.push({ trail: `${trail}[${String(index)}]`, status: entry.status, command: entry.command ?? entry.file ?? null });
        }
        if (entry.ok === false) {
          out.push({ trail: `${trail}[${String(index)}]`, status: null, command: entry.command ?? entry.file ?? null });
        }
      }
      findValidationProblems(entry, `${trail}[${String(index)}]`, out);
    }
  } else if (value && typeof value === "object") {
    if (typeof value.status === "number" && value.status !== 0) {
      out.push({ trail, status: value.status, command: value.command ?? value.file ?? null });
    }
    if (value.ok === false) out.push({ trail, status: null, command: value.command ?? value.file ?? null });
    for (const [key, child] of Object.entries(value)) {
      if (key === "items" || key === "commands" || key === "entries" || key === "files") continue;
      if (key === "status" || key === "ok" || key === "command" || key === "file" || key === "name") continue;
      findValidationProblems(child, `${trail}.${key}`, out);
    }
  }
  return out;
}

function validateSummaryManifest(data, relPath) {
  const errors = [];
  const warnings = [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return { errors: [{ code: "summary-invalid", path: relPath, message: "summary.json is not an object" }], warnings };
  }
  if (data.ok === false) errors.push({ code: "summary-not-ok", path: relPath, message: "summary.json reports ok=false" });
  if (data.ok === undefined) {
    const problems = data.validation === undefined ? [] : findValidationProblems(data.validation);
    if (data.validation !== undefined && problems.length > 0) {
      for (const problem of problems) {
        errors.push({ code: "summary-validation-failed", path: relPath, trail: problem.trail, status: problem.status, message: `${problem.trail} reports failure` });
      }
    } else if (data.validation !== undefined) {
      warnings.push({ code: "summary-without-ok-flag", path: relPath, message: "summary.json has no boolean ok; validation entries checked instead" });
    }
  } else if (data.validation !== undefined) {
    const problems = findValidationProblems(data.validation);
    for (const problem of problems) {
      errors.push({ code: "summary-validation-failed", path: relPath, trail: problem.trail, status: problem.status, message: `${problem.trail} reports failure` });
    }
  }
  return { errors, warnings };
}

export function validateAppendixAudit(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
  const devRoot = path.resolve(options.devRoot ?? (process.env.ZEROS_DEV_ROOT ? path.resolve(process.env.ZEROS_DEV_ROOT) : path.join(repoRoot, "dev")));
  const map = options.map;
  const planText = options.planText;
  const errors = [];
  const warnings = [];
  const itemsReport = [];

  if (map === null || typeof map !== "object" || Array.isArray(map)) {
    errors.push({ code: "map-invalid", message: "appendix map is not an object" });
    return { schema: APPENDIX_AUDIT_SCHEMA, ok: false, errors, warnings, items: [] };
  }
  if (map.schema !== APPENDIX_MAP_SCHEMA) {
    errors.push({ code: "map-schema", message: `expected map schema ${APPENDIX_MAP_SCHEMA}, got ${String(map.schema)}` });
  }
  if (map.expectedCount !== EXPECTED_APPENDIX_COUNT) {
    errors.push({ code: "map-expected-count", message: `expectedCount must be ${EXPECTED_APPENDIX_COUNT}` });
  }
  if (!Array.isArray(map.items)) {
    errors.push({ code: "map-items-missing", message: "map.items must be an array" });
    return { schema: APPENDIX_AUDIT_SCHEMA, ok: false, errors, warnings, items: [] };
  }

  const plan = parsePlanSection(planText ?? "");
  errors.push(...plan.errors);
  if (plan.items.length !== EXPECTED_APPENDIX_COUNT) {
    errors.push({
      code: "appendix-count",
      count: plan.items.length,
      message: `plan section 七 has ${String(plan.items.length)} items, expected ${EXPECTED_APPENDIX_COUNT}`,
    });
  }
  const expectedIds = Array.from({ length: EXPECTED_APPENDIX_COUNT }, (_, index) => `L${String(index + 1).padStart(2, "0")}`);
  const planIds = plan.items.map((item) => item.id);
  const uniquePlanIds = new Set(planIds);
  if (uniquePlanIds.size !== planIds.length) errors.push({ code: "plan-duplicate-id", message: "duplicate L-item id in plan section 七" });
  for (let index = 0; index < Math.max(planIds.length, expectedIds.length); index += 1) {
    if (planIds[index] !== expectedIds[index]) {
      errors.push({
        code: "appendix-id-sequence",
        index,
        expected: expectedIds[index] ?? null,
        actual: planIds[index] ?? null,
        message: `plan section 七 item sequence diverges at index ${String(index)}: expected ${String(expectedIds[index])}, got ${String(planIds[index])}`,
      });
      break;
    }
  }
  const planById = new Map(plan.items.map((item) => [item.id, item]));
  const mapById = new Map();
  for (const item of map.items) {
    if (item && typeof item.id === "string") {
      if (mapById.has(item.id)) {
        errors.push({ code: "map-duplicate-id", id: item.id, message: `duplicate map item ${item.id}` });
        continue;
      }
      mapById.set(item.id, item);
    }
  }
  if (map.items.length !== EXPECTED_APPENDIX_COUNT) {
    errors.push({ code: "map-count", count: map.items.length, message: `map has ${String(map.items.length)} items, expected ${EXPECTED_APPENDIX_COUNT}` });
  }
  for (const id of expectedIds) {
    if (!planById.has(id)) errors.push({ code: "plan-item-missing", id, message: `plan section 七 is missing ${id}` });
    if (!mapById.has(id)) errors.push({ code: "map-item-missing", id, message: `map is missing ${id}` });
  }
  for (const id of mapById.keys()) {
    if (!planById.has(id)) errors.push({ code: "map-extra-id", id, message: `map contains unknown item ${id}` });
  }

  const pkgJsonPath = path.join(repoRoot, "Toolchain", "package.json");
  let npmTestScript = "";
  let referencedScriptsText = "";
  if (fs.existsSync(pkgJsonPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      npmTestScript = typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "";
      const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      const visited = new Set();
      const collect = (name) => {
        if (visited.has(name)) return;
        visited.add(name);
        const command = typeof scripts[name] === "string" ? scripts[name] : "";
        referencedScriptsText += `\n${command}`;
        for (const match of command.matchAll(/npm run ([A-Za-z0-9:_-]+)/g)) collect(match[1]);
      };
      collect("test");
    } catch (error) {
      warnings.push({ code: "package-json-invalid", message: `cannot parse Toolchain/package.json: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  const sourceAnchorCache = new Map();
  const readSource = (fullPath) => {
    if (!sourceAnchorCache.has(fullPath)) {
      let value = null;
      try {
        value = readTextNoNul(fullPath);
      } catch {
        value = null;
      }
      sourceAnchorCache.set(fullPath, value);
    }
    return sourceAnchorCache.get(fullPath);
  };

  let totalAnchors = 0;
  let totalReproduction = 0;
  let totalEvidence = 0;
  let totalFindings = 0;
  const itemErrorsBefore = () => errors.length;

  for (const id of expectedIds) {
    const planItem = planById.get(id) ?? null;
    const item = mapById.get(id) ?? null;
    if (item === null) continue;
    const itemErrors = [];
    const itemWarnings = [];
    const pushItemError = (entry) => {
      itemErrors.push(entry);
      errors.push({ ...entry, id });
    };
    const pushItemWarning = (entry) => {
      itemWarnings.push(entry);
      warnings.push({ ...entry, id });
    };
    if (planItem !== null) {
      if (planItem.owner !== item.owner) {
        pushItemError({ code: "owner-mismatch", owner: item.owner, planOwner: planItem.owner, message: `owner ${String(item.owner)} does not match plan ${planItem.owner}` });
      }
      const expectedStatus = planItem.checked ? "closed" : "open";
      if (item.status !== expectedStatus) {
        pushItemError({ code: "status-mismatch", status: item.status, planStatus: expectedStatus, message: `status ${String(item.status)} does not match plan checkbox (${expectedStatus})` });
      }
      if (planItem.date !== null && item.planDate !== planItem.date) {
        pushItemError({ code: "plan-date-mismatch", planDate: item.planDate, expected: planItem.date, message: `planDate ${String(item.planDate)} does not match plan ${planItem.date}` });
      }
      if (planItem.phase !== null && item.planPhase !== planItem.phase) {
        pushItemError({ code: "plan-phase-mismatch", planPhase: item.planPhase, expected: planItem.phase, message: `planPhase ${String(item.planPhase)} does not match plan ${planItem.phase}` });
      }
      if (!planItem.checked) {
        pushItemError({ code: "plan-item-unchecked", message: `${id} is still unchecked in ToDo-Plan` });
      }
    }
    if (typeof item.owner !== "string" || !OWNER_SET.has(item.owner)) {
      pushItemError({ code: "owner-invalid", owner: item.owner ?? null, message: `owner is missing or not a known team: ${String(item.owner)}` });
    }
    if (typeof item.handling !== "string" || item.handling.trim().length === 0) {
      pushItemError({ code: "handling-missing", message: `${id} handling metadata is missing` });
    }
    if (typeof item.status !== "string" || item.status.length === 0) {
      pushItemError({ code: "status-missing", message: `${id} status metadata is missing` });
    }
    if (typeof item.planDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(item.planDate)) {
      pushItemError({ code: "plan-date-missing", message: `${id} planDate metadata is missing or malformed` });
    }
    if (typeof item.planPhase !== "string" || item.planPhase.trim().length === 0) {
      pushItemError({ code: "plan-phase-missing", message: `${id} planPhase metadata is missing` });
    }

    const anchors = Array.isArray(item.sourceAnchors) ? item.sourceAnchors : [];
    if (anchors.length === 0) pushItemError({ code: "source-anchors-empty", message: `${id} has no source anchors` });
    const anchorReports = [];
    for (const anchor of anchors) {
      totalAnchors += 1;
      const rel = anchor && typeof anchor.path === "string" ? anchor.path : "";
      const contains = anchor && typeof anchor.contains === "string" ? anchor.contains : "";
      const full = safeRepoPath(repoRoot, rel);
      if (full === null) {
        pushItemError({ code: "source-anchor-invalid-path", path: rel, message: `source anchor path is not a safe repo-relative path: ${rel}` });
        anchorReports.push({ path: rel, rel, ok: false });
        continue;
      }
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
        pushItemError({ code: "source-anchor-missing-file", path: rel, message: `source anchor file is missing: ${rel}` });
        anchorReports.push({ path: rel, rel, ok: false });
        continue;
      }
      if (contains.length === 0) {
        pushItemError({ code: "source-anchor-missing-text", path: rel, message: `source anchor ${rel} has no contains token` });
        anchorReports.push({ path: rel, rel, ok: false });
        continue;
      }
      const source = readSource(full);
      if (source === null || source.hasNul) {
        pushItemError({ code: "source-anchor-unreadable", path: rel, message: `source anchor ${rel} is unreadable or contains NUL` });
        anchorReports.push({ path: rel, rel, ok: false });
        continue;
      }
      if (!source.text.includes(contains)) {
        pushItemError({ code: "source-anchor-missing-text", path: rel, contains, message: `source anchor ${rel} no longer contains ${JSON.stringify(contains)}` });
        anchorReports.push({ path: rel, rel, contains, ok: false });
        continue;
      }
      anchorReports.push({ path: rel, rel, contains, ok: true, sha256: sha256Text(source.text) });
    }

    const reproduction = Array.isArray(item.reproduction) ? item.reproduction : [];
    if (reproduction.length === 0) pushItemError({ code: "reproduction-empty", message: `${id} has no reproduction entry` });
    const reproReports = [];
    for (const entry of reproduction) {
      totalReproduction += 1;
      if (typeof entry !== "string" || entry.trim().length === 0) {
        pushItemError({ code: "reproduction-invalid", message: `${id} has an empty/invalid reproduction entry` });
        continue;
      }
      let checkedPaths = 0;
      const reproErrorsBefore = itemErrors.length;
      const devPaths = [...entry.matchAll(DEV_PATH_RE)].map((match) => match[0]);
      for (const rel of devPaths) {
        checkedPaths += 1;
        const full = safeDevPath(devRoot, rel);
        if (full === null) {
          pushItemError({ code: "reproduction-invalid-dev-path", path: rel, message: `unsafe dev reproduction path: ${rel}` });
        } else if (!fs.existsSync(full)) {
          pushItemError({ code: "reproduction-missing-dev-path", path: rel, message: `dev reproduction script/file is missing: ${rel}` });
        }
      }
      const repoPaths = [...entry.matchAll(REPO_PATH_RE)].map((match) => match[0]);
      for (const rel of repoPaths) {
        if (devPaths.some((dev) => dev.endsWith(rel))) continue;
        checkedPaths += 1;
        const full = safeRepoPath(repoRoot, rel);
        if (full === null || !fs.existsSync(full)) {
          pushItemError({ code: "reproduction-missing-path", path: rel, message: `reproduction path is missing: ${rel}` });
          continue;
        }
        if (rel.startsWith("Toolchain/") && rel.endsWith(".test.mjs")) {
          const base = path.basename(rel);
          if (npmTestScript.length > 0 && !npmTestScript.includes(base) && !referencedScriptsText.includes(base)) {
            pushItemWarning({
              code: "reproduction-test-not-in-npm-test",
              path: rel,
              message: `referenced test ${base} does not appear in Toolchain package.json test script`,
            });
          }
        }
      }
      if (checkedPaths === 0) {
        pushItemError({ code: "reproduction-unverifiable", message: `reproduction entry has no verifiable test/path: ${entry}` });
      }
      reproReports.push({ entry, ok: !itemErrors.slice(reproErrorsBefore).some((error) => error.code.startsWith("reproduction-")), pathsChecked: checkedPaths });
    }

    const evidence = Array.isArray(item.evidence) ? item.evidence : [];
    if (evidence.length === 0) pushItemError({ code: "evidence-empty", message: `${id} has no evidence path` });
    const evidenceReports = [];
    for (const rel of evidence) {
      totalEvidence += 1;
      if (typeof rel !== "string" || rel.trim().length === 0) {
        pushItemError({ code: "evidence-invalid", message: `${id} has an empty evidence path` });
        continue;
      }
      const full = safeDevPath(devRoot, rel);
      if (full === null) {
        pushItemError({ code: "evidence-invalid-path", path: rel, message: `evidence path must be dev/Debug/... relative: ${rel}` });
        continue;
      }
      if (!fs.existsSync(full)) {
        pushItemError({ code: "evidence-missing", path: rel, message: `evidence path is missing: ${rel}` });
        evidenceReports.push({ path: rel, ok: false });
        continue;
      }
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        const manifests = ["audit.json", "summary.json", "SHA256SUMS"].filter((name) => fs.existsSync(path.join(full, name)));
        if (manifests.length === 0) {
          pushItemError({ code: "evidence-dir-unindexed", path: rel, message: `evidence directory has no audit.json/summary.json/SHA256SUMS: ${rel}` });
          evidenceReports.push({ path: rel, ok: false, kind: "directory" });
          continue;
        }
        const auditPath = path.join(full, "audit.json");
        if (fs.existsSync(auditPath)) {
          try {
            const data = JSON.parse(fs.readFileSync(auditPath, "utf8"));
            const result = validateAuditManifest(data, id, `${rel}/audit.json`);
            for (const error of result.errors) pushItemError(error);
          } catch (error) {
            pushItemError({ code: "evidence-json-invalid", path: `${rel}/audit.json`, message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` });
          }
        }
        evidenceReports.push({ path: rel, ok: true, kind: "directory", manifests });
        continue;
      }
      const lower = rel.toLowerCase();
      if (lower.endsWith(".json")) {
        let data;
        try {
          data = JSON.parse(fs.readFileSync(full, "utf8"));
        } catch (error) {
          pushItemError({ code: "evidence-json-invalid", path: rel, message: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` });
          evidenceReports.push({ path: rel, ok: false });
          continue;
        }
        if (path.basename(rel) === "audit.json") {
          const result = validateAuditManifest(data, id, rel);
          for (const error of result.errors) pushItemError(error);
          for (const warning of result.warnings) pushItemWarning(warning);
          evidenceReports.push({
            path: rel,
            ok: result.errors.length === 0,
            kind: "audit",
            itemState: result.state,
            checksCount: result.checksCount,
            checksOk: result.checksOk,
          });
          continue;
        }
        if (path.basename(rel) === "summary.json") {
          const result = validateSummaryManifest(data, rel);
          for (const error of result.errors) pushItemError(error);
          for (const warning of result.warnings) pushItemWarning(warning);
          evidenceReports.push({ path: rel, ok: result.errors.length === 0, kind: "summary" });
          continue;
        }
        evidenceReports.push({ path: rel, ok: true, kind: "json" });
        continue;
      }
      if (lower.endsWith(".log") || lower.endsWith(".txt") || lower.endsWith(".md")) {
        const bytes = fs.readFileSync(full);
        const bom16 = bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
        let utf8Ok = true;
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          utf8Ok = false;
        }
        if (bytes.includes(0) || !utf8Ok) {
          pushItemWarning({
            code: "evidence-text-non-utf8-or-nul",
            path: rel,
            hasNul: bytes.includes(0),
            utf8: utf8Ok,
            bom16,
            message: `text evidence contains NUL or is not valid UTF-8 (hasNul=${String(bytes.includes(0))}, utf8=${String(utf8Ok)}, utf16Bom=${String(bom16)}): ${rel}`,
          });
          evidenceReports.push({ path: rel, ok: true, kind: "text", bytes: bytes.length, utf8: utf8Ok, hasNul: bytes.includes(0), warning: "non-utf8-or-nul" });
          continue;
        }
        evidenceReports.push({ path: rel, ok: true, kind: "text", bytes: bytes.length, utf8: true, hasNul: false });
        continue;
      }
      evidenceReports.push({ path: rel, ok: true, kind: "file", bytes: stat.size });
    }

    const findings = Array.isArray(item.findings) ? item.findings.filter((finding) => typeof finding === "string" && finding.trim().length > 0) : [];
    totalFindings += findings.length;
    itemsReport.push({
      id,
      owner: item.owner,
      status: item.status,
      handling: item.handling,
      planDate: item.planDate,
      planPhase: item.planPhase,
      sourceAnchors: anchorReports,
      reproduction: reproReports,
      evidence: evidenceReports,
      findings,
      errors: itemErrors,
      warnings: itemWarnings,
      ok: itemErrors.length === 0,
    });
  }

  for (const item of map.items) {
    if (item && typeof item.id === "string" && !expectedIds.includes(item.id)) {
      // Already reported as map-extra-id above; keep metadata complete check explicit.
      if (!Array.isArray(item.sourceAnchors) || !Array.isArray(item.reproduction) || !Array.isArray(item.evidence)) {
        errors.push({ code: "extra-item-metadata-incomplete", id: item.id, message: `extra map item ${item.id} has incomplete metadata` });
      }
    }
  }

  const staleFindings = itemsReport.flatMap((item) => item.findings.map((finding) => ({ id: item.id, finding })));
  const totalAnchorCount = itemsReport.reduce((sum, item) => sum + item.sourceAnchors.length, 0);
  const totalEvidenceCount = itemsReport.reduce((sum, item) => sum + item.evidence.length, 0);
  const passed = errors.length === 0;
  return {
    schema: APPENDIX_AUDIT_SCHEMA,
    generatedAt: new Date().toISOString(),
    ok: passed,
    repoRoot: repoRoot.split(path.sep).join("/"),
    devRoot: devRoot.split(path.sep).join("/"),
    plan: {
      sectionStartLine: plan.sectionStartLine,
      itemCount: plan.items.length,
      expectedCount: EXPECTED_APPENDIX_COUNT,
      ownerCounts: plan.items.reduce((counts, item) => {
        counts[item.owner] = (counts[item.owner] ?? 0) + 1;
        return counts;
      }, {}),
    },
    summary: {
      items: itemsReport.length,
      expectedItems: EXPECTED_APPENDIX_COUNT,
      itemsOk: itemsReport.filter((item) => item.ok).length,
      sourceAnchors: totalAnchorCount,
      reproductionEntries: totalReproduction,
      evidencePaths: totalEvidenceCount,
      findings: totalFindings,
      errors: errors.length,
      warnings: warnings.length,
    },
    staleOrStaleRiskFindings: staleFindings,
    items: itemsReport,
    errors,
    warnings,
  };
}

export function renderAppendixMarkdown(report) {
  const lines = [];
  lines.push("# I2 Appendix Audit (L01–L86)");
  lines.push("");
  lines.push(`- Schema: \`${report.schema}\``);
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Result: ${report.ok ? "PASS" : "FAIL"} (${report.summary.items}/${report.summary.expectedItems} items; errors=${report.summary.errors}, warnings=${report.summary.warnings}, findings=${report.summary.findings})`);
  lines.push(`- Repo: \`${report.repoRoot}\``);
  lines.push(`- Dev root: \`${report.devRoot}\``);
  lines.push(`- Plan section: line ${String(report.plan.sectionStartLine)}, ${String(report.plan.itemCount)} items`);
  lines.push("");
  lines.push("## Validation");
  lines.push("");
  lines.push(`- Source anchors checked: ${report.summary.sourceAnchors}`);
  lines.push(`- Reproduction entries checked: ${report.summary.reproductionEntries}`);
  lines.push(`- Evidence paths checked: ${report.summary.evidencePaths}`);
  lines.push(`- Recorded findings: ${report.summary.findings}`);
  if (report.errors.length > 0) {
    lines.push("");
    lines.push("### Errors");
    for (const error of report.errors) {
      lines.push(`- ${error.id ? `${error.id}: ` : ""}${error.code} — ${error.message}${error.path ? ` (\`${error.path}\`)` : ""}`);
    }
  }
  if (report.warnings.length > 0) {
    lines.push("");
    lines.push("### Warnings");
    for (const warning of report.warnings) {
      lines.push(`- ${warning.id ? `${warning.id}: ` : ""}${warning.code} — ${warning.message}${warning.path ? ` (\`${warning.path}\`)` : ""}`);
    }
  }
  lines.push("");
  lines.push("## Items");
  lines.push("");
  lines.push("| ID | Owner | Status | Phase | Handling | Anchors | Repro | Evidence | Findings |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const item of report.items) {
    const handling = item.handling.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").slice(0, 140);
    const anchorsOk = item.sourceAnchors.filter((anchor) => anchor.ok).length;
    const reproOk = item.reproduction.filter((entry) => entry.ok).length;
    const evidenceOk = item.evidence.filter((entry) => entry.ok).length;
    lines.push(`| ${item.id} | ${item.owner} | ${item.status} | ${item.planDate} ${item.planPhase} | ${handling} | ${anchorsOk}/${item.sourceAnchors.length} | ${reproOk}/${item.reproduction.length} | ${evidenceOk}/${item.evidence.length} | ${item.findings.length} |`);
  }
  if (report.staleOrStaleRiskFindings.length > 0) {
    lines.push("");
    lines.push("## Historical/Stale Evidence Findings");
    lines.push("");
    for (const entry of report.staleOrStaleRiskFindings) {
      lines.push(`- **${entry.id}**: ${entry.finding}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function parseArg(argv, name) {
  const prefix = `${name}=`;
  const direct = argv.find((arg) => arg.startsWith(prefix));
  if (direct !== undefined) return direct.slice(prefix.length);
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] !== undefined && !argv[index + 1].startsWith("--")) return argv[index + 1];
  return null;
}

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write([
      "I2 appendix audit (ToDo-Plan section 7, L01..L86)",
      "Usage: node Toolchain/i2-appendix-audit.mjs [options]",
      "  --plan=<ToDo-Plan.md>   plan path (default <dev-root>/Plan/ZAP-Rewrite/ToDo-Plan.md)",
      "  --map=<map.json>        appendix map (default Toolchain/i2-appendix-map.json)",
      "  --dev-root=<dir>        local dev directory containing Debug/ZAP-Rewrite and Plan/",
      "  --repo-root=<dir>       repository root (default parent of Toolchain)",
      "  --out=<audit.json>      write machine-readable audit JSON",
      "  --md=<audit.md>         write Markdown audit",
      "",
    ].join("\n"));
    return 0;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(parseArg(argv, "--repo-root") ?? path.resolve(here, ".."));
  const devRootArg = parseArg(argv, "--dev-root");
  const devRoot = path.resolve(devRootArg ?? (process.env.ZEROS_DEV_ROOT ? path.resolve(process.env.ZEROS_DEV_ROOT) : path.join(repoRoot, "dev")));
  const planPath = path.resolve(parseArg(argv, "--plan") ?? path.join(devRoot, "Plan", "ZAP-Rewrite", "ToDo-Plan.md"));
  const mapPath = path.resolve(parseArg(argv, "--map") ?? path.join(here, "i2-appendix-map.json"));
  const outPath = parseArg(argv, "--out");
  const mdPath = parseArg(argv, "--md");
  if (!fs.existsSync(planPath)) {
    process.stderr.write(`i2-appendix-audit: plan not found: ${planPath}\n`);
    return 1;
  }
  if (!fs.existsSync(mapPath)) {
    process.stderr.write(`i2-appendix-audit: map not found: ${mapPath}\n`);
    return 1;
  }
  const planText = fs.readFileSync(planPath, "utf8");
  const map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
  const report = validateAppendixAudit({ repoRoot, devRoot, map, planText });
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  if (outPath !== null) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(path.resolve(outPath), jsonText, "utf8");
  }
  if (mdPath !== null) {
    fs.mkdirSync(path.dirname(path.resolve(mdPath)), { recursive: true });
    fs.writeFileSync(path.resolve(mdPath), renderAppendixMarkdown(report), "utf8");
  }
  process.stdout.write(
    `i2-appendix-audit: ${report.ok ? "ok" : "FAIL"} items=${report.summary.items}/${report.summary.expectedItems} anchors=${report.summary.sourceAnchors} repro=${report.summary.reproductionEntries} evidence=${report.summary.evidencePaths} findings=${report.summary.findings} errors=${report.summary.errors} warnings=${report.summary.warnings}\n`,
  );
  return report.ok ? 0 : 1;
}

const invokedPath = process.argv[1] === undefined ? null : path.resolve(process.argv[1]);
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath !== null && invokedPath.toLowerCase() === modulePath.toLowerCase()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`i2-appendix-audit: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
