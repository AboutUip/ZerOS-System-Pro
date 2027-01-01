import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { kernelSources, resolveObrc } from "./Build/Plan.mjs";
import { bundle, ram, repo, runtimeSource } from "./zcp3-migration-fixture.mjs";

test("ZKABI2 113/114/116: CPU intervals, thread handoff, wait, load, memory identities and reaping", { timeout: 180000 }, async t => {
  const work = await fs.mkdtemp(path.join(process.env.ZEROS_TEST_TMP ?? os.tmpdir(), "kabi-resource-"));
  t.after(() => fs.rm(work, { recursive: true, force: true, maxRetries: 3 }));
  const kernel = kernelSources(repo, { root: work });
  const entry = path.join(repo, "Toolchain/fixtures/kabi-resource.obr");
  const sources = kernel.sources.map(file => file === path.join(repo, "ZerOS-PRO/Kernel/Init/start.obr") ? entry : file);
  assert.ok(sources.includes(entry));
  const probe = path.join(repo, "ZerOS-PRO/Kernel/Test/probe.obr");
  if (!sources.includes(probe)) sources.push(probe);
  const image = path.join(work, "resource.zbin");
  const compilation = spawnSync(resolveObrc(repo), [...sources, ...kernel.modeFlags,
    ...kernel.includes.flatMap(dir => ["-I", dir]), "-o", image], { cwd: work, encoding: "utf8", timeout: 120000 });
  assert.equal(compilation.status, 0, `${compilation.error ?? ""} ${compilation.stderr} ${compilation.stdout}`);
  const { ZbinRuntime } = await bundle(runtimeSource);
  const clock = Buffer.alloc(512);
  clock.writeUInt32LE(0x4b4c435a); clock.writeUInt32LE(65536, 4);
  const rss = new Map([[4n, 4096n], [5n, 12288n], [(1n << 32n) + 133n, 8192n], [(1n << 32n) + 512n, 16384n]]);
  const seen = [], switches = [];
  function platformCall(group, op, args) {
    if (group === 1n && op === 36n) return 0n;
    if (group === 1n && op === 7n) {
      assert.ok(args[0] === 4n || args[0] === 5n);
      assert.equal(args[1], args[0] === 4n ? 81000000n : 80000000n);
      assert.equal(args[2], 65536n);
      return 0n;
    }
    if (group === 1n && (op === 40n || op === 41n)) {
      switches.push([op, args[0], args[1]]);
      return 0n;
    }
    assert.equal(group, 2n); assert.equal(op, 1n);
    const [seat, field, index] = args;
    assert.equal(seat, 1n);
    if (field === 11n) {
      assert.ok(index === 4n || index === 5n);
      return index === 5n ? 2n : 1n;
    }
    assert.ok(rss.has(index), `unexpected address space ${index}`);
    assert.ok([24n, 25n, 26n].includes(field));
    seen.push([field, index]);
    return field === 26n ? 73728n : field === 25n ? 4096n : rss.get(index);
  }
  const runtime = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [ram(0n, Buffer.alloc(128 * 1024 ** 2)), ram(9663741952n, clock)], platform: { platformCall } });
  const { core } = runtime.loadExecutable(await fs.readFile(image), { supervisor: true });
  const stop = core.runSlice(50000000);
  assert.equal(stop.kind, "halt", stop.fault?.message);
  assert.equal(core.getRegister(0), 0n, `resource checkpoint ${core.getRegister(0)}`);
  assert.deepEqual(switches, [[40n, 5n, 512n], [41n, 5n, 512n],
    [40n, 4n, 514n], [41n, 4n, 513n], [41n, 4n, 514n]]);
  assert.deepEqual(seen.filter(([field]) => field === 24n).map(([, index]) => index),
    [5n, (1n << 32n) + 133n, 4n, (1n << 32n) + 512n, (1n << 32n) + 512n, 4n, 4n]);
});
