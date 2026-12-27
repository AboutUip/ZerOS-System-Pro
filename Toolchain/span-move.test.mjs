/**
 * B1 boundary regression: bounded chunked byte-u64 span move planning preserves
 * memmove overlap semantics and never allocates a scratch buffer proportional
 * to the full logical length.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const built = await build({
  entryPoints: [path.join(repo, "ZerOS-PRO/Hardware/Memory/Host/SpanMovePlan.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].contents).toString("base64"));
const { planSpanMove, SpanMoveChunkBytes, SpanMoveCeilBytes } = module.ZerOS.Hardware.Memory;

function applyMove(bytes, fromByte, toByte, length, chunkBytes) {
  const chunks = planSpanMove(BigInt(fromByte), BigInt(toByte), length, chunkBytes);
  const scratch = new Uint8Array(Math.min(chunkBytes, length));
  for (const chunk of chunks) {
    assert.ok(chunk.count >= 1 && chunk.count <= scratch.length, "chunk bounded by scratch");
    const from = Number(chunk.from);
    const to = Number(chunk.to);
    scratch.set(bytes.subarray(from, from + chunk.count), 0);
    bytes.set(scratch.subarray(0, chunk.count), to);
  }
  return chunks;
}

for (const chunkBytes of [1, 3, 7, 16, 1024]) {
  const source = Uint8Array.from({ length: 32 }, (_, index) => index * 7 + 1);
  for (const [fromByte, toByte, length] of [[8, 12, 16], [12, 8, 16], [0, 0, 16], [4, 24, 8]]) {
    const actual = source.slice();
    const expected = source.slice();
    expected.copyWithin(toByte, fromByte, fromByte + length);
    applyMove(actual, fromByte, toByte, length, chunkBytes);
    assert.deepEqual(Array.from(actual), Array.from(expected), `overlap ${fromByte}->${toByte} len=${length} chunk=${chunkBytes}`);
  }
}

/* Backward overlapped destination must schedule chunks from high address down. */
const backward = planSpanMove(8n, 12n, 8, 3);
assert.ok(backward.length >= 2);
assert.ok(backward[0].from > backward[1].from, "high-to-low overlap uses descending chunks");
const forward = planSpanMove(12n, 8n, 8, 3);
assert.ok(forward.length >= 2);
assert.ok(forward[0].from < forward[1].from, "low-to-high overlap uses ascending chunks");
assert.deepEqual(planSpanMove(8n, 8n, 64), [], "same address is a no-op");
/* Byte addresses past 2^53 and u64 end remain exact; overflow and negatives reject. */
const high = (1n << 53n) + 1234n;
const highPlan = planSpanMove(high, high + 1024n, 64, 16);
/* to > from schedules descending chunks; the last chunk writes high -> high+1024. */
assert.equal(highPlan[0].from, high + 48n);
assert.equal(highPlan[highPlan.length - 1].to, high + 1024n);
const ascPlan = planSpanMove(high + 1024n, high, 64, 16);
assert.equal(ascPlan[0].from, high + 1024n);
assert.equal(ascPlan[ascPlan.length - 1].to, high + 48n);
assert.equal(planSpanMove((1n << 64n) - 16n, 0n, 16, 4).length, 4);
for (const badHigh of [
  () => planSpanMove((1n << 64n) - 8n, 0n, 16, 4),
  () => planSpanMove(0n, (1n << 64n) - 8n, 16, 4),
  () => planSpanMove((1n << 64n), 0n, 1, 1),
]) {
  assert.throws(badHigh, /invalid span move plan/);
}

/* 256 MiB logical move stays 256 x 1 MiB chunks; validation rejects invalid forms. */
const huge = planSpanMove(0n, 1024n, SpanMoveCeilBytes);
assert.equal(huge.length, SpanMoveCeilBytes / SpanMoveChunkBytes);
assert.equal(huge[0].count, SpanMoveChunkBytes);
assert.equal(huge.reduce((sum, item) => sum + item.count, 0), SpanMoveCeilBytes);
for (const bad of [
  () => planSpanMove(-8n, 0n, 8),
  () => planSpanMove(0n, 8n, 0),
  () => planSpanMove(0n, 8n, 1, 0),
  () => planSpanMove(0n, 8n, SpanMoveCeilBytes + 1),
]) {
  assert.throws(bad, /invalid span move plan/);
}

console.log(`span-move: byte-u64 memmove overlap ok for chunk sizes; 256MiB plan=${huge.length} chunks max=${SpanMoveChunkBytes}B; >2^53 and u64-end exact`);
