import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const compiler = path.resolve(process.env.OBRC || path.join(root, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const dir = process.env.SESSION_TEST_OUTPUT || fs.mkdtempSync(path.join(os.tmpdir(), 'zbin-session-'));
const kernel = 'ZerOS-PRO/Kernel/';
const includes = ['Toolchain/fixtures/zbin-session', 'Compiler/ObrCompiler/lib', 'ZerOS-PRO/Hardware/Memory', 'ZerOS-PRO/Hardware/Motherboard',
  ...['Proc', 'Sys', 'Mm', 'Fs', 'Fs/vfs', 'Sched', 'Exec', 'Init', 'Drv'].map(d => kernel + d)];
function compile(out, ...args) {
  const file = path.resolve(dir, out);
  const result = spawnSync(compiler, [...args, ...includes.flatMap(d => ['-I', d]), '--freestanding', '-o', file],
    { cwd: root, encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return fs.readFileSync(file);
}
try {
  compile('service.zlo', '-c', kernel + 'Sys/service.obr');
  const image = compile('session.zbin', 'Toolchain/fixtures/zbin-session.obr', 'Toolchain/fixtures/zbin-session-streams.obr',
    ...['Proc/terminals', 'Sys/session', 'Sys/service', 'Sys/kabipty', 'Fs/fd', 'Fs/ptty', 'Fs/pipe', 'Drv/clk'].map(p => kernel + p + '.obr'));
  const { outputFiles } = await build({ stdin: {
    contents: 'import { ZerOS } from "./Native/ZbinRuntime"; export default ZerOS.Hardware.Cpu.ZbinRuntime;',
    resolveDir: path.join(root, 'ZerOS-PRO/Hardware/Cpu'),
  }, bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
  const { default: Runtime } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const ram = Buffer.alloc(102 * 1024 * 1024);
  const page = ram.subarray(88750000);
  page.writeBigInt64LE(-1n);
  page.writeBigInt64LE(4321765432n, 384);
  let latched = 0n;
  const clock = { kind: 'bridge', start: 9663741952n, length: 64n, readable: true, writable: false,
    read(offset, width) {
      assert.equal(width, 4);
      if (offset === 0n) {
        page.writeBigInt64LE(page.readBigInt64LE(408) + 1n, 408);
        return page.readBigInt64LE(392) === 0n ? 0x4b4c435an : 0n;
      }
      if (offset === 4n) return 65536n;
      if (offset === 32n) {
        page.writeBigInt64LE(page.readBigInt64LE(400) + 1n, 400);
        latched = page.readBigUInt64LE(384);
        return latched & 0xffffffffn;
      }
      assert.equal(offset, 36n);
      return latched >> 32n;
    },
  };
  const at = Number;
  const bridge = { kind: 'bridge', readable: true, writable: true, start: 0n, length: BigInt(ram.length),
    read(offset, width) { return width === 8 ? ram.readBigUInt64LE(at(offset)) : BigInt(ram.readUIntLE(at(offset), width)); },
    write(offset, value, width) {
      const word = BigInt.asUintN(width * 8, value);
      if (width === 8) ram.writeBigUInt64LE(word, at(offset));
      else ram.writeUIntLE(Number(word), at(offset), width);
    },
    readBytes(offset, count) { return ram.slice(at(offset), at(offset) + Number(count)); },
    writeBytes(offset, bytes) { ram.set(bytes, at(offset)); },
    moveBytes(from, to, n) { ram.copyWithin(at(to), at(from), at(from) + Number(n)); return true; },
  };
  let config = Buffer.from(`[tty]
exec=/bin/term
arg=/bin/login
arg=two words
console=3
user=65534
restart=always
after=base
[base]
exec=/srv/collector
user=84
group=85
restart=on-failure
`);
  const scheduled = [];
  const saved = [];
  let pending, reads = 0, failRename = true, discarded = 0;
  const platform = { platformCall(group, op, args) {
    if (group === 1n && op === 1n) { assert.equal(args.length, 1); scheduled.push(Number(args[0])); return 0; }
    assert.equal(group, 4n);
    assert.equal(args.length, 5);
    const [port, request, length, dest, capacity] = args.map(Number);
    assert.equal(port, 2);
    assert.ok(dest >= 0 && capacity >= 0 && dest <= ram.length - capacity, `NAS output ${dest}+${capacity}`);
    if (op === 6n) { assert.equal(capacity, config.length); ram.set(config, at(dest)); return capacity; }
    assert.equal(op, 5n);
    assert.ok(request >= 0 && length >= 8 && request <= ram.length - length, `NAS input ${request}+${length}`);
    const req = ram.subarray(at(request), at(request) + length);
    const reply = ram.subarray(at(dest), at(dest) + capacity);
    reply.fill(0);
    if (req[0] === 3) return 0;
    if (req[0] === 16) {
      pending = Buffer.from(req.subarray(16));
      reply.writeBigUInt64LE(BigInt(pending.length));
      return 8;
    }
    const name = req.subarray(10, 10 + req.readUInt16LE(8)).toString();
    if (req[0] === 2) {
      assert.equal(name, req[1] === 1 ? '/etc/.init.conf.pending' : '/etc/init.conf');
      reply.writeUInt16LE(1); return 2;
    }
    if (req[0] === 11) { assert.equal(name, '/etc/.init.conf.pending'); return 0; }
    if (req[0] === 7) { assert.equal(name, '/etc/.init.conf.pending'); discarded++; return 0; }
    if (req[0] === 8) {
      assert.equal(name, '/etc/.init.conf.pending');
      assert.equal(req.subarray(12 + name.length).toString(), '/etc/init.conf');
      if (failRename) { failRename = false; return -5; }
      saved.push(pending.toString());
      return 0;
    }
    assert.equal(req[0], 15);
    assert.ok(['/etc/init.conf', '/srv/collector', '/bin/term'].includes(name), `NAS stat path at ${request}: ${JSON.stringify(name)} (${req.subarray(0, 24).toString('hex')})`);
    if (name === '/etc/init.conf') {
      reads++;
      if (reads === 2) config = Buffer.from('[a]\nexec=/a\nafter=b\n[b]\nexec=/b\nafter=a\n');
      if (reads === 3) config = Buffer.from(saved.at(-1).replace(/\[base\][^]*$/, '[base]\nexec=/srv/collector\nenabled=no\n'));
    }
    reply[0] = 1;
    reply.writeBigUInt64LE(BigInt(config.length), 1);
    reply.writeUInt32LE(scheduled.length === 5 && name === '/bin/term' ? 0o777 : 0o755, 17);
    return 29;
  } };
  const { core } = new Runtime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n }, extraMappings: [bridge, clock], platform }).loadExecutable(image, { supervisor: true });
  const history = core.runSlice(50000000);
  assert.equal(history.kind, 'yield', history.fault?.message);
  assert.equal(page.readBigInt64LE(), 0n, 'session history');
  const words = (offset, count) => Array.from({ length: count }, (_, i) => Number(page.readBigInt64LE(offset + i * 8)));
  assert.deepEqual(words(256, 7), [73, 54, 21, 73, 1, 4321, 0]);
  assert.deepEqual(words(320, 6), [31, 54, 21, 2, 4321, 257]);
  console.log('zbin-session: session and wtmp byte records verified');
  page.writeBigInt64LE(-1n);
  const stop = core.runSlice(50000000);
  assert.equal(stop.kind, 'yield', stop.fault?.message);
  assert.equal(page.readBigInt64LE(), 0n, `fixture check number, scheduled: ${scheduled}`);
  assert.deepEqual(scheduled, [6, 7, 8, 9, 10]);
  assert.equal(saved.length, 2);
  assert.equal(discarded, 1);
  assert.match(saved[0], /after=base\nenabled=no/);
  assert.match(saved[1], /after=base\nenabled=yes/);
  assert.deepEqual(words(256, 7), [73, 54, 21, 73, 1, 4321, 0]);
  assert.deepEqual(words(320, 6), [31, 54, 21, 2, 4321, 257]);
  assert.ok(page.readBigInt64LE(408) > 0n, 'stream lifecycle exercised a bad clock');
  assert.equal(page.readBigInt64LE(400), 0n, 'a bad clock must not publish a counter sample');
  console.log('zbin-session: single monotonic sample, ns to ms, rollback, unknown time and revocation verified');
  console.log('zbin-session: ZCP3 ownership, focus, PID reuse, login, history, config, dependencies, supervision, 78/79, schedule and 86–88 with fd/pipe/ptty passed');
  console.log('PTY: placement, handle and group generations, identity, return grants, SIGTTIN mask/disposition, orphaned readers, hangup and reference release passed');
} finally {
  if (!process.env.SESSION_TEST_OUTPUT) fs.rmSync(dir, { recursive: true, force: true });
}
