import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { compileCheck, loadHardware, p, repo } from './Build/CheckRuntime.mjs';
import { kernelSources } from './Build/Plan.mjs';

const kernel = path.join(p.product, 'Kernel');
const driver = path.join(kernel, 'Drv');
globalThis.postMessage ??= () => {};
const { Runtime, Entropy, Config, Seat } = await loadHardware({
  Entropy: 'Entropy/Host/TrngDevice', Config: 'Entropy/Config/EntropyConfig',
  Seat: 'Motherboard/Seat/EntropySeat',
});
const { seatEntropy, routeEntropyAccess } = Seat.Hardware.Motherboard;
seatEntropy();
const { BarBaseBytes, BarSizeBytes } = Config.Hardware.Entropy;
const { createTrngDevice } = Entropy.Hardware.Entropy;
assert.equal(BarBaseBytes % 4096, 0);
const physical = offset => (BigInt(BarBaseBytes) + offset) * 8n;
for (const [offset, bits] of [[0n, 64], [1n, 32], [0n, 16], [0n, 8]]) {
  for (const writing of [true, false]) {
    const invalid = routeEntropyAccess(physical(offset), bits, writing, 0n);
    assert.ok(invalid.hit && !invalid.ok);
  }
}
assert.equal(routeEntropyAccess(physical(BigInt(BarSizeBytes)), 32, false, 0n).hit, false);
const images = ['--zcp3-opt', '--no-zcp3-opt'].map(flag => compileCheck('mmio', [
  path.join(repo, 'Toolchain/fixtures/kabi-device-mmio.obr'), path.join(driver, 'rng.obr'),
  ...['zbar', 'zdma', 'ziommu'].map(name => path.join(driver, name + '.obr')),
  path.join(kernel, 'Fs/inputwire.obr'),
], [flag, '-I', driver, '-I', path.join(kernel, 'Fs'), '-I', path.join(kernel, 'Mm'), '-I', p.memory]));
const plan = kernelSources(repo, { root: os.tmpdir() });
const supervisor = compileCheck('mmio-kernel', [
  path.join(repo, 'Toolchain/fixtures/kabi-device-mmio.obr'), path.join(kernel, 'Test/probe.obr'),
  ...plan.sources.filter(source => path.basename(source) !== 'start.obr'),
], ['--heap-bytes', '33554432', ...plan.includes.flatMap(folder => ['-I', folder])]);

function run(image, mode) {
  const trng = createTrngDevice(mode === 'stuck' ? { source: { pull(words) { words.fill(0); return words.length; } } } : {});
  assert.equal(trng.read(0, 64).ok, false);
  assert.equal(trng.read(1, 32).ok, false);
  const log = [];
  const bar = { kind: 'bridge', start: BigInt(BarBaseBytes), length: BigInt(BarSizeBytes), readable: true, writable: true,
    read(at, width) {
      assert.equal(width, 4); assert.equal(at % 4n, 0n);
      const result = mode === 'good' ? routeEntropyAccess(physical(at), 32, false, 0n) : trng.read(Number(at), 32);
      assert.ok(result.ok);
      log.push(['read', Number(at), at === 4128n ? 'DATA' : Number(result.value)]);
      if (mode === 'absent' && at === 0n) return 0n;
      if (mode === 'short' && at === 4124n) return 9n;
      return BigInt.asUintN(32, BigInt(result.value));
    },
    write(at, value, width) {
      assert.equal(width, 4); assert.equal(at % 4n, 0n);
      log.push(['write', Number(at), Number(value)]);
      const result = mode === 'good' ? routeEntropyAccess(physical(at), 32, true, value) : trng.write(Number(at), 32, Number(value));
      assert.ok(result.ok);
    },
  };
  const ram = (start, memory) => ({ kind: 'ram', start: BigInt(start), memory, readable: true, writable: true, executable: false });
  const scratch = Buffer.alloc(2048, 0xa5), keyboard = Buffer.alloc(128), pointer = Buffer.alloc(128), mailbox = Buffer.alloc(24);
  const runtime = new Runtime.Hardware.Cpu.ZbinRuntime({ addressSpace: { start: 1n << 40n, end: (1n << 40n) + (1n << 32n) },
    extraMappings: [bar, ram(78752000, scratch),
    ram(84500000, keyboard), ram(87687504, pointer), ram(67239936 + 1672, mailbox)] });
  const installed = runtime.loadExecutable(image, { supervisor: true });
  const result = installed.core.runSlice(10000000);
  assert.equal(result.kind, 'halt', `${result.fault?.message}: ${result.fault?.address}`);
  const code = Number(BigInt.asIntN(32, installed.core.getRegister(0)));
  assert.equal(code, mode === 'good' ? 0 : -5, `${mode}: ${JSON.stringify(log)}`);
  assert.equal(keyboard.readBigUInt64LE(0), 0x32504b5an);
  assert.equal(pointer.readBigUInt64LE(0), 0x3250505an);
  assert.equal(keyboard.readBigUInt64LE(16), 4096n);
  assert.equal(keyboard.readBigUInt64LE(24), 65536n);
  assert.equal(pointer.readBigUInt64LE(16), 4096n);
  assert.equal(pointer.readBigUInt64LE(24), 32n);
  assert.equal(keyboard.readBigUInt64LE(32), 1n);
  assert.equal(pointer.readBigUInt64LE(32), 1n);
  assert.equal(mailbox.readBigUInt64LE(), 67980040n);
  assert.equal(log.filter(([, at]) => at === 4128).length, mode === 'good' ? 10 : 0);
  if (mode === 'good') {
    assert.deepEqual(log.slice(0, 9).map(([op, at]) => [op, at]), [
      ['read', 4], ['read', 4100], ['read', 0], ['read', 4096], ['read', 4104],
      ['read', 4112], ['write', 4108], ['read', 4112], ['read', 4124],
    ]);
    assert.equal(log[6][2], 1, 'enable the physical TRNG before reading the FIFO');
    assert.equal(log[7][2] & 0x25, 1, 'ready, without health or device errors');
    assert.ok(log[8][2] >= 10);
    assert.ok(log.slice(9).every(([op, at]) => op === 'read' && at === 4128));
  }
  assert.equal(scratch[999], 0xa5); assert.equal(scratch[1065], 0xa5);
  if (mode !== 'good') assert.ok(scratch.subarray(1000, 1065).every(byte => byte === 0xa5));
  return code;
}
for (const image of images) {
  const codes = ['good', 'stuck', 'short', 'absent'].map(mode => run(image, mode));
  console.log('C5 byte TRNG / input rings: good, stuck, short, absent', codes);
}
assert.equal(run(supervisor, 'good'), 0);
console.log('Full kernel source set with probe entry, high image addresses, real EntropySeat: rngInit=0, 10 DATA reads');
