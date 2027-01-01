import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertIsolated, compile, compileProbe, configureConsoles, stage, testFlags, withBrowser } from './terminal-browser.mjs';

const flags = testFlags(['--offline']);
if (flags.includes('--offline')) {
  assert.equal(flags.length, 1, '--offline does not use a guest image');
  await import('./fixtures/crypto-offline.mjs');
} else {
  assert.ok(process.env.ZEROS_DEV_ROOT, 'set ZEROS_DEV_ROOT to a dedicated guest test workspace');
  if (!flags.includes('--prepared')) {
    stage({ etc: ['os-release'] });
    configureConsoles(false);
    if (!flags.includes('--installed')) compile(['kernel']);
  }
  const root = assertIsolated();
  const bin = path.join(root, 'bin');
  assert.ok(fs.lstatSync(bin).isDirectory() && fs.realpathSync(bin) === bin, 'guest bin must be local');
  const meta = path.join(root, '.zeros-meta.json');
  const metadata = fs.lstatSync(meta, { throwIfNoEntry: false });
  assert.ok(!metadata || (metadata.isFile() && fs.realpathSync(meta) === meta), 'guest metadata must be local');
  const token = `zcr-${randomUUID().slice(0, 8)}`;
  const probe = compileProbe(fileURLToPath(new URL('./fixtures/crypto-probe.obr', import.meta.url)), token);
  try {
    await withBrowser(async ({ text, wait }) => {
      // The probe does not use terminal input. Avoid a foreground-PTY handoff
      // and take the exit status of the specific child rather than the launch.
      await text(`/bin/${token} & wait $!; echo "${token}:$?"\n`);
      const marker = new RegExp(`^${token}:(\\d{1,3})$`, 'mu');
      const { text: screen } = await wait(grid => marker.test(grid.text), 30000);
      const shellExit = Number(marker.exec(screen)[1]);
      const probeExit = /^zcr1-probe: exit=(\d{1,3})$/mu.exec(screen);
      assert.ok(probeExit, `Shell wait returned ${shellExit} without probe completion:\n${screen}`);
      assert.equal(shellExit, Number(probeExit[1]), `Shell wait and probe disagree:\n${screen}`);
      assert.equal(shellExit, 0, screen);
    }, { software: true, isolatedPorts: true });
  } finally {
    fs.rmSync(probe, { force: true });
  }
}
