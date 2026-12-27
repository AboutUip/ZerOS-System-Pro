/**
 * C1/A1 regression: compiler -slot validation follows the 16-core layout and
 * build auto concurrency is host parallelism without the old fixed 16 cap.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveJobs } from "./Build/Pool.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const compiler = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrc.exe" : "obrc");
const linker = path.join(repo, "Compiler/ObrCompiler", process.platform === "win32" ? "obrld.exe" : "obrld");

/* L65: slot numbers above MachineLayout kMaxCompilerSlot must be rejected at parse time. */
const layout = read("Compiler/ObrCompiler/src/codegen/Layout.generated.hpp");
const maxSlotMatch = layout.match(/constexpr int kMaxCompilerSlot = (\d+);/);
assert.ok(maxSlotMatch, "Layout.generated.hpp has kMaxCompilerSlot");
const maxSlot = Number(maxSlotMatch[1]);
assert.equal(maxSlot, 15, "16 cores map to compiler slots 0..15");
assert.match(read("Compiler/ObrCompiler/src/obrc.cpp"), /kMaxCompilerSlot/);
assert.match(read("Compiler/ObrCompiler/src/obrld.cpp"), /kMaxCompilerSlot/);

const work = path.join(repo, "dev", "tmp", `c1-slot-${String(process.pid)}`);
fs.mkdirSync(work, { recursive: true });
try {
  const source = path.join(work, "slot.obr");
  fs.writeFileSync(source, "#VERSION 2\nexport deRfun main(): int { return 0; }\n", "utf8");
  const ok = spawnSync(compiler, [source, "-slot", String(maxSlot), "-o", path.join(work, "ok")], { encoding: "utf8" });
  assert.equal(ok.status, 0, `slot ${String(maxSlot)} should compile: ${ok.stderr || ok.stdout}`);
  for (const args of [
    ["-slot", "16"],
    ["-slot", "255"],
    ["-slot", "16", "-flat"],
    ["-slot", "16", "-c", "-S"],
  ]) {
    const bad = spawnSync(compiler, [source, ...args, "-o", path.join(work, "bad")], { encoding: "utf8" });
    assert.notEqual(bad.status, 0, `obrc accepted invalid ${args.join(" ")}`);
    assert.match(bad.stderr || bad.stdout, /核心槽|slot/i, "slot rejection names the option");
  }
  const obj = path.join(work, "slot.zlo");
  const compiled = spawnSync(compiler, [source, "-c", "-o", obj], { encoding: "utf8" });
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout);
  const badLink = spawnSync(linker, [obj, "-slot", "16", "-o", path.join(work, "bad-link")], { encoding: "utf8" });
  assert.notEqual(badLink.status, 0, "obrld accepted slot 16");
  assert.match(badLink.stderr || badLink.stdout, /核心槽|slot/i, "linker slot rejection names the option");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

/* L66: auto jobs equals host available parallelism and explicit jobs are unbounded. */
const host = Math.max(1, os.availableParallelism?.() ?? os.cpus().length);
assert.equal(resolveJobs("auto"), host, "auto jobs equals host available parallelism");
assert.equal(resolveJobs(host + 1), host + 1, "explicit jobs above auto value accepted");
assert.equal(resolveJobs(4096), 4096, "explicit jobs has no fixed 16 cap");
const pool = read("Toolchain/Build/Pool.mjs");
const release = read("Toolchain/release-build.mjs");
assert.ok(!/Math\.min\(16/.test(pool), "Pool.mjs has no fixed 16 auto cap");
assert.ok(!/Math\.min\(16/.test(release), "release-build.mjs has no fixed 16 auto cap");
assert.match(release, /resolveJobs/);
assert.match(read("Toolchain/Build/Interactive.mjs"), /availableParallelism\(\)/);

console.log(`c1-slot-jobs: slot 0..${String(maxSlot)} enforced in obrc/obrld; auto jobs=${String(host)} unbounded explicit ok`);
