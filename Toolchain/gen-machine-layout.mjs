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
 *   ZerOS-PRO/Kernel/Proc/task.obr 的 machine-layout 标记块
 *   Compiler/ObrCompiler/lib/obr.nas.obr 的 nas-hold 标记块
 *
 * 只使用 Node 自带模块。生成顺序固定，输出可逐字节复现。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const specPath = path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.json");
const tsPath = path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts");
const hppPath = path.join(repo, "Compiler/ObrCompiler/src/codegen/Layout.generated.hpp");
const taskPath = path.join(repo, "ZerOS-PRO/Kernel/Proc/task.obr");
const nasPath = path.join(repo, "Compiler/ObrCompiler/lib/obr.nas.obr");
const fontPath = path.join(repo, "ZerOS-PRO/Kernel/Font/font.obr");
const suitePath = path.join(repo, "ZerOS-PRO/Kernel/Test/suite.obr");
const poolPath = path.join(repo, "ZerOS-PRO/Kernel/Proc/pool.obr");
const bringupSpecPath = path.join(repo, "ZEROS-PRO/Hardware/Machine/BringupSpec.json");
const trapCtlPath = path.join(repo, "ZEROS-PRO/Hardware/Machine/TrapCtl.generated.ts");
const apBootPath = path.join(repo, "ZEROS-PRO/Hardware/Machine/ApBoot.generated.ts");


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

function readBringupSpec() {
  const text = fs.readFileSync(bringupSpecPath, "utf8");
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

function readSpec() {
  const text = fs.readFileSync(specPath, "utf8");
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

  const ram = spec.ram ?? {};
  const unitCount = integer(ram.unitCount, "ram.unitCount", 1);
  const unitSizeBytes = integer(ram.unitSizeBytes, "ram.unitSizeBytes", 1);
  const deepDimension = integer(ram.deepDimension, "ram.deepDimension", 1);
  const shallowPolicy = typeof ram.shallowPolicy === "string" ? ram.shallowPolicy : "per-unit";
  const bitsPerByte = 8;
  const ramBits = unitCount * unitSizeBytes * bitsPerByte;
  const lineBits = 2 ** addressBits;
  if (!Number.isSafeInteger(ramBits)) fail("ramBits 超出 Number.MAX_SAFE_INTEGER");
  if (!Number.isSafeInteger(lineBits)) fail("lineBits 超出 Number.MAX_SAFE_INTEGER；先把 addressBits 收进 53 位");
  if (ramBits > lineBits) fail(`RAM ${String(ramBits)} 位超过地址线 ${String(lineBits)} 位`);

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
  const slotImageBits = slotBits - supervisorSpanBits;
  const imageStageBits = imageStageOctets * bitsPerByte;
  const align8 = (value) => (value % 8 === 0 ? value : value + (8 - (value % 8)));
  const imageStageOriginBits = align8(compilerImageLimitBits + (residentCore + 1) * slotBits);

  const kernel = spec.kernel ?? {};
  const taskCount = integer(kernel.taskCount, "kernel.taskCount", 1);
  const taskWords = integer(kernel.taskWords, "kernel.taskWords", 1);
  const slotCount = integer(kernel.slotCount, "kernel.slotCount", 1);
  const inodeCount = integer(kernel.inodeCount, "kernel.inodeCount", 1);
  const dentryCount = integer(kernel.dentryCount, "kernel.dentryCount", 1);
  const fileCount = integer(kernel.fileCount, "kernel.fileCount", 1);
  const pipeCount = integer(kernel.pipeCount, "kernel.pipeCount", 1);
  const deviceCount = integer(kernel.deviceCount, "kernel.deviceCount", 1);
  const ringRoomBytes = integer(kernel.ringRoomBytes, "kernel.ringRoomBytes", 1);
  const pathDepth = integer(kernel.pathDepth, "kernel.pathDepth", 1);
  const scratchBytes = integer(kernel.scratchBytes, "kernel.scratchBytes", 1);
  const memSlots = integer(kernel.memSlots, "kernel.memSlots", 1);
  const memCapBytes = integer(kernel.memCapBytes, "kernel.memCapBytes", 1);
  const nasHoldOctets = integer(kernel.nasHoldOctets, "kernel.nasHoldOctets", 1);
  const tableOffsetBits = integer(kernel.tableOffsetBits, "kernel.tableOffsetBits", 0);
  const inodeStrideBits = integer(kernel.inodeStrideBits, "kernel.inodeStrideBits", 1);
  const dentryStrideBits = integer(kernel.dentryStrideBits, "kernel.dentryStrideBits", 1);
  const nameStrideBits = integer(kernel.nameStrideBits, "kernel.nameStrideBits", 1);
  const fileStrideBits = integer(kernel.fileStrideBits, "kernel.fileStrideBits", 1);
  const ofdCount = integer(kernel.ofdCount, "kernel.ofdCount", 1);
  const ofdStrideBits = integer(kernel.ofdStrideBits, "kernel.ofdStrideBits", 1);
  const ofdBitsWords = Math.ceil(ofdCount / 32);
  const pipeStrideBits = integer(kernel.pipeStrideBits, "kernel.pipeStrideBits", 1);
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
  const pipeBaseBits = stackAtBits + pathDepth * 64;
  const pipeBytes = pipeCount * pipeStrideBits;
  const pipeDataBaseBits = pipeBaseBits + pipeBytes;
  const pipeDataBytes = pipeCount * ringRoomBytes * bitsPerByte;
  const devBaseBits = pipeDataBaseBits + pipeDataBytes;
  const devRingBaseBits = devBaseBits + deviceCount * devStrideBits;
  const ringEndBits = devRingBaseBits + deviceCount * 2 * ringRoomBytes * bitsPerByte;
  const hashHeadBits = ringEndBits;
  const hashLinkBits = hashHeadBits + bucketCount * 64;
  const vfsEndBits = hashLinkBits + dentryCount * 64;
  const memSlotTableOriginBits = vfsEndBits + inodeCount * 64;
  const memBodiesEndBits = memSlotTableOriginBits + memSlots * memCapBytes * bitsPerByte;

  const consoleSpec = spec.console ?? {};
  const consoleCols = integer(consoleSpec.cols, "console.cols", 1);
  const consoleRows = integer(consoleSpec.rows, "console.rows", 1);
  const consoleCellBits = integer(consoleSpec.cellBits, "console.cellBits", 1);
  const consoleAttrBits = integer(consoleSpec.attrBits, "console.attrBits", 1);
  const consoleStateBits = integer(consoleSpec.stateBits, "console.stateBits", 0);
  const consoleGridEndBits = integer(consoleSpec.gridEndBits, "console.gridEndBits", 1);
  const consoleCommBaseBits = integer(consoleSpec.commBaseBits, "console.commBaseBits", 0);
  const consoleCommStrideBits = integer(consoleSpec.commStrideBits, "console.commStrideBits", 1);
  const consoleAttrBaseBits = integer(consoleSpec.attrBaseBits, "console.attrBaseBits", 0);
  const consoleAttrEndBits = integer(consoleSpec.attrEndBits, "console.attrEndBits", 1);
  if (consoleCols * consoleRows * consoleCellBits > consoleGridEndBits) {
    fail("终端格子几何超过 gridEndBits");
  }
  if (consoleAttrBaseBits + consoleCols * consoleRows * consoleAttrBits !== consoleAttrEndBits) {
    fail("终端属性阵终点和几何不一致");
  }
  const gridBaseBits = memBodiesEndBits;
  const gridEndBits = gridBaseBits + consoleGridEndBits;
  const gridStateEndBits = gridEndBits + consoleStateBits;
  const commBaseBits = gridBaseBits + consoleCommBaseBits;
  const commEndBits = commBaseBits + taskCount * consoleCommStrideBits;
  if (commEndBits !== gridBaseBits + consoleAttrBaseBits) fail("命令名表终点和属性阵起点不一致");
  const attrBaseBits = gridBaseBits + consoleAttrBaseBits;
  const attrEndBits = gridBaseBits + consoleAttrEndBits;

  const window = spec.window ?? {};
  const windowBits = integer(window.bits, "window.bits", 1);
  const windowPerCore = integer(window.perCore, "window.perCore", 1);
  const windowLowCount = integer(window.lowCount, "window.lowCount", 0);
  const windowHighBaseBits = integer(window.highBaseBits, "window.highBaseBits", 0);
  const windowArgBlockBits = integer(window.argBlockBits, "window.argBlockBits", 1);
  const windowHeapOffsetBits = integer(window.heapOffsetBits, "window.heapOffsetBits", 0);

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
  const core4StackBits = compilerStackAtBits + (residentCore + 2) * slotBits;
  if (imageStageOriginBits < dataFloorBits + (residentCore + 1) * slotBits) {
    fail("映像暂存落在核心 3 的槽之前");
  }
  if (imageStageOriginBits + imageStageBits > core4StackBits) {
    fail("映像暂存越过核心 4 的栈");
  }
  if (gridEndBits >= compilerStackAtBits + residentCore * slotBits) {
    fail("终端格子写进编译器栈");
  }
  if (attrEndBits >= compilerStackAtBits + residentCore * slotBits) {
    fail("终端属性阵写进编译器栈");
  }

  const nasHoldBits = windowOriginBits + supervisorSpanBits + ((slotBits - supervisorSpanBits) / bitsPerByte - nasHoldOctets) * bitsPerByte;
  if ((slotBits - supervisorSpanBits) % bitsPerByte !== 0) fail("槽尾不是整八位组");
  if (nasHoldBits < windowLimitBits || nasHoldBits + nasHoldOctets * bitsPerByte > supervisorSlotEndBits) {
    fail("NAS 目录窗不在监督核槽尾");
  }

  return {
    addressBits, coreCount, residentCore, sandboxCore, loaderCore, userCores,
    dataFloorBits, slotBits, officialSlotCount,
    unitCount, unitSizeBytes, bitsPerByte, ramBits, lineBits, shallowDimension, deepDimension,
    compatSpaceBytes, compatUserFloorBytes, compatTailBits, mapEndBits, mapArenaOriginBits,
    coreWindowEndBits, supervisorOriginBits, supervisorSlotEndBits,
    compilerSpAtBits, compilerStackAtBits, compilerFrameAtBits, compilerStaticAtBits,
    compilerHeapPtrAtBits, compilerHeapAtBits, compilerUiAtBits,
    compilerStackStrideBits, compilerHeapStrideBits, compilerStaticStrideBits,
    userSpAtBits, userStackAtBits, userFrameAtBits, userStaticAtBits,
    userHeapPtrAtBits, userHeapAtBits, userUiAtBits,
    userStackStrideBits, userHeapStrideBits, userStaticStrideBits,
    userImageLimitBits, userSpanBits,
    imageStageOctets, imageStageBits, imageStageOriginBits, taskDataFloorBits,
    compilerImageLimitBits, windowOriginBits, windowLimitBits, supervisorSpanBits, slotImageBits,
    taskCount, taskWords, slotCount, taskStrideBits, taskTableOriginBits, taskTableEndBits,
    inodeCount, dentryCount, fileCount, pipeCount, deviceCount, ringRoomBytes,
    pathDepth, scratchBytes, memSlots, memCapBytes, nasHoldOctets,
    tableOffsetBits, inodeStrideBits, dentryStrideBits, nameStrideBits,
    fileStrideBits, ofdCount, ofdStrideBits, ofdBitsWords,
    pipeStrideBits, devStrideBits, bucketCount,
    vfsBaseBits, inodeBytes, dentryBaseBits, dentryBytes, nameBaseBits, nameBytes,
    fileBaseBits, fileBytes, ofdBaseBits, ofdBytes, ofdBits, scratchBaseBits, scratchBits, stackAtBits,
    pipeBaseBits, pipeBytes, pipeDataBaseBits, pipeDataBytes, devBaseBits,
    devRingBaseBits, ringEndBits, hashHeadBits, hashLinkBits, vfsEndBits,
    memSlotTableOriginBits, memBodiesEndBits,
    consoleCols, consoleRows, consoleCellBits, consoleAttrBits, consoleStateBits,
    consoleGridEndBits, consoleCommBaseBits, consoleCommStrideBits,
    consoleAttrBaseBits, consoleAttrEndBits,
    gridBaseBits, gridEndBits, gridStateEndBits, commBaseBits, commEndBits,
    attrBaseBits, attrEndBits,
    windowBits, windowPerCore, windowLowCount, windowHighBaseBits,
    windowArgBlockBits, windowHeapOffsetBits,
    fontFileOctetsMax, nasHoldBits,
    mapReserveOctets, legacyRegionOctets, largeRegionOctets,
    mapArenaEndBits, taskPoolOriginBits, taskPoolLimitBits, taskPoolBits,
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
    `      export const AddressBits = ${String(layout.addressBits)};`,
    `      export const LineBits = ${String(layout.lineBits)};`,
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
    `      export const SlotImageBits = ${String(layout.slotImageBits)};`,
    `      export const ImageStageOctets = ${String(layout.imageStageOctets)};`,
    `      export const ImageStageBits = ${String(layout.imageStageBits)};`,
    `      export const ImageStageOriginBits = ${String(layout.imageStageOriginBits)};`,
    `      export const TaskCount = ${String(layout.taskCount)};`,
    `      export const TaskWords = ${String(layout.taskWords)};`,
    `      export const TaskStrideBits = ${String(layout.taskStrideBits)};`,
    `      export const TaskTableOriginBits = ${String(layout.taskTableOriginBits)};`,
    `      export const TaskTableEndBits = ${String(layout.taskTableEndBits)};`,
    `      export const SlotCount = ${String(layout.slotCount)};`,
    `      export const InodeCount = ${String(layout.inodeCount)};`,
    `      export const DentryCount = ${String(layout.dentryCount)};`,
    `      export const FileCount = ${String(layout.fileCount)};`,
    `      export const PipeCount = ${String(layout.pipeCount)};`,
    `      export const DeviceCount = ${String(layout.deviceCount)};`,
    `      export const RingRoomBytes = ${String(layout.ringRoomBytes)};`,
    `      export const PathDepth = ${String(layout.pathDepth)};`,
    `      export const ScratchBytes = ${String(layout.scratchBytes)};`,
    `      export const MemSlots = ${String(layout.memSlots)};`,
    `      export const MemCapBytes = ${String(layout.memCapBytes)};`,
    `      export const NasHoldOctets = ${String(layout.nasHoldOctets)};`,
    `      export const TableOffsetBits = ${String(layout.tableOffsetBits)};`,
    `      export const InodeStrideBits = ${String(layout.inodeStrideBits)};`,
    `      export const DentryStrideBits = ${String(layout.dentryStrideBits)};`,
    `      export const NameStrideBits = ${String(layout.nameStrideBits)};`,
    `      export const FileStrideBits = ${String(layout.fileStrideBits)};`,
    `      export const OfdCount = ${String(layout.ofdCount)};`,
    `      export const OfdStrideBits = ${String(layout.ofdStrideBits)};`,
    `      export const OfdBitsWords = ${String(layout.ofdBitsWords)};`,
    `      export const PipeStrideBits = ${String(layout.pipeStrideBits)};`,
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
    `      export const PipeBaseBits = ${String(layout.pipeBaseBits)};`,
    `      export const PipeBytes = ${String(layout.pipeBytes)};`,
    `      export const PipeDataBaseBits = ${String(layout.pipeDataBaseBits)};`,
    `      export const PipeDataBytes = ${String(layout.pipeDataBytes)};`,
    `      export const DevBaseBits = ${String(layout.devBaseBits)};`,
    `      export const DevRingBaseBits = ${String(layout.devRingBaseBits)};`,
    `      export const RingEndBits = ${String(layout.ringEndBits)};`,
    `      export const HashHeadBits = ${String(layout.hashHeadBits)};`,
    `      export const HashLinkBits = ${String(layout.hashLinkBits)};`,
    `      export const VfsEndBits = ${String(layout.vfsEndBits)};`,
    `      export const MemSlotTableOriginBits = ${String(layout.memSlotTableOriginBits)};`,
    `      export const MemBodiesEndBits = ${String(layout.memBodiesEndBits)};`,
    `      export const ConsoleCols = ${String(layout.consoleCols)};`,
    `      export const ConsoleRows = ${String(layout.consoleRows)};`,
    `      export const ConsoleCellBits = ${String(layout.consoleCellBits)};`,
    `      export const ConsoleAttrBits = ${String(layout.consoleAttrBits)};`,
    `      export const ConsoleStateBits = ${String(layout.consoleStateBits)};`,
    `      export const ConsoleGridEndBits = ${String(layout.consoleGridEndBits)};`,
    `      export const ConsoleCommBaseBits = ${String(layout.consoleCommBaseBits)};`,
    `      export const ConsoleCommStrideBits = ${String(layout.consoleCommStrideBits)};`,
    `      export const ConsoleAttrBaseBits = ${String(layout.consoleAttrBaseBits)};`,
    `      export const ConsoleAttrEndBits = ${String(layout.consoleAttrEndBits)};`,
    `      export const GridBaseBits = ${String(layout.gridBaseBits)};`,
    `      export const GridBits = ${String(layout.consoleGridEndBits)};`,
    `      export const GridEndBits = ${String(layout.gridEndBits)};`,
    `      export const GridStateEndBits = ${String(layout.gridStateEndBits)};`,
    `      export const CommBaseBits = ${String(layout.commBaseBits)};`,
    `      export const CommEndBits = ${String(layout.commEndBits)};`,
    `      export const AttrBaseBits = ${String(layout.attrBaseBits)};`,
    `      export const AttrEndBits = ${String(layout.attrEndBits)};`,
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
    `constexpr int kSlotImageBits = ${String(layout.slotImageBits)};`,
    `constexpr long long kLineBits = ${String(layout.lineBits)}LL;`,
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
    `constexpr int kImageStageOriginBits = ${String(layout.imageStageOriginBits)};`,
    `constexpr int kImageStageBits = ${String(layout.imageStageBits)};`,
    `constexpr int kTaskStrideBits = ${String(layout.taskStrideBits)};`,
    `constexpr int kTaskLimit = ${String(layout.taskCount)};`,
    `constexpr int kTaskTableOriginBits = ${String(layout.taskTableOriginBits)};`,
    `constexpr int kVfsBaseBits = ${String(layout.vfsBaseBits)};`,
    `constexpr int kVfsEndBits = ${String(layout.vfsEndBits)};`,
    `constexpr int kGridBaseBits = ${String(layout.gridBaseBits)};`,
    `constexpr int kGridEndBits = ${String(layout.gridEndBits)};`,
    `constexpr long long kMapArenaEndBits = ${String(layout.mapArenaEndBits)}LL;`,
    `constexpr long long kTaskPoolOriginBits = ${String(layout.taskPoolOriginBits)}LL;`,
    `constexpr long long kTaskPoolLimitBits = ${String(layout.taskPoolLimitBits)}LL;`,
    `constexpr int kLegacyRegionBits = ${String(layout.legacyRegionBits)};`,
    `constexpr int kLargeRegionBits = ${String(layout.largeRegionBits)};`,
    "",
    "}  // namespace layout",
    "}  // namespace obr",
    "",
  ].join("\n");
}

function renderTaskBlock(layout) {
  return [
    "deRfun kFloor(): long {",
    `  return ${String(layout.dataFloorBits)}L;`,
    "}",
    "",
    "/* 一槽的位宽。官方标定，不是 ZCP1 协议常量。 */",
    "deRfun kSlot(): long {",
    `  return ${String(layout.slotBits)}L;`,
    "}",
    "",
    "/* 监督核窗口里编译器映像占的位宽。由 MachineSpec 的编译器地址派生。 */",
    "deRfun kSpan(): long {",
    `  return ${String(layout.supervisorSpanBits)}L;`,
    "}",
    "",
    "/* 监督核窗口的起点，等于 kFloor + 常驻核号 × kSlot。 */",
    "deRfun kSupervisor(): long {",
    `  return ${String(layout.supervisorOriginBits)}L;`,
    "}",
    "",
    "/* 兼容尾区的起点，等于位元线末端减 CompatSpaceBytes × 8。 */",
    "deRfun kCompatTail(): long {",
    `  return ${String(layout.mapEndBits)}L;`,
    "}",
    "",
    "/* 编译器 Layout.hpp 的 kSp 在 0 号核上的位地址。 */",
    "deRfun kCompilerSp(): long {",
    `  return ${String(layout.compilerSpAtBits)}L;`,
    "}",
    "",
    "/* 用户 -pie/-shared 的紧凑布局：运行堆起点（参数块之后）。 */",
    "deRfun kUserSpan(): long {",
    `  return ${String(layout.userSpanBits)}L;`,
    "}",
    "",
    "/* 用户紧凑布局的 static 区起点，0 号核上的位地址。 */",
    "deRfun kUserStatic(): long {",
    `  return ${String(layout.userStaticAtBits)}L;`,
    "}",
    "",
    "/* 全局池区域的标定。taskSpawn 和 execSpawn 都从这里取。 */",
    "deRfun legacyRegionBits(): long {",
    `  return ${String(layout.legacyRegionBits)}L;`,
    "}",
    "deRfun largeRegionBits(): long {",
    `  return ${String(layout.largeRegionBits)}L;`,
    "}",
  ];
}

export function main(argv = process.argv.slice(2)) {
  const checkOnly = argv.includes("--check");
  const spec = readSpec();
  const layout = derive(spec);
  const hash = createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 16);
  const bringupSpec = readBringupSpec();
  const bringupHash = createHash("sha256").update(JSON.stringify(bringupSpec)).digest("hex").slice(0, 16);
  const trapCtl = deriveTrapCtl(bringupSpec, layout);
  const apBoot = deriveApBoot(bringupSpec, layout);

  const ts = renderTs(layout, hash);
  const hpp = renderHpp(layout, hash);
  const trapCtlTs = renderTrapCtl(trapCtl, bringupHash);
  const apBootTs = renderApBoot(apBoot, bringupHash);
  const taskSource = fs.readFileSync(taskPath, "utf8");
  const nasSource = fs.readFileSync(nasPath, "utf8");
  const fontSource = fs.readFileSync(fontPath, "utf8");
  const suiteSource = fs.readFileSync(suitePath, "utf8");
  const poolSource = fs.readFileSync(poolPath, "utf8");
  let taskPatched = patchBlock(
    taskSource,
    "/* @generated:begin machine-layout */",
    "/* @generated:end machine-layout */",
    renderTaskBlock(layout),
    "task.obr",
  );
  taskPatched = patchBlock(
    taskPatched,
    "/* @generated:begin task-limit */",
    "/* @generated:end task-limit */",
    ["deRfun taskLimit(): long {", `  return ${String(layout.taskCount)}L;`, "}"],
    "task.obr",
  );
  taskPatched = patchBlock(
    taskPatched,
    "/* @generated:begin slot-limit */",
    "/* @generated:end slot-limit */",
    ["deRfun slotLimit(): long {", `  return ${String(layout.slotCount)}L;`, "}"],
    "task.obr",
  );
  taskPatched = patchBlock(
    taskPatched,
    "/* @generated:begin task-stride */",
    "/* @generated:end task-stride */",
    ["deRfun taskStride(): long {", `  return ${String(layout.taskWords)}L * 64L;`, "}"],
    "task.obr",
  );
  taskPatched = patchBlock(
    taskPatched,
    "/* @generated:begin table-base */",
    "/* @generated:end table-base */",
    ["deRfun tableBase(): long {", `  return kSupervisor() + ${String(layout.tableOffsetBits)}L;`, "}"],
    "task.obr",
  );
  const nasPatched = patchBlock(
    nasSource,
    "/* @generated:begin nas-hold */",
    "/* @generated:end nas-hold */",
    [`  return ${String(layout.nasHoldBits)}L;`],
    "obr.nas.obr",
  );
  const fontPatched = patchBlock(
    fontSource,
    "/* @generated:begin font-base */",
    "/* @generated:end font-base */",
    [`  return ${String(layout.fontBaseBits)}L;`],
    "font.obr",
  );
  const suitePatched = patchBlock(
    suiteSource,
    "/* @generated:begin suite-scratch */",
    "/* @generated:end suite-scratch */",
    [`  return ${String(layout.suiteScratchBits)}L;`],
    "suite.obr",
  );
  const poolPatched = patchBlock(
    poolSource,
    "/* @generated:begin task-pool */",
    "/* @generated:end task-pool */",
    [
      "deRfun taskPoolBase(): long {",
      `  return ${String(layout.taskPoolOriginBits)}L;`,
      "}",
      "deRfun taskPoolLimit(): long {",
      `  return ${String(layout.taskPoolLimitBits)}L;`,
      "}",
    ],
    "pool.obr",
  );

  const outputs = [
    { path: tsPath, label: "MachineLayout.generated.ts", text: ts },
    { path: trapCtlPath, label: "TrapCtl.generated.ts", text: trapCtlTs },
    { path: apBootPath, label: "ApBoot.generated.ts", text: apBootTs },
    { path: hppPath, label: "Layout.generated.hpp", text: hpp },
    { path: taskPath, label: "task.obr", text: taskPatched },
    { path: nasPath, label: "obr.nas.obr", text: nasPatched },
    { path: fontPath, label: "font.obr", text: fontPatched },
    { path: suitePath, label: "suite.obr", text: suitePatched },
    { path: poolPath, label: "pool.obr", text: poolPatched },
  ];

  let stale = 0;
  for (const item of outputs) {
    const current = fs.existsSync(item.path) ? fs.readFileSync(item.path, "utf8") : null;
    if (current !== item.text) {
      stale += 1;
      if (checkOnly) {
        process.stderr.write(`stale: ${path.relative(repo, item.path).split(path.sep).join("/")}\n`);
      } else {
        fs.mkdirSync(path.dirname(item.path), { recursive: true });
        fs.writeFileSync(item.path, item.text, "utf8");
        process.stdout.write(`wrote: ${path.relative(repo, item.path).split(path.sep).join("/")}\n`);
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
