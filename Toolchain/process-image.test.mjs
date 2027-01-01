import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildProcps, compilerIncludes, details, page, procpsWork, record, repo, words } from './fixtures/procps-runtime.mjs';

if (process.argv.includes('--browser')) {
  const { guestProcps } = await import('./fixtures/procps-browser.mjs');
  await guestProcps(async run => {
    const launch = await run('/bin/sleep 200 &');
    const pid = Number(/^\[\d+\]\s+(\d+)/m.exec(launch)?.[1]);
    assert.ok(pid > 1, launch);
    try {
      const row = await run(`ps -p${pid} -o comm=,args=,exe=`);
      assert.equal(row.replace(/ +/gu, ' '), 'sleep /bin/sleep 200 /bin/sleep');
    } finally {
      await run(`kill ${pid}`);
    }
    console.log('PASS isolated guest image path and immutable startup arguments');
  });
} else {
  const work = procpsWork();
  const lib = path.join(repo, 'Compiler/ObrCompiler/lib');
  compilerIncludes.unshift(lib);
  try {
    const run = buildProcps(work);
    const args = ['-e', '--cols=200', '-o', 'pid,ruid,euid,rgid,egid,stat,tname,args,exe'];
    const enumerate = () => page(0, 1, record(20, 'app'), record(21, 'other', { uid: 500 }), record(22, 'setid'));
    const info = pid => {
      if (pid === 20) return details('app', { tty: '/dev/pts/2', exe: '/opt/app', args: ['custom-argv0', '中文', ''] });
      if (pid === 21) return details('other', { uid: 500, tty: '/dev/private', exe: '/secret/other', args: ['other-secret'] });
      return details('setid', { euid: 0, egid: 0, tty: '/dev/private', exe: '/secret/setid', args: ['setid-secret'] });
    };
    const visible = run('ps', args, { enumerate, info });
    assert.equal(visible.code, 0, visible.stderr);
    assert.match(visible.stdout, /20\s+100\s+100\s+100\s+100\s+Rsl\+\s+pts\/2\s+custom-argv0 中文 ''\s+\/opt\/app/);
    assert.match(visible.stdout, /21\s+500\s+500\s+100\s+100\s+Rl\s+\?\s+\[other\]\s+-/);
    assert.match(visible.stdout, /22\s+100\s+0\s+100\s+0\b.*\[setid\]/);
    assert.doesNotMatch(visible.stdout, /secret|private/);

    const root = run('ps', ['-p21', '-o', 'args=,exe='], { enumerate, info, credentials: [0, 0, 0, 0] });
    assert.match(root.stdout.trim(), /^\[other\]\s+-$/);

    const reuse = run('ps', ['-p20', '-o', 'pgid=,args=,exe='], {
      enumerate, info: () => details('app', { group: 55, exe: '/replacement', args: ['replacement'] }),
    });
    assert.match(reuse.stdout.trim(), /^20\s+\[app\]\s+-$/);
    assert.doesNotMatch(reuse.stdout, /replacement|55/);
    const noIdentity = run('ps', ['-p20', '-o', 'vsz='], {
      enumerate, info: () => details('app', { group: 55 }),
      taskStats: () => assert.fail('must not request stats for an unverified op89 record'),
    });
    assert.equal(noIdentity.code, 0, noIdentity.stderr);
    assert.equal(noIdentity.stdout.trim(), '-');

    for (const taskStats of [
      () => ({ status: 9 }),
      () => ({ data: words(1, 120_000_000_000n) }),
      () => ({ data: words(2, 120_000_000_000n, 0, 0, 0, 0, 4096, 4096, 0, 0, 20, 0, 1, 0, 0, 0) }),
    ]) {
      const staleStats = run('ps', ['-p20', '-o', 'pid=,vsz=,rss=,ni=,comm='], { enumerate, info, taskStats });
      assert.equal(staleStats.code, 0, staleStats.stderr);
      assert.deepEqual(staleStats.taskLookups, [[20, 1]]);
      assert.match(staleStats.stdout.trim(), /^20\s+-\s+-\s+-\s+app$/);
    }

    const path = '/opt/' + 'x'.repeat(300);
    const large = details('app', { exe: path, args: ['app', 'z'.repeat(8000)] });
    const retried = run('ps', ['-p20', '--cols=512', '-o', 'exe='], { enumerate, info: (_pid, call, size) => {
      if (call === 1) {
        assert.ok(BigInt(large.data.length) > size);
        return { status: 11, detail: large.data.length };
      }
      assert.equal(size, BigInt(large.data.length));
      return large;
    } });
    assert.equal(retried.code, 0, retried.stderr);
    assert.deepEqual(retried.lookups, [20, 20]);
    assert.equal(retried.stdout.trim(), path);

    for (const malformed of [
      () => { const { data } = info(20); return { data: data.subarray(0, data.length - 1) }; },
      () => details('app', { exe: Buffer.from([0xff]), args: ['rejected'] }),
      () => details('app', { args: ['bad\0arg'], exe: '/bad' }),
      () => ({ status: 10 }),
    ]) {
      const result = run('ps', ['-p20', '-o', 'args=,exe='], { enumerate, info: malformed });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout.trim(), /^\[app\]\s+-$/);
      assert.deepEqual(result.taskLookups, []);
    }
    const thread = (tid, generation, next = 0) => ({ data: words(tid, generation, next, next ? 2 : 0,
      120_000_000_000n, 100_000_000_000n, 0, 0, 0, 2, 4, 6, 0, 20, 0, -1, -1, -1, -1) });
    for (const threadStats of [
      (_pid, _generation, tid) => tid === 0 ? thread(101, 1, 102) : { status: 9 },
      (_pid, _generation, tid) => tid === 0 ? thread(101, 1, 102) : thread(102, 8),
      (_pid, _generation, tid) => tid === 0 ? thread(101, 1, 102) : thread(102, 2, 101),
      () => ({ data: thread(101, 1).data.subarray(0, 144) }),
      () => ({ status: 10 }),
    ]) {
      const result = run('ps', ['-p20', '-m', '-o', 'pid=,tid=,comm='], { enumerate, info, threadStats });
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout.trim(), /^20\s+-\s+app$/);
      assert.ok(result.threadLookups.length > 0 && result.threadLookups.length <= 2);
    }
    console.log('PASS ZCP3 op89: counted argv, exe, cross-identity redaction, replacement, SMALL and malformed details');
  } finally {
    compilerIncludes.shift();
    fs.rmSync(work, { recursive: true, force: true });
  }
}
