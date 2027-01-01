// Run default ZBIN builds of the file commands against the ZKABI2 service boundary.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const compiler = path.join(root, 'Compiler/ObrCompiler');
const obrc = path.resolve(process.env.OBRC || path.join(compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const includes = [path.resolve(process.env.OBR_LIB || path.join(compiler, 'lib')), ...[
  'Hardware/Memory', 'Hardware/Motherboard',
].map(dir => path.join(root, 'ZerOS-PRO', dir)), path.join(root, 'Driver/Time')];
const bundle = await build({
  stdin: { contents: `export { ZerOS } from "./Native/ZbinRuntime";
    export { ZerOS as Zbin } from "./Native/ZbinImage";`, resolveDir: path.join(root, 'ZerOS-PRO/Hardware/Cpu') },
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
});
const work = fs.mkdtempSync(path.join(process.env.COMMAND_FS_WORKDIR || os.tmpdir(), 'command-fs-'));
const runtimeModule = path.join(work, 'ZbinRuntime.mjs');
fs.writeFileSync(runtimeModule, bundle.outputFiles[0].contents);
const { ZerOS, Zbin } = await import(pathToFileURL(runtimeModule));
const { parseZbin } = Zbin.Hardware.Cpu;
const libraries = new Map();

function dependencies(image) {
  const result = new Map();
  function add(bytes) {
    for (const name of parseZbin(bytes).dependencies) {
      if (result.has(name)) continue;
      let library = libraries.get(name);
      if (!library) {
        assert.match(name, /^(?:obr\.sys\.(?:print|oct)|time)$/);
        const source = name === 'time' ? path.join(root, 'Driver/Time/time.obr') : path.join(includes[0], ...name.split('.')) + '.obr';
        const target = path.join(work, `${name}.zdll`);
        execFileSync(obrc, [source, ...includes.flatMap(dir => ['-I', dir]),
          '-shared', '--module-name', name, '-o', target], { cwd: work, stdio: 'pipe', windowsHide: true, timeout: 300000 });
        library = { name, bytes: fs.readFileSync(target) };
        assert.equal(parseZbin(library.bytes).kind, 2);
        libraries.set(name, library);
      }
      result.set(name, library);
      add(library.bytes);
    }
  }
  add(image);
  return [...result.values()];
}

const programs = new Map();
function compile(name) {
  if (!programs.has(name)) {
    const source = path.join(root, 'ZerOS-PRO/Resource/Bin', name + '.obr');
    const output = path.join(work, name + '.zo');
    execFileSync(obrc, [source, ...includes.flatMap(dir => ['-I', dir]), '-o', output], {
      cwd: work, stdio: 'pipe', windowsHide: true, timeout: 300000,
    });
    const bytes = fs.readFileSync(output);
    assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
    assert.equal(bytes.readUInt16LE(6), 1);
    programs.set(name, bytes);
  }
  return programs.get(name);
}

function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), i * 8));
  return bytes;
}

function unpack(bytes) {
  const buffer = Buffer.from(bytes);
  assert.equal(buffer.length % 8, 0);
  return Array.from({ length: buffer.length / 8 }, (_, i) => buffer.readBigUInt64LE(i * 8));
}

const binding = [11n, 42n, 3n];
const startupAddress = 0x14000000n;
const heapAddress = 0x16000000n;
const status = { ok: 0, missing: 10, stale: 9, exists: 17 };
const defaultAttributes = {
  mode: 0o644n, uid: 1000n, gid: 1000n, accessed: 1_600_000_000_987_654_321n,
  modified: 1_700_000_000_123_456_789n, changed: 1_710_000_000_000_000_000n,
};

function countedText(payload, at = 0) {
  const size = Number(payload.readBigUInt64LE(at));
  const end = at + 8 + size;
  assert.ok(end <= payload.length);
  return [new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(at + 8, end)), end];
}

function startup(args, env) {
  const strings = [...args, ...env].map(text => Buffer.from(text));
  const table = 64;
  let offset = table + strings.length * 16;
  const memory = Buffer.alloc(offset + strings.reduce((n, text) => n + text.length + 1, 0));
  words(args.length, startupAddress + BigInt(table), env.length,
    env.length ? startupAddress + BigInt(table + args.length * 16) : 0n,
    startupAddress + 40n).copy(memory);
  words(...binding).copy(memory, 40);
  strings.forEach((text, i) => {
    words(text.length ? startupAddress + BigInt(offset) : 0n, text.length).copy(memory, table + i * 16);
    text.copy(memory, offset);
    offset += text.length;
    memory[offset++] = 0xff; // Argv and env entries have a byte count, no sentinel.
  });
  return memory;
}

function run(name, args, {
  stdin = Buffer.alloc(0), env = [], files = {}, readLimit = Infinity,
  writeLimit = Infinity, setClockStatus = 0, attributes = {}, metadataStatus = 0, directories = [],
} = {}) {
  const bytes = compile(name);
  const memory = startup([name, ...args], env);
  const heap = Buffer.alloc(4 * 1024 * 1024);
  const allocations = new Map();
  let nextAllocation = 0;
  let nextDescriptor = 3n;
  let nextObject = 27n;
  const newFile = (bytes, attrs = {}) => ({ bytes, object: nextObject++, kind: 1, ...defaultAttributes, ...attrs });
  const disk = new Map(Object.entries(files).map(([name, bytes]) => [name, newFile(bytes, attributes[name])]));
  for (const name of directories) disk.set(name, newFile(Buffer.alloc(0), { kind: 2, ...attributes[name] }));
  const meta = file => words(file.object, file.kind, file.bytes.length, file.modified, file.mode, file.uid, file.gid);
  const readers = new Map([[0n, { bytes: stdin, at: 0 }]]);
  const openFiles = new Map();
  const stderr = [];
  const stdout = [];
  const calls = [];
  const clockWrites = [];
  const metadataWrites = [];
  let image;
  let exit;
  const read = (address, count) => Buffer.from(image.readMemory(address, Number(count)));
  const write = (address, data) => image.memory.writeRange(address, BigInt(data.length), data);
  const vectors = (address, count) => Array.from({ length: Number(count) }, (_, i) =>
    unpack(read(address + BigInt(i) * 16n, 16)));

  function svc(envelope, address) {
    const sq = unpack(envelope);
    assert.deepEqual(sq.slice(0, 3), binding);
    const [, , , tag, op, object, input, inputCount, output, outputCount, deadline, reply] = sq;
    assert.equal(address % 8n, 0n);
    assert.equal(object, 0n);
    assert.equal(deadline, 0n);
    assert.equal(tag, BigInt(calls.length + 1));
    calls.push(Number(op));
    const inputs = vectors(input, inputCount);
    const outputs = vectors(output, outputCount);
    const payload = Buffer.concat(inputs.map(([ptr, len]) => read(ptr, len)));
    let result = Buffer.alloc(0);
    let code = status.ok;

    switch (Number(op)) {
      case 1: // current process identity
        assert.equal(payload.length, 0);
        result = words(42, 1, 3, 1000, 1000);
        break;
      case 4: // exit
        assert.equal(payload.length, 8);
        assert.equal(exit, undefined);
        exit = Number(payload.readBigUInt64LE());
        break;
      case 5: { // open
        const mode = Number(payload.readBigUInt64LE());
        const [name, end] = countedText(payload, 8);
        assert.equal(end, payload.length);
        let file = disk.get(name);
        if (file && (mode & 8)) { code = status.exists; break; }
        if (!file) {
          if (!(mode & 4)) { code = status.missing; break; }
          file = newFile(Buffer.alloc(0));
          disk.set(name, file);
        }
        if (mode & 16) file.bytes = Buffer.alloc(0);
        const fd = nextDescriptor++;
        openFiles.set(fd, { file, at: 0, mode });
        result = words(fd);
        break;
      }
      case 6: { // close
        const [fd] = unpack(payload);
        if (!openFiles.delete(fd) && !readers.delete(fd) && fd !== 1n && fd !== 2n) code = status.stale;
        break;
      }
      case 7:
      case 9: { // read from current cursor or a regular file's absolute offset
        const [fd, second, third] = unpack(payload);
        const handle = fd === 0n ? readers.get(fd) : openFiles.get(fd);
        assert.ok(handle && (fd === 0n || (handle.mode & 1)), `unexpected read fd ${fd}`);
        const positioned = op === 9n;
        if (positioned) assert.notEqual(fd, 0n, 'positioned read on stream stdin');
        const at = positioned ? Number(second) : handle.at;
        const count = positioned ? third : second;
        const data = (handle.file ?? handle).bytes.subarray(at, at + Math.min(Number(count), readLimit));
        if (!positioned) handle.at += data.length;
        result = Buffer.concat([words(data.length), data]);
        break;
      }
      case 8:
      case 10: { // console, sequential file, append, or positioned file write
        const positioned = op === 10n;
        const header = positioned ? 24 : 16;
        const [fd, second, third] = unpack(payload.subarray(0, header));
        const count = positioned ? third : second;
        assert.equal(count, BigInt(payload.length - header));
        const size = Math.min(Number(count), writeLimit);
        const data = payload.subarray(header, header + size);
        if (fd === 1n || fd === 2n) {
          assert.equal(positioned, false, 'positioned write on a standard stream');
          (fd === 1n ? stdout : stderr).push(data);
        } else {
          const handle = openFiles.get(fd);
          assert.ok(handle && (handle.mode & 2), `unexpected write fd ${fd}`);
          assert.ok(!positioned || !(handle.mode & 32), 'positioned write on an append handle');
          const at = positioned ? Number(second) : handle.mode & 32 ? handle.file.bytes.length : handle.at;
          const target = Buffer.alloc(Math.max(handle.file.bytes.length, at + size));
          handle.file.bytes.copy(target);
          data.copy(target, at);
          handle.file.bytes = target;
          if (!positioned) handle.at = at + size;
        }
        result = words(size);
        break;
      }
      case 15:
      case 90: { // stat or extended stat by path
        const extended = Number(op) === 90;
        if (extended) assert.equal(payload.readBigInt64LE(0), -1n);
        const [name, end] = countedText(payload, extended ? 8 : 0);
        assert.equal(end, payload.length);
        const file = disk.get(name);
        if (!file) { code = status.missing; break; }
        result = meta(file);
        if (extended) result = Buffer.concat([result, words(file.accessed, file.changed, 1, 1, 1, 0)]);
        break;
      }
      case 16: { // a single complete directory snapshot page
        assert.deepEqual(unpack(payload.subarray(0, 16)), [0n, 0n]);
        const [name, end] = countedText(payload, 16);
        assert.equal(end, payload.length);
        if (disk.get(name)?.kind !== 2) { code = status.missing; break; }
        const entries = [];
        for (const [path, file] of disk) {
          if (!path.startsWith(`${name}/`)) continue;
          const leaf = path.slice(name.length + 1);
          if (!leaf || leaf.includes('/')) continue;
          const text = Buffer.from(leaf);
          entries.push(Buffer.concat([meta(file), words(text.length), text]));
        }
        result = Buffer.concat([words(1, entries.length, 1), ...entries]);
        break;
      }
      case 17:
        assert.deepEqual(unpack(payload), [1n]);
        break;
      case 91: { // atomically apply only selected attributes
        const fd = payload.readBigInt64LE();
        const mask = payload.readBigUInt64LE(8);
        const [name, end] = countedText(payload, 56);
        assert.equal(end, payload.length);
        assert.ok(mask > 0n && mask <= 31n);
        assert.equal(name === '', fd >= 0n);
        const fields = ['mode', 'uid', 'gid', 'accessed', 'modified'];
        const selected = {};
        fields.forEach((field, i) => {
          const value = payload.readBigInt64LE(16 + 8 * i);
          if (mask & (1n << BigInt(i))) selected[field] = value;
          else assert.equal(value, 0n, field);
        });
        metadataWrites.push({ fd, name, mask, selected });
        const file = fd === -1n ? disk.get(name) : openFiles.get(fd)?.file;
        if (!file) code = status.missing;
        else if (metadataStatus) code = metadataStatus;
        else Object.assign(file, selected);
        break;
      }
      case 18: { // anonymous map
        const [fd, offset, count, rights, privateMap] = unpack(payload);
        assert.deepEqual([fd, offset, rights, privateMap], [0n, 0n, 3n, 1n]);
        assert.ok(count > 0n && nextAllocation + Number(count) <= heap.length);
        const mapped = heapAddress + BigInt(nextAllocation);
        nextAllocation += Math.ceil(Number(count) / 4096) * 4096;
        allocations.set(mapped, count);
        result = words(mapped);
        break;
      }
      case 19: { // unmap
        const [mapped, count] = unpack(payload);
        assert.equal(allocations.get(mapped), count);
        allocations.delete(mapped);
        break;
      }
      case 30: // cwd
        assert.equal(payload.length, 0);
        result = Buffer.concat([words(1), Buffer.from('/')]);
        break;
      case 32: { // mkdir with a requested mode
        const [name, end] = countedText(payload, 8);
        assert.equal(end, payload.length);
        if (disk.has(name)) code = status.exists;
        else disk.set(name, newFile(Buffer.alloc(0), { kind: 2, mode: payload.readBigUInt64LE() }));
        break;
      }
      case 33: { // remove
        const [name, end] = countedText(payload);
        assert.equal(end, payload.length);
        if (!disk.delete(name)) code = status.missing;
        break;
      }
      case 34: { // rename
        const [from, offset] = countedText(payload);
        const [to, end] = countedText(payload, offset);
        assert.equal(end, payload.length);
        if (!disk.has(from)) { code = status.missing; break; }
        disk.set(to, disk.get(from));
        disk.delete(from);
        break;
      }
      case 41: { // monotonic and realtime clock
        assert.equal(payload.length, 0);
        result = words(1_234_000_000, 1_700_000_000_000_000_000n);
        break;
      }
      case 46: // the captured stdout is not a terminal
        assert.deepEqual(unpack(payload), [1n]);
        code = 21;
        break;
      case 55: { // stat handle; the fixture's stdin is a pipe
        const [fd] = unpack(payload);
        const file = fd === 0n ? readers.get(fd) : openFiles.get(fd)?.file;
        assert.ok(file);
        const attrs = fd === 0n ? defaultAttributes : file;
        result = words(file.object ?? 1, fd === 0n ? 3 : 1, file.bytes.length,
          attrs.modified, attrs.mode, attrs.uid, attrs.gid);
        break;
      }
      case 74: { // system configuration
        assert.deepEqual(unpack(payload), [0n]);
        result = words(8192);
        break;
      }
      case 76: { // set realtime (Unix nanoseconds)
        assert.equal(payload.length, 8);
        clockWrites.push(payload.readBigInt64LE());
        code = setClockStatus;
        break;
      }
      default:
        assert.fail(`unexpected ZKABI2 operation ${op} in ${name}`);
    }
    let used = 0;
    for (const [ptr, len] of outputs) {
      const part = result.subarray(used, used + Number(len));
      if (part.length) write(ptr, part);
      used += part.length;
    }
    assert.equal(used, result.length);
    write(reply, words(...binding, tag, code, used, 0, 0));
    return BigInt(code);
  }

  const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({
    platform: { svc },
    extraMappings: [
      { start: startupAddress, memory, readable: true, writable: false, executable: false },
      { start: heapAddress, memory: heap, readable: true, writable: true, executable: false },
    ],
  });
  image = runtime.loadExecutable(bytes, { libraries: dependencies(bytes), registers: [0n, startupAddress] });
  const result = image.core.runSlice(10_000_000);
  assert.equal(result.kind, 'halt', `${name}: ${result.fault?.message}`);
  assert.notEqual(exit, undefined, `${name}: no ZKABI2 exit`);
  assert.equal(calls.at(-1), 4);
  assert.deepEqual([...openFiles.keys()], [], `${name}: leaked file descriptor`);
  return { exit, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), calls, clockWrites, metadataWrites,
    files: new Map([...disk].map(([name, file]) => [name, file.bytes])) };
}

function check(name, args, { exit = 0, stdout = '', stderr = '', calls, ...setup } = {}) {
  const actual = run(name, args, setup);
  assert.equal(actual.exit, exit, JSON.stringify([name, args]));
  assert.deepEqual(actual.stdout, Buffer.from(stdout), `${name} stdout`);
  assert.deepEqual(actual.stderr, Buffer.from(stderr), `${name} stderr`);
  if (calls) assert.deepEqual(actual.calls, calls);
  return actual;
}

try {
  await test('cmp preserves binary first difference across short reads', () => {
    const files = { '/甲': Buffer.from([0, 0xff, 10, 17]), '/乙': Buffer.from([0, 0xff, 10, 18]) };
    check('cmp', ['/甲', '/乙'], { files, readLimit: 2, exit: 1, stdout: '/甲 /乙 differ: char 4, line 2\n' });
    check('cmp', ['-s', '-', '/甲'], { files, stdin: files['/甲'], readLimit: 1 });
  });
  await test('head separates sequential stdin from positioned lookback on regular files', () => {
    check('head', ['-c', '3'], { stdin: Buffer.from([0, 0xa0, 0xff, 10]), readLimit: 2, stdout: Buffer.from([0, 0xa0, 0xff]) });
    check('head', ['-n', '-1', '/三行'], { files: { '/三行': Buffer.from('一\n二\n三\n') }, readLimit: 2, stdout: '一\n二\n' });
  });
  await test('tail counts delimiters across cursor and positioned short reads', () => {
    check('tail', ['-n', '2'], { stdin: Buffer.from('一\n二\n三'), readLimit: 1, stdout: '二\n三' });
    check('tail', ['-n', '1', '/三行'], { files: { '/三行': Buffer.from('一\n二\n三\n') }, readLimit: 2, stdout: '三\n' });
  });
  await test('dd copies binary full blocks across short cursor reads and writes', () => {
    const input = Buffer.from([0, 255, 10, 15, 0, 42, 127, 255]);
    check('dd', ['bs=4', 'count=1', 'iflag=fullblock', 'status=none'], {
      stdin: input, stdout: input.subarray(0, 4), readLimit: 1, writeLimit: 2,
    });
  });
  await test('cp copies bytes through short writes and mv renames the copied file', () => {
    const body = Buffer.from([0, 255, 10, 0]);
    const copied = check('cp', ['/原', '/副本'], { files: { '/原': body }, readLimit: 1, writeLimit: 2 });
    assert.deepEqual(copied.files.get('/副本'), body);
    const skipped = check('cp', ['-n', '/原', '/副本'], { files: { '/原': body, '/副本': Buffer.from('keep') } });
    assert.equal(skipped.files.get('/副本').toString(), 'keep');
    const moved = check('mv', ['/副本', '/终点'], { files: Object.fromEntries(copied.files) });
    assert.deepEqual(moved.files.get('/终点'), body);
    assert.equal(moved.files.has('/副本'), false);
    assert.equal(moved.calls.filter(op => op === 34).length, 1);
  });
  await test('grep uses byte positions for regular expressions and UTF-8 file names', () => {
    check('grep', ['-E', '-n', '-H', '[a-c]+$', '/资料'], {
      files: { '/资料': Buffer.from('中文ab\n444\néccc\n') }, readLimit: 2, stdout: '/资料:1:中文ab\n/资料:3:éccc\n',
    });
  });
  await test('sort keeps keyed records aligned and accepts short input and output transfers', () => {
    check('sort', ['-k', '2,2n'], { stdin: Buffer.from('一 20\n二 3\n三 10\n'), readLimit: 2, writeLimit: 2, stdout: '二 3\n三 10\n一 20\n' });
  });
  await test('cp and install send one metadata transaction with the original signed nanoseconds', () => {
    const stamp = { accessed: -2_000_000_123n, modified: 1_700_000_000_123_456_789n };
    const attrs = { mode: 0o751n, uid: 1200n, gid: 1300n, ...stamp };
    const files = { '/source': Buffer.from('contents') };
    const options = { files, attributes: { '/source': attrs }, readLimit: 2, writeLimit: 1 };
    for (const [command, args, mask, selected] of [
      ['cp', ['-a'], 31n, attrs],
      ['cp', ['--preserve=timestamps'], 24n, stamp],
      ['install', ['-p', '-m', '750', '-g', '1300'], 29n, { mode: 0o750n, gid: 1300n, ...stamp }],
    ]) {
      const result = check(command, [...args, '/source', '/target'], options);
      assert.deepEqual(result.files.get('/target'), files['/source']);
      assert.deepEqual(result.metadataWrites, [{ fd: -1n, name: '/target', mask, selected }]);
      assert.ok(result.calls.indexOf(90) < result.calls.indexOf(7));
    }
    const denied = run('cp', ['-a', '/source', '/target'], { ...options, metadataStatus: 3 });
    assert.equal(denied.exit, 1);
    assert.equal(denied.metadataWrites.length, 1);
    const recursive = check('cp', ['-a', '/tree', '/out'], {
      directories: ['/tree'], files: { '/tree/leaf': files['/source'] },
      attributes: { '/tree': { mode: 0o555n, ...stamp } },
    });
    assert.deepEqual(recursive.files.get('/out/leaf'), files['/source']);
    assert.deepEqual(recursive.metadataWrites.map(write => write.name), ['/out/leaf', '/out']);
    assert.deepEqual(recursive.metadataWrites.at(-1).selected, { mode: 0o555n, ...stamp });
  });
  await test('find selects each raw timestamp and compares newer without truncating nanoseconds', () => {
    const files = { '/target': Buffer.from('t'), '/ref': Buffer.from('r') };
    const attributes = {
      '/target': { modified: 1_700_000_000_000_000_001n, changed: 1_700_000_000_000_000_000n },
      '/ref': { modified: 1_700_000_000_000_000_000n },
    };
    for (const args of [['-newer', '/ref'], ['-atime', '+1'], ['-ctime', '0']]) {
      check('find', ['/target', ...args], { files, attributes, stdout: '/target\n' });
    }
  });
  await test('ls selects access and change times for directory entries', () => {
    const files = { '/tree/a': Buffer.from('a'), '/tree/b': Buffer.from('b') };
    const attributes = {
      '/tree/a': { accessed: 1_600_000_000_000_000_000n, changed: 1_700_000_001_000_000_000n },
      '/tree/b': { accessed: 1_700_000_000_000_000_000n, changed: 1_700_000_000_000_000_000n },
    };
    check('ls', ['-1', '-u', '/tree'], { files, attributes, directories: ['/tree'], stdout: 'b\na\n' });
    check('ls', ['-1', '-c', '/tree'], { files, attributes, directories: ['/tree'], stdout: 'a\nb\n' });
  });
  await test('touch and ownership commands leave unselected fields to the kernel', () => {
    const files = { '/ref': Buffer.from('r'), '/target': Buffer.from('t') };
    const options = { files, attributes: { '/ref': { accessed: -1_234_567n } } };
    const atime = check('touch', ['-a', '-r', '/ref', '/target'], options);
    assert.deepEqual(atime.metadataWrites, [{ fd: -1n, name: '/target', mask: 8n, selected: { accessed: -1_234_567n } }]);
    const created = check('touch', ['-m', '-d', '@-1.234', '/new']);
    assert.deepEqual(created.metadataWrites.at(-1).selected, { modified: -1_234_000_000n });
    assert.ok(created.metadataWrites.at(-1).fd >= 0n);
    for (const [command, arg, mask, selected] of [
      ['chmod', '750', 1n, { mode: 0o750n }],
      ['chown', '1200', 2n, { uid: 1200n }],
      ['chgrp', '1300', 4n, { gid: 1300n }],
    ]) {
      const result = check(command, [arg, '/target'], options);
      assert.deepEqual(result.metadataWrites, [{ fd: -1n, name: '/target', mask, selected }]);
    }
  });
  await test('ar appends, prints, and atomically replaces an archive after deletion', () => {
    const first = Buffer.from([0, 255, 10]);
    const second = Buffer.from('second\n');
    const created = check('ar', ['-q', '/pack.a', 'first', 'second'], {
      files: { first, second }, readLimit: 2, writeLimit: 3,
    });
    const files = { '/pack.a': created.files.get('/pack.a') };
    check('ar', ['-p', '/pack.a', 'first'], { files, readLimit: 2, writeLimit: 1, stdout: first });
    const extracted = check('ar', ['-x', '-o', '/pack.a', 'first'], { files });
    assert.deepEqual(extracted.metadataWrites[0].selected, { mode: 0o644n, modified: 1_700_000_000_000_000_000n });
    const removed = check('ar', ['-d', '/pack.a', 'first'], { files, readLimit: 3, writeLimit: 4 });
    assert.deepEqual([...removed.files.keys()], ['/pack.a']);
    check('ar', ['-t', '/pack.a'], { files: Object.fromEntries(removed.files), readLimit: 2, stdout: 'second\n' });
  });
  await test('pax writes a binary ustar stream and extracts it from short reads', () => {
    const body = Buffer.from([0, 255, 10]);
    const archive = run('pax', ['-w', 'member'], { files: { member: body }, readLimit: 2, writeLimit: 3 });
    assert.equal(archive.exit, 0, archive.stderr.toString());
    assert.equal(archive.stdout.length, 2048);
    assert.deepEqual(archive.stdout.subarray(512, 515), body);
    const extracted = check('pax', ['-r'], { stdin: archive.stdout, readLimit: 5, writeLimit: 2 });
    assert.deepEqual(extracted.files.get('member'), body);
    const preserved = check('pax', ['-r', '-p', 'e'], { stdin: archive.stdout, readLimit: 5, writeLimit: 2 });
    assert.deepEqual(preserved.metadataWrites, [{ fd: -1n, name: 'member', mask: 23n,
      selected: { mode: 0o644n, uid: 1000n, gid: 1000n, modified: 1_700_000_000_000_000_000n } }]);
    const tree = run('pax', ['-w', 'tree'], { directories: ['tree'], files: { 'tree/member': body } });
    assert.equal(tree.exit, 0, tree.stderr.toString());
    const restoredTree = check('pax', ['-r', '-p', 'e'], { stdin: tree.stdout });
    assert.deepEqual(restoredTree.files.get('tree/member'), body);
    assert.deepEqual(restoredTree.metadataWrites.map(write => write.name), ['tree/member', 'tree']);
  });
  await test('wc counts UTF-8 scalars through byte-split stdin and uses regular file size', () => {
    check('wc', ['-m'], { stdin: Buffer.from('é🚀\n'), env: ['LC_ALL=C.UTF-8'], readLimit: 1, stdout: '3\n' });
    check('wc', ['-c', '/数字'], { files: { '/数字': Buffer.from('中🚀') }, stdout: '7 /数字\n' });
  });
  await test('file recognizes multibyte text split across reads', () => {
    check('file', ['-b', '/text'], { files: { '/text': Buffer.from('hello 中文\n') }, readLimit: 1, stdout: 'UTF-8 text\n' });
  });
  await test('which resolves a non-ASCII PATH component from the startup block', () => {
    check('which', ['hello'], { env: ['PATH=/工具'], files: { '/工具/hello': Buffer.from([1]) }, stdout: '/工具/hello\n' });
  });
  await test('tset reads TERM from the startup block and retains the empty-value default', () => {
    check('tset', ['-r'], { env: ['TERM='], stdout: 'zeros\n' });
  });
  await test('getconf uses the registered configuration query', () => {
    check('getconf', ['ARG_MAX'], { stdout: '8192\n' });
  });
  await test('date sends one signed nanosecond clock update and honors the kernel denial', () => {
    const args = ['-u', '123123591969'];
    const expected = [-60_000_000_000n];
    const changed = check('date', args, { stdout: 'Wed Dec 31 23:59:00 UTC 1969\n' });
    assert.deepEqual(changed.clockWrites, expected);
    const denied = check('date', args, { setClockStatus: 3, exit: 1, stderr: 'date: permission denied\n' });
    assert.deepEqual(denied.clockWrites, expected);
    const invalid = check('date', ['-u', '022900001969'], { exit: 1, stderr: 'date: invalid date\n' });
    assert.deepEqual(invalid.clockWrites, []);
    check('date', ['-u', '-r', '/资料', '+%Y-%m-%d %H:%M:%S'], {
      files: { '/资料': Buffer.from('x') }, stdout: '2023-11-14 22:13:20\n',
    });
  });
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
