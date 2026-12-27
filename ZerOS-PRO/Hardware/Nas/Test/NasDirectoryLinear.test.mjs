import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createStore } from "../Server/nas-fs.mjs";

function records(body) {
  const out = [];
  let at = 0;
  while (at < body.length) {
    assert.ok(at + 31 <= body.length, "record head truncated");
    assert.equal(body[at], 1);
    const nameBytes = body.readUInt16LE(at + 29);
    const name = body.subarray(at + 31, at + 31 + nameBytes).toString("utf8");
    out.push({ name, size: body.readBigUInt64LE(at + 1), mtimeNs: body.readBigInt64LE(at + 9) });
    at += 31 + nameBytes;
  }
  assert.equal(at, body.length);
  return out;
}

test("目录快照分页不逐页重扫整目录", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-linear-dir-"));
  const store = createStore(root);
  const originalReaddir = fs.promises.readdir;
  let readdirCalls = 0;
  let listedDirs = 0;
  let sortedSummary = null;
  const entries = 180;
  try {
    for (let index = 0; index < entries; index += 1) {
      fs.writeFileSync(path.join(root, `f${String(index).padStart(4, "0")}`), "");
    }
    await store.call({ op: "space" });
    readdirCalls = 0;
    fs.promises.readdir = async function patchedReaddir(...args) {
      readdirCalls += 1;
      return await originalReaddir.apply(this, args);
    };
    let snapshot = 0;
    let cursor = 0;
    let end = 0;
    const names = [];
    while (end === 0) {
      const listed = await store.call({ op: "list", path: "/", snapshot, cursor, limit: 64 });
      assert.equal(listed.status, 0);
      if (snapshot === 0) snapshot = listed.snapshot;
      const page = records(listed.dataBytes);
      assert.ok(page.length >= 1);
      names.push(...page.map((entry) => entry.name));
      cursor = listed.next;
      end = listed.end;
      listedDirs += 1;
    }
    assert.equal(names.length, entries);
    assert.equal(new Set(names).size, entries);
    const sorted = [...names].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    assert.deepEqual(names, sorted);
    /* One directory listing for snapshot creation, not one per page. */
    assert.ok(readdirCalls <= 2, `expected <=2 readdir calls, got ${String(readdirCalls)} for ${String(listedDirs)} pages`);
    sortedSummary = { entries, pages: listedDirs, readdirCalls };
  } finally {
    fs.promises.readdir = originalReaddir;
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log(`nas-linear-dir: ${JSON.stringify(sortedSummary)}`);
});
