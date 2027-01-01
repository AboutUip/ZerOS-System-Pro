// Production supervisor with a private, memory-only NAS peer and clock.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bundle, ram, repo, runtimeSource } from './zcp3-migration-fixture.mjs';
import { kernelSources, resolveObrc } from './Build/Plan.mjs';
import { parseNasWireRequest, encodeNasWireReply, encodeOfferReply } from '../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kabi-guard-'));
const { ZbinRuntime } = await bundle(runtimeSource);
const layout = kernelSources(repo, { root: work });
const output = path.join(work, 'guard.zbin');
let image, shell, libraries;
try {
  const built = spawnSync(resolveObrc(repo), [path.join(repo, 'Toolchain/fixtures/kabi-guard.obr'),
    path.join(repo, 'ZerOS-PRO/Kernel/Test/probe.obr'), ...layout.sources.filter(f => path.basename(f) !== 'start.obr'),
    ...layout.modeFlags, ...layout.includes.flatMap(dir => ['-I', dir]), '-I', path.join(repo, 'Compiler/ObrCompiler/lib'),
    '--progress=never', '-o', output], { cwd: work, encoding: 'utf8', windowsHide: true });
  assert.equal(built.status, 0, built.stderr + built.stdout);
  image = fs.readFileSync(output);
  const app = path.join(repo, 'ZerOS-PRO/Resource/App/sh');
  const lib = path.join(repo, 'Compiler/ObrCompiler/lib');
  function compile(name, sources, flags = []) {
    const dirs = [app, lib, path.join(repo, 'ZerOS-PRO/Hardware/Memory'), ...fs.readdirSync(app, { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => path.join(app, entry.name))];
    const r = spawnSync(resolveObrc(repo), [...sources, ...dirs.flatMap(d => ['-I', d]), ...flags, '-o', name],
      { cwd: work, encoding: 'utf8', windowsHide: true });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return fs.readFileSync(path.join(work, name));
  }
  const parts = fs.readdirSync(app, { recursive: true }).filter(f => f.endsWith('.obr') && !f.endsWith('-check.obr') && f !== 'sh.obr');
  shell = compile('sh.zbin', ['sh.obr', ...parts].map(f => path.join(app, f)));
  libraries = ['obr/text/line', 'obr/term/key', 'obr/keymap', 'obr/sys/oct', 'obr/fs/path'].map(mod => {
    const name = mod.replaceAll('/', '.');
    return { name, bytes: compile(name + '.zdll', [path.join(lib, mod + '.obr')], ['-shared']) };
  });
} finally { fs.rmSync(work, { recursive: true, force: true }); }

const file = (ino, kind = 1, nlink = 1) => ({ ino, kind, nlink, uid: 0, gid: 0, mode: kind === 2 ? 0o700 : 0o644,
  size: kind === 2 ? 0 : 3, dev: 7, generation: 1, accessed: 0n, changed: 0n, mtimeNs: 0n, context: 'public' });
const plain = file(31), denied = file(32);
const entries = new Map([['/', file(1, 2)], ['/tmp', file(10, 2)], ['/tmp/plain', plain],
  ['/资料', file(11, 2)], ['/资料/说明.txt', { ...file(35), mode: 0o440 }], ['/tmp/说明.txt', { ...file(36), mode: 0o600 }],
  ['/资料/禁止', file(37)], ['/资料/别名', file(37)], ['/资料/多链接', file(38, 1, 2)],
  ['/tmp/禁止', file(45)], ['/tmp/别名', file(45)], ['/tmp/多链接', file(46, 1, 2)],
  ['/tmp/受限', file(47, 2)], ['/tmp/受限/正文', file(48)],
  ['/资料/受限', file(39, 2)], ['/资料/受限/正文', file(40)], ['/资料/.pi', file(41, 2)], ['/资料/.pi/config.json', file(42)],
  ['/tmp/.config', file(43, 2)], ['/tmp/.config/应用', file(44)],
  ['/tmp/deny', denied], ['/tmp/alias', denied], ['/tmp/linked', file(33, 1, 2)], ['/tmp/other', file(34)]]);
const handles = new Map();
let reads = 0, phase = 0, nextHandle = 41, unicodeReads = 0, snapshots = 0, releases = 0;
function offer(b, room) {
  if (b[0] === 13) {
    const parent = b.subarray(24, 24 + b.readUInt16LE(22)).toString();
    const names = [...entries.keys()].filter(name => name !== '/' && path.posix.dirname(name) === parent);
    const header = Buffer.alloc(25); header.writeBigUInt64LE(BigInt(++snapshots)); header.writeBigUInt64LE(BigInt(names.length), 8);
    header.writeBigUInt64LE(BigInt(names.length), 16); header[24] = 1;
    return Buffer.concat([header, ...names.map(name => {
      const text = Buffer.from(path.posix.basename(name)); const row = Buffer.alloc(31 + text.length);
      row[0] = entries.get(name).kind; row.writeUInt16LE(text.length, 29); text.copy(row, 31); return row;
    })]);
  }
  if (b[0] === 14) { assert.equal(b.readUInt32LE(2), ++releases); return Buffer.alloc(0); }
  if (b[0] === 17) {
    const name = b.subarray(10, 10 + b.readUInt16LE(8)).toString();
    // This volume accepts case aliases on lookup, but lists only the actual spelling.
    const object = entries.get(name.replace(/\.TXT$/, '.txt'));
    return object ? encodeOfferReply(17, object) : -2;
  }
  if (b[0] === 3) { assert.ok(handles.delete(b.readUInt32LE(2))); return Buffer.alloc(0); }
  assert.equal(b[0], 22);
  const op = b[1], parsed = parseNasWireRequest(op, b.subarray(8), room);
  assert.equal(parsed.status, 0);
  const r = parsed.request;
  if (op === 1) {
    assert.ok(['/tmp/plain', '/tmp/other', '/tmp/说明.txt', '/资料/说明.txt'].includes(r.path), r.path); assert.equal(r.openMode, 1);
    const handle = nextHandle++; handles.set(handle, entries.get(r.path)); return encodeNasWireReply(op, { handle });
  }
  assert.ok([22, 23].includes(op), `unexpected operation ${op}`);
  const object = r.path ? entries.get(r.path) : handles.get(r.handle);
  assert.ok(object, JSON.stringify(r, (_, v) => typeof v === 'bigint' ? String(v) : v));
  return encodeNasWireReply(op, object);
}
const clock = Buffer.alloc(4096), bytes = Buffer.alloc(128 * 1024 * 1024);
clock.writeUInt32LE(0x4b4c435a); clock.writeUInt32LE(1 << 16, 4); clock.writeBigUInt64LE(1000000n, 32);
let sh;
const runtime = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
  extraMappings: [ram(0n, bytes), ram(9663741952n, clock)], platform: { platformCall(group, op, args, core) {
    if (group === 1n && op === 3n) {
      assert.deepEqual(args, [5n, 0n], 'complete the managed shell exit');
      return 0n;
    }
    if (group === 1n && op === 9n) {
      assert.deepEqual(args, [5n], 'release the managed shell core');
      return 0n;
    }
    if (group === 1n && op === 49n) {
      const [target, action, address, length, rights] = args;
      assert.equal(target, 5n, 'map only the managed shell, never the supervisor');
      assert.ok(sh);
      return sh.memory.anonymousRange(action, address, length, rights, 0x1000000000n, 0x2000000000n, 4096n, []);
    }
    assert.equal(group, 4n, `unexpected platform request ${group}/${op} (${args})`);
    const [port, a, b, out, room] = args;
    assert.equal(port, 2n);
    const stage = Number(Buffer.from(core.memory.readRange(88750000n, 8n)).readBigUInt64LE());
    if (stage !== phase) {
      phase = stage;
      entries.set('/tmp/plain', phase === 1 ? file(50) : plain);
      entries.set('/tmp/moved', plain); entries.set('/tmp/missing', file(51));
      if (phase === 2) {
        entries.set('/tmp', file(52, 2));
        entries.set('/资料/更名', file(39, 2)); entries.set('/资料/更名/正文', file(40));
        entries.set('/资料/移出', file(53, 2)); entries.set('/资料/移出/正文', file(54));
      }
    }
    if (op === 6n) {
      const f = handles.get(Number(a));
      if (f.ino === 35 || f.ino === 36) {
        assert.equal(b, 0n); unicodeReads++;
        core.memory.writeRange(out, 1n, Buffer.from([f.ino === 36 ? 65 : 66])); return 1n;
      }
      assert.equal(handles.get(Number(a)), plain); assert.equal(phase, 0); assert.equal(b, BigInt(reads++));
      core.memory.writeRange(out, 1n, Buffer.from([81 + Number(b)])); return 1n;
    }
    assert.equal(op, 5n);
    const result = offer(Buffer.from(core.memory.readRange(a, b)), Number(room));
    if (typeof result === 'number') return BigInt(result);
    assert.ok(BigInt(result.length) <= room);
    if (result.length) core.memory.writeRange(out, BigInt(result.length), result);
    return BigInt(result.length);
  } } });
const { core } = runtime.loadExecutable(image, { supervisor: true });
const box = 88751000n;
const pack = (...args) => {
  const b = Buffer.alloc(args.length * 8);
  args.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), i * 8));
  return b;
};
const unpack = data => Array.from({ length: data.length / 8 }, (_, i) => Buffer.from(data).readBigUInt64LE(8 * i));
const startup = 0x31000000n, initial = Buffer.alloc(4096), argv = ['sh', '-c', 'echo guard-ok'];
pack(3, startup + 64n, 0, 0, startup + 112n).copy(initial);
pack(1, 1, 1).copy(initial, 112);
argv.forEach((text, i) => {
  const pos = 160 + i * 64;
  pack(startup + BigInt(pos), Buffer.byteLength(text)).copy(initial, 64 + 16 * i);
  initial.write(text, pos);
});
let writes = 0;
const guest = new ZbinRuntime({ extraMappings: [ram(startup, initial)], platform: { svc(frame, address, cpu) {
  const [ep, gen, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = unpack(frame);
  assert.equal(object, 0n); assert.equal(deadline, 0n);
  function vectors(p, n) {
    if (!n) return [];
    const values = unpack(cpu.memory.readRange(p, n * 16n));
    return Array.from({ length: Number(n) }, (_, i) => values.slice(i * 2, i * 2 + 2));
  }
  const request = Buffer.concat(vectors(ip, ic).map(([p, n]) => Buffer.from(cpu.memory.readRange(p, n))));
  const out = vectors(xp, xc), room = out.reduce((s, [, n]) => s + n, 0n);
  assert.ok(request.length <= 65536 && room <= 65536n);
  const packet = Buffer.concat([pack(op, request.length, room, 0, 0, 0, 0, 0), request]);
  core.memory.writeRange(box, BigInt(packet.length), packet);
  const result = core.runSlice(5000000);
  assert.equal(result.kind, 'yield', `managed shell op ${op}: ${result.fault?.message}`);
  const [status, used] = unpack(core.memory.readRange(box + 24n, 16n));
  if (op === 8n) { assert.equal(status, 0n); writes++; }
  assert.ok(used <= room);
  let offset = 0n;
  for (const [p, capacity] of out) {
    const n = capacity < used - offset ? capacity : used - offset;
    if (n > 0n) cpu.memory.writeRange(p, n, core.memory.readRange(box + 65600n + offset, n));
    offset += n;
  }
  cpu.memory.writeRange(cq, 64n, pack(ep, gen, queue, tag, status, used, 0, 1));
  return status;
} } });
const ready = core.runSlice(50000000);
assert.equal(ready.kind, 'yield', ready.fault?.message ?? `guard setup ${core.getRegister(0)}`);
sh = guest.loadExecutable(shell, { registers: [0n, startup], libraries }).core;
const finished = sh.runSlice(50000000);
assert.equal(finished.kind, 'halt', finished.fault?.message);
assert.equal(sh.getRegister(0), 0n); assert.ok(writes > 0);
core.memory.writeRange(box, 8n, pack(0));
const stop = core.runSlice(50000000);
assert.equal(stop.kind, 'halt', stop.fault?.message);
assert.equal(core.getRegister(0), 0n, 'managed file checkpoint');
assert.deepEqual([phase, reads], [2, 2]);
assert.equal(unicodeReads, 4);
assert.ok(snapshots > 0); assert.equal(snapshots, releases);
console.log('Independent sh -c echo: managed Wire writes and exact PTY master output passed');
console.log('Wire 5/93 + 7: UTF-8 names in two directories, 0600/0440, unrelated parent FD open/closed, denied folders and hidden configuration passed');
console.log(`kabi-guard: staged owner, private PTY, rollback, cwd, single-link read, fork, aliases and replacement passed (${stop.state.retired} instructions)`);
