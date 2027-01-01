import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand, runSupervisorCapacity, words } from "./fixtures/capacity-runtime.mjs";

test("getconf queries each ZKABI2 selector and prints the value returned by the kernel", () => {
  const probes = [["ARG_MAX", 0, 8192], ["CLK_TCK", 2, 100], ["OPEN_MAX", 4, 380],
    ["PAGESIZE", 30, 4096], ["_NPROCESSORS_ONLN", 84, 13], ["LINE_MAX", 200, 8192],
    ["NAME_MAX", 201, 512], ["PATH_MAX", 202, 8192], ["OPEN_MAX", 4, 777]];
  for (const [name, selector, value] of probes) {
    let queries = 0;
    const result = runCommand("getconf", [name], { service({ op, arg }) {
      if (op !== 74) return undefined;
      assert.equal(arg(0), selector);
      queries++;
      return { reply: [words(value)] };
    } });
    assert.equal(result.exit, 0, result.stderr.toString());
    assert.equal(result.stdout.toString(), `${value}\n`);
    assert.equal(queries, 1);
  }
});

test("kernel sysconf reports live descriptors, per-process limits and machine capacities", () => {
  const result = runSupervisorCapacity(`import kabi;
import proc;
import cpu;
import sched;
import fd;
import machine;
import syscall;
import bench;
deRfun main(): int {
  if (cpuInit() != 0L || schedInit() != 0L) return 20;
  long pid = procAlloc(0L);
  if (pid < 1L) return 1;
  procSetCurrent(pid);
  long room = kabiAlloc(16L);
  if (room == 0L) return 2;
  long used = 0L;
  long request = 100000L;
  long input = 101000L;
  long body = 102000L;
  kabiStore(request + 48L, input);
  kabiStore(request + 56L, 1L);
  kabiStore(input, body);
  kabiStore(input + 8L, 8L);
  kabiStore(body, 4L);
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 0L || kabiLoad(room) != MachineFileCount) return 3;
  if (procLimitWrite(pid, 7L, 370L, 400L) != 0L) return 4;
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 0L || kabiLoad(room) != 370L) return 5;
  kabiStore(body, 30L);
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 0L || kabiLoad(room) != MachineVmPageBytes) return 6;
  kabiStore(body, 0L);
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 0L || kabiLoad(room) != 8192L) return 7;
  kabiStore(body, 201L);
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 0L || kabiLoad(room) != 512L) return 8;
  kabiStore(body, 200L);
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 0L || kabiLoad(room) != 8192L) return 9;
  kabiStore(body, 999L);
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 1L) return 10;
  kabiStore(body, 84L);
  long mask = procUserCoresOnline();
  long online = 0L;
  while (mask != 0L) { mask = mask & (mask - 1L); online++; }
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 0L || kabiLoad(room) != online) return 11;
  kabiStore(body, 202L);
  if (kabiSystem(pid, 74L, request, 8L, 8L, room, &used) != 0L) return 12;
  if (kabiLoad(room) != 8192L) return (int)kabiLoad(room);
  kabiStore(request, 1L);
  kabiStore(input + 8L, 16L);
  kabiStore(body, 1L);
  kabiStore(body + 8L, 4L);
  if (kabiInspect(pid, 53L, request, 16L, 16L, room, &used) != 0L || used != 16L
      || kabiLoad(room) != 8192L || kabiLoad(room + 8L) != 8192L) return 13;
  return 0;
}`);
  assert.equal(result, 0, `kernel sysconf probe check ${result}`);
});

test("rlimits inherit on fork, remain private after a child change, and die on reap", () => {
  const result = runSupervisorCapacity(`import proc;
import cpu;
import sched;
import bench;
deRfun main(): int {
  if (cpuInit() != 0L || schedInit() != 0L) return 20;
  long pid = procAlloc(0L);
  if (pid < 1L) return 1;
  procSetCurrent(pid);
  return (int)benchGate(10L);
}`);
  assert.equal(result, 0, `kernel rlimit bench returned ${result}`);
});
