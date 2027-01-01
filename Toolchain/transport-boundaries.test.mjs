import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { decodeFrame, encodeFrame, NasFrameKindQueue } from "../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs";
import { startServer } from "../ZerOS-PRO/Hardware/Nas/Server/serve.mjs";
import { decodeRemoteCompletion, encodeRemoteSubmit } from "../ZerOS-PRO/Hardware/Motherboard/Slot/Expansion/zxd2-wire.mjs";

const waitFor = (socket, event) => once(socket, event, { signal: AbortSignal.timeout(10000) });
const words = (...values) => {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeBigUInt64LE(BigInt(value), index * 8));
  return bytes;
};
const pathname = Buffer.from("/payload");
const countedPath = Buffer.concat([words(pathname.length), pathname]);

async function openTransport(url, sockets) {
  const socket = new WebSocket(url, { perMessageDeflate: false });
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  await waitFor(socket, "open");
  let seq = 0n;
  return {
    socket,
    async submit(op, inputs, outputs, expectedStatus = 0n) {
      const tag = ++seq;
      const frame = encodeFrame(NasFrameKindQueue, tag, encodeRemoteSubmit({
        endpoint: 1n, generation: 1n, queue: 1n, tag, op: BigInt(op), object: 0n,
      }, inputs, outputs));
      const reply = waitFor(socket, "message");
      socket.send(frame);
      const [bytes, binary] = await reply;
      assert.equal(binary, true);
      const response = decodeFrame(bytes);
      assert.equal(response.kind, NasFrameKindQueue);
      assert.equal(response.tag, tag);
      const { cq, result } = decodeRemoteCompletion(response.payload);
      assert.equal(cq.tag, tag);
      assert.equal(cq.status, expectedStatus, `NAS op ${op}`);
      assert.equal(cq.used, BigInt(result.length));
      return Buffer.from(result);
    },
  };
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "zeros-transport-boundaries-"));
const sockets = new Set();
let nas;
try {
  nas = await startServer(root, 0);
  const address = `127.0.0.1:${nas.port}`;
  for (const [method, route] of [["GET", "/fs"], ["GET", "/exec?command=id"], ["POST", "/fs"], ["GET", "/nope"]]) {
    const response = await fetch(`http://${address}${route}`, {
      method, headers: { Connection: "close" }, signal: AbortSignal.timeout(10000),
    });
    assert.equal(response.status, 426, `${method} ${route} must not be routed as NAS traffic`);
    assert.equal(await response.text(), "websocket");
  }
  for (const route of ["/nope", "/session"]) {
    const wrong = new WebSocket(`ws://${address}${route}`);
    sockets.add(wrong);
    wrong.once("close", () => sockets.delete(wrong));
    await waitFor(wrong, "error");
    assert.notEqual(wrong.readyState, WebSocket.OPEN);
  }

  const url = `ws://${address}/fs`;
  const client = await openTransport(url, sockets);
  const opened = await client.submit(1, [words(7), countedPath], [8]); // read | write | create
  const handle = opened.readBigUInt64LE();
  const payloads = [Buffer.from("a".repeat(12000)), Buffer.from("b".repeat(70000)), Buffer.from("界🚀é".repeat(3000))];
  let offset = 0;
  for (const data of payloads) {
    const header = words(handle, offset, data.length);
    const wrote = await client.submit(3, [Buffer.concat([header, data])], [8]);
    assert.equal(wrote.readBigUInt64LE(), BigInt(data.length));
    assert.deepEqual(await client.submit(2, [header], [data.length]), data);
    offset += data.length;
  }
  const closed = waitFor(client.socket, "close");
  client.socket.terminate(); // disconnect without closing the NAS handle first
  await closed;

  const fresh = await openTransport(url, sockets);
  await fresh.submit(2, [words(handle, 0, 1)], [1], 9n); // bad handle in new session
  const reopened = await fresh.submit(1, [words(1), countedPath], [8]);
  const freshHandle = reopened.readBigUInt64LE();
  assert.deepEqual(await fresh.submit(2, [words(freshHandle, 0, offset)], [offset]), Buffer.concat(payloads));
  await fresh.submit(5, [words(freshHandle)], []);
  const cleanClose = waitFor(fresh.socket, "close");
  fresh.socket.close(1000);
  await cleanClose;
} finally {
  for (const socket of sockets) socket.terminate();
  try { await nas?.close(); }
  finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }); }
}
console.log("transport-boundaries: NAS route rejection, 12k/70k/9000-scalar byte fidelity and reconnect passed");
