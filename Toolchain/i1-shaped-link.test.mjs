import assert from "node:assert/strict";
import { test } from "node:test";
import { SHAPED_LINK_DEFAULTS, runShapedLinkTransfer } from "./nic-shaped-link.mjs";

test("16 MiB through two ZCP3 TCP stacks on the 20 ms / 100 Mbit/s virtual link", async () => {
  const report = await runShapedLinkTransfer({ payloadBytes: SHAPED_LINK_DEFAULTS.fullWorkloadBytes });
  assert.equal(report.status, "ok");
  assert.deepEqual(report.guests.map(({ status }) => status), [0, 0]);
  assert.equal(report.receivedPayloadSha256, report.expectedPayloadSha256);
  assert.equal(report.bdpBytes, 250000);
  assert.equal(report.windowSufficient, true);
  assert.equal(report.stopAndWait, false);
  assert.equal(report.meetsDiagnosticThreshold, true, `virtual throughput ${report.effectiveMbit} Mbit/s`);
  assert.equal(report.fixedEnvironmentEligible, false);
});

test("a small receive window and total packet loss cannot satisfy the diagnostic", async () => {
  const narrow = await runShapedLinkTransfer({ payloadBytes: 1048576, windowBytes: 16384 });
  assert.equal(narrow.status, "ok");
  assert.equal(narrow.windowSufficient, false);
  assert.equal(narrow.stopAndWait, true);
  assert.equal(narrow.meetsDiagnosticThreshold, false);

  const dropped = await runShapedLinkTransfer({ lossPercent: 100 });
  assert.equal(dropped.status, "failed");
  assert.ok(dropped.droppedFrames > 0);
  assert.equal(dropped.correctnessOk, false);
  assert.equal(dropped.effectiveMbit, null);
  assert.equal(dropped.meetsDiagnosticThreshold, false);
});
