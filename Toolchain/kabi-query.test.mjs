import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { repo, work, ZbinRuntime } from './fixtures/kabi-auth-runtime.mjs';
import { kernelSources, resolveObrc } from './Build/Plan.mjs';
import { ram } from './zcp3-migration-fixture.mjs';

try {
  const target = kernelSources(repo, { root: work });
  const kernel = path.join(repo, 'ZerOS-PRO/Kernel');
  const start = path.join(kernel, 'Init/start.obr');
  const fixture = path.join(repo, 'Toolchain/fixtures/kabi-query.obr');
  const sources = target.sources.map(file => file === start ? fixture : file);
  const probe = path.join(kernel, 'Test/probe.obr');
  if (!sources.includes(probe)) sources.push(probe);
  const exe = path.join(work, 'kabi-query.zbin');
  const result = spawnSync(resolveObrc(repo), [...sources, ...target.modeFlags,
    ...target.includes.flatMap(dir => ['-I', dir]), '-o', exe], { cwd: work, encoding: 'utf8', timeout: 120000 });
  assert.equal(result.status, 0, `${result.error ?? ''} ${result.stderr}`);
  const clock = Buffer.alloc(512);
  clock.writeUInt32LE(0x4b4c435a);
  clock.writeUInt32LE(65536, 4);
  clock.writeBigUInt64LE(1000000n, 32);
  const { core } = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [ram(0, Buffer.alloc(104 * 1024 * 1024)), ram(9663741952n, clock)], platform: { platformCall(group, op) {
      if (group === 1n && op === 36n) return 0n;
      assert.deepEqual([group, op], [2n, 1n], `unexpected platform operation ${group}/${op}`);
      return 0n;
    } } }).loadExecutable(fs.readFileSync(exe), { supervisor: true });
  const stop = core.runSlice(20_000_000);
  assert.equal(stop.kind, 'halt', `${stop.fault?.message} (${stop.fault?.address})`);
  assert.equal(core.getRegister(0), 0n, `Query regression stage ${core.getRegister(0)}`);
  console.log('ZCP3 query: Wire 106/107, visibility, credential revocation, redaction, session compaction and ring wrap passed');
} finally { fs.rmSync(work, { recursive: true, force: true }); }
