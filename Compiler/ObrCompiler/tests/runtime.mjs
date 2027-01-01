import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bytes, compile, execute, file, kind, repo, run, source, write } from './host.mjs';

const [suite, cc, ld, ar, constants, inspect, asm] = process.argv.slice(2);
const test = name => path.join(source, 'tests', `${name}.obr`);
const example = name => path.join(source, 'examples', `${name}.obr`);
function reject(tool, args, pattern, status = 1) {
  const result = run(tool, args, status);
  assert.match(result.stderr, pattern);
  const output = args.includes('-o') ? args[args.indexOf('-o') + 1] : args[0] === 'r' ? args[1] : null;
  if (output) for (const suffix of ['', '.debug', '.obrmeta']) assert.ok(!fs.existsSync(file(output + suffix)));
  return result;
}

function registry() {
  const read = name => JSON.parse(bytes(path.join(repo, 'Documents/Protocol', name)));
  const { registryVersion, protocols, tombstones } = read('protocols.json');
  const { formats } = read('Software/formats.json');
  const counts = [registryVersion, protocols.length, tombstones.length, formats.length];
  const [header, ...rows] = run(constants, []).stdout.trim().split(/\r?\n/);
  assert.deepEqual(header.split(' ').map(Number), counts);
  const generated = bytes(path.join(source, 'lib/obr/protocol/generated.mr')).toString();
  const vectors = JSON.parse(JSON.parse(generated.match(/ProtocolVectorsJson = (.*);/)[1]));
  assert.deepEqual(rows.map(row => row.split(' ')[0]), protocols.map(p => p.id));
  assert.deepEqual(rows, vectors.config.map(v => `${v.protocol} ${v.expectedCacheKey}`));
  const cap = JSON.parse(run(cc, ['--capabilities']).stdout);
  assert.equal(cap.protocols.protocolCount, protocols.length);
  assert.equal(cap.protocols.formatCount, formats.length);
  write('registry.obr', `${bytes(test('protocol-constants'))}\ndeRfun main(): int { return checkRegistry(${counts.map(n => n + 'L').join(', ')}); }\n`);
  compile(cc, 'registry.obr', 'registry.zo');
  execute('registry.zo', 0);
}

function language() {
  compile(cc, example('arith'), 'arith.zo');
  execute('arith.zo', 70);
  for (const fixture of ['zcp3-w43-lang', 'zcp3-w44-fmod', 'closures', 'map-for-in', 'set-for-in', 'update-lvalue', 'zcp3-fn-aggregate']) {
    for (const optimization of ['--zcp3-opt', '--no-zcp3-opt']) {
      const out = fixture + optimization + '.zo';
      compile(cc, test(fixture), out, [optimization]);
      execute(out, 0);
    }
  }
}

function objects() {
  write('calc.mr', 'deRfun addPair(long a, long b): long;');
  write('calc.obr', 'export deRfun addPair(long a, long b): long { return a + b; }');
  write('entry.obr', 'import calc;\ndeRfun main(): int { return (int)addPair(19L, 23L); }');
  for (const unit of ['calc', 'entry']) {
    const data = compile(cc, unit + '.obr', unit + '.zlo', ['-c', '-debug']);
    for (const marker of ['deRfun', file('.'), file('.').replaceAll('\\', '/')]) assert.ok(!data.includes(marker));
    fs.unlinkSync(file(unit + '.obr'));
  }
  fs.unlinkSync(file('calc.mr'));
  reject(ld, ['entry.zlo', '-o', 'unresolved'], /未解析强符号: addPair/);
  reject(ld, ['entry.zlo', 'calc.zlo', 'calc.zlo', '-o', 'duplicate'], /重复强定义: addPair/);
  reject(ld, ['entry.zlo', 'calc.zlo', '--stack', '23', '-o', 'bad-stack'], /stack/);
  run(ld, ['entry.zlo', 'calc.zlo', '-debug', '-o', 'app']);
  run(ld, ['entry.zlo', 'calc.zlo', '-o', 'plain']);
  assert.deepEqual(bytes('app'), bytes('plain'));
  for (const name of ['entry.obr', 'calc.obr']) assert.ok(bytes('app.debug').includes(name));
  run(inspect, ['debug', 'app', '--text']);
  const installed = execute('app', 42);
  assert.equal(installed.main.image.imports.length, 0);
  assert.ok(installed.main.exportAddresses.has('addPair'));
  assert.ok(installed.relocationPatches > 0);
  reject(ld, ['app', '-o', 'wrong-kind'], /kind=1/);
  reject(ar, ['r', 'wrong.zla', 'app'], /kind=1/);
  write('truncated.zlo', bytes('entry.zlo').subarray(0, 24));
  reject(ld, ['truncated.zlo', '-o', 'truncated-output'], /ZBIN/);
  reject(ar, ['r', 'truncated.zla', 'truncated.zlo'], /ZBIN/);
}

function archives() {
  // The root needs middle, which needs leaf earlier in the archive. Unused
  // exports must stay out of the image even after the second resolution pass.
  write('leaf.mr', 'deRfun leaf(): long;');
  write('middle.mr', 'deRfun middle(): long;');
  write('leaf.obr', 'export deRfun leaf(): long { return 19L; }');
  write('middle.obr', 'import leaf;\nexport deRfun middle(): long { return leaf() + 23L; }');
  write('unused.obr', 'export deRfun neverLinked(): long { return 5L; }');
  write('root.obr', 'import middle;\ndeRfun main(): long { return middle(); }');
  const members = ['leaf.zlo', 'middle.zlo', 'unused.zlo'];
  for (const name of [...members, 'root.zlo']) compile(cc, name.replace('.zlo', '.obr'), name, ['-c', '-debug']);
  run(ar, ['r', 'lib.zla', ...members, '--debug', '--sort', 'name']);
  run(ar, ['r', 'second.zla', ...members.toReversed(), '--debug', '--sort', 'name']);
  assert.deepEqual(kind('lib.zla', 5), bytes('second.zla'));
  assert.deepEqual(bytes('lib.zla.debug'), bytes('second.zla.debug'));
  assert.ok(!bytes('lib.zla').includes(file('.')));
  assert.deepEqual(run(ar, ['t', 'lib.zla']).stdout.trim().split(/\r?\n/), members.map(m => `${m} ${bytes(m).length}`));
  reject(ld, ['lib.zla', '-o', 'no-root'], /kind=4/);
  reject(ar, ['r', 'duplicate.zla', members[0], members[0]], /leaf.zlo/);
  run(ld, ['root.zlo', 'lib.zla', '-debug', '-o', 'app']);
  const installed = execute('app', 42);
  assert.deepEqual([...installed.main.exportAddresses.keys()].sort(), ['leaf', 'main', 'middle']);
  for (const name of ['root.obr', 'leaf.obr', 'middle.obr']) assert.ok(bytes('app.debug').includes(name));
  assert.ok(!bytes('app.debug').includes('unused.obr'));
  write('lib.zla.debug', bytes('lib.zla.debug').subarray(0, 12));
  reject(ld, ['root.zlo', 'lib.zla', '-debug', '-o', 'bad-debug'], /debug|sidecar/);
}

function dynamic() {
  // Match a scoped forward declaration to a fully qualified implementation
  // before #DYN synthesizes an import. The same short name in another scope
  // must remain a separate overload.
  write('coords.mr', `namespace geo { struct Point { long x; } deRfun read(Point* p): long; }
namespace other { struct Point { long y; } }`);
  write('coords.manifest', 'module coords\nimpl coords.obr\n');
  write('coords.obr', `import coords;
deRfun geo::read(geo::Point* p): long { return p.x; }
deRfun geo::read(other::Point* p): long { return p.y + 1L; }
deRfun verify(geo::Point* a, other::Point* b): long { return geo::read(a) + geo::read(b); }`);
  write('scoped.obr', `#VERSION 2
#DYN
import coords;
deRfun main(): long { geo::Point a; a.x = 91L; return geo::read(&a); }`);
  compile(cc, 'scoped.obr', 'scoped');
  assert.equal(execute('scoped', 91).main.image.imports.length, 0);
  write('duplicate.obr', `namespace geo { struct Point { long x; }
    deRfun read(Point* p): long { return p.x; }
    deRfun read(geo::Point* p): long { return p.x; }
  }
  deRfun main(): long { return 0L; }`);
  reject(cc, ['duplicate.obr', '-o', 'ambiguous'], /函数重复 geo::read/);
  write('counter.mr', 'deRfun nextCount(): long;');
  write('counter.obr', 'export deRfun nextCount(): long { static long n = 0L; n += 1L; return n; }');
  write('user.obr', `#VERSION 2
#DYN
import counter;
const string TITLE = "ok";
deRfun main(): int {
  if (length(TITLE) != 2 || TITLE[0] != 'o') return 1;
  if (nextCount() != 1L) return 2;
  if (nextCount() != 2L) return 3;
  return 0;
}`);
  for (const name of ['counter', 'user']) compile(cc, `${name}.obr`, `${name}.zlo`, ['-c']);
  run(ld, ['counter.zlo', '-shared', '-o', 'counter.zdll']);
  const lib = kind('counter.zdll', 2);
  assert.ok(bytes('counter.zdll.obrmeta').includes('counter'));
  reject(ld, ['user.zlo', '--dynamic-module', 'other', '-o', 'denied'], /nextCount.*counter/);
  run(ld, ['user.zlo', '--dynamic-module', 'counter', '-o', 'dynamic']);
  run(ld, ['user.zlo', '--dynamic', '-o', 'all']);
  assert.deepEqual(bytes('dynamic'), bytes('all'));
  assert.throws(() => execute('dynamic', 0), /counter|nextCount/);
  const image = execute('dynamic', 0, { options: { libraries: [{ name: 'counter', bytes: lib }] } });
  assert.deepEqual([...image.moduleOrder], ['counter']);
  assert.deepEqual(image.main.image.imports.map(i => i.name), ['nextCount']);
}

function loop() {
  for (const flag of ['--zcp3-opt', '--no-zcp3-opt']) {
    compile(cc, test('loop-counter'), 'loop.zo', [flag]);
    const writes = [];
    let backEdges = 0;
    execute('loop.zo', 0, {
      runtime: { extraMappings: [{ kind: 'bridge', start: 600000000n, length: 24n, readable: true, writable: true,
        read: () => 0n, write: (offset, value, width) => writes.push([Number(offset), Number(value), width]) }] },
      hooks: { onStep: ({ pc, nextPc }) => { if (nextPc < pc) backEdges++; } },
    });
    assert.ok(backEdges >= 3);
    assert.deepEqual(writes, [[0, 1, 8], [0, 1, 8], [0, 2, 8], [0, 2, 8], [0, 2, 8], [8, 2, 8], [16, 1, 8]]);
  }
}

function exceptions() {
  for (const fixture of ['zcp3-w30', 'zcp3-w35', 'zcp3-w40']) {
    for (const flag of ['--zcp3-opt', '--no-zcp3-opt']) {
      compile(cc, test(fixture), fixture, [flag]);
      execute(fixture, 0);
    }
  }
}

function supervisorMapRange() {
  const base = 0x123456000n;
  const expected = [[7n, 2n, 0n, 8192n, 3n], [7n, 3n, base, 4096n, 1n],
    [7n, 4n, base, 8192n, 0n], [7n, 2n, base + 1n, 123n, 4n]];
  for (const flag of ['--zcp3-opt', '--no-zcp3-opt']) {
    compile(cc, test('map-range'), 'map', ['--freestanding', flag]);
    const calls = [];
    function platformCall(group, operation, args, core, address) {
      assert.equal(group, 1n);
      assert.equal(operation, 49n);
      assert.equal(address % 16n, 0n);
      calls.push([...args]);
      return [base, 0n, 0n, -22n][calls.length - 1];
    }
    execute('map', -22, { runtime: { platform: { platformCall } }, options: { supervisor: true, registers: [0n, -1n] } });
    assert.deepEqual(calls, expected);
  }
  write('bad-map.obr', 'import obr.sys.os;\ndeRfun main(): long { return obr::os::mapRange(1L, 2L, 0L, 4096L); }');
  reject(cc, ['bad-map.obr', '-I', path.join(source, 'lib'), '--freestanding', '-o', 'bad-map'], /mapRange/);
}

function unicodePaths() {
  // Include characters outside the Windows ANSI code pages, and a space.
  const dir = file('中文 目录🚀');
  const include = path.join(dir, '头文件');
  fs.mkdirSync(path.join(include, 'pkg'), { recursive: true });
  const src = path.join(dir, '入口🪐.obr');
  const target = path.join(dir, '结果');
  const header = path.join(include, 'pkg', 'math.mr');
  write(header, 'deRfun answer(): long;');
  write(path.join(include, 'pkg/math.manifest'), 'module pkg.math\nimpl 实现.obr\n');
  const implementation = path.join(include, 'pkg/实现.obr');
  write(implementation, 'export deRfun answer(): long { return 31L; }');
  write(src, 'import pkg.*;\ndeRfun main(): long { return answer(); }');
  const includeFlags = ['-I', include, '--include=' + include + path.sep + '.'];
  compile(cc, src, target, [...includeFlags, '-debug', '--progress=plain', '--log-file', target + '.日志']);
  assert.ok(bytes(target + '.日志').length > 0);
  execute(target, 31);
  const debug = bytes(target + '.debug').toString('utf8');
  const { entries } = JSON.parse(debug.slice(debug.indexOf('\n') + 1));
  // Windows presets put TEMP under Compiler/ObrCompiler/build. Debug sites
  // there use repository-relative paths; external files use a basename.
  const mainSites = entries.filter(entry => entry.function === 'main' && entry.line === 2);
  assert.ok(mainSites.length > 0, 'missing source location for main');
  const normalized = src.split(path.sep).join('/');
  const debugFile = mainSites[0].file;
  assert.equal(path.posix.basename(debugFile), '入口🪐.obr');
  assert.ok(debugFile === path.basename(src) ||
    (/^(Compiler|Toolchain|ZerOS-PRO|Driver|Documents)\//.test(debugFile) && normalized.endsWith('/' + debugFile)),
    `unexpected source path ${debugFile} for ${normalized}`);
  assert.ok(mainSites.every(entry => entry.file === debugFile));
  write(target + '.tsv', entries.map(e => `${e.line}\t${e.file}\t${e.function}\n`).join(''));
  assert.ok(run(inspect, ['debug', target, '--sites', target + '.tsv', '--text']).stdout.includes(`file=${debugFile} function=main`));
  const object = path.join(dir, '成员.zlo');
  compile(cc, implementation, object, ['-c', '-debug']);
  compile(cc, src, target + '.zlo', ['-c', '-debug', ...includeFlags]);
  run(ar, ['r', target + '.zla', object, '--debug']);
  assert.match(run(ar, ['t', target + '.zla']).stdout, /^成员\.zlo \d+/);
  run(ld, [target + '.zlo', target + '.zla', '-debug', '-o', target + '.zo']);
  execute(target + '.zo', 31);
  assert.ok(bytes(target + '.zo.debug').includes('实现.obr'));
  compile(cc, implementation, target + '.zdll', ['-shared', '--module-name', 'pkg.math']);
  assert.ok(bytes(target + '.zdll.obrmeta').includes('pkg.math'));
  write(target + '.zcp3', 'halt\n');
  run(asm, ['asm', target + '.zcp3', '-o', target + '.bin']);
  assert.match(run(asm, ['disasm', target + '.bin']).stdout, /halt/);
  const invalid = path.join(dir, '错误.obr');
  write(invalid, 'deRfun main(): int { return missingValue; }');
  const result = reject(cc, [invalid, '--diagnostic-format=json', '-o', target + '.failed'], /missingValue/);
  assert.equal(JSON.parse(result.stderr).diagnostics[0].file, invalid);
}

function diagnostics() {
  const json = '--diagnostic-format=json';
  write('missing.obr', 'deRfun main(): int {\n  return unknownName;\n}\n');
  const failed = reject(cc, ['missing.obr', json, '-o', 'invalid'], /unknownName/);
  assert.equal(failed.stdout, '');
  const report = JSON.parse(failed.stderr);
  assert.equal(report.schema, 'obr-diagnostics');
  assert.equal(report.backend, 'zcp3');
  const error = report.diagnostics[0];
  assert.equal(error.line, 2);
  assert.equal(error.file, 'missing.obr');
  assert.match(error.code, /^SEMA/);
  assert.ok(run(cc, ['--explain', error.code]).stdout.includes(error.code));
  reject(cc, ['--unknown-switch', json], /CLI001/, 2);
  reject(cc, ['--lint', 'missing.obr', '-o', 'forbidden', json], /CLI004/, 2);
  reject(cc, ['--lint', 'missing.obr', '--no-block-lower', json], /CLI004/, 2);
  const atomic = addr => `import obr.sys.atomic;\ndeRfun main(): long {
    return obr::atomic::fetchAdd((volatile long*)${addr}L, 11L, obr::atomic::MemoryOrder::SeqCst);
  }`;
  write('aligned.obr', atomic(600000008));
  compile(cc, 'aligned.obr', 'aligned');
  const ram = Buffer.alloc(16);
  execute('aligned', 0, { runtime: { extraMappings: [{ start: 600000000n, memory: ram, readable: true, writable: true, executable: false }] } });
  assert.equal(ram.readBigUInt64LE(8), 11n);
  write('unaligned.obr', atomic(600000009));
  reject(cc, ['unaligned.obr', '-I', path.join(source, 'lib'), '-o', 'unaligned'], /原子地址必须 64 位对齐/);
  write('lint.obr', 'deRfun main(): int { long unused = 0L; return 0; }');
  for (const warn of [false, true]) {
    const result = run(cc, ['--lint', 'lint.obr', json, ...(warn ? ['--deny-warnings'] : [])], Number(warn));
    assert.match(JSON.parse(result.stderr).diagnostics[0].code, /^LINT/);
  }
}

const suites = { 'protocol-constants-obr': registry, 'obrc-smoke': language, 'zlo-smoke': objects,
  'zla-smoke': archives, 'zlo-object-smoke': dynamic, 'loop-counter-smoke': loop,
  'exception-smoke': exceptions, 'diagnostics-smoke': diagnostics, 'unicode-paths': unicodePaths,
  'supervisor-map-range': supervisorMapRange };
suites[suite]();
console.log(`${suite}: passed`);
