import assert from 'node:assert/strict';
import { singleMappingTransfer } from './fixtures/kabi-kernel-transfer.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { kernelSources, kernelZbinArgs } from './Build/Plan.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const artifacts = process.env.KABI_WORKDIR;
const dir = path.resolve(artifacts || os.tmpdir());
fs.mkdirSync(dir, { recursive: true });
const work = fs.mkdtempSync(path.join(dir, 'kabi-kernel-proc-'));
const compiler = path.resolve(process.env.OBRC || path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
try {
  const target = kernelSources(repo, { root: work });
  function compile(files, out, flags) {
    const r = spawnSync(compiler, [...files, ...flags, ...target.includes.flatMap(folder => ['-I', folder]), '-o', out],
      { cwd: work, encoding: 'utf8', timeout: 90000 });
    assert.equal(r.status, 0, `${out}: ${r.error ?? ''}\n${r.stdout}\n${r.stderr}`);
    return fs.readFileSync(path.join(work, out));
  }
  // Always link the unmodified product manifest before building the probe.
  const kernel = compile(target.sources, 'kernel.zbin', kernelZbinArgs);
  fs.writeFileSync(path.join(work, 'app.obr'), 'deRfun main(): int { return 0; }\n');
  const app = compile(['app.obr'], 'app.zbin', ['-zbin']);
  const fixture = path.join(repo, 'Toolchain/fixtures/kabi-kernel-proc.obr');
  const files = target.sources.map(f => f === path.join(repo, 'ZerOS-PRO/Kernel/Init/start.obr') ? fixture : f);
  assert.ok(files.includes(fixture));
  const image = compile(files, 'proc-test.zbin', kernelZbinArgs);
  const { outputFiles } = await build({ stdin: { resolveDir: path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native'),
    contents: `export { ZerOS } from './ZbinRuntime'; import { ZerOS as Core } from './Zcp3Core'; export const shared = new Core.Hardware.Cpu.Zcp3SharedPages();` },
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
  const { ZerOS, shared } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const Runtime = ZerOS.Hardware.Cpu.ZbinRuntime;
  const loaded = new Runtime().loadExecutable(app, { sourceFile: 'app.zbin' });
  const layout = loaded.modules[0].plan;
  const backing = layout.mappings.reduce((total, m) => total + m.mappedBytes, layout.stack.mappedBytes);
  const ram = Buffer.alloc(24000000);
  const at = Number;
  function bridge(start, buf) {
    return { kind: 'bridge', start, length: BigInt(buf.length), readable: true, writable: true,
      read: (offset, width) => width === 8 ? buf.readBigUInt64LE(at(offset)) : BigInt(buf.readUIntLE(at(offset), width)),
      write(offset, value, width) {
        if (width === 8) buf.writeBigUInt64LE(BigInt.asUintN(64, value), at(offset));
        else buf.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), at(offset), width);
      },
      readBytes: (offset, length) => Uint8Array.from(buf.subarray(at(offset), at(offset) + Number(length))),
      writeBytes: (offset, bytes) => buf.set(bytes, at(offset)),
      fillBytes: (offset, length, value) => buf.fill(value, at(offset), at(offset) + Number(length)),
      moveBytes(source, dest, length) { buf.copyWithin(at(dest), at(source), at(source) + Number(length)); return true; }
    };
  }
  const clock = Buffer.alloc(64);
  clock.writeUInt32LE(0x4b4c435a); clock.writeUInt32LE(65536, 4);
  const mmio = bridge(9663741952n, clock);
  const readClock = mmio.read;
  mmio.read = (offset, width) => { clock.writeBigUInt64LE(ram.readBigUInt64LE(0), 32); return readClock(offset, width); };
  const calls = []; let entries = 0;
  const transfer = singleMappingTransfer(4097n, shared);
  const runtime = new Runtime({ extraMappings: [bridge(67000000n, ram), bridge(805437440n, app), mmio],
    platform: { platformCall(group, op, args, core) {
      const operation = Number(op);
      calls.push([Number(group), operation]);
      if (group === 2n && operation === 1) {
        const [seat, field, target] = args;
        assert.equal(seat, 1n);
        assert.equal(target, 4n);
        assert.ok([5n, 11n, 13n].includes(field));
        return field === 11n ? 2n : 0n;
      }
      assert.equal(group, 1n);
      if (operation === 36) return 0n; // supervisor core
      if (operation === 47) {
        entries++;
        if (entries === 3) return -5n;
        // Successful replacement discards the outgoing CPU address space.
        if (entries === 4) assert.equal(installed.memory.anonymousRange(4n, 0x1000000000n, 8192n, 0n,
          0x1000000000n, 0x2000000000n, 4096n, []), 0n);
        return 0n;
      }
      if (operation === 48) return 67000256n;
      if (operation === 51) return transfer(core.memory, args);
      if (operation === 49) {
        const [target, action, address, bytes, rights] = args;
        assert.equal(target, 4n); assert.equal(bytes, 8192n);
        return installed.memory.anonymousRange(action, address, bytes, rights, 0x1000000000n, 0x2000000000n, 4096n, []);
      }
      assert.ok([1, 3, 7, 40, 41].includes(operation), `unexpected OS ${operation}`);
      return 0n;
    } } });
  const installed = runtime.loadExecutable(image, { sourceFile: 'proc-test.zbin', supervisor: true });
  const { core } = installed;
  let stop;
  for (let i = 0; i < 64; i++) {
    stop = core.runSlice(1000000);
    if (stop.kind !== 'limit' && stop.kind !== 'yield') break;
  }
  assert.equal(stop.kind, 'halt', JSON.stringify({ fault: stop.fault, calls }, (_, v) => typeof v === 'bigint' ? String(v) : v));
  assert.equal(core.getRegister(0), 0n, `Obr check ${core.getRegister(0)}, calls ${JSON.stringify(calls)}`);
  assert.equal(entries, 4);
  assert.equal(calls.filter(([, op]) => op === 3).length, 2);
  assert.equal(ram.readBigUInt64LE(8), backing + 64n + 4n * 16n + 9n, 'actual section, stack and entry backing');
  function record(base, size) {
    const words = Array.from({ length: 13 }, (_, i) => Number(ram.readBigUInt64LE(base + i * 8)));
    let at = base + 104;
    function field() {
      const n = Number(ram.readBigUInt64LE(at)); at += 8;
      assert.ok(n >= 0 && n <= base + size - at);
      const text = ram.toString('utf8', at, at + n); at += n; return text;
    }
    const name = field(), tty = field(), exe = field();
    const count = Number(ram.readBigUInt64LE(at)); at += 8;
    assert.equal(at + count, base + size);
    const args = []; while (at < base + size) args.push(field());
    assert.equal(at, base + size);
    return { words, name, tty, exe, args };
  }
  const initial = record(4096, 179), replaced = record(8192, 184);
  assert.deepEqual(initial.args, ['abc', '', '中']); assert.equal(initial.exe, '/bin/test'); assert.equal(initial.name, 'test');
  assert.deepEqual(replaced.args, ['alias', 'one', 'two']); assert.equal(replaced.exe, '/bin/next'); assert.equal(replaced.name, 'next');
  assert.equal(initial.words[0], replaced.words[0]);
  assert.equal(BigInt(replaced.words[12]), backing + 64n + 3n * 16n + 11n, 'exec has only its new image, stack and entry');
  const result = { compiler: path.relative(repo, compiler), sources: target.sources.length, kernelBytes: kernel.length,
    retired: String(stop.state.retired), r0: Number(core.getRegister(0)), calls, initial, replaced };
  if (artifacts) {
    const file = path.join(dir, `${path.basename(work)}-result.json`);
    fs.writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
    console.log(`KABI process report: ${file}`);
  }
  console.log('ZKABI2 44/52/89: full kernel compile, process lifecycle, visibility, accounting, exec and waitword passed', result);
} finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); }
