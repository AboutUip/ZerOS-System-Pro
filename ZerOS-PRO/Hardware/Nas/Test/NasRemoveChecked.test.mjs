import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startServer } from "../Server/serve.mjs";
import { createStore } from "../Server/nas-fs.mjs";
import { decodeFrame, encodeFrame, NasFrameKindQueue } from "../Server/nas-frame.mjs";
import { decodeRemoteCompletion, encodeRemoteSubmit } from "../../Motherboard/Slot/Expansion/zxd2-wire.mjs";

function word(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)));
  return bytes;
}
const text = (name) => Buffer.concat([word(Buffer.byteLength(name)), Buffer.from(name)]);
const check = (name, flags, object = 0, modified = 0) => [word(flags), word(object), word(modified), text(name)];

test("ZNP2 32 rejects mismatches, respects deadlines, and detaches only on commit", { timeout: 30000 }, async () => {
  const root = await fs.mkdtemp(path.join(process.env.NAS_TEST_WORK ?? os.tmpdir(), "remove-checked-"));
  const faults = {};
  let server, socket;
  try {
    await fs.mkdir(path.join(root, "dir"));
    const file = path.join(root, "dir", "original");
    await fs.writeFile(file, "preserved");
    server = await startServer(root, 0, { faults });
    socket = new WebSocket(`ws://127.0.0.1:${server.port}/fs`);
    socket.binaryType = "arraybuffer";
    await once(socket, "open");
    let tag = 0n;
    async function request(inputs, expected, { op = 32, room = 0, object = 0, deadline = 0n } = {}) {
      const message = once(socket, "message");
      const packet = encodeRemoteSubmit({ endpoint: 1, generation: 1, queue: 1, tag: ++tag, op, object, deadline }, inputs, room ? [room] : []);
      socket.send(encodeFrame(NasFrameKindQueue, tag, packet));
      const [event] = await message;
      const { cq, result } = decodeRemoteCompletion(decodeFrame(Buffer.from(event.data)).payload);
      assert.equal(cq.tag, tag);
      assert.equal(cq.status, BigInt(expected));
      if (expected || op === 32) assert.deepEqual([cq.used, cq.detail, result.length], [0n, 0n, 0]);
      return result;
    }
    const name = "/dir/original";
    const stat = async (target) => request([word(-1), text(target)], 0, { op: 23, room: 360 });
    const info = await stat(name);
    const id = info.readBigUInt64LE();
    const mtime = info.readBigInt64LE(24);
    for (const invalid of [[], [word(1)], check(name, 0), check(name, 3), check(name, 9), check(name, 16),
      check(name, -1), check(name, 1, id), check(name, 5, id, 1), check("", 1), check("/dir/../dir/original", 1),
      [...check(name, 1), word(0)], [Buffer.concat(check(name, 1)).subarray(0, -1)]]) await request(invalid, 1);
    await request(check(name, 1), 1, { object: 1 });
    await request(check(name, 1), 13, { deadline: 1n });
    await request(check("/", 2), 3);
    await request(check("/dir", 1), 19);
    await request(check(name, 2), 18);
    await request(check("/dir", 2), 20);
    await request(check(name, 5, id + 1n), 9);
    await request(check(name, 13, id, mtime + 1n), 9);
    await request(check("/missing", 1), 10);
    if (process.platform === "win32") await request(check("/dir/Original", 1), 10);
    else {
      const link = path.join(root, "link");
      await fs.symlink(file, link);
      await request(check("/link", 1), 1);
      assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
    }
    faults.metadataReplace = new Error("stage failed");
    await request(check(name, 13, id, mtime), 14);
    delete faults.metadataReplace;
    assert.equal(await fs.readFile(file, "utf8"), "preserved");
    assert.equal((await stat(name)).readBigUInt64LE(), id);
    const opened = await server.store.call({ op: "open", path: name, openMode: 1 });
    assert.equal(opened.status, 0);
    const expected = -1500000000000000123n;
    await request([word(-1), word(16), word(0), word(0), word(0), word(0), word(expected), text(name)], 0, { op: 24 });
    await request(check(name, 13, id, mtime), 9);
    await request(check(name, 13, id, expected), 0);
    await request(check(name, 1), 10);
    await fs.writeFile(file, "replacement");
    assert.notEqual((await stat(name)).readBigUInt64LE(), id);
    await request(check(name, 5, id), 9);
    assert.equal(await fs.readFile(file, "utf8"), "replacement");
    const held = await server.store.call({ op: "statfd", handle: opened.handle });
    assert.deepEqual([held.status, BigInt(held.ino), held.size], [0, id, 9]);
    assert.equal((await server.store.call({ op: "close", handle: opened.handle })).status, 0);
    await request(check(name, 1), 0);
    const dir = await stat("/dir");
    await request(check("/dir", 14, dir.readBigUInt64LE(), dir.readBigInt64LE(24)), 0);
    await assert.rejects(fs.stat(path.join(root, "dir")), { code: "ENOENT" });
  } finally {
    socket?.close();
    await server?.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("ZNP2 32 serializes check and removal with other NAS bindings", { timeout: 30000 }, async () => {
  const root = await fs.mkdtemp(path.join(process.env.NAS_TEST_WORK ?? os.tmpdir(), "remove-serialization-"));
  const faults = {};
  const first = createStore(root, { faults });
  const second = createStore(root);
  let resume;
  try {
    await fs.writeFile(path.join(root, "original"), "old");
    await fs.writeFile(path.join(root, "new"), "new");
    const observed = await first.call({ op: "statExtended", path: "/original" });
    const checked = { op: "removeChecked", path: "/original", checks: 13,
      expectedObject: BigInt(observed.ino), expectedModified: observed.mtimeNs };
    assert.equal((await first.call({ ...checked, deadline: 1n })).status, 20);
    assert.equal(await fs.readFile(path.join(root, "original"), "utf8"), "old");
    let signal;
    const staged = new Promise((resolve) => { signal = resolve; });
    faults.removeChecked = () => new Promise((resolve) => { resume = resolve; signal(); });
    const removing = first.call(checked);
    await staged;
    const renaming = second.call({ op: "rename", from: "/new", to: "/original" });
    resume();
    assert.deepEqual((await Promise.all([removing, renaming])).map((r) => r.status), [0, 0]);
    delete faults.removeChecked;
    assert.equal((await first.call(checked)).status, 14);
    assert.equal(await fs.readFile(path.join(root, "original"), "utf8"), "new");
  } finally {
    resume?.();
    await Promise.all([first.closeAll(), second.closeAll()]);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
