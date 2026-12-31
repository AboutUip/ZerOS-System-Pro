import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import console from 'node:console';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';
import {paths} from './Build/Plan.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const p=paths(path.dirname(here));
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'zeros-waitq-test-'));
process.env.ZEROS_DEV_ROOT=tmp;
try {
  const {stage,root,withBrowser}=await import('./terminal-browser.mjs');
  stage();
  const sched=path.join(p.product,'Kernel/Sched');
  execFileSync(path.join(p.compiler,process.platform==='win32'?'obrc.exe':'obrc'),[
    path.join(here,'fixtures/waitq-events.obr'),path.join(sched,'swaitq.obr'),
    path.join(p.lib,'obr/proc/exit.obr'),'--legacy','-pie','-slot','0',
    '-I',p.lib,'-I',p.memory,'-I',p.board,'-I',sched,'-o',path.join(root,'app/eventcheck'),
  ],{stdio:'inherit',windowsHide:true});
  await withBrowser(async ({text,initial,wait})=>{
    await text('/app/eventcheck\n');
    const g=await wait(g=>g.text.endsWith('/app/eventcheck\n'+initial.text)&&g.foreground===g.owner);
    assert.equal(g.status,0);
    console.log('PASS 24 unique event queues across all six families, two expansions and matching wakeups');
  },{isolatedPorts:true,software:true});
} finally {
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:8});
}
