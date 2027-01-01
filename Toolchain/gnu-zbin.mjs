import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { fileServices, words } from './gnu-vfs.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const hardware = path.join(root, 'ZerOS-PRO/Hardware');
const compiler = path.join(root, 'Compiler/ObrCompiler');
const obrc = path.resolve(process.env.OBRC ?? path.join(compiler, process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const lib = path.resolve(process.env.OBR_LIB ?? path.join(compiler, 'lib'));
const includes = [lib, path.join(hardware, 'Memory'), path.join(hardware, 'Motherboard')].flatMap(dir => ['-I', dir]);
const binding = [11n, 42n, 3n];
const entryAddress = 0x14000000n;
const heapAddress = 0x16000000n;

function unpack(bytes) {
  assert.equal(bytes.length % 8, 0);
  return Array.from({ length: bytes.length / 8 }, (_, i) => bytes.readBigUInt64LE(i * 8));
}

function startup(argv, env) {
  const items = [...argv, ...Object.entries(env).map(([key, value]) => `${key}=${value}`)].map(item => Buffer.from(item));
  let offset = 64 + items.length * 16;
  const bytes = Buffer.alloc(offset + items.reduce((size, item) => size + item.length + 1, 0));
  words(argv.length, entryAddress + 64n, items.length - argv.length,
    items.length > argv.length ? entryAddress + BigInt(64 + argv.length * 16) : 0n,
    entryAddress + 40n, ...binding).copy(bytes);
  items.forEach((item, i) => {
    words(item.length ? entryAddress + BigInt(offset) : 0n, item.length).copy(bytes, 64 + i * 16);
    item.copy(bytes, offset);
    offset += item.length;
    bytes[offset++] = 255; // Every argument has an explicit byte count.
  });
  return bytes;
}

async function loadRuntime(work) {
  const bundle = await build({
    stdin: { contents: 'export { ZerOS as runtime } from "./Native/ZbinRuntime"; export { ZerOS as format } from "./Native/ZbinImage";',
      resolveDir: path.join(hardware, 'Cpu') },
    bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
  });
  const module = path.join(work, 'ZbinRuntime.mjs');
  fs.writeFileSync(module, bundle.outputFiles[0].contents);
  const { runtime, format } = await import(pathToFileURL(module));
  return { ZbinRuntime: runtime.Hardware.Cpu.ZbinRuntime, parseZbin: format.Hardware.Cpu.parseZbin };
}

export async function guestCommands(work) {
  const { ZbinRuntime, parseZbin } = await loadRuntime(work);
  const compiled = new Map();
  const programs = new Map();

  function compile(name, shared = false) {
    if (!compiled.has(name)) {
      const source = shared ? path.join(lib, name.replaceAll('.', '/') + '.obr') : path.join(root, 'ZerOS-PRO/Resource/Bin', `${name}.obr`);
      const output = path.join(work, `${name}.${shared ? 'zdll' : 'zbin'}`);
      const flags = shared ? ['-shared', '--module-name', name] : [];
      try {
        execFileSync(obrc, [source, ...includes, ...flags, '-o', output], { cwd: work, timeout: 300_000, windowsHide: true });
        const bytes = fs.readFileSync(output);
        assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
        assert.equal(bytes.readUInt16LE(6), shared ? 2 : 1);
        compiled.set(name, { bytes, dependencies: parseZbin(bytes).dependencies });
      } catch (error) {
        compiled.set(name, { error: new Error(`obrc ${source}: ${error.stderr?.toString().trim() || error.message}`) });
      }
    }
    const image = compiled.get(name);
    if (image.error) throw image.error;
    return image;
  }

  function program(name) {
    if (!programs.has(name)) {
      const { bytes, dependencies } = compile(name);
      const modules = new Map();
      function load(module) {
        if (modules.has(module)) return;
        const library = compile(module, true);
        modules.set(module, { name: module, bytes: library.bytes });
        library.dependencies.forEach(load);
      }
      dependencies.forEach(load);
      programs.set(name, { bytes, libraries: [...modules.values()] });
    }
    return programs.get(name);
  }

  return function run(name, args, options = {}) {
    const { bytes, libraries } = program(name);
    const entry = startup([options.argv0 ?? name, ...args], options.env ?? {});
    const heap = Buffer.alloc(16 * 1024 * 1024);
    const files = fileServices(options);
    const allocations = new Map();
    const protocolErrors = [];
    const calls = [];
    let nextAllocation = 0;
    let exit;

    const runtime = new ZbinRuntime({
      extraMappings: [
        { start: entryAddress, memory: entry, readable: true, writable: false, executable: false },
        { start: heapAddress, memory: heap, readable: true, writable: true, executable: false },
      ],
      platform: { svc(frame, address, core) {
        const sq = unpack(Buffer.from(frame));
        assert.equal(sq.length, 12);
        assert.deepEqual(sq.slice(0, 4), [...binding, BigInt(calls.length + 1)], 'ZKABI2 binding and monotonically increasing tag');
        const [, , , tag, operation, object, input, inputCount, output, outputCount, deadline, reply] = sq;
        assert.equal((address % 8n) | (reply % 8n) | object, 0n);
        const read = (ptr, count) => Buffer.from(core.memory.readRange(ptr, count));
        const write = (ptr, data) => core.memory.writeRange(ptr, BigInt(data.length), data);
        const vectors = (table, count) => Array.from({ length: Number(count) }, (_, i) =>
          unpack(read(table + 16n * BigInt(i), 16n)));
        const payload = Buffer.concat(vectors(input, inputCount).map(([ptr, size]) => read(ptr, size)));
        const outputs = vectors(output, outputCount);
        const capacity = outputs.reduce((size, [, len]) => size + Number(len), 0);
        const op = Number(operation);
        const call = { op };
        calls.push(call);
        let result;
        switch (op) {
          case 4:
            assert.equal(payload.length, 8);
            assert.equal(exit, undefined);
            const code = payload.readBigInt64LE();
            if (code < 0n || code > 255n) {
              protocolErrors.push(`exit(${code}) outside 0..255`);
              result = 1;
            } else {
              exit = Number(code);
            }
            break;
          case 18: {
            const [fd, offset, count, rights, privateMap] = unpack(payload);
            assert.deepEqual([fd, offset, rights, privateMap], [0n, 0n, 3n, 1n]);
            assert.ok(count > 0n);
            const mapped = heapAddress + BigInt(nextAllocation);
            if (nextAllocation + Number(count) > heap.length || options.allocError) { result = 6; break; }
            nextAllocation += Math.ceil(Number(count) / 4096) * 4096;
            allocations.set(mapped, count);
            result = words(mapped);
            break;
          }
          case 19: {
            const [mapped, count] = unpack(payload);
            const size = allocations.get(mapped);
            if (size === count) allocations.delete(mapped);
            else {
              protocolErrors.push(`unmap(${mapped}, ${count}) does not match map length ${size}`);
              result = size === undefined ? 9 : 1;
            }
            break;
          }
          default:
            result = files.request(call, payload, deadline, capacity);
        }
        const data = Buffer.isBuffer(result) ? result : Buffer.alloc(0);
        const status = typeof result === 'number' ? result : data.length > capacity ? 11 : 0;
        let used = 0;
        if (status === 0) {
          for (const [ptr, size] of outputs) {
            const part = data.subarray(used, used + Number(size));
            if (part.length) write(ptr, part);
            used += part.length;
          }
          assert.equal(used, data.length);
        }
        write(reply, words(...binding, tag, status, used, status === 11 ? data.length : 0, 0));
        return BigInt(status);
      } },
    });
    const image = runtime.loadExecutable(bytes, { libraries, registers: [0n, entryAddress] });
    const state = image.core.runSlice(options.budget ?? 200_000_000);
    assert.equal(state.kind, 'halt', state.fault?.message ?? `${name}: ${state.kind} after ${calls.length} calls`);
    assert.notEqual(exit, undefined, `${name}: did not exit via ZKABI2; ${protocolErrors.join('; ')}`);
    assert.equal(calls.at(-1).op, 4);
    return { status: exit, calls, protocolErrors, ...files.result() };
  };
}
