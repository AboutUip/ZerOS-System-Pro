/**
 * C1 block-lowering regression: struct/packed copies lower to one memory::move
 * and string equality lowers to memory::compare with a scalar fallback for
 * lengths beyond the 256 MiB compare limit.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const lib = path.join(repo, "Compiler/ObrCompiler/lib");
const work = path.join(repo, "dev", "tmp", `block-lower-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });

function compile(name, source, extraIncludes = []) {
  const input = path.join(work, `${name}.obr`);
  const output = path.join(work, name);
  fs.writeFileSync(input, source);
  const includes = [lib, ...extraIncludes].flatMap((dir) => ["-I", dir]);
  const result = spawnSync(compiler, [input, "--legacy", ...includes, "-zap", "-slot", "0", "-o", output], { encoding: "utf8" });
  assert.equal(result.status, 0, `${name}: ${result.stderr || result.stdout}`);
  return fs.readFileSync(`${output}.zap`, "utf8");
}

try {
  const example = path.join(repo, "Compiler/ObrCompiler/examples");
  const structZap = compile("struct-value", fs.readFileSync(path.join(example, "struct-value.obr"), "utf8"));
  const structMoves = structZap.split(/\r?\n/).filter((line) => line === "move r3, r0, r1, r2").length;
  assert.ok(structMoves >= 4, `struct copy/box should emit move blocks, got ${structMoves}`);

  const packedZap = compile("packed-wire", fs.readFileSync(path.join(example, "packed-wire.obr"), "utf8"), [example]);
  assert.ok(packedZap.split(/\r?\n/).some((line) => line === "move r3, r0, r1, r2"), "packed copy emits move");

  const stringZap = compile("string-eq", `#VERSION 2
export deRfun same(string a, string b): long {
  return a == b ? 1L : 0L;
}
deRfun main(): int {
  if (same("abc", "abc") != 1L) return 1;
  if (same("abc", "abd") != 0L) return 2;
  return 0;
}
`);
  assert.match(stringZap, /^compare r0, r1, r2, r3$/m, "string equality uses block compare");
  assert.match(stringZap, /^sseq_slow:$/m, "long-string scalar fallback remains");
  assert.match(stringZap, /^sseq_loop:$/m, "fallback loop preserved for >256 MiB payloads");

  const stats = [];
  for (const fields of [1, 4, 16]) {
    const decl = Array.from({ length: fields }, (_, index) => `  long f${fields}_${index};`).join("\n");
    const zap = compile(`struct-${fields}`, `#VERSION 2
struct S${fields} {
${decl}
}
export deRfun copy${fields}(S${fields} value): S${fields} {
  S${fields} out = value;
  return out;
}
deRfun main(): int { return 0; }
`);
    const moves = zap.split(/\r?\n/).filter((line) => line === "move r3, r0, r1, r2").length;
    assert.ok(moves >= 1, `struct with ${fields} fields emits block move`);
    stats.push({ fields, zapLines: zap.split(/\r?\n/).length, moves });
  }
  assert.ok(stats.every((item) => item.moves >= 1));
  console.log(`block-lower: struct/packed move ok; string compare+fallback ok; ${JSON.stringify(stats)}`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
