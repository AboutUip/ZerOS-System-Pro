// Explicit real-product diagnostic. Persist only phase outcomes and timings.
import assert from 'node:assert/strict';
import { randomBytes, pbkdf2Sync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertIsolated, root, stage, withBrowser, work } from './terminal-browser.mjs';
import { verifyTerminalImages } from './terminal-verify.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

// Supply an isolated build as ZEROS_GUEST_ROOT and a fresh, separate
// ZEROS_DEV_ROOT. Stage only product images; never copy accounts or homes.
// Run: node Toolchain/ime-login-session.test.mjs
// The parent of ZEROS_DEV_ROOT must exist; the run directory must not.
const source = process.env.ZEROS_GUEST_ROOT;
const destination = process.env.ZEROS_DEV_ROOT;
assert.ok(source && path.isAbsolute(source) && destination && path.isAbsolute(destination),
  'set absolute ZEROS_GUEST_ROOT (isolated images) and ZEROS_DEV_ROOT (fresh run)');
const live = fileURLToPath(new URL('../ZerOS-PRO/Hardware/Nas/Root', import.meta.url));
function separate(a, b) {
  for (const [parent, child] of [[a,b],[b,a]]) {
    const rel = path.relative(parent, child);
    assert.ok(path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`), 'overlapping login test roots');
  }
}
const realSource = fs.realpathSync(source);
const realLive = fs.existsSync(live) ? fs.realpathSync(live) : live;
separate(realSource, realLive);
const parent = fs.realpathSync(path.dirname(destination));
const fresh = path.join(parent, path.basename(destination));
separate(fresh, realLive);
separate(fresh, realSource);
fs.mkdirSync(fresh); // exclusive; never replace a pre-existing fixture
stage({ login: true, etc: ['init.conf', 'passwd', 'group'] });
assertIsolated();
verifyTerminalImages(root);

const home = path.join(root, 'home/guest');
const shadow = path.join(root, 'etc/shadow');
const secret = randomBytes(12).toString('hex');
const salt = randomBytes(16);
const proof = pbkdf2Sync(secret, salt, 256, 32, 'sha256');
const report = {};
let phase = 'boot';
const rows = 8192;
const prompt = 'guest@zeros:~$';
try {
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(root, 'etc/passwd'), 'root:0:0:/home/root:/os/sh\nguest:1000:1000:/home/guest:/os/sh\n');
  fs.writeFileSync(path.join(root, 'etc/group'), 'root:x:0:root\nguest:x:1000:guest\n');
  fs.writeFileSync(shadow, `guest:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${proof.toString('base64')}\n`, { flag: 'wx' });
  const body = Array.from({ length: rows }, (_, i) => `合成${i}\tni hao${String.fromCharCode(97 + i % 26)}\t${(i * 109) % rows}\n`).join('');
  fs.writeFileSync(path.join(home, 'large.dict.yaml'), `---\nname: large\n...\n${body}`, { flag: 'wx' });
  seedVolumeMeta(root);
  await withBrowser(async ({ text, key, wait, grid }) => {
    phase = 'login';
    const started = performance.now();
    await text('guest\n');
    await wait(/Password:$/u, 30000);
    await text(`${secret}\n`);
    const loggedIn = await wait(g => g.text.endsWith(prompt), 90000);
    assert.ok(!loggedIn.text.includes(secret), 'password echo');
    report.loginMs = Math.round(performance.now() - started);
    const startup = screen => {
      if (/service=offered pid=/u.test(screen)) report.launcherOffered = true;
      if (/offer to authenticated foreground PTY.*\(-1\)/u.test(screen)) report.launcherDenied = true;
      if (/service failed to detach|service could not be released/u.test(screen)) report.launcherGateFailed = true;
      if (/create service pipes or spawn/u.test(screen)) report.launcherSpawnFailed = true;
    };
    startup(loggedIn.text);
    const command = async (name, expected, direct = false) => {
      const start = performance.now();
      try {
        await text(direct ? `${name}\n` : name);
        if (!direct) { await wait(g => g.text.endsWith(`${prompt} ${name}`)); await key('Enter'); }
        const commandLine = `${prompt} ${name}\n`;
        const screen = await wait(g => g.text.includes(commandLine) && g.text.endsWith(prompt), 90000);
        if (phase === 'firstCommand' || phase === 'empty') startup(screen.text);
        const result = screen.text.slice(screen.text.lastIndexOf(commandLine));
        assert.ok(expected.test(result), 'unexpected command outcome');
        if (phase === 'largePublish') {
          report.accepted = /ime: activating, steps=1/u.test(result);
          report.confirmed = /live service activated dictionary=large/u.test(result);
          assert.ok(report.accepted && report.confirmed, 'publication alone does not confirm activation');
        }
        report[phase] = { ok: true, ms: Math.round(performance.now() - start) };
      } catch {
        const last = await grid();
        if (phase === 'firstCommand' || phase === 'empty') startup(last.text);
        const startAt = last.text.lastIndexOf(`${prompt} ${name}`);
        const current = startAt < 0 ? '' : last.text.slice(startAt);
        const reason = /cannot confirm current terminal\/IME state \((-(?:70|71|72|73|74|75|76|77))\)/u.exec(current);
        const errorCode = /ime: [^\n]*\((-\d{1,6})\)/u.exec(current);
        report[phase] = { ok: false, ms: Math.round(performance.now() - start),
          prompt: last.text.endsWith(prompt), echo: last.text.includes(`${prompt} ${name}`),
          running: /service=running/u.test(current), notRunning: /service=not running/u.test(current),
          reloadFailure: /live service reload failed/u.test(current),
          offerDenied: /offer to authenticated foreground PTY.*\(-1\)/u.test(current),
          startupGateFailure: /service failed to detach|service could not be released/u.test(current),
          checkedAll: /accepted=8192/u.test(current), built: /build \[={20}\]/u.test(current),
          published: /published large/u.test(current), activating: /activating, steps=/u.test(current),
          activated: /live service activated dictionary=large/u.test(current),
          unavailable: /index=unavailable/u.test(current), healthError: /health=catalog or index error/u.test(current),
          errorCode: errorCode ? Number(errorCode[1]) : null,
          terminalStage: reason ? Number(reason[1]) : null };
        throw new Error(`IME login diagnostic failed at ${phase}`);
      }
    };
    phase = 'firstCommand';
    let firstFailure;
    try { await command('echo one', /^one$/mu, true); }
    catch (error) {
      firstFailure = error;
      // A failed first command remains a failing run. If still at a prompt,
      // continue recording independent IME startup phases for diagnosis.
      if (!report.firstCommand.prompt) throw error;
    }
    phase = 'empty';
    let startupFailure;
    try { await command('ime status', /service=running[\s\S]*index=unavailable/u); }
    catch (error) { startupFailure = error; }
    phase = 'process';
    try { await command('ps -e -o pid,user,comm,args,exe', /^ *\d+ +guest +ime +/mu); }
    catch (error) { startupFailure ??= error; }
    if (startupFailure) {
      phase = 'manualOffer'; await command('ime start', /service=offered/u);
      phase = 'manualStatus'; await command('ime status', /service=running[\s\S]*index=unavailable/u);
    }
    phase = 'return'; await command('ime status', /service=running[\s\S]*index=unavailable/u);
    phase = 'largePublish'; report.rows = rows;
    let reloadFailure;
    try {
      await command('ime init large.dict.yaml --name large --rows 8192 --payload-mib 8',
        /^(?![\s\S]*live service reload failed)[\s\S]*published large[\s\S]*live service activated dictionary=large/u);
    } catch (error) { reloadFailure = error; }
    phase = 'largeStatus'; await command('ime status', /service=running[\s\S]*dictionary=large[\s\S]*index=ready/u);
    phase = 'largeReload';
    try { await command('ime reload', /service=running[\s\S]*index=ready/u); }
    catch (error) { reloadFailure ??= error; }
    phase = 'afterReload'; await command('echo two', /^two$/mu);
    phase = 'verifyReload'; await command('ime status', /service=running[\s\S]*dictionary=large[\s\S]*index=ready/u);
    if (reloadFailure) throw reloadFailure;
    if (startupFailure) throw startupFailure;
    if (firstFailure) throw firstFailure;
  }, { boot: /zeros login:$/u, isolatedPorts: true, sensitive: true });
  report.completed = true;
} finally {
  fs.rmSync(shadow, { force: true });
  fs.rmSync(home, { recursive: true, force: true });
  assertIsolated();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 125 });
  fs.writeFileSync(path.join(work, 'ime-login-phases.json'), `${JSON.stringify({ phase, ...report }, null, 2)}\n`);
}
