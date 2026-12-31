/**
 * L75 guard: paste/xargs/ps/make own dynamic file/argument/column/rule storage.
 * paste opens as many parallel columns as files, xargs grows words and batch
 * headers (keeping only the platform argv ABI window), ps grows selections,
 * columns, rows and task snapshots, and make keeps macros/rules/files/text in
 * guest heap arenas with streaming makefile reads instead of fixed caps or
 * compiler string-heap growth.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const paste = read("ZerOS-PRO/Resource/Bin/paste.obr");
assert.equal(paste.includes("fileCap"), false, "paste removed the 5-file parallel cap");
assert.equal(paste.includes("too many files"), false, "paste no longer rejects >5 files");
assert.equal(paste.includes("deRfun pick("), false, "paste removed the fixed six-column pick helper");
assert.ok(paste.includes("list[Col] columns = new list[Col]();") && paste.includes("columns.push(col);"),
  "paste parallel columns grow dynamically in a list");
assert.ok(paste.includes("deRfun growBytes(") && paste.includes("long lineCap;") && paste.includes("long carryCap;"),
  "paste line/carry buffers grow on demand");

const xargs = read("ZerOS-PRO/Resource/Bin/xargs.obr");
assert.equal(xargs.includes("4224L"), false, "xargs removed the fixed 64-entry batch layout");
assert.equal(xargs.includes("69760"), false, "xargs removed the fixed batch block size comment");
assert.equal(xargs.includes("count >= 64L"), false, "xargs removed the 64-argument batch cap");
assert.equal(xargs.includes("needNumber(value, 1L, 8192L"), false, "xargs -s accepts positive longs above 8192");
assert.ok(xargs.includes("argEntryMax()") && xargs.includes("argByteMax()") && xargs.includes("envByteMax()"),
  "xargs keeps the platform argv/env window as named ABI constants");
assert.ok(xargs.includes("return 128L;") && xargs.includes("return 8192L;") && xargs.includes("return 16384L;"),
  "xargs platform constants remain 128 entries / 8192 arg bytes / 16384 env bytes");
assert.ok(xargs.includes("deRfun ensureBatchLens(") && xargs.includes("deRfun ensureBatchBytes(")
  && xargs.includes("deRfun growBytes("), "xargs batch headers and bytes grow by capacity");
assert.ok(xargs.includes("long lex = 0L;") && xargs.includes("long lexCap = 0L;")
  && xargs.includes("deRfun pushByte("), "xargs grows the lexeme buffer dynamically");
assert.ok(xargs.includes("needNumber(value, 1L, maxLong(), &number)"),
  "xargs -s parses any positive signed 64-bit value and clamps to the ABI window");

const ps = read("ZerOS-PRO/Resource/Bin/ps.obr");
for (const old of ["sessionBox", "deRfun lineAt(", "if (count >= 16L)", "if (n >= 16L)", "240L"]) {
  assert.equal(ps.includes(old), false, `ps removed old fixed display/selection cap: ${old}`);
}
const view = read("ZerOS-PRO/Resource/Procps/procview.obr");
assert.ok(ps.includes("p.selectors.push(") && ps.includes("p.keys.push(") && ps.includes("p.widths.push("),
  "ps selections and format columns use growing lists");
assert.ok(view.includes("deRfun pvRoom(") && view.includes("room = room * 2L") && view.includes("v.used + extra"),
  "output rows grow to fit the actual columns and headers");
assert.ok(ps.includes("pvTake(v,") && view.includes("pvReserve(v, v.rows, bytes)") && view.includes("v.capacity * 2L"),
  "ps snapshots grow by row count and by payload size");
assert.ok(view.includes("step < v.rows - at") && ps.includes("pvWord(row, 13L)"),
  "tree walks are bounded and session IDs come from the kernel");

const make = read("ZerOS-PRO/Resource/Bin/make.obr");
for (const old of [
  "list[string]", "map[string", "array[string] macroName", "box.macros >= 128L",
  "box.rules >= 64L", "box.fileCount >= 8L", "box.dirCount >= 8L", "box.assignCount >= 64L",
  "box.goalCount < 16L", "length(target) > 128", "length(prereq) > 256",
  "length(have) + length(line) + 1 > 1024", "length(out) > 8192",
  "offset < 1048576L", "length(line) + segLen > 8000", "depth > 16L",
]) {
  assert.equal(make.includes(old), false, `make removed fixed/compiler-heap storage: ${old}`);
}
assert.ok(make.includes("deRfun growBytes(") && make.includes("deRfun growLongs("),
  "make grows heap arenas and offset tables by capacity");
assert.ok(make.includes("deRfun arenaEnsure(") && make.includes("deRfun arenaAppendPacked(")
  && make.includes("deRfun arenaAppendString("), "make stores text in a guest heap arena");
assert.ok(make.includes("deRfun lineEnsure(") && make.includes("deRfun exEnsure(")
  && make.includes("deRfun bufAppend("), "make line/expansion/newer buffers grow dynamically");
assert.ok(make.includes("tOff = new array[long](6);") && make.includes("tablePushSpan(")
  && make.includes("tablePushCopy("), "make file/dir/goal/assignment/built/include tables grow dynamically");
assert.ok(make.includes("obr::proc::readInto(home, fd, bodyLen, body + bodyLen * 8L, ask)")
  && make.includes("obr::proc::ioOctets()"), "make reads makefiles into dynamic heap buffers with ioOctets");
assert.ok(make.includes("memory::scan(addr, count, 6L, 266L)"),
  "make scans newlines with memory::scan mode 6");
assert.ok(make.includes("while (active < box.tCount[5])")
  && make.includes("make: include nesting too deep"), "make detects include cycles via path stack, not fixed depth");
assert.ok(make.includes("if (box.optN == 1L)") && make.includes("long show = 0L;"),
  "make -n prints commands while still skipping execution");
assert.ok(make.includes("exStackHas(box, macro)") && make.includes("exStackPush("),
  "make macro expansion detects cycles with an activation stack");

console.log("l75-command-limits: paste/xargs/ps/make use dynamic heap storage, platform ABI constants and cycle detection without fixed caps");
