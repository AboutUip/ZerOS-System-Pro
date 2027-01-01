import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "./fixtures/capacity-runtime.mjs";

const longA = "a ".padEnd(270001, "x");
const longB = "b ".padEnd(280001, "y");
const unordered = `${longA}\n${longB}\n${longA}\n`;
const ordered = `${longB}\n${longA}\n`;
test("external sort merges oversized runs using key, reverse and unique options", () => {
  const result = runCommand("sort", ["-k", "1,1", "-r", "-u"], { stdin: unordered });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.deepEqual(result.stdout, Buffer.from(ordered));
  assert.ok(result.trace.some(({ op, fd }) => (op === 8 || op === 10) && fd > 2), "oversized records spill to a run");
});
for (const flag of ["-c", "-C"]) {
  test(`sort ${flag} checks oversized adjacent lines and rejects the wrong order`, () => {
    const args = [flag, "-k", "1,1", "-r"];
    const correct = runCommand("sort", args, { stdin: ordered });
    assert.equal(correct.exit, 0, correct.stderr.toString());
    const wrong = runCommand("sort", args, { stdin: unordered });
    assert.equal(wrong.exit, 1);
    assert.equal(wrong.stdout.length, 0);
    assert.equal(wrong.stderr.length > 0, flag === "-c");
  });
}
const retained = "z".repeat(1024 * 1024 + 17);
const input = `first\n${retained}\nlast\n`;
for (const regular of [false, true]) {
  test(`tail preserves >1 MiB line data on ${regular ? "a seekable file" : "a pipe"}`, () => {
    for (const [mode, expected] of [["2", `${retained}\nlast\n`], ["+2", `${retained}\nlast\n`]]) {
      const result = runCommand("tail", ["-n", mode, ...(regular ? ["/input"] : [])],
        regular ? { files: { "/input": input } } : { stdin: input });
      assert.equal(result.exit, 0, result.stderr.toString());
      assert.deepEqual(result.stdout, Buffer.from(expected));
      assert.ok(result.trace.some(({ op, count }) => (op === 7 || op === 9) && count === 262144));
    }
    const bytes = runCommand("tail", ["-c", String(retained.length), ...(regular ? ["/input"] : [])],
      regular ? { files: { "/input": input } } : { stdin: input });
    assert.equal(bytes.exit, 0, bytes.stderr.toString());
    assert.deepEqual(bytes.stdout, Buffer.from(input.slice(-retained.length)));
  });
}
