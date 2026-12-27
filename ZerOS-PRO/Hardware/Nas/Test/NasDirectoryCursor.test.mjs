import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { batchRecords, batchRecords64, createStore } from "../Server/nas-fs.mjs";

test("100,000 项目录 cursor 连续分页", () => {
  const entries = Array.from({ length: 100000 }, (_, index) => ({
    name: `f${String(index)}`,
    kind: 1,
    size: index,
    mtime: 1700000000000 + index,
    mode: 0o644,
    uid: 0,
    gid: 0,
  }));
  let cursor = 0;
  let pages = 0;
  let records = 0;
  while (cursor < entries.length) {
    const batch = batchRecords(entries, cursor, 4096);
    assert.equal(batch.status, undefined);
    assert.ok(batch.count > 0);
    cursor += batch.count;
    records += batch.count;
    pages += 1;
    if (pages > 1000) throw new Error("cursor did not advance");
  }
  assert.equal(cursor, 100000);
  assert.equal(records, 100000);
  assert.ok(pages > 1);
  const middle = batchRecords(entries, 50000, 65535);
  assert.equal(middle.status, undefined);
  assert.ok(middle.count > 0);
});

test("100,000 项 64 位大小列表 cursor", () => {
  const entries = Array.from({ length: 100000 }, (_, index) => ({
    name: `f${String(index)}`,
    kind: 1,
    size: 1099511627776 + index,
    mtime: 1700000000000 + index,
    mtimeNs: 1700000000000123456n + BigInt(index),
    mode: 0o644,
    uid: 0,
    gid: 0,
  }));
  let cursor = 0;
  let records = 0;
  while (cursor < entries.length) {
    const batch = batchRecords64(entries, cursor, 4096);
    assert.equal(batch.status, undefined);
    assert.ok(batch.count > 0);
    cursor += batch.count;
    records += batch.count;
    if (records > 100000) throw new Error("cursor did not advance");
  }
  assert.equal(records, 100000);
  const first = batchRecords64(entries, 0, 4096);
  assert.equal(first.body.readBigInt64LE(9), 1700000000000123456n);
});

test("真实文件 stat64 的 ns 时间与 list 记录一致", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-znp2-"));
  const store = createStore(root);
  try {
    fs.writeFileSync(path.join(root, "a.txt"), "hello");
    const seen = await store.call({ op: "stat64", path: "/a.txt" });
    assert.equal(seen.status, 0);
    assert.equal(seen.kind, 1);
    assert.equal(seen.size, 5);
    assert.equal(typeof seen.mtimeNs, "bigint");
    assert.ok(seen.mtimeNs > 0n);
    const listed = await store.call(
      { op: "list", path: "/", snapshot: 0, cursor: 0, limit: 4096 });
    assert.equal(listed.status, 0);
    const body = listed.dataBytes;
    assert.ok(body.length >= 31);
    assert.equal(body[0], 1);
    assert.equal(body.readBigUInt64LE(1), 5n);
    assert.equal(body.readBigInt64LE(9), seen.mtimeNs);
    assert.equal(body.readUInt16LE(29), 5);
    assert.equal(body.subarray(31, 36).toString("utf8"), "a.txt");
    const released = await store.call({ op: "release", snapshot: listed.snapshot });
    assert.equal(released.status, 0);
  } finally {
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
