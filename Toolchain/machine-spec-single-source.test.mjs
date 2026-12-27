/**
 * L86: MachineSpec is one live source (schema /1) including platform/device
 * invariants; the frozen /2 draft is gone and spec-check validates flexible
 * resource combinations plus interval relationships instead of one old model.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const specRel = "ZerOS-PRO/Hardware/Machine/MachineSpec.json";
const base = JSON.parse(read(specRel));

assert.equal(base.schema, "zeros.machine.spec/1");
for (const section of ["clock", "irq", "iommu", "mmioAperture", "entropy", "devices"]) {
  assert.ok(section in base, `live MachineSpec owns ${section}`);
}
assert.equal(fs.existsSync(path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.v2.draft.json")), false, "v2 draft deleted");

const consumers = [
  "ZerOS-PRO/Hardware/Clock/Structure/ClockSpec.ts",
  "ZerOS-PRO/Hardware/Motherboard/Seat/Zxd2Seat.ts",
  "ZerOS-PRO/Hardware/Motherboard/Seat/IommuSeat.ts",
  "ZerOS-PRO/Hardware/Motherboard/Seat/EntropySeat.ts",
  "ZerOS-PRO/Hardware/Motherboard/Seat/DmaSeat.ts",
  "ZerOS-PRO/Hardware/Motherboard/Seat/ClockSeat.ts",
  "ZerOS-PRO/Hardware/Clock/Test/ClockSpecCheck.mjs",
  "ZerOS-PRO/Hardware/Iommu/Test/IommuCheck.mjs",
];
for (const rel of consumers) {
  const source = read(rel);
  assert.ok(source.includes("MachineSpec.json"), `${rel} reads live MachineSpec.json`);
  assert.equal(/MachineSpec\.v2\.draft|\bdraftSpec\b/.test(source), false, `${rel} has no draft reference`);
}
const specCheck = read("Toolchain/spec-check.mjs");
assert.ok(specCheck.includes("MachineSpec.json"));
assert.equal(specCheck.includes("MachineSpec.v2.draft"), false);
assert.equal(specCheck.includes("zeros.machine.spec/2"), false);

const protocols = JSON.parse(read("Documents/Protocol/protocols.json"));
for (const id of ["ZCP2", "ZPMM1"]) {
  const tomb = protocols.tombstones.find((item) => item.id === id);
  assert.ok(tomb !== undefined, `${id} remains a historical tombstone`);
  assert.equal(fs.existsSync(path.join(repo, "Documents/Protocol", tomb.document)), false, `${id} document removed`);
}

const runSpecCheck = (file) => spawnSync(process.execPath, ["Toolchain/spec-check.mjs", `--spec=${file}`], {
  cwd: repo,
  encoding: "utf8",
  windowsHide: true,
  timeout: 30000,
});

const positive = runSpecCheck(path.join(repo, specRel));
assert.equal(positive.status, 0, positive.stderr || positive.stdout);
assert.match(positive.stdout, /spec-check ok: zeros\.machine\.spec\/1 .*MachineSpec\.json/);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-machine-spec-"));
try {
  let caseIndex = 0;
  const negativeSpec = (label, mutate) => {
    const spec = structuredClone(base);
    mutate(spec);
    const file = path.join(tmp, `negative-${String(caseIndex)}.json`);
    caseIndex += 1;
    fs.writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    const result = runSpecCheck(file);
    assert.notEqual(result.status, 0, `${label} must be rejected`);
    assert.equal(result.stderr.length > 0, true, `${label} reports diagnostic`);
    return result;
  };
  negativeSpec("zero cores", (spec) => { spec.coreCount = 0; });
  negativeSpec("RAM exceeds address line", (spec) => { spec.ram.unitCount *= 64; });
  negativeSpec("duplicate user core", (spec) => { spec.userCores.push(spec.userCores[0]); });
  negativeSpec("missing clock", (spec) => { delete spec.clock; });
  negativeSpec("iommu page mismatch", (spec) => { spec.iommu.pageBits -= 1; });
  negativeSpec("iommu non-power table", (spec) => { spec.iommu.tableEntries = 511; });
  negativeSpec("mmio aperture outside line", (spec) => {
    spec.mmioAperture.baseBytes = 2 ** spec.addressBits / 8 - 1;
    spec.mmioAperture.sizeBytes = 4096;
  });
  negativeSpec("entropy missing device", (spec) => { spec.entropy.deviceId = "missing"; });
  negativeSpec("device irq outside lines", (spec) => { spec.devices[0].irqLine = spec.irq.lines; });
  negativeSpec("withdrawn irq controller", (spec) => { spec.irq.controller = "ZIRQ1"; });
  negativeSpec("wrong schema", (spec) => { spec.schema = "zeros.machine.spec/2"; });

  /* 可变资源档位：8 核仍可被同一检查接受，证明没有冻结旧 16 核模型。 */
  const alt = structuredClone(base);
  alt.coreCount = 8;
  alt.userCores = Array.from({ length: 5 }, (_, index) => index + 3);
  const altFile = path.join(tmp, "positive-8cores.json");
  fs.writeFileSync(altFile, `${JSON.stringify(alt, null, 2)}\n`, "utf8");
  const altResult = runSpecCheck(altFile);
  assert.equal(altResult.status, 0, altResult.stderr || altResult.stdout);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("machine-spec-single-source: live /1 owns platform sections, draft removed, spec-check rejects 11 mutations (including withdrawn ZIRQ1) and accepts 8-core profile");
