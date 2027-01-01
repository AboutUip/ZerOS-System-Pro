/* Compare uninterrupted execution with alternating preemption and a parked SVC. */
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { bundle, compile, coreSource, instructions, ram } from "./zcp3-migration-fixture.mjs";

const { Cpu } = await bundle(coreSource);
const dataStart = 4096;
const code = instructions(Cpu,
  ["const", 1, 0, 0, 0, 0, 131n], ["const", 2, 0, 0, 0, 0, 1n],
  ["add", 4, 4, 2], ["sub", 1, 1, 2], ["jnz", 0, 1, 0, 0, 0, -48n],
  ["const", 5, 0, 0, 0, 0, BigInt(dataStart)], ["svc", 6, 5],
  ["store", 0, 5, 4, 0, 8, 96n], ["yield"], ["halt"]);

function task(seed, initiallyReady) {
  const data = Buffer.alloc(192);
  // Keep the SQ, the retry sentinel at +96 and the 64-byte CQ disjoint.
  for (const at of [0, 8, 16, 24, 32]) data.writeBigUInt64LE(1n, at);
  data.writeBigUInt64LE(BigInt(dataStart + 128), 88);
  const registers = Array(64).fill(0n);
  registers[4] = seed;
  const service = { ready: initiallyReady, issued: 0, replies: 0 };
  const core = new Cpu.Zcp3Core(new Cpu.Zcp3Memory([ram(0, code, "rx"), ram(dataStart, data)]), {
    registers,
    platform: { svc(envelope, address) {
      assert.equal(address, BigInt(dataStart));
      assert.equal(Buffer.from(envelope).readBigUInt64LE(88), BigInt(dataStart + 128));
      service.issued += 1;
      if (!service.ready) return null;
      service.replies += 1;
      return 42n;
    } },
  });
  return { core, data, service };
}

function finish(task) {
  assert.equal(task.core.runSlice(1000).kind, "yield");
  assert.equal(task.core.runSlice(1).kind, "halt");
  assert.equal(task.service.replies, 1);
  return task.core.state();
}

const reference = finish(task(100n, true));
const first = task(100n, false);
const peer = task(200n, true);
let remaining = 3;
const cut = first.core.runSlice(1000, { shouldPreempt: () => remaining-- === 0 });
assert.equal(cut.kind, "preempted");
assert.equal(cut.steps, 3);
assert.equal(cut.state.pc, 48n);
const wait = first.core.runSlice(1000);
assert.equal(wait.kind, "service-wait");
assert.equal(wait.state.pc, 96n);
assert.equal(wait.state.registers[6], 0n);
assert.equal(first.service.issued, 1);
assert.equal(first.data.readBigUInt64LE(96), 0n);

assert.equal(finish(peer).registers[4], 331n);
assert.deepEqual(first.core.state(), wait.state, "peer progress changed parked task");
assert.equal(peer.data.readBigUInt64LE(96), 331n);
first.service.ready = true;
assert.deepEqual(finish(first), reference);
assert.equal(first.service.issued, 2);
assert.equal(first.data.readBigUInt64LE(96), 231n);

const faultCode = instructions(Cpu, ["const", 5, 0, 0, 0, 0, 17n], ["store", 0, 1, 5, 0, 8],
  ["store", 0, 2, 5, 0, 8], ["halt"]);
function faultTask() {
  const data = Buffer.alloc(8);
  const core = new Cpu.Zcp3Core(new Cpu.Zcp3Memory([
    ram(0, faultCode, "rx"), ram(dataStart, data), ram(dataStart + 8, Buffer.alloc(8), "r"),
  ]));
  core.setRegister(1, BigInt(dataStart));
  core.setRegister(2, BigInt(dataStart + 8));
  return { core, data };
}
const uninterrupted = faultTask().core.runSlice(4);
const interrupted = faultTask();
let budget = 2;
assert.equal(interrupted.core.runSlice(4, { shouldPreempt: () => budget-- === 0 }).kind, "preempted");
const fault = interrupted.core.runSlice(4);
assert.equal(fault.kind, "fault");
assert.equal(fault.fault.status, Cpu.Zcp3Status.Denied);
assert.equal(fault.fault.pc, 32n);
assert.equal(fault.state.retired, 2);
assert.deepEqual(fault.state, uninterrupted.state);
assert.equal(interrupted.data.readBigUInt64LE(), 17n, "an earlier retired write survives the fault");

/* Exercise production runtime scheduling/release with real ZBIN instructions.
   Only the unused CPU worker's control acknowledgements are simulated. */
const { runtime, channels } = await bundle(`
  import { ZerOS } from './ZerOS-PRO/Hardware/Cpu/Bootstrap/CpuRuntime';
  export const runtime = ZerOS.Hardware.Cpu;`, {
  banner: { js: `export const channels = [];
    class MessageChannel extends globalThis.MessageChannel {
      constructor() { super(); channels.push(this); }
    }` },
});
const supervisor = 2;
const target = 4;
const other = 5;
const busy = compile("deRfun main(): int { long i = 0L; while (i < 30000000L) { i = i + 1L; } return (int)i; }").bytes;
const done = compile("deRfun main(): int { return 73; }").bytes;

function mockWorker() {
  return {
    postMessage({ kind }) {
      if (kind === "worker-init" || kind === "state") return;
      const response = { wipe: "wiped", "cache-clear": "cache-planted" }[kind];
      assert.ok(response, `unexpected CPU worker message ${kind}`);
      queueMicrotask(() => this.onmessage({ data: { ok: true, kind: response } }));
    },
  };
}

async function until(predicate, label) {
  const end = performance.now() + 3000;
  while (!predicate() && performance.now() < end) await setImmediate();
  assert.ok(predicate(), label);
}

const oldPost = globalThis.postMessage;
globalThis.postMessage = () => {};
try {
  runtime.declareCoreCount(8);
  for (const ordinal of [supervisor, target, other]) runtime.acceptMountedCore(ordinal, mockWorker());
  assert.equal(runtime.nativeGate(supervisor), true);
  await runtime.nativeInstallTestZbinImage(supervisor, BigInt(target), busy);
  await runtime.nativeInstallTestZbinImage(supervisor, BigInt(other), done);
  assert.equal(runtime.nativeSchedule(supervisor, BigInt(target)), true);
  await until(() => runtime.zcp3CoreReport(target).retired > 0, "computed task made no progress");
  assert.equal(runtime.nativeSchedule(supervisor, BigInt(other)), true);
  await until(() => runtime.zcp3CoreReport(other).halted, "finite peer starved behind busy core");
  assert.equal(runtime.zcp3CoreReport(other).registers[0], "73");
  runtime.pass(other, supervisor, BigInt(other) << 32n);
  await runtime.nativeRelease(supervisor, BigInt(target));
  assert.equal(runtime.take(supervisor), BigInt(other) << 32n, "release dropped another core's pending request");
  assert.equal(runtime.zcp3CoreReport(target), null);
  await runtime.nativeInstallTestZbinImage(supervisor, BigInt(target), done);
  assert.equal(runtime.nativeSchedule(supervisor, BigInt(target)), true);
  await until(() => runtime.zcp3CoreReport(target).halted, "released core could not be reused");
  assert.equal(runtime.zcp3CoreReport(target).registers[0], "73");
} finally {
  try {
    if (runtime.zcp3CoreReport(target)?.halted === false) await runtime.nativeRelease(supervisor, BigInt(target));
  } finally {
    if (oldPost === undefined) delete globalThis.postMessage;
    else globalThis.postMessage = oldPost;
    for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  }
}
console.log("c2-scheduler: ZCP3 preemption, SVC retry, protected fault, peer progress and release/reinstall");
