import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { kernelSources, kernelZbinArgs } from "./Build/Plan.mjs";
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const scratch = path.resolve(process.env.NAS_TEST_WORK || os.tmpdir());
const compiler = process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");

async function withTemporary(run) {
  await fs.mkdir(scratch, { recursive: true });
  const work = await fs.mkdtemp(path.join(scratch, "nas-handle-"));
  try {
    await run(work);
  } finally {
    await fs.rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

function word(value) {
  const result = Buffer.alloc(8);
  result.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)));
  return result;
}

function text(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([word(bytes.length), bytes]);
}

function bridge(op, ...fields) {
  const header = Buffer.alloc(8);
  header[0] = 22;
  header[1] = op;
  return Buffer.concat([header, ...fields]);
}

function oldPath(value) {
  const field = text(value);
  return Buffer.concat([field.subarray(0, 2), field.subarray(8)]);
}

async function bundleRuntime(work) {
  const bundle = path.join(work, "runtime.mjs");
  await build({
    stdin: {
      contents: `export { ZerOS as Runtime } from "./Nas/Bootstrap/NasRuntime";
        export { ZerOS as Loader } from "./Cpu/Native/ZbinRuntime";
        export { ZerOS as Zxd2 } from "./Expansion/Host/Zxd2Device";
        export { ZerOS as Iommu } from "./Iommu/Host/IommuDevice";`,
      resolveDir: path.join(repo, "ZerOS-PRO/Hardware"),
    },
    bundle: true, platform: "node", format: "esm", outfile: bundle,
  });
  return import(pathToFileURL(bundle).href);
}

test("owned creation publishes guest credentials and never removes a replacement", async () => {
  await withTemporary(async (work) => {
    const { Runtime } = await bundleRuntime(work);
    const nas = Runtime.Hardware.Nas;
    const root = path.join(work, "root");
    const faults = {};
    const started = await startServer(root, 0, { faults });
    const queue = (op, output, ...fields) => nas.queueCall(1, op, 0, fields, output === 0 ? [] : [output]);
    const mkdir = (name, permission, uid, gid, context = "") =>
      queue(27, 0, word(permission), word(uid), word(gid), text(name), text(context));
    const create = (name, mode = 15, output = 8) => queue(28, output, word(mode), word(0o640), word(1001), word(1002), text(name));
    const stat = async (name) => {
      const result = await queue(23, 512, word(-1), text(name));
      assert.equal(result.status, 0);
      return Buffer.from(result.result);
    };
    const credentials = (result) => [32, 40, 48].map((at) => result.readBigUInt64LE(at));
    const label = "user_u:object_r:user_home_t:s0";
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${started.port}/fs`);
      assert.equal((await queue(27, 0, word(0o755), text("/old"), text(label))).status, 1);
      assert.equal((await mkdir("/private", 0o2750, 1001, 2002, label)).status, 0);
      assert.equal((await mkdir("/private/child", 0o700, 1003, 1004)).status, 0);
      const child = await stat("/private/child");
      assert.deepEqual(credentials(child), [0o2700n, 1003n, 2002n]);
      assert.equal(child.subarray(104).toString(), label);
      assert.equal((await create("/private/no-exclusive", 7)).status, 1);
      const small = await create("/private/small", 15, 7);
      assert.deepEqual([small.status, small.detail, small.used], [11, 8, 0]);
      const [first, second] = await Promise.all([
        create("/private/race"),
        started.store.call({ op: "open", path: "/private/race", openMode: 15,
          owned: { permission: 0o640, uid: 1001, gid: 1002 } }),
      ]);
      assert.ok((first.status === 0 && second.status === 11) || (first.status === 17 && second.status === 0));
      const won = await stat("/private/race");
      assert.deepEqual(credentials(won), [0o640n, 1001n, 2002n]);
      assert.equal(won.subarray(104).toString(), label);
      if (first.status === 0) {
        const handle = Buffer.from(first.result).readBigUInt64LE();
        const held = await queue(23, 512, word(handle), text(""));
        assert.deepEqual(credentials(Buffer.from(held.result)), credentials(won));
        assert.equal((await queue(3, 8, word(handle), word(0), word(1), Buffer.from("X"))).status, 0);
        assert.equal((await queue(5, 0, word(handle))).status, 0);
      } else {
        assert.equal((await started.store.call({ op: "write", handle: second.handle, offset: 0, dataBytes: Buffer.from("X") })).status, 0);
        assert.equal((await started.store.call({ op: "close", handle: second.handle })).status, 0);
      }
      assert.equal((await create("/private/race", 31)).status, 17);
      assert.equal(await fs.readFile(path.join(root, "private/race"), "utf8"), "X");
      assert.equal((await mkdir("/private/child", 0o777, 1, 2, label)).status, 17);
      assert.deepEqual(credentials(await stat("/private/child")), credentials(child));
      faults.metadataReplace = Object.assign(new Error("permission denied"), { code: "EACCES" });
      const denied = await create("/private/denied");
      assert.deepEqual([denied.status, denied.used], [14, 0]);
      await assert.rejects(fs.stat(path.join(root, "private/denied")), { code: "ENOENT" });
      delete faults.metadataReplace;
      const readonly = await create("/private/read-only", 13);
      assert.equal(readonly.status, 0);
      const readonlyHandle = Buffer.from(readonly.result).readBigUInt64LE();
      assert.equal((await queue(3, 8, word(readonlyHandle), word(0), word(1), Buffer.from("!"))).status, 9);
      assert.equal((await queue(5, 0, word(readonlyHandle))).status, 0);
      faults.ownedPublish = new Error("before sidecar commit");
      assert.equal((await create("/private/rollback")).status, 14);
      assert.equal((await mkdir("/private/rollback-dir", 0o700, 3, 4)).status, 14);
      for (const name of ["old", "private/no-exclusive", "private/small", "private/rollback", "private/rollback-dir"]) {
        await assert.rejects(fs.stat(path.join(root, name)), { code: "ENOENT" });
      }
      faults.ownedPublish = async () => {
        await fs.rename(path.join(root, "private/raced-out"), path.join(root, "private/moved"));
        await fs.writeFile(path.join(root, "private/raced-out"), "replacement", { flag: "wx" });
        throw new Error("replacement must survive");
      };
      const lost = await create("/private/raced-out");
      assert.deepEqual([lost.status, lost.used], [15, 0]);
      assert.equal(await fs.readFile(path.join(root, "private/raced-out"), "utf8"), "replacement");
      assert.equal((await fs.stat(path.join(root, "private/moved"))).size, 0);
      faults.ownedPublish = async () => {
        await fs.rename(path.join(root, "private/raced-dir"), path.join(root, "private/moved-dir"));
        await fs.mkdir(path.join(root, "private/raced-dir"));
        await fs.writeFile(path.join(root, "private/raced-dir/keep"), "replacement");
        throw new Error("replacement directory must survive");
      };
      assert.equal((await mkdir("/private/raced-dir", 0o700, 3, 4)).status, 15);
      assert.equal(await fs.readFile(path.join(root, "private/raced-dir/keep"), "utf8"), "replacement");
    } finally {
      nas.closeNasService();
      await started.close();
    }
    const restarted = await startServer(root, 0);
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${restarted.port}/fs`);
      assert.deepEqual(credentials(await stat("/private/race")), [0o640n, 1001n, 2002n]);
      assert.equal((await stat("/private/child")).subarray(104).toString(), label);
    } finally {
      nas.closeNasService();
      await restarted.close();
    }
  });
});

test("real ZKABI2 90/91/94 SQ reaches NAS metadata through the shipping kernel", async () => {
  await withTemporary(async (work) => {
    const root = path.join(work, "root");
    const image = path.join(work, "nas-kabi.zbin");
    const target = kernelSources(repo, { root });
    const sources = target.sources.map((source) => source.endsWith(`${path.sep}Init${path.sep}start.obr`)
      ? path.join(repo, "Toolchain/fixtures/nas-handle-kabi.obr") : source);
    const compile = spawnSync(compiler, [...sources, ...kernelZbinArgs,
      ...target.includes.flatMap((dir) => ["-I", dir]), "-o", image], { encoding: "utf8", cwd: work });
    assert.equal(compile.status, 0, `${compile.error ?? ""}\n${compile.stderr}\n${compile.stdout}`);
    const { Runtime, Loader } = await bundleRuntime(work);
    const nas = Runtime.Hardware.Nas;
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, "nasm"), "real", { mode: 0o666 });
    const started = await startServer(root, 0);
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${started.port}/fs`);
      const ram = Buffer.alloc(128 * 1024 * 1024);
      const clock = Buffer.alloc(64);
      clock.writeUInt32LE(0x4b4c435a);
      clock.writeUInt32LE(65536, 4);
      const shared = new Map();
      let pending = null;
      const ops = [];
      const at = Number;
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
      const runtime = new Loader.Hardware.Cpu.ZbinRuntime({
        addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
        extraMappings: [bridge(0n, ram), bridge(9663741952n, clock)],
        platform: {
          platformCall(group, op, args, core) {
            if (group === 1n) {
              if (op === 48n) return 67000000n;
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
            assert.equal(pending, null, 'submit each NAS offer once');
            const [, input, size, reply, capacity] = args;
            const request = core.memory.readRange(input, size);
            ops.push(request[0] === 22 ? request[1] : -request[0]);
            pending = nas.offerCall(request, Number(capacity)).then((result) => {
              if (result.status === 0) core.memory.writeRange(reply, BigInt(result.bytes.length), result.bytes);
              return result.status === 0 ? BigInt(result.bytes.length) : -BigInt(result.status);
            });
            return null;
          },
        },
      });
      const installed = runtime.loadExecutable(await fs.readFile(image), { supervisor: true });
      let result;
      for (let slice = 0; slice < 150; slice += 1) {
        result = installed.core.runSlice(250000);
        if (result.kind === "service-wait") {
          const call = installed.core.pendingPlatformCall;
          assert.ok(call && pending);
          const completion = await pending;
          pending = null;
          installed.core.completePlatformCall(call, completion);
        } else if (result.kind !== "yield" && result.kind !== "limit") break;
      }
      assert.equal(result?.kind, "halt", result?.fault?.detail);
      assert.equal(installed.core.getRegister(0), 0n, JSON.stringify(ops));
      for (const op of [18, 23, 24, 26]) assert.ok(ops.includes(op), `missing NAS op ${op}`);
      assert.equal(await fs.readFile(path.join(root, "nasm"), "utf8"), "real");
    } finally {
      nas.closeNasService();
      await started.close();
    }
  });
});

test("extended metadata over real NAS SQ preserves object identity, binary values and checked publication", async () => {
  await withTemporary(async (work) => {
    const { Runtime } = await bundleRuntime(work);
    const nas = Runtime.Hardware.Nas;
    const root = path.join(work, "root");
    const faults = {};
    const started = await startServer(root, 0, { faults });
    const call = async (op, status, room, ...inputs) => {
      const result = await nas.queueCall(1, op, 0, inputs, room === 0 ? [] : [room]);
      assert.equal(result.status, status, `op ${op}`);
      assert.equal(result.used, result.result.length);
      if (status !== 0) assert.equal(result.used, 0);
      return Buffer.from(result.result);
    };
    const current = (path) => call(23, 0, 512, word(-1), text(path));
    const held = (handle) => call(23, 0, 512, word(handle), text(""));
    const open = async (path, mode) => (await call(1, 0, 8, word(mode), text(path))).readBigUInt64LE();
    const rename = (status, flags, object, stamp, from, to) =>
      call(25, status, 0, word(flags), word(object), word(stamp), text(from), text(to));
    const set = (status, flags, attribute, value) =>
      call(26, status, 0, word(flags), text("/dir/final"), text(attribute), word(value.length), value);
    const label = "user_u:object_r:user_home_t:s0";
    const firstAccess = -8000000000001n;
    const firstModified = 1700000000000000123n;
    const binary = Buffer.from([0, 255, 128, 65, 0]);
    const poison = new Error("sidecar replacement denied");
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${started.port}/fs`);
      faults.metadataReplace = poison;
      await call(27, 14, 0, word(0o750), word(0), word(0), text("/failed"), text(label));
      await assert.rejects(fs.stat(path.join(root, "failed")), { code: "ENOENT" });
      delete faults.metadataReplace;
      await call(27, 0, 0, word(0o750), word(0), word(0), text("/dir"), text(label));
      const directory = await current("/dir");
      assert.equal(directory.readBigUInt64LE(8), 2n);
      assert.equal(directory.readBigUInt64LE(32), 0o750n);
      assert.equal(directory.subarray(104).toString(), label);
      const source = await open("/dir/source", 15);
      const original = await held(source);
      assert.equal(original.subarray(104).toString(), label);
      await call(3, 0, 8, word(source), word(0), word(binary.length), binary);
      await call(4, 0, 0, word(source));
      const oldTarget = await open("/dir/final", 15);
      const oldStat = await held(oldTarget);
      const oldObject = oldStat.readBigUInt64LE();
      const oldModified = oldStat.readBigInt64LE(24);
      await rename(17, 5, 0, 0, "/dir/source", "/dir/final");
      await rename(9, 6, oldObject, oldModified + 1n, "/dir/source", "/dir/final");
      assert.deepEqual(await fs.readFile(path.join(root, "dir/source")), binary);
      assert.deepEqual(await fs.readFile(path.join(root, "dir/final")), Buffer.alloc(0));
      await rename(0, 6, oldObject, oldModified, "/dir/source", "/dir/final");
      await assert.rejects(fs.stat(path.join(root, "dir/source")), { code: "ENOENT" });
      const replacement = await open("/dir/source", 15);
      const update = (status, handle, mask, mode, uid, gid, accessed, modified) =>
        call(24, status, 0, word(handle), word(mask), word(mode), word(uid), word(gid), word(accessed), word(modified), text(""));
      const before = await held(source);
      faults.metadataReplace = poison;
      await update(14, source, 31, 0o641, 7, 9, firstAccess, firstModified);
      assert.deepEqual(await held(source), before);
      delete faults.metadataReplace;
      await update(1, source, 1, 0o641, 7, 0, 0, 0);
      assert.deepEqual(await held(source), before);
      await update(0, source, 31, 0o641, 7, 9, firstAccess, firstModified);
      await update(0, source, 1, 0o604, 0, 0, 0, 0);
      const after = await current("/dir/final");
      assert.deepEqual(await held(source), after);
      assert.deepEqual([0, 24, 32, 40, 48, 56].map((offset) => after.readBigInt64LE(offset)),
        [original.readBigInt64LE(), firstModified, 0o604n, 7n, 9n, firstAccess]);
      assert.equal((await held(replacement)).readBigUInt64LE(32), 0o600n);
      await update(0, oldTarget, 1, 0o400, 0, 0, 0, 0);
      assert.equal((await held(oldTarget)).readBigUInt64LE(), oldObject);
      assert.equal((await held(oldTarget)).readBigUInt64LE(32), 0o400n);
      assert.equal((await current("/dir/final")).readBigUInt64LE(32), 0o604n);
      const attribute = "user.记录";
      await set(1, 0, "security.selinux", Buffer.from([255]));
      assert.equal((await current("/dir/final")).subarray(104).toString(), label);
      await set(26, 2, attribute, binary);
      await set(0, 1, attribute, binary);
      await set(17, 1, attribute, Buffer.from("wrong"));
      faults.metadataReplace = poison;
      await set(14, 2, attribute, Buffer.from("wrong"));
      delete faults.metadataReplace;
      const get = await call(18, 0, 64, text("/dir/final"), text(attribute));
      assert.equal(get.readBigUInt64LE(), 5n);
      assert.deepEqual(get.subarray(8), binary);
      await call(18, 11, 9, text("/dir/final"), text(attribute));
      const list = await call(20, 0, 512, text("/dir/final"));
      assert.equal(list.readBigUInt64LE(), BigInt(list.length - 8));
      assert.ok(list.subarray(8).toString().endsWith(`${attribute}\0`));
      await call(21, 0, 0, text("/dir/final"), text(attribute));
      await call(18, 26, 64, text("/dir/final"), text(attribute));
      await set(0, 0, attribute, binary);
      await call(14, 0, 0, text("/dir"));
      await call(5, 0, 0, word(source));
      await call(23, 9, 256, word(source), text(""));
      assert.deepEqual(await fs.readFile(path.join(root, "dir/final")), binary);
    } finally {
      nas.closeNasService();
      await started.close();
    }
    const restarted = await startServer(root, 0);
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${restarted.port}/fs`);
      const stat = await current("/dir/final");
      assert.equal(stat.readBigInt64LE(24), firstModified);
      assert.equal(stat.readBigUInt64LE(32), 0o604n);
      assert.equal(stat.subarray(104).toString(), label);
      assert.deepEqual((await call(18, 0, 64, text("/dir/final"), text("user.记录"))).subarray(8), binary);
    } finally {
      nas.closeNasService();
      await restarted.close();
    }
  });
});

test("reference NAS persistence over real Offer and ZXD2 frames", async () => {
  await withTemporary(async (work) => {
    const { Runtime } = await bundleRuntime(work);
    const nas = Runtime.Hardware.Nas;
    const root = path.join(work, "root");
    await fs.mkdir(path.join(root, "d"), { recursive: true });
    const faults = {};
    const started = await startServer(root, 0, { faults });
    const offer = (op, cap, ...fields) => nas.offerCall(bridge(op, ...fields), cap);
    const expect = async (request, status = 0) => {
      const reply = await request;
      assert.equal(reply.status, status);
      if (status !== 0) assert.equal(reply.bytes.length, 0);
      return Buffer.from(reply.bytes);
    };
    const fail = new Error("injected device I/O failure");
    const stamp = -1700000000000000123n;
    let object;
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${started.port}/fs`);
      const openInput = Buffer.concat([word(15), text("/unused")]);
      const small = await nas.queueCall(1, 1, 0, [openInput.subarray(0, 3), openInput.subarray(3)], [7]);
      assert.deepEqual([small.status, small.detail, small.used], [11, 8, 0]);
      await assert.rejects(fs.stat(path.join(root, "unused")), { code: "ENOENT" });
      for (const wrong of [Buffer.concat([word(0), oldPath("/unused").subarray(2)]),
        bridge(1, word(15), text("/unused")), Buffer.concat([word(15), text("/unused"), word(0)])]) {
        const rejected = await nas.queueCall(1, 1, 0, [wrong], [8]);
        assert.deepEqual([rejected.status, rejected.used], [1, 0]);
      }
      await assert.rejects(fs.stat(path.join(root, "unused")), { code: "ENOENT" });
      await expect(offer(1, 8, word(1), text("/missing")), 2);
      await expect(offer(1, 8, word(8 | 2), text("/missing")), 13);
      await expect(offer(1, 8, word(16 | 1), text("/missing")), 13);
      await expect(offer(1, 8, word(15), word(8), Buffer.from("/bad")), 13);
      const opened = await expect(offer(1, 8, word(15), text("/data")));
      const handle = opened.readBigUInt64LE();
      const write = Buffer.alloc(16);
      write[0] = 16;
      write.writeUInt16LE(Number(handle), 6);
      assert.equal((await expect(nas.offerCall(Buffer.concat([write, Buffer.from("abcdef")]), 8))).readBigUInt64LE(), 6n);
      const malformedWrite = await nas.queueCall(1, 3, 0, [word(handle), word(0), word(4), Buffer.from("BAD")], [8]);
      assert.deepEqual([malformedWrite.status, malformedWrite.used], [1, 0]);
      const smallWrite = await nas.queueCall(1, 3, 0, [word(handle), word(0), word(3), Buffer.from("BAD")], [7]);
      assert.deepEqual([smallWrite.status, smallWrite.used, smallWrite.detail], [11, 0, 8]);
      assert.deepEqual(Buffer.from((await nas.readHandle(Number(handle), 0, 6)).bytes), Buffer.from("abcdef"));
      await expect(offer(1, 8, word(31), text("/data")), 11);
      assert.equal(await fs.readFile(path.join(root, "data"), "utf8"), "abcdef");
      const before = await expect(offer(22, 56, word(handle)));
      object = before.readBigUInt64LE();
      assert.ok(object > 0n);
      assert.equal(before.readBigUInt64LE(32), 0o600n);
      await expect(offer(12, 0, word(0o10000), word(41), word(73), word(stamp), text("/data")), 13);
      faults.metadataReplace = fail;
      await expect(offer(12, 0, word(0o640), word(41), word(73), word(stamp), text("/data")), 8);
      await expect(offer(1, 8, word(15), text("/failed-create")), 8);
      assert.deepEqual(await expect(offer(22, 56, word(handle))), before);
      await assert.rejects(fs.stat(path.join(root, "failed-create")), { code: "ENOENT" });
      delete faults.metadataReplace;
      const rename = Buffer.concat([word(8), oldPath("/data"), oldPath("/d/moved")]);
      await expect(nas.offerCall(rename, 0));
      await fs.writeFile(path.join(root, "data"), "replacement");
      faults.resize = fail;
      await expect(offer(13, 0, word(handle), word(3)), 8);
      assert.equal(await fs.readFile(path.join(root, "d/moved"), "utf8"), "abcdef");
      delete faults.resize;
      await expect(offer(13, 0, word(handle), word(3)));
      assert.deepEqual(Buffer.from((await nas.readHandle(Number(handle), 0, 6)).bytes), Buffer.from("abc"));
      const expanded = await nas.queueCall(1, 13, 0, [Buffer.concat([word(handle), word(6)])], []);
      assert.equal(expanded.status, 0);
      assert.deepEqual(Buffer.from((await nas.readHandle(Number(handle), 0, 6)).bytes), Buffer.from([97, 98, 99, 0, 0, 0]));
      await expect(offer(12, 0, word(0o640), word(41), word(73), word(stamp), text("/d/moved")));
      const held = await expect(offer(22, 56, word(handle)));
      assert.deepEqual([0, 8, 16, 24, 32, 40, 48].map((at) => held.readBigInt64LE(at)),
        [object, 1n, 6n, stamp, 0o640n, 41n, 73n]);
      faults.sync = fail;
      await expect(offer(4, 0, word(handle)), 8);
      const close = Buffer.concat([Buffer.from([3, 0]), word(handle).subarray(0, 6)]);
      await expect(nas.offerCall(close, 0), 8);
      assert.deepEqual(await expect(offer(22, 56, word(handle))), held);
      delete faults.sync;
      await expect(offer(4, 0, word(handle)));
      faults.syncdir = fail;
      await expect(offer(14, 0, text("/d")), 8);
      delete faults.syncdir;
      await expect(offer(14, 0, text("/d")));
      await expect(offer(14, 0, text("/")));
      await expect(offer(14, 0, text("/d/moved")), 3);
      await expect(nas.offerCall(close, 0));
      const readOnly = (await expect(offer(1, 8, word(1), text("/d/moved")))).readBigUInt64LE();
      assert.notEqual(readOnly, handle);
      await expect(offer(22, 56, word(handle)), 5);
      await expect(offer(13, 0, word(readOnly), word(0)), 5);
      assert.equal(await fs.readFile(path.join(root, "data"), "utf8"), "replacement");
      assert.deepEqual(await fs.readFile(path.join(root, "d/moved")), Buffer.from([97, 98, 99, 0, 0, 0]));

      await fs.writeFile(path.join(root, "old"), "old object");
      const old = (await expect(offer(1, 8, word(1), text("/old")))).readBigUInt64LE();
      const oldMeta = await expect(offer(22, 56, word(old)));
      await fs.writeFile(path.join(root, "new"), "new");
      assert.equal((await started.store.call({ op: "rename", from: "/new", to: "/old" })).status, 0);
      const replacement = (await expect(offer(1, 8, word(1), text("/old")))).readBigUInt64LE();
      assert.notEqual((await expect(offer(22, 56, word(replacement)))).readBigUInt64LE(), oldMeta.readBigUInt64LE());
      assert.deepEqual(await expect(offer(22, 56, word(old))), oldMeta);
      assert.equal(Buffer.from((await nas.readHandle(Number(old), 0, 16)).bytes).toString(), "old object");
    } finally {
      nas.closeNasService();
      await started.close();
    }
    const reopened = await startServer(root, 0);
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${reopened.port}/fs`);
      const handle = (await expect(offer(1, 8, word(1), text("/d/moved")))).readBigUInt64LE();
      const persisted = await expect(offer(22, 56, word(handle)));
      assert.deepEqual([persisted.readBigUInt64LE(), persisted.readBigInt64LE(24), persisted.readBigUInt64LE(32)],
        [object, stamp, 0o640n]);
    } finally {
      nas.closeNasService();
      await reopened.close();
    }
  });
});

test("ZBIN executes the kernel NAS interfaces with byte-addressed paths", async () => {
  await withTemporary(async (work) => {
    const image = path.join(work, "nas.zbin");
    const compile = spawnSync(compiler, [
      path.join(repo, "Toolchain/fixtures/nas-handle.obr"),
      "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
      "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
      "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
      "--freestanding", "-o", image,
    ], { encoding: "utf8", cwd: work });
    assert.equal(compile.status, 0, `${compile.error ?? ""}\n${compile.stderr}\n${compile.stdout}`);
    const bytes = await fs.readFile(image);
    assert.equal(bytes.subarray(0, 4).toString(), "ZBIN");
    const { Runtime, Loader } = await bundleRuntime(work);
    const nas = Runtime.Hardware.Nas;
    const root = path.join(work, "root");
    const started = await startServer(root, 0);
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${started.port}/fs`);
      const ramStart = 99565384n;
      const ram = Buffer.alloc(88 + 8192 + 65536 + 1048592);
      const operations = [];
      let pending = null;
      const runtime = new Loader.Hardware.Cpu.ZbinRuntime({
        /* The system-image memory bridge takes machine byte addresses, like CpuRuntime. */
        extraMappings: [{ kind: "bridge", start: ramStart, length: BigInt(ram.length),
          readable: true, writable: true, executable: false,
          read: (offset, width) => Buffer.concat([ram.subarray(Number(offset), Number(offset) + width), Buffer.alloc(8 - width)]).readBigUInt64LE(),
          write: (offset, value, width) => word(value).copy(ram, Number(offset), 0, width),
          readBytes: (offset, length) => ram.subarray(Number(offset), Number(offset + length)),
          writeBytes: (offset, value) => ram.set(value, Number(offset)),
        }],
        platform: {
          platformCall(group, op, args, core) {
            assert.deepEqual([group, op, args.length], [4n, 5n, 5]);
            const [port, ask, size, reply, capacity] = args;
            assert.equal(port, 2n);
            assert.equal(ask % 8n, 0n);
            assert.equal(reply % 8n, 0n);
            assert.equal(pending, null, 'submit each NAS offer once');
            const request = core.memory.readRange(ask, size, { allowDevice: true });
            operations.push(request[0] === 22 ? request[1] : -request[0]);
            pending = nas.offerCall(request, Number(capacity)).then((answer) => {
              if (answer.status !== 0) return -BigInt(answer.status);
              core.memory.writeRange(reply, BigInt(answer.bytes.length), answer.bytes, { allowDevice: true });
              return BigInt(answer.bytes.length);
            });
            return null;
          },
        },
      });
      const installed = runtime.loadExecutable(bytes, { supervisor: true });
      let result;
      for (let slice = 0; slice < 32; slice += 1) {
        result = installed.core.runSlice(50000);
        if (result.kind === "service-wait") {
          const call = installed.core.pendingPlatformCall;
          assert.ok(call && pending);
          const completion = await pending;
          pending = null;
          installed.core.completePlatformCall(call, completion);
        } else if (result.kind !== "yield") break;
      }
      assert.equal(result?.kind, "halt", JSON.stringify(result, (_, value) => typeof value === "bigint" ? String(value) : value));
      assert.equal(installed.core.getRegister(0), 0n);
      assert.deepEqual(operations, [27, 28, 22, 13, 12, 22, -16, -19, -18, 12, 23, 4, -3, 22, 14]);
      const directory = await started.store.call({ op: "statExtended", path: "/d" });
      assert.deepEqual([directory.mode, directory.uid, directory.gid, directory.context], [0o700, 1234, 4567, "public"]);
      assert.deepEqual(await fs.readFile(path.join(root, "c2")), Buffer.from([0, 0, 255, 128, 0]));
    } finally {
      nas.closeNasService();
      await started.close();
    }
  });
});

test("compiled zxd2Init reaches the isolated NAS through the real BAR, queue and IOMMU", async () => {
  await withTemporary(async (work) => {
    const image = path.join(work, "zxd2.zbin");
    const drv = path.join(repo, "ZerOS-PRO/Kernel/Drv");
    const compile = spawnSync(compiler, [
      path.join(repo, "Toolchain/fixtures/nas-handle-zxd2.obr"), path.join(drv, "zxd2.obr"),
      "-I", drv,
      "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
      "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
      "--freestanding", "-o", image,
    ], { encoding: "utf8", cwd: work });
    assert.equal(compile.status, 0, `${compile.error ?? ""}\n${compile.stderr}\n${compile.stdout}`);
    const { Runtime, Loader, Zxd2, Iommu } = await bundleRuntime(work);
    const nas = Runtime.Hardware.Nas;
    const root = path.join(work, "root");
    const kernel = Buffer.alloc(1024 * 1024 + 37, 0x31);
    kernel.write("ZBIN");
    await fs.mkdir(path.join(root, "kernel"), { recursive: true });
    await fs.writeFile(path.join(root, "kernel/start"), kernel);
    const started = await startServer(root, 0);
    try {
      nas.setNasServiceUrl(`ws://127.0.0.1:${started.port}/fs`);
      const witness = Buffer.alloc(4096);
      const pendingIrqs = new Set();
      const operations = [];
      const device = Zxd2.Hardware.Expansion.createZxd2Device({
        iommu: Iommu.Hardware.Iommu.createIommuDevice(),
        onLevel(line, active) {
          if (active) pendingIrqs.add(line - 22);
          else pendingIrqs.delete(line - 22);
        },
        async queue(queue, op, object, inputs, outputs) {
          const reply = await nas.queueCall(queue, op, object, inputs, outputs);
          operations.push({ queue, op, input: Buffer.concat(inputs), outputs, status: reply.status, used: reply.used });
          return reply;
        },
      });
      const mmioRead = (offset) => {
        const hit = device.read(offset, 32);
        assert.ok(hit.ok, hit.fault);
        return BigInt(hit.value >>> 0);
      };
      const mmioWrite = (offset, value) => {
        const hit = device.write(offset, 32, Number(value & 0xffffffffn));
        assert.ok(hit.ok, hit.fault);
      };
      const runtime = new Loader.Hardware.Cpu.ZbinRuntime({
        extraMappings: [
          { kind: "bridge", start: 78755000n, length: BigInt(witness.length),
            readable: true, writable: true,
            read: (offset) => witness.readBigUInt64LE(Number(offset)),
            write: (offset, value) => witness.writeBigUInt64LE(BigInt.asUintN(64, value), Number(offset)) },
          { kind: "bridge", start: 9663938560n, length: 65536n, readable: true, writable: true,
            read(offset, width) {
              const at = Number(offset);
              return width === 8 ? mmioRead(at) | (mmioRead(at + 4) << 32n) : mmioRead(at);
            },
            write(offset, value, width) {
              const at = Number(offset);
              mmioWrite(at, value);
              if (width === 8) mmioWrite(at + 4, value >> 32n);
            } },
        ],
        platform: {
          platformCall(group, op, args) {
            assert.equal(group, 1n);
            assert.equal(args.length, 1);
            if (op === 18n) return 0n;
            assert.equal(op, 33n);
            return null;
          },
        },
      });
      const installed = runtime.loadExecutable(await fs.readFile(image), { supervisor: true });
      let result;
      for (let slice = 0; slice < 120; slice += 1) {
        result = installed.core.runSlice(50000);
        if (result.kind === "service-wait") {
          const call = installed.core.pendingPlatformCall;
          assert.ok(call, 'pending supervisor dwell');
          await device.settle();
          /* Deliver the IRQ witness and consume the CQ like the boot interrupt handler. */
          for (const queue of [...pendingIrqs]) {
            const registers = 256 + queue * 40;
            mmioWrite(registers + 4, mmioRead(registers + 8));
            witness.writeBigUInt64LE(1n, 0);
          }
          installed.core.completePlatformCall(call, 0n);
        } else if (result.kind !== "yield") break;
      }
      assert.equal(result?.kind, "halt", result?.fault?.detail);
      assert.equal(BigInt.asIntN(64, installed.core.getRegister(0)), 0n,
        JSON.stringify(operations.map(({ queue, op, status, used }) => ({ queue, op, status, used }))));
      assert.deepEqual(operations.filter(({ queue, op }) => queue !== 0 && op === 1).map(({ input }) => input),
        Array(2).fill(Buffer.concat([word(1), text("/kernel/start")])));
      assert.ok(operations.some(({ op, used }) => op === 22 && used === 56));
      assert.equal(witness.readBigUInt64LE(8 * 8), BigInt(kernel.length));
      assert.equal(witness.readBigUInt64LE(9 * 8), 0x4e49425an);
    } finally {
      nas.closeNasService();
      await started.close();
    }
  });
});
