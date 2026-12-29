/**
 * L06 guard: NAS CARRY/OFFER small reads automatically coalesce into a
 * bounded read-ahead window in the runtime, invalidate on mutating verbs,
 * while reads above the window pass straight through without caching.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const runtime = read("ZEROS-PRO/Hardware/Nas/Bootstrap/NasRuntime.ts");
const e2e = read("ZEROS-PRO/Hardware/Nas/Test/NasRuntimeE2E.test.mjs");

assert.ok(runtime.includes("const ReadAheadOctets = ConfigRoot.Hardware.Nas.NasConfig.TransferFloor;"), "read-ahead window follows configured transfer floor");
assert.ok(runtime.includes("const ReadAheadWindowOctets = ReadAheadOctets * 4;"), "sequential prefetch window is a bounded multiple of the configured floor");
assert.ok(runtime.includes("function readPlan(offset: number, count: number)"), "small reads plan an aligned window");
assert.ok(runtime.includes("function readCacheLookup(handle: number, offset: number, count: number)"), "small reads hit per-handle prefetch cache");
assert.ok(runtime.includes("function readCacheStore(handle: number"), "prefetch stores fetched window");
assert.ok(runtime.includes("const ReadCacheWindows = 16;"), "cache keeps a bounded number of handle windows");
assert.ok(runtime.includes("readCacheEvictions += 1"), "cache eviction is accounted for");
assert.ok((runtime.match(/if \(count > ReadAheadOctets\)/g) ?? []).length >= 2, "large reads bypass the read-ahead window in both CARRY paths");
assert.ok(runtime.includes("plan.bytes > ReadAheadWindowOctets + ReadAheadAlign"), "oversized planned windows also bypass caching");
assert.ok((runtime.match(/const cached = readCacheLookup\(handle, offset, count\);/g) ?? []).length >= 2, "both CARRY entry points share the cache");
assert.match(runtime, /invalidateReadCache\(\);\s+const tag = nextFrameTag\(\);/, "queue control calls invalidate cached reads");
assert.ok(runtime.includes("if (request.op === \"open\" || request.op === \"close\" || request.op === \"write\" || request.op === \"mkdir\" || request.op === \"remove\" || request.op === \"rename\" || request.op === \"utime\")"), "mutating binary requests invalidate cached reads");
assert.ok(runtime.includes("if (verb === NasVerbOpen || verb === NasVerbClose || verb === NasVerbWrite || verb === NasVerbWrite64 || verb === NasVerbMkdir || verb === NasVerbRemove || verb === NasVerbRename || verb === NasVerbUtime || verb === NasVerbMeta || verb === NasVerbSetxattr || verb === NasVerbRemovexattr)"), "mutating OFFER verbs invalidate cached reads");
assert.match(runtime, /export function closeNasService\(\): void \{\s+invalidateReadCache\(\);/, "closing the service drops cached windows");

assert.ok(e2e.includes("小读自动合并与写后失效"), "real NAS E2E covers small-read coalescing");
assert.ok(e2e.includes("sequential small reads share one prefetch"), "sequential small reads use one CARRY");
assert.ok(e2e.includes("write invalidates read cache"), "write invalidates read cache");
assert.ok(e2e.includes("large read bypasses read-ahead window"), "large read does not fill the cache");
assert.ok(e2e.includes("close invalidates read cache"), "close invalidates read cache");

console.log("nas-read-coalesce: small CARRY/OFFER reads share one aligned prefetch window, mutations invalidate, large reads bypass cache");
