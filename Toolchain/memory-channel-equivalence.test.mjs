/** Real instruction -> channel -> MemoryLink -> ZMP2 worker, no NAS or browser. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'memory-channel-'));
const hardware=path.resolve(import.meta.dirname,'../ZerOS-PRO/Hardware');
const bundle=async (name,contents)=>{
  const outfile=path.join(tmp,`${name}.mjs`);
  await build({stdin:{contents,resolveDir:hardware,loader:'ts'},bundle:true,platform:'node',format:'esm',outfile});
  return pathToFileURL(outfile);
};
let worker;
try {
  const dispatch=await bundle('memory',`
    import {parentPort} from 'node:worker_threads';
    import {ZerOS as D} from './Memory/Host/MemoryDispatch';
    import {ZerOS as M} from './Motherboard/Host/Mailbox';
    globalThis.postMessage=data=>parentPort.postMessage(data);
    parentPort.on('message',D.Hardware.Memory.acceptMemoryMessage);
    parentPort.postMessage({kind:M.Hardware.Motherboard.MailMessage.Ready});`);
  const host=await bundle('host',`
    import {ZerOS as Q} from './Motherboard/Host/QueuedWorker';
    import {ZerOS as L} from './Motherboard/Host/MemoryLink';
    import {ZerOS as E} from './Motherboard/Channel/ExecuteMemoryInstruction';
    import {ZerOS as I} from './Motherboard/Structure/MemoryInstruction';
    import {ZerOS as O} from './Motherboard/Enum/MemoryOpcode';
    import {ZerOS as B} from './Motherboard/Config/BoardSupport';
    export const queue=Q.Hardware.Motherboard,link=L.Hardware.Motherboard.sharedMemoryLink,
      execute=E.Hardware.Motherboard,make=I.Hardware.Motherboard.createMemoryInstruction,
      op=O.Hardware.Motherboard,supported=B.Hardware.Motherboard.SupportedMemoryProtocols;`);
  const {queue,link,execute,make,op,supported}=await import(host);
  // Only adapt Worker creation and DOM message callbacks to node:worker_threads.
  globalThis.crossOriginIsolated=true;
  queue.openMemoryWorker=()=>{
    worker=new Worker(dispatch);
    worker.on('message',data=>worker.onmessage?.({data}));
    worker.on('error',error=>worker.onerror?.(error));
    return worker;
  };
  const memory=link();await memory.power(supported);
  const raw=memory.read.bind(memory),reads=[];
  memory.read=(address,width)=>{reads.push([address,width]);return raw(address,width)};
  const flag=71319552n+512n, pointer=flag+64n;
  const store=(address,value)=>execute.ExecuteStore(make(op.MemoryOpcodeStore64,address,value));
  for(const adjacent of [0n,640n,71843839n,71843840n,0xffffffffffffffffn]){
    store(pointer,adjacent);
    for(const value of [1n,0x8123456789abcdefn,0n]){
      store(flag,value);const observed=raw(flag,64);assert.equal(BigInt.asUintN(64,observed),value);reads.length=0;
      assert.equal(execute.ExecuteLoad(make(op.MemoryOpcodeLoad64,flag,0n)),observed);
      assert.deepEqual(reads,[[flag,64]]);assert.equal(BigInt.asUintN(64,raw(pointer,64)),adjacent);
    }
  }
  for(const at of [70729728n,flag-64n,flag,pointer]){
    store(at,0x12345678n);
    for(const [opcode,width] of [[op.MemoryOpcodeLoadOctet,8],[op.MemoryOpcodeLoad16,16],[op.MemoryOpcodeLoad32,32],[op.MemoryOpcodeLoad64,64]]){
      reads.length=0;assert.equal(execute.ExecuteLoad(make(opcode,at,0n)),raw(at,width));assert.deepEqual(reads,[[at,width]]);
    }
  }
  reads.length=0;
  execute.ExecuteStore(make(op.MemoryOpcodeStoreBit,flag+3n,1n));
  assert.equal(execute.ExecuteLoad(make(op.MemoryOpcodeLoadBit,flag+3n,0n)),1n);
  assert.deepEqual(reads,[[flag+3n,1]]);reads.length=0;
  assert.throws(()=>execute.ExecuteLoad(make(op.MemoryOpcodeStore64,flag,0n)));
  assert.throws(()=>execute.ExecuteStore(make(op.MemoryOpcodeLoad64,flag,1n)));
  assert.throws(()=>execute.ExecuteLoad(make(op.MemoryOpcodeLoad64,flag+1n,0n)));
  assert.deepEqual(reads,[]);assert.equal(raw(flag,64),0x12345678n);
  console.log('PASS: ZMP2 memory worker; 15 former flag/pointer cases, 16 byte-width/address cases, bit access, single read, direction and alignment faults');
} finally {await worker?.terminate();fs.rmSync(tmp,{recursive:true,force:true})}
