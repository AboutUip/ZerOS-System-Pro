/**
 * 客机 NAS 运行时到参考服务的真实 WebSocket 往返。
 * 只在本机随机端口启动；不占用 8765，不依赖预览页面。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const esbuild = require("../../../../Toolchain/node_modules/esbuild/lib/main.js");
const here = path.dirname(fileURLToPath(import.meta.url));
const bundlePath = path.join(os.tmpdir(), `zeros-nas-runtime-${String(process.pid)}.mjs`);
const built = await esbuild.build({
  stdin: {
    contents: `export { ZerOS as Runtime } from "./Bootstrap/NasRuntime";
      export { startServer } from "./Server/serve.mjs";`,
    resolveDir: path.resolve(here, ".."),
    sourcefile: "nas-e2e-entry.ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "es2022",
  outfile: bundlePath,
  logLevel: "silent",
});
assert.ok(built.outputFiles === undefined || built.outputFiles.length === 0);
const module = await import(pathToFileURL(bundlePath).href);

test("客机运行时 list/release 快照往返", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-nas-e2e-"));
  fs.writeFileSync(path.join(root, "a.txt"), "a");
  const started = await module.startServer(root, 0);
  try {
    const runtime = module.Runtime.Hardware.Nas;
    runtime.setNasServiceUrl(`ws://127.0.0.1:${String(started.port)}/fs`);
    const first = await runtime.listCall("/", 0, 0, 4096);
    assert.equal(first.status, 0);
    assert.ok(first.snapshot > 0);
    assert.ok(first.next > 0);
    assert.equal(first.total, 1);
    assert.equal(first.end, 1);
    assert.ok(first.bytes.length > 0);
    const headOnly = await runtime.listCall("/", first.snapshot, 0, 0);
    assert.equal(headOnly.status, 0);
    assert.equal(headOnly.total, 1);
    assert.equal(headOnly.bytes.length, 0);
    const wideCursor = await runtime.listCall("/", first.snapshot, 0x100000000, 4096);
    assert.equal(wideCursor.status, 13);
    assert.equal(await runtime.releaseCall(first.snapshot), 0);
    const stale = await runtime.listCall("/", first.snapshot, first.next, 4096);
    assert.equal(stale.status, 14);
    const longPath = `/${"a".repeat(8191)}`;
    const long = await runtime.listCall(longPath, 0, 0, 4096);
    assert.notEqual(long.status, 7);
    const polled = await runtime.pollQueue(1);
    assert.equal(polled.status, 0);
    assert.ok(polled.ready >= 1);
    const waited = await runtime.waitQueue(1, 1);
    assert.equal(waited.status, 0);
    assert.ok(waited.ready >= 1);
    const barrier = await runtime.barrierQueue(1, 1);
    assert.equal(barrier.status, 0);
    assert.equal(barrier.ready, 1);
    const cancelled = await runtime.cancelTag(1, 1);
    assert.equal(cancelled.status, 10);
    const sqPoll = await runtime.pollQueueSq(1);
    assert.equal(sqPoll.status, 0);
    assert.equal(sqPoll.used, 8);
    assert.ok(new DataView(sqPoll.result.buffer, sqPoll.result.byteOffset, sqPoll.result.byteLength).getBigUint64(0, true) >= 1n);
    const sqWait = await runtime.waitQueueSq(1, 1);
    assert.equal(sqWait.status, 0);
    assert.ok(new DataView(sqWait.result.buffer, sqWait.result.byteOffset, sqWait.result.byteLength).getBigUint64(0, true) >= 1n);
    const sqBarrier = await runtime.barrierQueueSq(1, 1);
    assert.equal(sqBarrier.status, 0);
    const sqCancel = await runtime.cancelTagSq(1, 1);
    assert.equal(sqCancel.status, 10);
    const badQueue = await runtime.pollQueueSq(0);
    assert.equal(badQueue.status, 1);
    const small = await runtime.queueCall(0, 3, 0, [(() => {
      const word = new Uint8Array(8);
      new DataView(word.buffer).setBigUint64(0, 1n, true);
      return word;
    })()], [4]);
    assert.equal(small.status, 11);
    assert.equal(small.detail, 8);
    const statReply = await runtime.queueCall(1, 6, 0, [new Uint8Array(Buffer.from("/a.txt"))], [48]);
    assert.equal(statReply.status, 0);
    assert.equal(statReply.used, 48);
    const statView = new DataView(statReply.result.buffer, statReply.result.byteOffset, statReply.result.byteLength);
    assert.equal(statView.getBigUint64(0, true), 1n);
    assert.equal(statView.getBigUint64(8, true), 1n);
    const smallStat = await runtime.queueCall(1, 6, 0, [new Uint8Array(Buffer.from("/a.txt"))], [8]);
    assert.equal(smallStat.status, 11);
    assert.equal(smallStat.detail, 48);
    const missingStat = await runtime.queueCall(1, 6, 0, [new Uint8Array(Buffer.from("/nope"))], [48]);
    assert.equal(missingStat.status, 10);
    const u64 = (value) => {
      const word = Buffer.alloc(8);
      word.writeBigUInt64LE(BigInt(value), 0);
      return word;
    };
    const openRead = await runtime.queueCall(1, 1, 0, [new Uint8Array(Buffer.concat([u64(0), Buffer.from("/a.txt")]))], [8]);
    assert.equal(openRead.status, 0);
    assert.equal(openRead.used, 8);
    const readHandle = new DataView(openRead.result.buffer, openRead.result.byteOffset, openRead.result.byteLength).getBigUint64(0, true);
    const readReq = Buffer.concat([u64(readHandle), u64(0), u64(1)]);
    const readReply = await runtime.queueCall(1, 2, 0, [new Uint8Array(readReq)], [4]);
    assert.equal(readReply.status, 0);
    assert.equal(readReply.used, 1);
    assert.equal(Buffer.from(readReply.result).toString("utf8"), "a");
    assert.equal((await runtime.queueCall(1, 5, 0, [new Uint8Array(u64(readHandle))], [])).status, 0);
    const openWrite = await runtime.queueCall(1, 1, 0, [new Uint8Array(Buffer.concat([u64(1), Buffer.from("/w.txt")]))], [8]);
    assert.equal(openWrite.status, 0);
    const writeHandle = new DataView(openWrite.result.buffer, openWrite.result.byteOffset, openWrite.result.byteLength).getBigUint64(0, true);
    const writeReq = Buffer.concat([u64(writeHandle), u64(0), Buffer.from("hello")]);
    const writeReply = await runtime.queueCall(1, 3, 0, [new Uint8Array(writeReq)], [8]);
    assert.equal(writeReply.status, 0);
    assert.equal(new DataView(writeReply.result.buffer, writeReply.result.byteOffset, writeReply.result.byteLength).getBigUint64(0, true), 5n);
    assert.equal((await runtime.queueCall(1, 5, 0, [new Uint8Array(u64(writeHandle))], [])).status, 0);
    assert.equal(fs.readFileSync(path.join(root, "w.txt"), "utf8"), "hello");
    const openRw = await runtime.queueCall(1, 1, 0, [new Uint8Array(Buffer.concat([u64(2), Buffer.from("/w.txt")]))], [8]);
    assert.equal(openRw.status, 0);
    const rwHandle = new DataView(openRw.result.buffer, openRw.result.byteOffset, openRw.result.byteLength).getBigUint64(0, true);
    assert.equal((await runtime.queueCall(1, 13, 0, [new Uint8Array(Buffer.concat([u64(rwHandle), u64(2)]))], [])).status, 0);
    assert.equal((await runtime.queueCall(1, 4, 0, [new Uint8Array(u64(rwHandle))], [])).status, 0);
    assert.equal((await runtime.queueCall(1, 5, 0, [new Uint8Array(u64(rwHandle))], [])).status, 0);
    assert.equal(fs.readFileSync(path.join(root, "w.txt"), "utf8"), "he");
    assert.equal((await runtime.queueCall(1, 9, 0, [new Uint8Array(Buffer.from("/d"))], [])).status, 0);
    const renameInput = Buffer.concat([u64(6), Buffer.from("/w.txt"), Buffer.from("/d/w.txt")]);
    assert.equal((await runtime.queueCall(1, 11, 0, [new Uint8Array(renameInput)], [])).status, 0);
    assert.equal((await runtime.queueCall(1, 14, 0, [new Uint8Array(Buffer.from("/d"))], [])).status, 0);
    const movedStat = await runtime.queueCall(1, 6, 0, [new Uint8Array(Buffer.from("/d/w.txt"))], [48]);
    assert.equal(movedStat.status, 0);
    assert.equal(new DataView(movedStat.result.buffer, movedStat.result.byteOffset, movedStat.result.byteLength).getBigUint64(8, true), 2n);
    const metaInput = Buffer.concat([u64(0o600), u64(0), u64(0), u64(1700000000000), Buffer.from("/d/w.txt")]);
    assert.equal((await runtime.queueCall(1, 12, 0, [new Uint8Array(metaInput)], [])).status, 0);
    const listInput = Buffer.concat([u64(0), u64(0), u64(4096), Buffer.from("/d")]);
    const listed = await runtime.queueCall(1, 7, 0, [new Uint8Array(listInput)], [32]);
    assert.equal(listed.status, 11);
    assert.ok(listed.detail > 24);
    const listed2 = await runtime.queueCall(1, 7, 0, [new Uint8Array(listInput)], [128]);
    assert.equal(listed2.status, 0);
    const listView = new DataView(listed2.result.buffer, listed2.result.byteOffset, listed2.result.byteLength);
    const snapshot = listView.getBigUint64(0, true);
    assert.equal(snapshot > 0n, true);
    assert.equal(await (async () => {
      const rel = await runtime.queueCall(1, 8, 0, [new Uint8Array(u64(snapshot))], []);
      return rel.status;
    })(), 0);
    const q2 = await runtime.queueCall(2, 6, 0, [new Uint8Array(Buffer.from("/d/w.txt"))], [48]);
    assert.equal(q2.status, 0);
    assert.equal(new DataView(q2.result.buffer, q2.result.byteOffset, q2.result.byteLength).getBigUint64(8, true), 2n);
    const q8 = await runtime.queueCall(8, 6, 0, [new Uint8Array(Buffer.from("/d/w.txt"))], [48]);
    assert.equal(q8.status, 0);
    assert.equal((await runtime.queueCall(1, 10, 0, [new Uint8Array(Buffer.from("/d/w.txt"))], [])).status, 0);
    assert.equal((await runtime.queueCall(1, 10, 0, [new Uint8Array(Buffer.from("/d"))], [])).status, 0);
  } finally {
    module.Runtime.Hardware.Nas.closeNasService();
    await started.store.closeAll();
    started.server.closeAllConnections?.();
    await new Promise((resolve) => started.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(bundlePath, { force: true });
  }
});

test("OFFER write64 在 4 GiB 以上偏移创建稀疏文件", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-nas-write64-"));
  const started = await module.startServer(root, 0);
  try {
    const runtime = module.Runtime.Hardware.Nas;
    runtime.setNasServiceUrl(`ws://127.0.0.1:${String(started.port)}/fs`);
    const pathBytes = Buffer.from("/write64.bin");
    const open = Buffer.alloc(8 + 2 + pathBytes.length);
    open[0] = 2;
    open[1] = 1;
    open.writeUInt16LE(pathBytes.length, 8);
    pathBytes.copy(open, 10);
    const opened = await runtime.offerCall(new Uint8Array(open), 2);
    assert.equal(opened.status, 0);
    const handle = opened.bytes[0] | (opened.bytes[1] << 8);
    assert.ok(handle >= 1);
    const write = Buffer.alloc(16 + 3);
    write[0] = 16;
    write[1] = 0;
    write.writeUInt16LE(handle, 6);
    write.writeBigUInt64LE(0x100000000n, 8);
    write.set(Buffer.from("xyz"), 16);
    const wrote = await runtime.offerCall(new Uint8Array(write), 8);
    assert.equal(wrote.status, 0);
    assert.equal(wrote.bytes.length, 8);
    assert.equal(new DataView(wrote.bytes.buffer, wrote.bytes.byteOffset, wrote.bytes.byteLength).getBigUint64(0, true), 3n);
    const close = Buffer.alloc(8);
    close[0] = 3;
    close.writeUInt32LE(handle, 2);
    assert.equal((await runtime.offerCall(new Uint8Array(close), 0)).status, 0);
    const statOffer = Buffer.alloc(8 + 2 + pathBytes.length);
    statOffer[0] = 15;
    statOffer.writeUInt16LE(pathBytes.length, 8);
    pathBytes.copy(statOffer, 10);
    const stat = await runtime.offerCall(new Uint8Array(statOffer), 29);
    assert.equal(stat.status, 0);
    assert.equal(new DataView(stat.bytes.buffer, stat.bytes.byteOffset, stat.bytes.byteLength).getBigUint64(1, true), 0x100000003n);
    assert.equal(fs.statSync(path.join(root, "write64.bin")).size, 0x100000003);
    const probe = fs.openSync(path.join(root, "write64.bin"), "r");
    const got = Buffer.alloc(3);
    try {
      assert.equal(fs.readSync(probe, got, 0, 3, 0x100000000), 3);
    } finally {
      fs.closeSync(probe);
    }
    assert.equal(got.toString("utf8"), "xyz");
  } finally {
    module.Runtime.Hardware.Nas.closeNasService();
    await started.store.closeAll();
    started.server.closeAllConnections?.();
    await new Promise((resolve) => started.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("小读自动合并与写后失效", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-nas-coalesce-"));
  const content = Buffer.alloc(20000);
  for (let index = 0; index < content.length; index += 1) content[index] = (index * 29 + 3) & 255;
  fs.writeFileSync(path.join(root, "coalesce.bin"), content);
  const started = await module.startServer(root, 0);
  try {
    const runtime = module.Runtime.Hardware.Nas;
    runtime.setNasServiceUrl(`ws://127.0.0.1:${String(started.port)}/fs`);
    runtime.resetReadCache();
    const pathBytes = Buffer.from("/coalesce.bin");
    const open = Buffer.alloc(8 + 2 + pathBytes.length);
    open[0] = 2;
    open[1] = 2;
    open.writeUInt16LE(pathBytes.length, 8);
    pathBytes.copy(open, 10);
    const opened = await runtime.offerCall(new Uint8Array(open), 8);
    assert.equal(opened.status, 0);
    const handle = opened.bytes[0] | (opened.bytes[1] << 8);
    assert.ok(handle >= 1);
    const first = await runtime.readHandle(handle, 0, 32);
    assert.equal(first.status, 0);
    assert.deepEqual(Buffer.from(first.bytes), content.subarray(0, 32));
    let stats = runtime.readCacheStats();
    assert.equal(stats.fetches, 1);
    assert.equal(stats.cachedHandles, 1);
    for (const [offset, count] of [[32, 16], [100, 64], [4096, 7], [8192, 33], [12000, 128], [0, 5]]) {
      const piece = await runtime.readHandle(handle, offset, count);
      assert.equal(piece.status, 0);
      assert.deepEqual(Buffer.from(piece.bytes), content.subarray(offset, offset + count));
    }
    stats = runtime.readCacheStats();
    assert.equal(stats.fetches, 1, "sequential small reads share one prefetch");
    assert.ok(stats.hits >= 6, `expected coalesced cache hits, got ${stats.hits}`);
    const short = await runtime.readHandle(handle, 19990, 100);
    assert.equal(short.status, 0);
    assert.deepEqual(Buffer.from(short.bytes), content.subarray(19990, 20000), "short read at EOF still capped by cached file bytes");
    /* 超过预取窗口的大读按调用方长度直取，不把整块大响应留作缓存。 */
    const large = await runtime.readHandle(handle, 0, 300000);
    assert.equal(large.status, 0);
    assert.deepEqual(Buffer.from(large.bytes), content);
    stats = runtime.readCacheStats();
    assert.equal(stats.fetches, 2, "large read bypasses read-ahead window");
    assert.equal(stats.cachedHandles, 1, "large read does not replace small-read window");
    /* 写同一句柄后缓存必须失效，下一次读必须看到新字节。 */
    const write = Buffer.alloc(16 + 3);
    write[0] = 16;
    write[1] = 0;
    write.writeUInt16LE(handle, 6);
    write.writeBigUInt64LE(0n, 8);
    write.set(Buffer.from("XYZ"), 16);
    assert.equal((await runtime.offerCall(new Uint8Array(write), 8)).status, 0);
    assert.equal(runtime.readCacheStats().cachedHandles, 0, "write invalidates read cache");
    const reread = await runtime.readHandle(handle, 0, 8);
    assert.equal(reread.status, 0);
    assert.deepEqual(Buffer.from(reread.bytes), Buffer.concat([Buffer.from("XYZ"), content.subarray(3, 8)]));
    assert.equal(runtime.readCacheStats().fetches, 3, "read after write performs a fresh coalesced fetch");
    const close = Buffer.alloc(8);
    close[0] = 3;
    close.writeUInt32LE(handle, 2);
    assert.equal((await runtime.offerCall(new Uint8Array(close), 0)).status, 0);
    assert.equal(runtime.readCacheStats().cachedHandles, 0, "close invalidates read cache");
  } finally {
    module.Runtime.Hardware.Nas.resetReadCache();
    module.Runtime.Hardware.Nas.closeNasService();
    await started.store.closeAll();
    started.server.closeAllConnections?.();
    await new Promise((resolve) => started.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CARRY 从 4 GiB 以上偏移读取", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-nas-big-offset-"));
  const fd = fs.openSync(path.join(root, "big.bin"), "w");
  try {
    fs.writeSync(fd, Buffer.from("xyz"), 0, 3, 0x100000000);
  } finally {
    fs.closeSync(fd);
  }
  const started = await module.startServer(root, 0);
  try {
    const runtime = module.Runtime.Hardware.Nas;
    runtime.setNasServiceUrl(`ws://127.0.0.1:${String(started.port)}/fs`);
    const pathBytes = Buffer.from("/big.bin");
    const statOffer = Buffer.alloc(8 + 2 + pathBytes.length);
    statOffer[0] = 15;
    statOffer[1] = 0;
    statOffer.writeUInt16LE(pathBytes.length, 8);
    pathBytes.copy(statOffer, 10);
    const looked = await runtime.offerCall(new Uint8Array(statOffer), 29);
    assert.equal(looked.status, 0);
    assert.equal(looked.bytes.length, 29);
    assert.equal(new DataView(looked.bytes.buffer, looked.bytes.byteOffset, looked.bytes.byteLength).getBigUint64(1, true), 0x100000003n);
    const offer = Buffer.alloc(8 + 2 + pathBytes.length);
    offer[0] = 2;
    offer[1] = 0;
    offer.writeUInt16LE(pathBytes.length, 8);
    pathBytes.copy(offer, 10);
    const opened = await runtime.offerCall(new Uint8Array(offer), 8);
    assert.equal(opened.status, 0);
    assert.equal(opened.bytes.length, 2);
    const handle = opened.bytes[0] | (opened.bytes[1] << 8);
    assert.ok(handle >= 1);
    const read = await runtime.readHandle(handle, 0x100000000, 3);
    assert.equal(read.status, 0);
    assert.equal(Buffer.from(read.bytes).toString("utf8"), "xyz");
    await runtime.offerCall(Uint8Array.from([3, 0, 0, 0, 0, 0, handle & 0xff, (handle >> 8) & 0xff]), 0);
  } finally {
    module.Runtime.Hardware.Nas.closeNasService();
    await started.store.closeAll();
    started.server.closeAllConnections?.();
    await new Promise((resolve) => started.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test("运行时引导与调试辅助只走二进制 OFFER/CARRY，不使用 JSON 或 Base64", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-nas-boot-"));
  const started = await module.startServer(root, 0);
  try {
    const runtime = module.Runtime.Hardware.Nas;
    runtime.setNasServiceUrl(`ws://127.0.0.1:${String(started.port)}/fs`);
    await runtime.saveDisplaySize(1280, 720, true);
    assert.deepEqual([...fs.readFileSync(path.join(root, "boot", "display"))], [0, 5, 208, 2, 1]);
    await runtime.saveBootOctet("/boot/debug", 1);
    assert.equal(fs.readFileSync(path.join(root, "boot", "debug"))[0], 1);
    assert.equal(await runtime.readBootOctet("/boot/debug"), 1);
    assert.equal(await runtime.readBootOctet("/boot/missing"), null);
    fs.writeFileSync(path.join(root, "note.txt"), "hello ??");
    const detailed = await runtime.readNasTextDetailed("/note.txt", { chunkBytes: 2 });
    assert.equal(detailed.Error, "");
    assert.equal(detailed.Bytes, Buffer.byteLength("hello ??"));
    assert.equal(detailed.Size, Buffer.byteLength("hello ??"));
    assert.equal(detailed.Text, "hello ??");
    assert.equal(await runtime.readNasText("/note.txt"), "hello ??");
    const truncated = await runtime.readNasTextDetailed("/note.txt", { maxBytes: 5, allowTruncated: true });
    assert.equal(truncated.Truncated, true);
    assert.equal(truncated.Bytes, 5);
    assert.equal(truncated.Text, "hello");
  } finally {
    module.Runtime.Hardware.Nas.closeNasService();
    await started.store.closeAll();
    started.server.closeAllConnections?.();
    await new Promise((resolve) => started.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
