/**
 * L73 guard: grep no longer has fixed pattern count/text/file, line, instruction,
 * character-class, quantifier-slot, backtracking-frame or VM-step budgets.
 * Pattern arenas, class/code buffers, line/stack storage and pattern-file input
 * grow on the heap; VM execution yields cooperatively instead of aborting at
 * 4000 steps or 9000 probe iterations.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const grep = fs.readFileSync(path.join(repo, "ZEROS-PRO/Resource/Bin/grep.obr"), "utf8");

for (const retired of [
  "patMax()", "patTextMax()", "fileTextMax()", "lineMax()", "chunkMax()",
  "insMax()", "classMax()", "slotMax()", "frameMax()", "readAll(",
  "grep: pattern too long", "grep: too many patterns", "grep: pattern file too large",
  "grep: line too long", "steps > 4000L", "guard < 9000L",
]) {
  assert.equal(grep.includes(retired), false, `grep retired fixed budget: ${retired}`);
}
assert.ok(grep.includes("import obr.proc.yield;"), "grep links cooperative yield");
assert.ok(grep.includes("deRfun progressYield(): void") && grep.includes("obr::yield::once();"),
  "grep has a cooperative progress yield helper");
assert.ok(grep.includes("deRfun growBytes("), "grep has growable heap buffers");
assert.ok(grep.includes("deRfun appendDyn(") && grep.includes("deRfun appendLine("),
  "grep appends large line/pattern spans through growable buffers");

assert.ok(grep.includes("long patOffs;") && grep.includes("long patBody;") && grep.includes("long patCap;"),
  "pattern offsets/body arena are dynamic fields");
assert.ok(grep.includes("deRfun patLenAt(Box* box, long index)") && grep.includes("deRfun patTextAt(Box* box, long index)"),
  "pattern accessors use the growable arena");
assert.ok(grep.includes("deRfun addOne(Box* box, long addr, long count)") && grep.includes("growBytes(box.home, box.patBody"),
  "pattern count and body grow without 32/512 caps");
assert.ok(grep.includes("deRfun encodeDyn(") && grep.includes("deRfun putPat(Box* box, string text, long split)"),
  "pattern arguments are encoded into dynamic buffers");
assert.ok(grep.includes("deRfun loadPatFile(Box* box, long addr, long count)") && grep.includes("memory::scan(raw + index * 8L, remaining, 6L, 266L)"),
  "pattern files stream in ioOctets blocks and split lines dynamically");
assert.ok(grep.includes("obr::proc::ioOctets()"), "grep uses the unified stream block");

assert.ok(grep.includes("deRfun compileAll(Box* box)") && grep.includes("deRfun ensureProgCode(")
  && grep.includes("deRfun ensureProgScratch("), "compiler allocates code/scratch dynamically");
assert.ok(grep.includes("long codeCap;") && grep.includes("long classCap;") && grep.includes("long jumpCap;")
  && grep.includes("long scratchCap;"), "Prog tracks dynamic capacities");
assert.ok(grep.includes("deRfun takeClass(Prog* p)") && grep.includes("p.classes = grown;"),
  "character classes grow dynamically");
assert.ok(grep.includes("emit(p, opClass(), cls, 0L, 0L, 0L, 0L)"),
  "opClass instructions store a class index instead of a movable absolute address");
assert.ok(grep.includes("classes + word(code, pc, 1L) * 2048L"),
  "runtime resolves class indexes against the pattern class buffer");
assert.ok(grep.includes("long need = (p.jumpTop + 1L) * 8L;") && grep.includes("p.jumps = grown;"),
  "jump holes grow dynamically");
assert.ok(grep.includes("deRfun takeSlot(Prog* p): long") && !grep.includes("slotCount >= slotMax()"),
  "quantifier slots are unbounded by a fixed cap");
assert.ok(grep.includes("deRfun ensureFrame(Box* box, long depth)") && grep.includes("box.frameCap = nextCap / strideBytes;"),
  "backtracking stack frames grow dynamically");
assert.ok(grep.includes("ensureFrame(box, depth)") && grep.includes("ensureFrame(box, *depth)"),
  "both split and quantifier frames grow the stack");

assert.ok(grep.includes("deRfun nextLine(Box* box, long fd, long* fileOff") && grep.includes("box.lineBuf = grown;"),
  "line reader grows box.lineBuf dynamically");
assert.ok(grep.includes("memory::scan(box.stage + *cursor * 8L, avail, 6L, box.delim + 256L)"),
  "line reader finds delimiters with native scan mode 6");
assert.ok(grep.includes("deRfun scan(Box* box, long fd, long isIn, long name, long nameLen, long* any, long* place)"),
  "scan owns the dynamic line buffer rather than a fixed line block");
assert.ok(grep.includes("long stageBlock = 0L;") && grep.includes("grab(home, obr::proc::ioOctets() * 8L, &stageBlock)"),
  "main allocates only the ioOctets stage block");

assert.ok(grep.includes("copyWords(caps, trial, 18L);") && grep.includes("box.work = box.work + 1L;")
  && grep.includes("progressYield();"), "VM replay/probe/run count work and yield cooperatively");
assert.equal((grep.match(/box\.work = box\.work \+ 1L;/g) ?? []).length >= 3, true,
  "work counters exist in replay, probe and run");
assert.ok(grep.includes("if (box.oom == 0L)") && grep.includes("grep: out of memory"),
  "allocation failures report out of memory without a fixed complexity budget");

console.log("grep-budget-limits: dynamic pattern/line/compile/stack arenas, streaming pattern files, cooperative yield; fixed grep budgets retired");
