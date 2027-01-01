import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { compileCapacity, runGuest, runSupervisorCapacity } from "./fixtures/capacity-runtime.mjs";
import { repo } from "./zcp3-migration-fixture.mjs";

const bytes = compileCapacity([], [], `import obr.abi.core;
import obr.mem.heap;
import obr.fs.stream;
import memory;
deRfun main(array[string] args): int {
  long n = args[1] == "large" ? 4194305L : (args[1] == "+1" ? 1048553L : 1048552L);
  long at = obr::mem::alloc(n + 2L);
  long source = obr::stream::open("/in", obr::stream::OpenRead);
  long dest = obr::stream::open("/out", obr::stream::OpenWrite);
  if (source < 0L || dest < 0L || at == 0L) return 1;
  memory::storeOctet(33L, at);
  memory::storeOctet(90L, at + n + 1L);
  if (obr::abi::readInto(source, 0L, at + 1L, n) != n) return 2;
  if (obr::abi::writeFrom(dest, 0L, at + 1L, n) != n) return 3;
  long before = (long)memory::loadOctet(at);
  long after = (long)memory::loadOctet(at + n + 1L);
  if (before != 33L) return 41;
  if (after != 90L) return 42;
  if (obr::abi::readInto(source, 9223372036854775807L, at, 2L) >= 0L) return 5;
  if (obr::abi::writeFrom(dest, 0L, at, -1L) >= 0L) return 6;
  return 0;
}`);

test("ZKABI2 positioned I/O reaches the full 1 MiB request boundary without touching adjacent bytes", () => {
  const input = Buffer.alloc((1 << 20) - 24, 81);
  input[input.length - 1] = 255;
  const result = runGuest(bytes, ["stream-service", "exact"], { files: { "/in": input } });
  assert.equal(result.exit, 0);
  assert.ok(result.files.get("/out")?.equals(input));
  const io = result.trace.filter(({ op }) => op === 9 || op === 10);
  assert.deepEqual(io.map(({ count }) => count), [input.length, input.length], "invalid spans never reach I/O");
  assert.equal(io[0].address, io[1].address);
});

test("real ServiceWire rejects oversize single requests before dispatch", () => {
  for (const size of ["+1", "large"]) {
    assert.throws(() => runGuest(bytes, ["stream-service", size], { files: { "/in": Buffer.alloc((4 << 20) + 1) } }),
      /vector bytes exceed the bridge limit/);
  }
});

test("real ServiceWire rejects an output vector that extends outside a writable mapping", () => {
  const protectedRead = compileCapacity([], [], `import obr.abi.core;
deRfun main(): int {
  obr::abi::readInto(0L, 0L, 0x18000000L, 2L);
  return 0;
}`);
  const memory = Buffer.from([0x5a]);
  let dispatched = false;
  assert.throws(() => runGuest(protectedRead, ["protected-read"], {
    mappings: [{ kind: "ram", start: 0x18000000n, memory, readable: true, writable: true, executable: false }],
    service: ({ op }) => { if (op === 9) dispatched = true; },
  }), /svc vector buffer/);
  assert.equal(dispatched, false);
  assert.equal(memory[0], 0x5a);
});

test("kernel errno translation retains the distinct Wire statuses 18–31", () => {
  const source = fs.readFileSync(path.join(repo, "ZerOS-PRO/Kernel/Sys/kabi.obr"), "utf8");
  // Only the pure translator is needed; unrelated kernel modules are not linked.
  const translate = /^deRfun kabiStatus\([\s\S]*?^}/m.exec(source)?.[0];
  assert.ok(translate, "production Wire status translator");
  const cases = [-20, -21, -39, -25, -36, -28, -9, -7, -61, -29, -24, -4, -6, -13];
  const checks = cases.map((error, i) => `if (kabiStatus(${error}L) != ${18 + i}L) return ${18 + i};`);
  const result = runSupervisorCapacity(`${translate}
deRfun main(): int {
  ${checks.join("\n  ")}
  if (kabiStatus(-1L) != 3L) return 3;
  if (kabiStatus(-116L) != 9L) return 9;
  return 0;
}`, { modules: [] });
  assert.equal(result, 0, `wrong kernel Wire translation for status ${result}`);
});

test("file.line grows beyond 65536 bytes and returns the next line at its exact offset", () => {
  const reader = compileCapacity([], ["--heap-bytes", "8388608"], `import obr.fs.file;
deRfun main(): int {
  long at = 0L;
  try {
    string first = obr::file::line("/lines", at)?;
    if (length(first) != 262145 || first[262144] != 'z' || at != 262147L) return 1;
    string next = obr::file::line("/lines", at)?;
    if (next != "end" || at != 262150L) return 2;
  } catch (fail bad) { return 3; }
  try {
    string extra = obr::file::line("/lines", at)?;
    return 4;
  } catch (fail done) {
    if (done.code != (long)obr::file::Status::End || at != 262150L) return 5;
  }
  return 0;
}`);
  const result = runGuest(reader, ["file-line"], { files: { "/lines": "a".repeat(262144) + "z\r\nend" } });
  assert.equal(result.exit, 0, `file.line check ${result.exit}`);
});

test("kernel descriptor guard rejects wrong direction and unseekable I/O, accepts a >4 MiB span", () => {
  const result = runSupervisorCapacity(`import fd;
import proc;
import cpu;
import sched;
import ptty;
deRfun main(): int {
  if (cpuInit() != 0L || schedInit() != 0L) return 20;
  long pid = procAlloc(0L);
  if (pid < 1L) return 1;
  long table = fdTableAlloc();
  long pty = pttyOpenMaster(0L, pid);
  if (table < 0L || pty < 0L) return 2;
  long reader = fdOpenPty(table, 20L, 0L, pty, 1L);
  long writer = fdOpenPty(table, 20L, 1L, pty, 1L);
  if (reader < 0L || writer < 0L) return 9;
  if (fdCheckIo(table, reader, true, false, 0L, 1L) != -9L) return 3;
  if (fdCheckIo(table, writer, false, false, 0L, 1L) != -9L) return 4;
  if (fdCheckIo(table, reader, false, true, 0L, 1L) != -29L) return 5;
  if (fdCheckIo(table, -1L, false, false, 0L, 1L) != -9L) return 6;
  if (fdCheckIo(table, reader, false, false, 0L, 4194305L) != 0L) return 7;
  if (fdCheckIo(table, reader, false, false, 0L, -1L) != -75L) return 8;
  return 0;
}`);
  assert.equal(result, 0, `kernel fd guard check ${result}`);
});
