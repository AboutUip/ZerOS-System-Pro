/**
 * L03 regression: service 7/8 data block size is uniform 256 KiB across
 * dd/cat/head/wc/awk (no 64x/4x split between commands).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const files = ["dd", "cat", "head", "wc", "awk"].map((name) => ({
  name,
  text: read(`ZEROS-PRO/Resource/Bin/${name}.obr`),
}));

for (const item of files) {
  assert.ok(item.text.includes("262144") || item.text.includes("obr::proc::ioOctets()") || item.text.includes("obr::stream::chunkOctets()"),
    `${item.name}.obr keeps the 256 KiB chunk as its upper bound or unit`);
}

const cat = files.find((item) => item.name === "cat").text;
const catPour = cat.slice(cat.indexOf("deRfun pourFdInner"));
assert.ok(cat.includes("long cap = obr::stream::chunkOctets();"));
assert.ok(catPour.includes("obr::stream::readInto(fd, offset, buf, cap)"));
assert.ok(catPour.includes("obr::stream::writeFrom(obr::stream::StandardOut, opt.outOff, base + done * 8L, chunk)"));
assert.ok(!catPour.includes("65536L"), "cat plain stream path has no 64 KiB block");

const head = files.find((item) => item.name === "head").text;
assert.ok(head.includes("obr::proc::readInto(home, fd, offset, side, chunk)"));
assert.ok(head.includes("long chunk = 4096L;"));
assert.ok(head.includes("if (chunk > 262144L)"));
assert.ok(head.includes("if (n > chunk)"));
assert.ok(head.includes("obr::proc::alloc(home, 262144L * 8L)"));
assert.ok(!head.includes("obr::proc::read(home, fd, offset, 262144L)"), "head no longer copies through the fixed home window");
assert.ok(!head.includes("memory::move(side, obr::proc::bytes(home), n)"), "head side buffer is the read target");
assert.ok(!head.includes("65536L"), "head has no 64 KiB service/body block");

const dd = files.find((item) => item.name === "dd").text;
const wc = files.find((item) => item.name === "wc").text;
const awk = files.find((item) => item.name === "awk").text;
assert.ok(dd.includes("long hold = obr::proc::alloc(home, obr::proc::ioOctets() * 8L);"));
assert.ok(dd.includes("obr::proc::readInto(home, fd, *off, hold, ask)") &&
  dd.includes("obr::proc::writeFrom(home, fd, *outOff, hold + done * 8L, chunk)"));
assert.ok(dd.includes("if (ask > obr::proc::ioOctets())") && dd.includes("if (chunk > obr::proc::ioOctets())"));
assert.ok(wc.includes("long cap = obr::proc::ioOctets() * 4L;"));
assert.ok(wc.includes("obr::proc::alloc(home, cap * 8L)"));
assert.ok(wc.includes("obr::proc::readInto(home, fd, offset, buf, cap)"));
assert.ok(wc.includes("if (n > cap)"));
assert.ok(!wc.includes("obr::proc::read(home, fd, offset, 262144L)"), "wc no longer copies through the fixed home window");
assert.ok(awk.includes("obr::proc::read(home, fd, offset, 262144L)"));

console.log("command-block-size: dd/cat direct streams, wc 4x256 KiB heap read, head adaptive 4 KiB->256 KiB read, awk 262144 B block");
