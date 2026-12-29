/**
 * Public standard-library contract:
 * - new public modules are home-free, window/slot-free and use canonical negative
 *   obr.sys.status values instead of local Status enums or bare descriptors;
 * - filesystem/process/time/terminal/CLI APIs delegate to the private ABI runtime;
 * - the ABI owns service 102/terminal/syscall window adapters and maps legacy
 *   positive guest statuses once;
 * - stat is the migrated command sample and keeps its metadata output fields.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");
const codeOnly = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, "");
const hasWord = (text, word) => new RegExp(`\\b${word}\\b`).test(text);

const lib = "Compiler/ObrCompiler/lib/obr";
const publicModules = [
  `${lib}/fs/stream`,
  `${lib}/fs/binary`,
  `${lib}/fs/info`,
  `${lib}/fs/directory`,
  `${lib}/fs/ops`,
  `${lib}/fs/attr`,
  `${lib}/fs/watch`,
  `${lib}/mem/heap`,
  `${lib}/proc/process`,
  `${lib}/sys/status`,
  `${lib}/sys/stdin`,
  `${lib}/sys/stdout`,
  `${lib}/sys/stderr`,
  `${lib}/sync/lock`,
  `${lib}/time/stamp`,
  `${lib}/env/cli`,
  `${lib}/term/termio`,
  `${lib}/text/escape`,
  `${lib}/text/width`,
  `${lib}/text/number`,
  `${lib}/text/bytes`,
];

for (const base of publicModules) {
  for (const ext of [".mr", ".obr"]) {
    const rel = `${base}${ext}`;
    const source = codeOnly(read(rel));
    assert.equal(hasWord(source, "home"), false, `${rel} is home-free`);
    assert.equal(source.includes("obr::proc::"), false, `${rel} does not call raw home-taking proc APIs`);
    assert.equal(source.includes("obr.sys.print"), false, `${rel} does not import the old print API`);
    if (base !== `${lib}/sys/status`) {
      assert.equal(/\benum\s+Status\b/.test(source), false, `${rel} reuses obr.sys.status instead of a local Status enum`);
    }
  }
  const manifest = read(`${base}.manifest`);
  assert.ok(manifest.includes(`module obr.${base.slice(`${lib}/`.length).replace(/\//gu, ".")}`), `${base}.manifest declares module`);
  assert.ok(/^impl \S+\.obr$/mu.test(manifest), `${base}.manifest lists its implementation`);
  if (base !== `${lib}/sys/status`) {
    assert.ok(manifest.includes("status.obr"), `${base}.manifest links obr.sys.status`);
  }
}

/* Canonical status vocabulary and single legacy mapping point. */
const statusMr = read(`${lib}/sys/status.mr`);
const statusObr = read(`${lib}/sys/status.obr`);
for (const token of [
  "Denied = -1", "Missing = -2", "NoProcess = -3", "Io = -5", "NoTerminal = -6",
  "TooBig = -7", "BadHandle = -9", "NoChild = -10", "Again = -11", "NoMemory = -12",
  "Guarded = -13", "BadAddress = -14", "Busy = -16", "Exists = -17", "CrossDevice = -18", "NotDirectory = -20",
  "IsDirectory = -21", "Invalid = -22", "Full = -23", "NotTerminal = -25", "NoSpace = -28",
  "Range = -34", "TooLong = -36", "NotImplemented = -38", "NotEmpty = -39", "NoData = -61",
]) {
  assert.ok(statusMr.includes(token), `status enum owns ${token}`);
}
assert.ok(statusMr.includes("deRfun fromKernel(long value): long;"));
assert.ok(statusMr.includes("deRfun fromLegacy(long value): long;"));
assert.ok(statusObr.includes("if (value == -3L) { return (long)obr::status::Status::NoProcess; }"));
assert.ok(statusObr.includes("if (value == -6L) { return (long)obr::status::Status::NoTerminal; }"));
assert.ok(statusObr.includes("if (value == -20L) { return (long)obr::status::Status::NotDirectory; }"));
assert.ok(statusObr.includes("deRfun obr::status::fromLegacy(long value): long {"));
assert.ok(statusObr.includes("if (value == 2L) { return (long)obr::status::Status::Missing; }"));
assert.ok(statusObr.includes("if (value == 11L) { return (long)obr::status::Status::Exists; }"));
assert.ok(statusObr.includes("if (value == 7L) { return (long)obr::status::Status::Full; }"), "legacy 7 stays Full outside xattr");
assert.ok(statusObr.includes("if (value == -18L) { return (long)obr::status::Status::CrossDevice; }"));
assert.ok(statusObr.includes("if (value == -61L) { return (long)obr::status::Status::NoData; }"));
assert.ok(statusObr.includes('if (value == -3L) { return "No such process"; }'));
assert.ok(statusObr.includes('if (value == -10L) { return "No child processes"; }'));
assert.ok(statusObr.includes('if (value == -36L || value == 6L || value == 7L) { return "File name too long"; }'));

/* Standard stream/stdio surface keeps descriptor policy in stream. */
const streamMr = read(`${lib}/fs/stream.mr`);
const streamObr = read(`${lib}/fs/stream.obr`);
for (const token of ["StandardIn = 0L", "StandardOut = 1L", "StandardErr = 2L", "OpenRead = 0L", "OpenWrite = 1L", "OpenReadWrite = 2L", "OpenAppend = 3L"]) {
  assert.ok(streamMr.includes(token), `stream owns ${token}`);
}
assert.ok(streamMr.includes("deRfun writeAll(long fd, long offset, long address, long count): long;"));
assert.ok(streamMr.includes("const long MaxBytes = 262144L;"), "stream bounds safe binary array calls");
assert.ok(streamMr.includes("@Fails deRfun readBytes(long fd, long offset, long count): array[long];"));
assert.ok(streamMr.includes("@Fails deRfun writeBytes(long fd, long offset, array[long] value): void;"));
assert.ok(streamObr.includes("while (done < count)") && streamObr.includes("obr::abi::writeFrom(fd, offset + done"));
assert.ok(streamObr.includes("memory::loadOctet(block + at * 8L) & 255L"), "readBytes normalizes arbitrary binary octets");
assert.ok(streamObr.includes("memory::storeOctet(value[(int)at], block + at * 8L)"), "writeBytes copies validated array elements");
assert.ok(streamObr.includes("obr::mem::alloc") && streamObr.includes("streamRelease(block, size"), "safe byte arrays release their temporary heap block on every path");
assert.ok(read(`${lib}/fs/stream.manifest`).includes("impl ../mem/heap.obr"), "stream manifest links the heap implementation");
const binaryMr = read(`${lib}/fs/binary.mr`);
const binaryObr = read(`${lib}/fs/binary.obr`);
assert.ok(binaryMr.includes("const long MaxBytes = obr::stream::MaxBytes;"), "binary file API shares the stream byte ceiling");
for (const declaration of [
  "@Fails deRfun read(string path): array[long];",
  "@Fails deRfun write(string path, array[long] value): void;",
  "@Fails deRfun append(string path, array[long] value): void;",
  "@Fails deRfun copy(string from, string to): void;",
]) {
  assert.ok(binaryMr.includes(declaration), `binary file API declares ${declaration}`);
}
assert.ok(binaryObr.includes("obr::stream::readBytes") && binaryObr.includes("obr::stream::writeBytes"), "binary file API delegates binary safety to stream");
assert.ok(binaryObr.includes("obr::status::Status::TooBig") && binaryObr.includes("obr::stream::MaxBytes, 1L"), "read probes one byte beyond the exact boundary");
assert.equal((binaryObr.match(/catch \(fail bad\)/gu) ?? []).length, 4, "read, shared write, target stat and copy paths preserve original failures");
assert.ok(binaryObr.includes("while (true)") && binaryObr.includes("offset = offset + count"), "copy advances by each actual read count until EOF");
assert.ok(binaryObr.includes("source.ino != 0L") && binaryObr.includes("source.dev == target.dev"), "copy refuses a source and target with the same nonzero inode");
assert.ok(binaryObr.includes("binaryClosePair(input, output)"), "copy failure closes both descriptors");
const binaryManifest = read(`${lib}/fs/binary.manifest`);
assert.ok(binaryManifest.includes("impl stream.obr") && binaryManifest.includes("impl info.obr"), "binary manifest links stream and metadata implementations");
const stdin = read(`${lib}/sys/stdin.obr`);
const stderr = read(`${lib}/sys/stderr.obr`);
assert.ok(stdin.includes("obr::stream::readInto(obr::stream::StandardIn"));
assert.ok(stderr.includes("obr::stream::StandardErr") && stderr.includes("obr::abi::writeText"));
assert.equal(/\bwriteFrom\(2L|\bwriteText\(2L|open\([^,]+, 1L\)/.test(stderr), false, "stderr does not use bare descriptors");

/* Public text layer: escape/width plus unified numeric and byte helpers stay
   home-free, use canonical statuses and keep legacy text modules compatible. */
const escapeMr = read(`${lib}/text/escape.mr`);
const escapeObr = read(`${lib}/text/escape.obr`);
assert.ok(escapeMr.includes("deRfun parse(long addr, long count, long index, long* kind, long* value, long* next): void;"), "escape owns the shared parser");
assert.ok(escapeMr.includes("deRfun encode(long dest, long scalar): long;"), "escape owns UTF-8 scalar encoding");
assert.ok(escapeObr.includes("deRfun obr::escape::parse(") && escapeObr.includes("deRfun obr::escape::encode("), "escape implements parser and encoder");
const widthMr = read(`${lib}/text/width.mr`);
const widthObr = read(`${lib}/text/width.obr`);
assert.ok(widthMr.includes("deRfun scalar(long cp): long;") && widthMr.includes("deRfun text(string text): long;"), "width declares scalar/tab/text width helpers");
assert.ok(widthObr.includes("deRfun obr::width::scalar(") && widthObr.includes("deRfun obr::width::text("), "width implements scalar/tab/text width helpers");
const numberMr = read(`${lib}/text/number.mr`);
const numberObr = read(`${lib}/text/number.obr`);
for (const declaration of [
  "const long AutoBase = 0L;",
  "const long MaxWidth = 4096L;",
  "struct IntegerStyle {",
  "@Fails deRfun parseInteger(string text, long base): long;",
  "@Fails deRfun parseDecimal(string text): long;",
  "@Fails deRfun parseFloat(string text): double;",
  "@Fails deRfun integer(long value, long base, long width, long fill, long align): string;",
  "@Fails deRfun format(long value, obr::number::IntegerStyle style): string;",
  "@Fails deRfun pad(string text, long width, long fill, long align): string;",
  "@Fails deRfun formatFloat(double value, long precision): string;",
]) {
  assert.ok(numberMr.includes(declaration), `number declares ${declaration}`);
}
assert.ok(numberObr.includes("obr::status::Status::Invalid") && numberObr.includes("obr::status::Status::TooBig"),
  "number uses canonical status values");
assert.ok(numberObr.includes("obr::text::from(out, total)"), "number builds results through the shared text layer");
assert.ok(read(`${lib}/text/number.manifest`).includes("impl ../text/text.obr"), "number manifest links the shared text implementation");
const bytesMr = read(`${lib}/text/bytes.mr`);
const bytesObr = read(`${lib}/text/bytes.obr`);
for (const declaration of [
  "const long MaxBytes = 262144L;",
  "@Fails deRfun size(string text): long;",
  "@Fails deRfun encode(string text): array[long];",
  "@Fails deRfun decode(array[long] value): string;",
  "@Fails deRfun toOctets(string text): array[long];",
  "@Fails deRfun fromOctets(array[long] value): string;",
]) {
  assert.ok(bytesMr.includes(declaration), `bytes declares ${declaration}`);
}
assert.ok(bytesObr.includes("obr::status::Status::Invalid") && bytesObr.includes("obr::status::Status::TooBig"),
  "bytes uses canonical status values");
assert.ok(bytesObr.includes("unit < 0L || unit > 255L"), "bytes validates byte array elements");
assert.ok(read(`${lib}/text/bytes.manifest`).includes("impl ../text/text.obr"), "bytes manifest links the shared text implementation");

/* Private ABI owns all new window/service adapters. */
const abiMr = read(`${lib}/abi/core.mr`);
const abiObr = read(`${lib}/abi/core.obr`);
for (const name of [
  "statInfo", "listPage", "makeDirectory", "makeDirectoryContext", "remove", "rename", "chmod", "chown", "setTimes", "access",
  "chdir", "cwd", "getContext", "setContext", "getXattr", "setXattr", "listXattr", "removeXattr",
  "watchSeq", "watchPoll", "watchPollAny", "realtime", "monotonicMs", "sleepNanos",
  "pid", "ppid", "tid", "uid", "euid", "gid", "egid", "forkProcess", "spawn", "exec", "wait",
  "kill", "signalAction", "signalPending", "signalClear", "signalMask",
  "getpgid", "setpgid", "getsid", "setsid",
  "termMode", "setTermMode", "termSize", "termPath", "termPathAt", "termForeground", "setTermForeground",
  "claimTerminal", "releaseTerminal",
]) {
  assert.ok(abiMr.includes(`deRfun ${name}(`), `ABI declares ${name}`);
  assert.ok(abiObr.includes(`obr::abi::${name}(`), `ABI implements ${name}`);
}
assert.ok(abiObr.includes("obr::os::svc(102L)"), "service 102 metadata calls stay in ABI");
assert.ok(abiObr.includes("memory::store64(1L, home + 128L);") && abiObr.includes("memory::store64(10L, home + 128L);"));
assert.ok(abiObr.includes("deRfun abiSyscall(long nr"));
assert.ok(abiObr.includes("abiSyscall(110L, obr::proc::path(home), 0L, stdIn, stdOut, wanted, 0L)"), "spawn uses syscall 110 with private arg block");
assert.ok(abiObr.includes("long wanted = core == 0L ? -1L : core;"), "spawn maps core 0 to the kernel auto-select sentinel");
assert.ok(abiObr.includes("abiSyscall(35L, scratch / 8L, 1L, 0L, 0L, 0L, 0L)"), "exec uses Execve with argMode 1");
assert.ok(abiObr.includes("long status = obr::os::svc(21L);"), "wait uses blocking service 21");
assert.ok(abiObr.includes("const long AbiIoctlGetTermios = 0x5401L;"), "terminal ioctl requests are named constants");
assert.ok(abiObr.includes("obr::status::fromLegacy(status)") && abiObr.includes("obr::status::fromKernel(status)"));
assert.ok(abiObr.includes("if (status == 7L) { return (long)obr::status::Status::Range; }"), "xattr get/list map legacy 7 to Range");
assert.ok(abiObr.includes("if (flags == 2L && status == -2L) { return (long)obr::status::Status::NoData; }"), "xattr Replace maps a missing attribute to NoData");

/* Kernel statx returns all three timestamps in named metadata slots consumed by ABI. */
const fsmeta = read("ZEROS-PRO/Kernel/Sys/fsmeta.obr");
assert.ok(fsmeta.includes("long atime = 0L;") && fsmeta.includes("long ctime = 0L;"));
assert.ok(fsmeta.includes("memory::store64(atime, home + 1344L);"));
assert.ok(fsmeta.includes("memory::store64(ctime, home + 1408L);"));
assert.ok(abiObr.includes("const long AbiMetaAccessSlot = 1344L;"));
assert.ok(abiObr.includes("const long AbiMetaChangeSlot = 1408L;"));

/* Higher-level modules stay thin over ABI and canonical status. */
const infoObr = read(`${lib}/fs/info.obr`);
assert.ok(infoObr.includes("obr::abi::statInfo(") && infoObr.includes("throw fail.of((obr::status::Status)status);"));
const dirObr = read(`${lib}/fs/directory.obr`);
assert.ok(dirObr.includes("obr::abi::listPage("));
assert.ok(dirObr.includes("entry.name = names[at]") && dirObr.includes("entry.change = fields[at * 8 + 7]"));
const opsObr = read(`${lib}/fs/ops.obr`);
for (const call of ["obr::abi::makeDirectoryContext", "obr::abi::remove", "obr::abi::rename", "obr::abi::chmod", "obr::abi::chown", "obr::abi::setTimes", "obr::abi::access", "obr::abi::chdir", "obr::abi::cwd"]) {
  assert.ok(opsObr.includes(call), `ops delegates ${call}`);
}
const opsMr = read(`${lib}/fs/ops.mr`);
for (const token of [
  "Inherit = 0", "Default = 1", "Explicit = 2",
  "struct DirectoryOptions {", "obr::ops::ContextKind contextKind;",
  "deRfun makeDirectoryWith(string path, obr::ops::DirectoryOptions options): void;",
  "@Fails deRfun makeDirectories(string path): void;",
  "@Fails deRfun makeDirectoriesMode(string path, long mode): void;",
]) {
  assert.ok(opsMr.includes(token), `ops declares directory option ${token}`);
}
assert.ok(opsMr.includes("@Fails deRfun setTimes(string path, long access, long modify): void;"), "ops declares paired millisecond timestamp updates");
assert.ok(abiObr.includes("obr::proc::utime(obr::abi::home(), 1L, 1L, access, modify)"), "setTimes updates both timestamps through service 31");
assert.ok(opsObr.includes("options.mode < 0L || options.mode > 4095L"), "directory mode keeps and validates all 12 bits");
assert.ok(opsObr.includes("obr::info::stat(path)") && opsObr.includes("throw denied;"), "recursive mkdir accepts existing directories without replacing the original failure");
assert.ok(opsObr.includes('built = built + "/" + segment;') && opsObr.includes('path[index] != \'/\''), "recursive mkdir keeps component order instead of lexically erasing dot segments");
assert.ok(read(`${lib}/fs/ops.manifest`).includes("impl info.obr"), "ops manifest links metadata implementation");
assert.ok(opsObr.includes("contextKind == 2L && length(options.context) < 1"), "explicit context must be non-empty");
assert.ok(opsObr.includes("contextKind != 2L && length(options.context) != 0"), "non-explicit context rejects a stray label");
const attrMr = read(`${lib}/fs/attr.mr`);
const attrObr = read(`${lib}/fs/attr.obr`);
for (const token of [
  "SetDefault = 0L", "Create = 1L", "Replace = 2L", "MaxBytes = 4096L",
  "deRfun getBytes(string path, string name): array[long];",
  "deRfun setBytes(string path, string name, array[long] value, long flags): void;",
  "deRfun names(string path): list[string];",
]) {
  assert.ok(attrMr.includes(token), `attr declares ${token}`);
}
assert.ok(attrObr.includes("obr::abi::getContext") && attrObr.includes("obr::abi::setXattr") && attrObr.includes("obr::abi::removeXattr"));
assert.ok(attrObr.includes("obr::abi::getXattr") && attrObr.includes("obr::abi::listXattr"));
assert.ok(attrObr.includes("memory::loadOctet(block + at * 8L) & 255L"), "getBytes normalizes signed octets to 0..255");
assert.ok(attrObr.includes("obr::mem::alloc") && attrObr.includes("obr::mem::free"), "safe xattr values use the public heap");
const attrNames = attrObr.slice(attrObr.indexOf("deRfun obr::attr::names("));
assert.ok(attrNames.indexOf("obr::text::next") >= 0
  && attrNames.indexOf("obr::text::next") < attrNames.indexOf("new list[string]()"),
"names validates malformed input before allocating no-GC result containers");
assert.ok(read(`${lib}/fs/attr.manifest`).includes("impl ../mem/heap.obr"), "attr manifest links the heap implementation");
const watchObr = read(`${lib}/fs/watch.obr`);
assert.ok(watchObr.includes("obr::abi::watchSeq") && watchObr.includes("obr::abi::watchPollAny"));
const processObr = read(`${lib}/proc/process.obr`);
assert.ok(processObr.includes("obr::abi::spawn") && processObr.includes("obr::abi::wait") && processObr.includes("obr::abi::signalAction"));
assert.ok(processObr.includes("obr::process::spawn(") && processObr.includes("obr::process::wait(child)"));
const stampObr = read(`${lib}/time/stamp.obr`);
assert.ok(stampObr.includes("obr::abi::realtime") && stampObr.includes("obr::abi::sleepNanos"));
const cliObr = read(`${lib}/env/cli.obr`);
assert.ok(cliObr.includes("deRfun obr::cli::number(") && cliObr.includes("9223372036854775807L"));
const termioMr = read(`${lib}/term/termio.mr`);
const termioObr = read(`${lib}/term/termio.obr`);
assert.ok(termioObr.includes("obr::abi::termMode") && termioObr.includes("obr::abi::setTermForeground"));
assert.ok(termioMr.includes("@Fails deRfun isTerminal(long fd): boolean;"));
assert.ok(termioMr.includes("@Fails deRfun pathOf(long fd): string;"));
assert.ok(termioObr.includes("obr::abi::termPathAt(fd, &out)"));
const isTerminalBody = termioObr.slice(termioObr.indexOf("deRfun obr::termio::isTerminal("), termioObr.indexOf("deRfun obr::termio::pathOf("));
for (const status of ["NotTerminal", "NoTerminal", "BadHandle", "Invalid"]) {
  assert.ok(isTerminalBody.includes(`obr::status::Status::${status}`), `isTerminal maps ${status} to false`);
}
const pathOfBody = termioObr.slice(termioObr.indexOf("deRfun obr::termio::pathOf("), termioObr.indexOf("deRfun obr::termio::path():"));
assert.equal(pathOfBody.includes("termPath("), false, "pathOf never falls back to the controlling-terminal ABI");

/* Migrated stat command uses the public standard layer and preserves output fields. */
const stat = read("ZEROS-PRO/Resource/Bin/stat.obr");
const statCode = codeOnly(stat);
assert.equal(hasWord(statCode, "home"), false, "stat has no home identifier");
for (const forbidden of ["obr::proc::", "obr.sys.print", "obr::print::", "obr::sys::"]) {
  assert.equal(stat.includes(forbidden), false, `stat does not reference ${forbidden}`);
}
for (const required of [
  "import obr.fs.info;",
  "import obr.sys.status;",
  "import obr.sys.stdout;",
  "import obr.sys.stderr;",
  "import obr.proc.exit;",
  "obr::info::stat(path)",
  "obr::status::reason(code)",
  "obr::stdout::text(body)",
  "obr::stdout::flush()",
  "obr::stderr::line(",
  "obr::exit::once(code)",
  'body = body + "Device: "',
  'body = body + "Inode: "',
  'body = body + "Links: "',
  'body = body + "Context: "',
]) {
  assert.ok(stat.includes(required), `stat uses standard API: ${required}`);
}

/* Migrated mkdir uses the same public directory options, metadata and streams. */
const mkdir = read("ZEROS-PRO/Resource/Bin/mkdir.obr");
const mkdirCode = codeOnly(mkdir);
assert.equal(hasWord(mkdirCode, "home"), false, "mkdir has no home identifier");
for (const forbidden of ["obr::proc::", "obr.sys.print", "obr::print::", "obr::sys::", "MkdirModeTagSlot", "plantPath", "mkdirTag"]) {
  assert.equal(mkdir.includes(forbidden), false, `mkdir does not reference ${forbidden}`);
}
for (const required of [
  "import obr.fs.ops;", "import obr.fs.info;", "import obr.sys.status;",
  "import obr.sys.stdout;", "import obr.sys.stderr;", "import obr.proc.exit;",
  "obr::ops::DirectoryOptions options;", "obr::ops::makeDirectoryWith(path, options)",
  "obr::info::stat(path)", "obr::status::reason(status)", "obr::stdout::flush()",
]) {
  assert.ok(mkdir.includes(required), `mkdir uses standard API: ${required}`);
}
assert.ok(mkdir.includes("options.contextKind = (obr::ops::ContextKind)contextMode;"), "mkdir forwards -Z/--context selections");

/* Library-wide layering sweep: only the private ABI runtime and the small
   legacy ABI compatibility bridge may touch home/window/proc calls. */
const compatWindowModules = new Set([
  `${lib}/abi/core.obr`,
  `${lib}/abi/out.obr`,
  `${lib}/proc/proc.obr`,
  `${lib}/sys/io.obr`,
  `${lib}/sys/print.obr`,
  `${lib}/sys/flow.obr`,
  `${lib}/term/console.obr`,
]);
const walkObr = (dir) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkObr(full));
    else if (entry.name.endsWith(".obr")) out.push(full);
  }
  return out;
};
const libFiles = walkObr(path.join(repo, lib));
assert.ok(libFiles.length >= 150, "library layer populated");
for (const full of libFiles) {
  const rel = path.relative(repo, full).split(path.sep).join("/");
  const source = codeOnly(fs.readFileSync(full, "utf8"));
  assert.equal(source.includes("obr::sys::invoke("), false, `${rel} no longer calls legacy obr.sys.invoke`);
  if (!compatWindowModules.has(rel)) {
    assert.equal(hasWord(source, "home"), false, `${rel} stays home-free`);
    assert.equal(source.includes("obr::proc::"), false, `${rel} stays free of raw home-taking proc calls`);
  }
}
assert.ok(read(`${lib}/sync/lock.obr`).includes("obr::abi::lockAcquire") && read(`${lib}/sync/lock.obr`).includes("obr::abi::lockRelease"));
assert.ok(abiObr.includes("deRfun obr::abi::lockCreate") && abiObr.includes("obr::proc::writeFrom(home, writing, 0L, bits, 1L)"));
assert.ok(abiMr.includes("deRfun syscallRaw(long nr, long a0, long a1, long a2, long a3, long a4, long a5): long;"));

/* Sample commands migrated to the standard layer stay free of home/raw proc/old print. */
for (const [name, imports] of [
  ["true", ["obr.sys.stdout", "obr.sys.stderr", "obr.proc.exit"]],
  ["false", ["obr.sys.stdout", "obr.sys.stderr", "obr.proc.exit"]],
  ["pwd", ["obr.sys.stdout", "obr.sys.stderr", "obr.fs.ops"]],
  ["sleep", ["obr.sys.stdout", "obr.sys.stderr", "obr.time.stamp", "obr.proc.exit"]],
]) {
  const source = read(`ZEROS-PRO/Resource/Bin/${name}.obr`);
  const code = codeOnly(source);
  assert.equal(hasWord(code, "home"), false, `${name} has no home identifier`);
  for (const forbidden of ["obr::proc::", "obr.sys.print", "obr::print::", "obr::sys::"]) {
    assert.equal(source.includes(forbidden), false, `${name} does not reference ${forbidden}`);
  }
  for (const mod of imports) {
    assert.ok(source.includes(`import ${mod};`), `${name} imports ${mod}`);
  }
}

/* Legacy compatibility surface remains present for old binaries and libraries. */
for (const rel of [
  `${lib}/proc/proc.mr`, `${lib}/proc/proc.obr`,
  `${lib}/proc/exit.obr`, `${lib}/fs/fd.obr`, `${lib}/fs/item.obr`,
  `${lib}/fs/dir.obr`, `${lib}/env/args.obr`, `${lib}/env/env.obr`,
  `${lib}/sys/print.obr`, `${lib}/sys/io.obr`,
]) {
  assert.ok(fs.existsSync(path.join(repo, rel)), `legacy compatibility module kept: ${rel}`);
}

/* Process enumeration is a thin public ABI adapter; tail no longer reads the
   legacy task window to implement --pid. */
const processPublicMr = read(`${lib}/proc/process.mr`);
const processInfo = processPublicMr.slice(
  processPublicMr.indexOf("struct ProcessInfo {"),
  processPublicMr.indexOf("/* 当前登记的进程数。"),
);
for (const field of ["pid", "ppid", "uid", "state", "core", "exitCode"]) {
  assert.match(processInfo, new RegExp(`long ${field};`), `ProcessInfo owns ${field}`);
}
for (const declaration of [
  "@Fails deRfun count(): long;",
  "@Fails deRfun at(long index): obr::process::ProcessInfo;",
  "@Fails deRfun find(long pid): obr::process::ProcessInfo;",
  "@Fails deRfun isAlive(long pid): boolean;",
]) {
  assert.ok(processPublicMr.includes(declaration), `process declares ${declaration}`);
}
const processAt = processObr.slice(
  processObr.indexOf("deRfun obr::process::at("),
  processObr.indexOf("@Fails deRfun obr::process::find("),
);
assert.equal((processAt.match(/obr::abi::procRead\(/gu) ?? []).length, 1, "at reads one complete record per call");
assert.ok(processAt.includes("obr::status::Status::Missing"), "at maps an absent record to Missing");
assert.ok(processObr.includes("obr::abi::procCount()"), "process count delegates to procCount");
const processFind = processObr.slice(
  processObr.indexOf("deRfun obr::process::find("),
  processObr.indexOf("@Fails deRfun obr::process::isAlive("),
);
assert.ok(processFind.includes("obr::process::at(index)?") && processFind.includes("info.pid == pid"),
  "find reuses the complete-record adapter and matches the requested pid");
assert.ok(processFind.includes("obr::status::Status::Invalid") && processFind.includes("obr::status::Status::Missing"),
  "find validates pid and reports an absent record");
const processAlive = processObr.slice(
  processObr.indexOf("deRfun obr::process::isAlive("),
  processObr.indexOf("@Fails deRfun obr::process::spawn("),
);
assert.ok(processAlive.includes("obr::process::find(pid)?") && processAlive.includes("info.state != 5L"),
  "isAlive reuses find and treats zombies as dead");
const processTail = codeOnly(read("ZEROS-PRO/Resource/Bin/tail.obr"));
const tailPidAlive = processTail.slice(
  processTail.indexOf("deRfun pidAlive("),
  processTail.indexOf("deRfun sleepFor("),
);
assert.ok(processTail.includes("import obr.proc.process;") && tailPidAlive.includes("obr::process::isAlive(target)"),
  "tail --pid uses the public process API");
assert.equal(tailPidAlive.includes("obr::proc::"), false, "tail --pid does not read legacy proc/task windows");
assert.equal(tailPidAlive.includes("anyPidAlive(home"), false, "tail PID scanning does not thread home through the public query");

console.log("public-stdlib: home-free fs/process/time/terminal/CLI APIs, canonical status mapping, private ABI adapters and stat migration ok");
