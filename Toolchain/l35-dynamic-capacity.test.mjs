import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { runSupervisorCapacity } from "./fixtures/capacity-runtime.mjs";
import { repo } from "./zcp3-migration-fixture.mjs";

test("production waitqueue storage grows past 64 waiters and eight queues and drains cleanly", () => {
  const result = runSupervisorCapacity(`import swaitq;
deRfun main(): int {
  for (long i = 1L; i <= 80L; i++) {
    if (swqWait(12L, i, swqSeq(12L)) != 0L) return 1;
  }
  if (swqSlotCapacity() < 80L || swqQueueCapacity() <= 12L || swqWaiting(12L) != 80L) return 2;
  if (swqWake(12L, 80L) != 80L) return 3;
  for (long i = 1L; i <= 80L; i++) {
    if (swqWoken(12L, i) != 1L) return 4;
  }
  return swqWaiting(12L) == 0L ? 0 : 5;
}`, { modules: [path.join(repo, "ZerOS-PRO/Kernel/Sched/swaitq.obr")] });
  assert.equal(result, 0, `waitqueue probe returned ${result}`);
});

test("kernel L35 bench grows to 4200 processes, 16600 threads, 80 waiters and 40 sleepers", () => {
  const result = runSupervisorCapacity(`import proc;
import cpu;
import sched;
import swaitq;
import park;
import machine;
import bench;
deRfun main(): int {
  if (cpuInit() != 0L || schedInit() != 0L) return 1;
  long pid = procAlloc(0L);
  if (pid < 1L) return 2;
  procSetCurrent(pid);
  long status = benchGate(18L);
  if (status != 0L) return (int)status;
  if (procCapacity() < 4200L || threadCapacity() < 16600L) return 3;
  if (swqSlotCapacity() < 80L || swqQueueCapacity() <= 12L) return 4;
  if (schedSleepSlotCapacity() < 40L || parkCapacity() < MachineCoreCount) return 5;
  return 0;
}`, { steps: 600_000_000 });
  assert.equal(result, 0, `kernel L35 bench returned ${result}`);
});
