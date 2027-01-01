// Both suites execute the same production manager, image verifier, bus and hub.
// Only process/scheduler, NAS, unrelated channels and image publication are doubles.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { kernelZbinArgs } from '../Build/Plan.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const compiler = path.resolve(process.env.OBRC || path.join(repo, 'Compiler/ObrCompiler', process.platform === 'win32' ? 'obrc.exe' : 'obrc'));
const kernel = path.join(repo, 'ZerOS-PRO/Kernel');
const includes = [...['Memory', 'Motherboard'].map(n => path.join(repo, 'ZerOS-PRO/Hardware', n)),
  ...['Drv', 'Fs', 'Fs/vfs', 'Proc', 'Mm', 'Sched', 'Exec', 'Sys', 'Init', 'Obj'].map(n => path.join(kernel, n)),
  path.join(repo, 'Compiler/ObrCompiler/lib')];
export const words = (...values) => {
  const data = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => data.writeBigInt64LE(BigInt(v), i * 8));
  return data;
};
export const word = (b, at = 0) => Number(b.readBigInt64LE(at));
export const wire = (fields, payload = '') => Buffer.concat([words(...fields, Buffer.byteLength(payload)), Buffer.from(payload)]);
export const list = (cursor = 0, name = '') => wire([cursor], name);
export const control = (action, id, name = '', level = 0) => wire([action, id, level], name);
export const state = (action, version = 0, body = '') => wire([action, version], body);

function images() {
  const work = fs.mkdtempSync(path.join(process.env.DR_TEST_DIR || os.tmpdir(), 'kabi-driver-manager-'));
  function compile(name, args) {
    const file = path.join(work, name + '.zo');
    const result = spawnSync(compiler, [...args, ...[work, ...includes].flatMap(dir => ['-I', dir]), '-o', file],
      { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 120000 });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return fs.readFileSync(file);
  }
  try {
    fs.writeFileSync(path.join(work, 'drplatform.mr'), `namespace obr { namespace nas {
      deRfun statMeta64At(long address, long* kind, long* size, long* mode, long* uid, long* gid): long;
      deRfun statfd(long handle, long* object, long* kind, long* size, long* stamp, long* mode, long* uid, long* gid): long;
      deRfun open(string path, long mode, long* handle): long;
      deRfun close(long handle): long;
      deRfun read(long handle, long offset, long address, long count, long* got): long;
    } } deRfun drSchedule(long core): void; deRfun drDwell(long ms): void;`);
    fs.writeFileSync(path.join(work, 'manager.obr'), fs.readFileSync(path.join(kernel, 'Drv/drvman.obr'), 'utf8')
      .replace('import obr.sys.nas;', 'import drplatform;').replace('import obr.sys.os;', '')
      .replace('obr::os::schedule(', 'drSchedule(').replace('obr::os::dwell(', 'drDwell('));
    const supervisor = compile('supervisor', [path.join(repo, 'Toolchain/fixtures/kabi-driver-manager.obr'), 'manager.obr',
      ...['Drv/devicebus.obr', 'Drv/inputhub.obr', 'Exec/imagecheck.obr'].map(n => path.join(kernel, n)), ...kernelZbinArgs]);
    const binaries = {};
    for (const name of ['kbd', 'mouse', 'inputdev']) binaries[name] = compile(name, [path.join(repo, `Driver/Input/${name}.obr`), '-driver']);
    binaries.revision = compile('kbd-v2', [path.join(repo, 'Driver/Input/kbd.obr'), '-driver', '--heap-bytes', '4194304']);
    assert.ok(!binaries.kbd.equals(binaries.revision), 'rollback must exercise distinct kind-3 images');
    binaries.ordinary = compile('ordinary', [path.join(repo, 'Driver/Input/kbd.obr')]);
    return { supervisor, binaries };
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function driverMachine() {
  const { supervisor, binaries } = images();
  const { outputFiles } = await build({ stdin: {
    contents: 'export { ZerOS } from "./ZbinRuntime";', resolveDir: path.join(repo, 'ZerOS-PRO/Hardware/Cpu/Native'),
  }, bundle: true, write: false, format: 'esm', platform: 'node' });
  const { ZerOS } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
  const memory = Buffer.alloc(90 * 1024 * 1024);
  const at = offset => Number(offset);
  const bridge = {
    kind: 'bridge', start: 0n, length: BigInt(memory.length), readable: true, writable: true,
    read(address, width) { return width === 8 ? memory.readBigUInt64LE(at(address)) : BigInt(memory.readUIntLE(at(address), width)); },
    write(address, value, width) {
      if (width === 8) memory.writeBigUInt64LE(BigInt.asUintN(64, value), at(address));
      else memory.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), at(address), width);
    },
    readBytes(address, n) { return memory.slice(at(address), at(address) + Number(n)); },
    writeBytes(address, data) { memory.set(data, at(address)); },
    moveBytes(from, to, n) { memory.copyWithin(at(to), at(from), at(from) + Number(n)); return true; },
  };
  const runtime = new ZerOS.Hardware.Cpu.ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n }, extraMappings: [bridge] });
  const { core } = runtime.loadExecutable(supervisor, { supervisor: true });
  const ctl = memory.subarray(88750000);
  const get = i => word(ctl, 8 * i);
  const put = (i, value) => words(value).copy(ctl, i * 8);
  function call(op, pid, body = Buffer.alloc(0), room = 65536, deadline = 0) {
    words(op, pid, typeof body === 'number' ? body : body.length, room, deadline, -999, -999).copy(ctl);
    if (typeof body !== 'number') body.copy(ctl, 4096);
    const result = core.runSlice(200000000);
    assert.equal(result.kind, 'yield', `${op}: ${result.fault?.message}`);
    assert.equal(get(20), 0, 'all NAS handles closed');
    return get(5);
  }
  function request(op, pid, body, status = 0, room, deadline) {
    assert.equal(call(op, pid, body, room, deadline), status, `op ${op} pid ${pid} input ${body.subarray(0, 48).toString('hex')}`);
    if (status && status !== 11) assert.equal(get(6), 0);
    return Buffer.from(ctl.subarray(4096, 4096 + get(6)));
  }
  const files = new Map();
  function file(name, contents = '', mode = 0o644, uid = 0, object, stamp = 1800000000000000001n) {
    const base = files.get(name) ?? 1000000 + files.size * 2000000;
    assert.ok(base < 60000000 && Buffer.byteLength(contents) < 1999744);
    files.set(name, base); put(10, files.size);
    wire([], name).copy(memory, base);
    words(Buffer.byteLength(contents), mode, uid, object ?? base, stamp).copy(memory, base + 128);
    Buffer.from(contents).copy(memory, base + 256);
  }
  const bus = 88080848;
  words(0x32534244, 1, 16, 1).copy(memory, bus);
  function slot(i, gen, cls, proto, vendor = '', mask = 1, live = 1) {
    const base = bus + 128 + i * 512;
    memory.fill(0, base, base + 512);
    words(gen, live, mask).copy(memory, base);
    memory.write(cls, base + 32); memory.write(vendor, base + 96); memory.write(proto, base + 224);
    words(gen).copy(memory, bus + 16384 + i * 12288 + 16);
  }
  function hotplug() { words(word(memory, bus + 24) + 1).copy(memory, bus + 24); }
  file('/drivers');
  return { call, request, get, put, file, files, slot, hotplug, binaries };
}
