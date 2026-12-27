/**
 * ZNC2 线格式、批次、请求/答复与收发队列参考核心测试。
 *
 * 通过 esbuild 现场打包 NicWire.ts，不依赖浏览器或宿主网卡。
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const { outputFiles } = await build({
  entryPoints: [path.resolve(here, "../ZerOS-PRO/Hardware/Nic/Structure/NicWire.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
});
const module = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const {
  NicWireError,
  NicWireStatus,
  NicOpLink,
  NicOpTx,
  NicOpRx,
  NicOpStats,
  NicOpTxQueue,
  NicOpRxQueue,
  NicOpStatsQueue,
  NicProtocolId,
  NicConfigBytes,
  NicFrameHeaderBytes,
  encodeNicConfig,
  decodeNicConfig,
  encodeNicBatch,
  decodeNicBatch,
  encodeNicRequest,
  decodeNicRequest,
  encodeNicLinkResult,
  decodeNicLinkResult,
  encodeNicTxResult,
  decodeNicTxResult,
  encodeNicRxResult,
  decodeNicRxResult,
  encodeNicStatsResult,
  decodeNicStatsResult,
  encodeNicErrorReply,
  encodeNicLinkReply,
  decodeNicLinkReply,
  encodeNicTxReply,
  decodeNicTxReply,
  encodeNicRxReply,
  decodeNicRxReply,
  encodeNicStatsReply,
  decodeNicStatsReply,
  nicMaxMtu,
  NicReferenceCore,
} = module.ZerOS.Hardware.Nic;

const MiB = 1024 * 1024;
const baseConfig = {
  endpoint: 7n,
  generation: 3n,
  frameBytes: 4096n,
  batchBytes: 65536n,
  packets: 64n,
  rxQueues: 8n,
  txQueues: 8n,
};
const bigConfig = {
  endpoint: 11n,
  generation: 5n,
  frameBytes: BigInt(20 * MiB + 14),
  batchBytes: BigInt(24 * MiB),
  packets: 2048n,
  rxQueues: 12n,
  txQueues: 10n,
};

function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function makeFrame(tag, length = 16) {
  const frame = new Uint8Array(length);
  frame[0] = tag & 0xff;
  frame[1] = (tag >>> 8) & 0xff;
  for (let index = 2; index < length; index += 1) {
    frame[index] = (tag * 31 + index * 17) & 0xff;
  }
  return frame;
}

function frameTag(frame) {
  return frame[0] | ((frame[1] ?? 0) << 8);
}

function sameBytes(left, right) {
  return Buffer.compare(
    Buffer.from(left.buffer, left.byteOffset, left.byteLength),
    Buffer.from(right.buffer, right.byteOffset, right.byteLength),
  ) === 0;
}

/* 配置：固定头、必选字段顺序、u64 上下界与严格 id/尾部检查。 */
{
  assert.equal(NicProtocolId, "ZNC2");
  assert.equal(NicConfigBytes, 68);
  const encoded = encodeNicConfig(baseConfig);
  assert.equal(encoded.length, NicConfigBytes);
  const fieldView = view(encoded);
  assert.equal(fieldView.getBigUint64(0, true), 4n);
  assert.deepEqual([...encoded.subarray(8, 12)], [0x5a, 0x4e, 0x43, 0x32]);
  assert.equal(fieldView.getBigUint64(12, true), 7n);
  assert.equal(fieldView.getBigUint64(20, true), 3n);
  assert.equal(fieldView.getBigUint64(28, true), 4096n);
  assert.equal(fieldView.getBigUint64(36, true), 65536n);
  assert.equal(fieldView.getBigUint64(44, true), 64n);
  assert.equal(fieldView.getBigUint64(52, true), 8n);
  assert.equal(fieldView.getBigUint64(60, true), 8n);
  assert.deepEqual(decodeNicConfig(encoded), {
    endpoint: 7n,
    generation: 3n,
    frameBytes: 4096n,
    batchBytes: 65536n,
    packets: 64n,
    rxQueues: 8n,
    txQueues: 8n,
  });

  const minimum = { endpoint: 1n, generation: 1n, frameBytes: 1n, batchBytes: 1n, packets: 1n, rxQueues: 1n, txQueues: 1n };
  assert.deepEqual(decodeNicConfig(encodeNicConfig(minimum)), minimum);
  const maximum = {
    endpoint: 0xffffffffffffffffn,
    generation: 0xffffffffffffffffn,
    frameBytes: 0xffffffffffffffffn,
    batchBytes: 0xffffffffffffffffn,
    packets: 0xffffffffffffffffn,
    rxQueues: 0xffffffffffffffffn,
    txQueues: 0xffffffffffffffffn,
  };
  assert.deepEqual(decodeNicConfig(encodeNicConfig(maximum)), maximum);
  assert.deepEqual(decodeNicConfig(encodeNicConfig(bigConfig)), bigConfig);

  for (const field of ["frameBytes", "batchBytes", "packets", "rxQueues", "txQueues"]) {
    assert.throws(() => encodeNicConfig({ ...baseConfig, [field]: 0n }), NicWireError);
    assert.throws(() => encodeNicConfig({ ...baseConfig, [field]: -1n }), NicWireError);
    assert.throws(() => encodeNicConfig({ ...baseConfig, [field]: 18446744073709551616n }), NicWireError);
    assert.throws(() => encodeNicConfig({ ...baseConfig, [field]: 1.5 }), NicWireError);
  }
  assert.throws(() => encodeNicConfig({ ...baseConfig, endpoint: 0n }), NicWireError);
  assert.throws(() => encodeNicConfig({ ...baseConfig, generation: -1 }), NicWireError);
  assert.throws(() => encodeNicConfig({ ...baseConfig, packets: Number.MAX_SAFE_INTEGER + 1 }), NicWireError);

  const lowercase = encoded.slice();
  lowercase[8] = 0x7a;
  assert.throws(() => decodeNicConfig(lowercase), NicWireError);
  const wrongIdLength = encoded.slice();
  view(wrongIdLength).setBigUint64(0, 5n, true);
  assert.throws(() => decodeNicConfig(wrongIdLength), NicWireError);
  assert.throws(() => decodeNicConfig(encoded.slice(0, encoded.length - 1)), NicWireError);
  const tail = new Uint8Array(encoded.length + 1);
  tail.set(encoded);
  assert.throws(() => decodeNicConfig(tail), NicWireError);
  const zeroField = encoded.slice();
  view(zeroField).setBigUint64(28, 0n, true);
  assert.throws(() => decodeNicConfig(zeroField), NicWireError);
  assert.throws(() => decodeNicConfig(encoded.slice(0, 7)), NicWireError);
  assert.throws(() => decodeNicConfig(encoded.slice(0, 10)), NicWireError);
}

/* 批次：16 MiB+ 单帧与 >=1024 小帧，长度字计入总字节。 */
{
  const bigFrame = new Uint8Array(16 * MiB + 123);
  for (let index = 0; index < bigFrame.length; index += 4096) {
    bigFrame[index] = (index / 4096) & 0xff;
  }
  bigFrame[bigFrame.length - 1] = 0xa5;
  const bigLimits = {
    frameBytes: bigConfig.frameBytes,
    batchBytes: bigConfig.batchBytes,
    packets: bigConfig.packets,
    minFrameBytes: NicFrameHeaderBytes,
  };
  const encodedBig = encodeNicBatch([bigFrame], bigLimits);
  assert.equal(encodedBig.length, 8 + bigFrame.length);
  assert.equal(view(encodedBig).getBigUint64(0, true), BigInt(bigFrame.length));
  const decodedBig = decodeNicBatch(encodedBig, bigLimits);
  assert.equal(decodedBig.length, 1);
  assert.equal(decodedBig[0].length, bigFrame.length);
  assert.equal(sameBytes(decodedBig[0], bigFrame), true);
  assert.throws(() => encodeNicBatch([bigFrame], { ...bigLimits, batchBytes: BigInt(bigFrame.length + 7) }), NicWireError);
  assert.throws(() => encodeNicBatch([bigFrame], { ...bigLimits, frameBytes: BigInt(bigFrame.length - 1) }), NicWireError);
  assert.throws(() => encodeNicBatch([bigFrame], { ...bigLimits, packets: 0n }), NicWireError);
  assert.throws(() => decodeNicBatch(encodedBig, { ...bigLimits, batchBytes: BigInt(encodedBig.length - 1) }), NicWireError);

  const frames = Array.from({ length: 1536 }, (_, index) => makeFrame(index, 14 + (index % 7)));
  const smallLimits = {
    frameBytes: 64n,
    batchBytes: bigConfig.batchBytes,
    packets: 2048n,
    minFrameBytes: NicFrameHeaderBytes,
  };
  const encodedSmall = encodeNicBatch(frames, smallLimits);
  const expectedLength = frames.reduce((sum, frame) => sum + 8 + frame.length, 0);
  assert.equal(encodedSmall.length, expectedLength);
  const decodedSmall = decodeNicBatch(encodedSmall, smallLimits);
  assert.equal(decodedSmall.length, frames.length);
  for (let index = 0; index < frames.length; index += 1) {
    assert.equal(decodedSmall[index].length, frames[index].length);
    assert.equal(sameBytes(decodedSmall[index], frames[index]), true);
  }
  assert.throws(() => decodeNicBatch(encodedSmall, { ...smallLimits, packets: 1024n }), NicWireError);
  assert.equal(decodeNicBatch(encodedSmall, { ...smallLimits, packets: 1536n }).length, 1536);

  const one = encodeNicBatch([frames[0]], smallLimits);
  assert.throws(() => encodeNicBatch([], smallLimits), NicWireError);
  assert.throws(() => encodeNicBatch([new Uint8Array(0)], smallLimits), NicWireError);
  assert.throws(() => encodeNicBatch([new Uint8Array(13)], smallLimits), NicWireError);
  assert.throws(() => decodeNicBatch(new Uint8Array(0), smallLimits), NicWireError);
  assert.throws(() => decodeNicBatch(one.slice(0, one.length - 1), smallLimits), NicWireError);
  const trailing = new Uint8Array(one.length + 3);
  trailing.set(one);
  assert.throws(() => decodeNicBatch(trailing, smallLimits), NicWireError);
  const zeroSize = new Uint8Array(9);
  assert.throws(() => decodeNicBatch(zeroSize, smallLimits), NicWireError);
  const hugeSize = new Uint8Array(16);
  view(hugeSize).setBigUint64(0, 0xffffffffffffffffn, true);
  assert.throws(() => decodeNicBatch(hugeSize, smallLimits), NicWireError);

  const exactFrame = makeFrame(5, 40);
  assert.throws(() => encodeNicBatch([exactFrame], { batchBytes: 47n, frameBytes: 40n }), NicWireError);
  const exact = encodeNicBatch([exactFrame], { batchBytes: 48n, frameBytes: 40n, packets: 1n });
  assert.equal(exact.length, 48);
  assert.equal(decodeNicBatch(exact, { batchBytes: 48n }).length, 1);
}

/* 请求：op=1/2/3/4，有序输入与严格截断检查。 */
{
  assert.equal(NicOpLink, 1);
  assert.equal(NicOpTx, 2);
  assert.equal(NicOpRx, 3);
  assert.equal(NicOpStats, 4);

  const txBatch = encodeNicBatch([makeFrame(1, 14), makeFrame(2, 20)]);
  const linkBytes = encodeNicRequest({ op: NicOpLink });
  assert.equal(linkBytes.length, 8);
  assert.equal(view(linkBytes).getBigUint64(0, true), 1n);
  assert.deepEqual(decodeNicRequest(linkBytes), { op: 1 });

  const statsBytes = encodeNicRequest({ op: NicOpStats });
  assert.equal(statsBytes.length, 8);
  assert.equal(view(statsBytes).getBigUint64(0, true), 4n);
  assert.deepEqual(decodeNicRequest(statsBytes), { op: 4 });

  const txRequest = encodeNicRequest({ op: NicOpTx, batch: txBatch });
  assert.equal(txRequest.length, 16 + txBatch.length);
  assert.equal(view(txRequest).getBigUint64(0, true), 2n);
  assert.equal(view(txRequest).getBigUint64(8, true), BigInt(txBatch.length));
  const txDecoded = decodeNicRequest(txRequest);
  assert.equal(txDecoded.op, 2);
  assert.equal(txDecoded.batch.length, txBatch.length);
  assert.equal(sameBytes(txDecoded.batch, txBatch), true);
  assert.equal(decodeNicBatch(txDecoded.batch).length, 2);

  const rxRequest = encodeNicRequest({ op: NicOpRx, limit: 4096n });
  assert.equal(rxRequest.length, 16);
  assert.equal(view(rxRequest).getBigUint64(0, true), 3n);
  assert.equal(view(rxRequest).getBigUint64(8, true), 4096n);
  assert.deepEqual(decodeNicRequest(rxRequest), { op: 3, limit: 4096n });
  const rxZero = encodeNicRequest({ op: NicOpRx, limit: 0 });
  assert.equal(view(rxZero).getBigUint64(8, true), 0n);
  const rxWaitZero = encodeNicRequest({ op: NicOpRx, limit: 4096n, waitMs: 0 });
  assert.equal(rxWaitZero.length, 16);
  const rxWait = encodeNicRequest({ op: NicOpRx, limit: 4096n, waitMs: 75 });
  assert.equal(rxWait.length, 24);
  assert.equal(view(rxWait).getBigUint64(0, true), 3n);
  assert.equal(view(rxWait).getBigUint64(8, true), 4096n);
  assert.equal(view(rxWait).getBigUint64(16, true), 75n);
  assert.deepEqual(decodeNicRequest(rxWait), { op: 3, limit: 4096n, waitMs: 75n });

  const unknown = new Uint8Array(8);
  view(unknown).setBigUint64(0, 8n, true);
  assert.throws(() => decodeNicRequest(unknown), NicWireError);
  assert.throws(() => decodeNicRequest(new Uint8Array(7)), NicWireError);
  assert.throws(() => decodeNicRequest(new Uint8Array(16)), NicWireError);
  const linkTail = new Uint8Array(9);
  linkTail.set(linkBytes);
  assert.throws(() => decodeNicRequest(linkTail), NicWireError);
  const statsTail = new Uint8Array(16);
  statsTail.set(statsBytes);
  assert.throws(() => decodeNicRequest(statsTail), NicWireError);
  assert.throws(() => decodeNicRequest(rxRequest.slice(0, 8)), NicWireError);
  const rxTail = new Uint8Array(20);
  rxTail.set(rxRequest);
  assert.throws(() => decodeNicRequest(rxTail), NicWireError);
  const rxExtra = new Uint8Array(32);
  rxExtra.set(rxWait);
  assert.throws(() => decodeNicRequest(rxExtra), NicWireError);
  const txBadLength = txRequest.slice();
  view(txBadLength).setBigUint64(8, BigInt(txBatch.length + 1), true);
  assert.throws(() => decodeNicRequest(txBadLength), NicWireError);
  assert.throws(() => decodeNicRequest(txRequest.slice(0, txRequest.length - 1)), NicWireError);
  const txEmpty = new Uint8Array(16);
  view(txEmpty).setBigUint64(0, 2n, true);
  assert.throws(() => decodeNicRequest(txEmpty), NicWireError);
  const txMalformed = new Uint8Array(17);
  view(txMalformed).setBigUint64(0, 2n, true);
  view(txMalformed).setBigUint64(8, 1n, true);
  assert.throws(() => decodeNicRequest(txMalformed), NicWireError);
  assert.throws(() => encodeNicRequest({ op: NicOpTx, batch: new Uint8Array(0) }), NicWireError);
  assert.throws(() => encodeNicRequest({ op: NicOpTx, batch: new Uint8Array(8) }), NicWireError);
  assert.throws(() => encodeNicRequest({ op: NicOpRx, limit: -1n }), NicWireError);
  assert.throws(() => encodeNicRequest({ op: NicOpRx, limit: 18446744073709551616n }), NicWireError);
  assert.throws(() => encodeNicRequest({ op: NicOpRx, limit: 1n, waitMs: -1n }), NicWireError);
  assert.throws(() => encodeNicRequest({ op: NicOpRx, limit: 1n, waitMs: 18446744073709551616n }), NicWireError);
}

/* 结果与答复：status 字、OK 结果布局、失败无正文。 */
{
  const link = { up: true, mtu: 2034n, mac: 0x020000000001n, internal: false };
  const linkResult = encodeNicLinkResult(link);
  assert.equal(linkResult.length, 32);
  assert.equal(view(linkResult).getBigUint64(16, true), 0x020000000001n);
  assert.deepEqual(decodeNicLinkResult(linkResult), link);
  const linkReply = encodeNicLinkReply(link);
  assert.equal(linkReply.length, 40);
  assert.equal(view(linkReply).getBigUint64(0, true), 0n);
  assert.deepEqual(decodeNicLinkReply(linkReply), { status: 0, link });
  assert.deepEqual(
    decodeNicLinkResult(encodeNicLinkResult({ up: false, mtu: 0n, mac: 0n, internal: true })),
    { up: false, mtu: 0n, mac: 0n, internal: true },
  );
  assert.throws(() => encodeNicLinkResult({ ...link, mac: 1n << 48n }), NicWireError);
  assert.throws(() => encodeNicLinkResult({ ...link, up: 2 }), NicWireError);
  const badUp = linkResult.slice();
  view(badUp).setBigUint64(0, 2n, true);
  assert.throws(() => decodeNicLinkResult(badUp), NicWireError);
  const badMac = linkResult.slice();
  view(badMac).setBigUint64(16, 1n << 48n, true);
  assert.throws(() => decodeNicLinkResult(badMac), NicWireError);
  assert.throws(() => decodeNicLinkResult(linkResult.slice(0, 31)), NicWireError);
  assert.throws(() => decodeNicLinkReply(new Uint8Array(8 + 4)), NicWireError);

  const txReply = encodeNicTxReply(3n);
  assert.equal(txReply.length, 16);
  assert.deepEqual(decodeNicTxReply(txReply), { status: 0, sent: 3n });
  assert.deepEqual(decodeNicTxResult(encodeNicTxResult(0)), 0n);

  const rxBatch = encodeNicBatch([makeFrame(9, 18), makeFrame(10, 22)]);
  const rxResult = encodeNicRxResult(rxBatch);
  assert.equal(rxResult.length, 8 + rxBatch.length);
  assert.equal(view(rxResult).getBigUint64(0, true), BigInt(rxBatch.length));
  const rxDecoded = decodeNicRxResult(rxResult);
  assert.equal(sameBytes(rxDecoded.batch, rxBatch), true);
  assert.equal(rxDecoded.frames.length, 2);
  assert.equal(frameTag(rxDecoded.frames[0]), 9);
  const rxReply = encodeNicRxReply(rxBatch);
  assert.equal(rxReply.length, 8 + rxResult.length);
  assert.equal(view(rxReply).getBigUint64(0, true), 0n);
  const rxReplyDecoded = decodeNicRxReply(rxReply);
  assert.equal(rxReplyDecoded.status, 0);
  assert.equal(rxReplyDecoded.frames.length, 2);
  assert.equal(frameTag(rxReplyDecoded.frames[1]), 10);
  assert.throws(() => encodeNicRxReply(new Uint8Array(0)), NicWireError);
  assert.throws(() => decodeNicRxResult(new Uint8Array(8)), NicWireError);
  const rxTail = new Uint8Array(rxResult.length + 1);
  rxTail.set(rxResult);
  assert.throws(() => decodeNicRxResult(rxTail), NicWireError);

  const stats = { txFrames: 12n, rxFrames: 10n, dropped: 2n, backlog: 3n };
  const statsReply = encodeNicStatsReply(stats);
  assert.equal(statsReply.length, 40);
  assert.deepEqual(decodeNicStatsResult(encodeNicStatsResult(stats)), stats);
  assert.deepEqual(decodeNicStatsReply(statsReply), { status: 0, stats });

  for (const status of [NicWireStatus.Invalid, NicWireStatus.Again, NicWireStatus.Small, NicWireStatus.Lost]) {
    const failed = encodeNicErrorReply(status);
    assert.equal(failed.length, 8);
    assert.equal(view(failed).getBigUint64(0, true), BigInt(status));
    assert.deepEqual(decodeNicLinkReply(failed), { status, link: null });
    assert.deepEqual(decodeNicTxReply(failed), { status, sent: null });
    assert.deepEqual(decodeNicRxReply(failed), { status, batch: null, frames: null });
    assert.deepEqual(decodeNicStatsReply(failed), { status, stats: null });
    const withBody = new Uint8Array(9);
    withBody.set(failed);
    assert.throws(() => decodeNicTxReply(withBody), NicWireError);
  }
  assert.throws(() => encodeNicErrorReply(0), NicWireError);
  const unknownStatus = new Uint8Array(8);
  view(unknownStatus).setBigUint64(0, 99n, true);
  assert.throws(() => decodeNicLinkReply(unknownStatus), NicWireError);
  assert.throws(() => decodeNicLinkReply(new Uint8Array(7)), NicWireError);
}

/* 链路：up/mtu/mac/internal、外链 14 B 与内链 1 B、MTU 扣头关系。 */
{
  const core = new NicReferenceCore(
    { ...baseConfig, frameBytes: 2048n },
    { mac: 0x020000000001n, mtu: 1500n, internal: false, queueDepth: 4 },
  );
  assert.deepEqual(core.link(), { up: true, mtu: 1500n, mac: 0x020000000001n, internal: false });
  assert.equal(nicMaxMtu(core.config, false), 2048n - 14n);
  assert.equal(nicMaxMtu(core.config, true), 2048n);
  core.configureLink({ mtu: 2034n });
  assert.equal(core.link().mtu, 2034n);
  assert.throws(() => core.configureLink({ mtu: 2035n }), NicWireError);
  assert.equal(core.link().mtu, 2034n);
  assert.throws(() => core.configureLink({ mac: 1n << 48n }), NicWireError);
  assert.equal(core.link().mac, 0x020000000001n);

  assert.equal(core.tx(1, [makeFrame(1, 13)]).status, NicWireStatus.Invalid);
  assert.equal(core.receive(1, makeFrame(1, 13)), NicWireStatus.Invalid);
  assert.equal(core.tx(1, [makeFrame(1, 14)]).status, NicWireStatus.Ok);
  core.drainTx(1);
  assert.equal(core.receive(1, makeFrame(2, 14)), NicWireStatus.Ok);
  assert.equal(core.rx(1, 100n).status, NicWireStatus.Ok);

  core.configureLink({ internal: true, mtu: 2048n });
  assert.deepEqual(core.link(), { up: true, mtu: 2048n, mac: 0x020000000001n, internal: true });
  assert.equal(core.tx(1, [new Uint8Array([7])]).status, NicWireStatus.Ok);
  core.drainTx(1);
  assert.equal(core.receive(1, new Uint8Array([8])), NicWireStatus.Ok);
  const tiny = core.rx(1, 9n);
  assert.equal(tiny.status, NicWireStatus.Ok);
  assert.equal(tiny.frames[0].length, 1);
  assert.equal(tiny.frames[0][0], 8);
  assert.equal(tiny.batch.length, 9);
  assert.throws(() => core.configureLink({ internal: false }), NicWireError);
  assert.equal(core.link().internal, true);
  assert.equal(core.link().mtu, 2048n);
  core.configureLink({ internal: false, mtu: 1500n });
  assert.deepEqual(core.link(), { up: true, mtu: 1500n, mac: 0x020000000001n, internal: false });

  assert.equal(core.tx(0, [makeFrame(1)]).status, NicWireStatus.Invalid);
  assert.equal(core.tx(9, [makeFrame(1)]).status, NicWireStatus.Invalid);
  assert.equal(core.rx(0, 1000n).status, NicWireStatus.Invalid);
  assert.equal(core.tx(1, [makeFrame(1, 2049)]).status, NicWireStatus.Invalid);
}

/* TX 队列：队满原子 AGAIN、只报告的已接收前缀、全批预检、每队列有序。 */
{
  const core = new NicReferenceCore(baseConfig, { queueDepth: 3 });
  assert.deepEqual(core.tx(1, [makeFrame(1), makeFrame(2), makeFrame(3)]), { status: NicWireStatus.Ok, sent: 3n });
  assert.deepEqual(core.tx(1, [makeFrame(4)]), { status: NicWireStatus.Again, sent: 0n });
  assert.equal(core.stats().txFrames, 3n);
  assert.deepEqual(core.tx(2, [makeFrame(20), makeFrame(21)]), { status: NicWireStatus.Ok, sent: 2n });
  assert.deepEqual(core.stats().txFrames, 5n);
  assert.deepEqual(core.drainTx(1).map(frameTag), [1, 2, 3]);
  assert.deepEqual(core.drainTx(2).map(frameTag), [20, 21]);

  const partial = new NicReferenceCore(baseConfig, { queueDepth: 4 });
  assert.deepEqual(partial.tx(1, [makeFrame(1), makeFrame(2), makeFrame(3)]), { status: NicWireStatus.Ok, sent: 3n });
  assert.deepEqual(partial.tx(1, [makeFrame(4), makeFrame(5), makeFrame(6)]), { status: NicWireStatus.Ok, sent: 1n });
  assert.equal(partial.stats().txFrames, 4n);
  assert.deepEqual(partial.drainTx(1).map(frameTag), [1, 2, 3, 4]);
  assert.deepEqual(partial.tx(1, [makeFrame(5), makeFrame(6)]), { status: NicWireStatus.Ok, sent: 2n });

  const precheck = new NicReferenceCore(baseConfig, { queueDepth: 4 });
  const before = precheck.stats();
  assert.deepEqual(precheck.tx(1, [makeFrame(1), makeFrame(2, 13), makeFrame(3)]), { status: NicWireStatus.Invalid, sent: 0n });
  assert.deepEqual(precheck.stats(), before);
  assert.deepEqual(precheck.drainTx(1), []);
  const limited = new NicReferenceCore({ ...baseConfig, packets: 2n }, { queueDepth: 4 });
  assert.deepEqual(limited.tx(1, [makeFrame(1), makeFrame(2), makeFrame(3)]), { status: NicWireStatus.Invalid, sent: 0n });
  assert.deepEqual(limited.tx(1, [makeFrame(1), makeFrame(2)]), { status: NicWireStatus.Ok, sent: 2n });

  const depthCore = new NicReferenceCore(baseConfig, { queueDepth: 4 });
  assert.deepEqual(depthCore.tx(1, [makeFrame(1), makeFrame(2), makeFrame(3), makeFrame(4), makeFrame(5), makeFrame(6)]), {
    status: NicWireStatus.Ok,
    sent: 4n,
  });
  assert.equal(depthCore.stats().txFrames, 4n);
  assert.deepEqual(depthCore.drainTx(1).map(frameTag), [1, 2, 3, 4]);
  assert.deepEqual(depthCore.tx(1, [makeFrame(5), makeFrame(6)]), { status: NicWireStatus.Ok, sent: 2n });

  const multi = new NicReferenceCore(baseConfig, { queueDepth: 4 });
  assert.deepEqual(multi.tx(8, [makeFrame(80), makeFrame(81)]), { status: NicWireStatus.Ok, sent: 2n });
  assert.deepEqual(multi.tx(1, [makeFrame(10)]), { status: NicWireStatus.Ok, sent: 1n });
  assert.deepEqual(multi.tx(1, [makeFrame(11), makeFrame(12), makeFrame(13)]), { status: NicWireStatus.Ok, sent: 3n });
  assert.deepEqual(multi.drainTx(8).map(frameTag), [80, 81]);
  assert.deepEqual(multi.drainTx(1).map(frameTag), [10, 11, 12, 13]);
}

/* RX 队列：limit 不足 SMALL 保留队头、逐队列顺序、packets 上限、过载丢帧计数。 */
{
  const core = new NicReferenceCore(baseConfig, { queueDepth: 4 });
  const f1 = makeFrame(1, 40);
  const f2 = makeFrame(2, 30);
  const f3 = makeFrame(3, 20);
  assert.equal(core.receive(1, f1), NicWireStatus.Ok);
  assert.equal(core.receive(1, f2), NicWireStatus.Ok);
  assert.equal(core.receive(1, f3), NicWireStatus.Ok);
  assert.equal(core.receive(8, makeFrame(8, 16)), NicWireStatus.Ok);
  assert.deepEqual(core.stats(), { txFrames: 0n, rxFrames: 0n, dropped: 0n, backlog: 4n });

  let result = core.rx(1, 47n);
  assert.equal(result.status, NicWireStatus.Small);
  assert.equal(result.needed, 48n);
  assert.equal(result.frames.length, 0);
  assert.equal(result.batch.length, 0);
  assert.deepEqual(core.stats(), { txFrames: 0n, rxFrames: 0n, dropped: 0n, backlog: 4n });

  result = core.rx(1, 48n);
  assert.equal(result.status, NicWireStatus.Ok);
  assert.equal(result.needed, 0n);
  assert.deepEqual(result.frames.map(frameTag), [1]);
  assert.equal(sameBytes(result.batch, encodeNicBatch([f1])), true);
  assert.deepEqual(core.stats(), { txFrames: 0n, rxFrames: 1n, dropped: 0n, backlog: 3n });

  result = core.rx(1, 37n);
  assert.equal(result.status, NicWireStatus.Small);
  assert.equal(result.needed, 38n);
  assert.equal(core.stats().backlog, 3n);
  result = core.rx(1, 38n);
  assert.equal(result.status, NicWireStatus.Ok);
  assert.deepEqual(result.frames.map(frameTag), [2]);
  result = core.rx(1, 1000n);
  assert.equal(result.status, NicWireStatus.Ok);
  assert.deepEqual(result.frames.map(frameTag), [3]);
  assert.equal(core.rx(1, 1000n).status, NicWireStatus.Again);

  const isolated = core.rx(8, 1000n);
  assert.equal(isolated.status, NicWireStatus.Ok);
  assert.deepEqual(isolated.frames.map(frameTag), [8]);
  assert.deepEqual(core.stats(), { txFrames: 0n, rxFrames: 4n, dropped: 0n, backlog: 0n });

  const capped = new NicReferenceCore({ ...baseConfig, packets: 1n }, { queueDepth: 4 });
  assert.equal(capped.receive(1, f2), NicWireStatus.Ok);
  assert.equal(capped.receive(1, f3), NicWireStatus.Ok);
  result = capped.rx(1, 1000n);
  assert.deepEqual(result.frames.map(frameTag), [2]);
  assert.equal(capped.stats().backlog, 1n);
  result = capped.rx(1, 1000n);
  assert.deepEqual(result.frames.map(frameTag), [3]);

  const overflow = new NicReferenceCore(baseConfig, { queueDepth: 2 });
  assert.equal(overflow.receive(1, f1), NicWireStatus.Ok);
  assert.equal(overflow.receive(1, f2), NicWireStatus.Ok);
  assert.equal(overflow.receive(1, f3), NicWireStatus.Again);
  assert.deepEqual(overflow.stats(), { txFrames: 0n, rxFrames: 0n, dropped: 1n, backlog: 2n });
  result = overflow.rx(1, 1000n);
  assert.deepEqual(result.frames.map(frameTag), [1, 2]);
  assert.deepEqual(overflow.stats(), { txFrames: 0n, rxFrames: 2n, dropped: 1n, backlog: 0n });
}

/* 等待事件与断链：waitRx 唤醒、SMALL 保留、LOST 与重新上线。 */
{
  const core = new NicReferenceCore(baseConfig, { queueDepth: 4, mac: 0x020000000001n });
  const waiting = core.waitRx(1, 1000n);
  let settled = false;
  void waiting.then(() => {
    settled = true;
  });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(core.receive(1, makeFrame(1, 20)), NicWireStatus.Ok);
  const got = await waiting;
  assert.equal(got.status, NicWireStatus.Ok);
  assert.deepEqual(got.frames.map(frameTag), [1]);
  assert.equal(core.stats().rxFrames, 1n);

  const smallWait = core.waitRx(1, 10n);
  assert.equal(core.receive(1, makeFrame(2, 20)), NicWireStatus.Ok);
  const smallGot = await smallWait;
  assert.equal(smallGot.status, NicWireStatus.Small);
  assert.equal(smallGot.needed, 28n);
  assert.equal(core.stats().backlog, 1n);
  assert.deepEqual(core.rx(1, 1000n).frames.map(frameTag), [2]);

  assert.equal(core.tx(1, [makeFrame(3), makeFrame(4)]).status, NicWireStatus.Ok);
  assert.equal(core.receive(2, makeFrame(5)), NicWireStatus.Ok);
  const before = core.stats();
  const lostWait = core.waitRx(3, 1000n);
  core.disconnect();
  const lost = await lostWait;
  assert.equal(lost.status, NicWireStatus.Lost);
  assert.equal(lost.frames.length, 0);
  assert.equal(lost.batch.length, 0);
  assert.deepEqual(core.link(), {
    up: false,
    mtu: baseConfig.frameBytes - 14n,
    mac: 0x020000000001n,
    internal: false,
  });
  assert.deepEqual(core.stats(), {
    txFrames: before.txFrames,
    rxFrames: before.rxFrames,
    dropped: before.dropped + 3n,
    backlog: 0n,
  });
  assert.deepEqual(core.tx(1, [makeFrame(6)]), { status: NicWireStatus.Lost, sent: 0n });
  assert.equal(core.rx(2, 1000n).status, NicWireStatus.Lost);
  assert.equal(core.receive(2, makeFrame(6)), NicWireStatus.Lost);
  assert.equal((await core.waitRx(1, 1000n)).status, NicWireStatus.Lost);

  core.connect();
  assert.equal(core.link().up, true);
  assert.equal(core.rx(2, 1000n).status, NicWireStatus.Again);
  assert.deepEqual(core.tx(1, [makeFrame(7)]), { status: NicWireStatus.Ok, sent: 1n });
  assert.deepEqual(core.drainTx(1).map(frameTag), [7]);
  assert.equal(core.stats().txFrames, before.txFrames + 1n);

  const downWait = core.waitRx(4, 1000n);
  core.configureLink({ up: false });
  assert.equal((await downWait).status, NicWireStatus.Lost);
  assert.equal(core.link().up, false);
  core.configureLink({ up: true });
  assert.equal(core.link().up, true);

  const timeoutStart = Date.now();
  const timed = await core.waitRx(1, 1000n, 30);
  assert.equal(timed.status, NicWireStatus.Again);
  assert.equal(timed.frames.length, 0);
  assert.ok(Date.now() - timeoutStart >= 20, "waitRx timeout too early");
  const late = core.waitRx(1, 1000n, 1000);
  assert.equal(core.receive(1, makeFrame(8, 20)), NicWireStatus.Ok);
  const lateGot = await late;
  assert.equal(lateGot.status, NicWireStatus.Ok);
  assert.deepEqual(lateGot.frames.map(frameTag), [8]);
  assert.equal((await core.waitRx(1, 1000n, 0)).status, NicWireStatus.Again);
  assert.equal((await core.waitRx(1, 1000n, -1)).status, NicWireStatus.Invalid);
}

/* 高于验收下限的配置：不把 1 MiB / 16 MiB / 1024 / 8 队列当作封顶常数。 */
{
  assert.ok(bigConfig.frameBytes > BigInt(MiB));
  assert.ok(bigConfig.batchBytes > BigInt(16 * MiB));
  assert.ok(bigConfig.packets > 1024n);
  assert.ok(bigConfig.rxQueues > 8n);
  assert.ok(bigConfig.txQueues > 8n);
  const encoded = encodeNicConfig(bigConfig);
  assert.equal(encoded.length, NicConfigBytes);
  assert.deepEqual(decodeNicConfig(encoded), bigConfig);

  const core = new NicReferenceCore(bigConfig, { mac: 0x02abcdef0001n, internal: false });
  assert.equal(core.link().mtu, nicMaxMtu(core.config, false));
  assert.equal(core.link().mtu, bigConfig.frameBytes - 14n);
  assert.ok(core.link().mtu > BigInt(MiB));
  core.configureLink({ mtu: bigConfig.frameBytes - 14n });
  assert.equal(core.link().mtu, bigConfig.frameBytes - 14n);

  assert.equal(core.tx(10, [makeFrame(1, 14)]).status, NicWireStatus.Ok);
  assert.equal(core.drainTx(10).length, 1);
  assert.equal(core.tx(11, [makeFrame(1, 14)]).status, NicWireStatus.Invalid);
  assert.equal(core.receive(12, makeFrame(2, 14)), NicWireStatus.Ok);
  assert.equal(core.receive(13, makeFrame(3, 14)), NicWireStatus.Invalid);
  assert.equal(core.rx(12, 100n).status, NicWireStatus.Ok);

  const twoMiB = new Uint8Array(2 * MiB);
  twoMiB[0] = 0x42;
  twoMiB[twoMiB.length - 1] = 0x24;
  assert.deepEqual(core.tx(10, [twoMiB]), { status: NicWireStatus.Ok, sent: 1n });
  const drained = core.drainTx(10);
  assert.equal(drained.length, 1);
  assert.equal(drained[0].length, 2 * MiB);
  assert.equal(drained[0][0], 0x42);
  assert.equal(drained[0][twoMiB.length - 1], 0x24);

  const bigFrame = new Uint8Array(16 * MiB + 123);
  bigFrame[0] = 0x5a;
  bigFrame[bigFrame.length - 1] = 0xa5;
  assert.equal(core.receive(12, bigFrame), NicWireStatus.Ok);
  const rxBig = core.rx(12, bigConfig.batchBytes);
  assert.equal(rxBig.status, NicWireStatus.Ok);
  assert.equal(rxBig.frames.length, 1);
  assert.equal(rxBig.frames[0].length, bigFrame.length);
  assert.equal(sameBytes(rxBig.frames[0], bigFrame), true);
  assert.equal(rxBig.batch.length, 8 + bigFrame.length);
  const rxLimits = {
    frameBytes: bigConfig.frameBytes,
    batchBytes: bigConfig.batchBytes,
    packets: bigConfig.packets,
    minFrameBytes: NicFrameHeaderBytes,
  };
  const reply = encodeNicRxReply(rxBig.batch, rxLimits);
  const decodedReply = decodeNicRxReply(reply, rxLimits);
  assert.equal(decodedReply.status, NicWireStatus.Ok);
  assert.equal(decodedReply.frames.length, 1);
  assert.equal(sameBytes(decodedReply.frames[0], bigFrame), true);

  const stats = core.stats();
  assert.deepEqual(stats, { txFrames: 2n, rxFrames: 2n, dropped: 0n, backlog: 0n });
  assert.deepEqual(decodeNicStatsReply(encodeNicStatsReply(stats)), { status: 0, stats });
  assert.deepEqual(decodeNicConfig(encodeNicConfig(core.config)), core.config);
}

/* 队列操作 5/6/7：显式队列号、可选等待尾部、严格长度和逐队列统计。 */
{
  assert.equal(NicOpTxQueue, 5);
  assert.equal(NicOpRxQueue, 6);
  assert.equal(NicOpStatsQueue, 7);
  const txBatch = encodeNicBatch([makeFrame(1, 14), makeFrame(2, 20)]);
  const txQueue = encodeNicRequest({ op: NicOpTxQueue, queue: 5n, batch: txBatch });
  assert.equal(txQueue.length, 24 + txBatch.length);
  assert.equal(view(txQueue).getBigUint64(0, true), 5n);
  assert.equal(view(txQueue).getBigUint64(8, true), 5n);
  assert.equal(view(txQueue).getBigUint64(16, true), BigInt(txBatch.length));
  const txQueueDecoded = decodeNicRequest(txQueue);
  assert.equal(txQueueDecoded.op, 5);
  assert.equal(txQueueDecoded.queue, 5n);
  assert.equal(sameBytes(txQueueDecoded.batch, txBatch), true);
  assert.throws(() => encodeNicRequest({ op: NicOpTxQueue, queue: 0n, batch: txBatch }), NicWireError);
  assert.throws(() => encodeNicRequest({ op: NicOpTxQueue, queue: 1n, batch: new Uint8Array(0) }), NicWireError);
  assert.throws(() => decodeNicRequest(txQueue.slice(0, txQueue.length - 1)), NicWireError);
  const txQueueTail = new Uint8Array(txQueue.length + 1);
  txQueueTail.set(txQueue);
  assert.throws(() => decodeNicRequest(txQueueTail), NicWireError);
  const txQueueZero = txQueue.slice();
  view(txQueueZero).setBigUint64(8, 0n, true);
  assert.throws(() => decodeNicRequest(txQueueZero), NicWireError);

  const rxQueue = encodeNicRequest({ op: NicOpRxQueue, queue: 3n, limit: 4096n });
  assert.equal(rxQueue.length, 24);
  assert.equal(view(rxQueue).getBigUint64(0, true), 6n);
  assert.equal(view(rxQueue).getBigUint64(8, true), 3n);
  assert.equal(view(rxQueue).getBigUint64(16, true), 4096n);
  assert.deepEqual(decodeNicRequest(rxQueue), { op: 6, queue: 3n, limit: 4096n });
  const rxQueueCompact = encodeNicRequest({ op: NicOpRxQueue, queue: 3n, limit: 4096n, waitMs: 0 });
  assert.equal(rxQueueCompact.length, 24);
  const rxQueueWait = encodeNicRequest({ op: NicOpRxQueue, queue: 3n, limit: 4096n, waitMs: 75 });
  assert.equal(rxQueueWait.length, 32);
  assert.equal(view(rxQueueWait).getBigUint64(24, true), 75n);
  assert.deepEqual(decodeNicRequest(rxQueueWait), { op: 6, queue: 3n, limit: 4096n, waitMs: 75n });
  assert.throws(() => encodeNicRequest({ op: NicOpRxQueue, queue: 0n, limit: 4096n }), NicWireError);
  assert.throws(() => decodeNicRequest(rxQueueWait.slice(0, 28)), NicWireError);
  const rxQueueTail = new Uint8Array(rxQueueWait.length + 5);
  rxQueueTail.set(rxQueueWait);
  assert.throws(() => decodeNicRequest(rxQueueTail), NicWireError);

  const statsQueue = encodeNicRequest({ op: NicOpStatsQueue, queue: 7n });
  assert.equal(statsQueue.length, 16);
  assert.equal(view(statsQueue).getBigUint64(0, true), 7n);
  assert.equal(view(statsQueue).getBigUint64(8, true), 7n);
  assert.deepEqual(decodeNicRequest(statsQueue), { op: 7, queue: 7n });
  assert.throws(() => encodeNicRequest({ op: NicOpStatsQueue, queue: 0n }), NicWireError);
  assert.throws(() => decodeNicRequest(statsQueue.slice(0, 15)), NicWireError);
  const statsQueueTail = new Uint8Array(24);
  statsQueueTail.set(statsQueue);
  assert.throws(() => decodeNicRequest(statsQueueTail), NicWireError);

  const core = new NicReferenceCore(baseConfig, { queueDepth: 3, mac: 0x020000000001n });
  assert.deepEqual(core.tx(2, [makeFrame(20), makeFrame(21)]), { status: NicWireStatus.Ok, sent: 2n });
  assert.deepEqual(core.tx(5, [makeFrame(50)]), { status: NicWireStatus.Ok, sent: 1n });
  assert.deepEqual(core.statsQueue(2), { txFrames: 2n, rxFrames: 0n, dropped: 0n, backlog: 0n });
  assert.deepEqual(core.statsQueue(5), { txFrames: 1n, rxFrames: 0n, dropped: 0n, backlog: 0n });
  assert.equal(core.receive(2, makeFrame(30)), NicWireStatus.Ok);
  assert.equal(core.receive(2, makeFrame(31)), NicWireStatus.Ok);
  assert.equal(core.receive(2, makeFrame(32)), NicWireStatus.Ok);
  assert.equal(core.receive(2, makeFrame(33)), NicWireStatus.Again);
  assert.deepEqual(core.statsQueue(2), { txFrames: 2n, rxFrames: 0n, dropped: 1n, backlog: 3n });
  const q2 = core.rx(2, 1000n);
  assert.equal(q2.status, NicWireStatus.Ok);
  assert.deepEqual(q2.frames.map(frameTag), [30, 31, 32]);
  assert.deepEqual(core.statsQueue(2), { txFrames: 2n, rxFrames: 3n, dropped: 1n, backlog: 0n });
  assert.equal(core.statsQueue(5).rxFrames, 0n);
  assert.throws(() => core.statsQueue(9), NicWireError);
}

console.log("nic-wire: ZNC2 config/batch/operations/queues ok (16MiB+, 1536 frames, above-floor config)");
