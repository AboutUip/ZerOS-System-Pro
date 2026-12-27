/**
 * TCP 滑窗/拥塞/重传参考状态机测试（ZAP-Rewrite F2）。
 *
 * 直接注入绝对模拟时间，不真实等待：验证 MSS 协商、普通/窄/宽窗口、
 * 流水线分段、批量/延迟/捎带 ACK、乱序重组、超时与快速重传、慢启动/拥塞避免、
 * 零窗口探测、指数退避以及 0/20/80ms RTT 下的绝对截止时刻。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Nic/Structure/TcpModel.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const {
  TcpConnection,
  TcpAck,
  TcpSyn,
  TcpStateClosed,
  TcpStateEstablished,
  TcpStateSynSent,
  TcpStateSynReceived,
} = module.ZerOS.Hardware.Nic;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const text = (value) => encoder.encode(value);
const ramp = (length, seed = 1) => {
  const out = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    out[index] = (index * seed + 17) & 0xff;
  }
  return out;
};
const concat = (chunks) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
};
const assertBytes = (actual, expected, message) => {
  assert.deepEqual(Array.from(actual), Array.from(expected), message);
};

function makePair(aConfig = {}, bConfig = {}, start = 0) {
  const a = new TcpConnection({ iss: 1000, ...aConfig });
  const b = new TcpConnection({ iss: 5000, passive: true, ...bConfig });
  const synList = a.connect(start);
  assert.equal(synList.length, 1);
  const syn = synList[0];
  assert.ok(syn);
  assert.equal(a.state, TcpStateSynSent);

  const synAckList = b.receive(syn, start);
  assert.equal(synAckList.length, 1);
  const synAck = synAckList[0];
  assert.ok(synAck);
  assert.equal(b.state, TcpStateSynReceived);

  const ackList = a.receive(synAck, start);
  assert.equal(ackList.length, 1);
  const ack = ackList[0];
  assert.ok(ack);
  assert.equal(a.state, TcpStateEstablished);

  assert.deepEqual(b.receive(ack, start), []);
  assert.equal(b.state, TcpStateEstablished);
  return { a, b, syn, synAck, ack };
}

/** 按绝对时刻投递段的双端事件模拟器；单程延迟固定，零延迟也按事件顺序处理。 */
function createSim(a, b, oneWayMs) {
  const events = [];
  let order = 0;
  const connections = [a, b];
  const peerOf = (conn) => (conn === a ? b : a);

  const schedule = (at, run) => {
    events.push({ at, order, run });
    order += 1;
  };

  const dispatch = (sender, segments, now) => {
    for (const segment of segments) {
      schedule(now + oneWayMs, (time) => {
        const receiver = peerOf(sender);
        const replies = receiver.receive(segment, time);
        dispatch(receiver, replies, time);
        const flushed = receiver.flush(time);
        if (flushed.length > 0) {
          dispatch(receiver, flushed, time);
        }
      });
    }
  };

  const run = (limit) => {
    let guard = 0;
    for (;;) {
      guard += 1;
      if (guard > 100000) {
        throw new Error("simulation did not settle");
      }
      events.sort((x, y) => x.at - y.at || x.order - y.order);
      const nextEvent = events.length > 0 ? events[0].at : Number.POSITIVE_INFINITY;
      let nextDeadline = Number.POSITIVE_INFINITY;
      for (const conn of connections) {
        const deadline = conn.nextDeadline();
        if (deadline !== null && deadline < nextDeadline) {
          nextDeadline = deadline;
        }
      }
      const nextTime = Math.min(nextEvent, nextDeadline);
      if (!Number.isFinite(nextTime) || nextTime > limit) {
        return;
      }
      if (nextEvent <= nextTime) {
        const event = events.shift();
        assert.ok(event);
        event.run(event.at);
        continue;
      }
      let fired = false;
      for (const conn of connections) {
        const deadline = conn.nextDeadline();
        if (deadline !== null && deadline <= nextTime) {
          const segments = conn.tick(nextTime);
          dispatch(conn, segments, nextTime);
          fired = true;
        }
      }
      if (!fired) {
        return;
      }
    }
  };

  return { schedule, dispatch, run };
}

/* 1. MSS 协商：双向取较小值；对端省略 MSS 时回退 536。 */
{
  const { syn, synAck, a, b } = makePair({ localMss: 1400 }, { localMss: 500 });
  assert.equal(syn.mss, 1400);
  assert.equal(synAck.mss, 500);
  assert.equal((synAck.flags & (TcpSyn | TcpAck)), (TcpSyn | TcpAck));
  assert.equal(a.sendMss, 500);
  assert.equal(b.sendMss, 500);

  const reverse = makePair({ localMss: 300 }, { localMss: 1400 });
  assert.equal(reverse.a.sendMss, 300);
  assert.equal(reverse.b.sendMss, 300);

  const passive = new TcpConnection({ iss: 8000, passive: true, localMss: 1460 });
  const replies = passive.receive(
    { seq: 123, ack: 0, flags: TcpSyn, window: 4096, payload: new Uint8Array(0) },
    0,
  );
  assert.equal(replies.length, 1);
  assert.equal(replies[0].mss, 1460);
  assert.equal(passive.sendMss, 536);
}

/* 2. 滑动发送与 MSS 分段：宽/窄/奇數窗口、>1 段在途、无 4096 固定假设。 */
{
  const { a } = makePair(
    { localMss: 200, sendBufferBytes: 5000, initialCwnd: 800, rtoInitialMs: 1000 },
    { localMss: 200, receiveWindow: 100000 },
  );
  assert.equal(a.peerWindow, 100000);
  const payload = ramp(1500, 3);
  assert.equal(a.write(payload), 1500);
  const first = a.flush(0);
  assert.equal(first.length, 4);
  assert.deepEqual(first.map((segment) => segment.payload.length), [200, 200, 200, 200]);
  for (const segment of first) {
    assert.equal((segment.flags & TcpAck) !== 0, true);
  }
  for (let index = 1; index < first.length; index += 1) {
    assert.equal(first[index].seq >>> 0, (first[index - 1].seq + 200) >>> 0);
  }
  assertBytes(concat(first.map((segment) => segment.payload)), payload.subarray(0, 800));
  assert.equal(a.flightBytes, 800);
  assert.equal(a.queuedBytes, 700);
  assert.equal(a.nextDeadline(), 1000);
  assert.deepEqual(a.flush(0), []);

  const ack400 = {
    seq: 5001,
    ack: (first[0].seq + 400) >>> 0,
    flags: TcpAck,
    window: 100000,
    payload: new Uint8Array(0),
  };
  assert.deepEqual(a.receive(ack400, 10), []);
  assert.equal(a.flightBytes, 400);
  assert.equal(a.cwnd, 1000);
  assert.equal(a.srtt, 10);
  const second = a.flush(10);
  assert.equal(second.length, 3);
  assert.deepEqual(second.map((segment) => segment.payload.length), [200, 200, 200]);
  assert.equal(a.flightBytes, 1000);
  assert.equal(a.queuedBytes, 100);
  assertBytes(second[0].payload, payload.subarray(800, 1000));
  assertBytes(concat(second.map((segment) => segment.payload)), payload.subarray(800, 1400));

  const narrow = makePair(
    { localMss: 64, sendBufferBytes: 1000, initialCwnd: 1000, rtoInitialMs: 1000 },
    { localMss: 64, receiveWindow: 137 },
  );
  assert.equal(narrow.synAck.window, 137);
  assert.equal(narrow.a.peerWindow, 137);
  const tiny = ramp(400, 5);
  narrow.a.write(tiny);
  const narrowSegs = narrow.a.flush(0);
  assert.deepEqual(narrowSegs.map((segment) => segment.payload.length), [64, 64, 9]);
  assert.equal(narrow.a.flightBytes, 137);
  assertBytes(concat(narrowSegs.map((segment) => segment.payload)), tiny.subarray(0, 137));

  const wide = makePair(
    { localMss: 1460, sendBufferBytes: 200000, initialCwnd: 14600, rtoInitialMs: 1000 },
    { localMss: 1460, receiveWindow: 131072 },
  );
  assert.equal(wide.synAck.window, 131072);
  assert.equal(wide.a.peerWindow, 131072);
  wide.a.write(ramp(50000, 11));
  const wideSegs = wide.a.flush(0);
  assert.equal(wideSegs.length, 10);
  assert.equal(wide.a.flightBytes, 14600);
  assert.deepEqual(wideSegs.map((segment) => segment.payload.length), new Array(10).fill(1460));
}

/* 3. 批量/累积 ACK、延迟 ACK 定时器与捎带 ACK。 */
{
  const { a, b } = makePair(
    { localMss: 100, sendBufferBytes: 4000, initialCwnd: 400, rtoInitialMs: 1000 },
    { localMss: 100, receiveWindow: 2000, delayedAckMs: 40, rtoInitialMs: 1000 },
  );
  const payload = ramp(400, 13);
  a.write(payload);
  const segs = a.flush(0);
  assert.equal(segs.length, 4);

  assert.deepEqual(b.receive(segs[0], 1), []);
  assert.equal(b.nextDeadline(), 41);
  assert.equal(b.localWindow, 1900);

  const batchReplies = b.receive(segs[1], 2);
  assert.equal(batchReplies.length, 1);
  const batchAck = batchReplies[0];
  assert.equal(batchAck.ack, (segs[0].seq + 200) >>> 0);
  assert.equal(batchAck.window, 1800);
  assert.equal(batchAck.seq, b.sndNxt);
  assert.equal(b.nextDeadline(), null);

  assert.deepEqual(b.receive(segs[2], 3), []);
  assert.equal(b.nextDeadline(), 43);
  assert.deepEqual(b.tick(42), []);
  assert.equal(b.nextDeadline(), 43);
  const delayed = b.tick(43);
  assert.equal(delayed.length, 1);
  assert.equal(delayed[0].ack, (segs[0].seq + 300) >>> 0);
  assert.equal(delayed[0].window, 1700);
  assert.equal(b.nextDeadline(), null);

  assert.deepEqual(b.receive(segs[3], 5), []);
  assert.equal(b.nextDeadline(), 45);
  assert.deepEqual(b.tick(45).map((segment) => segment.ack), [(segs[0].seq + 400) >>> 0]);
  assert.equal(b.nextDeadline(), null);
  assertBytes(b.read(), payload);
  assert.equal(b.localWindow, 2000);
  assert.equal(b.bufferedReceiveBytes, 0);

  const piggy = makePair(
    { localMss: 100, sendBufferBytes: 2000, initialCwnd: 400, rtoInitialMs: 1000 },
    { localMss: 100, receiveWindow: 2000, delayedAckMs: 50, rtoInitialMs: 1000 },
  );
  piggy.a.write(text("hello"));
  const hello = piggy.a.flush(0)[0];
  assert.ok(hello);
  assert.deepEqual(piggy.b.receive(hello, 10), []);
  assert.equal(piggy.b.nextDeadline(), 60);
  piggy.b.write(text("ok"));
  const reply = piggy.b.flush(15);
  assert.equal(reply.length, 1);
  const replySeg = reply[0];
  assert.equal(decoder.decode(replySeg.payload), "ok");
  assert.equal((replySeg.flags & TcpAck) !== 0, true);
  assert.equal(replySeg.ack, (hello.seq + hello.payload.length) >>> 0);
  assert.equal(replySeg.window, 1995);
  assert.equal(piggy.b.nextDeadline(), 1015);
  assert.deepEqual(piggy.b.tick(60), []);
  assert.equal(decoder.decode(piggy.b.read()), "hello");
}

/* 4. 乱序缓冲、缺口填补重组、重复/部分重叠段处理。 */
{
  const { a, b } = makePair(
    { localMss: 100, sendBufferBytes: 2000, initialCwnd: 500, rtoInitialMs: 1000 },
    { localMss: 100, receiveWindow: 1000, delayedAckMs: 40, rtoInitialMs: 1000 },
  );
  const payload = ramp(500, 7);
  a.write(payload);
  const segs = a.flush(0);
  assert.equal(segs.length, 5);
  const baseSeq = segs[0].seq >>> 0;

  const ooo1 = b.receive(segs[1], 1);
  assert.equal(ooo1.length, 1);
  assert.equal(ooo1[0].ack, baseSeq);
  assert.equal(ooo1[0].window, 900);
  const ooo2 = b.receive(segs[2], 2);
  assert.equal(ooo2.length, 1);
  assert.equal(ooo2[0].ack, baseSeq);
  assert.equal(ooo2[0].window, 800);
  const ooo3 = b.receive(segs[3], 3);
  assert.equal(ooo3.length, 1);
  assert.equal(ooo3[0].ack, baseSeq);
  assert.equal(ooo3[0].window, 700);
  assert.equal(b.rcvNxt, baseSeq);
  assert.equal(b.read().length, 0);
  assert.equal(b.nextDeadline(), null);

  assert.deepEqual(b.receive(segs[0], 4), []);
  assert.equal(b.rcvNxt, (baseSeq + 400) >>> 0);
  assert.equal(b.nextDeadline(), 44);
  assert.equal(b.bufferedReceiveBytes, 400);
  assert.equal(b.localWindow, 600);

  const fillReply = b.receive(segs[4], 5);
  assert.equal(fillReply.length, 1);
  assert.equal(fillReply[0].ack, (baseSeq + 500) >>> 0);
  assert.equal(fillReply[0].window, 500);
  assert.equal(b.nextDeadline(), null);
  assertBytes(b.read(), payload);
  assert.equal(b.bufferedReceiveBytes, 0);
  assert.equal(b.localWindow, 1000);

  const duplicate = b.receive(segs[2], 6);
  assert.equal(duplicate.length, 1);
  assert.equal(duplicate[0].ack, (baseSeq + 500) >>> 0);
  assert.equal(b.bufferedReceiveBytes, 0);

  const overlap = {
    seq: (baseSeq + 450) >>> 0,
    ack: b.sndNxt,
    flags: TcpAck,
    window: 1000,
    payload: ramp(100, 9),
  };
  assert.deepEqual(b.receive(overlap, 7), []);
  assert.equal(b.rcvNxt, (baseSeq + 550) >>> 0);
  assertBytes(b.read(), overlap.payload.subarray(50));
  assert.equal(b.bufferedReceiveBytes, 0);
}

/* 5. 丢段超时重传、Karn 不采样、超时拥塞响应与恢复。 */
{
  const { a, b } = makePair(
    {
      localMss: 100,
      sendBufferBytes: 1000,
      initialCwnd: 300,
      rtoInitialMs: 100,
      rtoMinMs: 100,
      rtoMaxMs: 1000,
    },
    { localMss: 100, receiveWindow: 1000, delayedAckMs: 0, rtoInitialMs: 1000 },
  );
  const payload = ramp(300, 17);
  a.write(payload);
  const segs = a.flush(0);
  assert.equal(segs.length, 3);
  assert.equal(a.nextDeadline(), 100);

  const lost = segs[0];
  const ack1 = b.receive(segs[1], 1)[0];
  assert.ok(ack1);
  assert.equal(ack1.ack, lost.seq);
  assert.equal(ack1.window, 900);
  assert.deepEqual(a.receive(ack1, 2), []);
  assert.equal(a.duplicateAcks, 1);
  assert.equal(a.nextDeadline(), 100);

  const ack2 = b.receive(segs[2], 3)[0];
  assert.ok(ack2);
  assert.equal(ack2.ack, lost.seq);
  assert.equal(ack2.window, 800);
  assert.deepEqual(a.receive(ack2, 4), []);
  assert.equal(a.duplicateAcks, 2);
  assert.equal(a.nextDeadline(), 100);

  assert.deepEqual(a.tick(99), []);
  assert.equal(a.nextDeadline(), 100);
  const timed = a.tick(100);
  assert.equal(timed.length, 1);
  assert.equal(timed[0].seq, lost.seq);
  assertBytes(timed[0].payload, payload.subarray(0, 100));
  assert.equal(a.retransmits, 1);
  assert.equal(a.cwnd, 100);
  assert.equal(a.ssthresh, 200);
  assert.equal(a.rto, 200);
  assert.equal(a.nextDeadline(), 300);

  const fullAck = b.receive(timed[0], 101)[0];
  assert.ok(fullAck);
  assert.equal(fullAck.ack, (lost.seq + 300) >>> 0);
  assert.equal(fullAck.window, 700);
  assert.deepEqual(a.receive(fullAck, 102), []);
  assert.equal(a.flightBytes, 0);
  assert.equal(a.unackedCount, 0);
  assert.equal(a.nextDeadline(), null);
  assert.equal(a.srtt, null);
  assert.equal(a.rto, 100);
  assert.equal(a.cwnd, 200);
  assert.equal(a.ssthresh, 200);
  assertBytes(b.read(), payload);
}

/* 6. 3 个重复 ACK 触发快速重传与快速恢复，随后可继续发送。 */
{
  const { a, b } = makePair(
    {
      localMss: 100,
      sendBufferBytes: 2000,
      initialCwnd: 400,
      rtoInitialMs: 1000,
      rtoMinMs: 200,
    },
    { localMss: 100, receiveWindow: 1000, delayedAckMs: 0, rtoInitialMs: 1000 },
  );
  const payload = ramp(500, 19);
  a.write(payload);
  const segs = a.flush(0);
  assert.equal(segs.length, 4);
  assert.equal(a.nextDeadline(), 1000);
  const lost = segs[0];

  const ack1 = b.receive(segs[1], 1)[0];
  assert.ok(ack1);
  assert.deepEqual(a.receive(ack1, 2), []);
  assert.equal(a.duplicateAcks, 1);
  const ack2 = b.receive(segs[2], 3)[0];
  assert.ok(ack2);
  assert.deepEqual(a.receive(ack2, 4), []);
  assert.equal(a.duplicateAcks, 2);
  assert.equal(a.nextDeadline(), 1000);
  const ack3 = b.receive(segs[3], 5)[0];
  assert.ok(ack3);
  assert.equal(ack3.ack, lost.seq);

  const fast = a.receive(ack3, 6);
  assert.equal(fast.length, 1);
  assert.equal(fast[0].seq, lost.seq);
  assertBytes(fast[0].payload, payload.subarray(0, 100));
  assert.equal(a.retransmits, 1);
  assert.equal(a.ssthresh, 200);
  assert.equal(a.cwnd, 500);
  assert.equal(a.duplicateAcks, 3);
  assert.equal(a.nextDeadline(), 1000);

  const recovered = b.receive(fast[0], 7)[0];
  assert.ok(recovered);
  assert.equal(recovered.ack, (lost.seq + 400) >>> 0);
  assert.equal(recovered.window, 600);
  assert.deepEqual(a.receive(recovered, 8), []);
  assert.equal(a.cwnd, 200);
  assert.equal(a.ssthresh, 200);
  assert.equal(a.duplicateAcks, 0);
  assert.equal(a.flightBytes, 0);
  assert.equal(a.unackedCount, 0);
  assert.equal(a.srtt, null);
  assert.equal(a.nextDeadline(), null);
  assert.equal(a.queuedBytes, 100);

  const rest = a.flush(8);
  assert.equal(rest.length, 1);
  assert.deepEqual(Array.from(rest[0].payload), Array.from(payload.subarray(400, 500)));
  assert.equal(a.flightBytes, 100);
  assert.equal(a.queuedBytes, 0);
  assert.equal(a.nextDeadline(), 1008);

  const finalAck = b.receive(rest[0], 9)[0];
  assert.ok(finalAck);
  assert.equal(finalAck.ack, (lost.seq + 500) >>> 0);
  assert.deepEqual(a.receive(finalAck, 10), []);
  assert.equal(a.cwnd, 250);
  assert.equal(a.flightBytes, 0);
  assert.equal(a.nextDeadline(), null);
  assertBytes(b.read(), payload);
}

/* 7. 慢启动到拥塞避免：cwnd 增长跨越 ssthresh，批量 ACK 按字节计增。 */
{
  const { a, b } = makePair(
    {
      localMss: 100,
      sendBufferBytes: 5000,
      initialCwnd: 100,
      initialSsthresh: 200,
      rtoInitialMs: 1000,
      rtoMinMs: 200,
    },
    { localMss: 100, receiveWindow: 5000, delayedAckMs: 40, rtoInitialMs: 1000 },
  );
  assert.equal(a.cwnd, 100);
  assert.equal(a.ssthresh, 200);
  const payload = ramp(1000, 23);
  a.write(payload);
  const first = a.flush(0);
  assert.equal(first.length, 1);
  assert.equal(a.flightBytes, 100);

  assert.deepEqual(b.receive(first[0], 1), []);
  assert.equal(b.nextDeadline(), 41);
  const ackSlow = b.tick(41);
  assert.equal(ackSlow.length, 1);
  assert.equal(ackSlow[0].ack, (first[0].seq + 100) >>> 0);
  assert.deepEqual(a.receive(ackSlow[0], 42), []);
  assert.equal(a.cwnd, 200);
  assert.equal(a.flightBytes, 0);

  const nextTwo = a.flush(42);
  assert.equal(nextTwo.length, 2);
  assert.equal(a.flightBytes, 200);
  assert.equal(a.queuedBytes, 700);
  assert.deepEqual(b.receive(nextTwo[0], 43), []);
  const batchReplies = b.receive(nextTwo[1], 43);
  assert.equal(batchReplies.length, 1);
  assert.equal(batchReplies[0].ack, (first[0].seq + 300) >>> 0);
  assert.deepEqual(a.receive(batchReplies[0], 45), []);
  assert.equal(a.cwnd, 300);
  assert.equal(a.flightBytes, 0);
  assert.deepEqual(a.flush(45).map((segment) => segment.payload.length), [100, 100, 100]);
  assert.equal(a.flightBytes, 300);
  assertBytes(b.read(), payload.subarray(0, 300));
}

/* 8. 零窗口：禁止发数据、超时 1 字节探测、指数退避、读走数据后窗口更新恢复。 */
{
  const { a, b } = makePair(
    {
      localMss: 100,
      sendBufferBytes: 2000,
      initialCwnd: 1000,
      rtoInitialMs: 100,
      rtoMinMs: 100,
      rtoMaxMs: 1000,
    },
    { localMss: 100, receiveWindow: 250, delayedAckMs: 0, rtoInitialMs: 1000 },
  );
  assert.equal(a.peerWindow, 250);
  const payload = ramp(1000, 29);
  a.write(payload);
  const burst = a.flush(0);
  assert.deepEqual(burst.map((segment) => segment.payload.length), [100, 100, 50]);
  assert.equal(a.flightBytes, 250);
  assert.equal(a.queuedBytes, 750);

  const acks = [];
  for (const segment of burst) {
    const replies = b.receive(segment, 1);
    assert.equal(replies.length, 1);
    acks.push(replies[0]);
  }
  assert.deepEqual(acks.map((ack) => ack.window), [150, 50, 0]);
  assert.equal(acks[2].ack, (burst[0].seq + 250) >>> 0);

  for (const ack of acks) {
    assert.deepEqual(a.receive(ack, 2), []);
  }
  assert.equal(a.peerWindow, 0);
  assert.equal(a.flightBytes, 0);
  assert.equal(a.queuedBytes, 750);
  assert.equal(a.cwnd, 1250);
  assert.equal(a.nextDeadline(), 102);
  assert.deepEqual(a.flush(2), []);
  assert.equal(a.nextDeadline(), 102);
  assert.deepEqual(a.tick(101), []);
  assert.equal(a.nextDeadline(), 102);

  const probe1 = a.tick(102);
  assert.equal(probe1.length, 1);
  assert.equal(probe1[0].payload.length, 1);
  assert.equal(probe1[0].seq >>> 0, (a.sndUna - 1) >>> 0);
  assert.equal((probe1[0].flags & TcpAck) !== 0, true);
  assert.equal(a.probes, 1);
  assert.equal(a.flightBytes, 0);
  assert.equal(a.queuedBytes, 750);
  assert.equal(a.nextDeadline(), 302);

  const probe2 = a.tick(302);
  assert.equal(probe2.length, 1);
  assert.equal(a.probes, 2);
  assert.equal(a.nextDeadline(), 702);
  assert.equal(a.flightBytes, 0);

  const probeAck = b.receive(probe1[0], 303)[0];
  assert.ok(probeAck);
  assert.equal(probeAck.ack, (burst[0].seq + 250) >>> 0);
  assert.equal(probeAck.window, 0);
  assert.deepEqual(a.receive(probeAck, 304), []);
  assert.equal(a.nextDeadline(), 702);
  assert.equal(a.queuedBytes, 750);

  const freed = b.read();
  assertBytes(freed, payload.subarray(0, 250));
  assert.equal(b.localWindow, 250);
  const windowUpdate = b.flush(305);
  assert.equal(windowUpdate.length, 1);
  assert.equal(windowUpdate[0].window, 250);
  assert.equal(windowUpdate[0].ack, (burst[0].seq + 250) >>> 0);
  assert.deepEqual(b.read(), new Uint8Array(0));

  assert.deepEqual(a.receive(windowUpdate[0], 306), []);
  assert.equal(a.peerWindow, 250);
  assert.equal(a.nextDeadline(), null);
  const resumed = a.flush(306);
  assert.deepEqual(resumed.map((segment) => segment.payload.length), [100, 100, 50]);
  assert.equal(a.flightBytes, 250);
  assert.equal(a.queuedBytes, 500);
  assertBytes(concat(resumed.map((segment) => segment.payload)), payload.subarray(250, 500));
}

/* 9. 链路黑洞：只在绝对截止时刻重传，RTO 指数退避封顶，超过次数放弃。 */
{
  const { a } = makePair(
    {
      localMss: 100,
      sendBufferBytes: 1000,
      initialCwnd: 200,
      rtoInitialMs: 100,
      rtoMinMs: 100,
      rtoMaxMs: 500,
      maxRetransmits: 10,
    },
    { localMss: 100, receiveWindow: 1000, delayedAckMs: 0 },
  );
  const payload = ramp(200, 31);
  a.write(payload);
  const first = a.flush(0);
  assert.equal(first.length, 2);
  assert.equal(a.nextDeadline(), 100);
  assert.deepEqual(a.tick(99), []);
  assert.equal(a.nextDeadline(), 100);

  const deadlines = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const deadline = a.nextDeadline();
    assert.ok(deadline !== null);
    deadlines.push(deadline);
    const out = a.tick(deadline);
    assert.equal(out.length, 1);
    assert.equal(out[0].seq, first[0].seq);
    assertBytes(out[0].payload, payload.subarray(0, 100));
    assert.equal(a.retransmits, attempt + 1);
    assert.equal(a.cwnd, 100);
    assert.equal(a.ssthresh, 200);
  }
  assert.deepEqual(deadlines, [100, 300, 700]);
  assert.equal(a.rto, 500);
  assert.equal(a.nextDeadline(), 1200);
  const capped = a.tick(1200);
  assert.equal(capped.length, 1);
  assert.equal(a.rto, 500);
  assert.equal(a.nextDeadline(), 1700);

  const limited = makePair(
    {
      localMss: 100,
      sendBufferBytes: 1000,
      initialCwnd: 100,
      rtoInitialMs: 100,
      rtoMinMs: 100,
      rtoMaxMs: 1000,
      maxRetransmits: 3,
    },
    { localMss: 100, receiveWindow: 1000, delayedAckMs: 0 },
  );
  limited.a.write(ramp(100, 37));
  const sent = limited.a.flush(0);
  assert.equal(sent.length, 1);
  const retryDeadlines = [100, 300, 700, 1500];
  for (let index = 0; index < 3; index += 1) {
    const out = limited.a.tick(retryDeadlines[index]);
    assert.equal(out.length, 1);
    assert.equal(limited.a.nextDeadline(), retryDeadlines[index + 1]);
  }
  assert.equal(limited.a.retransmits, 3);
  assert.deepEqual(limited.a.tick(1500), []);
  assert.equal(limited.a.state, TcpStateClosed);
  assert.equal(limited.a.nextDeadline(), null);
  assert.equal(limited.a.unackedCount, 0);
}

/* 10. RTT/RTO 估计与 0/20/80ms 模拟 RTT 的绝对截止时刻（事件驱动，不忙轮询）。 */
{
  const expectedRto = new Map([
    [0, 5],
    [20, 60],
    [80, 240],
  ]);
  const summary = [];
  for (const rtt of [0, 20, 80]) {
    const oneWay = rtt / 2;
    const { a, b } = makePair(
      {
        localMss: 100,
        sendBufferBytes: 5000,
        initialCwnd: 1000,
        rtoInitialMs: 1000,
        rtoMinMs: 5,
        rtoMaxMs: 10000,
        clockGranularityMs: 1,
        delayedAckMs: 0,
      },
      {
        localMss: 100,
        receiveWindow: 5000,
        delayedAckMs: 0,
        rtoInitialMs: 1000,
        rtoMinMs: 5,
      },
    );
    const sim = createSim(a, b, oneWay);
    const firstPayload = ramp(100, 41 + rtt);
    a.write(firstPayload);
    const firstSegs = a.flush(0);
    assert.equal(firstSegs.length, 1);
    assert.equal(a.nextDeadline(), 1000);
    sim.dispatch(a, firstSegs, 0);
    sim.run(1000);

    const rto = expectedRto.get(rtt);
    assert.ok(rto !== undefined);
    assert.equal(a.srtt, rtt, `RTT ${rtt}ms srtt`);
    assert.equal(a.rto, rto, `RTT ${rtt}ms RTO`);
    assert.equal(a.retransmits, 0);
    assert.equal(a.nextDeadline(), null);
    assertBytes(b.read(), firstPayload);

    a.write(ramp(200, 53 + rtt));
    const now = rtt;
    const second = a.flush(now);
    assert.equal(second.length, 2);
    assert.equal(a.nextDeadline(), now + rto, `RTT ${rtt}ms 绝对重传截止`);
    sim.dispatch(a, second, now);
    sim.run(now + rto + 1000);
    assert.equal(a.retransmits, 0, `RTT ${rtt}ms 不应虚假超时`);
    assert.equal(a.flightBytes, 0);
    assert.equal(a.nextDeadline(), null);
    assert.equal(a.srtt, rtt);
    assertBytes(b.read(), ramp(200, 53 + rtt));
    summary.push(`${rtt}ms:rto=${rto}`);
  }
  console.log(`tcp-model: RTT deadlines ${summary.join(" ")}`);
}

console.log("tcp-model: sliding window, congestion, retransmission, zero-window and timer deadlines ok");
