// Compile real Obr modules and observe the synchronous Wire.md boundary.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const compiler = path.join(root, 'Compiler/ObrCompiler');
const obrc = path.resolve(process.env.OBRC || path.join(compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const fixtures = path.join(here, 'fixtures/zcp3-entry');
const bundle = await build({
  stdin: { contents: 'export { ZerOS } from "./Native/ZbinRuntime";', resolveDir: path.join(root, 'ZerOS-PRO/Hardware/Cpu') },
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
});
const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zcp3-entry-'));
function compile(name, ...flags) {
  const output = path.join(work, name + (flags.includes('-shared') ? '.zdll' : '.zo'));
  execFileSync(obrc, [path.join(fixtures, name + '.obr'), '-I', fixtures, '-I', path.join(compiler, 'lib'), ...flags, '-o', output],
    { cwd: work, windowsHide: true, stdio: 'pipe' });
  const bytes = fs.readFileSync(output);
  assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
  assert.equal(bytes.readUInt16LE(6), flags.includes('-shared') ? 2 : 1);
  return bytes;
}
function words(...values) {
  const bytes = Buffer.alloc(8 * values.length);
  values.forEach((v, i) => bytes.writeBigUInt64LE(BigInt(v), i * 8));
  return bytes;
}
function unpack(bytes) {
  const buf = Buffer.from(bytes);
  return Array.from({ length: buf.length / 8 }, (_, i) => buf.readBigUInt64LE(i * 8));
}
const binding = [17n, 82n, 9n];
const max = (1n << 64n) - 1n;
function run(bytes, libraries, args, { base = 0x14000000n, bound = true, supervisor = false, corrupt } = {}) {
  const memory = Buffer.alloc(4096);
  const entry = base + 64n;
  const table = base + 256n;
  const env = base + 168n;
  words(args.length, table, 1, env, bound ? base + 112n : 0).copy(memory, 64);
  words(...binding).copy(memory, 112);
  words(base + 200n, 3).copy(memory, 168);
  memory.write('K=V', 200);
  args.forEach((arg, i) => {
    const raw = Buffer.from(arg);
    const offset = 3023 - i * 77;
    words(raw.length ? base + BigInt(offset) : 0, raw.length).copy(memory, 256 + i * 16);
    raw.copy(memory, offset);
    memory[offset + raw.length] = 0xff; // Deliberately unterminated.
  });
  corrupt?.(memory);
  const calls = [];
  let image;
  const read = (ptr, n) => Buffer.from(image.readMemory(ptr, Number(n)));
  const write = (ptr, data) => image.memory.writeRange(ptr, BigInt(data.length), data);
  function svc(envelope, address, core) {
    const sq = unpack(envelope);
    const [, , , tag, op, object, input, count, output, capacity, deadline, reply] = sq;
    assert.deepEqual(sq.slice(0, 3), binding);
    assert.equal(image.wordAt(core.getRegister(61) + 8n), tag);
    assert.deepEqual([address % 8n, object, deadline, reply % 8n, input % 8n], Array(5).fill(0n));
    assert.ok(reply > 0n && count > 0n && count <= 2n);
    const ranges = [[address, 96n], [reply, 64n], [input, count * 16n]];
    const parts = [];
    for (let i = 0n; i < count; i++) {
      const [ptr, len] = unpack(read(input + i * 16n, 16));
      assert.ok(len > 0n);
      ranges.push([ptr, len]);
      parts.push(read(ptr, len));
    }
    const payload = Buffer.concat(parts);
    let used = 0;
    if (op === 8n) {
      assert.deepEqual(unpack(payload.subarray(0, 16)), [2n, BigInt(payload.length - 16)]);
      assert.deepEqual([output % 8n, capacity], [0n, 1n]);
      const [ptr, size] = unpack(read(output, 16));
      assert.equal(size, 8n);
      ranges.push([output, 16n], [ptr, size]);
      write(ptr, words(payload.length - 16));
      used = 8;
      calls.push([op, tag, new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(16))]);
    } else {
      assert.deepEqual([op, output, capacity, payload.length], [4n, 0n, 0n, 8]);
      calls.push([op, tag, payload.readBigUInt64LE()]);
    }
    for (const [i, [a, n]] of ranges.entries()) {
      for (const [b, m] of ranges.slice(i + 1)) assert.ok(a + n <= b || b + m <= a, 'overlapping service storage');
    }
    write(reply, words(...binding, tag, 0, used, 0, 0));
    return 0n;
  }
  const platform = supervisor ? { platformCall(group, op, args, _core, address) {
    assert.equal(group, 1n);
    assert.ok(op === 47n || op === 48n);
    assert.ok(address > 0n && address % 8n === 0n);
    calls.push([op, ...args]);
    return op === 47n ? 0n : 4488n;
  } } : { svc };
  const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({ platform, extraMappings: base === 0n ? [] : [
    { start: base, memory, readable: true, writable: false, executable: false },
  ] });
  const r1 = supervisor ? max : base === 0n ? 0n : entry;
  image = runtime.loadExecutable(bytes, { libraries, registers: [0n, r1], supervisor });
  const result = image.core.runSlice(1000000);
  assert.equal(result.kind, 'halt', result.fault?.message);
  if (image.core.getRegister(0) !== max) assert.equal(image.core.getRegister(63), image.stackTop);
  if (!supervisor) {
    const tls = image.core.getRegister(61);
    assert.ok(tls > 0n && tls % 16n === 0n);
    assert.equal(image.wordAt(tls), r1);
  }
  return [image.core.getRegister(0), calls];
}
try {
  const supervisor = compile('supervisor', '--freestanding');
  assert.deepEqual(run(supervisor, [], [], { supervisor: true }), [4488n, [[47n, 3n, 23456n, 512n], [48n, 3n]]]);
  assert.throws(() => compile('args', '--freestanding'), /cannot receive process arguments/);
  console.log('PASS freestanding r1=UINT64_MAX, OS 47/48, rejected process argv');
  for (const flag of ['--zcp3-opt', '--no-zcp3-opt']) {
    const standalone = compile('standalone', flag);
    assert.deepEqual(run(standalone, [], [], { base: 0n }), [12n, []]);
    assert.deepEqual(run(standalone, [], []), [12n, [[4n, 1n, 12n]]]);
    assert.deepEqual(run(compile('empty', flag), [], []), [0n, [[4n, 1n, 0n]]]);
    const libraries = [{ name: 'threadprobe', bytes: compile('threadprobe', '-shared', flag) }];
    const exe = compile('args', flag);
    const execute = (args, options) => run(exe, libraries, args, options);
    const args = ['aé中🚀', '', 'end'];
    assert.deepEqual(execute(args), [73n, [[4n, 37n, 73n]]]);
    assert.deepEqual(execute(args, { base: 0x16000000n, bound: false }), [73n, []]);
    assert.deepEqual(execute([]), [42n, [[4n, 1n, 42n]]]);
    assert.deepEqual(execute([], { base: 0n }), [42n, []]);
    assert.deepEqual(execute(['exhausted']), [7n, []]);
    const [code, calls] = execute(['panic']);
    assert.equal(code, max);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].slice(0, 2), [8n, 37n]);
    assert.match(calls[0][2], /threadprobe\.obr:\d+:.*故障🚀$/u);
    assert.deepEqual(calls[1], [4n, 38n, 255n]);
    assert.deepEqual(execute(['panic'], { bound: false }), [max, []]);
    for (const invalid of [[0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82]]) {
      assert.deepEqual(execute([invalid]), [max, []]);
    }
    for (const [offset, value] of [[64, max], [72, 0n], [72, max], [256, max], [264, max]]) {
      assert.deepEqual(execute(args, { corrupt: b => b.writeBigUInt64LE(value, offset) }), [max, []]);
    }
    console.log(`PASS ${flag} standalone 12, void 0, argv UTF-8, unbound/empty, shared TLS, exit 73 tag 37, panic write/exit tags 37/38, exhausted tag, 9 malformed inputs`);
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
