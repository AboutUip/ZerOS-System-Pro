// Replay actual kind-3 drivers against real supervisor channel code in ZCP3.
// The adapter supplies mailbox bytes and dispatches SQ/CQ to the fixture.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repo = fileURLToPath(new URL('../', import.meta.url));
const compiler = path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc');
const preferred = path.join(os.tmpdir(), 'opencode');
const work = fs.mkdtempSync(path.join(fs.existsSync(preferred) ? preferred : os.tmpdir(), 'device-input-burst-'));
const baselineArg = process.argv[2];
const baseline = baselineArg && path.resolve(baselineArg);
const drv = 'ZerOS-PRO/Kernel/Drv';
const includes = ['Compiler/ObrCompiler/lib', 'ZerOS-PRO/Hardware/Memory', 'ZerOS-PRO/Hardware/Motherboard',
  drv, 'ZerOS-PRO/Kernel/Proc', 'ZerOS-PRO/Kernel/Fs', 'ZerOS-PRO/Kernel/Fs/vfs',
  'ZerOS-PRO/Kernel/Sched', 'ZerOS-PRO/Kernel/Mm', 'ZerOS-PRO/Kernel/Sys', 'Driver/Display'];

const { outputFiles } = await build({ stdin: {
  contents: 'export { ZerOS } from "./ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime";', resolveDir: repo,
}, bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const Runtime = ZerOS.Hardware.Cpu.ZbinRuntime;
const base = 84500000;
const bus = 88080848 - base;
const control = 88750000 - base;
const deviceSlot = bus + 128 + 5 * 512;
const ring = bus + 16384 + 5 * 12288;
const capacity = 4096;
const driverPid = 42;
const readerPid = 80;
const threadBase = 500000000n;
const readWord = (data, offset = 0) => Number(data.readBigInt64LE(offset));

function words(...values) {
  const out = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => out.writeBigInt64LE(BigInt(value), index * 8));
  return out;
}

function buildImage(name, files, flags) {
  const output = path.join(work, `${name}.zbin`);
  const run = spawnSync(compiler, [...files, ...flags, ...includes.flatMap(dir => ['-I', dir]), '-o', output],
    { cwd: repo, encoding: 'utf8', windowsHide: true });
  assert.equal(run.status, 0, `${run.error ?? ''}\n${run.stdout}\n${run.stderr}`);
  return fs.readFileSync(output);
}

function supervisor(image, kind, start) {
  const page = Buffer.alloc(4500000);
  const buffer = page.subarray(control + 64);
  words(0x32534244, 1, 16, 1).copy(page, bus);
  words(17, 1, 1).copy(page, deviceSlot);
  words(start, start, 17, 0).copy(page, ring);
  const bridge = {
    kind: 'bridge', readable: true, writable: true, start: BigInt(base), length: BigInt(page.length),
    read(offset, width) { return width === 8 ? page.readBigUInt64LE(Number(offset)) : BigInt(page.readUIntLE(Number(offset), width)); },
    write(offset, value, width) {
      if (width === 8) page.writeBigUInt64LE(BigInt.asUintN(64, value), Number(offset));
      else page.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), Number(offset), width);
    },
    readBytes: (offset, size) => page.subarray(Number(offset), Number(offset + size)),
    writeBytes: (offset, bytes) => page.set(bytes, Number(offset)),
    moveBytes(from, to, size) { page.copyWithin(Number(to), Number(from), Number(from + size)); return true; },
  };
  const { core } = new Runtime({ extraMappings: [bridge] }).loadExecutable(image, { supervisor: true });
  let retired = 0;
  function call(op, a = 0, b = 0, pid = driverPid) {
    words(op, pid, a, b, -999).copy(page, control);
    const result = core.runSlice(10_000_000);
    assert.equal(result.kind, 'yield', `supervisor op ${op}: ${result.fault?.message}`);
    retired = result.state.retired;
    const answer = readWord(page, control + 32);
    assert.notEqual(answer, -999);
    return answer;
  }
  assert.equal(call(1, 5, 17), 0);
  assert.equal(call(2, 1, kind), 0);
  let reader;
  function acquire() {
    reader = call(22, 4, 1, readerPid);
    assert.ok(reader > 0);
    assert.equal(call(7, reader, 32, readerPid), 32);
    assert.equal(readWord(buffer), 3);
  }
  acquire();

  function feed(bytes) {
    const producer = readWord(page, ring);
    assert.ok(producer - readWord(page, ring + 8) + bytes.length <= capacity);
    bytes.forEach((byte, i) => { page[ring + 128 + (producer + i) % capacity] = byte; });
    words(producer + bytes.length).copy(page, ring);
  }
  function drain(frames, losses) {
    const received = call(7, reader, 65624, readerPid);
    if (received === -11) return;
    assert.ok(received > 0, `input read: ${received}`);
    let offset = 0;
    while (offset < received) {
      const type = readWord(buffer, offset);
      const length = readWord(buffer, offset + 24);
      if (type === 5) {
        assert.equal(length, 0);
        losses.push(readWord(buffer, offset + 16));
      } else {
        assert.equal(type, kind);
        assert.ok(readWord(buffer, offset + 16) > 0);
        frames.push(Buffer.from(buffer.subarray(offset + 32, offset + 32 + length)));
      }
      offset += 32 + length;
    }
    assert.equal(offset, received);
  }
  function cut() {
    assert.equal(call(21, 1), 1);
    assert.equal(call(21, 0), 0);
    assert.equal(call(7, reader, 32, readerPid), 32);
    assert.equal(readWord(buffer), 4);
    acquire();
  }
  function remove() {
    words(18, 0).copy(page, deviceSlot);
    words(2).copy(page, bus + 24);
    assert.equal(call(4, 5), 0);
  }
  return { call, feed, drain, cut, remove, buffer, retired: () => retired };
}

function play(kernel, driver, kind, chunks, { beforeRead, beforeWrite, onBlockedWrite, onWrite, afterRead } = {}) {
  assert.equal(driver.readUInt16LE(6), 3);
  const env = supervisor(kernel, kind, capacity - 11);
  const delivered = [];
  const losses = [];
  const calls = { wire: 0, read: 0, readAttempts: 0, write: 0, retry: 0, waits: 0 };
  const initialRetired = env.retired();
  let chunk = 0, memory, tag = 0, removed = false;
  const startFeed = () => env.feed(chunks[chunk++]);
  startFeed();
  const read = (address, count) => Buffer.from(memory.snapshotRam(BigInt(address), count));
  const write = (address, bytes) => memory.writeRange(BigInt(address), BigInt(bytes.length), bytes);
  const drain = () => env.drain(delivered, losses);
  function remove() { env.remove(); removed = true; }
  function svc(envelope) {
    const sq = Buffer.from(envelope);
    assert.deepEqual(sq.subarray(0, 32), words(11, 17, 23, ++tag));
    assert.equal(readWord(sq, 40), 0);
    assert.equal(readWord(sq, 80), 0);
    calls.wire++;
    function vectors(offset) {
      const table = read(readWord(sq, offset), readWord(sq, offset + 8) * 16);
      return Array.from({ length: table.length / 16 }, (_, i) => [readWord(table, i * 16), readWord(table, i * 16 + 8)]);
    }
    const op = readWord(sq, 32);
    const input = Buffer.concat(vectors(48).map(([address, size]) => read(address, size)));
    const fd = readWord(input);
    const n = op === 4 || op === 6 ? 0 : readWord(input, 8);
    let result = 0;
    if (op === 7) {
      calls.read++;
      beforeRead?.({ env, calls });
      const attempt = () => { calls.readAttempts++; return env.call(7, fd, n); };
      result = attempt();
      if (result === -11) {
        calls.waits++;
        if (chunk < chunks.length) startFeed();
        else { drain(); remove(); }
        result = attempt();
      }
    } else if (op === 8) {
      calls.write++;
      beforeWrite?.({ env, drain, remove, calls });
      input.copy(env.buffer, 0, 16);
      result = env.call(8, fd, n);
      if (result === -11) {
        calls.retry++;
        if (onBlockedWrite) onBlockedWrite({ env, drain });
        else drain();
        input.copy(env.buffer, 0, 16);
        result = env.call(8, fd, n);
      }
      onWrite?.({ result, env, drain, remove, calls });
    } else if (op === 4) {
      assert.equal(fd, 3);
    } else {
      assert.ok(op === 6 || op === 22);
      result = env.call(op, fd, n);
    }
    const status = result < 0 ? (result === -13 ? 3 : result === -9 ? 9 : 1) : 0;
    const output = status || op === 4 || op === 6 ? Buffer.alloc(0)
      : op === 7 ? Buffer.concat([words(result), env.buffer.subarray(0, result)]) : words(result);
    if (op === 7 && result > 0) afterRead?.({ env, result, calls });
    let used = 0;
    for (const [address, size] of vectors(64)) {
      const bytes = output.subarray(used, used + size);
      if (bytes.length) write(address, bytes);
      used += bytes.length;
    }
    assert.equal(used, output.length);
    write(readWord(sq, 88), words(11, 17, 23, tag, status, used, 0, 0));
    return BigInt(status);
  }

  const thread = words(threadBase + 16n, 0, 0, 0, 0, 0, threadBase + 56n, 11, 17, 23);
  const guest = new Runtime({ platform: { svc }, extraMappings: [
    { kind: 'ram', start: threadBase, memory: thread, readable: true, writable: false, executable: false },
  ] }).loadExecutable(driver, { role: 'driver', registers: [0n, threadBase + 16n] });
  memory = guest.memory;
  const result = guest.core.runSlice(40_000_000);
  assert.equal(result.kind, 'halt', result.fault?.message);
  assert.equal(chunk, chunks.length);
  if (!removed) drain();
  return { delivered, losses, ...calls, driverRetired: result.state.retired, supervisorRetired: env.retired() - initialRetired };
}

const key = (sequence, hid, action, text = Buffer.alloc(0)) => Buffer.concat([
  words(sequence, 123 + sequence, 3, hid, action, 0, text.length), text,
]);
const pointer = sequence => words(sequence, 123 + sequence, 2, 1, 1, -11, 4, -5, 0, 3, -2, sequence % 2);

function checkFrames(actual, expected) {
  assert.equal(actual.length, expected.length);
  assert.deepEqual(Buffer.concat(actual), Buffer.concat(expected));
}

function measure(kernel, kbd, mouse) {
  let seq = 0;
  const keyFrames = [], chunks = [];
  for (let i = 0; i < 1000; i++) {
    const stroke = [key(++seq, 27, 1), key(++seq, 0, 5, Buffer.from('x')), key(++seq, 27, 2)];
    const erase = [key(++seq, 42, 1), key(++seq, 42, 2)];
    keyFrames.push(...stroke, ...erase);
    chunks.push(Buffer.concat(stroke), Buffer.concat(erase));
  }
  const keyRun = play(kernel, kbd, 1, chunks, { onWrite: ({ drain }) => drain() });
  checkFrames(keyRun.delivered, keyFrames);
  assert.deepEqual(keyRun.losses, []);
  const events = [pointer(1), pointer(2), pointer(3), pointer(4)];
  const pointerRun = play(kernel, mouse, 2, [Buffer.concat(events)], { onWrite: ({ drain }) => drain() });
  checkFrames(pointerRun.delivered, events);
  assert.deepEqual(pointerRun.losses, []);
  for (const [name, run] of [['keyboard', keyRun], ['pointer', pointerRun]]) {
    const { delivered, losses, ...metrics } = run;
    console.log(JSON.stringify({ name, frames: delivered.length, ...metrics }));
  }
  if (!baseline) {
    assert.equal(keyRun.read, 2001, 'one physical read per ready stroke, then one parked read');
    assert.equal(keyRun.write, 5000);
    assert.equal(keyRun.waits, 2000);
    assert.equal(keyRun.retry, 0);
    assert.equal(pointerRun.read, 2, 'one physical read for four ready pointer frames, then park');
  }
}

function boundaries(kernel, kbd, mouse) {
  const old = [key(1, 27, 1), key(2, 0, 5, Buffer.from('你')), key(3, 27, 2)];
  const fresh = [key(4, 17, 1), key(5, 17, 2)];
  const cut = play(kernel, kbd, 1, [Buffer.concat([...old.slice(0, 2), old[2].subarray(0, 9)]),
    Buffer.concat([old[2].subarray(9), ...fresh])], {
    afterRead: ({ env, calls }) => { if (calls.read === 1) env.cut(); },
    onWrite: ({ drain }) => drain(),
  });
  checkFrames(cut.delivered, fresh);

  const unread = play(kernel, kbd, 1, [Buffer.concat([...old, ...fresh])], {
    beforeRead: ({ env, calls }) => { if (calls.read === 1) env.cut(); },
    onWrite: ({ drain }) => drain(),
  });
  checkFrames(unread.delivered, []);

  const unplug = play(kernel, kbd, 1, [Buffer.concat(old)], {
    beforeWrite: ({ remove, calls }) => { if (calls.write === 2) remove(); },
    onWrite: ({ drain }) => drain(),
  });
  checkFrames(unplug.delivered, old.slice(0, 1));
  assert.deepEqual(unplug.losses, [0]);

  const longText = Buffer.concat([Buffer.alloc(65532, 0x61), Buffer.from('🙂')]);
  const long = key(2, 0, 5, longText);
  const big = [key(1, 27, 1), long, key(3, 27, 2)];
  const stream = Buffer.concat(big);
  const split = [];
  for (let i = 0; i < stream.length; i += capacity) split.push(stream.subarray(i, i + capacity));
  checkFrames(play(kernel, kbd, 1, split, { onWrite: ({ drain }) => drain() }).delivered, big);

  const points = Array.from({ length: 66 }, (_, i) => pointer(i + 1));
  const first = Buffer.concat(points.slice(0, 42));
  const pressure = play(kernel, mouse, 2, [first, Buffer.concat(points.slice(42))], {
    onWrite: ({ calls, drain }) => { if (calls.write === points.length) drain(); },
  });
  assert.equal(pressure.retry, 1);
  assert.deepEqual(pressure.losses, []);
  checkFrames(pressure.delivered, points);

  const next = pointer(67);
  const blockedCut = play(kernel, mouse, 2, [first, Buffer.concat(points.slice(42)), next], {
    onBlockedWrite: ({ env }) => env.cut(),
    onWrite: ({ calls, drain }) => { if (calls.write > points.length) drain(); },
  });
  assert.equal(blockedCut.retry, 1);
  assert.deepEqual(blockedCut.losses, []);
  checkFrames(blockedCut.delivered, [next]);
  console.log('Device input burst: wrap, unread and buffered focus cut, unplug, maximum UTF-8 frame, backpressure and focus change during retry passed');
}

try {
  const selected = (name, file) => baseline ? path.join(baseline, `${name}.obr`) : file;
  const modules = ['inputhub', 'devicegrid', 'netchannel', 'gpuqueue', 'cryptodev'];
  const kernel = buildImage('supervisor', ['Toolchain/fixtures/kabi-device.obr', 'Toolchain/fixtures/kabi-device-gpu.obr',
    'ZerOS-PRO/Kernel/Fs/keyboard.obr', 'ZerOS-PRO/Kernel/Fs/congrid.obr', selected('devicebus', `${drv}/devicebus.obr`),
    ...modules.map(name => `${drv}/${name}.obr`)], ['--heap-bytes', '4194304']);
  const kbd = buildImage('kbd', [selected('kbd', 'Driver/Input/kbd.obr')], ['-driver']);
  const mouse = buildImage('mouse', [selected('mouse', 'Driver/Input/mouse.obr')], ['-driver']);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  console.log(JSON.stringify({ mode: baseline ? 'before' : 'current', kernel: hash(kernel), kbd: hash(kbd), mouse: hash(mouse) }));
  measure(kernel, kbd, mouse);
  if (!baseline) boundaries(kernel, kbd, mouse);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
