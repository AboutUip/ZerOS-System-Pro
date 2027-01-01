/* In-memory ZKABI2 peer for capacity tests. Only the guest under test uses Obr. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bundle, ram, repo, runtimeSource } from "../zcp3-migration-fixture.mjs";
import { guestTargets, kernelSources, kernelZbinArgs } from "../Build/Plan.mjs";

const compiler = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"));
const product = path.join(repo, "ZerOS-PRO");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const preferredTemp = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Temp/opencode");
const temporaryRoot = process.env.ZEROS_CAPACITY_TMP ?? (preferredTemp && fs.existsSync(preferredTemp) ? preferredTemp : os.tmpdir());
const unusedRoot = path.join(temporaryRoot, "capacity-unused-root");
const targets = guestTargets(repo, { root: unusedRoot });
const { ZbinRuntime, parseZbin, zcp3ParseVectors, zcp3CheckSvcOverlap } = await bundle(`${runtimeSource}
  import { ZerOS as Image } from './ZerOS-PRO/Hardware/Cpu/Native/ZbinImage';
  export { zcp3ParseVectors, zcp3CheckSvcOverlap } from './ZerOS-PRO/Hardware/Cpu/Native/ServiceWire';
  export const parseZbin = Image.Hardware.Cpu.parseZbin;`);
const cache = new Map();

export function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, i) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), i * 8));
  return bytes;
}

export const Wire = Object.freeze({ ok: 0, invalid: 1, unsupported: 2, denied: 3, stale: 9, notFound: 10,
  small: 11, exists: 17, notDirectory: 18, isDirectory: 19, nameTooLong: 22, badHandle: 24,
  tooBig: 25, noData: 26, notSeekable: 27, access: 31 });

export function countedFields(data, offset, count) {
  const fields = [];
  for (let index = 0; index < count; index++) {
    assert.ok(offset + 8 <= data.length, "missing counted field length");
    const length = data.readBigUInt64LE(offset);
    offset += 8;
    assert.ok(length <= BigInt(data.length - offset), "counted field exceeds the frame");
    const end = offset + Number(length);
    fields.push(data.subarray(offset, end));
    offset = end;
  }
  assert.equal(offset, data.length, "unexpected padding or trailing bytes");
  return fields;
}

export function compileCapacity(sources, flags = [], text) {
  const work = fs.mkdtempSync(path.join(temporaryRoot, "capacity-"));
  try {
    const output = path.join(work, "test.zbin");
    const inputs = [...sources];
    if (text !== undefined) {
      const main = path.join(work, "probe.obr");
      fs.writeFileSync(main, text);
      inputs.unshift(main);
    }
    const result = spawnSync(compiler, [...inputs, ...flags, "-I", lib, "-I", path.join(product, "Hardware/Memory"),
      "-o", output], { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${inputs[0]}\n${result.stdout}\n${result.stderr}`);
    return fs.readFileSync(output);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function binary(id) {
  if (!cache.has(id)) {
    const target = targets.find((target) => target.id === id);
    assert.ok(target, `missing build target ${id}`);
    cache.set(id, compileCapacity(target.sources, target.flags));
  }
  return cache.get(id);
}

// Capacity probes run the command and its output library in the same image.
// This exercises the real Obr implementation without testing the shared-library
// build policy on every command invocation.
const printSource = path.join(lib, "obr/sys/print.obr");

export function compileGuestCapacity(sources, flags, text) {
  return compileCapacity([...sources, printSource], flags, text);
}

export function compileCapacityPrintLibrary() {
  return binary("lib/obr.sys.print");
}

function libraries(bytes) {
  const found = new Map();
  function visit(image) {
    for (const name of parseZbin(image).dependencies) {
      if (found.has(name)) continue;
      const bytes = binary(`lib/${name}`);
      found.set(name, { name, bytes });
      visit(bytes);
    }
  }
  visit(bytes);
  return [...found.values()];
}

function entryBlock(argv, binding) {
  const base = 0x14000000n;
  const args = argv.map((arg) => Buffer.from(arg));
  let text = 64 + args.length * 16;
  const data = Buffer.alloc(text + args.reduce((size, bytes) => size + bytes.length, 0));
  words(args.length, args.length ? base + 64n : 0, 0, 0, base + 40n).copy(data);
  words(...binding).copy(data, 40);
  for (const [i, bytes] of args.entries()) {
    words(bytes.length ? base + BigInt(text) : 0n, bytes.length).copy(data, 64 + i * 16);
    bytes.copy(data, text);
    text += bytes.length;
  }
  return { entry: base, mapping: ram(base, data, "r") };
}

export function runCommand(name, args = [], options = {}) {
  const id = `bin/${name}`;
  if (!cache.has(id)) {
    const target = targets.find((target) => target.id === id);
    assert.ok(target, `missing build target ${id}`);
    const sources = [...target.sources];
    if (name === "ps") sources.push(path.join(repo, "Driver/Time/time.obr"));
    cache.set(id, compileGuestCapacity(sources, target.flags));
  }
  return runGuest(cache.get(id), [name, ...args], options);
}

export function runGuest(bytes, args, { files = {}, stdin, shortRead = Infinity, shortWrite = Infinity,
  steps = 180_000_000, service, mappings = [], stdoutLimit = Infinity } = {}) {
  const binding = [7n, 4n, 3n];
  const entry = entryBlock(args, binding);
  const heap = 0x20000000n;
  const heapSize = 48 * 1024 * 1024;
  const allocator = new Map();
  const free = [{ offset: 0, size: heapSize }];
  const store = new Map(Object.entries(files).map(([name, bytes]) => [name, { data: Buffer.from(bytes), size: Buffer.byteLength(bytes) }]));
  const directories = new Set(["/", "/tmp", "/temp"]);
  const output = () => ({ data: Buffer.alloc(0), size: 0 });
  const standardOut = output();
  const standardError = output();
  const fds = new Map([[0, { file: { data: Buffer.from(stdin ?? ""), size: Buffer.byteLength(stdin ?? "") }, cursor: 0, pipe: true }],
    [1, { file: standardOut, cursor: 0, pipe: true }], [2, { file: standardError, cursor: 0, pipe: true }]]);
  const trace = [];
  let fdNext = 3;
  let exit;
  const descriptorFlags = new Map();

  function put(file, offset, bytes) {
    const end = offset + bytes.length;
    if (file === standardOut) assert.ok(end <= stdoutLimit, `stdout exceeded ${stdoutLimit} bytes`);
    if (end > file.data.length) {
      const grown = Buffer.alloc(Math.max(file.data.length * 2, end));
      file.data.copy(grown, 0, 0, file.size);
      file.data = grown;
    }
    bytes.copy(file.data, offset);
    file.size = Math.max(file.size, end);
  }

  const runtime = new ZbinRuntime({ extraMappings: [entry.mapping, ram(heap, Buffer.alloc(heapSize)), ...mappings], platform: {
    svc(envelope, address, core) {
      const read = (at, size) => Buffer.from(core.memory.readRange(at, size));
      const sq = Buffer.from(envelope);
      const w = (i) => sq.readBigUInt64LE(i * 8);
      assert.deepEqual([w(0), w(1), w(2)], binding);
      const op = Number(w(4));
      const ins = zcp3ParseVectors(core.memory, w(6), w(7), false, address);
      const outs = zcp3ParseVectors(core.memory, w(8), w(9), true, address);
      core.memory.validateRange(w(11), 64n, { write: true, allowDevice: false });
      zcp3CheckSvcOverlap(address, w(11), w(6), w(7), w(8), w(9), ins, outs);
      const pair = ({ address, length }) => [address, length];
      const iv = ins.map(pair);
      const ov = outs.map(pair);
      const input = iv.map(([at, size]) => read(at, size));
      const arg = (index) => Number(input[0].readBigInt64LE(index * 8));
      const request = { op, arg, input, iv, ov, core, read };
      let status = 0;
      let reply = [];
      let detail = 0;
      const record = { op };
      trace.push(record);
      const custom = service?.(request);
      if (custom !== undefined) {
        ({ status = Wire.ok, reply = [], detail = 0 } = custom);
      } else if (op === 1) {
        reply = [words(7, 1, 7, 0, 0)];
      } else if (op === 4) {
        exit = arg(0);
      } else if (op === 18) {
        const bytes = arg(2);
        assert.equal(arg(3), 3);
        const size = Math.ceil(bytes / 8) * 8;
        const block = free.find((range) => range.size >= size);
        assert.ok(block, `no memory for ${bytes} bytes`);
        const address = heap + BigInt(block.offset);
        block.offset += size;
        block.size -= size;
        allocator.set(address, bytes);
        reply = [words(address)];
      } else if (op === 19) {
        const address = BigInt(arg(0));
        const bytes = arg(1);
        assert.equal(allocator.get(address), bytes, "unmap must match a live allocation");
        allocator.delete(address);
        free.push({ offset: Number(address - heap), size: Math.ceil(bytes / 8) * 8 });
      } else if (op === 5 || op === 93) {
        const name = input[1].toString();
        const flags = arg(op === 93 ? 1 : 0);
        assert.equal(input[0].length, op === 93 ? 24 : 16);
        assert.equal(arg(op === 93 ? 2 : 1), input[1].length);
        assert.ok(op === 5 || arg(0) === -1 || name.startsWith("/"), "relative dirfd needs an explicit peer fixture");
        Object.assign(record, { name, flags });
        let file = store.get(name);
        if (file === undefined && !directories.has(name) && (flags & 4) !== 0) { file = output(); store.set(name, file); }
        if (directories.has(name)) status = Wire.isDirectory;
        else if (file === undefined) status = Wire.notFound;
        else {
          if (flags & 16) file.size = 0;
          const fd = fdNext++;
          fds.set(fd, { file, cursor: flags & 32 ? file.size : 0, name });
          reply = [words(fd)];
        }
      } else if (op === 6 || op === 12) {
        record.fd = arg(0);
        if (!fds.has(record.fd)) status = Wire.badHandle;
        else if (op === 6) { fds.delete(record.fd); descriptorFlags.delete(record.fd); }
      } else if (op === 92) {
        const fd = arg(0);
        const flags = arg(1);
        if (flags !== 0 && flags !== 1) status = Wire.invalid;
        else if (!fds.has(fd)) status = Wire.badHandle;
        else {
          reply = [words(descriptorFlags.get(fd) ?? 0)];
          descriptorFlags.set(fd, flags);
        }
      } else if ([7, 8, 9, 10].includes(op)) {
        const fd = arg(0);
        const handle = fds.get(fd);
        const positioned = op >= 9;
        const count = arg(positioned ? 2 : 1);
        Object.assign(record, { fd, count, address: (op === 7 || op === 9 ? ov : iv)[1]?.[0] });
        if (!handle) status = Wire.badHandle;
        else if (positioned && handle.pipe) status = Wire.notSeekable;
        else {
          const at = positioned ? arg(1) : handle.cursor;
          record.offset = at;
          const { file } = handle;
          if (op === 7 || op === 9) {
            const data = file.data.subarray(at, Math.min(file.size, at + Math.min(count, shortRead)));
            reply = data.length ? [words(data.length), data] : [words(0)];
            if (!positioned) handle.cursor += data.length;
          } else {
            const wrote = Math.min(count, shortWrite);
            if (wrote > 0) put(file, at, input[1].subarray(0, wrote));
            reply = [words(wrote)];
            if (!positioned) handle.cursor += wrote;
          }
        }
      } else if (op === 55 || op === 15 || op === 90) {
        const name = op === 15 ? countedFields(input[0], 0, 1)[0].toString()
          : op === 90 && arg(0) === -1 ? countedFields(input[1], 0, 1)[0].toString() : undefined;
        record.name = name;
        const handle = name === undefined ? fds.get(arg(0)) : undefined;
        const file = name === undefined ? handle?.file : store.get(name);
        const directory = directories.has(name);
        if (!directory && !file) status = name === undefined ? Wire.badHandle : Wire.notFound;
        else if (handle?.pipe) status = Wire.unsupported;
        else {
          const meta = directory ? [2, 2, 0, 0, 493, 0, 0] : [1, 1, file.size, 0, 420, 0, 0];
          reply = [op === 90 ? words(...meta, 0, 0, 1, 1, 1, 0) : words(...meta)];
        }
      } else if (op === 11) {
        const handle = fds.get(arg(0));
        if (!handle || handle.pipe) status = handle ? Wire.notSeekable : Wire.badHandle;
        else { handle.cursor = arg(1); reply = [words(handle.cursor)]; }
      } else if (op === 32) {
        const name = input[1].subarray(8).toString();
        if (directories.has(name)) status = Wire.exists;
        else directories.add(name);
      } else if (op === 34 || op === 33) {
        const name = input.at(-1).subarray(8).toString();
        if (op === 34) {
          const old = input[0].subarray(8).toString();
          store.set(name, store.get(old));
          store.delete(old);
        } else store.delete(name);
      } else if (op === 41 || op === 13) {
        reply = [words(1000, 1000)];
      } else if (op === 24) {
        if (ov.length) reply = [words(1000)];
      } else {
        assert.fail(`unexpected ZKABI2 operation ${op}`);
      }
      const used = reply.reduce((total, buffer) => total + buffer.length, 0);
      assert.ok(Number.isInteger(status) && status >= Wire.ok && status <= Wire.access, "registered Wire status");
      const capacity = ov.reduce((sum, [, length]) => sum + length, 0n);
      if (status === Wire.small) assert.ok(BigInt(detail) > capacity, "SMALL detail is the required total reply size");
      else assert.equal(detail, 0, "only SMALL carries a detail value in these probes");
      if (status !== Wire.ok) assert.equal(used, 0, "failed operations cannot publish a payload");
      for (const [i, buffer] of reply.entries()) {
        assert.ok(BigInt(buffer.length) <= ov[i][1], `operation ${op} response fits its vector`);
        core.memory.writeRange(ov[i][0], BigInt(buffer.length), buffer);
      }
      core.memory.writeRange(w(11), 64n, words(...binding, w(3), status, used, detail, 0));
      return status;
    },
  } });
  const instance = runtime.loadExecutable(bytes, { registers: [0n, entry.entry], libraries: libraries(bytes) });
  let result;
  let yields = 0;
  const quantum = 1_000_000;
  for (let i = 0; i < Math.ceil(steps / quantum); i++) {
    result = instance.runSlice(quantum);
    if (result.kind === "yield") yields++;
    if (result.kind !== "yield" && result.kind !== "limit") break;
  }
  const cause = result.fault ? `${result.fault.message} (address ${result.fault.address})` : result.kind;
  const recent = () => trace.slice(-5).map(({ op, fd, offset, count }) => [op, fd, offset, count].join(":"));
  assert.equal(result.kind, "halt", `${args[0]}: ${cause}; recent wire calls (op:fd:offset:count): ${recent()}`);
  assert.notEqual(exit, undefined, `${args[0]} halted without exit (r0=${instance.core.getRegister(0)}); recent wire calls: ${recent()}`);
  const contents = (file) => file.data.subarray(0, file.size);
  return { exit, trace, yields, stdout: contents(standardOut), stderr: contents(standardError),
    files: new Map([...store].map(([name, file]) => [name, contents(file)])) };
}

export function runSupervisorCapacity(source, { steps = 200_000_000, service, modules } = {}) {
  const layout = kernelSources(repo, { root: unusedRoot });
  const boot = path.join(product, "Kernel/Init/start.obr");
  const includes = layout.includes.flatMap((dir) => ["-I", dir]);
  const sources = modules ?? layout.sources.filter((file) => file !== boot);
  const bytes = compileCapacity(sources, [...kernelZbinArgs, ...includes], source);
  const pages = new Map();
  function readBytes(offset, size) {
    const at = Number(offset);
    const data = Buffer.alloc(Number(size));
    for (let done = 0; done < data.length;) {
      const address = at + done;
      const local = address % 4096;
      const count = Math.min(data.length - done, 4096 - local);
      pages.get(Math.floor(address / 4096))?.copy(data, done, local, local + count);
      done += count;
    }
    return data;
  }
  function writeBytes(offset, bytes) {
    const at = Number(offset);
    for (let done = 0; done < bytes.length;) {
      const address = at + done;
      const index = Math.floor(address / 4096);
      const local = address % 4096;
      const count = Math.min(bytes.length - done, 4096 - local);
      if (!pages.has(index)) pages.set(index, Buffer.alloc(4096));
      pages.get(index).set(bytes.subarray(done, done + count), local);
      done += count;
    }
  }
  const bridge = (start, length) => ({
    kind: "bridge", start, length, readable: true, writable: true,
    read(offset, width) {
      const data = readBytes(start + offset, width);
      return width === 8 ? data.readBigUInt64LE() : BigInt(data.readUIntLE(0, width));
    },
    write: (offset, value, width) => writeBytes(start + offset, words(value).subarray(0, width)),
    readBytes: (offset, count) => readBytes(start + offset, count),
    writeBytes: (offset, data) => writeBytes(start + offset, data),
    fillBytes: (offset, count, value) => writeBytes(start + offset, Buffer.alloc(Number(count), value)),
    moveBytes(source, destination, count) { writeBytes(start + destination, readBytes(start + source, count)); return true; },
  });
  const clockBase = 9663741952n;
  const clock = Buffer.alloc(512);
  clock.writeUInt32LE(0x4b4c435a);
  clock.writeUInt32LE(1 << 16, 4);
  clock.writeBigUInt64LE(1000000n, 32);
  writeBytes(clockBase, clock);
  const operations = [];
  const runtime = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n }, extraMappings: [bridge(0n, 8n * 1024n ** 3n), bridge(clockBase, BigInt(clock.length))], platform: {
    svc() { assert.fail("supervisor capacity checks must not use the Wire hook for platform operations"); },
    platformCall(group, operation, args, core) {
      if (operations.length < 16) operations.push([group, operation, ...args].map(String).join(","));
      if (group === 1n && operation === 36n) {
        assert.deepEqual(args, []);
        return 0n; // The fixture has one supervisor core.
      }
      assert.ok(service, `unexpected platform operation ${group}:${operation}`);
      return service(group, operation, args, core);
    },
  } });
  const instance = runtime.loadExecutable(bytes, { supervisor: true });
  let result;
  for (let remaining = steps; remaining > 0; remaining -= 1_000_000) {
    result = instance.runSlice(Math.min(remaining, 1_000_000));
    if (result.kind !== "yield" && result.kind !== "limit") break;
  }
  const cause = result.fault ? `${result.fault.message} (address ${result.fault.address})` : result.kind;
  assert.equal(result.kind, "halt", `${cause}; OS calls: ${operations.join("; ")}`);
  return Number(BigInt.asIntN(32, instance.core.getRegister(0)));
}
