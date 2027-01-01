/** Offline CPU worker: ordinary low RAM, explicit device replies and gate wakeups. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { MessageChannel, Worker, parentPort, workerData } from 'node:worker_threads';
import { bundle, compile } from './zcp3-migration-fixture.mjs';

if (parentPort) {
  globalThis.postMessage = message => {
    if (message.kind === 'fault') throw Error(message.message);
  };
  const { cpu, dispatch } = await bundle(`
    import { ZerOS as C } from './ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime';
    import { ZerOS as D } from './ZerOS-PRO/Hardware/Cpu/Host/CpuDispatch';
    export const cpu = C.Hardware.Cpu, dispatch = D.Hardware.Cpu.acceptCpuMessage;`);

  // Before bind there is no periodic display beat or resident timer.
  let woke = false;
  const waiting = cpu.nativeWaitLatch().then(() => { woke = true; });
  dispatch({ kind: 'break' });
  await nextTurn();
  assert.equal(woke, false);
  dispatch({ kind: 'ring' });
  await waiting;

  const obsolete = new Int32Array(new SharedArrayBuffer(4));
  dispatch({ kind: 'bind', supported: ['ZCP3'], break: obsolete.buffer, ...workerData.link });
  const { port1, port2 } = new MessageChannel();
  const ordinal = 3;
  dispatch({ kind: 'mount', ordinal, port: port1 });
  cpu.schedule(ordinal);
  assert.equal(cpu.nativeGate(ordinal), true);
  let submitted = 0;
  port2.on('message', message => {
    if (message.kind !== 'add') return;
    submitted++;
    dispatch({ kind: 'break' });
    Atomics.store(obsolete, 0, 1);
    Atomics.notify(obsolete, 0);
    port2.postMessage({ kind: 'result', ok: true, value: 37n, isStore: false });
  });
  // First command is in flight when the obsolete message arrives. The
  // second starts with the obsolete buffer still set. Both need real replies.
  for (let i = 0; i < 2; i++) assert.equal((await cpu.add(ordinal, 2, 0, 1)).Value, 37n);
  assert.equal(submitted, 2);
  cpu.halt(ordinal);
  cpu.clearGate();
  cpu.seatZbinImage(ordinal, workerData.bytes, undefined, true);
  cpu.schedule(ordinal);
  await cpu.startedRun(ordinal);
  const report = cpu.zcp3CoreReport(ordinal);
  assert.equal(report.halted, true);
  assert.equal(report.fault, null);
  assert.equal(report.registers[0], '0');
  assert.equal(Atomics.load(obsolete, 0), 1);
  parentPort.postMessage('done');
} else {
  const { bytes } = compile(`import memory;
    deRfun main(): int {
      if (memory::load64(824L) != 0x1122334455667788L) return 1;
      memory::store64(0L, 824L);
      memory::storeOctet(99L, 827L);
      if (memory::load64(824L) != 0x63000000L) return 2;
      if (memory::move(2048L, 816L, 24L) != 24L) return 3;
      memory::store64(73L, 2056L);
      if (memory::move(816L, 2048L, 24L) != 24L) return 4;
      return memory::load64(824L) == 73L ? 0 : 5;
    }`, ['--freestanding']);
  const { mail } = await bundle(`import { ZerOS } from './ZerOS-PRO/Hardware/Motherboard/Host/SyncMemoryMailbox';
    export const mail = ZerOS.Hardware.Motherboard;`);
  const syncMemoryControl = new SharedArrayBuffer(mail.SyncMemoryControlBytes);
  const syncMemoryLane = new SharedArrayBuffer(mail.SyncMemoryLaneBytes);
  const lane = new Uint8Array(syncMemoryLane);
  const ctl = mail.syncMemoryControl(syncMemoryControl), words = mail.syncMemoryWords(syncMemoryControl);
  const { SyncMemoryKind: K, SyncMemorySlot: S, SyncMemoryWord: W } = mail;
  const ram = Buffer.alloc(4096);
  ram.writeBigUInt64LE(11n, 816);
  ram.writeBigUInt64LE(0x1122334455667788n, 824);
  ram.writeBigUInt64LE(22n, 832);
  const { port1, port2 } = new MessageChannel();
  port1.on('message', ({ kind }) => {
    assert.equal(kind, 'sync-memory');
    const address = Number(words[W.Address] / 8n), n = ctl[S.Length];
    assert.ok(address >= 0 && address + n <= ram.length);
    switch (ctl[S.Kind]) {
      case K.WordRead: words[W.Result] = ram.readBigUInt64LE(address); break;
      case K.WordWrite: ram.set(new Uint8Array(words.buffer, W.Data * 8, n), address); break;
      case K.BulkRead: lane.set(ram.subarray(address, address + n)); break;
      case K.BulkWrite: ram.set(lane.subarray(0, n), address); break;
      default: assert.fail('unexpected memory command');
    }
    Atomics.store(ctl, S.Status, mail.SyncMemoryStatus.Ok);
    Atomics.add(ctl, S.Wake, 1);
    Atomics.notify(ctl, S.Wake);
  });
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { bytes, link: { memoryPort: port2, syncMemoryControl, syncMemoryLane } }, transferList: [port2],
  });
  try {
    const [result] = await once(worker, 'message', { signal: AbortSignal.timeout(15000) });
    assert.equal(result, 'done');
    for (const base of [816, 2048]) {
      assert.deepEqual([0, 8, 16].map(i => ram.readBigUInt64LE(base + i)), [11n, 73n, 22n]);
    }
    console.log('PASS: CPU firmware RAM, scalar/block coherence, gate wakeup and device completion');
  } finally {
    await worker.terminate();
    port1.close();
  }
}
