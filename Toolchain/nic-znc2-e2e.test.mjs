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
    resolveDir: path.resolve(repo, "ZEROS-PRO/Hardware/Nic"),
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
      const info = await runtime.readInfo();
      assert.equal(info.status, 0);
      assert.equal(info.frameMax, 1048576);
      assert.equal(info.wireKind, 0);
      assert.equal(await runtime.ping(), 0);
    } finally {
      runtime.closeNicService();
    }
    console.log("nic-znc2-e2e ok: /nic2 config/link/batch/1MiB/stats/loopback + NicRuntime over real Rust server");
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
