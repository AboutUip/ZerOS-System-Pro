// Independent command checks in one production browser boot. The
// terminal must have its real TZif file: omitting it masks a top failure.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { isolatedGuestRoot, requireGuestImages } from './i1-guest-root.mjs';
import { configureConsoles, stage, testFlags, withBrowser, work } from './terminal-browser.mjs';
import { bundleGridExpression } from './terminal-browser-observe.mjs';
import { shellCommand } from './fixtures/terminal-command.mjs';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const flags = testFlags(['--case=clear', '--case=top', '--case=cd']);
assert.ok(flags.includes('--installed') && !flags.includes('--prepared'), 'use --installed [--case=clear|--case=top|--case=cd]');
const selected = new Set(flags.filter(x => x.startsWith('--case=')).map(x => x.slice(7)));
const include = name => !selected.size || selected.has(name);
const repo = fileURLToPath(new URL('../', import.meta.url));
const source = isolatedGuestRoot(repo);
requireGuestImages(source, ['/kernel/start', '/bin/term', '/os/sh', ...(include('top') ? ['/bin/top'] : []),
  ...(include('clear') || include('cd') ? ['/bin/cat'] : [])]);
const root = stage({ etc:['environment','profile','shrc','terminal.conf','rc'] });
configureConsoles(false);
fs.writeFileSync(path.join(root, 'etc/passwd'), 'root:0:0:/home/root:/os/sh\n');
fs.writeFileSync(path.join(root, 'etc/group'), 'root:x:0:root\n');
fs.writeFileSync(path.join(root, 'etc/shadow'), 'root:!\n');
fs.writeFileSync(path.join(root, 'boot/debug'), Buffer.from([1]));
if (include('cd')) {
  // A plain NAS directory outside the kernel's built-in directory table.
  fs.mkdirSync(path.join(root, 'share/rime'), { recursive:true });
  fs.writeFileSync(path.join(root, 'share/rime/proof.txt'), 'relative-read-ok\n');
}
if (include('top')) {
  const zone = 'Asia/Shanghai';
  const file = path.join(root, 'usr/share/zoneinfo', zone);
  const packaged = path.join(source, 'usr/share/zoneinfo', zone);
  fs.mkdirSync(path.dirname(file), { recursive:true });
  fs.copyFileSync(fs.existsSync(packaged) ? packaged : path.join(repo, 'ZerOS-PRO/Resource/TimeZone/zoneinfo', zone), file);
  assert.equal(fs.readFileSync(file).toString('ascii', 0, 4), 'TZif');
}
seedVolumeMeta(root);
const probe = bundleGridExpression();
const report = {};
await withBrowser(async ({ evaluate, send, text, key, frame, waitFrameChange, shot }) => {
  const grid = () => evaluate(probe);
  async function wait(matches, ms = 15000) {
    const end = performance.now() + ms;
    do {
      const g = await grid();
      if (g && matches(g)) return g;
      await delay(60);
    } while (performance.now() < end);
    throw new Error(`timeout waiting for ${matches}`);
  }
  const prompt = 'root@zeros:/#';
  let large = await wait(g => g.text === prompt, 30000);
  if (include('top') || include('clear')) {
    // A wide screen makes unbounded allocation per cell fail within a frame.
    await send('Emulation.setDeviceMetricsOverride', { width:2560, height:1477, deviceScaleFactor:1, mobile:false });
    large = await wait(g => g.cols >= 200 && g.text === prompt);
  }
  const ready = shellCommand({ grid, text, key, wait }, prompt);
  report.columns = large.cols;
  if (include('cd')) {
    const run = async cmd => {
      const g = await ready(cmd, '#');
      return g.text.slice(g.text.lastIndexOf(cmd+'\n') + cmd.length + 1).split('\n').slice(0,-1);
    };
    assert.deepEqual(await run('cd share/ && pwd -P'), ['/share']);
    assert.deepEqual(await run('cd rime/ && pwd -P && cat proof.txt'), ['/share/rime', 'relative-read-ok']);
    assert.deepEqual(await run('cd .. && cd - && echo "$PWD"'), ['/share/rime', '/share/rime']);
    assert.deepEqual(await run('cd proof.txt; echo "file:$?:$PWD"'), ['sh: cd: proof.txt: Not a directory', 'file:1:/share/rime']);
    assert.deepEqual(await run('cd missing; echo "absent:$?:$PWD"'), ['sh: cd: missing: No such file or directory', 'absent:1:/share/rime']);
    assert.deepEqual(await run('cd / && cd -P share/rime/ && pwd && cd /'), ['/share/rime']);
    report.cd = { nested:true, childRead:true, failedChangePreservedCwd:true };
    console.log('PASS cd: NAS-only parent, nested path, child read, cd -, cd -P and failure diagnostics');
  }
  if (include('clear')) {
    const redirected = await ready('clear > /tmp/control');
    assert.ok(redirected.text.includes('clear > /tmp/control'));
    const control = fs.readFileSync(path.join(root,'tmp/control'), 'latin1');
    assert.equal(control, '\x1b[H\x1b[2J\x1b[3J', 'clear must write VT sequences to stdout');
    fs.writeFileSync(path.join(root, 'tmp/fill'), 'prior output\n'.repeat(large.rows + 10) + 'last line\n');
    await text('cat /tmp/fill\n');
    await wait(g => g.lines[0] === 'prior output' && g.text.endsWith(`last line\n${prompt}`));
    const filled = await frame();
    await text('clear\n');
    await wait(g => g.text === prompt && g.lines[0] === prompt);
    await waitFrameChange(filled);
    await shot('clear');
    await key('PageUp', 'PageUp', 8);
    const ok = await ready('echo "clear-status:$?"');
    assert.equal(ok.text, `${prompt} echo "clear-status:$?"\nclear-status:0\n${prompt}`);
    report.clear = { redirected:true, promptRow:0, exit:0 };
    console.log('PASS clear: redirected VT output, full screen cleared, next command at row one');
  }
  if (include('top')) {
    const env = await ready('echo "zone:$TZ"');
    assert.ok(env.lines.includes('zone:Asia/Shanghai'), 'top needs an active IANA zone');
    const batch = await ready('top --once; echo "batch-status:$?"');
    assert.ok(batch.lines.includes('batch-status:0'), batch.text);
    assert.match(batch.text, /COMMIT.*COMMAND/u);
    assert.match(batch.text, /^\s*\d+\s+root\s+.*\btop$/mu);
    const shell = await frame();
    await text('top');
    const edited = await wait(g => g.text.endsWith(`${prompt} top`));
    await key('Enter');
    const active = g => g.lines[0].startsWith('top - ') && g.text.includes('Tasks:') && g.text.includes('COMMAND') &&
      /^ *\d+ +root +.*\btop$/mu.test(g.text) && !g.text.includes(prompt);
    const first = await wait(g => active(g) || g.text.endsWith(` top\n${prompt}`));
    assert.ok(active(first), `top returned before drawing a frame: ${first.text}`);
    const live = await waitFrameChange(shell);
    await shot('top');
    await wait(g => active(g) && g.lines[0] !== first.lines[0] &&
      /^ *\d+ +root +.* [0-9]+\.\d +.*\btop$/mu.test(g.text));
    await shot('top-refresh');
    await key('h','KeyH');
    await wait(g => active(g) && g.text.includes('q quit'));
    await key('q','KeyQ');
    await wait(g => g.text === `${edited.text}\n${prompt}`);
    await waitFrameChange(live);
    const done = await ready('echo "top-status:$?"');
    assert.equal(done.text.split('\n').at(-2), 'top-status:0');
    report.top = { batch:0, refresh:true, help:true, exit:0, restored:true };
    console.log('PASS top: real TZif, batch listing, interactive process table, automatic refresh, h, q and shell restoration');
  }
}, { bundle:true, isolatedPorts:true });
fs.writeFileSync(path.join(work,'commands.json'), JSON.stringify(report, null, 2)+'\n');
