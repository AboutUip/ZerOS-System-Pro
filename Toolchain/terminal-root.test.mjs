// Privileged login acceptance on a private NAS. Never read a working account database.
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stage, root, work, testFlags, assertIsolated, withBrowser, compile } from './terminal-browser.mjs';
import { buildTerminalImages, verifyTerminalImages } from './terminal-verify.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const flags = testFlags();
assert.ok(!flags.includes('--prepared'), 'root login needs independent provisioning');
stage({ login:true, etc:['init.conf', 'passwd', 'group', 'environment', 'profile', 'shrc', 'terminal.conf'] });
assertIsolated();
if (!flags.includes('--installed')) buildTerminalImages(compile);
verifyTerminalImages(root);
const account = 'root';
const shadow = path.join(root, 'etc/shadow');
assert.ok(!fs.existsSync(shadow));
const salt = randomBytes(16);
const secret = randomBytes(15).toString('hex');
const hash = pbkdf2Sync(secret, salt, 256, 32, 'sha256');
const target = path.join(root, 'home/root/login-test.txt');
const report = {};
try {
  fs.writeFileSync(shadow, `${account}:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${hash.toString('base64')}\n`, {flag:'wx'});
  seedVolumeMeta(root);
  await withBrowser(async ({text, wait, keyboardStats}) => {
    await text(account + '\n');
    await wait(/Password:$/u);
    await text(secret + '\n');
    const prompt = /root@zeros:(?:~|\/home\/root)#$/u;
    const shell = await wait(g => prompt.test(g.text), 90000);
    assert.ok(!shell.text.includes(secret), 'sensitive input reached the grid');
    report.login = true;
    await text('id -u\n');
    await wait(g => g.text.includes('\n0\n') && prompt.test(g.text));
    report.uid = 0;
    await text('ime status\n');
    const status = await wait(g => g.text.includes('ime status\n') && prompt.test(g.text));
    report.service = status.text.includes('service=running') ? 'running' : status.text.includes('service=not running') ? 'absent' : 'error';
    if (report.service !== 'running') {
      report.statusCode = Number(/\((-\d+)\)/u.exec(status.text.slice(status.text.lastIndexOf('ime status\n')))?.[1] ?? 0);
      await text('ps -e -o pid,comm\n');
      const processes = await wait(g => g.text.includes('PID COMMAND') && prompt.test(g.text));
      report.resident = /^ *\d+ +ime$/mu.test(processes.text);
    }
    assert.equal(report.service,'running', 'authenticated root should have a resident IME');
    report.ime = true;
    await text('who -m; echo "own-session:$?"\n');
    const session = await wait(g => /^own-session:\d+$/mu.test(g.text) && prompt.test(g.text));
    report.ownSession = /^root tty-node:\d+ mono:\d+ms\nown-session:0$/mu.test(session.text);
    assert.ok(report.ownSession, 'root must see its current authenticated session and a monotonic timestamp');
    await text('syslog --raw > audit-test.txt; echo "numeric-audit:$?"\n');
    await wait(g => /^numeric-audit:0$/mu.test(g.text) && prompt.test(g.text));
    const audit = fs.readFileSync(path.join(root,'home/root/audit-test.txt'),'utf8').trimEnd().split('\n');
    assert.equal(audit.shift(), 'SEQ PID KIND ARG0 ARG1 RESULT');
    assert.ok(audit.length > 0 && audit.every(row => /^\d+ \d+ \d+ -?\d+ -?\d+ -?\d+$/u.test(row)));
    report.auditRows = audit.length;
    await text('echo 权限验证 > login-test.txt\n');
    await wait(g => fs.existsSync(target) && fs.readFileSync(target,'utf8') === '权限验证\n' && prompt.test(g.text));
    await text('cat login-test.txt\n');
    await wait(g => g.text.includes('\n权限验证\n') && prompt.test(g.text));
    report.readback = true;
    const stats = await keyboardStats();
    assert.deepEqual([stats.invalid, stats.overflow, stats.hostOverflow], [0,0,0]);
    await text('exit\n');
    await wait(/zeros login:$/u, 30000);
    report.logout = true;
  }, {boot:/zeros login:$/u, sensitive:true, isolatedPorts:true});
  console.log('PASS isolated root authentication, immediate id, resident IME, own session, numeric audit, UTF-8 readback and logout');
} finally {
  fs.rmSync(shadow, {force:true});
  fs.writeFileSync(path.join(work,'root-login.json'), JSON.stringify(report, null, 2)+'\n');
}
