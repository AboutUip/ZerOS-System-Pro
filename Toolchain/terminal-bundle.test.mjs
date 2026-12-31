// Production smoke test. Avoid the dev server and all source-module imports in
// the browser. Use normal keyboard events and verify files from the isolated NAS.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { root, work, stage, testFlags, withBrowser, assertIsolated, configureConsoles } from './terminal-browser.mjs';

const flags = testFlags();
if (!flags.includes('--prepared')) stage();
assertIsolated();
configureConsoles(false);
const file = path.join(root,'temp/test/production.txt');
const copy = path.join(root,'temp/test/production-copy.txt');
for (const target of [file,copy]) fs.rmSync(target,{force:true});
await withBrowser(async ({initial,wait,text,key,shot}) => {
  await text(`vim -n -u NONE -c "call setline(1, 'ready')" -c w /temp/test/production.txt\n`);
  await wait(s=>s.Prompts > initial.Prompts || (fs.existsSync(file) && fs.readFileSync(file,'utf8')==='ready\n'),45000);
  assert.equal(fs.readFileSync(file,'utf8'),'ready\n');
  await key('A','KeyA',8);
  await text(' 中文');
  await key('7','Numpad7');
  await key('.','NumpadDecimal');
  await key('5','Numpad5');
  await key('Escape');
  await text(':wq');
  await key('Enter','NumpadEnter');
  const done = await wait(s=>s.Prompts > initial.Prompts,45000);
  assert.equal(done.Status,0);
  assert.equal(fs.readFileSync(file,'utf8'),'ready 中文7.5\n');
  await text('cat /temp/test/production.txt | tee /temp/test/production-copy.txt\n');
  const piped = await wait(s=>s.Prompts>done.Prompts,45000);
  assert.equal(piped.Status,0);
  assert.ok(fs.readFileSync(file).equals(fs.readFileSync(copy)));
  await shot('bundle');
  console.log('PASS production bundle: keyboard, keypad, Vim, UTF-8, pipeline, file verification and prompt status');
}, {boot:s=>s.Prompts>0,bundle:true,isolatedPorts:true});
fs.writeFileSync(path.join(work,'bundle.json'),JSON.stringify({saved:true,keypad:true,pipeline:true,guestFaults:0},null,2));
