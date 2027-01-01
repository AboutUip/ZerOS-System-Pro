// The grid cannot detect alpha accumulation. Sample the actual composited
// pixels of the first row, excluding Vim's changing status and message rows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {assertIsolated, compile, configureConsoles, root, stage, testFlags, withBrowser, work} from './terminal-browser.mjs';
import {buildTerminalImages} from './terminal-verify.mjs';

const flags = testFlags(['--software']);
const software = flags.includes('--software');
if (!flags.includes('--prepared')) {
  stage();
  if (!flags.includes('--installed')) buildTerminalImages(compile);
}
assertIsolated();
configureConsoles(false);
const dir = path.join(root,'temp/test');
fs.mkdirSync(dir,{recursive:true});
const file = path.join(dir,'caret.txt');
const original = 'Notebook中gyp 123\nsecond\n';
fs.writeFileSync(file, original);
for (const mode of ['12l','12h','25l','25h']) fs.writeFileSync(path.join(dir,`cursor-${mode}`),`\x1b[?${mode}`);
const report = {softwareRequested: software};

function difference(a,b) {
  assert.equal(a.length,b.length);
  let changed = 0;
  for (let i=0;i<a.length;i+=4) if (a.readUInt32LE(i)!==b.readUInt32LE(i)) changed++;
  return changed;
}

await withBrowser(async ({initial,grid,wait,send,evaluate,key,text,shot})=>{
  const prompt = initial.text;
  const frame = async () => {
    const png = await send('Page.captureScreenshot',{format:'png',clip:{x:0,y:0,width:320,height:32,scale:1}});
    const rgba = await evaluate(`(async()=>{
      const bytes = Uint8Array.from(atob('${png.data}'), c=>c.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes],{type:'image/png'}));
      const ctx = new OffscreenCanvas(image.width,image.height).getContext('2d');
      ctx.drawImage(image,0,0); image.close();
      return btoa(String.fromCharCode(...ctx.getImageData(0,0,320,32).data));
    })()`);
    return Buffer.from(rgba,'base64');
  };
  const steady = async (expected,ms) => {
    const until = performance.now()+ms;
    do { assert.equal(difference(expected,await frame()),0,'stationary cursor changed pixels'); }
    while (performance.now()<until);
  };
  const blink = async (label,cycles) => {
    const before = (await grid()).text;
    const first = await frame();
    let second;
    let phase = 0;
    const until = performance.now()+9000;
    while (phase < 2*cycles && performance.now()<until) {
      const next = await frame();
      if (!next.equals(first) && !second) second = next;
      if (!next.equals(first)) assert.ok(next.equals(second),`${label}: glyph changed across blink cycles`);
      if (next.equals(first) !== (phase%2===0)) phase++;
    }
    assert.equal(phase, 2*cycles,`${label}: no complete blink`);
    assert.equal((await grid()).text,before,`${label}: cursor changed the character grid`);
    const pixels = difference(first,second);
    assert.ok(pixels>0 && pixels<400,`${label}: unexpected blink area ${pixels}`);
    console.log('PASS',label,cycles,'cycles, changed pixels:',pixels);
    return {first,second,pixels};
  };
  const command = async cmd => {
    const before = (await grid()).text;
    await text(cmd+'\n');
    await wait(g=>g.text!==before && g.text.endsWith(cmd+'\n'+prompt));
    await key('l','KeyL',2);
    await wait(g=>g.text===prompt);
    await shot('cursor-shell');
  };
  await shot('cursor-default');
  const shell = await blink('default Shell',2);
  report.shellBlinkPixels = shell.pixels;
  await command('TERM_CURSOR_BLINK=off');
  const on = await frame();
  assert.ok(on.equals(shell.first) || on.equals(shell.second));
  const off = on.equals(shell.first) ? shell.second : shell.first;
  assert.ok(on.reduce((a,b)=>a+b,0)>off.reduce((a,b)=>a+b,0),'off must leave the cursor visible');
  await steady(on,1100);
  await command('TERM_CURSOR_BLINK=250');
  await blink('custom interval',2);
  await command('cat /temp/test/cursor-12l');
  await steady(on,800);
  await command('cat /temp/test/cursor-12h');
  await blink('DEC cursor blink restored',1);
  await command('cat /temp/test/cursor-25l');
  await steady(off,800);
  await command('cat /temp/test/cursor-25h');
  await blink('DEC cursor visibility restored',1);
  report.visibility = true;

  const pad = async sequence => {
    const suffix = {'+':'Add','-':'Subtract','*':'Multiply','/':'Divide','.':'Decimal',',':'Comma','=':'Equal','(':'ParenLeft',')':'ParenRight','\n':'Enter'};
    for (const c of sequence) await key(c==='\n'?'Enter':c,'Numpad'+(suffix[c]??c));
  };
  const symbols = '0123456789+-*/.=,()';
  await key('NumLock'); // The guest layout starts with lock bits clear.
  await text("echo '"); await pad(symbols); await text("'"); await pad('\n');
  await wait(g=>g.text.endsWith('\n'+symbols+'\n'+prompt));
  await text('echo 13'); await key('NumLock'); await key('ArrowLeft','Numpad4'); await key('NumLock'); await pad('2');
  await key('NumLock'); await key('ArrowRight','Numpad6'); await key('NumLock'); await pad('4'); await pad('\n');
  await wait(g=>g.text.endsWith('\n1234\n'+prompt));
  await key('NumLock'); await key('ArrowUp','Numpad8'); await wait(g=>g.text.endsWith('echo 1234'));
  await key('ArrowDown','Numpad2'); await wait(g=>g.text.endsWith(prompt));
  await text('echo 12'); await key('Home','Numpad7'); await key('Delete','NumpadDecimal');
  await key('e','KeyE'); await key('End','Numpad1'); await key('Clear','Numpad5'); await key('NumLock');
  await key(',','NumpadDecimal'); await pad('3\n');
  await wait(g=>g.text.endsWith('\n12,3\n'+prompt));
  await text('echo ');
  await send('Input.dispatchKeyEvent', {type:'keyDown', key:'8', text:'8', code:'Numpad8', isKeypad:true});
  await send('Input.dispatchKeyEvent', {type:'keyDown', key:'8', text:'8', code:'Numpad8', isKeypad:true, autoRepeat:true});
  await key('NumLock');
  await send('Input.dispatchKeyEvent', {type:'keyUp', key:'ArrowUp', code:'Numpad8', isKeypad:true});
  await key('NumLock');
  await pad('\n'); await wait(g=>g.text.endsWith('\n88\n'+prompt));
  const snapshot = await evaluate(`(async () => {
    const url = performance.getEntriesByType('resource').find(e=>e.name.includes('/Host/PublishKeyboard.ts')).name;
    return (await import(url)).ZerOS.Hardware.Display.keyboardProtocolSnapshot();
  })()`);
  assert.ok(snapshot.sequence>0);
  assert.deepEqual(snapshot.pressed,[], 'changed NumLock state left a keypad key pressed');
  report.shellKeypad = true;
  console.log('PASS keypad digits, operators, decimal separators, Enter, navigation, repeat and release in Shell');

  const open = async () => {
    const firstLine = fs.readFileSync(file,'utf8').split('\n')[0];
    await text('vim -n -u NONE /temp/test/caret.txt\n');
    await wait(g=>!g.text.includes(prompt) && g.lines[0]===firstLine && g.lines.at(-2).includes('caret.txt'));
    await shot('cursor-vim');
  };
  await open();
  const vim = await blink('Vim',3);
  report.vimBlinkPixels = vim.pixels;
  await key('A','KeyA',8); await pad('12.5+7\n890');
  await key('Escape'); await text(':wq'); await pad('\n');
  await wait(g=>g.text.endsWith(prompt));
  assert.equal(fs.readFileSync(file,'utf8'),'Notebook中gyp 12312.5+7\n890\nsecond\n');
  report.vimKeypad = true;
  console.log('PASS keypad entry, line break and save in Vim');
  await command('TERM_CURSOR_BLINK=off');
  await open();
  const move = async (name,col,code=name) => {
    await key(name,code);
    await wait(g=>new RegExp('1,\\s+'+col+'$').test(g.lines.at(-2)));
  };
  const compare = async (label,times) => {
    await shot('cursor-'+label+'-before');
    const baseline = await frame();
    await move('ArrowRight',2);
    await shot('cursor-'+label+'-right');
    assert.ok(difference(baseline,await frame())>0,'cursor did not move');
    await move('ArrowLeft',1);
    for (let i=1; i<times; i++) { await move('ArrowRight',2); await move('ArrowLeft',1); }
    await text('8l'); await wait(g=>/1,\s+9$/.test(g.lines.at(-2)));
    await key('NumLock');
    await move('ArrowRight',11,'Numpad6'); await move('ArrowLeft',9,'Numpad4');
    await move('Home',1,'Numpad7');
    await key('NumLock');
    await shot('cursor-'+label+'-after');
    const delta = difference(baseline,await frame());
    assert.equal(delta,0,`${label}: pixels left behind after cursor motion`);
    console.log('PASS',label,times,'left/right pairs and CJK navigation, differing pixels:',delta);
    return delta;
  };
  report.plainDelta = await compare('plain',12);
  await text(':setlocal cursorline\n/Notebook');
  await wait(g=>g.lines.at(-1)==='/Notebook');
  await key('Enter');
  await wait(g=>/1,\s+1$/.test(g.lines.at(-2)) && g.lines.at(-1)==='');
  report.highlightDelta = await compare('highlight',6);
  await text(':q\n'); await wait(g=>g.text.endsWith(prompt));
}, {software, isolatedPorts:true});
fs.writeFileSync(path.join(work, software?'cursor-software.json':'cursor.json'), JSON.stringify(report,null,2)+'\n');
