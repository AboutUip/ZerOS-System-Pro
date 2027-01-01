/* Exercise the production branchTask and taskOperation functions in a local
   supervisor harness. No machine boot, worker transport, disks or devices. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { repo, work, compile, unpack, words } from './fixtures/kabi-auth-runtime.mjs';

const cpu = path.join(repo, 'ZerOS-PRO/Hardware/Cpu');
const source = fs.readFileSync(path.join(cpu, 'Bootstrap/CpuRuntime.ts'), 'utf8').replaceAll('\r\n', '\n');
function routine(name) {
  const i = source.search(new RegExp(`(?:async )?function\\*? ${name}\\(`));
  const j = source.indexOf('\n      }', i);
  assert.ok(i >= 0 && j > i, name);
  return source.slice(i, j + 8);
}
async function load() {
  const contents = `
    import { ZerOS as ZbinRuntimeRoot } from './Native/ZbinRuntime';
    import { ZerOS as CoreRoot } from './Native/Zcp3Core';
    import { zcp3U64Bytes, zcp3TotalVectorBytes, zcp3WriteOutputBytes, zcp3LocalReply } from './Native/ServiceWire';
    export const { ZbinRuntime } = ZbinRuntimeRoot.Hardware.Cpu;
    export const { Zcp3Status, encodeZcp3, Zcp3SharedPages } = CoreRoot.Hardware.Cpu;
    export const cores = new Map(), contextSlots = new Map(), guestTasks = new WeakMap();
    const declaredCoreCount = 8, gateOrdinal = 0, sequenceBusy = new Set(), ContextSlotLimit = 65536;
    const CoreStateHalted = 0;
    const fail = message => { throw new Error(message); };
    const preempt = async ordinal => { if (cores.get(ordinal).state !== CoreStateHalted) fail('running peer'); };
    const releaseGateWait = () => {}, publishCpuQuery = () => {};
    let nextTaskContext = 2n;
    ${['coreOrdinal', 'emptyContext', 'contextSlot', 'ownsTask', 'taskContexts', 'wireLeases',
      'overlaps', 'taskLeases', 'branchTask', 'publishBranch', 'releaseSpace', 'taskOperation', 'currentRequest',
      'contextFail', 'supervisor', 'clearZcp3Hold', 'captureContext', 'restoreContext'].map(routine).join('\n')}
    export { taskOperation, zcp3WriteOutputBytes, zcp3LocalReply, captureContext, restoreContext, clearZcp3Hold };
  `;
  const { outputFiles } = await build({ stdin: { contents, loader: 'ts', resolveDir: cpu },
    bundle: true, write: false, platform: 'node', format: 'esm', target: 'es2022' });
  const file = path.join(work, 'branch-runtime.mjs');
  fs.writeFileSync(file, outputFiles[0].contents);
  return import(pathToFileURL(file).href);
}

try {
  const api = await load();
  const image = compile('user.zbin', path.join(repo, 'Toolchain/fixtures/kabi-threads-user.obr'));
  const startup = 0x71000000n, entry = 0x72000000n, stack = 0x73001000n, cell = 0x74000000n;
  const code = (opcode, D = 0, A = 0, B = 0, W = 0, I = 0n) => api.encodeZcp3({ opcode, D, A, B, C: 0, W, I });
  const worker = Buffer.concat([code(1, 2, 0, 0, 0, cell), code(19, 0, 2, 1, 8), code(40)]);
  const mapping = (start, memory, writable = false, executable = false) => ({ kind: 'ram', start, memory, readable: true, writable, executable });
  const calls = [];
  let pending, parentReleased = false;
  const runtime = new api.ZbinRuntime({ extraMappings: [
    mapping(startup, words(0, 0, 0, 0, startup + 40n, 1, 1, 1)),
    mapping(entry, worker, false, true), mapping(stack - 4096n, Buffer.alloc(4096, 0xab), true),
    mapping(cell, words(0), true),
  ], platform: { svc(bytes, address, core) {
    const head = unpack(bytes);
    const vec = (p, n) => Array.from({ length: Number(n) }, (_, i) => {
      const [address, length] = unpack(core.memory.readRange(p + BigInt(i) * 16n, 16n));
      return { address, length };
    });
    if (head[4] === 38n) {
      if (parentReleased) return 0;
      pending = { kind: 'wire', phase: 'waiting', envelopeAddress: address, header: head,
        inputs: vec(head[6], head[7]), outputs: vec(head[8], head[9]), replyAddress: head[11],
        mappingGeneration: core.memory.mappingGeneration };
      return null;
    }
    assert.equal(head[4], 4n);
    calls.push(core.memory.loadWord(vec(head[6], head[7])[0].address, 8));
    api.zcp3LocalReply({ memory: core.memory }, head, head[11], 0);
    return 0;
  } } });
  const parent = runtime.loadExecutable(image, { registers: [0n, startup] });
  const shared = 0x75000000n;
  assert.equal(parent.memory.anonymousRange(2n, shared, 4096n, 3n, shared, shared + 8192n, 4096n, []), shared);
  const pool = new api.Zcp3SharedPages();
  assert.equal(parent.memory.shareAnonymous(pool, shared, 4096n, 1n, 0n, 4096n, 4096n), 4096n);
  const paused = parent.core.runSlice(1_000_000);
  assert.equal(paused.kind, 'service-wait', paused.fault?.message);
  const mainStack = parent.memory.describeMappings().find(m => m.label === 'main:stack');
  assert.ok(mainStack);
  const mounted = { state: 0, guest: true, boundOrigin: 1n, boundLength: 2n, latch: null, zcp3: parent, zcp3Svc: pending };
  api.cores.set(4, mounted);
  const peer = { ...mounted, zcp3: null, zcp3Svc: null };
  api.cores.set(6, peer);
  api.guestTasks.set(parent, { published: true, entryAddress: startup, origin: 1n, length: 2n,
    lastTag: pending.header[3], stack: { address: mainStack.start, length: mainStack.length } });
  const branch = (slot, pc, top, arg, gate = 0) => api.taskOperation(gate, 52n, [4n, slot, pc, top, arg]);
  const drop = slot => api.taskOperation(0, 53n, [slot]);
  assert.equal(branch(512n, entry, stack, 111n, 4), -13n);
  assert.equal(branch(512n, entry + 1n, stack, 111n), -22n);
  assert.equal(branch(512n, cell, stack, 111n), -14n);
  assert.equal(branch(512n, entry, stack - 1n, 111n), -22n);
  assert.equal(branch(512n, entry, entry + 32n, 111n), -14n);
  assert.equal(branch(512n, entry, mainStack.start + mainStack.length, 111n), -16n);
  assert.equal(branch(512n, entry, shared + 4096n, 111n), -16n);
  assert.equal(api.contextSlots.size, 0);
  assert.equal(parent.memory.loadWord(stack - 16n, 8), 0xababababababababn);
  assert.equal(branch(512n, entry, stack, 111n), 0n);
  assert.equal(branch(512n, entry, stack, 111n), -16n);
  assert.equal(branch(513n, entry, stack - 32n, 111n), -16n);
  const thread = api.contextSlots.get(512).task.zcp3;
  assert.equal(thread.memory, parent.memory);
  assert.deepEqual([1, 61, 63].map(i => thread.core.getRegister(i)), [111n, stack - 16n, stack - 16n]);
  assert.deepEqual(unpack(thread.memory.readRange(stack - 16n, 16n)), [startup, 0n]);
  assert.notEqual(parent.core.getRegister(61), thread.core.getRegister(61));
  await api.restoreContext(0, 6n, 512n);
  assert.equal(peer.zcp3, thread);
  assert.equal(drop(512n), -116n);
  await api.captureContext(0, 6n, 513n);
  assert.equal(peer.zcp3, null);
  assert.equal(api.contextSlots.get(513).task.zcp3, thread);
  await api.restoreContext(0, 6n, 513n);
  assert.equal(thread.core.runSlice(16).kind, 'halt');
  assert.equal(parent.memory.loadWord(cell, 8), 111n);
  api.clearZcp3Hold(peer);
  assert.equal(branch(512n, entry, stack, 1n), 0n);
  assert.equal(drop(512n), 0n); assert.equal(drop(512n), -116n);
  const output = pending.outputs[0].address;
  const originalReply = pending.replyAddress;
  pending.replyAddress = shared;
  assert.equal(branch(514n, 0n, 0n, 0n), -16n);
  pending.replyAddress = originalReply;
  pending.outputs[0].address = shared;
  assert.equal(branch(514n, 0n, 0n, 0n), -16n);
  pending.outputs[0].address = output;
  assert.equal(api.contextSlots.size, 0);
  assert.equal(parent.memory.loadWord(shared, 8), 0n, 'rejected fork must not write a shared completion');
  parent.memory.storeWord(output, 8, 99n);
  assert.equal(branch(514n, 0n, 0n, 0n), 0n);
  const held = api.contextSlots.get(514).task;
  const child = held.zcp3;
  assert.equal(held.zcp3Svc, null);
  assert.notEqual(child.memory, parent.memory);
  assert.equal(child.core.pc, parent.core.pc + 16n);
  assert.equal(child.memory.loadWord(output, 8), 0n);
  assert.equal(parent.memory.loadWord(output, 8), 99n);
  assert.deepEqual(unpack(child.memory.readRange(pending.replyAddress, 48n)), [...pending.header.slice(0, 4), 0n, 8n]);
  await api.restoreContext(0, 6n, 514n);
  assert.equal(peer.zcp3, child);
  assert.equal(drop(514n), -116n);
  child.memory.storeWord(shared, 8, 456n);
  assert.equal(parent.memory.loadWord(shared, 8), 456n);
  assert.equal(child.core.runSlice(1_000_000).kind, 'halt');
  assert.equal(child.memory.loadWord(cell, 8), 222n);
  assert.equal(parent.memory.loadWord(cell, 8), 111n);
  api.zcp3WriteOutputBytes(parent, pending.outputs, words(3));
  api.zcp3LocalReply(parent, pending.header, pending.replyAddress, 0, 8n);
  parentReleased = true;
  assert.equal(parent.core.runSlice(1_000_000).kind, 'halt');
  assert.deepEqual(calls, [22n, 33n]);
  assert.equal(parent.memory.loadWord(cell, 8), 333n);
  assert.equal(child.memory.loadWord(cell, 8), 222n);
  assert.equal(api.contextSlots.size, 0);
  api.clearZcp3Hold(peer);
  assert.equal(child.memory.describeMappings().length, 0);
  assert.equal(parent.memory.loadWord(shared, 8), 456n);
  api.clearZcp3Hold(mounted);
  assert.equal(parent.memory.describeMappings().length, 0);
  console.log('ZCP3 OS 52/53: executable target, stack leases, shared worker, independent CQ and COW child passed');
} finally { fs.rmSync(work, { recursive: true, force: true }); }
