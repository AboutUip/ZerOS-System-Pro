import assert from 'node:assert/strict';

if (!process.argv.includes('--browser')) {
  await import('./command-multi-proc.test.mjs');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { buildProcps, details, page, procpsWork, record, repo, words } = await import('./fixtures/procps-runtime.mjs');
  const work = procpsWork();
  try {
    const run = buildProcps(work);
    const second = 1_000_000_000n;
    const start = 120n * second;
    const zone = '/usr/share/zoneinfo/Asia/Shanghai';
    const files = { [zone]: fs.readFileSync(path.join(repo, 'ZerOS-PRO/Resource/TimeZone/zoneinfo/Asia/Shanghai')) };
    const names = ['busy', 'sleeping', 'replaced'];
    const options = {
      environment: ['TZ=Asia/Shanghai'], files,
      enumerate: () => page(0, 1, ...names.map((name, i) => record(20 + i, name))),
      info: (pid, call) => details(names[pid - 20], { generation: pid === 22 && call > 3 ? 2 : 1, tty: '/dev/pts/2' }),
      systemStats(now) {
        const elapsed = now - start > second ? second : now - start;
        return { data: words(now, 2, 8 * 1024 * 1024, 2 * 1024 * 1024, 1234, 500, 45, 2,
          2, second + elapsed * 4n / 10n, second + elapsed * 2n / 10n, second + elapsed * 4n / 10n,
          7, second, second, second + elapsed) };
      },
      taskStats(pid, generation, now) {
        const busy = pid === 20;
        const user = busy ? 3n * second + now - start : 0n;
        const sys = busy ? second + (now - start) / 2n : 0n;
        return { data: words(generation, now, 100n * second, user, sys, second,
          4 * 1024 * 1024, busy ? 256 * 1024 : 1024 * 1024, 64 * 1024,
          busy ? -1 : 5, busy ? 19 : 25, busy ? 2 : 7, busy ? 1 : pid === 21 ? 4 : 5,
          busy ? 0 : 6, 2n * second, second) };
      },
    };
    const ps = run('ps', ['-e', '--cumulative', '--sort=-rss,+pid', '--cols=200', '-o',
      'pid=,pcpu=,vsz=,rss=,shr=,pmem=,ni=,pri=,psr=,state=,nwchan=,time=,etimes=,comm='], options);
    assert.equal(ps.code, 0, ps.stderr);
    assert.deepEqual(ps.taskLookups, [[20, 1], [21, 1], [22, 1]]);
    const rows = ps.stdout.trim().split('\n').map(line => line.trim().split(/\s+/));
    assert.deepEqual(rows.map(row => row[0]), ['21', '22', '20']);
    assert.deepEqual(rows[0], ['21', '0.0', '4096', '1024', '64', '12.5', '5', '25', '7', 'S', '6', '00:00:03', '20', 'sleeping']);
    assert.deepEqual(rows[1].slice(9, 11), ['D', '6']);
    assert.deepEqual(rows[2], ['20', '20.0', '4096', '256', '64', '3.1', '-1', '19', '2', 'R', '0', '00:00:07', '20', 'busy']);

    const top = run('top', ['-b1', '-n3', '-d1', '-w110'], options);
    assert.equal(top.code, 0, top.stderr);
    const frames = top.stdout.split(/(?=^top - )/m);
    assert.equal(frames.length, 3);
    assert.match(frames[0], /2 users,  load average: 1\.23, 0\.50, 0\.05/);
    assert.match(frames[0], /1 running, 1 sleeping, 1 blocked, 0 stopped, 0 zombie/);
    assert.match(frames[0], /%Cpu\(s\): waiting for second sample/);
    assert.match(frames[0], /8\.0 total, +2\.0 avail, +6\.0 used/);
    assert.match(frames[1], /%Cpu\(s\): 20\.0 us, 10\.0 sy, 70\.0 id/);
    assert.match(frames[1], /%Cpu2: 40\.0 us, 20\.0 sy, 40\.0 id/);
    assert.match(frames[1], /%Cpu7: 0\.0 us, 0\.0 sy, 100\.0 id/);
    assert.match(frames[1], /19\s+-1\s+4096\s+256\s+64\s+64\s+R\s+150\.0\s+3\.1\s+0:05\.50 busy/m);
    assert.match(frames[1], /D\s+-\s+12\.5\s+0:00\.00 replaced/m);
    assert.match(frames[2], /%Cpu\(s\): unavailable/);

    const coreCount = 15;
    const crowdedCores = words(start, coreCount, 8 * 1024 * 1024, 2 * 1024 * 1024, 0, 0, 0, 2,
      ...Array.from({ length: coreCount }, (_, id) => [id * 2, second, second, second]).flat());
    let retried = 0;
    const wideCpu = run('top', ['-b1', '-n1', '-p20'], { ...options, systemStats(_now, capacity) {
      retried++;
      if (capacity < BigInt(crowdedCores.length)) return { status: 11, detail: crowdedCores.length };
      return { data: crowdedCores };
    } });
    assert.equal(wideCpu.code, 0, wideCpu.stderr);
    assert.equal(retried, 2);
    assert.match(wideCpu.stdout, /%Cpu28: waiting for second sample/);

    const live = run('top', ['-d1'], { ...options, terminal: { keys: ['I', 'M', 'P', 'q'] } });
    assert.equal(live.code, 0, live.stderr);
    assert.equal(live.reads.length, 4);
    const frame = index => live.reads[index].output.slice(index === 0 ? 0 : live.reads[index - 1].output.length);
    assert.match(frame(0), /%CPU: one core = 100%/);
    assert.match(frame(1), /%CPU: all online cores = 100%/);
    assert.match(frame(1), /R\s+75\.0\s+3\.1/);
    assert.match(frame(2), /S\s+0\.0\s+12\.5\s+\S+ sleeping[\s\S]*busy/);
    assert.match(frame(3), /R\s+75\.0\s+3\.1\s+\S+ busy[\s\S]*S\s+0\.0\s+12\.5\s+\S+ sleeping/);
    const heaps = live.reads.map(({ heapUsed }) => heapUsed);
    assert.deepEqual(heaps.slice(2), [heaps[1], heaps[1]], `sampled refresh heap: ${heaps.join(', ')}`);
    assert.deepEqual(live.threadLookups, [], 'process-mode top must not enumerate threads');

    const mem = run('ps', ['-e', '--sort=pid', '-o', 'pmem=,comm='], {
      ...options,
      systemStats: () => ({ data: words(start, 0, 8n * 1024n ** 3n, 1024, 0, 0, 0, 1) }),
      taskStats(pid, generation, now) {
        const rss = pid === 20 ? 6 * 1024 ** 2 : pid === 21 ? 8192 : Math.ceil(8 * 1024 ** 3 / 80);
        return { data: words(generation, now, start, 0, 0, 0, rss, rss, 0, 0, 20, 2, 1, 0, 0, 0) };
      },
    });
    assert.equal(mem.code, 0, mem.stderr);
    assert.deepEqual(mem.stdout.trim().split('\n').map(line => line.trim()), ['0.07 busy', '<0.01 sleeping', '1.3 replaced']);
    const narrow = run('top', ['--once', '-w80'], options);
    assert.equal(narrow.code, 0, narrow.stderr);
    assert.match(narrow.stdout, /\bCOMMAND$/m);
    assert.match(narrow.stdout, /Task memory: KiB/);
    assert.doesNotMatch(narrow.stdout, /Swap:/);
    const narrowPs = run('ps', ['-e', '--cols=80', '-o', 'pid,state,psr,pcpu,pmem,rss,comm'], options);
    assert.match(narrowPs.stdout, /\bCOMMAND\s*$/m);
    assert.match(narrowPs.stdout, /\bbusy$/m);

    const threadOptions = {
      ...options,
      enumerate: () => page(0, 1, record(1, 'init', { threads: 1 }), record(20, 'busy', { threads: 2 }), record(21, 'sleeping', { threads: 1 })),
      info: (pid, call) => details(pid === 1 ? 'init' : names[pid - 20], {
        generation: pid === 21 && call > 3 ? 2 : 1, threads: pid === 20 ? 2 : 1, tty: '/dev/pts/2',
      }),
      threadStats(pid, _generation, tid, _epoch, now) {
        if (pid === 1) return { status: 10 };
        const age = now - start;
        const id = tid || (pid === 20 ? 201 : 203);
        const reused = age > 0n ? 22 : 21;
        const next = id === 201 ? 202 : 0;
        const run = id === 201 ? age / 4n : id === 202 ? age / 10n : age / 2n;
        return { data: words(id, id === 202 ? reused : 21, next, next ? reused : 0,
          now, 100n * second, run, 0, second, 2, id === 201 ? 1 : id === 202 ? 4 : 5,
          6, id === 201 ? -1 : 0, id === 201 ? 19 : 20, id === 201 ? 0 : id === 202 ? 1 : 2,
          id === 201 ? 1n << 63n : -1, 4, 8, 16) };
      },
    };
    const threadList = run('ps', ['-eL', '--cols=140', '-o', 'pid=,lwp=,state=,class=,sched=,pending=,rss=,comm='], threadOptions);
    assert.equal(threadList.code, 0, threadList.stderr);
    assert.deepEqual(threadList.stdout.trim().split('\n').map(line => line.trim().split(/\s+/)), [
      ['20', '201', 'R', 'TS', '0', '8000000000000000', '-', 'busy'],
      ['20', '202', 'S', 'FF', '1', '-', '-', 'busy'],
      ['21', '203', 'D', 'RR', '2', '-', '-', 'sleeping'],
    ]);
    assert.deepEqual(threadList.threadLookups, [[1, 1, 0, 0], [20, 1, 0, 0], [20, 1, 202, 21], [21, 1, 0, 0]]);
    const representative = run('ps', ['-p20', '-o', 'tid=,sched=,blocked=,ignored=,caught='], threadOptions);
    assert.equal(representative.code, 0, representative.stderr);
    assert.deepEqual(representative.threadLookups, [[20, 1, 0, 0]]);
    assert.match(representative.stdout, /201\s+0\s+0000000000000004\s+0000000000000008\s+0000000000000010/);
    const grouped = run('ps', ['-p20', '-m', '-o', 'pid=,tid=,rss=,comm='], threadOptions);
    assert.equal(grouped.code, 0, grouped.stderr);
    assert.match(grouped.stdout, /20\s+-\s+256\s+busy\n\s*20\s+201\s+-\s+\\_ busy\n\s*20\s+202\s+-\s+\\_ busy/);
    const spid = run('ps', ['-p20', '-T'], threadOptions);
    assert.equal(spid.code, 0, spid.stderr);
    assert.match(spid.stdout, /SPID.*CMD/m);
    assert.match(spid.stdout, /\b202\b/);

    const threads = run('top', ['-bH', '-n3', '-d1', '-w80'], threadOptions);
    assert.equal(threads.code, 0, threads.stderr);
    const threadFrames = threads.stdout.split(/(?=^top - )/m);
    assert.equal(threadFrames.length, 3);
    assert.match(threadFrames[0], /PID\s+TID\b.*COMMAND$/m);
    assert.match(threadFrames[0], /Threads: 3 total, 1 running, 1 sleeping, 1 blocked/);
    assert.match(threadFrames[1], /\b201\b.*R\s+25\.0\b/);
    assert.match(threadFrames[1], /\b202\b.*S\s+-\s/);
    assert.match(threadFrames[1], /\b203\b.*D\s+-\s/);
    assert.match(threadFrames[2], /\b202\b.*S\s+10\.0\b/);
    assert.match(threadFrames[2], /\b203\b.*D\s+50\.0\b/);
    const threadLive = run('top', ['-H', '-d1'], {
      ...threadOptions, terminal: { keys: [null, null, 'q'] },
    });
    assert.equal(threadLive.code, 0, threadLive.stderr);
    assert.equal(threadLive.reads.length, 3);
    assert.equal(threadLive.reads[2].heapUsed, threadLive.reads[1].heapUsed, 'thread refreshes reuse snapshot memory');

    const thirds = run('top', ['-b', '-n2', '-d1', '-p20'], {
      ...options, systemStats: now => {
        const progress = (now - start) / second;
        return { data: words(now, 1, 1024, 512, 0, 0, 0, 1, 0, progress, progress, progress) };
      },
    });
    assert.equal(thirds.code, 0, thirds.stderr);
    assert.match(thirds.stdout, /%Cpu\(s\): 33\.4 us, 33\.3 sy, 33\.3 id/);
    console.log('PASS procps op113/114/116: state, memory, CPU, PID/TID identity, thread output, sort and heap');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
} else {
  const { guestProcps } = await import('./fixtures/procps-browser.mjs');
  await guestProcps(async run => {
    const basic = await run('ps -o pid,ppid,comm');
    assert.match(basic, /^ *\d+ +\d+ +sh$/m);
    assert.match(basic, /^ *\d+ +\d+ +ps$/m);
    const full = await run('ps -e -o pid,user,comm,args,exe');
    assert.match(full, /\bguest +sh +\/os\/sh +\/os\/sh$/m);
    assert.match(full, /\bguest +ps\b.*\/bin\/ps$/m);
    assert.doesNotMatch(full, /^ *\d+ +(?:root|65534|nobody) +(?:init|term|kbd\.zo|mouse\.zo)\b/m);
    const groups = await run('ps -e -o pid,pgid,sid,tpgid,comm');
    assert.match(groups, /^ *\d+ +\d+ +\d+ +\d+ +ps$/m);
    assert.match(await run('top -b -n 1 -p0'), /COMMIT.*COMMAND/u);
    console.log('PASS isolated guest ps command pair, identity visibility, foreground and top batch');
  });
}
