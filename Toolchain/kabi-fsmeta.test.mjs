// Exercise the actual ZCP3 handlers, VFS, FD tables, security and NAS codec.
// The port is backed by private in-memory objects. No guest root or server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import paths from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseNasWireRequest, encodeNasWireReply, encodeOfferReply } from '../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const kernel = 'ZerOS-PRO/Kernel/';
const dir = process.env.FSMETA_TEST_OUTPUT || fs.mkdtempSync(paths.join(os.tmpdir(), 'kabi-fsmeta-'));
const compiler = paths.resolve(process.env.OBRC || paths.join(root, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
function compile() {
  const file = paths.resolve(dir, 'probe.zbin');
  const includes = ['Compiler/ObrCompiler/lib', 'ZerOS-PRO/Hardware/Memory', 'ZerOS-PRO/Hardware/Motherboard',
    ...['Sys', 'Fs', 'Fs/vfs', 'Exec', 'Proc', 'Mm', 'Sched', 'Init', 'Drv'].map(d => kernel + d)];
  const sources = ['Sys/fsmeta', 'Sys/kabimetaobject', 'Sys/kabimetaattr', 'Sys/kabimetapath', 'Sys/security',
    'Fs/vfs/Node', 'Fs/vfs/Path', 'Fs/vfs/Perm', 'Fs/fd', 'Fs/nasfd', 'Sys/kabifs', 'Exec/guestsvc'];
  const r = spawnSync(compiler, ['Toolchain/fixtures/kabi-fsmeta.obr', ...sources.map(p => kernel + p + '.obr'),
    ...includes.flatMap(d => ['-I', d]), '--freestanding', '--heap-bytes', '16777216', '-o', file],
    { cwd: root, encoding: 'utf8', windowsHide: true });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return fs.readFileSync(file);
}
const word = v => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b; };
const pack = (...args) => Buffer.concat(args.map(v => {
  if (typeof v === 'number' || typeof v === 'bigint') return word(v);
  const b = Buffer.from(v); return Buffer.concat([word(b.length), b]);
}));
const u = (b, at = 0) => b.readBigInt64LE(at);
const ram = Buffer.alloc(102 * 1024 * 1024);
const at = address => Number(address);
const bridge = { kind: 'bridge', start: 0n, length: BigInt(ram.length), readable: true, writable: true,
  read(p, n) { return n === 8 ? ram.readBigUInt64LE(at(p)) : BigInt(ram.readUIntLE(at(p), n)); },
  write(p, v, n) {
    const val = BigInt.asUintN(n * 8, v);
    if (n === 8) ram.writeBigUInt64LE(val, at(p)); else ram.writeUIntLE(Number(val), at(p), n);
  },
  readBytes(p, n) { return ram.subarray(at(p), at(p) + Number(n)); },
  writeBytes(p, bytes) { ram.set(bytes, at(p)); },
  moveBytes(a, b, n) { ram.copyWithin(at(b), at(a), at(a) + Number(n)); return true; },
  fillBytes(p, n, v) { ram.fill(v, at(p), at(p) + Number(n)); },
};
function object(ino, kind = 1) {
  return { ino, kind, size: 0, mode: kind === 2 ? 0o777 : 0o644, uid: 17, gid: 18, dev: 7, nlink: 1,
    accessed: -1n, changed: 88n, mtimeNs: -123456789n, generation: 1, context: 'public', attrs: new Map() };
}
const original = object(42);
const entries = new Map([['/remote', object(40, 2)], ['/remote/a', original], ['/remote/b', object(43)],
  ['/remote/Ā', object(44)], ['/remote/Ȁ', object(45)], ['/remote/private', { ...object(46), mode: 0o600 }]]);
let fail = 0;
let race;
let nextHandle = 78;
let nextObject = 110;
const handles = new Map([[77, original]]);
const verbs = new Set();
function offer(bytes, room) {
  if (bytes[0] !== 22) {
    if (bytes[0] === 3) {
      assert.ok(handles.delete(bytes.readUInt32LE(2)), 'close an issued handle');
      return Buffer.alloc(0);
    }
    assert.ok([1, 15, 17].includes(bytes[0]), `unexpected NAS verb ${bytes[0]}`);
    const file = entries.get(bytes.subarray(10, 10 + bytes.readUInt16LE(8)).toString());
    return file ? encodeOfferReply(bytes[0], { ...file, mtime: Number(file.mtimeNs / 1000000n) }) : -2;
  }
  const op = bytes[1]; verbs.add(op);
  const parsed = parseNasWireRequest(op, bytes.subarray(8), room);
  assert.equal(parsed.status, 0, `invalid NPOperation ${op}`);
  const r = parsed.request;
  if (race?.op === op && race.path === r.path) {
    entries.set(r.path, race.object);
    race = undefined;
  }
  const file = r.handle !== undefined && r.handle !== -1 ? handles.get(r.handle) : entries.get(r.path);
  if (op === 1) {
    assert.equal(r.openMode & 28, 0, 'existing-object open cannot create or truncate');
    if (!file) return -2;
    const handle = nextHandle++;
    handles.set(handle, file);
    return encodeNasWireReply(op, { handle });
  }
  if (fail === op) { fail = 0; return -8; }
  if (op === 25) {
    const src = entries.get(r.from), dst = entries.get(r.to);
    if (!src) return -2;
    if ((r.checks & 4) && src.kind !== 1) return -4;
    if ((r.checks & 1) && dst) return -11;
    if ((r.checks & 2) && (!dst || BigInt(dst.ino) !== r.expectedObject || dst.mtimeNs !== r.expectedModified)) return -14;
    entries.delete(r.from); entries.set(r.to, src);
  } else if (op === 27 || op === 28) {
    if (file) return -11;
    const parent = entries.get(r.path.slice(0, r.path.lastIndexOf('/')) || '/');
    if (!parent) return -2;
    const directory = op === 27;
    const inherited = (parent.mode & 0o2000) !== 0;
    assert.deepEqual([r.owned.uid, r.owned.gid], [17, 18]);
    const created = { ...object(r.path === '/remote/new' ? 99 : nextObject++, directory ? 2 : 1),
      uid: r.owned.uid, gid: inherited ? parent.gid : r.owned.gid,
      mode: r.owned.permission | (directory && inherited ? 0o2000 : 0),
      context: r.context || parent.defaultContext || 'public' };
    entries.set(r.path, created);
    if (!directory) {
      assert.equal(r.openMode & 12, 12);
      const handle = nextHandle++;
      handles.set(handle, created);
      return encodeNasWireReply(op, { handle });
    }
  } else if (!file) return -2;
  else if (op === 22) return encodeNasWireReply(op, file);
  else if (op === 13) file.size = r.length;
  else if (op === 23) return encodeNasWireReply(op, file);
  else if (op === 24) {
    for (const [i, name] of ['mode', 'uid', 'gid', 'accessed', 'modified'].entries()) {
      if (r.mask & (1 << i)) file[name === 'modified' ? 'mtimeNs' : name] = r[name];
    }
    file.generation++;
  } else if (op === 18) {
    const dataBytes = r.name === 'security.selinux' ? Buffer.from(file.context) : file.attrs.get(r.name);
    return dataBytes ? encodeNasWireReply(op, { dataBytes }) : -16;
  } else if (op === 20) {
    const dataBytes = Buffer.from(['security.selinux', ...file.attrs.keys()].join('\0') + '\0');
    return encodeNasWireReply(op, { dataBytes });
  } else if (op === 21) {
    if (!file.attrs.delete(r.name)) return -16;
  } else if (op === 26) {
    if (r.flags === 1 && file.attrs.has(r.name)) return -11;
    if (r.flags === 2 && !file.attrs.has(r.name)) return -16;
    if (r.name === 'security.selinux') file.context = r.dataBytes.toString();
    else file.attrs.set(r.name, Buffer.from(r.dataBytes));
  } else assert.fail(`unexpected operation ${op}`);
  return Buffer.alloc(0);
}
const platform = { platformCall(group, op, [port, request, length, output, capacity]) {
  assert.equal(group, 4n); assert.equal(op, 5n);
  assert.equal(port, 2n);
  const start = at(request); const room = Number(capacity);
  const body = offer(ram.subarray(start, start + Number(length)), room);
  if (typeof body === 'number') return body;
  assert.ok(body.length <= room);
  ram.set(body, at(output)); return body.length;
} };

try {
  const image = compile();
  const { outputFiles } = await build({ stdin: { contents: 'import { ZerOS } from "./Native/ZbinRuntime"; export default ZerOS.Hardware.Cpu.ZbinRuntime;',
    resolveDir: paths.join(root, 'ZerOS-PRO/Hardware/Cpu') }, bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
  const { default: Runtime } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const { core } = new Runtime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n }, extraMappings: [bridge], platform }).loadExecutable(image, { supervisor: true });
  const page = ram.subarray(88000000);
  const run = () => {
    const stop = core.runSlice(50000000);
    assert.equal(stop.kind, 'yield', stop.fault?.message);
  };
  run();
  const admin = { caps: 1n << 35n };
  let calls = 0;
  function call(op, values, expected = 0, options = {}) {
    const data = Buffer.isBuffer(values) ? values : pack(...values);
    const room = options.room ?? 65536;
    pack(op, data.length, room, options.uid ?? 17, options.caps ?? 0, options.driver ?? 0, options.expired ?? 0,
      options.deny ?? 0, -999, -1, 0, 0, 0).copy(page);
    data.copy(page, 128); calls++;
    run();
    assert.equal(u(page, 96), 0n, 'physical bounds and allocation order');
    assert.equal(u(page, 88), 0n, 'all scratch released');
    const status = Number(u(page, 64)), used = Number(u(page, 72));
    if (expected !== null) assert.equal(status, expected, `case ${calls} op ${op} ${JSON.stringify(values, (_, v) => typeof v === 'bigint' ? String(v) : v)}`);
    if (status === 11) assert.equal(used, options.need);
    else if (status !== 0) assert.equal(used, 0);
    else assert.ok(used <= room);
    return Buffer.from(page.subarray(66000, 66000 + used));
  }
  const seq = () => u(call(96, [1, 0, '']));
  const stat = path => call(90, [-1, path]);
  const path = '/remote/a';
  const initial = seq();
  assert.deepEqual(stat(path), encodeNasWireReply(23, original));
  assert.deepEqual(call(90, [3, '']), stat(path));
  call(90, [-1, path], 11, { room: 109, need: 110 });
  call(90, [3, path], 1); call(90, [999, ''], 24); call(90, [-1, ''], 1);
  call(90, [-1, '/remote/a/'], 18);
  call(90, [-1, 'a'.repeat(8192)], 22);
  call(90, [-1, Buffer.from([0xc0, 0x80])], 1);
  const hidden = call(90, [-1, '/remote/private'], 0, { uid: 19 });
  assert.equal(hidden.length, 104); assert.equal(u(hidden, 96), 0n);
  call(90, [-1, '/remote/a\0extra'], 1); call(90, [-1, path], 3, { deny: 42 });
  call(90, [-1, path], 3, { driver: 1 });
  call(91, [-1, 1, 0o600, 3, 0, 0, 0, path], 1);
  call(91, [-1, 0, 0, 0, 0, 0, 0, path], 1);
  call(91, [-1, 1, 4096, 0, 0, 0, 0, path], 1);
  call(91, [3, 1, 0o4600, 0, 0, 0, 0, ''], 3);
  call(91, [-1, 1, 0o600, 0, 0, 0, 0, '/etc/rc'], 3, { uid: 0 });
  call(91, [-1, 3, 0o600, 3, 0, 0, 0, path], 3);
  call(91, [-1, 1, 0o600, 0, 0, 0, 0, path], 3, { uid: 19 });
  fail = 24;
  call(91, [3, 17, 0o600, 0, 0, 0, 44, ''], 14);
  assert.equal(seq(), initial); assert.equal(original.mode, 0o644);
  call(91, [-1, 24, 0, 0, 0, -9, -99, path]);
  assert.equal(u(stat(path), 56), -9n); assert.equal(u(stat(path), 24), -99n);
  assert.equal(original.mode, 0o644);
  const before = seq();
  call(98, [1, 0, 0, path, '/remote/b'], 17);
  call(98, [2, 43, -1, path, '/remote/b'], 9);
  call(98, [3, 0, 0, path, '/remote/b'], 1);
  fail = 25; call(98, [6, 43, -123456789, path, '/remote/b'], 14);
  assert.equal(seq(), before); assert.equal(entries.get(path), original);
  call(98, [6, 43, -123456789, path, '/remote/b']);
  entries.set(path, object(88));
  call(91, [3, 1, 0o600, 0, 0, 0, 0, '']);
  assert.equal(entries.get(path).mode, 0o644); assert.equal(original.mode, 0o600);
  assert.equal(u(call(90, [3, ''])), 42n);
  const start = seq();
  call(91, [-1, 1, 0o640, 0, 0, 0, 0, '/remote/Ā']);
  assert.equal(u(call(96, [2, start, '/remote/Ȁ'])), 0n, 'same low octet is not a match');
  assert.equal(u(call(96, [2, start, '/remote/Ā'])), start + 1n);
  call(96, [3, seq() + 1n, ''], 9);
  call(96, [2, -1, path], 1); call(96, [1, 1, ''], 1);
  call(96, [2, 0, '/remote/no-such-object'], 10);
  const privateStart = seq();
  call(91, [-1, 16, 0, 0, 0, 0, 2, '/remote/private']);
  assert.equal(u(call(96, [3, privateStart, ''], 0, { uid: 33 })), 0n);
  call(96, [2, privateStart, '/remote/private'], 31, { uid: 33 });
  call(3, []); call(96, [3, privateStart, ''], 9);

  for (const target of ['/tmp/out', path]) {
    const val = Buffer.from([0, 0xff, 0x80, 3]); const name = 'user.颜色';
    const attr = (action, flags, key = name, value = '') => [action, flags, target, key, value];
    const baseline = seq();
    call(94, attr(2, 1, name, val), 11, { room: 7, need: 8 });
    call(94, attr(2, 2, name, val), 26);
    call(94, attr(2, 0, 'trusted.private', val), 3);
    call(94, attr(2, 0, 'security.private', val), 3);
    call(94, attr(2, 0, 'user.bad\0name', val), 1);
    call(94, attr(2, 0, name, Buffer.alloc(4097)), 25);
    call(94, attr(4, 0, name, 'suffix'), 1);
    call(94, attr(2, 0, name, val), 13, { expired: 1 });
    assert.equal(seq(), baseline);
    assert.deepEqual(call(94, attr(2, 1, name, val)), word(0));
    call(94, attr(2, 1, name, 'wrong'), 17);
    call(94, attr(1, 0), 11, { room: 11, need: 12 });
    assert.deepEqual(call(94, attr(1, 0)), pack(val));
    const full = Buffer.alloc(4096, 0xfd);
    call(94, attr(2, 2, name, full));
    assert.deepEqual(call(94, attr(1, 0)), pack(full));
    call(94, attr(2, 0, 'trusted.private', val), 0, admin);
    assert.deepEqual(call(94, attr(3, 0, '')), pack(name + '\0'));
    assert.ok(call(94, attr(3, 0, ''), 0, admin).includes('trusted.private\0'));
    call(94, attr(2, 2)); assert.deepEqual(call(94, attr(1, 0)), word(0));
    call(94, attr(4, 0)); call(94, attr(1, 0), 26);
    call(95, [2, target, 'bad label'], 1, admin);
    call(95, [2, target, 'shared'], 11, { ...admin, room: 7, need: 8 });
    call(95, [2, target, 'shared'], 3);
    call(95, [2, target, 'shared'], 0, admin);
    assert.deepEqual(call(95, [1, target, '']), pack('shared'));
  }
  const preDir = seq();
  call(97, [0o777, '/remote/new', 'label'], 3);
  fail = 27; call(97, [0o777, '/remote/new', 'label'], 14, admin);
  assert.equal(seq(), preDir); assert.ok(!entries.has('/remote/new'));
  call(97, [0o777, '/remote/new', 'label'], 0, admin);
  assert.equal(entries.get('/remote/new').mode, 0o755);
  assert.equal(entries.get('/remote/new').context, 'label');
  const shared = { ...object(105, 2), gid: 99, mode: 0o2777, defaultContext: 'shared' };
  entries.set('/remote/shared', shared);
  call(97, [0o777, '/remote/shared/labeled', 'label'], 0, admin);
  const labeled = entries.get('/remote/shared/labeled');
  assert.deepEqual([labeled.uid, labeled.gid, labeled.mode, labeled.context], [17, 99, 0o2755, 'label']);
  const inheritedPath = '/remote/shared/default';
  const beforeMkdir = seq();
  fail = 27;
  call(32, [0o777, inheritedPath], 14);
  assert.ok(!entries.has(inheritedPath)); assert.equal(seq(), beforeMkdir);
  call(32, [0o777, inheritedPath]);
  const inheritedDir = entries.get(inheritedPath);
  assert.deepEqual([inheritedDir.uid, inheritedDir.gid, inheritedDir.mode, inheritedDir.context], [17, 99, 0o2755, 'shared']);
  call(32, [0o700, inheritedPath], 17);
  const mkdirRace = '/remote/shared/competing-dir';
  const competingDir = { ...object(499, 2), uid: 91, mode: 0o700, context: 'keep' };
  const beforeMkdirRace = seq();
  race = { op: 27, path: mkdirRace, object: competingDir };
  call(32, [0o755, mkdirRace], 17);
  assert.equal(entries.get(mkdirRace), competingDir); assert.equal(seq(), beforeMkdirRace);

  const createdPath = '/remote/shared/file';
  const beforeCreate = seq();
  const beforeCreateFds = u(page, 104);
  fail = 28;
  call(93, [-1, 6, createdPath], 14);
  assert.ok(!entries.has(createdPath)); assert.equal(seq(), beforeCreate);
  assert.equal(u(page, 104), beforeCreateFds);
  const createdFd = u(call(93, [-1, 6, createdPath]));
  const createdFile = entries.get(createdPath);
  assert.deepEqual([createdFile.uid, createdFile.gid, createdFile.mode, createdFile.context], [17, 99, 0o600, 'shared']);
  assert.equal(u(call(90, [createdFd, ''])), BigInt(createdFile.ino));
  createdFile.size = 9;
  const beforeOpen = seq();
  call(93, [-1, 6, createdPath]);
  assert.equal(seq(), beforeOpen); assert.equal(createdFile.size, 9);
  call(93, [-1, 30, createdPath], 17);
  call(93, [-1, 22, createdPath]);
  assert.equal(createdFile.size, 0);
  assert.deepEqual([createdFile.uid, createdFile.gid, createdFile.mode], [17, 99, 0o600]);

  const competingPath = '/remote/shared/race';
  const competitor = { ...object(500), uid: 91, size: 18 };
  const beforeRace = seq();
  race = { op: 28, path: competingPath, object: competitor };
  const beforeRaceFds = u(page, 104);
  const beforeRaceHandles = handles.size;
  call(93, [-1, 22, competingPath], 17);
  assert.equal(entries.get(competingPath), competitor);
  const replacement = { ...object(501), uid: 92, size: 12 };
  race = { op: 1, path: createdPath, object: replacement };
  call(93, [-1, 22, createdPath], 9);
  assert.deepEqual([replacement.uid, replacement.size, seq()], [92, 12, beforeRace]);
  assert.equal(u(page, 104), beforeRaceFds);
  assert.equal(handles.size, beforeRaceHandles);
  entries.set('/remote/locked', { ...object(502, 2), uid: 91, mode: 0o555 });
  call(93, [-1, 6, '/remote/locked/file'], 31);
  call(97, [0o777, '/remote/locked/dir', 'label'], 31, admin);
  call(93, [-1, 6, '/remote/missing/file'], 10);
  call(32, [0o777, '/remote/missing/dir'], 10);

  let longest = '/remote';
  while (longest.length + 513 < 8192) {
    longest += '/' + 'a'.repeat(512);
    entries.set(longest, object(nextObject++, 2));
  }
  longest += '/' + 'b'.repeat(8191 - longest.length);
  assert.equal(longest.length, 8192);
  call(93, [-1, 6, longest]);
  assert.equal(entries.get(longest).uid, 17);
  const longestDir = longest.slice(0, -1) + 'c';
  call(32, [0o777, longestDir]);
  assert.equal(entries.get(longestDir).kind, 2);
  call(93, [-1, 6, longest + 'x'], 22);
  const remoteDir = u(call(93, [-1, 1, '/remote/new']));
  assert.equal(u(call(90, [remoteDir, ''])), 99n);
  call(98, [4, 0, 0, '/remote/new', '/remote/renamed'], 19);
  call(98, [0, 0, 0, '/remote/new', '/remote/renamed']);
  entries.set('/remote/renamed/child', object(101));
  call(93, [remoteDir, 1, 'child']);
  entries.set('/remote/renamed', object(102, 2));
  call(93, [remoteDir, 1, 'child'], 9); call(90, [remoteDir, ''], 9);
  const directory = u(call(93, [-1, 1, '/tmp']));
  const fd = u(call(93, [directory, 1, 'out']));
  assert.deepEqual(call(90, [fd, '']), stat('/tmp/out'));
  call(93, [fd, 1, 'out'], 18); call(93, [999, 1, 'out'], 24);
  call(93, [999, 1, '/tmp/out']); call(93, [-1, 1, '/tmp/out'], 11, { room: 0, need: 8 });
  call(92, [fd, 2], 1); call(92, [fd, 1], 11, { room: 0, need: 8 });
  call(92, [0x40000001, 1], 3);
  assert.equal(u(call(92, [fd, 1])), 0n); assert.equal(u(call(92, [fd, 1])), 1n);
  call(1, []); call(90, [fd, ''], 9); call(92, [fd, 0], 9);
  call(2, Buffer.from('/tmp/owned\0'), null);
  call(91, [-1, 25, 0o640, 0, 0, 71, 72, '/tmp/owned']);
  assert.equal(u(stat('/tmp/owned'), 56), 71n);
  const owned = u(call(93, [-1, 1, '/tmp/owned']));
  call(91, [owned, 3, 0o400, 18, 0, 0, 0, ''], 3);
  assert.equal(u(stat('/tmp/owned'), 32), 0o640n);
  call(98, [1, 0, 0, '/tmp/owned', '/tmp/out'], 17);
  call(98, [2, 999, 0, '/tmp/owned', '/tmp/out'], 9);
  call(98, [4, 0, 0, '/tmp/owned', '/tmp/moved']);
  assert.equal(u(call(90, [owned, ''])), u(stat('/tmp/moved')));
  assert.deepEqual([...verbs].sort((a,b) => a-b), [1,13,18,20,21,22,23,24,25,26,27,28]);
  console.log(`kabi-fsmeta: ${calls} checks passed, ZCP3 32 and 90-98, VFS/FD, NAS wire ${[...verbs].join(',')}`);
} finally {
  if (!process.env.FSMETA_TEST_OUTPUT) fs.rmSync(dir, { recursive: true, force: true });
}
