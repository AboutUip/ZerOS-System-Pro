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
const DeviceId = 2;
const StateKey = "__zeros_state__";
const XattrMax = 4096;
const MetaFileName = ".zeros-meta.json";
const SnapshotFileName = ".zeros-snapshots.json";
const RenameJournalFileName = ".zeros-rename-journal.json";

function isInternalName(name) {
  return name === MetaFileName || name === SnapshotFileName || name === RenameJournalFileName
    || name.startsWith(`${MetaFileName}.tmp-`)
    || name.startsWith(`${SnapshotFileName}.tmp-`)
    || name.startsWith(`${RenameJournalFileName}.tmp-`);
}

function emptyReply(status) {
  return {
    status, kind: 0, size: 0, handle: 0, name: "", length: 0, mtime: 0, mtimeNs: 0,
    mode: 0, uid: 0, gid: 0, dev: 0, ino: 0, nlink: 0, generation: 0, context: "",
    snapshot: 0, next: 0, end: 0,
  };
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
  const mode = info.mode & 0o7777;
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

/* Security context defaults shared with the kernel's security module. */
function builtinContext(key) {
  if (key === "/") return "system_u:object_r:root_t:s0";
  if (key === "/etc/shadow" || key === "/etc/shadow.test" || key === "/etc/sudoers") {
    return "system_u:object_r:secret_t:s0";
  }
  if (key === "/etc" || key.startsWith("/etc/")) return "system_u:object_r:etc_t:s0";
  if (key === "/tmp" || key.startsWith("/tmp/")) return "system_u:object_r:tmp_t:s0";
  if (key === "/home") return "system_u:object_r:home_t:s0";
  if (key === "/home/guest" || key.startsWith("/home/guest/")) return "user_u:object_r:user_home_t:s0";
  if (key === "/home/root" || key.startsWith("/home/root/")) return "system_u:object_r:admin_home_t:s0";
  if (key.startsWith("/home/")) return "user_u:object_r:home_t:s0";
  if (key === "/bin" || key.startsWith("/bin/") || key === "/os" || key.startsWith("/os/")
      || key === "/app" || key.startsWith("/app/") || key === "/kernel" || key.startsWith("/kernel/")
      || key === "/drivers" || key.startsWith("/drivers/") || key === "/lib" || key.startsWith("/lib/")) {
    return "system_u:object_r:bin_t:s0";
  }
  if (key === "/dev" || key.startsWith("/dev/")) return "system_u:object_r:device_t:s0";
  if (key === "/var/run" || key.startsWith("/var/run/")) return "system_u:object_r:var_run_t:s0";
  if (key === "/var/log" || key.startsWith("/var/log/")) return "system_u:object_r:var_log_t:s0";
  if (key === "/var" || key.startsWith("/var/")) return "system_u:object_r:var_t:s0";
  if (key === "/boot" || key.startsWith("/boot/")) return "system_u:object_r:boot_t:s0";
  return "system_u:object_r:default_t:s0";
}

function parentMetaKey(key) {
  if (key === "/") return "/";
  const cut = key.lastIndexOf("/");
  return cut <= 0 ? "/" : key.slice(0, cut);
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
  if (!guestPath.startsWith("/")) {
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
  const metaPath = path.join(base, MetaFileName);
  const snapshotPath = path.join(base, SnapshotFileName);
  const renameJournalPath = path.join(base, RenameJournalFileName);
  let metadata = {};
  let sidecarSerial = 0;
  function metaKey(target) {
    const rel = path.relative(base, target).split(path.sep).join("/");
    return rel.length === 0 ? "/" : `/${rel}`;
  }
  function isMetaEntry(found) {
    return typeof found === "object" && found !== null && !Array.isArray(found);
  }
  function metaState() {
    let state = metadata[StateKey];
    if (!isMetaEntry(state)) {
      state = { nextIno: 1 };
      metadata[StateKey] = state;
    }
    if (!Number.isInteger(state.nextIno) || state.nextIno < 1) state.nextIno = 1;
    return state;
  }
  function allocIno() {
    const state = metaState();
    const ino = state.nextIno;
    state.nextIno = ino + 1;
    return ino;
  }
  function effectiveDefaultContext(key) {
    const found = metadata[key];
    if (isMetaEntry(found) && typeof found.defaultContext === "string" && found.defaultContext.length > 0) {
      return found.defaultContext;
    }
    if (isMetaEntry(found) && typeof found.context === "string" && found.context.length > 0) {
      return found.context;
    }
    return builtinContext(key);
  }
  function inheritedContext(key) {
    if (key === "/") return builtinContext(key);
    if (key === "/etc/shadow" || key === "/etc/shadow.test" || key === "/etc/sudoers") {
      return builtinContext(key);
    }
    const parent = metadata[parentMetaKey(key)];
    if (isMetaEntry(parent) && parent.defaultContextExplicit === true
        && typeof parent.defaultContext === "string" && parent.defaultContext.length > 0) {
      return parent.defaultContext;
    }
    const builtin = builtinContext(key);
    if (builtin !== "system_u:object_r:default_t:s0") {
      return builtin;
    }
    if (isMetaEntry(parent) && typeof parent.defaultContext === "string" && parent.defaultContext.length > 0
        && parent.defaultContext !== builtinContext(parentMetaKey(key))) {
      return parent.defaultContext;
    }
    return builtin;
  }
  function effectiveContext(key) {
    const found = metadata[key];
    if (isMetaEntry(found) && typeof found.context === "string" && found.context.length > 0) {
      return found.context;
    }
    return inheritedContext(key);
  }
  function ensureMetaEntry(target, defaults = {}) {
    const key = metaKey(target);
    let found = metadata[key];
    let changed = false;
    if (!isMetaEntry(found)) {
      found = {};
      metadata[key] = found;
      changed = true;
    }
    if (!Number.isInteger(found.ino) || found.ino < 1) {
      found.ino = allocIno();
      changed = true;
    }
    if (!Number.isInteger(found.dev) || found.dev < 1) {
      found.dev = DeviceId;
      changed = true;
    }
    if (typeof found.context !== "string" || found.context.length === 0) {
      found.context = inheritedContext(key);
      changed = true;
    }
    if (typeof found.defaultContext !== "string" || found.defaultContext.length === 0) {
      found.defaultContext = found.context;
      changed = true;
    }
    if (!isMetaEntry(found.xattrs)) {
      found.xattrs = {};
      changed = true;
    }
    if (!Number.isInteger(found.generation) || found.generation < 1) {
      found.generation = 1;
      changed = true;
    }
    for (const field of ["mode", "uid", "gid"]) {
      if (!Number.isInteger(found[field]) && Number.isInteger(defaults[field])) {
        found[field] = defaults[field];
        changed = true;
      }
    }
    return { entry: found, changed };
  }
  function metaFor(target) {
    const found = metadata[metaKey(target)];
    if (!isMetaEntry(found)) return null;
    return found;
  }
  async function dirNlink(dirPath) {
    try {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      let count = 2;
      for (const entry of entries) {
        if (isInternalName(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) count += 1;
      }
      return count;
    } catch {
      return 2;
    }
  }
  function validXattrName(name) {
    if (typeof name !== "string" || name.length < 1 || name.length > 255) return false;
    if (!/^(security\.(selinux|selinux_default)|user\.[A-Za-z0-9_.-]+|trusted\.[A-Za-z0-9_.-]+)$/.test(name)) return false;
    return true;
  }
  function validContextText(text) {
    if (typeof text !== "string" || text.length < 1 || Buffer.byteLength(text, "utf8") > 255) return false;
    for (const ch of text) {
      const code = ch.codePointAt(0);
      if (code === 0 || code < 0x20 || code === 0x7f) return false;
    }
    return true;
  }
  function xattrValue(entry, name) {
    if (name === "security.selinux") return { found: true, value: Buffer.from(entry.context, "utf8") };
    if (name === "security.selinux_default") return { found: true, value: Buffer.from(entry.defaultContext, "utf8") };
    const stored = entry.xattrs?.[name];
    if (typeof stored === "string") return { found: true, value: Buffer.from(stored, "base64") };
    return { found: false, value: Buffer.alloc(0) };
  }
  function xattrSet(entry, name, value) {
    if (name === "security.selinux") {
      const text = value.toString("utf8");
      if (!validContextText(text)) return false;
      const old = entry.context;
      entry.context = text;
      if (entry.defaultContext === undefined || entry.defaultContext === old || entry.defaultContext.length === 0) {
        entry.defaultContext = text;
        entry.defaultContextExplicit = true;
      }
      entry.generation = (Number.isInteger(entry.generation) ? entry.generation : 1) + 1;
      return true;
    }
    if (name === "security.selinux_default") {
      const text = value.toString("utf8");
      if (!validContextText(text)) return false;
      entry.defaultContext = text;
      entry.defaultContextExplicit = true;
      entry.generation = (Number.isInteger(entry.generation) ? entry.generation : 1) + 1;
      return true;
    }
    if (value.length > XattrMax) return false;
    if (!isMetaEntry(entry.xattrs)) entry.xattrs = {};
    entry.xattrs[name] = value.toString("base64");
    entry.generation = (Number.isInteger(entry.generation) ? entry.generation : 1) + 1;
    return true;
  }
  function xattrList(entry) {
    const names = ["security.selinux", "security.selinux_default"];
    if (isMetaEntry(entry.xattrs)) {
      for (const name of Object.keys(entry.xattrs).sort()) {
        if (typeof entry.xattrs[name] === "string") names.push(name);
      }
    }
    return names;
  }
  /* POSIX 上尽量同步包含目录项的目录。Windows 没有可用的目录 fsync，
     这里只保证重开后的 journal 恢复，不声明宿主断电/崩溃持久性。 */
  async function syncDirectory(dirPath) {
    if (process.platform === "win32") return true;
    let directory;
    try {
      directory = await fs.open(dirPath, "r");
      await directory.sync();
      return true;
    } catch {
      return false;
    } finally {
      try {
        await directory?.close();
      } catch {
        /* 同步结果已经确定，关闭失败不覆盖它。 */
      }
    }
  }

  /* 临时文件写满并 flush 后才原子替换目标；替换后的目录同步失败也会报 false。 */
  async function writeAtomic(target, text, faultName) {
    sidecarSerial += 1;
    const temporary = `${target}.tmp-${String(process.pid)}-${String(sidecarSerial)}-${crypto.randomBytes(4).toString("hex")}`;
    let file = null;
    let replaced = false;
    try {
      await injectFault(faultName);
      file = await fs.open(temporary, "wx");
      await file.writeFile(text, "utf8");
      await injectFault(`${faultName}Flush`);
      await file.sync();
      await file.close();
      file = null;
      await injectFault(`${faultName}Replace`);
      await fs.rename(temporary, target);
      replaced = true;
      return await syncDirectory(path.dirname(target));
    } catch {
      return false;
    } finally {
      try {
        await file?.close();
      } catch {
        /* 保留最初的写入/同步/替换结果。 */
      }
      if (!replaced) {
        try {
          await fs.unlink(temporary);
        } catch {
          /* 临时文件从未创建或已经清理。 */
        }
      }
    }
  }

  async function persistMetadata() {
    return await writeAtomic(metaPath, `${JSON.stringify(metadata)}\n`, "metadata");
  }

  async function saveMetadata() {
    const saved = await persistMetadata();
    await dropSnap();
    return saved;
  }
  function dropMetaTree(target, state = metadata) {
    const key = metaKey(target);
    const prefix = key === "/" ? "/" : `${key}/`;
    let changed = false;
    for (const name of Object.keys(state)) {
      if (name === key || name.startsWith(prefix)) {
        delete state[name];
        changed = true;
      }
    }
    return changed;
  }
  /* 纯内存搬运可先对 metadata 副本执行；journal 记录完整目标态，重复恢复不会二次移动。 */
  function moveMeta(from, to, dropTarget = false, state = metadata) {
    const fromKey = metaKey(from);
    const toKey = metaKey(to);
    const fromPrefix = fromKey === "/" ? "/" : `${fromKey}/`;
    const toPrefix = toKey === "/" ? "/" : `${toKey}/`;
    let changed = dropTarget ? dropMetaTree(to, state) : false;
    const moves = [];
    for (const name of Object.keys(state)) {
      if (name === fromKey) moves.push([name, toKey]);
      else if (name.startsWith(fromPrefix)) moves.push([name, toPrefix + name.slice(fromPrefix.length)]);
    }
    for (const [oldName, newName] of moves) {
      state[newName] = state[oldName];
      delete state[oldName];
      changed = true;
    }
    return changed;
  }
  /** 同一条目录路径的种类、大小和修改时间。服务端写入会丢掉；宿主在外面改目录时，下一次从 0 起列会重读。 */
  let snap = null;
  /** ZNP2 `list` 的目录快照；每个 snapshot 有自己的 cursor。 */
  const snapshots = new Map();
  let nextSnapshot = 1;
  /* 持久游标只保存 token 的路径、目录时间戳和名字摘要；条目在恢复时重建。 */
  let snapshotNext = 1;
  let initialized = null;

  function cloneMetadata(state) {
    return JSON.parse(JSON.stringify(state));
  }

  function validJournalPath(value) {
    if (typeof value !== "string" || value.length === 0) return null;
    const resolved = path.resolve(value);
    const relative = path.relative(base, resolved);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return resolved;
  }

  async function writeRenameJournal(journal) {
    return await writeAtomic(renameJournalPath, `${JSON.stringify(journal)}\n`, "renameJournal");
  }

  async function clearRenameJournal() {
    try {
      await injectFault("renameJournalClear");
      await fs.unlink(renameJournalPath);
      return await syncDirectory(base);
    } catch (error) {
      if (typeof error === "object" && error !== null && error.code === "ENOENT") return true;
      return false;
    }
  }

  async function journalEntryExists(target) {
    try {
      await fs.lstat(target);
      return true;
    } catch (error) {
      if (typeof error === "object" && error !== null && error.code === "ENOENT") return false;
      throw error;
    }
  }

  async function removeRenameBackup(backup) {
    if (backup === null) return true;
    try {
      const info = await fs.lstat(backup);
      if (info.isDirectory()) await fs.rmdir(backup);
      else await fs.unlink(backup);
      return true;
    } catch (error) {
      if (typeof error === "object" && error !== null && error.code === "ENOENT") return true;
      return false;
    }
  }

  /* 单 base 同时只有一条 rename journal。源仍存在表示宿主提交尚未发生；
     源消失且目标存在表示提交已发生，完整 after 状态可安全反复应用。 */
  async function recoverRenameJournal() {
    let journal;
    try {
      journal = JSON.parse(await fs.readFile(renameJournalPath, "utf8"));
    } catch (error) {
      if (typeof error === "object" && error !== null && error.code === "ENOENT") return;
      throw error;
    }
    if (!isMetaEntry(journal) || journal.version !== 1 || typeof journal.metadataChanged !== "boolean"
        || !isMetaEntry(journal.after)) {
      throw new Error("invalid rename journal");
    }
    const from = validJournalPath(journal.from);
    const to = validJournalPath(journal.to);
    const backup = journal.backup === null ? null : validJournalPath(journal.backup);
    if (from === null || to === null || from === to || (journal.backup !== null && backup === null)) {
      throw new Error("invalid rename journal paths");
    }
    await injectFault("renameRecover");
    const sourceExists = await journalEntryExists(from);
    const destExists = await journalEntryExists(to);
    const backupExists = backup !== null && await journalEntryExists(backup);
    if (sourceExists) {
      if (backupExists) {
        if (destExists) throw new Error("ambiguous rename journal rollback");
        await fs.rename(backup, to);
        if (!(await syncDirectory(path.dirname(to)))) throw new Error("rename rollback directory sync failed");
      }
      if (!(await clearRenameJournal())) throw new Error("rename journal cleanup failed");
      return;
    }
    if (!destExists) throw new Error("incomplete rename journal namespace");
    metadata = cloneMetadata(journal.after);
    if (journal.metadataChanged && !(await persistMetadata())) {
      throw new Error("rename journal metadata recovery failed");
    }
    if (!(await removeRenameBackup(backup))) throw new Error("rename backup cleanup failed");
    if (!(await syncDirectory(path.dirname(from))) || !(await syncDirectory(path.dirname(to)))) {
      throw new Error("rename recovery directory sync failed");
    }
    if (!(await clearRenameJournal())) throw new Error("rename journal cleanup failed");
  }

  async function migrateTree() {
    let changed = false;
    const seen = new Set();
    const rootEnsured = ensureMetaEntry(base, { mode: 0o755, uid: 0, gid: 0 });
    if (rootEnsured.changed) changed = true;
    seen.add("/");
    const visit = async (dirPath, key) => {
      let entries;
      try {
        entries = await fs.readdir(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (isInternalName(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        const childPath = path.join(dirPath, entry.name);
        const childKey = key === "/" ? `/${entry.name}` : `${key}/${entry.name}`;
        let info;
        try {
          info = await fs.lstat(childPath, { bigint: true });
        } catch {
          continue;
        }
        if (!info.isFile() && !info.isDirectory()) continue;
        seen.add(childKey);
        const seenInfo = hostStats(info);
        const defaults = {
          mode: unixMode(seenInfo, childPath),
          uid: Number.isInteger(Number(info.uid)) ? Number(info.uid) : 0,
          gid: Number.isInteger(Number(info.gid)) ? Number(info.gid) : 0,
        };
        const ensured = ensureMetaEntry(childPath, defaults);
        if (ensured.changed) changed = true;
        if (info.isDirectory()) await visit(childPath, childKey);
      }
    };
    await visit(base, "/");
    for (const key of Object.keys(metadata)) {
      if (!key.startsWith("/")) continue;
      if (!seen.has(key)) {
        delete metadata[key];
        changed = true;
      }
    }
    metaState();
    return changed;
  }
  async function initialize() {
    if (initialized !== null) {
      return initialized;
    }
    const pending = (async () => {
      await fs.mkdir(base, { recursive: true });
      try {
        const parsed = JSON.parse(await fs.readFile(metaPath, "utf8"));
        if (typeof parsed === "object" && parsed !== null) metadata = parsed;
      } catch {
        metadata = {};
      }
      /* 必须先恢复 rename，再迁移整棵树；否则旧源键会在核对宿主树时被删掉。 */
      await recoverRenameJournal();
      const migrated = await migrateTree();
      if (migrated) {
        await persistMetadata();
        /* 迁移失败仍留在内存，下一次 metadata save 会重试；journal 恢复失败则不允许继续。 */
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
    initialized = pending;
    try {
      await pending;
    } catch (error) {
      if (initialized === pending) initialized = null;
      throw error;
    }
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
        if (isInternalName(entry.name) || entry.isSymbolicLink()) {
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
      if (isInternalName(entry.name)) continue;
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
        handles.set(id, { file, mode, path: filePath, size, linked: true });
        return id;
      }
    }
    return 0;
  }

  /* 大小属于打开对象，不属于路径。rename 替换目标后，旧句柄仍可写原对象，
     但不能改变新路径对象的大小视图或客根可见字节数。 */
  function commitWriteSize(open, offset, filled) {
    if (filled <= 0) {
      return;
    }
    const before = open.size;
    const after = open.mode === 3 ? before + filled : Math.max(before, offset + filled);
    open.size = after;
    if (open.linked && after > before) {
      adjustStoredBytes(after - before);
    }
  }

  async function refreshOpenSize(open) {
    try {
      const info = await open.file.stat();
      if (!Number.isSafeInteger(info.size) || info.size < 0) {
        return { status: StatusIo };
      }
      if (info.size > FileBytesMax) {
        return { status: StatusTooLong };
      }
      open.size = info.size;
      return { status: StatusOk, size: info.size };
    } catch (error) {
      return { status: mapError(error) };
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
    if (op === "stat" || op === "stat64" || op === "statx" || op === "mkdir" || op === "remove" || op === "open" || op === "readdir" || op === "list" || op === "utime" || op === "meta" || op === "setmeta" || op === "getxattr" || op === "setxattr" || op === "listxattr" || op === "removexattr") {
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
      if (op === "statx") {
        const seen = await look(located.path, knownInfo);
        if (seen.status !== StatusOk) {
          return emptyReply(seen.status);
        }
        const ensured = ensureMetaEntry(located.path, {
          mode: seen.mode, uid: seen.uid, gid: seen.gid,
        });
        if (ensured.changed) {
          if (!(await saveMetadata())) {
            return emptyReply(StatusIo);
          }
        }
        const entry = ensured.entry;
        const size = seen.kind === KindDirectory && located.path === base ? await volumeBytes() : seen.size;
        const links = seen.kind === KindDirectory ? await dirNlink(located.path) : 1;
        return {
          ...emptyReply(StatusOk),
          kind: seen.kind,
          size,
          mtime: seen.mtime,
          mtimeNs: seen.mtimeNs,
          mode: entry.mode,
          uid: entry.uid,
          gid: entry.gid,
          dev: entry.dev,
          ino: entry.ino,
          nlink: links,
          generation: entry.generation,
          context: entry.context,
        };
      }
      if (op === "getxattr" || op === "setxattr" || op === "listxattr" || op === "removexattr") {
        const seen = await look(located.path, knownInfo);
        if (seen.status !== StatusOk) {
          return emptyReply(seen.status);
        }
        const ensured = ensureMetaEntry(located.path, {
          mode: seen.mode, uid: seen.uid, gid: seen.gid,
        });
        const entry = ensured.entry;
        let changed = ensured.changed;
        if (op === "getxattr") {
          if (!validXattrName(request.name)) return emptyReply(StatusBadArgument);
          const got = xattrValue(entry, request.name);
          if (!got.found) return emptyReply(StatusNotFound);
          return { ...emptyReply(StatusOk), dataBytes: got.value, length: got.value.length };
        }
        if (op === "listxattr") {
          const names = xattrList(entry);
          const text = names.join("\0") + (names.length > 0 ? "\0" : "");
          const body = Buffer.from(text, "utf8");
          return { ...emptyReply(StatusOk), dataBytes: body, length: body.length };
        }
        if (!validXattrName(request.name)) return emptyReply(StatusBadArgument);
        if (op === "setxattr") {
          const value = request.dataBytes instanceof Uint8Array
            ? Buffer.from(request.dataBytes.buffer, request.dataBytes.byteOffset, request.dataBytes.byteLength)
            : Buffer.alloc(0);
          if (!xattrSet(entry, request.name, value)) return emptyReply(StatusBadArgument);
          changed = true;
        } else {
          if (request.name === "security.selinux") return emptyReply(StatusBadArgument);
          if (request.name === "security.selinux_default") {
            entry.defaultContext = entry.context;
            entry.defaultContextExplicit = false;
            entry.generation = (Number.isInteger(entry.generation) ? entry.generation : 1) + 1;
            changed = true;
          } else {
            if (!isMetaEntry(entry.xattrs) || typeof entry.xattrs[request.name] !== "string") {
              return emptyReply(StatusNotFound);
            }
            delete entry.xattrs[request.name];
            entry.generation = (Number.isInteger(entry.generation) ? entry.generation : 1) + 1;
            changed = true;
          }
        }
        if (changed) {
          if (!(await saveMetadata())) return emptyReply(StatusIo);
        }
        await dropSnap();
        return emptyReply(StatusOk);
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
        {
          const ensured = ensureMetaEntry(located.path, { mode, uid, gid });
          ensured.entry.mode = mode;
          ensured.entry.uid = uid;
          ensured.entry.gid = gid;
          ensured.entry.generation = (Number.isInteger(ensured.entry.generation) ? ensured.entry.generation : 1) + 1;
        }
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
        {
          const ensured = ensureMetaEntry(located.path, { mode, uid, gid });
          ensured.entry.mode = mode;
          ensured.entry.uid = uid;
          ensured.entry.gid = gid;
          ensured.entry.generation = (Number.isInteger(ensured.entry.generation) ? ensured.entry.generation : 1) + 1;
        }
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
        const parentKey = parentMetaKey(metaKey(located.path));
        const parent = metadata[parentKey];
        const inheritedGid = isMetaEntry(parent) && Number.isInteger(parent.gid) && ((parent.mode | 0) & 0o2000) !== 0
          ? parent.gid
          : (typeof process.getgid === "function" ? process.getgid() : 0);
        const inheritedUid = typeof process.getuid === "function" ? process.getuid() : 0;
        const inheritedMode = 0o755 | (isMetaEntry(parent) && ((parent.mode | 0) & 0o2000) !== 0 ? 0o2000 : 0);
        const ensured = ensureMetaEntry(located.path, {
          mode: inheritedMode, uid: inheritedUid, gid: inheritedGid,
        });
        if (ensured.changed && !(await saveMetadata())) {
          return emptyReply(StatusIo);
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
            await fs.unlink(located.path);
            if (storedBytes !== null && seen.kind === KindFile) adjustStoredBytes(-seen.size);
            for (const open of handles.values()) {
              if (open.path === located.path) open.linked = false;
            }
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
        const parentKey = parentMetaKey(metaKey(located.path));
        const parent = metadata[parentKey];
        const setgidInherit = isMetaEntry(parent) && ((parent.mode | 0) & 0o2000) !== 0;
        const uid = typeof process.getuid === "function" ? process.getuid() : Number(info?.uid ?? 0n);
        const gid = setgidInherit && Number.isInteger(parent.gid)
          ? parent.gid
          : (typeof process.getgid === "function" ? process.getgid() : Number(info?.gid ?? 0n));
        const createdMeta = ensureMetaEntry(located.path, { mode: 0o600, uid, gid });
        createdMeta.entry.mode = 0o600;
        createdMeta.entry.uid = uid;
        createdMeta.entry.gid = gid;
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
      const current = await refreshOpenSize(taken.open);
      if (current.status !== StatusOk) {
        return emptyReply(current.status);
      }
      try {
        await taken.open.file.truncate(length);
      } catch (error) {
        return emptyReply(mapError(error));
      }
      taken.open.size = length;
      if (taken.open.linked) adjustStoredBytes(length - current.size);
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
        /* 每个句柄的尺寸独立维护；读取前重读本对象大小，避免同对象另一
           句柄写入后，readScratch 路径仍按旧的打开时尺寸截断。 */
        let wanted = length;
        try {
          const info = await open.file.stat();
          if (Number.isSafeInteger(info.size) && info.size >= 0) {
            open.size = info.size;
            const remain = info.size > offset ? info.size - offset : 0;
            wanted = Math.min(length, remain);
          }
        } catch (error) {
          return emptyReply(mapError(error));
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
      /* 同一路径可能有多个打开句柄；在共享路径锁内重读本对象大小，
         追加与容量记账不会沿用另一个句柄或新路径对象的旧尺寸。 */
      const current = await refreshOpenSize(open);
      if (current.status !== StatusOk) {
        return emptyReply(current.status);
      }
      let end = offset;
      if (open.mode === 3) {
        end = current.size;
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
      const fromSeen = await look(source.path, sourceChain.info);
      if (fromSeen.status !== StatusOk) {
        return emptyReply(fromSeen.status);
      }
      /* POSIX 同对象改名是成功 no-op；必须先确认源存在，且不能产生元数据或快照事件。 */
      if (source.path === dest.path) {
        return emptyReply(StatusOk);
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
          /* rename(file, dir) 是 EISDIR；rename(dir, file) 是 ENOTDIR。 */
          return emptyReply(fromSeen.kind === KindFile ? StatusIsDirectory : StatusNotDirectory);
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
      const makeBackup = () => {
        renameSerial += 1;
        return `${dest.path}.zeros-rename-old-${String(process.pid)}-${String(renameSerial)}`;
      };
      let backup = toSeen.status === StatusOk && toSeen.kind === KindDirectory ? makeBackup() : null;
      const plannedMetadata = cloneMetadata(metadata);
      const metadataChanged = moveMeta(source.path, dest.path, toSeen.status === StatusOk, plannedMetadata);
      const journal = {
        version: 1,
        from: source.path,
        to: dest.path,
        backup,
        metadataChanged,
        after: plannedMetadata,
      };
      /* 所有预检完成后先持久化意图；journal 写失败时宿主树尚未改动。 */
      if (!(await writeRenameJournal(journal))) {
        initialized = null;
        return emptyReply(StatusIo);
      }
      const abortRename = async (error) => {
        if (!(await clearRenameJournal())) initialized = null;
        return emptyReply(mapError(error));
      };
      const rollbackRename = async (error) => {
        let restored = true;
        try {
          await fs.rename(backup, dest.path);
        } catch {
          restored = false;
        }
        if (!restored) {
          /* 保留 journal，下次根锁内恢复；不能把不确定状态清成“未发生”。 */
          initialized = null;
          return emptyReply(mapError(error));
        }
        return await abortRename(error);
      };
      try {
        await injectFault("rename");
        if (toSeen.status === StatusOk && toSeen.kind === KindDirectory) {
          await fs.rename(dest.path, backup);
          try {
            await injectFault("renameCommit");
            await fs.rename(source.path, dest.path);
            committed = true;
          } catch (error) {
            return await rollbackRename(error);
          }
        } else {
          try {
            await fs.rename(source.path, dest.path);
            committed = true;
          } catch (error) {
            const fallback = toSeen.status === StatusOk && toSeen.kind === KindFile
              && (error?.code === "EEXIST" || error?.code === "EPERM" || error?.code === "EACCES");
            if (!fallback) {
              return await abortRename(error);
            }
            backup = makeBackup();
            journal.backup = backup;
            /* Windows 文件替换需要备份时，先把备份路径并入 journal 再移动目标。 */
            if (!(await writeRenameJournal(journal))) {
              initialized = null;
              return emptyReply(StatusIo);
            }
            await fs.rename(dest.path, backup);
            try {
              await injectFault("renameCommit");
              await fs.rename(source.path, dest.path);
              committed = true;
            } catch (commitError) {
              return await rollbackRename(commitError);
            }
          }
        }
      } catch (error) {
        return await abortRename(error);
      }
      if (!committed) {
        initialized = null;
        return emptyReply(StatusIo);
      }
      const sourceSynced = await syncDirectory(path.dirname(source.path));
      const destSynced = await syncDirectory(path.dirname(dest.path));
      const hostSynced = sourceSynced && destSynced;
      if (toSeen.status === StatusOk && toSeen.kind === KindFile && storedBytes !== null) {
        adjustStoredBytes(-toSeen.size);
      }
      /* 已打开句柄跟随对象而不是路径：源句柄改用新路径；被覆盖目标的
         旧句柄仍指向已摘除对象，不能跟到新对象或为其累计尺寸/卷字节。 */
      for (const open of handles.values()) {
        if (open.path === source.path) {
          open.path = dest.path;
        } else if (open.path.startsWith(`${source.path}${path.sep}`)) {
          open.path = `${dest.path}${open.path.slice(source.path.length)}`;
        } else if (toSeen.status === StatusOk && toSeen.kind === KindFile && open.path === dest.path) {
          open.linked = false;
        }
      }
      metadata = plannedMetadata;
      const saved = !metadataChanged || await saveMetadata();
      const backupRemoved = await removeRenameBackup(backup);
      const backupSynced = backup === null || await syncDirectory(path.dirname(dest.path));
      await dropSnap();
      if (!saved || !backupRemoved || !backupSynced) {
        /* 已发生的宿主 rename 由 journal 照实恢复，绝不回滚伪报成未发生。 */
        initialized = null;
        return emptyReply(StatusIo);
      }
      if (!(await clearRenameJournal())) {
        /* metadata 可能已提交；下次调用先重放同一目标态，再接受新 mutation。 */
        initialized = null;
        return emptyReply(StatusIo);
      }
      return emptyReply(hostSynced ? StatusOk : StatusIo);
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
    /* rename 会移动整棵子树，精确源/目标路径锁无法覆盖树内的并发增删。
       同 base 的所有命名空间与元数据变更共享客根锁，跨 store 也串行。 */
    if (op === "rename" || op === "mkdir" || op === "remove" || op === "open"
        || op === "utime" || op === "meta" || op === "setmeta" || op === "statx"
        || op === "setxattr" || op === "removexattr") {
      return [pathLockKey("/")];
    }
    if (op === "release") {
      const held = snapshots.get(request.snapshot);
      return [held?.path ? `${base}\0${held.path}` : `${base}\0snapshot`];
    }
    if (op === "stat" || op === "stat64" || op === "list" || op === "readdir" || op === "syncdir"
        || op === "getxattr" || op === "listxattr") {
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
      /* createStore 重开恢复也走同 base 根锁，不能与另一个 store 的 mutation 重放竞态。 */
      try {
        await withSharedLocks([pathLockKey("/")], initialize);
      } catch {
        return emptyReply(StatusIo);
      }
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
