import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { bundle, coreSource, ram, repo, runtimeSource } from './zcp3-migration-fixture.mjs';
import { kernelSources, kernelZbinArgs, resolveObrc } from './Build/Plan.mjs';

const temp = process.env.ZEROS_TEST_TMP ?? os.tmpdir();
const work = fs.mkdtempSync(path.join(temp, 'kabi-policy-'));
const kernel = path.join(repo, 'ZerOS-PRO/Kernel');
const image = path.join(work, 'policy.zbin');
try {
  const target = kernelSources(repo, { root: work });
  const source = path.join(kernel, 'Sys/kabipolicy.obr');
  const inputs = target.sources.filter(file => path.basename(file) !== 'start.obr' && file !== source);
  const probe = path.join(repo, 'Toolchain/fixtures/kabi-policy.obr');
  const built = spawnSync(resolveObrc(repo), [probe, source, ...inputs, ...kernelZbinArgs,
    '-I', work, ...target.includes.flatMap(dir => ['-I', dir]), '-o', image], { cwd: work, encoding: 'utf8', timeout: 90000 });
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr + built.stdout);
  const app = path.join(work, 'app.obr');
  fs.writeFileSync(app, 'deRfun main(): int { return 0; }\n');
  const appImage = path.join(work, 'app.zbin');
  const appBuild = spawnSync(resolveObrc(repo), [app, '-zbin', '-o', appImage], { cwd: work, encoding: 'utf8' });
  assert.ifError(appBuild.error);
  assert.equal(appBuild.status, 0, appBuild.stderr + appBuild.stdout);

  const { ZbinRuntime, Cpu } = await bundle(`${runtimeSource}\n${coreSource}`);
  const data = Buffer.alloc(128 * 1024 * 1024);
  const clock = Buffer.alloc(64);
  clock.writeUInt32LE(0x4b4c435a);
  clock.writeUInt32LE(65536, 4);
  clock.writeBigUInt64LE(1000n, 32);
  const sq = 67000000;
  const domains = new Cpu.Zcp3Memory([]);
  const mappings = [], captures = new Set();
  const locks = new BigInt64Array(4096);
  const platform = { platformCall(group, operation, words) {
    const op = Number(operation);
    const args = words.map(arg => BigInt.asIntN(64, arg));
    if (group === 2n) {
      assert.equal(args[0], 1n);
      assert.ok([5n, 11n, 13n].includes(args[1]));
      return args[1] === 11n ? 1n : 0n;
    }
    assert.equal(group, 1n, `platform ${group}/${op}`);
    if (op === 36) return 2n;
    if (op === 48) return args[0] === data.readBigUInt64LE(sq + 4104) ? BigInt(sq) : 0n;
    if (op === 49) {
      mappings.push(args.slice(1, 4));
      return domains.anonymousRange(...args.slice(1), 0x1000000000n, 0x2000000000n, 4096n, []);
    }
    if (op === 40) { captures.add(args[1]); return 0n; }
    if (op === 41) {
      const [target, slot] = args;
      assert.equal(target, 5n);
      assert.equal(slot, data.readBigUInt64LE(sq + 4112), 'restore the staged worker, not the issuing SQ');
      return 0n;
    }
    const index = Number(args[0] / 8n);
    if (op === 43) return locks[index];
    if (op === 44) { locks[index] = args[1]; return 0n; }
    if (op === 45) {
      if (locks[index] !== args[2]) return 1n;
      locks[index] = args[1]; return 0n;
    }
    if (op === 46) { const old = locks[index]; locks[index] += args[1]; return old; }
    assert.ok([1, 7, 47].includes(op), `unexpected OS ${op} ${args}`);
    return 0n;
  } };
  const { core } = new ZbinRuntime({ platform, addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [ram(0, data), ram(805437440, fs.readFileSync(appImage)), ram(9663741952n, clock)],
  }).loadExecutable(fs.readFileSync(image), { supervisor: true });
  const stop = core.runSlice(10_000_000);
  assert.equal(stop.kind, 'halt', stop.fault ? `${stop.fault.message} at ${stop.fault.address}` : stop.kind);
  assert.equal(core.getRegister(0), 0n, `kabi-policy check ${core.getRegister(0)}`);
  assert.deepEqual(mappings, [[2n, 0n, 4096n], [4n, 0x1000000000n, 4096n]], 'excluded requests never reach OS 49');
  assert.equal(domains.describeMappings().length, 0);
  assert.equal(captures.size, 2);
  console.log(`kabi-policy: production Wire dispatch; ZCP3 halt r0=0; ${stop.state.retired} instructions`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
