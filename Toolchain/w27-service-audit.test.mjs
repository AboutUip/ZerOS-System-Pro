/**
 * W27 D2 service audit:
 * - no host pseudo-dispatch fast path answers user syscalls/services; every
 *   user svc goes through the real guest kernel supervisor gate;
 * - prompt(35)/command(36) are still answered by kernel guestsvc and only
 *   observed/traced on host (allowed observation markers, never host replies);
 * - sync/async I/O parity fixes: explicit forward offset on static VFS files,
 *   negative guestOpen errors and deterministic validation order;
 * - whole-range user validation precedes batch copies;
 * - static VFS reads, pipe payload pack/unpack and console printable/shellcap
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

const cpuRuntime = read("ZEROS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts");
const coreDispatch = read("ZEROS-PRO/Hardware/Cpu/Host/CoreDispatch.ts");
const syscall = read("ZEROS-PRO/Kernel/Sys/syscall.obr");
const dispatch = read("ZEROS-PRO/Kernel/Sys/dispatch.obr");
const guestsvc = read("ZEROS-PRO/Kernel/Exec/guestsvc.obr");
const fd = read("ZEROS-PRO/Kernel/Fs/fd.obr");
const pipe = read("ZEROS-PRO/Kernel/Fs/pipe.obr");
const consoleSource = read("ZEROS-PRO/Kernel/Fs/console.obr");
const node = read("ZEROS-PRO/Kernel/Fs/vfs/Node.obr");
const session = read("ZEROS-PRO/Kernel/Sys/session.obr");
const sessionMr = read("ZEROS-PRO/Kernel/Sys/session.mr");
const auth = read("ZEROS-PRO/Kernel/Sys/auth.obr");

/* 1. No host pseudo-dispatch / cache-only fast path for user services. */
for (const banned of [
  "fastSvcTry",
  "FastSvcCacheBaseBits",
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
assert.ok(cpuRuntime.includes("pass(ordinal, gateOrdinal, (BigInt(ordinal) << 32n) | service);"), "every user svc is passed to the kernel gate");
assert.ok(cpuRuntime.includes("All user syscalls and services go through the supervisor gate"), "host gate-only contract is documented in runtime");
assert.ok(!cpuRuntime.includes("deliverReply = { register: step.Destination, value: fast.value };"), "no host-side svc reply shortcut");
assert.ok(!cpuRuntime.includes("service === 36n"), "host never answers command marker 36 directly");
assert.ok(!cpuRuntime.includes("(service & 0xffffn) === 35n"), "host never answers prompt marker 35 directly");

/* Kernel owns Null/GetPid/GetPpid/GetTid/Sigpending and markers 35/36. */
assert.ok(syscall.includes("if (nr == SyscallNo::Null)"));
assert.ok(syscall.includes("if (nr == SyscallNo::GetPid)"));
assert.ok(syscall.includes("if (nr == SyscallNo::GetPpid)"));
assert.ok(syscall.includes("if (nr == SyscallNo::GetTid)"));
assert.ok(syscall.includes("if (nr == SyscallNo::Sigpending)"));
assert.ok(guestsvc.includes("if (service == 35L || service == 36L) {\n    return 0L;\n  }"), "kernel guestsvc answers prompt/command markers");
assert.ok(dispatch.includes("long result = dispatchUser(core, service);"), "kernel dispatch loop receives every user service");
/* Allowed host observation markers: beginSvcSpan/perfBeginService only trace
   35/36 (Command/Prompt perf + trace spans); they do not produce a reply. */
const gatePassAt = cpuRuntime.indexOf("pass(ordinal, gateOrdinal, (BigInt(ordinal) << 32n) | service);");
const gateBeginSpanAt = cpuRuntime.indexOf("beginSvcSpan(ordinal, Number(service));", gatePassAt + 1);
assert.ok(gatePassAt >= 0 && gateBeginSpanAt > gatePassAt, "host span opens only after the service is handed to the kernel gate");
assert.ok(cpuRuntime.includes("const CommandService = 36;") && cpuRuntime.includes("const PromptService = 35;"), "host markers remain observation-only constants");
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

const openAt = guestsvc.indexOf("deRfun guestOpen(long caller): long");
const openBody = guestsvc.slice(openAt, guestsvc.indexOf("deRfun guestDup2", openAt));
assert.ok(openBody.includes("if (home <= 0L) {\n    return -3L;\n  }"), "guestOpen rejects missing home negatively");
assert.ok(openBody.indexOf("if (flags < 0L || flags > 3L)") < openBody.indexOf("long len = memory::load64(home + 16384L);"),
  "guestOpen validates flags before counted path length");
assert.ok(openBody.includes("if (len < 1L || len > VfsPathMax) {\n    if (len < 1L) {\n      return -2L;\n    }\n    return -22L;\n  }"));
assert.ok(openBody.indexOf("if (path < 0L) { return -22L; }") >= 0, "guestOpen invalid path is negative EINVAL");
assert.match(openBody, /if \(fd < 0L\) \{\n    return fd;\n  \}/u, "guestOpen returns only negative error or 0+slot");
assert.ok(guestsvc.includes("procUserAccessOk(procCurrentPid(), bytes, count) == 0L") &&
  guestsvc.indexOf("procUserAccessOk(procCurrentPid(), bytes, count) == 0L")
  < guestsvc.indexOf("long got = fdReadAtUser(table, fd, bytes, offset, count);"), "async read validates full user range before fd copy");
assert.ok(guestsvc.indexOf("procUserAccessOk(procCurrentPid(), bytes, count) == 0L")
  < guestsvc.indexOf("long wrote = fdWriteAtUser(table, fd, bytes, offset, count);"), "async write validates full user range before fd copy");
assert.ok(syscall.indexOf("if (procUserAccessOk(procCurrentPid(), a1, a2) == 0L) {\n      return -14L;\n    }\n    return fdReadUser(fdTable, a0, a1, a2);") >= 0,
  "sync read validates full user range before fd copy");
assert.ok(syscall.indexOf("if (procUserAccessOk(procCurrentPid(), a1, a2) == 0L) {\n      return -14L;\n    }\n    long wrote = fdWriteUser(fdTable, a0, a1, a2);") >= 0,
  "sync write validates full user range before fd copy");

/* 3. Bulk copy paths and counters/verification hooks. */
assert.ok(node.includes("long bulkOffset;") && node.includes("long bulkSize;") && node.includes("long bulkReady;"),
  "NodeEnt caches packed static VFS bodies");
assert.ok(node.includes("deRfun vfsPackStatic(): void"));
assert.ok(node.includes("vfsPackStatic();\n  vfsWire();"));
assert.ok(node.includes("if (table[node].bulkReady == 1L) {"));
assert.ok(node.includes("long moved = memory::move(address * 8L, vfsBodyBits(table[node].bulkOffset + offset), got);"),
  "static VFS reads use one bulk memory::move");
assert.ok(pipe.includes("memory::move(ring.ringBase + ringPos * 8L, sourceBit, len)"), "pipe send copies ring segments with bulk memory::move");
assert.ok(pipe.includes("memory::move(destBit, ring.ringBase + ringPos * 8L, len)"), "pipe receive copies ring segments with bulk memory::move");
assert.ok(pipe.includes("kernelArenaAlloc(nextCap * 8L)") && pipe.includes("kernelArenaFree(ring.ringBase, ring.cap * 8L)"), "pipe ring uses the shared kernel arena");
assert.ok(consoleSource.includes("deRfun consoleShellCapSpan(long address, long count): void"));
assert.ok(consoleSource.includes("memory::move(base + ringAt + index * 8L, address + done * 8L, piece);"),
  "console shell capture ring uses bulk move");
assert.ok(consoleSource.includes("wrote = memory::spread(cells, attrs, address + index * 8L, view.fg, run);"),
  "console burst places printable runs with spread");
assert.ok(consoleSource.includes("consoleShellCapSpan(address + index * 8L, run);"));

/* 4. Login/session capacity follows console capacity (>= 8), not 4 per uid. */
assert.ok(sessionMr.includes("deRfun sessionUidLimit(): long;"));
assert.ok(session.includes("deRfun sessionUidLimit(): long {\n  return consoleCapacity();\n}"));
assert.ok(session.includes("if (sessionUidCount(uid) >= sessionUidLimit()) {"));
assert.ok(!session.includes("sessionUidCount(uid) >= 4L"), "no fixed 4-per-uid session cap");
assert.ok(!auth.includes("sessionUidCount(table[index].targetUid) >= 4L"), "login_commit uses the raised capacity");
assert.ok(auth.includes("sessionUidCount(table[index].targetUid) >= sessionUidLimit()"));
assert.ok(auth.includes("long added = sessionAdd(pid, table[index].targetUid, sessionNode, pid);\n  if (added < 0L) {\n    return added;\n  }"));
assert.ok(auth.includes("if (procSetSid(pid) != pid) {\n    return -1L;\n  }"),
  "authCommit compares procSetSid's pid result instead of rejecting every login");
assert.ok(session.includes("if (uidLimit < 8L) {\n    return -8L;\n  }"));
assert.ok(session.includes("while (held < 8L) {\n    long slotSame = sessionAdd(10L + held, 0L, 11L, 10L + held);"));
assert.ok(session.includes("if (sessionCount() < 8L || sessionUidCount(0L) < 8L)"));

console.log("w27-service-audit: gate-only host dispatch, sync/async parity, bulk VFS/pipe/console copies, 8+ login session capacity");
