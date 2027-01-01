/** Exercise the actual arena client and netlib with the ZCP3 anonymous mapper.
 * The original constrained window is a negative control, independent of the
 * process-wide memory limit. No preallocated heap or network peer is used. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileLibrary, compileNetlib, compileSources, repo } from './curl-harness.mjs';
import { loadRuntime, startProcess, words, readWords } from './fixtures/curl-zbin.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'loader-capacity-'));
const machine = fs.readFileSync(path.join(repo, 'ZerOS-PRO/Kernel/Mm/machine.mr'), 'utf8');
const constant = name => BigInt(new RegExp(`Machine${name} = (\\d+)L`).exec(machine)[1]);
const origin = constant('TaskPoolUsableOriginBytes');
const pool = constant('TaskPoolLimitBytes') - origin;
const page = constant('VmPageBytes');
const quantum = constant('TaskWindowQuantumBytes');
const imageStart = origin + constant('TaskImageOffsetBytes');
const align = (n, step) => (n + step - 1n) / step * step;
try {
  const { Runtime } = await loadRuntime(path.join(repo, 'ZerOS-PRO/Hardware'), work);
  const sample = process.env.ZBIN_CAPACITY_SAMPLE;
  const libraries = sample ? ['netlib', 'obr.sys.print'].map(name => ({ name, bytes: fs.readFileSync(path.join(sample, 'lib', `${name}.zdll`)) }))
    : [compileNetlib(work), compileLibrary('obr.sys.print',
    [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], work)];
  const image = fs.readFileSync(sample ? path.join(sample, 'app/arena-static') : compileSources([path.join(repo, 'Toolchain/fixtures/zbin-guest-loader-arena.obr')],
    path.join(work, 'arena-static')));
  const probe = new Runtime({ addressSpace: { start: imageStart, end: origin + pool } }).loadExecutable(image, { libraries });
  const layoutEnd = probe.plan.mappings.reduce((end, m) => end > m.address + m.mappedBytes ? end : m.address + m.mappedBytes, probe.stackTop);
  const span = align(layoutEnd - origin, quantum);
  console.log('layout', { origin, mapped: probe.totalMappedBytes, layoutEnd, span,
    remaining: origin + span - layoutEnd, poolQuanta: pool / quantum });

  function execute(limit, floor) {
    const calls = [];
    let status;
    class Bounded extends Runtime {
      constructor(options) { super({ ...options, addressSpace: { start: imageStart, end: origin + span },
        memoryLimitBytes: origin + span - imageStart }); }
    }
    const loaded = startProcess(Bounded, image, { argv: ['arena-static'], libraries,
      dispatch(op, input) {
        const [a, b, n, rights, flags] = readWords(input);
        if (op === 4) { status = Number(a); return 0; }
        assert.ok(op === 18 || op === 19, `unexpected request ${op}`);
        if (op === 18) assert.deepEqual([a, b, rights, flags], [0n, 0n, 3n, 1n]);
        const bytes = align(op === 18 ? n : b, page);
        const generation = loaded.memory.mappingGeneration;
        const result = loaded.memory.anonymousRange(op === 18 ? 2n : 4n, op === 18 ? 0n : a,
          bytes, op === 18 ? rights : 0n, floor ?? loaded.stackTop, limit, page, []);
        calls.push({ op, bytes, result });
        if (result < 0n) {
          assert.equal(loaded.memory.mappingGeneration, generation);
          assert.equal(result, -12n);
          return 6;
        }
        return op === 18 ? words(result) : 0;
      } });
    for (let i = 0; i < 100 && status === undefined; i++) {
      const stop = loaded.core.runSlice(1000000);
      if (stop.kind === 'halt') break;
      assert.equal(stop.kind, 'limit', stop.fault?.message);
    }
    assert.notEqual(status, undefined);
    console.log('run', { limit, calls, status });
    return { status, calls };
  }
  // This reproduces the old OS 49 limit from the isolated browser run. Do
  // not require a particular image size from future compiler versions.
  const need = 2621440n + 131072n + 6291456n;
  if (sample) {
    const constrained = execute(origin + 16n * 1024n * 1024n);
    assert.equal(constrained.status, 17);
    assert.deepEqual(constrained.calls.map(c => c.bytes), [2621440n, 131072n, 6291456n]);
    assert.equal(constrained.calls.at(-1).result, -12n);
  }
  const short = execute(layoutEnd + need - page);
  assert.equal(short.status, 17);
  assert.equal(short.calls.at(-1).result, -12n);
  const exact = execute(layoutEnd + need);
  assert.equal(exact.status, 0);
  assert.deepEqual(exact.calls.filter(c => c.op === 18).map(c => c.bytes), [2621440n, 131072n, 6291456n]);
  assert.equal(exact.calls.filter(c => c.op === 19).length, 2);
  const detached = execute(0x2000000000n, 0x1000000000n);
  assert.equal(detached.status, 0);
  assert.deepEqual(detached.calls.map(c => [c.op, c.bytes]), exact.calls.map(c => [c.op, c.bytes]));
  for (const call of detached.calls.filter(c => c.op === 18)) {
    assert.ok(call.result >= 0x1000000000n && call.result + call.bytes <= 0x2000000000n);
  }

  // The same initial layout can have different live sets. No two processes
  // may share private backing, including at identical virtual addresses.
  const peer = new Runtime({ addressSpace: { start: imageStart, end: origin + span } }).loadExecutable(image, { libraries });
  const map = (task, size) => task.memory.anonymousRange(2n, 0n, size, 3n, task.stackTop, layoutEnd + need, page, []);
  const left = map(probe, page);
  const right = map(peer, need);
  assert.ok(left > 0n && right > 0n);
  probe.memory.writeRange(left, 8n, words(765));
  assert.equal(peer.wordAt(right), 0n);
  assert.equal(map(peer, page), -12n);
  assert.equal(probe.wordAt(left), 765n);
  assert.equal(peer.memory.anonymousRange(4n, right, need, 0n, peer.stackTop, layoutEnd + need, page, []), 0n);
  assert.equal(map(peer, page), right);
  console.log('ZCP3 map boundary, isolation, rejection and reuse passed');
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
