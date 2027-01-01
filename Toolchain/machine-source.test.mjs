/**
 * A1-machine-source gate.
 *
 * Verifies:
 * - MachineSpec/BringupSpec live source separation (protocol invariants,
 *   current resource config, example resource profiles, core example profile);
 * - spec hashes and layout values across every generated artifact;
 * - every generated artifact fails --check when one value is tampered;
 * - --write --root restores deterministic output;
 * - representative valid/invalid mutations of all four input files fail or
 *   stale-check as expected;
 * - retired entries (v2 draft, gen-p2b8-layout*, old 2 MiB core-profile image)
 *   are absent.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { derive, deriveApBoot, deriveTrapCtl } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const sha16 = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

const machineSpecRel = "ZerOS-PRO/Hardware/Machine/MachineSpec.json";
const bringupSpecRel = "ZerOS-PRO/Hardware/Machine/BringupSpec.json";
const coresSpecRel = "ZerOS-PRO/Hardware/Machine/MachineSpec.cores.json";
const coresBringupRel = "ZerOS-PRO/Hardware/Machine/BringupSpec.cores.json";
const profilesRel = "ZerOS-PRO/Hardware/Machine/MachineProfiles.json";
const mainOutputs = [
  "ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts",
  "ZerOS-PRO/Hardware/Machine/TrapCtl.generated.ts",
  "ZerOS-PRO/Hardware/Machine/ApBoot.generated.ts",
  "ZerOS-PRO/Kernel/Mm/machine.mr",
  "Compiler/ObrCompiler/lib/obr/sys/nas.obr",
];
const coreOutputs = [
  "ZerOS-PRO/Hardware/Machine/MachineLayout.cores.generated.ts",
  "ZerOS-PRO/Hardware/Machine/ApBoot.cores.generated.ts",
];

/* Retired/old entries must not remain in the active source tree. */
const toolchainEntries = fs.readdirSync(path.join(repo, "Toolchain"));
assert.equal(toolchainEntries.some((name) => /^gen-p2b8-layout/.test(name)), false, "retired gen-p2b8-layout* entry absent");
assert.equal(fs.existsSync(path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.v2.draft.json")), false, "v2 draft absent");
const machineSpec = JSON.parse(read(machineSpecRel));
const bringupSpec = JSON.parse(read(bringupSpecRel));
const coresSpec = JSON.parse(read(coresSpecRel));
const coresBringup = JSON.parse(read(coresBringupRel));
const profileDoc = JSON.parse(read(profilesRel));
assert.equal(machineSpec.schema, "zeros.machine.spec/1");
assert.equal(bringupSpec.schema, "zeros.bringup.spec/1");
assert.equal(coresSpec.schema, "zeros.machine.cores-profile/1");
assert.equal(coresBringup.schema, "zeros.bringup.cores/1");
assert.equal(profileDoc.schema, "zeros.machine.profiles/1");
assert.equal("compiler" in coresSpec, false, "core example profile has no stale compiler section");
assert.equal("ram" in coresSpec, false, "core example profile has no stale RAM mirror");
assert.equal(read(coresSpecRel).includes("imageStageOctets"), false, "old 2 MiB image stage gone from core profile");
assert.ok(machineSpec.kernel.imageStageOctets >= 67108864, "main image stage holds the 64 MiB image matrix");
assert.ok(machineSpec.kernel.imageBudgetOctets >= 67108864, "effective imageBytes budget covers the 64 MiB matrix");
assert.ok(!('compiler' in machineSpec) && !('compat' in machineSpec) && !('brkBaseBytes' in machineSpec.vm));
for (const key of ["clock", "irq", "iommu", "mmioAperture", "entropy", "devices"]) {
  assert.ok(key in machineSpec, `protocol/platform invariant section present: ${key}`);
}
for (const rel of [...mainOutputs, ...coreOutputs]) {
  assert.ok(fs.existsSync(path.join(repo, rel)), `generated artifact exists: ${rel}`);
  assert.equal(fs.readFileSync(path.join(repo, rel)).includes(0), false, `no NUL in ${rel}`);
}

/* Source hashes and layout values must match every generated artifact. */
const specHash = sha16(machineSpec);
const bringupHash = sha16(bringupSpec);
const coreSpecHash = sha16(coresSpec);
const coreBringupHash = sha16(coresBringup);
const layout = derive(machineSpec);
const trapCtl = deriveTrapCtl(bringupSpec, layout);
const apBoot = deriveApBoot(bringupSpec, layout);
const machineLayoutTs = read(mainOutputs[0]);
assert.match(machineLayoutTs, new RegExp(`SpecHash = "${specHash}"`));
assert.match(machineLayoutTs, new RegExp(`RamBytes = ${String(layout.ramBytes)};`));
assert.match(machineLayoutTs, new RegExp(`CoreCount = ${String(layout.coreCount)};`));
assert.match(machineLayoutTs, new RegExp(`AddressBits = ${String(layout.addressBits)};`));
const machineMr = read(mainOutputs[3]);
assert.match(machineMr, new RegExp(`MachineSpec ${specHash}`));
assert.match(machineMr, new RegExp(`const long MachineRamBytes = ${String(layout.ramBytes)}L;`));
assert.match(machineMr, new RegExp(`const long MachineLineBytes = ${String(layout.lineBytes)}L;`));
assert.match(machineMr, new RegExp(`const long MachineCoreCount = ${String(layout.coreCount)}L;`));
const nasObr = read(mainOutputs[4]);
assert.match(nasObr, /\/\* @generated:begin nas-hold \*\/\s*return \d+L;\s*\/\* @generated:end nas-hold \*\//);
const nasHoldBytes = layout.nasHoldBits / layout.bitsPerByte;
assert.match(nasObr, new RegExp(`@generated:begin nas-hold \\*/\\s*return ${nasHoldBytes}L;`));
assert.match(machineMr, new RegExp(`const long MachineNasHoldBytes = ${nasHoldBytes}L;`));
const trapCtlTs = read(mainOutputs[1]);
assert.match(trapCtlTs, new RegExp(`bringup spec ${bringupHash}`));
assert.ok(trapCtlTs.includes(`TrapCtlBaseBits: ${String(trapCtl.absoluteBaseBits)}n`));
assert.ok(trapCtlTs.includes(`TrapCtlTotalBytes: ${String(trapCtl.totalBytes)}n`));
const apBootTs = read(mainOutputs[2]);
assert.match(apBootTs, new RegExp(`bringup spec ${bringupHash}`));
assert.ok(apBootTs.includes(`RecordBaseBytes: ${String(apBoot.recordBaseBytes)}n`));
assert.ok(apBootTs.includes(`KcpuBaseBits: ${String(apBoot.kcpuBaseBits)}n`));
assert.match(read(coreOutputs[0]), new RegExp(`spec ${coreSpecHash}`));
assert.match(read(coreOutputs[1]), new RegExp(`spec ${coreBringupHash}`));
assert.ok(read(coreOutputs[0]).includes(`SlotBits: ${coresSpec.slotBits}n`));
assert.ok(read(coreOutputs[0]).includes(`KcpuReserveBytes: ${coresBringup.apBoot.kcpu.reserveBytes}n`));

/* Temp-root copy for artifact and source mutation checks. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-machine-source-"));
const copyRel = (rel) => {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(repo, rel), target);
};
const writeTemp = (rel, text) => {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text, "utf8");
};
const readTemp = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const run = (script, checkOnly = true) => spawnSync(process.execPath, [
  path.join(repo, "Toolchain", script),
  ...(checkOnly ? ["--check"] : []),
  `--root=${root}`,
], { cwd: repo, encoding: "utf8", windowsHide: true, timeout: 30000,
  env: { ...process.env, ZEROS_DEV_ROOT: path.join(root, "dev") },
});
function mutateValue(text) {
  const numeric = /(=\s*)(\d+)/.exec(text);
  if (numeric !== null) {
    const at = numeric.index + numeric[1].length;
    const next = String(Number(numeric[2]) + 1);
    return text.slice(0, at) + next + text.slice(at + numeric[2].length);
  }
  const returned = /(return\s+)(\d+)L/.exec(text);
  if (returned !== null) {
    const at = returned.index + returned[1].length;
    const next = String(Number(returned[2]) + 1);
    return text.slice(0, at) + next + text.slice(at + returned[2].length);
  }
  const digit = text.search(/[0-9]/);
  assert.ok(digit >= 0, "artifact contains a mutable digit");
  return text.slice(0, digit) + (text[digit] === "9" ? "8" : String(Number(text[digit]) + 1)) + text.slice(digit + 1);
}
function mutateArtifact(rel, text) {
  if (rel.endsWith("nas.obr")) {
    const begin = text.indexOf("/* @generated:begin nas-hold */");
    const end = text.indexOf("/* @generated:end nas-hold */", begin);
    assert.ok(begin >= 0 && end > begin, "nas.obr generated block markers");
    const segment = text.slice(begin, end);
    const changed = mutateValue(segment);
    assert.notEqual(changed, segment, "nas.obr generated block must change");
    return text.slice(0, begin) + changed + text.slice(end);
  }
  return mutateValue(text);
}

try {
  for (const rel of [machineSpecRel, bringupSpecRel, coresSpecRel, coresBringupRel, profilesRel, ...mainOutputs, ...coreOutputs]) {
    copyRel(rel);
  }
  const baselineMain = run("gen-machine-layout.mjs");
  assert.equal(baselineMain.status, 0, baselineMain.stderr || baselineMain.stdout);
  const baselineCore = run("gen-core-layout.mjs");
  assert.equal(baselineCore.status, 0, baselineCore.stderr || baselineCore.stdout);

  /* Every generated artifact tamper triggers stale detection. */
  for (const rel of mainOutputs) {
    const original = readTemp(rel);
    writeTemp(rel, mutateArtifact(rel, original));
    const result = run("gen-machine-layout.mjs");
    assert.notEqual(result.status, 0, `tampered main artifact must fail --check: ${rel}`);
    assert.match(result.stderr, /stale:/, `stale diagnostic for ${rel}`);
    assert.ok(result.stderr.includes(rel), `stale path reported for ${rel}`);
    writeTemp(rel, original);
  }
  for (const rel of coreOutputs) {
    const original = readTemp(rel);
    writeTemp(rel, mutateArtifact(rel, original));
    const result = run("gen-core-layout.mjs");
    assert.notEqual(result.status, 0, `tampered core artifact must fail --check: ${rel}`);
    assert.match(result.stderr, /stale:/, `stale diagnostic for ${rel}`);
    assert.ok(result.stderr.includes(rel), `stale path reported for ${rel}`);
    writeTemp(rel, original);
  }

  /* Missing artifact and --write recovery. */
  const missingRel = mainOutputs[3];
  const missingOriginal = readTemp(missingRel);
  fs.rmSync(path.join(root, missingRel));
  const missing = run("gen-machine-layout.mjs");
  assert.notEqual(missing.status, 0, "missing artifact must fail --check");
  assert.match(missing.stderr, /stale:/);
  const restored = run("gen-machine-layout.mjs", false);
  assert.equal(restored.status, 0, restored.stderr || restored.stdout);
  assert.equal(readTemp(missingRel), missingOriginal, "--write --root restores missing artifact byte-for-byte");
  const tamperedTs = mutateValue(readTemp(mainOutputs[0]));
  writeTemp(mainOutputs[0], tamperedTs);
  const restoredTs = run("gen-machine-layout.mjs", false);
  assert.equal(restoredTs.status, 0, restoredTs.stderr || restoredTs.stdout);
  assert.equal(readTemp(mainOutputs[0]), machineLayoutTs, "--write --root restores tampered artifact byte-for-byte");
  const tamperedCore = mutateValue(readTemp(coreOutputs[0]));
  writeTemp(coreOutputs[0], tamperedCore);
  const restoredCore = run("gen-core-layout.mjs", false);
  assert.equal(restoredCore.status, 0, restoredCore.stderr || restoredCore.stdout);
  assert.equal(readTemp(coreOutputs[0]), read(coreOutputs[0]), "--write --root restores tampered core artifact");

  /* Representative source mutations: valid change -> stale; invalid change -> reject. */
  const tempSpec = JSON.parse(readTemp(machineSpecRel));
  const moved = structuredClone(tempSpec);
  moved.taskWindow.entryOffsetBytes += 8;
  writeTemp(machineSpecRel, JSON.stringify(moved));
  assert.notEqual(run('gen-machine-layout.mjs').status, 0);
  assert.equal(run('gen-machine-layout.mjs', false).status, 0);
  assert.ok(readTemp(mainOutputs[0]).includes(`TaskEntryOffsetBytes = ${moved.taskWindow.entryOffsetBytes};`));
  assert.ok(readTemp('ZerOS-PRO/Kernel/Mm/machine.mr').includes(`MachineTaskEntryOffsetBytes = ${moved.taskWindow.entryOffsetBytes}L;`));
  writeTemp(machineSpecRel, read(machineSpecRel));
  assert.equal(run('gen-machine-layout.mjs', false).status, 0);
  tempSpec.ram.unitCount += 1;
  writeTemp(machineSpecRel, `${JSON.stringify(tempSpec, null, 2)}\n`);
  const staleMain = run("gen-machine-layout.mjs");
  assert.notEqual(staleMain.status, 0, "MachineSpec resource change must stale generated outputs");
  assert.match(staleMain.stderr, /stale:/);
  tempSpec.ram.unitCount = 9000;
  writeTemp(machineSpecRel, `${JSON.stringify(tempSpec, null, 2)}\n`);
  const invalidMain = run("gen-machine-layout.mjs");
  assert.notEqual(invalidMain.status, 0, "MachineSpec RAM beyond address line must be rejected");
  assert.match(invalidMain.stderr, /超过地址线/);
  writeTemp(machineSpecRel, read(machineSpecRel));

  const tempBringup = JSON.parse(readTemp(bringupSpecRel));
  tempBringup.trapCtl.fields.magic = 8;
  writeTemp(bringupSpecRel, `${JSON.stringify(tempBringup, null, 2)}\n`);
  const invalidBringup = run("gen-machine-layout.mjs");
  assert.notEqual(invalidBringup.status, 0, "overlapping TrapCtl fields must be rejected");
  assert.match(invalidBringup.stderr, /重叠/);
  writeTemp(bringupSpecRel, read(bringupSpecRel));

  const tempCore = JSON.parse(readTemp(coresSpecRel));
  tempCore.loaderCore = 4;
  writeTemp(coresSpecRel, `${JSON.stringify(tempCore, null, 2)}\n`);
  const invalidCore = run("gen-core-layout.mjs");
  assert.notEqual(invalidCore.status, 0, "core example profile loaderCore outside contract must be rejected");
  assert.match(invalidCore.stderr, /loaderCore must be 3/);
  writeTemp(coresSpecRel, read(coresSpecRel));

  const tempCoreBringup = JSON.parse(readTemp(coresBringupRel));
  tempCoreBringup.apBoot.record.maxAps = 16;
  writeTemp(coresBringupRel, `${JSON.stringify(tempCoreBringup, null, 2)}\n`);
  const invalidCoreBringup = run("gen-core-layout.mjs");
  assert.notEqual(invalidCoreBringup.status, 0, "core BringupSpec maxAps mismatch must be rejected");
  assert.match(invalidCoreBringup.stderr, /record\.maxAps must be 15/);
  writeTemp(coresBringupRel, read(coresBringupRel));

  const changedCore = JSON.parse(readTemp(coresSpecRel));
  changedCore.dataFloorBits += 1;
  writeTemp(coresSpecRel, `${JSON.stringify(changedCore, null, 2)}\n`);
  const misaligned = run("gen-core-layout.mjs");
  assert.notEqual(misaligned.status, 0);
  assert.match(misaligned.stderr, /dataFloorBits must be 8-aligned/);
  changedCore.dataFloorBits -= 1;
  changedCore.dataFloorBits += 8;
  writeTemp(coresSpecRel, `${JSON.stringify(changedCore, null, 2)}\n`);
  const staleCore = run("gen-core-layout.mjs");
  assert.notEqual(staleCore.status, 0, "core profile resource change must stale generated outputs");
  assert.match(staleCore.stderr, /stale:/);
  writeTemp(coresSpecRel, read(coresSpecRel));
  assert.equal(fs.existsSync(path.join(root, "Compiler/ObrCompiler/src")), false,
    "both generators work without a compiler source tree and do not create one");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`machine-source: ${mainOutputs.length + coreOutputs.length} generated artifacts tampered individually, deterministic recovery, hashes and input validation verified`);
