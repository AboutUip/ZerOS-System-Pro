import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import console from 'node:console';
import {performance} from 'node:perf_hooks';
import {fileURLToPath, URL} from 'node:url';
import {guestTargets,paths} from './Build/Plan.mjs';
import {seedVolumeMeta} from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';

const repo = fileURLToPath(new URL('../',import.meta.url));
const p = paths(repo);
const dev = fs.mkdtempSync(path.join(os.tmpdir(),'pi-keystore-'));
process.env.ZEROS_DEV_ROOT = dev;
try {
  const {stage,assertIsolated,root,withBrowser} = await import('./terminal-browser.mjs');
  stage();
  assertIsolated();
  const pi = guestTargets(repo).find(t=>t.id==='app/pi');
  execFileSync(path.join(p.compiler,process.platform==='win32'?'obrc.exe':'obrc'),[
    path.join(repo,'Toolchain/fixtures/pi-keystore.obr'),path.join(p.product,'Resource/App/pi/Core/keystore.obr'),
    path.join(p.lib,'obr/proc/proc.obr'),'--legacy',...pi.flags,'-o',path.join(root,'app/ksprobe')
  ],{stdio:'inherit',windowsHide:true});
  fs.mkdirSync(path.join(root,'home/guest'),{recursive:true});
  seedVolumeMeta(root);
  const metaPath = path.join(root,'.zeros-meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath,'utf8'));
  const users = ['/home/root','/home/guest'];
  for (const home of users) {
    for (const file of ['single','multi']) {
      const key = `${home}/${file}`;
      meta[key] = {...meta[home],mode:0o600};
      fs.writeFileSync(path.join(root,key),file==='single'?'mock-C\r\n':'mock-C\nmock-D');
    }
  }
  fs.writeFileSync(metaPath,JSON.stringify(meta));
  await withBrowser(async ({text,wait})=>{
    const start = performance.now();
    await text('/app/ksprobe\n');
    const g = await wait(g=>g.text.includes('KS-result=') || g.status===139,30000);
    const result = g.text.match(/KS-result=(-?\d+)/u)?.[1];
    assert.equal(result,'0',`probe status ${result ?? g.status}`);
    assert.ok(!g.text.includes('mock-'));
    console.log('PASS root + guest keystore',Math.round(performance.now()-start),'ms; save/load ms:',g.text.match(/KS-ms=\d+\/\d+/gu));
  },{isolatedPorts:true,software:true,sensitive:true});
  const after = JSON.parse(fs.readFileSync(metaPath,'utf8'));
  for (const home of users) {
    const dir = `${home}/.pi`;
    const file = `${dir}/credentials.json`;
    assert.equal(after[dir].mode,0o700);
    assert.equal(after[file].mode,0o600);
    for (const key of [dir,file]) assert.equal(after[key].uid,meta[home].uid);
    assert.deepEqual(fs.readdirSync(path.join(root,dir)),['credentials.json']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root,file),'utf8')).length,home===users[0]?8:1);
  }
} finally {
  fs.rmSync(dev,{recursive:true,force:true,maxRetries:8});
}
