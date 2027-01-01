/**
 * 16 核拓扑回归：机器规格、生成物与内核边界一致。
 *
 * 只读文件，不启动浏览器，不构建客机。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const machinePath = path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.json");
const coresPath = path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.cores.json");
const machine = JSON.parse(fs.readFileSync(machinePath, "utf8"));
const cores = JSON.parse(fs.readFileSync(coresPath, "utf8"));

const read = (relative) => fs.readFileSync(path.join(repo, relative), "utf8");

assert.equal(machine.coreCount, 16, "MachineSpec coreCount");
assert.equal(cores.coreCount, 16, "MachineSpec.cores coreCount");
assert.deepEqual(cores.userCores, Array.from({ length: 15 }, (_, index) => index + 1), "cores userCores 1..15");
assert.deepEqual(machine.userCores, Array.from({ length: 13 }, (_, index) => index + 3), "main userCores 3..15");

const machineLayout = read("ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts");
assert.match(machineLayout, /export const CoreCount = 16;/, "machine layout core count");
assert.match(machineLayout, /export const UserCores: readonly number\[\] = \[3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15\];/, "machine layout user cores");

const coreLayout = read("ZerOS-PRO/Hardware/Machine/MachineLayout.cores.generated.ts");
assert.match(coreLayout, /UserCores: \[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15\] as const,/, "core layout user cores");

const apBoot = read("ZerOS-PRO/Hardware/Machine/ApBoot.cores.generated.ts");
assert.match(apBoot, /ProbeCores: \[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15\] as const,/, "probe cores");
assert.match(apBoot, /MaxAps: 15,/, "max APs");

const machineMr = read("ZerOS-PRO/Kernel/Mm/machine.mr");
const machineConstants = new Map([...machineMr.matchAll(/^const long Machine(\w+) = (\d+)L;/gm)].map((match) => [match[1], Number(match[2])]));
assert.equal(machineConstants.get("CoreCount"), 16, "machine.mr core count");
assert.equal(machineConstants.get("UserCoreMask"), machine.userCores.reduce((mask, core) => mask + 2 ** core, 0), "machine.mr user core mask matches MachineSpec");
const coreEnd = machineConstants.get("CoreWindowEndBytes");
assert.equal(coreEnd, machineConstants.get("DataFloorBytes") + 16 * machineConstants.get("SlotBytes"), "core window end");
assert.equal(coreEnd * 8, machine.dataFloorBits + machine.coreCount * machine.slotBits, "same physical core window");
assert.ok(coreEnd < machineConstants.get("RamBytes"), "core windows fit in RAM");
assert.ok(machineConstants.get("RamBytes") > 2 ** 32, "physical RAM still exercises byte addresses above u32");

/* 内核里不能再有 8 核边界的字面值。注释和技术用途的 8L 不在这些模式里。 */
const kernelFiles = [
  "ZerOS-PRO/Kernel/Proc/proc.obr",
  "ZerOS-PRO/Kernel/Sched/cpu.obr",
  "ZerOS-PRO/Kernel/Sched/sched.obr",
  "ZerOS-PRO/Kernel/Sched/park.obr",
  "ZerOS-PRO/Kernel/Sys/dispatch.obr",
  "ZerOS-PRO/Kernel/Sys/service.obr",
  "ZerOS-PRO/Kernel/Exec/spawn.obr",
];
const forbidden = [
  /\bcore\s*<\s*8L\b/,
  /\bcore\s*>=\s*8L\b/,
  /\bcpu\s*<\s*8L\b/,
  /\bcpu\s*>=\s*8L\b/,
  /&\s*254L\b/,
  /mask\s*>\s*254L\b/,
];
for (const file of kernelFiles) {
  const text = read(file);
  for (const pattern of forbidden) {
    assert.doesNotMatch(text, pattern, `${file} still assumes 8 cores (${String(pattern)})`);
  }
  assert.match(text, /MachineCoreCount/, `${file} reads MachineCoreCount`);
}

console.log("core-topology: 16 cores, slots 0..15, byte-addressed supervisor bounds and RAM above 4 GiB");
