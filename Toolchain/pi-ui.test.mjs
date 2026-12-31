import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { paths } from './Build/Plan.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const p = paths(path.dirname(here));
const opencodeTemp = path.join(os.tmpdir(), 'opencode');
const dev = fs.mkdtempSync(path.join(fs.existsSync(opencodeTemp) ? opencodeTemp : os.tmpdir(), 'zeros-pi-ui-'));
process.env.ZEROS_DEV_ROOT = dev;

try {
  const { stage, assertIsolated, root, withBrowser } = await import('./terminal-browser.mjs');
  stage();
  assertIsolated();
  const ui = path.join(p.product, 'Resource/App/pi/UI');
  const name = 'pi-ui-probe';
  const compiler = path.join(p.compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc');
  execFileSync(compiler, [
    path.join(here, 'fixtures/pi-ui.obr'), path.join(ui, 'ui.obr'), path.join(ui,'screen.obr'), path.join(p.lib, 'obr/proc/proc.obr'),
    '--legacy', '-pie', '-slot', '0', ...[ui, p.lib, p.memory, p.board].flatMap(dir => ['-I', dir]),
    '-o', path.join(root, 'app', name),
  ], { stdio: 'inherit', windowsHide: true });
  assert.ok(!fs.existsSync(path.join(root, 'bin', name)));

  await withBrowser(async ({ initial, key, text, grid, wait, evaluate, send }) => {
    const timings = {};
    const respond = async (label, action, condition) => {
      const start = performance.now();
      await action();
      let result;
      do {
        result = await grid();
        if (result && condition(result)) {
          const elapsed = performance.now() - start;
          assert.ok(elapsed <= 2000, `${label} took ${elapsed.toFixed(1)} ms`);
          timings[label] = Math.round(elapsed);
          return result;
        }
        await delay(5);
      } while (performance.now() - start < 2000);
      assert.fail(`${label} exceeded 2000 ms\n${result?.text}`);
    };
    const last = pattern => g => pattern.test(g.lines.filter(Boolean).at(-1));
    const paste = value => evaluate(`(() => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', ${JSON.stringify(value)});
      return window.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }));
    })()`);
    const compose = (type, data = '') => evaluate(`window.dispatchEvent(new CompositionEvent(${JSON.stringify(type)}, {data:${JSON.stringify(data)}}))`);

    await text(`/app/${name}\n`);
    let g = await wait(last(/API key:$/u));
    assert.equal(g.alternate, 0);
    assert.match(g.text, /◆ Pi {2}· {2}ZerOS AI\n {2}model {2}测试模型\n {2}via {4}https:\/\/example\.invalid\/api/u);
    assert.match(g.text, /\[info\] probe\n\[error\] test error\n\[tool\] test tool\n\[usage\] test usage/u);
    assert.match(g.text, /stream:before!after中文\nstream:end!\ninvalid:�!\n\[answer\] ready\nAPI key:/u);
    await paste('test-ke');
    await key('z', 'KeyZ');
    await key('Backspace');
    await key('y', 'KeyY');
    // Give the guest time to draw any unintended plain or masked echo before Enter.
    await delay(150);
    assert.deepEqual((await grid()).lines, g.lines);
    g = await respond('secret submit', () => key('Enter'), x => x.text.includes('secret accepted') && last(/pi >$/u)(x));
    assert.doesNotMatch(g.text, /test-key/u);
    await key('ArrowUp');
    await key('Enter');
    await wait(/\[answer\] \{\}/u);

    await respond('ASCII a', () => key('a', 'KeyA'), last(/pi > a$/u));
    await respond('ASCII b', () => key('b', 'KeyB'), last(/pi > ab$/u));
    await key('ArrowLeft');
    await compose('compositionstart');
    await respond('IME preview', () => compose('compositionupdate', 'zhong'), last(/pi > azhongb$/u));
    await respond('IME commit', () => compose('compositionend', '中'), last(/pi > a中b$/u));
    await respond('wide Backspace', () => key('Backspace'), last(/pi > ab$/u));
    await respond('ASCII insert', () => key('x', 'KeyX'), last(/pi > axb$/u));
    await respond('Delete', () => key('Delete'), last(/pi > ax$/u));
    await respond('Home and insert', async () => { await key('Home'); await key('q', 'KeyQ'); }, last(/pi > qax$/u));
    await respond('End and insert', async () => { await key('End'); await key('z', 'KeyZ'); }, last(/pi > qaxz$/u));
    await respond('submit', () => key('Enter'), x => x.text.includes('[answer] {qaxz}') && last(/pi >$/u)(x));

    await respond('draft', () => text('草稿'), last(/pi > 草稿$/u));
    await respond('history up', () => key('ArrowUp'), last(/pi > qaxz$/u));
    await respond('history down', () => key('ArrowDown'), last(/pi > 草稿$/u));
    await respond('Ctrl+C', () => key('c', 'KeyC', 2), x => x.text.includes('pi > ^C\n[info] interrupted') && last(/pi >$/u)(x));

    await text('\x1b[200~cancelled paste');
    await delay(150);
    await respond('cancel paste', () => key('c', 'KeyC', 2), x => x.text.match(/\[info\] interrupted/gu)?.length === 2 && last(/pi >$/u)(x));
    await respond('drop paste remainder', () => text('\nshould-not-submit\n\x1b[201~survivor'), last(/pi > survivor$/u));
    g = await respond('submit after cancellation', () => key('Enter'), x => x.text.includes('[answer] {survivor}') && last(/pi >$/u)(x));
    assert.doesNotMatch(g.text, /should-not-submit/u);

    await respond('multiline paste', () => paste('甲\r\n乙\n丙'), last(/pi > 甲↵乙↵丙$/u));
    g = await respond('multiline submit', () => key('Enter'), x => x.text.includes('[answer] {甲\n乙\n丙}') && last(/pi >$/u)(x));
    assert.equal(g.alternate, 0);
    let long = 'x'.repeat(g.cols * 2) + '尾';
    await respond('long paste', () => paste(long), last(/pi > ‹x+尾$/u));
    await respond('long Home', () => key('Home'), last(/pi > x+›$/u));
    await respond('insert before long tail', () => text('首'), last(/pi > 首x+›$/u));
    long = '首' + long;
    g = await respond('long submit', () => key('Enter'), x => x.text.includes('尾}') && last(/pi >$/u)(x));
    assert.ok(g.text.replaceAll('\n', '').includes(`[answer] {${long}}`));

    // Evict the start of the reply from the live grid, then scroll back with a browser wheel event.
    const rows = Array.from({ length: g.rows + 5 }, (_, i) => `scroll-${i}`);
    await respond('scrolling paste', () => paste(rows.join('\n')), last(/scroll-\d+$/u));
    g = await respond('scrolling submit', () => key('Enter'), x => x.text.includes(`${rows.at(-1)}}`) && last(/pi >$/u)(x));
    assert.ok(!g.text.includes('[answer] {scroll-0'));
    const scrollView = () => evaluate(`(async () => {
      const url = performance.getEntriesByType('resource').find(e => e.name.includes('/Motherboard/Bootstrap/Motherboard.ts')).name;
      const page = (await import(url)).ZerOS.Hardware.Motherboard.Motherboard;
      const header = await page.ReadKernel(${g.base}, 48);
      const v = new DataView(header.buffer, header.byteOffset, header.byteLength);
      const scroll = ${g.base} + 1024 + Number(v.getBigUint64(16, true) * v.getBigUint64(40, true));
      const bytes = await page.ReadKernel(scroll + 576, 8);
      return Number(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0, true));
    })()`);
    const wheel = async (deltaY, want) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 100, y: 100, deltaX: 0, deltaY });
      const deadline = performance.now() + 2000;
      do {
        if (want(await scrollView())) return;
        await delay(15);
      } while (performance.now() < deadline);
      assert.fail(`scrollback did not respond to wheel delta ${deltaY}`);
    };
    assert.equal(await scrollView(), 0);
    await wheel(-1200, view => view > 0);
    await wheel(1200, view => view === 0);
    g = await respond('Ctrl+D', () => key('d', 'KeyD', 2), x => x.text.includes('[info] eof') && x.text.endsWith(initial.text.split('\n').at(-1)));
    assert.equal(g.status, 0, 'guest probe exit status (including shared input/output window checks)');
    await text(`/app/${name} --review\n`);
    const review = x => x.alternate > 0 && x.lines.at(-3).includes('[y/N]');
    const hasEnd = x => x.lines.slice(2,-5).map(line=>line.trimStart()).join('').includes('END-CHECK');
    g = await wait(x => review(x) && hasEnd(x));
    assert.ok(!g.text.includes('previous-command') && g.text.includes('PgUp  Review full command'));
    await respond('review start', () => key('PageUp'), x => review(x) && x.text.includes('BEGIN-CHECK'));
    await send('Emulation.setDeviceMetricsOverride',{width:800,height:480,deviceScaleFactor:1,mobile:false});
    await wait(x => x.cols < initial.cols && review(x) && hasEnd(x));
    await send('Emulation.clearDeviceMetricsOverride');
    await wait(x => x.cols === initial.cols && review(x) && hasEnd(x));
    g = await respond('review decline', () => text('n\n'), x => x.text.includes('safe-中文-response') && x.lines.at(-3).includes('/help'));
    assert.ok(g.text.includes('exit 3') && !/CHECK|previous-command|demo-output|demo-stderr/u.test(g.text));
    g = await respond('expand details', () => key('o','KeyO',2), x => x.text.includes('demo-output') && x.text.includes('demo-stderr'));
    assert.ok(g.text.includes('echo demo') && hasEnd(g));
    await respond('collapse details', () => key('o','KeyO',2), x => x.text.includes('Collapsed') && !x.text.includes('demo-output'));
    g = await respond('restore shell', () => key('d','KeyD',2), x => !x.alternate && x.foreground===x.owner && x.text.endsWith(initial.text.split('\n').at(-1)));
    assert.equal(g.status,0);
    console.log('Pi UI guest ring latency (ms):', timings);
  }, { isolatedPorts: true, software: true });
} finally {
  if (process.env.ZEROS_KEEP_PI_UI_TEST_ROOT === '1') console.log('Pi UI test root:', dev);
  else fs.rmSync(dev, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
