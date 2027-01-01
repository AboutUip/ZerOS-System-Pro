import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildProcps, details, page, procpsWork, record, repo } from './fixtures/procps-runtime.mjs';

const work = procpsWork();
try {
  const run = buildProcps(work);
  const records = [record(20, 'sh'), record(21, 'ime'), record(22, 'ps')];
  const names = ['sh', 'ime', 'ps'];
  const args = [['/os/sh'], ['/bin/ime', 'serve'], ['ps', '-e', '-o', 'pid,user,comm,args,exe']];
  const enumerate = () => page(0, 1, ...records);
  const info = pid => details(names[pid - 20], {
    args: args[pid - 20], exe: ['/os/sh', '/bin/ime', '/bin/ps'][pid - 20], tty: '/dev/pts/2',
  });
  const files = { '/etc/passwd': 'guest:100:100:/home/guest:/os/sh\n' };

  const basic = run('ps', ['-o', 'pid,ppid,comm'], { enumerate, info });
  assert.equal(basic.code, 0, basic.stderr);
  assert.deepEqual(basic.lookups, [20, 21, 22], 'default terminal selection needs tty');
  assert.match(basic.stdout, /20\s+1\s+sh/);
  assert.match(basic.stdout, /21\s+1\s+ime/);
  assert.match(basic.stdout, /22\s+1\s+ps/);

  // This exact command was the second shell invocation in the guest repro.
  const full = run('ps', args[2].slice(1), { enumerate, info, files });
  assert.equal(full.code, 0, full.stderr);
  assert.deepEqual(full.lookups, [20, 21, 22]);
  assert.match(full.stdout, /20\s+guest\s+sh\s+\/os\/sh\s+\/os\/sh$/m);
  assert.match(full.stdout, /21\s+guest\s+ime\s+\/bin\/ime serve\s+\/bin\/ime$/m);
  assert.match(full.stdout, /22\s+guest\s+ps\s+ps -e -o\b.*\/bin\/ps$/m);

  const formatted = run('ps', ['-p20', '-o', 'pid=,pgid=,tpgid=,stat=,time=,runns=,blockedns=,committed=,generation='],
    { enumerate, info, foreground: 77 });
  assert.equal(formatted.code, 0, formatted.stderr);
  assert.deepEqual(formatted.lookups, [20]);
  assert.match(formatted.stdout.trim(), /^20\s+20\s+77\s+Rsl\s+00:00:02\s+2345678901\s+456000000\s+65536\s+1$/);

  const noForeground = run('ps', ['-p20', '-o', 'pgid=,tpgid=,stat='],
    { enumerate, info, foreground: 77, handleTty: '/dev/pts/other' });
  assert.match(noForeground.stdout.trim(), /^20\s+-\s+Rsl$/);

  const timedOut = run('ps', args[2].slice(1), { enumerate, info: () => ({ status: 13 }), files });
  assert.equal(timedOut.code, 0, timedOut.stderr);
  assert.deepEqual(timedOut.lookups, [20]);
  assert.match(timedOut.stdout, /\[sh\]/);
  assert.doesNotMatch(timedOut.stdout, /\/os\/sh/);

  const top = run('top', ['-b', '-n', '2', '-d', '1', '-p20'], {
    enumerate, files, info: (pid, call) => details('sh', { runNs: 1_000_000_000 + call * 250_000_000 }),
  });
  assert.equal(top.code, 0, top.stderr);
  assert.deepEqual(top.lookups, [20, 20]);
  assert.match(top.stdout, /COMMIT/);
  assert.match(top.stdout, /\b25\.0\b/);
  const replaced = run('top', ['-b', '-n', '2', '-d', '1', '-p20'], {
    enumerate, files, info: (pid, call) => details('sh', { generation: call, runNs: 1_000_000_000 + call * 250_000_000 }),
  });
  assert.equal(replaced.code, 0, replaced.stderr);
  assert.doesNotMatch(replaced.stdout, /\b25\.0\b/);

  const zone = '/usr/share/zoneinfo/Asia/Shanghai';
  const zoneFile = fs.readFileSync(path.join(repo, 'ZerOS-PRO/Resource/TimeZone/zoneinfo/Asia/Shanghai'));
  const tasks = new Map([[1, 'init'], ...Array.from({ length: 10 }, (_, i) => [20 + i, i === 9 ? '作業' : `worker-${i}`])]);
  const allTasks = {
    environment: ['TZ=Asia/Shanghai'],
    files: { ...files, [zone]: zoneFile },
    enumerate: () => page(0, 1, ...Array.from(tasks, ([pid, name]) => record(pid, name, {
      uid: pid === 1 ? 0 : 100, parent: pid === 1 ? 0 : 1,
    }))),
    info: pid => pid === 1 ? { status: 10 } : details(tasks.get(pid), { tty: '/dev/pts/2', args: [tasks.get(pid), '', 'ready'] }),
  };
  // Shanghai observed DST in July 1990, so the fixed UTC+8 fallback cannot pass this assertion.
  const once = run('top', ['--once'], { ...allTasks, wall: 646_790_400_000_000_000n });
  assert.equal(once.code, 0, once.stderr);
  assert.deepEqual(once.opened.filter(file => file === zone), [zone]);
  assert.deepEqual(once.lookups, [...tasks.keys()]);
  assert.match(once.stdout, /^top - 09:00:00\b/);
  assert.match(once.stdout, /作業/m);
  assert.doesNotMatch(once.stdout, /\x1b/);

  const interactive = run('top', ['-d', '0.125'], {
    ...allTasks, environment: ['TZ=UTC'],
    terminal: { columns: 283, rows: 61, keys: [null, 'n', '1', '\r', 'q'] },
  });
  assert.equal(interactive.code, 0, interactive.stderr);
  assert.deepEqual(interactive.opened.filter(file => file === zone), []);
  assert.deepEqual(interactive.modes, [0, 7]);
  assert.deepEqual(interactive.cursors, [0, 0, 0]);
  assert.deepEqual(interactive.reads.map(({ deadline }) => deadline), [120_125_000_000n, 120_250_000_000n, 0n, 0n, 120_375_000_000n]);
  assert.ok(interactive.reads[0].output.startsWith('\x1b[?1049h\x1b[?25l'));
  assert.match(interactive.reads[0].output, /top - 22:13:20\b/);
  assert.match(interactive.reads[0].output, /作業/);
  assert.match(interactive.reads[2].output, /Maximum tasks \(0 for unlimited\): _/);
  assert.match(interactive.reads[3].output, /Maximum tasks \(0 for unlimited\): 1_/);
  const thirdFrame = interactive.reads[4].output.slice(interactive.reads[3].output.length);
  assert.match(thirdFrame, /top - 22:13:20\b/);
  assert.doesNotMatch(thirdFrame, /作業/);
  assert.match(thirdFrame, /\x1b\[9;1H\x1b\[[^m]+m {283}\x1b\[0m/);
  assert.ok(interactive.stdout.endsWith('\x1b[?1049l\x1b[?25h'));

  const immediate = run('top', ['-d0', '-p20'], { enumerate, info, terminal: { keys: ['q'] } });
  assert.equal(immediate.code, 0, immediate.stderr);
  assert.equal(immediate.reads.length, 1);
  assert.deepEqual(immediate.modes, [0, 7]);

  const namesByPid = new Map([[20, 'alpha'], [21, 'beta'], [22, 'gamma']]);
  const sustained = {
    pid: 21, environment: allTasks.environment, files: allTasks.files,
    enumerate: () => page(0, 1, ...Array.from(namesByPid, ([pid, name]) => record(pid, name))),
    info: pid => details(namesByPid.get(pid), {
      tty: pid === 20 ? '/dev/pts/9' : pid === 21 ? '/dev/pts/2' : '/dev/pts/1',
      args: [namesByPid.get(pid)],
    }),
    terminal: { columns: 110, rows: 27, keys: [...Array(5).fill(null), 'q'] },
  };
  function stableRefresh(runResult) {
    assert.equal(runResult.code, 0, runResult.stderr);
    assert.deepEqual(runResult.opened.filter(file => file === zone), [zone]);
    assert.equal(runResult.reads.length, sustained.terminal.keys.length);
    const samples = runResult.reads.map(({ heapUsed }) => heapUsed);
    assert.ok(samples[1] > 0);
    assert.ok(samples.slice(2).every(used => used === samples[1]), `language heap after both snapshots warm: ${samples.join(', ')}`);
    return samples;
  }
  const sustainedTop = run('top', ['-d0.1'], sustained);
  const heapSamples = stableRefresh(sustainedTop);
  assert.equal(sustainedTop.calls.filter(op => op === 72).length, 0);
  assert.deepEqual(sustainedTop.lookups, Array(6).fill([...namesByPid.keys()]).flat());

  const ttySort = run('top', ['-d0.1', '-o', '-TTY'], sustained);
  stableRefresh(ttySort);
  assert.match(ttySort.reads[0].output, /gamma[\s\S]*beta[\s\S]*alpha/);
  assert.equal(ttySort.calls.filter(op => op === 72).length, 6);

  const foregroundSort = run('top', ['-d0.1', '-o', 'TPGID'], {
    ...sustained, foreground: sample => sample % 2 === 0 ? 0 : 21,
    info: pid => pid === 21 ? details('beta', { tty: '', args: ['beta'] }) : sustained.info(pid),
  });
  stableRefresh(foregroundSort);
  const frame = i => foregroundSort.reads[i].output.slice(i === 0 ? 0 : foregroundSort.reads[i - 1].output.length);
  assert.match(frame(0), /beta[\s\S]*alpha[\s\S]*gamma/);
  assert.match(frame(1), /alpha[\s\S]*beta[\s\S]*gamma/);
  assert.match(frame(2), /beta[\s\S]*alpha[\s\S]*gamma/);
  console.log(`top language heap (bytes, six refreshes): ${heapSamples.join(', ')}`);
  console.log('PASS C4 ps/top: ZKABI2 details, CPU samples, unfiltered TZif batch and raw multi-frame PTY');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
