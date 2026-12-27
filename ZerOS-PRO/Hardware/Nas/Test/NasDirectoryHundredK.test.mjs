import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createStore } from "../Server/nas-fs.mjs";

const enabled = process.env.ZEROS_NAS_100K === "1";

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

test("真实 100,000 项目录 list 游标无漏无重", { skip: !enabled }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-100k-"));
  const store = createStore(root);
  const started = Date.now();
  try {
    for (let index = 0; index < 100000; index += 1) {
      fs.writeFileSync(path.join(root, `f${String(index).padStart(6, "0")}`), "");
    }
    const created = Date.now();
    let snapshot = 0;
    let cursor = 0;
    let end = 0;
    const names = [];
    let pages = 0;
    while (end === 0) {
      const listed = await store.call({ op: "list", path: "/", snapshot, cursor, limit: 4096 });
      assert.equal(listed.status, 0);
      if (snapshot === 0) snapshot = listed.snapshot;
      assert.equal(listed.next, cursor + records(listed.dataBytes).length);
      const page = records(listed.dataBytes);
      assert.ok(page.length > 0);
      names.push(...page.map((entry) => entry.name));
      cursor = listed.next;
      end = listed.end;
      pages += 1;
    }
    const listedAt = Date.now();
    assert.equal(names.length, 100000);
    assert.equal(new Set(names).size, 100000);
    const sorted = [...names].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    assert.deepEqual(names, sorted);
    assert.equal(names[0], "f000000");
    assert.equal(names.at(-1), "f099999");
    const released = await store.call({ op: "release", snapshot });
    assert.equal(released.status, 0);
    console.log(`100k: create=${created - started}ms list=${listedAt - created}ms pages=${pages}`);
  } finally {
    await store.closeAll();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
