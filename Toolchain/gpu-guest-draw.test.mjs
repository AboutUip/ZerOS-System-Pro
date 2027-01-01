/* Run compiled ZCP3/Obr GPU wrappers against the real software accelerator. */
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
import { bundle, compile, ram, repo, runtimeSource } from "./zcp3-migration-fixture.mjs";

const { ZbinRuntime, gpu, stageBytes } = await bundle(`${runtimeSource}
  import { ZerOS as Accel } from './ZerOS-PRO/Hardware/Gpu/Bootstrap/SoftwareAccel';
  import { ZerOS as Font } from './ZerOS-PRO/Hardware/Gpu/Font/FontBytes';
  export const gpu = Accel.Hardware.Gpu;
  export const stageBytes = Font.Hardware.Gpu.stageFontBytes;`);

const base = 0x80000000;
const { bytes, debug } = compile(`#VERSION 2
import memory;
import obr.gpu;

deRfun vertex(long at, long x, long y, long u, long v): void {
  memory::store32(x, at);
  memory::store32(y, at + 4L);
  memory::store32(u, at + 12L);
  memory::store32(v, at + 16L);
  memory::store32(-1L, at + 20L);
}

deRfun instance(long at, long x, long color): void {
  memory::store32(x, at);
  memory::store32(1082130432L, at + 4L);
  memory::store32(1065353216L, at + 8L);
  memory::store32(1065353216L, at + 12L);
  memory::store32(color, at + 16L);
}

deRfun main(): int {
  long texture = ${base}L;
  long vertices = texture + 64L;
  long indices = texture + 160L;
  gpu::accel(3L, 0.0, 0.0, 0.0, 1.0);
  gpu::accel(5L, 1.0, 0.0, 0.0, 0.0);
  memory::store32(4278190335L, texture);
  memory::store32(4278255360L, texture + 4L);
  memory::store32(4294901760L, texture + 8L);
  memory::store32(-1L, texture + 12L);
  long id = obr::gpu::texture(2L, 2L, texture * 8L, 0L);
  if (id < 1L) return 1;
  memory::store32(0L, indices);
  memory::store32(1L, indices + 4L);
  memory::store32(2L, indices + 8L);
  long lo = 1082130432L;
  long hi = 1114636288L;
  long one = 1065353216L;
  long i = 0L;
  long far = 50L;
  while (i < 2L) {
    vertex(vertices, lo, lo, 0L, 0L);
    vertex(vertices + 24L, hi, lo, one, 0L);
    vertex(vertices + 48L, lo, hi, 0L, one);
    if (obr::gpu::triangles(vertices * 8L, indices * 8L, 3L, 3L, id) != 0L) return 2;
    if (obr::gpu::pixel(10L, 10L) != 16711680L) return 3;
    if (obr::gpu::pixel(far, 10L) != 65280L) return 4;
    if (obr::gpu::pixel(10L, far) != 255L) return 5;
    if (obr::gpu::pixel(far, far) != 0L) return 6;
    gpu::accel(5L, 1.0, 0.0, 0.0, 0.0);
    lo = lo + 8388608L;
    hi = hi + 8388608L;
    far = far * 2L;
    i = i + 1L;
  }
  vertex(vertices, 0L, 0L, 0L, 0L);
  vertex(vertices + 24L, 1090519040L, 0L, one, 0L);
  vertex(vertices + 48L, 0L, 1090519040L, 0L, one);
  instance(indices + 12L, 1082130432L, 4278190335L);
  instance(indices + 36L, 1101004800L, 4294901760L);
  if (obr::gpu::instances(vertices * 8L, indices * 8L, 3L, 3L, 2L, 0L) != 0L) return 7;
  if (obr::gpu::pixel(5L, 5L) != 16711680L) return 8;
  if (obr::gpu::pixel(21L, 5L) != 255L) return 9;
  if (obr::gpu::pixel(15L, 5L) != 0L) return 10;
  return 0;
}`, [path.join(repo, "Compiler/ObrCompiler/lib/obr/gpu.obr")]);

const view = createRequire(import.meta.url)("../Compiler/ObrLanguageTools/codecs/zbinView.js");
const preview = view.formatZbinText(bytes, debug);
assert.match(preview, /ZBIN format=1 kind=1\(executable\)/);
assert.match(preview, /ZCP3 disassembly/);
assert.match(preview, /:\s*platform\b/, "GPU wrappers use instruction 56");

const pixels = [];
const requests = [];
let pending = null;
const asFloat = (value) => {
  const word = Buffer.alloc(8);
  word.writeBigUInt64LE(value);
  return word.readDoubleLE();
};
gpu.resize(128, 128);
const installed = new ZbinRuntime({ extraMappings: [ram(base, Buffer.alloc(4096))], platform: {
  svc() { assert.fail("GPU operations must not enter the Wire hook"); },
  platformCall(group, operation, args, core, address) {
    assert.deepEqual([group, operation, args.length], [3n, 1n, 5]);
    assert.equal(pending, null, "the waiting instruction is submitted only once");
    pending = { address, words: [...args], retired: core.state().retired };
    return null;
  },
} }).loadExecutable(bytes, { supervisor: true });

let result;
for (let request = 0; request < 32; request += 1) {
  result = installed.runSlice(20000);
  if (result.kind !== "service-wait") break;
  assert.ok(pending);
  const call = installed.core.pendingPlatformCall;
  assert.ok(call);
  assert.equal(call.address, pending.address);
  assert.deepEqual(call.args, pending.words);
  assert.equal(result.state.retired, pending.retired, "waiting instruction has not retired yet");
  const stillWaiting = installed.runSlice(1);
  assert.equal(stillWaiting.kind, "service-wait");
  assert.equal(stillWaiting.state.retired, pending.retired);
  assert.equal(installed.core.pendingPlatformCall, call);
  const [opcode, ...args] = pending.words;
  const op = Number(opcode);
  requests.push(op);
  const [a, b, c, d] = args.map(asFloat);
  if (op === 46) {
    assert.deepEqual([b, c, d], [2, 2, 0]);
    stageBytes(installed.readMemory(BigInt(a / 8), b * c * 4));
  } else if (op === 47 || op === 49) {
    const vertexBytes = (c % 1048576) * 24;
    const indexBytes = Math.floor(c / 1048576) * 4;
    const instanceBytes = op === 49 ? Math.floor(d / 1048576) * 24 : 0;
    stageBytes(Buffer.concat([
      installed.readMemory(BigInt(a / 8), vertexBytes),
      installed.readMemory(BigInt(b / 8), indexBytes + instanceBytes),
    ]));
  }
  const reply = BigInt(await gpu.accel(op, ...args));
  if (op === 48) pixels.push(Number(reply));
  installed.core.completePlatformCall(call, reply);
  pending = null;
}
assert.equal(result.kind, "halt", result.fault?.message);
assert.equal(pending, null);
assert.equal(installed.core.pendingPlatformCall, null);
assert.equal(installed.core.getRegister(0), 0n);
assert.deepEqual(requests, [3, 5, 46, 47, 48, 48, 48, 48, 5, 47, 48, 48, 48, 48, 5, 49, 48, 48, 48]);
assert.deepEqual(pixels, [0xff0000, 0xff00, 0xff, 0, 0xff0000, 0xff00, 0xff, 0, 0xff0000, 0xff, 0]);
assert.equal(installed.core.state().faulted, false);
console.log("gpu-guest-draw: compiler ZBIN, supervisor platform calls and software GPU; textured/scaled/instanced readback (11 pixels)");
