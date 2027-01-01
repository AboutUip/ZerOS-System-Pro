import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repo = fileURLToPath(new URL('../', import.meta.url));
const fixture = fileURLToPath(new URL('./fixtures/activity.obr', import.meta.url));
const product = path.join(repo, 'ZerOS-PRO');
const lib = path.join(repo, 'Compiler/ObrCompiler/lib');
const compiler = process.env.OBRC ?? path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc');
const ms = 1_000_000n;

function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt(value), i * 8));
  return bytes;
}

function unpack(bytes) {
  const data = Buffer.from(bytes);
  return Array.from({ length: data.length / 8 }, (_, i) => data.readBigUInt64LE(i * 8));
}

// Minimal observer for the exact VT subset emitted by the application. Feed
// accepted bytes, not write requests, so split control sequences are tested.
function screenObserver() {
  const primary = { cells: new Map([['0:0', ['$', 'default']]]), cursor: [0, 1], color: 'default' };
  let screen = primary;
  let saved;
  let pending = '';
  let marker = '';
  const frames = [];
  function feed(text, now) {
    pending += text;
    while (pending.length > 0) {
      if (pending[0] === '\x1b') {
        const control = pending.match(/^\x1b(?:([78])|\[([?\d;]*)([Hmhl]))/);
        if (!control) return;
        pending = pending.slice(control[0].length);
        const [, dec, args, final] = control;
        if (dec === '7') saved = { cursor: [...screen.cursor], color: screen.color };
        else if (dec === '8') {
          Object.assign(screen, saved);
          frames.push({ marker, now, cursor: [...screen.cursor], color: screen.cells.get('0:1')[1], text: row() });
        } else if (final === 'H') screen.cursor = args.split(';').map(n => Number(n) - 1);
        else if (final === 'm') screen.color = args === '0' ? 'default' : args.slice('48;2;'.length);
        else if (args === '?1049' && final === 'h') screen = { cells: new Map(), cursor: [0, 0], color: 'default' };
        else if (args === '?1049' && final === 'l') screen = primary;
        else assert.fail(control[0]);
        continue;
      }
      const [rowIndex, col] = screen.cursor;
      const ch = pending[0];
      if (rowIndex === 2 && col === 0) marker = ch;
      screen.cells.set(`${rowIndex}:${col}`, [ch, screen.color]);
      screen.cursor = [rowIndex, col + 1];
      pending = pending.slice(1);
    }
  }
  const row = () => Array.from({ length: 16 }, (_, i) => screen.cells.get(`0:${i + 1}`)?.[0] ?? ' ').join('');
  return { feed, row, frames, marker: () => marker, cursor: () => screen.cursor,
    restored: () => screen === primary && pending === '' && screen.cells.get('0:0')[0] === '$' };
}

async function local() {
  const temporary = path.join(os.tmpdir(), 'opencode');
  const work = fs.mkdtempSync(path.join(fs.existsSync(temporary) ? temporary : os.tmpdir(), 'activity-zbin-'));
  try {
    const output = path.join(work, 'activity.zbin');
    const compiled = spawnSync(path.resolve(compiler), [fixture, '-I', lib, '-I', path.join(product, 'Hardware/Memory'), '-o', output],
      { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 120000 });
    assert.equal(compiled.status, 0, `${compiled.error ?? ''}\n${compiled.stderr}`);
    const image = fs.readFileSync(output);
    assert.equal(image.toString('ascii', 0, 4), 'ZBIN');
    const { outputFiles } = await build({ entryPoints: [path.join(product, 'Hardware/Cpu/Native/ZbinRuntime.ts')],
      bundle: true, write: false, platform: 'node', format: 'esm' });
    const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
    const view = screenObserver();
    const entry = 0x31000000n;
    const startup = Buffer.concat([words(0, 0, 0, 0, entry + 40n, 1, 1, 1), Buffer.alloc(4096 - 64)]);
    let now = 1n, cols = 80n, mode = 7n, group = 50n, exited;
    let pressure = 0, ticks = 0, resize = false, lost = false;
    const reads = new Map();
    const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({
      extraMappings: [{ kind: 'ram', start: entry, memory: startup, readable: true, writable: false, executable: false }],
      platform: { svc(frame, _, { memory }) {
        const [endpoint, gen, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = unpack(frame);
        assert.deepEqual([endpoint, gen, queue, object], [1n, 1n, 1n, 0n]);
        const vectors = (table, count) => Array.from({ length: Number(count) }, (_, i) =>
          unpack(memory.readRange(table + 16n * BigInt(i), 16n)));
        const input = Buffer.concat(vectors(ip, ic).map(([a, n]) => Buffer.from(memory.readRange(a, n))));
        let status = 0, reply = Buffer.alloc(0);
        switch (Number(op)) {
          case 1: reply = words(50, 2, 50, 1000, 1000); break;
          case 4: exited = unpack(input)[0]; break;
          case 7: {
            assert.deepEqual(unpack(input), [0n, 1n]);
            assert.equal(mode, 0n);
            const phase = view.marker();
            reads.set(phase, (reads.get(phase) ?? 0) + 1);
            const ready = ch => Buffer.concat([words(1), Buffer.from([ch])]);
            if (phase === 'R' && ticks < 6) {
              const periods = ticks++ === 2 ? 3n : 1n;
              assert.ok(deadline > now && deadline - now <= 150n * ms);
              now = deadline + (periods - 1n) * 150n * ms;
              status = 13;
            } else if (phase === 'W' && !resize) {
              assert.ok(deadline > now); now = deadline; cols = 12n; resize = true; status = 13;
            } else if (phase === 'D') {
              assert.equal(deadline, 0n); cols = 80n; reply = ready(102);
            } else if (phase === 'F' && !lost) {
              assert.ok(deadline > now); now = deadline; group = 51n; lost = true; status = 13;
            } else if (phase === 'F') {
              assert.equal(group, 51n); assert.equal(deadline, 0n); group = 50n; reply = ready(114);
            } else if (phase === 'I') {
              assert.ok(deadline > now);
              status = 29; // interrupt the wait without advancing the clock
            } else {
              const keys = { A: 97, R: 115, S: 105, C: 119, G: 113 };
              assert.ok(phase in keys, phase);
              if (phase === 'S') assert.equal(view.row(), 'B'.repeat(16));
              if (phase === 'C') assert.equal(view.row(), 'B'.repeat(16));
              assert.deepEqual(view.cursor(), [2, 3]);
              if ('ASCG'.includes(phase)) assert.equal(deadline, 0n);
              reply = ready(keys[phase]);
            }
            break;
          }
          case 8: {
            assert.equal(group, 50n, 'no drawing into a different foreground group');
            const bytes = input.subarray(16);
            if (view.marker() === 'R' && ticks === 1 && pressure === 0) {
              pressure++; return null; // suspend before accepting any bytes
            }
            const accepted = Math.min(7, bytes.length);
            view.feed(bytes.subarray(0, accepted).toString(), now);
            reply = words(accepted);
            break;
          }
          case 41: reply = words(now, 0); break;
          case 46: reply = words(cols, 24, mode, group); break;
          case 47: {
            const [fd, width, height, flags, owner] = unpack(input);
            assert.deepEqual([fd, width, height, owner], [0n, cols, 24n, group]);
            mode = flags;
            break;
          }
          case 52: reply = Buffer.concat([words(0, 1, 50, 2, 1000, 50, 50, 1, 5), Buffer.from('probe')]); break;
          default: assert.fail(`unexpected ZKABI2 operation ${op}`);
        }
        let used = 0;
        for (const [address, capacity] of vectors(xp, xc)) {
          const chunk = reply.subarray(used, used + Number(capacity));
          if (chunk.length) memory.writeRange(address, BigInt(chunk.length), chunk);
          used += chunk.length;
        }
        assert.equal(used, reply.length);
        memory.writeRange(cq, 64n, words(endpoint, gen, queue, tag, status, used, 0, now));
        return status;
      } },
    });
    const { core } = runtime.loadExecutable(image, { registers: [0n, entry] });
    let result = core.runSlice(10_000_000);
    assert.equal(result.kind, 'service-wait');
    assert.equal(view.row(), 'A'.repeat(16));
    result = core.runSlice(20_000_000);
    assert.equal(result.kind, 'halt');
    assert.equal(exited, 0n, `at marker ${view.marker()}`);
    assert.equal(mode, 7n);
    assert.equal(view.restored(), true);
    assert.deepEqual(view.cursor(), [0, 1]);
    assert.deepEqual(view.frames.filter(f => f.marker === 'R' && f.color !== '0;0;255').map(f => [f.text[0], f.now / ms]),
      [['B', 150n], ['C', 300n], ['F', 750n], ['G', 900n], ['H', 1050n], ['I', 1200n]]);
    assert.ok(view.frames.filter(f => f.marker === 'R').every(f => f.cursor.join() === '2,3'));
    assert.equal(view.frames.filter(f => f.marker === 'W').at(-1).color, '0;0;255');
    assert.equal(view.frames.filter(f => f.marker === 'F' && f.color !== '0;0;255').length, 0);
    assert.equal(view.frames.at(-1).color, '0;0;255');
    assert.ok(resize && lost && reads.get('I') === 1 && reads.get('R') === 7);
    console.log('activity: ZCP3 timed frames, skipped frames, short writes, input, resize, foreground and exit restoration');
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// Mainline browser verification is opt-in; the default test never starts it.
if (process.argv.includes('--browser')) {
  process.env.ZEROS_DEV_ROOT = path.resolve(process.env.ZEROS_DEV_ROOT || path.join(repo, 'dev'), 'activity');
  const { stage, compile, compileProbe, testFlags, assertIsolated, withBrowser } = await import('./terminal-browser.mjs');
  const flags = testFlags(['--browser']);
  if (!flags.includes('--prepared')) {
    stage();
    if (!flags.includes('--installed')) compile(['kernel', 'os/sh']);
  }
  assertIsolated();
  const probe = compileProbe(fixture, 'activityprobe');
  try {
    await withBrowser(async ({ initial, text, key, send, wait, shot }) => {
      const prompt = initial.text.split('\n').at(-1);
      const phase = marker => wait(g => g.lines[2] === marker);
      const restored = marker => wait(g => g.lines[2] === marker && g.lines[0] === ' BBBBBBBBBBBBBBBB');
      await text('activityprobe\n');
      await restored('A');
      await text('a');
      await phase('R');
      const frame = after => wait(g => g.lines[2] === 'R' && /^ ([A-P])\1{15}$/.test(g.lines[0]) && g.lines[0] !== after);
      let previous = '';
      for (let i = 0; i < 7; i++) previous = (await frame(previous)).lines[0];
      await shot('activity-running');
      await text('s'); await restored('S');
      await text('i'); await phase('I');
      await key('c', 'KeyC', 2); await restored('C');
      await text('w'); await phase('W');
      await send('Emulation.setDeviceMetricsOverride', { width: 800, height: 480, deviceScaleFactor: 1, mobile: false });
      assert.notEqual((await restored('D')).cols, initial.cols);
      await text('q');
      await send('Emulation.clearDeviceMetricsOverride');
      await wait(g => g.text.endsWith(`${prompt} activityprobe\n${prompt}`));
      await text('echo "activity-exit:$?"\n');
      await wait(g => g.text.endsWith(`\nactivity-exit:0\n${prompt}`));
      await shot('activity-restored');
    }, { isolatedPorts: true, software: true });
  } finally {
    fs.rmSync(probe, { force: true });
  }
} else {
  await local();
}
