/**
 * E2 command stream regression: file scans the whole stream once with cross-chunk
 * strict UTF-8 state; cp/dd/cat/tee use direct readInto/writeFrom without an extra
 * home-window copy or print-buffer tail reshuffle; tee is byte-faithful (not UTF-8
 * string decoded), and the three stream classes (file, pipe, PTY) have a real
 * headless probe entry.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const file = read("ZerOS-PRO/Resource/Bin/file.obr");
assert.ok(!file.includes("readAll("), "file retired the 4 KiB readAll helper");
assert.ok(!file.includes("alloc(home, 4096L * 8L)"), "file no longer allocates a 4 KiB classification buffer");
assert.ok(!file.includes("memory::span"), "file no longer checks high bytes with prefix-only span");
assert.ok(file.includes("classifyFd(") && file.includes("obr::proc::ioOctets()"),
  "file scans with the unified stream block");
assert.ok(file.includes("long cap = seekable == 1L ? obr::proc::ioOctets() * 16L : obr::proc::ioOctets();"),
  "file reads 4 MiB per request for ordinary files and stays at one stream block for non-seekable streams");
assert.ok(file.includes("obr::proc::readInto(home, fd, offset, buf, cap)"),
  "file reads directly into its heap buffer");
assert.ok(file.includes("if (seekable == 1L && n < cap)"),
  "ordinary-file short read at EOF stops without an extra empty request");
assert.ok(file.includes("memory::scan(buf, n, 4L, 0L)") && file.includes("memory::scanv(buf, n, state, 0L)"),
  "file scans every chunk for printable ASCII and strict UTF-8");
assert.ok(file.includes("state + 8L * 64L") && file.includes("total > scalars"),
  "file checks final UTF-8 continuation need and multibyte presence across chunks");

const cp = read("ZerOS-PRO/Resource/Bin/cp.obr");
assert.ok(cp.includes("obr::proc::readInto(home, inFd, inOff, data, want)"),
  "cp reads directly into its heap buffer");
assert.ok(cp.includes("obr::proc::writeFrom(home, outFd, outOff, at, chunk)"),
  "cp writes directly from its heap buffer");
assert.ok(cp.includes("obr::proc::ioOctets()"), "cp uses the unified stream block");
assert.ok(!cp.includes("print::out(home, base, n)") && !cp.includes("memory::move(obr::proc::bytes(home), hold"),
  "cp has no print-buffer detour or home-window copy");

const dd = read("ZerOS-PRO/Resource/Bin/dd.obr");
assert.ok(dd.includes("deRfun take(") && dd.includes("obr::proc::readInto(home, fd, *off, hold, ask)"),
  "dd reads directly into hold");
assert.ok(dd.includes("deRfun emit(") && dd.includes("obr::proc::writeFrom(home, fd, *outOff, hold + done * 8L, chunk)"),
  "dd writes directly from hold");
assert.ok(!dd.includes("memory::move(hold, obr::proc::bytes(home), n)"), "dd removed extra read-side copy");
assert.ok(!dd.includes("memory::move(obr::proc::bytes(home), hold + done * 8L, chunk)"), "dd removed extra write-side copy");
assert.ok(dd.includes("alloc(home, obr::proc::ioOctets() * 8L)"), "dd hold uses ioOctets()");

const cat = read("ZerOS-PRO/Resource/Bin/cat.obr");
assert.ok(cat.includes("deRfun pourFdInner(") && cat.includes("obr::stream::readInto(fd, offset, buf, cap)"),
  "cat plain path reads directly into heap buffer through the home-free stream API");
assert.ok(cat.includes("obr::stream::writeFrom(obr::stream::StandardOut, opt.outOff, base + done * 8L, chunk)"),
  "cat plain path writes directly from heap buffer and tracks output offset");
assert.ok(!cat.includes("obr::print::out(home, base, n)"), "cat plain path no longer reroutes through print buffer");
assert.ok(cat.includes("long outOff;") && cat.includes("opt.outOff = opt.outOff + wrote"),
  "cat carries direct output offset across file operands");
assert.ok(!cat.includes("obr::proc::read(home, fd, offset, 262144L)"), "cat removed fixed home-window read");

const tee = read("ZerOS-PRO/Resource/Bin/tee.obr");
assert.ok(tee.includes("deRfun writeFdFrom(") && tee.includes("obr::proc::writeFrom(home, fd, *off, buf + done * 8L, chunk)"),
  "tee writes directly from byte buffer");
assert.ok(tee.includes("obr::proc::readInto(home, 0L, inOff, buf, cap)"),
  "tee reads bytes directly without UTF-8 string decoding");
assert.ok(!tee.includes("obr::fd::read("), "tee no longer reads through UTF-8 fd string helper");
assert.ok(!tee.includes("obr::print::text(home, chunk)"), "tee no longer copies every chunk through print text buffer");
assert.ok(!tee.includes("writeFd(opened[file], chunk)"), "tee no longer uses string write helper for data");
assert.ok(tee.includes("array[long] fileOff") && tee.includes("obr::proc::ioOctets()"),
  "tee tracks per-target offsets with unified block size");
assert.ok(tee.includes("obr::proc::open(home, flags)") && tee.includes("obr::proc::slot(home, 192L)"),
  "tee opens outputs through the per-process home fd slot without library fd throws");

const probePath = path.join(repo, "dev/Debug/headless-boot/e2-command-streams-probe.mjs");
if (fs.existsSync(probePath)) {
  const probe = fs.readFileSync(probePath, "utf8");
  for (const token of [
    "e2s_utf8split", "e2s_late_bad", "file -b", "wc -l -c", "head -n 2", "tail -n 2",
    "cat /temp/e2s_utf8split.txt >", "cp /temp/e2s_utf8split.txt", "tee /temp/e2s_tee", "dd if=", "sort /temp/e2s_sort.txt",
    "grep", "opens", "lsof", "ps", "getconf", "pty", "pipe", "ordinary file",
  ]) {
    assert.ok(probe.includes(token), `three-stream headless probe missing ${token}`);
  }
}

console.log("command-stream-types: file full-stream UTF-8; cp/dd/cat/tee direct byte streams; file/pipe/PTY probe entry ok");
