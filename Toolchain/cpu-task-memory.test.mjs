/** Offline, in-memory gate fixture. Expose private runtime state in this bundle only. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const resolveDir = path.resolve(import.meta.dirname, '../ZerOS-PRO/Hardware/Cpu/Bootstrap');
const source = readFileSync(path.join(resolveDir, 'CpuRuntime.ts'), 'utf8');
const contents = source.replace('export namespace Cpu {', `export namespace Cpu {
  export function fixture() {
    hostYieldChannel.port1.close();
    hostYieldChannel.port2.close();
    return { cores, guestTasks, contextSlots, sequenceBusy, sharedPages, tryPlatformSync,
      ...Zcp3CoreRoot.Hardware.Cpu, ...ZbinRuntimeRoot.Hardware.Cpu, ram: RamPagePoolRoot.Hardware.Memory,
      sha256Parts: ImageContractRoot.Hardware.Cpu.sha256Parts };
  }`);
const bundle = await build({ stdin: { contents, resolveDir, loader: 'ts' },
  platform: 'node', format: 'esm', bundle: true, write: false });
const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const cpu = ZerOS.Hardware.Cpu;
const f = cpu.fixture();
for (const size of [0, 1, 55, 56, 63, 64, 65, 127, 128, 129, 1024]) {
  const input = Buffer.alloc(size, 0xbc);
  const parts = [input.subarray(0, 5), input.subarray(5, 64), input.subarray(64, 65), input.subarray(65)];
  assert.deepEqual(Buffer.from(f.sha256Parts(parts)), createHash('sha256').update(input).digest());
}
const page = 4096n, origin = 1n << 30n, length = 8n << 20n, slot = (1n << 32n) + 7n;
const anon = 1n << 36n, out = 1n << 26n;
const pool = new SharedArrayBuffer(4096), directory = new SharedArrayBuffer(8 << 20);
assert.ok(f.ram.bindRamPageAllocator(pool, directory));
const result = f.ram.allocateRamPage(Number(out / page));
cpu.bindMachineRamPool(pool, directory);
const ram = (start, writable = true) => ({ kind: 'ram', start, memory: new Uint8Array(4096),
  readable: true, writable, executable: false });
const memory = new f.Zcp3Memory([ram(origin), ram(origin + page)]);
memory.mapReadOnlySnapshot(origin + page * 2n, Uint8Array.of(97, 98, 99), 'entry');
const image = { memory, pageBytes: page };
const task = { origin, length, published: true };
const guest = { guest: true, boundOrigin: origin, boundLength: length, latch: null, zcp3: image, zcp3Svc: null };
cpu.declareCoreCount(3);
f.cores.set(0, { guest: false, Executed: 0, zcp3: null });
f.cores.set(1, guest);
f.cores.set(2, { guest: false, zcp3: null });
f.guestTasks.set(image, task);
assert.ok(cpu.nativeGate(0));
const sync = (id, group, op, args) => f.tryPlatformSync(id, f.cores.get(id), image, 0n, group, op, args);
const metrics = (index, expected) => {
  for (const [i, value] of expected.entries()) {
    const args = [1n, BigInt(24 + i), index];
    assert.equal(cpu.nativeQuery(0, ...args), value);
    assert.equal(sync(0, 2n, 1n, args), value);
  }
};
for (const index of [0n, 2n, 3n, -1n, slot, (1n << 32n) + 65536n, 1n << 63n]) metrics(index, [-1n,-1n,-1n]);
for (const id of [1, 2]) {
  assert.throws(() => cpu.nativeQuery(id, 1n, 24n, slot));
  assert.throws(() => sync(id, 2n, 1n, [1n, 25n, 1n]));
}
metrics(1n, [3n*page, 0n, length]);
memory.appendRamMappings([ram(origin + 4n*page, false)]);
const region = (space, action, at, rights) => space.anonymousRange(action, at, page, rights, anon, anon + 8n*page, page, []);
assert.equal(region(memory, 2n, anon, 3n), anon);
metrics(1n, [5n*page, 0n, length + page]);
const saved = { ...image };
f.guestTasks.set(saved, task);
f.contextSlots.set(7, { filled: true, task: { zcp3: saved, zcp3Svc: null } });
metrics(slot, [5n*page, 0n, length + page]);
saved.memory = memory.forkMemory();
metrics(slot, [5n*page, 5n*page, length + page]);
saved.memory.storeWord(origin, 8, 123n);
assert.equal(memory.loadWord(origin, 8), 0n);
metrics(1n, [5n*page, 4n*page, length + page]);
assert.equal(region(saved.memory, 4n, anon, 0n), 0n);
metrics(slot, [4n*page, 3n*page, length]);
metrics(1n, [5n*page, 3n*page, length + page]);
assert.equal(sync(0, 1n, 53n, [7n]), 0n);
metrics(1n, [5n*page, 0n, length + page]);
const shared = anon + page;
assert.equal(region(memory, 2n, shared, 3n), shared);
assert.equal(memory.shareAnonymous(f.sharedPages, shared, page, 1n, 0n, 12n, page), page);
metrics(1n, [6n*page, page, length + 2n*page]);
const alias = shared + page;
assert.equal(region(memory, 2n, alias, 3n), alias);
assert.equal(memory.shareAnonymous(f.sharedPages, alias, page, 1n, 0n, 12n, page), page);
metrics(1n, [6n*page, page, length + 3n*page]);
assert.equal(region(memory, 4n, alias, 0n), 0n);
assert.equal(region(memory, 3n, shared, 1n), 0n);

const pending = guest.zcp3Svc = { phase: 'waiting', mappingGeneration: memory.mappingGeneration,
  envelopeAddress: origin, replyAddress: origin + 96n, header: [], inputs: [], outputs: [],
  mirror: { address: origin + 1024n, length: 160n } };
const src = origin + 2n*page;
const hash = (at = src, size = 3n, dest = out, caller = 0) => sync(caller, 1n, 51n, [1n, 5n, at, dest, size]);
result.fill(0xaa);
assert.equal(hash(), 32n);
assert.equal(Buffer.from(result.subarray(0,32)).toString('hex'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
assert.equal(result[32], 0xaa);
result.fill(0xaa);
let deviceReads = 0;
const device = new f.Zcp3Memory([{ kind: 'device', start: src, length: page, readable: true, writable: false,
  read: () => { deviceReads++; return 1n; } }]);
guest.zcp3 = { memory: device, pageBytes: page };
f.guestTasks.set(guest.zcp3, task);
pending.mappingGeneration = device.mappingGeneration;
metrics(1n, [0n, 0n, length]);
assert.equal(hash(), -14n);
assert.equal(deviceReads, 0);
guest.zcp3 = image;
pending.mappingGeneration = memory.mappingGeneration;
for (const args of [[src,0n], [src,4194305n], [src,4n], [shared], [origin], [-1n], [(1n<<63n)-1n],
  [src,3n,0n], [src,3n,origin], [src,3n,1n<<63n], [src,3n,out,1], [src,3n,out,2]]) assert.ok(hash(...args) < 0n);
pending.mappingGeneration--;
assert.equal(hash(), -116n);
pending.mappingGeneration++;
f.sequenceBusy.add(1);
assert.equal(hash(), -116n);
f.sequenceBusy.delete(1);
pending.mirror.address = out + 31n;
assert.equal(hash(), -16n);
delete pending.mirror;
assert.ok(hash() < 0n, 'a direct lease cannot occupy the startup reservation');
assert.ok(result.every(v => v === 0xaa));
pending.envelopeAddress = origin + 3n * 1024n * 1024n;
pending.replyAddress = pending.envelopeAddress + 96n;
assert.equal(hash(), 32n, 'direct in-window vectors need no packed mirror');
assert.equal(Buffer.from(result.subarray(0,32)).toString('hex'), createHash('sha256').update('abc').digest('hex'));
assert.equal(region(memory, 4n, shared, 0n), 0n);
metrics(1n, [5n*page, 0n, length + page]);

// Small real ZBIN images: the main imports 'f' from 'lib'; initial DATA varies independently.
function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => bytes.writeBigUInt64LE(BigInt(v), i * 8));
  return bytes;
}
function binary(kind, initial, variant = 0) {
  const main = kind === 1;
  const code = Buffer.alloc(main ? 32 : 16);
  if (main) { code[0] = 1; code[1] = variant; }
  code[code.length - 16] = 40;
  const strings = main ? Buffer.concat([words(1), Buffer.from('f'), words(3), Buffer.from('lib')])
    : Buffer.concat([words(1), Buffer.from('f')]);
  const sections = [[1, 16, 5, code], [3, 8, 3, words(initial)], [4, 8, 1, strings],
    [5, 8, 1, main ? words(0,0,0,0,2,10) : words(0,0,0,16,1,0)]];
  if (main) sections.push([6, 8, 1, words(0,8,0,1,0,1,0,0,1,0)]);
  const header = words(0,0,0,64,sections.length,main ? 4096 : 0,0,0);
  header.write('ZBIN'); header.writeUInt16LE(1,4); header.writeUInt16LE(kind,6);
  const directory = [], payload = [];
  let at = 64 + 48*sections.length;
  for (const [type, align, flags, bytes] of sections) {
    const padding = (align - at % align) % align;
    at += padding;
    directory.push(words(type, at, bytes.length, bytes.length, align, flags));
    payload.push(Buffer.alloc(padding), bytes);
    at += bytes.length;
  }
  header.writeBigUInt64LE(BigInt(at), 8);
  return Buffer.concat([header, ...directory, ...payload]);
}
const main = binary(1, 42), lib = binary(2, 11);
function load(program = main, dependency = lib, offset = 0n) {
  return new f.ZbinRuntime().loadExecutable(program, { libraries: [{ name: 'lib', bytes: dependency }],
    registers: [offset], sourceFile: `test-${offset}`, addressSpace: { start: origin + offset, end: origin + length } });
}
function expected(...entries) {
  const hash = createHash('sha256').update('ZBIN-closure-v1\0');
  for (const [name, bytes] of entries) hash.update(words(name.length, bytes.length)).update(name).update(bytes);
  return hash.digest('hex');
}
const identity = (addr = 0n, size = 32n, dest = out, caller = 0) => sync(caller, 1n, 51n, [1n, 6n, addr, dest, size]);
pending.mirror = { address: origin + 1024n, length: 160n };
pending.mappingGeneration = memory.mappingGeneration;
assert.equal(identity(), -116n); // no installed module table
function measure(installed) {
  guest.zcp3 = installed;
  f.guestTasks.set(installed, task);
  pending.mappingGeneration = installed.memory.mappingGeneration;
  assert.equal(identity(), 32n);
  return Buffer.from(result.subarray(0, 32)).toString('hex');
}
const original = expected(['', main], ['lib', lib]);
const a = Buffer.from(main), b = Buffer.from(lib);
const installed = load(a, b);
a.fill(0); b.fill(0);
const data = installed.main.mappings.find(m => m.sectionType === 3);
installed.memory.storeWord(data.address, 8, 987n);
assert.equal(measure(installed), original);
delete pending.mirror;
assert.equal(measure(installed), original, 'direct and mirrored calls have the same image identity');
pending.mirror = { address: origin + 1024n, length: 160n };
assert.equal(measure(load(main, lib, page)), original);
assert.notEqual(measure(load(binary(1, 43))), original);
assert.notEqual(measure(load(binary(1, 42, 1))), original);
assert.notEqual(measure(load(main, binary(2, 12))), original);
const fork = { memory: installed.memory.forkMemory() };
f.inheritModules(installed, fork);
const extra = binary(2, 91);
assert.ok(f.appendModule(installed, 'extra', extra, []) > 0n);
const appended = expected(['', main], ['lib', lib], ['extra', extra]);
extra.fill(0);
assert.equal(measure(installed), appended);
assert.equal(measure(fork), original);
result.fill(0xaa);
for (const args of [[1n], [0n, 31n], [0n, 32n, origin], [0n,32n,out,1]]) assert.ok(identity(...args) < 0n);
pending.mappingGeneration++;
assert.equal(identity(), -116n);
pending.mappingGeneration--;
pending.mirror.address = out;
assert.equal(identity(), -16n);
assert.ok(result.every(v => v === 0xaa));
console.log('CPU task memory: gate queries, fork, unmap, leases, SHA-256 and ZBIN closure passed');
