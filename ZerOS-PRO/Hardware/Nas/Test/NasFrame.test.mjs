/**
 * NAS 二进制帧 v1 的服务端编解码测试。
 * 运行：node --test ZerOS-PRO/Hardware/Nas/Test/NasFrame.test.mjs
 *
 * 只测 nas-frame.mjs；服务进程和真实 1 MiB 往返在 Server/check.mjs。
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  NasFrameError,
  NasFrameHeader,
  NasFrameKindCarry,
  NasFrameKindControl,
  NasFrameKindOffer,
  NasFrameMagic,
  NasFramePayloadCeil,
  NasFrameTransferCeil,
  NasFrameVersion,
  NasStatusBadArgument,
  NasStatusBadHandle,
  NasStatusBadName,
  NasStatusIo,
  NasStatusOk,
  NasStatusTooLong,
  NasVerbClose,
  NasVerbList,
  NasVerbMeta,
  NasVerbMkdir,
  NasVerbOpen,
  NasVerbReaddir,
  NasVerbRelease,
  NasVerbRename,
  NasVerbSpace,
  NasVerbStat,
  NasVerbStat64,
  NasVerbUtime,
  NasVerbWrite,
  NasVerbWrite64,
  decodeCarryPayload,
  decodeControlPayload,
  decodeFrame,
  decodeOfferPayload,
  encodeCarryPayload,
  encodeControlPayload,
  encodeFrame,
  encodeOfferPayload,
  encodeOfferReply,
  parseOfferRequest,
} from "../Server/nas-frame.mjs";

function rejects(operation, status) {
  assert.throws(operation, (error) => error instanceof NasFrameError && error.status === status);
}

function withHeader({ magic = NasFrameMagic, version = NasFrameVersion, kind = NasFrameKindOffer, flags = 0, tag = 1n, length = 0n } = {}) {
  const frame = Buffer.alloc(NasFrameHeader);
  frame.writeUInt32LE(magic, 0);
  frame.writeUInt8(version, 4);
  frame.writeUInt8(kind, 5);
  frame.writeUInt16LE(flags, 6);
  frame.writeBigUInt64LE(tag, 8);
  frame.writeBigUInt64LE(length, 16);
  return frame;
}

function head(verb, mode = 0, start = 0, span = 0) {
  const bytes = Buffer.alloc(8);
  bytes[0] = verb;
  bytes[1] = mode;
  bytes.writeUInt32LE(start, 2);
  bytes.writeUInt16LE(span, 6);
  return bytes;
}

function pathBytes(guestPath) {
  const name = Buffer.from(guestPath, "utf8");
  const size = Buffer.alloc(2);
  size.writeUInt16LE(name.length, 0);
  return Buffer.concat([size, name]);
}

function pathRequest(verb, guestPath, { mode = 0, start = 0, span = 0, trailer = Buffer.alloc(0) } = {}) {
  return Buffer.concat([head(verb, mode, start, span), pathBytes(guestPath), trailer]);
}

function writeRequest(handle, offset, data) {
  return Buffer.concat([head(NasVerbWrite, 0, offset, handle), data]);
}

function write64Request(handle, offset, data) {
  const header = Buffer.alloc(16);
  header[0] = NasVerbWrite64;
  header[1] = 0;
  header.writeUInt16LE(handle, 6);
  header.writeBigUInt64LE(BigInt(offset), 8);
  return Buffer.concat([header, data]);
}

function listRequest(snapshot, cursor, guestPath, limit) {
  const header = Buffer.alloc(22);
  header[0] = NasVerbList;
  header[1] = 0;
  header.writeBigUInt64LE(BigInt(snapshot), 2);
  header.writeBigUInt64LE(BigInt(cursor), 10);
  header.writeUInt32LE(limit, 18);
  return Buffer.concat([header, pathBytes(guestPath)]);
}

test("帧头往返并回显 tag", () => {
  const payload = Buffer.from([1, 2, 3, 4, 5]);
  const tag = 0x1122334455667788n;
  const frame = encodeFrame(NasFrameKindOffer, tag, payload);
  assert.equal(frame.length, NasFrameHeader + payload.length);
  assert.equal(frame.readUInt32LE(0), NasFrameMagic);
  assert.equal(frame[4], NasFrameVersion);
  assert.equal(frame[5], NasFrameKindOffer);
  assert.equal(frame.readUInt16LE(6), 0);
  assert.equal(frame.readBigUInt64LE(8), tag);
  assert.equal(frame.readBigUInt64LE(16), BigInt(payload.length));
  const decoded = decodeFrame(frame);
  assert.equal(decoded.kind, NasFrameKindOffer);
  assert.equal(decoded.flags, 0);
  assert.equal(decoded.tag, tag);
  assert.deepEqual(decoded.payload, payload);

  const maxTag = encodeFrame(NasFrameKindCarry, 0xffffffffffffffffn, Buffer.alloc(0));
  assert.equal(decodeFrame(maxTag).tag, 0xffffffffffffffffn);
  assert.equal(decodeFrame(maxTag).payload.length, 0);
});

test("ZNP2 write64 64 位偏移与越界拒绝", () => {
  const parsed = parseOfferRequest(write64Request(9, 0x100000000n, Buffer.from("xyz")), 8);
  assert.equal(parsed.status, NasStatusOk);
  assert.equal(parsed.verb, NasVerbWrite64);
  assert.equal(parsed.request.op, "write");
  assert.equal(parsed.request.handle, 9);
  assert.equal(parsed.request.offset, 0x100000000);
  assert.equal(parsed.request.length, 3);
  assert.equal(Buffer.from(parsed.request.dataBytes).toString("utf8"), "xyz");
  const reply = encodeOfferReply(NasVerbWrite64, { length: 3 });
  assert.equal(reply.length, 8);
  assert.equal(reply.readBigUInt64LE(0), 3n);
  assert.equal(parseOfferRequest(write64Request(0, 0x100000000n, Buffer.from("x")), 8).status, NasStatusBadHandle);
  assert.equal(parseOfferRequest(write64Request(9, 0xffffffffffffffffn, Buffer.from("x")), 8).status, NasStatusBadArgument);
  const reserved = write64Request(9, 0x100000000n, Buffer.from("x"));
  reserved.writeUInt32LE(1, 2);
  assert.equal(parseOfferRequest(reserved, 8).status, NasStatusBadArgument);
  assert.equal(parseOfferRequest(Buffer.from([NasVerbWrite64, 0]), 8).status, NasStatusBadArgument);
});

test("ZNP2 1 TiB stat64", () => {
  const parsed = parseOfferRequest(pathRequest(NasVerbStat64, "/big"), 0);
  assert.equal(parsed.status, NasStatusOk);
  assert.equal(parsed.request.op, "stat64");
  const reply = encodeOfferReply(NasVerbStat64, {
    kind: 1,
    size: 1099511627776,
    mtime: 1700000000000,
    mtimeNs: 1700000000000123456n,
    mode: 0o644,
    uid: 0,
    gid: 0,
  });
  assert.equal(reply.length, 29);
  assert.equal(reply.readBigUInt64LE(1), 1099511627776n);
  assert.equal(reply.readBigInt64LE(9), 1700000000000123456n);
  assert.equal(reply.readBigInt64LE(9) % 1000000n, 123456n);
});

test("ZXD2 控制帧载荷", () => {
  const payload = encodeControlPayload(2, 1, 0, 7);
  assert.equal(payload.length, 16);
  assert.deepEqual(decodeControlPayload(payload), { op: 2, queue: 1, targetQueue: 0, value: 7 });
  const frame = encodeFrame(NasFrameKindControl, 9n, payload);
  const decoded = decodeFrame(frame);
  assert.equal(decoded.kind, NasFrameKindControl);
  assert.equal(decoded.tag, 9n);
  assert.deepEqual(decodeControlPayload(decoded.payload), { op: 2, queue: 1, targetQueue: 0, value: 7 });
});

test("512 MiB 单帧正文", () => {
  assert.equal(NasFrameTransferCeil, 536870912);
  assert.equal(NasFramePayloadCeil, NasFrameTransferCeil + 64);
  const payload = Buffer.allocUnsafe(NasFrameTransferCeil);
  payload[0] = 0x5a;
  payload[payload.length - 1] = 0xa5;
  const frame = encodeFrame(NasFrameKindCarry, 0x7n, payload);
  assert.equal(frame.length, NasFrameHeader + NasFrameTransferCeil);
  const decoded = decodeFrame(frame);
  assert.equal(decoded.payload.length, NasFrameTransferCeil);
  assert.equal(decoded.payload[0], 0x5a);
  assert.equal(decoded.payload[decoded.payload.length - 1], 0xa5);
});

test("Offer u16 句柄编号边界", () => {
  const accepted = parseOfferRequest(head(NasVerbClose, 0, 65535), 0);
  assert.equal(accepted.status, NasStatusOk);
  assert.equal(accepted.request.handle, 65535);
  assert.equal(parseOfferRequest(head(NasVerbClose, 0, 65536), 0).status, NasStatusBadHandle);
  assert.equal(parseOfferRequest(writeRequest(65535, 0, Buffer.from([1])), 0).status, NasStatusOk);
  assert.equal(parseOfferRequest(writeRequest(0, 0, Buffer.from([1])), 0).status, NasStatusBadHandle);
  assert.equal(encodeOfferReply(NasVerbOpen, { handle: 65535 }).length, 2);
  rejects(() => encodeOfferReply(NasVerbOpen, { handle: 65536 }), NasStatusIo);
});

test("ZNP2 list 快照与 cursor 线格式", () => {
  const parsed = parseOfferRequest(listRequest(7, 3, "/docs", 64), 4096);
  assert.equal(parsed.status, NasStatusOk);
  assert.equal(parsed.request.op, "list");
  assert.equal(parsed.request.snapshot, 7);
  assert.equal(parsed.request.cursor, 3);
  assert.equal(parsed.request.limit, 64);
  assert.equal(parsed.request.path, "/docs");

  const wideCursor = 0x100000000n + 3n;
  const wideTotal = 0x200000000n + 7n;
  const wide = parseOfferRequest(listRequest(7, wideCursor, "/docs", 64), 4096);
  assert.equal(wide.status, NasStatusOk);
  assert.equal(wide.request.cursor, Number(wideCursor));
  const records = Buffer.from([1, 2, 3]);
  const reply = encodeOfferReply(NasVerbList, {
    snapshot: 7,
    next: Number(wideCursor + 2n),
    total: Number(wideTotal),
    end: 0,
    dataBytes: records,
    length: records.length,
  });
  assert.equal(reply.length, 28);
  assert.equal(reply.readBigUInt64LE(0), 7n);
  assert.equal(reply.readBigUInt64LE(8), wideCursor + 2n);
  assert.equal(reply.readBigUInt64LE(16), wideTotal);
  assert.equal(reply[24], 0);
  assert.deepEqual(reply.subarray(25), records);
  assert.equal(parseOfferRequest(listRequest(7, 0x20000000000000n, "/docs", 64), 4096).status, NasStatusBadArgument);
  assert.equal(parseOfferRequest(listRequest(7, 3, "/docs", NasFrameTransferCeil), NasFrameTransferCeil).status, NasStatusTooLong);
  assert.equal(parseOfferRequest(listRequest(7, 3, "/docs", 64), 80).status, NasStatusTooLong);

  const release = parseOfferRequest(head(NasVerbRelease, 0, 7), 0);
  assert.equal(release.status, NasStatusOk);
  assert.equal(release.request.op, "release");
  assert.equal(release.request.snapshot, 7);
});

test("坏魔数、版本、标志、种类被拒绝且错误回显 tag", () => {
  const tag = 0x0102030405060708n;
  const magic = withHeader({ tag });
  magic[0] ^= 0xff;
  let caught = null;
  try {
    decodeFrame(magic);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof NasFrameError);
  assert.equal(caught.status, NasStatusBadArgument);
  assert.equal(caught.tag, tag);
  assert.equal(caught.kind, NasFrameKindOffer);

  rejects(() => decodeFrame(withHeader({ version: 3 })), NasStatusBadArgument);
  rejects(() => decodeFrame(withHeader({ flags: 1 })), NasStatusBadArgument);
  rejects(() => decodeFrame(withHeader({ kind: 4 })), NasStatusBadArgument);
});

test("截短、尾部多余和长度超界被拒绝", () => {
  const frame = encodeFrame(NasFrameKindOffer, 7n, Buffer.from([9, 9, 9]));
  rejects(() => decodeFrame(frame.subarray(0, NasFrameHeader - 1)), NasStatusBadArgument);
  rejects(() => decodeFrame(frame.subarray(0, frame.length - 1)), NasStatusBadArgument);
  rejects(() => decodeFrame(Buffer.concat([frame, Buffer.from([0])])), NasStatusBadArgument);

  const over = withHeader({ length: BigInt(NasFramePayloadCeil) + 1n });
  rejects(() => decodeFrame(over), NasStatusTooLong);

  const badLength = withHeader({ length: 4n });
  rejects(() => decodeFrame(badLength), NasStatusBadArgument);
});

test("0、1、16376 和 1 MiB 载荷都能往返", () => {
  for (const size of [0, 1, 16376, 1024 * 1024]) {
    const payload = Buffer.alloc(size, 0x5a);
    const frame = encodeFrame(NasFrameKindCarry, 0xabcdefn, payload);
    const decoded = decodeFrame(frame);
    assert.equal(decoded.payload.length, size);
    assert.deepEqual(decoded.payload, payload);
  }
});

test("OFFER 载荷往返并拒绝越界应答上限", () => {
  const request = Buffer.from([1, 0, 1, 0, 0, 0, 0, 0]);
  const payload = encodeOfferPayload(4096, request);
  assert.equal(payload.readBigUInt64LE(0), 4096n);
  const decoded = decodeOfferPayload(payload);
  assert.equal(decoded.replyMax, 4096);
  assert.deepEqual(decoded.request, request);

  rejects(() => decodeOfferPayload(payload.subarray(0, 7)), NasStatusBadArgument);
  const tooBig = Buffer.alloc(8);
  tooBig.writeBigUInt64LE(BigInt(NasFrameTransferCeil) + 1n, 0);
  rejects(() => decodeOfferPayload(tooBig), NasStatusBadArgument);
});

test("OFFER 查看、打开、关闭和空目录解析", () => {
  const looked = parseOfferRequest(pathRequest(NasVerbStat, "/docs/note.txt"), 64);
  assert.equal(looked.status, NasStatusOk);
  assert.equal(looked.verb, NasVerbStat);
  assert.equal(looked.request.op, "stat");
  assert.equal(looked.request.path, "/docs/note.txt");

  const opened = parseOfferRequest(pathRequest(NasVerbOpen, "/docs/note.txt", { mode: 2 }), 64);
  assert.equal(opened.status, NasStatusOk);
  assert.equal(opened.request.op, "open");
  assert.equal(opened.request.path, "/docs/note.txt");
  assert.equal(opened.request.mode, 2);

  const badMode = parseOfferRequest(pathRequest(NasVerbOpen, "/docs/note.txt", { mode: 4 }), 64);
  assert.equal(badMode.status, NasStatusBadArgument);

  const closed = parseOfferRequest(head(NasVerbClose, 0, 7), 0);
  assert.equal(closed.status, NasStatusOk);
  assert.equal(closed.request.op, "close");
  assert.equal(closed.request.handle, 7);

  const badClose = parseOfferRequest(head(NasVerbClose, 0, 0), 0);
  assert.equal(badClose.status, NasStatusBadHandle);

  const made = parseOfferRequest(pathRequest(NasVerbMkdir, "/docs"), 0);
  assert.equal(made.status, NasStatusOk);
  assert.equal(made.request.op, "mkdir");
});

test("OFFER 写入解析保留原始数据，含 1 MiB", () => {
  const small = Buffer.from([0, 255, 65]);
  const parsed = parseOfferRequest(writeRequest(9, 0x1234, small), 8);
  assert.equal(parsed.status, NasStatusOk);
  assert.equal(parsed.verb, NasVerbWrite);
  assert.equal(parsed.request.op, "write");
  assert.equal(parsed.request.handle, 9);
  assert.equal(parsed.request.offset, 0x1234);
  assert.equal(parsed.request.length, small.length);
  assert.deepEqual(Buffer.from(parsed.request.dataBytes), small);

  const large = Buffer.alloc(1024 * 1024, 0x33);
  const big = parseOfferRequest(writeRequest(3, 0x12345678, large), 8);
  assert.equal(big.status, NasStatusOk);
  assert.equal(big.request.offset, 0x12345678);
  assert.equal(big.request.length, large.length);
  assert.deepEqual(Buffer.from(big.request.dataBytes), large);

  const badHandle = parseOfferRequest(writeRequest(0, 0, small), 8);
  assert.equal(badHandle.status, NasStatusBadHandle);
});

test("OFFER 列目录解析按窗口或应答上限取预算", () => {
  const bounded = parseOfferRequest(pathRequest(NasVerbReaddir, "/", { start: 3, span: 100 }), 4096);
  assert.equal(bounded.status, NasStatusOk);
  assert.equal(bounded.request.op, "readdir");
  assert.equal(bounded.request.index, 3);
  assert.equal(bounded.request.limit, 100);

  const fromBudget = parseOfferRequest(pathRequest(NasVerbReaddir, "/", { start: 0, span: 0 }), 4096);
  assert.equal(fromBudget.status, NasStatusOk);
  assert.equal(fromBudget.request.limit, 4096);

  const emptyBudget = parseOfferRequest(pathRequest(NasVerbReaddir, "/"), 0);
  assert.equal(emptyBudget.status, NasStatusTooLong);
});

test("OFFER 改时、改权限、改名和空间解析", () => {
  const times = Buffer.alloc(16);
  times.writeBigInt64LE(-1000n, 0);
  times.writeBigInt64LE(2000n, 8);
  const utime = parseOfferRequest(pathRequest(NasVerbUtime, "/docs", { trailer: times }), 0);
  assert.equal(utime.status, NasStatusOk);
  assert.equal(utime.request.op, "utime");
  assert.equal(utime.request.offset, -1000);
  assert.equal(utime.request.length, 2000);

  const metaBytes = Buffer.alloc(12);
  metaBytes.writeUInt32LE(0o640, 0);
  metaBytes.writeUInt32LE(1000, 4);
  metaBytes.writeUInt32LE(1001, 8);
  const meta = parseOfferRequest(pathRequest(NasVerbMeta, "/docs", { trailer: metaBytes }), 0);
  assert.equal(meta.status, NasStatusOk);
  assert.equal(meta.request.op, "meta");
  assert.equal(meta.request.mode, 0o640);
  assert.equal(meta.request.offset, 1000);
  assert.equal(meta.request.length, 1001);

  const renamed = parseOfferRequest(
    Buffer.concat([head(NasVerbRename), pathBytes("/a"), pathBytes("/b")]),
    0,
  );
  assert.equal(renamed.status, NasStatusOk);
  assert.equal(renamed.request.op, "rename");
  assert.equal(renamed.request.from, "/a");
  assert.equal(renamed.request.to, "/b");

  const trailing = parseOfferRequest(
    Buffer.concat([head(NasVerbRename), pathBytes("/a"), pathBytes("/b"), Buffer.from([0])]),
    0,
  );
  assert.equal(trailing.status, NasStatusBadName);

  const space = parseOfferRequest(head(NasVerbSpace), 0);
  assert.equal(space.status, NasStatusOk);
  assert.equal(space.request.op, "space");

  assert.equal(parseOfferRequest(Buffer.alloc(7), 0).status, NasStatusBadArgument);
  assert.equal(parseOfferRequest(head(99), 0).status, NasStatusBadArgument);
});

test("OFFER 请求里的坏路径被拒绝", () => {
  const atLimit = Buffer.alloc(2);
  atLimit.writeUInt16LE(8192, 0);
  const accepted = Buffer.concat([head(NasVerbStat), atLimit, Buffer.alloc(8192, 0x61)]);
  assert.equal(parseOfferRequest(accepted, 0).status, NasStatusOk);

  const long = Buffer.alloc(2);
  long.writeUInt16LE(8193, 0);
  const escaped = Buffer.concat([head(NasVerbStat), long, Buffer.alloc(8193, 0x61)]);
  assert.equal(parseOfferRequest(escaped, 0).status, NasStatusBadName);

  const badUtf8 = Buffer.concat([head(NasVerbStat), Buffer.from([1, 0, 0xff])]);
  assert.equal(parseOfferRequest(badUtf8, 0).status, NasStatusBadName);

  const shortUtf8 = Buffer.concat([head(NasVerbStat), Buffer.from([3, 0, 0x61])]);
  assert.equal(parseOfferRequest(shortUtf8, 0).status, NasStatusBadName);
});

test("OFFER 应答编码对齐原 replyBytes", () => {
  const stat = encodeOfferReply(NasVerbStat, {
    kind: 1,
    size: 5,
    mtime: 1700000000000,
    mode: 0o644,
    uid: 1000,
    gid: 1001,
    length: 0,
    data: "",
    handle: 0,
    name: "",
  });
  assert.equal(stat.length, 25);
  assert.equal(stat[0], 1);
  assert.equal(stat.readUInt32LE(1), 5);
  assert.equal(stat.readBigInt64LE(5), 1700000000000n);
  assert.equal(stat.readUInt32LE(13), 0o644);
  assert.equal(stat.readUInt32LE(17), 1000);
  assert.equal(stat.readUInt32LE(21), 1001);

  const opened = encodeOfferReply(NasVerbOpen, { handle: 7 });
  assert.deepEqual(opened, Buffer.from([7, 0]));

  const written = encodeOfferReply(NasVerbWrite, { length: 16376 });
  assert.equal(written.length, 8);
  assert.equal(written.readBigUInt64LE(0), 16376n);

  const record = Buffer.from([1, 2, 3, 4]);
  const listed = encodeOfferReply(NasVerbReaddir, { dataBytes: record, length: record.length });
  assert.deepEqual(listed, record);

  const space = encodeOfferReply(NasVerbSpace, { size: 10, length: 20 });
  assert.equal(space.length, 16);
  assert.equal(space.readBigInt64LE(0), 10n);
  assert.equal(space.readBigInt64LE(8), 20n);

  assert.equal(encodeOfferReply(NasVerbClose, {}).length, 0);
  rejects(() => encodeOfferReply(NasVerbStat, { kind: 1, size: -1, mtime: 0, mode: 0, uid: 0, gid: 0 }), NasStatusIo);
  rejects(() => encodeOfferReply(NasVerbOpen, { handle: 0 }), NasStatusIo);
  rejects(() => encodeOfferReply(NasVerbWrite, { length: -1 }), NasStatusIo);
  rejects(() => encodeOfferReply(99, {}), NasStatusIo);
});

test("CARRY 载荷往返，u64 偏移 0x100000000", () => {
  const payload = encodeCarryPayload(3, 0x100000000, 16376);
  assert.equal(payload.length, 24);
  assert.equal(payload.readBigUInt64LE(0), 3n);
  assert.equal(payload.readBigUInt64LE(8), 0x100000000n);
  assert.equal(payload.readBigUInt64LE(16), 16376n);
  const decoded = decodeCarryPayload(payload);
  assert.equal(decoded.handle, 3n);
  assert.equal(decoded.offset, 0x100000000n);
  assert.equal(decoded.count, 16376n);

  const empty = decodeCarryPayload(encodeCarryPayload(1, 0, 0));
  assert.equal(empty.count, 0n);

  rejects(() => decodeCarryPayload(payload.subarray(0, 23)), NasStatusBadArgument);
  rejects(() => decodeCarryPayload(Buffer.concat([payload, Buffer.from([0])])), NasStatusBadArgument);
  rejects(() => encodeCarryPayload(-1, 0, 0), NasStatusBadArgument);
  rejects(() => encodeCarryPayload(1, 0x10000000000000000n, 0), NasStatusBadArgument);
});

test("坏帧之后好帧仍能解，编解码不保留坏状态", () => {
  const good = encodeFrame(NasFrameKindOffer, 0x55n, Buffer.from([1, 2]));
  const bad = Buffer.from(good);
  bad.writeUInt32LE(0, 0);
  rejects(() => decodeFrame(bad), NasStatusBadArgument);
  const decoded = decodeFrame(good);
  assert.equal(decoded.tag, 0x55n);
  assert.deepEqual(decoded.payload, Buffer.from([1, 2]));

  const truncated = encodeFrame(NasFrameKindCarry, 0x66n, Buffer.alloc(8));
  rejects(() => decodeFrame(truncated.subarray(0, 10)), NasStatusBadArgument);
  assert.equal(decodeFrame(truncated).payload.length, 8);
});
