// Execute the real record producer, immutable launch image and arena on ZCP3.
// Supply test process-table/scheduler inputs without booting a guest or NAS.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { kernelZbinArgs } from './Build/Plan.mjs';
import { ZbinRuntime, counted, details, obrc, procpsWork, record, repo } from './fixtures/procps-runtime.mjs';

const product = path.join(repo, 'ZerOS-PRO');
const kernel = path.join(product, 'Kernel');
const proc = fs.readFileSync(path.join(kernel, 'Proc/proc.obr'), 'utf8');
const machine = fs.readFileSync(path.join(kernel, 'Mm/machine.mr'), 'utf8');
function constant(name) {
  return BigInt(new RegExp(`const long ${name} = (\\d+)L;`).exec(machine)[1]);
}
function section(first, after) {
  const start = proc.indexOf(first);
  const end = proc.indexOf(after, start);
  assert.ok(start >= 0 && end > start, `missing proc.obr section: ${first}`);
  return proc.slice(start, end);
}

const source = [
  'import memory; import machine; import vfs; import arena; import entry; import obr.text.text;',
  section('struct ProcImage {', '/* Installation and publication are serialized.'),
  section('deRfun procLaunchImage(', 'const long ProcLimitResources'),
  section('private deRfun procEntryAt(', 'deRfun procSlots()'),
  section('private deRfun procManagedActiveEntry(', 'deRfun procManagedGroup('),
  section('private deRfun procRecordVisible(', 'deRfun procWindowPages('),
  fs.readFileSync(new URL('./fixtures/process-image.obr', import.meta.url), 'utf8'),
].join('\n');

const origin = constant('MachineConsoleArenaOriginBytes');
const arenaSize = constant('MachineConsoleArenaBytes');
const physical = Buffer.alloc(Number(arenaSize) + 4096);
const byte = offset => {
  assert.ok(offset >= 0n && offset <= BigInt(physical.length));
  return Number(offset);
};
const bridge = {
  kind: 'bridge', start: origin, length: BigInt(physical.length), readable: true, writable: true,
  read(offset, width) {
    return width === 8 ? physical.readBigUInt64LE(byte(offset)) : BigInt(physical.readUIntLE(byte(offset), width));
  },
  write(offset, value, width) {
    if (width === 8) physical.writeBigUInt64LE(BigInt.asUintN(64, value), byte(offset));
    else physical.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), byte(offset), width);
  },
  moveBytes(from, to, count) {
    physical.copyWithin(byte(to), byte(from), byte(from) + Number(count));
    return true;
  },
  fillBytes(at, count, value) {
    physical.fill(Number(value), byte(at), byte(at) + Number(count));
    return true;
  },
};

const work = procpsWork();
try {
  const probe = path.join(work, 'probe.obr');
  const output = path.join(work, 'probe.zbin');
  fs.writeFileSync(probe, source);
  const extra = ['Hardware/Memory', 'Hardware/Motherboard', 'Kernel/Fs', 'Kernel/Mm', 'Kernel/Proc'];
  execFileSync(obrc, [probe, path.join(kernel, 'Mm/arena.obr'), path.join(kernel, 'Proc/entry.obr'),
    '-I', path.join(repo, 'Compiler/ObrCompiler/lib'), ...extra.flatMap(dir => ['-I', path.join(product, dir)]),
    ...kernelZbinArgs, '-o', output],
  { cwd: work, stdio: 'pipe', windowsHide: true, timeout: 120_000 });
  const start = 1n << 40n;
  const runtime = new ZbinRuntime({ addressSpace: { start, end: start + 256n * 1024n * 1024n }, extraMappings: [bridge] });
  const { core } = runtime.loadExecutable(fs.readFileSync(output), { supervisor: true });
  const result = core.runSlice(30_000_000);
  assert.equal(result.kind, 'halt', result.fault?.message ?? result.kind);
  assert.equal(core.getRegister(0), 0n, 'kernel process image fixture status');

  const at = Number(arenaSize) + 16 + 128;
  const payload = { generation: 77, gid: 200, group: 92, session: 31, state: 3 };
  const same = details('image-app', { ...payload, tty: '/dev/pts/2', exe: '/opt/image-app', args: ['argv0', '文', ''] }).data;
  assert.deepEqual(physical.subarray(at, at + same.length), same);
  const base = record(2, 'image-app', { group: 92, session: 31 });
  assert.deepEqual(physical.subarray(at + 512, at + 512 + base.length), base);
  const redacted = details('image-app', { ...payload, gid: 999 }).data;
  assert.deepEqual(physical.subarray(at + 1024, at + 1024 + redacted.length), redacted);
  assert.deepEqual(physical.subarray(at + 1536, at + 1536 + counted('').length), counted(''));
  console.log('PASS ZCP3 kernel process records: immutable argv/exe, SMALL, state/ns, exact group and visibility');
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
