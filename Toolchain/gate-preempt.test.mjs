import assert from "node:assert/strict";
import { test } from "node:test";
import { bundle, compile, runtimeSource } from "./zcp3-migration-fixture.mjs";
import { processEntry } from "./obr-language-test-process.mjs";
import { diagnostic } from "./d2-service-semantics.test.mjs";
import { protocolById } from "../Compiler/Debugger/Tools/protocol-constants.generated.mjs";

// The guest runs the shipping wait/identity stubs. A private platform holds
// the first request while the peer finishes, then completes the same tag.
const { ZbinRuntime, Wire } = await bundle(`${runtimeSource}
  export * as Wire from "./ZerOS-PRO/Hardware/Cpu/Native/ServiceWire";`);
const codes = Object.fromEntries(protocolById("ZKABI2").tables.find(({ name }) => name === "KABIOperation").rows.map(({ name, code }) => [name, BigInt(code)]));
const interruptedStatus = 29;
const { bytes } = compile(`import obr.abi.core;
  import obr.sys.status;
  deRfun main(): int {
    long status = obr::abi::sleepNanos(0L, 1000000L);
    if (status == (long)obr::status::Status::Interrupted) return 73;
    if (status != 0L) return 1;
    long pid = 0L; long parent = 0L; long thread = 0L; long uid = 0L; long gid = 0L;
    if (obr::abi::identity(&pid, &parent, &thread, &uid, &gid) != 0L) return 2;
    return pid == 43L ? 0 : 3;
  }`);
function task(endpoint, sleepStatus) {
  const binding = [BigInt(endpoint), 1n, 1n];
  const entry = processEntry([], binding);
  const accepted = [];
  let blocked = null;
  const runtime = new ZbinRuntime({ extraMappings: [entry.mapping], platform: { svc(envelope, address, core) {
    const header = Array.from({ length: 12 }, (_, i) => Wire.zcp3ReadU64(envelope, i * 8));
    const [, , , tag, code, , input, count, output, capacity, , reply] = header;
    assert.deepEqual(header.slice(0, 3), binding);
    const inputs = Wire.zcp3ParseVectors(core.memory, input, count, false, address);
    const outputs = Wire.zcp3ParseVectors(core.memory, output, capacity, true, address);
    Wire.zcp3CheckSvcOverlap(address, reply, input, count, output, capacity, inputs, outputs);
    if (sleepStatus === null && code === codes.sleep) {
      assert.ok(blocked === null || blocked === tag);
      blocked = tag;
      return null;
    }
    if (blocked !== null && code === codes.sleep) assert.equal(tag, blocked);
    assert.equal(tag, BigInt(accepted.length + 1));
    accepted.push(code);
    let data = Buffer.alloc(0);
    let completion = 0;
    if (code === codes.identity) {
      data = Buffer.alloc(40);
      data.writeBigUInt64LE(43n);
    } else if (code === codes.clock) {
      data = Buffer.alloc(16);
    } else if (code === codes.sleep) {
      const payload = Buffer.concat(inputs.map(({ address: at, length }) => core.memory.snapshotRam(at, Number(length))));
      assert.equal(payload.readBigUInt64LE(0), 1000000n);
      completion = sleepStatus;
      if (completion === 0) data = payload;
    } else {
      assert.equal(code, codes.exit);
      assert.equal(tag, sleepStatus === interruptedStatus ? 3n : 4n);
    }
    const installation = { memory: core.memory };
    assert.equal(Wire.zcp3WriteOutputBytes(installation, outputs, data), data.length);
    Wire.zcp3WriteCq(installation, header, reply, completion, BigInt(data.length), 0n);
    return BigInt(completion);
  } } });
  const { core } = runtime.loadExecutable(bytes, { registers: [0n, entry.entry] });
  return { core, accepted, release: (status = 0) => { sleepStatus = status; } };
}
test("park a ZKABI2 request, run a peer, and resume the same tag", () => {
  const blocked = task(7, null);
  const peer = task(4, 0);
  const first = blocked.core.runSlice(1000000);
  assert.equal(first.kind, "service-wait", first.fault?.message ?? first.kind);
  assert.deepEqual(blocked.accepted, [codes.clock]);
  assert.equal(blocked.core.runSlice(1000000).kind, "service-wait");
  const peerStop = peer.core.runSlice(1000000);
  assert.equal(peerStop.kind, "halt", peerStop.fault?.message ?? peerStop.kind);
  assert.equal(peer.core.getRegister(0), 0n);
  assert.deepEqual(blocked.core.state(), first.state);
  blocked.release();
  const resumed = blocked.core.runSlice(1000000);
  assert.equal(resumed.kind, "halt", resumed.fault?.message ?? resumed.kind);
  assert.equal(blocked.core.getRegister(0), 0n);
  assert.deepEqual(blocked.accepted, [codes.clock, codes.sleep, codes.identity, codes.exit]);
  assert.deepEqual(peer.accepted, blocked.accepted);
});

test("an interrupted ZKABI2 completion wakes the waiting guest without issuing identity", () => {
  const blocked = task(7, null);
  const first = blocked.core.runSlice(1000000);
  assert.equal(first.kind, "service-wait", first.fault?.message ?? first.kind);
  blocked.release(interruptedStatus);
  const resumed = blocked.core.runSlice(1000000);
  assert.equal(resumed.kind, "halt", resumed.fault?.message ?? resumed.kind);
  assert.equal(blocked.core.getRegister(0), 73n);
  assert.deepEqual(blocked.accepted, [codes.clock, codes.sleep, codes.exit]);
});

test("kernel stop/continue, pending signals, and interruption of blocked operations", async () => {
  await diagnostic("jobcheck", null, ["Test/probe"]);
});
