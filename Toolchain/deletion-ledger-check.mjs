/** Enforce checked-in retirements and verify that their replacements remain registered. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadTestPlan } from "./test-runner.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);

export function validateDeletions(repoRoot, ledger, testPlan) {
  if (ledger?.schema !== "zeros.deletion-ledger/2" || !Array.isArray(ledger.retired) || !ledger.retired.length) {
    return ["Expected a nonempty zeros.deletion-ledger/2 retirement list"];
  }
  const registered = new Set(testPlan.map((step) => step.id));
  const files = new Set(testPlan.flatMap((step) => step.files));
  const seen = new Set();
  const failures = [];
  for (const item of ledger.retired) {
    const relative = item?.path;
    if (typeof relative !== "string" || !/^[A-Za-z0-9_./-]+$/.test(relative) ||
        relative.split("/").some((part) => !part || part === "." || part === "..") || seen.has(relative)) {
      failures.push(`Invalid or duplicate retired path: ${String(relative)}`);
      continue;
    }
    seen.add(relative);
    if (fs.lstatSync(path.join(repoRoot, relative), { throwIfNoEntry: false })) failures.push(`Retired path still exists: ${relative}`);
    if (files.has(relative)) failures.push(`Retired path is registered in npm test: ${relative}`);
    if (typeof item.reason !== "string" || !item.reason.trim()) failures.push(`Missing retirement reason: ${relative}`);
    if (!Array.isArray(item.tests) || !item.tests.length) {
      failures.push(`Missing replacement tests: ${relative}`);
      continue;
    }
    for (const id of item.tests) if (!registered.has(id)) failures.push(`Unknown replacement test ${String(id)}: ${relative}`);
  }
  return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(here, "deletion-allowlist.json"), "utf8"));
    const failures = validateDeletions(repo, ledger, loadTestPlan());
    if (failures.length) throw new Error(failures.join("\n"));
    console.log(`deletion-ledger: ${ledger.retired.length} retired paths absent; replacement registration checked; no suites executed`);
  } catch (error) {
    console.error(`deletion-ledger: ${error.message}`);
    process.exitCode = 1;
  }
}
