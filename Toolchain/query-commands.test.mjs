import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundle, repo, runtimeSource } from './zcp3-migration-fixture.mjs';
import { guestTargets, resolveObrc } from './Build/Plan.mjs';

const compiler = resolveObrc(repo);
const temp = path.join(os.tmpdir(), 'opencode');
const work = fs.mkdtempSync(path.join(fs.existsSync(temp) ? temp : os.tmpdir(), 'query-commands-'));
const words = (...values) => {
  const bytes = Buffer.alloc(8 * values.length);
  values.forEach((v, i) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(v)), i * 8));
  return bytes;
};
const list = (bytes) => Array.from({ length: bytes.length / 8 }, (_, i) => Buffer.from(bytes).readBigUInt64LE(i * 8));
const counted = (value) => Buffer.concat([words(Buffer.byteLength(value)), Buffer.from(value)]);

try {
  const { ZbinRuntime } = await bundle(runtimeSource);
  const targets = guestTargets(repo, { root: path.join(work, 'unused-root') });
  function compile(id) {
    const target = targets.find(candidate => candidate.id === id);
    assert.ok(target, id);
    const output = path.join(work, id.replaceAll('/', '-') + '.zbin');
    const r = spawnSync(compiler, [...target.sources, ...target.flags, '-o', output],
      { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    assert.equal(r.status, 0, `${id}\n${r.error ?? ''}\n${r.stdout}\n${r.stderr}`);
    return fs.readFileSync(output);
  }
  const images = Object.fromEntries(['bin/df', 'bin/ls', 'os/sh'].map(id => [id, compile(id)]));
  const libraries = ['obr.sys.print', 'obr.text.line', 'obr.sys.oct', 'obr.fs.path', 'obr.term.key', 'obr.keymap']
    .map(name => ({ name, bytes: compile('lib/' + name) }));

  function run(id, args, { usage = [777, 3320, 80, 17], usageError = 0, blockError = 0, limitError = 0, queryError = 0 } = {}) {
    const start = 0x31000000n;
    const heap = start + 4096n;
    const initial = Buffer.alloc(4096);
    const argv = [id.split('/').at(-1), ...args];
    const abi = start + 64n + BigInt(argv.length * 16);
    words(argv.length, start + 64n, 0, 0, abi).copy(initial);
    words(1, 1, 1).copy(initial, Number(abi - start));
    let at = Number(abi - start) + 24;
    argv.forEach((arg, i) => {
      words(start + BigInt(at), Buffer.byteLength(arg)).copy(initial, 64 + i * 16);
      at += initial.write(arg, at);
    });
    let mapped = heap, failure, exit, snapshot = false;
    const output = [[], [], []], volume = [], blocks = [], limits = [];
    const policy = new Map([[7n, [32n, 64n]], [9n, [1048577n, 2097152n]]]);
    const runtime = new ZbinRuntime({ extraMappings: [
      { kind: 'ram', start, memory: initial, readable: true, writable: false, executable: false },
      { kind: 'ram', start: heap, memory: Buffer.alloc(32 * 1024 * 1024), readable: true, writable: true, executable: false },
    ], platform: { svc(frame, _, { memory }) {
      try {
        const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, , cq] = list(frame);
        assert.deepEqual([endpoint, generation, queue, object], [1n, 1n, 1n, 0n]);
        const vectors = (address, count) => Array.from({ length: Number(count) }, (_, i) => list(memory.readRange(address + BigInt(i * 16), 16n)));
        const input = Buffer.concat(vectors(ip, ic).map(([a, n]) => Buffer.from(memory.readRange(a, n))));
        const text = (off = 0) => {
          assert.equal(Number(input.readBigUInt64LE(off)), input.length - off - 8);
          return input.subarray(off + 8).toString();
        };
        let status = 0, reply = Buffer.alloc(0);
        switch (Number(op)) {
          case 1: reply = words(50, 1, 50, 1000, 1000); break;
          case 4: [exit] = list(input); break;
          case 5: status = 10; break; // No profile or host file access.
          case 8: {
            const fd = Number(input.readBigUInt64LE());
            const data = input.subarray(16);
            assert.equal(Number(input.readBigUInt64LE(8)), data.length);
            output[fd].push(data); reply = words(data.length); break;
          }
          case 90:
          case 15: {
            const p = text(op === 90n ? 8 : 0);
            if (p === '/' || p === '/dir') reply = words(20, 2, 0, 0, 493, 1000, 1000);
            else if (p === '/dir/sparse') reply = words(21, 1, 999999, 0, 420, 1000, 1000);
            else if (p === '/dir/small') reply = words(22, 1, 1, 0, 420, 1000, 1000);
            else status = 10;
            if (op === 90n && !status) reply = Buffer.concat([reply, words(0, 0, 1, 1, 1, 0)]);
            break;
          }
          case 16:
            assert.equal(text(16), '/dir'); assert.equal(snapshot, false); snapshot = true;
            reply = Buffer.concat([words(99, 2, 1), words(21, 1, 999999, 0, 420, 1000, 1000), counted('sparse'),
              words(22, 1, 1, 0, 420, 1000, 1000), counted('small')]); break;
          case 17: assert.deepEqual(list(input), [99n]); assert.equal(snapshot, true); snapshot = false; break;
          case 18: {
            const size = input.readBigUInt64LE(16);
            reply = words(mapped); mapped += (size + 4095n) / 4096n * 4096n;
            assert.ok(mapped <= heap + 32n * 1024n * 1024n); break;
          }
          case 19: break;
          case 30: reply = counted('/'); break;
          case 41: reply = words(1, 0); break;
          case 46: status = 30; break;
          case 70: reply = words(1000, 1000, 1000, 1000); break;
          case 104:
            assert.equal(input.length, 0); volume.push(op);
            if (usageError) status = usageError; else reply = words(...usage);
            break;
          case 105: {
            const p = text(); blocks.push(p);
            if (blockError && p.endsWith('/sparse')) status = blockError;
            else {
              assert.ok(p === '/dir/sparse' || p === '/dir/small', p);
              reply = words(p.endsWith('/sparse') ? 3 : 0);
            }
            break;
          }
          case 108: {
            const [resource, action, current, maximum] = list(input);
            limits.push([resource, action, current, maximum]);
            assert.ok(policy.has(resource));
            if (action === 0n) {
              assert.deepEqual([current, maximum], [0n, 0n]);
              if (queryError) { status = queryError; break; }
            }
            else {
              assert.equal(action, 1n);
              if (limitError) { status = limitError; break; }
              assert.ok(current <= maximum && maximum <= policy.get(resource)[1]);
              policy.set(resource, [current, maximum]);
            }
            reply = words(...policy.get(resource)); break;
          }
          default: assert.fail(`unexpected ZKABI2 op ${op}`);
        }
        let n = 0;
        for (const [a, size] of vectors(xp, xc)) {
          const bytes = reply.subarray(n, n + Number(size));
          if (bytes.length) memory.writeRange(a, BigInt(bytes.length), bytes);
          n += bytes.length;
        }
        assert.equal(n, reply.length);
        memory.writeRange(cq, 64n, words(endpoint, generation, queue, tag, status, n, 0, 1));
        return status;
      } catch (err) { failure = err; throw err; }
    } } });
    const { core } = runtime.loadExecutable(images[id], { registers: [0n, start], libraries });
    let result;
    for (let i = 0; i < 100; i++) {
      result = core.runSlice(1_000_000);
      if (result.kind !== 'limit' && result.kind !== 'yield') break;
    }
    if (failure) throw failure;
    assert.equal(result.kind, 'halt', result.fault?.detail);
    assert.equal(snapshot, false);
    return { exit, out: Buffer.concat(output[1]).toString(), err: Buffer.concat(output[2]).toString(), volume, blocks, limits };
  }
  const df = (args, options) => run('bin/df', args, options);
  const ls = (args, options) => run('bin/ls', args, options);
  const sh = (script, options) => run('os/sh', ['-c', script], options);
  const posix = df(['-P', '/', '/dir']);
  assert.equal(posix.exit, 0n);
  assert.equal(posix.out, 'Filesystem 512-blocks Used Available Capacity Mounted on\nnas 9 2 7 19% /\nnas 9 2 7 19% /dir\n');
  assert.equal(posix.volume.length, 1);
  assert.match(df(['-P', '-k']).out, /^Filesystem 1024-blocks.*\nnas 5 1 4 19% \/\n$/);
  const nodes = df(['-i', '-t', '/', '/dir', '/missing']);
  assert.equal(nodes.exit, 1n); assert.equal(nodes.volume.length, 1);
  assert.equal(nodes.err, 'df: /missing: No such file or directory\n');
  assert.equal(nodes.out, 'nas 80 17 63 21% /\nnas 80 17 63 21% /dir\ntotal 80 17 63 21% -\n');
  assert.match(df(['-P', '-i']).out, /^Filesystem Inodes IUsed IFree IUse%/);
  assert.equal(df(['-P', '-t']).err, 'df: -P and -t are mutually exclusive\n');
  assert.equal(df(['-Q']).err, 'df: invalid option\n');
  assert.match(df(['--help']).out, /^usage: df /);
  for (const [args, err] of [[[], 'file system'], [['-i'], 'inode']]) {
    const unavailable = df(args, { usageError: 2 });
    assert.equal(unavailable.exit, 1n); assert.equal(unavailable.out, '');
    assert.equal(unavailable.err, `df: ${err} statistics unavailable\n`);
  }
  assert.equal(df([], { usage: [2n ** 63n - 1n, 1, 0, 0] }).exit, 1n);
  assert.equal(df([], { usage: [0, 0, 0, 0] }).out, 'nas 0 0 0 0% /\n');
  const huge = df(['-P'], { usage: [2n ** 62n, 2n ** 62n - 1n, 1, 1] });
  assert.equal(huge.exit, 0n); assert.match(huge.out, / 51% \/\n$/);
  assert.equal(df(['-i'], { usage: [0, 0, 5, 6] }).err, 'df: inode statistics unavailable\n');

  assert.deepEqual(ls(['-1', '/dir']).blocks, []);
  assert.equal(ls(['-s', '/dir/sparse']).out, '2 /dir/sparse\n');
  assert.equal(ls(['-sk', '/dir/sparse']).out, '2 /dir/sparse\n');
  const long = ls(['-l', '/dir']);
  assert.equal(long.exit, 0n); assert.match(long.out, /^total 2\n/);
  assert.deepEqual(long.blocks, ['/dir/sparse', '/dir/small']);
  const partial = ls(['-ls', '/dir'], { blockError: 2 });
  assert.equal(partial.exit, 1n); assert.match(partial.out, /^total \?\n/);
  assert.match(partial.out, /^\? .*sparse$/m); assert.match(partial.out, /^0 .*small$/m);
  assert.equal(partial.err, 'ls: /dir/sparse: allocated blocks unavailable\n');
  const deniedBlocks = ls(['-s', '/dir/sparse'], { blockError: 3 });
  assert.equal(deniedBlocks.exit, 1n); assert.equal(deniedBlocks.out, '? /dir/sparse\n');
  assert.equal(ls(['-s', '/missing']).exit, 2n);

  const limits = sh('ulimit -n; ulimit -Hn; ulimit -Sn 20; ulimit -n; ulimit -Hn 24; ulimit -Hn; ulimit -v; ulimit -v 1048579; ulimit -v');
  assert.equal(limits.exit, 0n);
  assert.equal(limits.out, '32\n64\n20\n24\n1048577\n1048579\n');
  assert.deepEqual(limits.limits.filter(([, action]) => action === 1n), [[7n, 1n, 20n, 64n], [7n, 1n, 20n, 24n], [9n, 1n, 1048579n, 1048579n]]);
  const denied = sh('ulimit -n 12; echo "$?"; ulimit -n', { limitError: 3 });
  assert.equal(denied.out, '1\n32\n'); assert.match(denied.err, /permission denied/);
  const unavailable = sh('ulimit -n 12', { queryError: 2 });
  assert.equal(unavailable.exit, 1n);
  assert.equal(unavailable.err, 'sh: ulimit: resource limits are not available on this system\n');
  assert.deepEqual(unavailable.limits, [[7n, 0n, 0n, 0n]]);
  const raised = sh('ulimit -Hn 24; ulimit -n 25; echo "$?"; ulimit -Sn; ulimit -Hn');
  assert.equal(raised.out, '1\n24\n24\n');
  assert.deepEqual(raised.limits.filter(([, action]) => action === 1n), [[7n, 1n, 24n, 24n]]);
  for (const script of ['ulimit', 'ulimit -u 1', 'ulimit -f', 'ulimit -n 9223372036854775808']) {
    const refused = sh(script);
    assert.notEqual(refused.exit, 0n); assert.deepEqual(refused.limits, []);
  }
  console.log('query-commands: df sampling and units, ls real blocks, and Shell resource controls on ZCP3');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
