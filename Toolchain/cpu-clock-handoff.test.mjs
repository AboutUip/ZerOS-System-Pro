/** Offline ZCLK2 test. Real CPU mapping, board routes, shared mailbox and timer. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker, workerData, parentPort, MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';

if (parentPort) {
  const { cpu, Memory, base, mailbox, reg } = await import(workerData.bundle);
  const {control,lane,port} = workerData;
  cpu.bindNativeMemoryPort(port);
  const mem = new Memory([cpu.makeMachinePhysicalBridgeMapping()]);
  const ctl = mailbox.syncMemoryControl(control);
  const read = (at,w=4) => mem.loadWord(BigInt(base+at),w);
  const write = (at,v,w=4) => mem.storeWord(BigInt(base+at),w,v);
  parentPort.on('message', ({op,args}) => {
    const seq = () => Atomics.load(ctl,mailbox.SyncMemorySlot.Seq);
    const before = seq();
    try {
      let value;
      if (op==='bind') cpu.bindMachineMemoryBridge(control,lane,args[0]);
      else if (op==='unbind') cpu.unbindMachineMemoryBridge();
      else if (op==='read') value=read(...args);
      else if (op==='write') write(...args);
      else if (op==='block') value=mem.readRange(BigInt(base),16n);
      else if (op==='sample') {
        const magic=read(reg.Magic),version=read(reg.Version);
        const lo=read(args[0]),hi=read(args[1]);
        value={magic,version,time:lo+(hi<<32n)};
      } else throw Error(op);
      parentPort.postMessage({value,calls:seq()-before});
    } catch(error) { parentPort.postMessage({error:error.message,calls:seq()-before}); }
  });
} else {
  const dir=fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP||os.tmpdir(),'cpu-clock-'));
  const outfile=path.join(dir,'clock.mjs');
  const bundle=pathToFileURL(outfile).href;
  const hardware=path.resolve(import.meta.dirname,'../ZerOS-PRO/Hardware');
  let worker;
  const channel=new MessageChannel();
  try {
    await build({stdin:{contents:`
      import {ZerOS as CPU} from './Cpu/Bootstrap/CpuRuntime';
      import {ZerOS as Core} from './Cpu/Native/Zcp3Core';
      import {ZerOS as Clock} from './Motherboard/Seat/ClockSeat';
      import {ZerOS as Line} from './Motherboard/Seat/ClockLine';
      import {ZerOS as Mail} from './Motherboard/Host/SyncMemoryMailbox';
      import {ZerOS as Host} from './Clock/Bootstrap/HostClock';
      import {ZerOS as Reg} from './Clock/Enum/TimerRegister';
      import {ZerOS as Cmd} from './Clock/Enum/TimerCommand';
      import {ZerOS as Status} from './Clock/Enum/TimerStatus';
      import {ZerOS as Cfg} from './Clock/Config/ClockConfig';
      import {ZerOS as Window} from './Clock/Config/ClockWindow';
      import {ZerOS as Self} from './Clock/Test/TimerSelfCheck';
      import {ZerOS as Timer} from './Clock/Host/TimerDevice';
      export * from './Clock/Host/ClockReadPage';
      export const cpu=CPU.Hardware.Cpu,Memory=Core.Hardware.Cpu.Zcp3Memory,board=Clock.Hardware.Motherboard,
        line=Line.Hardware.Motherboard,mailbox=Mail.Hardware.Motherboard,now=Host.Hardware.Clock.nowNs,
        reg=Reg.Hardware.Clock.TimerRegister,cmd=Cmd.Hardware.Clock.TimerCommand,status=Status.Hardware.Clock.TimerStatus,
        cfg=Cfg.Hardware.Clock,base=Window.Hardware.Clock.BarBaseBytes,selfCheck=Self.Hardware.Clock.runTimerSelfCheck,
        create=Timer.Hardware.Clock.createTimerDevice;`,resolveDir:hardware,loader:'ts'},
      bundle:true,platform:'node',format:'esm',outfile,plugins:[{name:'test-private-factory',setup(b){
        b.onLoad({filter:/CpuRuntime\.ts$/},a=>({loader:'ts',contents:fs.readFileSync(a.path,'utf8')
          .replace('function makeMachinePhysicalBridgeMapping()', 'export function makeMachinePhysicalBridgeMapping()')
          .replace('const hostYieldChannel = new MessageChannel();','const hostYieldChannel = new MessageChannel(); setImmediate(()=>hostYieldChannel.port1.unref());')}));
      }}]});
    const {board,line,mailbox,now,reg,cmd,status,cfg,base,selfCheck,create,ClockReadPage,clockReadView,readPublishedClock}=await import(bundle);
    const suite=selfCheck();
    console.log('TimerSelfCheck',suite.cases.length,suite.source,suite.hz);
    const control=new SharedArrayBuffer(mailbox.SyncMemoryControlBytes),lane=new SharedArrayBuffer(mailbox.SyncMemoryLaneBytes);
    const ctl=mailbox.syncMemoryControl(control),words=mailbox.syncMemoryWords(control);
    const S=mailbox.SyncMemorySlot,W=mailbox.SyncMemoryWord;
    const bit=offset=>BigInt(base+offset)*8n;
    const access=(at,writing=false,data=0n)=>board.routeClockAccess(bit(at),cfg.MmioBits,writing,data);
    const calls=[];
    channel.port1.onmessage=({data})=>{
      assert.equal(data.kind,'sync-memory');
      const address=Atomics.load(words,W.Address),write=ctl[S.Kind]===mailbox.SyncMemoryKind.WordWrite;
      calls.push(Number(address/8n)-base);
      try {
        const result=board.routeClockAccess(address,ctl[S.Length]*8,write,Atomics.load(words,W.Data));
        if(!result.hit||!result.ok)throw Error('clock access failed');
        Atomics.store(words,W.Result,result.value);
        Atomics.store(ctl,S.Status,mailbox.SyncMemoryStatus.Ok);
      }catch(error){const bytes=new TextEncoder().encode(error.message);new Uint8Array(lane).set(bytes);ctl[S.ErrorLength]=bytes.length;Atomics.store(ctl,S.Status,mailbox.SyncMemoryStatus.Failed)}
      Atomics.add(ctl,S.Wake,1);Atomics.notify(ctl,S.Wake);
    };
    worker=new Worker(new URL(import.meta.url),{workerData:{control,lane,bundle,port:channel.port2},transferList:[channel.port2]});
    const request=async(op,...args)=>{const answer=once(worker,'message');worker.postMessage({op,args});return (await answer)[0]};
    const ok=async(op,...args)=>{const r=await request(op,...args);assert.equal(r.error,undefined);return r};
    const read=async(at,n)=>{const r=await ok('read',at);assert.equal(r.calls,n);return r.value};
    const write=async(at,v)=>assert.equal((await ok('write',at,BigInt(v))).calls,1);
    const fail=async(op,...args)=>{const r=await request(op,...args);assert.ok(r.error,`${op} should fault`);return r.calls};
    const levels=[];line.watchClockLine((n,v)=>{assert.equal(n,cfg.IrqLine);levels.push(v)});
    const first=board.bindClockReader();await ok('bind',first);
    assert.equal(await fail('read',reg.Magic),1);
    board.seatClock();board.seatClock();
    assert.equal(await read(reg.Magic,0),BigInt(cfg.ZclkMagic));assert.equal(await read(reg.Version,0),BigInt(cfg.ZclkVersion));
    assert.equal(await read(reg.CountHi,1),await read(reg.CountHi,0));
    for(const w of [1,2,8]){assert.equal(await fail('read',reg.CountHi,w),0);assert.equal(await fail('write',reg.CountLo,1n,w),0)}
    assert.equal(await fail('read',reg.Magic+1),0);assert.equal(await fail('block'),0);
    assert.equal(await fail('write',reg.Magic,0n),1);assert.equal(await fail('write',reg.CoreSelect,BigInt(cfg.CoreCount)),1);
    await read(reg.CountHi,0);
    const sample=async(real=false)=>{
      const a=now();const r=await ok('sample',real?reg.RealtimeLo:reg.CountLo,real?reg.RealtimeHi:reg.CountHi);const b=now();
      assert.equal(r.calls,1);assert.equal(r.value.magic,BigInt(cfg.ZclkMagic));assert.equal(r.value.version,BigInt(cfg.ZclkVersion));
      return {a,b,t:r.value.time};
    };
    const start=calls.length;let last=0n;
    for(let i=0;i<128;i++){
      const {a,b,t}=await sample();assert.ok(last<=a&&a<=t&&t<=b,`not a current board sample ${a},${t},${b}`);
      last=t;
    }
    assert.deepEqual(calls.slice(start),Array(128).fill(reg.CountLo));
    console.log('128 monotonic reads: 128 crossings, board-clock brackets and identity OK');
    await write(reg.CoreSelect,1);await read(reg.CountHi,1);await read(reg.CountLo,1);
    assert.ok(access(reg.CoreSelect,true,0n).ok);assert.equal(await read(reg.CountHi,0),last>>32n);
    const bytes=board.routeClockSpanRead(bit(reg.CountLo),8);
    assert.equal(await read(reg.CountHi,0),new DataView(bytes.buffer,bytes.byteOffset).getBigUint64(0,true)>>32n);
    await write(reg.OffsetHi,3);const rt=await sample(true);assert.ok(rt.a<=rt.t-(3n<<32n)&&rt.t-(3n<<32n)<=rt.b);
    assert.ok((await sample()).t>=last);
    await write(reg.OffsetHi,0);await write(reg.CoreSelect,1);assert.equal(await read(reg.RealtimeHi,0),rt.t>>32n);
    const fresh=await sample(true);assert.ok(fresh.a<=fresh.t&&fresh.t<=fresh.b);
    await write(reg.DeadlineLo,1);await write(reg.DeadlineHi,0);await write(reg.Command,cmd.Set);
    assert.ok((await read(reg.Status,1))&BigInt(status.Pending));assert.equal(levels.at(-1),true);
    const second=board.bindClockReader();assert.equal(await fail('read',reg.Magic),0);assert.equal(await fail('write',reg.Command,0n),0);
    await ok('bind',second);assert.equal(await read(reg.RealtimeHi,0),fresh.t>>32n);
    assert.equal(await read(reg.CoreSelect,1),1n);assert.equal(levels.at(-1),true);
    await write(reg.Command,cmd.Cancel);assert.equal(levels.at(-1),false);
    const deadline=now()+50000000n;
    await write(reg.DeadlineLo,deadline&0xffffffffn);await write(reg.DeadlineHi,deadline>>32n);await write(reg.Command,cmd.Set);
    board.powerOffClock();const oldLevels=levels.length;await delay(70);assert.equal(levels.at(-1),false);assert.equal(levels.length,oldLevels);
    assert.equal(await fail('read',reg.CountHi),0);assert.equal(access(reg.Magic).hit,false);
    const third=board.bindClockReader();await ok('bind',third);board.seatClock();
    assert.equal(await read(reg.CoreSelect,1),0n);assert.equal(await read(reg.OffsetHi,1),0n);assert.equal(await read(reg.Status,1),0n);
    await read(reg.CountHi,1);await read(reg.RealtimeHi,1);
    await ok('bind',first);assert.equal(await fail('read',reg.Version),0);
    await ok('bind',third);await read(reg.Version,0);
    await ok('bind',new SharedArrayBuffer(1));await read(reg.Magic,1);
    await ok('unbind');assert.equal(await fail('read',reg.Version),0);
    // Deterministic wrap and selected-bank checks at the actual device boundary.
    const page=new ClockReadPage();page.activate();const view=clockReadView(page.buffer);
    let ns=0x1ffffffffn;const timer=create({now:()=>ns,onLatch:(real,hi)=>page.publish(real,hi)});
    const high=()=>readPublishedClock(view,reg.CountHi,4);
    assert.equal(timer.read(reg.CountLo,32).value,0xffffffff);ns++;assert.equal(high(),1n);
    timer.write(reg.CoreSelect,32,1);assert.equal(high(),null);assert.equal(timer.read(reg.CountHi,32).value,2);
    timer.write(reg.CoreSelect,32,0);assert.equal(high(),1n);timer.read(reg.CountLo,32);assert.equal(high(),2n);
    ns=cfg.U64Max;timer.read(reg.CountLo,32);assert.equal(high(),0xffffffffn);
    ns++;assert.throws(()=>timer.read(reg.CountLo,32));assert.equal(high(),0xffffffffn);
    timer.powerOff();assert.equal(timer.read(reg.Magic,32).ok,false);board.powerOffClock();
    page.revoke();assert.throws(()=>page.activate());assert.equal(high(),null);
    console.log('PASS: CPU/board clock handoff, high-first, rollover, bank switch, span, realtime, IRQ, reset, rebind and rejection');
  }finally{channel.port1.close();await worker?.terminate();fs.rmSync(dir,{recursive:true,force:true})}
}
