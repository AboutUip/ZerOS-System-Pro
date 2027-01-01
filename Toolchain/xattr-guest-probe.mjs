/* Boot the production ZBIN probe in an isolated copy of an explicitly provided guest. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedGuestRoot, requireGuestImages } from "./i1-guest-root.mjs";
import { stdlibTest } from "./stdlib-test-runtime.mjs";
import { seedVolumeMeta } from "../ZerOS-PRO/Hardware/Nas/Server/provision.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const sourceRoot = isolatedGuestRoot(repo);
requireGuestImages(sourceRoot, ["/kernel/start", "/os/sh", "/bin/term", "/lib/obr.sys.print.zdll"]);
const { stage, withBrowser } = await import("./terminal-browser.mjs");
const { work, compile } = await stdlibTest("xattr-guest");

const probeSource = `#VERSION 2
import obr.fs.attr;
import obr.mem.heap;
import obr.sys.stdout;
import obr.proc.exit;
import obr.text.num;
import obr.fs.stream;
import obr.abi.core;

const string Target = "/temp/xattr-guest-target";

deRfun finish(long code): int {
  string result = code == 0L ? "XATTR_GUEST_OK\\n" : "XATTR_GUEST_FAIL " + obr::num::text(code) + "\\n";
  long receipt = obr::stream::open("/tmp/xattr-guest-result", obr::stream::OpenWrite);
  if (receipt >= 0L) { obr::stream::writeText(receipt, result); obr::stream::close(receipt); }
  obr::stdout::text(result);
  obr::stdout::flush();
  obr::exit::once(code);
  return 0;
}

deRfun main(): int {
  try {
    int files = fileOperations();
    if (files != 0) { return finish((long)files); }
    list[string] initial = obr::attr::names(Target);
    for (string name in initial) {
      if (name == "user.z_empty" || name == "user.z_binary" || name == "user.z_big") { return finish(10); }
    }

    array[long] empty = new array[long](0);
    obr::attr::setBytes(Target, "user.z_empty", empty, obr::attr::Create);
    array[long] emptyGot = obr::attr::getBytes(Target, "user.z_empty");
    if (length(emptyGot) != 0) { return finish(11); }

    array[long] binary = new array[long](5);
    binary[0] = 0L; binary[1] = 255L; binary[2] = 128L; binary[3] = 0L; binary[4] = 65L;
    obr::attr::setBytes(Target, "user.z_binary", binary, obr::attr::Create);
    array[long] binaryGot = obr::attr::getBytes(Target, "user.z_binary");
    if (length(binaryGot) != 5 || binaryGot[0] != 0L || binaryGot[1] != 255L
      || binaryGot[2] != 128L || binaryGot[3] != 0L || binaryGot[4] != 65L) { return finish(12); }

    array[long] big = new array[long](4096);
    int index = 0;
    while (index < 4096) { big[index] = (long)(index % 256); index = index + 1; }
    obr::attr::setBytes(Target, "user.z_big", big, obr::attr::Create);
    array[long] bigGot = obr::attr::getBytes(Target, "user.z_big");
    if (length(bigGot) != 4096) { return finish(13); }
    index = 0;
    while (index < 4096) {
      if (bigGot[index] != (long)(index % 256)) { return finish(14); }
      index = index + 1;
    }

    try {
      obr::attr::setBytes(Target, "user.z_binary", binary, obr::attr::Create);
      return finish(20);
    } catch (fail e) {
      if (e.code != -17L) { return finish(21); }
    }

    array[long] replacement = new array[long](3);
    replacement[0] = 9L; replacement[1] = 0L; replacement[2] = 254L;
    obr::attr::setBytes(Target, "user.z_binary", replacement, obr::attr::Replace);
    binaryGot = obr::attr::getBytes(Target, "user.z_binary");
    if (length(binaryGot) != 3 || binaryGot[0] != 9L || binaryGot[1] != 0L || binaryGot[2] != 254L) {
      return finish(22);
    }

    try {
      obr::attr::setBytes(Target, "user.z_absent", replacement, obr::attr::Replace);
      return finish(23);
    } catch (fail e) {
      if (e.code != -61L) { return finish(24); }
    }
    try {
      obr::attr::setBytes("/temp/xattr-no-such-file", "user.z_absent", replacement, obr::attr::Replace);
      return finish(25);
    } catch (fail e) {
      if (e.code != -2L) { return finish(26); }
    }
    try {
      array[long] absent = obr::attr::getBytes(Target, "user.z_absent");
      return finish(27);
    } catch (fail e) {
      if (e.code != -61L) { return finish(28); }
    }
    try {
      obr::attr::setBytes(Target, "user.z_binary", replacement, 3L);
      return finish(29);
    } catch (fail e) {
      if (e.code != -22L) { return finish(30); }
    }

    long raw = obr::mem::alloc(8L);
    if (raw == 0L) { return finish(31); }
    long got = 99L;
    try {
      obr::attr::getXattr(Target, "user.z_binary", raw, 1L, got);
      obr::mem::free(raw, 8L);
      return finish(32);
    } catch (fail e) {
      if (e.code != -34L) { obr::mem::free(raw, 8L); return finish(33); }
    }
    try {
      obr::attr::listXattr(Target, raw, 1L, got);
      obr::mem::free(raw, 8L);
      return finish(34);
    } catch (fail e) {
      if (e.code != -34L) { obr::mem::free(raw, 8L); return finish(35); }
    }
    if (obr::mem::free(raw, 8L) != 0L) { return finish(36); }

    list[string] names = obr::attr::names(Target);
    long foundEmpty = 0L; long foundBinary = 0L; long foundBig = 0L;
    int at = 0;
    while (at < length(names)) {
      if (names[at] == "user.z_empty") { foundEmpty = 1L; }
      if (names[at] == "user.z_binary") { foundBinary = 1L; }
      if (names[at] == "user.z_big") { foundBig = 1L; }
      at = at + 1;
    }
    if (foundEmpty != 1L || foundBinary != 1L || foundBig != 1L) { return finish(40); }

    obr::attr::removeXattr(Target, "user.z_binary");
    try {
      binaryGot = obr::attr::getBytes(Target, "user.z_binary");
      return finish(41);
    } catch (fail e) {
      if (e.code != -61L) { return finish(42); }
    }
    try {
      obr::attr::removeXattr(Target, "user.z_binary");
      return finish(43);
    } catch (fail e) {
      if (e.code != -61L) { return finish(44); }
    }
    obr::attr::removeXattr(Target, "user.z_empty");
    obr::attr::removeXattr(Target, "user.z_big");
    return finish(0);
  } catch (fail e) {
    return finish(100L - e.code);
  }
}

deRfun fileOperations(): int {
  obr::abi::ExtendedMeta before;
  if (obr::abi::statExtended(-1L, Target, &before) != 0L || before.basic.kind != 1L) return 51;
  long fd = obr::abi::openAt(-1L, Target, 1L);
  if (fd < 0L) return 52;
  if (obr::abi::descriptorFlags(fd, 1L) != 0L || obr::abi::descriptorFlags(fd, 0L) != 1L) return 53;
  if (obr::abi::updateMetadata(fd, 24L, 0L, 0L, 0L, 1704067200000000000L, 1704067200123000000L, "") != 0L) return 54;
  obr::abi::ExtendedMeta after;
  if (obr::abi::statExtended(fd, "", &after) != 0L || after.basic.object != before.basic.object
      || after.basic.modified != 1704067200123000000L || after.accessed != 1704067200000000000L
      || after.basic.mode != before.basic.mode || after.basic.uid != before.basic.uid || after.basic.gid != before.basic.gid) return 55;
  if (obr::abi::openAt(fd, "child", 1L) != -20L) return 56;
  if (obr::stream::close(fd) != 0L || obr::abi::descriptorFlags(fd, 0L) >= 0L) return 57;
  long seq = obr::abi::watchSeq();
  if (seq < 0L) return 58;
  string from = "/temp/rename-check";
  string to = "/temp/renamed";
  fd = obr::abi::openAt(-1L, from, 22L);
  if (fd < 0L || obr::stream::writeText(fd, "rename-check") != 12L) return 59;
  if (obr::abi::renameChecked(from, Target, 5L, 0L, 0L) != -17L
      || obr::abi::renameChecked(from, Target, 6L, before.basic.object, -3L) != -116L) return 60;
  if (obr::abi::renameChecked(from, to, 5L, 0L, 0L) != 0L) return 61;
  if (obr::abi::statExtended(fd, "", &before) != 0L || obr::abi::statExtended(-1L, to, &after) != 0L
      || before.basic.object != after.basic.object || after.basic.size != 12L) return 62;
  if (obr::stream::close(fd) != 0L || obr::abi::watchPoll(seq, to) <= seq) return 63;
  long directory = obr::abi::openAt(-1L, "/temp", 1L);
  if (directory < 0L) return 64;
  long child = obr::abi::openAt(directory, "renamed", 1L);
  if (child < 0L || obr::abi::statExtended(child, "", &before) != 0L || before.basic.object != after.basic.object) return 65;
  if (obr::stream::close(child) != 0L || obr::stream::close(directory) != 0L) return 66;
  string label = "";
  if (obr::abi::getContext(Target, &label) != 0L || length(label) == 0) return 67;
  if (obr::abi::setContext(Target, label) != 0L) return 68;
  string labeled = "/temp/labeled";
  if (obr::abi::makeDirectoryContext(labeled, 448L, 1L, label, 2L) != 0L) return 69;
  if (obr::abi::statExtended(-1L, labeled, &after) != 0L || after.basic.kind != 2L
      || after.basic.mode != 448L || after.context != label) return 70;
  if (obr::abi::makeDirectoryContext(labeled, 448L, 1L, label, 2L) != -17L) return 71;
  return 0;
}
`;

try {
  const root = stage({ workspace: work });
  const bin = path.join(root, "bin", "xattr-guest-probe");
  fs.writeFileSync(bin, compile("xattr-guest-probe", probeSource), { flag: "wx" });
  fs.writeFileSync(path.join(root, "temp", "xattr-guest-target"), "xattr guest fixture", { flag: "wx" });
  fs.writeFileSync(path.join(root, "etc", "init.conf"),
    "[xattr-guest-probe]\nexec=/bin/xattr-guest-probe\nuser=0\ngroup=0\nconsole=1\nrestart=never\nenabled=yes\n");
  seedVolumeMeta(root);
  const evidence = path.join(root, "tmp", "xattr-guest-result");
  const receipt = () => fs.readFileSync(evidence, { encoding: "utf8", flag: "r" });
  await withBrowser(async () => {
    assert.equal(receipt().trim(), "XATTR_GUEST_OK");
  }, { workspace: work, isolatedPorts: true, software: true, boot: () => fs.existsSync(evidence) && receipt().endsWith("\n") });
  console.log("xattr-guest-probe: real isolated guest passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
