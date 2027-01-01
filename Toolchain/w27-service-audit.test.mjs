/**
 * W27 D2 service audit:
 * - no host pseudo-dispatch fast path answers user syscalls/services; every
 *   user svc goes through the real guest kernel supervisor gate;
 * - CPU publishes the SQ and notifies the supervisor with the core ordinal;
 * - sync/async I/O parity fixes: explicit forward offset on static VFS files,
 *   descriptor errors and deterministic validation order;
 * - whole-range user validation precedes batch copies;
 * - static VFS reads, pipe payload pack/unpack and console printable
 *   copies use bulk moves/spread where safe;
 * - login session per-uid capacity follows console capacity (>= 8), not 4.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");

const cpuRuntime = read("ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const coreDispatch = read("ZerOS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");
const job = read("ZerOS-PRO/Kernel/Sys/kabijob.obr");
const dispatch = read("ZerOS-PRO/Kernel/Sys/dispatch.obr");
const kabi = read("ZerOS-PRO/Kernel/Sys/kabi.obr");
const files = read("ZerOS-PRO/Kernel/Sys/kabifs.obr");
const metadata = read("ZerOS-PRO/Kernel/Sys/kabimetaobject.obr");
const fd = read("ZerOS-PRO/Kernel/Fs/fd.obr");
const pipe = read("ZerOS-PRO/Kernel/Fs/pipe.obr");
const consoleSource = read("ZerOS-PRO/Kernel/Fs/console.obr");
const node = read("ZerOS-PRO/Kernel/Fs/vfs/Node.obr");
const session = read("ZerOS-PRO/Kernel/Sys/session.obr");
const sessionMr = read("ZerOS-PRO/Kernel/Sys/session.mr");
const auth = read("ZerOS-PRO/Kernel/Sys/auth.obr");

/* 1. No host pseudo-dispatch / cache-only fast path for user services. */
for (const banned of [
  "fastSvcTry",
  "FastSvcCacheBaseBits",
  "FastSvcCacheBaseBytes",
  "FastSvcMagic",
  "fastSvcIdentity",
  "fastSvcSignal",
  "fastSvcShared",
  "fastSvcView",
  "fastPromptSeen",
  "fastSvcForgetCore",
  "fastSvcReplyDelivered",
  "fast-init",
  'kind: "fast-init"',
]) {
  assert.ok(!cpuRuntime.includes(banned), `CpuRuntime has no host fast-svc residue: ${banned}`);
}
for (const banned of [
  "absorbFastSvc",
  "fastShared",
  "fast-init",
  'kind === "fast-init"',
]) {
  assert.ok(!coreDispatch.includes(banned), `CoreDispatch has no host pseudo-dispatch residue: ${banned}`);
}
assert.ok(!/declaredCoreCount.*fastSvc|fastSvc.*declaredCoreCount/su.test(cpuRuntime), "no per-core fast service cache");
assert.match(cpuRuntime, /publishRequest\(image, task, pending\)[\s\S]*pending.phase = "waiting";[\s\S]*pass\(ordinal, gate, BigInt\(ordinal\) << 32n\);/);
assert.match(cpuRuntime, /wireLeases\(pending\)\.every[\s\S]*?ordinaryRam\(item.address, item.length\)[\s\S]*?publishWords\(pending.envelopeAddress, pending.header\)/);
assert.match(dispatch, /deRfun dispatchUser\(long core\)[\s\S]*long sq = obr::os::request\(core\);[\s\S]*long status = kabiDispatch\(core, pid, sq\);/);
assert.match(kabi, /procByCore\(core\) != pid[\s\S]*kabiSpan\(sq \+ 48L\)[\s\S]*kabiSpan\(sq \+ 64L\)[\s\S]*kabiRun\(core, pid, sq/);
assert.ok(!cpuRuntime.includes("deliverReply = { register: step.Destination, value: fast.value };"), "no host-side svc reply shortcut");
assert.ok(!cpuRuntime.includes("service === 36n"), "host never answers command marker 36 directly");
assert.ok(!cpuRuntime.includes("(service & 0xffffn) === 35n"), "host never answers prompt marker 35 directly");

/* Kernel owns identity, signal state and the session handoff. */
assert.match(kabi, /procRuntimeTid\(pid, core\)[\s\S]*procPpid\(pid\)[\s\S]*procUid\(pid\)[\s\S]*procGid\(pid\)/);
assert.match(job, /deRfun kabiSignalState\([\s\S]*procSignalPending\(pid\)/);
assert.match(job, /input != header[\s\S]*room < need[\s\S]*kabiExpired\(sq\)[\s\S]*sessionStreams\(pid, op, buf, input,/);
assert.ok(dispatch.includes("long result = dispatchUser(core);"), "kernel dispatch loop receives user notifications by core");
assert.ok(cpuRuntime.includes("function releaseDropGateService(ordinal: number): void"), "host drops stale gate requests when releasing a core");
assert.ok(cpuRuntime.includes("releaseDropGateService(to);") && cpuRuntime.includes("releaseDropGateService(target);"),
  "native and interpreted release paths both drop stale gate requests");

/* 2. Sync/async service semantics parity. */
assert.ok(fd.includes("vfsKind(tableOfd[ofd].node) == 2L"), "explicit async offset applies to VFS normal files (kind 2)");
assert.ok(!fd.includes("vfsKind(tableOfd[ofd].node) == 1L"), "VFS normal file offset no longer checks directory kind 1");
assert.ok(fd.includes("if (count == 0L) {\n    return fdReadUser(table, fd, address, 0L);\n  }"));
assert.ok(fd.includes("if (count == 0L) {\n    return fdWriteUser(table, fd, address, 0L);\n  }"));
assert.ok(fd.includes("if (openFlags < 0L || openFlags > 3L || openFlags == 1L || openFlags == 3L) {\n    return -9L;\n  }"));
assert.ok(fd.includes("if (openFlags < 0L || openFlags > 3L || openFlags == 0L) {\n    return -9L;\n  }"));

// Both counted open requests validate flags, path bytes, traversal and access
// through the same handler. A relative open also validates the directory FD.
assert.match(kabi, /else if \(op == 5L\) \{\s*long bytes = input - header;\s*kabiCopy\(sq \+ 48L, header, buf, bytes, false\);\s*if \(kabiExpired\(sq\)\) \{ return 13L; \}\s*long handle = kabiOpenAt\(pid, -1L, arg, buf, bytes\);\s*if \(handle < 0L\) \{ return kabiStatus\(handle\); \}/);
assert.match(metadata, /kabiOpenAt\(pid, selector, mode, buf \+ header, n\)/);
const open = files.split('deRfun kabiOpenAt(')[1].split('\ndeRfun ')[0];
assert.match(open, /mode < 1L \|\| mode > 63L[\s\S]*bytes > VfsPathMax[\s\S]*memory::span\([\s\S]*fdResolveHandle\(table, directory\)[\s\S]*if \(fd < 0L\) \{ return fd; \}[\s\S]*kabiDirectory\([\s\S]*vfsNormalizeUser\([\s\S]*fmGuard\([\s\S]*nasfdOpenMode\(/);
assert.match(kabi, /fdCheckIo\(table, fd, writing, positioned, offset, n\)[\s\S]*room < \*used[\s\S]*kabiCopy\(sq \+ 48L, header, data, n, false\)[\s\S]*fdPositioned\(table, fd, writing, offset, data, n\)/);
assert.match(kabi, /actual >= 0L && actual <= n[\s\S]*kabiCopy\(sq \+ 64L, 8L, data, actual, true\)/);
assert.match(kabi, /fdCheckIo\(table, fd, writing[\s\S]*kabiExpired\(sq\)[\s\S]*deviceChannelCurrent\(pid,[\s\S]*fdWriteUser\(table, fd, data, n\)[\s\S]*fdReadUser\(table, fd, data, n\)/);

/* 3. Bulk copy paths and counters/verification hooks. */
assert.ok(node.includes("long bulkOffset;") && node.includes("long bulkSize;") && node.includes("long bulkReady;"),
  "NodeEnt caches packed static VFS bodies");
assert.ok(node.includes("deRfun vfsPackStatic(): void"));
assert.ok(node.includes("vfsPackStatic();\n  vfsWire();"));
assert.ok(node.includes("if (table[node].bulkReady == 1L) {"));
assert.ok(node.includes("long moved = memory::move(address, vfsBodyBytes(table[node].bulkOffset + offset), got);"),
  "static VFS reads use one bulk memory::move");
assert.ok(pipe.includes("memory::move(ring.ringBase + ringPos, sourceBytes, len)"), "pipe send copies ring segments with bulk memory::move");
assert.ok(pipe.includes("memory::move(destBytes, ring.ringBase + ringPos, len)"), "pipe receive copies ring segments with bulk memory::move");
assert.ok(pipe.includes("kernelArenaAlloc(nextCap)") && pipe.includes("kernelArenaFree(ring.ringBase, ring.cap)"), "pipe ring uses the shared kernel arena");
assert.doesNotMatch(consoleSource, /shellcap|terminalIsShell/i);
assert.match(consoleSource, /consoleDetach\(\): void \{\s*deviceChannelOwnerChanged\(consoleRoute\(-1L\)\)/);
assert.ok(consoleSource.includes("wrote = memory::spread(cells, attrs, address + index, 0L, run);"),
  "console burst places printable runs with spread");

/* 4. Login/session capacity follows console capacity (>= 8), not 4 per uid. */
assert.ok(sessionMr.includes("deRfun sessionUidLimit(): long;"));
assert.ok(session.includes("deRfun sessionUidLimit(): long {\n  return consoleCapacity();\n}"));
assert.ok(session.includes("if (sessionUidCount(uid) >= sessionUidLimit()) {"));
assert.ok(!session.includes("sessionUidCount(uid) >= 4L"), "no fixed 4-per-uid session cap");
assert.ok(!auth.includes("sessionUidCount(table[index].targetUid) >= 4L"), "login_commit uses the raised capacity");
assert.match(auth, /authConsume\([\s\S]*procCap\(pid, CapAuth\)[\s\S]*procCommitIdentity\(pid, uid, gid, groups, count\)/);
assert.match(kabi, /status == 0L && op == 67L\) \{\s*sessionIdentityChanged\(pid\);\s*kabiRevokeSubject\(pid\);/);
assert.match(read('ZerOS-PRO/Kernel/Proc/proc.obr'), /deRfun procCommitIdentity\([\s\S]*sessionSetUid\(pid, uid\);[\s\S]*procPublishIdentity\(task, uid, gid/);
assert.match(session, /sessionAdd\(pid, uid, tty, sid\)/);
assert.ok(session.includes("if (uidLimit < 8L) {\n    return -8L;\n  }"));
assert.ok(session.includes("while (held < 8L) {\n    long slotSame = sessionAdd(10L + held, 0L, 11L, 10L + held);"));
assert.ok(session.includes("if (sessionCount() < 8L || sessionUidCount(0L) < 8L)"));

console.log("w27-service-audit: gate-only host dispatch, sync/async parity, bulk VFS/pipe/console copies, 8+ login session capacity");
