// Single isolated guest image for all suites. A successful report identifies
// the exact payloads, including the shared line editor used by /os/sh.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile, root, stage, work } from './terminal-browser.mjs';
import { paths } from './Build/Plan.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const installed = process.argv.includes('--installed');
const sourceRoot = paths(path.resolve(here, '..')).root;
const images = ['kernel/start', 'os/sh', 'bin/login', 'bin/sh', 'bin/ps', 'bin/vim', 'app/vim', 'lib/obr.text.line.zdll'];
const digest = (dir, file) => createHash('sha256').update(fs.readFileSync(path.join(dir,file))).digest('hex');
const fingerprints = dir => Object.fromEntries(images.map(file => [file, digest(dir,file)]));
const report = path.join(work,'acceptance.json');
const flags = process.argv.slice(2);
if (flags.includes('--help') || flags.includes('--dry-run')) {
  console.log('Usage: node terminal-verify.mjs [--installed] [--bundle]\nSerial suites: terminal-e2e, terminal-cursor, vim-parity, terminal-stress, terminal-login, optional terminal-bundle.\n' + images.join(', '));
  process.exit(0);
}
for (const flag of flags) assert.ok(['--installed','--bundle'].includes(flag), `unknown option: ${flag}`);
if (flags.includes('--bundle')) assert.ok(fs.existsSync(path.join(here,'Dist/index.html')), 'run npm run build first');
stage();
fs.rmSync(report, {force:true});
if (!installed) compile(['kernel', 'lib/obr.text.line','os/sh','bin/login','bin/sh','bin/ps','app/vim']);
const sha256 = fingerprints(root);
assert.equal(sha256['bin/vim'], sha256['app/vim']);
if (installed) assert.deepEqual(sha256, fingerprints(sourceRoot));
const result = { date:new Date().toISOString(), installed, sha256 };
const suites = [['terminal-e2e','result'], ['terminal-cursor','cursor'], ['vim-parity','parity'], ['terminal-stress','stress'], ['terminal-login','login']];
if (flags.includes('--bundle')) suites.push(['terminal-bundle','bundle']);
for (const [test, filename] of suites) {
  const target = path.join(work, filename + '.json');
  fs.rmSync(target, {force:true});
  const child = spawnSync(process.execPath, [path.join(here, test + '.test.mjs'), '--prepared'], {
    windowsHide:true,stdio:'inherit',env:{...process.env,ZEROS_TERMINAL_LOCK_OWNER:String(process.pid)},
  });
  if (child.error) throw child.error;
  assert.equal(child.status,0,`${test} failed`);
  assert.deepEqual(fingerprints(root),sha256,`guest image changed during ${test}`);
  const data = JSON.parse(fs.readFileSync(target,'utf8'));
  result[filename] = filename === 'parity' ? {ref:data.ref.trim(),passed:data.results.filter(t=>t.ok).length,total:data.results.length} : data;
}
if (installed) assert.deepEqual(sha256, fingerprints(sourceRoot));
fs.writeFileSync(report, JSON.stringify(result, null, 2) + '\n');
console.log(`PASS ${result.result.passed} interactive scenarios; ${result.parity.passed} reference cases; stress and login. ${report}`);
