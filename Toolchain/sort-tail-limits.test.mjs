/**
 * L72 guard: sort spills multi-line and single oversized lines into sorted runs
 * and merges them with every comparison option; -c/-C streams adjacent lines.
 * tail reverse-scans seekable files via lseek+readInto and keeps a dynamic tail
 * ring for pipes, with no 256 KiB/1 MiB file ceiling.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const sort = read("ZEROS-PRO/Resource/Bin/sort.obr");
const tail = read("ZEROS-PRO/Resource/Bin/tail.obr");
const proc = read("Compiler/ObrCompiler/lib/obr/proc/proc.obr");
const procMr = read("Compiler/ObrCompiler/lib/obr/proc/proc.mr");

assert.ok(!sort.includes("lineMax()"), "sort removed fixed line length ceiling");
assert.ok(!sort.includes("input line too long"), "sort accepts lines beyond old 64 KiB stage buffer");
assert.ok(!sort.includes("sort: file too large"), "sort no longer rejects files above memory run size");
assert.ok(!sort.includes("external sort supports default key only"), "external merge supports keyed/reverse/unique comparisons");
assert.ok(sort.includes("deRfun growBytes("), "sort line/run buffers grow dynamically");
assert.ok(sort.includes("lineCap") && sort.includes("long lineBuf"), "sort tracks dynamic line capacity");
assert.ok(sort.includes("if (bag.lineLen + 1L > bodyMax())"), "sort handles single oversized line runs");
assert.ok(sort.includes("appendOut(home, fd, &place, bag, bag.lineBuf, bag.lineLen)"), "oversized single line is written directly as a run");
assert.ok(sort.includes("deRfun mergePair(") && sort.includes("cmpBodies(home, bag, a.line, a.length, b.line, b.length)"), "merge uses full comparison options");
assert.ok(sort.includes("readerTake(home, RunReader* reader") || sort.includes("deRfun readerTake(long home, RunReader* reader"), "run reader line buffer grows dynamically");
assert.ok(sort.includes("deRfun checkLine(long home, Bag* bag)"), "sort -c/-C streams adjacent lines");
assert.ok(sort.includes("checkBuf") && sort.includes("checkSeen"), "stream check keeps previous line only");
assert.ok(sort.includes("obr::proc::readInto(home, fd, *offset, bag.readBuf, chunkMax())"), "sort reads through direct heap buffer");
assert.ok(sort.includes("memory::compare(baseA, baseB, shared)"), "raw line compare uses native block compare");
assert.ok(sort.includes("return 262144L;"), "sort run/IO chunk equals 256 KiB service data block");

assert.ok(!tail.includes("bodyMax"), "tail removed 1 MiB bodyMax ceiling");
assert.ok(!tail.includes("file too large"), "tail no longer emits file too large");
assert.ok(!tail.includes("1048576L"), "tail contains no 1 MiB body literal");
assert.ok(!tail.includes("read(home, fd, offset, 4096L)"), "tail no longer reads fixed 4 KiB chunks");
assert.ok(tail.includes("const long TailChunkOctets = 262144L;"), "tail streams in 256 KiB chunks");
assert.ok(tail.includes("obr::proc::stat(home)") && tail.includes("seekable = 1L"), "tail stats regular files for seekable reverse scan");
assert.ok(tail.includes("deRfun findTailStart(") && tail.includes("deRfun copyRange("), "tail reverse-scans start offset then streams forward range");
assert.ok(tail.includes("long moved = obr::proc::seek(home, fd, offset, 0L);"), "tail repositions file descriptor before explicit-offset reads");
assert.ok(tail.includes("deRfun emitTailStream(") && tail.includes("growBytes(home, ring, ringCap, ringUsed"), "tail dynamic ring stores last N bytes/lines for pipes");
assert.ok(tail.includes("deRfun streamFromStart("), "tail +N streams from beginning for files and pipes");
assert.ok(tail.includes("memory::scan(buf, count, 5L, mark)") && tail.includes("memory::scan(buf, count, 6L, target * 256L + mark)"), "tail counts/searches line delimiters with native scans");
assert.ok(proc.includes("deRfun obr::proc::seek(long home, long fd, long offset, long whence)"), "proc library exposes existing lseek syscall 13");
assert.ok(proc.includes("memory::store64(13L, home);"), "seek writes syscall 13 frame");
assert.ok(procMr.includes("deRfun seek(long home, long fd, long offset, long whence): long;"), "proc.mr declares seek");

console.log("sort-tail-limits: external spill/merge all keys, streaming -c, dynamic lines, seekable reverse-read tail and pipe tail ring");
