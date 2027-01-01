// Production kernel, SDK, isolated NAS and real PTYs. No external service or user account.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stage, withBrowser, assertIsolated, compileProbe, configureConsoles, testFlags, work } from './terminal-browser.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';
import { verifyTerminalImages } from './terminal-verify.mjs';
import { isolatedGuestRoot } from './i1-guest-root.mjs';
import { resolveObrc } from './Build/Plan.mjs';

const flags = testFlags(['--jobs-only', '--pi-only']);
assert.ok(!flags.includes('--pi-only') || !flags.includes('--jobs-only'));
assert.ok(flags.includes('--installed') && process.env.ZEROS_DEV_ROOT, 'requires an isolated installed image and ZEROS_DEV_ROOT');
const repo = fileURLToPath(new URL('../', import.meta.url));
isolatedGuestRoot(repo);
stage({ etc:['os-release','terminal.conf','environment','profile','shrc'] });
const root = assertIsolated();
configureConsoles(false);
const images = verifyTerminalImages(root);
const original = path.join(root, 'tmp/guarded.txt');
const forbidden = path.join(root, 'tmp/not-created.txt');
const input = 'fixture content\n';
fs.writeFileSync(original, input, {flag:'wx'});
const probe = compileProbe(fileURLToPath(new URL('./fixtures/managed-browser.obr', import.meta.url)), 'managed-test');
seedVolumeMeta(root);
const report = {status:{}, completed:false};
// Only the isolated browser copy of netlib is replaced. The script checks
// actual Pi POST bodies after external commands, a timeout, a pipeline and
// a malformed call. No credentials or external network requests are involved.
async function piJobs() {
  assert.equal(root, assertIsolated());
  const transport = path.join(root, 'lib/netlib.zdll');
  const originalLib = path.join(work, 'original-netlib.zdll');
  const mock = path.join(work, 'jobs-netlib.zdll');
  const settings = path.join(root, 'home/root/.pi');
  const config = path.join(settings, 'config.json');
  execFileSync(resolveObrc(repo), [fileURLToPath(new URL('./fixtures/pi-jobs-netlib.obr', import.meta.url)),
    ...['Compiler/ObrCompiler/lib', 'Driver/Nic', 'ZerOS-PRO/Hardware/Memory', 'ZerOS-PRO/Hardware/Motherboard']
      .flatMap(n => ['-I', path.join(repo, n)]), '-shared', '--module-name', 'netlib', '-o', mock],
    { cwd: work, stdio: 'inherit', windowsHide: true });
  const secret = randomBytes(12).toString('hex');
  const salt = randomBytes(16);
  const proof = pbkdf2Sync(secret, salt, 256, 32, 'sha256');
  const accountFiles = new Map([
    ['etc/passwd', 'root:0:0:/home/root:/os/sh\n'], ['etc/group', 'root:x:0:root\n'],
    ['etc/shadow', `root:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${proof.toString('base64')}\n`],
  ]);
  const metadataFile = path.join(root, '.zeros-meta.json');
  const previous = fs.readFileSync(metadataFile);
  const metadata = JSON.parse(previous);
  const privateEntry = {uid:0, gid:0, context:metadata['/home/root'].context};
  metadata['/home/root/.pi'] = {...privateEntry, mode:0o700};
  metadata['/home/root/.pi/config.json'] = {...privateEntry, mode:0o600};
  for (const name of accountFiles.keys()) assert.ok(!fs.existsSync(path.join(root,name)));
  fs.mkdirSync(settings);
  fs.writeFileSync(config, JSON.stringify({ language:'en', permission:'allow', endpoint:'https://fixture.invalid/chat/completions' }), {flag:'wx'});
  assert.ok(!fs.existsSync(originalLib));
  fs.renameSync(transport, originalLib);
  try {
    for (const [name,value] of accountFiles) fs.writeFileSync(path.join(root,name),value,{flag:'wx'});
    configureConsoles(true);
    fs.writeFileSync(metadataFile,JSON.stringify(metadata)+'\n');
    fs.renameSync(mock, transport);
    await withBrowser(async ({text,key,wait}) => {
      const prompt='root@zeros:~#';
      await text('root\n');await wait(/Password:$/u);
      await text(secret+'\n');
      const loggedIn=await wait(g=>g.text.endsWith(prompt),30000);
      assert.ok(!loggedIn.text.includes(secret),'hidden login echoed');
      await text('/app/pi --no-auth\n');
      await wait(g=>g.text.includes('ALLOW ALL') && g.text.includes('/help'), 15000);
      await text('Check the fixture commands\n');
      const done = await wait(g=>g.text.includes('PI-JOBS-PASSED') && g.text.includes('/help'), 35000);
      assert.match(done.text,/exit 127 \| command unavailable/u);
      assert.match(done.text,/exit 124 \| timeout/u);
      assert.match(done.text,/Invalid terminal arguments\. Batch skipped/u);
      assert.doesNotMatch(done.text,/exit 125 \||must-not-run/u);
      await key('o','KeyO',2);
      const details=await wait(g=>g.text.includes('/bin/echo found') && g.text.includes('Expanded'), 5000);
      assert.doesNotMatch(details.text,/must-not-run/u);
      await key('o','KeyO',2);
      await wait(g=>g.text.includes('Collapsed') && !g.text.includes('/bin/echo found'), 5000);
      await text('/exit\n');
      await wait(g=>g.text.endsWith(prompt), 15000);
      report.piJobs = true;
      console.log('PASS managed-browser Pi: real restricted shell, external command, timeout, pipeline and corrected tool call');
    }, {boot:/zeros login:$/u, isolatedPorts:true, sensitive:true});
  } finally {
    for (const name of accountFiles.keys()) fs.rmSync(path.join(root,name),{force:true});
    configureConsoles(false);
    fs.writeFileSync(metadataFile,previous);
    fs.rmSync(transport, {force:true});
    fs.renameSync(originalLib, transport);
    fs.rmSync(config);
    fs.rmdirSync(settings);
  }
}
const run = async (api, phase) => {
  const marker = new RegExp(`^check-${phase}=([0-9]+)$`, 'mu');
  await api.text(`/bin/managed-test ${phase}; echo "check-${phase}=$?"\n`);
  const result = await api.wait(value => marker.test(value.text) && value.text.endsWith(api.initial.text), 45000);
  const code = Number(marker.exec(result.text)[1]);
  report.status[phase] = code;
  assert.equal(code, 0, `${phase}: guest probe exit status`);
  assert.equal(fs.readFileSync(original, 'utf8'), input);
  assert.equal(fs.existsSync(forbidden), false);
  console.log(`PASS managed-browser ${phase}: guest status 0`);
};
try {
  if (!flags.includes('--pi-only')) {
    await withBrowser(async session => {
      await run(session, 'job');
      if (!flags.includes('--jobs-only')) await run(session, 'save');
    }, {isolatedPorts:true, sensitive:true});
    if (!flags.includes('--jobs-only')) {
      // Start a new NAS instance and browser on the same disposable volume.
      await withBrowser(session => run(session,'read'), {isolatedPorts:true, sensitive:true});
    }
  }
  if (!flags.includes('--jobs-only')) await piJobs();
  assert.deepEqual(verifyTerminalImages(root), images);
  report.completed = true;
} finally {
  fs.rmSync(probe, {force:true});
  fs.writeFileSync(path.join(work,'managed-results.json'), JSON.stringify(report,null,2)+'\n');
}
