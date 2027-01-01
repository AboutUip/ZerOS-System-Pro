import assert from "node:assert/strict";
import test from "node:test";
import { inputDiagnosticEvidence } from "./i1-input-latency-probe.mjs";
import { isTraceClosed } from "./i1-terminal-observe.mjs";

const closedTrace = {
  Records: 0, Pending: 0, Dropped: 0, Written: 0, Overwritten: 0, Rejected: 0,
  PageBytes: 0, Capacity: 0, Audit: false,
};

test("trace closure requires all nine fields, independently of the grid prompt counter", () => {
  assert.equal(isTraceClosed(closedTrace), true);
  assert.equal(isTraceClosed(null), false);
  assert.equal(isTraceClosed({ Prompts: 1, Status: 0, basis: "terminal-grid-wall" }), false);
  for (const field of Object.keys(closedTrace)) {
    const incomplete = { ...closedTrace };
    delete incomplete[field];
    assert.equal(isTraceClosed(incomplete), false, `${field} missing`);
    assert.equal(isTraceClosed({ ...closedTrace, [field]: null }), false, `${field} null`);
    assert.equal(isTraceClosed({ ...closedTrace, [field]: field === "Audit" ? true : 1 }), false, `${field} active`);
  }
  assert.equal(isTraceClosed({ ...closedTrace, Records: "0" }), false);
});

function diagnosticSnapshot() {
  const ring = () => ({ overflow: "0", overflowCount: "0", invalid: "0" });
  return {
    accel: { protocol: { usage: { readbacksBytes: "0", copiesBytes: "0" } } },
    input: { ring: { keyboard: ring(), pointer: ring() } },
  };
}

test("missing GPU diagnostics never establish zero protocol activity", () => {
  const valid = diagnosticSnapshot();
  const measured = inputDiagnosticEvidence(valid, valid);
  assert.equal(measured.protocolReadbacksBytes, 0);
  assert.equal(measured.protocolCopiesBytes, 0);
  for (const [before, after] of [[null, valid], [valid, null], [{}, {}]]) {
    const evidence = inputDiagnosticEvidence(before, after);
    assert.equal(evidence.protocolReadbacksBytes, null);
    assert.equal(evidence.protocolCopiesBytes, null);
  }
  const incomplete = diagnosticSnapshot();
  incomplete.accel.protocol.usage.readbacksBytes = null;
  delete incomplete.accel.protocol.usage.copiesBytes;
  assert.equal(inputDiagnosticEvidence(valid, incomplete).protocolReadbacksBytes, null);
  assert.equal(inputDiagnosticEvidence(valid, incomplete).protocolCopiesBytes, null);
  const changed = diagnosticSnapshot();
  changed.accel.protocol.usage.copiesBytes = "17";
  assert.equal(inputDiagnosticEvidence(valid, changed).protocolCopiesBytes, 17);
  assert.equal(inputDiagnosticEvidence(changed, valid).protocolCopiesBytes, null);
});

test("input ring evidence needs both rings with complete counters in both snapshots", () => {
  const valid = diagnosticSnapshot();
  assert.equal(inputDiagnosticEvidence(valid, valid).inputRingsClean, true);
  for (const ring of [{}, { keyboard: valid.input.ring.keyboard }, { ...valid.input.ring, pointer: { invalid: "0" } }]) {
    const incomplete = { ...valid, input: { ring } };
    assert.equal(inputDiagnosticEvidence(incomplete, valid).inputRingsClean, false);
    assert.equal(inputDiagnosticEvidence(valid, incomplete).inputRingsClean, false);
  }
  const overflow = diagnosticSnapshot();
  overflow.input.ring.keyboard.overflowCount = "1";
  assert.equal(inputDiagnosticEvidence(valid, overflow).inputRingsClean, false);
});
