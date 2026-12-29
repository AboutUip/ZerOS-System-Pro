/**
 * E2 item 14 (L67/L68/L69/L71/L40 follow-through): the line editor grows line,
 * stash and history storage from the task heap instead of 240-byte / 32-entry
 * fixed buffers; JSON recursion is bounded and reported as malformed input.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const line = read("Compiler/ObrCompiler/lib/obr/text/line.obr");
const lineMr = read("Compiler/ObrCompiler/lib/obr/text/line.mr");
const json = read("Compiler/ObrCompiler/lib/obr/text/json.obr");
const jsonMr = read("Compiler/ObrCompiler/lib/obr/text/json.mr");
const editCheck = read("ZEROS-PRO/Resource/App/sh/edit-check.obr");
const sh = read("ZEROS-PRO/Resource/App/sh/sh.obr");
const run = read("ZEROS-PRO/Resource/App/sh/Run/run.obr");
const textTest = read("Toolchain/text-library-capacity.test.mjs");
const pathTest = read("Toolchain/path-limit-consistency.test.mjs");

for (const retired of [
  "len >= 240L", "next > 240L", "got > 240L", "count >= 32L",
  "state + 4096L", "state + 6144L", "state + 8192L", "index * 2112L",
]) {
  assert.equal(line.includes(retired), false, `line.obr retired ${retired}`);
}
for (const required of [
  "import obr.abi.core;",
  "obr::abi::alloc(bits)",
  "deRfun ensureLine(long state, long need): long",
  "deRfun ensureStash(long state, long need): long",
  "deRfun ensureHistTable(long state, long need): long",
  "deRfun lineAlloc(long bits): long",
  "deRfun lineFree(long block, long bits): void",
  "deRfun histSlot(long state, long index): long",
  "memory::move(block, ptr, cap);",
  "obr::line::lineBytes",
]) {
  assert.ok(line.includes(required), `line.obr has ${required}`);
}
assert.ok(line.includes("deRfun editInit(long state): void") && line.includes("lineStateOk(state) == 1L"));
assert.ok(line.includes("long tail = len - cur;"));
assert.ok(line.includes("ensureHistTable(state, count + 1L)"));
assert.ok(lineMr.includes("1024 位根") && !lineMr.includes("一行最多 240") && !lineMr.includes("历史 32 条"));
assert.ok(lineMr.includes("不再有 240 字节/32 条上限"));
assert.ok(sh.includes("long state = obr::proc::alloc(home, 1024L);"));
assert.ok(editCheck.includes("bytesEq(obr::line::lineBytes(state), obr::line::editLen(state), text)"));
assert.equal(editCheck.includes("state + 4096L"), false, "edit-check no longer hardcodes old line body offset");
assert.ok(editCheck.includes("while (fill < 600L)") && editCheck.includes("editLen(state) == 601L"));
assert.ok(editCheck.includes("while (round < 40L)") && editCheck.includes("editHistCount(state) == 40L"));
assert.ok(editCheck.includes("while (histFill < 300L)") && editCheck.includes("while (longRound < 400L)"));

assert.ok(json.includes("const long JsonDepthMax = 64L;"));
assert.ok(json.includes("int depth;") && json.includes("depth = 0;"));
assert.ok(json.includes("if ((long)depth >= JsonDepthMax)") && json.includes("bad = 1;"));
assert.ok(json.includes("depth = depth + 1;") && json.includes("depth = depth - 1;"));
assert.ok(jsonMr.includes("嵌套最多 64 层"));
assert.ok(run.includes("if (depth >= 4L)") && run.includes("sh: too much nesting"));
assert.ok(textTest.includes("JSON/base64/hex/counted-string/fmt dynamic growth"));
assert.ok(pathTest.includes("8192-byte path and 512-byte name ceilings"));
console.log("line-shell-budget: line/stash/history grow from task heap (no 240 B/32-entry caps); JSON recursion bounded 64 and reported bad; shell recursion bounded");
