/* Execute the actual cat command and guest libraries with only a ZKABI2 binding. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { processEntry } from "./obr-language-test-process.mjs";
import { bundle, compile, ram, repo, runtimeSource } from "./zcp3-migration-fixture.mjs";

const library = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const printName = "obr.sys.print";
const print = compile(fs.readFileSync(path.join(library, "sys/print.obr"), "utf8"),
  ["-shared", "--module-name", printName]).bytes;
const catPath = path.join(repo, "ZerOS-PRO/Resource/Bin/cat.obr");
const cat = fs.readFileSync(catPath, "utf8");
for (const source of [cat, ...["fs/stream", "mem/heap", "sys/stdout", "sys/status"].map((mod) => fs.readFileSync(path.join(library, `${mod}.mr`), "utf8"))]) {
  assert.doesNotMatch(source.replace(/\/\*[\s\S]*?\*\//g, ""), /\bhome\b|obr::proc::/);
}
const { bytes } = compile(cat, [path.join(library, "sys/stdout.obr")]);
const { ZbinRuntime } = await bundle(runtimeSource);
const binding = [7n, 4n, 3n];
const input = Buffer.from([0, 3, 255, 10, 128, 25, 250, 1, 10]);

function execute({ failRead = false, failWrite = false, showEnds = false } = {}) {
  const args = showEnds ? ["cat", "-E", "/probe"] : ["cat", "/probe"];
  const entry = processEntry(args, binding);
  const heap = 0x18000000n;
  const mapped = Buffer.alloc(1024 * 1024);
  const output = [];
  const errors = [];
  const trace = [];
  const allocations = new Map();
  let next = 0;
  let readCount = 0;
  let exit = null;
  const u64 = (value) => {
    const data = Buffer.alloc(8);
    data.writeBigUInt64LE(BigInt(value));
    return data;
  };
  const runtime = new ZbinRuntime({ extraMappings: [entry.mapping, ram(heap, mapped)], platform: {
    svc(envelope, _address, core) {
      const read = (at, size) => Buffer.from(core.memory.readRange(at, size));
      const sq = Buffer.from(envelope);
      const word = (i) => sq.readBigUInt64LE(i * 8);
      const vectors = (ptr, count) => Array.from({ length: Number(count) }, (_, i) => {
        const pair = read(ptr + BigInt(i * 16), 16n);
        return [pair.readBigUInt64LE(), pair.readBigUInt64LE(8)];
      });
      assert.deepEqual([word(0), word(1), word(2)], binding);
      const op = Number(word(4));
      const iv = vectors(word(6), word(7));
      const ov = vectors(word(8), word(9));
      const request = iv.map(([at, size]) => read(at, size));
      const arg = (index) => request[0].readBigUInt64LE(index * 8);
      let status = 0;
      let reply = [];
      trace.push(op);
      if (op === 18) {
        const size = arg(2);
        const at = heap + BigInt(next);
        next += Math.ceil(Number(size) / 8) * 8;
        assert.ok(next <= mapped.length);
        allocations.set(at, size);
        reply = [u64(at)];
      } else if (op === 19) {
        assert.equal(allocations.get(arg(0)), arg(1));
        allocations.delete(arg(0));
      } else if (op === 5) {
        assert.equal(arg(0), 1n);
        assert.equal(request[1].toString(), "/probe");
        reply = [u64(17)];
      } else if (op === 6) {
        assert.equal(arg(0), 17n);
      } else if (op === 7) {
        assert.equal(arg(0), 17n);
        if (failRead) status = 5;
        else if (readCount++ === 0) reply = [u64(input.length), input];
        else {
          assert.ok(output.length > 0, "the previous chunk reached stdout before the next read");
          reply = [u64(0)];
        }
      } else if (op === 8) {
        assert.equal(arg(1), BigInt(request[1].length));
        if (arg(0) === 1n && failWrite) status = 5;
        else {
          const count = arg(0) === 1n ? Math.min(3, request[1].length) : request[1].length;
          const chunks = arg(0) === 1n ? output : errors;
          assert.ok(arg(0) === 1n || arg(0) === 2n);
          chunks.push(request[1].subarray(0, count));
          reply = [u64(count)];
        }
      } else {
        assert.equal(op, 4);
        exit = Number(arg(0));
      }
      const cq = Buffer.alloc(64);
      sq.copy(cq, 0, 0, 32);
      cq.writeBigUInt64LE(BigInt(status), 32);
      cq.writeBigUInt64LE(BigInt(reply.reduce((sum, buffer) => sum + buffer.length, 0)), 40);
      for (const [i, buffer] of reply.entries()) {
        assert.ok(BigInt(buffer.length) <= ov[i][1]);
        core.memory.writeRange(ov[i][0], BigInt(buffer.length), buffer);
      }
      core.memory.writeRange(word(11), 64n, cq);
      return status;
    },
  } });
  const target = runtime.loadExecutable(bytes, { registers: [0n, entry.entry], libraries: [{ name: printName, bytes: print }] });
  const result = target.runSlice(8_000_000);
  assert.equal(result.kind, "halt", result.fault?.message);
  assert.ok(trace.includes(6) && trace.includes(19), "close the input and release the stream buffer");
  return { output: Buffer.concat(output), errors: Buffer.concat(errors).toString(), trace, exit };
}

const copied = execute();
assert.deepEqual(copied.output, input);
assert.equal(copied.errors, "");
assert.equal(copied.trace.filter((op) => op === 8).length, 3, "short writes retry from the unwritten suffix");
assert.equal(copied.exit, 0);
const formatted = execute({ showEnds: true });
assert.deepEqual(formatted.output, Buffer.from([0, 3, 255, 36, 10, 128, 25, 250, 1, 36, 10]));
assert.equal(formatted.exit, 0);
const readFailure = execute({ failRead: true });
assert.match(readFailure.errors, /cat: \/probe:/);
assert.equal(readFailure.exit, 1);
const writeFailure = execute({ failWrite: true });
assert.match(writeFailure.errors, /cat: write error:/);
assert.equal(writeFailure.exit, 1);
console.log("home-free-runtime: ZBIN cat handles binary data, short writes, formatted chunk flush and read/write errors through ZKABI2");
