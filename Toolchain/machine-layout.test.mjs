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

/* 旧内核中这些检查靠解析单个无参函数；现在逐字段核对整个生成头。
   不把 v1 的 2048 OFD 和 v2 实际采用的 8192 条进程共享表混为一谈。 */
const code = file => fs.readFileSync(path.resolve(here, "../ZerOS-PRO/Kernel", file), "utf8");
const header = code("Mm/machine.mr");
const constants = new Map([...header.matchAll(/^const long Machine(\w+) = (\d+)L;/gm)].map(m => [m[1], Number(m[2])]));
for (const [key, value] of Object.entries(current)) {
  if (typeof value === "number") assert.equal(constants.get(key[0].toUpperCase() + key.slice(1)), value, key);
}
assert.equal(constants.get("MapEndBits"), 4160749568);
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
assert.ok(code("Fs/fd.obr").includes(`new array[OfdSlot](${v2.kernel.ofdCount})`));
assert.ok(code("Fs/fd.obr").includes(`new array[FdSlot](${v2.kernel.fdSoftLimit})`));

/* 网格 + 128 行滚屏 + 管道放在监督核栈下。用户池从映射区之后开始，不覆盖兼容尾。 */
const con = code("Fs/console.mr");
const pipe = code("Fs/pipe.mr");
const literal = (text, key) => {
  const match = text.match(new RegExp("const long " + key + " = ([0-9]+)L;"));
  assert.ok(match, key);
  return Number(match[1]);
};
const consoles = literal(con, "ConsoleCapacity");
const stride = literal(con, "ConStride");
assert.ok(consoles >= 8);
assert.ok(stride >= current.consoleAttrEndBits + 1024 + 128 * 15424);
assert.match(code("Fs/console.obr"), /MachineMemSlotTableOriginBits \+ consoleRoute\(-1L\) \* ConStride/);
assert.match(code("Fs/console.obr"), /gridBase\(\) \+ MachineConsoleAttrBaseBits/);
assert.match(code("Fs/pipe.obr"), /MachineMemSlotTableOriginBits \+ ConStride \* ConsoleCapacity/);
const end = current.memSlotTableOriginBits + stride * consoles + current.pipeCount * literal(pipe, "PipeOctets") * 8;
assert.ok(end <= current.compilerSpAtBits + current.residentCore * current.slotBits);
assert.equal(current.windowBits, 4194304);
assert.equal(current.windowPerCore * current.userCores.length, 200);
assert.match(code("Exec/spawn.obr"), /MachineWindowArgBlockBits/);
assert.match(code("Exec/loader.obr"), /MachineDataFloorBits \+ core \* MachineSlotBits/);
assert.match(code("Proc/terminals.obr"), /MachineTaskPoolLimitBits - MachineTaskPoolOriginBits/);
assert.ok(Math.floor(current.taskPoolBits / consoles / 32768) * 32768 >= current.userSpanBits);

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

console.log("machine-layout: ram-independent CPU constants ok");
