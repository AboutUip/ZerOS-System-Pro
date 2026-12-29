/**
 * Machine resource profile regression (A1-machine-source).
 *
 * Proves the layout derivation accepts variable resources (1/4/7/8/16 cores
 * and non-power-of-two RAM) while treating address-line, compiler windows,
 * slot distance, protocol invariants and platform/device sections as shared
 * contracts. Every profile is checked by real spec-check.mjs on a temporary
 * MachineSpec copy.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { derive } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const base = JSON.parse(fs.readFileSync(path.resolve(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.json"), "utf8"));
const profileDoc = JSON.parse(fs.readFileSync(path.resolve(repo, "ZerOS-PRO/Hardware/Machine/MachineProfiles.json"), "utf8"));
const current = derive(base);

assert.equal(profileDoc.schema, "zeros.machine.profiles/1");
assert.ok(Array.isArray(profileDoc.profiles) && profileDoc.profiles.length >= 6);
const profiles = profileDoc.profiles;
const names = new Set(profiles.map((item) => item.name));
for (const name of ["1c-768mib", "4c-4gib", "7c-1554mib", "8c-8gib", "16c-8gib", "16c-16gib"]) {
  assert.ok(names.has(name), `missing profile ${name}`);
}
const coreCounts = new Set(profiles.map((item) => item.overrides.coreCount));
for (const cores of [1, 4, 7, 8, 16]) assert.ok(coreCounts.has(cores), `profile covers ${cores} cores`);
const nonPowerOfTwo = profiles.filter((item) => {
  const unitCount = item.overrides.ram?.unitCount ?? base.ram.unitCount;
  const bytes = BigInt(unitCount) * BigInt(base.ram.unitSizeBytes);
  return bytes > 0n && (bytes & (bytes - 1n)) !== 0n;
});
assert.ok(nonPowerOfTwo.length >= 2, "profiles include non-power-of-two RAM configurations");

function applyProfile(item) {
  const spec = structuredClone(base);
  const overrides = structuredClone(item.overrides);
  if (overrides.ram !== undefined) {
    spec.ram = { ...spec.ram, ...overrides.ram };
    delete overrides.ram;
  }
  Object.assign(spec, overrides);
  return spec;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-capacity-profile-"));
try {
  for (const item of profiles) {
    const spec = applyProfile(item);
    const layout = derive(spec);
    const ramBytes = spec.ram.unitCount * base.ram.unitSizeBytes;
    assert.equal(layout.ramBits, ramBytes * 8, `${item.name}: ramBits`);
    assert.equal(layout.ramBytes, ramBytes, `${item.name}: ramBytes`);
    assert.equal(layout.ramBits, layout.unitCount * layout.unitSizeBytes * 8, `${item.name}: unit accounting`);
    assert.equal(layout.lineBits, 2 ** spec.addressBits, `${item.name}: lineBits`);
    assert.ok(layout.ramBits <= layout.lineBits, `${item.name}: RAM fits address line`);
    assert.equal(layout.coreCount, spec.coreCount, `${item.name}: coreCount`);
    assert.deepEqual(layout.userCores, spec.userCores, `${item.name}: userCores`);
    assert.deepEqual(layout.userCores, [...new Set(layout.userCores)], `${item.name}: unique userCores`);
    assert.ok(layout.mapArenaOriginBits < layout.mapEndBits, `${item.name}: map arena inside RAM`);
    assert.equal(layout.coreWindowEndBits, layout.dataFloorBits + layout.coreCount * layout.slotBits, `${item.name}: core window end`);
    assert.equal(layout.mapArenaOriginBits, layout.coreWindowEndBits, `${item.name}: core/map intervals contiguous`);
    assert.equal(layout.mapArenaEndBits, layout.mapArenaOriginBits + layout.mapReserveOctets * 8, `${item.name}: map reserve measured`);
    assert.equal(layout.taskPoolOriginBits, layout.mapArenaEndBits, `${item.name}: pool starts at map arena end`);
    assert.equal(layout.taskPoolLimitBits, layout.mapEndBits, `${item.name}: pool ends at compat tail`);
    assert.equal(layout.taskPoolBits, layout.taskPoolLimitBits - layout.taskPoolOriginBits, `${item.name}: pool size measured`);
    assert.ok(layout.taskPoolUsableOriginBits <= layout.taskPoolLimitBits, `${item.name}: image stage inside pool`);
    assert.equal(layout.compatTailBits, layout.compatSpaceBytes * 8, `${item.name}: compat tail measured`);
    assert.equal(layout.mapEndBits + layout.compatTailBits, layout.ramBits, `${item.name}: compat tail ends at RAM end`);
    assert.ok(layout.taskPoolBits >= layout.largeRegionBits, `${item.name}: pool holds large region`);
    assert.ok(layout.consoleArenaOriginBits >= layout.vfsEndBits, `${item.name}: console arena after VFS`);
    assert.equal(layout.consoleArenaEndBits, layout.consoleArenaOriginBits + layout.consoleArenaBits, `${item.name}: console arena measured`);
    assert.ok(layout.consoleArenaEndBits <= layout.supervisorOriginBits + layout.residentCore * layout.slotBits + layout.slotBits, `${item.name}: console arena stays inside supervisor slot`);
    assert.ok(Number.isSafeInteger(layout.ramBits), `${item.name}: ramBits safe integer`);
    assert.ok(Number.isSafeInteger(layout.mapEndBits), `${item.name}: mapEndBits safe integer`);
    assert.ok(Number.isSafeInteger(layout.taskPoolBits), `${item.name}: taskPoolBits safe integer`);

    /* Variable resources change RAM/cores only; shared compiler/window contracts stay fixed. */
    assert.equal(layout.dataFloorBits, current.dataFloorBits, `${item.name}: dataFloorBits`);
    assert.equal(layout.slotBits, current.slotBits, `${item.name}: slotBits`);
    assert.equal(layout.compilerSpAtBits, current.compilerSpAtBits, `${item.name}: compilerSpAtBits`);
    assert.equal(layout.compilerStackAtBits, current.compilerStackAtBits, `${item.name}: compilerStackAtBits`);
    assert.equal(layout.compilerHeapAtBits, current.compilerHeapAtBits, `${item.name}: compilerHeapAtBits`);
    assert.equal(layout.compatTailBits, current.compatTailBits, `${item.name}: compatTailBits`);
    assert.equal(layout.windowPerCore, current.windowPerCore, `${item.name}: windowPerCore`);

    /* Each shallow block remains within the transport's Uint32 implementation limit. */
    const maxBlockBits = Math.ceil(layout.ramBits / layout.shallowDimension);
    assert.ok(maxBlockBits <= 4294967295, `${item.name}: shallow block <= Uint32`);

    /* The real protocol/platform contract checker accepts the same resource combination. */
    const profileFile = path.join(tmp, `${item.name}.json`);
    fs.writeFileSync(profileFile, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    const checked = spawnSync(process.execPath, ["Toolchain/spec-check.mjs", `--spec=${profileFile}`], {
      cwd: repo,
      encoding: "utf8",
      windowsHide: true,
      timeout: 30000,
    });
    assert.equal(checked.status, 0, `${item.name}: spec-check rejected profile: ${checked.stderr || checked.stdout}`);
    assert.match(checked.stdout, /spec-check ok: zeros\.machine\.spec\/1/, `${item.name}: spec-check output`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const four = derive(applyProfile(profiles.find((item) => item.name === "4c-4gib")));
const seven = derive(applyProfile(profiles.find((item) => item.name === "7c-1554mib")));
const eight = derive(applyProfile(profiles.find((item) => item.name === "8c-8gib")));
const sixteen = derive(applyProfile(profiles.find((item) => item.name === "16c-8gib")));
const sixteenLarge = derive(applyProfile(profiles.find((item) => item.name === "16c-16gib")));
const one = derive(applyProfile(profiles.find((item) => item.name === "1c-768mib")));
assert.equal(one.coreCount, 1);
assert.deepEqual(one.userCores, [0]);
assert.equal(one.supervisorOriginBits, one.dataFloorBits);
assert.equal(one.compilerSpAtBits, current.compilerSpAtBits);
assert.equal(one.windowPerCore, current.windowPerCore);
assert.equal(four.coreCount, 4);
assert.equal(four.userCores.length, 1);
assert.equal(seven.coreCount, 7);
assert.equal(seven.userCores.length, 4);
assert.equal(seven.ramBytes, 1554 * 1024 * 1024);
assert.notEqual(eight.ramBits, sixteenLarge.ramBits);
assert.equal(eight.ramBits, sixteen.ramBits);
assert.equal(eight.addressBits, sixteenLarge.addressBits);
assert.equal(eight.slotBits, sixteenLarge.slotBits);
assert.notEqual(sixteenLarge.ramBits, base.ram.unitCount * base.ram.unitSizeBytes * 8);

console.log(`capacity-profile: ${String(profiles.length)} 档通过（1/4/7/8/16 核、非整幂 768/1554 MiB 与 8/16 GiB，全部经 spec-check 接受）`);
