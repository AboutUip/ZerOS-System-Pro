/**
 * 核对客根不能逃出，以及读写真的落在给出的目录里。
 * 运行：node ZerOS-PRO/Hardware/Nas/Server/check.mjs
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  NasFrameKindCarry,
  NasFrameKindOffer,
  encodeCarryPayload,
  encodeFrame,
  encodeOfferPayload,
  decodeFrame,
} from "./nas-frame.mjs";
import { createStore } from "./nas-fs.mjs";
import { startServer } from "./serve.mjs";

let failed = 0;

function expect(condition, message) {
  if (!condition) {
    process.stderr.write(`${message}\n`);
    failed += 1;
  }
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-nas-"));
const store = createStore(temp);

expect((await store.call({ op: "ping" })).status === 0, "ping 没有成功");
expect((await store.call({ op: "mkdir", path: "/../outside" })).status === 6, "路径逃出客根仍被接受");
expect((await store.call({ op: "mkdir", path: "/docs" })).status === 0, "创建目录失败");
expect((await store.call({ op: "mkdir", path: "/docs" })).status === 11, "重复创建没有报已存在");

const opened = await store.call({ op: "open", path: "/docs/note.txt", mode: 1 });
expect(opened.status === 0 && opened.handle > 0, "创建文件失败");
const written = await store.call({
  op: "write",
  handle: opened.handle,
  offset: 0,
  dataBytes: new TextEncoder().encode("hello"),
});
expect(written.status === 0 && written.length === 5, "写入长度不是 5");
expect((await store.call({ op: "close", handle: opened.handle })).status === 0, "关闭失败");

const reading = await store.call({ op: "open", path: "/docs/note.txt", mode: 0 });
const data = await store.call({ op: "read", handle: reading.handle, offset: 0, length: 16 });
expect(data.status === 0 && Buffer.from(data.dataBytes).toString("utf8") === "hello", "读回的内容不是 hello");
expect((await store.call({ op: "close", handle: reading.handle })).status === 0, "读句柄关闭失败");

const listed = await store.call({ op: "readdir", path: "/docs", index: 0 });
expect(listed.status === 0 && listed.name === "note.txt", "目录第一项不是 note.txt");
expect((await store.call({ op: "readdir", path: "/docs", index: 1 })).status === 2, "目录末尾之后不是未找到");

const extra = await store.call({ op: "open", path: "/docs/a.txt", mode: 1 });
expect(extra.status === 0, "第二个文件创建失败");
expect((await store.call({ op: "close", handle: extra.handle })).status === 0, "第二个文件关闭失败");
const batch = await store.call({ op: "readdir", path: "/docs", index: 0, limit: 64 });
const raw = Buffer.from(batch.dataBytes);
expect(batch.status === 0 && raw.length === batch.length && raw.length > 20, "批量列目录失败");
/* 一项是 27 字节头（种类、大小、修改时间、权限、属主、属组、名字长度）加名字。 */
expect(raw[0] === 1 && raw.readUInt16LE(25) === 5 && raw.subarray(27, 32).toString("utf8") === "a.txt", "批量第一项不是 a.txt");
const fileStamp = BigInt(Math.trunc(fs.statSync(path.join(temp, "docs", "a.txt")).mtimeMs));
expect(raw.readBigInt64LE(5) === fileStamp, "批量修改时间不是宿主文件的");
expect((await store.call({ op: "readdir", path: "/docs", index: 0, limit: 11 })).status === 7, "一项都放不下时不是超出上界");
const one = await store.call({ op: "readdir", path: "/docs", index: 0, limit: 32 });
expect(one.status === 0 && one.length === 32, "预算只够一项时仍返回了两项");

const seen64 = await store.call({ op: "stat64", path: "/docs/note.txt" });
expect(seen64.status === 0 && seen64.kind === 1 && seen64.size === 5, "stat64 没返回 64 位大小");

const seen = await store.call({ op: "stat", path: "/docs/note.txt" });
const noteStamp = Math.trunc(fs.statSync(path.join(temp, "docs", "note.txt")).mtimeMs);
expect(seen.status === 0 && seen.kind === 1 && seen.size === 5 && seen.mtime === noteStamp, "查看文件的种类、大小或修改时间不对");
const docs = await store.call({ op: "stat", path: "/docs" });
const docsStamp = Math.trunc(fs.statSync(path.join(temp, "docs")).mtimeMs);
expect(docs.kind === 2 && docs.size === 0 && docs.mtime === docsStamp, "目录的修改时间不是宿主目录的");

expect((await store.call({ op: "rename", from: "/docs/note.txt", to: "/docs/moved.txt" })).status === 0, "改名失败");
expect((await store.call({ op: "stat", path: "/docs/moved.txt" })).status === 0, "改名后的路径不存在");
expect((await store.call({ op: "remove", path: "/docs/moved.txt" })).status === 0, "删除文件失败");
expect((await store.call({ op: "remove", path: "/docs/a.txt" })).status === 0, "删除批量文件失败");
expect((await store.call({ op: "remove", path: "/docs" })).status === 0, "删除空目录失败");
expect(fs.existsSync(path.join(temp, "docs")) === false, "客根里还留着 docs");
expect((await store.call({ op: "open", path: "C:/windows", mode: 0 })).status === 6, "盘符路径被接受");

expect((await store.call({ op: "mkdir", path: "/cursor" })).status === 0, "目录快照目录创建失败");
for (const name of ["a", "b", "c", "d", "e"]) {
  const made = await store.call({ op: "open", path: `/cursor/${name}.txt`, mode: 1 });
  expect(made.status === 0, "目录快照文件创建失败");
  expect((await store.call({ op: "close", handle: made.handle })).status === 0, "目录快照文件关闭失败");
}
const firstBatch = await store.call({ op: "list", path: "/cursor", snapshot: 0, cursor: 0, limit: 60 });
expect(firstBatch.status === 0 && firstBatch.snapshot > 0 && firstBatch.next > 0 && firstBatch.end === 0, "目录快照首批失败");
const secondBatch = await store.call({
  op: "list", path: "/cursor", snapshot: firstBatch.snapshot, cursor: firstBatch.next, limit: 4096,
});
expect(secondBatch.status === 0 && secondBatch.snapshot === firstBatch.snapshot && secondBatch.next > firstBatch.next, "目录快照续传失败");
fs.writeFileSync(path.join(temp, "cursor", "f.txt"), "f");
expect((await store.call({ op: "list", path: "/cursor", snapshot: firstBatch.snapshot, cursor: secondBatch.next, limit: 4096 })).status === 14, "目录变化后旧快照没有报过期");
expect((await store.call({ op: "release", snapshot: firstBatch.snapshot })).status === 14, "已过期快照仍可释放");
const fresh = await store.call({ op: "list", path: "/cursor", snapshot: 0, cursor: 0, limit: 4096 });
expect(fresh.status === 0 && fresh.snapshot > 0 && fresh.end === 1, "新目录快照没有覆盖新增文件");
expect((await store.call({ op: "release", snapshot: fresh.snapshot })).status === 0, "目录快照释放失败");
expect((await store.call({ op: "list", path: "/cursor", snapshot: fresh.snapshot, cursor: 0, limit: 4096 })).status === 14, "释放后的快照仍可使用");

const handleFile = await store.call({ op: "open", path: "/handles.txt", mode: 1 });
expect(handleFile.status === 0, "句柄测试文件创建失败");
expect((await store.call({ op: "close", handle: handleFile.handle })).status === 0, "句柄测试文件关闭失败");
const many = [];
for (let index = 0; index < 4096; index += 1) {
  const opened = await store.call({ op: "open", path: "/handles.txt", mode: 0 });
  expect(opened.status === 0, `第 ${String(index + 1)} 个句柄打开失败`);
  if (opened.status !== 0) break;
  many.push(opened.handle);
}
expect(many.length === 4096, "没有打开 4096 个句柄");
expect((await store.call({ op: "open", path: "/handles.txt", mode: 0 })).status === 7, "第 4097 个句柄没有报超出上界");
for (const handle of many) {
  expect((await store.call({ op: "close", handle })).status === 0, "批量句柄关闭失败");
}

await store.closeAll();

/** 一条连接只收二进制帧，按 FIFO 配答复。 */
function openSession(port) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${String(port)}/fs`);
    socket.binaryType = "arraybuffer";
    const pending = [];
    let failure = null;
    let opened = false;
    socket.addEventListener("message", (event) => {
      const waiter = pending.shift();
      if (waiter === undefined) {
        return;
      }
      if (!(event.data instanceof ArrayBuffer)) {
        waiter.reject(new Error("二进制答复类型不对"));
        return;
      }
      try {
        waiter.resolve(decodeFrame(Buffer.from(event.data)));
      } catch (error) {
        waiter.reject(error instanceof Error ? error : new Error("二进制答复坏了"));
      }
    });
    const drop = (message) => {
      failure = new Error(message);
      for (const waiter of pending.splice(0, pending.length)) {
        waiter.reject(failure);
      }
    };
    socket.addEventListener("close", () => {
      drop("连接已关闭");
    });
    socket.addEventListener("error", () => {
      drop("websocket");
      if (!opened) {
        reject(new Error("websocket"));
      }
    });
    socket.addEventListener("open", () => {
      opened = true;
      resolve({
        binary(frame) {
          return new Promise((resolveCall, rejectCall) => {
            if (failure !== null) {
              rejectCall(failure);
              return;
            }
            pending.push({ resolve: resolveCall, reject: rejectCall });
            try {
              socket.send(frame);
            } catch (error) {
              pending.pop();
              rejectCall(error instanceof Error ? error : new Error("发送失败"));
            }
          });
        },
        close() {
          return new Promise((resolveClose) => {
            if (socket.readyState === WebSocket.CLOSED) {
              resolveClose();
              return;
            }
            socket.addEventListener("close", () => resolveClose(), { once: true });
            socket.close();
          });
        },
      });
    }, { once: true });
  });
}

const started = await startServer(temp, 0);
const session = await openSession(started.port);

function offerHead(verb, mode, start, span) {
  const head = Buffer.alloc(8);
  head[0] = verb;
  head[1] = mode;
  head.writeUInt32LE(start, 2);
  head.writeUInt16LE(span, 6);
  return head;
}

function pathVector(verb, guestPath, options = {}) {
  const name = Buffer.from(guestPath, "utf8");
  const size = Buffer.alloc(2);
  size.writeUInt16LE(name.length, 0);
  return Buffer.concat([
    offerHead(verb, options.mode ?? 0, options.start ?? 0, options.span ?? 0),
    size,
    name,
  ]);
}

function writeVector(handle, offset, data) {
  return Buffer.concat([offerHead(5, 0, offset, handle), data]);
}

let tagCounter = 1n;

function nextTag() {
  const tag = tagCounter;
  tagCounter += 1n;
  return tag;
}

async function offer(request, replyMax) {
  const tag = nextTag();
  const reply = await session.binary(encodeFrame(NasFrameKindOffer, tag, encodeOfferPayload(replyMax, request)));
  if (reply.kind !== NasFrameKindOffer || reply.tag !== tag) {
    throw new Error("OFFER 答复与请求不对应");
  }
  const status = reply.payload[0];
  if (status === undefined) {
    throw new Error("OFFER 答复没有状态");
  }
  return { status, bytes: reply.payload.subarray(1) };
}

async function carry(handle, offset, count) {
  const tag = nextTag();
  const reply = await session.binary(encodeFrame(NasFrameKindCarry, tag, encodeCarryPayload(handle, offset, count)));
  if (reply.kind !== NasFrameKindCarry || reply.tag !== tag) {
    throw new Error("CARRY 答复与请求不对应");
  }
  const status = reply.payload[0];
  if (status === undefined) {
    throw new Error("CARRY 答复没有状态");
  }
  return { status, bytes: reply.payload.subarray(1) };
}

const body = await offer(offerHead(12, 0, 0, 0), 16);
expect(body.status === 0 && body.bytes.length === 16, "二进制空间查询没有成功");

const streamOpened = await offer(pathVector(2, "/stream.bin", { mode: 2 }), 64);
expect(streamOpened.status === 0 && streamOpened.bytes.length === 2, "二进制 OFFER 打开失败");
const streamHandle = streamOpened.bytes.length === 2 ? streamOpened.bytes.readUInt16LE(0) : 0;
expect(streamHandle > 0, "二进制 OFFER 没有给句柄");

const payload = Buffer.alloc(1024 * 1024);
for (let index = 0; index < payload.length; index += 1) {
  payload[index] = (index * 31 + 7) & 255;
}
if (streamHandle > 0) {
  const written = await offer(writeVector(streamHandle, 0, payload), 8);
  expect(written.status === 0 && written.bytes.length === 8, "二进制 OFFER 写入 1 MiB 没有 8 字节长度");
  expect(written.bytes.length === 8 && written.bytes.readBigUInt64LE(0) === BigInt(payload.length), "二进制 OFFER 写入长度不是 1 MiB");

  const stat = await offer(pathVector(1, "/stream.bin"), 32);
  expect(stat.status === 0 && stat.bytes.length === 25 && stat.bytes[0] === 1, "二进制 OFFER 查看失败");
  expect(stat.bytes.length === 25 && stat.bytes.readUInt32LE(1) === payload.length, "二进制 OFFER 查看大小不是 1 MiB");

  const listing = await offer(pathVector(9, "/", { start: 0, span: 0 }), 4096);
  expect(listing.status === 0 && listing.bytes.length >= 27, "二进制 OFFER 列目录失败");
  expect(listing.bytes.length >= 27 && listing.bytes.readUInt16LE(25) > 0, "二进制 OFFER 列目录没有名字");

  const read = await carry(streamHandle, 0, payload.length);
  expect(read.status === 0 && read.bytes.length === payload.length, "CARRY 1 MiB 长度不对");
  const wroteHash = crypto.createHash("sha256").update(payload).digest("hex");
  const readHash = crypto.createHash("sha256").update(read.bytes).digest("hex");
  expect(wroteHash === readHash, "CARRY 1 MiB 哈希不一致");
  expect(Buffer.compare(Buffer.from(read.bytes), payload) === 0, "CARRY 1 MiB 字节不一致");

  const beyond = await carry(streamHandle, 0x100000000, 16);
  expect(beyond.status === 0 && beyond.bytes.length === 0, "64 位偏移越界读不是空");

  const closed = await offer(offerHead(3, 0, streamHandle, 0), 0);
  expect(closed.status === 0 && closed.bytes.length === 0, "二进制 OFFER 关闭失败");
}

/* 故意把连接级句柄留给服务关闭，覆盖 server.close 与 connection.closeAll 的收尾边界。 */
const abandoned = await offer(pathVector(2, "/abandoned.bin", { mode: 2 }), 64);
expect(abandoned.status === 0 && abandoned.bytes.length === 2, "服务关闭回归文件打开失败");

/* 坏魔数的完整帧要回状态 13，连接不能死；随后二进制查询仍要通。 */
const badTag = nextTag();
const bad = encodeFrame(NasFrameKindOffer, badTag, Buffer.from([0]));
bad[0] = 0;
const badReply = await session.binary(bad);
expect(badReply.kind === NasFrameKindOffer && badReply.tag === badTag, "坏帧回显的 kind/tag 不对");
expect(badReply.payload[0] === 13, "坏魔数没有回状态 13");

const truncated = await session.binary(Buffer.from([0x81, 0x00]));
expect(truncated.payload[0] === 13, "截短帧没有回状态 13");

const after = await offer(offerHead(12, 0, 0, 0), 16);
expect(after.status === 0 && after.bytes.length === 16, "二进制流量后的空间查询没有成功");

await session.close();
const textCode = await new Promise((resolveText, rejectText) => {
  const ws = new WebSocket(`ws://127.0.0.1:${String(started.port)}/fs`);
  ws.addEventListener("open", () => ws.send(JSON.stringify({ op: "ping" })));
  ws.addEventListener("close", (event) => resolveText(event.code));
  ws.addEventListener("error", () => rejectText(new Error("text probe websocket")));
});
expect(textCode === 1003, "文本 JSON 帧没有被 1003 拒绝");
await started.close();
fs.rmSync(temp, { recursive: true, force: true });

if (failed > 0) {
  process.stderr.write(`${String(failed)} 项没通过\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("nas fs ok\n");
}
