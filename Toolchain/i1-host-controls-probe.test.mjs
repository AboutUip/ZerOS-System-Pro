import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { effectiveTransferBytes, computeThroughput } from "./i1-bench-lib.mjs";
import { getWorkloadById } from "./i1-workload-manifest.mjs";
import {
  I1_HOST_CONTROLS,
  I1_HOST_CONTROLS_SCHEMA,
  I1_HOST_FIXED_PORTS,
  usage,
} from "./i1-host-controls-probe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const probe = path.join(here, "i1-host-controls-probe.mjs");

assert.equal(I1_HOST_CONTROLS_SCHEMA, "zeros.zap-rewrite.i1-host-controls-probe/1");
assert.deepEqual(I1_HOST_FIXED_PORTS, { preview: 5181, nas: 8765, forbiddenPreview: 5173 });
assert.deepEqual(Object.keys(I1_HOST_CONTROLS), [
  "typedarray-set",
  "typedarray-copywithin",
  "typedarray-fill",
  "binary-file-stream",
  "host-batched-gpu",
  "device-empty-roundtrip",
]);

const manifest = getWorkloadById("host-controls-same-host");
assert.ok(manifest, "host-controls-same-host workload must exist");
assert.equal(manifest.category, "host-controls");
assert.ok(manifest.contractRefs.includes("I1.94"));
assert.equal(manifest.thresholds.copyCountedOnce, true);
assert.deepEqual(I1_HOST_CONTROLS["typedarray-set"].load, {
  bytes: 64 * 1024 * 1024,
  direction: "forward",
  elementType: "Uint8Array",
  copyCountedOnce: true,
});
assert.equal(I1_HOST_CONTROLS["binary-file-stream"].fileBytes, 1024 * 1024);
assert.equal(I1_HOST_CONTROLS["host-batched-gpu"].gpuBytes * I1_HOST_CONTROLS["host-batched-gpu"].gpuBatch, 16 * 1024 * 1024);

for (const [id, def] of Object.entries(I1_HOST_CONTROLS)) {
  if (id === "device-empty-roundtrip") {
    assert.equal(def.throughput, null);
    continue;
  }
  const transfer = effectiveTransferBytes(def.throughput);
  assert.equal(transfer.countedOnce, true, `${id} copy must be counted once`);
  assert.equal(transfer.effectiveBytes, def.throughput.payloadBytes * def.throughput.operations);
  if (id.startsWith("typedarray-") || id === "binary-file-stream") {
    assert.equal(transfer.effectiveBytes, def.throughput.payloadBytes);
  }
  const throughput = computeThroughput({ ...def.throughput, wallMs: 10 });
  assert.ok(throughput.mibPerSecond > 0);
  assert.equal(throughput.effectiveBytes, transfer.effectiveBytes);
}

assert.ok(usage().includes("same-host controls probe"));
const help = spawnSync(process.execPath, [probe, "--help"], { cwd: here, encoding: "utf8" });
assert.equal(help.status, 0);
assert.ok(help.stdout.includes("--out=<dir>"));

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-i1-host-test-"));
try {
  const planRun = spawnSync(process.execPath, [probe, "--plan-only", `--out=${tempDir}`], { cwd: here, encoding: "utf8" });
  assert.equal(planRun.status, 0, planRun.stderr);
  const plan = JSON.parse(fs.readFileSync(path.join(tempDir, "plan.json"), "utf8"));
  assert.equal(plan.schema, "zeros.zap-rewrite.i1-bench-runner-plan/1");
  assert.deepEqual(plan.selection, ["host-controls-same-host"]);
  assert.equal(plan.rounds, 5);
  assert.equal(plan.gates.warmupPerRoundMin, 5);
  assert.equal(plan.gates.scoredPerRoundMin, 30);
  const runs = plan.workloads[0].collection.runs;
  assert.equal(runs.length, 10);
  assert.deepEqual(runs.map((r) => r.variant), ["old", "new", "old", "new", "old", "new", "old", "new", "old", "new"]);
  assert.ok(runs.every((r) => r.warmup === 5 && r.scored === 30));
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}

console.log("i1-host-controls-probe tests ok");
