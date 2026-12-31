import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { assertIsolated, compile, compileProbe, configureConsoles, stage, testFlags, withBrowser } from './terminal-browser.mjs';

const flags = testFlags();
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['kernel']);
}
assertIsolated();
configureConsoles(false);
const probe = compileProbe(fileURLToPath(new URL('./fixtures/crypto-probe.obr', import.meta.url)), 'cryptoprobe');
try {
  await withBrowser(async ({initial, text, wait}) => {
    const marker = initial.text.split('\n').at(-1) + ' cryptoprobe\n';
    await text('cryptoprobe\n');
    const grid = await wait(g => g.text.includes(marker) && /root@zeros:[^\n]*#$/u.test(g.text), 15000);
    assert.equal(grid.status, 0, grid.text);
  }, {software:true, isolatedPorts:true});
} finally { fs.rmSync(probe, {force:true}); }
