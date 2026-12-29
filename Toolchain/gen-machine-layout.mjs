/**
 * 从 MachineSpec.json 生成机器布局。
 *
 * 这是布局的唯一事实源：TypeScript 运行时、C++ 编译器、OBR 内核都从这里取值。
 * 运行 `node Toolchain/gen-machine-layout.mjs` 写入生成物；
 * 运行 `node Toolchain/gen-machine-layout.mjs --check` 只比较，不写。
 *
 * 生成物：
 *   ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts
 *   Compiler/ObrCompiler/src/codegen/Layout.generated.hpp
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
    hpp: path.join(root, "Compiler/ObrCompiler/src/codegen/Layout.generated.hpp"),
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
  if (!Number.isInteger(value) || value < min) {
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
  if (recordBaseBytes < windowLimitBytes) fail("apBoot.record 落在 compiler window 内");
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

  /* ZAP trampoline 的 kSp/kStack/kFrame/kStatic/kHeap/kUi 都按 -slot 3 的绝对位地址放置。 */
  const slotDelta = probeCore * slotBits;
  const apDataBits = [
    layout.compilerSpAtBits + slotDelta,
    layout.compilerStackAtBits + slotDelta,
    layout.compilerFrameAtBits + slotDelta,
    layout.compilerStaticAtBits + slotDelta,
    layout.compilerHeapAtBits + slotDelta,
    layout.compilerImageLimitBits + slotDelta,
    layout.compilerUiAtBits + slotDelta,
  ];
  for (const bits of apDataBits) {
    const bytes = bits / 8;
    if (bytes < startupWindowBaseBytes || bytes >= startupWindowEndBytes) {
      fail(`AP compiler 数据地址 ${String(bits)} bits 不在 startup window 内`);
    }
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

  const compat = spec.compat ?? {};
  const compatSpaceBytes = integer(compat.spaceBytes, "compat.spaceBytes", 1);
  const compatUserFloorBytes = integer(compat.userFloorBytes, "compat.userFloorBytes", 0);
  const compatTailBits = compatSpaceBytes * bitsPerByte;
  if (compatTailBits > ramBits) fail("兼容尾区比整机内存还大");
  const mapEndBits = ramBits - compatTailBits;

  const mapArenaOriginBits = dataFloorBits + coreCount * slotBits;
  const coreWindowEndBits = mapArenaOriginBits;
  const supervisorOriginBits = dataFloorBits + residentCore * slotBits;
  const supervisorSlotEndBits = supervisorOriginBits + slotBits;

  const compiler = spec.compiler ?? {};
  const compilerSpAtBits = integer(compiler.spAtBits, "compiler.spAtBits", 1);
  const compilerStackAtBits = integer(compiler.stackAtBits, "compiler.stackAtBits", 1);
  const compilerFrameAtBits = integer(compiler.frameAtBits, "compiler.frameAtBits", 1);
  const compilerStaticAtBits = integer(compiler.staticAtBits, "compiler.staticAtBits", 1);
  const compilerHeapPtrAtBits = integer(compiler.heapPtrAtBits, "compiler.heapPtrAtBits", 1);
  const compilerHeapAtBits = integer(compiler.heapAtBits, "compiler.heapAtBits", 1);
  const compilerUiAtBits = integer(compiler.uiAtBits, "compiler.uiAtBits", 1);
  const compilerStackStrideBits = integer(compiler.stackStrideBits, "compiler.stackStrideBits", 1);
  const compilerHeapStrideBits = integer(compiler.heapStrideBits, "compiler.heapStrideBits", 1);
  const compilerStaticStrideBits = integer(compiler.staticStrideBits, "compiler.staticStrideBits", 1);
  const imageStageOctets = integer(compiler.imageStageOctets, "compiler.imageStageOctets", 1);
  const imageBudgetOctets = integer(compiler.imageBudgetOctets, "compiler.imageBudgetOctets", 1);
  const taskDataFloorBits = integer(compiler.taskDataFloorBits, "compiler.taskDataFloorBits", 1);
  const user = compiler.user ?? {};
  const userSpAtBits = integer(user.spAtBits, "compiler.user.spAtBits", 1);
  const userStackAtBits = integer(user.stackAtBits, "compiler.user.stackAtBits", 1);
  const userFrameAtBits = integer(user.frameAtBits, "compiler.user.frameAtBits", 1);
  const userStaticAtBits = integer(user.staticAtBits, "compiler.user.staticAtBits", 1);
  const userHeapPtrAtBits = integer(user.heapPtrAtBits, "compiler.user.heapPtrAtBits", 1);
  const userHeapAtBits = integer(user.heapAtBits, "compiler.user.heapAtBits", 1);
  const userUiAtBits = integer(user.uiAtBits, "compiler.user.uiAtBits", 1);
  const userStackStrideBits = integer(user.stackStrideBits, "compiler.user.stackStrideBits", 1);
  const userHeapStrideBits = integer(user.heapStrideBits, "compiler.user.heapStrideBits", 1);
  const userStaticStrideBits = integer(user.staticStrideBits, "compiler.user.staticStrideBits", 1);
  const userSpanBits = integer(user.spanBits, "compiler.user.spanBits", 1);
  const userImageLimitBits = userHeapAtBits + userHeapStrideBits;
  const userImageLimitOffsetBits = userImageLimitBits - taskDataFloorBits;
  if (userSpAtBits >= userStackAtBits) fail("compiler.user.spAtBits 必须在 stackAtBits 之前");
  if (userStackAtBits + userStackStrideBits > userUiAtBits) fail("compiler.user 栈区越过 kUi");
  if (userUiAtBits > userFrameAtBits) fail("compiler.user kUi 必须在 kFrame 之前");
  if (userFrameAtBits > userHeapPtrAtBits) fail("compiler.user kFrame 必须在 kHeapPtr 之前");
  if (userHeapPtrAtBits + 64 > userStaticAtBits) fail("compiler.user kHeapPtr 与 kStatic 太近");
  if (userStaticAtBits > userHeapAtBits) fail("compiler.user kStatic 必须在 kHeap 之前");
  if (userImageLimitOffsetBits > userSpanBits) fail("compiler.user 静态堆越过运行堆起点 spanBits");
  const compilerImageLimitBits = compilerHeapAtBits + compilerHeapStrideBits;
  const windowOriginBits = supervisorOriginBits;
  const windowLimitBits = compilerImageLimitBits + residentCore * slotBits;
  const supervisorSpanBits = windowLimitBits - windowOriginBits;
  if (supervisorSpanBits <= 0 || supervisorSpanBits >= slotBits) fail("监督核窗口跨度不在 (0, slotBits) 内");
  const supervisorTailBits = slotBits - supervisorSpanBits;
  const align8 = (value) => (value % 8 === 0 ? value : value + (8 - (value % 8)));
  const imageStageBits = imageStageOctets * bitsPerByte;
  const imageStageScratchBits = 32768;

  const kernel = spec.kernel ?? {};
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
  const inodeBytes = inodeCount * inodeStrideBits;
  const dentryBaseBits = vfsBaseBits + inodeBytes;
  const dentryBytes = dentryCount * dentryStrideBits;
  const nameBaseBits = dentryBaseBits + dentryBytes;
  const nameBytes = dentryCount * nameStrideBits;
  const fileBaseBits = nameBaseBits + nameBytes;
  const fileBytes = fileCount * fileStrideBits;
  const ofdBaseBits = fileBaseBits + fileBytes;
  const ofdBytes = ofdCount * ofdStrideBits;
  const ofdBits = ofdBitsWords * 32;
  const scratchBaseBits = ofdBaseBits + ofdBytes + ofdBits;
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
     这里只标出可用窗口：起点接 VFS 终点，终点止于核心 residentCore 的栈指针字之前；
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
  const consoleArenaEndBits = compilerSpAtBits + residentCore * slotBits;
  if (consoleArenaOriginBits % 64 !== 0 || consoleArenaEndBits % 64 !== 0) {
    fail("控制台动态区未按 64 位对齐");
  }
  if (consoleArenaEndBits <= consoleArenaOriginBits) {
    fail("控制台动态区空间为空");
  }
  if (consoleArenaOriginBits < vfsEndBits) {
    fail("控制台动态区压到 VFS 终点之前");
  }
  if (consoleArenaEndBits > compilerStackAtBits + residentCore * slotBits) {
    fail("控制台动态区压到核心栈");
  }
  if (consoleArenaOriginBits + consoleHeaderBits * 2 > consoleArenaEndBits) {
    fail("控制台动态区放不下槽头");
  }
  const consoleArenaBits = consoleArenaEndBits - consoleArenaOriginBits;

  const window = spec.window ?? {};
  const windowBits = integer(window.bits, "window.bits", 1);
  const windowPerCore = integer(window.perCore, "window.perCore", 1);
  const windowLowCount = integer(window.lowCount, "window.lowCount", 0);
  const windowHighBaseBits = integer(window.highBaseBits, "window.highBaseBits", 0);
  const windowArgBlockBits = integer(window.argBlockBits, "window.argBlockBits", 1);
  const windowHeapOffsetBits = integer(window.heapOffsetBits, "window.heapOffsetBits", 0);

  const vmSpec = spec.vm ?? {};
  const vmPageBytes = integer(vmSpec.pageBytes, "vm.pageBytes", 1);
  const vmUserBaseBytes = integer(vmSpec.userBaseBytes, "vm.userBaseBytes", 0);
  const vmBrkBaseBytes = integer(vmSpec.brkBaseBytes, "vm.brkBaseBytes", 0);
  if ((vmPageBytes & (vmPageBytes - 1)) !== 0 || vmPageBytes < 256) {
    fail("vm.pageBytes 必须是至少 256 的二次幂");
  }
  if (vmUserBaseBytes % vmPageBytes !== 0 || vmBrkBaseBytes % vmPageBytes !== 0) {
    fail("vm 用户窗口基址与 brk 基址必须按页对齐");
  }
  if (vmBrkBaseBytes < vmUserBaseBytes) {
    fail("vm.brkBaseBytes 必须在用户窗口内");
  }
  const font = spec.font ?? {};
  const fontFileOctetsMax = integer(font.fileOctetsMax, "font.fileOctetsMax", 1);
  const pool = spec.pool ?? {};
  const mapReserveOctets = integer(pool.mapReserveOctets, "pool.mapReserveOctets", 1);
  const legacyRegionOctets = integer(pool.legacyRegionOctets, "pool.legacyRegionOctets", 1);
  const largeRegionOctets = integer(pool.largeRegionOctets, "pool.largeRegionOctets", 1);
  const mapArenaEndBits = mapArenaOriginBits + mapReserveOctets * bitsPerByte;
  const taskPoolOriginBits = mapArenaEndBits;
  const taskPoolLimitBits = mapEndBits;
  const taskPoolBits = taskPoolLimitBits - taskPoolOriginBits;
  /* 用户映像暂存不再借用监督核槽尾：独占任务池起始的 32 MiB + loader 名字暂存，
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
  const legacyRegionBits = legacyRegionOctets * bitsPerByte;
  const largeRegionBits = largeRegionOctets * bitsPerByte;
  if (mapArenaEndBits - mapArenaOriginBits < fontFileOctetsMax * bitsPerByte) {
    fail("映射区放不下 FontFileOctetsMax");
  }
  if (taskPoolOriginBits >= mapEndBits) {
    fail("任务池起点不在兼容尾区之前");
  }
  if (taskPoolBits < largeRegionBits) {
    fail("任务池放不下一个 large region");
  }
  if (legacyRegionBits < userSpanBits) {
    fail("legacy region 小于用户紧凑布局的运行堆起点");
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
  if (taskPoolUsableOriginBits > taskPoolLimitBits) {
    fail("映像暂存与装入缓存越过任务池终点");
  }

  const nasHoldBits = windowOriginBits + supervisorSpanBits + ((slotBits - supervisorSpanBits) / bitsPerByte - nasHoldOctets) * bitsPerByte;
  if ((slotBits - supervisorSpanBits) % bitsPerByte !== 0) fail("槽尾不是整八位组");
  if (nasHoldBits < windowLimitBits || nasHoldBits + nasHoldOctets * bitsPerByte > supervisorSlotEndBits) {
    fail("NAS 目录窗不在监督核槽尾");
  }

  return {
    addressUnit, addressBits, coreCount, residentCore, sandboxCore, loaderCore, userCoreMask, userCores,
    dataFloorBits, slotBits, officialSlotCount,
    vmPageBytes, vmUserBaseBytes, vmBrkBaseBytes,
    unitCount, unitSizeBytes, bitsPerByte, ramBits, lineBits, ramBytes, lineBytes, shallowDimension, deepDimension,
    compatSpaceBytes, compatUserFloorBytes, compatTailBits, mapEndBits, mapArenaOriginBits,
    coreWindowEndBits, supervisorOriginBits, supervisorSlotEndBits,
    compilerSpAtBits, compilerStackAtBits, compilerFrameAtBits, compilerStaticAtBits,
    compilerHeapPtrAtBits, compilerHeapAtBits, compilerUiAtBits,
    compilerStackStrideBits, compilerHeapStrideBits, compilerStaticStrideBits,
    userSpAtBits, userStackAtBits, userFrameAtBits, userStaticAtBits,
    userHeapPtrAtBits, userHeapAtBits, userUiAtBits,
    userStackStrideBits, userHeapStrideBits, userStaticStrideBits,
    userImageLimitBits, userSpanBits,
    imageStageOctets, imageBudgetOctets, imageStageBits, imageStageOriginBits, imageStageScratchBits, taskDataFloorBits,
    loaderCacheSlots, loaderCacheSlotOctets, loaderCachePathOctets,
    loaderCacheImageBits, loaderCacheMetaBits, loaderCacheHeaderBits, loaderCacheOriginBits, loaderCacheBits,
    compilerImageLimitBits, windowOriginBits, windowLimitBits, supervisorSpanBits, supervisorTailBits,
    taskCount, procLimit, threadLimit, taskWords, slotCount, taskStrideBits, taskTableOriginBits, taskTableEndBits,
    inodeCount, dentryCount, fileCount, deviceCount, ringRoomBytes,
    pathDepth, scratchBytes, nasHoldOctets,
    tableOffsetBits, inodeStrideBits, dentryStrideBits, nameStrideBits,
    fileStrideBits, ofdCount, ofdStrideBits, ofdBitsWords,
    devStrideBits, bucketCount,
    vfsBaseBits, inodeBytes, dentryBaseBits, dentryBytes, nameBaseBits, nameBytes,
    fileBaseBits, fileBytes, ofdBaseBits, ofdBytes, ofdBits, scratchBaseBits, scratchBits, stackAtBits,
    devBaseBits,
    devRingBaseBits, ringEndBits, hashHeadBits, hashLinkBits, vfsEndBits,
    consoleCellBits, consoleAttrBits, consoleRowHeaderBits, consoleHeaderBits,
    consoleArenaOriginBits, consoleArenaBits, consoleArenaEndBits,
    windowBits, windowPerCore, windowLowCount, windowHighBaseBits,
    windowArgBlockBits, windowHeapOffsetBits,
    fontFileOctetsMax, nasHoldBits,
    mapReserveOctets, legacyRegionOctets, largeRegionOctets,
    mapArenaEndBits, taskPoolOriginBits, taskPoolUsableOriginBits, taskPoolLimitBits, taskPoolBits,
    legacyRegionBits, largeRegionBits,
    fontBaseBits: supervisorOriginBits + 20480,
    suiteScratchBits: supervisorOriginBits + 65536,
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
    " * 只承载从 MachineSpec.json 派生的地址、容量、核槽、编译器和内核表尺寸。",
    " * 改内存/核槽/布局时改 MachineSpec.json，再跑 Toolchain/gen-machine-layout.mjs。",
    " *",
    " * ---------------------------------------------------------------------------",
    " * 代码组织（严格优先级，自上而下，禁止打乱）",
    " * ---------------------------------------------------------------------------",
    " *   1. 身份与地址",
    " *   2. 内存与兼容尾区",
    " *   3. 编译器窗口",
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
    `      export const CompatSpaceBytes = ${String(layout.compatSpaceBytes)};`,
    `      export const CompatUserFloorBytes = ${String(layout.compatUserFloorBytes)};`,
    `      export const CompatTailBits = ${String(layout.compatTailBits)};`,
    `      export const MapEndBits = ${String(layout.mapEndBits)};`,
    `      export const CompatTailOriginBits = ${String(layout.mapEndBits)};`,
    `      export const MapArenaOriginBits = ${String(layout.mapArenaOriginBits)};`,
    `      export const MapArenaEndBits = ${String(layout.mapArenaEndBits)};`,
    `      export const MapReserveOctets = ${String(layout.mapReserveOctets)};`,
    `      export const TaskPoolOriginBits = ${String(layout.taskPoolOriginBits)};`,
    `      export const TaskPoolUsableOriginBits = ${String(layout.taskPoolUsableOriginBits)};`,
    `      export const TaskPoolLimitBits = ${String(layout.taskPoolLimitBits)};`,
    `      export const TaskPoolBits = ${String(layout.taskPoolBits)};`,
    `      export const LegacyRegionOctets = ${String(layout.legacyRegionOctets)};`,
    `      export const LegacyRegionBits = ${String(layout.legacyRegionBits)};`,
    `      export const LargeRegionOctets = ${String(layout.largeRegionOctets)};`,
    `      export const LargeRegionBits = ${String(layout.largeRegionBits)};`,
    `      export const CoreWindowEndBits = ${String(layout.coreWindowEndBits)};`,
    `      export const SupervisorOriginBits = ${String(layout.supervisorOriginBits)};`,
    `      export const SupervisorSlotEndBits = ${String(layout.supervisorSlotEndBits)};`,
    `      export const CompilerSpAtBits = ${String(layout.compilerSpAtBits)};`,
    `      export const CompilerStackAtBits = ${String(layout.compilerStackAtBits)};`,
    `      export const CompilerFrameAtBits = ${String(layout.compilerFrameAtBits)};`,
    `      export const CompilerStaticAtBits = ${String(layout.compilerStaticAtBits)};`,
    `      export const CompilerHeapPtrAtBits = ${String(layout.compilerHeapPtrAtBits)};`,
    `      export const CompilerHeapAtBits = ${String(layout.compilerHeapAtBits)};`,
    `      export const CompilerUiAtBits = ${String(layout.compilerUiAtBits)};`,
    `      export const CompilerStackStrideBits = ${String(layout.compilerStackStrideBits)};`,
    `      export const CompilerHeapStrideBits = ${String(layout.compilerHeapStrideBits)};`,
    `      export const CompilerStaticStrideBits = ${String(layout.compilerStaticStrideBits)};`,
    `      export const CompilerImageLimitBits = ${String(layout.compilerImageLimitBits)};`,
    `      export const UserSpAtBits = ${String(layout.userSpAtBits)};`,
    `      export const UserStackAtBits = ${String(layout.userStackAtBits)};`,
    `      export const UserFrameAtBits = ${String(layout.userFrameAtBits)};`,
    `      export const UserStaticAtBits = ${String(layout.userStaticAtBits)};`,
    `      export const UserHeapPtrAtBits = ${String(layout.userHeapPtrAtBits)};`,
    `      export const UserHeapAtBits = ${String(layout.userHeapAtBits)};`,
    `      export const UserUiAtBits = ${String(layout.userUiAtBits)};`,
    `      export const UserStackStrideBits = ${String(layout.userStackStrideBits)};`,
    `      export const UserHeapStrideBits = ${String(layout.userHeapStrideBits)};`,
    `      export const UserStaticStrideBits = ${String(layout.userStaticStrideBits)};`,
    `      export const UserImageLimitBits = ${String(layout.userImageLimitBits)};`,
    `      export const UserSpanBits = ${String(layout.userSpanBits)};`,
    `      export const TaskDataFloorBits = ${String(layout.taskDataFloorBits)};`,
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
    `      export const InodeBytes = ${String(layout.inodeBytes)};`,
    `      export const DentryBaseBits = ${String(layout.dentryBaseBits)};`,
    `      export const DentryBytes = ${String(layout.dentryBytes)};`,
    `      export const NameBaseBits = ${String(layout.nameBaseBits)};`,
    `      export const NameBytes = ${String(layout.nameBytes)};`,
    `      export const FileBaseBits = ${String(layout.fileBaseBits)};`,
    `      export const FileBytes = ${String(layout.fileBytes)};`,
    `      export const OfdBaseBits = ${String(layout.ofdBaseBits)};`,
    `      export const OfdBytes = ${String(layout.ofdBytes)};`,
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
    `      export const WindowBits = ${String(layout.windowBits)};`,
    `      export const WindowPerCore = ${String(layout.windowPerCore)};`,
    `      export const WindowLowCount = ${String(layout.windowLowCount)};`,
    `      export const WindowHighBaseBits = ${String(layout.windowHighBaseBits)};`,
    `      export const WindowArgBlockBits = ${String(layout.windowArgBlockBits)};`,
    `      export const WindowHeapOffsetBits = ${String(layout.windowHeapOffsetBits)};`,
    `      export const FontFileOctetsMax = ${String(layout.fontFileOctetsMax)};`,
    `      export const NasHoldBits = ${String(layout.nasHoldBits)};`,
    "    }",
    "  }",
    "}",
    "",
  );
  return lines.join("\n");
}

function renderHpp(layout, hash) {
  return [
    "// @generated by Toolchain/gen-machine-layout.mjs; spec hash " + hash + ".",
    "// 不要手改。改 MachineSpec.json，再跑生成器。",
    "#pragma once",
    "",
    "namespace obr {",
    "namespace layout {",
    "",
    `constexpr int kAddressBits = ${String(layout.addressBits)};`,
    `constexpr int kCoreCount = ${String(layout.coreCount)};`,
    `constexpr int kResidentCore = ${String(layout.residentCore)};`,
    `constexpr int kSandboxCore = ${String(layout.sandboxCore)};`,
    `constexpr int kLoaderCore = ${String(layout.loaderCore)};`,
    `constexpr int kMaxCompilerSlot = ${String(layout.coreCount - 1)};`,
    `constexpr int kSlotBits = ${String(layout.slotBits)};`,
    `constexpr int kDataFloorBits = ${String(layout.dataFloorBits)};`,
    `constexpr int kTaskDataFloorBits = ${String(layout.taskDataFloorBits)};`,
    `constexpr int kSupervisorOriginBits = ${String(layout.supervisorOriginBits)};`,
    `constexpr int kSupervisorSpanBits = ${String(layout.supervisorSpanBits)};`,
    `constexpr int kSupervisorTailBits = ${String(layout.supervisorTailBits)};`,
    `constexpr long long kLineBits = ${String(layout.lineBits)}LL;`,
    `constexpr long long kLineBytes = ${String(layout.lineBytes)}LL;`,
    `constexpr long long kRamBytes = ${String(layout.ramBytes)}LL;`,
    `constexpr long long kCompatTailBits = ${String(layout.mapEndBits)}LL;`,
    `constexpr int kSpAtBits = ${String(layout.compilerSpAtBits)};`,
    `constexpr int kStackAtBits = ${String(layout.compilerStackAtBits)};`,
    `constexpr int kFrameAtBits = ${String(layout.compilerFrameAtBits)};`,
    `constexpr int kStaticAtBits = ${String(layout.compilerStaticAtBits)};`,
    `constexpr int kHeapPtrAtBits = ${String(layout.compilerHeapPtrAtBits)};`,
    `constexpr int kHeapAtBits = ${String(layout.compilerHeapAtBits)};`,
    `constexpr int kUiAtBits = ${String(layout.compilerUiAtBits)};`,
    `constexpr int kStackStrideBits = ${String(layout.compilerStackStrideBits)};`,
    `constexpr int kHeapStrideBits = ${String(layout.compilerHeapStrideBits)};`,
    `constexpr int kStaticStrideBits = ${String(layout.compilerStaticStrideBits)};`,
    `constexpr int kCompilerImageLimitBits = ${String(layout.compilerImageLimitBits)};`,
    `constexpr int kUserSpAtBits = ${String(layout.userSpAtBits)};`,
    `constexpr int kUserStackAtBits = ${String(layout.userStackAtBits)};`,
    `constexpr int kUserFrameAtBits = ${String(layout.userFrameAtBits)};`,
    `constexpr int kUserStaticAtBits = ${String(layout.userStaticAtBits)};`,
    `constexpr int kUserHeapPtrAtBits = ${String(layout.userHeapPtrAtBits)};`,
    `constexpr int kUserHeapAtBits = ${String(layout.userHeapAtBits)};`,
    `constexpr int kUserUiAtBits = ${String(layout.userUiAtBits)};`,
    `constexpr int kUserStackStrideBits = ${String(layout.userStackStrideBits)};`,
    `constexpr int kUserHeapStrideBits = ${String(layout.userHeapStrideBits)};`,
    `constexpr int kUserStaticStrideBits = ${String(layout.userStaticStrideBits)};`,
    `constexpr int kUserImageLimitBits = ${String(layout.userImageLimitBits)};`,
    `constexpr int kUserSpanBits = ${String(layout.userSpanBits)};`,
    `constexpr int kWindowOriginBits = ${String(layout.windowOriginBits)};`,
    `constexpr int kWindowLimitBits = ${String(layout.windowLimitBits)};`,
    `constexpr long long kImageStageOriginBits = ${String(layout.imageStageOriginBits)}LL;`,
    `constexpr int kImageStageBits = ${String(layout.imageStageBits)};`,
    `constexpr int kImageStageScratchBits = ${String(layout.imageStageScratchBits)};`,
    `constexpr int kImageBudgetOctets = ${String(layout.imageBudgetOctets)};`,
    `constexpr int kLoaderCacheSlots = ${String(layout.loaderCacheSlots)};`,
    `constexpr int kLoaderCacheImageBits = ${String(layout.loaderCacheImageBits)};`,
    `constexpr int kLoaderCacheMetaBits = ${String(layout.loaderCacheMetaBits)};`,
    `constexpr int kLoaderCacheHeaderBits = ${String(layout.loaderCacheHeaderBits)};`,
    `constexpr long long kLoaderCacheOriginBits = ${String(layout.loaderCacheOriginBits)}LL;`,
    `constexpr long long kLoaderCacheBits = ${String(layout.loaderCacheBits)}LL;`,
    `constexpr int kTaskStrideBits = ${String(layout.taskStrideBits)};`,
    `constexpr int kTaskLimit = ${String(layout.taskCount)};`,
    `constexpr int kProcLimit = ${String(layout.procLimit)};`,
    `constexpr int kThreadLimit = ${String(layout.threadLimit)};`,
    `constexpr int kTaskTableOriginBits = ${String(layout.taskTableOriginBits)};`,
    `constexpr int kVfsBaseBits = ${String(layout.vfsBaseBits)};`,
    `constexpr int kVfsEndBits = ${String(layout.vfsEndBits)};`,
    `constexpr int kConsoleArenaOriginBits = ${String(layout.consoleArenaOriginBits)};`,
    `constexpr int kConsoleArenaBits = ${String(layout.consoleArenaBits)};`,
    `constexpr long long kMapArenaEndBits = ${String(layout.mapArenaEndBits)}LL;`,
    `constexpr long long kTaskPoolOriginBits = ${String(layout.taskPoolOriginBits)}LL;`,
    `constexpr long long kTaskPoolUsableOriginBits = ${String(layout.taskPoolUsableOriginBits)}LL;`,
    `constexpr long long kTaskPoolLimitBits = ${String(layout.taskPoolLimitBits)}LL;`,
    `constexpr int kLegacyRegionBits = ${String(layout.legacyRegionBits)};`,
    `constexpr int kLargeRegionBits = ${String(layout.largeRegionBits)};`,
    "",
    "}  // namespace layout",
    "}  // namespace obr",
    "",
  ].join("\n");
}

/* 旧 task/font/suite/pool 已随内核替换。一个头保存所有标量布局，防止在新内核中
   重新引入旧任务槽和旧的 VFS 实现。CPU/编译器和 Obr 的数字仍来自同一份 derive。 */
function renderKernelLayout(layout, hash) {
  const rows = [`/* @generated MachineSpec ${hash}。仅定义机器布局，不包含运行时逻辑。 */`];
  for (const [key, value] of Object.entries(layout)) {
    if (typeof value !== "number") continue;
    if (!Number.isSafeInteger(value)) fail("non-integer layout field " + key);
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
  const hpp = renderHpp(layout, hash);
  const trapCtlTs = renderTrapCtl(trapCtl, bringupHash);
  const apBootTs = renderApBoot(apBoot, bringupHash);
  const nasSource = fs.readFileSync(paths.nas, "utf8");
  const nasPatched = patchBlock(
    nasSource,
    "/* @generated:begin nas-hold */",
    "/* @generated:end nas-hold */",
    [`  return ${String(layout.nasHoldBits)}L;`],
    "obr.sys.nas.obr",
  );

  const outputs = [
    { path: paths.ts, label: "MachineLayout.generated.ts", text: ts },
    { path: paths.trapCtl, label: "TrapCtl.generated.ts", text: trapCtlTs },
    { path: paths.apBoot, label: "ApBoot.generated.ts", text: apBootTs },
    { path: paths.hpp, label: "Layout.generated.hpp", text: hpp },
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
