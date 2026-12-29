/**
 * NAS ZNP2 二进制帧的服务端编解码。
 *
 * ZNP2/ZXD2 二进制数据面。
 * 24 字节小端帧头 + 载荷；OFFER 正文沿用当前 Offer 请求向量，CARRY 是
 * 句柄、64 位偏移、个数三个 u64。flags 保留为 0，将来扩 FIRST/LAST。
 * 服务只接受二进制帧；文本 JSON 帧在 serve.mjs 按 1003 关闭。
 */

export const NasFrameMagic = 0x5a4e5032;
export const NasFrameVersion = 2;
export const NasFrameHeader = 24;
export const NasFrameKindOffer = 0;
export const NasFrameKindCarry = 1;
/** ZXD2 控制队列：poll/wait/barrier/cancel。 */
export const NasFrameKindControl = 2;
/** ZXD2 远端 SQ/CQ：96 B 提交、64 B 完成加结果。 */
export const NasFrameKindQueue = 3;
export const NasFrameTransferCeil = 536870912;
/** 载荷上界：64 B CQ 头加 512 MiB 结果正文。 */
export const NasFramePayloadCeil = NasFrameTransferCeil + 64;
/** 单连接同时打开的句柄上界。 */
export const NasHandleMax = 4096;

export const NasStatusOk = 0;
export const NasStatusNotFound = 2;
export const NasStatusNotDirectory = 3;
export const NasStatusIsDirectory = 4;
export const NasStatusBadHandle = 5;
export const NasStatusBadName = 6;
export const NasStatusTooLong = 7;
export const NasStatusIo = 8;
export const NasStatusExists = 11;
export const NasStatusNotEmpty = 12;
export const NasStatusBadArgument = 13;
export const NasStatusStale = 14;

export const NasVerbStat = 1;
export const NasVerbOpen = 2;
export const NasVerbClose = 3;
export const NasVerbRead = 4;
export const NasVerbWrite = 5;
export const NasVerbMkdir = 6;
export const NasVerbRemove = 7;
export const NasVerbRename = 8;
export const NasVerbReaddir = 9;
export const NasVerbUtime = 10;
export const NasVerbMeta = 11;
export const NasVerbSpace = 12;
/** ZNP2 list：head + u32 cursor + path；snapshot 在 head.start，limit 在 head.span。 */
export const NasVerbList = 13;
/** ZNP2 release：head.start 是 snapshot。 */
export const NasVerbRelease = 14;
/** ZNP2 64 位文件大小查看。 */
export const NasVerbStat64 = 15;
/** ZNP2 64 位偏移写入：16 B 头（verb 16、mode 0、reserved u32 0、handle u16、offset u64）后接数据。 */
export const NasVerbWrite64 = 16;
/** ZNP2 stable metadata/statx, xattr and security context operations. */
export const NasVerbStatx = 17;
export const NasVerbGetxattr = 18;
export const NasVerbSetxattr = 19;
export const NasVerbListxattr = 20;
export const NasVerbRemovexattr = 21;

const MaxSafeOffset = BigInt(Number.MAX_SAFE_INTEGER);

export const NasModeRead = 0;
export const NasModeWrite = 1;
export const NasModeReadWrite = 2;
export const NasModeAppend = 3;

const PathMax = 8192;
const KindFile = 1;
const KindDirectory = 2;

/** 帧层错误带状态、回显 tag 和能读出的种类，服务据此回一帧错误而不是断线。 */
export class NasFrameError extends Error {
  constructor(status, message, tag = 0n, kind = NasFrameKindOffer) {
    super(message);
    this.name = "NasFrameError";
    this.status = status;
    this.tag = tag;
    this.kind = kind;
  }
}

function asBuffer(value, name) {
  if (Buffer.isBuffer(value)) {
    return value;
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }
  throw new NasFrameError(NasStatusBadArgument, `${name} 不是八位组`);
}

function kindOf(bytes) {
  if (bytes.length < 6) {
    return NasFrameKindOffer;
  }
  if (bytes[5] === NasFrameKindCarry) return NasFrameKindCarry;
  if (bytes[5] === NasFrameKindControl) return NasFrameKindControl;
  if (bytes[5] === NasFrameKindQueue) return NasFrameKindQueue;
  return NasFrameKindOffer;
}

function tagOf(bytes) {
  if (bytes.length < 16) {
    return 0n;
  }
  return bytes.readBigUInt64LE(8);
}

/**
 * 写一帧。tag 原样回显。载荷超界时抛出，不写半帧。
 */
export function encodeFrame(kind, tag, payload) {
  if (kind !== NasFrameKindOffer && kind !== NasFrameKindCarry && kind !== NasFrameKindControl && kind !== NasFrameKindQueue) {
    throw new NasFrameError(NasStatusBadArgument, "帧种类不在 v1 范围内");
  }
  if (typeof tag !== "bigint" || tag < 0n || tag > 0xffffffffffffffffn) {
    throw new NasFrameError(NasStatusBadArgument, "tag 超出 u64");
  }
  const body = asBuffer(payload, "载荷");
  if (body.length > NasFramePayloadCeil) {
    throw new NasFrameError(NasStatusTooLong, "载荷超出上界");
  }
  const frame = Buffer.alloc(NasFrameHeader + body.length);
  frame.writeUInt32LE(NasFrameMagic, 0);
  frame.writeUInt8(NasFrameVersion, 4);
  frame.writeUInt8(kind, 5);
  frame.writeUInt16LE(0, 6);
  frame.writeBigUInt64LE(tag, 8);
  frame.writeBigUInt64LE(BigInt(body.length), 16);
  body.copy(frame, NasFrameHeader);
  return frame;
}

/**
 * 读一帧。魔数、版本、标志、种类和长度严格核对。
 * 截短、尾部多余、长度超界都抛出；不把坏长度当成 0。
 */
export function decodeFrame(data) {
  const bytes = asBuffer(data, "帧");
  const tag = tagOf(bytes);
  const kind = kindOf(bytes);
  if (bytes.length < NasFrameHeader) {
    throw new NasFrameError(NasStatusBadArgument, "帧头不足 24 个八位组", tag, kind);
  }
  if (bytes.readUInt32LE(0) !== NasFrameMagic) {
    throw new NasFrameError(NasStatusBadArgument, "魔数不对", tag, kind);
  }
  if (bytes[4] !== NasFrameVersion) {
    throw new NasFrameError(NasStatusBadArgument, "帧版本不对", tag, kind);
  }
  if (bytes[5] !== NasFrameKindOffer && bytes[5] !== NasFrameKindCarry && bytes[5] !== NasFrameKindControl && bytes[5] !== NasFrameKindQueue) {
    throw new NasFrameError(NasStatusBadArgument, "帧种类不在 v1 范围内", tag, kind);
  }
  if (bytes.readUInt16LE(6) !== 0) {
    throw new NasFrameError(NasStatusBadArgument, "v1 不接受非零标志", tag, kind);
  }
  const length = bytes.readBigUInt64LE(16);
  if (length > BigInt(NasFramePayloadCeil)) {
    throw new NasFrameError(NasStatusTooLong, "帧长超出上界", tag, kind);
  }
  const payloadLength = Number(length);
  if (bytes.length !== NasFrameHeader + payloadLength) {
    throw new NasFrameError(NasStatusBadArgument, "帧长与头不符", tag, kind);
  }
  return { kind, flags: 0, tag, payload: bytes.subarray(NasFrameHeader) };
}

/** OFFER 载荷：u64 应答上限加原样 Offer 请求向量。 */
export function encodeOfferPayload(replyMax, request) {
  if (!Number.isInteger(replyMax) || replyMax < 0 || replyMax > NasFrameTransferCeil) {
    throw new NasFrameError(NasStatusBadArgument, "应答上限超出搬运上界");
  }
  const body = asBuffer(request, "Offer 请求");
  if (body.length > NasFrameTransferCeil) {
    throw new NasFrameError(NasStatusTooLong, "Offer 请求超出搬运上界");
  }
  const payload = Buffer.alloc(8 + body.length);
  payload.writeBigUInt64LE(BigInt(replyMax), 0);
  body.copy(payload, 8);
  return payload;
}

export function decodeOfferPayload(payload) {
  const bytes = asBuffer(payload, "OFFER 载荷");
  if (bytes.length < 8) {
    throw new NasFrameError(NasStatusBadArgument, "OFFER 载荷不足 8 个八位组");
  }
  const replyMax = bytes.readBigUInt64LE(0);
  if (replyMax > BigInt(NasFrameTransferCeil)) {
    throw new NasFrameError(NasStatusBadArgument, "应答上限超出搬运上界");
  }
  return { replyMax: Number(replyMax), request: bytes.subarray(8) };
}

/** CARRY 载荷：u64 句柄、u64 偏移、u64 个数。 */
export function encodeCarryPayload(handle, offset, count) {
  const payload = Buffer.alloc(24);
  payload.writeBigUInt64LE(toU64(handle, "句柄"), 0);
  payload.writeBigUInt64LE(toU64(offset, "偏移"), 8);
  payload.writeBigUInt64LE(toU64(count, "个数"), 16);
  return payload;
}

function toU64(value, name) {
  if (typeof value === "bigint") {
    if (value < 0n || value > 0xffffffffffffffffn) {
      throw new NasFrameError(NasStatusBadArgument, `${name} 超出 u64`);
    }
    return value;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new NasFrameError(NasStatusBadArgument, `${name} 不是非负安全整数`);
  }
  return BigInt(value);
}

export function decodeCarryPayload(payload) {
  const bytes = asBuffer(payload, "CARRY 载荷");
  if (bytes.length !== 24) {
    throw new NasFrameError(NasStatusBadArgument, "CARRY 载荷不是 24 个八位组");
  }
  return {
    handle: bytes.readBigUInt64LE(0),
    offset: bytes.readBigUInt64LE(8),
    count: bytes.readBigUInt64LE(16),
  };
}

/* ZXD2 控制载荷：u8 op, u8 queue, u8 targetQueue, u8 reserved, u32 value, 4 字节保留。 */
export function encodeControlPayload(op, queue, targetQueue, value) {
  if (!Number.isInteger(op) || op < 1 || op > 4
      || !Number.isInteger(queue) || queue < 1 || queue > 8
      || !Number.isInteger(targetQueue) || targetQueue < 0 || targetQueue > 8
      || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new NasFrameError(NasStatusBadArgument, "控制载荷参数不合法");
  }
  const payload = Buffer.alloc(16);
  payload[0] = op;
  payload[1] = queue;
  payload[2] = targetQueue;
  payload.writeUInt32LE(value, 4);
  return payload;
}

export function decodeControlPayload(payload) {
  const bytes = asBuffer(payload, "控制载荷");
  if (bytes.length !== 16) {
    throw new NasFrameError(NasStatusBadArgument, "控制载荷不是 16 个八位组");
  }
  return {
    op: bytes[0],
    queue: bytes[1],
    targetQueue: bytes[2],
    value: bytes.readUInt32LE(4),
  };
}

function textFromOctets(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function takePath(request, at) {
  if (at + 2 > request.length) {
    return null;
  }
  const count = request.readUInt16LE(at);
  if (count > PathMax || at + 2 + count > request.length) {
    return null;
  }
  const text = textFromOctets(request.subarray(at + 2, at + 2 + count));
  if (text === null) {
    return null;
  }
  return { text, next: at + 2 + count };
}

function signed64(request, at) {
  const value = request.readBigInt64LE(at);
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(value);
}

function emptyRequest() {
  return {
    op: "",
    path: "",
    from: "",
    to: "",
    handle: 0,
    mode: 0,
    offset: 0,
    length: 0,
    index: 0,
    data: "",
    limit: 0,
    snapshot: 0,
    cursor: 0,
    name: "",
  };
}

function rejected(status) {
  return { status, verb: 0, request: null };
}

/**
 * 解析现有 Offer 请求向量。布局与 NasRuntime.ts 的 offerCall 一致：
 * 头 8 个八位组是动词、模式、u32 起点、u16 窗口，正文是路径或写入数据。
 * 返回 store 能直接用的请求；写入用 dataBytes，不走 Base64。
 */
export function parseOfferRequest(request, replyMax) {
  const bytes = asBuffer(request, "Offer 请求");
  if (bytes.length < 8 || bytes.length > NasFrameTransferCeil) {
    return rejected(NasStatusBadArgument);
  }
  if (!Number.isInteger(replyMax) || replyMax < 0 || replyMax > NasFrameTransferCeil) {
    return rejected(NasStatusBadArgument);
  }
  const verb = bytes[0];
  const mode = bytes[1];
  const start = bytes.readUInt32LE(2);
  const span = bytes.readUInt16LE(6);
  if (verb === NasVerbWrite) {
    const data = bytes.subarray(8);
    if (span < 1 || span > NasHandleMax || data.length > NasFrameTransferCeil) {
      return rejected(data.length > NasFrameTransferCeil ? NasStatusTooLong : NasStatusBadHandle);
    }
    return {
      status: NasStatusOk,
      verb,
      request: { ...emptyRequest(), op: "write", handle: span, offset: start, length: data.length, dataBytes: data },
    };
  }
  if (verb === NasVerbWrite64) {
    if (bytes.length < 16 || bytes[1] !== 0 || bytes.readUInt32LE(2) !== 0) {
      return rejected(NasStatusBadArgument);
    }
    const handle = bytes.readUInt16LE(6);
    if (handle < 1 || handle > NasHandleMax) {
      return rejected(NasStatusBadHandle);
    }
    const offset = bytes.readBigUInt64LE(8);
    if (offset > MaxSafeOffset) {
      return rejected(NasStatusBadArgument);
    }
    const data = bytes.subarray(16);
    if (data.length > NasFrameTransferCeil) {
      return rejected(NasStatusTooLong);
    }
    return {
      status: NasStatusOk,
      verb,
      request: { ...emptyRequest(), op: "write", handle, offset: Number(offset), length: data.length, dataBytes: data },
    };
  }
  if (verb === NasVerbRelease) {
    if (bytes.length !== 8 || start < 1) {
      return rejected(NasStatusBadArgument);
    }
    return { status: NasStatusOk, verb, request: { ...emptyRequest(), op: "release", snapshot: start } };
  }
  if (verb === NasVerbList) {
    /* List64: bytes 0..21 are fixed (verb/mode, u64 snapshot, u64 cursor, u32 limit);
       then the counted path. Reply header is 25 B (snapshot u64, next u64, total u64, end u8). */
    if (bytes.length < 24 || bytes[1] !== 0) {
      return rejected(NasStatusBadArgument);
    }
    const snapshot = bytes.readBigUInt64LE(2);
    const cursor = bytes.readBigUInt64LE(10);
    const limit = bytes.readUInt32LE(18);
    if (snapshot > MaxSafeOffset || cursor > MaxSafeOffset) {
      return rejected(NasStatusBadArgument);
    }
    if (limit > NasFrameTransferCeil - 25) {
      return rejected(NasStatusTooLong);
    }
    const first = takePath(bytes, 22);
    if (first === null) {
      return rejected(NasStatusBadName);
    }
    if (first.next !== bytes.length) {
      return rejected(NasStatusBadArgument);
    }
    if (limit + 25 > replyMax) {
      return rejected(NasStatusTooLong);
    }
    return {
      status: NasStatusOk,
      verb,
      request: {
        ...emptyRequest(),
        op: "list",
        path: first.text,
        snapshot: Number(snapshot),
        cursor: Number(cursor),
        limit,
      },
    };
  }
  if (verb === NasVerbStatx || verb === NasVerbListxattr) {
    const first = takePath(bytes, 8);
    if (first === null) return rejected(NasStatusBadName);
    if (first.next !== bytes.length) return rejected(NasStatusBadArgument);
    return {
      status: NasStatusOk,
      verb,
      request: {
        ...emptyRequest(),
        op: verb === NasVerbStatx ? "statx" : "listxattr",
        path: first.text,
      },
    };
  }
  if (verb === NasVerbGetxattr || verb === NasVerbSetxattr || verb === NasVerbRemovexattr) {
    const first = takePath(bytes, 8);
    if (first === null) return rejected(NasStatusBadName);
    const second = takePath(bytes, first.next);
    if (second === null) return rejected(NasStatusBadName);
    if (verb === NasVerbGetxattr || verb === NasVerbRemovexattr) {
      if (second.next !== bytes.length) return rejected(NasStatusBadArgument);
      return {
        status: NasStatusOk,
        verb,
        request: {
          ...emptyRequest(),
          op: verb === NasVerbGetxattr ? "getxattr" : "removexattr",
          path: first.text,
          name: second.text,
        },
      };
    }
    const data = bytes.subarray(second.next);
    if (data.length > NasFrameTransferCeil) return rejected(NasStatusTooLong);
    return {
      status: NasStatusOk,
      verb,
      request: {
        ...emptyRequest(),
        op: "setxattr",
        path: first.text,
        name: second.text,
        dataBytes: data,
      },
    };
  }
  const withPath = verb === NasVerbStat
    || verb === NasVerbStat64
    || verb === NasVerbOpen
    || verb === NasVerbMkdir
    || verb === NasVerbRemove
    || verb === NasVerbRename
    || verb === NasVerbReaddir
    || verb === NasVerbUtime
    || verb === NasVerbMeta;
  if (withPath) {
    const first = takePath(bytes, 8);
    if (first === null) {
      return rejected(NasStatusBadName);
    }
    if (verb === NasVerbUtime) {
      if (first.next + 16 !== bytes.length) {
        return rejected(NasStatusBadArgument);
      }
      const atime = signed64(bytes, first.next);
      const mtime = signed64(bytes, first.next + 8);
      if (atime === null || mtime === null) {
        return rejected(NasStatusBadArgument);
      }
      return {
        status: NasStatusOk,
        verb,
        request: { ...emptyRequest(), op: "utime", path: first.text, from: first.text, offset: atime, length: mtime },
      };
    }
    if (verb === NasVerbMeta) {
      if (first.next + 12 !== bytes.length) {
        return rejected(NasStatusBadArgument);
      }
      return {
        status: NasStatusOk,
        verb,
        request: {
          ...emptyRequest(),
          op: "meta",
          path: first.text,
          from: first.text,
          mode: bytes.readUInt32LE(first.next),
          offset: bytes.readUInt32LE(first.next + 4),
          length: bytes.readUInt32LE(first.next + 8),
        },
      };
    }
    if (verb === NasVerbRename) {
      const second = takePath(bytes, first.next);
      if (second === null) {
        return rejected(NasStatusBadName);
      }
      if (second.next !== bytes.length) {
        return rejected(NasStatusBadName);
      }
      return {
        status: NasStatusOk,
        verb,
        request: { ...emptyRequest(), op: "rename", path: first.text, from: first.text, to: second.text },
      };
    }
    if (first.next !== bytes.length) {
      return rejected(NasStatusBadArgument);
    }
    if (verb === NasVerbOpen && (mode < NasModeRead || mode > NasModeAppend)) {
      return rejected(NasStatusBadArgument);
    }
    if (verb === NasVerbStat) {
      return { status: NasStatusOk, verb, request: { ...emptyRequest(), op: "stat", path: first.text } };
    }
    if (verb === NasVerbStat64) {
      return { status: NasStatusOk, verb, request: { ...emptyRequest(), op: "stat64", path: first.text } };
    }
    if (verb === NasVerbOpen) {
      return { status: NasStatusOk, verb, request: { ...emptyRequest(), op: "open", path: first.text, mode } };
    }
    if (verb === NasVerbMkdir) {
      return { status: NasStatusOk, verb, request: { ...emptyRequest(), op: "mkdir", path: first.text } };
    }
    if (verb === NasVerbRemove) {
      return { status: NasStatusOk, verb, request: { ...emptyRequest(), op: "remove", path: first.text } };
    }
    const readLimit = span === 0 ? replyMax : span;
    if (readLimit < 1 || readLimit > NasFrameTransferCeil) {
      return rejected(NasStatusTooLong);
    }
    return {
      status: NasStatusOk,
      verb,
      request: { ...emptyRequest(), op: "readdir", path: first.text, index: start, limit: readLimit },
    };
  }
  if (verb === NasVerbSpace) {
    if (bytes.length !== 8) {
      return rejected(NasStatusBadArgument);
    }
    return { status: NasStatusOk, verb, request: { ...emptyRequest(), op: "space" } };
  }
  if (verb === NasVerbClose) {
    if (bytes.length !== 8) {
      return rejected(NasStatusBadArgument);
    }
    if (start < 1 || start > NasHandleMax) {
      return rejected(NasStatusBadHandle);
    }
    return {
      status: NasStatusOk,
      verb,
      request: { ...emptyRequest(), op: "close", handle: start },
    };
  }
  return rejected(NasStatusBadArgument);
}

function badReply(message) {
  return new NasFrameError(NasStatusIo, message);
}

/**
 * 把服务答复收成 Offer 应答正文，逐项对齐 NasRuntime.ts 原来的 replyBytes。
 * 查看 25 个八位组，打开 2 个，列目录是记录本身，其余成功操作没有正文。
 */
export function encodeOfferReply(verb, reply) {
  if (typeof reply !== "object" || reply === null) {
    throw badReply("答复不是对象");
  }
  if (verb === NasVerbStatx) {
    if (reply.kind !== KindFile && reply.kind !== KindDirectory) {
      throw badReply("查看的种类不对");
    }
    if (!Number.isSafeInteger(reply.size) || reply.size < 0 || reply.size > 1099511627776) {
      throw badReply("查看的大小不对");
    }
    const stamp = typeof reply.mtimeNs === "bigint"
      ? reply.mtimeNs
      : Number.isSafeInteger(reply.mtime)
        ? BigInt(reply.mtime) * 1000000n
        : null;
    if (stamp === null || stamp < -9223372036854775808n || stamp > 9223372036854775807n) {
      throw badReply("查看的修改时间不是有符号纳秒");
    }
    if (!Number.isSafeInteger(reply.mode) || reply.mode < 0 || reply.mode > 0o7777
      || !Number.isSafeInteger(reply.uid) || reply.uid < 0 || reply.uid > 0xffffffff
      || !Number.isSafeInteger(reply.gid) || reply.gid < 0 || reply.gid > 0xffffffff
      || !Number.isSafeInteger(reply.dev) || reply.dev < 0 || reply.dev > 0xffffffff
      || !Number.isSafeInteger(reply.ino) || reply.ino < 1 || !Number.isSafeInteger(reply.generation ?? 1)
      || !Number.isSafeInteger(reply.nlink) || reply.nlink < 1 || reply.nlink > 0xffffffff) {
      throw badReply("查看的扩展元数据不对");
    }
    const context = typeof reply.context === "string" ? reply.context : "";
    const contextBytes = Buffer.from(context, "utf8");
    if (contextBytes.length > 255) throw badReply("安全上下文过长");
    const bytes = Buffer.alloc(320);
    bytes[0] = reply.kind;
    bytes.writeBigUInt64LE(BigInt(reply.size), 8);
    bytes.writeBigInt64LE(stamp, 16);
    bytes.writeUInt32LE(reply.mode, 24);
    bytes.writeUInt32LE(reply.uid, 28);
    bytes.writeUInt32LE(reply.gid, 32);
    bytes.writeUInt32LE(reply.dev, 36);
    bytes.writeBigUInt64LE(BigInt(reply.ino), 40);
    bytes.writeUInt32LE(reply.nlink, 48);
    bytes.writeBigUInt64LE(BigInt(reply.generation ?? 1), 52);
    bytes.writeUInt16LE(contextBytes.length, 60);
    contextBytes.copy(bytes, 64);
    return bytes;
  }
  if (verb === NasVerbGetxattr || verb === NasVerbListxattr) {
    if (!(reply.dataBytes instanceof Uint8Array)) {
      throw badReply("扩展属性没有数据");
    }
    return Buffer.from(reply.dataBytes.buffer, reply.dataBytes.byteOffset, reply.dataBytes.byteLength);
  }
  if (verb === NasVerbSetxattr || verb === NasVerbRemovexattr) {
    return Buffer.alloc(0);
  }
  if (verb === NasVerbStat64) {
    if (reply.kind !== KindFile && reply.kind !== KindDirectory) {
      throw badReply("查看的种类不对");
    }
    if (!Number.isSafeInteger(reply.size) || reply.size < 0 || reply.size > 1099511627776) {
      throw badReply("查看的大小不在 1 TiB 内");
    }
    const stamp = typeof reply.mtimeNs === "bigint"
      ? reply.mtimeNs
      : Number.isSafeInteger(reply.mtime)
        ? BigInt(reply.mtime) * 1000000n
        : null;
    if (stamp === null || stamp < -9223372036854775808n || stamp > 9223372036854775807n) {
      throw badReply("查看的修改时间不是有符号纳秒");
    }
    if (!Number.isSafeInteger(reply.mode) || reply.mode < 0 || reply.mode > 0xffffffff
      || !Number.isSafeInteger(reply.uid) || reply.uid < 0 || reply.uid > 0xffffffff
      || !Number.isSafeInteger(reply.gid) || reply.gid < 0 || reply.gid > 0xffffffff) {
      throw badReply("查看的权限或属主不对");
    }
    const bytes = Buffer.alloc(29);
    bytes[0] = reply.kind;
    bytes.writeBigUInt64LE(BigInt(reply.size), 1);
    bytes.writeBigInt64LE(stamp, 9);
    bytes.writeUInt32LE(reply.mode, 17);
    bytes.writeUInt32LE(reply.uid, 21);
    bytes.writeUInt32LE(reply.gid, 25);
    return bytes;
  }
  if (verb === NasVerbStat) {
    if (reply.kind !== KindFile && reply.kind !== KindDirectory) {
      throw badReply("查看的种类不对");
    }
    if (!Number.isInteger(reply.size) || reply.size < 0 || reply.size > 0xffffffff) {
      throw badReply("查看的大小不对");
    }
    if (!Number.isSafeInteger(reply.mtime)) {
      throw badReply("查看的修改时间不是安全整数");
    }
    if (!Number.isSafeInteger(reply.mode) || reply.mode < 0 || reply.mode > 0xffffffff
      || !Number.isSafeInteger(reply.uid) || reply.uid < 0 || reply.uid > 0xffffffff
      || !Number.isSafeInteger(reply.gid) || reply.gid < 0 || reply.gid > 0xffffffff) {
      throw badReply("查看的权限或属主不对");
    }
    const bytes = Buffer.alloc(25);
    bytes[0] = reply.kind;
    bytes.writeUInt32LE(reply.size, 1);
    bytes.writeBigInt64LE(BigInt(reply.mtime), 5);
    bytes.writeUInt32LE(reply.mode, 13);
    bytes.writeUInt32LE(reply.uid, 17);
    bytes.writeUInt32LE(reply.gid, 21);
    return bytes;
  }
  if (verb === NasVerbOpen) {
    if (!Number.isInteger(reply.handle) || reply.handle < 1 || reply.handle > NasHandleMax) {
      throw badReply("打开的句柄不对");
    }
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16LE(reply.handle, 0);
    return bytes;
  }
  if (verb === NasVerbWrite || verb === NasVerbWrite64) {
    if (!Number.isSafeInteger(reply.length) || reply.length < 0 || reply.length > 0xffffffff) {
      throw badReply("写入长度不是安全整数");
    }
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(BigInt(reply.length), 0);
    return bytes;
  }
  if (verb === NasVerbClose
    || verb === NasVerbMkdir
    || verb === NasVerbRemove
    || verb === NasVerbRename
    || verb === NasVerbUtime
    || verb === NasVerbMeta
    || verb === NasVerbRelease) {
    return Buffer.alloc(0);
  }
  if (verb === NasVerbList) {
    if (!Number.isSafeInteger(reply.snapshot) || reply.snapshot < 1
        || !Number.isSafeInteger(reply.next) || reply.next < 0
        || !Number.isSafeInteger(reply.total) || reply.total < 0
        || (reply.end !== 0 && reply.end !== 1)) {
      throw badReply("列快照的头不对");
    }
    if (!(reply.dataBytes instanceof Uint8Array)) {
      throw badReply("列快照没有数据");
    }
    const body = Buffer.from(reply.dataBytes.buffer, reply.dataBytes.byteOffset, reply.dataBytes.byteLength);
    const bytes = Buffer.alloc(25 + body.length);
    bytes.writeBigUInt64LE(BigInt(reply.snapshot), 0);
    bytes.writeBigUInt64LE(BigInt(reply.next), 8);
    bytes.writeBigUInt64LE(BigInt(reply.total), 16);
    bytes[24] = reply.end;
    body.copy(bytes, 25);
    return bytes;
  }
  if (verb === NasVerbSpace) {
    if (!Number.isSafeInteger(reply.size) || !Number.isSafeInteger(reply.length)) {
      throw badReply("空间数不是安全整数");
    }
    const bytes = Buffer.alloc(16);
    bytes.writeBigInt64LE(BigInt(reply.size), 0);
    bytes.writeBigInt64LE(BigInt(reply.length), 8);
    return bytes;
  }
  if (verb === NasVerbReaddir) {
    if (!(reply.dataBytes instanceof Uint8Array)) {
      throw badReply("列目录没有数据");
    }
    const bytes = Buffer.from(reply.dataBytes.buffer, reply.dataBytes.byteOffset, reply.dataBytes.byteLength);
    if (!Number.isInteger(reply.length) || reply.length < 0 || bytes.length !== reply.length) {
      throw badReply("列目录长度与数据不符");
    }
    return bytes;
  }
  throw badReply("未知的 Offer 动词");
}
