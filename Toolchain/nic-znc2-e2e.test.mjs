/**
 * F1 integration: real Rust zeros-nic /nic2 endpoint + TS NicWireSession.
 *
 * Exercises config handshake, link, batched TX/RX, invalid batch rejection,
 * 1 MiB single-frame transfer, stats, and loopback wire selection over a real
 * WebSocket server.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { WebSocketServer } from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const binaryCandidates = process.platform === "win32"
  ? [
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/x86_64-pc-windows-gnu/release/zeros-nic.exe"),
      path.join(repo, "dev/Release/nic-target/x86_64-pc-windows-gnu/release/zeros-nic.exe"),
    ]
  : [
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/release/zeros-nic"),
      path.join(repo, "ZerOS-PRO/Hardware/Nic/Server/target/x86_64-pc-windows-gnu/release/zeros-nic"),
    ];
const binary = binaryCandidates.find((candidate) => existsSync(candidate));
if (binary === undefined) {
  console.log("nic-znc2-e2e: skipped (build zeros-nic first)");
  process.exit(0);
}

const { outputFiles } = await build({
  stdin: {
    contents: `export { ZerOS as Session } from "./Bootstrap/NicWireSession";
      export { ZerOS as Wire } from "./Structure/NicWire";
      export { ZerOS as Runtime } from "./Bootstrap/NicRuntime";`,
    resolveDir: path.resolve(repo, "ZerOS-PRO/Hardware/Nic"),
    sourcefile: "nic-znc2-e2e-entry.ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { NicWireSession } = module.Session.Hardware.Nic;
const Wire = module.Wire.Hardware.Nic;
const runtime = module.Runtime.Hardware.Nic;

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("no tcp address"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function makeFrame(tag, length, sourceByte) {
  assert.ok(length >= 14);
  const frame = new Uint8Array(length);
  frame.fill(0xff, 0, 6); // broadcast destination
  frame[6] = 0x02;
  frame[11] = sourceByte;
  frame[12] = 0x08;
  frame[13] = 0x00;
  for (let index = 14; index < length; index += 1) {
    frame[index] = (tag * 31 + index * 17) & 0xff;
  }
  return frame;
}

function sameBytes(left, right) {
  return Buffer.from(left).equals(Buffer.from(right));
}

function flowFrame(seq, length, dstPort) {
  const frame = new Uint8Array(Math.max(54, length));
  frame[0] = 0x02;
  frame[5] = 0x99;
  frame[6] = 0x02;
  frame[11] = 0x02;
  frame[12] = 0x08;
  frame[13] = 0x00;
  frame[14] = 0x45;
  frame[23] = 6;
  frame[26] = 10;
  frame[29] = 2;
  frame[30] = 10;
  frame[33] = 1;
  frame[36] = (dstPort >>> 8) & 0xff;
  frame[37] = dstPort & 0xff;
  frame[38] = (seq >>> 24) & 0xff;
  frame[39] = (seq >>> 16) & 0xff;
  frame[40] = (seq >>> 8) & 0xff;
  frame[41] = seq & 0xff;
  for (let index = 54; index < frame.length; index += 1) {
    frame[index] = (seq * 13 + index * 7) & 0xff;
  }
  return frame;
}

function readU64(bytes, at) {
  return new DataView(bytes.buffer, bytes.byteOffset + at, 8).getBigUint64(0, true);
}

/* Mock ZNC2 server for host-side radio configuration negotiation.
   It verifies the query wire text, speaks the real ZNC2 binary replies, and
   never opens a real WiFi interface. */
async function startMockZnc2Server(scanFrame, radioLinkFrames = null) {
  const observed = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise((resolve) => server.once("listening", resolve));
  server.on("connection", (socket, request) => {
    const url = new URL(request.url, "ws://127.0.0.1");
    const wire = url.searchParams.get("wire") ?? "";
    let configured = false;
    observed.push({ wire });
    socket.on("message", (data) => {
      const bytes = new Uint8Array(data);
      if (!configured) {
        configured = true;
        observed.push({ configBytes: bytes.length, wire });
        return;
      }
      const op = Number(readU64(bytes, 0));
      if (op === Wire.NicOpLink) {
        socket.send(Wire.encodeNicLinkReply({
          up: true,
          mtu: 1024n * 1024n - 14n,
          mac: 0x020000000001n,
          internal: false,
        }));
        return;
      }
      if (op === Wire.NicOpTx || op === Wire.NicOpTxQueue) {
        const offset = op === Wire.NicOpTxQueue ? 24 : 16;
        const length = Number(readU64(bytes, op === Wire.NicOpTxQueue ? 16 : 8));
        const frames = Wire.decodeNicBatch(bytes.subarray(offset, offset + length));
        observed.push({ op, txFrames: frames.length, wire });
        socket.send(Wire.encodeNicTxReply(BigInt(frames.length)));
        return;
      }
      if (op === Wire.NicOpRx || op === Wire.NicOpRxQueue) {
        const queue = op === Wire.NicOpRxQueue ? Number(readU64(bytes, 8)) : 1;
        const frames = wire === "radio:link" && radioLinkFrames !== null ? radioLinkFrames : [scanFrame];
        const batch = Wire.encodeNicBatch(frames);
        observed.push({ op, queue, wire });
        socket.send(Wire.encodeNicRxReply(batch));
        return;
      }
      if (op === Wire.NicOpStats || op === Wire.NicOpStatsQueue) {
        socket.send(Wire.encodeNicStatsReply({
          txFrames: 1n,
          rxFrames: 1n,
          dropped: 0n,
          backlog: 0n,
        }));
        return;
      }
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    observed,
    url: `ws://127.0.0.1:${String(port)}/nic2`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function main() {
  const port = await freePort();
  const server = spawn(binary, ["--addr", `127.0.0.1:${String(port)}`, "--wire", "virtual"], {
    cwd: repo,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs = [];
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`zeros-nic did not start: ${logs.join("")}`)), 5000);
      const onData = (chunk) => {
        const text = chunk.toString();
        logs.push(text);
        if (text.includes("ZNC2 NIC")) {
          clearTimeout(timer);
          resolve();
        }
      };
      server.stdout.on("data", onData);
      server.stderr.on("data", onData);
      server.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`zeros-nic exited ${String(code)}: ${logs.join("")}`));
      });
    });

    const config = {
      endpoint: 1n,
      generation: 1n,
      frameBytes: 1024n * 1024n,
      batchBytes: 16n * 1024n * 1024n,
      packets: 1024n,
      rxQueues: 8n,
      txQueues: 8n,
    };
    const configB = { ...config, endpoint: 2n, generation: 1n };
    const url = `ws://127.0.0.1:${String(port)}/nic2`;
    const a = new NicWireSession(url, config, { timeoutMs: 3000 });
    const b = new NicWireSession(url, configB, { timeoutMs: 3000 });
    try {
      await a.open();
      await b.open();
      const link = await a.link();
      assert.equal(link.status, Wire.NicWireStatus.Ok);
      assert.ok(link.link !== null);
      assert.equal(link.link.up, true);
      assert.equal(link.link.internal, false);
      assert.equal(link.link.mtu, 1024n * 1024n - 14n);
      assert.ok(link.link.mac > 0n);

      const f1 = makeFrame(1, 64, 1);
      const f2 = makeFrame(2, 96, 1);
      const sent = await a.sendFrames([f1, f2]);
      assert.equal(sent.status, Wire.NicWireStatus.Ok);
      assert.equal(sent.sent, 2n);
      const received = await b.receive(4096);
      assert.equal(received.status, Wire.NicWireStatus.Ok);
      assert.ok(received.frames !== null);
      assert.equal(received.frames.length, 2);
      assert.equal(sameBytes(received.frames[0], f1), true);
      assert.equal(sameBytes(received.frames[1], f2), true);
      const empty = await b.receive(4096);
      assert.equal(empty.status, Wire.NicWireStatus.Again);

      /* Event wait: empty queue times out as AGAIN; an arriving frame wakes RX immediately. */
      const waitStarted = Date.now();
      const waitedEmpty = await b.receive(4096, 80);
      assert.equal(waitedEmpty.status, Wire.NicWireStatus.Again);
      assert.ok(Date.now() - waitStarted >= 50, "rx wait returned too early");
      const wakeFrame = makeFrame(3, 72, 1);
      const delayedSend = setTimeout(() => {
        void a.sendFrames([wakeFrame]).catch(() => {});
      }, 25);
      const wakeStarted = Date.now();
      const woke = await b.receive(4096, 1000);
      clearTimeout(delayedSend);
      const wakeElapsed = Date.now() - wakeStarted;
      assert.equal(woke.status, Wire.NicWireStatus.Ok);
      assert.equal(woke.frames?.length, 1);
      assert.equal(sameBytes(woke.frames[0], wakeFrame), true);
      assert.ok(wakeElapsed >= 10 && wakeElapsed < 800, `rx event wait elapsed ${wakeElapsed}`);

      const statsA = await a.stats();
      const statsB = await b.stats();
      assert.equal(statsA.status, Wire.NicWireStatus.Ok);
      assert.equal(statsA.stats?.txFrames, 3n);
      assert.equal(statsB.status, Wire.NicWireStatus.Ok);
      assert.equal(statsB.stats?.rxFrames, 3n);
      assert.equal(statsB.stats?.backlog, 0n);

      /* Invalid batch (<14-byte Ethernet frame) is rejected atomically. */
      const invalid = Wire.encodeNicBatch([new Uint8Array(13).fill(1)]);
      const rejected = await a.sendBatch(invalid);
      assert.equal(rejected.status, Wire.NicWireStatus.Invalid);
      assert.equal((await b.receive(4096)).status, Wire.NicWireStatus.Again);

      /* 1 MiB single frame in one batch. */
      const big = makeFrame(9, 1024 * 1024, 1);
      const bigSent = await a.sendFrames([big]);
      assert.equal(bigSent.status, Wire.NicWireStatus.Ok);
      assert.equal(bigSent.sent, 1n);
      const bigRx = await b.receive(1024 * 1024 + 8);
      assert.equal(bigRx.status, Wire.NicWireStatus.Ok);
      assert.equal(bigRx.frames?.length, 1);
      assert.equal(sameBytes(bigRx.frames[0], big), true);

      /* Explicit RX queues + batches stay ordered on the same session. */
      const qFrames = [
        flowFrame(1, 60, 7000),
        flowFrame(2, 1500, 7000),
        flowFrame(3, 4096, 7000),
        flowFrame(4, 257, 7000),
      ];
      const enableQueue = await b.receiveQueue(1, 4096);
      assert.equal(enableQueue.status, Wire.NicWireStatus.Again);
      const queuedTx = await a.sendFramesQueue(5, qFrames);
      assert.equal(queuedTx.status, Wire.NicWireStatus.Ok);
      assert.equal(queuedTx.sent, 4n);
      let activeQueue = 0;
      for (let queue = 1; queue <= 8; queue += 1) {
        const qs = await b.statsQueue(queue);
        assert.equal(qs.status, Wire.NicWireStatus.Ok);
        if ((qs.stats?.backlog ?? 0n) > 0n) {
          assert.equal(activeQueue, 0, "same flow must stay on one RX queue");
          activeQueue = queue;
          assert.equal(qs.stats?.backlog, 4n);
        }
      }
      assert.ok(activeQueue > 0, "queued frames not found in any RX queue");
      const qLimit = qFrames.reduce((sum, frame) => sum + 8 + frame.length, 0);
      const queuedRx = await b.receiveQueue(activeQueue, qLimit);
      assert.equal(queuedRx.status, Wire.NicWireStatus.Ok);
      assert.equal(queuedRx.frames?.length, 4);
      for (let index = 0; index < qFrames.length; index += 1) {
        assert.equal(sameBytes(queuedRx.frames[index], qFrames[index]), true, `queue frame ${index}`);
      }
      const qStats = await b.statsQueue(activeQueue);
      assert.equal(qStats.status, Wire.NicWireStatus.Ok);
      assert.equal(qStats.stats?.txFrames, 0n);
      assert.equal(qStats.stats?.rxFrames, 4n);
      assert.equal(qStats.stats?.backlog, 0n);

      /* wire=loopback query selects loopback for the /nic2 port. */
      const loopUrl = `${url}?wire=loopback`;
      const loop = new NicWireSession(loopUrl, { ...config, endpoint: 3n }, { timeoutMs: 3000 });
      try {
        await loop.open();
        const frame = makeFrame(7, 48, 3);
        assert.equal((await loop.sendFrames([frame])).status, Wire.NicWireStatus.Ok);
        const echoed = await loop.receive(4096);
        assert.equal(echoed.status, Wire.NicWireStatus.Ok);
        assert.equal(sameBytes(echoed.frames[0], frame), true);
      } finally {
        loop.close();
      }
    } finally {
      a.close();
      b.close();
    }

    /* Live product runtime path: NicRuntime.sendFrame/receiveFrame/readInfo. */
    runtime.setNicServiceUrl(url);
    try {
      assert.equal(runtime.configureWire("loopback"), 0);
      const loopFrame = makeFrame(11, 42, 5);
      assert.equal(await runtime.sendFrame(loopFrame), 0);
      const loopReply = await runtime.receiveFrame(64);
      assert.equal(loopReply.status, 0);
      assert.equal(sameBytes(loopReply.bytes, loopFrame), true);
      assert.equal((await runtime.receiveFrame(64)).status, 1);
      const runtimeWaitStart = Date.now();
      assert.equal((await runtime.receiveFrame(64, 60)).status, 1);
      assert.ok(Date.now() - runtimeWaitStart >= 40, "runtime receiveFrame wait too short");
      const wakeAgain = makeFrame(12, 50, 5);
      assert.equal(await runtime.sendFrame(wakeAgain), 0);
      const wokeRuntime = await runtime.receiveFrame(64, 100);
      assert.equal(wokeRuntime.status, 0);
      assert.equal(sameBytes(wokeRuntime.bytes, wakeAgain), true);
      /* An oversized frame must be dropped after reporting TooLong instead of
         wedging queue head for fixed small guest buffers (DHCP/ARP retry). */
      const oversized = makeFrame(13, 80, 5);
      const afterOversize = makeFrame(14, 48, 5);
      assert.equal(await runtime.sendFrame(oversized), 0);
      assert.equal(await runtime.sendFrame(afterOversize), 0);
      assert.equal((await runtime.receiveFrame(64)).status, 4);
      const survived = await runtime.receiveFrame(64);
      assert.equal(survived.status, 0);
      assert.equal(sameBytes(survived.bytes, afterOversize), true);
      const info = await runtime.readInfo();
      assert.equal(info.status, 0);
      assert.equal(info.frameMax, 1048576);
      assert.equal(info.wireKind, 0);
      assert.equal(await runtime.ping(), 0);
      assert.equal(runtime.configureWire("virtual"), 0);
      const virtualInfo = await runtime.readInfo();
      assert.equal(virtualInfo.status, 0);
      assert.equal(virtualInfo.wireKind, 2);
      assert.equal(runtime.configureWire("radio:bad"), 7);
      assert.equal(runtime.configureWire("udp:"), 7);
    } finally {
      runtime.closeNicService();
    }

    /* Radio configuration negotiation + wireKind=3 + data path through NicRuntime.
       The mock server speaks ZNC2 binary replies, so no host WiFi is required. */
    {
      const scanFrame = new Uint8Array([1, 0, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 6, 0xd8, 3, 0x6c, 0x61, 0x62]);
      /* radio:link queues link + station control frames in one RX reply; both
         are shorter than an Ethernet header and must survive the fresh-session
         pending handoff. */
      const radioLinkFrame = new Uint8Array([3, 0, 0x82, 0x5a, 0xc4, 0x59, 0xa7, 0xa8]);
      const radioStationFrame = new Uint8Array([4, 0, 0x40, 0xc7, 0x3c, 0x17, 0x9b, 0x43]);
      const mock = await startMockZnc2Server(scanFrame, [radioLinkFrame, radioStationFrame]);
      runtime.setNicServiceUrl(mock.url);
      try {
        assert.equal(runtime.configureWire("radio:link"), 0);
        const linkControl = await runtime.receiveFrame(512, 1000);
        assert.equal(linkControl.status, 0);
        assert.equal(sameBytes(linkControl.bytes, radioLinkFrame), true);
        const stationControl = await runtime.receiveFrame(512, 1000);
        assert.equal(stationControl.status, 0);
        assert.equal(sameBytes(stationControl.bytes, radioStationFrame), true);
        const info = await runtime.readInfo();
        assert.equal(info.status, 0);
        assert.equal(info.wireKind, 3);
        assert.ok(mock.observed.some((entry) => entry.wire === "radio:link"));
        assert.ok(mock.observed.some((entry) => entry.configBytes === 68));

        assert.equal(runtime.configureWire("radio:scan"), 0);
        const scan = await runtime.receiveFrame(4096);
        assert.equal(scan.status, 0);
        assert.equal(sameBytes(scan.bytes, scanFrame), true);
        assert.ok(mock.observed.some((entry) => entry.wire === "radio:scan"));

        const station = makeFrame(21, 60, 6);
        assert.equal(await runtime.sendFrame(station), 0);
        const sent = await runtime.sendFrame(station);
        assert.equal(sent, 0);
        const radioStats = await runtime.statsQueue(1);
        assert.equal(radioStats.status, 0);
        assert.ok(mock.observed.some((entry) => entry.txFrames === 1));

        assert.equal(runtime.configureWire("radio"), 0);
        const plain = await runtime.readInfo();
        assert.equal(plain.wireKind, 3);
        assert.ok(mock.observed.some((entry) => entry.wire === "radio"));

        assert.equal(runtime.configureWire("udp:127.0.0.1:9"), 0);
        assert.equal(await runtime.ping(), 0);
        assert.ok(mock.observed.some((entry) => entry.wire === "udp:127.0.0.1:9"));
      } finally {
        runtime.closeNicService();
        await mock.close();
      }
    }
    console.log("nic-znc2-e2e ok: /nic2 config/link/batch/queues/1MiB/stats/loopback + NicRuntime radio/udp/virtual over real ZNC2");
  } finally {
    server.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      server.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

await main();
