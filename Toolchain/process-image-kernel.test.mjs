// Run the kernel image helpers and its actual arena allocator on ZCP3. Keep
// physical addresses in bits and the executable mapping in bytes, as at boot.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { kernelZbinArgs, paths } from './Build/Plan.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const p = paths(repo);
const kernel = path.join(p.product, 'Kernel');
const proc = fs.readFileSync(path.join(kernel, 'Proc/proc.obr'), 'utf8');
const machine = fs.readFileSync(path.join(kernel, 'Mm/machine.mr'), 'utf8');
const constant = name => BigInt(new RegExp(`const long ${name} = (\\d+)L;`).exec(machine)[1]);
function section(first, after) {
  const start = proc.indexOf(first);
  const end = proc.indexOf(after, start);
  assert.ok(start >= 0 && end > start, `missing proc.obr section: ${first}`);
  return proc.slice(start, end);
}

const source = `import memory;
import machine;
import vfs;
import arena;
import obr.text.text;
${section('struct ProcImage {', 'class ProcEntry {')}
${section('deRfun procArgOctet(', 'deRfun procEnvKeySeenAt(')}
deRfun main(): int {
  long scratch = MachineConsoleArenaEndBits + 64L;
  long dest = scratch + 2048L;
  long first = 0L;
  long n = 0L;
  while (n < 2000L) {
    if (obr::text::put(scratch, "/bin/abc") != 0L) { return 1; }
    long base = procImagePrepare(scratch, "");
    if (base <= 0L || procImageRefs(base) != 1L) { return 2; }
    if (n == 0L) { first = base; }
    if (first != base) { return 3; }
    long copy = procImageRetain(base);
    if (procImageRefs(base) != 2L || copy != base) { return 4; }
    procImageRelease(base);
    if (procImageRefs(copy) != 1L) { return 5; }
    memory::storeOctet(0L, scratch + 64L + 5L * 8L);
    if (procImageWriteComm(copy, dest) != 3L || memory::loadOctet(dest) != 97L) { return 6; }
    procImageRelease(copy);
    if (procImagePrepare(scratch, "") != -22L) { return 7; }
    if (procImagePrepare(0L, "/empty/") != -22L) { return 8; }
    n = n + 1L;
  }
  if (procImageWriteComm(0L, dest) != 0L) { return 9; }
  long rest = MachineConsoleArenaBits - kernelArenaAlign(sizeof(ProcImage) + 8L * 8L);
  long full = kernelArenaAlloc(rest);
  if (full == 0L) { return 10; }
  if (procImagePrepare(0L, "/bin/large") != -12L) { return 11; }
  kernelArenaFree(full, rest);
  long last = procImagePrepare(0L, "/bin/sh");
  if (procImageWriteComm(last, dest) != 2L || memory::loadOctet(dest) != 115L) { return 12; }
  long block = MachineConsoleArenaEndBits + 4096L;
  long home = block - MachineWindowArgBlockBits;
  memory::store64(3L, block);
  memory::store64(4L, block + 128L);
  memory::store64(2L, block + 256L);
  memory::store64(0L, block + 320L);
  memory::store64(2L, block + 384L);
  obr::text::encode(block + 16640L, 4L, "sh-c");
  if (procImageArguments(last, home) != 0L) { return 13; }
  memory::storeOctet(0L, block + 16640L);
  long argv = memory::load64(last + offsetof(ProcImage, args));
  if (memory::load64(last + offsetof(ProcImage, argBytes)) != 6L) { return 14; }
  if (memory::loadOctet(argv) != 115L || memory::loadOctet(argv + 16L) != 32L
      || memory::loadOctet(argv + 24L) != 32L || memory::loadOctet(argv + 32L) != 45L) { return 15; }
  procImageRelease(last);
  long again = kernelArenaAlloc(kernelArenaAlign(sizeof(ProcImage) + 7L * 8L) + 64L);
  if (again != first) { return 16; }
  kernelArenaFree(again, kernelArenaAlign(sizeof(ProcImage) + 7L * 8L) + 64L);
  return 0;
}`;

const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS } from './Native/ZbinRuntime'; export const ZbinRuntime = ZerOS.Hardware.Cpu.ZbinRuntime;`,
    resolveDir: path.join(p.product, 'Hardware/Cpu'),
  },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const { ZbinRuntime } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const origin = constant('MachineConsoleArenaOriginBits');
const bytes = Buffer.alloc(Number(constant('MachineConsoleArenaBits') / 8n) + 4096);
const at = bits => Number(bits) / 8;
const bridge = {
  kind: 'bridge', start: origin, length: BigInt(bytes.length) * 8n, readable: true, writable: true,
  read(offset, width) {
    return width === 8 ? bytes.readBigUInt64LE(at(offset)) : BigInt(bytes.readUIntLE(at(offset), width));
  },
  write(offset, value, width) {
    if (width === 8) bytes.writeBigUInt64LE(BigInt.asUintN(64, value), at(offset));
    else bytes.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), at(offset), width);
  },
  moveBytes(src, dest, count) {
    bytes.copyWithin(at(dest), at(src), at(src) + Number(count));
    return true;
  },
};
const tmp = path.join(repo, 'dev/tmp');
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.mkdtempSync(path.join(tmp, 'proc-image-'));
try {
  const probe = path.join(dir, 'probe.obr');
  const output = path.join(dir, 'probe');
  fs.writeFileSync(probe, source);
  execFileSync(path.join(p.compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'), [
    probe, path.join(kernel, 'Mm/arena.obr'), path.join(p.lib, 'obr/text/text.obr'),
    '-I', p.memory, '-I', path.join(kernel, 'Fs'), '-I', path.join(kernel, 'Mm'), '-I', p.lib,
    ...kernelZbinArgs, '-o', output,
  ], { cwd: dir, stdio: 'inherit', windowsHide: true });
  const start = 1n << 40n;
  const runtime = new ZbinRuntime({ addressSpace: { start, end: start + 256n * 1024n * 1024n }, extraMappings: [bridge] });
  const { core } = runtime.loadExecutable(fs.readFileSync(output), { supervisor: true });
  const result = core.runSlice(200_000_000);
  assert.equal(result.kind, 'halt', result.fault?.message ?? result.kind);
  assert.equal(core.getRegister(0), 0n, 'kernel process image fixture exit code');
  console.log('PASS process image: 2000 reuse cycles, shared references, mutable source, invalid paths, arena exhaustion and recovery');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
