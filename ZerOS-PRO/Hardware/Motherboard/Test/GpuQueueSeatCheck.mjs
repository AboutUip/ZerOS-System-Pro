/** Independently check the production seat's byte spans, device credit and reset. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
const {build} = createRequire(import.meta.url)('../../../../Toolchain/node_modules/esbuild/lib/main.js');
const {outputFiles} = await build({
  entryPoints: [path.resolve(import.meta.dirname, '../Seat/GpuQueueSeat.ts')],
  bundle:true, write:false, format:'esm', platform:'node', target:'node22',
});
const {GpuQueueSeat} = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const input = new Uint8Array(16);
const view = new DataView(input.buffer);
view.setBigUint64(0, 1n, true);
view.setBigUint64(8, 4096n, true);
let reads = 0, writes = 0, attention = 0;
const seat = new GpuQueueSeat({
  readByteSpan(address, length) {
    assert.equal(address, 65537n);
    assert.equal(length, 16);
    reads++;
    return input.slice();
  },
  writeByteSpan(address, data) {
    assert.equal(address, 131073n);
    assert.equal(data.length, 16);
    assert.equal(new DataView(data.buffer, data.byteOffset).getBigUint64(0, true), 0n);
    writes++;
  },
}, () => { attention++; });
assert.equal(seat.transfer(1n,1n,0n,0n),0n);
for(const action of [2n,3n]) {
  for (const address of [-1n,0n,0xfffffffffffffff0n,2n ** 40n]) assert.equal(seat.transfer(action,1n,address,16n),-14n);
  for (const size of [0n,7n,65537n]) assert.equal(seat.transfer(action,1n,65537n,size),-22n);
}
assert.deepEqual([reads,writes,attention],[0,0,0]);
assert.equal(seat.transfer(2n,1n,65537n,16n),0n);
view.setBigUint64(0, 999n, true);
assert.equal(seat.transfer(3n,1n,131073n,16n),-11n);
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(attention,1);
assert.equal(seat.transfer(3n,1n,0n,16n),-14n);
assert.equal(seat.transfer(3n,1n,131073n,8n),-34n);
assert.equal(seat.transfer(3n,1n,131073n,65536n),16n);
assert.deepEqual([reads,writes],[1,1]);
assert.equal(seat.transfer(4n,1n,0n,0n),0n);
assert.equal(attention,2);
assert.equal(seat.transfer(3n,1n,131073n,16n),-9n);
assert.equal(seat.transfer(1n,2n,0n,0n),0n);
assert.equal(seat.transfer(2n,2n,65537n,16n),0n);
seat.reset();
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(attention,3);
assert.equal(seat.transfer(3n,2n,131073n,16n),-9n);
assert.equal(seat.transfer(1n,1n,0n,0n),0n);
assert.deepEqual([reads,writes],[2,1]);
console.log('GPU queue seat: byte spans, invalid destinations, credit, close, attention and reset passed');
