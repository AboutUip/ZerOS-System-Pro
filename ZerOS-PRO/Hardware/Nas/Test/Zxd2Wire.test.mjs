import assert from "node:assert/strict";
import test from "node:test";

import {
  Zxd2CqBytes,
  Zxd2SqBytes,
  Zxd2WireError,
  decodeCq,
  decodeRemoteSubmit,
  decodeSq,
  encodeCq,
  encodeRemoteCompletion,
  encodeRemoteSubmit,
  encodeSq,
} from "../../Motherboard/Slot/Expansion/zxd2-wire.mjs";

test("ZXD2 SQ 96 B 与 CQ 64 B 往返", () => {
  const sq = encodeSq({
    endpoint: 7n,
    generation: 3n,
    queue: 0n,
    tag: 11n,
    op: 3n,
    object: 0n,
    inPtr: 0n,
    inCount: 1n,
    outPtr: 0n,
    outCount: 1n,
    deadline: 123456789n,
    reply: 0n,
  });
  assert.equal(sq.length, Zxd2SqBytes);
  const decoded = decodeSq(sq);
  assert.equal(decoded.endpoint, 7n);
  assert.equal(decoded.tag, 11n);
  assert.equal(decoded.op, 3n);
  assert.equal(decoded.deadline, 123456789n);

  const cq = encodeCq({
    endpoint: 7n,
    generation: 3n,
    queue: 0n,
    tag: 11n,
    status: 0n,
    used: 8n,
    detail: 0n,
    timestamp: 987654321n,
  });
  assert.equal(cq.length, Zxd2CqBytes);
  const done = decodeCq(cq);
  assert.equal(done.status, 0n);
  assert.equal(done.used, 8n);
  assert.equal(done.timestamp, 987654321n);
});

test("ZXD2 远端提交带总长度、向量表和输入正文", () => {
  const input = Buffer.alloc(8);
  input.writeBigUInt64LE(1n, 0);
  const payload = encodeRemoteSubmit({
    endpoint: 1n,
    generation: 1n,
    queue: 0n,
    tag: 5n,
    op: 3n,
    object: 0n,
  }, [input], [8]);
  assert.equal(payload.readBigUInt64LE(0), BigInt(payload.length - 8));
  const decoded = decodeRemoteSubmit(payload);
  assert.equal(decoded.sq.tag, 5n);
  assert.equal(decoded.inputs.length, 1);
  assert.equal(decoded.inputs[0].readBigUInt64LE(0), 1n);
  assert.deepEqual(decoded.capacities, [8n]);

  const completion = encodeRemoteCompletion({
    endpoint: 1n,
    generation: 1n,
    queue: 0n,
    tag: 5n,
    status: 0n,
    detail: 0n,
    timestamp: 9n,
  }, Buffer.from([1, 2, 3]));
  assert.equal(completion.length, 64 + 3);
  assert.equal(completion.readBigUInt64LE(40), 3n);
});

test("ZXD2 拒绝截断、错误总长和本地指针", () => {
  assert.throws(() => decodeSq(Buffer.alloc(95)), Zxd2WireError);
  assert.throws(() => decodeCq(Buffer.alloc(63)), Zxd2WireError);
  assert.throws(() => encodeRemoteSubmit({
    endpoint: 1n,
    generation: 1n,
    queue: 0n,
    tag: 1n,
    op: 3n,
    inPtr: 1n,
  }), Zxd2WireError);
  const payload = encodeRemoteSubmit({
    endpoint: 1n,
    generation: 1n,
    queue: 0n,
    tag: 1n,
    op: 3n,
  }, [], []);
  const broken = Buffer.from(payload);
  broken.writeBigUInt64LE(1n, 0);
  assert.throws(() => decodeRemoteSubmit(broken), Zxd2WireError);
});
