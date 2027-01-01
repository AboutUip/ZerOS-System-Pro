import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildProcps, page, procpsWork, record, words } from './fixtures/procps-runtime.mjs';

if (process.argv.includes('--browser')) {
  const { guestProcps } = await import('./fixtures/procps-browser.mjs');
  await guestProcps(async run => {
    const shell = Number(await run('echo $$'));
    const rows = await run('ps -e -o pid,ppid,comm');
    assert.match(rows, new RegExp(`^ *${shell} +\\d+ +sh$`, 'm'));
    assert.match(rows, /^ *\d+ +\d+ +ps$/m);
    assert.doesNotMatch(rows, /^ *1 +0 +init$/m);
  });
} else {
  const work = procpsWork();
  try {
    const run = buildProcps(work);
    const first = record(20, 'sh');
    const last = record(40, '进程', { group: 72 });
    const args = ['-e', '-o', 'pid,pgid,sid,nlwp,comm'];
    const normal = cursor => cursor === 0 ? page(123, 0, first) : page(0, 1, last);
    const ps = run('ps', args, { enumerate: normal });
    assert.equal(ps.code, 0, ps.stderr);
    assert.deepEqual(ps.cursors, [0, 123]);
    assert.deepEqual(ps.lookups, [], 'basic columns never use op89');
    assert.ok(!ps.calls.includes(15), 'basic columns do not read passwd/group');
    assert.match(ps.stdout, /20\s+20\s+20\s+2\s+sh/);
    assert.match(ps.stdout, /40\s+72\s+20\s+2\s+进程/);

    const restarted = run('ps', args, { enumerate: (cursor, call) => call === 2 ? { status: 9 } : normal(cursor) });
    assert.equal(restarted.code, 0, restarted.stderr);
    assert.deepEqual(restarted.cursors, [0, 123, 0, 123]);
    assert.equal(restarted.stdout, ps.stdout);

    const grown = run('ps', args, { enumerate: (cursor, call, size) => {
      if (call === 1) return { status: 11, detail: Number(size) + 128 };
      assert.ok(size > 8192n);
      return normal(cursor);
    } });
    assert.equal(grown.code, 0, grown.stderr);
    assert.deepEqual(grown.cursors, [0, 0, 123]);
    assert.equal(grown.stdout, ps.stdout);

    const crowded = run('ps', args, { enumerate: cursor => cursor === 0
      ? page(123, 0, ...Array.from({ length: 8 }, (_, i) => record(i + 10, `worker-${i}`)))
      : page(0, 1, first, last) });
    assert.equal(crowded.code, 0, crowded.stderr);
    assert.match(crowded.stdout, /10\s+20\s+20\s+2\s+worker-0/);
    assert.match(crowded.stdout, /40\s+72\s+20\s+2\s+进程/);

    for (const malformed of [
      cursor => cursor === 0 ? page(123, 0, first) : page(123, 0, last),
      cursor => cursor === 0 ? page(123, 0, first) : page(0, 1, first),
      () => page(0, 1, Buffer.concat([words(1, 0, 100, 1, 1, 1, 2), Buffer.from([0xff, 0x00])])),
      () => ({ status: 9 }),
    ]) {
      const failed = run('ps', args, { enumerate: malformed });
      assert.equal(failed.code, 1);
      assert.equal(failed.stdout, '');
      assert.match(failed.stderr, /cannot read process list/);
      assert.ok(failed.cursors.length <= 4);
    }
    console.log('PASS C4 op52: paging, STALE, SMALL, row-table growth, malformed pages and basic-only columns');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
