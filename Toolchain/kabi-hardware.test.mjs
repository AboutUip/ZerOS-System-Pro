import assert from "node:assert/strict";
import { createHash } from 'node:crypto';
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { kernelSources, resolveObrc } from "./Build/Plan.mjs";
import { bundle, ram, repo, runtimeSource } from "./zcp3-migration-fixture.mjs";

test("ZKABI2 111/112/115: public fields, caller core, PTY foreground, GPU and bounded digest", { timeout: 180000 }, async (t) => {
  const work = await fs.mkdtemp(path.join(process.env.ZEROS_TEST_TMP ?? os.tmpdir(), "kabi-hardware-"));
  t.after(() => fs.rm(work, { recursive: true, force: true, maxRetries: 3 }));
  const kernel = kernelSources(repo, { root: work });
  const sources = kernel.sources.map((file) => file === path.join(repo, "ZerOS-PRO/Kernel/Init/start.obr")
    ? path.join(repo, "Toolchain/fixtures/kabi-hardware.obr") : file);
  const probe = path.join(repo, "ZerOS-PRO/Kernel/Test/probe.obr");
  if (!sources.includes(probe)) sources.push(probe);
  const image = path.join(work, "hardware.zbin");
  const compilation = spawnSync(resolveObrc(repo), [...sources, ...kernel.modeFlags,
    ...kernel.includes.flatMap((dir) => ["-I", dir]), "-o", image], { cwd: work, encoding: "utf8", timeout: 120000 });
  assert.equal(compilation.status, 0, `${compilation.error ?? ""} ${compilation.stderr} ${compilation.stdout}`);
  const { ZbinRuntime } = await bundle(runtimeSource);
  const clock = Buffer.alloc(512);
  clock.writeUInt32LE(0x4b4c435a);
  clock.writeUInt32LE(65536, 4);
  let tick = 0n;
  const clockBus = { kind: "bridge", start: 9663741952n, length: BigInt(clock.length), readable: true,
    writable: false, read(offset, width) {
      assert.equal(width, 4);
      if (offset === 32n) clock.writeBigUInt64LE(++tick, 32);
      return BigInt(clock.readUInt32LE(Number(offset)));
    } };
  const observed = [], displays = [];
  const physical = Buffer.alloc(128 * 1024 ** 2);
  const transfers = [-116n, -14n, 31n, 32n];
  const responses = new Map([
    ["1,0,0", 16], ["1,1,0", 64], ["1,6,4", 3500000000], ["1,6,5", 2800000000],
    ["3,0,0", 1024], ["3,1,0", 768], ["4,0,0", 1280], ["4,1,0", 720], ["4,2,0", 60],
    ["5,0,3", 2], ["5,0,1", 0], ["5,1,192", 90], ["5,2,193", 31], ["5,3,255", 127],
  ]);
  for (let seat = 1; seat <= 3; seat++) {
    for (let field = 2; field <= 4; field++) {
      responses.set(`${seat},${field},0`, 64 + seat * 5 + field);
      responses.set(`${seat},${field},63`, 0);
    }
  }
  function platformCall(group, op, args) {
    if (group === 1n && op === 36n) return 0n;
    if (group === 1n && op === 51n) {
      const [core, action, address, dest, count] = args;
      assert.deepEqual([core, action, address, count], [4n, 5n, 44n, 3n]);
      assert.ok(dest > 0n && dest <= BigInt(physical.length - 32) && transfers.length);
      const status = transfers.shift();
      if (status > 0n) createHash('sha256').update('abc').digest().copy(physical, Number(dest));
      return status;
    }
    if (group === 2n && op === 1n) {
      const key = args.join(",");
      assert.ok(responses.has(key), `unexpected board query ${key}`);
      observed.push(key);
      return BigInt(responses.get(key));
    }
    if (group === 3n && op === 1n) {
      assert.equal(args[0], 39n);
      const values = args.slice(1).map((bits) => {
        const word = Buffer.alloc(8);
        word.writeBigUInt64LE(bits);
        return word.readDoubleLE();
      });
      displays.push(values);
      return displays.length === 3 ? -5n : 0n;
    }
    assert.fail(`unexpected platform call ${group}/${op} ${args}`);
  }
  const runtime = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [ram(0n, physical), clockBus], platform: { platformCall } });
  const { core } = runtime.loadExecutable(await fs.readFile(image), { supervisor: true });
  const stop = core.runSlice(50000000);
  assert.equal(stop.kind, "halt", stop.fault?.message);
  assert.equal(core.getRegister(0), 0n, `hardware checkpoint ${core.getRegister(0)}`);
  assert.equal(transfers.length, 0);
  assert.deepEqual(new Set(observed), new Set(responses.keys()));
  assert.equal(observed.length, responses.size + 3, "only present ports need state plus identifier queries");
  assert.deepEqual(displays, [[32768, 2048, 0, 0], [0, 0, 1, 0], [1, 1, 0, 0]]);
});
