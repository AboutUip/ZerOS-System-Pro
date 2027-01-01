import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { collectConcurrent, profilePaths, summarizeSamples } from './ime-interaction-profile.mjs';

const script = fileURLToPath(new URL('./ime-interaction-profile.mjs', import.meta.url));
const defaultRoot = fileURLToPath(new URL('../ZerOS-PRO/Hardware/Nas/Root', import.meta.url));

function preflight(args = [], source = '') {
  const result = spawnSync(process.execPath, [script, '--preflight-only', ...args], {
    encoding:'utf8', env:{ ...process.env, ZEROS_GUEST_ROOT:source },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout, '');
  return result.stderr;
}

test('source is required and the default volume and its parent or child are rejected', () => {
  assert.match(preflight(), /--source or set ZEROS_GUEST_ROOT/u);
  for (const source of [defaultRoot, path.dirname(defaultRoot), path.join(defaultRoot, 'nested')]) {
    assert.match(preflight(['--source', source]), /isolated from the default NAS root/u);
  }
  assert.match(preflight([], defaultRoot), /isolated from the default NAS root/u);
  assert.match(preflight(['--source', 'relative-root'], defaultRoot), /requires an absolute path/u);
});

test('only a separate canonical source is considered before reading images', t => {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ime-profile-test-')));
  t.after(() => fs.rmSync(temp, { recursive:true, force:true }));
  const source = path.join(temp, 'installed');
  const nested = path.join(source, 'nested');
  fs.mkdirSync(nested, { recursive:true });
  assert.throws(() => profilePaths(source, source), /Temporary staging must be separate/u);
  assert.throws(() => profilePaths(source, nested), /Temporary staging must be separate/u);
  assert.deepEqual(profilePaths(source, temp), { source, temp });

  const link = path.join(temp, 'link');
  fs.symlinkSync(source, link, process.platform === 'win32' ? 'junction' : 'dir');
  for (const linkedSource of [link, path.join(link, 'nested')]) {
    assert.match(preflight(['--source', linkedSource]), /without symbolic links or junctions/u);
  }
  assert.throws(() => profilePaths(source, link), /Temporary staging must be separate/u);
  assert.match(preflight(['--source', source], defaultRoot), /complete built images/u);

  fs.mkdirSync(path.join(source, 'kernel'));
  fs.symlinkSync(nested, path.join(source, 'kernel', 'nested-link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(preflight([], source), /only directories and unlinked regular files/u);
});

test('multiple completed input pairs are retained; build completion cannot pad the sample count', async () => {
  const progress = [], concurrent = [];
  const candidates = [3, 1, 2].map(n => ({ prefixGridMs:n, triggerGridMs:n + 5, compositorUpperMs:n + 10 }));
  const completedUnits = [10, 20, 30, 40, 50, 50, 60, 70];
  const observe = () => {
    const done = completedUnits.shift();
    if (done !== undefined) progress.push({ phase:'build', done, final:done === 70 });
  };
  let measurements = 0;
  await collectConcurrent(10, progress, observe, async () => {
    measurements++;
    return { keyMs:measurements, backspaceMs:measurements + 5 };
  }, concurrent);
  const summary = summarizeSamples({ progress, concurrent, candidates });
  assert.equal(measurements, 4);
  assert.deepEqual(concurrent.map(r => r.keyMs), [1, 2, 3, 4]);
  assert.deepEqual(concurrent.map(r => r.overlapConfirmed), [true, true, true, false]);
  assert.deepEqual(summary.concurrent.keyMs, { count:3, mean:2, p50:2, p95:3, p99:3, max:3 });
  assert.deepEqual(summary.candidates.compositorUpperMs, { count:3, mean:12, p50:12, p95:13, p99:13, max:13 });
  assert.deepEqual(candidates.map(r => r.prefixGridMs), [3, 1, 2]);
});

test('nearest-rank summaries distinguish p95 from the maximum and represent an empty series', () => {
  const candidates = Array.from({ length:20 }, (_, i) => ({ triggerGridMs:20 - i }));
  const summary = summarizeSamples({ progress:[], concurrent:[], candidates });
  assert.deepEqual(summary.candidates.triggerGridMs, { count:20, mean:10.5, p50:10, p95:19, p99:20, max:20 });
  assert.equal(summary.concurrent.backspaceMs, null);
});
