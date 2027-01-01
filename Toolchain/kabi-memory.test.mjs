/** Execute the real supervisor, Wire dispatcher, VFS, descriptor and mapping
 * code. Only OS operations are supplied by the isolated test machine. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { kernelSources, kernelZbinArgs, resolveObrc } from './Build/Plan.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const keep = process.env.KERNEL_TEST_OUTPUT;
const out = keep ? path.resolve(keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'kabi-memory-'));
fs.mkdirSync(out, { recursive: true });
const kernel = kernelSources(repo, { root: out });
const image = path.join(out, 'kabi-memory.zbin');
const cpu = path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native');

function bridge(start, data) {
  const at = Number;
  return { kind: 'bridge', start, length: BigInt(data.length), readable: true, writable: true,
    read(b, w) {
      if (w === 8) return data.readBigUInt64LE(at(b));
      let result = 0n;
      for (let i = w - 1; i >= 0; i--) result = (result << 8n) | BigInt(data[at(b) + i]);
      return result;
    },
    write(b, v, w) {
      if (w === 8) data.writeBigUInt64LE(BigInt.asUintN(64, v), at(b));
      else for (let i = 0; i < w; i++) data[at(b) + i] = Number((v >> BigInt(i * 8)) & 255n);
    },
    readBytes: (b, n) => data.subarray(at(b), at(b) + Number(n)),
    writeBytes: (b, bytes) => data.set(bytes, at(b)),
    fillBytes: (b, n, value) => data.fill(value, at(b), at(b) + Number(n)),
    moveBytes(from, to, n) { data.copyWithin(at(to), at(from), at(from) + Number(n)); return true; },
  };
}

try {
  const args = ['Toolchain/fixtures/kabi-memory.obr', 'ZerOS-PRO/Kernel/Test/probe.obr',
    ...kernel.sources.filter(f => path.basename(f) !== 'start.obr'), ...kernelZbinArgs,
    ...kernel.includes.flatMap(dir => ['-I', dir]), '-o', image];
  const result = spawnSync(resolveObrc(repo), args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const program = fs.readFileSync(image);
  assert.equal(program.toString('ascii', 0, 4), 'ZBIN');
  const { outputFiles } = await build({ stdin: {
    contents: `import { ZerOS as Loader } from './ZbinRuntime'; import { ZerOS as Core } from './Zcp3Core';
      export const Runtime = Loader.Hardware.Cpu.ZbinRuntime, Memory = Core.Hardware.Cpu.Zcp3Memory,
        Shared = Core.Hardware.Cpu.Zcp3SharedPages;`,
    resolveDir: cpu }, bundle: true, write: false, format: 'esm', platform: 'node' });
  const { Runtime, Memory, Shared } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const ram = Buffer.alloc(128 * 1024 * 1024);
  const clock = Buffer.alloc(512);
  clock.writeUInt32LE(0x4b4c435a); clock.writeUInt32LE(1 << 16, 4); clock.writeBigUInt64LE(1000000n, 32);
  const parent = new Memory([]), shared = new Shared();
  let parentCore, forkCore, child;
  const bindings = [];
  const calls = new Map();
  const floor = 0x1000000000n, ceiling = 0x2000000000n;
  let rejectedFill = false, rejectedUnmap = false, rejectedSync = false, rejectedShare = false, rejectedMap = false;
  let rollbackAddress, rollbackAttempts = 0;
  // An already-open NAS object. The path is never requested. Exercise the
  // actual NAS protocol codec, with deliberately short reads and writes.
  const nas = Buffer.from('abcdefghABCDEFGH');
  let reads = 0, writes = 0, flushes = 0, closed = false;
  function nasCall(op, args) {
    const [port, request, length, destination, capacity] = args.map(Number);
    assert.equal(port, 2);
    assert.equal(closed, false, 'mapped OFD must remain open');
    assert.ok(destination >= 0 && capacity >= 0 && destination <= ram.length - capacity);
    if (op === 6) {
      assert.equal(request, 71);
      assert.ok(length >= 4096 && length < 4112);
      const at = length - 4096;
      const copied = Math.min(3, capacity, nas.length - at);
      nas.copy(ram, destination, at, at + copied);
      reads++;
      return BigInt(copied);
    }
    assert.equal(op, 5);
    assert.ok(request >= 0 && length >= 8 && request <= ram.length - length);
    const input = ram.subarray(request, request + length);
    const reply = ram.subarray(destination, destination + capacity);
    if (input[0] === 3) {
      assert.equal(input.readUInt32LE(2), 71);
      closed = true;
      return 0n;
    }
    if (input[0] === 16) {
      assert.equal(input.readUInt16LE(6), 71);
      const at = Number(input.readBigUInt64LE(8)) - 4096;
      assert.equal(at, writes * 2);
      const count = Math.min(2, length - 16);
      input.copy(nas, at, 16, 16 + count);
      reply.writeBigUInt64LE(BigInt(count));
      writes++;
      return 8n;
    }
    assert.equal(input[0], 22);
    assert.equal(input.readBigUInt64LE(8), 71n);
    if (input[1] === 4) { flushes++; return 0n; }
    assert.equal(input[1], 22);
    [19, 1, 4112, 123, 0o600, 0, 0].forEach((v, i) => reply.writeBigUInt64LE(BigInt(v), 8 * i));
    return 56n;
  }
  const platform = { platformCall(group, operation, args) {
    const op = Number(operation);
    if (group === 4n) return nasCall(op, args);
    assert.equal(group, 1n);
    if (op === 36) return 0n;
    assert.ok(op === 49 || op === 51, `unexpected supervisor operation ${op}`);
    assert.equal(args.length, 5);
    const [target, action, va, param, n] = args;
    assert.ok(target > 0n);
    parentCore ??= target;
    if (target !== parentCore && !child) { child = parent.forkMemory(); forkCore = target; }
    assert.ok(target === parentCore || target === forkCore);
    const task = target === parentCore ? parent : child;
    const key = `${op}/${action}`;
    calls.set(key, (calls.get(key) ?? 0) + 1);
    if (op === 49) {
      const leases = [];
      if (action === 2n && param === 17n * 4096n && !rejectedMap) { rejectedMap = true; return -12n; }
      if (action === 4n && !rejectedUnmap) {
        leases.push({ address: va, length: 1n });
        rejectedUnmap = true;
      }
      if (action === 4n && va === rollbackAddress) {
        if (++rollbackAttempts === 1) leases.push({ address: va, length: 1n });
        else rollbackAddress = undefined;
      }
      return task.anonymousRange(action, va, param, n, floor, ceiling, 4096n, leases);
    }
    assert.ok(param + (action === 4n ? 24n : n) <= BigInt(ram.length) && n > 0n);
    assert.ok(va >= floor && va + n <= ceiling);
    if (action === 4n) {
      const [key, offset, logical] = [0, 8, 16].map(i => ram.readBigUInt64LE(Number(param) + i));
      assert.ok(key > 0n && offset % 4096n === 0n && logical <= n);
      if (logical === 15n && !rejectedShare) { rejectedShare = true; return -116n; }
      bindings.push({ key, offset, logical });
      return task.shareAnonymous(shared, va, n, key, offset, logical, 4096n);
    }
    assert.ok([1n, 2n, 3n].includes(action));
    // One failed fill after mapRange and one denied live read on sync.
    if (!rejectedFill && action === 2n && n === 13n) { rejectedFill = true; return -14n; }
    if (action === 2n && n === 14n) { rollbackAddress = va; return -14n; }
    if (!rejectedSync && action === 1n && n === 16n) { rejectedSync = true; return -16n; }
    if (action === 3n) { assert.equal(va % 8n, 0n); assert.equal(n, 8n); }
    try {
      task.validateRange(va, n, { ramOnly: true, read: action !== 2n, write: action === 2n });
    } catch { return -13n; }
    if (action === 2n) task.writeRange(va, n, ram.subarray(Number(param), Number(param + n)));
    else if (action === 3n) ram.writeBigUInt64LE(task.loadWord(va, 8), Number(param));
    else ram.set(task.readRange(va, n), Number(param));
    return n;
  } };
  const { core } = new Runtime({ platform, addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [bridge(0n, ram), bridge(9663741952n, clock)] }).loadExecutable(program, { supervisor: true });
  let stop, advanced = false;
  for (let i = 0; i < 200; i++) {
    stop = core.runSlice(1000000);
    if (stop.kind === 'yield') {
      assert.equal(advanced, false, 'one deadline boundary');
      clock.writeBigUInt64LE(1000001n, 32);
      advanced = true;
      continue;
    }
    if (stop.kind !== 'limit') break;
  }
  assert.equal(stop.kind, 'halt', stop.fault?.message);
  assert.equal(core.getRegister(0), 0n, `kabi-memory: case ${core.getRegister(0)}, ${JSON.stringify(Object.fromEntries(calls))}`);
  assert.ok(advanced, 'expired waiter was tested before timeout completion');
  for (const key of ['49/2', '49/3', '49/4', '51/1', '51/2', '51/3', '51/4']) assert.ok(calls.has(key), key);
  assert.ok(rejectedFill && rejectedUnmap && rejectedSync && rejectedShare, 'rollback, lease and writeback failures executed');
  assert.ok(rejectedMap, 'OS 49 failure after supervisor admission');
  assert.equal(rollbackAttempts, 2, 'failed cleanup kept its charge until the retry');
  assert.equal(nas.toString(), '12345678ABCDEFGH');
  assert.equal(reads, 6); assert.equal(writes, 4); assert.equal(flushes, 1); assert.equal(closed, true);
  assert.notEqual(bindings[0].key, bindings[1].key, 'VA reuse cannot restore an old backing');
  assert.equal(bindings[2].key, bindings[3].key, 'two opens of one VFS object use the same backing');
  assert.equal(bindings.at(-1).offset, 4096n);
  assert.equal(parent.describeMappings().length, 0, 'all parent mappings released');
  assert.equal(child.describeMappings().length, 0, 'all child mappings released');
  assert.equal(shared.prepare(bindings[2].key, 0n, 4096, 16, new Uint8Array(4096)), null, 'last unmap retires the generation');
  console.log(`kabi-memory: ZCP3 halt r0=0, ${stop.state.retired} instructions, ${JSON.stringify(Object.fromEntries(calls))}`);
  console.log('capacity: 9043968 B in three high mappings, one-byte-short limit, both allocation orders, shared aliases, COW rollback and exit verified');
} finally {
  if (!keep) fs.rmSync(out, { recursive: true, force: true });
}
