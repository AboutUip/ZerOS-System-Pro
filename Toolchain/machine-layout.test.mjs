/**
 * MachineSpec 派生器的回归测试。
 *
 * 重点不是“数值是多少”，而是证明：
 *   改 RAM 不会改 CPU 地址宽度、槽距、编译器窗口或监督核窗口；
 *   浅切块数只由策略决定，不再和 UnitCount 绑死；
 *   兼容尾区只有 CompatSpaceBytes × 8 这一个来源。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { derive, deriveTrapCtl } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const specPath = path.resolve(here, "../ZerOS-PRO/Hardware/Machine/MachineSpec.json");
const base = JSON.parse(fs.readFileSync(specPath, "utf8"));
const current = derive(base);

assert.equal(current.compatTailBits, current.compatSpaceBytes * 8);
assert.equal(current.ramBits, current.unitCount * current.unitSizeBytes * 8);
assert.equal(current.mapEndBits + current.compatTailBits, current.ramBits);
assert.ok(current.ramBits <= current.lineBits);
assert.equal(current.taskPoolOriginBits, current.mapArenaEndBits);
assert.equal(current.taskPoolLimitBits, current.mapEndBits);
assert.equal(current.taskPoolBits, current.taskPoolLimitBits - current.taskPoolOriginBits);
assert.equal(current.legacyRegionBits, current.legacyRegionOctets * 8);
assert.equal(current.largeRegionBits, current.largeRegionOctets * 8);
assert.ok(current.mapArenaEndBits - current.mapArenaOriginBits >= current.fontFileOctetsMax * 8);
assert.ok(current.taskPoolBits >= current.largeRegionBits);

/* 384 MiB：RAM 变小，CPU/窗口/编译器常量一个都不动。 */
const smaller = structuredClone(base);
smaller.ram.unitCount = 192;
const shrunk = derive(smaller);
assert.equal(shrunk.lineBits, current.lineBits);
assert.equal(shrunk.slotBits, current.slotBits);
assert.equal(shrunk.addressBits, current.addressBits);
assert.equal(shrunk.dataFloorBits, current.dataFloorBits);
assert.equal(shrunk.compilerSpAtBits, current.compilerSpAtBits);
assert.equal(shrunk.compilerStackAtBits, current.compilerStackAtBits);
assert.equal(shrunk.compilerHeapAtBits, current.compilerHeapAtBits);
assert.equal(shrunk.supervisorOriginBits, current.supervisorOriginBits);
assert.equal(shrunk.windowOriginBits, current.windowOriginBits);
assert.equal(shrunk.supervisorSpanBits, current.supervisorSpanBits);
assert.equal(shrunk.compatTailBits, current.compatTailBits);
assert.equal(shrunk.mapArenaEndBits, current.mapArenaEndBits);
assert.equal(shrunk.taskPoolOriginBits, current.taskPoolOriginBits);
assert.notEqual(shrunk.ramBits, current.ramBits);
assert.notEqual(shrunk.mapEndBits, current.mapEndBits);
assert.notEqual(shrunk.taskPoolBits, current.taskPoolBits);
assert.equal(shrunk.shallowDimension, 192);

/* 512 MiB 但按“块尽量大”标定：只切 2 块也合法（每块 2^31 位 < Uint32）。 */
const maxBlock = structuredClone(base);
maxBlock.ram.shallowPolicy = "max-block";
assert.equal(derive(maxBlock).shallowDimension, 2);

/* 地址宽度独立于 RAM：把地址线抬到 33 位，RAM 仍由 unitCount 决定。 */
const wider = structuredClone(base);
wider.addressBits = 33;
const wide = derive(wider);
assert.equal(wide.lineBits, 2 ** 33);
assert.equal(wide.ramBits, current.ramBits);
assert.equal(wide.mapEndBits, current.mapEndBits);
assert.equal(wide.slotBits, current.slotBits);

/* 兼容尾区在 OBR 侧只剩一条源：task.obr 生成 kCompatTail，exec.obr 调用它。 */
const taskSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Proc/task.obr"), "utf8");
const execSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Exec/exec.obr"), "utf8");
assert.match(taskSource, /deRfun kCompatTail\(\): long \{\s*return 4160749568L;/);
assert.match(execSource, /deRfun compatTail\(\): long \{\s*return kCompatTail\(\);/);

/* VFS 的尺寸函数仍是手写，但它们必须与 MachineSpec 一致；不一致时这里失败。 */
const vfsSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Fs/vfs.obr"), "utf8");
function vfsNumber(name) {
  const match = vfsSource.match(new RegExp(`deRfun ${name}\\(\\): long \\{\\s*return ([0-9]+)L;`));
  assert.ok(match, `vfs.obr 缺 ${name}()`);
  return Number(match[1]);
}
assert.equal(vfsNumber("inodeCount"), current.inodeCount);
assert.equal(vfsNumber("dentryCount"), current.dentryCount);
assert.equal(vfsNumber("fileCount"), current.fileCount);
assert.equal(vfsNumber("pipeCount"), current.pipeCount);
assert.equal(vfsNumber("devCount"), current.deviceCount);
assert.equal(vfsNumber("ringRoom"), current.ringRoomBytes);
assert.equal(vfsNumber("pathDepth"), current.pathDepth);
assert.equal(vfsNumber("scratchRoom"), current.scratchBytes);
assert.equal(vfsNumber("memSlots"), current.memSlots);
assert.equal(vfsNumber("memCap"), current.memCapBytes);
assert.equal(vfsNumber("inodeStride"), current.inodeStrideBits);
assert.equal(vfsNumber("fileStride"), current.fileStrideBits);
assert.equal(vfsNumber("ofdCount"), current.ofdCount);
assert.equal(vfsNumber("ofdStride"), current.ofdStrideBits);
assert.equal(vfsNumber("ofdBitsWords"), current.ofdBitsWords);
assert.equal(current.fileCount, current.taskCount * 8);
assert.equal(current.fileBytes, current.fileCount * current.fileStrideBits);
assert.equal(current.ofdBytes, current.ofdCount * current.ofdStrideBits);
assert.equal(current.ofdBaseBits, current.fileBaseBits + current.fileBytes);
assert.ok(current.ofdBitsWords * 32 >= current.ofdCount);
assert.equal(current.scratchBaseBits, current.ofdBaseBits + current.ofdBytes + current.ofdBits);

/* /2 draft：不再有全局 fd 表；OFD 8192 × 128 B；fd 上限按进程。 */
const v2Path = path.resolve(here, "../ZerOS-PRO/Hardware/Machine/MachineSpec.v2.draft.json");
const v2 = JSON.parse(fs.readFileSync(v2Path, "utf8"));
assert.equal(v2.schema, "zeros.machine.spec/2");
assert.equal(v2.kernel.ofdCount, 8192);
assert.equal(v2.kernel.ofdStrideBits, 1024);
assert.equal(v2.kernel.ofdStrideBits, 128 * 8);
assert.equal(v2.kernel.fdSoftLimit, 256);
assert.equal(v2.kernel.fdHardLimit, 1024);
assert.ok(!("fileCount" in v2.kernel));
assert.ok(!("fileStrideBits" in v2.kernel));
assert.ok(!("window" in v2));
assert.ok(!("pool" in v2));
assert.ok(!("compiler" in v2));
assert.equal(v2.mmu.pointerBits, 64);
assert.equal(v2.mmu.levels, 2);
assert.equal(v2.mmu.pteBytes, 4);
assert.equal(vfsNumber("dentryStride"), current.dentryStrideBits);
assert.equal(vfsNumber("nameStride"), current.nameStrideBits);
assert.equal(vfsNumber("devStride"), current.devStrideBits);
assert.equal(vfsNumber("bucketCount"), current.bucketCount);

/* 终端格子/属性阵的偏移与 MachineSpec 一致。 */
const consoleSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Fs/console.obr"), "utf8");
assert.match(consoleSource, /deRfun conStateBase\(\): long \{\s*return gridBase\(\) \+ 253952L;/);
assert.match(consoleSource, /deRfun conAttrBase\(\): long \{\s*return gridBase\(\) \+ 425984L;/);

/* 窗口标定仍是当前的 512 KiB/40 格/5 核；Plan 落地前用 Spec 钉住它。 */
const windowSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Mm/window.obr"), "utf8");
assert.equal(current.windowBits, 4194304);
assert.equal(current.windowPerCore * current.userCores.length, 200);
assert.match(windowSource, /deRfun windowBits\(\): long \{\s*return 4194304L;/);
assert.match(windowSource, /while \(index < 200L\)/);
assert.match(windowSource, /long core = index \/ 40L;/);
assert.match(windowSource, /long within = index % 40L;/);
const spawnSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Exec/spawn.obr"), "utf8");
assert.match(spawnSource, /return home \+ 4194304L;/);

/* 全局池的生成值与 Spec 一致。 */
const poolSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Proc/pool.obr"), "utf8");
assert.match(poolSource, new RegExp(`deRfun taskPoolBase\\(\\): long \\{\\s*return ${String(current.taskPoolOriginBits)}L;`));
assert.match(poolSource, new RegExp(`deRfun taskPoolLimit\\(\\): long \\{\\s*return ${String(current.taskPoolLimitBits)}L;`));
assert.match(taskSource, new RegExp(`deRfun legacyRegionBits\\(\\): long \\{\\s*return ${String(current.legacyRegionBits)}L;`));
assert.match(taskSource, new RegExp(`deRfun largeRegionBits\\(\\): long \\{\\s*return ${String(current.largeRegionBits)}L;`));

/* P2b-1 BringupSpec：TrapCtl 总大小/对齐/字段位地址/生成物一致。 */
const bringupSpec = JSON.parse(fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Hardware/Machine/BringupSpec.json"), "utf8"));
const trapCtl = deriveTrapCtl(bringupSpec, current);
assert.equal(trapCtl.schema, "zeros.bringup.spec/1");
assert.equal(trapCtl.totalBytes, 16640);
assert.equal(trapCtl.baseBytes % trapCtl.alignBytes, 0);
assert.equal(trapCtl.absoluteBaseBits, current.supervisorOriginBits + trapCtl.baseBytes * 8);
assert.equal(trapCtl.fields.timerTrapCount * 8, 320);
assert.equal(trapCtl.fields.safe * 8, 640);
assert.equal(trapCtl.fields.guestSelfTicks * 8, 768);
const trapCtlSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Hardware/Machine/TrapCtl.generated.ts"), "utf8");
assert.match(trapCtlSource, new RegExp(`TrapCtlBaseBits: ${String(trapCtl.absoluteBaseBits)}n`));
assert.match(trapCtlSource, /TrapCtlTotalBytes: 16640n/);
assert.match(trapCtlSource, /TrapCtlEntrySymbol: "timerTrapEntry"/);
assert.match(trapCtlSource, /Safe: 640n/);
assert.match(trapCtlSource, /GuestSelfTicks: 768n/);

console.log("machine-layout: ram-independent CPU constants ok");
