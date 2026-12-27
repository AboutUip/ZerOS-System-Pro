/**
 * 客根下的文件树。
 * 状态码与 ZNP2 一致：0 成功，2 没有，3 不是目录，4 是目录，5 句柄不行，
 * 6 名字非法，7 超出上界，8 内部失败，11 已存在，12 目录非空，13 参数不行。
 * 客路径 `/` 就是调用者给出的根目录，不是宿主操作系统的根。
 */

import { promises as fs } from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

const PathMax = 8192;
/* Protocol transfer ceiling: one read reply or write request payload may reach 512 MiB.
   call() below serializes store calls through callQueue, so at most one request-owned
   transient buffer of this ceiling is live at a time; reads tighten `wanted` to the
   current host file size first and writes reuse the received Uint8Array view. */
const TransferCeil = 536870912;
const HandleMax = 4096;
const SnapshotMax = 4096;
const FileBytesMax = 1099511627776;


const StatusOk = 0;
const StatusNotFound = 2;
const StatusNotDirectory = 3;
const StatusIsDirectory = 4;
const StatusBadHandle = 5;
const StatusBadName = 6;
const StatusTooLong = 7;
const StatusIo = 8;
const StatusExists = 11;
const StatusNotEmpty = 12;
const StatusBadArgument = 13;
const StatusStale = 14;

/** 诊断开关：设 ZEROS_NAS_LOG_READS=1 时把每次读的句柄、偏移、长度打到 stderr。 */
const LogReads = process.env.ZEROS_NAS_LOG_READS === "1";
const LogWrites = process.env.ZEROS_NAS_LOG_WRITES === "1";

const KindFile = 1;
const KindDirectory = 2;

function emptyReply(status) {
  return { status, kind: 0, size: 0, handle: 0, name: "", length: 0, mtime: 0, mode: 0, uid: 0, gid: 0, snapshot: 0, next: 0, end: 0 };
}

/** 目录名清单的稳定摘要。快照跨服务重启只存摘要，不存十万个名字。 */
function namesDigest(names) {
  const hash = crypto.createHash("sha256");
  for (const name of names) {
    const bytes = Buffer.from(name);
    hash.update(`${String(bytes.length)}:`);
    hash.update(bytes);
    hash.update(";");
  }
  return hash.digest("hex");
}

/**
 * 宿主 mtimeMs 收成整数毫秒。小数朝 0 丢掉。
 * 不是有限数，或不是 JavaScript 能精确保存的整数时，调用方按内部失败处理。
 */
/**
 * ZNP2 的 modified 是 Unix 有符号纳秒。Node 默认 Stats 不带 mtimeNs，
 * 这里用 bigint 统计收一次，字段再收成 Number 供旧路径使用。
 */
function hostStats(raw) {
  return {
    mtimeNs: raw.mtimeNs,
    mtimeMs: Number(raw.mtimeNs / 1000000n),
    size: Number(raw.size),
    mode: Number(raw.mode),
    uid: Number(raw.uid),
    gid: Number(raw.gid),
    isFile: () => raw.isFile(),
    isDirectory: () => raw.isDirectory(),
    isSymbolicLink: () => raw.isSymbolicLink(),
  };
}

async function statHost(target) {
  return hostStats(await fs.lstat(target, { bigint: true }));
}

async function hostStamp(target) {
  return (await fs.stat(target, { bigint: true })).mtimeNs;
}

/* NTFS refreshes a directory's modification stamp on a coarse clock tick, so
   two directory mutations inside the same tick can share one stamp. A freshly
   created snapshot waits one tick past its stamp before it trusts mtime alone;
   any later mutation then gets a strictly different stamp. */
const SnapshotSettleNs = 4000000n;
async function waitPastStamp(stamp) {
  if (typeof stamp !== "bigint") return;
  const target = stamp + SnapshotSettleNs;
  for (;;) {
    const now = BigInt(Date.now()) * 1000000n;
    if (now >= target) return;
    const remaining = Number((target - now + 999999n) / 1000000n);
    await new Promise((resolve) => setTimeout(resolve, remaining > 10 ? 10 : remaining));
  }
}

function wholeMillis(info) {
  const ms = info.mtimeMs;
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    return null;
  }
  const whole = Math.trunc(ms);
  if (!Number.isSafeInteger(whole)) {
    return null;
  }
  return whole;
}

/**
 * ZNP2 的 modified 是 Unix 有符号纳秒。Node 的 mtimeNs 是 BigInt，不能收成 Number。
 * 宿主不提供 mtimeNs 时才退回毫秒并乘 10^6，保持旧路径可读。
 */
function wholeNanoseconds(info) {
  const ns = info.mtimeNs;
  if (typeof ns === "bigint") {
    if (ns < -9223372036854775808n || ns > 9223372036854775807n) {
      return null;
    }
    return ns;
  }
  const ms = wholeMillis(info);
  return ms === null ? null : BigInt(ms) * 1000000n;
}

/**
 * 宿主目录在 Windows 上通常没有执行位；侧车没写 mode 时补成 0755，
 * 否则非 root 客体连 /home、/etc 都走不进去。
 */
function unixMode(info, target = "") {
  const mode = info.mode & 0o777;
  if (info.isDirectory()) {
    return (mode & 0o111) === 0 ? 0o755 : mode;
  }
  /* Windows 宿主文件没有执行位；/bin、/os、/app、/kernel、/drivers 下的
     文件按可执行程序对待，否则非 root 客体无法启动它们。 */
  const normalized = target.split("\\").join("/");
  if ((mode & 0o111) === 0 && /\/(bin|os|app|kernel|drivers)\//.test(normalized)) {
    return 0o755;
  }
  return mode;
}

function mapError(error) {
  const code = typeof error === "object" && error !== null ? error.code : "";
  if (code === "ENOENT") {
    return StatusNotFound;
  }
  if (code === "ENOTDIR") {
    return StatusNotDirectory;
  }
  if (code === "EISDIR") {
    return StatusIsDirectory;
  }
  if (code === "EEXIST") {
    return StatusExists;
  }
  if (code === "ENOTEMPTY") {
    return StatusNotEmpty;
  }
  if (code === "EINVAL" || code === "ENAMETOOLONG") {
    return StatusBadName;
  }
  /* 权限拒绝、只读介质、配额与磁盘写满都按设备内部失败返回，绝不伪报成功。 */
  if (code === "EACCES" || code === "EPERM" || code === "EROFS"
      || code === "ENOSPC" || code === "EDQUOT" || code === "EIO") {
    return StatusIo;
  }
  return StatusIo;
}

/**
 * 把客路径折进根目录。
 * `..` 不能离开根。`\` 和 `:` 是非法名字，避免宿主路径把它们当成分隔符。
 */
function resolveGuest(root, guestPath) {
  if (typeof guestPath !== "string") {
    return { status: StatusBadArgument };
  }
  const encoded = Buffer.from(guestPath, "utf8");
  if (encoded.length > PathMax) {
    return { status: StatusTooLong };
  }
  if (guestPath.includes("\0") || guestPath.includes("\\") || guestPath.includes(":")) {
    return { status: StatusBadName };
  }
  const parts = [];
  for (const segment of guestPath.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (parts.length === 0) {
        return { status: StatusBadName };
      }
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  const target = path.resolve(root, ...parts);
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return { status: StatusBadName };
  }
  return { path: target };
}

/* ZNP2 路径段逐级检查：任何已存在路径段是符号链接/重解析点就拒绝，
   避免宿主中间链接把客路径带出客根。缺失的尾段留给后续创建处理。 */
async function checkPathChain(root, target) {
  const relative = path.relative(root, target);
  if (relative === "") {
    return { status: StatusOk, info: null };
  }
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return { status: StatusBadName, info: null };
  }
  const segments = relative.split(path.sep);
  const prefixes = [];
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    prefixes.push(current);
  }
  /* Validate every path prefix in one threadpool batch; the final lstat result
     doubles as the metadata lookup for stat/open/list callers. */
  const settled = await Promise.all(prefixes.map(async (prefix) => {
    try {
      return { ok: true, info: await fs.lstat(prefix, { bigint: true }) };
    } catch (error) {
      return { ok: false, error };
    }
  }));
  let finalInfo = null;
  for (let index = 0; index < settled.length; index += 1) {
    const item = settled[index];
    if (item.ok !== true) {
      const error = item.error;
      if (typeof error === "object" && error !== null && error.code === "ENOENT") {
        return { status: StatusOk, info: null };
      }
      return { status: mapError(error), info: null };
    }
    finalInfo = item.info;
    if (item.info.isSymbolicLink()) {
      return { status: StatusBadName, info: null };
    }
  }
  return { status: StatusOk, info: finalInfo };
}

async function look(target, known = null) {
  let info;
  if (known !== null) {
    info = hostStats(known);
  } else {
    try {
      info = await statHost(target);
    } catch (error) {
      return { status: mapError(error) };
    }
  }
  if (info.isSymbolicLink()) {
    return { status: StatusIo };
  }
  const mtime = wholeMillis(info);
  const mtimeNs = wholeNanoseconds(info);
  if (mtime === null || mtimeNs === null) {
    return { status: StatusIo };
  }
  if (info.isDirectory()) {
    return { status: StatusOk, kind: KindDirectory, size: 0, mtime, mtimeNs, mode: unixMode(info, target), uid: info.uid, gid: info.gid, info };
  }
  if (info.isFile()) {
    if (info.size > FileBytesMax) {
      return { status: StatusTooLong };
    }
    return { status: StatusOk, kind: KindFile, size: info.size, mtime, mtimeNs, mode: unixMode(info, target), uid: info.uid, gid: info.gid, info };
  }
  return { status: StatusIo };
}

/** 把目录项切成一条或多条 27 字节头 + 名字的记录；list 和 readdir 共用。 */
export function batchRecords(entries, index, limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > TransferCeil) {
    return { status: StatusBadArgument };
  }
  const chunks = [];
  let used = 0;
  let count = 0;
  for (let at = index; at < entries.length; at += 1) {
    const entry = entries[at];
    const nameBytes = Buffer.from(entry.name);
    if (nameBytes.length > 65535) {
      return { status: StatusTooLong };
    }
    const record = 27 + nameBytes.length;
    if (used + record > limit) {
      if (count === 0) {
        return { status: StatusTooLong };
      }
      break;
    }
    if (entry.size > 0xffffffff) {
      return { status: StatusTooLong };
    }
    const head = Buffer.alloc(27);
    head[0] = entry.kind;
    head.writeUInt32LE(entry.size, 1);
    head.writeBigInt64LE(BigInt(entry.mtime), 5);
    head.writeUInt32LE(entry.mode & 0xffffffff, 13);
    head.writeUInt32LE(entry.uid & 0xffffffff, 17);
    head.writeUInt32LE(entry.gid & 0xffffffff, 21);
    head.writeUInt16LE(nameBytes.length, 25);
    chunks.push(head, nameBytes);
    used += record;
    count += 1;
  }
  if (count === 0) {
    return { status: StatusNotFound };
  }
  return { body: Buffer.concat(chunks), count };
}

/** ZNP2 list 的 64 位大小记录：31 字节头 + 名字。 */
export function batchRecords64(entries, index, limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > TransferCeil) {
    return { status: StatusBadArgument };
  }
  const chunks = [];
  let used = 0;
  let count = 0;
  for (let at = index; at < entries.length; at += 1) {
    const entry = entries[at];
    const nameBytes = Buffer.from(entry.name);
    if (nameBytes.length > 65535) {
      return { status: StatusTooLong };
    }
    const record = 31 + nameBytes.length;
    if (used + record > limit) {
      if (count === 0) {
        return { status: StatusTooLong };
      }
      break;
    }
    const head = Buffer.alloc(31);
    head[0] = entry.kind;
    head.writeBigUInt64LE(BigInt(entry.size), 1);
    const stamp = entry.mtimeNs ?? BigInt(entry.mtime ?? 0) * 1000000n;
    if (stamp < -9223372036854775808n || stamp > 9223372036854775807n) {
      return { status: StatusTooLong };
    }
    head.writeBigInt64LE(stamp, 9);
    head.writeUInt32LE(entry.mode & 0xffffffff, 17);
    head.writeUInt32LE(entry.uid & 0xffffffff, 21);
    head.writeUInt32LE(entry.gid & 0xffffffff, 25);
    head.writeUInt16LE(nameBytes.length, 29);
    chunks.push(head, nameBytes);
    used += record;
    count += 1;
  }
  if (count === 0) {
    return { status: StatusNotFound };
  }
  return { body: Buffer.concat(chunks), count };
}

/* 同一客根可能被多条连接各自 createStore；路径队列跨 store 共享，
   让同一对象的读写/追加/改名按到达顺序串行，不阻塞无关对象。 */
const sharedPathQueues = new Map();

async function acquirePathQueue(key) {
  const previous = sharedPathQueues.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  sharedPathQueues.set(key, current);
  await previous;
  return () => {
    release();
    if (sharedPathQueues.get(key) === current) {
      sharedPathQueues.delete(key);
    }
  };
}

async function withSharedLocks(keys, run) {
  const unique = [...new Set(keys.filter((key) => typeof key === "string" && key.length > 0))].sort();
  const releases = [];
  try {
    for (const key of unique) {
      releases.push(await acquirePathQueue(key));
    }
    return await run();
  } finally {
    for (let index = releases.length - 1; index >= 0; index -= 1) {
      releases[index]();
    }
  }
}

export function createStore(root, options = {}) {
  const base = path.resolve(root);
  const handles = new Map();
  const fileSizes = new Map();
  let renameSerial = 0;
  const injectFault = async (name) => {
    const fault = options.faults?.[name];
    if (fault === undefined) return;
    if (typeof fault === "function") {
      await fault();
      return;
    }
    throw fault;
  };
  /* 权限/属主/属组的持久化侧车。宿主 Windows 的 chmod 不能表达 0600，stat 也不能反推，
     所以 NAS 在宿主目录旁边保存一份按客路径索引的元数据。 */
  const metaPath = path.join(base, ".zeros-meta.json");
  const snapshotPath = path.join(base, ".zeros-snapshots.json");
  let metadata = {};
  function metaKey(target) {
    const rel = path.relative(base, target).split(path.sep).join("/");
    return rel.length === 0 ? "/" : `/${rel}`;
  }
  function metaFor(target) {
    const found = metadata[metaKey(target)];
    if (typeof found !== "object" || found === null) return null;
    return found;
  }
  async function saveMetadata() {
    let saved = true;
    try {
      await injectFault("metadata");
      await fs.writeFile(metaPath, `${JSON.stringify(metadata)}\n`);
    } catch {
      /* 由调用方决定是否将侧车持久化失败报回协议层，不能静默当成已落盘。 */
      saved = false;
    }
    await dropSnap();
    return saved;
  }
  function dropMetaTree(target) {
    const key = metaKey(target);
    const prefix = key === "/" ? "/" : `${key}/`;
    let changed = false;
    for (const name of Object.keys(metadata)) {
      if (name === key || name.startsWith(prefix)) {
        delete metadata[name];
        changed = true;
      }
    }
    return changed;
  }
  async function moveMeta(from, to, dropTarget = false) {
    const fromKey = metaKey(from);
    const toKey = metaKey(to);
    const fromPrefix = fromKey === "/" ? "/" : `${fromKey}/`;
    const toPrefix = toKey === "/" ? "/" : `${toKey}/`;
    let changed = dropTarget ? dropMetaTree(to) : false;
    const moves = [];
    for (const name of Object.keys(metadata)) {
      if (name === fromKey) moves.push([name, toKey]);
      else if (name.startsWith(fromPrefix)) moves.push([name, toPrefix + name.slice(fromPrefix.length)]);
    }
    for (const [oldName, newName] of moves) {
      metadata[newName] = metadata[oldName];
      delete metadata[oldName];
      changed = true;
    }
    if (changed) return await saveMetadata();
    return true;
  }
  /** 同一条目录路径的种类、大小和修改时间。服务端写入会丢掉；宿主在外面改目录时，下一次从 0 起列会重读。 */
  let snap = null;
  /** ZNP2 `list` 的目录快照；每个 snapshot 有自己的 cursor。 */
  const snapshots = new Map();
  let nextSnapshot = 1;
  /* 持久游标只保存 token 的路径、目录时间戳和名字摘要；条目在恢复时重建。 */
  let snapshotNext = 1;
  let initialized = null;
  async function initialize() {
    if (initialized !== null) {
      return initialized;
    }
    initialized = (async () => {
      await fs.mkdir(base, { recursive: true });
      try {
        const parsed = JSON.parse(await fs.readFile(metaPath, "utf8"));
        if (typeof parsed === "object" && parsed !== null) metadata = parsed;
      } catch {
        metadata = {};
      }
      try {
        const parsed = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
        if (typeof parsed === "object" && parsed !== null) {
          if (Number.isInteger(parsed.next) && parsed.next >= 1 && parsed.next <= SnapshotMax) {
            snapshotNext = parsed.next;
          }
          const tokens = typeof parsed.tokens === "object" && parsed.tokens !== null ? parsed.tokens : {};
          for (const [key, value] of Object.entries(tokens)) {
            const id = Number(key);
            if (!Number.isInteger(id) || id < 1 || id > SnapshotMax) continue;
            if (typeof value !== "object" || value === null) continue;
            const { path: heldPath, stamp, digest } = value;
            if (typeof heldPath !== "string" || typeof stamp !== "string" || typeof digest !== "string") continue;
            const relative = path.relative(base, heldPath);
            if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
            let stampNs;
            try {
              stampNs = BigInt(stamp);
            } catch {
              continue;
            }
            snapshots.set(id, {
              id,
              path: heldPath,
              stamp: stampNs,
              names: null,
              namesHash: digest,
              entries: null,
              cursor: 0,
              persistent: true,
            });
          }
        }
      } catch {
        /* 没有侧车或侧车损坏时从空表开始。 */
      }
      nextSnapshot = snapshotNext;
    })();
    return initialized;
  }

  async function saveSnapshotState() {
    const tokens = {};
    for (const snapshot of snapshots.values()) {
      if (typeof snapshot.namesHash !== "string") continue;
      tokens[String(snapshot.id)] = {
        path: snapshot.path,
        stamp: String(snapshot.stamp),
        digest: snapshot.namesHash,
      };
    }
    const state = { next: nextSnapshot, tokens };
    let saved = true;
    try {
      await injectFault("snapshot");
      /* 原地写，避免临时文件改名每次都改变客根目录的 mtime。 */
      await fs.writeFile(snapshotPath, `${JSON.stringify(state)}\n`);
    } catch {
      /* 持久化失败由需要跨重启恢复的调用方核对 false。 */
      saved = false;
    }
    return saved;
  }
  /** 客根下可见文件的字节合计。写操作按差值维护，不再每次丢掉后整卷重扫。 */
  let storedBytes = null;
  function adjustStoredBytes(delta) {
    if (storedBytes === null) return;
    const next = storedBytes + delta;
    storedBytes = next < 0 ? 0 : next > 0xffffffff ? 0xffffffff : next;
  }

  async function dropSnap() {
    const hadSnapshots = snapshots.size > 0;
    snap = null;
    snapshots.clear();
    if (hadSnapshots) await saveSnapshotState();
  }

  /**
   * 客机能看见的文件字节。
   * 目录项本身不计入。侧车和符号链接也不计入，和列目录跳过的是同一类。
   */
  async function volumeBytes() {
    if (storedBytes !== null) {
      return storedBytes;
    }
    let sum = 0;
    const pending = [base];
    while (pending.length > 0) {
      const dir = pending.pop();
      let found;
      try {
        found = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of found) {
        if (entry.name === ".zeros-meta.json" || entry.name === ".zeros-snapshots.json" || entry.isSymbolicLink()) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          pending.push(full);
        } else if (entry.isFile()) {
          try {
            const info = await fs.stat(full);
            if (info.size > 0) {
              sum += info.size;
            }
          } catch {
            /* 文件在统计中途消失时，这一次不把它算进去。 */
          }
        }
      }
    }
    if (!Number.isSafeInteger(sum) || sum < 0 || sum > 0xffffffff) {
      sum = 0xffffffff;
    }
    storedBytes = sum;
    return sum;
  }

  function sameNames(left, right) {
    if (left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) {
        return false;
      }
    }
    return true;
  }

  /**
   * 这一层要留下来的名字。符号链接和非常规项跳过，顺序与快照一致。
   * 只读名字，不 lstat。宿主新增、删除、改名都会改变这份清单。
   */
  async function directoryNames(dirPath) {
    const found = await fs.readdir(dirPath, { withFileTypes: true });
    const names = [];
    for (const entry of found) {
      if (entry.name === ".zeros-meta.json" || entry.name === ".zeros-snapshots.json") continue;
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (!entry.isFile() && !entry.isDirectory()) {
        continue;
      }
      names.push(entry.name);
    }
    names.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    return names;
  }

  /**
   * 按已经核对过的名字重读种类、大小和修改时间。
   * 失败时带 status，成功时带 entries。
   */
  async function readEntries(dirPath, names, metaFor = () => null) {
    const entries = [];
    for (const name of names) {
      let seen;
      try {
        seen = await statHost(path.join(dirPath, name));
      } catch (error) {
        return { status: mapError(error) };
      }
      if (seen.isSymbolicLink()) {
        return { status: StatusIo };
      }
      const mtime = wholeMillis(seen);
      const mtimeNs = wholeNanoseconds(seen);
      if (mtime === null || mtimeNs === null) {
        return { status: StatusIo };
      }
      let kind = KindFile;
      let size = 0;
      if (seen.isDirectory()) {
        kind = KindDirectory;
      } else if (seen.isFile()) {
        if (!Number.isSafeInteger(seen.size) || seen.size < 0 || seen.size > FileBytesMax) {
          return { status: StatusTooLong };
        }
        size = seen.size;
      } else {
        return { status: StatusIo };
      }
      const meta = metaFor(path.join(dirPath, name));
      entries.push({
        name,
        kind,
        size,
        mtime,
        mtimeNs,
        mode: meta?.mode ?? unixMode(seen, path.join(dirPath, name)),
        uid: meta?.uid ?? seen.uid,
        gid: meta?.gid ?? seen.gid,
      });
    }
    return { entries };
  }

  /**
   * 这一层的记录。
   * 同一次列举从下标 0 往后取时，目录没变就不再 lstat。
   * 下一次从 0 起列时，先比目录修改时间和名字清单。对不上就丢掉快照重读。
   * 这样宿主直接新增、删除、改名，下一次 ls 能看见。
   * 失败时带 status，成功时带 entries。
   */
  async function loadSnap(dirPath, index) {
    if (snap !== null && snap.path === dirPath && index > 0) {
      return snap;
    }
    let stamp;
    let names;
    try {
      stamp = await hostStamp(dirPath);
      names = await directoryNames(dirPath);
    } catch (error) {
      return { status: mapError(error) };
    }
    if (snap !== null && snap.path === dirPath && snap.stamp === stamp && sameNames(snap.names, names)) {
      return snap;
    }
    const loaded = await readEntries(dirPath, names, metaFor);
    if (loaded.status !== undefined) {
      return loaded;
    }
    snap = { path: dirPath, stamp, names, entries: loaded.entries };
    return snap;
  }

  function allocHandle(file, mode, filePath, size) {
    if (handles.size >= HandleMax) {
      return 0;
    }
    for (let id = 1; id <= HandleMax; id += 1) {
      if (!handles.has(id)) {
        handles.set(id, { file, mode, path: filePath, size });
        return id;
      }
    }
    return 0;
  }

  function commitWriteSize(open, offset, filled) {
    if (filled <= 0) {
      return;
    }
    const before = fileSizes.get(open.path) ?? open.size;
    const after = open.mode === 3 ? before + filled : Math.max(before, offset + filled);
    fileSizes.set(open.path, after);
    open.size = after;
    if (after > before) {
      adjustStoredBytes(after - before);
    }
  }

  function takeHandle(id, writing) {
    if (typeof id !== "number" || !Number.isInteger(id)) {
      return { status: StatusBadHandle };
    }
    const open = handles.get(id);
    if (open === undefined) {
      return { status: StatusBadHandle };
    }
    const canRead = open.mode === 0 || open.mode === 2;
    const canWrite = open.mode === 1 || open.mode === 2 || open.mode === 3;
    if (writing && !canWrite) {
      return { status: StatusBadHandle };
    }
    if (!writing && !canRead) {
      return { status: StatusBadHandle };
    }
    return { status: StatusOk, open };
  }

  /**
   * 从 index 起装进 limit 个八位组。
   * 一项是种类、4 字节小端大小、8 字节小端修改时间、4 字节权限、4 字节属主、
   * 4 字节属组、2 字节小端名字长度、名字。
   * 目录大小写 0，修改时间仍是该目录自己的。第一项就放不下时状态是 7。起点已经越过末尾时状态是 2。
   */
  function readBatch(entries, index, limit) {
    const batch = batchRecords(entries, index, limit);
    if (batch.status !== undefined) {
      return emptyReply(batch.status);
    }
    return { ...emptyReply(StatusOk), dataBytes: batch.body, length: batch.body.length };
  }

  async function sameSnapshot(snapshot, dirPath) {
    if (snapshot.path !== dirPath) {
      return false;
    }
    try {
      const stamp = await hostStamp(dirPath);
      if (snapshot.stamp !== stamp) {
        return false;
      }
      /* A live snapshot already holds its materialized entry list. Directory
         mtime is the change stamp; re-listing and sorting every page turned
         linear pagination into O(pages * entries). The snapshot is created
         only after its stamp has settled past one mtime tick, so any later
         mutation produces a different stamp. */
      if (Array.isArray(snapshot.entries) && snapshot.settled === true) {
        return true;
      }
      if (Array.isArray(snapshot.entries)) {
        return sameNames(snapshot.names ?? snapshot.entries.map((entry) => entry.name), await directoryNames(dirPath));
      }
      if (Array.isArray(snapshot.names)) {
        return sameNames(snapshot.names, await directoryNames(dirPath));
      }
      if (typeof snapshot.namesHash === "string") {
        return snapshot.namesHash === namesDigest(await directoryNames(dirPath));
      }
      return false;
    } catch {
      return false;
    }
  }

  /** 跨服务重启恢复的快照还没有条目；核对摘要后按同一份名字重读一次。 */
  async function ensureSnapshotEntries(snapshot, dirPath) {
    if (Array.isArray(snapshot.entries)) {
      return undefined;
    }
    let names;
    try {
      names = await directoryNames(dirPath);
    } catch (error) {
      return mapError(error);
    }
    if (typeof snapshot.namesHash === "string" && snapshot.namesHash !== namesDigest(names)) {
      return StatusStale;
    }
    const loaded = await readEntries(dirPath, names, metaFor);
    if (loaded.status !== undefined) {
      return loaded.status;
    }
    snapshot.names = names;
    snapshot.entries = loaded.entries;
    return undefined;
  }

  /**
   * Persist snapshot state until the stamp written into the file equals the
   * directory stamp observed right after the write. Writing the state file
   * inside the root directory mutates the root's mtime; retrying keeps the
   * persisted stamp usable across restarts.
   */
  async function persistStableStamp(snapshot, dirPath) {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      let stamp;
      try {
        stamp = await hostStamp(dirPath);
      } catch {
        return null;
      }
      snapshot.stamp = stamp;
      if (!(await saveSnapshotState())) return null;
      let after;
      try {
        after = await hostStamp(dirPath);
      } catch {
        return null;
      }
      if (after === stamp) return stamp;
    }
    return null;
  }

  async function createDirSnapshot(dirPath) {
    let stamp;
    let names;
    try {
      stamp = await hostStamp(dirPath);
      names = await directoryNames(dirPath);
    } catch (error) {
      return { status: mapError(error) };
    }
    const loaded = await readEntries(dirPath, names, metaFor);
    if (loaded.status !== undefined) {
      return loaded;
    }
    if (snapshots.size >= SnapshotMax) {
      /* 最老的快照先退，保持快照表有界。 */
      const oldest = snapshots.keys().next().value;
      if (oldest !== undefined) snapshots.delete(oldest);
    }
    const id = nextSnapshot;
    nextSnapshot = nextSnapshot >= SnapshotMax ? 1 : nextSnapshot + 1;
    const snapshot = { id, path: dirPath, stamp, names, namesHash: namesDigest(names), entries: loaded.entries, cursor: 0, persistent: true, settled: false };
    snapshots.set(id, snapshot);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const stable = await persistStableStamp(snapshot, dirPath);
      if (stable === null) {
        snapshots.delete(id);
        await saveSnapshotState();
        return { status: StatusIo };
      }
      await waitPastStamp(stable);
      let stampAfter;
      let namesAfter;
      try {
        stampAfter = await hostStamp(dirPath);
        namesAfter = await directoryNames(dirPath);
      } catch (error) {
        snapshots.delete(id);
        await saveSnapshotState();
        return { status: mapError(error) };
      }
      if (stampAfter !== stable || !sameNames(snapshot.names, namesAfter)) {
        const reloaded = await readEntries(dirPath, namesAfter, metaFor);
        if (reloaded.status !== undefined) {
          snapshots.delete(id);
          await saveSnapshotState();
          return { status: reloaded.status };
        }
        snapshot.names = namesAfter;
        snapshot.namesHash = namesDigest(namesAfter);
        snapshot.entries = reloaded.entries;
        continue;
      }
      snapshot.settled = true;
      return snapshot;
    }
    snapshots.delete(id);
    await saveSnapshotState();
    return { status: StatusIo };
  }

  /**
   * 一次请求。正文只走二进制向量：写用 request.dataBytes，读和目录回 dataBytes。
   * 没有 JSON/Base64 分支，也没有同步文件系统调用。
   */
  async function callInner(request) {
    if (typeof request !== "object" || request === null) {
      return emptyReply(StatusBadArgument);
    }
    await initialize();
    const op = request.op;
    if (op === "ping") {
      return emptyReply(StatusOk);
    }
    if (op === "space") {
      const used = await volumeBytes();
      let avail = 0;
      try {
        const stat = await fs.statfs(base);
        const block = stat.bsize;
        const free = stat.bavail;
        if (Number.isSafeInteger(block) && Number.isSafeInteger(free) && block > 0 && free >= 0) {
          const bytes = BigInt(block) * BigInt(free);
          const cap = BigInt(Number.MAX_SAFE_INTEGER);
          avail = Number(bytes > cap ? cap : bytes);
        }
      } catch {
        avail = 0;
      }
      return { ...emptyReply(StatusOk), size: used, length: avail };
    }
    if (op === "release") {
      const snapshot = request.snapshot;
      if (!Number.isInteger(snapshot) || snapshot < 1) {
        return emptyReply(StatusBadArgument);
      }
      const held = snapshots.get(snapshot);
      if (held === undefined) {
        return emptyReply(StatusStale);
      }
      if (!(await sameSnapshot(held, held.path))) {
        snapshots.delete(snapshot);
        await saveSnapshotState();
        return emptyReply(StatusStale);
      }
      snapshots.delete(snapshot);
      await saveSnapshotState();
      return emptyReply(StatusOk);
    }
    if (op === "stat" || op === "stat64" || op === "mkdir" || op === "remove" || op === "open" || op === "readdir" || op === "list" || op === "utime" || op === "meta" || op === "setmeta") {
      const located = resolveGuest(base, request.path);
      if (located.status !== undefined) {
        return emptyReply(located.status);
      }
      const chain = await checkPathChain(base, located.path);
      if (chain.status !== StatusOk) {
        return emptyReply(chain.status);
      }
      const knownInfo = chain.info;
      if (op === "stat" || op === "stat64") {
        const seen = await look(located.path, knownInfo);
        if (seen.status !== StatusOk) {
          return emptyReply(seen.status);
        }
        const meta = metaFor(located.path);
        /* 根目录的大小是卷里文件字节的合计。其它目录仍是 0，避免每次列目录都重算整棵树。 */
        const size = seen.kind === KindDirectory && located.path === base ? await volumeBytes() : seen.size;
        if (op === "stat" && size > 0xffffffff) {
          return emptyReply(StatusTooLong);
        }
        return {
          ...emptyReply(StatusOk),
          kind: seen.kind,
          size,
          mtime: seen.mtime,
          mtimeNs: seen.mtimeNs,
          mode: meta?.mode ?? seen.mode,
          uid: meta?.uid ?? seen.uid,
          gid: meta?.gid ?? seen.gid,
        };
      }
      if (op === "utime") {
        const atime = request.offset;
        const mtime = request.length;
        if (typeof atime !== "number" || typeof mtime !== "number" || !Number.isSafeInteger(atime) || !Number.isSafeInteger(mtime)) {
          return emptyReply(StatusBadArgument);
        }
        try {
          await fs.utimes(located.path, atime / 1000, mtime / 1000);
        } catch (error) {
          return emptyReply(mapError(error));
        }
        await dropSnap();
        return emptyReply(StatusOk);
      }
      if (op === "meta") {
        const mode = request.mode;
        const uid = request.offset;
        const gid = request.length;
        if (typeof mode !== "number" || typeof uid !== "number" || typeof gid !== "number"
          || !Number.isInteger(mode) || mode < 0 || mode > 0o7777
          || !Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)) {
          return emptyReply(StatusBadArgument);
        }
        try {
          await fs.chmod(located.path, mode);
        } catch (error) {
          return emptyReply(mapError(error));
        }
        /* Windows 不支持 chown；支持它的宿主上写回属主/组。 */
        try {
          await fs.chown(located.path, uid, gid);
        } catch {
          /* 宿主不支持属主时保留权限位。 */
        }
        metadata[metaKey(located.path)] = { mode, uid, gid };
        if (!(await saveMetadata())) {
          return emptyReply(StatusIo);
        }
        return emptyReply(StatusOk);
      }
      if (op === "setmeta") {
        const mode = request.mode;
        const uid = request.uid;
        const gid = request.gid;
        const modified = request.modified;
        if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 0o7777
            || typeof uid !== "number" || !Number.isSafeInteger(uid) || uid < 0
            || typeof gid !== "number" || !Number.isSafeInteger(gid) || gid < 0
            || typeof modified !== "number" || !Number.isSafeInteger(modified)) {
          return emptyReply(StatusBadArgument);
        }
        const beforeMeta = await look(located.path, knownInfo);
        if (beforeMeta.status !== StatusOk) {
          return emptyReply(beforeMeta.status);
        }
        try {
          if (modified !== 0) {
            await fs.utimes(located.path, modified / 1000, modified / 1000);
          }
          await fs.chmod(located.path, mode);
          try {
            await fs.chown(located.path, uid, gid);
          } catch {
            /* 宿主不支持属主时由侧车保存 uid/gid。 */
          }
        } catch (error) {
          return emptyReply(mapError(error));
        }
        metadata[metaKey(located.path)] = { mode, uid, gid };
        if (!(await saveMetadata())) {
          return emptyReply(StatusIo);
        }
        await dropSnap();
        return emptyReply(StatusOk);
      }
      if (op === "mkdir") {
        try {
          await fs.mkdir(located.path);
        } catch (error) {
          return emptyReply(mapError(error));
        }
        await dropSnap();
        return emptyReply(StatusOk);
      }
      if (op === "remove") {
        const seen = await look(located.path, knownInfo);
        if (seen.status !== StatusOk) {
          return emptyReply(seen.status);
        }
        try {
          if (seen.kind === KindDirectory) {
            await fs.rmdir(located.path);
          } else {
            if (storedBytes !== null && seen.kind === KindFile) adjustStoredBytes(-seen.size);
            await fs.unlink(located.path);
            fileSizes.delete(located.path);
          }
        } catch (error) {
          return emptyReply(mapError(error));
        }
        dropMetaTree(located.path);
        if (!(await saveMetadata())) {
          return emptyReply(StatusIo);
        }
        return emptyReply(StatusOk);
      }
      if (op === "list") {
        const seen = await look(located.path, knownInfo);
        if (seen.status !== StatusOk) {
          return emptyReply(seen.status);
        }
        if (seen.kind !== KindDirectory) {
          return emptyReply(StatusNotDirectory);
        }
        const snapshotId = request.snapshot;
        const cursor = request.cursor;
        const limit = request.limit;
        if (!Number.isSafeInteger(snapshotId) || snapshotId < 0
            || !Number.isSafeInteger(cursor) || cursor < 0
            || !Number.isSafeInteger(limit) || limit < 0 || limit > TransferCeil - 25) {
          return emptyReply(StatusBadArgument);
        }
        let snapshot;
        if (snapshotId === 0) {
          if (cursor !== 0) {
            return emptyReply(StatusBadArgument);
          }
          snapshot = await createDirSnapshot(located.path);
          if (snapshot.status !== undefined) {
            return emptyReply(snapshot.status);
          }
        } else {
          snapshot = snapshots.get(snapshotId);
          if (snapshot === undefined || snapshot.path !== located.path) {
            return emptyReply(StatusStale);
          }
          if (!(await sameSnapshot(snapshot, located.path))) {
            snapshots.delete(snapshotId);
            await saveSnapshotState();
            return emptyReply(StatusStale);
          }
          const loaded = await ensureSnapshotEntries(snapshot, located.path);
          if (loaded !== undefined) {
            snapshots.delete(snapshotId);
            await saveSnapshotState();
            return emptyReply(loaded);
          }
        }
        const total = snapshot.entries.length;
        if (cursor > total) {
          return emptyReply(StatusBadArgument);
        }
        if (cursor === total || limit === 0) {
          snapshot.cursor = cursor;
          return {
            ...emptyReply(StatusOk),
            snapshot: snapshot.id,
            next: cursor,
            total,
            end: cursor >= total ? 1 : 0,
            dataBytes: Buffer.alloc(0),
            length: 0,
          };
        }
        const batch = batchRecords64(snapshot.entries, cursor, limit);
        if (batch.status !== undefined) {
          return emptyReply(batch.status);
        }
        const next = cursor + batch.count;
        snapshot.cursor = next;
        return {
          ...emptyReply(StatusOk),
          snapshot: snapshot.id,
          next,
          total,
          end: next >= total ? 1 : 0,
          dataBytes: batch.body,
          length: batch.body.length,
        };
      }
      if (op === "readdir") {
        const seen = await look(located.path, knownInfo);
        if (seen.status !== StatusOk) {
          return emptyReply(seen.status);
        }
        if (seen.kind !== KindDirectory) {
          return emptyReply(StatusNotDirectory);
        }
        const index = request.index;
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
          return emptyReply(StatusBadArgument);
        }
        const loaded = await loadSnap(located.path, index);
        if (loaded.status !== undefined) {
          return emptyReply(loaded.status);
        }
        const limit = request.limit;
        if (typeof limit === "number" && Number.isInteger(limit) && limit > 0) {
          return readBatch(loaded.entries, index, limit);
        }
        const entry = loaded.entries[index];
        if (entry === undefined) {
          return emptyReply(StatusNotFound);
        }
        if (Buffer.byteLength(entry.name) > PathMax) {
          return emptyReply(StatusTooLong);
        }
        return { ...emptyReply(StatusOk), name: entry.name, length: Buffer.byteLength(entry.name) };
      }
      const mode = request.mode;
      if (typeof mode !== "number" || !Number.isInteger(mode) || mode < 0 || mode > 3) {
        return emptyReply(StatusBadArgument);
      }
      const seen = await look(located.path, knownInfo);
      if (seen.status === StatusOk && seen.kind === KindDirectory) {
        return emptyReply(StatusIsDirectory);
      }
      if (mode === 0 && seen.status !== StatusOk) {
        return emptyReply(seen.status);
      }
      if (seen.status !== StatusOk && seen.status !== StatusNotFound) {
        return emptyReply(seen.status);
      }
      const flag = mode === 0 ? "r" : mode === 1 ? "w" : mode === 2 ? (seen.status === StatusNotFound ? "w+" : "r+") : "a";
      const created = seen.status === StatusNotFound;
      const existingSize = seen.status === StatusOk && seen.kind === KindFile ? seen.size : 0;
      const truncated = mode === 1 ? existingSize : 0;
      let file;
      try {
        file = await fs.open(located.path, flag);
      } catch (error) {
        return emptyReply(mapError(error));
      }
      if (created) {
        /* ZNP2：新建对象权限 0600（八进制），侧车保存权限/属主以在 Windows 上也能还原。 */
        let info = null;
        try {
          info = await file.stat({ bigint: true });
        } catch {
          info = null;
        }
        const uid = typeof process.getuid === "function" ? process.getuid() : Number(info?.uid ?? 0n);
        const gid = typeof process.getgid === "function" ? process.getgid() : Number(info?.gid ?? 0n);
        metadata[metaKey(located.path)] = { mode: 0o600, uid, gid };
        try {
          await fs.chmod(located.path, 0o600);
        } catch {
          /* 宿主不支持 chmod 时侧车仍保存 0600。 */
        }
        if (!(await saveMetadata())) {
          delete metadata[metaKey(located.path)];
          try {
            await file.close();
          } catch {
            /* 回滚关闭失败不覆盖持久化错误。 */
          }
          try {
            await fs.unlink(located.path);
          } catch {
            /* 已创建文件若无法删除，仍把持久化失败报回调用方。 */
          }
          return emptyReply(StatusIo);
        }
      }
      const openSize = mode === 1 ? 0 : existingSize;
      const id = allocHandle(file, mode, located.path, openSize);
      if (id === 0) {
        await file.close();
        return emptyReply(StatusTooLong);
      }
      fileSizes.set(located.path, openSize);
      if (LogWrites) {
        console.error(`[nas-open] handle=${String(id)} mode=${String(mode)}`);
      }
      /* 写打开会创建或截断，目录快照里的名字和大小不再可信。只读打开不动它。 */
      if (mode !== 0) {
        if (truncated > 0) adjustStoredBytes(-truncated);
        await dropSnap();
      }
      return { ...emptyReply(StatusOk), handle: id };
    }
    if (op === "flush") {
      const open = handles.get(request.handle);
      if (open === undefined) {
        return emptyReply(StatusBadHandle);
      }
      try {
        await injectFault("sync");
        await open.file.sync();
      } catch (error) {
        return emptyReply(mapError(error));
      }
      return emptyReply(StatusOk);
    }
    if (op === "resize") {
      const taken = takeHandle(request.handle, true);
      if (taken.status !== StatusOk) {
        return emptyReply(taken.status);
      }
      const length = request.length;
      if (!Number.isInteger(length) || length < 0 || length > FileBytesMax) {
        return emptyReply(StatusBadArgument);
      }
      try {
        await taken.open.file.truncate(length);
      } catch (error) {
        return emptyReply(mapError(error));
      }
      const before = fileSizes.get(taken.open.path) ?? taken.open.size;
      fileSizes.set(taken.open.path, length);
      taken.open.size = length;
      adjustStoredBytes(length - before);
      await dropSnap();
      return emptyReply(StatusOk);
    }
    if (op === "syncdir") {
      const located = resolveGuest(base, request.path);
      if (located.status !== undefined) {
        return emptyReply(located.status);
      }
      const chain = await checkPathChain(base, located.path);
      if (chain.status !== StatusOk) {
        return emptyReply(chain.status);
      }
      const seen = await look(located.path, chain.info);
      if (seen.status !== StatusOk) {
        return emptyReply(seen.status);
      }
      if (seen.kind !== KindDirectory) {
        return emptyReply(StatusNotDirectory);
      }
      /* 目录项持久化边界：POSIX 上同步目录句柄；Windows 宿主不暴露目录 fsync，
         保持显式成功但由文件 flush 与宿主重命名语义承担落盘边界。 */
      if (process.platform !== "win32") {
        let directory;
        try {
          directory = await fs.open(located.path, "r");
          await directory.sync();
        } catch (error) {
          return emptyReply(mapError(error));
        } finally {
          try {
            await directory?.close();
          } catch {
            /* 关闭目录句柄失败不覆盖已经完成的同步结果。 */
          }
        }
      }
      return emptyReply(StatusOk);
    }
    if (op === "close") {
      const open = handles.get(request.handle);
      if (open === undefined) {
        return emptyReply(StatusBadHandle);
      }
      try {
        if (LogWrites) {
          console.error(`[nas-close] handle=${String(request.handle)} mode=${String(open.mode)}`);
        }
        /* ZNP2 close：写句柄先 flush；等待已有请求结束；flush 或 close 失败不释放句柄。 */
        if (open.mode !== 0) {
          await injectFault("sync");
          await open.file.sync();
        }
        await open.file.close();
      } catch (error) {
        return emptyReply(mapError(error));
      }
      handles.delete(request.handle);
      return emptyReply(StatusOk);
    }
    if (op === "read" || op === "write") {
      const taken = takeHandle(request.handle, op === "write");
      if (taken.status !== StatusOk) {
        if (LogWrites && op === "write") {
          console.error(`[nas-write-bad-handle] handle=${String(request.handle)} status=${String(taken.status)}`);
        }
        return emptyReply(taken.status);
      }
      const open = taken.open;
      if (op === "read") {
        const offset = request.offset;
        const length = request.length;
        if (typeof offset !== "number" || typeof length !== "number" || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) {
          return emptyReply(StatusBadArgument);
        }
        if (offset < 0 || length < 0 || length > TransferCeil) {
          return emptyReply(length > TransferCeil ? StatusTooLong : StatusBadArgument);
        }
        const scratch = request.readScratch;
        /* A caller scratch covering the request already bounds the allocation.
           Use the handle's tracked size for that path too so a request one
           byte past EOF does not issue a second async file.read just to
           rediscover EOF. */
        let wanted = length;
        const trackedSize = fileSizes.get(open.path) ?? open.size;
        if (scratch instanceof Uint8Array && scratch.byteLength >= length) {
          if (Number.isSafeInteger(trackedSize) && trackedSize >= 0) {
            const remain = trackedSize > offset ? trackedSize - offset : 0;
            wanted = Math.min(length, remain);
          }
        } else {
          try {
            const info = await open.file.stat();
            if (Number.isSafeInteger(info.size) && info.size >= 0) {
              const remain = info.size > offset ? info.size - offset : 0;
              wanted = Math.min(length, remain);
            }
          } catch (error) {
            return emptyReply(mapError(error));
          }
        }
        const buffer = scratch instanceof Uint8Array && scratch.byteLength >= wanted
          ? Buffer.from(scratch.buffer, scratch.byteOffset, wanted)
          : Buffer.allocUnsafe(wanted);
        let filled = 0;
        try {
          while (filled < wanted) {
            const part = await open.file.read(buffer, filled, wanted - filled, offset + filled);
            if (part.bytesRead === 0) {
              break;
            }
            filled += part.bytesRead;
          }
        } catch (error) {
          return emptyReply(mapError(error));
        }
        if (LogReads) {
          console.error(`[nas-read] handle=${String(request.handle)} offset=${String(offset)} length=${String(length)} wanted=${String(wanted)} filled=${String(filled)}`);
        }
        return { ...emptyReply(StatusOk), dataBytes: buffer.subarray(0, filled), length: filled };
      }
      const offset = request.offset;
      if (!(request.dataBytes instanceof Uint8Array)) {
        return emptyReply(StatusBadArgument);
      }
      const bytes = Buffer.from(request.dataBytes.buffer, request.dataBytes.byteOffset, request.dataBytes.byteLength);
      if (bytes.length > TransferCeil) {
        return emptyReply(StatusTooLong);
      }
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
        return emptyReply(StatusBadArgument);
      }
      if (open.mode === 3 && offset !== 0) {
        return emptyReply(StatusBadArgument);
      }
      let end = offset;
      if (open.mode === 3) {
        end = fileSizes.get(open.path) ?? open.size;
      }
      if (!Number.isSafeInteger(end) || end < 0 || end > FileBytesMax
        || bytes.length > FileBytesMax - end) {
        return emptyReply(StatusTooLong);
      }
      let filled = 0;
      if (LogWrites) {
        console.error(`[nas-write] handle=${String(request.handle)} offset=${String(offset)} length=${String(bytes.length)} mode=${String(open.mode)}`);
      }
      try {
        while (filled < bytes.length) {
          await injectFault("write");
          const part = open.mode === 3
            ? await open.file.write(bytes, filled, bytes.length - filled)
            : await open.file.write(bytes, filled, bytes.length - filled, offset + filled);
          const wrote = part.bytesWritten;
          if (wrote <= 0) {
            if (LogWrites) {
              console.error(`[nas-write-short] handle=${String(request.handle)} filled=${String(filled)} wrote=${String(wrote)}`);
            }
            commitWriteSize(open, offset, filled);
            /* 已知写下的正前缀照实返回，调用方据此续传；不能报零进展成功。 */
            return filled > 0
              ? { ...emptyReply(StatusOk), length: filled }
              : emptyReply(StatusIo);
          }
          filled += wrote;
        }
        commitWriteSize(open, offset, filled);
      } catch (error) {
        if (LogWrites) {
          console.error(`[nas-write-err] handle=${String(request.handle)} filled=${String(filled)} ${String(error?.message ?? error)}`);
        }
        commitWriteSize(open, offset, filled);
        return filled > 0
          ? { ...emptyReply(StatusOk), length: filled }
          : emptyReply(mapError(error));
      }
      if (LogWrites) {
        console.error(`[nas-write-ok] handle=${String(request.handle)} filled=${String(filled)}`);
      }
      await dropSnap();
      return { ...emptyReply(StatusOk), length: filled };
    }
    if (op === "rename") {
      const source = resolveGuest(base, request.from);
      if (source.status !== undefined) {
        return emptyReply(source.status);
      }
      const dest = resolveGuest(base, request.to);
      if (dest.status !== undefined) {
        return emptyReply(dest.status);
      }
      const sourceChain = await checkPathChain(base, source.path);
      if (sourceChain.status !== StatusOk) {
        return emptyReply(sourceChain.status);
      }
      const destChain = await checkPathChain(base, dest.path);
      if (destChain.status !== StatusOk) {
        return emptyReply(destChain.status);
      }
      if (source.path === dest.path) {
        return emptyReply(StatusBadArgument);
      }
      const fromSeen = await look(source.path, sourceChain.info);
      if (fromSeen.status !== StatusOk) {
        return emptyReply(fromSeen.status);
      }
      const toSeen = await look(dest.path, destChain.info);
      if (toSeen.status !== StatusOk && toSeen.status !== StatusNotFound) {
        return emptyReply(toSeen.status);
      }
      /* 目录移动到自身子树拒绝；用子目录替换包含它的父目录也拒绝。 */
      if (fromSeen.kind === KindDirectory) {
        const intoSelf = path.relative(source.path, dest.path);
        if (intoSelf !== "" && !intoSelf.startsWith("..") && !path.isAbsolute(intoSelf)) {
          return emptyReply(StatusBadArgument);
        }
      }
      if (toSeen.status === StatusOk) {
        if (fromSeen.kind !== toSeen.kind) {
          return emptyReply(StatusBadArgument);
        }
        if (toSeen.kind === KindDirectory) {
          const insideDest = path.relative(dest.path, source.path);
          if (insideDest !== "" && !insideDest.startsWith("..") && !path.isAbsolute(insideDest)) {
            return emptyReply(StatusBadArgument);
          }
          try {
            if ((await fs.readdir(dest.path)).length > 0) {
              return emptyReply(StatusNotEmpty);
            }
          } catch (error) {
            return emptyReply(mapError(error));
          }
        }
      }
      let committed = false;
      let backup = null;
      const makeBackup = () => {
        renameSerial += 1;
        return `${dest.path}.zeros-rename-old-${String(process.pid)}-${String(renameSerial)}`;
      };
      try {
        await injectFault("rename");
        if (toSeen.status === StatusOk && toSeen.kind === KindDirectory) {
          backup = makeBackup();
          await fs.rename(dest.path, backup);
          try {
            await injectFault("renameCommit");
            await fs.rename(source.path, dest.path);
            committed = true;
          } catch (error) {
            try {
              await fs.rename(backup, dest.path);
            } catch {
              /* 原目标已尽量恢复；返回本次提交错误。 */
            }
            return emptyReply(mapError(error));
          }
          try {
            await fs.rmdir(backup);
          } catch {
            /* 空目录备份清理失败不影响已提交的源目标替换。 */
          }
        } else {
          try {
            await fs.rename(source.path, dest.path);
            committed = true;
          } catch (error) {
            const fallback = toSeen.status === StatusOk && toSeen.kind === KindFile
              && (error?.code === "EEXIST" || error?.code === "EPERM" || error?.code === "EACCES");
            if (!fallback) {
              return emptyReply(mapError(error));
            }
            backup = makeBackup();
            await fs.rename(dest.path, backup);
            try {
              await injectFault("renameCommit");
              await fs.rename(source.path, dest.path);
              committed = true;
            } catch (commitError) {
              try {
                await fs.rename(backup, dest.path);
              } catch {
                /* 原目标恢复失败时仍返回提交错误，不伪报成功。 */
              }
              return emptyReply(mapError(commitError));
            }
            try {
              await fs.unlink(backup);
            } catch {
              /* 备份清理失败不影响已提交替换。 */
            }
          }
        }
      } catch (error) {
        return emptyReply(mapError(error));
      }
      if (!committed) {
        return emptyReply(StatusIo);
      }
      if (toSeen.status === StatusOk && toSeen.kind === KindFile && storedBytes !== null) {
        adjustStoredBytes(-toSeen.size);
      }
      /* 已打开句柄跟随对象而不是路径：更新本 store 的队列键到新路径。 */
      for (const open of handles.values()) {
        if (open.path === source.path) {
          open.path = dest.path;
        } else if (open.path.startsWith(`${source.path}${path.sep}`)) {
          open.path = `${dest.path}${open.path.slice(source.path.length)}`;
        }
      }
      const movedSizes = [];
      for (const [heldPath, size] of fileSizes) {
        if (heldPath === source.path || heldPath.startsWith(`${source.path}${path.sep}`)) {
          movedSizes.push([heldPath, size]);
          fileSizes.delete(heldPath);
        }
      }
      if (toSeen.status === StatusOk && toSeen.kind === KindFile) {
        fileSizes.delete(dest.path);
      }
      for (const [heldPath, size] of movedSizes) {
        const nextPath = heldPath === source.path ? dest.path : `${dest.path}${heldPath.slice(source.path.length)}`;
        fileSizes.set(nextPath, size);
      }
      const saved = await moveMeta(source.path, dest.path, toSeen.status === StatusOk);
      await dropSnap();
      if (!saved) {
        return emptyReply(StatusIo);
      }
      return emptyReply(StatusOk);
    }
    return emptyReply(StatusBadArgument);
  }

  function pathLockKey(guestPath) {
    const located = resolveGuest(base, guestPath);
    return located.status === undefined ? `${base}\0${located.path}` : null;
  }

  function requestLockKeys(request) {
    if (typeof request !== "object" || request === null) {
      return [];
    }
    const op = request.op;
    if (op === "ping" || op === "space") {
      return [];
    }
    if (op === "read" || op === "write" || op === "flush" || op === "close" || op === "resize") {
      const open = handles.get(request.handle);
      return [open?.path ? `${base}\0${open.path}` : `${base}\0handle:${String(request.handle)}`];
    }
    if (op === "rename") {
      return [pathLockKey(request.from), pathLockKey(request.to)];
    }
    if (op === "release") {
      const held = snapshots.get(request.snapshot);
      return [held?.path ? `${base}\0${held.path}` : `${base}\0snapshot`];
    }
    if (op === "stat" || op === "stat64" || op === "mkdir" || op === "remove" || op === "open"
        || op === "list" || op === "readdir" || op === "utime" || op === "meta" || op === "setmeta" || op === "syncdir") {
      return [pathLockKey(request.path)];
    }
    return [`${base}\0op:${String(op)}`];
  }

  /* Single-flight serialization across all paths: the next store call starts only
     after the previous handler (including its read buffer fill) has settled. */
  let callQueue = Promise.resolve();
  let closed = false;
  function call(request) {
    const run = callQueue.then(async () => {
      const keys = requestLockKeys(request);
      return await withSharedLocks(keys, () => callInner(request));
    });
    callQueue = run.then(() => undefined, () => undefined);
    return run;
  }
  async function closeAll() {
    closed = true;
    await callQueue.catch(() => undefined);
    for (const open of handles.values()) {
      try {
        if (open.mode !== 0) {
          await open.file.sync();
        }
        await open.file.close();
      } catch {
        /* 自检收尾，关闭失败不影响已经做完的断言。 */
      }
    }
    handles.clear();
  }

  /* 启动后趁空闲把卷字节数算好；首次列根目录或查空间不再被整卷扫描卡住。 */
  setImmediate(() => {
    if (!closed) {
      void call({ op: "space" }).catch(() => undefined);
    }
  });
  return { call, closeAll };
}
