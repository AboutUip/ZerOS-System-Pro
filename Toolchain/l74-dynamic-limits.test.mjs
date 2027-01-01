import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "./fixtures/capacity-runtime.mjs";

for (const [label, repeats, positions] of [["a line beyond 8192 bytes", 1500, [1, 8192, 8193, 14999]],
  ["300 disjoint ranges", 61, Array.from({ length: 300 }, (_, i) => i * 2 + 1)]]) {
  test(`cut handles ${label}`, () => {
    const line = "abcdefghij".repeat(repeats);
    const result = runCommand("cut", ["-b", positions.join(",")], { stdin: `${line}\n` });
    assert.equal(result.exit, 0, result.stderr.toString());
    assert.equal(result.stdout.toString(), positions.map((position) => line[position - 1]).join("") + "\n");
  });
}
test("uniq compares complete long lines and releases heap storage", () => {
  const stem = "q".repeat(270000);
  const result = runCommand("uniq", [], { stdin: `${stem}a\n${stem}a\n${stem}b\n` });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.deepEqual(result.stdout, Buffer.from(`${stem}a\n${stem}b\n`));
  assert.ok(result.trace.filter(({ op }) => op === 19).length >= 2);
});
test("paste grows parallel columns, line/carry storage and delimiter lists", () => {
  const columns = Array.from({ length: 21 }, (_, i) => String(i).repeat(6000));
  const names = columns.map((_, i) => `/col${i}`);
  const files = Object.fromEntries(names.map((name, i) => [name, `${columns[i]}\nend${i}\n`]));
  const separators = "abcdefghijklmnopqrst".repeat(30);
  const interleave = (items) => items.map((text, i) => (i === 0 ? "" : separators[i - 1]) + text).join("") + "\n";
  const result = runCommand("paste", ["-d", separators, ...names], { files });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.ok(result.stdout.equals(Buffer.from(interleave(columns) + interleave(names.map((_, i) => `end${i}`)))),
    `paste output did not match both full rows (${result.stdout.length} bytes)`);
});
test("tsort accepts >512 words/edges, >512-byte words and input beyond 256 KiB", () => {
  const nodes = Array.from({ length: 530 }, (_, i) => `${i}-`.padEnd(540, "n"));
  const edges = nodes.slice(1).map((text, i) => `${nodes[i]} ${text}\n`).join("");
  const result = runCommand("tsort", [], { stdin: edges });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.equal(result.stdout.toString(), nodes.join("\n") + "\n");
});
test("pr renders >512 rows with lines beyond 1024 bytes", () => {
  const lines = Array.from({ length: 520 }, (_, i) => `${i}:`.padEnd(i === 518 ? 1100 : 12, "p"));
  const input = lines.join("\n") + "\n";
  const result = runCommand("pr", ["-t", "-w", "1200", "-l", "540"], { stdin: input });
  assert.equal(result.exit, 0, result.stderr.toString());
  const rendered = result.stdout.toString().trimEnd().split("\n").map((line) => line.trimEnd());
  assert.deepEqual(rendered, lines);
  assert.ok(result.trace.filter(({ op, fd }) => op === 8 && fd === 1).length < lines.length,
    "printing aggregates output instead of flushing every line");
});
test("diff traverses large bodies, rows and long records", () => {
  const lines = Array.from({ length: 540 }, (_, i) => `${i}:`.padEnd(1100, "d"));
  const original = lines.join("\n") + "\n";
  lines[520] = "replacement".padEnd(1300, "e");
  const modified = lines.join("\n") + "\n";
  const result = runCommand("diff", ["/first", "/second"], {
    files: { "/first": original, "/second": modified }, stdoutLimit: 16384,
  });
  assert.equal(result.exit, 1, result.stderr.toString());
  assert.match(result.stdout.toString(), /^521c521\n/m);
  assert.ok(result.stdout.includes(lines[520]));
});
