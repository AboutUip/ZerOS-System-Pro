/* Run line editing and JSON depth boundaries on the byte-addressed ZCP3 libraries. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { processEntry } from "./obr-language-test-process.mjs";
import { bundle, compile, ram, repo, runtimeSource } from "./zcp3-migration-fixture.mjs";

const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const shell = path.join(repo, "ZerOS-PRO/Resource/App/sh");
const nested = (depth) => JSON.stringify("[".repeat(depth) + "0" + "]".repeat(depth));
const longWord = "x".repeat(9000);
const pipeline = ["echo " + longWord + " a".repeat(129), ...Array(19).fill("echo")].join(" | ");
const commandLine = [pipeline, ...Array(5).fill("echo")].join("; ");
const { bytes } = compile(`import obr.text.line;
import obr.text.json;
import obr.text.text;
import parse;
import expand;
import memory;
deRfun main(): int {
  array[long, 16] storage;
  long edit = (long)&storage[0];
  obr::line::editInit(edit);
  long i = 0L;
  while (i < 601L) { obr::line::editFeed(edit, 97L); i++; }
  if (obr::line::editLen(edit) != 601L || obr::line::editCursor(edit) != 601L) return 1;
  if (memory::loadOctet(obr::line::lineBytes(edit) + 600L) != 97L) return 2;
  obr::line::editFeed(edit, 10L);
  obr::line::editClear(edit);
  i = 0L;
  while (i < 400L) { obr::line::editFeed(edit, 98L); i++; }
  obr::line::editFeed(edit, 27L); obr::line::editFeed(edit, 91L); obr::line::editFeed(edit, 65L);
  if (obr::line::editLen(edit) != 601L) return 3;
  obr::line::editFeed(edit, 27L); obr::line::editFeed(edit, 91L); obr::line::editFeed(edit, 66L);
  if (obr::line::editLen(edit) != 400L || obr::line::editAt(edit, 399L) != 98L) return 4;
  i = 0L;
  while (i < 39L) {
    obr::line::editClear(edit);
    obr::line::editFeed(edit, 65L + i % 26L);
    obr::line::editFeed(edit, 10L);
    i++;
  }
  if (obr::line::editHistCount(edit) != 40L) return 5;
  long count = 0L;
  long old = obr::line::historyEntry(edit, 0L, &count);
  if (old == 0L || count != 601L || memory::loadOctet(old + 600L) != 97L) return 6;
  obr::json::parse(${nested(64)});
  if (obr::json::ok() == 0L) return 7;
  obr::json::parse(${nested(65)});
  if (obr::json::ok() != 0L) return 8;
  array[long, 4] parseRoot;
  long out = (long)&parseRoot[0];
  parseReset(out);
  string command = ${JSON.stringify(commandLine)};
  long capacity = obr::text::span(command);
  long line = (long)memory::alloc(capacity);
  long countBytes = obr::text::encode(line, capacity, command);
  if (parseLine(line, countBytes, out, 0L) != 0L) return 9;
  if (listCount(out) != 6L || listCmdCount(out, 0L) != 20L) return 10;
  long first = cmdOf(out, listCmd(out, 0L));
  if (cmdArgc(first) != 131L || cmdArgLen(first, 1L) != 9000L) return 11;
  if (memory::loadOctet(cmdArgAt(first, 1L) + 8999L) != 120L) return 12;
  array[string] plain = fillArgs(0L, 0L, out, first, 0L);
  if (plain != null) return 13;
  countBytes = obr::text::encode(line, capacity, "echo /file0*");
  if (parseLine(line, countBytes, out, 0L) != 0L) return 14;
  array[string] globbed = fillArgs(0L, 0L, out, cmdOf(out, 0L), 0L);
  if (globbed == null || length(globbed) != 101) return 15;
  string last = globbed[100];
  if (last != "/file099") return 16;
  countBytes = obr::text::encode(line, capacity, "echo /file*");
  if (parseLine(line, countBytes, out, 0L) != 0L) return 17;
  array[string] oversized = fillArgs(0L, 0L, out, cmdOf(out, 0L), 0L);
  if (oversized != null) return 18;
  return 0;
}`, ["-I", shell, ...["Parse", "Expand", "Layout"].flatMap((dir) => ["-I", path.join(shell, dir)]),
  ...["abi/core.obr", "text/line.obr", "text/json.obr"].map((file) => path.join(lib, file)),
  ...["Parse/parse.obr", "Expand/expand.obr", "Layout/span.obr", "Layout/work.obr"].map((file) => path.join(shell, file))]);
const { ZbinRuntime } = await bundle(runtimeSource);
const binding = [17n, 2n, 3n];
const entry = processEntry([], binding);
const heap = 0x18000000n;
const heapBytes = Buffer.alloc(1024 * 1024);
let next = 0;
const live = new Map();
const listEntries = Array.from({ length: 140 }, (_, i) => {
  const name = Buffer.from(`file${String(i).padStart(3, "0")}`);
  const entry = Buffer.alloc(64 + name.length);
  entry.writeBigUInt64LE(BigInt(i + 1));
  entry.writeBigUInt64LE(1n, 8); // regular file
  entry.writeBigUInt64LE(BigInt(name.length), 56);
  name.copy(entry, 64);
  return entry;
});
const listHeader = Buffer.alloc(24);
listHeader.writeBigUInt64LE(1n); // snapshot
listHeader.writeBigUInt64LE(BigInt(listEntries.length), 8); // next cursor
listHeader.writeBigUInt64LE(1n, 16); // end of snapshot
const listing = Buffer.concat([listHeader, ...listEntries]);
let snapshots = 0;
let directoryReads = 0;
let exit;
const runtime = new ZbinRuntime({ extraMappings: [entry.mapping, ram(heap, heapBytes)], platform: {
  svc(envelope, _address, core) {
    const read = (pointer, count) => Buffer.from(core.memory.readRange(pointer, count));
    const sq = Buffer.from(envelope);
    const word = (index) => sq.readBigUInt64LE(index * 8);
    assert.deepEqual([word(0), word(1), word(2)], binding);
    const op = word(4);
    const inputVector = read(word(6), 16n);
    const input = read(inputVector.readBigUInt64LE(0), inputVector.readBigUInt64LE(8));
    const cq = Buffer.alloc(64);
    sq.copy(cq, 0, 0, 32);
    if (op === 16n) {
      directoryReads++;
      assert.deepEqual([input.readBigUInt64LE(0), input.readBigUInt64LE(8)], [0n, 0n]);
      const pathVector = read(word(6) + 16n, 16n);
      const pathInput = read(pathVector.readBigUInt64LE(0), pathVector.readBigUInt64LE(8));
      assert.equal(pathInput.readBigUInt64LE(), 1n);
      assert.equal(pathInput.subarray(8).toString(), "/");
      const out = read(word(8), 16n);
      const size = BigInt(listing.length);
      assert.ok(size <= out.readBigUInt64LE(8));
      core.memory.writeRange(out.readBigUInt64LE(0), size, listing);
      cq.writeBigUInt64LE(size, 40);
      snapshots++;
    } else if (op === 17n) {
      assert.equal(input.readBigUInt64LE(), 1n);
      snapshots--;
    } else if (op === 18n) {
      assert.equal(input.readBigUInt64LE(24), 3n);
      const size = input.readBigUInt64LE(16);
      const pointer = heap + BigInt(next);
      next += Math.ceil(Number(size) / 8) * 8;
      assert.ok(next <= heapBytes.length);
      live.set(pointer, size);
      const out = Buffer.alloc(8);
      out.writeBigUInt64LE(pointer);
      core.memory.writeRange(read(word(8), 16n).readBigUInt64LE(0), 8n, out);
      cq.writeBigUInt64LE(8n, 40);
    } else if (op === 19n) {
      const pointer = input.readBigUInt64LE(0);
      assert.equal(live.get(pointer), input.readBigUInt64LE(8));
      live.delete(pointer);
    } else {
      assert.equal(op, 4n);
      exit = input.readBigUInt64LE();
    }
    core.memory.writeRange(word(11), 64n, cq);
    return 0;
  },
} });
const target = runtime.loadExecutable(bytes, { registers: [0n, entry.entry] });
const result = target.runSlice(12_000_000);
assert.equal(result.kind, "halt", result.fault?.message);
assert.equal(exit, 0n, `shell scenario did not exit successfully (r0=${target.core.getRegister(0)}, directory reads=${directoryReads})`);
assert.ok(next > 601, "line editor allocated and grew buffers");
assert.equal(snapshots, 0, "glob expansion released its directory snapshots");
assert.equal(directoryReads, 4, "each glob reads the directory and performs an end-of-list lookup");
const shellRun = fs.readFileSync(path.join(shell, "Run/run.obr"), "utf8");
assert.match(shellRun, /if \(depth >= 4L\)\s*\{[^}]*too much nesting/);
console.log("line-shell-budget: editor/history growth, JSON depth 64/65, parser growth and glob argv limits on ZCP3");
