import assert from "node:assert/strict";
import { createHash } from 'node:crypto';
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { diskFiles, exerciseScale } from "./fixtures/ime-scale.mjs";

let libraries;

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.dirname(here);
const app = path.join(repo, "ZerOS-PRO/Resource/App/ime");
const compilerDir = path.join(repo, "Compiler/ObrCompiler");
const exe = process.platform === "win32" ? "obrc.exe" : "obrc";
const obrc = path.resolve(process.env.OBRC || path.join(compilerDir, exe));
const activation = process.argv.includes("--activation");
const progressOnly = process.argv.includes("--progress");
const deadlinesOnly = process.argv.includes("--load-deadlines");
const memoOnly = process.argv.includes('--memo');
const switchOnly = process.argv.includes('--switch');
const scale = process.argv.includes("--scale") || activation;
assert.ok([progressOnly, deadlinesOnly, scale, memoOnly, switchOnly].filter(Boolean).length <= 1, 'choose a single IME scenario');
const temporary = path.join(os.tmpdir(), "opencode");
const workBase = process.env.IME_TEST_WORK || (fs.existsSync(temporary) ? temporary : os.tmpdir());
if (scale) {
  const relative = path.relative(fs.realpathSync(repo), fs.realpathSync(workBase));
  assert.ok(path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`), "scale workspace must be outside the repository");
} else fs.mkdirSync(workBase, { recursive: true });
const work = fs.mkdtempSync(path.join(workBase, "ime-cli-test-"));

function compile() {
  const binary = path.join(work, "ime.zbin");
  const sources = [app, path.join(app, "Engine")].flatMap((dir) => fs.readdirSync(dir)
    .filter((name) => name.endsWith(".obr")).map((name) => path.join(dir, name)));
  const args = [...sources, "-I", app, "-I", path.join(app, "Engine"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"), "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"),
    "-I", path.join(compilerDir, "lib"), "-o", binary];
  const result = spawnSync(obrc, args, { cwd: work, encoding: "utf8", timeout: 120_000 });
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  const bytes = fs.readFileSync(binary);
  assert.equal(bytes.toString("ascii", 0, 4), "ZBIN");
  libraries = ["obr.ime", "obr.keymap"].map((name) => {
    const output = path.join(work, `${name}.zdll`);
    const result = spawnSync(obrc, [path.join(compilerDir, "lib", `${name.replace(".", "/")}.obr`),
      "-I", path.join(compilerDir, "lib"), "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
      "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"), "-shared", "-o", output],
    { cwd: work, encoding: "utf8", timeout: 120_000 });
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    return { name, bytes: fs.readFileSync(output) };
  });
  return bytes;
}

function words(...values) {
  const data = Buffer.alloc(values.length * 8);
  values.forEach((v, i) => data.writeBigUInt64LE(BigInt(v), i * 8));
  return data;
}

function decode(data) {
  const bytes = Buffer.from(data);
  return Array.from({ length: bytes.length / 8 }, (_, i) => bytes.readBigUInt64LE(i * 8));
}

const startup = 0x71000000n;
const arena = 0x72000000n;
const binding = [81n, 13n, 29n];
function entry(args, env) {
  const data = Buffer.alloc(8192);
  let table = 64;
  let strings = 1024;
  const add = (values) => {
    const at = table;
    for (const value of values) {
      const buffer = Buffer.from(value);
      words(startup + BigInt(strings), buffer.length).copy(data, table);
      buffer.copy(data, strings);
      table += 16;
      strings += buffer.length;
    }
    assert.ok(table < 1024 && strings < data.length);
    return startup + BigInt(at);
  };
  const argv = add(args);
  const envv = add(env);
  words(args.length, argv, env.length, envv, startup + 40n).copy(data);
  words(...binding).copy(data, 40);
  return data;
}

const normalize = (file) => path.posix.resolve("/work", file);
const leafFolder = (file) => path.posix.dirname(file);
const files = scale ? diskFiles(work) : new Map();
const directories = new Set(["/", "/work", "/work/home", "/work/词库", "/data"]);
const fileTimes = new Map();
const records = new Map();
const arenaCapacity = 64 << 20;
const memoryArena = scale ? undefined : Buffer.alloc(arenaCapacity);
let clock = 200n;
const text = (name) => files.get(name)?.toString("utf8");

function fetchPaths(data, start, n) {
  const paths = [];
  for (let i = 0; i < n; i += 1) {
    const size = Number(data.readBigUInt64LE(start));
    start += 8;
    const value = data.subarray(start, start + size).toString("utf8");
    assert.ok(size > 0 && Buffer.byteLength(value) === size && !value.includes("\0"));
    paths.push(normalize(value));
    start += size;
  }
  assert.equal(start, data.length);
  return paths;
}

function run(Runtime, bytes, args, options = {}) {
  const metrics = { peakMapped: 0, mapped: 0, readBytes: {}, writtenBytes: {}, marks: {} };
  const mappings = new Map();
  const backing = scale ? Buffer.alloc(arenaCapacity) : memoOnly ? Buffer.alloc(8 << 20) : memoryArena;
  const started = performance.now();
  const cpuStart = scale ? process.cpuUsage() : undefined;
  let lastPrinted = -2000;
  const mark = (name) => { if (scale) metrics.marks[name] = performance.now() - started; };
  const countBytes = (totals, name, bytes) => { totals[name] = (totals[name] ?? 0) + bytes; };
  const stdout = [];
  const stderr = [];
  const events = [];
  const descriptors = new Map();
  let next = 3;
  let resultCode;
  let tag = 0n;
  let waiting = 0n;
  let directorySyncs = 0;
  const mem = (address, memory, writable) => ({ kind: "ram", start: address,
    memory, readable: true, writable, executable: false });
  const runtime = new Runtime({
    extraMappings: [mem(startup, entry(["/bin/ime", ...args], options.env ?? ["HOME=/work/home"]), false),
      mem(arena, backing, true)],
    platform: { svc(envelope, _address, core) {
      const [ep, gen, queue, call, op, object, ip, ic, xp, xc, deadline, cq] = decode(envelope);
      assert.deepEqual([ep, gen, queue], binding);
      if (waiting === 0n) assert.equal(call, ++tag);
      else assert.equal(call, waiting);
      assert.equal(object, 0n);
      const memory = core.memory;
      const vec = (ptr, count) => Array.from({ length: Number(count) }, (_, i) => decode(memory.readRange(ptr + 16n * BigInt(i), 16n)));
      const iv = vec(ip, ic);
      const ov = vec(xp, xc);
      const input = Buffer.concat(iv.map(([addr, count]) => Buffer.from(memory.readRange(addr, count))));
      let output = Buffer.alloc(0);
      let status = 0;
      const number = Number(op);
      const value = (offset = 0) => Number(input.readBigUInt64LE(offset));
      const metadata = (name) => {
        const size = scale ? files.sizeOf(name) : files.get(name)?.length;
        if (size === undefined) return 10;
        output = words(101, 1, size, fileTimes.get(name) ?? 99, 0o600, 1000, 1000);
        return 0;
      };
      const rawFs = () => {
        switch (number) {
          case 1: output = words(42, 20, 1, options.uid ?? 1000, 1000); break;
          case 4: resultCode = value(); break;
          case 5: {
            const [name] = fetchPaths(input, 8, 1);
            const mode = value();
            events.push(["open", name, mode]);
            if (scale && /\/data\.(tmp|idx)$/.test(name)) {
              mark(`open:${mode}:${path.posix.basename(name)}`);
              if (options.progress && name.endsWith("/data.tmp")) {
                console.log(`[${((performance.now() - started) / 1000).toFixed(3)} s] ${mode === 1 ? "read back staged index" : "write staged index"}`);
              }
            }
            if (options.hideSources && name.endsWith(".dict.yaml")) return 10;
            const exists = files.has(name);
            if (directories.has(name)) return 1;
            if (!exists && (!(mode & 4) || !directories.has(leafFolder(name)))) return 10;
            if (exists && (mode & 8)) return 17;
            if (!exists || (mode & 16)) files.set(name, Buffer.alloc(0));
            const fd = next++;
            descriptors.set(fd, { name, offset: 0, mode });
            output = words(fd);
            break;
          }
          case 6: {
            const handle = descriptors.get(value());
            if (!handle) return 9;
            if (scale && /\/data\.(idx|tmp)$/.test(handle.name)) mark(`close:${handle.mode}:${path.posix.basename(handle.name)}`);
            descriptors.delete(value());
            break;
          }
          case 7: {
            const handle = descriptors.get(value());
            if (!handle || !(handle.mode & 1)) return 9;
            const limit = Math.min(value(8), options.readLimit ?? (scale ? 65536 : memoOnly ? 262144 : 8192));
            const part = scale ? files.read(handle.name, handle.offset, limit)
              : files.get(handle.name).subarray(handle.offset, handle.offset + limit);
            if (scale) countBytes(metrics.readBytes, handle.name, part.length);
            handle.offset += part.length;
            output = Buffer.concat([words(part.length), part]);
            break;
          }
          case 8: {
            const fd = value();
            const body = input.subarray(16, 16 + Math.min(value(8), options.writeLimit ?? (scale ? 65536 : 1024)));
            assert.equal(input.length, 16 + value(8));
            if (fd === 1) stdout.push(body);
            else if (fd === 2) {
              stderr.push(body);
              if (scale) {
                const line = body.toString("utf8").trim();
                if (line.startsWith("ime: parse/validate")) mark("parse progress");
                if (line.startsWith("ime: build")) mark("build progress");
                const elapsed = performance.now() - started;
                if (options.progress && line && (elapsed - lastPrinted >= 2000 || /\[={20}\]|files=([1-9]\d*)\/\1$/.test(line))) {
                  console.log(`[${(elapsed / 1000).toFixed(3)} s] ${line}`);
                  lastPrinted = elapsed;
                }
              }
            }
            else {
              const handle = descriptors.get(fd);
              if (!handle || !(handle.mode & 2)) return 9;
              if (scale) {
                files.write(handle.name, handle.offset, body);
                countBytes(metrics.writtenBytes, handle.name, body.length);
              } else {
                const existing = files.get(handle.name);
                const buffer = Buffer.alloc(Math.max(existing.length, handle.offset + body.length));
                existing.copy(buffer);
                body.copy(buffer, handle.offset);
                files.set(handle.name, buffer);
              }
              handle.offset += body.length;
            }
            output = words(body.length);
            break;
          }
          case 12: {
            const handle = descriptors.get(value());
            if (!handle) return 9;
            if (scale) files.flush(handle.name);
            break;
          }
          case 15: return metadata(fetchPaths(input, 0, 1)[0]);
          case 18: {
            assert.deepEqual(decode(input), [0n, 0n, BigInt(value(16)), 3n, 1n]);
            const size = value(16);
            let offset = 0;
            if (scale || memoOnly) {
              for (const [from, length] of [...mappings].sort(([a], [b]) => a - b)) {
                if (offset + size <= from) break;
                offset = Math.ceil((from + length) / 4096) * 4096;
              }
            }
            if (offset + size > backing.length) return 6;
            if (scale || memoOnly) {
              backing.fill(0, offset, offset + size);
              mappings.set(offset, size);
              metrics.mapped += size;
              metrics.peakMapped = Math.max(metrics.mapped, metrics.peakMapped);
            }
            output = words(arena + BigInt(offset));
            break;
          }
          case 19: {
            assert.ok(scale || memoOnly);
            const offset = value() - Number(arena);
            assert.equal(mappings.get(offset), value(8));
            metrics.mapped -= value(8);
            mappings.delete(offset);
            break;
          }
          case 30: output = Buffer.concat([words(5), Buffer.from("/work")]); break;
          case 32: {
            assert.equal(value(), 0o700);
            const [name] = fetchPaths(input, 8, 1);
            if (directories.has(name) || files.has(name)) return 17;
            if (!directories.has(leafFolder(name))) return 10;
            directories.add(name);
            break;
          }
          case 33: {
            const [name] = fetchPaths(input, 0, 1);
            events.push(["remove", name]);
            if (files.delete(name)) break;
            if (!directories.has(name)) return 10;
            if ([...files.keys(), ...directories].some((key) => key !== name && leafFolder(key) === name)) return 8;
            directories.delete(name);
            break;
          }
          case 34:
          case 98: {
            const [source, target] = fetchPaths(input, number === 98 ? 24 : 0, 2);
            events.push(["rename", source, target]);
            if (options.rejectRename?.(source, target)) return 14;
            options.beforeRename?.(source, target);
            if (!files.has(source) || !directories.has(leafFolder(target))) return 10;
            if (number === 98) {
              assert.ok(value() === 5 || value() === 6);
              if (value() === 5 && files.has(target)) return 17;
              if (value() === 6 && (!files.has(target) || value(8) !== 101 || value(16) !== (fileTimes.get(target) ?? 99))) return 9;
            }
            if (scale) files.rename(source, target);
            else {
              files.set(target, files.get(source));
              files.delete(source);
            }
            mark(`rename:${path.posix.basename(target)}`);
            break;
          }
          case 37: {
            const [name] = fetchPaths(input, 0, 1);
            directorySyncs += 1;
            if (options.rejectSync?.(name, directorySyncs)) return 14;
            if (!directories.has(name)) return 10;
            break;
          }
          case 41: output = words(clock++, 1000); break;
          case 46:
            if (!options.isTTY || value() !== 2) return 2;
            output = words(120, 40, 0, 1);
            break;
          case 70: output = words(options.uid ?? 1000, 1000, options.euid ?? options.uid ?? 1000, 1000); break;
          case 115: {
            if (!memoOnly) return 2;
            assert.equal(input.length, 16);
            const [address, length] = decode(input);
            assert.ok(length >= 1n && length <= 4194304n);
            output = createHash('sha256').update(memory.readRange(address, length)).digest();
            events.push(['digest', Number(length)]);
            break;
          }
          case 103: {
            if (!memoOnly) return 2;
            const action = value(), end = 16 + value(8);
            const key = `${options.uid ?? 1000}:image:${input.subarray(16,end).toString('hex')}`;
            assert.equal(input.length, end + 8 + value(end));
            events.push(['memo', action]);
            if (action === 4) {
              if (!records.has(key)) return 10;
              const bytes = records.get(key);
              output = Buffer.concat([words(bytes.length),bytes]);
            } else {
              assert.equal(action, 5);
              if (options.rejectMemoWrite) return 14;
              records.set(key, Buffer.from(input.subarray(end+8)));
              output = words(0);
            }
            break;
          }
          case 55: {
            const handle = descriptors.get(value());
            return handle ? metadata(handle.name) : 9;
          }
          default: throw new Error(`unexpected ZKABI operation ${number}`);
        }
        return 0;
      };
      const kernelImplemented = [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 22, 24, 29, 30, 31, 41];
      const custom = options.intercept?.({ number, input, deadline, core });
      if (custom === null) { waiting = call; return null; }
      waiting = 0n;
      if (custom !== undefined) {
        status = custom.status ?? 0;
        output = custom.output ?? output;
      } else {
        assert.equal(deadline, 0n);
        if ((options.currentKernel && !kernelImplemented.includes(number)) || options.rejectOp === number) status = 2;
        else status = rawFs();
      }
      assert.ok(status === 0 || output.length === 0);
      let offset = 0;
      for (const [address, capacity] of ov) {
        const part = output.subarray(offset, offset + Number(capacity));
        if (part.length > 0) memory.writeRange(address, BigInt(part.length), part);
        offset += part.length;
      }
      assert.equal(offset, output.length);
      memory.writeRange(cq, 64n, words(ep, gen, queue, call, status, output.length, 0, 1000));
      return BigInt(status);
    } },
  });
  const installed = runtime.loadExecutable(bytes, { registers: [0n, startup], libraries });
  function finish() {
    assert.ok(resultCode !== undefined, "normal CLI return must issue ZKABI2 exit");
    assert.equal(descriptors.size, 0, `open handles on exit: ${args.join(" ")}`);
    return { code: resultCode, out: Buffer.concat(stdout).toString("utf8"), err: Buffer.concat(stderr).toString("utf8"), events,
      ...(memoOnly ? {ms:performance.now()-started, slices} : {}),
      ...(scale ? { metrics, ms: performance.now() - started, cpu: process.cpuUsage(cpuStart) } : {}) };
  }
  function heapPointers() {
    return installed.modules.map(({ image, plan }) => {
      const symbol = image.symbols.find(({ name }) => name === ".heap.ptr");
      if (!symbol) return undefined;
      const segment = plan.mappings.find(({ sectionIndex }) => sectionIndex === symbol.sectionIndex);
      return decode(installed.memory.readRange(segment.address + symbol.offset, 8n))[0];
    });
  }
  if (options.deferred) return { core: installed.core, finish, events, heapPointers, metrics };
  let result, slices = 0;
  for (let i = 0; i < (scale ? 4096 : 128); i += 1) {
    slices++;
    result = installed.core.runSlice(500_000);
    if (result.kind !== "yield" && result.kind !== "limit") break;
  }
  assert.equal(result.kind, "halt", JSON.stringify(result.fault, (_, v) => typeof v === "bigint" ? `${v}n` : v));
  return finish();
}

function shortPipes(endpoints, input, number, fragment = 17) {
  const fd = Number(input.readBigUInt64LE());
  const ep = endpoints.get(fd);
  if (ep === undefined) return undefined;
  if (number === 6) {
    endpoints.delete(fd);
    if (ep.read) ep.pipe.readers -= 1;
    else ep.pipe.writers -= 1;
    return {};
  }
  const limit = Number(input.readBigUInt64LE(8));
  if (number === 7 && ep.read) {
    if (ep.pipe.data.length === 0 && ep.pipe.writers !== 0) return null;
    const part = ep.pipe.data.subarray(0, Math.min(limit, fragment));
    ep.pipe.data = ep.pipe.data.subarray(part.length);
    return { output: Buffer.concat([words(part.length), part]) };
  }
  if (number === 8 && !ep.read) {
    if (ep.pipe.readers === 0) return { status: 16 };
    const body = input.subarray(16, 16 + Math.min(limit, fragment));
    ep.pipe.data = Buffer.concat([ep.pipe.data, body]);
    return { output: words(body.length) };
  }
  return { status: 9 };
}

function pipe() { return { data: Buffer.alloc(0), readers: 1, writers: 1 }; }

function unpackSpawn(input) {
  let at = 0;
  function part() {
    const n = Number(input.readBigUInt64LE(at));
    const value = input.subarray(at + 8, at + 8 + n);
    assert.equal(value.length, n);
    at += 8 + n;
    return value;
  }
  function strings(buffer) {
    const result = [];
    for (let offset = 0; offset < buffer.length;) {
      const size = Number(buffer.readBigUInt64LE(offset));
      result.push(buffer.toString("utf8", offset + 8, offset + 8 + size));
      offset += 8 + size;
    }
    return result;
  }
  const program = part().toString("utf8");
  const argv = strings(part());
  const env = strings(part());
  const pairs = decode(part()).map(Number);
  assert.equal(at, input.length);
  return { program, argv, env, pairs };
}

function startProbe(Runtime, cli) {
  const output = path.join(work, "ime-session-client.zbin");
  const result = spawnSync(obrc, [path.join(here, "fixtures/ime-session-client.obr"),
    "-I", path.join(compilerDir, "lib"), "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"), "-o", output], { cwd: work, encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stderr}`);
  const handles = new Map();
  let endpoint = 3;
  let child;
  let childEnd;
  let childHandles;
  let frames = 0;
  const parent = run(Runtime, fs.readFileSync(output), [], { deferred: true, intercept({ number, input, deadline }) {
    if (number === 13) {
      const p = pipe();
      const read = endpoint++;
      const write = endpoint++;
      handles.set(read, { pipe: p, read: true });
      handles.set(write, { pipe: p, read: false });
      return { output: words(read, write) };
    }
    if (number === 2) {
      const spawn = unpackSpawn(input);
      assert.equal(spawn.program, "/bin/ime");
      assert.deepEqual(spawn.argv, ["/bin/ime", "serve", "--inherited"]);
      assert.deepEqual(spawn.pairs, [3, 0, 6, 1]);
      assert.deepEqual(spawn.env, ["HOME=/work/home"]);
      childHandles = new Map([[0, handles.get(3)], [1, handles.get(6)]]);
      childHandles.get(0).pipe.readers += 1;
      childHandles.get(1).pipe.writers += 1;
      child = run(Runtime, cli, spawn.argv.slice(1), { env: spawn.env, hideSources: true, deferred: true,
        intercept({ number, input }) {
          if (number === 7 || number === 8) {
            const event = shortPipes(childHandles, input, number);
            if (number === 8 && event !== undefined) frames += 1;
            return event;
          }
        } });
      return { output: words(43) };
    }
    if (number === 3) {
      assert.deepEqual(decode(input), [43n]);
      return childEnd === undefined ? null : { output: words(childEnd.code) };
    }
    if (number === 6 || number === 7 || number === 8) {
      if (number !== 6) assert.equal(deadline, 1000000000n);
      return shortPipes(handles, input, number);
    }
  } });
  for (let i = 0; i < 512; i += 1) {
    const result = parent.core.runSlice(50_000);
    if (result.kind === "halt") {
      assert.equal(parent.finish().code, 0, `client assertion (child ${childEnd?.code ?? "running"})`);
      assert.deepEqual(handles.size, 0);
      assert.equal(childEnd.code, 0);
      assert.ok(frames >= 28);
      assert.ok(childEnd.events.every(([, name]) => !name.endsWith(".dict.yaml")));
      return;
    }
    assert.ok(result.kind === "limit" || result.kind === "service-wait", `owner: ${result.kind} ${JSON.stringify(result.fault, (_, v) => typeof v === "bigint" ? v.toString() : v)}`);
    if (child && childEnd === undefined) {
      const served = child.core.runSlice(50_000);
      if (served.kind === "halt") {
        childEnd = child.finish();
        for (const fd of childHandles.keys()) shortPipes(childHandles, words(fd), 6);
      } else assert.ok(served.kind === "limit" || served.kind === "service-wait", `serve: ${served.kind} ${JSON.stringify(served.fault, (_, v) => typeof v === "bigint" ? v.toString() : v)}`);
    }
  }
  assert.fail("client/service did not finish");
}

const magic = 0x314d495a;
const frame = (op, seq = 0, context = 0, epoch = 0, arg = 0, extra = 0, size = 0) =>
  words(magic, op, seq, context, epoch, arg, extra, size);

function rawSession(Runtime, cli, options = {}) {
  const requests = pipe();
  const replies = pipe();
  const endpoints = new Map([[0, { pipe: requests, read: true }], [1, { pipe: replies, read: false }]]);
  const server = run(Runtime, cli, ["serve", "--inherited"], { hideSources: true, deferred: true, uid: options.uid,
    env: options.env, euid: options.euid,
    intercept({ number, input }) { return (number === 7 || number === 8) ? shortPipes(endpoints, input, number) : undefined; } });
  function step() {
    for (let i = 0; i < (scale ? 8192 : 512); i += 1) {
      const { kind } = server.core.runSlice(100_000);
      if (kind === "halt" || kind === "service-wait") return kind;
      assert.equal(kind, "limit");
    }
    assert.fail("serve did not become idle");
  }
  const send = (data) => { requests.data = Buffer.concat([requests.data, data]); };
  const reply = () => {
    assert.ok(replies.data.length >= 64, "expected complete header");
    const header = decode(replies.data.subarray(0, 64));
    assert.equal(header[0], BigInt(magic));
    const size = Number(header[7]);
    const body = replies.data.subarray(64, 64 + size);
    assert.equal(body.length, size);
    replies.data = replies.data.subarray(64 + body.length);
    return { op: Number(header[1]), seq: Number(header[2]), result: Number(BigInt.asIntN(64, header[5])), extra: Number(header[6]), body };
  };
  return { send, reply, step, server, requests, replies };
}

function offeredSession(Runtime, cli, { uid = 1000, euid = uid, denied = false, childUid = uid, restart = false,
  changedIdentity = false, startupFault, deniedOffers = 0 } = {}) {
  const output = path.join(work, "ime-pty-owner.zbin");
  if (!fs.existsSync(output)) {
    const result = spawnSync(obrc, [path.join(here, "fixtures/ime-pty-owner.obr"),
      "-I", path.join(compilerDir, "lib"), "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
      "-I", path.join(repo, "ZerOS-PRO/Hardware/Motherboard"), "-o", output], { cwd: work, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const tasks = [];
  const delivered = [];
  const pending = new Map();
  const pipes = [];
  let child;
  const children = [];
  let next = 10;
  let detached = false;
  let reaped = false;
  let saw85 = false;
  let startOffers = 0;
  let terminated = false;
  function release(handles) {
    for (const fd of handles.keys()) shortPipes(handles, words(fd), 6);
  }
  function task(image, args, handles, options) {
    const object = run(Runtime, image, args, { ...options, deferred: true,
      intercept(sq) {
        const { number, input } = sq;
        const fault = options.beforePipe?.(sq);
        if (fault !== undefined) return fault;
        if ([6, 7, 8].includes(number)) {
          const hit = shortPipes(handles, input, number, 1);
          if (hit !== undefined) return hit;
        }
        return options.intercept?.(sq);
      } });
    const wrapper = { ...object, handles };
    tasks.push(wrapper);
    return wrapper;
  }
  function settle(target) {
    for (let i = 0; i < 256; i += 1) {
      for (const proc of [...tasks]) {
        if (proc.done) continue;
        const execution = proc.core.runSlice(100_000);
        if (execution.kind === "halt") { proc.done = proc.finish(); release(proc.handles); }
        else assert.ok(["limit", "service-wait"].includes(execution.kind), JSON.stringify(execution.fault, (_, v) => typeof v === "bigint" ? v.toString() : v));
      }
      if (target.done) return target.done;
    }
    assert.fail("session task did not complete");
  }
  function attach(handles, fd, item) {
    assert.ok(item && !handles.has(fd));
    handles.set(fd, item);
    if (item.read) item.pipe.readers += 1;
    else item.pipe.writers += 1;
  }
  const frontHandles = new Map();
  const front = denied || euid !== uid || childUid !== uid || startupFault ? undefined : task(fs.readFileSync(output), restart ? ["restart"] : [], frontHandles, {
    uid: 65534,
    intercept({ number, input }) {
      if (number === 28) return pending.size === 0 ? null : { output: words(1) };
      if (number === 87) {
        const [master, channel] = decode(input).map(Number);
        assert.equal(master, 9);
        const item = pending.get(channel);
        if (!item) return { status: 10 };
        pending.delete(channel);
        const send = next++;
        const receive = next++;
        attach(frontHandles, send, item.send);
        attach(frontHandles, receive, item.receive);
        release(item.keep);
        delivered.push(channel);
        return { output: words(send, receive, uid) };
      }
      if (number === 88) {
        assert.deepEqual(decode(input), [9n]);
        return { output: words(changedIdentity ? uid + 1 : uid, 1000) };
      }
      if (number === 85) {
        assert.deepEqual(decode(input.subarray(0, 32)), [9n, 8n, 1n, 3n]);
        assert.equal(input.subarray(32).toString("utf8"), "你");
        saw85 = true;
        return { output: words(3) };
      }
    },
  });
  function cliTask(args) {
    const handles = new Map();
    let gate;
    return task(cli, args, handles, { uid, euid, beforePipe({number, input, deadline}) {
      if (number === 8 && Number(input.readBigUInt64LE()) === gate && startupFault === "gate") return { status: 16 };
      if (startupFault === 'not-ready' && number === 7 && deadline > 0n) {
        clock = deadline;
        return { status: 13 };
      }
    }, intercept({ number, input }) {
      if (number === 24) {
        clock = input.readBigUInt64LE();
        return { output: words(clock) };
      }
      if (number === 70 && startupFault === "credentials") return {status: 3};
      if (number === 46 && input.readBigUInt64LE() === 0n) {
        return startupFault === "terminal" ? {status: 21} : { output: words(120, 40, 0, 11) };
      }
      if (number === 13) {
        if (startupFault === "pipe" && handles.size === 4) return {status: 6};
        const p = pipe(); pipes.push(p);
        const read = next++; const write = next++;
        handles.set(read, { pipe: p, read: true });
        handles.set(write, { pipe: p, read: false });
        return { output: words(read, write) };
      }
      if (number === 2) {
        if (startupFault === "spawn") return {status: 10};
        const spawn = unpackSpawn(input);
        detached = false;
        assert.equal(spawn.program, "/bin/ime");
        assert.deepEqual(spawn.argv.slice(3), ["serve", "--offered", String(uid), "1000"]);
        assert.deepEqual(spawn.env, []);
        const inherited = new Map();
        assert.deepEqual(spawn.pairs.filter((_, i) => i % 2), [0, 1, 3, 4], "service inherits only protocol and startup pipes, no PTY descriptors");
        for (let i = 0; i < spawn.pairs.length; i += 2) attach(inherited, spawn.pairs[i + 1], handles.get(spawn.pairs[i]));
        gate = spawn.pairs[4] + 1;
        child = task(cli, spawn.argv.slice(1), inherited, { uid: childUid, hideSources: true, intercept({ number }) {
          if (number === 48) {
            if (startupFault === "detach") return {status: 3};
            detached = true; return { output: words(43, 43) };
          }
        } });
        children.push(child);
        return { output: words(42 + children.length) };
      }
      if (number === 86) {
        const [slave, channel, send, receive] = decode(input).map(Number);
        assert.equal(slave, 0);
        assert.ok(channel === 1 || channel === 2);
        if (channel === 1) {
          startOffers++;
          assert.ok(detached);
          assert.deepEqual(child.events, [], "no catalogue lookup before offer authentication");
          if (startOffers <= deniedOffers) return { status: 3 };
        }
        if (denied) return { status: 3 };
        if (pending.has(channel)) return { status: 8 };
        const keep = new Map();
        const writer = handles.get(send); const reader = handles.get(receive);
        assert.equal(writer.read, false); assert.equal(reader.read, true);
        assert.notEqual(writer.pipe, reader.pipe);
        attach(keep, send, writer); attach(keep, receive, reader);
        pending.set(channel, { send: writer, receive: reader, keep });
        return {};
      }
      if (number === 3) {
        if (!child?.done) return null;
        reaped = true;
        if (startupFault === "reap") return {status: 14};
        return { output: words(child.done.code) };
      }
      if (number === 29 && startupFault === 'not-ready') {
        terminated = true;
        return {};
      }
    } });
  }
  return { command: (args) => settle(cliTask(args)), finish: () => settle(front), finishChild: () => settle(child),
    revoke: () => { for (const {keep} of pending.values()) release(keep); pending.clear(); },
    evidence: () => ({ delivered, reaped, detached, child, children, pipes, saw85, startOffers, terminated }) };
}

function exerciseActivation(Runtime, binary, call) {
  const live = rawSession(Runtime, binary);
  assert.equal(live.step(), 'service-wait');
  const bridge = new Map([[75, {pipe:live.requests, read:false}], [76, {pipe:live.replies, read:true}]]);
  const source = '/work/large.dict.yaml';
  let serial = 0;
  let epoch = 0;
  const exchange = packet => {
    live.send(packet);
    assert.equal(live.step(), 'service-wait');
    return live.reply();
  };
  assert.equal(exchange(frame(16)).extra, 2);
  function publish(prefix) {
    const body = Array.from({length:8192}, (_, i) => `${prefix}${i}\tni hao${String.fromCharCode(97 + i % 26)}\t${(i * 109) % 8192}\n`).join('');
    files.set(source, Buffer.from(`---\nname: large\n...\n${body}`));
    const steps = [];
    let started;
    const result = call(['--control','75','76','init',source,'--name','large','--rows','8192','--payload-mib','8'], {
      intercept({number, input, deadline}) {
        if (number !== 7 && number !== 8) return;
        const fd = Number(input.readBigUInt64LE());
        if (!bridge.has(fd)) return;
        assert.ok(deadline > 0n && deadline <= clock + 500000000n);
        if (number === 7 && !live.replies.data.length) {
          const op = Number(live.requests.data.readBigUInt64LE(8));
          const start = performance.now();
          started ??= start;
          assert.equal(live.step(), 'service-wait');
          steps.push({op, ms: performance.now() - start});
          // Simulate scheduler delays at frame boundaries, in addition to
          // measuring the real guest work independently with performance.now.
          clock += 50000000n;
        }
        return shortPipes(bridge, input, number, 17);
      }
    });
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /published large[\s\S]*live service activated dictionary=large/);
    assert.ok(steps.length > 10 && steps[0].op === 19 && steps.at(-1).op === 21);
    assert.ok(steps.slice(1,-1).every(s => s.op === 20));
    const elapsedMs = performance.now() - started;
    const state = exchange(frame(16));
    assert.equal(state.extra, 3);
    assert.equal(state.body.toString(), 'large');
    assert.equal(exchange(frame(1, ++serial, 1, ++epoch, 1)).result, 1);
    let update;
    for (const ch of 'nihao') update = exchange(frame(3, ++serial, 1, epoch, 536870912 + ch.charCodeAt(0)));
    assert.equal(update.body.readBigUInt64LE(16), 8192n);
    const picked = exchange(frame(4, ++serial, 1, epoch, 0, update.extra));
    assert.equal(picked.result, 2);
    assert.equal(picked.body.toString(), prefix + Array.from({length:8192}, (_,i)=>i).find(i => (i * 109) % 8192 === 8191));
    console.log('PASS 8192 activated', JSON.stringify({prefix, elapsedMs, rounds:steps.length,
      worst:steps.reduce((a,b) => a.ms > b.ms ? a : b), selected:picked.body.toString()}));
  }
  publish('合成');
  publish('更新');
  assert.ok(live.server.events.every(([,name]) => !name.endsWith('.dict.yaml')));
  live.send(frame(18));
  assert.equal(live.step(), 'halt');
  assert.equal(live.server.finish().code, 0);
}

function exerciseProgress(call, ok) {
  // Many 64 KiB progress updates, but only four rows to sort. This exercises
  // the real streaming parser, status display and publication in a short test.
  const root = '/work/wide.dict.yaml';
  const comment = '#' + 'x'.repeat(8190) + '\n';
  const padding = comment.repeat(3072);
  files.set(root, Buffer.from('---\nname: wide\nimport_tables: [alpha, beta]\n...\n'));
  for (const name of ['alpha', 'beta']) {
    files.set(`/work/${name}.dict.yaml`, Buffer.from(`---\nname: ${name}\n...\n甲\tjia\t8\n${padding}乙\tyi\t5\n`));
  }
  let cli;
  const heap = [];
  cli = call(['init', root, '--rows', '4', '--payload-mib', '1'], {
    deferred:true, isTTY:true, readLimit:16384,
    intercept({ number, input }) {
      if (number === 8 && input.readBigUInt64LE(0) === 2n && input.includes('parse/validate')) {
        heap.push(cli.heapPointers()[0]);
      }
    },
  });
  let result;
  for (let i=0; i<256; i++) {
    result = cli.core.runSlice(2000000);
    if (result.kind !== 'limit' && result.kind !== 'yield') break;
  }
  assert.equal(result.kind, 'halt');
  const init = cli.finish();
  assert.equal(init.code, 0, init.err.slice(-350));
  assert.ok(heap.length >= 768 && typeof heap[0] === 'bigint', `progress updates: ${heap.length}`);
  // Resolving the next table can allocate its file name. Within each source
  // progress must not consume the process's finite string allocation space.
  for (const range of [heap.slice(2, 380), heap.slice(390, 768)]) assert.equal(new Set(range).size, 1);
  assert.match(init.err, /checked=4 accepted=4 files=3\/3/u);
  assert.match(init.err, /build \[={20}\]/u);
  assert.ok(init.err.endsWith('\n'));
  assert.match(init.out, /published wide /u);
  assert.ok(!directories.has('/work/home/.ime/.lock'));
  assert.match(ok(['index','verify','wide','--sources']).out, /files=3/u);
  assert.match(ok(['query','jia']).out, /^甲/mu);
  console.log(`PASS IME progress: ${heap.length} updates over 48 MiB, stable heap within each table, published, unlocked, verified and queried`);

  exerciseLoadDeadlines(call);
}

function exerciseSwitch(Runtime, binary, ok, call) {
  const publish = (name, word) => {
    const source = `/work/${name}.dict.yaml`;
    files.set(source,Buffer.from(`---\nname: ${name}\n...\n${word}\tni\t1\n`));
    ok(['init',source,'--name',name,'--rows','32','--payload-mib','1']);
    return ok(['dict','info',name]).out.match(/^index=(.+)$/m)[1];
  };
  const first = publish('one','一');
  const live = rawSession(Runtime,binary);
  assert.equal(live.step(),'service-wait');
  const send = (...args) => {
    live.send(frame(...args)); assert.equal(live.step(),'service-wait'); return live.reply();
  };
  let seq = 0, epoch = 0;
  const focus = () => send(1,++seq,1,++epoch,1);
  const chord = Number(focus().body.readBigUInt64LE(48));
  const key = (event, flag=0) => send(3,++seq,1,epoch,event,flag);
  const switchKey = () => key(chord,1);
  const selected = () => send(16).body.toString();
  const bridge = new Map([[75,{pipe:live.requests,read:false}],[76,{pipe:live.replies,read:true}]]);
  const configure = (value) => {
    const result = ok(['--control','75','76','config','set','toggle-key',value], {
      intercept({number,input}) {
        if (number!==7 && number!==8) return;
        const fd = Number(input.readBigUInt64LE());
        if (!bridge.has(fd)) return;
        if (fd===76 && !live.replies.data.length) assert.equal(live.step(),'service-wait');
        return shortPipes(bridge,input,number);
      }
    });
    assert.match(result.out,/live service activated dictionary=one/);
    return Number(focus().body.readBigUInt64LE(40));
  };
  const shift = 3*536870912 + 1114112 + 225;
  const ctrlSpace = 536870912 + 4*2097152 + 32;
  assert.equal(configure('shift'),shift);
  assert.equal(ok(['config','get','toggle-key']).out,'Shift\n');
  assert.match(ok(['config','list']).out,/toggle-key=Shift\n/);
  for (const [name,value] of [['dict-key','Shift'],['scheme-key','shift'],['toggle-key','Ctrl+Shift+D'],['toggle-key','Ctrl']]) {
    assert.equal(call(['config','set',name,value]).code,2);
  }
  assert.equal(key(ctrlSpace).result,0);
  assert.equal(key(shift).body.readBigUInt64LE(32),1n);
  assert.equal(key(shift).body.readBigUInt64LE(32),3n);
  const fresh = rawSession(Runtime,binary);
  fresh.send(frame(1,1,1,1,1)); assert.equal(fresh.step(),'service-wait');
  assert.equal(Number(fresh.reply().body.readBigUInt64LE(40)),shift);
  assert.equal(configure('Shift'),shift);
  assert.equal(configure('Ctrl+Space'),ctrlSpace);
  assert.equal(ok(['config','get','toggle-key']).out,'Ctrl+Space\n');
  assert.equal(key(shift).result,0);
  assert.equal(key(ctrlSpace).body.readBigUInt64LE(32),1n);
  assert.equal(key(ctrlSpace).body.readBigUInt64LE(32),3n);
  console.log('PASS Shift toggle: normalization, conflict rejection, live reload, fresh resident and Ctrl+Space restore');
  const snapshot = live.server.events.length;
  const heap = live.server.heapPointers();
  for (let i=0;i<12;i++) assert.equal(key(chord,i%2).result,1);
  assert.equal(live.server.events.length,snapshot,'single dictionary must not reopen even its own index');
  assert.deepEqual(live.server.heapPointers(),heap);
  const second = publish('two','二');
  assert.equal(send(17).result,0); focus();
  assert.equal(selected(),'one');
  const old = key(536870912+110);
  assert.equal(old.result,1);
  const prepare = () => {
    let reply = switchKey();
    assert.equal(reply.result,-115);
    let rounds = 0;
    do {
      const ticket = reply.extra;
      reply = send(20,0,0,0,ticket); rounds++;
      assert.ok(reply.extra > ticket && rounds < 50);
    } while (reply.result===3);
    assert.ok(rounds>=2); assert.equal(reply.result,4); return reply.extra;
  };
  const abandoned = prepare();
  assert.equal(selected(),'one');
  send(2,++seq,0,++epoch);
  assert.equal(send(21,0,0,0,abandoned).result,-116);
  focus();
  assert.equal(send(4,++seq,1,epoch,0,old.extra).result,-116);
  const commit = prepare();
  assert.equal(send(21,0,0,0,commit).body.toString(),'two');
  assert.equal(send(21,0,0,0,commit).result,-116);
  const broken = files.get(first);
  broken[broken.length-1] ^= 1;
  let next = switchKey(); assert.equal(next.result,-115);
  for (let n=0;n<20 && (next.result===-115 || next.result===3);n++) next = send(20,0,0,0,next.extra);
  assert.equal(next.result,-74); assert.equal(selected(),'two');
  const candidate = key(536870912+110);
  assert.equal(send(4,++seq,1,epoch,0,candidate.extra).body.toString(),'二');
  broken[broken.length-1] ^= 1;
  assert.equal(key(chord).result,1); assert.equal(selected(),'one');
  assert.ok(live.server.events.some(([op,path])=>op==='open' && path===second));
  const warm = live.server.heapPointers();
  for (let n=0;n<8;n++) assert.equal(send(21,0,0,0,prepare()).result,0);
  assert.deepEqual(live.server.heapPointers(),warm);
  console.log('PASS dictionary chord: no single-index I/O, staged switch, Blur, replay, damage, old client and stable heap');
}

function exerciseMemo(Runtime, binary, call, ok) {
  // 128 long ASCII rows keep the test small while crossing a digest boundary.
  const rows = 128, stride = 16386, payload = rows * stride, text = 32 + rows * 20;
  const data = Buffer.alloc(text + payload + rows * 16);
  const put = (offset, ...values) => values.forEach((v,i)=>data.writeUInt32LE(v>>>0,offset+4*i));
  put(0,0x31454d49,1,data.length,rows,payload);
  data.fill(98,text,text+payload);
  data.fill(97,text,text+stride);
  for (let i=0;i<rows;i++) put(32+20*i,i*stride,stride-2,1,1,0);
  for (const base of [text+payload,text+payload+rows*8]) {
    put(base,-1);
    for (let i=0;i<rows;i++) put(base+(rows+i)*4,i);
    for (let i=rows-1;i>0;i--) put(base+4*i,data.readUInt32LE(base+8*i));
  }
  let hash = 2166136261;
  for (let i=0;i<data.length;i+=4) hash = Math.imul(hash ^ data.readUInt32LE(i),16777619);
  put(28,hash);
  const name = '/data/.ime-demo-1/data.idx';
  files.set('/work/home/.ime/catalog', Buffer.from('IME-CATALOG-1\nsettings\tdemo\tpinyin\t8\t262144\t32\tCtrl+Space\tCtrl+Shift+D\tCtrl+Shift+S\ndict\tdemo\t/work/demo.dict.yaml\tdemo\t/data\t1\n'));
  files.set(name,data);
  const verify = ['index','verify','demo'], query = ['query','a'];
  const cold = ok(verify);
  assert.equal(records.size,1);
  const [key,record] = [...records][0];
  const sha = bytes=>createHash('sha256').update(bytes).digest();
  const chunk = 2097152;
  const root = sha(Buffer.concat([Buffer.from('IM1ROOT1'),words(1,data.length,chunk),sha(data.subarray(0,chunk)),sha(data.subarray(chunk))]));
  assert.deepEqual(record.subarray(16),root);
  const warm = ok(query);
  assert.equal(warm.out,'a'.repeat(stride-2)+'\n');
  assert.ok(warm.slices * 2 < cold.slices,JSON.stringify([warm.slices,cold.slices]));
  assert.ok(ok(verify).slices > warm.slices*2);
  const live = rawSession(Runtime,binary);
  assert.equal(live.step(),'service-wait');
  live.send(frame(16)); assert.equal(live.step(),'service-wait'); assert.equal(live.reply().extra,3);
  assert.ok(live.server.events.some(([op])=>op==='memo'));
  data[data.length-1] ^= 1;
  // A same-uid app can write a perfectly matching digest in the ordinary
  // private-record namespace. It cannot write the validator's namespace.
  const forged = sha(Buffer.concat([Buffer.from('IM1ROOT1'),words(1,data.length,chunk),sha(data.subarray(0,chunk)),sha(data.subarray(chunk))]));
  records.set(key.replace(':image:',':'),Buffer.concat([record.subarray(0,16),forged]));
  assert.notEqual(call(query).code,0);
  live.send(frame(17)); assert.equal(live.step(),'service-wait'); assert.equal(live.reply().result,-74);
  live.send(frame(16)); assert.equal(live.step(),'service-wait'); assert.equal(live.reply().extra,7);
  data[data.length-1] ^= 1;
  records.set(key,Buffer.alloc(48));
  assert.ok(ok(query).slices > warm.slices*2);
  assert.deepEqual(records.get(key),Buffer.alloc(48));
  records.clear();
  for (const opts of [{rejectOp:115},{rejectOp:103},{rejectMemoWrite:true}]) {
    assert.ok(ok(query,opts).slices > warm.slices*2); assert.equal(records.size,0);
  }
  ok(query); assert.deepEqual(records.get(key),record);
  assert.ok(ok(query,{uid:1001}).slices > warm.slices*2);
  assert.equal(records.size,2);
  const short = ok(query,{readLimit:997});
  assert.ok(short.events.some(([op])=>op==='memo'));
  console.log('PASS memo', {bytes:data.length,coldMs:cold.ms,warmMs:warm.ms,coldSlices:cold.slices,warmSlices:warm.slices});
}

function exerciseLoadDeadlines(call) {
  // Virtual clock: sustained progress can outlive the old 180 s ceiling.
  // A replay, a stalled round or even a constantly advancing peer at the
  // absolute cutoff must not publish an index or send another ticket.
  for (const [scenario, rounds, elapsed, stop, code] of [
    ['slow', 960, 200000000n, 962, 0],
    ['stall', 320, 100000000n, 310, 3],
    ['replay', 320, 100000000n, 260, 3],
    ['hard-limit', 1600, 400000000n, 1500, 3],
    ['redirected', 95, 100000000n, 97, 0],
  ]) {
    let now = 1n, count = 0, response;
    const tty = scenario !== 'redirected';
    const reload = call(['--control', '75', '76', 'reload'], {isTTY:tty, intercept({ number, input, deadline }) {
      if (number === 41) return {output:words(now,0)};
      if (number === 8 && input.readBigUInt64LE() === 75n) {
        const [,op,,,,ticket] = decode(input.subarray(16)).map(Number);
        assert.equal(deadline, now + 500000000n > 600000000001n ? 600000000001n : now + 500000000n);
        assert.equal(ticket, count);
        assert.equal(op, count === 0 ? 19 : count === rounds + 1 ? 21 : 20);
        count++;
        response = op === 21 ? Buffer.concat([frame(149,0,0,0,0,3,4),Buffer.from('wide')])
          : frame(128+op,0,0,0,count === rounds+1 ? 4 : 3,scenario === 'replay' && count === 260 ? count-1 : count);
        return {output:words(64)};
      }
      if (number === 7 && input.readBigUInt64LE() === 76n) {
        const chunk = response.subarray(0, Number(input.readBigUInt64LE(8)));
        response = response.subarray(chunk.length);
        if (!response.length) now += scenario === 'stall' && count === 310 ? 500000001n : elapsed;
        return {output:Buffer.concat([words(chunk.length),chunk])};
      }
    }});
    assert.equal(reload.code, code, scenario);
    assert.equal(count, stop, scenario);
    assert.ok(reload.err.endsWith('\n'), scenario);
    if (tty) {
      assert.match(reload.err, /^\rime: activating, steps=1\r/u);
      assert.equal(reload.err.match(/\n/gu).length, code ? 2 : 1, scenario);
    } else {
      assert.doesNotMatch(reload.err, /\r/u);
      assert.deepEqual(reload.err.trim().split('\n').map(line => Number(line.split('=')[1])), [1,32,64,96]);
    }
    if (code) assert.doesNotMatch(reload.out, /index=ready/u);
    else assert.match(reload.out, /dictionary=wide\nindex=ready/u);
  }
  console.log('PASS IME load: 192 s simulated progress, 500 ms stall, replay, 600 s cap, TTY redraw and redirected lines');
}

function exerciseSmall(Runtime, binary, call, ok) {
  for (const [reply, diagnostic] of [
    [frame(144).subarray(0, 17), /closed the management stream before a complete reply/],
    [frame(145), /invalid ZIM1 management reply fields/],
    [Buffer.concat([frame(144, 0, 0, 0, 0, 1, 1), Buffer.from("-")]), /invalid ZIM1 management reply fields/],
    [frame(144, 0, 0, 0, (1n << 64n) - 74n), /terminal or service rejected the control request or index/],
  ]) {
    let from = 0;
    const result = call(["--control", "75", "76", "status"], { intercept({ number, input }) {
      if (number === 8 && input.readBigUInt64LE() === 75n) return {output:words(input.length - 16)};
      if (number === 7 && input.readBigUInt64LE() === 76n) {
        const chunk = reply.subarray(from, from + Math.min(Number(input.readBigUInt64LE(8)), 1));
        from += chunk.length;
        return {output:Buffer.concat([words(chunk.length), chunk])};
      }
    } });
    assert.equal(result.code, 3);
    assert.match(result.err, diagnostic);
  }
  const root = "/work/词库/custom.dict.yaml";
  const shared = "/work/词库/shared.dict.yaml";
  const catalog = "/work/home/.ime/catalog";
  const data = (name, rows, imports = "") => Buffer.from(`---\nname: ${name}\n${imports}...\n${rows}`);
  files.set(root, data("root", "合成\tni hao\t60%\n前缀\tni hao\t51.5%\n", "import_tables: [shared]\n"));
  files.set(shared, data("shared", "第二\tni hao\t53\n你\tni\t4\n"));
  assert.match(ok(["help"]).out, /--index-dir/);
  assert.match(ok(["status"], { currentKernel: true }).out, /not attached/);
  assert.equal(call(["restart"]).code, 3);
  const unsupported = call(["init", root, "--table", "root"], { currentKernel: true });
  assert.equal(unsupported.code, 1);
  assert.match(unsupported.err, /ZKABI2 operation unsupported/);
  assert.equal(files.has(catalog), false);
  const syncDenied = call(["init", root, "--table", "root"], { rejectSync: () => true });
  assert.equal(syncDenied.code, 1);
  assert.match(syncDenied.err, /directory sync failed before publication/);
  assert.doesNotMatch(syncDenied.out, /published/);
  assert.equal(files.has(catalog), false);

  // Start before any catalogue exists. Publication must reload the same
  // offered child over channel 2, with no restart or source access by it.
  const emptySession = offeredSession(Runtime, binary);
  assert.equal(emptySession.command(['start', '--quiet']).code, 0);
  const resident = emptySession.evidence().child;
  assert.match(emptySession.command(['status']).out, /service=running.*index=unavailable/s);
  const published = emptySession.command(['init', root, '--table', 'root', '--name', 'first', '--index-dir', '/data']);
  assert.equal(published.code, 0, JSON.stringify(published));
  assert.match(published.out, /published first/);
  assert.match(published.err, /activating, steps=1/);
  assert.match(published.out, /live service activated dictionary=first/);
  assert.match(emptySession.command(['status']).out, /service=running.*dictionary=first.*index=ready/s);
  assert.equal(emptySession.evidence().child, resident);
  assert.equal(emptySession.evidence().saw85, true);
  assert.match(emptySession.command(['stop']).out, /service=stopping/);
  assert.equal(emptySession.finish().code, 0);
  assert.deepEqual(emptySession.evidence().delivered, [1, 2, 2, 2, 2]);
  assert.equal(resident.done.code, 0);
  files.delete(catalog);

  const init = ok(["init", "词库/custom.dict.yaml", "--table", "root", "--name", "first", "--index-dir", "/data"],
    { readLimit: 5, writeLimit: 11 });
  assert.match(init.err, /parse\/validate .*checked=4 accepted=4 files=2\/2/);
  assert.match(init.err, /build \[={20}\]/);
  assert.doesNotMatch(init.err, /\r/);
  assert.match(init.out, /published first \/data\//);
  assert.deepEqual(init.events.filter(([event]) => event === "rename").map(([, , to]) => path.posix.basename(to)), ["data.idx", "catalog"]);
  assert.match(ok(["dict", "list"]).out, /\* first/);
  assert.match(ok(["dict", "info", "first"]).out, /source=\/work\/词库\/custom.dict.yaml/);
  assert.match(ok(["dict", "check", "first"]).out, /rows=4 files=2/);
  assert.match(ok(["index", "verify", "first"], { hideSources: true }).out, /rows=4/);
  assert.match(ok(["index", "verify", "first", "--sources"]).out, /sources unchanged files=2/);
  fileTimes.set(shared, 100);
  const stale = call(["index", "verify", "first", "--sources"]);
  assert.equal(stale.code, 1);
  assert.match(stale.err, /source changed.*shared\.dict\.yaml/);
  assert.match(ok(["index", "verify", "first"], { hideSources: true }).out, /rows=4/);
  fileTimes.delete(shared);
  assert.equal(ok(["query", "ni'hao"], { hideSources: true, currentKernel: true }).out, "合成\n第二\n前缀\n");
  ok(["config", "set", "page-size", "1"]);
  assert.equal(ok(["config", "get", "page-size"]).out, "1\n");
  assert.match(ok(["config", "list"]).out, /toggle-key=Ctrl\+Space/);
  assert.equal(call(["config", "set", "dict-key", "Ctrl+Space"]).code, 2);
  ok(["config", "set", "dict-key", "Alt+Shift+D"]);
  assert.equal(ok(["config", "get", "dict-key"]).out, "Alt+Shift+D\n");
  assert.equal(ok(["query", "nihao", "--page", "2"], { hideSources: true }).out, "第二\n");
  ok(["scheme", "use", "ascii"]);
  assert.match(ok(["scheme", "list"]).out, /active=ascii/);
  assert.equal(call(["query", "ni"]).code, 2);
  const switched = ok(["scheme", "use", "pinyin"], { hideSources: true });
  assert.ok(!switched.events.some(([, name]) => name.endsWith(".dict.yaml")));

  const b = "/work/词库/second.dict.yaml";
  files.set(b, data("second", "另外\tni hao\t3\n"));
  const add = ok(["dict", "add", b], { isTTY: true });
  assert.match(add.err, /\rime: parse\/validate/);
  const use = ok(["dict", "use", "second"], { hideSources: true });
  assert.ok(!use.events.some(([, name]) => name.endsWith(".dict.yaml")));
  assert.equal(ok(["query", "nihao"], { hideSources: true }).out, "另外\n");

  let existing = text(catalog);
  for (const opts of [{ rejectOp: 12 }, { rejectOp: 98 }, { rejectRename: (_, target) => target === catalog }]) {
    const fail = call(["index", "rebuild", "second"], opts);
    assert.notEqual(fail.code, 0);
    assert.equal(text(catalog), existing);
    assert.equal(ok(["query", "nihao"], { hideSources: true }).out, "另外\n");
  }
  const guard = call(["config", "set", "page-size", "2"], { beforeRename: (_, target) => {
    if (target === catalog) fileTimes.set(catalog, 100);
  } });
  assert.equal(guard.code, 1);
  assert.equal(text(catalog), existing, "conditional rename must preserve a concurrently changed target");
  fileTimes.delete(catalog);
  const uncertain = call(["index", "rebuild", "second"], { rejectSync: (dir, nth) => dir === path.posix.dirname(catalog) && nth > 1 });
  assert.equal(uncertain.code, 1);
  assert.match(uncertain.err, /durability is unknown/);
  assert.doesNotMatch(uncertain.out, /published/);
  assert.notEqual(text(catalog), existing, "rename happened before the durability failure");
  assert.match(ok(["index", "recover"]).out, /recovered committed catalog/);
  existing = text(catalog);
  const source = files.get(b);
  files.set(b, data("second", "文\t\t10\n"));
  const bad = call(["index", "rebuild", "second"]);
  assert.match(bad.err, /second\.dict\.yaml:4:5: missing code/);
  assert.equal(text(catalog), existing);
  files.set(b, source);
  const missing = "/work/词库/missing-test.dict.yaml";
  files.set(missing, data("missing-test", "", "import_tables: [missing]\n"));
  assert.match(call(["init", missing]).err, /missing-test\.dict\.yaml:3:0: missing import_tables source -> .*missing\.dict\.yaml/);
  assert.equal(text(catalog), existing);
  const damage = ok(["dict", "info", "second"]).out.match(/^index=(.+)$/m)[1];
  files.get(damage)[40] ^= 64;
  assert.notEqual(call(["query", "nihao"], { hideSources: true }).code, 0);
  assert.notEqual(call(["dict", "use", "second"], { hideSources: true }).code, 0);
  ok(["index", "rebuild", "second"]);
  assert.notEqual(text(catalog), existing);
  assert.equal(ok(["query", "nihao"], { hideSources: true }).out, "另外\n");
  ok(["dict", "use", "first"], { hideSources: true });
  startProbe(Runtime, binary);

  for (const uid of [1000, 0]) {
    const pty = offeredSession(Runtime, binary, { uid, restart: uid === 1000, deniedOffers: uid === 1000 ? 1 : 0 });
    const started = pty.command(uid === 0 ? ["start"] : ["start", "--quiet"]);
    assert.equal(started.code, 0, JSON.stringify(started));
    if (uid === 0) assert.match(started.out, /service=offered/);
    else assert.equal(started.out, "");
    assert.match(pty.command(["status"]).out, /service=running.*dictionary=first/s);
    assert.equal(pty.command(["reload"]).code, 0);
    if (uid === 1000) {
      assert.equal(pty.command(["scheme", "use", "ascii"]).code, 0);
      assert.match(pty.command(["status"]).out, /scheme=ascii/);
      assert.equal(pty.command(["scheme", "use", "pinyin"]).code, 0);
      assert.match(pty.command(["restart"]).out, /previous service stopped.*service=offered/s);
      assert.match(pty.command(["status"]).out, /scheme=pinyin/);
    }
    assert.match(pty.command(["stop"]).out, /service=stopping/);
    assert.equal(pty.finish().code, 0);
    const { child, children, delivered, pipes, saw85, startOffers } = pty.evidence();
    assert.equal(child.done.code, 0);
    assert.deepEqual(delivered, uid === 0 ? [1, 2, 2, 2] : [1, 2, 2, 2, 2, 2, 2, 1, 2, 2]);
    assert.ok(children.every(({ done }) => done?.code === 0));
    assert.ok(saw85);
    assert.equal(startOffers, uid === 0 ? 1 : 3);
    assert.ok(pipes.every(({ readers, writers }) => readers === 0 && writers === 0));
  }
  for (const options of [{ denied: true, uid: 65534 }, { euid: 0 }, { childUid: 1001 }]) {
    const pty = offeredSession(Runtime, binary, options);
    const failed = pty.command(["start", "--quiet"]);
    assert.equal(failed.code, 3, JSON.stringify(failed));
    assert.equal(failed.out, "");
    assert.equal(failed.err, "");
    const { child, reaped, pipes } = pty.evidence();
    if (child) {
      assert.ok(reaped);
      assert.deepEqual(child.events, [], "denied or wrong credentials may not read user state");
    }
    assert.ok(pipes.every(({ readers, writers }) => readers === 0 && writers === 0));
  }
  for (const startupFault of ["credentials", "terminal", "pipe", "spawn", "detach", "not-ready", "gate", "reap"]) {
    const pty = offeredSession(Runtime, binary, { startupFault, denied: startupFault === "reap" });
    const failure = pty.command(["start", "--quiet"]);
    assert.deepEqual([failure.code, failure.out, failure.err], [3, "", ""], startupFault);
    pty.revoke();
    assert.ok(pty.evidence().pipes.every(({readers, writers}) => readers === 0 && writers === 0), startupFault);
    if (startupFault === 'not-ready') assert.ok(pty.evidence().terminated && pty.evidence().reaped);
  }
  const manualDenied = offeredSession(Runtime, binary, {denied: true});
  assert.match(manualDenied.command(["start"]).err, /offer to authenticated foreground PTY \(ZKABI2 op 86\)/);
  for (const args of [["--state-dir", "/bad\tpath", "start", "--quiet"], ["start", "--quiet", "extra"]]) {
    const failure = call(args);
    assert.deepEqual([failure.code, failure.out, failure.err], [2, "", ""]);
  }
  const changedOwner = offeredSession(Runtime, binary, { changedIdentity: true });
  assert.equal(changedOwner.command(["start", "--quiet"]).code, 0, "offered is not an attachment confirmation");
  assert.equal(changedOwner.finish().code, 1, "foreground UID recheck refuses the old offer");
  assert.equal(changedOwner.finishChild().code, 0, "refused frontend closed both streams and child exits on EOF");
  assert.equal(changedOwner.evidence().saw85, false);
  assert.ok(changedOwner.evidence().pipes.every(({ readers, writers }) => readers === 0 && writers === 0));

  const live = rawSession(Runtime, binary);
  assert.equal(live.step(), "service-wait", "idle resident waits on its request pipe");
  function exchange(op, ticket = 0) {
    live.send(frame(op, 0, 0, 0, ticket));
    assert.equal(live.step(), "service-wait");
    const reply = live.reply();
    assert.equal(reply.op, op + 128);
    return reply;
  }
  const old = exchange(19);
  assert.equal(old.result, 3);
  const replacement = exchange(19);
  assert.ok(replacement.extra > old.extra);
  assert.equal(exchange(20, old.extra).result, -116, 'a superseded step cannot run');
  assert.equal(exchange(21, replacement.extra).result, -116, 'not prepared');
  let pending = replacement;
  while (pending.result === 3) pending = exchange(20, pending.extra);
  assert.equal(pending.result, 4);
  assert.equal(exchange(16).body.toString(), 'first');
  assert.equal(exchange(21, pending.extra).result, 0);
  assert.equal(exchange(21, pending.extra).result, -116, 'an install ticket cannot be replayed');
  function control([command, ...args], override = {}) {
    const bridge = new Map([[75, { pipe: live.requests, read: false }], [76, { pipe: live.replies, read: true }]]);
    return call(["--control", "75", "76", command, ...args], { ...override, intercept({ number, input, deadline }) {
      if (number !== 7 && number !== 8) return undefined;
      const fd = Number(input.readBigUInt64LE());
      if (!bridge.has(fd)) return undefined;
      assert.ok(deadline > 0n);
      if (number === 7 && live.replies.data.length === 0) live.step();
      return shortPipes(bridge, input, number);
    } });
  }
  assert.match(control(["status"]).out, /service=running.*dictionary=first.*index=ready/s);
  // Advance a deterministic guest clock at complete frame boundaries. No
  // request may borrow time from a previous one or claim success at Prepared.
  for (const fault of ['none', 'deadline', 'replay', 'lost-final', 'early-success']) {
    const packets = [];
    let at = 10000n;
    let response;
    const result = call(['--control', '75', '76', 'reload'], { intercept({number, input, deadline}) {
      if (number === 41) return {output:words(at, 0)};
      if (number === 8 && input.readBigUInt64LE() === 75n) {
        assert.equal(deadline, at + 500000000n);
        const [, op, , , , ticket] = decode(input.subarray(16)).map(Number);
        packets.push([op, ticket]);
        const i = packets.length;
        if (op === 21) response = fault === 'lost-final' ? Buffer.alloc(0) :
          Buffer.concat([frame(149, 0, 0, 0, 0, 3, 5), Buffer.from('first')]);
        else response = frame(128 + op, 0, 0, 0, fault === 'early-success' ? 0 : i < 4 ? 3 : 4, fault === 'replay' ? 2 : i + 1);
        return {output: words(64)};
      }
      if (number === 7 && input.readBigUInt64LE() === 76n) {
        const n = Number(input.readBigUInt64LE(8));
        const chunk = response.subarray(0, n);
        response = response.subarray(chunk.length);
        if (!response.length) at += fault === 'deadline' ? 500000001n : 200000000n;
        return {output:Buffer.concat([words(chunk.length), chunk])};
      }
    }});
    if (fault === 'none') {
      assert.deepEqual(packets, [[19,0],[20,2],[20,3],[20,4],[21,5]]);
      assert.equal(result.code, 0);
      assert.match(result.out, /dictionary=first.*index=ready/s);
    } else {
      assert.equal(result.code, 3, fault);
      assert.doesNotMatch(result.out, /service=running|index=ready/);
      assert.equal(packets.length, fault === 'lost-final' ? 5 : fault === 'replay' ? 2 : 1);
    }
  }
  assert.equal(control(["scheme", "use", "ascii"]).code, 0);
  assert.match(control(["status"]).out, /scheme=ascii/);
  live.send(frame(1, 1, 100, 1, 1));
  assert.equal(live.step(), "service-wait");
  assert.equal(live.reply().body.readBigUInt64LE(32), 1n);
  live.send(frame(3, 2, 100, 1, 536870912 + 110));
  assert.equal(live.step(), "service-wait");
  assert.equal(live.reply().result, 0);
  live.send(frame(3, 2, 100, 1, 536870912 + 110));
  assert.equal(live.step(), "service-wait");
  assert.equal(live.reply().result, -116, "duplicate serial");

  const liveIndex = ok(["dict", "info", "first"]).out.match(/^index=(.+)$/m)[1];
  const sound = Buffer.from(files.get(liveIndex));
  files.delete(liveIndex);
  const missingGeneration = control(["reload"]);
  assert.equal(missingGeneration.code, 3);
  assert.match(missingGeneration.err, /-116/);
  assert.match(control(["status"]).out, /service=running.*index=ready.*health=catalog or index error/s);
  files.set(liveIndex, Buffer.from(sound));
  files.get(liveIndex)[40] ^= 64;
  assert.equal(control(["reload"]).code, 3);
  assert.match(control(["status"]).out, /index=ready.*health=catalog or index error/s);
  live.send(frame(3, 3, 100, 1, 536870912 + 110));
  assert.equal(live.step(), "service-wait");
  assert.equal(live.reply().result, -116, "failed reload retains the index but revokes the old text context");
  files.set(liveIndex, sound);
  assert.equal(control(["scheme", "use", "pinyin"]).code, 0);
  const heap = live.server.heapPointers();
  assert.ok(heap.some((pointer) => pointer > 0n));
  for (let i = 0; i < 256; i += 1) live.send(frame(17));
  assert.equal(live.step(), "service-wait");
  for (let i = 0; i < 256; i += 1) assert.equal(live.reply().result, 0);
  assert.deepEqual(live.server.heapPointers(), heap, "reloads must not advance any module heap once both arenas are warm");
  live.send(Buffer.concat([
    frame(1, 4, 100, 2, 1), frame(3, 5, 100, 2, 536870912 + 110),
    frame(2, 6, 0, 3), frame(4, 7, 100, 2, 0, 1),
  ]));
  assert.equal(live.step(), "service-wait");
  assert.equal(live.reply().result, 1);
  assert.equal(live.reply().result, 1);
  assert.equal(live.reply().result, 0);
  const revoked = live.reply();
  assert.equal(revoked.result, -116);
  assert.equal(revoked.body.length, 0, "no stale commit survives Blur");
  ok(['dict', 'use', 'second'], {hideSources:true});
  const prepare = () => {
    let response = exchange(19);
    assert.equal(response.result, 3);
    while (response.result === 3) response = exchange(20, response.extra);
    assert.equal(response.result, 4);
    assert.equal(exchange(16).body.toString(), 'first', 'prepared bank remains invisible');
    return response.extra;
  };
  const withdrawn = prepare();
  live.send(frame(2, 8, 0, 4));
  assert.equal(live.step(), 'service-wait');
  assert.equal(live.reply().result, 0);
  assert.equal(exchange(21, withdrawn).result, -116, 'focus loss revoked prepared bank');
  const fresh = prepare();
  assert.equal(exchange(21, fresh).body.toString(), 'second');
  assert.equal(exchange(16).body.toString(), 'second');
  ok(['dict', 'use', 'first'], {hideSources:true});
  assert.match(control(['reload']).out, /dictionary=first.*index=ready/s);
  assert.doesNotMatch(JSON.stringify(live.server.events), /\.dict\.yaml/);
  assert.match(control(["stop"]).out, /service=stopping/);
  assert.equal(live.step(), "halt");
  assert.equal(live.server.finish().code, 0);

  for (const badWire of [frame(3, 1, 1, 1, 0, 0, 1), frame(1, 1, 10, 1, 1).subarray(0, 27), frame(99)]) {
    const broken = rawSession(Runtime, binary);
    broken.send(badWire);
    broken.requests.writers = 0;
    assert.equal(broken.step(), "halt");
    assert.equal(broken.server.finish().code, 1);
    assert.equal(broken.replies.data.length, 0);
  }
  const ended = rawSession(Runtime, binary);
  ended.requests.writers = 0;
  assert.equal(ended.step(), "halt");
  assert.equal(ended.server.finish().code, 0);
  const receiverGone = rawSession(Runtime, binary);
  receiverGone.replies.readers = 0;
  receiverGone.send(frame(16));
  assert.equal(receiverGone.step(), "halt");
  assert.equal(receiverGone.server.finish().code, 1);
  for (const credentials of [{ uid: 1000, euid: 0 }, { uid: 0, euid: 1000 }]) {
    const rootOnly = rawSession(Runtime, binary, credentials);
    assert.equal(rootOnly.step(), "halt");
    assert.equal(rootOnly.server.finish().code, 1);
    assert.deepEqual(rootOnly.server.events, [], "root rejection precedes catalog access");
  }
  const noCatalog = rawSession(Runtime, binary, { env: ["IME_STATE_DIR=/work/unregistered"] });
  noCatalog.send(Buffer.concat([frame(1, 1, 200, 1, 1), frame(3, 2, 200, 1, 536870912 + 110), frame(18)]));
  assert.equal(noCatalog.step(), "halt");
  assert.equal(noCatalog.reply().body.readBigUInt64LE(32), 2n);
  assert.equal(noCatalog.reply().result, 0, "keyboard passes with no dictionary");
  assert.equal(noCatalog.reply().result, 0);

  ok(["dict", "use", "second"], { hideSources: true });
  const purge = ok(["dict", "remove", "second", "--purge"]);
  assert.ok(purge.events.some(([event, name]) => event === "remove" && name.endsWith("data.idx")));
  assert.deepEqual(files.get(b), source);
  assert.match(ok(["status"]).out, /dictionary=\n/);
  assert.equal(ok(["query", "nihao", "--dict", "first"], { hideSources: true }).out, "合成\n");
  const firstIndex = ok(["dict", "info", "first"]).out.match(/^index=(.+)$/m)[1];
  ok(["dict", "remove", "first"]);
  assert.ok(files.has(firstIndex) && files.has(root));
  const saved = files.get(catalog);
  files.set(catalog, Buffer.from("IME-CATALOG-1\n"));
  assert.match(call(["status"]).err, /read catalog/);
  files.set(catalog, saved);
  ok(["--state-dir", "/work/custom-state", "config", "set", "page-size", "3"]);
  assert.equal(ok(["--state-dir", "/work/custom-state", "config", "get", "page-size"]).out, "3\n");
  console.log("IME CLI and service passed: ZKABI2 filesystem, source freshness, private pipes, authenticated PTY offer/control/restart, foreground commit, 256 reloads and fault recovery");
}

try {
  const { outputFiles: [bundle] } = await build({ stdin: { contents: `export { ZerOS } from "./Native/ZbinRuntime";`,
    resolveDir: path.join(repo, "ZerOS-PRO/Hardware/Cpu") }, bundle: true, write: false,
  format: "esm", platform: "node", target: "es2022" });
  const { ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString("base64")}`);
  const Runtime = ZerOS.Hardware.Cpu.ZbinRuntime;
  const binary = compile();
  const call = (args, opt) => run(Runtime, binary, args, opt);
  const ok = (args, opt) => {
    const result = call(args, opt);
    assert.equal(result.code, 0, `${args.join(" ")}\n${result.out}\n${result.err}`);
    return result;
  };
  if (switchOnly) exerciseSwitch(Runtime,binary,ok,call);
  else if (memoOnly) exerciseMemo(Runtime,binary,call,ok);
  else if (deadlinesOnly) exerciseLoadDeadlines(call);
  else if (progressOnly) exerciseProgress(call, ok);
  else if (activation) exerciseActivation(Runtime, binary, call);
  else if (scale) exerciseScale({ files, fileTimes, call, ok, frame, live: () => rawSession(Runtime, binary) });
  else exerciseSmall(Runtime, binary, call, ok);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
