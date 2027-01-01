/**
 * Executable native regressions for safe binary xattr values and status mapping.
 * Real library implementation bodies are compiled into isolated single-unit
 * fixtures so ABI test doubles do not collide with the production manifest.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const lib = path.resolve(here, "../Compiler/ObrCompiler/lib/obr");
const { work, compile: build, execute } = await stdlibTest("xattr-stdlib");
const compile = (name, source) => build(name, source, { libraries: false });

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const fixtureBody = (text) => withoutImports(text).replace(/^#VERSION 2\s*/u, "");
try {
  const statusHeader = read(path.join(lib, "sys/status.mr"));
  const statusImpl = withoutImports(read(path.join(lib, "sys/status.obr")));
  const textHeader = read(path.join(lib, "text/text.mr"));
  const textImpl = withoutImports(read(path.join(lib, "text/text.obr")));
  const attrHeader = read(path.join(lib, "fs/attr.mr"));
  const attrImpl = withoutImports(read(path.join(lib, "fs/attr.obr")));
  const heapHeader = read(path.join(lib, "mem/heap.mr"));
  const fixture = fixtureBody(read(path.join(here, "fixtures/xattr-native.obr")));
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    statusHeader, textHeader, attrHeader, heapHeader,
    "namespace obr { namespace abi {",
    "deRfun getContext(string path, string* out): long;",
    "deRfun setContext(string path, string context): long;",
    "deRfun getXattr(string path, string name, long outBits, long capacity, long* got): long;",
    "deRfun setXattr(string path, string name, long valueBits, long valueLen, long flags): long;",
    "deRfun listXattr(string path, long outBits, long capacity, long* got): long;",
    "deRfun removeXattr(string path, string name): long;",
    "} }",
  ].join("\n"), "utf8");
  const behavior = compile("xattr-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixture, statusImpl, textImpl, attrImpl,
  ].join("\n"));
  assert.equal(execute("xattr-native", behavior), 0n, "safe xattr behavior fixture exit code");

  const api = build("xattr-wire-errors", `#VERSION 2
import obr.abi.core;
deRfun main(): int {
  long slot = 0L;
  long got = 99L;
  if (obr::abi::getXattr("/a", "user.a", (long)&slot, 1L, &got) != -34L || got != 0L) return 1;
  got = 99L;
  if (obr::abi::listXattr("/a", (long)&slot, 1L, &got) != -34L || got != 0L) return 2;
  if (obr::abi::setXattr("/a", "user.absent", (long)&slot, 1L, 2L) != -61L) return 3;
  if (obr::abi::setXattr("/absent", "user.a", (long)&slot, 1L, 2L) != -2L) return 4;
  if (obr::abi::removeXattr("/a", "trusted.a") != -13L) return 5;
  if (obr::abi::getXattr("/a", "user.bad", (long)&slot, 1L, &got) != -67L) return 6;
  if (obr::abi::setXattr("/a", "user.a", 0L, 1L, 0L) != -22L) return 7;
  return 0;
}
`);
  const cases = [
    [1, 0, "/a", "user.a", Buffer.alloc(0), { status: 11, detail: 20 }],
    [3, 0, "/a", "", Buffer.alloc(0), { status: 11, detail: 20 }],
    [2, 2, "/a", "user.absent", Buffer.alloc(1), { status: 26 }],
    [2, 2, "/absent", "user.a", Buffer.alloc(1), { status: 10 }],
    [4, 0, "/a", "trusted.a", Buffer.alloc(0), { status: 31 }],
    [1, 0, "/a", "user.bad", Buffer.alloc(0), { data: words(1) }],
  ];
  let index = 0;
  const wire = processService([], ({ op, input }) => {
    if (op === 4) { assert.deepEqual(input, words(0)); return {}; }
    assert.equal(op, 94);
    const [action, flags, file, name, bytes, reply] = cases[index++];
    assert.deepEqual(input, Buffer.concat([words(action, flags), counted(file), counted(name), counted(bytes)]));
    return reply;
  });
  assert.equal(execute("xattr-wire-errors", api, wire.options, wire.load), 0n);
  assert.equal(index, cases.length);
  console.log("xattr-stdlib: binary values, NUL, 4096-byte boundaries, name decoding, cleanup and ZKABI2 errors passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
