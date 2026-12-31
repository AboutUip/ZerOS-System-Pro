import assert from 'node:assert/strict';
import console from 'node:console';
import {performance} from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.ZEROS_DEV_ROOT = path.resolve(process.env.ZEROS_DEV_ROOT || path.join(here, '../dev'), 'activity');
const {stage, compile, compileProbe, testFlags, assertIsolated, withBrowser, work} = await import('./terminal-browser.mjs');
const flags = testFlags();
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['kernel', 'os/sh']);
}
assertIsolated();
const probe = compileProbe(path.join(here, 'fixtures/activity.obr'), 'activityprobe');
try {
  await withBrowser(async ({initial, send, evaluate, text, key, wait, grid, shot}) => {
    // Count saturated background pixels in the first row of actual scanout.
    const sample = async () => {
      const {data} = await send('Page.captureScreenshot', {format:'png', clip:{x:0,y:0,width:240,height:30,scale:1}});
      return evaluate(`(async () => {
        const png = Uint8Array.from(atob('${data}'), c => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([png], {type:'image/png'}));
        const ctx = new OffscreenCanvas(image.width, image.height).getContext('2d');
        ctx.drawImage(image, 0, 0);
        const p = ctx.getImageData(0, 0, image.width, image.height).data;
        image.close();
        const counts = [0,0,0];
        for (let i=0; i<p.length; i+=4) for (let c=0; c<3; c++) {
          if (p[i+c]>220 && p[i+(c+1)%3]<35 && p[i+(c+2)%3]<35) counts[c]++;
        }
        return counts;
      })()`);
    };
    const phase = marker => wait(g => {
      if (!g.alternate && g.text.endsWith('activityprobe\n'+initial.text)) assert.fail(`probe exited early: ${g.status}`);
      return g.alternate > 0 && g.lines[2] === marker && g.lines[0] === ' BBBBBBBBBBBBBBBB';
    });
    const steady = async expected => {
      const until = performance.now() + 650;
      do { assert.deepEqual(await sample(), expected); } while (performance.now() < until);
    };
    await text('activityprobe\n');
    await phase('A');
    await shot('activity-before');
    const before = await sample();
    assert.ok(before[2] > 500 && !before[0] && !before[1], `expected blue: ${before}`);
    await text('a');
    await phase('R');
    await shot('activity-running');
    const phases = [];
    const times = [];
    const until = performance.now() + 6000;
    while (phases.length < 7 && performance.now() < until) {
      const [red,green] = await sample();
      const color = red > 500 ? 'red' : green > 500 ? 'green' : null;
      if (color && phases.at(-1) !== color) {
        phases.push(color);
        times.push(performance.now());
      }
    }
    assert.equal(phases.length, 7, `blocked read: ${phases}`);
    const elapsed = Math.round(times.at(-1) - times[0]);
    assert.ok(elapsed > 600, `six 150ms transitions sampled in only ${elapsed}ms`);
    assert.equal((await grid()).lines[2], 'R');
    await text('s');
    await phase('S');
    await shot('activity-stopped');
    await steady(before);
    await text('i');
    await phase('I');
    await shot('activity-interrupt');
    assert.ok((await sample())[0] > 500);
    await key('c','KeyC',2);
    await phase('C');
    await shot('activity-interrupted');
    await steady(before);
    await text('w');
    await phase('W');
    await shot('activity-resizing');
    assert.ok((await sample())[0] > 500);
    await send('Emulation.setDeviceMetricsOverride',{width:800,height:480,deviceScaleFactor:1,mobile:false});
    const resized = await phase('D');
    assert.notEqual(resized.cols, initial.cols);
    await shot('activity-resized');
    await steady(before);
    await text('q');
    const restored = await wait(g => !g.alternate && g.text.endsWith('activityprobe\n'+initial.text));
    assert.equal(restored.status, 0);
    await shot('activity-restored');
    await steady([0,0,0]);
    console.log('PASS blocked read:', phases.join(' → '), `${elapsed}ms; stop, interrupt, resize and exit restored; screenshots:`, work);
  }, {isolatedPorts:true, software:true});
} finally { fs.rmSync(probe, {force:true}); }
