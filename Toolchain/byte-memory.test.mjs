/**
 * B1 item 1: byte-u64 addressing, sparse extent selection, contiguous byte
 * slices and page-internal views without a giant ArrayBuffer.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as A } from "./Structure/ByteAddress";
      import { ZerOS as S } from "./Space/SparseByteSpace";
      export const ByteAddress = A.Hardware.Memory;
      export const Sparse = S.Hardware.Memory;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    sourcefile: "byte-memory-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { ByteAddress, Sparse } = module;
const {
  ByteAddressMax,
  ByteRangeEndMax,
  checkedByteRange,
  toByteU64,
  bitAddressOfByte,
  byteAddressOfBit,
  splitBitAddress,
  localOffsetToNumber,
  findInterval,
} = ByteAddress;
const { createSparseByteSpace } = Sparse;

const page = 4096;

/* u64 byte ranges: last u64 byte is valid, overflow and non-safe number are not. */
assert.deepEqual(checkedByteRange(ByteAddressMax, 1n), {
  start: ByteAddressMax,
  end: ByteRangeEndMax,
  length: 1n,
});
assert.equal(checkedByteRange(ByteAddressMax, 2n), null, "range past u64 last byte rejected");
assert.equal(checkedByteRange(ByteAddressMax + 1n, 1n), null, "address past u64 rejected");
assert.equal(checkedByteRange(-1n, 1n), null, "negative byte address rejected");
assert.equal(checkedByteRange(0n, -1), null, "negative length rejected");
assert.equal(checkedByteRange(0n, Number.MAX_SAFE_INTEGER + 2), null, "unsafe Number length rejected");
assert.equal(checkedByteRange(0n, 0n).length, 0n);
assert.equal(toByteU64((1n << 64n) - 1n), ByteAddressMax);
assert.equal(localOffsetToNumber(4095n, 4096n), 4095);
assert.equal(localOffsetToNumber(4096n, 4096n), null);
assert.equal(localOffsetToNumber(1n, (1n << 55n) + 1n), null, "bound far above safe integer is not converted");

/* Bit-address bridge is exact and never truncates. */
const highByte = (1n << 53n) + 123n;
assert.equal(bitAddressOfByte(highByte), highByte * 8n);
assert.equal(byteAddressOfBit(highByte * 8n), highByte);
assert.equal(byteAddressOfBit(highByte * 8n + 7n), null, "unaligned bit address rejected by default");
assert.equal(byteAddressOfBit(7n, false), 0n);
assert.ok(bitAddressOfByte(ByteAddressMax / 8n) !== null);
assert.equal(bitAddressOfByte(ByteAddressMax / 8n + 1n), null, "bit shift past u64 rejected");
assert.equal(byteAddressOfBit(ByteAddressMax + 1n), null);
assert.deepEqual(splitBitAddress(highByte * 8n + 7n), { byteAddress: highByte, bit: 7 });
assert.deepEqual(splitBitAddress(ByteAddressMax), { byteAddress: ByteAddressMax / 8n, bit: 7 });
assert.equal(splitBitAddress(-1n), null);
assert.equal(splitBitAddress(ByteAddressMax + 1n), null);

/* Interval selection uses bigint comparisons only. */
const intervals = [
  { id: "a", start: 0n, end: 10n },
  { id: "b", start: highByte, end: highByte + 4096n },
  { id: "c", start: ByteAddressMax - 7n, end: ByteRangeEndMax },
];
assert.deepEqual(findInterval(intervals, 9n), { interval: intervals[0], localOffset: 9n });
assert.equal(findInterval(intervals, 10n), null);
assert.deepEqual(findInterval(intervals, highByte + 4095n), { interval: intervals[1], localOffset: 4095n });
assert.deepEqual(findInterval(intervals, ByteAddressMax), { interval: intervals[2], localOffset: 7n });
assert.equal(findInterval(intervals, -1n), null);

/* Sparse reservation: huge extents allocate metadata only, pages commit lazily. */
const space = createSparseByteSpace(page);
const highBase = (1n << 53n) + 0x1000n;
const hugeLength = 4n * 1024n * 1024n * 1024n;
const hugeId = space.reserve(highBase, hugeLength);
assert.ok(hugeId !== null, "4 GiB sparse extent at >2^53 reserves metadata only");
const tailStart = ByteAddressMax - 4095n;
const tailId = space.reserve(tailStart, 4096n);
assert.ok(tailId !== null, "extent ending at u64 last byte accepted");
assert.equal(space.reserve(tailStart + 4095n, 2n), null, "u64 overflow reservation rejected");
assert.equal(space.reserve(highBase + 4096n, 1n), null, "overlapping extent rejected");
assert.equal(space.reserve(0n, 0n), null, "zero length reservation rejected");
assert.equal(space.residentBytes(), 0n, "sparse reservation commits no pages");
const lowId = space.reserve(0n, 2n * BigInt(page));
assert.ok(lowId !== null);

/* Page-internal view: no page allocated on read; create on write; offset is local. */
const beforeBytes = space.residentBytes();
assert.equal(space.viewPage(highBase + 123n, false).bytes, null);
assert.equal(space.readByte(highBase + 123n), 0, "uncommitted page reads as zero page");
assert.equal(space.residentBytes(), beforeBytes, "zero-page read does not allocate");
const payload = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
space.write(highBase + BigInt(page - 3), payload);
assert.equal(space.residentBytes(), 2n * BigInt(page), "write crossing page boundary commits exactly two pages");
const viewA = space.viewPage(highBase + BigInt(page - 1), false);
assert.equal(viewA.pageAddress, highBase);
assert.equal(viewA.offset, page - 1);
assert.equal(viewA.validBytes, page);
assert.equal(viewA.bytes?.length, page);
assert.equal(viewA.bytes[viewA.offset], 3);
const viewB = space.viewPage(highBase + BigInt(page) + 2n, false);
assert.equal(viewB.pageAddress, highBase + BigInt(page));
assert.equal(viewB.offset, 2);
assert.equal(viewB.bytes[2], 6);
assert.deepEqual(Array.from(space.slices(highBase + BigInt(page - 3), 8n), (slice) => ({
  offset: slice.offset,
  length: slice.length,
  address: slice.address,
})), [
  { offset: page - 3, length: 3, address: highBase + BigInt(page - 3) },
  { offset: 0, length: 5, address: highBase + BigInt(page) },
]);
const out = new Uint8Array(8);
space.readInto(highBase + BigInt(page - 3), 8n, out, 0);
assert.deepEqual(Array.from(out), [1, 2, 3, 4, 5, 6, 7, 8]);

/* Page view edits are visible and remain bounded to the valid tail of the last page. */
const tailView = space.viewPage(tailStart, true);
assert.equal(tailView.validBytes, page);
assert.equal(tailView.offset, 0);
tailView.bytes[0] = 0xa5;
tailView.bytes[page - 1] = 0x5a;
assert.equal(space.readByte(tailStart), 0xa5);
assert.equal(space.readByte(ByteAddressMax), 0x5a);
const partial = createSparseByteSpace(page);
partial.reserve(highBase, 17n);
const partialView = partial.viewPage(highBase + 16n, true);
assert.equal(partialView.validBytes, 17);
assert.equal(partialView.offset, 16);
assert.equal(partialView.bytes.length, 17);

/* Little-endian integers and fill at >2^53 stay exact. */
const intBase = highBase + 64n;
space.writeInteger(intBase, 8, 0x1122334455667788n);
assert.equal(space.readInteger(intBase, 8), 0x1122334455667788n);
assert.deepEqual(Array.from(space.slices(intBase, 8n), (slice) => [slice.offset, slice.address]), [[64, intBase]]);
space.fill(highBase + 8192n, 32n, 0x7e);
assert.ok(Array.from(space.slices(highBase + 8192n, 32n)).every((slice) => slice.bytes !== null));
assert.equal(space.readByte(highBase + 8192n + 31n), 0x7e);

/* Whole-range coverage is checked before any mutation: a write across a gap is rejected. */
const gapSpace = createSparseByteSpace(page);
const leftId = gapSpace.reserve(0n, 4096n);
const rightId = gapSpace.reserve(8192n, 4096n);
assert.equal(gapSpace.covers(0n, 3n), true);
assert.equal(gapSpace.covers(4095n, 2n), false);
assert.equal(gapSpace.covers(4096n, 1n), false);
assert.equal(gapSpace.covers(4096n, 4096n), false, "gap between sparse extents is uncovered");
assert.throws(() => gapSpace.write(4095n, new Uint8Array(2).fill(9), 0, 2n), /outside reserved extents/);
assert.equal(gapSpace.readByte(4095n), 0, "rejected cross-gap write left no partial bytes");
assert.equal(gapSpace.readByte(8192n), 0, "second extent untouched by rejected write");
assert.throws(() => gapSpace.readInto(8192n, 4097n, new Uint8Array(4097), 0), /outside reserved extents/);
assert.throws(() => gapSpace.readInto(0n, 4097n, new Uint8Array(10), 0), /exceeds destination/);
assert.equal(gapSpace.release(leftId), true);
assert.equal(gapSpace.release(leftId), false);
assert.equal(gapSpace.covers(0n, 1n), false);
assert.equal(gapSpace.release(rightId), true);

/* Overlap-safe move across pages at a high address, using a bounded scratch chunk. */
const moveBase = (1n << 54n) + 99n;
const moveSpace = createSparseByteSpace(page);
moveSpace.reserve(moveBase, 4n * BigInt(page));
const original = Uint8Array.from({ length: 64 }, (_, index) => (index * 11 + 3) & 0xff);
for (const [fromOffset, toOffset, chunkBytes] of [[100, 130, 7], [130, 100, 7], [100, 130, 70], [100, 112, 5]]) {
  moveSpace.fill(moveBase, 512n, 0xee);
  moveSpace.write(moveBase + 100n, original);
  const expected = new Uint8Array(512).fill(0xee);
  expected.set(original, 100);
  expected.copyWithin(toOffset, fromOffset, fromOffset + 64);
  moveSpace.move(moveBase + BigInt(fromOffset), moveBase + BigInt(toOffset), 64n, chunkBytes);
  const actual = new Uint8Array(512);
  moveSpace.readInto(moveBase, 512n, actual, 0);
  assert.deepEqual(Array.from(actual), Array.from(expected), `move ${fromOffset}->${toOffset} chunk=${chunkBytes}`);
}
assert.equal(space.covers(highBase, hugeLength), true);
assert.equal(space.release(hugeId), true);
assert.equal(space.release(tailId), true);
assert.equal(space.release(lowId), true);
assert.equal(space.residentBytes(), 0n, "releasing sparse extents frees all committed pages");

/* Zero fill over a huge sparse extent is a no-op on uncommitted pages. */
const zeroSpace = createSparseByteSpace(page);
const zeroId = zeroSpace.reserve(highBase, hugeLength);
zeroSpace.fill(highBase, hugeLength, 0);
assert.equal(zeroSpace.residentBytes(), 0n, "zero fill does not allocate pages for a sparse extent");
assert.equal(zeroSpace.readByte(highBase + 1234567n), 0);
assert.equal(zeroSpace.release(zeroId), true);

console.log(`byte-memory: u64 ranges, sparse >2^53 extents lazy (4GiB reserve committed 0B; page views/slices/move overlap ok)`);
