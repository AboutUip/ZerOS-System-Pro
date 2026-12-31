// Run the legacy #DYN PIE probe in an isolated guest, through the normal shell loader.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { paths } from './Build/Plan.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const p = paths(path.dirname(here));
const base = process.env.ZEROS_DEV_ROOT || path.join(os.tmpdir(), 'opencode');
fs.mkdirSync(base, { recursive: true });
const isolated = fs.mkdtempSync(path.join(base, 'json-sse-'));
process.env.ZEROS_DEV_ROOT = isolated;

try {
  const { assertIsolated, root, stage, withBrowser } = await import('./terminal-browser.mjs');
  stage();
  assertIsolated();
  const name = 'json-sse-probe';
  const output = path.join(root, 'bin', name);
  const result = spawnSync(path.join(p.compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'), [
    path.join(here, 'fixtures/json-sse.obr'),
    path.join(p.lib, 'obr/proc/exit.obr'), '--legacy', '-pie', '-slot', '0',
    '-I', p.lib, '-I', p.memory, '-I', p.board, '-o', output,
  ], { cwd: isolated, encoding: 'utf8', timeout: 120000, windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(fs.readFileSync(output).subarray(0, 4).toString('ascii'), 'ZPB1');

  // Reserve a local inert port for the guest NIC so it cannot use a running desktop NIC.
  const inertNic = net.createServer(socket => socket.destroy());
  await new Promise(resolve => inertNic.listen(0, '127.0.0.1', resolve));
  try {
    await withBrowser(async ({ text, wait }) => {
      const command = `/bin/${name}`;
      const start = performance.now();
      await text(`${command}\n`);
      const done = await wait(grid => grid.text.includes(`${command}\n`) && /root@zeros:[^\n]*#$/u.test(grid.text));
      assert.equal(done.status, 0, `guest fixture assertion ${done.status}`);
      console.log(`json-sse: legacy PIE guest passed in ${Math.round(performance.now() - start)} ms`);
    }, { isolatedPorts: true, nicPort: inertNic.address().port });
  } finally {
    await new Promise(resolve => inertNic.close(resolve));
  }
} finally {
  fs.rmSync(isolated, { recursive: true, force: true, maxRetries: 10, retryDelay: 125 });
}
