/** Product builds reject retired layout modes; build parallelism remains host-driven. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { compilerTool, p, repo } from "./Build/CheckRuntime.mjs";
import { resolveJobs, runPool } from "./Build/Pool.mjs";

const work = fs.mkdtempSync(path.join(process.env.ZEROS_BUILD_TEST_TMP || os.tmpdir(), "c1-jobs-"));
try {
  const source = path.join(p.compiler, "examples", "string-char-concat.obr");
  const obj = path.join(work, "example.zlo");
  const run = (tool, args) => spawnSync(compilerTool(tool), args, { encoding: "utf8", timeout: 60000 });
  const compiled = run("obrc", [source, "-c", "--freestanding", "-o", obj]);
  assert.equal(compiled.status, 0, compiled.stderr || compiled.stdout || String(compiled.error));
  const header = fs.readFileSync(obj);
  assert.equal(header.toString("ascii", 0, 4), "ZBIN");
  assert.equal(header.readUInt16LE(6), 4);
  const executable = path.join(work, "example");
  const linked = run("obrld", [obj, "-o", executable]);
  assert.equal(linked.status, 0, linked.stderr || linked.stdout || String(linked.error));
  const bytes = fs.readFileSync(executable);
  assert.equal(bytes.toString("ascii", 0, 4), "ZBIN");
  assert.equal(bytes.readUInt16LE(6), 1);
  for (const name of ["build-guest", "build-kernel"]) {
    const entry = path.join(repo, "ZerOS-PRO/Hardware/Nas/Server", `${name}.mjs`);
    for (const args of [["-slot", "0"], ["-slot", "16"], ["-pie"], ["-flat"]]) {
      const root = path.join(work, "rejected-root");
      const result = spawnSync(process.execPath, [entry, "--root", root, ...args], { encoding: "utf8", timeout: 30000 });
      assert.equal(result.status, 1, `${name} ${args}: ${result.stderr || result.stdout || result.error}`);
      assert.ok(result.stderr.includes(`unknown argument ${args[0]}`));
      assert.equal(fs.existsSync(root), false);
    }
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

const host = Math.max(1, os.availableParallelism());
assert.equal(resolveJobs("auto"), host);
assert.equal(resolveJobs(host + 1), host + 1);
assert.equal(resolveJobs(4096), 4096);
let current = 0;
let maximum = 0;
const items = [1, 2, 3, 4, 5, 6];
const result = await runPool(items, 4, async (value) => {
  current += 1;
  maximum = Math.max(maximum, current);
  await new Promise((resolve) => setImmediate(resolve));
  current -= 1;
  return value * 2;
});
assert.equal(maximum, 4);
assert.deepEqual(result, items.map((value) => value * 2));
console.log(`c1-slot-jobs: ZBIN object/link and product rejection of retired layout options; auto=${host}, explicit=4096, bounded pool preserves order`);
