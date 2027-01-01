// Exercise Chromium keyboard → terminal grid and repeated process installs.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { compile, root, stage, work, withBrowser, assertIsolated, testFlags } from './terminal-browser.mjs';
import { buildTerminalImages } from './terminal-verify.mjs';
import { inputBudget, inputSampleCount } from './terminal-input-budget.mjs';

const flags = testFlags(['--files-only']);
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) buildTerminalImages(compile);
}
const fixtures = new Map();
assertIsolated();
const dir = path.join(root,'temp/test');
fs.mkdirSync(dir, {recursive:true});
fs.rmSync(path.join(dir,'typed.txt'), {force:true});
for (const mib of [1,10]) {
  const n = 1024 * 1024 * mib;
  const line = '0123456789'.repeat(10) + '\n';
  const data = 'first line\n' + line.repeat(Math.floor((n - 16) / line.length)) + 'x'.repeat((n - 16) % line.length) + 'last\n';
  assert.equal(data.length, n);
  const name = `large-${mib}.txt`;
  fs.writeFileSync(path.join(dir, name), data);
  fixtures.set(name, data);
}

const results = {};
await withBrowser(async ({wait, text, key, shot, evaluate, initial, cell, keyboardStats}) => {
  const prompt = initial.text;
  assert.ok(flags.includes('--files-only') || (typeof cell === 'function' && typeof keyboardStats === 'function'),
    'withBrowser must expose a fast guest cell read and live keyboard counters');
  const single = 'a'.repeat(65535) + '页' + 'b'.repeat(213000) + '\r\n';
  const singlePath = path.join(dir,'long-line.txt');
  fs.writeFileSync(singlePath,single);
  await text('vim -n -u NONE /temp/test/long-line.txt\n');
  await wait(g=>g.lines[0].startsWith('aaaa') && g.lines.at(-2).includes('long-line.txt'),90000);
  await key('i', 'KeyI'); await text('!\x1b:wq\n');
  await wait(g => g.text.endsWith(prompt), 120000);
  assert.ok(fs.readFileSync(singlePath).equals(Buffer.from('!' + single)));
  results.longLine = Buffer.byteLength(single);
  console.log('PASS single line with UTF-8 crossing a 64 KiB boundary',results.longLine);
  for (const [name,data] of fixtures) {
    const start = performance.now();
    await text(`vim -n /temp/test/${name}\n`);
    await wait(g => g.lines[0] === 'first line' && g.lines.at(-2).includes(name), 90000);
    const openMs = performance.now() - start;
    await text('Oheader\x1bG');
    await wait(g => g.lines.some(l => l.endsWith('last')) && g.lines[0] !== 'header', 30000);
    await shot('end-' + name);
    const saveStart = performance.now();
    await text('A!\x1b:wq\n');
    await wait(g => g.text.endsWith(prompt), 120000);
    const saved = fs.readFileSync(path.join(dir,name));
    const expected = Buffer.from('header\n' + data.slice(0,-1) + '!\n');
    assert.ok(saved.equals(expected), `${name}: expected ${expected.length} bytes, got ${saved.length}: ${saved.subarray(0,50)}...${saved.subarray(-50)}`);
    results[name] = { bytes: saved.length, openMs, saveMs: performance.now() - saveStart };
    console.log('PASS',name,results[name]);
  }
  const typed = '0123456789'.repeat(1000);
  await text('vim -n /temp/test/typed.txt\n');
  await wait(g=>g.lines.at(-2).includes('typed.txt'));
  await key('i', 'KeyI'); await wait(/-- INSERT --/u);
  await text(typed); await key('Escape'); await text(':wq\n');
  await wait(g=>g.text.endsWith(prompt), 120000);
  assert.equal(fs.readFileSync(path.join(dir,'typed.txt'),'utf8'), typed+'\n');
  results.typed = typed.length;
  console.log('PASS 10000-character insert');
  if (!flags.includes('--files-only')) {
    for (let i = 0; i < 100; i++) {
      await text(`vim -n /temp/test/repeat-${i}\n`);
      await wait(g => g.lines.at(-2).includes(`/repeat-${i} `));
      await text(':q!\n');
      await wait(g => g.text.endsWith(prompt));
      results.launches = i + 1;
    }
    console.log('PASS 100 launches');
    await key('l','KeyL',2);
    const screen = await wait(g => g.text === prompt);
    const keyboardBefore = await keyboardStats();
    // cell uses zero-based visual coordinates and reports blank cells as U+0020.
    const row = screen.lines.findIndex(line => line === prompt);
    assert.ok(row >= 0);
    const column = prompt.length + 1;
    const waitCell = async (wanted, sample, relative = 0) => {
      const deadline = performance.now() + 1000;
      let measured;
      do {
        measured = await cell(row, column + relative);
        if (measured === wanted) return;
        await delay(1);
      } while (performance.now() < deadline);
      console.error('input readback failed', await keyboardStats(), {sample, relative, measured, wanted});
      assert.equal(measured, wanted, `sample ${sample} cell readback`);
    };
    const times = [];
    const percentiles = samples => {
      const sorted = samples.slice().sort((a,b)=>a-b);
      const at = q => sorted[Math.ceil(q * sorted.length) - 1];
      return {n:sorted.length,p50:at(.5),p95:at(.95),p99:at(.99),max:sorted.at(-1)};
    };
    // Chromium key dispatch to the observed guest cell, excluding GPU scanout.
    for (let i = 0; i < inputSampleCount; i++) {
      const start = performance.now();
      await key('a', 'KeyA');
      await waitCell(97, i);
      times.push(performance.now() - start);
      await key('Backspace');
      await waitCell(32, i);
    }
    results.input = percentiles(times);
    results.phaseOne = inputBudget(results.input);
    results.inputSamplesMs = times;
    console.log('key to guest grid (ms)',results.input);
    await text('ech');
    const completionTimes = [];
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      await key('Tab');
      await waitCell(111, i, 3);
      completionTimes.push(performance.now()-start);
      await key('Backspace'); await key('Backspace');
      await waitCell(32, i, 3);
      results.completions = i + 1;
    }
    await key('Tab'); await wait(g=>g.text === `${prompt} echo`);
    results.completionMs = percentiles(completionTimes);
    results.completionSamplesMs = completionTimes;
    console.log('PASS 1000 completions',results.completionMs);
    results.keyboard = await keyboardStats();
    console.log('keyboard counters', results.keyboard);
    assert.equal(results.keyboard.generation, keyboardBefore.generation, 'keyboard mailbox was reset during the measurement');
    assert.ok(results.keyboard.producer - keyboardBefore.producer > 4096 && results.keyboard.consumer > keyboardBefore.consumer);
    assert.equal(results.keyboard.overflow, 0);
    assert.equal(results.keyboard.hostOverflow, 0);
    assert.equal(results.keyboard.invalid, 0);
    results.faultCount = await evaluate('globalThis.__zerosG3R.faultCount()');
  }
}, { isolatedPorts:true });
fs.writeFileSync(path.join(work,'stress.json'),JSON.stringify(results,null,2));
if (results.input) {
  assert.equal(results.faultCount, 0, 'guest fault during input or file stress');
  assert.ok(results.phaseOne.passed, JSON.stringify({ input:results.input, phaseOne:results.phaseOne }));
}
