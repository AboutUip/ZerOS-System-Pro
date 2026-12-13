/**
 * 客根下的文件树。
 * 状态码与 ZNP1 一致：0 成功，2 没有，3 不是目录，4 是目录，5 句柄不行，
 * 6 名字非法，7 超出上界，8 内部失败，11 已存在，12 目录非空，13 参数不行。
 * 客路径 `/` 就是调用者给出的根目录，不是宿主操作系统的根。
 */

import fs from "node:fs";
import path from "node:path";

const PathMax = 8192;
const TransferCeil = 268435456;
const HandleMax = 32;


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

/** 诊断开关：设 ZEROS_NAS_LOG_READS=1 时把每次读的句柄、偏移、长度打到 stderr。 */
const LogReads = process.env.ZEROS_NAS_LOG_READS === "1";
const LogWrites = process.env.ZEROS_NAS_LOG_WRITES === "1";

const KindFile = 1;
const KindDirectory = 2;

function emptyReply(status) {
  return { status, kind: 0, size: 0, handle: 0, name: "", data: "", length: 0, mtime: 0, mode: 0, uid: 0, gid: 0 };
}

/**
 * 宿主 mtimeMs 收成整数毫秒。小数朝 0 丢掉。
 * 不是有限数，或不是 JavaScript 能精确保存的整数时，调用方按内部失败处理。
 */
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

function look(target) {
  let info;
  try {
    info = fs.lstatSync(target);
  } catch (error) {
    return { status: mapError(error) };
  }
  if (info.isSymbolicLink()) {
    return { status: StatusIo };
  }
  const mtime = wholeMillis(info);
  if (mtime === null) {
    return { status: StatusIo };
  }
  if (info.isDirectory()) {
    return { status: StatusOk, kind: KindDirectory, size: 0, mtime, mode: unixMode(info, target), uid: info.uid, gid: info.gid, info };
  }
  if (info.isFile()) {
    if (info.size > 0xffffffff) {
      return { status: StatusTooLong };
    }
    return { status: StatusOk, kind: KindFile, size: info.size, mtime, mode: unixMode(info, target), uid: info.uid, gid: info.gid, info };
  }
  return { status: StatusIo };
}

export function createStore(root) {
  const base = path.resolve(root);
  fs.mkdirSync(base, { recursive: true });
  const handles = new Map();
  /* 权限/属主/属组的持久化侧车。宿主 Windows 的 chmod 不能表达 0600，stat 也不能反推，
     所以 NAS 在宿主目录旁边保存一份按客路径索引的元数据。 */
  const metaPath = path.join(base, ".zeros-meta.json");
  let metadata = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (typeof parsed === "object" && parsed !== null) metadata = parsed;
  } catch {
    metadata = {};
  }
  function metaKey(target) {
    const rel = path.relative(base, target).split(path.sep).join("/");
    return rel.length === 0 ? "/" : `/${rel}`;
  }
  function metaFor(target) {
    const found = metadata[metaKey(target)];
    if (typeof found !== "object" || found === null) return null;
    return found;
  }
  function saveMetadata() {
    try {
      fs.writeFileSync(metaPath, `${JSON.stringify(metadata)}\n`);
    } catch {
      /* 侧车写失败不改变已经完成的文件操作。 */
    }
    dropSnap();
  }
  function dropMetaTree(target) {
    const key = metaKey(target);
    const prefix = key === "/" ? "/" : `${key}/`;
    for (const name of Object.keys(metadata)) {
      if (name === key || name.startsWith(prefix)) delete metadata[name];
    }
  }
  function moveMeta(from, to) {
    const fromKey = metaKey(from);
    const toKey = metaKey(to);
    const fromPrefix = fromKey === "/" ? "/" : `${fromKey}/`;
    const toPrefix = toKey === "/" ? "/" : `${toKey}/`;
    const changed = [];
    for (const name of Object.keys(metadata)) {
      if (name === fromKey) changed.push([name, toKey]);
      else if (name.startsWith(fromPrefix)) changed.push([name, toPrefix + name.slice(fromPrefix.length)]);
    }
    for (const [oldName, newName] of changed) {
      metadata[newName] = metadata[oldName];
      delete metadata[oldName];
    }
    if (changed.length > 0) saveMetadata();
  }
  /** 同一条目录路径的种类、大小和修改时间。服务端写入会丢掉；宿主在外面改目录时，下一次从 0 起列会重读。 */
  let snap = null;
  /** 客根下可见文件的字节合计。写入丢掉，下一次查看根目录再算。 */
  let storedBytes = null;

  function dropSnap() {
    snap = null;
    storedBytes = null;
  }

  /**
   * 客机能看见的文件字节。
   * 目录项本身不计入。侧车和符号链接也不计入，和列目录跳过的是同一类。
   */
  function volumeBytes() {
    if (storedBytes !== null) {
      return storedBytes;
    }
    let sum = 0;
    const pending = [base];
    while (pending.length > 0) {
      const dir = pending.pop();
      let found;
      try {
        found = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of found) {
        if (entry.name === ".zeros-meta.json" || entry.isSymbolicLink()) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          pending.push(full);
        } else if (entry.isFile()) {
          try {
            const info = fs.statSync(full);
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
  function directoryNames(dirPath) {
    const found = fs.readdirSync(dirPath, { withFileTypes: true });
    const names = [];
    for (const entry of found) {
      if (entry.name === ".zeros-meta.json") continue;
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
  function readEntries(dirPath, names, metaFor = () => null) {
    const entries = [];
    for (const name of names) {
      let seen;
      try {
        seen = fs.lstatSync(path.join(dirPath, name));
      } catch (error) {
        return { status: mapError(error) };
      }
      if (seen.isSymbolicLink()) {
        return { status: StatusIo };
      }
      const mtime = wholeMillis(seen);
      if (mtime === null) {
        return { status: StatusIo };
      }
      let kind = KindFile;
      let size = 0;
      if (seen.isDirectory()) {
        kind = KindDirectory;
      } else if (seen.isFile()) {
        if (!Number.isSafeInteger(seen.size) || seen.size < 0 || seen.size > 0xffffffff) {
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
  function loadSnap(dirPath, index) {
    if (snap !== null && snap.path === dirPath && index > 0) {
      return snap;
    }
    let stamp;
    let names;
    try {
      stamp = fs.statSync(dirPath).mtimeNs;
      names = directoryNames(dirPath);
    } catch (error) {
      return { status: mapError(error) };
    }
    if (snap !== null && snap.path === dirPath && snap.stamp === stamp && sameNames(snap.names, names)) {
      return snap;
    }
    const loaded = readEntries(dirPath, names, metaFor);
    if (loaded.status !== undefined) {
      return loaded;
    }
    snap = { path: dirPath, stamp, names, entries: loaded.entries };
    return snap;
  }

  function allocHandle(fd, mode) {
    if (handles.size >= HandleMax) {
      return 0;
    }
    for (let id = 1; id <= HandleMax; id += 1) {
      if (!handles.has(id)) {
        handles.set(id, { fd, mode });
        return id;
      }
    }
    return 0;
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
   * 一项是种类、4 字节小端大小、8 字节小端修改时间、2 字节小端名字长度、名字。
   * 目录大小写 0，修改时间仍是该目录自己的。第一项就放不下时状态是 7。起点已经越过末尾时状态是 2。
   */
  function readBatch(entries, index, limit) {
    if (limit > TransferCeil) {
      return emptyReply(StatusBadArgument);
    }
    const chunks = [];
    let used = 0;
    for (let at = index; at < entries.length; at += 1) {
      const entry = entries[at];
      const nameBytes = Buffer.from(entry.name);
      if (nameBytes.length > 65535) {
        return emptyReply(StatusTooLong);
      }
      const record = 27 + nameBytes.length;
      if (used + record > limit) {
        if (chunks.length === 0) {
          return emptyReply(StatusTooLong);
        }
        break;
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
    }
    if (chunks.length === 0) {
      return emptyReply(StatusNotFound);
    }
    const body = Buffer.concat(chunks);
    return { ...emptyReply(StatusOk), data: body.toString("base64"), length: body.length };
  }

  function call(request) {
    if (typeof request !== "object" || request === null) {
      return emptyReply(StatusBadArgument);
    }
    const op = request.op;
    if (op === "ping") {
      return emptyReply(StatusOk);
    }
    if (op === "space") {
      const used = volumeBytes();
      let avail = 0;
      try {
        const stat = fs.statfsSync(base);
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
    if (op === "stat" || op === "mkdir" || op === "remove" || op === "open" || op === "readdir" || op === "utime" || op === "meta") {
      const located = resolveGuest(base, request.path);
      if (located.status !== undefined) {
        return emptyReply(located.status);
      }
      if (op === "stat") {
        const seen = look(located.path);
        if (seen.status !== StatusOk) {
          return emptyReply(seen.status);
        }
        const meta = metaFor(located.path);
        /* 根目录的大小是卷里文件字节的合计。其它目录仍是 0，避免每次列目录都重算整棵树。 */
        const size = seen.kind === KindDirectory && located.path === base ? volumeBytes() : seen.size;
        return {
          ...emptyReply(StatusOk),
          kind: seen.kind,
          size,
          mtime: seen.mtime,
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
          fs.utimesSync(located.path, atime / 1000, mtime / 1000);
        } catch (error) {
          return emptyReply(mapError(error));
        }
        dropSnap();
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
          fs.chmodSync(located.path, mode);
        } catch (error) {
          return emptyReply(mapError(error));
        }
        /* Windows 不支持 chown；支持它的宿主上写回属主/组。 */
        try {
          fs.chownSync(located.path, uid, gid);
        } catch {
          /* 宿主不支持属主时保留权限位。 */
        }
        metadata[metaKey(located.path)] = { mode, uid, gid };
        saveMetadata();
        return emptyReply(StatusOk);
      }
      if (op === "mkdir") {
        try {
          fs.mkdirSync(located.path);
        } catch (error) {
          return emptyReply(mapError(error));
        }
        dropSnap();
        return emptyReply(StatusOk);
      }
      if (op === "remove") {
        const seen = look(located.path);
        if (seen.status !== StatusOk) {
          return emptyReply(seen.status);
        }
        try {
          if (seen.kind === KindDirectory) {
            fs.rmdirSync(located.path);
          } else {
            fs.unlinkSync(located.path);
          }
        } catch (error) {
          return emptyReply(mapError(error));
        }
        dropMetaTree(located.path);
        saveMetadata();
        dropSnap();
        return emptyReply(StatusOk);
      }
      if (op === "readdir") {
        const seen = look(located.path);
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
        const loaded = loadSnap(located.path, index);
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
      const seen = look(located.path);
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
      let fd;
      try {
        fd = fs.openSync(located.path, flag);
      } catch (error) {
        return emptyReply(mapError(error));
      }
      const id = allocHandle(fd, mode);
      if (id === 0) {
        fs.closeSync(fd);
        return emptyReply(StatusTooLong);
      }
      if (LogWrites) {
        console.error(`[nas-open] handle=${String(id)} mode=${String(mode)}`);
      }
      /* 写打开会创建或截断，目录快照里的名字和大小不再可信。只读打开不动它。 */
      if (mode !== 0) {
        dropSnap();
      }
      return { ...emptyReply(StatusOk), handle: id };
    }
    if (op === "close") {
      const open = handles.get(request.handle);
      if (open === undefined) {
        return emptyReply(StatusBadHandle);
      }
      handles.delete(request.handle);
      try {
        if (LogWrites) {
          console.error(`[nas-close] handle=${String(request.handle)} mode=${String(open.mode)}`);
        }
        /* 写过的句柄关闭前同步到宿主磁盘；只读句柄不做。 */
        if (open.mode !== 0) fs.fsyncSync(open.fd);
      } catch (error) {
        try {
          fs.closeSync(open.fd);
        } catch {
          /* close 失败已经由 fsync 的错误覆盖。 */
        }
        return emptyReply(mapError(error));
      }
      try {
        fs.closeSync(open.fd);
      } catch (error) {
        return emptyReply(mapError(error));
      }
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
        if (typeof offset !== "number" || typeof length !== "number" || !Number.isInteger(offset) || !Number.isInteger(length)) {
          return emptyReply(StatusBadArgument);
        }
        if (offset < 0 || length < 0 || length > TransferCeil) {
          return emptyReply(length > TransferCeil ? StatusTooLong : StatusBadArgument);
        }
        const buffer = Buffer.alloc(length);
        let filled = 0;
        try {
          while (filled < length) {
            const got = fs.readSync(open.fd, buffer, filled, length - filled, offset + filled);
            if (got === 0) {
              break;
            }
            filled += got;
          }
        } catch (error) {
          return emptyReply(mapError(error));
        }
        if (LogReads) {
          console.error(`[nas-read] handle=${String(request.handle)} offset=${String(offset)} length=${String(length)} filled=${String(filled)}`);
        }
        return { ...emptyReply(StatusOk), data: buffer.subarray(0, filled).toString("base64"), length: filled };
      }
      const offset = request.offset;
      const encoded = typeof request.data === "string" ? request.data : "";
      let bytes;
      try {
        bytes = Buffer.from(encoded, "base64");
      } catch {
        return emptyReply(StatusIo);
      }
      if (bytes.length > TransferCeil) {
        return emptyReply(StatusTooLong);
      }
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
        return emptyReply(StatusBadArgument);
      }
      let filled = 0;
      if (LogWrites) {
        console.error(`[nas-write] handle=${String(request.handle)} offset=${String(offset)} length=${String(bytes.length)} mode=${String(open.mode)}`);
      }
      try {
        while (filled < bytes.length) {
          const wrote = open.mode === 3
            ? fs.writeSync(open.fd, bytes, filled, bytes.length - filled)
            : fs.writeSync(open.fd, bytes, filled, bytes.length - filled, offset + filled);
          if (wrote <= 0) {
            if (LogWrites) {
              console.error(`[nas-write-short] handle=${String(request.handle)} filled=${String(filled)} wrote=${String(wrote)}`);
            }
            return emptyReply(StatusIo);
          }
          filled += wrote;
        }
      } catch (error) {
        if (LogWrites) {
          console.error(`[nas-write-err] handle=${String(request.handle)} filled=${String(filled)} ${String(error?.message ?? error)}`);
        }
        return emptyReply(mapError(error));
      }
      if (LogWrites) {
        console.error(`[nas-write-ok] handle=${String(request.handle)} filled=${String(filled)}`);
      }
      dropSnap();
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
      const fromSeen = look(source.path);
      if (fromSeen.status !== StatusOk) {
        return emptyReply(fromSeen.status);
      }
      const toSeen = look(dest.path);
      if (toSeen.status !== StatusOk && toSeen.status !== StatusNotFound) {
        return emptyReply(toSeen.status);
      }
      if (toSeen.status === StatusOk) {
        if (fromSeen.kind !== toSeen.kind) {
          return emptyReply(StatusIo);
        }
        try {
          if (toSeen.kind === KindDirectory) {
            fs.rmdirSync(dest.path);
          } else {
            fs.unlinkSync(dest.path);
          }
        } catch (error) {
          return emptyReply(mapError(error));
        }
        dropMetaTree(dest.path);
      }
      try {
        fs.renameSync(source.path, dest.path);
      } catch (error) {
        return emptyReply(mapError(error));
      }
      moveMeta(source.path, dest.path);
      dropSnap();
      return emptyReply(StatusOk);
    }
    return emptyReply(StatusBadArgument);
  }

  function closeAll() {
    for (const open of handles.values()) {
      try {
        fs.closeSync(open.fd);
      } catch {
        /* 自检收尾，关闭失败不影响已经做完的断言。 */
      }
    }
    handles.clear();
  }

  return { call, closeAll };
}
