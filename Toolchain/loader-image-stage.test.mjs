/** Generated image-stage bounds and content-sensitive parsing of real ZBIN images. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { derive } from "./gen-machine-layout.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const spec = JSON.parse(fs.readFileSync(path.join(repo, "ZerOS-PRO/Hardware/Machine/MachineSpec.json"), "utf8"));
const layout = derive(spec);
const header = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Mm/machine.mr"), "utf8");
const constants = new Map([...header.matchAll(/^const long Machine(\w+) = (\d+)L;/gm)].map(([, name, value]) => [name, Number(value)]));
const address = (name) => constants.get(`${name}Bytes`);
const start = address("ImageStageOrigin");
const span = address("ImageStage");
const scratch = address("ImageStageScratch");
const cacheStart = address("LoaderCacheOrigin");
const cacheLength = address("LoaderCache");
const usable = address("TaskPoolUsableOrigin");
assert.equal(layout.imageStageOctets, 64 * 1024 * 1024);
assert.equal(layout.imageBudgetOctets, layout.imageStageOctets);
assert.equal(span, layout.imageStageOctets);
assert.equal(scratch, 4096);
assert.equal(start, address("TaskPoolOrigin"));
assert.equal(start, address("MapArenaEnd"));
assert.ok(start >= address("DataFloor") + layout.coreCount * address("Slot"));
assert.equal(cacheStart, start + span + scratch);
assert.equal(usable, cacheStart + cacheLength);
assert.ok(usable <= address("TaskPoolLimit"));
for (const [origin, end] of [[address("SupervisorOrigin"), address("SupervisorSlotEnd")],
  [address("NasHold"), address("NasHold") + layout.nasHoldOctets]]) {
  assert.ok(usable <= origin || start >= end, "staging and cache cannot overlap supervisor or NAS");
}
const reduced = structuredClone(spec);
reduced.kernel.imageStageOctets = 2 * 1024 * 1024;
assert.throws(() => derive(reduced), /映像暂存小于有效映像预算/);
reduced.kernel.imageStageOctets = layout.imageStageOctets;
reduced.kernel.imageBudgetOctets = 32 * 1024 * 1024;
assert.throws(() => derive(reduced), /有效映像预算小于 64 MiB 矩阵上限/);
const smaller = structuredClone(spec);
smaller.ram.unitCount = 640;
const shrunk = derive(smaller);
assert.equal(shrunk.imageStageOriginBits, start * 8);
assert.equal(shrunk.loaderCacheOriginBits, cacheStart * 8);
assert.ok(shrunk.taskPoolLimitBits >= usable * 8);

const { outputFiles } = await build({ stdin: {
  contents: 'export { ZerOS } from "./Native/ImageContract";', resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu"),
}, bundle: true, write: false, format: "esm", platform: "node" });
const { ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const { createImageParseCache, inspectImage, ImageBudgetOctets } = ZerOS.Hardware.Cpu;
assert.equal(Number(ImageBudgetOctets), layout.imageBudgetOctets);
const compiler = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "loader-image-stage-"));
try {
  function replace(value) {
    fs.writeFileSync(path.join(work, "image.obr"), `#VERSION 2\ndeRfun main(): int { return ${value}; }\n`);
    execFileSync(compiler, ["image.obr", "-I", path.join(repo, "Compiler/ObrCompiler/lib"), "-driver", "-o", "image.zo"], { cwd: work, windowsHide: true });
    fs.utimesSync(path.join(work, "image.zo"), 0, 0);
    return fs.readFileSync(path.join(work, "image.zo"));
  }
  const cache = createImageParseCache();
  const original = replace(3);
  const image = inspectImage(original, { role: "driver", cache });
  assert.equal(image.kind, 3);
  assert.throws(() => inspectImage(original, { role: "exec", cache }), /ZBIN_ROLE.*driver/);
  assert.equal(cache.stats().hits, 1, "cache hit must still enforce the requested role");
  const changed = replace(4);
  assert.equal(original.length, changed.length);
  assert.notDeepEqual(original, changed);
  inspectImage(changed, { role: "driver", cache });
  assert.equal(cache.stats().misses, 2, "same path/size/mtime with new content must be parsed again");
  assert.throws(() => inspectImage(changed, { role: "driver", cache, maxEffectiveImageBytes: image.effectiveImageBytes - 1n }), /IMAGE_SIZE_LIMIT.*effective imageBytes/);
  assert.equal(cache.stats().hits, 2, "cache hit must still enforce the requested budget");
  console.log("loader-image-stage: generated 64 MiB reservation and real ZBIN cache role/budget checks");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
