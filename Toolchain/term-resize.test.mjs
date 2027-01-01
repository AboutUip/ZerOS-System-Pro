// Isolated installed-image regression: refocus a live PTY and resize both ways.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedGuestRoot, requireBuiltGuest } from './i1-guest-root.mjs';
import { stage, configureConsoles, withBrowser } from './terminal-browser.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const source = isolatedGuestRoot(repo);
await requireBuiltGuest(repo, source, ['/bin/term','/os/sh','/bin/vim','/bin/cat']);
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'term-resize-'));
try {
  const root = stage({ workspace, etc: ['os-release', 'terminal.conf', 'environment', 'rc', 'profile', 'shrc'] });
  configureConsoles(false, workspace);
  fs.writeFileSync(path.join(root, 'etc/passwd'), 'root:0:0:/home/root:/os/sh\n');
  fs.writeFileSync(path.join(root, 'etc/group'), 'root:x:0:root\n');
  fs.writeFileSync(path.join(root, 'etc/shadow'), 'root:!\n');
  fs.writeFileSync(path.join(root, 'etc/term.bindings'), '9=F12\n');
  fs.writeFileSync(path.join(root, 'tmp/history'), 'H\n'.repeat(544) + 'end-history\n');
  seedVolumeMeta(root);
  await withBrowser(async ({ initial, key, text, wait, frame, send }) => {
    const prompt = initial.text.split('\n').at(-1);
    await text('vim /temp/test/prime.txt\n');
    await wait(g => g.lines.at(-2).includes('prime.txt'));
    await text(':q!\n');
    await wait(g => g.text.endsWith(prompt));
    await text('cat /tmp/history\n');
    await wait(g => g.text.includes('end-history') && g.text.endsWith(prompt));
    await text('echo retained');
    await wait(g => g.text.endsWith('echo retained'));
    const before = await frame();
    await key('F12');
    await wait(g => g.text === prompt, 30000, 2);
    await text('echo third-terminal\n');
    await wait(g => g.text.endsWith(`third-terminal\n${prompt}`), 20000, 2);
    assert.notEqual((await frame()) === before, true);
    await key('F12');
    const until = Date.now() + 10000;
    while (await frame() !== before) assert.ok(Date.now() < until, 'display did not return to first console');
    await key('Enter');
    await wait(g => g.text.endsWith(`retained\n${prompt}`));
    await text('vim /temp/test/resize.txt\n');
    const vim = g => g.lines.at(-2)?.includes('resize.txt');
    await wait(g => vim(g) && g.lines.at(-2).includes('1,') && !g.text.includes(prompt));
    await text('ihello\x1b');
    await wait(g => g.lines[0] === 'hello');
    for (let i = 0; i < 4; i++) {
      await send('Emulation.setDeviceMetricsOverride', { width: 800, height: 480, deviceScaleFactor: 1, mobile: false });
      const small = await wait(g => g.cols !== initial.cols && vim(g) && g.lines[0] === 'hello');
      await frame();
      await send('Emulation.clearDeviceMetricsOverride');
      const restored = await wait(g => g.cols === initial.cols && g.rows === initial.rows && vim(g) && g.lines[0] === 'hello');
      console.log(`round ${i + 1}: ${small.cols}x${small.rows} -> ${restored.cols}x${restored.rows}`);
    }
    await text(':q!\n');
    await wait(g => g.text.endsWith(prompt));
    await key('F12');
    await wait(g => g.text.includes('third-terminal') && g.text.endsWith(prompt), 20000, 2);
    await text('echo third-restored\n');
    await wait(g => g.text.endsWith(`third-restored\n${prompt}`), 20000, 2);
  }, { workspace, sensitive: true, isolatedPorts: true });
  console.log('PASS focus handoff and repeated live resize');
} finally {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 8 });
}
