/**
 * ZXD2 的参考统一传输流控模型。
 *
 * 控制队列 0 与数据队列 1..8 独立；数据项可按批提交（批描述符 + 累计门铃语义），
 * 接受前整表做结构预检，信用不足只接受前缀。每项有绝对期限、不可撤销 started
 * 阶段与唯一终态；取消/超时只对尚未 started 的项生效，已 started 的取消回 BUSY
 * 并等真实结果。终态释放 flightBytes/segments，回收 CQ 才归还队列槽位。
 */

export const Zxd2TransferBytes = 536870912;
export const Zxd2Segments = 4096;
export const Zxd2Queues = 8;
export const Zxd2Depth = 256;
export const Zxd2FlightBytes = 1073741824;

export const Zxd2StatusOk = 0;
export const Zxd2StatusInvalid = 1;
export const Zxd2StatusUnsupported = 2;
export const Zxd2StatusAgain = 7;
export const Zxd2StatusBusy = 8;
export const Zxd2StatusNotFound = 10;
export const Zxd2StatusSmall = 11;
export const Zxd2StatusCancelled = 12;
export const Zxd2StatusTimeout = 13;

export class Zxd2FlowError extends Error {
  constructor(message) {
    super(message);
    this.name = "Zxd2FlowError";
  }
}

function positive(value, name, max) {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new Zxd2FlowError(`${name} is outside 0..${String(max)}`);
  }
  return value;
}

function safeTag(value, name = "tag") {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Zxd2FlowError(`${name} must be a positive safe integer`);
  }
  return value;
}

function u64ns(value, name = "deadline") {
  if (value === undefined || value === null) {
    return 0n;
  }
  const out = typeof value === "bigint"
    ? value
    : Number.isSafeInteger(value) && value >= 0
      ? BigInt(value)
      : null;
  if (out === null || out < 0n || out > 0xffffffffffffffffn) {
    throw new Zxd2FlowError(`${name} is outside u64`);
  }
  return out;
}

function terminal(state) {
  return state === "succeeded" || state === "failed" || state === "cancelled" || state === "timeout";
}

function stateOfStatus(status) {
  if (status === Zxd2StatusOk) return "succeeded";
  if (status === Zxd2StatusCancelled) return "cancelled";
  if (status === Zxd2StatusTimeout) return "timeout";
  return "failed";
}

/**
 * 建立一个端点级流控器。控制队列 0 只是保留号，不在这里计数；
 * 数据队列从 1 起。已接受的项不会因为后续缩容失败。
 */
export function createZxd2Flow(options = {}) {
  const queueCount = options.queues ?? Zxd2Queues;
  const depth = options.depth ?? Zxd2Depth;
  const transferBytes = options.transferBytes ?? Zxd2TransferBytes;
  const segmentsMax = options.segments ?? Zxd2Segments;
  const flightMax = options.flightBytes ?? Zxd2FlightBytes;
  if (!Number.isInteger(queueCount) || queueCount < 1) {
    throw new Zxd2FlowError("queues must be a positive integer");
  }
  if (!Number.isInteger(depth) || depth < 1) {
    throw new Zxd2FlowError("depth must be a positive integer");
  }
  positive(transferBytes, "transferBytes", 0xffffffffffffffff);
  positive(segmentsMax, "segments", 0xffffffffffffffff);
  positive(flightMax, "flightBytes", 0xffffffffffffffff);
  if (transferBytes === 0 || segmentsMax === 0 || flightMax === 0) {
    throw new Zxd2FlowError("capabilities must be positive");
  }

  const queues = Array.from({ length: queueCount + 1 }, () => ({
    items: new Map(),
    bytes: 0,
    segments: 0,
    nextTag: 1,
  }));
  let flightBytes = 0;
  let flightSegments = 0;
  let completed = 0;
  let copiedBytes = 0;

  function queueAt(queue) {
    if (!Number.isInteger(queue) || queue < 1 || queue > queueCount) {
      throw new Zxd2FlowError(`queue is outside 1..${String(queueCount)}`);
    }
    return queues[queue];
  }

  function find(queue, tag) {
    const target = queueAt(queue);
    if (!Number.isSafeInteger(tag) || tag < 1) {
      return null;
    }
    const item = target.items.get(tag);
    if (item === undefined) {
      return null;
    }
    return { target, item };
  }

  function releaseFlight(target, item) {
    if (item.flightReleased) {
      return;
    }
    target.bytes -= item.bytes;
    target.segments -= item.segments;
    flightBytes -= item.bytes;
    flightSegments -= item.segments;
    item.flightReleased = true;
  }

  function terminate(target, item, status, used = 0, timestamp = 0n) {
    if (terminal(item.state)) {
      return false;
    }
    item.state = stateOfStatus(status);
    item.status = status;
    item.used = used;
    item.timestamp = timestamp;
    releaseFlight(target, item);
    completed += 1;
    return true;
  }

  function submit(queue, bytes, segments = 1, submitOptions = {}) {
    const target = queueAt(queue);
    positive(bytes, "bytes", transferBytes);
    positive(segments, "segments", segmentsMax);
    if (bytes === 0 || segments === 0) {
      return null;
    }
    const deadline = u64ns(submitOptions.deadline ?? 0n);
    let tag;
    if (submitOptions.tag !== undefined) {
      tag = safeTag(submitOptions.tag);
      if (target.items.has(tag)) {
        throw new Zxd2FlowError("duplicate tag");
      }
    } else {
      tag = target.nextTag;
    }
    if (target.items.size >= depth) {
      /* 信用按 CQ 回收归还：terminal 项在 reap 前仍占槽位，控制面只释放 flight。 */
      return null;
    }
    if (flightBytes + bytes > flightMax) {
      return null;
    }
    if (flightSegments + segments > segmentsMax) {
      return null;
    }
    if (submitOptions.tag === undefined) {
      target.nextTag = target.nextTag >= 0xffffffff ? 1 : target.nextTag + 1;
    } else if (tag >= target.nextTag) {
      target.nextTag = tag >= 0xffffffff ? 1 : tag + 1;
    }
    const started = submitOptions.started === true;
    const item = {
      queue,
      tag,
      bytes,
      segments,
      deadline,
      state: started ? "started" : "pending",
      status: null,
      used: 0,
      timestamp: 0n,
      flightReleased: false,
    };
    target.items.set(tag, item);
    target.bytes += bytes;
    target.segments += segments;
    flightBytes += bytes;
    flightSegments += segments;
    return { queue, tag, bytes, segments, deadline, state: started ? "started" : "pending" };
  }

  /**
   * 一次门铃/批提交多个描述符。先整表做结构与重复 tag 预检，任何结构错误在
   * 接受前抛出；信用或队列不足只接受前缀并返回 remaining。
   */
  function submitBatch(queue, descriptors, batchOptions = {}) {
    queueAt(queue);
    if (!Array.isArray(descriptors)) {
      throw new Zxd2FlowError("batch descriptors must be an array");
    }
    const tags = new Set();
    const normalized = descriptors.map((descriptor, index) => {
      if (descriptor === null || typeof descriptor !== "object") {
        throw new Zxd2FlowError(`descriptor ${String(index)} is not an object`);
      }
      const bytes = descriptor.bytes ?? descriptor.inBytes ?? 0;
      const segments = descriptor.segments ?? 1;
      positive(bytes, `descriptor ${String(index)} bytes`, transferBytes);
      positive(segments, `descriptor ${String(index)} segments`, segmentsMax);
      if (bytes === 0 || segments === 0) {
        throw new Zxd2FlowError(`descriptor ${String(index)} must be non-empty`);
      }
      const deadline = u64ns(descriptor.deadline ?? batchOptions.deadline ?? 0n);
      const tag = descriptor.tag === undefined ? undefined : safeTag(descriptor.tag);
      if (tag !== undefined) {
        if (tags.has(tag)) {
          throw new Zxd2FlowError("duplicate tag inside batch");
        }
        tags.add(tag);
      }
      return { bytes, segments, deadline, ...(tag === undefined ? {} : { tag }) };
    });
    const accepted = [];
    let blockedBy = null;
    for (let index = 0; index < normalized.length; index += 1) {
      const descriptor = normalized[index];
      const ticket = submit(queue, descriptor.bytes, descriptor.segments, {
        ...(descriptor.tag === undefined ? {} : { tag: descriptor.tag }),
        deadline: descriptor.deadline,
        started: batchOptions.started === true,
      });
      if (ticket === null) {
        const target = queueAt(queue);
        if (target.items.size >= depth) {
          blockedBy = "depth";
        } else if (flightBytes + descriptor.bytes > flightMax) {
          blockedBy = "flightBytes";
        } else {
          blockedBy = "flightSegments";
        }
        break;
      }
      accepted.push(ticket);
    }
    return {
      accepted,
      count: accepted.length,
      remaining: descriptors.length - accepted.length,
      blockedBy,
      credits: Math.max(0, depth - queueAt(queue).items.size),
      flightBytes,
      flightSegments,
    };
  }

  function begin(queue, tag) {
    const found = find(queue, tag);
    if (found === null || terminal(found.item.state)) {
      return false;
    }
    if (found.item.state === "started") {
      return true;
    }
    found.item.state = "started";
    return true;
  }

  function finish(queue, tag, status, used = 0, timestamp = 0n) {
    const found = find(queue, tag);
    if (found === null) {
      return false;
    }
    const code = Number(status);
    if (!Number.isInteger(code) || code < 0 || code > 17) {
      return false;
    }
    const usedBytes = Number.isSafeInteger(used) && used >= 0 ? used : 0;
    const stamp = typeof timestamp === "bigint" ? timestamp : BigInt(Math.max(0, Math.trunc(Number(timestamp) || 0)));
    return terminate(found.target, found.item, code, usedBytes, stamp);
  }

  function complete(queue, tag) {
    return finish(queue, tag, Zxd2StatusOk, 0, 0n);
  }

  function cancelResult(queue, tag) {
    const found = find(queue, tag);
    if (found === null || terminal(found.item.state)) {
      return Zxd2StatusNotFound;
    }
    if (found.item.state === "started") {
      return Zxd2StatusBusy;
    }
    return terminate(found.target, found.item, Zxd2StatusCancelled, 0, 0n)
      ? Zxd2StatusOk
      : Zxd2StatusNotFound;
  }

  function cancel(queue, tag) {
    return cancelResult(queue, tag) === Zxd2StatusOk;
  }

  /** 到期绝对期限：只终止尚未 started 的 pending 项；返回本次超时数。 */
  function expire(nowNs) {
    const now = u64ns(nowNs, "nowNs");
    let expired = 0;
    for (let queue = 1; queue <= queueCount; queue += 1) {
      const target = queues[queue];
      for (const item of target.items.values()) {
        if (item.state === "pending" && item.deadline > 0n && item.deadline <= now) {
          if (terminate(target, item, Zxd2StatusTimeout, 0, now)) {
            expired += 1;
          }
        }
      }
    }
    return expired;
  }

  /** 当前已终结的项数（完成/失败/取消/超时），不消耗。 */
  function poll(queue) {
    const target = queueAt(queue);
    let ready = 0;
    for (const item of target.items.values()) {
      if (terminal(item.state)) ready += 1;
    }
    return ready;
  }

  /** 收走已经终结的项，返回收走的数量；可选只收到 tag<=upTo。 */
  function reap(queue, upTo = Number.MAX_SAFE_INTEGER) {
    const target = queueAt(queue);
    let count = 0;
    for (const [tag, item] of target.items) {
      if (terminal(item.state) && tag <= upTo) {
        target.items.delete(tag);
        count += 1;
      }
    }
    return count;
  }

  /** barrier 的已满足条件：目标队列中 tag <= through 的已接受项都已终结。 */
  function barrierReady(queue, through) {
    const target = queueAt(queue);
    for (const item of target.items.values()) {
      if (item.tag <= through && !terminal(item.state)) {
        return false;
      }
    }
    return true;
  }

  function stateOf(queue, tag) {
    const found = find(queue, tag);
    if (found === null) {
      return null;
    }
    return {
      state: found.item.state,
      status: found.item.status,
      deadline: found.item.deadline,
      terminal: terminal(found.item.state),
    };
  }

  /** 控制队列命令：不依赖数据队列信用，数据满时仍可执行并释放 flight。 */
  function controlPoll(queue) {
    queueAt(queue);
    return { status: Zxd2StatusOk, ready: poll(queue) };
  }

  function controlWait(queue, min) {
    queueAt(queue);
    if (!Number.isInteger(min) || min < 1 || min > depth) {
      throw new Zxd2FlowError("min must be in 1..depth");
    }
    const ready = poll(queue);
    return { status: ready >= min ? Zxd2StatusOk : Zxd2StatusAgain, ready };
  }

  function controlBarrier(queue, through) {
    queueAt(queue);
    if (!Number.isSafeInteger(through) || through < 0) {
      throw new Zxd2FlowError("through must be a non-negative safe integer");
    }
    return { status: barrierReady(queue, through) ? Zxd2StatusOk : Zxd2StatusAgain, ready: 1 };
  }

  function controlCancel(queue, tag) {
    return { status: cancelResult(queue, tag), ready: 0 };
  }

  function recordCopy(bytes) {
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      return;
    }
    copiedBytes += bytes;
  }

  function stats() {
    return {
      flightBytes,
      flightSegments,
      completed,
      copiedBytes,
      queues: queues.slice(1).map((target, index) => ({
        queue: index + 1,
        inflight: target.items.size,
        credits: Math.max(0, depth - target.items.size),
        bytes: target.bytes,
        segments: target.segments,
      })),
    };
  }

  return {
    submit,
    submitBatch,
    begin,
    finish,
    complete,
    cancel,
    cancelResult,
    expire,
    poll,
    reap,
    barrierReady,
    stateOf,
    controlPoll,
    controlWait,
    controlBarrier,
    controlCancel,
    recordCopy,
    stats,
  };
}
