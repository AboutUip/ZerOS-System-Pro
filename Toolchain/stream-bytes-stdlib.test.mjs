/**
 * Executable ZCP3 regressions for safe binary stream arrays.
 * Production stream writeAll/readBytes/writeBytes run against recording ABI and
 * heap doubles; the fixture checks bytes, offsets, errors and every free path.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");

const { work, compile, compileFile, execute } = await stdlibTest("stream-bytes-stdlib");

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const fixtureBody = (text) => withoutImports(text).replace(/^#VERSION 2\s*/u, "");

try {
  const statusHeader = read(path.join(lib, "sys/status.mr"));
  const streamHeader = read(path.join(lib, "fs/stream.mr"));
  const heapHeader = read(path.join(lib, "mem/heap.mr"));
  const allStreamImpl = withoutImports(read(path.join(lib, "fs/stream.obr")));
  const streamImpl = allStreamImpl.slice(allStreamImpl.indexOf("deRfun obr::stream::writeAll("));
  assert.ok(streamImpl.includes("deRfun obr::stream::readBytes(") && streamImpl.includes("deRfun obr::stream::writeBytes("));
  const fixture = fixtureBody(read(path.join(here, "fixtures/stream-bytes-native.obr")));
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    statusHeader,
    streamHeader,
    heapHeader,
    "namespace obr { namespace abi {",
    "deRfun readInto(long fd, long offset, long address, long count): long;",
    "deRfun writeFrom(long fd, long offset, long address, long count): long;",
    "deRfun writeAll(long fd, long address, long count): long;",
    "} }",
  ].join("\n"), "utf8");

  const input = path.join(work, "stream-bytes-native.obr");
  fs.writeFileSync(input, [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixture,
    streamImpl,
  ].join("\n"), "utf8");
  const image = compileFile(input, "stream-bytes-stdlib", { libraries: false });
  assert.equal(execute("stream-bytes-stdlib", image), 0n, "stream-bytes-stdlib fixture exit code");
  console.log("stream-bytes-stdlib: binary/EOF/short-write/invalid/overflow/alloc/free failure paths passed");
  const peerImage = compile("stream-wire", `#VERSION 2
import obr.fs.stream;
import memory;
deRfun main(): int {
  long slot = 0L;
  if (obr::stream::readInto(7L, 3L, (long)&slot, 4L) != -67L) { return 1; }
  if (obr::stream::writeAll(7L, 3L, (long)&slot, 4L) != -67L) { return 2; }
  return 0;
}
`);
  const peer = processService([], ({ op, input, outputs }) => {
    if (op === 9) {
      assert.deepEqual(input, words(7, 3, 4));
      assert.deepEqual(outputs, [8, 4]);
      // The body is within the output vectors but its declared size is not.
      return { data: Buffer.concat([words(5), Buffer.from([0, 255, 128, 65])]) };
    }
    if (op === 10) {
      assert.deepEqual(input, Buffer.concat([words(7, 3, 4), Buffer.from([0, 255, 128, 65])]));
      assert.deepEqual(outputs, [8]);
      return { data: words(0) };
    }
    assert.equal(op, 4);
    assert.deepEqual(input, words(0));
  });
  assert.equal(execute("stream-wire", peerImage, peer.options, peer.load), 0n);
  assert.deepEqual(peer.calls.map(({ op }) => op), [9, 10, 4]);
  console.log("stream-bytes-stdlib: malformed positioned read and write replies rejected over ZKABI2");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
