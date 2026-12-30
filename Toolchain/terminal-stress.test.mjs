// Exercise real keyboard -> console latency and repeated process installs. Each
// fixture is under the isolated root. A byte mismatch is always a hard failure.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { compile, root, stage, work, withBrowser, assertIsolated, testFlags } from './terminal-browser.mjs';

const flags = testFlags(['--files-only']);
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['kernel', 'lib/obr.text.line', 'os/sh', 'bin/sh', 'app/vim']);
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
await withBrowser(async ({wait, text, key, grid, shot, evaluate, initial}) => {
  const prompt = initial.text;
  const keyboard = () => evaluate(`(async () => {
    const url = performance.getEntriesByType('resource').find(e => e.name.includes('/Motherboard/Bootstrap/Motherboard.ts')).name;
    const page = (await import(url)).ZerOS.Hardware.Motherboard.Motherboard;
    const layout = (await import(new URL('../../Input/Config/InputWireLayout.ts', url).href)).ZerOS.Hardware.Input;
    const bytes = await page.ReadKernel(layout.InputKeyboardBaseBit, 80);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const read = name => Number(view.getBigUint64(layout.InputHeaderOffset[name],true));
    return {producer:read('Producer'),consumer:read('Consumer'),overflow:read('OverflowCount'),invalid:read('Invalid')};
  })()`);
  const single = 'a'.repeat(65535) + '页' + 'b'.repeat(213000) + '\r\n';
  const singlePath = path.join(dir,'long-line.txt');
  fs.writeFileSync(singlePath,single);
  await text('vim -n -u NONE /temp/test/long-line.txt\n');
  await wait(g=>g.lines[0].startsWith('aaaa') && g.lines.at(-2).includes('long-line.txt'),90000);
  await text('i!\x1b:wq\n');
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
  await text('i'+typed+'\x1b:wq\n');
  await wait(g=>g.text.endsWith(prompt), 120000);
  assert.ok(fs.readFileSync(path.join(dir,'typed.txt'),'utf8') === typed+'\n');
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
    const sampleCell = screen.base + 1024 + screen.first * screen.stride * 8 + 64 + (prompt.length + 1) * 32;
    const waitCell = async (wanted, sample, relative = 0) => {
      const measured = await evaluate(`(async () => {
        const url = performance.getEntriesByType('resource').find(e => e.name.includes('/Motherboard/Bootstrap/Motherboard.ts')).name;
        const page = (await import(url)).ZerOS.Hardware.Motherboard.Motherboard;
        const start = performance.now();
        let cell;
        do {
          const bytes = await page.ReadKernel(${sampleCell + 32 * relative}, 4);
          cell = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0,true);
          if (cell === ${wanted}) return cell;
          await new Promise(r=>setTimeout(r,1));
        } while (performance.now() - start < 1000);
        return cell;
      })()`);
      if (measured !== wanted) console.error('input readback failed', await keyboard(), {sample, relative, measured, wanted});
      assert.equal(measured, wanted, `sample ${sample} cell readback`);
    };
    const times = [];
    const percentiles = samples => {
      const sorted = samples.slice().sort((a,b)=>a-b);
      const at = q => sorted[Math.ceil(q * sorted.length) - 1];
      return {n:sorted.length,p50:at(.5),p95:at(.95),p99:at(.99),max:sorted.at(-1)};
    };
    // Measure the keydown to the guest console ring, excluding GPU scanout.
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      await key('a', 'KeyA');
      await waitCell(97, i);
      times.push(performance.now() - start);
      await key('Backspace');
      await waitCell(32, i);
    }
    results.input = percentiles(times);
    console.log('key to grid (ms)',results.input);
    await text('ech');
    const completionTimes = [];
    for (let i = 0; i < 1000; i++) {
      const start = performance.now();
      await text('\t');
      await waitCell(111, i, 3);
      completionTimes.push(performance.now()-start);
      await text('\x7f\x7f');
      await waitCell(32, i, 3);
      results.completions = i + 1;
    }
    await key('Tab'); await wait(g=>g.text === `${prompt} echo`);
    results.completionMs = percentiles(completionTimes);
    console.log('PASS 1000 completions',results.completionMs);
    results.keyboard = await keyboard();
    console.log('keyboard ring', results.keyboard);
    assert.ok(results.keyboard.producer > 4096 && results.keyboard.consumer > 0);
    assert.equal(results.keyboard.overflow, 0);
    assert.equal(results.keyboard.invalid, 0);
    results.faultCount = await evaluate('globalThis.__zerosG3R.faultCount()');
  }
});
fs.writeFileSync(path.join(work,'stress.json'),JSON.stringify(results,null,2));
if (results.input) assert.ok(results.input.p95 <= 33 && results.input.p99 <= 50 && results.input.max < 1000, JSON.stringify(results.input));
