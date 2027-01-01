import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { bundle, ram, repo, runtimeSource } from './zcp3-migration-fixture.mjs';
import os from 'node:os';
import { kernelSources, resolveObrc } from './Build/Plan.mjs';
import { parseNasWireRequest, encodeNasWireReply, encodeOfferReply } from '../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs';

const compiler = resolveObrc(repo);
const logs = process.env.ZEROS_TEST_TMP || os.tmpdir();
const { ZbinRuntime } = await bundle(runtimeSource);

function compileProbe() {
  fs.mkdirSync(logs, { recursive: true });
  const work = fs.mkdtempSync(path.join(logs, 'opens-'));
  try {
    const layout = kernelSources(repo, { root: path.join(work, 'unused') });
    const boot = path.join(repo, 'ZerOS-PRO/Kernel/Init/start.obr');
    const sources = layout.sources.filter(file => file !== boot);
    assert.ok(sources.includes(path.join(repo, 'ZerOS-PRO/Kernel/Fs/opens.obr')));
    const output = path.join(work, 'opens.zbin');
    const fixture = fileURLToPath(new URL('./fixtures/kabi-opens.obr', import.meta.url));
    const result = spawnSync(compiler, [fixture, ...sources, ...layout.modeFlags,
      ...layout.includes.flatMap(dir => ['-I', dir]), '-I', path.join(repo, 'Compiler/ObrCompiler/lib'),
      '--progress=never', '-o', output], { cwd: work, encoding: 'utf8', windowsHide: true, timeout: 120_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const bytes = fs.readFileSync(output);
    assert.equal(bytes.toString('ascii', 0, 4), 'ZBIN');
    return bytes;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function runOpens(service) {
  const image = compileProbe();
  // Only the low physical RAM containing VFS, NAS scratch and the arena is
  // needed here. The clock is a separate device at its byte MMIO base.
  const clock = Buffer.alloc(4096);
  clock.writeUInt32LE(0x4b4c435a);
  clock.writeUInt32LE(1 << 16, 4);
  clock.writeBigUInt64LE(1000000n, 32);
  const runtime = new ZbinRuntime({
    addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [ram(0n, Buffer.alloc(128 * 1024 * 1024)), ram(9663741952n, clock)],
    platform: { platformCall(group, op, args, core) {
      return service(Number(op), args.map(arg => BigInt.asIntN(64, arg)), { group: Number(group), core });
    } },
  });
  const instance = runtime.loadExecutable(image, { supervisor: true });
  for (let slice = 0; slice < 300; slice++) {
    const result = instance.runSlice(1_000_000);
    if (result.kind === 'limit' || result.kind === 'yield') continue;
    assert.equal(result.kind, 'halt', result.fault?.message ?? result.kind);
    return Number(BigInt.asIntN(32, instance.core.getRegister(0)));
  }
  assert.fail('openFiles supervisor probe exceeded its instruction budget');
}

test('ZCP3 openFiles: real process/FD generations, visibility, exact pages, expiry and cleanup', () => {
  let metadata = 0;
  const file = { dev: 7, ino: 4321, kind: 1, size: 12, mode: 0o644, uid: 0, gid: 0, nlink: 1,
    accessed: 0n, changed: 0n, mtimeNs: 0n, generation: 1, context: 'public' };
  const queried = new Set();
  const status = runOpens((op, args, { group, core }) => {
      if (group !== 4 || op !== 5) return 0n;
      const [channel, address, count, out, room] = args;
      assert.equal(channel, 2n);
      const request = Buffer.from(core.memory.readRange(address, count));
      let reply;
      if (request[0] === 22) {
        assert.equal(request[1], 23, 'only statExtended may query the NAS peer');
        const parsed = parseNasWireRequest(request[1], request.subarray(8), Number(room));
        assert.equal(parsed.status, 0);
        const { handle, path: name } = parsed.request;
        queried.add(handle === 77 ? 'object' : name);
        if (handle === 88) return -8n;
        assert.ok(handle === 77 || ['/remote', '/renamed', '/folder'].includes(name));
        const object = name === '/renamed' ? { ...file, ino: 9876 }
          : name === '/folder' ? { ...file, ino: 54, kind: 2, size: 0, mode: 0o755 } : file;
        reply = encodeNasWireReply(23, object);
      } else {
        assert.ok([15, 17].includes(request[0]), `unexpected NAS verb ${request[0]}`);
        metadata++;
        const name = request.subarray(10, 10 + request.readUInt16LE(8)).toString();
        if (!['/remote', '/renamed', '/folder'].includes(name)) return -2n;
        const object = name === '/folder' ? { ...file, ino: 54, kind: 2, size: 0, mode: 0o755 } : file;
        reply = encodeOfferReply(request[0], { ...object, mtime: 0 });
      }
      assert.ok(BigInt(reply.length) <= room);
      core.memory.writeRange(out, BigInt(reply.length), reply);
      return BigInt(reply.length);
  });
  assert.equal(status, 0, `opens fixture check ${status}`);
  assert.ok(metadata > 0);
  assert.ok(queried.has('object') && queried.has('/remote') && queried.has('/renamed') && queried.has('/folder'));
});
