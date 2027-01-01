import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compile, repo, work, words, text, ZbinRuntime } from './fixtures/kabi-auth-runtime.mjs';
import { kernelSources } from './Build/Plan.mjs';
import { parseNasWireRequest, encodeNasWireReply, encodeOfferReply } from '../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs';

function bridge(start, data) {
  return {
    kind: 'bridge', start, length: BigInt(data.length), readable: true, writable: true,
    read(at, n) {
      if (n === 8) return data.readBigUInt64LE(Number(at));
      let value = 0n;
      for (let i = n - 1; i >= 0; i--) value = (value << 8n) | BigInt(data[Number(at) + i]);
      return value;
    },
    write(at, v, n) {
      if (n === 8) data.writeBigUInt64LE(BigInt.asUintN(64, v), Number(at));
      else for (let i = 0; i < n; i++) data[Number(at) + i] = Number((v >> BigInt(8 * i)) & 255n);
    },
    moveBytes(a, b, n) { data.copyWithin(Number(b), Number(a), Number(a) + Number(n)); return true; },
    readBytes(a, n) { return Uint8Array.from(data.subarray(Number(a), Number(a) + Number(n))); },
    writeBytes(a, b) { data.set(b, Number(a)); },
    fillBytes(a, n, b) { data.fill(b, Number(a), Number(a) + Number(n)); },
  };
}

const join = (...parts) => Buffer.concat(parts);
const counted = bytes => join(words(bytes.length), bytes);
const all = (1n << 64n) - 1n;
function stage(name, targets) {
  return join(text(name), counted(text('child')), words(0), counted(words(...targets.flatMap(t => [0, t]))));
}
function launch({ name = '/bin/ok', deny = '/blocked', targets = [0, 1, 2], cwd = all, flags = 0, extra = 0 } = {}) {
  const body = stage(name, targets);
  const bytes = join(words(flags, cwd, 2), text(deny), text('/samples/other'), counted(body));
  return join(words(bytes.length + extra, bytes.length - targets.length * 16), bytes, Buffer.of(0));
}

try {
  const target = kernelSources(repo, { root: work });
  const start = path.join(repo, 'ZerOS-PRO/Kernel/Init/start.obr');
  const fixture = path.join(repo, 'Toolchain/fixtures/kabi-managed.obr');
  assert.ok(target.sources.includes(start));
  const kernel = compile('managed.zbin', ...target.sources.map(f => f === start ? fixture : f),
    ...target.modeFlags, ...target.includes.flatMap(dir => ['-I', dir]));
  const user = path.join(work, 'managed-child.obr');
  fs.writeFileSync(user, 'deRfun main(): int { return 37; }\n');
  const app = compile('managed-child.zbin', user);
  const base = 67000000n, sq = base + 256n, first = (1n << 33n) - 4000000n;
  const ram = Buffer.alloc(34000000), clock = Buffer.alloc(64);
  clock.writeUInt32LE(0x4b4c435a); clock.writeUInt32LE(65536, 4);
  const timer = bridge(9663741952n, clock);
  const read = timer.read;
  timer.read = (at, n) => { clock.writeBigUInt64LE(ram.readBigUInt64LE(0), 32); return read(at, n); };
  const job = join(words(1, 0, 0, 1), counted(stage('/bin/ok', [])));
  const segment = (name, stdin, stdout) => counted(join(text(name), counted(text('stage')), words(0),
    counted(words(stdin, 0, stdout, 1, 2, 2))));
  const pipeline = join(words(0, 0, 0, 2), segment('/bin/ls', 0, 333333), segment('/bin/ok', 444444, 1));
  const executable = name => { const data = stage(name, []); return join(words(data.length, 0), data); };
  [launch(), launch({ extra: -1 }), launch({ extra: 1 }), launch({ deny: '/' }), launch({ deny: '/x/../y' }),
    launch({ flags: 1 }), launch({ targets: [0, 2, 2] }), launch({ targets: [0, 1, 2, 3] }),
    launch({ cwd: 999 }), launch({ name: '/bin/setid' }), launch({ name: '/bin/swap' }), launch(),
    join(words(job.length, 0), job), executable('/bin/ok'), executable('/bin/setid'),
    join(words(pipeline.length, pipeline.indexOf(words(333333)), pipeline.indexOf(words(444444))), pipeline),
    join(words(stage('/bin/ls', [0, 1, 2]).length, 0), stage('/bin/ls', [0, 1, 2]))
  ].forEach((r, i) => r.copy(ram, 4096 + i * 2048));

  const windows = Array.from({ length: 8 }, (_, i) => bridge(878891392n + BigInt(i) * 8388608n + 1048576n, Buffer.alloc(65536)));
  const files = new Map(), slots = new Map(), events = [];
  const plain = { ino: 81, kind: 1, nlink: 1, uid: 1234, gid: 2345, mode: 0o644, size: 3,
    dev: 1, generation: 1, accessed: 0n, changed: 0n, mtimeNs: 0n, context: 'public' };
  const directory = ino => ({ ...plain, ino, kind: 2, size: 0, mode: 0o755 });
  const binary = { ...plain, ino: 71, uid: 0, gid: 0, size: app.length, mode: 0o755 };
  const blocked = { ...plain, ino: 91 };
  const entries = new Map([
    ['/', directory(1)], ['/home', directory(2)], ['/samples', directory(3)], ['/bin', directory(4)],
    ['/bin/ok', binary], ['/bin/setid', { ...binary, ino: 72, mode: 0o4755 }], ['/bin/swap', { ...binary, ino: 73 }],
    ['/bin/cat', { ...binary, ino: 75, mode: 0o777 }], ['/bin/su', { ...binary, ino: 76 }],
    ['/bin/.private', { ...binary, ino: 77 }], ['/bin/alias', blocked],
    ['/bin/ls', { ...binary, ino: 74 }], ['/samples/secret', { ...plain, ino: 85, context: 'system_u:object_r:secret_t:s0' }],
    ['/samples/plain', plain], ['/blocked', blocked], ['/samples/alias', blocked],
    ['/samples/linked', { ...plain, ino: 82, nlink: 2 }], ['/samples/other', { ...plain, ino: 83 }],
    ['/samples/noaccess', { ...plain, ino: 84, uid: 1337, mode: 0o600 }],
    ['/samples/.hidden', { ...plain, ino: 86 }], ['/samples/dir', directory(87)],
    ['/samples/nosearch', { ...directory(88), mode: 0o444 }], ['/samples/nolist', { ...directory(89), mode: 0o111 }],
    ['/samples/foreign', { ...plain, dev: 2, ino: 90 }], ['/samples/retired', { ...plain, ino: 94 }],
    ['/samples/revoked', { ...directory(95), context: 'system_u:object_r:secret_t:s0' }],
    ['/empty', directory(96)], ['/empty/.invisible', { ...plain, ino: 97 }],
    ['/etc', directory(98)], ['/broken', directory(99)], ['/broken/file', { ...plain, ino: 100 }],
    ['/large', directory(101)],
  ]);
  for (let i = 0; i < 270; i++) entries.set(`/large/file-${i}`, { ...plain, ino: 200 + i });
  let largePages = 0, largeStats = 0;
  let reads = 0, snapshots = 0, releases = 0, pathStats = 0, handleStats = 0;
  let current = { origin: first, request: sq }, second, origin = first, span, next = 1, started = 0;
  const apps = new ZbinRuntime();
  function nas(op, args, memory) {
    const [port, a, b, c, d] = args;
    assert.equal(port, 2n);
    if (op === 6) {
      assert.ok(files.has(a));
      const source = files.get(a) === '/samples/plain' ? Buffer.from('ABC') : app;
      if (source !== app) reads++;
      const bytes = source.subarray(Number(b), Number(b + d));
      if (bytes.length) memory.writeRange(c, BigInt(bytes.length), bytes);
      return BigInt(bytes.length);
    }
    const packet = Buffer.from(memory.readRange(a, b));
    const verb = packet[0];
    const generation = 1 + Number(ram.readBigUInt64LE(48));
    if (verb === 3) { assert.ok(files.delete(BigInt(packet.readUInt16LE(2)))); return 0n; }
    let reply;
    if (verb === 13) {
      const parent = packet.toString('utf8', 24, 24 + packet.readUInt16LE(22));
      assert.equal(entries.get(parent)?.kind, 2, parent);
      if (parent === '/large') largePages++;
      const rows = [];
      for (const [name, meta] of entries) {
        if (name === '/' || path.posix.dirname(name) !== parent) continue;
        const child = Buffer.from(path.posix.basename(name));
        const row = Buffer.alloc(31); row[0] = meta.kind; row.writeUInt16LE(child.length, 29);
        row.writeBigUInt64LE(BigInt(meta.size + (parent === '/broken' ? 1 : 0)), 1);
        row.writeBigInt64LE(meta.mtimeNs, 9); row.writeUInt32LE(meta.mode, 17);
        row.writeUInt32LE(meta.uid, 21); row.writeUInt32LE(meta.gid, 25);
        rows.push(join(row, child));
      }
      rows.sort((a, b) => Buffer.compare(a.subarray(31), b.subarray(31)));
      const token = Number(packet.readBigUInt64LE(2)), cursor = Number(packet.readBigUInt64LE(10));
      if (token) assert.equal(token, snapshots);
      const end = Math.min(cursor + (parent === '/large' ? 100 : 4), rows.length);
      reply = join(words(token || ++snapshots, end, rows.length), Buffer.of(Number(end === rows.length)), ...rows.slice(cursor, end));
    } else if (verb === 14) {
      assert.equal(packet.readUInt32LE(2), ++releases);
      return 0n;
    } else if (verb === 22 && packet[1] === 1) {
      const { status, request } = parseNasWireRequest(1, packet.subarray(8), Number(d));
      assert.equal(status, 0); assert.equal(request.path, '/samples/plain'); assert.equal(request.openMode, 1);
      files.set(BigInt(next), request.path);
      reply = encodeNasWireReply(1, { handle: next++ });
    } else if (verb === 22 && (packet[1] === 22 || packet[1] === 23)) {
      const { status, request } = parseNasWireRequest(packet[1], packet.subarray(8), Number(d));
      assert.equal(status, 0);
      // The wire sentinel becomes an omitted handle in parseNasWireRequest.
      const byPath = packet[1] === 23 && packet.readBigUInt64LE(8) === all;
      if (byPath) assert.ok(request.path && request.handle === undefined);
      const name = byPath ? request.path : files.get(BigInt(request.handle));
      if (name?.startsWith('/large/')) largeStats++;
      assert.ok(entries.has(name), `metadata ${packet[1]}: ${name ?? 'unowned descriptor'}`);
      if (packet[1] === 23) { if (byPath) pathStats++; else handleStats++; }
      const meta = entries.get(name);
      reply = encodeNasWireReply(packet[1], meta === plain ? { ...plain, generation }
        : name === '/bin/swap' && !byPath ? { ...meta, ino: 70 } : meta);
    } else {
      const name = packet.toString('utf8', 10, 10 + packet.readUInt16LE(8));
      assert.ok(entries.has(name), name);
      if (verb === 1) {
        const meta = entries.get(name);
        reply = Buffer.alloc(25); reply[0] = meta.kind; reply.writeUInt32LE(meta.size, 1);
        reply.writeUInt32LE(meta.mode, 13); reply.writeUInt32LE(meta.uid, 17); reply.writeUInt32LE(meta.gid, 21);
      } else if (verb === 17) {
        reply = encodeOfferReply(17, entries.get(name));
      } else {
        assert.equal(verb, 2);
        assert.ok(name === '/bin/ok' || name === '/bin/swap' || name === '/bin/ls');
        reply = Buffer.alloc(2); reply.writeUInt16LE(next);
        files.set(BigInt(next++), name);
      }
    }
    assert.ok(reply.length <= d);
    memory.writeRange(c, BigInt(reply.length), reply);
    return BigInt(reply.length);
  }
  const runtime = new ZbinRuntime({ extraMappings: [bridge(base, ram), timer, ...windows,
    bridge(805437440n, Buffer.from(app)), bridge(872550400n, Buffer.alloc(6340992)),
    bridge(first + 1048576n, Buffer.alloc(65536))], platform: { platformCall(group, operation, args, core) {
    const op = Number(operation);
    const [cpu, a, b] = args;
    if (group === 2n && op === 1) return a === 11n && current?.request ? 2n : 0n;
    if (group === 4n && (op === 5 || op === 6)) return nas(op, args, core.memory);
    assert.equal(group, 1n);
    if (op === 36) return 0n;
    if (op === 48) return ram.readBigUInt64LE(56) || (current?.request ?? 0n);
    events.push(op);
    if (op === 7) { origin = a; span = b; }
    else if (op === 9) { if (cpu === 5n) second = undefined; else current = undefined; }
    else if (op === 37) {
      assert.equal(cpu === 5n ? second : current, undefined);
      const installed = { origin, image: apps.loadExecutable(core.memory.readRange(a, b),
        { addressSpace: { start: origin + 4194304n, end: origin + span } }) };
      if (cpu === 5n) second = installed;
      else current = installed;
    } else if (op === 47) {
      assert.equal((cpu === 5n ? second : current).origin + 1048576n, a);
      if (ram.readBigUInt64LE(8) === 11n) ram.writeBigUInt64LE(2000n, 0);
    } else if (op === 40 || op === 52) {
      assert.ok(current && !slots.has(a));
      slots.set(a, op === 40 ? current : { origin, request: sq, fork: true });
      if (op === 40) current = undefined;
    } else if (op === 41) {
      current = slots.get(a); assert.equal(current?.origin, origin); slots.delete(a);
    } else if (op === 53) {
      assert.ok(slots.delete(cpu));
    } else if (op === 3) {
      assert.equal(current.origin, first);
      assert.equal(ram.readBigUInt64LE(416), a);
    } else if (op === 1) {
      const task = cpu === 5n ? second : current;
      if (task.origin === first) return 0n;
      if (started === 0) assert.equal(task.origin, ram.readBigUInt64LE(16));
      assert.equal(task.image.core.runSlice(10000).kind, 'halt');
      ram.writeBigUInt64LE(task.image.core.getRegister(0), 32);
      if (ram.readBigUInt64LE(40) === 0n) task.request = sq;
      started++;
    } else assert.fail(`unexpected OS ${op} (${args})`);
    return 0n;
  } } });
  const { core } = runtime.loadExecutable(kernel, { supervisor: true });
  const result = core.runSlice(100_000_000);
  const detail = `case ${ram.readBigUInt64LE(8)} status ${ram.readBigInt64LE(24)} OS ${events.slice(-25)}`;
  assert.equal(result.kind, 'halt', `${result.fault?.message} ${result.fault?.address} ${detail}`);
  assert.equal(core.getRegister(0), 0n, `managed check ${core.getRegister(0)} ${detail}`);
  assert.equal(started, 6); assert.equal(files.size, 0); assert.equal(slots.size, 0);
  assert.equal(reads, 2, 'only the two authorized Wire reads reached the peer');
  assert.ok(pathStats > 0 && handleStats > 0 && snapshots > 0);
  assert.equal(releases, snapshots);
  assert.equal(largePages, 3, 'one frozen directory walk, including all three NAS pages');
  assert.equal(largeStats, 270, 'one extended identity lookup per child');
  console.log('Synthetic ZNP2:', { pathStats, handleStats, snapshots, releases, reads, largePages, largeStats });
  console.log('Wire 16/17: filtered overlays, mixed/hidden-only directories, cross-tree isolation, small pages, revocation, stale cursors and release passed');
  console.log('Wire 5/93: mode 1 + 7 read ABC; mode 0, writes, protected object/alias, hard link, stale generation, denied sibling and DAC failure rejected');
  console.log('ZCP3 managed: 15/90 guarded metadata, static image + inherited PTY, pipe stages, multi-core admission, detached subtree cancellation, STOP/deadline, owner revocation and reap passed');
} finally { fs.rmSync(work, { recursive: true, force: true }); }
