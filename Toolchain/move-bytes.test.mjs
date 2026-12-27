/**
 * B1 item 1: memory::moveBytes compiler byte-u64 path. It must lower to the
 * existing move instruction with checked range bounds and ×8 scaling, without
 * adding a CPU instruction or leaving bit-address conversion in Obr callers.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const work = path.join(repo, "dev", "tmp", `move-bytes-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });
const source = path.join(work, "move-bytes.obr");
const output = path.join(work, "move-bytes");
try {
  fs.writeFileSync(source, `#VERSION 2
import memory;

deRfun main(): int {
  long moved = memory::moveBytes(4096L, 8192L, 16L);
  if (moved < 0L) { return 1; }
  return 0;
}
`);
  const built = spawnSync(compiler, [
    source,
    "--legacy",
    "-zap",
    "-slot", "0",
    "-I", path.join(repo, "Compiler/ObrCompiler/lib"),
    "-I", path.join(repo, "ZerOS-PRO/Hardware/Memory"),
    "-o", output,
  ], { encoding: "utf8", timeout: 60000 });
  assert.equal(built.status, 0, built.stderr || built.stdout);
  const zapPath = output.endsWith(".zap") ? output : `${output}.zap`;
  assert.ok(fs.existsSync(zapPath), "compiler emitted .zap alongside moveBytes program");
  const zap = fs.readFileSync(zapPath, "utf8");
  assert.ok(!zap.includes("moveBytes"), "no new CPU mnemonic is emitted");
  assert.ok(zap.includes("place r5, 1152921504606846975"), "upper u64 byte-address bound check present");
  assert.ok(zap.includes("lt r6, r1, r5") && zap.includes("lt r6, r2, r5"), "negative byte-address checks present");
  assert.ok(zap.includes("gt r6, r1, r5") && zap.includes("gt r6, r2, r5"), "overflow byte-address checks present");
  assert.ok(zap.includes("place r5, 3"), "shift count 3 present");
  assert.ok(zap.includes("shl r1, r1, r5") && zap.includes("shl r2, r2, r5"), "byte addresses scaled to bit addresses in compiler lowering");
  assert.equal((zap.match(/^move r0, r1, r2, r3$/gm) ?? []).length, 1, "single existing move instruction emitted");
  assert.ok(zap.includes("place r0, -22"), "out-of-range byte address returns -22");
  assert.ok(zap.includes("mbad") && zap.includes("mbdone"), "controlled branch labels present");
  console.log("move-bytes: compiler byte-u64 path lowers to checked bounds + shl x8 + existing move (no new CPU opcode)");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
