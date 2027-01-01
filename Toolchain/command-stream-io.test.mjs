import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const hardware = path.join(root, 'ZerOS-PRO/Hardware');
const compiler = path.join(root, 'Compiler/ObrCompiler');
const obrc = path.resolve(process.env.OBRC ?? path.join(compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const lib = path.resolve(process.env.COMMAND_STREAM_LIB ?? path.join(compiler, 'lib'));
const output = process.env.COMMAND_STREAM_BIN_DIR;
const work = fs.mkdtempSync(path.join(process.env.COMMAND_STREAM_WORKDIR ?? os.tmpdir(), 'command-stream-'));
const bundle = await build({
  stdin: { contents: 'export { ZerOS } from "./Native/ZbinRuntime";', resolveDir: path.join(hardware, 'Cpu') },
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
});
const { ZerOS: { Hardware: { Cpu: { ZbinRuntime } } } } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
);
const compiled = new Map();
const includes = ['-I', lib, '-I', path.join(hardware, 'Memory'), '-I', path.join(hardware, 'Motherboard')];
function compileImage(source, dest, flags = []) {
  execFileSync(obrc, [source, ...includes, ...flags, '-o', dest],
    { cwd: work, stdio: 'pipe', timeout: 120_000 });
}

let libraries;
function loadLibraries() {
  libraries ??= ['print', 'oct'].map(base => {
    const name = `obr.sys.${base}`;
    const dest = path.join(work, `${name}.zdll`);
    compileImage(path.join(lib, 'obr', 'sys', `${base}.obr`), dest, ['-shared', '--module-name', name]);
    const bytes = fs.readFileSync(dest);
    assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
    assert.equal(bytes.readUInt16LE(6), 2);
    return { name, bytes };
  });
  return libraries;
}

function compile(name) {
  if (compiled.has(name)) return compiled.get(name);
  const dest = path.resolve(output ?? work, name + '.zbin');
  if (!output) {
    compileImage(path.join(root, 'ZerOS-PRO/Resource/Bin', name + '.obr'), dest);
  }
  const bytes = fs.readFileSync(dest);
  assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
  assert.equal(bytes.readUInt16LE(6), 1);
  compiled.set(name, bytes);
  return bytes;
}

function words(...values) {
  const raw = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => raw.writeBigUInt64LE(BigInt(value), i * 8));
  return raw;
}

function unpack(bytes) {
  const raw = Buffer.from(bytes);
  return Array.from({ length: raw.length / 8 }, (_, i) => raw.readBigUInt64LE(i * 8));
}

function run(name, args, { stdin = '', files = {}, readSize = 2, writeSize = 3, readError = false,
  writeError = false, allocError = false } = {}) {
  const startup = 0x51000000n;
  const heap = 0x54000000n;
  const binding = [19n, 4n, 7n];
  const argumentsData = Buffer.alloc(32768);
  const argv = [name, ...args];
  words(argv.length, startup + 64n, 0, 0, startup + 40n, ...binding).copy(argumentsData);
  let at = 4096;
  argv.forEach((arg, index) => {
    const text = Buffer.from(arg);
    words(startup + BigInt(at), text.length).copy(argumentsData, 64 + index * 16);
    text.copy(argumentsData, at);
    at += text.length;
    argumentsData[at++] = 255;
  });

  const vfs = new Map(Object.entries(files).map(([key, value]) => [key, Buffer.from(value)]));
  const fds = new Map([[0, { cursor: 0, bytes: Buffer.from(stdin) }], [1, { cursor: 0, bytes: Buffer.alloc(0) }],
    [2, { cursor: 0, bytes: Buffer.alloc(0) }]]);
  const allocations = new Map();
  const calls = [];
  let fdNext = 101, heapNext = heap, tag = 0n, code;
  const runtime = new ZbinRuntime({
    extraMappings: [
      { start: startup, memory: argumentsData, readable: true, writable: false, executable: false },
      { start: heap, memory: Buffer.alloc(16 * 1024 * 1024), readable: true, writable: true, executable: false },
    ],
    platform: { svc(frame, sqAddress, core) {
      const sq = unpack(frame);
      assert.deepEqual(sq.slice(0, 4), [...binding, ++tag]);
      const [, , , , opWord, object, input, inputCount, outputTable, outputCount, deadline, reply] = sq;
      assert.equal(object | deadline | (sqAddress % 8n) | (reply % 8n), 0n);
      const memory = core.memory;
      const read = (addr, count) => Buffer.from(memory.readRange(addr, BigInt(count)));
      const write = (addr, data) => memory.writeRange(addr, BigInt(data.length), data);
      function vectors(table, count) {
        return Array.from({ length: Number(count) }, (_, i) => unpack(read(table + BigInt(i * 16), 16)));
      }
      const iv = vectors(input, inputCount);
      const ov = vectors(outputTable, outputCount);
      const body = Buffer.concat(iv.map(([addr, size]) => read(addr, size)));
      const op = Number(opWord);
      const first = body.length >= 8 ? Number(body.readBigUInt64LE()) : undefined;
      const second = body.length >= 16 ? Number(body.readBigUInt64LE(8)) : undefined;
      const third = body.length >= 24 ? Number(body.readBigUInt64LE(16)) : undefined;
      let result = Buffer.alloc(0), status = 0;
      calls.push([op, first, second, third]);
      switch (op) {
        case 4: code = first; break;
        case 5: {
          assert.ok([1, 22, 38].includes(first), `bad access flags ${first}`);
          const raw = body.subarray(16);
          assert.equal(raw.length, second);
          const file = new TextDecoder('utf8', { fatal: true }).decode(raw);
          if (first === 1 && !vfs.has(file)) { status = 10; break; }
          if (first === 22 || !vfs.has(file)) vfs.set(file, Buffer.alloc(0));
          const bytes = vfs.get(file);
          const id = fdNext++;
          fds.set(id, { cursor: first === 38 ? bytes.length : 0, mode: first, file });
          result = words(id);
          break;
        }
        case 6: assert.ok(first >= 101 && fds.delete(first)); break;
        case 7:
        case 9: {
          const fd = fds.get(first);
          assert.ok(fd && (first === 0 || fd.mode === 1));
          assert.ok(first !== 0 || op === 7, 'standard input must be read sequentially');
          if (readError) { status = 14; break; }
          const position = op === 7 ? fd.cursor : second;
          const bytes = first === 0 ? fd.bytes : vfs.get(fd.file);
          const count = Math.min(op === 7 ? second : third, readSize);
          const chunk = bytes.subarray(position, position + count);
          if (op === 7) fd.cursor += chunk.length;
          result = Buffer.concat([words(chunk.length), chunk]);
          break;
        }
        case 8:
        case 10: {
          const fd = fds.get(first);
          assert.ok(fd && first !== 0 && fd.mode !== 1);
          assert.ok(first > 2 || op === 8, 'standard output must be written sequentially');
          const payload = body.subarray(op === 8 ? 16 : 24);
          assert.equal(payload.length, op === 8 ? second : third);
          if (writeError && first !== 2) { status = 14; break; }
          const bytes = first <= 2 ? fd.bytes : vfs.get(fd.file);
          const position = fd.mode === 38 ? bytes.length : op === 8 ? fd.cursor : second;
          const count = Math.min(payload.length, writeSize);
          const next = Buffer.alloc(Math.max(bytes.length, position + count));
          bytes.copy(next);
          payload.copy(next, position, 0, count);
          if (op === 8) fd.cursor = position + count;
          if (first <= 2) fd.bytes = next;
          else vfs.set(fd.file, next);
          result = words(count);
          break;
        }
        case 12: assert.equal(first, 1); break;
        case 18: {
          assert.deepEqual(unpack(body), [0n, 0n, BigInt(third), 3n, 1n]);
          assert.ok(third > 0);
          if (allocError) { status = 6; break; }
          const address = heapNext;
          heapNext += BigInt(Math.ceil(third / 8) * 8);
          assert.ok(heapNext <= heap + 16n * 1024n * 1024n);
          allocations.set(Number(address), third);
          result = words(address);
          break;
        }
        case 19:
          assert.equal(allocations.get(first), second, 'free the actual allocation size');
          allocations.delete(first);
          break;
        default: assert.fail(`unexpected service op ${op}`);
      }
      let used = 0;
      for (const [addr, size] of ov) {
        const chunk = result.subarray(used, used + Number(size));
        if (chunk.length) write(addr, chunk);
        used += chunk.length;
      }
      assert.equal(used, result.length);
      write(reply, words(...binding, tag, status, used, 0, 0));
      return status;
    } },
  });
  const image = runtime.loadExecutable(compile(name), { registers: [0n, startup], libraries: loadLibraries() });
  const state = image.core.runSlice(5_000_000);
  assert.equal(state.kind, 'halt', state.fault?.message ?? `${name}: ${state.kind}`);
  assert.notEqual(code, undefined, `${name} did not exit via ZKABI2`);
  return { code, stdout: fds.get(1).bytes, stderr: fds.get(2).bytes, files: vfs, calls };
}

try {
  const input = Buffer.from([0, 255, 128, 10, 7, 4, 32]);
  const checksum = run('cksum', ['文.bin'], { files: { '文.bin': input } });
  assert.equal(checksum.code, 0);
  assert.equal(checksum.stdout.toString(), '2693876525 7 文.bin\n');
  assert.ok(checksum.calls.some(([op]) => op === 9));
  const longPath = run('cksum', ['文'.repeat(2731)], { writeSize: 2048 });
  assert.equal(longPath.code, 1);
  assert.ok(!longPath.calls.some(([op]) => op === 5), 'reject an oversized UTF-8 path before open');
  assert.equal(run('cksum', [], { readError: true }).code, 1);
  assert.equal(run('cksum', [], { allocError: true }).code, 1);
  const expanded = run('expand', ['-t', '4'], { stdin: Buffer.from([9, 128, 10, 65, 9, 255, 10]) });
  assert.equal(expanded.code, 0);
  assert.deepEqual(expanded.stdout, Buffer.from([32, 32, 32, 128, 10, 65, 32, 32, 255, 10]));
  assert.equal(run('expand', [], { stdin: 'x', writeError: true }).code, 1);
  const unique = run('uniq', ['-c', 'in', 'out'], { files: { in: 'a\na\nb' }, readSize: 1, writeSize: 1 });
  assert.equal(unique.code, 0);
  assert.equal(unique.files.get('out').toString(), '2 a\n1 b');
  assert.ok(unique.calls.some(([op]) => op === 10));
  const encoded = run('uuencode', ['-m', 'target'], { stdin: input, readSize: 1 });
  assert.equal(encoded.code, 0);
  assert.equal(encoded.stdout.toString(), `begin-base64 666 target\n${input.toString('base64')}\n====\n`);
  const decoded = run('uudecode', ['-p'], { stdin: encoded.stdout, readSize: 1 });
  assert.equal(decoded.code, 0);
  assert.deepEqual(decoded.stdout, input);
  const traditional = run('uuencode', ['target'], { stdin: input, readSize: 1 });
  const crlf = Buffer.from(traditional.stdout.toString().replaceAll('\n', '\r\n'));
  for (const output of ['-', '/dev/stdout']) {
    const decoded = run('uudecode', ['-o', output, '-'], { stdin: crlf, readSize: 1, writeSize: 1 });
    assert.equal(decoded.code, 0);
    assert.deepEqual(decoded.stdout, input);
    assert.equal(decoded.files.size, 0);
  }
  const badUu = run('uudecode', ['-p'], { stdin: 'begin 666 out\n#:\tD*\nend\n' });
  assert.equal(badUu.code, 1);
  assert.equal(badUu.stdout.length, 0);
  const duplicated = run('tee', ['-a', 'out'], { stdin: input, files: { out: 'prefix' }, readSize: 2, writeSize: 1 });
  assert.equal(duplicated.code, 0);
  assert.deepEqual(duplicated.stdout, input);
  assert.deepEqual(duplicated.files.get('out'), Buffer.concat([Buffer.from('prefix'), input]));
  assert.ok(duplicated.calls.some(([op, fd]) => op === 6 && fd >= 101));
  const numbered = run('nl', [], { stdin: 'é文🙂\nunfinished', readSize: 1 });
  assert.equal(numbered.code, 0);
  assert.equal(numbered.stdout.toString(), '     1\té文🙂\n     2\tunfinished\n');
  const printable = run('strings', [], { stdin: '\0printable\0more', readSize: 1 });
  assert.equal(printable.code, 0);
  assert.equal(printable.stdout.toString(), 'printable\nmore\n');
  const sorted = run('tsort', [], { stdin: 'a b\nb c\na c\n', readSize: 1 });
  assert.equal(sorted.code, 0);
  assert.equal(sorted.stdout.toString(), 'a\nb\nc\n');
  const unicode = 'é文🙂\n';
  const copied = run('iconv', ['-f', 'UTF-8', '-t', 'UTF-8'], { stdin: unicode, readSize: 1 });
  assert.equal(copied.code, 0);
  assert.equal(copied.stdout.toString(), unicode);
  const zipped = Buffer.from([31, 157, 0x89, 0x00, 0xfe, 0x05, 0x00]);
  const unpacked = run('zcat', [], { stdin: zipped, readSize: 1 });
  assert.equal(unpacked.code, 0);
  assert.deepEqual(unpacked.stdout, Buffer.from([0, 255, 1]));
  const unexpanded = run('unexpand', [], { stdin: '        a\n        b\nlast', readSize: 1 });
  assert.equal(unexpanded.code, 0);
  assert.equal(unexpanded.stdout.toString(), '\ta\n\tb\nlast');
  const translated = run('tr', ['\\377', '\\200'], { stdin: Buffer.from([0, 255, 7, 128]), readSize: 1 });
  assert.equal(translated.code, 0);
  assert.deepEqual(translated.stdout, Buffer.from([0, 128, 7, 128]));
  const longLine = 'a'.repeat(4095) + '文🙂';
  const copiedLine = run('asa', [], { stdin: longLine, readSize: 513, writeSize: 1024 });
  assert.equal(copiedLine.code, 0);
  assert.equal(copiedLine.stdout.toString(), longLine + '\n');
  console.log('PASS asa, cksum, expand, unexpand, uniq, uuencode, uudecode, tee, nl, strings, tsort, iconv, zcat and tr: actual ZBIN, short reads/writes, EOF, byte buffer growth, binary bytes, UTF-8 path/text and injected failures');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
