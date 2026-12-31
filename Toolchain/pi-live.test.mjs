// Explicitly opt in to paid DeepSeek requests. Only the isolated guest connects
// to the provider. The host driver supplies keystrokes and checks screen state.
import assert from 'node:assert/strict';
import console from 'node:console';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { seedCaBundle, seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';
import { paths } from './Build/Plan.mjs';
import { assertIsolated, compile, configureConsoles, root, stage, testFlags, withBrowser, work } from './terminal-browser.mjs';

const flags = testFlags(['--live','--login','--simple','--profile','--interrupt']);
assert.ok(flags.includes('--live'), 'Opt in with --live to use the paid DeepSeek API');
const installed = paths(path.dirname(path.dirname(fileURLToPath(import.meta.url)))).root;
const login = flags.includes('--login');
const apiKey = process.env.DEEPSEEK_API_KEY;
const password = process.env.ZEROS_TEST_PASSWORD;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.ZEROS_TEST_PASSWORD;
assert.ok(apiKey && /^[!-~]{8,4096}$/u.test(apiKey), 'Provide DEEPSEEK_API_KEY privately');
assert.ok(!login || (password && !/[\r\n]/u.test(password)), 'Provide ZEROS_TEST_PASSWORD privately');
if (!flags.includes('--prepared')) {
  stage({ login });
  if (!flags.includes('--installed')) compile(['kernel','os/sh','app/pi','lib/netlib']);
}
assertIsolated();
configureConsoles(login);
seedCaBundle(root);
seedVolumeMeta(root);
const shadow = path.join(root,'etc/shadow');
const original = fs.readFileSync(shadow);
const marker = 'PITEST' + randomBytes(4).toString('hex');
const sample = path.join(root, 'tmp/pi-sample');
assert.ok(!fs.existsSync(sample), 'Refusing to overwrite an existing test file');
const metrics = {};
const started = () => performance.now();
const elapsed = t => Math.round(started() - t);
let phase = 'boot';
try {
  assert.ok(!fs.existsSync(path.join(root,'home/root/.pi')), 'Use a fresh isolated home for live testing');
  if (flags.includes('--installed')) fs.copyFileSync(path.join(installed,'etc/profile'),path.join(root,'etc/profile'));
  if (login) {
    const record = fs.readFileSync(path.join(installed,'etc/shadow'),'utf8').split(/\r?\n/u).find(entry => entry.startsWith('root:'));
    assert.ok(record, 'No installed root account');
    fs.writeFileSync(shadow,record + '\n');
  }
  fs.writeFileSync(sample,marker+'\n',{flag:'wx'});
  await withBrowser(async ({initial,text,wait,grid,key}) => {
    const safe = g => {
      if (g.text.includes(apiKey) || (password && g.text.includes(password))) throw new Error('Unexpected input echo');
      if (g.status === 139) { phase += ': guest application fault'; throw new Error('Guest application fault'); }
      return g;
    };
    const until = (test, ms=30000) => wait(g=>test(safe(g)),ms);
    const prompt = g => g.text.endsWith('pi >');
    const reply = async (name,input,expected) => {
      phase = name;
      await text(input);
      await until(g=>g.text.endsWith(input.slice(-40)));
      const t = started();
      await key('Enter');
      const section = g => {
        const label = input.slice(-40) + '\n';
        const at = g.text.lastIndexOf(label);
        return at < 0 ? '' : g.text.slice(at + label.length);
      };
      const response = await until(g=> {
        const last = section(g);
        if (last.includes('[error]')) {
          const code=last.match(/\[error\] (?:Network error -?\d+|HTTP \d+|TLS certificate rejected|Invalid JSON response|Empty or interrupted response|Invalid terminal arguments|Incomplete tool request|Network timeout|DHCP timeout|Network initialization timeout|Unknown tool|Invalid or disabled tool request|Invalid tool list|Unexpected completion|Missing assistant message|Unexpected data|Provider returned an error|Unknown command)/u);
          if (code) console.error('Pi:',code[0]);
          throw new Error('Provider or transport error');
        }
        return last.includes('AI > ') || (name==='tool' && last.includes('[info] Receiving tool request...')) || g.text.endsWith('[y/N]');
      },150000);
      metrics[name+'FirstMs'] = elapsed(t);
      if (name === 'tool') {
        phase = 'validate terminal request';
        const preview = await until(g=>g.text.endsWith('[y/N]'),60000);
        metrics.approvalMs=elapsed(t);
        const rows = preview.text.split('\n');
        assert.ok(/^\[tool\] run {2}\d+ ms {2}"cat \/tmp\/pi-sample"$/u.test(rows.at(-2)) &&
          rows.at(-1) === 'Run in ZerOS and send output to model? [y/N]', 'Unexpected tool request; declined');
        const run = started();
        await text('y\n');
        await until(g=>g.text.includes(marker) && g.text.includes('exit 0 |'),20000);
        metrics.shellMs = elapsed(run);
        phase = 'tool follow-up';
      } else { assert.ok(!response.text.endsWith('[y/N]'), 'Unexpected tool request'); }
      const result = await until(g=>prompt(g)&&section(g).includes('AI > '),150000);
      const answer = section(result).split('AI > ').at(-1);
      assert.ok(answer.includes(expected),'Unexpected response');
      metrics[name+'TotalMs'] = elapsed(t);
      const usage = [...section(result).matchAll(/prepare (\d+) ms \| headers (\d+) ms(?: \| first text (\d+) ms)? \| total (\d+) ms/gu)];
      metrics[name+'Timings'] = usage.map(m=>({prepare:+m[1],headers:+m[2],first:m[3]?+m[3]:null,total:+m[4],reused:section(result).slice(m.index).split('\n')[0].endsWith('reused')}));
      console.log('PASS DeepSeek',name,metrics[name+'FirstMs'],'ms to first output,',metrics[name+'TotalMs'],'ms total',metrics[name+'Timings']);
    };
    if (login) {
      phase = 'login';
      await text('root\n');
      await until(g=>g.text.endsWith('Password:'));
      await text(password+'\n');
      await until(g=>/root@zeros:[^\n]*#$/u.test(g.text),60000);
      console.log('PASS isolated root login');
    }
    const shell = (await grid()).text.split('\n').at(-1);
    if (!login) assert.equal(shell, initial.text.split('\n').at(-1));
    phase = 'launch';
    const launch = started();
    await text('pi --inline --lang en --stats --expand-tools\n');
    const banner = await until(prompt);
    metrics.coldMs = elapsed(launch);
    assert.ok(banner.text.includes('https://api.deepseek.com/chat/completions') && banner.text.includes('deepseek-flash'));
    await text('/key\n');
    await until(g=>g.text.endsWith('API key:'));
    phase = 'key input';
    const entered = started();
    await text(apiKey+'\n');
    const ready = await until(g=>g.text.includes('Key set for this endpoint')&&prompt(g));
    metrics.keyMs = elapsed(entered);
    metrics.networkMs = Number(ready.text.match(/Network ready in (\d+) ms/u)?.[1] ?? -1);
    const handshake = ready.text.match(/TLS ready in (\d+) ms/u);
    metrics.tlsMs = handshake ? Number(handshake[1]) : null;
    console.log('Network setup',metrics.networkMs,'ms, verified TLS',handshake ? `${metrics.tlsMs} ms` : 'on request',', key submission to prompt',metrics.keyMs,'ms');
    await reply('cold','Reply only with the word ZEROS. Remember the number 713.','ZEROS');
    await reply('warm','Reply only with the number I asked you to remember.','713');
    if (!flags.includes('--simple')) {
      await reply('tool','Use terminal to run exactly: cat /tmp/pi-sample . Return its stdout only.',marker);
      await text('/stream off\n');
      await until(g=>g.text.includes('stream off |') && prompt(g));
      await reply('json','用中文只回答：你好','你好');
    }
    if (flags.includes('--profile')) {
      if (!flags.includes('--simple')) {
        await text('/stream on\n');
        await until(g=>g.text.includes('stream on |') && prompt(g));
      }
      for (let n=1;n<=5;n++) await reply('sample'+n,`Reply with the number ${n} only.`,String(n));
    }
    if (flags.includes('--interrupt')) {
      phase='interrupt';
      await text('/stream on\n');
      await until(g=>g.text.includes('stream on |') && prompt(g));
      await text('Count from 1 to 60 separated by commas.\n');
      await until(g=>g.text.includes('60 separated by commas.\n') && g.text.split('60 separated by commas.\n').at(-1).includes('AI > ') && !prompt(g),60000);
      const t = started();
      await key('c','KeyC',2);
      await until(g=>g.text.includes('Cancelled') && prompt(g),2000);
      metrics.interruptMs=elapsed(t);
      console.log('PASS live cancellation',metrics.interruptMs,'ms');
    }
    phase = 'exit';
    await text('/exit\n');
    await until(g=>g.text.endsWith(shell)&&g.foreground===g.owner);
    const warm = started();
    await text('pi --inline --lang en\n');
    await until(prompt);
    metrics.warmMs = elapsed(warm);
    await text('/config\n');
    await until(g=>g.text.includes('key unset |') && prompt(g));
    await text('/exit\n');
    await until(g=>g.text.endsWith(shell)&&g.foreground===g.owner);
    console.log('PASS key forgotten, shell restored; cold and warm launch (ms)',metrics.coldMs,metrics.warmMs);
  }, {boot:login?/zeros login:$/u:/[#$]$/u, software:true, isolatedPorts:true, sensitive:true});
  fs.writeFileSync(path.join(work,'pi-live.json'),JSON.stringify(metrics,null,2));
} catch {
  throw new Error(`Live test failed at ${phase}. No screen or request content captured.`);
} finally {
  fs.writeFileSync(shadow,original);
  fs.rmSync(sample,{force:true});
}
