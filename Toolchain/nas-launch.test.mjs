/* A synthetic page and board probe only. No boot image, account, real root,
   running browser, external port, or private record value is involved. */
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { WebSocketServer } from "ws";
import { launchNasKiosk } from "./nas-kiosk.mjs";
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";

const hardware = fileURLToPath(new URL("../ZerOS-PRO/Hardware/", import.meta.url));
const scratch = process.env.ZEROS_TEST_TMP || os.tmpdir();

test("single-use supervisor bindings are independent and can be revoked", async () => {
  const volume = await fs.mkdtemp(path.join(scratch, "launch-"));
  const server = await startServer(volume, 0);
  try {
    const url = `ws://127.0.0.1:${server.port}/fs`;
    const first = server.issueSupervisorProtocol();
    const second = server.issueSupervisorProtocol();
    const attach = (grant) => new WebSocket(url, ["zeros-supervisor", grant]);
    const a = attach(first);
    const b = attach(second);
    await Promise.all([once(a, "open"), once(b, "open")]);
    assert.equal(a.protocol, "zeros-supervisor");
    assert.equal(b.protocol, "zeros-supervisor");
    const rejected = attach(first);
    await once(rejected, "error");
    const expiring = server.issueSupervisorProtocol(1);
    await delay(5);
    await once(attach(expiring), "error");
    const revoked = server.issueSupervisorProtocol();
    server.revokeSupervisorProtocol(revoked);
    await once(attach(revoked), "error");
    const detached = once(a, "close");
    server.revokeSupervisorProtocol(first);
    await detached;
    assert.equal(b.readyState, WebSocket.OPEN);
    const closed = once(b, "close");
    await server.close();
    await closed;
    assert.throws(() => server.issueSupervisorProtocol(), /closed/u);
  } finally {
    await server.close();
    await fs.rm(volume, { recursive: true, force: true });
  }
});

test("trusted launch and one reload transfer the channel to the actual board bootstrap only", { timeout: 60000 }, async () => {
  const work = await fs.mkdtemp(path.join(scratch, "nas-launch-"));
  const dist = path.join(work, "Dist");
  const volume = path.join(work, "volume");
  const results = [];
  const sink = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(sink, "listening");
  let connections = 0;
  sink.on("connection", socket => {
    connections++;
    socket.once("message", value => {
      results.push(value.toString() === "0-17" ? "verified" : "failed");
      sink.emit("reported");
      socket.close();
    });
  });
  let browser;
  try {
    await fs.mkdir(path.join(dist, "assets"), { recursive: true });
    await fs.mkdir(volume);
    await fs.writeFile(path.join(dist, "index.html"), '<!doctype html><script type="module" src="/assets/page.js"></script>');
    const compile = (file, contents) => build({ stdin: { contents, resolveDir: hardware }, format: "esm",
      bundle: true, platform: "browser", outfile: path.join(dist, "assets", file),
      plugins: [{ name: "dist-worker-name", setup(api) {
        api.onLoad({ filter: /QueuedWorker\.ts$/ }, async ({ path: source }) => ({ loader: "ts",
          contents: (await fs.readFile(source, "utf8")).replaceAll('"./BoardDispatch.ts"', '"./BoardDispatch.js"') }));
      } }] });
    const probe = `const probe = new Uint8Array(40); probe[0] = 22; probe[1] = 29;`;
    await compile("BoardDispatch.js", `import { ZerOS as N } from './Nas/Bootstrap/NasRuntime';
      export const ZerOS = { Hardware: { Motherboard: { acceptBoardMessage() {} } } };
      ${probe}
      N.Hardware.Nas.offerCall(probe, 8).then(r => postMessage({ checked: r.status }));`);
    await compile("page.js", `import { ZerOS as Q } from './Motherboard/Host/QueuedWorker';
      import { ZerOS as N } from './Nas/Bootstrap/NasRuntime';
      ${probe}
      const loopback = new WebSocket('ws://127.0.0.1:${sink.address().port}/');
      function start(round) {
        const worker = Q.Hardware.Motherboard.openBoardWorker();
        worker.onerror = () => loopback.send('failed');
        worker.onmessage = async ({ data }) => {
          if (data.message) return loopback.send('failed');
          if (typeof data.checked !== 'number') return;
          const plain = await N.Hardware.Nas.offerCall(probe, 8);
          if (data.checked !== 0 || plain.status !== 17 || round === 2) {
            loopback.send(data.checked + '-' + plain.status);
          } else {
            worker.terminate();
            start(2);
          }
        };
      }
      loopback.onopen = () => start(1);`);
    const report = () => once(sink, "reported", { signal: AbortSignal.timeout(15000) });
    const first = report();
    browser = await launchNasKiosk({ root: volume, dist, temporary: work, headless: true });
    await first;
    assert.deepEqual(results, ["verified"]);
    const second = report();
    await browser.reload();
    await second;
    assert.deepEqual(results, ["verified", "verified"]);
    assert.equal(connections, 2);
  } finally {
    await browser?.close();
    for (const client of sink.clients) client.terminate();
    sink.close();
    await fs.rm(work, { recursive: true, force: true, maxRetries: 10 });
  }
});
