/** Real ZBIN, remote Wire frames, independent streams and deadline accounting. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { resolveObrc } from '../../../../Toolchain/Build/Plan.mjs';
const {build} = createRequire(import.meta.url)('../../../../Toolchain/node_modules/esbuild/lib/main.js');
const repo = path.resolve(import.meta.dirname, '../../../..');
const work = fs.mkdtempSync(path.join(process.env.ZEROS_TEST_TMP || os.tmpdir(), 'zsp2-stream-'));
const {outputFiles} = await build({
  stdin: { resolveDir:repo, contents:`
    export {ZerOS as Port} from './ZerOS-PRO/Hardware/Motherboard/Slot/Expansion/ExpansionPort';
    export {ZerOS as Device} from './ZerOS-PRO/Hardware/Sandbox/ActiveProvider/Provider';` },
  bundle:true, write:false, format:'esm', platform:'node', target:'node22',
});
const {Port,Device} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const slot = Port.Hardware.Motherboard.Slot;
const device = Device.Hardware.Sandbox.ActiveSandboxProvider;
const endpoint = device.RemoteQueue.endpoint;
const port = slot.Capacity();
slot.Bind(port,device);
slot.Load(port);
slot.Boot(port);
const words = (...items) => {
  const out = Buffer.alloc(items.length * 8);
  items.forEach((v,i) => out.writeBigUInt64LE(BigInt(v),8*i));
  return out;
};
const deadline = () => BigInt(Math.floor(performance.now() * 1e6)) + 2000000000n;
let tag = 0;
function frame(op, input, room, until = 0n) {
  const header = words(endpoint,1,1,++tag,op,0,0,1,0,room ? 1 : 0,until,0,input.length,...(room ? [room] : []));
  return Buffer.concat([words(header.length+input.length),header,input]);
}
async function submit(op, input, room, until = 0n, expected = 0) {
  const packet = frame(op,input,room,until);
  const result = await slot.Offer(port,packet,72+room);
  assert.equal(result.status,0);
  const raw = Buffer.from(result.bytes);
  assert.equal(raw.readBigUInt64LE(0),BigInt(raw.length-8));
  assert.deepEqual(raw.subarray(8,40),packet.subarray(8,40));
  assert.equal(raw.readBigUInt64LE(40),BigInt(expected));
  assert.equal(raw.readBigUInt64LE(48),BigInt(raw.length-72));
  if(expected) assert.equal(raw.length,72);
  return raw.subarray(72);
}
try {
  const file = path.join(work,'echo');
  execFileSync(resolveObrc(repo),[path.join(import.meta.dirname,'StreamEcho.obr'),'-I',path.join(repo,'Compiler/ObrCompiler/lib'),
    '-I',path.join(repo,'ZerOS-PRO/Hardware/Memory'),'-o',file]);
  const image = fs.readFileSync(file);
  const create = () => submit(1,Buffer.concat([words(16777216,image.length),image]),8);
  const [a,b,c] = await Promise.all([create(),create(),create()]);
  const run = (id,data,room=16+data.length,expected=0) => submit(2,Buffer.concat([id,words(data.length),data]),room,deadline(),expected);
  const one = Buffer.from([0,255,240,128,65]);
  const two = Buffer.from('独立输入');
  const [x,y] = await Promise.all([run(a,one),run(b,two)]);
  assert.deepEqual(x,Buffer.concat([words(42,one.length),one]));
  assert.deepEqual(y,Buffer.concat([words(42,two.length),two]));
  await run(c,two,16,6);
  await run(c,two,32,9);
  const replay = frame(3,a,24);
  assert.equal((await slot.Offer(port,replay,96)).status,0);
  assert.notEqual((await slot.Offer(port,replay,96)).status,0);
  const pointer = frame(3,a,24); pointer.writeBigUInt64LE(8n,56);
  assert.notEqual((await slot.Offer(port,pointer,96)).status,0);
  await Promise.all([a,b,c].map(id=>submit(4,id,0)));
  await submit(3,a,24,0n,9);
  console.log('ZSP2: binary stdin/stdout isolation, RESOURCE without replay, remote framing and stale job passed');
} finally { fs.rmSync(work,{recursive:true,force:true}); }
