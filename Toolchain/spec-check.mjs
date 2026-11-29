/**
 * MachineSpec /2 草案检查（ADR-018 A2）。
 *
 * 校验 `MachineSpec.v2.draft.json` 的 schema、必需段、精确字段、不变量和
 * 已删除的旧字段；默认只读草案，不改生成物。`--spec=` 可指向其他路径，
 * `--schema=` 可覆盖期望 schema。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const specArg = process.argv.find((arg) => arg.startsWith("--spec="));
const schemaArg = process.argv.find((arg) => arg.startsWith("--schema="));
const specPath = specArg === undefined
  ? path.join(repoRoot, "ZerOS-PRO/Hardware/Machine/MachineSpec.v2.draft.json")
  : path.resolve(repoRoot, specArg.slice("--spec=".length));
const expectedSchema = schemaArg === undefined
  ? "zeros.machine.spec/2"
  : schemaArg.slice("--schema=".length);

const failures = [];
function fail(message) {
  failures.push(message);
}
function requirePath(object, dotted, expected) {
  let current = object;
  for (const part of dotted.split(".")) {
    if (current === null || typeof current !== "object" || !(part in current)) {
      fail(`缺少 ${dotted}`);
      return undefined;
    }
    current = current[part];
  }
  if (expected !== undefined && current !== expected) {
    fail(`${dotted} 应为 ${JSON.stringify(expected)}，实际 ${JSON.stringify(current)}`);
  }
  return current;
}
function requireAbsent(object, dotted) {
  let current = object;
  for (const part of dotted.split(".")) {
    if (current === null || typeof current !== "object" || !(part in current)) return;
    current = current[part];
  }
  fail(`${dotted} 必须不存在（/2 已删除）`);
}

if (!fs.existsSync(specPath)) {
  process.stderr.write(`spec-check: 找不到 ${specPath}\n`);
  process.exit(1);
}
const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));

if (spec.schema !== expectedSchema) fail(`schema 应为 ${expectedSchema}，实际 ${String(spec.schema)}`);

const sections = ["layout", "ram", "mmu", "irq", "iommu", "entropy", "mmioAperture", "devices", "zap", "memoryPolicy", "kernel", "boot", "userInit", "font", "console"];
for (const section of sections) {
  if (!(section in spec)) fail(`缺少顶层段 ${section}`);
}

requirePath(spec, "layout.alignBytes", 4096);
requirePath(spec, "addressBits", 32);
requirePath(spec, "coreCount", 8);
requirePath(spec, "residentCore", 2);
requirePath(spec, "sandboxCore", 1);
requirePath(spec, "loaderCore", 3);
if (!Array.isArray(spec.userCores) || spec.userCores.length === 0) fail("userCores 必须非空");

requirePath(spec, "ram.unitCount", 256);
requirePath(spec, "ram.unitSizeBytes", 2097152);

requirePath(spec, "mmu.vaBits", 32);
requirePath(spec, "mmu.vaBitAddressBits", 35);
requirePath(spec, "mmu.pointerBits", 64);
requirePath(spec, "mmu.pageBits", 12);
requirePath(spec, "mmu.levels", 2);
requirePath(spec, "mmu.pteBytes", 4);
requirePath(spec, "mmu.tableEntries", 1024);
requirePath(spec, "mmu.userLimitBytes", 3221225472);
requirePath(spec, "mmu.directMapBaseBytes", 3221225472);
requirePath(spec, "mmu.directMapBytes", 536870912);
requirePath(spec, "mmu.vmallocBaseBytes", 3758096384);
requirePath(spec, "mmu.kernelImageBaseBytes", 4278190080);
requirePath(spec, "mmu.asidBits", 16);
requirePath(spec, "mmu.shootdown", "descriptor-index-ipi");
requirePath(spec, "mmu.pageTableBudgetBytes", 25165824);
requirePath(spec, "mmu.kernelPageTableBytes", 1048576);
requirePath(spec, "mmu.pteCowBit", 11);
requirePath(spec, "mmu.structPageBytes", 32);
requirePath(spec, "mmu.rmapEntryBytes", 16);
requirePath(spec, "mmu.imageMaxBytes", 268435456);
requirePath(spec, "mmu.stackMaxBytes", 8388608);
requireAbsent(spec, "mmu.pcidBits");

requirePath(spec, "irq.lines", 32);
requirePath(spec, "iommu.iovaBits", 32);
requirePath(spec, "iommu.levels", 2);
requirePath(spec, "iommu.pteBytes", 4);
requirePath(spec, "iommu.tableEntries", 1024);
requirePath(spec, "iommu.defaultDeny", true);
requirePath(spec, "iommu.identityMap", false);
if (typeof spec.iommu.domain_count !== "number" || spec.iommu.domain_count < 1 || spec.iommu.domain_count > 32) {
  fail("iommu.domain_count 必须在 1..32");
}
requirePath(spec, "entropy.fifoWords", 64);
if (!Array.isArray(spec.devices) || spec.devices.length === 0) {
  fail("devices 必须是非空数组");
} else if (!spec.devices.some((device) => device.deviceId === spec.entropy.deviceId)) {
  fail(`entropy.deviceId=${String(spec.entropy.deviceId)} 不在 devices[]`);
}
requirePath(spec, "mmioAperture.baseBytes", 3762323456);
requirePath(spec, "mmioAperture.sizeBytes", 515866624);

requirePath(spec, "zap.baseBytes", 3758096384);
requirePath(spec, "zap.windowBytes", 524288);
requirePath(spec, "zap.guardBytes", 4096);
requirePath(spec, "memoryPolicy.reserveBytes", 8388608);
requirePath(spec, "memoryPolicy.oomWatermarkBytes", 16777216);
requirePath(spec, "memoryPolicy.maxOrder", 10);

requirePath(spec, "kernel.taskCount", 544);
requirePath(spec, "kernel.userTaskCount", 512);
requirePath(spec, "kernel.userThreadCount", 2000);
requirePath(spec, "kernel.kernelThreadMax", 32);
requirePath(spec, "kernel.residentCeilingBytes", 100663296);
requirePath(spec, "kernel.ofdCount", 8192);
requirePath(spec, "kernel.ofdStrideBits", 1024);
requirePath(spec, "kernel.fdSoftLimit", 256);
requirePath(spec, "kernel.fdHardLimit", 1024);
requirePath(spec, "kernel.perCpuWindowBytes", 32768);
requirePath(spec, "kernel.perCpuStaticBytes", 98304);
requirePath(spec, "kernel.perCpuStaticTotalBytes", 786432);
requireAbsent(spec, "kernel.fileCount");
requireAbsent(spec, "kernel.fileStrideBits");
requireAbsent(spec, "slotBits");
requireAbsent(spec, "officialSlotCount");
requireAbsent(spec, "window");
requireAbsent(spec, "pool");
requireAbsent(spec, "compiler");

requirePath(spec, "boot.stageBaseBytes", 1048576);
requirePath(spec, "boot.stageBytes", 8388608);
requirePath(spec, "boot.kernelImageMaxBytes", 2097152);
requirePath(spec, "userInit.pieBaseBytes", 1048576);
requirePath(spec, "userInit.stackTopBytes", 3221225472);
requirePath(spec, "userInit.stackBytes", 8388608);
requirePath(spec, "userInit.argvMaxBytes", 131072);
requirePath(spec, "font.fileBytesMax", 33554432);
requireAbsent(spec, "console.gridEndBits");
requireAbsent(spec, "console.commBaseBits");
requireAbsent(spec, "console.attrBaseBits");
requireAbsent(spec, "console.attrEndBits");

const invariants = [
  ["pteBytes × tableEntries", spec.mmu.pteBytes * spec.mmu.tableEntries, 4096],
  ["directMapBytes", spec.mmu.directMapBytes, spec.ram.unitCount * spec.ram.unitSizeBytes],
  ["userLimit + 1 GiB", spec.mmu.userLimitBytes + 1073741824, 4294967296],
  ["vmallocBase", spec.mmu.vmallocBaseBytes, spec.mmu.userLimitBytes + spec.mmu.directMapBytes],
  ["kernelImageBase + 16 MiB", spec.mmu.kernelImageBaseBytes + 16777216, 4294967296],
  ["vaBitAddressBits", spec.mmu.vaBitAddressBits, spec.mmu.vaBits + 3],
  ["kernelPageTableBytes", spec.mmu.kernelPageTableBytes, 256 * 2 ** spec.mmu.pageBits],
  ["pageTableBudget", spec.mmu.pageTableBudgetBytes + spec.mmu.kernelPageTableBytes <= spec.kernel.residentCeilingBytes, true],
  ["taskCount", spec.kernel.taskCount, spec.kernel.userTaskCount + spec.kernel.kernelThreadMax],
  ["perCpuStaticBytes", spec.kernel.perCpuStaticBytes, spec.kernel.perCpuWindowBytes + spec.kernel.bootStackBytes + spec.kernel.emergencyStackBytes + spec.kernel.irqStackBytes + spec.kernel.idleStackBytes],
  ["perCpuStaticTotalBytes", spec.kernel.perCpuStaticTotalBytes, spec.coreCount * spec.kernel.perCpuStaticBytes],
  ["ofdStrideBits", spec.kernel.ofdStrideBits, 128 * 8],
  ["fdSoftLimit ≤ fdHardLimit", spec.kernel.fdSoftLimit <= spec.kernel.fdHardLimit, true],
  ["zap end", spec.zap.baseBytes + spec.coreCount * (spec.zap.windowBytes + spec.zap.guardBytes), spec.mmioAperture.baseBytes],
  ["mmio end", spec.mmioAperture.baseBytes + spec.mmioAperture.sizeBytes, spec.mmu.kernelImageBaseBytes],
];
for (const [name, actual, expected] of invariants) {
  if (actual !== expected) fail(`${name}: ${String(actual)} != ${String(expected)}`);
}

/* P2b-1 BringupSpec：非 MachineSpec /2，独立 schema + TrapCtl 字段。 */
const bringupPath = path.join(repoRoot, "ZerOS-PRO/Hardware/Machine/BringupSpec.json");
if (!fs.existsSync(bringupPath)) {
  fail("缺少 BringupSpec.json");
} else {
  const bringup = JSON.parse(fs.readFileSync(bringupPath, "utf8"));
  if (bringup.schema !== "zeros.bringup.spec/1") fail(`BringupSpec schema 应为 zeros.bringup.spec/1，实际 ${String(bringup.schema)}`);
  const tc = bringup.trapCtl ?? {};
  if (tc.bytes !== 256) fail(`BringupSpec trapCtl.bytes 应为 256，实际 ${String(tc.bytes)}`);
  if (tc.irqStackBytes !== 16384) fail(`BringupSpec trapCtl.irqStackBytes 应为 16384，实际 ${String(tc.irqStackBytes)}`);
  if (tc.alignBytes !== 4096) fail(`BringupSpec trapCtl.alignBytes 应为 4096，实际 ${String(tc.alignBytes)}`);
  if (tc.bytes + tc.irqStackBytes !== 16640) fail("BringupSpec TrapCtl 总大小应为 16640");
  if (typeof tc.entrySymbol !== "string" || tc.entrySymbol.length === 0) fail("BringupSpec trapCtl.entrySymbol 缺失");
  if (!Number.isInteger(tc.baseBytes) || tc.baseBytes < 0 || tc.baseBytes % tc.alignBytes !== 0) fail("BringupSpec trapCtl.baseBytes 未对齐");
  const expectedFields = {
    magic: 0,
    version: 8,
    irqStackTopBits: 16,
    timerEntryPc: 24,
    timerDeadlineNs: 32,
    timerTrapCount: 40,
    timerPending: 48,
    timerLost: 56,
    timerLateMaxNs: 64,
    irqStackHighWater: 72,
    safe: 80,
    inTrap: 88,
    guestSelfTicks: 96,
    reserved: 104,
  };
  for (const [name, offset] of Object.entries(expectedFields)) {
    if (tc.fields?.[name] !== offset) fail(`BringupSpec trapCtl.fields.${name} 应为 ${String(offset)}，实际 ${String(tc.fields?.[name])}`);
  }
}

if (failures.length > 0) {
  for (const message of failures) process.stderr.write(`${message}\n`);
  process.stderr.write(`spec-check failed: ${failures.length} 处\n`);
  process.exit(1);
}
process.stdout.write(`spec-check ok: ${spec.schema} ${path.relative(repoRoot, specPath)}\n`);
