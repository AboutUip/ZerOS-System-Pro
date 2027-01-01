// Run against an existing Toolchain/Dist and its matching MachineLayout and
// installed guest images. ZEROS_GUEST_ROOT must point to an isolated build.
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { configureConsoles, stage, testFlags, withBrowser, work } from './terminal-browser.mjs';
import { isolatedGuestRoot } from './i1-guest-root.mjs';
import { verifyTerminalImages } from './terminal-verify.mjs';
import { bundleGridExpression } from './terminal-browser-observe.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

assert.ok(!testFlags().includes('--prepared'), 'bundle login requires a fresh synthetic volume');
const repo = fileURLToPath(new URL('../', import.meta.url));
const source = isolatedGuestRoot(repo);
const expected = verifyTerminalImages(source);

const readGrid = bundleGridExpression();
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-bundle-login-'));
const secret = randomBytes(15).toString('hex');
const salt = randomBytes(16);
const hash = pbkdf2Sync(secret, salt, 256, 32, 'sha256');

try {
  const root = stage({ workspace, etc: ['environment', 'profile', 'shrc', 'terminal.conf'] });
  assert.deepEqual(verifyTerminalImages(root), expected);
  configureConsoles(true, workspace);
  for (const name of ['term', 'login']) {
    assert.equal(fs.readFileSync(path.join(root, 'bin', name)).toString('ascii', 0, 4), 'ZBIN', `/bin/${name}`);
  }
  fs.writeFileSync(path.join(root, 'etc/passwd'), 'root:0:0:/home/root:/os/sh\n', { flag: 'wx' });
  fs.writeFileSync(path.join(root, 'etc/group'), 'root:x:0:root\n', { flag: 'wx' });
  fs.writeFileSync(path.join(root, 'etc/shadow'),
    `root:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${hash.toString('base64')}\n`, { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(root, 'boot/debug'), Buffer.from([1]));
  seedVolumeMeta(root);

  await withBrowser(async ({ evaluate, key, text }) => {
    const login = /zeros login:$/u;
    const prompt = /root@zeros:(?:~|\/home\/root)#$/u;
    const visible = async () => {
      let grid;
      try {
        grid = await evaluate(readGrid);
      } catch {
        throw new Error('could not read the published Dist console grid');
      }
      assert.ok(!grid?.text.includes(secret), 'password was visible on the console');
      return grid?.text;
    };
    const waitFor = async (label, matches, ms = 30000) => {
      const until = Date.now() + ms;
      do {
        const screen = await visible();
        if (screen !== undefined && matches(screen)) return;
        await delay(60);
      } while (Date.now() < until);
      throw new Error(`timed out waiting for ${label}`);
    };
    const command = async (line, expected) => {
      await text(`${line}\n`);
      const echo = `# ${line}\n`;
      await waitFor(line.split(' ')[0] + ' result', screen => {
        const at = screen.lastIndexOf(echo);
        return at >= 0 && prompt.test(screen) && expected.test(screen.slice(at + echo.length));
      });
    };

    await waitFor('login prompt', screen => login.test(screen));
    await text('root\n');
    await waitFor('password prompt', screen => /Password:$/u.test(screen));
    try {
      await text(secret);
    } catch {
      throw new Error('could not send the synthetic password');
    }
    await visible();
    await key('Enter');
    await waitFor('authenticated root prompt', screen => prompt.test(screen), 90000);
    await command('id -u', /^0$/mu);
    await command('ime status', /^service=running(?:\s|$)/mu);

    await command('echo 权限验证 > bundle-login.txt; echo "saved:$?"', /^saved:0$/mu);
    assert.ok(fs.readFileSync(path.join(root, 'home/root/bundle-login.txt')).equals(Buffer.from('权限验证\n')),
      'guest file did not contain the expected UTF-8 bytes');
    await command('cat bundle-login.txt', /^权限验证$/mu);
    await text('exit\n');
    await waitFor('login prompt after logout', screen => login.test(screen));
  }, { bundle: true, sensitive: true, isolatedPorts: true, workspace });
  assert.deepEqual(verifyTerminalImages(root), expected);
  assert.deepEqual(verifyTerminalImages(source), expected);
  if (process.env.ZEROS_TERMINAL_LOCK_OWNER === String(process.ppid)) {
    fs.writeFileSync(path.join(work, 'bundle-login.json'), JSON.stringify({synthetic:true,uid:0,ime:true,readback:true,logout:true})+'\n',{flag:'wx'});
  }
  console.log('PASS production bundle: synthetic root login, UID 0, resident IME, UTF-8 readback and logout');
} finally {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 125 });
}
