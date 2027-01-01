/**
 * Metadata foundation regression:
 * - ZNP2 extended verbs (statx/xattr) frame parsing and replies;
 * - NAS stable dev/ino/nlink/generation, 12-bit modes, setgid/sticky,
 *   security context inheritance and xattr persistence;
 * - ZKABI2 metadata, security policy and file identity during rotation;
 * - shared Unicode width/escape tables and scalar validation.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diagnostic } from './d2-service-semantics.test.mjs';

import {
  NasFrameKindOffer,
  NasStatusOk,
  NasVerbGetxattr,
  NasVerbListxattr,
  NasVerbRemovexattr,
  NasVerbSetxattr,
  NasVerbStatx,
  encodeFrame,
  encodeOfferPayload,
  encodeOfferReply,
  parseOfferRequest,
} from "../ZerOS-PRO/Hardware/Nas/Server/nas-frame.mjs";
import { createStore } from "../ZerOS-PRO/Hardware/Nas/Server/nas-fs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const bytes = (text) => new TextEncoder().encode(text);
const encodedPath = (text) => {
  const raw = Buffer.from(text, "utf8");
  const out = Buffer.alloc(2 + raw.length);
  out.writeUInt16LE(raw.length, 0);
  raw.copy(out, 2);
  return out;
};
const rawOffer = (verb, payload) => {
  const head = Buffer.alloc(8);
  head[0] = verb;
  head[1] = 0;
  return Buffer.concat([head, payload]);
};
const offerRequest = (verb, payload) => encodeOfferPayload(320, rawOffer(verb, payload));

/* ---------- 1. ZNP2 frame verbs and reply layouts ---------- */

{
  const parsedStatx = parseOfferRequest(rawOffer(NasVerbStatx, encodedPath("/tmp/a")), 320);
  assert.equal(parsedStatx.status, NasStatusOk);
  assert.equal(parsedStatx.request.op, "statx");
  assert.equal(parsedStatx.request.path, "/tmp/a");

  const statxReply = encodeOfferReply(NasVerbStatx, {
    kind: 1,
    size: 123,
    mtimeNs: 1700000000000000000n,
    mode: 0o4755,
    uid: 1000,
    gid: 1001,
    dev: 2,
    ino: 0x123456789,
    nlink: 3,
    generation: 7,
    context: "system_u:object_r:tmp_t:s0",
  });
  assert.equal(statxReply.length, 320);
  assert.equal(statxReply[0], 1);
  assert.equal(statxReply.readBigUInt64LE(8), 123n);
  assert.equal(statxReply.readBigInt64LE(16), 1700000000000000000n);
  assert.equal(statxReply.readUInt32LE(24), 0o4755);
  assert.equal(statxReply.readUInt32LE(28), 1000);
  assert.equal(statxReply.readUInt32LE(32), 1001);
  assert.equal(statxReply.readUInt32LE(36), 2);
  assert.equal(statxReply.readBigUInt64LE(40), 0x123456789n);
  assert.equal(statxReply.readUInt32LE(48), 3);
  assert.equal(statxReply.readBigUInt64LE(52), 7n);
  const ctxLen = statxReply.readUInt16LE(60);
  assert.equal(statxReply.subarray(64, 64 + ctxLen).toString("utf8"), "system_u:object_r:tmp_t:s0");

  const setx = parseOfferRequest(
    rawOffer(NasVerbSetxattr, Buffer.concat([encodedPath("/tmp/a"), encodedPath("user.k"), bytes("value")])),
    0,
  );
  assert.equal(setx.status, NasStatusOk);
  assert.equal(setx.request.op, "setxattr");
  assert.equal(setx.request.path, "/tmp/a");
  assert.equal(setx.request.name, "user.k");
  assert.equal(Buffer.from(setx.request.dataBytes).toString("utf8"), "value");

  const getx = parseOfferRequest(
    rawOffer(NasVerbGetxattr, Buffer.concat([encodedPath("/tmp/a"), encodedPath("user.k")])),
    64,
  );
  assert.equal(getx.status, NasStatusOk);
  assert.equal(getx.request.op, "getxattr");
  assert.equal(getx.request.name, "user.k");

  const listx = parseOfferRequest(rawOffer(NasVerbListxattr, encodedPath("/tmp/a")), 64);
  assert.equal(listx.status, NasStatusOk);
  assert.equal(listx.request.op, "listxattr");

  const removex = parseOfferRequest(
    rawOffer(NasVerbRemovexattr, Buffer.concat([encodedPath("/tmp/a"), encodedPath("user.k")])),
    0,
  );
  assert.equal(removex.status, NasStatusOk);
  assert.equal(removex.request.op, "removexattr");

  assert.equal(Buffer.from(encodeOfferReply(NasVerbGetxattr, { dataBytes: bytes("abc") })).toString("utf8"), "abc");
  assert.equal(encodeOfferReply(NasVerbSetxattr, {}).length, 0);
  assert.equal(encodeOfferReply(NasVerbRemovexattr, {}).length, 0);

  /* The OFFER envelope still carries the new verbs with status 0. */
  const frame = encodeFrame(NasFrameKindOffer, 1n, offerRequest(NasVerbStatx, encodedPath("/")));
  assert.ok(frame.length > 8);
}

/* ---------- 2. NAS metadata store semantics ---------- */

{
  const parent = process.env.KERNEL_TEST_OUTPUT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, "zeros-meta-foundation-"));
  try {
    const store = createStore(root);
    assert.equal((await store.call({ op: "mkdir", path: "/dir" })).status, 0);

    /* Stable identity: rename keeps dev/ino, remove/recreate gets a new inode. */
    const created = await store.call({ op: "open", path: "/dir/file.txt", mode: 1 });
    assert.equal(created.status, 0);
    await store.call({ op: "close", handle: created.handle });
    const first = await store.call({ op: "statx", path: "/dir/file.txt" });
    assert.equal(first.status, 0);
    assert.equal(first.dev, 2);
    assert.ok(first.ino > 0);
    assert.equal(first.nlink, 1);
    assert.equal((await store.call({ op: "rename", from: "/dir/file.txt", to: "/dir/moved.txt" })).status, 0);
    const moved = await store.call({ op: "statx", path: "/dir/moved.txt" });
    assert.equal(moved.status, 0);
    assert.equal(moved.ino, first.ino, "rename must preserve inode");
    assert.equal(moved.dev, first.dev, "rename must preserve device");
    assert.equal((await store.call({ op: "remove", path: "/dir/moved.txt" })).status, 0);
    const again = await store.call({ op: "open", path: "/dir/moved.txt", mode: 1 });
    assert.equal(again.status, 0);
    await store.call({ op: "close", handle: again.handle });
    const second = await store.call({ op: "statx", path: "/dir/moved.txt" });
    assert.equal(second.status, 0);
    assert.ok(second.ino > moved.ino, "deleted inode must not be reused");

    /* Directory nlink reflects child directories. */
    assert.equal((await store.call({ op: "mkdir", path: "/dir/sub" })).status, 0);
    const dirStat = await store.call({ op: "statx", path: "/dir" });
    assert.equal(dirStat.kind, 2);
    assert.equal(dirStat.nlink, 3);

    /* Complete 12-bit mode and sticky/setgid preservation. */
    assert.equal((await store.call({ op: "setmeta", path: "/dir", mode: 0o3775, uid: 7, gid: 1000, modified: 0 })).status, 0);
    const fullMode = await store.call({ op: "statx", path: "/dir" });
    assert.equal(fullMode.mode, 0o3775, "setuid/setgid/sticky bits must survive statx");
    assert.equal(fullMode.uid, 7);
    assert.equal(fullMode.gid, 1000);

    /* setgid directory inheritance for mkdir and new files. */
    assert.equal((await store.call({ op: "setmeta", path: "/dir", mode: 0o2775, uid: 0, gid: 1000, modified: 0 })).status, 0);
    const sub = await store.call({ op: "statx", path: "/dir/sub" });
    assert.equal(sub.kind, 2);
    /* /dir/sub was created before setgid; create a fresh child after it. */
    assert.equal((await store.call({ op: "mkdir", path: "/dir/sg" })).status, 0);
    const sgDir = await store.call({ op: "statx", path: "/dir/sg" });
    assert.equal(sgDir.mode & 0o2000, 0o2000, "mkdir inherits setgid bit");
    assert.equal(sgDir.gid, 1000, "mkdir inherits setgid group");
    const made = await store.call({ op: "open", path: "/dir/sg/new.txt", mode: 1 });
    assert.equal(made.status, 0);
    await store.call({ op: "close", handle: made.handle });
    const newFile = await store.call({ op: "statx", path: "/dir/sg/new.txt" });
    assert.equal(newFile.mode, 0o600, "new file starts at 0600");
    assert.equal(newFile.gid, 1000, "new file inherits setgid group");

    /* xattr roundtrip, flags, list and generation advancement. */
    const before = await store.call({ op: "statx", path: "/dir/sg/new.txt" });
    assert.equal((await store.call({
      op: "setxattr", path: "/dir/sg/new.txt", name: "user.note", dataBytes: bytes("hello"),
    })).status, 0);
    const got = await store.call({ op: "getxattr", path: "/dir/sg/new.txt", name: "user.note" });
    assert.equal(got.status, 0);
    assert.equal(Buffer.from(got.dataBytes).toString("utf8"), "hello");
    const listed = await store.call({ op: "listxattr", path: "/dir/sg/new.txt" });
    assert.equal(listed.status, 0);
    assert.ok(Buffer.from(listed.dataBytes).toString("utf8").split("\0").includes("user.note"));
    const afterSet = await store.call({ op: "statx", path: "/dir/sg/new.txt" });
    assert.equal(afterSet.generation, before.generation + 1, "setxattr bumps generation");
    assert.equal((await store.call({
      op: "setxattr", path: "/dir/sg/new.txt", name: "badname", dataBytes: bytes("x"),
    })).status, 13);
    assert.equal((await store.call({ op: "getxattr", path: "/dir/sg/new.txt", name: "user.absent" })).status, 2);
    assert.equal((await store.call({ op: "removexattr", path: "/dir/sg/new.txt", name: "user.note" })).status, 0);
    assert.equal((await store.call({ op: "getxattr", path: "/dir/sg/new.txt", name: "user.note" })).status, 2);

    /* Explicit security label updates default context and children inherit it. */
    assert.equal((await store.call({
      op: "setxattr", path: "/dir", name: "security.selinux", dataBytes: bytes("user_u:object_r:user_home_t:s0"),
    })).status, 0);
    const relabeled = await store.call({ op: "statx", path: "/dir" });
    assert.equal(relabeled.context, "user_u:object_r:user_home_t:s0");
    for (const invalid of ["", "bad\0label", "user_u:object_r:secret\n_t", "x".repeat(256)]) {
      assert.equal((await store.call({ op: "setxattr", path: "/dir", name: "security.selinux", dataBytes: bytes(invalid) })).status, 13);
    }
    assert.equal((await store.call({ op: "removexattr", path: "/dir", name: "security.selinux" })).status, 13);
    const unchanged = await store.call({ op: "statx", path: "/dir" });
    assert.equal(unchanged.context, relabeled.context);
    assert.equal(unchanged.generation, relabeled.generation, "rejected label operations do not alter metadata");
    assert.equal((await store.call({ op: "mkdir", path: "/dir/inherit" })).status, 0);
    const inherited = await store.call({ op: "statx", path: "/dir/inherit" });
    assert.equal(inherited.context, "user_u:object_r:user_home_t:s0", "children inherit relabeled default context");
    assert.equal((await store.call({
      op: "setxattr", path: "/dir", name: "security.selinux_default", dataBytes: bytes("system_u:object_r:default_t:s0"),
    })).status, 0);
    assert.equal((await store.call({ op: "mkdir", path: "/dir/deftest" })).status, 0);
    const made2 = await store.call({ op: "open", path: "/dir/deftest/child.txt", mode: 1 });
    assert.equal(made2.status, 0);
    await store.call({ op: "close", handle: made2.handle });
    const defaultInherited = await store.call({ op: "statx", path: "/dir/deftest/child.txt" });
    assert.equal(defaultInherited.context, "system_u:object_r:default_t:s0", "explicit default context inherited");
    const binary = Buffer.from([0, 0xff, 0x80, 0, 42]);
    assert.equal((await store.call({ op: "setxattr", path: "/dir/deftest/child.txt", name: "user.binary", dataBytes: binary })).status, 0);

    /* Metadata sidecar persists across store reopen. */
    const reopen = createStore(root);
    const persisted = await reopen.call({ op: "statx", path: "/dir/deftest/child.txt" });
    assert.equal(persisted.status, 0);
    assert.equal(persisted.ino, defaultInherited.ino);
    assert.equal(persisted.context, "system_u:object_r:default_t:s0");
    assert.equal(persisted.defaultContext, undefined); /* not a public statx field */
    const restored = await reopen.call({ op: "getxattr", path: "/dir/deftest/child.txt", name: "user.binary" });
    assert.equal(restored.status, 0);
    assert.deepEqual(Buffer.from(restored.dataBytes), binary);

    const updated = await reopen.call({ op: "setmeta", path: "/dir", mode: 0o1755, uid: 0, gid: 0, modified: 0 });
    assert.equal(updated.status, 0);
    assert.equal((await reopen.call({ op: "statx", path: "/dir" })).mode, 0o1755);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ---------- 3. Kernel metadata, security and watch wiring ---------- */

{
  const plan = read("Toolchain/Build/Plan.mjs");
  const kabi = read("ZerOS-PRO/Kernel/Sys/kabi.obr");
  const kabifs = read("ZerOS-PRO/Kernel/Sys/kabifs.obr");
  const attrs = read("ZerOS-PRO/Kernel/Sys/kabimetaattr.obr");
  const pathOps = read("ZerOS-PRO/Kernel/Sys/kabimetapath.obr");
  const meta = read("ZerOS-PRO/Kernel/Sys/fsmeta.obr");
  const nasfd = read("ZerOS-PRO/Kernel/Fs/nasfd.obr");
  const abiCore = read("Compiler/ObrCompiler/lib/obr/abi/core.obr");
  const perm = read("ZerOS-PRO/Kernel/Fs/vfs/Perm.obr");
  const node = read("ZerOS-PRO/Kernel/Fs/vfs/Node.obr");
  const tail = read("ZerOS-PRO/Resource/Bin/tail.obr");

  assert.ok(plan.includes("security.obr") && plan.includes("fsmeta.obr"), "Plan links kernel security/fsmeta modules");
  assert.match(kabi, /return kabiFs\(pid, op, sq, input, room, buf, used\)/);
  assert.ok(plan.includes("path.join(kernel, \"Fs\", \"vfs\")"), "kernel include path exposes vfs headers to object compilation");

  await diagnostic('labelcheck', ['Sys/security', 'Mm/arena']);
  assert.match(kabifs, /op == 32L[^]*?mode > 4095L[^]*?nasfdMkdirPath\(path, mode, 0L, 0L\)/);
  assert.match(nasfd, /deRfun nasfdMkdirPath\([^]*?contextBytes > 0L[^]*?procCap\(pid, SecurityCap\) != 1L[^]*?securityValidRaw[^]*?nasfdCreateParent\(counted, pid\)[^]*?mode = mode & ~procUmask\(pid, 0L, 0L\)[^]*?obr::nas::makeDirectoryOwnedAt\(counted, mode, procEuid\(pid\), procEgid\(pid\), context, contextBytes\)[^]*?auditAppend\(pid, 15L, 0L, mode, status\)[^]*?if \(status == 0L\) \{ fsEventCounted\(counted, FsEventCreate\);/);
  assert.doesNotMatch(nasfd, /obr::nas::(?:mkdirAt|metaAt)\(/, 'creation and labeling must be a single operation');
  assert.match(kabifs, /nasPathUnderEtc\(counted\)[^]*?procCap\(pid, CapFsEtc\) != 1L[^]*?obr::nas::statxAt[^]*?procFileDenied\(pid, counted, dev, ino, node\)/);
  assert.match(kabifs, /procEuid\(pid\) != owner && procCap\(pid, CapFowner\) != 1L[^]*?procCap\(pid, CapChown\) != 1L[^]*?mode & 3072L[^]*?obr::nas::setmetaAt[^]*?fsEventCounted\(counted, FsEventAttrib\)/);
  assert.match(attrs, /privileged = procCap\(pid, SecurityCap\) == 1L[^]*?scope == 2L && !privileged[^]*?label && write && !privileged[^]*?securityValidRaw[^]*?fmGuard\(pid, path, write \? 2L : 4L/);
  assert.match(pathOps, /fmMkdir\([^]*?procCap\(pid, SecurityCap\) != 1L[^]*?securityValidRaw[^]*?fmGuard\([^]*?kabiExpired\(sq\)[^]*?nasfdMkdirPath\(path \+ 8L, mode, context, bytes\)/);
  assert.match(meta, /fmWatch\([^]*?current - seq > FmEvents[^]*?fmGuard\(pid, path, 4L[^]*?fsEventPoll\(seq, name\)[^]*?fmVisible\(pid, change.path/);
  assert.match(read("Compiler/ObrCompiler/lib/obr/fs/dir.obr"),
    /obr::dir::make\(string path\)[^{]*\{\s*long status = obr::abi::makeDirectory\(path, 493L, 1L\);/);
  assert.match(abiCore, /makeDirectory\(string path, long mode, long hasMode\)[^{]*\{\s*return obr::abi::makeDirectoryContext\(path, mode, hasMode, "", 0L\);/);
  assert.match(abiCore, /makeDirectoryContext\(string path[^]*?kabiPathVoid\(32L, path,/);
  assert.ok(perm.includes("deRfun nasStickyDenied("), "sticky deletion policy present");
  assert.ok(node.includes("createdMode = createdMode | 1024L;"), "setgid directory inheritance in VFS");
  assert.ok(node.includes("fsEventString(oldPath, 2L)") && node.includes("fsEventString(newPath, 5L)"), "rename emits watch events");

  assert.match(tail, /obr::abi::statHandle\(fd, &meta\)[^]*?fstatFd\(fd, &newSize, &newMode, &newMtime, &newDev, &newIno\)[^]*?f\.ino != newIno \|\| f\.dev != newDev/);
  assert.match(tail, /obr::rest::span\(waitMillis \/ 1000L,[^]*?obr::stdout::flush\(\) != 0L[^]*?sleepInterval\(\s*sleepSec, sleepNanos\)/);

  const protocolDoc = read("Documents/Protocol/PhysicalHardware/Nas/ZNP2.md");
  const registry = read("Documents/Protocol/PhysicalHardware/Nas/NPOperationRegistry.md");
  const index = read("Documents/Protocol/PhysicalHardware/Nas/NPOperationIndex.md");
  const schema = JSON.parse(read("Documents/Protocol/PhysicalHardware/Nas/ZNP2.schema.json"));
  const operationRows = schema.tables.find((table) => table.name === "NPOperation").rows;
  for (const [code, name] of [[15, "stat64"], [16, "write64"], [17, "statx"], [18, "getxattr"], [19, "setxattr"], [20, "listxattr"], [21, "removexattr"]]) {
    assert.ok(operationRows.some((row) => row.code === code && row.name === name), `schema operation ${String(code)} ${name}`);
    assert.ok(registry.includes(`<a id="n${String(code)}"></a>${String(code)}|\`${name}\`|`), `registry operation ${name}`);
    assert.ok(index.includes(`[${name} · ${String(code)}]`), `index operation ${name}`);
  }
  assert.ok(protocolDoc.includes("statx") && protocolDoc.includes("扩展属性"), "ZNP2 body documents metadata extension");
}

/* ---------- 4. Shared text width/escape library ---------- */

{
  const width = read("Compiler/ObrCompiler/lib/obr/text/width.obr");
  const escape = read("Compiler/ObrCompiler/lib/obr/text/escape.obr");
  const wc = read("ZerOS-PRO/Resource/Bin/wc.obr");
  const echo = read("ZerOS-PRO/Resource/Bin/echo.obr");
  const printfBin = read("ZerOS-PRO/Resource/Bin/printf.obr");

  assert.ok(width.includes("deRfun obr::width::scalar") && width.includes("deRfun obr::width::tab"), "width library public API");
  assert.ok(width.includes("4e00") && width.includes("200b"), "width table covers CJK and zero-width ranges");
  assert.ok(width.includes("RangeCount") || width.includes("range"), "range-compressed width table");
  assert.ok(escape.includes("1114111L") && escape.includes("55296L") && escape.includes("57343L"), "escape rejects out-of-range and surrogates");
  assert.ok(escape.includes("esc == 69L") && escape.includes("esc == 120L") && escape.includes("esc == 117L") && escape.includes("esc == 85L"), "escape parses E/x/u/U");
  assert.ok(wc.includes("obr::width::scalar") && wc.includes("obr::width::tab"), "wc uses shared width");
  assert.ok(echo.includes("deRfun echoWord(") && echo.includes("deRfun echoHexDigit(") && echo.includes("deRfun echoOctal(")
    && echo.includes("deRfun echoPosix("), "echo implements the GNU 8.32 byte-level option/escape parser");
  assert.equal(echo.includes("obr::escape::parse"), false, "echo does not inherit printf-only \\u/\\U/\\E escapes");
  assert.ok(printfBin.includes("obr::escape::parse"), "printf uses shared escape");
}

console.log("metadata-foundation: ZNP2 statx/xattr frames + NAS stable identity/12-bit modes/context/xattr + kernel policy/watch/tail + shared width/escape ok");
