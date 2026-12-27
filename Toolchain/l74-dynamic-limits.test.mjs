/**
 * L74 guard: cut/uniq/paste/tsort/pr/diff own their line and total-size
 * growth instead of fixed 8 KiB lines, 512-row/word/edge limits, 256 KiB
 * bodies, or fixed stdin caps. Each tool uses heap-backed growable buffers;
 * paste keeps only its unrelated descriptor-backed file count cap for L75.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const cut = read("ZEROS-PRO/Resource/Bin/cut.obr");
assert.ok(!cut.includes("lineMax()"), "cut removed fixed 8192-byte line ceiling");
assert.ok(!cut.includes("readMax()") && !cut.includes("posMax()") && !cut.includes("blockBits()"),
  "cut retired fixed read/position/block layout");
assert.ok(!cut.includes("cut: line too long"), "cut no longer rejects long lines");
assert.ok(cut.includes("list[long] ranges") && cut.includes("ranges.push("), "cut selection ranges grow as a heap list");
assert.ok(cut.includes("deRfun growBytes(") && cut.includes("lineCap") && cut.includes("outCap"),
  "cut line and output buffers grow dynamically");
assert.ok(cut.includes("obr::print::out(home, addr, count)"), "cut streams output through print::out");

const uniq = read("ZEROS-PRO/Resource/Bin/uniq.obr");
assert.ok(!uniq.includes("lineMax()") && !uniq.includes("chunkMax()"), "uniq removed fixed line/chunk constants");
assert.ok(!uniq.includes("uniq: line too long"), "uniq accepts long lines");
assert.ok(uniq.includes("deRfun growBytes(") && uniq.includes("prevCap") && uniq.includes("curCap"),
  "uniq previous/current line buffers grow by capacity");
assert.ok(uniq.includes("obr::proc::ioOctets()") && uniq.includes("obr::proc::read(home, fd, *fileOff, block)"),
  "uniq stages input in dynamic I/O chunks");
assert.ok(uniq.includes("defer releaseBlock(home, prev, prevCap)"), "uniq releases grown line buffers");

const paste = read("ZEROS-PRO/Resource/Bin/paste.obr");
assert.ok(!paste.includes("lineMax()") && !paste.includes("chunkMax()") && !paste.includes("delimMax()"),
  "paste removed fixed line/chunk/delimiter constants");
assert.ok(!paste.includes("paste: line too long"), "paste accepts long lines");
assert.ok(paste.includes("long lineCap;") && paste.includes("long carryCap;"), "paste tracks dynamic line/carry capacities");
assert.ok(paste.includes("deRfun growBytes(") && paste.includes("compileDelim(long home, long* basePtr, long* capPtr"),
  "paste line, carry and delimiter list grow on demand");
assert.ok(paste.includes("obr::proc::ioOctets()"), "paste reads variable-size I/O blocks");
assert.ok(!paste.includes("fileCap") && !paste.includes("too many files"),
  "L75 removed paste's descriptor-backed 5-file parallel cap");
assert.ok(paste.includes("list[Col]") && paste.includes("columns.push("),
  "paste parallel columns grow dynamically by file count");

const tsort = read("ZEROS-PRO/Resource/Bin/tsort.obr");
assert.ok(!tsort.includes("input too large"), "tsort removed 512-word/edge and 256 KiB body errors");
assert.ok(!tsort.includes("line too long"), "tsort removed 512-byte line ceiling");
assert.ok(!tsort.includes("262144L") && !tsort.includes("512L"), "tsort has no old 512/262144 size literals");
assert.ok(tsort.includes("long wordOffs;") && tsort.includes("long arena;") && tsort.includes("long arenaCap;"),
  "tsort owns a growable word arena instead of per-word fixed/allocated blocks");
assert.ok(tsort.includes("deRfun growLongs(") && tsort.includes("deRfun growBytes("),
  "tsort word/edge/indegree arrays grow dynamically");
assert.ok(tsort.includes("long head;") && tsort.includes("long tail;") && tsort.includes("long edgeNext;"),
  "tsort builds dynamic adjacency lists instead of scanning a fixed edge table");
assert.ok(tsort.includes("deRfun ensureBuckets(") && tsort.includes("deRfun internWord("),
  "tsort interns words in a growable hash table");
assert.ok(tsort.includes("obr::proc::ioOctets()") && tsort.includes("deRfun feedBytes("),
  "tsort parses raw octet streams in dynamic I/O blocks");
assert.ok(!tsort.includes("obr::proc::alloc(t.home, t.bufLen * 8L)"),
  "tsort no longer allocates one heap syscall per word");
assert.ok(tsort.includes("if (t.bufLen <= 1024L)") && tsort.includes("if (len <= 1024L)"),
  "tsort copies short word/output spans in-process to avoid per-word host moves");

const pr = read("ZEROS-PRO/Resource/Bin/pr.obr");
assert.ok(!pr.includes("lineMax()") && !pr.includes("rowMax()"), "pr removed fixed 1024-byte line / 512-row ceilings");
assert.ok(!pr.includes("pr: line too long") && !pr.includes("pr: input too large"),
  "pr no longer rejects long lines or many rows");
assert.ok(pr.includes("deRfun colStride(): long {\n  return 384L;\n}"), "pr column record carries capacity fields");
assert.ok(pr.includes("long bodyCap;") && pr.includes("long lineCap;"), "pr tracks growable body and row capacities");
assert.ok(pr.includes("deRfun growBytes(") && pr.includes("deRfun addRow("),
  "pr body and row table grow on demand");
assert.ok(pr.includes("obr::proc::ioOctets()"), "pr reads variable-size I/O blocks");
const flushBuf = pr.slice(pr.indexOf("deRfun flushBuf("), pr.indexOf("deRfun putSpaces("));
assert.ok(!flushBuf.includes("obr::print::flush"), "pr relies on print buffering instead of flushing every line");

const diff = read("ZEROS-PRO/Resource/Bin/diff.obr");
assert.ok(!diff.includes("lineMax()") && !diff.includes("rowMax()") && !diff.includes("chunkMax()") && !diff.includes("bodyMax()"),
  "diff removed fixed line/row/chunk/body constants");
assert.ok(!diff.includes("diff: line too long") && !diff.includes("diff: too many lines")
  && !diff.includes("diff: standard input too large"), "diff no longer rejects large lines/rows/stdin");
assert.ok(diff.includes("deRfun growBytes(") && diff.includes("long bodyCap;") && diff.includes("long startsCap;"),
  "diff body and line-start table grow dynamically");
assert.ok(diff.includes("long mapCap;") && diff.includes("long bufACap;") && diff.includes("long bufBCap;"),
  "diff map and comparison buffers grow dynamically");
assert.ok(diff.includes("obr::proc::ioOctets()") && diff.includes("memory::scan(ln.body, off, 0L, 0L)"),
  "diff reads variable-size chunks and builds its own line table");
assert.ok(diff.includes("if (aLen <= 1024L)") && diff.includes("if (len <= 1024L)"),
  "diff compares/copies short lines in-process instead of host-roundtripping each line");

console.log("l74-dynamic-limits: cut/uniq/paste/tsort/pr/diff grow lines, rows, bodies and selections without fixed caps");
