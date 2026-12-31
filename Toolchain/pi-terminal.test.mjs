// Real guest only. Build the tool adapter as part of a disposable probe.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from './Build/Plan.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const p = paths(path.dirname(here));
const tmp = process.env.ZEROS_DEV_ROOT ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'zeros-pi-term-'));
if (tmp) {
  process.env.ZEROS_DEV_ROOT = tmp;
  process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));
}
const { assertIsolated, stage, compile, testFlags, withBrowser, root } = await import('./terminal-browser.mjs');
const flags = testFlags();
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['kernel', 'os/sh', 'bin/cat', 'bin/sleep']);
}
assertIsolated();
const tools = path.join(p.product, 'Resource/App/pi/Tools');
const probe = path.join(root, 'bin/termcheck');
const big = path.join(root, 'tmp/big');
const started = path.join(root, 'tmp/cancel-ready');
assert.ok(!fs.existsSync(probe) && !fs.existsSync(big) && !fs.existsSync(started));
try {
  execFileSync(path.join(p.compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'), [
    path.join(here, 'fixtures/pi-terminal.obr'), path.join(tools, 'terminal.obr'),
    path.join(p.lib, 'obr/proc/exit.obr'), '--legacy', '-pie', '-slot', '0',
    '-I', p.lib, '-I', p.memory, '-I', p.board, '-I', tools, '-o', probe,
  ], { stdio: 'inherit', windowsHide: true });
  fs.writeFileSync(big, Buffer.alloc(512 * 1024, 65));
  await withBrowser(async ({ text, wait, key, initial }) => {
    await text('termcheck\n');
    const running = await wait(g => g.text.includes('PIPE code='));
    assert.notEqual(running.foreground, initial.owner);
    const ready = await wait(g => {
      assert.equal(g.owner, initial.owner);
      assert.equal(g.alternate, 0);
      if (!g.text.includes('TERMINAL_RESULT=')) assert.equal(g.foreground, running.foreground);
      // The supervisor restores the foreground group before sh prints its
      // next prompt. Wait for that prompt too, so the final line is complete.
      return g.text.includes('TERMINAL_RESULT=') && g.foreground === initial.owner && g.text.endsWith(initial.text);
    }, 60000);
    assert.match(ready.text, /TERMINAL_RESULT=0\s/u);
    assert.match(ready.text, /PTY_SHELL_OK/u);
    assert.doesNotMatch(ready.text, /pty-only|pty-input|streams-ok|PERSIST/u);
    await text('termcheck cancel\n');
    await wait(g => g.text.includes('CANCEL_READY') && fs.existsSync(started) && fs.statSync(started).size > 0, 8000);
    await key('c', 'KeyC', 2);
    const result = await wait(g => g.foreground === initial.owner && g.text.endsWith('root@zeros:/#'), 15000);
    console.log(result.text);
    assert.match(result.text, /CANCEL=130 pending=4\s+TERMINAL_RESULT=0\s/u);
    assert.equal(result.foreground, initial.owner);
    await text('ps -e -o pid,ppid,comm\n');
    const ps = await wait(g => g.text.includes('pid,ppid,comm') && g.text.endsWith('root@zeros:/#'));
    assert.doesNotMatch(ps.text.split('pid,ppid,comm').at(-1), / (sleep|cat|termcheck)$/mu);
    await text('echo original-console | cat\n');
    const consoleResult = await wait(g => g.text.includes('\noriginal-console\n') && g.text.endsWith('root@zeros:/#'));
    assert.equal(consoleResult.owner, initial.owner);
    assert.equal(consoleResult.foreground, initial.owner);
    await text('sleep 60\n');
    await wait(g => g.foreground !== initial.owner);
    await key('c', 'KeyC', 2);
    await wait(g => g.owner === initial.owner && g.foreground === initial.owner && g.text.endsWith('root@zeros:/#'));
  }, { isolatedPorts: true, software: true });
} finally {
  for (const file of [probe, big, started]) fs.rmSync(file, { force: true });
}
