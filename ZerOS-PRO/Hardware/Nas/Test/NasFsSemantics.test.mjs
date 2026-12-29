import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createStore } from "../Server/nas-fs.mjs";

async function withStore(run, options) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-fs-"));
  const store = createStore(root, options);
  try {
    await run(store, root);
  } finally {
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function bytes(text) {
  return new TextEncoder().encode(text);
}

async function putFile(store, guestPath, text) {
  const opened = await store.call({ op: "open", path: guestPath, mode: 1 });
  assert.equal(opened.status, 0);
  const written = await store.call({
    op: "write",
    handle: opened.handle,
    offset: 0,
    dataBytes: bytes(text),
  }, { binary: true });
  assert.equal(written.status, 0);
  assert.equal(written.length, Buffer.byteLength(text));
  assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
}

test("append 句柄只接受 offset 0，两个句柄原子追加", async () => {
  await withStore(async (store) => {
    const first = await store.call({ op: "open", path: "/a.txt", mode: 3 });
    assert.equal(first.status, 0);
    const second = await store.call({ op: "open", path: "/a.txt", mode: 3 });
    assert.equal(second.status, 0);
    assert.equal((await store.call({ op: "write", handle: first.handle, offset: 0, length: 3, dataBytes: bytes("abc") }, { binary: true })).status, 0);
    assert.equal((await store.call({ op: "write", handle: second.handle, offset: 0, length: 3, dataBytes: bytes("def") }, { binary: true })).status, 0);
    const bad = await store.call({ op: "write", handle: first.handle, offset: 3, length: 1, dataBytes: bytes("x") }, { binary: true });
    assert.equal(bad.status, 13);
    assert.equal((await store.call({ op: "close", handle: first.handle })).status, 0);
    assert.equal((await store.call({ op: "close", handle: second.handle })).status, 0);
    const read = await store.call({ op: "open", path: "/a.txt", mode: 0 });
    const got = await store.call({ op: "read", handle: read.handle, offset: 0, length: 16 }, { binary: true });
    assert.equal(got.status, 0);
    assert.equal(Buffer.from(got.dataBytes).toString("utf8"), "abcdef");
  });
});

test("稀疏写留下零洞，stat64 仍是安全整数", async () => {
  await withStore(async (store) => {
    const opened = await store.call({ op: "open", path: "/hole.bin", mode: 2 });
    assert.equal(opened.status, 0);
    const written = await store.call({ op: "write", handle: opened.handle, offset: 10, length: 3, dataBytes: bytes("xyz") }, { binary: true });
    assert.equal(written.status, 0);
    const got = await store.call({ op: "read", handle: opened.handle, offset: 0, length: 13 }, { binary: true });
    assert.equal(got.status, 0);
    assert.equal(got.length, 13);
    assert.deepEqual([...got.dataBytes], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 120, 121, 122]);
    const seen = await store.call({ op: "stat64", path: "/hole.bin" });
    assert.equal(seen.status, 0);
    assert.equal(seen.size, 13);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
  });
});

test("4 GiB 以上偏移稀疏写读与 stat64", async () => {
  await withStore(async (store) => {
    const opened = await store.call({ op: "open", path: "/offset4g.bin", mode: 2 });
    assert.equal(opened.status, 0);
    const written = await store.call({
      op: "write",
      handle: opened.handle,
      offset: 0x100000000,
      length: 3,
      dataBytes: bytes("xyz"),
    }, { binary: true });
    assert.equal(written.status, 0);
    assert.equal(written.length, 3);
    const read = await store.call({ op: "read", handle: opened.handle, offset: 0x100000000, length: 3 }, { binary: true });
    assert.equal(read.status, 0);
    assert.equal(Buffer.from(read.dataBytes).toString("utf8"), "xyz");
    const seen = await store.call({ op: "stat64", path: "/offset4g.bin" });
    assert.equal(seen.status, 0);
    assert.equal(seen.size, 0x100000003);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
  });
});

test("写越过 1 TiB 声明上限报 7，且不产生文件", async () => {
  await withStore(async (store) => {
    const opened = await store.call({ op: "open", path: "/too-big.bin", mode: 2 });
    assert.equal(opened.status, 0);
    const rejected = await store.call({
      op: "write",
      handle: opened.handle,
      offset: 1099511627776,
      length: 1,
      dataBytes: Uint8Array.of(1),
    }, { binary: true });
    assert.equal(rejected.status, 7);
    assert.equal((await store.call({ op: "stat64", path: "/too-big.bin" })).size, 0);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
  });
});

test("目录快照遇到目录变化报 STALE", async () => {
  await withStore(async (store, root) => {
    fs.writeFileSync(path.join(root, "a"), "");
    const first = await store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 64 }, { binary: true });
    assert.equal(first.status, 0);
    fs.writeFileSync(path.join(root, "b"), "");
    const again = await store.call({ op: "list", path: "/", snapshot: first.snapshot, cursor: first.next, limit: 64 }, { binary: true });
    assert.equal(again.status, 14);
    const staleRelease = await store.call({ op: "release", snapshot: first.snapshot });
    assert.equal(staleRelease.status, 14);
  });
});

test("目录快照跨服务重启后用同一 token 继续", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-snap-"));
  let store = createStore(root);
  let snapshot = 0;
  let next = 0;
  try {
    for (const name of ["a", "b", "c"]) fs.writeFileSync(path.join(root, name), "");
    const first = await store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 33 }, { binary: true });
    assert.equal(first.status, 0);
    snapshot = first.snapshot;
    next = first.next;
    assert.equal(first.end, 0);
  } finally {
    await store.closeAll();
  }
  store = createStore(root);
  try {
    const resumed = await store.call({ op: "list", path: "/", snapshot, cursor: next, limit: 33 }, { binary: true });
    assert.equal(resumed.status, 0);
    assert.equal(resumed.snapshot, snapshot);
    assert.equal(resumed.next, next + 1);
    assert.equal(resumed.dataBytes.subarray(31, 32).toString("utf8"), "b");
    assert.equal((await store.call({ op: "release", snapshot })).status, 0);
    const gone = await store.call({ op: "list", path: "/", snapshot, cursor: 0, limit: 33 }, { binary: true });
    assert.equal(gone.status, 14);
  } finally {
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("list64 头查询返回 total，cursor 到末尾返回空页且越界拒绝", async () => {
  await withStore(async (store, root) => {
    for (const name of ["a", "b", "c"]) {
      fs.writeFileSync(path.join(root, name), "");
    }
    const head = await store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 0 });
    assert.equal(head.status, 0);
    assert.ok(head.snapshot > 0);
    assert.equal(head.total, 3);
    assert.equal(head.next, 0);
    assert.equal(head.end, 0);
    assert.equal(head.length, 0);
    const page = await store.call({ op: "list", path: "/", snapshot: head.snapshot, cursor: 0, limit: 65000 });
    assert.equal(page.status, 0);
    assert.equal(page.total, 3);
    assert.equal(page.next, 3);
    assert.equal(page.end, 1);
    const tail = await store.call({ op: "list", path: "/", snapshot: head.snapshot, cursor: 3, limit: 65000 });
    assert.equal(tail.status, 0);
    assert.equal(tail.total, 3);
    assert.equal(tail.next, 3);
    assert.equal(tail.end, 1);
    assert.equal(tail.length, 0);
    const beyond = await store.call({ op: "list", path: "/", snapshot: head.snapshot, cursor: 4, limit: 1 });
    assert.equal(beyond.status, 13);
    assert.equal((await store.call({ op: "release", snapshot: head.snapshot })).status, 0);
  });
});

test("同一 store 的并发调用按提交 FIFO 执行，异步文件操作不阻塞定时器", async () => {
  await withStore(async (store) => {
    const opened = await store.call({ op: "open", path: "/fifo.txt", mode: 2 });
    assert.equal(opened.status, 0);
    let timerFired = false;
    const timer = new Promise((resolve) => {
      setTimeout(() => {
        timerFired = true;
        resolve();
      }, 0);
    });
    const first = store.call({ op: "write", handle: opened.handle, offset: 0, dataBytes: bytes("first") }, { binary: true });
    const second = store.call({ op: "write", handle: opened.handle, offset: 0, dataBytes: bytes("second") }, { binary: true });
    const flush = store.call({ op: "flush", handle: opened.handle });
    const close = store.call({ op: "close", handle: opened.handle });
    const [wrote1, wrote2, flushed, closed] = await Promise.all([first, second, flush, close]);
    await timer;
    assert.equal(timerFired, true);
    assert.equal(wrote1.status, 0);
    assert.equal(wrote2.status, 0);
    assert.equal(flushed.status, 0);
    assert.equal(closed.status, 0);
    const reopened = await store.call({ op: "open", path: "/fifo.txt", mode: 0 });
    assert.equal(reopened.status, 0);
    const read = await store.call({ op: "read", handle: reopened.handle, offset: 0, length: 16 }, { binary: true });
    assert.equal(read.status, 0);
    assert.equal(Buffer.from(read.dataBytes).toString("utf8"), "second");
    assert.equal((await store.call({ op: "close", handle: reopened.handle })).status, 0);
  });
});

test("1 MiB 二进制正文往返不逐字节 BigInt，写入落盘后独立读回一致", async () => {
  await withStore(async (store) => {
    const bodyData = Buffer.allocUnsafe(1024 * 1024);
    for (let index = 0; index < bodyData.length; index += 1) {
      bodyData[index] = (index * 131 + 17) & 255;
    }
    const opened = await store.call({ op: "open", path: "/payload.bin", mode: 2 });
    assert.equal(opened.status, 0);
    const originalBigInt = globalThis.BigInt;
    let conversions = 0;
    globalThis.BigInt = function countedBigInt(value, ...rest) {
      conversions += 1;
      return originalBigInt(value, ...rest);
    };
    let written;
    let read;
    try {
      written = await store.call({
        op: "write",
        handle: opened.handle,
        offset: 0,
        dataBytes: new Uint8Array(bodyData.buffer, bodyData.byteOffset, bodyData.byteLength),
      }, { binary: true });
      read = await store.call({ op: "read", handle: opened.handle, offset: 0, length: bodyData.length }, { binary: true });
    } finally {
      globalThis.BigInt = originalBigInt;
    }
    assert.equal(written.status, 0);
    assert.equal(written.length, bodyData.length);
    assert.equal(read.status, 0);
    assert.equal(read.length, bodyData.length);
    assert.equal(Buffer.compare(Buffer.from(read.dataBytes), bodyData), 0);
    assert.ok(conversions < 1024, `正文转换触发了 ${String(conversions)} 次 BigInt`);
    assert.equal((await store.call({ op: "flush", handle: opened.handle })).status, 0);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
    const reopened = await store.call({ op: "open", path: "/payload.bin", mode: 0 });
    assert.equal(reopened.status, 0);
    const again = await store.call({ op: "read", handle: reopened.handle, offset: 0, length: bodyData.length }, { binary: true });
    assert.equal(again.status, 0);
    assert.equal(Buffer.compare(Buffer.from(again.dataBytes), bodyData), 0);
    assert.equal((await store.call({ op: "close", handle: reopened.handle })).status, 0);
  });
});

test("新建文件默认权限 0600 且 setmeta 原子更新 mode/uid/gid/mtime", async () => {
  await withStore(async (store) => {
    const opened = await store.call({ op: "open", path: "/perm.txt", mode: 1 });
    assert.equal(opened.status, 0);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
    const seen = await store.call({ op: "stat64", path: "/perm.txt" });
    assert.equal(seen.status, 0);
    assert.equal(seen.kind, 1);
    assert.equal(seen.mode, 0o600);
    const combined = await store.call({
      op: "setmeta",
      path: "/perm.txt",
      mode: 0o640,
      uid: 7,
      gid: 8,
      modified: 1700000000000,
    });
    assert.equal(combined.status, 0);
    const after = await store.call({ op: "stat64", path: "/perm.txt" });
    assert.equal(after.status, 0);
    assert.equal(after.mode, 0o640);
    assert.equal(after.uid, 7);
    assert.equal(after.gid, 8);
    assert.equal(after.mtime, 1700000000000);
    const listed = await store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 4096 }, { binary: true });
    assert.equal(listed.status, 0);
    const bodyData = Buffer.from(listed.dataBytes);
    const nameBytes = bodyData.readUInt16LE(29);
    assert.equal(bodyData.subarray(31, 31 + nameBytes).toString("utf8"), "perm.txt");
    assert.equal(bodyData[0], 1);
    assert.equal(Number(bodyData.readBigUInt64LE(1)), 0);
    assert.equal(bodyData.readBigInt64LE(9), 1700000000000n * 1000000n);
    assert.equal(bodyData.readUInt32LE(17), 0o640);
    assert.equal(bodyData.readUInt32LE(21), 7);
    assert.equal(bodyData.readUInt32LE(25), 8);
    assert.equal((await store.call({ op: "release", snapshot: listed.snapshot })).status, 0);
  });
});

test("路径段映射拒绝中间符号链接逃逸客根", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-chain-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-outside-"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "outside-secret");
  fs.symlinkSync(outside, path.join(root, "link"), "junction");
  const store = createStore(root);
  try {
    const opened = await store.call({ op: "open", path: "/link/secret.txt", mode: 0 });
    assert.equal(opened.status, 6);
    const listed = await store.call({ op: "list", path: "/link", snapshot: 0, cursor: 0, limit: 64 }, { binary: true });
    assert.equal(listed.status, 6);
    const made = await store.call({ op: "mkdir", path: "/link/newdir" });
    assert.equal(made.status, 6);
    const renamed = await store.call({ op: "rename", from: "/link/secret.txt", to: "/moved.txt" });
    assert.equal(renamed.status, 6);
    assert.equal(fs.existsSync(path.join(root, "moved.txt")), false);
  } finally {
    await store.closeAll();
    fs.rmSync(path.join(root, "link"), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("close 先 flush 写句柄，flush 失败不释放句柄且可重试", async () => {
  let failSync = true;
  let syncCalls = 0;
  await withStore(async (store, root) => {
    const opened = await store.call({ op: "open", path: "/durable.txt", mode: 1 });
    assert.equal(opened.status, 0);
    const wrote = await store.call({
      op: "write",
      handle: opened.handle,
      offset: 0,
      dataBytes: bytes("durable"),
    }, { binary: true });
    assert.equal(wrote.status, 0);
    const failed = await store.call({ op: "close", handle: opened.handle });
    assert.equal(failed.status, 8);
    assert.ok(syncCalls >= 1);
    assert.equal(fs.readFileSync(path.join(root, "durable.txt"), "utf8"), "durable");
    const retried = await store.call({ op: "close", handle: opened.handle });
    assert.equal(retried.status, 0);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 5);
  }, {
    faults: {
      sync: () => {
        syncCalls += 1;
        if (failSync) {
          failSync = false;
          const error = new Error("injected sync failure");
          error.code = "EIO";
          throw error;
        }
      },
    },
  });
});

test("写满卷/权限拒绝和持久化失败返回错误且不伪报提交", async () => {
  let failWrite = true;
  await withStore(async (store, root) => {
    const opened = await store.call({ op: "open", path: "/full.bin", mode: 2 });
    assert.equal(opened.status, 0);
    const rejected = await store.call({
      op: "write",
      handle: opened.handle,
      offset: 0,
      dataBytes: bytes("payload"),
    }, { binary: true });
    assert.equal(rejected.status, 8);
    assert.equal(fs.statSync(path.join(root, "full.bin")).size, 0);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
  }, {
    faults: {
      write: () => {
        if (failWrite) {
          failWrite = false;
          const error = new Error("disk full");
          error.code = "ENOSPC";
          throw error;
        }
      },
    },
  });
  await withStore(async (store, root) => {
    fs.writeFileSync(path.join(root, "existing.txt"), "x");
    const rejectedMeta = await store.call({ op: "meta", path: "/existing.txt", mode: 0o600, offset: 1, length: 2 });
    assert.equal(rejectedMeta.status, 8);
    const created = await store.call({ op: "open", path: "/created.txt", mode: 1 });
    assert.equal(created.status, 8);
    assert.equal(fs.existsSync(path.join(root, "created.txt")), false);
  }, {
    faults: {
      metadata: () => {
        const error = new Error("metadata sidecar write failed");
        error.code = "EIO";
        throw error;
      },
    },
  });
});

test("rename 原子替换、跨目录元数据搬运与非法目录移动拒绝", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-rename-"));
  let failRename = false;
  const store = createStore(root, {
    faults: {
      rename: () => {
        if (failRename) {
          failRename = false;
          const error = new Error("injected rename failure");
          error.code = "EACCES";
          throw error;
        }
      },
    },
  });
  try {
    const make = async (guestPath, text) => {
      const opened = await store.call({ op: "open", path: guestPath, mode: 1 });
      assert.equal(opened.status, 0);
      assert.equal((await store.call({
        op: "write",
        handle: opened.handle,
        offset: 0,
        dataBytes: bytes(text),
      }, { binary: true })).status, 0);
      assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
    };
    await make("/src.txt", "new");
    await make("/dst.txt", "old");
    assert.equal((await store.call({ op: "meta", path: "/src.txt", mode: 0o600, offset: 3, length: 4 })).status, 0);
    failRename = true;
    const failed = await store.call({ op: "rename", from: "/src.txt", to: "/dst.txt" });
    assert.equal(failed.status, 8);
    assert.equal(fs.readFileSync(path.join(root, "src.txt"), "utf8"), "new");
    assert.equal(fs.readFileSync(path.join(root, "dst.txt"), "utf8"), "old");
    const replaced = await store.call({ op: "rename", from: "/src.txt", to: "/dst.txt" });
    assert.equal(replaced.status, 0);
    assert.equal(fs.existsSync(path.join(root, "src.txt")), false);
    assert.equal(fs.readFileSync(path.join(root, "dst.txt"), "utf8"), "new");
    const movedStat = await store.call({ op: "stat64", path: "/dst.txt" });
    assert.equal(movedStat.status, 0);
    assert.equal(movedStat.mode, 0o600);
    assert.equal(movedStat.uid, 3);
    assert.equal(movedStat.gid, 4);
    assert.equal((await store.call({ op: "mkdir", path: "/dir" })).status, 0);
    await make("/dir/inside.txt", "inside");
    assert.equal((await store.call({ op: "rename", from: "/dir", to: "/dir/sub" })).status, 13);
    assert.equal(fs.readFileSync(path.join(root, "dir", "inside.txt"), "utf8"), "inside");
    assert.equal((await store.call({ op: "mkdir", path: "/target" })).status, 0);
    await make("/target/keep.txt", "keep");
    assert.equal((await store.call({ op: "rename", from: "/dir", to: "/target" })).status, 12);
    assert.equal(fs.readFileSync(path.join(root, "dir", "inside.txt"), "utf8"), "inside");
    assert.equal(fs.readFileSync(path.join(root, "target", "keep.txt"), "utf8"), "keep");
    assert.equal((await store.call({ op: "rename", from: "/dst.txt", to: "/target" })).status, 4);
    assert.equal((await store.call({ op: "rename", from: "/dir", to: "/dst.txt" })).status, 3);
  } finally {
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rename 规范化同路径成功 no-op，缺失源报 2 且不失效目录快照", async () => {
  let renameAttempts = 0;
  await withStore(async (store, root) => {
    fs.writeFileSync(path.join(root, "same.txt"), "same");
    const before = await store.call({ op: "stat64", path: "/same.txt" });
    assert.equal(before.status, 0);
    const listed = await store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 4096 }, { binary: true });
    assert.equal(listed.status, 0);
    const same = await store.call({ op: "rename", from: "/same.txt", to: "/unused/../same.txt" });
    assert.equal(same.status, 0);
    const missing = await store.call({ op: "rename", from: "/missing.txt", to: "/./missing.txt" });
    assert.equal(missing.status, 2);
    assert.equal(renameAttempts, 0);
    const after = await store.call({ op: "stat64", path: "/same.txt" });
    assert.equal(after.status, 0);
    assert.equal(after.mtimeNs, before.mtimeNs);
    const resumed = await store.call({
      op: "list", path: "/", snapshot: listed.snapshot, cursor: 0, limit: 4096,
    }, { binary: true });
    assert.equal(resumed.status, 0);
    assert.equal(resumed.snapshot, listed.snapshot);
    assert.equal((await store.call({ op: "release", snapshot: listed.snapshot })).status, 0);
  }, {
    faults: {
      rename: () => {
        renameAttempts += 1;
        throw new Error("no-op 不应触发宿主 rename");
      },
    },
  });
});

test("rename 覆盖目标旧句柄仍读旧对象，追加与 resize 不污染新对象，源句柄跟随移动", async () => {
  await withStore(async (store, root) => {
    fs.writeFileSync(path.join(root, "src.txt"), "new");
    fs.writeFileSync(path.join(root, "dst.txt"), "old-target");
    const oldTarget = await store.call({ op: "open", path: "/dst.txt", mode: 2 });
    const oldAppend = await store.call({ op: "open", path: "/dst.txt", mode: 3 });
    const moving = await store.call({ op: "open", path: "/src.txt", mode: 0 });
    assert.equal(oldTarget.status, 0);
    assert.equal(oldAppend.status, 0);
    assert.equal(moving.status, 0);
    assert.equal((await store.call({ op: "rename", from: "/src.txt", to: "/dst.txt" })).status, 0);

    const oldBefore = await store.call({ op: "read", handle: oldTarget.handle, offset: 0, length: 32 }, { binary: true });
    assert.equal(oldBefore.status, 0);
    assert.equal(Buffer.from(oldBefore.dataBytes).toString("utf8"), "old-target");
    assert.equal((await store.call({
      op: "write", handle: oldAppend.handle, offset: 0, dataBytes: bytes("!"),
    }, { binary: true })).status, 0);
    const oldAppended = await store.call({
      op: "read", handle: oldTarget.handle, offset: 0, length: 32, readScratch: new Uint8Array(32),
    }, { binary: true });
    assert.equal(oldAppended.status, 0);
    assert.equal(Buffer.from(oldAppended.dataBytes).toString("utf8"), "old-target!");
    assert.equal((await store.call({ op: "resize", handle: oldTarget.handle, length: 4 })).status, 0);
    const oldResized = await store.call({ op: "read", handle: oldTarget.handle, offset: 0, length: 32 }, { binary: true });
    assert.equal(oldResized.status, 0);
    assert.equal(Buffer.from(oldResized.dataBytes).toString("utf8"), "old-");

    const moved = await store.call({ op: "read", handle: moving.handle, offset: 0, length: 32 }, { binary: true });
    assert.equal(moved.status, 0);
    assert.equal(Buffer.from(moved.dataBytes).toString("utf8"), "new");
    const current = await store.call({ op: "open", path: "/dst.txt", mode: 0 });
    assert.equal(current.status, 0);
    const currentData = await store.call({ op: "read", handle: current.handle, offset: 0, length: 32 }, { binary: true });
    assert.equal(currentData.status, 0);
    assert.equal(Buffer.from(currentData.dataBytes).toString("utf8"), "new");
    const volume = await store.call({ op: "stat64", path: "/" });
    assert.equal(volume.status, 0);
    assert.equal(volume.size, 3);
    assert.equal((await store.call({ op: "close", handle: current.handle })).status, 0);
    assert.equal((await store.call({ op: "close", handle: moving.handle })).status, 0);
    assert.equal((await store.call({ op: "close", handle: oldAppend.handle })).status, 0);
    assert.equal((await store.call({ op: "close", handle: oldTarget.handle })).status, 0);
  });
});

test("同 base 两个 store 的子树 rename 与 unlink 由客根锁串行", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-root-lock-"));
  fs.mkdirSync(path.join(root, "tree"));
  fs.writeFileSync(path.join(root, "tree", "child.txt"), "child");
  let entered;
  const atRename = new Promise((resolve) => {
    entered = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = createStore(root, {
    faults: {
      rename: async () => {
        entered();
        await gate;
      },
    },
  });
  const second = createStore(root);
  let renamed;
  let removed;
  try {
    renamed = first.call({ op: "rename", from: "/tree", to: "/moved" });
    await atRename;
    let removeSettled = false;
    removed = second.call({ op: "remove", path: "/tree/child.txt" }).then((reply) => {
      removeSettled = true;
      return reply;
    });
    for (let index = 0; index < 4; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(removeSettled, false);
    release();
    assert.equal((await renamed).status, 0);
    assert.equal((await removed).status, 2);
    assert.equal(fs.readFileSync(path.join(root, "moved", "child.txt"), "utf8"), "child");
  } finally {
    release();
    await renamed;
    await removed;
    await first.closeAll();
    await second.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rename 宿主提交后 sidecar 写入或替换失败，重开恢复全部元数据", async () => {
  for (const faultName of ["metadata", "metadataReplace"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-rename-recover-"));
    let failMetadata = false;
    let store = createStore(root, {
      faults: {
        [faultName]: () => {
          if (!failMetadata) return;
          failMetadata = false;
          const error = new Error(`injected ${faultName} failure`);
          error.code = "EIO";
          throw error;
        },
      },
    });
    try {
      await putFile(store, "/source.txt", "new-data");
      await putFile(store, "/target.txt", "old-data");
      assert.equal((await store.call({
        op: "setmeta",
        path: "/source.txt",
        mode: 0o640,
        uid: 41,
        gid: 42,
        modified: 1700000000000,
      })).status, 0);
      assert.equal((await store.call({
        op: "setxattr",
        path: "/source.txt",
        name: "user.rename_test",
        dataBytes: bytes("xattr-kept"),
      }, { binary: true })).status, 0);
      assert.equal((await store.call({
        op: "setxattr",
        path: "/source.txt",
        name: "security.selinux",
        dataBytes: bytes("system_u:object_r:rename_test_t:s0"),
      }, { binary: true })).status, 0);
      const before = await store.call({ op: "statx", path: "/source.txt" });
      assert.equal(before.status, 0);

      failMetadata = true;
      const renamed = await store.call({ op: "rename", from: "/source.txt", to: "/target.txt" });
      assert.equal(renamed.status, 8, faultName);
      assert.equal(fs.existsSync(path.join(root, "source.txt")), false);
      assert.equal(fs.readFileSync(path.join(root, "target.txt"), "utf8"), "new-data");
      assert.equal(fs.existsSync(path.join(root, ".zeros-rename-journal.json")), true);
      await store.closeAll();

      store = createStore(root);
      const after = await store.call({ op: "statx", path: "/target.txt" });
      assert.equal(after.status, 0, faultName);
      for (const field of ["mode", "uid", "gid", "dev", "ino", "context"]) {
        assert.equal(after[field], before[field], `${faultName}: ${field}`);
      }
      assert.equal(after.mode, 0o640);
      assert.equal(after.uid, 41);
      assert.equal(after.gid, 42);
      assert.equal(after.context, "system_u:object_r:rename_test_t:s0");
      const xattr = await store.call({ op: "getxattr", path: "/target.txt", name: "user.rename_test" });
      assert.equal(xattr.status, 0);
      assert.equal(Buffer.from(xattr.dataBytes).toString("utf8"), "xattr-kept");
      assert.equal((await store.call({ op: "stat64", path: "/source.txt" })).status, 2);
      assert.equal(fs.readFileSync(path.join(root, "target.txt"), "utf8"), "new-data");
      assert.equal(fs.existsSync(path.join(root, ".zeros-rename-journal.json")), false);
      assert.deepEqual(fs.readdirSync(root).filter((name) => name.includes(".tmp-")), []);
    } finally {
      await store.closeAll();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("rename journal 清理失败后的重复恢复幂等，不会二次移动或清空目标元数据", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-rename-replay-"));
  const clearFault = () => {
    const error = new Error("injected journal cleanup failure");
    error.code = "EIO";
    throw error;
  };
  let before;
  let expectedMetadata;
  try {
    const store = createStore(root, { faults: { renameJournalClear: clearFault } });
    try {
      await putFile(store, "/source.txt", "replay-data");
      assert.equal((await store.call({
        op: "setmeta", path: "/source.txt", mode: 0o604, uid: 51, gid: 52, modified: 0,
      })).status, 0);
      before = await store.call({ op: "statx", path: "/source.txt" });
      assert.equal(before.status, 0);
      /* sidecar 已提交，仅 journal unlink 失败；返回值必须仍是 IO。 */
      assert.equal((await store.call({ op: "rename", from: "/source.txt", to: "/target.txt" })).status, 8);
      assert.equal(fs.existsSync(path.join(root, ".zeros-rename-journal.json")), true);
      expectedMetadata = fs.readFileSync(path.join(root, ".zeros-meta.json"), "utf8");
    } finally {
      await store.closeAll();
    }

    for (let replay = 0; replay < 2; replay += 1) {
      const recovering = createStore(root, { faults: { renameJournalClear: clearFault } });
      try {
        assert.equal((await recovering.call({ op: "ping" })).status, 8);
        assert.equal(fs.readFileSync(path.join(root, ".zeros-meta.json"), "utf8"), expectedMetadata);
        assert.equal(fs.readFileSync(path.join(root, "target.txt"), "utf8"), "replay-data");
        assert.equal(fs.existsSync(path.join(root, "source.txt")), false);
        assert.equal(fs.existsSync(path.join(root, ".zeros-rename-journal.json")), true);
      } finally {
        await recovering.closeAll();
      }
    }

    const recovered = createStore(root);
    try {
      const after = await recovered.call({ op: "statx", path: "/target.txt" });
      assert.equal(after.status, 0);
      assert.equal(after.mode, before.mode);
      assert.equal(after.uid, before.uid);
      assert.equal(after.gid, before.gid);
      assert.equal(after.ino, before.ino);
      assert.equal(after.context, before.context);
      assert.equal(fs.existsSync(path.join(root, ".zeros-rename-journal.json")), false);
    } finally {
      await recovered.closeAll();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("同 base 两个 store 的启动恢复与 rename mutation 由根锁串行", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-recovery-lock-"));
  let failMetadata = false;
  const original = createStore(root, {
    faults: {
      metadata: () => {
        if (!failMetadata) return;
        failMetadata = false;
        const error = new Error("injected metadata failure");
        error.code = "EIO";
        throw error;
      },
    },
  });
  try {
    await putFile(original, "/source.txt", "source-data");
    await putFile(original, "/other.txt", "other-data");
    assert.equal((await original.call({
      op: "setmeta", path: "/source.txt", mode: 0o640, uid: 61, gid: 62, modified: 0,
    })).status, 0);
    failMetadata = true;
    assert.equal((await original.call({ op: "rename", from: "/source.txt", to: "/target.txt" })).status, 8);
  } finally {
    await original.closeAll();
  }

  let entered;
  const atRecover = new Promise((resolve) => {
    entered = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let recoverCalls = 0;
  const recovering = createStore(root, {
    faults: {
      renameRecover: async () => {
        recoverCalls += 1;
        entered();
        await gate;
      },
    },
  });
  const mutating = createStore(root);
  let recovered;
  let mutation;
  try {
    recovered = recovering.call({ op: "statx", path: "/target.txt" });
    await atRecover;
    let mutationSettled = false;
    mutation = mutating.call({ op: "rename", from: "/other.txt", to: "/other-moved.txt" }).then((reply) => {
      mutationSettled = true;
      return reply;
    });
    for (let index = 0; index < 4; index += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(mutationSettled, false);
    release();
    const recoveredReply = await recovered;
    const mutationReply = await mutation;
    assert.equal(recoveredReply.status, 0);
    assert.equal(recoveredReply.mode, 0o640);
    assert.equal(recoveredReply.uid, 61);
    assert.equal(recoveredReply.gid, 62);
    assert.equal(mutationReply.status, 0);
    assert.equal(recoverCalls, 1);
    assert.equal(fs.readFileSync(path.join(root, "target.txt"), "utf8"), "source-data");
    assert.equal(fs.readFileSync(path.join(root, "other-moved.txt"), "utf8"), "other-data");
    assert.equal(fs.existsSync(path.join(root, "source.txt")), false);
    assert.equal(fs.existsSync(path.join(root, "other.txt")), false);
    assert.equal(fs.existsSync(path.join(root, ".zeros-rename-journal.json")), false);
  } finally {
    release();
    await recovered;
    await mutation;
    await recovering.closeAll();
    await mutating.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("两个独立连接同时追加同一文件无覆盖无丢失", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-append-"));
  const first = createStore(root);
  const second = createStore(root);
  try {
    const openFirst = await first.call({ op: "open", path: "/append.bin", mode: 3 });
    const openSecond = await second.call({ op: "open", path: "/append.bin", mode: 3 });
    assert.equal(openFirst.status, 0);
    assert.equal(openSecond.status, 0);
    const chunks = [];
    const calls = [];
    for (let index = 0; index < 16; index += 1) {
      const text = `A-${String(index).padStart(3, "0")}-`.padEnd(64, "a");
      chunks.push(text);
      calls.push(first.call({
        op: "write",
        handle: openFirst.handle,
        offset: 0,
        dataBytes: bytes(text),
      }, { binary: true }));
    }
    for (let index = 0; index < 16; index += 1) {
      const text = `B-${String(index).padStart(3, "0")}-`.padEnd(64, "b");
      chunks.push(text);
      calls.push(second.call({
        op: "write",
        handle: openSecond.handle,
        offset: 0,
        dataBytes: bytes(text),
      }, { binary: true }));
    }
    const replies = await Promise.all(calls);
    for (const reply of replies) {
      assert.equal(reply.status, 0);
      assert.equal(reply.length, 64);
    }
    assert.equal((await first.call({ op: "close", handle: openFirst.handle })).status, 0);
    assert.equal((await second.call({ op: "close", handle: openSecond.handle })).status, 0);
    const bodyData = fs.readFileSync(path.join(root, "append.bin"));
    assert.equal(bodyData.length, chunks.length * 64);
    const seen = new Set();
    for (let at = 0; at < bodyData.length; at += 64) {
      seen.add(bodyData.subarray(at, at + 64).toString("utf8"));
    }
    assert.deepEqual([...seen].sort(), chunks.sort());
  } finally {
    await first.closeAll();
    await second.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resize 可扩本地文件且扩展区逻辑零，打开句柄跟随重命名对象", async () => {
  await withStore(async (store, root) => {
    const opened = await store.call({ op: "open", path: "/grow.bin", mode: 2 });
    assert.equal(opened.status, 0);
    assert.equal((await store.call({
      op: "write",
      handle: opened.handle,
      offset: 0,
      dataBytes: bytes("abc"),
    }, { binary: true })).status, 0);
    const length = 256 * 1024;
    assert.equal((await store.call({ op: "resize", handle: opened.handle, length })).status, 0);
    assert.equal((await store.call({ op: "stat64", path: "/grow.bin" })).size, length);
    const hole = await store.call({ op: "read", handle: opened.handle, offset: 1000, length: 64 }, { binary: true });
    assert.equal(hole.status, 0);
    assert.equal(hole.dataBytes.length, 64);
    assert.ok(hole.dataBytes.every((value) => value === 0));
    assert.equal((await store.call({
      op: "write",
      handle: opened.handle,
      offset: length - 4,
      dataBytes: bytes("tail"),
    }, { binary: true })).status, 0);
    const moved = await store.call({ op: "rename", from: "/grow.bin", to: "/grew.bin" });
    assert.equal(moved.status, 0);
    assert.equal(fs.existsSync(path.join(root, "grow.bin")), false);
    const afterMove = await store.call({
      op: "write",
      handle: opened.handle,
      offset: length,
      dataBytes: bytes("!"),
    }, { binary: true });
    assert.equal(afterMove.status, 0);
    const tail = await store.call({ op: "read", handle: opened.handle, offset: length - 4, length: 5 }, { binary: true });
    assert.equal(tail.status, 0);
    assert.equal(Buffer.from(tail.dataBytes).toString("utf8"), "tail!");
    assert.equal((await store.call({ op: "resize", handle: opened.handle, length: 4 })).status, 0);
    assert.equal((await store.call({ op: "stat64", path: "/grew.bin" })).size, 4);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
  });
});

test("关闭并重启独立 store 后读回哈希一致", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-restart-"));
  const data = Buffer.allocUnsafe(256 * 1024);
  for (let index = 0; index < data.length; index += 1) {
    data[index] = (index * 73 + 29) & 255;
  }
  const expectedHash = crypto.createHash("sha256").update(data).digest("hex");
  let store = createStore(root);
  try {
    const opened = await store.call({ op: "open", path: "/restart.bin", mode: 1 });
    assert.equal(opened.status, 0);
    assert.equal((await store.call({
      op: "write",
      handle: opened.handle,
      offset: 0,
      dataBytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    }, { binary: true })).status, 0);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
  } finally {
    await store.closeAll();
  }
  store = createStore(root);
  try {
    const opened = await store.call({ op: "open", path: "/restart.bin", mode: 0 });
    assert.equal(opened.status, 0);
    const got = await store.call({ op: "read", handle: opened.handle, offset: 0, length: data.length }, { binary: true });
    assert.equal(got.status, 0);
    assert.equal(got.dataBytes.length, data.length);
    assert.equal(crypto.createHash("sha256").update(got.dataBytes).digest("hex"), expectedHash);
    assert.equal((await store.call({ op: "close", handle: opened.handle })).status, 0);
  } finally {
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("断线收尾等待已接受写入完成并落盘，不伪报未提交", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-disconnect-"));
  const store = createStore(root);
  try {
    const opened = await store.call({ op: "open", path: "/inflight.bin", mode: 1 });
    assert.equal(opened.status, 0);
    const write = store.call({
      op: "write",
      handle: opened.handle,
      offset: 0,
      dataBytes: bytes("accepted-before-disconnect"),
    }, { binary: true });
    const closing = store.closeAll();
    const result = await write;
    await closing;
    assert.equal(result.status, 0);
    assert.equal(result.length, Buffer.byteLength("accepted-before-disconnect"));
    assert.equal(fs.readFileSync(path.join(root, "inflight.bin"), "utf8"), "accepted-before-disconnect");
  } finally {
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("目录快照持久化失败报 IO，不留下半成品 token", async () => {
  await withStore(async (store, root) => {
    fs.writeFileSync(path.join(root, "a"), "");
    const failed = await store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 64 }, { binary: true });
    assert.equal(failed.status, 8);
    const again = await store.call({ op: "list", path: "/", snapshot: 1, cursor: 0, limit: 64 }, { binary: true });
    assert.equal(again.status, 14);
  }, {
    faults: {
      snapshot: () => {
        const error = new Error("snapshot state write failed");
        error.code = "EIO";
        throw error;
      },
    },
  });
});

test("目录快照跨重启后目录变了报 STALE", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-snap-stale-"));
  let store = createStore(root);
  let snapshot = 0;
  let next = 0;
  try {
    for (const name of ["a", "b"]) fs.writeFileSync(path.join(root, name), "");
    const first = await store.call({ op: "list", path: "/", snapshot: 0, cursor: 0, limit: 33 }, { binary: true });
    assert.equal(first.status, 0);
    snapshot = first.snapshot;
    next = first.next;
  } finally {
    await store.closeAll();
  }
  fs.writeFileSync(path.join(root, "c"), "");
  store = createStore(root);
  try {
    const stale = await store.call({ op: "list", path: "/", snapshot, cursor: next, limit: 33 }, { binary: true });
    assert.equal(stale.status, 14);
  } finally {
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
