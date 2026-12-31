import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import console from 'node:console';
import {fileURLToPath} from 'node:url';
import {paths} from './Build/Plan.mjs';
import {seedVolumeMeta} from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const p = paths(path.dirname(here));
const dev = fs.mkdtempSync(path.join(os.tmpdir(),'pi-protection-'));
process.env.ZEROS_DEV_ROOT = dev;
try {
  const {stage,assertIsolated,root,compile,withBrowser,testFlags} = await import('./terminal-browser.mjs');
  const flags = testFlags(['--terminal']);
  stage();
  assertIsolated();
  const tools = path.join(p.product,'Resource/App/pi/Tools');
  execFileSync(path.join(p.compiler,process.platform==='win32'?'obrc.exe':'obrc'),[
    path.join(here,'fixtures/pi-protection.obr'),path.join(tools,'terminal.obr'),
    path.join(p.lib,'obr/proc/exit.obr'),'--legacy','-pie','-slot','0',
    '-I',p.lib,'-I',p.memory,'-I',p.board,'-I',tools,'-o',path.join(root,'app/filecheck')
  ],{stdio:'inherit',windowsHide:true});
  if (flags.includes('--prepared')) {
    const kernel = process.env.ZEROS_PROTECTION_KERNEL;
    assert.ok(kernel && fs.statSync(kernel).isFile(),'--prepared requires ZEROS_PROTECTION_KERNEL pointing to kernel/start');
    fs.copyFileSync(kernel,path.join(root,'kernel/start'));
  } else if (!flags.includes('--installed')) {
    compile(['kernel','os/sh','bin/cat',...(flags.includes('--terminal')?['bin/sleep']:[])]);
  }
  seedVolumeMeta(root);
  const metaPath = path.join(root,'.zeros-meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath,'utf8'));
  for (const home of ['/home/root','/home/guest']) {
    fs.mkdirSync(path.join(root,home,'.pi'),{recursive:true});
    meta[`${home}/.pi`] = {...meta[home],mode:0o700};
    for (const name of ['.pi/credentials.json','.pi/credentials.json.bak','.pi/config.json','settings.json','secret','replacement','pending']) {
      const key = `${home}/${name}`;
      meta[key] = {...meta[home],mode:0o600};
      fs.writeFileSync(path.join(root,key),name.endsWith('.bak')?'ordinary-ok\n':'PRIVATE-SAMPLE\n');
    }
  }
  fs.writeFileSync(metaPath,JSON.stringify(meta));
  fs.writeFileSync(path.join(root,'tmp/ordinary'),'ordinary-ok\n');
  await withBrowser(async ({text,wait,initial})=>{
    await text('/app/filecheck\n');
    const g = await wait(g=>(g.text.includes('PROTECTION_RESULT=') && g.foreground===initial.owner) || g.status===139,60000);
    const result = g.text.match(/PROTECTION_RESULT=(-?\d+)/u)?.[1];
    assert.equal(result,'0',`probe status ${result ?? g.status}`);
    assert.ok(!g.text.includes('PRIVATE-SAMPLE'));
    console.log('PASS managed file protection: root/guest, shell, PTY, rename, nested jobs, fork/exec, arena compaction; protected pipelines (ms):',
      [...g.text.matchAll(/PIPE_MS=(\d+)/gu)].map(m=>Number(m[1])));
  },{isolatedPorts:true,software:true,sensitive:true});
  if (flags.includes('--terminal')) {
    execFileSync(process.execPath,[path.join(here,'pi-terminal.test.mjs'),'--prepared'],{
      stdio:'inherit',windowsHide:true,env:{...process.env,ZEROS_TERMINAL_LOCK_OWNER:String(process.pid)}
    });
  }
} finally {
  fs.rmSync(dev,{recursive:true,force:true,maxRetries:8});
}
