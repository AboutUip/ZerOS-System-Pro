/**
 * L59 + W16: image staging/cache layout.
 * - the stage owns the start of the task pool and holds the full 64 MiB image budget
 * - the loader cache moved out of the supervisor slot tail into its own task-pool arena
 * - cache hits are content-keyed (hash + size), not path/mtime keyed
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { derive } from "./gen-machine-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const specPath = path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.json");
const base = JSON.parse(fs.readFileSync(specPath, "utf8"));
const layout = derive(base);

assert.equal(base.compiler.imageStageOctets, 67108864, "image stage is 64 MiB");
assert.equal(base.compiler.imageBudgetOctets, 67108864, "effective imageBytes budget is 64 MiB");
assert.equal(layout.imageStageOctets, 67108864);
assert.equal(layout.imageBudgetOctets, 67108864);
assert.equal(layout.imageStageBits, 67108864 * 8);
assert.equal(layout.imageStageScratchBits, 32768);
assert.equal(layout.imageStageOriginBits % 8, 0);
assert.equal(layout.imageStageOriginBits, layout.taskPoolOriginBits);
assert.equal(layout.imageStageOriginBits, layout.mapArenaEndBits);
assert.equal(layout.loaderCacheOriginBits, layout.imageStageOriginBits + layout.imageStageBits + layout.imageStageScratchBits);
assert.equal(layout.loaderCacheSlots, 6);
assert.equal(layout.loaderCacheSlotOctets, 1048576);
assert.equal(layout.loaderCacheImageBits, 8388608);
assert.equal(layout.loaderCacheMetaBits, 66048);
assert.equal(layout.loaderCacheHeaderBits, 396288);
assert.equal(layout.loaderCacheBits, layout.loaderCacheHeaderBits + layout.loaderCacheSlots * layout.loaderCacheImageBits);
assert.equal(layout.taskPoolUsableOriginBits, layout.loaderCacheOriginBits + layout.loaderCacheBits);
assert.ok(layout.imageStageOriginBits >= layout.dataFloorBits + layout.coreCount * layout.slotBits);
assert.ok(layout.imageStageBits >= layout.imageBudgetOctets * 8);
assert.equal(layout.imageStageOriginBits, 6443499520);
assert.equal(layout.loaderCacheOriginBits, 6980403200);
assert.equal(layout.loaderCacheBits, 50727936);
assert.equal(layout.taskPoolUsableOriginBits, 7031131136);
assert.ok(layout.taskPoolUsableOriginBits <= layout.taskPoolLimitBits);
assert.ok(layout.loaderCacheOriginBits > layout.imageStageOriginBits);

const stageStart = layout.imageStageOriginBits;
const stageEnd = stageStart + layout.imageStageBits;
const scratchStart = stageEnd;
const scratchEnd = scratchStart + layout.imageStageScratchBits;
const cacheStart = layout.loaderCacheOriginBits;
const cacheEnd = cacheStart + layout.loaderCacheBits;
const nasStart = layout.nasHoldBits;
const nasEnd = nasStart + layout.nasHoldOctets * 8;
const supervisorStart = layout.supervisorOriginBits;
const supervisorEnd = layout.supervisorSlotEndBits;
const mapStart = layout.mapArenaOriginBits;
const mapEnd = layout.mapArenaEndBits;
const coresEnd = layout.dataFloorBits + layout.coreCount * layout.slotBits;
assert.equal(cacheStart, scratchEnd, "cache arena starts right after the 4 KiB scratch");
assert.ok(layout.taskPoolUsableOriginBits >= cacheEnd, "task pool usable origin follows the cache arena");
assert.ok(stageStart >= coresEnd && stageStart >= supervisorEnd, "image stage is outside all core slots");
assert.ok(stageStart >= mapEnd, "image stage is outside the linear-map arena");
assert.ok(stageEnd <= layout.taskPoolLimitBits, "image stage stays before the compat tail");
assert.ok(stageEnd <= scratchEnd && scratchEnd <= layout.taskPoolLimitBits);
assert.ok(cacheEnd <= layout.taskPoolLimitBits, "loader cache arena stays before the compat tail");
assert.ok(stageEnd <= nasStart || stageStart >= nasEnd, "image stage does not overlap NAS hold");
assert.ok(cacheEnd <= nasStart || cacheStart >= nasEnd, "loader cache arena does not overlap NAS hold");
assert.ok(stageStart >= supervisorEnd || stageEnd <= supervisorStart, "image stage does not overlap supervisor slot");
assert.ok(cacheStart >= supervisorEnd || cacheEnd <= supervisorStart, "loader cache arena does not overlap supervisor slot");
assert.ok(stageStart >= mapEnd || stageEnd <= mapStart, "image stage does not overlap map arena");
assert.ok(cacheStart >= mapEnd || cacheEnd <= mapStart, "loader cache arena does not overlap map arena");
assert.ok(layout.taskPoolUsableOriginBits > cacheStart, "terminal/task pool bump starts after the loader cache");

/* Shrinking the stage or budget below the 64 MiB matrix is rejected at derive time. */
const smallStage = structuredClone(base);
smallStage.compiler.imageStageOctets = 2097152;
assert.throws(() => derive(smallStage), /映像暂存小于有效映像预算/);
const smallBudget = structuredClone(base);
smallBudget.compiler.imageBudgetOctets = 33554432;
assert.throws(() => derive(smallBudget), /有效映像预算小于 64 MiB 矩阵上限/);

/* Lower RAM keeps the stage/cache positions and still fits the task pool. */
const smaller = structuredClone(base);
smaller.ram.unitCount = 640;
const shrunk = derive(smaller);
assert.equal(shrunk.imageStageOriginBits, layout.imageStageOriginBits);
assert.equal(shrunk.imageStageBits, layout.imageStageBits);
assert.equal(shrunk.loaderCacheOriginBits, layout.loaderCacheOriginBits);
assert.ok(shrunk.taskPoolLimitBits >= shrunk.taskPoolUsableOriginBits);

const loader = read("ZerOS-PRO/Kernel/Exec/loader.obr");
const loaderMr = read("ZerOS-PRO/Kernel/Exec/loader.mr");
const dynbind = read("ZerOS-PRO/Kernel/Exec/dynbind.obr");
const terminals = read("ZerOS-PRO/Kernel/Proc/terminals.obr");
const charge = read("ZerOS-PRO/Kernel/Mm/charge.obr");
const termface = read("ZerOS-PRO/Kernel/Fs/termface.obr");
const ptty = read("ZerOS-PRO/Kernel/Fs/ptty.obr");
const nas = read("Compiler/ObrCompiler/lib/obr/sys/nas.obr");
const bench = read("ZerOS-PRO/Kernel/Test/bench.obr");
const windowCheck = read("ZerOS-PRO/Hardware/Cpu/Test/KernelWindowCheck.ts");
const generatedTs = read("ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts");
const generatedHpp = read("Compiler/ObrCompiler/src/codegen/Layout.generated.hpp");

assert.match(loader, /deRfun loaderImageAt\(\): long \{\s*return MachineImageStageOriginBits;\s*\}/);
assert.match(loader, /deRfun loaderScratchAt\(\): long \{\s*return MachineImageStageOriginBits \+ MachineImageStageBits;\s*\}/);
assert.match(loader, /deRfun loaderImageBudget\(\): long \{\s*return MachineImageBudgetOctets;\s*\}/);
assert.match(loader, /deRfun loaderCacheBase\(\): long \{\s*return MachineLoaderCacheOriginBits;\s*\}/);
assert.ok(!loader.includes("MachineNasHoldBits"), "loader cache no longer borrows the supervisor tail/NAS hold area");
assert.ok(!loader.includes("33554432L"), "loader no longer has a fixed 32 MiB image literal");
assert.ok(!loader.includes("statStamp"), "loader cache no longer keys on path modification time");
assert.match(loader, /const long LoaderCacheSlots = MachineLoaderCacheSlots;/);
assert.match(loader, /const long LoaderCacheImageBits = MachineLoaderCacheImageBits;/);
assert.match(loader, /const long LoaderCacheOctets = MachineLoaderCacheSlotOctets;/);
assert.doesNotMatch(loader, /(?:fastBytes|fileSize|bytes)\s*[<>]=?\s*LoaderCacheImageBits/, 'NAS lengths are octets, not bit addresses');
assert.match(loader, /fastBytes <= LoaderCacheOctets/, 'oversized programs use staging without overlapping adjacent slots');
assert.match(loader, /const long LoaderCacheMetaBits = MachineLoaderCacheMetaBits;/);
assert.match(loader, /const long LoaderCacheHeaderBits = MachineLoaderCacheHeaderBits;/);
assert.match(loader, /deRfun loaderContentHash\(long base, long bytes\): long/);
assert.match(loader, /deRfun loaderCacheFind\(long hash, long size\): long/);
assert.match(loader, /deRfun loaderCacheSave\(long hash, long size, long pathLen, long slot\): void/);
assert.match(loader, /loaderCacheFind\(hash, bytes\)/);
assert.match(loader, /imagecheckValidAt\(base, size, ImagecheckRoleExec\)/);
assert.match(loader, /MachineImageBudgetOctets/);
assert.match(loaderMr, /deRfun loaderScratchAt\(\): long;/);
assert.match(loaderMr, /deRfun loaderImageBudget\(\): long;/);
assert.match(loader, /deRfun loaderStageCheck\(\): long/);
assert.match(loader, /loaderReadString\("\/tmp\/l59large", &size\)/);
assert.equal(loader.includes("/temp/l59large"), false, "large loader stage fixture uses /tmp");
assert.match(loader, /loaderStageByte\(base, 15087432L\)/);
assert.match(loader, /loaderStageByte\(base, 16316416L\)/);
assert.ok(!dynbind.includes("loaderImageAt() - 32768L"), "dyn scratch moved off the old pre-stage address");
assert.match(dynbind, /return loaderScratchAt\(\);/);
assert.match(dynbind, /MachineImageBudgetOctets/);
assert.match(dynbind, /imagecheckValidAt\(base, bytes, ImagecheckRoleLibrary\)/);
const dynPathAt = Number(/const long DynPathAt = (\d+)L;/.exec(dynbind)[1]);
assert.ok(dynPathAt + 64 + (10 + 64) * 8 <= layout.imageStageScratchBits, "dynamic path scratch fits beside stage");
assert.ok(!terminals.includes("MachineTaskPoolOriginBits"), "terminals allocate after the reserved stage/cache");
assert.match(terminals, /if \(next == 0L\) \{ next = MachineTaskPoolUsableOriginBits; \}/);
assert.match(terminals, /at < MachineTaskPoolUsableOriginBits/);
assert.match(charge, /procWindowPages\(\)/);
assert.doesNotMatch(charge, /MachineSlotBits|procByCore\(/, 'charge unique windows and fork snapshots, independently of core assignment');
assert.ok(!termface.includes("MachineWindowLimitBits"), "font staging uses the dedicated image stage");
assert.match(termface, /long base = MachineImageStageOriginBits;/);
assert.match(termface, /size > MachineImageStageBits \/ 8L/);
assert.ok(!ptty.includes("MachineWindowLimitBits"));
assert.match(ptty, /long bigByte = MachineImageStageOriginBits \/ 8L;/);
assert.match(nas, /return 796523072L;/);
assert.ok(nas.includes("不再与用户映像暂存或装入缓存挤在一起"));
assert.match(bench, /if \(mode == 11L\) \{ return loaderStageCheck\(\); \}/);
assert.ok(windowCheck.includes("映像暂存小于有效 imageBytes 预算"));
assert.ok(windowCheck.includes("有效 imageBytes 预算小于 64 MiB 矩阵上限"));
assert.ok(windowCheck.includes("装入缓存起点没有接在映像暂存与名字暂存之后"));
assert.ok(windowCheck.includes("任务池可用起点没有接在装入缓存之后"));
assert.ok(windowCheck.includes("装入缓存仍借用监督核槽尾"));
assert.ok(windowCheck.includes("用户映像暂存仍挤在监督核槽尾"));
assert.ok(!windowCheck.includes("SlotImageBits") && !windowCheck.includes("slotImageBits"));
assert.match(generatedTs, /export const ImageStageOriginBits = 6443499520;/);
assert.match(generatedTs, /export const ImageStageOctets = 67108864;/);
assert.match(generatedTs, /export const ImageBudgetOctets = 67108864;/);
assert.match(generatedTs, /export const ImageStageBits = 536870912;/);
assert.match(generatedTs, /export const ImageStageScratchBits = 32768;/);
assert.match(generatedTs, /export const LoaderCacheOriginBits = 6980403200;/);
assert.match(generatedTs, /export const LoaderCacheBits = 50727936;/);
assert.match(generatedTs, /export const TaskPoolUsableOriginBits = 7031131136;/);
assert.match(generatedTs, /export const SupervisorTailBits = 130531328;/);
assert.match(generatedHpp, /constexpr long long kImageStageOriginBits = 6443499520LL;/);
assert.match(generatedHpp, /constexpr int kImageBudgetOctets = 67108864;/);
assert.match(generatedHpp, /constexpr int kImageStageScratchBits = 32768;/);
assert.match(generatedHpp, /constexpr long long kLoaderCacheOriginBits = 6980403200LL;/);
assert.match(generatedHpp, /constexpr long long kTaskPoolUsableOriginBits = 7031131136LL;/);

/* Content-keyed cache model: replacing a library with identical path/size/mtime still misses. */
function contentHash(bytes) {
  let first = 5381;
  let second = 52711;
  for (const raw of bytes) {
    const value = raw & 0xff;
    first = (first * 131 + value) % 1000000007;
    second = (second * 137 + value) % 1000000009;
  }
  return first * 1000000009 + second;
}
const oldLibrary = Uint8Array.from([0x5a, 0x50, 0x42, 0x31, 3, 0, 1, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0xf4, 0xf4]);
const newLibrary = Uint8Array.from([0x5a, 0x50, 0x42, 0x31, 3, 0, 1, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0xf4, 0xf0]);
assert.equal(oldLibrary.length, newLibrary.length, "replacement keeps same byte length");
assert.notEqual(contentHash(oldLibrary), contentHash(newLibrary), "same path/size/mtime content replacement changes content hash");
assert.equal(contentHash(Uint8Array.from(oldLibrary)), contentHash(oldLibrary), "same content hashes identically");
const slotByHash = new Map();
const firstSlot = contentHash(oldLibrary);
slotByHash.set(firstSlot, oldLibrary);
assert.equal(slotByHash.get(contentHash(newLibrary)), undefined, "new content does not hit the old content-keyed slot");
slotByHash.set(contentHash(newLibrary), newLibrary);
assert.deepEqual([...slotByHash.get(contentHash(newLibrary))], [...newLibrary]);

console.log("loader-image-stage: 64 MiB dedicated stage; content-keyed loader cache arena after scratch; task pool bump follows; supervisor tail/NAS freed");
