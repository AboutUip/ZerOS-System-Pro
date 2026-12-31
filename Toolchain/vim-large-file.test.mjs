// Real guest, private NAS, software display. Only Vim is rebuilt. Count bytes
// read by the disposable NAS so the opening budget is independent of host speed.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { assertIsolated, compile, configureConsoles, root, stage, testFlags, withBrowser, work } from './terminal-browser.mjs';

const flags = testFlags();
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['app/vim']);
}
assertIsolated();
configureConsoles(false);
const folder = path.join(root, 'temp/test/vim-large');
fs.rmSync(folder, { recursive: true, force: true });
fs.mkdirSync(folder, { recursive: true });
const fixture = name => path.join(folder, name);
const readback = (name, expected) => {
  const saved = fs.readFileSync(fixture(name));
  const wanted = Buffer.isBuffer(expected) ? expected : Buffer.from(expected);
  assert.ok(saved.equals(wanted), `${name}: expected ${wanted.length} bytes, got ${saved.length} or different contents`);
};
const MiB = 1024 * 1024;
const page = 256 * 1024;
const readings = new Map();
const results = {};
const open = fs.promises.open;
// Forward every call to the real filesystem. Only observe this suite's files.
fs.promises.open = async function (file, ...options) {
  const handle = await open.call(this, file, ...options);
  if (path.dirname(String(file)) !== folder) return handle;
  const name = path.basename(String(file));
  const read = handle.read;
  handle.read = async function (...args) {
    const result = await read.apply(this, args);
    readings.set(name, (readings.get(name) ?? 0) + result.bytesRead);
    return result;
  };
  return handle;
};

async function check({ initial, text, wait, key }) {
  const shell = () => wait(g => !g.alternate && g.text.endsWith(initial.text), 120000);
  const launch = async (name, data, first, options = '-n') => {
    fs.writeFileSync(fixture(name), data);
    const start = performance.now();
    await text(`vim -u NONE ${options} /temp/test/vim-large/${name}\n`);
    const g = await wait(g => g.alternate && g.lines.at(-2).includes(name) && g.lines[0].startsWith(first), 30000);
    const sample = { bytes: Buffer.byteLength(data), openMs: Math.round(performance.now() - start), nasBytes: readings.get(name) };
    results[name] = sample;
    console.log('OPEN', name, sample);
    // The NAS can prefetch 1 MiB for a smaller read. Neither many short lines
    // nor one line that extends to EOF may force the whole file into memory.
    if (sample.bytes >= 8 * MiB) assert.ok(sample.nasBytes > 0 && sample.nasBytes <= 2 * MiB, `${name}: ${sample.nasBytes} bytes read on open`);
    return g;
  };
  const finish = async (name, keys, expected) => {
    const start = performance.now();
    await text(keys);
    await shell();
    results[name].saveMs = Math.round(performance.now() - start);
    readback(name, expected);
    assert.ok(!fs.existsSync(fixture(name + '.vim-swap')));
    console.log('PASS', name, results[name]);
  };

  const line = '0123456789'.repeat(10) + '\n';
  const n = 10 * MiB - 16;
  const rows = Math.floor(n / line.length);
  const data = 'first line\n' + line.repeat(rows) + 'x'.repeat(n % line.length) + 'last\n';
  await launch('many.txt', data, 'first line');
  await text(':set number\n20j');
  await wait(g => /21,\s*1$/u.test(g.lines.at(-2)));
  assert.ok(readings.get('many.txt') <= 2 * MiB, 'local movement forced a full scan');
  await key('g', 'KeyG', 2);
  await wait(g => g.lines.at(-1).endsWith(`21 of ${rows + 2}`), 60000);
  await text('ggOheader\x1bG');
  await wait(g => g.lines.slice(0, -2).some(l => l.endsWith('last')), 30000);
  await finish('many.txt', 'A!\x1b:wq\n', 'header\n' + data.slice(0, -1) + '!\n');

  const single = Buffer.alloc(16 * MiB, 97);
  await launch('single.txt', single, 'aaaaaaaa');
  await text('gg10l:set number\n');
  await wait(g => /1,\s*11$/u.test(g.lines.at(-2)));
  await text(':q!\n');
  await shell();
  assert.ok(readings.get('single.txt') <= 2 * MiB, 'view/quit scanned the rest of a single line');
  readback('single.txt', single);

  const long = 'a'.repeat(65535) + '页' + 'b'.repeat(page - 65539) + '🙂' + 'c'.repeat(16384) + '\r\n';
  await launch('unicode.txt', long, 'aaaaaaaa');
  await finish('unicode.txt', 'i!\x1bu\x12:wq\n', '!' + long);

  const crlf = 'x'.repeat(page - 1) + '\r\n最后一行';
  await launch('split.txt', crlf, 'xxxxxxxx');
  await text(':set ff?\n');
  await wait(g => g.lines.at(-1) === 'fileformat=dos');
  await finish('split.txt', ':set eol\n:wq\n', crlf + '\r\n');

  const unix = ('\t' + 'z'.repeat(640) + '界\n').repeat(420);
  await launch('convert.txt', unix, '        zzz');
  await finish('convert.txt', ':set ff=dos\n:wq\n', unix.replaceAll('\n', '\r\n'));

  const mixed = '\ufeff第一行\r\n' + 'int value = 123;\n'.repeat(16000) + '尾行';
  await launch('mixed.txt', mixed, '第一行', '');
  await text('A!\x1b');
  await wait(g => g.lines[0] === '第一行!' && fs.existsSync(fixture('mixed.txt.vim-swap')), 60000);
  const changed = mixed.replace('第一行', '第一行!');
  readback('mixed.txt.vim-swap', changed);
  readback('mixed.txt', mixed);
  await text(':w\n');
  await wait(g => g.lines.at(-1).endsWith('L written') && !fs.existsSync(fixture('mixed.txt.vim-swap')));
  readback('mixed.txt', changed);
  await finish('mixed.txt', 'GA!\x1b:wq\n', changed + '!');

  const original = 'start\r\n' + ('x'.repeat(512) + '\n').repeat(520) + 'end';
  const saved = original.replace('start', 'restored') + ' too';
  fs.writeFileSync(fixture('recover.txt.vim-swap'), saved);
  await launch('recover.txt', original, 'restored', '-r');
  readback('recover.txt', original);
  await text('u');
  await wait(g => g.lines[0] === 'start');
  await text('\x12:wq\n');
  await shell();
  readback('recover.txt', saved);
  readback('recover.txt.vim-swap', saved);

  const bad = Buffer.concat([Buffer.from('head\n'), Buffer.alloc(page, 97), Buffer.from([0xe2, 0x82])]);
  await launch('bad.txt', bad, 'head');
  await text(':w!\n');
  await wait(g => g.lines.at(-1).includes('E513:'));
  await text(':q!\n');
  await shell();
  readback('bad.txt', bad);
  assert.ok(!fs.readdirSync(folder).some(name => name.startsWith('.vim-write-')));
  console.log('PASS bounded reads, whole-line edits, UTF-8, BOM, mixed endings, recovery, failed write');
}

try {
  await withBrowser(check, { isolatedPorts: true, software: true });
  fs.writeFileSync(path.join(work, 'vim-large-file.json'), JSON.stringify(results, null, 2));
} finally {
  fs.promises.open = open;
}
