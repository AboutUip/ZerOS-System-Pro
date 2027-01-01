// Focused real Chrome/PTY diagnostic. Only accept a prebuilt isolated image.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, URL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import console from 'node:console';
import process from 'node:process';
import { isolatedGuestRoot, requireGuestImages } from './i1-guest-root.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const image = isolatedGuestRoot(repo);
requireGuestImages(image, ['/kernel/start', '/os/sh', '/bin/term']);
const scenario = process.argv[2];
assert.ok(['m4', 'nice', 'sccs'].includes(scenario));
process.env.ZEROS_TERMINAL_TRACE = '1';
const { stage, withBrowser } = await import('./terminal-browser.mjs');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `commands-${scenario}-`));
try {
  await check(workspace);
} finally {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
}

async function check(workspace) {
console.log('isolated workspace', workspace);
const root = stage({ workspace });
const test = path.join(root, 'temp/test');
fs.mkdirSync(path.join(test, 'perf'));
fs.writeFileSync(path.join(test, 'c.c'), 'int main()\n');
fs.writeFileSync(path.join(test, 'cz.txt'), 'hi\n');
fs.writeFileSync(path.join(test, 'lines'), 'one\n\ntwo dnl ignored\nlast');
for (const name of (process.argv.includes('--prebuilt') ? [] : scenario === 'sccs' ? ['admin', 'delta', 'get'] : [scenario])) {
  const compiler = process.env.OBRC || path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc');
  const bin = path.join(repo, 'ZerOS-PRO/Resource/Bin');
  const args = [path.join(bin, `${name}.obr`), ...[bin, path.join(bin, 'lib'), path.join(repo, 'Compiler/ObrCompiler/lib'), path.join(repo, 'Driver/Time'),
    path.join(repo, 'ZerOS-PRO/Hardware/Memory'), path.join(repo, 'ZerOS-PRO/Hardware/Motherboard')].flatMap(dir => ['-I', dir]),
    '-o', path.join(root, 'bin', name)];
  const result = spawnSync(compiler, args, { cwd: workspace, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stderr}`);
}
await withBrowser(async ({ text, wait, initial, evaluate }) => {
  const prompt = initial.text;
  async function command(cmd, status = 0) {
    const start = performance.now();
    await text(cmd + '\n');
    const g = await wait(g => g.text.includes(cmd + '\n') && g.text.endsWith('\n' + prompt), 45000);
    console.log(cmd, Math.round(performance.now() - start), 'ms', g.text.slice(g.text.lastIndexOf(cmd) + cmd.length));
    const marker = `rc${++seq}=`;
    await text(`echo ${marker}$?\n`);
    const rc = await wait(g => g.text.includes(`\n${marker}`) && g.text.endsWith(`\n${prompt}`), 45000);
    assert.equal(rc.lines.filter(Boolean).at(-2), marker + status, cmd);
    return g.text.slice(g.text.lastIndexOf(cmd) + cmd.length);
  }
  let seq = 0;
  const stops = () => evaluate(`Array.from({length:8}, (_, core) => {
    const s = globalThis.ZerOSDebug.stop(core);
    return s ? [core, s.At, s.Reason, s.Snapshot?.Pc] : null;
  }).filter(Boolean)`);
  const before = await stops();
  try {
    if (scenario === 'm4') {
      const out = await command('echo hello | m4');
      assert.equal(out, `\nhello\n${prompt}`);
      await command('echo hello | m4 > /temp/test/output');
      assert.equal(fs.readFileSync(path.join(test, 'output'), 'utf8'), 'hello\n');
      await command('m4 /temp/test/lines > /temp/test/rendered');
      assert.equal(fs.readFileSync(path.join(test, 'rendered'), 'utf8'), 'one\n\ntwo last');
    } else if (scenario === 'nice') {
      await command('nice true');
      await command('nice false', 1);
      await command('nice cat < /temp/test/cz.txt > /temp/test/nice-output');
      assert.equal(fs.readFileSync(path.join(test, 'nice-output'), 'utf8'), 'hi\n');
    } else {
      const s = '/temp/test/perf/s.cc';
      await command(`admin -n -i/temp/test/c.c ${s}`);
      assert.ok(fs.readFileSync(path.join(test, 'perf/s.cc'), 'utf8').includes('int main()\n'));
      await command(`get -p ${s} > /temp/test/first`);
      assert.equal(fs.readFileSync(path.join(test, 'first'), 'utf8'), 'int main()\n');
      await command(`delta ${s} < /temp/test/cz.txt`);
      assert.match(await command(`get -p ${s}`), /\nhi\n/);
      await command(`get -p ${s} > /temp/test/latest`);
      assert.equal(fs.readFileSync(path.join(test, 'latest'), 'utf8'), 'hi\n');
      await command(`get -p -r 1.1 ${s} > /temp/test/old`);
      assert.equal(fs.readFileSync(path.join(test, 'old'), 'utf8'), 'int main()\n');
      await command('admin -n -i /temp/test/c.c /temp/test/perf/s.split');
      assert.match(await command('get -p /temp/test/perf/s.split'), /\nint main\(\)\n/);
      await command('admin -n -i/temp/test/absent /temp/test/perf/s.bad', 1);
      assert.ok(!fs.existsSync(path.join(test, 'perf/s.bad')));
    }
    assert.equal((await command('jobs')).trim(), prompt);
  } finally {
    const added = (await stops()).filter(([core, at]) => !before.some(([id, time]) => core === id && time === at));
    console.log('new CPU stops:', added);
    assert.deepEqual(added, []);
  }
}, { isolatedPorts: true, software: true, workspace });
}
