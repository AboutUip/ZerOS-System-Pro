/* The same offline event stream and assertions run against both builds.
   For a comparison, KABI_WAIT_BASELINE names a directory containing the
   four original .obr modules, copied before editing. Both runs use the same compiler. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./kabi-kernel.test.mjs', import.meta.url));
const baseline = process.env.KABI_WAIT_BASELINE;
const workloads = ['PTY Wire chain', 'PTY Wire chain with idle rounds', 'wait queue wake and drain', 'dispatchLoop attention'];
for (const original of baseline ? [baseline, ''] : ['']) {
  console.log(original ? 'Original supervisor' : 'Current supervisor');
  for (const [index, name] of workloads.entries()) {
    const result = spawnSync(process.execPath, [probe, '--probe-only'], {
      env: { ...process.env, KABI_WAIT_REPLAY: String(index + 1), KABI_WAIT_BASELINE: original },
      stdio: 'inherit',
      timeout: 120000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, name);
  }
}
