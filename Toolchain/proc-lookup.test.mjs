import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { compile, repo, work, ZbinRuntime } from './fixtures/kabi-auth-runtime.mjs';
import { kernelSources } from './Build/Plan.mjs';
import { ram } from './zcp3-migration-fixture.mjs';

try {
  const target = kernelSources(repo, { root: work });
  const start = path.join(repo, 'ZerOS-PRO/Kernel/Init/start.obr');
  const fixture = path.join(repo, 'Toolchain/fixtures/proc-lookup.obr');
  assert.ok(target.sources.includes(start));
  const image = compile('proc-lookup.zbin', ...target.sources.map(file => file === start ? fixture : file),
    ...target.modeFlags, ...target.includes.flatMap(dir => ['-I', dir]));
  const { core } = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [ram(0, Buffer.alloc(104 * 1024 * 1024))], platform: { platformCall(group, operation, args) {
    assert.deepEqual([group, operation, args.length], [2n, 1n, 3], 'hardware query');
    return 0n;
  } } }).loadExecutable(image, { supervisor: true });
  const result = core.runSlice(20_000_000);
  assert.equal(result.kind, 'halt', `${result.fault?.message} (${result.fault?.address})`);
  assert.equal(core.getRegister(0), 0n, `Proc lookup check ${core.getRegister(0)}`);
  console.log(`ZCP3 Proc lookup: table growth, credential changes, reap/reuse, hidden staging and thread lease checks passed (${result.state.retired} instructions)`);
} finally { fs.rmSync(work, { recursive: true, force: true }); }
