// Test the installed ABI via Chromium, a disposable NAS, Rust ZNC2 and a
// deterministic Chat Completions provider. No Internet, API key or login needed.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { withGuestWire } from './guest-wire.mjs';
import { assertIsolated, compile, configureConsoles, root, stage, testFlags, withBrowser, work } from './terminal-browser.mjs';

const flags = testFlags(['--tls', '--tools', '--stress']);
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['kernel', 'os/sh', 'lib/netlib', 'app/pi']);
}
assertIsolated();
configureConsoles(false);
assert.ok(fs.existsSync(path.join(root, 'app/pi')));
assert.ok(!fs.existsSync(path.join(root, 'bin/pi')));
const secure = flags.includes('--tls');
const endpoint = secure ? 'https://server.test' : 'http://peer.test:8080';
const config = path.join(root, 'home/root/.pi');
fs.mkdirSync(config, { recursive: true });
fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({
  model: 'test-v1', base_url: endpoint + '/v1/', auth_header: secure ? 'X-API-Key' : '',
  headers: { 'X-Site': 'zeros' }, extra_body: { temperature: 0.25 }, stats: true,
  fullscreen: false, language: 'en', expand_tools: true,
}));
const requests = [];
const stats = {};
const event = (delta, finish_reason = null) => 'data: ' + JSON.stringify({choices:[{index:0, delta, finish_reason}]}) + '\r\n\r\n';
const end = 'data: [DONE]\r\n\r\n';
const sse = (...chunks) => ({ contentType: 'text/event-stream; charset=utf-8', chunks });
const message = content => ({contentType:'application/json',body:JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage:{total_tokens:27}})});
const call = (id, args, index = 0) => ({id, type:'function', index, function:{name:'terminal', arguments: JSON.stringify(args)}});
let failure;
function provider(req) {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers['content-type'], 'application/json');
    assert.equal(req.headers['x-site'], 'zeros');
    assert.equal(req.tls, secure);
    assert.equal(req.headers['x-api-key'], secure ? 'test-only' : undefined);
    const data = JSON.parse(req.bodyText);
    assert.equal(data.temperature, 0.25);
    assert.equal(data.messages[0].role, 'system');
    if (data.tools) { assert.deepEqual(data.tools.map(t => t.function.name), ['terminal']); }
    requests.push(data);
    const last = data.messages.at(-1);
    if (last.role === 'tool') {
      const output = JSON.parse(last.content);
      assert.equal(last.tool_call_id, data.messages.at(-2).tool_calls[0].id);
      if (last.tool_call_id === 'sample') {
        assert.equal(output.exit_code, 7);
        assert.match(output.stdout, /cat-result/);
        assert.match(output.stderr, /diagnostic/);
      }
      if (last.tool_call_id === 'shell') {
        assert.ok(output.session > 0);
        return sse(event({tool_calls:[call('typed',{action:'write',input:'cd /tmp; echo PTY-TEST-OK\n',timeout_ms:650})]},'tool_calls') + end);
      }
      if (last.tool_call_id === 'typed') {
        assert.equal(output.cwd,'/tmp');
        assert.match(output.stdout, /\nPTY-TEST-OK\r?\n/u);
        return sse(event({tool_calls:[call('stop',{action:'stop'})]},'tool_calls') + end);
      }
      if (last.tool_call_id === 'stop') assert.equal(output.session,0);
      return message('tool-pass-' + last.tool_call_id);
    }
    switch (last.content) {
      case 'hello 你好 "quote" \\': {
        const raw = Buffer.from(': keep-alive\r\n' + event({role:'assistant', content:'早上'}));
        const split = raw.indexOf('早') + 1;
        return sse(raw.subarray(0, split), raw.subarray(split), {data:event({content:'好！'},'stop') + end,delayMs:500});
      }
      case 'memory':
        assert.equal(data.messages.at(-2).content,'早上好！');
        assert.equal(data.messages.at(-3).content, 'hello 你好 "quote" \\');
        return message('multiturn-ok');
      case 'decline': return sse(event({tool_calls:[call('deny',{command:'echo NO > /tmp/pi-denied'})]},'tool_calls') + end);
      case 'invalid': return sse(event({tool_calls:[call('bad',{command:'echo NO > /tmp/pi-denied',unknown:true})]},'tool_calls') + end);
      case 'partial': return sse(event({tool_calls:[call('partial',{command:'echo NO > /tmp/pi-denied'})]},'tool_calls'));
      case 'duplicate': return sse(event({tool_calls:[call('x',{command:'echo NO > /tmp/pi-denied'}),call('x',{command:'echo NO'},1)]},'tool_calls') + end);
      case 'wrong-tool': return sse(event({tool_calls:[{...call('x',{command:'echo NO'}),function:{name:'other',arguments:'{}'}}]},'tool_calls') + end);
      case 'complex': return {contentType:'application/json',body:JSON.stringify({choices:[{message:{content:'never display'},finish_reason:'stop'}],unknown:Array(2000).fill(0)})};
      case 'error': return {status:429,body:'do not echo server body'};
      case 'pause': return sse(event({content:'please-wait'}),{data:event({content:'late'},'stop')+end,delayMs:12000});
      case 'run': return sse(event({tool_calls:[{...call('sample',{}),function:{name:'terminal',arguments:'{"comm'}}]}),
        event({tool_calls:[{index:0,function:{arguments:'and":"echo cat-result | cat; echo diagnostic >&2; exit 7"}'}}]},'tool_calls')+end);
      case 'pty': return sse(event({tool_calls:[call('shell',{action:'start',command:'/os/sh -i',timeout_ms:500})]},'tool_calls') + end);
      case 'no-tool': assert.equal(data.tools,undefined); return message('plain-ok');
      case 'plain': assert.equal(data.stream,false); return message('Unicode 中文 😁');
      case 'many': return sse(...Array.from({length:200},()=>event({content:'流'})),event({content:'末尾'},'stop')+end);
      default: return message('ready-' + last.content);
    }
  } catch (e) { failure = e; return {status:500}; }
}

await withGuestWire(provider, async port => {
  await withBrowser(async ({text, wait, grid, key, shot, initial, evaluate}) => {
    const prompt = g => g.text.endsWith('pi >');
    const send = async (input, expected, ms = 12000) => {
      const start = performance.now();
      await text(input + '\n');
      const value = await wait(g => {
        if (g.status === 139) return true;
        if (failure) throw failure;
        if (!prompt(g)) return false;
        if (!g.text.includes(`pi > ${input}\n`)) return false;
        const response = g.text.split(`pi > ${input}\n`).at(-1);
        if (response.includes('[error]') && !response.includes(expected)) throw new Error('Unexpected Pi error: ' + response.slice(-150));
        return response.includes(expected);
      }, ms);
      if (value.status === 139) {
        const details = await evaluate(`(async()=>{const url=performance.getEntriesByType('resource').find(e=>e.name.includes('/Motherboard/Bootstrap/Motherboard.ts')).name;const fault=(await import(url)).ZerOS.Hardware.Motherboard.Motherboard.LastFault();return [fault?.Text, fault?.Op, fault?.Index, fault?.GuestStack?.slice(0,5)]})()`);
        throw new Error('Pi exited unexpectedly: ' + JSON.stringify(details));
      }
      const time = Math.round(performance.now() - start);
      stats[input] = time;
      console.log('PASS', input, time, 'ms');
      return value;
    };
    const started = performance.now();
    await text('pi\n');
    const screen = await wait(prompt,10000);
    stats.cold = Math.round(performance.now() - started);
    console.log('Pi launch', stats.cold, 'ms');
    assert.ok(screen.text.includes('test-v1') && screen.text.includes(endpoint + '/v1/chat/completions'), 'config and custom base path');
    if (secure) {
      await text('/key\n'); await wait(/API key:$/);
      await text('test-only\n');
      assert.ok(!(await wait(prompt)).text.includes('test-only'));
    }
    const start = performance.now();
    await text('hello 你好 "quote" \\\n');
    await wait(g=>{
      if (failure) throw failure;
      return g.text.includes('AI > 早上') && !g.text.includes('早上好！');
    }, 45000);
    stats.firstText = Math.round(performance.now() - start);
    const first = await wait(g=>g.text.includes('AI > 早上好！') && prompt(g));
    console.log('PASS split UTF-8, early SSE', stats.firstText, 'ms', first.lines.find(x=>x.includes('[usage]')));
    await send('memory','multiturn-ok',45000);
    if (!secure || flags.includes('--tools')) {
      await text('decline\ny\n'); // typeahead cannot give consent
      await wait(/\[y\/N\]$/, 45000);
      await text('n\n');
      await wait(g=>g.text.includes('request declined') && prompt(g));
      await send('partial','Incomplete tool request',45000);
      await send('duplicate','Duplicate tool call ID',45000);
      await send('wrong-tool','Unknown tool',45000);
      await send('invalid','Invalid terminal arguments',45000);
      await send('complex','Invalid JSON response',45000);
      assert.ok(!fs.existsSync(path.join(root,'tmp/pi-denied')));
      await send('error','HTTP 429',45000);
      assert.ok(!(await grid()).text.includes('do not echo'));
      await text('pause\n');
      await wait(g=>g.text.endsWith('please-wait'),45000);
      const interrupted = performance.now();
      await key('c','KeyC',2);
      await wait(g=>g.text.includes('Cancelled')&&prompt(g),2000);
      stats.interrupt = Math.round(performance.now() - interrupted);
      console.log('PASS cancel',stats.interrupt,'ms');
    }
    if (flags.includes('--tools')) {
      await text('run\n');
      const tool = await wait(/\[y\/N\]$/,45000);
      assert.ok(tool.text.includes('[info] Receiving tool request...'));
      assert.ok(tool.text.includes('echo cat-result | cat;'));
      const t = performance.now();
      await text('y\n');
      await wait(g=>{
        if (failure) throw failure;
        return g.text.includes('exit 7 |');
      },12000);
      stats.tool = Math.round(performance.now() - t);
      await wait(g=>{ if (failure) throw failure; return g.text.includes('tool-pass-sample') && prompt(g); },45000);
      console.log('PASS terminal tool, exit and feedback',stats.tool,'ms');
      await shot('pi-terminal');
      await text('pty\n');
      for (const op of ['start','write','stop']) {
        await wait(g=>{
          if (failure) throw failure;
          const recent = g.text.split('[tool] ').at(-1);
          return recent.startsWith(op+' ') && g.text.endsWith('[y/N]');
        },20000);
        await text('y\n');
      }
      await wait(g=>{ if (failure) throw failure; return g.text.includes('tool-pass-stop') && prompt(g); },20000);
      await shot('pi-pty');
      console.log('PASS interactive PTY across three tool calls');
    }
    if (flags.includes('--stress')) {
      const bulk = await send('many','末尾',60000);
      assert.equal(bulk.text.match(/流/gu)?.length, 200);
      for (let i=0;i<20;++i) await send(`turn${i}`,`ready-turn${i}`);
    }
    await send('/stream off','stream off');
    await send('plain','Unicode 中文 😁',45000);
    await send('/tools off','tools off');
    await send('no-tool','plain-ok',45000);
    await send('/clear','Conversation cleared');
    await send('/config','0 turns |');
    await send('/model alternative','alternative');
    await send('/endpoint https://new.test/api','new.test/api');
    if (secure) assert.ok((await grid()).text.includes('key unset |'));
    assert.equal(requests.at(-1).messages.length,2);
    assert.ok(requests.every(r=>r.model==='test-v1'));
    await text('/exit\n');
    const finish = await wait(g=>g.foreground===g.owner && g.text.endsWith(initial.text));
    assert.equal(finish.status,0);
    assert.ok(!finish.text.includes('test-only'));
    for (const args of ['--timeout 0','--endpoint http://peer.test/v1/chat/completions','--config /tmp/missing.json']) {
      await text('pi '+args+'\n');
      const rejected = await wait(g=>g.text.includes('pi '+args+'\n') && g.text.endsWith(initial.text));
      assert.equal(rejected.status,2);
    }
    fs.writeFileSync(path.join(work,'pi-guest.json'),JSON.stringify(stats,null,2));
    console.log('PASS /app/pi',requests.length,'POSTs, shell restored');
  }, {software:true,isolatedPorts:true,nicPort:port});
});
