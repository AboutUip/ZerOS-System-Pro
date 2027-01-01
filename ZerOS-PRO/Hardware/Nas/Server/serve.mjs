/**
 * 独立的 NAS 进程。
 * 单独启动时使用构建入口相同的 ZEROS_GUEST_ROOT 或默认客根。
 * 客路径 `/` 就是那个目录。
 *
 * 启动：node ZerOS-PRO/Hardware/Nas/Server/serve.mjs
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCliMain } from "../../../../Toolchain/Build/CliMain.mjs";
import { paths } from "../../../../Toolchain/Build/Plan.mjs";
import { retainFileWorker } from "./nas-host-persistence.mjs";

import {
  NasFrameError,
  NasFrameKindCarry,
  NasFrameKindControl,
  NasFrameKindOffer,
  NasFrameKindQueue,
  NasFrameMagic,
  NasFramePayloadCeil,
  NasFrameTransferCeil,
  NasFrameVersion,
  NasHandleMax,
  NasStatusBadArgument,
  NasStatusDenied,
  NasStatusResource,
  NasStatusBadHandle,
  NasStatusBadName,
  NasStatusIo,
  NasStatusIsDirectory,
  NasStatusLost,
  NasStatusNotFound,
  NasStatusNotDirectory,
  NasStatusNotEmpty,
  NasStatusNoData,
  NasStatusUnsupported,
  NasStatusTimeout,
  NasStatusOk,
  NasStatusTooLong,
  NasStatusExists,
  NasVerbWire,
  decodeCarryPayload,
  decodeControlPayload,
  decodeFrame,
  decodeOfferPayload,
  encodeFrame,
  encodeNasWireReply,
  encodeOfferReply,
  parseOfferRequest,
  parseNasWireRequest,
  takeNasWirePath,
} from "./nas-frame.mjs";
import { createStore } from "./nas-fs.mjs";
import {
  Zxd2Depth,
  Zxd2StatusAgain,
  Zxd2StatusBusy,
  Zxd2StatusCancelled,
  Zxd2StatusInvalid,
  Zxd2StatusNotFound,
  Zxd2StatusOk,
  Zxd2StatusSmall,
  Zxd2StatusTimeout,
  Zxd2StatusUnsupported,
  createZxd2Flow,
} from "./nas-flow.mjs";
import {
  Zxd2ControlQueue,
  Zxd2OpBarrier,
  Zxd2OpCancel,
  Zxd2OpPoll,
  Zxd2OpWait,
  Zxd2WireError,
  decodeRemoteSubmit,
  encodeCq,
  encodeRemoteCompletion,
  monotonicNanoseconds,
} from "../../Motherboard/Slot/Expansion/zxd2-wire.mjs";
import { seedDebug, seedDisplay, seedZxd2FixtureIfDiagnostic } from "./provision.mjs";

const Host = "127.0.0.1";
const Port = 8765;
/** 单帧上限（搬运上界加帧头）。超过就关掉，避免按声明长度分配。 */
const FrameMax = 805306368;
const AcceptGuid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function acceptKey(key) {
  return crypto.createHash("sha1").update(key + AcceptGuid).digest("base64");
}

function webSocketHeader(opcode, length) {
  if (length < 126) {
    const header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = length;
    return header;
  }
  if (length < 65536) {
    const header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return header;
  }
  const header = Buffer.allocUnsafe(10);
  header[0] = 0x80 | opcode;
  header[1] = 127;
  header.writeUInt32BE(0, 2);
  header.writeUInt32BE(length, 6);
  return header;
}

const SocketWriteChunk = 1024 * 1024;
const socketWriteChains = new WeakMap();

/** 每条连接只有一个线上写者，控制答复不能在异步大帧中间插入另一帧。 */
function enqueueSocketWrite(socket, write) {
  const previous = socketWriteChains.get(socket) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(write);
  socketWriteChains.set(socket, current);
  return current.finally(() => {
    if (socketWriteChains.get(socket) === current) {
      socketWriteChains.delete(socket);
    }
  });
}

/** write 回调才表示这块已交给内核；逐块等待可同时限制写缓冲和临时视图数量。 */
function writeSocketPart(socket, part) {
  return (async () => {
    for (let offset = 0; offset < part.length; offset += SocketWriteChunk) {
      const chunk = part.subarray(offset, Math.min(offset + SocketWriteChunk, part.length));
      await new Promise((resolve, reject) => {
        try {
          socket.write(chunk, (error) => {
            if (error) reject(error);
            else resolve();
          });
        } catch (error) {
          reject(error);
        }
      });
    }
  })();
}

function sendFrame(socket, opcode, payload, onWritten = null) {
  const header = webSocketHeader(opcode, payload.length);
  return enqueueSocketWrite(socket, async () => {
    try {
      await writeSocketPart(socket, header);
      await writeSocketPart(socket, payload);
    } finally {
      if (onWritten !== null) onWritten();
    }
  });
}

function sendBinaryParts(socket, kind, tag, parts, onFlushed = null) {
  let payloadLength = 0;
  for (const part of parts) {
    payloadLength += part.length;
  }
  if (payloadLength > NasFramePayloadCeil) {
    if (onFlushed !== null) onFlushed();
    return Promise.reject(new NasFrameError(NasStatusTooLong, "答复载荷超出上界", tag, kind));
  }
  const nasHeader = Buffer.allocUnsafe(24);
  nasHeader.writeUInt32LE(NasFrameMagic, 0);
  nasHeader[4] = NasFrameVersion;
  nasHeader[5] = kind;
  nasHeader.writeUInt16LE(0, 6);
  nasHeader.writeBigUInt64LE(tag, 8);
  nasHeader.writeBigUInt64LE(BigInt(payloadLength), 16);
  const wsHeader = webSocketHeader(0x2, 24 + payloadLength);
  return enqueueSocketWrite(socket, async () => {
    try {
      /* CQ 与正文保持独立视图；大读不再 Buffer.concat 出第二份 512 MiB。 */
      await writeSocketPart(socket, wsHeader);
      await writeSocketPart(socket, nasHeader);
      for (const part of parts) {
        await writeSocketPart(socket, part);
      }
    } finally {
      if (onFlushed !== null) onFlushed();
    }
  });
}

function sendBinary(socket, kind, tag, payload) {
  return sendBinaryParts(socket, kind, tag, [payload]);
}

/** 坏帧回一帧状态，连接留着，后面的请求还能用。 */
async function replyFrameError(socket, error) {
  const known = error instanceof NasFrameError;
  const status = known ? error.status : NasStatusBadArgument;
  const tag = known ? error.tag : 0n;
  const kind = known ? error.kind : NasFrameKindOffer;
  try {
    await sendBinary(socket, kind, tag, Buffer.from([status]));
  } catch {
    socket.destroy();
  }
}

/**
 * 一次 OFFER。请求向量的解析与 NasRuntime.ts 的 offerCall 对齐。
 * 写入用 dataBytes，读和列目录也用 dataBytes，不经过 Base64。
 */
async function serveOffer(store, payload) {
  const offer = decodeOfferPayload(payload);
  if (offer.request[0] === NasVerbWire) {
    if (offer.request.length < 8 || offer.request.subarray(2, 8).some((byte) => byte !== 0)) {
      return Buffer.from([NasStatusBadArgument]);
    }
    const op = offer.request[1];
    if (op === 29 && !store.privateAuthorized) return Buffer.from([NasStatusDenied]);
    const parsed = parseNasWireRequest(op, offer.request.subarray(8), offer.replyMax);
    if (parsed.status !== NasStatusOk) return Buffer.from([parsed.status]);
    const stored = await store.call(parsed.request);
    if (stored.status !== NasStatusOk) return Buffer.from([stored.status]);
    const body = encodeNasWireReply(op, stored);
    if (body.length > offer.replyMax) return Buffer.from([NasStatusTooLong]);
    return [Buffer.from([NasStatusOk]), body];
  }
  const parsed = parseOfferRequest(offer.request, offer.replyMax);
  if (parsed.status !== NasStatusOk) {
    return Buffer.from([parsed.status]);
  }
  const stored = await store.call(parsed.request);
  if (stored.status !== NasStatusOk) {
    return Buffer.from([stored.status]);
  }
  let body;
  try {
    body = encodeOfferReply(parsed.verb, stored);
  } catch (error) {
    const status = error instanceof NasFrameError ? error.status : NasStatusIo;
    return Buffer.from([status]);
  }
  if (body.length > offer.replyMax) {
    return Buffer.from([NasStatusTooLong]);
  }
  return Buffer.concat([Buffer.from([NasStatusOk]), body]);
}

function smallU64(value, ceil) {
  if (value > BigInt(ceil)) {
    return null;
  }
  return Number(value);
}

/**
 * 一次 CARRY。偏移按 u64 解出，JS 数字只收到 2^53 为止；再大就报参数错，
 * 不静默截成 32 位。句柄仍按当前句柄表上界核对。
 */
const CarryScratchLimit = 8 * 1024 * 1024;
const CarryScratchPoolMax = 4;
const carryScratchPool = [];

function acquireCarryScratch(length) {
  if (length <= CarryScratchLimit) {
    for (const entry of carryScratchPool) {
      if (!entry.busy && entry.buffer.length >= length) {
        entry.busy = true;
        return entry;
      }
    }
    if (carryScratchPool.length < CarryScratchPoolMax) {
      const entry = { buffer: Buffer.allocUnsafe(length), busy: true };
      carryScratchPool.push(entry);
      return entry;
    }
  }
  return { buffer: Buffer.allocUnsafe(length), busy: true };
}

function releaseCarryScratch(entry) {
  entry.busy = false;
}

async function serveCarry(store, payload) {
  const carry = decodeCarryPayload(payload);
  const handle = smallU64(carry.handle, NasHandleMax);
  if (handle === null || handle < 1) {
    return { parts: Buffer.from([NasStatusBadHandle]), release: null };
  }
  const offset = smallU64(carry.offset, Number.MAX_SAFE_INTEGER);
  if (offset === null) {
    return { parts: Buffer.from([NasStatusBadArgument]), release: null };
  }
  const count = smallU64(carry.count, NasFrameTransferCeil);
  if (count === null) {
    return { parts: Buffer.from([NasStatusTooLong]), release: null };
  }
  if (count === 0) {
    return { parts: Buffer.from([NasStatusOk]), release: null };
  }
  const entry = count <= CarryScratchLimit ? acquireCarryScratch(count) : null;
  const readScratch = entry === null ? undefined : entry.buffer;
  let stored;
  try {
    stored = await store.call({ op: "read", handle, offset, length: count, readScratch });
  } catch (error) {
    if (entry !== null) {
      releaseCarryScratch(entry);
    }
    throw error;
  }
  if (stored.status !== NasStatusOk) {
    if (entry !== null) {
      releaseCarryScratch(entry);
    }
    return { parts: Buffer.from([stored.status]), release: null };
  }
  const data = stored.dataBytes;
  if (!(data instanceof Uint8Array) || data.length > count) {
    if (entry !== null) {
      releaseCarryScratch(entry);
    }
    return { parts: Buffer.from([NasStatusIo]), release: null };
  }
  return {
    parts: [
      Buffer.from([NasStatusOk]),
      Buffer.from(data.buffer, data.byteOffset, data.byteLength),
    ],
    release: entry === null ? null : () => releaseCarryScratch(entry),
  };
}

/** ZXD2 控制帧：poll/wait/barrier/cancel；答复是 u8 状态 + u16 ready。 */
function serveControl(flow, payload) {
  let control;
  try {
    control = decodeControlPayload(payload);
  } catch {
    return Buffer.from([Zxd2StatusInvalid]);
  }
  try {
    if (control.op === 3) {
      const result = flow.controlPoll(control.queue);
      return Buffer.from([result.status, result.ready & 0xff, (result.ready >> 8) & 0xff]);
    }
    if (control.op === 4) {
      const result = flow.controlWait(control.queue, control.value);
      if (result.status !== Zxd2StatusOk) {
        return Buffer.from([result.status]);
      }
      return Buffer.from([Zxd2StatusOk, result.ready & 0xff, (result.ready >> 8) & 0xff]);
    }
    if (control.op === 2) {
      const result = flow.controlBarrier(control.queue, control.value);
      if (result.status !== Zxd2StatusOk) {
        return Buffer.from([result.status]);
      }
      return Buffer.from([Zxd2StatusOk, 1, 0]);
    }
    if (control.op === 1) {
      const result = flow.controlCancel(control.targetQueue, control.value);
      return Buffer.from([result.status === Zxd2StatusOk || result.status === Zxd2StatusBusy
        ? result.status
        : Zxd2StatusNotFound]);
    }
  } catch {
    return Buffer.from([Zxd2StatusInvalid]);
  }
  return Buffer.from([Zxd2StatusInvalid]);
}

/**
 * ZXD2 远端 SQ/CQ。控制队列 0 只接受 poll/wait/barrier/cancel；
 * 数据队列仍走 OFFER/CARRY 的绑定协议。失败 also 用 CQ 报，不抛回连接。
 */
async function serveQueue(flow, payload, store) {
  let decoded;
  try {
    decoded = decodeRemoteSubmit(payload);
  } catch {
    return encodeRemoteCompletion({
      endpoint: 1n,
      generation: 1n,
      queue: 0n,
      tag: 0n,
      status: Zxd2StatusInvalid,
      detail: 0n,
      timestamp: monotonicNanoseconds(),
    });
  }
  const { sq, inputs, capacities } = decoded;
  let ticket = null;
  const finish = (status, result = Buffer.alloc(0), detail = 0n) => {
    if (ticket !== null) {
      flow.finish(ticket.queue, ticket.tag, status, result.length, monotonicNanoseconds());
      flow.reap(ticket.queue, ticket.tag);
    }
    const head = encodeCq({
      endpoint: sq.endpoint,
      generation: sq.generation,
      queue: sq.queue,
      tag: sq.tag,
      status,
      detail,
      used: BigInt(result.length),
      timestamp: monotonicNanoseconds(),
    });
    return [head, result];
  };
  const inputWord = (index) => {
    const input = inputs[index];
    if (input === undefined || input.length !== 8) {
      throw new Zxd2WireError("控制输入不是一个字");
    }
    return input.readBigUInt64LE(0);
  };
  const outputReady = (ready) => {
    if ((capacities[0] ?? 0n) < 8n) {
      return finish(Zxd2StatusSmall, Buffer.alloc(0), 8n);
    }
    const out = Buffer.alloc(8);
    out.writeBigUInt64LE(BigInt(ready), 0);
    return finish(Zxd2StatusOk, out);
  };
  try {
    if (sq.queue >= 1n && sq.queue <= 8n) {
      if (sq.op === 29n && !store.privateAuthorized) return finish(3);
      if (sq.op === 29n && sq.object !== 0n) return finish(Zxd2StatusInvalid);
      if ((sq.op === 30n || sq.op === 31n || sq.op === 32n) && sq.object !== 0n) return finish(Zxd2StatusInvalid);
      const standard = [1n, 4n, 12n, 13n, 14n, 18n, 20n, 21n, 22n, 23n, 24n, 25n, 26n, 27n, 28n, 29n, 30n, 31n, 32n].includes(sq.op);
      if (inputs.length === 0 && sq.op !== 30n) return finish(Zxd2StatusInvalid);
      const inputLength = inputs.reduce((length, input) => length + input.length, 0);
      if (sq.op === 29n && inputLength > 8224) return finish(Zxd2StatusInvalid);
      if ((sq.op === 30n && inputLength !== 0) || (sq.op === 31n && inputLength !== 8)) return finish(Zxd2StatusInvalid);
      const queueNum = Number(sq.queue);
      const tagNum = Number(sq.tag);
      if (!Number.isSafeInteger(tagNum) || tagNum < 1) return finish(Zxd2StatusInvalid);
      const accepted = flow.submit(queueNum, Math.max(1, inputLength), Math.max(1, inputs.length), {
        tag: tagNum,
        deadline: sq.deadline ?? 0n,
      });
      if (accepted === null) return finish(Zxd2StatusAgain);
      flow.expire(monotonicNanoseconds());
      const acceptedState = flow.stateOf(queueNum, tagNum);
      if (acceptedState !== null && acceptedState.terminal) {
        const status = acceptedState.status ?? Zxd2StatusInvalid;
        flow.reap(queueNum, tagNum);
        return finish(status);
      }
      ticket = accepted;
      flow.begin(queueNum, tagNum);
      const input = inputs.length === 1 ? inputs[0] : Buffer.concat(inputs, inputLength);
      flow.recordCopy(inputs.length === 1 ? 0 : inputLength);
      const mapStatus = (status) => {
        if (status === NasStatusDenied) return 3;
        if (status === NasStatusResource) return 6;
        if (status === NasStatusNotFound) return Zxd2StatusNotFound;
        if (status === NasStatusBadArgument || status === NasStatusBadName) return Zxd2StatusInvalid;
        if (status === NasStatusTooLong) return 5;
        if (status === NasStatusBadHandle || status === 14) return 9;
        if (status === NasStatusLost) return 15;
        if (status === NasStatusExists) return 17;
        if (status === NasStatusNotDirectory) return 18;
        if (status === NasStatusIsDirectory) return 19;
        if (status === NasStatusNotEmpty) return 20;
        if (status === NasStatusNoData) return 26;
        if (status === NasStatusUnsupported) return Zxd2StatusUnsupported;
        if (status === NasStatusTimeout) return Zxd2StatusTimeout;
        return 14;
      };
      const lastPath = (at) => {
        const field = takeNasWirePath(input, at);
        if (field.status !== NasStatusOk) return field;
        return field.next === input.length ? field : { status: NasStatusBadArgument };
      };
      const cap = Number(capacities.reduce((sum, capacity) => sum + capacity, 0n));
      if (standard) {
        const op = Number(sq.op);
        const parsed = parseNasWireRequest(op, input, cap);
        if (parsed.resultSize !== undefined) return finish(Zxd2StatusSmall, Buffer.alloc(0), BigInt(parsed.resultSize));
        if (parsed.status !== NasStatusOk) return finish(mapStatus(parsed.status));
        if (op === 32) parsed.request.deadline = sq.deadline;
        const stored = await store.call(parsed.request);
        if (stored.status !== NasStatusOk) return finish(mapStatus(stored.status));
        const result = encodeNasWireReply(op, stored);
        if (result.length > cap) return finish(Zxd2StatusSmall, Buffer.alloc(0), BigInt(result.length));
        return finish(Zxd2StatusOk, result);
      }
      if (sq.op === 6n) {
        const field = lastPath(0);
        if (field.status !== NasStatusOk) return finish(mapStatus(field.status));
        const stat = await store.call({ op: "stat64", path: field.path });
        if (stat.status !== NasStatusOk) return finish(mapStatus(stat.status));
        if (cap < 48) return finish(Zxd2StatusSmall, Buffer.alloc(0), 48n);
        const out = Buffer.alloc(48);
        out.writeBigUInt64LE(BigInt(stat.kind ?? 0), 0);
        out.writeBigUInt64LE(BigInt(stat.size ?? 0), 8);
        out.writeBigInt64LE(BigInt(stat.mtimeNs ?? 0n), 16);
        out.writeBigUInt64LE(BigInt(stat.mode ?? 0), 24);
        out.writeBigUInt64LE(BigInt(stat.uid ?? 0), 32);
        out.writeBigUInt64LE(BigInt(stat.gid ?? 0), 40);
        return finish(Zxd2StatusOk, out);
      }
      if (sq.op === 2n) {
        if (input.length !== 24) return finish(Zxd2StatusInvalid);
        const handle = Number(input.readBigUInt64LE(0));
        const offset = Number(input.readBigUInt64LE(8));
        const length = Number(input.readBigUInt64LE(16));
        if (!Number.isSafeInteger(handle) || !Number.isSafeInteger(offset)
          || !Number.isSafeInteger(length) || length < 0 || length > 536870912) {
          return finish(Zxd2StatusInvalid);
        }
        if (cap < length) return finish(Zxd2StatusSmall, Buffer.alloc(0), BigInt(length));
        const read = await store.call({ op: "read", handle, offset, length });
        if (read.status !== NasStatusOk) return finish(mapStatus(read.status));
        const data = read.dataBytes;
        if (!(data instanceof Uint8Array) || data.length > length) return finish(14);
        return finish(Zxd2StatusOk, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
      }
      if (sq.op === 3n) {
        if (input.length < 24 || input.readBigUInt64LE(16) !== BigInt(input.length - 24)) {
          return finish(Zxd2StatusInvalid);
        }
        const handle = Number(input.readBigUInt64LE(0));
        const offset = Number(input.readBigUInt64LE(8));
        if (!Number.isSafeInteger(handle) || !Number.isSafeInteger(offset)) {
          return finish(Zxd2StatusInvalid);
        }
        if (cap < 8) return finish(Zxd2StatusSmall, Buffer.alloc(0), 8n);
        const data = input.subarray(24);
        const wrote = await store.call({ op: "write", handle, offset, dataBytes: data });
        if (wrote.status !== NasStatusOk) return finish(mapStatus(wrote.status));
        const out = Buffer.alloc(8);
        out.writeBigUInt64LE(BigInt(wrote.length ?? 0), 0);
        return finish(Zxd2StatusOk, out);
      }
      if (sq.op === 5n) {
        if (input.length !== 8) return finish(Zxd2StatusInvalid);
        const handle = Number(input.readBigUInt64LE(0));
        if (!Number.isSafeInteger(handle)) return finish(Zxd2StatusInvalid);
        const closed = await store.call({ op: "close", handle });
        if (closed.status !== NasStatusOk) return finish(mapStatus(closed.status));
        return finish(Zxd2StatusOk);
      }
      if (sq.op === 9n) {
        const field = lastPath(8);
        if (field.status !== NasStatusOk) return finish(mapStatus(field.status));
        const permission = input.readBigUInt64LE(0);
        if (permission > 0o7777n) return finish(Zxd2StatusInvalid);
        const made = await store.call({ op: "mkdir", path: field.path, permission: Number(permission) });
        if (made.status !== NasStatusOk) return finish(mapStatus(made.status));
        return finish(Zxd2StatusOk);
      }
      if (sq.op === 10n) {
        const field = lastPath(0);
        if (field.status !== NasStatusOk) return finish(mapStatus(field.status));
        const removed = await store.call({ op: "remove", path: field.path });
        if (removed.status !== NasStatusOk) return finish(mapStatus(removed.status));
        return finish(Zxd2StatusOk);
      }
      if (sq.op === 11n) {
        const from = takeNasWirePath(input, 0);
        if (from.status !== NasStatusOk) return finish(mapStatus(from.status));
        const to = lastPath(from.next);
        if (to.status !== NasStatusOk) return finish(mapStatus(to.status));
        const renamed = await store.call({ op: "rename", from: from.path, to: to.path });
        if (renamed.status !== NasStatusOk) return finish(mapStatus(renamed.status));
        return finish(Zxd2StatusOk);
      }
      if (sq.op === 7n) {
        const field = lastPath(24);
        if (field.status !== NasStatusOk) return finish(mapStatus(field.status));
        const snapshot = Number(input.readBigUInt64LE(0));
        const cursor = Number(input.readBigUInt64LE(8));
        const limit = Number(input.readBigUInt64LE(16));
        if (!Number.isSafeInteger(snapshot) || snapshot < 0
          || !Number.isSafeInteger(cursor) || cursor < 0
          || !Number.isSafeInteger(limit) || limit < 1 || limit > 65535) {
          return finish(Zxd2StatusInvalid);
        }
        const listed = await store.call({ op: "list", path: field.path, snapshot, cursor, limit });
        if (listed.status !== NasStatusOk) return finish(mapStatus(listed.status));
        const entries = listed.dataBytes;
        if (!(entries instanceof Uint8Array)) return finish(14);
        const total = 24 + entries.length;
        if (cap < total) return finish(Zxd2StatusSmall, Buffer.alloc(0), BigInt(total));
        const out = Buffer.alloc(total);
        out.writeBigUInt64LE(BigInt(listed.snapshot ?? 0), 0);
        out.writeBigUInt64LE(BigInt(listed.next ?? 0), 8);
        out.writeBigUInt64LE(BigInt(listed.end ?? 0), 16);
        Buffer.from(entries.buffer, entries.byteOffset, entries.byteLength).copy(out, 24);
        return finish(Zxd2StatusOk, out);
      }
      if (sq.op === 8n) {
        if (input.length !== 8) return finish(Zxd2StatusInvalid);
        const snapshot = Number(input.readBigUInt64LE(0));
        if (!Number.isSafeInteger(snapshot) || snapshot < 1) return finish(Zxd2StatusInvalid);
        const released = await store.call({ op: "release", snapshot });
        if (released.status !== NasStatusOk) return finish(mapStatus(released.status));
        return finish(Zxd2StatusOk);
      }
      return finish(Zxd2StatusUnsupported);
    }
    if (sq.queue !== BigInt(Zxd2ControlQueue)) {
      return finish(Zxd2StatusUnsupported);
    }
    if (sq.op === BigInt(Zxd2OpPoll)) {
      if (inputs.length !== 1) return finish(Zxd2StatusInvalid);
      return outputReady(flow.poll(Number(inputWord(0))));
    }
    if (sq.op === BigInt(Zxd2OpWait)) {
      if (inputs.length !== 2) return finish(Zxd2StatusInvalid);
      const queue = Number(inputWord(0));
      const min = Number(inputWord(1));
      if (!Number.isInteger(min) || min < 1 || min > Zxd2Depth) return finish(Zxd2StatusInvalid);
      const ready = flow.poll(queue);
      if (ready < min) return finish(Zxd2StatusAgain);
      return outputReady(ready);
    }
    if (sq.op === BigInt(Zxd2OpBarrier)) {
      if (inputs.length !== 1) return finish(Zxd2StatusInvalid);
      const target = Number(sq.object);
      const through = Number(inputWord(0));
      if (!Number.isInteger(target) || target < 1 || target > 8) return finish(Zxd2StatusInvalid);
      if (!Number.isSafeInteger(through) || through < 0) return finish(Zxd2StatusInvalid);
      return finish(flow.barrierReady(target, through) ? Zxd2StatusOk : Zxd2StatusAgain);
    }
    if (sq.op === BigInt(Zxd2OpCancel)) {
      if (inputs.length !== 2) return finish(Zxd2StatusInvalid);
      const target = Number(inputWord(0));
      const tag = Number(inputWord(1));
      if (!Number.isInteger(target) || target < 1 || target > 8 || !Number.isInteger(tag) || tag < 1) {
        return finish(Zxd2StatusInvalid);
      }
      return finish(flow.cancel(target, tag) ? Zxd2StatusOk : Zxd2StatusNotFound);
    }
    return finish(Zxd2StatusUnsupported);
  } catch {
    return finish(Zxd2StatusInvalid);
  }
}

async function handleBinary(store, socket, payload, flow) {
  let frame;
  try {
    frame = decodeFrame(payload);
  } catch (error) {
    await replyFrameError(socket, error);
    return;
  }
  let reply;
  let releaseReply = null;
  try {
    if (frame.kind === NasFrameKindOffer) {
      reply = await serveOffer(store, frame.payload);
    } else if (frame.kind === NasFrameKindControl) {
      reply = serveControl(flow, frame.payload);
    } else if (frame.kind === NasFrameKindQueue) {
      reply = await serveQueue(flow, frame.payload, store);
    } else {
      const carried = await serveCarry(store, frame.payload);
      reply = carried.parts;
      releaseReply = carried.release;
    }
  } catch (error) {
    const status = error instanceof NasFrameError ? error.status : NasStatusIo;
    reply = Buffer.from([status]);
  }
  try {
    /* 应答沿用请求的 kind 和 tag；客户端按 FIFO 配对，再核对 tag。 */
    await sendBinaryParts(socket, frame.kind, frame.tag, Array.isArray(reply) ? reply : [reply], releaseReply);
  } catch {
    socket.destroy();
  }
}

/**
 * 一条连接上的帧按顺序交给 store。只接受二进制帧，文本帧按不支持的数据关闭。
 * 同一连接上的请求通过 promise 链保持 FIFO，异步文件操作不阻塞事件循环；大帧
 * 可能分片，这里按 FIN/continuation 拼完再解。超过 FrameMax 就关掉，不解析半截。
 */
function readFrames(store, socket, flow = createZxd2Flow()) {
  let buffer = Buffer.allocUnsafe(0);
  let start = 0;
  let end = 0;
  let fragment = null;
  let closed = false;
  const StableFramePoolLimit = 4 * 1024 * 1024;
  const StableFramePoolMax = 4;
  const stableFrames = [];

  function acquireStableFrame(length) {
    const need = length + 3;
    if (need <= StableFramePoolLimit) {
      for (const entry of stableFrames) {
        if (!entry.busy && entry.buffer.length >= need) {
          entry.busy = true;
          return entry;
        }
      }
      let victim = null;
      for (const entry of stableFrames) {
        if (!entry.busy && (victim === null || entry.buffer.length < victim.buffer.length)) {
          victim = entry;
        }
      }
      if (victim !== null) {
        if (victim.buffer.length < need) {
          victim.buffer = Buffer.allocUnsafe(need);
        }
        victim.busy = true;
        return victim;
      }
      if (stableFrames.length < StableFramePoolMax) {
        const entry = { buffer: Buffer.allocUnsafe(need), busy: true };
        stableFrames.push(entry);
        return entry;
      }
    }
    return { buffer: Buffer.allocUnsafe(need), busy: true, unpooled: true };
  }

  function releaseStableFrame(entry) {
    entry.busy = false;
  }

  function appendChunk(chunk) {
    if (chunk.length === 0) {
      return;
    }
    if (buffer.length - end < chunk.length) {
      const live = end - start;
      if (start > 0 && buffer.length - live >= chunk.length) {
        if (live > 0) {
          buffer.copy(buffer, 0, start, end);
        }
        start = 0;
        end = live;
      } else {
        const needed = live + chunk.length;
        let capacity = buffer.length;
        if (capacity < 65536) {
          capacity = 65536;
        }
        while (capacity < needed) {
          capacity = capacity * 2;
        }
        const next = Buffer.allocUnsafe(capacity);
        if (live > 0) {
          buffer.copy(next, 0, start, end);
        }
        buffer = next;
        start = 0;
        end = live;
      }
    }
    chunk.copy(buffer, end);
    end += chunk.length;
  }

  function copyUnmask(source, sourceStart, target, length, mask) {
    const sourceAbs = source.byteOffset + sourceStart;
    const sourceShift = sourceAbs & 3;
    const targetShift = target.byteOffset & 3;
    const targetOffset = (sourceShift - targetShift + 4) & 3;
    const maskWord = mask.readUInt32LE(0);
    let index = 0;
    const head = Math.min(length, (4 - sourceShift) & 3);
    while (index < head) {
      target[targetOffset + index] = source[sourceStart + index] ^ mask[index & 3];
      index += 1;
    }
    const whole = (length - index) & ~3;
    if (whole > 0) {
      const maskOffset = index & 3;
      const rotated = maskOffset === 0
        ? maskWord
        : (((maskWord >>> (maskOffset * 8)) | (maskWord << ((4 - maskOffset) * 8))) >>> 0);
      const sourceWords = new Uint32Array(source.buffer, sourceAbs + index, whole >>> 2);
      const targetWords = new Uint32Array(target.buffer, target.byteOffset + targetOffset + index, whole >>> 2);
      for (let word = 0; word < sourceWords.length; word += 1) {
        targetWords[word] = (sourceWords[word] ^ rotated) >>> 0;
      }
      index += whole;
    }
    while (index < length) {
      target[targetOffset + index] = source[sourceStart + index] ^ mask[index & 3];
      index += 1;
    }
    return targetOffset;
  }

  const closeWith = (code) => {
    if (closed) {
      return;
    }
    closed = true;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    void sendFrame(socket, 0x8, payload).catch(() => {
      /* 对端已经断开时只收尾。 */
    }).finally(() => {
      socket.end();
    });
  };

  let chain = Promise.resolve();
  let controlChain = Promise.resolve();
  const enqueueOn = (tail, task) => {
    const next = tail.then(task, task).catch(async (error) => {
      try {
        await replyFrameError(socket, error);
      } catch {
        socket.destroy();
      }
    });
    return next;
  };
  const enqueue = (task) => {
    chain = enqueueOn(chain, task);
  };
  const enqueueControl = (task) => {
    controlChain = enqueueOn(controlChain, task);
  };
  const queueFrameIsControl = (frame) => {
    if (frame.kind !== NasFrameKindQueue) {
      return false;
    }
    try {
      return decodeRemoteSubmit(frame.payload).sq.queue === BigInt(Zxd2ControlQueue);
    } catch {
      return false;
    }
  };

  const dispatch = (opcode, payload, release = null) => {
    if (opcode === 0x1) {
      closeWith(1003);
      if (release !== null) release();
      return;
    }
    const stable = payload;
    let frame;
    try {
      frame = decodeFrame(stable);
    } catch (error) {
      if (release !== null) release();
      enqueue(async () => {
        await replyFrameError(socket, error);
      });
      return;
    }
    if (frame.kind === NasFrameKindControl || queueFrameIsControl(frame)) {
      /* 控制队列独立，不被等待中的数据项或满数据面挡住；取消后才能释放 flight。 */
      enqueueControl(async () => {
        try {
          await handleBinary(store, socket, stable, flow);
        } finally {
          if (release !== null) release();
        }
      });
      return;
    }
    if (frame.kind === NasFrameKindQueue) {
      enqueue(async () => {
        try {
          await handleBinary(store, socket, stable, flow);
        } finally {
          if (release !== null) release();
        }
      });
      return;
    }
    const contentBytes = stable.length > 24 ? stable.length - 24 : stable.length;
    let ticket = flow.submit(1, contentBytes, 1);
    if (ticket === null) {
      flow.reap(1);
      ticket = flow.submit(1, contentBytes, 1);
    }
    if (ticket === null) {
      enqueue(async () => {
        try {
          await sendBinary(socket, frame.kind, frame.tag, Buffer.from([NasStatusTooLong]));
        } catch {
          socket.destroy();
        } finally {
          if (release !== null) release();
        }
      });
      return;
    }
    enqueue(async () => {
      try {
        await handleBinary(store, socket, stable, flow);
      } finally {
        flow.complete(1, ticket.tag);
        if (release !== null) release();
      }
    });
  };

  socket.on("data", (chunk) => {
    if (closed) {
      return;
    }
    appendChunk(chunk);
    for (;;) {
      const available = end - start;
      if (available < 2) {
        return;
      }
      const fin = (buffer[start] & 0x80) !== 0;
      const opcode = buffer[start] & 0x0f;
      const masked = (buffer[start + 1] & 0x80) !== 0;
      let length = buffer[start + 1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (available < 4) {
          return;
        }
        length = buffer.readUInt16BE(start + 2);
        offset = 4;
      } else if (length === 127) {
        if (available < 10) {
          return;
        }
        if (buffer.readUInt32BE(start + 2) !== 0) {
          closeWith(1009);
          return;
        }
        length = buffer.readUInt32BE(start + 6);
        offset = 10;
      }
      if (length > FrameMax) {
        closeWith(1009);
        return;
      }
      const maskLength = masked ? 4 : 0;
      if (available < offset + maskLength + length) {
        return;
      }
      const dataStart = offset + maskLength;
      const inlineData = fin && (opcode === 0x1 || opcode === 0x2) && fragment === null;
      let payload;
      let stableEntry = null;
      if (inlineData) {
        stableEntry = acquireStableFrame(length);
        let targetOffset = 0;
        if (masked) {
          const mask = buffer.subarray(start + offset, start + dataStart);
          targetOffset = copyUnmask(buffer, start + dataStart, stableEntry.buffer, length, mask);
        } else {
          buffer.copy(stableEntry.buffer, 0, start + dataStart, start + dataStart + length);
        }
        payload = stableEntry.buffer.subarray(targetOffset, targetOffset + length);
      } else {
        const scratch = Buffer.allocUnsafe(length + 3);
        let targetOffset = 0;
        if (masked) {
          const mask = buffer.subarray(start + offset, start + dataStart);
          targetOffset = copyUnmask(buffer, start + dataStart, scratch, length, mask);
        } else {
          buffer.copy(scratch, 0, start + dataStart, start + dataStart + length);
        }
        payload = scratch.subarray(targetOffset, targetOffset + length);
      }
      start += dataStart + length;
      if (start === end) {
        start = 0;
        end = 0;
        if (buffer.length > 8 * 1024 * 1024) {
          buffer = Buffer.allocUnsafe(65536);
        }
      }
      if (opcode >= 0x8) {
        if (!fin || length > 125) {
          closeWith(1002);
          return;
        }
        if (opcode === 0x8) {
          closed = true;
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          void sendFrame(socket, 0x0a, payload).catch(() => socket.destroy());
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }
        closeWith(1002);
        return;
      }
      if (opcode === 0x0) {
        if (fragment === null) {
          closeWith(1002);
          return;
        }
        if (fragment.length + length > FrameMax) {
          closeWith(1009);
          return;
        }
        fragment.chunks.push(payload);
        fragment.length += length;
        if (!fin) {
          continue;
        }
        const whole = Buffer.concat(fragment.chunks, fragment.length);
        const first = fragment.opcode;
        fragment = null;
        dispatch(first, whole);
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        if (fragment !== null) {
          closeWith(1002);
          return;
        }
        if (!fin) {
          fragment = { opcode, chunks: [payload], length };
          continue;
        }
        if (stableEntry !== null) {
          dispatch(opcode, payload, () => releaseStableFrame(stableEntry));
        } else {
          dispatch(opcode, payload);
        }
        continue;
      }
      closeWith(1002);
      return;
    }
  });
}

function attach(store, request, socket, supervisor) {
  const upgrade = request.headers.upgrade;
  const key = request.headers["sec-websocket-key"];
  if (request.url !== "/fs" || typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket" || typeof key !== "string") {
    socket.destroy();
    return;
  }
  if (typeof socket.setNoDelay === "function") {
    socket.setNoDelay(true);
  }
  const selected = supervisor ? "Sec-WebSocket-Protocol: zeros-supervisor\r\n" : "";
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n${selected}\r\n`);
  readFrames(store, socket, createZxd2Flow());
}

/**
 * 在指定端口听。端口 0 由系统分配，自检用它，避免占用 8765。
 * 正式启动固定 8765，与插头里的 ServiceUrl 相同。
 */
export function startServer(root, port, options) {
  seedZxd2FixtureIfDiagnostic(root);
  const store = createStore(root, options);
  const sockets = new Set();
  const connections = new Set();
  /* Only the in-process machine owner can grant the next connection. No URL,
     log, file, ambient environment or guest-supplied flag conveys this grant. */
  const grants = new Map();
  const supervisorSockets = new Map();
  function issueSupervisorProtocol(lifetimeMs = 60000) {
    if (closeOnce !== null) throw new Error("NAS server closed");
    if (!Number.isInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > 60000) throw new RangeError("Invalid grant lifetime");
    const grant = crypto.randomBytes(32).toString("hex");
    const timer = setTimeout(() => grants.delete(grant), lifetimeMs);
    timer.unref();
    grants.set(grant, { expires: performance.now() + lifetimeMs, timer });
    return grant;
  }
  function revokeSupervisorProtocol(grant) {
    clearTimeout(grants.get(grant)?.timer);
    grants.delete(grant);
    supervisorSockets.get(grant)?.destroy();
    supervisorSockets.delete(grant);
  }
  const server = http.createServer((_request, response) => {
    response.writeHead(426, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("websocket");
  });
  server.on("upgrade", (request, socket) => {
    if (closeOnce !== null) { socket.destroy(); return; }
    const protocols = request.headers["sec-websocket-protocol"]?.split(",").map((item) => item.trim());
    const grant = protocols?.length === 2 && protocols[0] === "zeros-supervisor" ? protocols[1] : null;
    const pending = grants.get(grant);
    const supervisor = pending !== undefined && performance.now() < pending.expires;
    if (supervisor) {
      clearTimeout(pending.timer);
      grants.delete(grant);
      supervisorSockets.set(grant, socket);
    }
    if (protocols !== undefined && !supervisor) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    /* 每条连接自己的句柄表。页面重载会关掉旧套接字，不带走上一回没关的文件。 */
    const connection = createStore(root, { ...options, supervisor });
    const releaseWorker = supervisor ? retainFileWorker() : null;
    let finishClose;
    const state = { closed: new Promise((resolve) => { finishClose = resolve; }) };
    connections.add(state);
    let closing = null;
    const closeConnection = () => {
      if (supervisor) supervisorSockets.delete(grant);
      sockets.delete(socket);
      if (closing === null) {
        closing = connection.closeAll().finally(() => {
          releaseWorker?.();
          connections.delete(state);
          finishClose();
        });
      }
      return closing;
    };
    socket.on("close", closeConnection);
    /* 对端突然断开是 ECONNRESET。不接住的话，这一条套接字会把整个服务带退出。 */
    socket.on("error", closeConnection);
    attach(connection, request, socket, supervisor);
  });
  server.on("close", () => {
    for (const socket of sockets) {
      socket.destroy();
    }
  });
  let closeOnce = null;
  function close() {
    if (closeOnce === null) {
      for (const grant of grants.keys()) revokeSupervisorProtocol(grant);
      for (const socket of sockets) socket.destroy();
      closeOnce = (async () => {
        await new Promise((resolve, reject) => {
          server.close((error) => {
            if (error instanceof Error) {
              reject(error);
              return;
            }
            resolve();
          });
        });
        /* server.close 不等待 upgrade socket 的异步关闭；连接自己的 store 也关完才算服务停止。 */
        await Promise.all([...connections].map((state) => state.closed));
        await store.closeAll();
      })();
    }
    return closeOnce;
  }
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, Host, () => {
      const address = server.address();
      const listening = typeof address === "object" && address !== null ? address.port : port;
      resolve({ server, port: listening, store, close, issueSupervisorProtocol, revokeSupervisorProtocol });
    });
  });
}

if (isCliMain(import.meta)) {
  const root = paths(fileURLToPath(new URL("../../../../", import.meta.url))).root;
  await fs.promises.mkdir(root, { recursive: true });
  try {
    seedDisplay(root);
  } catch (error) {
    process.stderr.write(`seedDisplay: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  try {
    seedDebug(root);
  } catch (error) {
    process.stderr.write(`seedDebug: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  try {
    seedZxd2FixtureIfDiagnostic(root);
  } catch (error) {
    process.stderr.write(`seedZxd2Fixture: ${error instanceof Error ? error.message : String(error)}\n`);
  }
  void startServer(root, Port).then((started) => {
    process.stdout.write(`ZNP2 NAS ws://${Host}:${String(started.port)}/fs\n${root}\n`);
  }).catch((error) => {
    const message = error instanceof Error ? error.message : "监听失败";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
