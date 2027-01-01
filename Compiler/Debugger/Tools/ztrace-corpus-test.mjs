import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSummary } from "./ztrace-corpus.mjs";
import { commandCompleted, commandEcho, commandOutcome, currentCapture, shellPrompt } from "./ztrace-completion.mjs";

const commands = [{ name: "true", command: "/bin/true", exit: 0 }, { name: "false", command: "/bin/false", exit: 1 }];
const corpus = { schema: "zeros.ztrace.corpus/1", commands };
const options = { out: ".", requireExitCodes: true, timeoutMs: 45000, totalTimeoutMs: 210000 };
const stopped = { command: commands[0].command, error: "timeout after 45000ms", failureStage: "foreground completion" };

test("selecting the full manifest does not imply that it was collected", () => {
  const summary = buildSummary(corpus, commands, { commands: [stopped] }, { code: 1, killed: false }, options);
  assert.equal(summary.complete, false);
  assert.equal(summary.selected, 2);
  assert.equal(summary.captured, 1);
  assert.equal(summary.completed, 0);
  assert.equal(summary.timeouts, 1);
  assert.deepEqual(summary.missing, ["false"]);
  assert.equal(summary.results[0].failureStage, "foreground completion");
  assert.equal(summary.results[1].captured, false);
});

test("duplicate and unplanned records cannot fill a missing row", () => {
  const capture = { commands: [stopped, stopped, { command: "/bin/pwd" }, null] };
  const summary = buildSummary(corpus, commands, capture, { code: 1, killed: false }, options);
  assert.equal(summary.complete, false);
  assert.equal(summary.captured, 1);
  assert.deepEqual(summary.missing, ["false"]);
  assert.deepEqual(summary.duplicates, ["true"]);
  assert.equal(summary.results[0].outcome, "duplicate");
  assert.equal(summary.results[0].passed, false);
  assert.equal(summary.results[1].outcome, "missing");
  assert.equal(summary.unexpected, 2);
});

test("a fresh terminal echo and a visible prompt can follow unterminated output", () => {
  assert.equal(shellPrompt({ text: "root@zeros:/# printf hi\nhiroot@zeros:/#" }), true);
  assert.equal(shellPrompt({ text: "root@zeros:/# printf hi\nhi" }), false);
  assert.equal(shellPrompt({ text: "root@zeros:/# echo #" }), false);
  assert.equal(commandEcho({ text: "hiroot@zeros:/# echo foo" }, "echo foo"), true);
  assert.equal(commandEcho({ text: "hiroot@zeros:/# echo\nfoo", cols: 20 }, "echofoo"), true);
  assert.equal(commandEcho({ text: "hiroot@zeros:/# echo\nfoo", cols: 21 }, "echo foo"), true);
  assert.equal(commandEcho({ text: "hiroot@zeros:/# echo\nfoo", cols: 80 }, "echofoo"), false);
  assert.equal(shellPrompt({ text: "abcdefghijroot@ze\nros:/#", cols: 17 }), true);
  assert.equal(commandEcho({ text: "root@zeros:/# wrong-prefix 1234567890123456" }, "echo 1234567890123456"), false);
  assert.equal(commandEcho({ text: "root@zeros:/# echo foo\nroot@zeros:/#" }, "echo foo"), false);
});

test("only a verified shell exit is completion evidence; elapsed time and status are insufficient", () => {
  const record = { command: "printf hi", windows: { commandMs: 1 }, status: { Records: 1, Pending: 0, Dropped: 0 } };
  assert.equal(commandOutcome(record), "missing-exit");
  assert.equal(commandOutcome({ ...record, exitCode: 0 }), "unverified");
  assert.equal(commandOutcome(stopped), "timeout");
  const verified = { ...record, completion: "terminal-grid", exitCodeSource: "shell-status" };
  assert.equal(commandOutcome({ ...verified, exitCode: 1 }), "nonzero");
  assert.equal(commandOutcome({ ...verified, exitCode: 0 }), "zero");
  for (const exitCode of [-1, 256, 1.5, null, "0"]) assert.equal(commandCompleted({ ...verified, exitCode }), false);
  assert.equal(commandCompleted({ ...verified, exitCode: 0, exitCodeSource: "process-exit" }), false);
  assert.equal(currentCapture({ schema: "zeros.ztrace.capture/2", debug: true }), false);
  assert.equal(currentCapture({ schema: "zeros.ztrace.capture/2", debug: true,
    protocols: { image: "ZBIN", cpu: "ZCP3", syscall: "invalid" } }), false);
});

test("a watchdog with no capture reports every selected row as missing", () => {
  const summary = buildSummary(corpus, commands, null, { code: null, killed: true }, options, "capture missing");
  assert.equal(summary.complete, false);
  assert.equal(summary.captured, 0);
  assert.equal(summary.captureError, "capture missing");
  assert.deepEqual(summary.missing, ["true", "false"]);
});

test("two diagnostic rows do not imply two completed commands", () => {
  const capture = { commands: [stopped, { ...stopped, command: commands[1].command }] };
  const summary = buildSummary(corpus, commands, capture, { code: 1, killed: false }, options);
  assert.equal(summary.captured, 2);
  assert.deepEqual(summary.missing, []);
  assert.equal(summary.completed, 0);
  assert.equal(summary.complete, false);
});
