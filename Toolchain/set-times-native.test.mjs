/* Public timestamp forwarding and the registered ZKABI2 metadata operation. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");

const { work, compile: compileZbin, execute } = await stdlibTest("set-times-native");

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const fixtureBody = (text) => withoutImports(text).replace(/^#VERSION 2\s*/u, "");
const slice = (text, startMarker, endMarker) => {
  const start = text.indexOf(startMarker);
  const end = text.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0 && end > start, `fixture source markers: ${startMarker}`);
  return text.slice(start, end);
};
const compile = (name, source) => compileZbin(name, source, { libraries: false });

try {
  const statusHeader = read(path.join(lib, "sys/status.mr"));
  const opsHeader = read(path.join(lib, "fs/ops.mr"));
  const ops = withoutImports(read(path.join(lib, "fs/ops.obr")));
  const opsSetTimes = slice(ops,
    "@Fails deRfun obr::ops::setTimes(",
    "@Fails deRfun obr::ops::access(");

  fs.writeFileSync(path.join(work, "opsfixture.mr"), [
    statusHeader,
    opsHeader,
    `namespace obr { namespace abi {
      deRfun setTimes(string path, long access, long modify): long;
      deRfun open(string path, long flags): long;
      deRfun writeFrom(long fd, long offset, long address, long count): long;
      deRfun truncate(string path): long;
    } }`,
  ].join("\n"), "utf8");
  const opsImage = compile("set-times-ops-native", [
    "#VERSION 2\nimport memory;\nimport opsfixture;",
    fixtureBody(read(path.join(here, "fixtures/set-times-ops-native.obr"))),
    opsSetTimes,
  ].join("\n"));
  assert.equal(execute("set-times-ops-native", opsImage), 0n, "ops forwarding fixture exit code");

  const image = compileZbin("set-metadata-wire", `#VERSION 2
import obr.abi.core;
import obr.fs.ops;
import obr.sys.status;
deRfun expectTimes(string path, long access, long modify, obr::status::Status expected): boolean {
  try { obr::ops::setTimes(path, access, modify); }
  catch (fail bad) { return bad.code == (long)expected; }
  return false;
}
deRfun main(): int {
  if (obr::abi::setMetadata("/时间", 384L, 8L, 7L, 1704067200123000000L) != 0L) return 1;
  if (obr::abi::setMetadata("/denied", 420L, 8L, 7L, 0L) != (long)obr::status::Status::Denied) return 2;
  try { obr::ops::setTimes("/时间", -1234L, 5678L); }
  catch (fail bad) { return 3; }
  try { obr::ops::setTimes("/overflow", 9223372036855L, 0L); return 4; }
  catch (fail bad) { if (bad.code != (long)obr::status::Status::Range) return 5; }
  try { obr::ops::setTimes("/guarded", 0L, 0L); return 6; }
  catch (fail bad) { if (bad.code != (long)obr::status::Status::Guarded) return 7; }
  try {
    obr::ops::setTimes("/tmp/é时间", 9223372036854L, -9223372036854L);
  } catch (fail bad) { return 8; }
  if (!expectTimes("/missing", 11L, 22L, obr::status::Status::Missing)) return 9;
  if (!expectTimes("/denied", 33L, 44L, obr::status::Status::Denied)) return 10;
  if (!expectTimes("/invalid", 55L, 66L, obr::status::Status::Invalid)) return 11;
  if (!expectTimes("", 77L, 88L, obr::status::Status::Invalid)) return 12;
  string component = "é";
  while (length(component) < 256) { component = component + component; }
  component = "/" + component.sub(0, 255) + "a";
  string boundary = component;
  while (length(boundary) < 4112) { boundary = boundary + boundary; }
  try { obr::ops::setTimes(boundary, 8192L, -8192L); }
  catch (fail bad) { return 13; }
  if (!expectTimes(boundary + "a", 99L, 100L, obr::status::Status::TooLong)) return 14;
  return 0;
}
`);
  const update = (path, access, modify) => Buffer.concat([words(-1, 24, 0, 0, 0,
    BigInt(access) * 1_000_000n, BigInt(modify) * 1_000_000n), counted(path)]);
  const boundary = ("/" + "é".repeat(255) + "a").repeat(16);
  const expected = [
    [36, Buffer.concat([words(384, 8, 7, 1704067200123000000n), counted("/时间")]), 0],
    [36, Buffer.concat([words(420, 8, 7, 0), counted("/denied")]), 3],
    [91, Buffer.concat([words(-1, 24, 0, 0, 0, -1234000000, 5678000000), counted("/时间")]), 0],
    [91, Buffer.concat([words(-1, 24, 0, 0, 0, 0, 0), counted("/guarded")]), 31],
    [91, update("/tmp/é时间", 9223372036854n, -9223372036854n), 0],
    [91, update("/missing", 11, 22), 10],
    [91, update("/denied", 33, 44), 3],
    [91, update("/invalid", 55, 66), 1],
    [91, update(boundary, 8192, -8192), 0],
    [4, words(0), 0],
  ];
  let index = 0;
  const wire = processService([], ({ op, input, outputs }) => {
    const [expectedOp, expectedInput, status] = expected[index++] ?? [];
    assert.equal(op, expectedOp);
    assert.deepEqual(input, expectedInput);
    assert.deepEqual(outputs, []);
    return { status };
  });
  assert.equal(execute("set-metadata-wire", image, wire.options, wire.load), 0n);
  assert.equal(index, expected.length);
  console.log("set-times-native: paired public forwarding, signed milliseconds, and ZKABI2 metadata update and denial");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
