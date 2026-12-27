/**
 * L64 regression: immediate folding and data relocation use explicit provenance,
 * never numeric value ranges (1 MiB threshold / user-window intervals).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const linker = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrld.exe" : "obrld");

const peephole = read("Compiler/ObrCompiler/src/codegen/Peephole.cpp");
assert.ok(!peephole.includes("kFoldLimit"), "Peephole has no numeric folding threshold");
assert.ok(!peephole.includes("canEmit"), "Peephole has no range-gated emission");
assert.ok(!peephole.includes('"n:"'), "Peephole has no range-derived negative address class");
assert.match(peephole, /place\.addr/, "Peephole tracks explicit data-address provenance");
assert.match(peephole, /head == "place\.addr"/);
assert.match(peephole, /__int128/, "shift folding uses overflow-safe arithmetic");

const write = read("Compiler/ObrCompiler/src/image/Write.cpp");
assert.ok(!write.includes("kFoldLimit"), "Write has no fold threshold");
assert.ok(!write.includes("kDataFloor"), "Write has no data-floor relocation threshold");
assert.ok(!/value >= static_cast<uint64_t>\(obr::layout::kUserSpAtBits\)/.test(write), "Write no longer guesses place data addresses by user range");
assert.match(write, /absoluteMemoryImmediate/, "absolute load/store operands are address-semantic");
assert.match(write, /head == "place\.addr"/, "place.addr is explicitly relocated");
assert.match(write, /publicZap/, "public .zap strips internal address marker");
assert.match(read("Compiler/ObrCompiler/src/codegen/LowerStmt.cpp"), /emitAddressValue\(5, flag\)/, "static guard cell uses the explicit address emitter");

function parseImage(file) {
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "ZPB1");
  const version = bytes.readUInt16LE(4);
  assert.equal(version, 3, "PIE/shared image uses ZPB1 v3");
  const codeLen = bytes.readUInt32LE(12);
  let at = 16 + codeLen;
  const exports = bytes.readUInt32LE(at + 4);
  const imports = bytes.readUInt32LE(at + 8);
  const count = bytes.readUInt32LE(at + 12);
  at += 16;
  for (let index = 0; index < exports; index += 1) at += 1 + bytes[at] + 4;
  for (let index = 0; index < imports; index += 1) {
    at += 1 + bytes[at];
    at += 1 + bytes[at];
    at += 4;
  }
  const relocs = [];
  for (let index = 0; index < count; index += 1) {
    relocs.push({ index: bytes.readUInt32LE(at), field: bytes[at + 4], addend: bytes.readBigInt64LE(at + 6) });
    at += 14;
  }
  return relocs;
}

function run(tool, args) {
  const result = spawnSync(tool, args, { encoding: "utf8" });
  assert.equal(result.status, 0, `${path.basename(tool)} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
}

const work = path.join(repo, "dev", "tmp", `l64-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });
try {
  const constSrc = path.join(work, "consts.obr");
  fs.writeFileSync(constSrc, `deRfun main(): long {
  long a = 1048576L;
  long b = 1073741824L;
  long c = 9223372036854775807L;
  long d = a + b;
  return d - c;
}
`, "utf8");
  run(compiler, [constSrc, "--legacy", "-pie", "-slot", "0", "-zap", "-o", path.join(work, "consts")]);
  const constZap = fs.readFileSync(path.join(work, "consts.zap"), "utf8");
  assert.ok(!constZap.includes("place.addr"), "public .zap has no internal marker");
  for (const value of ["1048576", "1073741824", "9223372036854775807"]) {
    assert.ok(constZap.includes(`place r0, ${value}`), `large constant ${value} survives as ordinary place`);
  }
  const constRelocs = parseImage(path.join(work, "consts"));
  assert.ok(constRelocs.length > 0, "data addresses still get relocation entries");
  assert.ok(constRelocs.some((item) => item.addend === 5636096n), "layout cell address is explicitly relocated");
  const banned = new Set([1048576n, 1073741824n, 9223372036854775807n]);
  for (const item of constRelocs) {
    assert.ok(!banned.has(item.addend), `large immediate ${String(item.addend)} must not be relocated by numeric value`);
  }

  const ptrSrc = path.join(work, "ptr.obr");
  fs.writeFileSync(ptrSrc, "deRfun main(): long { long* p = (long*)5636096L; return (long)p; }\n", "utf8");
  run(compiler, [ptrSrc, "--legacy", "-pie", "-slot", "0", "-o", path.join(work, "ptr")]);
  const ptrRelocs = parseImage(path.join(work, "ptr"));
  assert.ok(ptrRelocs.some((item) => item.addend === 5636096n), "explicit pointer literal gets data relocation");

  const staticSrc = path.join(work, "static.obr");
  fs.writeFileSync(staticSrc, `deRfun bump(): long {
  static var[long] x = 5L;
  x = x + 1L;
  return x;
}
deRfun main(): long { return bump(); }
`, "utf8");
  run(compiler, [staticSrc, "--legacy", "-pie", "-slot", "0", "-o", path.join(work, "static")]);
  const staticLayout = read("ZerOS-PRO/Hardware/Machine/MachineLayout.generated.ts");
  const staticMatch = /export const UserStaticAtBits = (\d+);/.exec(staticLayout);
  assert.ok(staticMatch, "generated layout publishes UserStaticAtBits");
  const staticRelocs = parseImage(path.join(work, "static"));
  assert.ok(staticRelocs.some((item) => item.addend === BigInt(staticMatch[1])), "static guard cell address is explicitly relocated");

  const libSrc = path.join(work, "lib.obr");
  fs.writeFileSync(libSrc, "export deRfun value(): long { return 1073741824L; }\n", "utf8");
  run(compiler, [libSrc, "--legacy", "-shared", "-slot", "0", "-o", path.join(work, "lib")]);
  const libRelocs = parseImage(path.join(work, "lib.zdll"));
  assert.ok(!libRelocs.some((item) => item.addend === 1073741824n), "shared library ordinary constant is not relocated");

  fs.writeFileSync(path.join(work, "a.mr"), "export deRfun value(): long;\n", "utf8");
  const objSrc = path.join(work, "a.obr");
  fs.writeFileSync(objSrc, "export deRfun value(): long { long* p = (long*)5636096L; return (long)p + 1048576L; }\n", "utf8");
  const mainSrc = path.join(work, "main.obr");
  fs.writeFileSync(mainSrc, "import a;\ndeRfun main(): long { return value(); }\n", "utf8");
  run(compiler, [objSrc, "--legacy", "-c", "-pie", "-slot", "0", "-I", work, "-o", path.join(work, "a.zlo")]);
  run(compiler, [mainSrc, "--legacy", "-c", "-pie", "-slot", "0", "-I", work, "-o", path.join(work, "main.zlo")]);
  run(linker, ["--legacy", "--object", path.join(work, "a.zlo"), path.join(work, "main.zlo"), "-pie", "-slot", "0", "-zap", "-o", path.join(work, "objapp")]);
  const objZap = fs.readFileSync(path.join(work, "objapp.zap"), "utf8");
  assert.ok(!objZap.includes("place.addr"), "object link public .zap strips marker");
  assert.ok(objZap.includes("place r0, 5636096"), "pointer literal survives object link");
  const objRelocs = parseImage(path.join(work, "objapp"));
  assert.ok(objRelocs.some((item) => item.addend === 5636096n), "object link relocates explicit pointer address");
  assert.ok(!objRelocs.some((item) => item.addend === 1048576n), "object link does not relocate large constant");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

console.log("l64-explicit-reloc: full int64 folding and explicit place.addr/absolute-memory relocation ok");
