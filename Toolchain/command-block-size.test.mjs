import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "./fixtures/capacity-runtime.mjs";

const block = 256 * 1024;
const input = Buffer.from("x".repeat(127).concat("\n").repeat((block + 8192) / 128));
for (const [command, args, expected] of [
  ["cat", [], input],
  ["head", ["-c", String(input.length)], input],
  ["dd", [`bs=${input.length}`, "count=1"], input],
  ["wc", ["-c"], Buffer.from(`${input.length}\n`)],
  ["awk", ["{print}"], input],
]) {
  test(`${command} streams across a 256 KiB boundary`, () => {
    const result = runCommand(command, args, { stdin: input });
    assert.equal(result.exit, 0, result.stderr.toString());
    if (command === "wc") assert.equal(result.stdout.toString().trim(), expected.toString().trim());
    else assert.deepEqual(result.stdout, expected);
    const reads = result.trace.filter(({ op, fd }) => (op === 7 || op === 9) && fd === 0);
    assert.ok(reads.some(({ count }) => count >= block), `${command} never requested a full block`);
    assert.ok(reads.some(({ offset }) => offset >= block), `${command} never read past the first block`);
    if (command !== "wc") assert.ok(reads.every(({ count }) => count <= block), "256 KiB command chunk upper bound");
  });
}
