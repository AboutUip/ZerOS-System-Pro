// Focused browser test. Set ZEROS_GUEST_ROOT to an absolute, isolated build.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, resolveObrc } from './Build/Plan.mjs';
import { isolatedGuestRoot, requireBuiltGuest } from './i1-guest-root.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const image = isolatedGuestRoot(repo);
await requireBuiltGuest(repo, image, ['/kernel/start', '/os/sh', '/bin/term', '/bin/tty', '/bin/printf']);
const { stage, withBrowser } = await import('./terminal-browser.mjs');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'command-uucp-'));

try {
  const root = stage({ workspace });
  const dir = path.join(root, 'temp/test');
  fs.mkdirSync(path.join(dir, 'perf'));
  fs.mkdirSync(path.join(root, 'var/spool/uucp'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'cz.txt'), 'hi\n');
  fs.writeFileSync(path.join(dir, 'sample.uu'), 'begin 666 /temp/test/ud.out\n#:&D*\nend\n');
  const p = paths(repo);
  const bin = path.join(p.product, 'Resource/Bin');
  const includes = [bin, path.join(bin, 'lib'), p.lib, p.memory, p.board].flatMap(dir => ['-I', dir]);
  for (const name of ['uucp', 'uux', 'uudecode', 'write', 'talk']) {
    execFileSync(resolveObrc(repo), [path.join(bin, `${name}.obr`), ...includes, '-o', path.join(root, 'bin', name)],
      { cwd: workspace, stdio: 'inherit', windowsHide: true });
  }
  const binary = Buffer.alloc(9000);
  for (let i = 0; i < binary.length; i++) binary[i] = i;
  fs.writeFileSync(path.join(dir, 'binary'), binary);
  seedVolumeMeta(root);
  await withBrowser(async ({ text, wait, initial }) => {
    const prompt = initial.text;
    let seq = 0;
    async function command(cmd, status = 0) {
      const marker = `rc${++seq}=`;
      const line = `${cmd}; echo ${marker}$?`;
      assert.ok(line.length + prompt.length < initial.cols, 'command must fit one terminal row');
      await text(line + '\n');
      const grid = await wait(g => g.text.includes(`\n${marker}`) && g.text.endsWith(`\n${prompt}`), 45000);
      const output = grid.text.slice(grid.text.lastIndexOf(line) + line.length + 1, grid.text.lastIndexOf(`\n${marker}`) + 1);
      assert.equal(grid.lines.filter(Boolean).at(-2), marker + status, `${cmd}\n${output}`);
      return output;
    }
    const spool = path.join(root, 'var/spool/uucp');
    const tty = (await command('tty')).trim();
    assert.match(tty, /^\/dev\/pts\/\d+$/u);
    assert.equal(await command('uucp /temp/test/cz.txt /temp/test/perf/ud2.txt'), 'job 1\n');
    assert.deepEqual(fs.readFileSync(path.join(spool, 'data.1')), Buffer.from('hi\n'));
    assert.match(fs.readFileSync(path.join(spool, 'job.1'), 'utf8'), /\nsource: \/temp\/test\/cz\.txt\ndest: \/temp\/test\/perf\/ud2\.txt\n/u);
    assert.ok(!fs.existsSync(path.join(dir, 'perf/ud2.txt')), 'uucp queues local copies');
    assert.equal(await command('uucp /temp/test/binary /temp/test/perf/binary'), 'job 2\n');
    assert.deepEqual(fs.readFileSync(path.join(spool, 'data.2')), binary);
    assert.equal(fs.readFileSync(path.join(spool, '.next'), 'utf8'), '3');
    assert.match(await command('uucp remote!/temp/test/cz.txt /temp/test/perf/ud2.txt', 1), /must be a local path/u);
    assert.match(await command('uucp /temp/test/missing /temp/test/perf/ud2.txt', 1), /cannot access source/u);
    assert.ok(!fs.existsSync(path.join(spool, 'job.3')));

    assert.equal(await command('uux true'), 'job 1\n');
    assert.equal(fs.readFileSync(path.join(spool, 'ux.1'), 'utf8'), 'state: Q\ngrade: N\n\ntrue');
    assert.equal(fs.readFileSync(path.join(spool, '.uxnext'), 'utf8'), '2');
    assert.match(await command('uux remote!true arg', 1), /must be local/u);
    assert.ok(!fs.existsSync(path.join(spool, 'ux.2')));
    await command('printf 1 > /var/spool/uucp/.uxnext');
    assert.match(await command('uux false', 1), /cannot queue .*ux\.1/u);
    assert.equal(fs.readFileSync(path.join(spool, 'ux.1'), 'utf8'), 'state: Q\ngrade: N\n\ntrue');
    await command('printf 1 > /var/spool/uucp/.next');
    assert.match(await command('uucp /temp/test/binary /temp/test/perf/binary', 1), /cannot open spool data/u);
    assert.deepEqual(fs.readFileSync(path.join(spool, 'data.1')), Buffer.from('hi\n'));

    await command('uudecode /temp/test/sample.uu');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'ud.out')), Buffer.from('hi\n'));
    assert.match(await command('uudecode /temp/test/missing.uu', 1), /cannot open input/u);
    assert.equal(await command('echo hi | write root'), 'hi\n');
    assert.equal(await command(`echo short | write root ${tty.slice(5)}`), 'short\n');
    assert.equal(await command(`echo full | write root ${tty}`), 'full\n');
    assert.equal(await command('echo diverted | write root > /temp/test/written'), 'diverted\n');
    assert.equal(fs.statSync(path.join(dir, 'written')).size, 0);
    const otherPty = tty === '/dev/pts/0' ? '/dev/pts/1' : '/dev/pts/0';
    for (const recipient of ['root /dev/con', 'root console', `root ${otherPty}`, 'guest']) {
      const refusal = await command(`echo withheld | write ${recipient}`, 1);
      assert.match(refusal, /^write: (invalid terminal|unknown user)\n$/u);
    }
    assert.match(await command('talk root', 1), /not supported/u);
  }, { isolatedPorts: true, software: true, workspace });
  console.log('PASS UUCP spool bytes and records, uudecode file bytes, and current-PTY write isolation');
} finally {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
}
