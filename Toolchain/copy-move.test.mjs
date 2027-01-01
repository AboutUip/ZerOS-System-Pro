/* Check actual VM, arena, boot handoff and copy primitives on a high supervisor stack. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bundle, compile, repo, ram, runtimeSource } from './zcp3-migration-fixture.mjs';

const { ZbinRuntime } = await bundle(runtimeSource);
const kernel = path.join(repo, 'ZerOS-PRO/Kernel');
const layout = Object.fromEntries([...fs.readFileSync(path.join(kernel, 'Mm/machine.mr'), 'utf8')
  .matchAll(/^const long Machine(\w+) = (\d+)L;/gm)].map(([,name,value])=>[name,BigInt(value)]));
const include = ['Mm', 'Arch', 'Init', 'Proc'].flatMap(name => ['-I', path.join(kernel, name)]);
const modules = ['Mm/vm', 'Mm/pages', 'Mm/arena', 'Arch/trap', 'Proc/entry'].map(name => path.join(kernel, `${name}.obr`));
const handoff = fs.readFileSync(path.join(kernel, 'Init/handoff.obr'), 'utf8');
const start = handoff.indexOf('deRfun handoffBegin(');
const end = handoff.indexOf('deRfun handoffFinish(');
assert.ok(start > 0 && end > start);
const source = `
import vm;
import machine;
import trap;
import memory;
import arena;
import entry;
import handoff;
import obr.sys.os;
import obr.sys.atomic;
${handoff.slice(start, end)}
deRfun main(): int {
  handoffBegin();
  handoffStopPen();
  if (trapInit() != 0L || vmInit() != 0L) return 1;
  long origin = MachineConsoleArenaOriginBytes;
  if (kernelArenaAlloc(0L) != 0L || kernelArenaAlloc(-1L) != 0L
      || kernelArenaAlloc(0x7FFFFFFFFFFFFFFFL) != 0L) return 2;
  long first = kernelArenaAlloc(1L);
  long second = kernelArenaAlloc(9L);
  if (first != origin || second != first + 8L) return 3;
  kernelArenaFree(second, 9L);
  kernelArenaFree(second, 9L);
  kernelArenaFree(first + 1L, 1L);
  kernelArenaFree(first, 1L);
  if (kernelArenaAlloc(24L) != origin) return 4;
  long rest = MachineConsoleArenaBytes - 24L;
  if (kernelArenaAlloc(rest) != origin + 24L || kernelArenaAlloc(1L) != 0L) return 5;
  kernelArenaFree(origin, 24L);
  kernelArenaFree(origin + 24L, rest);
  if (kernelArenaAlloc(MachineConsoleArenaBytes) != origin) return 6;
  kernelArenaFree(origin, MachineConsoleArenaBytes);
  long plan = procEntryFromLines("/bin/a", "中\nnext");
  if (plan != origin || procEntryArgBytes(plan) != 37L) return 18;
  long block = procEntryBlockBytes(plan);
  long window = MachineRamBytes - MachineTaskEntryLimitBytes;
  if (procEntryPublish(plan, 4L, window, MachineTaskEntryOffsetBytes + block - 1L) != -7L) return 19;
  if (procEntryPublish(plan, 4L, window, MachineTaskEntryLimitBytes + 1L) != -22L) return 20;
  if (procEntryPublish(plan, 4L, window, MachineTaskEntryLimitBytes) != 0L) return 21;
  procEntryRelease(plan);
  if (kernelArenaAlloc(MachineConsoleArenaBytes) != origin) return 22;

  array[long, 4] cells;
  long addr = (long)&cells[0];
  if (addr < 0x10000000000L) return 7;
  for (long i = 0L; i < 32L; i++) memory::storeOctet(i, addr + i);
  if (memory::moveBytes(addr + 3L, addr, 16L) != 16L) return 8;
  for (long i = 0L; i < 16L; i++) {
    if (memory::loadOctet(addr + 3L + i) != i) return 9;
  }
  if (memory::move(addr, addr + 3L, 16L) != 16L || memory::loadOctet(addr + 19L) != 19L) return 10;
  if (memory::moveBytes(-1L, -1L, 0L) != 0L || memory::move(addr, addr, 268435457L) != -22L) return 11;

  long page = vmMap(MachineVmPageBytes);
  if (page != MachineVmUserBaseBytes) return 12;
  long tail = page + MachineVmPageBytes - 13L;
  if (copyToUser(tail, addr, 13L) != 0L) return 13;
  memory::repeat(addr, 99L, 16L);
  if (copyFromUser(addr, tail, 14L) != -14L || memory::loadOctet(addr) != 99L) return 14;
  if (copyFromUser(addr, tail, 13L) != 0L || memory::loadOctet(addr + 13L) != 99L) return 15;
  for (long i = 0L; i < 13L; i++) if (memory::loadOctet(addr + i) != i) return 16;
  if (vmUnmap(page, MachineVmPageBytes) != 0L || copyToUser(tail, addr, 1L) != -14L) return 17;
  return 0;
}`;

for (const flag of ['--zcp3-opt', '--no-zcp3-opt']) {
  const { bytes } = compile(source, ['--freestanding', ...include, ...modules, flag]);
  const firmware = Buffer.alloc(1024, 0xa5);
  firmware.writeBigUInt64LE(1n, 792);
  const page = Buffer.alloc(4096, 0xcc);
  const arena = Buffer.alloc(32768, 0x55);
  const entry = Buffer.alloc(4096, 0xa5);
  const entryBase = layout.RamBytes - layout.TaskEntryLimitBytes + layout.TaskEntryOffsetBytes;
  const published = [];
  const runtime = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [ram(0, firmware), ram(layout.VmUserBaseBytes, page), ram(layout.ConsoleArenaOriginBytes, arena), ram(entryBase, entry)],
    platform: { platformCall(group, op, args) {
      assert.deepEqual([group, op, args.length], [1n, 47n, 3]);
      published.push([...args]);
      return 0n;
    } } });
  const { core } = runtime.loadExecutable(bytes, { supervisor: true });
  const result = core.runSlice(10_000_000);
  assert.equal(result.kind, 'halt', result.fault?.message);
  assert.equal(core.getRegister(0), 0n, `${flag} copy/arena check`);
  const expected = Buffer.alloc(1024, 0xa5);
  for (const address of [744, 784, 792]) expected.writeBigUInt64LE(1n, address);
  expected.writeBigUInt64LE(38n, 912);
  assert.deepEqual(firmware, expected);
  assert.deepEqual(published, [[4n, entryBase, 125n]]);
  assert.deepEqual(Array.from({ length: 14 }, (_, i) => entry.readBigUInt64LE(8 * i)),
    [3n, entryBase + 64n, 0n, 0n, entryBase + 40n, 1n, 1n, 1n, entryBase + 112n, 6n,
      entryBase + 118n, 3n, entryBase + 121n, 4n]);
  assert.equal(entry.subarray(112, 125).toString(), '/bin/a中next');
  assert.equal(entry[125], 0xa5);
  const planBytes = 2 * (16 + 128 * 8) + 8192 + 16384;
  assert.deepEqual(arena.subarray(0, planBytes), Buffer.alloc(planBytes), 'released plan scrubbed');
  assert.equal(arena[planBytes], 0x55, 'adjacent bytes retained');
  assert.deepEqual(page.subarray(-14), Buffer.from([0xcc, ...Array.from({ length: 13 }, (_, i) => i)]));
  console.log(`copy-move: ${flag} high stack, overlap, page boundary, arena, firmware and OS 47 passed`);
}
