import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runCommand } from "./fixtures/capacity-runtime.mjs";
import { repo } from "./zcp3-migration-fixture.mjs";

const block = 262144;
const bin = path.join(repo, "ZerOS-PRO/Resource/Bin");
test("Bin and helper sources do not reintroduce a fixed 4 KiB stream request", () => {
  const call = /\bobr::(?:stream|abi)::(?:read|write|readInto|writeFrom)\([^;\n]*\b4096L\s*\)/;
  const files = fs.readdirSync(bin, { recursive: true }).filter((file) => /\.(?:mr|obr)$/u.test(file));
  assert.ok(files.length > 200);
  for (const file of files) {
    const text = fs.readFileSync(path.join(bin, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
    assert.ok(!call.test(text), `${file}: direct 4096-byte request`);
  }
});

test("iconv preserves a UTF-8 scalar across the shared block and retries short output", () => {
  const input = Buffer.concat([Buffer.alloc(block - 1, 97), Buffer.from("中\n")]);
  const result = runCommand("iconv", ["-f", "UTF-8", "-t", "UTF-8"], { stdin: input, shortWrite: 77313 });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.ok(result.stdout.equals(input));
  assert.ok(result.trace.some(({ op, count }) => op === 7 && count === block));
  assert.ok(result.trace.some(({ op, offset }) => op === 7 && offset >= block));
});

test("tr processes a full shared block plus a final partial block", () => {
  const input = Buffer.alloc(block + 17, 97);
  const result = runCommand("tr", ["a", "b"], { stdin: input, shortWrite: 65537 });
  assert.equal(result.exit, 0, result.stderr.toString());
  assert.ok(result.stdout.equals(Buffer.alloc(input.length, 98)));
  assert.ok(result.trace.some(({ op, count }) => op === 7 && count === block));
});

test("lp reads at most the 64 KiB body policy plus a one-byte overflow probe", () => {
  const limit = 65536;
  for (const extra of [0, 1]) {
    const result = runCommand("lp", [], { stdin: Buffer.alloc(limit + extra, 97), shortRead: 40001 });
    const reads = result.trace.filter(({ op, fd }) => op === 7 && fd === 0);
    assert.deepEqual(reads.map(({ offset, count }) => [offset, count]), [[0, limit], [40001, limit - 40001], [limit, 1]]);
    assert.equal(result.exit, extra);
    if (extra === 1) assert.ok(result.stderr.length > 0);
  }
});

for (const [program, diagnostic] of [["lex", /input is too large/], ["yacc", /input too large/]]) {
  test(`${program} rejects a grammar one byte past its 64 KiB limit`, () => {
    const result = runCommand(program, ["/grammar"], { files: { "/grammar": Buffer.alloc(65537, 97) } });
    assert.equal(result.exit, 1);
    assert.match(result.stderr.toString(), diagnostic);
    assert.deepEqual(result.trace.filter(({ op, fd }) => (op === 7 || op === 9) && fd > 2)
      .map(({ offset, count }) => [offset, count]), [[0, 65536], [65536, 1]]);
  });
}

test("tput detects data beyond its 8192-byte input limit", () => {
  const exact = "cols\n".padEnd(8192, "\n");
  for (const input of [exact, exact + "x"]) {
    const result = runCommand("tput", ["-T", "zeros", "-S"], { stdin: input });
    assert.equal(result.stdout.toString(), input === exact ? "80\n" : "", "overflow is not interpreted as a partial command list");
    const reads = result.trace.filter(({ op, fd }) => op === 7 && fd === 0);
    assert.deepEqual(reads.map(({ offset, count }) => [offset, count]), [[0, 8192], [8192, 1]]);
  }
});

// When these readers are given larger transport blocks, they still have
// product-specific limits. Commands below still need an end-to-end fixture.
test("bounded command readers keep their public input ceilings", () => {
  for (const [name, limit] of [["crontab", 65536], ["delta", 65536], ["mailx", 16384]]) {
    const text = fs.readFileSync(path.join(bin, `${name}.obr`), "utf8");
    assert.match(text, new RegExp(`\\b${limit}L\\b`), `${name} capacity`);
  }
});
// cat/head/dd/wc/awk: command-block-size. cp/tee/file: command-stream-types.
// tail and sort: sort-tail-limits. make/xargs: l75-command-limits.
// print and large-span preservation: library-buffer-limits.
