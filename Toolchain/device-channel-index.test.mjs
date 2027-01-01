// Exercise the real Obr DeviceBus/InputHub at the supervisor boundary. Reuse
// the existing isolated fixture's process/console adapter; no guest root loads.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repo = fileURLToPath(new URL('../', import.meta.url));
const compiler = path.resolve(process.env.OBRC || path.join(repo, 'Compiler/ObrCompiler',
  process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const preferredTemp = path.join(os.tmpdir(), 'opencode');
const work = fs.mkdtempSync(path.join(fs.existsSync(preferredTemp) ? preferredTemp : os.tmpdir(), 'device-channel-index-'));
const drv = 'ZerOS-PRO/Kernel/Drv';
const modules = ['devicebus', 'inputhub', 'devicegrid', 'netchannel', 'gpuqueue', 'cryptodev'];
const includes = ['Compiler/ObrCompiler/lib', 'ZerOS-PRO/Hardware/Memory', 'ZerOS-PRO/Hardware/Motherboard',
  drv, 'ZerOS-PRO/Kernel/Proc', 'ZerOS-PRO/Kernel/Fs', 'ZerOS-PRO/Kernel/Fs/vfs',
  'ZerOS-PRO/Kernel/Sched', 'ZerOS-PRO/Kernel/Mm', 'ZerOS-PRO/Kernel/Sys', 'Driver/Display'];

const { outputFiles } = await build({ stdin: {
  contents: 'export { ZerOS } from "./ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime";', resolveDir: repo,
}, bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const base = 84500000;
const bus = 88080848 - base;
const control = 88750000 - base;
const hostSequence = bus + 24;
const slotCount = 16;
const slotBase = slot => bus + 128 + slot * 512;
const ringBase = slot => bus + 16384 + slot * 12288;
const reader = 80;

function store(page, address, ...values) {
  values.forEach((value, index) => page.writeBigInt64LE(BigInt(value), address + index * 8));
}

function fixture(image) {
  const page = Buffer.alloc(4500000);
  const buffer = page.subarray(control + 64);
  const slotReads = Array(slotCount).fill(0);
  store(page, bus, 0x32534244, 1, slotCount, 0);
  const bridge = {
    kind: 'bridge', readable: true, writable: true, start: BigInt(base), length: BigInt(page.length),
    read(address, width) {
      const offset = Number(address);
      if (offset >= slotBase(0) && offset < slotBase(slotCount)) {
        slotReads[Math.floor((offset - slotBase(0)) / 512)]++;
      }
      return width === 8 ? page.readBigUInt64LE(offset) : BigInt(page.readUIntLE(offset, width));
    },
    write(address, value, width) {
      const offset = Number(address);
      if (width === 8) page.writeBigUInt64LE(BigInt.asUintN(64, value), offset);
      else page.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), offset, width);
    },
    readBytes: (address, count) => page.subarray(Number(address), Number(address) + Number(count)),
    writeBytes: (address, bytes) => page.set(bytes, Number(address)),
    moveBytes(from, to, count) { page.copyWithin(Number(to), Number(from), Number(from + count)); return true; },
  };
  const { core } = new ZerOS.Hardware.Cpu.ZbinRuntime({ extraMappings: [bridge] })
    .loadExecutable(image, { supervisor: true });
  let retired = 0;
  function call(command, pid = reader, a = 0, b = 0) {
    store(page, control, command, pid, a, b, -999);
    const result = core.runSlice(10_000_000);
    assert.equal(result.kind, 'yield', `command ${command}: ${result.fault?.message}`);
    const answer = Number(page.readBigInt64LE(control + 32));
    assert.notEqual(answer, -999, `command ${command} did not return`);
    retired = result.state.retired;
    return answer;
  }
  function slot(slot, generation, live = true, notify = true) {
    store(page, slotBase(slot), generation, live ? 1 : 0, live ? 1 : 0);
    for (const ring of [ringBase(slot), ringBase(slot) + 4224]) store(page, ring, 0, 0, generation, 0);
    if (notify) store(page, hostSequence, page.readBigInt64LE(hostSequence) + 1n);
  }
  function publisher(slot, generation, pid, kind) {
    assert.equal(call(1, pid, slot, generation), 0);
    assert.equal(call(2, pid, kind === 0 ? 3 : 1, kind), 0);
    const source = call(22, pid, 1, kind === 0 ? 3 : 1);
    assert.ok(source > 0);
    const sink = kind === 0 ? 0 : call(22, pid, kind + 1, 2);
    if (kind !== 0) assert.ok(sink > 0);
    return { source, sink, pid, kind };
  }
  function frame(device, sequence) {
    const words = device.kind === 1 ? [sequence, 0, 1, 37, 1, 0, 0] : [sequence, 0, 1, 1, 1, -5, 2, 3, 4, 0, 0, 7];
    store(buffer, 0, ...words);
    const size = words.length * 8;
    return { size, status: call(8, device.pid, device.sink, size) };
  }
  return { call, page, buffer, slot, slotReads, publisher, frame, retired: () => retired };
}

function stablePolls(env) {
  const { call, slotReads } = env;
  slotReads.fill(0);
  const start = env.retired();
  for (let i = 0; i < 32; i++) assert.equal(call(20), 0);
  assert.deepEqual(slotReads, Array(slotCount).fill(0), 'steady-state pump rechecked physical slots');
  return env.retired() - start;
}

function workload(image) {
  const env = fixture(image);
  const { call, slot, slotReads, publisher, frame, buffer } = env;
  slot(0, 1);
  const devices = [publisher(0, 1, 42, 1)];
  const raw = call(22, reader, 4, 1);
  assert.ok(raw > 0);
  assert.equal(call(7, reader, raw, 32), 32);
  assert.equal(buffer.readBigInt64LE(), 3n);
  call(20); // consume setup's hotplug notification before measuring stable polls
  const single = stablePolls(env);
  for (let i = 1; i < slotCount; i++) {
    slot(i, 1);
    devices.push(publisher(i, 1, 42 + 64 * i, i % 2 + 1));
  }
  call(20);
  const full = stablePolls(env);
  assert.equal(full, single, 'idle pump cost scaled with the active publisher count');
  assert.ok(full <= 25_000, `idle pump regressed to ${full} instructions per 32 polls`);
  assert.equal(call(5, reader, 1), 8);
  assert.equal(call(5, reader, 2), 8);

  const start = env.retired();
  for (let sequence = 1; sequence <= 2; sequence++) {
    for (const [slot, device] of devices.entries()) {
      slotReads.fill(0);
      const { size, status } = frame(device, sequence);
      assert.equal(status, size);
      assert.equal(call(20), 0);
      assert.equal(call(18, reader, raw, 1), 1);
      assert.equal(call(13, reader, raw, 0), 65624);
      assert.equal(call(7, reader, raw, 65624), size + 32);
      assert.equal(buffer.readBigInt64LE(), BigInt(device.kind));
      assert.equal(buffer.readBigInt64LE(32), BigInt(sequence));
      assert.equal(call(7, reader, raw, 65624), -11);
      assert.ok(slotReads[slot] > 0, 'I/O did not check the selected slot');
      assert.equal(slotReads.filter((reads, other) => other !== slot && reads > 0).length, 0,
        'I/O read an unrelated physical slot');
    }
  }
  const retired = env.retired() - start;
  assert.ok(retired <= 550_000, `32-frame workload regressed to ${retired} instructions`);
  return { idlePolls: 32, idleOneRetired: single, idleSixteenRetired: full,
    keyboardFrames: 16, pointerFrames: 16, frameWorkloadRetired: retired };
}

function lifecycle(image) {
  const { call, page, buffer, slot, publisher, frame } = fixture(image);
  slot(0, 17);
  slot(1, 25);
  const key = publisher(0, 17, 42, 1);
  const pointer = publisher(1, 25, 106, 2);
  const raw = call(22, reader, 4, 1);
  assert.equal(call(7, reader, raw, 32), 32);
  assert.equal(frame(key, 1).status, 56);
  assert.equal(frame(pointer, 1).status, 96);
  slot(15, 7); // unrelated host change does not flush the queue or revoke anything
  assert.equal(call(20), 0);
  assert.equal(call(7, reader, raw, 216), 216);
  assert.deepEqual([buffer.readBigInt64LE(), buffer.readBigInt64LE(88)], [1n, 2n]);
  const oldSource = buffer.readBigInt64LE(16);

  assert.equal(frame(key, 2).status, 56);
  slot(0, 18, false, false); // slot changed, publication sequence not yet visible
  assert.equal(call(7, reader, raw, 128), 32);
  assert.equal(buffer.readBigInt64LE(), 5n);
  assert.equal(call(7, reader, raw, 128), -11);
  assert.ok(frame(key, 3).status < 0);
  assert.ok(call(7, key.pid, key.source, 1) < 0);
  slot(0, 19); // coalesced remove/reinsert with no intervening pump
  assert.equal(call(20), 0);
  assert.equal(call(5, reader, 1), 0);
  assert.equal(call(5, reader, 2), 1);
  assert.equal(call(1, key.pid, 0, 19), -9, 'detached driver must remain restricted');
  assert.equal(call(3, key.pid), 0);
  assert.equal(call(1, key.pid, 0, 17), -9);
  const fresh = publisher(0, 19, key.pid, 1);
  assert.ok(frame(key, 3).status < 0, 'old sink revived after reuse');
  assert.equal(call(8, pointer.pid, fresh.sink, 56), -13, 'other publisher used the new sink');
  assert.equal(frame(fresh, 1).status, 56);
  assert.equal(call(7, reader, raw, 128), 88);
  assert.notEqual(buffer.readBigInt64LE(16), oldSource, 'reused endpoint reported the old publisher handle');

  assert.equal(frame(fresh, 2).status, 56);
  store(page, ringBase(0), 12, 0, 19, 1);
  assert.equal(call(7, fresh.pid, fresh.source, 1), -75);
  assert.equal(page.readBigInt64LE(ringBase(0) + 8), 12n, 'overflow discarded the unread suffix');
  assert.equal(call(7, reader, raw, 128), 32);
  assert.equal(buffer.readBigInt64LE(), 5n);
  assert.equal(frame(fresh, 3).status, 56);
  assert.equal(call(7, reader, raw, 128), 88);
  assert.equal(frame(fresh, 5).status, 56);
  assert.equal(call(7, reader, raw, 128), 120);
  assert.deepEqual([buffer.readBigInt64LE(), buffer.readBigInt64LE(32), buffer.readBigInt64LE(64)], [5n, 1n, 5n]);
  for (let sequence = 6; sequence < 70; sequence++) assert.equal(frame(fresh, sequence).status, 56);
  assert.equal(frame(fresh, 70).status, -11, 'full queue must backpressure complete records');
  assert.equal(call(7, reader, raw, 88), 88);
  assert.equal(frame(fresh, 70).status, 56, 'retry after a read must fit without a sequence gap');
  assert.equal(call(7, reader, raw, 65624), 64 * 88);
  assert.equal(buffer.readBigInt64LE(63 * 88 + 32), 70n);
  assert.equal(frame(fresh, 71).status, 56);
  slot(0, 20); // event-driven loss even without a subsequent publisher operation
  assert.equal(call(20), 0);
  assert.equal(call(5, reader, 1), 0);
  assert.equal(call(7, reader, raw, 128), 32);
  assert.equal(buffer.readBigInt64LE(), 5n);

  assert.equal(frame(pointer, 2).status, 96);
  store(page, control - 56, pointer.pid); // fixture changes incarnation with the same PID
  assert.equal(call(7, reader, raw, 128), 32);
  assert.equal(buffer.readBigInt64LE(), 5n);
  assert.equal(call(5, reader, 2), 0);
  assert.ok(frame(pointer, 3).status < 0);
}

function descriptorReuse(image) {
  const { call, page, buffer, slot, publisher } = fixture(image);
  slot(0, 1);
  const echo = publisher(0, 1, 42, 0);
  const old = call(22, reader, 4, 1);
  assert.equal(call(7, reader, old, 32), 32);
  assert.equal(call(21, reader, 1), 1);
  assert.equal(call(21, reader, 0), 0);
  assert.equal(call(6, echo.pid, echo.source), 0);
  // Force the old and fresh application descriptors into the same index bucket.
  for (let i = 0; i < 63; i++) {
    const fd = call(22, echo.pid, 1, 3);
    assert.ok(fd > 0);
    assert.equal(call(6, echo.pid, fd), 0);
  }
  const fresh = call(22, reader, 4, 1);
  assert.equal(fresh - old, 64 * 2 ** 32);
  assert.equal(call(7, 87, fresh, 32), -9);
  assert.equal(call(7, reader, old, 32), 32);
  assert.equal(buffer.readBigInt64LE(), 4n);
  assert.equal(call(7, reader, old, 32), -9);
  assert.equal(call(7, reader, fresh, 32), 32);
  assert.equal(buffer.readBigInt64LE(), 3n);
  store(page, control - 32, reader); // session changes with descriptor and incarnation intact
  assert.equal(call(7, reader, fresh, 32), 32);
  assert.equal(buffer.readBigInt64LE(), 4n);
  assert.equal(call(7, reader, fresh, 32), -9);
}

try {
  const file = path.join(work, 'device-channel-index.zbin');
  const compilation = spawnSync(compiler, ['--heap-bytes', '4194304', 'Toolchain/fixtures/kabi-device.obr',
    'Toolchain/fixtures/kabi-device-gpu.obr', 'ZerOS-PRO/Kernel/Fs/keyboard.obr', 'ZerOS-PRO/Kernel/Fs/congrid.obr',
    ...modules.map(module => `${drv}/${module}.obr`), ...includes.flatMap(dir => ['-I', dir]), '-o', file],
  { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(compilation.status, 0, `${compilation.error ?? ''}\n${compilation.stdout}\n${compilation.stderr}`);
  const image = fs.readFileSync(file);
  assert.equal(image.subarray(0, 4).toString(), 'ZBIN');
  console.log(JSON.stringify({ imageSha256: createHash('sha256').update(image).digest('hex'), ...workload(image) }));
  lifecycle(image);
  descriptorReuse(image);
  console.log('Device channel index: unrelated slot, coalesced hotplug, PID reuse, overflow, descriptor collision, focus and subject passed');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
