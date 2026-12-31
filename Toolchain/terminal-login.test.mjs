// Use the shipped init service, a fresh guest home and a per-run test account.
// Never read login data from the installed NAS or leave the fixture there.
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stage, root, work, withBrowser, compile, assertIsolated, configureConsoles, testFlags } from './terminal-browser.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const flags = testFlags();
const reuse = flags.includes('--prepared');
if (!reuse) stage({ login: true });
assertIsolated();
if (!reuse && !flags.includes('--installed')) compile(['kernel', 'lib/obr.text.line', 'os/sh', 'bin/sh', 'bin/login', 'bin/ps', 'app/vim']);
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
  await withBrowser(async ({text,wait,shot,initial}) => {
    assert.ok(initial.text.endsWith('zeros login:'));
    await text('guest\n');
    await wait(/Password:$/);
    await text(secret + '\n');
    const first = await wait(g => g.text.endsWith(prompt), 90000);
    assert.ok(!first.text.includes(secret));
    assert.ok(first.foreground === first.owner && first.owner > 0);
    await shot('login');
    // login replaces itself with sh. As a non-root user, default ps must show
    // the same terminal PID with the new name and the command it launched.
    await text('ps -o pid,ppid,comm\n');
    const tasks = await wait(g => g.text.includes('PPID COMMAND') && g.text.endsWith(prompt));
    assert.match(tasks.text, new RegExp(`^ *${first.owner} +\\d+ sh$`, 'm'));
    assert.match(tasks.text, new RegExp(`^ *\\d+ +${first.owner} ps$`, 'm'));
    assert.doesNotMatch(tasks.text, /^ *1 +0 init$/m);
    await text('ps -e -o pid,user,comm,args,exe\n');
    const restricted = await wait(g => g.text.includes('COMMAND                     EXE') && g.text.endsWith(prompt));
    assert.match(restricted.text, /\broot +kbd\.zo +\[kbd\.zo\] +-$/m);
    assert.match(restricted.text, /\bguest +sh +\/os\/sh +\/os\/sh$/m);
    await text('echo "$USER:$HOME:$PWD"\n');
    await wait(g=>g.text.endsWith('guest:/home/guest:/home/guest\n' + prompt));
    await text('vim note.txt\n');
    await wait(g => g.alternate > 0 && g.alternate === g.foreground && g.lines.at(-2).includes('note.txt'));
    await text('i登录会话\x1b:wq\n');
    await wait(g => g.foreground === first.owner && !g.alternate && g.text.endsWith(prompt));
    assert.equal(fs.readFileSync(path.join(home,'note.txt'), 'utf8'), '登录会话\n');
    await text('cat note.txt\n');
    await wait(g=>g.text.endsWith('登录会话\n' + prompt));
    await shot('guest');
    await text('exit\n');
    await wait(g=>g.text.endsWith('zeros login:'),30000);
    console.log('PASS login, guest identity, home write, Vim, shell restoration, logout and service restart');
  }, {boot:/zeros login:$/, isolatedPorts:true});
  fs.writeFileSync(path.join(work, 'login.json'),JSON.stringify({user:'guest',home:'/home/guest',saved:true,restarted:true},null,2));
} finally {
  fs.rmSync(shadow, {force:true});
  if (reuse) configureConsoles(false);
}
