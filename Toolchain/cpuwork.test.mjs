import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { bundle, compile, runtimeSource } from "./zcp3-migration-fixture.mjs";
import { processEntry } from "./obr-language-test-process.mjs";
import { protocolById } from "../Compiler/Debugger/Tools/protocol-constants.generated.mjs";
import { CPUWORK, cpuworkCommand, parseCpuworkOutput } from "./i1-scaling-cpuwork.mjs";
import { evaluateScalingBundle, INPUT_SCHEMA } from "./i1-scaling-evaluator.mjs";

const { ZbinRuntime, Wire } = await bundle(`${runtimeSource}
  export * as Wire from "./ZerOS-PRO/Hardware/Cpu/Native/ServiceWire";`);
const source = fs.readFileSync(new URL("./cpuwork.obr", import.meta.url), "utf8");
const { bytes } = compile(source);
assert.equal(bytes.toString("ascii", 0, 4), "ZBIN");
const ops = Object.fromEntries(protocolById("ZKABI2").tables.find(table => table.name === "KABIOperation").rows.map(row => [row.name, row.code]));
const words = (...values) => Buffer.concat(values.map(value => Buffer.from(Wire.zcp3U64Bytes(BigInt(value)))));
const unpack = buffer => Array.from({ length: buffer.length / 8 }, (_, i) => Wire.zcp3ReadU64(buffer, i * 8));
const stackSize = 65536n;

// The production CPU, loader, branch register ABI and user stubs are real.
// The private platform below supplies clock/device replies and schedules one
// host thread deterministically; it is not evidence of real CPU affinity.
function run(args, { failBranch = 0, interruptJoin = false, workerSlice = 10000 } = {}) {
  const entry = processEntry(["/bin/cpuwork", ...args], [18n, 2n, 1n]);
  const children = new Map();
  const stacks = new Set();
  const last = new Map();
  const output = { stdout: "", stderr: "", ready: "" };
  const events = [];
  let exit = null, branchAttempts = 0, waiting = 0, clocks = 0, highestActive = 0, closed = false;
  const mapped = (memory, action, address) => memory.anonymousRange(action, address, stackSize,
    action === 4n ? 0n : 3n, 0x40000000n, 0x41000000n, 4096n, []);

  function svc(envelope, address, cpu) {
    const header = unpack(envelope);
    const [, , , tag, op, object, input, count, outputAt, capacity, deadline, reply] = header;
    assert.deepEqual(header.slice(0, 3), [18n, 2n, 1n]);
    assert.deepEqual([object, deadline], [0n, 0n]);
    assert.equal(tag, (last.get(cpu) ?? 0n) + 1n);
    const inputs = Wire.zcp3ParseVectors(cpu.memory, input, count, false, address);
    const outputs = Wire.zcp3ParseVectors(cpu.memory, outputAt, capacity, true, address);
    Wire.zcp3CheckSvcOverlap(address, reply, input, count, outputAt, capacity, inputs, outputs);
    const parts = inputs.map(v => Buffer.from(cpu.memory.snapshotRam(v.address, Number(v.length))));
    const values = unpack(parts[0] ?? Buffer.alloc(0));
    const [a, b, c, d, e] = values;
    let status = 0, result = Buffer.alloc(0);
    switch (Number(op)) {
      case ops.identity:
        assert.equal(cpu, main);
        result = words(8n, 1n, 1n, 0n, 0n);
        break;
      case ops.clock:
        clocks++;
        result = words(process.hrtime.bigint(), BigInt(Date.now()) * 1000000n);
        break;
      case ops.map: {
        assert.deepEqual(values, [0n, 0n, stackSize, 3n, 1n]);
        const stack = mapped(cpu.memory, 2n, 0n);
        assert.ok(stack > 0n);
        stacks.add(stack);
        result = words(stack);
        break;
      }
      case ops.thread: {
        assert.equal(a % 16n, 0n);
        assert.equal(b - stackSize, c);
        assert.ok(stacks.has(c));
        if (++branchAttempts === failBranch) { status = 14; break; }
        const tid = BigInt(branchAttempts + 1);
        const child = cpu.branchUser(cpu.memory, tid, a, b, c);
        cpu.memory.writeRange(b - 16n, 16n, words(entry.entry, 0n));
        children.set(tid, { child, stack: c, result: null });
        highestActive = Math.max(highestActive, children.size);
        result = words(tid);
        break;
      }
      case ops.join: {
        assert.ok(children.has(a), "join only a live or completed owned thread");
        if (interruptJoin) { interruptJoin = false; status = 29; break; }
        const target = children.get(a);
        if (target.result === null) { waiting++; return null; }
        children.delete(a);
        result = words(target.result);
        break;
      }
      case ops.finish: {
        const thread = [...children.values()].find(item => item.child === cpu);
        assert.ok(thread && thread.result === null);
        thread.result = a;
        break;
      }
      case ops.unmap:
        assert.equal(b, stackSize);
        assert.ok(![...children.values()].some(item => item.stack === a), "stack released before join");
        assert.ok(stacks.delete(a));
        assert.equal(mapped(cpu.memory, 4n, a), 0n);
        break;
      case ops.open:
        assert.equal(parts[1].toString(), "/tmp/zcw.ready");
        assert.ok(children.size === Number(args[1]) - 1, "ready published before workers exist");
        result = words(3n);
        break;
      case ops.write: {
        const channel = { 1: "stdout", 2: "stderr", 3: "ready" }[String(a)];
        assert.ok(channel);
        assert.equal(b, BigInt(parts[1].length));
        output[channel] += parts[1].toString();
        result = words(b);
        break;
      }
      case ops.close:
        assert.equal(a, 3n);
        closed = true;
        break;
      case ops.exit:
        assert.equal(cpu, main);
        assert.equal(children.size, 0);
        assert.equal(stacks.size, 0);
        exit = Number(a);
        break;
      default:
        assert.fail(`unexpected ZKABI2 operation ${op} (${a}, ${b}, ${c}, ${d}, ${e})`);
    }
    events.push({ op: Number(op), status });
    last.set(cpu, tag);
    const installation = { memory: cpu.memory };
    assert.equal(Wire.zcp3WriteOutputBytes(installation, outputs, result), result.length);
    Wire.zcp3WriteCq(installation, header, reply, status, BigInt(result.length), 0n);
    return BigInt(status);
  }

  const { core: main } = new ZbinRuntime({ extraMappings: [entry.mapping], platform: { svc } })
    .loadExecutable(bytes, { registers: [0n, entry.entry] });
  for (let step = 0; exit === null && step < 20000; ++step) {
    const parent = main.runSlice(10000);
    assert.notEqual(parent.kind, "fault", parent.fault?.message ?? parent.kind);
    for (const thread of children.values()) {
      if (thread.result !== null) continue;
      // Stop the worker precisely at finish: a completed kernel context is
      // not resumed. The hook budget checks on each instruction boundary.
      const stop = thread.child.runSlice(workerSlice, { shouldPreempt: () => thread.result !== null, preemptPollSteps: 1 });
      assert.notEqual(stop.kind, "fault", stop.fault?.message ?? stop.kind);
    }
  }
  assert.notEqual(exit, null, "workload exceeded slice budget");
  return { ...output, exit, events, waiting, clocks, highestActive, closed };
}

test("fixed I1 checksum is identical for 1/4/7 workers and the 12-worker absolute workload", () => {
  const identities = new Set();
  for (const workers of [1, 4, 7, 12]) {
    const result = run([String(CPUWORK.total), String(workers), String(CPUWORK.inner)]);
    assert.equal(result.exit, 0, result.stderr);
    assert.equal(result.clocks, 2);
    assert.equal(result.highestActive, workers - 1);
    assert.equal(result.events.filter(event => event.op === ops.finish).length, workers - 1);
    const parsed = parseCpuworkOutput(result.stdout, { workers });
    identities.add(parsed.resultSha256);
    for (const fragment of [result.stdout.replace("worker=0", "worker=1"), result.stdout.replace("placement=unbound", "placement=fixed")]) {
      assert.throws(() => parseCpuworkOutput(fragment, { workers }));
    }
    console.log(`cpuwork workers=${workers}: checksum=${parsed.checksum}, workload=${parsed.workUnits}, sha256=${parsed.resultSha256}`);
  }
  assert.equal(identities.size, 1);
});

test("ready publication, interrupted join, remainder coverage and partial branch failure", () => {
  const result = run(["113", "7", "8", "ready"], { interruptJoin: true, workerSlice: 128 });
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(result.ready, "ready\n");
  assert.equal(result.closed, true);
  assert.ok(result.events.some(event => event.op === ops.join && event.status === 29));
  assert.ok(result.waiting > 0, "test must exercise a parked join");
  assert.deepEqual(parseCpuworkOutput(result.stdout, { workers: 7, total: 113 }).slices.map(s => s.units), [17,16,16,16,16,16,16]);
  const failed = run(["113", "7", "8", "ready"], { failBranch: 3 });
  assert.equal(failed.exit, 1);
  assert.equal(failed.ready, "");
  assert.equal(failed.events.filter(event => event.op === ops.finish).length, 2);
  assert.equal(failed.events.filter(event => event.op === ops.unmap).length, 3);
  assert.doesNotMatch(failed.stdout, /ok=1/);
  for (const args of [["1", "4", "8"], ["9", "4,5", "8"], ["9", "2", "0"], ["9", "2", "8", "unknown"]]) {
    const invalid = run(args);
    assert.equal(invalid.exit, 1);
    assert.equal(invalid.clocks, 0);
  }
});

test("the complete non-blocking workload retains its calculation and readiness contract", () => {
  const result = run([String(CPUWORK.nonBlockingTotal), "7", String(CPUWORK.inner), "ready"]);
  assert.equal(result.exit, 0, result.stderr);
  assert.equal(result.ready, "ready\n");
  assert.equal(result.closed, true);
  const parsed = parseCpuworkOutput(result.stdout, { workers: 7, total: CPUWORK.nonBlockingTotal });
  assert.equal(parsed.slices.every(slice => slice.units === 120000), true);
  console.log(`cpuwork background: checksum=${parsed.checksum}, workload=${parsed.workUnits}, sha256=${parsed.resultSha256}`);
});

test("unbound thread-count evidence never becomes fixed-core acceptance", () => {
  assert.equal(cpuworkCommand(7, { nonBlocking: true }), "/bin/cpuwork 840000 7 8 ready");
  const result = run([String(CPUWORK.total), "1", String(CPUWORK.inner)]);
  const sample = { workers: 1, phase: "scored", status: "ok", exitCode: 0, stdout: result.stdout };
  const report = evaluateScalingBundle({ schema: INPUT_SCHEMA, workload: { placement: "scheduler-managed" },
    samples: [sample, { ...sample, coresObserved: [4] }] });
  assert.equal(report.fixedCoreEligible, false);
  assert.equal(report.i1Line107SubpartsBaseOk, false);
  assert.equal(report.threadCountDiagnostic[1].samples[1].status, "invalid");
  assert.equal(report.threadCountDiagnostic[1].guestMonotonicNs.count, 1);
});
