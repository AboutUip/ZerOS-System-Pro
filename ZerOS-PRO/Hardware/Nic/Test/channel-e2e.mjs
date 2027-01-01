import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const require = createRequire(path.join(repo, "Toolchain/package.json"));
const { build } = require("esbuild");
const { WebSocketServer } = require("ws");
const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Provider } from './Provider/ReferenceNicProvider';
      export { ZerOS as Runtime } from './Bootstrap/NicRuntime';
      export { ZerOS as Session } from './Bootstrap/NicWireSession';
      export { ZerOS as Wire } from './Structure/NicWire';
      export { ZerOS as SelfCheck } from './Test/NicSelfCheck';`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Nic"),
  },
  bundle: true, format: "esm", platform: "node", write: false,
});
const module = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
const provider = module.Provider.Hardware.Nic.ReferenceNicProvider;
const runtime = module.Runtime.Hardware.Nic;
const wire = module.Wire.Hardware.Nic;
const Session = module.Session.Hardware.Nic.NicWireSession;
const words = (...values) => {
  const data = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => data.writeBigUInt64LE(BigInt(value), index * 8));
  return data;
};

function request(op) { return wire.encodeNicRequest(op); }
function attach(name, rx = 1, tx = 1) { return Buffer.concat([words(256, rx, tx), Buffer.from(name)]); }

async function submit(generation, data) {
  const answer = await provider.Offer(Buffer.concat([words(generation), data]), 1);
  assert.equal(answer.status, 0);
  assert.equal(answer.bytes.length, 0);
}

async function ready(generation) {
  const status = await provider.Exchange(0, words(5 + generation * 256));
  return Number(Buffer.from(status).readBigUInt64LE());
}

async function take(generation) {
  const until = performance.now() + 5000;
  while (performance.now() < until) {
    const size = await ready(generation);
    if (size !== 0) {
      const answer = await provider.Carry(2147483648, generation, size);
      assert.equal(answer.status, 0);
      assert.equal(answer.bytes.length, size);
      return Uint8Array.from(answer.bytes);
    }
    await delay(2);
  }
  assert.fail("ZNC2 port reply timed out");
}

async function transact(generation, data) {
  await submit(generation, data);
  return take(generation);
}

async function cancel(generation) { await provider.Exchange(0, words(4 + generation * 256)); }

test("provider relays the station MAC from binary ZNC2 and cancels outstanding RX", async t => {
  const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  t.after(() => new Promise(resolve => { for (const client of ws.clients) client.terminate(); ws.close(resolve); }));
  await once(ws, "listening");
  const configurations = [];
  const receptions = [];
  const observedRx = Promise.withResolvers();
  const mac = 0x02aabbccddeen;
  ws.on("connection", (socket, http) => {
    assert.equal(http.url, "/nic2?wire=radio%3Adata");
    let cfg;
    socket.on("message", payload => {
      const bytes = Uint8Array.from(payload);
      if (!cfg) { cfg = wire.decodeNicConfig(bytes); configurations.push(cfg); return; }
      const message = wire.decodeNicRequest(bytes);
      if (message.op === wire.NicOpLink) {
        socket.send(wire.encodeNicLinkReply({ up: true, mtu: 1500, mac, internal: false }));
      } else {
        assert.equal(message.op, wire.NicOpRxQueue);
        assert.equal(message.queue, 2n);
        assert.ok(message.waitMs > 0n && message.waitMs <= 25n);
        receptions.push(message);
        observedRx.resolve();
      }
    });
  });
  runtime.setNicServiceUrl(`ws://127.0.0.1:${ws.address().port}/nic2`);
  t.after(async () => { await cancel(101); await cancel(102); });
  assert.deepEqual(Buffer.from(await transact(101, attach("radio", 2, 3))), words(0, 3, 2, 3, 1500, mac, 1));
  assert.equal(wire.decodeNicLinkReply(await transact(101, request({ op: wire.NicOpLink }))).link.mac, mac);
  assert.deepEqual(configurations.map(c => [c.rxQueues, c.txQueues]), [[2n, 3n]]);
  assert.deepEqual(Buffer.from(await transact(101, attach("radio:scan"))), words(wire.NicWireStatus.Invalid));
  await submit(101, request({ op: wire.NicOpRxQueue, queue: 2, limit: 8192, waitMs: 60000 }));
  await observedRx.promise;
  assert.equal(await ready(101), 0);
  await cancel(101);
  assert.equal(await ready(101), 0);
  assert.deepEqual(Buffer.from(await transact(102, request({ op: wire.NicOpLink }))),
    Buffer.from(wire.encodeNicLinkReply({ up: true, mtu: 1500, mac, internal: false })));
  assert.equal(receptions.length, 1);
});

test("real Rust ZNC2: loopback, explicit queues, stats, named segments and local UDP", { skip: !process.env.NIC_SERVER }, async t => {
  const child = spawn(process.env.NIC_SERVER, ["--addr", "127.0.0.1:0", "--wire", "virtual"], { stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(child, "exit");
  t.after(async () => { if (child.exitCode === null) { child.kill(); await exit; } });
  const started = Promise.withResolvers();
  let output = "";
  child.stdout.on("data", chunk => {
    output += chunk.toString();
    const match = output.match(/ZNC2 NIC (ws:\/\/127\.0\.0\.1:[1-9]\d*\/nic2)/);
    if (match) started.resolve(match[1]);
  });
  child.once("error", started.reject);
  child.once("exit", code => started.reject(new Error(`NIC server exited: ${code}\n${output}`)));
  const url = await Promise.race([started.promise, delay(5000, null, { ref: false })]);
  assert.ok(url, "NIC server opened a fresh loopback listener");
  runtime.setNicServiceUrl(url);
  t.after(async () => { await cancel(201); await cancel(202); await cancel(203); });

  const payload = Uint8Array.from({ length: 6000 }, (_, index) => index % 256);
  const tx = (queue, data) => request({ op: wire.NicOpTxQueue, queue, batch: wire.encodeNicBatch([data]) });
  const rx = (queue, limit, waitMs = 0) => request({ op: wire.NicOpRxQueue, queue, limit, waitMs });
  const loop = Buffer.from(await transact(201, attach("loopback", 2, 3)));
  assert.deepEqual([...Array(4)].map((_, i) => loop.readBigUInt64LE(i * 8)), [0n, 0n, 2n, 3n]);
  assert.equal(wire.decodeNicLinkReply(await transact(201, request({ op: wire.NicOpLink }))).link.internal, true);
  assert.deepEqual(Buffer.from(await transact(201, tx(4, payload))), words(wire.NicWireStatus.Invalid));
  assert.equal(wire.decodeNicTxReply(await transact(201, tx(3, payload))).sent, 1n);
  const q1 = wire.decodeNicStatsReply(await transact(201, request({ op: wire.NicOpStatsQueue, queue: 1 })));
  const queue = q1.stats.backlog === 1n ? 1 : 2;
  assert.equal(wire.decodeNicRxReply(await transact(201, rx(queue, 128))).status, wire.NicWireStatus.Small);
  assert.deepEqual(wire.decodeNicRxReply(await transact(201, rx(queue, 8192))).frames, [payload]);
  const stats = wire.decodeNicStatsReply(await transact(201, request({ op: wire.NicOpStatsQueue, queue: 3 })));
  assert.equal(stats.stats.txFrames, 1n);
  assert.equal(wire.decodeNicRxReply(await transact(201, rx(1, 8192, 30))).status, wire.NicWireStatus.Again);
  await cancel(201);

  const peerConfig = { endpoint: 9n, generation: 1n, frameBytes: 1048576n, batchBytes: 16777216n, packets: 1024n, rxQueues: 1n, txQueues: 1n };
  const peer = new Session(`${url}?wire=virtual:n2-one`, peerConfig);
  const isolated = new Session(`${url}?wire=virtual:n2-other`, peerConfig);
  t.after(() => { peer.close(); isolated.close(); });
  assert.equal((await peer.link()).link.up, true);
  assert.equal((await isolated.link()).link.up, true);
  const attached = Buffer.from(await transact(202, attach("virtual:n2-one")));
  assert.equal(attached.readBigUInt64LE(8), 2n);
  const frame = Uint8Array.from([255, 255, 255, 255, 255, 255, 2, 0, 0, 0, 0, 9, 8, 6, 1, 2]);
  assert.equal(wire.decodeNicTxReply(await transact(202, tx(1, frame))).sent, 1n);
  assert.deepEqual((await peer.receiveQueue(1, 8192, 100)).frames, [frame]);
  assert.equal((await isolated.receiveQueue(1, 8192)).status, wire.NicWireStatus.Again);
  await cancel(202);

  const echo = createSocket("udp4");
  t.after(() => echo.close());
  echo.bind(0, "127.0.0.1");
  await once(echo, "listening");
  echo.on("message", (bytes, remote) => echo.send(bytes, remote.port, remote.address));
  const udp = Buffer.from(await transact(203, attach(`udp:127.0.0.1:${echo.address().port}`)));
  assert.equal(udp.readBigUInt64LE(8), 1n);
  assert.equal(wire.decodeNicTxReply(await transact(203, tx(1, frame))).sent, 1n);
  assert.deepEqual(wire.decodeNicRxReply(await transact(203, rx(1, 8192, 200))).frames, [frame]);
});

test("standalone NIC conformance checks", () => module.SelfCheck.Hardware.Nic.runNicSelfCheck());
