import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guestTargets, resolveObrc } from './Build/Plan.mjs';
import { processEntry } from './obr-language-test-process.mjs';
import { bundle, repo, runtimeSource } from './zcp3-migration-fixture.mjs';

const temp = path.join(os.tmpdir(), 'opencode');
const work = fs.mkdtempSync(path.join(fs.existsSync(temp) ? temp : os.tmpdir(), 'syslog-zbin-'));
const binding = [1n, 1n, 1n];
const words = (...values) => {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), i * 8));
  return bytes;
};
const unpack = bytes => Array.from({ length: bytes.length / 8 }, (_, i) => Buffer.from(bytes).readBigUInt64LE(i * 8));

try {
  const { ZbinRuntime } = await bundle(runtimeSource);
  const targets = guestTargets(repo, { root: path.join(work, 'unused-root') });
  function compile(id) {
    const target = targets.find(item => item.id === id);
    assert.ok(target, id);
    const file = path.join(work, `${id.split('/').at(-1)}.zbin`);
    const built = spawnSync(resolveObrc(repo), [...target.sources, ...target.flags, '-o', file], {
      cwd: work, encoding: 'utf8', windowsHide: true, timeout: 60000,
    });
    assert.equal(built.status, 0, built.stderr || built.error?.message);
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
    return bytes;
  }
  const image = compile('bin/syslog');
  const libraries = [{ name: 'obr.sys.print', bytes: compile('lib/obr.sys.print') }];

  function run(args = [], { count = 0n, audit, write } = {}) {
    const start = processEntry(['syslog', ...args], binding);
    const queries = [], out = [], err = [];
    let exit;
    const runtime = new ZbinRuntime({ extraMappings: [start.mapping], platform: { svc(frame, _, { memory }) {
      const [owner, epoch, queue, tag, op, object, ip, ic, xp, xc, , cq] = unpack(frame);
      assert.deepEqual([owner, epoch, queue, object], [...binding, 0n]);
      const vectors = (address, size) => Array.from({ length: Number(size) }, (_, i) => unpack(memory.readRange(address + 16n * BigInt(i), 16n)));
      const input = Buffer.concat(vectors(ip, ic).map(([address, size]) => Buffer.from(memory.readRange(address, size))));
      let status = 0;
      let reply = Buffer.alloc(0);
      if (op === 107n) {
        const [table, index] = unpack(input);
        const seq = BigInt.asIntN(64, index);
        assert.equal(table, 1n);
        queries.push(seq);
        const result = audit?.(seq);
        if (result?.status) status = result.status;
        else if (result?.reply) reply = result.reply;
        else if (seq === -1n) reply = words(count, 0, 0, 0, 0, 0, 0, 0);
        else {
          assert.ok(seq >= 0n && seq < count);
          reply = words(count, seq, 72, seq === 0n ? 12 : 442, 0, 0, seq === 0n ? -1 : 0, 0);
        }
      } else if (op === 8n) {
        const [fd, length] = unpack(input.subarray(0, 16));
        assert.ok(fd === 1n || fd === 2n);
        const data = input.subarray(16);
        assert.equal(BigInt(data.length), length);
        const result = fd === 1n ? write?.(data, out.length) : null;
        if (result?.status) status = result.status;
        else {
          const size = result?.size ?? data.length;
          (fd === 1n ? out : err).push(data.subarray(0, size));
          reply = words(size);
        }
      } else if (op === 4n) [exit] = unpack(input);
      else assert.fail(`unexpected operation ${op}`);

      let at = 0;
      for (const [address, size] of vectors(xp, xc)) {
        const data = reply.subarray(at, at + Number(size));
        if (data.length) memory.writeRange(address, BigInt(data.length), data);
        at += data.length;
      }
      assert.equal(at, reply.length);
      memory.writeRange(cq, 64n, words(...binding, tag, status, at, 0, 1));
      return status;
    } } });
    const { core } = runtime.loadExecutable(image, { registers: [0n, start.entry], libraries });
    let result;
    for (let i = 0; i < 64; i++) {
      result = core.runSlice(1_000_000);
      if (result.kind !== 'yield' && result.kind !== 'limit') break;
    }
    assert.equal(result.kind, 'halt', result.fault?.message);
    return { exit, queries, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() };
  }

  const normal = 'SEQ PID KIND NAME ARG0 ARG1 RESULT\n';
  const raw = 'SEQ PID KIND ARG0 ARG1 RESULT\n';
  assert.deepEqual(run(), { exit: 0n, queries: [-1n], out: normal, err: '' });
  assert.deepEqual(run([], { count: 2n }), {
    exit: 0n, queries: [-1n, 0n, 1n], out: normal + '0 72 12 deny 0 0 -1\n1 72 442 unknown 0 0 0\n', err: '',
  });
  assert.equal(run(['--raw'], { count: 1n }).out, raw + '0 72 12 0 0 -1\n');
  for (const count of [256n, 257n, 300n, (1n << 63n) - 1n]) {
    const result = run(['--raw'], { count });
    const first = count - 256n;
    assert.equal(result.exit, 0n);
    assert.equal(result.err, '');
    assert.deepEqual(result.queries, [-1n, ...Array.from({ length: 256 }, (_, i) => first + BigInt(i))]);
    const rows = result.out.trimEnd().split('\n');
    assert.equal(rows.length, 257);
    assert.ok(rows[1].startsWith(`${first} `) && rows.at(-1).startsWith(`${count - 1n} `));
  }
  const wrapped = run([], { count: 3n, audit: seq => seq === 0n ? { status: 9 }
    : seq > 0n ? { reply: words(257, seq, 72, 442, 0, 0, 0, 0) } : null });
  assert.deepEqual(wrapped, { exit: 0n, queries: [-1n, 0n, 1n, 2n],
    out: normal + '1 72 442 unknown 0 0 0\n2 72 442 unknown 0 0 0\n', err: '' });
  assert.deepEqual(run([], { count: 1n, audit: seq => seq === 0n ? { status: 9 } : null }),
    { exit: 0n, queries: [-1n, 0n], out: normal, err: '' });
  for (const mode of [[], ['--raw']]) {
    for (const [status, message] of [[3, 'audit access denied'], [2, 'audit enumeration is unavailable'], [14, 'cannot read audit records']]) {
      assert.deepEqual(run(mode, { audit: () => ({ status }) }), { exit: 1n, queries: [-1n], out: '', err: `syslog: ${message}\n` });
    }
    const deniedDuringRead = run(mode, { count: 2n, audit: seq => seq === 1n ? { status: 3 } : null });
    assert.deepEqual(deniedDuringRead, { exit: 1n, queries: [-1n, 0n, 1n], out: '', err: 'syslog: audit access denied\n' });
  }
  const wrongSequence = run([], { count: 1n, audit: seq => seq === 0n ? { reply: words(1, 9, 72, 442, 0, 0, 0, 0) } : null });
  assert.equal(wrongSequence.out, '');
  assert.equal(wrongSequence.exit, 1n);
  const badReserved = run([], { count: 1n, audit: seq => seq === 0n ? { reply: words(1, 0, 72, 12, 0, 0, -1, 99) } : null });
  assert.equal(badReserved.out, '');
  assert.equal(badReserved.exit, 1n);
  const short = run(['--raw'], { count: 1n, write: data => ({ size: Math.min(5, data.length) }) });
  assert.equal(short.exit, 0n);
  assert.equal(short.out, raw + '0 72 12 0 0 -1\n');
  for (const write of [() => ({ status: 14 }), () => ({ size: 0 })]) {
    const broken = run([], { count: 1n, write });
    assert.equal(broken.exit, 1n);
    assert.equal(broken.err, 'syslog: cannot write output\n');
  }
  const brokenAfterRow = run(['--raw'], { count: 2n, write: (_, writes) => writes === 2 ? { status: 14 } : null });
  assert.equal(brokenAfterRow.exit, 1n);
  assert.equal(brokenAfterRow.out, raw + '0 72 12 0 0 -1\n');
  assert.deepEqual(run(['--bad']).queries, []);
  const help = run(['--help']);
  assert.equal(help.exit, 0n);
  assert.deepEqual(help.queries, []);
  console.log('PASS syslog: isolated ZCP3 op107 replay, format, zero sequence, bounded ring, authorization and I/O');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
