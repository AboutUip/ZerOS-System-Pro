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
assert.equal(current.addressUnit, "bit");
assert.equal(current.ramBits, current.unitCount * current.unitSizeBytes * 8);
assert.equal(current.ramBytes, current.ramBits / 8);
assert.equal(current.lineBytes, current.lineBits / 8);
assert.ok(current.ramBytes <= current.lineBytes);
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
smaller.ram.unitCount = 640;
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
assert.equal(shrunk.shallowDimension, 640);

/* 按“块尽量大”标定时，块数由 RAM 实际大小派生，不再写死 2。 */
const maxBlock = structuredClone(base);
maxBlock.ram.shallowPolicy = "max-block";
assert.equal(derive(maxBlock).shallowDimension, Math.ceil(current.ramBits / 4294967295));

/* 地址宽度独立于 RAM：把地址线再抬一位，RAM 仍由 unitCount 决定。 */
const wider = structuredClone(base);
wider.addressBits = base.addressBits + 1;
const wide = derive(wider);
assert.equal(wide.lineBits, 2 ** (base.addressBits + 1));
assert.equal(wide.ramBits, current.ramBits);
assert.equal(wide.mapEndBits, current.mapEndBits);
assert.equal(wide.slotBits, current.slotBits);

/* 旧内核中这些检查靠解析单个无参函数；现在逐字段核对整个生成头。
   不把 v1 的 2048 OFD 和 v2 实际采用的 8192 条进程共享表混为一谈。 */
const code = file => fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel", file), "utf8");
const header = code("Mm/machine.mr");
const constants = new Map([...header.matchAll(/^const long Machine(\w+) = (\d+)L;/gm)].map(m => [m[1], Number(m[2])]));
for (const [key, value] of Object.entries(current)) {
  if (typeof value === "number") assert.equal(constants.get(key[0].toUpperCase() + key.slice(1)), value, key);
}
assert.equal(constants.get("MapEndBits"), current.mapEndBits);
assert.equal(constants.get("ProcLimit"), current.procLimit);
assert.equal(constants.get("ThreadLimit"), current.threadLimit);
assert.equal(current.fileCount, current.taskCount * 8);
assert.ok(current.procLimit >= 4096, "扩展配置进程容量至少 4096");
assert.ok(current.threadLimit >= 16384, "扩展配置线程容量至少 16384");
assert.ok(current.threadLimit >= current.procLimit);
assert.ok(code("Proc/proc.obr").includes("new array[ProcEntry](ProcInitialSlots)"));
assert.ok(code("Proc/proc.obr").includes("new array[ThreadEntry](ThreadInitialSlots)"));
assert.ok(code("Proc/proc.obr").includes("deRfun procSlotsFor(long need)"));
assert.ok(code("Proc/proc.obr").includes("deRfun threadSlotsFor(long need)"));
assert.ok(code("Fs/fd.obr").includes("new array[FdTable](FdTableInitialCount)"));
assert.ok(code("Fs/fd.obr").includes("deRfun fdTablesFor(long need)"));
assert.ok(code("Proc/terminals.obr").includes("new array[long](TerminalRouteInitial)"));
assert.ok(code("Proc/terminals.obr").includes("deRfun terminalRoutesFor(long need)"));
assert.ok(!code("Proc/proc.obr").includes("new array[ProcEntry](MachineProcLimit)"));
assert.ok(!code("Proc/proc.obr").includes("new array[ThreadEntry](MachineThreadLimit)"));
assert.ok(!code("Fs/fd.obr").includes("new array[FdTable](MachineProcLimit)"));
assert.ok(!code("Proc/terminals.obr").includes("new array[long](MachineProcLimit + 1L)"));
assert.equal(current.fileBytes, current.fileCount * current.fileStrideBits);
assert.equal(current.ofdBytes, current.ofdCount * current.ofdStrideBits);
assert.equal(current.ofdBaseBits, current.fileBaseBits + current.fileBytes);
assert.ok(current.ofdBitsWords * 32 >= current.ofdCount);
assert.equal(current.scratchBaseBits, current.ofdBaseBits + current.ofdBytes + current.ofdBits);

/* 唯一 MachineSpec 同时承载设备/平台不变量；旧 /2 草案已退出。 */
const draftPath = path.resolve(here, "../ZEROS-PRO/Hardware/Machine/MachineSpec.v2.draft.json");
assert.ok(!fs.existsSync(draftPath), "MachineSpec v2 draft must not exist");
assert.equal(base.schema, "zeros.machine.spec/1");
assert.equal(base.clock.source, "host-monotonic-ns");
assert.equal(base.clock.hz, 1000000000);
assert.equal(base.iommu.pageBits, Math.log2(base.vm.pageBytes));
assert.equal(base.mmioAperture.alignmentBytes, base.vm.pageBytes);
assert.ok(base.iommu.baseBytes >= base.mmioAperture.baseBytes);
assert.ok(base.iommu.baseBytes + base.iommu.guardBytes > base.iommu.baseBytes);
assert.ok(Array.isArray(base.devices) && base.devices.some((device) => device.deviceId === base.entropy.deviceId));
assert.ok(code("Fs/fd.obr").includes("deRfun ofdTable(long need)"));
assert.ok(code("Fs/fd.obr").includes("new array[OfdSlot](OfdInitialSlots)"));
assert.ok(code("Fs/fd.obr").includes("deRfun fdSlotsFor(long table, long need)"));
assert.ok(code("Fs/fd.obr").includes("new array[FdSlot](FdInitialSlots)"));
assert.ok(!code("Fs/fd.obr").includes("new array[OfdSlot](8192)"));
assert.ok(!code("Fs/fd.obr").includes("new array[FdSlot](256)"));

/* 控制台槽表与每槽屏幕区都按需增长；旧 8 槽/3M stride/8192 输出环/160×48/128 行退出主路径。 */
const conHeader = code("Fs/console.mr");
const consoleSource = code("Fs/console.obr");
const scrollSource = code("Fs/conscroll.obr");
assert.ok(!conHeader.includes("ConsoleCapacity"), "控制台不再用固定 ConsoleCapacity 常量");
assert.ok(!conHeader.includes("ConStride"), "控制台不再用固定 ConStride");
assert.ok(!consoleSource.includes("ConsoleCapacity"), "控制台实现不再固定 8 份");
assert.ok(!consoleSource.includes("ConStride"), "控制台实现不再固定槽距");
assert.ok(!consoleSource.includes("ConsoleOutCap"), "控制台输出环不再固定 8192");
assert.ok(!consoleSource.includes("ConsoleRowScratchWords"), "行暂存不再固定 8192 字");
assert.match(consoleSource, /deRfun consoleCapacity\(\): long/);
assert.match(consoleSource, /deRfun consoleReserve\(long need\): long/);
assert.match(consoleSource, /deRfun consoleArenaAlloc\(long needBits\): long/);
assert.match(consoleSource, /deRfun consoleArenaFree\(long base, long bitsIn\): void/);
assert.match(consoleSource, /deRfun consoleGrowOut\(ConsoleSlot view, long need\): long/);
assert.match(consoleSource, /deRfun consoleGrowScroll\(ConsoleSlot view\): long/);
assert.ok(consoleSource.includes("new array[ConsoleSlot](ConsoleInitialSlots)"));
assert.ok(consoleSource.includes("new array[long](ConsoleInitialOut)"));
assert.ok(consoleSource.includes("consoleRegionNeed"));
assert.ok(consoleSource.includes("consoleAdaptSize"), "控制台支持列宽/行数变化迁移");
assert.ok(!consoleSource.includes("MachineConsoleCols"), "控制台主路径不再使用固定 160 列");
assert.ok(!consoleSource.includes("MachineConsoleRows"), "控制台主路径不再使用固定 48 行");
assert.ok(scrollSource.includes("conScrollBindLayout"), "回滚按调用方容量绑定");
assert.ok(scrollSource.includes("conScrollResizeBase"), "回滚屏幕区搬移保留行环");
assert.ok(!scrollSource.includes("conScrollBind("), "旧固定 160×128 回滚入口退役");
assert.ok(!scrollSource.includes("const long ConScrollCap = 128L"), "回滚不再固定 128 行");
for (const key of [
  "ConsoleCols", "ConsoleRows", "ConsoleStateBits", "ConsoleGridEndBits", "ConsoleCommBaseBits",
  "ConsoleCommStrideBits", "ConsoleAttrBaseBits", "ConsoleAttrEndBits", "GridBaseBits", "GridBits",
  "GridEndBits", "GridStateEndBits", "CommBaseBits", "CommEndBits", "AttrBaseBits", "AttrEndBits",
  "MemSlotTableOriginBits", "MemBodiesEndBits", "MemSlots", "MemCapBytes",
]) {
  assert.ok(!constants.has(key), `fixed console layout constant retired: ${key}`);
}
assert.ok(!("memSlots" in base.kernel), "MachineSpec has no fixed memory-file slot count");
assert.ok(!("memCapBytes" in base.kernel), "MachineSpec has no fixed memory-file slot size");
assert.ok(!("cols" in base.console) && !("rows" in base.console), "MachineSpec has no fixed 160×48 console geometry");
assert.ok(!("gridEndBits" in base.console) && !("attrEndBits" in base.console), "MachineSpec has no fixed console grid/attr array");
assert.ok(constants.has("ConsoleArenaOriginBits") && constants.has("ConsoleArenaBits") && constants.has("ConsoleArenaEndBits"));
assert.ok(current.consoleArenaOriginBits >= current.vfsEndBits);
assert.equal(current.consoleArenaEndBits, current.consoleArenaOriginBits + current.consoleArenaBits);
assert.equal(current.consoleArenaEndBits, current.compilerSpAtBits + current.residentCore * current.slotBits);
assert.ok(current.consoleArenaBits >= 1024 * 1024, "console arena holds growth probes");
for (const file of ["Fs/console.obr", "Sys/session.obr", "Proc/terminals.obr", "Fs/fd.obr", "Fs/termtheme.obr", "Fs/conline.obr", "Fs/vfs/Node.obr", "Fs/vfs/Init.obr", "Sys/auth.obr"]) {
  assert.ok(!code(file).includes("ConsoleCapacity"), `${file} no longer references fixed ConsoleCapacity`);
}
assert.ok(code("Sys/session.obr").includes("sessionSlots(long need)"));
assert.ok(code("Proc/terminals.obr").includes("terminalTables(long need)"));
assert.ok(code("Proc/terminals.obr").includes("terminalBase(long slot)"));
assert.ok(code("Proc/terminals.obr").includes("MachineTaskPoolLimitBits"));
assert.ok(code("Proc/terminals.obr").includes("terminalBump(long mode, long value)"));
assert.ok(code("Fs/vfs/Node.obr").includes("consoleCapacity() * 56L"));
assert.ok(code("Fs/vfs/Init.obr").includes("consoleCapacity() * 56L"));
assert.ok(code("Fs/fd.obr").includes("index >= consoleCapacity()"));
assert.ok(code("Fs/console.obr").includes("consoleCapacityCheck"));
assert.ok(code("Test/bench.obr").includes("if (mode == 9L) { return consoleCapacityCheck(); }"));
assert.ok(!code("Test/conscroll-check.obr").includes("conScrollBind("));
/* 管道槽表与单管数据环按需倍增；旧固定 64 条/64 KiB 监督槽区和 4 KiB 阈值退出主路径。 */
const pipeSource = code("Fs/pipe.obr");
const pipeHeader = code("Fs/pipe.mr");
assert.match(pipeSource, /deRfun pipeSlots\(long need\)/);
assert.match(pipeSource, /deRfun pipeGrow\(PipeBuffer ring, long need\)/);
assert.ok(pipeSource.includes("new array[PipeBuffer](PipeInitialSlots)"));
assert.ok(pipeSource.includes("kernelArenaAlloc(nextCap * 8L)"));
assert.ok(pipeHeader.includes("const long PipeInitialSlots = 8L;"));
assert.ok(pipeHeader.includes("const long PipeInitialOctets = 8192L;"));
assert.ok(!pipeHeader.includes("65536L"));
assert.ok(!pipeSource.includes("MachinePipeCount"));
assert.ok(!pipeSource.includes("MachineMemSlotTableOriginBits"));
assert.ok(!pipeSource.includes("PipeOctets"));
assert.ok(!pipeSource.includes("count <= 4096L"));
assert.ok(!pipeSource.includes("new array[PipeBuffer](64)"));
for (const key of ["PipeCount", "PipeStrideBits", "PipeBaseBits", "PipeBytes", "PipeDataBaseBits", "PipeDataBytes"]) {
  assert.ok(!constants.has(key), `fixed pipe layout constant retired: ${key}`);
}
assert.equal(current.devBaseBits, current.stackAtBits + current.pathDepth * 64);
/* PTY 槽表和输入/行/输出缓冲按需倍增；启动不预分配旧固定容量。 */
const pttySource = code("Fs/ptty.obr");
assert.match(pttySource, /deRfun pttySlots\(long need\)/);
assert.match(pttySource, /deRfun pttyGrowIn\(/);
assert.match(pttySource, /deRfun pttyGrowOut\(/);
assert.match(pttySource, /deRfun pttyGrowLine\(/);
assert.ok(!pttySource.includes("new array[long](1024)"), "PTY 输入环不再启动固定 1024");
assert.ok(!pttySource.includes("new array[long](2048)"), "PTY 输出环不再启动固定 2048");
assert.ok(pttySource.includes("while (opened < 260L)"), "内核自检实际越过旧 256 槽上限");
assert.ok(current.consoleArenaEndBits <= current.compilerSpAtBits + current.residentCore * current.slotBits);
assert.equal(current.windowBits, 4194304);
assert.equal(current.windowPerCore * current.userCores.length, 520);
assert.match(code("Exec/spawn.obr"), /MachineWindowArgBlockBits/);
assert.match(code("Exec/loader.obr"), /MachineDataFloorBits \+ core \* MachineSlotBits/);
assert.ok(current.taskPoolBits / current.largeRegionBits >= 16, "任务池仍容得下远超 8 块终端区");

/* BringupSpec：TrapCtl 总大小/对齐/字段位地址/生成物一致。 */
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

/* VFS 本地正文池不能缩回 64 KiB；Node.obr 必须有按需增长入口。 */
const vfsNodeSource = fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel/Fs/vfs/Node.obr"), "utf8");
const poolCap = vfsNodeSource.match(/vfsPoolCapOctets\(\): long \{\s*return (\d+)L;/u);
assert.ok(poolCap !== null, "vfsPoolCapOctets 缺失");
assert.ok(Number(poolCap[1]) >= 1048576, "VFS 本地正文池小于 1 MiB");
assert.match(vfsNodeSource, /vfsEnsureCapacity/u);

console.log("machine-layout: ram-independent CPU constants ok");
