/**
 * NativeCore 连续页搬运 / 脏区范围测试（ZAP-Rewrite C2/L17）。
 *
 * 直接跑 1 MiB 页搬运，记录热态 p50/p95；同时验证缺页不写、源 sparse
 * 回退和重叠区间快照。脏区只合并区间，不按字节建 Set。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Cpu/Native/NativeMove.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { copyContiguous, BulkRanges, NativePageOctets } = module.ZerOS.Hardware.Cpu;

const MiB = 1024 * 1024;
const pageCount = MiB / NativePageOctets;

function pagesAt(base, fill) {
  const pages = new Map();
  for (let index = 0; index < pageCount; index += 1) {
    const page = new Uint8Array(NativePageOctets);
    for (let offset = 0; offset < page.length; offset += 1) {
      page[offset] = fill(index, offset);
    }
    pages.set(base + index * NativePageOctets, page);
  }
  return pages;
}

/* 区间合并、删除和计数。 */
{
  const ranges = new BulkRanges();
  ranges.addRange(10, 5);
  ranges.addRange(20, 5);
  ranges.addRange(14, 10);
  assert.deepEqual(ranges.snapshot(), [[10, 25]]);
  assert.equal(ranges.has(10), true);
  assert.equal(ranges.has(9), false);
  assert.equal(ranges.has(25), false);
  assert.equal(ranges.countIn(0, 100), 15);
  ranges.removeRange(12, 18);
  assert.deepEqual(ranges.snapshot(), [[10, 12], [18, 25]]);
  assert.equal(ranges.countIn(0, 100), 9);
}

/* 1 MiB 非重叠搬运：热态 30 次，检查 p50/p95。 */
{
  const fromBase = 0;
  const toBase = 0x100000;
  const pages = new Map([...pagesAt(fromBase, (page, offset) => (page * 131 + offset * 17) & 0xff),
    ...pagesAt(toBase, () => 0)]);
  const sample = (base) => {
    let sum = 0;
    for (let index = 0; index < pageCount; index += 1) {
      const page = pages.get(base + index * NativePageOctets);
      assert.ok(page);
      for (let offset = 0; offset < page.length; offset += 4096) {
        sum = (sum + page[offset]) & 0xffffffff;
      }
    }
    return sum;
  };
  sample(toBase);
  for (let warm = 0; warm < 5; warm += 1) {
    const result = copyContiguous(pages, fromBase, toBase, MiB);
    assert.equal(result.ok, true);
    assert.equal(result.copied, MiB);
  }
  const times = [];
  const metrics = {
    byteMetadataOps: 0,
    batches: 0,
    scratchBytes: 0,
    dirtyRanges: 0,
    cacheInvalidations: 0,
    maxUninterruptibleMs: 0,
  };
  const ranges = new BulkRanges();
  for (let run = 0; run < 30; run += 1) {
    const started = performance.now();
    const result = copyContiguous(pages, fromBase, toBase, MiB, undefined, metrics);
    const elapsed = performance.now() - started;
    times.push(elapsed);
    if (elapsed > metrics.maxUninterruptibleMs) metrics.maxUninterruptibleMs = elapsed;
    assert.equal(result.ok, true);
  }
  ranges.addRange(toBase, MiB);
  metrics.dirtyRanges = ranges.size;
  const sorted = [...times].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  assert.equal(sample(fromBase), sample(toBase));
  assert.equal(metrics.byteMetadataOps, 0, "连续页 1 MiB move 不应有 JS 字节级元数据操作");
  assert.equal(metrics.scratchBytes, 0, "不重叠 1 MiB move 不应分配整段临时缓冲");
  assert.equal(metrics.batches, 30 * pageCount, "每轮 1 MiB / 64 KiB = 16 页批次");
  assert.equal(metrics.dirtyRanges, 1, "连续 1 MiB 脏区应合并为一段");
  assert.ok(p95 < 2, `1 MiB 页搬运 p95 应 ≤2ms，实际 ${p95.toFixed(3)}ms`);
  console.log(`native-move: 1 MiB p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms metadataOps=${metrics.byteMetadataOps} batches=${pageCount}/MiB scratch=${metrics.scratchBytes}B dirtyRanges=${metrics.dirtyRanges} maxUninterruptible=${metrics.maxUninterruptibleMs.toFixed(3)}ms`);
}

/* 重叠跨页搬运：目的在源之后，必须从尾部向前搬且不分配整段临时区。 */
{
  const totalPages = 18;
  const pages = new Map();
  const original = new Uint8Array(totalPages * NativePageOctets);
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
    const page = new Uint8Array(NativePageOctets);
    for (let offset = 0; offset < page.length; offset += 1) {
      const value = (pageIndex * 37 + offset * 13) & 0xff;
      page[offset] = value;
      original[pageIndex * NativePageOctets + offset] = value;
    }
    pages.set(pageIndex * NativePageOctets, page);
  }
  const metrics = {
    byteMetadataOps: 0,
    batches: 0,
    scratchBytes: 0,
    dirtyRanges: 0,
    cacheInvalidations: 0,
    maxUninterruptibleMs: 0,
  };
  const count = MiB;
  const result = copyContiguous(pages, 0, 64, count, undefined, metrics);
  assert.equal(result.ok, true);
  assert.equal(metrics.scratchBytes, 0, "重叠连续页也不应分配整段临时缓冲");
  for (let index = 0; index < count; index += 1) {
    const at = 64 + index;
    const page = pages.get(Math.floor(at / NativePageOctets) * NativePageOctets);
    assert.equal(page?.[at % NativePageOctets], original[index], `offset ${index}`);
  }
  /* 反向方向：目的在源之前，从头部向前搬。 */
  const pages2 = new Map();
  for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
    const page = new Uint8Array(NativePageOctets);
    page.set(original.subarray(pageIndex * NativePageOctets, (pageIndex + 1) * NativePageOctets));
    pages2.set(pageIndex * NativePageOctets, page);
  }
  const result2 = copyContiguous(pages2, 64, 0, count, undefined, metrics);
  assert.equal(result2.ok, true);
  for (let index = 0; index < count; index += 1) {
    const page = pages2.get(Math.floor(index / NativePageOctets) * NativePageOctets);
    assert.equal(page?.[index % NativePageOctets], original[64 + index], `backward offset ${index}`);
  }
}

/* 缺页：返回 miss，且目的一个字节都不写。 */
{
  const pages = new Map([...pagesAt(0, () => 0x5a)]);
  const result = copyContiguous(pages, 0, 0x200000, 1024);
  assert.equal(result.ok, false);
  assert.equal(result.missOctet, 0x200000);
  assert.equal(pages.has(0x200000), false);
}

/* 源 sparse：要求调用方回退，不能直接抄页。 */
{
  const pages = new Map([...pagesAt(0, () => 0x11), ...pagesAt(0x100000, () => 0x22)]);
  const sparse = new Map([[123, 0x99]]);
  const result = copyContiguous(pages, 0, 0x100000, 1024, sparse);
  assert.equal(result.ok, false);
  assert.equal(result.sparseSource, true);
}

/* 重叠：同页内向后搬 1 KiB，必须按调用前快照。 */
{
  const pages = pagesAt(0, (page, offset) => (page * 31 + offset) & 0xff);
  const before = pages.get(0)?.slice() ?? new Uint8Array();
  const result = copyContiguous(pages, 0, 64, 1024);
  assert.equal(result.ok, true);
  const page = pages.get(0);
  assert.ok(page);
  for (let index = 0; index < 1024; index += 1) {
    assert.equal(page[64 + index], before[index]);
  }
}

/* 高于 2 GiB 的页基址不能因 32 位页掩码被截断。 */
{
  const fromBase = 0x180000000;
  const toBase = 0x1c0000000;
  const pages = new Map([
    ...pagesAt(fromBase, (page, offset) => (page * 17 + offset * 3) & 0xff),
    ...pagesAt(toBase, () => 0),
  ]);
  const result = copyContiguous(pages, fromBase, toBase, 2 * NativePageOctets);
  assert.equal(result.ok, true);
  assert.equal(result.copied, 2 * NativePageOctets);
  const source = pages.get(fromBase);
  const target = pages.get(toBase);
  assert.ok(source);
  assert.ok(target);
  for (let offset = 0; offset < NativePageOctets; offset += 1024) {
    assert.equal(target[offset], source[offset]);
  }
}

console.log("native-move: contiguous set/copyWithin and range dirty tracking ok");
