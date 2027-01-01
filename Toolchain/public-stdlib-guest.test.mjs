/* Run production stdlib programs against an isolated, in-memory ZKABI2 peer. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { work, compile, execute, scratchMemory } = await stdlibTest("public-stdlib-guest");
const fixturePaths = {
  CORE_DIR: "/core", ATTR_FILE: "/core/attr.txt", WATCH_FILE: "/core/watch.txt",
  DATA: "/bin/data", COPY: "/bin/copy", APPEND: "/bin/append", EMPTY: "/bin/empty",
  SUBDIR: "/bin/sub", MISSING: "/bin/missing", BAD: "/bin/bad",
};
const mapSize = 8 * 1024 * 1024;

function fileSystem(args, image) {
  let nextObject = 1;
  let nextHandle = 3;
  let nextSnapshot = 1;
  let terminalMode = 7;
  let foreground = 1;
  let sequence = 0;
  const events = [];
  const paths = new Map();
  const handles = new Map();
  const snapshots = new Map();
  const create = (name, kind, mode) => paths.set(name, { id: nextObject++, kind, mode, bytes: Buffer.alloc(0), attributes: new Map(), context: "system_u:object_r:file_t:s0" });
  for (const name of ["/", "/bin", "/bin/sub", "/core"]) create(name, 2, 493);
  if (["terminal-errors", "attr-unavailable"].includes(args[1])) create(fixturePaths.ATTR_FILE, 1, 420);
  const metadata = ({ id, kind, mode, bytes }) => words(id, kind, bytes.length, 1704067200123000000n, mode, 0, 0);
  const status = (value) => ({ status: value });
  const data = (bytes) => ({ data: bytes });
  const wire = processService(args, ({ op, input, outputs }) => {
    const n = (offset = 0) => Number(input.readBigUInt64LE(offset));
    const text = (offset) => {
      const size = n(offset);
      assert.equal(input.length, offset + 8 + size);
      return new TextDecoder("utf-8", { fatal: true }).decode(input.subarray(offset + 8));
    };
    function field(offset) {
      const length = n(offset);
      const end = offset + 8 + length;
      assert.ok(end <= input.length);
      return input.subarray(offset + 8, end);
    }
    const textAt = (offset) => new TextDecoder("utf-8", { fatal: true }).decode(field(offset));
    switch (op) {
      case 4: return status(0);
      case 5: {
        const mode = n();
        const name = text(8);
        if (!paths.has(name)) {
          if (!(mode & 4) || !paths.has(path.posix.dirname(name))) return status(10);
          create(name, 1, 420);
          events.push({ sequence: ++sequence, name });
        }
        const file = paths.get(name);
        if (file.kind !== 1) return status(1);
        if (mode & 16) file.bytes = Buffer.alloc(0);
        const handle = nextHandle++;
        handles.set(handle, { file, mode, cursor: 0 });
        return data(words(handle));
      }
      case 6: return status(handles.delete(n()) ? 0 : 1);
      case 7:
      case 9: {
        const handle = handles.get(n());
        if (!handle || !(handle.mode & 1)) return status(1);
        const offset = op === 9 ? n(8) : handle.cursor;
        const size = n(op === 9 ? 16 : 8);
        const bytes = handle.file.bytes.subarray(offset, offset + size);
        if (op === 7) handle.cursor += bytes.length;
        return data(counted(bytes));
      }
      case 8:
      case 10: {
        const handle = handles.get(n());
        if (!handle || !(handle.mode & 2) || (op === 10 && handle.mode & 32)) return status(1);
        const header = op === 10 ? 24 : 16;
        const current = handle.file.bytes;
        const offset = op === 10 ? n(8) : (handle.mode & 32 ? current.length : handle.cursor);
        const size = n(header - 8);
        assert.equal(input.length, header + size);
        const next = Buffer.alloc(Math.max(current.length, offset + size));
        current.copy(next);
        input.copy(next, offset, header);
        handle.file.bytes = next;
        if (op === 8) handle.cursor = offset + size;
        return data(words(size));
      }
      case 15: {
        const file = paths.get(text(0));
        return file ? data(metadata(file)) : status(10);
      }
      case 90: {
        assert.equal(input.readBigInt64LE(), -1n);
        const file = paths.get(text(8));
        return file ? data(Buffer.concat([metadata(file), words(-1, -1, 0, 1, 1), counted(file.context)])) : status(10);
      }
      case 16: {
        const name = text(16);
        if (paths.get(name)?.kind !== 2) return status(18);
        let id = n();
        if (!id) {
          id = nextSnapshot++;
          snapshots.set(id, [...paths].filter(([child]) => child !== name && path.posix.dirname(child) === name));
        }
        const entries = snapshots.get(id);
        assert.ok(entries);
        const cursor = n(8);
        const page = entries.slice(cursor, cursor + 2);
        return data(Buffer.concat([words(id, cursor + page.length, Number(cursor + page.length >= entries.length)),
          ...page.flatMap(([child, file]) => [metadata(file), counted(path.posix.basename(child))])]));
      }
      case 17: return status(snapshots.delete(n()) ? 0 : 1);
      case 18: return scratch.allocate(input);
      case 19: return scratch.release(input);
      case 32: {
        const name = text(8);
        if (paths.has(name)) return status(17);
        create(name, 2, n());
        return status(0);
      }
      case 46: return n() === 1 ? data(words(80, 24, terminalMode, foreground)) : status(handles.has(n()) ? 21 : 24);
      case 47:
        assert.equal(input.length, 40);
        assert.deepEqual([n(), n(8), n(16)], [1, 80, 24]);
        assert.ok(n(24) <= 7 && n(32) > 0);
        terminalMode = n(24);
        foreground = n(32);
        return status(0);
      case 72: return [1n, -1n].includes(input.readBigInt64LE()) ? data(counted("/dev/console")) : status(21);
      case 94: {
        const action = n();
        const flags = n(8);
        const pathBytes = field(16);
        const nameOffset = 24 + pathBytes.length;
        const key = textAt(nameOffset);
        const value = field(nameOffset + 8 + field(nameOffset).length);
        assert.equal(input.length, nameOffset + 16 + field(nameOffset).length + value.length);
        const file = paths.get(pathBytes.toString("utf8"));
        if (!file) return status(10);
        const { attributes } = file;
        let result = Buffer.alloc(0);
        if (action === 1) {
          if (!attributes.has(key)) return status(26);
          result = attributes.get(key);
        } else if (action === 2) {
          if (flags === 1 && attributes.has(key)) return status(17);
          if (flags === 2 && !attributes.has(key)) return status(26);
          attributes.set(key, value);
        } else if (action === 3) {
          assert.equal(key, "");
          result = Buffer.from([...attributes.keys()].map((name) => `${name}\0`).join(""));
        } else {
          assert.equal(action, 4);
          if (!attributes.delete(key)) return status(26);
        }
        if (8 + result.length > outputs.reduce((sum, length) => sum + length, 0)) {
          return { status: 11, detail: 8 + result.length };
        }
        return data(counted(result));
      }
      case 95: {
        const file = paths.get(textAt(8));
        if (!file) return status(10);
        const context = textAt(16 + field(8).length);
        if (n() === 1) { assert.equal(context, ""); return data(counted(file.context)); }
        assert.equal(n(), 2);
        file.context = context;
        return data(counted(""));
      }
      case 96: {
        const action = n();
        const after = n(8);
        const name = text(16);
        if (action === 1) {
          assert.deepEqual([after, name], [0, ""]);
          return data(words(sequence));
        }
        if (after > sequence) return status(9);
        return data(words(events.find((event) => event.sequence > after && (action === 3 || event.name === name))?.sequence ?? 0));
      }
      default: assert.fail(`Unexpected filesystem request ${op}`);
    }
  });
  const scratch = scratchMemory(image, wire.options, wire.load, mapSize);
  return { ...wire, paths, handles, scratch, snapshots };
}

try {
  const binaries = {};
  for (const name of ["binary", "core"]) {
    let source = fs.readFileSync(path.join(here, "fixtures", `public-stdlib-guest-${name}.obr`), "utf8");
    for (const [key, value] of Object.entries(fixturePaths)) source = source.replaceAll(`@${key}@`, value);
    binaries[name] = compile(`public-stdlib-${name}`, source, { args: ["--heap-bytes", "16777216"] });
  }
  const failures = [];
  const probes = [
    ["binary", "basic"], ["binary", "append"], ["core", "directory"], ["core", "directory-errors"],
    ["core", "terminal"], ["core", "terminal-errors"], ["core", "watch"], ["core", "attr"],
  ];
  for (const [image, probe] of probes) {
    try {
      const peer = fileSystem([image, probe], binaries[image]);
      assert.equal(execute(probe, binaries[image], peer.options, peer.load, 100_000_000), 0n,
        `${probe}: Obr check failed (100 + positive status for uncaught public errors); requests ${peer.calls.map(({ op }) => op)}`);
      assert.equal(peer.calls.at(-1)?.op, 4, "program exits through Wire");
      assert.equal(peer.handles.size + peer.scratch.outstanding + peer.snapshots.size, 0, "all temporary capabilities released");
      if (probe === "basic") {
        assert.deepEqual(peer.paths.get(fixturePaths.DATA).bytes, Buffer.from("AB"));
        assert.deepEqual(peer.paths.get(fixturePaths.COPY).bytes, Buffer.from("AB"));
        assert.equal(peer.paths.has(fixturePaths.BAD), false, "invalid data does not create a file");
      }
      if (probe === "append") {
        const appends = peer.calls.filter(({ op }) => op === 8);
        assert.equal(appends.length, 3, "append uses the sequential write operation");
      }
      if (probe === "terminal") assert.equal(peer.calls.filter(({ op }) => op === 47).length, 2);
      console.log(`public-stdlib-guest: ${probe} passed on the isolated Wire peer`);
    } catch (error) {
      failures.push(new Error(probe, { cause: error }));
    }
  }
  assert.equal(failures.length, 0, failures.map((error) => `${error.message}: ${error.cause.message}`).join("\n"));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
