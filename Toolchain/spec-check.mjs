/**
 * MachineSpec 合同检查。
 *
 * 校验当前唯一事实源 `MachineSpec.json`：资源字段与布局不变量由生成器共享的
 * derive() 检查，设备/平台段按协议约束检查可满足性和区间不冲突；不冻结某一档
 * 核数、内存大小或旧 v2 草案的固定值。另校验 BringupSpec 与同一布局兼容。
 * `--spec=` 可指向其他 MachineSpec 路径用于负例测试。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { derive, deriveTrapCtl } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const specArg = process.argv.find((arg) => arg.startsWith("--spec="));
const schemaArg = process.argv.find((arg) => arg.startsWith("--schema="));
const specPath = specArg === undefined
  ? path.join(repoRoot, "ZerOS-PRO/Hardware/Machine/MachineSpec.json")
  : path.resolve(repoRoot, specArg.slice("--spec=".length));
const expectedSchema = schemaArg === undefined
  ? "zeros.machine.spec/1"
  : schemaArg.slice("--schema=".length);

const failures = [];
function fail(message) {
  failures.push(message);
}
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function requireRecord(object, key) {
  const value = object?.[key];
  if (!isRecord(value)) {
    fail(`缺少对象段 ${key}`);
    return {};
  }
  return value;
}
function requireInt(record, key, label, min = 0) {
  const value = record?.[key];
  if (!Number.isSafeInteger(value) || value < min) {
    fail(`${label}.${key} 必须是 >= ${String(min)} 的安全整数，实际 ${JSON.stringify(value)}`);
    return undefined;
  }
  return value;
}
function requireText(record, key, label) {
  const value = record?.[key];
  if (typeof value !== "string" || value.length === 0) {
    fail(`${label}.${key} 必须是非空字符串`);
    return "";
  }
  return value;
}
function requireBoolean(record, key, label) {
  const value = record?.[key];
  if (typeof value !== "boolean") fail(`${label}.${key} 必须是布尔值`);
  return value;
}
function isPowerOfTwo(value) {
  return Number.isSafeInteger(value) && value > 0 && (value & (value - 1)) === 0;
}
function log2Exact(value) {
  if (!isPowerOfTwo(value)) return null;
  return Math.log2(value);
}

if (!fs.existsSync(specPath)) {
  process.stderr.write(`spec-check: 找不到 ${specPath}\n`);
  process.exit(1);
}
let spec;
try {
  spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
} catch (error) {
  process.stderr.write(`spec-check: 解析失败 ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
if (!isRecord(spec)) {
  process.stderr.write("spec-check: 顶层必须是对象\n");
  process.exit(1);
}

if (spec.schema !== expectedSchema) {
  fail(`schema 应为 ${expectedSchema}，实际 ${String(spec.schema)}`);
}

const required = [
  "addressUnit", "addressBits", "coreCount", "residentCore", "sandboxCore", "loaderCore", "userCores",
  "dataFloorBits", "slotBits", "officialSlotCount", "ram", "compat", "vm", "font", "pool",
  "compiler", "kernel", "console", "window", "clock", "irq", "iommu", "mmioAperture",
  "entropy", "devices",
];
for (const key of required) {
  if (!(key in spec)) fail(`缺少顶层段 ${key}`);
}
if (spec.addressUnit !== "bit") fail(`addressUnit 只接受 "bit"，实际 ${JSON.stringify(spec.addressUnit)}`);

/* Live layout invariants are owned by the generator; reuse the exact same derive. */
let layout = null;
try {
  layout = derive(spec);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (Array.isArray(spec.userCores)) {
  if (spec.userCores.length < 1) fail("userCores 必须非空");
  const seen = new Set();
  for (const [index, core] of spec.userCores.entries()) {
    if (!Number.isSafeInteger(core) || core < 0 || core >= spec.coreCount) {
      fail(`userCores[${String(index)}] 越出 coreCount`);
    }
    if (seen.has(core)) fail(`userCores 重复 ${String(core)}`);
    seen.add(core);
  }
} else {
  fail("userCores 必须是数组");
}

/* Platform sections: validate contracts and interval relationships, not one frozen machine size. */
const clock = requireRecord(spec, "clock");
const clockSource = requireText(clock, "source", "clock");
if (clockSource.length > 0 && clockSource !== "host-monotonic-ns") {
  fail(`clock.source 不受支持: ${clockSource}`);
}
const clockHz = requireInt(clock, "hz", "clock", 1);
if (clockHz !== undefined && clockHz !== 1000000000) fail("clock.hz 必须是每秒纳秒数 1000000000");
requireInt(clock, "seed", "clock", 0);

const irq = requireRecord(spec, "irq");
requireText(irq, "controller", "irq");
if (irq.controller !== undefined && irq.controller !== "ZIRQ2") {
  fail(`irq.controller 必须是当前协议 ZIRQ2，收到 ${String(irq.controller)}`);
}
const irqLines = requireInt(irq, "lines", "irq", 1);
if (typeof irq.msi !== "string" || irq.msi.length === 0) fail("irq.msi 必须是非空字符串");

const vm = isRecord(spec.vm) ? spec.vm : {};
const vmPageBytes = requireInt(vm, "pageBytes", "vm", 256);
if (vmPageBytes !== undefined && !isPowerOfTwo(vmPageBytes)) fail("vm.pageBytes 必须是二次幂");

const iommu = requireRecord(spec, "iommu");
const iovaBits = requireInt(iommu, "iovaBits", "iommu", 1);
const iommuPageBits = requireInt(iommu, "pageBits", "iommu", 1);
if (iommuPageBits !== undefined && vmPageBytes !== undefined && (1 << iommuPageBits) !== vmPageBytes) {
  fail("iommu.pageBits 与 vm.pageBytes 不对应");
}
const levels = requireInt(iommu, "levels", "iommu", 1);
const pteBytes = requireInt(iommu, "pteBytes", "iommu", 1);
if (pteBytes !== undefined && !isPowerOfTwo(pteBytes)) fail("iommu.pteBytes 必须是二次幂");
const tableEntries = requireInt(iommu, "tableEntries", "iommu", 2);
const tableBits = tableEntries === undefined ? null : log2Exact(tableEntries);
if (tableEntries !== undefined && tableBits === null) fail("iommu.tableEntries 必须是二次幂");
if (iovaBits !== undefined && iommuPageBits !== undefined && levels !== undefined && tableBits !== null
  && levels * tableBits + iommuPageBits < iovaBits) {
  fail("iommu 页表覆盖不足以寻址 iovaBits");
}
if (pteBytes !== undefined && tableEntries !== undefined && vmPageBytes !== undefined
  && pteBytes * tableEntries < vmPageBytes) {
  fail("iommu 单级页表小于 vm.pageBytes");
}
const guardBytes = requireInt(iommu, "guardBytes", "iommu", 0);
if (guardBytes !== undefined && vmPageBytes !== undefined && guardBytes < vmPageBytes) {
  fail("iommu.guardBytes 小于一页");
}
requireText(iommu, "domains", "iommu");
requireBoolean(iommu, "defaultDeny", "iommu");
requireBoolean(iommu, "identityMap", "iommu");
const iommuBase = requireInt(iommu, "baseBytes", "iommu", 0);
const faultIrq = requireInt(iommu, "fault_irq", "iommu", 0);
if (faultIrq !== undefined && irqLines !== undefined && faultIrq >= irqLines) {
  fail("iommu.fault_irq 越出 irq.lines");
}
requireInt(iommu, "domain_count", "iommu", 1);
if (typeof iommu.domain_count === "number" && iommu.domain_count > 255) {
  fail("iommu.domain_count 超过能力字段 8 位范围");
}

const aperture = requireRecord(spec, "mmioAperture");
const apertureBase = requireInt(aperture, "baseBytes", "mmioAperture", 0);
const apertureSize = requireInt(aperture, "sizeBytes", "mmioAperture", 1);
const apertureAlign = requireInt(aperture, "alignmentBytes", "mmioAperture", 1);
if (apertureAlign !== undefined && !isPowerOfTwo(apertureAlign)) fail("mmioAperture.alignmentBytes 必须是二次幂");
if (apertureAlign !== undefined && vmPageBytes !== undefined && apertureAlign !== vmPageBytes) {
  fail("mmioAperture.alignmentBytes 与 vm.pageBytes 不一致");
}
if (apertureBase !== undefined && apertureSize !== undefined && !Number.isSafeInteger(apertureBase + apertureSize)) {
  fail("mmioAperture 范围溢出安全整数");
}
if (apertureBase !== undefined && apertureSize !== undefined && layout !== null
  && apertureBase + apertureSize > layout.lineBytes) {
  fail("mmioAperture 越出地址线");
}
if (apertureBase !== undefined && apertureSize !== undefined && apertureAlign !== undefined
  && apertureBase % apertureAlign !== 0) {
  fail("mmioAperture.baseBytes 未按 alignmentBytes 对齐");
}
if (apertureBase !== undefined && apertureSize !== undefined && iommuBase !== undefined && apertureAlign !== undefined) {
  if (iommuBase < apertureBase || iommuBase + apertureAlign > apertureBase + apertureSize) {
    fail("iommu.baseBytes 不在 mmioAperture 保留范围内");
  }
}

const entropy = requireRecord(spec, "entropy");
const entropyId = requireText(entropy, "deviceId", "entropy");
const entropyBarIndex = requireInt(entropy, "barIndex", "entropy", 0);
requireInt(entropy, "fifoWords", "entropy", 1);
if (Array.isArray(spec.devices)) {
  if (spec.devices.length < 1) fail("devices 必须非空");
  const ids = new Set();
  for (const [index, device] of spec.devices.entries()) {
    const label = `devices[${String(index)}]`;
    if (!isRecord(device)) {
      fail(`${label} 必须是对象`);
      continue;
    }
    const id = requireText(device, "deviceId", label);
    if (ids.has(id)) fail(`${label}.deviceId 重复 ${id}`);
    ids.add(id);
    requireText(device, "class", label);
    requireText(device, "owner", label);
    if (!Array.isArray(device.bars) || device.bars.length < 1) {
      fail(`${label}.bars 必须非空`);
    } else {
      for (const [barIndex, bar] of device.bars.entries()) {
        if (!isRecord(bar)) {
          fail(`${label}.bars[${String(barIndex)}] 必须是对象`);
          continue;
        }
        requireInt(bar, "barIndex", `${label}.bars[${String(barIndex)}]`, 0);
        const barSize = requireInt(bar, "barSizeBytes", `${label}.bars[${String(barIndex)}]`, 1);
        requireInt(bar, "regBlockOffsetBytes", `${label}.bars[${String(barIndex)}]`, 0);
        requireInt(bar, "regBlockSizeBytes", `${label}.bars[${String(barIndex)}]`, 1);
        requireInt(bar, "doorbellPages", `${label}.bars[${String(barIndex)}]`, 0);
        if (barSize !== undefined && apertureSize !== undefined && barSize > apertureSize) {
          fail(`${label}.bars[${String(barIndex)}].barSizeBytes 超过 mmioAperture`);
        }
      }
    }
    const line = requireInt(device, "irqLine", label, 0);
    if (line !== undefined && irqLines !== undefined && line >= irqLines) {
      fail(`${label}.irqLine 越出 irq.lines`);
    }
  }
  if (entropyId.length > 0 && !ids.has(entropyId)) {
    fail(`entropy.deviceId=${entropyId} 不在 devices[]`);
  }
  if (entropyId.length > 0) {
    const target = spec.devices.find((device) => isRecord(device) && device.deviceId === entropyId);
    if (target !== undefined && Array.isArray(target.bars) && entropyBarIndex !== undefined
      && !target.bars.some((bar) => isRecord(bar) && bar.barIndex === entropyBarIndex)) {
      fail(`entropy.barIndex=${String(entropyBarIndex)} 不在设备 ${entropyId} 的 bars[]`);
    }
  }
} else {
  fail("devices 必须是数组");
}

const bringupPath = path.join(repoRoot, "ZerOS-PRO/Hardware/Machine/BringupSpec.json");
if (!fs.existsSync(bringupPath)) {
  fail("缺少 BringupSpec.json");
} else if (layout !== null) {
  try {
    const bringup = JSON.parse(fs.readFileSync(bringupPath, "utf8"));
    if (!isRecord(bringup) || bringup.schema !== "zeros.bringup.spec/1") {
      fail("BringupSpec schema 应为 zeros.bringup.spec/1");
    } else {
      deriveTrapCtl(bringup, layout);
    }
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

if (failures.length > 0) {
  for (const message of failures) process.stderr.write(`${message}\n`);
  process.stderr.write(`spec-check failed: ${failures.length} 处\n`);
  process.exit(1);
}
process.stdout.write(`spec-check ok: ${spec.schema} ${path.relative(repoRoot, specPath)}\n`);
