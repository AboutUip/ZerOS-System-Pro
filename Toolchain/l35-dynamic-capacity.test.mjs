/**
 * L35 regression: process/thread tables, per-core run queues, scheduler
 * records/sleepers, park pending calls and waitqueue slots/queues grow on
 * demand; fixed MachineProcLimit/MachineThreadLimit bounds are retired.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.join(repo, rel), "utf8");
const kernel = (rel) => read(`ZEROS-PRO/Kernel/${rel}`);

const proc = kernel("Proc/proc.obr");
const procMr = kernel("Proc/proc.mr");
const cpu = kernel("Sched/cpu.obr");
const cpuMr = kernel("Sched/cpu.mr");
const sched = kernel("Sched/sched.obr");
const schedMr = kernel("Sched/sched.mr");
const swaitq = kernel("Sched/swaitq.obr");
const swaitqMr = kernel("Sched/swaitq.mr");
const park = kernel("Sched/park.obr");
const parkMr = kernel("Sched/park.mr");
const fd = kernel("Fs/fd.obr");
const terminals = kernel("Proc/terminals.obr");
const guestsvc = kernel("Exec/guestsvc.obr");
const guestDir = kernel("Fs/vfs/GuestDir.obr");
const bench = kernel("Test/bench.obr");

/* Process and thread object tables grow from small initial capacities. */
for (const [name, source] of [["proc", proc], ["cpu", cpu], ["sched", sched]]) {
  assert.ok(!source.includes("MachineProcLimit"), `${name}.obr has no fixed process table cap`);
  assert.ok(!source.includes("MachineThreadLimit"), `${name}.obr has no fixed thread table cap`);
}
assert.ok(proc.includes("const long ProcInitialSlots = 64L;"));
assert.ok(proc.includes("const long ThreadInitialSlots = 128L;"));
assert.ok(proc.includes("deRfun procSlotsFor(long need): array[ProcEntry]"));
assert.ok(proc.includes("deRfun threadSlotsFor(long need): array[ThreadEntry]"));
assert.ok(proc.includes("deRfun procCapacity(): long"));
assert.ok(proc.includes("long nextCap = cap * 2L;"));
assert.ok(proc.includes("long grown = nextCap * 2L;"));
assert.ok(procMr.includes("deRfun procCapacity(): long;"));
assert.ok(procMr.includes("deRfun threadCapacity(): long;"));
assert.ok(!proc.includes("static array[ProcEntry] table = new array[ProcEntry](MachineProcLimit)"));
assert.ok(!proc.includes("static array[ThreadEntry] table = new array[ThreadEntry](MachineThreadLimit)"));
assert.ok(proc.includes("static array[long] primary = new array[long](ProcInitialSlots + 1L);"));

/* Per-CPU run queue and metric tables grow by need; queue operations use queueCap. */
assert.ok(cpu.includes("long queueCap;"));
assert.ok(cpu.includes("const long CpuQueueInitial = 64L;"));
assert.ok(cpu.includes("deRfun cpuGrowQueue(long id, long need): long"));
assert.ok(cpu.includes("deRfun cpuQueueCapacity(long id): long"));
assert.ok(cpu.includes("if (slots[id].count >= slots[id].queueCap)"));
assert.ok(cpu.includes("deRfun cpuWeightTable(long need): array[long]"));
assert.ok(cpu.includes("deRfun cpuVtimeTable(long need): array[long]"));
assert.ok(cpu.includes("cpuVtimeTable(bestTid + 1L)[bestTid] = bestVtime"));
assert.ok(cpuMr.includes("deRfun cpuQueueCapacity(long id): long;"));

/* Scheduler records and sleeper pairs grow instead of modulo/fixed 16 words. */
assert.ok(sched.includes("const long SchedThreadInitial = 64L;"));
assert.ok(sched.includes("const long SchedSleepInitialPairs = 8L;"));
assert.ok(sched.includes("deRfun schedThreadsFor(long need): array[ThreadSched]"));
assert.ok(sched.includes("deRfun schedSleepersFor(long needPairs): array[long]"));
assert.ok(sched.includes("deRfun schedSleepSlotCapacity(): long"));
assert.ok(!sched.includes("tid % MachineThreadLimit"));
assert.ok(!sched.includes("while (index < 8L) {\n    if (sleepers[index * 2L] == 0L)"));
assert.ok(schedMr.includes("deRfun schedSleepSlotCapacity(): long;"));

/* Waitqueue slots and queues are dynamic; fixed shared-page layout constants are gone. */
assert.ok(swaitq.includes("const long SWQ_INITIAL_SLOTS = 64L;"));
assert.ok(swaitq.includes("const long SWQ_INITIAL_QUEUES = 8L;"));
assert.ok(swaitq.includes("deRfun swqSlotsFor(long needSlots): array[long]"));
assert.ok(swaitq.includes("deRfun swqSeqsFor(long needQueues): array[long]"));
assert.ok(swaitq.includes("deRfun swqSlotCapacity(): long"));
assert.ok(swaitq.includes("deRfun swqQueueCapacity(): long"));
assert.ok(swaitq.includes("if (chosen < 0L) {\n    chosen = slots;\n    swqSlotsFor(slots + 1L);"));
assert.ok(swaitq.includes("swqSeqsFor(queue + 1L)[queue] = swqSeq(queue) + 1L;"));
assert.ok(!swaitq.includes("SWQ_BASE_WORD"));
assert.ok(!swaitq.includes("SWQ_SEQ_WORD"));
assert.ok(!swaitq.includes("while (index < SWQ_SLOTS)"));
assert.ok(swaitqMr.includes("deRfun swqSlotCapacity(): long;"));
assert.ok(swaitqMr.includes("deRfun swqQueueCapacity(): long;"));
assert.ok(!sched.includes("queue >= 8L"));

/* Park pending calls, fd tables and per-pid side tables grow by pid. */
assert.ok(!park.includes("MachineProcLimit"));
assert.ok(park.includes("const long ParkInitialCores = 4L;"));
assert.ok(park.includes("deRfun pendingCallsFor(long need): array[PendingCall]"));
assert.ok(park.includes("deRfun parkCapacity(): long"));
assert.ok(parkMr.includes("deRfun parkCapacity(): long;"));
assert.ok(fd.includes("const long FdTableInitialCount = 64L;"));
assert.ok(fd.includes("deRfun fdTablesFor(long need): array[FdTable]"));
assert.ok(fd.includes("deRfun fdTableCapacity(): long"));
assert.ok(fd.includes("long nextCap = cap * 2L;"));
assert.ok(terminals.includes("const long TerminalRouteInitial = 64L;"));
assert.ok(terminals.includes("deRfun terminalRoutesFor(long need): array[long]"));
assert.ok(!terminals.includes("new array[long](MachineProcLimit + 1L)"));
assert.ok(proc.includes("const long ProcGuestHeapInitial = 64L;"));
assert.ok(proc.includes("deRfun procGuestTables(long needPids): array[long]"));
assert.ok(guestsvc.includes("deRfun guestReset(long pid): void"));
assert.ok(guestDir.includes("const long GuestListInitialPids = 64L;"));
assert.ok(guestDir.includes("deRfun guestListState(long needPids): array[long]"));

/* No remaining kernel source uses the old fixed process table bound. */
const kernelFiles = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith(".obr") && entry.name !== "machine.mr") kernelFiles.push(full);
  }
}
walk(path.join(repo, "ZEROS-PRO/Kernel"));
for (const file of kernelFiles) {
  const text = fs.readFileSync(file, "utf8");
  assert.ok(!text.includes("MachineProcLimit"), `${path.relative(repo, file)} has no fixed ProcLimit bound`);
  if (!file.endsWith("machine.obr")) {
    assert.ok(!text.includes("MachineThreadLimit"), `${path.relative(repo, file)} has no fixed ThreadLimit bound`);
  }
}

/* Runtime check crosses both old baseline and current declared capacities. */
assert.ok(bench.includes("deRfun l35CapacityCheck(): long"));
assert.ok(bench.includes("if (mode == 18L) { return l35CapacityCheck(); }"));
assert.ok(bench.includes("long procTarget = 4200L;"));
assert.ok(bench.includes("long threadTarget = 16600L;"));
assert.ok(bench.includes("long waiters = 80L;"));
assert.ok(bench.includes("waitqWait(12L, 1L, seq12)"));
assert.ok(bench.includes("long sleepers = 40L;"));
assert.ok(bench.includes("procCapacity() <= 4096L"));
assert.ok(bench.includes("threadCapacity() <= 16384L"));
assert.ok(bench.includes("waitqCapacity() <= 64L"));
assert.ok(bench.includes("waitqQueueCapacity() <= 8L"));
assert.ok(bench.includes("if (schedSleepSlotCapacity() < sleepers)"));
assert.ok(bench.includes("if (parkCapacity() < MachineCoreCount)"));

console.log("l35-dynamic-capacity: proc/thread tables, per-CPU queues, scheduler sleepers, park calls and waitqueue slots/queues grow on demand; fixed bounds retired");
