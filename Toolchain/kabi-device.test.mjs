// Isolated ZCP3 integration. The adapter below replaces dispatch and scheduling,
// not the Obr driver, ABI encoder, grant checks, ring transport or frame queue.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';
import { kernelSources, kernelZbinArgs } from './Build/Plan.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const compiler = path.resolve(process.env.OBRC || path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const lib = path.join(repo, 'Compiler/ObrCompiler/lib');
const { outputFiles } = await build({ stdin: {
  contents: `import { ZerOS } from "./Native/ZbinRuntime"; export default ZerOS.Hardware.Cpu.ZbinRuntime;
    export { ZerOS as GPU } from "../Gpu/Host/GpuQueueDevice";`,
  resolveDir: path.join(repo, 'ZerOS-PRO/Hardware/Cpu'),
}, bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
const { default: Runtime, GPU } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const work = fs.mkdtempSync(path.resolve(process.env.KERNEL_TEST_OUTPUT || os.tmpdir(), 'kabi-device-'));
const drv = path.join(repo, 'ZerOS-PRO/Kernel/Drv');

function compile(name, args) {
  const file = path.join(work, name + '.zo');
  const includes = [lib, 'ZerOS-PRO/Hardware/Memory', 'ZerOS-PRO/Hardware/Motherboard',
    drv, 'ZerOS-PRO/Kernel/Proc', 'ZerOS-PRO/Kernel/Fs', 'ZerOS-PRO/Kernel/Fs/vfs',
    'ZerOS-PRO/Kernel/Sched', 'ZerOS-PRO/Kernel/Mm', 'ZerOS-PRO/Kernel/Sys', 'Driver/Display'];
  const result = spawnSync(compiler, [...args, ...includes.flatMap(dir => ['-I', path.resolve(repo, dir)]), '-o', file],
    { cwd: repo, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return fs.readFileSync(file);
}
const words = (...values) => {
  const b = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => b.writeBigInt64LE(BigInt(v), i * 8));
  return b;
};
const word = (b, n = 0) => Number(b.readBigInt64LE(n * 8));
const base = 84500000;
const db = (88080848 - base);
const ctl = (88750000 - base);
const slot = db + 128 + 512 * 5;
const ring = db + 16384 + 12288 * 5;
const tx = ring + 4224;
let supervisor;
function kernel(kind, consoleImage = null) {
  const page = Buffer.alloc(4500000);
  const buffer = page.subarray(ctl + 64);
  words(0x32534244, 1, 16).copy(page, db);
  words(17, 1, 1).copy(page, slot);
  for (const start of [ring, tx]) words(4094, 4094, 17, 0).copy(page, start);
  const at = offset => Number(offset);
  const mapping = (page, start) => ({ kind: 'bridge', readable: true, writable: true, start: BigInt(start), length: BigInt(page.length),
    read(offset, width) { return width === 8 ? page.readBigUInt64LE(at(offset)) : BigInt(page.readUIntLE(at(offset), width)); },
    write(offset, value, width) {
      if (width === 8) page.writeBigUInt64LE(BigInt.asUintN(64, value), at(offset));
      else page.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), at(offset), width);
    },
    readBytes(offset, n) { return page.slice(at(offset), at(offset) + Number(n)); },
    writeBytes(offset, bytes) { page.set(bytes, at(offset)); },
    moveBytes(from, to, n) { page.copyWithin(at(to), at(from), at(from) + Number(n)); return true; },
  });
  const bridge = mapping(page, base);
  if (consoleImage) {
    const consolePage = mapping(Buffer.alloc(1000000), 67239936);
    const { core } = new Runtime({ extraMappings: [bridge, consolePage], platform: { platformCall: headlessDisplay } })
      .loadExecutable(consoleImage, { supervisor: true });
    const result = core.runSlice(10000000);
    assert.equal(result.kind, 'halt', String(result.fault?.message));
    assert.equal(core.getRegister(0), 0n, 'console/terminal integration checkpoint');
    console.log('Console + terminal routes: PID reuse, identity, cross-session isolation, handoff, exec and exit passed');
    return;
  }
  const pending = [];
  let time = 0n, notices = 0;
  const gpu = new GPU.Hardware.Gpu.GpuQueueDevice({ nowNs: () => time, notify: () => notices++, schedule: job => pending.push(job) });
  function tick() {
    assert.ok(pending.length, 'expected scheduled GPU work');
    time++;
    pending.shift()();
  }
  function platformCall(group, op, args) {
    if (group === 4n && op === 1n) {
      assert.deepEqual(args, [1n]);
      return 0n; // The fixture's NIC is disconnected.
    }
    if (group !== 1n || op !== 50n) return headlessDisplay(group, op, args);
    assert.equal(args.length, 4);
    const [actionWord, binding, addressWord, countWord] = args;
    const action = Number(actionWord), address = Number(addressWord), count = Number(countWord);
    if (!word(page, ctl / 8 - 8)) return -19n;
    if (action === 1) return gpu.open(binding);
    if (action === 4) return gpu.close(binding);
    const offset = address - base;
    assert.ok(offset >= ctl + 64 && count >= 8 && count <= 65536 && offset + count <= page.length);
    if (action === 2) return gpu.submit(binding, page.subarray(offset, offset + count));
    assert.equal(action, 3);
    const reply = gpu.receive(binding, count);
    if (typeof reply === 'number') return reply;
    page.set(reply, offset);
    return reply.length;
  }
  const { core } = new Runtime({ extraMappings: [bridge], platform: { platformCall } })
    .loadExecutable(supervisor, { supervisor: true });
  function call(cmd, a = 0, b = 0, pid = 42) {
    words(cmd, pid, a, b, -999).copy(page, ctl);
    const result = core.runSlice(100000000);
    assert.equal(result.kind, 'yield', String(result.fault?.message));
    const answer = word(page, ctl / 8 + 4);
    assert.notEqual(answer, -999, `supervisor did not finish command ${cmd}`);
    return answer;
  }
  assert.equal(call(1, 5, 17), 0);
  assert.equal(call(9, 5, 17), 0);
  assert.equal(call(22, 1, 1), -13);
  assert.equal(call(2, kind ? 1 : 3, kind), 0);
  assert.equal(call(9, 5, 17), 1);
  assert.equal(call(9, 5, 18), 0);
  return { call, page, buffer, gpu, tick, notices: () => notices };
}

function headlessDisplay(group, op, args) {
  if (group === 2n && op === 1n) {
    const [seat, field, index] = args;
    // No physical display dimensions or crypto device in this fixture.
    assert.equal(index, 0n);
    assert.ok((seat === 3n && (field === 0n || field === 1n)) || (seat === 5n && field === 0n),
      `unexpected headless query ${args}`);
    return 0n;
  }
  if (group === 3n && op === 1n) {
    const [command, ...bits] = args;
    const [x, y, width, height] = bits.map(value => words(BigInt.asIntN(64, value)).readDoubleLE());
    if (command === 6n) assert.deepEqual([x, y, width, height], [0, 0, 0, 1]); // Opaque black.
    else {
      assert.equal(command, 33n); // Fill rectangle.
      assert.deepEqual([x, y, width], [0, 4, 0]);
      assert.ok([22, 64].includes(height));
    }
    return 0n;
  }
  if (group === 6n && op === 1n) {
    assert.deepEqual(args, [0n, 255n]);
    return 0n;
  }
  if (group === 6n && op === 4n) {
    assert.deepEqual(args, []);
    return 0n;
  }
  throw new Error(`unexpected headless platform request ${group}/${op} (${args})`);
}

const key = Buffer.concat([words(1, 0, 1, 0, 5, 0, 3), Buffer.from('键')]);
function ptyLifecycle() {
  const target = kernelSources(repo, { root: work });
  const image = compile('pty-lifecycle', ['Toolchain/fixtures/kabi-device-pty.obr', 'ZerOS-PRO/Kernel/Test/probe.obr',
    ...target.sources.filter(f => path.basename(f) !== 'start.obr'), ...kernelZbinArgs, ...target.includes.flatMap(d => ['-I', d])]);
  const ram = Buffer.alloc(128 * 1024 * 1024);
  const page = ram.subarray(base);
  words(0x32534244, 1, 16).copy(page, db);
  words(17, 1, 1).copy(page, slot);
  for (const start of [ring, tx]) words(0, 0, 17, 0).copy(page, start);
  const clock = Buffer.alloc(512);
  clock.writeUInt32LE(0x4b4c435a); clock.writeUInt32LE(1 << 16, 4); clock.writeBigUInt64LE(1000000n, 32);
  const at = Number;
  const bridge = (data, start) => ({ kind: 'bridge', start, length: BigInt(data.length), readable: true, writable: true,
    read(b, w) { let v = 0n; for (let i = w - 1; i >= 0; i--) v = (v << 8n) | BigInt(data[at(b) + i]); return v; },
    write(b, v, w) { for (let i = 0; i < w; i++) data[at(b) + i] = Number((v >> BigInt(i * 8)) & 255n); },
    readBytes: (b, n) => data.subarray(at(b), at(b) + Number(n)),
    writeBytes: (b, bytes) => data.set(bytes, at(b)),
    fillBytes: (b, n, v) => data.fill(v, at(b), at(b) + Number(n)),
    moveBytes(from, to, n) { data.copyWithin(at(to), at(from), at(from) + Number(n)); return true; },
  });
  let resumed = 0, replies = 0;
  const platform = { platformCall(group, op, args) {
    const [target] = args;
    if (group === 1n) {
      if (op === 36n) return 0n; // Supervisor core.
      assert.ok(target >= 4n && target < 16n, `unexpected PTY core ${target}`);
      const sq = page.readBigUInt64LE(ctl);
      const waiting = sq !== 0n && target === page.readBigUInt64LE(ctl + 8);
      if (op === 48n) return waiting ? sq : 0n;
      if (op === 1n) {
        assert.ok(waiting, 'schedule only the waiting foreground reader');
        resumed++;
        return 0n;
      }
      if (op === 3n) {
        assert.equal(args[1], 0n, 'reader completion or successful exit');
        if (waiting) replies++;
        return 0n;
      }
      assert.equal(op, 9n, `unexpected PTY OS operation ${op}`);
      return 0n; // Release the departing subject's core.
    }
    if (group === 2n && op === 1n && args[0] === 1n) {
      assert.equal(args[2], 5n);
      assert.ok([11n, 13n].includes(args[1]));
      return 0n; // No outstanding host service or notification on this core.
    }
    return headlessDisplay(group, op, args);
  } };
  const { core } = new Runtime({ platform, addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [bridge(ram, 0n), bridge(Buffer.alloc(16384), 805437440n), bridge(clock, 9663741952n)] }).loadExecutable(image, { supervisor: true });
  const result = core.runSlice(50000000);
  assert.equal(result.kind, 'halt', result.fault?.message);
  assert.equal(core.getRegister(0), 0n, 'PTY lifecycle checkpoint');
  console.log('PTY self-check and echo: canonical Enter, signal CRLF, exact slave input, no-echo and raw modes passed');
  assert.deepEqual([replies, resumed], [1, 1], 'only foreground continuation completes and schedules the pending read');
  console.log('Job control: background SIGTTIN/83, bg retry, fg completion, handoff, leader-first reaping and nested return revocation passed');
  console.log(`PTY lifecycle: split physical key across setsid, stream offer, helper exit, guarded write and job invalidation passed (${result.state.retired} instructions)`);
}
const pointer = words(1, 0, 1, 1, 1, -5, 4, 3, 2, 1, 0, 0);
function noMirrorBypass() {
  const { call, page, buffer } = kernel(1);
  const ptr = (87687504 - base);
  const mirror = () => {
    words(0x32504b5a, 1, 4096, 65536, 1, 1, 0, 0).copy(page, 0);
    words(59n << 32n).copy(page, 128);
    Buffer.concat([words(1, 0, 1, 0, 5, 0, 3), Buffer.from('q7z')]).copy(page, 32896);
    words(0x3250505a, 1, 4096, 32, 1, 1, 0, 0).copy(page, ptr);
    pointer.copy(page, ptr + 128);
  };
  call(3);
  mirror();
  assert.equal(call(20), 0);
  const raw = call(22, 4, 1, 80);
  assert.equal(call(7, raw, 128, 80), 32);
  mirror();
  assert.equal(call(20), 0);
  assert.equal(call(7, raw, 128, 80), -11);
  assert.equal(call(1, 5, 17), 0);
  assert.equal(call(2, 1, 1), 0);
  assert.ok(call(22, 1, 1) > 0);
  const sink = call(22, 2, 2);
  key.copy(buffer);
  assert.equal(call(8, sink, key.length), key.length);
  assert.equal(call(20), 0);
  assert.equal(call(7, raw, 128, 80), 91);
  assert.deepEqual(buffer.subarray(32, 91), key);
  assert.equal(call(6, raw, 0, 80), 0);
  key.copy(buffer);
  // A disconnected frontend must not fill up a hidden queue or get replay.
  for (let i = 0; i < 130; i++) assert.equal(call(8, sink, key.length), key.length);
  assert.equal(call(20), 0);
  const next = call(22, 4, 1, 80);
  assert.equal(call(7, next, 65624, 80), 32);
  assert.equal(call(7, next, 65624, 80), -11);
  call(3);
  mirror();
  assert.equal(call(20), 0);
  assert.equal(call(7, next, 65624, 80), 32);
  assert.equal(word(buffer), 5);
  assert.equal(call(7, next, 65624, 80), -11);
  console.log('Firmware mirror: no input without a driver; authorized input has one consumer');
}
function checks() {
  const { call, page, buffer } = kernel(1);
  assert.equal(call(22, 1, 3), -13);
  assert.equal(call(22, 2, 2), -13);
  assert.equal(call(22, 5, 1), -13);
  const fd = call(22, 1, 1);
  assert.ok(fd >= 0x40000000);
  assert.equal(call(10, fd), 1);
  assert.equal(call(10, 2 ** 32 + 3), 0);
  assert.equal(call(22, 3, 2), -13);
  assert.equal(call(22, 1, 1), -16);
  assert.equal(call(1, 5, 17, 43), 0);
  assert.equal(call(2, 1, 0, 43), 0);
  assert.equal(call(22, 1, 1, 43), -16);
  assert.ok(call(7, fd, 1, 43) < 0);
  assert.ok(call(6, fd, 0, 43) < 0);
  assert.equal(call(8, fd, 1), -13);
  assert.equal(call(7, fd, 4097), -22);
  assert.equal(call(7, fd, 1), -11);
  const sink = call(22, 2, 2);
  assert.ok(sink > fd);
  assert.equal(call(10, sink), 1);
  assert.equal(call(7, sink, 1), -13);
  const raw = call(22, 4, 1, 80);
  assert.equal(call(7, raw, 32, 80), 32);
  key.copy(buffer);
  assert.equal(call(8, sink, key.length - 1), -22);
  for (let i = 0; i < 64; i++) assert.equal(call(8, sink, key.length), key.length);
  assert.equal(call(8, sink, key.length), -11);
  assert.equal(call(7, raw, key.length + 32, 80), key.length + 32);
  assert.deepEqual(buffer.subarray(32, 32 + key.length), key);
  key.copy(buffer);
  assert.equal(call(8, sink, key.length), key.length);
  words(18, 0).copy(page, slot);
  call(4, 5);
  assert.equal(call(5, 1), 0);
  assert.equal(call(7, raw, 128, 80), 32);
  assert.equal(word(buffer), 5);
  assert.ok(call(7, fd, 1) < 0);
  assert.ok(call(8, sink, key.length) < 0);
  words(18, 1).copy(page, slot);
  assert.equal(call(1, 5, 17), -9);
  assert.equal(call(1, 5, 18), -9); // still restricted until process teardown
  call(3);
  assert.equal(call(1, 5, 18), 0);
  assert.equal(call(2, 1, 0), 0);
  const fresh = call(22, 1, 1);
  assert.ok(fresh > sink);
  assert.ok(call(7, fd, 1) < 0);
  assert.equal(call(7, fresh, 1), -9); // ring generation still old
  call(3);
  assert.ok(call(7, fresh, 1) < 0);
  const echo = kernel(0);
  const duplex = echo.call(22, 1, 3);
  assert.equal(echo.call(22, 2, 2), -13);
  words(4096, 0).copy(echo.page, tx);
  assert.equal(echo.call(8, duplex, 1), -11);
  assert.equal(word(echo.page, tx / 8), 4096);
  words(1).copy(echo.page, tx + 8);
  assert.equal(echo.call(8, duplex, 8), -11);
  assert.equal(word(echo.page, tx / 8), 4096); // physical driver blocks are atomic
  words(4096).copy(echo.page, tx + 8);
  assert.equal(echo.call(8, duplex, 1), 1);
  words(1).copy(echo.page, ring + 24);
  assert.equal(echo.call(7, duplex, 1), -75);
  assert.equal(echo.call(6, duplex), 0);
  assert.ok(echo.call(8, duplex, 1) < 0);
  const readOnly = echo.call(22, 1, 1);
  assert.ok(readOnly > duplex);
  assert.equal(echo.call(8, readOnly, 1), -13);
  assert.equal(echo.call(9, 5, 17), 1);
  words(42).copy(echo.page, ctl - 56);
  assert.equal(echo.call(9, 5, 17), 0); // reused pid has no handover grant
  assert.ok(echo.call(7, readOnly, 1) < 0);
  assert.equal(echo.call(22, 1, 1), -13);
}

function applications() {
  const { call, page, buffer } = kernel(1);
  const owner = 80, app = 81;
  const open = (pid, endpoint, rights) => call(22, endpoint, rights, pid);
  const read = (pid, fd, n) => call(7, fd, n, pid);
  const write = (pid, fd, bytes) => {
    bytes.copy(buffer);
    return call(8, fd, bytes.length, pid);
  };
  const close = (pid, fd) => call(6, fd, 0, pid);
  const watch = (pid, fd, mask) => call(18, fd, mask, pid);
  words(0, app, 85).copy(page, ctl + 40);
  const keyboard = open(42, 1, 1);
  const publish = open(42, 2, 2);
  words(20, 1, 1).copy(page, slot + 512);
  assert.equal(call(1, 6, 20, 44), 0);
  assert.equal(call(2, 1, 2, 44), 0);
  assert.ok(open(44, 1, 1) > 0);
  const mouse = open(44, 3, 2);
  assert.equal(open(42, 4, 1), -13);
  assert.equal(open(88, 6, 3), -13);
  assert.equal(open(app, 4, 1), -13);
  assert.equal(open(owner, 4, 3), -13);
  assert.equal(open(owner, 1, 1), -13);
  assert.equal(write(42, publish, key), key.length);
  const raw = open(owner, 4, 1);
  assert.ok(raw > 0);
  assert.equal(watch(owner, raw, 5), 1);
  assert.equal(watch(owner, raw, 8), -22);
  assert.equal(watch(owner, raw, 2), -13);
  assert.equal(watch(app, raw, 1), -9);
  assert.equal(watch(42, keyboard, 1), 0);
  assert.equal(watch(42, publish, 2), 2);
  assert.equal(call(17), owner);
  assert.equal(call(13, raw, 0, owner), 65624);
  assert.equal(open(owner, 4, 1), -16);
  assert.ok(read(app, raw, 128) < 0);
  assert.equal(write(owner, raw, key), -13);
  assert.equal(read(owner, raw, 31), -22);
  assert.equal(read(owner, raw, 128), 32);
  const epoch = word(buffer, 1);
  assert.ok(epoch > 0);
  assert.deepEqual(buffer.subarray(0, 32), words(3, epoch, 0, 0));
  assert.equal(read(owner, raw, 128), -11);
  assert.equal(watch(owner, raw, 5), 0);
  assert.equal(write(42, publish, key), key.length);
  assert.equal(write(44, mouse, pointer), pointer.length);
  assert.equal(read(owner, raw, 32 + key.length - 1), -22);
  assert.equal(read(owner, raw, 218), 91); // leave second whole record for next read
  const kbdSource = word(buffer, 2);
  assert.ok(kbdSource > 0);
  assert.deepEqual(buffer.subarray(0, 91), Buffer.concat([words(1, epoch, kbdSource, key.length), key]));
  assert.equal(read(owner, raw, 128), 128);
  const ptrSource = word(buffer, 2);
  assert.notEqual(ptrSource, kbdSource);
  assert.deepEqual(buffer.subarray(0, 128), Buffer.concat([words(2, epoch, ptrSource, pointer.length), pointer]));
  const gap = Buffer.from(key);
  words(3).copy(gap);
  assert.equal(write(42, publish, gap), gap.length);
  assert.equal(read(owner, raw, 128), 123);
  assert.deepEqual(buffer.subarray(0, 123), Buffer.concat([words(5, epoch, kbdSource, 0, 1, epoch, kbdSource, gap.length), gap]));
  const large = Buffer.concat([words(4, 0, 1, 0, 5, 0, 65536), Buffer.alloc(65536, 66)]);
  assert.equal(write(42, publish, large), large.length);
  assert.equal(write(44, mouse, pointer), -11);
  assert.equal(watch(44, mouse, 2), 0);
  assert.equal(watch(owner, raw, 1), 1);
  assert.equal(read(owner, raw, 65624), 65624);
  assert.deepEqual(buffer.subarray(32, 65624), large);
  // Switch while a driver is assembling a frame. Its old publication and
  // outstanding user read must not leak bytes to a new focus.
  words(4095).copy(page, ring);
  assert.equal(read(42, keyboard, 1), 1);
  const wakes = word(page, ctl / 8 - 1);
  call(14, 1);
  assert.ok(word(page, ctl / 8 - 1) > wakes);
  words(1).copy(page, ctl + 40);
  assert.equal(call(17), 0);
  assert.equal(watch(owner, raw, 5), 5);
  assert.equal(open(owner, 4, 1), -13);
  assert.equal(read(owner, raw, 128), 32);
  assert.deepEqual(buffer.subarray(0, 32), words(4, epoch, 0, 0));
  assert.ok(read(owner, raw, 128) < 0);
  words(0).copy(page, ctl + 40);
  const next = open(owner, 4, 1);
  assert.ok(next > raw);
  assert.equal(write(42, publish, key), key.length);
  assert.equal(read(owner, next, 128), 32);
  assert.ok(word(buffer, 1) > epoch);
  assert.equal(read(owner, next, 128), -11);
  call(3, 0, 0, 44);
  assert.equal(read(owner, next, 128), 32);
  assert.equal(word(buffer), 5);

  const exchange = slot + 2 * 512, rx = ring + 2 * 12288, send = rx + 4224;
  words(21, 1, 1).copy(page, exchange);
  page.write('data.exchange', exchange + 32);
  page.write('ZCB1x', exchange + 224);
  for (const start of [rx, send]) words(0, 0, 21, 0).copy(page, start);
  assert.equal(open(app, 5, 3), -2);
  page[exchange + 228] = 0;
  for (const denied of [42, 83, 84, 86]) assert.equal(open(denied, 5, 3), -13);
  assert.equal(open(app, 5, 1), -13);
  const request = open(app, 5, 3);
  assert.ok(request > 0);
  assert.equal(word(page, send / 8 + 4), request);
  assert.equal(open(owner, 5, 3), -16);
  assert.equal(write(app, request, key), -11);
  assert.equal(watch(app, request, 7), 0);
  assert.equal(word(page, send / 8), 0);
  words(request).copy(page, rx + 32);
  assert.equal(watch(app, request, 7), 2);
  assert.equal(write(app, request, key), key.length);
  assert.deepEqual(page.subarray(send + 128, send + 128 + key.length), key);
  // Use the actual stream writer and the shared ring. Leave only one byte,
  // then four across the wrap. No kernel-side reservation or full-block wait.
  const payload = Buffer.from('abcdefghijkl');
  assert.equal(write(app, request, Buffer.alloc(4093 - key.length, 46)), 4093 - key.length);
  assert.equal(watch(app, request, 2), 2);
  assert.equal(write(app, request, payload.subarray(0, 2)), 2);
  assert.equal(watch(app, request, 2), 2);
  assert.equal(write(app, request, payload.subarray(2)), 1);
  assert.equal(word(page, send / 8), 4096);
  assert.equal(watch(app, request, 2), 0);
  assert.equal(write(app, request, payload.subarray(3)), -11);
  assert.equal(word(page, send / 8), 4096);
  words(4).copy(page, send + 8);
  assert.equal(watch(app, request, 2), 2);
  assert.equal(write(app, request, payload.subarray(3)), 4);
  assert.equal(word(page, send / 8), 4100);
  assert.equal(word(page, send / 8 + 1), 4);
  assert.deepEqual(page.subarray(send + 128 + 4093, send + 128 + 4096), payload.subarray(0, 3));
  assert.deepEqual(page.subarray(send + 128, send + 132), payload.subarray(3, 7));
  words(4100).copy(page, send + 8);
  assert.equal(write(app, request, payload.subarray(7)), 5);
  assert.deepEqual(page.subarray(send + 132, send + 137), payload.subarray(7));
  words(4105).copy(page, send + 8);
  assert.equal(write(app, request, Buffer.alloc(4084, 46)), 4084);
  words(4109).copy(page, send + 8);
  assert.equal(watch(app, request, 2), 2);
  assert.equal(write(app, request, Buffer.concat([payload, payload])), 16);
  assert.deepEqual(page.subarray(send + 128 + 4093, send + 128 + 4096), payload.subarray(0, 3));
  assert.deepEqual(page.subarray(send + 128, send + 141), Buffer.concat([payload.subarray(3), payload.subarray(0, 4)]));
  words(8205).copy(page, send + 8);
  assert.equal(read(app, request, 64), -11);
  words(key.length).copy(page, rx);
  key.copy(page, rx + 128);
  assert.equal(watch(app, request, 7), 3);
  assert.equal(read(app, request, 7), 7);
  assert.deepEqual(buffer.subarray(0, 7), key.subarray(0, 7));
  call(14, 0); // foreground changes even if the next job uses the same console
  assert.equal(watch(app, request, 7), 4);
  assert.equal(word(page, send / 8 + 4), 0);
  assert.ok(read(app, request, 64) < 0);
  const second = open(owner, 5, 3);
  assert.ok(second > request);
  assert.equal(read(owner, second, 64), -11);
  words(second).copy(page, rx + 32);
  assert.equal(read(owner, second, 64), -11); // old suffix discarded after ACK
  assert.equal(word(page, rx / 8 + 1), key.length);
  assert.equal(close(owner, second), 0);
  const slave = open(85, 5, 3);
  assert.ok(slave > second);
  words(1).copy(page, ctl - 88);
  assert.notEqual(watch(85, slave, 7), 4, 'same-subject helper keeps exchange lease');
  words(3).copy(page, ctl - 88);
  assert.equal(watch(85, slave, 7), 4, 'mixed effective uid retires an existing exchange grant');
  assert.equal(word(page, send / 8 + 4), 0);
  assert.equal(open(85, 5, 3), -13);
  words(0).copy(page, ctl - 88);
  assert.ok(read(85, slave, 64) < 0);
  const restored = open(85, 5, 3);
  assert.ok(restored > slave);
  call(15, 3);
  assert.ok(read(85, restored, 64) < 0);
  words(86).copy(page, ctl + 56);
  assert.equal(open(85, 5, 3), -13);
  const abandoned = open(app, 5, 3);
  assert.ok(abandoned > slave);
  call(3, 0, 0, app);
  assert.equal(word(page, send / 8 + 4), 0);
  assert.ok(write(app, abandoned, key) < 0);
  call(3, 0, 0, owner);
  assert.equal(call(17), 0);
  assert.ok(read(owner, next, 128) < 0);
  assert.equal(open(app, 6, 3), -13);
  assert.equal(call(16, 0, 0, app), 0);
  const network = open(app, 6, 3);
  assert.equal(network % 2 ** 32, 0x40000001);
  assert.equal(call(10, network), 1);
  assert.equal(watch(app, network, 7), 2);
  assert.equal(read(app, network, 1), -11);
  assert.ok(read(owner, network, 1) < 0);
  assert.equal(write(app, network, Buffer.alloc(1)), -22);
  {
    // ZNC2 query on the disconnected port returns a lost-link reply.
    assert.equal(write(app, network, words(1)), 8);
    assert.equal(watch(app, network, 7), 1);
    assert.equal(read(app, network, 8), 8);
    assert.equal(word(buffer), 15);
    assert.equal(watch(app, network, 7), 2);
    assert.equal(word(page, ctl / 8 - 2), 0);
  }
  assert.equal(close(app, network), 0);
  assert.ok(open(app, 6, 3) > network);
  call(3, 0, 0, app);
  assert.equal(open(app, 6, 3), -13);
  console.log('Application channels: ordered focus, exchange leases, network routing passed');
}

function gpuRouting() {
  const { call, page, buffer, gpu, tick, notices } = kernel(1);
  const owner = 80, app = 81, other = 87;
  const open = (pid, rights = 3) => call(22, 9, rights, pid);
  const ready = (pid, fd, mask = 7) => call(18, fd, mask, pid);
  const write = (pid, fd, count) => call(8, fd, count, pid);
  const read = (pid, fd, count) => call(7, fd, count, pid);
  const present = value => words(value).copy(page, ctl - 64);
  assert.equal(open(app), -19); // no GPU; never borrow the visible screen
  assert.equal(open(42), -13);
  assert.equal(open(88), -13);
  present(1);
  assert.equal(open(42), -13);
  assert.equal(open(88), -13);
  assert.equal(open(90), -13); // ordinary process without CapDevGpu
  for (const rights of [0, 1, 2, 4]) assert.equal(open(app, rights), -13);
  const headless = open(89);
  assert.ok(headless > 0);
  assert.equal(call(22, 7, 3, 89), -13);
  assert.equal(call(22, 8, 1, 89), -13);
  assert.equal(call(6, headless, 0, 89), 0);
  const revoked = open(89);
  assert.ok(revoked > headless);
  words(89).copy(page, ctl - 80);
  assert.equal(ready(89, revoked), 4);
  assert.equal(write(89, revoked, 8), -9);
  assert.equal(open(89), -13);
  words(owner).copy(page, ctl + 48);
  const display = call(22, 7, 3, owner);
  assert.ok(display > 0);
  const a = open(app), b = open(other);
  assert.equal(a % 2 ** 32, 0x40000002);
  assert.ok(b > a);
  assert.equal(call(10, a), 1);
  assert.equal(call(10, a + 1), 1, 'ZCR1 slot is reserved as a device handle');
  assert.equal(call(10, a + 2), 0, 'the next slot is not a device handle');
  // The isolated platform advertises no ZCR1 device. Reserved slots are
  // routed to endpoint 10, but a numeric slot alone confers no access.
  assert.equal(call(22, 10, 3, 42), -13);
  assert.equal(call(22, 10, 3, 88), -13);
  assert.equal(call(22, 10, 1, app), -13);
  assert.equal(call(22, 10, 3, app), -95);
  assert.equal(call(13, a + 1, 1, app), 65536);
  assert.equal(call(18, a + 1, 7, app), 4);
  assert.equal(call(7, a + 1, 16, app), -9);
  assert.equal(call(8, a + 1, 16, app), -9);
  assert.equal(call(6, a + 1, 0, app), -9);
  assert.equal(open(app), -16);
  assert.equal(call(22, 7, 3, app), -13);
  assert.equal(call(22, 4, 1, app), -13);
  assert.equal(call(13, a, 0, app), 65536);
  assert.equal(call(13, a, 1, app), 65536);
  assert.equal(call(13, a, 1, other), -9);
  assert.equal(ready(app, a), 2);
  assert.equal(read(app, a, 8), -11);
  assert.equal(read(app, a, 65537), -22);
  assert.equal(write(app, a, 65537), -22);
  assert.equal(ready(app, a, 8), -22);
  assert.equal(ready(other, a, 1), -9);
  assert.equal(call(6, a, 0, other), -9);
  assert.equal(write(other, a, 8), -9);
  assert.equal(read(owner, a, 8), -9);
  assert.equal(write(app, display, 48), -9);
  words(1, 65504).copy(buffer);
  assert.equal(write(app, a, 16), 16);
  assert.equal(write(app, a, 8), -11);
  assert.equal(ready(app, a), 0);
  assert.equal(ready(other, b), 2);
  words(1, 4).copy(buffer);
  assert.equal(write(other, b, 16), 16);
  const before = notices();
  tick();
  assert.ok(notices() > before);
  assert.equal(ready(app, a), 1);
  assert.equal(ready(other, b), 0);
  tick();
  assert.equal(read(other, b, 65536), 16);
  assert.equal(word(buffer), 0);
  const foreign = word(buffer, 1);
  assert.equal(read(app, a, 3), 3);
  const prefix = Buffer.from(buffer.subarray(0, 3));
  assert.equal(ready(app, a), 1);
  assert.equal(read(app, a, 16), 13);
  const reply = Buffer.concat([prefix, buffer.subarray(0, 13)]);
  assert.equal(word(reply), 0);
  const resource = word(reply, 1);
  assert.notEqual(resource, foreign);
  const transact = (pid, fd, request) => {
    request.copy(buffer);
    assert.equal(write(pid, fd, request.length), request.length);
    tick();
    assert.equal(ready(pid, fd), 1);
    const size = read(pid, fd, 65536);
    assert.ok(size >= 8);
    return Buffer.from(buffer.subarray(0, size));
  };
  assert.notEqual(word(transact(other, b, words(4, resource, 0, 4))), 0);
  assert.notEqual(word(transact(app, a, words(4, foreign, 0, 4))), 0);
  const payload = Buffer.alloc(65504, 0x5a);
  payload[65503] = 0x63;
  assert.deepEqual(transact(app, a, Buffer.concat([words(3, resource, 0, payload.length), payload])), words(0, payload.length));
  assert.deepEqual(transact(app, a, words(4, resource, 0, payload.length)), Buffer.concat([words(0, payload.length), payload]));
  assert.equal(ready(app, a), 2);
  assert.equal(read(owner, display, 48), 48);
  call(21, 1); // display retired, off-screen work continues independently
  assert.equal(ready(owner, display), 4);
  assert.equal(ready(app, a), 2);
  assert.equal(ready(other, b), 2);
  words(8).copy(buffer);
  assert.equal(write(app, a, 8), 8);
  call(3, 0, 0, app);
  tick(); // work scheduled before revoke must not produce a new owner's reply
  assert.equal(gpu.receive(BigInt(Math.floor(a / 2 ** 32)), 65536), -9);
  assert.equal(ready(app, a, 4), 4);
  assert.equal(read(app, a, 8), -9);
  const fresh = open(app);
  assert.ok(fresh > b);
  assert.equal(read(app, fresh, 8), -11);
  assert.notEqual(word(transact(app, fresh, words(4, resource, 0, 4))), 0);
  assert.equal(write(app, fresh, 8), 8);
  words(app).copy(page, ctl - 56); // same numeric pid, new incarnation
  assert.equal(read(app, fresh, 8), -9);
  assert.equal(call(6, fresh, 0, app), -9);
  const reused = open(app);
  assert.ok(reused > fresh);
  tick();
  assert.equal(read(app, reused, 8), -11);
  words(app).copy(page, ctl - 32); // changed session under the same pid
  assert.equal(write(app, reused, 8), -9);
  assert.equal(ready(other, b), 2);
  words(8).copy(buffer);
  assert.equal(write(other, b, 8), 8);
  gpu.reset();
  assert.equal(ready(other, b), 5);
  assert.equal(read(other, b, 8), 8);
  assert.equal(word(buffer), 15);
  assert.equal(ready(other, b), 4);
  assert.equal(read(other, b, 8), -32);
  assert.equal(call(6, b, 0, other), 0);
  present(0);
  assert.equal(open(other), -19);
  assert.equal(word(page, ctl / 8 - 2), 0);
  assert.equal(word(page, ctl / 8 - 3), 0);
  console.log('GPU route: real gpuqueue + GpuQueueDevice, 64 KiB, private resources, watch, PID/session, loss and revoke passed');
}

function sessions() {
  const { call, page, buffer } = kernel(1);
  const open = (pid, rights = 1) => call(22, 8, rights, pid);
  const ready = (pid, fd, mask = 5) => call(18, fd, mask, pid);
  const snapshot = (pid, fd) => {
    assert.equal(ready(pid, fd), 1);
    assert.equal(call(7, fd, 24, pid), 24);
    const result = [word(buffer), word(buffer, 1), word(buffer, 2)];
    assert.equal(ready(pid, fd), 0);
    assert.equal(call(7, fd, 24, pid), -11);
    return result;
  };
  const wakeCount = () => word(page, ctl / 8 - 1);
  const switchTo = slot => assert.equal(call(21, slot), slot);
  for (const pid of [42, 81, 84, 85, 88]) assert.equal(open(pid), -13);
  assert.equal(open(80, 3), -13);
  const first = open(80), background = open(87);
  assert.ok(first > 0 && background > first);
  assert.equal(open(80), -16);
  assert.equal(ready(80, first, 2), -13);
  assert.equal(call(8, first, 24, 80), -13);
  assert.equal(call(13, first, 0, 80), 24);
  assert.equal(call(7, first, 23, 80), -22);
  assert.equal(call(7, first, 24, 87), -9);
  assert.equal(ready(87, first), -9);
  assert.equal(call(6, first, 0, 87), -9);
  assert.deepEqual(snapshot(80, first), [1, 1, 1]);
  assert.deepEqual(snapshot(87, background), [1, 0, 1]);
  assert.equal(call(22, 4, 1, 87), -13);
  assert.equal(call(22, 7, 3, 87), -13);
  const reader = call(22, 4, 1, 80);
  assert.equal(call(7, reader, 32, 80), 32);
  const before = wakeCount();
  switchTo(1);
  assert.ok(wakeCount() > before);
  assert.equal(ready(80, reader), 5);
  assert.deepEqual(snapshot(80, first), [2, 0, 1]);
  assert.deepEqual(snapshot(87, background), [2, 1, 1]);
  switchTo(1);
  call(15, 9); // unrelated PTY
  assert.equal(ready(80, first), 0);
  const idle = wakeCount();
  call(15, 3);
  assert.ok(wakeCount() > idle);
  assert.equal(ready(87, background), 0);
  assert.deepEqual(snapshot(80, first), [3, 0, 2]);
  switchTo(0);
  assert.deepEqual(snapshot(80, first), [4, 1, 2]);
  assert.equal(call(7, reader, 32, 80), 32);
  assert.equal(word(buffer), 4);
  assert.equal(call(7, reader, 32, 80), -9);
  const reopened = call(22, 4, 1, 80);
  assert.ok(reopened > reader);
  assert.equal(call(7, reopened, 32, 80), 32);
  const physical = call(22, 1, 1);
  assert.ok(physical > 0);
  const sink = call(22, 2, 2);
  key.copy(buffer);
  assert.equal(call(8, sink, key.length), key.length);
  assert.equal(ready(80, reopened), 1);
  call(15, 3);
  assert.equal(call(7, reopened, 65624, 80), 32);
  assert.equal(word(buffer), 5); // old job's key discarded, only reset delivered
  assert.equal(call(7, reopened, 65624, 80), -11);
  assert.deepEqual(snapshot(80, first), [5, 1, 3]);
  switchTo(1);
  words(4095).copy(page, ring); // pending physical prefix at re-acquisition
  switchTo(0);
  const current = call(22, 4, 1, 80);
  assert.equal(call(7, current, 32, 80), 32);
  assert.equal(call(7, physical, 1), 1);
  key.copy(buffer);
  assert.equal(call(8, sink, key.length), key.length);
  assert.equal(call(7, current, 65624, 80), -11);
  call(15, 3);
  call(15, 3);
  assert.deepEqual(snapshot(80, first), [9, 1, 5]);
  assert.deepEqual(snapshot(87, background), [5, 0, 1]);
  // Loss of the actual registration is permanent even after the same pid returns.
  call(23, 0);
  assert.equal(ready(80, first), 4);
  assert.equal(call(7, first, 24, 80), -9);
  const replaced = open(80);
  assert.ok(replaced > first);
  words(80).copy(page, ctl - 32);
  assert.equal(ready(80, replaced), 4);
  words(0).copy(page, ctl - 32);
  assert.equal(call(7, replaced, 24, 80), -9);
  // procExit and successful exec both call deviceBusRevokePid before reuse.
  let old = 0;
  for (let i = 0; i < 48; i++) {
    const fd = open(80);
    assert.ok(fd > old);
    call(3, 0, 0, 80);
    assert.equal(ready(80, fd), -9);
    assert.equal(call(7, fd, 24, 80), -9);
    old = fd;
  }
  assert.equal(call(6, background, 0, 87), 0);
  assert.equal(ready(87, background), -9);
  console.log('Session: background subscription, coalesced switches, PTY epoch, ownership and reuse passed');
}

function foreground() {
  const { call, page, buffer } = kernel(1);
  const owner = 80;
  words(0, owner, 85).copy(page, ctl + 40);
  const sub = call(22, 8, 1, owner);
  const screen = call(22, 7, 3, owner);
  const current = (serial, pty = 3, pid = owner, fd = sub) => {
    words(pty).copy(page, ctl - 48);
    return call(27, fd, serial, pid);
  };
  const snapshot = () => {
    assert.equal(call(7, sub, 24, owner), 24);
    return [word(buffer), word(buffer, 1), word(buffer, 2)];
  };
  assert.ok(sub > 0 && screen > 0);
  assert.equal(current(1), 0); // guessed, not delivered
  assert.deepEqual(snapshot(), [1, 1, 1]);
  assert.equal(current(1), 1);
  words(1).copy(page, ctl - 88);
  assert.equal(current(1), 1, 'a helper of the same subject is not a new foreground job');
  for (const mode of [2, 3, 4, 5, 6, 7, 8]) {
    words(mode).copy(page, ctl - 88);
    assert.equal(current(1), 0, `a delivered serial does not authorize mixed or empty group ${mode}`);
  }
  words(0).copy(page, ctl - 88);
  assert.equal(current(1, 3, 81), 0);
  assert.equal(current(1, 3, owner, screen), 0);
  assert.equal(current(1, 4), 0);
  assert.equal(current(1, -1), 0);
  words(1).copy(page, ctl - 40);
  assert.equal(current(1), 0); // hung up
  words(0).copy(page, ctl - 40);
  call(26, 0, 0, 81);
  assert.equal(call(18, sub, 5, owner), 0);
  const wakes = word(page, ctl / 8 - 1);
  const input = call(22, 4, 1, owner);
  assert.ok(input > 0);
  assert.equal(call(7, input, 32, owner), 32);
  const source = call(22, 1, 1);
  const sink = call(22, 2, 2);
  assert.ok(source > 0 && sink > 0);
  key.copy(buffer);
  assert.equal(call(8, sink, key.length), key.length);
  call(26, 0, 0, owner);
  assert.ok(word(page, ctl / 8 - 1) > wakes);
  assert.equal(current(1), 0);
  assert.equal(current(2), 0);
  assert.deepEqual(snapshot(), [2, 1, 1]);
  assert.equal(current(2), 1);
  assert.equal(call(7, input, 65624, owner), 32 + key.length, 'stream offer keeps the first queued key');
  assert.deepEqual(buffer.subarray(32, 32 + key.length), key);
  call(15, 3);
  call(15, 3);
  assert.equal(current(2), 0);
  assert.deepEqual(snapshot(), [4, 1, 3]);
  assert.equal(current(4), 1);
  call(21, 1);
  assert.deepEqual(snapshot(), [5, 0, 3]);
  assert.equal(current(5), 0);
  call(21, 0);
  assert.deepEqual(snapshot(), [6, 1, 3]);
  assert.equal(current(6), 0); // screen lease not yet reacquired
  const display = call(22, 7, 3, owner);
  assert.ok(display > screen);
  assert.equal(current(4), 0);
  assert.equal(current(6), 1);
  assert.equal(call(6, sub, 0, owner), 0);
  assert.equal(current(6), 0);
  call(26, 0, 0, owner);
  assert.equal(call(18, sub, 5, owner), -9);
  console.log('Foreground guard: delivered serial, stream notice, job, display, PTY and revocation passed');
}

function screen() {
  const { call, page, buffer } = kernel(1);
  const grid = ctl - 8192;
  const owner = 80;
  const watch = fd => call(18, fd, 7, owner);
  const query = fd => call(7, fd, 48, owner);
  const open = () => call(22, 7, 3, owner);
  words(0, 81).copy(page, ctl + 40);
  assert.equal(open(), -13);
  words(owner).copy(page, ctl + 48);
  words(81).copy(page, grid + 8);
  assert.equal(open(), -13);
  words(0).copy(page, grid + 8);
  assert.equal(call(22, 7, 3, 81), -13);
  assert.equal(call(22, 7, 2, owner), -13);
  const raw = call(22, 4, 1, owner);
  assert.equal(call(7, raw, 32, owner), 32);
  const focus = word(buffer, 1);
  const fd = open();
  assert.ok(fd > 0);
  assert.equal(open(), -16);
  assert.equal(watch(fd), 3);
  assert.equal(call(7, fd, 47, owner), -22);
  assert.equal(query(fd), 48);
  const epoch = word(buffer, 4);
  assert.ok(epoch > 0);
  assert.deepEqual(buffer.subarray(0, 48), words(8, 4, 9, 18, epoch, focus));
  assert.equal(watch(fd), 2);
  const send = bytes => { bytes.copy(buffer); return call(8, fd, bytes.length, owner); };
  const narrow = (1n << 56n) + 0xabcdef123456n;
  const wide = 2n << 56n;
  const batch = words(epoch, 1, 3, 4, 2, 0, 0, 2, 1, 65, narrow, 2, 6, 2, 38190, wide, 0, 0);
  assert.equal(send(batch), batch.length);
  assert.equal(page.readUInt32LE(grid + 128 + 8), 65);
  assert.equal(page.readBigUInt64LE(grid + 128 + 64 + 16), narrow | (1n << 55n));
  assert.equal(page.readUInt32LE(grid + 128 + 512 + 24), 38190);
  assert.deepEqual(page.subarray(grid + 16, grid + 48), words(1, 3, 4, 1));
  const committed = Buffer.from(page.subarray(grid, grid + 1200));
  for (const [i, value] of [[1,2],[2,4],[3,8],[4,3],[5,1],[11,4],[12,7],[13,-1],[14,0xd800],
    [14,0x110000],[15,3n << 56n],[15,1n << 55n],[15,-(1n << 63n)],[15,0],[16,65],[17,narrow]]) {
    const bad = Buffer.from(batch);
    words(66).copy(bad, 9 * 8); // the first span is valid and would alter the screen
    words(value).copy(bad, i * 8);
    assert.equal(send(bad), -22, `field ${i}`);
    assert.deepEqual(page.subarray(grid, grid + 1200), committed);
  }
  assert.equal(send(batch.subarray(0, -8)), -22);
  assert.equal(send(Buffer.concat([batch, words(0)])), -22);
  assert.equal(send(words(epoch, 0, 0, 0, 0, 0)), 48);
  assert.equal(word(page, grid / 8 + 2), 2);
  words(1).copy(page, grid);
  call(19, 0);
  assert.equal(watch(fd), 3);
  assert.equal(send(batch), -116); // Live descriptor, stale grid epoch.
  assert.equal(query(fd), 48);
  assert.equal(word(buffer), 9);
  assert.ok(word(buffer, 4) > epoch);
  assert.equal(send(batch), -116);
  call(14, 1);
  assert.equal(watch(fd), 4);
  assert.equal(query(fd), -9);
  assert.equal(send(batch), -9);
  console.log('Display: dimensions, watch, atomic spans, cursor, invalid batches, stale and focus passed');
}

function run(image, kind, data = Buffer.alloc(0), expected = Buffer.alloc(0), deny = false) {
  const frontend = image.readUInt16LE(6) === 1;
  const { call, page, buffer, tick } = kernel(kind);
  const pid = frontend ? 80 : 42;
  const rx = ring + 2 * 12288, send = rx + 4224;
  let publish, consumer;
  if (!frontend && kind && !deny) {
    consumer = call(22, 4, 1, 80);
    assert.equal(call(7, consumer, 32, 80), 32);
  }
  if (frontend) {
    words(80).copy(page, ctl + 48);
    words(1).copy(page, ctl - 64);
    assert.ok(call(22, 1, 1) > 0);
    publish = call(22, 2, 2);
    assert.ok(publish > 0);
    const exchange = slot + 2 * 512;
    words(21, 1, 1).copy(page, exchange);
    page.write('data.exchange', exchange + 32);
    page.write('ZCB1', exchange + 224);
    for (const start of [rx, send]) words(0, 0, 21, 0).copy(page, start);
    assert.equal(call(16, 0, 0, pid), 0);
  }
  if (deny) call(3);
  const thread = Buffer.alloc(96);
  words(500000016, 0, 0, 0, 0, 0, 500000056, 11, 17, 23).copy(thread);
  const frames = [];
  const ops = [];
  const exchangeBytes = [];
  let cursor = 0, tag = 0, memory;
  function svc(envelope) {
    const sq = Buffer.from(envelope);
    assert.equal(sq.length, 96);
    assert.deepEqual(sq.subarray(0, 32), words(11, 17, 23, ++tag));
    assert.equal(word(sq, 5), 0);
    assert.equal(word(sq, 10), 0);
    const read = (a, n) => Buffer.from(memory.snapshotRam(BigInt(a), n));
    const write = (a, b) => memory.writeRange(BigInt(a), BigInt(b.length), b);
    function vectors(i) {
      const table = read(word(sq, i), word(sq, i + 1) * 16);
      return Array.from({ length: table.length / 16 }, (_, j) => [word(table, j * 2), word(table, j * 2 + 1)]);
    }
    const input = Buffer.concat(vectors(6).map(([a, n]) => read(a, n)));
    const op = word(sq, 4), fd = word(input);
    if (op === 4) {
      assert.equal(input.length, 8);
      assert.equal(fd, frontend ? 0 : deny ? 1 : 3);
      write(word(sq, 11), words(11, 17, 23, tag, 0, 0, 0, 0));
      ops.push(op);
      return 0n;
    }
    const n = op === 6 ? 0 : word(input, 1);
    ops.push(op);
    assert.ok([22, 6, 7, 8, 28].includes(op));
    assert.equal(input.length, op === 6 ? 8 : 16 + (op === 8 ? n : 0));
    if (op === 7 && cursor < data.length) {
      const size = Math.min(n, data.length > 4096 ? 4096 : 13, data.length - cursor);
      const start = word(page, ring / 8);
      for (let i = 0; i < size; i++) page[ring + 128 + (start + i) % 4096] = data[cursor++];
      words(start + size).copy(page, ring);
    }
    if (op === 8) input.copy(buffer, 0, 16);
    let result = call(op === 28 ? 18 : op, fd, n, pid);
    if (frontend && op === 28 && fd % 2 ** 32 === 0x40000002 && result === 0) {
      tick();
      result = call(18, fd, n, pid);
    }
    if (frontend && op === 28 && n === 2) {
      assert.equal(result, 0);
      assert.equal(word(page, send / 8 + 4), fd);
      if (exchangeBytes.length === 0) {
        words(fd).copy(page, rx + 32);
        words(4095, 0).copy(page, send); // exactly one free byte
      } else {
        words(4096).copy(page, send + 8); // host drained the old prefix
      }
      result = call(18, fd, n, pid);
      assert.equal(result, 2);
    }
    if (frontend && result === -11) {
      assert.equal(op, 7, 'a writable exchange must not block on the next write');
      assert.equal(n, 65624);
      key.copy(buffer);
      assert.equal(call(8, publish, key.length), key.length);
      result = call(op, fd, n, pid);
    } else if (result === -11 && op === 7) {
      assert.equal(cursor, data.length);
      words(18, 0).copy(page, slot);
      call(4, 5);
      result = call(op, fd, n);
      assert.equal(result, -9);
    }
    if (frontend && op === 8 && fd % 2 ** 32 === 0x40000002) {
      assert.equal(result, n);
      assert.deepEqual(input.subarray(16), words(1, 4));
    } else if (frontend && op === 8 && n === 48) {
      assert.equal(result, 48);
      assert.equal(word(page, (ctl - 8192) / 8 + 2), 1);
    } else if (frontend && op === 8) {
      assert.equal(result, exchangeBytes.length === 0 ? 1 : 7);
      const start = word(page, send / 8) - result;
      for (let i = 0; i < result; i++) exchangeBytes.push(page[send + 128 + (start + i) % 4096]);
      if (exchangeBytes.length === 8) {
        assert.deepEqual(Buffer.from(exchangeBytes), words(1234567));
        words(7654321).copy(page, rx + 128);
        words(8).copy(page, rx);
      }
    } else if (op === 8) {
      assert.equal(result, n);
      if (kind) {
        assert.equal(call(7, consumer, 65624, 80), n + 32);
        assert.equal(word(buffer), kind);
        assert.equal(word(buffer, 3), n);
        frames.push(Buffer.from(buffer.subarray(32, n + 32)));
      } else {
        const start = word(page, tx / 8 + 1);
        assert.equal(word(page, tx / 8), start + n);
        frames.push(Buffer.from(Array.from({ length: n }, (_, i) => page[tx + 128 + (start + i) % 4096])));
        words(start + n).copy(page, tx + 8);
      }
    }
    const status = result === -13 ? 3 : result === -9 ? 9 : 0;
    assert.ok(status || result >= 0);
    const out = status || op === 6 ? Buffer.alloc(0) : op === 7 ? Buffer.concat([words(result), buffer.subarray(0, result)]) : words(result);
    let used = 0;
    if (out.length) for (const [a, len] of vectors(8)) {
      const part = out.subarray(used, used + len);
      if (part.length) write(a, part);
      used += part.length;
    }
    assert.equal(used, out.length);
    write(word(sq, 11), words(11, 17, 23, tag, status, used, 0, 0));
    return BigInt(status);
  }
  const runtime = new Runtime({ platform: { svc }, extraMappings: [
    { kind: 'ram', start: 500000000n, memory: thread, readable: true, writable: false, executable: false },
  ] });
  const guest = runtime.loadExecutable(image, { role: frontend ? 'exec' : 'driver', registers: [0n, 500000016n] });
  memory = guest.memory;
  const result = guest.core.runSlice(50000000);
  if (result.fault) console.error(result.fault, ops, memory.describeMappings());
  assert.equal(result.kind, 'halt', String(result.fault?.message));
  assert.deepEqual(Buffer.concat(frames), expected);
  assert.equal(cursor, deny ? 0 : data.length);
  assert.equal(ops.pop(), 4);
  if (frontend) assert.deepEqual(ops, [22, 28, 7, 6, 22, 7, 7, 22, 7, 8, 6, 22, 28, 8, 28, 8, 7, 6, 6, 22, 6,
    22, 28, 8, 28, 7, 6]);
  else if (deny) assert.deepEqual(ops, [22]);
  else assert.deepEqual(ops.slice(kind ? -2 : -1), kind ? [6, 6] : [6]);
}

try {
  ptyLifecycle();
  const modules = ['devicebus', 'devicegrid', 'inputhub', 'netchannel', 'gpuqueue', 'cryptodev'];
  const gpuFixture = 'Toolchain/fixtures/kabi-device-gpu.obr';
  const consoleImage = compile('console', ['Toolchain/fixtures/kabi-device-console.obr', gpuFixture,
    'ZerOS-PRO/Kernel/Fs/congrid.obr', 'ZerOS-PRO/Kernel/Fs/conline.obr',
    'ZerOS-PRO/Kernel/Proc/terminals.obr', 'ZerOS-PRO/Kernel/Fs/console.obr', 'ZerOS-PRO/Kernel/Fs/conscroll.obr',
    ...modules.map(name => path.join(drv, name + '.obr')), '--heap-bytes', '4194304']);
  kernel(0, consoleImage);
  supervisor = compile('probe', ['Toolchain/fixtures/kabi-device.obr', gpuFixture, 'ZerOS-PRO/Kernel/Fs/keyboard.obr',
    'ZerOS-PRO/Kernel/Fs/congrid.obr', ...modules.map(name => path.join(drv, name + '.obr')),
    '--heap-bytes', '4194304']);
  checks();
  noMirrorBypass();
  applications();
  gpuRouting();
  sessions();
  foreground();
  screen();
  const frontend = compile('frontend', ['Toolchain/fixtures/kabi-device-app.obr']);
  assert.equal(frontend.readUInt16LE(6), 1);
  run(frontend, 1);
  console.log('Frontend: ZBIN kind=1, ZKABI2 endpoints 4/5/6/7/8/9 passed');
  for (const [name, kind, data] of [['kbd', 1, key], ['mouse', 2, pointer], ['inputdev', 0, pointer]]) {
    const image = compile(name, [`Driver/Input/${name}.obr`, '-driver']);
    assert.equal(image.readUInt16LE(6), 3);
    const twice = Buffer.concat([data, data]);
    if (kind) words(2).copy(twice, data.length);
    run(image, kind, twice, twice);
    run(image, kind, data, Buffer.alloc(0), true);
    if (kind === 1) {
      const large = Buffer.concat([words(1, 0, 1, 0, 5, 0, 65536), Buffer.alloc(65536, 65)]);
      run(image, kind, large, large);
      run(image, kind, words(1, 0, 1, 0, 5, 0, 65537), Buffer.alloc(0));
    }
    if (kind) {
      run(image, kind, data.subarray(0, -1), Buffer.alloc(0));
      const bad = Buffer.from(data);
      if (kind === 1) bad[56] = 255; else bad.fill(0, 16, 24);
      run(image, kind, bad, Buffer.alloc(0));
    }
    console.log(`${name}: ZBIN kind=3, ZKABI2 and ZCP3 device channel passed`);
  }
} finally { fs.rmSync(work, { recursive: true, force: true }); }
