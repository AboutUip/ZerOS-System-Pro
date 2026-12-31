// Exercise Pi's real application, including credential scope, policy changes,
// scrollback and actual scanout while the guest is blocked on a delayed SSE.
import assert from 'node:assert/strict';
import console from 'node:console';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { seedVolumeMeta } from '../ZerOS-PRO/Hardware/Nas/Server/provision.mjs';
import { withGuestWire } from './guest-wire.mjs';
import { assertIsolated, compile, configureConsoles, root, stage, testFlags, withBrowser, work } from './terminal-browser.mjs';

const flags = testFlags(['--login','--settings-only']);
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) compile(['kernel','app/pi']);
}
assertIsolated();
assert.ok(fs.existsSync(path.join(root,'app/pi'))&&!fs.existsSync(path.join(root,'bin/pi')));
seedVolumeMeta(root);
const home = path.join(root,'home/root/.pi');
const config = path.join(home,'config.json');
const saved = path.join(home,'credentials.json');
const metadata = path.join(root,'.zeros-meta.json');
fs.mkdirSync(home, {recursive:true});
const setup = {base_url:'https://server.test/v1/chat/completions',model:'test-1',language:'zh',permission:'ask',expand_tools:false};
const seed = (cfg, mode=0o644, folderMode=0o755)=>{
  const meta=JSON.parse(fs.readFileSync(metadata,'utf8'));
  // Preserve previously allocated identities. A new entry gets its own inode
  // from the NAS server, never the inode of the parent directory.
  meta['/home/root/.pi']={...meta['/home/root/.pi'],uid:0,gid:0,mode:folderMode};
  meta['/home/root/.pi/config.json']={...meta['/home/root/.pi/config.json'],uid:0,gid:0,mode};
  fs.writeFileSync(metadata, JSON.stringify(meta));
  fs.writeFileSync(config, JSON.stringify(cfg));
};
seed(setup);
const token = 'local-' + randomBytes(16).toString('hex');
const calls = [];
const stats = {};
const event = (delta,finish_reason=null)=>'data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n\n';
const done = 'data: [DONE]\n\n';
// Leave the verified connection open across turns, as the public API does.
// pi-guest.test.mjs independently covers a peer closing after each response.
const sse = (...chunks)=>({contentType:'text/event-stream',connection:'keep-alive',end:false,chunks});
const say = content=>sse(event({content},'stop')+done);
const run = (id,command)=>sse(event({tool_calls:[{index:0,id,type:'function',function:{name:'terminal',arguments:JSON.stringify({command})}}]},'tool_calls')+done);
let failure,initialConnection;
function respond(req) {
  try {
    assert.equal(req.url,'/v1/chat/completions');
    assert.ok(req.tls && req.headers.authorization==='Bearer '+token, 'credential missing or mismatched');
    assert.ok(!req.bodyText.includes(token),'key in payload');
    const data=JSON.parse(req.bodyText);
    const last=data.messages.at(-1);
    if (last.content==='中文消息') initialConnection=req.connId;
    if (last.content==='stream') assert.equal(req.connId,initialConnection,'second message must reuse verified TLS');
    calls.push(last.role);
    if (last.role==='tool') {
      const output=JSON.parse(last.content);
      if (last.tool_call_id==='private') {
        assert.notEqual(output.exit_code,0); assert.equal(output.stdout,'');
        return say('private-blocked');
      }
      if (last.tool_call_id==='nested') {
        assert.equal(output.exit_code,0);assert.equal(output.stdout,'done-inner\ndone-outer\n');
        return say('all-reaped');
      }
      assert.equal(output.exit_code,0);
      assert.equal(output.stdout,'detail-result\n');
      return say('command-finished');
    }
    if (last.content==='inspect') return run('inspect','echo detail-result');
    if (last.content==='protected') return run('private','cat /home/root/.pi/credentials.json');
    if (last.content==='nested') return run('nested',`/os/sh -c "/os/sh -c 'cat /dev/null; echo done-inner'"; echo done-outer`);
    if (last.content==='pause-job') return run('pause-job','sleep 10');
    if (last.content==='deny') { assert.equal(data.tools,undefined); return say('chat-only'); }
    if (last.content==='deny-forced') { assert.equal(data.tools,undefined); return run('unwanted','echo DENIED > /tmp/should-not-exist'); }
    if (last.content==='expired') return {status:401,body:'private-provider-error'};
    if (last.content==='refuse') return run('refuse','echo DENIED > /tmp/should-not-exist');
    if (last.content==='preview') return sse(event({tool_calls:[{index:0,id:'preview',type:'function',function:{name:'terminal',arguments:JSON.stringify({action:'write',input:'check\u007f\u009b\u0003\n'})}}]},'tool_calls')+done);
    if (last.content==='slow') return sse(event({reasoning_content:'internal-only'}),{data:event({content:'late-answer'},'stop')+done,delayMs:8500});
    if (last.content==='scroll') return say(Array.from({length:30},(_,i)=>`history-row-${i}`).join('\n'));
    if (last.content==='stream') return sse(event({content:'first-visible'}),{data:event({content:'-last-visible'},'stop')+done,delayMs:600});
    if (last.content==='many') return sse(...Array.from({length:200},()=>event({content:'片'})),event({content:'-end'},'stop')+done);
    if (last.content==='中文消息') return say('你好，我是 Pi。');
    return say('reply-'+last.content);
  } catch (err) { failure=err; return {status:500,body:'invalid request'}; }
}

await withGuestWire(respond,async nicPort=>{
  const browser = async (test,login=false)=>{
    const shadow = path.join(root,'etc/shadow');
    const original = fs.readFileSync(shadow);
    const password = randomBytes(12).toString('hex');
    configureConsoles(login);
    if (login) {
      const salt=randomBytes(16);
      const hash=pbkdf2Sync(password,salt,256,32,'sha256');
      fs.writeFileSync(shadow,`root:$pbkdf2-sha256$v=1$i=256$s=${salt.toString('base64')}$h=${hash.toString('base64')}\n`);
    }
    try { await withBrowser(async controls=>{
    const {text,wait,initial,grid,shot,key,send,evaluate}=controls;
    const until = async (pred,ms=17000)=>wait(g=>{
      if (failure) throw failure;
      if (g.status===139) throw Error('Pi fault');
      if (g.text.includes(token) || g.text.includes(password) || g.text.includes('internal-only')) throw Error('private content echoed');
      return pred(g);
    },ms).catch(err=>{if (err.message.startsWith('timeout waiting')) throw Error('Timed out: '+pred);throw err;});
    let prompt=initial.text;
    if (login) {
      await text('root\n'); await until(g=>g.text.endsWith('Password:'));
      await text(password+'\n');
      const logged=await until(g=>/root@zeros:[^\n]*#$/u.test(g.text),60000);
      prompt=logged.lines.filter(Boolean).at(-1);
      console.log('PASS login via isolated temporary account');
    }
    const ready = g=>g.alternate>0 && g.lines.at(-3).includes('/help');
    const enter = async (input,pred,label,ms)=>{
      const t=performance.now();await text(input+'\n');
      const result=await until(pred,ms);
      if (label) { stats[label]=Math.round(performance.now()-t);console.log('PASS',label,stats[label],'ms'); }
      return result;
    };
    const leave=async()=>{const g=await enter('/exit',g=>!g.alternate && g.foreground===g.owner && g.text.endsWith(prompt));assert.equal(g.status,0);};
    const compose=(type,data='')=>evaluate(`window.dispatchEvent(new CompositionEvent(${JSON.stringify(type)}, {data:${JSON.stringify(data)}}))`);
    await test({text,until,enter,leave,ready,key,shot,grid,send,compose});
    },{boot:login?/zeros login:$/u:/[#$]$/u,software:true,isolatedPorts:true,nicPort,sensitive:true}); }
    finally { if (login) { fs.writeFileSync(shadow,original); configureConsoles(false); } }
  };

  if (!flags.includes('--settings-only')) await browser(async ({text,until,enter,leave,ready,key,shot,grid,send,compose})=>{
    await enter('pi',g=>ready(g)&&g.text.includes('逐次询问')&&g.text.includes('未设置密钥'),'start');
    await delay(280);await shot('pi-welcome');
    await text('ab');await until(g=>g.lines.at(-3).endsWith('ab'));
    await key('ArrowLeft');await compose('compositionstart');
    await compose('compositionupdate','zhong');await until(g=>g.lines.at(-3).endsWith('azhongb'));
    await compose('compositionend','中');await until(g=>g.lines.at(-3).endsWith('a中b'));
    await key('Backspace');await until(g=>g.lines.at(-3).endsWith('ab'));
    await key('c','KeyC',2);await until(g=>ready(g)&&g.text.includes('已取消'));
    await text('a'.repeat(1600)+'END');await until(g=>g.lines.at(-3).endsWith('END'));
    await key('Home');await until(g=>!g.lines.at(-3).includes('END'));
    await key('End');await until(g=>g.lines.at(-3).endsWith('END'));
    await key('c','KeyC',2);await until(ready);
    await enter('/clear',g=>ready(g)&&g.text.includes('今天想做什么'));
    console.log('PASS full screen IME preview, commit, wide backspace and long input');
    await enter('/key save',g=>g.lines.at(-3).includes('保存 API'));
    const before=(await grid()).lines;
    await compose('compositionstart');await compose('compositionupdate','private-preview');await delay(130);
    assert.ok(!(await grid()).text.includes('private-preview'));
    await compose('compositionend');
    await text(token);await delay(130);assert.ok(JSON.stringify((await grid()).lines)===JSON.stringify(before),'input must stay hidden');
    await enter('',g=>ready(g)&&g.text.includes('密钥已保存'),'save');
    assert.equal(calls.length,0,'save is offline');
    const meta=JSON.parse(fs.readFileSync(metadata,'utf8'));
    assert.equal(meta['/home/root/.pi'].mode,0o700);
    assert.equal(meta['/home/root/.pi/credentials.json'].mode,0o600);
    assert.equal(JSON.parse(fs.readFileSync(saved,'utf8')).length,1);
    assert.deepEqual(JSON.parse(fs.readFileSync(config,'utf8')),setup);
    await leave();
    await enter('pi',g=>ready(g)&&g.text.includes('密钥已保存'),'reload');
    await enter('中文消息',g=>ready(g)&&g.text.includes('你好，我是 Pi。'),'chat');
    await enter('stream',g=>!ready(g)&&g.text.includes('first-visible')&&g.text.includes('正在生成')&&!g.text.includes('-last-visible'),'firstText');
    await until(g=>ready(g)&&g.text.includes('first-visible-last-visible'));
    const frames=async count=>{
      const sampled=new Set();
      for(let i=0;i<count;i++) {
        const {data}=await send('Page.captureScreenshot',{format:'png',clip:{x:35,y:530,width:86,height:26,scale:1}});
        sampled.add(createHash('sha256').update(data).digest('hex'));await delay(96);
      }
      return sampled.size;
    };
    await enter('slow',g=>g.text.includes('正在思考'),'thinking');
    await delay(300);await shot('pi-thinking');
    stats.frames=await frames(7);
    assert.ok(stats.frames>=3,`animation frames: ${stats.frames}`);
    const cancel=performance.now();await key('c','KeyC',2);
    await until(g=>ready(g)&&g.text.includes('已取消')&&!g.text.includes('正在思考'),2000);
    stats.cancel=Math.round(performance.now()-cancel);
    console.log('PASS thinking animation frames',stats.frames,'cancel',stats.cancel,'ms');
    await enter('refuse',g=>g.text.includes('echo DENIED')&&g.lines.at(-3).includes('[y/N]'),'review');
    await enter('n',g=>ready(g)&&g.text.includes('已拒绝终端调用'));
    assert.ok(!fs.existsSync(path.join(root,'tmp/should-not-exist')));
    await enter('preview',g=>g.lines.at(-3).includes('[y/N]')&&g.text.includes('check\\u007f\\u009b\\u0003\\n'));
    await enter('n',g=>ready(g)&&!g.text.includes('check\\u007f'));
    await enter('/permission deny',g=>ready(g)&&g.lines[0].includes('工具关闭'));
    await enter('deny',g=>ready(g)&&g.text.includes('chat-only'),'deny');
    await enter('deny-forced',g=>ready(g)&&g.text.includes('工具调用无效或已禁用'));
    assert.ok(!fs.existsSync(path.join(root,'tmp/should-not-exist')));
    await enter('/lang en',g=>ready(g)&&g.lines[0].includes('TOOLS OFF')&&g.text.includes('Language: English'));
    await enter('scroll',g=>ready(g)&&g.text.includes('history-row-29'));
    await key('PageUp');await until(g=>g.text.includes('history-row-4'));
    await key('PageDown');await until(g=>g.text.includes('history-row-29'));
    await send('Input.dispatchMouseEvent',{type:'mouseWheel',x:160,y:220,deltaX:0,deltaY:-600});
    await until(g=>g.text.includes('Scroll  +')&&!g.text.includes('history-row-29'));
    await send('Emulation.setDeviceMetricsOverride',{width:800,height:480,deviceScaleFactor:1,mobile:false});
    await until(g=>g.cols<100&&ready(g)&&g.text.includes('history-row-29'));
    await send('Emulation.clearDeviceMetricsOverride');await until(g=>g.cols>=100&&ready(g));
    await enter('/clear',g=>ready(g)&&g.text.includes('What would')&&!g.text.includes('history-row-'));
    await delay(240);await shot('pi-english');
    await enter('/fullscreen off',g=>!g.alternate&&g.text.endsWith('pi >'));
    await enter('/fullscreen on',g=>ready(g)&&g.text.includes('What would'));
    await enter('/lang zh',g=>ready(g)&&g.text.includes('已切换为中文'));
    console.log('PASS navigation, resize, mode switch');
    await enter('/permission allow\ny',g=>g.lines.at(-3).includes('[y/N]'));
    await enter('n',g=>ready(g)&&g.text.includes('权限保持不变')&&g.lines[0].includes('工具关闭'));
    await enter('/permission allow',g=>g.lines.at(-3).includes('[y/N]')&&g.text.includes('可修改文件'));
    await delay(270); await shot('pi-permission');
    await enter('y',g=>ready(g)&&g.lines[0].includes('全部放行'),'allow');
    const collapsed=await enter('inspect',g=>ready(g)&&g.text.includes('command-finished'),'auto');
    assert.ok(!collapsed.text.includes('detail-result')&&collapsed.text.includes('退出码 0'));
    const expand=performance.now();await key('o','KeyO',2);
    await until(g=>g.text.includes('echo detail-result')&&g.text.includes('stdout')&&g.text.includes('已展开'));
    stats.expand=Math.round(performance.now()-expand);
    await delay(250);await shot('pi-details');
    await enter('/details off',g=>ready(g)&&!g.text.includes('detail-result')&&g.text.includes('已折叠'));
    await enter('protected',g=>ready(g)&&g.text.includes('private-blocked'),'isolation');
    await enter('nested',g=>ready(g)&&g.text.includes('all-reaped'),'nested');
    const bulk=await enter('many',g=>ready(g)&&g.text.includes('-end'),'stream200');
    assert.equal(bulk.text.match(/片/gu)?.length,200);
    await enter('pause-job',g=>g.lines.at(-5).includes('正在执行命令'));
    await delay(300);await shot('pi-running');stats.commandFrames=await frames(7);
    await until(g=>g.lines.at(-5).includes('正在执行命令'),500);
    console.log('Command animation frames',stats.commandFrames);
    assert.ok(stats.commandFrames>=2,'animation while waiting on a terminal command');
    const t=performance.now(); await key('c','KeyC',2);
    await until(g=>ready(g)&&g.text.includes('已取消')&&!g.text.includes('正在执行命令'),2000);
    stats.cancelCommand=Math.round(performance.now()-t);
    console.log('PASS terminal interrupt',stats.cancelCommand,'ms');
    await enter('/lang en',g=>ready(g)&&g.lines[0].includes('ALLOW ALL'));
    await enter('/animation off',g=>ready(g)&&g.text.includes('animation off'));
    await enter('slow',g=>g.text.includes('Thinking'));
    await delay(270);assert.equal(await frames(4),1,'no motion with animation off');
    await key('c','KeyC',2);await until(g=>ready(g)&&g.text.includes('Cancelled'),2000);
    await enter('/animation on',g=>ready(g)&&g.text.includes('animation on'));
    await enter('/endpoint https://other.test/chat/completions',g=>ready(g)&&g.lines[1].includes('No key'));
    await enter('/endpoint https://server.test/v1/chat/completions',g=>ready(g)&&g.lines[1].includes('Saved key')&&g.lines[0].includes('ASK FIRST'));
    await leave();
    await enter('pi --lang en --base-url https://server.test/v1',g=>ready(g)&&g.lines[1].includes('Saved key'));
    await enter('/key forget',g=>ready(g)&&g.text.includes('Key forgotten'));
    assert.deepEqual(JSON.parse(fs.readFileSync(saved,'utf8')),[]);
    await leave();
    await enter('pi --lang en',g=>ready(g)&&g.lines[1].includes('No key'));
    await leave();
    console.log('PASS review, folding, navigation, resize, language, switch modes, endpoint isolation and key removal');
  },flags.includes('--login'));
  const inline={...setup,language:'en',permission:'allow',api_key:token};
  seed(inline,0o600,0o700);
  await browser(async ({enter,ready,leave})=>{
    await enter('pi',g=>ready(g)&&g.text.includes('ALLOW ALL')&&g.lines[1].includes('Config key'));
    await enter('configured',g=>ready(g)&&g.text.includes('reply-configured'));
    const expired=await enter('expired',g=>ready(g)&&g.text.includes('HTTP 401')&&g.lines[1].includes('No key'));
    assert.ok(!expired.text.includes('private-provider-error'));
    await leave();
    await enter('pi --endpoint https://other.test/chat/completions',g=>ready(g)&&g.text.includes('ASK FIRST')&&g.lines[1].includes('No key'));
    await leave();
  });
  seed(inline,0o644,0o700);
  await browser(async ({enter})=>{
    await enter('pi',g=>!g.alternate&&g.status===2&&g.text.includes('chmod 600'));
  });
  const external=path.join(home,'service.key');
  fs.writeFileSync(external,token+'\n');
  seed({...setup,language:'en',api_key_file:'~/.pi/service.key'},0o600,0o700);
  const extraMeta=JSON.parse(fs.readFileSync(metadata,'utf8'));
  extraMeta['/home/root/.pi/service.key']={uid:0,gid:0,mode:0o600};
  fs.writeFileSync(metadata,JSON.stringify(extraMeta));
  await browser(async ({enter,ready,leave})=>{
    await enter('pi --no-animation --permission deny',g=>ready(g)&&g.lines[1].includes('Key file')&&g.lines[0].includes('TOOLS OFF'));
    await enter('/config',g=>ready(g)&&g.text.includes('animation off')&&g.text.includes('key file'));
    await enter('external',g=>ready(g)&&g.text.includes('reply-external'));
    await leave();
    await enter('pi --no-auth --permission allow --no-tools',g=>ready(g)&&g.lines[1].includes('No auth')&&g.lines[0].includes('TOOLS OFF'));
    await leave();
  });
  fs.rmSync(external);
  seed({...setup,permission:'allow'},0o644,0o700);
  await browser(async ({enter,ready,leave})=>{
    await enter('pi',g=>ready(g)&&g.lines[0].includes('逐次询问')&&g.text.includes('配置文件权限须为 600'));
    await leave();
  });
  seed({...setup,remember_key:true,language:'en'},0o600,0o700);
  await browser(async ({enter,ready,leave})=>{
    await enter('pi',g=>ready(g)&&g.lines[1].includes('No key'));
    await enter('/key',g=>g.lines.at(-3).includes('Save API key'));
    await enter(token,g=>ready(g)&&g.lines[1].includes('Saved key'));
    await leave();
    await enter('pi',g=>ready(g)&&g.lines[1].includes('Saved key'));
    await enter('/key forget',g=>ready(g)&&g.lines[1].includes('No key'));
    await leave();
  });
  seed(setup,0o644,0o700);
  if (!flags.includes('--settings-only')) fs.writeFileSync(path.join(work,'pi-fullscreen.json'),JSON.stringify(stats,null,2));
  console.log('PASS private config, unsafe modes rejected;',calls.length,'local requests');
});
