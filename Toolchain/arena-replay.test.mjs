/* Compare the same compiled Obr traces, optionally against the original
   arena.obr supplied through ZEROS_ARENA_BASELINE. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bundle, compile, coreSource, ram, repo, runtimeSource } from './zcp3-migration-fixture.mjs';

const kernel = path.join(repo, 'ZerOS-PRO/Kernel');
const machine = fs.readFileSync(path.join(kernel, 'Mm/machine.mr'), 'utf8');
const constant = name => Number(new RegExp(`const long MachineConsoleArena${name} = (\\d+)L;`).exec(machine)[1]);
const origin = constant('OriginBytes'), size = constant('Bytes');
const fixture = fs.readFileSync(path.join(repo, 'Toolchain/fixtures/arena-replay.obr'), 'utf8');
const { ZbinRuntime, Cpu } = await bundle(`${runtimeSource}\n${coreSource}`);

function build(arena) {
  return compile(fixture, ['--freestanding',
    ...['Mm', 'Fs', 'Sched'].flatMap(dir => ['-I', path.join(kernel, dir)]),
    arena, path.join(kernel, 'Fs/pipe.obr'), path.join(kernel, 'Sched/swaitq.obr')]).bytes;
}

function install(image, mode) {
  const input = Buffer.alloc(16);
  input.writeBigInt64LE(BigInt(mode));
  const memory = Buffer.alloc(size + 16, 0x55);
  const { core } = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [ram(4096, input), ram(origin - 8, memory)],
  }).loadExecutable(image, { supervisor: true });
  return { core, memory };
}

function replay(image, mode) {
  const { core, memory } = install(image, mode);
  let stop;
  for (let i = 0; i < 512; i++) {
    stop = core.runSlice(1_000_000);
    if (stop.kind !== 'limit') break;
  }
  assert.equal(stop.kind, 'halt', stop.fault?.message ?? `arena replay ${mode} exceeded its instruction budget`);
  assert.equal(core.getRegister(0), 0n, `arena replay ${mode}: failing case`);
  const guard = Buffer.alloc(8, 0x55);
  assert.deepEqual(memory.subarray(0, 8), guard);
  assert.deepEqual(memory.subarray(-8), guard);
  return stop.state.retired;
}

const current = build(path.join(kernel, 'Mm/arena.obr'));
const oldPath = process.env.ZEROS_ARENA_BASELINE;
const baseline = oldPath ? build(path.resolve(oldPath)) : undefined;
for (const holes of [1, 16, 64]) {
  const before = baseline && replay(baseline, holes);
  const after = replay(current, holes);
  if (before && holes >= 16) assert.ok(after < before / 2, `${holes} holes: ${before} -> ${after}`);
  console.log(`arena scratch trace, ${holes} holes: ${before ? `${before} -> ` : ''}${after} instructions`);
}
console.log(`arena alignment, overlap, merge and full-capacity checks: ${replay(current, 0)} instructions`);
for (const seed of [17, 257, 65537]) {
  console.log(`arena and pipe churn, seed ${seed}: ${replay(current, -seed)} instructions`);
}

/* Fork after the free list is already fragmented. Both cores execute Obr
   against the same virtual arena addresses and independently scrub/free. */
const { core: parent } = install(current, -1);
assert.equal(parent.runSlice(1_000_000).kind, 'yield');
const child = new Cpu.Zcp3Core(parent.memory.forkMemory(), parent.state());
for (const [core, tag] of [[child, 71n], [parent, 19n]]) {
  core.memory.storeWord(4104n, 8, tag);
  assert.equal(core.runSlice(1_000_000).kind, 'yield');
}
const block = BigInt(origin + 64);
assert.equal(child.memory.loadWord(block, 1), 71n);
assert.equal(parent.memory.loadWord(block, 1), 19n);
assert.equal(child.runSlice(1_000_000).kind, 'halt');
assert.equal(child.getRegister(0), 0n);
assert.equal(child.memory.loadWord(block, 1), 0n);
assert.equal(parent.memory.loadWord(block, 1), 19n, 'child scrub must not alter parent bytes');
assert.equal(parent.runSlice(1_000_000).kind, 'halt');
assert.equal(parent.getRegister(0), 0n);
assert.equal(parent.memory.loadWord(block, 1), 0n);
console.log('arena COW: two native ZCP3 contexts randomized free order and scrubbed independently');
