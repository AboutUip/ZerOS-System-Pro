/* Compile the public library surface by module name and execute current ABI consumers. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processService, stdlibTest, words } from "./stdlib-test-runtime.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const lib = "Compiler/ObrCompiler/lib/obr";
const publicModules = [
  `${lib}/fs/stream`,
  `${lib}/fs/binary`,
  `${lib}/fs/info`,
  `${lib}/fs/directory`,
  `${lib}/fs/ops`,
  `${lib}/fs/attr`,
  `${lib}/fs/watch`,
  `${lib}/mem/heap`,
  `${lib}/proc/process`,
  `${lib}/sys/status`,
  `${lib}/sys/stdin`,
  `${lib}/sys/stdout`,
  `${lib}/sys/stderr`,
  `${lib}/sync/lock`,
  `${lib}/time/stamp`,
  `${lib}/env/cli`,
  `${lib}/term/termio`,
  `${lib}/text/escape`,
  `${lib}/text/width`,
  `${lib}/text/number`,
  `${lib}/text/bytes`,
];

const { work, compile, execute, printLibrary } = await stdlibTest("public-stdlib");
try {
  const imports = [];
  for (const base of publicModules) {
    const module = `obr.${base.slice(lib.length + 1).replaceAll("/", ".")}`;
    const manifest = fs.readFileSync(path.join(repo, `${base}.manifest`), "utf8");
    assert.ok(manifest.includes(`module ${module}`), `${module} is declared in its manifest`);
    const header = fs.readFileSync(path.join(repo, `${base}.mr`), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(header, /\bhome\b/, `${module} does not expose a process window`);
    imports.push(`import ${module};`);
  }
  const image = compile("public-stdlib", `#VERSION 2
import obr.env.cli;
import obr.sys.status;
deRfun main(array[string] args): int {
  try {
    if (!(obr::cli::has(args, "--limit"))) return 1;
    if ((obr::cli::number(args, "--limit")?) != -42L) return 2;
    if ((obr::cli::at(args, 3L)?) != "\u5c3e") return 3;
    try { obr::cli::value(args, "--missing"); return 4; }
    catch (fail bad) { if (bad.code != (long)obr::status::Status::Missing) return 5; }
    if (obr::status::reason((long)obr::status::Status::Invalid) == "") return 6;
    return 0;
  } catch (fail bad) { return (int)(100L - bad.code); }
}
`);
  const wire = processService(["probe", "--limit", "-42", "\u5c3e"], ({ op, input, outputs }) => {
    assert.equal(op, 4);
    assert.deepEqual(input, words(0));
    assert.deepEqual(outputs, []);
  });
  assert.equal(execute("public-stdlib", image, wire.options, wire.load), 0n);
  assert.equal(wire.calls.length, 1);
  console.log("public-stdlib: CLI and status behavior passed through process entry and Wire exit");
  const surface = compile("public-module-surface", `#VERSION 2
${imports.join("\n")}
deRfun main(): int { return obr::binary::MaxBytes == obr::stream::MaxBytes ? 0 : 1; }
`);
  assert.equal(execute("public-module-surface", surface, {}, {
    libraries: [printLibrary()],
  }), 0n);
  console.log(`public-stdlib: ${imports.length} public modules compiled and loaded`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
