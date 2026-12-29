/**
 * W16 (supersedes L58 literal 32 MiB): image budget is the shared MachineSpec-derived
 * effective imageBytes ceiling across loader, dynbind, Boot, imagecheck, CPU runtime,
 * CoreDispatch and ImageContract; no duplicated fixed 32 MiB/16 MiB literals remain.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const machineSpec = JSON.parse(read("ZerOS-PRO/Hardware/Machine/MachineSpec.json"));
const generated = read("ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts");
const machineMr = read("ZerOS-PRO/Kernel/Mm/machine.mr");
const loader = read("ZerOS-PRO/Kernel/Exec/loader.obr");
const dynbind = read("ZerOS-PRO/Kernel/Exec/dynbind.obr");
const boot = read("ZerOS-PRO/Boot/Load.obr");
const imagecheck = read("ZerOS-PRO/Kernel/Exec/imagecheck.obr");
const runtime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const dispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");
const cpuDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch.ts");
const contract = read("ZerOS-PRO/Hardware/Cpu/Native/ImageContract.ts");

assert.equal(machineSpec.compiler.imageBudgetOctets, 67108864, "MachineSpec imageBudgetOctets is the 64 MiB matrix ceiling");
assert.equal(machineSpec.compiler.imageStageOctets, 67108864, "MachineSpec imageStageOctets holds 64 MiB");
assert.match(generated, /export const ImageBudgetOctets = 67108864;/);
assert.match(machineMr, /const long MachineImageBudgetOctets = 67108864L;/);

assert.ok(loader.includes("MachineImageBudgetOctets"), "loader uses the shared MachineSpec-derived effective imageBytes budget");
assert.ok(!loader.includes("33554432L"), "loader no longer has a fixed 32 MiB image cap");
assert.ok(!loader.includes("16777216L"), "loader no longer has a fixed 16 MiB image cap");
assert.ok(dynbind.includes("MachineImageBudgetOctets"), "dynbind uses the shared effective imageBytes budget");
assert.ok(!dynbind.includes("33554432L"), "dynbind no longer has a fixed 32 MiB library cap");
assert.ok(boot.includes("MachineImageBudgetOctets"), "Boot/Load uses the shared effective imageBytes budget");
assert.ok(!boot.includes("33554432L") && !boot.includes("2097152L"), "Boot/Load retires both fixed 32 MiB and 2 MiB caps");
assert.ok(imagecheck.includes("MachineImageBudgetOctets"), "shared OBR imagecheck uses the generated budget");

assert.ok(runtime.includes("const InstallOctetLimit = Machine.ImageBudgetOctets;"),
  "CpuRuntime install/attach ceiling derives from MachineSpec ImageBudgetOctets");
assert.ok(!runtime.includes("const InstallOctetLimit = 33554432;"),
  "CpuRuntime no longer duplicates a 32 MiB literal");
assert.ok(!runtime.includes("const InstallOctetLimit = 16777216;"),
  "CpuRuntime no longer rejects images above 16 MiB");
assert.match(runtime, /if \(length < 0n \|\| length > BigInt\(InstallOctetLimit\)\) \{\r?\n\s+attachFail/,
  "attach checks the shared effective imageBytes budget");
assert.match(runtime, /if \(length < 0n \|\| length > BigInt\(InstallOctetLimit\)\) \{\r?\n\s+installFail/,
  "install checks the shared effective imageBytes budget");
assert.ok(runtime.includes("inspectImage(octets,"), "CPU install/seat parse through shared ImageContract");
assert.ok(!runtime.includes("33554432"), "CpuRuntime has no fixed 32 MiB image ceiling literal");

assert.ok(dispatch.includes("const InstallOctetLimit = Machine.ImageBudgetOctets;"),
  "CoreDispatch span transport derives the same effective imageBytes budget");
assert.ok(dispatch.includes("length > InstallOctetLimit"),
  "CoreDispatch span guard uses the shared budget");
assert.ok(!dispatch.includes("const InstallOctetLimit = 33554432;"),
  "CoreDispatch no longer duplicates a 32 MiB literal");
assert.ok(!dispatch.includes("const InstallOctetLimit = 16777216;"),
  "CoreDispatch no longer blocks >16 MiB install spans");

assert.ok(contract.includes("export const ImageBudgetOctets = Machine.ImageBudgetOctets;"),
  "ImageContract exports the single generated effective imageBytes budget");
assert.ok(cpuDispatch.includes("inspectImage(image,"), "AP reseat validates through ImageContract");
assert.ok(!cpuDispatch.includes("parseNativeImage(image)"), "AP reseat no longer uses a private ZNB1 parser path");

console.log("image-install-limit: shared 64 MiB effective imageBytes budget across ImageContract/CPU/CoreDispatch/Boot/imagecheck/loader/dynbind; fixed 32/16 MiB image caps retired");
