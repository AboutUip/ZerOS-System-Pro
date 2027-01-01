import assert from 'node:assert/strict';
import { posix as path } from 'node:path';

export const wireStatus = {
  invalid: 1, unsupported: 2, denied: 3, busy: 8, stale: 9, missing: 10, io: 14, closed: 16, exists: 17,
  notDir: 18, isDir: 19, notEmpty: 20, noSpace: 23, badHandle: 24, notSeekable: 27, access: 31,
};
const S = wireStatus;
const wall = 1_700_000_000_000_000_000n;
const empty = Buffer.alloc(0);
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), i * 8));
  return bytes;
}

function counted(bytes) {
  return Buffer.concat([words(bytes.length), bytes]);
}

export function fileServices(options) {
  const {
    files = {}, dirs = [], links = {}, hardlinks = {}, stdin = empty, stdinRegular = false,
    readLimit = Infinity, writeLimit = Infinity, stdoutFailure = Infinity,
    events = [], pidDieAt = Infinity,
  } = options;
  let cwd = options.cwd ?? '/';
  let object = 100;
  let now = 0;
  let eventIndex = 0;
  let snapshotIndex = 0;
  let fdNext = 3;
  let injectedReadError = false;
  const nodes = new Map();
  const snapshots = new Map();
  const node = (kind, bytes = empty, target) => ({ kind, bytes, size: bytes.length, object: ++object, modified: wall, target });
  const normalize = (name, base = cwd) => path.resolve(base, name);
  function mkdir(name) {
    if (nodes.has(name)) return;
    if (name !== '/') mkdir(path.dirname(name));
    nodes.set(name, node(2));
  }
  function add(name, value) {
    mkdir(path.dirname(name));
    nodes.set(name, value);
  }
  mkdir(cwd);
  for (const name of dirs) mkdir(normalize(name, '/'));
  for (const [name, value] of Object.entries(files)) add(normalize(name, '/'), node(1, Buffer.from(value)));
  for (const [name, target] of Object.entries(links)) add(normalize(name, '/'), node(0, empty, target));
  for (const [name, target] of Object.entries(hardlinks)) add(normalize(name, '/'), nodes.get(normalize(target, '/')));
  // An already-held cwd keeps its inode even after its directory entry disappears.
  const detachedCwd = options.detached ? nodes.get(cwd) : undefined;
  if (detachedCwd) nodes.delete(cwd);
  const out = node(0), err = node(0);
  const fds = new Map([
    [0, { node: node(stdinRegular ? 1 : 0, Buffer.from(stdin)), mode: 1, at: 0 }],
    [1, { node: out, mode: 2, at: 0 }], [2, { node: err, mode: 2, at: 0 }],
  ]);
  if (options.closedStdout) fds.delete(1);
  if (options.closedStderr) fds.delete(2);

  function lookup(name, followFinal = true) {
    if (!name) return { error: S.missing };
    let at = name.startsWith('/') ? '/' : cwd;
    let parts = name.split('/').filter(Boolean);
    let followed = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === '.') continue;
      if (part === '..') { at = path.dirname(at); continue; }
      const next = path.join(at, part);
      const entry = nodes.get(next);
      const requiresDirectory = i < parts.length - 1 || name.endsWith('/');
      if (!entry) return { path: next, error: S.missing, canCreate: !requiresDirectory };
      if (entry.target !== undefined && (requiresDirectory || followFinal)) {
        if (++followed > 40) return { error: S.invalid };
        parts = [...entry.target.split('/').filter(Boolean), ...parts.slice(i + 1)];
        if (entry.target.startsWith('/')) at = '/';
        i = -1;
        continue;
      }
      if (requiresDirectory && entry.kind !== 2) return { error: S.notDir };
      at = next;
    }
    const entry = nodes.get(at);
    return entry ? { path: at, node: entry } : { path: at, error: S.missing };
  }

  function resize(entry, size) {
    assert.ok(Number.isSafeInteger(size) && size >= 0 && size <= 64 * 1024 * 1024, `fixture file size ${size}`);
    if (size > entry.bytes.length) {
      const bytes = Buffer.alloc(Math.max(size, entry.bytes.length * 2));
      entry.bytes.copy(bytes, 0, 0, entry.size);
      entry.bytes = bytes;
    } else if (size !== entry.size) {
      entry.bytes.fill(0, Math.min(size, entry.size), Math.max(size, entry.size));
    }
    entry.size = size;
    entry.modified = wall + BigInt(now) * 1_000_000n;
  }

  function advance(time) {
    now = Math.max(now, time);
    while (eventIndex < events.length && events[eventIndex].at <= now) {
      const { op, path: name, data = empty, to } = events[eventIndex++];
      const full = normalize(name);
      const entry = nodes.get(full);
      switch (op) {
        case 'append': {
          const offset = entry.size;
          resize(entry, offset + data.length);
          data.copy(entry.bytes, offset);
          break;
        }
        case 'truncate': resize(entry, 0); resize(entry, data.length); data.copy(entry.bytes); break;
        case 'replace': case 'create': add(full, node(1, Buffer.from(data))); break;
        case 'delete': nodes.delete(full); break;
        case 'rename': nodes.delete(full); add(normalize(to), entry); break;
        default: assert.fail(`unknown fixture event ${op}`);
      }
    }
  }

  const meta = entry => words(entry.object, entry.kind, entry.size, entry.modified, entry.kind === 2 ? 0o755 : 0o644, 1000, 1000);
  const children = dir => [...nodes].filter(([name]) => name !== dir && path.dirname(name) === dir);

  function request(call, payload, deadline, capacity) {
    const { op } = call;
    const number = at => Number(payload.readBigUInt64LE(at * 8));
    const fixed = count => assert.equal(payload.length, count * 8, `op ${op} payload size`);
    const fd = payload.length >= 8 ? number(0) : undefined;
    const handle = fds.get(fd);
    function pathArg(at, follow = true) {
      assert.equal(number(at), payload.length - (at + 1) * 8);
      call.path = utf8.decode(payload.subarray((at + 1) * 8));
      const found = lookup(call.path, follow);
      call.normalized = found.path ?? normalize(call.path);
      return found;
    }
    const failure = (operation, name) => options.pathErrors?.[operation]?.[name];
    function statPath(at) {
      const found = pathArg(at);
      const error = failure('stat', call.normalized);
      if (error) return error;
      if (call.path === '.' && detachedCwd) return detachedCwd;
      return found.error ?? found.node;
    }
    if ([6, 7, 8, 9, 10, 11, 12, 35, 55].includes(op)) call.fd = fd;
    switch (op) {
      case 1: fixed(0); return words(101, 1, 101, 1000, 1000);
      case 5: {
        const mode = number(0);
        const found = pathArg(1);
        const denied = failure('open', call.normalized);
        if (denied) return denied;
        const create = mode & 4;
        const writable = mode & 2;
        if (found.error && !(found.canCreate && create)) return found.error;
        if (found.node && (mode & 8)) return S.exists;
        if (found.node?.kind === 2 && writable) return S.isDir;
        if (!found.node) add(found.path, node(1));
        const entry = nodes.get(found.path);
        if (mode & 16) resize(entry, 0);
        const newFd = fdNext++;
        fds.set(newFd, { node: entry, mode, at: mode & 32 ? entry.size : 0, name: call.path });
        return words(newFd);
      }
      case 6:
        fixed(1);
        if (fd === 1 && options.closeFailure) return S.io;
        return fds.delete(fd) ? 0 : S.badHandle;
      case 7: case 9: {
        const positioned = op === 9;
        fixed(positioned ? 3 : 2);
        if (!handle || !(handle.mode & 1)) return S.badHandle;
        const entry = handle.node;
        if (entry.kind === 2) return S.isDir;
        if (positioned && entry.kind !== 1) return S.notSeekable;
        const at = positioned ? number(1) : handle.at;
        call.offset = at;
        if (options.readError || options.readErrors?.includes(handle.name) ||
            (!injectedReadError && at >= (options.readErrorAt ?? Infinity))) {
          injectedReadError = true;
          return S.io;
        }
        const limit = fd === 0 ? options.stdinChunk ?? readLimit : readLimit;
        const requested = number(positioned ? 2 : 1);
        if (capacity < (requested > 0 ? 9 : 8)) return Buffer.alloc(requested > 0 ? 9 : 8);
        const count = Math.min(requested, limit, capacity - 8);
        const data = entry.bytes.subarray(at, Math.min(entry.size, at + count));
        if (!positioned) handle.at += data.length;
        return counted(data);
      }
      case 8: case 10: {
        const positioned = op === 10;
        const data = payload.subarray(positioned ? 24 : 16);
        assert.equal(number(positioned ? 2 : 1), data.length);
        if (!handle || !(handle.mode & 2)) return S.badHandle;
        if (positioned && handle.node.kind !== 1) return S.notSeekable;
        if (options.writeError && fd !== 2) return options.writeStatus ?? S.io;
        const entry = handle.node;
        const at = handle.mode & 32 ? entry.size : positioned ? number(1) : handle.at;
        const remaining = fd === 1 ? stdoutFailure - at : Infinity;
        if (remaining <= 0) return options.writeStatus ?? S.closed;
        const count = Math.min(data.length, writeLimit, remaining);
        if (count) {
          resize(entry, Math.max(entry.size, at + count));
          data.copy(entry.bytes, at, 0, count);
        }
        if (!positioned) handle.at = at + count;
        return words(count);
      }
      case 11:
        fixed(2);
        if (!handle) return S.badHandle;
        if (handle.node.kind !== 1) return S.notSeekable;
        handle.at = number(1);
        return words(handle.at);
      case 12: fixed(1); return !handle ? S.badHandle : fd === 1 && options.flushFailure ? S.io : 0;
      case 15: {
        const entry = statPath(0);
        return typeof entry === 'number' ? entry : meta(entry);
      }
      case 16: {
        const snapshot = fd;
        const cursor = number(1);
        const found = pathArg(2);
        const error = failure('list', call.normalized) ?? found.error;
        if (error) return error;
        if (found.node.kind !== 2) return S.notDir;
        if (snapshot && !snapshots.has(snapshot)) return S.stale;
        const token = snapshot || ++snapshotIndex;
        if (!snapshot) {
          const entries = children(found.path).map(([name, entry]) => ({ name: Buffer.from(path.basename(name)), entry }));
          entries.sort((a, b) => Buffer.compare(a.name, b.name));
          snapshots.set(token, entries.map(({ name, entry }) => Buffer.concat([meta(entry), counted(name)])));
        }
        const entries = snapshots.get(token);
        const page = entries.slice(cursor, cursor + 16);
        const next = cursor + page.length;
        return Buffer.concat([words(token, next, Number(next === entries.length)), ...page]);
      }
      case 17: fixed(1); return snapshots.delete(fd) ? 0 : S.stale;
      case 24:
        fixed(1);
        advance(Number(payload.readBigUInt64LE() / 1_000_000n));
        return words(BigInt(now) * 1_000_000n);
      case 28:
        assert.equal(payload.length % 16, 0);
        if (deadline) advance(Number(deadline / 1_000_000n));
        return words(...Array(payload.length / 16).fill(0));
      case 30:
        fixed(0);
        return options.cwdError ?? counted(Buffer.from(options.cwdText ?? cwd));
      case 31: {
        const found = pathArg(0);
        const error = failure('chdir', call.normalized) ?? found.error;
        if (error) return error;
        if (found.node.kind !== 2) return S.notDir;
        cwd = found.path;
        return 0;
      }
      case 33: {
        const found = pathArg(0, false);
        const error = failure('remove', call.normalized) ?? found.error;
        if (error) return error;
        if (found.path === '/' || cwd === found.path) return S.busy;
        if (children(found.path).length) return S.notEmpty;
        nodes.delete(found.path);
        return 0;
      }
      case 110: {
        assert.equal(capacity, 0, 'removeChecked must not have an output vector');
        const flags = number(0);
        const object = payload.readBigUInt64LE(8);
        const modified = payload.readBigInt64LE(16);
        const kind = flags & 3;
        assert.ok(payload.length >= 33 && flags >= 1 && flags <= 15 && (kind === 1 || kind === 2));
        assert.ok((flags & 4) || (object === 0n && !(flags & 8)));
        assert.ok((flags & 8) || modified === 0n);
        call.flags = flags;
        assert.equal(number(3), payload.length - 32);
        const name = utf8.decode(payload.subarray(32));
        const target = normalize(name);
        const replacement = options.replaceBeforeRemoveChecked?.[target];
        if (replacement && nodes.has(target)) {
          nodes.set(normalize(replacement.saved), nodes.get(target));
          nodes.set(target, node(1, Buffer.from(replacement.data)));
        }
        // Trailing slashes cannot make the final link eligible for removal.
        call.path = name;
        const found = lookup(name.replace(/\/+$/u, '') || '/', false);
        call.normalized = found.path ?? target;
        const error = failure('removeChecked', call.normalized) ?? found.error;
        if (error) return error;
        if (found.node.kind !== kind) return kind === 2 ? S.notDir : found.node.kind === 2 ? S.isDir : S.unsupported;
        if (((flags & 4) && BigInt(found.node.object) !== object) || ((flags & 8) && found.node.modified !== modified)) return S.stale;
        if (found.path === '/' || cwd === found.path) return S.busy;
        if (children(found.path).length) return S.notEmpty;
        nodes.delete(found.path);
        return 0;
      }
      case 35:
        fixed(2);
        if (!handle || !(handle.mode & 2)) return S.badHandle;
        if (handle.node.kind !== 1) return S.unsupported;
        if (options.resizeError) return S.io;
        resize(handle.node, number(1));
        return 0;
      case 41: fixed(0); return words(BigInt(now) * 1_000_000n, wall + BigInt(now) * 1_000_000n);
      case 52:
        fixed(1);
        assert.equal(fd, 0);
        if (!options.pid || options.zombieTask || now >= pidDieAt) return words(0, 1);
        return Buffer.concat([words(0, 1, options.pid, 1, 1000, 1, 1, 1), counted(Buffer.from('fixture'))]);
      case 55:
        fixed(1);
        if (!handle) return S.badHandle;
        return handle.node.kind === 0 ? S.unsupported : meta(handle.node);
      case 74: fixed(1); assert.equal(fd, 0); return words(8192);
      case 90: { // statExtended: path or an already-open object
        assert.ok(payload.length >= 16);
        const selector = payload.readBigUInt64LE();
        const byPath = selector === 0xffff_ffff_ffff_ffffn;
        if (byPath ? number(1) === 0 : payload.length !== 16 || number(1) !== 0) return S.invalid;
        if (!byPath) call.fd = fd;
        const entry = byPath ? statPath(1) : handle?.node ?? S.badHandle;
        if (typeof entry === 'number') return entry;
        if (entry.kind !== 1 && entry.kind !== 2) return S.unsupported;
        const links = [...nodes.values()].filter(node => node === entry).length;
        // No atime, ctime, or security context is provided by this fixture.
        return Buffer.concat([meta(entry), words(-1, -1, 1, links, 1, 0)]);
      }
      default: assert.fail(`unexpected ZKABI2 operation ${op}`);
    }
  }

  return {
    request,
    result() {
      assert.deepEqual([...snapshots], [], 'unreleased directory snapshots');
      const tree = [...nodes].filter(([name]) => name !== '/').sort(([a], [b]) => a < b ? -1 : Number(a > b));
      return { stdout: out.bytes.subarray(0, out.size), stderr: err.bytes.subarray(0, err.size), tree };
    },
  };
}
