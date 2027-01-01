import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { kernelSources, kernelZbinArgs, resolveObrc } from "./Build/Plan.mjs";
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";
import { createStore } from "../ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs";
import { ImageCacheMetadataName, PrivateMetadataName } from "../ZerOS-PRO/Hardware/Nas/Server/nas-private.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const scratch = path.resolve(process.env.ZEROS_TEST_TMP?.trim() || os.tmpdir());
const compiler = resolveObrc(repo);

function word(value) {
  const body = Buffer.alloc(8);
  body.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)));
  return body;
}

const empty = Buffer.alloc(0);
const counted = (value) => Buffer.concat([word(value.length), value]);
const input = (action, uid, scope = empty, value = empty) => Buffer.concat([word(action), word(uid), counted(scope), counted(value)]);
const offer = (body) => Buffer.concat([Buffer.from([22, 29, 0, 0, 0, 0, 0, 0]), body]);
const equalBytes = (a, b) => assert.ok(Buffer.from(a).equals(b), "private data mismatch");

async function isolated(run) {
  await fs.mkdir(scratch, { recursive: true });
  const work = await fs.mkdtemp(path.join(scratch, "private-"));
  const root = path.join(work, "volume");
  const bundle = path.join(work, "runtime.mjs");
  await fs.mkdir(root);
  try {
    await build({ stdin: { contents: `export { ZerOS as Runtime } from "./Nas/Bootstrap/NasRuntime";
      export { ZerOS as Loader } from "./Cpu/Native/ZbinRuntime";`, resolveDir: path.join(repo, "ZerOS-PRO/Hardware") },
      bundle: true, platform: "node", format: "esm", outfile: bundle });
    const { Runtime, Loader } = await import(pathToFileURL(bundle).href);
    const nas = Runtime.Hardware.Nas;
    const faults = {};
    async function session(body) {
      const server = await startServer(root, 0, { faults });
      const connect = (authorized) => nas.setNasServiceUrl(`ws://127.0.0.1:${server.port}/fs`,
        authorized ? server.issueSupervisorProtocol() : undefined);
      try {
        connect(true);
        await body(server, connect);
      } finally {
        nas.closeNasService();
        await server.close();
      }
    }
    await run({ work, root, nas, session, faults, Loader });
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

test("private metadata: authorization, exact binary names, isolation and atomic storage", async () => {
  await isolated(async ({ root, nas, session, faults }) => {
    const name = Buffer.from([0, 255, 0]);
    const payload = Buffer.from([128, 0, 255]);
    const request = async (body, expected, capacity = 4104) => {
      const result = await nas.queueCall(1, 29, 0, [body.subarray(0, 10), body.subarray(10)], capacity ? [capacity] : []);
      assert.equal(result.status, expected);
      if (expected !== 0) assert.equal(result.used, 0);
      return result;
    };
    const read = input(1, 77, name);
    const write = input(2, 77, name, payload);
    const target = path.join(root, PrivateMetadataName);
    await session(async (server, connect) => {
      connect(false);
      await request(write, 3);
      assert.equal((await nas.offerCall(offer(write), 8)).status, 17);
      const address = `ws://127.0.0.1:${server.port}/fs`;
      const once = server.issueSupervisorProtocol();
      nas.setNasServiceUrl(address, once);
      await request(input(0, 77), 0);
      nas.setNasServiceUrl(address, once);
      assert.notEqual((await nas.offerCall(offer(read), 4104)).status, 0);
      connect(false);
      await request(read, 3);
      connect(true);
      equalBytes((await request(input(0, 77), 0)).result, word(0));
      for (const malformed of [write.subarray(0, -1), Buffer.concat([write, word(0)]), input(0, 77, name),
        input(2, 77, name), input(1, 77, name, payload), input(3, 77), input(4, 77), input(1, -1, name),
        input(2, 77, Buffer.alloc(4097), payload), input(2, 77, name, Buffer.alloc(4097))]) {
        await request(malformed, 1);
      }
      assert.equal((await request(write, 11, 7)).detail, 8);
      await request(read, 10);
      equalBytes((await request(write, 0)).result, word(0));
      await request(input(1, 78, name), 10);
      await request(input(1, 77, name.subarray(0, 2)), 10);
      assert.equal((await request(read, 11, 8)).detail, 11);
      equalBytes((await request(read, 0)).result, counted(payload));
      faults.privateRecordReplace = new Error("injected");
      await request(input(3, 77, name), 14);
      delete faults.privateRecordReplace;
      equalBytes((await request(read, 0)).result, counted(payload));
      faults.privateRecordDirectory = new Error("injected");
      await request(input(2, 77, name, Buffer.alloc(4096, 3)), 15);
      delete faults.privateRecordDirectory;
      equalBytes((await request(read, 0)).result, counted(Buffer.alloc(4096, 3)));
      const list = await server.store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 4096 });
      assert.deepEqual([list.status, list.total], [0, 0]);
      const alias = path.join(root, "ordinary");
      await fs.link(target, alias);
      try {
        for (const candidate of [`/${PrivateMetadataName}`, `/${PrivateMetadataName.toUpperCase()}`,
          "/ordinary", `/./${PrivateMetadataName}.tmp-1`]) {
          const opened = await server.store.call({ op: "open", path: candidate, openMode: 1 });
          assert.notEqual(opened.status, 0);
          const raw = Buffer.from(candidate);
          const legacyPath = Buffer.alloc(10 + raw.length);
          legacyPath[0] = 2;
          legacyPath.writeUInt16LE(raw.length, 8);
          raw.copy(legacyPath, 10);
          const openedLegacy = await nas.offerCall(legacyPath, 2);
          assert.notEqual(openedLegacy.status, 0);
          assert.equal(openedLegacy.bytes.length, 0);
          assert.notEqual((await server.store.call({ op: "getxattr", path: candidate, name: "user.any" })).status, 0);
          assert.notEqual((await server.store.call({ op: "rename", from: candidate, to: "/export" })).status, 0);
        }
        await request(read, 14);
        const names = await server.store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 4096 });
        assert.equal(names.total, 0);
      } finally {
        await fs.unlink(alias);
      }
    });
    await session(async () => {
      equalBytes((await request(read, 0)).result, counted(Buffer.alloc(4096, 3)));
      const second = createStore(root, { supervisor: true });
      try {
        const large = Buffer.alloc(4096, 0xee);
        const [, committed] = await Promise.all([
          request(input(2, 77, name, payload), 0),
          second.call({ op: "privateRecord", action: 2, uid: 78, scope: large, value: large }),
        ]);
        assert.equal(committed.status, 0);
        equalBytes((await request(input(1, 78, large), 0)).result, counted(large));
        equalBytes((await request(read, 0)).result, counted(payload));
      } finally {
        await second.closeAll();
      }
      for (let i = 1; i <= 7; i++) await request(input(2, 77, word(i), payload), 0);
      await request(input(2, 77, word(8), payload), 6);
      await request(write, 0);
      await request(input(2, 78, name, payload), 0);
      await request(input(3, 77, name), 0);
      await request(input(3, 77, name), 10);
      await request(read, 10);
      equalBytes((await request(input(1, 78, name), 0)).result, counted(payload));
      const good = await fs.readFile(target);
      for (const damaged of [good.subarray(0, -2), Buffer.from("{}"), Buffer.from(good.toString().replace('"uid":77', '"uid":76'))]) {
        await fs.writeFile(target, damaged);
        await request(write, 14);
        equalBytes(await fs.readFile(target), damaged);
      }
    });
  });
});

test("image cache is supervisor-only, independently bounded and durable", async () => {
  await isolated(async ({ root, nas, session, faults }) => {
    const uid = 77;
    const scope = (id, fingerprint = 1) => Buffer.concat([Buffer.alloc(32, fingerprint), Buffer.from([id])]);
    const payload = Buffer.from([0, 255, 0]);
    const updated = Buffer.from([128, 0]);
    const cachePath = path.join(root, ImageCacheMetadataName);
    const recordPath = path.join(root, PrivateMetadataName);
    const request = async (body, expected, capacity = 4104) => {
      const result = await nas.queueCall(1, 29, 0, [body], [capacity]);
      assert.equal(result.status, expected);
      if (expected !== 0) assert.equal(result.used, 0);
      return result;
    };

    await session(async (server, connect) => {
      connect(false);
      await request(input(4, uid, scope(0)), 3);
      await request(input(5, uid, scope(0), payload), 3);
      assert.equal((await nas.offerCall(offer(input(5, uid, scope(0), payload)), 8)).status, 17);
      await assert.rejects(fs.lstat(cachePath), { code: "ENOENT" });
      connect(true);
      for (const malformed of [input(4, uid), input(4, uid, Buffer.alloc(32)), input(4, uid, scope(0), payload),
        input(5, uid, Buffer.alloc(32), payload), input(5, uid, scope(0)),
        input(5, uid, Buffer.alloc(4097), payload), input(5, uid, scope(0), Buffer.alloc(4097))]) {
        await request(malformed, 1);
      }
      await request(input(5, uid, scope(0), payload), 11, 7);
      await request(input(4, uid, scope(0)), 10);
      equalBytes((await request(input(5, uid, scope(0), payload), 0)).result, word(0));
      await request(input(1, uid, scope(0)), 10);
      for (let i = 0; i < 8; i++) await request(input(2, uid, scope(i), payload), 0);
      await request(input(2, uid, scope(8), payload), 6);
      const ordinary = await fs.readFile(recordPath);
      for (let i = 1; i < 8; i++) await request(input(5, uid, scope(i), payload), 0);
      await request(input(5, uid + 1, scope(1), payload), 0);
      await request(input(5, uid, scope(0), updated), 0);
      await request(input(4, uid, scope(1)), 0);
      await request(input(5, uid, scope(8, 2), payload), 0);
      await request(input(4, uid, scope(1)), 10);
      await request(input(4, uid, scope(8, 1)), 10);
      const large = Buffer.alloc(4096, 3);
      await request(input(5, uid + 2, large, large), 0);
      equalBytes((await request(input(4, uid + 2, large), 0)).result, counted(large));
      equalBytes((await request(input(4, uid + 1, scope(1)), 0)).result, counted(payload));
      equalBytes((await request(input(4, uid, scope(0)), 0)).result, counted(updated));
      assert.equal((await request(input(4, uid, scope(0)), 11, 8)).detail, 10);
      equalBytes(await fs.readFile(recordPath), ordinary);

      const alias = path.join(root, "cache-alias");
      await fs.link(cachePath, alias);
      try {
        const names = await server.store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 4096 });
        assert.deepEqual([names.status, names.total], [0, 0]);
        for (const candidate of [ImageCacheMetadataName, ImageCacheMetadataName.toUpperCase(),
          `${ImageCacheMetadataName}.tmp-1`, "cache-alias"]) {
          const opened = await server.store.call({ op: "open", path: `/${candidate}`, openMode: 1 });
          assert.notEqual(opened.status, 0);
          assert.notEqual((await server.store.call({ op: "rename", from: `/${candidate}`, to: "/export" })).status, 0);
        }
        if (process.platform === "win32") {
          const opened = await server.store.call({ op: "open", path: `/${ImageCacheMetadataName}. `, openMode: 1 });
          assert.notEqual(opened.status, 0);
        }
        await request(input(4, uid, scope(0)), 14);
        await request(input(5, uid, scope(0), payload), 14);
      } finally {
        await fs.unlink(alias);
      }

      faults.privateRecordReplace = new Error("injected");
      await request(input(5, uid, scope(0), payload), 14);
      delete faults.privateRecordReplace;
      equalBytes((await request(input(4, uid, scope(0)), 0)).result, counted(updated));
      faults.privateRecordDirectory = new Error("injected");
      await request(input(5, uid, scope(0), payload), 15);
      delete faults.privateRecordDirectory;
    });

    await session(async () => {
      equalBytes((await request(input(4, uid, scope(0)), 0)).result, counted(payload));
      await request(input(4, uid, scope(1)), 10);
      const damaged = Buffer.from("{}\n");
      await fs.writeFile(cachePath, damaged);
      await request(input(4, uid, scope(0)), 14);
      await request(input(5, uid, scope(0), updated), 14);
      equalBytes(await fs.readFile(cachePath), damaged);
      equalBytes((await request(input(1, uid, scope(0)), 0)).result, counted(payload));
    });
  });
});

test("ZCP3 private receiver gathers real SQ vectors, derives uid and denies restricted subjects", async () => {
  await isolated(async ({ root, work, Loader, nas, session }) => {
    const target = kernelSources(repo, { root });
    const fixture = path.join(repo, "Toolchain/fixtures/nas-private.obr");
    const image = path.join(work, "receiver.zbin");
    const sources = target.sources.map((file) => file.endsWith(`${path.sep}Init${path.sep}start.obr`) ? fixture : file);
    const compile = spawnSync(compiler, [...sources, ...kernelZbinArgs,
      ...target.includes.flatMap((dir) => ["-I", dir]), "-o", image], { cwd: work, encoding: "utf8" });
    assert.equal(compile.status, 0, `${compile.error ?? ""}\n${compile.stderr}`);
    await session(async () => {
      const at = Number;
      const ram = Buffer.alloc(128 * 1024 * 1024);
      const clock = Buffer.alloc(64);
      clock.writeUInt32LE(0x4b4c435a);
      clock.writeUInt32LE(65536, 4);
      function bridge(start, data) {
        return { kind: "bridge", start, length: BigInt(data.length), readable: true, writable: true,
          read: (offset, width) => width === 8 ? data.readBigUInt64LE(at(offset)) : BigInt(data.readUIntLE(at(offset), width)),
          write(offset, value, width) { word(value).copy(data, at(offset), 0, width); },
          readBytes: (offset, length) => Uint8Array.from(data.subarray(at(offset), at(offset) + Number(length))),
          writeBytes: (offset, bytes) => data.set(bytes, at(offset)),
          fillBytes: (offset, length, byte) => data.fill(byte, at(offset), at(offset) + Number(length)),
          moveBytes(from, to, length) { data.copyWithin(at(to), at(from), at(from) + Number(length)); return true; },
        };
      }
      let pending = null;
      const subjects = [];
      let measurements = 0;
      const publishers = [];
      const shared = new Map();
      const runtime = new Loader.Hardware.Cpu.ZbinRuntime({
        addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
        extraMappings: [bridge(0n, ram), bridge(9663741952n, clock)],
        platform: { platformCall(group, op, args, core) {
          if (group === 1n) {
            if (op === 51n) {
              const [target, action, address, dest, length] = args;
              assert.deepEqual([target, action, address, length], [4n, 6n, 0n, 32n]);
              measurements++;
              if (measurements === 5) return -116n;
              core.memory.writeRange(dest, 32n, Buffer.alloc(32, measurements === 4 ? 42 : 41));
              return 32n;
            }
            if (op >= 43n && op <= 46n) {
              const [key, value, replacement] = args;
              const old = shared.get(key) ?? 0n;
              if (op === 44n) { shared.set(key, value); return 0n; }
              if (op === 45n) {
                if (old !== value) return 1n;
                shared.set(key, replacement);
                return 0n;
              }
              if (op === 46n) shared.set(key, BigInt.asUintN(64, old + value));
              return old;
            }
            assert.ok([7n, 36n, 40n, 41n].includes(op), `unexpected OS service ${op}`);
            return 0n;
          }
          assert.deepEqual([group, op, args.length, args[0]], [4n, 5n, 5, 2n]);
          assert.equal(pending, null, 'submit each private NAS offer once');
          const [, input, size, output, capacity] = args;
          const body = core.memory.readRange(input, size);
          assert.equal(body[0], 22);
          assert.equal(body[1], 29);
          subjects.push(Number(Buffer.from(body).readBigUInt64LE(16)));
          if (Buffer.from(body).readBigUInt64LE(8) >= 4n) {
            assert.equal(Buffer.from(body).readBigUInt64LE(24), 35n);
            const scope = body.subarray(32, 67);
            assert.ok(scope.subarray(0, 32).every(byte => byte === scope[0]));
            equalBytes(scope.subarray(32), Buffer.from([1, 255, 0]));
            publishers.push(scope[0]);
          }
          pending = nas.offerCall(body, Number(capacity)).then((answer) => {
            if (answer.status === 0) core.memory.writeRange(output, BigInt(answer.bytes.length), answer.bytes);
            return answer.status === 0 ? BigInt(answer.bytes.length) : -BigInt(answer.status);
          });
          return null;
        } },
      });
      const installed = runtime.loadExecutable(await fs.readFile(image), { supervisor: true });
      let result;
      for (let step = 0; step < 150; step++) {
        result = installed.core.runSlice(250000);
        if (result.kind === "service-wait") {
          const call = installed.core.pendingPlatformCall;
          assert.ok(call && pending);
          const completion = await pending;
          pending = null;
          installed.core.completePlatformCall(call, completion);
        } else if (result.kind !== "yield" && result.kind !== "limit") break;
      }
      assert.equal(result.kind, "halt", result.fault?.detail);
      assert.equal(installed.core.getRegister(0), 0n);
      assert.deepEqual(subjects, [1201, 1201, 1201, 1201, 1203, 1201, 1201, 1201, 1201, 1201, 1201, 1201]);
      assert.equal(measurements, 5);
      assert.deepEqual(publishers, [41, 41, 41, 42]);
    });
  });
});
