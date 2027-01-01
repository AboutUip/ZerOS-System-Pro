import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { repo, work, compile, ZbinRuntime } from './fixtures/kabi-auth-runtime.mjs';
import { kernelSources } from './Build/Plan.mjs';

// Only replace the boot entry. Proc, scheduler, wait queues, fd tables, memory
// accounting, terminal ownership, and all four Wire operations are production.
const target = kernelSources(repo, { root: work });
const start = path.join(repo, 'ZerOS-PRO/Kernel/Init/start.obr');
const fixture = path.join(repo, 'Toolchain/fixtures/kabi-threads.obr');
assert.equal(target.sources.filter(file => file === start).length, 1);
const files = target.sources.map(file => file === start ? fixture : file);
try {
  const image = compile('threads.zbin', ...files, ...target.modeFlags, ...target.includes.flatMap(x => ['-I', x]));
  const app = compile('user.zbin', path.join(repo, 'Toolchain/fixtures/kabi-threads-user.obr'));
  const base = 67000000n, ram = Buffer.alloc(24000000);
  const clock = Buffer.alloc(64);
  clock.writeUInt32LE(0x4b4c435a); clock.writeUInt32LE(65536, 4);
  const at = offset => Number(offset);
  const bridge = (start, b) => ({
    kind: 'bridge', start, length: BigInt(b.length), readable: true, writable: true,
    read(offset, width) {
      if (b === clock) clock.writeBigUInt64LE(ram.readBigUInt64LE(0), 32);
      return width === 8 ? b.readBigUInt64LE(at(offset)) : BigInt(b.readUIntLE(at(offset), width));
    },
    write(offset, value, width) {
      if (width === 8) b.writeBigUInt64LE(BigInt.asUintN(64, value), at(offset));
      else b.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), at(offset), width);
    },
    moveBytes(src, dest, len) { b.copyWithin(at(dest), at(src), at(src) + Number(len)); return true; },
    readBytes: (offset, len) => Uint8Array.from(b.subarray(at(offset), at(offset) + Number(len))),
    writeBytes(offset, bytes) { b.set(bytes, at(offset)); },
    fillBytes(offset, len, byte) { b.fill(byte, at(offset), at(offset) + Number(len)); },
  });
  const slots = new Map(), events = [];
  const span = 4000000n, first = 8589934592n - span, replacement = 82000000n;
  const bounds = [], publications = [];
  let committedSlot;
  let current = base + 256n;
  const runtime = new ZbinRuntime({ extraMappings: [bridge(base, ram), bridge(first, Buffer.alloc(Number(span))),
    bridge(805437440n, app), bridge(9663741952n, clock)],
    platform: { platformCall(group, operation, args, core) {
      const op = Number(operation);
      const [cpu, slot, entry, stack, arg] = args;
      if (group === 2n && op === 1) return slot === 11n ? 2n : 0n;
      assert.equal(group, 1n);
      if (op === 36) return 0n;
      if (op === 48) return current;
      events.push(op);
      if (op === 7) {
        assert.equal(cpu, 4n);
        assert.equal(entry, span);
        assert.ok(slot === first || slot === replacement);
        if (publications.length === 2) assert.equal(slot, replacement);
        bounds.push(slot);
        return 0n;
      }
      if (op === 47) {
        assert.equal(cpu, 4n);
        assert.equal(slot, bounds.at(-1) + 1048576n);
        assert.ok(entry >= 64n && entry <= span - 1048576n);
        if (publications.length === 1) {
          assert.equal(slots.size, 1, 'exec holds exactly the outgoing capture');
          [committedSlot] = slots.keys();
        }
        publications.push(bounds.at(-1));
        return 0n;
      }
      if (op === 52 || op === 40) {
        assert.ok(!slots.has(slot), `occupied slot ${slot}`);
        if (op === 52) {
          if (entry === 0n) assert.deepEqual([stack, arg], [0n, 0n]);
          else {
            assert.equal(arg, 0x123456789abcdefn);
            if (entry !== 0x400010n || stack !== 0x600000n) return -14n;
          }
          if (ram.readBigUInt64LE(8) === 1n) ram.writeBigUInt64LE(2000n, 0);
        }
        slots.set(slot, op === 40 ? current : base + 1024n);
        return 0n;
      }
      if (op === 53) {
        if (committedSlot !== undefined) {
          assert.equal(cpu, committedSlot, 'drop must consume the captured exec slot');
          committedSlot = undefined;
        }
        assert.equal(slots.delete(cpu), true);
        return 0n;
      }
      if (op === 41) {
        assert.ok(slots.has(slot), `unowned slot ${slot}`);
        current = slots.get(slot); slots.delete(slot); return 0n;
      }
      if (op === 3) {
        const cq = Number(current - base) + 128;
        assert.equal(ram.readBigUInt64LE(cq + 32), slot);
        return 0n;
      }
      assert.ok([1, 9].includes(op), `unexpected OS ${op}`);
      return 0n;
    } } });
  const { core } = runtime.loadExecutable(image, { supervisor: true });
  const result = core.runSlice(80_000_000);
  assert.equal(result.kind, 'halt', `${result.fault?.message} step ${ram.readBigUInt64LE(16)} events ${events.slice(-20)}`);
  assert.equal(core.getRegister(0), 0n, `thread check ${core.getRegister(0)}; events ${events}`);
  assert.equal(slots.size, 0);
  assert.deepEqual(publications, [first, replacement]);
  assert.equal(committedSlot, undefined);
  const commit = events.lastIndexOf(47);
  assert.deepEqual(events.slice(commit - 2, commit + 2), [40, 7, 47, 53], 'capture once, bind, publish, retire old slot');
  for (const op of [52, 53, 40, 41, 3, 9]) assert.ok(events.includes(op), `OS ${op}`);
  console.log('ZCP3 product kernel, boot fixture only: thread, join, finish, fork, rollback, terminal owner passed', events);
} finally { fs.rmSync(work, { recursive: true, force: true }); }
