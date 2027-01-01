/* Exercise the production restart table in a private supervisor image. No
   service image is loaded: the in-memory NAS rejects the executable lookup. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bundle, ram, repo, runtimeSource } from './zcp3-migration-fixture.mjs';
import { kernelSources, kernelZbinArgs, resolveObrc } from './Build/Plan.mjs';

const temp = process.env.ZEROS_M_TEST_TMP ?? os.tmpdir();
const work = fs.mkdtempSync(path.join(temp, 'service-restart-'));
const original = process.env.ZEROS_SERVICE_BASELINE;
try {
  const target = kernelSources(repo, { root: work });
  const service = path.join(repo, 'ZerOS-PRO/Kernel/Sys/service.obr');
  const files = target.sources.filter(file => path.basename(file) !== 'start.obr' && file !== service);
  const { ZbinRuntime } = await bundle(runtimeSource);
  for (const file of original ? [path.resolve(original), service] : [service]) {
    const probe = path.join(work, 'service.obr');
    fs.writeFileSync(probe, fs.readFileSync(file, 'utf8') + `
deRfun main(): int {
  for (long i = 0L; i < 1000L; i++) { servicePump(); }
  if (memory::load64(4096L) == 0L) { return 0; }
  if (cpuApplyOnlineMask(1L) != 0L) { return 7; }
  array[ServiceEnt] table = svcTable();
  ServiceEnt first = table[3];
  first.used = 1L; first.pid = 7L; first.wanted = 1L; first.gid = 0L;
  first.restartPolicy = SvcRestartAlways; first.execPath = "/first";
  first.lastStart = 1L;
  ServiceEnt second = table[9];
  second.used = 1L; second.pid = 8L; second.wanted = 1L; second.gid = 0L;
  second.restartPolicy = SvcRestartFailure; second.execPath = "/second";
  schedTimerTick();
  serviceProcessExit(8L, 9L);
  serviceProcessExit(7L, 0L);
  servicePump(); /* no online destination: retry second in 20 ticks */
  memory::store64(first.restartAt, 4104L); memory::store64(second.restartAt, 4112L);
  memory::store64(second.restartPending, 4120L); memory::store64(schedClock(), 4128L);
  if (first.restartAt != 21L || second.restartAt != 21L || second.restartPending != 1L) { return 1; }
  if (cpuApplyOnlineMask(1L << 4L) != 0L) { return 2; }
  for (long i = 0L; i < 19L; i++) { schedTimerTick(); servicePump(); }
  if (first.failed != 0L || second.failed != 0L) { return 3; }
  schedTimerTick(); servicePump(); /* eligible in slot order, at the exact tick */
  if (first.failed != 1L || second.failed != 1L || first.restartPending != 0L || second.restartPending != 0L) { return 4; }
  servicePump();
  second.pid = 8L; second.wanted = 1L;
  serviceProcessExit(8L, 9L);
  if (svcStopIndex(9L) != 0L) { return 5; }
  for (long i = 0L; i < 21L; i++) { schedTimerTick(); servicePump(); }
  if (second.failed != 0L || second.restartPending != 0L) { return 6; }
  return 0;
}`);
    const output = path.join(work, 'service.zbin');
    const built = spawnSync(resolveObrc(repo), [probe, ...files, ...kernelZbinArgs,
      ...target.includes.flatMap(dir => ['-I', dir]), '-o', output], { cwd: work, encoding: 'utf8', timeout: 90000 });
    assert.ifError(built.error);
    assert.equal(built.status, 0, built.stderr + built.stdout);
    for (const testRestart of [false, true]) {
      const data = Buffer.alloc(96 * 1024 * 1024);
      data.writeBigUInt64LE(testRestart ? 1n : 0n, 4096);
      const requests = [];
      const platform = { platformCall(group, op, args, cpu) {
        if (group === 1n && op === 36n) return 2n;
        if (group === 2n && op === 1n) return 0n; // the synthetic destination is idle
        assert.equal(group, 4n);
        assert.equal(op, 5n);
        assert.equal(args.length, 5);
        const [port, input, size] = args;
        assert.equal(port, 2n);
        const request = Buffer.from(cpu.memory.readRange(input, size));
        requests.push(request.subarray(10, 10 + request.readUInt16LE(8)).toString());
        return -2n;
      } };
      const { core } = new ZbinRuntime({ platform, addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
        extraMappings: [ram(0, data)],
      }).loadExecutable(fs.readFileSync(output), { supervisor: true });
      const stop = core.runSlice(10_000_000);
      assert.equal(stop.kind, 'halt', stop.fault?.message ?? stop.kind);
      const state = [4104, 4112, 4120, 4128].map(offset => Number(data.readBigInt64LE(offset)));
      assert.equal(core.getRegister(0), 0n, `service replay case ${core.getRegister(0)}: ${state}`);
      assert.deepEqual(requests, testRestart ? ['/first', '/second'] : []);
      console.log(`${file === service ? 'current' : 'baseline'} service ${testRestart ? 'restart and cancellation' : '1000 idle pumps'}: ${stop.state.retired} instructions`);
    }
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
