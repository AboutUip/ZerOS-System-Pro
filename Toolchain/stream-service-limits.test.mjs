/**
 * L04: legacy file services 7/8 no longer use a fixed 256 KiB cap or fixed
 * home-window buffer origin; proc read/write carry +384 address and file/item
 * libraries stream directly to caller heap scratch via 78/79.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const guestsvc = read("ZerOS-PRO/Kernel/Exec/guestsvc.obr");
const proc = read("Compiler/ObrCompiler/lib/obr/proc/proc.obr");
const procMr = read("Compiler/ObrCompiler/lib/obr/proc/proc.mr");
const file = read("Compiler/ObrCompiler/lib/obr/fs/file.obr");
const item = read("Compiler/ObrCompiler/lib/obr/fs/item.obr");

assert.ok(!/count\s*>\s*262144L/.test(guestsvc), "guestsvc no longer caps service 7/8 at 256 KiB");
assert.ok(!/count\s*>\s*4194304L/.test(guestsvc), "guestsvc direct service path also has no fixed 4 MiB cap");
assert.ok(!/home\s*\/\s*8L\s*\+\s*16384L/.test(guestsvc), "guestsvc no longer fixes the buffer origin at home+16 KiB bytes");
assert.match(guestsvc, /long address = memory::load64\(home \+ 384L\);/);
assert.match(guestsvc, /procUserAccessOk\(procCurrentPid\(\), bytes, count\)/);
assert.match(guestsvc, /deRfun guestRead\(long caller\): long \{\s*return guestReadInto\(caller\);\s*\}/);
assert.match(guestsvc, /deRfun guestWrite\(long caller\): long \{\s*return guestWriteFrom\(caller\);\s*\}/);

assert.match(proc, /deRfun obr::proc::read[\s\S]*?memory::store64\(obr::proc::bytes\(home\), home \+ 384L\);[\s\S]*?svc\(7L\);/);
assert.match(proc, /deRfun obr::proc::write[\s\S]*?memory::store64\(obr::proc::bytes\(home\), home \+ 384L\);[\s\S]*?svc\(8L\);/);
assert.match(procMr, /缓冲位地址在 \+384/);
assert.ok(!/一次最多 262144/.test(procMr), "proc.mr no longer advertises fixed 256 KiB window");

const abi = read("Compiler/ObrCompiler/lib/obr/abi/core.obr");
assert.match(abi, /deRfun obr::abi::readInto[\s\S]*?obr::proc::readInto\(home, fd, offset, address, count\)/,
  "private ABI streams reads directly through service 78");
assert.match(abi, /deRfun obr::abi::writeFrom[\s\S]*?obr::proc::writeFrom\(home, fd, offset, address, count\)/,
  "private ABI streams writes directly through service 79");
for (const [name, source] of [["file", file], ["item", item]]) {
  assert.ok(!/262144/.test(source), `${name}.obr has no fixed 256 KiB window constant`);
  assert.ok(!/FsFileWindowOctets|ItemWindowOctets/.test(source), `${name}.obr has no fixed window ceiling`);
  assert.match(source, /obr::abi::readInto\(/, `${name}.obr streams reads directly into caller scratch via ABI`);
  assert.match(source, /obr::abi::writeFrom\(/, `${name}.obr streams writes directly from caller scratch via ABI`);
  assert.equal(source.includes("obr::proc::"), false, `${name}.obr does not call raw home-taking proc API`);
}
assert.match(file, /const long FsFileLineGrowStart = 65536L;/);
assert.match(file, /else if \(held == capacity\)/);
assert.match(file, /long next = capacity \+ capacity;/);
assert.match(item, /const long ItemMoveOctets = 268435456L;/);

console.log("stream-service-limits: services 7/8 use +384 arbitrary buffer and no fixed 256 KiB cap; file/item stream via 78/79");
