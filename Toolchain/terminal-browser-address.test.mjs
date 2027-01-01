// No browser or guest: the fake motherboard permits only the published spans.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { inspectGrid } from './terminal-browser-observe.mjs';

const machine = readFileSync(new URL('../ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts', import.meta.url), 'utf8');
const kernel = readFileSync(new URL('../ZerOS-PRO/Kernel/Fs/console.obr', import.meta.url), 'utf8');
const layout = Object.fromEntries([
  'BitsPerByte', 'SupervisorOriginBits', 'ConsoleArenaOriginBits', 'ConsoleArenaEndBits',
  'ConsoleHeaderBits', 'ConsoleRowHeaderBits', 'ConsoleCellBits', 'ConsoleAttrBits',
].map(name => {
  const match = new RegExp(`export const ${name} = (\\d+);`, 'u').exec(machine);
  assert.ok(match, name);
  return [name, Number(match[1])];
}));
const directoryOffset = Number(/store64\(base, consoleMailbox\((\d+)L\)\)/u.exec(kernel)[1]);
const countOffset = Number(/store64\(cap, consoleMailbox\((\d+)L\)\)/u.exec(kernel)[1]);
const ownerOffset = Number(/store64\(view\.owner, base \+ (\d+)L\)/u.exec(kernel)[1]);
const foregroundOffset = Number(/store64\(view\.fgPgid, base \+ (\d+)L\)/u.exec(kernel)[1]);
assert.equal(countOffset, directoryOffset + 8);
assert.equal(ownerOffset, foregroundOffset + 8);
const directory = layout.SupervisorOriginBits / 8 + directoryOffset;
const table = layout.ConsoleArenaOriginBits / 8 + 0x1000;
const base = table + 0x400;
const start = base + layout.ConsoleHeaderBits / 8;
const stride = 72;
const word = (...values) => {
  const bytes = Buffer.alloc(8 * values.length);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt(value), i * 8));
  return bytes;
};
function row(...scalars) {
  const data = Buffer.alloc(stride);
  data.writeUInt32LE(scalars.length);
  scalars.forEach((scalar, column) => data.writeUInt32LE(scalar, 8 + column * 4));
  return data;
}
const header = (pitch = stride) => word(0x434f4e31, 5, 3, 2, 2, pitch);
let permits = [];
function permit(...reads) { permits = reads; }
function readKernel(bitAddress, length) {
  const next = permits.shift();
  assert.ok(next, `unexpected read ${bitAddress}/${length}`);
  const [byteAddress, bytes, requested = bytes.length] = next;
  assert.deepEqual([bitAddress, length], [8 * byteAddress, requested], 'exact single physical conversion');
  return Promise.resolve(bytes);
}
const moduleUrl = 'file:///fake/Hardware/Motherboard/Bootstrap/Motherboard.ts';
const layoutUrl = 'file:///fake/Hardware/Machine/MachineLayout.generated.ts';
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = String(specifier);
    return url === moduleUrl || url === layoutUrl ? {url, shortCircuit:true} : nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === moduleUrl) return { format:'module', shortCircuit:true,
      source:'export const ZerOS={Hardware:{Motherboard:{Motherboard:{ReadKernel:(...args)=>globalThis.fakeReadKernel(...args)}}}}' };
    if (url === layoutUrl) return { format:'module', shortCircuit:true,
      source:`export const ZerOS={Hardware:{Machine:${JSON.stringify(layout)}}}` };
    return nextLoad(url, context);
  },
});
const ownershipSource = readFileSync(new URL('./zbin-system.test.mjs', import.meta.url), 'utf8')
  .match(/^async function consoleOwnership\(\) \{[\s\S]*?^\}/mu)?.[0];
assert.ok(ownershipSource, 'console ownership view missing');
const { consoleOwnership } = await import(`data:text/javascript,${encodeURIComponent(`${ownershipSource}\nexport { consoleOwnership };`)}`);

const originalPerformance = globalThis.performance;
const importCache = Symbol.for('zeros.terminal-observer.module-handles');
let resourceScans = 0;
Object.assign(globalThis, { __zerosBoot:[{Name:'boot'}], fakeReadKernel:readKernel,
  performance:{ now: () => originalPerformance.now(), getEntriesByType: () => { resourceScans++; return [{name:moduleUrl}]; } } });
try {
  permit([directory,word(table,2)], [table+8,word(base)], [base,header()],
    [start+2*stride,row(66)], [start,row(0x4e2d,0,65)], [base,header()]);
  assert.deepEqual(await inspectGrid(1), {cols:5, rows:2, lines:['B','中A'], text:'B\n中A'});
  assert.deepEqual(permits, []);

  permit([directory,word(table,2)], [table+8,word(base)], [base,header()],
    [start,row(0x4e2d,0,65).subarray(0,20)]);
  assert.equal(await inspectGrid(1,[1,2]), 65);
  assert.deepEqual(permits, []);
  assert.equal(resourceScans, 1, 'only document module handles are reused');

  const moved = base + 0x800;
  const newRow = moved + layout.ConsoleHeaderBits / 8 + 2 * stride;
  permit([directory,word(table,2)], [table+8,word(moved)], [moved,header()], [newRow,row(90).subarray(0,12)]);
  const observed = await inspectGrid(1,[0,0],{profile:true});
  assert.equal(observed.value, 90, 're-read the directory, slot, header and selected row');
  assert.deepEqual(observed.reads.map(({stage,bytes}) => [stage,bytes]), [
    ['directory',16], ['slot',8], ['header',48], ['row',12],
  ]);
  assert.ok(observed.pageMs >= observed.modulesMs);
  assert.deepEqual(permits, []);

  permit([directory,word(table,2)], [table+8,word(moved)], [moved,header()]);
  assert.equal((await inspectGrid(1,[2,0],{profile:true,reimport:true})).value, null);
  assert.equal(resourceScans, 2, 'control performs the original module lookup');
  assert.deepEqual(permits, []);

  assert.equal(await inspectGrid(1, null, {layout}), null, 'debug-disabled Dist has no grid reader');
  globalThis.ZerOSDebug = { kernelRead: readKernel };
  permit([directory,word(table,2)], [table+8,word(base)], [base,header()],
    [start+2*stride,row(66)], [start,row(0x4e2d,0,65)], [base,header()]);
  assert.deepEqual(await inspectGrid(1, null, {layout}), {cols:5, rows:2, lines:['B','中A'], text:'B\n中A'});
  permit([directory,word(layout.SupervisorOriginBits / 8,2)]);
  assert.equal(await inspectGrid(1, null, {layout}), null);
  assert.deepEqual(permits, []);
  assert.equal(resourceScans, 2, 'Dist path never looks up source modules');

  const corruptRow = row(65).subarray(0,12);
  corruptRow.writeUInt32LE(6);
  permit([directory,word(table,2)], [table+8,word(base)], [base,header()], [start+2*stride,corruptRow]);
  assert.equal(await inspectGrid(1,[0,0]), null);
  assert.deepEqual(permits, []);

  permit([directory,word(layout.SupervisorOriginBits / 8,2)]);
  assert.equal(await inspectGrid(1), null); // private/unpublished directory target
  assert.deepEqual(permits, []);

  permit([directory,word(table,2)], [table+8,word(layout.ConsoleArenaEndBits / 8 - 8)]);
  assert.equal(await inspectGrid(1), null); // header would cross the arena boundary
  assert.deepEqual(permits, []);

  permit([directory,word(table,2)], [table+8,word(base)], [base,header(2 ** 40)]);
  assert.equal(await inspectGrid(1), null); // oversized row span must not issue a read
  assert.deepEqual(permits, []);

  permit([directory,word(table,2)], [table+8,word(base)], [base,header(stride * 8)]);
  assert.equal(await inspectGrid(1), null); // reject a stale bit-stride producer
  assert.deepEqual(permits, []);

  permit([directory,word(table,2)], [table+8,word(base)], [base,Buffer.alloc(0),48]);
  assert.equal(await inspectGrid(1), null);
  assert.deepEqual(permits, []);

  permit([directory,word(table,2)], [table,word(base)], [base,header().subarray(0,8)],
    [base+foregroundOffset,word(53,29)]);
  assert.deepEqual(await consoleOwnership(), {foreground:53,owner:29});
  assert.deepEqual(permits, []);

  permit([directory,word(table,2)], [table,word(directory)]);
  await assert.rejects(consoleOwnership(), /header unpublished or invalid/u);
  assert.deepEqual(permits, []);
} finally {
  hooks.deregister();
  globalThis.performance = originalPerformance;
  delete globalThis.fakeReadKernel;
  delete globalThis.ZerOSDebug;
  delete globalThis.__zerosBoot;
  delete globalThis[importCache];
}
console.log('console addresses: generated physical layout, byte pointers/stride, exact reads, wraparound and guarded rejection passed');
