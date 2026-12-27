/**
 * Tests for Toolchain/machine-profile.mjs (worker-core scaling profile resolver).
 * Uses temporary directories only; never writes live product sources.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_REPO_ROOT,
  EMIT_SCHEMA,
  LIST_SCHEMA,
  PROVENANCE_SCHEMA,
  SCALING_PROFILE_LABELS,
  applyProfileOverrides,
  emitProfile,
  listProfiles,
  resolveProfile,
  validateProfileSpec,
  writeProfileToRoot,
} from "./machine-profile.mjs";

const listed = listProfiles();
assert.equal(listed.schema, LIST_SCHEMA);
assert.deepEqual(listed.scalingLabels, SCALING_PROFILE_LABELS);
const byName = new Map(listed.profiles.map((item) => [item.name, item]));
for (const [label, expectedWorkers, expectedCores] of [["1", [4], 5], ["4", [4, 5, 6, 7], 8], ["7", [4, 5, 6, 7, 8, 9, 10], 11], ["16", [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], 16]]) {
  const name = SCALING_PROFILE_LABELS[label];
  const row = byName.get(name);
  assert.ok(row, `listing has ${name}`);
  assert.equal(row.validWorkerProfile, true, `${name} valid: ${row.reasons.join("; ")}`);
  assert.equal(row.coreCount, expectedCores);
  assert.equal(row.scalingLabel, label);
  assert.deepEqual(row.workerCores, expectedWorkers);
}

const one = resolveProfile("1");
assert.equal(one.name, "5c-1w");
assert.equal(one.coreCount, 5);
assert.deepEqual(one.userCores, [3, 4]);
assert.deepEqual(one.workerCores, [4]);
assert.equal(one.residentCore, 2);
assert.equal(one.sandboxCore, 1);
assert.equal(one.loaderCore, 3);
assert.equal(one.ramBytes, 8 * 1024 * 1024 * 1024);
assert.equal(one.provenance.schema, PROVENANCE_SCHEMA);
assert.ok(/^[0-9a-f]{16}$/u.test(one.provenance.specHash));
assert.ok(/^[0-9a-f]{16}$/u.test(one.provenance.layoutHash));

const seven = resolveProfile("11c-7w");
assert.equal(seven.coreCount, 11);
assert.deepEqual(seven.workerCores, [4, 5, 6, 7, 8, 9, 10]);
assert.deepEqual(seven.userCores, [3, 4, 5, 6, 7, 8, 9, 10]);

const emitted = emitProfile("8c-4w");
assert.equal(emitted.schema, EMIT_SCHEMA);
assert.equal(emitted.configs["MachineSpec.json"].coreCount, 8);
assert.equal(emitted.configs["MachineSpec.cores.json"].coreCount, 8);
assert.equal(emitted.configs["BringupSpec.cores.json"].apBoot.kcpu.maxAps, 7);

const baseSpec = JSON.parse(fs.readFileSync(path.join(DEFAULT_REPO_ROOT, "ZEROS-PRO/Hardware/Machine/MachineSpec.json"), "utf8"));
const fourCore = applyProfileOverrides(baseSpec, { overrides: { coreCount: 4, residentCore: 2, sandboxCore: 1, loaderCore: 3, userCores: [3] } });
const invalid = validateProfileSpec(fourCore);
assert.equal(invalid.ok, false, "4-core legacy profile is not a 4-worker scaling profile");
assert.ok(invalid.reasons.some((reason) => reason.includes("coreCount")));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-machine-profile-"));
try {
  const target = path.join(tmp, "clone");
  const written = writeProfileToRoot("8c-4w", target);
  assert.equal(written.written.files.length, 5);
  for (const item of written.written.files) {
    const full = path.join(target, item.path);
    assert.ok(fs.existsSync(full), item.path);
    assert.ok(Buffer.byteLength(fs.readFileSync(full)) > 0);
  }
  const prov = JSON.parse(fs.readFileSync(path.join(target, "ZEROS-PRO/Hardware/Machine/profile-provenance.json"), "utf8"));
  assert.equal(prov.profileName, "8c-4w");
  assert.equal(prov.coreCount, 8);
  assert.deepEqual(prov.workerCores, [4, 5, 6, 7]);
  const spec = JSON.parse(fs.readFileSync(path.join(target, "ZEROS-PRO/Hardware/Machine/MachineSpec.json"), "utf8"));
  assert.equal(spec.coreCount, 8);
  assert.throws(() => writeProfileToRoot("8c-4w", DEFAULT_REPO_ROOT), /refusing to overwrite live source root/u);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log("machine-profile.test: scaling profiles 1/4/7/16 resolve, emit, validate and refuse live-root writes");
