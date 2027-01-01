/** MachineSpec: RAM capacity must be independent of slot and task placement. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { derive, deriveTrapCtl } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const specPath = path.resolve(here, "../ZerOS-PRO/Hardware/Machine/MachineSpec.json");
const base = JSON.parse(fs.readFileSync(specPath, "utf8"));
const current = derive(base);

assert.ok(!Object.keys(current).some(k => /^(compiler|compat|vmBrk)/i.test(k)));
for (const section of ['compiler','compat']) assert.throws(()=>derive({...base,[section]:{}}),/retired/);
assert.throws(()=>derive({...base,vm:{...base.vm,brkBaseBytes:0}}),/retired/);
for (const override of [{entryOffsetBytes:1},{entryLimitBytes:base.taskWindow.entryOffsetBytes+56},
  {entryLimitBytes:base.taskWindow.imageOffsetBytes},{imageOffsetBytes:base.taskWindow.quantumBytes},
  {imageOffsetBytes:base.taskWindow.imageOffsetBytes+8},{quantumBytes:base.taskWindow.quantumBytes+8}]) {
  assert.throws(()=>derive({...base,taskWindow:{...base.taskWindow,...override}}),/taskWindow/);
}
assert.throws(()=>derive({...base,vm:{...base.vm,userBaseBytes:1}}),/vm/);
assert.throws(()=>derive({...base,vm:{...base.vm,pageBytes:3072}}),/vm/);
assert.equal(current.addressUnit, "bit");
assert.equal(current.ramBits, current.unitCount * current.unitSizeBytes * 8);
assert.equal(current.ramBytes, current.ramBits / 8);
assert.equal(current.lineBytes, current.lineBits / 8);
assert.ok(current.ramBytes <= current.lineBytes);
assert.equal(current.taskPoolLimitBits,current.ramBits);
assert.ok(current.ramBits <= current.lineBits);
assert.equal(current.taskPoolOriginBits, current.mapArenaEndBits);
assert.equal(current.taskPoolUsableOriginBits % 64,0);
assert.equal(current.taskPoolBits, current.taskPoolLimitBits - current.taskPoolOriginBits);
assert.equal(current.largeRegionBits, current.largeRegionOctets * 8);
assert.ok(current.mapArenaEndBits - current.mapArenaOriginBits >= current.fontFileOctetsMax * 8);
assert.ok(current.taskPoolBits >= current.largeRegionBits);

/* 640 x 2 MiB, unchanged physical slot boundaries. */
const smaller = structuredClone(base);
smaller.ram.unitCount = 640;
const shrunk = derive(smaller);
assert.equal(shrunk.lineBits, current.lineBits);
assert.equal(shrunk.slotBits, current.slotBits);
assert.equal(shrunk.addressBits, current.addressBits);
assert.equal(shrunk.dataFloorBits, current.dataFloorBits);
assert.equal(shrunk.taskEntryOffsetBytes,current.taskEntryOffsetBytes);
assert.equal(shrunk.taskEntryLimitBytes,current.taskEntryLimitBytes);
assert.equal(shrunk.taskImageOffsetBytes,current.taskImageOffsetBytes);
assert.equal(shrunk.supervisorOriginBits, current.supervisorOriginBits);
assert.equal(shrunk.windowOriginBits, current.windowOriginBits);
assert.equal(shrunk.supervisorSpanBits, current.supervisorSpanBits);
assert.equal(shrunk.taskWindowQuantumBytes,current.taskWindowQuantumBytes);
assert.equal(shrunk.mapArenaEndBits, current.mapArenaEndBits);
assert.equal(shrunk.taskPoolOriginBits, current.taskPoolOriginBits);
assert.notEqual(shrunk.ramBits, current.ramBits);
assert.notEqual(shrunk.taskPoolLimitBits,current.taskPoolLimitBits);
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
assert.equal(wide.taskPoolLimitBits,current.taskPoolLimitBits);
assert.equal(wide.slotBits, current.slotBits);

/* 旧内核中这些检查靠解析单个无参函数；现在逐字段核对整个生成头。
   不把 v1 的 2048 OFD 和 v2 实际采用的 8192 条进程共享表混为一谈。 */
const code = file => fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel", file), "utf8");
const header = code("Mm/machine.mr");
const constants = new Map([...header.matchAll(/^const long Machine(\w+) = (\d+)L;/gm)].map(m => [m[1], Number(m[2])]));
assert.equal(constants.get("AddressBits"), base.addressBits, "physical address width is still in bits");
for (const [name, value] of constants) {
  assert.ok(!name.endsWith("Bits") || name === "AddressBits", `old supervisor address field: ${name}`);
  assert.ok(!/^(?:Compiler|Compat|LegacyRegion)/u.test(name), `old supervisor layout export: ${name}`);
  assert.ok(Number.isSafeInteger(value));
}
assert.equal(constants.get('TaskPoolLimitBytes'), constants.get('RamBytes'));
assert.deepEqual([current.taskEntryOffsetBytes,current.taskEntryLimitBytes,current.taskImageOffsetBytes,current.taskWindowQuantumBytes],
  [1,2,4,8].map(mib=>mib*1024*1024));
for (const name of ['TaskEntryOffsetBytes','TaskEntryLimitBytes','TaskImageOffsetBytes','TaskWindowQuantumBytes']) {
  assert.equal(constants.get(name), current[name[0].toLowerCase()+name.slice(1)]);
}
assert.ok(!constants.has('VmBrkBaseBytes'));
assert.doesNotMatch(code('Mm/vm.obr')+code('Mm/vm.mr'), /vmBrk/i);
assert.equal(constants.get("UserStackStrideBytes"), base.window.userStackBytes);
assert.equal(constants.get("SupervisorOriginBytes"), constants.get("DataFloorBytes") + base.residentCore * constants.get("SlotBytes"));
assert.equal(constants.get("NasHoldBytes") + base.kernel.nasHoldOctets, constants.get("SupervisorSlotEndBytes"));
assert.equal(constants.get("ProcLimit"), current.procLimit);
assert.equal(constants.get("ThreadLimit"), current.threadLimit);
assert.equal(current.fileCount, current.taskCount * 8);
assert.ok(current.procLimit >= 4096, "扩展配置进程容量至少 4096");
assert.ok(current.threadLimit >= 16384, "扩展配置线程容量至少 16384");
assert.ok(current.threadLimit >= current.procLimit);
const procSource = code("Proc/proc.obr");
assert.match(procSource, /static array\[ProcEntry\] table = procGrowSlots\(null, ProcInitialSlots\);/u);
assert.match(procSource, /deRfun procGrowSlots\([^]*?nextCap = cap == 0L \? ProcInitialSlots : cap;[^]*?grown = nextCap \* 2L;[^]*?new array\[ProcEntry\]\(nextCap\)/u,
  "initialize the process table at the initial slot count and grow only as needed");
assert.ok(code("Proc/proc.obr").includes("new array[ThreadEntry](ThreadInitialSlots)"));
assert.ok(code("Proc/proc.obr").includes("deRfun procSlotsFor(long need)"));
assert.ok(code("Proc/proc.obr").includes("deRfun threadSlotsFor(long need)"));
assert.ok(code("Fs/fd.obr").includes("new array[FdTable](FdTableInitialCount)"));
assert.ok(code("Fs/fd.obr").includes("deRfun fdTablesFor(long need)"));
assert.ok(!code("Proc/proc.obr").includes("new array[ProcEntry](MachineProcLimit)"));
assert.ok(!code("Proc/proc.obr").includes("new array[ThreadEntry](MachineThreadLimit)"));
assert.ok(!code("Fs/fd.obr").includes("new array[FdTable](MachineProcLimit)"));
assert.equal(current.fileTableBits, current.fileCount * current.fileStrideBits);
assert.equal(current.ofdTableBits, current.ofdCount * current.ofdStrideBits);
assert.equal(current.ofdBaseBits, current.fileBaseBits + current.fileTableBits);
assert.ok(current.ofdBitsWords * 32 >= current.ofdCount);
assert.equal(current.scratchBaseBits, current.ofdBaseBits + current.ofdTableBits + current.ofdBits);
for (const [table, count] of [["Inode", "Inode"], ["Dentry", "Dentry"], ["Name", "Dentry"], ["File", "File"], ["Ofd", "Ofd"]]) {
  assert.equal(constants.get(`${table}Bytes`), constants.get(`${count}Count`) * constants.get(`${table}StrideBytes`));
}
assert.equal(constants.get("InodeBytes"), 49152);
assert.equal(constants.get("ScratchBaseBytes"), constants.get("OfdBaseBytes") + constants.get("OfdBytes") + constants.get("OfdBitmapBytes"));
assert.equal(constants.get("ScratchSpanBytes"), constants.get("ScratchBytes") + 8);

/* 唯一 MachineSpec 同时承载设备/平台不变量；旧 /2 草案已退出。 */
const draftPath = path.resolve(here, "../ZerOS-PRO/Hardware/Machine/MachineSpec.v2.draft.json");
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
assert.match(consoleSource, /deRfun consoleArenaAlloc\(long \w+\): long/);
assert.match(consoleSource, /deRfun consoleArenaFree\(long base, long \w+\): void/);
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
assert.equal(constants.get("ConsoleArenaOriginBytes") + constants.get("ConsoleArenaBytes"), constants.get("ConsoleArenaEndBytes"));
assert.ok(current.consoleArenaOriginBits >= current.vfsEndBits);
assert.equal(current.consoleArenaEndBits, current.consoleArenaOriginBits + current.consoleArenaBits);
assert.equal(current.consoleArenaBits,base.kernel.arenaBytes*8);
assert.ok(current.consoleArenaBits >= 1024 * 1024, "console arena holds growth probes");
for (const file of ["Fs/console.obr", "Sys/session.obr", "Proc/terminals.obr", "Fs/fd.obr", "Fs/termtheme.obr", "Fs/conline.obr", "Fs/vfs/Node.obr", "Fs/vfs/Init.obr", "Sys/auth.obr"]) {
  assert.ok(!code(file).includes("ConsoleCapacity"), `${file} no longer references fixed ConsoleCapacity`);
}
assert.ok(code("Sys/session.obr").includes("sessionSlots(long need)"));
const terminalRoutes = code("Proc/terminals.obr");
assert.match(terminalRoutes, /terminalRoutes\(long need\): array\[ConsoleRoute\]/);
assert.match(terminalRoutes, /new array\[ConsoleRoute\]\(next\)/, "per-process terminal routing grows on demand");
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
assert.match(pipeSource, /kernelArenaAlloc\(nextCap\)/u);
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
assert.equal(current.consoleArenaEndBits,current.windowLimitBits);
assert.deepEqual(Object.keys(base.window), ["userStackBytes"]);
assert.ok(current.imageStageOctets >= 64 * 1024 * 1024);
assert.ok(current.imageBudgetOctets >= 64 * 1024 * 1024);
assert.ok(current.imageStageOriginBits >= current.taskPoolOriginBits);
assert.ok(current.imageStageOriginBits + current.imageStageBits + current.imageStageScratchBits <= current.loaderCacheOriginBits);
assert.ok(current.loaderCacheOriginBits + current.loaderCacheBits <= current.taskPoolUsableOriginBits,
  "image staging and loader cache cannot overlap the usable task pool");
assert.ok(current.taskPoolBits / current.largeRegionBits >= 16, "任务池仍容得下远超 8 块终端区");

/* BringupSpec：TrapCtl 总大小/对齐/字段位地址/生成物一致。 */
const bringupSpec = JSON.parse(fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Hardware/Machine/BringupSpec.json"), "utf8"));
const trapCtl = deriveTrapCtl(bringupSpec, current);
assert.throws(()=>deriveTrapCtl({...bringupSpec,trapCtl:{...bringupSpec.trapCtl,baseBytes:4096}},current),/TrapCtl/);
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
