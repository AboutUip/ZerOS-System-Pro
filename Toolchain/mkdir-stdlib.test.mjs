/**
 * Executable ZCP3 regressions for DirectoryOptions and mkdir wrappers.
 * The production ops/status implementations run against a recording ABI double,
 * so validation and exact context forwarding are checked without guest services.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");

const { work, compile: compileZbin, execute } = await stdlibTest("mkdir-stdlib");

const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const compile = (name, source) => compileZbin(name, source, { libraries: false });

try {
  const statusHeader = read(path.join(lib, "sys/status.mr"));
  const statusImpl = withoutImports(read(path.join(lib, "sys/status.obr")));
  const infoHeader = read(path.join(lib, "fs/info.mr"));
  const infoImpl = withoutImports(read(path.join(lib, "fs/info.obr")));
  const opsHeader = read(path.join(lib, "fs/ops.mr"));
  const allOpsImpl = withoutImports(read(path.join(lib, "fs/ops.obr")));
  const opsImpl = allOpsImpl.slice(0, allOpsImpl.indexOf("deRfun obr::ops::remove("));
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    statusHeader,
    infoHeader,
    opsHeader,
    "namespace obr { namespace abi {",
    "deRfun makeDirectoryContext(string path, long mode, long hasMode, string context, long contextKind): long;",
    "deRfun statInfo(string path, long* kind, long* size, long* mode, long* uid, long* gid, long* dev, long* ino, long* nlink, long* access, long* modify, long* change, string* context): long;",
    "} }",
  ].join("\n"), "utf8");
  const image = compile("mkdir-options-native", [
    "#VERSION 2\nimport memory;\nimport fixture;",
    statusImpl,
    `const long FakeCalls = 0L;
    const long FakeMode = FakeCalls + 1L;
    const long FakeHasMode = FakeCalls + 2L;
    const long FakeContextKind = FakeCalls + 3L;
    const long FakeNextStatus = FakeCalls + 4L;
    const long FakeBadText = FakeCalls + 5L;
    deRfun fakeSlot(long index): long {
      static long address = 0L;
      if (address == 0L) { address = (long)memory::alloc(256L); }
      return address + index * 8L;
    }
    deRfun fakeRead(long slot): long { return memory::load64(fakeSlot(slot)); }
    deRfun fakeWrite(long slot, long value): void { memory::store64(value, fakeSlot(slot)); }
    deRfun checkCall(long call, long mode, long hasMode, long contextKind): int {
      if (fakeRead(FakeCalls) != call || fakeRead(FakeMode) != mode || fakeRead(FakeHasMode) != hasMode || fakeRead(FakeContextKind) != contextKind || fakeRead(FakeBadText) != 0L) { return 1; }
      return 0;
    }
    deRfun obr::abi::makeDirectoryContext(string path, long mode, long hasMode, string context, long contextKind): long {
      long call = fakeRead(FakeCalls) + 1L;
      fakeWrite(FakeCalls, call);
      fakeWrite(FakeMode, mode);
      fakeWrite(FakeHasMode, hasMode);
      fakeWrite(FakeContextKind, contextKind);
      if (call == 1L && (path != "/default" || context != "")) { fakeWrite(FakeBadText, 1L); }
      if (call == 2L && (path != "/mode" || context != "")) { fakeWrite(FakeBadText, 1L); }
      if (call == 3L && (path != "/explicit" || context != "user_u:object_r:user_dir_t:s0")) { fakeWrite(FakeBadText, 1L); }
      if (call == 4L && (path != "/system-default" || context != "")) { fakeWrite(FakeBadText, 1L); }
      if (call == 5L && path != "/denied") { fakeWrite(FakeBadText, 1L); }
      return fakeRead(FakeNextStatus);
    }
    deRfun obr::abi::statInfo(string path, long* kind, long* size, long* mode, long* uid, long* gid, long* dev, long* ino, long* nlink, long* access, long* modify, long* change, string* context): long {
      return -2L;
    }`,
    infoImpl,
    opsImpl,
    `deRfun expectInvalid(long expected): int {
      return expected == -22L ? 0 : 1;
    }
    deRfun main(): int {
      obr::ops::makeDirectory("/default");
      if (checkCall(1L, 0L, 0L, 0L) != 0) { return 1; }

      obr::ops::makeDirectoryMode("/mode", 1512L);
      if (checkCall(2L, 1512L, 1L, 0L) != 0) { return 2; }

      obr::ops::DirectoryOptions explicitOptions;
      explicitOptions.hasMode = 1L;
      explicitOptions.mode = 4095L;
      explicitOptions.contextKind = obr::ops::ContextKind::Explicit;
      explicitOptions.context = "user_u:object_r:user_dir_t:s0";
      obr::ops::makeDirectoryWith("/explicit", explicitOptions);
      if (checkCall(3L, 4095L, 1L, 2L) != 0) { return 3; }

      obr::ops::DirectoryOptions defaultOptions;
      defaultOptions.hasMode = 0L;
      defaultOptions.mode = 0L;
      defaultOptions.contextKind = obr::ops::ContextKind::Default;
      defaultOptions.context = "";
      obr::ops::makeDirectoryWith("/system-default", defaultOptions);
      if (checkCall(4L, 0L, 0L, 1L) != 0) { return 4; }

      try {
        explicitOptions.context = "";
        obr::ops::makeDirectoryWith("/bad", explicitOptions);
        return 5;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 6; }
      }
      try {
        defaultOptions.context = "unexpected";
        obr::ops::makeDirectoryWith("/bad", defaultOptions);
        return 7;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 8; }
      }
      try {
        defaultOptions.context = "";
        defaultOptions.contextKind = (obr::ops::ContextKind)3L;
        obr::ops::makeDirectoryWith("/bad", defaultOptions);
        return 9;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 10; }
      }
      try {
        defaultOptions.contextKind = obr::ops::ContextKind::Inherit;
        defaultOptions.hasMode = 2L;
        obr::ops::makeDirectoryWith("/bad", defaultOptions);
        return 11;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 12; }
      }
      try {
        defaultOptions.hasMode = 1L;
        defaultOptions.mode = 4096L;
        obr::ops::makeDirectoryWith("/bad", defaultOptions);
        return 13;
      } catch (fail bad) {
        if (expectInvalid(bad.code) != 0) { return 14; }
      }
      if (fakeRead(FakeCalls) != 4L) { return 15; }

      fakeWrite(FakeNextStatus, -13L);
      try {
        obr::ops::makeDirectory("/denied");
        return 16;
      } catch (fail bad) {
        if (bad.code != -13L) { return 17; }
      }
      if (fakeRead(FakeCalls) != 5L || fakeRead(FakeBadText) != 0L) { return 18; }
      return 0;
    }`,
  ].join("\n"));
  assert.equal(execute("mkdir-options-native", image), 0n, "DirectoryOptions behavior fixture exit code");
  const wireImage = compileZbin("mkdir-wire", `#VERSION 2
import obr.fs.ops;
import obr.sys.status;
deRfun main(): int {
  try {
    obr::ops::makeDirectory("/default");
    obr::ops::makeDirectoryMode("/mode", 1533L);
    try { obr::ops::makeDirectory("/default"); return 1; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Exists) return 2; }
  } catch (fail bad) { return (int)(100L - bad.code); }
  return 0;
}
`);
  const expected = [
    [32, Buffer.concat([words(511), counted("/default")]), 0],
    [32, Buffer.concat([words(1533), counted("/mode")]), 0],
    [32, Buffer.concat([words(511), counted("/default")]), 17],
    [4, words(0), 0],
  ];
  let index = 0;
  const peer = processService([], ({ op, input, outputs }) => {
    const [operation, payload, status] = expected[index++] ?? [];
    assert.equal(op, operation);
    assert.deepEqual(input, payload);
    assert.deepEqual(outputs, []);
    return { status };
  });
  assert.equal(execute("mkdir-wire", wireImage, peer.options, peer.load), 0n);
  assert.equal(index, expected.length);
  console.log("mkdir-stdlib: options and error forwarding; ZKABI2 default mode, explicit mode and existing path passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
