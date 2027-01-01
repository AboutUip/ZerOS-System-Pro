/* Exercise record selection and syscall pairing without a saved guest capture. */
import assert from "node:assert/strict";
import { TRACE_OPS, detectSchema, flatten, flattenStopsFaults, runScope } from "./ztrace-scope.mjs";

const entry = (Op, At, A0, Span = 0, A1 = 0) => ({ Op, At, Core: 3, A0, A1, Layer: 4, Span, Parent: 0 });
const spawn = entry(1, 10, 2, 1);
const replyInAnotherWindow = entry(2, 100, 2, 1);
const command = {
  command: "/bin/true", completion: "terminal-grid", exitCodeSource: "shell-status", exitCode: 0, faults: [], stops: [],
  entries: [spawn, entry(1, 20, 8, 2), entry(2, 30, 8, 2), entry(1, 40, 4, 3), entry(34, 50, 0), entry(28, 60, 3, 0, 3)],
};
const capture = {
  schema: "zeros.ztrace.capture/2",
  protocols: { image: "ZBIN", cpu: "ZCP3", syscall: "ZKABI2" },
  boot: { entries: [], stops: [], faults: [{ Core: 2, At: 1, Op: "load" }] },
  commands: [command, { ...command, entries: [replyInAnotherWindow] }],
};

function scopeOf(json, filters = {}) {
  return runScope(json, {
    window: { kind: "all" }, core: null, op: null, stopOp: null, service: null, pid: null,
    since: null, until: null, span: null, parent: null, limit: 200, json: false, legend: false,
    ...filters,
  });
}

assert.match(TRACE_OPS[34].coreNote, /核心号/);
assert.match(TRACE_OPS[26].a0, /子 pid<<16/);
assert.ok(Object.values(TRACE_OPS).every((item) => item.source));
assert.equal(detectSchema(command.entries).kind, "v2");
const oldEntry = { At: 1, Core: 3, Op: 1, A0: 2, A1: 0 };
assert.equal(detectSchema([oldEntry]).kind, "legacy");
assert.throws(() => scopeOf({ ...capture, commands: [{ ...command, entries: [oldEntry] }] }, { span: 1 }), /legacy/);

const scoped = scopeOf(capture, { op: [1] });
assert.equal(scoped.included.length, 3);
assert.deepEqual(scoped.svcPairs.paired.map(({ service }) => service), [8], "filter must not hide the reply");
const [spawnResult, exitResult] = scoped.svcPairs.unreplied;
assert.equal(spawnResult.service, 2, "reply from a later command must not close this span");
assert.equal(spawnResult.ambiguous, true);
assert.equal(spawnResult.byDesign, false);
assert.match(spawnResult.verdict, /记账缺口/);
assert.equal(exitResult.service, 4);
assert.equal(exitResult.byDesign, true);
const failed = scopeOf({ ...capture, commands: [{ ...command, error: "timeout", completion: null, exitCode: null, exitCodeSource: "none" }] });
assert.match(failed.svcPairs.unreplied[0].verdict, /才值得怀疑/);
assert.equal(scopeOf({ ...capture, protocols: undefined }).svcPairs.unreplied[1].byDesign, false);

assert.deepEqual(flattenStopsFaults(capture).map(({ kind, window }) => [kind, window]), [["fault", "boot"]]);
const platformStop = { Core: 3, At: 20, Op: "platform", Reason: 3 };
const platform = scopeOf({ ...capture, commands: [{ ...command, stops: [platformStop] }] }, { stopOp: ["platform"] });
assert.deepEqual(platform.stopFault.included.map(({ kind, item }) => [kind, item]), [["stop", platformStop]],
  "platform must not match a different instruction mnemonic");
const pidScope = scopeOf(capture, { pid: [3] });
assert.deepEqual(pidScope.included.map(({ entry }) => entry.Op), [28]);
assert.ok(pidScope.excluded.notPidAttributable > 0);
assert.equal(scoped.included.length + Object.values(scoped.excluded).reduce((a, b) => a + b, 0), flatten(capture).rows.length);
console.log("ztrace-scope-test ok: schema, ZKABI2 pairing, window isolation, PID attribution and counts");
