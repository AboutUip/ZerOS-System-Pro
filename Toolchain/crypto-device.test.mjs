// Cross-check the actual provider against RFC 7748, NIST GCM and Node signatures.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { constants, createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';

const entry = fileURLToPath(new URL('../ZerOS-PRO/Hardware/Crypto/ActiveProvider/Provider.ts', import.meta.url));
const built = await build({entryPoints:[entry], bundle:true, write:false, format:'esm'});
const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].contents).toString('base64'));
const device = ZerOS.Hardware.Crypto.ActiveCryptoProvider;
const empty = Buffer.alloc(0);
function frame(op, key, aux, data) {
  const header = Buffer.alloc(16);
  [op, key.length, aux.length, data.length].forEach((v,i) => header.writeUInt32LE(v,i*4));
  return Buffer.concat([header,key,aux,data]);
}
async function run(input, expected, limit = 65536) {
  const {status, bytes} = await device.Offer(input, limit);
  if (typeof expected === 'number') {
    assert.equal(status, expected);
    assert.equal(bytes.length, 0);
  } else {
    assert.equal(status, 0);
    assert.deepEqual(Buffer.from(bytes), expected);
  }
}
const hex = s => Buffer.from(s, 'hex');
const secret = hex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
const point = Buffer.alloc(32);
point[0] = 9;
await run(frame(1,secret,empty,point), hex('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a'));
await run(frame(1,secret,empty,Buffer.alloc(32)), 13);
const key = Buffer.alloc(16), iv = Buffer.alloc(12), plain = Buffer.alloc(16);
const sealed = hex('0388dace60b6a392f328c2b971b2fe78ab6e47d42cec13bdf53a67b21257bddf');
await run(frame(2,key,iv,plain), sealed);
const emptyTag = hex('58e2fccefa7e3061367f1d57a4e7455a');
await run(frame(2,key,iv,empty), emptyTag, 16);
await run(frame(3,key,iv,emptyTag), empty, 0);
await run(frame(3,key,iv,Buffer.alloc(16)), 13, 0);
await run(frame(2,key,iv,plain), 22, 31);
await run(frame(3,key,iv,sealed), plain);
await run(frame(3,key,Buffer.alloc(13),sealed), 13);
sealed[31] ^= 1;
await run(frame(3,key,iv,sealed), 13);
await run(frame(4,key,empty,point), createHmac('sha256',key).update(point).digest());
await run(frame(5,empty,empty,Buffer.from('abc')),hex('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));
await run(frame(99,key,empty,point), 95);
await run(frame(2,key,iv,plain).subarray(1), 22);
await run(Buffer.alloc(65537), 22);
for (const [family, curve] of [[0,null],[1,null],[2,'prime256v1'],[3,'secp384r1']]) {
  const { privateKey, publicKey } = curve ? generateKeyPairSync('ec',{namedCurve:curve}) : generateKeyPairSync('rsa',{modulusLength:2048});
  const spki = publicKey.export({type:'spki',format:'der'});
  for (const [index, bits] of [256,384,512].entries()) {
    const opts = family === 1 ? {padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:bits/8} : {dsaEncoding:'ieee-p1363'};
    const sig = sign(`sha${bits}`, point, {key:privateKey,...opts});
    const op = 10 + family*3 + index;
    await run(frame(op,spki,sig,point),Buffer.of(1));
    if (family === 1) {
      const wrongSalt = sign(`sha${bits}`, point, {key:privateKey,...opts,saltLength:0});
      await run(frame(op,spki,wrongSalt,point),13);
    }
    sig[0] ^= 1;
    await run(frame(op,spki,sig,point),13);
  }
}
