import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { kernelSources, resolveObrc } from "./Build/Plan.mjs";
import { bundle, ram, repo, runtimeSource } from "./zcp3-migration-fixture.mjs";
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";
import { parseNasWireRequest } from "../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs";

test("ZKABI2 110 removes only the authorized VFS or NAS object through Wire 32", { timeout: 180000 }, async (t) => {
  const work = await fs.mkdtemp(path.join(process.env.NAS_TEST_WORK ?? os.tmpdir(), "kabi-remove-"));
  t.after(() => fs.rm(work, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(work, "root");
  const kernel = kernelSources(repo, { root });
  const sources = kernel.sources.map((file) => file === path.join(repo, "ZerOS-PRO/Kernel/Init/start.obr")
    ? path.join(repo, "Toolchain/fixtures/kabi-remove-checked.obr") : file);
  const image = path.join(work, "remove.zbin");
  const compilation = spawnSync(resolveObrc(repo), [...sources, ...kernel.modeFlags,
    ...kernel.includes.flatMap((dir) => ["-I", dir]), "-o", image], { cwd: work, encoding: "utf8", timeout: 120000 });
  assert.equal(compilation.status, 0, `${compilation.error ?? ""} ${compilation.stderr} ${compilation.stdout}`);
  const { ZbinRuntime, Nas } = await bundle(`${runtimeSource}
    import { ZerOS as NasRoot } from './ZerOS-PRO/Hardware/Nas/Bootstrap/NasRuntime';
    export const Nas = NasRoot.Hardware.Nas;`);
  await fs.mkdir(root);
  const server = await startServer(root, 0);
  try {
    const store = server.store;
    for (const [name, mode] of [["remote", 0o755], ["public", 0o1777], ["readonly", 0o555], ["blocked", 0o700]]) {
      const made = await store.call({ op: "mkdir", path: `/${name}`, owned: { permission: mode, uid: 0, gid: 0 }, context: "" });
      assert.equal(made.status, 0);
    }
    for (const name of ["remote/file", "public/other", "public/mine", "readonly/file", "race", "new", "timeout", "unsupported"]) {
      const made = await store.call({ op: "open", path: `/${name}`, openMode: 15,
        owned: { permission: 0o600, uid: name === "public/mine" ? 1234 : 0, gid: 0 } });
      assert.equal(made.status, 0);
      assert.equal((await store.call({ op: "write", handle: made.handle, offset: 0, dataBytes: Buffer.from(name) })).status, 0);
      assert.equal((await store.call({ op: "close", handle: made.handle })).status, 0);
    }
    Nas.setNasServiceUrl(`ws://127.0.0.1:${server.port}/fs`);
    const clock = Buffer.alloc(512);
    clock.writeUInt32LE(0x4b4c435a);
    clock.writeUInt32LE(65536, 4);
    const attempts = [];
    async function offer(input, capacity) {
      assert.notEqual(input[0], 7, "unexpected unconditional remove");
      if (input[0] === 22) {
        const op = input[1];
        const { request } = parseNasWireRequest(op, Buffer.from(input.subarray(8)), capacity);
        if (op === 32) {
          attempts.push(request.path);
          assert.ok(request.checks & 4, "pin the target seen during permission checking");
          if (request.path === "/unsupported") return { status: 19, bytes: Buffer.alloc(0) };
          if (request.path === "/race") {
            assert.equal((await store.call({ op: "rename", from: "/new", to: "/race" })).status, 0);
          }
        }
        if (op === 23 && request.path === "/timeout") clock.writeBigUInt64LE(11n, 32);
      }
      return Nas.offerCall(input, capacity);
    }
    let pending;
    const shared = new Map();
    const runtime = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
      extraMappings: [ram(0n, Buffer.alloc(128 * 1024 ** 2)), ram(9663741952n, clock)],
      platform: { platformCall(group, op, args, core) {
        if (group === 1n) {
          if (op === 48n) return 67000000n;
          if ([43n, 44n, 45n, 46n].includes(op)) {
            const [key, value, replacement] = args;
            const old = shared.get(key) ?? 0n;
            if (op === 44n) shared.set(key, value);
            if (op === 45n) {
              if (old !== value) return 1n;
              shared.set(key, replacement);
              return 0n;
            }
            if (op === 46n) shared.set(key, old + value);
            return old;
          }
          assert.ok([7n, 36n, 40n, 41n].includes(op), `unexpected OS service ${op}`);
          return 0n;
        }
        const [port, input, count, output, room] = args;
        assert.deepEqual([group, op, args.length, port], [4n, 5n, 5, 2n]);
        assert.equal(pending, undefined, "submit each NAS offer once");
        const { memory } = core;
        pending = offer(memory.readRange(input, count), Number(room)).then(({ status, bytes }) => {
          if (bytes.length) memory.writeRange(output, BigInt(bytes.length), bytes);
          return status ? -BigInt(status) : BigInt(bytes.length);
        });
        return null;
      } },
    });
    const { core } = runtime.loadExecutable(await fs.readFile(image), { supervisor: true });
    let result;
    for (let slice = 0; slice < 500; slice++) {
      result = core.runSlice(500000);
      if (result.kind === "service-wait") {
        const call = core.pendingPlatformCall;
        assert.ok(call && pending);
        const retry = core.runSlice(1);
        assert.equal(retry.kind, "service-wait");
        assert.equal(retry.state.retired, result.state.retired, "incomplete offer does not retire");
        assert.equal(core.pendingPlatformCall, call, "incomplete offer keeps its CPU identity");
        const completion = await pending;
        pending = undefined;
        core.completePlatformCall(call, completion);
      } else if (result.kind !== "limit" && result.kind !== "yield") break;
    }
    assert.equal(result.kind, "halt", result.fault?.detail ?? result.kind);
    assert.equal(pending, undefined, "NAS offer completion was collected");
    assert.equal(core.getRegister(0), 0n, `failed at stage ${core.getRegister(0)}; Wire 32: ${attempts.join(", ")}`);
    assert.deepEqual(attempts, ["/remote", "/remote/file", "/remote/file", "/remote", "/race", "/unsupported", "/public/mine"]);
    for (const name of ["remote", "public/mine"]) await assert.rejects(fs.stat(path.join(root, name)), { code: "ENOENT" });
    for (const name of ["public/other", "readonly/file", "timeout", "unsupported", "race"]) {
      assert.equal(await fs.readFile(path.join(root, name), "utf8"), name === "race" ? "new" : name);
    }
  } finally {
    Nas.closeNasService();
    await server.close();
  }
});
