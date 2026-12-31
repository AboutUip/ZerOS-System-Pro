// Exercise the real svc submission, preemption and core release paths. Only the
// worker port is simulated: the next instruction is always a guest svc.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime.ts', import.meta.url))],
  platform: 'node', format: 'esm', bundle: true, write: false,
  // Close the CPU thread's message channels at the end of this Node test.
  banner: { js: `export const channels = [];
    class MessageChannel extends globalThis.MessageChannel {
      constructor() { super(); channels.push(this); }
    }` },
});
const { ZerOS, channels } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const cpu = ZerOS.Hardware.Cpu;
const supervisor = 2, sender = 4, interrupted = 7;
const calls = new Map();
function worker(core) {
  return {
    postMessage({ kind, cursor }) {
      const reply = data => globalThis.queueMicrotask(() => this.onmessage({ data: { ok: true, ...data } }));
      switch (kind) {
        case 'worker-init': case 'state': break;
        case 'burst': reply({ kind, cursor, executed: 0 }); break;
        case 'peek': calls.set(core, (calls.get(core) ?? 0) + 1); reply({ kind, value: 43n }); break;
        case 'wipe': reply({ kind: 'wiped' }); break;
        case 'cache-clear': reply({ kind: 'cache-planted' }); break;
        default: assert.fail(`unexpected CPU worker message ${kind}`);
      }
    },
  };
}
const watchdog = new globalThis.AbortController();
const previousPost = globalThis.postMessage;
globalThis.postMessage = () => {}; // No motherboard for the trace-only stop report.
async function exercise() {
  cpu.declareCoreCount(8);
  for (const core of [supervisor, sender, interrupted]) cpu.acceptMountedCore(core, worker(core));
  assert.equal(cpu.nativeGate(supervisor), true);
  const original = (BigInt(sender) << 32n) | 19n;
  cpu.pass(sender, supervisor, original);
  const submit = () => cpu.runSequence(interrupted, [{ Op: 'svc', Service: 1, Destination: 0 }]);
  // Deliver the full latch and let the sender reach its wait first. The
  // supervisor is forbidden to take() until release has actually returned.
  const running = submit();
  await setImmediate();
  assert.equal(calls.get(interrupted), 1);
  await Promise.all([cpu.nativeRelease(supervisor, BigInt(interrupted)), running]);
  assert.equal(cpu.take(supervisor), original, 'release lost another core’s pending request');
  assert.equal(cpu.nativeGatePending(), false);
  // After reusing the stopped core the normal wakeup must still deliver once.
  cpu.pass(sender, supervisor, original);
  const next = submit();
  await setImmediate();
  assert.equal(calls.get(interrupted), 2);
  assert.equal(cpu.take(supervisor), original);
  await next;
  assert.equal(cpu.take(supervisor), (BigInt(interrupted) << 32n) | 43n);
  assert.equal(cpu.nativeGatePending(), false);
  console.log('PASS preempted blocked svc sender, preserved occupied latch, reused core');
}
try {
  await Promise.race([exercise(), delay(3000, null, { signal: watchdog.signal }).then(() => assert.fail('preempt deadlock'))]);
} finally {
  watchdog.abort();
  if (previousPost === undefined) delete globalThis.postMessage;
  else globalThis.postMessage = previousPost;
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
}
