/* Checked rename Wire contract and isolated production NAS rename behavior. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";
import { createStore } from "../ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs";

const { work, compile, execute } = await stdlibTest("rename-runtime");
try {
  const image = compile("rename-checked", `#VERSION 2
import obr.abi.core;
deRfun main(): int {
  if (obr::abi::renameChecked("/?", "/?", 0L, 0L, 0L) != 0L
      || obr::abi::renameChecked("/?", "/dst", 1L, 0L, 0L) != -17L
      || obr::abi::renameChecked("/?", "/dst", 2L, 42L, -5L) != -116L
      || obr::abi::renameChecked("/?", "/dst", 6L, 42L, 50L) != 0L
      || obr::abi::renameChecked("/dir", "/new", 4L, 0L, 0L) != -21L
      || obr::abi::renameChecked("/denied", "/new", 4L, 0L, 0L) != -13L
      || obr::abi::renameChecked("/?", "/dst", 3L, 0L, 0L) != -22L
      || obr::abi::renameChecked("/?", "/dst", 1L, 42L, 0L) != -22L) return 1;
  return 0;
}
`);
  const cases = [
    [0, 0, 0, "/?", "/?", 0], [1, 0, 0, "/?", "/dst", 17],
    [2, 42, -5, "/?", "/dst", 9], [6, 42, 50, "/?", "/dst", 0],
    [4, 0, 0, "/dir", "/new", 19], [4, 0, 0, "/denied", "/new", 31],
  ];
  let index = 0;
  const wire = processService([], ({ op, input, outputs }) => {
    if (op === 4) { assert.deepEqual(input, words(0)); return {}; }
    assert.equal(op, 98);
    const [flags, object, modified, from, to, status] = cases[index++];
    assert.deepEqual(input, Buffer.concat([words(flags, object, modified), counted(from), counted(to)]));
    assert.deepEqual(outputs, []);
    return { status };
  });
  assert.equal(execute("rename-checked", image, wire.options, wire.load), 0n);
  assert.equal(index, cases.length);
  console.log("rename-runtime: checked rename frames and failure boundaries passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

/* NAS evidence uses the actual host-backed store, including stable identity and open handles. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-rename-runtime-"));
const bytes = (text) => new TextEncoder().encode(text);
try {
  const store = createStore(root);
  assert.equal((await store.call({ op: "mkdir", path: "/tree" })).status, 0);
  assert.equal((await store.call({ op: "mkdir", path: "/tree/sub" })).status, 0);
  const made = await store.call({ op: "open", path: "/tree/sub/leaf", mode: 2 });
  assert.equal(made.status, 0);
  assert.equal((await store.call({
    op: "write", handle: made.handle, offset: 0, dataBytes: bytes("source"),
  }, { binary: true })).status, 0);
  const before = await store.call({ op: "statx", path: "/tree/sub/leaf" });
  assert.equal((await store.call({ op: "setxattr", path: "/tree/sub/leaf", name: "user.note", dataBytes: bytes("keep") })).status, 0);
  const withXattr = await store.call({ op: "statx", path: "/tree/sub/leaf" });
  assert.equal((await store.call({ op: "rename", from: "/tree/sub/leaf", to: "/tree/sub/leaf" })).status, 0);
  const noOp = await store.call({ op: "statx", path: "/tree/sub/leaf" });
  assert.equal(noOp.generation, withXattr.generation, "same-path NAS rename is a metadata/event no-op");
  assert.equal(noOp.ino, withXattr.ino);
  assert.equal((await store.call({ op: "rename", from: "/tree/sub/leaf", to: "/tree/sub/leaf2" })).status, 0);
  const openMoved = await store.call({ op: "statx", path: "/tree/sub/leaf2" });
  assert.equal(openMoved.ino, before.ino, "open source file keeps its inode across rename");
  const readSource = await store.call({ op: "read", handle: made.handle, offset: 0, length: 6 }, { binary: true });
  assert.equal(Buffer.from(readSource.dataBytes).toString("utf8"), "source", "open source follows file rename");
  assert.equal((await store.call({ op: "close", handle: made.handle })).status, 0);
  /* Windows cannot reliably rename a directory while a descendant handle is open. */
  assert.equal((await store.call({ op: "rename", from: "/tree", to: "/moved" })).status, 0);
  const moved = await store.call({ op: "statx", path: "/moved/sub/leaf2" });
  assert.equal(moved.ino, before.ino, "directory rename preserves descendant inode");
  const xattr = await store.call({ op: "getxattr", path: "/moved/sub/leaf2", name: "user.note" });
  assert.equal(Buffer.from(xattr.dataBytes).toString("utf8"), "keep");

  const src = await store.call({ op: "open", path: "/src", mode: 2 });
  const dst = await store.call({ op: "open", path: "/dst", mode: 2 });
  await store.call({ op: "write", handle: src.handle, offset: 0, dataBytes: bytes("new") }, { binary: true });
  await store.call({ op: "write", handle: dst.handle, offset: 0, dataBytes: bytes("old") }, { binary: true });
  assert.equal((await store.call({ op: "rename", from: "/src", to: "/dst" })).status, 0);
  const oldRead = await store.call({ op: "read", handle: dst.handle, offset: 0, length: 3 }, { binary: true });
  assert.equal(Buffer.from(oldRead.dataBytes).toString("utf8"), "old", "overwritten open object retains old body");
  await store.call({ op: "write", handle: dst.handle, offset: 0, dataBytes: bytes("X") }, { binary: true });
  assert.equal(fs.readFileSync(path.join(root, "dst"), "utf8"), "new", "retired handle write cannot pollute replacement path");
  assert.equal((await store.call({ op: "close", handle: src.handle })).status, 0, "source handle closes cleanly");
  assert.equal((await store.call({ op: "close", handle: dst.handle })).status, 0, "retired target handle closes cleanly");
  await store.closeAll();
} finally {
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    if (error?.code !== "EPERM" && error?.code !== "ENOTEMPTY") throw error;
    console.warn(`rename-runtime: temporary directory cleanup deferred: ${error.code}`);
  }
}

console.log("rename-runtime: production NAS identity, no-op, xattr and overwritten handle behavior passed");
