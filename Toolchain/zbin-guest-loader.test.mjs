/** Run the guest validator, graph, stage, cache and window allocator under ZCP3. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { kernelSources, resolveObrc } from './Build/Plan.mjs';
import { coreSource, instructions } from './zcp3-migration-fixture.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'zbin-guest-loader-'));
const exec = path.join(repo, 'ZerOS-PRO/Kernel/Exec');
const source = name => path.join(exec, `${name}.obr`);
const systemLoader = path.join(repo, 'ZerOS-PRO/System/Loader/loader.obr');
const includes = kernelSources(repo, { root: work }).includes;
function compile(inputs, output, flags = []) {
  const result = spawnSync(resolveObrc(repo), [...inputs, '--freestanding', ...flags,
    ...[work, path.dirname(systemLoader), ...includes].flatMap(dir => ['-I', dir]), '-o', output], { cwd: work, encoding: 'utf8', timeout: 120000 });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
}

function words(...values) {
  const b = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), i * 8));
  return b;
}
function image(kind, exported, imported, { alignment = 16, dataBytes = 0, second, code = words(1, 0, 40, 0) } = {}) {
  const sections = [[1, code]];
  if (dataBytes) sections.push([3, words(0)]);
  if (exported || imported) {
    const strings = [], symbols = [];
    function str(name) {
      const at = Buffer.concat(strings).length;
      strings.push(words(name.length), Buffer.from(name));
      return at;
    }
    if (exported) symbols.push(words(str(exported), 0, 0, 32, 1, 0));
    if (imported) for (const name of imported.slice(1)) symbols.push(words(str(name), 0, 0, 0, 2, str(imported[0]) + 1));
    if (second) symbols.push(words(str(second[1]), 0, 0, 0, 2, str(second[0]) + 1));
    sections.push([4, Buffer.concat(strings)], [5, Buffer.concat(symbols)]);
    if (imported) sections.push([6, words(0, 8, symbols.length - 1, 1, 0)]);
  }
  let pos = 64 + sections.length * 48;
  const padding = Buffer.alloc((alignment - pos % alignment) % alignment);
  pos += padding.length;
  const dir = sections.map(([type, data]) => {
    const row = words(type, pos, data.length, type === 3 ? dataBytes : data.length, type === 1 ? alignment : 1, type === 1 ? 5 : type === 3 ? 3 : 1);
    pos += data.length;
    return row;
  });
  return Buffer.concat([Buffer.from([90, 66, 73, 78, 1, 0, kind, 0]),
    words(pos, 0, 64, sections.length, kind === 2 ? 0 : 4096, 0, 0), ...dir, padding, ...sections.map(s => s[1])]);
}
function altered(input, at, value) {
  const out = Buffer.from(input);
  if (typeof value === 'string') out.write(value, at); else out.writeBigUInt64LE(BigInt(value), at);
  return out;
}
try {
  fs.writeFileSync(path.join(work, 'nameless.obr'), '#VERSION 2\nimport obr.sys.os;\ndeRfun main(): int { return (int)obr::os::attach(3L, 8L, 64L); }\n');
  assert.throws(() => compile(['nameless.obr'], 'nameless.zbin'), /obr::os::attach/);
  for (const input of [source('loader'), source('dynbind'), source('imagecheck'), systemLoader]) {
    compile([input], `${path.basename(path.dirname(input))}-${path.basename(input)}.zlo`, ['-c']);
  }
  // Only replace NAS imports, so the compiler does not link the hardware NAS driver.
  fs.writeFileSync(path.join(work, 'loader_test_nas.mr'), fs.readFileSync(path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/nas.mr')));
  fs.writeFileSync(path.join(work, 'probe-loader.obr'), fs.readFileSync(source('loader'), 'utf8').replace('import obr.sys.nas;', 'import loader_test_nas;'));
  const slice = (file, first, last) => {
    const text = fs.readFileSync(path.join(exec, '..', file), 'utf8');
    const from = text.indexOf(`deRfun ${first}(`), to = text.indexOf(`deRfun ${last}(`, from);
    assert.ok(from >= 0 && to > from);
    return text.slice(from, text.lastIndexOf('\n', to));
  };
  fs.writeFileSync(path.join(work, 'wire.obr'), ['import kabi; import proc; import vfs; import entry; import memory; import machine; import obr.text.text;',
    slice('Sys/kabi.obr', 'kabiCopy', 'kabiWriting'), slice('Sys/kabi.obr', 'kabiStatus', 'kabiDeviceStatus'),
    slice('Sys/kabi.obr', 'kabiPath', 'kabiChdir'), slice('Proc/entry.obr', 'entryRange', 'entryPlan')].join('\n'));
  compile([path.join(repo, 'Toolchain/fixtures/zbin-guest-loader.obr'), 'probe-loader.obr', 'wire.obr',
    path.join(exec, '../Mm/charge.obr'), path.join(exec, '../Mm/pages.obr'),
    path.join(exec, '../Sys/kabimodule.obr'), source('imagecheck'), source('dynbind'), systemLoader], 'probe.zbin');
  const program = fs.readFileSync(path.join(work, 'probe.zbin'));
  const { outputFiles } = await build({ stdin: {
    contents: `${coreSource}\nexport { ZerOS } from './ZerOS-PRO/Hardware/Cpu/Native/ZbinRuntime';`, resolveDir: repo,
  }, bundle: true, write: false, format: 'esm', platform: 'node' });
  const { Cpu, ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
  const { ZbinRuntime, appendModule, moduleSymbol, inheritModules } = ZerOS.Hardware.Cpu;
  const layout = fs.readFileSync(path.join(repo, 'ZerOS-PRO/Kernel/Mm/machine.mr'), 'utf8');
  const layoutValue = name => BigInt(layout.match(new RegExp(`Machine${name} = (\\d+)L`))[1]);
  const quantum = layoutValue('TaskWindowQuantumBytes');
  const imageOffset = layoutValue('TaskImageOffsetBytes');
  const start = layoutValue('ImageStageOriginBytes') - 1048576n;
  const at = b => { assert.ok(b >= 0n && b <= BigInt(Number.MAX_SAFE_INTEGER)); return Number(b); };
  const cache = at(layoutValue('LoaderCacheOriginBytes') - start);
  const pool = at(layoutValue('TaskPoolUsableOriginBytes') - start);
  const ram = Buffer.alloc(pool + Number(quantum));
  const bridge = { kind: 'bridge', start, length: BigInt(ram.length), readable: true, writable: true,
    read: (b, w) => w > 6 ? BigInt.asUintN(w * 8, ram.readBigUInt64LE(at(b))) : BigInt(ram.readUIntLE(at(b), w)),
    write(b, v, w) {
      const u = BigInt.asUintN(w * 8, v);
      if (w === 8) ram.writeBigUInt64LE(u, at(b));
      else if (w === 7) words(u).copy(ram, at(b), 0, w);
      else ram.writeUIntLE(Number(u), at(b), w);
    },
    readBytes: (b, n) => ram.subarray(at(b), at(b) + Number(n)),
    writeBytes: (b, data) => ram.set(data, at(b)),
    fillBytes: (b, n, v) => ram.fill(v, at(b), at(b) + Number(n)),
    moveBytes(from, to, n) { ram.copyWithin(at(to), at(from), at(from) + Number(n)); return true; },
  };
  const main = image(1, null, ['A', 'foo']);
  const a = image(2, 'foo', ['B', 'bar']);
  const b = image(2, 'bar');
  const driver = image(3);
  let cases = 0;
  const stamp = 1760000000123456789n;
  // A user-mode read stays pending while modules are installed. Its eight
  // result bytes supply the branch target for the newly mapped export.
  const waiting = image(1, null, null, { dataBytes: 4096, code: instructions(Cpu,
    ['svc', 0, 1], ['load', 0, 2, 0, 0, 8], ['jump', 0, 0]) });
  const binding = [1n, 1n, 1n, 1n];
  let reply = null;
  const requests = [];
  const live = new ZbinRuntime({ addressSpace: { start: 0x10000n, end: 0x200000n },
    platform: { svc(envelope, address, core) {
      assert.equal(address, sq);
      assert.deepEqual(Buffer.from(envelope), request);
      assert.deepEqual(Buffer.from(core.memory.readRange(input, 16n)), words(0, 8));
      requests.push([address, Buffer.from(envelope)]);
      if (reply === null) return null;
      core.memory.writeRange(output, 16n, words(8, reply));
      core.memory.writeRange(cq, 64n, words(...binding, 0, 16, 0, 0));
      return 0n;
    } } })
    .loadExecutable(waiting);
  live.core.setRegister(11, 407n);
  const dataAddress = live.plan.mappings.find(m => m.sectionType === 3).address;
  const sq = dataAddress + 16n, vectors = sq + 96n;
  const input = vectors + 32n, output = input + 16n, cq = output + 16n;
  const request = words(...binding, 7, 0, vectors, 1, vectors + 16n, 1, 0, cq);
  const wire = Buffer.concat([words(0x1234, 0), request, words(input, 16, output, 16, 0, 8), Buffer.alloc(80)]);
  live.memory.writeRange(dataAddress, BigInt(wire.length), wire);
  live.core.setRegister(1, sq);
  live.core.setRegister(2, output + 8n);
  assert.equal(live.core.runSlice(8).kind, 'service-wait');
  const heap = live.memory.anonymousRange(2n, 0n, 4096n, 3n, live.stackTop, 0x200000n, 4096n, []);
  assert.equal(heap, live.stackTop);
  live.memory.writeRange(heap, 8n, words(0x5678));
  const lease = { address: heap + 4096n, length: 4096n };
  const originalPc = live.core.pc;
  function assertPreserved() {
    assert.equal(requests.length, 1);
    assert.deepEqual(Buffer.from(live.readMemory(dataAddress, wire.length)), wire);
    assert.equal(live.core.pc, originalPc);
    assert.equal(live.core.getRegister(11), 407n);
    assert.equal(live.wordAt(dataAddress), 0x1234n);
    assert.equal(live.wordAt(heap), 0x5678n);
  }
  function run(label, files, expected, role = 1, fail = 0, warm = 0, metadata = {}) {
    cases++;
    ram.fill(0, 0, 1048576);
    ram.fill(0xa5, pool, pool + 4096);
    const initialSpan = role === 0 ? metadata.span ?? Number(quantum) : 65536;
    ram.set(words(123456, initialSpan, role), 0);
    ram.set(words(metadata.held ?? 0), 104);
    ram.set(words(warm), 56);
    ram.set(words(files.length), 64);
    const binding = role === 42 || role === 43;
    const beforeGeneration = live.memory.mappingGeneration;
    if (binding) {
      ram.set(words(metadata.driver ?? 0, metadata.expired ?? 0, metadata.deny ?? 0, metadata.swapped ?? 0), 112);
      const text = Buffer.from(metadata.text ?? (role === 42 ? '/lib/A.zdll' : 'foo'));
      const header = role === 42 ? words(metadata.length ?? text.length) : words(metadata.handle, metadata.length ?? text.length);
      const request = Buffer.concat([header, text]);
      ram.set(words(request.length, metadata.room ?? 8), 256);
      // Deliberately split the first word and the string over three vectors.
      const physical = start;
      ram.set(words(metadata.badTable ? 0 : physical + 1024n, 3), 256 + 48);
      ram.set(words(physical + 2048n, 3, physical + 2051n, request.length - 4, physical + 2048n + BigInt(request.length - 1), 1), 1024);
      ram.set(request, 2048);
    }
    if (metadata.version) ram.set(words(1, ...metadata.version), 72);
    const moduleName = i => metadata.names?.[i - 1] ?? (files.length > 3 ? `M${i}` : ['A', 'B'][i - 1]);
    let payload = pool + 4096;
    files.forEach((data, i) => {
      const name = i === 0 ? (binding ? '/lib/A.zdll' : '/bin/probe') : `/lib/${moduleName(i)}.zdll`;
      const slot = (i + 1) * 8192;
      ram.set(words(name.length), slot); ram.write(name, slot + 8);
      ram.set(words(data.length, start + BigInt(payload)), slot + 72);
      ram.set(data, payload);
      payload += data.length;
      for (let n = 0; n < 2; n++) {
        const record = [87 + i, 1, data.length, stamp, role === 4 && !i ? 0o755 : 0o644, 0, 0, 0];
        if ((metadata.index ?? 0) === i) Object.assign(record, n ? metadata.after : metadata.before);
        ram.set(words(...record), slot + 7696 + n * 64);
      }
    });
    const before = Buffer.from(ram.subarray(cache, pool));
    const target = new ZbinRuntime();
    let old = target.loadExecutable(image(1));
    let relocationFailure = false;
    const calls = [];
    const candidates = [];
    let expectedQuanta;
    const heldQuanta = Number(BigInt(metadata.held ?? 0) / quantum);
    const runtime = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n }, extraMappings: [bridge],
      platform: { platformCall(group, operation, args) {
        assert.equal(group, 1n);
        const op = Number(operation);
        assert.ok([37, 42, 54, 55].includes(op));
        assert.equal(args.length, op === 37 ? 3 : op === 55 ? 4 : 5);
        assert.equal(args[0], 3n);
        if (op === 55) {
          const addr = at(args[2] - start);
          const name = ram.toString('utf8', addr, addr + Number(args[3]));
          calls.push([55, name]);
          return moduleSymbol(live, args[1], name);
        }
        const source = at(args[1] - start);
        const data = Buffer.from(ram.subarray(source, source + Number(args[2])));
        if (op === 54) {
          const addr = at(args[3] - start);
          const name = ram.toString('utf8', addr, addr + Number(args[4]));
          calls.push([54, data, name]);
          return appendModule(live, name, data, candidates.splice(0), [lease, { address: dataAddress, length: BigInt(wire.length) }]);
        }
        if (op === 42) {
          const addr = at(args[3] - start);
          const name = ram.toString('utf8', addr, addr + Number(args[4]));
          calls.push([op, data, name]);
          candidates.push({ name, bytes: data });
        } else calls.push([op, data]);
        if (op === fail && (op === 37 || candidates.length === 2)) {
          candidates.length = 0;
          return -12n;
        }
        if (op === 37) {
          const libraries = candidates.splice(0);
          try {
            const origin = ram.readBigUInt64LE(0);
            const span = ram.readBigUInt64LE(8);
            const addressSpace = { start: origin + imageOffset, end: origin + span };
            const loaded = target.loadExecutable(data, { role: role === 3 && !warm ? 'driver' : 'exec', libraries,
              addressSpace, memoryLimitBytes: span - imageOffset });
            assert.deepEqual(loaded.moduleOrder, libraries.map(lib => lib.name));
            const last = loaded.plan.mappings.reduce((end, section) => {
              const next = section.address + section.mappedBytes;
              return next > end ? next : end;
            }, loaded.stackTop);
            const need = last - origin;
            expectedQuanta = Number((need + quantum - 1n) / quantum);
            assert.ok(need <= span, `${label}: image layout including guard and stack`);
            if (metadata.real) console.log(label, { mapped: Number(loaded.totalMappedBytes), span: Number(span), layout: Number(need), modules: libraries.length });
          } catch (e) {
            assert.match(e.message, /relocation overflow/);
            relocationFailure = true;
            return -8n;
          }
        }
        return 0n;
      } } });
    const installed = runtime.loadExecutable(program, { supervisor: true });
    const started = performance.now();
    let stop;
    for (let n = 0; n < 500; n++) { stop = installed.core.runSlice(1000000); if (stop.kind !== 'limit') break; }
    assert.equal(stop.kind, 'halt', `${label}: ${stop.fault?.message}`);
    if (metadata.real) console.log(`${label}: ${Math.round(performance.now() - started)} ms including runtime installation`);
    assert.equal(installed.core.getRegister(0), 0n, label);
    assert.ok(ram.subarray(pool, pool + 4096).every(v => v === 0xa5), `${label}: wrote outside the published entry block`);
    if (role === 98 || role === 99) {
      if (role === 98) {
        const capacity = (layoutValue('TaskPoolLimitBytes') - layoutValue('TaskPoolUsableOriginBytes')) / quantum;
        assert.equal(ram.readBigUInt64LE(24), capacity);
        console.log('simultaneous one-quantum reservations, exhaustion, fragmentation and reuse:', Number(capacity));
      }
      assert.deepEqual(calls, []);
      assert.ok(before.equals(ram.subarray(cache, pool)));
      return;
    }
    const read = i => Number(ram.readBigInt64LE(i * 8));
    assert.equal(read(3), expected, label);
    if (binding) {
      assertPreserved();
      assert.equal(candidates.length, 0);
      assert.equal(read(4), expected === 0 || expected === 11 ? 8 : 0);
      assert.equal(live.memory.mappingGeneration, beforeGeneration + (metadata.publish ? 1n : 0n));
      assert.deepEqual(calls.map(c => c[0]), metadata.ops ?? [], label);
      if (expected) assert.ok(before.equals(ram.subarray(cache, pool)), `${label}: cache changed`);
      files.forEach((_, i) => {
        const slot = (i + 1) * 1024;
        assert.equal(read(slot + 961), read(slot + 8), `${label}: module handle leaked`);
        if (!expected) assert.equal(read(slot + 960), 2);
      });
      return ram.readBigUInt64LE(40);
    }
    const order = metadata.order ?? files.slice(1).map((_, i) => i + 1).reverse();
    const sequence = [...order.map(i => [42, files[i], moduleName(i)]), [37, files[0]]];
    assert.equal(candidates.length, 0, label);
    files.forEach((_, i) => {
      const slot = (i + 1) * 1024;
      assert.equal(read(slot + 961), read(slot + 8), `${label}: close count`);
      if (!expected) assert.equal(read(slot + 960), role === 3 || role === 4 ? 2 : 0, `${label}: statfd count`);
    });
    if (warm) {
      assert.deepEqual(calls.splice(0, files.length), sequence);
      old = target.current();
      // One cache publication per file; a rejected second attempt must not touch LRU.
      if (expected !== 0) for (let i = 0; i < files.length; i++) {
        assert.equal(ram.readBigUInt64LE(cache + at(layoutValue('LoaderCacheMetaBytes')) * i + 24), BigInt(i + 1));
      }
    }
    if (expected !== 0) {
      assert.deepEqual([read(0), read(1), read(4), read(5), read(6)], [123456, initialSpan, 0, heldQuanta, 17], label);
      assert.equal(target.current(), old, label);
      if (!warm) assert.ok(before.equals(ram.subarray(cache, pool)), `${label}: cache changed`);
      if (!fail && !relocationFailure) assert.deepEqual(calls, [], label);
      if (label === 'relocation overflow') assert.ok(relocationFailure);
    } else {
      const window = role === 0 ? [123456, initialSpan, 0] : [Number(layoutValue('TaskPoolUsableOriginBytes')) + heldQuanta * Number(quantum),
        expectedQuanta * Number(quantum), heldQuanta + expectedQuanta];
      assert.deepEqual([read(0), read(1), read(5), read(4), read(6)], [...window, files[0].length, files.length - 1], label);
      if (metadata.quanta) assert.equal(expectedQuanta, metadata.quanta, label);
      assert.deepEqual(calls, sequence, label);
      files.forEach((_, i) => assert.equal(read((i + 1) * 1024 + 8), warm ? 2 : 1, `${label}: reopened file`));
      if (metadata.real) return;
      assert.equal(target.current().core.runSlice(32).kind, 'halt', label);
      if (files.length > 1) assert.ok(target.current().core.getRegister(0) > 0n, label);
    }
  }
  run('byte address, RAM tail, wrap and quantum rejection', [], 0, 99);
  run('pool capacity and reuse', [], 0, 98);
  run('recursive', [main, a, b], 0);
  run('trusted exec', [main, a, b], 0, 4);
  run('non-executable trusted main', [main, a, b], -13, 4, 0, 0, { before: { 4: 0o644 } });
  run('trusted exec wrong role', [driver], -8, 4);
  run('trusted exec changed', [main, a, b], -116, 4, 0, 0, { after: { 3: stamp + 1n } });
  run('untrusted indirect dependency', [main, a, b], -13, 4, 0, 0, { index: 2, after: { 5: 42 } });
  run('one open for repeated module', [image(1, null, ['A', 'foo', 'foo']), a, b], 0);
  run('same symbol, distinct providers', [main, image(2, 'foo', ['B', 'foo']), image(2, 'foo')], 0);
  run('system staged install', [main, a, b], 0, 0);
  function chain(n) {
    return Array.from({ length: n + 1 }, (_, i) => image(i ? 2 : 1, i ? `f${i}` : null,
      i < n ? [`M${i + 1}`, `f${i + 1}`] : null));
  }
  run('full 64-module closure', chain(64), 0);
  run('module staging limit', chain(65), -12);
  run('cache hit', [main, a, b], 0, 1, 0, 1);
  run('same size replacement', [main, a, b], -8, 1, 0, 2);
  run('cached wrong role', [main, a, b], -8, 3, 0, 1);
  run('driver', [driver], 0, 3);
  const version = [87, driver.length, stamp];
  const versioned = (name, metadata, status) => run(name, [driver], status, 3, 0, 0, { version, ...metadata });
  versioned('versioned driver', {}, 0);
  versioned('unknown object', { version: [0, driver.length, stamp] }, -22);
  versioned('replaced object', { version: [88, driver.length, stamp] }, -116);
  versioned('different expected size', { version: [87, driver.length + 1, stamp] }, -116);
  versioned('one ns difference', { version: [87, driver.length, stamp + 1n] }, -116);
  for (const [field, value, status] of [[0, 88, -116], [1, 2, -13], [2, 4, -116], [3, stamp + 1n, -116],
    [4, 0o600, -116], [4, 0o664, -13], [4, 0o646, -13], [5, 1000, -13], [6, 1, -116], [7, 5, -5]]) {
    versioned(`statfd changed ${field}:${value}`, { after: { [field]: value } }, status);
  }
  versioned('untrusted owner', { before: { 5: 1 } }, -13);
  versioned('writable driver', { before: { 4: 0o666 } }, -13);
  run('short driver read', [driver], -116, 3, 0, 0, { before: { 2: driver.length + 1 }, after: { 2: driver.length + 1 } });
  const driverGraph = [image(3, null, ['A', 'foo']), a, b];
  run('trusted driver graph', driverGraph, 0, 3);
  run('writable transitive library', driverGraph, -13, 3, 0, 0, { index: 2, after: { 4: 0o666 } });
  run('static', [image(1)], 0);
  // 4 main pages + stack + 4 A pages + 3 B pages + its DATA. The
  // unaligned pool start and a guard page leave room for 1022 mapped pages.
  const page = layoutValue('VmPageBytes');
  const first = layoutValue('TaskPoolUsableOriginBytes');
  const aligned = (first + imageOffset + page - 1n) / page * page;
  const boundary = Number(((first + quantum - aligned) / page - 13n) * page);
  assert.equal(boundary,1010 * 4096);
  run('last fitting library page', [main, a, image(2, 'bar', null, { dataBytes: boundary })], 0, 1, 0, 0, { quanta: 1 });
  run('one extra library byte', [main, a, image(2, 'bar', null, { dataBytes: boundary + 1 })], 0, 1, 0, 0, { quanta: 2 });
  run('aligned diamond', [image(1, null, ['A', 'foo'], { second: ['C', 'baz'] }), a,
    image(2, 'bar', null, { alignment: 16384, dataBytes: boundary }), image(2, 'baz', ['B', 'bar'])], 0, 1, 0, 0,
    { names: ['A', 'B', 'C'], order: [2, 1, 3], quanta: 2 });
  run('depth-first before independent sibling', [image(1, null, ['A', 'foo'], { second: ['C', 'baz'] }), a,
    image(2, 'bar', null, { alignment: 32768 }), image(2, 'baz')], 0, 1, 0, 0,
    { names: ['A', 'B', 'C'], order: [2, 1, 3], quanta: 1 });
  run('prebound too small', [main, a, b], -12, 0, 0, 0, { span: 65536 });
  const cap = (layoutValue('TaskPoolLimitBytes') - layoutValue('TaskPoolUsableOriginBytes')) / quantum;
  const lastQuantum = (cap - 1n) * quantum;
  run('last free quantum admits a fitting closure', [main, a, image(2, 'bar', null, { dataBytes: boundary })],
    0, 1, 0, 0, { held: lastQuantum, quanta: 1 });
  run('no free quantum rejects before attach', [main, a, b], -12, 1, 0, 0, { held: cap * quantum });
  const large = altered(main, 40, 8 * 1024 * 1024);
  run('large stack and two libs', [large, a, b], 0);
  run('large failure releases all quanta', [large, a, b], -12, 1, 37);
  run('insufficient pool before attach', [large, a, b], -12, 1, 0, 0, { held: lastQuantum });
  for (const magic of ['ZPB1', 'ZNB1', 'ZZAP', 'ZLO1', 'ZLA1']) run(magic, [altered(main, 0, magic)], -8);
  run('retired native executable', [Buffer.from('5a4e42310100000001000000f4', 'hex')], -8);
  run('truncated', [main.subarray(0, -1)], -8);
  run('tail', [Buffer.concat([main, Buffer.alloc(1)])], -8);
  run('wrong driver', [main], -8, 3);
  for (const kind of [2, 3, 4, 5]) run(`wrong kind ${kind}`, [image(kind, 'f')], -8);
  run('W+X', [altered(main, 104, 7)], -8);
  run('budget', [altered(main, 40, 67108864)], -7);
  run('bad relocation', [altered(main, main.length - 32, 0)], -8);
  run('relocation overflow', [altered(main, main.length - 8, 1n << 63n), a, b], -8);
  run('missing', [main, a], -2);
  run('wrong library', [main, a, driver], -8);
  run('invalid module', [image(1, null, ['../A', 'foo'])], -8);
  run('non-record STR reference', [altered(main, main.length - 48, 2)], -8);
  run('late malformed module', [main, a, altered(b, 0, 'ZPB1')], -8);
  run('cycle', [main, a, image(2, 'bar', ['A', 'foo'])], -40);
  run('missing nested export', [main, a, image(2, 'baz')], -8);
  run('missing direct export', [main, image(2, 'bar')], -8);
  run('nested relocation', [main, altered(a, a.length - 24, 4), b], -8);
  run('attach failure', [main, a, b], -12, 1, 42);
  run('install failure', [main, a, b], -12, 1, 37);
  const bind = (name, status, options = {}, files = [a, b]) => run(name, files, status, 42, 0, 0, { names: ['B'], ...options });
  const symbol = (handle, text, status, options = {}) => run(`symbol ${text}`, [], status, 43, 0, 0, { handle, text, ...options });
  bind('small output before gather', 11, { room: 7, badTable: true });
  symbol(1, 'foo', 11, { room: 0, badTable: true });
  bind('driver denied', 3, { driver: 1, badTable: true });
  bind('expired', 13, { expired: 1, badTable: true });
  bind('bad text length', 1, { length: 1 });
  bind('illegal basename', 1, { text: '/lib/../bad-name.zdll' });
  bind('denied owner', 31, { deny: 65 });
  bind('denied dependency', 31, { deny: 66 });
  bind('path changed after open', 9, { swapped: 1 });
  bind('dependency changed', 9, { index: 1, after: { 3: stamp + 1n } });
  bind('not shared', 32, {}, [main]);
  bind('missing dependency', 10, {}, [a]);
  bind('module relocation overflow', 32, { ops: [42, 54] }, [altered(a, a.length - 8, 1n << 63n), b]);
  const handle = bind('append graph', 0, { ops: [42, 54], publish: true });
  assert.ok(handle > 0n);
  assert.equal(bind('duplicate module', 0, { ops: [42, 54] }), handle);
  const address = symbol(handle, 'foo', 0, { ops: [55] });
  assert.equal(address, live.exportAddress('A', 'foo'));
  assert.ok(address >= lease.address + lease.length);
  assert.equal(live.wordAt(address + 8n), live.exportAddress('B', 'bar'));
  symbol(handle, 'bar', 10, { ops: [55] });
  symbol(handle + 100n, 'foo', 9, { ops: [55] });
  symbol(handle, 'f\0o', 1);
  const foreign = new ZbinRuntime().loadExecutable(image(1));
  assert.equal(moduleSymbol(foreign, handle, 'foo'), -116n);
  const restricted = new ZbinRuntime().loadExecutable(driver, { role: 'driver' });
  assert.equal(appendModule(restricted, 'B', b, []), -13n);
  assert.equal(moduleSymbol(restricted, handle, 'foo'), -13n);
  const full = new ZbinRuntime({ memoryLimitBytes: 8192n }).loadExecutable(image(1));
  assert.equal(appendModule(full, 'B', b, []), -12n);
  assert.equal(full.memory.mappingGeneration, 0n);
  const preloaded = new ZbinRuntime().loadExecutable(main, { libraries: [{ name: 'A', bytes: a }, { name: 'B', bytes: b }] });
  const priorGeneration = preloaded.memory.mappingGeneration;
  const preloadedHandle = appendModule(preloaded, 'A', a, []);
  assert.equal(moduleSymbol(preloaded, preloadedHandle, 'foo'), preloaded.exportAddress('A', 'foo'));
  assert.equal(preloaded.memory.mappingGeneration, priorGeneration);
  const next = appendModule(live, 'C', image(2, 'baz', ['B', 'bar'], { dataBytes: 4096 }), [], [lease]);
  assert.ok(next > 0n);
  assert.equal(live.wordAt(moduleSymbol(live, next, 'baz') + 8n), live.exportAddress('B', 'bar'));
  const writable = live.modules.find(m => m.moduleName === 'C').mappings.find(m => m.sectionType === 3).address;
  live.memory.writeRange(writable, 8n, words(0x7654));
  const child = { ...live, memory: live.memory.forkMemory() };
  inheritModules(live, child);
  assert.equal(moduleSymbol(child, next, 'baz'), moduleSymbol(live, next, 'baz'));
  const childOnly = appendModule(child, 'D', image(2, 'child', ['C', 'baz']), [], [lease]);
  assert.ok(childOnly > 0n);
  assert.equal(moduleSymbol(live, childOnly, 'child'), -116n);
  child.memory.writeRange(writable, 8n, words(99));
  assert.equal(live.wordAt(writable), 0x7654n);
  const generation = live.memory.mappingGeneration;
  const ranges = live.memory.describeMappings();
  for (const [name, bytes, deps, code] of [
    ['D', image(2, 'bad', ['E', 'x']), [], -8n],
    ['D', image(2, 'bad', ['C', 'missing']), [], -8n],
    ['D', image(2, 'bad', ['E', 'x']), [{ name: 'E', bytes: image(2, 'x', ['D', 'bad']) }], -40n],
    ['D', image(2, 'bad'), [{ name: 'unused', bytes: b }], -8n],
    ['D', image(2, 'bad', null, { dataBytes: 4194304 }), [], -12n],
    ['D', altered(b, 104, 7), [], -8n], ['D', driver, [], -8n], ['D', main, [], -8n],
    ['../D', b, [], -22n], ['D', b.subarray(0, -1), [], -8n],
  ]) {
    assert.equal(appendModule(live, name, bytes, deps, [lease]), code);
    assert.equal(live.memory.mappingGeneration, generation);
    assert.deepEqual(live.memory.describeMappings(), ranges);
    assert.equal(live.wordAt(writable), 0x7654n);
    assertPreserved();
  }
  assert.equal(appendModule(live, 'D', b, [], [{ address: live.stackTop, length: 0x200000n }]), -12n);
  assert.equal(live.memory.mappingGeneration, generation);
  assert.ok(appendModule(live, 'D', b, [], [lease]) > 0n);
  assert.equal(live.wordAt(writable), 0x7654n);
  assertPreserved();
  reply = address;
  assert.equal(live.core.runSlice(8).kind, 'halt');
  assert.deepEqual(requests, [requests[0], requests[0]]);
  assert.equal(live.core.getRegister(0), live.exportAddress('B', 'bar'));
  if (process.env.ZBIN_LOADER_ROOT) {
    const { parseZbin } = createRequire(import.meta.url)('../Compiler/ObrLanguageTools/codecs/zbinView.js');
    for (const name of ['bin/term', 'os/sh', 'bin/sh', 'bin/vim']) {
      const read = file => fs.readFileSync(path.join(process.env.ZBIN_LOADER_ROOT, file));
      const files = [read(name)], names = [];
      function discover(data) {
        for (const { moduleName } of parseZbin(data).symbols) {
          if (!moduleName || names.includes(moduleName)) continue;
          assert.match(moduleName, /^[a-zA-Z_][a-zA-Z_0-9.]*$/);
          const lib = read(`lib/${moduleName}.zdll`);
          discover(lib);
          names.push(moduleName); files.push(lib);
        }
      }
      discover(files[0]);
      run(name, files, 0, 1, 0, 0, { real: true, names, order: names.map((_, i) => i + 1) });
    }
  }
  console.log(`zbin-guest-loader: ${cases} ZCP3 guest cases passed`);
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
