import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { languageTestWork } from "./obr-language-test-work.mjs";
import { processEntry } from "./obr-language-test-process.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const compiler = path.resolve(process.env.OBRC ?? path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc"));
const hardware = path.join(repo, "ZerOS-PRO/Hardware");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");

let runtime;
async function loadRuntime() {
  const { outputFiles } = await build({
    entryPoints: [path.join(hardware, "Cpu/Native/ZbinRuntime.ts")],
    bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
  });
  const { ZerOS } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);
  return ZerOS.Hardware.Cpu.ZbinRuntime;
}

export async function stdlibTest(name) {
  const ZbinRuntime = await (runtime ??= loadRuntime());
  const work = languageTestWork(name);
  function compileFile(input, label, { args = [], status = 0, kind = 1, libraries = true } = {}) {
    const output = path.join(work, `${label}.zbin`);
    const includes = [work, path.join(hardware, "Memory"), path.join(hardware, "Motherboard")];
    if (libraries) includes.push(lib);
    const command = [input, ...includes.flatMap((dir) => ["-I", dir]), ...args, "-o", output];
    const result = spawnSync(compiler, command, { cwd: work, encoding: "utf8", windowsHide: true, timeout: 120000 });
    assert.equal(result.status, status, `${label}: ${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
    if (status !== 0) {
      assert.equal(fs.existsSync(output), false, `${label} wrote an output on failure`);
      return result;
    }
    const bytes = fs.readFileSync(output);
    assert.equal(bytes.toString("ascii", 0, 4), "ZBIN", label);
    assert.equal(bytes.readUInt16LE(6), kind, `${label}: image kind`);
    return bytes;
  }
  function compile(label, source, options) {
    const input = path.join(work, `${label}.obr`);
    fs.writeFileSync(input, source, "utf8");
    return compileFile(input, label, options);
  }
  function printLibrary() {
    const bytes = compileFile(path.join(lib, "obr/sys/print.obr"), "obr.sys.print", { args: ["-shared"], kind: 2 });
    return { name: "obr.sys.print", bytes };
  }
  function execute(label, bytes, options = {}, load = {}, limit = 50_000_000) {
    const installed = new ZbinRuntime(options).loadExecutable(bytes, { sourceFile: `${label}.zbin`, ...load });
    const result = installed.core.runSlice(limit);
    assert.equal(result.kind, "halt", `${label}: ${result.fault?.message ?? result.kind}`);
    return BigInt.asIntN(64, installed.core.getRegister(0));
  }
  function scratchMemory(bytes, options, load, size) {
    const { core } = new ZbinRuntime(options).loadExecutable(bytes, load);
    const high = core.memory.describeMappings().reduce((end, range) => {
      const next = range.start + range.length;
      return next > end ? next : end;
    }, 0n);
    const start = (high + 4095n) & ~4095n;
    const memory = Buffer.alloc(size);
    options.extraMappings.push({ start, memory, readable: true, writable: true, executable: false });
    const allocations = new Map();
    let cursor = 0n;
    return {
      get outstanding() { return allocations.size; },
      allocate(input) {
        const length = input.readBigUInt64LE(16);
        assert.ok(length > 0n);
        if (!allocations.size) cursor = 0n;
        assert.ok(cursor + length <= BigInt(size), "simulated allocation exceeds the arena");
        const address = start + cursor;
        memory.fill(0, Number(cursor), Number(cursor + length));
        cursor = (cursor + length + 15n) & ~15n;
        allocations.set(address, length);
        return { data: words(address) };
      },
      release(input) {
        const address = input.readBigUInt64LE();
        assert.equal(allocations.get(address), input.readBigUInt64LE(8));
        allocations.delete(address);
        return {};
      },
    };
  }
  return { work, compile, compileFile, execute, printLibrary, scratchMemory };
}

export function words(...values) {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), index * 8));
  return bytes;
}

export function counted(value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([words(bytes.length), bytes]);
}

export function processService(args, dispatch) {
  const binding = [81n, 13n, 29n];
  const process = processEntry(args, binding);
  const calls = [];
  const platform = { svc(envelope, address, core) {
    const buffer = Buffer.from(envelope);
    assert.equal(buffer.length, 96);
    const fields = Array.from({ length: 12 }, (_, i) => buffer.readBigUInt64LE(i * 8));
    const [handle, epoch, queue, tag, op, object, input, count, output, capacity, deadline, reply] = fields;
    assert.deepEqual([handle, epoch, queue], binding);
    assert.equal(tag, BigInt(calls.length + 1));
    assert.deepEqual([address % 8n, reply % 8n, object], [0n, 0n, 0n]);
    assert.ok(reply > 0n);
    const memory = core.memory;
    const ranges = [{ at: address, size: 96n }, { at: reply, size: 64n, writable: true }];
    const read = (at, size) => Buffer.from(memory.readRange(at, size));
    const thread = core.getRegister(61);
    assert.ok(thread > 0n && thread % 16n === 0n);
    assert.deepEqual(read(thread, 16n), words(process.entry, tag), "thread header records process entry and tag");
    const vectors = (at, size, writable) => {
      if (!size) { assert.equal(at, 0n); return []; }
      assert.ok(size <= 32n && at > 0n && at % 8n === 0n);
      ranges.push({ at, size: size * 16n });
      const table = read(at, size * 16n);
      return Array.from({ length: Number(size) }, (_, i) => {
        const vector = { at: table.readBigUInt64LE(i * 16), size: table.readBigUInt64LE(i * 16 + 8), writable };
        assert.ok(vector.at > 0n && vector.size > 0n);
        ranges.push(vector);
        return vector;
      });
    };
    const inputs = vectors(input, count, false);
    const outputs = vectors(output, capacity, true);
    for (let i = 0; i < ranges.length; i++) {
      const a = ranges[i];
      for (const b of ranges.slice(i + 1)) {
        if (a.writable || b.writable) assert.ok(a.at + a.size <= b.at || b.at + b.size <= a.at, "Wire output/reply overlaps another range");
      }
    }
    const call = { op: Number(op), input: Buffer.concat(inputs.map(({ at, size }) => read(at, size))), outputs: outputs.map(({ size }) => Number(size)), deadline };
    calls.push(call);
    const { data = Buffer.alloc(0), status = 0, detail = 0 } = dispatch(call) ?? {};
    assert.ok(data.length <= call.outputs.reduce((total, size) => total + size, 0), `service ${op} output capacity`);
    let offset = 0;
    for (const { at, size } of outputs) {
      const chunk = data.subarray(offset, offset + Number(size));
      if (chunk.length) memory.writeRange(at, BigInt(chunk.length), chunk);
      offset += chunk.length;
    }
    memory.writeRange(reply, 64n, words(...binding, tag, status, data.length, detail, 0));
    return BigInt(status);
  } };
  return { calls, options: { platform, extraMappings: [process.mapping] }, load: { registers: [0n, process.entry] } };
}
