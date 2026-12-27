/**
 * L70 guard: library buffers share the 256 KiB data-window口径 instead of a
 * separate 4 KiB line cache, fd read/write no longer reject at 256 KiB, and
 * term.out writes directly from heap scratch without the old window copy cap.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const io = read("Compiler/ObrCompiler/lib/obr/sys/io.obr");
const ioMr = read("Compiler/ObrCompiler/lib/obr/sys/io.mr");
const print = read("Compiler/ObrCompiler/lib/obr/sys/print.obr");
const printMr = read("Compiler/ObrCompiler/lib/obr/sys/print.mr");
const term = read("Compiler/ObrCompiler/lib/obr/term/out.obr");

assert.ok(!io.includes("512L + 4096L * 8L"), "line reader cache no longer fixed at 4 KiB");
assert.ok(io.includes("const long LineCacheOctets = 262144L;"), "line cache matches 256 KiB data window");
assert.ok(io.includes("span[byte](state + 512L, LineCacheOctets)"), "readLine uses the unified line cache size");
assert.ok(!io.includes("buf.count > 262144L"), "io read/write no longer reject >256 KiB spans");
assert.ok(io.includes("obr::proc::readInto") && io.includes("obr::proc::writeFrom"), "io uses direct user-memory service 78/79");
assert.ok(io.includes("const long IoChunkOctets = 4194304L;"), "direct chunks follow service 78/79 limit and loop");
assert.ok(io.includes("while (start < chars)"), "writeText streams arbitrarily long strings in chunks");
assert.ok(!ioMr.includes("4096"), "io.mr documents unified buffer instead of 4 KiB");
assert.ok(ioMr.includes("262144"), "io.mr documents 262144 window/line cache");

assert.ok(print.includes("return 262144L;"), "print buffer uses the 256 KiB口径");
assert.ok(!print.includes("满 4096"), "print comments no longer claim 4 KiB flush");
assert.ok(!printMr.includes("最多 4096"), "print.mr no longer documents 4 KiB cap");
assert.ok(printMr.includes("262144"), "print.mr documents the unified buffer");

assert.ok(!term.includes("TermOutWindowOctets"), "term.out no longer has a 256 KiB window cap constant");
assert.ok(!term.includes("const long TermOutWindowOctets"), "term.out no longer chunks through 262144 window");
assert.ok(!term.includes("memory::move"), "term.out no longer copies scratch into window via memory::move");
assert.ok(term.includes("TermOutDirectOctets = 4194304L"), "term.out uses direct service 79 chunks");
assert.ok(term.includes("obr::proc::writeFrom"), "term.out writes directly from scratch");
assert.ok(term.includes("while (sent < count)"), "term.out loops arbitrary lengths");

console.log("library-buffer-limits: io/print/term unified 256 KiB window, dynamic line cache, direct >256 KiB streaming");
