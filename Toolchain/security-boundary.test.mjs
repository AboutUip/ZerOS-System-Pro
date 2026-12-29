/**
 * Kernel syscall security boundary regression.
 *
 * The vulnerable surface was not only one bad offset: privileged host/hardware
 * bridge syscalls were reachable from every guest process, and IrqGate mixed a
 * capability-free syscall with an unchecked byte offset into kernel address
 * space. Guard all of these at one policy point and validate the hardware
 * aperture at the primitive itself.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");

const procMr = read("ZerOS-PRO/Kernel/Proc/proc.mr");
const proc = read("ZerOS-PRO/Kernel/Proc/proc.obr");
const syscall = read("ZerOS-PRO/Kernel/Sys/syscall.obr");
const auth = read("ZerOS-PRO/Kernel/Sys/auth.obr");
const nicguest = read("ZerOS-PRO/Kernel/Drv/nicguest.obr");
const docs = read("ZerOS-PRO/Kernel/Docs/README.md");

/* One capability vocabulary, granted to root.default; unprivileged shells get 0. */
assert.match(procMr, /const long CapPlatformBridge = 39L;/);
assert.match(procMr, /const long CapAuth = 40L;/);
assert.match(procMr, /deRfun procIsKernel\(long pid\): long;/);
assert.ok(proc.includes("caps = caps | (1L << CapPlatformBridge);"), "root.default includes platform bridge capability only via explicit bit");
assert.ok(proc.includes("deRfun procIsKernel(long pid): long {"), "kernel principal predicate implemented");
assert.ok(proc.includes("return pid == 1L ? 1L : 0L;"), "kernel principal is the non-user PID 1");

/* One central policy classifies every bridge/debug/host syscall. */
assert.match(syscall, /deRfun syscallPolicyClass\(long nr\): long/);
for (const name of ["BenchGate", "BenchFull", "IrqGate", "ShellExec"]) {
  assert.ok(syscall.includes(`nr == SyscallNo::${name}`), `policy class covers ${name}`);
}
assert.ok(syscall.includes("return SyscallPolicyPlatformBridge;"));
assert.ok(syscall.includes("return SyscallPolicyKernelOnly;"));
assert.ok(syscall.includes("procIsKernel(pid) == 1L ? 0L : -13L"));
assert.ok(syscall.includes("procCap(pid, CapPlatformBridge) == 1L ? 0L : -13L"), "platform bridge checks capability, not euid");
assert.ok(syscall.indexOf("long policyError = syscallPolicyError(nr, procCurrentPid());") > 0, "dispatch invokes centralized policy");
assert.ok(syscall.includes("if (nr == SyscallNo::IrqGate) {\n    return irqGateDispatch(a0, a1, a2, a3);"), "IrqGate reaches dispatcher only after policy");

/* IrqGate is typed and bounded at the primitive, not merely filtered by caller. */
assert.match(syscall, /const long IrqGateRegisterBytes = 4096L;/);
assert.match(syscall, /const long IrqGateDoorbellLines = 32L;/);
assert.ok(syscall.includes("deRfun irqGateRegisterOk(long offset): long {"));
assert.ok(syscall.includes("if (offset < 0L || offset > IrqGateRegisterBytes - 4L)"));
assert.ok(syscall.includes("if (offset % 4L != 0L)"));
assert.ok(syscall.includes("if (irqGateRegisterOk(offset) == 0L) {\n    return -22L;\n  }"), "MMIO primitives fail closed");
assert.ok(syscall.includes("return irqGateMmioWrite(a, b);"), "poke propagates validated MMIO result");
assert.ok(!syscall.includes("volatile int* cell = (volatile int*)(IrqGateRegBits + offset * 8L);\n  *cell = (int)value;\n}"), "no unchecked register write path");

/* Authentication token commit validates both capability and flags pointer. */
assert.ok(auth.includes("if (procCap(pid, CapAuth) != 1L)"), "AuthCommit requires CAP_AUTH");
assert.ok(auth.includes("if (procUserAccessOk(pid, flagsAt, 32L) == 0L)"), "AuthCommit validates caller flags window");

/* NIC host offer/carry copies use raw machine bit addresses supplied in the
   guest service frame; validate the whole caller buffer before the driver sees it. */
assert.ok(nicguest.includes("deRfun nicGuestRange(long core, long home, long length, long allowZero): long"), "NIC service validates caller buffer range");
assert.ok(nicguest.includes("procUserAccessOk(pid, address / 8L, length) == 0L"), "NIC addresses must stay inside the caller window");
assert.ok(nicguest.includes("niccore::send(home)") && nicguest.includes("niccore::receive(home)"), "NIC range check wraps both DMA-like paths");
assert.ok(nicguest.indexOf("nicGuestRange(") < nicguest.indexOf("niccore::send(home)"), "send range check runs before driver offer");
assert.ok(nicguest.indexOf("nicGuestRange(") < nicguest.indexOf("niccore::receive(home)"), "receive range check runs before driver carry");

/* User-visible contract stays documented. */
assert.ok(docs.includes("CAP_PLATFORM_BRIDGE") && docs.includes("IrqGate") && docs.includes("IrqWait"), "kernel docs describe syscall authorization boundary");
assert.ok(docs.includes("41..45") && docs.includes("调用者窗口"), "kernel docs describe NIC window validation");

console.log("security-boundary: centralized syscall policy, CAP_PLATFORM_BRIDGE bridge gate, bounded IrqGate aperture, NIC window checks, AuthCommit validation ok");
