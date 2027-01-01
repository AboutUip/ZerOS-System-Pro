import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Ack, Syn, checkpointBase, compileStreamFixture, runStream, udpFragments } from "./fixtures/nic-stream.mjs";
import { withRustWire } from "./fixtures/netlib-rust-wire.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const modules = ["networkspace", "dhcp", "dns", "http", "httpreq", "https", "tls", "x509", "nicsse", "mcp"];
const image = compileStreamFixture(`#VERSION 2
import networkspace;
import https;
import nicsse;
import mcp;
import obr.abi.core;

deRfun main(): long {
  long scenario = 0L;
  if (obr::abi::read(0L, (long)&scenario, 8L) != 8L) return -101L;
  long home = network::workspace();
  if (home <= 0L) return -102L;
  long checkpoint = ${checkpointBase}L;
  if (obr::abi::write(1L, (long)&checkpoint, 8L) != 8L) return -103L;
  if (scenario == 1L) return mcp::initialize(home, "https://server.test/mcp", "", "");
  if (scenario == 2L) return sse::collect(home, "https://server.test/events", "", "", 300L);
  return https::request(home, "GET", "https://server.test/index", "", "", 0L, 0L, 300L);
}
`, { sources: modules.map(name => `Driver/Nic/${name}.obr`) });

for (const [name, scenario, budget] of [["MCP", 1, 8000], ["SSE", 2, 300], ["TLS", 3, 300]]) {
  let dnsQueries = 0;
  let syns = 0;
  let helloAt;
  // runStream exposes stdin and checkpoints as real ZKABI2 reads/writes.
  const result = runStream(image, scenario, (_, link) => {
    const start = link.clock();
    link.observeDatagram(frame => {
      assert.equal(++dnsQueries, 1, "only the isolated gateway is queried");
      assert.equal(link.clock() - start, 20, "DNS query follows delayed ARP");
      assert.deepEqual(frame.subarray(30, 34), Buffer.from([10, 0, 0, 1]));
      assert.equal(frame.readUInt16BE(36), 53);
      const query = frame.subarray(42, 34 + frame.readUInt16BE(38));
      const question = Buffer.from("0673657276657204746573740000010001", "hex"); // server.test A IN
      assert.deepEqual(query.subarray(12), question);
      const response = Buffer.concat([query.subarray(0, 2), Buffer.from("81800001000100000000", "hex"),
        question, Buffer.from("c00c000100010000003c00040a000001", "hex")]);
      const [reply] = udpFragments(response, 53, frame.readUInt16BE(34));
      link.transmitRaw(reply, 20);
    });
    link.observe(segment => {
      assert.equal(segment.dst, 443);
      if (segment.flags & Syn) {
        syns++;
        if (syns === 1) assert.equal(link.clock() - start, 40, "ARP and DNS spent part of the deadline");
        if (scenario === 3 && syns === 1) {
          link.transmit({ src: 443, dst: segment.src, seq: 10000, ack: segment.seq + 1,
            flags: Syn | Ack, window: 16384, data: Buffer.alloc(0) }, 20);
        }
      } else if (segment.data.length) {
        assert.equal(scenario, 3, "MCP/SSE peer never accepts TCP");
        assert.equal(segment.data[0], 22, "guest sent TLS Handshake record");
        assert.equal(segment.data[5], 1, "guest sent ClientHello");
        helloAt = link.clock() - start;
        // ACK TCP data, then stay silent at the TLS layer.
        link.transmit({ src: 443, dst: segment.src, seq: 10001, ack: segment.seq + segment.data.length,
          flags: Ack, window: 16384, data: Buffer.alloc(0) });
      }
    });
  }, { http: true, arpDelayMs: 20 });
  assert.equal(result.status, -4, `${name}: guest returns timeout`);
  assert.equal(dnsQueries, 1, `${name}: guest completed DNS`);
  assert.ok(syns > 0, `${name}: guest attempted TCP after DNS`);
  if (scenario === 3) assert.equal(helloAt, 60, "TLS silence starts after ARP, DNS and TCP setup");
  assert.equal(result.waits.reduce((sum, wait) => sum + wait, 0), budget, `${name}: absolute elapsed time in ms`);
  assert.equal(result.pending, 0, `${name}: all scheduled peer traffic was consumed`);
}

const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Provider } from "./Provider/ReferenceNicProvider";
      export { ZerOS as Runtime } from "./Bootstrap/NicRuntime";
      export { ZerOS as Wire } from "./Structure/NicWire";`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Nic"),
  },
  bundle: true, write: false, format: "esm", platform: "node",
});
const nic = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const { ReferenceNicProvider: provider } = nic.Provider.Hardware.Nic;
const runtime = nic.Runtime.Hardware.Nic;
const wire = nic.Wire.Hardware.Nic;

async function checkQueueFull(loop) {
  const frames = Array.from({ length: 300 }, (_, tag) => {
    const frame = Buffer.alloc(32 + tag % 7);
    frame.fill(255, 0, 6);
    frame[6] = 2;
    frame[11] = 1;
    frame.writeUInt16BE(0x0800, 12);
    frame.writeUInt16LE(tag, 14);
    return Uint8Array.from(frame);
  });
  const sent = await loop.sendFramesQueue(1, frames);
  assert.equal(sent.status, 0);
  assert.equal(sent.sent, 300n);
  const full = await loop.statsQueue(1);
  assert.equal(full.status, 0);
  assert.deepEqual(full.stats, { txFrames: 300n, rxFrames: 0n, dropped: 44n, backlog: 256n });
  const rx = await loop.receiveQueue(1, 65536);
  assert.equal(rx.status, 0);
  assert.deepEqual(rx.frames, frames.slice(44), "queue at zero credit retains newest 256 frames in order");
  assert.equal((await loop.receiveQueue(1, 65536)).status, wire.NicWireStatus.Again);
  const drained = await loop.statsQueue(1);
  assert.equal(drained.status, 0);
  assert.deepEqual(drained.stats, { txFrames: 300n, rxFrames: 256n, dropped: 44n, backlog: 0n });
  assert.equal((await loop.sendFramesQueue(1, [frames[0]])).sent, 1n);
  assert.deepEqual((await loop.receiveQueue(1, 65536)).frames, [frames[0]], "draining restores RX credit");
}

async function checkLinkLoss(address, stop) {
  runtime.setNicServiceUrl(address);
  assert.equal(runtime.configureWire("virtual"), 0);
  // A completed empty receive proves the connection already exists before the fault.
  assert.equal((await provider.Carry(0, 1, 64)).status, 1);
  const send = WebSocket.prototype.send;
  const submitted = Promise.withResolvers();
  const budget = 5000;
  // Observe the actual outbound request so the disconnect needs no startup sleep.
  WebSocket.prototype.send = function (data) {
    send.call(this, data);
    if (this.url !== `${address}?wire=virtual`) return;
    const request = wire.decodeNicRequest(data);
    if (request.op === wire.NicOpRx && request.waitMs === BigInt(budget)) submitted.resolve();
  };
  try {
    const started = performance.now();
    const waiting = provider.Carry(budget, 1, 64);
    const premature = await Promise.race([submitted.promise, waiting]);
    assert.equal(premature, undefined, `receive returned ${premature?.status} before a blocking RX was sent`);
    await stop();
    const reply = await waiting;
    assert.equal(reply.status, 8, "remote disconnect wakes the blocking guest-facing receive with LOST");
    assert.equal(reply.bytes.length, 0);
    assert.ok(performance.now() - started < budget, "disconnect completed before the RX deadline");
  } finally {
    WebSocket.prototype.send = send;
    runtime.closeNicService();
  }
}

const work = await mkdtemp(path.join(process.env.NIC_STREAM_TMP ?? tmpdir(), "nic-fault-"));
try {
  await withRustWire(repo, work, async (open, _port, { address, stop }) => {
    const loop = await open(1n, "loopback");
    try { await checkQueueFull(loop); }
    finally { loop.close(); }
    await checkLinkLoss(address, stop);
  });
} finally {
  await rm(work, { recursive: true, force: true });
}
console.log("nic-fault: MCP 8000ms, SSE/TLS 300ms, Rust ZNC2 zero-credit overflow and blocking receive LOST (8) ok");
