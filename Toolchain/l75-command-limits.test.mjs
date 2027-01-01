import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand, words } from "./fixtures/capacity-runtime.mjs";

function fields(buffer) {
  const output = [];
  for (let offset = 0; offset < buffer.length;) {
    const count = Number(buffer.readBigUInt64LE(offset));
    offset += 8;
    assert.ok(count <= buffer.length - offset);
    output.push(buffer.subarray(offset, offset + count));
    offset += count;
  }
  return output;
}

test("xargs accepts -s above 8192, batches above 64 entries, and respects ZKABI2 limits", () => {
  const expected = Array.from({ length: 170 }, (_, i) => `token${i}`);
  const batches = [];
  const result = runCommand("xargs", ["-s", "65536", "/bin/echo"], {
    stdin: expected.join(" ") + "\n", files: { "/bin/echo": "fixture executable" },
    service({ op, input, arg }) {
      if (op === 2) {
        const [path, argv, env, inherit] = fields(input[0]);
        assert.equal(path.toString(), "/bin/echo");
        assert.ok(argv.length <= 8192);
        assert.ok(env.length <= 16384);
        assert.equal(inherit.length, 48);
        const batch = fields(argv).map((value) => value.toString());
        assert.equal(batch[0], "/bin/echo");
        assert.ok(batch.length <= 128);
        batches.push(batch.slice(1));
        return { reply: [words(80 + batches.length)] };
      }
      if (op === 3) {
        assert.equal(arg(0), 80 + batches.length);
        return { reply: [words(0)] };
      }
      return undefined;
    },
  });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.ok(batches.some((batch) => batch.length > 64));
  assert.deepEqual(batches.flat(), expected);
});

test("xargs rejects one word larger than the ABI byte budget before spawning", () => {
  const result = runCommand("xargs", ["-s", "65536", "/bin/echo"], {
    stdin: "a".repeat(8193) + "\n", files: { "/bin/echo": "fixture executable" },
  });
  assert.notEqual(result.exit, 0);
  assert.equal(result.trace.some(({ op }) => op === 2), false);
  assert.ok(result.stderr.length > 0);
});

test("ps grows snapshots past 16 tasks and renders over 16 columns and 240 bytes", () => {
  const pids = Array.from({ length: 40 }, (_, i) => 7 + i);
  const records = (start, end) => pids.slice(start, end).map((pid) => {
    const name = Buffer.from(`process-${pid}`);
    return Buffer.concat([words(pid, 1, 0, pid, 1, 2, name.length), name]);
  });
  const header = "PIDHEADER0123456789";
  const result = runCommand("ps", ["-e", "-ww", "-o", Array(20).fill(`pid=${header}`).join(",")], { service({ op, arg }) {
    if (op === 52) {
      const second = arg(0) !== 0;
      assert.equal(arg(0), second ? 51 : 0);
      return { reply: [Buffer.concat([words(second ? 0 : 51, second ? 1 : 0), ...records(second ? 20 : 0, second ? 40 : 20)])] };
    }
    if (op === 70) return { reply: [words(0, 0, 0, 0)] };
    if (op === 46 || op === 72 || op === 89) return { status: 10 };
    return undefined;
  } });
  assert.equal(result.exit, 0, result.stderr.toString());
  const [head, ...rows] = result.stdout.toString().trimEnd().split("\n");
  assert.equal(head.trim().split(/\s+/).length, 20);
  assert.ok(head.length > 240);
  assert.deepEqual(rows.map((row) => Number(row.trim().split(/\s+/)[0])), pids);
});

test("make reads beyond 1 MiB and uses >128 macros and >64 rules in dry-run", () => {
  const pad = "#" + "p".repeat((1 << 20) + 17) + "\n";
  const macros = Array.from({ length: 140 }, (_, i) => `M${i} = val${i}\n`).join("");
  const rules = Array.from({ length: 70 }, (_, i) => `goal${i}:\n\techo $(M${i + 70})\n`).join("");
  const result = runCommand("make", ["-n", "-f", "/Makefile", "goal69"], {
    files: { "/Makefile": pad + macros + rules }, steps: 360_000_000,
  });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.match(result.stdout.toString(), /echo val139/);
  assert.ok(result.trace.some(({ op, offset }) => (op === 7 || op === 9) && offset >= (1 << 20)));
  assert.equal(result.trace.some(({ op }) => op === 2 || op === 39), false);
});

test("make rejects a recursive include and recursive macro expansion", () => {
  for (const text of ["include /Makefile\nall:\n\techo no\n", "A=$(B)\nB=$(A)\nall:\n\techo $(A)\n"]) {
    const result = runCommand("make", ["-n", "-f", "/Makefile", "all"], { files: { "/Makefile": text } });
    assert.notEqual(result.exit, 0);
    assert.ok(result.stderr.length > 0);
    assert.equal(result.trace.some(({ op }) => op === 2 || op === 39), false);
  }
});
// Parallel paste column/line/carry growth is covered by l74-dynamic-limits.
// The actual kernel env count and byte rejection is covered by l67-l68-argv-budget.
