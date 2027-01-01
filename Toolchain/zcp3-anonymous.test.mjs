/** Exercise fast word-cache invalidation and lease failures independently of kernel policy. */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { build } from 'esbuild';
import path from 'node:path';

const bundle = await build({
  entryPoints: [path.resolve(import.meta.dirname, '../ZerOS-PRO/Hardware/Cpu/Native/Zcp3Core.ts')],
  platform: 'node', format: 'esm', bundle: true, write: false,
});
const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const { Zcp3Memory, Zcp3MemoryAccessError } = ZerOS.Hardware.Cpu;
const page = 4096n;
const bytes = 3n * 1024n * 1024n;
const end = 32n * 1024n * 1024n;
function space() {
  return new Zcp3Memory([{
    kind: 'ram', start: page, memory: new Uint8Array(Number(page)), readable: true,
    writable: false, executable: true, label: 'anonymous', // a label never grants ownership
  }]);
}
const memory = space();
const other = space();
const block = Uint8Array.of(1, 2, 3, 4);
memory.mapReadOnlySnapshot(page * 2n, block, 'entry');
block.fill(99);
assert.equal(memory.loadWord(page * 2n, 1), 1n);
assert.throws(() => memory.storeWord(page * 2n, 1, 2n), Zcp3MemoryAccessError);
const apply = (action, at, length, rights, leases = []) => memory.anonymousRange(action, at, length, rights, page, end, page, leases);
assert.equal(apply(4n, page, page, 0n), -13n);
assert.equal(apply(2n, 0n, bytes, 7n), -13n);
assert.equal(apply(2n, 0n, bytes - 1n, 3n), -22n);
assert.equal(apply(2n, page, bytes, 3n), -17n);
assert.equal(apply(2n, end - page, bytes, 3n), -12n);
assert.equal(memory.mappingGeneration, 1n);
const base = apply(2n, 0n, bytes, 3n);
assert.equal(base, page * 3n);
const tail = base + bytes - 8n;
memory.storeWord(tail, 8, 123n);
assert.equal(memory.loadWord(tail, 8), 123n);
assert.throws(() => memory.fetchInstruction(base), Zcp3MemoryAccessError);
assert.equal(other.anonymousRange(2n, base, bytes, 3n, page, end, page, []), base);
assert.equal(other.loadWord(tail, 8), 0n);
for (const action of [3n, 4n]) {
  assert.equal(apply(action, base, bytes, action === 4n ? 0n : 1n, [{address: tail + 7n, length: 1n}]), -16n);
}
assert.equal(memory.mappingGeneration, 2n);
assert.equal(apply(3n, base, bytes, 1n), 0n);
assert.throws(() => memory.storeWord(tail, 8, 0n), Zcp3MemoryAccessError);
assert.equal(apply(3n, base, bytes, 3n), -13n);
assert.equal(memory.loadWord(tail, 8), 123n);
assert.equal(apply(4n, base, bytes, 0n), 0n);
assert.throws(() => memory.loadWord(tail, 8), Zcp3MemoryAccessError);
assert.equal(apply(2n, base, bytes, 3n), base);
assert.equal(memory.loadWord(tail, 8), 0n);
assert.equal(memory.mappingGeneration, 5n);
console.log('ZCP3 anonymous: 3 MiB, isolation, leases, protection, cache invalidation and zero reuse passed');

const pool = new ZerOS.Hardware.Cpu.Zcp3SharedPages();
const region = (m, action, at, length, rights) => m.anonymousRange(action, at, length, rights, page, end, page, []);
const a = space(), b = space();
const first = page * 3n, second = page * 9n;
assert.equal(region(a, 2n, first, 2n * page, 3n), first);
assert.equal(region(b, 2n, second, page, 3n), second);
a.storeWord(first + page, 8, 77n);
b.storeWord(second, 8, 99n);
for (const [key, offset, size] of [[0n, 0n, page], [1n, 1n, page], [1n, 0n, page + 1n]]) {
  assert.equal(b.shareAnonymous(pool, second, page, key, offset, size, page), -22n);
  assert.equal(b.mappingGeneration, 1n);
  assert.equal(b.loadWord(second, 8), 99n);
}
assert.equal(a.shareAnonymous(pool, first, page * 2n, 1n, 0n, page + 8n, page), page * 2n);
assert.equal(b.shareAnonymous(pool, second, page, 1n, page, page, page), page);
assert.equal(b.loadWord(second, 8), 77n);
assert.ok(a.aliases(first + page, 8n, b, second, 8n));
assert.ok(!a.aliases(first, 8n, b, second, 8n));
assert.throws(() => a.fillRange(first + page, 9n, 0), Zcp3MemoryAccessError);
assert.equal(b.loadWord(second, 8), 77n);
const fork = a.forkMemory();
fork.writeRange(first + page - 1n, 2n, Uint8Array.of(2, 3));
assert.equal(a.loadWord(first + page - 1n, 2), 770n);
assert.equal(b.loadWord(second, 8), 3n);
assert.equal(region(a, 3n, first, page * 2n, 1n), 0n);
assert.throws(() => a.storeWord(first + page, 8, 1n), Zcp3MemoryAccessError);
b.storeWord(second, 8, 88n);
assert.equal(a.loadWord(first + page, 8), 88n);
assert.equal(region(a, 4n, first, page * 2n, 0n), 0n);
b.dispose();
assert.equal(fork.loadWord(first + page, 8), 88n);
fork.dispose();
assert.equal(region(a, 2n, first, page, 3n), first);
assert.equal(a.shareAnonymous(pool, first, page, 1n, page, page, page), -116n);
assert.equal(a.shareAnonymous(pool, first, page, 2n, page, page, page), page);
assert.equal(a.loadWord(first, 8), 0n);

const privateSpace = space();
assert.equal(region(privateSpace, 2n, first, page, 3n), first);
privateSpace.storeWord(first, 8, 123n);
const copy = privateSpace.forkMemory();
privateSpace.storeWord(first, 8, 45n);
assert.equal(copy.loadWord(first, 8), 123n);
const nested = copy.forkMemory();
copy.fillRange(first, 8n, 0);
assert.equal(nested.loadWord(first, 8), 123n);
const image = start => ({start, memory: new Uint8Array(32), readable: true, writable: false, executable: true});
const code = image(second);
const prior = nested.mappingGeneration;
const dirty = nested.dirtyRanges();
for (const invalid of [image(first), image(second + 16n), {...image(second + page), writable: true},
  {...image(second + page), memory: code.memory.subarray(0, 16)}]) {
  assert.throws(() => nested.appendRamMappings([code, invalid]));
  assert.equal(nested.mappingGeneration, prior);
  assert.deepEqual(nested.dirtyRanges(), dirty);
  assert.throws(() => nested.fetchInstruction(second), Zcp3MemoryAccessError);
}
nested.appendRamMappings([code, image(second + page)]);
assert.equal(nested.mappingGeneration, prior + 1n);
assert.equal(nested.fetchInstruction(second).length, 16);
assert.throws(() => copy.fetchInstruction(second), Zcp3MemoryAccessError);
assert.equal(region(nested, 4n, first, page, 0n), 0n);
console.log('ZCP3 shared pages: aliases, partial pages, fork, protection, disposal, stale generation, COW and append rollback passed');
