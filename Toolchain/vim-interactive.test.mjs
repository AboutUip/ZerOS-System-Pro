// Post-open timings: real key delivery -> guest console ring (not GPU scanout).
// --baseline collects the same measurements without imposing the new budgets.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { stage, compile, assertIsolated, configureConsoles, root, work, testFlags, withBrowser } from './terminal-browser.mjs';

const flags = testFlags(['--baseline', '--quick']);
const baseline = flags.includes('--baseline');
const quick = flags.includes('--quick');
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed') && !baseline) compile(['app/vim']);
}
assertIsolated();
configureConsoles(false);
const dir = path.join(root, 'temp/test/vim-live');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const local = name => path.join(dir, name);
const guest = name => `/temp/test/vim-live/${name}`;
const output = path.join(work, `vim-interactive${baseline ? '-baseline' : ''}${quick ? '-quick' : ''}.json`);
const results = {};
const image = fs.readFileSync(path.join(root, 'app/vim'));
assert.ok(fs.readFileSync(path.join(root, 'bin/vim')).equals(image));
const sha256 = createHash('sha256').update(image).digest('hex');
console.log('Vim SHA-256', sha256);
const MiB = 1024 * 1024;
const line = '0123456789'.repeat(10) + '\n';
let reads = 0, writes = 0;
const open = fs.promises.open;
fs.promises.open = async function (file, ...args) {
  const handle = await open.call(this, file, ...args);
  if (!String(file).startsWith(dir + path.sep)) return handle;
  const { read, write } = handle;
  handle.read = async function (...args) {
    const result = await read.apply(this, args);
    reads += result.bytesRead;
    return result;
  };
  handle.write = async function (...args) {
    const result = await write.apply(this, args);
    writes += result.bytesWritten;
    return result;
  };
  return handle;
};
const median = group => {
  const times = group.map(s => s.ms).sort((a, b) => a - b);
  return (times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2;
};
async function check({ text, key, wait, initial, evaluate, send }) {
  const prompt = () => wait(g => !g.alternate && g.text.endsWith(initial.text), 120000);
  const bench = async (size, swap) => {
    const single = !size;
    const name = `${size || 'long'}${swap ? '' : '-n'}.txt`;
    const n = size * MiB - 16;
    const source = single ? 'a'.repeat(65535) + '页' + 'b'.repeat(213000) + '\r\n'
      : 'first line\n' + line.repeat(Math.floor(n / line.length)) + 'x'.repeat(n % line.length) + 'last\n';
    fs.writeFileSync(local(name), source);
    await text(`vim -u NONE ${swap ? '' : '-n '}${guest(name)}\n`);
    const g = await wait(g => (g.alternate && g.lines.at(-2).includes(name) && g.lines.at(-1).includes(name)) || g.status === 139, 60000);
    assert.notEqual(g.status, 139);
    // Sample only the requested row. Full-grid wait() has a 60 ms sleep and
    // reads scrollback on every sample, obscuring individual key latencies.
    await evaluate(`(async()=>{
      const url=performance.getEntriesByType('resource').find(e=>e.name.includes('/Motherboard/Bootstrap/Motherboard.ts')).name;
      const page=(await import(url)).ZerOS.Hardware.Motherboard.Motherboard;
      const base=${g.base}, stride=${g.stride}, cols=${g.cols};
      const h=await page.ReadKernel(base,48);
      const cap=Number(new DataView(h.buffer,h.byteOffset,h.byteLength).getBigUint64(16,true));
      globalThis.vimProbe=async row=>{
        const bytes=await page.ReadKernel(base+1024+((${g.first}+row)%cap)*stride*8,8+cols*4);
        const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
        let s='';
        for(let i=0;i<Math.min(cols,v.getUint32(0,true));i++){
          const c=v.getUint32(8+4*i,true);if(c)s+=String.fromCodePoint(c);
        }
        return s.trimEnd();
      };
    })()`);
    const bar = g.rows - 2, bottom = g.rows - 1;
    const status = (r, c) => new RegExp(`\\s${r},\\s*${c}$`, 'u');
    const samples = {};
    const sample = async (label, keys, pattern, row = bar) => {
      const probe = `globalThis.vimProbe(${row})`;
      assert.ok(!pattern.test(await evaluate(probe)), `stale ${label} probe`);
      const before = performance.now(), r = reads, w = writes;
      if (keys === '\x1b') await key('Escape');
      else if (/^[a-z]$/u.test(keys)) await key(keys, 'Key' + keys.toUpperCase());
      else await text(keys);
      while (!pattern.test(await evaluate(probe))) {
        if (performance.now() - before > 3000 && await evaluate('globalThis.__zerosG3R.status().Status === 139')) {
          throw new Error(`${name} ${label}: guest exited unexpectedly`);
        }
        if (performance.now() - before > 120000) throw new Error(`${name} ${label}: waiting for ${pattern}`);
        await delay(3);
      }
      const data = { ms: Math.round(performance.now() - before), read: reads - r, written: writes - w };
      (samples[label] ??= []).push(data);
      return data;
    };
    for (let i = 1; i <= 4; i++) await sample('move', single ? 'l' : 'j', single ? status(1, i + 1) : status(i + 1, 1));
    await sample('burst', (single ? 'l' : 'j').repeat(32), single ? status(1, 37) : status(37, 1));
    if (!single) {
      for (let i = 1; i <= 3; i++) await sample('scroll', 'j', status(37 + i, 1));
      await sample('address', ':2\n', status(2, 1));
    } else { await sample('home', '0', status(1, 1)); }
    const y = single ? 1 : 2;
    await sample('insert', 'i', /-- INSERT --/u, bottom);
    for (let i = 0; i < 3; i++) await sample('type', 'abc'[i], status(y, i + 2));
    await sample('esc', '\x1b', /^$/u, bottom);
    const swapPath = local(name + '.vim-delta');
    const fullPath = local(name + '.vim-swap');
    assert.equal(fs.existsSync(swapPath) || fs.existsSync(fullPath), swap);
    if (!baseline && swap) assert.ok(fs.existsSync(swapPath));
    assert.ok(fs.readFileSync(local(name)).equals(Buffer.from(source)));
    if (swap) {
      await sample('edit', 'hx', status(y, 2));
    }
    await sample('colon', ':', /^:$/u, bottom);
    await sample('command', 'echo 123\n', /^123$/u, bottom);
    if (!single) await sample('last', 'G', status(Math.floor(n / line.length) + 2, 1));
    if (single && !baseline) {
      await sample('end', '$', status(1, 278539));
      for (let i = 1; i <= 3; i++) await sample('leftAtEnd', 'h', status(1, 278539 - i));
    }
    const before = performance.now(), r = reads, w = writes;
    await text(':wq\n');
    await prompt();
    samples.save = [{ ms: Math.round(performance.now() - before), read: reads - r, written: writes - w }];
    const at = single ? 0 : 'first line\n'.length;
    const expected = source.slice(0, at) + (swap ? 'ac' : 'abc') + source.slice(at);
    assert.ok(fs.readFileSync(local(name)).equals(Buffer.from(expected)), `${name} edit/save mismatch`);
    assert.ok(!fs.existsSync(swapPath) && !fs.existsSync(fullPath));
    results[name] = samples;
    fs.writeFileSync(output, JSON.stringify({ sha256, results }, null, 2));
    console.log(name, Object.fromEntries(Object.entries(samples).map(([k, group]) => [k, median(group)])), 'Esc I/O', samples.esc[0]);
    if (!baseline) {
      for (const [label, group] of Object.entries(samples)) {
        if (label === 'save' || label === 'last') continue;
        for (const s of group) {
          assert.ok(s.read < MiB && s.written < 4096, `${name}: unexpected full I/O during ${label}: ${JSON.stringify(s)}`);
        }
      }
      for (const label of ['move', 'type', 'colon', 'command']) assert.ok(median(samples[label]) < 500, `${name}: slow ${label}`);
    }
  };
  for (const size of quick ? [10, 0] : [1, 10, 64, 0]) await bench(size, true);
  if (!quick) await bench(64, false);
  if (baseline) return;

  // Mutate an unindexed document before a long jump. Validate the actual text,
  // not just the cursor: mixed widths and an empty line exercise cache invalidation.
  const boundary = 'boundaries.txt';
  const head = 'header\n\n\tsecond\ncombining e\u0301\nfind-trace\n';
  const middle = ('abcdefghij'.repeat(9) + '\n').repeat(22000);
  fs.writeFileSync(local(boundary), head + middle + 'tail');
  await text(`vim -u NONE ${guest(boundary)}\n`);
  await wait(g => g.alternate && g.lines[0] === 'header' && g.lines[1] === '' && g.lines[2].endsWith('second'));
  const beforeSearch = reads;
  await text('/find-trace\n');
  await wait(g => /5,\s*1$/u.test(g.lines.at(-2)));
  assert.equal(reads, beforeSearch, 'nearby search scanned the remainder');
  await text(':noh\nggddO前缀\x1b');
  await wait(g => g.lines[0] === '前缀' && g.lines[1] === '' && g.lines[2].endsWith('second'));
  assert.equal(reads, beforeSearch, 'local structural edits scanned the remainder');
  await text(':set nu rnu cul\n');
  await wait(g => /^\s*1\s+前缀$/u.test(g.lines[0]));
  await text('j');
  await wait(g => /^\s*2$/u.test(g.lines[1]));
  await text(':set nonu nornu nocul\n:15000\nA!\x1bG');
  await wait(g => g.lines.slice(0, -2).some(l => l === 'tail'), 60000);
  await text('gg');
  await wait(g => g.lines[0] === '前缀' && g.lines[4] === 'find-trace');
  await text(':wq\n');
  await prompt();
  const desired = (head.replace('header', '前缀') + middle + 'tail').split('\n');
  desired[14999] += '!';
  assert.ok(fs.readFileSync(local(boundary)).equals(Buffer.from(desired.join('\n'))));
  assert.ok(!fs.existsSync(local(boundary + '.vim-delta')));
  console.log('PASS local search, lazy structural edits, scroll, number/relative number, cursorline and full save');

  const name = 'recover.txt';
  const base = '\ufefffirst\r\n' + ('xyz0123456789'.repeat(7) + '\r\n').repeat(12200) + '尾行';
  const swap = local(name + '.vim-delta');
  fs.writeFileSync(local(name), base);
  const launch = async (args = '') => {
    await text(`vim -u NONE ${args} ${guest(name)}\n`);
    await wait(g => g.alternate && g.lines.at(-2).includes(name), 60000);
  };
  await launch();
  await text('A!\x1b:w\n');
  await wait(g => g.lines.at(-1).endsWith('L written'), 60000);
  const disk = base.replace('first', 'first!');
  assert.ok(fs.readFileSync(local(name)).equals(Buffer.from(disk)), 'save before crash');
  await text('uO新行\x1b:5000\nA.\x1bGA!\x1b');
  await wait(g => g.lines.some(l => l === '尾行!') && fs.existsSync(swap), 60000);
  const record = fs.readFileSync(swap);
  assert.ok(record.length > 0 && record.length < 4096);
  assert.ok(fs.readFileSync(local(name)).equals(Buffer.from(disk)), 'automatic checkpoint overwrote original');
  await send('Page.reload');
  await wait(g => !g.alternate && g.text === initial.text, 120000);
  fs.writeFileSync(swap, record.subarray(0, -4));
  await launch('-r');
  await wait(g => g.lines.at(-1).includes('E513:') && g.lines[0] === 'first!' && !g.lines.at(-2).includes('[+]'));
  await text(':q!\n');
  await prompt();
  fs.writeFileSync(swap, record);
  await launch('-r');
  await wait(g => g.lines[0] === '新行' && g.lines.at(-1).includes('Recovered in memory'), 60000);
  await text('u');
  await wait(g => g.lines[0] === 'first!');
  await text('\x12:wq\n');
  await prompt();
  const lines = base.slice(1).split('\r\n');
  lines.unshift('新行'); lines[4999] += '.'; lines[lines.length - 1] += '!';
  assert.ok(fs.readFileSync(local(name)).equals(Buffer.from('\ufeff' + lines.join('\r\n'))), 'recovered bytes differ');
  assert.ok(fs.readFileSync(swap).equals(record), 'a previous session owns this checkpoint');
  await launch('-r');
  await wait(g => g.lines.at(-1).includes('E325: Recovery base changed'));
  await text(':q!\n');
  await prompt();
  console.log('PASS crash recovery, truncated delta rejection, cross-save undo branch, undo/redo, unchanged foreign checkpoint, stale base rejection');
}
try {
  await withBrowser(check, { isolatedPorts: true, software: true });
} finally { fs.promises.open = open; }
