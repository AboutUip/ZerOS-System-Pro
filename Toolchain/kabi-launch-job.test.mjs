import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compile, repo, work, words, text, ZbinRuntime } from './fixtures/kabi-auth-runtime.mjs';
import { kernelSources } from './Build/Plan.mjs';

function bridge(start, buffer) {
  return {
    kind: 'bridge', start, length: BigInt(buffer.length), readable: true, writable: true,
    read(offset, width) {
      return width === 8 ? buffer.readBigUInt64LE(Number(offset)) : BigInt(buffer.readUIntLE(Number(offset), width));
    },
    write(offset, value, width) {
      if (width === 8) buffer.writeBigUInt64LE(BigInt.asUintN(64, value), Number(offset));
      else buffer.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), Number(offset), width);
    },
    moveBytes(src, dest, len) { buffer.copyWithin(Number(dest), Number(src), Number(src + len)); return true; },
    readBytes(offset, len) { return Uint8Array.from(buffer.subarray(Number(offset), Number(offset + len))); },
    writeBytes(offset, bytes) { buffer.set(bytes, Number(offset)); },
    fillBytes(offset, len, byte) { buffer.fill(byte, Number(offset), Number(offset + len)); },
  };
}

function body(name, inherit = Buffer.alloc(0)) {
  const argv = text(name);
  return Buffer.concat([text(name), words(argv.length), argv, words(0, inherit.length), inherit]);
}
function batch(placement, mode, ...stages) {
  return Buffer.concat([words(placement, 0, mode, stages.length), ...stages.flatMap(stage => [words(stage.length), stage])]);
}

try {
  const target = kernelSources(repo, { root: work });
  const start = path.join(repo, 'ZerOS-PRO/Kernel/Init/start.obr');
  assert.equal(target.sources.filter(file => file === start).length, 1);
  const fixture = path.join(repo, 'Toolchain/fixtures/kabi-launch-job.obr');
  const kernel = compile('launch-job.zbin', ...target.sources.map(file => file === start ? fixture : file),
    ...target.modeFlags, ...target.includes.flatMap(dir => ['-I', dir]));
  const appSource = path.join(work, 'job-child.obr');
  fs.writeFileSync(appSource, 'deRfun main(): int { return 37; }\n');
  const app = compile('job-child.zbin', appSource);
  const bad = Buffer.alloc(app.length);

  const base = 67000000n, sq = base + 256n;
  const ram = Buffer.alloc(34000000), clock = Buffer.alloc(64);
  clock.writeUInt32LE(0x4b4c435a); clock.writeUInt32LE(65536, 4);
  const firstWindow = (1n << 33n) - 4000000n, pool = 878891392n, quantum = 8388608n;
  const windows = Array.from({ length: 20 }, (_, i) => bridge(pool + quantum * BigInt(i) + 1048576n, Buffer.alloc(65536)));
  const ok = body('/ok');
  const writer = body('/ok', words(0, 1));
  const reader = body('/ok', words(0, 0));
  const full = batch(0, 0, ...Array(16).fill(ok));
  const requests = [full, Buffer.concat([full, Buffer.of(0)]), full.subarray(0, -1),
    batch(2, 1, ok, body('/bad')), batch(2, 1, ok, ok), batch(2, 1, writer, reader), batch(1, 0, ok),
    batch(2, 1, ok, ok), ok, batch(2, 1, ok)];
  requests[9].writeBigUInt64LE(0x7fff_ffff_ffff_ffffn, 8);
  requests.forEach((request, i) => Buffer.concat([words(request.length), request]).copy(ram, 4096 + i * 4096));
  words(1048577).copy(ram, 4096 + 10 * 4096);
  const writerPair = 5 * 4096 + 8 + 32 + 8 + ok.length;
  ram.writeBigUInt64LE(BigInt(writerPair), 40);
  ram.writeBigUInt64LE(BigInt(writerPair + 8 + writer.length), 48);

  // Model the platform transport. Guest installations are real ZBIN instances;
  // an OS capture moves the installation and its pending request together.
  let live = { request: sq, origin: firstWindow }, origin = firstWindow, span = 4000000n;
  let ordinary;
  const slots = new Map(), files = new Map(), counts = new Map();
  const events = [];
  let nextHandle = 1;
  const apps = new ZbinRuntime();
  const clockBridge = bridge(9663741952n, clock);
  const clockRead = clockBridge.read;
  clockBridge.read = (offset, width) => {
    clock.writeBigUInt64LE(ram.readBigUInt64LE(0), 32);
    return clockRead(offset, width);
  };
  const runtime = new ZbinRuntime({ extraMappings: [bridge(base, ram), clockBridge,
    bridge(805437440n, Buffer.from(app)), bridge(872550400n, Buffer.alloc(6340992)),
    bridge(firstWindow + 1048576n, Buffer.alloc(65536)),
    ...windows], platform: { platformCall(groupId, operation, args, core) {
    const op = Number(operation), group = Number(groupId);
    const [cpu, a, b, c, d] = args;
    const which = Number(ram.readBigUInt64LE(8));
    if (group === 2 && op === 1) return a === 11n ? 2n : 0n;
    if (group === 4 && (op === 5 || op === 6)) {
      assert.equal(cpu, 2n, 'only the in-memory NAS port is available');
      if (op === 6) {
        const file = files.get(a);
        assert.ok(file);
        const data = file.subarray(Number(b), Number(b + d));
        if (data.length) core.memory.writeRange(c, BigInt(data.length), data);
        return BigInt(data.length);
      }
      const request = Buffer.from(core.memory.readRange(a, b));
      const verb = request[0];
      let reply;
      if (verb === 3) {
        assert.ok(files.delete(BigInt(request.readUInt16LE(2))));
        return 0n;
      }
      const name = request.toString('utf8', 10, 10 + request.readUInt16LE(8));
      assert.ok(name === '/ok' || name === '/bad', name);
      if (verb === 17) {
        reply = Buffer.alloc(320);
        reply[0] = 1;
        reply.writeBigUInt64LE(BigInt(app.length), 8);
        reply.writeUInt32LE(0o755, 24);
        reply.writeBigUInt64LE(1n, 40);
      } else {
        assert.equal(verb, 2);
        reply = Buffer.alloc(2);
        reply.writeUInt16LE(nextHandle);
        files.set(BigInt(nextHandle++), name === '/ok' ? app : bad);
      }
      assert.ok(reply.length <= d);
      core.memory.writeRange(c, BigInt(reply.length), reply);
      return BigInt(reply.length);
    }
    assert.equal(group, 1, `platform operation ${group}/${op} (${args})`);
    if (op === 36) return 0n;
    if (op === 48) return live?.request ?? 0n;
    events.push([which, op]);
    if (op === 7) { origin = a; span = b; }
    else if (op === 9) { if (cpu === 5n) ordinary = undefined; else live = undefined; }
    else if (op === 37) {
      assert.equal(cpu === 5n ? ordinary : live, undefined, 'loader must own a vacant core');
      const installed = { origin, image: apps.loadExecutable(core.memory.readRange(a, b),
        { addressSpace: { start: origin + 4194304n, end: origin + span } }) };
      if (cpu === 5n) ordinary = installed;
      else live = installed;
    } else if (op === 47) {
      const installed = cpu === 5n ? ordinary : live;
      assert.equal(a, installed.origin + 1048576n);
      if (installed.origin === firstWindow) return 0n;
      assert.equal(core.memory.readRange(a, b)[0], 1, 'argv is published before capture');
      counts.set(which, (counts.get(which) ?? 0) + 1);
      if (which === 4) ram.writeBigUInt64LE(2000n, 0);
    } else if (op === 40) {
      assert.ok(live && !slots.has(a));
      slots.set(a, live); live = undefined;
    } else if (op === 41) {
      live = slots.get(a);
      assert.equal(live?.origin, origin);
      slots.delete(a);
    } else if (op === 53) {
      assert.ok(slots.get(cpu)?.image, 'rollback or exit drops an installed image, never the caller');
      slots.delete(cpu);
    } else if (op === 1) {
      if (which === 8) {
        assert.equal(cpu, 5n);
        assert.equal(ordinary.image.core.runSlice(10000).kind, 'halt');
        assert.equal(ordinary.image.core.getRegister(0), 37n);
        return 0n;
      }
      assert.equal(which, 5, 'no installation can run before its job commits');
      assert.equal(ram.readBigUInt64LE(256 + 160), 0n, 'caller CQ must already be successful');
      assert.equal(live.origin, ram.readBigUInt64LE(16));
      const child = live.image.core;
      assert.equal(child.runSlice(10000).kind, 'halt');
      ram.writeBigUInt64LE(child.getRegister(0), 24);
    } else {
      assert.fail(`OS ${op} (${args})`);
    }
    return 0n;
  } } });
  const { core } = runtime.loadExecutable(kernel, { supervisor: true });
  let result;
  for (let i = 0; i < 120; i++) {
    result = core.runSlice(1_000_000);
    if (result.kind !== 'limit') break;
  }
  assert.equal(result.kind, 'halt', `${result.fault?.message}; fault address ${result.fault?.address}; window ${origin}/${span}; recent events ${JSON.stringify(events.slice(-24))}`);
  assert.equal(core.getRegister(0), 0n, `kernel launch check ${core.getRegister(0)}; case ${ram.readBigUInt64LE(8)}; recent events ${JSON.stringify(events.slice(-24))}`);
  assert.deepEqual([...counts], [[3, 1], [4, 1], [7, 1], [0, 16], [6, 2], [5, 2], [8, 1]]);
  assert.equal(slots.size, 0);
  assert.equal(files.size, 0);
  assert.equal(live.request, sq);
  console.log('ZCP3 launchJob: split vectors, SMALL/invalid/oversize input, 16 members, loader/deadline/window rollback, PTY handoff, pipe inheritance/EOF, short leader, generation-safe PID/PGID/SID reuse and op2 passed');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
