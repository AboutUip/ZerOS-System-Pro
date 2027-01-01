// Run the unmodified corpus lines through one production interactive Shell.
// No external utility is executed: the peer validates launches and supplies
// child events with varying exit codes. No fixture I/O reaches the host.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import console from 'node:console';
import { runShellChecks } from './sh-zbin-pty.test.mjs';
const { parseZbin } = createRequire(import.meta.url)('../Compiler/ObrLanguageTools/codecs/zbinView.js');
const { commands } = JSON.parse(fs.readFileSync(new URL('../Compiler/Debugger/Tools/ztrace-corpus.json', import.meta.url)));
assert.ok(commands.length >= 198);
const words = (...args) => {
  const b = Buffer.alloc(args.length * 8);
  args.forEach((x, i) => b.writeBigUInt64LE(BigInt(x), i * 8));
  return b;
};
const counted = b => Buffer.concat([words(b.length), b]);
const start = 0x71000000n;
const env = ['PATH=/bin:/os:/kernel', 'USER=fixture', 'LOGNAME=fixture', 'HOME=/fixture', 'HISTFILE=/fixture/history',
  'SHELL=/os/sh', 'TERM=zeros', 'TZ=Asia/Shanghai', 'LANG=zh_CN.UTF-8', 'SH_THEME=classic', 'TERM_CURSOR_BLINK=500'];
const args = ['sh', '-i'];
const init = Buffer.alloc(4096);
words(args.length, start + 64n, env.length, start + 96n, start + 40n, 17, 18, 19).copy(init);
let offset = 64 + (args.length + env.length) * 16;
for (const [i, s] of [...args, ...env].entries()) {
  const b = Buffer.from(s);
  words(start + BigInt(offset), b.length).copy(init, 64 + i * 16);
  b.copy(init, offset); offset += b.length;
}
// Same four-scalar ReportAll commits and the separate status query used by ztrace.
const encode = s => Buffer.from(s.match(/.{1,4}/gu).map(part => `\x1b[0;1;${[...part].map(c => c.codePointAt(0)).join(':')}u`).join('') + '\x1b[13u');
const rounds = 3;
const setup = ['export LASTING=survives', "alias remembered='echo alias-ok'", 'set -- saved position',
  'savedfunc() { echo "function:$1:$LASTING"; }', "trap 'echo trap-ok' EXIT", 'echo recall-check',
  '/bin/probe retained-label &'];
const probe = "LASTING=临时 /bin/probe '中🙂' '' | LASTING=second /bin/probe 'next arg'";
const lines = [...setup, ...Array.from({length: rounds}, (_, round) => commands.flatMap(({ command }, i) =>
  [command, `echo ZT_${(round * commands.length + i).toString(16).padStart(16,'0')}:$?`])).flat(),
  probe, 'echo "$LASTING:$1:$2"', 'remembered', 'savedfunc intact', 'echo recall-check', 'jobs', 'wait', 'exit 0'];

function unpack(bytes) {
  const items = [];
  for (let i = 0; i < bytes.length;) {
    const n = Number(bytes.readBigUInt64LE(i));
    i += 8;
    assert.ok(n <= bytes.length - i);
    items.push(bytes.subarray(i, i + n));
    i += n;
  }
  return items;
}
function parseStage(bytes) {
  const fields = unpack(bytes);
  assert.equal(fields.length, 4);
  const [path, argv, vars, handles] = fields;
  assert.equal(handles.length, 48);
  assert.deepEqual([8, 24, 40].map(i => Number(handles.readBigUInt64LE(i))), [0, 1, 2]);
  return { path: path.toString(), argv: unpack(argv).map(x => x.toString()), env: unpack(vars).map(x => x.toString()) };
}

await runShellChecks([], (Runtime, image, libraries) => {
  let line = -1, rest = Buffer.alloc(0), mode = 7, group = 51, next = 100, exit, time = 1n;
  let background = 0;
  const handles = new Map(), children = [], out = [], history = [], samples = [], launches = [];
  const open = name => { handles.set(++next, name); return next; };
  const arena = 0x73000000n;
  const mappings = new Map();
  let mapped = 0;
  const runtime = new Runtime({ extraMappings: [
    {kind:'ram', start, memory:init, readable:true, writable:false, executable:false},
    {kind:'ram', start:arena, memory:Buffer.alloc(16<<20), readable:true, writable:true, executable:false},
  ], platform: { svc(bytes, sq, core) {
    const frame = Buffer.from(bytes);
    const [endpoint, gen, queue, tag, op,,ip,ic,xp,xc,,cq] = Array.from({length:12}, (_,i)=>frame.readBigUInt64LE(i*8));
    const vectors = (ptr,n) => Array.from({length:Number(n)}, (_,i)=>{
      const v=Buffer.from(core.memory.readRange(ptr+BigInt(i*16),16n)); return [v.readBigUInt64LE(),v.readBigUInt64LE(8)];
    });
    const p=Buffer.concat(vectors(ip,ic).map(([a,n])=>Buffer.from(core.memory.readRange(a,n))));
    const w=i=>Number(p.readBigUInt64LE(i*8));
    let status=0, reply=Buffer.alloc(0);
    switch(Number(op)) {
      case 1: reply=words(51,1,51,1000,1000); break;
      case 4: exit=w(0); break;
      case 5: {
        const path=p.subarray(16).toString();
        if (path.startsWith('/temp/test/') || (path==='/fixture/history' && w(0)===38)) reply=words(open(path));
        else status=10;
        break;
      }
      case 6: assert.ok(handles.delete(w(0))); break;
      case 7: {
        assert.equal(w(0),0); assert.equal(mode,0); assert.equal(group,51);
        if (!rest.length) {
          if (line>=0) samples.push(heapUsed());
          if (line === -1) rest = Buffer.from('\x1b[?0u');
          else if (line === lines.length - 4) rest = Buffer.from('\x12recall-check\r'); // recall the pre-load command
          else rest = encode(lines[line]);
          line++;
        }
        const b=rest.subarray(0,w(1)); rest=rest.subarray(b.length); reply=counted(b); break;
      }
      case 8: {
        const b=p.subarray(16);
        if (w(0)===1) out.push(b);
        else if (handles.get(w(0))==='/fixture/history') history.push(b);
        reply=words(b.length); break;
      }
      case 13: reply=words(open('read'),open('write')); break;
      case 14: reply=words(open(handles.get(w(0))??'dup')); break;
      case 15: reply=words(100,1,512,0,493,1000,1000); break;
      case 18: {
        assert.deepEqual([w(0),w(1),w(3),w(4)],[0,0,3,1]);
        const address = arena + BigInt(mapped);
        mappings.set(address,w(2));
        mapped += Math.ceil(w(2)/4096)*4096;
        assert.ok(mapped <= 16<<20);
        reply = words(address);
        break;
      }
      case 19: {
        const address = p.readBigUInt64LE();
        assert.equal(mappings.get(address), w(1));
        mappings.delete(address);
        break;
      }
      case 30: reply=counted(Buffer.from('/')); break;
      case 41: reply=words(time,0); break;
      case 46: reply=words(110,27,mode,group); break;
      case 47: mode=w(3); group=w(4); break;
      case 52: reply=Buffer.concat([words(0,1,51,1,1000,51,51,1),counted(Buffer.from('sh'))]); break;
      case 70: reply=words(1000,1000,1000,1000); break;
      case 83: {
        if (!children.length) {
          if (!background) status=10;
          else if (w(1)===3) reply=words(0,0,0);
          else {reply=words(background,1,0);background=0;}
          break;
        }
        const pid=children.shift(); reply=words(pid,1,pid%3); break;
      }
      case 91: break;
      case 100: {
        if (w(0)===1) {
          assert.equal(background,0); assert.equal(w(3),1);
          assert.deepEqual(parseStage(unpack(p.subarray(32))[0]).argv,['/bin/probe','retained-label']);
          background=++next; reply=words(background,background+100,background,background+1000); break;
        }
        assert.equal(w(0),2); assert.equal(children.length,0);
        const members=[];
        for(let i=0;i<w(3);i++) {children.push(++next); members.push(next, next+1000);}
        group=children[0]; mode=w(2); reply=words(group,group+100,...members);
        const stages = unpack(p.subarray(32)).map(parseStage);
        assert.equal(stages.length, w(3));
        launches.push({line:line-1,stages,code:children.at(-1)%3}); break;
      }
      default: assert.fail(`unexpected op ${op}`);
    }
    let at=0;
    for(const [a,n] of vectors(xp,xc)) {const b=reply.subarray(at,at+Number(n)); if(b.length)core.memory.writeRange(a,BigInt(b.length),b);at+=b.length;}
    assert.equal(at,reply.length);
    core.memory.writeRange(cq,64n,words(endpoint,gen,queue,tag,status,at,0,time++)); return status;
  }}});
  const installed=runtime.loadExecutable(image,{registers:[0n,start],libraries});
  const symbols=parseZbin(image).symbols;
  const sym=name=>symbols.find(s=>s.name===name);
  const addr=s=>installed.plan.main.mappings.find(m=>m.sectionIndex===s.section).address+s.offset;
  assert.equal(sym('.heap').size,1048576n);
  const heapUsed=()=>Number(installed.wordAt(addr(sym('.heap.ptr')))-addr(sym('.heap')));
  let result;
  for(let slice=0;slice<4000;slice++) {result=installed.core.runSlice(1000000); if(!['yield','limit'].includes(result.kind))break;}
  const byRound=Array.from({length:rounds},(_,i)=>samples[setup.length+(i+1)*commands.length*2]);
  const retainedMappingBytes = [...mappings.values()].reduce((sum,n)=>sum+n,0);
  console.log({line,last:lines[line-1],jobs:launches.length,heap:heapUsed(),byRound,
    retainedMappings:mappings.size,retainedMappingBytes,exit,pc:result.state.pc.toString(16),steps:result.state.retired});
  assert.equal(result.kind,'halt',result.fault?.detail);
  assert.equal(exit,0);
  assert.equal(line,lines.length);
  assert.equal(launches.length,commands.length*rounds+1);
  assert.ok(byRound.at(-1)-byRound[0] < 65536, 'unexpected growth after first complete round');
  assert.ok(heapUsed() < 768*1024);
  assert.ok(mappings.size <= lines.length + 10, 'unexpected mappings beyond retained history and editor buffers');
  assert.equal(handles.size,0); assert.equal(children.length,0);
  assert.equal(background,0);
  assert.equal(Buffer.concat(history).toString(),lines.join('\n')+'\n');
  const output=Buffer.concat(out).toString();
  assert.equal(output.match(/^ZT_[0-9a-f]{16}:\d+$/gm)?.length,commands.length * rounds);
  assert.match(output,/survives:saved:position\nalias-ok\nfunction:intact:survives\nrecall-check\n\[1\]\+ running \d+ \/bin\/probe retained-label\s*\ntrap-ok\n$/);
  const scoped=launches.pop();
  assert.equal(lines[scoped.line],probe);
  assert.deepEqual(scoped.stages.map(s=>s.argv),[['/bin/probe','中🙂',''],['/bin/probe','next arg']]);
  assert.deepEqual(scoped.stages.map(s=>s.env.find(x=>x.startsWith('LASTING='))),['LASTING=临时','LASTING=second']);
  for (const job of launches) {
    for (const stage of job.stages) {
      assert.deepEqual(stage.env,[...env,'PWD=/','LASTING=survives']);
      assert.ok(stage.argv.length && stage.path.startsWith('/'));
    }
    const marker=lines[job.line+1].match(/ZT_[0-9a-f]{16}/)[0];
    assert.ok(output.includes(`${marker}:${job.code}\n`),lines[job.line]);
  }
  for(let round=1;round<rounds;round++) {
    for(let i=0;i<commands.length;i++) assert.deepEqual(launches[round*commands.length+i].stages,launches[i].stages);
  }
});
