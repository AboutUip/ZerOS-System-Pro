/**
 * Home-free guest API regression:
 * - public low-level libraries and commands never take or mention home;
 * - one private ABI runtime owns the window and hides service result slots;
 * - cat uses the home-free stream/heap/stdout APIs and still streams directly.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");
const hasWord = (text, word) => new RegExp(`\\b${word}\\b`).test(text);
const codeOnly = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, "");

const lib = "Compiler/ObrCompiler/lib/obr";
const publicModules = [
  `${lib}/fs/stream.mr`,
  `${lib}/fs/stream.obr`,
  `${lib}/mem/heap.mr`,
  `${lib}/mem/heap.obr`,
  `${lib}/sys/stdout.mr`,
  `${lib}/sys/stdout.obr`,
  `${lib}/sys/status.mr`,
  `${lib}/sys/status.obr`,
];
for (const rel of publicModules) {
  const source = codeOnly(read(rel));
  assert.equal(hasWord(source, "home"), false, `${rel} is home-free`);
  assert.equal(source.includes("obr::proc::"), false, `${rel} does not call the raw home-taking proc API`);
  assert.equal(source.includes("obr.sys.print"), false, `${rel} does not expose or import the home-taking print API directly`);
}

/* Public wrappers stay thin and delegate to the private ABI layers. */
const streamMr = read(`${lib}/fs/stream.mr`);
assert.ok(streamMr.includes("const long StandardIn = 0L;"));
assert.ok(streamMr.includes("const long StandardOut = 1L;"));
assert.ok(streamMr.includes("const long StandardErr = 2L;"));
assert.ok(streamMr.includes("const long OpenRead = 0L;"));
const stream = read(`${lib}/fs/stream.obr`);
assert.ok(stream.includes("return obr::abi::open(path, flags);"));
assert.ok(stream.includes("return obr::abi::readInto(fd, offset, address, count);"));
assert.ok(stream.includes("return obr::abi::writeFrom(fd, offset, address, count);"));
assert.ok(stream.includes("return obr::abi::close(fd);"));
assert.ok(stream.includes("return obr::abi::seek(fd, offset, whence);"));
assert.ok(stream.includes("return obr::abi::writeText(fd, text);"));
assert.match(stream, /deRfun obr::stream::chunkOctets\(\): long \{\s*return 262144L;\s*\}/);
const mem = read(`${lib}/mem/heap.obr`);
assert.ok(mem.includes("return obr::abi::alloc(size);") && mem.includes("return obr::abi::free(block, size);"));
const stdout = read(`${lib}/sys/stdout.obr`);
assert.ok(stdout.includes("obr::abiout::printOut") && stdout.includes("obr::abiout::printByte"));
assert.ok(stdout.includes("obr::abiout::printText") && stdout.includes("obr::abiout::printFlush"));

/* Public status library owns canonical negative errno values and reason text. */
const statusMr = read(`${lib}/sys/status.mr`);
const status = read(`${lib}/sys/status.obr`);
assert.ok(statusMr.includes("enum Status : long {") && statusMr.includes("Denied = -1") && statusMr.includes("Again = -11"));
assert.ok(statusMr.includes("TooLong = -36") && statusMr.includes("NoData = -61") && statusMr.includes("deRfun fromKernel(long value): long;"));
assert.ok(status.includes("if (value == -36L) { return (long)obr::status::Status::TooLong; }"));
assert.ok(status.includes("if (value == -61L) { return (long)obr::status::Status::NoData; }"));
assert.ok(status.includes("if (value == -61L) { return \"No data available\"; }"));
assert.ok(status.includes("if (value == -36L || value == 6L || value == 7L) { return \"File name too long\"; }"));
assert.ok(read(`${lib}/sys/status.manifest`).includes("impl status.obr"));

/* Private ABI runtime owns home, bakes the request path and converts result slots. */
const abiMr = read(`${lib}/abi/core.mr`);
const abi = read(`${lib}/abi/core.obr`);
assert.ok(abiMr.includes("deRfun home(): long;") && abiMr.includes("deRfun bytes(): long;"));
assert.ok(abiMr.includes("deRfun writeText(long fd, string text): long;"));
assert.ok(abi.includes("return obr::proc::home();"));
assert.ok(abi.includes("import obr.sys.status;"));
/* 调度迁移会改变当前核的 boundOrigin；任何静态 home 缓存都会把后续
   服务写回旧任务的窗口。真实客机 process-enumeration 覆盖这条退出路径。 */
const procHome = read(`${lib}/proc/proc.obr`).match(/deRfun obr::proc::home\(\): long \{[\s\S]*?\n\}/u)?.[0] ?? "";
assert.ok(procHome.includes("long value = query(1L, 8L, obr::os::core());"));
assert.ok(procHome.includes("return value;"));
assert.equal(procHome.includes("cached"), false, "proc::home must not cache a pre-migration window");
for (const rel of ["ZerOS-PRO/Resource/User/obr.sys.obr", "ZerOS-PRO/Resource/User/obr.sys.gate.obr", "ZerOS-PRO/Resource/User/Pie/obr.sys.obr"]) {
  const source = read(rel);
  assert.ok(source.includes("return query(1L, 8L, obr::os::core());"), `${rel} reads the live window`);
  assert.equal(source.includes("static var[long] cached"), false, `${rel} must not cache a pre-migration window`);
}
assert.ok(abi.includes("obr::text::put(obr::proc::path(home), path)"));
assert.ok(abi.includes("long status = obr::proc::readInto(home, fd, offset, address, count);"));
assert.ok(abi.includes("long got = obr::proc::slot(home, 320L);"));
assert.ok(abi.includes("long wrote = obr::proc::slot(home, 320L);"));
assert.ok(abi.includes("if (got < 0L || got > count) {\n    return (long)obr::status::Status::Io;\n  }\n  return got;"));
assert.ok(abi.includes("if (wrote < 0L || wrote > count) {\n    return (long)obr::status::Status::Io;\n  }\n  return wrote;"));
assert.ok(abi.includes("obr::status::fromKernel(status)"));
assert.ok(abi.includes("deRfun obr::abi::writeText(long fd, string text): long {"));
assert.ok(read(`${lib}/abi/core.manifest`).includes("impl core.obr"));
assert.ok(read(`${lib}/abi/core.manifest`).includes("impl ../sys/status.obr"));
const abiout = read(`${lib}/abi/out.obr`);
assert.ok(abiout.includes("obr::abi::home()") && abiout.includes("obr::abi::bytes()"));
assert.ok(abiout.includes("obr::status::Status::Io"));
assert.equal(abiout.includes("obr::proc::"), false, "private output bridge uses abi::bytes instead of raw proc");
assert.ok(read(`${lib}/abi/out.manifest`).includes("impl ../sys/print.obr"));

/* exit and fd no longer call home-taking proc functions directly. */
const exitImpl = read(`${lib}/proc/exit.obr`);
assert.ok(exitImpl.includes("import obr.abi.core;") && exitImpl.includes("return obr::abi::exit(code);"));
assert.equal(exitImpl.includes("obr::proc::"), false, "exit uses the private ABI runtime");
const fdImpl = codeOnly(read(`${lib}/fs/fd.obr`));
assert.equal(fdImpl.includes("obr::proc::"), false, "fd implementation no longer calls raw proc/home");
assert.ok(fdImpl.includes("long bits = obr::abi::bytes();"));

/* cat is the first fully home-free command. */
const cat = read("ZEROS-PRO/Resource/Bin/cat.obr");
assert.equal(hasWord(codeOnly(cat), "home"), false, "cat has no home identifier");
for (const forbidden of ["obr.fs.fd", "obr::fd::", "obr.proc.proc", "obr.sys.print", "obr.proc.yield", "obr::print::", "obr::proc::", "deRfun reason("]) {
  assert.equal(cat.includes(forbidden), false, `cat does not reference ${forbidden}`);
}
for (const required of [
  "import obr.fs.stream;",
  "import obr.mem.heap;",
  "import obr.sys.status;",
  "import obr.sys.stdout;",
  "obr::stream::open(path, obr::stream::OpenRead)",
  "obr::stream::readInto(fd, offset, buf, cap)",
  "obr::stream::writeFrom(obr::stream::StandardOut, opt.outOff, base + done * 8L, chunk)",
  "obr::stream::writeText(obr::stream::StandardErr, text)",
  "obr::stream::StandardIn",
  "obr::stream::StandardOut",
  "obr::stream::StandardErr",
  "obr::stream::chunkOctets()",
  "obr::mem::alloc(cap * 8L)",
  "obr::mem::free(buf, cap * 8L)",
  "obr::stdout::byte(unit)",
  "obr::stdout::text(text)",
  "sayText(helpText())",
  "sayText(versionText())",
  "obr::stdout::flush()",
  "obr::status::reason(n)",
  "obr::status::reason(wrote)",
  "obr::status::reason(fd)",
  "opt.outOff = opt.outOff + wrote;",
]) {
  assert.ok(cat.includes(required), `cat uses home-free API: ${required}`);
}
assert.ok(cat.includes("if (n < 0L) {") && cat.includes("if (wrote < 0L) {"),
  "cat maps stream results to reader/writer errors without result-slot reads");
for (const raw of ["writeText(2L", "writeFrom(1L", "pourFd(0L", "open(path, 0L)"]) {
  assert.equal(cat.includes(raw), false, `cat does not use a bare stream descriptor: ${raw}`);
}
assert.ok(cat.includes("long closed = obr::stream::close(fd);"), "cat closes every opened file descriptor");
assert.equal(cat.includes("if (fd != obr::stream::StandardIn)"), false, "cat does not conflate an opened fd with stdin");
assert.ok(cat.includes("if (obr::stdout::flush() < 0L)"), "cat propagates final stdout flush failures");
assert.ok(cat.includes("if (sayText(helpText()) != PourOk)") && cat.includes("if (sayText(versionText()) != PourOk)"),
  "cat propagates help/version write failures");
assert.ok(cat.includes("long freed = obr::mem::free(buf, cap * 8L);"), "cat checks heap release status");

console.log("home-free-runtime: public stream/mem/stdout/status APIs and cat are home-free; private ABI runtime owns window/result slots");
