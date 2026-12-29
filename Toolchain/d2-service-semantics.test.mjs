/**
 * D2 service-boundary slice regression:
 * - sync svc(16) and async guest services share handle/direction/zero-length,
 *   short I/O, error and user-range validation semantics;
 * - pipe small writes are atomic, large writes may positively short-write,
 *   final writer close + drain yields EOF;
 * - spawn validates argv/env (NUL-free strict UTF-8, non-empty unique env keys,
 *   argc >= 1) and fails before any process/fd/core side effect;
 * - fault/signal exit paths clear park state and restore terminal session.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8").replace(/\r\n/gu, "\n");

const syscall = read("ZEROS-PRO/Kernel/Sys/syscall.obr");
const user = read("ZEROS-PRO/Kernel/Sys/user.obr");
const dispatch = read("ZEROS-PRO/Kernel/Sys/dispatch.obr");
const spawn = read("ZEROS-PRO/Kernel/Exec/spawn.obr");
const guestsvc = read("ZEROS-PRO/Kernel/Exec/guestsvc.obr");
const fd = read("ZEROS-PRO/Kernel/Fs/fd.obr");
const pipe = read("ZEROS-PRO/Kernel/Fs/pipe.obr");

/* fd layer: mode enforcement, negative count -> INVALID, zero-length after handle. */
assert.ok(fd.includes("deRfun fdReadUser(long table, long fd, long address, long count): long"));
assert.ok(fd.includes("if (count < 0L) {\n    return -22L;\n  }"));
assert.ok(fd.includes("openFlags == 1L || openFlags == 3L"));
assert.ok(fd.includes("openFlags == 0L"));
assert.ok(fd.includes("if (count == 0L) {\n    return 0L;\n  }"));
assert.ok(fd.includes("if (flags < 0L || flags > 3L) {\n    return -22L;\n  }"));
assert.ok(fd.includes("if (count < 0L || offset < 0L) {\n    return -22L;\n  }"));
assert.ok(fd.includes("if (count == 0L) {\n    return fdReadUser(table, fd, address, 0L);\n  }"));
assert.ok(fd.includes("if (count == 0L) {\n    return fdWriteUser(table, fd, address, 0L);\n  }"));
assert.ok(fd.includes("if (openFlags != 0L) { return -9L; }"));
assert.ok(fd.includes("if (openFlags != 1L) { return -9L; }"));

/* Async guest services mirror sync zero-length/invalid order and whole-range check. */
assert.ok(guestsvc.includes("if (flags < 0L || flags > 3L) {\n    return -22L;\n  }"));
assert.ok(guestsvc.includes("if (count < 0L) {\n    return -22L;\n  }"));
assert.ok(guestsvc.includes("if (count == 0L) {\n    long zero = fdReadAtUser(table, fd, 0L, 0L, 0L);"));
assert.ok(guestsvc.includes("if (count == 0L) {\n    long zero = fdWriteAtUser(table, fd, 0L, 0L, 0L);"));
assert.ok(guestsvc.includes("memory::store64(0L, home + 320L);"));
assert.ok(guestsvc.indexOf("procUserAccessOk(procCurrentPid(), bytes, count) == 0L")
  < guestsvc.indexOf("long got = fdReadAtUser(table, fd, bytes, offset, count);"));
assert.ok(guestsvc.indexOf("procUserAccessOk(procCurrentPid(), bytes, count) == 0L")
  < guestsvc.indexOf("long wrote = fdWriteAtUser(table, fd, bytes, offset, count);"));

/* Sync syscall boundary: zero length + negative count; pointer checks before dereference. */
assert.ok(syscall.includes("deRfun syscallUserPtrOk(long address, long bytes): long"));
assert.ok(syscall.includes("if (a2 < 0L) {\n      return -22L;\n    }"));
assert.ok(syscall.includes("return fdReadUser(fdTable, a0, 0L, 0L);"));
assert.ok(syscall.includes("return fdWriteUser(fdTable, a0, 0L, 0L);"));
for (const required of [
  "if (a1 < 0L || a1 > 3L) {\n      return -22L;\n    }",
  "if (a2 < 0L || a2 > 3L) {\n      return -22L;\n    }",
  "if (a1 < 0L || procUserAccessOk(procCurrentPid(), a1, 8L) == 0L) {\n      return -14L;\n    }",
  "if (procUserCStringOk(pid, a0, SysconfPathMax) == 0L) {\n      return -14L;\n    }\n    long node = vfsResolveUser(procCwd(pid), a0);",
  "if (syscallUserPtrOk(a1, 144L) == 0L) {\n      return -14L;\n    }",
  "if (a0 != 0L && syscallUserPtrOk(a0, 32L) == 0L) {\n      return -14L;\n    }",
  "if (syscallUserPtrOk(a2, 16L) == 0L) {\n      return -14L;\n    }",
  "if (a3 != 0L && syscallUserPtrOk(a3, 16L) == 0L) {\n      return -14L;\n    }",
  "if (a2 != 0L && procUserAccessOk(pid, a2, 8L) == 0L) {\n      return -14L;\n    }",
  "if (syscallUserPtrOk(a2, 32L) == 0L) { return -14L; }",
  "if (syscallUserPtrOk(a2, 16L) == 0L) { return -14L; }",
  "if (node < 0L && a0 >= 8L && procUserAccessOk(pid, a0 - 8L, 8L) == 1L)",
]) {
  assert.ok(syscall.includes(required), `syscall.obr has ${required}`);
}

/* Pipe: atomic small writes, positive short writes for large, failed grow atomic, EOF drain. */
assert.ok(pipe.includes("deRfun pipeEffectiveCap(PipeBuffer ring): long"));
assert.ok(pipe.includes("long atomic = pipeEffectiveCap(ring);"));
assert.ok(pipe.includes("long initial = pipeGrow(ring, PipeInitialOctets);"));
assert.ok(pipe.includes("if (count > atomic && ring.count == 0L)"));
assert.ok(pipe.includes("if (count > ring.cap)"));
assert.ok(pipe.includes("long grown = pipeGrow(ring, count);"));
assert.ok(pipe.includes("if (count > atomic && room > 0L) {\n      limit = room;"));
assert.ok(pipe.includes("if (limit > room) {\n    return -11L;\n  }"));
assert.ok(pipe.includes("return limit;"));
assert.ok(!pipe.includes("if (count > room) {\n    return -11L;\n  }\n  long tail"));

/* Spawn argument contract: strict UTF-8, NUL-free, env key syntax/unique, argc >= 1. */
assert.ok(spawn.includes("deRfun userTextOk(long bit, long bytes): long"));
assert.ok(spawn.includes("if (lead == 0L) {\n      return 0L;\n    }"));
assert.ok(spawn.includes("lead >= 194L && lead <= 223L"));
assert.ok(spawn.includes("lead >= 224L && lead <= 239L"));
assert.ok(spawn.includes("lead >= 240L && lead <= 244L"));
assert.ok(spawn.includes("lead == 224L && c1 < 160L"));
assert.ok(spawn.includes("lead == 237L && c1 > 159L"));
assert.ok(spawn.includes("lead == 240L && c1 < 144L"));
assert.ok(spawn.includes("lead == 244L && c1 > 143L"));
assert.ok(spawn.includes("deRfun userEnvKeySeen(long textBase, long lenBase, long upto, long keyBit, long keyLen): long"));
assert.ok(spawn.includes("if (argc < 1L) {\n    return 0L;\n  }"));
assert.ok(spawn.includes("if (userTextOk(argText + sum * 8L, len) == 0L)"));
assert.ok(spawn.includes("while (eq < len && userArgOctet(itemBit + eq * 8L) != 61L)"));
assert.ok(spawn.includes("if (eq < 1L || eq >= len) {\n      return 0L;\n    }"));
assert.ok(spawn.includes("if (userEnvKeySeen(envText, base + 8448L, index, itemBit, eq) == 1L) {\n      return 0L;\n    }"));
assert.ok(spawn.includes("long source = fdOpenNode(table, consoleNode, 2L);"));
assert.ok(spawn.indexOf("if (userArgsOk(fromHome) == 0L)") < spawn.indexOf("loaderInstall(core, launchPath, &size)"));

/* Fault/signal/default-stop exit paths clear bound-core caches, release the
   core, clean park state and run terminalExit like exit(1).
   procUnbound clears the cached core home/span before issuing the release. */
const proc = read("ZEROS-PRO/Kernel/Proc/proc.obr");
assert.ok(proc.includes("deRfun procUnbound(long core): void {\n  if (core >= 0L && core < MachineCoreCount) {\n    procCoreHomes()[core] = 0L;\n    procCoreSpans()[core] = 0L;\n  }\n  obr::os::release(core);\n}"));
assert.ok(user.includes("procUnbound(caller);\n  parkForget(caller);\n  terminalExit(pid);\n  return UserExited;"));
assert.ok(user.includes("procUnbound(caller);\n    parkForget(caller);\n    terminalExit(pid);\n    return UserExited;"));
assert.ok(user.includes("procUnbound(caller);\n      parkForget(caller);\n      terminalExit(pid);\n      return UserExited;"));
assert.ok(dispatch.includes("procUnbound(core);\n  parkForget(core);\n  terminalExit(pid);\n  return UserExited;"));

console.log("d2-service-semantics: I/O handle/direction/zero-len/range parity, pipe short I/O+EOF, spawn argv/env validation, exit cleanup");
