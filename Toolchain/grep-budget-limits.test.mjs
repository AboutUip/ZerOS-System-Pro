import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "./fixtures/capacity-runtime.mjs";

test("grep consumes a pattern file with >32 patterns and >512-byte patterns and lines", () => {
  const match = "xyz".repeat(200);
  const patterns = [...Array.from({ length: 40 }, (_, i) => `unused-${i}`), match].join("\n") + "\n";
  const line = "q".repeat(700) + match + "\n";
  const result = runCommand("grep", ["-F", "-f", "/patterns"], {
    files: { "/patterns": patterns }, stdin: `miss\n${line}`,
  });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.deepEqual(result.stdout, Buffer.from(line));
});

test("grep joins a line across chunks", () => {
  const line = "q".repeat(270000) + "needle\n";
  const result = runCommand("grep", ["-F", "needle"], { stdin: line });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.ok(result.stdout.equals(Buffer.from(line)));
});

for (const [description, pattern, match] of [
  ["classes and program instructions", "^" + "[ab]".repeat(150) + "$", "a".repeat(150)],
  ["alternation and captures", "^(" + Array.from({ length: 150 }, (_, i) => `word${i}`).join("|") + ")$", "word149"],
  ["backtracking frames", "^a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*z$", "a".repeat(6000) + "z"],
]) {
  test(`grep grows ${description}`, () => {
    const result = runCommand("grep", ["-E", "-e", pattern], { stdin: `miss\n${match}\n` });
    assert.equal(result.exit, 0, result.stderr.toString());
    assert.equal(result.stdout.toString(), `${match}\n`);
    if (description === "backtracking frames") assert.ok(result.yields > 0, "long regex work yields to the scheduler");
  });
}
