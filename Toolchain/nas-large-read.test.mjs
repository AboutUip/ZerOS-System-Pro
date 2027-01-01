import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import {
  NasFrameKindQueue,
  decodeFrame,
  encodeFrame,
} from "../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs";
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";
import {
  decodeRemoteCompletion,
  encodeRemoteSubmit,
} from "../ZerOS-PRO/Hardware/Motherboard/Slot/Expansion/zxd2-wire.mjs";

const fileBytes = 536870912;
let tag = 0;
let socket;
let started;
const pending = new Map();
const word = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const asBuffer = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const pathBytes = Buffer.from("/tmp/big512.bin");
const countedPath = Buffer.concat([word(pathBytes.length), pathBytes]);

const scratch = path.resolve(process.env.NAS_TEST_WORK || os.tmpdir());
fs.mkdirSync(scratch, { recursive: true });
const work = fs.mkdtempSync(path.join(scratch, "nas-large-read-"));
try {
  const root = path.join(work, "Root");
  const filePath = path.join(root, "tmp/big512.bin");
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, "wx+");
  try {
    const head = Buffer.alloc(4);
    head.writeUInt32LE(0x12345678, 0);
    fs.writeSync(fd, head, 0, head.length, 0);
    fs.ftruncateSync(fd, fileBytes);
    const tail = Buffer.alloc(4);
    tail.writeUInt32LE(0x9abcdef0, 0);
    fs.writeSync(fd, tail, 0, tail.length, fileBytes - tail.length);
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(fs.statSync(filePath).size, fileBytes);

  started = await startServer(root, 0);
  /* Node 内置 WebSocket 在 128 MiB 处断连；ws 可配置上限，覆盖 NAS 的 512 MiB 线协议。 */
  socket = new WebSocket(`ws://127.0.0.1:${started.port}/fs`, {
    maxPayload: fileBytes + 1024,
    perMessageDeflate: false,
  });
  socket.binaryType = "arraybuffer";
  socket.onmessage = (event) => {
    try {
      const frame = decodeFrame(new Uint8Array(event.data));
      const item = pending.get(frame.tag.toString());
      if (item !== undefined) {
        pending.delete(frame.tag.toString());
        clearTimeout(item.timer);
        item.resolve(frame.payload);
      }
    } catch (error) {
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(error);
      }
      pending.clear();
    }
  };
  socket.on("close", () => {
    const error = new Error("NAS WebSocket closed before completion");
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
  });
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  async function call(op, inputs, outputs, submissionTag) {
    tag += 1;
    const current = BigInt(tag);
    const request = encodeFrame(NasFrameKindQueue, current, encodeRemoteSubmit({
      endpoint: 1n,
      generation: 1n,
      queue: 1n,
      tag: BigInt(submissionTag),
      op: BigInt(op),
      object: 0n,
    }, inputs, outputs));
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(current.toString());
        reject(new Error(`timeout op=${op}`));
      }, 60000);
      pending.set(current.toString(), { resolve, reject, timer });
    });
    socket.send(request);
    const decoded = decodeRemoteCompletion(await response);
    return { cq: decoded.cq, result: asBuffer(decoded.result) };
  }

  async function runBoot() {
    /* 线帧 tag 在宿主重启后保持递增，客机 SQ tag 从 1 重新开始。 */
    let submissionTag = 0;
    const submit = (op, inputs, outputs) => {
      submissionTag += 1;
      return call(op, inputs, outputs, submissionTag);
    };
    const opened = await submit(1, [word(1), countedPath], [8]);
    assert.equal(opened.cq.status, 0n);
    assert.equal(opened.result.length, 8);
    const handle = opened.result.readBigUInt64LE(0);
    const held = await submit(22, [word(handle)], [56]);
    assert.equal(held.cq.status, 0n);
    assert.equal(held.cq.used, 56n);
    assert.ok(held.result.readBigUInt64LE(0) > 0n);
    assert.equal(held.result.readBigUInt64LE(8), 1n);
    assert.equal(held.result.readBigUInt64LE(16), BigInt(fileBytes));
    const before = Date.now();
    const read = await submit(2, [Buffer.concat([word(handle), word(0), word(fileBytes)])], [fileBytes]);
    assert.equal(read.cq.status, 0n);
    assert.equal(read.cq.used, BigInt(fileBytes));
    assert.equal(read.result.length, fileBytes);
    assert.equal(read.result.readUInt32LE(0), 0x12345678);
    assert.equal(read.result.readUInt32LE(fileBytes - 4), 0x9abcdef0);
    const elapsed = Date.now() - before;
    const closed = await submit(5, [word(handle)], []);
    assert.equal(closed.cq.status, 0n);
    assert.equal(closed.result.length, 0);

    const stat = await submit(6, [countedPath], [48]);
    assert.equal(stat.cq.status, 0n);
    assert.equal(stat.cq.used, 48n);
    assert.equal(stat.result.readBigUInt64LE(0), 1n);
    assert.equal(stat.result.readBigUInt64LE(8), BigInt(fileBytes));
    return elapsed;
  }

  const firstElapsed = await runBoot();
  const secondElapsed = await runBoot();
  console.log(`nas-large-read: two boot cycles with reused SQ tags passed; 512 MiB content and follow-up stat ok (${firstElapsed} ms, ${secondElapsed} ms)`);
} finally {
  try {
    if (socket !== undefined && socket.readyState !== WebSocket.CLOSED) {
      const closed = new Promise((resolve) => socket.once("close", resolve));
      socket.close();
      await closed;
    }
    await started?.close();
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
assert.equal(fs.existsSync(work), false);
