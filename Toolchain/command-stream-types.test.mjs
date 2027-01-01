import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand } from "./fixtures/capacity-runtime.mjs";

const block = 256 * 1024;
const prefix = Buffer.alloc(block - 1, 97);
const split = Buffer.concat([prefix, Buffer.from("中\n")]);
const lateBad = Buffer.concat([Buffer.alloc(4 * 1024 * 1024 + 1, 97), Buffer.from([255])]);
for (const [name, input, expected] of [["split UTF-8", split, "UTF-8 text"], ["late invalid UTF-8", lateBad, "data"]]) {
  for (const regular of [false, true]) {
    test(`file classifies ${name} on ${regular ? "a regular file" : "a pipe"}`, () => {
      const args = regular ? ["-b", "/input"] : ["-b"];
      const result = runCommand("file", args, regular ? { files: { "/input": input } } : { stdin: input });
      assert.equal(result.exit, 0, result.stderr.toString());
      assert.equal(result.stdout.toString().trim(), expected);
      assert.ok(result.trace.some(({ op, offset }) => (op === 7 || op === 9) && offset >= block));
    });
  }
}

const binary = Buffer.alloc(block + 19);
for (let i = 0; i < binary.length; i++) binary[i] = i % 256;
for (const [name, args, disk, standardOut] of [
  ["cp", ["/input", "/output"], true, false],
  ["tee", ["/output", "/second"], false, true],
]) {
  test(`${name} copies binary bytes across chunk boundaries and retries short writes`, () => {
    const result = runCommand(name, args, { files: disk ? { "/input": binary } : {}, stdin: disk ? "" : binary,
      shortWrite: 49153 });
    assert.equal(result.exit, 0, result.stderr.toString());
    assert.deepEqual(result.files.get("/output"), binary);
    if (standardOut) {
      assert.deepEqual(result.stdout, binary);
      assert.deepEqual(result.files.get("/second"), binary);
    }
    assert.ok(result.trace.some(({ op, count }) => (op === 8 || op === 10) && count > 49153));
  });
}
// cat and dd request-size/read-through coverage lives in command-block-size;
// cat's short-write, buffered flush and error paths live in home-free-runtime.
