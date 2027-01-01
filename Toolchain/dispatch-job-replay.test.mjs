/* Offline supervisor replay: the platform models protected SQ ownership,
   capture/restore, notifications and time. It never fabricates a CQ. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundle, ram, repo, runtimeSource } from './zcp3-migration-fixture.mjs';
import { kernelSources, kernelZbinArgs, resolveObrc } from './Build/Plan.mjs';
import { encodeOfferReply, encodeNasWireReply, parseOfferRequest, parseNasWireRequest } from '../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs';

const compiler = resolveObrc(repo);
const temp = process.env.KABI_WORKDIR ?? os.tmpdir();
const work = fs.mkdtempSync(path.join(temp, 'dispatch-jobs-'));
const base = 67000000;
const stage = 805437440;
const pack = (...words) => {
  const bytes = Buffer.alloc(words.length * 8);
  words.forEach((word, i) => bytes.writeBigInt64LE(BigInt(word), i * 8));
  return bytes;
};
const field = bytes => Buffer.concat([pack(bytes.length), bytes]);

function memoryNas(opcode, args, cpu, app) {
  const [port, at, length, output, room] = args;
  assert.equal(port, 2n);
  if (opcode === 5) {
    const bytes = Buffer.from(cpu.memory.readRange(at, length));
    const verb = bytes[0];
    const parsed = verb === 22 ? parseNasWireRequest(bytes[1], bytes.subarray(8), Number(room))
      : parseOfferRequest(bytes, Number(room));
    assert.equal(parsed.status, 0, `NAS request ${verb}/${bytes[1]} ${bytes.toString('hex')}`);
    const { path: filename, handle } = parsed.request;
    if (filename && !['/', '/after'].includes(filename)) return -2n;
    const directory = filename === '/';
    const info = { ino: directory ? 1 : 2, kind: directory ? 2 : 1, size: directory ? 0 : app.length,
      mode: 0o755, uid: 0, gid: 0, dev: 1, nlink: 1, mtimeNs: 1000000n, context: 'public' };
    let reply;
    if (verb === 22) {
      const op = bytes[1];
      if (op === 1) reply = encodeNasWireReply(op, { handle: 7 });
      else if (op === 22 || op === 23) reply = encodeNasWireReply(op, info);
      else if (op === 2) reply = app.subarray(Number(parsed.request.offset));
      else assert.fail(`NAS Wire operation ${op}`);
    } else if (verb === 2) reply = encodeOfferReply(verb, { handle: 7 });
    else if (verb === 3) { assert.equal(handle, 7); reply = Buffer.alloc(0); }
    else reply = encodeOfferReply(verb, { ...info, mtime: 1 });
    assert.ok(reply.length <= Number(room));
    if (reply.length > 0) cpu.memory.writeRange(output, BigInt(reply.length), reply, { allowDevice: false });
    return BigInt(reply.length);
  }
  /* NAS read writes directly into the caller's staging range. */
  assert.equal(opcode, 6, `NAS operation ${args}`);
  const [, handle, offset, dest, capacity] = args;
  assert.equal(handle, 7n);
  const bytes = app.subarray(Number(offset), Number(offset + capacity));
  if (bytes.length > 0) cpu.memory.writeRange(dest, BigInt(bytes.length), bytes, { allowDevice: false });
  return BigInt(bytes.length);
}

function compile(sources, output, args) {
  const result = spawnSync(compiler, [...sources, ...args, '-o', output], { cwd: work, encoding: 'utf8', timeout: 90000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return fs.readFileSync(path.join(work, output));
}

try {
  const target = kernelSources(repo, { root: work });
  fs.writeFileSync(path.join(work, 'app.obr'), 'deRfun main(): int { return 0; }');
  const app = compile(['app.obr'], 'app.zbin', ['-zbin']);
  const fixture = path.join(repo, 'Toolchain/fixtures/dispatch-job-replay.obr');
  const files = target.sources.map(file => {
    if (path.basename(file) === 'start.obr') return fixture;
    if (path.basename(file) === 'dispatch.obr' && process.env.KABI_JOB_DISPATCH) return path.resolve(process.env.KABI_JOB_DISPATCH);
    return file;
  });
  assert.ok(files.includes(fixture));
  const image = compile(files, 'replay.zbin', [...kernelZbinArgs, ...target.includes.flatMap(dir => ['-I', dir])]);
  const { ZbinRuntime } = await bundle(runtimeSource);
  const modes = process.argv.slice(2);
  for (const mode of modes.length > 0 ? modes : ['shared', 'sleep', 'deadline', 'exit', 'quiet-exit', 'raw-halt', 'exec', 'exec-split', 'shared-exec']) {
    const bus = Buffer.alloc(104 * 1024 * 1024);
    const clock = Buffer.alloc(64);
    clock.writeUInt32LE(0x4b4c435a);
    clock.writeUInt32LE(65536, 4);
    clock.writeBigUInt64LE(1000n, 32);
    const shared = mode.startsWith('shared');
    bus.writeBigUInt64LE(shared ? 1n : 0n, base + 8);
    const resident = new Map(), captured = new Map(), replies = new Map();
    const trace = [];
    const locks = new BigInt64Array(4096);
    const staging = Buffer.alloc(74 * 1024 * 1024);
    app.copy(staging);
    let nextSq = base + 8192;
    let done = false;
    const childCore = shared ? 4 : 5;
    const isSleep = mode === 'sleep' || mode === 'deadline';
    const isExit = ['exit', 'quiet-exit', 'raw-halt'].includes(mode);
    const offer = (core, op, input, room, deadline = 0n) => {
      const task = resident.get(core);
      assert.ok(task?.running && task.request === 0, `offer op${op} to core ${core}: ${JSON.stringify(task)}`);
      const sq = nextSq;
      nextSq += 1024;
      pack(1, 1, 1, sq, op, 0, input.length ? sq + 192 : 0, input.length ? 1 : 0,
        room ? sq + 224 : 0, room ? 1 : 0, deadline, sq + 128).copy(bus, sq);
      pack(sq + 320, input.length).copy(bus, sq + 192);
      pack(sq + 640, room).copy(bus, sq + 224);
      input.copy(bus, sq + 320);
      bus.writeBigInt64LE(99n, sq + 160);
      task.request = sq;
      task.running = false;
      trace.push(`op${op}@${core} pid=${task.pid}`);
      return sq;
    };
    const cq = sq => Number(bus.readBigInt64LE(sq + 160));
    const result = sq => [0, 8, 16].map(off => Number(bus.readBigInt64LE(sq + 640 + off)));
    const checkReply = (sq, status) => {
      assert.equal(cq(sq), status, trace.join('\n'));
      assert.equal(replies.get(sq), 1, 'exactly one pass');
    };
    let parentWait, sleep, stopWrite, exit, endWait, exec, stoppedAgain;
    let queuedExec = false;
    let installed = 0;
    const tick = () => 17n;
    const steps = [() => { parentWait = offer(4, 83, pack(0, 2), 24); return 4n << 32n; }];
    if (isSleep) steps.push(() => {
      offer(5, 84, pack(4, 0, 1 << 18), 8);
      return 5n << 32n;
    }, () => {
      sleep = offer(5, 24, pack(12000000000n), 8, mode === 'deadline' ? 10000000000n : 0n);
      return 5n << 32n;
    });
    if (!isExit) steps.push(() => {
      assert.equal(cq(parentWait), 99);
      stopWrite = offer(6, 8, Buffer.concat([pack(bus.readBigInt64LE(base + 16), 1), Buffer.from([26])]), 8);
      if (mode.includes('exec')) {
        exec = offer(childCore, 39, Buffer.concat([field(Buffer.from('/after')), field(field(Buffer.from('after'))), field(Buffer.alloc(0))]), 0);
        queuedExec = true;
      }
      return 6n << 32n;
    }, () => {
      if (!queuedExec) return tick();
      queuedExec = false;
      return BigInt(childCore) << 32n;
    }, tick, () => {
      checkReply(stopWrite, 0);
      if (exec) {
        assert.equal(installed, 1, 'production loader committed the replacement');
        assert.equal(cq(exec), 99, 'committed exec does not reply into its outgoing image');
        assert.equal(replies.has(exec), false);
      }
      checkReply(parentWait, 0);
      assert.deepEqual(result(parentWait), [3, 2, 20]);
      stoppedAgain = offer(4, 83, pack(3, 3), 24);
      return 4n << 32n;
    }, () => {
      checkReply(stoppedAgain, 0);
      assert.deepEqual(result(stoppedAgain), [0, 0, 0], 'stop notice is consumed exactly once');
      endWait = offer(4, 83, pack(3, 2), 24);
      return 4n << 32n;
    }, () => {
      if (sleep) assert.equal(cq(sleep), 99);
      if (mode === 'deadline') clock.writeBigUInt64LE(11000000000n, 32);
      return 17n;
    }, () => {
      if (sleep) assert.equal(cq(sleep), 99, 'a stopped wait cannot time out before CONT');
      offer(6, 29, pack(3, 3), 0);
      return 6n << 32n;
    }, tick, tick);
    if (mode === 'quiet-exit') steps.push(() => {
      exit = offer(5, 4, pack(37), 0);
      resident.get(5).quiet = true;
      return 0n; // Request is protected, but secondary indicators have not published.
    }, tick, () => {
      assert.equal(cq(parentWait), 99);
      assert.equal(cq(exit), 99);
      return 5n << 32n;
    });
    else if (mode === 'raw-halt') steps.push(() => {
      const task = resident.get(5);
      task.running = false;
      task.armed = true;
      return 0n;
    }, tick, () => {
      assert.equal(cq(parentWait), 99, 'halted but armed image is still runnable');
      resident.get(5).armed = false;
      return 17n;
    });
    else steps.push(() => {
      if (sleep) {
        if (mode === 'sleep') {
          assert.equal(cq(sleep), 99, 'CONT rearms sleep without a premature CQ');
          clock.writeBigUInt64LE(12000000000n, 32);
        }
        return 17n;
      }
      exit = offer(childCore, 4, pack(37), 0);
      return BigInt(childCore) << 32n;
    });
    if (isSleep) steps.push(() => {
      checkReply(sleep, mode === 'deadline' ? 13 : 0);
      exit = offer(5, 4, pack(37), 0);
      return 5n << 32n;
    });
    steps.push(tick, tick, () => {
      if (exit) checkReply(exit, 0);
      const wait = endWait ?? parentWait;
      checkReply(wait, 0);
      assert.deepEqual(result(wait), [3, 1, mode === 'raw-halt' ? 139 : 37]);
      done = true;
      return null;
    });
    const platform = { platformCall(groupId, operation, args, cpu, address) {
      const group = Number(groupId), op = Number(operation);
      assert.equal(address === 0n, args.length === 0);
      const [core, slot] = args.map(Number);
      if (group === 2) {
        const [, field, index] = args.map(Number);
        const task = resident.get(index);
        if (field === 5) return task?.running ? 1n : 0n;
        if (field === 10) return -1n;
        if (field === 11) return task?.request && !task.quiet ? 2n : 0n;
        if (field === 16) return task?.armed ? 1n : 0n;
        if (field === 17 || field === 18) return task?.request && !task.quiet ? 1n : 0n;
        if (field === 19) return mode !== 'exec-split' && queuedExec ? 1n : 0n;
        if ([13, 21].includes(field)) return 0n;
        assert.fail(`query ${args}`);
      }
      if (group === 4) return memoryNas(op, args, cpu, app);
      assert.equal(group, 1, `platform ${group}/${op}`);
      if (op === 36) return 2n;
      if (op === 6) {
        assert.ok(steps.length > 0, trace.join('\n'));
        clock.writeBigUInt64LE(clock.readBigUInt64LE(32) + 1000000n, 32);
        const value = steps.shift()();
        if (value === null || value === 0n) return value;
        cpu.memory.writeRange(args[0], 8n, pack(value), { allowDevice: false });
        return 1n;
      }
      if (op === 47) {
        if (!resident.has(core)) resident.set(core, { pid: core - 2, running: true, request: 0 });
        return 0n;
      }
      if (op === 37 || op === 42) {
        if (op === 37) {
          assert.equal(core, childCore);
          assert.ok(!resident.has(core));
          installed++;
          resident.set(core, { pid: 3, running: false, request: 0 });
        }
        return 0n;
      }
      if (op === 53) { assert.ok(captured.delete(core), 'drop the outgoing exec context'); return 0n; }
      if (op === 48) return BigInt(resident.get(core)?.request ?? 0);
      if (op === 40) {
        const task = resident.get(core);
        assert.ok(task && !captured.has(slot), `capture ${core}/${slot}`);
        task.running = false;
        captured.set(slot, task); resident.delete(core);
        trace.push(`capture ${task.pid}@${core} -> ${slot}`);
        return 0n;
      }
      if (op === 41) {
        assert.ok(!resident.has(core) && captured.has(slot), `restore ${core}/${slot}`);
        const task = captured.get(slot);
        resident.set(core, task); captured.delete(slot);
        trace.push(`restore ${task.pid}@${core} <- ${slot}`);
        return 0n;
      }
      if (op === 1 || op === 3) {
        const task = resident.get(core);
        assert.ok(task, `os ${op} without context ${core}`);
        if (op === 1) {
          assert.equal(task.request, 0, 'do not schedule an unanswered SQ');
          task.running = true;
        } else {
          assert.ok(task.request && cq(task.request) === slot, 'pass a committed CQ');
          replies.set(task.request, (replies.get(task.request) ?? 0) + 1);
          trace.push(`pass op${bus.readBigInt64LE(task.request + 32)}@${core}: ${slot}`);
          task.request = 0;
        }
        return 0n;
      }
      if (op === 9) { resident.delete(core); return 0n; }
      if (op === 7) return 0n;
      if (op === 43) return locks[core / 8];
      if (op === 44) { locks[core / 8] = args[1]; return 0n; }
      if (op === 45) {
        if (locks[core / 8] !== BigInt.asIntN(64, args[1])) return 1n;
        locks[core / 8] = args[2]; return 0n;
      }
      if (op === 46) { const old = locks[core / 8]; locks[core / 8] += args[1]; return old; }
      assert.fail(`unexpected OS ${op} ${args}`);
    } };
    const { core } = new ZbinRuntime({ platform, addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
      extraMappings: [ram(0, bus), ram(stage, staging), ram(9663741952n, clock)],
    }).loadExecutable(image, { supervisor: true });
    let stop;
    for (let i = 0; i < 64; i++) {
      stop = core.runSlice(1000000);
      if (stop.kind !== 'limit') break;
    }
    assert.ok(done, `${mode}: ${stop.fault?.message ?? `${stop.kind} r0=${core.getRegister(0)}`}\n${trace.join('\n')}`);
    console.log(`${mode}: ${stop.state.retired} instructions; ${trace.join('; ')}`);
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
