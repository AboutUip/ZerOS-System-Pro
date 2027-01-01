/* ZCP3 execution of path-level binary file wrappers with recording stream doubles. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stdlibTest } from "./stdlib-test-runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const lib = path.join(repo, "Compiler/ObrCompiler/lib/obr");
const { work, compileFile, execute } = await stdlibTest("binary-file-native");
const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
const withoutImports = (text) => text.split("\n").filter((line) => !/^import\s/u.test(line.trim())).join("\n");
const fixtureBody = (text) => withoutImports(text).replace(/^#VERSION 2\s*/u, "");

try {
  fs.writeFileSync(path.join(work, "fixture.mr"), [
    withoutImports(read(path.join(lib, "sys/status.mr"))),
    withoutImports(read(path.join(lib, "fs/stream.mr"))),
    withoutImports(read(path.join(lib, "fs/info.mr"))),
    withoutImports(read(path.join(lib, "fs/binary.mr"))),
  ].join("\n"), "utf8");
  const input = path.join(work, "binary-file-native.obr");
  fs.writeFileSync(input, [
    "#VERSION 2\nimport memory;\nimport fixture;",
    fixtureBody(read(path.join(here, "fixtures/binary-file-native.obr"))),
    withoutImports(read(path.join(lib, "fs/binary.obr"))),
  ].join("\n"), "utf8");
  const image = compileFile(input, "binary-file-native", { libraries: false, args: ["--heap-bytes", "16777216"] });
  assert.equal(execute("binary-file-native", image), 0n, "binary-file-native fixture exit code");
  console.log("binary-file-native: read/write/append/copy, chunking, identity checks, close and error preservation ok");
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}
