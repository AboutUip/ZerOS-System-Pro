/** Check warmed branch dispatch against architectural single-step execution. */
import assert from 'node:assert/strict';
import { bundle, coreSource, ram } from './zcp3-migration-fixture.mjs';

const {Cpu} = await bundle(coreSource);
const ins = (opcode,D=0,A=0,B=0,I=0n) => Cpu.encodeZcp3({opcode,D,A,B,C:0,W:0,I:BigInt.asUintN(64,I)});
const program = Buffer.concat([
  ins(3,1,1,2), ins(24,0,1,0,16n), ins(40), ins(26,62,3), ins(25,0,4),
  ins(3,5,5,2), ins(25,0,62), ins(4,5,5,2), ins(25,0,62),
]);
for (const base of [0n,1n<<40n]) {
  function make() {
    const memory = new Cpu.Zcp3Memory([ram(base,program,'rx'),ram(base+4096n,new Uint8Array(64))]);
    const core = new Cpu.Zcp3Core(memory,{pc:base,codeBase:base});
    core.setRegister(2,1n); core.setRegister(3,base+80n); core.setRegister(4,base);
    return core;
  }
  const cores=[make(),make()], refs=[make(),make()];
  for (let round=0;round<16;round++) {
    for (let i=0;i<2;i++) {
      const c=cores[i],ref=refs[i];
      if(round===5) for(const k of [c,ref]) k.setRegister(3,base+112n);
      if(round===9) for(const k of [c,ref]) k.memory.mapReadOnlySnapshot(base+8192n,new Uint8Array(8),'extra');
      let checks=0;
      const stop=c.runSlice(500,{preemptStride:64,shouldPreempt:()=>++checks===4});
      assert.equal(stop.kind,'preempted');assert.equal(stop.steps,192);
      for(let j=0;j<stop.steps;j++)ref.step();
      assert.deepEqual(c.state(),ref.state());
    }
  }
  for(const [i,c] of cores.entries()) {
    const link=c.getRegister(62);
    c.setRegister(3,base+(i===0?4096n:81n));
    const outcome=c.runSlice(16);
    assert.equal(outcome.kind,'fault');
    assert.equal(outcome.fault.status,i===0?Cpu.Zcp3Status.Denied:Cpu.Zcp3Status.Fault);
    assert.equal(c.getRegister(62),link);
    assert.equal(c.pc,base+48n);
  }
}
// Check both directions at the same warmed conditional site, including the
// poll immediately before the branch and a previously untaken invalid target.
for (const op of [23,24]) {
  const code=Buffer.concat([ins(15,3,1,2),ins(op,0,3,0,16n),ins(3,5,5,6),ins(25,0,10)]);
  const make=()=>new Cpu.Zcp3Core(new Cpu.Zcp3Memory([ram(0n,code,'rx')]));
  const a=make(), b=make();
  for (let round=0;round<60;round++) {
    for(const k of [a,b]) {k.setRegister(1,BigInt(round&1));k.setRegister(6,1n);}
    const stride=1+round%9;
    let polls=0;
    const result=a.runSlice(32,{preemptStride:stride,shouldPreempt:()=>++polls===3});
    assert.equal(result.steps,2*stride);
    for(let i=0;i<result.steps;i++) b.step();
    assert.deepEqual(a.state(),b.state());
  }
  const invalid=Buffer.concat([ins(2,3,1),ins(op,0,3,0,4064n),ins(25,0,10)]);
  const k=new Cpu.Zcp3Core(new Cpu.Zcp3Memory([ram(0n,invalid,'rx'),ram(4096n,Buffer.alloc(32))]));
  k.setRegister(1,op===23?1n:0n);assert.equal(k.runSlice(30).steps,30);
  k.setRegister(1,op===23?0n:1n);
  const stopped=k.runSlice(8);
  assert.equal(stopped.steps,2);assert.equal(stopped.fault.status,Cpu.Zcp3Status.Denied);
  assert.equal(k.pc,16n);assert.equal(k.state().retired,31);
}
// Warm linked runs, then interrupt them at every instruction position. Step
// observes the same register state and exactly the same committed store prefix.
const lane = (opcode,reg,offset) => Cpu.encodeZcp3({opcode,D:opcode===18?reg:0,A:63,
  B:opcode===19?reg:0,C:0,W:8,I:BigInt(offset)});
const chain = Buffer.concat([ins(1,1,0,0,123n),lane(19,1,0),lane(18,2,0),ins(2,3,2),lane(19,3,8),
  lane(18,4,8),ins(1,5,0,0,999n),lane(19,5,16),lane(18,6,16),ins(25,0,10)]);
function machine() {
  const memory=new Cpu.Zcp3Memory([ram(0n,chain,'rx'),ram(4096n,Buffer.alloc(64))]);
  memory.setDirtyTracking(false);
  const core=new Cpu.Zcp3Core(memory);
  core.setRegister(63,4096n);
  return core;
}
for (const stride of [1,2,3,5,7,8,9,10,11,16,31,64]) {
  const a=machine(), b=machine();
  a.runSlice(40); b.runSlice(40);
  for(let budget=1;budget<=23;budget++) {
    let polls=0;
    const step=a.runSlice(budget,{preemptStride:stride,shouldPreempt:()=>++polls===2});
    assert.equal(step.steps,Math.min(budget,stride));
    assert.equal(step.kind,budget>stride?'preempted':'limit');
    for(let i=0;i<step.steps;i++)b.step();
    assert.deepEqual(a.state(),b.state());
    assert.deepEqual(a.memory.snapshotRam(4096n,32),b.memory.snapshotRam(4096n,32));
  }
  const visited=[];a.runSlice(17,{onStep:x=>visited.push(x.pc)});
  assert.deepEqual(visited,Array.from({length:17},()=>b.step().pc));
  assert.deepEqual(a.state(),b.state());
}
const warmed=machine();warmed.runSlice(40);
const forked=warmed.memory.forkMemory();
warmed.setRegister(63,4120n);warmed.runSlice(10);
assert.equal(forked.loadWord(4120n,8),0n);assert.equal(warmed.memory.loadWord(4120n,8),123n);
warmed.setRegister(63,4152n);
const broken=warmed.runSlice(10);
assert.equal(broken.kind,'fault');assert.equal(broken.steps,5);
assert.equal(warmed.pc,64n);assert.equal(warmed.memory.loadWord(4152n,8),123n);
const remap=machine();
const region=0x1000000000n;
const mapFrame=(action,rights)=>remap.memory.anonymousRange(action,region,4096n,rights,region,region+4096n,4096n,[]);
assert.equal(mapFrame(2n,3n),region);remap.setRegister(63,region);
remap.runSlice(40);assert.equal(remap.memory.loadWord(region,8),123n);
assert.equal(mapFrame(4n,0n),0n);assert.equal(mapFrame(2n,3n),region);
remap.runSlice(10);assert.equal(remap.memory.loadWord(region,8),123n);
assert.equal(mapFrame(3n,1n),0n);assert.equal(remap.runSlice(10).fault.status,Cpu.Zcp3Status.Denied);
assert.equal(remap.pc,16n);

// Warm the same instruction and mapping caches, then change the backing,
// access rights and address precision without changing the instruction PC.
const loadStore=Buffer.concat([
  ...[18,19].map(opcode=>Cpu.encodeZcp3({opcode,D:opcode===18?5:0,A:opcode===18?1:2,B:opcode===18?0:5,C:0,W:8,I:BigInt.asUintN(64,-8n)})),
  ins(25,0,4),
]);
const hi=1n<<40n;
const page=4096n;
const memory=new Cpu.Zcp3Memory([ram(0n,loadStore,'rx'),ram(hi,Buffer.alloc(4096)),ram(hi+page,Buffer.alloc(4096)),
  ram((1n<<60n),Buffer.alloc(64))]);
memory.setDirtyTracking(false);
const c=new Cpu.Zcp3Core(memory);
function transfer(src,dst,value) {
  memory.storeWord(src,8,value);
  c.setRegister(1,src+8n); c.setRegister(2,dst+8n);
  const out=c.runSlice(3);assert.equal(out.kind,'limit',out.fault?.message);
  assert.equal(memory.loadWord(dst,8),value);
}
for(let i=0;i<4;i++)transfer(hi,hi+16n,0xffffffffffffffffn);
const child=memory.forkMemory();
transfer(hi+32n,hi+16n,42n);
assert.equal(child.loadWord(hi+16n,8),0xffffffffffffffffn);
transfer(hi+page-4n,hi+16n,73n);
transfer(hi+33n,hi+page-2n,1234n);
transfer((1n<<60n)+3n,hi+16n,321n);
transfer(hi+16n,(1n<<60n)+1n,123n);
const start=0x1000000000n;
const change=(action,rights)=>memory.anonymousRange(action,start,page,rights,start,start+page,page,[]);
assert.equal(change(2n,3n),start);
transfer(hi,start,123n);
assert.equal(change(4n,0n),0n);assert.equal(change(2n,3n),start);
assert.equal(memory.loadWord(start,8),0n);
transfer(hi,start,987n);
assert.equal(change(3n,1n),0n);
memory.storeWord(hi,8,444n);
assert.equal(c.runSlice(3).fault.status,Cpu.Zcp3Status.Denied);
assert.equal(c.pc,16n);assert.equal(memory.loadWord(start,8),987n);
// A cached data mapping cannot hide a later device access, including faults.
let reads=0,writes=0;
const device=new Cpu.Zcp3Memory([ram(0n,loadStore,'rx'),ram(hi,Buffer.alloc(128)),{
  kind:'device',start:0x1000n,length:16n,readable:true,writable:true,
  read:()=>BigInt(++reads),write:(_at,v)=>{assert.equal(v,BigInt(++writes));},
}]);
const devCore=new Cpu.Zcp3Core(device);
devCore.setRegister(1,0x1008n);devCore.setRegister(2,0x1010n);
assert.equal(devCore.runSlice(30).kind,'limit');
assert.deepEqual([reads,writes],[10,10]);
devCore.setRegister(1,7n);
assert.equal(devCore.runSlice(3).fault.status,Cpu.Zcp3Status.Overflow);
assert.equal(devCore.pc,0n);
assert.deepEqual([reads,writes],[10,10]);
const dirty=new Cpu.Zcp3Memory([ram(0n,loadStore,'rx'),ram(hi,Buffer.alloc(128))]);
const dirtyCore=new Cpu.Zcp3Core(dirty);
dirtyCore.setRegister(1,hi+8n);dirtyCore.setRegister(2,hi+32n);
dirtyCore.runSlice(3);dirty.clearDirtyRanges();dirtyCore.runSlice(3);
assert.deepEqual(dirty.dirtyRanges().map(r=>[r.start,r.end]),[[hi+24n,hi+32n]]);
console.log('PASS: compact dispatch vs step, equal preemption, changed targets, permissions, COW, remapping, cross-page and >2^53 addresses');
