/* Execute supervisor diagnostics on the shipping ZCP3 runtime with private
 * RAM, SMP words and a deterministic clock. No guest root, ports or boot. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { kernelSources, kernelZbinArgs, resolveObrc } from './Build/Plan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const kernel = path.join(root, 'ZerOS-PRO/Kernel');
const source = name => path.join(kernel, name + '.obr');
let runtime;
async function loadRuntime() {
  const { outputFiles } = await build({ stdin: { contents: 'export { ZerOS } from "./ZbinRuntime";',
    resolveDir: path.join(root, 'ZerOS-PRO/Hardware/Cpu/Native') }, bundle: true, write: false, format: 'esm', platform: 'node' });
  const { ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
  return ZerOS.Hardware.Cpu.ZbinRuntime;
}

function bus(start, ram) {
  function at(address) { return Number(address); }
  return { kind: 'bridge', start, length: BigInt(ram.length), readable: true, writable: true,
    read(b, w) {
      const offset = at(b);
      if (w === 8) return ram.readBigUInt64LE(offset);
      if (w === 7) return BigInt(ram.readUIntLE(offset, 6)) | (BigInt(ram[offset + 6]) << 48n);
      return BigInt(ram.readUIntLE(offset, w));
    },
    write(b, v, w) {
      const u = BigInt.asUintN(w * 8, v);
      if (w === 8) ram.writeBigUInt64LE(u, at(b));
      else if (w === 7) {
        ram.writeUIntLE(Number(u & 0xffffffffffffn), at(b), 6);
        ram[at(b) + 6] = Number(u >> 48n);
      } else ram.writeUIntLE(Number(u), at(b), w);
    },
    readBytes: (b, n) => ram.subarray(at(b), at(b) + Number(n)),
    writeBytes: (b, data) => ram.set(data, at(b)),
    fillBytes: (b, n, v) => ram.fill(v, at(b), at(b) + Number(n)),
    moveBytes(from, to, n) { ram.copyWithin(at(to), at(from), at(from) + Number(n)); return true; },
  };
}

export async function diagnostic(name, modules, additions = []) {
  const keep = process.env.KERNEL_TEST_OUTPUT;
  const dir = keep ? path.resolve(keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-zbin-'));
  fs.mkdirSync(dir, { recursive: true });
  try {
    const target = kernelSources(root, { root: dir });
    const body = modules ? modules.map(source) : target.sources.filter(f => path.basename(f) !== 'start.obr');
    const output = path.join(dir, name + '.zbin');
    const args = [source('Test/' + name), ...body, ...additions.map(source), ...kernelZbinArgs,
      ...target.includes.flatMap(d => ['-I', d]), '-o', output];
    const built = spawnSync(resolveObrc(root), args, { cwd: root, encoding: 'utf8', windowsHide: true });
    if (built.error) throw built.error;
    assert.equal(built.status, 0, built.stderr + built.stdout);
    const image = fs.readFileSync(output);
    assert.equal(image.toString('ascii', 0, 4), 'ZBIN');
    assert.equal(image.readUInt16LE(6), 1);
    const Runtime = await (runtime ??= loadRuntime());
    const ram = Buffer.alloc(128 * 1024 * 1024);
    const clock = Buffer.alloc(512);
    clock.writeUInt32LE(0x4b4c435a);
    clock.writeUInt32LE(1 << 16, 4);
    clock.writeBigUInt64LE(1000000n, 32);
    const words = new BigInt64Array(new SharedArrayBuffer(32768));
    const platform = { platformCall(group, op, args, cpu, address) {
      assert.equal(address === 0n, args.length === 0);
      if (group === 1n && op === 36n) return 0n; // supervisor core
      if (group === 4n && op === 5n) {
        // A local, empty NAS overlay: read-only metadata probes must miss so
        // the VFS directory is used. No transport or host filesystem access.
        assert.equal(args.length, 5);
        const [port, start, length] = args;
        assert.equal(port, 2n);
        const request = Buffer.from(cpu.memory.readRange(start, length));
        assert.ok([15, 17].includes(request[0]), `unexpected NAS verb ${request[0]}`);
        assert.equal(request.readUInt16LE(8), request.length - 10);
        assert.equal(request[10], 47);
        return -2n;
      }
      if (group === 1n && op >= 43n && op <= 46n) {
        const [offset, value, desired] = args;
        assert.equal(offset % 8n, 0n);
        const index = Number(offset / 8n);
        if (op === 43n) return Atomics.load(words, index);
        if (op === 44n) { Atomics.store(words, index, value); return 0n; }
        if (op === 45n) {
          const expected = BigInt.asIntN(64, value);
          return Atomics.compareExchange(words, index, expected, desired) === expected ? 0n : 1n;
        }
        return Atomics.add(words, index, value);
      }
      throw new Error(`unexpected platform operation ${group}/${op}`);
    } };
    const { core } = new Runtime({ platform, addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
      extraMappings: [bus(0n, ram), bus(9663741952n, clock)] }).loadExecutable(image, { supervisor: true });
    const started = performance.now();
    let stop;
    for (let i = 0; i < 1000; i++) {
      stop = core.runSlice(1000000);
      if (stop.kind !== 'limit') break;
    }
    const elapsed = performance.now() - started;
    assert.equal(stop.kind, 'halt', `${name}: ${stop.fault?.message ?? stop.kind}`);
    assert.equal(core.getRegister(0), 0n, `${name}: failing case`);
    console.log(`${name}: ZCP3 halt r0=0 (${stop.state.retired} instructions, ${elapsed.toFixed(1)} ms)`);
    return { elapsed, retired: stop.state.retired };
  } finally {
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  await diagnostic('conscroll-check', ['Fs/conscroll']);
  await diagnostic('iocheck', ['Fs/iochunk']);
  await diagnostic('irqcheck', ['Drv/zirq', 'Drv/clk']);
  await diagnostic('wirecheck', null, ['Test/probe']);
}
