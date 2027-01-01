// Run default ZBIN builds of the commands against the ZKABI2 service boundary.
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
].map(dir => path.join(root, 'ZerOS-PRO', dir))];
const bundle = await build({
  stdin: { contents: 'export { ZerOS } from "./Native/ZbinRuntime";', resolveDir: path.join(root, 'ZerOS-PRO/Hardware/Cpu') },
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
});
const work = fs.mkdtempSync(path.join(process.env.COMMAND_STDOUT_WORKDIR || os.tmpdir(), 'command-stdout-'));
const runtimeModule = path.join(work, 'ZbinRuntime.mjs');
fs.writeFileSync(runtimeModule, bundle.outputFiles[0].contents);
const { ZerOS } = await import(pathToFileURL(runtimeModule));
const libraries = [];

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
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt(value), i * 8));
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
const status = { ok: 0, io: 14, closed: 16, missing: 10, stale: 9 };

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
  writeLimit = Infinity, stdoutFailure = Infinity, closedStdout = false, closeFailure = false,
  memoryInfo = [12345, 2345], memoryInfoFailure = false,
} = {}) {
  const bytes = compile(name);
  const memory = startup([name, ...args], env);
  const heap = Buffer.alloc(1024 * 1024);
  const allocations = new Map();
  let nextAllocation = 0;
  let nextDescriptor = 3n;
  const readers = new Map([[0n, { bytes: stdin, at: 0 }]]);
  const writers = new Map([[2n, []]]);
  const stdout = [];
  if (!closedStdout) writers.set(1n, stdout);
  const calls = [];
  let image;
  let exit;
  let written = 0;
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
      case 4: // exit
        assert.equal(payload.length, 8);
        assert.equal(exit, undefined);
        exit = Number(payload.readBigUInt64LE());
        break;
      case 5: { // open
        const [mode, length] = unpack(payload.subarray(0, 16));
        assert.equal(mode, 1n);
        assert.equal(length, BigInt(payload.length - 16));
        const file = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(16));
        if (!Object.hasOwn(files, file)) { code = status.missing; break; }
        const fd = nextDescriptor++;
        readers.set(fd, { bytes: files[file], at: 0 });
        result = words(fd);
        break;
      }
      case 6: { // close
        const [fd] = unpack(payload);
        if (fd === 1n && closeFailure) { code = status.io; break; }
        if (!readers.delete(fd) && !writers.delete(fd)) code = status.stale;
        break;
      }
      case 7: { // read from current cursor, including stdin
        const [fd, count] = unpack(payload);
        const file = readers.get(fd);
        assert.ok(file, `unexpected read fd ${fd}`);
        const data = file.bytes.subarray(file.at, file.at + Math.min(Number(count), readLimit));
        file.at += data.length;
        result = Buffer.concat([words(data.length), data]);
        break;
      }
      case 8: { // write to current cursor, including stdout and stderr
        const [fd, count] = unpack(payload.subarray(0, 16));
        assert.equal(count, BigInt(payload.length - 16));
        if (!writers.has(fd)) { code = status.stale; break; }
        let size = Math.min(Number(count), writeLimit);
        if (fd === 1n) {
          if (written >= stdoutFailure) { code = status.closed; break; }
          size = Math.min(size, stdoutFailure - written);
          written += size;
        }
        writers.get(fd).push(payload.subarray(16, 16 + size));
        result = words(size);
        break;
      }
      case 12: { // flush
        const [fd] = unpack(payload);
        if (!writers.has(fd)) code = status.stale;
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
      case 75: { // memory counters in bytes
        assert.equal(payload.length, 0);
        if (memoryInfoFailure) code = status.io;
        else result = words(...memoryInfo);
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
  image = runtime.loadExecutable(bytes, { libraries, registers: [0n, startupAddress] });
  const result = image.core.runSlice(name === 'yes' ? 50_000_000 : 5_000_000);
  assert.equal(result.kind, 'halt', `${name}: ${result.fault?.message}`);
  assert.notEqual(exit, undefined, `${name}: no ZKABI2 exit`);
  assert.equal(calls.at(-1), 4);
  assert.deepEqual([...readers.keys()], [0n], `${name}: leaked file descriptor`);
  return { exit, stdout: Buffer.concat(stdout), stderr: Buffer.concat(writers.get(2n)), calls };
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
  const printName = 'obr.sys.print';
  const print = path.join(work, `${printName}.zdll`);
  execFileSync(obrc, [path.join(includes[0], 'obr/sys/print.obr'), ...includes.flatMap(dir => ['-I', dir]),
    '-shared', '--module-name', printName, '-o', print], { cwd: work, stdio: 'pipe', windowsHide: true, timeout: 300000 });
  const printBytes = fs.readFileSync(print);
  assert.equal(printBytes.toString('ascii', 0, 4), 'ZBIN');
  assert.equal(printBytes.readUInt16LE(6), 2);
  libraries.push({ name: printName, bytes: printBytes });
  await test('free displays byte counters from a single memory snapshot', () => {
    const header = '      ' + ['total', 'used', 'free'].map(value => value.padStart(12)).join('') + '\n';
    const row = 'Mem:  ' + ['12345', '10000', '2345'].map(value => value.padStart(12)).join('') + '\n';
    const normal = check('free', ['-b'], { stdout: header + row });
    assert.equal(normal.calls.filter(op => op === 75).length, 1);
    const unavailable = check('free', [], { exit: 1, memoryInfoFailure: true, stderr: 'free: memory counters are unavailable\n' });
    assert.equal(unavailable.calls.filter(op => op === 75).length, 1);
  });
  await test('basename writes UTF-8 and NUL, and reports missing operands to stderr', () => {
    check('basename', ['-az', '/目录/é🚀', '//', ''], { stdout: 'é🚀\0//\0\0', writeLimit: 2 });
    check('basename', [], { exit: 1, stderr: "basename: missing operand\nTry 'basename --help' for more information.\n" });
  });
  await test('dirname permutes options and preserves UTF-8 and the double-slash root', () => {
    check('dirname', ['a/例/b', '-z', '//', '/x'], { stdout: 'a/例\0//\0/\0' });
  });
  await test('true and false return conventional status without touching stdout', () => {
    check('true', ['ignored', '--help'], { closedStdout: true, calls: [4] });
    check('false', [], { exit: 1, closedStdout: true, calls: [4] });
    check('true', ['--version'], { exit: 1, closedStdout: true, stderr: 'true: write error\n' });
  });
  await test('expr reports arithmetic result and parse errors on separate channels', () => {
    check('expr', ['12', '+', '30'], { stdout: '42\n' });
    check('expr', ['12', '/', '0'], { exit: 2, stderr: 'expr: division by zero\n' });
  });
  await test('seq preserves a multibyte separator and signed numbers', () => {
    check('seq', ['-s', '🚀', '-2', '2', '2'], { stdout: '-2🚀0🚀2\n' });
  });
  await test('yes sends repeated UTF-8 records and exits on the first write failure', () => {
    check('yes', ['中文'], { stdout: '中文\n中文\n', exit: 1, stdoutFailure: 14, stderr: 'yes: write error\n' });
  });
  await test('cat streams binary and transformed input from multiple descriptors', () => {
    check('cat', ['-', '缺失', '/资料', '-'], {
      stdin: Buffer.from([0, 0xff, 10]), files: { '/资料': Buffer.from('é🚀\n') },
      stdout: Buffer.concat([Buffer.from([0, 0xff, 10]), Buffer.from('é🚀\n')]),
      exit: 1, stderr: 'cat: 缺失: No such file or directory\n', readLimit: 2, writeLimit: 1,
    });
    check('cat', ['-A', '/a', '/b'], {
      files: { '/a': Buffer.from('a\t'), '/b': Buffer.from([0xff, 10]) },
      stdout: 'a^IM-^?$\n', readLimit: 1,
    });
  });
  await test('bc reads stdin through its descriptor cursor', () => {
    check('bc', [], { stdin: Buffer.from('print 2+3\n\nprint 6*7\n'), stdout: '5\n42\n' });
  });
  await test('echo preserves escapes, UTF-8, short writes and close errors', () => {
    check('echo', ['-e', 'é🚀\\011\\777\\0\\x41\\cignored', 'ignored'], {
      stdout: Buffer.concat([Buffer.from('é🚀'), Buffer.from([9, 255, 0, 65])]), writeLimit: 2,
    });
    check('echo', ['a', '', '中'], { stdout: 'a  中\n' });
    check('echo', ['payload'], { exit: 1, stdout: 'pa', stdoutFailure: 2, stderr: 'echo: write error: Broken pipe\n' });
    check('echo', ['payload'], { exit: 1, closedStdout: true, stderr: 'echo: write error: Bad file descriptor\n' });
    check('echo', ['-n'], { closedStdout: true, calls: [18, 6, 19, 4] });
    check('echo', ['-n'], { exit: 1, closeFailure: true, stderr: 'echo: write error: Input/output error\n' });
  });
  await test('echo recognizes an empty POSIXLY_CORRECT in the startup environment', () => {
    check('echo', ['-E', 'a\\tb'], { env: ['POSIXLY_CORRECT='], stdout: '-E a\tb\n' });
  });
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
