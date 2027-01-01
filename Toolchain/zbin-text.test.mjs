import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { processEntry } from './obr-language-test-process.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const debug = process.env.KABI_WORKDIR || os.tmpdir();
const compiler = process.env.OBRC ? path.resolve(process.env.OBRC)
  : path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc');
fs.mkdirSync(debug, { recursive: true });
const work = fs.mkdtempSync(path.join(debug, 'zbin-text-'));
const compilerFlags = process.argv.slice(2);
const { outputFiles } = await build({
  entryPoints: [path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
});
const bundle = path.join(work, 'runtime.mjs');
fs.writeFileSync(bundle, outputFiles[0].contents);
const { ZerOS } = await import(pathToFileURL(bundle));
const { ZbinRuntime } = ZerOS.Hardware.Cpu;

function compile(name, source, flags = []) {
  const main = path.join(work, `${name}.obr`);
  fs.writeFileSync(main, source);
  return compileFile(name, main, flags);
}

function compileFile(name, main, flags = []) {
  const shared = flags.includes('-shared');
  const out = path.join(work, `${name}.${shared ? 'zdll' : 'zbin'}`);
  const args = [main, ...flags, ...[
    'Compiler/ObrCompiler/lib', 'ZerOS-PRO/Hardware/Memory', 'ZerOS-PRO/Hardware/Motherboard',
  ].flatMap(dir => ['-I', path.join(repo, dir)]), ...compilerFlags, '-o', out];
  const result = spawnSync(compiler, args, { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  fs.writeFileSync(path.join(work, `${name}.log`), JSON.stringify({ compiler, args, status: result.status }) + '\n'
    + (result.stdout ?? '') + (result.stderr ?? '') + (result.error?.message ?? ''));
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.error || result.stdout}`);
  const bytes = fs.readFileSync(out);
  assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
  assert.equal(bytes.readUInt16LE(6), shared ? 2 : 1);
  return bytes;
}

function library(name, source) {
  return { name, bytes: compileFile(name, path.join(repo, 'Compiler/ObrCompiler/lib/obr', source),
    ['-shared', '--module-name', name]) };
}

function run(name, bytes, options = {}, load = {}) {
  const { core } = new ZbinRuntime(options).loadExecutable(bytes, load);
  let stop;
  for (let slice = 0; slice < 32; ++slice) {
    stop = core.runSlice(1_000_000);
    if (stop.kind !== 'yield' && stop.kind !== 'limit') break;
  }
  assert.equal(stop.kind, 'halt', `${name}: ${JSON.stringify(stop, (_, v) => typeof v === 'bigint' ? String(v) : v)}`);
  assert.equal(core.getRegister(0), 0n, `${name}: Obr assertion ${core.getRegister(0)}`);
}

const text = String.raw`
#DYN
import memory;
import obr.text.text;
import obr.sys.oct;
import obr.fs.path;
deRfun main(): int {
  array[long, 3090] buf;
  long base = (long)&buf[0];
  long p = base + 1L;
  long ok = -1L;
  long scalar = 99L;
  string value = "Aé中🚀";
  memory::storeOctet(88L, base);
  memory::storeOctet(89L, p + 10L);
  if (obr::text::span(value) != 10L || obr::text::encode(p, 10L, value) != 10L) { return 1; }
  if (obr::text::next(p, 10L, 6L, &scalar) != 10L || scalar != 128640L) { return 2; }
  if (obr::text::same(obr::text::decode(p, 10L, &ok), value) == 0L || ok != 1L) { return 3; }
  if (obr::oct::get(base) != 88L || obr::oct::get(p + 10L) != 89L) { return 4; }
  long cursor = 0L;
  if (obr::text::encodeChunk(p, 7L, value, &cursor) != 6L || cursor != 3L) { return 5; }
  if (obr::text::encodeChunk(p + 6L, 3L, value, &cursor) != 0L || cursor != 3L) { return 6; }
  if (obr::text::encodeChunk(p + 6L, 4L, value, &cursor) != 4L || cursor != 4L) { return 7; }
  if (obr::text::encode(p, 9L, value) != -1L || obr::text::encode(p, -1L, "") != -1L) { return 8; }
  if (obr::text::put(base + 24L, value) != 0L || obr::text::len(base + 24L) != 10L
      || obr::text::at(base + 24L, 0L) != 65L || (long)(obr::text::at(base + 24L, 1L) & 255L) != 195L) { return 9; }
  scalar = 1234L;
  if (obr::text::next(p, 9L, 6L, &scalar) != -1L || scalar != 1234L) { return 10; }
  if (obr::text::next(p, 10L, -1L, &scalar) != -1L || obr::text::next(p, 10L, 10L, &scalar) != -1L) { return 11; }
  if (length(obr::text::decode(0L, 0L, &ok)) != 0 || ok != 1L) { return 12; }
  obr::oct::be32(p, 3232694272L); /* C0 AF: overlong. */
  if (length(obr::text::decode(p, 2L, &ok)) != 0 || ok != 0L) { return 13; }
  obr::oct::be32(p, 3986718720L); /* ED A0 80: surrogate. */
  if (length(obr::text::decode(p, 3L, &ok)) != 0 || ok != 0L) { return 14; }
  obr::oct::be32(p, 4103110784L); /* F4 90 80 80: out of range. */
  if (length(obr::text::decode(p, 4L, &ok)) != 0 || ok != 0L) { return 15; }
  obr::oct::be16(p, 49729L); /* C2 41: bad continuation. */
  if (length(obr::text::decode(p, 2L, &ok)) != 0 || ok != 0L) { return 16; }
  obr::oct::be64(p, -2L);
  if (obr::oct::be64(p) != -2L || obr::oct::get(p + 7L) != 254L) { return 17; }
  obr::oct::le32(p + 8L, 305419896L);
  if (obr::oct::le32(p + 8L) != 305419896L || obr::oct::get(p + 8L) != 120L) { return 18; }
  if (obr::oct::copy(span[byte](p + 8L, 4L), span[byte](p + 9L, 4L)) != 4L
      || obr::oct::le32(p + 9L) != 305419896L) { return 19; }
  obr::text::encode(base, 6L, "/文/x");
  obr::text::encode(base + 16L, 10L, ".././é//");
  long dest = base + 64L;
  long scratch = dest + 8192L;
  long used = 0L;
  if (obr::path::norm(base, 6L, base + 16L, 9L, dest, scratch, &used) != 0L || used != 7L
      || obr::text::same(obr::text::decode(dest, used, &ok), "/文/é") == 0L) { return 20; }
  used = -1L;
  if (obr::path::norm(base, 8193L, base + 16L, 9L, dest, scratch, &used) != 7L || used != -1L) { return 21; }
  memory::repeat(base, 97L, 8192L);
  memory::storeOctet(47L, base);
  if (obr::path::norm(0L, 0L, base, 8192L, dest, scratch, &used) != 0L || used != 8192L
      || obr::oct::get(dest + 8191L) != 97L) { return 22; }
  if (length(obr::text::decode(0L, -1L, &ok)) != 0 || ok != 0L
      || obr::text::encode(0L, 0L, "x") != -1L) { return 23; }
  obr::oct::be32(p, 4103061439L); /* F4 8F BF BF: U+10FFFF. */
  if (obr::text::next(p, 4L, 0L, &scalar) != 4L || scalar != 1114111L) { return 24; }
  return 0;
}
`;

const physical = String.raw`
import memory;
import obr.text.text;
deRfun main(): int {
  long base = 67000000L;
  long scalar = 0L;
  long ok = 0L;
  if (obr::text::put(base, "é文🚀") != 0L || memory::load64(base) != 9L) { return 1; }
  long bytes = base + 8L;
  if ((long)(memory::loadOctet(bytes) & 255L) != 195L || (long)(memory::loadOctet(bytes + 1L) & 255L) != 169L) { return 2; }
  if (obr::text::next(bytes, 9L, 2L, &scalar) != 5L || scalar != 25991L) { return 3; }
  if (obr::text::same(obr::text::decode(bytes, 9L, &ok), "é文🚀") == 0L || ok != 1L) { return 4; }
  if (obr::text::encode(bytes, 3L, "🚀") != -1L
      || obr::text::next(bytes, 8L, 5L, &scalar) != -1L) { return 5; }
  return 0;
}
`;

const ram = Buffer.alloc(256, 0xa5);
const bridge = {
  kind: 'bridge', start: 67000000n, length: BigInt(ram.length), readable: true, writable: true,
  read(offset, width) {
    const at = Number(offset);
    return width === 8 ? ram.readBigUInt64LE(at) : BigInt(ram.readUIntLE(at, width));
  },
  write(offset, value, width) {
    const at = Number(offset);
    if (width === 8) ram.writeBigUInt64LE(BigInt.asUintN(64, value), at);
    else ram.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), at, width);
  },
};

const oct = library('obr.sys.oct', 'sys/oct.obr');
const paths = library('obr.fs.path', 'fs/path.obr');
run('text', compile('text', text), {}, { libraries: [oct, paths] });
run('physical', compile('physical', physical, ['--freestanding']),
  { extraMappings: [bridge] }, { supervisor: true });
assert.equal(ram.readBigUInt64LE(), 9n);
assert.deepEqual(ram.subarray(8, 17), Buffer.from('é文🚀'));
assert.ok(ram.subarray(17).every(b => b === 0xa5), 'physical buffer tail must be untouched');
console.log(`PASS user byte addresses and supervisor physical byte addresses: ${work}`);

const io = String.raw`
#DYN
import memory;
import obr.text.text;
import obr.sys.stdout;
import obr.sys.stderr;
import obr.sys.flow;
import obr.sys.io;
import obr.fs.file;
import obr.fs.fd;
deRfun main(): int {
  if (obr::stdout::flush() != 0L || obr::stdout::out(0L, 0L) != 0L || obr::stdout::out(0L, -1L) == 0L) { return 1; }
  if (obr::stdout::fill(97L, 262142L) != 0L || obr::stdout::text("🚀") != 0L) { return 2; }
  try { obr::flow::println("文"); } catch (fail problem) { return 3; }
  long data = 0L;
  memory::storeOctet(255L, (long)&data + 1L);
  if (obr::stdout::out((long)&data + 1L, 1L) != 0L) { return 4; }
  if (obr::stdout::flush() == 0L || obr::stdout::flush() != 0L || obr::stdout::flush() != 0L) { return 5; }
  if (obr::stderr::line("é") != 3L || obr::stderr::flush() != 0L) { return 6; }
  if (obr::stderr::line("拒") >= 0L) { return 7; }

  span[byte] line = span[byte]((long)&data, 3L);
  try {
    long state = obr::flow::lineOpen(9L);
    long used = -1L;
    long result = obr::flow::readLine(state, line.sub(0L, 1L), used);
    if (result != 0L || used != 1L || line[0] != (byte)65L) { return 8; }
    result = obr::flow::readLine(state, line, used);
    if (result != 0L || used != 3L) { return 9; }
    long ok = 0L;
    if (obr::text::same(obr::text::decode(line.data, used, &ok), "中") == 0L || ok != 1L) { return 10; }
    result = obr::flow::readLine(state, line, used);
    if (result != 1L || used != 2L || line[0] != (byte)90L || line[1] != (byte)13L) { return 11; }
    result = obr::flow::readLine(state, line, used);
    if (result != 1L || used != 0L) { return 24; }
    obr::flow::lineClose(state);
  } catch (fail problem) { return 12; }
  try { obr::io::write(9L, -1L, line); return 13; } catch (fail problem) { if (problem.code != 9L) { return 14; } }
  try {
    long count = obr::flow::writeText(9L, 7L, "é");
    if (count != 2L) { return 15; }
    obr::file::append("/f", "🚀");
    string content = obr::file::read("/f");
    if (obr::text::same(content, "中🚀") == 0L) { return 16; }
    long size = obr::fd::size(9L);
    if (size != 7L) { return 17; }
  } catch (fail problem) { return 18; }
  try { obr::fd::read(9L, 2L); return 19; } catch (fail problem) { if (problem.code != -1L) { return 20; } }
  long at = 0L;
  try {
    string first = obr::file::line("/f", at);
    if (obr::text::same(first, "中") == 0L || at != 5L) { return 21; }
    obr::file::line("/f", at);
    return 22;
  } catch (fail problem) { if (problem.code != (long)obr::file::Status::Argument || at != 5L) { return 23; } }
  return 0;
}
`;

function words(...values) {
  const data = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => data.writeBigUInt64LE(BigInt(value), index * 8));
  return data;
}
function unpack(bytes) {
  const data = Buffer.from(bytes);
  return Array.from({ length: data.length / 8 }, (_, index) => data.readBigUInt64LE(index * 8));
}
const binding = [81n, 13n, 29n];
const startup = processEntry([], binding);
const heapStart = 0x72000000n;
const printBuffer = heapStart;
const stdout = Buffer.concat([Buffer.from('🚀文\n'), Buffer.from([255])]);
const row2 = Buffer.from('\n中\nZ\r');
const file = Buffer.from('中🚀');
const meta = size => words(99, 1, size, 123, 420, 7, 8);
const cases = [
  { op: 18, in: words(0, 0, 262152, 3, 1), out: words(printBuffer) },
  { op: 8, in: words(1, 262142), body: Buffer.alloc(262142, 97), out: words(3) },
  { op: 8, in: words(1, 262139), body: Buffer.alloc(262139, 97), out: words(262139) },
  { op: 8, in: words(1, stdout.length), body: stdout, out: words(2) },
  { op: 8, in: words(1, stdout.length - 2), body: stdout.subarray(2), status: 3 },
  { op: 8, in: words(1, stdout.length - 2), body: stdout.subarray(2), out: words(stdout.length - 2) },
  { op: 8, in: words(2, 2), body: Buffer.from('é'), out: words(2) },
  { op: 8, in: words(2, 1), body: Buffer.from('\n'), out: words(1) },
  { op: 8, in: words(2, 3), body: Buffer.from('拒'), status: 3 },
  { op: 18, in: words(0, 0, 262184, 3, 1), out: words(heapStart + 0x50000n) },
  { op: 9, in: words(9, 0, 262144), out: Buffer.concat([words(2), Buffer.from('A\r')]), cap: [8, 262144] },
  { op: 9, in: words(9, 2, 262144), out: Buffer.concat([words(row2.length), row2]), cap: [8, 262144] },
  { op: 9, in: words(9, 2 + row2.length, 262144), out: words(0), cap: [8, 262144] },
  { op: 19, in: words(heapStart + 0x50000n, 262184) },
  { op: 10, in: words(9, 7, 2), body: Buffer.from('é'), out: words(2) },
  { op: 15, in: Buffer.concat([words(2), Buffer.from('/f')]), out: meta(3) },
  { op: 18, in: words(0, 0, 4, 3, 1), out: words(heapStart + 0xa0000n) },
  { op: 5, in: words(38, 2), body: Buffer.from('/f'), out: words(10) },
  { op: 8, in: words(10, 4), body: Buffer.from('🚀'), out: words(4) },
  { op: 6, in: words(10) },
  { op: 19, in: words(heapStart + 0xa0000n, 4) },
  { op: 15, in: Buffer.concat([words(2), Buffer.from('/f')]), out: meta(7) },
  { op: 18, in: words(0, 0, 7, 3, 1), out: words(heapStart + 0xa1000n) },
  { op: 5, in: words(1, 2), body: Buffer.from('/f'), out: words(11) },
  { op: 7, in: words(11, 7), out: Buffer.concat([words(7), file]), cap: [8, 7] },
  { op: 6, in: words(11) },
  { op: 19, in: words(heapStart + 0xa1000n, 7) },
  { op: 55, in: words(9), out: meta(7) },
  { op: 7, in: words(9, 2), out: Buffer.concat([words(2), Buffer.from([0xc0, 0xaf])]), cap: [8, 2] },
  { op: 15, in: Buffer.concat([words(2), Buffer.from('/f')]), out: meta(7) },
  { op: 5, in: words(1, 2), body: Buffer.from('/f'), out: words(11) },
  { op: 18, in: words(0, 0, 7, 3, 1), out: words(heapStart + 0xa1000n) },
  { op: 9, in: words(11, 0, 7), out: Buffer.concat([words(7), Buffer.from('中\r\n'), Buffer.from([0xc0, 0xaf])]), cap: [8, 7] },
  { op: 6, in: words(11) },
  { op: 19, in: words(heapStart + 0xa1000n, 7) },
  { op: 15, in: Buffer.concat([words(2), Buffer.from('/f')]), out: meta(7) },
  { op: 5, in: words(1, 2), body: Buffer.from('/f'), out: words(11) },
  { op: 18, in: words(0, 0, 2, 3, 1), out: words(heapStart + 0xa1000n) },
  { op: 9, in: words(11, 5, 2), out: Buffer.concat([words(2), Buffer.from([0xc0, 0xaf])]), cap: [8, 2] },
  { op: 19, in: words(heapStart + 0xa1000n, 2) },
  { op: 6, in: words(11) },
  { op: 4, in: words(0) },
];

const frames = [];
function svc(envelope, sq, core) {
  const [endpoint, generation, queue, tag, op, object, ip, ic, xp, xc, deadline, cq] = unpack(envelope);
  assert.deepEqual([endpoint, generation, queue], binding);
  assert.deepEqual([sq % 8n, cq % 8n, object, deadline], [0n, 0n, 0n, 0n]);
  assert.equal(tag, BigInt(frames.length + 1));
  const { memory } = core;
  const vectors = (table, count) => count === 0n ? [] : Array.from({ length: Number(count) }, (_, i) =>
    unpack(memory.readRange(table + 16n * BigInt(i), 16n)));
  const input = vectors(ip, ic);
  const output = vectors(xp, xc);
  // Surface Obr assertion failures even when main returns early through the generated exit.
  if (op === 4n) {
    const [[address, count]] = input;
    assert.deepEqual(unpack(memory.readRange(address, count)), [0n], `Obr failure after ${frames.length} frames`);
  }
  const test = cases[frames.length];
  assert.ok(test, `unexpected op ${op}`);
  assert.equal(op, BigInt(test.op), `frame ${tag}`);
  assert.deepEqual(input.map(([addr, size]) => Buffer.from(memory.readRange(addr, size))), [test.in, test.body].filter(Boolean));
  const want = test.out ?? Buffer.alloc(0);
  const status = test.status ?? 0;
  assert.deepEqual(output.map(([, size]) => Number(size)), test.cap ?? (want.length ? [want.length] : status ? [8] : []));
  let consumed = 0;
  for (const [addr, size] of output) {
    const bytes = want.subarray(consumed, consumed + Number(size));
    if (bytes.length) memory.writeRange(addr, BigInt(bytes.length), bytes);
    consumed += bytes.length;
  }
  assert.equal(consumed, want.length);
  memory.writeRange(cq, 64n, words(...binding, tag, status, want.length, 0, 0));
  frames.push({ op: test.op, status, inBytes: input.map(([, n]) => Number(n)), outBytes: want.length });
  return BigInt(status);
}

try {
  const print = library('obr.sys.print', 'sys/print.obr');
  const streams = library('obr.sys.io', 'sys/io.obr');
  run('io', compile('io', io), {
    platform: { svc }, extraMappings: [startup.mapping, {
      kind: 'ram', start: heapStart, memory: Buffer.alloc(0xb0000), readable: true, writable: true, executable: false,
    }],
  }, { registers: [0n, startup.entry], libraries: [print, streams] });
  assert.equal(frames.length, cases.length);
  console.log(`PASS ${frames.length} actual ZCP3 Wire frames: buffering, short write/error retry, stderr, byte IO, file and FD`);
} finally {
  fs.writeFileSync(path.join(work, 'frames.json'), JSON.stringify(frames, null, 2));
}
