import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

export const repo = fileURLToPath(new URL('../..', import.meta.url));
export const obrc = path.resolve(process.env.OBRC || path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const product = path.join(repo, 'ZerOS-PRO');
export const compilerIncludes = [path.join(repo, 'Compiler/ObrCompiler/lib'), path.join(product, 'Resource/Procps'), path.join(product, 'Resource/Bin/lib'),
  path.join(repo, 'Driver/Time'), path.join(product, 'Hardware/Memory'), path.join(product, 'Hardware/Motherboard')];
const bundle = await build({
  stdin: { contents: 'export { ZerOS } from "./Native/ZbinRuntime";', resolveDir: path.join(product, 'Hardware/Cpu') },
  bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022',
});
const { ZerOS: { Hardware: { Cpu: { ZbinRuntime } } } } = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
);
export { ZbinRuntime };

export function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), i * 8));
  return bytes;
}

function word(bytes, offset) { return bytes.readBigUInt64LE(offset * 8); }
export function record(pid, name, { parent = 1, uid = 100, group = 20, session = 20, threads = 2 } = {}) {
  const text = Buffer.from(name);
  return Buffer.concat([words(pid, parent, uid, group, session, threads, text.length), text]);
}

export function page(next, end, ...records) {
  return { data: Buffer.concat([words(next, end), ...records]) };
}

export function counted(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([words(bytes.length), bytes]);
}

export function details(name, {
  generation = 1, parent = 1, uid = 100, gid = 100, euid = uid, egid = gid,
  group = 20, session = 20, state = 1, threads = 2, runNs = 2_345_678_901, blockedNs = 456_000_000,
  committed = 64 * 1024, tty = '', exe = '', args = [],
} = {}) {
  return { data: Buffer.concat([
    words(generation, parent, uid, gid, euid, egid, group, session, state, threads, runNs, blockedNs, committed),
    counted(name), counted(tty), counted(exe), counted(Buffer.concat(args.map(counted))),
  ]) };
}

export function buildProcps(work) {
  const images = new Map();
  function compile(source, name, shared = false) {
    const output = path.join(work, `${name}.${shared ? 'zdll' : 'zbin'}`);
    execFileSync(obrc, [source, ...compilerIncludes.flatMap(dir => ['-I', dir]),
      ...(shared ? ['-shared', '--module-name', name] : []), '--progress=never', '-o', output],
    { cwd: work, windowsHide: true, stdio: 'pipe', timeout: 120_000 });
    const bytes = fs.readFileSync(output);
    assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
    assert.equal(bytes.readUInt16LE(6), shared ? 2 : 1);
    return bytes;
  }
  const libraries = [
    ['obr.sys.print', path.join(repo, 'Compiler/ObrCompiler/lib/obr/sys/print.obr')],
    ['time', path.join(repo, 'Driver/Time/time.obr')],
  ].map(([name, source]) => ({ name, bytes: compile(source, name, true) }));
  return (name, args, options) => {
    if (!images.has(name)) images.set(name, compile(path.join(product, 'Resource/Bin', `${name}.obr`), name));
    return run(images.get(name), libraries, name, args, options);
  };
}

export function procpsWork() {
  return fs.mkdtempSync(path.join(process.env.PROCPS_WORKDIR ?? os.tmpdir(), 'zeros-procps-'));
}

function run(zbin, libraries, name, args, {
  enumerate = () => page(0, 1), info = () => ({ status: 2 }), files = {}, tty = '/dev/pts/2',
  credentials = [100, 100, 100, 100], pid = 20, foreground = 20, handleTty = tty, environment = [],
  terminal = {}, wall = 1_700_000_000_000_000_000n,
  systemStats = () => ({ status: 2 }), taskStats = () => ({ status: 2 }),
  threadStats = () => ({ status: 2 }),
} = {}) {
  const startup = 0x51000000n;
  const heap = 0x54000000n;
  const binding = [19n, 4n, 7n];
  const entry = Buffer.alloc(32768);
  const argv = [name, ...args];
  const envOffset = 64 + argv.length * 16;
  words(argv.length, startup + 64n, environment.length, environment.length ? startup + BigInt(envOffset) : 0n,
    startup + 40n, ...binding).copy(entry);
  let at = 4096;
  [...argv, ...environment].forEach((arg, index) => {
    const bytes = Buffer.from(arg);
    words(startup + BigInt(at), bytes.length).copy(entry, 64 + index * 16);
    bytes.copy(entry, at);
    at += bytes.length;
  });
  let tag = 0n, next = heap, code;
  const stdout = [], stderr = [], cursors = [], lookups = [], calls = [];
  const opened = [], reads = [], modes = [], taskLookups = [], threadLookups = [];
  const { columns = 120, rows = 40, keys = [] } = terminal;
  const currentForeground = () => typeof foreground === 'function' ? foreground(cursors.length) : foreground;
  let mode = terminal.mode ?? 7;
  let heapUsed;
  const allocations = new Map();
  const vfs = new Map(Object.entries(files).map(([name, bytes]) => [name, Buffer.from(bytes)]));
  const handles = new Map();
  let nextHandle = 5, now = 120_000_000_000n;
  const runtime = new ZbinRuntime({
    extraMappings: [
      { start: startup, memory: entry, readable: true, writable: false, executable: false },
      { start: heap, memory: Buffer.alloc(16 * 1024 * 1024), readable: true, writable: true, executable: false },
    ],
    platform: { svc(frame, _address, core) {
      const sq = Buffer.from(frame);
      assert.deepEqual([0, 1, 2, 3].map(i => word(sq, i)), [...binding, ++tag]);
      const read = (address, size) => Buffer.from(core.memory.readRange(address, size));
      const write = (address, data) => core.memory.writeRange(address, BigInt(data.length), data);
      function vectors(table, count) {
        const cursor = word(sq, table);
        return Array.from({ length: Number(word(sq, count)) }, (_, i) => {
          const vector = read(cursor + BigInt(i * 16), 16n);
          return [word(vector, 0), word(vector, 1)];
        });
      }
      const input = Buffer.concat(vectors(6, 7).map(([address, size]) => read(address, size)));
      const output = vectors(8, 9);
      let data = Buffer.alloc(0), status = 0, detail = 0;
      const op = Number(word(sq, 4));
      calls.push(op);
      switch (op) {
        case 1: data = words(pid, 1, pid, credentials[0], credentials[1]); break;
        case 4: code = Number(word(input, 0)); break;
        case 5: {
          const flags = Number(word(input, 0));
          const file = input.subarray(16).toString();
          assert.equal(Number(word(input, 1)), input.length - 16);
          assert.equal(flags, 1);
          if (!vfs.has(file)) { status = 10; break; }
          opened.push(file);
          const handle = nextHandle++;
          handles.set(handle, { file, offset: 0 });
          data = words(handle);
          break;
        }
        case 6: assert.ok(handles.delete(Number(word(input, 0)))); break;
        case 7: case 9: {
          const positional = word(sq, 4) === 9n;
          const fd = Number(word(input, 0));
          if (!positional && fd === 0) {
            assert.equal(word(input, 1), 1n);
            assert.equal(mode, 0, 'interactive input is raw and not echoed');
            const deadline = word(sq, 10);
            const key = keys[reads.length];
            assert.notEqual(key, undefined, 'unexpected terminal read');
            reads.push({ deadline, heapUsed: heapUsed(), output: Buffer.concat(stdout).toString() });
            if (deadline !== 0n) {
              assert.ok(deadline > now, 'refresh read uses a future monotonic deadline');
              now = deadline;
            }
            if (key === null) {
              assert.notEqual(deadline, 0n, 'only a timed read can time out');
              status = 13;
            } else {
              assert.equal(Buffer.byteLength(key), 1);
              data = Buffer.concat([words(1), Buffer.from(key)]);
            }
            break;
          }
          const handle = handles.get(fd);
          assert.ok(handle);
          const offset = positional ? Number(word(input, 1)) : handle.offset;
          const count = Math.min(3, Number(word(input, positional ? 2 : 1)));
          const chunk = vfs.get(handle.file).subarray(offset, offset + count);
          if (!positional) handle.offset += chunk.length;
          data = Buffer.concat([words(chunk.length), chunk]);
          break;
        }
        case 8: {
          const fd = Number(word(input, 0));
          assert.ok(fd === 1 || fd === 2);
          assert.equal(word(input, 1), BigInt(input.length - 16));
          const chunk = input.subarray(16, 23);
          (fd === 1 ? stdout : stderr).push(chunk);
          data = words(chunk.length);
          break;
        }
        case 12: break;
        case 15: {
          const bytes = vfs.get(input.subarray(8).toString());
          if (bytes) data = words(1, 1, bytes.length, 0, 0, 0, 0);
          else status = 10;
          break;
        }
        case 18: {
          const size = word(input, 2);
          data = words(next);
          allocations.set(next, size);
          next += (size + 7n) / 8n * 8n;
          assert.ok(next < heap + 16n * 1024n * 1024n);
          break;
        }
        case 19:
          assert.equal(allocations.get(word(input, 0)), word(input, 1));
          allocations.delete(word(input, 0));
          break;
        case 24: now = word(input, 0); data = words(now); break;
        case 41: data = words(now, wall); break;
        case 46:
          if (word(input, 0) === 1n && !handleTty) status = 21;
          else data = words(columns, rows, mode, currentForeground());
          break;
        case 47:
          assert.deepEqual([0, 1, 2, 4].map(i => word(input, i)), [0n, BigInt(columns), BigInt(rows), BigInt(currentForeground())]);
          mode = Number(word(input, 3));
          modes.push(mode);
          break;
        case 52: {
          assert.equal(input.length, 8);
          const cursor = Number(word(input, 0));
          cursors.push(cursor);
          ({ data = Buffer.alloc(0), status = 0, detail = 0 } = enumerate(cursor, cursors.length, output[0][1]));
          break;
        }
        case 70: data = words(...credentials); break;
        case 72: {
          const label = word(input, 0) === 0xffffffffffffffffn ? tty : handleTty;
          if (label) data = counted(label); else status = 10;
          break;
        }
        case 74: data = words(2); break;
        case 75: data = words(16_777_216, 8_388_608); break;
        case 89: {
          assert.equal(input.length, 8);
          assert.ok(word(sq, 10) > now, 'metadata request has a finite deadline');
          const member = Number(word(input, 0));
          lookups.push(member);
          ({ data = Buffer.alloc(0), status = 0, detail = 0 } = info(member, lookups.length, output[0][1]));
          break;
        }
        case 113:
          assert.equal(input.length, 0);
          ({ data = Buffer.alloc(0), status = 0, detail = 0 } = systemStats(now, output[0][1]));
          break;
        case 114: {
          assert.equal(input.length, 16);
          assert.equal(output[0][1], 128n);
          assert.ok(word(sq, 10) > now, 'task stats have a finite deadline');
          const member = Number(word(input, 0));
          const generation = Number(word(input, 1));
          taskLookups.push([member, generation]);
          ({ data = Buffer.alloc(0), status = 0, detail = 0 } = taskStats(member, generation, now));
          break;
        }
        case 116: {
          assert.equal(input.length, 32);
          assert.equal(output[0][1], 152n);
          assert.ok(word(sq, 10) > now, 'thread stats have a finite deadline');
          const cursor = [0, 1, 2, 3].map(i => Number(word(input, i)));
          threadLookups.push(cursor);
          ({ data = Buffer.alloc(0), status = 0, detail = 0 } = threadStats(...cursor, now));
          break;
        }
        default: assert.fail(`unexpected ZKABI2 operation ${word(sq, 4)}`);
      }
      let used = 0;
      for (const [address, size] of output) {
        const chunk = data.subarray(used, used + Number(size));
        if (chunk.length) write(address, chunk);
        used += chunk.length;
      }
      assert.equal(used, data.length);
      write(word(sq, 11), words(...binding, tag, status, used, detail, 0));
      return status;
    } },
  });
  const installed = runtime.loadExecutable(zbin, { registers: [0n, startup], libraries });
  if (keys.length > 0) {
    const { image, plan } = installed.modules[0];
    function symbolAddress(name) {
      const symbol = image.symbols.find(s => s.name === name);
      assert.ok(symbol, `fixture needs the executable's ${name} symbol`);
      const segment = plan.mappings.find(m => m.sectionIndex === symbol.sectionIndex);
      return segment.address + symbol.offset;
    }
    const base = symbolAddress('.heap');
    const pointer = symbolAddress('.heap.ptr');
    heapUsed = () => Number(installed.wordAt(pointer) - base);
  }
  const state = installed.core.runSlice(30_000_000);
  assert.equal(state.kind, 'halt', state.fault?.message ?? `${name}: ${state.kind}`);
  assert.notEqual(code, undefined, `${name} did not exit via ZKABI2`);
  return { code, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), cursors, lookups, calls,
    opened, reads, modes, taskLookups, threadLookups };
}
