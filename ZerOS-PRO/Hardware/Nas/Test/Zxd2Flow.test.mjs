import assert from "node:assert/strict";
import test from "node:test";

import {
  Zxd2Depth,
  Zxd2FlightBytes,
  Zxd2Queues,
  Zxd2Segments,
  Zxd2TransferBytes,
  Zxd2FlowError,
  createZxd2Flow,
} from "../Server/nas-flow.mjs";

test("ZXD2 能力字段", () => {
  assert.equal(Zxd2TransferBytes, 536870912);
  assert.equal(Zxd2FlightBytes, 1073741824);
  assert.equal(Zxd2Segments, 4096);
  assert.equal(Zxd2Queues, 8);
  assert.equal(Zxd2Depth, 256);
});

test("单方向 512 MiB 与 1 GiB 在途", () => {
  const flow = createZxd2Flow();
  const first = flow.submit(1, 512 * 1024 * 1024, 1);
  assert.ok(first !== null);
  const second = flow.submit(2, 512 * 1024 * 1024, 1);
  assert.ok(second !== null);
  assert.equal(flow.submit(3, 1, 1), null);
  assert.equal(flow.stats().flightBytes, Zxd2FlightBytes);
  assert.equal(flow.complete(1, first.tag), true);
  const third = flow.submit(3, 512 * 1024 * 1024, 1);
  assert.ok(third !== null);
  assert.equal(flow.complete(2, second.tag), true);
  assert.equal(flow.complete(3, third.tag), true);
});

test("每队列深度 256 与 4096 段", () => {
  const flow = createZxd2Flow();
  const tickets = [];
  for (let index = 0; index < Zxd2Depth; index += 1) {
    const ticket = flow.submit(1, 1, 1);
    assert.ok(ticket !== null);
    tickets.push(ticket);
  }
  assert.equal(flow.submit(1, 1, 1), null);
  for (const ticket of tickets) {
    assert.equal(flow.complete(1, ticket.tag), true);
  }
  assert.equal(flow.reap(1), Zxd2Depth);
  const big1 = flow.submit(2, Zxd2TransferBytes, 1);
  const big2 = flow.submit(3, Zxd2TransferBytes, 1);
  assert.ok(big1 !== null && big2 !== null);
  assert.equal(flow.submit(4, 1, 1), null);
  assert.equal(flow.complete(2, big1.tag), true);
  assert.equal(flow.complete(3, big2.tag), true);
  const full = flow.submit(4, 1, Zxd2Segments);
  assert.ok(full !== null);
  assert.equal(flow.submit(5, 1, 1), null);
  assert.equal(flow.complete(4, full.tag), true);
  assert.ok(flow.submit(5, 1, 1) !== null);
});

test("cancel 不伪造完成，barrier 等到终态", () => {
  const flow = createZxd2Flow();
  const first = flow.submit(1, 16, 1);
  const second = flow.submit(1, 16, 1);
  assert.ok(first !== null && second !== null);
  assert.equal(flow.cancel(1, first.tag), true);
  assert.equal(flow.barrierReady(1, second.tag), false);
  /* 取消是终态：会有一笔 CANCELLED 完成项，但原请求不算 done。 */
  assert.equal(flow.poll(1), 1);
  assert.equal(flow.complete(1, first.tag), false);
  assert.equal(flow.complete(1, second.tag), true);
  assert.equal(flow.barrierReady(1, second.tag), true);
  assert.equal(flow.poll(1), 2);
  assert.equal(flow.reap(1), 2);
  assert.throws(() => flow.submit(0, 1, 1), Zxd2FlowError);
  assert.throws(() => flow.submit(1, Zxd2TransferBytes + 1, 1), Zxd2FlowError);
});
