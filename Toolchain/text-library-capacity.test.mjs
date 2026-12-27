/**
 * L71 regression: text libraries grow dynamically; small sample caps in JSON,
 * base64/hex, counted-string put and fmt are removed.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const json = read("Compiler/ObrCompiler/lib/obr/text/json.obr");
const jsonHeader = read("Compiler/ObrCompiler/lib/obr/text/json.mr");
const base = read("Compiler/ObrCompiler/lib/obr/text/base.obr");
const baseHeader = read("Compiler/ObrCompiler/lib/obr/text/base.mr");
const text = read("Compiler/ObrCompiler/lib/obr/text/text.obr");
const textHeader = read("Compiler/ObrCompiler/lib/obr/text/text.mr");
const fmt = read("Compiler/ObrCompiler/lib/obr/text/fmt.obr");
const fmtHeader = read("Compiler/ObrCompiler/lib/obr/text/fmt.mr");

assert.ok(!json.includes("jsonSpan(input) > 512"), "JSON input no longer capped at 512");
assert.ok(!json.includes("jsonRows(kinds) >= 64L"), "JSON nodes no longer capped at 64");
assert.ok(!jsonHeader.includes("源文本最长 512"), "JSON header documents dynamic input");
assert.ok(!base.includes("count > 128"), "hex input no longer capped at 128");
assert.ok(!base.includes("count > 192"), "b64 input no longer capped at 192");
assert.ok(!base.includes("count > 256 || count % 4"), "unb64 input no longer capped at 256");
assert.ok(!baseHeader.includes("最长 128"), "base header documents dynamic lengths");
assert.ok(!text.includes("count > 8192L"), "counted string put no longer capped at 8192");
assert.ok(!textHeader.includes("整段最长 8192"), "text header documents dynamic counted strings");
assert.ok(!fmt.includes("width > 256L"), "fmt width no longer capped at 256");
assert.ok(!fmt.includes("count > 256L"), "fmt spec no longer capped at 256");
assert.ok(!fmt.includes("at >= 1024L"), "fmt output no longer fixed at 1024");
assert.ok(fmt.includes("long nextCap = oldCap * 2L;"), "fmt output grows by doubling");
assert.ok(fmt.includes("array[long] out = new array[long](64L);"), "fmt starts with a small growable array");
assert.ok(!fmtHeader.includes("0..256"), "fmt header documents dynamic widths");

console.log("text-library-capacity: JSON/base64/hex/counted-string/fmt dynamic growth; old 512/64/128/192/256/8192/1024 caps removed");
