/**
 * B2 item 1: unified ZXD2 SQ/CQ transport reference.
 * Covers batch descriptors + credits + doorbell, control queue independence and
 * resource release when data plane is full, single terminal state, cancellation
 * OK/BUSY/NOTFOUND, absolute deadline TIMEOUT, remote binary deadline field,
 * and BAR batch doorbell/deadline behavior.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  Zxd2Depth,
  Zxd2FlightBytes,
  Zxd2StatusAgain,
  Zxd2StatusBusy,
  Zxd2StatusCancelled,
  Zxd2StatusInvalid,
  Zxd2StatusNotFound,
  Zxd2StatusOk,
  Zxd2StatusTimeout,
  Zxd2TransferBytes,
  Zxd2FlowError,
  createZxd2Flow,
} from "../ZerOS-PRO/Hardware/Nas/Server/nas-flow.mjs";
import {
  decodeCq,
  decodeRemoteSubmit,
  decodeSq,
  encodeCq,
  encodeRemoteSubmit,
  encodeSq,
} from "../ZerOS-PRO/Hardware/Motherboard/Slot/Expansion/zxd2-wire.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const { outputFiles } = await build({
  stdin: {
    contents: `import { ZerOS as D } from "./Host/Zxd2Device";
      import { ZerOS as R } from "./Enum/Zxd2Register";
      import { ZerOS as C } from "./Config/Zxd2Config";
      import { ZerOS as P } from "../Motherboard/Slot/Expansion/ExpansionPort";
      export const createZxd2Device = D.Hardware.Expansion.createZxd2Device;
      export const Reg = R.Hardware.Expansion.Zxd2Register;
      export const Field = R.Hardware.Expansion.Zxd2QueueField;
      export const Config = C.Hardware.Expansion;
      export const Slot = P.Hardware.Motherboard.Slot;`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Expansion"),
    sourcefile: "zxd2-transport-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const deviceModule = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { createZxd2Device, Reg, Field, Config, Slot } = deviceModule;

/* 1. Batch descriptors, doorbell credits, prevalidation and control queue independence. */
{
  const flow = createZxd2Flow({ queues: 2, depth: 2, transferBytes: 100, segments: 3, flightBytes: 80 });
  assert.throws(() => flow.submitBatch(1, [{ bytes: 10, tag: 1 }, { bytes: 0, tag: 2 }]), Zxd2FlowError, "invalid batch rejected before accept");
  assert.equal(flow.stats().flightBytes, 0, "prevalidation failure accepts nothing");
  assert.throws(() => flow.submitBatch(1, [{ bytes: 10, tag: 1 }, { bytes: 10, tag: 1 }]), Zxd2FlowError, "duplicate batch tag rejected");
  const batch = flow.submitBatch(1, [
    { bytes: 80, segments: 1, tag: 1 },
    { bytes: 80, segments: 1, tag: 2 },
    { bytes: 1, segments: 1, tag: 3 },
  ]);
  assert.equal(batch.count, 1, "partial prefix accepted at flightBytes limit");
  assert.equal(batch.remaining, 2);
  assert.equal(batch.blockedBy, "flightBytes");
  assert.equal(flow.submit(1, 1, 1, { tag: 3 }), null, "flight limit blocks new data");
  const cancelled = flow.controlCancel(1, 1);
  assert.equal(cancelled.status, Zxd2StatusOk, "control queue runs while data plane is flight-full");
  assert.equal(flow.stats().flightBytes, 0, "cancel releases flightBytes");
  assert.equal(flow.stateOf(1, 1).status, Zxd2StatusCancelled);
  const retry = flow.submit(1, 10, 1, { tag: 3 });
  assert.ok(retry !== null, "released flight admits new data before reap");
  assert.equal(flow.controlWait(1, 1).status, Zxd2StatusOk);
  assert.equal(flow.controlBarrier(1, 3).status, Zxd2StatusAgain, "barrier waits for tag 3 pending");
  assert.equal(flow.controlCancel(1, 3).status, Zxd2StatusOk);
  assert.equal(flow.controlBarrier(1, 3).status, Zxd2StatusOk, "barrier satisfied after cancel terminal");
  assert.equal(flow.controlPoll(1).ready, 2, "poll is non-consuming");
  assert.equal(flow.reap(1, 1), 1, "reap through tag frees only tag 1");
  assert.equal(flow.stateOf(1, 1), null);
  assert.ok(flow.stateOf(1, 3) !== null);
}

/* 2. Single terminal transition, started/cancel BUSY, absolute deadline TIMEOUT. */
{
  const flow = createZxd2Flow({ queues: 1, depth: 4, transferBytes: 100, segments: 4, flightBytes: 100 });
  const pending = flow.submit(1, 10, 1, { tag: 10, deadline: 100n });
  assert.ok(pending !== null);
  assert.equal(flow.expire(99n), 0);
  assert.equal(flow.expire(100n), 1, "pending deadline expires");
  assert.deepEqual(flow.stateOf(1, 10), { state: "timeout", status: Zxd2StatusTimeout, deadline: 100n, terminal: true });
  assert.equal(flow.complete(1, 10), false, "timeout is single terminal");
  assert.equal(flow.finish(1, 10, Zxd2StatusOk, 5), false, "cannot overwrite terminal");
  assert.equal(flow.cancelResult(1, 10), Zxd2StatusNotFound, "cancel after terminal not found");

  const started = flow.submit(1, 20, 1, { tag: 11, deadline: 100n });
  assert.ok(started !== null);
  assert.equal(flow.begin(1, 11), true);
  assert.equal(flow.cancelResult(1, 11), Zxd2StatusBusy, "started item cancel is BUSY");
  assert.equal(flow.expire(999n), 0, "started item is irreversible and waits real result");
  assert.equal(flow.finish(1, 11, Zxd2StatusOk, 7, 55n), true);
  assert.equal(flow.finish(1, 11, Zxd2StatusInvalid, 0), false, "duplicate terminal rejected");
  assert.equal(flow.stateOf(1, 11).state, "succeeded");
  assert.equal(flow.stateOf(1, 11).status, Zxd2StatusOk);

  const cancelPending = flow.submit(1, 5, 1, { tag: 12 });
  assert.ok(cancelPending !== null);
  assert.equal(flow.cancelResult(1, 12), Zxd2StatusOk);
  assert.equal(flow.cancelResult(1, 12), Zxd2StatusNotFound);
  assert.equal(flow.stateOf(1, 12).status, Zxd2StatusCancelled);
  assert.equal(flow.complete(1, 12), false);
  assert.equal(flow.controlCancel(1, 99).status, Zxd2StatusNotFound);
}

/* 3. Default capacity pressure: full data queue frees slots only by CQ reap; flight frees on cancel. */
{
  const flow = createZxd2Flow();
  const first = flow.submit(1, Zxd2TransferBytes, 1, { tag: 1 });
  const second = flow.submit(2, Zxd2TransferBytes, 1, { tag: 2 });
  assert.ok(first !== null && second !== null);
  assert.equal(flow.stats().flightBytes, Zxd2FlightBytes);
  assert.equal(flow.submit(3, 1, 1, { tag: 3 }), null);
  assert.equal(flow.controlCancel(1, 1).status, Zxd2StatusOk);
  assert.equal(flow.stats().flightBytes, Zxd2TransferBytes);
  assert.ok(flow.submit(3, 1, 1, { tag: 3 }) !== null);

  const depthFlow = createZxd2Flow({ queues: 1, depth: 2, transferBytes: 10, segments: 2, flightBytes: 100 });
  const filled = depthFlow.submitBatch(1, [{ bytes: 1, tag: 1 }, { bytes: 1, tag: 2 }, { bytes: 1, tag: 3 }]);
  assert.equal(filled.count, 2);
  assert.equal(filled.blockedBy, "depth");
  assert.equal(depthFlow.controlCancel(1, 1).status, Zxd2StatusOk);
  assert.equal(depthFlow.stats().queues[0].credits, 0, "terminal item still holds slot until reap");
  assert.equal(depthFlow.submit(1, 1, 1, { tag: 3 }), null, "no slot before CQ reap");
  assert.equal(depthFlow.reap(1, 1), 1);
  assert.equal(depthFlow.stats().queues[0].credits, 1);
  assert.ok(depthFlow.submit(1, 1, 1, { tag: 3 }) !== null);
  depthFlow.recordCopy(24);
  assert.equal(depthFlow.stats().copiedBytes, 24);
}

/* 4. Remote binary frame keeps deadline/tag and rejects truncated or bad total length. */
{
  const input = Buffer.from([1, 2, 3]);
  const payload = encodeRemoteSubmit({
    endpoint: 1n,
    generation: 1n,
    queue: 1n,
    tag: 9n,
    op: 6n,
    object: 0n,
    deadline: 0x100000000n,
  }, [input], [8]);
  const decoded = decodeRemoteSubmit(payload);
  assert.equal(decoded.sq.deadline, 0x100000000n);
  assert.equal(decoded.sq.tag, 9n);
  assert.deepEqual(Array.from(decoded.inputs[0]), [1, 2, 3]);
  assert.equal(decoded.inputs[0].buffer, payload.buffer, "remote binary input is a bounded view, not a full copy");
  assert.equal(decoded.capacities[0], 8n);
  const cq = decodeCq(encodeCq({
    endpoint: 1n, generation: 1n, queue: 1n, tag: 9n,
    status: BigInt(Zxd2StatusTimeout), used: 0n, detail: 0n, timestamp: 123n,
  }));
  assert.equal(cq.status, 13n);
  const broken = Buffer.from(payload);
  broken.writeBigUInt64LE(1n, 0);
  assert.throws(() => decodeRemoteSubmit(broken));
}

/* 5. BAR reference device: one doorbell publishes batch; absolute deadline TIMEOUT; credit FULL. */
{
  const now = { value: 50n };
  let calls = 0;
  const device = createZxd2Device({
    nowNs: () => now.value,
    queue: async (queue, op, object, inputs, outputs) => {
      calls += 1;
      if (op === 30) {
        assert.deepEqual([queue, object, inputs, outputs], [1, 0, [], [16]]);
        return {status:0, detail:0, result:new Uint8Array(16)};
      }
      return { status: 0, detail: 0, result: Uint8Array.from([1, 2, 3, 4]) };
    },
  });
  const writeWord = (offset, value) => {
    const result = device.write(offset, 32, value >>> 0);
    assert.equal(result.ok, true, `write ${offset.toString(16)} failed: ${result.fault}`);
  };
  const writeSq = (index, tag, deadline, options = {}) => {
    const bytes = encodeSq({
      endpoint: 1n,
      generation: 1n,
      queue: 1n,
      tag,
      op: 6n,
      object: 0n,
      inPtr: BigInt(Reg.InputRing),
      inCount: 4n,
      outPtr: 0n,
      outCount: 8n,
      deadline,
      reply: 0n,
      ...options,
    });
    const at = Reg.SqRing + Reg.SqRingStride + index * 96;
    for (let word = 0; word < 24; word += 1) {
      writeWord(at + word * 4, bytes.readUInt32LE(word * 4));
    }
  };
  const text = Buffer.from("/x\0\0");
  for (let word = 0; word < 1; word += 1) {
    writeWord(Reg.InputRing + word * 4, text.readUInt32LE(word * 4));
  }
  const readU64 = (offset) => {
    const lo = BigInt(device.read(offset, 32).value >>> 0);
    const hi = BigInt(device.read(offset + 4, 32).value >>> 0);
    return lo | (hi << 32n);
  };
  const queueReg = (queue, field) => Reg.QueueRegBase + queue * Reg.QueueStride + field;
  const cqAt = (queue, index) => Reg.CqRing + queue * Reg.CqRingStride + index * Config.CqBytes;

  writeSq(0, 1n, 0n);
  writeSq(1, 2n, 0n);
  writeWord(queueReg(1, Field.SqTail), 2);
  await device.settle();
  assert.equal(calls, 2, "one batch doorbell consumed both SQ descriptors in order");
  assert.equal(device.read(queueReg(1, Field.CqTail), 32).value, 2);
  assert.equal(readU64(cqAt(1, 0) + 24), 1n);
  assert.equal(readU64(cqAt(1, 1) + 24), 2n);
  assert.equal(readU64(cqAt(1, 0) + 32), 0n);
  assert.equal(device.read(Reg.Error, 32).value, 0);

  now.value = 150n;
  writeSq(2, 3n, 150n);
  writeWord(queueReg(1, Field.SqTail), 3);
  await device.settle();
  assert.equal(calls, 2, "expired descriptor is not dispatched to backend");
  assert.equal(device.read(queueReg(1, Field.CqTail), 32).value, 3);
  assert.equal(readU64(cqAt(1, 2) + 24), 3n);
  assert.equal(readU64(cqAt(1, 2) + 32), BigInt(Zxd2StatusTimeout));
  assert.equal(readU64(cqAt(1, 2) + 40), 0n, "TIMEOUT used=0, no output side effect");

  const full = device.write(queueReg(1, Field.SqTail), 32, 9);
  assert.equal(full.ok, false, "batch doorbell past credit returns FULL");
  assert.equal(full.fault, "SQ/CQ ring is full");
  assert.equal(device.write(queueReg(1, Field.SqTail), 32, 3).ok, true, "idempotent doorbell accepted");
  writeWord(queueReg(1, Field.CqHead), 3);
  const usage = {op:30n, inPtr:0n, inCount:0n, outCount:16n};
  writeSq(3, 4n, 0n, usage);
  writeSq(0, 5n, 0n, {...usage, op:31n});
  writeSq(1, 6n, 0n, {...usage, object:1n});
  writeSq(2, 7n, 0n, {...usage, inCount:4n, inPtr:BigInt(Reg.InputRing)});
  writeWord(queueReg(1, Field.SqTail), 7);
  await device.settle();
  assert.equal(calls, 3, 'only the canonical empty usage request reaches NAS');
  assert.equal(readU64(cqAt(1, 3) + 32), 0n);
  assert.equal(readU64(cqAt(1, 3) + 40), 16n);
  for (const index of [0, 1, 2]) assert.equal(readU64(cqAt(1, index) + 32), 1n);
}

/* 6. Expansion port has no whole-port busy and no legacy 4096 B payload window. */
{
  const base = {
    ProviderId: "TestDev",
    ProviderVendor: "ZerOS-Team",
    ActiveProtocol: "ZXD2",
    DeviceProtocol: "TEST1",
    Load() {},
    Boot() {},
  };
  Slot.Bind(0, {
    ...base,
    Exchange(_direction, payload) {
      return new Uint8Array(payload.length);
    },
  });
  Slot.Load(0);
  Slot.Boot(0);
  const large = new Uint8Array(8192);
  const exchanged = Slot.Exchange(0, 0, large);
  assert.equal(exchanged.length, 8192, "ExpansionPort no longer rejects >4096 B exchange");
  const pending = [];
  Slot.Bind(1, {
    ...base,
    ProviderId: "AsyncDev",
    Exchange(_direction, payload) {
      return new Promise((resolve) => {
        pending.push(() => resolve(new Uint8Array(payload.length)));
      });
    },
  });
  Slot.Load(1);
  Slot.Boot(1);
  const first = Slot.Exchange(1, 0, new Uint8Array(10));
  const second = Slot.Exchange(1, 0, new Uint8Array(20));
  assert.equal(pending.length, 2, "two in-flight exchanges accepted on one port (no whole-port busy)");
  pending[0]();
  pending[1]();
  assert.equal((await first).length, 10);
  assert.equal((await second).length, 20);
  const port = fs.readFileSync(path.join(repo, "ZerOS-PRO/Hardware/Motherboard/Slot/Expansion/ExpansionPort.ts"), "utf8");
  assert.ok(!/busy\s*:/.test(port) && !port.includes("seated.busy"), "legacy busy flag removed from ExpansionPort");
  assert.ok(!port.includes("PayloadMaxLength"), "legacy fixed payload cap removed from ExpansionPort");
}

/* 7. Server control lane and remote queue terminal integration are wired, not dead code. */
{
  const serve = fs.readFileSync(path.join(repo, "ZerOS-PRO/Hardware/Nas/Server/serve.mjs"), "utf8");
  assert.ok(serve.includes("let controlChain = Promise.resolve();"), "control chain exists");
  assert.ok(serve.includes("enqueueControl(async () =>"), "control frames do not queue behind data chain");
  assert.ok(serve.includes("queueFrameIsControl(frame)"), "SQ queue 0 frames route to control lane");
  assert.ok(serve.includes("flow.controlCancel(control.targetQueue, control.value)"), "control cancel reports OK/BUSY/NOTFOUND");
  assert.ok(serve.includes("flow.submit(queueNum,"), "remote SQ data requests enter the flow model");
  assert.ok(serve.includes("flow.finish(ticket.queue, ticket.tag, status") && serve.includes("flow.reap(ticket.queue, ticket.tag)"), "remote queue terminal is single and reaped");
  assert.ok(!serve.includes("Buffer.from(inputs[0])"), "remote queue payload uses bounded view without extra copy");
  assert.ok(serve.includes("flow.recordCopy(inputs.length === 1 ? 0 : inputLength)"), "only split vectors are copied");
}

console.log("zxd2-transport: batch SQ/CQ + doorbell credits, control full-release, cancel OK/BUSY/NOTFOUND, absolute deadline TIMEOUT, one terminal, remote binary, BAR batch/deadline ok");
