/* Process enumeration wrapper behavior and the current Wire support boundary. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { counted, processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");

const { work, compile, compileFile, execute, printLibrary } = await stdlibTest("process-enumeration-native");
const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const fixtureBody = (text) => withoutImports(text).replace(/^#VERSION 2\s*/u, "");

try {
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    read(path.join(lib, "sys/status.mr")),
    read(path.join(lib, "proc/process.mr")),
    read(path.join(lib, "abi/core.mr")),
  ].join("\n"), "utf8");
  const input = path.join(work, "process-enumeration-native.obr");
  const allProcessImpl = withoutImports(read(path.join(lib, "proc/process.obr")));
  const processImpl = allProcessImpl.slice(
    allProcessImpl.indexOf("@Fails deRfun obr::process::count("),
    allProcessImpl.indexOf("@Fails deRfun obr::process::spawn("),
  );
  fs.writeFileSync(input, [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixtureBody(read(path.join(here, "fixtures/process-enumeration-native.obr"))),
    processImpl,
  ].join("\n"), "utf8");
  const image = compileFile(input, "process-enumeration-native", { libraries: false });
  assert.equal(execute("process-enumeration-native", image), 0n, "process-enumeration-native fixture exit code");
  const current = compile("process-enumeration-wire", `#VERSION 2
import obr.proc.process;
import obr.sys.status;
deRfun main(): int {
  try { obr::process::count(); return 1; }
  catch (fail bad) { if (bad.code != (long)obr::status::Status::NotImplemented) return 2; }
  try { obr::process::at(0L); return 3; }
  catch (fail bad) { if (bad.code != (long)obr::status::Status::NotImplemented) return 4; }
  return 0;
}
`);
  const peer = processService([], ({ op, input }) => {
    assert.deepEqual(input, words(0));
    if (op === 52 || op === 106) return { status: 2 }; // UNSUPPORTED is reported by the endpoint.
    assert.equal(op, 4);
  });
  assert.equal(execute("process-enumeration-wire", current, peer.options, { ...peer.load, libraries: [printLibrary()] }), 0n);
  assert.deepEqual(peer.calls.map(({ op }) => op), [52, 106, 4]);

  const supported = compile("process-enumeration-supported", `#VERSION 2
import obr.proc.process;
deRfun main(): int {
  try {
    if ((obr::process::count()?) != 2L) { return 1; }
    obr::process::ProcessInfo record = obr::process::at(1L)?;
    if (record.pid != 42L || record.ppid != 11L || record.uid != 31L
        || record.state != 5L || record.core != -1L || record.exitCode != 17L) { return 2; }
    if (obr::process::isAlive(42L)?) { return 3; }
    return 0;
  } catch (fail bad) { return 4; }
}
`);
  const listing = Buffer.concat([
    words(0, 1, 11, 0, 0, 11, 11, 1), counted("父"), words(42, 11, 31, 11, 11, 1), counted("子"),
  ]);
  const first = words(11, 0, 0, 1, 4, 0);
  const exited = words(42, 11, 31, 2, -1, 17);
  const expected = [[52, 0, [8192], listing], [106, 1, [48], exited],
    [52, 0, [8192], listing], [106, 0, [48], first], [106, 1, [48], exited], [4, 0, [], Buffer.alloc(0)]];
  let at = 0;
  const positive = processService([], ({ op, input, outputs, deadline }) => {
    const [operation, word, capacity, data] = expected[at++];
    assert.deepEqual([op, input, outputs, deadline], [operation, words(word), capacity, 0n]);
    return { data };
  });
  assert.equal(execute("process-enumeration-supported", supported, positive.options, { ...positive.load, libraries: [printLibrary()] }), 0n);
  assert.equal(at, expected.length);
  console.log("process-enumeration-native: wrapper behavior plus supported and unsupported ZCP3 Wire endpoints passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
