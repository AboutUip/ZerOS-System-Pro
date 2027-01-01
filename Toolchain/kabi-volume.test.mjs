import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { kernelSources, kernelZbinArgs, resolveObrc } from "./Build/Plan.mjs";
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";
import { decodeFrame, encodeFrame, NasFrameKindQueue } from "../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs";
import { decodeRemoteCompletion, encodeRemoteSubmit } from "../ZerOS-PRO/Hardware/Motherboard/Slot/Expansion/zxd2-wire.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const scratch = process.env.NAS_TEST_WORK ?? os.tmpdir();

async function isolated(run) {
  const work = await fs.mkdtemp(path.join(scratch, "kabi-volume-"));
  try {
    const root = path.join(work, process.platform === "linux" ? "root $() ' 容量" : "root");
    await fs.mkdir(root);
    await run(root, work);
  } finally {
    await fs.rm(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

function word(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)));
  return bytes;
}

function text(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([word(bytes.length), bytes]);
}

async function available(root) {
  if (process.platform === "linux") {
    /* Independent check: GNU df reports caller-available bytes directly. */
    const stdout = execFileSync("/usr/bin/df", ["--block-size=1", "--output=avail", "--", root], {
      encoding: "utf8", env: { LC_ALL: "C" }, timeout: 2000, maxBuffer: 4096,
    });
    const lines = stdout.trimEnd().split("\n");
    assert.equal(lines.length, 2);
    assert.match(lines[1], /^ *[0-9]+$/);
    return BigInt(lines[1]);
  }
  const stat = await fs.statfs(root, { bigint: true });
  const unit = stat.frsize ?? (process.platform === "win32" ? stat.bsize : undefined);
  return unit > 0n ? stat.bavail * unit : null;
}

function withinSample(availableBytes, before, after) {
  assert.ok(availableBytes >= (before < after ? before : after) && availableBytes <= (before > after ? before : after),
    `available ${availableBytes} B outside host samples ${before} B and ${after} B`);
}

async function connect(port) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/fs`);
  socket.binaryType = "arraybuffer";
  await once(socket, "open");
  let tag = 0n;
  return {
    close: () => socket.close(),
    async submit(op, room, inputs = [], object = 0n) {
      tag += 1n;
      const response = once(socket, "message");
      const submit = encodeRemoteSubmit({ endpoint: 1n, generation: 1n, queue: 1n, tag, op, object }, inputs, [room]);
      socket.send(encodeFrame(NasFrameKindQueue, tag, submit));
      const [event] = await response;
      const frame = decodeFrame(Buffer.from(event.data));
      assert.equal(frame.tag, tag);
      const { cq, result } = decodeRemoteCompletion(frame.payload);
      return { status: Number(cq.status), detail: Number(cq.detail), result };
    },
  };
}

test("NAS Wire 30/31 sample the isolated volume and its open objects", { timeout: 30000 }, async (t) => {
  await isolated(async (root) => {
    const faults = {};
    const server = await startServer(root, 0, { faults });
    try {
      const primary = await connect(server.port);
      const other = await connect(server.port);
      try {
        const rootStat = await fs.statfs(root, { bigint: true });
        const initial = await primary.submit(30, 16);
        assert.equal(initial.status, await available(root) === null ? 2 : 0);
        if (initial.status === 0) assert.equal(Buffer.from(initial.result).readBigUInt64LE(), 0n);

        const file = path.join(root, "file");
        const dir = path.join(root, "dir");
        const empty = path.join(root, "empty");
        const privateFile = path.join(root, ".zeros-private.json");
        await fs.mkdir(dir);
        await fs.writeFile(empty, "");
        await fs.writeFile(file, Buffer.alloc(8192, 33));
        await fs.writeFile(privateFile, "private fixture");
        await fs.link(privateFile, path.join(dir, "private-alias"));
        await fs.link(file, path.join(dir, "file-alias"));
        if (process.platform === "linux") {
          await fs.symlink(privateFile, path.join(dir, "symbolic-alias"));
          const sparse = await fs.open(file, "r+");
          try { await sparse.write(Buffer.of(1), 0, 1, 5 * 1024 ** 3); }
          finally { await sparse.close(); }
        }
        const fileStat = await fs.stat(file, { bigint: true });
        const dirStat = await fs.stat(dir, { bigint: true });
        if (process.platform === "linux") assert.ok(fileStat.blocks * 512n < fileStat.size / 1024n);

        const submit = (...args) => primary.submit(...args);
        async function expect(op, room, inputs, status, bytes = 0, detail = 0, object = 0n) {
          const reply = await submit(op, room, inputs, object);
          assert.deepEqual([reply.status, reply.result.length, reply.detail], [status, bytes, detail]);
          return Buffer.from(reply.result);
        }
        await expect(30, 16, [word(0)], 1);
        await expect(30, 16, [], 1, 0, 0, 1n);
        await expect(31, 8, [], 1);
        await expect(31, 8, [word(7)], 1, 0, 0, 1n);
        await expect(31, 8, [word(0)], 9);
        await expect(31, 8, [word(65536)], 9);
        faults.volumeUsage = new Error("volume traversal failure");
        await expect(30, 15, [], 11, 0, 16);
        await expect(30, 16, [], 14);
        delete faults.volumeUsage;
        faults.volumeStatfs = Object.assign(new Error("statfs failure"), { code: "EIO" });
        await expect(30, 16, [], 14);
        faults.volumeStatfs = Object.assign(new Error("statfs denied"), { code: "EACCES" });
        await expect(30, 16, [], 14);
        faults.volumeStatfs = Object.assign(new Error("statfs unavailable"), { code: "ENOTSUP" });
        await expect(30, 16, [], 2);
        delete faults.volumeStatfs;
        const before = await available(root);
        const sample = await expect(30, 16, [], before === null ? 2 : 0, before === null ? 0 : 16);
        const after = await available(root);
        if (before !== null) {
          assert.equal(sample.readBigUInt64LE(), fileStat.size);
          withinSample(sample.readBigUInt64LE(8), before, after);
        }
        t.diagnostic(`${process.platform} ${process.version}: Wire 30 ${before === null ? "UNSUPPORTED" :
          `${sample.readBigUInt64LE()} B used, ${sample.readBigUInt64LE(8)} B available`}; ` +
          `fs.statfs.frsize=${rootStat.frsize}; Wire 31 file ${fileStat.blocks} blocks, directory ${dirStat.blocks} blocks (512 B each)`);
        if (process.platform === "linux") {
          const nativeStatfs = fs.statfs;
          const legacy = t.mock.method(fs, "statfs", (target, options) => target === root
            ? Promise.resolve({ bsize: 17n, bavail: 19n }) : nativeStatfs(target, options));
          try {
            const legacyBefore = await available(root);
            const exact = await expect(30, 16, [], 0, 16);
            withinSample(exact.readBigUInt64LE(8), legacyBefore, await available(root));
            assert.notEqual(exact.readBigUInt64LE(8), 17n * 19n);
            assert.ok(legacy.mock.calls.length > 0);
          } finally {
            legacy.mock.restore();
          }
        }

        const open = async (name, mode = 1) => (await expect(1, 8, [word(mode), text(name)], 0, 8)).readBigUInt64LE();
        for (const [name, blocks] of [["/file", fileStat.blocks], ["/dir", dirStat.blocks], ["/empty", 0n]]) {
          const handle = await open(name);
          const input = [word(handle)];
          assert.equal((await other.submit(31, 8, input)).status, 9);
          faults.allocatedBlocks = Object.assign(new Error("allocation unavailable"), { code: "ENOTSUP" });
          await expect(31, 7, input, 11, 0, 8);
          await expect(31, 8, input, 2);
          delete faults.allocatedBlocks;
          assert.equal((await expect(31, 8, input, 0, 8)).readBigUInt64LE(), blocks);
          if (name === "/file") {
            await expect(11, 0, [text("/file"), text("/moved")], 0);
            await fs.writeFile(file, "replacement");
            assert.equal((await expect(31, 8, input, 0, 8)).readBigUInt64LE(), blocks);
          }
          await expect(5, 0, input, 0);
          await expect(31, 8, input, 9);
        }
        const writable = await open("/moved", 3);
        await expect(31, 8, [word(writable)], 9);
        await expect(5, 0, [word(writable)], 0);
        await expect(1, 8, [word(1), text("/dir/private-alias")], 1);
        assert.equal((await primary.submit(29, 8)).status, 3);
      } finally {
        primary.close();
        other.close();
      }
    } finally {
      await server.close();
    }
  });
});

test("ZKABI2 104/105 use the shipping kernel and the NAS Offer carrier", { timeout: 180000 }, async () => {
  await isolated(async (root, work) => {
    const compiler = resolveObrc(repo);
    const fixture = path.join(repo, "Toolchain/fixtures/kabi-volume.obr");
    const image = path.join(work, "volume.zbin");
    const target = kernelSources(repo, { root });
    const sources = target.sources.map((source) => source.endsWith(`${path.sep}Init${path.sep}start.obr`) ? fixture : source);
    const compile = spawnSync(compiler, [...sources, ...kernelZbinArgs, ...target.includes.flatMap((dir) => ["-I", dir]), "-o", image],
      { cwd: work, encoding: "utf8", timeout: 120000 });
    assert.equal(compile.status, 0, `${compile.error ?? ""}\n${compile.stderr}\n${compile.stdout}`);

    const { build } = await import("esbuild");
    const hostBundle = path.join(work, "runtime.mjs");
    await build({ stdin: { contents: `export { ZerOS as Runtime } from "./Nas/Bootstrap/NasRuntime";
      export { ZerOS as Loader } from "./Cpu/Native/ZbinRuntime";`, resolveDir: path.join(repo, "ZerOS-PRO/Hardware") },
      bundle: true, platform: "node", format: "esm", outfile: hostBundle });
    const { Runtime, Loader } = await import(pathToFileURL(hostBundle).href);
    const nas = Runtime.Hardware.Nas;
    const dir = path.join(root, "dir");
    const file = path.join(root, "file");
    await fs.mkdir(dir);
    await fs.writeFile(file, Buffer.alloc(8192, 7));
    await fs.writeFile(path.join(root, "race"), "");
    const fileStat = await fs.stat(file, { bigint: true });
    const dirStat = await fs.stat(dir, { bigint: true });
    let fstats = 0;
    const server = await startServer(root, 0, { faults: { allocatedBlocks() {
      if (++fstats === 2) throw new Error("injected allocation error");
    } } });
    try {
      const hidden = await server.store.call({ op: "open", path: "/hidden", openMode: 15, owned: { permission: 0o600, uid: 0, gid: 0 } });
      assert.equal(hidden.status, 0);
      assert.equal((await server.store.call({ op: "close", handle: hidden.handle })).status, 0);
      nas.setNasServiceUrl(`ws://127.0.0.1:${server.port}/fs`);
      const ram = Buffer.alloc(128 * 1024 * 1024);
      const clock = Buffer.alloc(64);
      clock.writeUInt32LE(0x4b4c435a);
      clock.writeUInt32LE(65536, 4);
      const free = await available(root);
      [free === null ? 2n : 0n, fileStat.size, fileStat.blocks, dirStat.blocks].forEach((value, index) => {
        ram.writeBigUInt64LE(value, 67000000 + 4096 + index * 8);
      });
      function bridge(start, data) {
        return { kind: "bridge", start, length: BigInt(data.length), readable: true, writable: true,
          read(offset, width) { return width === 8 ? data.readBigUInt64LE(Number(offset)) : BigInt(data.readUIntLE(Number(offset), width)); },
          write(offset, value, width) { word(value).copy(data, Number(offset), 0, width); },
          readBytes(offset, length) { return Uint8Array.from(data.subarray(Number(offset), Number(offset + length))); },
          writeBytes(offset, bytes) { data.set(bytes, Number(offset)); },
          fillBytes(offset, length, byte) { data.fill(byte, Number(offset), Number(offset + length)); },
          moveBytes(from, to, length) { data.copyWithin(Number(to), Number(from), Number(from + length)); return true; },
        };
      }
      const shared = new Map();
      const ops = [];
      let pending = null;
      const runtime = new Loader.Hardware.Cpu.ZbinRuntime({
        addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
        extraMappings: [bridge(0n, ram), bridge(9663741952n, clock)],
        platform: { platformCall(group, op, args, core) {
          if (group === 1n) {
            if (op === 48n) return 67000000n;
            const [key, value, replacement] = args;
            if (op === 43n) return shared.get(key) ?? 0n;
            if (op === 44n) { shared.set(key, value); return 0n; }
            if (op === 45n) {
              if ((shared.get(key) ?? 0n) !== value) return 1n;
              shared.set(key, replacement);
              return 0n;
            }
            if (op === 46n) {
              const old = shared.get(key) ?? 0n;
              shared.set(key, old + value);
              return old;
            }
            assert.ok([7n, 36n, 40n, 41n].includes(op), `unexpected OS service ${op}`);
            return 0n;
          }
          const [port, input, count, reply, room] = args;
          assert.deepEqual([group, op, args.length, port], [4n, 5n, 5, 2n]);
          assert.equal(pending, null, "submit each NAS offer once");
          const { memory } = core;
          const request = memory.readRange(input, count);
          ops.push(request[0] === 22 ? request[1] : -request[0]);
          pending = nas.offerCall(request, Number(room)).then(async ({ status, bytes }) => {
            if (status === 0 && request[0] === 22 && request[1] === 1 && Buffer.from(request.subarray(24)).toString() === "/race") {
              const moved = await server.store.call({ op: "rename", from: "/race", to: "/race-old" });
              assert.equal(moved.status, 0);
              await fs.writeFile(path.join(root, "race"), "");
            }
            if (status === 0) memory.writeRange(reply, BigInt(bytes.length), bytes);
            return status === 0 ? BigInt(bytes.length) : -BigInt(status);
          });
          return null;
        } },
      });
      const installed = runtime.loadExecutable(await fs.readFile(image), { supervisor: true });
      let result;
      for (let slice = 0; slice < 250; slice += 1) {
        result = installed.core.runSlice(250000);
        if (result.kind === "service-wait") {
          const call = installed.core.pendingPlatformCall;
          assert.ok(call && pending);
          const completion = await pending;
          pending = null;
          installed.core.completePlatformCall(call, completion);
        } else if (result.kind !== "yield" && result.kind !== "limit") break;
      }
      assert.equal(result?.kind, "halt", result?.fault?.detail ?? result?.kind ?? "no result");
      assert.equal(pending, null, "NAS offer completion was collected");
      assert.equal(installed.core.getRegister(0), 0n, JSON.stringify(ops));
      assert.deepEqual(ops.filter((op) => [30, 31, 1, -3].includes(op)), [30, 1, 31, -3, 1, 31, -3, 1, 31, -3, 1, -3]);
    } finally {
      nas.closeNasService();
      await server.close();
    }
  });
});
