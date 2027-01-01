/* Exercise the kernel's counted ZKABI2 spawn/exec payload on the ZCP3 executor. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { bundle, compile, repo, runtimeSource } from "./zcp3-migration-fixture.mjs";

const kernel = path.join(repo, "ZerOS-PRO/Kernel");
const machine = fs.readFileSync(path.join(kernel, "Mm/machine.mr"), "utf8");
const arenaOrigin = BigInt(/const long MachineConsoleArenaOriginBytes = (\d+)L;/.exec(machine)[1]);
const { bytes } = compile(`import entry;
import memory;
deRfun main(): int {
  long base = 65536L;
  long size = memory::load64(base);
  long op = memory::load64(base + 8L);
  ProcLaunchInput input;
  long status = procLaunchInput(op, base + 32L, size, &input);
  if (status == 0L) {
    status = procEntryFromWire(input.args, input.argBytes, input.env, input.envBytes);
    if (status > 0L) {
      memory::store64(procEntryCommandBytes(status), base + 24L);
      procEntryRelease(status);
      status = 0L;
    }
  }
  memory::store64(status, base + 16L);
  return 0;
}`, ["--freestanding", "-I", path.join(kernel, "Proc"), "-I", path.join(kernel, "Mm"),
  path.join(kernel, "Proc/entry.obr"), path.join(kernel, "Mm/arena.obr"),
  path.join(repo, "Compiler/ObrCompiler/lib/obr/text/text.obr")]);
const { ZbinRuntime } = await bundle(runtimeSource);
const field = (value) => {
  const data = Buffer.from(value);
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(data.length));
  return Buffer.concat([size, data]);
};
const vector = (items) => Buffer.concat(items.map(field));
const execPayload = (args, env) => Buffer.concat([
  field("/bin/tool"), field(vector(args)), field(vector(env)),
]);
const payload = (args, env, inherit = Buffer.alloc(0)) => Buffer.concat([execPayload(args, env), field(inherit)]);

function run(request, op = 2) {
  const memory = Buffer.alloc(40960, 0);
  const arena = Buffer.alloc(65536);
  const bridge = (address, buffer) => ({
    kind: "bridge", start: BigInt(address), length: BigInt(buffer.length), readable: true, writable: true,
    read(offset, width) {
      const at = Number(offset);
      return width === 8 ? buffer.readBigUInt64LE(at) : BigInt(buffer.readUIntLE(at, width));
    },
    write(offset, value, width) {
      const at = Number(offset);
      if (width === 8) buffer.writeBigUInt64LE(value, at);
      else buffer.writeUIntLE(Number(value), at, width);
    },
    readBytes: (offset, count) => buffer.slice(Number(offset), Number(offset) + Number(count)),
    writeBytes: (offset, data) => buffer.set(data, Number(offset)),
  });
  memory.writeBigUInt64LE(BigInt(request.length));
  memory.writeBigUInt64LE(BigInt(op), 8);
  memory.writeBigInt64LE(-999n, 16);
  memory.writeBigUInt64LE(0xdeadn, 24);
  request.copy(memory, 32);
  const target = new ZbinRuntime({ addressSpace: { start: 0x10000000000n, end: 0x10100000000n },
    extraMappings: [bridge(65536, memory), bridge(arenaOrigin, arena)] }).loadExecutable(bytes, { supervisor: true });
  const result = target.runSlice(12_000_000);
  assert.equal(result.kind, "halt", `${result.fault?.message} address=${result.fault?.address}`);
  assert.ok(memory.subarray(32, 32 + request.length).equals(request), "decoder must not mutate input");
  return [Number(memory.readBigInt64LE(16)), Number(memory.readBigUInt64LE(24))];
}

const maxArgs = ["q", ...Array(127).fill("")];
const maxEnv = Array.from({ length: 128 }, (_, i) => `K${i}=`);
const fullArgs = ["é".repeat(4092)]; // 8184 UTF-8 bytes + 8-byte item length
const fullEnv = ["K=" + "x".repeat(16374)];
assert.deepEqual(run(payload(fullArgs, fullEnv)), [0, 8184]);
assert.deepEqual(run(payload(maxArgs, ["A=é", "B="])), [0, 128]);
assert.deepEqual(run(payload(["q"], maxEnv)), [0, 1]);
assert.deepEqual(run(execPayload(maxArgs, []), 39), [0, 128]);
assert.deepEqual(run(execPayload(fullArgs, fullEnv), 39), [0, 8184]);

for (const [name, request, expected, op] of [
  ["129 arguments", payload([...maxArgs, ""], []), -7],
  ["129 environment entries", payload(["q"], [...maxEnv, "EXTRA="]), -7],
  ["argument byte budget + 1", payload([fullArgs[0] + "q"], []), -7],
  ["environment byte budget + 1", payload(["q"], [fullEnv[0] + "y"]), -7],
  ["duplicate environment key", payload(["q"], ["K=a", "K=b"]), -22],
  ["embedded NUL", payload(["q\0r"], []), -22],
  ["missing argv[0]", payload([""], []), -22],
  ["truncated vector", payload(["q"], []).subarray(0, -1), -22],
  ["spawn requires descriptor field", execPayload(["q"], []), -22],
  ["exec rejects even empty descriptor field", payload(["q"], []), -22, 39],
  ["exec cannot inherit a descriptor", payload(["q"], [], Buffer.alloc(16)), -22, 39],
]) {
  assert.deepEqual(run(request, op), [expected, 0xdead], name);
}
console.log("l67-l68-argv-budget: executed ZKABI2 spawn/exec counted vectors and independent byte/count limits; eleven rejected requests");
