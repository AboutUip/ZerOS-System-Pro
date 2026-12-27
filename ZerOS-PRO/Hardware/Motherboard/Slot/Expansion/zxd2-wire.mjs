/**
 * ZXD2 的线格式：96 B SQ、64 B CQ 和跨进程/网络的远端提交封装。
 *
 * 字段顺序按 Documents/Protocol/PhysicalHardware/Expansion/Wire.md。
 * 这个模块只做编码、解码和范围检查，不保存队列状态，也不做流控决定。
 */

export const Zxd2SqBytes = 96;
export const Zxd2CqBytes = 64;
export const Zxd2ControlQueue = 0;

export const Zxd2OpCancel = 1;
export const Zxd2OpBarrier = 2;
export const Zxd2OpPoll = 3;
export const Zxd2OpWait = 4;

const U64Max = 0xffffffffffffffffn;

export class Zxd2WireError extends Error {
  constructor(message) {
    super(message);
    this.name = "Zxd2WireError";
  }
}

function u64(value, name) {
  const out = typeof value === "bigint" ? value : Number.isSafeInteger(value) ? BigInt(value) : null;
  if (out === null || out < 0n || out > U64Max) {
    throw new Zxd2WireError(`${name} 不在 u64 范围内`);
  }
  return out;
}

function positive(value, name) {
  const out = u64(value, name);
  if (out === 0n) {
    throw new Zxd2WireError(`${name} 必须为正`);
  }
  return out;
}

function asBuffer(value, name) {
  if (!(value instanceof Uint8Array)) {
    throw new Zxd2WireError(`${name} 不是八位组数组`);
  }
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

function readU64(bytes, at, name) {
  if (at < 0 || at + 8 > bytes.length) {
    throw new Zxd2WireError(`${name} 被截断`);
  }
  return bytes.readBigUInt64LE(at);
}

/** 把 12 个字写成 96 B SQ。 */
export function encodeSq(entry) {
  const bytes = Buffer.alloc(Zxd2SqBytes);
  bytes.writeBigUInt64LE(positive(entry.endpoint, "endpoint"), 0);
  bytes.writeBigUInt64LE(positive(entry.generation, "generation"), 8);
  bytes.writeBigUInt64LE(u64(entry.queue, "queue"), 16);
  bytes.writeBigUInt64LE(positive(entry.tag, "tag"), 24);
  bytes.writeBigUInt64LE(u64(entry.op, "op"), 32);
  bytes.writeBigUInt64LE(u64(entry.object ?? 0n, "object"), 40);
  bytes.writeBigUInt64LE(u64(entry.inPtr ?? 0n, "inPtr"), 48);
  bytes.writeBigUInt64LE(u64(entry.inCount ?? 0n, "inCount"), 56);
  bytes.writeBigUInt64LE(u64(entry.outPtr ?? 0n, "outPtr"), 64);
  bytes.writeBigUInt64LE(u64(entry.outCount ?? 0n, "outCount"), 72);
  bytes.writeBigUInt64LE(u64(entry.deadline ?? 0n, "deadline"), 80);
  bytes.writeBigUInt64LE(u64(entry.reply ?? 0n, "reply"), 88);
  return bytes;
}

export function decodeSq(payload) {
  const bytes = asBuffer(payload, "SQ");
  if (bytes.length !== Zxd2SqBytes) {
    throw new Zxd2WireError("SQ 不是 96 个八位组");
  }
  return {
    endpoint: readU64(bytes, 0, "endpoint"),
    generation: readU64(bytes, 8, "generation"),
    queue: readU64(bytes, 16, "queue"),
    tag: readU64(bytes, 24, "tag"),
    op: readU64(bytes, 32, "op"),
    object: readU64(bytes, 40, "object"),
    inPtr: readU64(bytes, 48, "inPtr"),
    inCount: readU64(bytes, 56, "inCount"),
    outPtr: readU64(bytes, 64, "outPtr"),
    outCount: readU64(bytes, 72, "outCount"),
    deadline: readU64(bytes, 80, "deadline"),
    reply: readU64(bytes, 88, "reply"),
  };
}

/** 把 8 个字写成 64 B CQ。 */
export function encodeCq(entry) {
  const bytes = Buffer.alloc(Zxd2CqBytes);
  bytes.writeBigUInt64LE(positive(entry.endpoint, "endpoint"), 0);
  bytes.writeBigUInt64LE(positive(entry.generation, "generation"), 8);
  bytes.writeBigUInt64LE(u64(entry.queue, "queue"), 16);
  bytes.writeBigUInt64LE(positive(entry.tag, "tag"), 24);
  bytes.writeBigUInt64LE(u64(entry.status, "status"), 32);
  bytes.writeBigUInt64LE(u64(entry.used ?? 0n, "used"), 40);
  bytes.writeBigUInt64LE(u64(entry.detail ?? 0n, "detail"), 48);
  bytes.writeBigUInt64LE(u64(entry.timestamp, "timestamp"), 56);
  return bytes;
}

export function decodeCq(payload) {
  const bytes = asBuffer(payload, "CQ");
  if (bytes.length !== Zxd2CqBytes) {
    throw new Zxd2WireError("CQ 不是 64 个八位组");
  }
  return {
    endpoint: readU64(bytes, 0, "endpoint"),
    generation: readU64(bytes, 8, "generation"),
    queue: readU64(bytes, 16, "queue"),
    tag: readU64(bytes, 24, "tag"),
    status: readU64(bytes, 32, "status"),
    used: readU64(bytes, 40, "used"),
    detail: readU64(bytes, 48, "detail"),
    timestamp: readU64(bytes, 56, "timestamp"),
  };
}

/**
 * 远端提交：u64 总字节数（不含自身）、96 B SQ、inCount 个输入长度、
 * outCount 个输出容量、紧接实际输入。本地指针与 reply 必须为零。
 */
export function encodeRemoteSubmit(entry, inputs = [], outputs = []) {
  if (!Array.isArray(inputs) || !Array.isArray(outputs)) {
    throw new Zxd2WireError("输入或输出不是数组");
  }
  if (entry.inPtr !== undefined && u64(entry.inPtr, "inPtr") !== 0n) {
    throw new Zxd2WireError("远端提交不能带 inPtr");
  }
  if (entry.outPtr !== undefined && u64(entry.outPtr, "outPtr") !== 0n) {
    throw new Zxd2WireError("远端提交不能带 outPtr");
  }
  if (entry.reply !== undefined && u64(entry.reply, "reply") !== 0n) {
    throw new Zxd2WireError("远端提交不能带 reply");
  }
  const sq = encodeSq({ ...entry, inPtr: 0n, outPtr: 0n, reply: 0n, inCount: inputs.length, outCount: outputs.length });
  const bodies = inputs.map((value, index) => asBuffer(value, `输入 ${String(index)}`));
  const lengths = bodies.map((body) => BigInt(body.length));
  const capacities = outputs.map((value, index) => u64(value, `输出容量 ${String(index)}`));
  const bodyBytes = Zxd2SqBytes
    + lengths.length * 8
    + capacities.length * 8
    + bodies.reduce((total, body) => total + body.length, 0);
  const bytes = Buffer.alloc(8 + bodyBytes);
  bytes.writeBigUInt64LE(BigInt(bodyBytes), 0);
  sq.copy(bytes, 8);
  let at = 8 + Zxd2SqBytes;
  for (const length of lengths) {
    bytes.writeBigUInt64LE(length, at);
    at += 8;
  }
  for (const capacity of capacities) {
    bytes.writeBigUInt64LE(capacity, at);
    at += 8;
  }
  for (const body of bodies) {
    body.copy(bytes, at);
    at += body.length;
  }
  return bytes;
}

export function decodeRemoteSubmit(payload) {
  const bytes = asBuffer(payload, "远端提交");
  if (bytes.length < 8 + Zxd2SqBytes) {
    throw new Zxd2WireError("远端提交太短");
  }
  const total = readU64(bytes, 0, "总字节数");
  if (total !== BigInt(bytes.length - 8)) {
    throw new Zxd2WireError("总字节数与实际长度不符");
  }
  const sq = decodeSq(bytes.subarray(8, 8 + Zxd2SqBytes));
  const inCount = Number(sq.inCount);
  const outCount = Number(sq.outCount);
  if (!Number.isSafeInteger(inCount) || !Number.isSafeInteger(outCount) || inCount > 4096 || outCount > 4096) {
    throw new Zxd2WireError("向量表条数超出范围");
  }
  let at = 8 + Zxd2SqBytes;
  const lengths = [];
  for (let index = 0; index < inCount; index += 1) {
    lengths.push(readU64(bytes, at, `输入长度 ${String(index)}`));
    at += 8;
  }
  const capacities = [];
  for (let index = 0; index < outCount; index += 1) {
    capacities.push(readU64(bytes, at, `输出容量 ${String(index)}`));
    at += 8;
  }
  const inputs = [];
  for (const length of lengths) {
    if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Zxd2WireError("输入长度超过安全整数");
    }
    const size = Number(length);
    if (at + size > bytes.length) {
      throw new Zxd2WireError("输入被截断");
    }
    inputs.push(bytes.subarray(at, at + size));
    at += size;
  }
  if (at !== bytes.length) {
    throw new Zxd2WireError("远端提交尾部有多余字节");
  }
  return { sq, inputs, capacities };
}

/** 远端响应：64 B CQ 加 used 个八位组结果。 */
export function encodeRemoteCompletion(cq, result = Buffer.alloc(0)) {
  const body = asBuffer(result, "结果");
  const head = encodeCq({ ...cq, used: BigInt(body.length) });
  return Buffer.concat([head, body]);
}

export function decodeRemoteCompletion(payload) {
  const bytes = asBuffer(payload, "远端响应");
  if (bytes.length < Zxd2CqBytes) {
    throw new Zxd2WireError("远端响应不到 64 B");
  }
  const cq = decodeCq(bytes.subarray(0, Zxd2CqBytes));
  const used = Number(cq.used);
  if (!Number.isSafeInteger(used) || used < 0 || Zxd2CqBytes + used !== bytes.length) {
    throw new Zxd2WireError("CQ 的 used 与实际结果长度不符");
  }
  return { cq, result: bytes.subarray(Zxd2CqBytes) };
}

/** 全机单调纳秒。只用于 CQ timestamp，不参与期限计算。 */
export function monotonicNanoseconds() {
  return process.hrtime.bigint();
}
