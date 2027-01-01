// Production smoke test. Avoid the dev server and all source-module imports in
// the browser. Use normal keyboard events and verify files from the isolated NAS.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { root, work, stage, testFlags, withBrowser, assertIsolated, configureConsoles } from './terminal-browser.mjs';
import { waitForBundleShell } from './terminal-browser-observe.mjs';

const flags = testFlags();
if (!flags.includes('--prepared')) stage();
assertIsolated();
configureConsoles(false);
const file = path.join(root,'temp/test/production.txt');
const copy = path.join(root,'temp/test/production-copy.txt');
const status = path.join(root,'tmp/production-status');
for (const target of [file,copy,status]) fs.rmSync(target,{force:true});
await withBrowser(async ({wait,text,key,shot,frame,waitFrameChange}) => {
  const contents = (target, expected) => fs.existsSync(target) && fs.readFileSync(target).equals(Buffer.from(expected));
  await waitForBundleShell(root, {key,text});
  const shell = await frame();
  await text(`vim -n -u NONE -c "call setline(1, 'ready')" -c w /temp/test/production.txt; echo "vim:$?" > /tmp/production-status\n`);
  await wait(() => contents(file, 'ready\n'), 45000);
  const vim = await waitFrameChange(shell);
  await key('A','KeyA',8);
  await text(' 中文');
  await key('NumLock');
  await key('7','Numpad7');
  await key('.','NumpadDecimal');
  await key('5','Numpad5');
  await key('Escape');
  await text(':wq');
  await key('Enter','NumpadEnter');
  // The published file can precede Vim's exit and the Shell's PTY handoff.
  // Collect the actual status in the launching shell, before sending more input.
  await wait(() => contents(file, 'ready 中文7.5\n') && contents(status, 'vim:0\n'), 45000);
  const restored = await waitFrameChange(vim);
  await text('cat /temp/test/production.txt | tee /temp/test/production-copy.txt; echo "pipeline:$?" >> /tmp/production-status\n');
  await wait(() => contents(copy, 'ready 中文7.5\n') && contents(status, 'vim:0\npipeline:0\n'),45000);
  assert.ok(fs.readFileSync(file).equals(fs.readFileSync(copy)));
  await waitFrameChange(restored);
  await shot('bundle');
  console.log('PASS production bundle: keyboard, keypad, Vim, UTF-8, pipeline, command results and composited frames');
}, {bundle:true,isolatedPorts:true});
fs.writeFileSync(path.join(work,'bundle.json'),JSON.stringify({saved:true,keypad:true,pipeline:true,guestFaults:0},null,2));
