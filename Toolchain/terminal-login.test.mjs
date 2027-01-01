// Use the shipped init service, a fresh guest home and a per-run test account.
// Never read login data from the installed NAS or leave the fixture there.
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stage, root, work, withBrowser, compile, assertIsolated, configureConsoles, testFlags } from './terminal-browser.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';
import { buildTerminalImages } from './terminal-verify.mjs';

const flags = testFlags();
const reuse = flags.includes('--prepared');
if (!reuse) stage({ login: true });
assertIsolated();
if (!reuse && !flags.includes('--installed')) buildTerminalImages(compile);
if (reuse) configureConsoles(true);
const home = path.join(root, 'home/guest');
fs.mkdirSync(home, { recursive:true });
fs.rmSync(path.join(home,'note.txt'),{force:true});
fs.rmSync(path.join(home,'note.txt.vim-swap'),{force:true});
seedVolumeMeta(root);
const salt = randomBytes(16);
const secret = randomBytes(12).toString('hex');
const hash = pbkdf2Sync(secret, salt, 256, 32, 'sha256');
const shadow = path.join(root, 'etc/shadow');
fs.writeFileSync(shadow, `guest:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${hash.toString('base64')}\n`);
const prompt = 'guest@zeros:~$';
try {
  await withBrowser(async ({text,key,wait,shot,initial}) => {
    assert.ok(initial.text.endsWith('zeros login:'));
    await text('guest\n');
    await wait(/Password:$/);
    await text(secret + '\n');
    const first = await wait(g => g.text.endsWith(prompt), 90000);
    assert.ok(!first.text.includes(secret));
    await shot('login');
    // The shell is a PTY child, not the display owner. Obtain its PID from ps.
    await text('ps -o pid,ppid,comm\n');
    const tasks = await wait(g => g.text.includes('PPID COMMAND') && g.text.endsWith(prompt));
    const shell = tasks.text.match(/^ *(\d+) +\d+ +sh$/m);
    assert.ok(shell, tasks.text);
    assert.match(tasks.text, new RegExp(`^ *\\d+ +${shell[1]} +ps$`, 'm'));
    assert.doesNotMatch(tasks.text, /^ *1 +0 init$/m);
    await text('ps -e -o pid,user,comm,args,exe\n');
    const restricted = await wait(g => g.text.includes('COMMAND                     EXE') && g.text.endsWith(prompt));
    // The ordinary account may enumerate its own jobs. The supervisor and
    // input drivers belong to other identities and must remain private.
    assert.doesNotMatch(restricted.text, /^ *\d+ +(?:root|65534|nobody) +(?:kbd\.zo|mouse\.zo|init|term)\b/m);
    assert.match(restricted.text, /\bguest +sh +\/os\/sh +\/os\/sh$/m);
    for (const [program, diagnostic] of [['who -m','who: session table access denied'], ['syslog --raw','syslog: audit access denied']]) {
      const marker = program.split(' ')[0] + '-denied';
      await text(`${program}; echo "${marker}:$?"\n`);
      const response = await wait(g => g.text.includes(`\n${marker}:`) && g.text.endsWith(prompt));
      assert.ok(response.text.endsWith(`\n${diagnostic}\n${marker}:1\n${prompt}`), 'private accounting must reject ordinary users');
    }
    const modeFile = path.join(root, 'boot/display');
    const unchanged = fs.readFileSync(modeFile);
    await text('lscpu; echo "cpu-info:$?"\n');
    const observed = await wait(g => g.text.includes('\ncpu-info:') && g.text.endsWith(prompt));
    assert.match(observed.text, /^Registers: 64$/mu);
    assert.ok(observed.text.endsWith(`\ncpu-info:0\n${prompt}`));
    await text('display -s 800x480; echo "mode-denied:$?"\n');
    const denied = await wait(g => g.text.includes('\nmode-denied:') && g.text.endsWith(prompt));
    assert.ok(denied.text.endsWith(`\ndisplay: cannot set resolution '800x480' (status -1)\nmode-denied:1\n${prompt}`),
      'a visible foreground without the display capability must be denied');
    assert.deepEqual(fs.readFileSync(modeFile), unchanged, 'denied display request changed the saved mode');
    await text('echo "$USER:$HOME:$PWD"\n');
    await wait(g=>g.text.endsWith('guest:/home/guest:/home/guest\n' + prompt));
    await text('vim note.txt\n');
    await wait(g => !g.text.includes(prompt) && g.lines.at(-2).includes('note.txt'));
    await key('i', 'KeyI');
    await wait(/-- INSERT --/u);
    await text('登录会话');
    await wait(g => g.lines[0] === '登录会话');
    await key('Escape');
    await wait(g => !g.text.includes('-- INSERT --') && g.lines[0] === '登录会话');
    await text(':wq\n');
    await wait(g => g.text.endsWith(prompt));
    assert.equal(fs.readFileSync(path.join(home,'note.txt'), 'utf8'), '登录会话\n');
    await text('cat note.txt\n');
    await wait(g=>g.text.endsWith('登录会话\n' + prompt));
    await shot('guest');
    await text('exit\n');
    await wait(g=>g.text.endsWith('zeros login:'),30000);
    console.log('PASS login, guest identity, home write, Vim, shell restoration, logout and service restart');
  }, {boot:/zeros login:$/, isolatedPorts:true, sensitive:true});
  fs.writeFileSync(path.join(work, 'login.json'),JSON.stringify({user:'guest',home:'/home/guest',accountingDenied:true,hardwareInfo:true,displayDenied:true,saved:true,restarted:true},null,2));
} finally {
  fs.rmSync(shadow, {force:true});
  if (reuse) configureConsoles(false);
}
