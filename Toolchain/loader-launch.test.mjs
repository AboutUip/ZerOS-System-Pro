/** Offline cold/warm launch and same-size shared library replacement on an isolated NAS. */
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import os from 'node:os';
import console from 'node:console';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { compileCommand, compileLibrary, compileNetlib, compileSources, repo, runGuestScenario } from './curl-harness.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const arena = path.join(here, 'fixtures/zbin-guest-loader-arena.obr');

function badRelocation(original) {
  assert.ok(original.length > 1024 * 1024);
  assert.equal(original.toString('ascii', 0, 4), 'ZBIN');
  assert.equal(original.readUInt16LE(4), 1);
  assert.equal(original.readUInt16LE(6), 2);
  assert.equal(original.readBigUInt64LE(8), BigInt(original.length));
  const directory = Number(original.readBigUInt64LE(24));
  const count = Number(original.readBigUInt64LE(32));
  for (let i = 0; i < count; i++) {
    const entry = directory + i * 48;
    if (original.readBigUInt64LE(entry) !== 6n) continue;
    const offset = Number(original.readBigUInt64LE(entry + 8));
    const length = Number(original.readBigUInt64LE(entry + 16));
    assert.ok(length >= 40 && length % 40 === 0 && offset + length <= original.length);
    const kind = offset + length - 40 + 24;
    assert.ok([1n, 2n].includes(original.readBigUInt64LE(kind)));
    const invalid = Buffer.from(original);
    invalid.writeBigUInt64LE(0n, kind);
    return invalid;
  }
  assert.fail('netlib has no ZBIN relocation section');
}

if (process.argv.includes('--local-only')) {
  assert.deepEqual(process.argv.slice(2), ['--local-only']);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'loader-launch-'));
  const previous = process.env.CURL_WORKDIR;
  try {
    process.env.CURL_WORKDIR = work;
    const netlib = compileNetlib(work);
    const print = compileLibrary('obr.sys.print', [path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')], work);
    const wget = compileCommand('wget', work, { libraries: [netlib, print] });
    const version = async () => {
      const result = await runGuestScenario(wget, { argv: ['wget', '--version'] });
      assert.equal(result.status, 0);
      assert.match(result.stdoutText, /HTTPS/u);
    };
    for (let i = 0; i < 2; i++) await version();
    const original = netlib.bytes;
    netlib.bytes = badRelocation(original);
    await assert.rejects(version(), /relocation|REL_KIND/i);
    netlib.bytes = original;
    await version();
    const bytes = fs.readFileSync(compileSources([arena], path.join(work, 'arena-static')));
    const result = await runGuestScenario({ bytes, libraries: [netlib, print] }, { argv: ['arena-static'] });
    assert.equal(result.status, 0, 'static and arena regression');
    console.log('loader-launch: local ZCP3 wget, >1MiB netlib replacement, recovery and arena passed');
  } finally {
    if (previous === undefined) delete process.env.CURL_WORKDIR;
    else process.env.CURL_WORKDIR = previous;
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
} else {
  await browserLaunch();
}

async function browserLaunch() {
  const { assertIsolated, compile, root, stage, testFlags, withBrowser } = await import('./terminal-browser.mjs');
  const flags = testFlags(['--local-only']);
  if (flags.includes('--prepared')) assertIsolated();
  else {
    stage();
    if (!flags.includes('--installed')) compile(['kernel']);
  }

  const probe = path.join(root, 'app/arena-static');
  compileSources([arena], probe);
  seedVolumeMeta(root);
  const library = path.join(root, 'lib/netlib.zdll');
  const original = fs.readFileSync(library);
  const { atime, mtime } = fs.statSync(library);
  const invalid = badRelocation(original);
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
      if (command === '/app/arena-static') {
        await text('echo "arena-exit:$?"\n');
        const done = await wait(g => /\narena-exit:\d+\n[^\n]*[#$]$/u.test(g.text));
        assert.match(done.text, /\narena-exit:0\n[^\n]*[#$]$/u, 'static and arena regression');
      }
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
}
