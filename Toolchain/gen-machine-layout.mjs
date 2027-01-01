/**
 * 从 MachineSpec.json 生成机器布局。
 *
 * TypeScript 硬件和 Obr 内核共用 MachineSpec 的物理布局。
 * 运行 `node Toolchain/gen-machine-layout.mjs` 写入生成物；
 * 运行 `node Toolchain/gen-machine-layout.mjs --check` 只比较，不写。
 *
 * 生成物：
 *   ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts
 *   ZerOS-PRO/Kernel/Mm/machine.mr（只读布局，不生成内核算法）
 *   Compiler/ObrCompiler/lib/obr/sys/nas.obr 的 nas-hold 标记块
 *
 * 只使用 Node 自带模块。生成顺序固定，输出可逐字节复现。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(here, "..");
function resolvePaths(root) {
  return {
    spec: path.join(root, "ZerOS-PRO/Hardware/Machine/MachineSpec.json"),
    bringupSpec: path.join(root, "ZerOS-PRO/Hardware/Machine/BringupSpec.json"),
    ts: path.join(root, "ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts"),
    machine: path.join(root, "ZerOS-PRO/Kernel/Mm/machine.mr"),
    nas: path.join(root, "Compiler/ObrCompiler/lib/obr/sys/nas.obr"),
    trapCtl: path.join(root, "ZerOS-PRO/Hardware/Machine/TrapCtl.generated.ts"),
    apBoot: path.join(root, "ZerOS-PRO/Hardware/Machine/ApBoot.generated.ts"),
  };
}


function fail(message) {
  throw new Error(`[machine-layout] ${message}`);
}

function integer(value, field, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) {
    fail(`${field} 必须是 >= ${String(min)} 的整数，当前 ${String(value)}`);
  }
  return value;
}

const trapCtlFieldNames = {
  magic: "Magic",
  version: "Version",
  irqStackTopBits: "IrqStackTopBits",
  timerEntryPc: "TimerEntryPc",
  timerDeadlineNs: "TimerDeadlineNs",
  timerTrapCount: "TimerTrapCount",
  timerPending: "TimerPending",
  timerLost: "TimerLost",
  timerLateMaxNs: "TimerLateMaxNs",
  irqStackHighWater: "IrqStackHighWater",
  safe: "Safe",
  inTrap: "InTrap",
  guestSelfTicks: "GuestSelfTicks",
  reserved: "Reserved",
};

function readBringupSpec(file) {
  const text = fs.readFileSync(file, "utf8");
  let spec;
  try {
    spec = JSON.parse(text);
  } catch (error) {
    fail(`BringupSpec.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    fail("BringupSpec.json 顶层必须是对象");
  }
  if (spec.schema !== "zeros.bringup.spec/1") {
    fail(`BringupSpec schema 应为 zeros.bringup.spec/1，实际 ${String(spec.schema)}`);
  }
  return spec;
}

export function deriveTrapCtl(spec, layout) {
  const tc = spec.trapCtl;
  if (tc === null || typeof tc !== "object" || Array.isArray(tc)) {
    fail("BringupSpec.trapCtl 必须是对象");
  }
  const baseBytes = integer(tc.baseBytes, "trapCtl.baseBytes", 0);
  const bytes = integer(tc.bytes, "trapCtl.bytes", 1);
  const irqStackBytes = integer(tc.irqStackBytes, "trapCtl.irqStackBytes", 1);
  const alignBytes = integer(tc.alignBytes, "trapCtl.alignBytes", 1);
  if (typeof tc.entrySymbol !== "string" || tc.entrySymbol.length === 0) {
    fail("trapCtl.entrySymbol 必须是非空字符串");
  }
  if (bytes !== 256) fail(`trapCtl.bytes 应为 256，实际 ${String(bytes)}`);
  if (irqStackBytes !== 16384) fail(`trapCtl.irqStackBytes 应为 16384，实际 ${String(irqStackBytes)}`);
  if (alignBytes !== 4096) fail(`trapCtl.alignBytes 应为 4096，实际 ${String(alignBytes)}`);
  if (baseBytes % alignBytes !== 0) fail("trapCtl.baseBytes 未按 alignBytes 对齐");
  const totalBytes = bytes + irqStackBytes;
  if (totalBytes !== 16640) fail(`TrapCtl 总大小应为 16640，实际 ${String(totalBytes)}`);
  if (layout.supervisorOriginBits % 8 !== 0) fail("supervisorOriginBits 不是整八位组");
  const slotBytes = (layout.supervisorSlotEndBits - layout.supervisorOriginBits) / 8;
  if (baseBytes + totalBytes > slotBytes) {
    fail(`TrapCtl 越出监督核 slot：${String(baseBytes + totalBytes)} > ${String(slotBytes)}`);
  }
  const fields = tc.fields;
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    fail("trapCtl.fields 必须是对象");
  }
  const expected = Object.keys(trapCtlFieldNames);
  const actual = Object.keys(fields);
  if (actual.length !== expected.length) fail(`trapCtl.fields 数量应为 ${String(expected.length)}，实际 ${String(actual.length)}`);
  const used = new Set();
  for (const key of expected) {
    if (!(key in fields)) fail(`trapCtl.fields 缺少 ${key}`);
    const offset = integer(fields[key], `trapCtl.fields.${key}`, 0);
    if (offset % 8 !== 0) fail(`trapCtl.fields.${key} 未按 8 字节对齐`);
    if (offset + 8 > bytes) fail(`trapCtl.fields.${key} 越出控制区`);
    if (used.has(offset)) fail(`trapCtl.fields.${key} 与其它字段重叠`);
    used.add(offset);
  }
  const absoluteBaseBytes = layout.supervisorOriginBits / 8 + baseBytes;
  if (absoluteBaseBytes < layout.consoleArenaEndBits / 8) fail("TrapCtl 与内核动态区重叠");
  const nasHoldBytes = layout.nasHoldBits / 8;
  if (absoluteBaseBytes + totalBytes > nasHoldBytes) {
    fail("TrapCtl 与 NAS 目录窗重叠");
  }
  const absoluteBaseBits = layout.supervisorOriginBits + baseBytes * 8;
  return {
    schema: spec.schema,
    baseBytes,
    absoluteBaseBytes,
    absoluteBaseBits,
    bytes,
    irqStackBytes,
    totalBytes,
    alignBytes,
    entrySymbol: tc.entrySymbol,
    fields,
  };
}

function renderTrapCtl(layout, hash) {
  const lines = [];
  lines.push("/* 自动生成，不要手改。源：Toolchain/gen-machine-layout.mjs + Hardware/Machine/BringupSpec.json。 */");
  lines.push(`/* bringup spec ${hash} */`);
  lines.push("export namespace ZerOS {");
  lines.push("  export namespace Hardware {");
  lines.push("    export namespace Machine {");
  lines.push("      export const BringupLayout = {");
  lines.push(`        Schema: ${JSON.stringify(layout.schema)},`);
  lines.push(`        TrapCtlBaseBytes: ${String(layout.absoluteBaseBytes)}n,`);
  lines.push(`        TrapCtlBaseBits: ${String(layout.absoluteBaseBits)}n,`);
  lines.push(`        TrapCtlBytes: ${String(layout.bytes)}n,`);
  lines.push(`        IrqStackBytes: ${String(layout.irqStackBytes)}n,`);
  lines.push(`        TrapCtlTotalBytes: ${String(layout.totalBytes)}n,`);
  lines.push(`        TrapCtlAlignBytes: ${String(layout.alignBytes)}n,`);
  lines.push(`        TrapCtlEntrySymbol: ${JSON.stringify(layout.entrySymbol)},`);
  lines.push("        TrapCtlFieldBytes: {");
  for (const [key, name] of Object.entries(trapCtlFieldNames)) {
    lines.push(`          ${name}: ${String(layout.fields[key])}n,`);
  }
  lines.push("        } as const,");
  lines.push("        TrapCtlFieldBits: {");
  for (const [key, name] of Object.entries(trapCtlFieldNames)) {
    lines.push(`          ${name}: ${String(layout.fields[key] * 8)}n,`);
  }
  lines.push("        } as const,");
  lines.push("      } as const;");
  lines.push("    }");
  lines.push("  }");
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

export function deriveApBoot(spec, layout) {
  const boot = spec.apBoot;
  if (boot === null || typeof boot !== "object" || Array.isArray(boot)) {
    fail("BringupSpec.apBoot 必须是对象");
  }
  const probeCore = integer(boot.probeCore, "apBoot.probeCore", 0);
  if (probeCore !== 3) fail(`本切片只允许 probeCore=3，实际 ${String(probeCore)}`);
  const record = boot.record;
  const kcpu = boot.kcpu;
  if (record === null || typeof record !== "object" || Array.isArray(record)) fail("apBoot.record 必须是对象");
  if (kcpu === null || typeof kcpu !== "object" || Array.isArray(kcpu)) fail("apBoot.kcpu 必须是对象");

  const supervisorOriginBytes = layout.supervisorOriginBits / 8;
  const windowLimitBytes = layout.windowLimitBits / 8;
  const nasHoldBytes = layout.nasHoldBits / 8;
  const supervisorSlotEndBytes = layout.supervisorSlotEndBits / 8;
  const dataFloorBits = layout.dataFloorBits;
  const slotBits = layout.slotBits;

  const recordBaseBytes = supervisorOriginBytes + integer(record.baseBytes, "apBoot.record.baseBytes", 0);
  const recordBytes = integer(record.bytes, "apBoot.record.bytes", 1);
  const recordAlignBytes = integer(record.alignBytes, "apBoot.record.alignBytes", 1);
  const maxAps = integer(record.maxAps, "apBoot.record.maxAps", 1);
  if (recordBytes !== 256) fail(`apBoot.record.bytes 应为 256，实际 ${String(recordBytes)}`);
  if (recordAlignBytes !== 64) fail(`apBoot.record.alignBytes 应为 64，实际 ${String(recordAlignBytes)}`);
  if (maxAps !== 1) fail(`本切片 apBoot.record.maxAps 应为 1，实际 ${String(maxAps)}`);
  if (recordBaseBytes % recordAlignBytes !== 0) fail("apBoot.record.baseBytes 未按 64 B 对齐");
  if (recordBaseBytes < windowLimitBytes || recordBaseBytes < supervisorOriginBytes + spec.trapCtl.baseBytes
    + spec.trapCtl.bytes + spec.trapCtl.irqStackBytes) fail("apBoot.record 与监督数据或 TrapCtl 重叠");
  if (recordBaseBytes + recordBytes > nasHoldBytes) fail("apBoot.record 越过 NAS hold");

  const kcpuBaseBytes = supervisorOriginBytes + integer(kcpu.baseBytes, "apBoot.kcpu.baseBytes", 0);
  const controlBytes = integer(kcpu.controlBytes, "apBoot.kcpu.controlBytes", 1);
  const bootStackBytes = integer(kcpu.bootStackBytes, "apBoot.kcpu.bootStackBytes", 1);
  const emergencyStackBytes = integer(kcpu.emergencyStackBytes, "apBoot.kcpu.emergencyStackBytes", 1);
  const irqStackBytes = integer(kcpu.irqStackBytes, "apBoot.kcpu.irqStackBytes", 1);
  const idleStackBytes = integer(kcpu.idleStackBytes, "apBoot.kcpu.idleStackBytes", 1);
  const kcpuAlignBytes = integer(kcpu.alignBytes, "apBoot.kcpu.alignBytes", 1);
  const kcpuMaxAps = integer(kcpu.maxAps, "apBoot.kcpu.maxAps", 1);
  const ackOffsetBytes = integer(kcpu.ackOffsetBytes, "apBoot.kcpu.ackOffsetBytes", 0);
  const nonceOffsetBytes = integer(kcpu.nonceOffsetBytes, "apBoot.kcpu.nonceOffsetBytes", 0);
  const bootStackTopOffsetBytes = integer(kcpu.bootStackTopOffsetBytes, "apBoot.kcpu.bootStackTopOffsetBytes", 0);
  const irqStackTopOffsetBytes = integer(kcpu.irqStackTopOffsetBytes, "apBoot.kcpu.irqStackTopOffsetBytes", 0);
  const deadlineMs = integer(boot.deadlineMs, "apBoot.deadlineMs", 1);
  const kcpuTotalBytes = controlBytes + bootStackBytes + emergencyStackBytes + irqStackBytes + idleStackBytes;

  if (controlBytes !== 32768) fail(`apBoot.kcpu.controlBytes 应为 32768，实际 ${String(controlBytes)}`);
  if (bootStackBytes !== 16384 || emergencyStackBytes !== 16384 || irqStackBytes !== 16384 || idleStackBytes !== 16384) {
    fail("apBoot.kcpu 四个栈各应为 16384 B");
  }
  if (kcpuTotalBytes !== 98304) fail(`apBoot.kcpu 总大小应为 98304，实际 ${String(kcpuTotalBytes)}`);
  if (kcpuAlignBytes !== 4096) fail(`apBoot.kcpu.alignBytes 应为 4096，实际 ${String(kcpuAlignBytes)}`);
  if (kcpuMaxAps !== 1) fail(`本切片 apBoot.kcpu.maxAps 应为 1，实际 ${String(kcpuMaxAps)}`);
  if (kcpuBaseBytes % kcpuAlignBytes !== 0) fail("apBoot.kcpu.baseBytes 未按 4 KiB 对齐");
  if (kcpuBaseBytes < recordBaseBytes + recordBytes) fail("apBoot.kcpu 与 record 重叠");
  if (kcpuBaseBytes + kcpuTotalBytes > nasHoldBytes) fail("apBoot.kcpu 越过 NAS hold");
  if (kcpuBaseBytes <= supervisorOriginBytes) fail("apBoot.kcpu 不在监督 slot");
  if (ackOffsetBytes !== 256) fail(`apBoot.kcpu.ackOffsetBytes 应为 256，实际 ${String(ackOffsetBytes)}`);
  if (nonceOffsetBytes !== 120) fail(`apBoot.kcpu.nonceOffsetBytes 应为 120，实际 ${String(nonceOffsetBytes)}`);
  if (bootStackTopOffsetBytes !== 49152) fail(`apBoot.kcpu.bootStackTopOffsetBytes 应为 49152，实际 ${String(bootStackTopOffsetBytes)}`);
  if (irqStackTopOffsetBytes !== 81920) fail(`apBoot.kcpu.irqStackTopOffsetBytes 应为 81920，实际 ${String(irqStackTopOffsetBytes)}`);
  if (deadlineMs !== 5000) fail(`apBoot.deadlineMs 应为 5000，实际 ${String(deadlineMs)}`);

  const apSlotStartBytes = (dataFloorBits + probeCore * slotBits) / 8;
  const apSlotEndBytes = (dataFloorBits + (probeCore + 1) * slotBits) / 8;
  if (!Number.isSafeInteger(apSlotStartBytes) || !Number.isSafeInteger(apSlotEndBytes)) fail("AP slot 地址不是整数");
  if (kcpuBaseBytes + kcpuTotalBytes > apSlotStartBytes) fail("KCPU 必须位于 AP slot 之前");
  const startupWindowBaseBytes = kcpuBaseBytes;
  const startupWindowEndBytes = apSlotEndBytes;
  const startupWindowBytes = startupWindowEndBytes - startupWindowBaseBytes;
  if (startupWindowBytes <= 0) fail("startup window 为空");
  if (startupWindowBytes * 8 > 0x7fffffff) fail("startup window 超过 host span 限制");

  if (ackOffsetBytes + 8 > controlBytes || nonceOffsetBytes + 8 > controlBytes
    || bootStackTopOffsetBytes !== controlBytes + bootStackBytes
    || irqStackTopOffsetBytes !== bootStackTopOffsetBytes + emergencyStackBytes + irqStackBytes
    || kcpuBaseBytes + irqStackTopOffsetBytes + idleStackBytes > startupWindowEndBytes) {
    fail("AP 控制字或启动栈超出启动窗口");
  }

  return {
    schema: spec.schema,
    probeCore,
    recordBaseBytes,
    recordBaseBits: recordBaseBytes * 8,
    recordBytes,
    recordAlignBytes,
    maxAps,
    kcpuBaseBytes,
    kcpuBaseBits: kcpuBaseBytes * 8,
    controlBytes,
    bootStackBytes,
    emergencyStackBytes,
    irqStackBytes,
    idleStackBytes,
    kcpuTotalBytes,
    kcpuTotalBits: kcpuTotalBytes * 8,
    kcpuAlignBytes,
    kcpuMaxAps,
    ackOffsetBytes,
    ackOffsetBits: ackOffsetBytes * 8,
    nonceOffsetBytes,
    nonceOffsetBits: nonceOffsetBytes * 8,
    bootStackTopOffsetBytes,
    bootStackTopBits: kcpuBaseBytes * 8 + bootStackTopOffsetBytes * 8,
    irqStackTopOffsetBytes,
    irqStackTopBits: kcpuBaseBytes * 8 + irqStackTopOffsetBytes * 8,
    deadlineMs,
    startupWindowBaseBytes,
    startupWindowBaseBits: startupWindowBaseBytes * 8,
    startupWindowEndBytes,
    startupWindowEndBits: startupWindowEndBytes * 8,
    startupWindowBytes,
    startupWindowBits: startupWindowBytes * 8,
    apSlotStartBytes,
    apSlotEndBytes,
    nasHoldBytes,
    supervisorSlotEndBytes,
  };
}

function renderApBoot(layout, hash) {
  const lines = [];
  lines.push("/* 自动生成，不要手改。源：Toolchain/gen-machine-layout.mjs + Hardware/Machine/BringupSpec.json */");
  lines.push(`/* bringup spec ${hash} */`);
  lines.push("export namespace ZerOS {");
  lines.push("  export namespace Hardware {");
  lines.push("    export namespace Machine {");
  lines.push("      export const ApBootLayout = {");
  lines.push(`        Schema: ${JSON.stringify(layout.schema)},`);
  lines.push(`        ProbeCore: ${String(layout.probeCore)}n,`);
  lines.push(`        RecordBaseBytes: ${String(layout.recordBaseBytes)}n,`);
  lines.push(`        RecordBaseBits: ${String(layout.recordBaseBits)}n,`);
  lines.push(`        RecordBytes: ${String(layout.recordBytes)}n,`);
  lines.push(`        RecordAlignBytes: ${String(layout.recordAlignBytes)}n,`);
  lines.push(`        MaxAps: ${String(layout.maxAps)}n,`);
  lines.push(`        KcpuBaseBytes: ${String(layout.kcpuBaseBytes)}n,`);
  lines.push(`        KcpuBaseBits: ${String(layout.kcpuBaseBits)}n,`);
  lines.push(`        KcpuControlBytes: ${String(layout.controlBytes)}n,`);
  lines.push(`        KcpuBootStackBytes: ${String(layout.bootStackBytes)}n,`);
  lines.push(`        KcpuEmergencyStackBytes: ${String(layout.emergencyStackBytes)}n,`);
  lines.push(`        KcpuIrqStackBytes: ${String(layout.irqStackBytes)}n,`);
  lines.push(`        KcpuIdleStackBytes: ${String(layout.idleStackBytes)}n,`);
  lines.push(`        KcpuTotalBytes: ${String(layout.kcpuTotalBytes)}n,`);
  lines.push(`        KcpuTotalBits: ${String(layout.kcpuTotalBits)}n,`);
  lines.push(`        KcpuAlignBytes: ${String(layout.kcpuAlignBytes)}n,`);
  lines.push(`        KcpuMaxAps: ${String(layout.kcpuMaxAps)}n,`);
  lines.push(`        KcpuAckOffsetBytes: ${String(layout.ackOffsetBytes)}n,`);
  lines.push(`        KcpuAckOffsetBits: ${String(layout.ackOffsetBits)}n,`);
  lines.push(`        KcpuNonceOffsetBytes: ${String(layout.nonceOffsetBytes)}n,`);
  lines.push(`        KcpuNonceOffsetBits: ${String(layout.nonceOffsetBits)}n,`);
  lines.push(`        BootStackTopOffsetBytes: ${String(layout.bootStackTopOffsetBytes)}n,`);
  lines.push(`        BootStackTopBits: ${String(layout.bootStackTopBits)}n,`);
  lines.push(`        IrqStackTopOffsetBytes: ${String(layout.irqStackTopOffsetBytes)}n,`);
  lines.push(`        IrqStackTopBits: ${String(layout.irqStackTopBits)}n,`);
  lines.push(`        DeadlineMs: ${String(layout.deadlineMs)}n,`);
  lines.push(`        StartupWindowBaseBytes: ${String(layout.startupWindowBaseBytes)}n,`);
  lines.push(`        StartupWindowBaseBits: ${String(layout.startupWindowBaseBits)}n,`);
  lines.push(`        StartupWindowEndBytes: ${String(layout.startupWindowEndBytes)}n,`);
  lines.push(`        StartupWindowEndBits: ${String(layout.startupWindowEndBits)}n,`);
  lines.push(`        StartupWindowBytes: ${String(layout.startupWindowBytes)}n,`);
  lines.push(`        StartupWindowBits: ${String(layout.startupWindowBits)}n,`);
  lines.push("      } as const;");
  lines.push("    }");
  lines.push("  }");
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

function readSpec(file) {
  const text = fs.readFileSync(file, "utf8");
  let spec;
  try {
    spec = JSON.parse(text);
  } catch (error) {
    fail(`MachineSpec.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) {
    fail("MachineSpec.json 顶层必须是对象");
  }
  return spec;
}

export function derive(spec) {
  /* 地址线的单位必须写出来：bit 与 byte 差 8 倍容量，不能靠字段名猜。 */
  const addressUnit = spec.addressUnit ?? "bit";
  if (addressUnit !== "bit") {
    fail(`addressUnit 当前只接受 "bit"，实际 ${JSON.stringify(addressUnit)}`);
  }
  const addressBits = integer(spec.addressBits, "addressBits", 1);
  const coreCount = integer(spec.coreCount, "coreCount", 1);
  const residentCore = integer(spec.residentCore, "residentCore", 0);
  const sandboxCore = integer(spec.sandboxCore, "sandboxCore", 0);
  const loaderCore = integer(spec.loaderCore, "loaderCore", 0);
  const dataFloorBits = integer(spec.dataFloorBits, "dataFloorBits", 1);
  const slotBits = integer(spec.slotBits, "slotBits", 1);
  if (dataFloorBits % 8 !== 0 || slotBits % 8 !== 0) fail("核心槽起点和跨度必须按整字节对齐");
  const officialSlotCount = integer(spec.officialSlotCount, "officialSlotCount", 1);
  const userCores = Array.isArray(spec.userCores) ? spec.userCores.map((item, index) => integer(item, `userCores[${String(index)}]`, 0)) : [];
  if (userCores.length < 1) fail("userCores 不能为空");
  if (residentCore >= coreCount) fail("residentCore 越出 coreCount");
  if (sandboxCore >= coreCount) fail("sandboxCore 越出 coreCount");
  if (loaderCore >= coreCount) fail("loaderCore 越出 coreCount");
  for (const core of userCores) {
    if (core >= coreCount) fail(`userCores 里的 ${String(core)} 越出 coreCount`);
  }
  const userCoreMask = userCores.reduce((mask, core) => mask + 2 ** core, 0);
  if (!Number.isSafeInteger(userCoreMask)) fail("userCores 掩码超出安全整数");

  const ram = spec.ram ?? {};
  const unitCount = integer(ram.unitCount, "ram.unitCount", 1);
  const unitSizeBytes = integer(ram.unitSizeBytes, "ram.unitSizeBytes", 1);
  const deepDimension = integer(ram.deepDimension, "ram.deepDimension", 1);
  const shallowPolicy = typeof ram.shallowPolicy === "string" ? ram.shallowPolicy : "per-unit";
  const bitsPerByte = 8;
  const ramBits = unitCount * unitSizeBytes * bitsPerByte;
  const lineBits = 2 ** addressBits;
  const ramBytes = ramBits / bitsPerByte;
  const lineBytes = lineBits / bitsPerByte;
  if (!Number.isSafeInteger(ramBits)) fail("ramBits 超出 Number.MAX_SAFE_INTEGER");
  if (!Number.isSafeInteger(lineBits)) fail("lineBits 超出 Number.MAX_SAFE_INTEGER；先把 addressBits 收进 53 位");
  if (ramBits > lineBits) fail(`RAM ${String(ramBits)} 位超过地址线 ${String(lineBits)} 位`);
  if (ramBytes > lineBytes) fail(`RAM ${String(ramBytes)} 字节超过地址线容量 ${String(lineBytes)} 字节`);

  let shallowDimension;
  if (shallowPolicy === "per-unit") {
    shallowDimension = unitCount;
  } else if (shallowPolicy === "max-block") {
    shallowDimension = Math.max(1, Math.ceil(ramBits / 4294967295));
  } else {
    fail(`未知 ram.shallowPolicy=${shallowPolicy}`);
  }
  const maxBlockBits = Math.ceil(ramBits / shallowDimension);
  if (maxBlockBits > 4294967295) {
    fail(`浅切块长 ${String(maxBlockBits)} 位超过 Uint32；提高 ShallowDimension 或把块标定改小一点`);
  }

  if (Object.hasOwn(spec, "compat") || Object.hasOwn(spec, "compiler") || Object.hasOwn(spec.vm ?? {}, "brkBaseBytes")) {
    fail("retired machine layout field");
  }

  const mapArenaOriginBits = dataFloorBits + coreCount * slotBits;
  const coreWindowEndBits = mapArenaOriginBits;
  const supervisorOriginBits = dataFloorBits + residentCore * slotBits;
  const supervisorSlotEndBits = supervisorOriginBits + slotBits;

  const kernel = spec.kernel ?? {};
  const imageStageOctets = integer(kernel.imageStageOctets, "kernel.imageStageOctets", 1);
  const imageBudgetOctets = integer(kernel.imageBudgetOctets, "kernel.imageBudgetOctets", 1);
  const userStackStrideBytes = integer(spec.window?.userStackBytes, "window.userStackBytes", 1);
  const windowOriginBits = supervisorOriginBits;
  const align8 = (value) => (value % 8 === 0 ? value : value + (8 - (value % 8)));
  const imageStageBits = imageStageOctets * bitsPerByte;
  const imageStageScratchBits = 32768;

  const taskCount = integer(kernel.taskCount, "kernel.taskCount", 1);
  const procLimit = integer(kernel.procLimit, "kernel.procLimit", 1);
  const threadLimit = integer(kernel.threadLimit, "kernel.threadLimit", 1);
  if (threadLimit < procLimit) fail("kernel.threadLimit 不得小于 kernel.procLimit");
  const taskWords = integer(kernel.taskWords, "kernel.taskWords", 1);
  const slotCount = integer(kernel.slotCount, "kernel.slotCount", 1);
  const inodeCount = integer(kernel.inodeCount, "kernel.inodeCount", 1);
  const dentryCount = integer(kernel.dentryCount, "kernel.dentryCount", 1);
  const fileCount = integer(kernel.fileCount, "kernel.fileCount", 1);
  const deviceCount = integer(kernel.deviceCount, "kernel.deviceCount", 1);
  const ringRoomBytes = integer(kernel.ringRoomBytes, "kernel.ringRoomBytes", 1);
  const pathDepth = integer(kernel.pathDepth, "kernel.pathDepth", 1);
  const scratchBytes = integer(kernel.scratchBytes, "kernel.scratchBytes", 1);
  const nasHoldOctets = integer(kernel.nasHoldOctets, "kernel.nasHoldOctets", 1);
  const loaderCacheSlots = integer(kernel.loaderCacheSlots, "kernel.loaderCacheSlots", 1);
  const loaderCacheSlotOctets = integer(kernel.loaderCacheSlotOctets, "kernel.loaderCacheSlotOctets", 1);
  const loaderCachePathOctets = integer(kernel.loaderCachePathOctets, "kernel.loaderCachePathOctets", 1);
  const tableOffsetBits = integer(kernel.tableOffsetBits, "kernel.tableOffsetBits", 0);
  const inodeStrideBits = integer(kernel.inodeStrideBits, "kernel.inodeStrideBits", 1);
  const dentryStrideBits = integer(kernel.dentryStrideBits, "kernel.dentryStrideBits", 1);
  const nameStrideBits = integer(kernel.nameStrideBits, "kernel.nameStrideBits", 1);
  const fileStrideBits = integer(kernel.fileStrideBits, "kernel.fileStrideBits", 1);
  const ofdCount = integer(kernel.ofdCount, "kernel.ofdCount", 1);
  const ofdStrideBits = integer(kernel.ofdStrideBits, "kernel.ofdStrideBits", 1);
  const ofdBitsWords = Math.ceil(ofdCount / 32);
  const devStrideBits = integer(kernel.devStrideBits, "kernel.devStrideBits", 1);
  const bucketCount = integer(kernel.bucketCount, "kernel.bucketCount", 1);

  const taskStrideBits = taskWords * 64;
  const taskTableOriginBits = supervisorOriginBits + tableOffsetBits;
  const taskTableEndBits = taskTableOriginBits + taskCount * taskStrideBits;
  const vfsBaseBits = taskTableEndBits;
  const inodeTableBits = inodeCount * inodeStrideBits;
  const dentryBaseBits = vfsBaseBits + inodeTableBits;
  const dentryTableBits = dentryCount * dentryStrideBits;
  const nameBaseBits = dentryBaseBits + dentryTableBits;
  const nameTableBits = dentryCount * nameStrideBits;
  const fileBaseBits = nameBaseBits + nameTableBits;
  const fileTableBits = fileCount * fileStrideBits;
  const ofdBaseBits = fileBaseBits + fileTableBits;
  const ofdTableBits = ofdCount * ofdStrideBits;
  const ofdBits = ofdBitsWords * 32;
  const scratchBaseBits = ofdBaseBits + ofdTableBits + ofdBits;
  const scratchBits = 64 + scratchBytes * bitsPerByte;
  const stackAtBits = scratchBaseBits + scratchBits;
  /* 管道槽表和每条管道的字节环改由内核堆按需倍增；监督核槽不再预留
     固定管道表或固定管道数据区。设备环仍使用 ringRoomBytes。 */
  const devBaseBits = stackAtBits + pathDepth * 64;
  const devRingBaseBits = devBaseBits + deviceCount * devStrideBits;
  const ringEndBits = devRingBaseBits + deviceCount * 2 * ringRoomBytes * bitsPerByte;
  const hashHeadBits = ringEndBits;
  const hashLinkBits = hashHeadBits + bucketCount * 64;
  const vfsEndBits = hashLinkBits + dentryCount * 64;
  /* 控制台槽表和每槽屏幕区都放在 VFS 之后的连续空闲区里动态分配。
     内核动态区接在 VFS 与 inode 索引之后，按实际字节容量保留；
     不再生成固定列数、行数、输出环、回滚行数或每槽固定的几何布局。 */
  const consoleSpec = spec.console ?? {};
  const consoleCellBits = integer(consoleSpec.cellBits, "console.cellBits", 1);
  const consoleAttrBits = integer(consoleSpec.attrBits, "console.attrBits", 1);
  const consoleRowHeaderBits = integer(consoleSpec.rowHeaderBits, "console.rowHeaderBits", 1);
  const consoleHeaderBits = integer(consoleSpec.headerBits, "console.headerBits", 1);
  if (consoleRowHeaderBits % 64 !== 0 || consoleHeaderBits % 64 !== 0) {
    fail("控制台行头和槽头必须按 64 位对齐");
  }
  const consoleArenaOriginBits = vfsEndBits + inodeCount * 64;
  const consoleArenaBits = integer(kernel.arenaBytes, "kernel.arenaBytes", 1) * bitsPerByte;
  const consoleArenaEndBits = consoleArenaOriginBits + consoleArenaBits;
  const windowLimitBits = consoleArenaEndBits;
  const supervisorSpanBits = windowLimitBits - windowOriginBits;
  if (supervisorSpanBits <= 0 || supervisorSpanBits >= slotBits) fail("监督数据越出核心槽");
  const supervisorTailBits = slotBits - supervisorSpanBits;
  if (consoleArenaOriginBits % 64 !== 0 || consoleArenaEndBits % 64 !== 0) {
    fail("控制台动态区未按 64 位对齐");
  }
  if (consoleArenaEndBits <= consoleArenaOriginBits) {
    fail("控制台动态区空间为空");
  }
  if (consoleArenaOriginBits < vfsEndBits) {
    fail("控制台动态区压到 VFS 终点之前");
  }
  if (consoleArenaOriginBits + consoleHeaderBits * 2 > consoleArenaEndBits) {
    fail("控制台动态区放不下槽头");
  }

  const vmSpec = spec.vm ?? {};
  const vmPageBytes = integer(vmSpec.pageBytes, "vm.pageBytes", 1);
  const vmUserBaseBytes = integer(vmSpec.userBaseBytes, "vm.userBaseBytes", 0);
  if ((BigInt(vmPageBytes) & (BigInt(vmPageBytes) - 1n)) !== 0n || vmPageBytes < 256 || vmPageBytes > ramBytes) {
    fail("vm.pageBytes 必须是至少 256 的二次幂");
  }
  if (vmUserBaseBytes % vmPageBytes !== 0) fail("vm 用户窗口基址必须按页对齐");
  const task = spec.taskWindow ?? {};
  const taskEntryOffsetBytes = integer(task.entryOffsetBytes, "taskWindow.entryOffsetBytes", 1);
  const taskEntryLimitBytes = integer(task.entryLimitBytes, "taskWindow.entryLimitBytes", 1);
  const taskImageOffsetBytes = integer(task.imageOffsetBytes, "taskWindow.imageOffsetBytes", 1);
  const taskWindowQuantumBytes = integer(task.quantumBytes, "taskWindow.quantumBytes", 1);
  if (taskEntryOffsetBytes % 8 || taskEntryLimitBytes % 8 || taskImageOffsetBytes % vmPageBytes
    || taskWindowQuantumBytes % vmPageBytes || taskEntryOffsetBytes > taskEntryLimitBytes - 64
    || taskEntryLimitBytes >= taskImageOffsetBytes || taskImageOffsetBytes >= taskWindowQuantumBytes) {
    fail("taskWindow: invalid alignment or overlapping entry, Wire and image ranges");
  }
  const font = spec.font ?? {};
  const fontFileOctetsMax = integer(font.fileOctetsMax, "font.fileOctetsMax", 1);
  const pool = spec.pool ?? {};
  const mapReserveOctets = integer(pool.mapReserveOctets, "pool.mapReserveOctets", 1);
  const largeRegionOctets = integer(pool.largeRegionOctets, "pool.largeRegionOctets", 1);
  const mapArenaEndBits = mapArenaOriginBits + mapReserveOctets * bitsPerByte;
  const taskPoolOriginBits = mapArenaEndBits;
  const taskPoolLimitBits = ramBits;
  const taskPoolBits = taskPoolLimitBits - taskPoolOriginBits;
  /* 用户映像暂存独占任务池起始的映像预算和 loader 名字暂存，
     任务池分配从其后开始，避免大映像覆盖 NAS 目录窗或终端区。 */
  const imageStageOriginBits = align8(taskPoolOriginBits);
  const loaderCacheOriginBits = imageStageOriginBits + imageStageBits + imageStageScratchBits;
  const loaderCacheImageBits = loaderCacheSlotOctets * bitsPerByte;
  const loaderCacheMetaBits = 512 + loaderCachePathOctets * bitsPerByte;
  const loaderCacheHeaderBits = loaderCacheSlots * loaderCacheMetaBits;
  const loaderCacheBits = loaderCacheHeaderBits + loaderCacheSlots * loaderCacheImageBits;
  if (loaderCacheMetaBits % 64 !== 0) {
    fail("装入缓存元数据未按 64 位对齐");
  }
  if (!Number.isSafeInteger(loaderCacheBits) || loaderCacheBits <= 0) {
    fail("装入缓存总位数超出安全整数或为空");
  }
  if (loaderCacheOriginBits % 8 !== 0) {
    fail("装入缓存起点未按八位对齐");
  }
  const taskPoolUsableOriginBits = align8(loaderCacheOriginBits + loaderCacheBits);
  const largeRegionBits = largeRegionOctets * bitsPerByte;
  if (mapArenaEndBits - mapArenaOriginBits < fontFileOctetsMax * bitsPerByte) {
    fail("映射区放不下 FontFileOctetsMax");
  }
  if (taskPoolOriginBits >= taskPoolLimitBits) {
    fail("任务池起点越出 RAM");
  }
  if (taskPoolBits < largeRegionBits) {
    fail("任务池放不下一个 large region");
  }
  if (imageBudgetOctets < 67108864) {
    fail("有效映像预算小于 64 MiB 矩阵上限");
  }
  if (imageStageOctets < imageBudgetOctets) {
    fail("映像暂存小于有效映像预算");
  }
  if (loaderCachePathOctets < 1 || loaderCachePathOctets > 65536) {
    fail("装入缓存路径上限超出范围");
  }
  if (imageStageOriginBits % 8 !== 0) fail("映像暂存起点未按八位对齐");
  if (imageStageOriginBits < mapArenaEndBits) {
    fail("映像暂存落进映射区或核心槽");
  }
  if (loaderCacheOriginBits < imageStageOriginBits + imageStageBits) {
    fail("装入缓存与映像暂存重叠");
  }
  const taskWindowCapacity = Math.floor((taskPoolLimitBits - taskPoolUsableOriginBits) / bitsPerByte / taskWindowQuantumBytes);
  if (taskPoolUsableOriginBits % 64 !== 0 || taskWindowCapacity < 1) {
    fail("任务池起点未按字对齐或暂存与缓存后无完整任务窗口");
  }

  const nasHoldBits = supervisorSlotEndBits - nasHoldOctets * bitsPerByte;
  if ((slotBits - supervisorSpanBits) % bitsPerByte !== 0) fail("槽尾不是整八位组");
  if (nasHoldBits < windowLimitBits || nasHoldBits + nasHoldOctets * bitsPerByte > supervisorSlotEndBits) {
    fail("NAS 目录窗不在监督核槽尾");
  }

  return {
    addressUnit, addressBits, coreCount, residentCore, sandboxCore, loaderCore, userCoreMask, userCores,
    dataFloorBits, slotBits, officialSlotCount,
    vmPageBytes, vmUserBaseBytes,
    unitCount, unitSizeBytes, bitsPerByte, ramBits, lineBits, ramBytes, lineBytes, shallowDimension, deepDimension,
    mapArenaOriginBits,
    coreWindowEndBits, supervisorOriginBits, supervisorSlotEndBits,
    taskEntryOffsetBytes, taskEntryLimitBytes, taskImageOffsetBytes, taskWindowQuantumBytes, taskWindowCapacity,
    userStackStrideBytes,
    imageStageOctets, imageBudgetOctets, imageStageBits, imageStageOriginBits, imageStageScratchBits,
    loaderCacheSlots, loaderCacheSlotOctets, loaderCachePathOctets,
    loaderCacheImageBits, loaderCacheMetaBits, loaderCacheHeaderBits, loaderCacheOriginBits, loaderCacheBits,
    windowOriginBits, windowLimitBits, supervisorSpanBits, supervisorTailBits,
    taskCount, procLimit, threadLimit, taskWords, slotCount, taskStrideBits, taskTableOriginBits, taskTableEndBits,
    inodeCount, dentryCount, fileCount, deviceCount, ringRoomBytes,
    pathDepth, scratchBytes, nasHoldOctets,
    tableOffsetBits, inodeStrideBits, dentryStrideBits, nameStrideBits,
    fileStrideBits, ofdCount, ofdStrideBits, ofdBitsWords,
    devStrideBits, bucketCount,
    vfsBaseBits, inodeTableBits, dentryBaseBits, dentryTableBits, nameBaseBits, nameTableBits,
    fileBaseBits, fileTableBits, ofdBaseBits, ofdTableBits, ofdBits, scratchBaseBits, scratchBits, stackAtBits,
    devBaseBits,
    devRingBaseBits, ringEndBits, hashHeadBits, hashLinkBits, vfsEndBits,
    consoleCellBits, consoleAttrBits, consoleRowHeaderBits, consoleHeaderBits,
    consoleArenaOriginBits, consoleArenaBits, consoleArenaEndBits,
    fontFileOctetsMax, nasHoldBits,
    mapReserveOctets, largeRegionOctets,
    mapArenaEndBits, taskPoolOriginBits, taskPoolUsableOriginBits, taskPoolLimitBits, taskPoolBits,
    largeRegionBits,
    fontBaseBits: supervisorOriginBits + 20480,
  };
}

function nlOf(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function patchBlock(text, begin, end, bodyLines, file) {
  const b = text.indexOf(begin);
  if (b < 0) fail(`${file} 缺标记 ${begin}`);
  const e = text.indexOf(end, b + begin.length);
  if (e < 0) fail(`${file} 缺标记 ${end}`);
  const nl = nlOf(text);
  const afterBegin = text.indexOf(nl, b + begin.length);
  if (afterBegin < 0) fail(`${file} 标记 ${begin} 后没有换行`);
  const beforeEnd = text.lastIndexOf(nl, e);
  if (beforeEnd < afterBegin) fail(`${file} 标记之间没有内容`);
  const body = bodyLines.join(nl);
  return text.slice(0, afterBegin + nl.length) + body + text.slice(beforeEnd);
}

function renderTs(layout, hash) {
  const lines = [];
  const push = (...items) => lines.push(...items);
  push(
    "/**",
    " * @module ZerOS.Hardware.Machine.Layout",
    " * @description 由 MachineSpec.json 生成的机器布局。不要手改。",
    " *",
    " * ---------------------------------------------------------------------------",
    " * 文件职责",
    " * ---------------------------------------------------------------------------",
    " * 只承载从 MachineSpec.json 派生的地址、容量、核槽、任务窗口和内核表尺寸。",
    " * 改内存/核槽/布局时改 MachineSpec.json，再跑 Toolchain/gen-machine-layout.mjs。",
    " *",
    " * ---------------------------------------------------------------------------",
    " * 代码组织（严格优先级，自上而下，禁止打乱）",
    " * ---------------------------------------------------------------------------",
    " *   1. 身份与地址",
    " *   2. 内存与映射区",
    " *   3. 监督数据与任务窗口",
    " *   4. 内核表与终端",
    " *   5. 任务窗口",
    " */",
    "",
    `// @generated by Toolchain/gen-machine-layout.mjs; spec hash ${hash}.`,
    "",
    "export namespace ZerOS {",
    "  export namespace Hardware {",
    "    export namespace Machine {",
    `      export const SpecHash = "${hash}";`,
    `      export const AddressUnit = "${layout.addressUnit}";`,
    `      export const AddressBits = ${String(layout.addressBits)};`,
    `      export const LineBits = ${String(layout.lineBits)};`,
    `      export const LineBytes = ${String(layout.lineBytes)};`,
    `      export const RamBytes = ${String(layout.ramBytes)};`,
    `      export const CoreCount = ${String(layout.coreCount)};`,
    `      export const ResidentCore = ${String(layout.residentCore)};`,
    `      export const SandboxCore = ${String(layout.sandboxCore)};`,
    `      export const LoaderCore = ${String(layout.loaderCore)};`,
    `      export const UserCores: readonly number[] = [${layout.userCores.join(", ")}];`,
    `      export const DataFloorBits = ${String(layout.dataFloorBits)};`,
    `      export const SlotBits = ${String(layout.slotBits)};`,
    `      export const OfficialSlotCount = ${String(layout.officialSlotCount)};`,
    `      export const UnitCount = ${String(layout.unitCount)};`,
    `      export const UnitSizeBytes = ${String(layout.unitSizeBytes)};`,
    `      export const BitsPerByte = ${String(layout.bitsPerByte)};`,
    `      export const RamBits = ${String(layout.ramBits)};`,
    `      export const ShallowDimension = ${String(layout.shallowDimension)};`,
    `      export const DeepDimension = ${String(layout.deepDimension)};`,
    `      export const MapArenaOriginBits = ${String(layout.mapArenaOriginBits)};`,
    `      export const MapArenaEndBits = ${String(layout.mapArenaEndBits)};`,
    `      export const MapReserveOctets = ${String(layout.mapReserveOctets)};`,
    `      export const TaskPoolOriginBits = ${String(layout.taskPoolOriginBits)};`,
    `      export const TaskPoolUsableOriginBits = ${String(layout.taskPoolUsableOriginBits)};`,
    `      export const TaskPoolLimitBits = ${String(layout.taskPoolLimitBits)};`,
    `      export const TaskPoolBits = ${String(layout.taskPoolBits)};`,
    `      export const LargeRegionOctets = ${String(layout.largeRegionOctets)};`,
    `      export const LargeRegionBits = ${String(layout.largeRegionBits)};`,
    `      export const CoreWindowEndBits = ${String(layout.coreWindowEndBits)};`,
    `      export const SupervisorOriginBits = ${String(layout.supervisorOriginBits)};`,
    `      export const SupervisorSlotEndBits = ${String(layout.supervisorSlotEndBits)};`,
    `      export const TaskEntryOffsetBytes = ${String(layout.taskEntryOffsetBytes)};`,
    `      export const TaskEntryLimitBytes = ${String(layout.taskEntryLimitBytes)};`,
    `      export const TaskImageOffsetBytes = ${String(layout.taskImageOffsetBytes)};`,
    `      export const TaskWindowQuantumBytes = ${String(layout.taskWindowQuantumBytes)};`,
    `      export const TaskWindowCapacity = ${String(layout.taskWindowCapacity)};`,
    `      export const VmPageBytes = ${String(layout.vmPageBytes)};`,
    `      export const WindowOriginBits = ${String(layout.windowOriginBits)};`,
    `      export const WindowLimitBits = ${String(layout.windowLimitBits)};`,
    `      export const SupervisorSpanBits = ${String(layout.supervisorSpanBits)};`,
    `      export const SupervisorTailBits = ${String(layout.supervisorTailBits)};`,
    `      export const ImageStageOctets = ${String(layout.imageStageOctets)};`,
    `      export const ImageBudgetOctets = ${String(layout.imageBudgetOctets)};`,
    `      export const ImageStageBits = ${String(layout.imageStageBits)};`,
    `      export const ImageStageOriginBits = ${String(layout.imageStageOriginBits)};`,
    `      export const ImageStageScratchBits = ${String(layout.imageStageScratchBits)};`,
    `      export const LoaderCacheSlots = ${String(layout.loaderCacheSlots)};`,
    `      export const LoaderCacheSlotOctets = ${String(layout.loaderCacheSlotOctets)};`,
    `      export const LoaderCachePathOctets = ${String(layout.loaderCachePathOctets)};`,
    `      export const LoaderCacheImageBits = ${String(layout.loaderCacheImageBits)};`,
    `      export const LoaderCacheMetaBits = ${String(layout.loaderCacheMetaBits)};`,
    `      export const LoaderCacheHeaderBits = ${String(layout.loaderCacheHeaderBits)};`,
    `      export const LoaderCacheOriginBits = ${String(layout.loaderCacheOriginBits)};`,
    `      export const LoaderCacheBits = ${String(layout.loaderCacheBits)};`,
    `      export const TaskCount = ${String(layout.taskCount)};`,
    `      export const ProcLimit = ${String(layout.procLimit)};`,
    `      export const ThreadLimit = ${String(layout.threadLimit)};`,
    `      export const TaskWords = ${String(layout.taskWords)};`,
    `      export const TaskStrideBits = ${String(layout.taskStrideBits)};`,
    `      export const TaskTableOriginBits = ${String(layout.taskTableOriginBits)};`,
    `      export const TaskTableEndBits = ${String(layout.taskTableEndBits)};`,
    `      export const SlotCount = ${String(layout.slotCount)};`,
    `      export const InodeCount = ${String(layout.inodeCount)};`,
    `      export const DentryCount = ${String(layout.dentryCount)};`,
    `      export const FileCount = ${String(layout.fileCount)};`,
    `      export const DeviceCount = ${String(layout.deviceCount)};`,
    `      export const RingRoomBytes = ${String(layout.ringRoomBytes)};`,
    `      export const PathDepth = ${String(layout.pathDepth)};`,
    `      export const ScratchBytes = ${String(layout.scratchBytes)};`,
    `      export const NasHoldOctets = ${String(layout.nasHoldOctets)};`,
    `      export const TableOffsetBits = ${String(layout.tableOffsetBits)};`,
    `      export const InodeStrideBits = ${String(layout.inodeStrideBits)};`,
    `      export const DentryStrideBits = ${String(layout.dentryStrideBits)};`,
    `      export const NameStrideBits = ${String(layout.nameStrideBits)};`,
    `      export const FileStrideBits = ${String(layout.fileStrideBits)};`,
    `      export const OfdCount = ${String(layout.ofdCount)};`,
    `      export const OfdStrideBits = ${String(layout.ofdStrideBits)};`,
    `      export const OfdBitsWords = ${String(layout.ofdBitsWords)};`,
    `      export const DevStrideBits = ${String(layout.devStrideBits)};`,
    `      export const BucketCount = ${String(layout.bucketCount)};`,
    `      export const VfsBaseBits = ${String(layout.vfsBaseBits)};`,
    `      export const InodeBytes = ${String(layout.inodeTableBits / layout.bitsPerByte)};`,
    `      export const DentryBaseBits = ${String(layout.dentryBaseBits)};`,
    `      export const DentryBytes = ${String(layout.dentryTableBits / layout.bitsPerByte)};`,
    `      export const NameBaseBits = ${String(layout.nameBaseBits)};`,
    `      export const NameBytes = ${String(layout.nameTableBits / layout.bitsPerByte)};`,
    `      export const FileBaseBits = ${String(layout.fileBaseBits)};`,
    `      export const FileBytes = ${String(layout.fileTableBits / layout.bitsPerByte)};`,
    `      export const OfdBaseBits = ${String(layout.ofdBaseBits)};`,
    `      export const OfdBytes = ${String(layout.ofdTableBits / layout.bitsPerByte)};`,
    `      export const OfdBits = ${String(layout.ofdBits)};`,
    `      export const ScratchBaseBits = ${String(layout.scratchBaseBits)};`,
    `      export const ScratchBits = ${String(layout.scratchBits)};`,
    `      export const StackAtBits = ${String(layout.stackAtBits)};`,
    `      export const DevBaseBits = ${String(layout.devBaseBits)};`,
    `      export const DevRingBaseBits = ${String(layout.devRingBaseBits)};`,
    `      export const RingEndBits = ${String(layout.ringEndBits)};`,
    `      export const HashHeadBits = ${String(layout.hashHeadBits)};`,
    `      export const HashLinkBits = ${String(layout.hashLinkBits)};`,
    `      export const VfsEndBits = ${String(layout.vfsEndBits)};`,
    `      export const ConsoleCellBits = ${String(layout.consoleCellBits)};`,
    `      export const ConsoleAttrBits = ${String(layout.consoleAttrBits)};`,
    `      export const ConsoleRowHeaderBits = ${String(layout.consoleRowHeaderBits)};`,
    `      export const ConsoleHeaderBits = ${String(layout.consoleHeaderBits)};`,
    `      export const ConsoleArenaOriginBits = ${String(layout.consoleArenaOriginBits)};`,
    `      export const ConsoleArenaBits = ${String(layout.consoleArenaBits)};`,
    `      export const ConsoleArenaEndBits = ${String(layout.consoleArenaEndBits)};`,
    `      export const FontFileOctetsMax = ${String(layout.fontFileOctetsMax)};`,
    `      export const NasHoldBits = ${String(layout.nasHoldBits)};`,
    "    }",
    "  }",
    "}",
    "",
  );
  return lines.join("\n");
}

/* Keep the TS physical-bus layout in bits; publish byte addresses to Obr. */
const kernelByteFields = {
  inodeTableBits: "inodeBytes",
  dentryTableBits: "dentryBytes",
  nameTableBits: "nameBytes",
  fileTableBits: "fileBytes",
  ofdTableBits: "ofdBytes",
  ofdBits: "ofdBitmapBytes",
  scratchBits: "scratchSpanBytes",
};
const hostOnlyFields = new Set([
  "lineBits", "ramBits", "sandboxCore", "officialSlotCount",
  "windowOriginBits", "windowLimitBits", "supervisorSpanBits", "supervisorTailBits",
]);

function renderKernelLayout(layout, hash) {
  const rows = [`/* @generated MachineSpec ${hash}。监督侧地址与跨度均以字节计。 */`];
  const names = new Set();
  for (const [field, raw] of Object.entries(layout)) {
    if (hostOnlyFields.has(field)) continue;
    let key = kernelByteFields[field] ?? field;
    let value = raw;
    if (typeof value !== "number") continue;
    if (field.endsWith("Bits") && field !== "addressBits") {
      key = key.replace(/Bits$/u, "Bytes");
      value /= layout.bitsPerByte;
    }
    if (!Number.isSafeInteger(value)) fail("non-integer layout field " + key);
    if (names.has(key)) fail("duplicate kernel layout field " + key);
    names.add(key);
    rows.push(`const long Machine${key[0].toUpperCase()}${key.slice(1)} = ${value}L;`);
  }
  return rows.join("\n") + "\n";
}

export function main(argv = process.argv.slice(2)) {
  const checkOnly = argv.includes("--check");
  const rootArg = argv.find((arg) => arg.startsWith("--root="));
  const root = rootArg === undefined ? defaultRoot : path.resolve(rootArg.slice("--root=".length));
  const paths = resolvePaths(root);
  const spec = readSpec(paths.spec);
  const layout = derive(spec);
  const hash = createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 16);
  const bringupSpec = readBringupSpec(paths.bringupSpec);
  const bringupHash = createHash("sha256").update(JSON.stringify(bringupSpec)).digest("hex").slice(0, 16);
  const trapCtl = deriveTrapCtl(bringupSpec, layout);
  const apBoot = deriveApBoot(bringupSpec, layout);

  const ts = renderTs(layout, hash);
  const trapCtlTs = renderTrapCtl(trapCtl, bringupHash);
  const apBootTs = renderApBoot(apBoot, bringupHash);
  const nasSource = fs.readFileSync(paths.nas, "utf8");
  const nasPatched = patchBlock(
    nasSource,
    "/* @generated:begin nas-hold */",
    "/* @generated:end nas-hold */",
    [`  return ${String(layout.nasHoldBits / layout.bitsPerByte)}L;`],
    "obr.sys.nas.obr",
  );

  const outputs = [
    { path: paths.ts, label: "MachineLayout.generated.ts", text: ts },
    { path: paths.trapCtl, label: "TrapCtl.generated.ts", text: trapCtlTs },
    { path: paths.apBoot, label: "ApBoot.generated.ts", text: apBootTs },
    { path: paths.machine, label: "machine.mr", text: renderKernelLayout(layout, hash) },
    { path: paths.nas, label: "obr.sys.nas.obr", text: nasPatched },
  ];

  let stale = 0;
  for (const item of outputs) {
    const current = fs.existsSync(item.path) ? fs.readFileSync(item.path, "utf8") : null;
    if (current !== item.text) {
      stale += 1;
      if (checkOnly) {
        process.stderr.write(`stale: ${path.relative(root, item.path).split(path.sep).join("/")}\n`);
      } else {
        fs.mkdirSync(path.dirname(item.path), { recursive: true });
        fs.writeFileSync(item.path, item.text, "utf8");
        process.stdout.write(`wrote: ${path.relative(root, item.path).split(path.sep).join("/")}\n`);
      }
    }
  }

  if (checkOnly) {
    if (stale > 0) {
      process.stderr.write(`[machine-layout] ${String(stale)} 个生成物过期；跑 node Toolchain/gen-machine-layout.mjs\n`);
      process.exit(1);
    }
    process.stdout.write(`[machine-layout] 生成物一致；spec ${hash}，RAM ${String(layout.ramBits)} 位\n`);
  } else {
    process.stdout.write(`[machine-layout] spec ${hash}；RAM ${String(layout.ramBits)} 位；写入 ${String(stale)} 个文件\n`);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
