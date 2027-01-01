import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bytes, compile, execute, file, run, source, write } from './host.mjs';

const [cc, ld, ar, zbin, zcp3] = process.argv.slice(2);
const caps = JSON.parse(run(cc, ['--capabilities']).stdout);
assert.deepEqual(caps.backends.map(b => b.id), ['zcp3']);
assert.equal(caps.backends[0].default, true);
assert.deepEqual(caps.protocols.zbinKinds, ['executable', 'shared', 'driver', 'object', 'archive']);
assert.ok(!caps.diagnostics.codes.includes('BACKEND002'));
const catalog = JSON.parse(run(cc, ['--print-options']).stdout).options;
const accepted = new Set(catalog.flatMap(o => [o.name, ...o.aliases]));
assert.ok(accepted.has('--freestanding'));
assert.deepEqual(catalog.find(o => o.name === '--backend').choices, ['auto', 'zcp3']);

write('main.obr', 'deRfun main(): long { return 42L; }');
compile(cc, 'main.obr', 'main.zlo', ['-c', '-debug']);
compile(cc, 'main.obr', 'driver.zo', ['-driver']);
run(ar, ['r', 'ok.zla', 'main.zlo', '--debug']);
run(ld, ['main.zlo', '-debug', '-o', 'ok.zo']);
execute('ok.zo', 42);

let rejected = 0;
function reject(tool, args, status, pattern) {
  const result = run(tool, args, status);
  assert.match(result.stderr, pattern, args.join(' '));
  for (const name of ['bad', 'bad.debug', 'bad.obrmeta']) assert.ok(!fs.existsSync(file(name)), args.join(' '));
  rejected++;
}
for (const option of ['--bit-address-memory', '-legacy', '--legacy', '-slot', '--slot', '-pie', '--pie', '-flat', '--flat',
  '-zap', '--zap', '-S', '--source-object', '-const-base', '--const-base', '-static-base', '--static-base',
  '--guest-panic', '-guest-panic', '--object', '--object-link']) {
  assert.ok(!accepted.has(option));
  const extra = /slot|base/.test(option) ? [option, '0'] : [option];
  reject(cc, ['main.obr', '-c', '-debug', ...extra, '--diagnostic-format=json', '-o', 'bad'], 2, /CLI001/);
  reject(ld, ['main.zlo', '-debug', ...extra, '-o', 'bad'], 1, /未知选项/);
  reject(ar, ['r', 'bad', 'main.zlo', '--debug', ...extra], 1, /未知选项/);
}
for (const arg of [['--backend=legacy'], ['--backend', 'legacy']]) {
  reject(cc, ['main.obr', ...arg, '--diagnostic-format=json', '-o', 'bad'], 2, /CLI003/);
}
for (const magic of ['ZPB1', 'ZNB1', 'ZLO1', 'ZLA1', 'ZZAP']) {
  // Same size and suffix as valid input, so a rejection cannot be explained by truncation.
  const data = bytes('main.zlo');
  data.write(magic, 0, 'ascii');
  write('foreign.zlo', data);
  reject(ld, ['main.zlo', 'foreign.zlo', '-o', 'bad'], 1, /ZBIN/);
  reject(ar, ['r', 'bad', 'main.zlo', 'foreign.zlo'], 1, /ZBIN/);
  reject(ar, ['t', 'foreign.zlo'], 1, /ZBIN/);
  reject(zbin, ['debug', 'foreign.zlo', '--text'], 1, /ZBIN|magic/i);
}
reject(ld, ['driver.zo', '-o', 'bad'], 1, /kind=3/);
reject(ar, ['r', 'bad', 'ok.zla'], 1, /kind=5/);
write('raw.zcp3', 'place r1, 20\n');
reject(zcp3, ['asm', 'raw.zcp3', '-o', 'bad'], 1, /UnknownOpcode/);
write('bad.obr', 'deRfun main(): int {\n  __zap__ {\n    place r1, 20\n  }\n  return 0;\n}');
reject(cc, ['bad.obr', '-o', 'bad'], 1, /bad.obr:3: main: .*UnknownOpcode/);
write('removed.obr', 'import obr.sys.os;\ndeRfun main(): long { return obr::os::apBoot(1L); }');
reject(cc, ['removed.obr', '-I', path.join(source, 'lib'), '--freestanding', '-o', 'bad'], 1, /apBoot/);
console.log(`single-backend: ${rejected} rejected inputs and option combinations`);

// Use the public declarations, including the supervisor GPU queue added with
// the loader handoff. No kernel implementation is needed to inspect lowering.
write('system.obr', `import obr.sys.os;
deRfun main(): long {
  obr::os::gate();
  if (obr::os::install(7L, 8192L, 17L) != -8L) return 1L;
  if (obr::os::attach(7L, 8192L, 17L, 4096L, 9L) != -22L) return 2L;
  if (obr::os::gpuQueue(3L, 42L, 4294967304L, 257L) != -13L) return 3L;
  if (obr::os::taskTransfer(7L, 1L, 8192L, 4294967304L, 41L) != 41L) return 4L;
  if (obr::os::taskBranch(7L, 2L, 4096L, 65536L, 13L) != 0L) return 5L;
  if (obr::os::dropContext(2L) != -9L) return 6L;
  if (obr::os::moduleCommit(7L, 8192L, 17L, 4096L, 9L) != 63L) return 7L;
  return obr::os::moduleSymbol(7L, 63L, 4096L, 9L);
}`);
write('byte-copy.obr', `import memory;
deRfun main(): long {
  long src = 67305985L;
  long dst = 0L;
  long p = (long)&dst;
  if (memory::move(p + 1L, (long)&src + 1L, 3L) != 3L) return 1L;
  if (memory::moveBytes(p + 2L, p + 1L, 3L) != 3L) return 2L;
  return dst;
}`);
for (const flag of ['--zcp3-opt', '--no-zcp3-opt']) {
  compile(cc, 'byte-copy.obr', 'byte-copy.zo', ['--freestanding', flag]);
  execute('byte-copy.zo', 0x0403020200n);
  const calls = [];
  const platform = { platformCall(group, operation, args, core, address) {
    assert.equal(group, 1n);
    calls.push([operation, ...args]);
    if (operation === 8n) assert.equal(address, 0n);
    return [0n, -8n, -22n, -13n, 41n, 0n, -9n, 63n, 4294967312n][calls.length - 1];
  } };
  compile(cc, 'system.obr', 'system.zo', ['--freestanding', flag]);
  execute('system.zo', 4294967312n, { runtime: { platform }, options: { supervisor: true } });
  assert.deepEqual(calls, [[8n], [37n, 7n, 8192n, 17n], [42n, 7n, 8192n, 17n, 4096n, 9n], [50n, 3n, 42n, 4294967304n, 257n],
    [51n, 7n, 1n, 8192n, 4294967304n, 41n], [52n, 7n, 2n, 4096n, 65536n, 13n], [53n, 2n],
    [54n, 7n, 8192n, 17n, 4096n, 9n], [55n, 7n, 63n, 4096n, 9n]]);
  for (const [name, code] of [
    ['defer-order', 0], ['dtor-sweep', 0], ['zapcall', 70], ['compound-location', 0],
    ['ptr', 70], ['struct-cast', 17], ['atomic-signature', 0], ['volatile-poll', 0], ['fence-order', 0],
    ['memory-span', 0], ['span-basic', 0], ['out-span', 0], ['packed-wire', 0], ['span-oct', 0],
  ]) {
    compile(cc, path.join(source, 'examples', `${name}.obr`), name, [flag]);
    execute(name, code);
  }
}
compile(cc, path.join(source, 'examples/program.obr'), 'program', [path.join(source, 'examples/math-impl.obr')]);
execute('program', 7);
console.log('single-backend: supervisor OS 37/42/50..55, cleanup, assembly and compound assignment passed');
