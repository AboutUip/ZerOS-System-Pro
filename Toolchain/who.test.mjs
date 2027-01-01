import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guestTargets, resolveObrc } from './Build/Plan.mjs';
import { processEntry } from './obr-language-test-process.mjs';
import { bundle, repo, runtimeSource } from './zcp3-migration-fixture.mjs';

const temp = path.join(os.tmpdir(), 'opencode');
const work = fs.mkdtempSync(path.join(fs.existsSync(temp) ? temp : os.tmpdir(), 'who-zbin-'));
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
  const image = compile('bin/who');
  const libraries = [{ name: 'obr.sys.print', bytes: compile('lib/obr.sys.print') }];

  const rows = [[70, 1001, 301, 50, 1, 23456, 0], [71, 1002, 302, 51, 1, -1, 0], [72, 1001, 303, 53, 1, 0, 0]];
  const names = new Map([[1001n, 'guest'], [1002n, 'operator']]);
  const counted = text => Buffer.concat([words(Buffer.byteLength(text)), Buffer.from(text)]);
  function run(args = [], { entries = rows, session, account, sid = 50, ttyStatus = 0, write } = {}) {
    const start = processEntry(['who', ...args], binding);
    const queries = [], accounts = [], tty = [], out = [], err = [];
    let exit, failure;
    const runtime = new ZbinRuntime({ extraMappings: [start.mapping], platform: { svc(frame, _, { memory }) {
      try {
        const [owner, epoch, queue, tag, op, object, ip, ic, xp, xc, , cq] = unpack(frame);
        assert.deepEqual([owner, epoch, queue, object], [...binding, 0n]);
        const vectors = (address, size) => Array.from({ length: Number(size) }, (_, i) => unpack(memory.readRange(address + 16n * BigInt(i), 16n)));
        const input = Buffer.concat(vectors(ip, ic).map(([address, size]) => Buffer.from(memory.readRange(address, size))));
        let status = 0;
        let reply = Buffer.alloc(0);
        if (op === 107n) {
          const [table, index] = unpack(input);
          const row = BigInt.asIntN(64, index);
          assert.equal(table, 2n);
          queries.push(row);
          const fault = session?.(row);
          if (fault?.status) status = fault.status;
          else if (fault?.reply) reply = fault.reply;
          else if (row === -1n) reply = words(entries.length, 0, 0, 0, 0, 0, 0, 0);
          else reply = words(entries.length, ...entries[Number(row)]);
        } else if (op === 61n) {
          const [uid] = unpack(input);
          assert.equal(input.length, 8);
          accounts.push(uid);
          const fault = account?.(uid);
          const name = names.get(uid);
          if (fault) status = fault;
          else if (name === undefined) status = 10;
          else reply = Buffer.concat([words(uid, 1000), counted(name), counted('/home/' + name), counted('/os/sh')]);
        } else if (op === 72n) {
          assert.deepEqual(input, words(-1));
          tty.push(op);
          if (ttyStatus) status = ttyStatus;
          else reply = counted('/dev/pts/7');
        } else if (op === 1n) {
          assert.equal(input.length, 0);
          reply = words(80, 50, 80, 0, 0);
        } else if (op === 52n) {
          assert.deepEqual(input, words(0));
          reply = Buffer.concat([words(0, 1, 80, 50, 0, 80, sid, 1), counted('who')]);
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
      } catch (error) { failure = error; throw error; }
    } } });
    const { core } = runtime.loadExecutable(image, { registers: [0n, start.entry], libraries });
    let result;
    for (let i = 0; i < 64; i++) {
      result = core.runSlice(1_000_000);
      if (result.kind !== 'yield' && result.kind !== 'limit') break;
    }
    if (failure) throw failure;
    assert.equal(result.kind, 'halt', result.fault?.detail);
    return { exit, queries, accounts, tty, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() };
  }

  const all = 'guest tty-node:301 mono:23456ms\noperator tty-node:302 ?\nguest tty-node:303 mono:0ms\n';
  const normal = run();
  assert.equal(normal.exit, 0n);
  assert.equal(normal.out, all);
  assert.equal(normal.err, '');
  assert.deepEqual(normal.queries, [-1n, 0n, 1n, 2n]);
  assert.deepEqual(normal.accounts, [1001n, 1002n, 1001n]);
  assert.equal(run(['-H', '-T', '-u']).out,
    'NAME S LINE TIME IDLE\nguest ? tty-node:301 mono:23456ms ?\noperator ? tty-node:302 ? ?\nguest ? tty-node:303 mono:0ms ?\n');
  assert.equal(run(['-H', '-T', '-u', '-s']).out, 'NAME LINE TIME\n' + all);
  for (const args of [['-m'], ['am', 'I'], ['--', 'am', 'i']]) {
    const selected = run(args);
    assert.equal(selected.exit, 0n);
    assert.equal(selected.out, 'guest tty-node:301 mono:23456ms\n');
    assert.deepEqual(selected.accounts, [1001n]);
    assert.deepEqual(selected.tty, [72n]);
  }
  assert.equal(run(['-H', '-m'], { sid: 99 }).out, 'NAME LINE TIME\n');
  assert.equal(run(['-m'], { ttyStatus: 30 }).out, '');
  assert.equal(run(['-m'], { ttyStatus: 9 }).err, 'who: cannot identify controlling terminal\n');
  assert.equal(run(['-m'], { sid: 0 }).err, 'who: cannot identify current session\n');
  const quick = run(['-q', '-m', '-H', '-T', '-u']);
  assert.equal(quick.out, 'guest\noperator\nguest\n# users=3\n');
  assert.deepEqual(quick.tty, []);
  for (const [args, out] of [[[], ''], [['-H'], 'NAME LINE TIME\n'], [['-q'], '# users=0\n']]) {
    const empty = run(args, { entries: [] });
    assert.equal(empty.exit, 0n); assert.equal(empty.out, out);
    assert.deepEqual(empty.queries, [-1n]); assert.deepEqual(empty.accounts, []);
  }
  for (const args of [[], ['-m'], ['-q']]) {
    const denied = run(args, { session: () => ({ status: 3 }) });
    assert.equal(denied.exit, 1n); assert.equal(denied.out, '');
    assert.equal(denied.err, 'who: session table access denied\n');
    assert.deepEqual(denied.accounts, []); assert.deepEqual(denied.tty, []);
  }
  for (const [row, status, message] of [[-1n, 2, 'active session table unavailable'],
    [1n, 10, 'active session table changed; retry'], [1n, 14, 'cannot read active sessions'], [1n, 3, 'session table access denied']]) {
    const failed = run(['-H'], { session: i => i === row ? { status } : null });
    assert.equal(failed.exit, 1n); assert.equal(failed.out, ''); assert.equal(failed.err, `who: ${message}\n`);
  }
  const changed = run([], { session: i => i === 1n ? { reply: words(2, ...rows[1]) } : null });
  assert.equal(changed.err, 'who: active session table changed; retry\n');
  assert.equal(changed.out, '');
  const invalid = run([], { entries: [[70, 1001, 301, 50, 2, 23456, 10]] });
  assert.equal(invalid.err, 'who: invalid active session record\n');
  assert.deepEqual(invalid.accounts, []);
  assert.match(run([], { entries: [[70, 1003, 301, 50, 1, -1, 0]] }).out, /^uid:1003 tty-node:301 \?\n$/);
  const lookupFailed = run([], { account: uid => uid === 1002n ? 14 : 0 });
  assert.equal(lookupFailed.out, ''); assert.equal(lookupFailed.err, 'who: cannot resolve account for uid 1002\n');
  for (const [args, message] of [[['-Hm'], 'invalid option'], [['utmp'], 'file operand not supported'], [['am', 'me'], 'invalid operand']]) {
    const failed = run(args);
    assert.equal(failed.exit, 1n); assert.equal(failed.err, `who: ${message}\n`); assert.deepEqual(failed.queries, []);
  }
  const help = run(['--help']);
  assert.equal(help.exit, 0n); assert.match(help.out, /^usage: who /); assert.deepEqual(help.queries, []);
  assert.equal(run([], { write: data => ({ size: Math.min(5, data.length) }) }).out, all);
  for (const write of [() => ({ status: 14 }), () => ({ size: 0 })]) {
    const failed = run([], { write });
    assert.equal(failed.exit, 1n); assert.equal(failed.err, 'who: write error\n');
  }
  console.log('who: authorized ZCP3 sessions, account lookup, current terminal, options and failure paths');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
