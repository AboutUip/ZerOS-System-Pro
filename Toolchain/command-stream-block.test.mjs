/**
 * L02: command-stream direct I/O uses the single obr::proc::ioOctets() block
 * (262144 octets) instead of fixed 4096L requests, with buffers, offsets and
 * remaining-room guards resized around that block. Semantic uses of 4096 as
 * a bit/radix/base64 factstay intact.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const proc = read("Compiler/ObrCompiler/lib/obr/proc/proc.obr");
const procMr = read("Compiler/ObrCompiler/lib/obr/proc/proc.mr");
assert.match(proc, /deRfun obr::proc::ioOctets\(\): long \{\s*return 262144L;\s*\}/);
assert.match(procMr, /deRfun ioOctets\(\): long;/);

const files = [
  "od", "cp", "compress", "cksum", "cmp", "crontab", "xargs", "what", "man", "make",
  "mailx", "yacc", "tsort", "uustat", "uucp", "uux", "uudecode", "batch", "write",
  "drv", "uuencode", "pr", "lex", "expand", "tput", "tr", "split", "tee", "unexpand",
  "patch", "more", "mv", "m4", "qsub", "delta", "ncat", "tail", "iconv", "lp", "nl",
  "install",
];
assert.equal(files.length, 41);

// Only these protocol/encoding facts preserve a literal 4096L after L02.
const semantic4096 = {
  uudecode: 1, // tmp % 4096L (octal mode bits)
  uuencode: 1, // bits = bits % 4096L (uuencode 12-bit grouping)
  lex: 2,      // scalar / 4096L UTF-8 continuation encoding
  tee: 1,      // word / 4096L == 4L (directory kind check)
  tail: 4,   // FIFO file-type bits and fallback mode for non-seekable input
};

const direct4096 = /\bobr::proc::(?:read|write|readInto|writeFrom)\([^\n;]*\b4096L\b/;
const fdRead4096 = /\bobr::fd::read\([^\n;]*\b4096L\b/;
assert.equal(direct4096.test("if (obr::proc::read(home, fd, offset, 4096L) != 0L) {"), true);
assert.equal(direct4096.test("bits = bits % 4096L;"), false);

const sources = new Map();
for (const name of files) {
  const source = read(`ZerOS-PRO/Resource/Bin/${name}.obr`);
  sources.set(name, source);
  assert.ok(source.includes("obr::proc::ioOctets()"), `${name} uses ioOctets()`);
  assert.equal(direct4096.test(source), false, `${name} has no direct I/O 4096L request`);
  assert.equal(fdRead4096.test(source), false, `${name} has no fd::read 4096L request`);
  const literalCount = source.split("4096L").length - 1;
  assert.equal(literalCount, semantic4096[name] ?? 0, `${name} keeps only semantic 4096L facts`);
}

// Sweep every Bin/library source for direct I/O requests still hard-coded to 4096.
const binRoot = path.join(repo, "ZerOS-PRO/Resource/Bin");
const stack = [binRoot];
let scanned = 0;
while (stack.length > 0) {
  const dir = stack.pop();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      stack.push(full);
    } else if (entry.name.endsWith(".obr") || entry.name.endsWith(".mr")) {
      const source = fs.readFileSync(full, "utf8");
      scanned += 1;
      assert.equal(direct4096.test(source), false, `${path.relative(repo, full)} has direct I/O 4096L`);
      assert.equal(fdRead4096.test(source), false, `${path.relative(repo, full)} has fd::read 4096L`);
    }
  }
}
assert.ok(scanned > 200, `swept ${String(scanned)} Bin sources`);

// The block length is shared through proc::ioOctets(); the resized buffers and
// offsets must match that length rather than the old 4 KiB window.
const compress = sources.get("compress");
assert.equal((compress.match(/obr::proc::bytes\(home\) \+ obr::proc::ioOctets\(\) \* 8L/g) ?? []).length, 3);
assert.ok(compress.includes("long hold = obr::proc::alloc(home, obr::proc::ioOctets() * 8L);"));
assert.ok(compress.includes("if (bufLen > obr::proc::ioOctets())"));

const more = sources.get("more");
assert.ok(more.includes("long hold = obr::proc::alloc(home, obr::proc::ioOctets() * 8L);"));
assert.ok(more.includes("long state = obr::proc::alloc(home, 320L + obr::proc::ioOctets() * 8L);"));
assert.ok(more.includes("if (len >= obr::proc::ioOctets())"));
assert.equal(more.includes("33088L"), false);

const xargs = sources.get("xargs");
assert.ok(xargs.includes("long stream = obr::proc::alloc(home, 320L + obr::proc::ioOctets() * 8L);"));
assert.equal(xargs.includes("33088L"), false);

const iconv = sources.get("iconv");
assert.equal((iconv.match(/obr::proc::alloc\(home, \(obr::proc::ioOctets\(\) \+ 4L\) \* 8L\)/g) ?? []).length, 2);
assert.equal(iconv.includes("4100L"), false);

const patch = sources.get("patch");
assert.match(patch, /long cap = obr::proc::ioOctets\(\);\s*long block = obr::proc::alloc\(home, cap \* 8L\);/);
assert.match(patch, /while \(ncap < total \+ n[\s\S]*?ncap = ncap \* 2L;/);

assert.ok(sources.get("tr").includes("array[long] produced = new array[long]((int)obr::proc::ioOctets());"));
assert.ok(sources.get("tail").includes("const long TailChunkOctets = 262144L;"));

// Remaining-room guards keep explicit 64 KiB / 16 KiB / 1 MiB policy limits from
// being overshot when the shared read block is 262144 octets. make's L75 dynamic
// reader has no 1 MiB policy limit and uses the shared I/O block directly.
for (const name of ["crontab", "yacc", "delta", "lp", "lex"]) {
  const source = sources.get(name);
  assert.ok(source.includes("if (got > ask)"), `${name} clamps got to ask`);
}
assert.ok(sources.get("qsub").includes("if (got > obr::proc::ioOctets())"));
assert.ok(sources.get("crontab").includes("long ask = 65536L - filled;"));
assert.equal((sources.get("yacc").match(/long ask = 65536L - srcLen;/g) ?? []).length, 2);
assert.equal((sources.get("delta").match(/long ask = 65536L - bodyLen;/g) ?? []).length, 2);
assert.ok(sources.get("lp").includes("long ask = 65536L - bodyLen;"));
assert.ok(sources.get("lex").includes("long ask = 65536L - *srcLen;"));
assert.ok(sources.get("man").includes("long ask = 1048576L - offset;"));
assert.ok(sources.get("make").includes("long ask = obr::proc::ioOctets();"));
assert.equal(sources.get("make").includes("1048576L"), false);
assert.ok(sources.get("mailx").includes("long ask = 16384L - offset;"));
assert.ok(sources.get("mailx").includes("long ask = 1048576L - offset;"));
assert.ok(sources.get("tput").includes("long ask = 8192L - offset;"));

for (const name of ["uustat", "uucp", "uux"]) {
  const source = sources.get(name);
  assert.ok(source.includes("long ask = obr::proc::ioOctets() - total;"), `${name} remaining room`);
  assert.ok(source.includes("obr::proc::writeFrom(home, fd, off, buf + off * 8L, chunk)") ||
    source.includes("obr::proc::writeFrom(home, fd, 0L, buf + off * 8L, chunk)"), `${name} writeFrom retry`);
}
assert.ok(sources.get("uux").includes("long ask = obr::proc::ioOctets() - total;"));
assert.ok(sources.get("write").includes("obr::proc::writeFrom(home, outFd, outAt, obr::proc::bytes(home) + (n - pending) * 8L, chunk)"));
assert.ok(sources.get("uudecode").includes("obr::proc::writeFrom(home, fd, *offset, addr + cursor * 8L, chunk)"));
assert.ok(sources.get("lp").includes("obr::proc::writeFrom(home, fd, at + offset, addr + offset * 8L, chunk)"));
assert.ok(sources.get("lex").includes("obr::proc::writeFrom(home, fd, 0L, dest + done * 8L, (long)chunk - done)"));

// Shared helpers selected by the 41 commands: no hidden 4 KiB chunks.
const binutil = read("ZerOS-PRO/Resource/Bin/lib/binutil.obr");
const nqslib = read("ZerOS-PRO/Resource/Bin/lib/nqslib.obr");
const sccslib = read("ZerOS-PRO/Resource/Bin/lib/sccslib.obr");
assert.ok(binutil.includes("if (chunk > obr::proc::ioOctets())"));
assert.equal(binutil.includes("4096L"), false);
for (const [name, source] of [["nqslib", nqslib], ["sccslib", sccslib]]) {
  assert.equal(source.includes("4096L"), false, `${name} has no 4096L`);
  assert.ok(source.includes("if (got > ask)"), `${name} clamps remaining read`);
  assert.ok(source.includes("obr::proc::writeFrom(home, fd, off, out + off * 8L, chunk)"), `${name} writeFrom`);
}

// print::drain writes straight from its own heap storage, so printing from the
// conventional bytes(home) read buffer can no longer clobber unread input.
const print = read("Compiler/ObrCompiler/lib/obr/sys/print.obr");
assert.ok(print.includes("long status = obr::proc::writeFrom(home, 1L, place, buf + offset * 8L, chunk);"));
assert.equal(print.includes("copyOctets(buf + offset * 8L, obr::proc::bytes(home), chunk);"), false);

console.log("command-stream-block: 41 commands use ioOctets 262144 with resized buffers, room guards, helper blocks and safe print drain");
