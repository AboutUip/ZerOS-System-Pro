import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/* P2b8 layout spike / isolation.
   Reads MachineSpec.p2b8.json + BringupSpec.p2b8.json and emits p2b8-only
   constants. Never writes the old MachineLayout/ApBoot/Layout files.
   The spike report goes to the local workspace: ZEROS_DEV_ROOT when set,
   otherwise the repository's ignored default local directory. */

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const devRoot = process.env.ZEROS_DEV_ROOT
  ? path.resolve(process.env.ZEROS_DEV_ROOT)
  : path.join(repo, "dev");
const machinePath = path.join(repo, "ZEROS-PRO/Hardware/Machine/MachineSpec.p2b8.json");
const bringupPath = path.join(repo, "ZEROS-PRO/Hardware/Machine/BringupSpec.p2b8.json");
const tsPath = path.join(repo, "ZEROS-PRO/Hardware/Machine/MachineLayout.p2b8.generated.ts");
const apPath = path.join(repo, "ZEROS-PRO/Hardware/Machine/ApBoot.p2b8.generated.ts");
const hppPath = path.join(repo, "Compiler/ObrCompiler/src/codegen/Layout.p2b8.generated.hpp");
const spikePath = path.join(devRoot, "Debug/p2b8/layout-spike.json");

function fail(message) {
  throw new Error(`[p2b8-layout] ${message}`);
}
function integer(value, field, min = 0) {
  if (!Number.isInteger(value) || value < min) fail(`${field} must be integer >= ${min}, got ${String(value)}`);
  return value;
}
function align(value, alignment, field) {
  if (value % alignment !== 0) fail(`${field} must be ${alignment}-aligned, got ${value}`);
  return value;
}
function readJson(file, label) {
  let value;
  try {
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    fail(`${label} parse failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object`);
  return value;
}

const machine = readJson(machinePath, "MachineSpec.p2b8");
const bringup = readJson(bringupPath, "BringupSpec.p2b8");
if (machine.schema !== "zeros.machine.spec/1") fail(`unexpected MachineSpec schema ${String(machine.schema)}`);
if (bringup.schema !== "zeros.bringup.p2b8/1") fail(`unexpected BringupSpec schema ${String(bringup.schema)}`);

const coreCount = integer(machine.coreCount, "coreCount", 1);
const resident = integer(machine.residentCore, "residentCore", 0);
const sandbox = integer(machine.sandboxCore, "sandboxCore", 0);
const loader = integer(machine.loaderCore, "loaderCore", 0);
const users = Array.isArray(machine.userCores) ? machine.userCores.map((item, index) => integer(item, `userCores[${index}]`, 0)) : fail("userCores must be an array");
if (coreCount !== 8) fail(`p2b8 coreCount must be 8, got ${coreCount}`);
if (resident !== 0) fail(`p2b8 residentCore must be 0, got ${resident}`);
if (sandbox !== 0) fail(`p2b8 sandboxCore must be 0 (sandbox off), got ${sandbox}`);
if (machine.sandboxMode !== "off") fail("p2b8 sandboxMode must be off");
if (loader !== 3) fail(`p2b8 loaderCore must be 3, got ${loader}`);
const expectedUsers = [1, 2, 3, 4, 5, 6, 7];
if (users.length !== expectedUsers.length || users.some((item, index) => item !== expectedUsers[index])) {
  fail(`p2b8 userCores must be ${JSON.stringify(expectedUsers)}, got ${JSON.stringify(users)}`);
}

const dataFloorBits = integer(machine.dataFloorBits, "dataFloorBits", 1);
const slotBits = integer(machine.slotBits, "slotBits", 1);
if (slotBits % 8 !== 0) fail("slotBits must be byte-aligned");
const slotBytes = slotBits / 8;

const tvbr = bringup.tvbr;
if (tvbr === null || typeof tvbr !== "object") fail("tvbr must be an object");
const tvbrBaseBytes = integer(tvbr.baseBytes, "tvbr.baseBytes", 1);
const tvbrBytesPerCore = integer(tvbr.bytesPerCore, "tvbr.bytesPerCore", 1);
const tvbrStrideBytes = integer(tvbr.strideBytes, "tvbr.strideBytes", 1);
const tvbrAlign = integer(tvbr.alignBytes, "tvbr.alignBytes", 1);
const tvbrCores = Array.isArray(tvbr.cores) ? tvbr.cores.map((item, index) => integer(item, `tvbr.cores[${index}]`, 0)) : fail("tvbr.cores must be an array");
if (tvbrBytesPerCore !== 1024) fail(`tvbr.bytesPerCore must be 1024, got ${tvbrBytesPerCore}`);
if (tvbrStrideBytes !== 4096) fail(`tvbr.strideBytes must be 4096, got ${tvbrStrideBytes}`);
if (tvbrAlign !== 4096) fail(`tvbr.alignBytes must be 4096, got ${tvbrAlign}`);
if (tvbrCores.length !== 8 || tvbrCores.some((item, index) => item !== index)) fail("tvbr.cores must be 0..7");
if (tvbrBaseBytes % tvbrAlign !== 0) fail("tvbr.baseBytes is not 4 KiB aligned");
const tvbrTotalBytes = tvbrCores.length * tvbrStrideBytes;

const ap = bringup.apBoot;
if (ap === null || typeof ap !== "object") fail("apBoot must be an object");
const probeCores = Array.isArray(ap.probeCores) ? ap.probeCores.map((item, index) => integer(item, `apBoot.probeCores[${index}]`, 0)) : fail("apBoot.probeCores must be an array");
if (probeCores.length !== expectedUsers.length || probeCores.some((item, index) => item !== expectedUsers[index])) {
  fail(`apBoot.probeCores must be ${JSON.stringify(expectedUsers)}, got ${JSON.stringify(probeCores)}`);
}
const record = ap.record;
const recordBaseBytes = integer(record.baseBytes, "apBoot.record.baseBytes", 1);
const recordBytes = integer(record.bytes, "apBoot.record.bytes", 1);
const recordStride = integer(record.strideBytes, "apBoot.record.strideBytes", recordBytes);
const recordAlign = integer(record.alignBytes, "apBoot.record.alignBytes", 1);
const recordMax = integer(record.maxAps, "apBoot.record.maxAps", 1);
const recordLimit = integer(record.limitBytes, "apBoot.record.limitBytes", 1);
if (recordBytes !== 256) fail(`record.bytes must be 256, got ${recordBytes}`);
if (recordMax !== 7) fail(`record.maxAps must be 7, got ${recordMax}`);
if (recordBaseBytes % recordAlign !== 0) fail("record.baseBytes is not aligned");
const recordEnd = recordBaseBytes + recordMax * recordStride;
if (recordEnd > recordLimit) fail(`record table ends at ${recordEnd}, past ${recordLimit}`);
if (recordStride < recordBytes) fail("record.strideBytes < record.bytes");

const kcpu = ap.kcpu;
const reserveBytes = integer(kcpu.reserveBytes, "apBoot.kcpu.reserveBytes", 1);
const controlBytes = integer(kcpu.controlBytes, "apBoot.kcpu.controlBytes", 1);
const bootBytes = integer(kcpu.bootBytes, "apBoot.kcpu.bootBytes", 1);
const irqBytes = integer(kcpu.irqStackBytes, "apBoot.kcpu.irqStackBytes", 1);
const estkBytes = integer(kcpu.estkBytes, "apBoot.kcpu.estkBytes", 1);
const guardBytes = integer(kcpu.guardBytes, "apBoot.kcpu.guardBytes", 1);
const kcpuAlign = integer(kcpu.alignBytes, "apBoot.kcpu.alignBytes", 1);
const kcpuMax = integer(kcpu.maxAps, "apBoot.kcpu.maxAps", 1);
const kcpuPlacement = String(kcpu.placement);
if (kcpuPlacement !== "slotTop") fail(`kcpu.placement must be slotTop, got ${kcpuPlacement}`);
if (kcpuMax !== 7) fail(`kcpu.maxAps must be 7, got ${kcpuMax}`);
if (reserveBytes % kcpuAlign !== 0) fail("kcpu.reserveBytes is not aligned");
if (controlBytes !== 32768) fail(`kcpu.controlBytes must be 32768, got ${controlBytes}`);
if (bootBytes !== 16384 || irqBytes !== 16384 || estkBytes !== 16384) fail("kcpu boot/IRQ/ESTK must be 16384 each");
const kcpuUsed = controlBytes + bootBytes + irqBytes + estkBytes + guardBytes;
if (kcpuUsed > reserveBytes) fail(`KCPU used ${kcpuUsed} > reserve ${reserveBytes}`);
const reserveBits = reserveBytes * 8;
const userWindowBits = slotBits - reserveBits;
if (userWindowBits < 8 * 1024 * 1024) fail("user window is unexpectedly small");
if (userWindowBits % 8 !== 0) fail("user window is not byte-aligned");

const startup = ap.startupWindow;
if (startup === null || typeof startup !== "object") fail("startupWindow must be an object");
if (startup.kind !== "slot") fail(`startupWindow.kind must be slot, got ${String(startup.kind)}`);
if (integer(startup.bytes, "startupWindow.bytes", 1) !== slotBytes) fail("startupWindow.bytes must equal slot size");

const userWindow = ap.userWindow;
if (userWindow === null || typeof userWindow !== "object") fail("userWindow must be an object");
if (userWindow.reserveRole !== "kcpu") fail("userWindow.reserveRole must be kcpu");
const virqPageBytes = integer(userWindow.virqPageBytes, "userWindow.virqPageBytes", 1);
if (virqPageBytes !== 4096) fail(`userWindow.virqPageBytes must be 4096, got ${virqPageBytes}`);
if (userWindowBits < virqPageBytes * 8) fail("user window cannot hold the vIRQ page");

const cores = [];
for (let core = 0; core < coreCount; core += 1) {
  const management = core === 0;
  const slotBaseBits = dataFloorBits + core * slotBits;
  const slotEndBits = slotBaseBits + slotBits;
  const kcpuBaseBits = management ? null : slotEndBits - reserveBits;
  const userWindowEndBits = management ? slotEndBits : kcpuBaseBits;
  const virqPageBits = management ? null : userWindowEndBits - virqPageBytes * 8;
  const recordBaseBits = (recordBaseBytes + core * recordStride) * 8;
  const tvbrBaseBits = (tvbrBaseBytes + core * tvbrStrideBytes) * 8;
  cores.push({
    core,
    management,
    slotBaseBits,
    slotEndBits,
    kcpuBaseBits,
    kcpuAckBits: kcpuBaseBits === null ? null : kcpuBaseBits + 256 * 8,
    kcpuCanaryBits: kcpuBaseBits === null ? null : kcpuBaseBits + reserveBits - guardBytes * 8,
    userWindowEndBits,
    virqPageBits,
    recordBaseBits,
    tvbrBaseBits,
  });
}
for (let index = 1; index < cores.length; index += 1) {
  if (cores[index - 1].slotEndBits !== cores[index].slotBaseBits) fail("core slots are not contiguous");
}
for (const item of cores) {
  if (item.management) {
    if (item.kcpuBaseBits !== null || item.virqPageBits !== null) fail("management core must not own AP KCPU/vIRQ");
    continue;
  }
  if (item.kcpuBaseBits === null || item.kcpuBaseBits <= item.slotBaseBits) fail(`core ${item.core}: KCPU is not above slot base`);
  if (item.userWindowEndBits !== item.kcpuBaseBits) fail(`core ${item.core}: user window does not end at KCPU`);
  if (item.virqPageBits === null || item.virqPageBits < item.slotBaseBits) fail(`core ${item.core}: vIRQ page below slot`);
  if (item.virqPageBits + virqPageBytes * 8 > item.userWindowEndBits) fail(`core ${item.core}: vIRQ page outside user window`);
}

const machineHash = crypto.createHash("sha256").update(JSON.stringify(machine)).digest("hex").slice(0, 16);
const bringupHash = crypto.createHash("sha256").update(JSON.stringify(bringup)).digest("hex").slice(0, 16);
const fmt = (value) => `${String(value)}n`;
const ts = `/* @generated p2b8 machine layout. Source: MachineSpec.p2b8.json; spec ${machineHash}. */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Machine {
      export const P2b8Layout = {
        Schema: "zeros.machine.spec/1",
        ResidentCore: 0,
        SandboxCore: 0,
        SandboxMode: "off",
        LoaderCore: 3,
        UserCores: [1, 2, 3, 4, 5, 6, 7] as const,
        SlotBits: ${fmt(slotBits)},
        DataFloorBits: ${fmt(dataFloorBits)},
        KcpuReserveBytes: ${fmt(reserveBytes)},
        KcpuReserveBits: ${fmt(reserveBits)},
        UserWindowBits: ${fmt(userWindowBits)},
        KcpuBaseBits(core: number): bigint {
          if (core < 1) return 0n;
          return ${fmt(dataFloorBits)} + BigInt(core + 1) * ${fmt(slotBits)} - ${fmt(reserveBits)};
        },
        UserWindowEndBits(core: number): bigint {
          if (core < 1) return ${fmt(dataFloorBits)} + BigInt(core + 1) * ${fmt(slotBits)};
          return P2b8Layout.KcpuBaseBits(core);
        },
        VIrqPageBits(core: number): bigint {
          if (core < 1) return 0n;
          return P2b8Layout.UserWindowEndBits(core) - ${fmt(virqPageBytes * 8)};
        },
      } as const;
    }
  }
}
`;
const apTs = `/* @generated p2b8 AP layout. Source: BringupSpec.p2b8.json; spec ${bringupHash}. */
export namespace ZerOS {
  export namespace Hardware {
    export namespace Machine {
      export const P2b8ApBoot = {
        Schema: "zeros.bringup.p2b8/1",
        ProbeCores: [1, 2, 3, 4, 5, 6, 7] as const,
        MaxAps: 7,
        RecordBaseBits(core: number): bigint {
          return (${fmt(recordBaseBytes)} + BigInt(core) * ${fmt(recordStride)}) * 8n;
        },
        KcpuBaseBits(core: number): bigint {
          if (core < 1) return 0n;
          return ${fmt(dataFloorBits)} + BigInt(core + 1) * ${fmt(slotBits)} - ${fmt(reserveBits)};
        },
        AckBits(core: number): bigint {
          if (core < 1) return 0n;
          return P2b8ApBoot.KcpuBaseBits(core) + 2048n;
        },
        CanaryBits(core: number): bigint {
          if (core < 1) return 0n;
          return P2b8ApBoot.KcpuBaseBits(core) + ${fmt(reserveBits - guardBytes * 8)};
        },
        StartupWindowBaseBits(core: number): bigint {
          if (core < 1) return 0n;
          return ${fmt(dataFloorBits)} + BigInt(core) * ${fmt(slotBits)};
        },
        StartupWindowBits: ${fmt(slotBits)},
        UserWindowEndBits(core: number): bigint {
          return P2b8ApBoot.KcpuBaseBits(core);
        },
        VIrqPageBits(core: number): bigint {
          return P2b8ApBoot.UserWindowEndBits(core) - ${fmt(virqPageBytes * 8)};
        },
        TvbrBaseBits(core: number): bigint {
          return (${fmt(tvbrBaseBytes)} + BigInt(core) * ${fmt(tvbrStrideBytes)}) * 8n;
        },
        DeadlineMs: 5000n,
      } as const;
    }
  }
}
`;
const hpp = `// @generated p2b8 C++ layout. Source: MachineSpec.p2b8.json / BringupSpec.p2b8.json.
#pragma once
#include <cstdint>
namespace obr::p2b8 {
constexpr std::uint64_t kSlotBits = ${fmt(slotBits).replace("n", "")}ULL;
constexpr std::uint64_t kKcpuReserveBits = ${fmt(reserveBits).replace("n", "")}ULL;
constexpr std::uint64_t kUserWindowBits = ${fmt(userWindowBits).replace("n", "")}ULL;
constexpr std::uint64_t kRecordBaseBytes = ${recordBaseBytes}ULL;
constexpr std::uint64_t kRecordStrideBytes = ${recordStride}ULL;
constexpr std::uint64_t kTvbrBaseBytes = ${tvbrBaseBytes}ULL;
constexpr std::uint64_t kTvbrStrideBytes = ${tvbrStrideBytes}ULL;
}
`;

const baselineKernel = path.join(repo, "ZEROS-PRO/Hardware/Nas/Root/kernel/start.p2b2d");
const baseline = fs.existsSync(baselineKernel)
  ? {
      path: "ZEROS-PRO/Hardware/Nas/Root/kernel/start.p2b2d",
      bytes: fs.statSync(baselineKernel).size,
      headroomBytes: 2097152 - fs.statSync(baselineKernel).size,
      note: "p2b8 kernel not built; this is the current 2/1 baseline, not the 7-AP target",
    }
  : null;
const scaffoldKernel = path.join(repo, "ZEROS-PRO/Hardware/Nas/Root/kernel/start.p2b8.scaffold");
const dceScaffold = fs.existsSync(scaffoldKernel)
  ? {
      path: "ZEROS-PRO/Hardware/Nas/Root/kernel/start.p2b8.scaffold",
      bytes: fs.statSync(scaffoldKernel).size,
      headroomBytes: 2097152 - fs.statSync(scaffoldKernel).size,
      deltaBytes: baseline === null ? null : fs.statSync(scaffoldKernel).size - baseline.bytes,
      note: "DCE-only size probe; boots the old topology, not functional p2b8",
    }
  : null;

const spike = {
  schema: "zeros.p2b8.layout-spike/1",
  machineSpecHash: machineHash,
  bringupSpecHash: bringupHash,
  roles: { resident: 0, sandbox: "off", loader: 3, users: expectedUsers },
  slotBytes,
  kcpuReserveBytes: reserveBytes,
  kcpuUsedBytes: kcpuUsed,
  kcpuHeadroomBytes: reserveBytes - kcpuUsed,
  userWindowBytes: userWindowBits / 8,
  virqPageBytes,
  recordBytes: recordMax * recordStride,
  recordEndBytes: recordEnd,
  recordLimitBytes: recordLimit,
  tvbrTotalBytes,
  baseline,
  dceScaffold,
  sizeGate: {
    limitBytes: 2097152,
    baselineBytes: baseline === null ? null : baseline.bytes,
    headroomBytes: baseline === null ? null : baseline.headroomBytes,
    p2b8KernelPresent: fs.existsSync(path.join(repo, "ZEROS-PRO/Hardware/Nas/Root/kernel/start.p2b8")),
    dceHeadroomBytes: dceScaffold === null ? null : dceScaffold.headroomBytes,
    verdict: "functional p2b8 kernel not built; DCE scaffold only measures the budget, not the 7-AP/handoff implementation",
  },
  cores,
};
const stale = [];
function emit(file, text) {
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (current !== text) {
    stale.push(path.relative(repo, file));
    if (!checkOnly) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, "utf8");
    }
  }
}
const checkOnly = process.argv.includes("--check");
emit(tsPath, ts);
emit(apPath, apTs);
emit(hppPath, hpp);
/* The spike report is local evidence, not a repository artifact. --check must not
   fail just because a clean clone has no local workspace yet. */
if (!checkOnly) emit(spikePath, `${JSON.stringify(spike, null, 2)}\n`);
if (checkOnly) {
  if (stale.length > 0) {
    process.stderr.write(`[p2b8-layout] stale: ${stale.join(", ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`[p2b8-layout] ok; ${JSON.stringify(spike.cores.map((item) => ({ core: item.core, kcpu: item.kcpuBaseBits, virq: item.virqPageBits })))}\n`);
} else {
  process.stdout.write(`[p2b8-layout] wrote ${stale.length} file(s); userWindow=${String(spike.userWindowBytes)} B; kcpuHeadroom=${String(spike.kcpuHeadroomBytes)} B; baseline=${baseline === null ? "missing" : `${String(baseline.bytes)} B / headroom ${String(baseline.headroomBytes)} B`}\n`);
  process.stdout.write(`[p2b8-layout] cores=${JSON.stringify(spike.cores.map((item) => ({ core: item.core, slot: item.slotBaseBits, kcpu: item.kcpuBaseBits, virq: item.virqPageBits })))}\n`);
}
