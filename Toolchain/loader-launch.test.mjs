/** Offline cold/warm launch and same-size shared library replacement on an isolated NAS. */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { assertIsolated, compile, root, stage, testFlags, withBrowser } from './terminal-browser.mjs';
import { paths } from './Build/Plan.mjs';

const flags = testFlags();
if (flags.includes('--prepared')) assertIsolated();
else {
  stage();
  if (!flags.includes('--installed')) compile(['kernel']);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const p = paths(path.dirname(here));
const probe = path.join(root, 'app/arena-static');
execFileSync(path.join(p.compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'), [
  path.join(here,'fixtures/arena-static.obr'), '--legacy', '-pie', '-slot', '0',
  '-I', p.lib, '-I', p.memory, '-I', p.board, '-I', p.nic, '-o', probe,
], {stdio:'inherit', windowsHide:true});
const library = path.join(root, 'lib/netlib.zdll');
const original = fs.readFileSync(library);
const { atime, mtime } = fs.statSync(library);
assert.ok(original.length > 1024 * 1024);
assert.equal(original.toString('ascii', 0, 4), 'ZPB1');
assert.equal(original.readUInt16LE(4), 3);
const directory = 16 + original.readUInt32LE(12);
assert.equal(original.readUInt16LE(directory), 2);
assert.ok(original.readUInt32LE(directory + 12) > 0);
const invalid = Buffer.from(original);
// Set the mandatory zero padding byte of the last 14-byte relocation.
assert.equal(invalid.at(-9), 0);
invalid[invalid.length - 9] = 1;
function replace(bytes) {
  fs.writeFileSync(library, bytes);
  fs.utimesSync(library, atime, mtime);
}

await withBrowser(async ({ text, key, wait }) => {
  async function run(command) {
    await text(command);
    await wait(g => g.text.endsWith(command));
    const start = performance.now();
    await key('Enter');
    const result = await wait(/[#$]$/u);
    const elapsed = Math.round(performance.now() - start);
    const output = result.text.slice(result.text.lastIndexOf(command) + command.length);
    console.log(command, `${elapsed} ms`, output.trim());
    if (command === '/app/arena-static') assert.equal(result.status,0,'static and arena regression');
    return output;
  }
  const version = 'wget --version';
  assert.match(await run(version), /HTTPS/u);
  assert.match(await run(version), /HTTPS/u);
  try {
    replace(invalid);
    assert.match(await run(version), /Exec format error/u);
  } finally {
    replace(original);
  }
  assert.match(await run(version), /HTTPS/u);
  assert.match(await run("sh -c 'wget --version'"), /HTTPS/u);
  assert.match(await run('wget --version | cat'), /HTTPS/u);
  await run('/app/arena-static');
}, { isolatedPorts: true, software: true });
