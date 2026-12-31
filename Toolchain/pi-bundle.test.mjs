// Production smoke: verify the real bundled worker and loaded app, including
// terminal actions, with an isolated provider and a fresh guest filesystem.
import assert from 'node:assert/strict';
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withGuestWire } from './guest-wire.mjs';
import { assertIsolated, configureConsoles, root, stage, testFlags, withBrowser } from './terminal-browser.mjs';

const flags = testFlags();
if (!flags.includes('--prepared')) stage();
assertIsolated();
configureConsoles(false);
assert.ok(fs.existsSync(path.join(root,'app/pi')) && !fs.existsSync(path.join(root,'bin/pi')));
const response = body=>({contentType:'application/json', body:JSON.stringify({choices:[body]})});
const requests = [];
const mock = request=>{
  const message = JSON.parse(request.bodyText).messages.at(-1);
  requests.push(message);
  if (message.role === 'tool') return response({message:{content:'Production verified'},finish_reason:'stop'});
  return response({message:{content:null, tool_calls:[{id:'sample',type:'function',function:{name:'terminal',arguments:'{"command":"echo bundle-result"}'}}]},finish_reason:'tool_calls'});
};
await withGuestWire(mock, async nicPort=>{
  await withBrowser(async ({wait,initial,text,key,shot})=>{
    await text('pi --version > /tmp/pi-version\n');
    const version=await wait(s=>s.Prompts>initial.Prompts);
    assert.equal(version.Status,0);
    assert.match(fs.readFileSync(path.join(root,'tmp/pi-version'),'utf8'),/Pi 2\.0 .*Chat Completions/u);
    await text('pi --base-url https://server.test/v1 --model local --lang en --no-auth --no-stream\n');
    await delay(1600);
    await text('run\n');
    await wait(s=>requests.length===1 || s.Prompts>version.Prompts,30000);
    assert.equal(requests[0]?.content,'run');
    await delay(900);
    await text('y\n');
    await wait(s=>requests.length===2 || s.Prompts>version.Prompts,15000);
    assert.equal(requests[1]?.tool_call_id,'sample');
    const result=JSON.parse(requests[1].content);
    assert.equal(result.exit_code,0);
    assert.equal(result.stdout,'bundle-result\n');
    await delay(600);
    await shot('pi-bundle');
    await key('d','KeyD',2);
    assert.equal((await wait(s=>s.Prompts>version.Prompts)).Status,0);
    console.log('PASS isolated production bundle, Pi, verified TLS, approval, terminal output and shell restoration');
  },{boot:s=>s.Prompts>0,bundle:true,isolatedPorts:true,software:true,nicPort});
});
