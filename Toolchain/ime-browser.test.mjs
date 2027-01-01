// Real product boot. Requires explicit invocation; the helper isolates NAS/CDP/Vite.
import assert from 'node:assert/strict';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stage, root, work, withBrowser, compile, compileProbe, assertIsolated, testFlags } from './terminal-browser.mjs';
import { buildTerminalImages, verifyTerminalImages } from './terminal-verify.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const flags = testFlags();
assert.ok(process.env.ZEROS_DEV_ROOT, 'Set ZEROS_DEV_ROOT to a fresh disposable directory for this browser run');
const here = path.dirname(fileURLToPath(import.meta.url));
const fresh = !flags.includes('--prepared');
if (fresh) stage({login:true, etc:['init.conf', 'passwd', 'group']});
assertIsolated();
if (!flags.includes('--installed') && fresh) buildTerminalImages(compile);
verifyTerminalImages(root);

// This name is reserved by provision.mjs for the staged UID 1000 home.
// Both account records and the credential are synthetic for every run.
const account = 'guest';
const home = path.join(root, 'home', account);
const shadow = path.join(root, 'etc/shadow');
assert.ok(!fs.existsSync(shadow) && !fs.existsSync(home), 'require a clean staged root without accounts or fixture home');
const secret = randomBytes(12).toString('hex');
const salt = randomBytes(16);
const hash = pbkdf2Sync(secret, salt, 256, 32, 'sha256');
const prompt = `${account}@zeros:~$`;
const dict = (name, rows, dependencies = '') => `---\nname: ${name}\n${dependencies}...\n${rows.join('\n')}\n`;
const milestones = {};
let phase = 'prepare';
let createdHome = false;

try {
  fs.writeFileSync(path.join(root,'etc/passwd'), `root:0:0:/home/root:/os/sh\n${account}:1000:1000:/home/${account}:/os/sh\n`);
  fs.writeFileSync(path.join(root,'etc/group'), `root:x:0:root\n${account}:x:1000:${account}\n`);
  fs.writeFileSync(shadow, `${account}:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${hash.toString('base64')}\n`, {flag:'wx'});
  fs.mkdirSync(home);
  createdHome = true;
  const fixture = [
    ['one', dict('one', ['你\tni\t100', '泥\tni\t50'], 'import_tables: [shared]\n')],
    ['shared', dict('shared', ['你好\tni hao\t60%'])],
    ['two', dict('two', ['拟\tni\t100'])],
  ];
  for (const [name, data] of fixture) fs.writeFileSync(path.join(home, `${name}.dict.yaml`), data, {flag:'wx'});
  compileProbe(path.join(here,'fixtures/ime-browser-secret.obr'), 'ime-browser-secret');
  seedVolumeMeta(root);

  await withBrowser(async ({text,key,wait,grid,initial,keyboardStats,send,evaluate}) => {
    assert.match(initial.text, /zeros login:$/u);
    const run = async (command, expected) => {
      if (command === 'echo one') {
        await text(`${command}\n`);
      } else {
        // A previous status command can still be visible after scrolling. Tie
        // completion to the current line before observing the next prompt.
        await text(command);
        await wait(g => g.text.endsWith(`${prompt} ${command}`));
        await key('Enter');
      }
      const rejected = /cannot confirm current terminal\/IME state|invalid ZIM1|durability is unknown|sync committed catalog directory|ime: offer to authenticated|catalog saved(?:;| but)/u;
      const result = await wait(g => {
        return g.text.includes(`${prompt} ${command}\n`) && g.text.endsWith(prompt);
      }, 90000);
      const current = result.text.slice(result.text.lastIndexOf(`${prompt} ${command}\n`));
      assert.doesNotMatch(current, rejected);
      assert.match(current, expected, `unexpected output for ${command}: ${current}`);
      return result;
    };
    const ni = async () => { await key('n','KeyN'); await key('i','KeyI'); };
    const complete = (word) => wait(g => g.lines.some(line => line.includes(`[1] ni 1:${word}`)), 15000);
    const readFile = name => fs.readFileSync(path.join(home,name),'utf8');

    phase = 'login';
    await text(`${account}\n`);
    await wait(/Password:$/u, 30000);
    await text(secret + '\n');
    const loggedIn = await wait(g => g.text.endsWith(prompt), 90000);
    assert.ok(!loggedIn.text.includes(secret), 'login password was visible');
    milestones.login = true;

    phase = 'empty-service status';
    await run('echo one', /^one$/mu);
    const before = await run('ime status', /service=(?:running|not running)/u);
    const autoRunning = before.text.slice(before.text.lastIndexOf('ime status')).includes('service=running');
    const processes = await run('ps -e -o pid,user,comm,args,exe', /EXE/u);
    milestones.automaticStart = autoRunning;
    milestones.imeProcessVisible = /^ *\d+ +guest +ime +/mu.test(processes.text);
    assert.ok(autoRunning && milestones.imeProcessVisible, 'login must start the authenticated IME process');
    await run('ime status', /service=(?:running|not running)/u);
    await run('ime status', /index=unavailable/u);
    milestones.emptyStatus = true;

    phase = 'init and live reload';
    const imported = await run('ime init one.dict.yaml --name first --rows 128 --payload-mib 1', /published first/u);
    assert.match(imported.text, /parse\/validate.*checked=3 accepted=3 files=2\/2/u);
    assert.match(imported.text, /build \[={20}\]/u);
    await run('ime status', /dictionary=first\nindex=ready/u);
    await run('ime index verify first --sources', /sources unchanged files=2/u);
    milestones.init = true;

    phase = 'physical candidates, submit and dictionary switch';
    // Ordinary command text bypasses IME only to establish where physical input lands.
    await text('echo ');
    await ni();
    await complete('你');
    await key('Enter'); // selects first candidate
    await wait(g => g.lines.some(line => line.endsWith('$ echo 你')) && !g.text.includes('[1] ni 1:你'), 15000);
    await text(' > ime-first.txt\n');
    await wait(g => g.text.endsWith(prompt) && fs.existsSync(path.join(home,'ime-first.txt')));
    assert.equal(readFile('ime-first.txt'), '你\n');
    await run('ime dict add two.dict.yaml --name second', /published second/u);
    await run('ime dict use second', /ime dict use second/u);
    await run('ime status', /dictionary=second\nindex=ready/u);
    milestones.candidateSwitch = true;

    phase = 'single Shift, modified keys and canceled releases';
    await run('ime config set toggle-key shift', /live service activated dictionary=second/u);
    await run('ime config get toggle-key', /^Shift$/mu);
    const shift = (side, down) => send('Input.dispatchKeyEvent', {
      type: down ? 'rawKeyDown' : 'keyUp', key: 'Shift', code: 'Shift' + side,
      location: side === 'Left' ? 1 : 2, modifiers: down ? 8 : 0,
    });
    await text('echo ');
    await shift('Left', true); await shift('Left', false);
    await ni(); await wait(g => g.text.endsWith(`${prompt} echo ni`));
    await shift('Right', true); await shift('Right', false);
    await ni(); await complete('拟'); await key('Escape');
    await shift('Left', true); await key('A', 'KeyA', 8); await shift('Left', false);
    await wait(g => g.text.endsWith(`${prompt} echo niA`));
    await ni(); await complete('拟'); await key('Escape');
    await shift('Right', true);
    await evaluate('(() => { const c = document.activeElement; c.blur(); c.focus(); })()');
    await shift('Right', false); await ni(); await complete('拟'); await key('Escape');
    await key('Enter'); await wait(g => g.text.endsWith(prompt));
    await run('ime config set toggle-key Ctrl+Space', /live service activated dictionary=second/u);
    milestones.shiftToggle = true;

    phase = 'Vim insert and normal';
    await text('vim ime-vim.txt\n');
    await wait(g => !g.text.includes(prompt) && g.text.includes('ime-vim.txt'), 40000);
    await key('i','KeyI');
    await wait(/-- INSERT --/u);
    await ni(); await complete('拟');
    await key('Enter');
    await wait(g => g.lines[0] === '拟');
    await key('Escape');
    await wait(g => !g.text.includes('-- INSERT --') && g.lines[0] === '拟');
    await text(':wq\n');
    await wait(g => g.text.endsWith(prompt));
    assert.equal(readFile('ime-vim.txt'), '拟\n');
    milestones.vim = true;

    phase = 'sensitive context while IME is live';
    await text('/bin/ime-browser-secret\n');
    await wait(/IME-SECRET>\s*$/u, 30000);
    await ni();
    const privateGrid = await grid();
    assert.ok(!privateGrid.text.includes('[1] ni') && !privateGrid.text.includes('IME-SECRET> ni'), 'private key exposed');
    await key('Enter');
    await wait(g => g.text.includes('IME-SECRET-OK') && g.text.endsWith(prompt), 30000);
    milestones.sensitive = true;

    phase = 'shutdown and logout';
    await run('ime stop', /service=stopping/u);
    await run('ime status', /service=not running \(terminal replied\)/u);
    const stats = await keyboardStats();
    assert.deepEqual([stats.hostOverflow, stats.overflow, stats.invalid], [0,0,0]);
    await text('exit\n');
    await wait(/zeros login:$/u, 30000);
    milestones.logout = true;
  }, {boot:/zeros login:$/u, isolatedPorts:true, sensitive:true});
  console.log('PASS IME browser: authenticated login, status, durable init and dependencies, physical candidates, switch, Vim, secret input and logout');
} finally {
  fs.rmSync(shadow, {force:true});
  // Remove only the disposable account created for this test, including
  // synthetic dictionaries and generated indexes on the failure path.
  if (createdHome) fs.rmSync(home, {recursive:true, force:true, maxRetries:5});
  fs.writeFileSync(path.join(work, 'ime-browser-result.json'), JSON.stringify({phase, milestones}, null, 2) + '\n');
}
